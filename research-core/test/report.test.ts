// 报告树与引用清单的契约测试（v0.2 §6.1 / §6.2 / §6.5，docs/contracts/report-nodes.md）：
// 引用未登记结论 → finding；fact 缺 evidence link → finding；gap 无 reason → finding；
// 表格事实单元未绑定 → finding；manifest 编号确定性与合并；tree_hash / citation_manifest_hash 确定性。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ResearchCoreError, VALIDATION_BLOCKED } from '../src/errors.ts';
import { sha256Hex } from '../src/hash.ts';
import { stableHash } from '../src/canonical.ts';
import type {
  ClaimDependency,
  ClaimRevision,
  EvidenceAnchor,
  EvidenceLinkRevision,
  ReportNode,
  ReportTree,
  ResearchSnapshot,
  ValidationFinding,
} from '../src/types.ts';
import {
  buildCitationManifest,
  composeReportRevision,
  validateReportTree,
  validateReportTreeSchema,
  type ReportIndex,
} from '../src/report.ts';

const ISO = '2026-11-27T10:00:00Z';

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

function makeClaim(claimRevisionId: string, overrides: Partial<ClaimRevision> = {}): ClaimRevision {
  return {
    claim_id: claimRevisionId.replace('cr_', 'clm_'),
    claim_revision_id: claimRevisionId,
    project_id: 'prj_1',
    task_id: 'task_1',
    question_id: 'q_1',
    statement: `结论 ${claimRevisionId}`,
    kind: 'reported_fact',
    scope: { object: '组件甲', version: '2.1' },
    epistemic_status: 'supported',
    freshness_status: 'current_in_scope',
    authored_by: 'writer_v1',
    created_at: ISO,
    ...overrides,
  };
}

