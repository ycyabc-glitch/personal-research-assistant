// N04 操作编排与恢复验收测试（docs/contracts/research-loop.md §1–§7；
// 覆盖 E04、E05-A/E05-B 真实进程退出恢复、E06 旧代次拒绝与取消结算、
// E07 结果未知核对、E12 预算/墙钟与未结算占用、单进程独占调度权）。

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

import type { DatabaseSync } from 'node:sqlite';

import {
  ACCESS_REVOKED,
  BUDGET_EXHAUSTED,
  IDEMPOTENCY_CONFLICT,
  PARSE_QUALITY_LOW,
  RESULT_UNKNOWN,
  REVISION_CONFLICT,
  ResearchCoreError,
  SingleProcessRunner,
  VALIDATION_BLOCKED,
  acceptSourceIngestService,
  cancelResearchTaskService,
  createCorpus,
  createProject,
  createResearchTask,
  initializeSchema,
  inspectOperationService,
  inspectResearchTask,
  loadLatestOperationAttemptRow,
  loadOperationAttemptRow,
  migrateToLatest,
  openDatabase,
  pauseResearchTaskService,
  registerValidationPolicy,
  resumeResearchTaskService,
  reviseResearchTask,
  type RequestContext,
  type SourceIngestProvider,
  type TaskBudgetSpec,
} from '../src/index.ts';

const CORE_INDEX_URL = pathToFileURL(path.resolve(import.meta.dirname, '../src/index.ts')).href;

interface TestWorkspace {
  dir: string;
  dbPath: string;
  objectsRoot: string;
  lockFilePath: string;
  db: DatabaseSync;
  projectId: string;
  corpusId: string;
  policyId: string;
  ctx: RequestContext;
}

function makeContext(
  projectId: string,
  overrides: Partial<RequestContext> = {},
): RequestContext {
  return {
    principal_id: 'svc-orchestrator',
    principal_kind: 'service',
    project_id: projectId,
    grants: [
      {
        scope_type: 'project',
        scope_id: projectId,
        actions: ['read', 'write', 'ingest', 'deliver', 'admin'],
      },
    ],
    policy_epoch: 'epoch-0',
    request_id: `req_${Math.random().toString(36).slice(2)}`,
    ...overrides,
  };
}

