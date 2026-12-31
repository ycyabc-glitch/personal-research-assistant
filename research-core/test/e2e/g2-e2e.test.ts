// N10 / G2 端到端评测脚手架、首用 CLI 脚本与 E02/E10/E12/E15/E16 验收测试套件。
// 说明：
//   - 本测试套件使用本机 127.0.0.1 回环 HTTP 模拟 OpenAI 兼容端点（local_stub_dry_run）验证
//     15×3 = 45 次评测管线、统计指标、人工评分反自评、真实首用者反演示替代、首用 CLI 与 E16 断连核对；
//   - 本地桩 dry-run 绝不等价于真实 OpenClaw 宿主 + 真实模型 + 真实人工评分的 G2 正式验收，
//     断言中明确校验 g2_acceptance_eligible === false。

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  OpenAiCompatibleModelAdapter,
  RESULT_UNKNOWN,
  ResearchCoreHostBridge,
  VALIDATION_BLOCKED,
  acceptReportValidateService,
  acceptSourceIngestService,
  addCorpusSourceVersion,
  composeReportService,
  createCorpus,
  createEvidenceAnchorService,
  createModelPortSemanticReviewer,
  createProject,
  createResearchTask,
  executeReportValidationOperation,
  inspectOperationService,
  inspectResearchTask,
  modelUsageToBudgetTotals,
  proposeClaimService,
  proposeEvidenceLinkService,
  registerReviewRecordService,
  registerValidationPolicy,
  sealSnapshotService,
  sha256Hex,
  type HostCapabilities,
} from '../../src/index.ts';
import {
  G1_DEFAULT_BUDGET,
  expectRejectCode,
  expectThrowCode,
  makeG1Context,
  withG1Workspace,
} from '../integration/fixtures/starter-comparison.ts';
import {
  aggregateHumanFactScores,
  buildFirstRunUserTrialSummary,
  runG2BenchmarkSuite,
  runSingleG2Task,
  summarizeG2BenchmarkReport,
  type FirstRunTrialSession,
  type HumanFactScoreEntry,
} from './g2-harness.ts';
import { G2_BENCHMARK_TASKS } from './g2-tasks.ts';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const FIRST_RUN_SCRIPT_PATH = resolve(TEST_DIR, 'first-run-script.mjs');
const RUN_G2_LIVE_SCRIPT_PATH = resolve(TEST_DIR, 'run-g2-live.mjs');
const REPO_ROOT = resolve(TEST_DIR, '..', '..', '..');
const EXAMPLE_PROFILE_PATH = resolve(REPO_ROOT, 'profiles', 'example.json');

