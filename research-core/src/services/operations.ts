// N04 操作编排服务层：T1 异步受理、operation.inspect、source.ingest T1、
// research.pause、research.cancel 与 research.resume（docs/contracts/research-loop.md §1–§4、§7）。
//
// 职责与边界：
//   - 所有接口在进入写事务前严格校验 RequestContext、实时 project.policy_epoch、
//     WriteControl 与载荷字段白名单（additionalProperties: false）；
//   - T1 受理在单个 BEGIN IMMEDIATE 短事务内原子写入 operation(accepted)、task_operation、
//     task 状态推进与 accepted 检查点，绝不返回已完成状态（§7.1、§8.1）；
//   - 幂等重放不因任务 control_revision / spec_revision 前进而拒绝合法重试，
//     但重放前强制执行当前读取权限与非删除复查（E04、E05-B、E09）；
//   - research.cancel 原子推进 control_revision、取消非终态操作并递增其 lease_generation，
//     同时保留已派发且结果未知外部尝试的 held_unknown 预算占用（E06、E12）；
//   - research.resume 严格按 N02 §4 重启判定执行：外部派发结果不明时保持 Reconciling
//     并记录 RESULT_UNKNOWN，绝不自动重放（E05-A、E07）。

import type { DatabaseSync } from 'node:sqlite';

import { stableHash } from '../canonical.ts';
import {
  ACCESS_REVOKED,
  BUDGET_EXHAUSTED,
  IDEMPOTENCY_CONFLICT,
  REVISION_CONFLICT,
  ResearchCoreError,
  VALIDATION_BLOCKED,
} from '../errors.ts';
import {
  beginOperationInTx,
  bumpGenerationInTx,
  cancelOperationInTx,
  computeIntentHash,
  inspectOperation,
  markReconcilingInTx,
  requeueInterruptedOperationInTx,
} from '../operations.ts';
import {
  assertContentObjectVisible,
  MEDIA_TYPE_OPERATION_INTENT,
  putCanonicalJsonObject,
  readCanonicalJsonObject,
} from '../persistence/canonical-objects.ts';
import {
  aggregateTaskBudgetUsage,
  appendTaskCheckpointRow,
  checkTaskBudgetAvailability,
  corpusExistsInProject,
  insertTaskOperationRow,
  isTerminalTaskStatus,
  listOperationAttemptsByOperation,
  listTaskCheckpoints,
  listTaskOperationsByTask,
  loadLatestOperationAttemptRow,
  loadTaskOperationRow,
  loadTaskRow,
  loadTaskSpecRevisionRow,
  loadValidationPolicyRevisionRow,
  updateOperationAttemptRow,
  updateTaskStatusAndControlInTx,
  zeroBudgetTotals,
  type BudgetTotals,
  type OperationAttemptRow,
  type TaskCheckpointStage,
  type TaskStatus,
} from '../persistence/repositories.ts';
import { withTransaction } from '../storage.ts';
import type { OperationStatus } from '../types.ts';
import {
  assertPlainObjectWithAllowedKeys,
  assertRequiredNonEmptyString,
  hasGrant,
  requireGrant,
  runIdempotentSyncCommand,
  validateWriteControl,
  verifyContextAgainstProject,
  type GrantAction,
  type RequestContext,
  type SyncCommandResult,
  type WriteControl,
} from './context.ts';
import type { TaskSpec } from './tasks.ts';

// ---------------------------------------------------------------------------
// 1. operation.inspect（N02 §7.2 接口 #15，只读查询，禁止携带 control）
// ---------------------------------------------------------------------------

export interface InspectOperationPayload {
  operation_id: string;
}

export interface LatestAttemptSummary {
  attempt: number;
  generation: number;
  control_revision: number;
  policy_epoch: string;
  side_effect_class: 'deterministic' | 'external_side_effect';
  dispatched_at: string | null;
  external_request_id: string | null;
  result_object_id: string | null;
  result_hash: string | null;
  budget_reserved: BudgetTotals;
  budget_settled: BudgetTotals | null;
  budget_state: 'reserved' | 'settled' | 'released' | 'held_unknown';
  status: 'running' | 'succeeded' | 'failed' | 'reconciling' | 'cancelled';
  note: string | null;
  updated_at: string;
}

export interface InspectOperationServiceData {
  operation_id: string;
  task_id?: string;
  step_id?: string;
  stage?: TaskCheckpointStage;
  input_spec_revision?: number;
  operation_kind: string;
  status: OperationStatus;
  lease_generation: number;
  attempt: number;
  receipt?: Record<string, unknown>;
  latest_attempt_summary?: LatestAttemptSummary;
  created_at: string;
  updated_at: string;
}

function toLatestAttemptSummary(row: OperationAttemptRow): LatestAttemptSummary {
  return {
    attempt: row.attempt,
    generation: row.generation,
    control_revision: row.control_revision,
    policy_epoch: row.policy_epoch,
    side_effect_class: row.side_effect_class,
    dispatched_at: row.dispatched_at,
    external_request_id: row.external_request_id,
    result_object_id: row.result_object_id,
    result_hash: row.result_hash,
    budget_reserved: row.budget_reserved,
    budget_settled: row.budget_settled,
    budget_state: row.budget_state,
    status: row.status,
    note: row.note,
    updated_at: row.updated_at,
  };
}

/**
 * 查询操作状态（operation.inspect）。
 * 如实返回六值状态（accepted 绝不伪装成 completed）；鉴权先于暴露详情，跨项目不透明拒绝。
 */
export function inspectOperationService(
  db: DatabaseSync,
  rawCtx: RequestContext,
  payload: InspectOperationPayload,
): InspectOperationServiceData {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const rec = assertPlainObjectWithAllowedKeys(payload, ['operation_id'], 'operation.inspect');
  const operationId = assertRequiredNonEmptyString(
    rec.operation_id,
    'operation_id',
    'operation.inspect',
  );

  const op = inspectOperation(db, { project_id: context.project_id, operation_id: operationId });
  const taskOp = loadTaskOperationRow(db, context.project_id, operationId);
  if (taskOp) {
    requireGrant(context, 'task', taskOp.task_id, 'read');
  } else {
    requireGrant(context, 'project', context.project_id, 'read');
  }

  const latestAttempt = loadLatestOperationAttemptRow(db, context.project_id, operationId);
  return {
    operation_id: op.operation_id,
    ...(taskOp
      ? {
          task_id: taskOp.task_id,
          step_id: taskOp.step_id,
          stage: taskOp.stage,
          input_spec_revision: taskOp.input_spec_revision,
        }
      : {}),
    operation_kind: op.operation_kind,
    status: op.status,
    lease_generation: op.lease_generation,
    attempt: op.attempt,
    ...(op.receipt !== undefined ? { receipt: op.receipt } : {}),
    ...(latestAttempt !== undefined
      ? { latest_attempt_summary: toLatestAttemptSummary(latestAttempt) }
      : {}),
    created_at: op.created_at,
    updated_at: op.updated_at,
  };
}

