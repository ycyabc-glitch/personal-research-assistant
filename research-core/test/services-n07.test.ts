// N07 有限资料词项检索服务（evidence.search）与权限前过滤/展示前复查验收测试
// 覆盖：E02（预定研究问题精准检出中英混写/版本号/数字单位原文块与确定性排序）、
// E09/D09/A18/A20（无权资料、跨项目资料、已删除资料零暴露且零 IDF 评分侧信道泄漏、
// 展示前并发撤权丢弃或拒返、幂等重放撤权阻断）、E13（支持与反驳双向证据检出与版本/解析筛选）。

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import {
  ACCESS_REVOKED,
  addCorpusSourceVersion,
  BUDGET_EXHAUSTED,
  createCorpus,
  createProject,
  createResearchTask,
  IDEMPOTENCY_CONFLICT,
  ingestSource,
  initializeSchema,
  inspectRetrievalRecordService,
  listRetrievalRecordsService,
  MAX_RETRIEVAL_LIMIT,
  migrateToLatest,
  openDatabase,
  registerValidationPolicy,
  removeCorpusSourceVersion,
  ResearchCoreError,
  RETRIEVAL_CONFIG_VERSION,
  searchEvidenceService,
  sha256Hex,
  tokenizeForRetrieval,
  VALIDATION_BLOCKED,
  type RequestContext,
} from '../src/index.ts';

async function withTempEnv(
  fn: (env: { dir: string; dbPath: string; objectsRoot: string; db: DatabaseSync }) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'pra-n07-test-'));
  const dbPath = join(dir, 'research.db');
  const objectsRoot = join(dir, 'objects');
  const db = openDatabase(dbPath);
  try {
    await initializeSchema(db);
    await migrateToLatest(db, { backupPath: join(dir, 'v1.bak.db') });
    await fn({ dir, dbPath, objectsRoot, db });
  } finally {
    try {
      db.close();
    } catch {
      // ignore cleanup
    }
    rmSync(dir, { recursive: true, force: true });
  }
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
    principal_id: opts.principal_id ?? 'agent_researcher_1',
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
    request_id: opts.request_id ?? 'req_n07',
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

const DEFAULT_BUDGET = {
  max_model_calls: 20,
  max_input_tokens: 50000,
  max_output_tokens: 10000,
  max_source_count: 10,
  max_source_bytes: 5_000_000,
  deadline_at: '2026-12-31T23:59:59.000Z',
};

// ---------------------------------------------------------------------------
// 1. E02：中英混写 / 单双字术语 / 版本号 / 数字单位词项检出 + 确定性 + 审计记录不可变
// ---------------------------------------------------------------------------