async function withWorkspace(
  fn: (ws: TestWorkspace) => Promise<void>,
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pra-n04-'));
  const dbPath = path.join(dir, 'research.db');
  const objectsRoot = path.join(dir, 'objects');
  const lockFilePath = path.join(dir, 'runner.lock');
  const db = openDatabase(dbPath);
  try {
    await initializeSchema(db);
    await migrateToLatest(db, { backupPath: path.join(dir, 'research.v1.bak.db') });
    const project = createProject(db, { policy_epoch: 'epoch-0' });
    const corpus = await createCorpus(db, { project_id: project.project_id, name: 'N04 模拟资料集' });
    const ctx = makeContext(project.project_id);
    const policy = await registerValidationPolicy(db, objectsRoot, ctx, {
      policy: 'standard',
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      allow_partial_delivery: true,
      validator_build: 'val@1.0.0',
    });
    await fn({
      dir,
      dbPath,
      objectsRoot,
      lockFilePath,
      db,
      projectId: project.project_id,
      corpusId: corpus.corpus_id,
      policyId: policy.validation_policy_id,
      ctx,
    });
  } finally {
    try {
      db.close();
    } catch {
      // 忽略已关闭连接
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

async function createSampleTask(
  ws: TestWorkspace,
  budgetOverrides: Partial<TaskBudgetSpec> = {},
  idempotencyKey = 'create-task-1',
): Promise<string> {
  const created = await createResearchTask(
    ws.db,
    ws.objectsRoot,
    ws.ctx,
    { idempotency_key: idempotencyKey },
    {
      goal: '比较虚构工具甲与工具乙的检索与离线特性（公开模拟样例）',
      questions: [{ question_id: 'q1', text: '两者是否支持本地索引？', is_key: true }],
      corpus_ids: [ws.corpusId],
      as_of: '2026-12-01T00:00:00.000Z',
      validation_policy_id: ws.policyId,
      report_template_id: 'tpl-comparison-v1',
      budget: {
        max_model_calls: 10,
        max_input_tokens: 10000,
        max_output_tokens: 5000,
        max_source_count: 10,
        max_source_bytes: 100000,
        deadline_at: '2099-01-01T00:00:00.000Z',
        ...budgetOverrides,
      },
    },
  );
  return created.data.task_id;
}

function makeFakeProvider(
  docText: string,
  opts: {
    canonicalUri?: string;
    quality?: number;
    onCall?: () => void;
    errorToThrow?: unknown;
    usage?: Partial<{
      model_calls: number;
      input_tokens: number;
      output_tokens: number;
      source_count: number;
      source_bytes: number;
    }>;
  } = {},
): SourceIngestProvider {
  return {
    async fetchAndParse(_intent, _signal) {
      opts.onCall?.();
      if (opts.errorToThrow !== undefined) {
        throw opts.errorToThrow;
      }
      const bytes = new TextEncoder().encode(docText);
      return {
        canonical_uri: opts.canonicalUri ?? 'https://example.invalid/mock/doc-a',
        bytes,
        media_type: 'text/plain; charset=utf-8',
        parser_build: 'mock-parser@1.0.0',
        normalizer_version: 'norm@1.0.0',
        config_hash: 'b'.repeat(64),
        quality: opts.quality ?? 0.95,
        blocks: [
          {
            ordinal: 0,
            block_type: 'paragraph',
            text: docText,
            locator: { kind: 'text_section', section: 's1', paragraph: 0 },
          },
        ],
        external_request_id: 'ext_req_mock_1',
        usage: opts.usage,
      };
    },
  };
}

function countRows(db: DatabaseSync, sql: string, ...params: Array<string | number>): number {
  const row = db.prepare(sql).get(...params) as { n: number | bigint };
  return Number(row.n);
}

async function rejectsWithCode(
  run: Promise<unknown> | (() => unknown),
  expectedCode: string,
  check?: (err: ResearchCoreError) => void,
): Promise<void> {
  const promise =
    typeof run === 'function'
      ? (async () => (run as () => unknown)())()
      : (run as Promise<unknown>);
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof ResearchCoreError, `期望 ResearchCoreError，实际为 ${String(err)}`);
    assert.equal(err.code, expectedCode);
    check?.(err);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Test 1：E04 + source.ingest T1 + operation.inspect + 越权/路径拦截/PARSE_QUALITY_LOW
// ---------------------------------------------------------------------------

test('N04-1 (E04 + E09)：source.ingest T1 受理、operation.inspect 如实返回、幂等重放/冲突、原子 T2 与撤权阻断', async () => {
  await withWorkspace(async (ws) => {
    const taskId = await createSampleTask(ws);

    // 1. 严格拒绝任意本地路径、file:// 与未声明字段（additionalProperties: false）。
    await rejectsWithCode(
      acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'bad-path-1' },
        {
          task_id: taskId,
          source_ref: { kind: 'upload_ref', upload_ref: '../etc/passwd' },
        },
      ),
      VALIDATION_BLOCKED,
      (err) => assert.equal(err.details.reason, 'invalid_source_ref'),
    );
    await rejectsWithCode(
      acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'bad-path-2' },
        {
          task_id: taskId,
          source_ref: { kind: 'approved_uri', uri: 'file:///etc/hosts' },
        },
      ),
      VALIDATION_BLOCKED,
      (err) => assert.equal(err.details.reason, 'disallowed_uri_scheme'),
    );
    await rejectsWithCode(
      acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'bad-extra-key' },
        {
          task_id: taskId,
          source_ref: { kind: 'upload_ref', upload_ref: 'upl_001' },
          unexpected: true,
        } as unknown as Parameters<typeof acceptSourceIngestService>[4],
      ),
      VALIDATION_BLOCKED,
      (err) => assert.equal(err.details.reason, 'schema_validation_failed'),
    );

    // 2. T1 受理返回 accepted（绝不显示为 completed），任务从 Planned → Running。
    const accepted = await acceptSourceIngestService(
      ws.db,
      ws.objectsRoot,
      ws.ctx,
      { idempotency_key: 'ingest-doc-a', expected_revision: 0 },
      {
        task_id: taskId,
        source_ref: { kind: 'upload_ref', upload_ref: 'upl_doc_a' },
        corpus_id: ws.corpusId,
        min_quality: 0.7,
      },
    );
    assert.equal(accepted.execution_mode, 'async_accepted');
    assert.equal(accepted.replayed, false);
    assert.equal(accepted.operation_status, 'accepted');

    const inspectedAccepted = inspectOperationService(ws.db, ws.ctx, {
      operation_id: accepted.operation_id,
    });
    assert.equal(inspectedAccepted.status, 'accepted');
    assert.equal(inspectedAccepted.task_id, taskId);
    assert.equal(inspectedAccepted.stage, 'ingest');
    assert.equal(inspectedAccepted.attempt, 0);

    // 跨项目查询 operation.inspect 被不透明拒绝，不泄漏存在性。
    const otherPrj = createProject(ws.db, { policy_epoch: 'epoch-0' });
    await rejectsWithCode(
      () =>
        inspectOperationService(ws.db, makeContext(otherPrj.project_id), {
          operation_id: accepted.operation_id,
        }),
      VALIDATION_BLOCKED,
      (err) => assert.equal(err.details.reason, 'operation_not_found'),
    );

    // 3. E04：同键同语义重放返回同一 operation_id；同键改参数抛 IDEMPOTENCY_CONFLICT。
    const replayAccepted = await acceptSourceIngestService(
      ws.db,
      ws.objectsRoot,
      ws.ctx,
      { idempotency_key: 'ingest-doc-a', expected_revision: 0 },
      {
        task_id: taskId,
        source_ref: { kind: 'upload_ref', upload_ref: 'upl_doc_a' },
        corpus_id: ws.corpusId,
        min_quality: 0.7,
      },
    );
    assert.equal(replayAccepted.replayed, true);
    assert.equal(replayAccepted.operation_id, accepted.operation_id);

    await rejectsWithCode(
      acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'ingest-doc-a', expected_revision: 0 },
        {
          task_id: taskId,
          source_ref: { kind: 'upload_ref', upload_ref: 'upl_doc_b' },
          corpus_id: ws.corpusId,
          min_quality: 0.7,
        },
      ),
      IDEMPOTENCY_CONFLICT,
      (err) => assert.equal(err.details.original_operation_id, accepted.operation_id),
    );

    // 4. 执行 T2 原子提交：低质量先失败且零半登记；重试高质量后原子提交。
    const runner = new SingleProcessRunner({ lockFilePath: ws.lockFilePath });
    runner.acquireOwnership();
    try {
      await rejectsWithCode(
        runner.executeSourceIngestOperation({
          db: ws.db,
          objectsRoot: ws.objectsRoot,
          context: ws.ctx,
          operation_id: accepted.operation_id,
          provider: makeFakeProvider('模糊 OCR 文本', { quality: 0.2 }),
        }),
        PARSE_QUALITY_LOW,
      );
      assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM source WHERE project_id = ?`, ws.projectId), 0);
      assert.equal(
        inspectOperationService(ws.db, ws.ctx, { operation_id: accepted.operation_id }).status,
        'failed',
      );

      const executed = await runner.executeSourceIngestOperation({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        operation_id: accepted.operation_id,
        provider: makeFakeProvider('虚构工具甲 2.1 支持本地全文检索。', { quality: 0.96 }),
      });
      assert.equal(executed.attempt, 2);
      assert.equal(executed.result.block_ids.length, 1);

      const inspectedDone = inspectOperationService(ws.db, ws.ctx, {
        operation_id: accepted.operation_id,
      });
      assert.equal(inspectedDone.status, 'succeeded');
      assert.equal(inspectedDone.latest_attempt_summary?.budget_state, 'settled');

      // 5. T2 完成后重放返回已提交结果；撤权（缺少 read 权限或 policy_epoch 变化或内容删除）阻断重放（E09）。
      const replayDone = await acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'ingest-doc-a', expected_revision: 0 },
        {
          task_id: taskId,
          source_ref: { kind: 'upload_ref', upload_ref: 'upl_doc_a' },
          corpus_id: ws.corpusId,
          min_quality: 0.7,
        },
      );
      assert.equal(replayDone.replayed, true);
      assert.equal(replayDone.operation_status, 'succeeded');
      assert.equal(replayDone.receipt?.source_version_id, executed.result.source_version_id);

      const noReadCtx = makeContext(ws.projectId, { grants: [] });
      await rejectsWithCode(
        acceptSourceIngestService(
          ws.db,
          ws.objectsRoot,
          noReadCtx,
          { idempotency_key: 'ingest-doc-a', expected_revision: 0 },
          {
            task_id: taskId,
            source_ref: { kind: 'upload_ref', upload_ref: 'upl_doc_a' },
            corpus_id: ws.corpusId,
            min_quality: 0.7,
          },
        ),
        ACCESS_REVOKED,
      );

      // 删除内容对象后重放被阻断（D09/E09）
      ws.db
        .prepare(
          `UPDATE content_object SET object_state = 'deleted' WHERE project_id = ? AND object_id = ?`,
        )
        .run(ws.projectId, executed.result.object_id);
      await rejectsWithCode(
        acceptSourceIngestService(
          ws.db,
          ws.objectsRoot,
          ws.ctx,
          { idempotency_key: 'ingest-doc-a', expected_revision: 0 },
          {
            task_id: taskId,
            source_ref: { kind: 'upload_ref', upload_ref: 'upl_doc_a' },
            corpus_id: ws.corpusId,
            min_quality: 0.7,
          },
        ),
        ACCESS_REVOKED,
      );
    } finally {
      runner.releaseOwnership();
    }
  });
});

// ---------------------------------------------------------------------------
// Test 2：E05-A 真实子进程崩溃退出——派发登记提交后、外部调用前退出 + 两次重启恢复
// ---------------------------------------------------------------------------

test('N04-2 (E05-A 真实进程退出)：派发登记提交后、调用外部替身前退出 → 两次重启恢复保持 Reconciling、0 次外部调用、单次 held_unknown 占用', async () => {
  await withWorkspace(async (ws) => {
    const taskId = await createSampleTask(ws);
    const accepted = await acceptSourceIngestService(
      ws.db,
      ws.objectsRoot,
      ws.ctx,
      { idempotency_key: 'e05a-ingest-1' },
      {
        task_id: taskId,
        source_ref: { kind: 'approved_uri', uri: 'https://example.invalid/mock/e05a' },
        corpus_id: ws.corpusId,
      },
    );
    const callCounterFile = path.join(ws.dir, 'external-calls.txt');
    fs.writeFileSync(callCounterFile, '0', 'utf8');

    // 关闭父进程连接，避免测试里与子进程争夺同一目录；重启时重新打开。
    ws.db.close();

    const childScript = `
      import fs from 'node:fs';
      import {
        openDatabase,
        SingleProcessRunner,
      } from ${JSON.stringify(CORE_INDEX_URL)};

      const db = openDatabase(process.env.DB_PATH);
      const runner = new SingleProcessRunner({ lockFilePath: process.env.LOCK_PATH });
      runner.acquireOwnership();
      await runner.executeSourceIngestOperation({
        db,
        objectsRoot: process.env.OBJECTS_ROOT,
        context: JSON.parse(process.env.CTX_JSON),
        operation_id: process.env.OP_ID,
        side_effect_class: 'external_side_effect',
        budget_reserve: { model_calls: 1, input_tokens: 300, output_tokens: 100, source_count: 1, source_bytes: 512 },
        external_request_id: 'ext_e05a_1',
        provider: {
          async fetchAndParse() {
            const prev = Number(fs.readFileSync(process.env.COUNTER_FILE, 'utf8'));
            fs.writeFileSync(process.env.COUNTER_FILE, String(prev + 1), 'utf8');
            throw new Error('不应到达外部替身调用');
          },
        },
        onAfterDispatchBeforeCall: () => {
          // 派发登记短事务已提交落盘，尚未调用外部替身，立即异常退出（不释放锁，模拟进程崩溃）。
          process.exit(42);
        },
      });
    `;

    const child = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], {
      env: {
        ...process.env,
        DB_PATH: ws.dbPath,
        OBJECTS_ROOT: ws.objectsRoot,
        LOCK_PATH: ws.lockFilePath,
        CTX_JSON: JSON.stringify(ws.ctx),
        OP_ID: accepted.operation_id,
        COUNTER_FILE: callCounterFile,
      },
      encoding: 'utf8',
    });
    assert.equal(child.status, 42, `子进程应在派发标记落盘后以 42 退出，stderr=${child.stderr}`);
    assert.equal(Number(fs.readFileSync(callCounterFile, 'utf8')), 0, '注入时外部替身调用数必须为 0');
    assert.ok(fs.existsSync(ws.lockFilePath), '崩溃子进程遗留的锁文件仍在磁盘');

    // 新进程重新打开同一数据库，确认原进程已退出后安全接管独占调度权并执行两次重启恢复。
    ws.db = openDatabase(ws.dbPath);
    const attemptAfterCrash = loadLatestOperationAttemptRow(ws.db, ws.projectId, accepted.operation_id);
    assert.ok(attemptAfterCrash?.dispatched_at !== null, '派发标记必须在崩溃前已持久化');
    assert.equal(attemptAfterCrash?.budget_state, 'reserved');

    const runner1 = new SingleProcessRunner({ lockFilePath: ws.lockFilePath });
    runner1.acquireOwnership();
    const rec1 = await runner1.recoverTaskOnRestart({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ws.ctx,
      task_id: taskId,
    });
    runner1.releaseOwnership();

    assert.equal(rec1.decision, 'reconciling');
    assert.equal(rec1.display_status, '等待核对');
    assert.equal(rec1.reason_code, RESULT_UNKNOWN);
    assert.equal(rec1.task_status, 'Reconciling');
    assert.deepEqual(rec1.reconciling_operation_ids, [accepted.operation_id]);
    assert.deepEqual(rec1.resumable_operation_ids, []);

    // 第二次重启恢复（关库重开 + 新 runner），验证完全幂等。
    ws.db.close();
    ws.db = openDatabase(ws.dbPath);
    const runner2 = new SingleProcessRunner({ lockFilePath: ws.lockFilePath });
    runner2.acquireOwnership();
    const rec2 = await runner2.recoverTaskOnRestart({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ws.ctx,
      task_id: taskId,
    });
    // 同时验证显式调用 research.resume 亦保持 Reconciling 不自动重试。
    const resumeAttempt = await resumeResearchTaskService(
      ws.db,
      ws.objectsRoot,
      ws.ctx,
      { idempotency_key: 'e05a-resume-check', expected_revision: rec2.control_revision },
      { task_id: taskId },
    );
    runner2.releaseOwnership();

    assert.equal(rec2.decision, 'reconciling');
    assert.equal(rec2.display_status, '等待核对');
    assert.equal(rec2.reason_code, RESULT_UNKNOWN);
    assert.deepEqual(rec2.reconciling_operation_ids, [accepted.operation_id]);
    assert.equal(resumeAttempt.data.decision, 'reconciling');
    assert.equal(resumeAttempt.data.display_status, '等待核对');
    assert.equal(resumeAttempt.data.reason_code, RESULT_UNKNOWN);

    // 断言所有 E05-A 通过条件：外部调用=0、仅 1 条尝试且 held_unknown 未释放未重复、0 条业务结果、0 条 ingest committed 检查点。
    assert.equal(Number(fs.readFileSync(callCounterFile, 'utf8')), 0);
    assert.equal(
      countRows(
        ws.db,
        `SELECT COUNT(*) AS n FROM operation_attempt WHERE project_id = ? AND operation_id = ?`,
        ws.projectId,
        accepted.operation_id,
      ),
      1,
    );
    const persistedAttempt = loadOperationAttemptRow(ws.db, ws.projectId, accepted.operation_id, 1)!;
    assert.equal(persistedAttempt.status, 'reconciling');
    assert.equal(persistedAttempt.budget_state, 'held_unknown');
    assert.deepEqual(rec2.budget_usage.reserved_or_held_unknown, {
      model_calls: 1,
      input_tokens: 300,
      output_tokens: 100,
      source_count: 1,
      source_bytes: 512,
    });
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM source WHERE project_id = ?`, ws.projectId), 0);
    assert.equal(
      countRows(
        ws.db,
        `SELECT COUNT(*) AS n FROM task_checkpoint WHERE project_id = ? AND task_id = ? AND stage = 'ingest' AND kind = 'committed'`,
        ws.projectId,
        taskId,
      ),
      0,
    );
    const opInspect = inspectOperationService(ws.db, ws.ctx, { operation_id: accepted.operation_id });
    assert.equal(opInspect.status, 'reconciling');
    assert.equal(opInspect.receipt, undefined);
  });
});

