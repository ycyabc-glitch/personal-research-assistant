// 操作账本与幂等层（v0.2 §7.4 恢复与去重、§8.1 公共调用规则、§8.2 operation.inspect、
// §8.3 错误语义；对象字典 docs/contracts/object-dictionary.md §6.1 Operation；
// 错误码契约 docs/contracts/error-codes.md）。
//
// 职责（v0.2 §12 P5 核心）：
//   - beginOperation：幂等键 + 请求语义 hash（剥离传输噪声）的去重入口。相同键同语义
//     返回既有 operation（replay:true）；同键不同语义抛 IDEMPOTENCY_CONFLICT（A23：
//     返回原操作线索，不执行新语义）。expected_control_revision 对应
//     task.control_revision（§8.1），只在新建路径校验——重放路径不因当前 revision
//     已变化而拒绝一次合法重试（§8.1 原文）。
//   - 租约 generation 是作业的防旧结果令牌（§7.4）：claimLease 领取（attempt+1），
//     submitResult 提交必须匹配当前 generation（A22 迟到回执拒绝；§7.4：进程暂停后
//     恢复也不能提交过期结果）；cancelOperation / bumpGeneration 递增 generation 使
//     在途回执失效（§8.1：用户修改资料范围、授权撤回或取消时提升受影响作业 generation）。
//   - reconciling：外部动作结果不明（RESULT_UNKNOWN）时进入（A24）；resolveReconciliation
//     是唯一出路，禁止盲目重放（§8.3）。
//   - purgeExpiredIdempotencyKeys：幂等键保留期至少覆盖任务及可重试窗口（§7.4），
//     具体窗口由调用方决定，本函数只按给定截止时间清理终态行。
//
// 并发与事务边界（§7.4）：
//   - 全部写入走 storage.withTransaction（BEGIN IMMEDIATE 短事务 + SQLITE_BUSY 有界退避）；
//     generation/状态校验与状态迁移在同一事务内完成——写者被串行化，不存在
//     “检查之后、写入之前被并发修改”的 TOCTOU 窗口。
//   - 语义 hash 与回执的规范化是纯函数计算，在进入写事务之前完成，失败不占用写锁。
//   - intent 载荷不落库（operation 表无 intent/task_id 列，任务关联保存在调用方传入的
//     intent 载荷中，见 schema.ts §6.1 注释），只有 intent_hash 参与身份与比对。
//   - 本模块无网络调用、无模型调用；外部动作本身必须在写事务外执行，其结论以
//     submitResult / resolveReconciliation 登记回来（§7.4：外部动作不在写事务里）。
//   - operation_id 宿主/服务生成（'op_' + crypto.randomUUID()），不受调用方指定
//     （对象字典 §6.1 写入口径，与 src/sources.ts 的 ID 生成约定一致）。
//
// N02 §6.4 收敛口径（docs/contracts/research-loop.md §6.4）：
//   - 迟到回执（generation 失配）统一返回 REVISION_CONFLICT（reason='lease_generation_mismatch'）；
//   - reconciling 状态不经 submitResult / claimLease 出口，resolveReconciliation 是唯一出路（A24）；
//   - 终态操作的重复回执、bumpGeneration、cancelOperation 一律幂等返回当前记录，不覆盖已有
//     receipt、不递增 generation；
//   - markRunning / markReconciling 的 note 参数在 v2 表 operation_attempt 存在且当前尝试行存在时
//     持久化至 operation_attempt.note（不改动 v1 operation 表列；v1 库保持零破坏兼容）；
//   - purgeExpiredIdempotencyKeys 以 updated_at 为基准，且在 v2 引用表（task_operation、
//     operation_attempt、task_checkpoint、delivery_receipt）存在时通过 NOT EXISTS 保护仍被
//     引用的 operation 行不被误删；
//   - 提供事务内可组合函数（*InTx，接受已开启事务的 DatabaseSync）供 N04 T1/T2 单元工作组合，
//     公共异步包装签名保持 100% 兼容。

import { randomUUID } from 'node:crypto';

import type { DatabaseSync } from 'node:sqlite';

import {
  IDEMPOTENCY_CONFLICT,
  REVISION_CONFLICT,
  VALIDATION_BLOCKED,
  ResearchCoreError,
} from './errors.ts';
import { assertIso8601Timestamp, canonicalJsonStringify, stableHash } from './canonical.ts';
import { withTransaction } from './storage.ts';
import type { OperationRecord, OperationStatus } from './types.ts';

// ---------------------------------------------------------------------------
// 常量与小工具
// ---------------------------------------------------------------------------

/**
 * 请求语义 hash 默认排除的传输噪声键（§8.1：排除 request_id 等传输噪声）。
 * 这些键按约定出现在命令 intent 的顶层；比较时按精确键名（大小写敏感）剔除。
 */
export const TRANSPORT_NOISE_KEYS: readonly string[] = [
  'request_id',
  'request_time',
  'client_nonce',
  'request_meta',
];

