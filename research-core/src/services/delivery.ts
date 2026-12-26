// N06 受控交付门禁、不可变交付回执台账与交付后受控产物读取服务
// （docs/contracts/research-loop.md §6.2.7、§7.2 #12、§7.3、§8.3–§8.4；
//   E03、E05-B、E08、E09/D09、E10、E11）。
//
// 核心不变量：
//   - report.deliver 在单个 BEGIN IMMEDIATE 短事务内严格按 N02 §8.4 执行 12 步原子核对；
//   - 任一 9 键 input_hashes 失配或任务规格推进 → STALE_VALIDATION（E08）；
//   - 任一授权撤回、policy_epoch 变化、快照撤销、底层源或产物删除 → ACCESS_REVOKED（D09/E09）；
//   - 乐观控制修订或执行代次失配 → REVISION_CONFLICT（A22/E06）；
//   - delivery_eligibility='blocked'、reviewed 缺人工复核或 partial_only 未确认 → VALIDATION_BLOCKED；
//   - 幂等重放（E05-B）前必须复核第 2、9、10 步实时权限与非删除状态；
//   - 交付后通过服务再次读取产物仍须实时鉴权，并如实提示“已下载到客户端设备的字节无法事后远程召回”。

import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { canonicalJsonStringify } from '../canonical.ts';
import { readContentObject } from '../content.ts';
import {
  ACCESS_REVOKED,
  IDEMPOTENCY_CONFLICT,
  REVISION_CONFLICT,
  ResearchCoreError,
  STALE_VALIDATION,
  VALIDATION_BLOCKED,
} from '../errors.ts';
import { parseSpecRevision } from '../migrations/revision-mapping.ts';
import { computeIntentHash, inspectOperation } from '../operations.ts';
import {
  assertContentObjectVisible,
  MEDIA_TYPE_OPERATION_INTENT,
  putCanonicalJsonObject,
  readCanonicalJsonObject,
} from '../persistence/canonical-objects.ts';
import {
  aggregateTaskBudgetUsage,
  appendTaskCheckpointRow,
  buildSnapshotRegistryFromDb,
  checkTaskBudgetAvailability,
  insertDeliveryReceiptRow,
  isTerminalTaskStatus,
  listDeliveryReceiptsByTask,
  loadDeliveryReceiptRow,
  loadOperationAttemptRow,
  loadReportPayloadRow,
  loadReportRevisionRow,
  loadResearchSnapshotRow,
  loadSourceVersionMetadataMap,
  loadTaskRow,
  loadTaskSpecRevisionRow,
  loadValidationPolicyRevisionRow,
  loadValidationRunRow,
  updateReportRevisionValidationStateInTx,
  updateTaskStatusAndControlInTx,
  zeroBudgetTotals,
  type DeliveryReceiptRow,
  type TaskStatus,
} from '../persistence/repositories.ts';
import { withTransaction } from '../storage.ts';
import type {
  EvidenceLinkRevision,
  OperationStatus,
  ReviewLevel,
  ValidationInputHashes,
} from '../types.ts';
import {
  assertPlainObjectWithAllowedKeys,
  assertRequiredNonEmptyString,
  requireGrant,
  validateWriteControl,
  verifyContextAgainstProject,
  type RequestContext,
  type SyncCommandResult,
  type WriteControl,
} from './context.ts';
import type { ImmutableValidationPolicySpec, TaskSpec } from './tasks.ts';
import {
  collectValidationReviewRecords,
  computeValidationInputHashes,
  verifyHumanReviewForKeyClaims,
} from './validation.ts';

/** 交付后客户端召回边界的诚实声明（N02 §8.4 第 12 步）。 */
export const DELIVERY_RECALL_BOUNDARY_NOTICE =
  '经服务再次读取交付产物仍受实时授权、策略纪元与删除状态约束；已被用户下载或传输至客户端设备的字节无法事后远程召回。' as const;

// ---------------------------------------------------------------------------
// 内部辅助：9 键输入哈希比对与第 2/9/10 步实时授权及完整性复核
// ---------------------------------------------------------------------------

const FROZEN_INPUT_HASH_KEYS: readonly (keyof ValidationInputHashes)[] = [
  'task_spec_hash',
  'snapshot_manifest_hash',
  'report_tree_hash',
  'citation_manifest_hash',
  'artifact_sha256',
  'validation_policy_hash',
  'validator_build_hash',
  'renderer_build_hash',
  'review_records_set_hash',
];

function diffInputHashes(
  recorded: ValidationInputHashes,
  expected: ValidationInputHashes,
): (keyof ValidationInputHashes)[] {
  const mismatched: (keyof ValidationInputHashes)[] = [];
  for (const key of FROZEN_INPUT_HASH_KEYS) {
    if (recorded[key] !== expected[key]) {
      mismatched.push(key);
    }
  }
  return mismatched;
}

