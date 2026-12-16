// N04 单进程独占调度器、派发登记、T2 原子提交、结果核对与重启恢复（docs/contracts/research-loop.md §1–§5）。
//
// 核心不变量：
//   - G1 独占调度权（D-N02 / next-stage §8）：基于独占锁文件 + 真实 OS 进程存活校验，
//     绝不仅凭超时假设旧进程死亡；
//   - 外部调用严格位于写事务之外：先短事务登记 attempt + 预算预留 + dispatched_at，
//     事务提交后才执行外部获取/解析；
//   - T2 短事务内一次原子校验 policy_epoch、grants、lease_generation、attempt/fingerprint、
//     task/spec/control_revision 与结果对象可见性，并与业务写入/回执/预算结算/检查点同提交；
//   - 外部结果不明（E05-A / E07）进入 reconciling + held_unknown，绝不自动重放、绝不释放未结算预算；
//   - 取消或规格修订后（E06），旧代次迟到回执被 REVISION_CONFLICT(lease_generation_mismatch) 拒绝，
//     已取消任务的外部核对仅用于费用结算与审计，不推进任务。

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { putContentObject } from '../content.ts';
import {
  BUDGET_EXHAUSTED,
  PARSE_QUALITY_LOW,
  RESULT_UNKNOWN,
  REVISION_CONFLICT,
  ResearchCoreError,
  VALIDATION_BLOCKED,
} from '../errors.ts';
import {
  bumpGenerationInTx,
  claimLeaseInTx,
  inspectOperation,
  markReconcilingInTx,
  markRunningInTx,
  requeueInterruptedOperationInTx,
  resolveReconciliationInTx,
  submitResultInTx,
} from '../operations.ts';
import {
  assertContentObjectVisible,
  MEDIA_TYPE_ATTEMPT_RESULT,
  putCanonicalJsonObject,
  readCanonicalJsonObject,
} from '../persistence/canonical-objects.ts';
import {
  addCorpusMemberInTx,
  aggregateTaskBudgetUsage,
  appendTaskCheckpointRow,
  checkTaskBudgetAvailability,
  computeRequestFingerprint,
  isTerminalTaskStatus,
  listTaskOperationsByTask,
  loadLatestOperationAttemptRow,
  loadOperationAttemptRow,
  loadTaskOperationRow,
  loadTaskRow,
  loadTaskSpecRevisionRow,
  normalizeBudgetTotals,
  updateOperationAttemptRow,
  updateTaskStatusAndControlInTx,
  zeroBudgetTotals,
  insertOperationAttemptRow,
  type BudgetAvailabilityResult,
  type BudgetTotals,
  type JoinedTaskOperationRecord,
  type OperationAttemptRow,
  type OperationAttemptSideEffectClass,
  type TaskBudgetUsageSummary,
  type TaskOperationRow,
  type TaskRow,
  type TaskStatus,
} from '../persistence/repositories.ts';
import {
  registerIngestedSourceInTx,
  validateIngestSourceInput,
  type IngestBlockInput,
  type IngestSourceInput,
  type IngestSourceResult,
} from '../sources.ts';
import { withTransaction } from '../storage.ts';
import type { OperationRecord, OperationStatus } from '../types.ts';
import {
  requireGrant,
  requireNonModelPrincipal,
  verifyContextAgainstProject,
  type GrantAction,
  type RequestContext,
} from './context.ts';
import {
  inspectTaskRecoveryMaterials,
  type NormalizedSourceIngestIntent,
} from './operations.ts';
import type { TaskSpec } from './tasks.ts';

// ---------------------------------------------------------------------------
// 公共类型定义
// ---------------------------------------------------------------------------

export interface RunnerOwnershipRecord {
  runner_id: string;
  pid: number;
  acquired_at: string;
}

export interface SingleProcessRunnerOptions {
  /** 独占调度锁文件路径（建议位于项目数据目录或 objectsRoot 下）。 */
  lockFilePath: string;
  /** 可选自定义执行者 ID（默认自动生成 runner_<uuid>）。 */
  runnerId?: string;
}

export interface ClaimAndMarkDispatchedParams {
  db: DatabaseSync;
  objectsRoot: string;
  context: RequestContext;
  operation_id: string;
  side_effect_class: OperationAttemptSideEffectClass;
  /** 领取前执行权限检查所需动作（默认 'write'；source.ingest 传 'ingest'）。 */
  required_action?: GrantAction;
  /** 本次尝试预留的预算（五维均为非负安全整数）。 */
  budget_reserve?: Partial<BudgetTotals>;
  /** 外部调用必须为 true；确定性步骤默认 false。 */
  mark_dispatched?: boolean;
  external_request_id?: string | null;
  note?: string;
}

export interface ClaimedAttemptLease {
  project_id: string;
  task_id: string;
  operation_id: string;
  attempt: number;
  lease_generation: number;
  control_revision: number;
  input_spec_revision: number;
  policy_epoch: string;
  intent_hash: string;
  request_fingerprint: string;
  side_effect_class: OperationAttemptSideEffectClass;
  dispatched_at: string | null;
  external_request_id: string | null;
  budget_reserved: BudgetTotals;
}

export interface AttemptResultEnvelope<T = Record<string, unknown>> {
  schema_version: '1.0';
  operation_id: string;
  attempt: number;
  generation: number;
  request_fingerprint: string;
  payload: T;
}

export interface CommitBusinessTxContext {
  db: DatabaseSync;
  now: string;
  task: TaskRow;
  taskOp: TaskOperationRow;
  currentSpec: TaskSpec;
}

export interface CommitBusinessTxResult {
  receipt?: Record<string, unknown>;
  output_refs?: Record<string, unknown>;
  next_task_status?: TaskStatus;
}

export interface CommitOperationResultParams {
  db: DatabaseSync;
  objectsRoot: string;
  context: RequestContext;
  lease: Pick<
    ClaimedAttemptLease,
    | 'operation_id'
    | 'attempt'
    | 'lease_generation'
    | 'control_revision'
    | 'input_spec_revision'
    | 'request_fingerprint'
  >;
  outcome: 'succeeded' | 'failed';
  receipt?: Record<string, unknown>;
  budget_settled?: Partial<BudgetTotals>;
  result_object_id?: string;
  result_hash?: string;
  external_request_id?: string | null;
  output_refs?: Record<string, unknown>;
  failure_reason_code?: string;
  next_task_status?: TaskStatus;
  note?: string;
  /** 仅 outcome='succeeded' 时在 T2 同一短事务内执行的业务提交回调。 */
  commitBusinessInTx?: (txCtx: CommitBusinessTxContext) => CommitBusinessTxResult | void;
}

export interface CommitOperationResultOutput {
  operation: OperationRecord;
  attempt: OperationAttemptRow;
  task_status: TaskStatus;
  checkpoint_revision?: number;
  receipt?: Record<string, unknown>;
}

export interface ReconcileOperationAttemptParams {
  db: DatabaseSync;
  objectsRoot: string;
  context: RequestContext;
  operation_id: string;
  attempt: number;
  outcome: 'succeeded' | 'failed' | 'cancelled';
  budget_settled?: Partial<BudgetTotals>;
  receipt?: Record<string, unknown>;
  result_object_id?: string;
  result_hash?: string;
  external_request_id?: string | null;
  output_refs?: Record<string, unknown>;
  failure_reason_code?: string;
  next_task_status?: TaskStatus;
  note?: string;
  /** 仅活跃任务且 outcome='succeeded' 时在核对提交同一短事务内执行的业务提交回调。 */
  commitBusinessInTx?: (txCtx: CommitBusinessTxContext) => CommitBusinessTxResult | void;
}

export interface ReconcileOperationAttemptOutput {
  mode: 'reconciled' | 'post_cancel_settlement';
  operation_status: OperationStatus;
  task_status: TaskStatus;
  attempt_status: OperationAttemptRow['status'];
  budget_state: OperationAttemptRow['budget_state'];
  checkpoint_revision?: number;
  receipt?: Record<string, unknown>;
}

export type RestartRecoveryDecision =
  | 'resumable'
  | 'reconciling'
  | 'paused'
  | 'waiting'
  | 'terminal'
  | 'budget_exhausted'
  | 'missing_recovery_material';

export interface RestartRecoveryReport {
  task_id: string;
  decision: RestartRecoveryDecision;
  task_status: TaskStatus;
  control_revision: number;
  spec_revision: number;
  resumable_operation_ids: string[];
  ready_to_commit_operation_ids: string[];
  reconciling_operation_ids: string[];
  stale_operation_ids: string[];
  missing_recovery_material: string[];
  budget_usage: TaskBudgetUsageSummary;
  display_status?: '等待核对';
  reason_code?: string;
}

export interface IngestProviderOutput {
  canonical_uri: string;
  bytes: Uint8Array;
  media_type: string;
  parser_build: string;
  normalizer_version: string;
  config_hash: string;
  quality: number;
  blocks: IngestBlockInput[];
  origin_type?: string;
  publisher?: string | null;
  upstream_source_id?: string | null;
  effective_uri?: string;
  observed_at?: string;
  response_metadata?: Record<string, unknown>;
  version_label?: string;
  external_request_id?: string | null;
  usage?: Partial<BudgetTotals>;
}

export interface SourceIngestProvider {
  fetchAndParse(
    intent: NormalizedSourceIngestIntent,
    signal: AbortSignal,
  ): Promise<IngestProviderOutput>;
}

