// 结论与证据关系规则的契约测试（v0.2 §4.2 / §4.3 / §4.4、§8.2）。
// 覆盖：§4.3 判定表各分支（supported / disputed / insufficient / derived）、
// human_reviewed_scoped 政策下 passed_model 不算通过（D04）、模型不能伪造人工复核（§8.2）、
// A14 修订重置、A10 SCOPE_MISMATCH、A12 转载同链计数。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ResearchCoreError, SCOPE_MISMATCH, VALIDATION_BLOCKED } from '../src/errors.ts';
import { sha256Hex } from '../src/hash.ts';
import type {
  ClaimDependency,
  ClaimRevision,
  EvidenceAnchor,
  EvidenceLinkRevision,
  ReviewRecord,
} from '../src/types.ts';
import {
  computeEpistemicStatus,
  computeFreshnessStatus,
  countIndependentSourceChains,
  createEvidenceLink,
  createReviewRecord,
  detectScopeMismatch,
  reviseClaim,
  type SourceVersionFreshnessInfo,
} from '../src/evidence.ts';

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

const ISO = '2026-11-27T10:00:00Z';

function makeClaim(overrides: Partial<ClaimRevision> = {}): ClaimRevision {
  return {
    claim_id: 'clm_1',
    claim_revision_id: 'cr_1',
    project_id: 'prj_1',
    task_id: 'task_1',
    question_id: 'q_1',
    statement: '组件甲 2.1 支持本地嵌入模型。',
    kind: 'reported_fact',
    scope: { object: '组件甲', version: '2.1' },
    epistemic_status: 'insufficient',
    freshness_status: 'review_required',
    authored_by: 'writer_v1',
    created_at: ISO,
    ...overrides,
  };
}

function makeAnchor(overrides: Partial<EvidenceAnchor> = {}): EvidenceAnchor {
  const quote = '版本2.1支持本地嵌入模型。';
  return {
    schema_version: '1.0',
    anchor_id: 'anc_1',
    project_id: 'prj_1',
    source_version_id: 'sv_1',
    parse_revision_id: 'parse_1',
    block_id: 'blk_1',
    span: { start: 0, end: 14 },
    quote,
    quote_sha256: sha256Hex(quote),
    locator: { kind: 'text_block', block_ordinal: 0 },
    quality_flags: [],
    ...overrides,
  };
}

function makeLink(
  claimRevisionId: string,
  anchorIds: string[],
  relation: EvidenceLinkRevision['relation'],
  overrides: Partial<EvidenceLinkRevision> = {},
): EvidenceLinkRevision {
  return {
    evidence_link_revision_id: `elr_${Math.random().toString(36).slice(2, 8)}`,
    project_id: 'prj_1',
    claim_revision_id: claimRevisionId,
    anchor_ids: [...anchorIds],
    relation,
    authored_by: 'writer_v1',
    created_at: ISO,
    ...overrides,
  };
}

function makeReview(
  subjectRevisionId: string,
  judgement: ReviewRecord['judgement'],
  method: ReviewRecord['method'],
  overrides: Partial<ReviewRecord> = {},
): ReviewRecord {
  return {
    review_id: `rev_${Math.random().toString(36).slice(2, 8)}`,
    project_id: 'prj_1',
    subject_type: 'evidence_link_revision',
    subject_revision_id: subjectRevisionId,
    judgement,
    method,
    reviewer_build: 'reviewer_v1',
    input_hash: sha256Hex(subjectRevisionId),
    rationale: '按 §4.3 复核口径检查',
    reviewed_at: ISO,
    ...overrides,
  };
}

function makeDependency(
  parent: string,
  child: string,
  overrides: Partial<ClaimDependency> = {},
): ClaimDependency {
  return {
    claim_dependency_id: `dep_${parent}_${child}`,
    project_id: 'prj_1',
    parent_claim_revision_id: parent,
    child_claim_revision_id: child,
    dependency_type: 'premise',
    rationale: '由前提 1 推导',
    created_at: ISO,
    ...overrides,
  };
}

