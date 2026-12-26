// N05 报告编排、内容对象持久化、受约束 Markdown 渲染与重启恢复查询服务
// （docs/contracts/research-loop.md §6.2.6、§7.2 #10、§7.3、§9.4；E02、E08、E11）。
//
// 边界与不变量：
//   - report.compose 仅接受 state='sealed' 且 policy_epoch 与当前项目一致的快照（D06、E09）；
//   - 严格校验 ReportTree Schema（additionalProperties: false）与 validateReportTree（含 N02 §9.4
//     ConflictNode 双形态），产出任一阻断 finding 立即拒绝 VALIDATION_BLOCKED；
//   - ReportTree、CitationManifest 与受约束 Markdown 字节全部写入不可变 content_object，
//     单短事务内原子落盘 report_revision(delivery_status='draft')、report_payload、
//     citation_manifest_entry 与 committed 检查点；
//   - report_payload.artifact_object_id 遵循写一次不变量：若重渲染产出不同字节，
//     必须创建新 ReportRevision，绝不原地覆盖（N02 §6.2.6、E08）；
//   - 重启后读取报告强制复核实时 policy_epoch、任务/资料集读权限、快照未撤销、底层源与正文/产物
//     均未删除且磁盘字节 SHA-256 精确匹配（D09、E09、E11）。

import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { putContentObject, readContentObject } from '../content.ts';
import {
  ACCESS_REVOKED,
  REVISION_CONFLICT,
  ResearchCoreError,
  STALE_VALIDATION,
  VALIDATION_BLOCKED,
} from '../errors.ts';
import { parseSpecRevision } from '../migrations/revision-mapping.ts';
import {
  assertContentObjectVisible,
  MEDIA_TYPE_CITATION_MANIFEST,
  MEDIA_TYPE_MARKDOWN_ARTIFACT,
  MEDIA_TYPE_REPORT_TREE,
  putCanonicalJsonObject,
  readCanonicalJsonObject,
} from '../persistence/canonical-objects.ts';
import {
  aggregateTaskBudgetUsage,
  appendTaskCheckpointRow,
  attachReportArtifactInTx,
  buildSnapshotRegistryFromDb,
  insertCitationManifestEntriesInTx,
  insertReportPayloadRow,
  insertReportRevisionRow,
  isTerminalTaskStatus,
  loadCitationManifestEntries,
  loadReportPayloadRow,
  loadReportRevisionRow,
  loadResearchSnapshotRow,
  loadSourceVersionMetadataMap,
  loadTaskRow,
  loadTaskSpecRevisionRow,
  resolveLinkSourceChainIds,
  updateTaskStatusAndControlInTx,
  type ReportPayloadRow,
  type SourceVersionMetadataRow,
} from '../persistence/repositories.ts';
import {
  MARKDOWN_RENDERER_BUILD,
  renderReportTreeToMarkdown,
  verifyRenderedMarkdownArtifact,
  type MarkdownIntegrityResult,
  type RenderedMarkdownArtifact,
  type SourceVersionRenderInfo,
} from '../render/markdown.ts';
import {
  buildCitationManifest,
  composeReportRevision,
  validateReportTree,
  validateReportTreeSchema,
  type ReportIndex,
} from '../report.ts';
import { withTransaction } from '../storage.ts';
import type {
  CitationManifest,
  ClaimRevision,
  DeliveryStatus,
  EvidenceAnchor,
  EvidenceLinkRevision,
  ReportRevision,
  ReportTree,
  ResearchSnapshot,
  ReviewLevel,
} from '../types.ts';
import {
  assertPlainObjectWithAllowedKeys,
  assertRequiredNonEmptyString,
  requireGrant,
  runIdempotentSyncCommand,
  validateWriteControl,
  verifyContextAgainstProject,
  type RequestContext,
  type SyncCommandResult,
  type WriteControl,
} from './context.ts';
import type { TaskSpec } from './tasks.ts';

// ---------------------------------------------------------------------------
// 内部辅助：从 sealed 快照构建 ReportIndex、来源元数据与渲染上下文
// ---------------------------------------------------------------------------

function assertSnapshotSourcesVisible(
  db: DatabaseSync,
  projectId: string,
  snapshot: ResearchSnapshot,
): Map<string, SourceVersionMetadataRow> {
  const svMeta = loadSourceVersionMetadataMap(db, projectId, snapshot.source_version_ids);
  for (const svId of snapshot.source_version_ids) {
    const info = svMeta.get(svId);
    if (!info) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '快照引用的资料版本不存在或不属于当前项目', {
        details: { reason: 'source_version_not_found', source_version_id: svId },
      });
    }
    if (info.object_state === 'deleted') {
      throw new ResearchCoreError(ACCESS_REVOKED, '快照底层资料内容已删除，禁止编排或读取报告（D09/E09）', {
        details: { reason: 'source_content_deleted', source_version_id: svId },
      });
    }
    if (info.object_state !== 'visible') {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '快照底层资料内容未处于 visible 状态（A21）', {
        details: { reason: 'content_object_not_visible', source_version_id: svId },
      });
    }
  }
  return svMeta;
}