// ---------------------------------------------------------------------------
// Test 3：E05-B 真实子进程崩溃退出——T2 提交后、响应写出前退出 + 两次幂等重放与权限复查
// ---------------------------------------------------------------------------

test('N04-3 (E05-B 真实进程退出)：T2 提交后、0 字节响应写出前退出 → 重启重放两次返回同一回执且零重复写入', async () => {
  await withWorkspace(async (ws) => {
    const taskId = await createSampleTask(ws);
    const idemKey = 'e05b-ingest-k';
    const accepted = await acceptSourceIngestService(
      ws.db,
      ws.objectsRoot,
      ws.ctx,
      { idempotency_key: idemKey },
      {
        task_id: taskId,
        source_ref: { kind: 'upload_ref', upload_ref: 'upl_e05b' },
        corpus_id: ws.corpusId,
      },
    );
    ws.db.close();

    const childScript = `
      import {
        openDatabase,
        SingleProcessRunner,
      } from ${JSON.stringify(CORE_INDEX_URL)};

      const db = openDatabase(process.env.DB_PATH);
      const runner = new SingleProcessRunner({ lockFilePath: process.env.LOCK_PATH });
      runner.acquireOwnership();
      const docText = '虚构工具乙 3.0 仅在桌面端提供离线只读缓存。';
      const bytes = new TextEncoder().encode(docText);
      await runner.executeSourceIngestOperation({
        db,
        objectsRoot: process.env.OBJECTS_ROOT,
        context: JSON.parse(process.env.CTX_JSON),
        operation_id: process.env.OP_ID,
        side_effect_class: 'deterministic',
        budget_reserve: { source_count: 1, source_bytes: bytes.byteLength },
        provider: {
          async fetchAndParse() {
            return {
              canonical_uri: 'https://example.invalid/mock/e05b',
              bytes,
              media_type: 'text/plain; charset=utf-8',
              parser_build: 'mock-parser@1.0.0',
              normalizer_version: 'norm@1.0.0',
              config_hash: 'c'.repeat(64),
              quality: 0.98,
              blocks: [
                {
                  ordinal: 0,
                  block_type: 'paragraph',
                  text: docText,
                  locator: { kind: 'text_section', section: 's1', paragraph: 0 },
                },
              ],
            };
          },
        },
        onAfterT2CommitBeforeResponse: () => {
          // T2 已提交，但尚未向 stdout/调用方写出任何字节，立即终止进程。
          process.exit(43);
        },
      });
    `;

    const child = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], {
      env: {
        ...process.env,
        DB_PATH: ws.dbPath,
        OBJECTS_ROOT: ws.objectsRoot,
        LOCK_PATH: ws.lockFilePath,
        CTX_JSON: JSON.stringify(ws.ctx),
        OP_ID: accepted.operation_id,
      },
      encoding: 'utf8',
    });
    assert.equal(child.status, 43, `子进程应在 T2 提交后以 43 退出，stderr=${child.stderr}`);
    assert.equal(Buffer.byteLength(child.stdout ?? '', 'utf8'), 0, 'E05-B：首次响应写出的字节数必须为 0');

    // 重启后打开同一库，记录重放前各项计数。
    ws.db = openDatabase(ws.dbPath);
    const snapshotCountsBefore = {
      sources: countRows(ws.db, `SELECT COUNT(*) AS n FROM source WHERE project_id = ?`, ws.projectId),
      acquisitions: countRows(ws.db, `SELECT COUNT(*) AS n FROM acquisition WHERE project_id = ?`, ws.projectId),
      blocks: countRows(ws.db, `SELECT COUNT(*) AS n FROM document_block WHERE project_id = ?`, ws.projectId),
      attempts: countRows(ws.db, `SELECT COUNT(*) AS n FROM operation_attempt WHERE project_id = ?`, ws.projectId),
      committedCheckpoints: countRows(
        ws.db,
        `SELECT COUNT(*) AS n FROM task_checkpoint WHERE project_id = ? AND task_id = ? AND stage = 'ingest' AND kind = 'committed'`,
        ws.projectId,
        taskId,
      ),
    };
    assert.equal(snapshotCountsBefore.sources, 1);
    assert.equal(snapshotCountsBefore.acquisitions, 1);
    assert.equal(snapshotCountsBefore.blocks, 1);
    assert.equal(snapshotCountsBefore.attempts, 1);
    assert.equal(snapshotCountsBefore.committedCheckpoints, 1);

    // 使用原幂等键与相同请求重放两次，并调用 operation.inspect。
    const replay1 = await acceptSourceIngestService(
      ws.db,
      ws.objectsRoot,
      ws.ctx,
      { idempotency_key: idemKey },
      {
        task_id: taskId,
        source_ref: { kind: 'upload_ref', upload_ref: 'upl_e05b' },
        corpus_id: ws.corpusId,
      },
    );
    const replay2 = await acceptSourceIngestService(
      ws.db,
      ws.objectsRoot,
      ws.ctx,
      { idempotency_key: idemKey },
      {
        task_id: taskId,
        source_ref: { kind: 'upload_ref', upload_ref: 'upl_e05b' },
        corpus_id: ws.corpusId,
      },
    );
    const inspected = inspectOperationService(ws.db, ws.ctx, { operation_id: accepted.operation_id });

    assert.equal(replay1.replayed, true);
    assert.equal(replay2.replayed, true);
    assert.equal(replay1.operation_id, accepted.operation_id);
    assert.equal(replay2.operation_id, accepted.operation_id);
    assert.equal(replay1.operation_status, 'succeeded');
    assert.deepEqual(replay1.receipt, replay2.receipt);
    assert.deepEqual(inspected.receipt, replay1.receipt);

    // 重放前后业务对象、尝试与检查点计数完全一致（零重复写入/记账）。
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM source WHERE project_id = ?`, ws.projectId), 1);
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM acquisition WHERE project_id = ?`, ws.projectId), 1);
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM document_block WHERE project_id = ?`, ws.projectId), 1);
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM operation_attempt WHERE project_id = ?`, ws.projectId), 1);
    assert.equal(
      countRows(
        ws.db,
        `SELECT COUNT(*) AS n FROM task_checkpoint WHERE project_id = ? AND task_id = ? AND stage = 'ingest' AND kind = 'committed'`,
        ws.projectId,
        taskId,
      ),
      1,
    );

    // 重启后撤权（policy_epoch 推进）阻断历史回执重放（E05-B + E09）。
    ws.db
      .prepare(`UPDATE project SET policy_epoch = 'epoch-1' WHERE project_id = ?`)
      .run(ws.projectId);
    await rejectsWithCode(
      acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: idemKey },
        {
          task_id: taskId,
          source_ref: { kind: 'upload_ref', upload_ref: 'upl_e05b' },
          corpus_id: ws.corpusId,
        },
      ),
      ACCESS_REVOKED,
    );
  });
});

