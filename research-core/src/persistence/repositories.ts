// N03 持久化仓库层：提供事务内可复用的 SQLite 读写原语（不自行开启嵌套事务，
// 由上层服务以单个 withTransaction 组合 UnitOfWork）。
// 所有查询一律按 project_id 隔离，杜绝仅凭单 ID 跨项目读取或写入（§10、A20）。

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { canonicalJsonStringify, sortIds, stableHash } from '../canonical.ts';
import { ResearchCoreError, VALIDATION_BLOCKED } from '../errors.ts';
import type { SourceVersionFreshnessInfo } from '../evidence.ts';
import type {
  ParseRevisionRecord,
  SnapshotRegistry,
  SourceVersionRecord,
} from '../snapshot.ts';
import type {
  AnchorLocator,
  CitationEntry,
  ClaimDependency,
  ClaimRevision,
  ClaimScope,
  DeliveryStatus,
  EvidenceAnchor,
  EvidenceLinkRevision,
  OperationStatus,
  QualityFlag,
  QuestionCoverageRecord,
  RepairAction,
  ReportRevision,
  ResearchSnapshot,
  ReviewLevel,
  ReviewMethod,
  ReviewRecord,
  ValidationFinding,
  ValidationInputHashes,
  ValidationLayer,
  ValidationLayerResults,
  ValidationRun,
  ValidationSeverity,
} from '../types.ts';

// ---------------------------------------------------------------------------
// 任务运行状态与行镜像类型
// ---------------------------------------------------------------------------

export type TaskStatus =
  | 'Planned'
  | 'Running'
  | 'Checking'
  | 'Waiting'
  | 'Paused'
  | 'Reconciling'
  | 'Done'
  | 'Failed'
  | 'Cancelled';

export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = ['Done', 'Failed', 'Cancelled'];

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return status === 'Done' || status === 'Failed' || status === 'Cancelled';
}

export interface TaskRow {
  project_id: string;
  task_id: string;
  status: TaskStatus;
  spec_revision: number;
  control_revision: number;
  created_at: string;
}

export interface ValidationPolicyRevisionRow {
  project_id: string;
  validation_policy_id: string;
  policy: 'exploratory' | 'standard' | 'reviewed';
  policy_object_id: string;
  policy_hash: string;
  validator_build: string;
  created_at: string;
}

export interface TaskSpecRevisionRow {
  project_id: string;
  task_id: string;
  spec_revision: number;
  spec_object_id: string;
  spec_hash: string;
  validation_policy_id: string;
  deadline_at: string | null;
  created_at: string;
}

export type TaskCheckpointStage =
  | 'plan'
  | 'ingest'
  | 'search'
  | 'evidence'
  | 'snapshot'
  | 'compose'
  | 'validate'
  | 'deliver'
  | 'control';

export type TaskCheckpointKind = 'accepted' | 'committed' | 'blocked';

export interface TaskCheckpointRow {
  project_id: string;
  task_id: string;
  checkpoint_revision: number;
  stage: TaskCheckpointStage;
  step_id: string;
  kind: TaskCheckpointKind;
  input_spec_revision: number;
  control_revision: number;
  policy_epoch: string;
  operation_id: string | null;
  output_refs: Record<string, unknown>;
  budget_snapshot: Record<string, unknown> | null;
  reason_code: string | null;
  created_at: string;
}

export interface DocumentBlockChainRow {
  project_id: string;
  block_id: string;
  parse_revision_id: string;
  source_version_id: string;
  source_id: string;
  upstream_source_id: string | null;
  object_id: string;
  object_state: 'temporary' | 'visible' | 'deleted';
  version_label: string;
  ordinal: number;
  block_type: string;
  text: string;
  text_sha256: string;
  locator: AnchorLocator;
  source_map: unknown;
}

export interface BudgetTotals {
  model_calls: number;
  input_tokens: number;
  output_tokens: number;
  source_count: number;
  source_bytes: number;
}

export interface TaskBudgetUsageSummary {
  settled: BudgetTotals;
  reserved_or_held_unknown: BudgetTotals;
  total_committed: BudgetTotals;
}

function emptyBudget(): BudgetTotals {
  return {
    model_calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    source_count: 0,
    source_bytes: 0,
  };
}

function addBudgetJson(target: BudgetTotals, jsonText: string | null): void {
  if (jsonText === null || jsonText.length === 0) {
    return;
  }
  const parsed = JSON.parse(jsonText) as Partial<Record<keyof BudgetTotals, unknown>>;
  for (const key of ['model_calls', 'input_tokens', 'output_tokens', 'source_count', 'source_bytes'] as const) {
    const val = parsed[key];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      target[key] += val;
    }
  }
}

// ---------------------------------------------------------------------------
// 验证政策 & 资料集成员
// ---------------------------------------------------------------------------

export function insertValidationPolicyRevisionRow(
  db: DatabaseSync,
  row: ValidationPolicyRevisionRow,
): void {
  db.prepare(
    `INSERT INTO validation_policy_revision (
       project_id, validation_policy_id, policy, policy_object_id,
       policy_hash, validator_build, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.project_id,
    row.validation_policy_id,
    row.policy,
    row.policy_object_id,
    row.policy_hash,
    row.validator_build,
    row.created_at,
  );
}

export function loadValidationPolicyRevisionRow(
  db: DatabaseSync,
  projectId: string,
  validationPolicyId: string,
): ValidationPolicyRevisionRow | undefined {
  return db
    .prepare(
      `SELECT project_id, validation_policy_id, policy, policy_object_id,
              policy_hash, validator_build, created_at
         FROM validation_policy_revision
        WHERE project_id = ? AND validation_policy_id = ?`,
    )
    .get(projectId, validationPolicyId) as ValidationPolicyRevisionRow | undefined;
}

export function corpusExistsInProject(
  db: DatabaseSync,
  projectId: string,
  corpusId: string,
): boolean {
  const row = db
    .prepare(`SELECT 1 AS found FROM corpus WHERE project_id = ? AND corpus_id = ?`)
    .get(projectId, corpusId) as { found?: number } | undefined;
  return row?.found === 1;
}

export function addCorpusMemberInTx(
  db: DatabaseSync,
  projectId: string,
  corpusId: string,
  sourceVersionId: string,
  createdAt: string,
): { corpus_revision: number; added: boolean } {
  const existingActive = db
    .prepare(
      `SELECT 1 AS found FROM corpus_member
        WHERE project_id = ? AND corpus_id = ? AND source_version_id = ? AND removed_in_revision IS NULL`,
    )
    .get(projectId, corpusId, sourceVersionId) as { found?: number } | undefined;
  const corpusRow = db
    .prepare(`SELECT revision FROM corpus WHERE project_id = ? AND corpus_id = ?`)
    .get(projectId, corpusId) as { revision: number | bigint } | undefined;
  if (!corpusRow) {
    throw new Error(`corpus 不存在：project_id=${projectId}, corpus_id=${corpusId}`);
  }
  const currentRev = Number(corpusRow.revision);
  if (existingActive?.found === 1) {
    return { corpus_revision: currentRev, added: false };
  }
  const nextRev = currentRev + 1;
  db.prepare(`UPDATE corpus SET revision = ? WHERE project_id = ? AND corpus_id = ?`).run(
    nextRev,
    projectId,
    corpusId,
  );
  db.prepare(
    `INSERT INTO corpus_member (
       project_id, corpus_id, source_version_id, added_in_revision, removed_in_revision, created_at
     ) VALUES (?, ?, ?, ?, NULL, ?)`,
  ).run(projectId, corpusId, sourceVersionId, nextRev, createdAt);
  return { corpus_revision: nextRev, added: true };
}

export function removeCorpusMemberInTx(
  db: DatabaseSync,
  projectId: string,
  corpusId: string,
  sourceVersionId: string,
): { corpus_revision: number; removed: boolean } {
  const corpusRow = db
    .prepare(`SELECT revision FROM corpus WHERE project_id = ? AND corpus_id = ?`)
    .get(projectId, corpusId) as { revision: number | bigint } | undefined;
  if (!corpusRow) {
    throw new Error(`corpus 不存在：project_id=${projectId}, corpus_id=${corpusId}`);
  }
  const currentRev = Number(corpusRow.revision);
  const active = db
    .prepare(
      `SELECT added_in_revision FROM corpus_member
        WHERE project_id = ? AND corpus_id = ? AND source_version_id = ? AND removed_in_revision IS NULL`,
    )
    .get(projectId, corpusId, sourceVersionId) as { added_in_revision: number | bigint } | undefined;
  if (!active) {
    return { corpus_revision: currentRev, removed: false };
  }
  const nextRev = currentRev + 1;
  db.prepare(`UPDATE corpus SET revision = ? WHERE project_id = ? AND corpus_id = ?`).run(
    nextRev,
    projectId,
    corpusId,
  );
  db.prepare(
    `UPDATE corpus_member
        SET removed_in_revision = ?
      WHERE project_id = ? AND corpus_id = ? AND source_version_id = ? AND added_in_revision = ?`,
  ).run(nextRev, projectId, corpusId, sourceVersionId, Number(active.added_in_revision));
  return { corpus_revision: nextRev, removed: true };
}

/** 列出指定资料集集合下全部有效（未移除且底层 content_object 为 visible）的 source_version_id。 */
export function listActiveCorpusSourceVersionIds(
  db: DatabaseSync,
  projectId: string,
  corpusIds: readonly string[],
): string[] {
  if (corpusIds.length === 0) {
    return [];
  }
  const placeholders = corpusIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT DISTINCT cm.source_version_id
         FROM corpus_member cm
         JOIN source_version sv
           ON sv.project_id = cm.project_id AND sv.source_version_id = cm.source_version_id
         JOIN content_object co
           ON co.project_id = sv.project_id AND co.object_id = sv.object_id
        WHERE cm.project_id = ?
          AND cm.corpus_id IN (${placeholders})
          AND cm.removed_in_revision IS NULL
          AND co.object_state = 'visible'`,
    )
    .all(projectId, ...corpusIds) as unknown as Array<{ source_version_id: string }>;
  return sortIds(rows.map((r) => r.source_version_id));
}

// ---------------------------------------------------------------------------
// Task / TaskSpecRevision / TaskCheckpoint
// ---------------------------------------------------------------------------

export function loadTaskRow(db: DatabaseSync, projectId: string, taskId: string): TaskRow | undefined {
  const row = db
    .prepare(
      `SELECT project_id, task_id, status, spec_revision, control_revision, created_at
         FROM task
        WHERE project_id = ? AND task_id = ?`,
    )
    .get(projectId, taskId) as
    | {
        project_id: string;
        task_id: string;
        status: string;
        spec_revision: number | bigint;
        control_revision: number | bigint;
        created_at: string;
      }
    | undefined;
  if (!row) {
    return undefined;
  }
  return {
    project_id: row.project_id,
    task_id: row.task_id,
    status: row.status as TaskStatus,
    spec_revision: Number(row.spec_revision),
    control_revision: Number(row.control_revision),
    created_at: row.created_at,
  };
}

