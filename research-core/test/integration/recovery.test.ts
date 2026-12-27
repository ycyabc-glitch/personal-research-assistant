// N08 / G1 进程退出恢复、取消/代次隔离、未知结果核对、预算耗尽与旧库迁移验收测试（E05、E06、E07、E12、E14）。
// 仅经公共桶出口 src/index.ts 运行，E05 三个崩溃窗口均使用真实操作系统子进程（spawnSync + process.exit）。
// 声明：全部测试材料与组件名称均为项目自建的虚构模拟资料，不描述任何真实产品。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  BUDGET_EXHAUSTED,
  RESULT_UNKNOWN,
  REVISION_CONFLICT,
  SCHEMA_VERSION,
  SCHEMA_VERSION_V2,
  VALIDATION_BLOCKED,
  SingleProcessRunner,
  acceptReportValidateService,
  acceptSourceIngestService,
  assertSafeToRollbackToV1,
  assertV2SchemaReady,
  backupAndVerifyDatabase,
  cancelResearchTaskService,
  composeReportService,
  createCorpus,
  createEvidenceAnchorService,
  createProject,
  createResearchTask,
  deliverReportService,
  executeReportValidationOperation,
  hasV2Data,
  initializeSchema,
  inspectOperationService,
  inspectReportRevisionService,
  inspectResearchTask,
  migrateToLatest,
  openDatabase,
  proposeClaimService,
  proposeEvidenceLinkService,
  readDeliveredArtifactService,
  readSchemaVersion,
  registerReviewRecordService,
  registerValidationPolicy,
  resumeResearchTaskService,
  reviseResearchTask,
  scanLegacyV1Database,
  sealSnapshotService,
  sha256Hex,
  type RequestContext,
  type SemanticReviewProvider,
} from '../../src/index.ts';
import {
  G1_DEFAULT_BUDGET,
  STARTER_DOC_A,
  countRows,
  expectRejectCode,
  expectThrowCode,
  makeG1Context,
  withG1Workspace,
  type G1Workspace,
} from './fixtures/starter-comparison.ts';

const CORE_INDEX_URL = pathToFileURL(
  resolve(dirname(fileURLToPath(import.meta.url)), '../../src/index.ts'),
).href;

