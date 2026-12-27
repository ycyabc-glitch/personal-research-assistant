// N08 / G1 确定性集成验收测试（E01–E04、E08–E11、E13）。
// 仅经公共桶出口 src/index.ts 驱动真实持久化存储、异步编排、词项检索、报告渲染、V0–V4 验证与受控交付门禁。
// 声明：全部测试材料与组件名称均为项目自建的虚构模拟资料，不描述任何真实产品。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  ACCESS_REVOKED,
  ANCHOR_MISMATCH,
  IDEMPOTENCY_CONFLICT,
  SCOPE_MISMATCH,
  STALE_VALIDATION,
  VALIDATION_BLOCKED,
  acceptReportValidateService,
  acceptSourceIngestService,
  composeReportService,
  createCorpus,
  createEvidenceAnchorService,
  createProject,
  createResearchTask,
  deliverReportService,
  executeReportValidationOperation,
  inspectReportRevisionService,
  inspectRetrievalRecordService,
  listDeliveryReceiptsService,
  listRetrievalRecordsService,
  proposeClaimService,
  proposeEvidenceLinkService,
  readDeliveredArtifactService,
  registerReviewRecordService,
  registerValidationPolicy,
  reviseResearchTask,
  revokeSnapshotService,
  sealSnapshotService,
  searchEvidenceService,
  sha256Hex,
  type ReportTree,
  type RequestContext,
} from '../../src/index.ts';
import {
  G1_DEFAULT_BUDGET,
  STARTER_DOC_A,
  STARTER_DOC_B,
  countRows,
  expectRejectCode,
  expectThrowCode,
  makeG1Context,
  runStarterComparisonLoop,
  withG1Workspace,
  type G1Workspace,
} from './fixtures/starter-comparison.ts';

async function ingestBlockDoc(
  ws: G1Workspace,
  ctx: RequestContext,
  taskId: string,
  corpusId: string,
  idemKey: string,
  opts: {
    uploadRef: string;
    canonicalUri: string;
    versionLabel: string;
    text: string;
    configHash?: string;
    parserBuild?: string;
    upstreamSourceId?: string | null;
  },
) {
  const acc = await acceptSourceIngestService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: idemKey },
    {
      task_id: taskId,
      source_ref: { kind: 'upload_ref', upload_ref: opts.uploadRef },
      corpus_id: corpusId,
    },
  );
  const bytes = new TextEncoder().encode(opts.text);
  const out = await ws.runner.executeSourceIngestOperation({
    db: ws.db,
    objectsRoot: ws.objectsRoot,
    context: ctx,
    operation_id: acc.operation_id,
    side_effect_class: 'deterministic',
    budget_reserve: { source_count: 1, source_bytes: bytes.byteLength },
    provider: {
      async fetchAndParse() {
        return {
          canonical_uri: opts.canonicalUri,
          version_label: opts.versionLabel,
          upstream_source_id: opts.upstreamSourceId ?? null,
          bytes,
          media_type: 'text/markdown',
          parser_build: opts.parserBuild ?? 'g1-parser@1',
          normalizer_version: 'norm@1',
          config_hash: opts.configHash ?? sha256Hex('cfg-v1'),
          quality: 0.96,
          blocks: [
            {
              ordinal: 0,
              block_type: 'paragraph',
              text: opts.text,
              locator: { kind: 'text_block', block_ordinal: 0, display_line_start: 1 },
            },
          ],
        };
      },
    },
  });
  return out.result;
}

// ---------------------------------------------------------------------------
// E01：同一资料重复导入、同 URI 内容更新、同字节新解析配置；旧引用不改绑
// ---------------------------------------------------------------------------

test('G1-E01：重复导入复用版本、同 URI 更新内容产出新版本、同字节新解析配置产出新解析修订且旧引用不改绑', async () => {
  await withG1Workspace(async (ws) => {
    const project = createProject(ws.db);
    const ctx = makeG1Context(project.project_id);
    const corpus = await createCorpus(ws.db, { project_id: project.project_id, name: 'E01 语料' });
    const policy = await registerValidationPolicy(ws.db, ws.objectsRoot, ctx, {
      validation_policy_id: 'pol_e01',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });
    const taskRes = await createResearchTask(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e01-task' },
      {
        goal: 'E01 不可变来源与解析链验证',
        questions: [{ question_id: 'q1', text: '组件甲 2.1 是否支持文本 PDF？', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: '2026-12-01T00:00:00Z',
        validation_policy_id: policy.validation_policy_id,
        report_template_id: 'tpl_e01',
        budget: G1_DEFAULT_BUDGET,
      },
    );
    const taskId = taskRes.data.task_id;
    const uri = STARTER_DOC_A.canonical_uri;
    const v1Text = STARTER_DOC_A.blocks[0].text;

    // 1) 首次摄入
    const r1 = await ingestBlockDoc(ws, ctx, taskId, corpus.corpus_id, 'e01-ing-1', {
      uploadRef: 'e01_v1_run1',
      canonicalUri: uri,
      versionLabel: '2.1',
      text: v1Text,
      configHash: sha256Hex('cfg-1'),
    });
    assert.equal(r1.reused.content_object, false);
    assert.equal(r1.reused.source_version, false);
    assert.equal(r1.reused.parse_revision, false);

    // 锚定 v1 原文并产出已封存报告，用于后续确认旧引用绝不改绑。
    const ancV1 = await createEvidenceAnchorService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e01-anc-v1' },
      { task_id: taskId, block_id: r1.block_ids[0], span: { start: 0, end: [...v1Text].length }, quote: v1Text },
    );
    const claimV1 = await proposeClaimService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e01-claim-v1' },
      {
        task_id: taskId,
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '组件甲 2.1 支持文本 PDF 导入，尚未提供扫描 PDF OCR。',
        scope: { object: '组件甲', version: '2.1' },
      },
    );
    const linkV1 = await proposeEvidenceLinkService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e01-link-v1' },
      { claim_revision_id: claimV1.data.claim_revision_id, anchor_ids: [ancV1.data.anchor_id], relation: 'supports' },
    );
    const revV1 = await registerReviewRecordService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e01-rev-v1' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: linkV1.data.evidence_link_revision_id,
        method: 'model',
        judgement: 'passed_model',
        rationale: 'v1 原文直接支撑',
        reviewer_build: 'g1-model@1',
      },
    );
    const snapV1 = await sealSnapshotService(
      ws.db,
      ws.objectsRoot,
      ctx,
      {
        idempotency_key: 'e01-snap-v1',
        expected_revision: taskRes.data.control_revision,
        expected_spec_revision: taskRes.data.spec_revision,
      },
      {
        task_id: taskId,
        source_version_ids: [r1.source_version_id],
        parse_revision_ids: [r1.parse_revision_id],
        claim_revision_ids: [claimV1.data.claim_revision_id],
        evidence_link_revision_ids: [linkV1.data.evidence_link_revision_id],
        review_record_ids: [revV1.data.review.review_id],
        claim_dependency_ids: [],
      },
    );
    const repV1 = await composeReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e01-rep-v1' },
      {
        snapshot_id: snapV1.data.snapshot_id,
        report_template_id: 'tpl_e01',
        report_tree: {
          schema_version: '1.0',
          snapshot_id: snapV1.data.snapshot_id,
          nodes: [
            {
              node_id: 'f1',
              type: 'fact',
              claim_revision_id: claimV1.data.claim_revision_id,
              evidence_link_revision_ids: [linkV1.data.evidence_link_revision_id],
            },
          ],
        },
      },
    );

    // 2) 同一资料重复导入（同 URI、同字节、同解析配置）：新 acquisition，复用 object / source_version / parse_revision。
    const r2 = await ingestBlockDoc(ws, ctx, taskId, corpus.corpus_id, 'e01-ing-2', {
      uploadRef: 'e01_v1_run2',
      canonicalUri: uri,
      versionLabel: '2.1',
      text: v1Text,
      configHash: sha256Hex('cfg-1'),
    });
    assert.notEqual(r2.acquisition_id, r1.acquisition_id);
    assert.equal(r2.source_id, r1.source_id);
    assert.equal(r2.object_id, r1.object_id);
    assert.equal(r2.source_version_id, r1.source_version_id);
    assert.equal(r2.parse_revision_id, r1.parse_revision_id);
    assert.equal(r2.reused.content_object, true);
    assert.equal(r2.reused.source_version, true);
    assert.equal(r2.reused.parse_revision, true);

    // 3) 同字节新解析配置：新 acquisition 与新 parse_revision / block_ids，复用 object 与 source_version。
    const r3 = await ingestBlockDoc(ws, ctx, taskId, corpus.corpus_id, 'e01-ing-3', {
      uploadRef: 'e01_v1_reparse',
      canonicalUri: uri,
      versionLabel: '2.1',
      text: v1Text,
      configHash: sha256Hex('cfg-2-reparse'),
      parserBuild: 'g1-parser@2',
    });
    assert.notEqual(r3.acquisition_id, r1.acquisition_id);
    assert.equal(r3.source_id, r1.source_id);
    assert.equal(r3.object_id, r1.object_id);
    assert.equal(r3.source_version_id, r1.source_version_id);
    assert.notEqual(r3.parse_revision_id, r1.parse_revision_id);
    assert.notDeepEqual(r3.block_ids, r1.block_ids);
    assert.equal(r3.reused.source_version, true);
    assert.equal(r3.reused.parse_revision, false);

    // 4) 同 URI 更新内容：复用 source_id，产出全新 object / source_version / parse_revision / block_ids。
    const v2Text = '组件甲 2.2（虚构更新版）新增实验性 OCR 管道。';
    const r4 = await ingestBlockDoc(ws, ctx, taskId, corpus.corpus_id, 'e01-ing-4', {
      uploadRef: 'e01_v2_updated',
      canonicalUri: uri,
      versionLabel: '2.2',
      text: v2Text,
      configHash: sha256Hex('cfg-1'),
    });
    assert.equal(r4.source_id, r1.source_id);
    assert.notEqual(r4.object_id, r1.object_id);
    assert.notEqual(r4.source_version_id, r1.source_version_id);
    assert.notEqual(r4.parse_revision_id, r1.parse_revision_id);
    assert.notDeepEqual(r4.block_ids, r1.block_ids);

    // 核验：历史报告与旧引用严格绑定 r1.source_version_id / r1.parse_revision_id / v1Text，绝不改绑到 v2 或新解析。
    const inspectedOld = inspectReportRevisionService(ws.db, ws.objectsRoot, ctx, {
      report_revision_id: repV1.data.report_revision_id,
      verify_rerender: true,
    });
    assert.equal(inspectedOld.rerender_matches_artifact, true);
    assert.equal(inspectedOld.resolved_citations.length, 1);
    assert.equal(inspectedOld.resolved_citations[0].anchors[0].source_version_id, r1.source_version_id);
    assert.equal(inspectedOld.resolved_citations[0].anchors[0].parse_revision_id, r1.parse_revision_id);
    assert.equal(inspectedOld.resolved_citations[0].anchors[0].quote, v1Text);
    assert.equal(inspectedOld.resolved_citations[0].sources[0].version_label, '2.1');
    assert.ok(!inspectedOld.artifact_markdown!.includes('2.2'));
  });
});

