// 结论修订与证据关系规则（v0.2 §4.2 / §4.3，docs/contracts/object-dictionary.md §2）。
// 全部为纯函数：不改写入参、不访问数据库/文件/网络；持久化由调用方（Wave 3 服务层）负责。
//
// 规则来源对照：
//   - reviseClaim：§4.2（修改 statement/scope/kind 必须创建新修订）、D03/A14
//     （旧证据判断不自动继承为已通过，新修订 epistemic_status 重置为 insufficient）。
//   - createEvidenceLink：§4.3（绑定一个 claim_revision 与一组锚点的候选关系）、
//     §8.2 evidence.link.propose（锚点必须存在且同 project_id）。
//   - createReviewRecord：§4.3 ReviewRecord 字段、§8.2（模型不能把 review_method 填成人工）。
//   - computeEpistemicStatus：§4.3 判定表（supported / disputed / insufficient / derived）。
//   - computeFreshnessStatus / detectScopeMismatch：§4.3 表末行（版本或时间不匹配 →
//     review_required，先判断范围能否收窄，不机械认定反驳）、A10（SCOPE_MISMATCH）。
//   - countIndependentSourceChains：§4.3 / A12（同一原始来源的转载只算一条来源链，
//     不能用链接数放大独立支持度）。
//
// 破坏性规则失败抛 ResearchCoreError：
//   - 快照/结构类检查失败 → VALIDATION_BLOCKED（details.reason 区分原因）；
//   - 范围/版本不匹配（跨项目、scope.version 与锚点版本不一致）→ SCOPE_MISMATCH。

import {
  ResearchCoreError,
  SCOPE_MISMATCH,
  VALIDATION_BLOCKED,
} from './errors.ts';
import type {
  ClaimDependency,
  ClaimRevision,
  ClaimScope,
  EpistemicStatus,
  EvidenceAnchor,
  EvidenceLinkRevision,
  EvidenceRelation,
  FreshnessStatus,
  ReviewLevel,
  ReviewMethod,
  ReviewRecord,
  ReviewResult,
} from './types.ts';
import { assertIso8601Timestamp, sortIds, stableHash } from './canonical.ts';

// ---------------------------------------------------------------------------
// 结论修订（§4.2 / A14）
// ---------------------------------------------------------------------------

/** reviseClaim 的修订补丁：仅允许三个语义字段；epistemic_status 等由规则计算，不接受调用方给定。 */
export type ClaimRevisionPatch = {
  statement?: string;
  scope?: ClaimScope;
  kind?: ClaimRevision['kind'];
};

/** reviseClaim 的元数据：新修订身份由宿主/服务生成（§4.2），created_at 由服务记录。 */
export interface ClaimRevisionMeta {
  /** 新修订的 claim_revision_id；必须与 previous 的不同（修订不可原地改语义，§10）。 */
  claim_revision_id: string;
  created_at: string;
  /** 候选产生方式；缺省沿用 previous.authored_by。 */
  authored_by?: string;
}

export interface RevisedClaimPair {
  /** 新修订：epistemic_status 重置为 'insufficient'，旧复核不继承（A14）。 */
  revision: ClaimRevision;
  /** previous 的浅拷贝，superseded_by 已指向新修订；入参对象本身不被修改。 */
  previous: ClaimRevision;
}

/**
 * 创建结论的新修订（§4.2、D03、A14）：
 *   - patch 中 statement/scope/kind 必须至少有一项实质变化，否则抛
 *     VALIDATION_BLOCKED（reason='no_semantic_change'）；statement 的"实质变化"
 *     按 trim 后比较（纯空白差异不构成语义变化），scope 按 stableHash 深比较。
 *   - 新修订沿用 previous 的 claim_id / project_id / task_id / question_id；
 *     claim_revision_id 取 meta.claim_revision_id（必须不同于旧修订）。
 *   - epistemic_status 重置为 'insufficient'，freshness_status 置为 'review_required'
 *     （新修订尚无通过复核的证据链接，属于"仍待复核"，对应 §4.3 表 insufficient 行）。
 *   - 返回的 previous 是设置了 superseded_by 的浅拷贝；调用方负责持久化两条记录。
 */
