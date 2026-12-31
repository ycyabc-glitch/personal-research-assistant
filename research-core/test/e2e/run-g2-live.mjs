#!/usr/bin/env node
// N10+ 目标宿主机 G2 评测与人工评分汇总 CLI（零外部依赖）。
// 用途：
//   1. 评测模式（默认）：
//      - `--mode local_stub_dry_run`：启动本机 127.0.0.1 回环桩，演练 15×3 评测流程并导出结构化产物与人工评分空白模板；
//      - `--mode live_real_model --base-url <url> --model <id> [--api-key-env <ENV>]`：连接真实 OpenAI 兼容模型
//        （如 Ollama / vLLM / 兼容网关）运行 15×3 实测，并导出 `g2-runs.json`、`g2-summary.json`、
//        `human-scoring-template.json` 与 `first-run-trials-template.json`。
//   2. 汇总模式（`--aggregate-only`）：
//      - 读入已保存的 `g2-runs.json`、人工逐事实评分文件（`--scores-file`，硬拒 `rater_kind !== 'human'`）
//        与首用体验记录文件（`--trials-file`，自动排除 `is_simulated_demo: true`），叠加可选真实账单口径
//        （`--billed-usd` + `--billing-source`），产出权威 `g2_acceptance_eligible` 与 `g2_acceptance_blockers`。
//
// 安全规则：
//   - 严禁通过 `--api-key` 命令行参数传入明文密钥（防止命令行历史与进程列表泄漏），仅接受环境变量名 `--api-key-env`；
//   - 任何时候绝不向 stdout/stderr 或导出的 JSON 产物打印 API Key 原文。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';

import { OpenAiCompatibleModelAdapter, ResearchCoreError } from '../../src/index.ts';
import { runG2BenchmarkSuite, summarizeG2BenchmarkReport } from './g2-harness.ts';
import { G2_BENCHMARK_TASKS } from './g2-tasks.ts';