function buildReportRenderAssets(
  db: DatabaseSync,
  projectId: string,
  snapshot: ResearchSnapshot,
  taskSpec: TaskSpec | null,
  svMeta: ReadonlyMap<string, SourceVersionMetadataRow>,
): {
  index: ReportIndex;
  questionsById: Map<string, { text: string; is_key: boolean }>;
  sourceVersionsById: Map<string, SourceVersionRenderInfo>;
  linkSourceChainIds: Map<string, string>;
} {
  const registry = buildSnapshotRegistryFromDb(db, projectId, {
    source_version_ids: snapshot.source_version_ids,
    parse_revision_ids: snapshot.parse_revision_ids,
    claim_revision_ids: snapshot.claim_revision_ids,
    evidence_link_revision_ids: snapshot.evidence_link_revision_ids,
    review_record_ids: snapshot.review_record_ids,
    claim_dependency_ids: snapshot.claim_dependency_ids,
  });
  const index: ReportIndex = {
    claims_by_id: registry.claims_by_id,
    evidence_links_by_id: registry.evidence_links_by_id,
    anchors_by_id: registry.anchors_by_id,
    claim_dependencies_by_id: registry.claim_dependencies_by_id,
  };
  const questionsById = new Map<string, { text: string; is_key: boolean }>();
  for (const q of taskSpec?.questions ?? []) {
    questionsById.set(q.question_id, { text: q.text, is_key: q.is_key });
  }
  const sourceVersionsById = new Map<string, SourceVersionRenderInfo>();
  for (const [svId, meta] of svMeta.entries()) {
    sourceVersionsById.set(svId, {
      source_version_id: meta.source_version_id,
      source_id: meta.source_id,
      canonical_uri: meta.canonical_uri,
      version_label: meta.version_label,
    });
  }
  const linkSourceChainIds = resolveLinkSourceChainIds(
    db,
    projectId,
    [...registry.evidence_links_by_id.values()],
    registry.anchors_by_id,
  );
  return { index, questionsById, sourceVersionsById, linkSourceChainIds };
}

function readAndVerifyArtifactBytes(
  db: DatabaseSync,
  objectsRoot: string,
  projectId: string,
  artifactObjectId: string,
  expectedArtifactHash: string,
): { bytes: Uint8Array; markdown: string } {
  // 先核对数据库 object_state（'deleted' → ACCESS_REVOKED，'temporary' → VALIDATION_BLOCKED）。
  assertContentObjectVisible(db, projectId, artifactObjectId, expectedArtifactHash);
  let bytes: Uint8Array;
  try {
    bytes = readContentObject(db, objectsRoot, projectId, artifactObjectId);
  } catch {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告产物文件缺失或不可读取（E11 / V4）', {
      details: { reason: 'artifact_unreadable', object_id: artifactObjectId },
    });
  }
  const actualSha256 = createHash('sha256').update(bytes).digest('hex');
  if (actualSha256 !== expectedArtifactHash) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      '报告产物字节 SHA-256 与记录的 artifact_hash 不一致（产物已损坏，E11 / V4）',
      {
        details: {
          reason: 'artifact_hash_mismatch',
          object_id: artifactObjectId,
          expected_hash: expectedArtifactHash,
          actual_hash: actualSha256,
        },
      },
    );
  }
  let markdown: string;
  try {
    markdown = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告产物不是合法 UTF-8 文本（E11 / V4）', {
      details: { reason: 'artifact_invalid_utf8', object_id: artifactObjectId },
    });
  }
  return { bytes, markdown };
}

// ---------------------------------------------------------------------------
// 1. report.compose（N02 §7.2 接口 #10）
// ---------------------------------------------------------------------------

export interface ComposeReportPayload {
  snapshot_id: string;
  report_template_id: string;
  report_tree: ReportTree;
  /** 是否同步渲染受约束 Markdown 并挂接 artifact_object_id（默认 true）。 */
  render_artifact?: boolean;
}

export interface ComposeReportData {
  report_revision_id: string;
  snapshot_id: string;
  task_id: string;
  delivery_status: DeliveryStatus;
  review_level: ReviewLevel;
  validation_policy_id: string;
  report_template_id: string;
  tree_hash: string;
  citation_manifest_hash: string;
  artifact_hash: string | null;
  payload_refs: {
    tree_object_id: string;
    citation_object_id: string;
    artifact_object_id: string | null;
  };
  renderer_build: string | null;
  citation_count: number;
  checkpoint_revision: number;
}

/**
 * 编排并保存草稿报告修订（report.compose，N02 §7.2 #10）：
 *   1. 严格校验 ReportTree Schema、快照封存状态、实时 policy_epoch、任务修订与资料非删除状态；
 *   2. 运行 validateReportTree（含 N02 §9.4 ConflictNode 双形态），阻断 finding 一律拒绝；
 *   3. 事务外生成 CitationManifest、可选渲染受约束 Markdown 并写入不可变 content_object；
 *   4. 单短事务原子落盘 report_revision(delivery_status='draft')、report_payload、
 *      citation_manifest_entry 与 committed 检查点；幂等重放复查当前权限与非删除状态。
 */
