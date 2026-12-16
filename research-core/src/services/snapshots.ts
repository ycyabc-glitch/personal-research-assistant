// N03 研究快照封存、撤销与受权查询服务（docs/contracts/research-loop.md §7.2 接口 #9、D09、E09）。
// 复用 snapshot.ts 的纯函数 sealSnapshot / revokeSnapshot，服务层负责可信上下文、
// 乐观修订控制、底层内容非删除检查、规范十进制 task_spec_revision 映射与持久化。

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import {
  ACCESS_REVOKED,
  REVISION_CONFLICT,
  ResearchCoreError,
  VALIDATION_BLOCKED,
} from '../errors.ts';
import { formatSpecRevision } from '../migrations/revision-mapping.ts';
import { readCanonicalJsonObject } from '../persistence/canonical-objects.ts';
import {
  appendTaskCheckpointRow,
  buildSnapshotRegistryFromDb,
  insertResearchSnapshotRow,
  isTerminalTaskStatus,
  loadResearchSnapshotRow,
  loadSourceVersionFreshnessMap,
  loadTaskRow,
  loadTaskSpecRevisionRow,
  updateResearchSnapshotRevoked,
} from '../persistence/repositories.ts';
import { revokeSnapshot, sealSnapshot } from '../snapshot.ts';
import { withTransaction } from '../storage.ts';
import type { ResearchSnapshot } from '../types.ts';
import {
  assertPlainObjectWithAllowedKeys,
  assertRequiredNonEmptyString,
  assertUniqueStringArray,
  hasGrant,
  requireGrant,
  requireNonModelPrincipal,
  runIdempotentSyncCommand,
  validateWriteControl,
  verifyContextAgainstProject,
  type RequestContext,
  type SyncCommandResult,
  type WriteControl,
} from './context.ts';
import type { TaskSpec } from './tasks.ts';

function validateRetrievalConfig(
  raw: unknown,
): Record<string, string | number | boolean> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'retrieval_config 必须是扁平键值对象', {
      details: { reason: 'schema_validation_failed', field: 'retrieval_config' },
    });
  }
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'retrieval_config 必须是普通对象', {
      details: { reason: 'schema_validation_failed', field: 'retrieval_config' },
    });
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (
      typeof value !== 'string' &&
      typeof value !== 'boolean' &&
      !(typeof value === 'number' && Number.isFinite(value))
    ) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        `retrieval_config.${key} 仅允许 string / finite number / boolean`,
        {
          details: { reason: 'schema_validation_failed', field: 'retrieval_config' },
        },
      );
    }
    out[key] = value;
  }
  return out;
}

/** 校验快照内所有 source_version 的底层 content_object 仍处于 visible 状态（D09 / E09 / A18）。 */
function assertSnapshotSourcesVisible(
  db: DatabaseSync,
  projectId: string,
  sourceVersionIds: readonly string[],
): void {
  if (sourceVersionIds.length === 0) {
    return;
  }
  const svMap = loadSourceVersionFreshnessMap(db, projectId, sourceVersionIds);
  for (const svId of sourceVersionIds) {
    const info = svMap.get(svId);
    if (!info) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '快照引用的内容版本不存在或不属于当前项目', {
        details: { reason: 'source_version_not_found', source_version_id: svId },
      });
    }
    if (info.object_state === 'deleted') {
      throw new ResearchCoreError(ACCESS_REVOKED, '快照关联的资料已删除，禁止封存或读取（D09 / A18）', {
        details: { reason: 'source_content_deleted', source_version_id: svId },
      });
    }
    if (info.object_state !== 'visible') {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '快照引用的内容版本尚不可见（A21）', {
        details: { reason: 'content_object_not_visible', source_version_id: svId },
      });
    }
  }
}

// ---------------------------------------------------------------------------
// 1. snapshot.seal（N02 §7.2 接口 #9）
// ---------------------------------------------------------------------------

export interface SealSnapshotPayload {
  task_id: string;
  source_version_ids: string[];
  parse_revision_ids: string[];
  claim_revision_ids: string[];
  evidence_link_revision_ids: string[];
  review_record_ids: string[];
  claim_dependency_ids: string[];
  retrieval_config?: Record<string, string | number | boolean>;
}