function catchError(fn: () => unknown, expectedCode: string, expectedReason: string): ResearchCoreError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ResearchCoreError, '应抛出 ResearchCoreError');
  assert.equal(caught.code, expectedCode);
  assert.equal(caught.details.reason, expectedReason);
  return caught;
}

// ---------------------------------------------------------------------------
// reviseClaim（§4.2 / A14）
// ---------------------------------------------------------------------------

test('reviseClaim：statement/scope/kind 全部未变 → 拒绝（no_semantic_change）', () => {
  const previous = makeClaim();
  catchError(
    () => reviseClaim(previous, {}, { claim_revision_id: 'cr_2', created_at: ISO }),
    VALIDATION_BLOCKED,
    'no_semantic_change',
  );
  catchError(
    () => reviseClaim(previous, { statement: previous.statement }, { claim_revision_id: 'cr_2', created_at: ISO }),
    VALIDATION_BLOCKED,
    'no_semantic_change',
  );
  // scope 深比较：键顺序不同的等值 scope 不是变化。
  catchError(
    () =>
      reviseClaim(
        previous,
        { scope: { version: '2.1', object: '组件甲' } },
        { claim_revision_id: 'cr_2', created_at: ISO },
      ),
    VALIDATION_BLOCKED,
    'no_semantic_change',
  );
});

test('reviseClaim：纯空白差异不构成实质变化 → 拒绝', () => {
  const previous = makeClaim();
  catchError(
    () => reviseClaim(previous, { statement: `${previous.statement} ` }, { claim_revision_id: 'cr_2', created_at: ISO }),
    VALIDATION_BLOCKED,
    'no_semantic_change',
  );
});

test('A14：修改 statement 创建新修订；epistemic_status 重置为 insufficient、旧复核不继承', () => {
  const previous = makeClaim({ epistemic_status: 'supported', freshness_status: 'current_in_scope' });
  const { revision, previous: superseded } = reviseClaim(
    previous,
    { statement: '组件甲 2.1 在离线环境支持本地嵌入模型。' },
    { claim_revision_id: 'cr_2', created_at: '2026-11-27T11:00:00Z', authored_by: 'writer_v2' },
  );
  assert.equal(revision.claim_revision_id, 'cr_2');
  assert.equal(revision.claim_id, previous.claim_id);
  assert.equal(revision.project_id, previous.project_id);
  assert.equal(revision.task_id, previous.task_id);
  assert.equal(revision.question_id, previous.question_id);
  assert.equal(revision.epistemic_status, 'insufficient');
  assert.equal(revision.freshness_status, 'review_required');
  assert.equal(revision.authored_by, 'writer_v2');
  assert.equal(superseded.superseded_by, 'cr_2');
  // 纯函数：入参对象不被修改。
  assert.equal(previous.superseded_by, undefined);
});

test('reviseClaim：kind / scope 变化同样创建新修订', () => {
  const { revision } = reviseClaim(
    makeClaim({ epistemic_status: 'supported' }),
    { kind: 'inference' },
    { claim_revision_id: 'cr_kind', created_at: ISO },
  );
  assert.equal(revision.kind, 'inference');
  assert.equal(revision.epistemic_status, 'insufficient');

  const { revision: scopeRevision } = reviseClaim(
    makeClaim(),
    { scope: { object: '组件甲', version: '2.1', conditions: ['仅限 CPU 推理'] } },
    { claim_revision_id: 'cr_scope', created_at: ISO },
  );
  assert.deepEqual(scopeRevision.scope, { object: '组件甲', version: '2.1', conditions: ['仅限 CPU 推理'] });
});