export function insertTaskRow(db: DatabaseSync, row: TaskRow): void {
  db.prepare(
    `INSERT INTO task (project_id, task_id, status, spec_revision, control_revision, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    row.project_id,
    row.task_id,
    row.status,
    row.spec_revision,
    row.control_revision,
    row.created_at,
  );
}

export function insertTaskSpecRevisionRow(db: DatabaseSync, row: TaskSpecRevisionRow): void {
  db.prepare(
    `INSERT INTO task_spec_revision (
       project_id, task_id, spec_revision, spec_object_id, spec_hash,
       validation_policy_id, deadline_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.project_id,
    row.task_id,
    row.spec_revision,
    row.spec_object_id,
    row.spec_hash,
    row.validation_policy_id,
    row.deadline_at,
    row.created_at,
  );
}

export function loadTaskSpecRevisionRow(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
  specRevision: number,
): TaskSpecRevisionRow | undefined {
  const row = db
    .prepare(
      `SELECT project_id, task_id, spec_revision, spec_object_id, spec_hash,
              validation_policy_id, deadline_at, created_at
         FROM task_spec_revision
        WHERE project_id = ? AND task_id = ? AND spec_revision = ?`,
    )
    .get(projectId, taskId, specRevision) as
    | {
        project_id: string;
        task_id: string;
        spec_revision: number | bigint;
        spec_object_id: string;
        spec_hash: string;
        validation_policy_id: string;
        deadline_at: string | null;
        created_at: string;
      }
    | undefined;
  if (!row) {
    return undefined;
  }
  return {
    ...row,
    spec_revision: Number(row.spec_revision),
  };
}

export function appendTaskCheckpointRow(
  db: DatabaseSync,
  input: Omit<TaskCheckpointRow, 'checkpoint_revision'>,
): TaskCheckpointRow {
  const maxRow = db
    .prepare(
      `SELECT COALESCE(MAX(checkpoint_revision), 0) AS max_rev
         FROM task_checkpoint
        WHERE project_id = ? AND task_id = ?`,
    )
    .get(input.project_id, input.task_id) as { max_rev: number | bigint };
  const nextRevision = Number(maxRow.max_rev) + 1;
  db.prepare(
    `INSERT INTO task_checkpoint (
       project_id, task_id, checkpoint_revision, stage, step_id, kind,
       input_spec_revision, control_revision, policy_epoch, operation_id,
       output_refs, budget_snapshot, reason_code, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.project_id,
    input.task_id,
    nextRevision,
    input.stage,
    input.step_id,
    input.kind,
    input.input_spec_revision,
    input.control_revision,
    input.policy_epoch,
    input.operation_id,
    canonicalJsonStringify(input.output_refs),
    input.budget_snapshot === null ? null : canonicalJsonStringify(input.budget_snapshot),
    input.reason_code,
    input.created_at,
  );
  return { ...input, checkpoint_revision: nextRevision };
}

export function listTaskCheckpoints(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
  limit: number,
): TaskCheckpointRow[] {
  const rows = db
    .prepare(
      `SELECT project_id, task_id, checkpoint_revision, stage, step_id, kind,
              input_spec_revision, control_revision, policy_epoch, operation_id,
              output_refs, budget_snapshot, reason_code, created_at
         FROM task_checkpoint
        WHERE project_id = ? AND task_id = ?
        ORDER BY checkpoint_revision DESC
        LIMIT ?`,
    )
    .all(projectId, taskId, limit) as unknown as Array<{
    project_id: string;
    task_id: string;
    checkpoint_revision: number | bigint;
    stage: string;
    step_id: string;
    kind: string;
    input_spec_revision: number | bigint;
    control_revision: number | bigint;
    policy_epoch: string;
    operation_id: string | null;
    output_refs: string;
    budget_snapshot: string | null;
    reason_code: string | null;
    created_at: string;
  }>;
  return rows.map((row) => ({
    project_id: row.project_id,
    task_id: row.task_id,
    checkpoint_revision: Number(row.checkpoint_revision),
    stage: row.stage as TaskCheckpointStage,
    step_id: row.step_id,
    kind: row.kind as TaskCheckpointKind,
    input_spec_revision: Number(row.input_spec_revision),
    control_revision: Number(row.control_revision),
    policy_epoch: row.policy_epoch,
    operation_id: row.operation_id,
    output_refs: JSON.parse(row.output_refs) as Record<string, unknown>,
    budget_snapshot:
      row.budget_snapshot === null
        ? null
        : (JSON.parse(row.budget_snapshot) as Record<string, unknown>),
    reason_code: row.reason_code,
    created_at: row.created_at,
  }));
}

/** 按持久化 operation_attempt 实时汇总任务的已结算预算与未结算占用（N02 §2.1）。 */
export function aggregateTaskBudgetUsage(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
): TaskBudgetUsageSummary {
  const rows = db
    .prepare(
      `SELECT oa.budget_reserved, oa.budget_settled, oa.budget_state
         FROM operation_attempt oa
         JOIN task_operation to_
           ON to_.project_id = oa.project_id AND to_.operation_id = oa.operation_id
        WHERE to_.project_id = ? AND to_.task_id = ?`,
    )
    .all(projectId, taskId) as unknown as Array<{
    budget_reserved: string;
    budget_settled: string | null;
    budget_state: string;
  }>;
  const settled = emptyBudget();
  const reservedOrHeld = emptyBudget();
  for (const row of rows) {
    if (row.budget_state === 'settled') {
      addBudgetJson(settled, row.budget_settled);
    } else if (row.budget_state === 'reserved' || row.budget_state === 'held_unknown') {
      addBudgetJson(reservedOrHeld, row.budget_reserved);
    }
  }
  return {
    settled,
    reserved_or_held_unknown: reservedOrHeld,
    total_committed: {
      model_calls: settled.model_calls + reservedOrHeld.model_calls,
      input_tokens: settled.input_tokens + reservedOrHeld.input_tokens,
      output_tokens: settled.output_tokens + reservedOrHeld.output_tokens,
      source_count: settled.source_count + reservedOrHeld.source_count,
      source_bytes: settled.source_bytes + reservedOrHeld.source_bytes,
    },
  };
}

/** 递增某任务所有非终态关联操作的 lease_generation（research.revise 等控制变更时调用）。 */
export function bumpActiveTaskOperationsGenerationInTx(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
  updatedAt: string,
): string[] {
  const activeOps = db
    .prepare(
      `SELECT o.operation_id
         FROM operation o
         JOIN task_operation t
           ON t.project_id = o.project_id AND t.operation_id = o.operation_id
        WHERE t.project_id = ? AND t.task_id = ?
          AND o.status IN ('accepted', 'running', 'reconciling')
        ORDER BY o.operation_id ASC`,
    )
    .all(projectId, taskId) as unknown as Array<{ operation_id: string }>;
  const stmt = db.prepare(
    `UPDATE operation
        SET lease_generation = lease_generation + 1, updated_at = ?
      WHERE project_id = ? AND operation_id = ?`,
  );
  for (const row of activeOps) {
    stmt.run(updatedAt, projectId, row.operation_id);
  }
  return activeOps.map((r) => r.operation_id);
}

// ---------------------------------------------------------------------------
// DocumentBlock 链路 / EvidenceAnchor / Claim / EvidenceLink / Review / Dependency
// ---------------------------------------------------------------------------

export function loadDocumentBlockChain(
  db: DatabaseSync,
  projectId: string,
  blockId: string,
): DocumentBlockChainRow | undefined {
  const row = db
    .prepare(
      `SELECT b.project_id, b.block_id, b.parse_revision_id, pr.source_version_id,
              sv.source_id, s.upstream_source_id, sv.object_id, co.object_state,
              sv.version_label, b.ordinal, b.block_type, b.text, b.text_sha256,
              b.locator, b.source_map
         FROM document_block b
         JOIN parse_revision pr
           ON pr.project_id = b.project_id AND pr.parse_revision_id = b.parse_revision_id
         JOIN source_version sv
           ON sv.project_id = pr.project_id AND sv.source_version_id = pr.source_version_id
         JOIN source s
           ON s.project_id = sv.project_id AND s.source_id = sv.source_id
         JOIN content_object co
           ON co.project_id = sv.project_id AND co.object_id = sv.object_id
        WHERE b.project_id = ? AND b.block_id = ?`,
    )
    .get(projectId, blockId) as
    | {
        project_id: string;
        block_id: string;
        parse_revision_id: string;
        source_version_id: string;
        source_id: string;
        upstream_source_id: string | null;
        object_id: string;
        object_state: string;
        version_label: string;
        ordinal: number | bigint;
        block_type: string;
        text: string;
        text_sha256: string;
        locator: string;
        source_map: string | null;
      }
    | undefined;
  if (!row) {
    return undefined;
  }
  return {
    project_id: row.project_id,
    block_id: row.block_id,
    parse_revision_id: row.parse_revision_id,
    source_version_id: row.source_version_id,
    source_id: row.source_id,
    upstream_source_id: row.upstream_source_id,
    object_id: row.object_id,
    object_state: row.object_state as 'temporary' | 'visible' | 'deleted',
    version_label: row.version_label,
    ordinal: Number(row.ordinal),
    block_type: row.block_type,
    text: row.text,
    text_sha256: row.text_sha256,
    locator: JSON.parse(row.locator) as AnchorLocator,
    source_map: row.source_map === null ? null : (JSON.parse(row.source_map) as unknown),
  };
}

export function insertEvidenceAnchorRow(db: DatabaseSync, anchor: EvidenceAnchor): void {
  db.prepare(
    `INSERT INTO evidence_anchor (
       project_id, anchor_id, source_version_id, parse_revision_id, block_id,
       span_start, span_end, quote, quote_sha256, locator, quality_flags
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    anchor.project_id,
    anchor.anchor_id,
    anchor.source_version_id,
    anchor.parse_revision_id,
    anchor.block_id,
    anchor.span.start,
    anchor.span.end,
    anchor.quote,
    anchor.quote_sha256,
    canonicalJsonStringify(anchor.locator),
    canonicalJsonStringify(anchor.quality_flags),
  );
}

interface RawAnchorRow {
  project_id: string;
  anchor_id: string;
  source_version_id: string;
  parse_revision_id: string;
  block_id: string;
  span_start: number | bigint;
  span_end: number | bigint;
  quote: string;
  quote_sha256: string;
  locator: string;
  quality_flags: string;
}

function mapAnchorRow(row: RawAnchorRow): EvidenceAnchor {
  return {
    schema_version: '1.0',
    anchor_id: row.anchor_id,
    project_id: row.project_id,
    source_version_id: row.source_version_id,
    parse_revision_id: row.parse_revision_id,
    block_id: row.block_id,
    span: {
      start: Number(row.span_start),
      end: Number(row.span_end),
    },
    quote: row.quote,
    quote_sha256: row.quote_sha256,
    locator: JSON.parse(row.locator) as AnchorLocator,
    quality_flags: JSON.parse(row.quality_flags) as QualityFlag[],
  };
}

export function loadEvidenceAnchorRow(
  db: DatabaseSync,
  projectId: string,
  anchorId: string,
): EvidenceAnchor | undefined {
  const row = db
    .prepare(
      `SELECT project_id, anchor_id, source_version_id, parse_revision_id, block_id,
              span_start, span_end, quote, quote_sha256, locator, quality_flags
         FROM evidence_anchor
        WHERE project_id = ? AND anchor_id = ?`,
    )
    .get(projectId, anchorId) as RawAnchorRow | undefined;
  return row ? mapAnchorRow(row) : undefined;
}

export function loadEvidenceAnchorsByIds(
  db: DatabaseSync,
  projectId: string,
  anchorIds: readonly string[],
): Map<string, EvidenceAnchor> {
  const map = new Map<string, EvidenceAnchor>();
  if (anchorIds.length === 0) {
    return map;
  }
  const placeholders = anchorIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT project_id, anchor_id, source_version_id, parse_revision_id, block_id,
              span_start, span_end, quote, quote_sha256, locator, quality_flags
         FROM evidence_anchor
        WHERE project_id = ? AND anchor_id IN (${placeholders})`,
    )
    .all(projectId, ...anchorIds) as unknown as RawAnchorRow[];
  for (const row of rows) {
    map.set(row.anchor_id, mapAnchorRow(row));
  }
  return map;
}

interface RawClaimRevisionRow {
  project_id: string;
  claim_revision_id: string;
  claim_id: string;
  task_id: string;
  question_id: string;
  statement: string;
  kind: string;
  scope: string;
  epistemic_status: string;
  freshness_status: string;
  authored_by: string;
  created_at: string;
  superseded_by: string | null;
}

function mapClaimRevisionRow(row: RawClaimRevisionRow): ClaimRevision {
  return {
    claim_id: row.claim_id,
    claim_revision_id: row.claim_revision_id,
    project_id: row.project_id,
    task_id: row.task_id,
    question_id: row.question_id,
    statement: row.statement,
    kind: row.kind as ClaimRevision['kind'],
    scope: JSON.parse(row.scope) as ClaimScope,
    epistemic_status: row.epistemic_status as ClaimRevision['epistemic_status'],
    freshness_status: row.freshness_status as ClaimRevision['freshness_status'],
    authored_by: row.authored_by,
    created_at: row.created_at,
    ...(row.superseded_by !== null ? { superseded_by: row.superseded_by } : {}),
  };
}

export function insertClaimRowIfNotExists(
  db: DatabaseSync,
  projectId: string,
  claimId: string,
  createdAt: string,
): void {
  db.prepare(
    `INSERT OR IGNORE INTO claim (project_id, claim_id, created_at) VALUES (?, ?, ?)`,
  ).run(projectId, claimId, createdAt);
}

export function insertClaimRevisionRow(db: DatabaseSync, claim: ClaimRevision): void {
  db.prepare(
    `INSERT INTO claim_revision (
       project_id, claim_revision_id, claim_id, task_id, question_id,
       statement, kind, scope, epistemic_status, freshness_status,
       authored_by, created_at, superseded_by
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    claim.project_id,
    claim.claim_revision_id,
    claim.claim_id,
    claim.task_id,
    claim.question_id,
    claim.statement,
    claim.kind,
    canonicalJsonStringify(claim.scope),
    claim.epistemic_status,
    claim.freshness_status,
    claim.authored_by,
    claim.created_at,
    claim.superseded_by ?? null,
  );
}

export function updateClaimRevisionSupersededBy(
  db: DatabaseSync,
  projectId: string,
  previousRevisionId: string,
  nextRevisionId: string,
): void {
  db.prepare(
    `UPDATE claim_revision
        SET superseded_by = ?
      WHERE project_id = ? AND claim_revision_id = ?`,
  ).run(nextRevisionId, projectId, previousRevisionId);
}

export function updateClaimRevisionComputedStatus(
  db: DatabaseSync,
  projectId: string,
  claimRevisionId: string,
  epistemicStatus: ClaimRevision['epistemic_status'],
  freshnessStatus: ClaimRevision['freshness_status'],
): void {
  db.prepare(
    `UPDATE claim_revision
        SET epistemic_status = ?, freshness_status = ?
      WHERE project_id = ? AND claim_revision_id = ?`,
  ).run(epistemicStatus, freshnessStatus, projectId, claimRevisionId);
}

export function loadClaimRevisionRow(
  db: DatabaseSync,
  projectId: string,
  claimRevisionId: string,
): ClaimRevision | undefined {
  const row = db
    .prepare(
      `SELECT project_id, claim_revision_id, claim_id, task_id, question_id,
              statement, kind, scope, epistemic_status, freshness_status,
              authored_by, created_at, superseded_by
         FROM claim_revision
        WHERE project_id = ? AND claim_revision_id = ?`,
    )
    .get(projectId, claimRevisionId) as RawClaimRevisionRow | undefined;
  return row ? mapClaimRevisionRow(row) : undefined;
}

export function loadClaimRevisionsByIds(
  db: DatabaseSync,
  projectId: string,
  claimRevisionIds: readonly string[],
): Map<string, ClaimRevision> {
  const map = new Map<string, ClaimRevision>();
  if (claimRevisionIds.length === 0) {
    return map;
  }
  const placeholders = claimRevisionIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT project_id, claim_revision_id, claim_id, task_id, question_id,
              statement, kind, scope, epistemic_status, freshness_status,
              authored_by, created_at, superseded_by
         FROM claim_revision
        WHERE project_id = ? AND claim_revision_id IN (${placeholders})`,
    )
    .all(projectId, ...claimRevisionIds) as unknown as RawClaimRevisionRow[];
  for (const row of rows) {
    map.set(row.claim_revision_id, mapClaimRevisionRow(row));
  }
  return map;
}

export function loadClaimRevisionsByTask(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
): ClaimRevision[] {
  const rows = db
    .prepare(
      `SELECT project_id, claim_revision_id, claim_id, task_id, question_id,
              statement, kind, scope, epistemic_status, freshness_status,
              authored_by, created_at, superseded_by
         FROM claim_revision
        WHERE project_id = ? AND task_id = ?
        ORDER BY created_at ASC, claim_revision_id ASC`,
    )
    .all(projectId, taskId) as unknown as RawClaimRevisionRow[];
  return rows.map(mapClaimRevisionRow);
}

interface RawLinkRow {
  project_id: string;
  evidence_link_revision_id: string;
  claim_revision_id: string;
  anchor_ids: string;
  relation: string;
  authored_by: string;
  created_at: string;
}

function mapLinkRow(row: RawLinkRow): EvidenceLinkRevision {
  return {
    evidence_link_revision_id: row.evidence_link_revision_id,
    project_id: row.project_id,
    claim_revision_id: row.claim_revision_id,
    anchor_ids: JSON.parse(row.anchor_ids) as string[],
    relation: row.relation as EvidenceLinkRevision['relation'],
    authored_by: row.authored_by,
    created_at: row.created_at,
  };
}

export function insertEvidenceLinkRevisionRow(
  db: DatabaseSync,
  link: EvidenceLinkRevision,
  reviewMethod: string | null = null,
): void {
  db.prepare(
    `INSERT INTO evidence_link_revision (
       project_id, evidence_link_revision_id, claim_revision_id,
       anchor_ids, relation, review_method, authored_by, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    link.project_id,
    link.evidence_link_revision_id,
    link.claim_revision_id,
    canonicalJsonStringify(link.anchor_ids),
    link.relation,
    reviewMethod,
    link.authored_by,
    link.created_at,
  );
}

export function loadEvidenceLinkRow(
  db: DatabaseSync,
  projectId: string,
  linkId: string,
): EvidenceLinkRevision | undefined {
  const row = db
    .prepare(
      `SELECT project_id, evidence_link_revision_id, claim_revision_id,
              anchor_ids, relation, authored_by, created_at
         FROM evidence_link_revision
        WHERE project_id = ? AND evidence_link_revision_id = ?`,
    )
    .get(projectId, linkId) as RawLinkRow | undefined;
  return row ? mapLinkRow(row) : undefined;
}

export function loadEvidenceLinksByClaimRevision(
  db: DatabaseSync,
  projectId: string,
  claimRevisionId: string,
): EvidenceLinkRevision[] {
  const rows = db
    .prepare(
      `SELECT project_id, evidence_link_revision_id, claim_revision_id,
              anchor_ids, relation, authored_by, created_at
         FROM evidence_link_revision
        WHERE project_id = ? AND claim_revision_id = ?
        ORDER BY created_at ASC, evidence_link_revision_id ASC`,
    )
    .all(projectId, claimRevisionId) as unknown as RawLinkRow[];
  return rows.map(mapLinkRow);
}

export function insertReviewRecordRow(db: DatabaseSync, review: ReviewRecord): void {
  db.prepare(
    `INSERT INTO review_record (
       project_id, review_id, subject_type, subject_revision_id,
       judgement, method, reviewer_build, input_hash, rationale, reviewed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    review.project_id,
    review.review_id,
    review.subject_type,
    review.subject_revision_id,
    review.judgement,
    review.method,
    review.reviewer_build,
    review.input_hash,
    review.rationale,
    review.reviewed_at,
  );
}

export function loadReviewRecordsBySubjects(
  db: DatabaseSync,
  projectId: string,
  subjectType: ReviewRecord['subject_type'],
  subjectRevisionIds: readonly string[],
): Map<string, ReviewRecord[]> {
  const map = new Map<string, ReviewRecord[]>();
  if (subjectRevisionIds.length === 0) {
    return map;
  }
  const placeholders = subjectRevisionIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT project_id, review_id, subject_type, subject_revision_id,
              judgement, method, reviewer_build, input_hash, rationale, reviewed_at
         FROM review_record
        WHERE project_id = ? AND subject_type = ? AND subject_revision_id IN (${placeholders})
        ORDER BY reviewed_at ASC, review_id ASC`,
    )
    .all(projectId, subjectType, ...subjectRevisionIds) as unknown as ReviewRecord[];
  for (const row of rows) {
    const list = map.get(row.subject_revision_id) ?? [];
    list.push(row);
    map.set(row.subject_revision_id, list);
  }
  return map;
}

export function insertClaimDependencyRow(db: DatabaseSync, dep: ClaimDependency): void {
  db.prepare(
    `INSERT INTO claim_dependency (
       project_id, claim_dependency_id, parent_claim_revision_id,
       child_claim_revision_id, dependency_type, rationale, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    dep.project_id,
    dep.claim_dependency_id,
    dep.parent_claim_revision_id,
    dep.child_claim_revision_id,
    dep.dependency_type,
    dep.rationale,
    dep.created_at,
  );
}

export function loadAllClaimDependenciesForProject(
  db: DatabaseSync,
  projectId: string,
): ClaimDependency[] {
  return db
    .prepare(
      `SELECT project_id, claim_dependency_id, parent_claim_revision_id,
              child_claim_revision_id, dependency_type, rationale, created_at
         FROM claim_dependency
        WHERE project_id = ?
        ORDER BY created_at ASC, claim_dependency_id ASC`,
    )
    .all(projectId) as unknown as ClaimDependency[];
}

export function loadSourceVersionFreshnessMap(
  db: DatabaseSync,
  projectId: string,
  sourceVersionIds: readonly string[],
): Map<string, SourceVersionFreshnessInfo & { object_state: string; source_id: string }> {
  const map = new Map<string, SourceVersionFreshnessInfo & { object_state: string; source_id: string }>();
  if (sourceVersionIds.length === 0) {
    return map;
  }
  const placeholders = sourceVersionIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT sv.source_version_id, sv.version_label, sv.source_id, co.object_state
         FROM source_version sv
         JOIN content_object co
           ON co.project_id = sv.project_id AND co.object_id = sv.object_id
        WHERE sv.project_id = ? AND sv.source_version_id IN (${placeholders})`,
    )
    .all(projectId, ...sourceVersionIds) as unknown as Array<{
    source_version_id: string;
    version_label: string;
    source_id: string;
    object_state: string;
  }>;
  for (const row of rows) {
    map.set(row.source_version_id, {
      source_version_id: row.source_version_id,
      version_label: row.version_label,
      published_at: null,
      object_state: row.object_state,
      source_id: row.source_id,
    });
  }
  return map;
}

/**
 * 沿 source.upstream_source_id 向上回溯根来源 ID，为一组 EvidenceLinkRevision 构建
 * 独立来源链映射（A12 / E13：同一原始来源的转载合并计 1 条来源链）。
 * 若单个链接的多个锚点指向多条根链，以排序后组合键标识该链接的根链集合。
 */
export function resolveLinkSourceChainIds(
  db: DatabaseSync,
  projectId: string,
  links: readonly EvidenceLinkRevision[],
  anchorsById: ReadonlyMap<string, EvidenceAnchor>,
): Map<string, string> {
  const sourceRows = db
    .prepare(`SELECT source_id, upstream_source_id FROM source WHERE project_id = ?`)
    .all(projectId) as unknown as Array<{ source_id: string; upstream_source_id: string | null }>;
  const upstreamBySource = new Map<string, string | null>();
  for (const row of sourceRows) {
    upstreamBySource.set(row.source_id, row.upstream_source_id);
  }

  const rootSourceOf = (sourceId: string): string => {
    const visited = new Set<string>();
    let current = sourceId;
    while (!visited.has(current)) {
      visited.add(current);
      const up = upstreamBySource.get(current);
      if (up === null || up === undefined) {
        return current;
      }
      current = up;
    }
    return current;
  };

  const svIds = new Set<string>();
  for (const link of links) {
    for (const anchorId of link.anchor_ids) {
      const anchor = anchorsById.get(anchorId);
      if (anchor) {
        svIds.add(anchor.source_version_id);
      }
    }
  }
  const svMap = loadSourceVersionFreshnessMap(db, projectId, [...svIds]);

  const result = new Map<string, string>();
  for (const link of links) {
    const roots = new Set<string>();
    for (const anchorId of link.anchor_ids) {
      const anchor = anchorsById.get(anchorId);
      if (!anchor) {
        continue;
      }
      const svInfo = svMap.get(anchor.source_version_id);
      if (svInfo) {
        roots.add(rootSourceOf(svInfo.source_id));
      }
    }
    if (roots.size > 0) {
      result.set(link.evidence_link_revision_id, sortIds([...roots]).join('|'));
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// ResearchSnapshot 读写与 SnapshotRegistry 组装
// ---------------------------------------------------------------------------

export function buildSnapshotRegistryFromDb(
  db: DatabaseSync,
  projectId: string,
  ids: {
    source_version_ids: readonly string[];
    parse_revision_ids: readonly string[];
    claim_revision_ids: readonly string[];
    evidence_link_revision_ids: readonly string[];
    review_record_ids: readonly string[];
    claim_dependency_ids: readonly string[];
  },
): SnapshotRegistry {
  const sourceVersionsById = new Map<string, SourceVersionRecord>();
  if (ids.source_version_ids.length > 0) {
    const ph = ids.source_version_ids.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT project_id, source_version_id FROM source_version
          WHERE project_id = ? AND source_version_id IN (${ph})`,
      )
      .all(projectId, ...ids.source_version_ids) as unknown as SourceVersionRecord[];
    for (const row of rows) {
      sourceVersionsById.set(row.source_version_id, row);
    }
  }

  const parseRevisionsById = new Map<string, ParseRevisionRecord>();
  if (ids.parse_revision_ids.length > 0) {
    const ph = ids.parse_revision_ids.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT project_id, parse_revision_id, source_version_id FROM parse_revision
          WHERE project_id = ? AND parse_revision_id IN (${ph})`,
      )
      .all(projectId, ...ids.parse_revision_ids) as unknown as ParseRevisionRecord[];
    for (const row of rows) {
      parseRevisionsById.set(row.parse_revision_id, row);
    }
  }

  const claimsById = loadClaimRevisionsByIds(db, projectId, ids.claim_revision_ids);

  const evidenceLinksById = new Map<string, EvidenceLinkRevision>();
  const allAnchorIds = new Set<string>();
  if (ids.evidence_link_revision_ids.length > 0) {
    const ph = ids.evidence_link_revision_ids.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT project_id, evidence_link_revision_id, claim_revision_id,
                anchor_ids, relation, authored_by, created_at
           FROM evidence_link_revision
          WHERE project_id = ? AND evidence_link_revision_id IN (${ph})`,
      )
      .all(projectId, ...ids.evidence_link_revision_ids) as unknown as RawLinkRow[];
    for (const row of rows) {
      const link = mapLinkRow(row);
      evidenceLinksById.set(link.evidence_link_revision_id, link);
      for (const anchorId of link.anchor_ids) {
        allAnchorIds.add(anchorId);
      }
    }
  }

  const anchorsById = loadEvidenceAnchorsByIds(db, projectId, [...allAnchorIds]);

  const reviewRecordsById = new Map<string, ReviewRecord>();
  if (ids.review_record_ids.length > 0) {
    const ph = ids.review_record_ids.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT project_id, review_id, subject_type, subject_revision_id,
                judgement, method, reviewer_build, input_hash, rationale, reviewed_at
           FROM review_record
          WHERE project_id = ? AND review_id IN (${ph})`,
      )
      .all(projectId, ...ids.review_record_ids) as unknown as ReviewRecord[];
    for (const row of rows) {
      reviewRecordsById.set(row.review_id, row);
    }
  }

  const claimDependenciesById = new Map<string, ClaimDependency>();
  if (ids.claim_dependency_ids.length > 0) {
    const ph = ids.claim_dependency_ids.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT project_id, claim_dependency_id, parent_claim_revision_id,
                child_claim_revision_id, dependency_type, rationale, created_at
           FROM claim_dependency
          WHERE project_id = ? AND claim_dependency_id IN (${ph})`,
      )
      .all(projectId, ...ids.claim_dependency_ids) as unknown as ClaimDependency[];
    for (const row of rows) {
      claimDependenciesById.set(row.claim_dependency_id, row);
    }
  }

  return {
    source_versions_by_id: sourceVersionsById,
    parse_revisions_by_id: parseRevisionsById,
    claims_by_id: claimsById,
    evidence_links_by_id: evidenceLinksById,
    anchors_by_id: anchorsById,
    review_records_by_id: reviewRecordsById,
    claim_dependencies_by_id: claimDependenciesById,
  };
}

export function insertResearchSnapshotRow(db: DatabaseSync, snapshot: ResearchSnapshot): void {
  db.prepare(
    `INSERT INTO research_snapshot (
       project_id, snapshot_id, task_id, state, task_spec_revision,
       question_ids, source_version_ids, parse_revision_ids,
       claim_revision_ids, evidence_link_revision_ids, review_record_ids,
       claim_dependency_ids, retrieval_config, validation_policy_id,
       policy_epoch, sealed_manifest_hash, sealed_at, revoked_reason
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    snapshot.project_id,
    snapshot.snapshot_id,
    snapshot.task_id,
    snapshot.state,
    snapshot.task_spec_revision,
    canonicalJsonStringify(sortIds(snapshot.question_ids)),
    canonicalJsonStringify(sortIds(snapshot.source_version_ids)),
    canonicalJsonStringify(sortIds(snapshot.parse_revision_ids)),
    canonicalJsonStringify(sortIds(snapshot.claim_revision_ids)),
    canonicalJsonStringify(sortIds(snapshot.evidence_link_revision_ids)),
    canonicalJsonStringify(sortIds(snapshot.review_record_ids)),
    canonicalJsonStringify(sortIds(snapshot.claim_dependency_ids)),
    snapshot.retrieval_config === undefined ? null : canonicalJsonStringify(snapshot.retrieval_config),
    snapshot.validation_policy_id,
    snapshot.policy_epoch,
    snapshot.sealed_manifest_hash ?? null,
    snapshot.sealed_at ?? null,
    snapshot.revoked_reason ?? null,
  );
}

export function loadResearchSnapshotRow(
  db: DatabaseSync,
  projectId: string,
  snapshotId: string,
): ResearchSnapshot | undefined {
  const row = db
    .prepare(
      `SELECT project_id, snapshot_id, task_id, state, task_spec_revision,
              question_ids, source_version_ids, parse_revision_ids,
              claim_revision_ids, evidence_link_revision_ids, review_record_ids,
              claim_dependency_ids, retrieval_config, validation_policy_id,
              policy_epoch, sealed_manifest_hash, sealed_at, revoked_reason
         FROM research_snapshot
        WHERE project_id = ? AND snapshot_id = ?`,
    )
    .get(projectId, snapshotId) as
    | {
        project_id: string;
        snapshot_id: string;
        task_id: string;
        state: string;
        task_spec_revision: string;
        question_ids: string;
        source_version_ids: string;
        parse_revision_ids: string;
        claim_revision_ids: string;
        evidence_link_revision_ids: string;
        review_record_ids: string;
        claim_dependency_ids: string;
        retrieval_config: string | null;
        validation_policy_id: string;
        policy_epoch: string;
        sealed_manifest_hash: string | null;
        sealed_at: string | null;
        revoked_reason: string | null;
      }
    | undefined;
  if (!row) {
    return undefined;
  }
  return {
    snapshot_id: row.snapshot_id,
    project_id: row.project_id,
    task_id: row.task_id,
    state: row.state as ResearchSnapshot['state'],
    task_spec_revision: row.task_spec_revision,
    question_ids: JSON.parse(row.question_ids) as string[],
    source_version_ids: JSON.parse(row.source_version_ids) as string[],
    parse_revision_ids: JSON.parse(row.parse_revision_ids) as string[],
    claim_revision_ids: JSON.parse(row.claim_revision_ids) as string[],
    evidence_link_revision_ids: JSON.parse(row.evidence_link_revision_ids) as string[],
    review_record_ids: JSON.parse(row.review_record_ids) as string[],
    claim_dependency_ids: JSON.parse(row.claim_dependency_ids) as string[],
    ...(row.retrieval_config !== null
      ? {
          retrieval_config: JSON.parse(row.retrieval_config) as Record<
            string,
            string | number | boolean
          >,
        }
      : {}),
    validation_policy_id: row.validation_policy_id,
    policy_epoch: row.policy_epoch,
    ...(row.sealed_manifest_hash !== null ? { sealed_manifest_hash: row.sealed_manifest_hash } : {}),
    ...(row.sealed_at !== null ? { sealed_at: row.sealed_at } : {}),
    ...(row.revoked_reason !== null ? { revoked_reason: row.revoked_reason } : {}),
  };
}

export function updateResearchSnapshotRevoked(
  db: DatabaseSync,
  projectId: string,
  snapshotId: string,
  revokedReason: string,
): void {
  db.prepare(
    `UPDATE research_snapshot
        SET state = 'revoked', revoked_reason = ?
      WHERE project_id = ? AND snapshot_id = ?`,
  ).run(revokedReason, projectId, snapshotId);
}

// ---------------------------------------------------------------------------
// N04：task_operation / operation_attempt / 预算校验与任务状态更新原语
// ---------------------------------------------------------------------------

export type OperationAttemptSideEffectClass = 'deterministic' | 'external_side_effect';
export type OperationAttemptBudgetState = 'reserved' | 'settled' | 'released' | 'held_unknown';
export type OperationAttemptStatus =
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'reconciling'
  | 'cancelled';

export interface TaskOperationRow {
  project_id: string;
  operation_id: string;
  task_id: string;
  step_id: string;
  stage: TaskCheckpointStage;
  input_spec_revision: number;
  input_refs: Record<string, unknown>;
  intent_schema_version: string;
  intent_object_id: string;
  intent_hash: string;
  created_at: string;
}

export interface JoinedTaskOperationRecord extends TaskOperationRow {
  operation_kind: string;
  idempotency_key: string;
  status: OperationStatus;
  lease_generation: number;
  attempt: number;
  receipt?: Record<string, unknown>;
  updated_at: string;
}

export interface OperationAttemptRow {
  project_id: string;
  operation_id: string;
  attempt: number;
  generation: number;
  control_revision: number;
  policy_epoch: string;
  request_fingerprint: string;
  side_effect_class: OperationAttemptSideEffectClass;
  dispatched_at: string | null;
  external_request_id: string | null;
  result_object_id: string | null;
  result_hash: string | null;
  budget_reserved: BudgetTotals;
  budget_settled: BudgetTotals | null;
  budget_state: OperationAttemptBudgetState;
  status: OperationAttemptStatus;
  note: string | null;
  created_at: string;
  updated_at: string;
}

export interface BudgetLimitSpec {
  max_model_calls: number;
  max_input_tokens: number;
  max_output_tokens: number;
  max_source_count: number;
  max_source_bytes: number;
  deadline_at: string | null;
}

export interface BudgetAvailabilityResult {
  ok: boolean;
  deadline_exceeded: boolean;
  exceeded_dimensions: Array<keyof BudgetTotals>;
  usage: TaskBudgetUsageSummary;
  limits: BudgetLimitSpec;
  remaining: BudgetTotals;
  requested: BudgetTotals;
}

/** 构造全零预算对象。 */
export function zeroBudgetTotals(): BudgetTotals {
  return {
    model_calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    source_count: 0,
    source_bytes: 0,
  };
}

/** 规范化并校验预算五维均为非负安全整数（缺少字段默认 0）。 */
export function normalizeBudgetTotals(
  input: Partial<BudgetTotals> | undefined,
  contextName = 'budget',
): BudgetTotals {
  const out = zeroBudgetTotals();
  if (input === undefined) {
    return out;
  }
  const allowed = new Set<string>([
    'model_calls',
    'input_tokens',
    'output_tokens',
    'source_count',
    'source_bytes',
  ]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        `${contextName} 包含未声明预算字段 '${key}'`,
        {
          details: { reason: 'schema_validation_failed', context: contextName, field: key },
        },
      );
    }
  }
  for (const key of [
    'model_calls',
    'input_tokens',
    'output_tokens',
    'source_count',
    'source_bytes',
  ] as const) {
    const value = input[key];
    if (value !== undefined) {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new ResearchCoreError(
          VALIDATION_BLOCKED,
          `${contextName}.${key} 必须是非负安全整数`,
          {
            details: { reason: 'schema_validation_failed', context: contextName, field: key },
          },
        );
      }
      out[key] = value;
    }
  }
  return out;
}

/** 计算预算剩余额度（各维下限截断到 0，供用户与 E12 诊断展示）。 */
export function computeRemainingBudget(
  limits: BudgetLimitSpec,
  usage: TaskBudgetUsageSummary,
): BudgetTotals {
  return {
    model_calls: Math.max(0, limits.max_model_calls - usage.total_committed.model_calls),
    input_tokens: Math.max(0, limits.max_input_tokens - usage.total_committed.input_tokens),
    output_tokens: Math.max(0, limits.max_output_tokens - usage.total_committed.output_tokens),
    source_count: Math.max(0, limits.max_source_count - usage.total_committed.source_count),
    source_bytes: Math.max(0, limits.max_source_bytes - usage.total_committed.source_bytes),
  };
}

/**
 * 核对任务预算与持久化墙钟截止时间（N02 §2.1、E12）：
 *   - 墙钟时间到达或超过 deadline_at → deadline_exceeded=true；
 *   - 任意维度 total_committed + requested > max_* → 列入 exceeded_dimensions。
 * 已结算 + reserved + held_unknown 全部计入 total_committed，结果不明的占用永不释放为零。
 */
export function checkTaskBudgetAvailability(
  limits: BudgetLimitSpec,
  usage: TaskBudgetUsageSummary,
  requested: BudgetTotals,
  nowIso: string,
): BudgetAvailabilityResult {
  const remaining = computeRemainingBudget(limits, usage);
  let deadlineExceeded = false;
  if (limits.deadline_at !== null) {
    const nowMs = Date.parse(nowIso);
    const deadlineMs = Date.parse(limits.deadline_at);
    if (Number.isFinite(nowMs) && Number.isFinite(deadlineMs) && nowMs >= deadlineMs) {
      deadlineExceeded = true;
    }
  }

  const exceeded: Array<keyof BudgetTotals> = [];
  if (usage.total_committed.model_calls + requested.model_calls > limits.max_model_calls) {
    exceeded.push('model_calls');
  }
  if (usage.total_committed.input_tokens + requested.input_tokens > limits.max_input_tokens) {
    exceeded.push('input_tokens');
  }
  if (usage.total_committed.output_tokens + requested.output_tokens > limits.max_output_tokens) {
    exceeded.push('output_tokens');
  }
  if (usage.total_committed.source_count + requested.source_count > limits.max_source_count) {
    exceeded.push('source_count');
  }
  if (usage.total_committed.source_bytes + requested.source_bytes > limits.max_source_bytes) {
    exceeded.push('source_bytes');
  }

  return {
    ok: !deadlineExceeded && exceeded.length === 0,
    deadline_exceeded: deadlineExceeded,
    exceeded_dimensions: exceeded,
    usage,
    limits,
    remaining,
    requested,
  };
}

/** N02 §6.2.4 规范请求指纹：stableHash({ project_id, operation_id, attempt, generation, intent_hash })。 */
export function computeRequestFingerprint(input: {
  project_id: string;
  operation_id: string;
  attempt: number;
  generation: number;
  intent_hash: string;
}): string {
  return stableHash({
    project_id: input.project_id,
    operation_id: input.operation_id,
    attempt: input.attempt,
    generation: input.generation,
    intent_hash: input.intent_hash,
  });
}

export function updateTaskStatusAndControlInTx(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
  opts: { status?: TaskStatus; incrementControlRevision?: boolean },
): TaskRow {
  const task = loadTaskRow(db, projectId, taskId);
  if (!task) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
      details: { reason: 'task_not_found', task_id: taskId },
    });
  }
  const nextStatus = opts.status ?? task.status;
  const nextControlRevision = opts.incrementControlRevision
    ? task.control_revision + 1
    : task.control_revision;
  db.prepare(
    `UPDATE task
        SET status = ?, control_revision = ?
      WHERE project_id = ? AND task_id = ?`,
  ).run(nextStatus, nextControlRevision, projectId, taskId);
  return {
    ...task,
    status: nextStatus,
    control_revision: nextControlRevision,
  };
}

