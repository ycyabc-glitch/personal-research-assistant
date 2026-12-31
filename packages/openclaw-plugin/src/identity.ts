// OpenClaw v2 工具上下文到 Research Core 可信身份与最小权限策略映射，以及保留键安全信封格式化。
// 遵循 docs/integration/host-adapter.md §1.2 & §2.1：
//   1. 使用 AsyncLocalStorage.snapshot() 绑定 assertInvocationCurrent 与 assertMemoryAudienceCurrent，
//      确保异步边界之后仍能在原同步上下文内执行 OpenClaw v2 终检守卫；
//   2. internal_system（后台唤醒）、steered（外部转向）与 external_user 永不继承 owner 身份；
//   3. 工具返回 details 顶层严禁出现 status / ok / success / error / timedOut / exitCode 保留键；
//   4. report.deliver 启用直交时经 details.sourceReply 透传 V4 验证通过的原文 Markdown。

import { AsyncLocalStorage } from 'node:async_hooks';

import {
  ResearchCoreError,
  VALIDATION_BLOCKED,
  type Grant,
  type HostPolicyResolver,
  type HostSessionIdentity,
  type HostToolResultEnvelope,
} from '../../../research-core/src/index.ts';
import {
  OPENCLAW_RESERVED_DETAIL_KEYS,
  type OpenClawPluginConfig,
  type OpenClawToolContextV2,
  type OpenClawToolExecuteResult,
} from './types.ts';

function wrapGuardWithAlsSnapshot(fn: (() => void) | undefined): (() => void) | undefined {
  if (fn === undefined) {
    return undefined;
  }
  const runInSnapshot = AsyncLocalStorage.snapshot();
  return () => {
    runInSnapshot(() => {
      fn();
    });
  };
}

/**
 * 将 OpenClaw `OpenClawPluginToolContext<2>` 映射为 Research Core `HostSessionIdentity`：
 *   - 绝不从模型参数读取身份或权限；
 *   - 后台唤醒（`internal_system`）、外部转向（`steered`）与外部用户（`external_user`）
 *     即使原始上下文含 `senderIsOwner: true` 也强制降权为非 owner（`sender_is_owner: false`、`principal_kind: 'model'`）。
 */
export function buildHostIdentityFromOpenClawContext(
  toolCtx: OpenClawToolContextV2,
  config: OpenClawPluginConfig,
): HostSessionIdentity {
  const provenance = toolCtx.inputProvenance ?? 'direct_user';
  const rawSenderId =
    toolCtx.requesterProfile?.id?.trim() ||
    toolCtx.requesterSenderId?.trim() ||
    toolCtx.agentId?.trim() ||
    'openclaw_agent';

  const ownerAllowlist = Array.isArray(config.ownerIds)
    ? config.ownerIds.map((id) => id.trim()).filter((id) => id.length > 0)
    : [];

  const matchesOwnerAllowlist =
    ownerAllowlist.length === 0 ||
    ownerAllowlist.includes(rawSenderId) ||
    (typeof toolCtx.requesterSenderId === 'string' && ownerAllowlist.includes(toolCtx.requesterSenderId.trim())) ||
    (typeof toolCtx.requesterProfile?.id === 'string' &&
      ownerAllowlist.includes(toolCtx.requesterProfile.id.trim()));

  // OpenClaw 信任边界：仅 direct_user 且 senderIsOwner=true（且通过可选 ownerIds 白名单）视为 owner
  const verifiedDirectOwner =
    toolCtx.senderIsOwner === true && provenance === 'direct_user' && matchesOwnerAllowlist;

  const sessionId = toolCtx.sessionKey?.trim() || toolCtx.sessionId?.trim() || 'openclaw_session_default';
  const runId = toolCtx.runId?.trim() || 'openclaw_run_default';

  const wrappedInvocationGuard = wrapGuardWithAlsSnapshot(toolCtx.assertInvocationCurrent);
  const wrappedAudienceGuard = wrapGuardWithAlsSnapshot(toolCtx.assertMemoryAudienceCurrent);

  return {
    session_id: sessionId,
    run_id: runId,
    principal_id: rawSenderId,
    principal_kind: verifiedDirectOwner ? 'human' : 'model',
    sender_is_owner: verifiedDirectOwner,
    input_provenance: provenance,
    ...(toolCtx.sandboxed !== undefined ? { sandboxed: toolCtx.sandboxed } : {}),
    ...(wrappedInvocationGuard !== undefined ? { assertInvocationCurrent: wrappedInvocationGuard } : {}),
    ...(wrappedAudienceGuard !== undefined
      ? { assertMemoryAudienceCurrent: wrappedAudienceGuard }
      : {}),
  };
}