export function reviseClaim(
  previous: ClaimRevision,
  patch: ClaimRevisionPatch,
  meta: ClaimRevisionMeta,
): RevisedClaimPair {
  // patch 只接受 statement/scope/kind；其余字段（尤其是 epistemic_status 等服务计算字段）
  // 不接受调用方给定（§4.2 写入口径、D04）。
  const allowedKeys = ['statement', 'scope', 'kind'] as const;
  for (const key of Object.keys(patch)) {
    if (!allowedKeys.includes(key as (typeof allowedKeys)[number])) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `patch 字段 ${key} 不允许出现在结论修订补丁中`, {
        details: { reason: 'patch_field_not_allowed', field: key },
      });
    }
  }

  if (typeof meta.claim_revision_id !== 'string' || meta.claim_revision_id.length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '新修订缺少 claim_revision_id', {
      details: { reason: 'revision_id_required' },
    });
  }
  if (meta.claim_revision_id === previous.claim_revision_id) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '新修订的 claim_revision_id 必须不同于被取代修订', {
      details: {
        reason: 'revision_id_must_differ',
        claim_revision_id: meta.claim_revision_id,
      },
    });
  }
  assertIso8601Timestamp(meta.created_at, 'created_at');

  const statementChanged =
    patch.statement !== undefined && patch.statement.trim() !== previous.statement.trim();
  if (patch.statement !== undefined && patch.statement.trim().length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'statement 不能为空（结论必须能独立判断）', {
      details: { reason: 'empty_statement', claim_revision_id: previous.claim_revision_id },
    });
  }
  const kindChanged = patch.kind !== undefined && patch.kind !== previous.kind;
  if (patch.kind !== undefined && !CLAIM_KINDS.includes(patch.kind)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `kind 取值非法：${String(patch.kind)}`, {
      details: { reason: 'invalid_kind', claim_revision_id: previous.claim_revision_id },
    });
  }
  // scope 深比较走确定性序列化：内容含 NaN 等非法值时在此处即被拒绝（§5.1）。
  const scopeChanged = patch.scope !== undefined && stableHash(patch.scope) !== stableHash(previous.scope);

  if (!statementChanged && !kindChanged && !scopeChanged) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '修订必须至少改变 statement/scope/kind 之一，否则拒绝（不产生空修订）', {
      details: { reason: 'no_semantic_change', claim_revision_id: previous.claim_revision_id },
    });
  }

  const revision: ClaimRevision = {
    claim_id: previous.claim_id,
    claim_revision_id: meta.claim_revision_id,
    project_id: previous.project_id,
    task_id: previous.task_id,
    question_id: previous.question_id,
    statement: patch.statement ?? previous.statement,
    kind: patch.kind ?? previous.kind,
    scope: patch.scope ?? previous.scope,
    // A14：旧复核不继承；新修订回到"仍待复核"，由规则重新计算（§4.2/§4.3）。
    epistemic_status: 'insufficient',
    freshness_status: 'review_required',
    authored_by: meta.authored_by ?? previous.authored_by,
    created_at: meta.created_at,
  };
  const superseded: ClaimRevision = { ...previous, superseded_by: meta.claim_revision_id };
  return { revision, previous: superseded };
}

const CLAIM_KINDS: readonly ClaimRevision['kind'][] = [
  'reported_fact',
  'empirical_result',
  'inference',
  'recommendation',
];

const EVIDENCE_RELATIONS: readonly EvidenceRelation[] = [
  'supports',
  'contradicts',
  'qualifies',
  'context_only',
];

// ---------------------------------------------------------------------------
// 证据关系修订（§4.3）
// ---------------------------------------------------------------------------

/** createEvidenceLink 的元数据：关系修订身份由宿主/服务生成（object-dictionary §2.3）。 */
export interface EvidenceLinkMeta {
  evidence_link_revision_id: string;
  created_at: string;
  /** 候选产生方式；缺省沿用结论修订的 authored_by。 */
  authored_by?: string;
}