// ---------------------------------------------------------------------------
// Test 4：E06 取消与修订后旧代次提交被拒 + 已取消外部尝试的 held_unknown 事后结算
// ---------------------------------------------------------------------------

test('N04-4 (E06)：research.cancel / research.revise 提升代次拒绝旧 worker 迟到回执，取消后外部核对仅结算预算不推进任务', async () => {
  await withWorkspace(async (ws) => {
    const taskId = await createSampleTask(ws);
    const runner = new SingleProcessRunner({ lockFilePath: ws.lockFilePath });
    runner.acquireOwnership();
    try {
      const opExternal = await acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'e06-op-ext' },
        {
          task_id: taskId,
          source_ref: { kind: 'approved_uri', uri: 'https://example.invalid/mock/e06-ext' },
          corpus_id: ws.corpusId,
        },
      );
      const opDet = await acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'e06-op-det' },
        {
          task_id: taskId,
          source_ref: { kind: 'upload_ref', upload_ref: 'upl_e06_det' },
          corpus_id: ws.corpusId,
        },
      );

      const extLease = await runner.claimAndMarkDispatched({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        operation_id: opExternal.operation_id,
        side_effect_class: 'external_side_effect',
        required_action: 'ingest',
        budget_reserve: { model_calls: 1, input_tokens: 200, output_tokens: 50, source_count: 1, source_bytes: 400 },
        external_request_id: 'ext_cancel_1',
      });
      const detLease = await runner.claimAndMarkDispatched({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        operation_id: opDet.operation_id,
        side_effect_class: 'deterministic',
        required_action: 'ingest',
        budget_reserve: { source_count: 1, source_bytes: 100 },
      });

      const { signal: extSignal, cleanup: cleanupSig } = runner.registerOperationSignal(
        opExternal.operation_id,
      );
      assert.equal(extSignal.aborted, false);

      // 取消任务：事务提交后触发 notifyCancelled。
      const cancelled = await cancelResearchTaskService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'e06-cancel-1', expected_revision: 0 },
        { task_id: taskId, reason: '用户中止本次比较' },
        {
          onAfterCancelCommit: (ids) => runner.notifyCancelled(ids),
        },
      );
      cleanupSig();

      assert.equal(extSignal.aborted, true, '事务提交后应向进程内执行者发出停止信号');
      assert.equal(cancelled.data.task_status, 'Cancelled');
      assert.equal(cancelled.data.control_revision, 1);
      assert.equal(cancelled.data.cancelled_operation_ids.length, 2);
      assert.equal(cancelled.data.held_unknown_attempt_refs.length, 1);
      assert.equal(cancelled.data.held_unknown_attempt_refs[0].operation_id, opExternal.operation_id);

      // 未派发确定性尝试的预算应已释放，而已派发外部尝试保持 held_unknown。
      const detAttempt = loadOperationAttemptRow(ws.db, ws.projectId, opDet.operation_id, detLease.attempt)!;
      assert.equal(detAttempt.budget_state, 'released');
      assert.equal(detAttempt.status, 'cancelled');
      const extAttempt = loadOperationAttemptRow(
        ws.db,
        ws.projectId,
        opExternal.operation_id,
        extLease.attempt,
      )!;
      assert.equal(extAttempt.budget_state, 'held_unknown');
      assert.equal(extAttempt.status, 'reconciling');

      // 旧 worker 拿着 generation=0 提交迟到结果 → REVISION_CONFLICT(lease_generation_mismatch)，零污染。
      let bizCalled = false;
      await rejectsWithCode(
        runner.commitOperationResult({
          db: ws.db,
          objectsRoot: ws.objectsRoot,
          context: ws.ctx,
          lease: extLease,
          outcome: 'succeeded',
          budget_settled: { model_calls: 1, input_tokens: 180, output_tokens: 40, source_count: 1, source_bytes: 320 },
          receipt: { late: true },
          commitBusinessInTx: () => {
            bizCalled = true;
          },
        }),
        REVISION_CONFLICT,
        (err) => assert.equal(err.details.reason, 'lease_generation_mismatch'),
      );
      assert.equal(bizCalled, false);
      const opAfterLate = inspectOperationService(ws.db, ws.ctx, { operation_id: opExternal.operation_id });
      assert.equal(opAfterLate.status, 'cancelled');
      assert.equal(opAfterLate.lease_generation, 1);
      assert.equal(opAfterLate.receipt, undefined);

      // 已取消任务的后续外部核对：仅结算费用并记录审计，不执行业务写入，任务保持 Cancelled。
      let postCancelBizCalled = false;
      const settled = await runner.reconcileOperationAttempt({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        operation_id: opExternal.operation_id,
        attempt: extLease.attempt,
        outcome: 'succeeded',
        budget_settled: { model_calls: 1, input_tokens: 180, output_tokens: 40, source_count: 0, source_bytes: 0 },
        commitBusinessInTx: () => {
          postCancelBizCalled = true;
        },
      });
      assert.equal(settled.mode, 'post_cancel_settlement');
      assert.equal(settled.task_status, 'Cancelled');
      assert.equal(settled.operation_status, 'cancelled');
      assert.equal(settled.budget_state, 'settled');
      assert.equal(postCancelBizCalled, false);

      const inspectedTask = inspectResearchTask(ws.db, ws.objectsRoot, ws.ctx, { task_id: taskId });
      assert.equal(inspectedTask.status, 'Cancelled');
      assert.equal(inspectedTask.budget_usage.reserved_or_held_unknown.model_calls, 0);
      assert.equal(inspectedTask.budget_usage.settled.model_calls, 1);
      assert.equal(inspectedTask.budget_usage.settled.input_tokens, 180);

      // 对已终态任务发起新取消命令 → VALIDATION_BLOCKED；原取消幂等键重放仍返回原结果。
      await rejectsWithCode(
        cancelResearchTaskService(
          ws.db,
          ws.objectsRoot,
          ws.ctx,
          { idempotency_key: 'e06-cancel-2', expected_revision: 1 },
          { task_id: taskId },
        ),
        VALIDATION_BLOCKED,
        (err) => assert.equal(err.details.reason, 'task_already_terminal'),
      );
      const cancelReplay = await cancelResearchTaskService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'e06-cancel-1', expected_revision: 0 },
        { task_id: taskId, reason: '用户中止本次比较' },
      );
      assert.equal(cancelReplay.replayed, true);
      assert.equal(cancelReplay.data.task_status, 'Cancelled');

      // 另建任务验证 research.revise 推进代次后，旧规格在途 worker 迟到提交同样被拒绝。
      const task2Id = await createSampleTask(ws, {}, 'create-task-e06-revise');
      const op2 = await acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'e06-rev-op' },
        { task_id: task2Id, source_ref: { kind: 'upload_ref', upload_ref: 'upl_rev' } },
      );
      const lease2 = await runner.claimAndMarkDispatched({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        operation_id: op2.operation_id,
        side_effect_class: 'deterministic',
        required_action: 'ingest',
      });
      await reviseResearchTask(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'e06-revise-1', expected_revision: 0, expected_spec_revision: 1 },
        { task_id: task2Id, spec_patch: { goal: '修订后的比较目标' } },
      );
      await rejectsWithCode(
        runner.commitOperationResult({
          db: ws.db,
          objectsRoot: ws.objectsRoot,
          context: ws.ctx,
          lease: lease2,
          outcome: 'succeeded',
          receipt: { stale_spec: true },
        }),
        REVISION_CONFLICT,
        (err) => assert.equal(err.details.reason, 'lease_generation_mismatch'),
      );
    } finally {
      runner.releaseOwnership();
    }
  });
});