function readAndVerifyArtifactDiskBytes(
  db: DatabaseSync,
  objectsRoot: string,
  projectId: string,
  artifactObjectId: string,
  expectedArtifactHash: string,
): { bytes: Uint8Array; markdown: string } {
  // object_state === 'deleted' → ACCESS_REVOKED；'temporary' / 缺失 / sha256 不一致 → VALIDATION_BLOCKED。
  assertContentObjectVisible(db, projectId, artifactObjectId, expectedArtifactHash);
  let bytes: Uint8Array;
  try {
    bytes = readContentObject(db, objectsRoot, projectId, artifactObjectId);
  } catch {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '交付产物文件缺失或不可读取（E11 / §8.4 #9）', {
      details: { reason: 'artifact_unreadable', object_id: artifactObjectId },
    });
  }
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  if (actualSha !== expectedArtifactHash) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      '交付产物字节 SHA-256 与记录的 artifact_hash 不一致（E11 / §8.4 #9）',
      {
        details: {
          reason: 'artifact_hash_mismatch',
          object_id: artifactObjectId,
          expected_hash: expectedArtifactHash,
          actual_hash: actualSha,
        },
      },
    );
  }
  let markdown: string;
  try {
    markdown = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '交付产物不是合法 UTF-8 文本（E11）', {
      details: { reason: 'artifact_invalid_utf8', object_id: artifactObjectId },
    });
  }
  return { bytes, markdown };
}

function verifySnapshotAndSourcesNotDeleted(
  db: DatabaseSync,
  projectId: string,
  snapshotId: string,
  livePolicyEpoch: string,
): { snapshot: NonNullable<ReturnType<typeof loadResearchSnapshotRow>> } {
  const snapshot = loadResearchSnapshotRow(db, projectId, snapshotId);
  if (!snapshot) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告关联的研究快照不存在', {
      details: { reason: 'snapshot_not_found', snapshot_id: snapshotId },
    });
  }
  if (snapshot.state === 'revoked') {
    throw new ResearchCoreError(ACCESS_REVOKED, '研究快照已撤销，禁止交付或读取（D09 / E09）', {
      details: { reason: 'snapshot_revoked', snapshot_id: snapshotId },
    });
  }
  if (snapshot.policy_epoch !== livePolicyEpoch) {
    throw new ResearchCoreError(
      ACCESS_REVOKED,
      '快照策略纪元落后于当前项目 policy_epoch，禁止交付或读取（E09 / §8.4 #10）',
      {
        details: { reason: 'policy_epoch_mismatch', snapshot_id: snapshotId },
      },
    );
  }
  const svMeta = loadSourceVersionMetadataMap(db, projectId, snapshot.source_version_ids);
  for (const svId of snapshot.source_version_ids) {
    const info = svMeta.get(svId);
    if (!info) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '快照引用的资料版本不存在或不属于当前项目', {
        details: { reason: 'source_version_not_found', source_version_id: svId },
      });
    }
    if (info.object_state === 'deleted') {
      throw new ResearchCoreError(
        ACCESS_REVOKED,
        '快照底层资料内容已删除，禁止交付或读取（D09 / E09 / §8.4 #10）',
        {
          details: { reason: 'source_content_deleted', source_version_id: svId },
        },
      );
    }
    if (info.object_state !== 'visible') {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '快照底层资料内容未处于 visible 状态（A21）', {
        details: { reason: 'content_object_not_visible', source_version_id: svId },
      });
    }
  }
  return { snapshot };
}

// ---------------------------------------------------------------------------
// 1. report.deliver（T2 短事务 12 步原子门禁，N02 §7.2 #12 & §8.4）
// ---------------------------------------------------------------------------

export interface DeliverReportPayload {
  report_revision_id: string;
  validation_run_id: string;
  /** 交付 partial_only 阶段稿时必须显式确认为 true（默认 false）。 */
  accept_partial?: boolean;
}

export interface DeliverReportTrackedAttempt {
  operation_id: string;
  attempt: number;
  generation: number;
}

export interface DeliverReportOptions {
  /** 可选：若经追踪/异步步骤提交交付，传入尝试代次以执行 §8.4 第 4 步校验。 */
  tracked_attempt?: DeliverReportTrackedAttempt;
}

export interface DeliverReportData {
  delivery_id: string;
  task_id: string;
  report_revision_id: string;
  validation_run_id: string;
  delivery_status: 'delivered_complete' | 'delivered_partial';
  review_level: ReviewLevel;
  artifact_object_id: string;
  artifact_hash: string;
  task_status: TaskStatus;
  control_revision: number;
  policy_epoch: string;
  recall_boundary_notice: string;
  created_at: string;
}

/**
 * 执行受控报告交付（report.deliver，N02 §8.4 12 步原子短事务）。
 * 任意一步失败立即整笔回滚，不写入 delivery_receipt，不修改 report_revision 或 task。
 */
