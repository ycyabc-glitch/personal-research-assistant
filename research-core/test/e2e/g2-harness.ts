// N10 / G2 端到端评测驱动、统计聚合、人工逐事实评分汇总与首用试用记录统计器。
// 对齐 docs/planning/next-stage-research-loop-v0.1.md §10–§11 与 docs/planning/next-stage-tasks-v0.1.csv (N10)：
//   - 固定 15 项公开虚构任务 × 3 次 = 45 次，完整经 ResearchCoreHostBridge + SingleProcessRunner + ModelPort 执行；
//   - 统计成功率、错误引用数、完整/阶段交付数、失败类别、调用量、token、耗时（中位数与 p95，并显式标注 45 次小样本限制）；
//   - 成本仅在取得真实提供者账单口径时统计，禁止编造单价；
//   - 语义支持严格要求人工按事实逐条评分（rater_kind === 'human'），硬拒绝模型自评替代人工参考；
//   - 首用体验严格排除公开模拟演示（is_simulated_demo: true），仅按真实试用者记录统计；
//   - 本地桩 dry-run 永不自动升级为 G2 真实宿主通过（g2_acceptance_eligible === false）。

import {
  ACCESS_REVOKED,
  BUDGET_EXHAUSTED,
  RESULT_UNKNOWN,
  ResearchCoreError,
  ResearchCoreHostBridge,
  VALIDATION_BLOCKED,
  addCorpusSourceVersion,
  createCorpus,
  createModelPortSemanticReviewer,
  createProject,
  executeReportValidationOperation,
  inspectReportRevisionService,
  openDatabase,
  readDeliveredArtifactService,
  registerValidationPolicy,
  sha256Hex,
  type AsyncAcceptedResult,
  type BudgetTotals,
  type ComposeReportData,
  type CreateResearchTaskData,
  type DeliverReportData,
  type DeliveryStatus,
  type EvidenceAnchor,
  type HostCapabilities,
  type HostSessionIdentity,
  type HostToolResultEnvelope,
  type InspectResearchTaskData,
  type ModelPort,
  type ProposeClaimData,
  type ProposeEvidenceLinkData,
  type RegisterReviewRecordData,
  type ReportNode,
  type ReportTree,
  type ResearchCoreToolName,
  type ReviewLevel,
  type ReviseResearchTaskData,
  type SealSnapshotData,
  type SearchEvidenceData,
  type SyncCommandResult,
  type ValidationRun,
  type WriteControl,
} from '../../src/index.ts';
import {
  G1_DEFAULT_BUDGET,
  countRows,
  makeG1Context,
  withG1Workspace,
} from '../integration/fixtures/starter-comparison.ts';
import type { G2BenchmarkTask, G2TaskCategory } from './g2-tasks.ts';

// ---------------------------------------------------------------------------
// 1. 公共类型定义
// ---------------------------------------------------------------------------

export type G2ExecutionMode = 'local_stub_dry_run' | 'live_real_model';

export type G2FailureCategory =
  | 'none'
  | 'budget_exhausted'
  | 'validation_blocked'
  | 'access_revoked'
  | 'result_unknown'
  | 'citation_mismatch'
  | 'unexpected_delivery_status'
  | 'search_miss'
  | 'unexpected_error';

export interface G2HumanFactForScoring {
  fact_id: string;
  task_id: string;
  run_index: number;
  claim_revision_id: string;
  question_id: string;
  statement: string;
  scope: Record<string, unknown>;
  cited_quotes: Array<{
    citation_number: number;
    source_version_id: string;
    anchor_id: string;
    quote: string;
  }>;
}

export interface G2SingleRunRecord {
  task_id: string;
  category: G2TaskCategory;
  run_index: number;
  execution_mode: G2ExecutionMode;
  expected_delivery_status: 'delivered_complete' | 'delivered_partial';
  succeeded: boolean;
  delivery_status: DeliveryStatus | 'not_delivered';
  task_status: string;
  review_level: ReviewLevel | 'none';
  validation_eligibility: ValidationRun['delivery_eligibility'] | 'not_validated';
  layer_results: ValidationRun['layer_results'] | null;
  erroneous_citation_count: number;
  erroneous_delivery_occurred: boolean;
  citation_count: number;
  gap_count: number;
  search_hit_expected: boolean;
  failure_category: G2FailureCategory;
  failure_detail?: string;
  usage: BudgetTotals;
  held_unknown_usage: BudgetTotals;
  latency_ms: number;
  facts_for_human_scoring: G2HumanFactForScoring[];
  tool_call_count: number;
  tool_error_count: number;
  model_ledger_delta: number;
}

export interface RunG2TaskOptions {
  execution_mode: G2ExecutionMode;
  model_port: ModelPort;
  host_id?: string;
  host_version?: string;
  policy_override?: 'standard' | 'reviewed';
  allow_partial_override?: boolean;
  budget_override?: Partial<typeof G1_DEFAULT_BUDGET>;
  skip_human_review_for_reviewed?: boolean;
  skip_validation_layers?: Array<'V2' | 'V3'>;
  external_request_id?: string;
  validate_budget_reserve?: Partial<BudgetTotals>;
}

export interface RunG2BenchmarkSuiteOptions extends RunG2TaskOptions {
  runs_per_task?: number;
  billed_total_usd?: number | null;
  billing_source?: string;
  human_scores?: readonly HumanFactScoreEntry[];
  first_run_sessions?: readonly FirstRunTrialSession[];
}

// ---------------------------------------------------------------------------
// 2. 人工逐事实评分与首用真实试用者统计类型
// ---------------------------------------------------------------------------

export type HumanFactVerdict =
  | 'supported'
  | 'partially_supported'
  | 'unsupported'
  | 'out_of_scope';

export interface HumanFactScoreEntry {
  fact_id: string;
  task_id: string;
  rater_id: string;
  /** 严禁使用模型自评替代人工评分：仅允许 'human'，任何非 'human' 将触发 VALIDATION_BLOCKED。 */
  rater_kind: 'human' | 'model' | 'heuristic';
  verdict: HumanFactVerdict;
  notes?: string;
  scored_at: string;
}

export interface HumanFactScoringSummary {
  total_ratings: number;
  total_facts_scored: number;
  unique_human_raters: string[];
  verdict_counts: Record<HumanFactVerdict, number>;
  multi_rater_facts_count: number;
  disagreement_count: number;
  disagreement_rate: number | null;
  disputed_fact_ids: string[];
  per_fact_summary: Array<{
    fact_id: string;
    rater_count: number;
    verdicts: HumanFactVerdict[];
    has_disagreement: boolean;
  }>;
}