export async function composeReportService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  rawControl: WriteControl,
  payload: ComposeReportPayload,
): Promise<SyncCommandResult<ComposeReportData>> {
  const { context, project } = verifyContextAgainstProject(db, rawCtx);
  const control = validateWriteControl(rawControl);

  const rec = assertPlainObjectWithAllowedKeys(
    payload,
    ['snapshot_id', 'report_template_id', 'report_tree', 'render_artifact'],
    'report.compose',
  );
  const snapshotId = assertRequiredNonEmptyString(rec.snapshot_id, 'snapshot_id', 'report.compose');
  const reportTemplateId = assertRequiredNonEmptyString(
    rec.report_template_id,
    'report_template_id',
    'report.compose',
  );
  const renderArtifact = rec.render_artifact === undefined ? true : rec.render_artifact;
  if (typeof renderArtifact !== 'boolean') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'report.compose.render_artifact 必须是布尔值', {
      details: { reason: 'schema_validation_failed', field: 'render_artifact' },
    });
  }
  const normalizedTree = validateReportTreeSchema(rec.report_tree);
  if (normalizedTree.snapshot_id !== snapshotId) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      'report_tree.snapshot_id 与请求中的 snapshot_id 不一致',
      {
        details: {
          reason: 'snapshot_id_mismatch',
          snapshot_id: snapshotId,
          tree_snapshot_id: normalizedTree.snapshot_id,
        },
      },
    );
  }

  // 若该幂等键尚未落库，则在写事务外准备 ReportTree / CitationManifest / Markdown 对象。
  const preExistingOp = db
    .prepare(`SELECT 1 AS found FROM operation WHERE project_id = ? AND idempotency_key = ?`)
    .get(context.project_id, control.idempotency_key) as { found?: number } | undefined;

  let prepared:
    | {
        taskId: string;
        revision: ReportRevision;
        manifest: CitationManifest;
        treeObjectId: string;
        citationObjectId: string;
        artifactObjectId: string | null;
        artifactHash: string | null;
        rendererBuild: string | null;
      }
    | undefined;

  if (preExistingOp?.found !== 1) {
    const snapshot = loadResearchSnapshotRow(db, context.project_id, snapshotId);
    if (!snapshot) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '研究快照不存在或不属于当前项目', {
        details: { reason: 'snapshot_not_found', snapshot_id: snapshotId },
      });
    }
    if (snapshot.state === 'revoked') {
      throw new ResearchCoreError(ACCESS_REVOKED, '研究快照已撤销，禁止编排报告（D09/E09）', {
        details: { reason: 'snapshot_revoked', snapshot_id: snapshotId },
      });
    }
    if (snapshot.state !== 'sealed') {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '报告编排要求快照已 sealed（D06）', {
        details: { reason: 'snapshot_not_sealed', snapshot_id: snapshotId, state: snapshot.state },
      });
    }
    if (snapshot.policy_epoch !== project.policy_epoch) {
      throw new ResearchCoreError(
        ACCESS_REVOKED,
        '快照对应的 policy_epoch 已落后于当前项目策略纪元，请重新授权并封存快照（E09）',
        {
          details: { reason: 'policy_epoch_mismatch', snapshot_id: snapshotId },
        },
      );
    }

    const task = loadTaskRow(db, context.project_id, snapshot.task_id);
    if (!task) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '快照关联的任务不存在', {
        details: { reason: 'task_not_found', task_id: snapshot.task_id },
      });
    }
    requireGrant(context, 'task', task.task_id, 'write');
    requireGrant(context, 'task', task.task_id, 'read');

    if (isTerminalTaskStatus(task.status)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `终态任务（${task.status}）不可编排新报告`, {
        details: { reason: 'task_already_terminal', task_id: task.task_id, status: task.status },
      });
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
            task_id: task.task_id,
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
            current_spec_revision: task.spec_revision,
          },
        },
      );
    }

    const snapshotSpecRev = parseSpecRevision(snapshot.task_spec_revision);
    if (snapshotSpecRev !== task.spec_revision) {
      throw new ResearchCoreError(
        STALE_VALIDATION,
        '快照绑定的任务规格修订已过期，请基于当前任务规格重新封存快照',
        {
          details: {
            reason: 'snapshot_spec_revision_stale',
            snapshot_id: snapshotId,
            snapshot_spec_revision: snapshotSpecRev,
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
    if (reportTemplateId !== currentSpec.report_template_id) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        'report.compose 的 report_template_id 与当前任务规格不一致',
        {
          details: {
            reason: 'report_template_mismatch',
            expected_report_template_id: currentSpec.report_template_id,
            report_template_id: reportTemplateId,
          },
        },
      );
    }

    const svMeta = assertSnapshotSourcesVisible(db, context.project_id, snapshot);
    const renderAssets = buildReportRenderAssets(
      db,
      context.project_id,
      snapshot,
      currentSpec,
      svMeta,
    );

    const findings = validateReportTree(normalizedTree, snapshot, renderAssets.index);
    if (findings.length > 0) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        `ReportTree 结构校验存在 ${findings.length} 条阻断发现`,
        {
          details: {
            reason: 'report_tree_validation_failed',
            snapshot_id: snapshotId,
            findings,
          },
        },
      );
    }

    const reportRevisionId = `rr_${randomUUID()}`;
    const manifest = buildCitationManifest(normalizedTree, reportRevisionId, renderAssets.index);
    const baseRevision = composeReportRevision(normalizedTree, manifest, {
      report_revision_id: reportRevisionId,
      project_id: context.project_id,
      validation_policy_id: snapshot.validation_policy_id,
      review_level: 'model_assisted',
    });

    // 事务外写入不可变内容对象（ReportTree / CitationManifest / 可选 Markdown 字节）。
    const storedTree = await putCanonicalJsonObject(
      db,
      objectsRoot,
      context.project_id,
      normalizedTree,
      MEDIA_TYPE_REPORT_TREE,
    );
    const storedManifest = await putCanonicalJsonObject(
      db,
      objectsRoot,
      context.project_id,
      manifest,
      MEDIA_TYPE_CITATION_MANIFEST,
    );

    let artifactObjectId: string | null = null;
    let artifactHash: string | null = null;
    let rendererBuild: string | null = null;

    if (renderArtifact) {
      const rendered = renderReportTreeToMarkdown(normalizedTree, manifest, {
        index: renderAssets.index,
        report_revision_id: reportRevisionId,
        title: currentSpec.goal,
        report_template_id: reportTemplateId,
        validation_policy_id: snapshot.validation_policy_id,
        questions_by_id: renderAssets.questionsById,
        source_versions_by_id: renderAssets.sourceVersionsById,
        link_source_chain_ids: renderAssets.linkSourceChainIds,
      });
      const integrity = verifyRenderedMarkdownArtifact(
        rendered.markdown,
        manifest,
        reportRevisionId,
        rendered.renderer_build,
      );
      if (!integrity.ok) {
        throw new ResearchCoreError(
          VALIDATION_BLOCKED,
          '受约束 Markdown 渲染产物未通过内部完整性自检',
          {
            details: {
              reason: 'rendered_artifact_integrity_failed',
              issues: integrity.issues,
            },
          },
        );
      }
      const storedArtifact = await putContentObject(
        db,
        objectsRoot,
        context.project_id,
        rendered.bytes,
        MEDIA_TYPE_MARKDOWN_ARTIFACT,
      );
      if (storedArtifact.sha256 !== rendered.sha256 || storedArtifact.object_state !== 'visible') {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '渲染产物内容对象哈希或可见状态核验失败', {
          details: { reason: 'artifact_store_integrity_mismatch', object_id: storedArtifact.object_id },
        });
      }
      artifactObjectId = storedArtifact.object_id;
      artifactHash = rendered.sha256;
      rendererBuild = rendered.renderer_build;
    }

    const revision: ReportRevision = {
      ...baseRevision,
      ...(artifactHash !== null ? { artifact_hash: artifactHash } : {}),
    };

    prepared = {
      taskId: task.task_id,
      revision,
      manifest,
      treeObjectId: storedTree.object_id,
      citationObjectId: storedManifest.object_id,
      artifactObjectId,
      artifactHash,
      rendererBuild,
    };
  }

  return runIdempotentSyncCommand<ComposeReportData>({
    db,
    objectsRoot,
    context,
    control,
    command: 'report.compose',
    stage: 'compose',
    normalizedIntent: {
      snapshot_id: snapshotId,
      report_template_id: reportTemplateId,
      report_tree: normalizedTree,
      render_artifact: renderArtifact,
    },
    authorizeReplayInTx: (stored) => {
      const { project: liveProject } = verifyContextAgainstProject(db, context);
      requireGrant(context, 'task', stored.task_id, 'read');
      const snap = loadResearchSnapshotRow(db, context.project_id, stored.snapshot_id);
      if (!snap || snap.state === 'revoked' || snap.policy_epoch !== liveProject.policy_epoch) {
        throw new ResearchCoreError(ACCESS_REVOKED, '历史报告关联的快照已撤销或策略纪元已变化（E09）', {
          details: { reason: 'snapshot_access_revoked', snapshot_id: stored.snapshot_id },
        });
      }
      const snapSpecRev = parseSpecRevision(snap.task_spec_revision);
      const replaySpecRow = loadTaskSpecRevisionRow(db, context.project_id, stored.task_id, snapSpecRev);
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
      assertSnapshotSourcesVisible(db, context.project_id, snap);
      assertContentObjectVisible(
        db,
        context.project_id,
        stored.payload_refs.tree_object_id,
        stored.tree_hash,
      );
      assertContentObjectVisible(
        db,
        context.project_id,
        stored.payload_refs.citation_object_id,
        stored.citation_manifest_hash,
      );
      if (stored.payload_refs.artifact_object_id !== null && stored.artifact_hash !== null) {
        assertContentObjectVisible(
          db,
          context.project_id,
          stored.payload_refs.artifact_object_id,
          stored.artifact_hash,
        );
      }
    },
    executeInTx: (_operationId, now) => {
      if (!prepared) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '并发报告编排冲突，请按原幂等键重试', {
          details: { reason: 'concurrent_compose_retry', snapshot_id: snapshotId },
        });
      }
      const { project: liveProject } = verifyContextAgainstProject(db, context);
      const snapshot = loadResearchSnapshotRow(db, context.project_id, snapshotId);
      if (!snapshot) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '研究快照不存在或不属于当前项目', {
          details: { reason: 'snapshot_not_found', snapshot_id: snapshotId },
        });
      }
      if (snapshot.state === 'revoked' || snapshot.policy_epoch !== liveProject.policy_epoch) {
        throw new ResearchCoreError(ACCESS_REVOKED, '快照已撤销或策略纪元已变化，中止报告提交（E09）', {
          details: { reason: 'snapshot_access_revoked', snapshot_id: snapshotId },
        });
      }
      if (snapshot.state !== 'sealed') {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '快照未处于 sealed 状态（D06）', {
          details: { reason: 'snapshot_not_sealed', snapshot_id: snapshotId },
        });
      }

      const task = loadTaskRow(db, context.project_id, snapshot.task_id);
      if (!task) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '快照关联的任务不存在', {
          details: { reason: 'task_not_found', task_id: snapshot.task_id },
        });
      }
      requireGrant(context, 'task', task.task_id, 'write');
      requireGrant(context, 'task', task.task_id, 'read');
      if (isTerminalTaskStatus(task.status)) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, `终态任务（${task.status}）不可编排新报告`, {
          details: { reason: 'task_already_terminal', task_id: task.task_id, status: task.status },
        });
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
              task_id: task.task_id,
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
              current_spec_revision: task.spec_revision,
            },
          },
        );
      }
      if (parseSpecRevision(snapshot.task_spec_revision) !== task.spec_revision) {
        throw new ResearchCoreError(STALE_VALIDATION, '快照绑定的任务规格修订已过期', {
          details: { reason: 'snapshot_spec_revision_stale', snapshot_id: snapshotId },
        });
      }

      assertSnapshotSourcesVisible(db, context.project_id, snapshot);
      assertContentObjectVisible(
        db,
        context.project_id,
        prepared.treeObjectId,
        prepared.revision.tree_hash,
      );
      assertContentObjectVisible(
        db,
        context.project_id,
        prepared.citationObjectId,
        prepared.revision.citation_manifest_hash,
      );
      if (prepared.artifactObjectId !== null && prepared.artifactHash !== null) {
        assertContentObjectVisible(
          db,
          context.project_id,
          prepared.artifactObjectId,
          prepared.artifactHash,
        );
      }

      insertReportRevisionRow(db, prepared.revision);
      insertReportPayloadRow(db, {
        project_id: context.project_id,
        report_revision_id: prepared.revision.report_revision_id,
        tree_object_id: prepared.treeObjectId,
        citation_object_id: prepared.citationObjectId,
        artifact_object_id: prepared.artifactObjectId,
        renderer_build: prepared.rendererBuild,
        created_at: now,
        artifact_attached_at: prepared.artifactObjectId !== null ? now : null,
      });
      insertCitationManifestEntriesInTx(
        db,
        context.project_id,
        prepared.revision.report_revision_id,
        prepared.manifest.entries,
      );

      if (task.status === 'Planned') {
        updateTaskStatusAndControlInTx(db, context.project_id, task.task_id, {
          status: 'Running',
        });
      }

      const usage = aggregateTaskBudgetUsage(db, context.project_id, task.task_id);
      const checkpoint = appendTaskCheckpointRow(db, {
        project_id: context.project_id,
        task_id: task.task_id,
        stage: 'compose',
        step_id: `report:compose:${prepared.revision.report_revision_id}`,
        kind: 'committed',
        input_spec_revision: task.spec_revision,
        control_revision: task.control_revision,
        policy_epoch: liveProject.policy_epoch,
        operation_id: null,
        output_refs: {
          report_revision_id: prepared.revision.report_revision_id,
          snapshot_id: snapshotId,
          tree_object_id: prepared.treeObjectId,
          citation_object_id: prepared.citationObjectId,
          artifact_object_id: prepared.artifactObjectId,
          tree_hash: prepared.revision.tree_hash,
          citation_manifest_hash: prepared.revision.citation_manifest_hash,
          artifact_hash: prepared.artifactHash,
        },
        budget_snapshot: usage as unknown as Record<string, unknown>,
        reason_code: null,
        created_at: now,
      });

      const data: ComposeReportData = {
        report_revision_id: prepared.revision.report_revision_id,
        snapshot_id: snapshotId,
        task_id: task.task_id,
        delivery_status: 'draft',
        review_level: prepared.revision.review_level,
        validation_policy_id: prepared.revision.validation_policy_id,
        report_template_id: reportTemplateId,
        tree_hash: prepared.revision.tree_hash,
        citation_manifest_hash: prepared.revision.citation_manifest_hash,
        artifact_hash: prepared.artifactHash,
        payload_refs: {
          tree_object_id: prepared.treeObjectId,
          citation_object_id: prepared.citationObjectId,
          artifact_object_id: prepared.artifactObjectId,
        },
        renderer_build: prepared.rendererBuild,
        citation_count: prepared.manifest.entries.length,
        checkpoint_revision: checkpoint.checkpoint_revision,
      };

      return {
        data,
        taskLink: {
          task_id: task.task_id,
          step_id: `report:compose:${prepared.revision.report_revision_id}`,
          input_spec_revision: task.spec_revision,
          input_refs: {
            snapshot_id: snapshotId,
            report_template_id: reportTemplateId,
          },
        },
      };
    },
  });
}

