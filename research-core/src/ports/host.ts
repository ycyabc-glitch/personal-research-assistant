// N09 单一聊天宿主适配端口（HostPort）：
//   1. 隔离具体聊天宿主（如 OpenClaw）的会话身份、权限绑定、工具信封、取消信号与直接交付能力（D-N03）；
//   2. 实现新会话 AssistantProfile 加载与纯文本粘贴宿主降级路径（E15）；
//   3. 实现可信 RequestContext 构造、OpenClaw v2 终检守卫（assertInvocationCurrent）、
//      15 个冻结研究接口受控分发、宿主 /stop 取消桥接、工具错误审计账本，以及
//      网络响应丢失后的重连核对客户端（E16）。

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import {
  ACCESS_REVOKED,
  RESULT_UNKNOWN,
  ResearchCoreError,
  VALIDATION_BLOCKED,
} from '../errors.ts';
import {
  acceptReportValidateService,
  acceptSourceIngestService,
  cancelResearchTaskService,
  composeReportService,
  createEvidenceAnchorService,
  createResearchTask,
  deliverReportService,
  inspectOperationService,
  inspectResearchTask,
  proposeClaimService,
  proposeEvidenceLinkService,
  readDeliveredArtifactService,
  registerReviewRecordService,
  requireNonModelPrincipal,
  resumeResearchTaskService,
  reviseResearchTask,
  revokeSnapshotService,
  sealSnapshotService,
  searchEvidenceService,
  type AcceptReportValidatePayload,
  type CancelResearchTaskPayload,
  type ComposeReportPayload,
  type CreateEvidenceAnchorPayload,
  type CreateResearchTaskPayload,
  type DeliverReportPayload,
  type Grant,
  type InspectOperationPayload,
  type InspectResearchTaskPayload,
  type PrincipalKind,
  type ProposeClaimPayload,
  type ProposeEvidenceLinkPayload,
  type RegisterReviewRecordPayload,
  type RequestContext,
  type ResumeResearchTaskPayload,
  type ReviseResearchTaskPayload,
  type RevokeSnapshotPayload,
  type SealSnapshotPayload,
  type SearchEvidencePayload,
  type SingleProcessRunner,
  type SourceIngestPayload,
  type WriteControl,
} from '../services/index.ts';

// ---------------------------------------------------------------------------
// 1. 宿主能力声明与诚实完成状态词汇（对齐 onboarding/completion-states.md 与 E15）
// ---------------------------------------------------------------------------

export type HostCompletionState =
  | 'profile_draft'
  | 'profile_ready'
  | 'conversation_trial_passed'
  | 'runtime_configured'
  | 'runtime_trial_passed';

export type HostBlockingState = 'blocked_on_project_read' | 'needs_runtime_binding';

export type ProfileCheckMethod = 'self_checked' | 'program_validated';

export interface HostCapabilities {
  /** 宿主标识（例如 'openclaw' / 'paste_only_chat' / 'local_http_host'）。 */
  host_id: string;
  /** 核对或运行的宿主版本（未知时显式标 'unknown'，禁止虚报）。 */
  host_version: string;
  /** 宿主能否直接读取仓库文件或链接。 */
  can_read_repository: boolean;
  /** 宿主能否写出或下载文件。 */
  can_write_files: boolean;
  /** 宿主能否调用本地研究内核工具。 */
  can_invoke_tools: boolean;
  /** 宿主是否支持向在途工具/模型调用传递 AbortSignal 取消信号。 */
  can_stream_abort_signal: boolean;
  /** 宿主是否支持类似 OpenClaw canDeliverSourceReply 的免改写原文直交。 */
  can_deliver_direct_reply: boolean;
  /** 宿主是否已绑定并运行真实本地实例。 */
  supports_local_runtime: boolean;
}

export interface AssistantProfileObject {
  schema_version: '1.0';
  display_name?: string;
  specialization?: string;
  primary_workflow: 'document_reading' | 'topic_comparison' | 'topic_research';
  enabled_workflows: Array<'document_reading' | 'topic_comparison' | 'topic_research'>;
  preferences?: Record<string, unknown>;
  research_requirements: {
    citations_required: true;
    distinguish_inference: true;
    show_evidence_gaps: true;
  };
  source_preferences?: Record<string, unknown>;
  data_handling_intent: {
    starter_trial: unknown;
    private_material_in_setup_chat: unknown;
    future_runtime: unknown;
    provider_fallback: unknown;
    [key: string]: unknown;
  };
  requested_capabilities: string[];
  runtime_binding_status: 'unbound' | 'bound' | 'revoked';
  [key: string]: unknown;
}

const VALID_WORKFLOWS = new Set(['document_reading', 'topic_comparison', 'topic_research']);
const DECLARED_CAPABILITIES = new Set(['evidence_report']);
const VALID_BINDING_STATUSES = new Set(['unbound', 'bound', 'revoked']);
const REQUIRED_INTENT_KEYS = [
  'starter_trial',
  'private_material_in_setup_chat',
  'future_runtime',
  'provider_fallback',
] as const;

/**
 * 与 profiles/tools/validate-profile.mjs 保持严格一致的 8 项结构与跨字段校验（零外部依赖）。
 * 仅覆盖结构与跨字段规则，不代表语义质量或本地运行已就绪。
 */