// ---------------------------------------------------------------------------
// 2. 通用异步步骤 T1 受理原语（N02 §3 T1 受理，供 source.ingest / report.validate 等复用）
// ---------------------------------------------------------------------------

export interface AcceptAsyncTaskOperationParams {
  db: DatabaseSync;
  objectsRoot: string;
  context: RequestContext;
  control: WriteControl;
  command: string;
  task_id: string;
  step_id: string;
  stage: TaskCheckpointStage;
  required_action: GrantAction;
  require_expected_revision?: boolean;
  require_expected_spec_revision?: boolean;
  normalized_intent: Record<string, unknown>;
  input_refs: Record<string, unknown>;
  /** 新建路径下在事务内执行的业务前置校验（如资料集归属与额外权限检查）。 */
  validateNewCommandInTx?: (
    db: DatabaseSync,
    context: RequestContext,
    currentSpec: TaskSpec,
  ) => void;
}

export interface AsyncAcceptedResult {
  execution_mode: 'async_accepted';
  replayed: boolean;
  operation_id: string;
  operation_status: OperationStatus;
  task_id: string;
  step_id: string;
  stage: TaskCheckpointStage;
  input_spec_revision: number;
  checkpoint_revision?: number;
  receipt?: Record<string, unknown>;
}

/**
 * 异步操作 T1 原子受理：
 *   - 事务外先校验可信上下文、policy_epoch、写控制与规范化意图，并把最小意图写入 content_object；
 *   - 单短事务内：
 *     1. 重放命中：同键同语义时忽略前进后的 expected_revision，强制复查当前读权、意图对象与
 *        已提交回执引用的内容对象非删除状态（E04、E05-B、E09）；同键异语义抛 IDEMPOTENCY_CONFLICT；
 *     2. 新建受理：校验任务非终态且处于可受理状态、校验 expected_revision/expected_spec_revision、
 *        调用 beginOperationInTx 写入 operation(accepted)、写入 task_operation、推进任务状态
 *        （Planned→Running 或 Running→Checking）并追加 accepted 检查点。
 */