/** 在工作区内快速准备一份已编排（draft）待验证的报告及其上下文。 */
async function setupDraftReport(
  ws: G1Workspace,
  opts: {
    budget?: typeof G1_DEFAULT_BUDGET;
    policyId?: string;
    keyPrefix?: string;
  } = {},
) {
  const pfx = opts.keyPrefix ?? 'rec';
  const project = createProject(ws.db);
  const ctx = makeG1Context(project.project_id);
  const corpus = await createCorpus(ws.db, { project_id: project.project_id, name: `${pfx} 语料` });
  const policy = await registerValidationPolicy(ws.db, ws.objectsRoot, ctx, {
    validation_policy_id: opts.policyId ?? `pol_${pfx}`,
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
    { idempotency_key: `${pfx}-task` },
    {
      goal: `${pfx} 恢复验证任务`,
      questions: [{ question_id: 'q1', text: '组件甲 2.1 是否支持文本 PDF 导入？', is_key: true }],
      corpus_ids: [corpus.corpus_id],
      as_of: '2026-12-01T00:00:00Z',
      validation_policy_id: policy.validation_policy_id,
      report_template_id: `tpl_${pfx}`,
      budget: opts.budget ?? G1_DEFAULT_BUDGET,
    },
  );
  const taskId = taskRes.data.task_id;
  const text = STARTER_DOC_A.blocks[0].text;
  const bytes = new TextEncoder().encode(text);
  const ingAcc = await acceptSourceIngestService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: `${pfx}-ing` },
    { task_id: taskId, source_ref: { kind: 'upload_ref', upload_ref: `${pfx}_doc_a` }, corpus_id: corpus.corpus_id },
  );
  const ingExec = await ws.runner.executeSourceIngestOperation({
    db: ws.db,
    objectsRoot: ws.objectsRoot,
    context: ctx,
    operation_id: ingAcc.operation_id,
    side_effect_class: 'deterministic',
    budget_reserve: { source_count: 1, source_bytes: bytes.byteLength },
    provider: {
      async fetchAndParse() {
        return {
          canonical_uri: STARTER_DOC_A.canonical_uri,
          version_label: '2.1',
          bytes,
          media_type: 'text/markdown',
          parser_build: 'g1-parser@1',
          normalizer_version: 'norm@1',
          config_hash: sha256Hex('cfg-rec-1'),
          quality: 0.96,
          blocks: [
            {
              ordinal: 0,
              block_type: 'paragraph',
              text,
              locator: { kind: 'text_block', block_ordinal: 0, display_line_start: 1 },
            },
          ],
        };
      },
    },
  });
  const anc = await createEvidenceAnchorService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: `${pfx}-anc` },
    { task_id: taskId, block_id: ingExec.result.block_ids[0], span: { start: 0, end: [...text].length }, quote: text },
  );
  const claim = await proposeClaimService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: `${pfx}-claim` },
    {
      task_id: taskId,
      question_id: 'q1',
      kind: 'reported_fact',
      statement: '组件甲 2.1 支持 Markdown 与文本 PDF 导入，尚未提供扫描 PDF OCR。',
      scope: { object: '组件甲', version: '2.1' },
    },
  );
  const link = await proposeEvidenceLinkService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: `${pfx}-link` },
    { claim_revision_id: claim.data.claim_revision_id, anchor_ids: [anc.data.anchor_id], relation: 'supports' },
  );
  const rev = await registerReviewRecordService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: `${pfx}-rev` },
    {
      subject_type: 'evidence_link_revision',
      subject_revision_id: link.data.evidence_link_revision_id,
      method: 'model',
      judgement: 'passed_model',
      rationale: '原文逐字支撑',
      reviewer_build: 'g1-model@1',
    },
  );
  const snap = await sealSnapshotService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: `${pfx}-snap`, expected_revision: 0, expected_spec_revision: 1 },
    {
      task_id: taskId,
      source_version_ids: [ingExec.result.source_version_id],
      parse_revision_ids: [ingExec.result.parse_revision_id],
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
    { idempotency_key: `${pfx}-rep` },
    {
      snapshot_id: snap.data.snapshot_id,
      report_template_id: `tpl_${pfx}`,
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
  return {
    project,
    ctx,
    corpus,
    policy,
    taskId,
    snapId: snap.data.snapshot_id,
    reportRevisionId: rep.data.report_revision_id,
  };
}

// ---------------------------------------------------------------------------
// E05 窗口 1（真实进程退出）：T1 受理提交后、派发前异常退出 → 重启恢复并无重复续跑
// ---------------------------------------------------------------------------

test('G1-E05-Window1（真实子进程退出）：T1 受理后、派发前崩溃 → 重启接管锁并从 accepted 干净续跑，零重复写入', async () => {
  await withG1Workspace(async (ws) => {
    const project = createProject(ws.db);
    const ctx = makeG1Context(project.project_id);
    const corpus = await createCorpus(ws.db, { project_id: project.project_id, name: 'E05-W1 语料' });
    const policy = await registerValidationPolicy(ws.db, ws.objectsRoot, ctx, {
      validation_policy_id: 'pol_e05_w1',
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
      { idempotency_key: 'e05-w1-task' },
      {
        goal: 'E05 窗口 1 崩溃恢复',
        questions: [{ question_id: 'q1', text: '恢复摄入', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: '2026-12-01T00:00:00Z',
        validation_policy_id: policy.validation_policy_id,
        report_template_id: 'tpl_e05',
        budget: G1_DEFAULT_BUDGET,
      },
    );
    const taskId = taskRes.data.task_id;
    const opFile = join(ws.dir, 'w1-op-id.txt');

    // 释放父进程锁与连接，让子进程真实持有调度权并执行 T1 后立刻异常退出。
    ws.runner.releaseOwnership();
    ws.db.close();

    const childScript = `
      import fs from 'node:fs';
      import {
        openDatabase,
        SingleProcessRunner,
        acceptSourceIngestService,
      } from ${JSON.stringify(CORE_INDEX_URL)};

      const db = openDatabase(process.env.DB_PATH);
      const runner = new SingleProcessRunner({ lockFilePath: process.env.LOCK_PATH });
      runner.acquireOwnership();
      const accepted = await acceptSourceIngestService(
        db,
        process.env.OBJECTS_ROOT,
        JSON.parse(process.env.CTX_JSON),
        { idempotency_key: 'e05-w1-ingest-op' },
        {
          task_id: process.env.TASK_ID,
          source_ref: { kind: 'upload_ref', upload_ref: 'e05_w1_doc' },
          corpus_id: process.env.CORPUS_ID,
        },
      );
      fs.writeFileSync(process.env.OP_FILE, accepted.operation_id, 'utf8');
      // 模拟 T1 受理落盘后、尚未派发外部/确定性执行前进程崩溃（不释放锁文件）。
      process.exit(41);
    `;

    const child = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], {
      env: {
        ...process.env,
        DB_PATH: ws.dbPath,
        OBJECTS_ROOT: ws.objectsRoot,
        LOCK_PATH: ws.lockFilePath,
        CTX_JSON: JSON.stringify(ctx),
        TASK_ID: taskId,
        CORPUS_ID: corpus.corpus_id,
        OP_FILE: opFile,
      },
      encoding: 'utf8',
    });
    assert.equal(child.status, 41, `子进程应在 T1 后以 41 退出，stderr=${child.stderr}`);
    const opId = fs.readFileSync(opFile, 'utf8').trim();
    assert.ok(opId.length > 0);
    assert.ok(fs.existsSync(ws.lockFilePath), '崩溃子进程应遗留锁文件于磁盘');

    // 父进程模拟重启：重开 SQLite、基于真实 OS PID 存活核验安全接管锁、调用 recoverTaskOnRestart。
    ws.db = openDatabase(ws.dbPath);
    const restartedRunner = new SingleProcessRunner({ lockFilePath: ws.lockFilePath });
    restartedRunner.acquireOwnership();
    ws.runner = restartedRunner;

    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM source WHERE project_id = ?`, project.project_id), 0);
    assert.equal(
      countRows(ws.db, `SELECT COUNT(*) AS n FROM operation_attempt WHERE project_id = ?`, project.project_id),
      0,
    );

    const rec = await restartedRunner.recoverTaskOnRestart({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      task_id: taskId,
    });
    assert.equal(rec.decision, 'resumable');
    assert.deepEqual(rec.resumable_operation_ids, [opId]);

    // 按恢复出的待执行操作完成 T2 摄入。
    const text = STARTER_DOC_A.blocks[0].text;
    const bytes = new TextEncoder().encode(text);
    const exec = await restartedRunner.executeSourceIngestOperation({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: opId,
      side_effect_class: 'deterministic',
      budget_reserve: { source_count: 1, source_bytes: bytes.byteLength },
      provider: {
        async fetchAndParse() {
          return {
            canonical_uri: STARTER_DOC_A.canonical_uri,
            version_label: '2.1',
            bytes,
            media_type: 'text/markdown',
            parser_build: 'g1-parser@1',
            normalizer_version: 'norm@1',
            config_hash: sha256Hex('cfg-w1'),
            quality: 0.96,
            blocks: [
              {
                ordinal: 0,
                block_type: 'paragraph',
                text,
                locator: { kind: 'text_block', block_ordinal: 0, display_line_start: 1 },
              },
            ],
          };
        },
      },
    });
    assert.equal(exec.attempt, 1);
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM source WHERE project_id = ?`, project.project_id), 1);
    assert.equal(
      countRows(ws.db, `SELECT COUNT(*) AS n FROM document_block WHERE project_id = ?`, project.project_id),
      1,
    );
    assert.equal(inspectOperationService(ws.db, ctx, { operation_id: opId }).status, 'succeeded');
  });
});

// ---------------------------------------------------------------------------
// E05 窗口 2（E05-A 真实进程退出）：派发提交后、外部调用前退出（覆盖 source.ingest 与 report.validate）
// ---------------------------------------------------------------------------

