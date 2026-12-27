// N03 证据锚点、结论修订、证据关系与复核记录持久化服务（docs/contracts/research-loop.md §7、§9）。
// 复用现有纯函数（anchor.ts / evidence.ts / dependencies.ts），服务层负责授权、归属、
// 任务资料范围、版本链非删除校验、事务原子性与状态重算。

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { verifyAnchor } from '../anchor.ts';
import { stableHash } from '../canonical.ts';
import { addClaimDependency, collectImpactedRevisions } from '../dependencies.ts';
import {
  ACCESS_REVOKED,
  ResearchCoreError,
  SCOPE_MISMATCH,
  VALIDATION_BLOCKED,
} from '../errors.ts';
import {
  computeEpistemicStatus,
  computeFreshnessStatus,
  countIndependentSourceChains,
  createEvidenceLink,
  createReviewRecord,
  detectScopeMismatch,
  reviseClaim,
} from '../evidence.ts';
import { sha256Hex } from '../hash.ts';
import { readCanonicalJsonObject } from '../persistence/canonical-objects.ts';
import {
  insertClaimDependencyRow,
  insertClaimRevisionRow,
  insertClaimRowIfNotExists,
  insertEvidenceAnchorRow,
  insertEvidenceLinkRevisionRow,
  insertReviewRecordRow,
  listActiveCorpusSourceVersionIds,
  loadAllClaimDependenciesForProject,
  loadClaimRevisionRow,
  loadClaimRevisionsByIds,
  loadDocumentBlockChain,
  loadEvidenceAnchorsByIds,
  loadEvidenceLinkRow,
  loadEvidenceLinksByClaimRevision,
  loadReviewRecordsBySubjects,
  loadSourceVersionFreshnessMap,
  loadTaskRow,
  loadTaskSpecRevisionRow,
  loadValidationPolicyRevisionRow,
  resolveLinkSourceChainIds,
  updateClaimRevisionComputedStatus,
  updateClaimRevisionSupersededBy,
  type DocumentBlockChainRow,
} from '../persistence/repositories.ts';
import type {
  AnchorSpan,
  ClaimDependency,
  ClaimKind,
  ClaimRevision,
  ClaimScope,
  DependencyType,
  EpistemicStatus,
  EvidenceAnchor,
  EvidenceLinkRevision,
  EvidenceRelation,
  FreshnessStatus,
  QualityFlag,
  ReviewLevel,
  ReviewMethod,
  ReviewRecord,
  ReviewResult,
} from '../types.ts';
import {
  assertNonNegativeSafeInteger,
  assertPlainObjectWithAllowedKeys,
  assertRequiredNonEmptyString,
  assertUniqueStringArray,
  hasGrant,
  requireGrant,
  runIdempotentSyncCommand,
  validateWriteControl,
  verifyContextAgainstProject,
  type RequestContext,
  type SyncCommandResult,
  type WriteControl,
} from './context.ts';
import type { TaskSpec } from './tasks.ts';

const VALID_QUALITY_FLAGS: readonly QualityFlag[] = [
  'ocr_text',
  'low_ocr_quality',
  'table_context_required',
  'source_map_incomplete',
];
const CLAIM_KINDS: readonly ClaimKind[] = [
  'reported_fact',
  'empirical_result',
  'inference',
  'recommendation',
];
const CLAIM_SCOPE_KEYS: readonly string[] = [
  'object',
  'version',
  'time',
  'sample_or_environment',
  'conditions',
];
const EVIDENCE_RELATIONS: readonly EvidenceRelation[] = [
  'supports',
  'contradicts',
  'qualifies',
  'context_only',
];

/** 由块元数据导出锚点 quality_flags，绝不接受调用方/模型自由覆盖（§4.1）。 */
export function deriveQualityFlagsFromBlock(block: DocumentBlockChainRow): QualityFlag[] {
  const flags = new Set<QualityFlag>();
  if (block.source_map !== null && typeof block.source_map === 'object' && !Array.isArray(block.source_map)) {
    const rawFlags = (block.source_map as Record<string, unknown>).quality_flags;
    if (Array.isArray(rawFlags)) {
      for (const item of rawFlags) {
        if (typeof item === 'string' && VALID_QUALITY_FLAGS.includes(item as QualityFlag)) {
          flags.add(item as QualityFlag);
        }
      }
    }
  }
  if (block.locator.kind === 'pdf_page' && block.source_map === null) {
    flags.add('source_map_incomplete');
  }
  return [...flags];
}

function validateClaimScope(raw: unknown, contextName: string): ClaimScope {
  const rec = assertPlainObjectWithAllowedKeys(raw, CLAIM_SCOPE_KEYS, `${contextName}.scope`);
  const out: ClaimScope = {};
  for (const field of ['object', 'version', 'time', 'sample_or_environment'] as const) {
    if (rec[field] !== undefined) {
      out[field] = assertRequiredNonEmptyString(rec[field], field, `${contextName}.scope`);
    }
  }
  if (rec.conditions !== undefined) {
    out.conditions = assertUniqueStringArray(rec.conditions, 'conditions', `${contextName}.scope`);
  }
  return out;
}

/** 根据任务验证政策返回用于 epistemic_status 计算的复核等级口径。 */
function reviewLevelForTask(db: DatabaseSync, projectId: string, taskId: string): ReviewLevel {
  const task = loadTaskRow(db, projectId, taskId);
  if (!task) {
    return 'model_assisted';
  }
  const specRow = loadTaskSpecRevisionRow(db, projectId, taskId, task.spec_revision);
  if (!specRow) {
    return 'model_assisted';
  }
  const policyRow = loadValidationPolicyRevisionRow(db, projectId, specRow.validation_policy_id);
  return policyRow?.policy === 'reviewed' ? 'human_reviewed_scoped' : 'model_assisted';
}