export async function acceptAsyncTaskOperation(
  params: AcceptAsyncTaskOperationParams,
): Promise<AsyncAcceptedResult> {
  const { db, objectsRoot, command, stage } = params;
  const { context } = verifyContextAgainstProject(db, params.context);
  const control = validateWriteControl(params.control, {
    requireExpectedRevision: params.require_expected_revision,
    requireExpectedSpecRevision: params.require_expected_spec_revision,
  });
  const taskId = assertRequiredNonEmptyString(params.task_id, 'task_id', command);
  const stepId = assertRequiredNonEmptyString(params.step_id, 'step_id', command);

  const intentPayload: Record<string, unknown> = {
    schema_version: '1.0',
    command,
    ...(control.expected_revision !== undefined
      ? { expected_revision: control.expected_revision }
      : {}),
    ...(control.expected_spec_revision !== undefined
      ? { expected_spec_revision: control.expected_spec_revision }
      : {}),
    payload: params.normalized_intent,
  };
  const intentHash = computeIntentHash(intentPayload);

  // 预检查是否已存在同幂等键：若存在则不预写无引用内容对象；若不存在则先检写权再写最小意图对象。
  const preExisting = db
    .prepare(`SELECT 1 AS found FROM operation WHERE project_id = ? AND idempotency_key = ?`)
    .get(context.project_id, control.idempotency_key) as { found?: number } | undefined;

  let storedIntent: { object_id: string; sha256: string } | undefined;
  if (preExisting?.found !== 1) {
    requireGrant(context, 'task', taskId, params.required_action);
    storedIntent = await putCanonicalJsonObject(
      db,
      objectsRoot,
      context.project_id,
      intentPayload,
      MEDIA_TYPE_OPERATION_INTENT,
    );
  }

  return withTransaction(db, () => {
    const { project } = verifyContextAgainstProject(db, context);

    const existing = db
      .prepare(
        `SELECT operation_id, operation_kind, intent_hash, status, receipt
           FROM operation
          WHERE project_id = ? AND idempotency_key = ?`,
      )
      .get(context.project_id, control.idempotency_key) as
      | {
          operation_id: string;
          operation_kind: string;
          intent_hash: string;
          status: string;
          receipt: string | null;
        }
      | undefined;

    if (existing) {
      if (existing.intent_hash !== intentHash || existing.operation_kind !== command) {
        throw new ResearchCoreError(
          IDEMPOTENCY_CONFLICT,
          '相同 idempotency_key 对应不同语义请求，不执行新语义（A23 / E04）',
          {
            details: {
              reason:
                existing.intent_hash === intentHash
                  ? 'operation_kind_mismatch'
                  : 'intent_hash_mismatch',
              original_operation_id: existing.operation_id,
              original_operation_kind: existing.operation_kind,
              original_status: existing.status,
              idempotency_key: control.idempotency_key,
            },
          },
        );
      }

      const taskOp = loadTaskOperationRow(db, context.project_id, existing.operation_id);
      if (!taskOp) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '既有幂等操作缺少 task_operation 归属记录', {
          details: {
            reason: 'missing_recovery_material',
            operation_id: existing.operation_id,
          },
        });
      }
      // 重放路径：强制复核当前读权限与关联内容对象非删除状态（E05-B、E09）。
      requireGrant(context, 'task', taskOp.task_id, 'read');
      if (typeof taskOp.input_refs.corpus_id === 'string') {
        requireGrant(context, 'corpus', taskOp.input_refs.corpus_id, 'read');
      }
      assertContentObjectVisible(db, context.project_id, taskOp.intent_object_id, taskOp.intent_hash);

      const parsedReceipt =
        existing.receipt === null
          ? undefined
          : (JSON.parse(existing.receipt) as Record<string, unknown>);
      if (parsedReceipt && typeof parsedReceipt.object_id === 'string') {
        assertContentObjectVisible(db, context.project_id, parsedReceipt.object_id);
      }

      return {
        execution_mode: 'async_accepted',
        replayed: true,
        operation_id: existing.operation_id,
        operation_status: existing.status as OperationStatus,
        task_id: taskOp.task_id,
        step_id: taskOp.step_id,
        stage: taskOp.stage,
        input_spec_revision: taskOp.input_spec_revision,
        ...(parsedReceipt !== undefined ? { receipt: parsedReceipt } : {}),
      };
    }

    // 新建受理路径
    if (!storedIntent) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '并发幂等受理冲突，请按原幂等键重试', {
        details: { reason: 'concurrent_accept_retry', task_id: taskId },
      });
    }
    requireGrant(context, 'task', taskId, params.required_action);
    requireGrant(context, 'task', taskId, 'read');

    const task = loadTaskRow(db, context.project_id, taskId);
    if (!task) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
        details: { reason: 'task_not_found', task_id: taskId },
      });
    }
    if (isTerminalTaskStatus(task.status)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `终态任务（${task.status}）不可受理新操作`, {
        details: { reason: 'task_already_terminal', task_id: taskId, status: task.status },
      });
    }
    if (task.status === 'Paused' || task.status === 'Waiting' || task.status === 'Reconciling') {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        `任务当前处于 ${task.status}，请先完成核对或恢复后再受理新操作`,
        {
          details: {
            reason: 'task_not_accepting_operations',
            task_id: taskId,
            status: task.status,
          },
        },
      );
    }
    if (
      control.expected_revision !== undefined &&
      task.control_revision !== control.expected_revision
    ) {
      throw new ResearchCoreError(
        REVISION_CONFLICT,
        'expected_revision 与当前 task.control_revision 不一致',
        {
          details: {
            reason: 'control_revision_mismatch',
            task_id: taskId,
            expected_revision: control.expected_revision,
            current_control_revision: task.control_revision,
          },
        },
      );
    }
    if (
      control.expected_spec_revision !== undefined &&
      task.spec_revision !== control.expected_spec_revision
    ) {
      throw new ResearchCoreError(
        REVISION_CONFLICT,
        'expected_spec_revision 与当前 task.spec_revision 不一致',
        {
          details: {
            reason: 'spec_revision_mismatch',
            task_id: taskId,
            expected_spec_revision: control.expected_spec_revision,
            current_spec_revision: task.spec_revision,
          },
        },
      );
    }

    const specRow = loadTaskSpecRevisionRow(db, context.project_id, taskId, task.spec_revision);
    if (!specRow) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '任务缺少当前规格材料，无法受理新操作', {
        details: { reason: 'missing_recovery_material', task_id: taskId },
      });
    }
    const currentSpec = readCanonicalJsonObject<TaskSpec>(
      db,
      objectsRoot,
      context.project_id,
      specRow.spec_object_id,
      specRow.spec_hash,
    );

    if (params.validateNewCommandInTx) {
      params.validateNewCommandInTx(db, context, currentSpec);
    }

    assertContentObjectVisible(db, context.project_id, storedIntent.object_id, intentHash);

    const begun = beginOperationInTx(
      db,
      {
        project_id: context.project_id,
        operation_kind: command,
        intent: intentPayload,
        idempotency_key: control.idempotency_key,
        ...(control.expected_revision !== undefined
          ? { expected_control_revision: { task_id: taskId, revision: control.expected_revision } }
          : {}),
      },
      intentHash,
    );

    const now = begun.operation.created_at;
    insertTaskOperationRow(db, {
      project_id: context.project_id,
      operation_id: begun.operation.operation_id,
      task_id: taskId,
      step_id: stepId,
      stage,
      input_spec_revision: task.spec_revision,
      input_refs: params.input_refs,
      intent_schema_version: '1.0',
      intent_object_id: storedIntent.object_id,
      intent_hash: intentHash,
      created_at: now,
    });

    // 任务状态联动（N02 §1）：研究步骤 Planned→Running；验证步骤 Running/Planned→Checking。
    let nextTaskStatus: TaskStatus = task.status;
    if (stage === 'validate') {
      if (task.status === 'Planned' || task.status === 'Running') {
        nextTaskStatus = 'Checking';
      }
    } else if (task.status === 'Planned') {
      nextTaskStatus = 'Running';
    }
    if (nextTaskStatus !== task.status) {
      updateTaskStatusAndControlInTx(db, context.project_id, taskId, { status: nextTaskStatus });
    }

    const budgetSnapshot = aggregateTaskBudgetUsage(db, context.project_id, taskId);
    const checkpoint = appendTaskCheckpointRow(db, {
      project_id: context.project_id,
      task_id: taskId,
      stage,
      step_id: stepId,
      kind: 'accepted',
      input_spec_revision: task.spec_revision,
      control_revision: task.control_revision,
      policy_epoch: project.policy_epoch,
      operation_id: begun.operation.operation_id,
      output_refs: {},
      budget_snapshot: budgetSnapshot as unknown as Record<string, unknown>,
      reason_code: null,
      created_at: now,
    });

    return {
      execution_mode: 'async_accepted',
      replayed: false,
      operation_id: begun.operation.operation_id,
      operation_status: 'accepted',
      task_id: taskId,
      step_id: stepId,
      stage,
      input_spec_revision: task.spec_revision,
      checkpoint_revision: checkpoint.checkpoint_revision,
    };
  });
}

// ---------------------------------------------------------------------------
// 3. source.ingest T1 受理（N02 §7.2 接口 #4，async_accepted）
// ---------------------------------------------------------------------------

export type ControlledSourceRef =
  | { kind: 'upload_ref'; upload_ref: string }
  | { kind: 'approved_uri'; uri: string };

export interface SourceIngestPayload {
  task_id: string;
  source_ref: ControlledSourceRef;
  corpus_id?: string;
  parser_profile_id?: string;
  min_quality?: number;
  step_id?: string;
}

export interface NormalizedSourceIngestIntent {
  task_id: string;
  source_ref: ControlledSourceRef;
  corpus_id?: string;
  parser_profile_id?: string;
  min_quality: number;
  step_id: string;
}