// ---------------------------------------------------------------------------
// Test 5：E07 外部结果未知 → reconciling 禁止盲目重放、受控核对出口与显式重试
// ---------------------------------------------------------------------------

test('N04-5 (E07)：外部调用结果不明进入 reconciling，禁止盲目重放与模型冒充核对，核对结案后允许显式重试或核对提交', async () => {
  await withWorkspace(async (ws) => {
    const taskId = await createSampleTask(ws);
    const runner = new SingleProcessRunner({ lockFilePath: ws.lockFilePath });
    runner.acquireOwnership();
    try {
      const op1 = await acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'e07-op-1' },
        {
          task_id: taskId,
          source_ref: { kind: 'approved_uri', uri: 'https://example.invalid/mock/e07-1' },
          corpus_id: ws.corpusId,
        },
      );

      let calls = 0;
      await rejectsWithCode(
        runner.executeSourceIngestOperation({
          db: ws.db,
          objectsRoot: ws.objectsRoot,
          context: ws.ctx,
          operation_id: op1.operation_id,
          side_effect_class: 'external_side_effect',
          budget_reserve: { model_calls: 1, source_count: 1, source_bytes: 256 },
          provider: makeFakeProvider('不会返回', {
            onCall: () => {
              calls += 1;
            },
            errorToThrow: new Error('ETIMEDOUT: socket hang up'),
          }),
        }),
        RESULT_UNKNOWN,
      );
      assert.equal(calls, 1);

      // 进入 reconciling 后禁止盲目重新领取或提交，重启恢复也不得自动重放。
      await rejectsWithCode(
        runner.claimAndMarkDispatched({
          db: ws.db,
          objectsRoot: ws.objectsRoot,
          context: ws.ctx,
          operation_id: op1.operation_id,
          side_effect_class: 'external_side_effect',
          required_action: 'ingest',
        }),
        VALIDATION_BLOCKED,
        (err) => assert.equal(err.details.reason, 'invalid_state'),
      );
      const rec = await runner.recoverTaskOnRestart({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        task_id: taskId,
      });
      assert.equal(rec.decision, 'reconciling');
      assert.equal(calls, 1);

      // 模型主体不得自行提交核对结论。
      const modelCtx = makeContext(ws.projectId, { principal_kind: 'model', principal_id: 'mdl-1' });
      await rejectsWithCode(
        runner.reconcileOperationAttempt({
          db: ws.db,
          objectsRoot: ws.objectsRoot,
          context: modelCtx,
          operation_id: op1.operation_id,
          attempt: 1,
          outcome: 'failed',
          budget_settled: { model_calls: 1 },
        }),
        VALIDATION_BLOCKED,
        (err) => assert.equal(err.details.reason, 'model_principal_forbidden'),
      );

      // 经可信服务核对确认为 failed（消耗 0 source、1 model_call）→ 任务回到 Running，允许显式新尝试重试成功。
      const resolvedFailed = await runner.reconcileOperationAttempt({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        operation_id: op1.operation_id,
        attempt: 1,
        outcome: 'failed',
        budget_settled: { model_calls: 1, source_count: 0, source_bytes: 0 },
        receipt: { reconciled_status: 'provider_confirmed_failed' },
      });
      assert.equal(resolvedFailed.operation_status, 'failed');
      assert.equal(resolvedFailed.task_status, 'Running');
      assert.equal(resolvedFailed.budget_state, 'settled');

      const retryRes = await runner.executeSourceIngestOperation({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        operation_id: op1.operation_id,
        side_effect_class: 'external_side_effect',
        budget_reserve: { source_count: 1, source_bytes: 256 },
        provider: makeFakeProvider('重试后成功获取的模拟资料正文。', {
          canonicalUri: 'https://example.invalid/mock/e07-1',
        }),
      });
      assert.equal(retryRes.attempt, 2);
      assert.equal(
        inspectOperationService(ws.db, ws.ctx, { operation_id: op1.operation_id }).status,
        'succeeded',
      );

      // 另测一条操作经核对直接确认 succeeded（绑定 request_fingerprint 的结果对象）。
      const op2 = await acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'e07-op-2' },
        {
          task_id: taskId,
          source_ref: { kind: 'approved_uri', uri: 'https://example.invalid/mock/e07-2' },
        },
      );
      const lease2 = await runner.claimAndMarkDispatched({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        operation_id: op2.operation_id,
        side_effect_class: 'external_side_effect',
        required_action: 'ingest',
        budget_reserve: { model_calls: 1 },
      });
      const attached = await runner.attachAttemptResultObject({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        lease: lease2,
        payload: { verified_external: true },
        external_request_id: 'ext_e07_2',
      });
      await runner.markAttemptReconciling({
        db: ws.db,
        context: ws.ctx,
        lease: lease2,
        note: 'network_drop_after_external_write',
      });
      const resolvedOk = await runner.reconcileOperationAttempt({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        operation_id: op2.operation_id,
        attempt: lease2.attempt,
        outcome: 'succeeded',
        result_object_id: attached.result_object_id,
        result_hash: attached.result_hash,
        budget_settled: { model_calls: 1 },
        receipt: { reconciled_ok: true },
        output_refs: { result_object_id: attached.result_object_id },
      });
      assert.equal(resolvedOk.operation_status, 'succeeded');
      assert.equal(resolvedOk.task_status, 'Running');
      assert.ok(resolvedOk.checkpoint_revision !== undefined);
    } finally {
      runner.releaseOwnership();
    }
  });
});