/** 事务内重算并持久化指定结论修订的 epistemic_status 与 freshness_status。 */
function recomputeAndPersistClaimStatusInTx(
  db: DatabaseSync,
  projectId: string,
  claimRevisionId: string,
): { epistemic_status: EpistemicStatus; freshness_status: FreshnessStatus } {
  const claim = loadClaimRevisionRow(db, projectId, claimRevisionId);
  if (!claim) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '结论修订不存在', {
      details: { reason: 'claim_revision_not_found', claim_revision_id: claimRevisionId },
    });
  }
  const links = loadEvidenceLinksByClaimRevision(db, projectId, claimRevisionId);
  const allAnchorIds = [...new Set(links.flatMap((l) => l.anchor_ids))];
  const anchorsById = loadEvidenceAnchorsByIds(db, projectId, allAnchorIds);
  const reviewsByLinkId = loadReviewRecordsBySubjects(
    db,
    projectId,
    'evidence_link_revision',
    links.map((l) => l.evidence_link_revision_id),
  );
  const svIds = [...new Set([...anchorsById.values()].map((a) => a.source_version_id))];
  const versionIndex = loadSourceVersionFreshnessMap(db, projectId, svIds);

  const projectDeps = loadAllClaimDependenciesForProject(db, projectId);
  const parentIds = [
    ...new Set(
      projectDeps
        .filter((d) => d.child_claim_revision_id === claimRevisionId)
        .map((d) => d.parent_claim_revision_id),
    ),
  ];
  const revisionsById = loadClaimRevisionsByIds(db, projectId, [claimRevisionId, ...parentIds]);
  const policy = reviewLevelForTask(db, projectId, claim.task_id);

  const epistemicStatus = computeEpistemicStatus(claim, links, anchorsById, reviewsByLinkId, {
    policy,
    dependencies: projectDeps,
    revisions_by_id: revisionsById,
    version_index: versionIndex,
  });

  const allAnchors = [...anchorsById.values()];
  const freshnessStatus =
    claim.kind === 'inference'
      ? epistemicStatus === 'derived'
        ? 'current_in_scope'
        : 'review_required'
      : computeFreshnessStatus(claim, allAnchors, versionIndex);

  updateClaimRevisionComputedStatus(db, projectId, claimRevisionId, epistemicStatus, freshnessStatus);
  return { epistemic_status: epistemicStatus, freshness_status: freshnessStatus };
}

/**
 * 沿依赖 DAG 拓扑序重算受上游变化影响的全部后代结论修订（§4.4）。
 * 先调用 collectImpactedRevisions 收集受影响集合，再按子图入度拓扑序（Kahn 算法）逐个重算，
 * 保证多跳推断链 A→B→C 始终先更新 B 再更新 C。返回经 sortIds 排序的受影响 ID 列表。
 */
function recomputeImpactedDescendantsInTx(
  db: DatabaseSync,
  projectId: string,
  changedClaimRevisionId: string,
): string[] {
  const allDeps = loadAllClaimDependenciesForProject(db, projectId);
  const impactedSorted = collectImpactedRevisions(allDeps, [changedClaimRevisionId]);
  if (impactedSorted.length === 0) {
    return [];
  }
  const impactedSet = new Set<string>(impactedSorted);
  const inDegree = new Map<string, number>();
  const childrenByParent = new Map<string, string[]>();
  for (const id of impactedSorted) {
    inDegree.set(id, 0);
  }
  for (const dep of allDeps) {
    if (impactedSet.has(dep.parent_claim_revision_id) && impactedSet.has(dep.child_claim_revision_id)) {
      const list = childrenByParent.get(dep.parent_claim_revision_id) ?? [];
      list.push(dep.child_claim_revision_id);
      childrenByParent.set(dep.parent_claim_revision_id, list);
      inDegree.set(dep.child_claim_revision_id, (inDegree.get(dep.child_claim_revision_id) ?? 0) + 1);
    }
  }
  const queue: string[] = [];
  for (const id of impactedSorted) {
    if ((inDegree.get(id) ?? 0) === 0) {
      queue.push(id);
    }
  }
  const topoOrder: string[] = [];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    topoOrder.push(current);
    for (const child of childrenByParent.get(current) ?? []) {
      const nextDeg = (inDegree.get(child) ?? 1) - 1;
      inDegree.set(child, nextDeg);
      if (nextDeg === 0) {
        queue.push(child);
      }
    }
  }
  // 兜底覆盖任何未被入队节点（正常无环 DAG 下 topoOrder 长度等于 impactedSorted）
  for (const id of impactedSorted) {
    if (!topoOrder.includes(id)) {
      topoOrder.push(id);
    }
  }
  for (const descendantId of topoOrder) {
    recomputeAndPersistClaimStatusInTx(db, projectId, descendantId);
  }
  return impactedSorted;
}

/** 核验上下文对某 source_version 具备读权（通过 project / corpus / source / source_version 之一）。 */
function requireSourceVersionReadGrant(
  ctx: RequestContext,
  taskCorpusIds: readonly string[],
  sourceId: string,
  sourceVersionId: string,
): void {
  const allowed =
    hasGrant(ctx, 'source_version', sourceVersionId, 'read') ||
    hasGrant(ctx, 'source', sourceId, 'read') ||
    taskCorpusIds.some((cid) => hasGrant(ctx, 'corpus', cid, 'read'));
  if (!allowed) {
    throw new ResearchCoreError(ACCESS_REVOKED, '当前主体缺少对该资料版本的读取授权', {
      details: { reason: 'missing_grant', scope_type: 'source_version', action: 'read' },
    });
  }
}

// ---------------------------------------------------------------------------
// 1. evidence.anchor.create（N02 §7.2 接口 #6）
// ---------------------------------------------------------------------------

export interface CreateEvidenceAnchorPayload {
  task_id: string;
  block_id: string;
  span: AnchorSpan;
  quote: string;
}