function makeAnchor(anchorId: string, sourceVersionId: string, overrides: Partial<EvidenceAnchor> = {}): EvidenceAnchor {
  const quote = '版本2.1支持本地嵌入模型。';
  return {
    schema_version: '1.0',
    anchor_id: anchorId,
    project_id: 'prj_1',
    source_version_id: sourceVersionId,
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

function makeLink(linkId: string, claimRevisionId: string, anchorIds: string[]): EvidenceLinkRevision {
  return {
    evidence_link_revision_id: linkId,
    project_id: 'prj_1',
    claim_revision_id: claimRevisionId,
    anchor_ids: [...anchorIds],
    relation: 'supports',
    authored_by: 'writer_v1',
    created_at: ISO,
  };
}

function makeDependency(parent: string, child: string, dependencyId: string): ClaimDependency {
  return {
    claim_dependency_id: dependencyId,
    project_id: 'prj_1',
    parent_claim_revision_id: parent,
    child_claim_revision_id: child,
    dependency_type: 'premise',
    rationale: '由前提推导',
    created_at: ISO,
  };
}

/** 索引：cr_1/elr_1(anc_1→sv_1)、cr_2/elr_2(anc_2→sv_1)、elr_3(anc_3→sv_2)、dep_1: cr_1→cr_inf。 */
function makeIndex(overrides: Partial<ReportIndex> = {}): ReportIndex {
  const anchors: EvidenceAnchor[] = [
    makeAnchor('anc_1', 'sv_1'),
    makeAnchor('anc_2', 'sv_1'),
    makeAnchor('anc_3', 'sv_2'),
  ];
  const claims: ClaimRevision[] = [
    makeClaim('cr_1'),
    makeClaim('cr_2'),
    makeClaim('cr_inf', { claim_id: 'clm_inf', kind: 'inference', epistemic_status: 'derived' }),
  ];
  const links: EvidenceLinkRevision[] = [
    makeLink('elr_1', 'cr_1', ['anc_1']),
    makeLink('elr_2', 'cr_2', ['anc_2']),
    makeLink('elr_3', 'cr_1', ['anc_3']),
  ];
  const dependencies: ClaimDependency[] = [makeDependency('cr_1', 'cr_inf', 'dep_1')];
  return {
    claims_by_id: new Map(claims.map((claim) => [claim.claim_revision_id, claim])),
    evidence_links_by_id: new Map(links.map((link) => [link.evidence_link_revision_id, link])),
    anchors_by_id: new Map(anchors.map((anchor) => [anchor.anchor_id, anchor])),
    claim_dependencies_by_id: new Map(dependencies.map((dep) => [dep.claim_dependency_id, dep])),
    ...overrides,
  };
}

function makeSealedSnapshot(overrides: Partial<ResearchSnapshot> = {}): ResearchSnapshot {
  return {
    snapshot_id: 'snap_1',
    project_id: 'prj_1',
    task_id: 'task_1',
    state: 'sealed',
    task_spec_revision: 'spec_7',
    question_ids: ['q_1'],
    source_version_ids: ['sv_1', 'sv_2'],
    parse_revision_ids: ['parse_1'],
    claim_revision_ids: ['cr_1', 'cr_2', 'cr_inf'],
    evidence_link_revision_ids: ['elr_1', 'elr_2', 'elr_3'],
    review_record_ids: ['rev_1'],
    claim_dependency_ids: ['dep_1'],
    validation_policy_id: 'policy_standard',
    policy_epoch: 'epoch_1',
    sealed_manifest_hash: 'a'.repeat(64),
    sealed_at: ISO,
    ...overrides,
  };
}

function makeTree(nodes: ReportNode[], overrides: Partial<ReportTree> = {}): ReportTree {
  return {
    schema_version: '1.0',
    snapshot_id: 'snap_1',
    nodes,
    ...overrides,
  };
}

/** 基准合法树：标题 + 事实（cr_1/elr_1）+ 推断（cr_inf/dep_1）+ 缺口。 */
function baseNodes(): ReportNode[] {
  return [
    { node_id: 'n0', type: 'heading', text: '本地处理能力' },
    { node_id: 'n1', type: 'fact', claim_revision_id: 'cr_1', evidence_link_revision_ids: ['elr_1'] },
    { node_id: 'n2', type: 'inference', claim_revision_id: 'cr_inf', dependency_ids: ['dep_1'] },
    { node_id: 'n3', type: 'gap', question_id: 'q_1', reason: '尚无覆盖重排与遥测的证据。' },
  ];
}

function catchError(fn: () => unknown, expectedReason: string): ResearchCoreError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ResearchCoreError, '应抛出 ResearchCoreError');
  assert.equal(caught.code, VALIDATION_BLOCKED);
  assert.equal(caught.details.reason, expectedReason);
  return caught;
}

function findCode(findings: ValidationFinding[], code: string): ValidationFinding {
  const finding = findings.find((f) => f.code === code);
  assert.ok(finding !== undefined, `应产生 ${code} finding`);
  return finding;
}

// ---------------------------------------------------------------------------
// 运行前提与合法树
// ---------------------------------------------------------------------------

test('D06：快照未 sealed → 拒绝校验（snapshot_not_sealed）；snapshot_id 不一致 → 拒绝', () => {
  const index = makeIndex();
  const tree = makeTree(baseNodes());
  catchError(
    () => validateReportTree(tree, makeSealedSnapshot({ state: 'draft' }), index),
    'snapshot_not_sealed',
  );
  catchError(
    () => validateReportTree(tree, makeSealedSnapshot({ snapshot_id: 'snap_other' }), index),
    'snapshot_id_mismatch',
  );
  catchError(
    () =>
      validateReportTree(
        { ...makeTree(baseNodes()), schema_version: '9.9' } as unknown as ReportTree,
        makeSealedSnapshot(),
        index,
      ),
    'unsupported_schema_version',
  );
});

test('基准树（fact/inference/gap/heading 全部合法）→ 无 finding', () => {
  const findings = validateReportTree(makeTree(baseNodes()), makeSealedSnapshot(), makeIndex());
  assert.deepEqual(findings, []);
});

// ---------------------------------------------------------------------------
// 逐节点检查（§6.1 / §6.3 V0-V1）
// ---------------------------------------------------------------------------