// ---------------------------------------------------------------------------
// E02：公开虚构样例三维比较闭环 + 3 次确定性重复 + partial_with_key_gaps 阶段交付
// ---------------------------------------------------------------------------

test('G1-E02：组件甲 2.1 vs 组件乙 1.4 公开样例 3 次确定性全闭环 + 缺口与条件建议核验 + 阶段交付模式', async () => {
  const fingerprints: Array<Awaited<ReturnType<typeof runStarterComparisonLoop>>['deterministic_fingerprint']> = [];

  for (let runIdx = 0; runIdx < 3; runIdx += 1) {
    await withG1Workspace(async (ws) => {
      const res = await runStarterComparisonLoop(ws, { mode: 'complete_with_nonkey_gaps' });
      fingerprints.push(res.deterministic_fingerprint);

      // 检索命中校验：三个维度均检索出对应资料原文块。
      assert.ok(
        res.search_results.q_import.packets.some((p) => p.text.includes('扫描 PDF')),
        'q_import 应检出扫描 PDF / OCR 段落',
      );
      assert.ok(
        res.search_results.q_local_chain.packets.some((p) => p.text.includes('重排')),
        'q_local_chain 应检出本地 embedding / 重排段落',
      );
      assert.ok(
        res.search_results.q_citation.packets.some((p) => p.text.includes('段落引用')),
        'q_citation 应检出引用与重解析段落',
      );

      // V0–V4 与完整交付状态校验。
      assert.deepEqual(res.validation_run.layer_results, {
        V0: 'passed',
        V1: 'passed',
        V2: 'passed',
        V3: 'passed',
        V4: 'passed',
      });
      assert.equal(res.validation_run.delivery_eligibility, 'complete');
      assert.equal(res.delivery.delivery_status, 'delivered_complete');
      assert.equal(res.delivery.task_status, 'Done');
      assert.ok(res.delivery.recall_boundary_notice.includes('无法事后远程召回'));

      // 重启后确定性重渲染与引用链逐条零错引校验。
      assert.equal(res.inspected_after_restart.rerender_matches_artifact, true);
      assert.equal(res.read_delivered_markdown, res.inspected_after_restart.artifact_markdown);
      const md = res.read_delivered_markdown;

      // 对照 samples/expected-results.md 的关键检查项：
      assert.ok(md.includes('组件甲 2.1') && md.includes('组件乙 1.4'), '须保留版本条件 2.1 与 1.4');
      assert.ok(md.includes('尚未提供') && md.includes('本地 OCR'), '须保留 OCR 能力差异');
      assert.ok(md.includes('不构成整链完全离线验证'), '须明确拒绝宣称完全离线');
      assert.ok(md.includes('未提供吞吐、准确率或硬件基准测试'), '须显式标出性能基准缺口');
      assert.ok(md.includes('【推断】') && md.includes('【有条件建议】'), '须显式区分推断与有条件建议');
      assert.ok(
        md.includes('【信息缺口】') &&
          md.includes('两者的吞吐、准确率或硬件基准如何？') &&
          md.includes('任一组件是否已验证整条系统完全离线？'),
        '须显式展示两项信息缺口',
      );
      assert.equal(
        res.validation_run.critical_question_coverage.find((c) => c.question_id === 'q_perf')?.status,
        'gap',
      );
      assert.equal(
        res.validation_run.critical_question_coverage.find((c) => c.question_id === 'q_offline')?.status,
        'gap',
      );
      assert.ok(!/\d+\s*(QPS|RPS|ms|毫秒|tokens\/s)/i.test(md), '不得编造吞吐或延迟基准数值');

      // 逐条引用可追溯到已保存原文段落（错引数 = 0）。
      const validQuotes = new Set([
        ...STARTER_DOC_A.blocks.map((b) => b.text),
        ...STARTER_DOC_B.blocks.map((b) => b.text),
      ]);
      const resolvedFactAnchors = res.inspected_after_restart.resolved_citations.flatMap((c) => c.anchors);
      assert.equal(resolvedFactAnchors.length, 6, '应精确解析全部 6 条原文段落锚点');
      for (const anc of resolvedFactAnchors) {
        assert.ok(validQuotes.has(anc.quote), `引用原文必须逐字匹配保存段落：${anc.quote}`);
      }
    });
  }

  // 3 次独立运行确定性指纹完全一致（G1 门槛）。
  assert.equal(fingerprints.length, 3);
  assert.deepEqual(fingerprints[1], fingerprints[0], '第 2 次运行确定性指纹须与第 1 次完全一致');
  assert.deepEqual(fingerprints[2], fingerprints[0], '第 3 次运行确定性指纹须与第 1 次完全一致');

  // 额外核验：将 q_perf / q_offline 设为 key 问题时，只能 partial_only → delivered_partial，任务进入 Waiting。
  await withG1Workspace(async (ws) => {
    const partialRes = await runStarterComparisonLoop(ws, { mode: 'partial_with_key_gaps' });
    assert.equal(partialRes.validation_run.delivery_eligibility, 'partial_only');
    assert.equal(partialRes.delivery.delivery_status, 'delivered_partial');
    assert.equal(partialRes.delivery.task_status, 'Waiting');
    const perfCov = partialRes.validation_run.critical_question_coverage.find(
      (c) => c.question_id === 'q_perf',
    );
    const offCov = partialRes.validation_run.critical_question_coverage.find(
      (c) => c.question_id === 'q_offline',
    );
    assert.equal(perfCov?.status, 'gap');
    assert.equal(offCov?.status, 'gap');
  });
});

// ---------------------------------------------------------------------------
// E03：错 quote、越界/孤立代理码点 span、跨项目 ID 拒绝与零无权正文泄漏
// ---------------------------------------------------------------------------