interface RunningLocalServer {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startLocalHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<RunningLocalServer> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(String(err));
      }
    });
  });
  await new Promise<void>((resolveReady, rejectReady) => {
    server.once('error', rejectReady);
    server.listen(0, '127.0.0.1', () => resolveReady());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('无法获取本地回环测试端口');
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}

async function readTextBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// ---------------------------------------------------------------------------
// Test 1 (E02 + 15×3 = 45 次端到端评测干跑与统计口径验证)
// ---------------------------------------------------------------------------

test('N10-1 (E02 / 15×3=45 次端到端干跑)：固定 15 项公开虚构任务 × 3 次全通过、零错误引用、小样本与成本边界诚实、干跑不可冒充 G2 通过', async () => {
  assert.equal(G2_BENCHMARK_TASKS.length, 15);
  assert.equal(G2_BENCHMARK_TASKS.filter((t) => t.category === 'reading').length, 5);
  assert.equal(G2_BENCHMARK_TASKS.filter((t) => t.category === 'comparison').length, 5);
  assert.equal(G2_BENCHMARK_TASKS.filter((t) => t.category === 'evidence_insufficient').length, 5);
  for (const task of G2_BENCHMARK_TASKS) {
    for (const d of task.documents) {
      assert.ok(
        d.canonical_uri.includes('.example.invalid/'),
        `评测任务 ${task.task_id} 必须使用虚构 example.invalid URI`,
      );
    }
  }

  let serverHits = 0;
  const stubServer = await startLocalHttpServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const bodyText = await readTextBody(req);
      serverHits += 1;
      const promptTokens = Math.max(120, Math.ceil(Buffer.byteLength(bodyText, 'utf8') / 4));
      const completionTokens = 28;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          id: `stub_resp_${serverHits}`,
          model: 'local-stub-v2-reviewer',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({ status: 'completed', findings: [] }),
              },
            },
          ],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
          },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  try {
    const modelPort = new OpenAiCompatibleModelAdapter({
      provider_id: 'local-stub-e2e',
      model_id: 'local-stub-v2-reviewer',
      base_url: `${stubServer.baseUrl}/v1`,
      timeout_ms: 5000,
    });

    const { runs, summary } = await runG2BenchmarkSuite(G2_BENCHMARK_TASKS, {
      runs_per_task: 3,
      execution_mode: 'local_stub_dry_run',
      model_port: modelPort,
    });

    assert.equal(runs.length, 45);
    assert.equal(serverHits, 45);
    assert.equal(summary.execution_mode, 'local_stub_dry_run');
    assert.equal(summary.total_runs, 45);
    assert.equal(summary.success_count, 45);
    assert.equal(summary.success_rate, 1);

    // 分类计数：阅读 15 完整 + 比较 15 完整 + 证据不足 15 阶段交付
    assert.equal(summary.by_category.reading.total_runs, 15);
    assert.equal(summary.by_category.reading.delivered_complete_count, 15);
    assert.equal(summary.by_category.comparison.total_runs, 15);
    assert.equal(summary.by_category.comparison.delivered_complete_count, 15);
    assert.equal(summary.by_category.evidence_insufficient.total_runs, 15);
    assert.equal(summary.by_category.evidence_insufficient.delivered_partial_count, 15);
    assert.equal(summary.delivered_complete_count, 30);
    assert.equal(summary.delivered_partial_count, 15);
    assert.equal(summary.blocked_or_failed_count, 0);
    assert.equal(summary.erroneous_delivery_count, 0);
    assert.equal(summary.total_erroneous_citations, 0);
    assert.equal(summary.failure_categories.none, 45);

    // 证据不足类必须停在 Waiting 且显式暴露信息缺口
    const insuffRuns = runs.filter((r) => r.category === 'evidence_insufficient');
    assert.equal(insuffRuns.length, 15);
    for (const r of insuffRuns) {
      assert.equal(r.delivery_status, 'delivered_partial');
      assert.equal(r.task_status, 'Waiting');
      assert.ok(r.gap_count >= 1);
    }

    // 所有运行均须导出可供人工逐条评分的事实清单，且每条事实均附带原文引用
    const totalExportedFacts = runs.reduce((acc, r) => acc + r.facts_for_human_scoring.length, 0);
    assert.ok(totalExportedFacts >= 45, `预期至少导出 45 条待人工评分事实，实际 ${totalExportedFacts}`);
    for (const r of runs) {
      assert.ok(r.facts_for_human_scoring.length >= 1);
      for (const f of r.facts_for_human_scoring) {
        assert.ok(f.cited_quotes.length >= 1, `事实 ${f.fact_id} 必须关联可溯源引用`);
      }
    }

    // 资源与耗时统计：中位数、p95、45 次小样本限制、不编造费用单价
    assert.equal(summary.total_usage.model_calls, 45);
    assert.ok(summary.total_usage.input_tokens > 45 * 100);
    assert.equal(summary.total_usage.output_tokens, 45 * 28);
    assert.ok(summary.total_usage.source_count >= 45);
    assert.equal(summary.latency_summary.sample_size, 45);
    assert.ok(summary.latency_summary.median_ms > 0);
    assert.ok(summary.latency_summary.p95_ms >= summary.latency_summary.median_ms);
    assert.ok(summary.latency_summary.small_sample_caveat.includes('45'));
    assert.equal(summary.cost_summary.billed_cost_available, false);
    assert.equal(summary.cost_summary.total_cost_usd, null);
    assert.ok(summary.cost_summary.notice.includes('禁止编造'));

    // 关键诚实门禁：本地桩干跑绝不得标为 G2 验收通过
    assert.equal(summary.g2_acceptance_eligible, false);
    assert.ok(summary.g2_acceptance_blockers.some((b) => b.includes('local_stub_dry_run')));
    assert.ok(summary.g2_acceptance_blockers.some((b) => b.includes('人工')));
    assert.ok(summary.g2_acceptance_blockers.some((b) => b.includes('真实首用')));
  } finally {
    await stubServer.close();
  }
});

// ---------------------------------------------------------------------------
// Test 2 (E10 + E12 负例失败归因、reviewed 不降级与预算耗尽零派发)
// ---------------------------------------------------------------------------

test('N10-2 (E10 & E12 负例分类)：reviewed 缺人工复核、V2 not_run 与预算耗尽均阻断交付、0 错误交付并精确归类', async () => {
  let stubCalls = 0;
  const stubServer = await startLocalHttpServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      await readTextBody(req);
      stubCalls += 1;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          id: `neg_resp_${stubCalls}`,
          model: 'local-stub-v2-reviewer',
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify({ status: 'completed', findings: [] }) },
            },
          ],
          usage: { prompt_tokens: 200, completion_tokens: 20 },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  try {
    const modelPort = new OpenAiCompatibleModelAdapter({
      provider_id: 'local-stub-e2e',
      model_id: 'local-stub-v2-reviewer',
      base_url: `${stubServer.baseUrl}/v1`,
      timeout_ms: 5000,
    });

    // A) E10: reviewed 政策缺人工复核 → blocked，绝不自动降级为 standard
    const reviewedMissingHuman = await runSingleG2Task(G2_BENCHMARK_TASKS[0], 1, {
      execution_mode: 'local_stub_dry_run',
      model_port: modelPort,
      policy_override: 'reviewed',
      skip_human_review_for_reviewed: true,
    });
    assert.equal(reviewedMissingHuman.succeeded, false);
    assert.equal(reviewedMissingHuman.validation_eligibility, 'blocked');
    assert.equal(reviewedMissingHuman.delivery_status, 'not_delivered');
    assert.equal(reviewedMissingHuman.erroneous_delivery_occurred, false);
    assert.equal(reviewedMissingHuman.failure_category, 'validation_blocked');

    // B) E10: V2 not_run → 严禁通过或完整交付，阻断交付
    const v2NotRun = await runSingleG2Task(G2_BENCHMARK_TASKS[5], 1, {
      execution_mode: 'local_stub_dry_run',
      model_port: modelPort,
      skip_validation_layers: ['V2'],
    });
    assert.equal(v2NotRun.succeeded, false);
    assert.equal(v2NotRun.layer_results?.V2, 'not_run');
    assert.equal(v2NotRun.validation_eligibility, 'blocked');
    assert.equal(v2NotRun.delivery_status, 'not_delivered');
    assert.equal(v2NotRun.erroneous_delivery_occurred, false);
    assert.equal(v2NotRun.failure_category, 'validation_blocked');

    // C) E12: max_model_calls=0 → 派发前停止，零远端模型调用，任务转 Paused，0 错误交付
    const callsBeforeBudgetCase = stubCalls;
    const budgetExhausted = await runSingleG2Task(G2_BENCHMARK_TASKS[0], 2, {
      execution_mode: 'local_stub_dry_run',
      model_port: modelPort,
      budget_override: { max_model_calls: 0 },
    });
    assert.equal(stubCalls, callsBeforeBudgetCase, '预算耗尽后严禁再向模型端点发出 HTTP 请求');
    assert.equal(budgetExhausted.succeeded, false);
    assert.equal(budgetExhausted.failure_category, 'budget_exhausted');
    assert.equal(budgetExhausted.delivery_status, 'not_delivered');
    assert.equal(budgetExhausted.erroneous_delivery_occurred, false);
    assert.equal(budgetExhausted.task_status, 'Paused');
    assert.equal(budgetExhausted.usage.model_calls, 0);
    assert.equal(budgetExhausted.model_ledger_delta, 0);

    const negSummary = summarizeG2BenchmarkReport([reviewedMissingHuman, v2NotRun, budgetExhausted], {
      execution_mode: 'local_stub_dry_run',
    });
    assert.equal(negSummary.total_runs, 3);
    assert.equal(negSummary.blocked_or_failed_count, 3);
    assert.equal(negSummary.erroneous_delivery_count, 0);
    assert.equal(negSummary.failure_categories.validation_blocked, 2);
    assert.equal(negSummary.failure_categories.budget_exhausted, 1);
    assert.equal(negSummary.g2_acceptance_eligible, false);
  } finally {
    await stubServer.close();
  }
});