test('引用未登记结论 → INVALID_NODE_REF（V0/blocks_delivery/revise_claim）', () => {
  const nodes: ReportNode[] = [
    { node_id: 'n1', type: 'fact', claim_revision_id: 'cr_missing', evidence_link_revision_ids: ['elr_1'] },
  ];
  const findings = validateReportTree(makeTree(nodes), makeSealedSnapshot(), makeIndex());
  const finding = findCode(findings, 'INVALID_NODE_REF');
  assert.equal(finding.severity, 'blocks_delivery');
  assert.equal(finding.layer, 'V0');
  assert.equal(finding.repair_action, 'revise_claim');
  assert.equal(finding.target_revision_id, 'cr_missing');
  // recommendation 引用未登记结论同样拒绝。
  const recFindings = validateReportTree(
    makeTree([{ node_id: 'n2', type: 'recommendation', claim_revision_id: 'cr_missing' }]),
    makeSealedSnapshot(),
    makeIndex(),
  );
  assert.equal(recFindings.find((f) => f.code === 'INVALID_NODE_REF')?.repair_action, 'revise_claim');
});

test('fact 缺 evidence link / 引用不存在的 link / link 属于别的 claim → MISSING_CLAIM_LINK（V1/add_evidence）', () => {
  const emptyLinks = validateReportTree(
    makeTree([{ node_id: 'n1', type: 'fact', claim_revision_id: 'cr_1', evidence_link_revision_ids: [] }]),
    makeSealedSnapshot(),
    makeIndex(),
  );
  const missing = findCode(emptyLinks, 'MISSING_CLAIM_LINK');
  assert.equal(missing.layer, 'V1');
  assert.equal(missing.severity, 'blocks_delivery');
  assert.equal(missing.repair_action, 'add_evidence');

  const unknownLink = validateReportTree(
    makeTree([{ node_id: 'n1', type: 'fact', claim_revision_id: 'cr_1', evidence_link_revision_ids: ['elr_missing'] }]),
    makeSealedSnapshot(),
    makeIndex(),
  );
  findCode(unknownLink, 'MISSING_CLAIM_LINK');

  const wrongClaim = validateReportTree(
    makeTree([{ node_id: 'n1', type: 'fact', claim_revision_id: 'cr_1', evidence_link_revision_ids: ['elr_2'] }]),
    makeSealedSnapshot(),
    makeIndex(),
  );
  const wrong = findCode(wrongClaim, 'MISSING_CLAIM_LINK');
  assert.equal(wrong.target_revision_id, 'elr_2');
});

test('inference：依赖 id 不存在 / 依赖不指向该结论 / 无依赖 → DANGLING_DEPENDENCY', () => {
  const unknownDep = validateReportTree(
    makeTree([{ node_id: 'n2', type: 'inference', claim_revision_id: 'cr_inf', dependency_ids: ['dep_missing'] }]),
    makeSealedSnapshot(),
    makeIndex(),
  );
  const dangling = findCode(unknownDep, 'DANGLING_DEPENDENCY');
  assert.equal(dangling.layer, 'V0');
  assert.equal(dangling.repair_action, 'rerender');

  // dep_2 的 child 是 cr_2，不是 cr_inf → 依赖不属于该推断。
  const dependenciesById = new Map<string, ClaimDependency>([
    ['dep_1', makeDependency('cr_1', 'cr_inf', 'dep_1')],
    ['dep_2', makeDependency('cr_1', 'cr_2', 'dep_2')],
  ]);
  const index: ReportIndex = { ...makeIndex(), claim_dependencies_by_id: dependenciesById };
  const wrongChild = validateReportTree(
    makeTree([{ node_id: 'n2', type: 'inference', claim_revision_id: 'cr_inf', dependency_ids: ['dep_2'] }]),
    makeSealedSnapshot(),
    index,
  );
  const mismatch = findCode(wrongChild, 'DANGLING_DEPENDENCY');
  assert.equal(mismatch.repair_action, 'revise_claim');

  const noDeps = validateReportTree(
    makeTree([{ node_id: 'n2', type: 'inference', claim_revision_id: 'cr_inf', dependency_ids: [] }]),
    makeSealedSnapshot(),
    makeIndex(),
  );
  findCode(noDeps, 'DANGLING_DEPENDENCY');
});

