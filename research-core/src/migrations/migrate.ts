// N02 v1 → v2 数据库迁移、备份核验、旧库缺口扫描与回滚保护（docs/contracts/research-loop.md §6.4）。
//
// 关键约束：
//   1. 迁移前核验 PRAGMA foreign_keys = ON；文件型数据库迁移前必须先生成备份并运行
//      PRAGMA quick_check 与 schema_version 回读核验；
//   2. 只读扫描 5 类旧库缺口（missing_task_spec / missing_report_payload /
//      legacy_spec_revision_format / legacy_unlinked_operation / missing_policy_revision），
//      禁止从 hash 猜测内容或静默改写 research_snapshot.task_spec_revision；
//   3. 单个 BEGIN IMMEDIATE 短事务内幂等创建 v2 表、索引、触发器并推进 schema_version='2'；
//      重复执行无副作用；遇到未知或更高 schema_version 拒绝降级；
//   4. 含任意 v2 专属业务数据后，严禁通过改低 schema_version 回滚至 v1。

import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { assertIso8601Timestamp } from '../canonical.ts';
import { ResearchCoreError, VALIDATION_BLOCKED } from '../errors.ts';
import { SCHEMA_VERSION } from '../schema.ts';
import { assertForeignKeysOn, withTransaction } from '../storage.ts';
import { isCanonicalSpecRevisionText } from './revision-mapping.ts';
import {
  SCHEMA_V2_SQL,
  SCHEMA_VERSION_V2,
  V2_REQUIRED_INDEXES,
  V2_REQUIRED_TABLES,
  V2_REQUIRED_TRIGGERS,
} from './v2-schema.ts';

/** ISO-8601 UTC 时间戳。 */
function nowIso(): string {
  return new Date().toISOString();
}

/** 查询 sqlite_master 判断指定类型与名称的对象是否存在。 */
function sqliteObjectExists(
  db: DatabaseSync,
  type: 'table' | 'index' | 'trigger',
  name: string,
): boolean {
  const row = db
    .prepare(`SELECT 1 AS found FROM sqlite_master WHERE type = ? AND name = ?`)
    .get(type, name) as { found?: number } | undefined;
  return row?.found === 1;
}

/** 判断连接的主库是否为磁盘文件库（内存库或临时库返回 false）。 */
function isFileBackedDatabase(db: DatabaseSync): boolean {
  const rows = db.prepare('PRAGMA database_list').all() as unknown as Array<{
    name?: string;
    file?: string;
  }>;
  const mainDb = rows.find((row) => row.name === 'main');
  return typeof mainDb?.file === 'string' && mainDb.file.length > 0;
}

/**
 * 读取当前数据库的 schema_version（来自 schema_meta）。
 * schema_meta 不存在或缺少 schema_version 键时返回 null。
 */
