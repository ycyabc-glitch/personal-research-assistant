// N09 模型适配端口（ModelPort）：隔离具体模型 SDK/HTTP 提供方，提供结构化调用账本、
// 取消信号透传、响应丢失（E16）转 RESULT_UNKNOWN 与重连核对出口，以及 SemanticReviewProvider 桥接。
//
// 边界约束（next-stage-research-loop-v0.1.md §4 / D-N03 / E16）：
//   - 模型端口绝不直接写数据库、绝不伪造 method='human'、绝不自行决定交付状态或篡改预算；
//   - 外部 HTTP 请求发生传输中断或超时且无法确认远端是否已执行时，一律抛出 RESULT_UNKNOWN
//     并记录完整调用错误账本，禁止自动更换幂等键盲目重放；
//   - 重连后仅经只读核对接口 reconcileInvocation(external_request_id) 查询原请求实测结果与精确 token 消耗，
//     交由 SingleProcessRunner.reconcileOperationAttempt 完成唯一一次预算结算。

import { randomUUID } from 'node:crypto';

import {
  BUDGET_EXHAUSTED,
  RESULT_UNKNOWN,
  ResearchCoreError,
  VALIDATION_BLOCKED,
} from '../errors.ts';
import type { BudgetTotals } from '../persistence/repositories.ts';
import type {
  SemanticReviewFinding,
  SemanticReviewOutput,
  SemanticReviewProvider,
  V2SemanticReviewInput,
} from '../services/validation.ts';

// ---------------------------------------------------------------------------
// 1. 公共端口类型与结构化调用账本（E16 可观测性与预算记账）
// ---------------------------------------------------------------------------

export interface ModelTokenUsage {
  model_calls: number;
  input_tokens: number;
  output_tokens: number;
}

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ModelInvokeRequest {
  /** 关联的研究操作 ID（用于审计关联与重连核对）。 */
  operation_id?: string;
  /** 对应操作尝试序号（>= 1）。 */
  attempt?: number;
  /** 可用于跨网络断连只读核对的稳定外部请求标识（调用方未给定时由端口生成）。 */
  external_request_id?: string;
  /** 目标模型标识（未指定时使用适配器默认模型）。 */
  model_id?: string;
  /** 请求消息序列。 */
  messages: readonly ModelMessage[];
  /** 可选输出 token 上限提示（绝不覆盖服务侧预算上限）。 */
  max_output_tokens?: number;
  /** 可选确定性温度参数（评测/复核建议 0）。 */
  temperature?: number;
  /** 可选结构化输出模式提示。 */
  response_format?: 'text' | 'json_object';
  /** 取消信号（透传自宿主 /stop 或 SingleProcessRunner）。 */
  signal?: AbortSignal;
  /** 本次调用允许消耗的剩余预算硬上限（预检，不替代服务侧最终预算记账）。 */
  remaining_budget?: Partial<ModelTokenUsage>;
}

export interface ModelInvokeResponse {
  external_request_id: string;
  provider_id: string;
  model_id: string;
  output_text: string;
  finish_reason: 'stop' | 'length' | 'content_filter' | 'tool_calls' | 'unknown';
  usage: ModelTokenUsage;
  /** 若由远端提供者返回，保留远端响应 ID 以便审计核对。 */
  provider_response_id?: string;
  latency_ms: number;
}

export type ModelReconcileResult =
  | {
      status: 'succeeded';
      response: ModelInvokeResponse;
    }
  | {
      status: 'failed';
      error_code: string;
      message: string;
      usage: ModelTokenUsage;
    }
  | {
      status: 'in_flight' | 'unknown';
      message: string;
    };

export type ModelInvocationLedgerStatus =
  | 'succeeded'
  | 'failed'
  | 'result_unknown'
  | 'cancelled'
  | 'reconciled_succeeded'
  | 'reconciled_failed';