function printUsage() {
  const lines = [
    '用法：',
    '  1) 执行 G2 评测并导出产物与人工评分模板：',
    '     node test/e2e/run-g2-live.mjs --mode <local_stub_dry_run|live_real_model> [选项]',
    '',
    '  2) 聚合已保存的运行记录、人工逐事实评分与真实首用者记录：',
    '     node test/e2e/run-g2-live.mjs --aggregate-only --runs-file <path> [--scores-file <path>] [--trials-file <path>] [选项]',
    '',
    '常用选项：',
    '  --mode <mode>            执行模式：local_stub_dry_run（默认）或 live_real_model',
    '  --base-url <url>         OpenAI 兼容接口基址（live_real_model 必需，如 http://127.0.0.1:11434/v1）',
    '  --model <model_id>       模型标识（live_real_model 必需，如 qwen2.5:14b）',
    '  --provider-id <id>       提供方审计标识（默认 local-stub-e2e 或 openai-compatible-live）',
    '  --api-key-env <ENV>      读取模型密钥的环境变量名（禁止直接传明文密钥）',
    '  --timeout-ms <int>       单次模型请求超时毫秒数（默认 30000）',
    '  --runs-per-task <int>    每项任务运行次数（默认 3；完整 G2 为 15 任务 × 3 = 45 次）',
    '  --tasks <id1,id2,...>    仅运行指定任务子集（烟雾检验；不足 45 次不会满足 G2 门槛）',
    '  --out-dir <dir>          写出 g2-runs.json / g2-summary.json / 人工评分与首用模板的目录',
    '  --aggregate-only         仅执行聚合，不重新发起模型调用',
    '  --runs-file <path>       聚合模式输入：g2-runs.json 路径',
    '  --execution-mode <mode>  聚合模式可选覆盖 execution_mode（默认读取 runs-file 内字段）',
    '  --scores-file <path>     人工逐事实评分 JSON 路径（硬拒绝 rater_kind !== "human"）',
    '  --trials-file <path>     首用试用者记录 JSON 路径（自动排除 is_simulated_demo: true）',
    '  --billed-usd <num>       实际提供者账单美元金额（必须与 --billing-source 成对提供）',
    '  --billing-source <str>   实际账单来源标识（如 provider_invoice_2026_12）',
    '  --out-file <path>        聚合模式可选写出最终 summary JSON 文件路径',
    '  --json                   以纯 JSON 输出到 stdout',
    '  -h, --help               显示本帮助信息',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

function parseArgs(argv) {
  const opts = {
    help: false,
    json: false,
    aggregateOnly: false,
    mode: 'local_stub_dry_run',
    executionModeOverride: undefined,
    baseUrl: undefined,
    model: undefined,
    providerId: undefined,
    apiKeyEnv: undefined,
    timeoutMs: 30_000,
    runsPerTask: 3,
    taskIds: undefined,
    outDir: undefined,
    runsFile: undefined,
    scoresFile: undefined,
    trialsFile: undefined,
    outFile: undefined,
    billedUsd: undefined,
    billingSource: undefined,
  };

  const requireValue = (flag, idx) => {
    const val = argv[idx + 1];
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`${flag} 缺少参数值`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--aggregate-only') {
      opts.aggregateOnly = true;
    } else if (arg === '--api-key' || arg.startsWith('--api-key=')) {
      throw new Error('禁止在命令行参数直接传入明文密钥（--api-key），请改用 --api-key-env <ENV_VAR_NAME>');
    } else if (arg === '--mode') {
      opts.mode = requireValue(arg, i);
      i += 1;
    } else if (arg === '--execution-mode') {
      opts.executionModeOverride = requireValue(arg, i);
      i += 1;
    } else if (arg === '--base-url') {
      opts.baseUrl = requireValue(arg, i);
      i += 1;
    } else if (arg === '--model') {
      opts.model = requireValue(arg, i);
      i += 1;
    } else if (arg === '--provider-id') {
      opts.providerId = requireValue(arg, i);
      i += 1;
    } else if (arg === '--api-key-env') {
      opts.apiKeyEnv = requireValue(arg, i);
      i += 1;
    } else if (arg === '--timeout-ms') {
      const n = Number(requireValue(arg, i));
      if (!Number.isInteger(n) || n < 500 || n > 600_000) {
        throw new Error('--timeout-ms 必须是 500..600000 之间的整数');
      }
      opts.timeoutMs = n;
      i += 1;
    } else if (arg === '--runs-per-task') {
      const n = Number(requireValue(arg, i));
      if (!Number.isInteger(n) || n < 1 || n > 20) {
        throw new Error('--runs-per-task 必须是 1..20 之间的整数');
      }
      opts.runsPerTask = n;
      i += 1;
    } else if (arg === '--tasks') {
      opts.taskIds = requireValue(arg, i)
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      i += 1;
    } else if (arg === '--out-dir') {
      opts.outDir = resolve(process.cwd(), requireValue(arg, i));
      i += 1;
    } else if (arg === '--runs-file') {
      opts.runsFile = resolve(process.cwd(), requireValue(arg, i));
      i += 1;
    } else if (arg === '--scores-file') {
      opts.scoresFile = resolve(process.cwd(), requireValue(arg, i));
      i += 1;
    } else if (arg === '--trials-file') {
      opts.trialsFile = resolve(process.cwd(), requireValue(arg, i));
      i += 1;
    } else if (arg === '--out-file') {
      opts.outFile = resolve(process.cwd(), requireValue(arg, i));
      i += 1;
    } else if (arg === '--billed-usd') {
      const n = Number(requireValue(arg, i));
      if (!Number.isFinite(n) || n < 0) {
        throw new Error('--billed-usd 必须是非负有限数字');
      }
      opts.billedUsd = n;
      i += 1;
    } else if (arg === '--billing-source') {
      opts.billingSource = requireValue(arg, i).trim();
      i += 1;
    } else {
      throw new Error(`未识别参数：${arg}`);
    }
  }

  if (
    (opts.billedUsd !== undefined && !opts.billingSource) ||
    (opts.billingSource !== undefined && opts.billedUsd === undefined)
  ) {
    throw new Error('--billed-usd 与 --billing-source 必须成对提供，禁止无账单来源估算费用');
  }

  return opts;
}

function readJsonFile(filePath, label) {
  if (!existsSync(filePath)) {
    throw new Error(`找不到 ${label} 文件：${filePath}`);
  }
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

async function startLocalStubServer() {
  let hits = 0;
  const server = createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
      }
      const bodyText = Buffer.concat(chunks).toString('utf8');
      hits += 1;
      const promptTokens = Math.max(120, Math.ceil(Buffer.byteLength(bodyText, 'utf8') / 4));
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          id: `g2_cli_stub_${hits}`,
          model: 'local-stub-v2-reviewer',
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify({ status: 'completed', findings: [] }) },
            },
          ],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: 28,
          },
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise((resolveReady, rejectReady) => {
    server.once('error', rejectReady);
    server.listen(0, '127.0.0.1', () => resolveReady());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('无法分配本地回环端口');
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    close: () =>
      new Promise((resolveClose) => {
        server.close(() => resolveClose());
      }),
  };
}