function validateControlledSourceRef(raw: unknown): ControlledSourceRef {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'source_ref 必须是受控引用对象', {
      details: { reason: 'schema_validation_failed', field: 'source_ref' },
    });
  }
  const kind = (raw as Record<string, unknown>).kind;
  if (kind === 'upload_ref') {
    const rec = assertPlainObjectWithAllowedKeys(raw, ['kind', 'upload_ref'], 'source.ingest.source_ref');
    const uploadRef = assertRequiredNonEmptyString(
      rec.upload_ref,
      'upload_ref',
      'source.ingest.source_ref',
    );
    // 禁止把任意本地路径或目录遍历伪装为 upload_ref（§7.2 #4）。
    if (
      uploadRef.includes('/') ||
      uploadRef.includes('\\') ||
      uploadRef.includes('..') ||
      uploadRef.includes('\0') ||
      /^[a-zA-Z]:/.test(uploadRef)
    ) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        'source_ref.upload_ref 必须是不透明受控引用，禁止本地路径或目录遍历',
        {
          details: { reason: 'invalid_source_ref', field: 'source_ref.upload_ref' },
        },
      );
    }
    return { kind: 'upload_ref', upload_ref: uploadRef };
  }
  if (kind === 'approved_uri') {
    const rec = assertPlainObjectWithAllowedKeys(raw, ['kind', 'uri'], 'source.ingest.source_ref');
    const uri = assertRequiredNonEmptyString(rec.uri, 'uri', 'source.ingest.source_ref');
    let parsed: URL;
    try {
      parsed = new URL(uri);
    } catch {
      throw new ResearchCoreError(VALIDATION_BLOCKED, 'source_ref.uri 不是合法 URI', {
        details: { reason: 'invalid_source_ref', field: 'source_ref.uri' },
      });
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        'source_ref.uri 仅允许 http/https 受控 URI，禁止 file:// 或本地路径',
        {
          details: { reason: 'disallowed_uri_scheme', field: 'source_ref.uri' },
        },
      );
    }
    return { kind: 'approved_uri', uri };
  }
  throw new ResearchCoreError(
    VALIDATION_BLOCKED,
    'source_ref.kind 仅允许 upload_ref 或 approved_uri（禁止任意本地路径）',
    {
      details: { reason: 'invalid_source_ref', field: 'source_ref.kind' },
    },
  );
}

/**
 * source.ingest T1 异步受理接口（N02 §7.2 #4）。
 * 仅在 T1 登记 accepted 操作、持久化最小受控意图与受理检查点；外部获取/解析与 T2 提交
 * 由 SingleProcessRunner 在事务外执行并在 T2 短事务原子提交。
 */
export async function acceptSourceIngestService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  rawControl: WriteControl,
  payload: SourceIngestPayload,
): Promise<AsyncAcceptedResult> {
  const rec = assertPlainObjectWithAllowedKeys(
    payload,
    ['task_id', 'source_ref', 'corpus_id', 'parser_profile_id', 'min_quality', 'step_id'],
    'source.ingest',
  );
  const taskId = assertRequiredNonEmptyString(rec.task_id, 'task_id', 'source.ingest');
  const sourceRef = validateControlledSourceRef(rec.source_ref);

  let corpusId: string | undefined;
  if (rec.corpus_id !== undefined) {
    corpusId = assertRequiredNonEmptyString(rec.corpus_id, 'corpus_id', 'source.ingest');
  }
  let parserProfileId: string | undefined;
  if (rec.parser_profile_id !== undefined) {
    parserProfileId = assertRequiredNonEmptyString(
      rec.parser_profile_id,
      'parser_profile_id',
      'source.ingest',
    );
  }
  let minQuality = 0.5;
  if (rec.min_quality !== undefined) {
    if (
      typeof rec.min_quality !== 'number' ||
      !Number.isFinite(rec.min_quality) ||
      rec.min_quality < 0 ||
      rec.min_quality > 1
    ) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, 'source.ingest.min_quality 须在 [0, 1] 之间', {
        details: { reason: 'schema_validation_failed', field: 'min_quality' },
      });
    }
    minQuality = rec.min_quality;
  }
  const stepId =
    rec.step_id !== undefined
      ? assertRequiredNonEmptyString(rec.step_id, 'step_id', 'source.ingest')
      : `ingest:${stableHash(sourceRef).slice(0, 16)}`;

  const normalizedIntent: Record<string, unknown> = {
    task_id: taskId,
    source_ref: sourceRef,
    ...(corpusId !== undefined ? { corpus_id: corpusId } : {}),
    ...(parserProfileId !== undefined ? { parser_profile_id: parserProfileId } : {}),
    min_quality: minQuality,
    step_id: stepId,
  };

  return acceptAsyncTaskOperation({
    db,
    objectsRoot,
    context: rawCtx,
    control: rawControl,
    command: 'source.ingest',
    task_id: taskId,
    step_id: stepId,
    stage: 'ingest',
    required_action: 'ingest',
    normalized_intent: normalizedIntent,
    input_refs: {
      source_ref: sourceRef,
      ...(corpusId !== undefined ? { corpus_id: corpusId } : {}),
    },
    validateNewCommandInTx: (txDb, ctx, currentSpec) => {
      if (corpusId !== undefined) {
        if (!corpusExistsInProject(txDb, ctx.project_id, corpusId)) {
          throw new ResearchCoreError(VALIDATION_BLOCKED, '目标资料集不存在或不属于当前项目', {
            details: { reason: 'corpus_not_found', corpus_id: corpusId },
          });
        }
        if (!currentSpec.corpus_ids.includes(corpusId)) {
          throw new ResearchCoreError(VALIDATION_BLOCKED, '目标资料集不在当前任务规格授权范围内', {
            details: { reason: 'corpus_not_in_task_spec', corpus_id: corpusId },
          });
        }
        if (
          !hasGrant(ctx, 'corpus', corpusId, 'ingest') &&
          !hasGrant(ctx, 'corpus', corpusId, 'write')
        ) {
          requireGrant(ctx, 'corpus', corpusId, 'ingest');
        }
      }
    },
  });
}

// ---------------------------------------------------------------------------
// 4. 任务暂停控制辅助（N02 §1：用户暂停 Running/Checking → Paused）
// ---------------------------------------------------------------------------

export interface PauseResearchTaskPayload {
  task_id: string;
  reason?: string;
}

export interface PauseResearchTaskData {
  task_id: string;
  task_status: 'Paused';
  control_revision: number;
  checkpoint_revision: number;
}