// ---------------------------------------------------------------------------
// Test 6：E12 预算预留/结算、held_unknown 持续计入、墙钟截止时间、修订追加预算后恢复
// ---------------------------------------------------------------------------

test('N04-6 (E12)：预算预留、held_unknown 不释放、重试计入预算、墙钟超时停派发与追加预算后恢复', async () => {
  await withWorkspace(async (ws) => {
    const taskId = await createSampleTask(ws, {
      max_model_calls: 2,
      max_source_count: 2,
      max_source_bytes: 500,
    });
    const runner = new SingleProcessRunner({ lockFilePath: ws.lockFilePath });
    runner.acquireOwnership();
    try {
      // Op 1：进入 reconciling 占用 1 source_count + 1 model_call（held_unknown 必须持续计入预算）
      const op1 = await acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'e12-op-1' },
        { task_id: taskId, source_ref: { kind: 'approved_uri', uri: 'https://example.invalid/e12/1' } },
      );
      const lease1 = await runner.claimAndMarkDispatched({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        operation_id: op1.operation_id,
        side_effect_class: 'external_side_effect',
        required_action: 'ingest',
        budget_reserve: { model_calls: 1, source_count: 1, source_bytes: 100 },
      });
      // Op 1 在途预留（reserved）即计入 total_committed，未结算前不能超额预留另一操作。
      const opReservedCheck = await acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'e12-op-reserved-check' },
        { task_id: taskId, source_ref: { kind: 'upload_ref', upload_ref: 'upl_e12_res' } },
      );
      await rejectsWithCode(
        runner.claimAndMarkDispatched({
          db: ws.db,
          objectsRoot: ws.objectsRoot,
          context: ws.ctx,
          operation_id: opReservedCheck.operation_id,
          side_effect_class: 'deterministic',
          required_action: 'ingest',
          budget_reserve: { model_calls: 2, source_count: 1, source_bytes: 100 },
        }),
        BUDGET_EXHAUSTED,
        (err) => {
          const rem = err.details.remaining as Record<string, number>;
          assert.equal(rem.model_calls, 1);
          assert.equal(rem.source_count, 1);
        },
      );

      // 恢复任务为 Running 并将 Op 1 置入 reconciling（held_unknown 持续计入 total_committed，永不归零）。
      ws.db.prepare(`UPDATE task SET status = 'Running' WHERE project_id = ? AND task_id = ?`).run(
        ws.projectId,
        taskId,
      );
      await runner.markAttemptReconciling({
        db: ws.db,
        context: ws.ctx,
        lease: lease1,
      });
      const heldSummary = inspectResearchTask(ws.db, ws.objectsRoot, ws.ctx, { task_id: taskId });
      assert.equal(heldSummary.budget_usage.reserved_or_held_unknown.model_calls, 1);
      assert.equal(heldSummary.budget_usage.total_committed.model_calls, 1);
      assert.equal(heldSummary.budget_usage.settled.model_calls, 0);

      // 核对 Op 1 为 failed 但确认消耗 1 model_call + 1 source_count，任务回到 Running。
      await runner.reconcileOperationAttempt({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        operation_id: op1.operation_id,
        attempt: 1,
        outcome: 'failed',
        budget_settled: { model_calls: 1, source_count: 1, source_bytes: 100 },
      });

      // Op 1 重试（attempt=2）消耗第 2 次配额 → 重试计入预算，累计 2/2。
      await runner.executeSourceIngestOperation({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        operation_id: op1.operation_id,
        side_effect_class: 'deterministic',
        budget_reserve: { model_calls: 1, source_count: 1, source_bytes: 100 },
        provider: makeFakeProvider('预算内正文样本', {
          canonicalUri: 'https://example.invalid/e12/1',
          usage: { model_calls: 1, source_count: 1, source_bytes: 100 },
        }),
      });

      // Op 2 尝试领取第 3 次配额 → BUDGET_EXHAUSTED，任务自动进入 Paused 并记录阻塞检查点，零新派发。
      const op2 = await acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'e12-op-2' },
        { task_id: taskId, source_ref: { kind: 'upload_ref', upload_ref: 'upl_e12_2' } },
      );
      let provider2Calls = 0;
      await rejectsWithCode(
        runner.executeSourceIngestOperation({
          db: ws.db,
          objectsRoot: ws.objectsRoot,
          context: ws.ctx,
          operation_id: op2.operation_id,
          budget_reserve: { model_calls: 1, source_count: 1, source_bytes: 100 },
          provider: makeFakeProvider('超预算样本', {
            onCall: () => {
              provider2Calls += 1;
            },
          }),
        }),
        BUDGET_EXHAUSTED,
        (err) => {
          assert.ok(Array.isArray(err.details.exceeded_dimensions));
          assert.ok((err.details.exceeded_dimensions as string[]).includes('model_calls'));
          assert.ok((err.details.exceeded_dimensions as string[]).includes('source_count'));
          const rem = err.details.remaining as Record<string, number>;
          assert.equal(rem.model_calls, 0);
          assert.equal(rem.source_count, 0);
        },
      );
      assert.equal(provider2Calls, 0);

      const inspectedPaused = inspectResearchTask(ws.db, ws.objectsRoot, ws.ctx, { task_id: taskId });
      assert.equal(inspectedPaused.status, 'Paused');
      assert.equal(inspectedPaused.budget_usage.total_committed.model_calls, 2);
      assert.equal(inspectedPaused.latest_checkpoints[0].reason_code, BUDGET_EXHAUSTED);

      // 不追加预算直接 research.resume 仍抛 BUDGET_EXHAUSTED。
      await rejectsWithCode(
        resumeResearchTaskService(
          ws.db,
          ws.objectsRoot,
          ws.ctx,
          { idempotency_key: 'e12-resume-before-revise', expected_revision: inspectedPaused.control_revision },
          { task_id: taskId },
        ),
        BUDGET_EXHAUSTED,
      );

      // 用户显式通过 research.revise 追加预算，再调用 research.resume 回到 Running，新规格步骤成功。
      const revised = await reviseResearchTask(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        {
          idempotency_key: 'e12-revise-budget',
          expected_revision: inspectedPaused.control_revision,
          expected_spec_revision: inspectedPaused.spec_revision,
        },
        {
          task_id: taskId,
          spec_patch: {
            budget: {
              max_model_calls: 4,
              max_input_tokens: 10000,
              max_output_tokens: 5000,
              max_source_count: 4,
              max_source_bytes: 2000,
              deadline_at: '2099-01-01T00:00:00.000Z',
            },
          },
        },
      );
      const resumed = await resumeResearchTaskService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'e12-resume-after-revise', expected_revision: revised.data.control_revision },
        { task_id: taskId },
      );
      assert.equal(resumed.data.decision, 'resumed');
      assert.equal(resumed.data.task_status, 'Running');
      // 旧规格（spec_revision=1）遗留的未执行操作标记在 stale_operation_ids 中，不被盲目沿用。
      assert.deepEqual(
        [...resumed.data.stale_operation_ids].sort(),
        [opReservedCheck.operation_id, op2.operation_id].sort(),
      );

      const op3 = await acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'e12-op-3' },
        { task_id: taskId, source_ref: { kind: 'upload_ref', upload_ref: 'upl_e12_3' } },
      );
      const exec3 = await runner.executeSourceIngestOperation({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        operation_id: op3.operation_id,
        budget_reserve: { model_calls: 1, source_count: 1, source_bytes: 120 },
        provider: makeFakeProvider('追加预算后成功摄入的文档。', {
          canonicalUri: 'https://example.invalid/e12/3',
          usage: { model_calls: 1, source_count: 1, source_bytes: 120 },
        }),
      });
      assert.equal(exec3.attempt, 1);

      // 墙钟截止时间已过 → 派发立即拒绝 BUDGET_EXHAUSTED(deadline_exceeded) 且暂停任务。
      const expiredTaskId = await createSampleTask(
        ws,
        { deadline_at: '2020-01-01T00:00:00.000Z' },
        'create-expired-task',
      );
      const expiredOp = await acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'e12-expired-op' },
        { task_id: expiredTaskId, source_ref: { kind: 'upload_ref', upload_ref: 'upl_exp' } },
      );
      await rejectsWithCode(
        runner.claimAndMarkDispatched({
          db: ws.db,
          objectsRoot: ws.objectsRoot,
          context: ws.ctx,
          operation_id: expiredOp.operation_id,
          side_effect_class: 'deterministic',
          required_action: 'ingest',
        }),
        BUDGET_EXHAUSTED,
        (err) => assert.equal(err.details.reason, 'deadline_exceeded'),
      );
      assert.equal(
        inspectResearchTask(ws.db, ws.objectsRoot, ws.ctx, { task_id: expiredTaskId }).status,
        'Paused',
      );
    } finally {
      runner.releaseOwnership();
    }
  });
});