function buildHumanScoringTemplate(runs) {
  const rows = [];
  for (const run of runs) {
    for (const fact of run.facts_for_human_scoring) {
      rows.push({
        fact_id: fact.fact_id,
        task_id: fact.task_id,
        run_index: fact.run_index,
        claim_revision_id: fact.claim_revision_id,
        question_id: fact.question_id,
        statement: fact.statement,
        scope: fact.scope,
        cited_quotes: fact.cited_quotes,
        rater_id: '',
        rater_kind: 'human',
        verdict: null,
        notes: '',
        scored_at: '',
      });
    }
  }
  return {
    instructions:
      '请由至少 1 名（建议 2 名独立）人工评委逐条核对 cited_quotes 与 statement/scope 后填写 rater_id、verdict（supported | partially_supported | unsupported | out_of_scope）与 scored_at；严禁将 rater_kind 改为 model。',
    allowed_verdicts: ['supported', 'partially_supported', 'unsupported', 'out_of_scope'],
    total_facts: rows.length,
    scores: rows,
  };
}

function buildFirstRunTrialsTemplate() {
  return {
    instructions:
      '请仅记录真实首用试用者体验（is_simulated_demo 必须为 false）；公开模拟演示可标 is_simulated_demo: true 但会被统计器自动剔除，不得替代真实用户记录。',
    sessions: [
      {
        participant_id: '',
        is_simulated_demo: false,
        host_name: 'openclaw',
        completed_workflow: false,
        understood_completion_states: false,
        understood_evidence_gaps: false,
        duration_minutes: 0,
        confusion_or_failure_notes: [],
        recorded_at: '',
      },
    ],
  };
}