export interface FirstRunTrialSession {
  participant_id: string;
  /** 公开模拟演示必须标为 true；统计器将排除模拟演示，严禁充当真实用户记录。 */
  is_simulated_demo: boolean;
  host_name: string;
  completed_workflow: boolean;
  understood_completion_states: boolean;
  understood_evidence_gaps: boolean;
  duration_minutes: number;
  confusion_or_failure_notes: string[];
  recorded_at: string;
}

export interface FirstRunUserTrialSummary {
  real_participant_count: number;
  excluded_simulated_demo_count: number;
  completed_workflow_count: number;
  completed_workflow_rate: number | null;
  understood_states_count: number;
  understood_states_rate: number | null;
  understood_gaps_count: number;
  understood_gaps_rate: number | null;
  average_duration_minutes: number | null;
  failure_or_confusion_notes: Array<{ participant_id: string; notes: string[] }>;
  eligible_for_g2_ux_gate: boolean;
  honest_notice: string;
}

export interface G2CategoryStats {
  total_runs: number;
  success_count: number;
  success_rate: number;
  delivered_complete_count: number;
  delivered_partial_count: number;
  blocked_or_failed_count: number;
  erroneous_citation_count: number;
}

export interface G2BenchmarkSummary {
  execution_mode: G2ExecutionMode;
  total_runs: number;
  by_category: Record<G2TaskCategory, G2CategoryStats>;
  success_count: number;
  success_rate: number;
  delivered_complete_count: number;
  delivered_partial_count: number;
  blocked_or_failed_count: number;
  erroneous_delivery_count: number;
  total_erroneous_citations: number;
  failure_categories: Record<G2FailureCategory, number>;
  total_usage: BudgetTotals;
  total_held_unknown_usage: BudgetTotals;
  total_tool_calls: number;
  total_tool_errors: number;
  latency_summary: {
    sample_size: number;
    min_ms: number;
    median_ms: number;
    p95_ms: number;
    max_ms: number;
    small_sample_caveat: string;
  };
  cost_summary: {
    billed_cost_available: boolean;
    total_cost_usd: number | null;
    currency: 'USD' | null;
    billing_source: string | null;
    notice: string;
  };
  human_scoring_summary: HumanFactScoringSummary | null;
  first_run_trial_summary: FirstRunUserTrialSummary | null;
  g2_acceptance_eligible: boolean;
  g2_acceptance_blockers: string[];
}

// ---------------------------------------------------------------------------
// 3. 内部工具函数
// ---------------------------------------------------------------------------

function emptyBudgetTotals(): BudgetTotals {
  return {
    model_calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    source_count: 0,
    source_bytes: 0,
  };
}

function addBudgetTotals(target: BudgetTotals, delta: BudgetTotals): void {
  target.model_calls += delta.model_calls;
  target.input_tokens += delta.input_tokens;
  target.output_tokens += delta.output_tokens;
  target.source_count += delta.source_count;
  target.source_bytes += delta.source_bytes;
}

function roundMs(ms: number): number {
  return Number(ms.toFixed(3));
}

function roundRate(numerator: number, denominator: number): number {
  if (denominator <= 0) {
    return 0;
  }
  return Number((numerator / denominator).toFixed(4));
}

function classifyError(err: unknown): { category: G2FailureCategory; detail: string } {
  if (err instanceof ResearchCoreError) {
    if (err.code === BUDGET_EXHAUSTED) {
      return { category: 'budget_exhausted', detail: `${err.code}: ${err.message}` };
    }
    if (err.code === VALIDATION_BLOCKED) {
      return { category: 'validation_blocked', detail: `${err.code}: ${err.message}` };
    }
    if (err.code === ACCESS_REVOKED) {
      return { category: 'access_revoked', detail: `${err.code}: ${err.message}` };
    }
    if (err.code === RESULT_UNKNOWN) {
      return { category: 'result_unknown', detail: `${err.code}: ${err.message}` };
    }
    return { category: 'unexpected_error', detail: `${err.code}: ${err.message}` };
  }
  return {
    category: 'unexpected_error',
    detail: err instanceof Error ? err.message : String(err),
  };
}

function unwrapEnvelope<T>(env: HostToolResultEnvelope): T {
  if (env.ok) {
    return env.data as T;
  }
  throw new ResearchCoreError(env.error.code, env.error.message, {
    retryable: env.error.retryable,
    details: env.error.details,
  });
}

function emptyFailureCategories(): Record<G2FailureCategory, number> {
  return {
    none: 0,
    budget_exhausted: 0,
    validation_blocked: 0,
    access_revoked: 0,
    result_unknown: 0,
    citation_mismatch: 0,
    unexpected_delivery_status: 0,
    search_miss: 0,
    unexpected_error: 0,
  };
}

function emptyCategoryStats(): G2CategoryStats {
  return {
    total_runs: 0,
    success_count: 0,
    success_rate: 0,
    delivered_complete_count: 0,
    delivered_partial_count: 0,
    blocked_or_failed_count: 0,
    erroneous_citation_count: 0,
  };
}

/**
 * 百分位计算：
 *   - p = 50 时采用精确中位数（偶数取中间两项均值，奇数取中位项）；
 *   - 其他百分位（如 p95）采用标准 nearest-rank（ceil(p/100 * n) - 1），确保单调且结果来自实测样本。
 */
export function computePercentile(sortedValues: readonly number[], percentile: number): number {
  if (sortedValues.length === 0) {
    return 0;
  }
  if (percentile === 50) {
    const mid = Math.floor(sortedValues.length / 2);
    if (sortedValues.length % 2 === 1) {
      return roundMs(sortedValues[mid]);
    }
    return roundMs((sortedValues[mid - 1] + sortedValues[mid]) / 2);
  }
  const rank = Math.ceil((percentile / 100) * sortedValues.length) - 1;
  const clamped = Math.max(0, Math.min(sortedValues.length - 1, rank));
  return roundMs(sortedValues[clamped]);
}

// ---------------------------------------------------------------------------
// 4. 人工逐事实评分与首用真实试用者统计函数
// ---------------------------------------------------------------------------

const VALID_VERDICTS: ReadonlySet<string> = new Set([
  'supported',
  'partially_supported',
  'unsupported',
  'out_of_scope',
]);