test('G1-E05-Window2（E05-A 真实子进程退出）：source.ingest 与 report.validate 派发后调用前崩溃 → 两次重启均保持 Reconciling、0 外部调用、held_unknown 保留', async () => {
  // 2a) source.ingest 外部 URI 派发后、调用前退出
  await withG1Workspace(async (ws) => {
    const project = createProject(ws.db);
    const ctx = makeG1Context(project.project_id);
    const corpus = await createCorpus(ws.db, { project_id: project.project_id, name: 'E05-W2a 语料' });
    const policy = await registerValidationPolicy(ws.db, ws.objectsRoot, ctx, {
      validation_policy_id: 'pol_e05_w2a',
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
      { idempotency_key: 'e05-w2a-task' },
      {
        goal: 'E05-A 外部资料派发崩溃',
        questions: [{ question_id: 'q1', text: '外部摄入恢复', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: '2026-12-01T00:00:00Z',
        validation_policy_id: policy.validation_policy_id,
        report_template_id: 'tpl_e05',
        budget: G1_DEFAULT_BUDGET,
      },
    );
    const taskId = taskRes.data.task_id;
    const acc = await acceptSourceIngestService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e05-w2a-ing' },
      {
        task_id: taskId,
        source_ref: { kind: 'approved_uri', uri: 'https://fictional.example.invalid/e05a/doc' },
        corpus_id: corpus.corpus_id,
      },
    );
    const counterFile = join(ws.dir, 'w2a-calls.txt');
    fs.writeFileSync(counterFile, '0', 'utf8');

    ws.runner.releaseOwnership();
    ws.db.close();

    const childScript = `
      import fs from 'node:fs';
      import { openDatabase, SingleProcessRunner } from ${JSON.stringify(CORE_INDEX_URL)};

      const db = openDatabase(process.env.DB_PATH);
      const runner = new SingleProcessRunner({ lockFilePath: process.env.LOCK_PATH });
      runner.acquireOwnership();
      await runner.executeSourceIngestOperation({
        db,
        objectsRoot: process.env.OBJECTS_ROOT,
        context: JSON.parse(process.env.CTX_JSON),
        operation_id: process.env.OP_ID,
        side_effect_class: 'external_side_effect',
        budget_reserve: { model_calls: 1, input_tokens: 200, output_tokens: 80, source_count: 1, source_bytes: 512 },
        external_request_id: 'ext_g1_w2a_1',
        provider: {
          async fetchAndParse() {
            const n = Number(fs.readFileSync(process.env.COUNTER_FILE, 'utf8'));
            fs.writeFileSync(process.env.COUNTER_FILE, String(n + 1), 'utf8');
            throw new Error('不应到达外部提供方');
          },
        },
        onAfterDispatchBeforeCall: () => {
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
        CTX_JSON: JSON.stringify(ctx),
        OP_ID: acc.operation_id,
        COUNTER_FILE: counterFile,
      },
      encoding: 'utf8',
    });
    assert.equal(child.status, 42, `子进程应在派发后调用前以 42 退出，stderr=${child.stderr}`);
    assert.equal(Number(fs.readFileSync(counterFile, 'utf8')), 0);

    // 连续两次关库重开恢复，均严格保持 reconciling + held_unknown + 0 次外部调用。
    for (let restartIdx = 0; restartIdx < 2; restartIdx += 1) {
      ws.db = openDatabase(ws.dbPath);
      const r = new SingleProcessRunner({ lockFilePath: ws.lockFilePath });
      r.acquireOwnership();
      ws.runner = r;
      const rec = await r.recoverTaskOnRestart({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ctx,
        task_id: taskId,
      });
      assert.equal(rec.decision, 'reconciling');
      assert.equal(rec.task_status, 'Reconciling');
      assert.equal(rec.reason_code, RESULT_UNKNOWN);
      assert.equal(rec.display_status, '等待核对');
      assert.deepEqual(rec.reconciling_operation_ids, [acc.operation_id]);
      assert.equal(rec.budget_usage.reserved_or_held_unknown.model_calls, 1);
      assert.equal(Number(fs.readFileSync(counterFile, 'utf8')), 0);
      assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM source WHERE project_id = ?`, project.project_id), 0);
      if (restartIdx === 0) {
        r.releaseOwnership();
        ws.db.close();
      }
    }

    // 显式核对结案为 failed（结算已消耗 1 model_call）→ 允许显式重试并成功提交。
    const settled = await ws.runner.reconcileOperationAttempt({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: acc.operation_id,
      attempt: 1,
      outcome: 'failed',
      budget_settled: { model_calls: 1, input_tokens: 0, output_tokens: 0, source_count: 0, source_bytes: 0 },
      receipt: { reconciled: 'confirmed_never_executed_remotely' },
    });
    assert.equal(settled.task_status, 'Running');
    assert.equal(settled.budget_state, 'settled');
    const text = STARTER_DOC_A.blocks[0].text;
    const bytes = new TextEncoder().encode(text);
    const retryOk = await ws.runner.executeSourceIngestOperation({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: acc.operation_id,
      side_effect_class: 'external_side_effect',
      budget_reserve: { source_count: 1, source_bytes: bytes.byteLength },
      provider: {
        async fetchAndParse() {
          return {
            canonical_uri: 'https://fictional.example.invalid/e05a/doc',
            version_label: '2.1',
            bytes,
            media_type: 'text/markdown',
            parser_build: 'g1-parser@1',
            normalizer_version: 'norm@1',
            config_hash: sha256Hex('cfg-w2a'),
            quality: 0.96,
            blocks: [
              {
                ordinal: 0,
                block_type: 'paragraph',
                text,
                locator: { kind: 'text_block', block_ordinal: 0, display_line_start: 1 },
              },
            ],
          };
        },
      },
    });
    assert.equal(retryOk.attempt, 2);
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM source WHERE project_id = ?`, project.project_id), 1);
  });

  // 2b) report.validate 外部语义复核派发后、调用前退出
  await withG1Workspace(async (ws) => {
    const f = await setupDraftReport(ws, { keyPrefix: 'w2b' });
    const valAcc = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      f.ctx,
      { idempotency_key: 'w2b-val-op' },
      { report_revision_id: f.reportRevisionId, validation_policy_id: f.policy.validation_policy_id },
    );
    const reviewCallsFile = join(ws.dir, 'w2b-review-calls.txt');
    fs.writeFileSync(reviewCallsFile, '0', 'utf8');

    ws.runner.releaseOwnership();
    ws.db.close();

    const childScript = `
      import fs from 'node:fs';
      import {
        openDatabase,
        SingleProcessRunner,
        executeReportValidationOperation,
      } from ${JSON.stringify(CORE_INDEX_URL)};

      const db = openDatabase(process.env.DB_PATH);
      const runner = new SingleProcessRunner({ lockFilePath: process.env.LOCK_PATH });
      runner.acquireOwnership();
      await executeReportValidationOperation({
        runner,
        db,
        objectsRoot: process.env.OBJECTS_ROOT,
        context: JSON.parse(process.env.CTX_JSON),
        operation_id: process.env.OP_ID,
        side_effect_class: 'external_side_effect',
        budget_reserve: { model_calls: 1, input_tokens: 400, output_tokens: 120 },
        external_request_id: 'ext_val_w2b_1',
        semantic_reviewer: {
          provider_kind: 'model',
          reviewer_build: 'ext-reviewer@1',
          async review() {
            const n = Number(fs.readFileSync(process.env.COUNTER_FILE, 'utf8'));
            fs.writeFileSync(process.env.COUNTER_FILE, String(n + 1), 'utf8');
            return { status: 'completed', findings: [] };
          },
        },
        onAfterDispatchBeforeCall: () => {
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
        CTX_JSON: JSON.stringify(f.ctx),
        OP_ID: valAcc.operation_id,
        COUNTER_FILE: reviewCallsFile,
      },
      encoding: 'utf8',
    });
    assert.equal(child.status, 42, `验证子进程应在派发后以 42 退出，stderr=${child.stderr}`);
    assert.equal(Number(fs.readFileSync(reviewCallsFile, 'utf8')), 0);

    // 两次重启恢复均保持 Reconciling、0 validation_run、0 delivery_receipt、0 次外部复核调用。
    for (let restartIdx = 0; restartIdx < 2; restartIdx += 1) {
      ws.db = openDatabase(ws.dbPath);
      const r = new SingleProcessRunner({ lockFilePath: ws.lockFilePath });
      r.acquireOwnership();
      ws.runner = r;
      const rec = await r.recoverTaskOnRestart({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: f.ctx,
        task_id: f.taskId,
      });
      assert.equal(rec.decision, 'reconciling');
      assert.equal(rec.task_status, 'Reconciling');
      assert.deepEqual(rec.reconciling_operation_ids, [valAcc.operation_id]);
      assert.equal(rec.budget_usage.reserved_or_held_unknown.model_calls, 1);
      assert.equal(Number(fs.readFileSync(reviewCallsFile, 'utf8')), 0);
      assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM validation_run`), 0);
      assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`), 0);
      if (restartIdx === 0) {
        r.releaseOwnership();
        ws.db.close();
      }
    }

    // 核对结案后重跑验证并完成交付。
    await ws.runner.reconcileOperationAttempt({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: f.ctx,
      operation_id: valAcc.operation_id,
      attempt: 1,
      outcome: 'failed',
      budget_settled: { model_calls: 1, input_tokens: 0, output_tokens: 0 },
    });
    const valOk = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: f.ctx,
      operation_id: valAcc.operation_id,
    });
    assert.equal(valOk.validation_run.delivery_eligibility, 'complete');
    const del = await deliverReportService(
      ws.db,
      ws.objectsRoot,
      f.ctx,
      { idempotency_key: 'w2b-deliver', expected_revision: 0, expected_spec_revision: 1 },
      { report_revision_id: f.reportRevisionId, validation_run_id: valOk.validation_run.validation_run_id },
    );
    assert.equal(del.data.delivery_status, 'delivered_complete');
  });
});