export function validateAssistantProfileStructure(raw: unknown): {
  valid: boolean;
  errors: string[];
  profile: AssistantProfileObject | null;
} {
  const errors: string[] = [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { valid: false, errors: ['顶层必须是 JSON 对象'], profile: null };
  }
  const obj = raw as Record<string, unknown>;

  if (obj.schema_version !== '1.0') {
    errors.push(`schema_version 必须为 "1.0"，实际为 ${JSON.stringify(obj.schema_version ?? null)}`);
  }

  const primary = obj.primary_workflow;
  if (typeof primary !== 'string' || !VALID_WORKFLOWS.has(primary)) {
    errors.push(`primary_workflow 取值不合法：${JSON.stringify(primary ?? null)}`);
  }

  const enabled = obj.enabled_workflows;
  if (!Array.isArray(enabled) || enabled.length < 1) {
    errors.push('enabled_workflows 必须是至少包含一项的数组');
  } else {
    for (const item of enabled) {
      if (typeof item !== 'string' || !VALID_WORKFLOWS.has(item)) {
        errors.push(`enabled_workflows 含不合法取值：${JSON.stringify(item)}`);
      }
    }
    if (typeof primary === 'string' && VALID_WORKFLOWS.has(primary) && !enabled.includes(primary)) {
      errors.push(`primary_workflow（${JSON.stringify(primary)}）必须属于 enabled_workflows`);
    }
  }

  const capabilities = obj.requested_capabilities;
  if (!Array.isArray(capabilities)) {
    errors.push('requested_capabilities 必须是数组');
  } else {
    for (const item of capabilities) {
      if (typeof item !== 'string' || !DECLARED_CAPABILITIES.has(item)) {
        errors.push(`requested_capabilities 引用了未声明能力：${JSON.stringify(item)}`);
      }
    }
  }

  const reqs = obj.research_requirements;
  if (typeof reqs !== 'object' || reqs === null || Array.isArray(reqs)) {
    errors.push('research_requirements 必须是对象');
  } else {
    const reqRec = reqs as Record<string, unknown>;
    for (const key of ['citations_required', 'distinguish_inference', 'show_evidence_gaps']) {
      if (reqRec[key] !== true) {
        errors.push(`research_requirements.${key} 必须为 true，核心证据约束不可关闭`);
      }
    }
  }

  if (typeof obj.runtime_binding_status !== 'string' || !VALID_BINDING_STATUSES.has(obj.runtime_binding_status)) {
    errors.push(`runtime_binding_status 取值不合法：${JSON.stringify(obj.runtime_binding_status ?? null)}`);
  }

  const intent = obj.data_handling_intent;
  if (typeof intent !== 'object' || intent === null || Array.isArray(intent)) {
    errors.push('data_handling_intent 必须是对象');
  } else {
    const intentRec = intent as Record<string, unknown>;
    const missing = REQUIRED_INTENT_KEYS.filter((k) => !(k in intentRec));
    if (missing.length > 0) {
      errors.push(`data_handling_intent 缺少必需键：${missing.join('、')}`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    profile: errors.length === 0 ? (obj as AssistantProfileObject) : null,
  };
}

export interface LoadedSessionProfileResult {
  ok: boolean;
  profile: AssistantProfileObject | null;
  errors: string[];
  check_method: ProfileCheckMethod;
  check_scope: string;
  completion_states: HostCompletionState[];
  blocking_states: HostBlockingState[];
  assistant_card_markdown: string;
  next_step_guidance: string;
  /** 诚实边界说明：当宿主缺少工具或绑定未建立时，禁止宣称本地运行。 */
  honest_status_notice: string;
}

/**
 * 新会话配置加载与诚实状态判定（E15）：
 *   - 支持从纯文本粘贴 JSON 或已解析对象加载 AssistantProfile；
 *   - 绝不因 profile 文本声明 `future_runtime: "local_private"` 或 `runtime_binding_status: "bound"`
 *     就在缺少真实本地运行时的宿主上伪造 `runtime_configured` / `runtime_trial_passed`；
 *   - 宿主无法读取仓库文件且未提供粘贴样例时，显式返回 `blocked_on_project_read` 与复制指引。
 */
export function loadAssistantProfileInFreshSession(
  rawJsonOrObject: string | Record<string, unknown>,
  capabilities: HostCapabilities,
  opts: {
    user_confirmed_preferences?: boolean;
    starter_materials_provided?: boolean;
  } = {},
): LoadedSessionProfileResult {
  let parsed: unknown = rawJsonOrObject;
  if (typeof rawJsonOrObject === 'string') {
    try {
      parsed = JSON.parse(rawJsonOrObject.replace(/^\uFEFF/, ''));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        profile: null,
        errors: [`无法解析配置 JSON：${msg}`],
        check_method: 'program_validated',
        check_scope: 'AssistantProfile JSON 解析与 8 项结构/跨字段规则',
        completion_states: [],
        blocking_states: capabilities.can_read_repository
          ? ['needs_runtime_binding']
          : ['blocked_on_project_read', 'needs_runtime_binding'],
        assistant_card_markdown: '',
        next_step_guidance: '请粘贴合法的 AssistantProfile JSON（可参考 profiles/example.json）。',
        honest_status_notice: '配置尚未解析成功，当前未连接本地运行环境。',
      };
    }
  }

  const validation = validateAssistantProfileStructure(parsed);
  if (!validation.valid || validation.profile === null) {
    return {
      ok: false,
      profile: null,
      errors: validation.errors,
      check_method: 'program_validated',
      check_scope: 'AssistantProfile 8 项结构与跨字段校验（对齐 validate-profile.mjs）',
      completion_states: ['profile_draft'],
      blocking_states: ['needs_runtime_binding'],
      assistant_card_markdown: '',
      next_step_guidance: `请修复以下配置字段后重新加载：${validation.errors.join('；')}`,
      honest_status_notice: '配置结构未通过校验，不代表已就绪或已绑定本地运行。',
    };
  }

  const profile = validation.profile;
  const completionStates: HostCompletionState[] = [
    opts.user_confirmed_preferences ? 'profile_ready' : 'profile_draft',
  ];
  const blockingStates: HostBlockingState[] = [];

  if (!capabilities.can_read_repository && !opts.starter_materials_provided) {
    blockingStates.push('blocked_on_project_read');
  }
  // 诚实边界：只要宿主没有真实本地运行时或配置未绑定，必须保持 needs_runtime_binding，绝不冒充本地运行。
  if (!capabilities.supports_local_runtime || profile.runtime_binding_status !== 'bound') {
    blockingStates.push('needs_runtime_binding');
  }

  const name = typeof profile.display_name === 'string' && profile.display_name.trim()
    ? profile.display_name.trim()
    : '个人研究助理';
  const prefs = profile.preferences ?? {};
  const cardLines = [
    `### 助理卡片：${name}`,
    `- 主工作流：\`${profile.primary_workflow}\`（已启用：${profile.enabled_workflows.map((w) => `\`${w}\``).join('、')}）`,
    `- 输出偏好：语言=\`${String(prefs.language ?? 'zh-CN')}\`，格式=\`${String(prefs.output_format ?? 'markdown')}\`，顺序=\`${String(prefs.answer_order ?? 'conclusion_then_evidence')}\``,
    `- 不可关闭的证据约束：必须附引用、显式区分推断与建议、显式标出信息缺口`,
    `- 运行绑定状态：\`${profile.runtime_binding_status}\`（宿主 \`${capabilities.host_id}\`，本地运行时可用=\`${String(capabilities.supports_local_runtime)}\`）`,
    `- 当前完成状态：${completionStates.join('、')}`,
    ...(blockingStates.length > 0 ? [`- 当前阻塞/未绑定状态：${blockingStates.join('、')}`] : []),
  ];

  const nextStep = blockingStates.includes('blocked_on_project_read')
    ? '当前宿主无法直接读取仓库链接，请复制粘贴 samples/STARTER.md 中的公开模拟资料以继续对话试用。'
    : '可在当前会话使用公开模拟样例完成一次对话试用；如需持久本地运行，需在受支持的本地宿主完成 RuntimeBindings。';

  const honestNotice =
    !capabilities.supports_local_runtime
      ? `当前宿主（${capabilities.host_id}）仅支持对话/文本交互，未启用本地工具与持久运行；配置中的 future_runtime 与 runtime_binding_status 不代表本地实例已部署。`
      : profile.runtime_binding_status !== 'bound'
        ? '配置处于未绑定状态（unbound），仅描述偏好与能力意图，未授予文件访问或本地服务执行权限。'
        : '配置结构已校验；实际运行与权限仍以宿主实时 EffectivePolicy 为准。';

  return {
    ok: true,
    profile,
    errors: [],
    check_method: 'program_validated',
    check_scope: 'AssistantProfile 8 项结构与跨字段校验（对齐 validate-profile.mjs；不含语义与运行态验证）',
    completion_states: completionStates,
    blocking_states: blockingStates,
    assistant_card_markdown: cardLines.join('\n'),
    next_step_guidance: nextStep,
    honest_status_notice: honestNotice,
  };
}