export async function pauseResearchTaskService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  rawControl: WriteControl,
  payload: PauseResearchTaskPayload,
): Promise<SyncCommandResult<PauseResearchTaskData>> {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const control = validateWriteControl(rawControl, { requireExpectedRevision: true });
  const rec = assertPlainObjectWithAllowedKeys(payload, ['task_id', 'reason'], 'research.pause');
  const taskId = assertRequiredNonEmptyString(rec.task_id, 'task_id', 'research.pause');
  const reason =
    rec.reason !== undefined
      ? assertRequiredNonEmptyString(rec.reason, 'reason', 'research.pause')
      : undefined;

  return runIdempotentSyncCommand<PauseResearchTaskData>({
    db,
    objectsRoot,
    context,
    control,
    command: 'research.pause',
    stage: 'control',
    normalizedIntent: {
      task_id: taskId,
      ...(reason !== undefined ? { reason } : {}),
    },
    authorizeReplayInTx: (stored) => {
      requireGrant(context, 'task', stored.task_id, 'read');
    },
    executeInTx: (_operationId, now) => {
      const { project } = verifyContextAgainstProject(db, context);
      requireGrant(context, 'task', taskId, 'write');
      const task = loadTaskRow(db, context.project_id, taskId);
      if (!task) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
          details: { reason: 'task_not_found', task_id: taskId },
        });
      }
      if (isTerminalTaskStatus(task.status)) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, `终态任务（${task.status}）不可暂停`, {
          details: { reason: 'task_already_terminal', task_id: taskId, status: task.status },
        });
      }
      if (task.control_revision !== control.expected_revision) {
        throw new ResearchCoreError(
          REVISION_CONFLICT,
          'expected_revision 与当前 task.control_revision 不一致',
          {
            details: {
              reason: 'control_revision_mismatch',
              task_id: taskId,
              current_control_revision: task.control_revision,
            },
          },
        );
      }

      const updated = updateTaskStatusAndControlInTx(db, context.project_id, taskId, {
        status: 'Paused',
        incrementControlRevision: true,
      });
      const usage = aggregateTaskBudgetUsage(db, context.project_id, taskId);
      const checkpoint = appendTaskCheckpointRow(db, {
        project_id: context.project_id,
        task_id: taskId,
        stage: 'control',
        step_id: 'task:control',
        kind: 'blocked',
        input_spec_revision: updated.spec_revision,
        control_revision: updated.control_revision,
        policy_epoch: project.policy_epoch,
        operation_id: null,
        output_refs: {
          previous_status: task.status,
          ...(reason !== undefined ? { reason } : {}),
        },
        budget_snapshot: usage as unknown as Record<string, unknown>,
        reason_code: 'USER_PAUSED',
        created_at: now,
      });

      return {
        data: {
          task_id: taskId,
          task_status: 'Paused',
          control_revision: updated.control_revision,
          checkpoint_revision: checkpoint.checkpoint_revision,
        },
        taskLink: {
          task_id: taskId,
          step_id: `task:pause:${updated.control_revision}`,
          input_spec_revision: updated.spec_revision,
          input_refs: { previous_control_revision: task.control_revision },
        },
      };
    },
  });
}

// ---------------------------------------------------------------------------
// 5. research.cancel（N02 §7.2 接口 #14，E06）
// ---------------------------------------------------------------------------

export interface CancelResearchTaskPayload {
  task_id: string;
  reason?: string;
}

export interface HeldUnknownAttemptRef {
  operation_id: string;
  attempt: number;
  external_request_id: string | null;
  budget_reserved: BudgetTotals;
}

export interface CancelResearchTaskData {
  task_id: string;
  task_status: 'Cancelled';
  control_revision: number;
  cancelled_operation_ids: string[];
  held_unknown_attempt_refs: HeldUnknownAttemptRef[];
  checkpoint_revision: number;
}

export interface CancelResearchTaskOptions {
  /** 事务提交成功后通知在途执行者停止的回调（N02 §1：事务提交后通知执行者停止）。 */
  onAfterCancelCommit?: (cancelledOperationIds: readonly string[]) => void;
}

/**
 * 取消活动任务（research.cancel，N02 §1、§7.2 #14、E06）：
 *   - 单短事务内：核对 expected_revision 与非终态 → 更新任务为 Cancelled 且 control_revision+1
 *     → 取消全部非终态操作并递增其 lease_generation（阻断旧 worker 迟到回执）
 *     → 已派发且结果未知的外部尝试保留 held_unknown 预算占用并记入 held_unknown_attempt_refs
 *     → 追加 USER_CANCELLED 检查点；
 *   - 事务提交后触发 onAfterCancelCommit 通知本进程内执行者中止。
 */