/**
 * 创建证据关系修订（§4.3）：
 *   - 锚点必须存在（至少一个、无重复）且与结论同 project_id（跨项目 → SCOPE_MISMATCH，A20）；
 *   - relation 必须属于枚举 supports/contradicts/qualifies/context_only；
 *   - anchor_ids 以 sortIds 排序保存（集合按约定排序，§5.1），保证后续确定性序列化稳定。
 */
export function createEvidenceLink(
  claimRevision: ClaimRevision,
  anchors: readonly EvidenceAnchor[],
  relation: EvidenceRelation,
  meta: EvidenceLinkMeta,
): EvidenceLinkRevision {
  if (
    typeof claimRevision.claim_revision_id !== 'string' ||
    claimRevision.claim_revision_id.length === 0 ||
    typeof claimRevision.project_id !== 'string' ||
    claimRevision.project_id.length === 0
  ) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '结论修订缺少 claim_revision_id 或 project_id', {
      details: { reason: 'claim_revision_required' },
    });
  }
  if (!Array.isArray(anchors) || anchors.length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '证据关系至少需要一个锚点（§4.1）', {
      details: { reason: 'anchors_required', claim_revision_id: claimRevision.claim_revision_id },
    });
  }
  const seenAnchorIds = new Set<string>();
  for (const anchor of anchors) {
    if (typeof anchor?.anchor_id !== 'string' || anchor.anchor_id.length === 0) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '锚点缺少 anchor_id', {
        details: { reason: 'anchor_invalid', claim_revision_id: claimRevision.claim_revision_id },
      });
    }
    if (seenAnchorIds.has(anchor.anchor_id)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '锚点在集合中重复', {
        details: {
          reason: 'duplicate_anchor_id',
          anchor_id: anchor.anchor_id,
          claim_revision_id: claimRevision.claim_revision_id,
        },
      });
    }
    seenAnchorIds.add(anchor.anchor_id);
    if (anchor.project_id !== claimRevision.project_id) {
      throw new ResearchCoreError(SCOPE_MISMATCH, '锚点与结论修订不属于同一项目，拒绝建立证据关系（A20）', {
        details: {
          reason: 'anchor_project_mismatch',
          anchor_id: anchor.anchor_id,
          claim_revision_id: claimRevision.claim_revision_id,
        },
      });
    }
  }
  if (!EVIDENCE_RELATIONS.includes(relation)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `relation 取值非法：${String(relation)}`, {
      details: { reason: 'invalid_relation', claim_revision_id: claimRevision.claim_revision_id },
    });
  }
  if (typeof meta.evidence_link_revision_id !== 'string' || meta.evidence_link_revision_id.length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '证据关系修订缺少 evidence_link_revision_id', {
      details: { reason: 'link_id_required' },
    });
  }
  assertIso8601Timestamp(meta.created_at, 'created_at');

  return {
    evidence_link_revision_id: meta.evidence_link_revision_id,
    project_id: claimRevision.project_id,
    claim_revision_id: claimRevision.claim_revision_id,
    anchor_ids: sortIds(anchors.map((anchor) => anchor.anchor_id)),
    relation,
    authored_by: meta.authored_by ?? claimRevision.authored_by,
    created_at: meta.created_at,
  };
}

// ---------------------------------------------------------------------------
// 复核记录（§4.3 / §8.2）
// ---------------------------------------------------------------------------

/** createReviewRecord 的输入：与 ReviewRecord 字段对应；input_hash 由服务计算、必填。 */
export interface ReviewRecordInput {
  review_id: string;
  project_id: string;
  subject_type: ReviewRecord['subject_type'];
  subject_revision_id: string;
  /** 语义复核结果枚举（§4.3：passed_model/passed_human/needs_review/rejected）。 */
  judgement: ReviewResult;
  method: ReviewMethod;
  reviewer_build: string;
  input_hash: string;
  rationale: string;
  reviewed_at: string;
}

export interface ReviewRecordCallerContext {
  /** true 表示本次登记由模型调用发起；此时 method='human' 会被拒绝（§8.2）。 */
  callerIsModel: boolean;
}