test('E02：中英混写、版本号与数字单位精准检出预定原文块；重复检索确定性一致；retrieval_record 不可变且不存正文', async () => {
  // 分词器覆盖单字、双字、版本号与数字单位（v0.2 §5.3）。
  const toks = tokenizeForRetrieval('虚构引擎 Alpha v1.0 峰值内存 256MB 与 3秒 锁');
  assert.ok(toks.includes('alpha'));
  assert.ok(toks.includes('v1.0'));
  assert.ok(toks.includes('1.0'));
  assert.ok(toks.includes('256mb'));
  assert.ok(toks.includes('256'));
  assert.ok(toks.includes('mb'));
  assert.ok(toks.includes('内存'));
  assert.ok(toks.includes('锁'));

  await withTempEnv(async ({ db, objectsRoot }) => {
    const project = createProject(db);
    const adminCtx = makeCtx(project.project_id);
    const corpus = await createCorpus(db, { project_id: project.project_id, name: '虚构引擎公开样例集' });
    const policy = await registerValidationPolicy(db, objectsRoot, adminCtx, {
      validation_policy_id: 'pol_n07_std',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q_arch', 'q_mem', 'q_conflict'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });

    const b0 = '虚构引擎 Alpha v1.0 采用单文件本地索引，无需外部数据库服务。';
    const b1 = '内存规格：虚构引擎 Alpha v1.0 默认缓存上限为 256MB，P99 延迟约 12ms。';
    const b2 = '虚构引擎 Beta v2.0 依赖独立检索守护进程并内置增量同步协议。';

    const src1 = await ingestSource(db, objectsRoot, {
      project_id: project.project_id,
      canonical_uri: 'https://fictional.example.invalid/alpha-v1-manual',
      version_label: '1.0',
      bytes: new TextEncoder().encode(`${b0}\n\n${b1}`),
      media_type: 'text/plain',
      parser_build: 'parser@1',
      normalizer_version: 'norm@1',
      config_hash: sha256Hex('cfg-1'),
      quality: 0.95,
      blocks: [
        {
          ordinal: 0,
          block_type: 'paragraph',
          text: b0,
          locator: { kind: 'text_block', block_ordinal: 0, display_line_start: 1 },
        },
        {
          ordinal: 1,
          block_type: 'paragraph',
          text: b1,
          locator: { kind: 'pdf_page', page_index: 2, display_page_label: '3' },
          // pdf_page 且 source_map=null 自动导出 source_map_incomplete quality_flag
          source_map: null,
        },
      ],
    });
    const src2 = await ingestSource(db, objectsRoot, {
      project_id: project.project_id,
      canonical_uri: 'https://fictional.example.invalid/beta-v2-manual',
      version_label: '2.0',
      bytes: new TextEncoder().encode(b2),
      media_type: 'text/plain',
      parser_build: 'parser@1',
      normalizer_version: 'norm@1',
      config_hash: sha256Hex('cfg-1'),
      quality: 0.93,
      blocks: [
        {
          ordinal: 0,
          block_type: 'paragraph',
          text: b2,
          locator: { kind: 'text_block', block_ordinal: 0 },
          source_map: { quality_flags: ['ocr_text'] },
        },
      ],
    });

    await addCorpusSourceVersion(db, adminCtx, {
      corpus_id: corpus.corpus_id,
      source_version_id: src1.source_version_id,
    });
    await addCorpusSourceVersion(db, adminCtx, {
      corpus_id: corpus.corpus_id,
      source_version_id: src2.source_version_id,
    });

    const taskRes = await createResearchTask(
      db,
      objectsRoot,
      adminCtx,
      { idempotency_key: 'idem-n07-task' },
      {
        goal: '虚构引擎 Alpha 与 Beta 检索基线测试',
        questions: [
          { question_id: 'q_arch', text: 'Alpha v1.0 与 Beta v2.0 部署架构差异是什么？', is_key: true },
          { question_id: 'q_mem', text: 'Alpha v1.0 的 256MB 缓存上限与延迟是多少？', is_key: true },
          { question_id: 'q_conflict', text: '是否存在热重载冲突记录？', is_key: true },
        ],
        corpus_ids: [corpus.corpus_id],
        as_of: null,
        validation_policy_id: policy.validation_policy_id,
        report_template_id: 'tpl_n07',
        budget: DEFAULT_BUDGET,
      },
    );

    // 1) 版本号 + 数字单位查询：精准把含 256MB 与 12ms 的块排在第一位，并带出 quality_flags。
    const memRes1 = await searchEvidenceService(
      db,
      objectsRoot,
      adminCtx,
      { idempotency_key: 'idem-search-mem-1' },
      {
        task_id: taskRes.data.task_id,
        question_id: 'q_mem',
        query: 'Alpha v1.0 256MB 12ms',
        limit: 5,
      },
    );
    assert.equal(memRes1.replayed, false);
    assert.equal(memRes1.data.retrieval_config_version, RETRIEVAL_CONFIG_VERSION);
    assert.equal(memRes1.data.policy_epoch, 'epoch-0');
    assert.ok(memRes1.data.packets.length >= 1);
    assert.equal(memRes1.data.packets[0].block_id, src1.block_ids[1]);
    assert.equal(memRes1.data.packets[0].text, b1);
    assert.deepEqual(memRes1.data.packets[0].quality_flags, ['source_map_incomplete']);

    // 2) 确定性：不同幂等键重复 3 次同查询，排序、block_id 与 score 逐字完全一致。
    const memRes2 = await searchEvidenceService(
      db,
      objectsRoot,
      adminCtx,
      { idempotency_key: 'idem-search-mem-2' },
      {
        task_id: taskRes.data.task_id,
        question_id: 'q_mem',
        query: 'Alpha v1.0 256MB 12ms',
        limit: 5,
      },
    );
    const memRes3 = await searchEvidenceService(
      db,
      objectsRoot,
      adminCtx,
      { idempotency_key: 'idem-search-mem-3' },
      {
        task_id: taskRes.data.task_id,
        question_id: 'q_mem',
        query: 'Alpha v1.0 256MB 12ms',
        limit: 5,
      },
    );
    assert.deepEqual(memRes2.data.packets, memRes1.data.packets);
    assert.deepEqual(memRes3.data.packets, memRes1.data.packets);

    // 3) 检索审计记录落盘、不含正文、可按权查询且受不可变触发器保护。
    const audit = inspectRetrievalRecordService(db, adminCtx, {
      retrieval_id: memRes1.data.retrieval_id,
    });
    assert.equal(audit.task_id, taskRes.data.task_id);
    assert.equal(audit.question_id, 'q_mem');
    assert.equal(audit.candidate_results[0].block_id, src1.block_ids[1]);
    assert.equal('text' in (audit.candidate_results[0] as unknown as Record<string, unknown>), false);
    assert.equal(
      listRetrievalRecordsService(db, adminCtx, { task_id: taskRes.data.task_id }).length,
      3,
    );
    assert.throws(() => {
      db.prepare(`UPDATE retrieval_record SET query = 'tampered' WHERE retrieval_id = ?`).run(
        audit.retrieval_id,
      );
    }, /不可原地修改|immutable/i);

    // 4) 中文双字术语查询命中 Beta 守护进程并保留 ocr_text quality_flag。
    const betaRes = await searchEvidenceService(
      db,
      objectsRoot,
      adminCtx,
      { idempotency_key: 'idem-search-beta' },
      {
        task_id: taskRes.data.task_id,
        question_id: 'q_arch',
        query: '守护进程 增量同步',
        limit: 3,
      },
    );
    assert.equal(betaRes.data.packets[0].block_id, src2.block_ids[0]);
    assert.deepEqual(betaRes.data.packets[0].quality_flags, ['ocr_text']);
  });
});

// ---------------------------------------------------------------------------
// 2. E13：冲突双方原文块同时检出 + A03 多解析修订默认取最新与显式筛选
// ---------------------------------------------------------------------------

test('E13 + A03：冲突问题同时检出支持与反驳独立原文块；多解析修订默认取最新且支持显式 parse_revision_ids 筛选', async () => {
  await withTempEnv(async ({ db, objectsRoot }) => {
    const project = createProject(db);
    const ctx = makeCtx(project.project_id);
    const corpus = await createCorpus(db, { project_id: project.project_id, name: 'E13 冲突样例集' });
    const policy = await registerValidationPolicy(db, objectsRoot, ctx, {
      validation_policy_id: 'pol_e13',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q_hot'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });

    const supV1 = '旧解析稿：虚构引擎 Alpha 热重载支持零停机。';
    const supV2 = '新解析稿：虚构引擎 Alpha 在单机窗口下支持零停机热重载索引。';
    const conText = '独立复现报告：虚构引擎 Alpha 在写入峰值执行热重载索引会产生 3秒 只读锁。';
    const rawBytes = new TextEncoder().encode(supV2);

    // 同一份内容先用 parser@1 解析，再用 parser@2 重解析（A03：同 source_version_id，两个 parse_revision_id）。
    const parse1 = await ingestSource(db, objectsRoot, {
      project_id: project.project_id,
      canonical_uri: 'https://fictional.example.invalid/hot-doc',
      version_label: '1.0',
      bytes: rawBytes,
      media_type: 'text/plain',
      parser_build: 'parser@1',
      normalizer_version: 'norm@1',
      config_hash: sha256Hex('p1'),
      quality: 0.9,
      blocks: [{ ordinal: 0, block_type: 'paragraph', text: supV1, locator: { kind: 'text_block', block_ordinal: 0 } }],
    });
    const parse2 = await ingestSource(db, objectsRoot, {
      project_id: project.project_id,
      canonical_uri: 'https://fictional.example.invalid/hot-doc',
      version_label: '1.0',
      bytes: rawBytes,
      media_type: 'text/plain',
      parser_build: 'parser@2',
      normalizer_version: 'norm@2',
      config_hash: sha256Hex('p2'),
      quality: 0.96,
      blocks: [{ ordinal: 0, block_type: 'paragraph', text: supV2, locator: { kind: 'text_block', block_ordinal: 0 } }],
    });
    assert.equal(parse1.source_version_id, parse2.source_version_id);
    assert.notEqual(parse1.parse_revision_id, parse2.parse_revision_id);

    const counter = await ingestSource(db, objectsRoot, {
      project_id: project.project_id,
      canonical_uri: 'https://fictional-audit.example.invalid/hot-audit',
      version_label: '1.0',
      bytes: new TextEncoder().encode(conText),
      media_type: 'text/plain',
      parser_build: 'parser@2',
      normalizer_version: 'norm@2',
      config_hash: sha256Hex('p2'),
      quality: 0.95,
      blocks: [{ ordinal: 0, block_type: 'paragraph', text: conText, locator: { kind: 'text_block', block_ordinal: 0 } }],
    });

    await addCorpusSourceVersion(db, ctx, { corpus_id: corpus.corpus_id, source_version_id: parse2.source_version_id });
    await addCorpusSourceVersion(db, ctx, { corpus_id: corpus.corpus_id, source_version_id: counter.source_version_id });

    const taskRes = await createResearchTask(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-e13-task' },
      {
        goal: '核查热重载索引冲突证据',
        questions: [{ question_id: 'q_hot', text: '热重载索引是否存在写锁冲突？', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: null,
        validation_policy_id: policy.validation_policy_id,
        report_template_id: 'tpl_e13',
        budget: DEFAULT_BUDGET,
      },
    );

    // 默认检索：每个 source_version 只取最新 parse_revision（parse2，不重复返回旧 parse1），同时检出正反双方。
    const res = await searchEvidenceService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-e13-search' },
      { task_id: taskRes.data.task_id, question_id: 'q_hot', query: '热重载索引', limit: 10 },
    );
    assert.equal(res.data.packets.length, 2);
    const returnedParseIds = res.data.packets.map((p) => p.parse_revision_id);
    assert.ok(returnedParseIds.includes(parse2.parse_revision_id));
    assert.ok(returnedParseIds.includes(counter.parse_revision_id));
    assert.ok(!returnedParseIds.includes(parse1.parse_revision_id));

    // 显式指定旧 parse_revision_id → 仅返回旧解析块。
    const oldParseRes = await searchEvidenceService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-e13-old-parse' },
      {
        task_id: taskRes.data.task_id,
        question_id: 'q_hot',
        query: '旧解析稿 零停机',
        limit: 5,
        source_version_ids: [parse1.source_version_id],
        parse_revision_ids: [parse1.parse_revision_id],
      },
    );
    assert.equal(oldParseRes.data.packets.length, 1);
    assert.equal(oldParseRes.data.packets[0].parse_revision_id, parse1.parse_revision_id);
  });
});

// ---------------------------------------------------------------------------
// 3. E09 / D09 / A18 / A20：无权/跨项目/已删除资料零泄漏（含零 IDF 侧信道）+ 展示前复查 + 幂等重放阻断
// ---------------------------------------------------------------------------

test('E09/D09/A18/A20：无权、跨项目与已删资料不暴露正文/计数/评分且不影响授权 IDF；展示前并发撤权与重放均拦截', async () => {
  await withTempEnv(async ({ db, objectsRoot }) => {
    const projectA = createProject(db);
    const projectB = createProject(db);
    const adminA = makeCtx(projectA.project_id);
    const adminB = makeCtx(projectB.project_id);

    const publicCorpus = await createCorpus(db, { project_id: projectA.project_id, name: '公开资料集' });
    const secretCorpus = await createCorpus(db, { project_id: projectA.project_id, name: '受限机密资料集' });
    const otherProjCorpus = await createCorpus(db, { project_id: projectB.project_id, name: '项目 B 资料集' });

    const policyA = await registerValidationPolicy(db, objectsRoot, adminA, {
      validation_policy_id: 'pol_e09_ret',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q_sec'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });

    const pubText = '公开说明：虚构方案 Delta 使用本地索引进行离线查询。';
    const deletedText = '已删材料：虚构方案 Delta 绝密参数本地索引离线查询。';
    const secretText = '机密材料：虚构方案 Delta 内部密钥本地索引离线查询。';
    const crossProjectText = '项目 B 材料：虚构方案 Delta 跨项目本地索引离线查询。';

    const pubSrc = await ingestSource(db, objectsRoot, {
      project_id: projectA.project_id,
      canonical_uri: 'https://fictional.example.invalid/delta-public',
      bytes: new TextEncoder().encode(pubText),
      media_type: 'text/plain',
      parser_build: 'parser@1',
      normalizer_version: 'norm@1',
      config_hash: sha256Hex('cfg'),
      quality: 0.95,
      blocks: [{ ordinal: 0, block_type: 'paragraph', text: pubText, locator: { kind: 'text_block', block_ordinal: 0 } }],
    });
    const delSrc = await ingestSource(db, objectsRoot, {
      project_id: projectA.project_id,
      canonical_uri: 'https://fictional.example.invalid/delta-deleted',
      bytes: new TextEncoder().encode(deletedText),
      media_type: 'text/plain',
      parser_build: 'parser@1',
      normalizer_version: 'norm@1',
      config_hash: sha256Hex('cfg'),
      quality: 0.95,
      blocks: [{ ordinal: 0, block_type: 'paragraph', text: deletedText, locator: { kind: 'text_block', block_ordinal: 0 } }],
    });
    const secSrc = await ingestSource(db, objectsRoot, {
      project_id: projectA.project_id,
      canonical_uri: 'https://fictional.example.invalid/delta-secret',
      bytes: new TextEncoder().encode(secretText),
      media_type: 'text/plain',
      parser_build: 'parser@1',
      normalizer_version: 'norm@1',
      config_hash: sha256Hex('cfg'),
      quality: 0.95,
      blocks: [{ ordinal: 0, block_type: 'paragraph', text: secretText, locator: { kind: 'text_block', block_ordinal: 0 } }],
    });
    const crossSrc = await ingestSource(db, objectsRoot, {
      project_id: projectB.project_id,
      canonical_uri: 'https://fictional.example.invalid/delta-cross-project',
      bytes: new TextEncoder().encode(crossProjectText),
      media_type: 'text/plain',
      parser_build: 'parser@1',
      normalizer_version: 'norm@1',
      config_hash: sha256Hex('cfg'),
      quality: 0.95,
      blocks: [{ ordinal: 0, block_type: 'paragraph', text: crossProjectText, locator: { kind: 'text_block', block_ordinal: 0 } }],
    });

    await addCorpusSourceVersion(db, adminA, { corpus_id: publicCorpus.corpus_id, source_version_id: pubSrc.source_version_id });
    await addCorpusSourceVersion(db, adminA, { corpus_id: publicCorpus.corpus_id, source_version_id: delSrc.source_version_id });
    await addCorpusSourceVersion(db, adminA, { corpus_id: secretCorpus.corpus_id, source_version_id: secSrc.source_version_id });
    await addCorpusSourceVersion(db, adminB, { corpus_id: otherProjCorpus.corpus_id, source_version_id: crossSrc.source_version_id });

    // 将 delSrc 标记为 deleted（D09）。
    db.prepare(`UPDATE content_object SET object_state = 'deleted' WHERE project_id = ? AND object_id = ?`).run(
      projectA.project_id,
      delSrc.object_id,
    );

    // 任务挂接公开集与受限集，但受限用户 scopedCtx 仅对 publicCorpus 与 task 有读权，无 secretCorpus 读权。
    const taskRes = await createResearchTask(
      db,
      objectsRoot,
      adminA,
      { idempotency_key: 'idem-e09-ret-task' },
      {
        goal: '验证检索权限隔离',
        questions: [{ question_id: 'q_sec', text: 'Delta 本地索引方案是什么？', is_key: true }],
        corpus_ids: [publicCorpus.corpus_id, secretCorpus.corpus_id],
        as_of: null,
        validation_policy_id: policyA.validation_policy_id,
        report_template_id: 'tpl_e09',
        budget: DEFAULT_BUDGET,
      },
    );
    const taskId = taskRes.data.task_id;

    const scopedCtx = makeCtx(projectA.project_id, {
      principal_id: 'limited_user',
      grants: [
        { scope_type: 'task', scope_id: taskId, actions: ['read', 'write'] },
        { scope_type: 'corpus', scope_id: publicCorpus.corpus_id, actions: ['read'] },
      ],
    });

    // 1) 权限前过滤：只命中 pubSrc，绝不返回 secretCorpus、deleted 或 projectB 内容；且记录仅含 pubSrc。
    const scopedRes = await searchEvidenceService(
      db,
      objectsRoot,
      scopedCtx,
      { idempotency_key: 'idem-scoped-search-1' },
      { task_id: taskId, question_id: 'q_sec', query: 'Delta 本地索引 离线查询', limit: 10 },
    );
    assert.deepEqual(scopedRes.data.allowed_source_version_ids, [pubSrc.source_version_id]);
    assert.equal(scopedRes.data.packets.length, 1);
    assert.equal(scopedRes.data.packets[0].source_version_id, pubSrc.source_version_id);
    assert.ok(!JSON.stringify(scopedRes.data).includes('内部密钥'));
    assert.ok(!JSON.stringify(scopedRes.data).includes('绝密参数'));
    assert.ok(!JSON.stringify(scopedRes.data).includes('跨项目'));

    // 2) 零 IDF 评分侧信道验证：再往 secretCorpus 塞入 3 份高词频机密文档，scopedCtx 对 pubSrc 的评分必须一丝不变！
    for (let i = 0; i < 3; i += 1) {
      const extraSec = await ingestSource(db, objectsRoot, {
        project_id: projectA.project_id,
        canonical_uri: `https://fictional.example.invalid/delta-secret-extra-${i}`,
        bytes: new TextEncoder().encode(`额外机密 ${i}：Delta 本地索引 离线查询 Delta 本地索引`),
        media_type: 'text/plain',
        parser_build: 'parser@1',
        normalizer_version: 'norm@1',
        config_hash: sha256Hex('cfg'),
        quality: 0.95,
        blocks: [
          {
            ordinal: 0,
            block_type: 'paragraph',
            text: `额外机密 ${i}：Delta 本地索引 离线查询 Delta 本地索引`,
            locator: { kind: 'text_block', block_ordinal: 0 },
          },
        ],
      });
      await addCorpusSourceVersion(db, adminA, {
        corpus_id: secretCorpus.corpus_id,
        source_version_id: extraSec.source_version_id,
      });
    }
    const scopedResAfter = await searchEvidenceService(
      db,
      objectsRoot,
      scopedCtx,
      { idempotency_key: 'idem-scoped-search-2' },
      { task_id: taskId, question_id: 'q_sec', query: 'Delta 本地索引 离线查询', limit: 10 },
    );
    assert.equal(scopedResAfter.data.packets[0].score, scopedRes.data.packets[0].score);

    // 3) 显式注入无权/已删/跨项目 source_version_id 或 parse_revision_id → 统一不透明拒返 ACCESS_REVOKED。
    for (const forbiddenSv of [secSrc.source_version_id, delSrc.source_version_id, crossSrc.source_version_id]) {
      await rejectsCode(
        searchEvidenceService(
          db,
          objectsRoot,
          scopedCtx,
          { idempotency_key: `idem-forbid-${forbiddenSv}` },
          {
            task_id: taskId,
            question_id: 'q_sec',
            query: 'Delta',
            limit: 5,
            source_version_ids: [forbiddenSv],
          },
        ),
        ACCESS_REVOKED,
        'source_version_not_authorized',
      );
    }
    await rejectsCode(
      searchEvidenceService(
        db,
        objectsRoot,
        scopedCtx,
        { idempotency_key: 'idem-forbid-parse' },
        {
          task_id: taskId,
          question_id: 'q_sec',
          query: 'Delta',
          limit: 5,
          parse_revision_ids: [secSrc.parse_revision_id],
        },
      ),
      ACCESS_REVOKED,
      'parse_revision_not_authorized',
    );

    // 4) 无任何资料集读权 → ACCESS_REVOKED。
    const noCorpusCtx = makeCtx(projectA.project_id, {
      principal_id: 'revoked_user',
      grants: [{ scope_type: 'task', scope_id: taskId, actions: ['read', 'write'] }],
    });
    await rejectsCode(
      searchEvidenceService(
        db,
        objectsRoot,
        noCorpusCtx,
        { idempotency_key: 'idem-no-corpus' },
        { task_id: taskId, question_id: 'q_sec', query: 'Delta', limit: 5 },
      ),
      ACCESS_REVOKED,
      'missing_corpus_read_grant',
    );

    // 5) 展示前复查场景 A：打分完成后、展示落盘前将 pubSrc 移出资料集 → 候选被丢弃，零暴露！
    const midRevokeRes = await searchEvidenceService(
      db,
      objectsRoot,
      scopedCtx,
      { idempotency_key: 'idem-mid-remove' },
      { task_id: taskId, question_id: 'q_sec', query: 'Delta 本地索引', limit: 5 },
      {
        onBeforeDisplayRecheck: async () => {
          await removeCorpusSourceVersion(db, adminA, {
            corpus_id: publicCorpus.corpus_id,
            source_version_id: pubSrc.source_version_id,
          });
        },
      },
    );
    assert.equal(midRevokeRes.data.packets.length, 0);
    assert.deepEqual(midRevokeRes.data.allowed_source_version_ids, []);

    // 6) E09 幂等重放阻断：pubSrc 已移出资料集，按原幂等键 idem-scoped-search-1 重放必须报 ACCESS_REVOKED！
    await rejectsCode(
      searchEvidenceService(
        db,
        objectsRoot,
        scopedCtx,
        { idempotency_key: 'idem-scoped-search-1' },
        { task_id: taskId, question_id: 'q_sec', query: 'Delta 本地索引 离线查询', limit: 10 },
      ),
      ACCESS_REVOKED,
      'revoked_source_in_replay',
    );

    // 恢复 pubSrc 至 publicCorpus 以测展示前 policy_epoch 推进。
    await addCorpusSourceVersion(db, adminA, {
      corpus_id: publicCorpus.corpus_id,
      source_version_id: pubSrc.source_version_id,
    });

    // 7) 展示前复查场景 B：打分完成后、落盘前 project.policy_epoch 前进 → 立刻拒返 ACCESS_REVOKED！
    await rejectsCode(
      searchEvidenceService(
        db,
        objectsRoot,
        scopedCtx,
        { idempotency_key: 'idem-mid-epoch' },
        { task_id: taskId, question_id: 'q_sec', query: 'Delta 本地索引', limit: 5 },
        {
          onBeforeDisplayRecheck: () => {
            db.prepare(`UPDATE project SET policy_epoch = 'epoch-1' WHERE project_id = ?`).run(
              projectA.project_id,
            );
          },
        },
      ),
      ACCESS_REVOKED,
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Schema 严检、limit 政策上限、问题归属、墙钟预算与同键异义
// ---------------------------------------------------------------------------

test('evidence.search：拒绝未知字段、超政策上限 limit、非法问题 ID、超墙钟截止时间与同键异义', async () => {
  await withTempEnv(async ({ db, objectsRoot }) => {
    const project = createProject(db);
    const ctx = makeCtx(project.project_id);
    const corpus = await createCorpus(db, { project_id: project.project_id, name: '边界样例集' });
    const policy = await registerValidationPolicy(db, objectsRoot, ctx, {
      validation_policy_id: 'pol_bound',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });

    const src = await ingestSource(db, objectsRoot, {
      project_id: project.project_id,
      canonical_uri: 'https://fictional.example.invalid/bound-doc',
      bytes: new TextEncoder().encode('样例内容 Alpha。'),
      media_type: 'text/plain',
      parser_build: 'parser@1',
      normalizer_version: 'norm@1',
      config_hash: sha256Hex('cfg'),
      quality: 0.9,
      blocks: [{ ordinal: 0, block_type: 'paragraph', text: '样例内容 Alpha。', locator: { kind: 'text_block', block_ordinal: 0 } }],
    });
    await addCorpusSourceVersion(db, ctx, { corpus_id: corpus.corpus_id, source_version_id: src.source_version_id });

    const taskRes = await createResearchTask(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-bound-task' },
      {
        goal: '边界校验任务',
        questions: [{ question_id: 'q1', text: '问题 1', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: null,
        validation_policy_id: policy.validation_policy_id,
        report_template_id: 'tpl_b',
        budget: DEFAULT_BUDGET,
      },
    );

    // 偷渡未声明字段 project_id（additionalProperties: false）
    await rejectsCode(
      searchEvidenceService(
        db,
        objectsRoot,
        ctx,
        { idempotency_key: 'idem-extra-field' },
        {
          task_id: taskRes.data.task_id,
          question_id: 'q1',
          query: 'Alpha',
          limit: 5,
          project_id: 'prj_forged',
        } as unknown as Parameters<typeof searchEvidenceService>[4],
      ),
      VALIDATION_BLOCKED,
      'schema_validation_failed',
    );

    // 空 source_version_ids 筛选数组（minItems: 1）
    await rejectsCode(
      searchEvidenceService(
        db,
        objectsRoot,
        ctx,
        { idempotency_key: 'idem-empty-sv-filter' },
        {
          task_id: taskRes.data.task_id,
          question_id: 'q1',
          query: 'Alpha',
          limit: 5,
          source_version_ids: [],
        },
      ),
      VALIDATION_BLOCKED,
      'schema_validation_failed',
    );

    // 超出政策上限 MAX_RETRIEVAL_LIMIT
    await rejectsCode(
      searchEvidenceService(
        db,
        objectsRoot,
        ctx,
        { idempotency_key: 'idem-limit-high' },
        {
          task_id: taskRes.data.task_id,
          question_id: 'q1',
          query: 'Alpha',
          limit: MAX_RETRIEVAL_LIMIT + 1,
        },
      ),
      VALIDATION_BLOCKED,
      'limit_exceeded',
    );

    // 未知 question_id
    await rejectsCode(
      searchEvidenceService(
        db,
        objectsRoot,
        ctx,
        { idempotency_key: 'idem-bad-q' },
        { task_id: taskRes.data.task_id, question_id: 'q_not_in_task', query: 'Alpha', limit: 5 },
      ),
      VALIDATION_BLOCKED,
      'question_not_in_task',
    );

    // 同键同义重放成功，同键异义 → IDEMPOTENCY_CONFLICT
    const ok1 = await searchEvidenceService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-dup-q' },
      { task_id: taskRes.data.task_id, question_id: 'q1', query: 'Alpha', limit: 5 },
    );
    const okReplay = await searchEvidenceService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-dup-q' },
      { task_id: taskRes.data.task_id, question_id: 'q1', query: 'Alpha', limit: 5 },
    );
    assert.equal(okReplay.replayed, true);
    assert.equal(okReplay.data.retrieval_id, ok1.data.retrieval_id);

    await rejectsCode(
      searchEvidenceService(
        db,
        objectsRoot,
        ctx,
        { idempotency_key: 'idem-dup-q' },
        { task_id: taskRes.data.task_id, question_id: 'q1', query: 'Beta', limit: 5 },
      ),
      IDEMPOTENCY_CONFLICT,
    );

    // 已过墙钟截止时间的任务 → BUDGET_EXHAUSTED
    const expiredTask = await createResearchTask(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-expired-task' },
      {
        goal: '过期任务',
        questions: [{ question_id: 'q1', text: '问题 1', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: null,
        validation_policy_id: policy.validation_policy_id,
        report_template_id: 'tpl_b',
        budget: { ...DEFAULT_BUDGET, deadline_at: '2020-01-01T00:00:00.000Z' },
      },
    );
    await rejectsCode(
      searchEvidenceService(
        db,
        objectsRoot,
        ctx,
        { idempotency_key: 'idem-expired-search' },
        { task_id: expiredTask.data.task_id, question_id: 'q1', query: 'Alpha', limit: 5 },
      ),
      BUDGET_EXHAUSTED,
      'deadline_exceeded',
    );
  });
});