export interface ModelInvocationLedgerEntry {
  ledger_id: string;
  external_request_id: string;
  operation_id?: string;
  attempt?: number;
  provider_id: string;
  model_id: string;
  status: ModelInvocationLedgerStatus;
  usage: ModelTokenUsage | null;
  error_code?: string;
  error_message?: string;
  started_at: string;
  finished_at: string;
  latency_ms: number;
}

export interface ModelProviderDescriptor {
  provider_id: string;
  model_id: string;
  protocol: 'openai_compatible_http' | 'in_process_stub';
  endpoint?: string;
  supports_abort_signal: boolean;
  supports_reconcile_lookup: boolean;
}

/** 隔离具体模型 SDK / HTTP 提供方的核心端口契约（D-N03 / N09）。 */
export interface ModelPort {
  readonly descriptor: ModelProviderDescriptor;
  invoke(request: ModelInvokeRequest): Promise<ModelInvokeResponse>;
  /**
   * 当一次网络请求因断连/超时返回 RESULT_UNKNOWN 后，经只读核对接口查询原 external_request_id 的真实结果与精确用量（E16）。
   * 不允许凭空新建一次模型调用。
   */
  reconcileInvocation(
    externalRequestId: string,
    signal?: AbortSignal,
  ): Promise<ModelReconcileResult>;
  /** 返回按时间顺序追加的只读调用与错误账本副本。 */
  getInvocationLedger(): ModelInvocationLedgerEntry[];
}

// ---------------------------------------------------------------------------
// 2. 内部校验与用量换算辅助
// ---------------------------------------------------------------------------

function assertNonNegativeInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `模型用量字段 ${field} 必须是非负安全整数`, {
      details: { reason: 'invalid_model_usage', field },
    });
  }
  return value;
}

/** 校验并规范化模型用量，供预算结算直接使用（与 BudgetTotals 兼容）。 */
export function normalizeModelTokenUsage(raw: Partial<ModelTokenUsage> | undefined): ModelTokenUsage {
  if (raw === undefined) {
    return { model_calls: 1, input_tokens: 0, output_tokens: 0 };
  }
  return {
    model_calls: assertNonNegativeInt(raw.model_calls ?? 1, 'model_calls'),
    input_tokens: assertNonNegativeInt(raw.input_tokens ?? 0, 'input_tokens'),
    output_tokens: assertNonNegativeInt(raw.output_tokens ?? 0, 'output_tokens'),
  };
}

/** 将 ModelTokenUsage 映射为 Research Core 五维 BudgetTotals 子集。 */
export function modelUsageToBudgetTotals(usage: ModelTokenUsage): Partial<BudgetTotals> {
  return {
    model_calls: usage.model_calls,
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
  };
}

function checkPreCallBudget(remaining: Partial<ModelTokenUsage> | undefined): void {
  if (remaining === undefined) {
    return;
  }
  if (remaining.model_calls !== undefined && remaining.model_calls < 1) {
    throw new ResearchCoreError(BUDGET_EXHAUSTED, '模型调用剩余预算不足，已停止派发（E12 / N09）', {
      details: { reason: 'model_calls_exhausted', remaining },
    });
  }
  if (remaining.input_tokens !== undefined && remaining.input_tokens <= 0) {
    throw new ResearchCoreError(BUDGET_EXHAUSTED, '输入 token 剩余预算不足，已停止派发（E12 / N09）', {
      details: { reason: 'input_tokens_exhausted', remaining },
    });
  }
  if (remaining.output_tokens !== undefined && remaining.output_tokens <= 0) {
    throw new ResearchCoreError(BUDGET_EXHAUSTED, '输出 token 剩余预算不足，已停止派发（E12 / N09）', {
      details: { reason: 'output_tokens_exhausted', remaining },
    });
  }
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (err instanceof Error) {
    return err.name === 'AbortError' || err.name === 'TimeoutError';
  }
  return false;
}

