// N06 V0–V4 分层验证服务、政策与复核适配入口及 ValidationRun 持久化
// （docs/contracts/research-loop.md §7.2 #11、§7.3、§8.1–§8.3、§9；
//   contracts/schemas/validation-run.schema.json；E03、E08、E09、E10、E11）。
//
// 核心不变量：
//   - V0 / V1 / V4 任一失败或 not_run，或存在任意 blocks_delivery finding → blocked（不可降级）；
//   - V2 / V3 未执行必须标为 'not_run'，绝不得标为 'passed'（E10）；
//   - reviewed 政策下任一关键结论缺少针对当前修订及权威 input_hash 的人工复核
//     （method='human', judgement='passed_human'）→ blocked，绝不自动降级为 standard/exploratory；
//   - ValidationRun 精确绑定 9 键 input_hashes（§8.2），任意输入变动在交付前触发 STALE_VALIDATION（E08）；
//   - 长耗时与模型辅助语义复核均在写事务外执行，T2 短事务内由 SingleProcessRunner 核验
//     policy_epoch / grants / lease_generation / spec_revision / control_revision 后原子落盘。

import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { verifyAnchor } from '../anchor.ts';
import { sortIds, stableHash } from '../canonical.ts';
import { readContentObject } from '../content.ts';
import { hasClaimDependencyCycle } from '../dependencies.ts';
import {
  ACCESS_REVOKED,
  ResearchCoreError,
  RESULT_UNKNOWN,
  VALIDATION_BLOCKED,
} from '../errors.ts';
import {
  computeEpistemicStatus,
  computeFreshnessStatus,
  countIndependentSourceChains,
  type SourceVersionFreshnessInfo,
} from '../evidence.ts';
import { sha256Hex } from '../hash.ts';
import { parseSpecRevision } from '../migrations/revision-mapping.ts';
import {
  readCanonicalJsonObject,
} from '../persistence/canonical-objects.ts';
import {
  buildSnapshotRegistryFromDb,
  deriveValidationReviewLevel,
  insertValidationRunAndFindingsInTx,
  listActiveCorpusSourceVersionIds,
  loadCitationManifestEntries,
  loadDocumentBlocksByIds,
  loadReportPayloadRow,
  loadReportRevisionRow,
  loadResearchSnapshotRow,
  loadReviewRecordsByIds,
  loadReviewRecordsBySubjects,
  loadSourceVersionMetadataMap,
  loadTaskOperationRow,
  loadTaskRow,
  loadTaskSpecRevisionRow,
  loadValidationPolicyRevisionRow,
  loadValidationRunRow,
  normalizeBudgetTotals,
  resolveLinkSourceChainIds,
  updateReportRevisionValidationStateInTx,
  type BudgetTotals,
  type OperationAttemptSideEffectClass,
  type ReportPayloadRow,
  type SourceVersionMetadataRow,
  type ValidationPolicyRevisionRow,
} from '../persistence/repositories.ts';
import {
  MARKDOWN_RENDERER_BUILD,
  renderReportTreeToMarkdown,
  verifyRenderedMarkdownArtifact,
  type SourceVersionRenderInfo,
} from '../render/markdown.ts';
import {
  buildCitationManifest,
  validateReportTree,
  validateReportTreeSchema,
  type ReportIndex,
} from '../report.ts';
import type {
  CitationManifest,
  ClaimRevision,
  EvidenceAnchor,
  EvidenceLinkRevision,
  QuestionCoverageRecord,
  QuestionCoverageStatus,
  RepairAction,
  ReportRevision,
  ReportTree,
  ResearchSnapshot,
  ReviewLevel,
  ReviewMethod,
  ReviewRecord,
  ValidationFinding,
  ValidationInputHashes,
  ValidationLayer,
  ValidationLayerResults,
  ValidationRun,
  ValidationSeverity,
} from '../types.ts';
import {
  assertPlainObjectWithAllowedKeys,
  assertRequiredNonEmptyString,
  requireGrant,
  verifyContextAgainstProject,
  type RequestContext,
  type WriteControl,
} from './context.ts';
import {
  computeClaimReviewInputHash,
  computeEvidenceLinkReviewInputHash,
  computeReportReviewInputHash,
} from './evidence.ts';
import {
  acceptAsyncTaskOperation,
  type AsyncAcceptedResult,
} from './operations.ts';
import type {
  ClaimedAttemptLease,
  CommitOperationResultOutput,
  SingleProcessRunner,
} from './runner.ts';
import type { ImmutableValidationPolicySpec, TaskSpec } from './tasks.ts';

// ---------------------------------------------------------------------------
// 政策与语义复核适配入口（V2 可插拔复核提供方契约）
// ---------------------------------------------------------------------------

export interface V2SemanticReviewInput {
  project_id: string;
  task_spec: TaskSpec;
  snapshot: ResearchSnapshot;
  report_revision: ReportRevision;
  report_tree: ReportTree;
  citation_manifest: CitationManifest;
  policy_spec: ImmutableValidationPolicySpec;
  claims: readonly ClaimRevision[];
  evidence_links: readonly EvidenceLinkRevision[];
  anchors: readonly EvidenceAnchor[];
  reviews: readonly ReviewRecord[];
}

export interface SemanticReviewFinding {
  code: string;
  severity: ValidationSeverity;
  target_type: string;
  target_revision_id: string;
  message: string;
  repair_action: RepairAction;
  evidence_refs: string[];
  method: ReviewMethod;
  reviewer_build: string;
}

export type SemanticReviewOutput =
  | {
      status: 'completed';
      findings: SemanticReviewFinding[];
      budget_actual?: Partial<BudgetTotals>;
    }
  | {
      status: 'not_run' | 'unavailable';
      reason: string;
      budget_actual?: Partial<BudgetTotals>;
    };

/**
 * V2 语义复核适配入口（可由本地模型适配器、测试替身或人工复核桥接实现）。
 * 约束：provider_kind='model' 产出任何 method='human' 发现一律硬拒绝（§8.2）。
 */
export interface SemanticReviewProvider {
  readonly provider_kind: 'model' | 'human';
  readonly reviewer_build: string;
  review(input: V2SemanticReviewInput, signal?: AbortSignal): Promise<SemanticReviewOutput>;
}

const VALID_SEVERITIES: readonly ValidationSeverity[] = [
  'blocks_delivery',
  'blocks_complete_delivery',
  'warning',
];

const VALID_REPAIR_ACTIONS: readonly RepairAction[] = [
  'repair_anchor',
  'revise_claim',
  'add_evidence',
  'resolve_scope',
  'show_conflict',
  'mark_gap',
  'rerender',
  'reauthorize',
];

// ---------------------------------------------------------------------------
// 共享权威计算：9 键 input_hashes、ReviewRecord 集合、人工复核核验与交付资格判定
// ---------------------------------------------------------------------------

/**
 * 收集本次验证/交付所依赖的全部 ReviewRecord（N02 §8.2 #9）：
 *   - snapshot.review_record_ids 全部记录；
 *   - 关联本 report_revision_id 的全部 report_revision 复核记录；
 * 按 review_id 做 UTF-16 code unit 升序去重排序。
 * 若快照中声明的 review_id 缺失，在 missing_review_ids 中返回供调用方显式阻断。
 */
export function collectValidationReviewRecords(
  db: DatabaseSync,
  projectId: string,
  snapshot: ResearchSnapshot,
  reportRevisionId: string,
): { records: ReviewRecord[]; missing_review_ids: string[] } {
  const byId = loadReviewRecordsByIds(db, projectId, snapshot.review_record_ids);
  const missing: string[] = [];
  for (const revId of snapshot.review_record_ids) {
    if (!byId.has(revId)) {
      missing.push(revId);
    }
  }
  const reportReviewsMap = loadReviewRecordsBySubjects(db, projectId, 'report_revision', [
    reportRevisionId,
  ]);
  for (const rev of reportReviewsMap.get(reportRevisionId) ?? []) {
    byId.set(rev.review_id, rev);
  }
  const sortedIds = sortIds([...byId.keys()]);
  const records: ReviewRecord[] = [];
  for (const id of sortedIds) {
    const rec = byId.get(id);
    if (rec !== undefined) {
      records.push(rec);
    }
  }
  return { records, missing_review_ids: sortIds(missing) };
}

/** 计算冻结的 9 键 ValidationRun.input_hashes（N02 §8.2，每键均为 64 位小写十六进制 SHA-256）。 */
export function computeValidationInputHashes(params: {
  task_spec_hash: string;
  snapshot_manifest_hash: string;
  report_tree_hash: string;
  citation_manifest_hash: string;
  artifact_sha256: string;
  validation_policy_hash: string;
  validator_build: string;
  renderer_build: string;
  sorted_review_records: readonly ReviewRecord[];
}): ValidationInputHashes {
  return {
    task_spec_hash: params.task_spec_hash,
    snapshot_manifest_hash: params.snapshot_manifest_hash,
    report_tree_hash: params.report_tree_hash,
    citation_manifest_hash: params.citation_manifest_hash,
    artifact_sha256: params.artifact_sha256,
    validation_policy_hash: params.validation_policy_hash,
    validator_build_hash: stableHash({ validator_build: params.validator_build }),
    renderer_build_hash: stableHash({ renderer_build: params.renderer_build }),
    review_records_set_hash: stableHash(params.sorted_review_records),
  };
}

function compareReviewsChronologically(a: ReviewRecord, b: ReviewRecord): number {
  if (a.reviewed_at !== b.reviewed_at) {
    return a.reviewed_at < b.reviewed_at ? -1 : 1;
  }
  if (a.review_id === b.review_id) {
    return 0;
  }
  return a.review_id < b.review_id ? -1 : 1;
}

/**
 * 校验 reviewed 政策下所有预先声明的 key_claim_revision_ids 是否具备针对当前修订与
 * 权威 input_hash 的有效人工复核（N02 §8.3.2 规则 3 / §8.4 第 8 步）：
 *   - 允许直接对 claim_revision 登记的未推翻 passed_human 复核；
 *   - 或（针对非 inference 结论）至少一条可解析 supports 链接具备未推翻 passed_human 复核；
 *   - 复核记录的 input_hash 必须精确匹配实时重算值，防篡改或 A14 旧复核误继承。
 */
export function verifyHumanReviewForKeyClaims(params: {
  key_claim_revision_ids: readonly string[];
  claims_by_id: ReadonlyMap<string, ClaimRevision>;
  links_by_claim_id: ReadonlyMap<string, readonly EvidenceLinkRevision[]>;
  anchors_by_id: ReadonlyMap<string, EvidenceAnchor>;
  reviews: readonly ReviewRecord[];
}): { ok: boolean; missing_claim_revision_ids: string[] } {
  const claimReviewsById = new Map<string, ReviewRecord[]>();
  const linkReviewsById = new Map<string, ReviewRecord[]>();

  for (const rev of params.reviews) {
    if (rev.subject_type === 'claim_revision') {
      const list = claimReviewsById.get(rev.subject_revision_id) ?? [];
      list.push(rev);
      claimReviewsById.set(rev.subject_revision_id, list);
    } else if (rev.subject_type === 'evidence_link_revision') {
      const list = linkReviewsById.get(rev.subject_revision_id) ?? [];
      list.push(rev);
      linkReviewsById.set(rev.subject_revision_id, list);
    }
  }

  const missing: string[] = [];
  for (const claimId of params.key_claim_revision_ids) {
    const claim = params.claims_by_id.get(claimId);
    if (!claim) {
      missing.push(claimId);
      continue;
    }

    // 路径 1：针对当前 claim_revision 的最新人工复核为 passed_human 且 input_hash 精确匹配。
    const expectedClaimHash = computeClaimReviewInputHash(claim);
    const claimHumanReviews = (claimReviewsById.get(claimId) ?? [])
      .filter((r) => r.method === 'human' && r.input_hash === expectedClaimHash)
      .sort(compareReviewsChronologically);
    const latestClaimHuman = claimHumanReviews[claimHumanReviews.length - 1];
    if (latestClaimHuman?.judgement === 'passed_human') {
      continue;
    }

    // 路径 2：针对非推断结论，至少一条锚点可解析的 supports 链接具备最新 passed_human 且 input_hash 匹配。
    if (claim.kind !== 'inference') {
      const supportLinks = (params.links_by_claim_id.get(claimId) ?? []).filter(
        (l) =>
          l.relation === 'supports' &&
          l.anchor_ids.length > 0 &&
          l.anchor_ids.every((aid) => params.anchors_by_id.has(aid)),
      );
      const anySupportHumanPassed = supportLinks.some((link) => {
        const expectedLinkHash = computeEvidenceLinkReviewInputHash(
          link,
          claim,
          params.anchors_by_id,
        );
        const linkHumanReviews = (linkReviewsById.get(link.evidence_link_revision_id) ?? [])
          .filter((r) => r.method === 'human' && r.input_hash === expectedLinkHash)
          .sort(compareReviewsChronologically);
        const latest = linkHumanReviews[linkHumanReviews.length - 1];
        return latest?.judgement === 'passed_human';
      });
      if (anySupportHumanPassed) {
        continue;
      }
    }

    missing.push(claimId);
  }

  return {
    ok: missing.length === 0,
    missing_claim_revision_ids: sortIds(missing),
  };
}