export async function createEvidenceAnchorService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  rawControl: WriteControl,
  payload: CreateEvidenceAnchorPayload,
): Promise<SyncCommandResult<EvidenceAnchor>> {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const control = validateWriteControl(rawControl);

  const rec = assertPlainObjectWithAllowedKeys(
    payload,
    ['task_id', 'block_id', 'span', 'quote'],
    'evidence.anchor.create',
  );
  const taskId = assertRequiredNonEmptyString(rec.task_id, 'task_id', 'evidence.anchor.create');
  const blockId = assertRequiredNonEmptyString(rec.block_id, 'block_id', 'evidence.anchor.create');
  const quote = assertRequiredNonEmptyString(rec.quote, 'quote', 'evidence.anchor.create');
  const spanRec = assertPlainObjectWithAllowedKeys(rec.span, ['start', 'end'], 'evidence.anchor.create.span');
  const span: AnchorSpan = {
    start: assertNonNegativeSafeInteger(spanRec.start, 'start', 'evidence.anchor.create.span'),
    end: assertNonNegativeSafeInteger(spanRec.end, 'end', 'evidence.anchor.create.span'),
  };

  requireGrant(context, 'task', taskId, 'write');

  return runIdempotentSyncCommand<EvidenceAnchor>({
    db,
    objectsRoot,
    context,
    control,
    command: 'evidence.anchor.create',
    stage: 'evidence',
    normalizedIntent: { task_id: taskId, block_id: blockId, span, quote },
    authorizeReplayInTx: (stored) => {
      requireGrant(context, 'task', taskId, 'read');
      const chain = loadDocumentBlockChain(db, context.project_id, stored.block_id);
      if (!chain || chain.object_state === 'deleted') {
        throw new ResearchCoreError(ACCESS_REVOKED, '锚点底层资料已删除或不可访问（D09 / E09）', {
          details: { reason: 'source_content_deleted', anchor_id: stored.anchor_id },
        });
      }
    },
    executeInTx: () => {
      const task = loadTaskRow(db, context.project_id, taskId);
      if (!task) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
          details: { reason: 'task_not_found', task_id: taskId },
        });
      }
      const specRow = loadTaskSpecRevisionRow(db, context.project_id, taskId, task.spec_revision);
      if (!specRow) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务缺少规格记录，无法验证资料范围', {
          details: { reason: 'missing_recovery_material', task_id: taskId },
        });
      }
      const taskSpec = readCanonicalJsonObject<TaskSpec>(
        db,
        objectsRoot,
        context.project_id,
        specRow.spec_object_id,
        specRow.spec_hash,
      );

      const chain = loadDocumentBlockChain(db, context.project_id, blockId);
      if (!chain) {
        throw new ResearchCoreError(SCOPE_MISMATCH, '目标解析块不存在或不属于当前项目（A20 / E03）', {
          details: { reason: 'block_not_in_project', block_id: blockId },
        });
      }
      if (chain.object_state === 'deleted') {
        throw new ResearchCoreError(ACCESS_REVOKED, '目标解析块对应的内容对象已删除（D09）', {
          details: { reason: 'source_content_deleted', block_id: blockId },
        });
      }
      if (chain.object_state !== 'visible') {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '目标解析块对应的内容对象尚不可见（A21）', {
          details: { reason: 'content_object_not_visible', block_id: blockId },
        });
      }

      requireSourceVersionReadGrant(context, taskSpec.corpus_ids, chain.source_id, chain.source_version_id);

      const allowedSvIds = new Set<string>([
        ...listActiveCorpusSourceVersionIds(db, context.project_id, taskSpec.corpus_ids),
        ...(taskSpec.pinned_source_version_ids ?? []),
      ]);
      if (!allowedSvIds.has(chain.source_version_id)) {
        throw new ResearchCoreError(
          SCOPE_MISMATCH,
          '目标解析块不在任务获准资料集或固定版本范围内（E03）',
          {
            details: {
              reason: 'block_outside_task_corpus',
              block_id: blockId,
              source_version_id: chain.source_version_id,
            },
          },
        );
      }

      const anchor: EvidenceAnchor = {
        schema_version: '1.0',
        anchor_id: `anc_${randomUUID()}`,
        project_id: context.project_id,
        source_version_id: chain.source_version_id,
        parse_revision_id: chain.parse_revision_id,
        block_id: chain.block_id,
        span,
        quote,
        quote_sha256: sha256Hex(quote),
        locator: chain.locator,
        quality_flags: deriveQualityFlagsFromBlock(chain),
      };

      // 执行附录 A 跨字段校验：码点范围、逐字切片、hash 一致；失败抛 ANCHOR_MISMATCH（A06）。
      verifyAnchor(anchor, chain.text);
      insertEvidenceAnchorRow(db, anchor);

      return {
        data: anchor,
        taskLink: {
          task_id: taskId,
          step_id: `anchor:create:${anchor.anchor_id}`,
          input_spec_revision: task.spec_revision,
          input_refs: {
            block_id: chain.block_id,
            parse_revision_id: chain.parse_revision_id,
            source_version_id: chain.source_version_id,
          },
        },
      };
    },
  });
}

// ---------------------------------------------------------------------------
// 2. claim.propose（N02 §7.2 接口 #7）
// ---------------------------------------------------------------------------

export interface ProposeClaimDependencyInput {
  parent_claim_revision_id: string;
  dependency_type: DependencyType;
  rationale: string;
}

export interface ProposeClaimPayload {
  task_id: string;
  question_id: string;
  kind: ClaimKind;
  statement: string;
  scope: ClaimScope;
  supersedes_claim_revision_id?: string;
  dependencies?: ProposeClaimDependencyInput[];
}

export interface ProposeClaimData {
  claim_id: string;
  claim_revision_id: string;
  epistemic_status: EpistemicStatus;
  freshness_status: FreshnessStatus;
  dependency_ids: string[];
  superseded_claim_revision_id?: string;
}