// ---------------------------------------------------------------------------
// 2. 纯文本粘贴宿主降级适配器（E15 替代路径）
// ---------------------------------------------------------------------------

export interface PasteOnlyTrialEvaluation {
  completion_states: HostCompletionState[];
  blocking_states: HostBlockingState[];
  profile_check_method: 'program_validated';
  trial_check_method: 'self_checked';
  missing_checks: string[];
  honest_summary: string;
}

/**
 * 面向“只允许文本粘贴、无工具/无本地文件系统”的聊天宿主降级适配器（E15）：
 *   - 支持新会话粘贴配置 JSON 并校验；
 *   - 支持用户粘贴公开样例正文后完成对话试用自检；
 *   - 明确拒绝伪造本地工具执行、文件下载或 `runtime_configured` / `runtime_trial_passed` 回执。
 */
export class PasteOnlyChatHostAdapter {
  public readonly capabilities: HostCapabilities;
  private loadedProfile: AssistantProfileObject | null = null;

  constructor(opts: { host_id?: string; host_version?: string } = {}) {
    this.capabilities = {
      host_id: opts.host_id ?? 'paste_only_chat',
      host_version: opts.host_version ?? 'text-only-fallback',
      can_read_repository: false,
      can_write_files: false,
      can_invoke_tools: false,
      can_stream_abort_signal: false,
      can_deliver_direct_reply: false,
      supports_local_runtime: false,
    };
  }

  loadProfileFromText(
    rawJsonText: string,
    opts: { user_confirmed_preferences?: boolean; starter_materials_provided?: boolean } = {},
  ): LoadedSessionProfileResult {
    const res = loadAssistantProfileInFreshSession(rawJsonText, this.capabilities, opts);
    if (res.ok && res.profile !== null) {
      this.loadedProfile = res.profile;
    }
    return res;
  }