// ---------------------------------------------------------------------------
// 2. 写一次渲染挂接 / 重渲染一致性验证（N02 §6.2.6）
// ---------------------------------------------------------------------------

export interface RenderReportArtifactPayload {
  report_revision_id: string;
  report_template_id?: string;
}

export interface RenderReportArtifactResult {
  report_revision_id: string;
  attached: boolean;
  verified: boolean;
  artifact_object_id: string;
  artifact_hash: string;
  renderer_build: string;
}

/**
 * 为尚未挂接产物的 draft 报告执行写一次受约束 Markdown 渲染挂接；
 * 若已挂接产物：
 *   - 同构建且重渲染哈希一致 → 返回 attached=false, verified=true（确定性重渲染核验）；
 *   - 字节或构建不同 → 拒绝原地覆写（artifact_write_once_requires_new_revision，N02 §6.2.6）。
 */
export async function renderReportArtifactService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  payload: RenderReportArtifactPayload,
): Promise<RenderReportArtifactResult> {
  const { context, project } = verifyContextAgainstProject(db, rawCtx);
  const rec = assertPlainObjectWithAllowedKeys(
    payload,
    ['report_revision_id', 'report_template_id'],
    'report.render',
  );
  const reportRevisionId = assertRequiredNonEmptyString(
    rec.report_revision_id,
    'report_revision_id',
    'report.render',
  );
  const reportTemplateId =
    rec.report_template_id !== undefined
      ? assertRequiredNonEmptyString(rec.report_template_id, 'report_template_id', 'report.render')
      : undefined;

  const revision = loadReportRevisionRow(db, context.project_id, reportRevisionId);
  if (!revision) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告修订不存在或不属于当前项目', {
      details: { reason: 'report_revision_not_found', report_revision_id: reportRevisionId },
    });
  }
  const payloadRow = loadReportPayloadRow(db, context.project_id, reportRevisionId);
  if (!payloadRow) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告修订缺少 report_payload 正文对象绑定', {
      details: { reason: 'missing_recovery_material', report_revision_id: reportRevisionId },
    });
  }
  const snapshot = loadResearchSnapshotRow(db, context.project_id, revision.snapshot_id);
  if (!snapshot) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告关联的研究快照不存在', {
      details: { reason: 'snapshot_not_found', snapshot_id: revision.snapshot_id },
    });
  }
  if (snapshot.state === 'revoked' || snapshot.policy_epoch !== project.policy_epoch) {
    throw new ResearchCoreError(ACCESS_REVOKED, '快照已撤销或策略纪元已变化，禁止渲染报告（E09）', {
      details: { reason: 'snapshot_access_revoked', snapshot_id: snapshot.snapshot_id },
    });
  }
  if (snapshot.state !== 'sealed') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告关联快照未处于 sealed 状态', {
      details: { reason: 'snapshot_not_sealed', snapshot_id: snapshot.snapshot_id },
    });
  }

  const task = loadTaskRow(db, context.project_id, snapshot.task_id);
  if (!task) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告关联的任务不存在', {
      details: { reason: 'task_not_found', task_id: snapshot.task_id },
    });
  }
  requireGrant(context, 'task', task.task_id, 'write');
  requireGrant(context, 'task', task.task_id, 'read');

  const specRev = parseSpecRevision(snapshot.task_spec_revision);
  const specRow = loadTaskSpecRevisionRow(db, context.project_id, task.task_id, specRev);
  const taskSpec = specRow
    ? readCanonicalJsonObject<TaskSpec>(
        db,
        objectsRoot,
        context.project_id,
        specRow.spec_object_id,
        specRow.spec_hash,
      )
    : null;
  for (const corpusId of taskSpec?.corpus_ids ?? []) {
    requireGrant(context, 'corpus', corpusId, 'read');
  }

  const svMeta = assertSnapshotSourcesVisible(db, context.project_id, snapshot);
  const tree = readCanonicalJsonObject<ReportTree>(
    db,
    objectsRoot,
    context.project_id,
    payloadRow.tree_object_id,
    revision.tree_hash,
  );
  const manifest = readCanonicalJsonObject<CitationManifest>(
    db,
    objectsRoot,
    context.project_id,
    payloadRow.citation_object_id,
    revision.citation_manifest_hash,
  );

  const renderAssets = buildReportRenderAssets(db, context.project_id, snapshot, taskSpec, svMeta);
  const effectiveTemplateId = reportTemplateId ?? taskSpec?.report_template_id;
  if (
    payloadRow.artifact_object_id === null &&
    taskSpec !== null &&
    effectiveTemplateId !== taskSpec.report_template_id
  ) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      '首次渲染挂接的 report_template_id 必须与任务规格一致',
      {
        details: {
          reason: 'report_template_mismatch',
          expected_report_template_id: taskSpec.report_template_id,
          report_template_id: effectiveTemplateId,
        },
      },
    );
  }
  const rendered: RenderedMarkdownArtifact = renderReportTreeToMarkdown(tree, manifest, {
    index: renderAssets.index,
    report_revision_id: reportRevisionId,
    title: taskSpec?.goal,
    report_template_id: effectiveTemplateId,
    validation_policy_id: revision.validation_policy_id,
    questions_by_id: renderAssets.questionsById,
    source_versions_by_id: renderAssets.sourceVersionsById,
    link_source_chain_ids: renderAssets.linkSourceChainIds,
  });
  const integrity = verifyRenderedMarkdownArtifact(
    rendered.markdown,
    manifest,
    reportRevisionId,
    rendered.renderer_build,
  );
  if (!integrity.ok) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '渲染产物未通过完整性自检', {
      details: { reason: 'rendered_artifact_integrity_failed', issues: integrity.issues },
    });
  }

  if (payloadRow.artifact_object_id !== null) {
    assertContentObjectVisible(
      db,
      context.project_id,
      payloadRow.artifact_object_id,
      revision.artifact_hash,
    );
    if (
      revision.artifact_hash === rendered.sha256 &&
      payloadRow.renderer_build === rendered.renderer_build
    ) {
      return {
        report_revision_id: reportRevisionId,
        attached: false,
        verified: true,
        artifact_object_id: payloadRow.artifact_object_id,
        artifact_hash: rendered.sha256,
        renderer_build: rendered.renderer_build,
      };
    }
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      'report_payload.artifact_object_id 仅允许写一次，重渲染产生不同字节必须创建新 ReportRevision（N02 §6.2.6）',
      {
        details: {
          reason: 'artifact_write_once_requires_new_revision',
          report_revision_id: reportRevisionId,
        },
      },
    );
  }

  // 事务外写入 Markdown 内容对象，再短事务写一次挂接。
  const storedArtifact = await putContentObject(
    db,
    objectsRoot,
    context.project_id,
    rendered.bytes,
    MEDIA_TYPE_MARKDOWN_ARTIFACT,
  );

  return withTransaction(db, () => {
    const { project: liveProject } = verifyContextAgainstProject(db, context);
    const livePayload = loadReportPayloadRow(db, context.project_id, reportRevisionId);
    if (!livePayload) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '报告正文对象绑定不存在', {
        details: { reason: 'missing_recovery_material', report_revision_id: reportRevisionId },
      });
    }
    if (livePayload.artifact_object_id !== null) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        '报告产物已由其他并发请求挂接，禁止覆盖（N02 §6.2.6）',
        {
          details: {
            reason: 'artifact_write_once_requires_new_revision',
            report_revision_id: reportRevisionId,
          },
        },
      );
    }
    const liveSnap = loadResearchSnapshotRow(db, context.project_id, revision.snapshot_id);
    if (!liveSnap || liveSnap.state === 'revoked' || liveSnap.policy_epoch !== liveProject.policy_epoch) {
      throw new ResearchCoreError(ACCESS_REVOKED, '快照已撤销或策略纪元已变化（E09）', {
        details: { reason: 'snapshot_access_revoked', snapshot_id: revision.snapshot_id },
      });
    }
    assertSnapshotSourcesVisible(db, context.project_id, liveSnap);
    assertContentObjectVisible(db, context.project_id, storedArtifact.object_id, rendered.sha256);

    const now = new Date().toISOString();
    attachReportArtifactInTx(db, context.project_id, reportRevisionId, {
      artifact_object_id: storedArtifact.object_id,
      artifact_hash: rendered.sha256,
      renderer_build: MARKDOWN_RENDERER_BUILD,
      artifact_attached_at: now,
    });

    const usage = aggregateTaskBudgetUsage(db, context.project_id, task.task_id);
    appendTaskCheckpointRow(db, {
      project_id: context.project_id,
      task_id: task.task_id,
      stage: 'compose',
      step_id: `report:render:${reportRevisionId}`,
      kind: 'committed',
      input_spec_revision: task.spec_revision,
      control_revision: task.control_revision,
      policy_epoch: liveProject.policy_epoch,
      operation_id: null,
      output_refs: {
        report_revision_id: reportRevisionId,
        artifact_object_id: storedArtifact.object_id,
        artifact_hash: rendered.sha256,
        renderer_build: MARKDOWN_RENDERER_BUILD,
      },
      budget_snapshot: usage as unknown as Record<string, unknown>,
      reason_code: null,
      created_at: now,
    });

    return {
      report_revision_id: reportRevisionId,
      attached: true,
      verified: true,
      artifact_object_id: storedArtifact.object_id,
      artifact_hash: rendered.sha256,
      renderer_build: MARKDOWN_RENDERER_BUILD,
    };
  });
}