/**
 * 构造面向单项目最小权限的 OpenClaw 宿主策略解析器：
 *   - 经智能体工具循环分发的权限永不含 `admin`（管理命令 `snapshot.revoke` 仅经独立操作员入口）；
 *   - `external_user` 或 `allowModelWriteTools === false` 时非 owner 回合仅获只读 `['read']` 权限。
 */
export function createOpenClawPolicyResolver(
  projectId: string,
  config: OpenClawPluginConfig,
): HostPolicyResolver {
  const allowModelWrites = config.allowModelWriteTools !== false;

  return (identity: HostSessionIdentity) => {
    let actions: Grant['actions'];
    if (identity.principal_kind === 'human' && identity.sender_is_owner) {
      actions = ['read', 'write', 'ingest', 'deliver'];
    } else if (identity.principal_kind === 'service') {
      actions = ['read', 'write', 'ingest', 'deliver', 'admin'];
    } else if (allowModelWrites && identity.input_provenance !== 'external_user') {
      actions = ['read', 'write', 'ingest', 'deliver'];
    } else {
      actions = ['read'];
    }

    return {
      project_id: projectId,
      grants: [
        {
          scope_type: 'project',
          scope_id: projectId,
          actions,
        },
      ],
    };
  };
}

/**
 * 将 `HostToolResultEnvelope` 格式化为 OpenClaw 工具返回结构：
 *   - 严格规避 OpenClaw 顶层保留键（`status`/`ok`/`success`/`error`/`timedOut`/`exitCode`）；
 *   - `report.deliver` 启用直交时经 `details.sourceReply` 输出不可改写原文。
 */
export function formatEnvelopeForOpenClaw(
  envelope: HostToolResultEnvelope,
  opts: { allowDirectSourceReply?: boolean } = {},
): OpenClawToolExecuteResult {
  const allowDirect = opts.allowDirectSourceReply !== false;

  const details: Record<string, unknown> = envelope.ok
    ? {
        pra_ok: true,
        request_id: envelope.request_id,
        tool_name: envelope.tool_name,
        result: envelope.data,
        ...(allowDirect && envelope.source_reply !== undefined
          ? { sourceReply: envelope.source_reply }
          : {}),
      }
    : {
        pra_ok: false,
        request_id: envelope.request_id,
        tool_name: envelope.tool_name,
        failure: envelope.error,
      };

  // 防御性自检：确保任何未来改动都不会向 OpenClaw details 顶层引入保留键
  for (const reservedKey of OPENCLAW_RESERVED_DETAIL_KEYS) {
    if (reservedKey in details) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        `OpenClaw details 顶层禁止出现保留键 '${reservedKey}'`,
        { details: { reason: 'openclaw_reserved_detail_key_violation', key: reservedKey } },
      );
    }
  }

  const textSummary = envelope.ok
    ? allowDirect && envelope.source_reply !== undefined
      ? envelope.source_reply.text
      : JSON.stringify({ tool: envelope.tool_name, request_id: envelope.request_id, result: envelope.data })
    : JSON.stringify({
        tool: envelope.tool_name,
        request_id: envelope.request_id,
        code: envelope.error.code,
        message: envelope.error.message,
        repair_hint: envelope.error.repair_hint,
      });

  return {
    content: [{ type: 'text', text: textSummary }],
    details,
  };
}