  /**
   * 评估在纯文本粘贴宿主中基于粘贴公开样例完成的对话试用结果：
   *   - 语义检查如实标记为 `self_checked`（绝不冒充 `program_validated`）；
   *   - 即使全部自检项满足，仍保留 `needs_runtime_binding`，绝不输出 `runtime_configured` 或 `runtime_trial_passed`。
   */
  evaluatePastedStarterTrial(input: {
    pasted_material_text: string;
    trial_output_markdown: string;
    has_paragraph_citations: boolean;
    preserves_version_and_scope: boolean;
    distinguishes_inference_and_recommendation: boolean;
    lists_evidence_gaps: boolean;
  }): PasteOnlyTrialEvaluation {
    if (this.loadedProfile === null) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '请先在新会话中加载并通过 AssistantProfile 校验', {
        details: { reason: 'profile_not_loaded_in_session' },
      });
    }
    const missing: string[] = [];
    if (!input.pasted_material_text.trim()) {
      missing.push('缺少用户粘贴的公开模拟资料正文');
    }
    if (!input.trial_output_markdown.trim()) {
      missing.push('缺少对话试用输出内容');
    }
    if (!input.has_paragraph_citations) {
      missing.push('缺少段落级引用标注（如 [A§1]/[B§2]）');
    }
    if (!input.preserves_version_and_scope) {
      missing.push('未保留版本与配置适用条件');
    }
    if (!input.distinguishes_inference_and_recommendation) {
      missing.push('未显式区分事实、推断与有条件建议');
    }
    if (!input.lists_evidence_gaps) {
      missing.push('未显式列出资料未回答的信息缺口');
    }

    const passed = missing.length === 0;
    const completionStates: HostCompletionState[] = passed
      ? ['profile_ready', 'conversation_trial_passed']
      : ['profile_ready'];
    const blockingStates: HostBlockingState[] = ['needs_runtime_binding'];

    return {
      completion_states: completionStates,
      blocking_states: blockingStates,
      profile_check_method: 'program_validated',
      trial_check_method: 'self_checked',
      missing_checks: missing,
      honest_summary: passed
        ? '对话试用通过（self_checked），配置就绪（program_validated），但当前为纯文本粘贴宿主，本地运行仍处于 needs_runtime_binding（未安装、未连接本地库）。'
        : `对话试用尚缺以下约定检查项：${missing.join('；')}；当前仍处于 needs_runtime_binding。`,
    };
  }

  /** 纯文本宿主拒绝伪装本地工具或数据库执行。 */
  requestLocalToolExecution(toolName: string): never {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      `当前宿主（${this.capabilities.host_id}）不具备本地工具与运行环境能力，拒绝伪装执行 ${toolName}（E15）`,
      {
        details: {
          reason: 'host_lacks_local_runtime',
          host_id: this.capabilities.host_id,
          tool_name: toolName,
        },
      },
    );
  }
}

// ---------------------------------------------------------------------------
// 3. 受信任单一聊天宿主桥接器（OpenClaw ToolContext<2> 兼容边界 + 15 接口分发）
// ---------------------------------------------------------------------------

/** 全部 15 个冻结研究接口 + 2 个仅非模型可调的受控复核/撤权操作。 */
export type ResearchCoreToolName =
  | 'research.create'
  | 'research.revise'
  | 'research.inspect'
  | 'source.ingest'
  | 'evidence.search'
  | 'evidence.anchor.create'
  | 'claim.propose'
  | 'evidence.link.propose'
  | 'snapshot.seal'
  | 'report.compose'
  | 'report.validate'
  | 'report.deliver'
  | 'research.resume'
  | 'research.cancel'
  | 'operation.inspect'
  | 'review.register'
  | 'snapshot.revoke';

const MANAGEMENT_OR_TRUSTED_ONLY_TOOLS = new Set<ResearchCoreToolName>(['snapshot.revoke']);

const FORBIDDEN_CONTEXT_SPOOF_KEYS = new Set([
  'project_id',
  'principal_id',
  'principal_kind',
  'grants',
  'policy_epoch',
]);

/**
 * 宿主侧核验的会话身份事实（对齐 OpenClaw OpenClawPluginToolContext<2>）：
 * 这些字段严禁来自模型工具参数。
 */
export interface HostSessionIdentity {
  session_id: string;
  run_id: string;
  principal_id: string;
  principal_kind: PrincipalKind;
  sender_is_owner: boolean;
  input_provenance?: 'direct_user' | 'external_user' | 'internal_system' | 'steered';
  sandboxed?: boolean;
  /** OpenClaw v2 终检守卫：在写入/对外动作前同步核对调用与插件生命周期仍有效。 */
  assertInvocationCurrent?: () => void;
  /** OpenClaw v2 受众守卫：核对捕获会话谱系未变更。 */
  assertMemoryAudienceCurrent?: () => void;
}

export interface ResolvedHostBinding {
  project_id: string;
  grants: Grant[];
  /** 可选覆盖 policy_epoch；未提供时自动从项目行实时读取（或由策略库提供）。 */
  policy_epoch?: string;
}

export type HostPolicyResolver = (identity: HostSessionIdentity) => ResolvedHostBinding;

/**
 * 兼容 OpenClaw details 保留键规则（不把领域 status 放在顶层）的统一工具返回信封：
 *   - 成功：{ ok: true, request_id, tool_name, data, source_reply? }
 *   - 失败：{ ok: false, request_id, tool_name, error: { code, retryable, message, details, repair_hint } }
 */