test('gap：question_id 不在快照问题清单 / reason 为空 → GAP_INVALID', () => {
  const unknownQuestion = validateReportTree(
    makeTree([{ node_id: 'n3', type: 'gap', question_id: 'q_missing', reason: '缺少证据' }]),
    makeSealedSnapshot(),
    makeIndex(),
  );
  const refFinding = findCode(unknownQuestion, 'GAP_INVALID');
  assert.equal(refFinding.layer, 'V0');
  assert.equal(refFinding.target_revision_id, 'q_missing');

  const emptyReason = validateReportTree(
    makeTree([{ node_id: 'n3', type: 'gap', question_id: 'q_1', reason: '   ' }]),
    makeSealedSnapshot(),
    makeIndex(),
  );
  const reasonFinding = findCode(emptyReason, 'GAP_INVALID');
  assert.equal(reasonFinding.layer, 'V3');
  assert.equal(reasonFinding.repair_action, 'mark_gap');
});

test('conflict：不足两个不同结论 → CONFLICT_INVALID；证据归属错误 → MISSING_CLAIM_LINK', () => {
  const single = validateReportTree(
    makeTree([
      { node_id: 'n4', type: 'conflict', claim_revision_ids: ['cr_1'], evidence_link_revision_ids: ['elr_1'] },
    ]),
    makeSealedSnapshot(),
    makeIndex(),
  );
  const conflict = findCode(single, 'CONFLICT_INVALID');
  assert.equal(conflict.layer, 'V2');
  assert.equal(conflict.repair_action, 'show_conflict');

  // elr_2 属于 cr_2，但节点只列了 cr_1/cr_inf → 证据不属于所列结论。
  const wrongEvidence = validateReportTree(
    makeTree([
      { node_id: 'n4', type: 'conflict', claim_revision_ids: ['cr_1', 'cr_inf'], evidence_link_revision_ids: ['elr_2'] },
    ]),
    makeSealedSnapshot(),
    makeIndex(),
  );
  findCode(wrongEvidence, 'MISSING_CLAIM_LINK');
});

test('table：列 key 重复 / 事实单元未绑定结论 → finding；绑定合法单元通过', () => {
  const duplicateColumns = validateReportTree(
    makeTree([
      {
        node_id: 'n5',
        type: 'table',
        columns: [
          { key: 'metric', label: '指标' },
          { key: 'metric', label: '指标重复' },
        ],
        rows: [[{ key: 'metric', value: '本地嵌入支持' }]],
      },
    ]),
    makeSealedSnapshot(),
    makeIndex(),
  );
  assert.equal(duplicateColumns.find((f) => f.code === 'TABLE_COLUMN_INVALID')?.repair_action, 'rerender');

  // 单元声明了证据引用却没绑定结论修订 → TABLE_CELL_UNBOUND（V1/add_evidence）。
  const unbound = validateReportTree(
    makeTree([
      {
        node_id: 'n5',
        type: 'table',
        columns: [{ key: 'metric', label: '指标' }],
        rows: [[{ key: 'metric', value: 'x', evidence_link_revision_ids: ['elr_1'] }]],
      },
    ]),
    makeSealedSnapshot(),
    makeIndex(),
  );
  const unboundFinding = findCode(unbound, 'TABLE_CELL_UNBOUND');
  assert.equal(unboundFinding.layer, 'V1');
  assert.equal(unboundFinding.repair_action, 'add_evidence');

  // 绑定了未登记结论。
  const unknownClaim = validateReportTree(
    makeTree([
      {
        node_id: 'n5',
        type: 'table',
        columns: [{ key: 'metric', label: '指标' }],
        rows: [[{ key: 'metric', value: 'x', claim_revision_id: 'cr_missing' }]],
      },
    ]),
    makeSealedSnapshot(),
    makeIndex(),
  );
  findCode(unknownClaim, 'INVALID_NODE_REF');

  // 合法绑定（claim + 该 claim 的 link）→ 无 finding。
  const bound = validateReportTree(
    makeTree([
      {
        node_id: 'n5',
        type: 'table',
        columns: [{ key: 'metric', label: '指标' }],
        rows: [[{ key: 'metric', value: 'x', claim_revision_id: 'cr_1', evidence_link_revision_ids: ['elr_1'] }]],
      },
    ]),
    makeSealedSnapshot(),
    makeIndex(),
  );
  assert.deepEqual(bound, []);
});