export interface ExecuteSourceIngestParams {
  db: DatabaseSync;
  objectsRoot: string;
  context: RequestContext;
  operation_id: string;
  provider: SourceIngestProvider;
  side_effect_class?: OperationAttemptSideEffectClass;
  budget_reserve?: Partial<BudgetTotals>;
  external_request_id?: string | null;
  /** 仅用于故障注入测试（E05-A）：在派发登记提交后、调用 provider 前触发。 */
  onAfterDispatchBeforeCall?: (lease: ClaimedAttemptLease) => Promise<void> | void;
  /** 仅用于故障注入测试（E05-B）：在 T2 原子提交后、向调用方返回响应前触发。 */
  onAfterT2CommitBeforeResponse?: (
    result: IngestSourceResult,
    commit: CommitOperationResultOutput,
  ) => Promise<void> | void;
}

export interface ExecuteSourceIngestOutput {
  operation_id: string;
  attempt: number;
  lease_generation: number;
  checkpoint_revision?: number;
  result: IngestSourceResult;
}

// ---------------------------------------------------------------------------
// 内部工具函数
// ---------------------------------------------------------------------------

/** 核验给定 OS PID 是否仍存活：仅 ESRCH 视为确认死亡；EPERM/无错均视为存活。 */
function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ESRCH';
  }
}