/** 终态集合（§8.2 operation.inspect 六值中的三个不可再迁移状态）。 */
export const OPERATION_TERMINAL_STATUSES: readonly OperationStatus[] = [
  'succeeded',
  'failed',
  'cancelled',
];

function isTerminalStatus(status: OperationStatus): boolean {
  return (
    status === 'succeeded' || status === 'failed' || status === 'cancelled'
  );
}

/** ISO 8601 时间戳（UTC），用于 created_at / updated_at。 */
function nowIso(): string {
  return new Date().toISOString();
}

function assertNonEmpty(value: string, name: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${name} 必须是非空字符串`);
  }
}

/**
 * 要求普通对象（原型为 Object.prototype 或 null）。输入形状错误属于调用方编程错误，
 * 抛普通 Error（与 src/sources.ts 的输入检查口径一致），不复用 §8.3 业务错误码。
 */
function assertPlainObject(value: unknown, name: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${name} 必须是普通对象`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`${name} 必须是普通对象（原型为 Object.prototype 或 null，与 canonical.ts 确定性序列化口径一致）`);
  }
  return value as Record<string, unknown>;
}

function assertNonNegativeInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} 必须是非负整数，收到 ${String(value)}`);
  }
}

// ---------------------------------------------------------------------------
// 行 ↔ OperationRecord 映射
// ---------------------------------------------------------------------------

/** operation 表行镜像（列以 src/schema.ts §6.1 DDL 为准）。 */
interface OperationRow {
  project_id: string;
  operation_id: string;
  operation_kind: string;
  idempotency_key: string;
  intent_hash: string;
  status: string;
  lease_generation: number | bigint;
  attempt: number | bigint;
  receipt: string | null;
  created_at: string;
  updated_at: string;
}

const OPERATION_COLUMNS =
  'project_id, operation_id, operation_kind, idempotency_key, intent_hash, status, ' +
  'lease_generation, attempt, receipt, created_at, updated_at';

/** 行 → OperationRecord：receipt 列 JSON parse（NULL ↔ undefined）。 */
function rowToRecord(row: OperationRow): OperationRecord {
  return {
    project_id: row.project_id,
    operation_id: row.operation_id,
    operation_kind: row.operation_kind,
    idempotency_key: row.idempotency_key,
    intent_hash: row.intent_hash,
    status: row.status as OperationStatus,
    lease_generation: Number(row.lease_generation),
    attempt: Number(row.attempt),
    receipt: row.receipt === null ? undefined : (JSON.parse(row.receipt) as Record<string, unknown>),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** 按组合主键读取一行；不存在返回 undefined。 */
function loadOperationRow(
  db: DatabaseSync,
  projectId: string,
  operationId: string,
): OperationRow | undefined {
  return db
    .prepare(`SELECT ${OPERATION_COLUMNS} FROM operation WHERE project_id = ? AND operation_id = ?`)
    .get(projectId, operationId) as OperationRow | undefined;
}

/** 按组合主键读取一行；不存在抛 VALIDATION_BLOCKED（reason='operation_not_found'）。 */
function requireOperationRow(
  db: DatabaseSync,
  projectId: string,
  operationId: string,
): OperationRow {
  const row = loadOperationRow(db, projectId, operationId);
  if (!row) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `operation 不存在：operation_id=${operationId}`, {
      details: { reason: 'operation_not_found', project_id: projectId, operation_id: operationId },
    });
  }
  return row;
}

// ---------------------------------------------------------------------------
// 请求语义 hash（§8.1）
// ---------------------------------------------------------------------------

/**
 * 请求语义 hash：stableHash(剥离传输噪声后的 intent)。
 *   - 排除 TRANSPORT_NOISE_KEYS 与 extra_noise_keys（顶层精确键名匹配；嵌套同名键
 *     视为业务字段不剔除——传输噪声按约定只出现在命令顶层，此口径待契约确认）；
 *   - 键排序由 canonical.stableHash 递归完成，调用方无需预排序；
 *   - intent 取值必须可确定性序列化（NaN/undefined/非普通对象等由 canonical.ts 拒绝，
 *     抛 VALIDATION_BLOCKED，details 携带 JSON 路径）。
 * 纯函数，不访问数据库。
 */
export function computeIntentHash(
  intent: Record<string, unknown>,
  extraNoiseKeys: readonly string[] = [],
): string {
  assertPlainObject(intent, 'intent');
  const noise = new Set<string>(TRANSPORT_NOISE_KEYS);
  for (const key of extraNoiseKeys) {
    assertNonEmpty(key, 'extra_noise_keys 元素');
    noise.add(key);
  }
  const stripped: Record<string, unknown> = {};
  for (const key of Object.keys(intent)) {
    if (!noise.has(key)) {
      stripped[key] = intent[key];
    }
  }
  return stableHash(stripped);
}

// ---------------------------------------------------------------------------
// beginOperation（§8.1 幂等入口 + expected_control_revision）
// ---------------------------------------------------------------------------

/** beginOperation 的输入。 */
export interface BeginOperationInput {
  project_id: string;
  /** 操作类别：导入/解析/结论提交/快照封存/报告渲染等（§7.4）；取值未冻结。 */
  operation_kind: string;
  /**
   * 业务意图载荷（不落库，只参与语义 hash）。任务关联（task_id 等）保存在此载荷中
   * （operation 表无 task_id 列）。取值必须可确定性序列化。
   */
  intent: Record<string, unknown>;
  /** 调用方提供的幂等键（写命令必带，§8.1）；项目内唯一。 */
  idempotency_key: string;
  /** 额外剔除的传输噪声键（与默认排除集合并）。 */
  extra_noise_keys?: readonly string[];
  /**
   * 预期任务控制修订（§8.1：expected_revision 对应 control_revision）。
   * 只在新建路径校验；重放路径不校验（§8.1：不能因当前 revision 已变化而先拒绝
   * 一次合法重试）。
   */
  expected_control_revision?: { task_id: string; revision: number };
}

/** beginOperation 的返回：replay=true 表示命中既有幂等记录，未创建新操作。 */
export interface BeginOperationResult {
  operation: OperationRecord;
  replay: boolean;
}

/** 检查表是否在当前 SQLite 连接中存在（保障 v1/v2 库零破坏兼容）。 */
function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(tableName) as { found?: number } | undefined;
  return row?.found === 1;
}

/**
 * N02 §6.4：若 v2 表 operation_attempt 存在且当前尝试行存在，将诊断 note 落盘至
 * operation_attempt.note（不改动 v1 operation 表列）。
 */
function persistAttemptNoteIfPresent(
  db: DatabaseSync,
  projectId: string,
  operationId: string,
  attempt: number,
  note: string | undefined,
  updatedAt: string,
): void {
  if (note === undefined || attempt < 1 || !tableExists(db, 'operation_attempt')) {
    return;
  }
  db.prepare(
    `UPDATE operation_attempt
        SET note = ?, updated_at = ?
      WHERE project_id = ? AND operation_id = ? AND attempt = ?`,
  ).run(note, updatedAt, projectId, operationId, attempt);
}

/** v2 中以 ON DELETE NO ACTION 引用 operation(project_id, operation_id) 的表清单（N02 §6.4）。 */
const V2_OPERATION_REFERENCING_TABLES = [
  'task_operation',
  'operation_attempt',
  'task_checkpoint',
  'delivery_receipt',
] as const;

// ---------------------------------------------------------------------------
// 事务内操作原语（N02 §6.4：供 N04 T1/T2 UnitOfWork 在同一短事务内组合）
// ---------------------------------------------------------------------------

/**
 * 事务内版本 beginOperation（调用方须已处于 BEGIN IMMEDIATE 短事务内）。
 * 若调用方已在事务外预计算 intentHash，可传入 precomputedIntentHash 避免重复序列化。
 */
export function beginOperationInTx(
  db: DatabaseSync,
  input: BeginOperationInput,
  precomputedIntentHash?: string,
): BeginOperationResult {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.operation_kind, 'operation_kind');
  assertNonEmpty(input.idempotency_key, 'idempotency_key');
  if (input.expected_control_revision !== undefined) {
    assertNonEmpty(input.expected_control_revision.task_id, 'expected_control_revision.task_id');
    assertNonNegativeInteger(
      input.expected_control_revision.revision,
      'expected_control_revision.revision',
    );
  }
  const intentHash =
    precomputedIntentHash ?? computeIntentHash(input.intent, input.extra_noise_keys ?? []);

  // 1. 项目归属检查（外键也会拒绝，但显式检查给出稳定错误码与 reason）。
  const project = db
    .prepare(`SELECT project_id FROM project WHERE project_id = ?`)
    .get(input.project_id) as { project_id: string } | undefined;
  if (!project) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `project 不存在：project_id=${input.project_id}`, {
      details: { reason: 'project_not_found', project_id: input.project_id },
    });
  }

  // 2. 幂等比对（§7.4/§8.1：数据库只保证键唯一，语义比较由服务按 intent_hash 执行）。
  const existing = db
    .prepare(
      `SELECT ${OPERATION_COLUMNS} FROM operation WHERE project_id = ? AND idempotency_key = ?`,
    )
    .get(input.project_id, input.idempotency_key) as OperationRow | undefined;
  if (existing) {
    if (existing.intent_hash === intentHash && existing.operation_kind === input.operation_kind) {
      // 同键同语义：返回既有 operation_id（replay）。权限核验由调用方负责。
      return { operation: rowToRecord(existing), replay: true };
    }
    // A23：相同幂等键但不同语义 → IDEMPOTENCY_CONFLICT，返回原操作线索，不执行新语义。
    throw new ResearchCoreError(IDEMPOTENCY_CONFLICT, '相同幂等键对应不同语义请求，不执行新语义', {
      details: {
        reason: existing.intent_hash === intentHash ? 'operation_kind_mismatch' : 'intent_hash_mismatch',
        original_operation_id: existing.operation_id,
        original_operation_kind: existing.operation_kind,
        original_intent_hash: existing.intent_hash,
        original_status: existing.status,
        provided_operation_kind: input.operation_kind,
      },
    });
  }

  // 3a. expected_control_revision → task.control_revision（§8.1）。
  if (input.expected_control_revision !== undefined) {
    const { task_id, revision } = input.expected_control_revision;
    const taskRow = db
      .prepare(`SELECT control_revision FROM task WHERE project_id = ? AND task_id = ?`)
      .get(input.project_id, task_id) as { control_revision: number | bigint } | undefined;
    if (!taskRow) {
      throw new ResearchCoreError(
        REVISION_CONFLICT,
        `expected_control_revision 引用的 task 不存在：task_id=${task_id}`,
        {
          details: { reason: 'task_not_found', project_id: input.project_id, task_id },
        },
      );
    }
    const currentControlRevision = Number(taskRow.control_revision);
    if (currentControlRevision !== revision) {
      throw new ResearchCoreError(REVISION_CONFLICT, 'expected_control_revision 与当前 task.control_revision 不一致', {
        details: {
          reason: 'control_revision_mismatch',
          task_id,
          expected_revision: revision,
          current_control_revision: currentControlRevision,
        },
      });
    }
  }

  // 3b. 插入 accepted 操作行；operation_id 宿主生成，不受调用方指定（字典 §6.1）。
  const operationId = `op_${randomUUID()}`;
  const now = nowIso();
  db.prepare(
    `INSERT INTO operation (project_id, operation_id, operation_kind, idempotency_key,
                            intent_hash, status, lease_generation, attempt, receipt,
                            created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'accepted', 0, 0, NULL, ?, ?)`,
  ).run(
    input.project_id,
    operationId,
    input.operation_kind,
    input.idempotency_key,
    intentHash,
    now,
    now,
  );
  return {
    operation: rowToRecord(requireOperationRow(db, input.project_id, operationId)),
    replay: false,
  };
}

/**
 * 开始一个操作单元（§7.4：写入意图、作业和任务 revision 在同一业务事务内提交）。
 * 语义 hash 在进入事务前计算：intent 含不可确定性序列化的值时先失败，不占用写锁。
 */
export async function beginOperation(
  db: DatabaseSync,
  input: BeginOperationInput,
): Promise<BeginOperationResult> {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.operation_kind, 'operation_kind');
  assertNonEmpty(input.idempotency_key, 'idempotency_key');
  if (input.expected_control_revision !== undefined) {
    assertNonEmpty(input.expected_control_revision.task_id, 'expected_control_revision.task_id');
    assertNonNegativeInteger(
      input.expected_control_revision.revision,
      'expected_control_revision.revision',
    );
  }
  const intentHash = computeIntentHash(input.intent, input.extra_noise_keys ?? []);
  return withTransaction(db, () => beginOperationInTx(db, input, intentHash));
}

// ---------------------------------------------------------------------------
// 租约与回执（§7.4、A22）
// ---------------------------------------------------------------------------

/** claimLease 的输入。 */
export interface ClaimLeaseInput {
  project_id: string;
  operation_id: string;
}

/** claimLease 的返回：工作进程必须保存 lease_generation，提交回执时原样带回。 */
export interface ClaimLeaseResult {
  operation_id: string;
  /** 当前作业租约代际（领取不改变 generation）。 */
  lease_generation: number;
  /** 领取后的尝试计数（原值 +1）。 */
  attempt: number;
}

/** 事务内版本 claimLease（调用方须已处于写事务内）。 */
export function claimLeaseInTx(db: DatabaseSync, input: ClaimLeaseInput): ClaimLeaseResult {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.operation_id, 'operation_id');
  const row = requireOperationRow(db, input.project_id, input.operation_id);
  const status = row.status as OperationStatus;
  if (status !== 'accepted' && status !== 'running' && status !== 'failed') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `operation 当前状态 ${status} 不可领取租约`, {
      details: {
        reason: 'invalid_state',
        operation_id: row.operation_id,
        current_status: status,
        claimable_statuses: ['accepted', 'running', 'failed'],
      },
    });
  }
  const attempt = Number(row.attempt) + 1;
  db.prepare(
    `UPDATE operation SET attempt = ?, updated_at = ? WHERE project_id = ? AND operation_id = ?`,
  ).run(attempt, nowIso(), input.project_id, row.operation_id);
  return {
    operation_id: row.operation_id,
    lease_generation: Number(row.lease_generation),
    attempt,
  };
}

/**
 * 工作进程领取租约：attempt+1，generation 不变，返回当前 generation 供其保存。
 *
 * 可领取状态：accepted / running / failed（failed 领取即重试）。cancelled /
 * reconciling / succeeded 不可领取（分别已被取消、必须先核对、已完成）。
 * 领取不改变状态：状态推进由 markRunning 显式表达（§8.1 耗时命令先 accepted，
 * 再由 operation.inspect 如实反映）。
 */
export async function claimLease(db: DatabaseSync, input: ClaimLeaseInput): Promise<ClaimLeaseResult> {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.operation_id, 'operation_id');
  return withTransaction(db, () => claimLeaseInTx(db, input));
}

/** submitResult 的输入。 */
export interface SubmitResultInput {
  project_id: string;
  operation_id: string;
  /** 工作进程领取租约时保存的 generation；必须与当前值一致（A22 防旧结果令牌）。 */
  lease_generation: number;
  /** 终态结果。 */
  outcome: 'succeeded' | 'failed';
  /** 结果回执（形状未冻结；普通对象，服务按确定性 JSON 登记落库）。 */
  receipt?: Record<string, unknown>;
}

/** 事务内版本 submitResult（调用方须已处于写事务内）。 */
export function submitResultInTx(
  db: DatabaseSync,
  input: SubmitResultInput,
  precomputedReceiptJson?: string | null,
): OperationRecord {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.operation_id, 'operation_id');
  assertNonNegativeInteger(input.lease_generation, 'lease_generation');
  if (input.outcome !== 'succeeded' && input.outcome !== 'failed') {
    throw new Error(`outcome 必须是 'succeeded' 或 'failed'，收到 ${String(input.outcome)}`);
  }
  const receiptJson =
    precomputedReceiptJson !== undefined
      ? precomputedReceiptJson
      : input.receipt === undefined
        ? null
        : canonicalJsonStringify(assertPlainObject(input.receipt, 'receipt'));

  const row = requireOperationRow(db, input.project_id, input.operation_id);
  const currentGeneration = Number(row.lease_generation);
  if (input.lease_generation !== currentGeneration) {
    // A22：迟到回执拒绝（§7.4：进程暂停后恢复也不能提交过期结果）。
    throw new ResearchCoreError(REVISION_CONFLICT, '回执携带的 lease_generation 与当前作业租约不一致，拒绝提交（迟到回执）', {
      details: {
        reason: 'lease_generation_mismatch',
        operation_id: row.operation_id,
        current_lease_generation: currentGeneration,
        provided_lease_generation: input.lease_generation,
        current_status: row.status,
      },
    });
  }
  const status = row.status as OperationStatus;
  if (status !== 'accepted' && status !== 'running') {
    // reconciling / cancelled / 终态：N02 §6.4 冻结口径。
    throw new ResearchCoreError(VALIDATION_BLOCKED, `operation 当前状态 ${status} 不可经 submitResult 提交结果`, {
      details: {
        reason: 'invalid_state',
        operation_id: row.operation_id,
        current_status: status,
        submittable_statuses: ['accepted', 'running'],
      },
    });
  }
  const now = nowIso();
  db.prepare(
    `UPDATE operation SET status = ?, receipt = ?, updated_at = ?
      WHERE project_id = ? AND operation_id = ?`,
  ).run(input.outcome, receiptJson, now, input.project_id, row.operation_id);
  return rowToRecord(requireOperationRow(db, input.project_id, input.operation_id));
}

/**
 * 提交作业结果（§7.4：提交必须匹配当前作业租约 generation）。
 * receipt 以确定性 JSON（canonicalJsonStringify）在事务外序列化后再进写事务。
 */
export async function submitResult(db: DatabaseSync, input: SubmitResultInput): Promise<OperationRecord> {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.operation_id, 'operation_id');
  assertNonNegativeInteger(input.lease_generation, 'lease_generation');
  if (input.outcome !== 'succeeded' && input.outcome !== 'failed') {
    throw new Error(`outcome 必须是 'succeeded' 或 'failed'，收到 ${String(input.outcome)}`);
  }
  const receiptJson =
    input.receipt === undefined ? null : canonicalJsonStringify(assertPlainObject(input.receipt, 'receipt'));

  return withTransaction(db, () => submitResultInTx(db, input, receiptJson));
}

// ---------------------------------------------------------------------------
// 状态推进：running / reconciling（§8.3 RESULT_UNKNOWN、A24）
// ---------------------------------------------------------------------------

/** markRunning / markReconciling 共用的输入。v2 环境下若当前尝试行存在则 note 落盘至 operation_attempt.note。 */
export interface MarkStatusInput {
  project_id: string;
  operation_id: string;
  /** 诊断备注（不得含凭据、本地路径或无权正文）；v2 下落盘至 operation_attempt.note。 */
  note?: string;
}

/** 事务内版本 markRunning（调用方须已处于写事务内）。 */
export function markRunningInTx(db: DatabaseSync, input: MarkStatusInput): OperationRecord {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.operation_id, 'operation_id');
  if (input.note !== undefined) {
    assertNonEmpty(input.note, 'note');
  }
  const row = requireOperationRow(db, input.project_id, input.operation_id);
  const status = row.status as OperationStatus;
  if (status !== 'accepted' && status !== 'failed' && status !== 'running') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `operation 当前状态 ${status} 不可标记为 running`, {
      details: {
        reason: 'invalid_state',
        operation_id: row.operation_id,
        current_status: status,
        allowed_source_statuses: ['accepted', 'failed', 'running'],
      },
    });
  }
  const now = nowIso();
  db.prepare(
    `UPDATE operation SET status = 'running', updated_at = ? WHERE project_id = ? AND operation_id = ?`,
  ).run(now, input.project_id, row.operation_id);
  persistAttemptNoteIfPresent(db, input.project_id, row.operation_id, Number(row.attempt), input.note, now);
  return rowToRecord(requireOperationRow(db, input.project_id, input.operation_id));
}

/**
 * 标记作业开始运行：accepted / failed（重试）/ running（重复标记幂等）→ running。
 * 其余状态（succeeded / cancelled / reconciling）拒绝。
 */
export async function markRunning(db: DatabaseSync, input: MarkStatusInput): Promise<OperationRecord> {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.operation_id, 'operation_id');
  if (input.note !== undefined) {
    assertNonEmpty(input.note, 'note');
  }
  return withTransaction(db, () => markRunningInTx(db, input));
}

/** 事务内版本 markReconciling（调用方须已处于写事务内）。 */
export function markReconcilingInTx(db: DatabaseSync, input: MarkStatusInput): OperationRecord {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.operation_id, 'operation_id');
  if (input.note !== undefined) {
    assertNonEmpty(input.note, 'note');
  }
  const row = requireOperationRow(db, input.project_id, input.operation_id);
  const status = row.status as OperationStatus;
  if (status !== 'running') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `operation 当前状态 ${status} 不可标记为 reconciling（仅 running 可迁入）`, {
      details: {
        reason: 'invalid_state',
        operation_id: row.operation_id,
        current_status: status,
        allowed_source_statuses: ['running'],
      },
    });
  }
  const now = nowIso();
  db.prepare(
    `UPDATE operation SET status = 'reconciling', updated_at = ? WHERE project_id = ? AND operation_id = ?`,
  ).run(now, input.project_id, row.operation_id);
  persistAttemptNoteIfPresent(db, input.project_id, row.operation_id, Number(row.attempt), input.note, now);
  return rowToRecord(requireOperationRow(db, input.project_id, input.operation_id));
}

/**
 * 标记进入核对（RESULT_UNKNOWN，A24）：外部动作结果不明时，只允许从 running 迁入
 * reconciling。进入后禁止盲目重放（§8.3）——submitResult 与 claimLease 都不再接受
 * 该状态，resolveReconciliation 是唯一出路。
 */
export async function markReconciling(db: DatabaseSync, input: MarkStatusInput): Promise<OperationRecord> {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.operation_id, 'operation_id');
  if (input.note !== undefined) {
    assertNonEmpty(input.note, 'note');
  }
  return withTransaction(db, () => markReconcilingInTx(db, input));
}

/**
 * 恢复接管未派发/确定性中断操作（仅在确认原执行进程已退出后由恢复路径在事务内调用，N02 §3/§4）：
 * 原子推进 lease_generation+1（废止任何旧执行者令牌）并将状态从 running 回置为 accepted，
 * 以便后续以新代次重新领取。已进入 reconciling 或终态的操作一律拒绝。
 */
export function requeueInterruptedOperationInTx(
  db: DatabaseSync,
  input: { project_id: string; operation_id: string },
): OperationRecord {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.operation_id, 'operation_id');
  const row = requireOperationRow(db, input.project_id, input.operation_id);
  const status = row.status as OperationStatus;
  if (status !== 'running') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `operation 当前状态 ${status} 不可作为中断作业重入队（仅 running 允许）`, {
      details: {
        reason: 'invalid_state',
        operation_id: row.operation_id,
        current_status: status,
        required_status: 'running',
      },
    });
  }
  const now = nowIso();
  db.prepare(
    `UPDATE operation
        SET status = 'accepted', lease_generation = lease_generation + 1, updated_at = ?
      WHERE project_id = ? AND operation_id = ?`,
  ).run(now, input.project_id, row.operation_id);
  return rowToRecord(requireOperationRow(db, input.project_id, input.operation_id));
}

/** resolveReconciliation 的输入。 */
export interface ResolveReconciliationInput {
  project_id: string;
  operation_id: string;
  /** 核对结论：终态之一。 */
  outcome: 'succeeded' | 'failed' | 'cancelled';
  /** 核对得到的结果回执；省略时登记为空。 */
  receipt?: Record<string, unknown>;
}

/** 事务内版本 resolveReconciliation（调用方须已处于写事务内）。 */
export function resolveReconciliationInTx(
  db: DatabaseSync,
  input: ResolveReconciliationInput,
  precomputedReceiptJson?: string | null,
): OperationRecord {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.operation_id, 'operation_id');
  if (input.outcome !== 'succeeded' && input.outcome !== 'failed' && input.outcome !== 'cancelled') {
    throw new Error(`outcome 必须是 'succeeded'、'failed' 或 'cancelled'，收到 ${String(input.outcome)}`);
  }
  const receiptJson =
    precomputedReceiptJson !== undefined
      ? precomputedReceiptJson
      : input.receipt === undefined
        ? null
        : canonicalJsonStringify(assertPlainObject(input.receipt, 'receipt'));

  const row = requireOperationRow(db, input.project_id, input.operation_id);
  const status = row.status as OperationStatus;
  if (status !== 'reconciling') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `operation 当前状态 ${status} 不是 reconciling，不可执行核对结论登记`, {
      details: {
        reason: 'invalid_state',
        operation_id: row.operation_id,
        current_status: status,
        required_status: 'reconciling',
      },
    });
  }
  db.prepare(
    `UPDATE operation SET status = ?, receipt = ?, updated_at = ?
      WHERE project_id = ? AND operation_id = ?`,
  ).run(input.outcome, receiptJson, nowIso(), input.project_id, row.operation_id);
  return rowToRecord(requireOperationRow(db, input.project_id, input.operation_id));
}

/**
 * 核对完成：reconciling → 终态 + receipt。这是 reconciling 的唯一出口（A24）。
 * 非 reconciling 状态一律拒绝（VALIDATION_BLOCKED，reason='invalid_state'）；
 * 核对结论为 cancelled 时不递增 generation（操作已终态，无在途回执可失效）。
 */
export async function resolveReconciliation(
  db: DatabaseSync,
  input: ResolveReconciliationInput,
): Promise<OperationRecord> {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.operation_id, 'operation_id');
  if (input.outcome !== 'succeeded' && input.outcome !== 'failed' && input.outcome !== 'cancelled') {
    throw new Error(`outcome 必须是 'succeeded'、'failed' 或 'cancelled'，收到 ${String(input.outcome)}`);
  }
  const receiptJson =
    input.receipt === undefined ? null : canonicalJsonStringify(assertPlainObject(input.receipt, 'receipt'));

  return withTransaction(db, () => resolveReconciliationInTx(db, input, receiptJson));
}

// ---------------------------------------------------------------------------
// 取消与 generation 提升（§7.4、§8.1）
// ---------------------------------------------------------------------------

/** cancelOperation 的输入。 */
export interface CancelOperationInput {
  project_id: string;
  operation_id: string;
}

/** 事务内版本 cancelOperation（调用方须已处于写事务内）。 */
export function cancelOperationInTx(db: DatabaseSync, input: CancelOperationInput): OperationRecord {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.operation_id, 'operation_id');
  const row = requireOperationRow(db, input.project_id, input.operation_id);
  const status = row.status as OperationStatus;
  if (isTerminalStatus(status)) {
    return rowToRecord(row);
  }
  db.prepare(
    `UPDATE operation SET status = 'cancelled', lease_generation = lease_generation + 1, updated_at = ?
      WHERE project_id = ? AND operation_id = ?`,
  ).run(nowIso(), input.project_id, row.operation_id);
  return rowToRecord(requireOperationRow(db, input.project_id, input.operation_id));
}

/**
 * 取消操作（§8.2 research.cancel 的操作账本侧）：非终态 → status='cancelled' 且
 * lease_generation+1（§8.1：取消时提升 generation，使迟到回执因失配被拒，A22）。
 * 已终态（含重复取消）幂等返回当前记录：不再递增 generation、不改动 receipt。
 */
export async function cancelOperation(db: DatabaseSync, input: CancelOperationInput): Promise<OperationRecord> {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.operation_id, 'operation_id');
  return withTransaction(db, () => cancelOperationInTx(db, input));
}

/** bumpGeneration 的输入：operation_id 与 idempotency_key 必须恰好提供其一。 */
export interface BumpGenerationInput {
  project_id: string;
  operation_id?: string;
  idempotency_key?: string;
}

/** bumpGeneration 的返回。 */
export interface BumpGenerationResult {
  operation_id: string;
  /** 提升后的 generation；终态操作未提升时为原值。 */
  lease_generation: number;
}

/** 事务内版本 bumpGeneration（调用方须已处于写事务内）。 */
export function bumpGenerationInTx(db: DatabaseSync, input: BumpGenerationInput): BumpGenerationResult {
  assertNonEmpty(input.project_id, 'project_id');
  const { operation_id: operationId, idempotency_key: idempotencyKey } = input;
  if ((operationId === undefined) === (idempotencyKey === undefined)) {
    throw new Error('bumpGeneration 必须恰好提供 operation_id 或 idempotency_key 之一');
  }

  let row: OperationRow | undefined;
  let lookup: string;
  if (operationId !== undefined) {
    assertNonEmpty(operationId, 'operation_id');
    lookup = `operation_id=${operationId}`;
    row = loadOperationRow(db, input.project_id, operationId);
  } else if (idempotencyKey !== undefined) {
    assertNonEmpty(idempotencyKey, 'idempotency_key');
    lookup = `idempotency_key=${idempotencyKey}`;
    row = db
      .prepare(`SELECT ${OPERATION_COLUMNS} FROM operation WHERE project_id = ? AND idempotency_key = ?`)
      .get(input.project_id, idempotencyKey) as OperationRow | undefined;
  } else {
    throw new Error('bumpGeneration 必须恰好提供 operation_id 或 idempotency_key 之一');
  }
  if (!row) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `operation 不存在：${lookup}`, {
      details: { reason: 'operation_not_found', project_id: input.project_id, lookup },
    });
  }
  if (isTerminalStatus(row.status as OperationStatus)) {
    return { operation_id: row.operation_id, lease_generation: Number(row.lease_generation) };
  }
  db.prepare(
    `UPDATE operation SET lease_generation = lease_generation + 1, updated_at = ?
      WHERE project_id = ? AND operation_id = ?`,
  ).run(nowIso(), input.project_id, row.operation_id);
  const updated = requireOperationRow(db, input.project_id, row.operation_id);
  return { operation_id: updated.operation_id, lease_generation: Number(updated.lease_generation) };
}

/**
 * 提升作业租约 generation（§8.1：用户修改资料范围、授权撤回时提升受影响作业
 * generation，使在途回执失效；与取消同为 generation 递增触发器）。
 *
 * 定位方式：operation_id 或 idempotency_key（项目内）恰好其一。终态操作不提升
 * （无在途回执可失效，幂等返回当前值）。非终态 → generation+1。
 */
export async function bumpGeneration(
  db: DatabaseSync,
  input: BumpGenerationInput,
): Promise<BumpGenerationResult> {
  assertNonEmpty(input.project_id, 'project_id');
  const { operation_id: operationId, idempotency_key: idempotencyKey } = input;
  if ((operationId === undefined) === (idempotencyKey === undefined)) {
    throw new Error('bumpGeneration 必须恰好提供 operation_id 或 idempotency_key 之一');
  }

  return withTransaction(db, () => bumpGenerationInTx(db, input));
}

// ---------------------------------------------------------------------------
// 查询与清理（§8.2 operation.inspect、§7.4 幂等键保留期）
// ---------------------------------------------------------------------------

/** inspectOperation 的输入。 */
export interface InspectOperationInput {
  project_id: string;
  operation_id: string;
}

/**
 * 查询操作状态（§8.2 operation.inspect）。只读，不开写事务。
 * 状态如实返回：accepted 就返回 accepted，不能显示成 completed（§8.1）。
 * 不存在 → VALIDATION_BLOCKED（reason='operation_not_found'）。
 */
export function inspectOperation(db: DatabaseSync, input: InspectOperationInput): OperationRecord {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.operation_id, 'operation_id');
  return rowToRecord(requireOperationRow(db, input.project_id, input.operation_id));
}

/** purgeExpiredIdempotencyKeys 的输入。 */
export interface PurgeExpiredIdempotencyKeysInput {
  project_id: string;
  /** 截止时间（ISO-8601）：删除 updated_at 严格早于该时刻且无 v2 引用存续的终态操作。 */
  before: string;
}

/**
 * 事务内版本 purgeExpiredIdempotencyKeys（调用方须已处于写事务内）。
 * N02 §6.4：自动检测 v2 引用表（task_operation / operation_attempt / task_checkpoint /
 * delivery_receipt），附加 NOT EXISTS 保护仍被引用的 operation 行不被删除，同时对 v1 库保持兼容。
 */
export function purgeExpiredIdempotencyKeysInTx(
  db: DatabaseSync,
  input: PurgeExpiredIdempotencyKeysInput,
): number {
  assertNonEmpty(input.project_id, 'project_id');
  assertIso8601Timestamp(input.before, 'before');

  const notExistsClauses: string[] = [];
  for (const table of V2_OPERATION_REFERENCING_TABLES) {
    if (tableExists(db, table)) {
      notExistsClauses.push(
        `AND NOT EXISTS (SELECT 1 FROM ${table} ref WHERE ref.project_id = operation.project_id AND ref.operation_id = operation.operation_id)`,
      );
    }
  }

  const sql = `DELETE FROM operation
    WHERE project_id = ?
      AND status IN ('succeeded', 'failed', 'cancelled')
      AND updated_at < ?
      ${notExistsClauses.join('\n      ')}`;

  const result = db.prepare(sql).run(input.project_id, input.before);
  return Number(result.changes);
}

/**
 * 清理过期幂等键（§7.4：幂等键保留期至少覆盖任务及可重试窗口；N02 §6.4：排除仍被
 * task_operation / operation_attempt / task_checkpoint / delivery_receipt 引用的记录）。
 * 只删终态（succeeded / failed / cancelled）；accepted / running / reconciling 一律
 * 保留，无论多旧。返回删除行数。
 */
export async function purgeExpiredIdempotencyKeys(
  db: DatabaseSync,
  input: PurgeExpiredIdempotencyKeysInput,
): Promise<number> {
  assertNonEmpty(input.project_id, 'project_id');
  assertIso8601Timestamp(input.before, 'before');
  return withTransaction(db, () => purgeExpiredIdempotencyKeysInTx(db, input));
}