test('heading/connective 携带事实承载字段 → INVALID_NODE_SHAPE（正文语义扫描属 V2，结构检查不保证发现一切遗漏）', () => {
  const findings = validateReportTree(
    makeTree([
      {
        node_id: 'n0',
        type: 'heading',
        text: '标题夹带事实',
        claim_revision_id: 'cr_1',
      } as unknown as ReportNode,
      { node_id: 'n6', type: 'connective', text: '接下来', question_id: 'q_1' } as unknown as ReportNode,
    ]),
    makeSealedSnapshot(),
    makeIndex(),
  );
  assert.equal(findings.filter((f) => f.code === 'INVALID_NODE_SHAPE').length, 2);
});

test('node_id 重复 → DUPLICATE_NODE_ID', () => {
  const nodes: ReportNode[] = [
    { node_id: 'n1', type: 'fact', claim_revision_id: 'cr_1', evidence_link_revision_ids: ['elr_1'] },
    { node_id: 'n1', type: 'recommendation', claim_revision_id: 'cr_2' },
  ];
  const findings = validateReportTree(makeTree(nodes), makeSealedSnapshot(), makeIndex());
  const finding = findCode(findings, 'DUPLICATE_NODE_ID');
  assert.equal(finding.layer, 'V0');
  assert.equal(finding.repair_action, 'rerender');
});

// ---------------------------------------------------------------------------
// CitationManifest（§6.2）
// ---------------------------------------------------------------------------

test('manifest：按节点顺序确定性编号；同 claim 多节点合并 entry（合并 links/anchors/资料版本）', () => {
  // n1 与 n2 都引用 cr_1（分别用 elr_1→anc_1→sv_1 与 elr_3→anc_3→sv_2），n3 引用 cr_2。
  const nodes: ReportNode[] = [
    { node_id: 'n1', type: 'fact', claim_revision_id: 'cr_1', evidence_link_revision_ids: ['elr_1'] },
    { node_id: 'n2', type: 'fact', claim_revision_id: 'cr_1', evidence_link_revision_ids: ['elr_3'] },
    { node_id: 'n3', type: 'fact', claim_revision_id: 'cr_2', evidence_link_revision_ids: ['elr_2'] },
  ];
  const manifest = buildCitationManifest(makeTree(nodes), 'rr_1', makeIndex());
  assert.equal(manifest.schema_version, '1.0');
  assert.equal(manifest.report_revision_id, 'rr_1');
  assert.equal(manifest.entries.length, 2); // cr_1 合并为一个 entry
  const first = manifest.entries[0];
  assert.equal(first.number, 1);
  assert.equal(first.claim_revision_id, 'cr_1');
  assert.deepEqual(first.evidence_link_revision_ids, ['elr_1', 'elr_3']);
  assert.deepEqual(first.anchor_ids, ['anc_1', 'anc_3']);
  assert.deepEqual(first.source_version_ids, ['sv_1', 'sv_2']); // 来自锚点
  const second = manifest.entries[1];
  assert.equal(second.number, 2);
  assert.equal(second.claim_revision_id, 'cr_2');
  assert.deepEqual(second.source_version_ids, ['sv_1']);
  // 重复运行结果一致（确定性编号）。
  const again = buildCitationManifest(makeTree(nodes), 'rr_1', makeIndex());
  assert.deepEqual(again, manifest);
});