/**
 * 登记复核记录（§4.3）：
 *   - callerIsModel=true 且 method='human' → 抛 VALIDATION_BLOCKED
 *     （reason='model_cannot_claim_human_review'，§8.2：模型不能把 review_method 填成人工）；
 *   - input_hash 必填（复核输入绑定，§4.3）；
 *   - judgement 与 method 交叉校验：passed_human 只能由人工给出、passed_model 只能由模型给出；
 *   - reviewed_at 必须是 ISO-8601；rationale/reviewer_build/review_id 必填。
 */
export function createReviewRecord(
  input: ReviewRecordInput,
  caller: ReviewRecordCallerContext,
): ReviewRecord {
  if (caller.callerIsModel && input.method === 'human') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '模型不能把复核方式登记为人工（§8.2）', {
      details: {
        reason: 'model_cannot_claim_human_review',
        subject_revision_id: input.subject_revision_id,
      },
    });
  }
  if (typeof input.review_id !== 'string' || input.review_id.length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '复核记录缺少 review_id', {
      details: { reason: 'review_id_required' },
    });
  }
  if (
    typeof input.project_id !== 'string' ||
    input.project_id.length === 0 ||
    typeof input.subject_revision_id !== 'string' ||
    input.subject_revision_id.length === 0
  ) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '复核记录缺少 project_id 或被复核对象', {
      details: { reason: 'subject_required', review_id: input.review_id },
    });
  }
  if (!REVIEW_SUBJECT_TYPES.includes(input.subject_type)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `subject_type 取值非法：${String(input.subject_type)}`, {
      details: { reason: 'invalid_subject_type', review_id: input.review_id },
    });
  }
  if (!REVIEW_METHODS.includes(input.method)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `method 取值非法：${String(input.method)}`, {
      details: { reason: 'invalid_review_method', review_id: input.review_id },
    });
  }
  if (!REVIEW_RESULTS.includes(input.judgement)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `judgement 取值非法：${String(input.judgement)}`, {
      details: { reason: 'invalid_review_result', review_id: input.review_id },
    });
  }
  if (input.judgement === 'passed_human' && input.method !== 'human') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'passed_human 只能由人工复核给出（§4.3 method 区分 model 与 human）', {
      details: { reason: 'result_method_mismatch', review_id: input.review_id },
    });
  }
  if (input.judgement === 'passed_model' && input.method !== 'model') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'passed_model 只能由模型复核给出', {
      details: { reason: 'result_method_mismatch', review_id: input.review_id },
    });
  }
  if (typeof input.input_hash !== 'string' || input.input_hash.length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '复核记录缺少 input_hash（复核输入绑定必填）', {
      details: { reason: 'input_hash_required', review_id: input.review_id },
    });
  }
  if (typeof input.rationale !== 'string' || input.rationale.trim().length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '复核记录缺少复核理由', {
      details: { reason: 'rationale_required', review_id: input.review_id },
    });
  }
  if (typeof input.reviewer_build !== 'string' || input.reviewer_build.length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '复核记录缺少 reviewer_build', {
      details: { reason: 'reviewer_build_required', review_id: input.review_id },
    });
  }
  assertIso8601Timestamp(input.reviewed_at, 'reviewed_at');

  return {
    review_id: input.review_id,
    project_id: input.project_id,
    subject_type: input.subject_type,
    subject_revision_id: input.subject_revision_id,
    judgement: input.judgement,
    method: input.method,
    reviewer_build: input.reviewer_build,
    input_hash: input.input_hash,
    rationale: input.rationale,
    reviewed_at: input.reviewed_at,
  };
}

const REVIEW_METHODS: readonly ReviewMethod[] = ['model', 'human'];
const REVIEW_RESULTS: readonly ReviewResult[] = [
  'passed_model',
  'passed_human',
  'needs_review',
  'rejected',
];
const REVIEW_SUBJECT_TYPES: readonly ReviewRecord['subject_type'][] = [
  'evidence_link_revision',
  'claim_revision',
  'report_revision',
];

// ---------------------------------------------------------------------------
// epistemic_status 计算（§4.3 判定表）
// ---------------------------------------------------------------------------

