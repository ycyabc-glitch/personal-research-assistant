// OpenClaw 薄插件运行态封装（OpenClawResearchRuntime）：
//   - 懒初始化 SQLite + v1→v2 迁移 + SingleProcessRunner 独占锁 + ResearchCoreHostBridge + 可选 ModelPort；
//   - 在 discovery 阶段不碰磁盘或锁；
//   - 严格按 openclaw.plugin.json configSchema 校验配置（拒绝未知键与明文密钥字段）；
//   - 追踪会话活跃任务以响应该宿主的 `command:stop`（/stop）中止事件；
//   - 响应 `gateway:shutdown` / `gateway:pre-restart` 优雅释放 runner.lock 与关闭 SQLite；
//   - 将管理命令 `snapshot.revoke` 严格隔离于非模型操作员方法（不暴露给智能体工具目录）。

import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import {
  OpenAiCompatibleModelAdapter,
  ResearchCoreError,
  ResearchCoreHostBridge,
  SingleProcessRunner,
  VALIDATION_BLOCKED,
  createProject,
  ensureProject,
  initializeSchema,
  migrateToLatest,
  openDatabase,
  type CreateResearchTaskData,
  type HostCapabilities,
  type HostSessionIdentity,
  type HostToolResultEnvelope,
  type InspectResearchTaskData,
  type ModelPort,
  type SyncCommandResult,
} from '../../../research-core/src/index.ts';
import {
  buildHostIdentityFromOpenClawContext,
  createOpenClawPolicyResolver,
  formatEnvelopeForOpenClaw,
} from './identity.ts';
import { splitOpenClawToolArgs, type PraOpenClawToolSpec } from './tool-catalog.ts';
import type {
  OpenClawHookEvent,
  OpenClawLogger,
  OpenClawPluginConfig,
  OpenClawToolContextV2,
  OpenClawToolExecuteResult,
} from './types.ts';

const ALLOWED_CONFIG_KEYS = new Set([
  'dataDir',
  'projectId',
  'ownerIds',
  'allowModelWriteTools',
  'allowDirectSourceReply',
  'modelProviderId',
  'modelId',
  'modelBaseUrl',
  'modelApiKeyEnvVar',
  'modelTimeoutMs',
]);

const TERMINAL_TASK_STATUSES = new Set(['Done', 'Cancelled', 'Failed']);

/**
 * 严格按 `openclaw.plugin.json#configSchema`（`additionalProperties: false`）校验插件配置，
 * 拦截未知字段（例如误把明文 `apiKey` 写入配置）。
 */
export function validateOpenClawPluginConfig(raw: unknown): OpenClawPluginConfig {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'OpenClaw 插件配置必须是普通 JSON 对象', {
      details: { reason: 'invalid_plugin_config' },
    });
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        `OpenClaw 插件配置包含未声明字段 '${key}'（禁止在配置中直接写入明文密钥或未定义键）`,
        { details: { reason: 'unknown_plugin_config_key', key } },
      );
    }
  }

  const out: OpenClawPluginConfig = {};
  const checkOptionalNonEmptyString = (key: keyof OpenClawPluginConfig): string | undefined => {
    const val = obj[key];
    if (val === undefined) {
      return undefined;
    }
    if (typeof val !== 'string' || val.trim().length === 0) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `插件配置字段 ${key} 必须是非空字符串`, {
        details: { reason: 'invalid_plugin_config_field', field: key },
      });
    }
    return val.trim();
  };

  const dataDir = checkOptionalNonEmptyString('dataDir');
  if (dataDir !== undefined) out.dataDir = dataDir;
  const projectId = checkOptionalNonEmptyString('projectId');
  if (projectId !== undefined) out.projectId = projectId;
  const modelProviderId = checkOptionalNonEmptyString('modelProviderId');
  if (modelProviderId !== undefined) out.modelProviderId = modelProviderId;
  const modelId = checkOptionalNonEmptyString('modelId');
  if (modelId !== undefined) out.modelId = modelId;
  const modelBaseUrl = checkOptionalNonEmptyString('modelBaseUrl');
  if (modelBaseUrl !== undefined) out.modelBaseUrl = modelBaseUrl;
  const modelApiKeyEnvVar = checkOptionalNonEmptyString('modelApiKeyEnvVar');
  if (modelApiKeyEnvVar !== undefined) out.modelApiKeyEnvVar = modelApiKeyEnvVar;

  if (obj.ownerIds !== undefined) {
    if (!Array.isArray(obj.ownerIds) || obj.ownerIds.some((x) => typeof x !== 'string' || !x.trim())) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '插件配置字段 ownerIds 必须是非空字符串数组', {
        details: { reason: 'invalid_plugin_config_field', field: 'ownerIds' },
      });
    }
    out.ownerIds = (obj.ownerIds as string[]).map((x) => x.trim());
  }

  if (obj.allowModelWriteTools !== undefined) {
    if (typeof obj.allowModelWriteTools !== 'boolean') {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '插件配置字段 allowModelWriteTools 必须是布尔值', {
        details: { reason: 'invalid_plugin_config_field', field: 'allowModelWriteTools' },
      });
    }
    out.allowModelWriteTools = obj.allowModelWriteTools;
  }

  if (obj.allowDirectSourceReply !== undefined) {
    if (typeof obj.allowDirectSourceReply !== 'boolean') {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '插件配置字段 allowDirectSourceReply 必须是布尔值', {
        details: { reason: 'invalid_plugin_config_field', field: 'allowDirectSourceReply' },
      });
    }
    out.allowDirectSourceReply = obj.allowDirectSourceReply;
  }

  if (obj.modelTimeoutMs !== undefined) {
    if (
      typeof obj.modelTimeoutMs !== 'number' ||
      !Number.isInteger(obj.modelTimeoutMs) ||
      obj.modelTimeoutMs < 1000 ||
      obj.modelTimeoutMs > 300_000
    ) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        '插件配置字段 modelTimeoutMs 必须是 1000..300000 之间的整数',
        { details: { reason: 'invalid_plugin_config_field', field: 'modelTimeoutMs' } },
      );
    }
    out.modelTimeoutMs = obj.modelTimeoutMs;
  }

  return out;
}

