// N05 报告内容对象持久化、N02 §9.4 ConflictNode 对齐、受约束 Markdown 渲染与重启恢复验收测试
// 覆盖：E02（三维比较 + 条件建议 + 显式缺口 + 精确引文追溯）、E08（哈希身份变更与 artifact 写一次不变量）、
// E11（Markdown/HTML 安全转义、假 [N] 防注入、磁盘字节损坏与文件丢失拦截）、E09/D09（撤权与删除阻断）。

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import {
  ACCESS_REVOKED,
  addCorpusSourceVersion,
  CITATION_SECTION_HEADING,
  composeReportService,
  createCorpus,
  createEvidenceAnchorService,
  createProject,
  createResearchTask,
  detectRawHtmlInMarkdown,
  escapeMarkdownInline,
  escapeMarkdownText,
  extractUnescapedCitationNumbers,
  IDEMPOTENCY_CONFLICT,
  ingestSource,
  initializeSchema,
  inspectReportRevisionService,
  MARKDOWN_RENDERER_BUILD,
  migrateToLatest,
  openDatabase,
  proposeClaimService,
  proposeEvidenceLinkService,
  registerReviewRecordService,
  registerValidationPolicy,
  renderReportArtifactService,
  renderReportTreeToMarkdown,
  ResearchCoreError,
  reviseResearchTask,
  revokeSnapshotService,
  sealSnapshotService,
  sha256Hex,
  STALE_VALIDATION,
  VALIDATION_BLOCKED,
  verifyRenderedMarkdownArtifact,
  type ReportIndex,
  type ReportTree,
  type RequestContext,
} from '../src/index.ts';

function withTempEnv(
  fn: (env: { dir: string; dbPath: string; objectsRoot: string; db: DatabaseSync }) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'pra-n05-test-'));
  const dbPath = join(dir, 'research.db');
  const objectsRoot = join(dir, 'objects');
  const db = openDatabase(dbPath);
  return Promise.resolve()
    .then(async () => {
      await initializeSchema(db);
      await migrateToLatest(db, { backupPath: join(dir, 'v1.bak.db') });
      await fn({ dir, dbPath, objectsRoot, db });
    })
    .finally(() => {
      try {
        db.close();
      } catch {
        // 测试中可能已手动关闭连接以验证重启读回
      }
      rmSync(dir, { recursive: true, force: true });
    });
}

function makeCtx(
  projectId: string,
  opts: {
    principal_id?: string;
    principal_kind?: 'human' | 'model' | 'service';
    policy_epoch?: string;
    grants?: RequestContext['grants'];
    request_id?: string;
  } = {},
): RequestContext {
  return {
    principal_id: opts.principal_id ?? 'user_1',
    principal_kind: opts.principal_kind ?? 'human',
    project_id: projectId,
    grants: opts.grants ?? [
      {
        scope_type: 'project',
        scope_id: projectId,
        actions: ['read', 'write', 'ingest', 'deliver', 'admin'],
      },
    ],
    policy_epoch: opts.policy_epoch ?? 'epoch-0',
    request_id: opts.request_id ?? 'req_n05',
  };
}

async function rejectsCode(
  promise: Promise<unknown>,
  code: string,
  reason?: string,
): Promise<ResearchCoreError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(
    caught instanceof ResearchCoreError,
    `期望 ResearchCoreError(${code})，实际：${String(caught)}`,
  );
  assert.equal(caught.code, code);
  if (reason !== undefined) {
    assert.equal(caught.details.reason, reason);
  }
  return caught;
}

function throwsCode(fn: () => unknown, code: string, reason?: string): ResearchCoreError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(
    caught instanceof ResearchCoreError,
    `期望 ResearchCoreError(${code})，实际：${String(caught)}`,
  );
  assert.equal(caught.code, code);
  if (reason !== undefined) {
    assert.equal(caught.details.reason, reason);
  }
  return caught;
}

const DEFAULT_BUDGET = {
  max_model_calls: 20,
  max_input_tokens: 50000,
  max_output_tokens: 10000,
  max_source_count: 10,
  max_source_bytes: 5_000_000,
  deadline_at: '2026-12-31T23:59:59.000Z',
};

/**
 * 构建虚构项目自建样例环境（非真实产品）：
 *   - 两个虚构方案「虚构引擎 Alpha」与「虚构引擎 Beta」，三维比较：
 *     q_arch（架构与部署）、q_conflict（缓存一致性争议）、q_perf（高并发性能——缺口）、q_offline（完整离线——缺口）；
 *   - 3 份虚构资料（含独立来源链，支撑单结论 disputed 冲突的 supports 与 contradicts 证据）；
 *   - 完整建好锚点、结论、推断依赖、复核记录并封存 sealed 快照。
 */