export async function proposeClaimService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  rawControl: WriteControl,
  payload: ProposeClaimPayload,
): Promise<SyncCommandResult<ProposeClaimData>> {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const control = validateWriteControl(rawControl);

  const rec = assertPlainObjectWithAllowedKeys(
    payload,
    [
      'task_id',
      'question_id',
      'kind',
      'statement',
      'scope',
      'supersedes_claim_revision_id',
      'dependencies',
    ],
    'claim.propose',
  );
  const taskId = assertRequiredNonEmptyString(rec.task_id, 'task_id', 'claim.propose');
  const questionId = assertRequiredNonEmptyString(rec.question_id, 'question_id', 'claim.propose');
  const statement = assertRequiredNonEmptyString(rec.statement, 'statement', 'claim.propose');
  if (statement.trim().length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'statement 不能为空白字符串', {
      details: { reason: 'empty_statement' },
    });
  }
  if (typeof rec.kind !== 'string' || !CLAIM_KINDS.includes(rec.kind as ClaimKind)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'claim.propose.kind 取值非法', {
      details: { reason: 'invalid_kind' },
    });
  }
  const kind = rec.kind as ClaimKind;
  const scope = validateClaimScope(rec.scope, 'claim.propose');
  const supersedesId =
    rec.supersedes_claim_revision_id !== undefined
      ? assertRequiredNonEmptyString(
          rec.supersedes_claim_revision_id,
          'supersedes_claim_revision_id',
          'claim.propose',
        )
      : undefined;

  const dependenciesInput: ProposeClaimDependencyInput[] = [];
  if (rec.dependencies !== undefined) {
    if (!Array.isArray(rec.dependencies)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, 'claim.propose.dependencies 必须是数组', {
        details: { reason: 'schema_validation_failed', field: 'dependencies' },
      });
    }
    for (let i = 0; i < rec.dependencies.length; i += 1) {
      const depRec = assertPlainObjectWithAllowedKeys(
        rec.dependencies[i],
        ['parent_claim_revision_id', 'dependency_type', 'rationale'],
        `claim.propose.dependencies[${i}]`,
      );
      dependenciesInput.push({
        parent_claim_revision_id: assertRequiredNonEmptyString(
          depRec.parent_claim_revision_id,
          'parent_claim_revision_id',
          `claim.propose.dependencies[${i}]`,
        ),
        dependency_type: assertRequiredNonEmptyString(
          depRec.dependency_type,
          'dependency_type',
          `claim.propose.dependencies[${i}]`,
        ) as DependencyType,
        rationale: assertRequiredNonEmptyString(
          depRec.rationale,
          'rationale',
          `claim.propose.dependencies[${i}]`,
        ),
      });
    }
  }
  if (kind === 'inference' && dependenciesInput.length === 0) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      'kind=inference 的结论必须显式声明至少一条前提依赖（§4.2 / §4.4）',
      {
        details: { reason: 'inference_missing_dependency' },
      },
    );
  }

  requireGrant(context, 'task', taskId, 'write');

  return runIdempotentSyncCommand<ProposeClaimData>({
    db,
    objectsRoot,
    context,
    control,
    command: 'claim.propose',
    stage: 'evidence',
    normalizedIntent: {
      task_id: taskId,
      question_id: questionId,
      kind,
      statement,
      scope,
      ...(supersedesId !== undefined ? { supersedes_claim_revision_id: supersedesId } : {}),
      ...(dependenciesInput.length > 0 ? { dependencies: dependenciesInput } : {}),
    },
    authorizeReplayInTx: () => {
      requireGrant(context, 'task', taskId, 'read');
    },
    executeInTx: (_operationId, now) => {
      const task = loadTaskRow(db, context.project_id, taskId);
      if (!task) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
          details: { reason: 'task_not_found', task_id: taskId },
        });
      }
      const specRow = loadTaskSpecRevisionRow(db, context.project_id, taskId, task.spec_revision);
      if (!specRow) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务缺少规格记录，无法核对子问题清单', {
          details: { reason: 'missing_recovery_material', task_id: taskId },
        });
      }
      const taskSpec = readCanonicalJsonObject<TaskSpec>(
        db,
        objectsRoot,
        context.project_id,
        specRow.spec_object_id,
        specRow.spec_hash,
      );
      if (!taskSpec.questions.some((q) => q.question_id === questionId)) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, 'question_id 不在当前任务规格问题清单中', {
          details: { reason: 'question_not_in_task_spec', task_id: taskId, question_id: questionId },
        });
      }

      const authoredBy = `${context.principal_kind}:${context.principal_id}`;
      const newRevisionId = `cr_${randomUUID()}`;
      let claimRevision: ClaimRevision;
      let supersededPrevId: string | undefined;

      if (supersedesId !== undefined) {
        const previous = loadClaimRevisionRow(db, context.project_id, supersedesId);
        if (!previous) {
          throw new ResearchCoreError(SCOPE_MISMATCH, '被取代的结论修订不存在或不属于当前项目', {
            details: { reason: 'previous_claim_revision_not_found', claim_revision_id: supersedesId },
          });
        }
        if (previous.task_id !== taskId || previous.question_id !== questionId) {
          throw new ResearchCoreError(VALIDATION_BLOCKED, '被取代的结论修订与当前任务或子问题不一致', {
            details: { reason: 'claim_task_or_question_mismatch', claim_revision_id: supersedesId },
          });
        }
        const revised = reviseClaim(
          previous,
          { statement, scope, kind },
          { claim_revision_id: newRevisionId, created_at: now, authored_by: authoredBy },
        );
        claimRevision = revised.revision;
        supersededPrevId = previous.claim_revision_id;
        insertClaimRevisionRow(db, claimRevision);
        updateClaimRevisionSupersededBy(db, context.project_id, previous.claim_revision_id, newRevisionId);
      } else {
        const claimId = `clm_${randomUUID()}`;
        claimRevision = {
          claim_id: claimId,
          claim_revision_id: newRevisionId,
          project_id: context.project_id,
          task_id: taskId,
          question_id: questionId,
          statement,
          kind,
          scope,
          epistemic_status: 'insufficient',
          freshness_status: 'review_required',
          authored_by: authoredBy,
          created_at: now,
        };
        insertClaimRowIfNotExists(db, context.project_id, claimId, now);
        insertClaimRevisionRow(db, claimRevision);
      }

      const dependencyIds: string[] = [];
      if (dependenciesInput.length > 0) {
        let projectDeps = loadAllClaimDependenciesForProject(db, context.project_id);
        const parentIds = [...new Set(dependenciesInput.map((d) => d.parent_claim_revision_id))];
        const revisionsById = loadClaimRevisionsByIds(db, context.project_id, parentIds);
        revisionsById.set(claimRevision.claim_revision_id, claimRevision);

        for (const depIn of dependenciesInput) {
          if (!revisionsById.has(depIn.parent_claim_revision_id)) {
            throw new ResearchCoreError(
              SCOPE_MISMATCH,
              '依赖的父结论修订不存在或不属于当前项目（A20）',
              {
                details: {
                  reason: 'parent_revision_not_in_project',
                  parent_claim_revision_id: depIn.parent_claim_revision_id,
                },
              },
            );
          }
          const nextDep: ClaimDependency = {
            claim_dependency_id: `dep_${randomUUID()}`,
            project_id: context.project_id,
            parent_claim_revision_id: depIn.parent_claim_revision_id,
            child_claim_revision_id: claimRevision.claim_revision_id,
            dependency_type: depIn.dependency_type,
            rationale: depIn.rationale,
            created_at: now,
          };
          // 复用 dependencies.ts 纯函数做自引用、重复边、跨项目与 DAG 环校验（A13）。
          projectDeps = addClaimDependency(projectDeps, nextDep, revisionsById);
          insertClaimDependencyRow(db, nextDep);
          dependencyIds.push(nextDep.claim_dependency_id);
        }
      }

      // 重算状态（对 inference 若父结论均 supported/derived 将进入 derived，否则 insufficient）。
      const computed = recomputeAndPersistClaimStatusInTx(
        db,
        context.project_id,
        claimRevision.claim_revision_id,
      );

      const data: ProposeClaimData = {
        claim_id: claimRevision.claim_id,
        claim_revision_id: claimRevision.claim_revision_id,
        epistemic_status: computed.epistemic_status,
        freshness_status: computed.freshness_status,
        dependency_ids: dependencyIds,
        ...(supersededPrevId !== undefined ? { superseded_claim_revision_id: supersededPrevId } : {}),
      };
      return {
        data,
        taskLink: {
          task_id: taskId,
          step_id: `claim:propose:${claimRevision.claim_revision_id}`,
          input_spec_revision: task.spec_revision,
          input_refs: {
            question_id: questionId,
            ...(supersededPrevId !== undefined ? { supersedes_claim_revision_id: supersededPrevId } : {}),
            dependency_ids: dependencyIds,
          },
        },
      };
    },
  });
}