export interface OpenClawResearchRuntimeOptions {
  config?: OpenClawPluginConfig;
  logger?: OpenClawLogger;
  hostVersion?: string;
  runnerId?: string;
  /** 允许测试环境注入自定义 ModelPort（默认依据 modelBaseUrl/modelId 构造 OpenAiCompatibleModelAdapter）。 */
  modelPortOverride?: ModelPort;
}

export interface CommandStopOutcome {
  handled: boolean;
  cancelled_task_ids: string[];
  skipped_task_ids: string[];
  errors: Array<{ task_id: string; message: string }>;
}

interface ActiveHandles {
  dataDir: string;
  dbPath: string;
  objectsRoot: string;
  lockFilePath: string;
  projectId: string;
  db: DatabaseSync;
  runner: SingleProcessRunner;
  bridge: ResearchCoreHostBridge;
  modelPort: ModelPort | null;
}

export class OpenClawResearchRuntime {
  public readonly config: OpenClawPluginConfig;
  private readonly logger?: OpenClawLogger;
  private readonly hostVersion: string;
  private readonly runnerId: string;
  private readonly modelPortOverride?: ModelPort;
  private handles: ActiveHandles | null = null;
  private initPromise: Promise<ActiveHandles> | null = null;
  private readonly sessionTasks = new Map<string, Set<string>>();

  constructor(options: OpenClawResearchRuntimeOptions = {}) {
    this.config = validateOpenClawPluginConfig(options.config);
    this.logger = options.logger;
    this.hostVersion = options.hostVersion ?? 'openclaw-plugin-shell-0.1.0';
    this.runnerId = options.runnerId ?? `openclaw_runner_${process.pid}`;
    this.modelPortOverride = options.modelPortOverride;
  }

  isInitialized(): boolean {
    return this.handles !== null;
  }

  getTrackedTasksForSession(sessionKey: string): string[] {
    const set = this.sessionTasks.get(sessionKey);
    return set ? [...set] : [];
  }

  private trackSessionTask(sessionId: string, taskId: string): void {
    let set = this.sessionTasks.get(sessionId);
    if (!set) {
      set = new Set<string>();
      this.sessionTasks.set(sessionId, set);
    }
    set.add(taskId);
  }

  async ensureInitialized(): Promise<ActiveHandles> {
    if (this.handles !== null) {
      return this.handles;
    }
    if (this.initPromise !== null) {
      return this.initPromise;
    }
    this.initPromise = this.initializeInternal();
    try {
      const created = await this.initPromise;
      this.handles = created;
      return created;
    } finally {
      this.initPromise = null;
    }
  }

  private async initializeInternal(): Promise<ActiveHandles> {
    const dataDir = resolve(
      this.config.dataDir ?? join(process.cwd(), 'data', 'openclaw-research-core'),
    );
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, 'research.db');
    const objectsRoot = join(dataDir, 'objects');
    const lockFilePath = join(dataDir, 'runner.lock');
    const backupPath = join(dataDir, 'pre-v2-backup.db');