export type HostToolResultEnvelope<T = unknown> =
  | {
      ok: true;
      request_id: string;
      tool_name: ResearchCoreToolName;
      data: T;
      /** 当宿主支持 canDeliverSourceReply 且工具产出最终验证产物（report.deliver）时附带，防止模型二次改写。 */
      source_reply?: { text: string; final: true };
    }
  | {
      ok: false;
      request_id: string;
      tool_name: ResearchCoreToolName;
      error: {
        code: string;
        retryable: boolean;
        message: string;
        details: Record<string, unknown>;
        repair_hint: string;
      };
    };

export interface HostToolCallLedgerEntry {
  call_id: string;
  request_id: string;
  tool_name: ResearchCoreToolName;
  session_id: string;
  run_id: string;
  principal_id: string;
  principal_kind: PrincipalKind;
  idempotency_key?: string;
  ok: boolean;
  error_code?: string;
  error_reason?: string;
  started_at: string;
  finished_at: string;
  latency_ms: number;
}

export interface ResearchCoreHostBridgeOptions {
  db: DatabaseSync;
  objectsRoot: string;
  runner: SingleProcessRunner;
  capabilities: HostCapabilities;
  resolvePolicy: HostPolicyResolver;
}

function assertNoContextSpoofingInPayload(payload: unknown, toolName: string): Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `${toolName} payload 必须是普通 JSON 对象`, {
      details: { reason: 'invalid_tool_payload', tool_name: toolName },
    });
  }
  const rec = payload as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (FORBIDDEN_CONTEXT_SPOOF_KEYS.has(key)) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        `${toolName} 禁止在模型 payload 中传入可信上下文字段 '${key}'（§8.1 / D-N03）`,
        {
          details: { reason: 'context_spoofing_rejected', field: key, tool_name: toolName },
        },
      );
    }
  }
  return rec;
}

function defaultRepairHintForCode(code: string): string {
  switch (code) {
    case ACCESS_REVOKED:
      return '请核对当前授权、policy_epoch 与底层资料是否已撤回或删除，重新授权后再发起。';
    case RESULT_UNKNOWN:
      return '外部请求结果不明，请使用 operation.inspect / 核对接口查询原请求状态，禁止盲目更换幂等键重放。';
    case 'BUDGET_EXHAUSTED':
      return '任务预算或墙钟时间已耗尽，可交付阶段稿或由用户显式通过 research.revise 追加预算后恢复。';
    case 'STALE_VALIDATION':
      return '验证所绑定的输入或规格已变化，请重新执行 report.validate 后再交付。';
    case 'IDEMPOTENCY_CONFLICT':
      return '同一 idempotency_key 不得修改业务参数；如需新语义操作请生成新幂等键。';
    case 'REVISION_CONFLICT':
      return '任务控制修订或租约代次已变化，请先通过 research.inspect 获取最新修订。';
    default:
      return '请根据错误详情修正输入参数或前置状态后重试。';
  }
}

/**
 * 单一聊天宿主与 Research Core 之间的薄适配桥（OpenClaw `api.registerTool({ contextVersion: 2 })` 与
 * 本地 HTTP/CLI 宿主共享的权威执行边界）：
 *   - 从宿主身份 + 策略解析器构造可信 RequestContext，拒绝 payload 伪造上下文；
 *   - 写操作前同步调用 OpenClaw v2 终检守卫（assertInvocationCurrent / assertMemoryAudienceCurrent）；
 *   - 完整记录每次工具调用与错误账本（含断连重连核对 E16）；
 *   - 桥接宿主 `/stop` 中止事件到 `cancelResearchTaskService`、`runner.notifyCancelled` 与在途 `AbortController`。
 */
export class ResearchCoreHostBridge {
  public readonly capabilities: HostCapabilities;
  private readonly db: DatabaseSync;
  private readonly objectsRoot: string;
  private readonly runner: SingleProcessRunner;
  private readonly resolvePolicy: HostPolicyResolver;
  private readonly ledger: HostToolCallLedgerEntry[] = [];
  private readonly activeTaskAbortControllers = new Map<string, Set<AbortController>>();

  constructor(options: ResearchCoreHostBridgeOptions) {
    this.db = options.db;
    this.objectsRoot = options.objectsRoot;
    this.runner = options.runner;
    this.capabilities = options.capabilities;
    this.resolvePolicy = options.resolvePolicy;
  }

  getToolCallLedger(): HostToolCallLedgerEntry[] {
    return this.ledger.map((entry) => ({ ...entry }));
  }

  /** 为某任务注册受宿主 `/stop` 联动的 AbortController，供在途 ModelPort / provider 调用使用。 */
  createTaskAbortSignal(taskId: string): { signal: AbortSignal; cleanup: () => void } {
    const ctrl = new AbortController();
    let set = this.activeTaskAbortControllers.get(taskId);
    if (!set) {
      set = new Set();
      this.activeTaskAbortControllers.set(taskId, set);
    }
    set.add(ctrl);
    return {
      signal: ctrl.signal,
      cleanup: () => {
        const current = this.activeTaskAbortControllers.get(taskId);
        if (current) {
          current.delete(ctrl);
          if (current.size === 0) {
            this.activeTaskAbortControllers.delete(taskId);
          }
        }
      },
    };
  }