function printHumanSummary(summary, extraLines = []) {
  const lines = [
    `=== G2 评测汇总（execution_mode=${summary.execution_mode}） ===`,
    `总运行次数：${summary.total_runs}（成功 ${summary.success_count}，成功率 ${(summary.success_rate * 100).toFixed(2)}%）`,
    `交付分布：complete=${summary.delivered_complete_count}，partial=${summary.delivered_partial_count}，blocked_or_failed=${summary.blocked_or_failed_count}`,
    `硬约束核查：错误交付=${summary.erroneous_delivery_count}，错误引用=${summary.total_erroneous_citations}`,
    `资源使用：model_calls=${summary.total_usage.model_calls}，input_tokens=${summary.total_usage.input_tokens}，output_tokens=${summary.total_usage.output_tokens}，sources=${summary.total_usage.source_count}`,
    `耗时统计（n=${summary.latency_summary.sample_size}）：min=${summary.latency_summary.min_ms}ms，median=${summary.latency_summary.median_ms}ms，p95=${summary.latency_summary.p95_ms}ms，max=${summary.latency_summary.max_ms}ms`,
    `小样本提示：${summary.latency_summary.small_sample_caveat}`,
    `成本统计：${summary.cost_summary.billed_cost_available ? `$${summary.cost_summary.total_cost_usd} USD (${summary.cost_summary.billing_source})` : `未统计（${summary.cost_summary.notice}）`}`,
    `人工逐事实评分：${summary.human_scoring_summary ? `已评事实=${summary.human_scoring_summary.total_facts_scored}，评委=${summary.human_scoring_summary.unique_human_raters.join(',')}，分歧=${summary.human_scoring_summary.disagreement_count}/${summary.human_scoring_summary.multi_rater_facts_count}` : '未提供'}`,
    `真实首用试用者：${summary.first_run_trial_summary ? `真实人数=${summary.first_run_trial_summary.real_participant_count}（已排除模拟演示 ${summary.first_run_trial_summary.excluded_simulated_demo_count}），门禁通过=${String(summary.first_run_trial_summary.eligible_for_g2_ux_gate)}` : '未提供'}`,
    `G2 正式验收资格（g2_acceptance_eligible）：${String(summary.g2_acceptance_eligible)}`,
    ...(summary.g2_acceptance_blockers.length > 0
      ? ['阻断原因：', ...summary.g2_acceptance_blockers.map((b) => `  - ${b}`)]
      : []),
    ...extraLines,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

async function runAggregateMode(opts) {
  if (!opts.runsFile) {
    throw new Error('--aggregate-only 必须提供 --runs-file <path>');
  }
  const rawRunsDoc = readJsonFile(opts.runsFile, 'runs');
  const runs = Array.isArray(rawRunsDoc) ? rawRunsDoc : rawRunsDoc?.runs;
  if (!Array.isArray(runs)) {
    throw new Error('runs-file 必须是运行记录数组或包含 runs 数组的对象');
  }
  const executionMode =
    opts.executionModeOverride ??
    (!Array.isArray(rawRunsDoc) && typeof rawRunsDoc?.execution_mode === 'string'
      ? rawRunsDoc.execution_mode
      : runs[0]?.execution_mode ?? 'local_stub_dry_run');
  if (executionMode !== 'local_stub_dry_run' && executionMode !== 'live_real_model') {
    throw new Error(`非法 execution_mode：${String(executionMode)}`);
  }

  let humanScores;
  if (opts.scoresFile) {
    const rawScoresDoc = readJsonFile(opts.scoresFile, 'scores');
    humanScores = Array.isArray(rawScoresDoc) ? rawScoresDoc : rawScoresDoc?.scores;
    if (!Array.isArray(humanScores)) {
      throw new Error('scores-file 必须是评分数组或包含 scores 数组的对象');
    }
  }

  let firstRunSessions;
  if (opts.trialsFile) {
    const rawTrialsDoc = readJsonFile(opts.trialsFile, 'trials');
    firstRunSessions = Array.isArray(rawTrialsDoc) ? rawTrialsDoc : rawTrialsDoc?.sessions;
    if (!Array.isArray(firstRunSessions)) {
      throw new Error('trials-file 必须是试用记录数组或包含 sessions 数组的对象');
    }
  }

  const summary = summarizeG2BenchmarkReport(runs, {
    execution_mode: executionMode,
    billed_total_usd: opts.billedUsd,
    billing_source: opts.billingSource,
    human_scores: humanScores,
    first_run_sessions: firstRunSessions,
  });

  if (opts.outFile) {
    writeFileSync(opts.outFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, summary, out_file: opts.outFile ?? null }, null, 2)}\n`);
  } else {
    printHumanSummary(summary, opts.outFile ? [`输出文件：${opts.outFile}`] : []);
  }
}

async function runBenchmarkMode(opts) {
  if (opts.mode !== 'local_stub_dry_run' && opts.mode !== 'live_real_model') {
    throw new Error(`--mode 必须为 local_stub_dry_run 或 live_real_model，实际为 ${opts.mode}`);
  }

  let selectedTasks = G2_BENCHMARK_TASKS;
  if (opts.taskIds !== undefined) {
    const taskMap = new Map(G2_BENCHMARK_TASKS.map((t) => [t.task_id, t]));
    const picked = [];
    for (const id of opts.taskIds) {
      const found = taskMap.get(id);
      if (!found) {
        throw new Error(`未找到预固定任务 ID：${id}`);
      }
      picked.push(found);
    }
    if (picked.length === 0) {
      throw new Error('--tasks 至少需要指定 1 个任务 ID');
    }
    selectedTasks = picked;
  }

  let stubServer = null;
  let baseUrl = opts.baseUrl;
  let modelId = opts.model;
  let providerId = opts.providerId;
  let getApiKey;

  if (opts.mode === 'local_stub_dry_run') {
    stubServer = await startLocalStubServer();
    baseUrl = stubServer.baseUrl;
    modelId = modelId ?? 'local-stub-v2-reviewer';
    providerId = providerId ?? 'local-stub-e2e';
  } else {
    if (!baseUrl || !modelId) {
      throw new Error('--mode live_real_model 必须同时提供 --base-url 与 --model');
    }
    providerId = providerId ?? 'openai-compatible-live';
    if (opts.apiKeyEnv) {
      const envName = opts.apiKeyEnv;
      const present = process.env[envName];
      if (typeof present !== 'string' || present.trim().length === 0) {
        throw new Error(`环境变量 ${envName} 未设置或为空（已拒绝在命令行传明文密钥）`);
      }
      getApiKey = () => process.env[envName];
    }
  }

  try {
    const modelPort = new OpenAiCompatibleModelAdapter({
      provider_id: providerId,
      model_id: modelId,
      base_url: baseUrl,
      timeout_ms: opts.timeoutMs,
      ...(getApiKey !== undefined ? { get_api_key: getApiKey } : {}),
    });

    const { runs, summary } = await runG2BenchmarkSuite(selectedTasks, {
      runs_per_task: opts.runsPerTask,
      execution_mode: opts.mode,
      model_port: modelPort,
      billed_total_usd: opts.billedUsd,
      billing_source: opts.billingSource,
    });

    const artifacts = {};
    if (opts.outDir) {
      mkdirSync(opts.outDir, { recursive: true });
      const runsPath = resolve(opts.outDir, 'g2-runs.json');
      const summaryPath = resolve(opts.outDir, 'g2-summary.json');
      const scoringTemplatePath = resolve(opts.outDir, 'human-scoring-template.json');
      const trialsTemplatePath = resolve(opts.outDir, 'first-run-trials-template.json');

      writeFileSync(
        runsPath,
        `${JSON.stringify(
          {
            generated_at: new Date().toISOString(),
            execution_mode: opts.mode,
            provider_id: providerId,
            model_id: modelId,
            runs_per_task: opts.runsPerTask,
            task_ids: selectedTasks.map((t) => t.task_id),
            runs,
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
      writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
      writeFileSync(scoringTemplatePath, `${JSON.stringify(buildHumanScoringTemplate(runs), null, 2)}\n`, 'utf8');
      writeFileSync(trialsTemplatePath, `${JSON.stringify(buildFirstRunTrialsTemplate(), null, 2)}\n`, 'utf8');

      artifacts.runs_file = runsPath;
      artifacts.summary_file = summaryPath;
      artifacts.human_scoring_template_file = scoringTemplatePath;
      artifacts.first_run_trials_template_file = trialsTemplatePath;
    }

    if (opts.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, execution_mode: opts.mode, summary, artifacts }, null, 2)}\n`,
      );
    } else {
      const artifactLines =
        Object.keys(artifacts).length > 0
          ? ['已写出产物：', ...Object.entries(artifacts).map(([k, v]) => `  - ${k}: ${v}`)]
          : [];
      printHumanSummary(summary, artifactLines);
    }
  } finally {
    if (stubServer !== null) {
      await stubServer.close();
    }
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`参数错误：${msg}\n`);
    process.exit(2);
  }

  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  try {
    if (opts.aggregateOnly) {
      await runAggregateMode(opts);
    } else {
      await runBenchmarkMode(opts);
    }
  } catch (err) {
    const isCoreErr = err instanceof ResearchCoreError;
    const payload = {
      ok: false,
      error: {
        code: isCoreErr ? err.code : 'CLI_EXECUTION_ERROR',
        message: err instanceof Error ? err.message : String(err),
        details: isCoreErr ? err.details : {},
      },
    };
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      process.stderr.write(`执行失败 [${payload.error.code}]：${payload.error.message}\n`);
    }
    process.exit(1);
  }
}

await main();