test('reviseClaim：patch 携带非法字段 / 重复修订 id / 空 statement → 拒绝', () => {
  const previous = makeClaim();
  catchError(
    () =>
      reviseClaim(
        previous,
        { statement: '新措辞', epistemic_status: 'supported' } as never,
        { claim_revision_id: 'cr_2', created_at: ISO },
      ),
    VALIDATION_BLOCKED,
    'patch_field_not_allowed',
  );
  catchError(
    () => reviseClaim(previous, { kind: 'recommendation' }, { claim_revision_id: previous.claim_revision_id, created_at: ISO }),
    VALIDATION_BLOCKED,
    'revision_id_must_differ',
  );
  catchError(
    () => reviseClaim(previous, { statement: '   ' }, { claim_revision_id: 'cr_2', created_at: ISO }),
    VALIDATION_BLOCKED,
    'empty_statement',
  );
  catchError(
    () => reviseClaim(previous, { kind: 'recommendation' }, { claim_revision_id: 'cr_2', created_at: 'not-a-date' }),
    VALIDATION_BLOCKED,
    'invalid_timestamp',
  );
});

// ---------------------------------------------------------------------------
// createEvidenceLink（§4.3）
// ---------------------------------------------------------------------------

test('createEvidenceLink：正常创建，anchor_ids 按约定排序保存', () => {
  const claim = makeClaim();
  const link = createEvidenceLink(
    claim,
    [makeAnchor({ anchor_id: 'anc_02' }), makeAnchor({ anchor_id: 'anc_01' })],
    'supports',
    { evidence_link_revision_id: 'elr_1', created_at: ISO },
  );
  assert.equal(link.claim_revision_id, claim.claim_revision_id);
  assert.equal(link.project_id, claim.project_id);
  assert.equal(link.relation, 'supports');
  assert.deepEqual(link.anchor_ids, ['anc_01', 'anc_02']);
  assert.equal(link.authored_by, claim.authored_by);
});

test('createEvidenceLink：空锚点 / 重复锚点 / 非法 relation → 拒绝', () => {
  const claim = makeClaim();
  catchError(
    () => createEvidenceLink(claim, [], 'supports', { evidence_link_revision_id: 'elr_x', created_at: ISO }),
    VALIDATION_BLOCKED,
    'anchors_required',
  );
  catchError(
    () =>
      createEvidenceLink(
        claim,
        [makeAnchor({ anchor_id: 'anc_1' }), makeAnchor({ anchor_id: 'anc_1', block_id: 'blk_2' })],
        'supports',
        { evidence_link_revision_id: 'elr_x', created_at: ISO },
      ),
    VALIDATION_BLOCKED,
    'duplicate_anchor_id',
  );
  catchError(
    () => createEvidenceLink(claim, [makeAnchor()], 'bogus' as never, { evidence_link_revision_id: 'elr_x', created_at: ISO }),
    VALIDATION_BLOCKED,
    'invalid_relation',
  );
  catchError(
    () => createEvidenceLink(claim, [makeAnchor()], 'supports', { evidence_link_revision_id: '', created_at: ISO }),
    VALIDATION_BLOCKED,
    'link_id_required',
  );
});

test('createEvidenceLink：跨项目锚点 → SCOPE_MISMATCH（A20）', () => {
  const claim = makeClaim();
  const foreignAnchor = makeAnchor({ anchor_id: 'anc_foreign', project_id: 'prj_other' });
  catchError(
    () => createEvidenceLink(claim, [foreignAnchor], 'supports', { evidence_link_revision_id: 'elr_x', created_at: ISO }),
    SCOPE_MISMATCH,
    'anchor_project_mismatch',
  );
});

// ---------------------------------------------------------------------------
// createReviewRecord（§4.3 / §8.2）
// ---------------------------------------------------------------------------

test('§8.2：callerIsModel=true 且 method=human → 拒绝（模型不能把复核方式填成人工）', () => {
  const input = {
    review_id: 'rev_x1',
    project_id: 'prj_1',
    subject_type: 'evidence_link_revision' as const,
    subject_revision_id: 'elr_1',
    judgement: 'passed_human' as const,
    method: 'human' as const,
    reviewer_build: 'model_build_9',
    input_hash: sha256Hex('elr_1'),
    rationale: '复核通过',
    reviewed_at: ISO,
  };
  catchError(() => createReviewRecord(input, { callerIsModel: true }), VALIDATION_BLOCKED, 'model_cannot_claim_human_review');
  // 同样的输入由宿主/人工通道登记则合法。
  const record = createReviewRecord(input, { callerIsModel: false });
  assert.equal(record.method, 'human');
  assert.equal(record.judgement, 'passed_human');
});