/**
 * 严格按 N02 §8.3.2 8 级优先级短路判定表计算 delivery_eligibility（纯函数）：
 *   1. V0/V1/V4 任一 !== 'passed' → 'blocked'
 *   2. 存在任意 severity === 'blocks_delivery' finding → 'blocked'
 *   3. reviewed 政策且缺少关键结论有效人工复核 → 'blocked'（绝不降级）
 *   4. exploratory 政策且 V2 === 'not_run' → 'blocked'
 *   5. exploratory 政策 → allow_partial_delivery ? 'partial_only' : 'blocked'（永不 complete）
 *   6. standard/reviewed 且 V0..V4 全部 'passed'、无 blocks_complete_delivery、全部关键问题 'answered' → 'complete'
 *   7. standard/reviewed 且 allow_partial_delivery=true、V2 !== 'not_run'、V3 !== 'not_run'、
 *      全部未完整回答的关键问题均有显式 gap 节点且无未呈现关键冲突 → 'partial_only'
 *   8. 其余全部情况 → 'blocked'
 */
export function determineDeliveryEligibility(params: {
  policy: 'exploratory' | 'standard' | 'reviewed';
  allow_partial_delivery: boolean;
  layer_results: ValidationLayerResults;
  findings: readonly ValidationFinding[];
  critical_question_coverage: readonly QuestionCoverageRecord[];
  human_review_verified: boolean;
}): 'complete' | 'partial_only' | 'blocked' {
  const {
    policy,
    allow_partial_delivery: allowPartial,
    layer_results: lr,
    findings,
    critical_question_coverage: coverage,
    human_review_verified: humanOk,
  } = params;

  // 优先级 1：硬分层 V0/V1/V4
  if (lr.V0 !== 'passed' || lr.V1 !== 'passed' || lr.V4 !== 'passed') {
    return 'blocked';
  }
  // 优先级 2：任意 blocks_delivery 发现
  if (findings.some((f) => f.severity === 'blocks_delivery')) {
    return 'blocked';
  }
  // 优先级 3：reviewed 政策人工复核硬门槛（绝不降级）
  if (policy === 'reviewed' && !humanOk) {
    return 'blocked';
  }
  // 优先级 4：exploratory 必须已运行 V2
  if (policy === 'exploratory' && lr.V2 === 'not_run') {
    return 'blocked';
  }
  // 优先级 5：exploratory 永不 complete，仅在政策允许阶段稿时为 partial_only
  if (policy === 'exploratory') {
    return allowPartial ? 'partial_only' : 'blocked';
  }

  const hasBlocksComplete = findings.some((f) => f.severity === 'blocks_complete_delivery');
  const keyQuestions = coverage.filter((q) => q.is_key);
  const allKeyQuestionsAnswered = keyQuestions.every((q) => q.status === 'answered');

  // 优先级 6：standard / reviewed 完整交付条件
  if (
    lr.V0 === 'passed' &&
    lr.V1 === 'passed' &&
    lr.V2 === 'passed' &&
    lr.V3 === 'passed' &&
    lr.V4 === 'passed' &&
    !hasBlocksComplete &&
    allKeyQuestionsAnswered
  ) {
    return 'complete';
  }

  // 优先级 7：standard / reviewed 阶段交付条件（V2/V3 已运行、政策允许、全部未回答关键问题均显式标 gap、无未呈现关键冲突）
  const allIncompleteKeyHaveGap = keyQuestions
    .filter((q) => q.status !== 'answered')
    .every((q) => q.gap_node_ids.length > 0);
  const hasUnshownConflict = findings.some((f) => f.code === 'UNSHOWN_CONFLICT');
  if (
    allowPartial &&
    lr.V2 !== 'not_run' &&
    lr.V3 !== 'not_run' &&
    allIncompleteKeyHaveGap &&
    !hasUnshownConflict
  ) {
    return 'partial_only';
  }

  // 优先级 8：保守阻断
  return 'blocked';
}

// ---------------------------------------------------------------------------
// 内部辅助：单结论未复核反驳检测与 V0–V4 分层评估核心
// ---------------------------------------------------------------------------

function makeFinding(
  input: Omit<ValidationFinding, 'finding_id'> & { finding_id?: string },
): ValidationFinding {
  return {
    finding_id: input.finding_id ?? `fnd_${randomUUID()}`,
    code: input.code,
    layer: input.layer,
    severity: input.severity,
    target_type: input.target_type,
    target_revision_id: input.target_revision_id,
    message: input.message,
    repair_action: input.repair_action,
    evidence_refs: [...input.evidence_refs],
    ...(input.method !== undefined ? { method: input.method } : {}),
    ...(input.reviewer_build !== undefined ? { reviewer_build: input.reviewer_build } : {}),
  };
}

function isContradictionVersionScopeMismatch(
  claim: ClaimRevision,
  link: EvidenceLinkRevision,
  anchorsById: ReadonlyMap<string, EvidenceAnchor>,
  versionIndex: ReadonlyMap<string, SourceVersionFreshnessInfo>,
): boolean {
  const scope = claim.scope;
  if (scope.version === undefined) {
    return false;
  }
  for (const anchorId of link.anchor_ids) {
    const anchor = anchorsById.get(anchorId);
    if (!anchor) {
      continue;
    }
    const label = versionIndex.get(anchor.source_version_id)?.version_label;
    if (typeof label !== 'string' || label.length === 0) {
      continue;
    }
    if (label !== scope.version) {
      return true;
    }
    if (
      scope.conditions !== undefined &&
      scope.conditions.some((cond) => cond === `exclude_version:${label}`)
    ) {
      return true;
    }
  }
  return false;
}

function isContradictionUnreviewed(reviews: readonly ReviewRecord[]): boolean {
  if (reviews.length === 0) {
    return true;
  }
  const sorted = [...reviews].sort(compareReviewsChronologically);
  const latest = sorted[sorted.length - 1];
  return latest.judgement === 'needs_review';
}

function isContradictionDismissedByReview(
  reviews: readonly ReviewRecord[],
  reviewPolicy: ReviewLevel,
): boolean {
  const sorted = [...reviews].sort(compareReviewsChronologically);
  let lastHumanIdx = -1;
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    if (sorted[i].method === 'human') {
      lastHumanIdx = i;
      break;
    }
  }
  if (lastHumanIdx >= 0) {
    const lastHuman = sorted[lastHumanIdx];
    if (lastHuman.judgement === 'passed_human') {
      return false;
    }
    if (lastHuman.judgement === 'rejected') {
      return true;
    }
    return false;
  }
  if (reviewPolicy === 'human_reviewed_scoped') {
    return false;
  }
  const latest = sorted[sorted.length - 1];
  return latest !== undefined && latest.judgement === 'rejected';
}

function validateProviderFinding(
  raw: SemanticReviewFinding,
  provider: SemanticReviewProvider,
): ValidationFinding {
  if (typeof raw.code !== 'string' || raw.code.length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '语义复核发现缺少 code', {
      details: { reason: 'invalid_provider_finding' },
    });
  }
  if (!VALID_SEVERITIES.includes(raw.severity)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `语义复核发现 severity 非法：${String(raw.severity)}`, {
      details: { reason: 'invalid_provider_finding' },
    });
  }
  if (!VALID_REPAIR_ACTIONS.includes(raw.repair_action)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `语义复核发现 repair_action 非法：${String(raw.repair_action)}`, {
      details: { reason: 'invalid_provider_finding' },
    });
  }
  if (raw.method !== 'model' && raw.method !== 'human') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '语义复核发现 method 必须为 model 或 human', {
      details: { reason: 'invalid_provider_finding' },
    });
  }
  // §8.2 / §7.4：模型复核提供方绝不可自报 method='human'。
  if (provider.provider_kind === 'model' && raw.method === 'human') {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      '模型语义复核提供方不得产出 method="human" 的复核发现（§8.2）',
      {
        details: { reason: 'model_cannot_claim_human_review', code: raw.code },
      },
    );
  }
  return makeFinding({
    code: raw.code,
    layer: 'V2',
    severity: raw.severity,
    target_type: assertRequiredNonEmptyString(raw.target_type, 'target_type', 'semantic_finding'),
    target_revision_id: assertRequiredNonEmptyString(
      raw.target_revision_id,
      'target_revision_id',
      'semantic_finding',
    ),
    message: assertRequiredNonEmptyString(raw.message, 'message', 'semantic_finding'),
    repair_action: raw.repair_action,
    evidence_refs: Array.isArray(raw.evidence_refs) ? raw.evidence_refs : [],
    method: raw.method,
    reviewer_build:
      typeof raw.reviewer_build === 'string' && raw.reviewer_build.length > 0
        ? raw.reviewer_build
        : provider.reviewer_build,
  });
}

export interface EvaluateReportValidationParams {
  db: DatabaseSync;
  objectsRoot: string;
  context: RequestContext;
  report_revision_id: string;
  validation_policy_id: string;
  semantic_reviewer?: SemanticReviewProvider;
  /** 仅用于故障/政策测试显式模拟某层未执行（not_run 绝不视为 passed，E10）。 */
  skip_layers?: readonly ValidationLayer[];
  /** 可选覆盖验证器构建标识（默认取 validation_policy_revision.validator_build）。 */
  validator_build?: string;
  /** V4 是否确定性重渲染核对 artifact_sha256（默认 true）。 */
  verify_rerender?: boolean;
  signal?: AbortSignal;
}

export interface EvaluateReportValidationResult {
  validation_run: ValidationRun;
  /** A12 独立来源链计数审计摘要（claim_revision_id → 独立支持来源链数量）。 */
  independent_source_chain_counts: Record<string, number>;
  budget_actual?: Partial<BudgetTotals>;
}

/**
 * 事务外执行完整的 V0–V4 分层验证并构造符合 contracts/schemas/validation-run.schema.json 的
 * ValidationRun（只读数据库与内容对象，不修改状态）。
 */