// ---------------------------------------------------------------------------
// 3. evidence.link.propose（N02 §7.2 接口 #8）
// ---------------------------------------------------------------------------

export interface ProposeEvidenceLinkPayload {
  claim_revision_id: string;
  anchor_ids: string[];
  relation: EvidenceRelation;
  review_method?: 'model' | 'human';
}

export interface ProposeEvidenceLinkData {
  evidence_link_revision_id: string;
  claim_revision_id: string;
  anchor_ids: string[];
  relation: EvidenceRelation;
  recomputed_epistemic_status: EpistemicStatus;
  recomputed_freshness_status: FreshnessStatus;
}

export async function proposeEvidenceLinkService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  rawControl: WriteControl,
  payload: ProposeEvidenceLinkPayload,
): Promise<SyncCommandResult<ProposeEvidenceLinkData>> {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const control = validateWriteControl(rawControl);

  const rec = assertPlainObjectWithAllowedKeys(
    payload,
    ['claim_revision_id', 'anchor_ids', 'relation', 'review_method'],
    'evidence.link.propose',
  );
  const claimRevisionId = assertRequiredNonEmptyString(
    rec.claim_revision_id,
    'claim_revision_id',
    'evidence.link.propose',
  );
  const anchorIds = assertUniqueStringArray(rec.anchor_ids, 'anchor_ids', 'evidence.link.propose', {
    minItems: 1,
  });
  if (typeof rec.relation !== 'string' || !EVIDENCE_RELATIONS.includes(rec.relation as EvidenceRelation)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'evidence.link.propose.relation 非法', {
      details: { reason: 'invalid_relation' },
    });
  }
  const relation = rec.relation as EvidenceRelation;
  let reviewMethod: 'model' | null = null;
  if (rec.review_method !== undefined) {
    if (rec.review_method === 'human') {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        'evidence.link.propose 不允许直接填写 review_method=human（§8.2 / N02 §7.2）',
        {
          details: {
            reason:
              context.principal_kind === 'model'
                ? 'model_cannot_claim_human_review'
                : 'human_review_must_use_review_endpoint',
          },
        },
      );
    }
    if (rec.review_method !== 'model') {
      throw new ResearchCoreError(VALIDATION_BLOCKED, 'review_method 取值非法', {
        details: { reason: 'invalid_review_method' },
      });
    }
    reviewMethod = 'model';
  }

  return runIdempotentSyncCommand<ProposeEvidenceLinkData>({
    db,
    objectsRoot,
    context,
    control,
    command: 'evidence.link.propose',
    stage: 'evidence',
    normalizedIntent: {
      claim_revision_id: claimRevisionId,
      anchor_ids: anchorIds,
      relation,
      ...(reviewMethod !== null ? { review_method: reviewMethod } : {}),
    },
    authorizeReplayInTx: (stored) => {
      const claim = loadClaimRevisionRow(db, context.project_id, stored.claim_revision_id);
      if (!claim) {
        throw new ResearchCoreError(ACCESS_REVOKED, '结论修订不可访问', {
          details: { reason: 'claim_revision_not_accessible' },
        });
      }
      requireGrant(context, 'task', claim.task_id, 'read');
    },
    executeInTx: (_operationId, now) => {
      const claim = loadClaimRevisionRow(db, context.project_id, claimRevisionId);
      if (!claim) {
        throw new ResearchCoreError(SCOPE_MISMATCH, '结论修订不存在或不属于当前项目（A20）', {
          details: { reason: 'claim_revision_not_in_project', claim_revision_id: claimRevisionId },
        });
      }
      requireGrant(context, 'task', claim.task_id, 'write');
      const task = loadTaskRow(db, context.project_id, claim.task_id);
      if (!task) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在', {
          details: { reason: 'task_not_found', task_id: claim.task_id },
        });
      }

      const anchorsMap = loadEvidenceAnchorsByIds(db, context.project_id, anchorIds);
      const anchors: EvidenceAnchor[] = [];
      for (const anchorId of anchorIds) {
        const anchor = anchorsMap.get(anchorId);
        if (!anchor) {
          throw new ResearchCoreError(
            SCOPE_MISMATCH,
            '锚点不存在或不属于当前项目，拒绝建立证据关系（A20 / E03）',
            {
              details: { reason: 'anchor_not_in_project', anchor_id: anchorId },
            },
          );
        }
        anchors.push(anchor);
      }

      // 校验底层内容版本未删除（D09 / E09）并加载版本标签做 A10 范围校验
      const svIds = [...new Set(anchors.map((a) => a.source_version_id))];
      const versionMap = loadSourceVersionFreshnessMap(db, context.project_id, svIds);
      for (const svId of svIds) {
        const info = versionMap.get(svId);
        if (!info || info.object_state === 'deleted') {
          throw new ResearchCoreError(ACCESS_REVOKED, '锚点关联的源资料已删除，禁止建立证据链接（D09）', {
            details: { reason: 'source_content_deleted', source_version_id: svId },
          });
        }
      }

      // 复用 evidence.ts 纯函数构造关系修订（排序 anchor_ids、校验项目一致与枚举）。
      const link = createEvidenceLink(claim, anchors, relation, {
        evidence_link_revision_id: `elr_${randomUUID()}`,
        created_at: now,
        authored_by: `${context.principal_kind}:${context.principal_id}`,
      });

      // A10：supports 关系直接拒绝明确版本错配；contradicts 留由 §9.1 规则 1 判 freshness=review_required。
      if (relation === 'supports') {
        detectScopeMismatch(claim, anchors, versionMap);
      }

      insertEvidenceLinkRevisionRow(db, link, reviewMethod);
      const recomputed = recomputeAndPersistClaimStatusInTx(db, context.project_id, claimRevisionId);
      recomputeImpactedDescendantsInTx(db, context.project_id, claimRevisionId);

      const data: ProposeEvidenceLinkData = {
        evidence_link_revision_id: link.evidence_link_revision_id,
        claim_revision_id: claimRevisionId,
        anchor_ids: link.anchor_ids,
        relation: link.relation,
        recomputed_epistemic_status: recomputed.epistemic_status,
        recomputed_freshness_status: recomputed.freshness_status,
      };
      return {
        data,
        taskLink: {
          task_id: claim.task_id,
          step_id: `evidence_link:propose:${link.evidence_link_revision_id}`,
          input_spec_revision: task.spec_revision,
          input_refs: {
            claim_revision_id: claimRevisionId,
            anchor_ids: link.anchor_ids,
          },
        },
      };
    },
  });
}