export interface EpistemicComputeOptions {
  /** 复核政策（§6.4 review_level）：model_assisted 或 human_reviewed_scoped。 */
  policy: ReviewLevel;
  /** 推断依赖集合（§4.4）；计算 inference 的前提完整性时使用。 */
  dependencies?: readonly ClaimDependency[];
  /** 结论修订索引；用于检查依赖的父修订存在及其状态。 */
  revisions_by_id?: ReadonlyMap<string, ClaimRevision>;
  /** 可选版本索引：用于 §9.1 规则 1 判断反驳锚点是否因版本/范围错配而非同范围直接冲突。 */
  version_index?: ReadonlyMap<string, SourceVersionFreshnessInfo>;
}

/**
 * 链接的锚点有效性：至少一个锚点且全部能在 anchors_by_id 解析。
 * 锚点缺失的关系修订不参与判定；该完整性问题由 snapshot.seal（§5.1）与 V1（§6.3）阻断。
 */
function linkAnchorsResolvable(
  link: EvidenceLinkRevision,
  anchorsById: ReadonlyMap<string, EvidenceAnchor>,
): boolean {
  if (link.anchor_ids.length === 0) {
    return false;
  }
  return link.anchor_ids.every((anchorId) => anchorsById.has(anchorId));
}

/**
 * 链接是否按政策通过复核（§4.3 / §6.4）：
 *   - model_assisted：存在 passed_model 或 passed_human 的复核即通过；
 *   - human_reviewed_scoped：必须存在 method='human' 且 result='passed_human' 的复核；
 *     passed_model 不算通过（D04：复核方式是独立事实）。
 * 只统计 subject 与该链接一致的复核记录。
 */
function linkPassesPolicy(
  link: EvidenceLinkRevision,
  reviews: readonly ReviewRecord[],
  policy: ReviewLevel,
): boolean {
  const relevant = reviews.filter(
    (review) =>
      review.subject_type === 'evidence_link_revision' &&
      review.subject_revision_id === link.evidence_link_revision_id,
  );
  if (policy === 'human_reviewed_scoped') {
    return relevant.some((review) => review.method === 'human' && review.judgement === 'passed_human');
  }
  return relevant.some((review) => review.judgement === 'passed_model' || review.judgement === 'passed_human');
}

/**
 * 反驳链接是否属于 §9.1 规则 1 的“版本/范围错配（非同范围直接冲突）”。
 * 仅当调用方传入 version_index 且 claim.scope.version 已声明、锚点版本明确已知且与 scope.version 不一致
 * （或被 exclude_version 显式排除）时返回 true；其余情形按同范围处理（保守不放行）。
 */
function contradictionIsVersionScopeMismatch(
  claim: ClaimRevision,
  link: EvidenceLinkRevision,
  anchorsById: ReadonlyMap<string, EvidenceAnchor>,
  versionIndex?: ReadonlyMap<string, SourceVersionFreshnessInfo>,
): boolean {
  if (versionIndex === undefined) {
    return false;
  }
  const hasExplicitVersionConstraint =
    claim.scope.version !== undefined ||
    (claim.scope.conditions ?? []).some((c) => c.trim().startsWith('exclude_version:'));
  if (!hasExplicitVersionConstraint) {
    return false;
  }
  let mismatchedCount = 0;
  for (const anchorId of link.anchor_ids) {
    const anchor = anchorsById.get(anchorId);
    if (!anchor) {
      return false;
    }
    const label = versionIndex.get(anchor.source_version_id)?.version_label;
    if (typeof label !== 'string' || label.length === 0) {
      return false; // 版本未知不跳过冲突判定
    }
    const excluded = conditionExcludesVersion(claim.scope, label);
    const versionDiffers = claim.scope.version !== undefined && label !== claim.scope.version;
    if (excluded || versionDiffers) {
      mismatchedCount += 1;
    }
  }
  return mismatchedCount > 0 && mismatchedCount === link.anchor_ids.length;
}