export async function evaluateReportValidation(
  params: EvaluateReportValidationParams,
): Promise<EvaluateReportValidationResult> {
  const { db, objectsRoot, report_revision_id: reportRevisionId } = params;
  const { context, project } = verifyContextAgainstProject(db, params.context);
  const skipSet = new Set<ValidationLayer>(params.skip_layers ?? []);
  const verifyRerender = params.verify_rerender ?? true;

  // 入口边界：报告修订必须存在且属于当前项目（不泄漏跨项目存在性）。
  const revision = loadReportRevisionRow(db, context.project_id, reportRevisionId);
  if (!revision) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告修订不存在或不属于当前项目', {
      details: { reason: 'report_revision_not_found', report_revision_id: reportRevisionId },
    });
  }
  const snapshot = loadResearchSnapshotRow(db, context.project_id, revision.snapshot_id);
  if (!snapshot) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告关联的研究快照不存在', {
      details: { reason: 'snapshot_not_found', snapshot_id: revision.snapshot_id },
    });
  }
  requireGrant(context, 'task', snapshot.task_id, 'read');

  const task = loadTaskRow(db, context.project_id, snapshot.task_id);
  if (!task) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告关联的任务不存在', {
      details: { reason: 'task_not_found', task_id: snapshot.task_id },
    });
  }

  const currentSpecRow = loadTaskSpecRevisionRow(db, context.project_id, task.task_id, task.spec_revision);
  if (!currentSpecRow) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '任务缺少当前规格材料（missing_recovery_material）', {
      details: { reason: 'missing_recovery_material', task_id: task.task_id },
    });
  }
  const currentSpec = readCanonicalJsonObject<TaskSpec>(
    db,
    objectsRoot,
    context.project_id,
    currentSpecRow.spec_object_id,
    currentSpecRow.spec_hash,
  );
  for (const corpusId of currentSpec.corpus_ids) {
    requireGrant(context, 'corpus', corpusId, 'read');
  }

  // 政策必须已登记且与请求一致（禁止切换弱政策）。
  const requestedPolicyRow: ValidationPolicyRevisionRow | undefined = loadValidationPolicyRevisionRow(
    db,
    context.project_id,
    params.validation_policy_id,
  );
  if (!requestedPolicyRow) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '请求的验证政策不存在或不属于当前项目', {
      details: {
        reason: 'validation_policy_not_found',
        validation_policy_id: params.validation_policy_id,
      },
    });
  }
  if (
    params.validation_policy_id !== revision.validation_policy_id ||
    params.validation_policy_id !== currentSpecRow.validation_policy_id
  ) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      'report.validate 的 validation_policy_id 必须与任务规格及报告修订一致，禁止切换弱政策',
      {
        details: {
          reason: 'validation_policy_mismatch',
          requested_policy_id: params.validation_policy_id,
          report_policy_id: revision.validation_policy_id,
          task_policy_id: currentSpecRow.validation_policy_id,
        },
      },
    );
  }
  const policySpec = readCanonicalJsonObject<ImmutableValidationPolicySpec>(
    db,
    objectsRoot,
    context.project_id,
    requestedPolicyRow.policy_object_id,
    requestedPolicyRow.policy_hash,
  );

  const effectiveValidatorBuild = params.validator_build ?? requestedPolicyRow.validator_build;
  const payloadRow: ReportPayloadRow | undefined = loadReportPayloadRow(
    db,
    context.project_id,
    reportRevisionId,
  );

  const layerResults: ValidationLayerResults = {
    V0: 'not_run',
    V1: 'not_run',
    V2: 'not_run',
    V3: 'not_run',
    V4: 'not_run',
  };
  const findings: ValidationFinding[] = [];
  let coverage: QuestionCoverageRecord[] = [];
  const independentChainCounts: Record<string, number> = {};
  let humanReviewVerified = policySpec.policy !== 'reviewed';
  let budgetActual: Partial<BudgetTotals> | undefined;

  const collectedReviews = collectValidationReviewRecords(
    db,
    context.project_id,
    snapshot,
    reportRevisionId,
  );

  // -------------------------------------------------------------------------
  // Layer V0：身份、归属、授权、修订、非删除状态与运行时结构校验
  // -------------------------------------------------------------------------
  let v0HardShortCircuit = false;
  let reportTree: ReportTree | undefined;
  let citationManifest: CitationManifest | undefined;
  let svMeta: Map<string, SourceVersionMetadataRow> = new Map();
  let registry: ReturnType<typeof buildSnapshotRegistryFromDb> | undefined;
  let reportIndex: ReportIndex | undefined;
  let treeStructuralFindings: ValidationFinding[] = [];

  if (!skipSet.has('V0')) {
    const v0StartCount = findings.length;

    if (snapshot.state === 'revoked') {
      v0HardShortCircuit = true;
      findings.push(
        makeFinding({
          code: 'SNAPSHOT_REVOKED',
          layer: 'V0',
          severity: 'blocks_delivery',
          target_type: 'research_snapshot',
          target_revision_id: snapshot.snapshot_id,
          message: '研究快照已撤销，阻断验证与交付（D09 / E09）',
          repair_action: 'reauthorize',
          evidence_refs: [snapshot.snapshot_id],
        }),
      );
    } else if (snapshot.state !== 'sealed') {
      v0HardShortCircuit = true;
      findings.push(
        makeFinding({
          code: 'SNAPSHOT_NOT_SEALED',
          layer: 'V0',
          severity: 'blocks_delivery',
          target_type: 'research_snapshot',
          target_revision_id: snapshot.snapshot_id,
          message: `研究快照当前状态为 ${snapshot.state}，必须已 sealed（D06）`,
          repair_action: 'reauthorize',
          evidence_refs: [snapshot.snapshot_id],
        }),
      );
    }

    if (snapshot.policy_epoch !== project.policy_epoch) {
      v0HardShortCircuit = true;
      findings.push(
        makeFinding({
          code: 'POLICY_EPOCH_MISMATCH',
          layer: 'V0',
          severity: 'blocks_delivery',
          target_type: 'research_snapshot',
          target_revision_id: snapshot.snapshot_id,
          message: '快照策略纪元落后于当前项目 policy_epoch，请重新授权并封存快照（E09）',
          repair_action: 'reauthorize',
          evidence_refs: [snapshot.snapshot_id],
        }),
      );
    }

    let snapshotSpecRev: number | undefined;
    try {
      snapshotSpecRev = parseSpecRevision(snapshot.task_spec_revision);
    } catch {
      v0HardShortCircuit = true;
      findings.push(
        makeFinding({
          code: 'INVALID_SPEC_REVISION_FORMAT',
          layer: 'V0',
          severity: 'blocks_delivery',
          target_type: 'research_snapshot',
          target_revision_id: snapshot.snapshot_id,
          message: '快照 task_spec_revision 不符合 §6.3 规范十进制格式',
          repair_action: 'reauthorize',
          evidence_refs: [snapshot.snapshot_id],
        }),
      );
    }
    if (snapshotSpecRev !== undefined && snapshotSpecRev !== task.spec_revision) {
      findings.push(
        makeFinding({
          code: 'SPEC_REVISION_STALE',
          layer: 'V0',
          severity: 'blocks_delivery',
          target_type: 'task',
          target_revision_id: task.task_id,
          message: `快照规格修订（${snapshotSpecRev}）落后于当前任务规格修订（${task.spec_revision}）`,
          repair_action: 'revise_claim',
          evidence_refs: [snapshot.snapshot_id, task.task_id],
        }),
      );
    }

    // 检查预先声明的关键问题未被降级。
    const specQuestionsById = new Map(currentSpec.questions.map((q) => [q.question_id, q]));
    for (const keyQid of policySpec.key_question_ids) {
      const q = specQuestionsById.get(keyQid);
      if (!q || !q.is_key) {
        findings.push(
          makeFinding({
            code: 'KEY_QUESTION_DEMOTED',
            layer: 'V0',
            severity: 'blocks_delivery',
            target_type: 'question',
            target_revision_id: keyQid,
            message: `关键问题 ${keyQid} 不存在于任务规格或被取消关键地位（§6.3）`,
            repair_action: 'revise_claim',
            evidence_refs: [keyQid, policySpec.validation_policy_id],
          }),
        );
      }
    }

    // 检查快照资料归属任务授权资料集/固定版本，且底层内容对象均未删除且 visible。
    const allowedSourceVersions = new Set<string>([
      ...listActiveCorpusSourceVersionIds(db, context.project_id, currentSpec.corpus_ids),
      ...(currentSpec.pinned_source_version_ids ?? []),
    ]);
    svMeta = loadSourceVersionMetadataMap(db, context.project_id, snapshot.source_version_ids);
    for (const svId of snapshot.source_version_ids) {
      const meta = svMeta.get(svId);
      if (!meta) {
        v0HardShortCircuit = true;
        findings.push(
          makeFinding({
            code: 'SOURCE_VERSION_MISSING',
            layer: 'V0',
            severity: 'blocks_delivery',
            target_type: 'source_version',
            target_revision_id: svId,
            message: `快照引用的资料版本 ${svId} 不存在或不属于当前项目`,
            repair_action: 'reauthorize',
            evidence_refs: [svId],
          }),
        );
        continue;
      }
      if (meta.object_state === 'deleted') {
        v0HardShortCircuit = true;
        findings.push(
          makeFinding({
            code: 'SOURCE_CONTENT_DELETED',
            layer: 'V0',
            severity: 'blocks_delivery',
            target_type: 'source_version',
            target_revision_id: svId,
            message: `快照底层资料内容已删除（D09 / E09）：${svId}`,
            repair_action: 'reauthorize',
            evidence_refs: [svId, meta.object_id],
          }),
        );
        continue;
      }
      if (meta.object_state !== 'visible') {
        v0HardShortCircuit = true;
        findings.push(
          makeFinding({
            code: 'SOURCE_CONTENT_NOT_VISIBLE',
            layer: 'V0',
            severity: 'blocks_delivery',
            target_type: 'source_version',
            target_revision_id: svId,
            message: `快照底层资料内容未处于 visible 状态（A21）：${svId}`,
            repair_action: 'reauthorize',
            evidence_refs: [svId, meta.object_id],
          }),
        );
        continue;
      }
      if (!allowedSourceVersions.has(svId)) {
        v0HardShortCircuit = true;
        findings.push(
          makeFinding({
            code: 'SOURCE_OUTSIDE_TASK_CORPUS',
            layer: 'V0',
            severity: 'blocks_delivery',
            target_type: 'source_version',
            target_revision_id: svId,
            message: `资料版本 ${svId} 不在当前任务授权资料集或固定版本范围内`,
            repair_action: 'reauthorize',
            evidence_refs: [svId],
          }),
        );
      }
    }

    // 检查快照复核记录无缺失。
    for (const missingRevId of collectedReviews.missing_review_ids) {
      findings.push(
        makeFinding({
          code: 'REVIEW_RECORD_MISSING',
          layer: 'V0',
          severity: 'blocks_delivery',
          target_type: 'review_record',
          target_revision_id: missingRevId,
          message: `快照引用的复核记录 ${missingRevId} 不存在或不属于当前项目`,
          repair_action: 'add_evidence',
          evidence_refs: [missingRevId],
        }),
      );
    }

    // 检查 report_payload 与 ReportTree / CitationManifest 内容对象完整性。
    if (!payloadRow) {
      v0HardShortCircuit = true;
      findings.push(
        makeFinding({
          code: 'MISSING_RECOVERY_MATERIAL',
          layer: 'V0',
          severity: 'blocks_delivery',
          target_type: 'report_revision',
          target_revision_id: reportRevisionId,
          message: '报告修订缺少 report_payload 正文对象绑定，无法恢复或验证（E14）',
          repair_action: 'rerender',
          evidence_refs: [reportRevisionId],
        }),
      );
    } else if (!v0HardShortCircuit) {
      try {
        const rawTree = readCanonicalJsonObject<unknown>(
          db,
          objectsRoot,
          context.project_id,
          payloadRow.tree_object_id,
          revision.tree_hash,
        );
        reportTree = validateReportTreeSchema(rawTree);
      } catch (err) {
        v0HardShortCircuit = true;
        const msg = err instanceof Error ? err.message : String(err);
        findings.push(
          makeFinding({
            code:
              err instanceof ResearchCoreError && err.code === ACCESS_REVOKED
                ? 'REPORT_TREE_DELETED'
                : 'REPORT_TREE_INVALID',
            layer: 'V0',
            severity: 'blocks_delivery',
            target_type: 'report_revision',
            target_revision_id: reportRevisionId,
            message: `ReportTree 对象读取或 Schema 校验失败：${msg}`,
            repair_action:
              err instanceof ResearchCoreError && err.code === ACCESS_REVOKED
                ? 'reauthorize'
                : 'rerender',
            evidence_refs: [reportRevisionId, payloadRow.tree_object_id],
          }),
        );
      }

      try {
        citationManifest = readCanonicalJsonObject<CitationManifest>(
          db,
          objectsRoot,
          context.project_id,
          payloadRow.citation_object_id,
          revision.citation_manifest_hash,
        );
      } catch (err) {
        v0HardShortCircuit = true;
        const msg = err instanceof Error ? err.message : String(err);
        findings.push(
          makeFinding({
            code:
              err instanceof ResearchCoreError && err.code === ACCESS_REVOKED
                ? 'CITATION_MANIFEST_DELETED'
                : 'CITATION_MANIFEST_INVALID',
            layer: 'V0',
            severity: 'blocks_delivery',
            target_type: 'report_revision',
            target_revision_id: reportRevisionId,
            message: `CitationManifest 对象读取或哈希校验失败：${msg}`,
            repair_action:
              err instanceof ResearchCoreError && err.code === ACCESS_REVOKED
                ? 'reauthorize'
                : 'rerender',
            evidence_refs: [reportRevisionId, payloadRow.citation_object_id],
          }),
        );
      }
    }

    if (!v0HardShortCircuit && reportTree !== undefined) {
      registry = buildSnapshotRegistryFromDb(db, context.project_id, {
        source_version_ids: snapshot.source_version_ids,
        parse_revision_ids: snapshot.parse_revision_ids,
        claim_revision_ids: snapshot.claim_revision_ids,
        evidence_link_revision_ids: snapshot.evidence_link_revision_ids,
        review_record_ids: snapshot.review_record_ids,
        claim_dependency_ids: snapshot.claim_dependency_ids,
      });
      reportIndex = {
        claims_by_id: registry.claims_by_id,
        evidence_links_by_id: registry.evidence_links_by_id,
        anchors_by_id: registry.anchors_by_id,
        claim_dependencies_by_id: registry.claim_dependencies_by_id,
      };

      // 快照内推断依赖 DAG 无环检查（A13）。
      const depEdges = [...registry.claim_dependencies_by_id.values()].map((d) => ({
        parent_claim_revision_id: d.parent_claim_revision_id,
        child_claim_revision_id: d.child_claim_revision_id,
      }));
      if (hasClaimDependencyCycle(depEdges)) {
        findings.push(
          makeFinding({
            code: 'DEPENDENCY_CYCLE_DETECTED',
            layer: 'V0',
            severity: 'blocks_delivery',
            target_type: 'research_snapshot',
            target_revision_id: snapshot.snapshot_id,
            message: '快照内的推断依赖图存在环（A13）',
            repair_action: 'revise_claim',
            evidence_refs: [snapshot.snapshot_id],
          }),
        );
      }

      // 复用 report.ts 纯函数结构校验；按发现的 layer 分流到 V0 / V1 / V2 / V3。
      try {
        treeStructuralFindings = validateReportTree(reportTree, snapshot, reportIndex);
      } catch (err) {
        v0HardShortCircuit = true;
        findings.push(
          makeFinding({
            code: 'REPORT_TREE_PRECONDITION_FAILED',
            layer: 'V0',
            severity: 'blocks_delivery',
            target_type: 'report_revision',
            target_revision_id: reportRevisionId,
            message: err instanceof Error ? err.message : String(err),
            repair_action: 'rerender',
            evidence_refs: [reportRevisionId],
          }),
        );
      }
      for (const f of treeStructuralFindings) {
        if (f.layer === 'V0') {
          findings.push(makeFinding({ ...f, severity: 'blocks_delivery' }));
        }
      }
    }

    layerResults.V0 = findings.length === v0StartCount ? 'passed' : 'failed';
  }

  // 预读磁盘产物（供 V1 引用对应核验与 V4 产物完整性核验共享，不提前抛出，全部转为结构化发现）。
  let artifactReadState:
    | { ok: true; bytes: Uint8Array; sha256: string; markdown: string }
    | { ok: false; code: string; message: string; repair_action: RepairAction } = {
    ok: false,
    code: 'ARTIFACT_MISSING',
    message: '报告修订尚未挂接渲染产物（artifact_object_id 为空）',
    repair_action: 'rerender',
  };

  if (!v0HardShortCircuit && payloadRow !== undefined) {
    if (
      payloadRow.artifact_object_id === null ||
      revision.artifact_hash === undefined ||
      payloadRow.renderer_build === null
    ) {
      artifactReadState = {
        ok: false,
        code: 'ARTIFACT_MISSING',
        message: '报告修订缺少已挂接的渲染产物或元数据（artifact_object_id / artifact_hash / renderer_build）',
        repair_action: 'rerender',
      };
    } else {
      const objRow = db
        .prepare(
          `SELECT object_id, sha256, object_state
             FROM content_object
            WHERE project_id = ? AND object_id = ?`,
        )
        .get(context.project_id, payloadRow.artifact_object_id) as
        | { object_id: string; sha256: string; object_state: string }
        | undefined;
      if (!objRow) {
        artifactReadState = {
          ok: false,
          code: 'ARTIFACT_MISSING',
          message: `产物内容对象 ${payloadRow.artifact_object_id} 不存在`,
          repair_action: 'rerender',
        };
      } else if (objRow.object_state === 'deleted') {
        artifactReadState = {
          ok: false,
          code: 'ARTIFACT_DELETED',
          message: `产物内容对象 ${payloadRow.artifact_object_id} 已标记删除（D09 / E09）`,
          repair_action: 'reauthorize',
        };
      } else if (objRow.object_state !== 'visible') {
        artifactReadState = {
          ok: false,
          code: 'ARTIFACT_NOT_VISIBLE',
          message: `产物内容对象 ${payloadRow.artifact_object_id} 非 visible 状态（A21）`,
          repair_action: 'rerender',
        };
      } else if (objRow.sha256 !== revision.artifact_hash) {
        artifactReadState = {
          ok: false,
          code: 'ARTIFACT_HASH_MISMATCH',
          message: 'content_object.sha256 与 report_revision.artifact_hash 不一致',
          repair_action: 'rerender',
        };
      } else {
        try {
          const bytes = readContentObject(
            db,
            objectsRoot,
            context.project_id,
            payloadRow.artifact_object_id,
          );
          const actualSha = createHash('sha256').update(bytes).digest('hex');
          if (actualSha !== revision.artifact_hash) {
            artifactReadState = {
              ok: false,
              code: 'ARTIFACT_HASH_MISMATCH',
              message: '磁盘产物字节重算 SHA-256 与 report_revision.artifact_hash 不一致（E11）',
              repair_action: 'rerender',
            };
          } else {
            try {
              const markdown = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
              artifactReadState = { ok: true, bytes, sha256: actualSha, markdown };
            } catch {
              artifactReadState = {
                ok: false,
                code: 'ARTIFACT_INVALID_UTF8',
                message: '磁盘产物不是合法 UTF-8 文本（E11）',
                repair_action: 'rerender',
              };
            }
          }
        } catch {
          artifactReadState = {
            ok: false,
            code: 'ARTIFACT_UNREADABLE',
            message: '磁盘产物文件丢失或不可读取（E11）',
            repair_action: 'rerender',
          };
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Layer V1：码点 span/quote/hash 重算、版本链、CitationManifest 与渲染引用对应
  // -------------------------------------------------------------------------
  if (
    !skipSet.has('V1') &&
    !v0HardShortCircuit &&
    reportTree !== undefined &&
    citationManifest !== undefined &&
    registry !== undefined &&
    reportIndex !== undefined
  ) {
    const v1StartCount = findings.length;

    // 1) 来自 validateReportTree 的 V1 结构发现。
    for (const f of treeStructuralFindings) {
      if (f.layer === 'V1') {
        findings.push(makeFinding({ ...f, severity: 'blocks_delivery' }));
      }
    }

    // 2) 对快照内全部 EvidenceAnchor 重算码点 span / quote / quote_sha256 与版本链一致性。
    const snapshotSvSet = new Set(snapshot.source_version_ids);
    const snapshotParseSet = new Set(snapshot.parse_revision_ids);
    const allAnchors = [...registry.anchors_by_id.values()];
    const blockIds = allAnchors.map((a) => a.block_id);
    const blocksById = loadDocumentBlocksByIds(db, context.project_id, blockIds);

    for (const anchor of allAnchors) {
      const block = blocksById.get(anchor.block_id);
      if (!block) {
        findings.push(
          makeFinding({
            code: 'ANCHOR_BLOCK_MISSING',
            layer: 'V1',
            severity: 'blocks_delivery',
            target_type: 'evidence_anchor',
            target_revision_id: anchor.anchor_id,
            message: `锚点 ${anchor.anchor_id} 指向的文档块 ${anchor.block_id} 不存在`,
            repair_action: 'repair_anchor',
            evidence_refs: [anchor.anchor_id, anchor.block_id],
          }),
        );
        continue;
      }

      if (sha256Hex(block.text) !== block.text_sha256) {
        findings.push(
          makeFinding({
            code: 'BLOCK_TEXT_HASH_MISMATCH',
            layer: 'V1',
            severity: 'blocks_delivery',
            target_type: 'document_block',
            target_revision_id: block.block_id,
            message: `文档块 ${block.block_id} 正文重算 SHA-256 与 text_sha256 不一致`,
            repair_action: 'repair_anchor',
            evidence_refs: [anchor.anchor_id, block.block_id],
          }),
        );
      }

      if (
        block.parse_revision_id !== anchor.parse_revision_id ||
        block.source_version_id !== anchor.source_version_id ||
        !snapshotSvSet.has(anchor.source_version_id) ||
        !snapshotParseSet.has(anchor.parse_revision_id)
      ) {
        findings.push(
          makeFinding({
            code: 'VERSION_CHAIN_MISMATCH',
            layer: 'V1',
            severity: 'blocks_delivery',
            target_type: 'evidence_anchor',
            target_revision_id: anchor.anchor_id,
            message: `锚点 ${anchor.anchor_id} 的版本/解析/块链与快照或块记录不一致`,
            repair_action: 'repair_anchor',
            evidence_refs: [
              anchor.anchor_id,
              anchor.source_version_id,
              anchor.parse_revision_id,
              anchor.block_id,
            ],
          }),
        );
      }

      try {
        verifyAnchor(anchor, block.text);
      } catch (err) {
        findings.push(
          makeFinding({
            code: 'ANCHOR_MISMATCH',
            layer: 'V1',
            severity: 'blocks_delivery',
            target_type: 'evidence_anchor',
            target_revision_id: anchor.anchor_id,
            message: err instanceof Error ? err.message : '锚点码点切片或引文哈希核验失败',
            repair_action: 'repair_anchor',
            evidence_refs: [anchor.anchor_id, anchor.block_id],
          }),
        );
      }
    }

    // 3) 重算 CitationManifest 并交叉比对 report_revision.citation_manifest_hash 与表行。
    if (treeStructuralFindings.length === 0) {
      try {
        const expectedManifest = buildCitationManifest(reportTree, reportRevisionId, reportIndex);
        if (stableHash(expectedManifest) !== revision.citation_manifest_hash) {
          findings.push(
            makeFinding({
              code: 'CITATION_MANIFEST_MISMATCH',
              layer: 'V1',
              severity: 'blocks_delivery',
              target_type: 'report_revision',
              target_revision_id: reportRevisionId,
              message: '重算 CitationManifest 哈希与 report_revision.citation_manifest_hash 不一致',
              repair_action: 'rerender',
              evidence_refs: [reportRevisionId],
            }),
          );
        }
      } catch (err) {
        findings.push(
          makeFinding({
            code: 'CITATION_MANIFEST_BUILD_FAILED',
            layer: 'V1',
            severity: 'blocks_delivery',
            target_type: 'report_revision',
            target_revision_id: reportRevisionId,
            message: err instanceof Error ? err.message : '重算引用清单失败',
            repair_action: 'rerender',
            evidence_refs: [reportRevisionId],
          }),
        );
      }
    }

    // 校验表内 citation_manifest_entry 与 canonical CitationManifest 完全对应且编号 1..k 连续。
    const tableEntries = loadCitationManifestEntries(db, context.project_id, reportRevisionId);
    let tableMatches = tableEntries.length === citationManifest.entries.length;
    if (tableMatches) {
      for (let i = 0; i < tableEntries.length; i += 1) {
        const tE = tableEntries[i];
        const mE = citationManifest.entries[i];
        if (
          tE.number !== i + 1 ||
          mE.number !== i + 1 ||
          tE.claim_revision_id !== mE.claim_revision_id ||
          stableHash(tE.evidence_link_revision_ids) !== stableHash(mE.evidence_link_revision_ids) ||
          stableHash(tE.anchor_ids) !== stableHash(mE.anchor_ids) ||
          stableHash(tE.source_version_ids) !== stableHash(mE.source_version_ids)
        ) {
          tableMatches = false;
          break;
        }
      }
    }
    if (!tableMatches) {
      findings.push(
        makeFinding({
          code: 'CITATION_TABLE_MISMATCH',
          layer: 'V1',
          severity: 'blocks_delivery',
          target_type: 'report_revision',
          target_revision_id: reportRevisionId,
          message: 'citation_manifest_entry 表记录与 CitationManifest 内容对象不一致或编号不连续',
          repair_action: 'rerender',
          evidence_refs: [reportRevisionId],
        }),
      );
    }

    // 4) 若磁盘产物可读，校验正文与引用清单区 [N] 编号与 CitationManifest 一一对应。
    if (artifactReadState.ok && payloadRow?.renderer_build) {
      const mdCheck = verifyRenderedMarkdownArtifact(
        artifactReadState.markdown,
        citationManifest,
        reportRevisionId,
        payloadRow.renderer_build,
      );
      for (const issue of mdCheck.issues) {
        if (
          issue.code === 'MISSING_CITATION_SECTION' ||
          issue.code === 'MISSING_RENDERED_CITATION' ||
          issue.code === 'MISSING_MANIFEST_FOOTNOTE' ||
          issue.code === 'DANGLING_RENDERED_CITATION'
        ) {
          findings.push(
            makeFinding({
              code: 'CITATION_RENDER_MISMATCH',
              layer: 'V1',
              severity: 'blocks_delivery',
              target_type: 'report_revision',
              target_revision_id: reportRevisionId,
              message: `渲染产物引用编号与 CitationManifest 不一致：${issue.message}`,
              repair_action: 'rerender',
              evidence_refs: [reportRevisionId, payloadRow.artifact_object_id ?? reportRevisionId],
            }),
          );
        }
      }
    }

    layerResults.V1 = findings.length === v1StartCount ? 'passed' : 'failed';
  }

  // 预计算各结论的实时认识状态、新鲜度、链接归属与来源链映射（供 V2 与 V3 共享）。
  const recomputedEpistemicByClaim = new Map<string, ClaimRevision['epistemic_status']>();
  const recomputedFreshnessByClaim = new Map<string, ClaimRevision['freshness_status']>();
  const linksByClaimId = new Map<string, EvidenceLinkRevision[]>();
  const reviewsByLinkId = new Map<string, ReviewRecord[]>();
  const versionIndex = new Map<string, SourceVersionFreshnessInfo>();
  const reviewPolicyLevel: ReviewLevel =
    policySpec.policy === 'reviewed' ? 'human_reviewed_scoped' : 'model_assisted';

  if (registry !== undefined) {
    for (const [svId, meta] of svMeta.entries()) {
      versionIndex.set(svId, {
        source_version_id: svId,
        version_label: meta.version_label,
      });
    }
    for (const link of registry.evidence_links_by_id.values()) {
      const list = linksByClaimId.get(link.claim_revision_id) ?? [];
      list.push(link);
      linksByClaimId.set(link.claim_revision_id, list);
    }
    for (const rev of collectedReviews.records) {
      if (rev.subject_type === 'evidence_link_revision') {
        const list = reviewsByLinkId.get(rev.subject_revision_id) ?? [];
        list.push(rev);
        reviewsByLinkId.set(rev.subject_revision_id, list);
      }
    }
    const allDeps = [...registry.claim_dependencies_by_id.values()];
    const allLinks = [...registry.evidence_links_by_id.values()];
    // 两轮计算：先算非推断结论，再按依赖关系重算推断结论（确保上游状态传播准确）。
    const workingClaims = new Map<string, ClaimRevision>();
    for (const claim of registry.claims_by_id.values()) {
      workingClaims.set(claim.claim_revision_id, { ...claim });
    }
    const collectAnchorsForClaim = (claimId: string): EvidenceAnchor[] => {
      const seen = new Set<string>();
      const out: EvidenceAnchor[] = [];
      for (const link of linksByClaimId.get(claimId) ?? []) {
        for (const aid of link.anchor_ids) {
          if (seen.has(aid)) {
            continue;
          }
          seen.add(aid);
          const anc = registry.anchors_by_id.get(aid);
          if (anc !== undefined) {
            out.push(anc);
          }
        }
      }
      return out;
    };

    for (const claim of workingClaims.values()) {
      if (claim.kind === 'inference') {
        continue;
      }
      const ep = computeEpistemicStatus(claim, allLinks, registry.anchors_by_id, reviewsByLinkId, {
        policy: reviewPolicyLevel,
        version_index: versionIndex,
      });
      const claimAnchors = collectAnchorsForClaim(claim.claim_revision_id);
      const fr: ClaimRevision['freshness_status'] =
        claim.kind === 'recommendation' &&
        claimAnchors.length === 0 &&
        claim.scope.version === undefined &&
        claim.scope.time === undefined
          ? 'current_in_scope'
          : computeFreshnessStatus(claim, claimAnchors, versionIndex);
      claim.epistemic_status = ep;
      claim.freshness_status = fr;
      recomputedEpistemicByClaim.set(claim.claim_revision_id, ep);
      recomputedFreshnessByClaim.set(claim.claim_revision_id, fr);
    }
    // 推断结论多轮收敛至不动点（DAG 深度有界，至多 claims.size 轮）。
    const maxPasses = Math.max(1, workingClaims.size);
    for (let pass = 0; pass < maxPasses; pass += 1) {
      let changed = false;
      for (const claim of workingClaims.values()) {
        if (claim.kind !== 'inference') {
          continue;
        }
        const ep = computeEpistemicStatus(claim, allLinks, registry.anchors_by_id, reviewsByLinkId, {
          policy: reviewPolicyLevel,
          dependencies: allDeps,
          revisions_by_id: workingClaims,
          version_index: versionIndex,
        });
        const fr: ClaimRevision['freshness_status'] =
          ep === 'derived' ? 'current_in_scope' : 'review_required';
        if (claim.epistemic_status !== ep || claim.freshness_status !== fr) {
          changed = true;
        }
        claim.epistemic_status = ep;
        claim.freshness_status = fr;
        recomputedEpistemicByClaim.set(claim.claim_revision_id, ep);
        recomputedFreshnessByClaim.set(claim.claim_revision_id, fr);
      }
      if (!changed) {
        break;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Layer V2：语义支持、适用条件、冲突处理、人工复核门槛与可插拔语义复核适配
  // -------------------------------------------------------------------------
  const claimsWithUnreviewedContradiction = new Set<string>();

  if (
    !skipSet.has('V2') &&
    !v0HardShortCircuit &&
    reportTree !== undefined &&
    citationManifest !== undefined &&
    registry !== undefined
  ) {
    const v2StartCount = findings.length;
    let v2NotRun = false;

    // 1) 来自 validateReportTree 的 V2 发现（例如 N02 §9.4 CONFLICT_INVALID）。
    for (const f of treeStructuralFindings) {
      if (f.layer === 'V2') {
        findings.push(makeFinding(f));
      }
    }

    // 2) 复核记录权威 input_hash 完整性校验（防篡改或脱离修订绑定）。
    for (const rev of collectedReviews.records) {
      let expectedHash: string | null = null;
      if (rev.subject_type === 'evidence_link_revision') {
        const link = registry.evidence_links_by_id.get(rev.subject_revision_id);
        const claim = link ? registry.claims_by_id.get(link.claim_revision_id) : undefined;
        if (link && claim) {
          expectedHash = computeEvidenceLinkReviewInputHash(link, claim, registry.anchors_by_id);
        }
      } else if (rev.subject_type === 'claim_revision') {
        const claim = registry.claims_by_id.get(rev.subject_revision_id);
        if (claim) {
          expectedHash = computeClaimReviewInputHash(claim);
        }
      } else if (
        rev.subject_type === 'report_revision' &&
        rev.subject_revision_id === reportRevisionId
      ) {
        expectedHash = computeReportReviewInputHash({
          report_revision_id: revision.report_revision_id,
          snapshot_id: revision.snapshot_id,
          tree_hash: revision.tree_hash,
          citation_manifest_hash: revision.citation_manifest_hash,
          artifact_hash: revision.artifact_hash ?? null,
        });
      }
      if (expectedHash !== null && expectedHash !== rev.input_hash) {
        findings.push(
          makeFinding({
            code: 'REVIEW_INPUT_HASH_MISMATCH',
            layer: 'V2',
            severity: 'blocks_delivery',
            target_type: 'review_record',
            target_revision_id: rev.review_id,
            message: `复核记录 ${rev.review_id} 的 input_hash 与当前被复核对象不一致`,
            repair_action: 'add_evidence',
            evidence_refs: [rev.review_id, rev.subject_revision_id],
            method: rev.method,
            reviewer_build: rev.reviewer_build,
          }),
        );
      }
    }

    // 3) 逐节点检查 fact / table / inference / 适用范围（N02 §9.3 / A10）。
    const checkedScopeClaims = new Set<string>();
    const checkClaimFreshness = (claim: ClaimRevision, nodeId: string): void => {
      if (checkedScopeClaims.has(claim.claim_revision_id)) {
        return;
      }
      checkedScopeClaims.add(claim.claim_revision_id);
      const fr = recomputedFreshnessByClaim.get(claim.claim_revision_id) ?? claim.freshness_status;
      if (fr === 'out_of_scope') {
        findings.push(
          makeFinding({
            code: 'SCOPE_OUT_OF_RANGE',
            layer: 'V2',
            severity: 'blocks_delivery',
            target_type: 'claim_revision',
            target_revision_id: claim.claim_revision_id,
            message: `结论 ${claim.claim_revision_id} 超出适用范围（out_of_scope），不得作为事实写入`,
            repair_action: 'resolve_scope',
            evidence_refs: [nodeId, claim.claim_revision_id],
          }),
        );
      } else if (fr === 'review_required') {
        findings.push(
          makeFinding({
            code: 'SCOPE_REVIEW_REQUIRED',
            layer: 'V2',
            severity: 'blocks_complete_delivery',
            target_type: 'claim_revision',
            target_revision_id: claim.claim_revision_id,
            message: `结论 ${claim.claim_revision_id} 存在版本/适用范围待复核（A10 / N02 §9.1），未收窄前阻断完整交付`,
            repair_action: 'resolve_scope',
            evidence_refs: [nodeId, claim.claim_revision_id],
          }),
        );
      }
    };

    const checkFactClaim = (claimId: string, nodeId: string): void => {
      const claim = registry.claims_by_id.get(claimId);
      if (!claim) {
        return;
      }
      const ep = recomputedEpistemicByClaim.get(claimId) ?? claim.epistemic_status;
      if (claim.kind === 'inference' || claim.kind === 'recommendation') {
        findings.push(
          makeFinding({
            code: 'CLAIM_KIND_NODE_MISMATCH',
            layer: 'V2',
            severity: 'blocks_delivery',
            target_type: 'claim_revision',
            target_revision_id: claimId,
            message: `节点 ${nodeId} 将类型为 ${claim.kind} 的结论 ${claimId} 写为事实节点`,
            repair_action: 'revise_claim',
            evidence_refs: [nodeId, claimId],
          }),
        );
      }
      if (ep === 'disputed') {
        findings.push(
          makeFinding({
            code: 'DISPUTED_CLAIM_AS_FACT',
            layer: 'V2',
            severity: 'blocks_delivery',
            target_type: 'claim_revision',
            target_revision_id: claimId,
            message: `节点 ${nodeId} 将存在未消解冲突的 disputed 结论 ${claimId} 写为事实（N02 §9.3）`,
            repair_action: 'show_conflict',
            evidence_refs: [nodeId, claimId],
          }),
        );
      } else if (ep === 'insufficient') {
        findings.push(
          makeFinding({
            code: 'UNSUPPORTED_CLAIM_AS_FACT',
            layer: 'V2',
            severity: 'blocks_delivery',
            target_type: 'claim_revision',
            target_revision_id: claimId,
            message: `节点 ${nodeId} 将证据不足（insufficient）的结论 ${claimId} 写为事实（N02 §9.3）`,
            repair_action: 'add_evidence',
            evidence_refs: [nodeId, claimId],
          }),
        );
      }
      checkClaimFreshness(claim, nodeId);
    };

    for (const node of reportTree.nodes) {
      if (node.type === 'fact') {
        checkFactClaim(node.claim_revision_id, node.node_id);
      } else if (node.type === 'table') {
        for (const row of node.rows) {
          for (const cell of row) {
            if (cell.claim_revision_id !== undefined) {
              const claim = registry.claims_by_id.get(cell.claim_revision_id);
              if (claim && (claim.kind === 'reported_fact' || claim.kind === 'empirical_result')) {
                checkFactClaim(cell.claim_revision_id, node.node_id);
              } else if (claim) {
                const ep =
                  recomputedEpistemicByClaim.get(claim.claim_revision_id) ?? claim.epistemic_status;
                if (ep === 'disputed') {
                  findings.push(
                    makeFinding({
                      code: 'DISPUTED_CLAIM_AS_FACT',
                      layer: 'V2',
                      severity: 'blocks_delivery',
                      target_type: 'claim_revision',
                      target_revision_id: claim.claim_revision_id,
                      message: `表格 ${node.node_id} 引用了 disputed 结论 ${claim.claim_revision_id}`,
                      repair_action: 'show_conflict',
                      evidence_refs: [node.node_id, claim.claim_revision_id],
                    }),
                  );
                } else if (ep === 'insufficient') {
                  findings.push(
                    makeFinding({
                      code: 'UNSUPPORTED_CLAIM_AS_FACT',
                      layer: 'V2',
                      severity: 'blocks_delivery',
                      target_type: 'claim_revision',
                      target_revision_id: claim.claim_revision_id,
                      message: `表格 ${node.node_id} 引用了 insufficient 结论 ${claim.claim_revision_id}`,
                      repair_action: 'add_evidence',
                      evidence_refs: [node.node_id, claim.claim_revision_id],
                    }),
                  );
                }
                checkClaimFreshness(claim, node.node_id);
              }
            }
          }
        }
      } else if (node.type === 'inference') {
        const claim = registry.claims_by_id.get(node.claim_revision_id);
        if (claim) {
          const ep = recomputedEpistemicByClaim.get(claim.claim_revision_id) ?? claim.epistemic_status;
          if (ep !== 'derived') {
            findings.push(
              makeFinding({
                code: 'INFERENCE_UNSUPPORTED',
                layer: 'V2',
                severity: 'blocks_delivery',
                target_type: 'claim_revision',
                target_revision_id: claim.claim_revision_id,
                message: `推断节点 ${node.node_id} 引用的结论当前状态为 ${ep}（须为 derived）`,
                repair_action: ep === 'disputed' ? 'show_conflict' : 'revise_claim',
                evidence_refs: [node.node_id, claim.claim_revision_id],
              }),
            );
          }
          checkClaimFreshness(claim, node.node_id);
        }
      } else if (node.type === 'recommendation') {
        const claim = registry.claims_by_id.get(node.claim_revision_id);
        if (claim) {
          checkClaimFreshness(claim, node.node_id);
        }
      }
    }

    // 4) 检查快照内同范围待复核反驳链接（N02 §9.1 规则 4：防止跳过复核绕过冲突检查）。
    for (const claim of registry.claims_by_id.values()) {
      const ownLinks = linksByClaimId.get(claim.claim_revision_id) ?? [];
      for (const link of ownLinks) {
        if (link.relation !== 'contradicts') {
          continue;
        }
        if (
          link.anchor_ids.length === 0 ||
          !link.anchor_ids.every((aid) => registry.anchors_by_id.has(aid))
        ) {
          continue;
        }
        if (isContradictionVersionScopeMismatch(claim, link, registry.anchors_by_id, versionIndex)) {
          continue;
        }
        const linkReviews = reviewsByLinkId.get(link.evidence_link_revision_id) ?? [];
        if (isContradictionUnreviewed(linkReviews)) {
          claimsWithUnreviewedContradiction.add(claim.claim_revision_id);
          findings.push(
            makeFinding({
              code: 'CONFLICT_UNREVIEWED',
              layer: 'V2',
              severity: 'blocks_complete_delivery',
              target_type: 'evidence_link_revision',
              target_revision_id: link.evidence_link_revision_id,
              message: `结论 ${claim.claim_revision_id} 的反驳链接 ${link.evidence_link_revision_id} 尚无复核或仍为 needs_review（N02 §9.1 规则 4）`,
              repair_action: 'add_evidence',
              evidence_refs: [claim.claim_revision_id, link.evidence_link_revision_id],
            }),
          );
        }
      }
    }

    // 5) reviewed 政策人工复核硬检查（N02 §8.3.2 规则 3，绝不自动降级）。
    if (policySpec.policy === 'reviewed') {
      const humanCheck = verifyHumanReviewForKeyClaims({
        key_claim_revision_ids: policySpec.key_claim_revision_ids,
        claims_by_id: registry.claims_by_id,
        links_by_claim_id: linksByClaimId,
        anchors_by_id: registry.anchors_by_id,
        reviews: collectedReviews.records,
      });
      humanReviewVerified = humanCheck.ok;
      for (const missingClaimId of humanCheck.missing_claim_revision_ids) {
        findings.push(
          makeFinding({
            code: 'HUMAN_REVIEW_REQUIRED',
            layer: 'V2',
            severity: 'blocks_delivery',
            target_type: 'claim_revision',
            target_revision_id: missingClaimId,
            message: `reviewed 政策要求关键结论 ${missingClaimId} 具备针对当前修订与权威 input_hash 的人工复核（passed_human），绝不降级`,
            repair_action: 'add_evidence',
            evidence_refs: [missingClaimId, policySpec.validation_policy_id],
            method: 'human',
          }),
        );
      }
    }

    // 6) 可选外部/模型语义复核提供方（在写事务外执行，支持 A16、数字单位语义核验、not_run 与 RESULT_UNKNOWN）。
    if (params.semantic_reviewer !== undefined) {
      let providerOut: SemanticReviewOutput;
      try {
        providerOut = await params.semantic_reviewer.review(
          {
            project_id: context.project_id,
            task_spec: currentSpec,
            snapshot,
            report_revision: revision,
            report_tree: reportTree,
            citation_manifest: citationManifest,
            policy_spec: policySpec,
            claims: [...registry.claims_by_id.values()],
            evidence_links: [...registry.evidence_links_by_id.values()],
            anchors: [...registry.anchors_by_id.values()],
            reviews: collectedReviews.records,
          },
          params.signal,
        );
      } catch (err) {
        if (err instanceof ResearchCoreError) {
          throw err;
        }
        throw new ResearchCoreError(
          RESULT_UNKNOWN,
          '外部语义复核调用异常且结果不明，须转入 reconciling 等待核对（A24 / E07）',
          {
            details: {
              reason: 'semantic_reviewer_result_unknown',
              reviewer_build: params.semantic_reviewer.reviewer_build,
            },
          },
        );
      }
      if (providerOut.budget_actual !== undefined) {
        budgetActual = providerOut.budget_actual;
      }
      if (providerOut.status === 'not_run' || providerOut.status === 'unavailable') {
        v2NotRun = true;
      } else {
        for (const rawFinding of providerOut.findings) {
          findings.push(validateProviderFinding(rawFinding, params.semantic_reviewer));
        }
      }
    }

    if (v2NotRun) {
      layerResults.V2 = 'not_run';
    } else {
      const v2Blocking = findings
        .slice(v2StartCount)
        .some(
          (f) =>
            f.layer === 'V2' &&
            (f.severity === 'blocks_delivery' || f.severity === 'blocks_complete_delivery'),
        );
      layerResults.V2 = v2Blocking ? 'failed' : 'passed';
    }
  }

  // -------------------------------------------------------------------------
  // Layer V3：逐问题覆盖、关键问题、未呈现冲突与来源独立性（A12 / N02 §8.3.1 / §9.3）
  // -------------------------------------------------------------------------
  if (
    !skipSet.has('V3') &&
    !v0HardShortCircuit &&
    reportTree !== undefined &&
    registry !== undefined
  ) {
    const v3StartCount = findings.length;

    // 1) 来自 validateReportTree 的 V3 发现（如 gap 缺原因）。
    for (const f of treeStructuralFindings) {
      if (f.layer === 'V3') {
        findings.push(makeFinding(f));
      }
    }

    // 收集报告树中出现的结论、冲突覆盖集合与缺口节点。
    const conflictClaimIdsInTree = new Set<string>();
    const reportedClaimIdsInTree = new Set<string>();
    const gapNodeIdsByQuestion = new Map<string, string[]>();

    for (const node of reportTree.nodes) {
      if (node.type === 'fact' || node.type === 'inference' || node.type === 'recommendation') {
        reportedClaimIdsInTree.add(node.claim_revision_id);
      } else if (node.type === 'conflict') {
        for (const cid of node.claim_revision_ids) {
          conflictClaimIdsInTree.add(cid);
          reportedClaimIdsInTree.add(cid);
        }
      } else if (node.type === 'table') {
        for (const row of node.rows) {
          for (const cell of row) {
            if (cell.claim_revision_id !== undefined) {
              reportedClaimIdsInTree.add(cell.claim_revision_id);
            }
          }
        }
      } else if (node.type === 'gap') {
        const list = gapNodeIdsByQuestion.get(node.question_id) ?? [];
        list.push(node.node_id);
        gapNodeIdsByQuestion.set(node.question_id, list);
      }
    }

    // 2) 为 TaskSpec.questions 中每个问题生成 critical_question_coverage（按 question_id 升序）。
    const policyKeyQSet = new Set(policySpec.key_question_ids);
    const keyQuestionIdSet = new Set<string>();
    const sortedQuestions = [...currentSpec.questions].sort((a, b) =>
      a.question_id < b.question_id ? -1 : a.question_id > b.question_id ? 1 : 0,
    );

    coverage = sortedQuestions.map((q) => {
      const isKey = q.is_key || policyKeyQSet.has(q.question_id);
      if (isKey) {
        keyQuestionIdSet.add(q.question_id);
      }
      const gapNodeIds = sortIds(gapNodeIdsByQuestion.get(q.question_id) ?? []);

      const supportingIds: string[] = [];
      for (const claim of registry.claims_by_id.values()) {
        if (claim.question_id !== q.question_id) {
          continue;
        }
        if (!reportedClaimIdsInTree.has(claim.claim_revision_id)) {
          continue;
        }
        const ep = recomputedEpistemicByClaim.get(claim.claim_revision_id) ?? claim.epistemic_status;
        // supported / derived 直接计入覆盖；
        // N02 §9.2 路径 C：已复核的真冲突经 conflict 节点诚实呈现时，同样计入诚实覆盖，不永久死锁交付。
        const honestReviewedConflict =
          ep === 'disputed' &&
          conflictClaimIdsInTree.has(claim.claim_revision_id) &&
          !claimsWithUnreviewedContradiction.has(claim.claim_revision_id);
        if (ep === 'supported' || ep === 'derived' || honestReviewedConflict) {
          supportingIds.push(claim.claim_revision_id);
        }
      }
      const sortedSupportingIds = sortIds(supportingIds);
      let status: QuestionCoverageStatus;
      if (sortedSupportingIds.length > 0 && gapNodeIds.length === 0) {
        status = 'answered';
      } else if (sortedSupportingIds.length > 0 && gapNodeIds.length > 0) {
        status = 'partial';
      } else {
        status = 'gap';
      }
      return {
        question_id: q.question_id,
        is_key: isKey,
        status,
        supporting_claim_revision_ids: sortedSupportingIds,
        gap_node_ids: gapNodeIds,
      };
    });

    // 3) 关键问题未回答 / 未显式标 gap 检查（E10）。
    for (const qCov of coverage) {
      if (!qCov.is_key) {
        continue;
      }
      if (qCov.status === 'gap' && qCov.gap_node_ids.length === 0) {
        findings.push(
          makeFinding({
            code: 'KEY_QUESTION_UNADDRESSED',
            layer: 'V3',
            severity: 'blocks_complete_delivery',
            target_type: 'question',
            target_revision_id: qCov.question_id,
            message: `关键问题 ${qCov.question_id} 既无有效支撑结论又未通过 gap 节点显式说明缺口（E10）`,
            repair_action: 'mark_gap',
            evidence_refs: [qCov.question_id],
          }),
        );
      } else if (qCov.status !== 'answered') {
        findings.push(
          makeFinding({
            code: 'KEY_QUESTION_INCOMPLETE',
            layer: 'V3',
            severity: 'blocks_complete_delivery',
            target_type: 'question',
            target_revision_id: qCov.question_id,
            message: `关键问题 ${qCov.question_id} 当前覆盖状态为 ${qCov.status}，阻断完整交付（已标 gap 时可按政策交付阶段稿）`,
            repair_action: 'add_evidence',
            evidence_refs: [qCov.question_id, ...qCov.gap_node_ids],
          }),
        );
      }
    }

    // 4) 快照内属于关键问题的 disputed 结论必须在 ReportTree 中由 conflict 节点覆盖（N02 §9.3）。
    for (const claim of registry.claims_by_id.values()) {
      if (!keyQuestionIdSet.has(claim.question_id)) {
        continue;
      }
      const ep = recomputedEpistemicByClaim.get(claim.claim_revision_id) ?? claim.epistemic_status;
      // 检查是否仍有未驳回反驳（排除纯范围错配或已驳回）。
      const ownContradicts = (linksByClaimId.get(claim.claim_revision_id) ?? []).filter(
        (l) =>
          l.relation === 'contradicts' &&
          !isContradictionVersionScopeMismatch(claim, l, registry.anchors_by_id, versionIndex) &&
          !isContradictionDismissedByReview(
            reviewsByLinkId.get(l.evidence_link_revision_id) ?? [],
            reviewPolicyLevel,
          ),
      );
      if (ep === 'disputed' && ownContradicts.length > 0 && !conflictClaimIdsInTree.has(claim.claim_revision_id)) {
        findings.push(
          makeFinding({
            code: 'UNSHOWN_CONFLICT',
            layer: 'V3',
            severity: 'blocks_complete_delivery',
            target_type: 'claim_revision',
            target_revision_id: claim.claim_revision_id,
            message: `关键问题 ${claim.question_id} 下存在 disputed 结论 ${claim.claim_revision_id}，但报告未通过 conflict 节点呈现（N02 §9.3）`,
            repair_action: 'show_conflict',
            evidence_refs: [claim.question_id, claim.claim_revision_id],
          }),
        );
      }
    }

    // 5) 来源独立性核查（A12：同一上游来源的多条转载合并计为 1 条独立链，禁止放大独立支持度）。
    const allSnapshotLinks = [...registry.evidence_links_by_id.values()];
    const chainMap = resolveLinkSourceChainIds(
      db,
      context.project_id,
      allSnapshotLinks,
      registry.anchors_by_id,
    );
    for (const claimId of sortIds([...reportedClaimIdsInTree])) {
      const supportLinks = (linksByClaimId.get(claimId) ?? []).filter(
        (l) => l.relation === 'supports',
      );
      if (supportLinks.length === 0) {
        continue;
      }
      const independentCount = countIndependentSourceChains(supportLinks, chainMap);
      independentChainCounts[claimId] = independentCount;
      if (supportLinks.length >= 2 && independentCount === 1) {
        findings.push(
          makeFinding({
            code: 'SINGLE_SOURCE_CHAIN_DUPLICATE',
            layer: 'V3',
            severity: 'warning',
            target_type: 'claim_revision',
            target_revision_id: claimId,
            message: `结论 ${claimId} 的 ${supportLinks.length} 条支持链接指向同一上游来源链，独立来源链计数为 1（A12）`,
            repair_action: 'add_evidence',
            evidence_refs: [claimId, ...supportLinks.map((l) => l.evidence_link_revision_id)],
          }),
        );
      }
    }

    const v3Blocking = findings
      .slice(v3StartCount)
      .some(
        (f) =>
          f.layer === 'V3' &&
          (f.severity === 'blocks_delivery' || f.severity === 'blocks_complete_delivery'),
      );
    layerResults.V3 = v3Blocking ? 'failed' : 'passed';
  }

  // -------------------------------------------------------------------------
  // Layer V4：产物存在性、字节哈希、引用可解析、防截断与零原始 HTML（E11）
  // -------------------------------------------------------------------------
  if (
    !skipSet.has('V4') &&
    !v0HardShortCircuit &&
    reportTree !== undefined &&
    citationManifest !== undefined &&
    payloadRow !== undefined
  ) {
    const v4StartCount = findings.length;

    if (!artifactReadState.ok) {
      findings.push(
        makeFinding({
          code: artifactReadState.code,
          layer: 'V4',
          severity: 'blocks_delivery',
          target_type: 'report_revision',
          target_revision_id: reportRevisionId,
          message: artifactReadState.message,
          repair_action: artifactReadState.repair_action,
          evidence_refs: [
            reportRevisionId,
            ...(payloadRow.artifact_object_id !== null ? [payloadRow.artifact_object_id] : []),
          ],
        }),
      );
    } else if (payloadRow.renderer_build !== null) {
      const integrity = verifyRenderedMarkdownArtifact(
        artifactReadState.markdown,
        citationManifest,
        reportRevisionId,
        payloadRow.renderer_build,
      );
      for (const issue of integrity.issues) {
        findings.push(
          makeFinding({
            code: issue.code,
            layer: 'V4',
            severity: 'blocks_delivery',
            target_type: 'report_revision',
            target_revision_id: reportRevisionId,
            message: issue.message,
            repair_action: 'rerender',
            evidence_refs: [reportRevisionId, payloadRow.artifact_object_id ?? reportRevisionId],
          }),
        );
      }

      // 确定性重渲染核验（当 renderer_build 为当前受约束 Markdown 渲染器时）。
      if (
        verifyRerender &&
        integrity.ok &&
        payloadRow.renderer_build === MARKDOWN_RENDERER_BUILD &&
        reportIndex !== undefined &&
        registry !== undefined &&
        revision.artifact_hash !== undefined
      ) {
        const questionsById = new Map<string, { text: string; is_key: boolean }>();
        for (const q of currentSpec.questions) {
          questionsById.set(q.question_id, { text: q.text, is_key: q.is_key });
        }
        const sourceVersionsById = new Map<string, SourceVersionRenderInfo>();
        for (const [svId, meta] of svMeta.entries()) {
          sourceVersionsById.set(svId, {
            source_version_id: meta.source_version_id,
            source_id: meta.source_id,
            canonical_uri: meta.canonical_uri,
            version_label: meta.version_label,
          });
        }
        const linkSourceChainIds = resolveLinkSourceChainIds(
          db,
          context.project_id,
          [...registry.evidence_links_by_id.values()],
          registry.anchors_by_id,
        );
        try {
          const rerendered = renderReportTreeToMarkdown(reportTree, citationManifest, {
            index: reportIndex,
            report_revision_id: reportRevisionId,
            title: currentSpec.goal,
            report_template_id: currentSpec.report_template_id,
            validation_policy_id: revision.validation_policy_id,
            questions_by_id: questionsById,
            source_versions_by_id: sourceVersionsById,
            link_source_chain_ids: linkSourceChainIds,
          });
          if (rerendered.sha256 !== revision.artifact_hash) {
            findings.push(
              makeFinding({
                code: 'ARTIFACT_RERENDER_MISMATCH',
                layer: 'V4',
                severity: 'blocks_delivery',
                target_type: 'report_revision',
                target_revision_id: reportRevisionId,
                message: '确定性重渲染产物 SHA-256 与已保存 artifact_hash 不一致（E11）',
                repair_action: 'rerender',
                evidence_refs: [reportRevisionId, payloadRow.artifact_object_id ?? reportRevisionId],
              }),
            );
          }
        } catch (err) {
          findings.push(
            makeFinding({
              code: 'ARTIFACT_RERENDER_FAILED',
              layer: 'V4',
              severity: 'blocks_delivery',
              target_type: 'report_revision',
              target_revision_id: reportRevisionId,
              message: `确定性重渲染失败：${err instanceof Error ? err.message : String(err)}`,
              repair_action: 'rerender',
              evidence_refs: [reportRevisionId],
            }),
          );
        }
      }
    }

    layerResults.V4 = findings.length === v4StartCount ? 'passed' : 'failed';
  }

  // -------------------------------------------------------------------------
  // 汇总 9 键 input_hashes、review_level 与 delivery_eligibility
  // -------------------------------------------------------------------------
  const inputHashes = computeValidationInputHashes({
    task_spec_hash: currentSpecRow.spec_hash,
    snapshot_manifest_hash:
      snapshot.sealed_manifest_hash ?? stableHash({ unsealed_snapshot_id: snapshot.snapshot_id }),
    report_tree_hash: revision.tree_hash,
    citation_manifest_hash: revision.citation_manifest_hash,
    artifact_sha256:
      revision.artifact_hash ?? stableHash({ missing_artifact_for: reportRevisionId }),
    validation_policy_hash: requestedPolicyRow.policy_hash,
    validator_build: effectiveValidatorBuild,
    renderer_build: payloadRow?.renderer_build ?? '',
    sorted_review_records: collectedReviews.records,
  });

  const reviewLevel = deriveValidationReviewLevel(policySpec.policy, layerResults, findings);
  const deliveryEligibility = determineDeliveryEligibility({
    policy: policySpec.policy,
    allow_partial_delivery: policySpec.allow_partial_delivery,
    layer_results: layerResults,
    findings,
    critical_question_coverage: coverage,
    human_review_verified: humanReviewVerified,
  });

  const unresolvedFindingIds = findings
    .filter((f) => f.severity !== 'warning' && f.finding_id !== undefined)
    .map((f) => f.finding_id as string);

  const validationRun: ValidationRun = {
    schema_version: '1.0',
    validation_run_id: `vr_${randomUUID()}`,
    project_id: context.project_id,
    report_revision_id: reportRevisionId,
    validation_policy_id: policySpec.validation_policy_id,
    policy: policySpec.policy,
    review_level: reviewLevel,
    layer_results: layerResults,
    findings,
    critical_question_coverage: coverage,
    unresolved_finding_ids: unresolvedFindingIds,
    delivery_eligibility: deliveryEligibility,
    input_hashes: inputHashes,
    created_at: new Date().toISOString(),
  };

  return {
    validation_run: validationRun,
    independent_source_chain_counts: independentChainCounts,
    ...(budgetActual !== undefined ? { budget_actual: budgetActual } : {}),
  };
}

// ---------------------------------------------------------------------------
// 1. report.validate T1 受理（async_accepted，N02 §7.2 接口 #11）
// ---------------------------------------------------------------------------

export interface AcceptReportValidatePayload {
  report_revision_id: string;
  validation_policy_id: string;
  step_id?: string;
}

/**
 * 异步受理报告验证操作（report.validate T1，返回 execution_mode='async_accepted'）。
 * 受理前校验报告修订归属、政策一致（不可切换弱政策）与当前读取/写入授权。
 */
export async function acceptReportValidateService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  rawControl: WriteControl,
  payload: AcceptReportValidatePayload,
): Promise<AsyncAcceptedResult> {
  const { context, project } = verifyContextAgainstProject(db, rawCtx);
  const rec = assertPlainObjectWithAllowedKeys(
    payload,
    ['report_revision_id', 'validation_policy_id', 'step_id'],
    'report.validate',
  );
  const reportRevisionId = assertRequiredNonEmptyString(
    rec.report_revision_id,
    'report_revision_id',
    'report.validate',
  );
  const validationPolicyId = assertRequiredNonEmptyString(
    rec.validation_policy_id,
    'validation_policy_id',
    'report.validate',
  );
  const stepId =
    rec.step_id !== undefined
      ? assertRequiredNonEmptyString(rec.step_id, 'step_id', 'report.validate')
      : `report:validate:${reportRevisionId}`;

  const revision = loadReportRevisionRow(db, context.project_id, reportRevisionId);
  if (!revision) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告修订不存在或不属于当前项目', {
      details: { reason: 'report_revision_not_found', report_revision_id: reportRevisionId },
    });
  }
  const snapshot = loadResearchSnapshotRow(db, context.project_id, revision.snapshot_id);
  if (!snapshot) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告关联的研究快照不存在', {
      details: { reason: 'snapshot_not_found', snapshot_id: revision.snapshot_id },
    });
  }
  if (snapshot.state === 'revoked' || snapshot.policy_epoch !== project.policy_epoch) {
    throw new ResearchCoreError(ACCESS_REVOKED, '研究快照已撤销或策略纪元已变更（E09）', {
      details: { reason: 'snapshot_access_revoked', snapshot_id: snapshot.snapshot_id },
    });
  }

  return acceptAsyncTaskOperation({
    db,
    objectsRoot,
    context,
    control: rawControl,
    command: 'report.validate',
    task_id: snapshot.task_id,
    step_id: stepId,
    stage: 'validate',
    required_action: 'write',
    normalized_intent: {
      report_revision_id: reportRevisionId,
      validation_policy_id: validationPolicyId,
    },
    input_refs: {
      report_revision_id: reportRevisionId,
      snapshot_id: snapshot.snapshot_id,
      validation_policy_id: validationPolicyId,
    },
    validateNewCommandInTx: (txDb, txCtx, currentSpec) => {
      requireGrant(txCtx, 'task', snapshot.task_id, 'read');
      for (const corpusId of currentSpec.corpus_ids) {
        requireGrant(txCtx, 'corpus', corpusId, 'read');
      }
      if (
        validationPolicyId !== revision.validation_policy_id ||
        validationPolicyId !== currentSpec.validation_policy_id
      ) {
        throw new ResearchCoreError(
          VALIDATION_BLOCKED,
          'report.validate 的 validation_policy_id 必须与任务规格及报告修订一致，禁止切换弱政策',
          {
            details: {
              reason: 'validation_policy_mismatch',
              requested_policy_id: validationPolicyId,
              report_policy_id: revision.validation_policy_id,
              task_policy_id: currentSpec.validation_policy_id,
            },
          },
        );
      }
      const policyRow = loadValidationPolicyRevisionRow(txDb, txCtx.project_id, validationPolicyId);
      if (!policyRow) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '验证政策未登记', {
          details: { reason: 'validation_policy_not_found', validation_policy_id: validationPolicyId },
        });
      }
      const payloadRow = loadReportPayloadRow(txDb, txCtx.project_id, reportRevisionId);
      if (!payloadRow) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '报告缺少 report_payload 正文绑定', {
          details: { reason: 'missing_recovery_material', report_revision_id: reportRevisionId },
        });
      }
    },
  });
}