async function setupComparisonFixture(db: DatabaseSync, objectsRoot: string) {
  const project = createProject(db);
  const ctx = makeCtx(project.project_id);
  const corpus = await createCorpus(db, { project_id: project.project_id, name: '虚构技术比较样例集' });

  const policy = await registerValidationPolicy(db, objectsRoot, ctx, {
    validation_policy_id: 'pol_n05_std',
    policy: 'standard',
    allow_partial_delivery: true,
    key_question_ids: ['q_arch', 'q_conflict', 'q_perf'],
    key_claim_revision_ids: [],
    validator_build: 'validator@1',
  });

  // 虚构资料 1：虚构引擎 Alpha 说明（支持事实 + 支持缓存热切）
  const alphaText = '虚构引擎 Alpha v1.0 采用单文件本地索引，无需外部数据库服务。';
  const alphaCacheText = '测试日志记录：虚构引擎 Alpha v1.0 在单机模式下支持零停机热切索引。';
  const src1 = await ingestSource(db, objectsRoot, {
    project_id: project.project_id,
    canonical_uri: 'https://fictional.example.invalid/alpha-v1-spec',
    version_label: '1.0',
    bytes: new TextEncoder().encode(`${alphaText}\n\n${alphaCacheText}`),
    media_type: 'text/plain',
    parser_build: 'parser@1',
    normalizer_version: 'norm@1',
    config_hash: sha256Hex('cfg-1'),
    quality: 0.95,
    blocks: [
      {
        ordinal: 0,
        block_type: 'paragraph',
        text: alphaText,
        locator: { kind: 'text_block', block_ordinal: 0, display_line_start: 1 },
      },
      {
        ordinal: 1,
        block_type: 'paragraph',
        text: alphaCacheText,
        locator: { kind: 'text_block', block_ordinal: 1, display_line_start: 3 },
      },
    ],
  });

  // 虚构资料 2：独立来源 Beta 说明（支持 Beta 事实）
  const betaText = '虚构引擎 Beta v2.0 依赖独立检索守护进程并内置增量同步协议。';
  const src2 = await ingestSource(db, objectsRoot, {
    project_id: project.project_id,
    canonical_uri: 'https://fictional.example.invalid/beta-v2-spec',
    version_label: '2.0',
    bytes: new TextEncoder().encode(betaText),
    media_type: 'text/plain',
    parser_build: 'parser@1',
    normalizer_version: 'norm@1',
    config_hash: sha256Hex('cfg-1'),
    quality: 0.92,
    blocks: [
      {
        ordinal: 0,
        block_type: 'paragraph',
        text: betaText,
        locator: { kind: 'pdf_page', page_index: 3, display_page_label: '4' },
      },
    ],
  });

  // 虚构资料 3：独立复现记录（反驳 Alpha 热切能力，形成单结论 disputed 冲突）
  const conflictCounterText = '独立复现报告指出：虚构引擎 Alpha v1.0 在写入峰值期间切换索引会触发 3 秒只读锁。';
  const src3 = await ingestSource(db, objectsRoot, {
    project_id: project.project_id,
    canonical_uri: 'https://fictional-lab.example.invalid/alpha-v1-audit',
    version_label: '1.0',
    bytes: new TextEncoder().encode(conflictCounterText),
    media_type: 'text/plain',
    parser_build: 'parser@1',
    normalizer_version: 'norm@1',
    config_hash: sha256Hex('cfg-1'),
    quality: 0.94,
    blocks: [
      {
        ordinal: 0,
        block_type: 'paragraph',
        text: conflictCounterText,
        locator: { kind: 'text_block', block_ordinal: 0 },
      },
    ],
  });

  await addCorpusSourceVersion(db, ctx, {
    corpus_id: corpus.corpus_id,
    source_version_id: src1.source_version_id,
  });
  await addCorpusSourceVersion(db, ctx, {
    corpus_id: corpus.corpus_id,
    source_version_id: src2.source_version_id,
  });
  await addCorpusSourceVersion(db, ctx, {
    corpus_id: corpus.corpus_id,
    source_version_id: src3.source_version_id,
  });

  const taskRes = await createResearchTask(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-n05-task' },
    {
      goal: '虚构引擎 Alpha 与 Beta 本地研究工作流三维比较',
      questions: [
        { question_id: 'q_arch', text: '两者部署架构与外部依赖有何差异？', is_key: true },
        { question_id: 'q_conflict', text: 'Alpha 是否在写入负载下支持零停机热切？', is_key: true },
        { question_id: 'q_perf', text: '百万文档吞吐量与尾延迟表现如何？', is_key: true },
        { question_id: 'q_offline', text: '完整离线运行与同步边界是什么？', is_key: false },
      ],
      corpus_ids: [corpus.corpus_id],
      as_of: '2026-12-01T00:00:00Z',
      validation_policy_id: policy.validation_policy_id,
      report_template_id: 'tpl_comparison_v1',
      budget: DEFAULT_BUDGET,
    },
  );
  const taskId = taskRes.data.task_id;

  // 锚点
  const aAlpha = await createEvidenceAnchorService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-a-alpha' },
    {
      task_id: taskId,
      block_id: src1.block_ids[0],
      span: { start: 0, end: [...alphaText].length },
      quote: alphaText,
    },
  );
  const aAlphaHot = await createEvidenceAnchorService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-a-hot' },
    {
      task_id: taskId,
      block_id: src1.block_ids[1],
      span: { start: 0, end: [...alphaCacheText].length },
      quote: alphaCacheText,
    },
  );
  const aBeta = await createEvidenceAnchorService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-a-beta' },
    {
      task_id: taskId,
      block_id: src2.block_ids[0],
      span: { start: 0, end: [...betaText].length },
      quote: betaText,
    },
  );
  const aCounter = await createEvidenceAnchorService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-a-counter' },
    {
      task_id: taskId,
      block_id: src3.block_ids[0],
      span: { start: 0, end: [...conflictCounterText].length },
      quote: conflictCounterText,
    },
  );

  // 结论：2 条事实 + 1 条推断 + 1 条有条件建议 + 1 条单结论 disputed 冲突
  const cAlpha = await proposeClaimService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-c-alpha' },
    {
      task_id: taskId,
      question_id: 'q_arch',
      kind: 'reported_fact',
      statement: '虚构引擎 Alpha v1.0 使用单文件本地索引，无需外部数据库服务。',
      scope: { object: '虚构引擎 Alpha', version: '1.0', sample_or_environment: '单机本地' },
    },
  );
  const cBeta = await proposeClaimService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-c-beta' },
    {
      task_id: taskId,
      question_id: 'q_arch',
      kind: 'reported_fact',
      statement: '虚构引擎 Beta v2.0 需要运行独立检索守护进程并支持增量同步协议。',
      scope: { object: '虚构引擎 Beta', version: '2.0' },
    },
  );
  const cInf = await proposeClaimService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-c-inf' },
    {
      task_id: taskId,
      question_id: 'q_arch',
      kind: 'inference',
      statement: '在个人单机轻量部署场景中，Alpha 的运维组件数量少于 Beta。',
      scope: { sample_or_environment: '个人单机轻量部署' },
      dependencies: [
        {
          parent_claim_revision_id: cAlpha.data.claim_revision_id,
          dependency_type: 'premise',
          rationale: 'Alpha 无需外部数据库服务',
        },
        {
          parent_claim_revision_id: cBeta.data.claim_revision_id,
          dependency_type: 'premise',
          rationale: 'Beta 依赖独立检索守护进程',
        },
      ],
    },
  );
  const cRec = await proposeClaimService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-c-rec' },
    {
      task_id: taskId,
      question_id: 'q_arch',
      kind: 'recommendation',
      statement: '若优先减少个人单机运维依赖且无增量同步需求，可先评估虚构引擎 Alpha v1.0。',
      scope: { conditions: ['单机优先', '不依赖多端增量同步'] },
    },
  );
  const cDisputed = await proposeClaimService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-c-disputed' },
    {
      task_id: taskId,
      question_id: 'q_conflict',
      kind: 'empirical_result',
      statement: '虚构引擎 Alpha v1.0 在写入期间可实现零停机热切索引。',
      scope: { object: '虚构引擎 Alpha', version: '1.0', sample_or_environment: '单机并发写入' },
    },
  );

  // 证据关系 + 复核记录
  const lAlpha = await proposeEvidenceLinkService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-l-alpha' },
    {
      claim_revision_id: cAlpha.data.claim_revision_id,
      anchor_ids: [aAlpha.data.anchor_id],
      relation: 'supports',
    },
  );
  const lBeta = await proposeEvidenceLinkService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-l-beta' },
    {
      claim_revision_id: cBeta.data.claim_revision_id,
      anchor_ids: [aBeta.data.anchor_id],
      relation: 'supports',
    },
  );
  const lHotSup = await proposeEvidenceLinkService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-l-hot-sup' },
    {
      claim_revision_id: cDisputed.data.claim_revision_id,
      anchor_ids: [aAlphaHot.data.anchor_id],
      relation: 'supports',
    },
  );
  const lHotCon = await proposeEvidenceLinkService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-l-hot-con' },
    {
      claim_revision_id: cDisputed.data.claim_revision_id,
      anchor_ids: [aCounter.data.anchor_id],
      relation: 'contradicts',
    },
  );

  const rAlpha = await registerReviewRecordService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-r-alpha' },
    {
      subject_type: 'evidence_link_revision',
      subject_revision_id: lAlpha.data.evidence_link_revision_id,
      method: 'model',
      judgement: 'passed_model',
      rationale: '原文明确陈述单文件本地索引与无外部数据库服务。',
      reviewer_build: 'v2-model@1',
    },
  );
  const rBeta = await registerReviewRecordService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-r-beta' },
    {
      subject_type: 'evidence_link_revision',
      subject_revision_id: lBeta.data.evidence_link_revision_id,
      method: 'model',
      judgement: 'passed_model',
      rationale: '原文明确陈述独立守护进程与增量同步协议。',
      reviewer_build: 'v2-model@1',
    },
  );
  const rHotSup = await registerReviewRecordService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-r-hot-sup' },
    {
      subject_type: 'evidence_link_revision',
      subject_revision_id: lHotSup.data.evidence_link_revision_id,
      method: 'model',
      judgement: 'passed_model',
      rationale: '测试日志支持单机热切陈述。',
      reviewer_build: 'v2-model@1',
    },
  );
  const rHotCon = await registerReviewRecordService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-r-hot-con' },
    {
      subject_type: 'evidence_link_revision',
      subject_revision_id: lHotCon.data.evidence_link_revision_id,
      method: 'model',
      judgement: 'passed_model',
      rationale: '独立复现报告反驳了写入峰值零停机热切。',
      reviewer_build: 'v2-model@1',
    },
  );
  assert.equal(rHotCon.data.recomputed_claim_status?.epistemic_status, 'disputed');

  // 封存 sealed 快照
  const snapRes = await sealSnapshotService(
    db,
    objectsRoot,
    ctx,
    {
      idempotency_key: 'idem-n05-seal',
      expected_revision: taskRes.data.control_revision,
      expected_spec_revision: taskRes.data.spec_revision,
    },
    {
      task_id: taskId,
      source_version_ids: [src1.source_version_id, src2.source_version_id, src3.source_version_id],
      parse_revision_ids: [src1.parse_revision_id, src2.parse_revision_id, src3.parse_revision_id],
      claim_revision_ids: [
        cAlpha.data.claim_revision_id,
        cBeta.data.claim_revision_id,
        cInf.data.claim_revision_id,
        cRec.data.claim_revision_id,
        cDisputed.data.claim_revision_id,
      ],
      evidence_link_revision_ids: [
        lAlpha.data.evidence_link_revision_id,
        lBeta.data.evidence_link_revision_id,
        lHotSup.data.evidence_link_revision_id,
        lHotCon.data.evidence_link_revision_id,
      ],
      review_record_ids: [
        rAlpha.data.review.review_id,
        rBeta.data.review.review_id,
        rHotSup.data.review.review_id,
        rHotCon.data.review.review_id,
      ],
      claim_dependency_ids: cInf.data.dependency_ids,
    },
  );

  const reportTree: ReportTree = {
    schema_version: '1.0',
    snapshot_id: snapRes.data.snapshot_id,
    nodes: [
      { node_id: 'h1', type: 'heading', text: '一、部署架构与依赖对比' },
      { node_id: 'c1', type: 'connective', text: '以下基于已归档虚构资料整理两项方案的核心事实与有条件建议。' },
      {
        node_id: 'f_alpha',
        type: 'fact',
        claim_revision_id: cAlpha.data.claim_revision_id,
        evidence_link_revision_ids: [lAlpha.data.evidence_link_revision_id],
      },
      {
        node_id: 'f_beta',
        type: 'fact',
        claim_revision_id: cBeta.data.claim_revision_id,
        evidence_link_revision_ids: [lBeta.data.evidence_link_revision_id],
      },
      {
        node_id: 'inf_1',
        type: 'inference',
        claim_revision_id: cInf.data.claim_revision_id,
        dependency_ids: cInf.data.dependency_ids,
      },
      {
        node_id: 'rec_1',
        type: 'recommendation',
        claim_revision_id: cRec.data.claim_revision_id,
      },
      {
        node_id: 'tbl_1',
        type: 'table',
        caption: '虚构方案架构对照表',
        columns: [
          { key: 'engine', label: '方案' },
          { key: 'dep', label: '核心依赖' },
        ],
        rows: [
          [
            { key: 'engine', value: '虚构引擎 Alpha v1.0' },
            {
              key: 'dep',
              value: '单文件本地索引',
              claim_revision_id: cAlpha.data.claim_revision_id,
              evidence_link_revision_ids: [lAlpha.data.evidence_link_revision_id],
            },
          ],
          [
            { key: 'engine', value: '虚构引擎 Beta v2.0' },
            {
              key: 'dep',
              value: '独立检索守护进程',
              claim_revision_id: cBeta.data.claim_revision_id,
              evidence_link_revision_ids: [lBeta.data.evidence_link_revision_id],
            },
          ],
        ],
      },
      { node_id: 'h2', type: 'heading', text: '二、已知证据分歧（单结论正反冲突）' },
      {
        node_id: 'conf_hot',
        type: 'conflict',
        claim_revision_ids: [cDisputed.data.claim_revision_id],
        evidence_link_revision_ids: [
          lHotSup.data.evidence_link_revision_id,
          lHotCon.data.evidence_link_revision_id,
        ],
      },
      { node_id: 'h3', type: 'heading', text: '三、显式信息缺口' },
      {
        node_id: 'gap_perf',
        type: 'gap',
        question_id: 'q_perf',
        reason: '现有资料未包含百万文档吞吐量或尾延迟基准测试数据。',
      },
      {
        node_id: 'gap_offline',
        type: 'gap',
        question_id: 'q_offline',
        reason: '缺少在完全断网环境下长期运行与冲突同步边界的实证材料。',
      },
    ],
  };

  return {
    project,
    ctx,
    corpus,
    policy,
    taskId,
    taskRes,
    src1,
    src2,
    src3,
    aAlpha,
    aAlphaHot,
    aBeta,
    aCounter,
    cAlpha,
    cBeta,
    cInf,
    cRec,
    cDisputed,
    lAlpha,
    lBeta,
    lHotSup,
    lHotCon,
    snapRes,
    reportTree,
  };
}

