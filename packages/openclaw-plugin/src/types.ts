// OpenClaw Plugin SDK v2 最小类型镜像（零外部依赖）。
// 对齐 docs/integration/host-adapter.md 与 OpenClaw v2026.12.23 官方文档：
//   - 插件注册入口 register(api) 与 registrationMode ('full' | 'discovery')；
//   - api.registerTool({ contextVersion: 2, create(ctx) }, { optional })；
//   - 顶层 details 保留键清单（严禁冲突）；
//   - 内部命令/生命周期 Hook（command:stop、gateway:shutdown、gateway:pre-restart）。

export type OpenClawRegistrationMode = 'full' | 'discovery' | 'setup';

export type OpenClawInputProvenance =
  | 'direct_user'
  | 'external_user'
  | 'internal_system'
  | 'steered';

/**
 * OpenClaw 保留的顶层 details 判定键（docs/integration/host-adapter.md §1.2）。
 * 插件返回的工具 details 对象顶层严禁使用以下任一键，避免领域状态被宿主误判为调用成败。
 */
export const OPENCLAW_RESERVED_DETAIL_KEYS = [
  'status',
  'ok',
  'success',
  'error',
  'timedOut',
  'exitCode',
] as const;

export interface OpenClawToolContextV2 {
  sessionKey?: string;
  sessionId?: string;
  runId?: string;
  agentId?: string;
  requesterProfile?: { id?: string; name?: string };
  requesterSenderId?: string;
  senderIsOwner?: boolean;
  inputProvenance?: OpenClawInputProvenance;
  sandboxed?: boolean;
  /** OpenClaw v2 终检守卫：在任何写/对外动作前同步核验当前调用权与插件生命周期仍有效。 */
  assertInvocationCurrent?: () => void;
  /** OpenClaw v2 会话谱系守卫：核验捕获会话与受众未发生变更。 */
  assertMemoryAudienceCurrent?: () => void;
}

export interface OpenClawToolContentPart {
  type: 'text';
  text: string;
}

export interface OpenClawToolExecuteResult {
  content: OpenClawToolContentPart[];
  details: Record<string, unknown>;
}

export interface OpenClawToolDefinition {
  name: string;
  label?: string;
  description: string;
  parameters: Record<string, unknown>;
  executionMode?: 'sequential' | 'parallel';
  catalogMode?: 'default' | 'direct-only';
  canDeliverSourceReply?: boolean;
  resultContentSource?: 'network' | 'local';
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<OpenClawToolExecuteResult>;
}

export interface OpenClawToolFactoryV2 {
  contextVersion: 2;
  create: (context: OpenClawToolContextV2) => OpenClawToolDefinition;
}

export interface OpenClawRegisterToolOptions {
  optional?: boolean;
}

export interface OpenClawHookEvent {
  type: string;
  action: string;
  sessionKey?: string;
  timestamp?: string;
  messages?: string[];
  context?: Record<string, unknown>;
}

export type OpenClawHookHandler = (event: OpenClawHookEvent) => void | Promise<void>;

export interface OpenClawLogger {
  info?: (msg: string, meta?: Record<string, unknown>) => void;
  warn?: (msg: string, meta?: Record<string, unknown>) => void;
  error?: (msg: string, meta?: Record<string, unknown>) => void;
}

export interface OpenClawPluginConfig {
  dataDir?: string;
  projectId?: string;
  ownerIds?: string[];
  allowModelWriteTools?: boolean;
  allowDirectSourceReply?: boolean;
  modelProviderId?: string;
  modelId?: string;
  modelBaseUrl?: string;
  modelApiKeyEnvVar?: string;
  modelTimeoutMs?: number;
}

export interface OpenClawPluginApi {
  readonly id?: string;
  readonly registrationMode?: OpenClawRegistrationMode;
  readonly pluginConfig?: OpenClawPluginConfig;
  readonly logger?: OpenClawLogger;
  registerTool: (
    toolOrFactory: OpenClawToolDefinition | OpenClawToolFactoryV2,
    options?: OpenClawRegisterToolOptions,
  ) => void;
  registerHook?: (eventKey: string, handler: OpenClawHookHandler) => void;
  on?: (eventKey: string, handler: OpenClawHookHandler) => void;
}

export interface OpenClawPluginEntry {
  id: string;
  name: string;
  description: string;
  version: string;
  register: (api: OpenClawPluginApi) => void;
}
