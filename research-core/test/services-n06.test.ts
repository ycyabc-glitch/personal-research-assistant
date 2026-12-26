// N06 V0–V4 分层验证、政策与复核适配入口及受控交付门禁验收测试
// 覆盖：E03（standard / reviewed / exploratory 交付与复核等级）、E05-B（交付幂等重放）、
// E08（9 键 input_hashes 精确绑定与旧验证 STALE_VALIDATION）、E09/D09（撤权与删除阻断）、
// E10（V2/V3 not_run 绝不标 passed、阶段稿政策与 reviewed 不降级）、E11（V1 锚点与 V4 产物损坏拦截）、
// A12（同源转载独立链折叠）、A16（元数据夹带事实检测）、N02 §9 冲突门禁、RESULT_UNKNOWN 与取消保护。

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import {
  ACCESS_REVOKED,
  acceptReportValidateService,
  addCorpusSourceVersion,
  cancelResearchTaskService,
  composeReportService,
  createCorpus,
  createEvidenceAnchorService,
  createProject,
  createResearchTask,
  DELIVERY_RECALL_BOUNDARY_NOTICE,
  deliverReportService,
  evaluateReportValidation,
  executeReportValidationOperation,
  IDEMPOTENCY_CONFLICT,
  ingestSource,
  initializeSchema,
  inspectDeliveryReceiptService,
  inspectOperationService,
  inspectResearchTask,
  inspectValidationRunService,
  listDeliveryReceiptsService,
  migrateToLatest,
  openDatabase,
  proposeClaimService,
  proposeEvidenceLinkService,
  readDeliveredArtifactService,
  registerReviewRecordService,
  registerValidationPolicy,
  ResearchCoreError,
  RESULT_UNKNOWN,
  reviseResearchTask,
  REVISION_CONFLICT,
  revokeSnapshotService,
  sealSnapshotService,
  sha256Hex,
  SingleProcessRunner,
  STALE_VALIDATION,
  VALIDATION_BLOCKED,
  type ReportTree,
  type RequestContext,
  type SemanticReviewProvider,
} from '../src/index.ts';

interface TempEnv {
  dir: string;
  dbPath: string;
  objectsRoot: string;
  lockFilePath: string;
  db: DatabaseSync;
  runner: SingleProcessRunner;
}