test('manifest：inference/recommendation/conflict 节点纳入编号；冲突证据按所属结论归档', () => {
  const nodes: ReportNode[] = [
    { node_id: 'n1', type: 'inference', claim_revision_id: 'cr_inf', dependency_ids: ['dep_1'] },
    { node_id: 'n2', type: 'conflict', claim_revision_ids: ['cr_1', 'cr_2'], evidence_link_revision_ids: ['elr_2'] },
  ];
  const manifest = buildCitationManifest(makeTree(nodes), 'rr_2', makeIndex());
  assert.equal(manifest.entries.length, 3);
  assert.equal(manifest.entries[0].claim_revision_id, 'cr_inf');
  assert.deepEqual(manifest.entries[0].evidence_link_revision_ids, []);
  assert.equal(manifest.entries[1].claim_revision_id, 'cr_1');
  assert.equal(manifest.entries[2].claim_revision_id, 'cr_2');
  // elr_2 属于 cr_2 → 归入 cr_2 的 entry。
  assert.deepEqual(manifest.entries[2].evidence_link_revision_ids, ['elr_2']);
  assert.deepEqual(manifest.entries[2].anchor_ids, ['anc_2']);
});

test('manifest：引用不在索引中的 claim/link → 拒绝（先经 validateReportTree 的调用方契约）', () => {
  catchError(
    () =>
      buildCitationManifest(
        makeTree([{ node_id: 'n1', type: 'recommendation', claim_revision_id: 'cr_missing' }]),
        'rr_3',
        makeIndex(),
      ),
    'claim_not_in_index',
  );
  catchError(
    () =>
      buildCitationManifest(
        makeTree([{ node_id: 'n1', type: 'fact', claim_revision_id: 'cr_1', evidence_link_revision_ids: ['elr_missing'] }]),
        'rr_3',
        makeIndex(),
      ),
    'link_not_in_index',
  );
});

// ---------------------------------------------------------------------------
// composeReportRevision（§6.2）
// ---------------------------------------------------------------------------

test('composeReportRevision：tree_hash / citation_manifest_hash 确定性（键插入顺序无关）；delivery_status=draft', () => {
  const index = makeIndex();
  const manifest = buildCitationManifest(makeTree(baseNodes()), 'rr_10', index);
  const meta = {
    report_revision_id: 'rr_10',
    project_id: 'prj_1',
    validation_policy_id: 'policy_standard',
    review_level: 'model_assisted' as const,
  };
  const revisionA = composeReportRevision(makeTree(baseNodes()), manifest, meta);
  assert.equal(revisionA.delivery_status, 'draft');
  assert.equal(revisionA.snapshot_id, 'snap_1');
  assert.equal(revisionA.tree_hash, stableHashOf(baseNodes()));
  assert.equal(revisionA.citation_manifest_hash, stableHashOfManifest(manifest));

  // 键插入顺序不同但内容相同的树 → 相同 tree_hash。
  const reorderedNodes: ReportNode[] = [
    { text: '本地处理能力', node_id: 'n0', type: 'heading' } as ReportNode,
    { evidence_link_revision_ids: ['elr_1'], claim_revision_id: 'cr_1', type: 'fact', node_id: 'n1' } as ReportNode,
    { dependency_ids: ['dep_1'], claim_revision_id: 'cr_inf', type: 'inference', node_id: 'n2' } as ReportNode,
    { reason: '尚无覆盖重排与遥测的证据。', question_id: 'q_1', type: 'gap', node_id: 'n3' } as ReportNode,
  ];
  const revisionB = composeReportRevision(makeTree(reorderedNodes), manifest, meta);
  assert.equal(revisionB.tree_hash, revisionA.tree_hash);
});

test('composeReportRevision：manifest 归属不一致 / 元数据缺失 → 拒绝', () => {
  const index = makeIndex();
  const manifest = buildCitationManifest(makeTree(baseNodes()), 'rr_10', index);
  const meta = {
    report_revision_id: 'rr_other',
    project_id: 'prj_1',
    validation_policy_id: 'policy_standard',
    review_level: 'model_assisted' as const,
  };
  catchError(() => composeReportRevision(makeTree(baseNodes()), manifest, meta), 'manifest_report_revision_mismatch');
  catchError(
    () =>
      composeReportRevision(makeTree(baseNodes()), manifest, {
        ...meta,
        report_revision_id: 'rr_10',
        review_level: 'bogus' as never,
      }),
    'invalid_review_level',
  );
  catchError(
    () =>
      composeReportRevision(makeTree(baseNodes()), manifest, {
        ...meta,
        report_revision_id: 'rr_10',
        validation_policy_id: '',
      }),
    'validation_policy_required',
  );
});