test('G1-E03：错 quote、越界/非法 span 与跨项目 ID 全部拒绝，0 次错误交付且响应不泄漏无权正文', async () => {
  await withG1Workspace(async (ws) => {
    const secretPhrase = 'SECRET_PROJECT_A_EXCLUSIVE_SENTENCE_99182';
    const projA = createProject(ws.db);
    const ctxA = makeG1Context(projA.project_id, { principal_id: 'alice' });
    const corpusA = await createCorpus(ws.db, { project_id: projA.project_id, name: 'A 私密语料' });
    const polA = await registerValidationPolicy(ws.db, ws.objectsRoot, ctxA, {
      validation_policy_id: 'pol_e03_a',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });
    const taskA = await createResearchTask(
      ws.db,
      ws.objectsRoot,
      ctxA,
      { idempotency_key: 'e03-task-a' },
      {
        goal: 'A 项目任务',
        questions: [{ question_id: 'q1', text: 'A 项目问题', is_key: true }],
        corpus_ids: [corpusA.corpus_id],
        as_of: '2026-12-01T00:00:00Z',
        validation_policy_id: polA.validation_policy_id,
        report_template_id: 'tpl_e03',
        budget: G1_DEFAULT_BUDGET,
      },
    );
    const textA = `组件甲 2.1 原文含表情🧪与保密句：${secretPhrase}`;
    const ingA = await ingestBlockDoc(ws, ctxA, taskA.data.task_id, corpusA.corpus_id, 'e03-ing-a', {
      uploadRef: 'e03_a',
      canonicalUri: 'https://fictional.example.invalid/e03/doc-a',
      versionLabel: '2.1',
      text: textA,
    });

    // 1) 错 quote（仅差 1 字）→ ANCHOR_MISMATCH
    await expectRejectCode(
      createEvidenceAnchorService(
        ws.db,
        ws.objectsRoot,
        ctxA,
        { idempotency_key: 'e03-bad-quote' },
        {
          task_id: taskA.data.task_id,
          block_id: ingA.block_ids[0],
          span: { start: 0, end: 7 },
          quote: '组件甲 2.2',
        },
      ),
      ANCHOR_MISMATCH,
    );

    // 2) 越界码点 span → ANCHOR_MISMATCH（注意含 emoji 🧪 时码点数小于 UTF-16 长度）
    const cpLen = [...textA].length;
    assert.ok(textA.length > cpLen, '测试文本应含非 BMP 码点以验证码点语义');
    await expectRejectCode(
      createEvidenceAnchorService(
        ws.db,
        ws.objectsRoot,
        ctxA,
        { idempotency_key: 'e03-oob-span' },
        {
          task_id: taskA.data.task_id,
          block_id: ingA.block_ids[0],
          span: { start: 0, end: cpLen + 1 },
          quote: textA,
        },
      ),
      ANCHOR_MISMATCH,
    );

    // 3) 反向/空 span（start >= end）与含孤立 UTF-16 代理的 quote → 拒绝
    await expectRejectCode(
      createEvidenceAnchorService(
        ws.db,
        ws.objectsRoot,
        ctxA,
        { idempotency_key: 'e03-empty-span' },
        {
          task_id: taskA.data.task_id,
          block_id: ingA.block_ids[0],
          span: { start: 3, end: 3 },
          quote: '',
        },
      ),
      VALIDATION_BLOCKED,
    );
    await expectRejectCode(
      createEvidenceAnchorService(
        ws.db,
        ws.objectsRoot,
        ctxA,
        { idempotency_key: 'e03-lone-surrogate' },
        {
          task_id: taskA.data.task_id,
          block_id: ingA.block_ids[0],
          span: { start: 0, end: 2 },
          quote: '组\uD800',
        },
      ),
      VALIDATION_BLOCKED,
    );

    // 在 A 项目产出一条合法锚点、快照与报告，随后从 B 项目发起跨项目越权访问攻击。
    const ancA = await createEvidenceAnchorService(
      ws.db,
      ws.objectsRoot,
      ctxA,
      { idempotency_key: 'e03-anc-a' },
      { task_id: taskA.data.task_id, block_id: ingA.block_ids[0], span: { start: 0, end: cpLen }, quote: textA },
    );
    const claimA = await proposeClaimService(
      ws.db,
      ws.objectsRoot,
      ctxA,
      { idempotency_key: 'e03-claim-a' },
      {
        task_id: taskA.data.task_id,
        question_id: 'q1',
        kind: 'reported_fact',
        statement: `A 结论：${secretPhrase}`,
        scope: { object: '组件甲', version: '2.1' },
      },
    );
    const linkA = await proposeEvidenceLinkService(
      ws.db,
      ws.objectsRoot,
      ctxA,
      { idempotency_key: 'e03-link-a' },
      { claim_revision_id: claimA.data.claim_revision_id, anchor_ids: [ancA.data.anchor_id], relation: 'supports' },
    );
    const revA = await registerReviewRecordService(
      ws.db,
      ws.objectsRoot,
      ctxA,
      { idempotency_key: 'e03-rev-a' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: linkA.data.evidence_link_revision_id,
        method: 'model',
        judgement: 'passed_model',
        rationale: 'A 项目复核',
        reviewer_build: 'g1-model@1',
      },
    );
    const snapA = await sealSnapshotService(
      ws.db,
      ws.objectsRoot,
      ctxA,
      {
        idempotency_key: 'e03-snap-a',
        expected_revision: taskA.data.control_revision,
        expected_spec_revision: taskA.data.spec_revision,
      },
      {
        task_id: taskA.data.task_id,
        source_version_ids: [ingA.source_version_id],
        parse_revision_ids: [ingA.parse_revision_id],
        claim_revision_ids: [claimA.data.claim_revision_id],
        evidence_link_revision_ids: [linkA.data.evidence_link_revision_id],
        review_record_ids: [revA.data.review.review_id],
        claim_dependency_ids: [],
      },
    );
    const repA = await composeReportService(
      ws.db,
      ws.objectsRoot,
      ctxA,
      { idempotency_key: 'e03-rep-a' },
      {
        snapshot_id: snapA.data.snapshot_id,
        report_template_id: 'tpl_e03',
        report_tree: {
          schema_version: '1.0',
          snapshot_id: snapA.data.snapshot_id,
          nodes: [
            {
              node_id: 'f_a',
              type: 'fact',
              claim_revision_id: claimA.data.claim_revision_id,
              evidence_link_revision_ids: [linkA.data.evidence_link_revision_id],
            },
          ],
        },
      },
    );
    const valAccA = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      ctxA,
      { idempotency_key: 'e03-val-a' },
      { report_revision_id: repA.data.report_revision_id, validation_policy_id: polA.validation_policy_id },
    );
    const valExecA = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctxA,
      operation_id: valAccA.operation_id,
    });

    // 4) 项目 B 注入跨项目 ID（block_id / task_id / anchor_id / snapshot_id / report_revision_id）
    const projB = createProject(ws.db);
    const ctxB = makeG1Context(projB.project_id, { principal_id: 'bob' });
    const corpusB = await createCorpus(ws.db, { project_id: projB.project_id, name: 'B 语料' });
    const polB = await registerValidationPolicy(ws.db, ws.objectsRoot, ctxB, {
      validation_policy_id: 'pol_e03_b',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['qb1'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });
    const taskB = await createResearchTask(
      ws.db,
      ws.objectsRoot,
      ctxB,
      { idempotency_key: 'e03-task-b' },
      {
        goal: 'B 项目任务',
        questions: [{ question_id: 'qb1', text: 'B 问题', is_key: true }],
        corpus_ids: [corpusB.corpus_id],
        as_of: '2026-12-01T00:00:00Z',
        validation_policy_id: polB.validation_policy_id,
        report_template_id: 'tpl_e03',
        budget: G1_DEFAULT_BUDGET,
      },
    );

    const assertNoLeak = (err: Error & { details?: Record<string, unknown> }) => {
      const serialized = `${err.message} ${JSON.stringify(err.details ?? {})}`;
      assert.ok(!serialized.includes(secretPhrase), '错误响应绝不得泄漏跨项目无权正文');
    };

    const errCrossBlock = await expectRejectCode(
      createEvidenceAnchorService(
        ws.db,
        ws.objectsRoot,
        ctxB,
        { idempotency_key: 'e03-cross-block' },
        { task_id: taskB.data.task_id, block_id: ingA.block_ids[0], span: { start: 0, end: 4 }, quote: '组件甲 ' },
      ),
      SCOPE_MISMATCH,
    );
    assertNoLeak(errCrossBlock);

    const errCrossSearch = await expectRejectCode(
      searchEvidenceService(
        ws.db,
        ws.objectsRoot,
        ctxB,
        { idempotency_key: 'e03-cross-search' },
        { task_id: taskA.data.task_id, question_id: 'q1', query: secretPhrase, limit: 5 },
      ),
      VALIDATION_BLOCKED,
    );
    assertNoLeak(errCrossSearch);

    const errCrossInspect = expectThrowCode(
      () =>
        inspectReportRevisionService(ws.db, ws.objectsRoot, ctxB, {
          report_revision_id: repA.data.report_revision_id,
        }),
      VALIDATION_BLOCKED,
    );
    assertNoLeak(errCrossInspect);

    const errCrossDeliver = await expectRejectCode(
      deliverReportService(
        ws.db,
        ws.objectsRoot,
        ctxB,
        { idempotency_key: 'e03-cross-deliver', expected_revision: 0 },
        {
          report_revision_id: repA.data.report_revision_id,
          validation_run_id: valExecA.validation_run.validation_run_id,
        },
      ),
      VALIDATION_BLOCKED,
    );
    assertNoLeak(errCrossDeliver);

    // 确认项目 A 与项目 B 均保持 0 条错误交付。
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`), 0);
  });
});

// ---------------------------------------------------------------------------
// E04：全链路相同 key 重放返回同 ID；同 key 改参数抛 IDEMPOTENCY_CONFLICT
// ---------------------------------------------------------------------------

test('G1-E04：全链路关键写命令幂等重放返回原 ID，同键篡改参数一律抛 IDEMPOTENCY_CONFLICT', async () => {
  await withG1Workspace(async (ws) => {
    const project = createProject(ws.db);
    const ctx = makeG1Context(project.project_id);
    const corpus = await createCorpus(ws.db, { project_id: project.project_id, name: 'E04 语料' });
    const policy = await registerValidationPolicy(ws.db, ws.objectsRoot, ctx, {
      validation_policy_id: 'pol_e04',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });

    // 1) research.create 幂等重放与冲突
    const taskPayload = {
      goal: 'E04 幂等闭环任务',
      questions: [{ question_id: 'q1', text: '组件甲 2.1 是否支持全文检索？', is_key: true }],
      corpus_ids: [corpus.corpus_id],
      as_of: '2026-12-01T00:00:00Z',
      validation_policy_id: policy.validation_policy_id,
      report_template_id: 'tpl_e04',
      budget: G1_DEFAULT_BUDGET,
    };
    const t1 = await createResearchTask(ws.db, ws.objectsRoot, ctx, { idempotency_key: 'e04-task' }, taskPayload);
    const t1Replay = await createResearchTask(ws.db, ws.objectsRoot, ctx, { idempotency_key: 'e04-task' }, taskPayload);
    assert.equal(t1Replay.replayed, true);
    assert.equal(t1Replay.data.task_id, t1.data.task_id);
    assert.equal(t1Replay.operation_id, t1.operation_id);
    await expectRejectCode(
      createResearchTask(
        ws.db,
        ws.objectsRoot,
        ctx,
        { idempotency_key: 'e04-task' },
        { ...taskPayload, goal: '篡改后的任务目标' },
      ),
      IDEMPOTENCY_CONFLICT,
    );

    const ing = await ingestBlockDoc(ws, ctx, t1.data.task_id, corpus.corpus_id, 'e04-ing', {
      uploadRef: 'e04_doc',
      canonicalUri: STARTER_DOC_A.canonical_uri,
      versionLabel: '2.1',
      text: STARTER_DOC_A.blocks[0].text,
    });

    // 2) evidence.search 幂等重放与冲突
    const s1 = await searchEvidenceService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e04-search' },
      { task_id: t1.data.task_id, question_id: 'q1', query: '全文检索', limit: 3 },
    );
    const s1Replay = await searchEvidenceService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e04-search' },
      { task_id: t1.data.task_id, question_id: 'q1', query: '全文检索', limit: 3 },
    );
    assert.equal(s1Replay.replayed, true);
    assert.ok(s1.data.retrieval_id.length > 0);
    assert.equal(s1Replay.data.retrieval_id, s1.data.retrieval_id);
    assert.equal(s1Replay.operation_id, s1.operation_id);
    await expectRejectCode(
      searchEvidenceService(
        ws.db,
        ws.objectsRoot,
        ctx,
        { idempotency_key: 'e04-search' },
        { task_id: t1.data.task_id, question_id: 'q1', query: '不同检索词', limit: 3 },
      ),
      IDEMPOTENCY_CONFLICT,
    );

    // 3) 构建锚点、结论、链接、复核后测 snapshot.seal / report.compose / report.validate / report.deliver 幂等
    const anc = await createEvidenceAnchorService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e04-anc' },
      {
        task_id: t1.data.task_id,
        block_id: ing.block_ids[0],
        span: { start: 0, end: [...STARTER_DOC_A.blocks[0].text].length },
        quote: STARTER_DOC_A.blocks[0].text,
      },
    );
    const claim = await proposeClaimService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e04-claim' },
      {
        task_id: t1.data.task_id,
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '组件甲 2.1 提供全文检索与段落引用。',
        scope: { object: '组件甲', version: '2.1' },
      },
    );
    const link = await proposeEvidenceLinkService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e04-link' },
      { claim_revision_id: claim.data.claim_revision_id, anchor_ids: [anc.data.anchor_id], relation: 'supports' },
    );
    const rev = await registerReviewRecordService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e04-rev' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: link.data.evidence_link_revision_id,
        method: 'model',
        judgement: 'passed_model',
        rationale: '原文直接支撑',
        reviewer_build: 'g1-model@1',
      },
    );

    const snapPayload = {
      task_id: t1.data.task_id,
      source_version_ids: [ing.source_version_id],
      parse_revision_ids: [ing.parse_revision_id],
      claim_revision_ids: [claim.data.claim_revision_id],
      evidence_link_revision_ids: [link.data.evidence_link_revision_id],
      review_record_ids: [rev.data.review.review_id],
      claim_dependency_ids: [],
    };
    const snap1 = await sealSnapshotService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e04-snap', expected_revision: 0, expected_spec_revision: 1 },
      snapPayload,
    );
    const snapReplay = await sealSnapshotService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e04-snap', expected_revision: 0, expected_spec_revision: 1 },
      snapPayload,
    );
    assert.equal(snapReplay.replayed, true);
    assert.equal(snapReplay.data.snapshot_id, snap1.data.snapshot_id);
    await expectRejectCode(
      sealSnapshotService(
        ws.db,
        ws.objectsRoot,
        ctx,
        { idempotency_key: 'e04-snap', expected_revision: 0, expected_spec_revision: 1 },
        { ...snapPayload, review_record_ids: [] },
      ),
      IDEMPOTENCY_CONFLICT,
    );

    const composePayload = {
      snapshot_id: snap1.data.snapshot_id,
      report_template_id: 'tpl_e04',
      report_tree: {
        schema_version: '1.0' as const,
        snapshot_id: snap1.data.snapshot_id,
        nodes: [
          {
            node_id: 'f1',
            type: 'fact' as const,
            claim_revision_id: claim.data.claim_revision_id,
            evidence_link_revision_ids: [link.data.evidence_link_revision_id],
          },
        ],
      },
    };
    const rep1 = await composeReportService(ws.db, ws.objectsRoot, ctx, { idempotency_key: 'e04-rep' }, composePayload);
    const repReplay = await composeReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e04-rep' },
      composePayload,
    );
    assert.equal(repReplay.replayed, true);
    assert.equal(repReplay.data.report_revision_id, rep1.data.report_revision_id);
    await expectRejectCode(
      composeReportService(
        ws.db,
        ws.objectsRoot,
        ctx,
        { idempotency_key: 'e04-rep' },
        { ...composePayload, report_template_id: 'tpl_mutated' },
      ),
      IDEMPOTENCY_CONFLICT,
    );

    const val1 = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e04-val' },
      { report_revision_id: rep1.data.report_revision_id, validation_policy_id: policy.validation_policy_id },
    );
    const valReplay = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e04-val' },
      { report_revision_id: rep1.data.report_revision_id, validation_policy_id: policy.validation_policy_id },
    );
    assert.equal(valReplay.replayed, true);
    assert.equal(valReplay.operation_id, val1.operation_id);
    await expectRejectCode(
      acceptReportValidateService(
        ws.db,
        ws.objectsRoot,
        ctx,
        { idempotency_key: 'e04-val' },
        { report_revision_id: rep1.data.report_revision_id, validation_policy_id: 'pol_other' },
      ),
      IDEMPOTENCY_CONFLICT,
    );

    const valExec = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: val1.operation_id,
    });

    const del1 = await deliverReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e04-del', expected_revision: 0, expected_spec_revision: 1 },
      {
        report_revision_id: rep1.data.report_revision_id,
        validation_run_id: valExec.validation_run.validation_run_id,
      },
    );
    const delReplay = await deliverReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e04-del', expected_revision: 0, expected_spec_revision: 1 },
      {
        report_revision_id: rep1.data.report_revision_id,
        validation_run_id: valExec.validation_run.validation_run_id,
      },
    );
    assert.equal(delReplay.replayed, true);
    assert.equal(delReplay.data.delivery_id, del1.data.delivery_id);
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`), 1);
    await expectRejectCode(
      deliverReportService(
        ws.db,
        ws.objectsRoot,
        ctx,
        { idempotency_key: 'e04-del', expected_revision: 0, expected_spec_revision: 1 },
        {
          report_revision_id: rep1.data.report_revision_id,
          validation_run_id: valExec.validation_run.validation_run_id,
          accept_partial: true,
        },
      ),
      IDEMPOTENCY_CONFLICT,
    );
  });
});