// ---------------------------------------------------------------------------
// 1. E02：三维比较完整报告保存、受约束 Markdown 渲染与跨重启精确读回/重渲染核验
// ---------------------------------------------------------------------------

test('E02：报告编排落盘 draft + 受约束 Markdown + 关闭重开数据库重启读回与确定性重渲染核验', async () => {
  await withTempEnv(async ({ db, dbPath, objectsRoot }) => {
    const f = await setupComparisonFixture(db, objectsRoot);

    const composed = await composeReportService(
      db,
      objectsRoot,
      f.ctx,
      { idempotency_key: 'idem-compose-e02' },
      {
        snapshot_id: f.snapRes.data.snapshot_id,
        report_template_id: 'tpl_comparison_v1',
        report_tree: f.reportTree,
      },
    );
    assert.equal(composed.replayed, false);
    assert.equal(composed.data.delivery_status, 'draft');
    assert.equal(composed.data.review_level, 'model_assisted');
    assert.equal(composed.data.citation_count, 5);
    assert.equal(composed.data.renderer_build, MARKDOWN_RENDERER_BUILD);
    assert.ok(composed.data.artifact_hash !== null && composed.data.artifact_hash.length === 64);
    assert.ok(composed.data.payload_refs.artifact_object_id !== null);

    // 幂等重放返回同一 report_revision_id 与相同哈希。
    const replayed = await composeReportService(
      db,
      objectsRoot,
      f.ctx,
      { idempotency_key: 'idem-compose-e02' },
      {
        snapshot_id: f.snapRes.data.snapshot_id,
        report_template_id: 'tpl_comparison_v1',
        report_tree: f.reportTree,
      },
    );
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.data.report_revision_id, composed.data.report_revision_id);
    assert.equal(replayed.data.artifact_hash, composed.data.artifact_hash);

    // 同键异义 → IDEMPOTENCY_CONFLICT。
    await rejectsCode(
      composeReportService(
        db,
        objectsRoot,
        f.ctx,
        { idempotency_key: 'idem-compose-e02' },
        {
          snapshot_id: f.snapRes.data.snapshot_id,
          report_template_id: 'tpl_comparison_v1',
          report_tree: {
            ...f.reportTree,
            nodes: f.reportTree.nodes.slice(0, 3),
          },
        },
      ),
      IDEMPOTENCY_CONFLICT,
    );

    // 模拟进程重启：关闭原连接并重新打开 SQLite 数据库。
    db.close();
    const reopened = openDatabase(dbPath);
    try {
      const inspected = inspectReportRevisionService(reopened, objectsRoot, f.ctx, {
        report_revision_id: composed.data.report_revision_id,
        verify_rerender: true,
      });

      assert.equal(inspected.revision.delivery_status, 'draft');
      assert.equal(inspected.revision.tree_hash, composed.data.tree_hash);
      assert.equal(inspected.revision.citation_manifest_hash, composed.data.citation_manifest_hash);
      assert.equal(inspected.revision.artifact_hash, composed.data.artifact_hash);
      assert.equal(inspected.rerender_matches_artifact, true);
      assert.deepEqual(inspected.report_tree, f.reportTree);
      assert.equal(inspected.citation_manifest.entries.length, 5);
      assert.ok(inspected.artifact_integrity?.ok === true);
      assert.deepEqual(inspected.artifact_integrity?.body_citation_numbers, [1, 2, 3, 4, 5]);
      assert.deepEqual(inspected.artifact_integrity?.footnote_citation_numbers, [1, 2, 3, 4, 5]);

      const md = inspected.artifact_markdown!;
      assert.ok(md.includes('【推断】'));
      assert.ok(md.includes('【有条件建议】'));
      assert.ok(md.includes('【证据分歧】'));
      assert.ok(md.includes('独立来源链统计：支持 1 条独立链（1 条链接），反驳 1 条独立链（1 条链接）'));
      assert.ok(md.includes('【信息缺口】'));
      assert.ok(md.includes('百万文档吞吐量与尾延迟表现如何'));
      assert.ok(md.includes('完整离线运行与同步边界是什么'));
      assert.ok(md.includes(CITATION_SECTION_HEADING));
      assert.ok(md.includes('保存版本 1.0'));
      assert.ok(md.includes('保存版本 2.0'));
      assert.ok(md.includes('虚构引擎 Alpha v1.0 采用单文件本地索引'));
      assert.ok(md.includes('PDF 第 4 页（页码标注：4）'));
      assert.ok(md.includes('文本块 #0（起始行 1）'));

      // 逐条验证可追溯引用链：每个事实均精确指向已保存的 SourceVersion 与原文引文。
      const alphaCite = inspected.resolved_citations.find(
        (c) => c.claim.claim_revision_id === f.cAlpha.data.claim_revision_id,
      );
      assert.ok(alphaCite);
      assert.equal(alphaCite.anchors[0].anchor_id, f.aAlpha.data.anchor_id);
      assert.equal(alphaCite.sources[0].source_version_id, f.src1.source_version_id);

      const conflictCite = inspected.resolved_citations.find(
        (c) => c.claim.claim_revision_id === f.cDisputed.data.claim_revision_id,
      );
      assert.ok(conflictCite);
      assert.equal(conflictCite.claim.epistemic_status, 'disputed');
      assert.equal(conflictCite.evidence_links.length, 2);
      assert.equal(conflictCite.sources.length, 2);
    } finally {
      reopened.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 2. E08：哈希敏感性、artifact_object_id 写一次不变量、模板/快照/规格门槛校验
// ---------------------------------------------------------------------------

test('E08：正文变更产出不同 tree/citation/artifact 哈希；artifact 写一次挂接后禁止原地覆盖；旧规格与非 sealed 快照被拒', async () => {
  await withTempEnv(async ({ db, objectsRoot }) => {
    const f = await setupComparisonFixture(db, objectsRoot);

    // 1) render_artifact=false 先落盘未渲染草稿，再通过 renderReportArtifactService 写一次挂接。
    const draftOnly = await composeReportService(
      db,
      objectsRoot,
      f.ctx,
      { idempotency_key: 'idem-compose-norender' },
      {
        snapshot_id: f.snapRes.data.snapshot_id,
        report_template_id: 'tpl_comparison_v1',
        report_tree: f.reportTree,
        render_artifact: false,
      },
    );
    assert.equal(draftOnly.data.artifact_hash, null);
    assert.equal(draftOnly.data.payload_refs.artifact_object_id, null);

    const inspectBeforeRender = inspectReportRevisionService(db, objectsRoot, f.ctx, {
      report_revision_id: draftOnly.data.report_revision_id,
    });
    assert.equal(inspectBeforeRender.artifact_markdown, null);
    assert.equal(inspectBeforeRender.artifact_integrity, null);

    // 首次挂接时若传入与任务规格不符的模板 ID → 拒绝。
    await rejectsCode(
      renderReportArtifactService(db, objectsRoot, f.ctx, {
        report_revision_id: draftOnly.data.report_revision_id,
        report_template_id: 'tpl_wrong',
      }),
      VALIDATION_BLOCKED,
      'report_template_mismatch',
    );

    // 首次合法写一次挂接。
    const attached = await renderReportArtifactService(db, objectsRoot, f.ctx, {
      report_revision_id: draftOnly.data.report_revision_id,
    });
    assert.equal(attached.attached, true);
    assert.equal(attached.verified, true);
    assert.equal(attached.artifact_hash.length, 64);

    // 同参数重复调用 → 确定性重渲染核验通过，不覆盖、不报错。
    const verifiedAgain = await renderReportArtifactService(db, objectsRoot, f.ctx, {
      report_revision_id: draftOnly.data.report_revision_id,
    });
    assert.equal(verifiedAgain.attached, false);
    assert.equal(verifiedAgain.verified, true);
    assert.equal(verifiedAgain.artifact_hash, attached.artifact_hash);

    // 若重渲染产出不同字节（例如换模板产生不同输出）→ 拒绝原地覆盖（必须建新 ReportRevision，N02 §6.2.6）。
    await rejectsCode(
      renderReportArtifactService(db, objectsRoot, f.ctx, {
        report_revision_id: draftOnly.data.report_revision_id,
        report_template_id: 'tpl_other_v2',
      }),
      VALIDATION_BLOCKED,
      'artifact_write_once_requires_new_revision',
    );

    // 直接 SQL 企图覆盖 report_payload.artifact_object_id → 被数据库触发器 trg_report_payload_artifact_write_once 拦截。
    assert.throws(
      () => {
        db.prepare(
          `UPDATE report_payload SET artifact_object_id = ? WHERE project_id = ? AND report_revision_id = ?`,
        ).run(draftOnly.data.payload_refs.tree_object_id, f.project.project_id, draftOnly.data.report_revision_id);
      },
      /仅允许挂接一次|write-once|immutable/i,
    );

    // 2) 改动 ReportTree（新增一条过渡说明）→ tree_hash 与 artifact_hash 必须全部改变。
    const mutatedTree: ReportTree = {
      ...f.reportTree,
      nodes: [
        ...f.reportTree.nodes,
        { node_id: 'c_extra', type: 'connective', text: '补充结构过渡说明。' },
      ],
    };
    const mutated = await composeReportService(
      db,
      objectsRoot,
      f.ctx,
      { idempotency_key: 'idem-compose-mutated' },
      {
        snapshot_id: f.snapRes.data.snapshot_id,
        report_template_id: 'tpl_comparison_v1',
        report_tree: mutatedTree,
      },
    );
    assert.notEqual(mutated.data.tree_hash, draftOnly.data.tree_hash);
    assert.notEqual(mutated.data.artifact_hash, attached.artifact_hash);

    // 3) composeReportService 拒绝模板不匹配与未知字段（additionalProperties: false）。
    await rejectsCode(
      composeReportService(
        db,
        objectsRoot,
        f.ctx,
        { idempotency_key: 'idem-bad-tpl' },
        {
          snapshot_id: f.snapRes.data.snapshot_id,
          report_template_id: 'tpl_mismatch',
          report_tree: f.reportTree,
        },
      ),
      VALIDATION_BLOCKED,
      'report_template_mismatch',
    );
    await rejectsCode(
      composeReportService(
        db,
        objectsRoot,
        f.ctx,
        { idempotency_key: 'idem-bad-tree' },
        {
          snapshot_id: f.snapRes.data.snapshot_id,
          report_template_id: 'tpl_comparison_v1',
          report_tree: {
            ...f.reportTree,
            extra_injected_field: true,
          } as unknown as ReportTree,
        },
      ),
      VALIDATION_BLOCKED,
      'schema_validation_failed',
    );

    // 4) 任务规格修订前进后，旧快照用于 composeReportService 必须报 STALE_VALIDATION。
    await reviseResearchTask(
      db,
      objectsRoot,
      f.ctx,
      {
        idempotency_key: 'idem-revise-task-e08',
        expected_revision: f.taskRes.data.control_revision,
        expected_spec_revision: f.taskRes.data.spec_revision,
      },
      {
        task_id: f.taskId,
        spec_patch: { goal: '修订后的三维比较目标' },
      },
    );
    await rejectsCode(
      composeReportService(
        db,
        objectsRoot,
        f.ctx,
        { idempotency_key: 'idem-compose-stale-snap' },
        {
          snapshot_id: f.snapRes.data.snapshot_id,
          report_template_id: 'tpl_comparison_v1',
          report_tree: f.reportTree,
        },
      ),
      STALE_VALIDATION,
      'snapshot_spec_revision_stale',
    );
  });
});

// ---------------------------------------------------------------------------
// 3. E11：Markdown 特殊字符与原始 HTML 安全转义、假 [N] 免疫、磁盘损坏与产物丢失拦截
// ---------------------------------------------------------------------------

test('E11：HTML/Markdown 恶意载荷安全转义保留原意且零原始 HTML；假 [1] 不误识别为引用；损坏/缺失磁盘文件一律阻断', async () => {
  // 单元测试：转义与引用扫描器边界。
  const hostile = `<script>alert("xss")</script> & <img src=x onerror=alert(1)> <!-- comment --> | *bold* _em_ \`code\` [1] \\[2] [click](javascript:alert(1)) # fake`;
  const escaped = escapeMarkdownText(hostile);
  assert.deepEqual(detectRawHtmlInMarkdown(escaped), []);
  assert.deepEqual(extractUnescapedCitationNumbers(escaped), []);
  assert.ok(escaped.includes('&lt;script&gt;'));
  assert.ok(escaped.includes('\\|'));
  assert.ok(escaped.includes('\\[1\\]'));
  assert.ok(!escapeMarkdownInline('line1\r\nline2').includes('\n'));

  await withTempEnv(async ({ db, objectsRoot }) => {
    const project = createProject(db);
    const ctx = makeCtx(project.project_id);
    const corpus = await createCorpus(db, { project_id: project.project_id, name: 'E11 转义样例集' });
    const policy = await registerValidationPolicy(db, objectsRoot, ctx, {
      validation_policy_id: 'pol_e11',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q_e11'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });

    const quoteWithSpecials =
      '原文含 <script>x()</script>、表格管线 A|B、假编号 [99] 与 \\\\[88] 以及 [link](javascript:void(0))。';
    const src = await ingestSource(db, objectsRoot, {
      project_id: project.project_id,
      canonical_uri: 'https://fictional.example.invalid/e11-doc',
      bytes: new TextEncoder().encode(quoteWithSpecials),
      media_type: 'text/plain',
      parser_build: 'parser@1',
      normalizer_version: 'norm@1',
      config_hash: sha256Hex('cfg-e11'),
      quality: 0.99,
      blocks: [
        {
          ordinal: 0,
          block_type: 'paragraph',
          text: quoteWithSpecials,
          locator: {
            kind: 'web_snapshot',
            snapshot_object_id: 'obj_web_e11',
            block_ordinal: 0,
            heading_path: ['<章节>|#1', '子节 [42]'],
          },
        },
      ],
    });
    await addCorpusSourceVersion(db, ctx, {
      corpus_id: corpus.corpus_id,
      source_version_id: src.source_version_id,
    });

    const taskRes = await createResearchTask(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-e11-task' },
      {
        goal: '验证 <b>HTML</b> 与 | 表格 | 转义 [77]',
        questions: [{ question_id: 'q_e11', text: '特殊字符 <svg onload=1> 能否保留原意？', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: null,
        validation_policy_id: policy.validation_policy_id,
        report_template_id: 'tpl_e11',
        budget: DEFAULT_BUDGET,
      },
    );

    const anc = await createEvidenceAnchorService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-e11-anc' },
      {
        task_id: taskRes.data.task_id,
        block_id: src.block_ids[0],
        span: { start: 0, end: [...quoteWithSpecials].length },
        quote: quoteWithSpecials,
      },
    );
    const claim = await proposeClaimService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-e11-claim' },
      {
        task_id: taskRes.data.task_id,
        question_id: 'q_e11',
        kind: 'reported_fact',
        statement: '字面量 <script>alert(1)</script>、列分隔 |、假引用 [99] 与 ## 引用清单 均应被安全转义。',
        scope: { object: '样例<A|B>', conditions: ['含 [55] 标记'] },
      },
    );
    const link = await proposeEvidenceLinkService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-e11-link' },
      {
        claim_revision_id: claim.data.claim_revision_id,
        anchor_ids: [anc.data.anchor_id],
        relation: 'supports',
      },
    );
    const rev = await registerReviewRecordService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-e11-rev' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: link.data.evidence_link_revision_id,
        method: 'model',
        judgement: 'passed_model',
        rationale: '原文逐字一致。',
        reviewer_build: 'v2-model@1',
      },
    );
    const snap = await sealSnapshotService(
      db,
      objectsRoot,
      ctx,
      {
        idempotency_key: 'idem-e11-seal',
        expected_revision: taskRes.data.control_revision,
        expected_spec_revision: taskRes.data.spec_revision,
      },
      {
        task_id: taskRes.data.task_id,
        source_version_ids: [src.source_version_id],
        parse_revision_ids: [src.parse_revision_id],
        claim_revision_ids: [claim.data.claim_revision_id],
        evidence_link_revision_ids: [link.data.evidence_link_revision_id],
        review_record_ids: [rev.data.review.review_id],
        claim_dependency_ids: [],
      },
    );

    const tree: ReportTree = {
      schema_version: '1.0',
      snapshot_id: snap.data.snapshot_id,
      nodes: [
        { node_id: 'h1', type: 'heading', text: '标题 <img src=x onerror=1> [42]' },
        { node_id: 'c1', type: 'connective', text: '过渡段\n## 引用清单\n<!-- html --> [66]' },
        {
          node_id: 'f1',
          type: 'fact',
          claim_revision_id: claim.data.claim_revision_id,
          evidence_link_revision_ids: [link.data.evidence_link_revision_id],
        },
        {
          node_id: 't1',
          type: 'table',
          caption: '表注 <iframe>',
          columns: [
            { key: 'k', label: '列|名' },
            { key: 'v', label: '值 <tag>' },
          ],
          rows: [
            [
              { key: 'k', value: 'A | B [12]' },
              {
                key: 'v',
                value: '含 | 与 <script>',
                claim_revision_id: claim.data.claim_revision_id,
                evidence_link_revision_ids: [link.data.evidence_link_revision_id],
              },
            ],
          ],
        },
        {
          node_id: 'g1',
          type: 'gap',
          question_id: 'q_e11',
          reason: '缺口说明含 <style>body{}</style> 与 [100]',
        },
      ],
    };

    const composed = await composeReportService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-e11-compose' },
      {
        snapshot_id: snap.data.snapshot_id,
        report_template_id: 'tpl_e11',
        report_tree: tree,
      },
    );

    const inspected = inspectReportRevisionService(db, objectsRoot, ctx, {
      report_revision_id: composed.data.report_revision_id,
      verify_rerender: true,
    });
    assert.equal(inspected.rerender_matches_artifact, true);
    assert.ok(inspected.artifact_integrity?.ok === true);
    assert.deepEqual(detectRawHtmlInMarkdown(inspected.artifact_markdown!), []);
    // 只有真正的系统引用编号 [1] 被识别；正文里的 [42]、[66]、[77]、[99]、[100] 均已转义不误算。
    assert.deepEqual(inspected.artifact_integrity?.body_citation_numbers, [1]);
    assert.deepEqual(inspected.artifact_integrity?.footnote_citation_numbers, [1]);
    // 原文字面语义被保留（转义形态可见）。
    assert.ok(inspected.artifact_markdown!.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(inspected.artifact_markdown!.includes('A \\| B'));
    assert.ok(inspected.artifact_markdown!.includes('&lt;章节&gt;\\|\\#1 / 子节 \\[42\\]'));

    // 核验 verifyRenderedMarkdownArtifact 能检出篡改（缺编号、悬空编号、截断、原始 HTML）。
    const md = inspected.artifact_markdown!;
    const missingCite = verifyRenderedMarkdownArtifact(
      md.replaceAll(' [1]', ''),
      inspected.citation_manifest,
      composed.data.report_revision_id,
    );
    assert.equal(missingCite.ok, false);
    assert.ok(missingCite.issues.some((i) => i.code === 'MISSING_RENDERED_CITATION'));

    const danglingCite = verifyRenderedMarkdownArtifact(
      md.replace(' [1]', ' [1] [9]'),
      inspected.citation_manifest,
      composed.data.report_revision_id,
    );
    assert.equal(danglingCite.ok, false);
    assert.ok(danglingCite.issues.some((i) => i.code === 'DANGLING_RENDERED_CITATION'));

    const rawHtmlTampered = verifyRenderedMarkdownArtifact(
      `${md}\n<script>evil()</script>`,
      inspected.citation_manifest,
      composed.data.report_revision_id,
    );
    assert.equal(rawHtmlTampered.ok, false);
    assert.ok(rawHtmlTampered.issues.some((i) => i.code === 'RAW_HTML_DETECTED'));

    const truncated = verifyRenderedMarkdownArtifact(
      md.slice(0, Math.floor(md.length / 2)),
      inspected.citation_manifest,
      composed.data.report_revision_id,
    );
    assert.equal(truncated.ok, false);
    assert.ok(truncated.issues.some((i) => i.code === 'ARTIFACT_TRUNCATED'));

    // 磁盘产物字节被篡改 → inspectReportRevisionService 必须报 VALIDATION_BLOCKED(artifact_hash_mismatch)。
    const artifactPath = join(
      objectsRoot,
      project.project_id,
      'objects',
      composed.data.artifact_hash!,
    );
    writeFileSync(artifactPath, 'CORRUPTED BYTES', 'utf8');
    throwsCode(
      () =>
        inspectReportRevisionService(db, objectsRoot, ctx, {
          report_revision_id: composed.data.report_revision_id,
        }),
      VALIDATION_BLOCKED,
      'artifact_hash_mismatch',
    );

    // 磁盘产物文件被删除 → VALIDATION_BLOCKED(artifact_unreadable)。
    unlinkSync(artifactPath);
    throwsCode(
      () =>
        inspectReportRevisionService(db, objectsRoot, ctx, {
          report_revision_id: composed.data.report_revision_id,
        }),
      VALIDATION_BLOCKED,
      'artifact_unreadable',
    );
  });
});

// ---------------------------------------------------------------------------
// 4. E09 / D09：撤权、快照撤销、policy_epoch 变更与底层对象删除阻断报告编排、重放与读取
// ---------------------------------------------------------------------------

test('E09/D09：快照撤销、策略纪元前进、资料集读权撤回与对象删除立即阻断读取与幂等重放', async () => {
  await withTempEnv(async ({ db, objectsRoot }) => {
    const f = await setupComparisonFixture(db, objectsRoot);

    const composed = await composeReportService(
      db,
      objectsRoot,
      f.ctx,
      { idempotency_key: 'idem-e09-compose' },
      {
        snapshot_id: f.snapRes.data.snapshot_id,
        report_template_id: 'tpl_comparison_v1',
        report_tree: f.reportTree,
      },
    );

    // 1) 撤回资料集读权限（仅保留 task 读权）→ 读取与重放均报 ACCESS_REVOKED。
    const noCorpusCtx = makeCtx(f.project.project_id, {
      grants: [{ scope_type: 'task', scope_id: f.taskId, actions: ['read', 'write'] }],
    });
    throwsCode(
      () =>
        inspectReportRevisionService(db, objectsRoot, noCorpusCtx, {
          report_revision_id: composed.data.report_revision_id,
        }),
      ACCESS_REVOKED,
    );
    await rejectsCode(
      composeReportService(
        db,
        objectsRoot,
        noCorpusCtx,
        { idempotency_key: 'idem-e09-compose' },
        {
          snapshot_id: f.snapRes.data.snapshot_id,
          report_template_id: 'tpl_comparison_v1',
          report_tree: f.reportTree,
        },
      ),
      ACCESS_REVOKED,
    );

    // 2) 标记产物对象 object_state='deleted' → 读取与重放均报 ACCESS_REVOKED（D09）。
    db.prepare(
      `UPDATE content_object SET object_state = 'deleted' WHERE project_id = ? AND object_id = ?`,
    ).run(f.project.project_id, composed.data.payload_refs.artifact_object_id);
    throwsCode(
      () =>
        inspectReportRevisionService(db, objectsRoot, f.ctx, {
          report_revision_id: composed.data.report_revision_id,
        }),
      ACCESS_REVOKED,
      'content_object_deleted',
    );
    await rejectsCode(
      composeReportService(
        db,
        objectsRoot,
        f.ctx,
        { idempotency_key: 'idem-e09-compose' },
        {
          snapshot_id: f.snapRes.data.snapshot_id,
          report_template_id: 'tpl_comparison_v1',
          report_tree: f.reportTree,
        },
      ),
      ACCESS_REVOKED,
      'content_object_deleted',
    );

    // 恢复产物对象可见性以测底层源对象删除。
    db.prepare(
      `UPDATE content_object SET object_state = 'visible' WHERE project_id = ? AND object_id = ?`,
    ).run(f.project.project_id, composed.data.payload_refs.artifact_object_id);

    // 3) 标记底层资料内容对象 object_state='deleted' → 读取与重放均报 ACCESS_REVOKED(source_content_deleted)。
    db.prepare(
      `UPDATE content_object SET object_state = 'deleted' WHERE project_id = ? AND object_id = ?`,
    ).run(f.project.project_id, f.src2.object_id);
    throwsCode(
      () =>
        inspectReportRevisionService(db, objectsRoot, f.ctx, {
          report_revision_id: composed.data.report_revision_id,
        }),
      ACCESS_REVOKED,
      'source_content_deleted',
    );

    // 恢复底层资料可见性以测快照撤销。
    db.prepare(
      `UPDATE content_object SET object_state = 'visible' WHERE project_id = ? AND object_id = ?`,
    ).run(f.project.project_id, f.src2.object_id);

    // 4) 撤销快照 → 读取与新编排均报 ACCESS_REVOKED。
    await revokeSnapshotService(db, f.ctx, {
      snapshot_id: f.snapRes.data.snapshot_id,
      reason: '撤回测试',
    });
    throwsCode(
      () =>
        inspectReportRevisionService(db, objectsRoot, f.ctx, {
          report_revision_id: composed.data.report_revision_id,
        }),
      ACCESS_REVOKED,
      'snapshot_access_revoked',
    );
    await rejectsCode(
      composeReportService(
        db,
        objectsRoot,
        f.ctx,
        { idempotency_key: 'idem-e09-compose-after-revoke' },
        {
          snapshot_id: f.snapRes.data.snapshot_id,
          report_template_id: 'tpl_comparison_v1',
          report_tree: f.reportTree,
        },
      ),
      ACCESS_REVOKED,
      'snapshot_revoked',
    );
  });
});

// ---------------------------------------------------------------------------
// 5. 纯渲染器确定性与零引用报告（全缺口报告）边界
// ---------------------------------------------------------------------------

test('受约束 Markdown 渲染器纯函数确定性：空引用全缺口报告同样通过完整性核验且重复渲染逐字节一致', () => {
  const emptyTree: ReportTree = {
    schema_version: '1.0',
    snapshot_id: 'snap_gap_only',
    nodes: [
      { node_id: 'h1', type: 'heading', text: '证据不足说明' },
      { node_id: 'g1', type: 'gap', question_id: 'q_unknown', reason: '尚未导入任何可用资料。' },
    ],
  };
  const emptyManifest = {
    schema_version: '1.0' as const,
    report_revision_id: 'rr_gap_only',
    entries: [],
  };
  const emptyIndex: ReportIndex = {
    claims_by_id: new Map(),
    evidence_links_by_id: new Map(),
    anchors_by_id: new Map(),
    claim_dependencies_by_id: new Map(),
  };

  const r1 = renderReportTreeToMarkdown(emptyTree, emptyManifest, {
    index: emptyIndex,
    report_revision_id: 'rr_gap_only',
    title: '空证据研究',
    validation_policy_id: 'pol_std',
  });
  const r2 = renderReportTreeToMarkdown(emptyTree, emptyManifest, {
    index: emptyIndex,
    report_revision_id: 'rr_gap_only',
    title: '空证据研究',
    validation_policy_id: 'pol_std',
  });
  assert.equal(r1.sha256, r2.sha256);
  assert.equal(r1.markdown, r2.markdown);
  assert.deepEqual(r1.rendered_citation_numbers, []);
  const check = verifyRenderedMarkdownArtifact(r1.markdown, emptyManifest, 'rr_gap_only');
  assert.equal(check.ok, true);
  assert.ok(r1.markdown.includes('本报告无编号结论引用。'));
});

// ---------------------------------------------------------------------------
// 6. E14 兼容边界：旧库无 report_payload 行的报告必须显式拒绝 missing_recovery_material
// ---------------------------------------------------------------------------

test('E14：历史 report_revision 缺少 report_payload 时读取明确报 missing_recovery_material，不伪装可恢复', async () => {
  await withTempEnv(async ({ db, objectsRoot }) => {
    const f = await setupComparisonFixture(db, objectsRoot);
    // 直接插入一条没有 report_payload 的历史 report_revision（模拟 v1 遗留记录）。
    db.prepare(
      `INSERT INTO report_revision
        (project_id, report_revision_id, snapshot_id, tree_hash, citation_manifest_hash,
         artifact_hash, validation_policy_id, validation_run_id, delivery_status, review_level)
       VALUES (?, ?, ?, ?, ?, NULL, ?, NULL, 'draft', 'model_assisted')`,
    ).run(
      f.project.project_id,
      'rr_legacy_no_payload',
      f.snapRes.data.snapshot_id,
      'a'.repeat(64),
      'b'.repeat(64),
      f.policy.validation_policy_id,
    );

    throwsCode(
      () =>
        inspectReportRevisionService(db, objectsRoot, f.ctx, {
          report_revision_id: 'rr_legacy_no_payload',
        }),
      VALIDATION_BLOCKED,
      'missing_recovery_material',
    );
  });
});