export async function deliverReportService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  rawControl: WriteControl,
  payload: DeliverReportPayload,
  options: DeliverReportOptions = {},
): Promise<SyncCommandResult<DeliverReportData>> {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const control = validateWriteControl(rawControl, { requireExpectedRevision: true });

  const rec = assertPlainObjectWithAllowedKeys(
    payload,
    ['report_revision_id', 'validation_run_id', 'accept_partial'],
    'report.deliver',
  );
  const reportRevisionId = assertRequiredNonEmptyString(
    rec.report_revision_id,
    'report_revision_id',
    'report.deliver',
  );
  const validationRunId = assertRequiredNonEmptyString(
    rec.validation_run_id,
    'validation_run_id',
    'report.deliver',
  );
  const acceptPartial = rec.accept_partial === undefined ? false : rec.accept_partial;
  if (typeof acceptPartial !== 'boolean') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'report.deliver.accept_partial 必须是布尔值', {
      details: { reason: 'schema_validation_failed', field: 'accept_partial' },
    });
  }

  const normalizedIntent: Record<string, unknown> = {
    report_revision_id: reportRevisionId,
    validation_run_id: validationRunId,
    accept_partial: acceptPartial,
  };
  const intentPayload: Record<string, unknown> = {
    schema_version: '1.0',
    command: 'report.deliver',
    expected_revision: control.expected_revision,
    ...(control.expected_spec_revision !== undefined
      ? { expected_spec_revision: control.expected_spec_revision }
      : {}),
    payload: normalizedIntent,
  };
  const intentHash = computeIntentHash(intentPayload);

  // 若该幂等键尚未落库，则在写事务外写入最小 canonical 意图对象（仅含 ID 与布尔，不含敏感正文）。
  const preExisting = db
    .prepare(`SELECT 1 AS found FROM operation WHERE project_id = ? AND idempotency_key = ?`)
    .get(context.project_id, control.idempotency_key) as { found?: number } | undefined;

  let storedIntent: { object_id: string; sha256: string } | undefined;
  if (preExisting?.found !== 1) {
    storedIntent = await putCanonicalJsonObject(
      db,
      objectsRoot,
      context.project_id,
      intentPayload,
      MEDIA_TYPE_OPERATION_INTENT,
    );
  }

  return withTransaction(db, () => {
    // -----------------------------------------------------------------------
    // 步骤 1：幂等键核对（E04 / E05-B；重放前必须复核步骤 2、9、10）
    // -----------------------------------------------------------------------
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
          '相同 idempotency_key 对应不同交付请求语义（A23 / E04）',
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
          `既有交付操作状态为 ${existing.status}，无法作为成功回执重放`,
          {
            details: {
              reason: 'operation_not_succeeded',
              operation_id: existing.operation_id,
              status: existing.status,
            },
          },
        );
      }
      const storedData = JSON.parse(existing.receipt) as DeliverReportData;

      // 重放必须先通过第 2 步（实时 policy_epoch 与授权）、第 9 步（对象可见与磁盘哈希）、第 10 步（快照与源未删除）。
      const { project: replayProject } = verifyContextAgainstProject(db, context);
      requireGrant(context, 'task', storedData.task_id, 'deliver');
      requireGrant(context, 'task', storedData.task_id, 'read');

      const replayRev = loadReportRevisionRow(db, context.project_id, storedData.report_revision_id);
      if (!replayRev) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '历史交付对应的报告修订缺失', {
          details: { reason: 'report_revision_not_found', report_revision_id: storedData.report_revision_id },
        });
      }
      const { snapshot: replaySnap } = verifySnapshotAndSourcesNotDeleted(
        db,
        context.project_id,
        replayRev.snapshot_id,
        replayProject.policy_epoch,
      );
      const replaySpecRev = parseSpecRevision(replaySnap.task_spec_revision);
      const replaySpecRow = loadTaskSpecRevisionRow(
        db,
        context.project_id,
        storedData.task_id,
        replaySpecRev,
      );
      if (replaySpecRow) {
        const replaySpec = readCanonicalJsonObject<TaskSpec>(
          db,
          objectsRoot,
          context.project_id,
          replaySpecRow.spec_object_id,
          replaySpecRow.spec_hash,
        );
        for (const corpusId of replaySpec.corpus_ids) {
          requireGrant(context, 'corpus', corpusId, 'read');
        }
      }
      const replayPayload = loadReportPayloadRow(
        db,
        context.project_id,
        storedData.report_revision_id,
      );
      if (!replayPayload || replayPayload.artifact_object_id === null) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '历史交付缺少 report_payload 或产物绑定', {
          details: { reason: 'missing_recovery_material', report_revision_id: storedData.report_revision_id },
        });
      }
      assertContentObjectVisible(
        db,
        context.project_id,
        replayPayload.tree_object_id,
        replayRev.tree_hash,
      );
      assertContentObjectVisible(
        db,
        context.project_id,
        replayPayload.citation_object_id,
        replayRev.citation_manifest_hash,
      );
      readAndVerifyArtifactDiskBytes(
        db,
        objectsRoot,
        context.project_id,
        storedData.artifact_object_id,
        storedData.artifact_hash,
      );

      return {
        replayed: true,
        operation_id: existing.operation_id,
        operation_status: existing.status as OperationStatus,
        data: storedData,
      };
    }

    if (!storedIntent) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '并发交付冲突，请按原幂等键重试', {
        details: { reason: 'concurrent_deliver_retry', report_revision_id: reportRevisionId },
      });
    }
    assertContentObjectVisible(db, context.project_id, storedIntent.object_id, intentHash);

    // -----------------------------------------------------------------------
    // 步骤 2：可信上下文与实时授权核对
    // -----------------------------------------------------------------------
    const { project: liveProject } = verifyContextAgainstProject(db, context);

    const revision = loadReportRevisionRow(db, context.project_id, reportRevisionId);
    if (!revision) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '报告修订不存在或不属于当前项目', {
        details: { reason: 'report_revision_not_found', report_revision_id: reportRevisionId },
      });
    }
    const snapshot = loadResearchSnapshotRow(db, context.project_id, revision.snapshot_id);
    if (!snapshot) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '报告关联的研究快照不存在', {
        details: { reason: 'snapshot_not_found', snapshot_id: revision.snapshot_id },
      });
    }
    requireGrant(context, 'task', snapshot.task_id, 'deliver');
    requireGrant(context, 'task', snapshot.task_id, 'read');

    // -----------------------------------------------------------------------
    // 步骤 3：任务状态与乐观修订控制
    // -----------------------------------------------------------------------
    const task = loadTaskRow(db, context.project_id, snapshot.task_id);
    if (!task) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '报告关联的任务不存在', {
        details: { reason: 'task_not_found', task_id: snapshot.task_id },
      });
    }
    if (isTerminalTaskStatus(task.status)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `终态任务（${task.status}）不可继续交付`, {
        details: { reason: 'task_already_terminal', task_id: task.task_id, status: task.status },
      });
    }
    if (task.control_revision !== control.expected_revision) {
      throw new ResearchCoreError(
        REVISION_CONFLICT,
        'expected_revision 与当前 task.control_revision 不一致',
        {
          details: {
            reason: 'control_revision_mismatch',
            task_id: task.task_id,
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
            task_id: task.task_id,
            expected_spec_revision: control.expected_spec_revision,
            current_spec_revision: task.spec_revision,
          },
        },
      );
    }

    const currentSpecRow = loadTaskSpecRevisionRow(
      db,
      context.project_id,
      task.task_id,
      task.spec_revision,
    );
    if (!currentSpecRow) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '任务缺少当前规格材料', {
        details: { reason: 'missing_recovery_material', task_id: task.task_id },
      });
    }
    const currentSpec = readCanonicalJsonObject<TaskSpec>(
      db,
      objectsRoot,
      context.project_id,
      currentSpecRow.spec_object_id,
      currentSpecRow.spec_hash,
    );
    for (const corpusId of currentSpec.corpus_ids) {
      requireGrant(context, 'corpus', corpusId, 'read');
    }

    // -----------------------------------------------------------------------
    // 步骤 4：执行代次校验（若通过追踪/异步步骤提交）
    // -----------------------------------------------------------------------
    if (options.tracked_attempt !== undefined) {
      const tracked = options.tracked_attempt;
      const trackedOp = inspectOperation(db, {
        project_id: context.project_id,
        operation_id: tracked.operation_id,
      });
      if (trackedOp.lease_generation !== tracked.generation) {
        throw new ResearchCoreError(
          REVISION_CONFLICT,
          '交付关联的操作代次已失效（lease_generation_mismatch，§8.4 #4）',
          {
            details: {
              reason: 'lease_generation_mismatch',
              operation_id: tracked.operation_id,
              attempt_generation: tracked.generation,
              current_lease_generation: trackedOp.lease_generation,
            },
          },
        );
      }
      const attemptRow = loadOperationAttemptRow(
        db,
        context.project_id,
        tracked.operation_id,
        tracked.attempt,
      );
      if (!attemptRow || attemptRow.generation !== trackedOp.lease_generation) {
        throw new ResearchCoreError(
          REVISION_CONFLICT,
          '交付关联的尝试记录代次与当前作业租约不一致（§8.4 #4）',
          {
            details: {
              reason: 'lease_generation_mismatch',
              operation_id: tracked.operation_id,
              attempt: tracked.attempt,
            },
          },
        );
      }
    }

    // -----------------------------------------------------------------------
    // 步骤 5：报告与快照状态核对
    // -----------------------------------------------------------------------
    if (snapshot.task_id !== task.task_id) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '快照与任务归属不一致', {
        details: { reason: 'snapshot_task_mismatch', snapshot_id: snapshot.snapshot_id },
      });
    }
    if (snapshot.state === 'revoked') {
      throw new ResearchCoreError(ACCESS_REVOKED, '研究快照已撤销，禁止交付（D09 / E09）', {
        details: { reason: 'snapshot_revoked', snapshot_id: snapshot.snapshot_id },
      });
    }
    if (snapshot.state !== 'sealed' || snapshot.sealed_manifest_hash === undefined) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '研究快照未处于 sealed 状态（D06）', {
        details: { reason: 'snapshot_not_sealed', snapshot_id: snapshot.snapshot_id },
      });
    }
    const snapshotSpecRev = parseSpecRevision(snapshot.task_spec_revision);
    if (snapshotSpecRev !== task.spec_revision) {
      throw new ResearchCoreError(
        STALE_VALIDATION,
        '任务规格修订已前进，快照与旧验证记录不再适用于当前任务（E08 / §8.4 #5）',
        {
          details: {
            reason: 'snapshot_spec_revision_stale',
            snapshot_spec_revision: snapshotSpecRev,
            current_spec_revision: task.spec_revision,
          },
        },
      );
    }

    // -----------------------------------------------------------------------
    // 步骤 6：验证记录归属与政策一致性
    // -----------------------------------------------------------------------
    const validationRun = loadValidationRunRow(db, context.project_id, validationRunId);
    if (!validationRun) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '验证记录不存在或不属于当前项目', {
        details: { reason: 'validation_run_not_found', validation_run_id: validationRunId },
      });
    }
    if (validationRun.report_revision_id !== revision.report_revision_id) {
      throw new ResearchCoreError(
        STALE_VALIDATION,
        'validation_run 绑定的 report_revision_id 与待交付报告修订不一致（E08 / §8.4 #6）',
        {
          details: {
            reason: 'validation_run_report_mismatch',
            validation_run_id: validationRunId,
            validation_report_revision_id: validationRun.report_revision_id,
            report_revision_id: revision.report_revision_id,
          },
        },
      );
    }
    const policyRow = loadValidationPolicyRevisionRow(
      db,
      context.project_id,
      currentSpecRow.validation_policy_id,
    );
    if (!policyRow) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '当前任务规格对应的验证政策未登记', {
        details: {
          reason: 'missing_policy_revision',
          validation_policy_id: currentSpecRow.validation_policy_id,
        },
      });
    }
    if (
      revision.validation_policy_id !== currentSpecRow.validation_policy_id ||
      validationRun.policy !== policyRow.policy
    ) {
      throw new ResearchCoreError(
        STALE_VALIDATION,
        '报告修订或验证记录绑定的验证政策与当前任务规格不一致（§8.4 #6）',
        {
          details: {
            reason: 'validation_policy_mismatch',
            report_policy_id: revision.validation_policy_id,
            task_policy_id: currentSpecRow.validation_policy_id,
            validation_policy: validationRun.policy,
            current_policy: policyRow.policy,
          },
        },
      );
    }
    const policySpec = readCanonicalJsonObject<ImmutableValidationPolicySpec>(
      db,
      objectsRoot,
      context.project_id,
      policyRow.policy_object_id,
      policyRow.policy_hash,
    );

    // 预加载 report_payload 供第 7 步与第 9 步核对。
    const payloadRow = loadReportPayloadRow(db, context.project_id, reportRevisionId);
    if (
      !payloadRow ||
      payloadRow.artifact_object_id === null ||
      payloadRow.renderer_build === null ||
      revision.artifact_hash === undefined
    ) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        '报告缺少 report_payload 正文或已挂接的渲染产物对象（§8.4 #9）',
        {
          details: { reason: 'missing_recovery_material', report_revision_id: reportRevisionId },
        },
      );
    }

    // -----------------------------------------------------------------------
    // 步骤 7：9 键 input_hashes 精确复核（任一变化 → STALE_VALIDATION）
    // -----------------------------------------------------------------------
    const collectedReviews = collectValidationReviewRecords(
      db,
      context.project_id,
      snapshot,
      reportRevisionId,
    );
    if (collectedReviews.missing_review_ids.length > 0) {
      throw new ResearchCoreError(STALE_VALIDATION, '快照引用的复核记录已缺失，旧验证失效', {
        details: {
          reason: 'missing_review_records',
          missing_review_ids: collectedReviews.missing_review_ids,
        },
      });
    }
    const expectedInputHashes = computeValidationInputHashes({
      task_spec_hash: currentSpecRow.spec_hash,
      snapshot_manifest_hash: snapshot.sealed_manifest_hash,
      report_tree_hash: revision.tree_hash,
      citation_manifest_hash: revision.citation_manifest_hash,
      artifact_sha256: revision.artifact_hash,
      validation_policy_hash: policyRow.policy_hash,
      validator_build: policyRow.validator_build,
      renderer_build: payloadRow.renderer_build,
      sorted_review_records: collectedReviews.records,
    });
    const mismatchedKeys = diffInputHashes(validationRun.input_hashes, expectedInputHashes);
    if (mismatchedKeys.length > 0) {
      throw new ResearchCoreError(
        STALE_VALIDATION,
        `ValidationRun.input_hashes 与当前持久化输入不一致（${mismatchedKeys.join(', ')}），须重新验证（E08 / §8.4 #7）`,
        {
          details: {
            reason: 'input_hash_mismatch',
            validation_run_id: validationRunId,
            mismatched_keys: mismatchedKeys,
          },
        },
      );
    }

    // -----------------------------------------------------------------------
    // 步骤 8：验证门禁与政策核验（V0/V1/V4 硬阻断、partial 确认、reviewed 人工复核不降级）
    // -----------------------------------------------------------------------
    if (
      validationRun.layer_results.V0 !== 'passed' ||
      validationRun.layer_results.V1 !== 'passed' ||
      validationRun.layer_results.V4 !== 'passed' ||
      validationRun.findings.some((f) => f.severity === 'blocks_delivery')
    ) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        'V0/V1/V4 未全部通过或存在 blocks_delivery 阻断发现，禁止交付（§8.4 #8）',
        {
          details: {
            reason: 'hard_layer_not_passed',
            validation_run_id: validationRunId,
            layer_results: validationRun.layer_results,
            findings: validationRun.findings,
          },
        },
      );
    }
    if (validationRun.delivery_eligibility === 'blocked') {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        '验证记录判定 delivery_eligibility=blocked，禁止交付（§8.4 #8）',
        {
          details: {
            reason: 'validation_blocked',
            validation_run_id: validationRunId,
            findings: validationRun.findings,
          },
        },
      );
    }
    if (validationRun.delivery_eligibility === 'partial_only') {
      if (!policySpec.allow_partial_delivery) {
        throw new ResearchCoreError(
          VALIDATION_BLOCKED,
          '当前验证政策不允许阶段交付（allow_partial_delivery=false，E10）',
          {
            details: {
              reason: 'partial_delivery_not_allowed',
              validation_policy_id: policySpec.validation_policy_id,
            },
          },
        );
      }
      if (!acceptPartial) {
        throw new ResearchCoreError(
          VALIDATION_BLOCKED,
          '当前报告仅满足阶段交付（partial_only），须在请求中显式传入 accept_partial=true 确认接收阶段稿',
          {
            details: {
              reason: 'partial_delivery_confirmation_required',
              validation_run_id: validationRunId,
            },
          },
        );
      }
    }
    if (policySpec.policy === 'reviewed') {
      const registry = buildSnapshotRegistryFromDb(db, context.project_id, {
        source_version_ids: snapshot.source_version_ids,
        parse_revision_ids: snapshot.parse_revision_ids,
        claim_revision_ids: snapshot.claim_revision_ids,
        evidence_link_revision_ids: snapshot.evidence_link_revision_ids,
        review_record_ids: snapshot.review_record_ids,
        claim_dependency_ids: snapshot.claim_dependency_ids,
      });
      const linksByClaim = new Map<string, EvidenceLinkRevision[]>();
      for (const link of registry.evidence_links_by_id.values()) {
        const list = linksByClaim.get(link.claim_revision_id) ?? [];
        list.push(link);
        linksByClaim.set(link.claim_revision_id, list);
      }
      const humanCheck = verifyHumanReviewForKeyClaims({
        key_claim_revision_ids: policySpec.key_claim_revision_ids,
        claims_by_id: registry.claims_by_id,
        links_by_claim_id: linksByClaim,
        anchors_by_id: registry.anchors_by_id,
        reviews: collectedReviews.records,
      });
      if (!humanCheck.ok) {
        throw new ResearchCoreError(
          VALIDATION_BLOCKED,
          'reviewed 政策要求全部关键结论具备有效人工复核（passed_human），禁止降级交付（§8.4 #8）',
          {
            details: {
              reason: 'human_review_required',
              missing_claim_revision_ids: humanCheck.missing_claim_revision_ids,
            },
          },
        );
      }
    }

    // -----------------------------------------------------------------------
    // 步骤 9：正文与产物对象完整性（visible + 磁盘 SHA-256 精确匹配）
    // -----------------------------------------------------------------------
    assertContentObjectVisible(
      db,
      context.project_id,
      payloadRow.tree_object_id,
      revision.tree_hash,
    );
    assertContentObjectVisible(
      db,
      context.project_id,
      payloadRow.citation_object_id,
      revision.citation_manifest_hash,
    );
    readAndVerifyArtifactDiskBytes(
      db,
      objectsRoot,
      context.project_id,
      payloadRow.artifact_object_id,
      revision.artifact_hash,
    );

    // -----------------------------------------------------------------------
    // 步骤 10：底层资料非删除与实时策略纪元核对（D09 / E09）
    // -----------------------------------------------------------------------
    verifySnapshotAndSourcesNotDeleted(
      db,
      context.project_id,
      snapshot.snapshot_id,
      liveProject.policy_epoch,
    );

    // -----------------------------------------------------------------------
    // 步骤 11：单事务原子状态落盘（严格遵循外键顺序）
    // -----------------------------------------------------------------------
    const now = new Date().toISOString();
    const operationId = `op_${randomUUID()}`;
    const deliveryId = `del_${randomUUID()}`;
    const deliveryStatus: 'delivered_complete' | 'delivered_partial' =
      validationRun.delivery_eligibility === 'complete'
        ? 'delivered_complete'
        : 'delivered_partial';
    const reviewLevel: ReviewLevel = validationRun.review_level;

    const usage = aggregateTaskBudgetUsage(db, context.project_id, task.task_id);
    let nextTaskStatus: TaskStatus;
    if (deliveryStatus === 'delivered_complete') {
      nextTaskStatus = 'Done';
    } else {
      const budgetAvail = checkTaskBudgetAvailability(
        currentSpec.budget,
        usage,
        zeroBudgetTotals(),
        now,
      );
      const modelBudgetSpent =
        currentSpec.budget.max_model_calls > 0 && budgetAvail.remaining.model_calls === 0;
      // N02 §8.3.3：阶段交付不得进入 Done；预算或墙钟耗尽置为 Paused，否则 Waiting。
      nextTaskStatus = budgetAvail.ok && !modelBudgetSpent ? 'Waiting' : 'Paused';
    }

    const preControlRevision = task.control_revision;
    const nextControlRevision = task.control_revision + 1;

    const data: DeliverReportData = {
      delivery_id: deliveryId,
      task_id: task.task_id,
      report_revision_id: reportRevisionId,
      validation_run_id: validationRunId,
      delivery_status: deliveryStatus,
      review_level: reviewLevel,
      artifact_object_id: payloadRow.artifact_object_id,
      artifact_hash: revision.artifact_hash,
      task_status: nextTaskStatus,
      control_revision: nextControlRevision,
      policy_epoch: liveProject.policy_epoch,
      recall_boundary_notice: DELIVERY_RECALL_BOUNDARY_NOTICE,
      created_at: now,
    };
    const receiptJson = canonicalJsonStringify(data);

    // 11a. 登记 operation（delivery_receipt 与 task_checkpoint 的外键前置）。
    db.prepare(
      `INSERT INTO operation (
         project_id, operation_id, operation_kind, idempotency_key, intent_hash,
         status, lease_generation, attempt, receipt, created_at, updated_at
       ) VALUES (?, ?, 'report.deliver', ?, ?, 'succeeded', 0, 1, ?, ?, ?)`,
    ).run(
      context.project_id,
      operationId,
      control.idempotency_key,
      intentHash,
      receiptJson,
      now,
      now,
    );

    // 11b. 登记 task_operation。
    db.prepare(
      `INSERT INTO task_operation (
         project_id, operation_id, task_id, step_id, stage, input_spec_revision,
         input_refs, intent_schema_version, intent_object_id, intent_hash, created_at
       ) VALUES (?, ?, ?, ?, 'deliver', ?, ?, '1.0', ?, ?, ?)`,
    ).run(
      context.project_id,
      operationId,
      task.task_id,
      `report:deliver:${reportRevisionId}`,
      task.spec_revision,
      canonicalJsonStringify({
        report_revision_id: reportRevisionId,
        validation_run_id: validationRunId,
        delivery_id: deliveryId,
      }),
      storedIntent.object_id,
      intentHash,
      now,
    );

    // 11c. 登记不可变 delivery_receipt（control_revision 记录交付前核对通过值，§6.2.7）。
    insertDeliveryReceiptRow(db, {
      project_id: context.project_id,
      delivery_id: deliveryId,
      task_id: task.task_id,
      spec_revision: task.spec_revision,
      operation_id: operationId,
      report_revision_id: reportRevisionId,
      validation_run_id: validationRunId,
      delivery_status: deliveryStatus,
      review_level: reviewLevel,
      artifact_object_id: payloadRow.artifact_object_id,
      artifact_hash: revision.artifact_hash,
      policy_epoch: liveProject.policy_epoch,
      control_revision: preControlRevision,
      created_at: now,
    });

    // 11d. 回填 report_revision 交付状态、验证回指针与复核等级。
    updateReportRevisionValidationStateInTx(db, context.project_id, reportRevisionId, {
      validation_run_id: validationRunId,
      review_level: reviewLevel,
      delivery_status: deliveryStatus,
    });

    // 11e. 推进 task.status 并递增 task.control_revision。
    updateTaskStatusAndControlInTx(db, context.project_id, task.task_id, {
      status: nextTaskStatus,
      incrementControlRevision: true,
    });

    // 11f. 追加 deliver 阶段 committed 检查点。
    appendTaskCheckpointRow(db, {
      project_id: context.project_id,
      task_id: task.task_id,
      stage: 'deliver',
      step_id: `report:deliver:${reportRevisionId}`,
      kind: 'committed',
      input_spec_revision: task.spec_revision,
      control_revision: nextControlRevision,
      policy_epoch: liveProject.policy_epoch,
      operation_id: operationId,
      output_refs: {
        delivery_id: deliveryId,
        report_revision_id: reportRevisionId,
        validation_run_id: validationRunId,
        artifact_object_id: payloadRow.artifact_object_id,
        artifact_hash: revision.artifact_hash,
        delivery_status: deliveryStatus,
      },
      budget_snapshot: usage as unknown as Record<string, unknown>,
      reason_code: null,
      created_at: now,
    });

    return {
      replayed: false,
      operation_id: operationId,
      operation_status: 'succeeded',
      data,
    };
  });
}