// ---------------------------------------------------------------------------
// Test 3（人工逐事实评分反模型自评、评委分歧率与首用真实试用者反演示替代）
// ---------------------------------------------------------------------------

test('N10-3（G2 评分与首用规则）：硬拒模型自评、精确统计多评委分歧率与分母、排除模拟演示并拒绝无账单编造费用', () => {
  // 1) 模型自评条目必须被硬拒绝
  const modelSelfEval: HumanFactScoreEntry[] = [
    {
      fact_id: 'g2_read_01:r1:f0',
      task_id: 'g2_read_01',
      rater_id: 'gpt-judge',
      rater_kind: 'model',
      verdict: 'supported',
      scored_at: '2026-12-29T09:00:00Z',
    },
  ];
  expectThrowCode(
    () => aggregateHumanFactScores(modelSelfEval),
    VALIDATION_BLOCKED,
    'model_self_evaluation_forbidden',
  );

  // 2) 两位人工评委逐事实评分：3 条事实分母、1 条分歧 → disagreement_rate = 1/3 = 0.3333
  const humanScores: HumanFactScoreEntry[] = [
    {
      fact_id: 'g2_read_01:r1:f0',
      task_id: 'g2_read_01',
      rater_id: 'human_a',
      rater_kind: 'human',
      verdict: 'supported',
      scored_at: '2026-12-29T09:01:00Z',
    },
    {
      fact_id: 'g2_read_01:r1:f0',
      task_id: 'g2_read_01',
      rater_id: 'human_b',
      rater_kind: 'human',
      verdict: 'supported',
      scored_at: '2026-12-29T09:02:00Z',
    },
    {
      fact_id: 'g2_cmp_01:r1:f1',
      task_id: 'g2_cmp_01',
      rater_id: 'human_a',
      rater_kind: 'human',
      verdict: 'supported',
      scored_at: '2026-12-29T09:03:00Z',
    },
    {
      fact_id: 'g2_cmp_01:r1:f1',
      task_id: 'g2_cmp_01',
      rater_id: 'human_b',
      rater_kind: 'human',
      verdict: 'partially_supported',
      notes: '范围条件措辞需更贴近原文',
      scored_at: '2026-12-29T09:04:00Z',
    },
    {
      fact_id: 'g2_insuff_01:r1:f0',
      task_id: 'g2_insuff_01',
      rater_id: 'human_a',
      rater_kind: 'human',
      verdict: 'supported',
      scored_at: '2026-12-29T09:05:00Z',
    },
    {
      fact_id: 'g2_insuff_01:r1:f0',
      task_id: 'g2_insuff_01',
      rater_id: 'human_b',
      rater_kind: 'human',
      verdict: 'supported',
      scored_at: '2026-12-29T09:06:00Z',
    },
  ];
  const scoreSummary = aggregateHumanFactScores(humanScores);
  assert.equal(scoreSummary.total_ratings, 6);
  assert.equal(scoreSummary.total_facts_scored, 3);
  assert.deepEqual(scoreSummary.unique_human_raters, ['human_a', 'human_b']);
  assert.equal(scoreSummary.multi_rater_facts_count, 3);
  assert.equal(scoreSummary.disagreement_count, 1);
  assert.equal(scoreSummary.disagreement_rate, 0.3333);
  assert.deepEqual(scoreSummary.disputed_fact_ids, ['g2_cmp_01:r1:f1']);

  // 3) 仅包含公开模拟演示的首用记录：必须全部排除且 eligible_for_g2_ux_gate === false
  const demoOnlySessions: FirstRunTrialSession[] = [
    {
      participant_id: 'demo_1',
      is_simulated_demo: true,
      host_name: 'local_stub',
      completed_workflow: true,
      understood_completion_states: true,
      understood_evidence_gaps: true,
      duration_minutes: 3,
      confusion_or_failure_notes: [],
      recorded_at: '2026-12-29T09:10:00Z',
    },
    {
      participant_id: 'demo_2',
      is_simulated_demo: true,
      host_name: 'paste_only',
      completed_workflow: true,
      understood_completion_states: true,
      understood_evidence_gaps: true,
      duration_minutes: 4,
      confusion_or_failure_notes: [],
      recorded_at: '2026-12-29T09:11:00Z',
    },
  ];
  const demoSummary = buildFirstRunUserTrialSummary(demoOnlySessions);
  assert.equal(demoSummary.real_participant_count, 0);
  assert.equal(demoSummary.excluded_simulated_demo_count, 2);
  assert.equal(demoSummary.completed_workflow_rate, null);
  assert.equal(demoSummary.eligible_for_g2_ux_gate, false);

  // 4) 混合模拟演示与真实试用者：仅统计真实试用者
  const mixedSessions: FirstRunTrialSession[] = [
    demoOnlySessions[0],
    {
      participant_id: 'real_u1',
      is_simulated_demo: false,
      host_name: 'openclaw',
      completed_workflow: true,
      understood_completion_states: true,
      understood_evidence_gaps: true,
      duration_minutes: 12,
      confusion_or_failure_notes: [],
      recorded_at: '2026-12-29T09:20:00Z',
    },
    {
      participant_id: 'real_u2',
      is_simulated_demo: false,
      host_name: 'openclaw',
      completed_workflow: true,
      understood_completion_states: false,
      understood_evidence_gaps: true,
      duration_minutes: 18,
      confusion_or_failure_notes: ['首次看到 needs_runtime_binding 与 conversation_trial_passed 并发时需补充解释'],
      recorded_at: '2026-12-29T09:25:00Z',
    },
  ];
  const mixedSummary = buildFirstRunUserTrialSummary(mixedSessions);
  assert.equal(mixedSummary.real_participant_count, 2);
  assert.equal(mixedSummary.excluded_simulated_demo_count, 1);
  assert.equal(mixedSummary.completed_workflow_count, 2);
  assert.equal(mixedSummary.understood_states_count, 1);
  assert.equal(mixedSummary.understood_states_rate, 0.5);
  assert.equal(mixedSummary.average_duration_minutes, 15);
  assert.equal(mixedSummary.eligible_for_g2_ux_gate, true);
  assert.equal(mixedSummary.failure_or_confusion_notes.length, 1);

  // 5) 真实账单口径开关验证：只有同时给金额与账单来源才输出费用
  const billedReport = summarizeG2BenchmarkReport([], {
    execution_mode: 'local_stub_dry_run',
    billed_total_usd: 0.42,
    billing_source: 'provider_invoice_export_2026_12',
    human_scores: humanScores,
    first_run_sessions: mixedSessions,
  });
  assert.equal(billedReport.cost_summary.billed_cost_available, true);
  assert.equal(billedReport.cost_summary.total_cost_usd, 0.42);
  assert.equal(billedReport.g2_acceptance_eligible, false);
});