// ---------------------------------------------------------------------------
// 4. 复核记录登记（可信复核通道，§4.3 / §7.4 / §9）
// ---------------------------------------------------------------------------

export interface RegisterReviewRecordPayload {
  subject_type: ReviewRecord['subject_type'];
  subject_revision_id: string;
  judgement: ReviewResult;
  method: ReviewMethod;
  reviewer_build: string;
  rationale: string;
  reviewed_at?: string;
}

export interface RegisterReviewRecordData {
  review: ReviewRecord;
  recomputed_claim_status?: {
    claim_revision_id: string;
    epistemic_status: EpistemicStatus;
    freshness_status: FreshnessStatus;
  };
  impacted_descendant_claim_ids: string[];
}

/** 计算 evidence_link_revision 复核记录的权威 input_hash（§4.3，供 N03 写入与 N06 V2 复核共享）。 */
export function computeEvidenceLinkReviewInputHash(
  link: EvidenceLinkRevision,
  claim: Pick<ClaimRevision, 'claim_revision_id' | 'statement' | 'kind' | 'scope'>,
  anchorsById: ReadonlyMap<string, EvidenceAnchor>,
): string {
  return stableHash({
    subject_type: 'evidence_link_revision',
    link,
    claim: {
      claim_revision_id: claim.claim_revision_id,
      statement: claim.statement,
      kind: claim.kind,
      scope: claim.scope,
    },
    anchors: link.anchor_ids.map((id) => anchorsById.get(id) ?? null),
  });
}

/** 计算 claim_revision 复核记录的权威 input_hash（§4.3，供 N03 写入与 N06 V2/交付复核共享）。 */
export function computeClaimReviewInputHash(
  claim: Pick<ClaimRevision, 'claim_revision_id' | 'statement' | 'kind' | 'scope'>,
): string {
  return stableHash({
    subject_type: 'claim_revision',
    claim_revision_id: claim.claim_revision_id,
    statement: claim.statement,
    kind: claim.kind,
    scope: claim.scope,
  });
}

/** 计算 report_revision 复核记录的权威 input_hash（§4.3，供 N03 写入与 N06 V2 复核共享）。 */
export function computeReportReviewInputHash(rr: {
  report_revision_id: string;
  snapshot_id: string;
  tree_hash: string;
  citation_manifest_hash: string;
  artifact_hash: string | null;
}): string {
  return stableHash({ subject_type: 'report_revision', ...rr });
}