/**
 * 反驳是否“未处理”（N02 docs/contracts/research-loop.md §9.1–§9.2 冻结口径）：
 *   1. 无复核或仅 needs_review → 未处理（保守阻断 supported，防止不复核绕过冲突）；
 *   2. 存在人工确认的 passed_human → 模型 method='model' 的 rejected 绝不可推翻人工结论，
 *      仅当存在时间不早于最新 passed_human 的 method='human' 且 judgement='rejected' 时才算已驳回；
 *   3. human_reviewed_scoped 政策下，驳回反驳必须由 method='human' 且 judgement='rejected' 给出；
 *   4. model_assisted 政策下（且无未推翻的 passed_human），任意 method 的 judgement='rejected'
 *      视为已驳回。
 */
function contradictionUnresolved(
  linkId: string,
  reviews: readonly ReviewRecord[],
  policy: ReviewLevel,
): boolean {
  const relevant = reviews.filter(
    (review) =>
      review.subject_type === 'evidence_link_revision' &&
      review.subject_revision_id === linkId,
  );
  if (relevant.length === 0) {
    return true;
  }

  let latestPassedHumanMs = Number.NEGATIVE_INFINITY;
  for (const review of relevant) {
    if (review.method === 'human' && review.judgement === 'passed_human') {
      const ts = Date.parse(review.reviewed_at);
      if (Number.isFinite(ts) && ts > latestPassedHumanMs) {
        latestPassedHumanMs = ts;
      }
    }
  }

  if (latestPassedHumanMs !== Number.NEGATIVE_INFINITY) {
    // 存在人工确认成立的反驳：只有人工给出且时间不早于该确认的 rejected 才可推翻（§9.2 路径 A）。
    const overriddenByHuman = relevant.some((review) => {
      if (review.method !== 'human' || review.judgement !== 'rejected') {
        return false;
      }
      const ts = Date.parse(review.reviewed_at);
      return Number.isFinite(ts) && ts >= latestPassedHumanMs;
    });
    return !overriddenByHuman;
  }

  if (policy === 'human_reviewed_scoped') {
    return !relevant.some((review) => review.method === 'human' && review.judgement === 'rejected');
  }
  return !relevant.some((review) => review.judgement === 'rejected');
}

/**
 * 按 §4.3 判定表与 N02 research-loop.md §9 冻结规则计算 epistemic_status（服务计算，不接受调用方给定）：
 *   1. kind='inference'：前提依赖完整（至少一条 child 为该修订的依赖；每个依赖的父修订存在、
 *      epistemic_status 为 supported/derived、推导说明非空）：
 *      - 若前提不全 → 'insufficient'；
 *      - 若前提完整但自身挂有未驳回的直接 contradicts 链接 → 'disputed'（§9.3）；
 *      - 否则 → 'derived'。
 *   2. 其余 kind：至少一条 relation='supports' 的链接锚点可解析且按政策通过复核，
 *      且无同范围未处理重大冲突 → 'supported'；
 *   3. 同一适用范围存在通过支持与未驳回反驳（含待复核反驳）→ 'disputed'；
 *   4. 只有 context_only、只有反驳无通过支持、无有效证据或仍待复核 → 'insufficient'。
 */