// ---------------------------------------------------------------------------
// Test 7：单进程独占调度权（含真实存活子进程排他）+ 确定性中断恢复 + 手动暂停/恢复
// ---------------------------------------------------------------------------

test('N04-7：单进程独占所有权（存活进程不可抢占）、确定性步骤中断代次接管、手动暂停与显式恢复', async () => {
  await withWorkspace(async (ws) => {
    // 1. 同进程内第二个 runner 实例无法抢占已持有锁。
    const r1 = new SingleProcessRunner({ lockFilePath: ws.lockFilePath });
    const r2 = new SingleProcessRunner({ lockFilePath: ws.lockFilePath });
    r1.acquireOwnership();
    await rejectsWithCode(() => r2.acquireOwnership(), VALIDATION_BLOCKED, (err) =>
      assert.equal(err.details.reason, 'scheduler_ownership_held'),
    );
    r1.releaseOwnership();

    // 2. 存活子进程持有锁文件时，父进程严禁抢占；子进程终止后父进程可安全接管。
    const holderScript = `
      import { SingleProcessRunner } from ${JSON.stringify(CORE_INDEX_URL)};
      const runner = new SingleProcessRunner({ lockFilePath: process.env.LOCK_PATH });
      runner.acquireOwnership();
      process.stdout.write('READY\\n');
      setInterval(() => {}, 1000);
    `;
    const holder = spawn(process.execPath, ['--input-type=module', '-e', holderScript], {
      env: { ...process.env, LOCK_PATH: ws.lockFilePath },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        let buf = '';
        holder.stdout.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          if (buf.includes('READY')) {
            resolve();
          }
        });
        holder.once('exit', (code) => reject(new Error(`holder 提前退出: ${String(code)}`)));
      });

      const contender = new SingleProcessRunner({ lockFilePath: ws.lockFilePath });
      await rejectsWithCode(() => contender.acquireOwnership(), VALIDATION_BLOCKED, (err) => {
        assert.equal(err.details.reason, 'scheduler_ownership_held');
        assert.equal(err.details.owner_pid, holder.pid);
      });
    } finally {
      holder.kill('SIGKILL');
      await new Promise<void>((resolve) => holder.once('close', () => resolve()));
    }

    // 确认子进程死亡后接管成功。
    const runner = new SingleProcessRunner({ lockFilePath: ws.lockFilePath });
    runner.acquireOwnership();
    try {
      const taskId = await createSampleTask(ws);
      const op = await acceptSourceIngestService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'det-interrupt-1' },
        { task_id: taskId, source_ref: { kind: 'upload_ref', upload_ref: 'upl_det_int' } },
      );

      // 模拟确定性步骤领取后中断（dispatched_at=null）。
      const oldLease = await runner.claimAndMarkDispatched({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        operation_id: op.operation_id,
        side_effect_class: 'deterministic',
        required_action: 'ingest',
        budget_reserve: { source_count: 1, source_bytes: 200 },
      });
      assert.equal(oldLease.dispatched_at, null);
      assert.equal(oldLease.lease_generation, 0);

      // 重启恢复：释放原预留、递增 lease_generation 废止旧 worker、回置 accepted。
      const recovery = await runner.recoverTaskOnRestart({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        task_id: taskId,
      });
      assert.equal(recovery.decision, 'resumable');
      assert.deepEqual(recovery.resumable_operation_ids, [op.operation_id]);
      assert.equal(recovery.budget_usage.reserved_or_held_unknown.source_count, 0);

      // 假若旧 worker 苏醒尝试提交 → generation=0 失配被拒。
      await rejectsWithCode(
        runner.commitOperationResult({
          db: ws.db,
          objectsRoot: ws.objectsRoot,
          context: ws.ctx,
          lease: oldLease,
          outcome: 'succeeded',
          receipt: { zombie: true },
        }),
        REVISION_CONFLICT,
        (err) => assert.equal(err.details.reason, 'lease_generation_mismatch'),
      );

      // 新代次（generation=1, attempt=2）正常完成。
      const completed = await runner.executeSourceIngestOperation({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        operation_id: op.operation_id,
        provider: makeFakeProvider('确定性步骤恢复后重算成功的正文。'),
      });
      assert.equal(completed.lease_generation, 1);
      assert.equal(completed.attempt, 2);

      // 手动暂停 → 重启恢复保持 Paused（不自动续跑）→ 用户显式 research.resume 回到 Running。
      const paused = await pauseResearchTaskService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'pause-1', expected_revision: 0 },
        { task_id: taskId, reason: '用户手动暂停' },
      );
      assert.equal(paused.data.task_status, 'Paused');
      assert.equal(paused.data.control_revision, 1);

      const recPaused = await runner.recoverTaskOnRestart({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ws.ctx,
        task_id: taskId,
      });
      assert.equal(recPaused.decision, 'paused');
      assert.equal(recPaused.task_status, 'Paused');

      const resumed = await resumeResearchTaskService(
        ws.db,
        ws.objectsRoot,
        ws.ctx,
        { idempotency_key: 'resume-from-manual-pause', expected_revision: 1 },
        { task_id: taskId, resolution: { approved: true, note: '继续研究' } },
      );
      assert.equal(resumed.data.decision, 'resumed');
      assert.equal(resumed.data.task_status, 'Running');
      assert.equal(resumed.data.control_revision, 2);
    } finally {
      runner.releaseOwnership();
    }
  });
});