// ---------------------------------------------------------------------------
// Test 4 (E15 首用 CLI 脚本真进程验证 + E16 真实 TCP 断连后核对与预算一次结算)
// ---------------------------------------------------------------------------

test('N10-4 (E15 首用脚本 + E16 断连核对)：首用 CLI 状态诚实且拦截非法配置；TCP 断连后仅核对一次并精确结算 token', async () => {
  // === Part A (E15): 首用 CLI 脚本 ===
  const okRun = spawnSync(
    process.execPath,
    [FIRST_RUN_SCRIPT_PATH, '--profile', EXAMPLE_PROFILE_PATH, '--non-interactive', '--json'],
    { encoding: 'utf8', cwd: REPO_ROOT },
  );
  assert.equal(okRun.status, 0, `首用 CLI 退出码应为 0，stderr=${okRun.stderr}`);
  const parsedOk = JSON.parse(okRun.stdout) as {
    ok: boolean;
    starter_loaded: boolean;
    check_method: string;
    completion_states: string[];
    blocking_states: string[];
    starter_trial_checklist: string[];
    live_g2_prerequisites: string[];
  };
  assert.equal(parsedOk.ok, true);
  assert.equal(parsedOk.starter_loaded, true);
  assert.equal(parsedOk.check_method, 'program_validated');
  assert.deepEqual(parsedOk.completion_states, ['profile_ready']);
  assert.deepEqual(parsedOk.blocking_states, ['needs_runtime_binding']);
  assert.ok(!parsedOk.completion_states.includes('runtime_configured'));
  assert.ok(!parsedOk.completion_states.includes('runtime_trial_passed'));
  assert.equal(parsedOk.starter_trial_checklist.length, 4);
  assert.equal(parsedOk.live_g2_prerequisites.length, 4);

  // 纯文本无仓库读取模式（--no-starter）：必须同时报告 blocked_on_project_read 与 needs_runtime_binding
  const noStarterRun = spawnSync(
    process.execPath,
    [
      FIRST_RUN_SCRIPT_PATH,
      '--profile',
      EXAMPLE_PROFILE_PATH,
      '--no-starter',
      '--non-interactive',
      '--json',
    ],
    { encoding: 'utf8', cwd: REPO_ROOT },
  );
  assert.equal(noStarterRun.status, 0);
  const parsedNoStarter = JSON.parse(noStarterRun.stdout) as {
    ok: boolean;
    starter_loaded: boolean;
    blocking_states: string[];
  };
  assert.equal(parsedNoStarter.ok, true);
  assert.equal(parsedNoStarter.starter_loaded, false);
  assert.deepEqual(parsedNoStarter.blocking_states, ['blocked_on_project_read', 'needs_runtime_binding']);

  // 非法配置（关闭 citations_required）：CLI 必须返回非零退出码并列明原因
  const tmpDir = mkdtempSync(join(tmpdir(), 'pra-n10-cli-'));
  try {
    const broken = JSON.parse(readFileSync(EXAMPLE_PROFILE_PATH, 'utf8')) as Record<string, unknown>;
    (broken.research_requirements as Record<string, unknown>).citations_required = false;
    const brokenPath = join(tmpDir, 'broken-profile.json');
    writeFileSync(brokenPath, JSON.stringify(broken, null, 2), 'utf8');

    const badRun = spawnSync(
      process.execPath,
      [FIRST_RUN_SCRIPT_PATH, '--profile', brokenPath, '--non-interactive', '--json'],
      { encoding: 'utf8', cwd: REPO_ROOT },
    );
    assert.equal(badRun.status, 1);
    const parsedBad = JSON.parse(badRun.stdout) as { ok: boolean; errors: string[] };
    assert.equal(parsedBad.ok, false);
    assert.ok(parsedBad.errors.some((e) => e.includes('citations_required')));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // === Part B (E16): 端到端模型请求在服务端完成后 TCP 断连 → 保留 held_unknown → 只读核对精确结算 ===
  await withG1Workspace(async (ws) => {
    const task = G2_BENCHMARK_TASKS[0];
    const project = createProject(ws.db);
    const ctx = makeG1Context(project.project_id);
    const corpus = await createCorpus(ws.db, { project_id: project.project_id, name: 'E16_G2_Corpus' });
    const policy = await registerValidationPolicy(ws.db, ws.objectsRoot, ctx, {
      validation_policy_id: 'pol_n10_e16',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });
    const created = await createResearchTask(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'n10-e16-create' },
      {
        goal: task.goal,
        questions: [task.questions[0]],
        corpus_ids: [corpus.corpus_id],
        as_of: '2026-12-29T00:00:00Z',
        validation_policy_id: policy.validation_policy_id,
        report_template_id: 'tpl_n10_e16',
        budget: G1_DEFAULT_BUDGET,
      },
    );
    const taskId = created.data.task_id;
    const ingAcc = await acceptSourceIngestService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'n10-e16-ing' },
      { task_id: taskId, source_ref: { kind: 'upload_ref', upload_ref: 'u_e16' }, corpus_id: corpus.corpus_id },
    );
    const firstBlock = task.documents[0].blocks[0];
    const bytes = new TextEncoder().encode(firstBlock.text);
    const ingOut = await ws.runner.executeSourceIngestOperation({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: ingAcc.operation_id,
      side_effect_class: 'deterministic',
      budget_reserve: { source_count: 1, source_bytes: bytes.byteLength },
      provider: {
        async fetchAndParse() {
          return {
            canonical_uri: task.documents[0].canonical_uri,
            version_label: task.documents[0].version_label,
            bytes,
            media_type: 'text/markdown',
            parser_build: 'n10-e16-parser@1',
            normalizer_version: 'norm@1',
            config_hash: sha256Hex('n10-e16-cfg'),
            quality: 0.96,
            blocks: [
              {
                ordinal: 0,
                block_type: 'paragraph',
                text: firstBlock.text,
                locator: { kind: 'text_block', block_ordinal: 0, display_line_start: 1 },
              },
            ],
          };
        },
      },
    });
    await addCorpusSourceVersion(ws.db, ctx, {
      corpus_id: corpus.corpus_id,
      source_version_id: ingOut.result.source_version_id,
    });

    const anc = await createEvidenceAnchorService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'n10-e16-anc' },
      { task_id: taskId, block_id: ingOut.result.block_ids[0], span: { start: 0, end: [...firstBlock.text].length }, quote: firstBlock.text },
    );
    const claim = await proposeClaimService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'n10-e16-claim' },
      {
        task_id: taskId,
        question_id: 'q1',
        kind: 'reported_fact',
        statement: task.claim_seeds[0].statement,
        scope: task.claim_seeds[0].scope,
      },
    );
    const link = await proposeEvidenceLinkService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'n10-e16-link' },
      { claim_revision_id: claim.data.claim_revision_id, anchor_ids: [anc.data.anchor_id], relation: 'supports' },
    );
    const rev = await registerReviewRecordService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'n10-e16-rev' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: link.data.evidence_link_revision_id,
        method: 'model',
        judgement: 'passed_model',
        rationale: '原文逐字支撑',
        reviewer_build: 'n10-model@1',
      },
    );
    const snap = await sealSnapshotService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'n10-e16-snap', expected_revision: 0, expected_spec_revision: 1 },
      {
        task_id: taskId,
        source_version_ids: [ingOut.result.source_version_id],
        parse_revision_ids: [ingOut.result.parse_revision_id],
        claim_revision_ids: [claim.data.claim_revision_id],
        evidence_link_revision_ids: [link.data.evidence_link_revision_id],
        review_record_ids: [rev.data.review.review_id],
        claim_dependency_ids: [],
      },
    );
    const comp = await composeReportService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'n10-e16-comp' },
      {
        snapshot_id: snap.data.snapshot_id,
        report_template_id: 'tpl_n10_e16',
        report_tree: {
          schema_version: '1.0',
          snapshot_id: snap.data.snapshot_id,
          nodes: [
            {
              node_id: 'f0',
              type: 'fact',
              claim_revision_id: claim.data.claim_revision_id,
              evidence_link_revision_ids: [link.data.evidence_link_revision_id],
            },
          ],
        },
      },
    );

    // 经宿主桥接器登记 report.validate，验证工具审计账本同步记录
    const bridgeCaps: HostCapabilities = {
      host_id: 'local_stub_e2e_host',
      host_version: 'stub-e2e-v0.1',
      can_read_repository: true,
      can_write_files: false,
      can_invoke_tools: true,
      can_stream_abort_signal: true,
      can_deliver_direct_reply: true,
      supports_local_runtime: false,
    };
    const bridge = new ResearchCoreHostBridge({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      runner: ws.runner,
      capabilities: bridgeCaps,
      resolvePolicy: () => ({ project_id: project.project_id, grants: ctx.grants }),
    });
    const valAcc = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: 'n10-e16-val' },
      { report_revision_id: comp.data.report_revision_id, validation_policy_id: policy.validation_policy_id },
    );
    assert.equal(bridge.getToolCallLedger().length, 0);

    let serverModelExecutions = 0;
    const executedByReqId = new Map<string, Record<string, unknown>>();
    const dropServer = await startLocalHttpServer(async (req, res) => {
      const url = req.url ?? '/';
      if (req.method === 'POST' && url === '/v1/chat/completions') {
        await readTextBody(req);
        const extId = String(req.headers['x-idempotency-key'] ?? 'missing');
        serverModelExecutions += 1;
        executedByReqId.set(extId, {
          status: 'succeeded',
          response: {
            id: `e16_resp_${serverModelExecutions}`,
            model: 'stub-e16-model',
            choices: [
              {
                finish_reason: 'stop',
                message: { content: JSON.stringify({ status: 'completed', findings: [] }) },
              },
            ],
            usage: { prompt_tokens: 512, completion_tokens: 64 },
          },
        });
        // 服务端已执行完毕并落库，但返回响应前强制断开 TCP 连接
        req.socket.destroy();
        return;
      }
      if (req.method === 'GET' && url.startsWith('/v1/requests/')) {
        const extId = decodeURIComponent(url.slice('/v1/requests/'.length));
        const found = executedByReqId.get(extId);
        if (!found) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(found));
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    try {
      const modelPort = new OpenAiCompatibleModelAdapter({
        provider_id: 'local-stub-e16',
        model_id: 'stub-e16-model',
        base_url: `${dropServer.baseUrl}/v1`,
        timeout_ms: 5000,
      });
      const extReqId = 'n10_e16_ext_req_1';

      await expectRejectCode(
        executeReportValidationOperation({
          runner: ws.runner,
          db: ws.db,
          objectsRoot: ws.objectsRoot,
          context: ctx,
          operation_id: valAcc.operation_id,
          external_request_id: extReqId,
          budget_reserve: { model_calls: 1, input_tokens: 700, output_tokens: 200 },
          semantic_reviewer: createModelPortSemanticReviewer({
            model_port: modelPort,
            external_request_id: extReqId,
            operation_id: valAcc.operation_id,
            attempt: 1,
          }),
        }),
        RESULT_UNKNOWN,
      );

      assert.equal(serverModelExecutions, 1);
      assert.equal(inspectOperationService(ws.db, ctx, { operation_id: valAcc.operation_id }).status, 'reconciling');
      const taskMid = inspectResearchTask(ws.db, ws.objectsRoot, ctx, { task_id: taskId });
      assert.equal(taskMid.status, 'Reconciling');
      assert.equal(taskMid.budget_usage.reserved_or_held_unknown.model_calls, 1);
      assert.equal(taskMid.budget_usage.settled.model_calls, 0);

      const reconciled = await modelPort.reconcileInvocation(extReqId);
      assert.equal(reconciled.status, 'succeeded');
      if (reconciled.status !== 'succeeded') {
        throw new Error('预期只读核对返回 succeeded');
      }

      const settled = await ws.runner.reconcileOperationAttempt({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ctx,
        operation_id: valAcc.operation_id,
        attempt: 1,
        outcome: 'succeeded',
        external_request_id: extReqId,
        budget_settled: modelUsageToBudgetTotals(reconciled.response.usage),
        receipt: { reconciled_from_external_request_id: extReqId },
      });
      assert.equal(settled.operation_status, 'succeeded');
      assert.equal(settled.budget_state, 'settled');
      assert.equal(serverModelExecutions, 1, '重连核对不得触发重复模型推理');

      const taskFinal = inspectResearchTask(ws.db, ws.objectsRoot, ctx, { task_id: taskId });
      assert.equal(taskFinal.budget_usage.reserved_or_held_unknown.model_calls, 0);
      assert.equal(taskFinal.budget_usage.settled.model_calls, 1);
      assert.equal(taskFinal.budget_usage.settled.input_tokens, 512);
      assert.equal(taskFinal.budget_usage.settled.output_tokens, 64);

      const modelLedger = modelPort.getInvocationLedger();
      assert.equal(modelLedger.length, 2);
      assert.equal(modelLedger[0].status, 'result_unknown');
      assert.equal(modelLedger[1].status, 'reconciled_succeeded');
    } finally {
      await dropServer.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Test 5 (N10+ 目标机 G2 CLI 运行器与聚合工具验证)
// ---------------------------------------------------------------------------

async function runCliAsync(
  scriptPath: string,
  args: readonly string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveOut, rejectOut) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: opts.cwd ?? REPO_ROOT,
      env: opts.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.once('error', rejectOut);
    child.once('close', (code) => {
      resolveOut({
        status: code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
  });
}

test('N10-5（目标机 G2 CLI 运行器与汇总器）：拦截明文 --api-key、导出 4 类产物、聚合硬拒模型自评、排除演示且 --api-key-env 零回显', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'pra-n10-g2cli-'));
  const outDir = join(workDir, 'dry-out');

  try {
    // 1) 安全规则：禁止通过 --api-key 传入明文密钥
    const secretFlagRun = await runCliAsync(RUN_G2_LIVE_SCRIPT_PATH, [
      '--mode',
      'live_real_model',
      '--api-key',
      'sk-never-allow',
    ]);
    assert.equal(secretFlagRun.status, 2);
    assert.ok(secretFlagRun.stderr.includes('--api-key-env'));

    // 2) 本地桩烟雾运行（3 类各 1 任务 × 1 次），导出 4 类结构化文件
    const dryRun = await runCliAsync(RUN_G2_LIVE_SCRIPT_PATH, [
      '--mode',
      'local_stub_dry_run',
      '--tasks',
      'g2_read_01,g2_cmp_01,g2_insuff_01',
      '--runs-per-task',
      '1',
      '--out-dir',
      outDir,
      '--json',
    ]);
    assert.equal(dryRun.status, 0, `dry-run CLI 失败：stderr=${dryRun.stderr}`);
    const parsedDry = JSON.parse(dryRun.stdout) as {
      ok: boolean;
      summary: {
        total_runs: number;
        delivered_complete_count: number;
        delivered_partial_count: number;
        g2_acceptance_eligible: boolean;
      };
      artifacts: {
        runs_file: string;
        summary_file: string;
        human_scoring_template_file: string;
        first_run_trials_template_file: string;
      };
    };
    assert.equal(parsedDry.ok, true);
    assert.equal(parsedDry.summary.total_runs, 3);
    assert.equal(parsedDry.summary.delivered_complete_count, 2);
    assert.equal(parsedDry.summary.delivered_partial_count, 1);
    assert.equal(parsedDry.summary.g2_acceptance_eligible, false);
    assert.equal(existsSync(parsedDry.artifacts.runs_file), true);
    assert.equal(existsSync(parsedDry.artifacts.summary_file), true);
    assert.equal(existsSync(parsedDry.artifacts.human_scoring_template_file), true);
    assert.equal(existsSync(parsedDry.artifacts.first_run_trials_template_file), true);

    const scoringTemplate = JSON.parse(
      readFileSync(parsedDry.artifacts.human_scoring_template_file, 'utf8'),
    ) as { total_facts: number; scores: Array<{ fact_id: string; task_id: string; rater_kind: string }> };
    assert.ok(scoringTemplate.total_facts >= 5);
    assert.equal(scoringTemplate.scores[0].rater_kind, 'human');

    // 3) --aggregate-only 硬拒包含 rater_kind='model' 的模型自评文件
    const badScoresPath = join(workDir, 'bad-model-scores.json');
    writeFileSync(
      badScoresPath,
      JSON.stringify([
        {
          fact_id: scoringTemplate.scores[0].fact_id,
          task_id: scoringTemplate.scores[0].task_id,
          rater_id: 'llm-judge',
          rater_kind: 'model',
          verdict: 'supported',
          scored_at: '2026-12-31T01:00:00Z',
        },
      ]),
      'utf8',
    );
    const aggReject = await runCliAsync(RUN_G2_LIVE_SCRIPT_PATH, [
      '--aggregate-only',
      '--runs-file',
      parsedDry.artifacts.runs_file,
      '--scores-file',
      badScoresPath,
      '--json',
    ]);
    assert.equal(aggReject.status, 1);
    const parsedReject = JSON.parse(aggReject.stdout) as {
      ok: boolean;
      error: { code: string; details: { reason: string } };
    };
    assert.equal(parsedReject.ok, false);
    assert.equal(parsedReject.error.code, VALIDATION_BLOCKED);
    assert.equal(parsedReject.error.details.reason, 'model_self_evaluation_forbidden');

    // 4) --aggregate-only 正常聚合双人人工评分 + 混合真实/模拟首用者 + 真实账单口径
    const goodScoresPath = join(workDir, 'human-scores.json');
    const firstFact = scoringTemplate.scores[0];
    const secondFact = scoringTemplate.scores[1];
    writeFileSync(
      goodScoresPath,
      JSON.stringify({
        scores: [
          {
            fact_id: firstFact.fact_id,
            task_id: firstFact.task_id,
            rater_id: 'human_1',
            rater_kind: 'human',
            verdict: 'supported',
            scored_at: '2026-12-31T01:05:00Z',
          },
          {
            fact_id: firstFact.fact_id,
            task_id: firstFact.task_id,
            rater_id: 'human_2',
            rater_kind: 'human',
            verdict: 'supported',
            scored_at: '2026-12-31T01:06:00Z',
          },
          {
            fact_id: secondFact.fact_id,
            task_id: secondFact.task_id,
            rater_id: 'human_1',
            rater_kind: 'human',
            verdict: 'supported',
            scored_at: '2026-12-31T01:07:00Z',
          },
          {
            fact_id: secondFact.fact_id,
            task_id: secondFact.task_id,
            rater_id: 'human_2',
            rater_kind: 'human',
            verdict: 'partially_supported',
            scored_at: '2026-12-31T01:08:00Z',
          },
        ],
      }),
      'utf8',
    );
    const trialsPath = join(workDir, 'trials.json');
    writeFileSync(
      trialsPath,
      JSON.stringify({
        sessions: [
          {
            participant_id: 'demo_ignored',
            is_simulated_demo: true,
            host_name: 'stub',
            completed_workflow: true,
            understood_completion_states: true,
            understood_evidence_gaps: true,
            duration_minutes: 2,
            confusion_or_failure_notes: [],
            recorded_at: '2026-12-31T01:09:00Z',
          },
          {
            participant_id: 'real_trial_1',
            is_simulated_demo: false,
            host_name: 'openclaw',
            completed_workflow: true,
            understood_completion_states: true,
            understood_evidence_gaps: true,
            duration_minutes: 14,
            confusion_or_failure_notes: [],
            recorded_at: '2026-12-31T01:10:00Z',
          },
        ],
      }),
      'utf8',
    );
    const finalSummaryPath = join(workDir, 'final-summary.json');
    const aggOk = await runCliAsync(RUN_G2_LIVE_SCRIPT_PATH, [
      '--aggregate-only',
      '--runs-file',
      parsedDry.artifacts.runs_file,
      '--scores-file',
      goodScoresPath,
      '--trials-file',
      trialsPath,
      '--billed-usd',
      '0.15',
      '--billing-source',
      'test_provider_invoice',
      '--out-file',
      finalSummaryPath,
      '--json',
    ]);
    assert.equal(aggOk.status, 0, `aggregate-only 失败：stderr=${aggOk.stderr}`);
    const parsedAgg = JSON.parse(aggOk.stdout) as {
      ok: boolean;
      summary: {
        cost_summary: { billed_cost_available: boolean; total_cost_usd: number };
        human_scoring_summary: { total_facts_scored: number; disagreement_count: number; disagreement_rate: number };
        first_run_trial_summary: { real_participant_count: number; excluded_simulated_demo_count: number };
        g2_acceptance_eligible: boolean;
      };
    };
    assert.equal(parsedAgg.ok, true);
    assert.equal(parsedAgg.summary.cost_summary.billed_cost_available, true);
    assert.equal(parsedAgg.summary.cost_summary.total_cost_usd, 0.15);
    assert.equal(parsedAgg.summary.human_scoring_summary.total_facts_scored, 2);
    assert.equal(parsedAgg.summary.human_scoring_summary.disagreement_count, 1);
    assert.equal(parsedAgg.summary.human_scoring_summary.disagreement_rate, 0.5);
    assert.equal(parsedAgg.summary.first_run_trial_summary.real_participant_count, 1);
    assert.equal(parsedAgg.summary.first_run_trial_summary.excluded_simulated_demo_count, 1);
    assert.equal(parsedAgg.summary.g2_acceptance_eligible, false);
    assert.equal(existsSync(finalSummaryPath), true);

    // 5) live_real_model 模式经 --api-key-env 读取凭据发送 Authorization 头，且绝不在输出中回显密钥
    const testSecret = 'pra_ephemeral_test_token_do_not_echo';
    let seenAuthHeader: string | undefined;
    const mockLiveServer = await startLocalHttpServer(async (req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        await readTextBody(req);
        seenAuthHeader = req.headers.authorization;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'live_mock_1',
            model: 'mock-live-model',
            choices: [
              {
                finish_reason: 'stop',
                message: { content: JSON.stringify({ status: 'completed', findings: [] }) },
              },
            ],
            usage: { prompt_tokens: 310, completion_tokens: 24 },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    try {
      const liveRun = await runCliAsync(
        RUN_G2_LIVE_SCRIPT_PATH,
        [
          '--mode',
          'live_real_model',
          '--base-url',
          `${mockLiveServer.baseUrl}/v1`,
          '--model',
          'mock-live-model',
          '--api-key-env',
          'PRA_TEST_LIVE_TOKEN',
          '--tasks',
          'g2_read_01',
          '--runs-per-task',
          '1',
          '--json',
        ],
        {
          env: {
            ...process.env,
            PRA_TEST_LIVE_TOKEN: testSecret,
          },
        },
      );
      assert.equal(liveRun.status, 0, `live_real_model CLI 失败：stderr=${liveRun.stderr}`);
      assert.equal(seenAuthHeader, `Bearer ${testSecret}`);
      assert.equal(liveRun.stdout.includes(testSecret), false, 'stdout 严禁回显 API Key 原文');
      assert.equal(liveRun.stderr.includes(testSecret), false, 'stderr 严禁回显 API Key 原文');
      const parsedLive = JSON.parse(liveRun.stdout) as {
        ok: boolean;
        execution_mode: string;
        summary: { total_runs: number; total_usage: { input_tokens: number; output_tokens: number } };
      };
      assert.equal(parsedLive.ok, true);
      assert.equal(parsedLive.execution_mode, 'live_real_model');
      assert.equal(parsedLive.summary.total_runs, 1);
      assert.equal(parsedLive.summary.total_usage.input_tokens, 310);
      assert.equal(parsedLive.summary.total_usage.output_tokens, 24);
    } finally {
      await mockLiveServer.close();
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