test('createReviewRecord：input_hash 必填；judgement 与 method 交叉校验', () => {
  const base = {
    review_id: 'rev_x2',
    project_id: 'prj_1',
    subject_type: 'evidence_link_revision' as const,
    subject_revision_id: 'elr_1',
    judgement: 'passed_model' as const,
    method: 'model' as const,
    reviewer_build: 'reviewer_v1',
    input_hash: '',
    rationale: '复核通过',
    reviewed_at: ISO,
  };
  catchError(() => createReviewRecord(base, { callerIsModel: false }), VALIDATION_BLOCKED, 'input_hash_required');
  catchError(
    () => createReviewRecord({ ...base, input_hash: sha256Hex('elr_1'), judgement: 'passed_human' }, { callerIsModel: false }),
    VALIDATION_BLOCKED,
    'result_method_mismatch',
  );
  catchError(
    () =>
      createReviewRecord(
        { ...base, input_hash: sha256Hex('elr_1'), method: 'human', judgement: 'passed_model' },
        { callerIsModel: false },
      ),
    VALIDATION_BLOCKED,
    'result_method_mismatch',
  );
  catchError(
    () =>
      createReviewRecord({ ...base, input_hash: sha256Hex('elr_1'), judgement: 'bogus' as never }, { callerIsModel: false }),
    VALIDATION_BLOCKED,
    'invalid_review_result',
  );
  // 合法的模型复核。
  const record = createReviewRecord({ ...base, input_hash: sha256Hex('elr_1') }, { callerIsModel: true });
  assert.equal(record.judgement, 'passed_model');
  assert.equal(record.method, 'model');
});

// ---------------------------------------------------------------------------
// computeEpistemicStatus（§4.3 判定表）
// ---------------------------------------------------------------------------

function epistemicSetup() {
  const claim = makeClaim();
  const anchor = makeAnchor();
  const anchorsById = new Map([[anchor.anchor_id, anchor]]);
  return { claim, anchor, anchorsById };
}

test('§4.3 表：一条支持关系通过 model_assisted 复核 → supported', () => {
  const { claim, anchorsById } = epistemicSetup();
  const support = makeLink(claim.claim_revision_id, ['anc_1'], 'supports', { evidence_link_revision_id: 'elr_s1' });
  const reviews = new Map([[support.evidence_link_revision_id, [makeReview(support.evidence_link_revision_id, 'passed_model', 'model')]]]);
  assert.equal(
    computeEpistemicStatus(claim, [support], anchorsById, reviews, { policy: 'model_assisted' }),
    'supported',
  );
});

test('D04：human_reviewed_scoped 政策下 passed_model 不算通过 → insufficient；补人工复核 → supported', () => {
  const { claim, anchorsById } = epistemicSetup();
  const support = makeLink(claim.claim_revision_id, ['anc_1'], 'supports', { evidence_link_revision_id: 'elr_s2' });
  const modelReviews = new Map([
    [support.evidence_link_revision_id, [makeReview(support.evidence_link_revision_id, 'passed_model', 'model')]],
  ]);
  assert.equal(
    computeEpistemicStatus(claim, [support], anchorsById, modelReviews, { policy: 'human_reviewed_scoped' }),
    'insufficient',
  );
  const humanReviews = new Map([
    [
      support.evidence_link_revision_id,
      [
        makeReview(support.evidence_link_revision_id, 'passed_model', 'model'),
        makeReview(support.evidence_link_revision_id, 'passed_human', 'human'),
      ],
    ],
  ]);
  assert.equal(
    computeEpistemicStatus(claim, [support], anchorsById, humanReviews, { policy: 'human_reviewed_scoped' }),
    'supported',
  );
});