// ---------------------------------------------------------------------------
// 3. OpenAI 兼容 HTTP 模型适配器（零外部依赖，支持真实 HTTP、取消与 E16 断连核对）
// ---------------------------------------------------------------------------

export interface OpenAiCompatibleModelAdapterOptions {
  /** 提供方标识（仅用于审计与回执，如 'local-ollama' / 'openai-compatible'）。 */
  provider_id: string;
  /** 模型标识（如 'qwen2.5:14b' 或测试端点模型名）。 */
  model_id: string;
  /** 基础地址，例如 http://127.0.0.1:11434/v1（不含尾部斜杠）。 */
  base_url: string;
  /** 可选调用路径（默认 '/chat/completions'）。 */
  completions_path?: string;
  /** 可选只读核对路径模板（默认 '/requests/{external_request_id}'，用于 E16 断连后查询）。 */
  reconcile_path_template?: string;
  /** 可选凭据提供函数（禁止将密钥写入日志、错误详情或持久化账本）。 */
  get_api_key?: () => string | undefined;
  /** 单次请求超时（毫秒，默认 30000）。 */
  timeout_ms?: number;
  /** 可选自定义 fetch（默认使用 Node 内置 globalThis.fetch）。 */
  fetch_impl?: typeof fetch;
}

interface RawOpenAiChoice {
  message?: { content?: unknown };
  finish_reason?: unknown;
}

interface RawOpenAiResponse {
  id?: unknown;
  model?: unknown;
  choices?: unknown;
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    input_tokens?: unknown;
    output_tokens?: unknown;
  };
}

interface RawReconcilePayload {
  status?: unknown;
  response?: RawOpenAiResponse;
  error_code?: unknown;
  message?: unknown;
  usage?: {
    model_calls?: unknown;
    input_tokens?: unknown;
    output_tokens?: unknown;
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
  };
}

function parseOpenAiCompletionBody(
  body: RawOpenAiResponse,
  fallback: {
    external_request_id: string;
    provider_id: string;
    model_id: string;
    latency_ms: number;
  },
): ModelInvokeResponse {
  const choices = Array.isArray(body.choices) ? (body.choices as RawOpenAiChoice[]) : [];
  const first = choices[0];
  const content = first?.message?.content;
  if (typeof content !== 'string') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '模型响应缺少 choices[0].message.content 字符串', {
      details: { reason: 'malformed_model_response', provider_id: fallback.provider_id },
    });
  }
  const rawFinish = first?.finish_reason;
  const finish_reason: ModelInvokeResponse['finish_reason'] =
    rawFinish === 'stop' ||
    rawFinish === 'length' ||
    rawFinish === 'content_filter' ||
    rawFinish === 'tool_calls'
      ? rawFinish
      : 'unknown';

  const rawIn = body.usage?.prompt_tokens ?? body.usage?.input_tokens ?? 0;
  const rawOut = body.usage?.completion_tokens ?? body.usage?.output_tokens ?? 0;
  const usage = normalizeModelTokenUsage({
    model_calls: 1,
    input_tokens: typeof rawIn === 'number' ? rawIn : 0,
    output_tokens: typeof rawOut === 'number' ? rawOut : 0,
  });

  return {
    external_request_id: fallback.external_request_id,
    provider_id: fallback.provider_id,
    model_id: typeof body.model === 'string' && body.model.length > 0 ? body.model : fallback.model_id,
    output_text: content,
    finish_reason,
    usage,
    ...(typeof body.id === 'string' && body.id.length > 0 ? { provider_response_id: body.id } : {}),
    latency_ms: fallback.latency_ms,
  };
}