// ---------------------------------------------------------------------------
// N05：validateReportTreeSchema、N02 §9.4 ConflictNode 双形态与 display_positions
// ---------------------------------------------------------------------------

test('N05：validateReportTreeSchema 严格执行 additionalProperties=false、非空 nodes 与唯一数组', () => {
  const valid = validateReportTreeSchema({
    schema_version: '1.0',
    snapshot_id: 'snap_1',
    nodes: [
      { node_id: 'h1', type: 'heading', text: '标题' },
      { node_id: 'c1', type: 'conflict', claim_revision_ids: ['cr_disp'], evidence_link_revision_ids: ['elr_s', 'elr_c'] },
    ],
  });
  assert.equal(valid.nodes.length, 2);

  // 拒绝未声明顶层字段
  catchError(
    () =>
      validateReportTreeSchema({
        schema_version: '1.0',
        snapshot_id: 'snap_1',
        nodes: [{ node_id: 'h1', type: 'heading', text: '标题' }],
        extra: 1,
      }),
    'schema_validation_failed',
  );
  // 拒绝节点内未声明字段
  catchError(
    () =>
      validateReportTreeSchema({
        schema_version: '1.0',
        snapshot_id: 'snap_1',
        nodes: [{ node_id: 'h1', type: 'heading', text: '标题', claim_revision_id: 'cr_1' }],
      }),
    'schema_validation_failed',
  );
  // 拒绝空 nodes 数组
  catchError(
    () => validateReportTreeSchema({ schema_version: '1.0', snapshot_id: 'snap_1', nodes: [] }),
    'schema_validation_failed',
  );
  // 拒绝重复的 evidence_link_revision_ids
  catchError(
    () =>
      validateReportTreeSchema({
        schema_version: '1.0',
        snapshot_id: 'snap_1',
        nodes: [
          {
            node_id: 'f1',
            type: 'fact',
            claim_revision_id: 'cr_1',
            evidence_link_revision_ids: ['elr_1', 'elr_1'],
          },
        ],
      }),
    'schema_validation_failed',
  );
  // 拒绝未知 schema_version
  catchError(
    () =>
      validateReportTreeSchema({
        schema_version: '2.0',
        snapshot_id: 'snap_1',
        nodes: [{ node_id: 'h1', type: 'heading', text: '标题' }],
      }),
    'unsupported_schema_version',
  );
});