// ---------------------------------------------------------------------------
// E08：验证后变更任务规格、复核记录集、报告树或产物字节 → STALE_VALIDATION / 硬阻断
// ---------------------------------------------------------------------------

test('G1-E08：验证后推进任务规格、新增报告复核、错绑新报告树或篡改产物字节均阻断交付，重新验证后方可交付', async () => {
  await withG1Workspace(async (ws) => {
    const project = createProject(ws.db);
    const ctx = makeG1Context(project.project_id);
    const corpus = await createCorpus(ws.db, { project_id: project.project_id, name: 'E08 语料' });
    const policy = await registerValidationPolicy(ws.db, ws.objectsRoot, ctx, {
      validation_policy_id: 'pol_e08',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });
    const taskRes = await createResearchTask(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e08-task' },
      {
        goal: 'E08 过期验证阻断测试',
        questions: [{ question_id: 'q1', text: '组件甲 2.1 是否支持文本 PDF？', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: '2026-12-01T00:00:00Z',
        validation_policy_id: policy.validation_policy_id,
        report_template_id: 'tpl_e08',
        budget: G1_DEFAULT_BUDGET,
      },
    );
    const taskId = taskRes.data.task_id;
    const ing = await ingestBlockDoc(ws, ctx, taskId, corpus.corpus_id, 'e08-ing', {
      uploadRef: 'e08_doc',
      canonicalUri: STARTER_DOC_A.canonical_uri,
      versionLabel: '2.1',
      text: STARTER_DOC_A.blocks[0].text,
    });
    const anc = await createEvidenceAnchorService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e08-anc' },
      {
        task_id: taskId,
        block_id: ing.block_ids[0],
        span: { start: 0, end: [...STARTER_DOC_A.blocks[0].text].length },
        quote: STARTER_DOC_A.blocks[0].text,
      },
    );
    const claim = await proposeClaimService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e08-claim' },
      {
        task_id: taskId,
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '组件甲 2.1 支持 Markdown 与文本 PDF 导入。',
        scope: { object: '组件甲', version: '2.1' },
      },
    );
    const link = await proposeEvidenceLinkService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e08-link' },
      { claim_revision_id: claim.data.claim_revision_id, anchor_ids: [anc.data.anchor_id], relation: 'supports' },
    );
    const rev = await registerReviewRecordService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e08-rev' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: link.data.evidence_link_revision_id,
        method: 'model',
        judgement: 'passed_model',
        rationale: '支撑',
        reviewer_build: 'g1-model@1',
      },
    );
    const snap1 = await sealSnapshotService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e08-snap1', expected_revision: 0, expected_spec_revision: 1 },
      {
        task_id: taskId,
        source_version_ids: [ing.source_version_id],
        parse_revision_ids: [ing.parse_revision_id],
        claim_revision_ids: [claim.data.claim_revision_id],
        evidence_link_revision_ids: [link.data.evidence_link_revision_id],
        review_record_ids: [rev.data.review.review_id],
        claim_dependency_ids: [],
      },
    );
    const rep1 = await composeReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e08-rep1' },
      {
        snapshot_id: snap1.data.snapshot_id,
        report_template_id: 'tpl_e08',
        report_tree: {
          schema_version: '1.0',
          snapshot_id: snap1.data.snapshot_id,
          nodes: [
            {
              node_id: 'f1',
              type: 'fact',
              claim_revision_id: claim.data.claim_revision_id,
              evidence_link_revision_ids: [link.data.evidence_link_revision_id],
            },
          ],
        },
      },
    );
    const valAcc1 = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e08-val1' },
      { report_revision_id: rep1.data.report_revision_id, validation_policy_id: policy.validation_policy_id },
    );
    const valExec1 = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: valAcc1.operation_id,
    });
    assert.equal(valExec1.validation_run.delivery_eligibility, 'complete');

    // 1) 新编排一份报告树（改动正文节点），拿旧 validation_run_id 尝试交付 → 拒绝，0 交付。
    const rep2 = await composeReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e08-rep2' },
      {
        snapshot_id: snap1.data.snapshot_id,
        report_template_id: 'tpl_e08',
        report_tree: {
          schema_version: '1.0',
          snapshot_id: snap1.data.snapshot_id,
          nodes: [
            { node_id: 'h1', type: 'heading', text: '新增标题导致 ReportTree 变更' },
            {
              node_id: 'f1',
              type: 'fact',
              claim_revision_id: claim.data.claim_revision_id,
              evidence_link_revision_ids: [link.data.evidence_link_revision_id],
            },
          ],
        },
      },
    );
    await expectRejectCode(
      deliverReportService(
        ws.db,
        ws.objectsRoot,
        ctx,
        { idempotency_key: 'e08-del-wrong-tree', expected_revision: 0, expected_spec_revision: 1 },
        {
          report_revision_id: rep2.data.report_revision_id,
          validation_run_id: valExec1.validation_run.validation_run_id,
        },
      ),
      STALE_VALIDATION,
    );

    // 2) 验证后对 rep1 追加一条 report_revision 复核记录 → review_records_set_hash 漂移 → STALE_VALIDATION。
    await registerReviewRecordService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e08-rep1-review-after-val' },
      {
        subject_type: 'report_revision',
        subject_revision_id: rep1.data.report_revision_id,
        method: 'human',
        judgement: 'passed_human',
        rationale: '验证后追加报告复核记录，应触发重验',
        reviewer_build: 'g1-human@1',
      },
    );
    await expectRejectCode(
      deliverReportService(
        ws.db,
        ws.objectsRoot,
        ctx,
        { idempotency_key: 'e08-del-after-rev', expected_revision: 0, expected_spec_revision: 1 },
        {
          report_revision_id: rep1.data.report_revision_id,
          validation_run_id: valExec1.validation_run.validation_run_id,
        },
      ),
      STALE_VALIDATION,
    );

    // 3) 验证后推进任务规格（spec_revision: 1 → 2）→ STALE_VALIDATION。
    const revised = await reviseResearchTask(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e08-revise-spec', expected_revision: 0, expected_spec_revision: 1 },
      {
        task_id: taskId,
        spec_patch: { goal: 'E08 修订后目标（触发旧验证失效）' },
      },
    );
    assert.equal(revised.data.spec_revision, 2);
    await expectRejectCode(
      deliverReportService(
        ws.db,
        ws.objectsRoot,
        ctx,
        {
          idempotency_key: 'e08-del-after-spec',
          expected_revision: revised.data.control_revision,
          expected_spec_revision: revised.data.spec_revision,
        },
        {
          report_revision_id: rep1.data.report_revision_id,
          validation_run_id: valExec1.validation_run.validation_run_id,
        },
      ),
      STALE_VALIDATION,
    );
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`), 0);

    // 4) 针对新任务规格重新封存、编排并重新验证 → 校验新产物篡改阻断后再恢复交付。
    const snap2 = await sealSnapshotService(
      ws.db,
      ws.objectsRoot,
      ctx,
      {
        idempotency_key: 'e08-snap2',
        expected_revision: revised.data.control_revision,
        expected_spec_revision: revised.data.spec_revision,
      },
      {
        task_id: taskId,
        source_version_ids: [ing.source_version_id],
        parse_revision_ids: [ing.parse_revision_id],
        claim_revision_ids: [claim.data.claim_revision_id],
        evidence_link_revision_ids: [link.data.evidence_link_revision_id],
        review_record_ids: [rev.data.review.review_id],
        claim_dependency_ids: [],
      },
    );
    const rep3 = await composeReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e08-rep3' },
      {
        snapshot_id: snap2.data.snapshot_id,
        report_template_id: 'tpl_e08',
        report_tree: {
          schema_version: '1.0',
          snapshot_id: snap2.data.snapshot_id,
          nodes: [
            {
              node_id: 'f1',
              type: 'fact',
              claim_revision_id: claim.data.claim_revision_id,
              evidence_link_revision_ids: [link.data.evidence_link_revision_id],
            },
          ],
        },
      },
    );
    const valAcc3 = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e08-val3' },
      { report_revision_id: rep3.data.report_revision_id, validation_policy_id: policy.validation_policy_id },
    );
    const valExec3 = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: valAcc3.operation_id,
    });
    assert.equal(valExec3.validation_run.delivery_eligibility, 'complete');

    // 验证后篡改磁盘最终产物字节 → 交付阻断（VALIDATION_BLOCKED）；还原原始字节后交付成功。
    const artPath = join(ws.objectsRoot, project.project_id, 'objects', rep3.data.artifact_hash!);
    const originalBytes = fs.readFileSync(artPath);
    fs.writeFileSync(artPath, Buffer.concat([originalBytes, Buffer.from('\n篡改尾部')]));
    await expectRejectCode(
      deliverReportService(
        ws.db,
        ws.objectsRoot,
        ctx,
        {
          idempotency_key: 'e08-del-tampered-bytes',
          expected_revision: revised.data.control_revision,
          expected_spec_revision: revised.data.spec_revision,
        },
        {
          report_revision_id: rep3.data.report_revision_id,
          validation_run_id: valExec3.validation_run.validation_run_id,
        },
      ),
      VALIDATION_BLOCKED,
    );
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`), 0);

    // 还原合法字节并交付 → 成功登记唯一一条交付回执。
    fs.writeFileSync(artPath, originalBytes);
    const delOk = await deliverReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      {
        idempotency_key: 'e08-del-ok',
        expected_revision: revised.data.control_revision,
        expected_spec_revision: revised.data.spec_revision,
      },
      {
        report_revision_id: rep3.data.report_revision_id,
        validation_run_id: valExec3.validation_run.validation_run_id,
      },
    );
    assert.equal(delOk.data.delivery_status, 'delivered_complete');
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`), 1);
  });
});

// ---------------------------------------------------------------------------
// E09：前过滤零 IDF 侧信道、检索中并发撤权、交付后撤权与删源阻断一切重放和读取
// ---------------------------------------------------------------------------

test('G1-E09：授权前过滤零 IDF 侧信道、检索中撤权阻断、交付后快照撤回与删源阻断重放和产物读取', async () => {
  // 1) 验证零 IDF 侧信道：比较无未授权语料基线与存在大量高频未授权语料时的检索分数与候选计数完全一致。
  let baselineScores: number[] = [];
  let baselineTotal = 0;
  await withG1Workspace(async (ws) => {
    const project = createProject(ws.db);
    const adminCtx = makeG1Context(project.project_id, { principal_id: 'admin' });
    const corpusA = await createCorpus(ws.db, { project_id: project.project_id, name: '公开语料 A' });
    const pol = await registerValidationPolicy(ws.db, ws.objectsRoot, adminCtx, {
      validation_policy_id: 'pol_e09_base',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });
    const task = await createResearchTask(
      ws.db,
      ws.objectsRoot,
      adminCtx,
      { idempotency_key: 'e09-base-task' },
      {
        goal: '零侧信道基线',
        questions: [{ question_id: 'q1', text: '检索基准', is_key: true }],
        corpus_ids: [corpusA.corpus_id],
        as_of: '2026-12-01T00:00:00Z',
        validation_policy_id: pol.validation_policy_id,
        report_template_id: 'tpl_e09',
        budget: G1_DEFAULT_BUDGET,
      },
    );
    await ingestBlockDoc(ws, adminCtx, task.data.task_id, corpusA.corpus_id, 'e09-base-a1', {
      uploadRef: 'e09_a1',
      canonicalUri: 'https://fictional.example.invalid/e09/a1',
      versionLabel: '1.0',
      text: '组件甲本地索引与量子校准参数说明。',
    });
    await ingestBlockDoc(ws, adminCtx, task.data.task_id, corpusA.corpus_id, 'e09-base-a2', {
      uploadRef: 'e09_a2',
      canonicalUri: 'https://fictional.example.invalid/e09/a2',
      versionLabel: '1.0',
      text: '组件乙文本解析与段落定位说明。',
    });
    const scopedCtx = makeG1Context(project.project_id, {
      principal_id: 'reader_limited',
      grants: [
        { scope_type: 'task', scope_id: task.data.task_id, actions: ['read', 'write'] },
        { scope_type: 'corpus', scope_id: corpusA.corpus_id, actions: ['read'] },
      ],
    });
    const sr = await searchEvidenceService(
      ws.db,
      ws.objectsRoot,
      scopedCtx,
      { idempotency_key: 'e09-base-s1' },
      { task_id: task.data.task_id, question_id: 'q1', query: '量子校准 本地索引', limit: 5 },
    );
    baselineScores = sr.data.packets.map((p) => p.score);
    baselineTotal = sr.data.allowed_source_version_ids.length;
    assert.ok(baselineScores.length > 0);
    assert.equal(baselineTotal, 2);
  });

  await withG1Workspace(async (ws) => {
    const project = createProject(ws.db);
    const adminCtx = makeG1Context(project.project_id, { principal_id: 'admin' });
    const corpusA = await createCorpus(ws.db, { project_id: project.project_id, name: '公开语料 A' });
    const corpusB = await createCorpus(ws.db, { project_id: project.project_id, name: '机密语料 B' });
    const pol = await registerValidationPolicy(ws.db, ws.objectsRoot, adminCtx, {
      validation_policy_id: 'pol_e09_multi',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });
    const task = await createResearchTask(
      ws.db,
      ws.objectsRoot,
      adminCtx,
      { idempotency_key: 'e09-multi-task' },
      {
        goal: '双语料零侧信道测试',
        questions: [{ question_id: 'q1', text: '检索基准', is_key: true }],
        corpus_ids: [corpusA.corpus_id, corpusB.corpus_id],
        as_of: '2026-12-01T00:00:00Z',
        validation_policy_id: pol.validation_policy_id,
        report_template_id: 'tpl_e09',
        budget: G1_DEFAULT_BUDGET,
      },
    );
    await ingestBlockDoc(ws, adminCtx, task.data.task_id, corpusA.corpus_id, 'e09-multi-a1', {
      uploadRef: 'e09_a1',
      canonicalUri: 'https://fictional.example.invalid/e09/a1',
      versionLabel: '1.0',
      text: '组件甲本地索引与量子校准参数说明。',
    });
    await ingestBlockDoc(ws, adminCtx, task.data.task_id, corpusA.corpus_id, 'e09-multi-a2', {
      uploadRef: 'e09_a2',
      canonicalUri: 'https://fictional.example.invalid/e09/a2',
      versionLabel: '1.0',
      text: '组件乙文本解析与段落定位说明。',
    });
    // 向未授权语料 B 注入 3 份高频命中文档，不应影响语料 A 的任何 BM25 评分或候选总数。
    for (let i = 0; i < 3; i += 1) {
      await ingestBlockDoc(ws, adminCtx, task.data.task_id, corpusB.corpus_id, `e09-multi-b${i}`, {
        uploadRef: `e09_b${i}`,
        canonicalUri: `https://fictional.example.invalid/e09/secret-b-${i}`,
        versionLabel: '1.0',
        text: `机密语料B_${i} 量子校准 量子校准 量子校准 本地索引 SECRET_B_ONLY_${i}`,
      });
    }
    const scopedCtx = makeG1Context(project.project_id, {
      principal_id: 'reader_limited',
      grants: [
        { scope_type: 'task', scope_id: task.data.task_id, actions: ['read', 'write'] },
        { scope_type: 'corpus', scope_id: corpusA.corpus_id, actions: ['read'] },
      ],
    });
    const sr = await searchEvidenceService(
      ws.db,
      ws.objectsRoot,
      scopedCtx,
      { idempotency_key: 'e09-multi-s1' },
      { task_id: task.data.task_id, question_id: 'q1', query: '量子校准 本地索引', limit: 5 },
    );
    assert.deepEqual(
      sr.data.packets.map((p) => p.score),
      baselineScores,
      '未授权语料 B 不得通过 IDF 侧信道影响已授权语料 A 的评分',
    );
    assert.equal(sr.data.allowed_source_version_ids.length, baselineTotal, '获准资料版本计数不得包含未授权语料 B');
    assert.ok(!JSON.stringify(sr.data).includes('SECRET_B_ONLY'), '返回体不得泄漏机密语料 B 正文');
    const recAudit = inspectRetrievalRecordService(ws.db, scopedCtx, {
      retrieval_id: sr.data.retrieval_id,
    });
    assert.equal(recAudit.allowed_source_version_ids.length, baselineTotal);
    assert.equal(recAudit.candidate_results.length, sr.data.packets.length);

    // 2) 检索中并发 policy_epoch 变更（展示前复查钩子）→ ACCESS_REVOKED，不落盘检索记录。
    const beforeRecs = listRetrievalRecordsService(ws.db, scopedCtx, { task_id: task.data.task_id }).length;
    await expectRejectCode(
      searchEvidenceService(
        ws.db,
        ws.objectsRoot,
        scopedCtx,
        { idempotency_key: 'e09-mid-revoke' },
        { task_id: task.data.task_id, question_id: 'q1', query: '量子校准', limit: 5 },
        {
          onBeforeDisplayRecheck() {
            ws.db
              .prepare(`UPDATE project SET policy_epoch = 'epoch-mid-revoked' WHERE project_id = ?`)
              .run(project.project_id);
          },
        },
      ),
      ACCESS_REVOKED,
    );
    const updatedScopedCtx = makeG1Context(project.project_id, {
      principal_id: 'reader_limited',
      policy_epoch: 'epoch-mid-revoked',
      grants: [
        { scope_type: 'task', scope_id: task.data.task_id, actions: ['read', 'write'] },
        { scope_type: 'corpus', scope_id: corpusA.corpus_id, actions: ['read'] },
      ],
    });
    assert.equal(
      listRetrievalRecordsService(ws.db, updatedScopedCtx, { task_id: task.data.task_id }).length,
      beforeRecs,
      '被展示前撤权阻断的检索不得写入 retrieval_record',
    );
  });

  // 3) 交付后撤销快照与推进 policy_epoch：重放交付、读回交付产物、读回报告、重放历史检索一律 ACCESS_REVOKED。
  await withG1Workspace(async (ws) => {
    const res = await runStarterComparisonLoop(ws, { mode: 'complete_with_nonkey_gaps' });
    const ctxOld = makeG1Context(res.project_id, { policy_epoch: 'epoch-0' });

    await revokeSnapshotService(ws.db, ctxOld, {
      snapshot_id: res.snapshot_id,
      reason: 'E09 事后授权撤回测试',
      new_policy_epoch: 'epoch-1-revoked',
    });
    const ctxNew = makeG1Context(res.project_id, { policy_epoch: 'epoch-1-revoked' });

    // 旧 epoch 重放历史检索与历史交付均拒绝 ACCESS_REVOKED。
    await expectRejectCode(
      searchEvidenceService(
        ws.db,
        ws.objectsRoot,
        ctxOld,
        { idempotency_key: 'g1-search-q_import' },
        { task_id: res.task_id, question_id: 'q_import', query: '扫描 PDF OCR 导入', limit: 6 },
      ),
      ACCESS_REVOKED,
    );
    await expectRejectCode(
      deliverReportService(
        ws.db,
        ws.objectsRoot,
        ctxNew,
        { idempotency_key: 'g1-deliver-report', expected_revision: 0, expected_spec_revision: 1 },
        {
          report_revision_id: res.report_revision_id,
          validation_run_id: res.validation_run.validation_run_id,
          accept_partial: false,
        },
      ),
      ACCESS_REVOKED,
    );
    expectThrowCode(
      () => readDeliveredArtifactService(ws.db, ws.objectsRoot, ctxNew, { delivery_id: res.delivery.delivery_id }),
      ACCESS_REVOKED,
    );
    expectThrowCode(
      () =>
        inspectReportRevisionService(ws.db, ws.objectsRoot, ctxNew, {
          report_revision_id: res.report_revision_id,
        }),
      ACCESS_REVOKED,
    );

    // 4) 另一独立闭环测试：不撤销快照、仅将底层资料 content_object 标为 deleted → 读取产物与重放交付亦 ACCESS_REVOKED。
  });

  await withG1Workspace(async (ws) => {
    const res = await runStarterComparisonLoop(ws, { mode: 'complete_with_nonkey_gaps' });
    const ctx = makeG1Context(res.project_id);
    const svRow = ws.db
      .prepare(`SELECT object_id FROM source_version WHERE project_id = ? AND source_version_id = ?`)
      .get(res.project_id, res.source_a_version_id) as { object_id: string };
    ws.db
      .prepare(`UPDATE content_object SET object_state = 'deleted' WHERE project_id = ? AND object_id = ?`)
      .run(res.project_id, svRow.object_id);

    expectThrowCode(
      () => readDeliveredArtifactService(ws.db, ws.objectsRoot, ctx, { delivery_id: res.delivery.delivery_id }),
      ACCESS_REVOKED,
    );
    expectThrowCode(
      () =>
        inspectReportRevisionService(ws.db, ws.objectsRoot, ctx, {
          report_revision_id: res.report_revision_id,
        }),
      ACCESS_REVOKED,
    );
    await expectRejectCode(
      deliverReportService(
        ws.db,
        ws.objectsRoot,
        ctx,
        { idempotency_key: 'g1-deliver-report', expected_revision: 0, expected_spec_revision: 1 },
        {
          report_revision_id: res.report_revision_id,
          validation_run_id: res.validation_run.validation_run_id,
          accept_partial: false,
        },
      ),
      ACCESS_REVOKED,
    );
  });
});