function combineAbortSignals(
  externalSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void; timedOut: () => boolean } {
  const controller = new AbortController();
  let isTimedOut = false;

  const onExternalAbort = (): void => {
    controller.abort(externalSignal?.reason ?? new Error('aborted_by_caller'));
  };

  if (externalSignal?.aborted) {
    onExternalAbort();
  } else if (externalSignal !== undefined) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    isTimedOut = true;
    controller.abort(new Error('model_request_timeout'));
  }, timeoutMs);

  const cleanup = (): void => {
    clearTimeout(timer);
    if (externalSignal !== undefined) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };

  return {
    signal: controller.signal,
    cleanup,
    timedOut: () => isTimedOut,
  };
}

/**
 * 零外部依赖的 OpenAI 兼容 HTTP 模型适配器：
 *   - 支持本地回环与真实兼容端点（如 Ollama / vLLM / 兼容网关）；
 *   - 透传 `X-Request-Id` 与 `X-Idempotency-Key` 绑定 `external_request_id`；
 *   - HTTP 4xx（非 408/429）判定为明确失败；HTTP 5xx、超时、TCP 断连或半截响应一律归为
 *     `RESULT_UNKNOWN`，保留完整调用错误账本并交由 `reconcileInvocation` 只读核对（E16）。
 */
export class OpenAiCompatibleModelAdapter implements ModelPort {
  public readonly descriptor: ModelProviderDescriptor;
  private readonly baseUrl: string;
  private readonly completionsPath: string;
  private readonly reconcilePathTemplate: string;
  private readonly getApiKey?: () => string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly ledger: ModelInvocationLedgerEntry[] = [];