test('N05 / N02 §9.4：ConflictNode 双形态——单 disputed 结论带 supports + contradicts 合法；缺任一方或非 disputed 拒绝', () => {
  const disputedClaim = makeClaim('cr_disp', { epistemic_status: 'disputed' });
  const supportedClaim = makeClaim('cr_sup', { epistemic_status: 'supported' });
  const supLink: EvidenceLinkRevision = {
    ...makeLink('elr_sup', 'cr_disp', ['anc_1']),
    relation: 'supports',
  };
  const conLink: EvidenceLinkRevision = {
    ...makeLink('elr_con', 'cr_disp', ['anc_3']),
    relation: 'contradicts',
  };
  const supLinkOnSupported: EvidenceLinkRevision = {
    ...makeLink('elr_sup_ok', 'cr_sup', ['anc_1']),
    relation: 'supports',
  };
  const conLinkOnSupported: EvidenceLinkRevision = {
    ...makeLink('elr_con_ok', 'cr_sup', ['anc_3']),
    relation: 'contradicts',
  };

  const base = makeIndex();
  const index: ReportIndex = {
    ...base,
    claims_by_id: new Map([
      ...base.claims_by_id,
      ['cr_disp', disputedClaim],
      ['cr_sup', supportedClaim],
    ]),
    evidence_links_by_id: new Map([
      ...base.evidence_links_by_id,
      ['elr_sup', supLink],
      ['elr_con', conLink],
      ['elr_sup_ok', supLinkOnSupported],
      ['elr_con_ok', conLinkOnSupported],
    ]),
  };
  const snap = makeSealedSnapshot({
    claim_revision_ids: ['cr_1', 'cr_2', 'cr_inf', 'cr_disp', 'cr_sup'],
    evidence_link_revision_ids: ['elr_1', 'elr_2', 'elr_3', 'elr_sup', 'elr_con', 'elr_sup_ok', 'elr_con_ok'],
  });

  // 形态 2 合法：1 条 disputed 结论 + 至少 1 supports + 至少 1 contradicts。
  const okFindings = validateReportTree(
    makeTree([
      {
        node_id: 'n_conf_ok',
        type: 'conflict',
        claim_revision_ids: ['cr_disp'],
        evidence_link_revision_ids: ['elr_sup', 'elr_con'],
      },
    ]),
    snap,
    index,
  );
  assert.deepEqual(okFindings, []);

  // 形态 2 非法（缺少 contradicts）：CONFLICT_INVALID。
  const missingContradicts = validateReportTree(
    makeTree([
      {
        node_id: 'n_conf_no_con',
        type: 'conflict',
        claim_revision_ids: ['cr_disp'],
        evidence_link_revision_ids: ['elr_sup'],
      },
    ]),
    snap,
    index,
  );
  const f1 = findCode(missingContradicts, 'CONFLICT_INVALID');
  assert.equal(f1.layer, 'V2');
  assert.equal(f1.repair_action, 'show_conflict');

  // 形态 2 非法（结论非 disputed，即使同时有 supports + contradicts）：CONFLICT_INVALID。
  const notDisputed = validateReportTree(
    makeTree([
      {
        node_id: 'n_conf_not_disp',
        type: 'conflict',
        claim_revision_ids: ['cr_sup'],
        evidence_link_revision_ids: ['elr_sup_ok', 'elr_con_ok'],
      },
    ]),
    snap,
    index,
  );
  findCode(notDisputed, 'CONFLICT_INVALID');
});

test('N05：table 单元引用未声明列 key → TABLE_COLUMN_INVALID；CitationManifest 确定性记录 display_positions', () => {
  const badCellCol = validateReportTree(
    makeTree([
      {
        node_id: 't_bad',
        type: 'table',
        columns: [{ key: 'metric', label: '指标' }],
        rows: [[{ key: 'undeclared_col', value: 'x' }]],
      },
    ]),
    makeSealedSnapshot(),
    makeIndex(),
  );
  const colFinding = findCode(badCellCol, 'TABLE_COLUMN_INVALID');
  assert.equal(colFinding.layer, 'V0');
  assert.equal(colFinding.repair_action, 'rerender');

  const manifest = buildCitationManifest(
    makeTree([
      { node_id: 'f1', type: 'fact', claim_revision_id: 'cr_1', evidence_link_revision_ids: ['elr_1'] },
      {
        node_id: 't1',
        type: 'table',
        columns: [{ key: 'metric', label: '指标' }],
        rows: [[{ key: 'metric', value: '本地', claim_revision_id: 'cr_1', evidence_link_revision_ids: ['elr_3'] }]],
      },
    ]),
    'rr_pos',
    makeIndex(),
  );
  assert.equal(manifest.entries.length, 1);
  assert.deepEqual(manifest.entries[0].display_positions, [
    { node_id: 'f1', anchor_label: '[1]' },
    { node_id: 't1', anchor_label: '[1] (row 0, col metric)' },
  ]);
});

// ---------------------------------------------------------------------------
// 内部小助手：与实现相同的 canonical+stableHash 计算，用于交叉核对
// ---------------------------------------------------------------------------

function stableHashOf(nodes: ReportNode[]): string {
  return stableHash({ schema_version: '1.0', snapshot_id: 'snap_1', nodes });
}

function stableHashOfManifest(manifest: { schema_version: string; report_revision_id: string; entries: unknown[] }): string {
  return stableHash(manifest);
}