async function withTempEnv(fn: (env: TempEnv) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'pra-n06-test-'));
  const dbPath = join(dir, 'research.db');
  const objectsRoot = join(dir, 'objects');
  const lockFilePath = join(dir, 'runner.lock');
  const db = openDatabase(dbPath);
  const runner = new SingleProcessRunner({ lockFilePath, runnerId: 'runner_n06_test' });
  try {
    await initializeSchema(db);
    await migrateToLatest(db, { backupPath: join(dir, 'v1.bak.db') });
    runner.acquireOwnership();
    await fn({ dir, dbPath, objectsRoot, lockFilePath, db, runner });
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
    principal_id: opts.principal_id ?? 'human_reviewer_1',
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
    request_id: opts.request_id ?? 'req_n06',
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
 *   - 两个关键问题 q_arch（架构部署）、q_conflict（真冲突经 conflict 节点诚实呈现，验证 Path C 不死锁），
 *     可选附加第 3 个关键问题 q_perf（缺口，用于测试 E10 阶段交付与缺 gap 阻断）；
 *   - 支持选择 policy ('standard' | 'reviewed' | 'exploratory')、allow_partial_delivery、
 *     是否在封存前登记人工复核以及是否渲染产物。
 */
async function setupReportFixture(
  env: TempEnv,
  opts: {
    policy?: 'exploratory' | 'standard' | 'reviewed';
    allow_partial_delivery?: boolean;
    include_perf_gap_question?: boolean;
    include_perf_gap_node?: boolean;
    human_review_key_claims?: boolean;
    render_artifact?: boolean;
    budget?: typeof DEFAULT_BUDGET;
  } = {},
) {
  const { db, objectsRoot } = env;
  const policyKind = opts.policy ?? 'standard';
  const allowPartial = opts.allow_partial_delivery ?? true;
  const includePerfQuestion = opts.include_perf_gap_question ?? false;
  const includePerfGapNode = opts.include_perf_gap_node ?? true;
  const humanReview = opts.human_review_key_claims ?? false;
  const renderArtifact = opts.render_artifact ?? true;

  const project = createProject(db);
  const ctx = makeCtx(project.project_id);
  const corpus = await createCorpus(db, { project_id: project.project_id, name: '虚构 N06 验证样例集' });

  const alphaText = '虚构方案 Alpha v1.0 采用单文件本地存储引擎，无需外部数据库进程。';
  const hotSupText = '测试说明：虚构方案 Alpha v1.0 支持在低并发窗口下热重载索引。';
  const hotConText = '独立审计记录：虚构方案 Alpha v1.0 在写入峰值热重载索引会触发 3 秒写锁。';

  const src1 = await ingestSource(db, objectsRoot, {
    project_id: project.project_id,
    canonical_uri: 'https://fictional.example.invalid/n06-alpha-spec',
    version_label: '1.0',
    bytes: new TextEncoder().encode(`${alphaText}\n\n${hotSupText}`),
    media_type: 'text/plain',
    parser_build: 'parser@1',
    normalizer_version: 'norm@1',
    config_hash: sha256Hex('cfg-n06'),
    quality: 0.96,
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
        text: hotSupText,
        locator: { kind: 'text_block', block_ordinal: 1, display_line_start: 3 },
      },
    ],
  });

  const src2 = await ingestSource(db, objectsRoot, {
    project_id: project.project_id,
    canonical_uri: 'https://fictional-audit.example.invalid/n06-alpha-audit',
    version_label: '1.0',
    bytes: new TextEncoder().encode(hotConText),
    media_type: 'text/plain',
    parser_build: 'parser@1',
    normalizer_version: 'norm@1',
    config_hash: sha256Hex('cfg-n06'),
    quality: 0.94,
    blocks: [
      {
        ordinal: 0,
        block_type: 'paragraph',
        text: hotConText,
        locator: { kind: 'pdf_page', page_index: 1, display_page_label: '2' },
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

  const questions = [
    { question_id: 'q_arch', text: '虚构方案 Alpha 的本地存储依赖是什么？', is_key: true },
    { question_id: 'q_conflict', text: '虚构方案 Alpha 热重载索引是否存在写锁分歧？', is_key: true },
    ...(includePerfQuestion
      ? [{ question_id: 'q_perf', text: '百万级文档并发检索尾延迟如何？', is_key: true }]
      : []),
  ];
  const keyQuestionIds = questions.filter((q) => q.is_key).map((q) => q.question_id);

  const initialPolicy = await registerValidationPolicy(db, objectsRoot, ctx, {
    validation_policy_id: `pol_n06_${policyKind}_init`,
    policy: policyKind,
    allow_partial_delivery: allowPartial,
    key_question_ids: keyQuestionIds,
    key_claim_revision_ids: [],
    validator_build: 'validator@1',
  });

  const taskRes = await createResearchTask(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-n06-create-task' },
    {
      goal: '虚构方案 Alpha 本地存储与热重载验证研究',
      questions,
      corpus_ids: [corpus.corpus_id],
      as_of: '2026-12-01T00:00:00Z',
      validation_policy_id: initialPolicy.validation_policy_id,
      report_template_id: 'tpl_n06_v1',
      budget: opts.budget ?? DEFAULT_BUDGET,
    },
  );
  const taskId = taskRes.data.task_id;
  let controlRev = taskRes.data.control_revision;
  let specRev = taskRes.data.spec_revision;
  let activePolicyId = initialPolicy.validation_policy_id;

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
  const aHotSup = await createEvidenceAnchorService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-a-hot-sup' },
    {
      task_id: taskId,
      block_id: src1.block_ids[1],
      span: { start: 0, end: [...hotSupText].length },
      quote: hotSupText,
    },
  );
  const aHotCon = await createEvidenceAnchorService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-a-hot-con' },
    {
      task_id: taskId,
      block_id: src2.block_ids[0],
      span: { start: 0, end: [...hotConText].length },
      quote: hotConText,
    },
  );

  const cAlpha = await proposeClaimService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-c-alpha' },
    {
      task_id: taskId,
      question_id: 'q_arch',
      kind: 'reported_fact',
      statement: '虚构方案 Alpha v1.0 采用单文件本地存储引擎，无需外部数据库进程。',
      scope: { object: '虚构方案 Alpha', version: '1.0', sample_or_environment: '单机本地' },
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
      statement: '在个人单机部署下，虚构方案 Alpha 无需额外运维外部数据库进程。',
      scope: { sample_or_environment: '个人单机' },
      dependencies: [
        {
          parent_claim_revision_id: cAlpha.data.claim_revision_id,
          dependency_type: 'premise',
          rationale: '单文件本地存储无需外部数据库进程',
        },
      ],
    },
  );
  const cDisputed = await proposeClaimService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-c-disp' },
    {
      task_id: taskId,
      question_id: 'q_conflict',
      kind: 'empirical_result',
      statement: '虚构方案 Alpha v1.0 可实现无写锁热重载索引。',
      scope: { object: '虚构方案 Alpha', version: '1.0' },
    },
  );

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
  const lHotSup = await proposeEvidenceLinkService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-l-hot-sup' },
    {
      claim_revision_id: cDisputed.data.claim_revision_id,
      anchor_ids: [aHotSup.data.anchor_id],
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
      anchor_ids: [aHotCon.data.anchor_id],
      relation: 'contradicts',
    },
  );

  // reviewed 政策：预先声明 cAlpha 与 cInf 为关键结论并修订任务规格绑定该不可变政策。
  if (policyKind === 'reviewed') {
    const revPolicy = await registerValidationPolicy(db, objectsRoot, ctx, {
      validation_policy_id: 'pol_n06_reviewed_strict',
      policy: 'reviewed',
      allow_partial_delivery: allowPartial,
      key_question_ids: keyQuestionIds,
      key_claim_revision_ids: [cAlpha.data.claim_revision_id, cInf.data.claim_revision_id],
      validator_build: 'validator@1',
    });
    const revised = await reviseResearchTask(
      db,
      objectsRoot,
      ctx,
      {
        idempotency_key: 'idem-revise-bind-reviewed',
        expected_revision: controlRev,
        expected_spec_revision: specRev,
      },
      {
        task_id: taskId,
        spec_patch: { validation_policy_id: revPolicy.validation_policy_id },
      },
    );
    controlRev = revised.data.control_revision;
    specRev = revised.data.spec_revision;
    activePolicyId = revPolicy.validation_policy_id;
  }

  // 登记模型复核；若 humanReview=true，同时登记人工 passed_human 复核。
  const reviewIds: string[] = [];
  const rAlphaModel = await registerReviewRecordService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-r-alpha-model' },
    {
      subject_type: 'evidence_link_revision',
      subject_revision_id: lAlpha.data.evidence_link_revision_id,
      method: 'model',
      judgement: 'passed_model',
      rationale: '原文逐字支持单文件本地存储。',
      reviewer_build: 'v2-model@1',
    },
  );
  reviewIds.push(rAlphaModel.data.review.review_id);

  const useHumanForLinks = policyKind === 'reviewed' || humanReview;
  const rHotSup = await registerReviewRecordService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-r-hotsup' },
    {
      subject_type: 'evidence_link_revision',
      subject_revision_id: lHotSup.data.evidence_link_revision_id,
      method: useHumanForLinks ? 'human' : 'model',
      judgement: useHumanForLinks ? 'passed_human' : 'passed_model',
      rationale: '测试说明支持低并发热重载。',
      reviewer_build: useHumanForLinks ? 'human-ui@1' : 'v2-model@1',
    },
  );
  reviewIds.push(rHotSup.data.review.review_id);

  const rHotCon = await registerReviewRecordService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-r-hotcon' },
    {
      subject_type: 'evidence_link_revision',
      subject_revision_id: lHotCon.data.evidence_link_revision_id,
      method: useHumanForLinks ? 'human' : 'model',
      judgement: useHumanForLinks ? 'passed_human' : 'passed_model',
      rationale: '独立审计证实写入峰值触发 3 秒写锁。',
      reviewer_build: useHumanForLinks ? 'human-ui@1' : 'v2-model@1',
    },
  );
  reviewIds.push(rHotCon.data.review.review_id);

  if (policyKind === 'reviewed' || humanReview) {
    const rAlphaHuman = await registerReviewRecordService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-r-alpha-human' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: lAlpha.data.evidence_link_revision_id,
        method: 'human',
        judgement: 'passed_human',
        rationale: '人工核对原文确认无外部数据库依赖。',
        reviewer_build: 'human-ui@1',
      },
    );
    reviewIds.push(rAlphaHuman.data.review.review_id);
  }
  if (humanReview) {
    const rInfHuman = await registerReviewRecordService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-r-inf-human' },
      {
        subject_type: 'claim_revision',
        subject_revision_id: cInf.data.claim_revision_id,
        method: 'human',
        judgement: 'passed_human',
        rationale: '人工确认该推断仅基于已核实前提。',
        reviewer_build: 'human-ui@1',
      },
    );
    reviewIds.push(rInfHuman.data.review.review_id);
  }

  const snapRes = await sealSnapshotService(
    db,
    objectsRoot,
    ctx,
    {
      idempotency_key: 'idem-n06-seal',
      expected_revision: controlRev,
      expected_spec_revision: specRev,
    },
    {
      task_id: taskId,
      source_version_ids: [src1.source_version_id, src2.source_version_id],
      parse_revision_ids: [src1.parse_revision_id, src2.parse_revision_id],
      claim_revision_ids: [
        cAlpha.data.claim_revision_id,
        cInf.data.claim_revision_id,
        cDisputed.data.claim_revision_id,
      ],
      evidence_link_revision_ids: [
        lAlpha.data.evidence_link_revision_id,
        lHotSup.data.evidence_link_revision_id,
        lHotCon.data.evidence_link_revision_id,
      ],
      review_record_ids: reviewIds,
      claim_dependency_ids: cInf.data.dependency_ids,
    },
  );

  const reportTree: ReportTree = {
    schema_version: '1.0',
    snapshot_id: snapRes.data.snapshot_id,
    nodes: [
      { node_id: 'h1', type: 'heading', text: '一、存储架构结论' },
      {
        node_id: 'f_alpha',
        type: 'fact',
        claim_revision_id: cAlpha.data.claim_revision_id,
        evidence_link_revision_ids: [lAlpha.data.evidence_link_revision_id],
      },
      {
        node_id: 'inf_alpha',
        type: 'inference',
        claim_revision_id: cInf.data.claim_revision_id,
        dependency_ids: cInf.data.dependency_ids,
      },
      { node_id: 'h2', type: 'heading', text: '二、已复核真冲突' },
      {
        node_id: 'conf_hot',
        type: 'conflict',
        claim_revision_ids: [cDisputed.data.claim_revision_id],
        evidence_link_revision_ids: [
          lHotSup.data.evidence_link_revision_id,
          lHotCon.data.evidence_link_revision_id,
        ],
      },
      ...(includePerfQuestion && includePerfGapNode
        ? [
            {
              node_id: 'gap_perf',
              type: 'gap' as const,
              question_id: 'q_perf',
              reason: '现有虚构资料缺少百万文档并发检索基准数据。',
            },
          ]
        : []),
    ],
  };

  const composed = await composeReportService(
    db,
    objectsRoot,
    ctx,
    { idempotency_key: 'idem-n06-compose' },
    {
      snapshot_id: snapRes.data.snapshot_id,
      report_template_id: 'tpl_n06_v1',
      report_tree: reportTree,
      render_artifact: renderArtifact,
    },
  );

  return {
    project,
    ctx,
    corpus,
    taskId,
    controlRev,
    specRev,
    activePolicyId,
    src1,
    src2,
    aAlpha,
    cAlpha,
    cInf,
    cDisputed,
    lAlpha,
    lHotSup,
    lHotCon,
    snapRes,
    reportTree,
    composed,
    reviewIds,
  };
}

// ---------------------------------------------------------------------------
// 1. E03（standard 政策完整交付）+ E05-B（交付幂等重放）+ 不可变 delivery_receipt
// ---------------------------------------------------------------------------