export function computeEpistemicStatus(
  claim: ClaimRevision,
  links: readonly EvidenceLinkRevision[],
  anchorsById: ReadonlyMap<string, EvidenceAnchor>,
  reviewsByLinkId: ReadonlyMap<string, readonly ReviewRecord[]>,
  opts: EpistemicComputeOptions,
): EpistemicStatus {
  const ownLinks = links.filter((link) => link.claim_revision_id === claim.claim_revision_id);

  const hasUnresolvedContradiction = (): boolean =>
    ownLinks.some(
      (link) =>
        link.relation === 'contradicts' &&
        linkAnchorsResolvable(link, anchorsById) &&
        !contradictionIsVersionScopeMismatch(claim, link, anchorsById, opts.version_index) &&
        contradictionUnresolved(
          link.evidence_link_revision_id,
          reviewsByLinkId.get(link.evidence_link_revision_id) ?? [],
          opts.policy,
        ),
    );

  if (claim.kind === 'inference') {
    const ownDependencies = (opts.dependencies ?? []).filter(
      (dependency) => dependency.child_claim_revision_id === claim.claim_revision_id,
    );
    const complete =
      ownDependencies.length > 0 &&
      ownDependencies.every((dependency) => {
        if (typeof dependency.rationale !== 'string' || dependency.rationale.trim().length === 0) {
          return false;
        }
        const parent = opts.revisions_by_id?.get(dependency.parent_claim_revision_id);
        if (parent === undefined) {
          return false;
        }
        return parent.epistemic_status === 'supported' || parent.epistemic_status === 'derived';
      });
    if (!complete) {
      return 'insufficient';
    }
    return hasUnresolvedContradiction() ? 'disputed' : 'derived';
  }

  const passedSupports = ownLinks.filter(
    (link) =>
      link.relation === 'supports' &&
      linkAnchorsResolvable(link, anchorsById) &&
      linkPassesPolicy(link, reviewsByLinkId.get(link.evidence_link_revision_id) ?? [], opts.policy),
  );
  if (passedSupports.length === 0) {
    // 只有 context_only、只有反驳无通过支持、无有效证据或仍待复核（§4.3 表、§9.3）。
    return 'insufficient';
  }
  return hasUnresolvedContradiction() ? 'disputed' : 'supported';
}

// ---------------------------------------------------------------------------
// freshness_status（§4.3 表末行 / A10）
// ---------------------------------------------------------------------------

/** 版本索引条目：调用方从存储层把 source_version_id 解析为版本标签与发布时间后传入。 */
export interface SourceVersionFreshnessInfo {
  source_version_id: string;
  /** 版本标签（如 "2.1"）；缺失表示版本未知。 */
  version_label?: string;
  /** 资料发布时间（ISO-8601）；null/undefined 表示发布时间未知（§3.1：发布时间未知则为空）。 */
  published_at?: string | null;
}

/**
 * scope 是否显式排除某版本。
 * v1 约定（待契约确认）：ClaimScope.conditions 中形如 "exclude_version:<label>" 的条目
 * 表示"scope 明确不含该版本"，对应 §4.3 表 out_of_scope 分支。scope 的结构化形状
 * 尚未冻结（types.ts ClaimScope 注释），该约定在契约冻结后需复核。
 */
function conditionExcludesVersion(scope: ClaimScope, versionLabel: string): boolean {
  return (scope.conditions ?? []).some(
    (condition) => condition.trim() === `exclude_version:${versionLabel}`,
  );
}

/**
 * 按 §4.3 表末行计算 freshness_status：
 *   - scope 明确不含（全部锚点版本均被 scope.conditions 的 exclude_version: 显式排除）
 *     → 'out_of_scope'；
 *   - 锚点版本与 scope.version 不匹配、或版本/时间信息无法确认 → 'review_required'
 *     （先判断范围能否收窄，不机械认定反驳）；
 *   - 无版本/时间约束且锚点信息齐全 → 'current_in_scope'。
 * 优先级：out_of_scope（全部锚点被显式排除）> review_required > current_in_scope；
 * 部分锚点被排除、部分可用时按"存在不匹配"处理为 review_required。
 * 无锚点（无证据可判断）→ 'review_required'（对应"仍待复核"，§4.3 表 insufficient 行）。
 *
 * 待契约确认：scope.time 是自由文本（"时间范围或时点"），本实现只在
 * "scope.time 已声明但锚点发布时间未知"时判 review_required；时间区间的包含比较
 * 需要 scope.time 的结构化形状冻结后再实现。
 */