// ---------------------------------------------------------------------------
// E05 窗口 3（E05-B 真实进程退出）：T2 report.deliver 提交后、响应前退出 → 重启重放返回同一 delivery_id
// ---------------------------------------------------------------------------

test('G1-E05-Window3（E05-B 真实子进程退出）：report.deliver T2 提交后、响应写出前崩溃 → 重启重放返回同一 delivery_id 且仅 1 条交付回执', async () => {
  await withG1Workspace(async (ws) => {
    const f = await setupDraftReport(ws, { keyPrefix: 'w3' });
    const valAcc = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      f.ctx,
      { idempotency_key: 'w3-val' },
      { report_revision_id: f.reportRevisionId, validation_policy_id: f.policy.validation_policy_id },
    );
    const valExec = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: f.ctx,
      operation_id: valAcc.operation_id,
    });
    assert.equal(valExec.validation_run.delivery_eligibility, 'complete');

    ws.runner.releaseOwnership();
    ws.db.close();

    const childScript = `
      import { openDatabase, deliverReportService } from ${JSON.stringify(CORE_INDEX_URL)};

      const db = openDatabase(process.env.DB_PATH);
      await deliverReportService(
        db,
        process.env.OBJECTS_ROOT,
        JSON.parse(process.env.CTX_JSON),
        { idempotency_key: 'e05b-deliver-key', expected_revision: 0, expected_spec_revision: 1 },
        {
          report_revision_id: process.env.REPORT_REV_ID,
          validation_run_id: process.env.VAL_RUN_ID,
        },
      );
      // T2 交付短事务已提交落盘，但尚未向 stdout/调用方写出任何字节，进程立即崩溃退出。
      process.exit(43);
    `;

    const child = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], {
      env: {
        ...process.env,
        DB_PATH: ws.dbPath,
        OBJECTS_ROOT: ws.objectsRoot,
        CTX_JSON: JSON.stringify(f.ctx),
        REPORT_REV_ID: f.reportRevisionId,
        VAL_RUN_ID: valExec.validation_run.validation_run_id,
      },
      encoding: 'utf8',
    });
    assert.equal(child.status, 43, `交付子进程应在 T2 提交后以 43 退出，stderr=${child.stderr}`);
    assert.equal(Buffer.byteLength(child.stdout ?? '', 'utf8'), 0, '崩溃前写出的响应字节数必须为 0');

    // 父进程重启打开同一数据库，连续两次按原幂等键重放 report.deliver → 同一 delivery_id、0 重复记录。
    ws.db = openDatabase(ws.dbPath);
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`), 1);

    const replay1 = await deliverReportService(
      ws.db,
      ws.objectsRoot,
      f.ctx,
      { idempotency_key: 'e05b-deliver-key', expected_revision: 0, expected_spec_revision: 1 },
      {
        report_revision_id: f.reportRevisionId,
        validation_run_id: valExec.validation_run.validation_run_id,
      },
    );
    const replay2 = await deliverReportService(
      ws.db,
      ws.objectsRoot,
      f.ctx,
      { idempotency_key: 'e05b-deliver-key', expected_revision: 0, expected_spec_revision: 1 },
      {
        report_revision_id: f.reportRevisionId,
        validation_run_id: valExec.validation_run.validation_run_id,
      },
    );
    assert.equal(replay1.replayed, true);
    assert.equal(replay2.replayed, true);
    assert.equal(replay1.data.delivery_id, replay2.data.delivery_id);
    assert.equal(replay1.data.delivery_status, 'delivered_complete');
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`), 1);

    const art = readDeliveredArtifactService(ws.db, ws.objectsRoot, f.ctx, {
      delivery_id: replay1.data.delivery_id,
    });
    assert.ok(art.artifact_markdown.includes('组件甲 2.1'));
  });
});

// ---------------------------------------------------------------------------
// E06：取消任务后旧 worker 迟到提交（source.ingest + report.validate）均被 generation 拒绝，零污染零交付
// ---------------------------------------------------------------------------