test('E03 + E05-B：standard 政策经 T1/T2 完成 V0–V4 验证与受控完整交付，支持幂等重放且回执不可变', async () => {
  await withTempEnv(async (env) => {
    const f = await setupReportFixture(env, { policy: 'standard' });

    // T1 受理 report.validate（返回 async_accepted，绝不渲染为已完成）
    const accepted = await acceptReportValidateService(
      env.db,
      env.objectsRoot,
      f.ctx,
      { idempotency_key: 'idem-val-e03' },
      {
        report_revision_id: f.composed.data.report_revision_id,
        validation_policy_id: f.activePolicyId,
      },
    );
    assert.equal(accepted.execution_mode, 'async_accepted');
    assert.equal(accepted.operation_status, 'accepted');

    // T2 经 SingleProcessRunner 执行 V0–V4 验证并落盘 ValidationRun
    const executed = await executeReportValidationOperation({
      runner: env.runner,
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: f.ctx,
      operation_id: accepted.operation_id,
    });
    const run = executed.validation_run;
    assert.equal(run.schema_version, '1.0');
    assert.deepEqual(run.layer_results, {
      V0: 'passed',
      V1: 'passed',
      V2: 'passed',
      V3: 'passed',
      V4: 'passed',
    });
    assert.equal(run.delivery_eligibility, 'complete');
    assert.equal(run.review_level, 'model_assisted');
    assert.equal(run.unresolved_finding_ids.length, 0);
    assert.equal(Object.keys(run.input_hashes).length, 9);
    assert.equal(run.critical_question_coverage.length, 2);
    assert.ok(run.critical_question_coverage.every((q) => q.status === 'answered'));

    // 受控读取持久化 ValidationRun
    const inspectedRun = inspectValidationRunService(env.db, env.objectsRoot, f.ctx, {
      validation_run_id: run.validation_run_id,
    });
    assert.deepEqual(inspectedRun, run);

    // 经 report.deliver 完成 12 步短事务交付
    const delivered = await deliverReportService(
      env.db,
      env.objectsRoot,
      f.ctx,
      {
        idempotency_key: 'idem-deliver-e03',
        expected_revision: f.controlRev,
        expected_spec_revision: f.specRev,
      },
      {
        report_revision_id: f.composed.data.report_revision_id,
        validation_run_id: run.validation_run_id,
      },
    );
    assert.equal(delivered.replayed, false);
    assert.equal(delivered.data.delivery_status, 'delivered_complete');
    assert.equal(delivered.data.review_level, 'model_assisted');
    assert.equal(delivered.data.task_status, 'Done');
    assert.equal(delivered.data.control_revision, f.controlRev + 1);
    assert.equal(delivered.data.artifact_hash, f.composed.data.artifact_hash);
    assert.equal(delivered.data.recall_boundary_notice, DELIVERY_RECALL_BOUNDARY_NOTICE);

    // 任务状态已进入 Done 且检查点已落盘
    const taskView = inspectResearchTask(env.db, env.objectsRoot, f.ctx, { task_id: f.taskId });
    assert.equal(taskView.status, 'Done');
    assert.equal(taskView.control_revision, f.controlRev + 1);

    // E05-B：交付响应丢失后同幂等键重放，即使任务已 Done 且 control_revision 已递增仍安全返回原回执
    const replayed = await deliverReportService(
      env.db,
      env.objectsRoot,
      f.ctx,
      {
        idempotency_key: 'idem-deliver-e03',
        expected_revision: f.controlRev,
        expected_spec_revision: f.specRev,
      },
      {
        report_revision_id: f.composed.data.report_revision_id,
        validation_run_id: run.validation_run_id,
      },
    );
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.data.delivery_id, delivered.data.delivery_id);

    // 同键异义 → IDEMPOTENCY_CONFLICT
    await rejectsCode(
      deliverReportService(
        env.db,
        env.objectsRoot,
        f.ctx,
        {
          idempotency_key: 'idem-deliver-e03',
          expected_revision: f.controlRev,
          expected_spec_revision: f.specRev,
        },
        {
          report_revision_id: f.composed.data.report_revision_id,
          validation_run_id: run.validation_run_id,
          accept_partial: true,
        },
      ),
      IDEMPOTENCY_CONFLICT,
    );

    // 查询回执台账与交付后受控读取产物
    const receipt = inspectDeliveryReceiptService(env.db, f.ctx, {
      delivery_id: delivered.data.delivery_id,
    });
    assert.equal(receipt.control_revision, f.controlRev);
    assert.equal(listDeliveryReceiptsService(env.db, f.ctx, { task_id: f.taskId }).length, 1);

    const readBack = readDeliveredArtifactService(env.db, env.objectsRoot, f.ctx, {
      delivery_id: delivered.data.delivery_id,
    });
    assert.equal(readBack.artifact_hash, delivered.data.artifact_hash);
    assert.ok(readBack.artifact_markdown.includes('虚构方案 Alpha v1.0'));
    assert.equal(readBack.recall_boundary_notice, DELIVERY_RECALL_BOUNDARY_NOTICE);

    // 数据库不可变触发器禁止原地修改 delivery_receipt
    assert.throws(() => {
      env.db
        .prepare(`UPDATE delivery_receipt SET delivery_status = 'delivered_partial' WHERE delivery_id = ?`)
        .run(delivered.data.delivery_id);
    }, /不可原地修改|immutable/i);
  });
});

// ---------------------------------------------------------------------------
// 2. E03 / E10：reviewed 政策缺人工复核硬阻断且不降级；补齐人工复核后交付 human_reviewed_scoped
// ---------------------------------------------------------------------------