// ---------------------------------------------------------------------------
// 2. 交付回执查询与交付后受控产物读取（N02 §8.4 第 12 步）
// ---------------------------------------------------------------------------

export interface InspectDeliveryReceiptPayload {
  delivery_id: string;
}

export interface ListDeliveryReceiptsPayload {
  task_id: string;
}

export interface ReadDeliveredArtifactPayload {
  delivery_id: string;
}

export interface ReadDeliveredArtifactData {
  receipt: DeliveryReceiptRow;
  artifact_markdown: string;
  artifact_hash: string;
  recall_boundary_notice: string;
}

/** 受控查询单条交付回执（需持有任务读权限与实时 policy_epoch）。 */
export function inspectDeliveryReceiptService(
  db: DatabaseSync,
  rawCtx: RequestContext,
  payload: InspectDeliveryReceiptPayload,
): DeliveryReceiptRow {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const rec = assertPlainObjectWithAllowedKeys(payload, ['delivery_id'], 'delivery.inspect');
  const deliveryId = assertRequiredNonEmptyString(rec.delivery_id, 'delivery_id', 'delivery.inspect');
  const receipt = loadDeliveryReceiptRow(db, context.project_id, deliveryId);
  if (!receipt) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '交付回执不存在或不属于当前项目', {
      details: { reason: 'delivery_receipt_not_found', delivery_id: deliveryId },
    });
  }
  requireGrant(context, 'task', receipt.task_id, 'read');
  return receipt;
}