test('G1-E06：取消任务后在途 source.ingest 与 report.validate 旧代次迟到提交均被 REVISION_CONFLICT 拒绝，零交付零业务污染', async () => {
  await withG1Workspace(async (ws) => {
    const f = await setupDraftReport(ws, { keyPrefix: 'e06' });
    const sourcesBefore = countRows(ws.db, `SELECT COUNT(*) AS n FROM source WHERE project_id = ?`, f.project.project_id);

    const ingOp = await acceptSourceIngestService(
      ws.db,
      ws.objectsRoot,
      f.ctx,
      { idempotency_key: 'e06-late-ing' },
      {
        task_id: f.taskId,
        source_ref: { kind: 'approved_uri', uri: 'https://fictional.example.invalid/e06/late' },
        corpus_id: f.corpus.corpus_id,
      },
    );
    const valOp = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      f.ctx,
      { idempotency_key: 'e06-late-val' },
      { report_revision_id: f.reportRevisionId, validation_policy_id: f.policy.validation_policy_id },
    );

    const ingLease = await ws.runner.claimAndMarkDispatched({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: f.ctx,
      operation_id: ingOp.operation_id,
      side_effect_class: 'external_side_effect',
      required_action: 'ingest',
      budget_reserve: { model_calls: 1, source_count: 1, source_bytes: 256 },
    });
    const valLease = await ws.runner.claimAndMarkDispatched({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: f.ctx,
      operation_id: valOp.operation_id,
      side_effect_class: 'external_side_effect',
      required_action: 'write',
      budget_reserve: { model_calls: 1, input_tokens: 300, output_tokens: 100 },
    });

    const { signal: valSignal, cleanup: cleanupSig } = ws.runner.registerOperationSignal(valOp.operation_id);
    const cancelled = await cancelResearchTaskService(
      ws.db,
      ws.objectsRoot,
      f.ctx,
      { idempotency_key: 'e06-cancel-task', expected_revision: 0 },
      { task_id: f.taskId, reason: 'E06 用户取消任务' },
      { onAfterCancelCommit: (ids) => ws.runner.notifyCancelled(ids) },
    );
    cleanupSig();

    assert.equal(valSignal.aborted, true);
    assert.equal(cancelled.data.task_status, 'Cancelled');
    assert.equal(cancelled.data.control_revision, 1);
    assert.equal(cancelled.data.held_unknown_attempt_refs.length, 2);

    // 旧代次 worker 迟到提交（source.ingest & report.validate）均被拒绝且业务回调永不执行。
    let bizMutations = 0;
    await expectRejectCode(
      ws.runner.commitOperationResult({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: f.ctx,
        lease: ingLease,
        outcome: 'succeeded',
        receipt: { late: 'ingest' },
        commitBusinessInTx: () => {
          bizMutations += 1;
        },
      }),
      REVISION_CONFLICT,
      'lease_generation_mismatch',
    );
    await expectRejectCode(
      ws.runner.commitOperationResult({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: f.ctx,
        lease: valLease,
        outcome: 'succeeded',
        receipt: { late: 'validate' },
        commitBusinessInTx: () => {
          bizMutations += 1;
        },
      }),
      REVISION_CONFLICT,
      'lease_generation_mismatch',
    );
    assert.equal(bizMutations, 0);
    assert.equal(
      countRows(ws.db, `SELECT COUNT(*) AS n FROM source WHERE project_id = ?`, f.project.project_id),
      sourcesBefore,
    );
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM validation_run`), 0);
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`), 0);

    // 取消后核对仅结算费用，绝不推进任务或写入业务对象。
    const postSettle = await ws.runner.reconcileOperationAttempt({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: f.ctx,
      operation_id: valOp.operation_id,
      attempt: valLease.attempt,
      outcome: 'succeeded',
      budget_settled: { model_calls: 1, input_tokens: 280, output_tokens: 90 },
      commitBusinessInTx: () => {
        bizMutations += 1;
      },
    });
    assert.equal(postSettle.mode, 'post_cancel_settlement');
    assert.equal(postSettle.task_status, 'Cancelled');
    assert.equal(postSettle.budget_state, 'settled');
    assert.equal(bizMutations, 0);
  });
});

// ---------------------------------------------------------------------------
// E07：外部动作 RESULT_UNKNOWN（source.ingest 与 report.validate）→ reconciling 禁止自动重放，核对后恢复
// ---------------------------------------------------------------------------