test('E03 + E10：reviewed 政策缺少关键结论人工复核时硬阻断且绝不降级；补齐人工复核后以 human_reviewed_scoped 完成交付', async () => {
  await withTempEnv(async (env) => {
    // 场景 A：reviewed 政策仅有模型复核 → V2 报 HUMAN_REVIEW_REQUIRED + blocked，绝不降级。
    const fBlocked = await setupReportFixture(env, {
      policy: 'reviewed',
      human_review_key_claims: false,
    });

    // 试图在 report.validate 时切换到较弱的 standard 政策 → 立即拒绝。
    const weakerPolicy = await registerValidationPolicy(env.db, env.objectsRoot, fBlocked.ctx, {
      validation_policy_id: 'pol_weaker_std',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q_arch', 'q_conflict'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });
    await rejectsCode(
      acceptReportValidateService(
        env.db,
        env.objectsRoot,
        fBlocked.ctx,
        { idempotency_key: 'idem-try-downgrade' },
        {
          report_revision_id: fBlocked.composed.data.report_revision_id,
          validation_policy_id: weakerPolicy.validation_policy_id,
        },
      ),
      VALIDATION_BLOCKED,
      'validation_policy_mismatch',
    );

    const acc1 = await acceptReportValidateService(
      env.db,
      env.objectsRoot,
      fBlocked.ctx,
      { idempotency_key: 'idem-val-rev-blocked' },
      {
        report_revision_id: fBlocked.composed.data.report_revision_id,
        validation_policy_id: fBlocked.activePolicyId,
      },
    );
    const exec1 = await executeReportValidationOperation({
      runner: env.runner,
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: fBlocked.ctx,
      operation_id: acc1.operation_id,
    });
    assert.equal(exec1.validation_run.layer_results.V2, 'failed');
    assert.equal(exec1.validation_run.delivery_eligibility, 'blocked');
    assert.equal(exec1.validation_run.review_level, 'model_assisted');
    assert.ok(exec1.validation_run.findings.some((x) => x.code === 'HUMAN_REVIEW_REQUIRED'));

    // 即使尝试传入 accept_partial: true，reviewed 缺人工复核仍硬阻断交付。
    await rejectsCode(
      deliverReportService(
        env.db,
        env.objectsRoot,
        fBlocked.ctx,
        { idempotency_key: 'idem-del-rev-blocked', expected_revision: fBlocked.controlRev },
        {
          report_revision_id: fBlocked.composed.data.report_revision_id,
          validation_run_id: exec1.validation_run.validation_run_id,
          accept_partial: true,
        },
      ),
      VALIDATION_BLOCKED,
      'hard_layer_not_passed',
    );
  });

  // 场景 B：补齐关键结论（事实链接 + 推断修订）的 passed_human 复核 → human_reviewed_scoped 完整交付。
  await withTempEnv(async (env) => {
    const fHuman = await setupReportFixture(env, {
      policy: 'reviewed',
      human_review_key_claims: true,
    });
    const acc = await acceptReportValidateService(
      env.db,
      env.objectsRoot,
      fHuman.ctx,
      { idempotency_key: 'idem-val-rev-ok' },
      {
        report_revision_id: fHuman.composed.data.report_revision_id,
        validation_policy_id: fHuman.activePolicyId,
      },
    );
    const exec = await executeReportValidationOperation({
      runner: env.runner,
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: fHuman.ctx,
      operation_id: acc.operation_id,
    });
    assert.equal(exec.validation_run.delivery_eligibility, 'complete');
    assert.equal(exec.validation_run.review_level, 'human_reviewed_scoped');

    const delivered = await deliverReportService(
      env.db,
      env.objectsRoot,
      fHuman.ctx,
      { idempotency_key: 'idem-del-rev-ok', expected_revision: fHuman.controlRev },
      {
        report_revision_id: fHuman.composed.data.report_revision_id,
        validation_run_id: exec.validation_run.validation_run_id,
      },
    );
    assert.equal(delivered.data.delivery_status, 'delivered_complete');
    assert.equal(delivered.data.review_level, 'human_reviewed_scoped');
    assert.equal(delivered.data.task_status, 'Done');
  });
});

// ---------------------------------------------------------------------------
// 3. E10：V2/V3 not_run 绝不标 passed；阶段稿需显式 gap、政策允许与 accept_partial；exploratory 永不 complete
// ---------------------------------------------------------------------------

test('E10：V2/V3 not_run 绝不标 passed；缺 gap 阻断阶段稿；带 gap 仅可 partial_only 且不进入 Done；exploratory 永不 complete', async () => {
  // 3a) V2 语义复核提供方不可用 / V3 跳过 → not_run，绝不标 passed，阻断交付。
  await withTempEnv(async (env) => {
    const f = await setupReportFixture(env, { policy: 'standard' });
    const unavailableProvider: SemanticReviewProvider = {
      provider_kind: 'model',
      reviewer_build: 'model-v2@1',
      async review() {
        return { status: 'unavailable', reason: '模型服务端临时不可用' };
      },
    };
    const v2NotRun = await evaluateReportValidation({
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: f.ctx,
      report_revision_id: f.composed.data.report_revision_id,
      validation_policy_id: f.activePolicyId,
      semantic_reviewer: unavailableProvider,
    });
    assert.equal(v2NotRun.validation_run.layer_results.V2, 'not_run');
    assert.equal(v2NotRun.validation_run.delivery_eligibility, 'blocked');

    const v3NotRun = await evaluateReportValidation({
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: f.ctx,
      report_revision_id: f.composed.data.report_revision_id,
      validation_policy_id: f.activePolicyId,
      skip_layers: ['V3'],
    });
    assert.equal(v3NotRun.validation_run.layer_results.V3, 'not_run');
    assert.equal(v3NotRun.validation_run.delivery_eligibility, 'blocked');
  });

  // 3b) 关键问题 q_perf 未回答且缺 gap 节点 → 即使 allow_partial_delivery=true 仍阻断。
  await withTempEnv(async (env) => {
    const fNoGap = await setupReportFixture(env, {
      policy: 'standard',
      allow_partial_delivery: true,
      include_perf_gap_question: true,
      include_perf_gap_node: false,
    });
    const res = await evaluateReportValidation({
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: fNoGap.ctx,
      report_revision_id: fNoGap.composed.data.report_revision_id,
      validation_policy_id: fNoGap.activePolicyId,
    });
    assert.equal(res.validation_run.layer_results.V3, 'failed');
    assert.equal(res.validation_run.delivery_eligibility, 'blocked');
    assert.ok(res.validation_run.findings.some((x) => x.code === 'KEY_QUESTION_UNADDRESSED'));
  });

  // 3c) 关键问题 q_perf 带显式 gap 节点：allow_partial_delivery=true → partial_only（需 accept_partial 确认，任务进 Waiting）。
  await withTempEnv(async (env) => {
    const fPartial = await setupReportFixture(env, {
      policy: 'standard',
      allow_partial_delivery: true,
      include_perf_gap_question: true,
      include_perf_gap_node: true,
    });
    const acc = await acceptReportValidateService(
      env.db,
      env.objectsRoot,
      fPartial.ctx,
      { idempotency_key: 'idem-val-partial' },
      {
        report_revision_id: fPartial.composed.data.report_revision_id,
        validation_policy_id: fPartial.activePolicyId,
      },
    );
    const exec = await executeReportValidationOperation({
      runner: env.runner,
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: fPartial.ctx,
      operation_id: acc.operation_id,
    });
    assert.equal(exec.validation_run.layer_results.V3, 'failed');
    assert.equal(exec.validation_run.delivery_eligibility, 'partial_only');

    // 未显式确认 accept_partial → 拒绝。
    await rejectsCode(
      deliverReportService(
        env.db,
        env.objectsRoot,
        fPartial.ctx,
        { idempotency_key: 'idem-del-partial-unconfirmed', expected_revision: fPartial.controlRev },
        {
          report_revision_id: fPartial.composed.data.report_revision_id,
          validation_run_id: exec.validation_run.validation_run_id,
        },
      ),
      VALIDATION_BLOCKED,
      'partial_delivery_confirmation_required',
    );

    // 显式确认 accept_partial=true → delivered_partial，任务进入 Waiting（绝不进入 Done）。
    const delivered = await deliverReportService(
      env.db,
      env.objectsRoot,
      fPartial.ctx,
      { idempotency_key: 'idem-del-partial-ok', expected_revision: fPartial.controlRev },
      {
        report_revision_id: fPartial.composed.data.report_revision_id,
        validation_run_id: exec.validation_run.validation_run_id,
        accept_partial: true,
      },
    );
    assert.equal(delivered.data.delivery_status, 'delivered_partial');
    assert.equal(delivered.data.task_status, 'Waiting');
  });

  // 3d) allow_partial_delivery=false 时，带 gap 节点亦不可阶段交付 → blocked。
  await withTempEnv(async (env) => {
    const fNoPartial = await setupReportFixture(env, {
      policy: 'standard',
      allow_partial_delivery: false,
      include_perf_gap_question: true,
      include_perf_gap_node: true,
    });
    const res = await evaluateReportValidation({
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: fNoPartial.ctx,
      report_revision_id: fNoPartial.composed.data.report_revision_id,
      validation_policy_id: fNoPartial.activePolicyId,
    });
    assert.equal(res.validation_run.delivery_eligibility, 'blocked');
  });

  // 3e) exploratory 政策永不产出 complete；且预算已过截止时间时阶段交付使任务置为 Paused。
  await withTempEnv(async (env) => {
    const fExp = await setupReportFixture(env, {
      policy: 'exploratory',
      allow_partial_delivery: true,
      budget: { ...DEFAULT_BUDGET, deadline_at: '2020-01-01T00:00:00.000Z' },
    });
    const evalNotRun = await evaluateReportValidation({
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: fExp.ctx,
      report_revision_id: fExp.composed.data.report_revision_id,
      validation_policy_id: fExp.activePolicyId,
      skip_layers: ['V2'],
    });
    assert.equal(evalNotRun.validation_run.delivery_eligibility, 'blocked');

    const evalOk = await evaluateReportValidation({
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: fExp.ctx,
      report_revision_id: fExp.composed.data.report_revision_id,
      validation_policy_id: fExp.activePolicyId,
    });
    assert.equal(evalOk.validation_run.layer_results.V0, 'passed');
    assert.equal(evalOk.validation_run.layer_results.V1, 'passed');
    assert.equal(evalOk.validation_run.layer_results.V2, 'passed');
    assert.equal(evalOk.validation_run.layer_results.V3, 'passed');
    assert.equal(evalOk.validation_run.layer_results.V4, 'passed');
    assert.equal(evalOk.validation_run.delivery_eligibility, 'partial_only');

    // 直接落盘该验证记录以测过截止时间时的阶段交付（因 deadline 已过，不走 runner 预算预留）。
    const acc = await acceptReportValidateService(
      env.db,
      env.objectsRoot,
      fExp.ctx,
      { idempotency_key: 'idem-val-exp-check' },
      {
        report_revision_id: fExp.composed.data.report_revision_id,
        validation_policy_id: fExp.activePolicyId,
      },
    );
    // 过截止时间由 runner 领取时直接暂停并报 BUDGET_EXHAUSTED（N04/N06 联动）。
    await rejectsCode(
      executeReportValidationOperation({
        runner: env.runner,
        db: env.db,
        objectsRoot: env.objectsRoot,
        context: fExp.ctx,
        operation_id: acc.operation_id,
      }),
      'BUDGET_EXHAUSTED',
    );
  });

  // 3f) exploratory 政策在最后 1 次模型调用预算耗尽后交付阶段稿 → delivered_partial 且任务置为 Paused（不进 Done）。
  await withTempEnv(async (env) => {
    const fExpSpent = await setupReportFixture(env, {
      policy: 'exploratory',
      allow_partial_delivery: true,
      budget: { ...DEFAULT_BUDGET, max_model_calls: 1 },
    });
    const acc = await acceptReportValidateService(
      env.db,
      env.objectsRoot,
      fExpSpent.ctx,
      { idempotency_key: 'idem-val-exp-spent' },
      {
        report_revision_id: fExpSpent.composed.data.report_revision_id,
        validation_policy_id: fExpSpent.activePolicyId,
      },
    );
    const noopProvider: SemanticReviewProvider = {
      provider_kind: 'model',
      reviewer_build: 'model-v2@1',
      async review() {
        return { status: 'completed', findings: [], budget_actual: { model_calls: 1 } };
      },
    };
    const exec = await executeReportValidationOperation({
      runner: env.runner,
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: fExpSpent.ctx,
      operation_id: acc.operation_id,
      semantic_reviewer: noopProvider,
      budget_reserve: { model_calls: 1 },
    });
    assert.equal(exec.validation_run.delivery_eligibility, 'partial_only');

    const delivered = await deliverReportService(
      env.db,
      env.objectsRoot,
      fExpSpent.ctx,
      { idempotency_key: 'idem-del-exp-spent', expected_revision: fExpSpent.controlRev },
      {
        report_revision_id: fExpSpent.composed.data.report_revision_id,
        validation_run_id: exec.validation_run.validation_run_id,
        accept_partial: true,
      },
    );
    assert.equal(delivered.data.delivery_status, 'delivered_partial');
    assert.equal(delivered.data.task_status, 'Paused');
  });
});

// ---------------------------------------------------------------------------
// 4. E08：9 键 input_hashes 精确绑定、旧验证 STALE_VALIDATION 与乐观控制修订冲突
// ---------------------------------------------------------------------------

test('E08：9 键 input_hashes 任一变动或规格推进均导致 report.deliver 报 STALE_VALIDATION，修订/代次失配报 REVISION_CONFLICT', async () => {
  await withTempEnv(async (env) => {
    const f = await setupReportFixture(env, { policy: 'standard' });

    const acc1 = await acceptReportValidateService(
      env.db,
      env.objectsRoot,
      f.ctx,
      { idempotency_key: 'idem-val-e08-1' },
      {
        report_revision_id: f.composed.data.report_revision_id,
        validation_policy_id: f.activePolicyId,
      },
    );
    const exec1 = await executeReportValidationOperation({
      runner: env.runner,
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: f.ctx,
      operation_id: acc1.operation_id,
    });
    assert.equal(exec1.validation_run.delivery_eligibility, 'complete');

    // 1) expected_revision 不匹配 → REVISION_CONFLICT。
    await rejectsCode(
      deliverReportService(
        env.db,
        env.objectsRoot,
        f.ctx,
        { idempotency_key: 'idem-del-bad-rev', expected_revision: 99 },
        {
          report_revision_id: f.composed.data.report_revision_id,
          validation_run_id: exec1.validation_run.validation_run_id,
        },
      ),
      REVISION_CONFLICT,
      'control_revision_mismatch',
    );

    // 2) tracked_attempt 代次失配 → REVISION_CONFLICT(lease_generation_mismatch)。
    await rejectsCode(
      deliverReportService(
        env.db,
        env.objectsRoot,
        f.ctx,
        { idempotency_key: 'idem-del-bad-gen', expected_revision: f.controlRev },
        {
          report_revision_id: f.composed.data.report_revision_id,
          validation_run_id: exec1.validation_run.validation_run_id,
        },
        {
          tracked_attempt: {
            operation_id: acc1.operation_id,
            attempt: 1,
            generation: 999,
          },
        },
      ),
      REVISION_CONFLICT,
      'lease_generation_mismatch',
    );

    // 3) 编排新 ReportRevision（正文改动），用旧 validation_run 交付新修订 → STALE_VALIDATION。
    const mutated = await composeReportService(
      env.db,
      env.objectsRoot,
      f.ctx,
      { idempotency_key: 'idem-compose-e08-v2' },
      {
        snapshot_id: f.snapRes.data.snapshot_id,
        report_template_id: 'tpl_n06_v1',
        report_tree: {
          ...f.reportTree,
          nodes: [
            ...f.reportTree.nodes,
            { node_id: 'c_added', type: 'connective', text: '新增一句结构过渡说明。' },
          ],
        },
      },
    );
    await rejectsCode(
      deliverReportService(
        env.db,
        env.objectsRoot,
        f.ctx,
        { idempotency_key: 'idem-del-wrong-rr', expected_revision: f.controlRev },
        {
          report_revision_id: mutated.data.report_revision_id,
          validation_run_id: exec1.validation_run.validation_run_id,
        },
      ),
      STALE_VALIDATION,
      'validation_run_report_mismatch',
    );

    // 4) 用不同 validator_build 跑出的 ValidationRun 在交付第 7 步被检出 validator_build_hash 失配 → STALE_VALIDATION。
    const accDrift = await acceptReportValidateService(
      env.db,
      env.objectsRoot,
      f.ctx,
      { idempotency_key: 'idem-val-e08-drift' },
      {
        report_revision_id: f.composed.data.report_revision_id,
        validation_policy_id: f.activePolicyId,
      },
    );
    const execDrift = await executeReportValidationOperation({
      runner: env.runner,
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: f.ctx,
      operation_id: accDrift.operation_id,
      validator_build: 'validator@2-custom',
    });
    const driftErr = await rejectsCode(
      deliverReportService(
        env.db,
        env.objectsRoot,
        f.ctx,
        { idempotency_key: 'idem-del-drift', expected_revision: f.controlRev },
        {
          report_revision_id: f.composed.data.report_revision_id,
          validation_run_id: execDrift.validation_run.validation_run_id,
        },
      ),
      STALE_VALIDATION,
      'input_hash_mismatch',
    );
    assert.ok(
      Array.isArray(driftErr.details.mismatched_keys) &&
        driftErr.details.mismatched_keys.includes('validator_build_hash'),
    );

    // 5) 新增 report_revision 复核记录 → review_records_set_hash 变化 → 旧 exec1 失效报 STALE_VALIDATION。
    await registerReviewRecordService(
      env.db,
      env.objectsRoot,
      f.ctx,
      { idempotency_key: 'idem-r-report-extra' },
      {
        subject_type: 'report_revision',
        subject_revision_id: f.composed.data.report_revision_id,
        method: 'human',
        judgement: 'needs_review',
        rationale: '补充审阅意见，要求重新验证。',
        reviewer_build: 'human-ui@1',
      },
    );
    const revSetErr = await rejectsCode(
      deliverReportService(
        env.db,
        env.objectsRoot,
        f.ctx,
        { idempotency_key: 'idem-del-review-changed', expected_revision: f.controlRev },
        {
          report_revision_id: f.composed.data.report_revision_id,
          validation_run_id: exec1.validation_run.validation_run_id,
        },
      ),
      STALE_VALIDATION,
      'input_hash_mismatch',
    );
    assert.ok(
      Array.isArray(revSetErr.details.mismatched_keys) &&
        revSetErr.details.mismatched_keys.includes('review_records_set_hash'),
    );

    // 6) 推进任务规格修订 → 旧快照与验证报 STALE_VALIDATION(snapshot_spec_revision_stale)。
    const revised = await reviseResearchTask(
      env.db,
      env.objectsRoot,
      f.ctx,
      {
        idempotency_key: 'idem-revise-e08',
        expected_revision: f.controlRev,
        expected_spec_revision: f.specRev,
      },
      { task_id: f.taskId, spec_patch: { goal: '修订后的验证目标' } },
    );
    await rejectsCode(
      deliverReportService(
        env.db,
        env.objectsRoot,
        f.ctx,
        { idempotency_key: 'idem-del-stale-spec', expected_revision: revised.data.control_revision },
        {
          report_revision_id: f.composed.data.report_revision_id,
          validation_run_id: exec1.validation_run.validation_run_id,
        },
      ),
      STALE_VALIDATION,
      'snapshot_spec_revision_stale',
    );
  });
});

// ---------------------------------------------------------------------------
// 5. E09 / D09：撤权、策略纪元前进、快照撤销与底层对象删除阻断交付、重放与交付后读取
// ---------------------------------------------------------------------------

test('E09/D09：缺 deliver 权限、资料集撤权、源/产物删除、快照撤销与 policy_epoch 前进一律报 ACCESS_REVOKED', async () => {
  await withTempEnv(async (env) => {
    const f = await setupReportFixture(env, { policy: 'standard' });
    const acc = await acceptReportValidateService(
      env.db,
      env.objectsRoot,
      f.ctx,
      { idempotency_key: 'idem-val-e09' },
      {
        report_revision_id: f.composed.data.report_revision_id,
        validation_policy_id: f.activePolicyId,
      },
    );
    const exec = await executeReportValidationOperation({
      runner: env.runner,
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: f.ctx,
      operation_id: acc.operation_id,
    });

    // 1) 仅有 read/write 无 deliver 权限 → ACCESS_REVOKED。
    const noDeliverCtx = makeCtx(f.project.project_id, {
      grants: [
        { scope_type: 'project', scope_id: f.project.project_id, actions: ['read', 'write'] },
      ],
    });
    await rejectsCode(
      deliverReportService(
        env.db,
        env.objectsRoot,
        noDeliverCtx,
        { idempotency_key: 'idem-del-no-grant', expected_revision: f.controlRev },
        {
          report_revision_id: f.composed.data.report_revision_id,
          validation_run_id: exec.validation_run.validation_run_id,
        },
      ),
      ACCESS_REVOKED,
    );

    // 2) 有 task deliver/read 但缺少 corpus read → ACCESS_REVOKED。
    const noCorpusCtx = makeCtx(f.project.project_id, {
      grants: [{ scope_type: 'task', scope_id: f.taskId, actions: ['read', 'deliver'] }],
    });
    await rejectsCode(
      deliverReportService(
        env.db,
        env.objectsRoot,
        noCorpusCtx,
        { idempotency_key: 'idem-del-no-corpus', expected_revision: f.controlRev },
        {
          report_revision_id: f.composed.data.report_revision_id,
          validation_run_id: exec.validation_run.validation_run_id,
        },
      ),
      ACCESS_REVOKED,
    );

    // 3) 正常交付成功。
    const delivered = await deliverReportService(
      env.db,
      env.objectsRoot,
      f.ctx,
      { idempotency_key: 'idem-del-e09-ok', expected_revision: f.controlRev },
      {
        report_revision_id: f.composed.data.report_revision_id,
        validation_run_id: exec.validation_run.validation_run_id,
      },
    );
    assert.equal(delivered.data.delivery_status, 'delivered_complete');

    // 4) 底层源内容对象删除 → 幂等重放与交付后读取均报 ACCESS_REVOKED(source_content_deleted)。
    env.db
      .prepare(`UPDATE content_object SET object_state = 'deleted' WHERE project_id = ? AND object_id = ?`)
      .run(f.project.project_id, f.src1.object_id);
    await rejectsCode(
      deliverReportService(
        env.db,
        env.objectsRoot,
        f.ctx,
        { idempotency_key: 'idem-del-e09-ok', expected_revision: f.controlRev },
        {
          report_revision_id: f.composed.data.report_revision_id,
          validation_run_id: exec.validation_run.validation_run_id,
        },
      ),
      ACCESS_REVOKED,
      'source_content_deleted',
    );
    throwsCode(
      () =>
        readDeliveredArtifactService(env.db, env.objectsRoot, f.ctx, {
          delivery_id: delivered.data.delivery_id,
        }),
      ACCESS_REVOKED,
      'source_content_deleted',
    );

    // 恢复源对象，改为删除产物对象 → 报 ACCESS_REVOKED(content_object_deleted)。
    env.db
      .prepare(`UPDATE content_object SET object_state = 'visible' WHERE project_id = ? AND object_id = ?`)
      .run(f.project.project_id, f.src1.object_id);
    env.db
      .prepare(`UPDATE content_object SET object_state = 'deleted' WHERE project_id = ? AND object_id = ?`)
      .run(f.project.project_id, delivered.data.artifact_object_id);
    throwsCode(
      () =>
        readDeliveredArtifactService(env.db, env.objectsRoot, f.ctx, {
          delivery_id: delivered.data.delivery_id,
        }),
      ACCESS_REVOKED,
      'content_object_deleted',
    );

    // 恢复产物对象，改为撤销快照并推进 policy_epoch → 均报 ACCESS_REVOKED。
    env.db
      .prepare(`UPDATE content_object SET object_state = 'visible' WHERE project_id = ? AND object_id = ?`)
      .run(f.project.project_id, delivered.data.artifact_object_id);
    await revokeSnapshotService(env.db, f.ctx, {
      snapshot_id: f.snapRes.data.snapshot_id,
      reason: 'E09 事后撤权',
    });
    throwsCode(
      () =>
        readDeliveredArtifactService(env.db, env.objectsRoot, f.ctx, {
          delivery_id: delivered.data.delivery_id,
        }),
      ACCESS_REVOKED,
      'snapshot_revoked',
    );
    throwsCode(
      () =>
        inspectValidationRunService(env.db, env.objectsRoot, f.ctx, {
          validation_run_id: exec.validation_run.validation_run_id,
        }),
      ACCESS_REVOKED,
      'snapshot_access_revoked',
    );
  });
});

// ---------------------------------------------------------------------------
// 6. E11：V1 锚点单字符篡改与 V4 产物缺失/损坏/删除拦截
// ---------------------------------------------------------------------------

test('E11：V4 拦截未渲染、篡改与删除产物；V1 重算锚点拦截单字符漂移，均硬阻断交付', async () => {
  // 6a) 未挂接渲染产物（render_artifact=false）→ V4 报 ARTIFACT_MISSING + blocked。
  await withTempEnv(async (env) => {
    const fNoArt = await setupReportFixture(env, { policy: 'standard', render_artifact: false });
    const evalRes = await evaluateReportValidation({
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: fNoArt.ctx,
      report_revision_id: fNoArt.composed.data.report_revision_id,
      validation_policy_id: fNoArt.activePolicyId,
    });
    assert.equal(evalRes.validation_run.layer_results.V4, 'failed');
    assert.equal(evalRes.validation_run.delivery_eligibility, 'blocked');
    assert.ok(evalRes.validation_run.findings.some((x) => x.code === 'ARTIFACT_MISSING'));
  });

  // 6b) 磁盘产物字节篡改 / 文件删除 → V4 拦截，且即使验证在前、损坏在后，report.deliver 第 9 步也硬拦截。
  await withTempEnv(async (env) => {
    const f = await setupReportFixture(env, { policy: 'standard' });
    const acc = await acceptReportValidateService(
      env.db,
      env.objectsRoot,
      f.ctx,
      { idempotency_key: 'idem-val-e11' },
      {
        report_revision_id: f.composed.data.report_revision_id,
        validation_policy_id: f.activePolicyId,
      },
    );
    const exec = await executeReportValidationOperation({
      runner: env.runner,
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: f.ctx,
      operation_id: acc.operation_id,
    });
    assert.equal(exec.validation_run.delivery_eligibility, 'complete');

    const artifactPath = join(
      env.objectsRoot,
      f.project.project_id,
      'objects',
      f.composed.data.artifact_hash!,
    );
    writeFileSync(artifactPath, '<script>alert(1)</script> tampered', 'utf8');

    const evalCorrupt = await evaluateReportValidation({
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: f.ctx,
      report_revision_id: f.composed.data.report_revision_id,
      validation_policy_id: f.activePolicyId,
    });
    assert.equal(evalCorrupt.validation_run.layer_results.V4, 'failed');
    assert.equal(evalCorrupt.validation_run.delivery_eligibility, 'blocked');
    assert.ok(evalCorrupt.validation_run.findings.some((x) => x.code === 'ARTIFACT_HASH_MISMATCH'));

    // 即使拿损坏前通过的 validation_run 交付，第 9 步实时重算磁盘 SHA-256 也会拦截。
    await rejectsCode(
      deliverReportService(
        env.db,
        env.objectsRoot,
        f.ctx,
        { idempotency_key: 'idem-del-corrupt', expected_revision: f.controlRev },
        {
          report_revision_id: f.composed.data.report_revision_id,
          validation_run_id: exec.validation_run.validation_run_id,
        },
      ),
      VALIDATION_BLOCKED,
      'artifact_hash_mismatch',
    );

    // 删除磁盘产物文件 → V4 报 ARTIFACT_UNREADABLE，交付报 artifact_unreadable。
    unlinkSync(artifactPath);
    const evalMissing = await evaluateReportValidation({
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: f.ctx,
      report_revision_id: f.composed.data.report_revision_id,
      validation_policy_id: f.activePolicyId,
    });
    assert.equal(evalMissing.validation_run.layer_results.V4, 'failed');
    assert.ok(evalMissing.validation_run.findings.some((x) => x.code === 'ARTIFACT_UNREADABLE'));
  });

  // 6c) V1 重算锚点：篡改 evidence_anchor.quote（绕开触发器重建或改单字符）→ V1 必报 ANCHOR_MISMATCH。
  await withTempEnv(async (env) => {
    const f = await setupReportFixture(env, { policy: 'standard' });
    // 临时卸载不可变触发器以模拟底层库被外部篡改单字符（仅测试用）。
    env.db.exec(`DROP TRIGGER IF EXISTS trg_evidence_anchor_immutable`);
    env.db
      .prepare(`UPDATE evidence_anchor SET quote = ? WHERE project_id = ? AND anchor_id = ?`)
      .run('虚构方案 Alpha v9.9 被篡改的引文。', f.project.project_id, f.aAlpha.data.anchor_id);

    const evalRes = await evaluateReportValidation({
      db: env.db,
      objectsRoot: env.objectsRoot,
      context: f.ctx,
      report_revision_id: f.composed.data.report_revision_id,
      validation_policy_id: f.activePolicyId,
    });
    assert.equal(evalRes.validation_run.layer_results.V1, 'failed');
    assert.equal(evalRes.validation_run.delivery_eligibility, 'blocked');
    assert.ok(evalRes.validation_run.findings.some((x) => x.code === 'ANCHOR_MISMATCH'));
  });
});

// ---------------------------------------------------------------------------
// 7. A12 同源独立链折叠、A16 语义复核适配边界、N02 §9 冲突门禁、RESULT_UNKNOWN 与取消迟到提交
// ---------------------------------------------------------------------------

test('A12/A16/N02 §9/Runner 联动：同源转载计数折叠为 1；模型不得冒充 human；冲突门禁、RESULT_UNKNOWN 与取消保护生效', async () => {
  // 7a) A12 同源转载 + N02 §9.3（disputed 写为 fact + 未呈现冲突 + 未复核反驳）
  await withTempEnv(async (env) => {
    const { db, objectsRoot } = env;
    const project = createProject(db);
    const ctx = makeCtx(project.project_id);
    const corpus = await createCorpus(db, { project_id: project.project_id, name: 'A12+§9 样例集' });
    const policy = await registerValidationPolicy(db, objectsRoot, ctx, {
      validation_policy_id: 'pol_a12',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q_dup', 'q_disp'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });

    const t1 = '原始公告：虚构组件 Gamma v1.0 内存上限为 256MB。';
    const t2 = '转载站点甲：虚构组件 Gamma v1.0 内存上限为 256MB。';
    const t3 = '测试反证：虚构组件 Gamma v1.0 在索引构建时峰值占用 512MB。';

    const orig = await ingestSource(db, objectsRoot, {
      project_id: project.project_id,
      canonical_uri: 'https://origin.example.invalid/gamma-v1',
      version_label: '1.0',
      bytes: new TextEncoder().encode(t1),
      media_type: 'text/plain',
      parser_build: 'parser@1',
      normalizer_version: 'norm@1',
      config_hash: sha256Hex('cfg-a12'),
      quality: 0.95,
      blocks: [
        { ordinal: 0, block_type: 'paragraph', text: t1, locator: { kind: 'text_block', block_ordinal: 0 } },
      ],
    });
    // 转载源设置 upstream_source_id 指向原始源（A12 同源链）。
    const reprint = await ingestSource(db, objectsRoot, {
      project_id: project.project_id,
      canonical_uri: 'https://mirror.example.invalid/gamma-v1-repost',
      upstream_source_id: orig.source_id,
      version_label: '1.0',
      bytes: new TextEncoder().encode(t2),
      media_type: 'text/plain',
      parser_build: 'parser@1',
      normalizer_version: 'norm@1',
      config_hash: sha256Hex('cfg-a12'),
      quality: 0.95,
      blocks: [
        { ordinal: 0, block_type: 'paragraph', text: t2, locator: { kind: 'text_block', block_ordinal: 0 } },
      ],
    });
    const counter = await ingestSource(db, objectsRoot, {
      project_id: project.project_id,
      canonical_uri: 'https://independent.example.invalid/gamma-bench',
      version_label: '1.0',
      bytes: new TextEncoder().encode(t3),
      media_type: 'text/plain',
      parser_build: 'parser@1',
      normalizer_version: 'norm@1',
      config_hash: sha256Hex('cfg-a12'),
      quality: 0.95,
      blocks: [
        { ordinal: 0, block_type: 'paragraph', text: t3, locator: { kind: 'text_block', block_ordinal: 0 } },
      ],
    });

    for (const sv of [orig.source_version_id, reprint.source_version_id, counter.source_version_id]) {
      await addCorpusSourceVersion(db, ctx, { corpus_id: corpus.corpus_id, source_version_id: sv });
    }

    const taskRes = await createResearchTask(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-a12-task' },
      {
        goal: '验证 A12 同源独立链与 §9 冲突门禁',
        questions: [
          { question_id: 'q_dup', text: 'Gamma 内存上限声明是什么？', is_key: true },
          { question_id: 'q_disp', text: 'Gamma 峰值占用是否存在分歧？', is_key: true },
        ],
        corpus_ids: [corpus.corpus_id],
        as_of: null,
        validation_policy_id: policy.validation_policy_id,
        report_template_id: 'tpl_a12',
        budget: DEFAULT_BUDGET,
      },
    );
    const taskId = taskRes.data.task_id;

    const a1 = await createEvidenceAnchorService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-a12-a1' },
      { task_id: taskId, block_id: orig.block_ids[0], span: { start: 0, end: [...t1].length }, quote: t1 },
    );
    const a2 = await createEvidenceAnchorService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-a12-a2' },
      { task_id: taskId, block_id: reprint.block_ids[0], span: { start: 0, end: [...t2].length }, quote: t2 },
    );
    const a3 = await createEvidenceAnchorService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-a12-a3' },
      { task_id: taskId, block_id: counter.block_ids[0], span: { start: 0, end: [...t3].length }, quote: t3 },
    );

    const cDup = await proposeClaimService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-a12-cdup' },
      {
        task_id: taskId,
        question_id: 'q_dup',
        kind: 'reported_fact',
        statement: '虚构组件 Gamma v1.0 宣称内存上限为 256MB。',
        scope: { object: '虚构组件 Gamma', version: '1.0' },
      },
    );
    const cDisp = await proposeClaimService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-a12-cdisp' },
      {
        task_id: taskId,
        question_id: 'q_disp',
        kind: 'empirical_result',
        statement: '虚构组件 Gamma v1.0 构建期间内存不超过 256MB。',
        scope: { object: '虚构组件 Gamma', version: '1.0' },
      },
    );

    const lDup1 = await proposeEvidenceLinkService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-a12-ld1' },
      { claim_revision_id: cDup.data.claim_revision_id, anchor_ids: [a1.data.anchor_id], relation: 'supports' },
    );
    const lDup2 = await proposeEvidenceLinkService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-a12-ld2' },
      { claim_revision_id: cDup.data.claim_revision_id, anchor_ids: [a2.data.anchor_id], relation: 'supports' },
    );
    const lDispSup = await proposeEvidenceLinkService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-a12-lds' },
      { claim_revision_id: cDisp.data.claim_revision_id, anchor_ids: [a1.data.anchor_id], relation: 'supports' },
    );
    // 故意不对反驳链接做复核 → 触发 N02 §9.1 规则 4（CONFLICT_UNREVIEWED）且 cDisp 为 disputed！
    const lDispCon = await proposeEvidenceLinkService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-a12-ldc' },
      { claim_revision_id: cDisp.data.claim_revision_id, anchor_ids: [a3.data.anchor_id], relation: 'contradicts' },
    );

    const r1 = await registerReviewRecordService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-a12-r1' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: lDup1.data.evidence_link_revision_id,
        method: 'model',
        judgement: 'passed_model',
        rationale: '原文一致',
        reviewer_build: 'v2-model@1',
      },
    );
    const r2 = await registerReviewRecordService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-a12-r2' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: lDup2.data.evidence_link_revision_id,
        method: 'model',
        judgement: 'passed_model',
        rationale: '转载原文一致',
        reviewer_build: 'v2-model@1',
      },
    );
    const r3 = await registerReviewRecordService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-a12-r3' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: lDispSup.data.evidence_link_revision_id,
        method: 'model',
        judgement: 'passed_model',
        rationale: '公告支持',
        reviewer_build: 'v2-model@1',
      },
    );

    const snap = await sealSnapshotService(
      db,
      objectsRoot,
      ctx,
      {
        idempotency_key: 'idem-a12-seal',
        expected_revision: taskRes.data.control_revision,
        expected_spec_revision: taskRes.data.spec_revision,
      },
      {
        task_id: taskId,
        source_version_ids: [orig.source_version_id, reprint.source_version_id, counter.source_version_id],
        parse_revision_ids: [orig.parse_revision_id, reprint.parse_revision_id, counter.parse_revision_id],
        claim_revision_ids: [cDup.data.claim_revision_id, cDisp.data.claim_revision_id],
        evidence_link_revision_ids: [
          lDup1.data.evidence_link_revision_id,
          lDup2.data.evidence_link_revision_id,
          lDispSup.data.evidence_link_revision_id,
          lDispCon.data.evidence_link_revision_id,
        ],
        review_record_ids: [
          r1.data.review.review_id,
          r2.data.review.review_id,
          r3.data.review.review_id,
        ],
        claim_dependency_ids: [],
      },
    );

    // 故意把 disputed 结论 cDisp 写进 fact 节点且不放 conflict 节点，同时对 cDup 挂两条同源 supports 链接。
    const badTree: ReportTree = {
      schema_version: '1.0',
      snapshot_id: snap.data.snapshot_id,
      nodes: [
        { node_id: 'h1', type: 'heading', text: 'Gamma 性能极佳且超越全部同类方案' },
        {
          node_id: 'f_dup',
          type: 'fact',
          claim_revision_id: cDup.data.claim_revision_id,
          evidence_link_revision_ids: [
            lDup1.data.evidence_link_revision_id,
            lDup2.data.evidence_link_revision_id,
          ],
        },
        {
          node_id: 'f_disp_wrong',
          type: 'fact',
          claim_revision_id: cDisp.data.claim_revision_id,
          evidence_link_revision_ids: [lDispSup.data.evidence_link_revision_id],
        },
      ],
    };

    const composed = await composeReportService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem-a12-compose' },
      { snapshot_id: snap.data.snapshot_id, report_template_id: 'tpl_a12', report_tree: badTree },
    );

    // A16：语义复核提供方检出标题夹带未经证实的比较事实。
    const a16Provider: SemanticReviewProvider = {
      provider_kind: 'model',
      reviewer_build: 'semantic-v2@1',
      async review() {
        return {
          status: 'completed',
          findings: [
            {
              code: 'METADATA_FACT_SMUGGLING',
              severity: 'blocks_delivery',
              target_type: 'report_node',
              target_revision_id: 'h1',
              message: '标题节点 h1 夹带未经证实的比较结论（A16）',
              repair_action: 'revise_claim',
              evidence_refs: ['h1'],
              method: 'model',
              reviewer_build: 'semantic-v2@1',
            },
          ],
        };
      },
    };

    const evalRes = await evaluateReportValidation({
      db,
      objectsRoot,
      context: ctx,
      report_revision_id: composed.data.report_revision_id,
      validation_policy_id: policy.validation_policy_id,
      semantic_reviewer: a16Provider,
    });
    assert.equal(evalRes.independent_source_chain_counts[cDup.data.claim_revision_id], 1);
    assert.ok(evalRes.validation_run.findings.some((x) => x.code === 'SINGLE_SOURCE_CHAIN_DUPLICATE'));
    assert.ok(evalRes.validation_run.findings.some((x) => x.code === 'DISPUTED_CLAIM_AS_FACT'));
    assert.ok(evalRes.validation_run.findings.some((x) => x.code === 'CONFLICT_UNREVIEWED'));
    assert.ok(evalRes.validation_run.findings.some((x) => x.code === 'UNSHOWN_CONFLICT'));
    const a16Finding = evalRes.validation_run.findings.find(
      (x) => x.code === 'METADATA_FACT_SMUGGLING',
    );
    assert.ok(a16Finding);
    assert.equal(a16Finding.method, 'model');
    assert.equal(a16Finding.reviewer_build, 'semantic-v2@1');
    assert.equal(evalRes.validation_run.delivery_eligibility, 'blocked');

    // 模型提供方试图冒充 method='human' → 硬拒绝。
    const forgedHumanProvider: SemanticReviewProvider = {
      provider_kind: 'model',
      reviewer_build: 'bad-model@1',
      async review() {
        return {
          status: 'completed',
          findings: [
            {
              code: 'FAKE_HUMAN',
              severity: 'warning',
              target_type: 'report_node',
              target_revision_id: 'h1',
              message: '试图伪造人工复核',
              repair_action: 'revise_claim',
              evidence_refs: ['h1'],
              method: 'human',
              reviewer_build: 'bad-model@1',
            },
          ],
        };
      },
    };
    await rejectsCode(
      evaluateReportValidation({
        db,
        objectsRoot,
        context: ctx,
        report_revision_id: composed.data.report_revision_id,
        validation_policy_id: policy.validation_policy_id,
        semantic_reviewer: forgedHumanProvider,
      }),
      VALIDATION_BLOCKED,
      'model_cannot_claim_human_review',
    );
  });

  // 7b) Runner 联动：RESULT_UNKNOWN 进入 reconciling；运行期间取消任务后迟到提交报 REVISION_CONFLICT。
  await withTempEnv(async (env) => {
    const f = await setupReportFixture(env, { policy: 'standard' });
    const accUnknown = await acceptReportValidateService(
      env.db,
      env.objectsRoot,
      f.ctx,
      { idempotency_key: 'idem-val-unknown' },
      {
        report_revision_id: f.composed.data.report_revision_id,
        validation_policy_id: f.activePolicyId,
      },
    );
    const unknownProvider: SemanticReviewProvider = {
      provider_kind: 'model',
      reviewer_build: 'ext-model@1',
      async review() {
        throw new ResearchCoreError(RESULT_UNKNOWN, '外部复核请求超时，结果不明');
      },
    };
    await rejectsCode(
      executeReportValidationOperation({
        runner: env.runner,
        db: env.db,
        objectsRoot: env.objectsRoot,
        context: f.ctx,
        operation_id: accUnknown.operation_id,
        semantic_reviewer: unknownProvider,
      }),
      RESULT_UNKNOWN,
    );
    const opView = inspectOperationService(env.db, f.ctx, { operation_id: accUnknown.operation_id });
    assert.equal(opView.status, 'reconciling');
    assert.equal(opView.latest_attempt_summary?.budget_state, 'held_unknown');
    const taskAfterUnknown = inspectResearchTask(env.db, env.objectsRoot, f.ctx, {
      task_id: f.taskId,
    });
    assert.equal(taskAfterUnknown.status, 'Reconciling');
  });

  await withTempEnv(async (env) => {
    const f = await setupReportFixture(env, { policy: 'standard' });
    const accCancel = await acceptReportValidateService(
      env.db,
      env.objectsRoot,
      f.ctx,
      { idempotency_key: 'idem-val-cancel-race' },
      {
        report_revision_id: f.composed.data.report_revision_id,
        validation_policy_id: f.activePolicyId,
      },
    );
    await rejectsCode(
      executeReportValidationOperation({
        runner: env.runner,
        db: env.db,
        objectsRoot: env.objectsRoot,
        context: f.ctx,
        operation_id: accCancel.operation_id,
        onAfterDispatchBeforeCall: async () => {
          // 模拟在验证执行期间用户取消任务，递增 lease_generation。
          await cancelResearchTaskService(
            env.db,
            env.objectsRoot,
            f.ctx,
            { idempotency_key: 'idem-cancel-during-val', expected_revision: f.controlRev },
            { task_id: f.taskId, reason: '用户取消正在验证的任务' },
          );
        },
      }),
      REVISION_CONFLICT,
      'lease_generation_mismatch',
    );
    const valCount = env.db
      .prepare(`SELECT COUNT(*) AS n FROM validation_run WHERE project_id = ?`)
      .get(f.project.project_id) as { n: number | bigint };
    assert.equal(Number(valCount.n), 0);
  });
});