export interface SealSnapshotData {
  snapshot_id: string;
  state: 'sealed';
  task_spec_revision: string;
  sealed_manifest_hash: string;
  policy_epoch: string;
  sealed_at: string;
  checkpoint_revision: number;
}

export async function sealSnapshotService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  rawControl: WriteControl,
  payload: SealSnapshotPayload,
): Promise<SyncCommandResult<SealSnapshotData>> {
  const { context, project } = verifyContextAgainstProject(db, rawCtx);
  const control = validateWriteControl(rawControl, {
    requireExpectedRevision: true,
    requireExpectedSpecRevision: true,
  });

  const rec = assertPlainObjectWithAllowedKeys(
    payload,
    [
      'task_id',
      'source_version_ids',
      'parse_revision_ids',
      'claim_revision_ids',
      'evidence_link_revision_ids',
      'review_record_ids',
      'claim_dependency_ids',
      'retrieval_config',
    ],
    'snapshot.seal',
  );
  const taskId = assertRequiredNonEmptyString(rec.task_id, 'task_id', 'snapshot.seal');
  const sourceVersionIds = assertUniqueStringArray(
    rec.source_version_ids,
    'source_version_ids',
    'snapshot.seal',
  );
  const parseRevisionIds = assertUniqueStringArray(
    rec.parse_revision_ids,
    'parse_revision_ids',
    'snapshot.seal',
  );
  const claimRevisionIds = assertUniqueStringArray(
    rec.claim_revision_ids,
    'claim_revision_ids',
    'snapshot.seal',
  );
  const evidenceLinkRevisionIds = assertUniqueStringArray(
    rec.evidence_link_revision_ids,
    'evidence_link_revision_ids',
    'snapshot.seal',
  );
  const reviewRecordIds = assertUniqueStringArray(
    rec.review_record_ids,
    'review_record_ids',
    'snapshot.seal',
  );
  const claimDependencyIds = assertUniqueStringArray(
    rec.claim_dependency_ids,
    'claim_dependency_ids',
    'snapshot.seal',
  );
  const retrievalConfig =
    rec.retrieval_config !== undefined ? validateRetrievalConfig(rec.retrieval_config) : undefined;

  requireGrant(context, 'task', taskId, 'write');

  return runIdempotentSyncCommand<SealSnapshotData>({
    db,
    objectsRoot,
    context,
    control,
    command: 'snapshot.seal',
    stage: 'snapshot',
    normalizedIntent: {
      task_id: taskId,
      source_version_ids: sourceVersionIds,
      parse_revision_ids: parseRevisionIds,
      claim_revision_ids: claimRevisionIds,
      evidence_link_revision_ids: evidenceLinkRevisionIds,
      review_record_ids: reviewRecordIds,
      claim_dependency_ids: claimDependencyIds,
      ...(retrievalConfig !== undefined ? { retrieval_config: retrievalConfig } : {}),
    },
    authorizeReplayInTx: (stored) => {
      requireGrant(context, 'task', taskId, 'read');
      const snap = loadResearchSnapshotRow(db, context.project_id, stored.snapshot_id);
      if (!snap || snap.state === 'revoked') {
        throw new ResearchCoreError(ACCESS_REVOKED, '快照已撤销，禁止经历史回执重放（D09 / E09）', {
          details: { reason: 'snapshot_revoked', snapshot_id: stored.snapshot_id },
        });
      }
      assertSnapshotSourcesVisible(db, context.project_id, snap.source_version_ids);
    },
    executeInTx: (_operationId, now) => {
      const task = loadTaskRow(db, context.project_id, taskId);
      if (!task) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
          details: { reason: 'task_not_found', task_id: taskId },
        });
      }
      if (isTerminalTaskStatus(task.status)) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, `终态任务（${task.status}）不可封存快照`, {
          details: { reason: 'task_already_terminal', task_id: taskId, status: task.status },
        });
      }
      if (task.control_revision !== control.expected_revision) {
        throw new ResearchCoreError(REVISION_CONFLICT, 'expected_revision 与当前 task.control_revision 不一致', {
          details: {
            reason: 'control_revision_mismatch',
            task_id: taskId,
            current_control_revision: task.control_revision,
          },
        });
      }
      if (task.spec_revision !== control.expected_spec_revision) {
        throw new ResearchCoreError(REVISION_CONFLICT, 'expected_spec_revision 与当前 task.spec_revision 不一致', {
          details: {
            reason: 'spec_revision_mismatch',
            task_id: taskId,
            current_spec_revision: task.spec_revision,
          },
        });
      }

      const specRow = loadTaskSpecRevisionRow(db, context.project_id, taskId, task.spec_revision);
      if (!specRow) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务缺少规格记录，无法封存快照', {
          details: { reason: 'missing_recovery_material', task_id: taskId },
        });
      }
      const taskSpec = readCanonicalJsonObject<TaskSpec>(
        db,
        objectsRoot,
        context.project_id,
        specRow.spec_object_id,
        specRow.spec_hash,
      );

      // 核对底层内容版本未删除且对当前主体可读
      assertSnapshotSourcesVisible(db, context.project_id, sourceVersionIds);
      for (const svId of sourceVersionIds) {
        const readable =
          hasGrant(context, 'source_version', svId, 'read') ||
          taskSpec.corpus_ids.some((cid) => hasGrant(context, 'corpus', cid, 'read'));
        if (!readable) {
          throw new ResearchCoreError(ACCESS_REVOKED, '当前主体缺少对快照资料版本的读取授权', {
            details: { reason: 'missing_grant', scope_type: 'source_version', action: 'read' },
          });
        }
      }

      const registry = buildSnapshotRegistryFromDb(db, context.project_id, {
        source_version_ids: sourceVersionIds,
        parse_revision_ids: parseRevisionIds,
        claim_revision_ids: claimRevisionIds,
        evidence_link_revision_ids: evidenceLinkRevisionIds,
        review_record_ids: reviewRecordIds,
        claim_dependency_ids: claimDependencyIds,
      });

      const snapshotId = `snap_${randomUUID()}`;
      const canonicalSpecRevText = formatSpecRevision(task.spec_revision);
      const draft: ResearchSnapshot = {
        snapshot_id: snapshotId,
        project_id: context.project_id,
        task_id: taskId,
        state: 'draft',
        task_spec_revision: canonicalSpecRevText,
        question_ids: taskSpec.questions.map((q) => q.question_id),
        source_version_ids: sourceVersionIds,
        parse_revision_ids: parseRevisionIds,
        claim_revision_ids: claimRevisionIds,
        evidence_link_revision_ids: evidenceLinkRevisionIds,
        review_record_ids: reviewRecordIds,
        claim_dependency_ids: claimDependencyIds,
        ...(retrievalConfig !== undefined ? { retrieval_config: retrievalConfig } : {}),
        validation_policy_id: specRow.validation_policy_id,
        policy_epoch: project.policy_epoch,
      };

      // 复用 snapshot.ts 纯函数：全链完整性、DAG 无环、inference 依赖完整与确定性 manifest hash。
      const sealed = sealSnapshot(draft, registry, { sealed_at: now });
      insertResearchSnapshotRow(db, sealed);

      const checkpoint = appendTaskCheckpointRow(db, {
        project_id: context.project_id,
        task_id: taskId,
        stage: 'snapshot',
        step_id: `snapshot:seal:${snapshotId}`,
        kind: 'committed',
        input_spec_revision: task.spec_revision,
        control_revision: task.control_revision,
        policy_epoch: project.policy_epoch,
        operation_id: null,
        output_refs: {
          snapshot_id: snapshotId,
          sealed_manifest_hash: sealed.sealed_manifest_hash as string,
        },
        budget_snapshot: null,
        reason_code: null,
        created_at: now,
      });

      const data: SealSnapshotData = {
        snapshot_id: snapshotId,
        state: 'sealed',
        task_spec_revision: canonicalSpecRevText,
        sealed_manifest_hash: sealed.sealed_manifest_hash as string,
        policy_epoch: project.policy_epoch,
        sealed_at: sealed.sealed_at as string,
        checkpoint_revision: checkpoint.checkpoint_revision,
      };
      return {
        data,
        taskLink: {
          task_id: taskId,
          step_id: `snapshot:seal:${snapshotId}`,
          input_spec_revision: task.spec_revision,
          input_refs: {
            source_version_ids: sourceVersionIds,
            claim_revision_ids: claimRevisionIds,
            validation_policy_id: specRow.validation_policy_id,
          },
        },
      };
    },
  });
}