// ---------------------------------------------------------------------------
// 3. 报告恢复读取与精确引用核验（重启读回、E02、E08、E09、E11）
// ---------------------------------------------------------------------------

export interface InspectReportRevisionPayload {
  report_revision_id: string;
  /** 可选：从持久化 ReportTree 确定性重渲染并核对与已保存 artifact_hash 完全一致。 */
  verify_rerender?: boolean;
}

export interface ResolvedCitationTrace {
  number: number;
  claim: ClaimRevision;
  evidence_links: EvidenceLinkRevision[];
  anchors: EvidenceAnchor[];
  sources: SourceVersionRenderInfo[];
}

export interface InspectReportRevisionData {
  revision: ReportRevision;
  payload: ReportPayloadRow;
  report_tree: ReportTree;
  citation_manifest: CitationManifest;
  artifact_markdown: string | null;
  artifact_integrity: MarkdownIntegrityResult | null;
  resolved_citations: ResolvedCitationTrace[];
  rerender_matches_artifact?: boolean;
}

/**
 * 读取并校验持久化报告修订（重启恢复读回入口）：
 *   - 实时复查 policy_epoch、任务与资料集读权限、快照未撤销与底层源未删除（D09/E09）；
 *   - 从 content_object 读回并校验 ReportTree、CitationManifest 与磁盘 Markdown 字节 SHA-256；
 *   - 校验渲染产物未截断、无原始 HTML 且与 CitationManifest 编号精确一致（E11）；
 *   - 解析返回逐条可追溯引用链（Claim → EvidenceLink → EvidenceAnchor → archived SourceVersion）。
 */
