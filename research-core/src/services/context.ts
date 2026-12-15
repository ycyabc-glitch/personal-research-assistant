// N03 可信请求上下文、授权核验、严格字段白名单与同步幂等事务辅助（docs/contracts/research-loop.md §7）。
//
// 边界原则：
//   - RequestContext 仅由可信宿主生成，服务边界必须再次校验其结构、项目存在性与实时 policy_epoch；
//   - 所有请求信封、控制参数与业务载荷一律遵循 additionalProperties: false（fail-closed）；
//   - 越权与跨项目访问拒绝且不泄漏无权对象正文或存在性（A20、E03、E09）。

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { canonicalJsonStringify } from '../canonical.ts';
import {
  ACCESS_REVOKED,
  IDEMPOTENCY_CONFLICT,
  ResearchCoreError,
  VALIDATION_BLOCKED,
} from '../errors.ts';
import { computeIntentHash } from '../operations.ts';
import { withTransaction } from '../storage.ts';
import { assertContentObjectVisible, MEDIA_TYPE_OPERATION_INTENT, putCanonicalJsonObject } from '../persistence/canonical-objects.ts';
import type { ProjectRecord } from '../sources.ts';
import type { OperationStatus } from '../types.ts';

/** 主体类别（对应 service-envelope.schema.json）。 */
export type PrincipalKind = 'human' | 'model' | 'service';

/** 授权作用域类别。 */
export type GrantScopeType = 'project' | 'corpus' | 'source' | 'source_version' | 'task';

/** 授权动作枚举。 */
export type GrantAction = 'read' | 'write' | 'ingest' | 'deliver' | 'admin';

/** 单条授权声明（由可信宿主生成，不得取自资料正文或模型输出）。 */
export interface Grant {
  scope_type: GrantScopeType;
  scope_id: string;
  actions: readonly GrantAction[];
}

/** 可信请求上下文（docs/contracts/interfaces.md §1.1、research-loop.md §7.1）。 */
export interface RequestContext {
  principal_id: string;
  principal_kind: PrincipalKind;
  project_id: string;
  grants: readonly Grant[];
  policy_epoch: string;
  request_id: string;
}

/** 写命令控制参数（docs/contracts/research-loop.md §7.1）。 */
export interface WriteControl {
  idempotency_key: string;
  expected_revision?: number;
  expected_spec_revision?: number;
}

/** 同步写命令返回的标准包（携带操作 ID 与是否幂等重放）。 */
export interface SyncCommandResult<T> {
  replayed: boolean;
  operation_id: string;
  operation_status: OperationStatus;
  data: T;
}

const PRINCIPAL_KINDS: readonly PrincipalKind[] = ['human', 'model', 'service'];
const GRANT_SCOPE_TYPES: readonly GrantScopeType[] = [
  'project',
  'corpus',
  'source',
  'source_version',
  'task',
];
const GRANT_ACTIONS: readonly GrantAction[] = ['read', 'write', 'ingest', 'deliver', 'admin'];

const CONTEXT_ALLOWED_KEYS: readonly string[] = [
  'principal_id',
  'principal_kind',
  'project_id',
  'grants',
  'policy_epoch',
  'request_id',
];
const GRANT_ALLOWED_KEYS: readonly string[] = ['scope_type', 'scope_id', 'actions'];
const CONTROL_ALLOWED_KEYS: readonly string[] = [
  'idempotency_key',
  'expected_revision',
  'expected_spec_revision',
];

/** 校验普通对象（Object.prototype 或 null）并严格执行 additionalProperties: false。 */
export function assertPlainObjectWithAllowedKeys(
  value: unknown,
  allowedKeys: readonly string[],
  contextName: string,
): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName} 必须是普通 JSON 对象`, {
      details: { reason: 'schema_validation_failed', context: contextName },
    });
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName} 必须是普通 JSON 对象`, {
      details: { reason: 'schema_validation_failed', context: contextName },
    });
  }
  const record = value as Record<string, unknown>;
  const allowed = new Set<string>(allowedKeys);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        `${contextName} 包含未声明字段 '${key}'（additionalProperties: false）`,
        {
          details: { reason: 'schema_validation_failed', context: contextName, field: key },
        },
      );
    }
  }
  return record;
}

/** 校验必填非空字符串。 */
export function assertRequiredNonEmptyString(
  value: unknown,
  field: string,
  contextName: string,
): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName}.${field} 必须是非空字符串`, {
      details: { reason: 'schema_validation_failed', context: contextName, field },
    });
  }
  return value;
}

/** 校验非负安全整数。 */
export function assertNonNegativeSafeInteger(
  value: unknown,
  field: string,
  contextName: string,
): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName}.${field} 必须是非负安全整数`, {
      details: { reason: 'schema_validation_failed', context: contextName, field },
    });
  }
  return value;
}