// ---------------------------------------------------------------------------
// 2. report.validate T2 调度与提交（经 SingleProcessRunner）
// ---------------------------------------------------------------------------

export interface ExecuteReportValidationParams {
  runner: SingleProcessRunner;
  db: DatabaseSync;
  objectsRoot: string;
  context: RequestContext;
  operation_id: string;
  semantic_reviewer?: SemanticReviewProvider;
  skip_layers?: readonly ValidationLayer[];
  validator_build?: string;
  verify_rerender?: boolean;
  side_effect_class?: OperationAttemptSideEffectClass;
  budget_reserve?: Partial<BudgetTotals>;
  external_request_id?: string | null;
  /** 故障注入钩子：派发短事务提交后、执行 V0–V4 与外部复核之前触发（用于 E05-A/E06 模拟）。 */
  onAfterDispatchBeforeCall?: (lease: ClaimedAttemptLease) => Promise<void> | void;
}

export interface ExecuteReportValidationOutput {
  validation_run: ValidationRun;
  independent_source_chain_counts: Record<string, number>;
  commit: CommitOperationResultOutput;
  result_object_id: string;
  result_hash: string;
}

/**
 * 在 SingleProcessRunner 单进程调度权下执行已受理的 report.validate 操作：
 *   1. claimAndMarkDispatched 短事务（核验权限/预算/截止时间）；
 *   2. 事务外执行 evaluateReportValidation（V0–V4 与可选模型语义复核）；
 *      若外部语义复核抛出 RESULT_UNKNOWN → 置操作与任务为 reconciling（保留 held_unknown）；
 *   3. attachAttemptResultObject 落盘 canonical 结果对象；
 *   4. commitOperationResult T2 短事务：原子核验 lease_generation / policy_epoch /
 *      spec_revision / control_revision，持久化 validation_run + validation_finding 并回填
 *      report_revision.validation_run_id / review_level / delivery_status。
 */