test('§4.3 表：同一适用范围存在支持与反驳且未解释差异 → disputed；反驳被复核驳回 → supported', () => {
  const { claim, anchorsById } = epistemicSetup();
  const support = makeLink(claim.claim_revision_id, ['anc_1'], 'supports', { evidence_link_revision_id: 'elr_sp' });
  const contradict = makeLink(claim.claim_revision_id, ['anc_1'], 'contradicts', { evidence_link_revision_id: 'elr_ct' });
  const unresolved = new Map([
    [support.evidence_link_revision_id, [makeReview(support.evidence_link_revision_id, 'passed_model', 'model')]],
    // 反驳未复核 → 未处理 → disputed
  ]);
  assert.equal(
    computeEpistemicStatus(claim, [support, contradict], anchorsById, unresolved, { policy: 'model_assisted' }),
    'disputed',
  );
  const resolved = new Map([
    [support.evidence_link_revision_id, [makeReview(support.evidence_link_revision_id, 'passed_model', 'model')]],
    [contradict.evidence_link_revision_id, [makeReview(contradict.evidence_link_revision_id, 'rejected', 'human')]],
  ]);
  assert.equal(
    computeEpistemicStatus(claim, [support, contradict], anchorsById, resolved, { policy: 'model_assisted' }),
    'supported',
  );
});

test('§4.3 表：只有 context_only / 支持未复核 / 支持锚点缺失 → insufficient', () => {
  const { claim, anchorsById } = epistemicSetup();
  const contextOnly = makeLink(claim.claim_revision_id, ['anc_1'], 'context_only', { evidence_link_revision_id: 'elr_c' });
  assert.equal(
    computeEpistemicStatus(claim, [contextOnly], anchorsById, new Map(), { policy: 'model_assisted' }),
    'insufficient',
  );
  const unreviewedSupport = makeLink(claim.claim_revision_id, ['anc_1'], 'supports', { evidence_link_revision_id: 'elr_u' });
  assert.equal(
    computeEpistemicStatus(claim, [unreviewedSupport], anchorsById, new Map(), { policy: 'model_assisted' }),
    'insufficient',
  );
  const danglingSupport = makeLink(claim.claim_revision_id, ['anc_missing'], 'supports', {
    evidence_link_revision_id: 'elr_d',
  });
  const reviews = new Map([[danglingSupport.evidence_link_revision_id, [makeReview(danglingSupport.evidence_link_revision_id, 'passed_model', 'model')]]]);
  assert.equal(
    computeEpistemicStatus(claim, [danglingSupport], anchorsById, reviews, { policy: 'model_assisted' }),
    'insufficient',
  );
});

test('§4.3 表：inference 前提/推导说明/依赖完整 → derived；前提不全 → insufficient', () => {
  const { claim: parent, anchorsById } = epistemicSetup();
  const supportedParent = makeClaim({
    claim_id: 'clm_p',
    claim_revision_id: 'cr_parent',
    kind: 'reported_fact',
    epistemic_status: 'supported',
  });
  const inference = makeClaim({
    claim_id: 'clm_i',
    claim_revision_id: 'cr_inference',
    kind: 'inference',
    question_id: 'q_1',
  });
  const dependency = makeDependency('cr_parent', 'cr_inference', { claim_dependency_id: 'dep_1', rationale: '由前提直接推导' });
  const revisionsById = new Map([
    [supportedParent.claim_revision_id, supportedParent],
    [inference.claim_revision_id, inference],
  ]);
  assert.equal(
    computeEpistemicStatus(inference, [], anchorsById, new Map(), {
      policy: 'model_assisted',
      dependencies: [dependency],
      revisions_by_id: revisionsById,
    }),
    'derived',
  );
  // 父修订是 disputed/insufficient → 前提不完整 → insufficient。
  const disputedParent = makeClaim({
    claim_id: 'clm_p',
    claim_revision_id: 'cr_parent',
    kind: 'reported_fact',
    epistemic_status: 'disputed',
  });
  assert.equal(
    computeEpistemicStatus(inference, [], anchorsById, new Map(), {
      policy: 'model_assisted',
      dependencies: [dependency],
      revisions_by_id: new Map([
        [disputedParent.claim_revision_id, disputedParent],
        [inference.claim_revision_id, inference],
      ]),
    }),
    'insufficient',
  );
  // 父修订不存在 / 无依赖 / rationale 为空 → insufficient。
  assert.equal(
    computeEpistemicStatus(inference, [], anchorsById, new Map(), {
      policy: 'model_assisted',
      dependencies: [dependency],
      revisions_by_id: new Map([[inference.claim_revision_id, inference]]),
    }),
    'insufficient',
  );
  assert.equal(
    computeEpistemicStatus(inference, [], anchorsById, new Map(), {
      policy: 'model_assisted',
      dependencies: [],
      revisions_by_id: revisionsById,
    }),
    'insufficient',
  );
  assert.equal(
    computeEpistemicStatus(inference, [], anchorsById, new Map(), {
      policy: 'model_assisted',
      dependencies: [makeDependency('cr_parent', 'cr_inference', { claim_dependency_id: 'dep_2', rationale: '   ' })],
      revisions_by_id: revisionsById,
    }),
    'insufficient',
  );
});