  constructor(options: OpenAiCompatibleModelAdapterOptions) {
    if (!options.provider_id.trim() || !options.model_id.trim() || !options.base_url.trim()) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, 'ModelPort 配置缺少 provider_id、model_id 或 base_url', {
        details: { reason: 'invalid_model_adapter_config' },
      });
    }
    this.baseUrl = options.base_url.replace(/\/+$/, '');
    this.completionsPath = options.completions_path ?? '/chat/completions';
    this.reconcilePathTemplate = options.reconcile_path_template ?? '/requests/{external_request_id}';
    this.getApiKey = options.get_api_key;
    this.timeoutMs = options.timeout_ms ?? 30_000;
    this.fetchImpl = options.fetch_impl ?? globalThis.fetch;
    this.descriptor = {
      provider_id: options.provider_id,
      model_id: options.model_id,
      protocol: 'openai_compatible_http',
      endpoint: this.baseUrl,
      supports_abort_signal: true,
      supports_reconcile_lookup: true,
    };
  }

  private buildHeaders(externalRequestId: string, includeContentType: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Request-Id': externalRequestId,
      'X-Idempotency-Key': externalRequestId,
    };
    if (includeContentType) {
      headers['Content-Type'] = 'application/json';
    }
    const apiKey = this.getApiKey?.();
    if (typeof apiKey === 'string' && apiKey.length > 0) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
  }

  private appendLedger(entry: Omit<ModelInvocationLedgerEntry, 'ledger_id'>): void {
    this.ledger.push({
      ledger_id: `mlog_${randomUUID()}`,
      ...entry,
    });
  }

  getInvocationLedger(): ModelInvocationLedgerEntry[] {
    return this.ledger.map((e) => ({
      ...e,
      usage: e.usage ? { ...e.usage } : null,
    }));
  }

  async invoke(request: ModelInvokeRequest): Promise<ModelInvokeResponse> {
    const externalRequestId = request.external_request_id ?? `mreq_${randomUUID()}`;
    const modelId = request.model_id ?? this.descriptor.model_id;
    const startedAt = new Date().toISOString();
    const startMs = Date.now();

    // 预检预算与取消状态：在真正发出网络请求前拦截，避免产生不必要外部副作用。
    try {
      checkPreCallBudget(request.remaining_budget);
    } catch (err) {
      const code = err instanceof ResearchCoreError ? err.code : BUDGET_EXHAUSTED;
      this.appendLedger({
        external_request_id: externalRequestId,
        operation_id: request.operation_id,
        attempt: request.attempt,
        provider_id: this.descriptor.provider_id,
        model_id: modelId,
        status: 'failed',
        usage: { model_calls: 0, input_tokens: 0, output_tokens: 0 },
        error_code: code,
        error_message: err instanceof Error ? err.message : String(err),
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        latency_ms: Date.now() - startMs,
      });
      throw err;
    }

    if (request.signal?.aborted) {
      const cancelErr = new ResearchCoreError(VALIDATION_BLOCKED, '调用开始前已收到取消信号，未发出外部模型请求', {
        details: { reason: 'cancelled_before_dispatch', external_request_id: externalRequestId },
      });
      this.appendLedger({
        external_request_id: externalRequestId,
        operation_id: request.operation_id,
        attempt: request.attempt,
        provider_id: this.descriptor.provider_id,
        model_id: modelId,
        status: 'cancelled',
        usage: { model_calls: 0, input_tokens: 0, output_tokens: 0 },
        error_code: VALIDATION_BLOCKED,
        error_message: cancelErr.message,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        latency_ms: Date.now() - startMs,
      });
      throw cancelErr;
    }

    const combined = combineAbortSignals(request.signal, this.timeoutMs);
    const payload: Record<string, unknown> = {
      model: modelId,
      messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
      ...(request.max_output_tokens !== undefined ? { max_tokens: request.max_output_tokens } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.response_format === 'json_object'
        ? { response_format: { type: 'json_object' } }
        : {}),
    };

    try {
      const res = await this.fetchImpl(`${this.baseUrl}${this.completionsPath}`, {
        method: 'POST',
        headers: this.buildHeaders(externalRequestId, true),
        body: JSON.stringify(payload),
        signal: combined.signal,
      });

      const latencyMs = Date.now() - startMs;

      // 明确客户端错误（4xx 且非 408/429）：远端已明确拒绝且未成功执行。
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        const err = new ResearchCoreError(
          VALIDATION_BLOCKED,
          `模型提供方明确拒绝请求（HTTP ${res.status}）`,
          {
            details: {
              reason: 'model_provider_client_rejected',
              http_status: res.status,
              external_request_id: externalRequestId,
              provider_id: this.descriptor.provider_id,
            },
          },
        );
        this.appendLedger({
          external_request_id: externalRequestId,
          operation_id: request.operation_id,
          attempt: request.attempt,
          provider_id: this.descriptor.provider_id,
          model_id: modelId,
          status: 'failed',
          usage: { model_calls: 0, input_tokens: 0, output_tokens: 0 },
          error_code: err.code,
          error_message: err.message,
          started_at: startedAt,
          finished_at: new Date().toISOString(),
          latency_ms: latencyMs,
        });
        throw err;
      }

      // 408/429/5xx：可能已被远端受理或部分计费，归入 RESULT_UNKNOWN。
      if (!res.ok) {
        const unknownErr = new ResearchCoreError(
          RESULT_UNKNOWN,
          `模型请求返回不确定状态（HTTP ${res.status}），须经核对确认是否已计费或完成（E16）`,
          {
            details: {
              reason: 'model_http_result_unknown',
              http_status: res.status,
              external_request_id: externalRequestId,
              provider_id: this.descriptor.provider_id,
            },
          },
        );
        this.appendLedger({
          external_request_id: externalRequestId,
          operation_id: request.operation_id,
          attempt: request.attempt,
          provider_id: this.descriptor.provider_id,
          model_id: modelId,
          status: 'result_unknown',
          usage: null,
          error_code: RESULT_UNKNOWN,
          error_message: unknownErr.message,
          started_at: startedAt,
          finished_at: new Date().toISOString(),
          latency_ms: latencyMs,
        });
        throw unknownErr;
      }

      let rawBody: RawOpenAiResponse;
      try {
        rawBody = (await res.json()) as RawOpenAiResponse;
      } catch {
        const parseLost = new ResearchCoreError(
          RESULT_UNKNOWN,
          '模型响应体在传输或解析过程中截断/丢失，结果不明，须经核对查询（E16）',
          {
            details: {
              reason: 'model_response_body_lost',
              external_request_id: externalRequestId,
              provider_id: this.descriptor.provider_id,
            },
          },
        );
        this.appendLedger({
          external_request_id: externalRequestId,
          operation_id: request.operation_id,
          attempt: request.attempt,
          provider_id: this.descriptor.provider_id,
          model_id: modelId,
          status: 'result_unknown',
          usage: null,
          error_code: RESULT_UNKNOWN,
          error_message: parseLost.message,
          started_at: startedAt,
          finished_at: new Date().toISOString(),
          latency_ms: Date.now() - startMs,
        });
        throw parseLost;
      }

      const parsed = parseOpenAiCompletionBody(rawBody, {
        external_request_id: externalRequestId,
        provider_id: this.descriptor.provider_id,
        model_id: modelId,
        latency_ms: Date.now() - startMs,
      });
      this.appendLedger({
        external_request_id: externalRequestId,
        operation_id: request.operation_id,
        attempt: request.attempt,
        provider_id: this.descriptor.provider_id,
        model_id: parsed.model_id,
        status: 'succeeded',
        usage: parsed.usage,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        latency_ms: parsed.latency_ms,
      });
      return parsed;
    } catch (err) {
      if (err instanceof ResearchCoreError) {
        throw err;
      }
      const latencyMs = Date.now() - startMs;
      // 外部请求已经发出后再发生取消/超时/断连：远端是否已执行不明，均标记 RESULT_UNKNOWN（不得当作零消耗）。
      const reason =
        request.signal?.aborted && !combined.timedOut()
          ? 'aborted_after_dispatch_result_unknown'
          : combined.timedOut() || isAbortError(err)
            ? 'model_timeout_result_unknown'
            : 'model_transport_response_lost';

      const unknownErr = new ResearchCoreError(
        RESULT_UNKNOWN,
        '模型网络请求已发出但响应丢失或中断，结果与计费状态不明，已记录并转入核对（E16）',
        {
          details: {
            reason,
            external_request_id: externalRequestId,
            provider_id: this.descriptor.provider_id,
          },
        },
      );
      this.appendLedger({
        external_request_id: externalRequestId,
        operation_id: request.operation_id,
        attempt: request.attempt,
        provider_id: this.descriptor.provider_id,
        model_id: modelId,
        status: 'result_unknown',
        usage: null,
        error_code: RESULT_UNKNOWN,
        error_message: `${reason}: ${err instanceof Error ? err.message : String(err)}`,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        latency_ms: latencyMs,
      });
      throw unknownErr;
    } finally {
      combined.cleanup();
    }
  }

  async reconcileInvocation(
    externalRequestId: string,
    signal?: AbortSignal,
  ): Promise<ModelReconcileResult> {
    if (!externalRequestId.trim()) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, 'reconcileInvocation 需要非空 external_request_id', {
        details: { reason: 'missing_external_request_id' },
      });
    }
    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    const combined = combineAbortSignals(signal, this.timeoutMs);
    const lookupPath = this.reconcilePathTemplate.replace(
      '{external_request_id}',
      encodeURIComponent(externalRequestId),
    );
    try {
      const res = await this.fetchImpl(`${this.baseUrl}${lookupPath}`, {
        method: 'GET',
        headers: this.buildHeaders(externalRequestId, false),
        signal: combined.signal,
      });
      if (res.status === 404) {
        return { status: 'unknown', message: '远端核对接口未查到该请求记录（404）' };
      }
      if (!res.ok) {
        return {
          status: 'unknown',
          message: `远端核对接口暂不可用（HTTP ${res.status}），保持 waiting/reconciling`,
        };
      }
      const body = (await res.json()) as RawReconcilePayload;
      const latencyMs = Date.now() - startMs;
      if (body.status === 'succeeded' && body.response !== undefined) {
        const parsed = parseOpenAiCompletionBody(body.response, {
          external_request_id: externalRequestId,
          provider_id: this.descriptor.provider_id,
          model_id: this.descriptor.model_id,
          latency_ms: latencyMs,
        });
        this.appendLedger({
          external_request_id: externalRequestId,
          provider_id: this.descriptor.provider_id,
          model_id: parsed.model_id,
          status: 'reconciled_succeeded',
          usage: parsed.usage,
          started_at: startedAt,
          finished_at: new Date().toISOString(),
          latency_ms: latencyMs,
        });
        return { status: 'succeeded', response: parsed };
      }
      if (body.status === 'failed') {
        const usage = normalizeModelTokenUsage({
          model_calls: typeof body.usage?.model_calls === 'number' ? body.usage.model_calls : 0,
          input_tokens:
            typeof body.usage?.input_tokens === 'number'
              ? body.usage.input_tokens
              : typeof body.usage?.prompt_tokens === 'number'
                ? body.usage.prompt_tokens
                : 0,
          output_tokens:
            typeof body.usage?.output_tokens === 'number'
              ? body.usage.output_tokens
              : typeof body.usage?.completion_tokens === 'number'
                ? body.usage.completion_tokens
                : 0,
        });
        const errorCode =
          typeof body.error_code === 'string' && body.error_code.length > 0
            ? body.error_code
            : VALIDATION_BLOCKED;
        const message =
          typeof body.message === 'string' && body.message.length > 0
            ? body.message
            : '远端核对确认请求已失败';
        this.appendLedger({
          external_request_id: externalRequestId,
          provider_id: this.descriptor.provider_id,
          model_id: this.descriptor.model_id,
          status: 'reconciled_failed',
          usage,
          error_code: errorCode,
          error_message: message,
          started_at: startedAt,
          finished_at: new Date().toISOString(),
          latency_ms: latencyMs,
        });
        return { status: 'failed', error_code: errorCode, message, usage };
      }
      if (body.status === 'in_flight') {
        return { status: 'in_flight', message: '远端请求仍在执行中，禁止提前重放' };
      }
      return { status: 'unknown', message: '远端核对返回未识别状态，保持 reconciling' };
    } catch {
      return { status: 'unknown', message: '重连核对接口网络异常，保持 reconciling 等待再次查询' };
    } finally {
      combined.cleanup();
    }
  }
}