export async function cancelResearchTaskService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  rawControl: WriteControl,
  payload: CancelResearchTaskPayload,
  options: CancelResearchTaskOptions = {},
): Promise<SyncCommandResult<CancelResearchTaskData>> {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const control = validateWriteControl(rawControl, { requireExpectedRevision: true });
  const rec = assertPlainObjectWithAllowedKeys(payload, ['task_id', 'reason'], 'research.cancel');
  const taskId = assertRequiredNonEmptyString(rec.task_id, 'task_id', 'research.cancel');
  const reason =
    rec.reason !== undefined
      ? assertRequiredNonEmptyString(rec.reason, 'reason', 'research.cancel')
      : undefined;

  const result = await runIdempotentSyncCommand<CancelResearchTaskData>({
    db,
    objectsRoot,
    context,
    control,
    command: 'research.cancel',
    stage: 'control',
    normalizedIntent: {
      task_id: taskId,
      ...(reason !== undefined ? { reason } : {}),
    },
    authorizeReplayInTx: (stored) => {
      requireGrant(context, 'task', stored.task_id, 'read');
    },
    executeInTx: (_operationId, now) => {
      const { project } = verifyContextAgainstProject(db, context);
      requireGrant(context, 'task', taskId, 'write');

      const task = loadTaskRow(db, context.project_id, taskId);
      if (!task) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
          details: { reason: 'task_not_found', task_id: taskId },
        });
      }
      if (isTerminalTaskStatus(task.status)) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, `终态任务（${task.status}）不可发起新取消命令`, {
          details: { reason: 'task_already_terminal', task_id: taskId, status: task.status },
        });
      }
      if (task.control_revision !== control.expected_revision) {
        throw new ResearchCoreError(
          REVISION_CONFLICT,
          'expected_revision 与当前 task.control_revision 不一致',
          {
            details: {
              reason: 'control_revision_mismatch',
              task_id: taskId,
              current_control_revision: task.control_revision,
            },
          },
        );
      }

      const updatedTask = updateTaskStatusAndControlInTx(db, context.project_id, taskId, {
        status: 'Cancelled',
        incrementControlRevision: true,
      });

      const activeOps = listTaskOperationsByTask(db, context.project_id, taskId, {
        statuses: ['accepted', 'running', 'reconciling'],
      });
      const cancelledOperationIds: string[] = [];
      const heldUnknownRefs: HeldUnknownAttemptRef[] = [];

      for (const op of activeOps) {
        cancelOperationInTx(db, {
          project_id: context.project_id,
          operation_id: op.operation_id,
        });
        cancelledOperationIds.push(op.operation_id);

        const attempts = listOperationAttemptsByOperation(db, context.project_id, op.operation_id);
        for (const attempt of attempts) {
          const hasUnsettledBudget =
            attempt.budget_state === 'reserved' || attempt.budget_state === 'held_unknown';
          const isOpenStatus = attempt.status === 'running' || attempt.status === 'reconciling';
          if (!hasUnsettledBudget && !isOpenStatus) {
            continue;
          }
          // N02 §1 / §7.2 #14：已派发外部副作用且结果未知的尝试保留预算占用（held_unknown），
          // 后续仅允许核对外部事实与费用结算，绝不静默归零或推进已取消任务。
          const isDispatchedExternalUnknown =
            attempt.side_effect_class === 'external_side_effect' &&
            attempt.dispatched_at !== null &&
            attempt.result_object_id === null;
          if (isDispatchedExternalUnknown) {
            updateOperationAttemptRow(db, context.project_id, op.operation_id, attempt.attempt, {
              status: 'reconciling',
              budget_state: 'held_unknown',
              note: 'task_cancelled_pending_reconcile',
              updated_at: now,
            });
            heldUnknownRefs.push({
              operation_id: op.operation_id,
              attempt: attempt.attempt,
              external_request_id: attempt.external_request_id,
              budget_reserved: attempt.budget_reserved,
            });
          } else {
            updateOperationAttemptRow(db, context.project_id, op.operation_id, attempt.attempt, {
              status: 'cancelled',
              ...(attempt.budget_state === 'reserved' ? { budget_state: 'released' } : {}),
              note: 'task_cancelled_before_external_dispatch',
              updated_at: now,
            });
          }
        }
      }

      const usage = aggregateTaskBudgetUsage(db, context.project_id, taskId);
      const checkpoint = appendTaskCheckpointRow(db, {
        project_id: context.project_id,
        task_id: taskId,
        stage: 'control',
        step_id: 'task:control',
        kind: 'blocked',
        input_spec_revision: updatedTask.spec_revision,
        control_revision: updatedTask.control_revision,
        policy_epoch: project.policy_epoch,
        operation_id: null,
        output_refs: {
          cancelled_operation_ids: cancelledOperationIds,
          held_unknown_attempt_refs: heldUnknownRefs,
          ...(reason !== undefined ? { reason } : {}),
        },
        budget_snapshot: usage as unknown as Record<string, unknown>,
        reason_code: 'USER_CANCELLED',
        created_at: now,
      });

      const data: CancelResearchTaskData = {
        task_id: taskId,
        task_status: 'Cancelled',
        control_revision: updatedTask.control_revision,
        cancelled_operation_ids: cancelledOperationIds,
        held_unknown_attempt_refs: heldUnknownRefs,
        checkpoint_revision: checkpoint.checkpoint_revision,
      };
      return {
        data,
        taskLink: {
          task_id: taskId,
          step_id: `task:cancel:${updatedTask.control_revision}`,
          input_spec_revision: updatedTask.spec_revision,
          input_refs: {
            previous_control_revision: task.control_revision,
            cancelled_operation_ids: cancelledOperationIds,
          },
        },
      };
    },
  });

  // N02 §1：事务提交后再通知执行者停止。
  if (!result.replayed && options.onAfterCancelCommit) {
    options.onAfterCancelCommit(result.data.cancelled_operation_ids);
  }
  return result;
}

// ---------------------------------------------------------------------------
// 6. research.resume（N02 §4 重启判定 & §7.2 接口 #13）
// ---------------------------------------------------------------------------

export interface ResumeResolutionInput {
  approved?: boolean;
  note?: string;
  resolved_reason?: string;
}

export interface ResumeResearchTaskPayload {
  task_id: string;
  resolution?: ResumeResolutionInput;
}

export type ResumeDecision = 'resumed' | 'reconciling' | 'waiting' | 'blocked';

export interface ResumeResearchTaskData {
  task_id: string;
  decision: ResumeDecision;
  task_status: TaskStatus;
  control_revision: number;
  next_operation_ids: string[];
  ready_to_commit_operation_ids: string[];
  reconciling_operation_ids: string[];
  stale_operation_ids: string[];
  missing_recovery_material: string[];
  display_status?: '等待核对';
  reason_code?: string;
}

/** 校验任务当前恢复材料完整性（规格、验证政策与非终态操作最小意图对象均存在且可读）。 */
export function inspectTaskRecoveryMaterials(
  db: DatabaseSync,
  objectsRoot: string,
  projectId: string,
  taskId: string,
  specRevision: number,
): {
  spec: TaskSpec | null;
  missing: string[];
} {
  const missing: string[] = [];
  let spec: TaskSpec | null = null;

  const specRow = loadTaskSpecRevisionRow(db, projectId, taskId, specRevision);
  if (!specRow) {
    missing.push('missing_task_spec');
  } else {
    try {
      spec = readCanonicalJsonObject<TaskSpec>(
        db,
        objectsRoot,
        projectId,
        specRow.spec_object_id,
        specRow.spec_hash,
      );
    } catch (error) {
      if (error instanceof ResearchCoreError && error.code === ACCESS_REVOKED) {
        throw error;
      }
      missing.push('spec_object_unreadable');
    }

    const policyRow = loadValidationPolicyRevisionRow(db, projectId, specRow.validation_policy_id);
    if (!policyRow) {
      missing.push('missing_policy_revision');
    } else {
      try {
        assertContentObjectVisible(db, projectId, policyRow.policy_object_id, policyRow.policy_hash);
      } catch (error) {
        if (error instanceof ResearchCoreError && error.code === ACCESS_REVOKED) {
          throw error;
        }
        missing.push('policy_object_unreadable');
      }
    }
  }

  const activeOps = listTaskOperationsByTask(db, projectId, taskId, {
    statuses: ['accepted', 'running', 'reconciling'],
  });
  for (const op of activeOps) {
    try {
      readCanonicalJsonObject<Record<string, unknown>>(
        db,
        objectsRoot,
        projectId,
        op.intent_object_id,
        op.intent_hash,
      );
    } catch (error) {
      if (error instanceof ResearchCoreError && error.code === ACCESS_REVOKED) {
        throw error;
      }
      missing.push(`operation_intent_unreadable:${op.operation_id}`);
    }
  }

  return { spec, missing };
}