export function insertTaskOperationRow(db: DatabaseSync, row: TaskOperationRow): void {
  db.prepare(
    `INSERT INTO task_operation (
       project_id, operation_id, task_id, step_id, stage, input_spec_revision,
       input_refs, intent_schema_version, intent_object_id, intent_hash, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.project_id,
    row.operation_id,
    row.task_id,
    row.step_id,
    row.stage,
    row.input_spec_revision,
    canonicalJsonStringify(row.input_refs),
    row.intent_schema_version,
    row.intent_object_id,
    row.intent_hash,
    row.created_at,
  );
}

interface RawTaskOperationRow {
  project_id: string;
  operation_id: string;
  task_id: string;
  step_id: string;
  stage: string;
  input_spec_revision: number | bigint;
  input_refs: string;
  intent_schema_version: string;
  intent_object_id: string;
  intent_hash: string;
  created_at: string;
}

function mapTaskOperationRow(row: RawTaskOperationRow): TaskOperationRow {
  return {
    project_id: row.project_id,
    operation_id: row.operation_id,
    task_id: row.task_id,
    step_id: row.step_id,
    stage: row.stage as TaskCheckpointStage,
    input_spec_revision: Number(row.input_spec_revision),
    input_refs: JSON.parse(row.input_refs) as Record<string, unknown>,
    intent_schema_version: row.intent_schema_version,
    intent_object_id: row.intent_object_id,
    intent_hash: row.intent_hash,
    created_at: row.created_at,
  };
}

export function loadTaskOperationRow(
  db: DatabaseSync,
  projectId: string,
  operationId: string,
): TaskOperationRow | undefined {
  const row = db
    .prepare(
      `SELECT project_id, operation_id, task_id, step_id, stage, input_spec_revision,
              input_refs, intent_schema_version, intent_object_id, intent_hash, created_at
         FROM task_operation
        WHERE project_id = ? AND operation_id = ?`,
    )
    .get(projectId, operationId) as RawTaskOperationRow | undefined;
  return row ? mapTaskOperationRow(row) : undefined;
}

export function listTaskOperationsByTask(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
  opts: { statuses?: readonly OperationStatus[] } = {},
): JoinedTaskOperationRecord[] {
  const params: Array<string | number> = [projectId, taskId];
  let statusClause = '';
  if (opts.statuses && opts.statuses.length > 0) {
    statusClause = `AND o.status IN (${opts.statuses.map(() => '?').join(', ')})`;
    params.push(...opts.statuses);
  }
  const rows = db
    .prepare(
      `SELECT t.project_id, t.operation_id, t.task_id, t.step_id, t.stage,
              t.input_spec_revision, t.input_refs, t.intent_schema_version,
              t.intent_object_id, t.intent_hash, t.created_at,
              o.operation_kind, o.idempotency_key, o.status, o.lease_generation,
              o.attempt, o.receipt, o.updated_at
         FROM task_operation t
         JOIN operation o
           ON o.project_id = t.project_id AND o.operation_id = t.operation_id
        WHERE t.project_id = ? AND t.task_id = ?
          ${statusClause}
        ORDER BY t.created_at ASC, t.operation_id ASC`,
    )
    .all(...params) as unknown as Array<
    RawTaskOperationRow & {
      operation_kind: string;
      idempotency_key: string;
      status: string;
      lease_generation: number | bigint;
      attempt: number | bigint;
      receipt: string | null;
      updated_at: string;
    }
  >;
  return rows.map((row) => ({
    ...mapTaskOperationRow(row),
    operation_kind: row.operation_kind,
    idempotency_key: row.idempotency_key,
    status: row.status as OperationStatus,
    lease_generation: Number(row.lease_generation),
    attempt: Number(row.attempt),
    ...(row.receipt !== null ? { receipt: JSON.parse(row.receipt) as Record<string, unknown> } : {}),
    updated_at: row.updated_at,
  }));
}

interface RawOperationAttemptRow {
  project_id: string;
  operation_id: string;
  attempt: number | bigint;
  generation: number | bigint;
  control_revision: number | bigint;
  policy_epoch: string;
  request_fingerprint: string;
  side_effect_class: string;
  dispatched_at: string | null;
  external_request_id: string | null;
  result_object_id: string | null;
  result_hash: string | null;
  budget_reserved: string;
  budget_settled: string | null;
  budget_state: string;
  status: string;
  note: string | null;
  created_at: string;
  updated_at: string;
}

function mapOperationAttemptRow(row: RawOperationAttemptRow): OperationAttemptRow {
  return {
    project_id: row.project_id,
    operation_id: row.operation_id,
    attempt: Number(row.attempt),
    generation: Number(row.generation),
    control_revision: Number(row.control_revision),
    policy_epoch: row.policy_epoch,
    request_fingerprint: row.request_fingerprint,
    side_effect_class: row.side_effect_class as OperationAttemptSideEffectClass,
    dispatched_at: row.dispatched_at,
    external_request_id: row.external_request_id,
    result_object_id: row.result_object_id,
    result_hash: row.result_hash,
    budget_reserved: JSON.parse(row.budget_reserved) as BudgetTotals,
    budget_settled:
      row.budget_settled === null ? null : (JSON.parse(row.budget_settled) as BudgetTotals),
    budget_state: row.budget_state as OperationAttemptBudgetState,
    status: row.status as OperationAttemptStatus,
    note: row.note,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function insertOperationAttemptRow(db: DatabaseSync, row: OperationAttemptRow): void {
  db.prepare(
    `INSERT INTO operation_attempt (
       project_id, operation_id, attempt, generation, control_revision, policy_epoch,
       request_fingerprint, side_effect_class, dispatched_at, external_request_id,
       result_object_id, result_hash, budget_reserved, budget_settled, budget_state,
       status, note, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.project_id,
    row.operation_id,
    row.attempt,
    row.generation,
    row.control_revision,
    row.policy_epoch,
    row.request_fingerprint,
    row.side_effect_class,
    row.dispatched_at,
    row.external_request_id,
    row.result_object_id,
    row.result_hash,
    canonicalJsonStringify(row.budget_reserved),
    row.budget_settled === null ? null : canonicalJsonStringify(row.budget_settled),
    row.budget_state,
    row.status,
    row.note,
    row.created_at,
    row.updated_at,
  );
}

export function loadOperationAttemptRow(
  db: DatabaseSync,
  projectId: string,
  operationId: string,
  attempt: number,
): OperationAttemptRow | undefined {
  const row = db
    .prepare(
      `SELECT project_id, operation_id, attempt, generation, control_revision, policy_epoch,
              request_fingerprint, side_effect_class, dispatched_at, external_request_id,
              result_object_id, result_hash, budget_reserved, budget_settled, budget_state,
              status, note, created_at, updated_at
         FROM operation_attempt
        WHERE project_id = ? AND operation_id = ? AND attempt = ?`,
    )
    .get(projectId, operationId, attempt) as RawOperationAttemptRow | undefined;
  return row ? mapOperationAttemptRow(row) : undefined;
}

export function loadLatestOperationAttemptRow(
  db: DatabaseSync,
  projectId: string,
  operationId: string,
): OperationAttemptRow | undefined {
  const row = db
    .prepare(
      `SELECT project_id, operation_id, attempt, generation, control_revision, policy_epoch,
              request_fingerprint, side_effect_class, dispatched_at, external_request_id,
              result_object_id, result_hash, budget_reserved, budget_settled, budget_state,
              status, note, created_at, updated_at
         FROM operation_attempt
        WHERE project_id = ? AND operation_id = ?
        ORDER BY attempt DESC
        LIMIT 1`,
    )
    .get(projectId, operationId) as RawOperationAttemptRow | undefined;
  return row ? mapOperationAttemptRow(row) : undefined;
}

export function listOperationAttemptsByOperation(
  db: DatabaseSync,
  projectId: string,
  operationId: string,
): OperationAttemptRow[] {
  const rows = db
    .prepare(
      `SELECT project_id, operation_id, attempt, generation, control_revision, policy_epoch,
              request_fingerprint, side_effect_class, dispatched_at, external_request_id,
              result_object_id, result_hash, budget_reserved, budget_settled, budget_state,
              status, note, created_at, updated_at
         FROM operation_attempt
        WHERE project_id = ? AND operation_id = ?
        ORDER BY attempt ASC`,
    )
    .all(projectId, operationId) as unknown as RawOperationAttemptRow[];
  return rows.map(mapOperationAttemptRow);
}

/**
 * 更新 operation_attempt 的可变列（严格绕开 trg_operation_attempt_immutable_identity 与
 * trg_operation_attempt_dispatched_once 保护列）。
 */
export function updateOperationAttemptRow(
  db: DatabaseSync,
  projectId: string,
  operationId: string,
  attempt: number,
  patch: {
    dispatched_at?: string;
    external_request_id?: string | null;
    result_object_id?: string | null;
    result_hash?: string | null;
    budget_settled?: BudgetTotals | null;
    budget_state?: OperationAttemptBudgetState;
    status?: OperationAttemptStatus;
    note?: string | null;
    updated_at: string;
  },
): void {
  const setClauses: string[] = [];
  const params: Array<string | number | null> = [];

  if (patch.dispatched_at !== undefined) {
    setClauses.push('dispatched_at = ?');
    params.push(patch.dispatched_at);
  }
  if (patch.external_request_id !== undefined) {
    setClauses.push('external_request_id = ?');
    params.push(patch.external_request_id);
  }
  if (patch.result_object_id !== undefined) {
    setClauses.push('result_object_id = ?');
    params.push(patch.result_object_id);
  }
  if (patch.result_hash !== undefined) {
    setClauses.push('result_hash = ?');
    params.push(patch.result_hash);
  }
  if (patch.budget_settled !== undefined) {
    setClauses.push('budget_settled = ?');
    params.push(
      patch.budget_settled === null ? null : canonicalJsonStringify(patch.budget_settled),
    );
  }
  if (patch.budget_state !== undefined) {
    setClauses.push('budget_state = ?');
    params.push(patch.budget_state);
  }
  if (patch.status !== undefined) {
    setClauses.push('status = ?');
    params.push(patch.status);
  }
  if (patch.note !== undefined) {
    setClauses.push('note = ?');
    params.push(patch.note);
  }
  setClauses.push('updated_at = ?');
  params.push(patch.updated_at);

  params.push(projectId, operationId, attempt);
  db.prepare(
    `UPDATE operation_attempt
        SET ${setClauses.join(', ')}
      WHERE project_id = ? AND operation_id = ? AND attempt = ?`,
  ).run(...params);
}

// ---------------------------------------------------------------------------
// N05：report_revision / report_payload / citation_manifest_entry / 来源版本元数据
// ---------------------------------------------------------------------------

export interface ReportPayloadRow {
  project_id: string;
  report_revision_id: string;
  tree_object_id: string;
  citation_object_id: string;
  artifact_object_id: string | null;
  renderer_build: string | null;
  created_at: string;
  artifact_attached_at: string | null;
}

export interface SourceVersionMetadataRow {
  source_version_id: string;
  source_id: string;
  object_id: string;
  object_state: 'temporary' | 'visible' | 'deleted';
  canonical_uri: string;
  version_label: string;
}

export function loadSourceVersionMetadataMap(
  db: DatabaseSync,
  projectId: string,
  sourceVersionIds: readonly string[],
): Map<string, SourceVersionMetadataRow> {
  const map = new Map<string, SourceVersionMetadataRow>();
  if (sourceVersionIds.length === 0) {
    return map;
  }
  const ph = sourceVersionIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT sv.source_version_id, sv.source_id, sv.object_id, co.object_state,
              s.canonical_uri, sv.version_label
         FROM source_version sv
         JOIN source s
           ON s.project_id = sv.project_id AND s.source_id = sv.source_id
         JOIN content_object co
           ON co.project_id = sv.project_id AND co.object_id = sv.object_id
        WHERE sv.project_id = ? AND sv.source_version_id IN (${ph})`,
    )
    .all(projectId, ...sourceVersionIds) as unknown as Array<{
    source_version_id: string;
    source_id: string;
    object_id: string;
    object_state: string;
    canonical_uri: string;
    version_label: string;
  }>;
  for (const row of rows) {
    map.set(row.source_version_id, {
      source_version_id: row.source_version_id,
      source_id: row.source_id,
      object_id: row.object_id,
      object_state: row.object_state as 'temporary' | 'visible' | 'deleted',
      canonical_uri: row.canonical_uri,
      version_label: row.version_label,
    });
  }
  return map;
}

export function insertReportRevisionRow(db: DatabaseSync, revision: ReportRevision): void {
  db.prepare(
    `INSERT INTO report_revision (
       project_id, report_revision_id, snapshot_id, tree_hash, citation_manifest_hash,
       artifact_hash, validation_policy_id, validation_run_id, delivery_status, review_level
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    revision.project_id,
    revision.report_revision_id,
    revision.snapshot_id,
    revision.tree_hash,
    revision.citation_manifest_hash,
    revision.artifact_hash ?? null,
    revision.validation_policy_id,
    revision.validation_run_id ?? null,
    revision.delivery_status,
    revision.review_level,
  );
}

interface RawReportRevisionRow {
  project_id: string;
  report_revision_id: string;
  snapshot_id: string;
  tree_hash: string;
  citation_manifest_hash: string;
  artifact_hash: string | null;
  validation_policy_id: string;
  validation_run_id: string | null;
  delivery_status: string;
  review_level: string;
}

function mapReportRevisionRow(row: RawReportRevisionRow): ReportRevision {
  return {
    report_revision_id: row.report_revision_id,
    project_id: row.project_id,
    snapshot_id: row.snapshot_id,
    tree_hash: row.tree_hash,
    citation_manifest_hash: row.citation_manifest_hash,
    ...(row.artifact_hash !== null ? { artifact_hash: row.artifact_hash } : {}),
    validation_policy_id: row.validation_policy_id,
    ...(row.validation_run_id !== null ? { validation_run_id: row.validation_run_id } : {}),
    delivery_status: row.delivery_status as DeliveryStatus,
    review_level: row.review_level as ReviewLevel,
  };
}

export function loadReportRevisionRow(
  db: DatabaseSync,
  projectId: string,
  reportRevisionId: string,
): ReportRevision | undefined {
  const row = db
    .prepare(
      `SELECT project_id, report_revision_id, snapshot_id, tree_hash, citation_manifest_hash,
              artifact_hash, validation_policy_id, validation_run_id, delivery_status, review_level
         FROM report_revision
        WHERE project_id = ? AND report_revision_id = ?`,
    )
    .get(projectId, reportRevisionId) as RawReportRevisionRow | undefined;
  return row ? mapReportRevisionRow(row) : undefined;
}

export function listReportRevisionsBySnapshot(
  db: DatabaseSync,
  projectId: string,
  snapshotId: string,
): ReportRevision[] {
  const rows = db
    .prepare(
      `SELECT project_id, report_revision_id, snapshot_id, tree_hash, citation_manifest_hash,
              artifact_hash, validation_policy_id, validation_run_id, delivery_status, review_level
         FROM report_revision
        WHERE project_id = ? AND snapshot_id = ?
        ORDER BY report_revision_id ASC`,
    )
    .all(projectId, snapshotId) as unknown as RawReportRevisionRow[];
  return rows.map(mapReportRevisionRow);
}

export function insertReportPayloadRow(db: DatabaseSync, row: ReportPayloadRow): void {
  db.prepare(
    `INSERT INTO report_payload (
       project_id, report_revision_id, tree_object_id, citation_object_id,
       artifact_object_id, renderer_build, created_at, artifact_attached_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.project_id,
    row.report_revision_id,
    row.tree_object_id,
    row.citation_object_id,
    row.artifact_object_id,
    row.renderer_build,
    row.created_at,
    row.artifact_attached_at,
  );
}

export function loadReportPayloadRow(
  db: DatabaseSync,
  projectId: string,
  reportRevisionId: string,
): ReportPayloadRow | undefined {
  return db
    .prepare(
      `SELECT project_id, report_revision_id, tree_object_id, citation_object_id,
              artifact_object_id, renderer_build, created_at, artifact_attached_at
         FROM report_payload
        WHERE project_id = ? AND report_revision_id = ?`,
    )
    .get(projectId, reportRevisionId) as ReportPayloadRow | undefined;
}

/**
 * 写一次挂接渲染产物到未挂接产物的 report_payload 与 report_revision.artifact_hash（N02 §6.2.6）。
 * 若 report_payload.artifact_object_id 已非空，数据库触发器 trg_report_payload_artifact_write_once 亦会硬拒绝。
 */
export function attachReportArtifactInTx(
  db: DatabaseSync,
  projectId: string,
  reportRevisionId: string,
  input: {
    artifact_object_id: string;
    artifact_hash: string;
    renderer_build: string;
    artifact_attached_at: string;
  },
): void {
  db.prepare(
    `UPDATE report_payload
        SET artifact_object_id = ?, renderer_build = ?, artifact_attached_at = ?
      WHERE project_id = ? AND report_revision_id = ?`,
  ).run(
    input.artifact_object_id,
    input.renderer_build,
    input.artifact_attached_at,
    projectId,
    reportRevisionId,
  );
  db.prepare(
    `UPDATE report_revision
        SET artifact_hash = ?
      WHERE project_id = ? AND report_revision_id = ?`,
  ).run(input.artifact_hash, projectId, reportRevisionId);
}

export function insertCitationManifestEntriesInTx(
  db: DatabaseSync,
  projectId: string,
  reportRevisionId: string,
  entries: readonly CitationEntry[],
): void {
  const stmt = db.prepare(
    `INSERT INTO citation_manifest_entry (
       project_id, report_revision_id, number, claim_revision_id,
       evidence_link_revision_ids, anchor_ids, source_version_ids
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const entry of entries) {
    stmt.run(
      projectId,
      reportRevisionId,
      entry.number,
      entry.claim_revision_id,
      canonicalJsonStringify(entry.evidence_link_revision_ids),
      canonicalJsonStringify(entry.anchor_ids),
      canonicalJsonStringify(entry.source_version_ids),
    );
  }
}

export function loadCitationManifestEntries(
  db: DatabaseSync,
  projectId: string,
  reportRevisionId: string,
): CitationEntry[] {
  const rows = db
    .prepare(
      `SELECT number, claim_revision_id, evidence_link_revision_ids, anchor_ids, source_version_ids
         FROM citation_manifest_entry
        WHERE project_id = ? AND report_revision_id = ?
        ORDER BY number ASC`,
    )
    .all(projectId, reportRevisionId) as unknown as Array<{
    number: number | bigint;
    claim_revision_id: string;
    evidence_link_revision_ids: string;
    anchor_ids: string;
    source_version_ids: string;
  }>;
  return rows.map((row) => ({
    number: Number(row.number),
    claim_revision_id: row.claim_revision_id,
    evidence_link_revision_ids: JSON.parse(row.evidence_link_revision_ids) as string[],
    anchor_ids: JSON.parse(row.anchor_ids) as string[],
    source_version_ids: JSON.parse(row.source_version_ids) as string[],
  }));
}

// ---------------------------------------------------------------------------
// N06：validation_run / validation_finding / delivery_receipt / V1 块与复核批查
// ---------------------------------------------------------------------------

/** 按 N02 §8.3.3 确定性推导验证记录对应的 review_level（模型复核永不可标 human_reviewed_scoped）。 */
export function deriveValidationReviewLevel(
  policy: 'exploratory' | 'standard' | 'reviewed',
  layerResults: ValidationLayerResults,
  findings: readonly ValidationFinding[],
): ReviewLevel {
  if (
    policy === 'reviewed' &&
    layerResults.V0 === 'passed' &&
    layerResults.V1 === 'passed' &&
    layerResults.V2 !== 'not_run' &&
    !findings.some(
      (f) => f.code === 'HUMAN_REVIEW_REQUIRED' || f.code === 'REVIEW_INPUT_HASH_MISMATCH',
    )
  ) {
    return 'human_reviewed_scoped';
  }
  return 'model_assisted';
}

export function loadDocumentBlocksByIds(
  db: DatabaseSync,
  projectId: string,
  blockIds: readonly string[],
): Map<string, DocumentBlockChainRow> {
  const map = new Map<string, DocumentBlockChainRow>();
  if (blockIds.length === 0) {
    return map;
  }
  const uniqueIds = [...new Set(blockIds)];
  const ph = uniqueIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT b.project_id, b.block_id, b.parse_revision_id, pr.source_version_id,
              sv.source_id, s.upstream_source_id, sv.object_id, co.object_state,
              sv.version_label, b.ordinal, b.block_type, b.text, b.text_sha256,
              b.locator, b.source_map
         FROM document_block b
         JOIN parse_revision pr
           ON pr.project_id = b.project_id AND pr.parse_revision_id = b.parse_revision_id
         JOIN source_version sv
           ON sv.project_id = pr.project_id AND sv.source_version_id = pr.source_version_id
         JOIN source s
           ON s.project_id = sv.project_id AND s.source_id = sv.source_id
         JOIN content_object co
           ON co.project_id = sv.project_id AND co.object_id = sv.object_id
        WHERE b.project_id = ? AND b.block_id IN (${ph})`,
    )
    .all(projectId, ...uniqueIds) as unknown as Array<{
    project_id: string;
    block_id: string;
    parse_revision_id: string;
    source_version_id: string;
    source_id: string;
    upstream_source_id: string | null;
    object_id: string;
    object_state: string;
    version_label: string;
    ordinal: number | bigint;
    block_type: string;
    text: string;
    text_sha256: string;
    locator: string;
    source_map: string | null;
  }>;
  for (const row of rows) {
    map.set(row.block_id, {
      project_id: row.project_id,
      block_id: row.block_id,
      parse_revision_id: row.parse_revision_id,
      source_version_id: row.source_version_id,
      source_id: row.source_id,
      upstream_source_id: row.upstream_source_id,
      object_id: row.object_id,
      object_state: row.object_state as 'temporary' | 'visible' | 'deleted',
      version_label: row.version_label,
      ordinal: Number(row.ordinal),
      block_type: row.block_type,
      text: row.text,
      text_sha256: row.text_sha256,
      locator: JSON.parse(row.locator) as AnchorLocator,
      source_map: row.source_map === null ? null : (JSON.parse(row.source_map) as unknown),
    });
  }
  return map;
}

export function loadReviewRecordsByIds(
  db: DatabaseSync,
  projectId: string,
  reviewIds: readonly string[],
): Map<string, ReviewRecord> {
  const map = new Map<string, ReviewRecord>();
  if (reviewIds.length === 0) {
    return map;
  }
  const uniqueIds = [...new Set(reviewIds)];
  const ph = uniqueIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT project_id, review_id, subject_type, subject_revision_id,
              judgement, method, reviewer_build, input_hash, rationale, reviewed_at
         FROM review_record
        WHERE project_id = ? AND review_id IN (${ph})`,
    )
    .all(projectId, ...uniqueIds) as unknown as ReviewRecord[];
  for (const row of rows) {
    map.set(row.review_id, row);
  }
  return map;
}

export function insertValidationRunAndFindingsInTx(db: DatabaseSync, run: ValidationRun): void {
  db.prepare(
    `INSERT INTO validation_run (
       project_id, validation_run_id, report_revision_id, policy,
       layer_results, input_hashes, critical_question_coverage,
       unresolved_finding_ids, delivery_eligibility, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    run.project_id,
    run.validation_run_id,
    run.report_revision_id,
    run.policy,
    canonicalJsonStringify(run.layer_results),
    canonicalJsonStringify(run.input_hashes),
    canonicalJsonStringify(run.critical_question_coverage),
    canonicalJsonStringify(run.unresolved_finding_ids),
    run.delivery_eligibility,
    run.created_at,
  );

  const stmt = db.prepare(
    `INSERT INTO validation_finding (
       project_id, finding_id, validation_run_id, code, layer, severity,
       target_type, target_revision_id, message, repair_action,
       evidence_refs, method, reviewer_build
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const finding of run.findings) {
    const findingId = finding.finding_id ?? `fnd_${randomUUID()}`;
    stmt.run(
      run.project_id,
      findingId,
      run.validation_run_id,
      finding.code,
      finding.layer,
      finding.severity,
      finding.target_type,
      finding.target_revision_id,
      finding.message,
      finding.repair_action,
      canonicalJsonStringify(finding.evidence_refs),
      finding.method ?? null,
      finding.reviewer_build ?? null,
    );
  }
}

interface RawValidationRunRow {
  project_id: string;
  validation_run_id: string;
  report_revision_id: string;
  validation_policy_id: string;
  policy: 'exploratory' | 'standard' | 'reviewed';
  layer_results: string;
  input_hashes: string;
  critical_question_coverage: string | null;
  unresolved_finding_ids: string | null;
  delivery_eligibility: 'complete' | 'partial_only' | 'blocked';
  created_at: string;
}

interface RawValidationFindingRow {
  finding_id: string;
  code: string;
  layer: string;
  severity: string;
  target_type: string;
  target_revision_id: string;
  message: string;
  repair_action: string;
  evidence_refs: string;
  method: string | null;
  reviewer_build: string | null;
}

function loadFindingsForValidationRun(
  db: DatabaseSync,
  projectId: string,
  validationRunId: string,
): ValidationFinding[] {
  const rows = db
    .prepare(
      `SELECT finding_id, code, layer, severity, target_type, target_revision_id,
              message, repair_action, evidence_refs, method, reviewer_build
         FROM validation_finding
        WHERE project_id = ? AND validation_run_id = ?
        ORDER BY rowid ASC`,
    )
    .all(projectId, validationRunId) as unknown as RawValidationFindingRow[];
  return rows.map((row) => ({
    finding_id: row.finding_id,
    code: row.code,
    layer: row.layer as ValidationLayer,
    severity: row.severity as ValidationSeverity,
    target_type: row.target_type,
    target_revision_id: row.target_revision_id,
    message: row.message,
    repair_action: row.repair_action as RepairAction,
    evidence_refs: JSON.parse(row.evidence_refs) as string[],
    ...(row.method !== null ? { method: row.method as ReviewMethod } : {}),
    ...(row.reviewer_build !== null ? { reviewer_build: row.reviewer_build } : {}),
  }));
}

function mapValidationRunRow(
  db: DatabaseSync,
  row: RawValidationRunRow,
): ValidationRun {
  const layerResults = JSON.parse(row.layer_results) as ValidationLayerResults;
  const inputHashes = JSON.parse(row.input_hashes) as ValidationInputHashes;
  const coverage =
    row.critical_question_coverage !== null
      ? (JSON.parse(row.critical_question_coverage) as QuestionCoverageRecord[])
      : [];
  const unresolvedIds =
    row.unresolved_finding_ids !== null
      ? (JSON.parse(row.unresolved_finding_ids) as string[])
      : [];
  const findings = loadFindingsForValidationRun(db, row.project_id, row.validation_run_id);
  return {
    schema_version: '1.0',
    validation_run_id: row.validation_run_id,
    project_id: row.project_id,
    report_revision_id: row.report_revision_id,
    validation_policy_id: row.validation_policy_id,
    policy: row.policy,
    review_level: deriveValidationReviewLevel(row.policy, layerResults, findings),
    layer_results: layerResults,
    findings,
    critical_question_coverage: coverage,
    unresolved_finding_ids: unresolvedIds,
    delivery_eligibility: row.delivery_eligibility,
    input_hashes: inputHashes,
    created_at: row.created_at,
  };
}

export function loadValidationRunRow(
  db: DatabaseSync,
  projectId: string,
  validationRunId: string,
): ValidationRun | undefined {
  const row = db
    .prepare(
      `SELECT vr.project_id, vr.validation_run_id, vr.report_revision_id,
              rr.validation_policy_id, vr.policy, vr.layer_results, vr.input_hashes,
              vr.critical_question_coverage, vr.unresolved_finding_ids,
              vr.delivery_eligibility, vr.created_at
         FROM validation_run vr
         JOIN report_revision rr
           ON rr.project_id = vr.project_id AND rr.report_revision_id = vr.report_revision_id
        WHERE vr.project_id = ? AND vr.validation_run_id = ?`,
    )
    .get(projectId, validationRunId) as RawValidationRunRow | undefined;
  return row ? mapValidationRunRow(db, row) : undefined;
}

export function listValidationRunsByReportRevision(
  db: DatabaseSync,
  projectId: string,
  reportRevisionId: string,
): ValidationRun[] {
  const rows = db
    .prepare(
      `SELECT vr.project_id, vr.validation_run_id, vr.report_revision_id,
              rr.validation_policy_id, vr.policy, vr.layer_results, vr.input_hashes,
              vr.critical_question_coverage, vr.unresolved_finding_ids,
              vr.delivery_eligibility, vr.created_at
         FROM validation_run vr
         JOIN report_revision rr
           ON rr.project_id = vr.project_id AND rr.report_revision_id = vr.report_revision_id
        WHERE vr.project_id = ? AND vr.report_revision_id = ?
        ORDER BY vr.created_at ASC, vr.validation_run_id ASC`,
    )
    .all(projectId, reportRevisionId) as unknown as RawValidationRunRow[];
  return rows.map((row) => mapValidationRunRow(db, row));
}

export function updateReportRevisionValidationStateInTx(
  db: DatabaseSync,
  projectId: string,
  reportRevisionId: string,
  input: {
    validation_run_id: string;
    review_level: ReviewLevel;
    delivery_status?: DeliveryStatus;
  },
): void {
  if (input.delivery_status !== undefined) {
    db.prepare(
      `UPDATE report_revision
          SET validation_run_id = ?, review_level = ?, delivery_status = ?
        WHERE project_id = ? AND report_revision_id = ?`,
    ).run(
      input.validation_run_id,
      input.review_level,
      input.delivery_status,
      projectId,
      reportRevisionId,
    );
    return;
  }
  db.prepare(
    `UPDATE report_revision
        SET validation_run_id = ?, review_level = ?
      WHERE project_id = ? AND report_revision_id = ?`,
  ).run(input.validation_run_id, input.review_level, projectId, reportRevisionId);
}

export interface DeliveryReceiptRow {
  project_id: string;
  delivery_id: string;
  task_id: string;
  spec_revision: number;
  operation_id: string;
  report_revision_id: string;
  validation_run_id: string;
  delivery_status: 'delivered_complete' | 'delivered_partial';
  review_level: ReviewLevel;
  artifact_object_id: string;
  artifact_hash: string;
  policy_epoch: string;
  control_revision: number;
  created_at: string;
}

interface RawDeliveryReceiptRow {
  project_id: string;
  delivery_id: string;
  task_id: string;
  spec_revision: number | bigint;
  operation_id: string;
  report_revision_id: string;
  validation_run_id: string;
  delivery_status: string;
  review_level: string;
  artifact_object_id: string;
  artifact_hash: string;
  policy_epoch: string;
  control_revision: number | bigint;
  created_at: string;
}

function mapDeliveryReceiptRow(row: RawDeliveryReceiptRow): DeliveryReceiptRow {
  return {
    project_id: row.project_id,
    delivery_id: row.delivery_id,
    task_id: row.task_id,
    spec_revision: Number(row.spec_revision),
    operation_id: row.operation_id,
    report_revision_id: row.report_revision_id,
    validation_run_id: row.validation_run_id,
    delivery_status: row.delivery_status as 'delivered_complete' | 'delivered_partial',
    review_level: row.review_level as ReviewLevel,
    artifact_object_id: row.artifact_object_id,
    artifact_hash: row.artifact_hash,
    policy_epoch: row.policy_epoch,
    control_revision: Number(row.control_revision),
    created_at: row.created_at,
  };
}

export function insertDeliveryReceiptRow(db: DatabaseSync, row: DeliveryReceiptRow): void {
  db.prepare(
    `INSERT INTO delivery_receipt (
       project_id, delivery_id, task_id, spec_revision, operation_id,
       report_revision_id, validation_run_id, delivery_status, review_level,
       artifact_object_id, artifact_hash, policy_epoch, control_revision, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.project_id,
    row.delivery_id,
    row.task_id,
    row.spec_revision,
    row.operation_id,
    row.report_revision_id,
    row.validation_run_id,
    row.delivery_status,
    row.review_level,
    row.artifact_object_id,
    row.artifact_hash,
    row.policy_epoch,
    row.control_revision,
    row.created_at,
  );
}

export function loadDeliveryReceiptRow(
  db: DatabaseSync,
  projectId: string,
  deliveryId: string,
): DeliveryReceiptRow | undefined {
  const row = db
    .prepare(
      `SELECT project_id, delivery_id, task_id, spec_revision, operation_id,
              report_revision_id, validation_run_id, delivery_status, review_level,
              artifact_object_id, artifact_hash, policy_epoch, control_revision, created_at
         FROM delivery_receipt
        WHERE project_id = ? AND delivery_id = ?`,
    )
    .get(projectId, deliveryId) as RawDeliveryReceiptRow | undefined;
  return row ? mapDeliveryReceiptRow(row) : undefined;
}

export function loadDeliveryReceiptByOperationId(
  db: DatabaseSync,
  projectId: string,
  operationId: string,
): DeliveryReceiptRow | undefined {
  const row = db
    .prepare(
      `SELECT project_id, delivery_id, task_id, spec_revision, operation_id,
              report_revision_id, validation_run_id, delivery_status, review_level,
              artifact_object_id, artifact_hash, policy_epoch, control_revision, created_at
         FROM delivery_receipt
        WHERE project_id = ? AND operation_id = ?`,
    )
    .get(projectId, operationId) as RawDeliveryReceiptRow | undefined;
  return row ? mapDeliveryReceiptRow(row) : undefined;
}

export function listDeliveryReceiptsByTask(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
): DeliveryReceiptRow[] {
  const rows = db
    .prepare(
      `SELECT project_id, delivery_id, task_id, spec_revision, operation_id,
              report_revision_id, validation_run_id, delivery_status, review_level,
              artifact_object_id, artifact_hash, policy_epoch, control_revision, created_at
         FROM delivery_receipt
        WHERE project_id = ? AND task_id = ?
        ORDER BY created_at DESC, delivery_id DESC`,
    )
    .all(projectId, taskId) as unknown as RawDeliveryReceiptRow[];
  return rows.map(mapDeliveryReceiptRow);
}

// ---------------------------------------------------------------------------
// N07：retrieval_record 审计台账与权限前过滤文档块查询
// ---------------------------------------------------------------------------

/** 检索审计记录中的单条候选摘要（N02 §6.2.8：仅存 ID 与评分，不存无权候选、不存正文）。 */
export interface RetrievalCandidateAuditEntry {
  block_id: string;
  source_version_id: string;
  parse_revision_id: string;
  score: number;
}

export interface RetrievalRecordRow {
  project_id: string;
  retrieval_id: string;
  task_id: string;
  question_id: string;
  spec_revision: number;
  query: string;
  retrieval_config_version: string;
  allowed_source_version_ids: string[];
  candidate_results: RetrievalCandidateAuditEntry[];
  policy_epoch: string;
  created_at: string;
}

interface RawRetrievalRecordRow {
  project_id: string;
  retrieval_id: string;
  task_id: string;
  question_id: string;
  spec_revision: number | bigint;
  query: string;
  retrieval_config_version: string;
  allowed_source_version_ids: string;
  candidate_results: string;
  policy_epoch: string;
  created_at: string;
}

function mapRetrievalRecordRow(row: RawRetrievalRecordRow): RetrievalRecordRow {
  return {
    project_id: row.project_id,
    retrieval_id: row.retrieval_id,
    task_id: row.task_id,
    question_id: row.question_id,
    spec_revision: Number(row.spec_revision),
    query: row.query,
    retrieval_config_version: row.retrieval_config_version,
    allowed_source_version_ids: JSON.parse(row.allowed_source_version_ids) as string[],
    candidate_results: JSON.parse(row.candidate_results) as RetrievalCandidateAuditEntry[],
    policy_epoch: row.policy_epoch,
    created_at: row.created_at,
  };
}

export function insertRetrievalRecordRow(db: DatabaseSync, row: RetrievalRecordRow): void {
  db.prepare(
    `INSERT INTO retrieval_record (
       project_id, retrieval_id, task_id, question_id, spec_revision, query,
       retrieval_config_version, allowed_source_version_ids, candidate_results,
       policy_epoch, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.project_id,
    row.retrieval_id,
    row.task_id,
    row.question_id,
    row.spec_revision,
    row.query,
    row.retrieval_config_version,
    canonicalJsonStringify(sortIds(row.allowed_source_version_ids)),
    canonicalJsonStringify(row.candidate_results),
    row.policy_epoch,
    row.created_at,
  );
}

export function loadRetrievalRecordRow(
  db: DatabaseSync,
  projectId: string,
  retrievalId: string,
): RetrievalRecordRow | undefined {
  const row = db
    .prepare(
      `SELECT project_id, retrieval_id, task_id, question_id, spec_revision, query,
              retrieval_config_version, allowed_source_version_ids, candidate_results,
              policy_epoch, created_at
         FROM retrieval_record
        WHERE project_id = ? AND retrieval_id = ?`,
    )
    .get(projectId, retrievalId) as RawRetrievalRecordRow | undefined;
  return row ? mapRetrievalRecordRow(row) : undefined;
}

export function listRetrievalRecordsByTask(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
): RetrievalRecordRow[] {
  const rows = db
    .prepare(
      `SELECT project_id, retrieval_id, task_id, question_id, spec_revision, query,
              retrieval_config_version, allowed_source_version_ids, candidate_results,
              policy_epoch, created_at
         FROM retrieval_record
        WHERE project_id = ? AND task_id = ?
        ORDER BY created_at DESC, retrieval_id DESC`,
    )
    .all(projectId, taskId) as unknown as RawRetrievalRecordRow[];
  return rows.map(mapRetrievalRecordRow);
}

/** 批量解析 parse_revision_id → source_version_id（按 project_id 隔离）。 */
export function loadParseRevisionOwnersMap(
  db: DatabaseSync,
  projectId: string,
  parseRevisionIds: readonly string[],
): Map<string, string> {
  const map = new Map<string, string>();
  if (parseRevisionIds.length === 0) {
    return map;
  }
  const uniqueIds = [...new Set(parseRevisionIds)];
  const ph = uniqueIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT parse_revision_id, source_version_id
         FROM parse_revision
        WHERE project_id = ? AND parse_revision_id IN (${ph})`,
    )
    .all(projectId, ...uniqueIds) as unknown as Array<{
    parse_revision_id: string;
    source_version_id: string;
  }>;
  for (const row of rows) {
    map.set(row.parse_revision_id, row.source_version_id);
  }
  return map;
}

/**
 * 权限前过滤文档块查询（v0.2 §5.2 / N07）：
 * 仅从当前项目内、已获授权且 content_object.object_state='visible' 的 source_version_ids 加载块；
 * 若未指定 parse_revision_ids，则每个 source_version 仅选取最新登记的 parse_revision（避免同版本重复块）。
 * 绝不读取或暴露任何无权、跨项目或已删除资料的块。
 */
export function loadAuthorizedBlocksForRetrieval(
  db: DatabaseSync,
  projectId: string,
  opts: {
    source_version_ids: readonly string[];
    parse_revision_ids?: readonly string[];
  },
): DocumentBlockChainRow[] {
  if (opts.source_version_ids.length === 0) {
    return [];
  }
  const uniqueSvIds = sortIds([...new Set(opts.source_version_ids)]);
  const svPh = uniqueSvIds.map(() => '?').join(', ');

  let targetParseIds: string[];
  if (opts.parse_revision_ids !== undefined && opts.parse_revision_ids.length > 0) {
    const uniquePrIds = sortIds([...new Set(opts.parse_revision_ids)]);
    const prPh = uniquePrIds.map(() => '?').join(', ');
    const matched = db
      .prepare(
        `SELECT pr.parse_revision_id
           FROM parse_revision pr
           JOIN source_version sv
             ON sv.project_id = pr.project_id AND sv.source_version_id = pr.source_version_id
           JOIN content_object co
             ON co.project_id = sv.project_id AND co.object_id = sv.object_id
          WHERE pr.project_id = ?
            AND pr.source_version_id IN (${svPh})
            AND pr.parse_revision_id IN (${prPh})
            AND co.object_state = 'visible'`,
      )
      .all(projectId, ...uniqueSvIds, ...uniquePrIds) as unknown as Array<{
      parse_revision_id: string;
    }>;
    targetParseIds = sortIds(matched.map((r) => r.parse_revision_id));
  } else {
    // 每个已授权 visible source_version 选取最新 parse_revision（按 rowid 降序、ID 降序确定性兜底）。
    const allPrRows = db
      .prepare(
        `SELECT pr.rowid AS rid, pr.parse_revision_id, pr.source_version_id
           FROM parse_revision pr
           JOIN source_version sv
             ON sv.project_id = pr.project_id AND sv.source_version_id = pr.source_version_id
           JOIN content_object co
             ON co.project_id = sv.project_id AND co.object_id = sv.object_id
          WHERE pr.project_id = ?
            AND pr.source_version_id IN (${svPh})
            AND co.object_state = 'visible'
          ORDER BY pr.source_version_id ASC, pr.rowid DESC, pr.parse_revision_id DESC`,
      )
      .all(projectId, ...uniqueSvIds) as unknown as Array<{
      rid: number | bigint;
      parse_revision_id: string;
      source_version_id: string;
    }>;
    const latestBySv = new Map<string, string>();
    for (const row of allPrRows) {
      if (!latestBySv.has(row.source_version_id)) {
        latestBySv.set(row.source_version_id, row.parse_revision_id);
      }
    }
    targetParseIds = sortIds([...latestBySv.values()]);
  }

  if (targetParseIds.length === 0) {
    return [];
  }
  const prPh = targetParseIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT b.project_id, b.block_id, b.parse_revision_id, pr.source_version_id,
              sv.source_id, s.upstream_source_id, sv.object_id, co.object_state,
              sv.version_label, b.ordinal, b.block_type, b.text, b.text_sha256,
              b.locator, b.source_map
         FROM document_block b
         JOIN parse_revision pr
           ON pr.project_id = b.project_id AND pr.parse_revision_id = b.parse_revision_id
         JOIN source_version sv
           ON sv.project_id = pr.project_id AND sv.source_version_id = pr.source_version_id
         JOIN source s
           ON s.project_id = sv.project_id AND s.source_id = sv.source_id
         JOIN content_object co
           ON co.project_id = sv.project_id AND co.object_id = sv.object_id
        WHERE b.project_id = ?
          AND b.parse_revision_id IN (${prPh})
          AND co.object_state = 'visible'
        ORDER BY pr.source_version_id ASC, b.parse_revision_id ASC, b.ordinal ASC, b.block_id ASC`,
    )
    .all(projectId, ...targetParseIds) as unknown as Array<{
    project_id: string;
    block_id: string;
    parse_revision_id: string;
    source_version_id: string;
    source_id: string;
    upstream_source_id: string | null;
    object_id: string;
    object_state: string;
    version_label: string;
    ordinal: number | bigint;
    block_type: string;
    text: string;
    text_sha256: string;
    locator: string;
    source_map: string | null;
  }>;

  return rows.map((row) => ({
    project_id: row.project_id,
    block_id: row.block_id,
    parse_revision_id: row.parse_revision_id,
    source_version_id: row.source_version_id,
    source_id: row.source_id,
    upstream_source_id: row.upstream_source_id,
    object_id: row.object_id,
    object_state: row.object_state as 'temporary' | 'visible' | 'deleted',
    version_label: row.version_label,
    ordinal: Number(row.ordinal),
    block_type: row.block_type,
    text: row.text,
    text_sha256: row.text_sha256,
    locator: JSON.parse(row.locator) as AnchorLocator,
    source_map: row.source_map === null ? null : (JSON.parse(row.source_map) as unknown),
  }));
}