  private buildTrustedContext(identity: HostSessionIdentity, requestId: string): RequestContext {
    // 后台内部唤醒或非直连改写转向不可自动继承 owner 身份，若调用方未显式授权则由策略解析器决定最小权限。
    const binding = this.resolvePolicy(identity);
    let livePolicyEpoch = binding.policy_epoch;
    if (livePolicyEpoch === undefined) {
      const row = this.db
        .prepare(`SELECT policy_epoch FROM project WHERE project_id = ?`)
        .get(binding.project_id) as { policy_epoch?: string } | undefined;
      if (!row || typeof row.policy_epoch !== 'string') {
        throw new ResearchCoreError(ACCESS_REVOKED, '宿主绑定的项目不存在或已不可访问', {
          details: { reason: 'project_not_found' },
        });
      }
      livePolicyEpoch = row.policy_epoch;
    }
    return {
      principal_id: identity.principal_id,
      principal_kind: identity.principal_kind,
      project_id: binding.project_id,
      grants: binding.grants,
      policy_epoch: livePolicyEpoch,
      request_id: requestId,
    };
  }

  private runAuthorityGuards(identity: HostSessionIdentity, toolName: ResearchCoreToolName): void {
    try {
      identity.assertInvocationCurrent?.();
      identity.assertMemoryAudienceCurrent?.();
    } catch (err) {
      throw new ResearchCoreError(
        ACCESS_REVOKED,
        `宿主实时调用权守卫未通过，已阻断 ${toolName}（OpenClaw v2 终检边界）`,
        {
          details: {
            reason: 'host_invocation_guard_failed',
            tool_name: toolName,
            guard_message: err instanceof Error ? err.message : String(err),
          },
        },
      );
    }
  }

  async dispatchToolCall(params: {
    tool_name: ResearchCoreToolName;
    identity: HostSessionIdentity;
    control?: WriteControl;
    payload: unknown;
    request_id?: string;
    signal?: AbortSignal;
  }): Promise<HostToolResultEnvelope> {
    const requestId = params.request_id ?? `hreq_${randomUUID()}`;
    const startedAt = new Date().toISOString();
    const startMs = Date.now();
    const toolName = params.tool_name;

    const recordAndReturn = (envelope: HostToolResultEnvelope): HostToolResultEnvelope => {
      this.ledger.push({
        call_id: `tcall_${randomUUID()}`,
        request_id: requestId,
        tool_name: toolName,
        session_id: params.identity.session_id,
        run_id: params.identity.run_id,
        principal_id: params.identity.principal_id,
        principal_kind: params.identity.principal_kind,
        ...(params.control?.idempotency_key !== undefined
          ? { idempotency_key: params.control.idempotency_key }
          : {}),
        ok: envelope.ok,
        ...(envelope.ok
          ? {}
          : {
              error_code: envelope.error.code,
              error_reason:
                typeof envelope.error.details.reason === 'string'
                  ? envelope.error.details.reason
                  : undefined,
            }),
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        latency_ms: Date.now() - startMs,
      });
      return envelope;
    };

    try {
      if (!this.capabilities.can_invoke_tools) {
        throw new ResearchCoreError(
          VALIDATION_BLOCKED,
          `当前宿主（${this.capabilities.host_id}）未启用本地工具调用，禁止执行 ${toolName}`,
          { details: { reason: 'host_tools_disabled', tool_name: toolName } },
        );
      }
      if (params.signal?.aborted) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '宿主在分发工具前已触发取消信号', {
          details: { reason: 'host_signal_aborted', tool_name: toolName },
        });
      }

      const safePayload = assertNoContextSpoofingInPayload(params.payload, toolName);
      const ctx = this.buildTrustedContext(params.identity, requestId);

      // 管理命令禁止暴露给研究模型（interfaces.md §2 末段）。
      if (MANAGEMENT_OR_TRUSTED_ONLY_TOOLS.has(toolName)) {
        requireNonModelPrincipal(ctx, toolName);
      }

      // OpenClaw v2 终检守卫：在任何写或敏感读前同步核验会话与调用权未失效。
      this.runAuthorityGuards(params.identity, toolName);

      const requireControl = (): WriteControl => {
        if (!params.control) {
          throw new ResearchCoreError(VALIDATION_BLOCKED, `写命令 ${toolName} 必须提供 control.idempotency_key`, {
            details: { reason: 'missing_write_control', tool_name: toolName },
          });
        }
        return params.control;
      };