export async function registerReviewRecordService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  rawControl: WriteControl,
  payload: RegisterReviewRecordPayload,
): Promise<SyncCommandResult<RegisterReviewRecordData>> {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const control = validateWriteControl(rawControl);

  const rec = assertPlainObjectWithAllowedKeys(
    payload,
    [
      'subject_type',
      'subject_revision_id',
      'judgement',
      'method',
      'reviewer_build',
      'rationale',
      'reviewed_at',
    ],
    'review.register',
  );
  const subjectType = assertRequiredNonEmptyString(
    rec.subject_type,
    'subject_type',
    'review.register',
  ) as ReviewRecord['subject_type'];
  const subjectRevisionId = assertRequiredNonEmptyString(
    rec.subject_revision_id,
    'subject_revision_id',
    'review.register',
  );
  const judgement = assertRequiredNonEmptyString(rec.judgement, 'judgement', 'review.register') as ReviewResult;
  const method = assertRequiredNonEmptyString(rec.method, 'method', 'review.register') as ReviewMethod;
  const reviewerBuild = assertRequiredNonEmptyString(
    rec.reviewer_build,
    'reviewer_build',
    'review.register',
  );
  const rationale = assertRequiredNonEmptyString(rec.rationale, 'rationale', 'review.register');
  const reviewedAt =
    rec.reviewed_at !== undefined
      ? assertRequiredNonEmptyString(rec.reviewed_at, 'reviewed_at', 'review.register')
      : undefined;

  requireGrant(context, 'project', context.project_id, 'write');

  return runIdempotentSyncCommand<RegisterReviewRecordData>({
    db,
    objectsRoot,
    context,
    control,
    command: 'review.register',
    stage: 'evidence',
    normalizedIntent: {
      subject_type: subjectType,
      subject_revision_id: subjectRevisionId,
      judgement,
      method,
      reviewer_build: reviewerBuild,
      rationale,
      ...(reviewedAt !== undefined ? { reviewed_at: reviewedAt } : {}),
    },
    authorizeReplayInTx: () => {
      requireGrant(context, 'project', context.project_id, 'read');
    },
    executeInTx: (_operationId, now) => {
      // 查验被复核对象存在且归属当前项目，并由服务计算权威 input_hash（§4.3）。
      let inputHash: string;
      let boundClaimRevisionId: string | undefined;
      let boundTaskId: string | undefined;

      if (subjectType === 'evidence_link_revision') {
        const link = loadEvidenceLinkRow(db, context.project_id, subjectRevisionId);
        if (!link) {
          throw new ResearchCoreError(SCOPE_MISMATCH, '被复核的证据关系修订不存在或不属于当前项目', {
            details: { reason: 'subject_not_in_project', subject_revision_id: subjectRevisionId },
          });
        }
        const claim = loadClaimRevisionRow(db, context.project_id, link.claim_revision_id);
        if (!claim) {
          throw new ResearchCoreError(VALIDATION_BLOCKED, '证据关系绑定的结论修订不存在', {
            details: { reason: 'claim_revision_not_found', claim_revision_id: link.claim_revision_id },
          });
        }
        const anchors = loadEvidenceAnchorsByIds(db, context.project_id, link.anchor_ids);
        inputHash = computeEvidenceLinkReviewInputHash(link, claim, anchors);
        boundClaimRevisionId = claim.claim_revision_id;
        boundTaskId = claim.task_id;
      } else if (subjectType === 'claim_revision') {
        const claim = loadClaimRevisionRow(db, context.project_id, subjectRevisionId);
        if (!claim) {
          throw new ResearchCoreError(SCOPE_MISMATCH, '被复核的结论修订不存在或不属于当前项目', {
            details: { reason: 'subject_not_in_project', subject_revision_id: subjectRevisionId },
          });
        }
        inputHash = computeClaimReviewInputHash(claim);
        boundClaimRevisionId = claim.claim_revision_id;
        boundTaskId = claim.task_id;
      } else if (subjectType === 'report_revision') {
        const rr = db
          .prepare(
            `SELECT report_revision_id, snapshot_id, tree_hash, citation_manifest_hash, artifact_hash
               FROM report_revision
              WHERE project_id = ? AND report_revision_id = ?`,
          )
          .get(context.project_id, subjectRevisionId) as
          | {
              report_revision_id: string;
              snapshot_id: string;
              tree_hash: string;
              citation_manifest_hash: string;
              artifact_hash: string | null;
            }
          | undefined;
        if (!rr) {
          throw new ResearchCoreError(SCOPE_MISMATCH, '被复核的报告修订不存在或不属于当前项目', {
            details: { reason: 'subject_not_in_project', subject_revision_id: subjectRevisionId },
          });
        }
        inputHash = computeReportReviewInputHash(rr);
      } else {
        throw new ResearchCoreError(VALIDATION_BLOCKED, 'subject_type 取值非法', {
          details: { reason: 'invalid_subject_type' },
        });
      }

      // 复用 evidence.ts 纯函数：拒绝模型自报人工复核、校验 judgement/method 与时间戳。
      const review = createReviewRecord(
        {
          review_id: `rev_${randomUUID()}`,
          project_id: context.project_id,
          subject_type: subjectType,
          subject_revision_id: subjectRevisionId,
          judgement,
          method,
          reviewer_build: reviewerBuild,
          input_hash: inputHash,
          rationale,
          reviewed_at: reviewedAt ?? now,
        },
        { callerIsModel: context.principal_kind === 'model' },
      );

      insertReviewRecordRow(db, review);

      let recomputedClaimStatus: RegisterReviewRecordData['recomputed_claim_status'];
      let impactedDescendants: string[] = [];

      if (boundClaimRevisionId !== undefined) {
        const recomputed = recomputeAndPersistClaimStatusInTx(
          db,
          context.project_id,
          boundClaimRevisionId,
        );
        recomputedClaimStatus = {
          claim_revision_id: boundClaimRevisionId,
          epistemic_status: recomputed.epistemic_status,
          freshness_status: recomputed.freshness_status,
        };

        // 若上游结论状态变化，沿推断依赖 DAG 拓扑序传播并重算后代状态（§4.4）。
        impactedDescendants = recomputeImpactedDescendantsInTx(
          db,
          context.project_id,
          boundClaimRevisionId,
        );
      }

      let taskLink:
        | {
            task_id: string;
            step_id: string;
            input_spec_revision: number;
            input_refs: Record<string, unknown>;
          }
        | undefined;
      if (boundTaskId !== undefined) {
        const task = loadTaskRow(db, context.project_id, boundTaskId);
        if (task && loadTaskSpecRevisionRow(db, context.project_id, boundTaskId, task.spec_revision)) {
          taskLink = {
            task_id: boundTaskId,
            step_id: `review:register:${review.review_id}`,
            input_spec_revision: task.spec_revision,
            input_refs: {
              subject_type: subjectType,
              subject_revision_id: subjectRevisionId,
              input_hash: inputHash,
            },
          };
        }
      }

      return {
        data: {
          review,
          ...(recomputedClaimStatus !== undefined
            ? { recomputed_claim_status: recomputedClaimStatus }
            : {}),
          impacted_descendant_claim_ids: impactedDescendants,
        },
        taskLink,
      };
    },
  });
}

// ---------------------------------------------------------------------------
// 5. 结论推断依赖补录（支撑 A13 DAG 环检查与跨项目拒绝）
// ---------------------------------------------------------------------------