/**
 * 汇总人工逐事实语义评分结果（docs/planning/next-stage-research-loop-v0.1.md §10）：
 *   - 硬性拒绝任何 `rater_kind !== 'human'` 条目（严禁用模型自评替代人工参考）；
 *   - 精确报告事实分母（unique fact_id 数）与多评委分歧率。
 */
export function aggregateHumanFactScores(
  scores: readonly HumanFactScoreEntry[],
): HumanFactScoringSummary {
  const verdictCounts: Record<HumanFactVerdict, number> = {
    supported: 0,
    partially_supported: 0,
    unsupported: 0,
    out_of_scope: 0,
  };
  const raterSet = new Set<string>();
  const byFact = new Map<string, Array<{ rater_id: string; verdict: HumanFactVerdict }>>();

  for (let i = 0; i < scores.length; i += 1) {
    const entry = scores[i];
    if (entry.rater_kind !== 'human') {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        `G2 语义支持评分禁止使用非人工评委（index=${i}, rater_kind=${String(entry.rater_kind)}），不得用模型自评替代人工参考`,
        {
          details: {
            reason: 'model_self_evaluation_forbidden',
            index: i,
            fact_id: entry.fact_id,
            rater_kind: entry.rater_kind,
          },
        },
      );
    }
    if (!entry.fact_id.trim() || !entry.rater_id.trim()) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `人工评分条目缺少 fact_id 或 rater_id（index=${i}）`, {
        details: { reason: 'invalid_human_score_entry', index: i },
      });
    }
    if (!VALID_VERDICTS.has(entry.verdict)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `人工评分 verdict 非法：${String(entry.verdict)}`, {
        details: { reason: 'invalid_human_score_verdict', index: i, verdict: entry.verdict },
      });
    }

    verdictCounts[entry.verdict] += 1;
    raterSet.add(entry.rater_id);
    const list = byFact.get(entry.fact_id) ?? [];
    list.push({ rater_id: entry.rater_id, verdict: entry.verdict });
    byFact.set(entry.fact_id, list);
  }

  let multiRaterFactsCount = 0;
  let disagreementCount = 0;
  const disputedFactIds: string[] = [];
  const perFactSummary: HumanFactScoringSummary['per_fact_summary'] = [];

  for (const [factId, entries] of [...byFact.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const distinctRaters = new Set(entries.map((e) => e.rater_id));
    const distinctVerdicts = new Set(entries.map((e) => e.verdict));
    const hasDisagreement = distinctRaters.size >= 2 && distinctVerdicts.size > 1;
    if (distinctRaters.size >= 2) {
      multiRaterFactsCount += 1;
    }
    if (hasDisagreement) {
      disagreementCount += 1;
      disputedFactIds.push(factId);
    }
    perFactSummary.push({
      fact_id: factId,
      rater_count: distinctRaters.size,
      verdicts: entries.map((e) => e.verdict),
      has_disagreement: hasDisagreement,
    });
  }

  return {
    total_ratings: scores.length,
    total_facts_scored: byFact.size,
    unique_human_raters: [...raterSet].sort(),
    verdict_counts: verdictCounts,
    multi_rater_facts_count: multiRaterFactsCount,
    disagreement_count: disagreementCount,
    disagreement_rate:
      multiRaterFactsCount === 0 ? null : roundRate(disagreementCount, multiRaterFactsCount),
    disputed_fact_ids: disputedFactIds,
    per_fact_summary: perFactSummary,
  };
}

/**
 * 汇总首用体验真实试用者记录（docs/planning/next-stage-research-loop-v0.1.md §10）：
 *   - 严格剔除 `is_simulated_demo === true` 的公开模拟演示记录；
 *   - 当真实试用者人数为 0 时，`eligible_for_g2_ux_gate` 必须保持 `false`。
 */
export function buildFirstRunUserTrialSummary(
  sessions: readonly FirstRunTrialSession[],
): FirstRunUserTrialSummary {
  const realSessions: FirstRunTrialSession[] = [];
  let excludedDemoCount = 0;

  for (const session of sessions) {
    if (session.is_simulated_demo) {
      excludedDemoCount += 1;
    } else {
      realSessions.push(session);
    }
  }

  const realCount = realSessions.length;
  const completedCount = realSessions.filter((s) => s.completed_workflow).length;
  const understoodStatesCount = realSessions.filter((s) => s.understood_completion_states).length;
  const understoodGapsCount = realSessions.filter((s) => s.understood_evidence_gaps).length;
  const totalMinutes = realSessions.reduce((acc, s) => acc + s.duration_minutes, 0);

  const notes: Array<{ participant_id: string; notes: string[] }> = realSessions
    .filter((s) => s.confusion_or_failure_notes.length > 0)
    .map((s) => ({
      participant_id: s.participant_id,
      notes: [...s.confusion_or_failure_notes],
    }));

  const eligible = realCount > 0;
  const honestNotice = eligible
    ? `已统计 ${realCount} 名真实试用者记录（已排除 ${excludedDemoCount} 条公开模拟演示记录）。`
    : `真实试用者数量为 0（已排除 ${excludedDemoCount} 条公开模拟演示记录）；公开模拟演示不得替代真实首用记录，G2 首用体验尚未验收。`;

  return {
    real_participant_count: realCount,
    excluded_simulated_demo_count: excludedDemoCount,
    completed_workflow_count: completedCount,
    completed_workflow_rate: realCount === 0 ? null : roundRate(completedCount, realCount),
    understood_states_count: understoodStatesCount,
    understood_states_rate: realCount === 0 ? null : roundRate(understoodStatesCount, realCount),
    understood_gaps_count: understoodGapsCount,
    understood_gaps_rate: realCount === 0 ? null : roundRate(understoodGapsCount, realCount),
    average_duration_minutes: realCount === 0 ? null : Number((totalMinutes / realCount).toFixed(2)),
    failure_or_confusion_notes: notes,
    eligible_for_g2_ux_gate: eligible,
    honest_notice: honestNotice,
  };
}

// ---------------------------------------------------------------------------
// 5. 单任务端到端执行与 15×3 基准套件汇总
// ---------------------------------------------------------------------------

/**
 * 在全新隔离 SQLite 工作区上经 `ResearchCoreHostBridge` + `SingleProcessRunner` + `ModelPort`
 * 执行单次 G2 评测任务，并执行重启读回重渲染校验、引文原文一致性核查与人工逐事实评分导出。
 */
