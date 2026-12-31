// OpenClaw 原生插件薄入口（@personal-research-assistant/openclaw-plugin）。
// 对齐 OpenClaw v2026.12.23 官方插件规范：
//   - 导出默认 OpenClawPluginEntry（{ id, name, description, version, register(api) }）；
//   - 在 `api.registrationMode === 'discovery'` 仅静态注册 15 个 v2 工具工厂与 Hook 元数据，不碰磁盘或锁；
//   - 在 `api.registrationMode === 'full'` 懒激活 `OpenClawResearchRuntime`，将全部 15 个冻结研究工具
//     经 `contextVersion: 2` 工厂与 `AsyncLocalStorage.snapshot()` 守卫桥接至 `ResearchCoreHostBridge`；
//   - 注册 `command:stop`、`gateway:shutdown` 与 `gateway:pre-restart` 内部 Hook；
//   - 严禁将管理命令 `snapshot.revoke` 注册到智能体工具目录。

import { OpenClawResearchRuntime, type OpenClawResearchRuntimeOptions } from './runtime.ts';
import { PRA_TOOL_SPECS } from './tool-catalog.ts';
import type {
  OpenClawHookEvent,
  OpenClawHookHandler,
  OpenClawPluginApi,
  OpenClawPluginEntry,
  OpenClawToolContextV2,
  OpenClawToolFactoryV2,
} from './types.ts';

export const OPENCLAW_PLUGIN_ID = 'personal-research-assistant';
export const OPENCLAW_PLUGIN_NAME = 'Personal Research Assistant';
export const OPENCLAW_PLUGIN_DESCRIPTION =
  'Evidence-traceable personal research workflow tools backed by Research Core (SQLite, V0-V4 validation, and controlled delivery).';
export const OPENCLAW_PLUGIN_VERSION = '0.1.0';

export interface RegisteredPluginHandle {
  runtime: OpenClawResearchRuntime;
  registeredToolNames: string[];
  registeredHooks: string[];
}

function attachHook(api: OpenClawPluginApi, eventKey: string, handler: OpenClawHookHandler): boolean {
  if (typeof api.registerHook === 'function') {
    api.registerHook(eventKey, handler);
    return true;
  }
  if (typeof api.on === 'function') {
    api.on(eventKey, handler);
    return true;
  }
  return false;
}

/**
 * 将 Research Core 15 个研究工具与中止/关机 Hook 注册到 OpenClaw Plugin API。
 * 注意：无论处于 `discovery` 还是 `full` 模式，均在首次工具执行时才懒打开 SQLite 与独占锁。
 */
export function registerResearchAssistantPlugin(
  api: OpenClawPluginApi,
  options: OpenClawResearchRuntimeOptions = {},
): RegisteredPluginHandle {
  const runtime = new OpenClawResearchRuntime({
    config: options.config ?? api.pluginConfig,
    logger: options.logger ?? api.logger,
    hostVersion: options.hostVersion,
    runnerId: options.runnerId,
    modelPortOverride: options.modelPortOverride,
  });

  const registeredToolNames: string[] = [];
  for (const spec of PRA_TOOL_SPECS) {
    const factory: OpenClawToolFactoryV2 = {
      contextVersion: 2,
      create(toolCtx: OpenClawToolContextV2) {
        return {
          name: spec.openclawName,
          label: spec.label,
          description: spec.description,
          parameters: spec.parameters,
          executionMode: spec.executionMode,
          ...(spec.catalogMode !== undefined ? { catalogMode: spec.catalogMode } : {}),
          ...(spec.canDeliverSourceReply !== undefined
            ? { canDeliverSourceReply: spec.canDeliverSourceReply }
            : {}),
          ...(spec.resultContentSource !== undefined
            ? { resultContentSource: spec.resultContentSource }
            : {}),
          async execute(_toolCallId, params, signal) {
            return runtime.executeAgentTool(spec, toolCtx, params, signal);
          },
        };
      },
    };
    api.registerTool(factory, { optional: spec.optional });
    registeredToolNames.push(spec.openclawName);
  }

  const registeredHooks: string[] = [];
  const hookSpecs: Array<[string, OpenClawHookHandler]> = [
    [
      'command:stop',
      async (event: OpenClawHookEvent) => {
        await runtime.handleCommandStop(event);
      },
    ],
    [
      'gateway:shutdown',
      async (event: OpenClawHookEvent) => {
        await runtime.handleGatewayShutdown(event);
      },
    ],
    [
      'gateway:pre-restart',
      async (event: OpenClawHookEvent) => {
        await runtime.handleGatewayShutdown(event);
      },
    ],
  ];

  for (const [eventKey, handler] of hookSpecs) {
    if (attachHook(api, eventKey, handler)) {
      registeredHooks.push(eventKey);
    }
  }

  return {
    runtime,
    registeredToolNames,
    registeredHooks,
  };
}

export function createOpenClawPluginEntry(
  options: OpenClawResearchRuntimeOptions = {},
): OpenClawPluginEntry {
  return {
    id: OPENCLAW_PLUGIN_ID,
    name: OPENCLAW_PLUGIN_NAME,
    description: OPENCLAW_PLUGIN_DESCRIPTION,
    version: OPENCLAW_PLUGIN_VERSION,
    register(api: OpenClawPluginApi) {
      registerResearchAssistantPlugin(api, options);
    },
  };
}

const defaultPluginEntry: OpenClawPluginEntry = createOpenClawPluginEntry();
export default defaultPluginEntry;

export * from './types.ts';
export * from './tool-catalog.ts';
export * from './identity.ts';
export * from './runtime.ts';