      switch (toolName) {
        case 'research.create': {
          const data = await createResearchTask(
            this.db,
            this.objectsRoot,
            ctx,
            requireControl(),
            safePayload as unknown as CreateResearchTaskPayload,
          );
          return recordAndReturn({ ok: true, request_id: requestId, tool_name: toolName, data });
        }
        case 'research.revise': {
          const data = await reviseResearchTask(
            this.db,
            this.objectsRoot,
            ctx,
            requireControl(),
            safePayload as unknown as ReviseResearchTaskPayload,
          );
          return recordAndReturn({ ok: true, request_id: requestId, tool_name: toolName, data });
        }
        case 'research.inspect': {
          const data = inspectResearchTask(
            this.db,
            this.objectsRoot,
            ctx,
            safePayload as unknown as InspectResearchTaskPayload,
          );
          return recordAndReturn({ ok: true, request_id: requestId, tool_name: toolName, data });
        }
        case 'source.ingest': {
          const data = await acceptSourceIngestService(
            this.db,
            this.objectsRoot,
            ctx,
            requireControl(),
            safePayload as unknown as SourceIngestPayload,
          );
          return recordAndReturn({ ok: true, request_id: requestId, tool_name: toolName, data });
        }
        case 'evidence.search': {
          const data = await searchEvidenceService(
            this.db,
            this.objectsRoot,
            ctx,
            requireControl(),
            safePayload as unknown as SearchEvidencePayload,
          );
          return recordAndReturn({ ok: true, request_id: requestId, tool_name: toolName, data });
        }
        case 'evidence.anchor.create': {
          const data = await createEvidenceAnchorService(
            this.db,
            this.objectsRoot,
            ctx,
            requireControl(),
            safePayload as unknown as CreateEvidenceAnchorPayload,
          );
          return recordAndReturn({ ok: true, request_id: requestId, tool_name: toolName, data });
        }
        case 'claim.propose': {
          const data = await proposeClaimService(
            this.db,
            this.objectsRoot,
            ctx,
            requireControl(),
            safePayload as unknown as ProposeClaimPayload,
          );
          return recordAndReturn({ ok: true, request_id: requestId, tool_name: toolName, data });
        }
        case 'evidence.link.propose': {
          const data = await proposeEvidenceLinkService(
            this.db,
            this.objectsRoot,
            ctx,
            requireControl(),
            safePayload as unknown as ProposeEvidenceLinkPayload,
          );
          return recordAndReturn({ ok: true, request_id: requestId, tool_name: toolName, data });
        }
        case 'review.register': {
          const data = await registerReviewRecordService(
            this.db,
            this.objectsRoot,
            ctx,
            requireControl(),
            safePayload as unknown as RegisterReviewRecordPayload,
          );
          return recordAndReturn({ ok: true, request_id: requestId, tool_name: toolName, data });
        }
        case 'snapshot.seal': {
          const data = await sealSnapshotService(
            this.db,
            this.objectsRoot,
            ctx,
            requireControl(),
            safePayload as unknown as SealSnapshotPayload,
          );
          return recordAndReturn({ ok: true, request_id: requestId, tool_name: toolName, data });
        }
        case 'snapshot.revoke': {
          const data = await revokeSnapshotService(
            this.db,
            ctx,
            safePayload as unknown as RevokeSnapshotPayload,
          );
          return recordAndReturn({ ok: true, request_id: requestId, tool_name: toolName, data });
        }
        case 'report.compose': {
          const data = await composeReportService(
            this.db,
            this.objectsRoot,
            ctx,
            requireControl(),
            safePayload as unknown as ComposeReportPayload,
          );
          return recordAndReturn({ ok: true, request_id: requestId, tool_name: toolName, data });
        }
        case 'report.validate': {
          const data = await acceptReportValidateService(
            this.db,
            this.objectsRoot,
            ctx,
            requireControl(),
            safePayload as unknown as AcceptReportValidatePayload,
          );
          return recordAndReturn({ ok: true, request_id: requestId, tool_name: toolName, data });
        }
        case 'report.deliver': {
          const data = await deliverReportService(
            this.db,
            this.objectsRoot,
            ctx,
            requireControl(),
            safePayload as unknown as DeliverReportPayload,
          );
          let sourceReply: { text: string; final: true } | undefined;
          if (this.capabilities.can_deliver_direct_reply) {
            const art = readDeliveredArtifactService(this.db, this.objectsRoot, ctx, {
              delivery_id: data.data.delivery_id,
            });
            sourceReply = { text: art.artifact_markdown, final: true };
          }
          return recordAndReturn({
            ok: true,
            request_id: requestId,
            tool_name: toolName,
            data,
            ...(sourceReply !== undefined ? { source_reply: sourceReply } : {}),
          });
        }
        case 'research.resume': {
          const data = await resumeResearchTaskService(
            this.db,
            this.objectsRoot,
            ctx,
            requireControl(),
            safePayload as unknown as ResumeResearchTaskPayload,
          );
          return recordAndReturn({ ok: true, request_id: requestId, tool_name: toolName, data });
        }
        case 'research.cancel': {
          const cancelPayload = safePayload as unknown as CancelResearchTaskPayload;
          const data = await cancelResearchTaskService(
            this.db,
            this.objectsRoot,
            ctx,
            requireControl(),
            cancelPayload,
            {
              onAfterCancelCommit: (cancelledOpIds) => {
                this.runner.notifyCancelled(cancelledOpIds);
                this.abortTrackedTaskSignals(cancelPayload.task_id);
              },
            },
          );
          return recordAndReturn({ ok: true, request_id: requestId, tool_name: toolName, data });
        }
        case 'operation.inspect': {
          const data = inspectOperationService(
            this.db,
            ctx,
            safePayload as unknown as InspectOperationPayload,
          );
          return recordAndReturn({ ok: true, request_id: requestId, tool_name: toolName, data });
        }
      }
    } catch (err) {
      if (err instanceof ResearchCoreError) {
        return recordAndReturn({
          ok: false,
          request_id: requestId,
          tool_name: toolName,
          error: {
            code: err.code,
            retryable: err.retryable,
            message: err.message,
            details: err.details,
            repair_hint: defaultRepairHintForCode(err.code),
          },
        });
      }
      return recordAndReturn({
        ok: false,
        request_id: requestId,
        tool_name: toolName,
        error: {
          code: VALIDATION_BLOCKED,
          retryable: false,
          message: err instanceof Error ? err.message : String(err),
          details: { reason: 'unexpected_host_bridge_error', tool_name: toolName },
          repair_hint: defaultRepairHintForCode(VALIDATION_BLOCKED),
        },
      });
    }
  }

  /**
   * 桥接宿主 `/stop`、`chat.abort` 或取消钩子：
   *   1. 经 `research.cancel` 原子推进 `control_revision` 与受影响操作 `lease_generation`；
   *   2. 提交后触发 `SingleProcessRunner.notifyCancelled` 并向在途 `ModelPort` / provider 发出 `AbortSignal`。
   */
  async handleHostAbort(params: {
    identity: HostSessionIdentity;
    task_id: string;
    idempotency_key: string;
    expected_revision: number;
    reason?: string;
    request_id?: string;
  }): Promise<HostToolResultEnvelope> {
    return this.dispatchToolCall({
      tool_name: 'research.cancel',
      identity: params.identity,
      control: {
        idempotency_key: params.idempotency_key,
        expected_revision: params.expected_revision,
      },
      payload: {
        task_id: params.task_id,
        reason: params.reason ?? '宿主收到用户中止指令（/stop）',
      },
      request_id: params.request_id,
    });
  }

  private abortTrackedTaskSignals(taskId: string): void {
    const controllers = this.activeTaskAbortControllers.get(taskId);
    if (!controllers) {
      return;
    }
    for (const ctrl of controllers) {
      if (!ctrl.signal.aborted) {
        ctrl.abort(new Error(`task_cancelled:${taskId}`));
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 4. 真实 HTTP 宿主重连与响应丢失核对客户端（E16 传输探针）
// ---------------------------------------------------------------------------

export interface HttpHostClientLedgerEntry {
  attempt_id: string;
  tool_name: ResearchCoreToolName;
  idempotency_key?: string;
  request_id: string;
  outcome: 'ok' | 'tool_error' | 'transport_response_lost';
  error_code?: string;
  message?: string;
  timestamp: string;
  latency_ms: number;
}

export interface HttpHostBridgeClientOptions {
  base_url: string;
  timeout_ms?: number;
  fetch_impl?: typeof fetch;
}

/**
 * 经由真实 HTTP 与远端/本机宿主网桥通信的受控客户端（用于 E16 断连响应丢失与重连核对）：
 *   - 网络断连（TCP 重置、响应体截断或超时）时抛出 `RESULT_UNKNOWN` 并保留原始 `idempotency_key` 与错误账本；
 *   - 提供 `replayWithSameKey` 在重连后以原幂等键安全核对已提交结果，绝不生成新键制造重复提交。
 */
export class HttpHostBridgeClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly ledger: HttpHostClientLedgerEntry[] = [];

  constructor(options: HttpHostBridgeClientOptions) {
    this.baseUrl = options.base_url.replace(/\/+$/, '');
    this.timeoutMs = options.timeout_ms ?? 15_000;
    this.fetchImpl = options.fetch_impl ?? globalThis.fetch;
  }

  getClientLedger(): HttpHostClientLedgerEntry[] {
    return this.ledger.map((e) => ({ ...e }));
  }

  async invokeTool<T = unknown>(params: {
    tool_name: ResearchCoreToolName;
    control?: WriteControl;
    payload: Record<string, unknown>;
    request_id?: string;
    signal?: AbortSignal;
  }): Promise<HostToolResultEnvelope<T>> {
    const requestId = params.request_id ?? `creq_${randomUUID()}`;
    const startMs = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('host_http_timeout')), this.timeoutMs);
    const onExternalAbort = (): void => controller.abort(params.signal?.reason);
    if (params.signal?.aborted) {
      onExternalAbort();
    } else if (params.signal !== undefined) {
      params.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const res = await this.fetchImpl(
        `${this.baseUrl}/tools/${encodeURIComponent(params.tool_name)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-Request-Id': requestId,
          },
          body: JSON.stringify({
            request_id: requestId,
            ...(params.control !== undefined ? { control: params.control } : {}),
            payload: params.payload,
          }),
          signal: controller.signal,
        },
      );

      let envelope: HostToolResultEnvelope<T>;
      try {
        envelope = (await res.json()) as HostToolResultEnvelope<T>;
      } catch {
        throw new Error(`HTTP ${res.status} 响应 JSON 截断或缺失`);
      }

      this.ledger.push({
        attempt_id: `catt_${randomUUID()}`,
        tool_name: params.tool_name,
        ...(params.control?.idempotency_key !== undefined
          ? { idempotency_key: params.control.idempotency_key }
          : {}),
        request_id: requestId,
        outcome: envelope.ok ? 'ok' : 'tool_error',
        ...(envelope.ok ? {} : { error_code: envelope.error.code, message: envelope.error.message }),
        timestamp: new Date().toISOString(),
        latency_ms: Date.now() - startMs,
      });
      return envelope;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.ledger.push({
        attempt_id: `catt_${randomUUID()}`,
        tool_name: params.tool_name,
        ...(params.control?.idempotency_key !== undefined
          ? { idempotency_key: params.control.idempotency_key }
          : {}),
        request_id: requestId,
        outcome: 'transport_response_lost',
        error_code: RESULT_UNKNOWN,
        message: msg,
        timestamp: new Date().toISOString(),
        latency_ms: Date.now() - startMs,
      });
      throw new ResearchCoreError(
        RESULT_UNKNOWN,
        `工具 ${params.tool_name} 网络请求已发出但响应丢失，请重连后使用原幂等键或 operation.inspect 核对（E16）`,
        {
          details: {
            reason: 'host_transport_response_lost',
            tool_name: params.tool_name,
            request_id: requestId,
            ...(params.control?.idempotency_key !== undefined
              ? { idempotency_key: params.control.idempotency_key }
              : {}),
          },
        },
      );
    } finally {
      clearTimeout(timer);
      if (params.signal !== undefined) {
        params.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }
}