// ---------------------------------------------------------------------------
// computeFreshnessStatus / detectScopeMismatch（§4.3 表末行 / A10）
// ---------------------------------------------------------------------------

const versionIndex = new Map<string, SourceVersionFreshnessInfo>([
  ['sv_1', { source_version_id: 'sv_1', version_label: '2.1', published_at: '2026-11-01T00:00:00Z' }],
  ['sv_30', { source_version_id: 'sv_30', version_label: '3.0', published_at: '2026-11-20T00:00:00Z' }],
  ['sv_notime', { source_version_id: 'sv_notime', version_label: '2.1', published_at: null }],
]);

test('freshness：锚点版本与 scope.version 一致 → current_in_scope；不一致 → review_required（不机械认定反驳）', () => {
  const claim = makeClaim({ scope: { object: '组件甲', version: '2.1' } });
  const anchors = [makeAnchor()];
  assert.equal(computeFreshnessStatus(claim, anchors, versionIndex), 'current_in_scope');

  const anchors30 = [makeAnchor({ anchor_id: 'anc_30', source_version_id: 'sv_30' })];
  assert.equal(computeFreshnessStatus(claim, anchors30, versionIndex), 'review_required');
});

test('freshness：锚点版本未知 / scope.time 已声明但发布时间未知 → review_required', () => {
  const claim = makeClaim({ scope: { object: '组件甲', version: '2.1' } });
  const unknownVersion = [makeAnchor({ source_version_id: 'sv_unknown' })];
  assert.equal(computeFreshnessStatus(claim, unknownVersion, versionIndex), 'review_required');

  const timeClaim = makeClaim({ scope: { object: '组件甲', version: '2.1', time: '2026-11-27T00:00:00Z' } });
  const anchorsNoTime = [makeAnchor({ source_version_id: 'sv_notime' })];
  assert.equal(computeFreshnessStatus(timeClaim, anchorsNoTime, versionIndex), 'review_required');
  // 时间信息齐全时不因 time 拦截。
  assert.equal(computeFreshnessStatus(timeClaim, [makeAnchor()], versionIndex), 'current_in_scope');
});

test('freshness：scope 明确不含（exclude_version:）→ out_of_scope；部分排除 → review_required', () => {
  const claim = makeClaim({
    scope: { object: '组件甲', version: '2.1', conditions: ['exclude_version:3.0'] },
  });
  const anchors30 = [makeAnchor({ anchor_id: 'anc_30', source_version_id: 'sv_30' })];
  assert.equal(computeFreshnessStatus(claim, anchors30, versionIndex), 'out_of_scope');
  // 一个锚点被明确排除、另一个在范围内 → 存在不匹配状态，按 review_required 处理。
  const mixed = [makeAnchor({ anchor_id: 'anc_30', source_version_id: 'sv_30' }), makeAnchor()];
  assert.equal(computeFreshnessStatus(claim, mixed, versionIndex), 'review_required');
});