export interface AddClaimDependencyPayload {
  parent_claim_revision_id: string;
  child_claim_revision_id: string;
  dependency_type: DependencyType;
  rationale: string;
}

export interface AddClaimDependencyData {
  dependency: ClaimDependency;
  recomputed_child_status: {
    epistemic_status: EpistemicStatus;
    freshness_status: FreshnessStatus;
  };
}

export async function addClaimDependencyService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  rawControl: WriteControl,
  payload: AddClaimDependencyPayload,
): Promise<SyncCommandResult<AddClaimDependencyData>> {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const control = validateWriteControl(rawControl);

  const rec = assertPlainObjectWithAllowedKeys(
    payload,
    ['parent_claim_revision_id', 'child_claim_revision_id', 'dependency_type', 'rationale'],
    'claim.dependency.add',
  );
  const parentId = assertRequiredNonEmptyString(
    rec.parent_claim_revision_id,
    'parent_claim_revision_id',
    'claim.dependency.add',
  );
  const childId = assertRequiredNonEmptyString(
    rec.child_claim_revision_id,
    'child_claim_revision_id',
    'claim.dependency.add',
  );
  const depType = assertRequiredNonEmptyString(
    rec.dependency_type,
    'dependency_type',
    'claim.dependency.add',
  ) as DependencyType;
  const rationale = assertRequiredNonEmptyString(rec.rationale, 'rationale', 'claim.dependency.add');

  return runIdempotentSyncCommand<AddClaimDependencyData>({
    db,
    objectsRoot,
    context,
    control,
    command: 'claim.dependency.add',
    stage: 'evidence',
    normalizedIntent: {
      parent_claim_revision_id: parentId,
      child_claim_revision_id: childId,
      dependency_type: depType,
      rationale,
    },
    authorizeReplayInTx: (stored) => {
      const child = loadClaimRevisionRow(db, context.project_id, stored.dependency.child_claim_revision_id);
      if (!child) {
        throw new ResearchCoreError(ACCESS_REVOKED, '子结论修订不可访问', {
          details: { reason: 'claim_revision_not_accessible' },
        });
      }
      requireGrant(context, 'task', child.task_id, 'read');
    },
    executeInTx: (_operationId, now) => {
      const revisionsById = loadClaimRevisionsByIds(db, context.project_id, [parentId, childId]);
      const parent = revisionsById.get(parentId);
      const child = revisionsById.get(childId);
      if (!parent || !child) {
        throw new ResearchCoreError(
          SCOPE_MISMATCH,
          '依赖的父或子结论修订不存在或不属于当前项目（A20）',
          {
            details: {
              reason: 'dependency_endpoint_not_in_project',
              parent_claim_revision_id: parentId,
              child_claim_revision_id: childId,
            },
          },
        );
      }
      requireGrant(context, 'task', child.task_id, 'write');
      const task = loadTaskRow(db, context.project_id, child.task_id);
      if (!task) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在', {
          details: { reason: 'task_not_found', task_id: child.task_id },
        });
      }

      const existing = loadAllClaimDependenciesForProject(db, context.project_id);
      const nextDep: ClaimDependency = {
        claim_dependency_id: `dep_${randomUUID()}`,
        project_id: context.project_id,
        parent_claim_revision_id: parentId,
        child_claim_revision_id: childId,
        dependency_type: depType,
        rationale,
        created_at: now,
      };
      // 复用 dependencies.ts 纯函数拒绝自引用、重复边与环（A13）。
      addClaimDependency(existing, nextDep, revisionsById);
      insertClaimDependencyRow(db, nextDep);

      const childStatus = recomputeAndPersistClaimStatusInTx(db, context.project_id, childId);
      recomputeImpactedDescendantsInTx(db, context.project_id, childId);

      return {
        data: {
          dependency: nextDep,
          recomputed_child_status: childStatus,
        },
        taskLink: {
          task_id: child.task_id,
          step_id: `claim_dep:add:${nextDep.claim_dependency_id}`,
          input_spec_revision: task.spec_revision,
          input_refs: {
            parent_claim_revision_id: parentId,
            child_claim_revision_id: childId,
          },
        },
      };
    },
  });
}

// ---------------------------------------------------------------------------
// 6. 结论证据与独立来源链查询（支撑 E13 / A12 核验）
// ---------------------------------------------------------------------------

export interface ClaimEvidenceSummary {
  claim: ClaimRevision;
  links: EvidenceLinkRevision[];
  reviews_by_link_id: Record<string, ReviewRecord[]>;
  independent_support_chains: number;
  independent_contradict_chains: number;
}

export function inspectClaimEvidenceSummary(
  db: DatabaseSync,
  rawCtx: RequestContext,
  claimRevisionId: string,
): ClaimEvidenceSummary {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const claim = loadClaimRevisionRow(db, context.project_id, claimRevisionId);
  if (!claim) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '结论修订不存在或不属于当前项目', {
      details: { reason: 'claim_revision_not_found', claim_revision_id: claimRevisionId },
    });
  }
  requireGrant(context, 'task', claim.task_id, 'read');

  const links = loadEvidenceLinksByClaimRevision(db, context.project_id, claimRevisionId);
  const allAnchorIds = [...new Set(links.flatMap((l) => l.anchor_ids))];
  const anchorsById = loadEvidenceAnchorsByIds(db, context.project_id, allAnchorIds);
  const reviewsMap = loadReviewRecordsBySubjects(
    db,
    context.project_id,
    'evidence_link_revision',
    links.map((l) => l.evidence_link_revision_id),
  );
  const chainMap = resolveLinkSourceChainIds(db, context.project_id, links, anchorsById);

  const supportLinks = links.filter((l) => l.relation === 'supports');
  const contradictLinks = links.filter((l) => l.relation === 'contradicts');

  const reviewsObj: Record<string, ReviewRecord[]> = {};
  for (const [linkId, list] of reviewsMap.entries()) {
    reviewsObj[linkId] = list;
  }

  return {
    claim,
    links,
    reviews_by_link_id: reviewsObj,
    independent_support_chains: countIndependentSourceChains(supportLinks, chainMap),
    independent_contradict_chains: countIndependentSourceChains(contradictLinks, chainMap),
  };
}