/** 校验字符串数组（可选非空、去重）。 */
export function assertUniqueStringArray(
  value: unknown,
  field: string,
  contextName: string,
  opts: { minItems?: number } = {},
): string[] {
  if (!Array.isArray(value)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName}.${field} 必须是字符串数组`, {
      details: { reason: 'schema_validation_failed', context: contextName, field },
    });
  }
  if (opts.minItems !== undefined && value.length < opts.minItems) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      `${contextName}.${field} 至少需要 ${opts.minItems} 项`,
      {
        details: { reason: 'schema_validation_failed', context: contextName, field },
      },
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName}.${field} 仅允许非空字符串`, {
        details: { reason: 'schema_validation_failed', context: contextName, field },
      });
    }
    if (seen.has(item)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName}.${field} 不允许重复项`, {
        details: { reason: 'schema_validation_failed', context: contextName, field },
      });
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

/** 严格校验 RequestContext 结构（遵循 service-envelope.schema.json）。 */
export function validateRequestContext(ctx: RequestContext): RequestContext {
  const record = assertPlainObjectWithAllowedKeys(ctx, CONTEXT_ALLOWED_KEYS, 'context');
  const principalId = assertRequiredNonEmptyString(record.principal_id, 'principal_id', 'context');
  const principalKind = record.principal_kind;
  if (
    typeof principalKind !== 'string' ||
    !PRINCIPAL_KINDS.includes(principalKind as PrincipalKind)
  ) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'context.principal_kind 取值非法', {
      details: { reason: 'schema_validation_failed', context: 'context', field: 'principal_kind' },
    });
  }
  const projectId = assertRequiredNonEmptyString(record.project_id, 'project_id', 'context');
  const policyEpoch = assertRequiredNonEmptyString(record.policy_epoch, 'policy_epoch', 'context');
  const requestId = assertRequiredNonEmptyString(record.request_id, 'request_id', 'context');

  if (!Array.isArray(record.grants)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'context.grants 必须是数组', {
      details: { reason: 'schema_validation_failed', context: 'context', field: 'grants' },
    });
  }
  const grants: Grant[] = [];
  for (let i = 0; i < record.grants.length; i += 1) {
    const gRecord = assertPlainObjectWithAllowedKeys(
      record.grants[i],
      GRANT_ALLOWED_KEYS,
      `context.grants[${i}]`,
    );
    const scopeType = gRecord.scope_type;
    if (
      typeof scopeType !== 'string' ||
      !GRANT_SCOPE_TYPES.includes(scopeType as GrantScopeType)
    ) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `context.grants[${i}].scope_type 非法`, {
        details: { reason: 'schema_validation_failed', context: 'context', field: 'grants' },
      });
    }
    const scopeId = assertRequiredNonEmptyString(gRecord.scope_id, 'scope_id', `context.grants[${i}]`);
    const actionsRaw = assertUniqueStringArray(gRecord.actions, 'actions', `context.grants[${i}]`, {
      minItems: 1,
    });
    for (const action of actionsRaw) {
      if (!GRANT_ACTIONS.includes(action as GrantAction)) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, `context.grants[${i}].actions 含非法动作`, {
          details: { reason: 'schema_validation_failed', context: 'context', field: 'grants' },
        });
      }
    }
    grants.push({
      scope_type: scopeType as GrantScopeType,
      scope_id: scopeId,
      actions: actionsRaw as GrantAction[],
    });
  }

  return {
    principal_id: principalId,
    principal_kind: principalKind as PrincipalKind,
    project_id: projectId,
    grants,
    policy_epoch: policyEpoch,
    request_id: requestId,
  };
}

/** 严格校验 WriteControl（含 expected_revision / expected_spec_revision 必填约束）。 */
export function validateWriteControl(
  control: WriteControl,
  opts: { requireExpectedRevision?: boolean; requireExpectedSpecRevision?: boolean } = {},
): WriteControl {
  const record = assertPlainObjectWithAllowedKeys(control, CONTROL_ALLOWED_KEYS, 'control');
  const idempotencyKey = assertRequiredNonEmptyString(
    record.idempotency_key,
    'idempotency_key',
    'control',
  );
  let expectedRevision: number | undefined;
  if (record.expected_revision !== undefined) {
    expectedRevision = assertNonNegativeSafeInteger(
      record.expected_revision,
      'expected_revision',
      'control',
    );
  } else if (opts.requireExpectedRevision) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '该命令必须提供 control.expected_revision', {
      details: { reason: 'schema_validation_failed', context: 'control', field: 'expected_revision' },
    });
  }
  let expectedSpecRevision: number | undefined;
  if (record.expected_spec_revision !== undefined) {
    expectedSpecRevision = assertNonNegativeSafeInteger(
      record.expected_spec_revision,
      'expected_spec_revision',
      'control',
    );
  } else if (opts.requireExpectedSpecRevision) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      '该命令必须提供 control.expected_spec_revision',
      {
        details: {
          reason: 'schema_validation_failed',
          context: 'control',
          field: 'expected_spec_revision',
        },
      },
    );
  }
  return {
    idempotency_key: idempotencyKey,
    ...(expectedRevision !== undefined ? { expected_revision: expectedRevision } : {}),
    ...(expectedSpecRevision !== undefined ? { expected_spec_revision: expectedSpecRevision } : {}),
  };
}

/**
 * 核对可信上下文对应的项目存在且实时 policy_epoch 匹配（D09、E09）。
 * 项目不存在或策略纪元已变化时一律抛 ACCESS_REVOKED，不泄漏其他项目信息。
 */
export function verifyContextAgainstProject(db: DatabaseSync, rawCtx: RequestContext): {
  context: RequestContext;
  project: ProjectRecord;
} {
  const context = validateRequestContext(rawCtx);
  const project = db
    .prepare(`SELECT project_id, policy_epoch, created_at FROM project WHERE project_id = ?`)
    .get(context.project_id) as ProjectRecord | undefined;
  if (!project) {
    throw new ResearchCoreError(ACCESS_REVOKED, '当前项目不可访问或不存在', {
      details: { reason: 'project_not_accessible' },
    });
  }
  if (context.policy_epoch !== project.policy_epoch) {
    throw new ResearchCoreError(ACCESS_REVOKED, '请求上下文的 policy_epoch 已失效（授权或删除策略已变更）', {
      details: {
        reason: 'policy_epoch_mismatch',
        project_id: project.project_id,
      },
    });
  }
  return { context, project };
}

/**
 * 检查上下文是否对指定资源具备指定动作权限：
 *   - 精确匹配 (scopeType, scopeId) 且 actions 含 action；或
 *   - 持有当前项目范围 ('project', ctx.project_id) 且 actions 含 action。
 */
export function hasGrant(
  ctx: RequestContext,
  scopeType: GrantScopeType,
  scopeId: string,
  action: GrantAction,
): boolean {
  for (const grant of ctx.grants) {
    if (!grant.actions.includes(action)) {
      continue;
    }
    if (grant.scope_type === 'project' && grant.scope_id === ctx.project_id) {
      return true;
    }
    if (grant.scope_type === scopeType && grant.scope_id === scopeId) {
      return true;
    }
  }
  return false;
}

/** 要求具备指定权限，否则抛 ACCESS_REVOKED（不携带无权正文）。 */
export function requireGrant(
  ctx: RequestContext,
  scopeType: GrantScopeType,
  scopeId: string,
  action: GrantAction,
): void {
  if (!hasGrant(ctx, scopeType, scopeId, action)) {
    throw new ResearchCoreError(
      ACCESS_REVOKED,
      `当前主体缺少对 ${scopeType} 执行 ${action} 的有效授权`,
      {
        details: {
          reason: 'missing_grant',
          scope_type: scopeType,
          action,
        },
      },
    );
  }
}

/** 要求调用主体不是研究模型（用于政策登记、人工复核与删除/撤权管理命令，§7.4）。 */
export function requireNonModelPrincipal(ctx: RequestContext, commandName: string): void {
  if (ctx.principal_kind === 'model') {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      `研究模型主体禁止调用非模型管理/复核入口：${commandName}（N02 §7.4）`,
      {
        details: {
          reason: 'model_principal_forbidden',
          command: commandName,
        },
      },
    );
  }
}

/** 事务内同步幂等命令包装（避免嵌套 BEGIN，同时保证 operation + task_operation + 业务结果原子落盘）。 */
export interface RunIdempotentSyncCommandParams<T> {
  db: DatabaseSync;
  objectsRoot: string;
  context: RequestContext;
  control: WriteControl;
  command: string;
  stage: 'plan' | 'ingest' | 'search' | 'evidence' | 'snapshot' | 'compose' | 'validate' | 'deliver' | 'control';
  /** 参与 intent_hash 与持久化意图对象的规范化业务意图（不含传输噪声、凭据或原始路径）。 */
  normalizedIntent: Record<string, unknown>;
  /** 业务写入逻辑，在单个 BEGIN IMMEDIATE 事务内执行；返回业务结果及可选的 task_operation 关联信息。 */
  executeInTx: (operationId: string, nowIso: string) => {
    data: T;
    taskLink?: {
      task_id: string;
      step_id: string;
      input_spec_revision: number;
      input_refs: Record<string, unknown>;
    };
  };
  /** 幂等重放时额外的当前权限复查（E09：重放已提交结果仍需通过当前读取与非删除检查）。 */
  authorizeReplayInTx?: (storedData: T) => void;
}

/**
 * 同步写命令的统一幂等事务执行器（N03）：
 *   1. 在写事务外把最小已校验意图按 canonical JSON 落入 content_object（sha256 === intent_hash）；
 *   2. 在单个 BEGIN IMMEDIATE 事务内检查 (project_id, idempotency_key)：
 *      - 已存在且 intent_hash 不一致 → IDEMPOTENCY_CONFLICT；
 *      - 已存在且 intent_hash 一致且 status='succeeded' → 运行 authorizeReplayInTx 后直接返回历史 receipt；
 *      - 不存在 → 校验 intent_object_id 为 visible，执行 executeInTx，原子写入 operation(succeeded)
 *        与可选 task_operation，保证不出现“操作成功但业务结果不存在”。
 */
export async function runIdempotentSyncCommand<T>(
  params: RunIdempotentSyncCommandParams<T>,
): Promise<SyncCommandResult<T>> {
  const { db, objectsRoot, context, control, command, stage, normalizedIntent } = params;

  // 构造完整命令语义载荷：包含 command 与 expected 修订（interfaces.md §1.2）。
  const intentPayload: Record<string, unknown> = {
    schema_version: '1.0',
    command,
    ...(control.expected_revision !== undefined
      ? { expected_revision: control.expected_revision }
      : {}),
    ...(control.expected_spec_revision !== undefined
      ? { expected_spec_revision: control.expected_spec_revision }
      : {}),
    payload: normalizedIntent,
  };
  const intentHash = computeIntentHash(intentPayload);

  // 事务外写入最小意图内容对象（content_object.sha256 === intentHash）。
  const storedIntent = await putCanonicalJsonObject(
    db,
    objectsRoot,
    context.project_id,
    intentPayload,
    MEDIA_TYPE_OPERATION_INTENT,
  );

  return withTransaction(db, () => {
    const existing = db
      .prepare(
        `SELECT operation_id, intent_hash, status, receipt
           FROM operation
          WHERE project_id = ? AND idempotency_key = ?`,
      )
      .get(context.project_id, control.idempotency_key) as
      | { operation_id: string; intent_hash: string; status: string; receipt: string | null }
      | undefined;

    if (existing) {
      if (existing.intent_hash !== intentHash) {
        throw new ResearchCoreError(
          IDEMPOTENCY_CONFLICT,
          '相同 idempotency_key 对应不同请求语义（A23 / E04）',
          {
            details: {
              reason: 'idempotency_intent_mismatch',
              existing_operation_id: existing.operation_id,
              idempotency_key: control.idempotency_key,
            },
          },
        );
      }
      if (existing.status !== 'succeeded' || existing.receipt === null) {
        throw new ResearchCoreError(
          VALIDATION_BLOCKED,
          `既有幂等操作状态为 ${existing.status}，无法作为同步成功结果重放`,
          {
            details: {
              reason: 'operation_not_succeeded',
              operation_id: existing.operation_id,
              status: existing.status,
            },
          },
        );
      }
      const storedData = JSON.parse(existing.receipt) as T;
      if (params.authorizeReplayInTx) {
        params.authorizeReplayInTx(storedData);
      }
      return {
        replayed: true,
        operation_id: existing.operation_id,
        operation_status: existing.status as OperationStatus,
        data: storedData,
      };
    }

    // 新建路径：核验 intent 对象为 visible，执行业务写入并同事务登记 operation + task_operation。
    assertContentObjectVisible(db, context.project_id, storedIntent.object_id, intentHash);
    const operationId = `op_${randomUUID()}`;
    const now = new Date().toISOString();

    const { data, taskLink } = params.executeInTx(operationId, now);
    const receiptJson = canonicalJsonStringify(data);

    db.prepare(
      `INSERT INTO operation (
         project_id, operation_id, operation_kind, idempotency_key, intent_hash,
         status, lease_generation, attempt, receipt, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'succeeded', 0, 1, ?, ?, ?)`,
    ).run(
      context.project_id,
      operationId,
      command,
      control.idempotency_key,
      intentHash,
      receiptJson,
      now,
      now,
    );

    if (taskLink) {
      db.prepare(
        `INSERT INTO task_operation (
           project_id, operation_id, task_id, step_id, stage, input_spec_revision,
           input_refs, intent_schema_version, intent_object_id, intent_hash, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, '1.0', ?, ?, ?)`,
      ).run(
        context.project_id,
        operationId,
        taskLink.task_id,
        taskLink.step_id,
        stage,
        taskLink.input_spec_revision,
        canonicalJsonStringify(taskLink.input_refs),
        storedIntent.object_id,
        intentHash,
        now,
      );
    }

    return {
      replayed: false,
      operation_id: operationId,
      operation_status: 'succeeded',
      data,
    };
  });
}