export async function executeReportValidationOperation(
  params: ExecuteReportValidationParams,
): Promise<ExecuteReportValidationOutput> {
  const { runner, db, objectsRoot } = params;
  runner.assertOwnership();
  const { context } = verifyContextAgainstProject(db, params.context);

  const taskOp = loadTaskOperationRow(db, context.project_id, params.operation_id);
  if (!taskOp) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '操作缺少 task_operation 归属记录', {
      details: { reason: 'missing_recovery_material', operation_id: params.operation_id },
    });
  }
  const intentEnvelope = readCanonicalJsonObject<{
    command: string;
    payload: { report_revision_id: string; validation_policy_id: string };
  }>(db, objectsRoot, context.project_id, taskOp.intent_object_id, taskOp.intent_hash);
  if (intentEnvelope.command !== 'report.validate') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '目标操作不是 report.validate 命令', {
      details: { reason: 'operation_kind_mismatch', operation_id: params.operation_id },
    });
  }
  const intent = intentEnvelope.payload;

  const sideEffectClass: OperationAttemptSideEffectClass =
    params.side_effect_class ??
    (params.semantic_reviewer !== undefined ? 'external_side_effect' : 'deterministic');
  const budgetReserve = normalizeBudgetTotals(
    params.budget_reserve ??
      (params.semantic_reviewer !== undefined ? { model_calls: 1 } : {}),
    'budget_reserve',
  );

  // 步骤 1：领取与派发短事务（超预算自动暂停任务并抛 BUDGET_EXHAUSTED）。
  const lease = await runner.claimAndMarkDispatched({
    db,
    objectsRoot,
    context,
    operation_id: params.operation_id,
    side_effect_class: sideEffectClass,
    required_action: 'write',
    budget_reserve: budgetReserve,
    mark_dispatched: sideEffectClass === 'external_side_effect',
    external_request_id: params.external_request_id ?? null,
  });

  if (params.onAfterDispatchBeforeCall !== undefined) {
    await params.onAfterDispatchBeforeCall(lease);
  }

  // 步骤 2：事务外执行 V0–V4 验证与可选语义复核。
  let evalResult: EvaluateReportValidationResult;
  try {
    evalResult = await evaluateReportValidation({
      db,
      objectsRoot,
      context,
      report_revision_id: intent.report_revision_id,
      validation_policy_id: intent.validation_policy_id,
      semantic_reviewer: params.semantic_reviewer,
      skip_layers: params.skip_layers,
      validator_build: params.validator_build,
      verify_rerender: params.verify_rerender,
    });
  } catch (err) {
    if (err instanceof ResearchCoreError && err.code === RESULT_UNKNOWN) {
      await runner.markAttemptReconciling({
        db,
        context,
        lease,
        external_request_id: params.external_request_id ?? null,
        note: `report.validate 外部语义复核结果不明：${err.message}`,
      });
      throw err;
    }
    throw err;
  }

  const run = evalResult.validation_run;
  const settledBudget = normalizeBudgetTotals(
    evalResult.budget_actual ?? budgetReserve,
    'budget_settled',
  );

  // 步骤 3：事务外持久化尝试结果 canonical JSON 对象。
  const attached = await runner.attachAttemptResultObject({
    db,
    objectsRoot,
    context,
    lease,
    payload: {
      validation_run: run,
      independent_source_chain_counts: evalResult.independent_source_chain_counts,
    },
    external_request_id: params.external_request_id ?? null,
  });

  // 步骤 4：T2 短事务原子校验租约代次/修订/权限，落盘 ValidationRun 与回填 report_revision。
  const commit = await runner.commitOperationResult({
    db,
    objectsRoot,
    context,
    lease,
    outcome: 'succeeded',
    budget_settled: settledBudget,
    result_object_id: attached.result_object_id,
    result_hash: attached.result_hash,
    external_request_id: params.external_request_id ?? null,
    commitBusinessInTx: ({ db: txDb }) => {
      insertValidationRunAndFindingsInTx(txDb, run);
      const liveRev = loadReportRevisionRow(txDb, context.project_id, run.report_revision_id);
      if (liveRev) {
        const nextDeliveryStatus =
          liveRev.delivery_status === 'draft' || liveRev.delivery_status === 'blocked'
            ? run.delivery_eligibility === 'blocked'
              ? 'blocked'
              : 'draft'
            : undefined;
        updateReportRevisionValidationStateInTx(txDb, context.project_id, run.report_revision_id, {
          validation_run_id: run.validation_run_id,
          review_level: run.review_level,
          ...(nextDeliveryStatus !== undefined ? { delivery_status: nextDeliveryStatus } : {}),
        });
      }
      return {
        receipt: {
          ...run,
          independent_source_chain_counts: evalResult.independent_source_chain_counts,
        } as unknown as Record<string, unknown>,
        output_refs: {
          validation_run_id: run.validation_run_id,
          report_revision_id: run.report_revision_id,
          delivery_eligibility: run.delivery_eligibility,
          review_level: run.review_level,
          layer_results: run.layer_results,
        },
      };
    },
  });

  return {
    validation_run: run,
    independent_source_chain_counts: evalResult.independent_source_chain_counts,
    commit,
    result_object_id: attached.result_object_id,
    result_hash: attached.result_hash,
  };
}