/**
 * 显式恢复任务（research.resume，N02 §4、§7.2 #13）：
 *   - 严格核对当前授权、实时 policy_epoch、expected_revision 与恢复材料完整性；
 *   - 存在已派发外部调用且缺少可核验结果的尝试时：登记 reconciling + held_unknown +
 *     Reconciling（展示「等待核对」+ RESULT_UNKNOWN），停止自动重试；
 *   - Waiting 任务须经 resolution.approved=true 确认；
 *   - 墙钟超时或预算仍耗尽（含因 BUDGET_EXHAUSTED 暂停后未追加预算）时抛 BUDGET_EXHAUSTED；
 *   - 仅对属于当前 spec_revision 的安全未派发/确定性中断操作推进代次并返回 next_operation_ids。
 */
export async function resumeResearchTaskService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  rawControl: WriteControl,
  payload: ResumeResearchTaskPayload,
): Promise<SyncCommandResult<ResumeResearchTaskData>> {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const control = validateWriteControl(rawControl, { requireExpectedRevision: true });
  const rec = assertPlainObjectWithAllowedKeys(payload, ['task_id', 'resolution'], 'research.resume');
  const taskId = assertRequiredNonEmptyString(rec.task_id, 'task_id', 'research.resume');

  let resolution: ResumeResolutionInput | undefined;
  if (rec.resolution !== undefined) {
    const resRec = assertPlainObjectWithAllowedKeys(
      rec.resolution,
      ['approved', 'note', 'resolved_reason'],
      'research.resume.resolution',
    );
    resolution = {};
    if (resRec.approved !== undefined) {
      if (typeof resRec.approved !== 'boolean') {
        throw new ResearchCoreError(VALIDATION_BLOCKED, 'resolution.approved 必须是布尔值', {
          details: { reason: 'schema_validation_failed', field: 'resolution.approved' },
        });
      }
      resolution.approved = resRec.approved;
    }
    if (resRec.note !== undefined) {
      resolution.note = assertRequiredNonEmptyString(resRec.note, 'note', 'research.resume.resolution');
    }
    if (resRec.resolved_reason !== undefined) {
      resolution.resolved_reason = assertRequiredNonEmptyString(
        resRec.resolved_reason,
        'resolved_reason',
        'research.resume.resolution',
      );
    }
  }

  return runIdempotentSyncCommand<ResumeResearchTaskData>({
    db,
    objectsRoot,
    context,
    control,
    command: 'research.resume',
    stage: 'control',
    normalizedIntent: {
      task_id: taskId,
      ...(resolution !== undefined ? { resolution } : {}),
    },
    authorizeReplayInTx: (stored) => {
      requireGrant(context, 'task', stored.task_id, 'read');
    },
    executeInTx: (_operationId, now) => {
      const { project } = verifyContextAgainstProject(db, context);
      requireGrant(context, 'task', taskId, 'write');
      requireGrant(context, 'task', taskId, 'read');

      const task = loadTaskRow(db, context.project_id, taskId);
      if (!task) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
          details: { reason: 'task_not_found', task_id: taskId },
        });
      }
      if (isTerminalTaskStatus(task.status)) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, `终态任务（${task.status}）不可恢复`, {
          details: { reason: 'task_already_terminal', task_id: taskId, status: task.status },
        });
      }
      if (task.control_revision !== control.expected_revision) {
        throw new ResearchCoreError(
          REVISION_CONFLICT,
          'expected_revision 与当前 task.control_revision 不一致',
          {
            details: {
              reason: 'control_revision_mismatch',
              task_id: taskId,
              current_control_revision: task.control_revision,
            },
          },
        );
      }

      const { spec, missing } = inspectTaskRecoveryMaterials(
        db,
        objectsRoot,
        context.project_id,
        taskId,
        task.spec_revision,
      );
      if (missing.length > 0 || !spec) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务缺少完整恢复材料，无法恢复执行（N02 §4）', {
          details: {
            reason: 'missing_recovery_material',
            task_id: taskId,
            missing_recovery_material: missing,
          },
        });
      }

      // 恢复前复查全部关联资料集当前读权限（N02 §4、E09）。
      for (const corpusId of spec.corpus_ids) {
        requireGrant(context, 'corpus', corpusId, 'read');
      }

      const activeOps = listTaskOperationsByTask(db, context.project_id, taskId, {
        statuses: ['accepted', 'running', 'reconciling'],
      });

      const reconcilingOpIds: string[] = [];
      let transitionedToReconciling = false;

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
              note: 'resume_dispatched_unknown_result',
            });
            updateOperationAttemptRow(db, context.project_id, op.operation_id, latestAttempt.attempt, {
              status: 'reconciling',
              budget_state: 'held_unknown',
              note: 'resume_dispatched_unknown_result',
              updated_at: now,
            });
            reconcilingOpIds.push(op.operation_id);
            transitionedToReconciling = true;
          }
        }
      }

      if (reconcilingOpIds.length > 0) {
        const usage = aggregateTaskBudgetUsage(db, context.project_id, taskId);
        let updatedTask = task;
        if (task.status !== 'Reconciling') {
          updatedTask = updateTaskStatusAndControlInTx(db, context.project_id, taskId, {
            status: 'Reconciling',
          });
        }
        if (transitionedToReconciling || task.status !== 'Reconciling') {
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
            budget_snapshot: usage as unknown as Record<string, unknown>,
            reason_code: 'RESULT_UNKNOWN',
            created_at: now,
          });
        }
        return {
          data: {
            task_id: taskId,
            decision: 'reconciling',
            display_status: '等待核对',
            reason_code: 'RESULT_UNKNOWN',
            task_status: 'Reconciling',
            control_revision: updatedTask.control_revision,
            next_operation_ids: [],
            ready_to_commit_operation_ids: [],
            reconciling_operation_ids: reconcilingOpIds,
            stale_operation_ids: [],
            missing_recovery_material: [],
          },
          taskLink: {
            task_id: taskId,
            step_id: `task:resume:reconciling:${updatedTask.control_revision}`,
            input_spec_revision: updatedTask.spec_revision,
            input_refs: { reconciling_operation_ids: reconcilingOpIds },
          },
        };
      }

      // Waiting 需显式确认输入/审批已补齐。
      if (task.status === 'Waiting' && resolution?.approved !== true) {
        return {
          data: {
            task_id: taskId,
            decision: 'waiting',
            task_status: 'Waiting',
            control_revision: task.control_revision,
            next_operation_ids: [],
            ready_to_commit_operation_ids: [],
            reconciling_operation_ids: [],
            stale_operation_ids: [],
            missing_recovery_material: [],
            reason_code: 'WAITING_APPROVAL',
          },
          taskLink: {
            task_id: taskId,
            step_id: `task:resume:waiting:${task.control_revision}`,
            input_spec_revision: task.spec_revision,
            input_refs: { status: 'Waiting' },
          },
        };
      }

      // 预算与墙钟截止时间复核（E12 / §7.3）。
      const usage = aggregateTaskBudgetUsage(db, context.project_id, taskId);
      const budgetAvail = checkTaskBudgetAvailability(spec.budget, usage, zeroBudgetTotals(), now);
      if (!budgetAvail.ok) {
        throw new ResearchCoreError(
          BUDGET_EXHAUSTED,
          budgetAvail.deadline_exceeded
            ? '任务墙钟截止时间已过，请追加预算/延长截止时间后再恢复'
            : '任务预算已耗尽，请追加预算后再恢复',
          {
            details: {
              reason: budgetAvail.deadline_exceeded ? 'deadline_exceeded' : 'budget_limit_reached',
              task_id: taskId,
              exceeded_dimensions: budgetAvail.exceeded_dimensions,
              usage: budgetAvail.usage,
              limits: budgetAvail.limits,
              remaining: budgetAvail.remaining,
            },
          },
        );
      }

      // 若任务因 BUDGET_EXHAUSTED 暂停，且导致暂停的维度剩余额度仍为 0，拒绝无追加预算的恢复。
      if (task.status === 'Paused') {
        const latestCp = listTaskCheckpoints(db, context.project_id, taskId, 1)[0];
        if (latestCp && latestCp.kind === 'blocked' && latestCp.reason_code === 'BUDGET_EXHAUSTED') {
          const prevDims = Array.isArray(latestCp.output_refs.exceeded_dimensions)
            ? (latestCp.output_refs.exceeded_dimensions as Array<keyof BudgetTotals>)
            : [];
          const stillZeroDims = prevDims.filter((dim) => budgetAvail.remaining[dim] <= 0);
          if (stillZeroDims.length > 0) {
            throw new ResearchCoreError(
              BUDGET_EXHAUSTED,
              '任务因预算耗尽暂停且受限维度尚未追加额度，无法恢复执行（E12）',
              {
                details: {
                  reason: 'budget_not_increased_after_pause',
                  task_id: taskId,
                  exceeded_dimensions: stillZeroDims,
                  usage: budgetAvail.usage,
                  limits: budgetAvail.limits,
                  remaining: budgetAvail.remaining,
                },
              },
            );
          }
        }
      }

      const nextOpIds: string[] = [];
      const readyToCommitOpIds: string[] = [];
      const staleOpIds: string[] = [];
      let hasValidateStep = false;

      for (const op of activeOps) {
        if (op.input_spec_revision !== task.spec_revision) {
          staleOpIds.push(op.operation_id);
          continue;
        }
        if (op.stage === 'validate') {
          hasValidateStep = true;
        }
        if (op.status === 'accepted') {
          nextOpIds.push(op.operation_id);
          continue;
        }
        if (op.status === 'running') {
          const latestAttempt = loadLatestOperationAttemptRow(db, context.project_id, op.operation_id);
          if (latestAttempt && latestAttempt.result_object_id !== null && latestAttempt.result_hash !== null) {
            // §4 第 5 行：已有可核验结果对象 → 推进代次废止旧执行者，交由新执行者复核提交 T2。
            assertContentObjectVisible(
              db,
              context.project_id,
              latestAttempt.result_object_id,
              latestAttempt.result_hash,
            );
            bumpGenerationInTx(db, { project_id: context.project_id, operation_id: op.operation_id });
            readyToCommitOpIds.push(op.operation_id);
            nextOpIds.push(op.operation_id);
          } else {
            // §4 第 3/4 行：未派发或确定性步骤中断 → 释放原尝试预算，推进代次并回置 accepted。
            if (latestAttempt) {
              updateOperationAttemptRow(db, context.project_id, op.operation_id, latestAttempt.attempt, {
                status: 'cancelled',
                ...(latestAttempt.budget_state === 'reserved' ? { budget_state: 'released' } : {}),
                note: 'resume_interrupted_before_external_dispatch',
                updated_at: now,
              });
            }
            requeueInterruptedOperationInTx(db, {
              project_id: context.project_id,
              operation_id: op.operation_id,
            });
            nextOpIds.push(op.operation_id);
          }
        }
      }

      const targetStatus: TaskStatus = hasValidateStep ? 'Checking' : 'Running';
      const updatedTask = updateTaskStatusAndControlInTx(db, context.project_id, taskId, {
        status: targetStatus,
        incrementControlRevision: true,
      });
      const updatedUsage = aggregateTaskBudgetUsage(db, context.project_id, taskId);

      appendTaskCheckpointRow(db, {
        project_id: context.project_id,
        task_id: taskId,
        stage: 'control',
        step_id: 'task:control',
        kind: 'committed',
        input_spec_revision: updatedTask.spec_revision,
        control_revision: updatedTask.control_revision,
        policy_epoch: project.policy_epoch,
        operation_id: null,
        output_refs: {
          decision: 'resumed',
          next_operation_ids: nextOpIds,
          ready_to_commit_operation_ids: readyToCommitOpIds,
          stale_operation_ids: staleOpIds,
          ...(resolution !== undefined ? { resolution } : {}),
        },
        budget_snapshot: updatedUsage as unknown as Record<string, unknown>,
        reason_code: null,
        created_at: now,
      });

      return {
        data: {
          task_id: taskId,
          decision: 'resumed',
          task_status: updatedTask.status,
          control_revision: updatedTask.control_revision,
          next_operation_ids: nextOpIds,
          ready_to_commit_operation_ids: readyToCommitOpIds,
          reconciling_operation_ids: [],
          stale_operation_ids: staleOpIds,
          missing_recovery_material: [],
        },
        taskLink: {
          task_id: taskId,
          step_id: `task:resume:${updatedTask.control_revision}`,
          input_spec_revision: updatedTask.spec_revision,
          input_refs: {
            previous_control_revision: task.control_revision,
            next_operation_ids: nextOpIds,
          },
        },
      };
    },
  });
}