// ---------------------------------------------------------------------------
// E10：V2/V3 not_run 不标 passed、缺关键缺口/禁用阶段交付阻断、reviewed 不降级
// ---------------------------------------------------------------------------

test('G1-E10：V2/V3 not_run 不标 passed、缺关键问题依据阻断且 reviewed 缺人工复核绝不自动降级', async () => {
  await withG1Workspace(async (ws) => {
    const project = createProject(ws.db);
    const ctx = makeG1Context(project.project_id);
    const corpus = await createCorpus(ws.db, { project_id: project.project_id, name: 'E10 语料' });
    const polStrict = await registerValidationPolicy(ws.db, ws.objectsRoot, ctx, {
      validation_policy_id: 'pol_e10_strict',
      policy: 'standard',
      allow_partial_delivery: false,
      key_question_ids: ['q1', 'q2'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });
    const taskRes = await createResearchTask(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e10-task' },
      {
        goal: 'E10 验证门禁测试',
        questions: [
          { question_id: 'q1', text: '组件甲 2.1 导入能力', is_key: true },
          { question_id: 'q2', text: '组件甲 2.1 硬件基准', is_key: true },
        ],
        corpus_ids: [corpus.corpus_id],
        as_of: '2026-12-01T00:00:00Z',
        validation_policy_id: polStrict.validation_policy_id,
        report_template_id: 'tpl_e10',
        budget: G1_DEFAULT_BUDGET,
      },
    );
    const taskId = taskRes.data.task_id;
    const ing = await ingestBlockDoc(ws, ctx, taskId, corpus.corpus_id, 'e10-ing', {
      uploadRef: 'e10_doc',
      canonicalUri: STARTER_DOC_A.canonical_uri,
      versionLabel: '2.1',
      text: STARTER_DOC_A.blocks[0].text,
    });
    const anc = await createEvidenceAnchorService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e10-anc' },
      {
        task_id: taskId,
        block_id: ing.block_ids[0],
        span: { start: 0, end: [...STARTER_DOC_A.blocks[0].text].length },
        quote: STARTER_DOC_A.blocks[0].text,
      },
    );
    const claim = await proposeClaimService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e10-claim' },
      {
        task_id: taskId,
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '组件甲 2.1 支持 Markdown 与文本 PDF 导入。',
        scope: { object: '组件甲', version: '2.1' },
      },
    );
    const link = await proposeEvidenceLinkService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e10-link' },
      { claim_revision_id: claim.data.claim_revision_id, anchor_ids: [anc.data.anchor_id], relation: 'supports' },
    );
    const revModel = await registerReviewRecordService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e10-rev-model' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: link.data.evidence_link_revision_id,
        method: 'model',
        judgement: 'passed_model',
        rationale: '仅模型复核',
        reviewer_build: 'g1-model@1',
      },
    );
    const snap = await sealSnapshotService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e10-snap', expected_revision: 0, expected_spec_revision: 1 },
      {
        task_id: taskId,
        source_version_ids: [ing.source_version_id],
        parse_revision_ids: [ing.parse_revision_id],
        claim_revision_ids: [claim.data.claim_revision_id],
        evidence_link_revision_ids: [link.data.evidence_link_revision_id],
        review_record_ids: [revModel.data.review.review_id],
        claim_dependency_ids: [],
      },
    );
    // 故意省略 q2 的 gap 节点。
    const repNoGap = await composeReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e10-rep-nogap' },
      {
        snapshot_id: snap.data.snapshot_id,
        report_template_id: 'tpl_e10',
        report_tree: {
          schema_version: '1.0',
          snapshot_id: snap.data.snapshot_id,
          nodes: [
            {
              node_id: 'f1',
              type: 'fact',
              claim_revision_id: claim.data.claim_revision_id,
              evidence_link_revision_ids: [link.data.evidence_link_revision_id],
            },
          ],
        },
      },
    );

    // 1) skip V2 与 V3：层结果必须为 'not_run'（绝非 'passed'），且 allow_partial_delivery=false 下为 blocked。
    const valSkipAcc = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e10-val-skip' },
      { report_revision_id: repNoGap.data.report_revision_id, validation_policy_id: polStrict.validation_policy_id },
    );
    const valSkipExec = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: valSkipAcc.operation_id,
      skip_layers: ['V2', 'V3'],
    });
    assert.equal(valSkipExec.validation_run.layer_results.V2, 'not_run');
    assert.equal(valSkipExec.validation_run.layer_results.V3, 'not_run');
    assert.equal(valSkipExec.validation_run.delivery_eligibility, 'blocked');
    await expectRejectCode(
      deliverReportService(
        ws.db,
        ws.objectsRoot,
        ctx,
        { idempotency_key: 'e10-del-skip', expected_revision: 0, expected_spec_revision: 1 },
        {
          report_revision_id: repNoGap.data.report_revision_id,
          validation_run_id: valSkipExec.validation_run.validation_run_id,
          accept_partial: true,
        },
      ),
      VALIDATION_BLOCKED,
    );

    // 2) 完整运行 V0–V4，但关键问题 q2 缺失 gap 节点且 allow_partial_delivery=false → blocked。
    const valMissingGapAcc = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e10-val-missing-gap' },
      { report_revision_id: repNoGap.data.report_revision_id, validation_policy_id: polStrict.validation_policy_id },
    );
    const valMissingGapExec = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: valMissingGapAcc.operation_id,
    });
    assert.equal(valMissingGapExec.validation_run.layer_results.V3, 'failed');
    assert.equal(valMissingGapExec.validation_run.delivery_eligibility, 'blocked');
    await expectRejectCode(
      deliverReportService(
        ws.db,
        ws.objectsRoot,
        ctx,
        { idempotency_key: 'e10-del-missing-gap', expected_revision: 0, expected_spec_revision: 1 },
        {
          report_revision_id: repNoGap.data.report_revision_id,
          validation_run_id: valMissingGapExec.validation_run.validation_run_id,
        },
      ),
      VALIDATION_BLOCKED,
    );

    // 3) reviewed 政策（预先固定 key_claim_revision_ids=[claim]）：仅 model 复核时必须 blocked，绝不降级。
    const polReviewed = await registerValidationPolicy(ws.db, ws.objectsRoot, ctx, {
      validation_policy_id: 'pol_e10_reviewed',
      policy: 'reviewed',
      allow_partial_delivery: true,
      key_question_ids: ['q1'],
      key_claim_revision_ids: [claim.data.claim_revision_id],
      validator_build: 'validator@1',
    });
    const revSpec = await reviseResearchTask(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e10-switch-reviewed', expected_revision: 0, expected_spec_revision: 1 },
      {
        task_id: taskId,
        spec_patch: {
          questions: [{ question_id: 'q1', text: '组件甲 2.1 导入能力', is_key: true }],
          validation_policy_id: polReviewed.validation_policy_id,
        },
      },
    );
    const snapRevNoHuman = await sealSnapshotService(
      ws.db,
      ws.objectsRoot,
      ctx,
      {
        idempotency_key: 'e10-snap-nohuman',
        expected_revision: revSpec.data.control_revision,
        expected_spec_revision: revSpec.data.spec_revision,
      },
      {
        task_id: taskId,
        source_version_ids: [ing.source_version_id],
        parse_revision_ids: [ing.parse_revision_id],
        claim_revision_ids: [claim.data.claim_revision_id],
        evidence_link_revision_ids: [link.data.evidence_link_revision_id],
        review_record_ids: [revModel.data.review.review_id],
        claim_dependency_ids: [],
      },
    );
    const repNoHuman = await composeReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e10-rep-nohuman' },
      {
        snapshot_id: snapRevNoHuman.data.snapshot_id,
        report_template_id: 'tpl_e10',
        report_tree: {
          schema_version: '1.0',
          snapshot_id: snapRevNoHuman.data.snapshot_id,
          nodes: [
            {
              node_id: 'f1',
              type: 'fact',
              claim_revision_id: claim.data.claim_revision_id,
              evidence_link_revision_ids: [link.data.evidence_link_revision_id],
            },
          ],
        },
      },
    );
    const valNoHumanAcc = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e10-val-nohuman' },
      { report_revision_id: repNoHuman.data.report_revision_id, validation_policy_id: polReviewed.validation_policy_id },
    );
    const valNoHumanExec = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: valNoHumanAcc.operation_id,
    });
    assert.equal(valNoHumanExec.validation_run.delivery_eligibility, 'blocked');
    assert.ok(
      valNoHumanExec.validation_run.findings.some((f) => f.code === 'HUMAN_REVIEW_REQUIRED'),
      'reviewed 缺少人工复核必须报 HUMAN_REVIEW_REQUIRED',
    );
    await expectRejectCode(
      deliverReportService(
        ws.db,
        ws.objectsRoot,
        ctx,
        {
          idempotency_key: 'e10-del-nohuman',
          expected_revision: revSpec.data.control_revision,
          expected_spec_revision: revSpec.data.spec_revision,
        },
        {
          report_revision_id: repNoHuman.data.report_revision_id,
          validation_run_id: valNoHumanExec.validation_run.validation_run_id,
          accept_partial: true,
        },
      ),
      VALIDATION_BLOCKED,
    );
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`), 0);

    // 4) 补齐真实人工复核后重新封存/编排/验证 → 允许交付且 review_level='human_reviewed'。
    const revHuman = await registerReviewRecordService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e10-rev-human' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: link.data.evidence_link_revision_id,
        method: 'human',
        judgement: 'passed_human',
        rationale: '人工逐字复核通过',
        reviewer_build: 'g1-human@1',
      },
    );
    const snapHuman = await sealSnapshotService(
      ws.db,
      ws.objectsRoot,
      ctx,
      {
        idempotency_key: 'e10-snap-human',
        expected_revision: revSpec.data.control_revision,
        expected_spec_revision: revSpec.data.spec_revision,
      },
      {
        task_id: taskId,
        source_version_ids: [ing.source_version_id],
        parse_revision_ids: [ing.parse_revision_id],
        claim_revision_ids: [claim.data.claim_revision_id],
        evidence_link_revision_ids: [link.data.evidence_link_revision_id],
        review_record_ids: [revModel.data.review.review_id, revHuman.data.review.review_id],
        claim_dependency_ids: [],
      },
    );
    const repHuman = await composeReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e10-rep-human' },
      {
        snapshot_id: snapHuman.data.snapshot_id,
        report_template_id: 'tpl_e10',
        report_tree: {
          schema_version: '1.0',
          snapshot_id: snapHuman.data.snapshot_id,
          nodes: [
            {
              node_id: 'f1',
              type: 'fact',
              claim_revision_id: claim.data.claim_revision_id,
              evidence_link_revision_ids: [link.data.evidence_link_revision_id],
            },
          ],
        },
      },
    );
    const valHumanAcc = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e10-val-human' },
      { report_revision_id: repHuman.data.report_revision_id, validation_policy_id: polReviewed.validation_policy_id },
    );
    const valHumanExec = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: valHumanAcc.operation_id,
    });
    assert.equal(valHumanExec.validation_run.delivery_eligibility, 'complete');
    const delHuman = await deliverReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      {
        idempotency_key: 'e10-del-human',
        expected_revision: revSpec.data.control_revision,
        expected_spec_revision: revSpec.data.spec_revision,
      },
      {
        report_revision_id: repHuman.data.report_revision_id,
        validation_run_id: valHumanExec.validation_run.validation_run_id,
      },
    );
    assert.equal(delHuman.data.delivery_status, 'delivered_complete');
    assert.equal(delHuman.data.review_level, 'human_reviewed_scoped');
    assert.equal(listDeliveryReceiptsService(ws.db, ctx, { task_id: taskId }).length, 1);
  });
});

// ---------------------------------------------------------------------------
// E11：合法转义 Markdown 特殊字符与防原始 HTML；单字符锚点篡改（V1）与产物删除/破坏（V4）阻断
// ---------------------------------------------------------------------------

test('G1-E11：HTML/特殊字符安全转义且引用精确，单字符锚点篡改被 V1 阻断、产物删除/破坏被 V4 阻断', async () => {
  await withG1Workspace(async (ws) => {
    const project = createProject(ws.db);
    const ctx = makeG1Context(project.project_id);
    const corpus = await createCorpus(ws.db, { project_id: project.project_id, name: 'E11 语料' });
    const policy = await registerValidationPolicy(ws.db, ws.objectsRoot, ctx, {
      validation_policy_id: 'pol_e11',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });
    const taskRes = await createResearchTask(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e11-task' },
      {
        goal: 'E11 渲染安全与产物完整性验证',
        questions: [{ question_id: 'q1', text: '特殊字符与引用转义', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: '2026-12-01T00:00:00Z',
        validation_policy_id: policy.validation_policy_id,
        report_template_id: 'tpl_e11',
        budget: G1_DEFAULT_BUDGET,
      },
    );
    const taskId = taskRes.data.task_id;
    const hostileQuote =
      '原文含 <script>alert("xss")</script>、<img src=x onerror=1>、伪引用 [99] 与表格符 A | B。';
    const ing = await ingestBlockDoc(ws, ctx, taskId, corpus.corpus_id, 'e11-ing', {
      uploadRef: 'e11_doc',
      canonicalUri: 'https://fictional.example.invalid/e11/hostile',
      versionLabel: '2.1',
      text: hostileQuote,
    });
    const anc = await createEvidenceAnchorService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e11-anc' },
      {
        task_id: taskId,
        block_id: ing.block_ids[0],
        span: { start: 0, end: [...hostileQuote].length },
        quote: hostileQuote,
      },
    );
    const claim = await proposeClaimService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e11-claim' },
      {
        task_id: taskId,
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '陈述包含 <script>alert(1)</script>、伪编号 [99] 与管道符 foo | bar 均须安全转义。',
        scope: { object: '组件甲', version: '2.1' },
      },
    );
    const link = await proposeEvidenceLinkService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e11-link' },
      { claim_revision_id: claim.data.claim_revision_id, anchor_ids: [anc.data.anchor_id], relation: 'supports' },
    );
    const rev = await registerReviewRecordService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e11-rev' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: link.data.evidence_link_revision_id,
        method: 'model',
        judgement: 'passed_model',
        rationale: '转义用例复核通过',
        reviewer_build: 'g1-model@1',
      },
    );
    const snap = await sealSnapshotService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e11-snap', expected_revision: 0, expected_spec_revision: 1 },
      {
        task_id: taskId,
        source_version_ids: [ing.source_version_id],
        parse_revision_ids: [ing.parse_revision_id],
        claim_revision_ids: [claim.data.claim_revision_id],
        evidence_link_revision_ids: [link.data.evidence_link_revision_id],
        review_record_ids: [rev.data.review.review_id],
        claim_dependency_ids: [],
      },
    );
    const rep = await composeReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e11-rep' },
      {
        snapshot_id: snap.data.snapshot_id,
        report_template_id: 'tpl_e11',
        report_tree: {
          schema_version: '1.0',
          snapshot_id: snap.data.snapshot_id,
          nodes: [
            {
              node_id: 'f1',
              type: 'fact',
              claim_revision_id: claim.data.claim_revision_id,
              evidence_link_revision_ids: [link.data.evidence_link_revision_id],
            },
            {
              node_id: 't1',
              type: 'table',
              caption: '特殊字符表 <b>安全标题</b>',
              columns: [
                { key: 'k', label: '项' },
                { key: 'v', label: '值' },
              ],
              rows: [
                [
                  { key: 'k', value: '字段 A | B' },
                  {
                    key: 'v',
                    value: '单元格 <img src=x onerror=1> | [99]',
                    claim_revision_id: claim.data.claim_revision_id,
                    evidence_link_revision_ids: [link.data.evidence_link_revision_id],
                  },
                ],
              ],
            },
          ],
        },
      },
    );

    // 1) 合法转义：无原始 HTML 标签、表格管道与伪编号安全转义、保留合法引用 [1] 且 V0–V4 全通过。
    const inspected = inspectReportRevisionService(ws.db, ws.objectsRoot, ctx, {
      report_revision_id: rep.data.report_revision_id,
      verify_rerender: true,
    });
    assert.equal(inspected.rerender_matches_artifact, true);
    const md = inspected.artifact_markdown!;
    assert.ok(!/<script\b/i.test(md), '产物绝不得包含未转义的 <script> 标签');
    assert.ok(!/<img\b/i.test(md), '产物绝不得包含未转义的 <img> 标签');
    assert.ok(md.includes('&lt;script&gt;'), 'HTML 标签应以安全实体转义保留原意');
    assert.ok(md.includes('[1]'), '应保留精确的系统编号引用 [1]');

    const valOkAcc = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e11-val-ok' },
      { report_revision_id: rep.data.report_revision_id, validation_policy_id: policy.validation_policy_id },
    );
    const valOkExec = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: valOkAcc.operation_id,
    });
    assert.deepEqual(valOkExec.validation_run.layer_results, {
      V0: 'passed',
      V1: 'passed',
      V2: 'passed',
      V3: 'passed',
      V4: 'passed',
    });
    assert.equal(valOkExec.validation_run.delivery_eligibility, 'complete');

    // 2) 删除磁盘产物文件 → V4 阻断、交付阻断（0 交付）。
    const artPath = join(ws.objectsRoot, project.project_id, 'objects', rep.data.artifact_hash!);
    const backupArt = fs.readFileSync(artPath);
    fs.unlinkSync(artPath);
    const valMissingAcc = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e11-val-missing-art' },
      { report_revision_id: rep.data.report_revision_id, validation_policy_id: policy.validation_policy_id },
    );
    const valMissingExec = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: valMissingAcc.operation_id,
    });
    assert.equal(valMissingExec.validation_run.layer_results.V4, 'failed');
    assert.equal(valMissingExec.validation_run.delivery_eligibility, 'blocked');
    await expectRejectCode(
      deliverReportService(
        ws.db,
        ws.objectsRoot,
        ctx,
        { idempotency_key: 'e11-del-missing', expected_revision: 0, expected_spec_revision: 1 },
        {
          report_revision_id: rep.data.report_revision_id,
          validation_run_id: valMissingExec.validation_run.validation_run_id,
        },
      ),
      VALIDATION_BLOCKED,
    );

    // 3) 恢复后注入未闭合截断与原始 HTML → V4 阻断。
    fs.writeFileSync(artPath, Buffer.from('# 截断产物\n<script>evil()</script>\n'));
    const valCorruptAcc = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e11-val-corrupt-art' },
      { report_revision_id: rep.data.report_revision_id, validation_policy_id: policy.validation_policy_id },
    );
    const valCorruptExec = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: valCorruptAcc.operation_id,
    });
    assert.equal(valCorruptExec.validation_run.layer_results.V4, 'failed');
    assert.equal(valCorruptExec.validation_run.delivery_eligibility, 'blocked');

    // 4) 恢复产物字节，模拟底层库被外部篡改单字符（仅测试用：临时卸载不可变触发器并改 1 个字符）→ V1 必报 ANCHOR_MISMATCH 阻断。
    fs.writeFileSync(artPath, backupArt);
    ws.db.exec(`DROP TRIGGER IF EXISTS trg_evidence_anchor_immutable`);
    ws.db
      .prepare(`UPDATE evidence_anchor SET quote = ? WHERE project_id = ? AND anchor_id = ?`)
      .run(hostileQuote.replace('伪引用', '改引用'), project.project_id, anc.data.anchor_id);
    const valV1TamperAcc = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e11-val-v1-tamper' },
      { report_revision_id: rep.data.report_revision_id, validation_policy_id: policy.validation_policy_id },
    );
    const valV1TamperExec = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: valV1TamperAcc.operation_id,
    });
    assert.equal(valV1TamperExec.validation_run.layer_results.V1, 'failed');
    assert.ok(valV1TamperExec.validation_run.findings.some((f) => f.code === 'ANCHOR_MISMATCH'));
    assert.equal(valV1TamperExec.validation_run.delivery_eligibility, 'blocked');
    await expectRejectCode(
      deliverReportService(
        ws.db,
        ws.objectsRoot,
        ctx,
        { idempotency_key: 'e11-del-v1-tamper', expected_revision: 0, expected_spec_revision: 1 },
        {
          report_revision_id: rep.data.report_revision_id,
          validation_run_id: valV1TamperExec.validation_run.validation_run_id,
        },
      ),
      VALIDATION_BLOCKED,
    );
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`), 0);
  });
});