// ---------------------------------------------------------------------------
// 4. ModelPort → SemanticReviewProvider 适配桥（强制 A16 约束与精确用量透传）
// ---------------------------------------------------------------------------

export interface ModelPortSemanticReviewerOptions {
  model_port: ModelPort;
  reviewer_build?: string;
  /** 可选由宿主/调用方传入的本次外部请求 ID（供 E16 断连后按同一 ID 核对）。 */
  external_request_id?: string;
  operation_id?: string;
  attempt?: number;
  max_output_tokens?: number;
  remaining_budget?: Partial<ModelTokenUsage>;
}

interface RawReviewerJsonPayload {
  status?: unknown;
  reason?: unknown;
  findings?: unknown;
}

/**
 * 将 ModelPort 桥接为 N06 `SemanticReviewProvider`（V2 语义复核适配入口）：
 *   - 固定声明 `provider_kind = 'model'`；
 *   - 解析模型 JSON 发现清单时，严禁放行模型伪造的 `method === 'human'`（A16 硬边界）；
 *   - 将模型返回的真实 token 用量（`budget_actual`）回传给 `executeReportValidationOperation` 进行精确结算；
 *   - 若网络断连导致 `RESULT_UNKNOWN`，原样向上抛出使 Runner 原子登记 `reconciling` + `held_unknown`。
 */