export function inspectReportRevisionService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  payload: InspectReportRevisionPayload,
): InspectReportRevisionData {
  const { context, project } = verifyContextAgainstProject(db, rawCtx);
  const rec = assertPlainObjectWithAllowedKeys(
    payload,
    ['report_revision_id', 'verify_rerender'],
    'report.inspect',
  );
  const reportRevisionId = assertRequiredNonEmptyString(
    rec.report_revision_id,
    'report_revision_id',
    'report.inspect',
  );
  const verifyRerender = rec.verify_rerender === undefined ? false : rec.verify_rerender;
  if (typeof verifyRerender !== 'boolean') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'report.inspect.verify_rerender 必须是布尔值', {
      details: { reason: 'schema_validation_failed', field: 'verify_rerender' },
    });
  }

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
  requireGrant(context, 'task', snapshot.task_id, 'read');
  if (snapshot.state === 'revoked' || snapshot.policy_epoch !== project.policy_epoch) {
    throw new ResearchCoreError(ACCESS_REVOKED, '快照已撤销或策略纪元已变更，禁止读取报告（D09/E09）', {
      details: { reason: 'snapshot_access_revoked', snapshot_id: snapshot.snapshot_id },
    });
  }

  const specRev = parseSpecRevision(snapshot.task_spec_revision);
  const specRow = loadTaskSpecRevisionRow(db, context.project_id, snapshot.task_id, specRev);
  const taskSpec = specRow
    ? readCanonicalJsonObject<TaskSpec>(
        db,
        objectsRoot,
        context.project_id,
        specRow.spec_object_id,
        specRow.spec_hash,
      )
    : null;
  for (const corpusId of taskSpec?.corpus_ids ?? []) {
    requireGrant(context, 'corpus', corpusId, 'read');
  }

  const svMeta = assertSnapshotSourcesVisible(db, context.project_id, snapshot);

  const payloadRow = loadReportPayloadRow(db, context.project_id, reportRevisionId);
  if (!payloadRow) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告缺少 report_payload 正文材料（缺少恢复材料）', {
      details: { reason: 'missing_recovery_material', report_revision_id: reportRevisionId },
    });
  }

  const reportTree = readCanonicalJsonObject<ReportTree>(
    db,
    objectsRoot,
    context.project_id,
    payloadRow.tree_object_id,
    revision.tree_hash,
  );
  const citationManifest = readCanonicalJsonObject<CitationManifest>(
    db,
    objectsRoot,
    context.project_id,
    payloadRow.citation_object_id,
    revision.citation_manifest_hash,
  );

  // 交叉核对表内 citation_manifest_entry 与 canonical CitationManifest 条目数与编号一致。
  const tableEntries = loadCitationManifestEntries(db, context.project_id, reportRevisionId);
  if (tableEntries.length !== citationManifest.entries.length) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'citation_manifest_entry 行数与内容对象不一致', {
      details: { reason: 'citation_manifest_table_mismatch', report_revision_id: reportRevisionId },
    });
  }
  for (let i = 0; i < tableEntries.length; i += 1) {
    const tEntry = tableEntries[i];
    const mEntry = citationManifest.entries[i];
    if (
      tEntry.number !== mEntry.number ||
      tEntry.claim_revision_id !== mEntry.claim_revision_id
    ) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, 'citation_manifest_entry 条目与内容对象不一致', {
        details: { reason: 'citation_manifest_table_mismatch', report_revision_id: reportRevisionId },
      });
    }
  }

  let artifactMarkdown: string | null = null;
  let artifactIntegrity: MarkdownIntegrityResult | null = null;
  if (payloadRow.artifact_object_id !== null) {
    if (!revision.artifact_hash || !payloadRow.renderer_build) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '报告产物缺少 artifact_hash 或 renderer_build 元数据', {
        details: { reason: 'artifact_metadata_incomplete', report_revision_id: reportRevisionId },
      });
    }
    const readRes = readAndVerifyArtifactBytes(
      db,
      objectsRoot,
      context.project_id,
      payloadRow.artifact_object_id,
      revision.artifact_hash,
    );
    artifactMarkdown = readRes.markdown;
    artifactIntegrity = verifyRenderedMarkdownArtifact(
      artifactMarkdown,
      citationManifest,
      reportRevisionId,
      payloadRow.renderer_build,
    );
    if (!artifactIntegrity.ok) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        '报告产物未通过结构/引用/HTML 完整性核验（E11 / V4）',
        {
          details: {
            reason: 'artifact_integrity_failed',
            report_revision_id: reportRevisionId,
            issues: artifactIntegrity.issues,
          },
        },
      );
    }
  }

  const renderAssets = buildReportRenderAssets(db, context.project_id, snapshot, taskSpec, svMeta);
  const resolvedCitations: ResolvedCitationTrace[] = citationManifest.entries.map((entry) => {
    const claim = renderAssets.index.claims_by_id.get(entry.claim_revision_id);
    if (!claim) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '引用清单引用的结论修订缺失', {
        details: { reason: 'claim_not_in_index', claim_revision_id: entry.claim_revision_id },
      });
    }
    const evidenceLinks = entry.evidence_link_revision_ids.map((linkId) => {
      const link = renderAssets.index.evidence_links_by_id.get(linkId);
      if (!link) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '引用清单引用的证据关系缺失', {
          details: { reason: 'link_not_in_index', evidence_link_revision_id: linkId },
        });
      }
      return link;
    });
    const anchors = entry.anchor_ids.map((anchorId) => {
      const anchor = renderAssets.index.anchors_by_id.get(anchorId);
      if (!anchor) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '引用清单引用的锚点缺失', {
          details: { reason: 'anchor_not_in_index', anchor_id: anchorId },
        });
      }
      return anchor;
    });
    const sources = entry.source_version_ids
      .map((svId) => renderAssets.sourceVersionsById.get(svId))
      .filter((s): s is SourceVersionRenderInfo => s !== undefined);
    return {
      number: entry.number,
      claim,
      evidence_links: evidenceLinks,
      anchors,
      sources,
    };
  });

  let rerenderMatchesArtifact: boolean | undefined;
  if (verifyRerender && revision.artifact_hash !== undefined) {
    const rerendered = renderReportTreeToMarkdown(reportTree, citationManifest, {
      index: renderAssets.index,
      report_revision_id: reportRevisionId,
      title: taskSpec?.goal,
      report_template_id: taskSpec?.report_template_id,
      validation_policy_id: revision.validation_policy_id,
      questions_by_id: renderAssets.questionsById,
      source_versions_by_id: renderAssets.sourceVersionsById,
      link_source_chain_ids: renderAssets.linkSourceChainIds,
    });
    rerenderMatchesArtifact = rerendered.sha256 === revision.artifact_hash;
  }

  return {
    revision,
    payload: payloadRow,
    report_tree: reportTree,
    citation_manifest: citationManifest,
    artifact_markdown: artifactMarkdown,
    artifact_integrity: artifactIntegrity,
    resolved_citations: resolvedCitations,
    ...(rerenderMatchesArtifact !== undefined
      ? { rerender_matches_artifact: rerenderMatchesArtifact }
      : {}),
  };
}