/** 受控列出任务的交付回执台账（按 created_at 降序）。 */
export function listDeliveryReceiptsService(
  db: DatabaseSync,
  rawCtx: RequestContext,
  payload: ListDeliveryReceiptsPayload,
): DeliveryReceiptRow[] {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const rec = assertPlainObjectWithAllowedKeys(payload, ['task_id'], 'delivery.list');
  const taskId = assertRequiredNonEmptyString(rec.task_id, 'task_id', 'delivery.list');
  const task = loadTaskRow(db, context.project_id, taskId);
  if (!task) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
      details: { reason: 'task_not_found', task_id: taskId },
    });
  }
  requireGrant(context, 'task', taskId, 'read');
  return listDeliveryReceiptsByTask(db, context.project_id, taskId);
}

/**
 * 交付后再次经服务读取受控产物（N02 §8.4 第 12 步）：
 * 强制复核当前 policy_epoch、任务与资料集读权、快照未撤销、底层源与产物未删除以及磁盘字节 SHA-256；
 * 撤权或删除后立即返回 ACCESS_REVOKED，同时始终返回客户端召回边界声明。
 */
export function readDeliveredArtifactService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  payload: ReadDeliveredArtifactPayload,
): ReadDeliveredArtifactData {
  const { context, project } = verifyContextAgainstProject(db, rawCtx);
  const rec = assertPlainObjectWithAllowedKeys(payload, ['delivery_id'], 'delivery.read_artifact');
  const deliveryId = assertRequiredNonEmptyString(
    rec.delivery_id,
    'delivery_id',
    'delivery.read_artifact',
  );
  const receipt = loadDeliveryReceiptRow(db, context.project_id, deliveryId);
  if (!receipt) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '交付回执不存在或不属于当前项目', {
      details: { reason: 'delivery_receipt_not_found', delivery_id: deliveryId },
    });
  }
  requireGrant(context, 'task', receipt.task_id, 'read');

  const revision = loadReportRevisionRow(db, context.project_id, receipt.report_revision_id);
  if (!revision) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '交付回执关联的报告修订缺失', {
      details: { reason: 'report_revision_not_found', report_revision_id: receipt.report_revision_id },
    });
  }
  const { snapshot } = verifySnapshotAndSourcesNotDeleted(
    db,
    context.project_id,
    revision.snapshot_id,
    project.policy_epoch,
  );
  const specRev = parseSpecRevision(snapshot.task_spec_revision);
  const specRow = loadTaskSpecRevisionRow(db, context.project_id, receipt.task_id, specRev);
  if (specRow) {
    const taskSpec = readCanonicalJsonObject<TaskSpec>(
      db,
      objectsRoot,
      context.project_id,
      specRow.spec_object_id,
      specRow.spec_hash,
    );
    for (const corpusId of taskSpec.corpus_ids) {
      requireGrant(context, 'corpus', corpusId, 'read');
    }
  }

  const { markdown } = readAndVerifyArtifactDiskBytes(
    db,
    objectsRoot,
    context.project_id,
    receipt.artifact_object_id,
    receipt.artifact_hash,
  );

  return {
    receipt,
    artifact_markdown: markdown,
    artifact_hash: receipt.artifact_hash,
    recall_boundary_notice: DELIVERY_RECALL_BOUNDARY_NOTICE,
  };
}