export function readSchemaVersion(db: DatabaseSync): string | null {
  if (!sqliteObjectExists(db, 'table', 'schema_meta')) {
    return null;
  }
  const row = db
    .prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`)
    .get() as { value?: string } | undefined;
  return typeof row?.value === 'string' ? row.value : null;
}

/**
 * 核验当前数据库已具备完整 v2 结构（外键开启、schema_version='2'，且全部 9 张表、
 * 6 个索引与 10 个触发器均存在）。任一缺失抛 Error（防止仅篡改版本号或半迁移库继续运行）。
 */
export function assertV2SchemaReady(db: DatabaseSync): true {
  assertForeignKeysOn(db);
  const version = readSchemaVersion(db);
  if (version !== SCHEMA_VERSION_V2) {
    throw new Error(
      `schema_version 期望为 '${SCHEMA_VERSION_V2}'，实际为 ${version === null ? 'null' : `'${version}'`}`,
    );
  }
  const missingTables = V2_REQUIRED_TABLES.filter((name) => !sqliteObjectExists(db, 'table', name));
  const missingIndexes = V2_REQUIRED_INDEXES.filter((name) => !sqliteObjectExists(db, 'index', name));
  const missingTriggers = V2_REQUIRED_TRIGGERS.filter((name) => !sqliteObjectExists(db, 'trigger', name));
  if (missingTables.length > 0 || missingIndexes.length > 0 || missingTriggers.length > 0) {
    throw new Error(
      `v2 schema 对象不完整：` +
        `missing_tables=[${missingTables.join(',')}], ` +
        `missing_indexes=[${missingIndexes.join(',')}], ` +
        `missing_triggers=[${missingTriggers.join(',')}]`,
    );
  }
  return true;
}

/** 备份与可读性核验结果（N02 §6.4 第 1 项）。 */
export interface BackupVerificationResult {
  backup_path: string;
  schema_version: string | null;
  quick_check: 'ok';
  verified_at: string;
}

/**
 * 通过 SQLite VACUUM INTO 生成一致性备份并独立打开核验可读性：
 *   - 拒绝覆盖已有备份文件，拒绝 ':memory:' / URI 路径；
 *   - 打开备份执行 PRAGMA quick_check（必须为 'ok'）、开启并回读 PRAGMA foreign_keys、
 *     核对备份中的 schema_version 与源库一致。
 * 任一步失败抛 Error，调用方应中止后续迁移。
 */
export function backupAndVerifyDatabase(
  db: DatabaseSync,
  backupPath: string,
): BackupVerificationResult {
  if (typeof backupPath !== 'string' || backupPath.trim().length === 0 || backupPath.includes('\0')) {
    throw new Error('backupPath 必须是非空文件路径');
  }
  if (backupPath === ':memory:' || backupPath.startsWith('file:')) {
    throw new Error('backupPath 必须是普通本地文件路径，不接受内存库或 URI');
  }
  if (existsSync(backupPath)) {
    throw new Error(`备份目标已存在，拒绝覆盖既有备份：${backupPath}`);
  }
  assertForeignKeysOn(db);
  const sourceVersion = readSchemaVersion(db);
  const parentDir = dirname(backupPath);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true });
  }

  // VACUUM INTO 需要单引号字面量；单引号按 SQLite 规则翻倍转义。
  const escapedPath = backupPath.replaceAll("'", "''");
  db.exec(`VACUUM INTO '${escapedPath}'`);

  const backupDb = new DatabaseSync(backupPath);
  try {
    backupDb.exec('PRAGMA foreign_keys = ON;');
    assertForeignKeysOn(backupDb);
    const checkRows = backupDb.prepare('PRAGMA quick_check').all() as unknown as Array<{
      quick_check?: string;
    }>;
    if (checkRows.length !== 1 || checkRows[0]?.quick_check !== 'ok') {
      throw new Error(
        `备份 PRAGMA quick_check 失败：${checkRows.map((row) => String(row.quick_check)).join('; ')}`,
      );
    }
    const backupVersion = readSchemaVersion(backupDb);
    if (backupVersion !== sourceVersion) {
      throw new Error(
        `备份 schema_version 与源库不一致：backup=${String(backupVersion)}, source=${String(sourceVersion)}`,
      );
    }
    return {
      backup_path: backupPath,
      schema_version: backupVersion,
      quick_check: 'ok',
      verified_at: nowIso(),
    };
  } finally {
    backupDb.close();
  }
}

/** 五类旧库恢复材料缺口条目（N02 §6.4 第 2 项）。 */
export interface MissingTaskSpecRecord {
  project_id: string;
  task_id: string;
  status: string;
  spec_revision: number;
}

export interface MissingReportPayloadRecord {
  project_id: string;
  report_revision_id: string;
  snapshot_id: string;
}

export interface LegacySpecRevisionFormatRecord {
  project_id: string;
  snapshot_id: string;
  task_id: string;
  raw_task_spec_revision: string;
  state: string;
}

export interface LegacyUnlinkedOperationRecord {
  project_id: string;
  operation_id: string;
  operation_kind: string;
  status: 'accepted' | 'running';
}

export interface MissingPolicyRevisionRecord {
  project_id: string;
  validation_policy_id: string;
  referenced_by: Array<'research_snapshot' | 'report_revision'>;
}

/** 只读旧库缺口扫描报告（不改写任何数据，不从 hash 猜测正文）。 */
export interface LegacyMigrationScanReport {
  scanned_schema_version: string | null;
  missing_task_spec: MissingTaskSpecRecord[];
  missing_report_payload: MissingReportPayloadRecord[];
  legacy_spec_revision_format: LegacySpecRevisionFormatRecord[];
  legacy_unlinked_operation: LegacyUnlinkedOperationRecord[];
  missing_policy_revision: MissingPolicyRevisionRecord[];
  has_legacy_gaps: boolean;
}

/**
 * 只读扫描旧库缺口（迁移前、迁移后均可调用；绝不改写任何历史记录）。
 *   - missing_task_spec：task 缺少对应 task_spec_revision；
 *   - missing_report_payload：report_revision 缺少对应 report_payload；
 *   - legacy_spec_revision_format：research_snapshot.task_spec_revision 不符合 §6.3 规范十进制格式
 *     （原值保留，不破坏 sealed_manifest_hash）；
 *   - legacy_unlinked_operation：accepted/running 的 operation 缺少 task_operation 意图；
 *   - missing_policy_revision：快照或报告引用的 validation_policy_id 未登记在 validation_policy_revision。
 */
export function scanLegacyV1Database(db: DatabaseSync): LegacyMigrationScanReport {
  const scannedVersion = readSchemaVersion(db);
  const hasTaskSpecTable = sqliteObjectExists(db, 'table', 'task_spec_revision');
  const hasReportPayloadTable = sqliteObjectExists(db, 'table', 'report_payload');
  const hasTaskOperationTable = sqliteObjectExists(db, 'table', 'task_operation');
  const hasPolicyTable = sqliteObjectExists(db, 'table', 'validation_policy_revision');

  // 1. missing_task_spec
  const missingTaskSpec: MissingTaskSpecRecord[] = sqliteObjectExists(db, 'table', 'task')
    ? (
        (hasTaskSpecTable
          ? db
              .prepare(
                `SELECT t.project_id, t.task_id, t.status, t.spec_revision
                   FROM task t
                  WHERE NOT EXISTS (
                    SELECT 1 FROM task_spec_revision s
                     WHERE s.project_id = t.project_id
                       AND s.task_id = t.task_id
                       AND s.spec_revision = t.spec_revision
                  )
                  ORDER BY t.project_id ASC, t.task_id ASC`,
              )
              .all()
          : db
              .prepare(
                `SELECT project_id, task_id, status, spec_revision
                   FROM task
                  ORDER BY project_id ASC, task_id ASC`,
              )
              .all()) as unknown as Array<{
          project_id: string;
          task_id: string;
          status: string;
          spec_revision: number | bigint;
        }>
      ).map((row) => ({
        project_id: row.project_id,
        task_id: row.task_id,
        status: row.status,
        spec_revision: Number(row.spec_revision),
      }))
    : [];

  // 2. missing_report_payload
  const missingReportPayload: MissingReportPayloadRecord[] = sqliteObjectExists(
    db,
    'table',
    'report_revision',
  )
    ? ((hasReportPayloadTable
        ? db
            .prepare(
              `SELECT r.project_id, r.report_revision_id, r.snapshot_id
                 FROM report_revision r
                WHERE NOT EXISTS (
                  SELECT 1 FROM report_payload p
                   WHERE p.project_id = r.project_id
                     AND p.report_revision_id = r.report_revision_id
                )
                ORDER BY r.project_id ASC, r.report_revision_id ASC`,
            )
            .all()
        : db
            .prepare(
              `SELECT project_id, report_revision_id, snapshot_id
                 FROM report_revision
                ORDER BY project_id ASC, report_revision_id ASC`,
            )
            .all()) as unknown as MissingReportPayloadRecord[])
    : [];

  // 3. legacy_spec_revision_format（严格按 §6.3 正则与安全整数判定，不改写）
  const legacySpecRevisionFormat: LegacySpecRevisionFormatRecord[] = [];
  if (sqliteObjectExists(db, 'table', 'research_snapshot')) {
    const snapshots = db
      .prepare(
        `SELECT project_id, snapshot_id, task_id, task_spec_revision, state
           FROM research_snapshot
          ORDER BY project_id ASC, snapshot_id ASC`,
      )
      .all() as unknown as Array<{
      project_id: string;
      snapshot_id: string;
      task_id: string;
      task_spec_revision: string;
      state: string;
    }>;
    for (const snap of snapshots) {
      if (!isCanonicalSpecRevisionText(snap.task_spec_revision)) {
        legacySpecRevisionFormat.push({
          project_id: snap.project_id,
          snapshot_id: snap.snapshot_id,
          task_id: snap.task_id,
          raw_task_spec_revision: snap.task_spec_revision,
          state: snap.state,
        });
      }
    }
  }

  // 4. legacy_unlinked_operation（仅 accepted / running）
  const legacyUnlinkedOperation: LegacyUnlinkedOperationRecord[] = sqliteObjectExists(
    db,
    'table',
    'operation',
  )
    ? ((hasTaskOperationTable
        ? db
            .prepare(
              `SELECT o.project_id, o.operation_id, o.operation_kind, o.status
                 FROM operation o
                WHERE o.status IN ('accepted', 'running')
                  AND NOT EXISTS (
                    SELECT 1 FROM task_operation t
                     WHERE t.project_id = o.project_id
                       AND t.operation_id = o.operation_id
                  )
                ORDER BY o.project_id ASC, o.operation_id ASC`,
            )
            .all()
        : db
            .prepare(
              `SELECT project_id, operation_id, operation_kind, status
                 FROM operation
                WHERE status IN ('accepted', 'running')
                ORDER BY project_id ASC, operation_id ASC`,
            )
            .all()) as unknown as LegacyUnlinkedOperationRecord[])
    : [];

  // 5. missing_policy_revision（聚合 research_snapshot 与 report_revision 的引用）
  const policyRefs = new Map<
    string,
    {
      project_id: string;
      validation_policy_id: string;
      sources: Set<'research_snapshot' | 'report_revision'>;
    }
  >();
  const recordPolicyRef = (
    projectId: string,
    policyId: string,
    source: 'research_snapshot' | 'report_revision',
  ): void => {
    const key = `${projectId}\u0000${policyId}`;
    let entry = policyRefs.get(key);
    if (!entry) {
      entry = { project_id: projectId, validation_policy_id: policyId, sources: new Set() };
      policyRefs.set(key, entry);
    }
    entry.sources.add(source);
  };

  if (sqliteObjectExists(db, 'table', 'research_snapshot')) {
    const rows = (
      hasPolicyTable
        ? db
            .prepare(
              `SELECT DISTINCT s.project_id, s.validation_policy_id
                 FROM research_snapshot s
                WHERE NOT EXISTS (
                  SELECT 1 FROM validation_policy_revision p
                   WHERE p.project_id = s.project_id
                     AND p.validation_policy_id = s.validation_policy_id
                )`,
            )
            .all()
        : db.prepare(`SELECT DISTINCT project_id, validation_policy_id FROM research_snapshot`).all()
    ) as unknown as Array<{ project_id: string; validation_policy_id: string }>;
    for (const row of rows) {
      recordPolicyRef(row.project_id, row.validation_policy_id, 'research_snapshot');
    }
  }

  if (sqliteObjectExists(db, 'table', 'report_revision')) {
    const rows = (
      hasPolicyTable
        ? db
            .prepare(
              `SELECT DISTINCT r.project_id, r.validation_policy_id
                 FROM report_revision r
                WHERE NOT EXISTS (
                  SELECT 1 FROM validation_policy_revision p
                   WHERE p.project_id = r.project_id
                     AND p.validation_policy_id = r.validation_policy_id
                )`,
            )
            .all()
        : db.prepare(`SELECT DISTINCT project_id, validation_policy_id FROM report_revision`).all()
    ) as unknown as Array<{ project_id: string; validation_policy_id: string }>;
    for (const row of rows) {
      recordPolicyRef(row.project_id, row.validation_policy_id, 'report_revision');
    }
  }

  const missingPolicyRevision: MissingPolicyRevisionRecord[] = [...policyRefs.values()]
    .sort((a, b) =>
      a.project_id === b.project_id
        ? a.validation_policy_id < b.validation_policy_id
          ? -1
          : a.validation_policy_id > b.validation_policy_id
            ? 1
            : 0
        : a.project_id < b.project_id
          ? -1
          : 1,
    )
    .map((entry) => ({
      project_id: entry.project_id,
      validation_policy_id: entry.validation_policy_id,
      referenced_by: [...entry.sources].sort() as Array<'research_snapshot' | 'report_revision'>,
    }));

  const hasLegacyGaps =
    missingTaskSpec.length > 0 ||
    missingReportPayload.length > 0 ||
    legacySpecRevisionFormat.length > 0 ||
    legacyUnlinkedOperation.length > 0 ||
    missingPolicyRevision.length > 0;

  return {
    scanned_schema_version: scannedVersion,
    missing_task_spec: missingTaskSpec,
    missing_report_payload: missingReportPayload,
    legacy_spec_revision_format: legacySpecRevisionFormat,
    legacy_unlinked_operation: legacyUnlinkedOperation,
    missing_policy_revision: missingPolicyRevision,
    has_legacy_gaps: hasLegacyGaps,
  };
}

/** 列出当前已包含至少一行数据的 v2 专属表名。 */
function listNonEmptyV2Tables(db: DatabaseSync): string[] {
  const nonEmpty: string[] = [];
  for (const table of V2_REQUIRED_TABLES) {
    if (!sqliteObjectExists(db, 'table', table)) {
      continue;
    }
    const row = db.prepare(`SELECT 1 AS has_row FROM ${table} LIMIT 1`).get() as
      | { has_row?: number }
      | undefined;
    if (row?.has_row === 1) {
      nonEmpty.push(table);
    }
  }
  return nonEmpty;
}

/** 检查数据库中是否已写入任意 v2 专属业务数据（N02 §6.4 第 4 项回滚边界）。 */
export function hasV2Data(db: DatabaseSync): boolean {
  return listNonEmptyV2Tables(db).length > 0;
}

/**
 * 核验当前库是否满足回滚至 v1 的前置条件（N02 §6.4 第 4 项）：
 * 一旦存在任意 v2 专属表数据，严禁通过改低 schema_version 回滚，直接抛 VALIDATION_BLOCKED。
 * 返回 true 仅表示尚未写入 v2 数据；实际回滚仍应通过恢复迁移前已校验备份完成。
 */
export function assertSafeToRollbackToV1(db: DatabaseSync): true {
  const nonEmptyTables = listNonEmptyV2Tables(db);
  if (nonEmptyTables.length > 0) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      '数据库已包含 v2 专属业务数据，严禁通过改低 schema_version 回滚至 v1（N02 §6.4）',
      {
        details: {
          reason: 'v2_data_present_rollback_forbidden',
          non_empty_tables: nonEmptyTables,
        },
      },
    );
  }
  return true;
}

/** migrateV1ToV2 的选项。 */
export interface MigrateV1ToV2Options {
  /**
   * 迁移前备份文件路径。文件型数据库在 schema_version='1' 时默认必填，
   * 迁移前自动执行 backupAndVerifyDatabase（VACUUM INTO + PRAGMA quick_check + schema_version 回读）。
   */
  backupPath?: string;
  /**
   * 仅用于显式已在外部完成备份校验的场景（默认 false）。文件型数据库缺省强制要求 backupPath。
   */
  allowWithoutBackup?: boolean;
  /** 可选迁移时间戳（ISO-8601 UTC），便于确定性测试；缺省使用当前 UTC 时间。 */
  migratedAt?: string;
}

/** migrateV1ToV2 的返回结果。 */
export interface MigrateV1ToV2Result {
  status: 'migrated' | 'already_v2';
  previous_version: string;
  current_version: '2';
  backup: BackupVerificationResult | null;
  legacy_scan: LegacyMigrationScanReport;
  migrated_at: string;
}

/**
 * 执行显式、幂等的 v1 → v2 数据库迁移（N02 §6.4）：
 *   1. 核验 PRAGMA foreign_keys = ON；
 *   2. 读取当前 schema_version：
 *      - '2' → 幂等核验全部 v2 对象并返回 already_v2（无写入、不重复建数据）；
 *      - null → 抛 Error（尚未初始化 v1 schema）；
 *      - 非 '1'/'2' → 抛 VALIDATION_BLOCKED（unsupported_schema_version，禁止静默降级）；
 *   3. 文件型库默认强制先通过 backupPath 生成并核验一致性备份（内存库如传 backupPath 同样执行）；
 *   4. 在单个 BEGIN IMMEDIATE 短事务内执行 SCHEMA_V2_SQL、更新 schema_version='2'、
 *      记录 schema_v2_migrated_at 与 schema_v2_migrated_from，并回读 assertV2SchemaReady；
 *   5. 输出只读 legacy_scan 报告（绝不静默改写旧任务、旧报告或旧快照）。
 */
export async function migrateV1ToV2(
  db: DatabaseSync,
  options: MigrateV1ToV2Options = {},
): Promise<MigrateV1ToV2Result> {
  assertForeignKeysOn(db);

  if (options.migratedAt !== undefined) {
    assertIso8601Timestamp(options.migratedAt, 'migratedAt');
  }

  const initialVersion = readSchemaVersion(db);
  if (initialVersion === null) {
    throw new Error('数据库尚未初始化 schema_meta（schema_version 为空），请先执行 initializeSchema');
  }
  if (initialVersion === SCHEMA_VERSION_V2) {
    assertV2SchemaReady(db);
    const metaRow = db
      .prepare(`SELECT value FROM schema_meta WHERE key = 'schema_v2_migrated_at'`)
      .get() as { value?: string } | undefined;
    return {
      status: 'already_v2',
      previous_version: SCHEMA_VERSION_V2,
      current_version: SCHEMA_VERSION_V2,
      backup: null,
      legacy_scan: scanLegacyV1Database(db),
      migrated_at: metaRow?.value ?? '',
    };
  }
  if (initialVersion !== SCHEMA_VERSION) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      `不支持从 schema_version='${initialVersion}' 迁移至 '${SCHEMA_VERSION_V2}'（禁止未知版本迁移或静默降级）`,
      {
        details: {
          reason: 'unsupported_schema_version',
          current_schema_version: initialVersion,
          target_schema_version: SCHEMA_VERSION_V2,
        },
      },
    );
  }

  // 备份核验在写事务外执行（VACUUM INTO 不能在写事务内运行，且符合短事务边界）。
  let backup: BackupVerificationResult | null = null;
  if (options.backupPath !== undefined) {
    backup = backupAndVerifyDatabase(db, options.backupPath);
  } else if (isFileBackedDatabase(db) && options.allowWithoutBackup !== true) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      '文件型数据库执行 v1 → v2 迁移前必须提供 backupPath 生成并核验备份（N02 §6.4）',
      {
        details: {
          reason: 'backup_required_for_migration',
        },
      },
    );
  }

  const migratedAt = options.migratedAt ?? nowIso();

  const txOutcome = await withTransaction(db, (): { status: 'migrated' | 'already_v2'; migrated_at: string } => {
    const versionInTx = readSchemaVersion(db);
    if (versionInTx === SCHEMA_VERSION_V2) {
      assertV2SchemaReady(db);
      const existingAt = db
        .prepare(`SELECT value FROM schema_meta WHERE key = 'schema_v2_migrated_at'`)
        .get() as { value?: string } | undefined;
      return { status: 'already_v2', migrated_at: existingAt?.value ?? migratedAt };
    }
    if (versionInTx !== SCHEMA_VERSION) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        `事务内 schema_version 变为不支持的版本 '${String(versionInTx)}'`,
        {
          details: {
            reason: 'unsupported_schema_version',
            current_schema_version: versionInTx,
            target_schema_version: SCHEMA_VERSION_V2,
          },
        },
      );
    }

    db.exec(SCHEMA_V2_SQL);
    db.prepare(`UPDATE schema_meta SET value = ? WHERE key = 'schema_version'`).run(SCHEMA_VERSION_V2);
    db.prepare(`INSERT OR IGNORE INTO schema_meta (key, value) VALUES ('schema_v2_migrated_from', ?)`).run(
      SCHEMA_VERSION,
    );
    db.prepare(`INSERT OR IGNORE INTO schema_meta (key, value) VALUES ('schema_v2_migrated_at', ?)`).run(
      migratedAt,
    );

    assertV2SchemaReady(db);
    return { status: 'migrated', migrated_at: migratedAt };
  });

  return {
    status: txOutcome.status,
    previous_version: txOutcome.status === 'already_v2' ? SCHEMA_VERSION_V2 : SCHEMA_VERSION,
    current_version: SCHEMA_VERSION_V2,
    backup,
    legacy_scan: scanLegacyV1Database(db),
    migrated_at: txOutcome.migrated_at,
  };
}

/** 迁移入口：将已初始化的数据库升级至当前最新 schema 版本（v2）。 */
export async function migrateToLatest(
  db: DatabaseSync,
  options: MigrateV1ToV2Options = {},
): Promise<MigrateV1ToV2Result> {
  return migrateV1ToV2(db, options);
}