test('G1-E07：source.ingest 与 report.validate 外部 RESULT_UNKNOWN 均转入 reconciling，核对前禁止自动重放与重复领取', async () => {
  await withG1Workspace(async (ws) => {
    const f = await setupDraftReport(ws, { keyPrefix: 'e07' });

    // 1) source.ingest 外部网络超时 → RESULT_UNKNOWN
    const ingOp = await acceptSourceIngestService(
      ws.db,
      ws.objectsRoot,
      f.ctx,
      { idempotency_key: 'e07-ing-unknown' },
      {
        task_id: f.taskId,
        source_ref: { kind: 'approved_uri', uri: 'https://fictional.example.invalid/e07/timeout' },
        corpus_id: f.corpus.corpus_id,
      },
    );
    let ingCalls = 0;
    await expectRejectCode(
      ws.runner.executeSourceIngestOperation({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: f.ctx,
        operation_id: ingOp.operation_id,
        side_effect_class: 'external_side_effect',
        budget_reserve: { model_calls: 1, source_count: 1, source_bytes: 256 },
        provider: {
          async fetchAndParse() {
            ingCalls += 1;
            throw new Error('ETIMEDOUT: upstream closed without response');
          },
        },
      }),
      RESULT_UNKNOWN,
    );
    assert.equal(ingCalls, 1);

    // 核对前：research.resume 保持 reconciling 且不自动重放，直接重复 claim 被拒。
    const inspectedRec = inspectResearchTask(ws.db, ws.objectsRoot, f.ctx, { task_id: f.taskId });
    assert.equal(inspectedRec.status, 'Reconciling');
    const resumeBlocked = await resumeResearchTaskService(
      ws.db,
      ws.objectsRoot,
      f.ctx,
      { idempotency_key: 'e07-resume-while-reconciling', expected_revision: inspectedRec.control_revision },
      { task_id: f.taskId },
    );
    assert.equal(resumeBlocked.data.decision, 'reconciling');
    assert.equal(resumeBlocked.data.reason_code, RESULT_UNKNOWN);
    await expectRejectCode(
      ws.runner.claimAndMarkDispatched({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: f.ctx,
        operation_id: ingOp.operation_id,
        side_effect_class: 'external_side_effect',
        required_action: 'ingest',
      }),
      VALIDATION_BLOCKED,
      'invalid_state',
    );
    assert.equal(ingCalls, 1);

    // 模型主体禁止冒充可信服务执行核对。
    const modelCtx: RequestContext = makeG1Context(f.project.project_id, {
      principal_id: 'model_worker',
      principal_kind: 'model',
    });
    await expectRejectCode(
      ws.runner.reconcileOperationAttempt({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: modelCtx,
        operation_id: ingOp.operation_id,
        attempt: 1,
        outcome: 'failed',
        budget_settled: { model_calls: 1 },
      }),
      VALIDATION_BLOCKED,
      'model_principal_forbidden',
    );

    // 可信主体核对结案为 failed → 任务恢复 Running。
    await ws.runner.reconcileOperationAttempt({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: f.ctx,
      operation_id: ingOp.operation_id,
      attempt: 1,
      outcome: 'failed',
      budget_settled: { model_calls: 1, source_count: 0, source_bytes: 0 },
    });

    // 2) report.validate 外部语义复核抛出网络异常 → RESULT_UNKNOWN + Reconciling + 0 validation_run
    const valOp = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      f.ctx,
      { idempotency_key: 'e07-val-unknown' },
      { report_revision_id: f.reportRevisionId, validation_policy_id: f.policy.validation_policy_id },
    );
    let revCalls = 0;
    const flakyReviewer: SemanticReviewProvider = {
      provider_kind: 'model',
      reviewer_build: 'e07-flaky-model@1',
      async review() {
        revCalls += 1;
        throw new Error('ECONNRESET: semantic model response lost');
      },
    };
    await expectRejectCode(
      executeReportValidationOperation({
        runner: ws.runner,
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: f.ctx,
        operation_id: valOp.operation_id,
        side_effect_class: 'external_side_effect',
        budget_reserve: { model_calls: 1, input_tokens: 500, output_tokens: 150 },
        semantic_reviewer: flakyReviewer,
      }),
      RESULT_UNKNOWN,
    );
    assert.equal(revCalls, 1);
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM validation_run`), 0);
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`), 0);
    assert.equal(inspectOperationService(ws.db, f.ctx, { operation_id: valOp.operation_id }).status, 'reconciling');

    // 核对结案为 failed 后，用稳定复核提供方显式重跑验证并交付成功。
    await ws.runner.reconcileOperationAttempt({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: f.ctx,
      operation_id: valOp.operation_id,
      attempt: 1,
      outcome: 'failed',
      budget_settled: { model_calls: 1, input_tokens: 500, output_tokens: 0 },
    });
    const valPassed = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: f.ctx,
      operation_id: valOp.operation_id,
      semantic_reviewer: {
        provider_kind: 'model',
        reviewer_build: 'e07-stable-model@1',
        async review() {
          return { status: 'completed', findings: [], budget_actual: { model_calls: 1 } };
        },
      },
    });
    assert.equal(valPassed.validation_run.delivery_eligibility, 'complete');
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM validation_run`), 1);
  });
});

// ---------------------------------------------------------------------------
// E12：预算上限、RESULT_UNKNOWN 持续占位、墙钟截止、可审计已用/占位/剩余与追加预算后恢复
// ---------------------------------------------------------------------------

test('G1-E12：RESULT_UNKNOWN 保留 held_unknown 不归零、耗尽预算/墙钟截止停派发并转 Paused、用户修订追加预算后恢复', async () => {
  await withG1Workspace(async (ws) => {
    const project = createProject(ws.db);
    const ctx = makeG1Context(project.project_id);
    const corpus = await createCorpus(ws.db, { project_id: project.project_id, name: 'E12 预算语料' });
    const policy = await registerValidationPolicy(ws.db, ws.objectsRoot, ctx, {
      validation_policy_id: 'pol_e12',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });
    const tightBudget = {
      max_model_calls: 2,
      max_input_tokens: 4000,
      max_output_tokens: 2000,
      max_source_count: 2,
      max_source_bytes: 1000,
      deadline_at: '2099-01-01T00:00:00.000Z',
    };
    const taskRes = await createResearchTask(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e12-task' },
      {
        goal: 'E12 预算与重试记账测试',
        questions: [{ question_id: 'q1', text: '预算控制', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: '2026-12-01T00:00:00Z',
        validation_policy_id: policy.validation_policy_id,
        report_template_id: 'tpl_e12',
        budget: tightBudget,
      },
    );
    const taskId = taskRes.data.task_id;

    // 1) Op 1 触发 RESULT_UNKNOWN：保留 held_unknown（绝不释放为零）。
    const op1 = await acceptSourceIngestService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e12-op-1' },
      {
        task_id: taskId,
        source_ref: { kind: 'approved_uri', uri: 'https://fictional.example.invalid/e12/1' },
        corpus_id: corpus.corpus_id,
      },
    );
    await expectRejectCode(
      ws.runner.executeSourceIngestOperation({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ctx,
        operation_id: op1.operation_id,
        side_effect_class: 'external_side_effect',
        budget_reserve: { model_calls: 1, input_tokens: 500, output_tokens: 100, source_count: 1, source_bytes: 200 },
        provider: {
          async fetchAndParse() {
            throw new Error('ECONNRESET: result unknown');
          },
        },
      }),
      RESULT_UNKNOWN,
    );

    const viewHeld = inspectResearchTask(ws.db, ws.objectsRoot, ctx, { task_id: taskId });
    assert.equal(viewHeld.status, 'Reconciling');
    assert.equal(viewHeld.budget_usage.settled.model_calls, 0);
    assert.equal(viewHeld.budget_usage.reserved_or_held_unknown.model_calls, 1);
    assert.equal(viewHeld.budget_usage.total_committed.model_calls, 1);
    assert.equal(viewHeld.budget_usage.total_committed.source_bytes, 200);

    // 2) 核对结案为 failed（确认消耗 1 次配额）并重试 Op 1 成功（消耗第 2 次配额 → 2/2 耗尽）。
    await ws.runner.reconcileOperationAttempt({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: op1.operation_id,
      attempt: 1,
      outcome: 'failed',
      budget_settled: { model_calls: 1, input_tokens: 500, output_tokens: 100, source_count: 1, source_bytes: 200 },
    });
    const docText = '预算内第 2 次尝试成功摄入正文。';
    const docBytes = new TextEncoder().encode(docText);
    await ws.runner.executeSourceIngestOperation({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: op1.operation_id,
      side_effect_class: 'deterministic',
      budget_reserve: { model_calls: 1, input_tokens: 400, output_tokens: 100, source_count: 1, source_bytes: 200 },
      provider: {
        async fetchAndParse() {
          return {
            canonical_uri: 'https://fictional.example.invalid/e12/1',
            version_label: '1.0',
            bytes: docBytes,
            media_type: 'text/markdown',
            parser_build: 'g1-parser@1',
            normalizer_version: 'norm@1',
            config_hash: sha256Hex('cfg-e12'),
            quality: 0.96,
            usage: { model_calls: 1, input_tokens: 400, output_tokens: 100, source_count: 1, source_bytes: 200 },
            blocks: [
              {
                ordinal: 0,
                block_type: 'paragraph',
                text: docText,
                locator: { kind: 'text_block', block_ordinal: 0, display_line_start: 1 },
              },
            ],
          };
        },
      },
    });

    // 3) Op 2 触及预算上限 → BUDGET_EXHAUSTED、0 次外部调用、任务进入 Paused、用户清晰看到已用与剩余=0。
    const op2 = await acceptSourceIngestService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e12-op-2' },
      { task_id: taskId, source_ref: { kind: 'upload_ref', upload_ref: 'e12_doc_2' }, corpus_id: corpus.corpus_id },
    );
    let op2Calls = 0;
    const budgetErr = await expectRejectCode(
      ws.runner.executeSourceIngestOperation({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ctx,
        operation_id: op2.operation_id,
        budget_reserve: { model_calls: 1, source_count: 1, source_bytes: 100 },
        provider: {
          async fetchAndParse() {
            op2Calls += 1;
            throw new Error('超预算不得调用');
          },
        },
      }),
      BUDGET_EXHAUSTED,
    );
    assert.equal(op2Calls, 0);
    const remaining = budgetErr.details.remaining as Record<string, number>;
    assert.equal(remaining.model_calls, 0);
    assert.equal(remaining.source_count, 0);

    const viewPaused = inspectResearchTask(ws.db, ws.objectsRoot, ctx, { task_id: taskId });
    assert.equal(viewPaused.status, 'Paused');
    assert.equal(viewPaused.budget_usage.settled.model_calls, 2);
    assert.equal(viewPaused.budget_usage.total_committed.model_calls, 2);

    // 不追加预算直接恢复 → BUDGET_EXHAUSTED；用户通过 research.revise 追加预算后可恢复执行。
    await expectRejectCode(
      resumeResearchTaskService(
        ws.db,
        ws.objectsRoot,
        ctx,
        { idempotency_key: 'e12-resume-blocked', expected_revision: viewPaused.control_revision },
        { task_id: taskId },
      ),
      BUDGET_EXHAUSTED,
    );
    const revised = await reviseResearchTask(
      ws.db,
      ws.objectsRoot,
      ctx,
      {
        idempotency_key: 'e12-revise-budget',
        expected_revision: viewPaused.control_revision,
        expected_spec_revision: viewPaused.spec_revision,
      },
      {
        task_id: taskId,
        spec_patch: {
          budget: { ...tightBudget, max_model_calls: 4, max_source_count: 4, max_source_bytes: 4000 },
        },
      },
    );
    const resumed = await resumeResearchTaskService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e12-resume-ok', expected_revision: revised.data.control_revision },
      { task_id: taskId },
    );
    assert.equal(resumed.data.decision, 'resumed');
    assert.equal(resumed.data.task_status, 'Running');

    // 4) 墙钟截止时间已过 → 派发即拒绝 BUDGET_EXHAUSTED(deadline_exceeded) 且暂停任务。
    const expiredTask = await createResearchTask(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e12-expired-task' },
      {
        goal: 'E12 墙钟超期任务',
        questions: [{ question_id: 'q1', text: '超期拦截', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: '2026-12-01T00:00:00Z',
        validation_policy_id: policy.validation_policy_id,
        report_template_id: 'tpl_e12',
        budget: { ...tightBudget, deadline_at: '2020-01-01T00:00:00.000Z' },
      },
    );
    const expOp = await acceptSourceIngestService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'e12-exp-op' },
      { task_id: expiredTask.data.task_id, source_ref: { kind: 'upload_ref', upload_ref: 'e12_exp' } },
    );
    await expectRejectCode(
      ws.runner.claimAndMarkDispatched({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ctx,
        operation_id: expOp.operation_id,
        side_effect_class: 'deterministic',
        required_action: 'ingest',
      }),
      BUDGET_EXHAUSTED,
      'deadline_exceeded',
    );
    assert.equal(inspectResearchTask(ws.db, ws.objectsRoot, ctx, { task_id: expiredTask.data.task_id }).status, 'Paused');
  });
});

// ---------------------------------------------------------------------------
// E14：v1 旧库备份、迁移与重复迁移、5 类缺口扫描、缺失材料诚实拒绝假恢复、写入 v2 后禁止回滚
// ---------------------------------------------------------------------------

test('G1-E14：v1 旧库备份核验、幂等迁移至 v2、五类缺口扫描不破坏旧记录、缺材料拒绝假装恢复且写 v2 后阻断回滚', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pra-g1-e14-'));
  const dbPath = join(dir, 'legacy-v1.db');
  const objectsRoot = join(dir, 'objects');
  const lockFilePath = join(dir, 'runner.lock');
  const preBackupPath = join(dir, 'backups', 'manual-v1.bak.db');
  const migBackupPath = join(dir, 'backups', 'migrate-v1.bak.db');

  let db = openDatabase(dbPath);
  const runner = new SingleProcessRunner({ lockFilePath, runnerId: 'runner_e14' });
  try {
    // 1) 初始化真实 v1 数据库并写入 5 类历史遗留记录。
    await initializeSchema(db);
    assert.equal(readSchemaVersion(db), SCHEMA_VERSION);

    const now = '2026-12-01T00:00:00.000Z';
    const hashA = sha256Hex('legacy-a');
    const hashB = sha256Hex('legacy-b');
    const hashC = sha256Hex('legacy-c');
    const prjId = 'prj_legacy_e14';
    const taskId = 'task_legacy_e14';
    const snapId = 'snap_legacy_e14';
    const snapCanonId = 'snap_legacy_canon_e14';
    const rrNonCanonId = 'rr_legacy_noncanon_e14';
    const rrMissingPayloadId = 'rr_legacy_nopayload_e14';
    const opId = 'op_legacy_running_e14';

    db.prepare(`INSERT INTO project (project_id, policy_epoch, created_at) VALUES (?, 'epoch-0', ?)`).run(prjId, now);
    db.prepare(
      `INSERT INTO task (project_id, task_id, status, spec_revision, control_revision, created_at)
       VALUES (?, ?, 'Running', 1, 0, ?)`,
    ).run(prjId, taskId, now);
    db.prepare(
      `INSERT INTO operation (project_id, operation_id, operation_kind, idempotency_key, intent_hash,
                              status, lease_generation, attempt, receipt, created_at, updated_at)
       VALUES (?, ?, 'source.ingest', 'legacy-k1', ?, 'running', 0, 1, null, ?, ?)`,
    ).run(prjId, opId, hashA, now, now);
    db.prepare(
      `INSERT INTO research_snapshot (project_id, snapshot_id, task_id, state, task_spec_revision,
                                      question_ids, source_version_ids, parse_revision_ids,
                                      claim_revision_ids, evidence_link_revision_ids,
                                      review_record_ids, claim_dependency_ids, retrieval_config,
                                      validation_policy_id, policy_epoch, sealed_manifest_hash, sealed_at)
       VALUES (?, ?, ?, 'sealed', 'spec_v1', '["q1"]', '[]', '[]', '[]', '[]', '[]', '[]', '{}',
               'pol_legacy_missing', 'epoch-0', ?, ?)`,
    ).run(prjId, snapId, taskId, hashA, now);
    db.prepare(
      `INSERT INTO research_snapshot (project_id, snapshot_id, task_id, state, task_spec_revision,
                                      question_ids, source_version_ids, parse_revision_ids,
                                      claim_revision_ids, evidence_link_revision_ids,
                                      review_record_ids, claim_dependency_ids, retrieval_config,
                                      validation_policy_id, policy_epoch, sealed_manifest_hash, sealed_at)
       VALUES (?, ?, ?, 'sealed', '1', '["q1"]', '[]', '[]', '[]', '[]', '[]', '[]', '{}',
               'pol_legacy_missing', 'epoch-0', ?, ?)`,
    ).run(prjId, snapCanonId, taskId, hashB, now);
    db.prepare(
      `INSERT INTO report_revision (project_id, report_revision_id, snapshot_id, tree_hash,
                                    citation_manifest_hash, artifact_hash, validation_policy_id,
                                    validation_run_id, delivery_status, review_level)
       VALUES (?, ?, ?, ?, ?, ?, 'pol_legacy_missing', null, 'draft', 'model_assisted')`,
    ).run(prjId, rrNonCanonId, snapId, hashA, hashB, hashC);
    db.prepare(
      `INSERT INTO report_revision (project_id, report_revision_id, snapshot_id, tree_hash,
                                    citation_manifest_hash, artifact_hash, validation_policy_id,
                                    validation_run_id, delivery_status, review_level)
       VALUES (?, ?, ?, ?, ?, ?, 'pol_legacy_missing', null, 'draft', 'model_assisted')`,
    ).run(prjId, rrMissingPayloadId, snapCanonId, hashA, hashB, hashC);

    // 2) 迁移前显式备份核验 + 正式迁移至 v2 + 重复幂等迁移。
    const manualBak = backupAndVerifyDatabase(db, preBackupPath);
    assert.equal(manualBak.quick_check, 'ok');
    assert.equal(manualBak.schema_version, '1');

    const mig1 = await migrateToLatest(db, { backupPath: migBackupPath });
    assert.equal(mig1.status, 'migrated');
    assert.equal(mig1.current_version, SCHEMA_VERSION_V2);
    assert.equal(assertV2SchemaReady(db), true);

    const mig2 = await migrateToLatest(db, { backupPath: migBackupPath });
    assert.equal(mig2.status, 'already_v2');
    assert.equal(mig2.backup, null);

    // 3) 五类缺口扫描：全部如实检出，且旧快照的非规范 task_spec_revision='spec_v1' 绝未被静默改写。
    const scan = scanLegacyV1Database(db);
    assert.equal(scan.has_legacy_gaps, true);
    assert.equal(scan.missing_task_spec.length, 1);
    assert.equal(scan.missing_report_payload.length, 2);
    assert.deepEqual(
      scan.legacy_spec_revision_format.map((x) => [x.snapshot_id, x.raw_task_spec_revision]),
      [[snapId, 'spec_v1']],
    );
    assert.deepEqual(
      scan.legacy_unlinked_operation.map((x) => x.operation_id),
      [opId],
    );
    assert.equal(scan.missing_policy_revision.length, 1);

    const rawSnap = db
      .prepare(`SELECT task_spec_revision, sealed_manifest_hash FROM research_snapshot WHERE snapshot_id = ?`)
      .get(snapId) as { task_spec_revision: string; sealed_manifest_hash: string };
    assert.equal(rawSnap.task_spec_revision, 'spec_v1');
    assert.equal(rawSnap.sealed_manifest_hash, hashA);

    // 4) 缺失恢复材料或非规范历史快照的旧任务与报告：服务层诚实拒绝，绝不假装恢复成功。
    const ctx = makeG1Context(prjId);
    const inspectedTask = inspectResearchTask(db, objectsRoot, ctx, { task_id: taskId });
    assert.equal(inspectedTask.current_spec, null);
    assert.equal(inspectedTask.missing_recovery_material.has_missing, true);
    assert.ok(inspectedTask.missing_recovery_material.reasons.length > 0);

    expectThrowCode(
      () => inspectReportRevisionService(db, objectsRoot, ctx, { report_revision_id: rrNonCanonId }),
      VALIDATION_BLOCKED,
      'invalid_spec_revision_format',
    );
    expectThrowCode(
      () => inspectReportRevisionService(db, objectsRoot, ctx, { report_revision_id: rrMissingPayloadId }),
      VALIDATION_BLOCKED,
      'missing_recovery_material',
    );
    await expectRejectCode(
      resumeResearchTaskService(
        db,
        objectsRoot,
        ctx,
        { idempotency_key: 'e14-resume-legacy', expected_revision: 0 },
        { task_id: taskId },
      ),
      VALIDATION_BLOCKED,
      'missing_recovery_material',
    );

    runner.acquireOwnership();
    const restartLegacy = await runner.recoverTaskOnRestart({
      db,
      objectsRoot,
      context: ctx,
      task_id: taskId,
    });
    assert.equal(restartLegacy.decision, 'missing_recovery_material');
    assert.ok(restartLegacy.missing_recovery_material.length > 0);

    // 5) 写入 v2 业务数据前允许回滚核验；写入 v2 业务数据后阻断回滚至 v1，且 v1 备份文件始终完好可读。
    assert.equal(hasV2Data(db), false);
    assert.equal(assertSafeToRollbackToV1(db), true);

    const corpus = await createCorpus(db, { project_id: prjId, name: 'v2 新语料' });
    const polV2 = await registerValidationPolicy(db, objectsRoot, ctx, {
      validation_policy_id: 'pol_v2_new',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });
    await createResearchTask(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'e14-v2-task' },
      {
        goal: '迁移后新建的 v2 任务',
        questions: [{ question_id: 'q1', text: 'v2 任务正常运行', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: '2026-12-01T00:00:00Z',
        validation_policy_id: polV2.validation_policy_id,
        report_template_id: 'tpl_v2',
        budget: G1_DEFAULT_BUDGET,
      },
    );
    assert.equal(hasV2Data(db), true);
    expectThrowCode(() => assertSafeToRollbackToV1(db), VALIDATION_BLOCKED);

    // 独立验证备份文件保持完整 v1 状态。
    const bakDb = new DatabaseSync(migBackupPath);
    try {
      assert.equal(readSchemaVersion(bakDb), '1');
      const bakSnap = bakDb
        .prepare(`SELECT task_spec_revision FROM research_snapshot WHERE snapshot_id = ?`)
        .get(snapId) as { task_spec_revision: string };
      assert.equal(bakSnap.task_spec_revision, 'spec_v1');
    } finally {
      bakDb.close();
    }
  } finally {
    try {
      runner.releaseOwnership();
    } catch {
      // ignore cleanup
    }
    try {
      db.close();
    } catch {
      // ignore cleanup
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