// ---------------------------------------------------------------------------
// 2. 快照撤销（非模型管理命令，D09 / A18 / E09）
// ---------------------------------------------------------------------------

export interface RevokeSnapshotPayload {
  snapshot_id: string;
  reason: string;
  /** 可选推进项目 policy_epoch，使旧上下文与缓存立即失效（默认 true）。 */
  new_policy_epoch?: string;
}

export interface RevokeSnapshotData {
  snapshot_id: string;
  state: 'revoked';
  revoked_reason: string;
  policy_epoch: string;
}

export async function revokeSnapshotService(
  db: DatabaseSync,
  rawCtx: RequestContext,
  payload: RevokeSnapshotPayload,
): Promise<RevokeSnapshotData> {
  const { context, project } = verifyContextAgainstProject(db, rawCtx);
  requireNonModelPrincipal(context, 'snapshot.revoke');
  requireGrant(context, 'project', context.project_id, 'admin');

  const rec = assertPlainObjectWithAllowedKeys(
    payload,
    ['snapshot_id', 'reason', 'new_policy_epoch'],
    'snapshot.revoke',
  );
  const snapshotId = assertRequiredNonEmptyString(rec.snapshot_id, 'snapshot_id', 'snapshot.revoke');
  const reason = assertRequiredNonEmptyString(rec.reason, 'reason', 'snapshot.revoke');
  const newPolicyEpoch =
    rec.new_policy_epoch !== undefined
      ? assertRequiredNonEmptyString(rec.new_policy_epoch, 'new_policy_epoch', 'snapshot.revoke')
      : undefined;

  return withTransaction(db, () => {
    const existing = loadResearchSnapshotRow(db, context.project_id, snapshotId);
    if (!existing) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '快照不存在或不属于当前项目', {
        details: { reason: 'snapshot_not_found', snapshot_id: snapshotId },
      });
    }
    const revoked = revokeSnapshot(existing, reason);
    updateResearchSnapshotRevoked(db, context.project_id, snapshotId, reason);

    let activeEpoch = project.policy_epoch;
    if (newPolicyEpoch !== undefined && newPolicyEpoch !== project.policy_epoch) {
      db.prepare(`UPDATE project SET policy_epoch = ? WHERE project_id = ?`).run(
        newPolicyEpoch,
        context.project_id,
      );
      activeEpoch = newPolicyEpoch;
    }

    return {
      snapshot_id: revoked.snapshot_id,
      state: 'revoked',
      revoked_reason: revoked.revoked_reason as string,
      policy_epoch: activeEpoch,
    };
  });
}

// ---------------------------------------------------------------------------
// 3. 快照受权查询（撤权或删除后拒绝借旧快照绕过，D09 / E09 / A18）
// ---------------------------------------------------------------------------

export function inspectSnapshotService(
  db: DatabaseSync,
  rawCtx: RequestContext,
  snapshotId: string,
): ResearchSnapshot {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  assertRequiredNonEmptyString(snapshotId, 'snapshot_id', 'snapshot.inspect');

  const snapshot = loadResearchSnapshotRow(db, context.project_id, snapshotId);
  if (!snapshot) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '快照不存在或不属于当前项目', {
      details: { reason: 'snapshot_not_found', snapshot_id: snapshotId },
    });
  }
  requireGrant(context, 'task', snapshot.task_id, 'read');
  if (snapshot.state === 'revoked') {
    throw new ResearchCoreError(ACCESS_REVOKED, '快照已撤销，禁止继续读取（D09 / A18）', {
      details: { reason: 'snapshot_revoked', snapshot_id: snapshotId },
    });
  }
  assertSnapshotSourcesVisible(db, context.project_id, snapshot.source_version_ids);
  return snapshot;
}