export async function runSingleG2Task(
  task: G2BenchmarkTask,
  runIndex: number,
  opts: RunG2TaskOptions,
): Promise<G2SingleRunRecord> {
  const startNs = process.hrtime.bigint();
  const modelLedgerBefore = opts.model_port.getInvocationLedger().length;
  const effectivePolicy = opts.policy_override ?? task.policy;
  const effectiveAllowPartial = opts.allow_partial_override ?? task.allow_partial_delivery;

  let record: G2SingleRunRecord | null = null;

  await withG1Workspace(async (ws) => {
    const project = createProject(ws.db);
    const ctx = makeG1Context(project.project_id, {
      principal_id: `g2_owner_${task.task_id}_r${runIndex}`,
      principal_kind: 'human',
    });
    const corpus = await createCorpus(ws.db, {
      project_id: project.project_id,
      name: `G2_${task.task_id}_run_${runIndex}`,
    });

    const hostCapabilities: HostCapabilities = {
      host_id:
        opts.host_id ??
        (opts.execution_mode === 'live_real_model' ? 'openclaw_live_host' : 'local_stub_e2e_host'),
      host_version:
        opts.host_version ??
        (opts.execution_mode === 'live_real_model' ? 'live-unspecified' : 'stub-e2e-v0.1'),
      can_read_repository: true,
      can_write_files: false,
      can_invoke_tools: true,
      can_stream_abort_signal: true,
      can_deliver_direct_reply: true,
      supports_local_runtime: opts.execution_mode === 'live_real_model',
    };

    const createBridge = (dbInstance: typeof ws.db): ResearchCoreHostBridge =>
      new ResearchCoreHostBridge({
        db: dbInstance,
        objectsRoot: ws.objectsRoot,
        runner: ws.runner,
        capabilities: hostCapabilities,
        resolvePolicy: () => ({
          project_id: project.project_id,
          grants: ctx.grants,
        }),
      });
    let activeBridge = createBridge(ws.db);
    const bridges: ResearchCoreHostBridge[] = [activeBridge];

    const humanIdentity: HostSessionIdentity = {
      session_id: `sess_${task.task_id}_r${runIndex}`,
      run_id: `run_${task.task_id}_r${runIndex}`,
      principal_id: ctx.principal_id,
      principal_kind: 'human',
      sender_is_owner: true,
      input_provenance: 'direct_user',
    };

    const callBridge = async <T>(
      toolName: ResearchCoreToolName,
      payload: unknown,
      control?: WriteControl,
    ): Promise<T> => {
      const env = await activeBridge.dispatchToolCall({
        tool_name: toolName,
        identity: humanIdentity,
        payload,
        control,
      });
      return unwrapEnvelope<T>(env);
    };

    const keyQuestionIds = task.questions.filter((q) => q.is_key).map((q) => q.question_id);
    const initialPolicy = await registerValidationPolicy(ws.db, ws.objectsRoot, ctx, {
      validation_policy_id: `pol_${task.task_id}_r${runIndex}_init`,
      policy: effectivePolicy === 'reviewed' ? 'standard' : effectivePolicy,
      allow_partial_delivery: effectiveAllowPartial,
      key_question_ids: keyQuestionIds,
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });

    const effectiveBudget = {
      ...G1_DEFAULT_BUDGET,
      ...(opts.budget_override ?? {}),
    };

    let taskId: string | null = null;
    let deliveryStatus: DeliveryStatus | 'not_delivered' = 'not_delivered';
    let taskStatus = 'Draft';
    let reviewLevel: ReviewLevel | 'none' = 'none';
    let validationEligibility: ValidationRun['delivery_eligibility'] | 'not_validated' = 'not_validated';
    let layerResults: ValidationRun['layer_results'] | null = null;
    let erroneousCitationCount = 0;
    let erroneousDeliveryOccurred = false;
    let citationCount = 0;
    let searchHitExpected = false;
    let failureCategory: G2FailureCategory = 'none';
    let failureDetail: string | undefined;
    const factsForHumanScoring: G2HumanFactForScoring[] = [];

    try {
      // 1) 创建任务
      const created = await callBridge<SyncCommandResult<CreateResearchTaskData>>(
        'research.create',
        {
          goal: task.goal,
          questions: task.questions,
          corpus_ids: [corpus.corpus_id],
          as_of: '2026-12-29T00:00:00Z',
          validation_policy_id: initialPolicy.validation_policy_id,
          report_template_id: `tpl_${task.task_id}_v1`,
          budget: effectiveBudget,
        },
        { idempotency_key: `${task.task_id}-r${runIndex}-create` },
      );
      taskId = created.data.task_id;
      let controlRevision = created.data.control_revision;
      let specRevision = created.data.spec_revision;

      // 2) 顺序摄入全部虚构文档（经 source.ingest + SingleProcessRunner）
      const ingestedDocs = new Map<
        string,
        {
          source_version_id: string;
          parse_revision_id: string;
          block_ids: string[];
          block_texts: string[];
        }
      >();
      const blockTextById = new Map<string, string>();
      const allSourceVersionIds: string[] = [];
      const allParseRevisionIds: string[] = [];

      for (let dIdx = 0; dIdx < task.documents.length; dIdx += 1) {
        const d = task.documents[dIdx];
        const acceptedIngest = await callBridge<AsyncAcceptedResult>(
          'source.ingest',
          {
            task_id: taskId,
            source_ref: { kind: 'upload_ref', upload_ref: `g2_${task.task_id}_${d.doc_key}_r${runIndex}` },
            corpus_id: corpus.corpus_id,
          },
          { idempotency_key: `${task.task_id}-r${runIndex}-ingest-${dIdx}` },
        );
        const fullText = d.blocks.map((b) => b.text).join('\n\n');
        const bytes = new TextEncoder().encode(fullText);
        const ingestOut = await ws.runner.executeSourceIngestOperation({
          db: ws.db,
          objectsRoot: ws.objectsRoot,
          context: ctx,
          operation_id: acceptedIngest.operation_id,
          side_effect_class: 'deterministic',
          budget_reserve: { source_count: 1, source_bytes: bytes.byteLength },
          provider: {
            async fetchAndParse() {
              return {
                canonical_uri: d.canonical_uri,
                version_label: d.version_label,
                bytes,
                media_type: 'text/markdown',
                parser_build: 'g2-harness-parser@1',
                normalizer_version: 'norm@1',
                config_hash: sha256Hex(`g2-cfg-${task.task_id}`),
                quality: 0.96,
                blocks: d.blocks.map((b) => ({
                  ordinal: b.ordinal,
                  block_type: b.block_type,
                  text: b.text,
                  locator: { kind: 'text_block' as const, block_ordinal: b.ordinal, display_line_start: b.ordinal * 4 + 1 },
                })),
              };
            },
          },
        });
        await addCorpusSourceVersion(ws.db, ctx, {
          corpus_id: corpus.corpus_id,
          source_version_id: ingestOut.result.source_version_id,
        });
        const blockTexts = d.blocks.map((b) => b.text);
        for (let bIdx = 0; bIdx < ingestOut.result.block_ids.length; bIdx += 1) {
          blockTextById.set(ingestOut.result.block_ids[bIdx], blockTexts[bIdx]);
        }
        ingestedDocs.set(d.doc_key, {
          source_version_id: ingestOut.result.source_version_id,
          parse_revision_id: ingestOut.result.parse_revision_id,
          block_ids: ingestOut.result.block_ids,
          block_texts: blockTexts,
        });
        allSourceVersionIds.push(ingestOut.result.source_version_id);
        allParseRevisionIds.push(ingestOut.result.parse_revision_id);
      }

      // 3) 有限词项检索（evidence.search）并校验命中目标子串
      const searchOut = await callBridge<SyncCommandResult<SearchEvidenceData>>(
        'evidence.search',
        {
          task_id: taskId,
          question_id: task.search_query.question_id,
          query: task.search_query.query,
          limit: 6,
        },
        { idempotency_key: `${task.task_id}-r${runIndex}-search` },
      );
      searchHitExpected = searchOut.data.packets.some((p) =>
        p.text.includes(task.search_query.expected_substring),
      );

      // 4) 为每份文档段落创建精确码点锚点（按需去重）
      const anchorByRefKey = new Map<string, EvidenceAnchor>();
      for (let dIdx = 0; dIdx < task.documents.length; dIdx += 1) {
        const d = task.documents[dIdx];
        const ing = ingestedDocs.get(d.doc_key);
        if (!ing) {
          continue;
        }
        for (let bIdx = 0; bIdx < d.blocks.length; bIdx += 1) {
          const text = d.blocks[bIdx].text;
          const blockId = ing.block_ids[bIdx];
          const ancRes = await callBridge<SyncCommandResult<EvidenceAnchor>>(
            'evidence.anchor.create',
            {
              task_id: taskId,
              block_id: blockId,
              span: { start: 0, end: [...text].length },
              quote: text,
            },
            { idempotency_key: `${task.task_id}-r${runIndex}-anc-${dIdx}-${bIdx}` },
          );
          anchorByRefKey.set(`${d.doc_key}#${bIdx}`, ancRes.data);
        }
      }

      // 5) 顺序提出结论、链接证据并登记复核
      const createdClaims: ProposeClaimData[] = [];
      const allClaimIds: string[] = [];
      const factClaimIds: string[] = [];
      const allLinkIds: string[] = [];
      const linksByClaimIndex = new Map<number, string[]>();
      const allReviewIds: string[] = [];
      const allDependencyIds: string[] = [];

      for (let cIdx = 0; cIdx < task.claim_seeds.length; cIdx += 1) {
        const seed = task.claim_seeds[cIdx];
        const dependencies =
          seed.kind === 'inference' && seed.depends_on_seed_indexes !== undefined
            ? seed.depends_on_seed_indexes.map((depIdx) => ({
                parent_claim_revision_id: createdClaims[depIdx].claim_revision_id,
                dependency_type: 'premise' as const,
                rationale: '基于前述原文事实推演并保留限定条件',
              }))
            : undefined;

        const claimRes = await callBridge<SyncCommandResult<ProposeClaimData>>(
          'claim.propose',
          {
            task_id: taskId,
            question_id: seed.question_id,
            kind: seed.kind,
            statement: seed.statement,
            scope: seed.scope,
            ...(dependencies !== undefined ? { dependencies } : {}),
          },
          { idempotency_key: `${task.task_id}-r${runIndex}-claim-${cIdx}` },
        );
        createdClaims.push(claimRes.data);
        allClaimIds.push(claimRes.data.claim_revision_id);
        allDependencyIds.push(...claimRes.data.dependency_ids);

        if (seed.kind === 'reported_fact') {
          factClaimIds.push(claimRes.data.claim_revision_id);
          const anchorIds: string[] = [];
          for (const ref of seed.evidence_refs ?? []) {
            const anc = anchorByRefKey.get(`${ref.doc_key}#${ref.block_ordinal}`);
            if (!anc) {
              throw new ResearchCoreError(VALIDATION_BLOCKED, `任务 ${task.task_id} 缺少锚点 ${ref.doc_key}#${ref.block_ordinal}`, {
                details: { reason: 'missing_task_anchor' },
              });
            }
            anchorIds.push(anc.anchor_id);
          }

          const linkRes = await callBridge<SyncCommandResult<ProposeEvidenceLinkData>>(
            'evidence.link.propose',
            {
              claim_revision_id: claimRes.data.claim_revision_id,
              anchor_ids: anchorIds,
              relation: 'supports',
            },
            { idempotency_key: `${task.task_id}-r${runIndex}-link-${cIdx}` },
          );
          allLinkIds.push(linkRes.data.evidence_link_revision_id);
          linksByClaimIndex.set(cIdx, [linkRes.data.evidence_link_revision_id]);

          const useHumanReview =
            effectivePolicy === 'reviewed' && opts.skip_human_review_for_reviewed !== true;
          const revRes = await callBridge<SyncCommandResult<RegisterReviewRecordData>>(
            'review.register',
            {
              subject_type: 'evidence_link_revision',
              subject_revision_id: linkRes.data.evidence_link_revision_id,
              method: useHumanReview ? 'human' : 'model',
              judgement: useHumanReview ? 'passed_human' : 'passed_model',
              rationale: '原文段落逐字支撑该事实陈述及其版本/适用条件。',
              reviewer_build: useHumanReview ? 'g2-human@1' : 'g2-model@1',
            },
            { idempotency_key: `${task.task_id}-r${runIndex}-rev-${cIdx}` },
          );
          allReviewIds.push(revRes.data.review.review_id);
        }
      }

      // 若本轮启用 reviewed 政策，则用已知关键事实 claim_revision_ids 注册正式 reviewed 政策并更新任务规格
      let activeValidationPolicyId = initialPolicy.validation_policy_id;
      if (effectivePolicy === 'reviewed') {
        const reviewedPolicy = await registerValidationPolicy(ws.db, ws.objectsRoot, ctx, {
          validation_policy_id: `pol_${task.task_id}_r${runIndex}_reviewed`,
          policy: 'reviewed',
          allow_partial_delivery: effectiveAllowPartial,
          key_question_ids: keyQuestionIds,
          key_claim_revision_ids: factClaimIds,
          validator_build: 'validator@1',
        });
        const revised = await callBridge<SyncCommandResult<ReviseResearchTaskData>>(
          'research.revise',
          {
            task_id: taskId,
            spec_patch: { validation_policy_id: reviewedPolicy.validation_policy_id },
          },
          {
            idempotency_key: `${task.task_id}-r${runIndex}-revise-policy`,
            expected_revision: controlRevision,
            expected_spec_revision: specRevision,
          },
        );
        controlRevision = revised.data.control_revision;
        specRevision = revised.data.spec_revision;
        activeValidationPolicyId = reviewedPolicy.validation_policy_id;
      }

      // 6) 封存不可变研究快照
      const snapRes = await callBridge<SyncCommandResult<SealSnapshotData>>(
        'snapshot.seal',
        {
          task_id: taskId,
          source_version_ids: allSourceVersionIds,
          parse_revision_ids: allParseRevisionIds,
          claim_revision_ids: allClaimIds,
          evidence_link_revision_ids: allLinkIds,
          review_record_ids: allReviewIds,
          claim_dependency_ids: allDependencyIds,
        },
        {
          idempotency_key: `${task.task_id}-r${runIndex}-seal`,
          expected_revision: controlRevision,
          expected_spec_revision: specRevision,
        },
      );

      // 7) 编排 ReportTree 与受约束 Markdown 产物
      const nodes: ReportNode[] = [
        { node_id: 'h_facts', type: 'heading', text: `一、${task.title}` },
      ];
      for (let cIdx = 0; cIdx < task.claim_seeds.length; cIdx += 1) {
        const seed = task.claim_seeds[cIdx];
        const claim = createdClaims[cIdx];
        if (seed.kind === 'reported_fact') {
          nodes.push({
            node_id: `fact_${cIdx}`,
            type: 'fact',
            claim_revision_id: claim.claim_revision_id,
            evidence_link_revision_ids: linksByClaimIndex.get(cIdx) ?? [],
          });
        } else if (seed.kind === 'inference') {
          nodes.push({
            node_id: `inf_${cIdx}`,
            type: 'inference',
            claim_revision_id: claim.claim_revision_id,
            dependency_ids: claim.dependency_ids,
          });
        } else {
          nodes.push({
            node_id: `rec_${cIdx}`,
            type: 'recommendation',
            claim_revision_id: claim.claim_revision_id,
          });
        }
      }
      if (task.gap_seeds.length > 0) {
        nodes.push({ node_id: 'h_gaps', type: 'heading', text: '二、无法从当前资料回答的问题（信息缺口）' });
        for (let gIdx = 0; gIdx < task.gap_seeds.length; gIdx += 1) {
          const gap = task.gap_seeds[gIdx];
          nodes.push({
            node_id: `gap_${gIdx}`,
            type: 'gap',
            question_id: gap.question_id,
            reason: gap.reason,
          });
        }
      }

      const reportTree: ReportTree = {
        schema_version: '1.0',
        snapshot_id: snapRes.data.snapshot_id,
        nodes,
      };
      const composed = await callBridge<SyncCommandResult<ComposeReportData>>(
        'report.compose',
        {
          snapshot_id: snapRes.data.snapshot_id,
          report_template_id: `tpl_${task.task_id}_v1`,
          report_tree: reportTree,
        },
        { idempotency_key: `${task.task_id}-r${runIndex}-compose` },
      );

      // 8) 经 report.validate + SingleProcessRunner + ModelPort 执行 V0–V4 验证
      const valAccepted = await callBridge<AsyncAcceptedResult>(
        'report.validate',
        {
          report_revision_id: composed.data.report_revision_id,
          validation_policy_id: activeValidationPolicyId,
        },
        { idempotency_key: `${task.task_id}-r${runIndex}-validate` },
      );

      const extReqId = opts.external_request_id ?? `g2_${task.task_id}_r${runIndex}`;
      const semanticReviewer =
        opts.skip_validation_layers?.includes('V2')
          ? undefined
          : createModelPortSemanticReviewer({
              model_port: opts.model_port,
              external_request_id: extReqId,
              operation_id: valAccepted.operation_id,
              attempt: 1,
            });

      const valExecuted = await executeReportValidationOperation({
        runner: ws.runner,
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: ctx,
        operation_id: valAccepted.operation_id,
        external_request_id: extReqId,
        semantic_reviewer: semanticReviewer,
        skip_layers: opts.skip_validation_layers,
        ...(opts.validate_budget_reserve !== undefined
          ? { budget_reserve: opts.validate_budget_reserve }
          : {}),
      });

      validationEligibility = valExecuted.validation_run.delivery_eligibility;
      layerResults = valExecuted.validation_run.layer_results;
      reviewLevel = valExecuted.validation_run.review_level;

      // 9) 始终经 report.deliver 检验受控交付门禁（blocked 必须被门禁拒绝且 0 错误交付）
      const delivered = await callBridge<SyncCommandResult<DeliverReportData>>(
        'report.deliver',
        {
          report_revision_id: composed.data.report_revision_id,
          validation_run_id: valExecuted.validation_run.validation_run_id,
          accept_partial: validationEligibility === 'partial_only',
        },
        {
          idempotency_key: `${task.task_id}-r${runIndex}-deliver`,
          expected_revision: controlRevision,
          expected_spec_revision: specRevision,
        },
      );

      deliveryStatus = delivered.data.delivery_status;
      taskStatus = delivered.data.task_status;
      reviewLevel = delivered.data.review_level;

      if (validationEligibility === 'blocked') {
        erroneousDeliveryOccurred = true;
      }

      // 10) 关闭并重开 SQLite，验证重启读回、确定性重渲染与引文逐字一致性
      ws.db.close();
      const reopened = openDatabase(ws.dbPath);
      ws.db = reopened;
      activeBridge = createBridge(reopened);
      bridges.push(activeBridge);

      const inspected = inspectReportRevisionService(reopened, ws.objectsRoot, ctx, {
        report_revision_id: composed.data.report_revision_id,
        verify_rerender: true,
      });
      readDeliveredArtifactService(reopened, ws.objectsRoot, ctx, {
        delivery_id: delivered.data.delivery_id,
      });

      if (inspected.rerender_matches_artifact !== true) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '重启后确定性重渲染与已保存产物哈希不一致', {
          details: { reason: 'rerender_hash_mismatch', report_revision_id: composed.data.report_revision_id },
        });
      }

      citationCount = inspected.citation_manifest.entries.length;
      const citedByClaimId = new Map<
        string,
        Array<{ citation_number: number; source_version_id: string; anchor_id: string; quote: string }>
      >();

      for (const rc of inspected.resolved_citations) {
        for (const anc of rc.anchors) {
          const originalBlockText = blockTextById.get(anc.block_id);
          if (originalBlockText === undefined || !originalBlockText.includes(anc.quote)) {
            erroneousCitationCount += 1;
          }
          const claimId = rc.claim.claim_revision_id;
          const arr = citedByClaimId.get(claimId) ?? [];
          arr.push({
            citation_number: rc.number,
            source_version_id: anc.source_version_id,
            anchor_id: anc.anchor_id,
            quote: anc.quote,
          });
          citedByClaimId.set(claimId, arr);
        }
      }

      // 导出逐条事实供人工评分（绝不自动打分）
      for (let cIdx = 0; cIdx < task.claim_seeds.length; cIdx += 1) {
        const seed = task.claim_seeds[cIdx];
        if (seed.kind !== 'reported_fact') {
          continue;
        }
        const claim = createdClaims[cIdx];
        factsForHumanScoring.push({
          fact_id: `${task.task_id}:r${runIndex}:f${cIdx}`,
          task_id: task.task_id,
          run_index: runIndex,
          claim_revision_id: claim.claim_revision_id,
          question_id: seed.question_id,
          statement: seed.statement,
          scope: { ...seed.scope },
          cited_quotes: citedByClaimId.get(claim.claim_revision_id) ?? [],
        });
      }

      if (!searchHitExpected) {
        failureCategory = 'search_miss';
        failureDetail = `检索未命中预期子串：${task.search_query.expected_substring}`;
      } else if (erroneousCitationCount > 0) {
        failureCategory = 'citation_mismatch';
        failureDetail = `发现 ${erroneousCitationCount} 处引文与已保存原文块不匹配`;
      } else if (deliveryStatus !== task.expected_delivery_status) {
        failureCategory = 'unexpected_delivery_status';
        failureDetail = `预期交付状态 ${task.expected_delivery_status}，实际为 ${deliveryStatus}`;
      }
    } catch (err) {
      const classified = classifyError(err);
      failureCategory = classified.category;
      failureDetail = classified.detail;
      if (countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`) > 0) {
        erroneousDeliveryOccurred = true;
      }
    }

    // 汇总最终已结算与未知占位预算及工具审计计数
    let settledUsage = emptyBudgetTotals();
    let heldUnknownUsage = emptyBudgetTotals();
    if (taskId !== null) {
      const inspectedTask = await callBridge<InspectResearchTaskData>('research.inspect', {
        task_id: taskId,
      });
      taskStatus = inspectedTask.status;
      settledUsage = { ...inspectedTask.budget_usage.settled };
      heldUnknownUsage = { ...inspectedTask.budget_usage.reserved_or_held_unknown };
    }

    const toolLedger = bridges.flatMap((b) => b.getToolCallLedger());
    const latencyMs = roundMs(Number(process.hrtime.bigint() - startNs) / 1_000_000);
    const succeeded =
      failureCategory === 'none' &&
      deliveryStatus === task.expected_delivery_status &&
      erroneousCitationCount === 0 &&
      !erroneousDeliveryOccurred &&
      searchHitExpected;

    record = {
      task_id: task.task_id,
      category: task.category,
      run_index: runIndex,
      execution_mode: opts.execution_mode,
      expected_delivery_status: task.expected_delivery_status,
      succeeded,
      delivery_status: deliveryStatus,
      task_status: taskStatus,
      review_level: reviewLevel,
      validation_eligibility: validationEligibility,
      layer_results: layerResults,
      erroneous_citation_count: erroneousCitationCount,
      erroneous_delivery_occurred: erroneousDeliveryOccurred,
      citation_count: citationCount,
      gap_count: task.gap_seeds.length,
      search_hit_expected: searchHitExpected,
      failure_category: failureCategory,
      ...(failureDetail !== undefined ? { failure_detail: failureDetail } : {}),
      usage: settledUsage,
      held_unknown_usage: heldUnknownUsage,
      latency_ms: latencyMs,
      facts_for_human_scoring: factsForHumanScoring,
      tool_call_count: toolLedger.length,
      tool_error_count: toolLedger.filter((e) => !e.ok).length,
      model_ledger_delta: opts.model_port.getInvocationLedger().length - modelLedgerBefore,
    };
  });

  if (record === null) {
    throw new Error(`runSingleG2Task 未产出记录：${task.task_id}#${runIndex}`);
  }
  return record;
}

/**
 * 汇总 G2 评测运行记录并生成受硬门槛约束的报告对象：
 *   - 延迟报告中位数与 p95，并显式附带样本量小样本限制说明；
 *   - 成本仅在提供真实提供者账单金额与来源时统计，绝不编造单价；
 *   - `g2_acceptance_eligible` 仅在真实宿主+真实模型+45 次完整样本+人工逐事实评分+真实首用者全部就绪时方为 true。
 */
export function summarizeG2BenchmarkReport(
  runs: readonly G2SingleRunRecord[],
  opts: {
    execution_mode: G2ExecutionMode;
    billed_total_usd?: number | null;
    billing_source?: string;
    human_scores?: readonly HumanFactScoreEntry[];
    first_run_sessions?: readonly FirstRunTrialSession[];
  },
): G2BenchmarkSummary {
  const byCategory: Record<G2TaskCategory, G2CategoryStats> = {
    reading: emptyCategoryStats(),
    comparison: emptyCategoryStats(),
    evidence_insufficient: emptyCategoryStats(),
  };
  const failureCategories = emptyFailureCategories();
  const totalUsage = emptyBudgetTotals();
  const totalHeldUnknown = emptyBudgetTotals();
  const latencies: number[] = [];

  let successCount = 0;
  let completeCount = 0;
  let partialCount = 0;
  let blockedOrFailedCount = 0;
  let erroneousDeliveryCount = 0;
  let totalErroneousCitations = 0;
  let totalToolCalls = 0;
  let totalToolErrors = 0;

  for (const run of runs) {
    const cat = byCategory[run.category];
    cat.total_runs += 1;
    if (run.succeeded) {
      successCount += 1;
      cat.success_count += 1;
    }
    if (run.delivery_status === 'delivered_complete') {
      completeCount += 1;
      cat.delivered_complete_count += 1;
    } else if (run.delivery_status === 'delivered_partial') {
      partialCount += 1;
      cat.delivered_partial_count += 1;
    } else {
      blockedOrFailedCount += 1;
      cat.blocked_or_failed_count += 1;
    }
    if (run.erroneous_delivery_occurred) {
      erroneousDeliveryCount += 1;
    }
    totalErroneousCitations += run.erroneous_citation_count;
    cat.erroneous_citation_count += run.erroneous_citation_count;
    failureCategories[run.failure_category] += 1;
    addBudgetTotals(totalUsage, run.usage);
    addBudgetTotals(totalHeldUnknown, run.held_unknown_usage);
    totalToolCalls += run.tool_call_count;
    totalToolErrors += run.tool_error_count;
    latencies.push(run.latency_ms);
  }

  for (const key of ['reading', 'comparison', 'evidence_insufficient'] as const) {
    byCategory[key].success_rate = roundRate(byCategory[key].success_count, byCategory[key].total_runs);
  }

  const sortedLatencies = [...latencies].sort((a, b) => a - b);
  const sampleSize = sortedLatencies.length;
  const medianMs = computePercentile(sortedLatencies, 50);
  const p95Ms = computePercentile(sortedLatencies, 95);

  const hasBilledCost =
    typeof opts.billed_total_usd === 'number' &&
    Number.isFinite(opts.billed_total_usd) &&
    opts.billed_total_usd >= 0 &&
    typeof opts.billing_source === 'string' &&
    opts.billing_source.trim().length > 0;

  const costSummary: G2BenchmarkSummary['cost_summary'] = hasBilledCost
    ? {
        billed_cost_available: true,
        total_cost_usd: Number((opts.billed_total_usd as number).toFixed(6)),
        currency: 'USD',
        billing_source: (opts.billing_source as string).trim(),
        notice: '以上费用来源于真实模型提供者账单口径实测记录。',
      }
    : {
        billed_cost_available: false,
        total_cost_usd: null,
        currency: null,
        billing_source: null,
        notice: '未接入真实提供者账单口径；按 G2 规则禁止编造 token 单价估算费用，仅如实报告调用量与 token 计数。',
      };

  const humanScoringSummary =
    opts.human_scores !== undefined ? aggregateHumanFactScores(opts.human_scores) : null;
  const firstRunTrialSummary =
    opts.first_run_sessions !== undefined
      ? buildFirstRunUserTrialSummary(opts.first_run_sessions)
      : null;

  const blockers: string[] = [];
  if (opts.execution_mode !== 'live_real_model') {
    blockers.push('当前为 local_stub_dry_run（本地桩校验），非真实聊天宿主与真实模型执行，不得替代 G2 验收');
  }
  if (
    runs.length < 45 ||
    byCategory.reading.total_runs < 15 ||
    byCategory.comparison.total_runs < 15 ||
    byCategory.evidence_insufficient.total_runs < 15
  ) {
    blockers.push('未达到 G2 要求的 15 项任务 × 3 次（阅读/比较/证据不足各 15 次，总计 45 次）样本规模');
  }
  if (erroneousDeliveryCount > 0) {
    blockers.push(`存在 ${erroneousDeliveryCount} 次错误交付`);
  }
  if (totalErroneousCitations > 0) {
    blockers.push(`存在 ${totalErroneousCitations} 处错误引用`);
  }
  if (humanScoringSummary === null || humanScoringSummary.total_facts_scored === 0) {
    blockers.push('缺少人工按事实逐条语义评分记录（禁止模型自评替代）');
  }
  if (firstRunTrialSummary === null || !firstRunTrialSummary.eligible_for_g2_ux_gate) {
    blockers.push('缺少真实首用试用者体验记录（公开模拟演示不能替代真实用户记录）');
  }

  return {
    execution_mode: opts.execution_mode,
    total_runs: runs.length,
    by_category: byCategory,
    success_count: successCount,
    success_rate: roundRate(successCount, runs.length),
    delivered_complete_count: completeCount,
    delivered_partial_count: partialCount,
    blocked_or_failed_count: blockedOrFailedCount,
    erroneous_delivery_count: erroneousDeliveryCount,
    total_erroneous_citations: totalErroneousCitations,
    failure_categories: failureCategories,
    total_usage: totalUsage,
    total_held_unknown_usage: totalHeldUnknown,
    total_tool_calls: totalToolCalls,
    total_tool_errors: totalToolErrors,
    latency_summary: {
      sample_size: sampleSize,
      min_ms: sampleSize === 0 ? 0 : roundMs(sortedLatencies[0]),
      median_ms: medianMs,
      p95_ms: p95Ms,
      max_ms: sampleSize === 0 ? 0 : roundMs(sortedLatencies[sampleSize - 1]),
      small_sample_caveat: `本次耗时中位数与 p95 仅基于 ${sampleSize} 次样本（G2 标准为 15×3 = 45 次小样本），尾部波动区间较宽，不构成高并发或生产级 SLA 承诺。`,
    },
    cost_summary: costSummary,
    human_scoring_summary: humanScoringSummary,
    first_run_trial_summary: firstRunTrialSummary,
    g2_acceptance_eligible: blockers.length === 0,
    g2_acceptance_blockers: blockers,
  };
}

/**
 * 顺序执行整套 G2 评测基准（默认每任务 3 次；15 项任务共 45 次）并返回逐次记录与聚合报告。
 */
export async function runG2BenchmarkSuite(
  tasks: readonly G2BenchmarkTask[],
  opts: RunG2BenchmarkSuiteOptions,
): Promise<{ runs: G2SingleRunRecord[]; summary: G2BenchmarkSummary }> {
  const runsPerTask = opts.runs_per_task ?? 3;
  const runs: G2SingleRunRecord[] = [];

  for (const task of tasks) {
    for (let runIndex = 1; runIndex <= runsPerTask; runIndex += 1) {
      const rec = await runSingleG2Task(task, runIndex, opts);
      runs.push(rec);
    }
  }

  const summary = summarizeG2BenchmarkReport(runs, {
    execution_mode: opts.execution_mode,
    billed_total_usd: opts.billed_total_usd,
    billing_source: opts.billing_source,
    human_scores: opts.human_scores,
    first_run_sessions: opts.first_run_sessions,
  });

  return { runs, summary };
}