test('freshness：无版本/时间约束 → current_in_scope；无锚点 → review_required', () => {
  const claim = makeClaim({ scope: { object: '组件甲' } });
  assert.equal(computeFreshnessStatus(claim, [makeAnchor()], versionIndex), 'current_in_scope');
  assert.equal(computeFreshnessStatus(claim, [], versionIndex), 'review_required');
});

test('A10：detectScopeMismatch——把 2.1 的证据用于 3.0 → SCOPE_MISMATCH', () => {
  const claim = makeClaim({ scope: { object: '组件甲', version: '3.0' } });
  const anchors = [makeAnchor()];
  catchError(() => detectScopeMismatch(claim, anchors, versionIndex), SCOPE_MISMATCH, 'anchor_version_out_of_scope');
  // 版本一致 → 无不匹配。
  const claim21 = makeClaim({ scope: { object: '组件甲', version: '2.1' } });
  assert.equal(detectScopeMismatch(claim21, anchors, versionIndex), false);
  // 未声明 scope.version → 无法判定不匹配。
  assert.equal(detectScopeMismatch(makeClaim({ scope: { object: '组件甲' } }), anchors, versionIndex), false);
  // versionIndex 缺省（无法解析版本）→ 返回 false，不误报。
  assert.equal(detectScopeMismatch(claim, anchors), false);
});

// ---------------------------------------------------------------------------
// countIndependentSourceChains（§4.3 / A12）
// ---------------------------------------------------------------------------

test('A12：同一原始来源的转载只算一条链，不得用链接数放大独立支持度', () => {
  const claim = makeClaim();
  const linkA = makeLink(claim.claim_revision_id, ['anc_1'], 'supports', { evidence_link_revision_id: 'elr_a' });
  const linkB = makeLink(claim.claim_revision_id, ['anc_1'], 'supports', { evidence_link_revision_id: 'elr_b' });
  // 两条链接都转载自同一原始来源 src_root → 一条链。
  const chainMap = new Map([
    ['elr_a', 'src_root'],
    ['elr_b', 'src_root'],
  ]);
  assert.equal(countIndependentSourceChains([linkA, linkB], chainMap), 1);
  // 不同原始来源 → 两条链。
  const twoChains = new Map([
    ['elr_a', 'src_root'],
    ['elr_b', 'src_other'],
  ]);
  assert.equal(countIndependentSourceChains([linkA, linkB], twoChains), 2);
  // 缺少链映射 → 拒绝（静默各计 1 会放大独立支持度）。
  catchError(
    () => countIndependentSourceChains([linkA], new Map()),
    VALIDATION_BLOCKED,
    'link_missing_chain_mapping',
  );
});

// ---------------------------------------------------------------------------
// N02 §9 重大未处理冲突判定规则（权限阶梯 / reviewed 驳回 / inference 直接反驳）
// ---------------------------------------------------------------------------

test('N02 §9.1–§9.2：模型 rejected 不可推翻人工 passed_human 反驳；人工更晚 rejected 可推翻', () => {
  const { claim, anchorsById } = epistemicSetup();
  const support = makeLink(claim.claim_revision_id, ['anc_1'], 'supports', { evidence_link_revision_id: 'elr_s_h' });
  const contradict = makeLink(claim.claim_revision_id, ['anc_1'], 'contradicts', { evidence_link_revision_id: 'elr_c_h' });

  const humanConfirmedThenModelRejected = new Map([
    [support.evidence_link_revision_id, [makeReview(support.evidence_link_revision_id, 'passed_model', 'model')]],
    [
      contradict.evidence_link_revision_id,
      [
        makeReview(contradict.evidence_link_revision_id, 'passed_human', 'human', {
          review_id: 'rev_h1',
          reviewed_at: '2026-12-08T10:00:00.000Z',
        }),
        makeReview(contradict.evidence_link_revision_id, 'rejected', 'model', {
          review_id: 'rev_m2',
          reviewed_at: '2026-12-08T11:00:00.000Z',
        }),
      ],
    ],
  ]);
  assert.equal(
    computeEpistemicStatus(claim, [support, contradict], anchorsById, humanConfirmedThenModelRejected, {
      policy: 'model_assisted',
    }),
    'disputed',
  );

  // 人工给出更晚的 rejected → 允许推翻人工反驳，恢复 supported
  const humanOverridden = new Map([
    [support.evidence_link_revision_id, [makeReview(support.evidence_link_revision_id, 'passed_model', 'model')]],
    [
      contradict.evidence_link_revision_id,
      [
        makeReview(contradict.evidence_link_revision_id, 'passed_human', 'human', {
          review_id: 'rev_h1',
          reviewed_at: '2026-12-08T10:00:00.000Z',
        }),
        makeReview(contradict.evidence_link_revision_id, 'rejected', 'human', {
          review_id: 'rev_h2',
          reviewed_at: '2026-12-08T12:00:00.000Z',
        }),
      ],
    ],
  ]);
  assert.equal(
    computeEpistemicStatus(claim, [support, contradict], anchorsById, humanOverridden, {
      policy: 'model_assisted',
    }),
    'supported',
  );
});