// ---------------------------------------------------------------------------
// 3. 验证记录受控查询（实时鉴权）
// ---------------------------------------------------------------------------

export interface InspectValidationRunPayload {
  validation_run_id: string;
}

export function inspectValidationRunService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  payload: InspectValidationRunPayload,
): ValidationRun {
  const { context, project } = verifyContextAgainstProject(db, rawCtx);
  const rec = assertPlainObjectWithAllowedKeys(payload, ['validation_run_id'], 'validation.inspect');
  const validationRunId = assertRequiredNonEmptyString(
    rec.validation_run_id,
    'validation_run_id',
    'validation.inspect',
  );
  const run = loadValidationRunRow(db, context.project_id, validationRunId);
  if (!run) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '验证记录不存在或不属于当前项目', {
      details: { reason: 'validation_run_not_found', validation_run_id: validationRunId },
    });
  }
  const rev = loadReportRevisionRow(db, context.project_id, run.report_revision_id);
  const snap = rev ? loadResearchSnapshotRow(db, context.project_id, rev.snapshot_id) : undefined;
  if (!rev || !snap) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '验证记录关联的报告或快照缺失', {
      details: { reason: 'missing_recovery_material', validation_run_id: validationRunId },
    });
  }
  requireGrant(context, 'task', snap.task_id, 'read');
  if (snap.state === 'revoked' || snap.policy_epoch !== project.policy_epoch) {
    throw new ResearchCoreError(ACCESS_REVOKED, '快照已撤销或策略纪元已变更（E09）', {
      details: { reason: 'snapshot_access_revoked', snapshot_id: snap.snapshot_id },
    });
  }
  const specRev = parseSpecRevision(snap.task_spec_revision);
  const specRow = loadTaskSpecRevisionRow(db, context.project_id, snap.task_id, specRev);
  if (specRow) {
    const taskSpec = readCanonicalJsonObject<TaskSpec>(
      db,
      objectsRoot,
      context.project_id,
      specRow.spec_object_id,
      specRow.spec_hash,
    );
    for (const corpusId of taskSpec.corpus_ids) {
      requireGrant(context, 'corpus', corpusId, 'read');
    }
  }
  return run;
}