export function createModelPortSemanticReviewer(
  options: ModelPortSemanticReviewerOptions,
): SemanticReviewProvider {
  const reviewerBuild =
    options.reviewer_build ??
    `model-port:${options.model_port.descriptor.provider_id}/${options.model_port.descriptor.model_id}`;

  return {
    provider_kind: 'model',
    reviewer_build: reviewerBuild,
    async review(input: V2SemanticReviewInput, signal?: AbortSignal): Promise<SemanticReviewOutput> {
      const compactPrompt = JSON.stringify({
        task_goal: input.task_spec.goal,
        questions: input.task_spec.questions,
        claims: input.claims.map((c) => ({
          claim_revision_id: c.claim_revision_id,
          kind: c.kind,
          statement: c.statement,
          scope: c.scope,
        })),
        anchors: input.anchors.map((a) => ({
          anchor_id: a.anchor_id,
          quote: a.quote,
          source_version_id: a.source_version_id,
        })),
      });

      const res = await options.model_port.invoke({
        operation_id: options.operation_id,
        attempt: options.attempt,
        external_request_id: options.external_request_id,
        messages: [
          {
            role: 'system',
            content:
              '你是受限语义复核器，仅返回合法 JSON：{"status":"completed","findings":[...]} 或 {"status":"not_run","reason":"..."}。严禁返回 method="human"。',
          },
          { role: 'user', content: compactPrompt },
        ],
        max_output_tokens: options.max_output_tokens ?? 1024,
        temperature: 0,
        response_format: 'json_object',
        signal,
        remaining_budget: options.remaining_budget,
      });

      let parsed: RawReviewerJsonPayload;
      try {
        parsed = JSON.parse(res.output_text) as RawReviewerJsonPayload;
      } catch {
        return {
          status: 'unavailable',
          reason: '模型语义复核返回非 JSON 文本，按 not_run 处理（绝不标为 passed）',
          budget_actual: modelUsageToBudgetTotals(res.usage),
        };
      }

      if (parsed.status === 'not_run' || parsed.status === 'unavailable') {
        return {
          status: parsed.status,
          reason: typeof parsed.reason === 'string' && parsed.reason.length > 0 ? parsed.reason : 'model_not_run',
          budget_actual: modelUsageToBudgetTotals(res.usage),
        };
      }

      if (parsed.status !== 'completed' || !Array.isArray(parsed.findings)) {
        return {
          status: 'unavailable',
          reason: '模型语义复核响应结构不符合契约，按 not_run 处理',
          budget_actual: modelUsageToBudgetTotals(res.usage),
        };
      }

      const findings: SemanticReviewFinding[] = [];
      for (const raw of parsed.findings) {
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
          throw new ResearchCoreError(VALIDATION_BLOCKED, '语义复核 finding 必须是对象', {
            details: { reason: 'invalid_semantic_finding' },
          });
        }
        const f = raw as Record<string, unknown>;
        if (f.method === 'human') {
          throw new ResearchCoreError(
            VALIDATION_BLOCKED,
            '模型语义复核严禁声称 method=human（A16 / N09 硬边界）',
            { details: { reason: 'model_cannot_claim_human_review', reviewer_build: reviewerBuild } },
          );
        }
        findings.push({
          code: String(f.code ?? 'SEMANTIC_ISSUE'),
          severity: f.severity as SemanticReviewFinding['severity'],
          target_type: String(f.target_type ?? 'claim_revision'),
          target_revision_id: String(f.target_revision_id ?? ''),
          message: String(f.message ?? ''),
          repair_action: f.repair_action as SemanticReviewFinding['repair_action'],
          evidence_refs: Array.isArray(f.evidence_refs) ? f.evidence_refs.map(String) : [],
          method: 'model',
          reviewer_build: reviewerBuild,
        });
      }

      return {
        status: 'completed',
        findings,
        budget_actual: modelUsageToBudgetTotals(res.usage),
      };
    },
  };
}