    const db = openDatabase(dbPath);
    const runner = new SingleProcessRunner({ lockFilePath, runnerId: this.runnerId });
    try {
      await initializeSchema(db);
      await migrateToLatest(db, { backupPath });
      runner.acquireOwnership();

      let projectId: string;
      if (this.config.projectId !== undefined) {
        projectId = ensureProject(db, this.config.projectId).project_id;
      } else {
        const existing = db
          .prepare(`SELECT project_id FROM project ORDER BY created_at ASC LIMIT 1`)
          .get() as { project_id?: string } | undefined;
        projectId =
          typeof existing?.project_id === 'string'
            ? existing.project_id
            : createProject(db).project_id;
      }

      const capabilities: HostCapabilities = {
        host_id: 'openclaw',
        host_version: this.hostVersion,
        can_read_repository: false,
        can_write_files: false,
        can_invoke_tools: true,
        can_stream_abort_signal: true,
        can_deliver_direct_reply: this.config.allowDirectSourceReply !== false,
        supports_local_runtime: true,
      };

      const bridge = new ResearchCoreHostBridge({
        db,
        objectsRoot,
        runner,
        capabilities,
        resolvePolicy: createOpenClawPolicyResolver(projectId, this.config),
      });

      let modelPort: ModelPort | null = this.modelPortOverride ?? null;
      if (
        modelPort === null &&
        this.config.modelBaseUrl !== undefined &&
        this.config.modelId !== undefined
      ) {
        const envKeyName = this.config.modelApiKeyEnvVar;
        modelPort = new OpenAiCompatibleModelAdapter({
          provider_id: this.config.modelProviderId ?? 'openclaw-openai-compatible',
          model_id: this.config.modelId,
          base_url: this.config.modelBaseUrl,
          timeout_ms: this.config.modelTimeoutMs ?? 30_000,
          ...(envKeyName !== undefined
            ? { get_api_key: () => process.env[envKeyName] }
            : {}),
        });
      }

      return {
        dataDir,
        dbPath,
        objectsRoot,
        lockFilePath,
        projectId,
        db,
        runner,
        bridge,
        modelPort,
      };
    } catch (err) {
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
      throw err;
    }
  }

  async executeAgentTool(
    spec: PraOpenClawToolSpec,
    toolCtx: OpenClawToolContextV2,
    rawArgs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<OpenClawToolExecuteResult> {
    const active = await this.ensureInitialized();
    const identity = buildHostIdentityFromOpenClawContext(toolCtx, this.config);

    let split: ReturnType<typeof splitOpenClawToolArgs>;
    try {
      split = splitOpenClawToolArgs(rawArgs, spec);
    } catch (err) {
      const code = err instanceof ResearchCoreError ? err.code : VALIDATION_BLOCKED;
      const details = err instanceof ResearchCoreError ? err.details : { reason: 'invalid_tool_arguments' };
      const message = err instanceof Error ? err.message : String(err);
      const errEnvelope: HostToolResultEnvelope = {
        ok: false,
        request_id: `oc_badargs_${Date.now()}`,
        tool_name: spec.coreToolName,
        error: {
          code,
          retryable: false,
          message,
          details,
          repair_hint: '请按工具参数 Schema 提供 control（写命令必需）与 payload 对象。',
        },
      };
      return formatEnvelopeForOpenClaw(errEnvelope, {
        allowDirectSourceReply: this.config.allowDirectSourceReply,
      });
    }

    const payloadTaskId =
      typeof split.payload.task_id === 'string' && split.payload.task_id.trim().length > 0
        ? split.payload.task_id.trim()
        : undefined;
    if (payloadTaskId !== undefined) {
      this.trackSessionTask(identity.session_id, payloadTaskId);
    }

    const envelope = await active.bridge.dispatchToolCall({
      tool_name: spec.coreToolName,
      identity,
      control: split.control,
      payload: split.payload,
      signal,
    });

    if (envelope.ok && spec.coreToolName === 'research.create') {
      const created = envelope.data as SyncCommandResult<CreateResearchTaskData>;
      if (typeof created?.data?.task_id === 'string') {
        this.trackSessionTask(identity.session_id, created.data.task_id);
      }
    }

    return formatEnvelopeForOpenClaw(envelope, {
      allowDirectSourceReply: this.config.allowDirectSourceReply,
    });
  }

  /**
   * 响应 OpenClaw `command:stop`（/stop）内部 Hook：
   *   - 未初始化或事件类型不匹配时立即返回，不唤醒 SQLite；
   *   - 对当前会话追踪的全部非终态任务经 `bridge.handleHostAbort` 原子取消并中止在途信号；
   *   - 按 OpenClaw Hook 最佳实践内部捕获异常，不阻断其他 Hook。
   */
  async handleCommandStop(event: OpenClawHookEvent): Promise<CommandStopOutcome> {
    if (event.type !== 'command' || event.action !== 'stop') {
      return { handled: false, cancelled_task_ids: [], skipped_task_ids: [], errors: [] };
    }
    if (this.handles === null) {
      return { handled: true, cancelled_task_ids: [], skipped_task_ids: [], errors: [] };
    }

    const active = this.handles;
    const targetTaskIds = new Set<string>();
    if (typeof event.sessionKey === 'string' && event.sessionKey.trim().length > 0) {
      for (const tid of this.sessionTasks.get(event.sessionKey.trim()) ?? []) {
        targetTaskIds.add(tid);
      }
    } else {
      for (const set of this.sessionTasks.values()) {
        for (const tid of set) {
          targetTaskIds.add(tid);
        }
      }
    }

    const serviceIdentity: HostSessionIdentity = {
      session_id: event.sessionKey?.trim() || 'openclaw_command_stop',
      run_id: `hook_stop_${Date.now()}`,
      principal_id: 'openclaw_gateway_stop_hook',
      principal_kind: 'service',
      sender_is_owner: false,
      input_provenance: 'direct_user',
    };

    const cancelledTaskIds: string[] = [];
    const skippedTaskIds: string[] = [];
    const errors: Array<{ task_id: string; message: string }> = [];

    for (const taskId of targetTaskIds) {
      try {
        const inspectEnv = await active.bridge.dispatchToolCall({
          tool_name: 'research.inspect',
          identity: serviceIdentity,
          payload: { task_id: taskId },
        });
        if (!inspectEnv.ok) {
          errors.push({ task_id: taskId, message: inspectEnv.error.message });
          continue;
        }
        const taskData = inspectEnv.data as InspectResearchTaskData;
        if (TERMINAL_TASK_STATUSES.has(taskData.status)) {
          skippedTaskIds.push(taskId);
          continue;
        }
        const abortEnv = await active.bridge.handleHostAbort({
          identity: serviceIdentity,
          task_id: taskId,
          idempotency_key: `openclaw-stop-${taskId}-rev-${taskData.control_revision}`,
          expected_revision: taskData.control_revision,
          reason: 'OpenClaw command:stop (/stop) 触发取消',
        });
        if (abortEnv.ok) {
          cancelledTaskIds.push(taskId);
        } else {
          errors.push({ task_id: taskId, message: abortEnv.error.message });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push({ task_id: taskId, message: msg });
        this.logger?.warn?.('OpenClaw command:stop 取消任务异常', { task_id: taskId, message: msg });
      }
    }

    return {
      handled: true,
      cancelled_task_ids: cancelledTaskIds,
      skipped_task_ids: skippedTaskIds,
      errors,
    };
  }

  /**
   * 仅面向可信人类/服务操作员的快照撤销入口（不暴露给 OpenClaw 智能体工具目录）。
   */
  async revokeSnapshotAsOperator(params: {
    operator_id: string;
    principal_kind: 'human' | 'service';
    snapshot_id: string;
    reason: string;
  }): Promise<HostToolResultEnvelope> {
    const active = await this.ensureInitialized();
    const operatorIdentity: HostSessionIdentity = {
      session_id: 'openclaw_operator_admin',
      run_id: `op_revoke_${Date.now()}`,
      principal_id: params.operator_id,
      principal_kind: params.principal_kind,
      sender_is_owner: params.principal_kind === 'human',
      input_provenance: 'direct_user',
    };
    const adminBridge = new ResearchCoreHostBridge({
      db: active.db,
      objectsRoot: active.objectsRoot,
      runner: active.runner,
      capabilities: active.bridge.capabilities,
      resolvePolicy: () => ({
        project_id: active.projectId,
        grants: [
          {
            scope_type: 'project',
            scope_id: active.projectId,
            actions: ['read', 'write', 'ingest', 'deliver', 'admin'],
          },
        ],
      }),
    });
    return adminBridge.dispatchToolCall({
      tool_name: 'snapshot.revoke',
      identity: operatorIdentity,
      payload: {
        snapshot_id: params.snapshot_id,
        reason: params.reason,
      },
    });
  }

  async handleGatewayShutdown(_event: OpenClawHookEvent): Promise<void> {
    this.dispose();
  }

  dispose(): void {
    if (this.handles === null) {
      return;
    }
    const active = this.handles;
    this.handles = null;
    try {
      active.runner.releaseOwnership();
    } catch {
      // ignore cleanup
    }
    try {
      active.db.close();
    } catch {
      // ignore cleanup
    }
  }
}