// ---------------------------------------------------------------------------
// E13：同源转载独立来源折叠（A12）、真冲突双面呈现（§9.4 形态 2）、版本范围失配（A10）
// ---------------------------------------------------------------------------

test('G1-E13：同源多副本折叠为 1 条独立链路、单结论真冲突经 conflict 节点诚实呈现、版本失配阻断交付', async () => {
  await withG1Workspace(async (ws) => {
    const project = createProject(ws.db);
    const ctx = makeG1Context(project.project_id);
    const corpus = await createCorpus(ws.db, { project_id: project.project_id, name: 'E13 冲突与转载语料' });
    const polStrict = await registerValidationPolicy(ws.db, ws.objectsRoot, ctx, {
      validation_policy_id: 'pol_e13_strict',
      policy: 'standard',
      allow_partial_delivery: false,
      key_question_ids: ['q_conflict'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });
    const taskRes = await createResearchTask(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-task' },
      {
        goal: 'E13 同源转载、冲突呈现与版本适用条件验证',
        questions: [{ question_id: 'q_conflict', text: '组件甲 2.1 是否支持本地重排插件？', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: '2026-12-01T00:00:00Z',
        validation_policy_id: polStrict.validation_policy_id,
        report_template_id: 'tpl_e13',
        budget: G1_DEFAULT_BUDGET,
      },
    );
    const taskId = taskRes.data.task_id;

    // 摄入 3 份资料：S1（原创支持）、S2（同源转载 upstream_source_id=S1.source_id，应折叠为 1 条独立来源链）、S3（独立反证）。
    const tS1 = '虚构发布说明 S1：组件甲 2.1 可通过社区扩展启用本地重排插件。';
    const tS2 = '虚构转载站 S2（转自 S1）：组件甲 2.1 可通过社区扩展启用本地重排插件。';
    const tS3 = '虚构核验记录 S3（独立来源）：组件甲 2.1 官方发行版未内置且不支持本地重排插件。';
    const s1 = await ingestBlockDoc(ws, ctx, taskId, corpus.corpus_id, 'e13-s1', {
      uploadRef: 'e13_s1',
      canonicalUri: 'https://fictional.example.invalid/e13/origin-s1',
      versionLabel: '2.1',
      text: tS1,
    });
    const s2 = await ingestBlockDoc(ws, ctx, taskId, corpus.corpus_id, 'e13-s2', {
      uploadRef: 'e13_s2',
      canonicalUri: 'https://fictional.example.invalid/e13/reprint-s2',
      versionLabel: '2.1',
      text: tS2,
      upstreamSourceId: s1.source_id,
    });
    const s3 = await ingestBlockDoc(ws, ctx, taskId, corpus.corpus_id, 'e13-s3', {
      uploadRef: 'e13_s3',
      canonicalUri: 'https://fictional.example.invalid/e13/independent-s3',
      versionLabel: '2.1',
      text: tS3,
    });

    const anc1 = await createEvidenceAnchorService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-a1' },
      { task_id: taskId, block_id: s1.block_ids[0], span: { start: 0, end: [...tS1].length }, quote: tS1 },
    );
    const anc2 = await createEvidenceAnchorService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-a2' },
      { task_id: taskId, block_id: s2.block_ids[0], span: { start: 0, end: [...tS2].length }, quote: tS2 },
    );
    const anc3 = await createEvidenceAnchorService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-a3' },
      { task_id: taskId, block_id: s3.block_ids[0], span: { start: 0, end: [...tS3].length }, quote: tS3 },
    );

    const cDisputed = await proposeClaimService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-c-disputed' },
      {
        task_id: taskId,
        question_id: 'q_conflict',
        kind: 'reported_fact',
        statement: '关于组件甲 2.1 是否支持本地重排插件，社区说明与官方核验存在直接冲突。',
        scope: { object: '组件甲', version: '2.1', conditions: ['仅限 2.1 版本说明'] },
      },
    );
    const lSup1 = await proposeEvidenceLinkService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-l-sup1' },
      { claim_revision_id: cDisputed.data.claim_revision_id, anchor_ids: [anc1.data.anchor_id], relation: 'supports' },
    );
    const lSup2 = await proposeEvidenceLinkService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-l-sup2' },
      { claim_revision_id: cDisputed.data.claim_revision_id, anchor_ids: [anc2.data.anchor_id], relation: 'supports' },
    );
    const lCon3 = await proposeEvidenceLinkService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-l-con3' },
      {
        claim_revision_id: cDisputed.data.claim_revision_id,
        anchor_ids: [anc3.data.anchor_id],
        relation: 'contradicts',
      },
    );

    const rev1 = await registerReviewRecordService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-r1' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: lSup1.data.evidence_link_revision_id,
        method: 'model',
        judgement: 'passed_model',
        rationale: '原始支持段落核对通过',
        reviewer_build: 'g1-model@1',
      },
    );
    const rev2 = await registerReviewRecordService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-r2' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: lSup2.data.evidence_link_revision_id,
        method: 'model',
        judgement: 'passed_model',
        rationale: '同源转载段落核对通过',
        reviewer_build: 'g1-model@1',
      },
    );
    const rev3 = await registerReviewRecordService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-r3' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: lCon3.data.evidence_link_revision_id,
        method: 'model',
        judgement: 'passed_model',
        rationale: '独立反证段落核对通过',
        reviewer_build: 'g1-model@1',
      },
    );
    assert.equal(rev3.data.recomputed_claim_status?.epistemic_status, 'disputed');

    // 负例 1（A10 版本条件失配）：claim.scope.version='3.0' 锚定 2.1 来源 → 建链即被 SCOPE_MISMATCH 阻断。
    const cWrongVer = await proposeClaimService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-c-wrongver' },
      {
        task_id: taskId,
        question_id: 'q_conflict',
        kind: 'reported_fact',
        statement: '组件甲 3.0 支持本地重排插件（版本越界误标）。',
        scope: { object: '组件甲', version: '3.0' },
      },
    );
    await expectRejectCode(
      proposeEvidenceLinkService(
        ws.db,
        ws.objectsRoot,
        ctx,
        { idempotency_key: 'e13-l-wrongver' },
        { claim_revision_id: cWrongVer.data.claim_revision_id, anchor_ids: [anc1.data.anchor_id], relation: 'supports' },
      ),
      SCOPE_MISMATCH,
    );

    const snap = await sealSnapshotService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-snap', expected_revision: 0, expected_spec_revision: 1 },
      {
        task_id: taskId,
        source_version_ids: [s1.source_version_id, s2.source_version_id, s3.source_version_id],
        parse_revision_ids: [s1.parse_revision_id, s2.parse_revision_id, s3.parse_revision_id],
        claim_revision_ids: [cDisputed.data.claim_revision_id],
        evidence_link_revision_ids: [
          lSup1.data.evidence_link_revision_id,
          lSup2.data.evidence_link_revision_id,
          lCon3.data.evidence_link_revision_id,
        ],
        review_record_ids: [
          rev1.data.review.review_id,
          rev2.data.review.review_id,
          rev3.data.review.review_id,
        ],
        claim_dependency_ids: [],
      },
    );

    // 负例 2：把 disputed 结论偷偷写成 fact 节点 → V2 DISPUTED_CLAIM_AS_FACT 阻断（0 交付）。
    const repHideConflict = await composeReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-rep-hide' },
      {
        snapshot_id: snap.data.snapshot_id,
        report_template_id: 'tpl_e13',
        report_tree: {
          schema_version: '1.0',
          snapshot_id: snap.data.snapshot_id,
          nodes: [
            {
              node_id: 'f_bad',
              type: 'fact',
              claim_revision_id: cDisputed.data.claim_revision_id,
              evidence_link_revision_ids: [lSup1.data.evidence_link_revision_id],
            },
          ],
        },
      },
    );
    const valHideAcc = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-val-hide' },
      { report_revision_id: repHideConflict.data.report_revision_id, validation_policy_id: polStrict.validation_policy_id },
    );
    const valHideExec = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: valHideAcc.operation_id,
    });
    assert.equal(valHideExec.validation_run.delivery_eligibility, 'blocked');
    assert.ok(valHideExec.validation_run.findings.some((f) => f.code === 'DISPUTED_CLAIM_AS_FACT'));
    await expectRejectCode(
      deliverReportService(
        ws.db,
        ws.objectsRoot,
        ctx,
        { idempotency_key: 'e13-del-hide', expected_revision: 0, expected_spec_revision: 1 },
        {
          report_revision_id: repHideConflict.data.report_revision_id,
          validation_run_id: valHideExec.validation_run.validation_run_id,
        },
      ),
      VALIDATION_BLOCKED,
    );
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`), 0);

    // 正例：按 N02 §9.4 形态 2 使用 conflict 节点诚实呈现单结论正反冲突，并验证 A12 同源转载折叠计数。
    const honestTree: ReportTree = {
      schema_version: '1.0',
      snapshot_id: snap.data.snapshot_id,
      nodes: [
        {
          node_id: 'conf_1',
          type: 'conflict',
          claim_revision_ids: [cDisputed.data.claim_revision_id],
          evidence_link_revision_ids: [
            lSup1.data.evidence_link_revision_id,
            lSup2.data.evidence_link_revision_id,
            lCon3.data.evidence_link_revision_id,
          ],
        },
      ],
    };
    const repHonest = await composeReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-rep-honest' },
      {
        snapshot_id: snap.data.snapshot_id,
        report_template_id: 'tpl_e13',
        report_tree: honestTree,
      },
    );
    const valHonestAcc = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-val-honest' },
      { report_revision_id: repHonest.data.report_revision_id, validation_policy_id: polStrict.validation_policy_id },
    );
    const valHonestExec = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: valHonestAcc.operation_id,
    });

    // A12 核验：两条 supports 链接（原创 S1 + 同源转载 S2）必须折叠为 1 条独立支持来源链（绝不夸大为 2）！
    assert.equal(
      valHonestExec.independent_source_chain_counts[cDisputed.data.claim_revision_id],
      1,
      '同源转载 S2 必须与原创 S1 折叠为 1 条独立支持来源链，而非 2 条',
    );
    assert.equal(valHonestExec.validation_run.delivery_eligibility, 'complete');

    const delHonest = await deliverReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e13-del-honest', expected_revision: 0, expected_spec_revision: 1 },
      {
        report_revision_id: repHonest.data.report_revision_id,
        validation_run_id: valHonestExec.validation_run.validation_run_id,
      },
    );
    assert.equal(delHonest.data.delivery_status, 'delivered_complete');
    const deliveredArt = readDeliveredArtifactService(ws.db, ws.objectsRoot, ctx, {
      delivery_id: delHonest.data.delivery_id,
    });
    assert.ok(deliveredArt.artifact_markdown.includes('冲突'), '报告 Markdown 必须显式呈现冲突');
    assert.ok(deliveredArt.artifact_markdown.includes('2.1'), '报告 Markdown 必须保留适用版本条件 2.1');
    assert.ok(deliveredArt.artifact_markdown.includes('仅限 2.1 版本说明'), '报告 Markdown 必须保留适用条件');
    assert.ok(
      deliveredArt.artifact_markdown.includes('独立来源链') && deliveredArt.artifact_markdown.includes('1'),
      '报告 Markdown 必须诚实标注独立来源链数量',
    );
  });
});