function readLockFile(lockFilePath: string): RunnerOwnershipRecord | null {
  try {
    const text = fs.readFileSync(lockFilePath, 'utf8');
    const parsed = JSON.parse(text) as Partial<RunnerOwnershipRecord>;
    if (
      typeof parsed.runner_id === 'string' &&
      typeof parsed.pid === 'number' &&
      typeof parsed.acquired_at === 'string'
    ) {
      return {
        runner_id: parsed.runner_id,
        pid: parsed.pid,
        acquired_at: parsed.acquired_at,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writeExclusiveLockFile(lockFilePath: string, record: RunnerOwnershipRecord): void {
  fs.mkdirSync(path.dirname(lockFilePath), { recursive: true });
  const fd = fs.openSync(lockFilePath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(record), 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function verifyBoundAttemptResultObject(
  db: DatabaseSync,
  objectsRoot: string,
  projectId: string,
  objectId: string,
  expectedHash: string,
  expectedFingerprint: string,
): AttemptResultEnvelope {
  const envelope = readCanonicalJsonObject<AttemptResultEnvelope>(
    db,
    objectsRoot,
    projectId,
    objectId,
    expectedHash,
  );
  if (
    !envelope ||
    typeof envelope !== 'object' ||
    envelope.request_fingerprint !== expectedFingerprint
  ) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      '结果对象的 request_fingerprint 与当前尝试不匹配，拒绝提交（N02 §3）',
      {
        details: {
          reason: 'result_fingerprint_mismatch',
          object_id: objectId,
        },
      },
    );
  }
  return envelope;
}

function subtractBudgetReservation(
  usage: TaskBudgetUsageSummary,
  reserved: BudgetTotals,
): TaskBudgetUsageSummary {
  const adjustedReserved: BudgetTotals = {
    model_calls: Math.max(0, usage.reserved_or_held_unknown.model_calls - reserved.model_calls),
    input_tokens: Math.max(0, usage.reserved_or_held_unknown.input_tokens - reserved.input_tokens),
    output_tokens: Math.max(
      0,
      usage.reserved_or_held_unknown.output_tokens - reserved.output_tokens,
    ),
    source_count: Math.max(0, usage.reserved_or_held_unknown.source_count - reserved.source_count),
    source_bytes: Math.max(0, usage.reserved_or_held_unknown.source_bytes - reserved.source_bytes),
  };
  return {
    settled: usage.settled,
    reserved_or_held_unknown: adjustedReserved,
    total_committed: {
      model_calls: usage.settled.model_calls + adjustedReserved.model_calls,
      input_tokens: usage.settled.input_tokens + adjustedReserved.input_tokens,
      output_tokens: usage.settled.output_tokens + adjustedReserved.output_tokens,
      source_count: usage.settled.source_count + adjustedReserved.source_count,
      source_bytes: usage.settled.source_bytes + adjustedReserved.source_bytes,
    },
  };
}

// ---------------------------------------------------------------------------
// SingleProcessRunner 实现
// ---------------------------------------------------------------------------

export class SingleProcessRunner {
  readonly runnerId: string;
  readonly lockFilePath: string;
  private owned = false;
  private readonly activeAbortControllers = new Map<string, AbortController>();

  constructor(options: SingleProcessRunnerOptions) {
    if (typeof options.lockFilePath !== 'string' || options.lockFilePath.length === 0) {
      throw new Error('lockFilePath 必须是非空字符串');
    }
    this.lockFilePath = path.resolve(options.lockFilePath);
    this.runnerId = options.runnerId ?? `runner_${randomUUID()}`;
  }

  /**
   * 申请单进程独占调度权（D-N02 / next-stage §8）：
   *   - 通过 wx 原子创建锁文件；
   *   - 若锁文件已存在，仅当其记录的 PID 经 OS 核验确认已退出（ESRCH）后才允许接管，
   *     绝不仅凭超时抢占存活进程所有权。
   */
  acquireOwnership(): RunnerOwnershipRecord {
    const record: RunnerOwnershipRecord = {
      runner_id: this.runnerId,
      pid: process.pid,
      acquired_at: new Date().toISOString(),
    };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        writeExclusiveLockFile(this.lockFilePath, record);
        this.owned = true;
        return record;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') {
          throw error;
        }
        const existing = readLockFile(this.lockFilePath);
        if (existing && existing.runner_id === this.runnerId && existing.pid === process.pid) {
          this.owned = true;
          return existing;
        }
        if (existing && existing.pid === process.pid) {
          throw new ResearchCoreError(
            VALIDATION_BLOCKED,
            '当前进程内已有另一调度器实例持有独占调度权',
            {
              details: {
                reason: 'scheduler_ownership_held',
                owner_runner_id: existing.runner_id,
                owner_pid: existing.pid,
              },
            },
          );
        }
        if (existing && isProcessAlive(existing.pid)) {
          throw new ResearchCoreError(
            VALIDATION_BLOCKED,
            '独占调度权仍由存活进程持有，禁止在原进程未退出前接管（N02 §3）',
            {
              details: {
                reason: 'scheduler_ownership_held',
                owner_runner_id: existing.runner_id,
                owner_pid: existing.pid,
              },
            },
          );
        }
        // 原进程已确认退出（ESRCH）或锁文件损坏：仅当内容仍未变化时清理过期锁并重试一次。
        try {
          const confirm = readLockFile(this.lockFilePath);
          if (
            !confirm ||
            (existing && confirm.runner_id === existing.runner_id && confirm.pid === existing.pid)
          ) {
            fs.unlinkSync(this.lockFilePath);
          }
        } catch (unlinkErr) {
          if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw unlinkErr;
          }
        }
      }
    }

    throw new ResearchCoreError(VALIDATION_BLOCKED, '无法获取独占调度权，请确认无其他执行进程', {
      details: { reason: 'scheduler_ownership_held' },
    });
  }

  /** 释放当前实例持有的独占调度权并中止本实例仍在追踪的取消信号。 */
  releaseOwnership(): void {
    for (const controller of this.activeAbortControllers.values()) {
      controller.abort('runner_released');
    }
    this.activeAbortControllers.clear();

    if (!this.owned) {
      return;
    }
    try {
      const existing = readLockFile(this.lockFilePath);
      if (existing && existing.runner_id === this.runnerId && existing.pid === process.pid) {
        fs.unlinkSync(this.lockFilePath);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    } finally {
      this.owned = false;
    }
  }

  isOwned(): boolean {
    if (!this.owned) {
      return false;
    }
    const existing = readLockFile(this.lockFilePath);
    return (
      existing !== null &&
      existing.runner_id === this.runnerId &&
      existing.pid === process.pid
    );
  }

  assertOwnership(): void {
    if (!this.isOwned()) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        '当前执行者未持有独占调度权，拒绝派发或恢复（D-N02 / N02 §3）',
        {
          details: { reason: 'scheduler_ownership_required', runner_id: this.runnerId },
        },
      );
    }
  }

  /** research.cancel 提交后调用：向进程内正在执行的受影响操作发出中止信号。 */
  notifyCancelled(operationIds: readonly string[]): void {
    for (const operationId of operationIds) {
      const controller = this.activeAbortControllers.get(operationId);
      if (controller && !controller.signal.aborted) {
        controller.abort('task_cancelled');
      }
    }
  }

  registerOperationSignal(operationId: string): { signal: AbortSignal; cleanup: () => void } {
    const controller = new AbortController();
    this.activeAbortControllers.set(operationId, controller);
    return {
      signal: controller.signal,
      cleanup: () => {
        if (this.activeAbortControllers.get(operationId) === controller) {
          this.activeAbortControllers.delete(operationId);
        }
      },
    };
  }

  /**
   * 领取租约、预留预算并登记派发标记（N02 §3「领取与派发登记」短事务）。
   * 若预算耗尽或墙钟截止时间已过，先原子落盘 task=Paused + BUDGET_EXHAUSTED 阻塞检查点，
   * 事务提交后再抛出 BUDGET_EXHAUSTED（E12：用户可见已用与剩余范围，且零新派发）。
   */
  async claimAndMarkDispatched(
    params: ClaimAndMarkDispatchedParams,
  ): Promise<ClaimedAttemptLease> {
    this.assertOwnership();
    const { db, objectsRoot } = params;
    const { context } = verifyContextAgainstProject(db, params.context);
    const budgetReserve = normalizeBudgetTotals(params.budget_reserve, 'budget_reserve');
    const shouldMarkDispatched =
      params.mark_dispatched ?? params.side_effect_class === 'external_side_effect';
    if (params.side_effect_class === 'external_side_effect' && !shouldMarkDispatched) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        'external_side_effect 尝试必须在调用前于同一短事务登记 dispatched_at 派发标记（N02 §3）',
        {
          details: { reason: 'dispatch_marker_required', operation_id: params.operation_id },
        },
      );
    }

    const txResult = await withTransaction<
      | { kind: 'claimed'; lease: ClaimedAttemptLease }
      | { kind: 'budget_exhausted'; availability: BudgetAvailabilityResult; task_id: string }
    >(db, () => {
      const { project } = verifyContextAgainstProject(db, context);
      const op = inspectOperation(db, {
        project_id: context.project_id,
        operation_id: params.operation_id,
      });
      if (op.status !== 'accepted' && op.status !== 'failed') {
        throw new ResearchCoreError(
          VALIDATION_BLOCKED,
          `operation 当前状态 ${op.status} 不可领取新尝试`,
          {
            details: {
              reason: 'invalid_state',
              operation_id: op.operation_id,
              current_status: op.status,
              claimable_statuses: ['accepted', 'failed'],
            },
          },
        );
      }

      const taskOp = loadTaskOperationRow(db, context.project_id, op.operation_id);
      if (!taskOp) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '操作缺少 task_operation 归属记录', {
          details: { reason: 'missing_recovery_material', operation_id: op.operation_id },
        });
      }

      const requiredAction: GrantAction =
        params.required_action ?? (taskOp.stage === 'ingest' ? 'ingest' : 'write');
      requireGrant(context, 'task', taskOp.task_id, requiredAction);
      requireGrant(context, 'task', taskOp.task_id, 'read');

      const task = loadTaskRow(db, context.project_id, taskOp.task_id);
      if (!task) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
          details: { reason: 'task_not_found', task_id: taskOp.task_id },
        });
      }
      if (isTerminalTaskStatus(task.status)) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, `终态任务（${task.status}）禁止派发新尝试`, {
          details: { reason: 'task_already_terminal', task_id: task.task_id, status: task.status },
        });
      }
      if (task.status === 'Paused' || task.status === 'Waiting' || task.status === 'Reconciling') {
        throw new ResearchCoreError(
          VALIDATION_BLOCKED,
          `任务处于 ${task.status}，停止派发直至核对或显式恢复`,
          {
            details: { reason: 'task_not_dispatchable', task_id: task.task_id, status: task.status },
          },
        );
      }
      if (task.spec_revision !== taskOp.input_spec_revision) {
        throw new ResearchCoreError(
          REVISION_CONFLICT,
          '任务规格已推进，旧规格操作不可继续派发（请按新规格发起）',
          {
            details: {
              reason: 'spec_revision_mismatch',
              task_id: task.task_id,
              operation_spec_revision: taskOp.input_spec_revision,
              current_spec_revision: task.spec_revision,
            },
          },
        );
      }

      const specRow = loadTaskSpecRevisionRow(db, context.project_id, task.task_id, task.spec_revision);
      if (!specRow) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务缺少当前规格材料，无法派发', {
          details: { reason: 'missing_recovery_material', task_id: task.task_id },
        });
      }
      const currentSpec = readCanonicalJsonObject<TaskSpec>(
        db,
        objectsRoot,
        context.project_id,
        specRow.spec_object_id,
        specRow.spec_hash,
      );
      for (const corpusId of currentSpec.corpus_ids) {
        requireGrant(context, 'corpus', corpusId, 'read');
      }

      const now = new Date().toISOString();
      const usage = aggregateTaskBudgetUsage(db, context.project_id, task.task_id);
      const avail = checkTaskBudgetAvailability(currentSpec.budget, usage, budgetReserve, now);
      if (!avail.ok) {
        updateTaskStatusAndControlInTx(db, context.project_id, task.task_id, { status: 'Paused' });
        appendTaskCheckpointRow(db, {
          project_id: context.project_id,
          task_id: task.task_id,
          stage: taskOp.stage,
          step_id: taskOp.step_id,
          kind: 'blocked',
          input_spec_revision: task.spec_revision,
          control_revision: task.control_revision,
          policy_epoch: project.policy_epoch,
          operation_id: op.operation_id,
          output_refs: {
            deadline_exceeded: avail.deadline_exceeded,
            exceeded_dimensions: avail.exceeded_dimensions,
            remaining: avail.remaining,
            requested: avail.requested,
          },
          budget_snapshot: usage as unknown as Record<string, unknown>,
          reason_code: 'BUDGET_EXHAUSTED',
          created_at: now,
        });
        return { kind: 'budget_exhausted', availability: avail, task_id: task.task_id };
      }

      const lease = claimLeaseInTx(db, {
        project_id: context.project_id,
        operation_id: op.operation_id,
      });
      markRunningInTx(db, {
        project_id: context.project_id,
        operation_id: op.operation_id,
      });

      const requestFingerprint = computeRequestFingerprint({
        project_id: context.project_id,
        operation_id: op.operation_id,
        attempt: lease.attempt,
        generation: lease.lease_generation,
        intent_hash: op.intent_hash,
      });
      const dispatchedAt = shouldMarkDispatched ? now : null;
      insertOperationAttemptRow(db, {
        project_id: context.project_id,
        operation_id: op.operation_id,
        attempt: lease.attempt,
        generation: lease.lease_generation,
        control_revision: task.control_revision,
        policy_epoch: project.policy_epoch,
        request_fingerprint: requestFingerprint,
        side_effect_class: params.side_effect_class,
        dispatched_at: dispatchedAt,
        external_request_id: params.external_request_id ?? null,
        result_object_id: null,
        result_hash: null,
        budget_reserved: budgetReserve,
        budget_settled: null,
        budget_state: 'reserved',
        status: 'running',
        note: params.note ?? null,
        created_at: now,
        updated_at: now,
      });

      if (task.status === 'Planned') {
        updateTaskStatusAndControlInTx(db, context.project_id, task.task_id, {
          status: taskOp.stage === 'validate' ? 'Checking' : 'Running',
        });
      }

      return {
        kind: 'claimed',
        lease: {
          project_id: context.project_id,
          task_id: task.task_id,
          operation_id: op.operation_id,
          attempt: lease.attempt,
          lease_generation: lease.lease_generation,
          control_revision: task.control_revision,
          input_spec_revision: task.spec_revision,
          policy_epoch: project.policy_epoch,
          intent_hash: op.intent_hash,
          request_fingerprint: requestFingerprint,
          side_effect_class: params.side_effect_class,
          dispatched_at: dispatchedAt,
          external_request_id: params.external_request_id ?? null,
          budget_reserved: budgetReserve,
        },
      };
    });

    if (txResult.kind === 'budget_exhausted') {
      const avail = txResult.availability;
      throw new ResearchCoreError(
        BUDGET_EXHAUSTED,
        avail.deadline_exceeded
          ? '已超过任务墙钟截止时间，停止派发并暂停任务（E12）'
          : '任务预算不足，停止派发并暂停任务（E12）',
        {
          details: {
            reason: avail.deadline_exceeded ? 'deadline_exceeded' : 'budget_limit_exceeded',
            task_id: txResult.task_id,
            exceeded_dimensions: avail.exceeded_dimensions,
            usage: avail.usage,
            limits: avail.limits,
            remaining: avail.remaining,
            requested: avail.requested,
          },
        },
      );
    }

    return txResult.lease;
  }

  /**
   * 事务外写入与 request_fingerprint 绑定的不可变尝试结果对象，再以短事务挂接到 operation_attempt
   *（供 T2 与崩溃重启恢复核验，N02 §3 / §4 第 5 行）。
   */
  async attachAttemptResultObject<T = Record<string, unknown>>(params: {
    db: DatabaseSync;
    objectsRoot: string;
    context: RequestContext;
    lease: Pick<
      ClaimedAttemptLease,
      'operation_id' | 'attempt' | 'lease_generation' | 'request_fingerprint'
    >;
    payload: T;
    external_request_id?: string | null;
  }): Promise<{ result_object_id: string; result_hash: string }> {
    const { db, objectsRoot, lease } = params;
    const { context } = verifyContextAgainstProject(db, params.context);

    const envelope: AttemptResultEnvelope<T> = {
      schema_version: '1.0',
      operation_id: lease.operation_id,
      attempt: lease.attempt,
      generation: lease.lease_generation,
      request_fingerprint: lease.request_fingerprint,
      payload: params.payload,
    };
    const stored = await putCanonicalJsonObject(
      db,
      objectsRoot,
      context.project_id,
      envelope,
      MEDIA_TYPE_ATTEMPT_RESULT,
    );

    await withTransaction(db, () => {
      verifyContextAgainstProject(db, context);
      const op = inspectOperation(db, {
        project_id: context.project_id,
        operation_id: lease.operation_id,
      });
      if (op.lease_generation !== lease.lease_generation) {
        throw new ResearchCoreError(
          REVISION_CONFLICT,
          '尝试结果绑定时 lease_generation 已失效（A22）',
          {
            details: {
              reason: 'lease_generation_mismatch',
              operation_id: op.operation_id,
              current_lease_generation: op.lease_generation,
              provided_lease_generation: lease.lease_generation,
            },
          },
        );
      }
      const attemptRow = loadOperationAttemptRow(
        db,
        context.project_id,
        lease.operation_id,
        lease.attempt,
      );
      if (
        !attemptRow ||
        attemptRow.status !== 'running' ||
        attemptRow.request_fingerprint !== lease.request_fingerprint
      ) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '对应 running 尝试不存在或指纹失配', {
          details: { reason: 'attempt_mismatch', operation_id: lease.operation_id, attempt: lease.attempt },
        });
      }
      assertContentObjectVisible(db, context.project_id, stored.object_id, stored.sha256);
      updateOperationAttemptRow(db, context.project_id, lease.operation_id, lease.attempt, {
        result_object_id: stored.object_id,
        result_hash: stored.sha256,
        ...(params.external_request_id !== undefined
          ? { external_request_id: params.external_request_id }
          : {}),
        updated_at: new Date().toISOString(),
      });
    });

    return { result_object_id: stored.object_id, result_hash: stored.sha256 };
  }

  /**
   * 外部结果不明（RESULT_UNKNOWN，E07）短事务登记：
   *   - operation: running → reconciling；
   *   - attempt: status='reconciling'、budget_state='held_unknown'（保留未结算预算占用）；
   *   - task: status='Reconciling' + blocked(RESULT_UNKNOWN) 检查点。
   * 若在外部调用期间任务已被取消（generation 变化），则绝不覆盖 cancelled 操作，仅保留
   * 已派发外部尝试的 held_unknown 占用供后续审计结算。
   */
  async markAttemptReconciling(params: {
    db: DatabaseSync;
    context: RequestContext;
    lease: Pick<ClaimedAttemptLease, 'operation_id' | 'attempt' | 'lease_generation'>;
    external_request_id?: string | null;
    note?: string;
  }): Promise<{ operation_status: OperationStatus; task_status: TaskStatus; held_unknown: boolean }> {
    const { db, lease } = params;
    const { context } = verifyContextAgainstProject(db, params.context);

    return withTransaction(db, () => {
      const { project } = verifyContextAgainstProject(db, context);
      const op = inspectOperation(db, {
        project_id: context.project_id,
        operation_id: lease.operation_id,
      });
      const taskOp = loadTaskOperationRow(db, context.project_id, op.operation_id);
      if (!taskOp) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '操作缺少 task_operation 归属记录', {
          details: { reason: 'missing_recovery_material', operation_id: op.operation_id },
        });
      }
      const task = loadTaskRow(db, context.project_id, taskOp.task_id);
      if (!task) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
          details: { reason: 'task_not_found', task_id: taskOp.task_id },
        });
      }
      const attemptRow = loadOperationAttemptRow(
        db,
        context.project_id,
        lease.operation_id,
        lease.attempt,
      );
      if (!attemptRow) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '目标操作尝试不存在', {
          details: { reason: 'attempt_not_found', operation_id: lease.operation_id, attempt: lease.attempt },
        });
      }

      const now = new Date().toISOString();
      const note = params.note ?? 'external_result_unknown';

      if (op.lease_generation !== lease.lease_generation || op.status === 'cancelled') {
        if (attemptRow.side_effect_class === 'external_side_effect' && attemptRow.dispatched_at !== null) {
          updateOperationAttemptRow(db, context.project_id, op.operation_id, lease.attempt, {
            status: 'reconciling',
            budget_state: 'held_unknown',
            ...(params.external_request_id !== undefined
              ? { external_request_id: params.external_request_id }
              : {}),
            note,
            updated_at: now,
          });
          return { operation_status: op.status, task_status: task.status, held_unknown: true };
        }
        return { operation_status: op.status, task_status: task.status, held_unknown: false };
      }

      if (op.status === 'running') {
        markReconcilingInTx(db, {
          project_id: context.project_id,
          operation_id: op.operation_id,
          note,
        });
      }
      updateOperationAttemptRow(db, context.project_id, op.operation_id, lease.attempt, {
        status: 'reconciling',
        budget_state: 'held_unknown',
        ...(params.external_request_id !== undefined
          ? { external_request_id: params.external_request_id }
          : {}),
        note,
        updated_at: now,
      });
      const updatedTask =
        task.status === 'Reconciling'
          ? task
          : updateTaskStatusAndControlInTx(db, context.project_id, task.task_id, {
              status: 'Reconciling',
            });
      const usage = aggregateTaskBudgetUsage(db, context.project_id, task.task_id);
      appendTaskCheckpointRow(db, {
        project_id: context.project_id,
        task_id: task.task_id,
        stage: taskOp.stage,
        step_id: taskOp.step_id,
        kind: 'blocked',
        input_spec_revision: task.spec_revision,
        control_revision: updatedTask.control_revision,
        policy_epoch: project.policy_epoch,
        operation_id: op.operation_id,
        output_refs: {
          operation_id: op.operation_id,
          attempt: lease.attempt,
          display_status: '等待核对',
        },
        budget_snapshot: usage as unknown as Record<string, unknown>,
        reason_code: 'RESULT_UNKNOWN',
        created_at: now,
      });

      return {
        operation_status: 'reconciling',
        task_status: updatedTask.status,
        held_unknown: true,
      };
    });
  }

  /**
   * T2 原子结果提交短事务（N02 §3、E05-B、E06）：
   *   1. 核对实时 policy_epoch、lease_generation（A22 迟到回执拒绝）、attempt 与 request_fingerprint；
   *   2. 核对操作处于 running（reconciling 绝不经本入口，A24）、任务非终态、spec_revision 与
   *      control_revision 一致、当前授权有效；
   *   3. 如提供结果对象，核对其 visible 状态、sha256 与 request_fingerprint；
   *   4. 在同一短事务内提交业务写入（commitBusinessInTx）、operation(succeeded|failed)+receipt、
   *      operation_attempt 预算结算、检查点（仅 succeeded 追加 committed）与任务状态。
   *   任一检查失败整笔回滚，杜绝“操作成功但业务结果不存在”。
   */
  async commitOperationResult(
    params: CommitOperationResultParams,
  ): Promise<CommitOperationResultOutput> {
    const { db, objectsRoot, lease } = params;
    const { context } = verifyContextAgainstProject(db, params.context);
    const settledBudget = normalizeBudgetTotals(params.budget_settled, 'budget_settled');

    return withTransaction(db, () => {
      const { project } = verifyContextAgainstProject(db, context);
      const op = inspectOperation(db, {
        project_id: context.project_id,
        operation_id: lease.operation_id,
      });

      // A22 / E06：首先核对 lease_generation，阻止取消/修订后的旧 worker 迟到回执。
      if (op.lease_generation !== lease.lease_generation) {
        throw new ResearchCoreError(
          REVISION_CONFLICT,
          '回执携带的 lease_generation 与当前作业租约不一致，拒绝提交（迟到回执，A22/E06）',
          {
            details: {
              reason: 'lease_generation_mismatch',
              operation_id: op.operation_id,
              current_lease_generation: op.lease_generation,
              provided_lease_generation: lease.lease_generation,
              current_status: op.status,
            },
          },
        );
      }
      if (op.status !== 'running') {
        throw new ResearchCoreError(
          VALIDATION_BLOCKED,
          `operation 当前状态 ${op.status} 不可经 T2 commitOperationResult 提交（reconciling 须经核对路径）`,
          {
            details: {
              reason: 'invalid_state',
              operation_id: op.operation_id,
              current_status: op.status,
              required_status: 'running',
            },
          },
        );
      }

      const taskOp = loadTaskOperationRow(db, context.project_id, op.operation_id);
      if (!taskOp) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '操作缺少 task_operation 归属记录', {
          details: { reason: 'missing_recovery_material', operation_id: op.operation_id },
        });
      }
      const attemptRow = loadOperationAttemptRow(
        db,
        context.project_id,
        op.operation_id,
        lease.attempt,
      );
      if (
        !attemptRow ||
        attemptRow.attempt !== op.attempt ||
        attemptRow.generation !== lease.lease_generation ||
        attemptRow.request_fingerprint !== lease.request_fingerprint ||
        attemptRow.status !== 'running'
      ) {
        throw new ResearchCoreError(
          REVISION_CONFLICT,
          '尝试序号、代次或请求指纹与当前活动尝试不一致，拒绝提交',
          {
            details: {
              reason: 'attempt_mismatch',
              operation_id: op.operation_id,
              provided_attempt: lease.attempt,
              current_attempt: op.attempt,
            },
          },
        );
      }

      const task = loadTaskRow(db, context.project_id, taskOp.task_id);
      if (!task) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
          details: { reason: 'task_not_found', task_id: taskOp.task_id },
        });
      }
      if (isTerminalTaskStatus(task.status)) {
        throw new ResearchCoreError(
          REVISION_CONFLICT,
          `任务已进入终态（${task.status}），迟到结果不可提交`,
          {
            details: { reason: 'task_already_terminal', task_id: task.task_id, status: task.status },
          },
        );
      }
      if (task.spec_revision !== lease.input_spec_revision) {
        throw new ResearchCoreError(REVISION_CONFLICT, '提交时任务 spec_revision 已变更', {
          details: {
            reason: 'spec_revision_mismatch',
            task_id: task.task_id,
            expected_spec_revision: lease.input_spec_revision,
            current_spec_revision: task.spec_revision,
          },
        });
      }
      if (task.control_revision !== lease.control_revision) {
        throw new ResearchCoreError(REVISION_CONFLICT, '提交时任务 control_revision 已变更', {
          details: {
            reason: 'control_revision_mismatch',
            task_id: task.task_id,
            expected_revision: lease.control_revision,
            current_control_revision: task.control_revision,
          },
        });
      }

      const specRow = loadTaskSpecRevisionRow(db, context.project_id, task.task_id, task.spec_revision);
      if (!specRow) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务缺少当前规格材料', {
          details: { reason: 'missing_recovery_material', task_id: task.task_id },
        });
      }
      const currentSpec = readCanonicalJsonObject<TaskSpec>(
        db,
        objectsRoot,
        context.project_id,
        specRow.spec_object_id,
        specRow.spec_hash,
      );

      // T2 授权复核（E09）：提交前确认任务与全部关联资料集仍持有有效授权。
      const requiredAction: GrantAction = taskOp.stage === 'ingest' ? 'ingest' : 'write';
      requireGrant(context, 'task', task.task_id, requiredAction);
      requireGrant(context, 'task', task.task_id, 'read');
      for (const corpusId of currentSpec.corpus_ids) {
        requireGrant(context, 'corpus', corpusId, 'read');
      }

      // 如绑定结果对象，必须校验其可见性、sha256 与 request_fingerprint。
      if (params.result_object_id !== undefined || params.result_hash !== undefined) {
        if (!params.result_object_id || !params.result_hash) {
          throw new ResearchCoreError(
            VALIDATION_BLOCKED,
            'result_object_id 与 result_hash 必须同时提供',
            {
              details: { reason: 'schema_validation_failed', field: 'result_object_id' },
            },
          );
        }
        verifyBoundAttemptResultObject(
          db,
          objectsRoot,
          context.project_id,
          params.result_object_id,
          params.result_hash,
          lease.request_fingerprint,
        );
      }

      const now = new Date().toISOString();
      let finalReceipt = params.receipt;
      let finalOutputRefs: Record<string, unknown> = params.output_refs ?? {};
      let nextTaskStatus = params.next_task_status;

      if (params.outcome === 'succeeded' && params.commitBusinessInTx) {
        const biz = params.commitBusinessInTx({
          db,
          now,
          task,
          taskOp,
          currentSpec,
        });
        if (biz) {
          if (biz.receipt !== undefined) {
            finalReceipt = biz.receipt;
          }
          if (biz.output_refs !== undefined) {
            finalOutputRefs = biz.output_refs;
          }
          if (biz.next_task_status !== undefined) {
            nextTaskStatus = biz.next_task_status;
          }
        }
      }

      const updatedOp = submitResultInTx(db, {
        project_id: context.project_id,
        operation_id: op.operation_id,
        lease_generation: lease.lease_generation,
        outcome: params.outcome,
        ...(finalReceipt !== undefined ? { receipt: finalReceipt } : {}),
      });

      updateOperationAttemptRow(db, context.project_id, op.operation_id, lease.attempt, {
        status: params.outcome,
        budget_settled: settledBudget,
        budget_state: 'settled',
        ...(params.result_object_id !== undefined
          ? { result_object_id: params.result_object_id, result_hash: params.result_hash ?? null }
          : {}),
        ...(params.external_request_id !== undefined
          ? { external_request_id: params.external_request_id }
          : {}),
        ...(params.note !== undefined ? { note: params.note } : {}),
        updated_at: now,
      });

      let updatedTask = task;
      let checkpointRevision: number | undefined;
      const updatedUsage = aggregateTaskBudgetUsage(db, context.project_id, task.task_id);

      if (params.outcome === 'succeeded') {
        if (nextTaskStatus !== undefined && nextTaskStatus !== task.status) {
          updatedTask = updateTaskStatusAndControlInTx(db, context.project_id, task.task_id, {
            status: nextTaskStatus,
          });
        }
        const cp = appendTaskCheckpointRow(db, {
          project_id: context.project_id,
          task_id: task.task_id,
          stage: taskOp.stage,
          step_id: taskOp.step_id,
          kind: 'committed',
          input_spec_revision: task.spec_revision,
          control_revision: updatedTask.control_revision,
          policy_epoch: project.policy_epoch,
          operation_id: op.operation_id,
          output_refs: finalOutputRefs,
          budget_snapshot: updatedUsage as unknown as Record<string, unknown>,
          reason_code: null,
          created_at: now,
        });
        checkpointRevision = cp.checkpoint_revision;
      } else {
        // 确认失败不追加 committed 检查点（N02 §3）；仅当需要阻塞/失败任务时写 blocked 检查点。
        if (nextTaskStatus !== undefined && nextTaskStatus !== task.status) {
          updatedTask = updateTaskStatusAndControlInTx(db, context.project_id, task.task_id, {
            status: nextTaskStatus,
          });
        }
        if (params.failure_reason_code !== undefined || nextTaskStatus !== undefined) {
          const cp = appendTaskCheckpointRow(db, {
            project_id: context.project_id,
            task_id: task.task_id,
            stage: taskOp.stage,
            step_id: taskOp.step_id,
            kind: 'blocked',
            input_spec_revision: task.spec_revision,
            control_revision: updatedTask.control_revision,
            policy_epoch: project.policy_epoch,
            operation_id: op.operation_id,
            output_refs: finalOutputRefs,
            budget_snapshot: updatedUsage as unknown as Record<string, unknown>,
            reason_code: params.failure_reason_code ?? 'OPERATION_FAILED',
            created_at: now,
          });
          checkpointRevision = cp.checkpoint_revision;
        }
      }

      const updatedAttempt = loadOperationAttemptRow(
        db,
        context.project_id,
        op.operation_id,
        lease.attempt,
      )!;
      return {
        operation: updatedOp,
        attempt: updatedAttempt,
        task_status: updatedTask.status,
        ...(checkpointRevision !== undefined ? { checkpoint_revision: checkpointRevision } : {}),
        ...(updatedOp.receipt !== undefined ? { receipt: updatedOp.receipt } : {}),
      };
    });
  }

  /**
   * 外部结果核对出口（A24 / E07 / N02 §1 & §3）：
   *   - 仅非模型主体（human / service）可提交可信核对结论；
   *   - 对活跃 reconciling 操作：按核对结论迁出至 succeeded/failed/cancelled 并结算预算；
   *     succeeded 时按完整 T2 条件原子提交业务结果与 committed 检查点；
   *     failed 结案后且政策与预算允许时，调用方可显式领取新尝试重试；
   *   - 对已 Cancelled 任务的 held_unknown 外部尝试：仅结算预算与记录审计，不推进任务状态，
   *     不执行 commitBusinessInTx，不覆盖已取消操作记录。
   */
  async reconcileOperationAttempt(
    params: ReconcileOperationAttemptParams,
  ): Promise<ReconcileOperationAttemptOutput> {
    const { db, objectsRoot } = params;
    const { context } = verifyContextAgainstProject(db, params.context);
    requireNonModelPrincipal(context, 'operation.reconcile');
    const settledBudget = normalizeBudgetTotals(params.budget_settled, 'budget_settled');

    return withTransaction(db, () => {
      const { project } = verifyContextAgainstProject(db, context);
      const op = inspectOperation(db, {
        project_id: context.project_id,
        operation_id: params.operation_id,
      });
      const taskOp = loadTaskOperationRow(db, context.project_id, op.operation_id);
      if (!taskOp) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '操作缺少 task_operation 归属记录', {
          details: { reason: 'missing_recovery_material', operation_id: op.operation_id },
        });
      }
      requireGrant(context, 'task', taskOp.task_id, 'write');
      requireGrant(context, 'task', taskOp.task_id, 'read');

      const task = loadTaskRow(db, context.project_id, taskOp.task_id);
      if (!task) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
          details: { reason: 'task_not_found', task_id: taskOp.task_id },
        });
      }
      const attemptRow = loadOperationAttemptRow(
        db,
        context.project_id,
        op.operation_id,
        params.attempt,
      );
      if (!attemptRow || attemptRow.status !== 'reconciling') {
        throw new ResearchCoreError(
          VALIDATION_BLOCKED,
          '目标尝试不存在或未处于 reconciling 状态，无法核对结算',
          {
            details: {
              reason: 'invalid_state',
              operation_id: op.operation_id,
              attempt: params.attempt,
              current_attempt_status: attemptRow?.status ?? null,
            },
          },
        );
      }

      const now = new Date().toISOString();

      // 路径 1：任务或操作已取消 → 仅做外部事实记录与预算结算，绝不推进取消任务（N02 §1 / §3）。
      if (task.status === 'Cancelled' || op.status === 'cancelled') {
        const auditNote = `post_cancel_reconciled:${params.outcome}${params.note ? `:${params.note}` : ''}`;
        updateOperationAttemptRow(db, context.project_id, op.operation_id, params.attempt, {
          status: 'cancelled',
          budget_settled: settledBudget,
          budget_state: 'settled',
          ...(params.external_request_id !== undefined
            ? { external_request_id: params.external_request_id }
            : {}),
          note: auditNote,
          updated_at: now,
        });
        return {
          mode: 'post_cancel_settlement',
          operation_status: op.status,
          task_status: task.status,
          attempt_status: 'cancelled',
          budget_state: 'settled',
        };
      }

      // 路径 2：活跃 reconciling 操作的唯一核对出口（A24）。
      if (op.status !== 'reconciling') {
        throw new ResearchCoreError(
          VALIDATION_BLOCKED,
          `operation 当前状态 ${op.status} 不是 reconciling，不可执行核对结案`,
          {
            details: {
              reason: 'invalid_state',
              operation_id: op.operation_id,
              current_status: op.status,
              required_status: 'reconciling',
            },
          },
        );
      }

      let finalReceipt = params.receipt;
      let finalOutputRefs: Record<string, unknown> = params.output_refs ?? {};
      let nextTaskStatus = params.next_task_status;

      if (params.outcome === 'succeeded') {
        if (isTerminalTaskStatus(task.status)) {
          throw new ResearchCoreError(
            REVISION_CONFLICT,
            `任务已处于终态（${task.status}），不可通过核对提交成功结果`,
            {
              details: { reason: 'task_already_terminal', task_id: task.task_id, status: task.status },
            },
          );
        }
        if (task.spec_revision !== taskOp.input_spec_revision) {
          throw new ResearchCoreError(
            REVISION_CONFLICT,
            '任务规格已推进，旧规格的核对结果不可作为当前规格成功结果提交',
            {
              details: {
                reason: 'spec_revision_mismatch',
                task_id: task.task_id,
                operation_spec_revision: taskOp.input_spec_revision,
                current_spec_revision: task.spec_revision,
              },
            },
          );
        }

        const specRow = loadTaskSpecRevisionRow(db, context.project_id, task.task_id, task.spec_revision);
        if (!specRow) {
          throw new ResearchCoreError(VALIDATION_BLOCKED, '任务缺少当前规格材料', {
            details: { reason: 'missing_recovery_material', task_id: task.task_id },
          });
        }
        const currentSpec = readCanonicalJsonObject<TaskSpec>(
          db,
          objectsRoot,
          context.project_id,
          specRow.spec_object_id,
          specRow.spec_hash,
        );
        for (const corpusId of currentSpec.corpus_ids) {
          requireGrant(context, 'corpus', corpusId, 'read');
        }

        if (params.result_object_id !== undefined || params.result_hash !== undefined) {
          if (!params.result_object_id || !params.result_hash) {
            throw new ResearchCoreError(
              VALIDATION_BLOCKED,
              'result_object_id 与 result_hash 必须同时提供',
              {
                details: { reason: 'schema_validation_failed', field: 'result_object_id' },
              },
            );
          }
          verifyBoundAttemptResultObject(
            db,
            objectsRoot,
            context.project_id,
            params.result_object_id,
            params.result_hash,
            attemptRow.request_fingerprint,
          );
        }

        if (params.commitBusinessInTx) {
          const biz = params.commitBusinessInTx({
            db,
            now,
            task,
            taskOp,
            currentSpec,
          });
          if (biz) {
            if (biz.receipt !== undefined) {
              finalReceipt = biz.receipt;
            }
            if (biz.output_refs !== undefined) {
              finalOutputRefs = biz.output_refs;
            }
            if (biz.next_task_status !== undefined) {
              nextTaskStatus = biz.next_task_status;
            }
          }
        }
      }

      const resolvedOp = resolveReconciliationInTx(db, {
        project_id: context.project_id,
        operation_id: op.operation_id,
        outcome: params.outcome,
        ...(finalReceipt !== undefined ? { receipt: finalReceipt } : {}),
      });

      updateOperationAttemptRow(db, context.project_id, op.operation_id, params.attempt, {
        status: params.outcome,
        budget_settled: settledBudget,
        budget_state: 'settled',
        ...(params.result_object_id !== undefined
          ? { result_object_id: params.result_object_id, result_hash: params.result_hash ?? null }
          : {}),
        ...(params.external_request_id !== undefined
          ? { external_request_id: params.external_request_id }
          : {}),
        ...(params.note !== undefined ? { note: params.note } : {}),
        updated_at: now,
      });

      // 检查是否还有其他仍处 reconciling 的操作；若无则允许任务从 Reconciling 回到运行/目标阶段。
      const remainingReconciling = listTaskOperationsByTask(db, context.project_id, task.task_id, {
        statuses: ['reconciling'],
      });
      let updatedTask = task;
      if (remainingReconciling.length === 0 && task.status === 'Reconciling') {
        const targetStatus: TaskStatus =
          nextTaskStatus ?? (taskOp.stage === 'validate' ? 'Checking' : 'Running');
        updatedTask = updateTaskStatusAndControlInTx(db, context.project_id, task.task_id, {
          status: targetStatus,
        });
      } else if (nextTaskStatus !== undefined && remainingReconciling.length === 0 && nextTaskStatus !== task.status) {
        updatedTask = updateTaskStatusAndControlInTx(db, context.project_id, task.task_id, {
          status: nextTaskStatus,
        });
      }

      const updatedUsage = aggregateTaskBudgetUsage(db, context.project_id, task.task_id);
      let checkpointRevision: number | undefined;
      if (params.outcome === 'succeeded') {
        const cp = appendTaskCheckpointRow(db, {
          project_id: context.project_id,
          task_id: task.task_id,
          stage: taskOp.stage,
          step_id: taskOp.step_id,
          kind: 'committed',
          input_spec_revision: task.spec_revision,
          control_revision: updatedTask.control_revision,
          policy_epoch: project.policy_epoch,
          operation_id: op.operation_id,
          output_refs: finalOutputRefs,
          budget_snapshot: updatedUsage as unknown as Record<string, unknown>,
          reason_code: null,
          created_at: now,
        });
        checkpointRevision = cp.checkpoint_revision;
      } else if (params.outcome === 'failed' && params.failure_reason_code !== undefined) {
        const cp = appendTaskCheckpointRow(db, {
          project_id: context.project_id,
          task_id: task.task_id,
          stage: taskOp.stage,
          step_id: taskOp.step_id,
          kind: 'blocked',
          input_spec_revision: task.spec_revision,
          control_revision: updatedTask.control_revision,
          policy_epoch: project.policy_epoch,
          operation_id: op.operation_id,
          output_refs: finalOutputRefs,
          budget_snapshot: updatedUsage as unknown as Record<string, unknown>,
          reason_code: params.failure_reason_code,
          created_at: now,
        });
        checkpointRevision = cp.checkpoint_revision;
      }

      return {
        mode: 'reconciled',
        operation_status: resolvedOp.status,
        task_status: updatedTask.status,
        attempt_status: params.outcome,
        budget_state: 'settled',
        ...(checkpointRevision !== undefined ? { checkpoint_revision: checkpointRevision } : {}),
        ...(resolvedOp.receipt !== undefined ? { receipt: resolvedOp.receipt } : {}),
      };
    });
  }

  /**
   * 进程重启后的任务恢复判定（N02 §4 重启判定表、E05-A 幂等恢复）：
   *   - 要求当前实例已取得独占调度权（确认原执行进程已退出）；
   *   - 多次重启重复调用严格幂等：对已登记派发标记且缺少可核验结果的外部尝试，
   *     稳定保持 Reconciling（「等待核对」+ RESULT_UNKNOWN）与单次 held_unknown 预算占用，
   *     绝不自动重试、绝不重复预留、绝不推进 committed 检查点。
   */
  async recoverTaskOnRestart(params: {
    db: DatabaseSync;
    objectsRoot: string;
    context: RequestContext;
    task_id: string;
  }): Promise<RestartRecoveryReport> {
    this.assertOwnership();
    const { db, objectsRoot, task_id: taskId } = params;
    const { context } = verifyContextAgainstProject(db, params.context);
    requireGrant(context, 'task', taskId, 'read');

    return withTransaction(db, () => {
      const { project } = verifyContextAgainstProject(db, context);
      const task = loadTaskRow(db, context.project_id, taskId);
      if (!task) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
          details: { reason: 'task_not_found', task_id: taskId },
        });
      }

      const initialUsage = aggregateTaskBudgetUsage(db, context.project_id, taskId);
      if (isTerminalTaskStatus(task.status)) {
        return {
          task_id: taskId,
          decision: 'terminal',
          task_status: task.status,
          control_revision: task.control_revision,
          spec_revision: task.spec_revision,
          resumable_operation_ids: [],
          ready_to_commit_operation_ids: [],
          reconciling_operation_ids: [],
          stale_operation_ids: [],
          missing_recovery_material: [],
          budget_usage: initialUsage,
        };
      }

      const { spec, missing } = inspectTaskRecoveryMaterials(
        db,
        objectsRoot,
        context.project_id,
        taskId,
        task.spec_revision,
      );
      if (missing.length > 0 || !spec) {
        return {
          task_id: taskId,
          decision: 'missing_recovery_material',
          task_status: task.status,
          control_revision: task.control_revision,
          spec_revision: task.spec_revision,
          resumable_operation_ids: [],
          ready_to_commit_operation_ids: [],
          reconciling_operation_ids: [],
          stale_operation_ids: [],
          missing_recovery_material: missing,
          budget_usage: initialUsage,
          reason_code: 'missing_recovery_material',
        };
      }

      for (const corpusId of spec.corpus_ids) {
        requireGrant(context, 'corpus', corpusId, 'read');
      }

      if (task.status === 'Paused' || task.status === 'Waiting') {
        return {
          task_id: taskId,
          decision: task.status === 'Paused' ? 'paused' : 'waiting',
          task_status: task.status,
          control_revision: task.control_revision,
          spec_revision: task.spec_revision,
          resumable_operation_ids: [],
          ready_to_commit_operation_ids: [],
          reconciling_operation_ids: [],
          stale_operation_ids: [],
          missing_recovery_material: [],
          budget_usage: initialUsage,
        };
      }

      const now = new Date().toISOString();
      const activeOps: JoinedTaskOperationRecord[] = listTaskOperationsByTask(
        db,
        context.project_id,
        taskId,
        { statuses: ['accepted', 'running', 'reconciling'] },
      );

      const reconcilingOpIds: string[] = [];
      const resumableOpIds: string[] = [];
      const readyToCommitOpIds: string[] = [];
      const staleOpIds: string[] = [];
      let newlyMarkedReconciling = false;

      for (const op of activeOps) {
        if (op.status === 'reconciling') {
          reconcilingOpIds.push(op.operation_id);
          continue;
        }
        if (op.status === 'running') {
          const latestAttempt = loadLatestOperationAttemptRow(db, context.project_id, op.operation_id);
          const isUnknownExternal =
            latestAttempt !== undefined &&
            latestAttempt.side_effect_class === 'external_side_effect' &&
            latestAttempt.dispatched_at !== null &&
            latestAttempt.result_object_id === null;

          if (isUnknownExternal) {
            markReconcilingInTx(db, {
              project_id: context.project_id,
              operation_id: op.operation_id,
              note: 'recovered_dispatched_unknown_result',
            });
            updateOperationAttemptRow(db, context.project_id, op.operation_id, latestAttempt.attempt, {
              status: 'reconciling',
              budget_state: 'held_unknown',
              note: 'recovered_dispatched_unknown_result',
              updated_at: now,
            });
            reconcilingOpIds.push(op.operation_id);
            newlyMarkedReconciling = true;
            continue;
          }

          if (latestAttempt && latestAttempt.result_object_id !== null && latestAttempt.result_hash !== null) {
            verifyBoundAttemptResultObject(
              db,
              objectsRoot,
              context.project_id,
              latestAttempt.result_object_id,
              latestAttempt.result_hash,
              latestAttempt.request_fingerprint,
            );
            bumpGenerationInTx(db, { project_id: context.project_id, operation_id: op.operation_id });
            if (op.input_spec_revision === task.spec_revision) {
              readyToCommitOpIds.push(op.operation_id);
            } else {
              staleOpIds.push(op.operation_id);
            }
            continue;
          }

          // 未派发或确定性步骤中断：释放未派发预算预留，推进 generation 并回置 accepted。
          if (latestAttempt) {
            updateOperationAttemptRow(db, context.project_id, op.operation_id, latestAttempt.attempt, {
              status: 'cancelled',
              ...(latestAttempt.budget_state === 'reserved' ? { budget_state: 'released' } : {}),
              note: 'recovered_interrupted_before_external_dispatch',
              updated_at: now,
            });
          }
          requeueInterruptedOperationInTx(db, {
            project_id: context.project_id,
            operation_id: op.operation_id,
          });
          if (op.input_spec_revision === task.spec_revision) {
            resumableOpIds.push(op.operation_id);
          } else {
            staleOpIds.push(op.operation_id);
          }
          continue;
        }

        // accepted
        if (op.input_spec_revision === task.spec_revision) {
          resumableOpIds.push(op.operation_id);
        } else {
          staleOpIds.push(op.operation_id);
        }
      }

      const updatedUsage = aggregateTaskBudgetUsage(db, context.project_id, taskId);

      if (reconcilingOpIds.length > 0) {
        let updatedTask = task;
        if (task.status !== 'Reconciling') {
          updatedTask = updateTaskStatusAndControlInTx(db, context.project_id, taskId, {
            status: 'Reconciling',
          });
        }
        if (newlyMarkedReconciling || task.status !== 'Reconciling') {
          appendTaskCheckpointRow(db, {
            project_id: context.project_id,
            task_id: taskId,
            stage: 'control',
            step_id: 'task:control',
            kind: 'blocked',
            input_spec_revision: updatedTask.spec_revision,
            control_revision: updatedTask.control_revision,
            policy_epoch: project.policy_epoch,
            operation_id: reconcilingOpIds.length === 1 ? reconcilingOpIds[0] : null,
            output_refs: {
              reconciling_operation_ids: reconcilingOpIds,
              display_status: '等待核对',
            },
            budget_snapshot: updatedUsage as unknown as Record<string, unknown>,
            reason_code: 'RESULT_UNKNOWN',
            created_at: now,
          });
        }
        return {
          task_id: taskId,
          decision: 'reconciling',
          display_status: '等待核对',
          reason_code: 'RESULT_UNKNOWN',
          task_status: 'Reconciling',
          control_revision: updatedTask.control_revision,
          spec_revision: updatedTask.spec_revision,
          resumable_operation_ids: [],
          ready_to_commit_operation_ids: readyToCommitOpIds,
          reconciling_operation_ids: reconcilingOpIds,
          stale_operation_ids: staleOpIds,
          missing_recovery_material: [],
          budget_usage: updatedUsage,
        };
      }

      // 墙钟超时或预算已超额 → 暂停并记录 BUDGET_EXHAUSTED（E12）。
      const avail = checkTaskBudgetAvailability(spec.budget, updatedUsage, zeroBudgetTotals(), now);
      if (!avail.ok) {
        const pausedTask = updateTaskStatusAndControlInTx(db, context.project_id, taskId, {
          status: 'Paused',
        });
        appendTaskCheckpointRow(db, {
          project_id: context.project_id,
          task_id: taskId,
          stage: 'control',
          step_id: 'task:control',
          kind: 'blocked',
          input_spec_revision: pausedTask.spec_revision,
          control_revision: pausedTask.control_revision,
          policy_epoch: project.policy_epoch,
          operation_id: null,
          output_refs: {
            deadline_exceeded: avail.deadline_exceeded,
            exceeded_dimensions: avail.exceeded_dimensions,
            remaining: avail.remaining,
          },
          budget_snapshot: updatedUsage as unknown as Record<string, unknown>,
          reason_code: 'BUDGET_EXHAUSTED',
          created_at: now,
        });
        return {
          task_id: taskId,
          decision: 'budget_exhausted',
          reason_code: 'BUDGET_EXHAUSTED',
          task_status: 'Paused',
          control_revision: pausedTask.control_revision,
          spec_revision: pausedTask.spec_revision,
          resumable_operation_ids: [],
          ready_to_commit_operation_ids: [],
          reconciling_operation_ids: [],
          stale_operation_ids: staleOpIds,
          missing_recovery_material: [],
          budget_usage: updatedUsage,
        };
      }

      return {
        task_id: taskId,
        decision: 'resumable',
        task_status: task.status,
        control_revision: task.control_revision,
        spec_revision: task.spec_revision,
        resumable_operation_ids: resumableOpIds,
        ready_to_commit_operation_ids: readyToCommitOpIds,
        reconciling_operation_ids: [],
        stale_operation_ids: staleOpIds,
        missing_recovery_material: [],
        budget_usage: updatedUsage,
      };
    });
  }

  /**
   * 完整执行一个已受理的 source.ingest 异步操作：
   *   1. 读取持久化最小意图；
   *   2. claimAndMarkDispatched（短事务：鉴权、修订、预算预留、dispatched_at）；
   *   3. 事务外调用 provider.fetchAndParse 与 putContentObject；
   *      - 若外部结果不明 → markAttemptReconciling（held_unknown + Reconciling + RESULT_UNKNOWN）；
   *      - 若解析质量低于门槛 → T2 结为 failed（零半登记来源/块）并抛 PARSE_QUALITY_LOW；
   *   4. commitOperationResult（T2 原子短事务：registerIngestedSourceInTx + 可选 addCorpusMemberInTx
   *      + operation(succeeded) + attempt(settled) + committed 检查点）。
   */
  async executeSourceIngestOperation(
    params: ExecuteSourceIngestParams,
  ): Promise<ExecuteSourceIngestOutput> {
    this.assertOwnership();
    const { db, objectsRoot } = params;
    const { context } = verifyContextAgainstProject(db, params.context);

    const taskOp = loadTaskOperationRow(db, context.project_id, params.operation_id);
    if (!taskOp) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '操作缺少 task_operation 归属记录', {
        details: { reason: 'missing_recovery_material', operation_id: params.operation_id },
      });
    }
    const intentEnvelope = readCanonicalJsonObject<{
      command: string;
      payload: NormalizedSourceIngestIntent;
    }>(db, objectsRoot, context.project_id, taskOp.intent_object_id, taskOp.intent_hash);
    if (intentEnvelope.command !== 'source.ingest') {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '目标操作不是 source.ingest 命令', {
        details: { reason: 'operation_kind_mismatch', operation_id: params.operation_id },
      });
    }
    const intent = intentEnvelope.payload;

    const sideEffectClass: OperationAttemptSideEffectClass =
      params.side_effect_class ??
      (intent.source_ref.kind === 'approved_uri' ? 'external_side_effect' : 'deterministic');
    const budgetReserve = normalizeBudgetTotals(
      params.budget_reserve ?? { source_count: 1, source_bytes: 0 },
      'budget_reserve',
    );

    // 步骤 1：领取与派发登记短事务
    const lease = await this.claimAndMarkDispatched({
      db,
      objectsRoot,
      context,
      operation_id: params.operation_id,
      side_effect_class: sideEffectClass,
      required_action: 'ingest',
      budget_reserve: budgetReserve,
      mark_dispatched: sideEffectClass === 'external_side_effect',
      external_request_id: params.external_request_id ?? null,
    });

    const { signal, cleanup } = this.registerOperationSignal(params.operation_id);
    try {
      // E05-A 故障注入点：派发登记已提交、尚未调用外部替身之前。
      if (params.onAfterDispatchBeforeCall) {
        await params.onAfterDispatchBeforeCall(lease);
      }

      // 步骤 2：事务外执行获取与解析
      let providerOutput: IngestProviderOutput;
      try {
        providerOutput = await params.provider.fetchAndParse(intent, signal);
      } catch (error) {
        if (error instanceof ResearchCoreError && error.code === PARSE_QUALITY_LOW) {
          await this.commitOperationResult({
            db,
            objectsRoot,
            context,
            lease,
            outcome: 'failed',
            receipt: {
              error_code: PARSE_QUALITY_LOW,
              message: error.message,
              ...error.details,
            },
            budget_settled: zeroBudgetTotals(),
            failure_reason_code: PARSE_QUALITY_LOW,
            note: 'parse_quality_low',
          });
          throw error;
        }
        if (
          (error instanceof ResearchCoreError && error.code === RESULT_UNKNOWN) ||
          sideEffectClass === 'external_side_effect'
        ) {
          await this.markAttemptReconciling({
            db,
            context,
            lease,
            note: 'provider_result_unknown',
          });
          if (error instanceof ResearchCoreError && error.code === RESULT_UNKNOWN) {
            throw error;
          }
          throw new ResearchCoreError(
            RESULT_UNKNOWN,
            '外部资料获取或解析结果不明，已进入 reconciling 等待核对（A24 / E07）',
            {
              details: {
                reason: 'provider_result_unknown',
                operation_id: lease.operation_id,
                attempt: lease.attempt,
              },
            },
          );
        }
        // 确定性步骤确认失败：结为 failed 并释放实际未消耗额度
        await this.commitOperationResult({
          db,
          objectsRoot,
          context,
          lease,
          outcome: 'failed',
          receipt: {
            error_code: error instanceof ResearchCoreError ? error.code : VALIDATION_BLOCKED,
            reason: 'deterministic_ingest_failed',
          },
          budget_settled: zeroBudgetTotals(),
          failure_reason_code: error instanceof ResearchCoreError ? error.code : VALIDATION_BLOCKED,
          note: 'deterministic_ingest_failed',
        });
        throw error;
      }

      const ingestInput: IngestSourceInput = {
        project_id: context.project_id,
        canonical_uri: providerOutput.canonical_uri,
        origin_type: providerOutput.origin_type,
        publisher: providerOutput.publisher,
        upstream_source_id: providerOutput.upstream_source_id,
        effective_uri: providerOutput.effective_uri,
        observed_at: providerOutput.observed_at,
        response_metadata: providerOutput.response_metadata,
        bytes: providerOutput.bytes,
        media_type: providerOutput.media_type,
        version_label: providerOutput.version_label,
        parser_build: providerOutput.parser_build,
        normalizer_version: providerOutput.normalizer_version,
        config_hash: providerOutput.config_hash,
        quality: providerOutput.quality,
        min_quality: intent.min_quality,
        blocks: providerOutput.blocks,
      };

      // 解析质量与块校验（在落盘前执行，PARSE_QUALITY_LOW 零半登记）
      const actualBudget = normalizeBudgetTotals(
        {
          model_calls: providerOutput.usage?.model_calls ?? 0,
          input_tokens: providerOutput.usage?.input_tokens ?? 0,
          output_tokens: providerOutput.usage?.output_tokens ?? 0,
          source_count: providerOutput.usage?.source_count ?? 1,
          source_bytes: providerOutput.usage?.source_bytes ?? providerOutput.bytes.byteLength,
        },
        'budget_settled',
      );
      try {
        validateIngestSourceInput(ingestInput);
      } catch (error) {
        if (error instanceof ResearchCoreError && error.code === PARSE_QUALITY_LOW) {
          await this.commitOperationResult({
            db,
            objectsRoot,
            context,
            lease,
            outcome: 'failed',
            receipt: {
              error_code: PARSE_QUALITY_LOW,
              quality: ingestInput.quality,
              min_quality: intent.min_quality,
            },
            budget_settled: {
              ...actualBudget,
              source_count: 0,
              source_bytes: 0,
            },
            failure_reason_code: PARSE_QUALITY_LOW,
            note: 'parse_quality_low',
          });
        }
        throw error;
      }

      // 核对实际字节数是否超过任务预算（扣除本次预留避免双重计入）。
      const specRow = loadTaskSpecRevisionRow(
        db,
        context.project_id,
        lease.task_id,
        lease.input_spec_revision,
      );
      if (specRow) {
        const spec = readCanonicalJsonObject<TaskSpec>(
          db,
          objectsRoot,
          context.project_id,
          specRow.spec_object_id,
          specRow.spec_hash,
        );
        const currentUsage = aggregateTaskBudgetUsage(db, context.project_id, lease.task_id);
        const usageExclCurrent = subtractBudgetReservation(currentUsage, lease.budget_reserved);
        const actualAvail = checkTaskBudgetAvailability(
          spec.budget,
          usageExclCurrent,
          actualBudget,
          new Date().toISOString(),
        );
        if (!actualAvail.ok) {
          await this.commitOperationResult({
            db,
            objectsRoot,
            context,
            lease,
            outcome: 'failed',
            receipt: {
              error_code: BUDGET_EXHAUSTED,
              exceeded_dimensions: actualAvail.exceeded_dimensions,
              deadline_exceeded: actualAvail.deadline_exceeded,
            },
            budget_settled: zeroBudgetTotals(),
            output_refs: {
              deadline_exceeded: actualAvail.deadline_exceeded,
              exceeded_dimensions: actualAvail.exceeded_dimensions,
              remaining: actualAvail.remaining,
              requested: actualAvail.requested,
            },
            failure_reason_code: BUDGET_EXHAUSTED,
            next_task_status: 'Paused',
            note: 'actual_source_bytes_exceed_budget',
          });
          throw new ResearchCoreError(
            BUDGET_EXHAUSTED,
            '资料实际大小或消耗超出任务预算，已拒绝登记并暂停任务（E12）',
            {
              details: {
                reason: actualAvail.deadline_exceeded
                  ? 'deadline_exceeded'
                  : 'actual_budget_exceeded',
                exceeded_dimensions: actualAvail.exceeded_dimensions,
                usage: actualAvail.usage,
                limits: actualAvail.limits,
                remaining: actualAvail.remaining,
                requested: actualAvail.requested,
              },
            },
          );
        }
      }

      // 原始字节落盘与内容对象登记（仍在写事务外完成，见 content.ts）。
      const putResult = await putContentObject(
        db,
        objectsRoot,
        context.project_id,
        ingestInput.bytes,
        ingestInput.media_type,
      );

      // 步骤 3：T2 原子短事务提交（来源/版本/块 + 可选资料集成员 + operation + attempt + checkpoint）
      let committedIngestResult: IngestSourceResult | undefined;
      const commitRes = await this.commitOperationResult({
        db,
        objectsRoot,
        context,
        lease,
        outcome: 'succeeded',
        budget_settled: actualBudget,
        external_request_id: providerOutput.external_request_id ?? lease.external_request_id,
        commitBusinessInTx: ({ db: txDb, now }) => {
          const ingestRes = registerIngestedSourceInTx(txDb, ingestInput, putResult);
          if (intent.corpus_id !== undefined) {
            addCorpusMemberInTx(
              txDb,
              context.project_id,
              intent.corpus_id,
              ingestRes.source_version_id,
              now,
            );
          }
          committedIngestResult = ingestRes;
          return {
            receipt: ingestRes as unknown as Record<string, unknown>,
            output_refs: {
              source_id: ingestRes.source_id,
              acquisition_id: ingestRes.acquisition_id,
              source_version_id: ingestRes.source_version_id,
              parse_revision_id: ingestRes.parse_revision_id,
              object_id: ingestRes.object_id,
              block_ids: ingestRes.block_ids,
              ...(intent.corpus_id !== undefined ? { corpus_id: intent.corpus_id } : {}),
            },
          };
        },
      });

      if (!committedIngestResult) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, 'T2 提交未产出摄入结果', {
          details: { reason: 'missing_ingest_result', operation_id: lease.operation_id },
        });
      }

      // E05-B 故障注入点：T2 已经提交落盘、尚未向调用方写出响应之前。
      if (params.onAfterT2CommitBeforeResponse) {
        await params.onAfterT2CommitBeforeResponse(committedIngestResult, commitRes);
      }

      return {
        operation_id: lease.operation_id,
        attempt: lease.attempt,
        lease_generation: lease.lease_generation,
        ...(commitRes.checkpoint_revision !== undefined
          ? { checkpoint_revision: commitRes.checkpoint_revision }
          : {}),
        result: committedIngestResult,
      };
    } finally {
      cleanup();
    }
  }
}