test('N02 §9.1：human_reviewed_scoped 下模型 rejected 不可驳回反驳；人工 rejected 可驳回', () => {
  const { claim, anchorsById } = epistemicSetup();
  const support = makeLink(claim.claim_revision_id, ['anc_1'], 'supports', { evidence_link_revision_id: 'elr_sr' });
  const contradict = makeLink(claim.claim_revision_id, ['anc_1'], 'contradicts', { evidence_link_revision_id: 'elr_cr' });

  const modelRejects = new Map([
    [support.evidence_link_revision_id, [makeReview(support.evidence_link_revision_id, 'passed_human', 'human')]],
    [contradict.evidence_link_revision_id, [makeReview(contradict.evidence_link_revision_id, 'rejected', 'model')]],
  ]);
  assert.equal(
    computeEpistemicStatus(claim, [support, contradict], anchorsById, modelRejects, {
      policy: 'human_reviewed_scoped',
    }),
    'disputed',
  );

  const humanRejects = new Map([
    [support.evidence_link_revision_id, [makeReview(support.evidence_link_revision_id, 'passed_human', 'human')]],
    [contradict.evidence_link_revision_id, [makeReview(contradict.evidence_link_revision_id, 'rejected', 'human')]],
  ]);
  assert.equal(
    computeEpistemicStatus(claim, [support, contradict], anchorsById, humanRejects, {
      policy: 'human_reviewed_scoped',
    }),
    'supported',
  );
});

test('N02 §9.3：inference 前提完备但自身挂未驳回直接 contradicts → disputed；驳回后恢复 derived', () => {
  const { anchorsById } = epistemicSetup();
  const parent = makeClaim({
    claim_id: 'clm_p',
    claim_revision_id: 'cr_parent',
    kind: 'reported_fact',
    epistemic_status: 'supported',
  });
  const inference = makeClaim({
    claim_id: 'clm_i',
    claim_revision_id: 'cr_inf',
    kind: 'inference',
  });
  const dep = makeDependency('cr_parent', 'cr_inf', { claim_dependency_id: 'dep_i', rationale: '由前提推导' });
  const directContradict = makeLink('cr_inf', ['anc_1'], 'contradicts', {
    evidence_link_revision_id: 'elr_inf_ct',
  });
  const revisionsById = new Map([
    [parent.claim_revision_id, parent],
    [inference.claim_revision_id, inference],
  ]);

  assert.equal(
    computeEpistemicStatus(inference, [directContradict], anchorsById, new Map(), {
      policy: 'model_assisted',
      dependencies: [dep],
      revisions_by_id: revisionsById,
    }),
    'disputed',
  );

  const rejectedMap = new Map([
    [directContradict.evidence_link_revision_id, [makeReview(directContradict.evidence_link_revision_id, 'rejected', 'model')]],
  ]);
  assert.equal(
    computeEpistemicStatus(inference, [directContradict], anchorsById, rejectedMap, {
      policy: 'model_assisted',
      dependencies: [dep],
      revisions_by_id: revisionsById,
    }),
    'derived',
  );
});