export function computeFreshnessStatus(
  claim: ClaimRevision,
  anchors: readonly EvidenceAnchor[],
  versionIndex: ReadonlyMap<string, SourceVersionFreshnessInfo>,
): FreshnessStatus {
  const scope = claim.scope;
  const infos = anchors.map((anchor) => versionIndex.get(anchor.source_version_id));

  const excluded = anchors.filter((anchor, index) => {
    const label = infos[index]?.version_label;
    return typeof label === 'string' && label.length > 0 && conditionExcludesVersion(scope, label);
  });
  if (anchors.length > 0 && excluded.length === anchors.length) {
    return 'out_of_scope'; // scope 明确不含全部依据版本
  }

  for (let index = 0; index < anchors.length; index += 1) {
    const info = infos[index];
    if (scope.version !== undefined) {
      const label = info?.version_label;
      if (typeof label !== 'string' || label.length === 0) {
        return 'review_required'; // 锚点版本未知，无法确认在范围内
      }
      if (label !== scope.version) {
        // 存在版本不匹配：先判断范围能否收窄，不机械认定反驳（§4.3 表末行）。
        return 'review_required';
      }
    }
    if (scope.time !== undefined) {
      const publishedAt = info?.published_at;
      if (typeof publishedAt !== 'string' || publishedAt.length === 0) {
        return 'review_required'; // 时间约束已声明但锚点发布时间未知
      }
    }
  }
  if (anchors.length === 0) {
    return 'review_required';
  }
  return 'current_in_scope';
}

/**
 * 范围不匹配检测（A10：把 2.1 的证据用于 3.0 → SCOPE_MISMATCH 或范围待复核）：
 * 本函数是硬失败变体——当锚点版本与 scope.version 不一致、或被 scope 显式排除时
 * 抛 ResearchCoreError（code=SCOPE_MISMATCH）；无版本声明或无法确认版本时返回 false。
 * versionIndex 可选（EvidenceAnchor 本身不含版本标签，附录 A；版本信息需调用方提供，
 * 与 computeFreshnessStatus 的 versionIndex 一致）。
 */
export function detectScopeMismatch(
  claim: ClaimRevision,
  anchors: readonly EvidenceAnchor[],
  versionIndex?: ReadonlyMap<string, SourceVersionFreshnessInfo>,
): false {
  const scope = claim.scope;
  if (scope.version === undefined) {
    return false;
  }
  for (const anchor of anchors) {
    const label = versionIndex?.get(anchor.source_version_id)?.version_label;
    if (typeof label !== 'string' || label.length === 0) {
      continue; // 版本未知：交给 computeFreshnessStatus 判 review_required
    }
    if (label !== scope.version || conditionExcludesVersion(scope, label)) {
      throw new ResearchCoreError(SCOPE_MISMATCH, '锚点所属内容版本与结论 scope.version 不一致（A10）', {
        details: {
          reason: 'anchor_version_out_of_scope',
          claim_revision_id: claim.claim_revision_id,
          anchor_id: anchor.anchor_id,
          source_version_id: anchor.source_version_id,
          scope_version: scope.version,
          anchor_version_label: label,
        },
      });
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// 独立来源链计数（§4.3 / A12）
// ---------------------------------------------------------------------------

/**
 * 统计独立来源链数（§4.3："一个资料作者、多个转载页面仍只构成一条来源链，
 * 不能用链接数放大独立支持度"；A12：两条转载指向同一原始来源 → 不计为两个独立支持源）。
 *
 * chainIdByLinkId 由调用方按来源 lineage（§3.1：source lineage 单独记录）提供：
 * 链接 id → 来源链 id（如原始来源的 source_id）。同一链内的转载合并计 1。
 * 计数范围是调用方传入的链接集合（如某结论修订的 supports 链接）。
 * 链接缺少链映射时不做静默推断（静默把无映射链接各自计 1 会放大独立支持度），
 * 直接抛 VALIDATION_BLOCKED（reason='link_missing_chain_mapping'）。
 */
export function countIndependentSourceChains(
  links: readonly EvidenceLinkRevision[],
  chainIdByLinkId: ReadonlyMap<string, string>,
): number {
  const chainIds = new Set<string>();
  for (const link of links) {
    const chainId = chainIdByLinkId.get(link.evidence_link_revision_id);
    if (typeof chainId !== 'string' || chainId.length === 0) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '证据链接缺少来源链映射，无法统计独立支持度', {
        details: {
          reason: 'link_missing_chain_mapping',
          evidence_link_revision_id: link.evidence_link_revision_id,
        },
      });
    }
    chainIds.add(chainId);
  }
  return chainIds.size;
}
