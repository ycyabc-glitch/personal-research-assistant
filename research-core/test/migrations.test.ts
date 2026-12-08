// N02 数据库迁移、修订号规范映射、旧库扫描与 v2 约束测试（docs/contracts/research-loop.md §6，E14）。

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import {
  assertSafeToRollbackToV1,
  assertV2SchemaReady,
  backupAndVerifyDatabase,
  formatSpecRevision,
  hasV2Data,
  initializeSchema,
  isCanonicalSpecRevisionText,
  migrateToLatest,
  migrateV1ToV2,
  openDatabase,
  parseSpecRevision,
  readSchemaVersion,
  ResearchCoreError,
  scanLegacyV1Database,
  SCHEMA_VERSION,
  SCHEMA_VERSION_V2,
  sha256Hex,
  specRevisionEquals,
  VALIDATION_BLOCKED,
} from '../src/index.ts';

const NOW = '2026-12-08T12:00:00.000Z';
const LATER = '2026-12-08T12:05:00.000Z';
const HASH_A = sha256Hex('payload-a');
const HASH_B = sha256Hex('payload-b');
const HASH_C = sha256Hex('payload-c');

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'pra-migrations-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

function seedProject(db: DatabaseSync, projectId: string): void {
  db.prepare(`INSERT INTO project (project_id, policy_epoch, created_at) VALUES (?, ?, ?)`).run(
    projectId,
    'epoch-1',
    NOW,
  );
}

function seedContentObject(db: DatabaseSync, projectId: string, objectId: string, hash: string): void {
  db.prepare(
    `INSERT INTO content_object (project_id, object_id, sha256, byte_length, media_type, object_state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(projectId, objectId, hash, 16, 'application/json', 'visible', NOW);
}

function seedTask(db: DatabaseSync, projectId: string, taskId: string, specRev: number): void {
  db.prepare(
    `INSERT INTO task (project_id, task_id, status, spec_revision, control_revision, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(projectId, taskId, 'Planned', specRev, 0, NOW);
}

function seedOperation(
  db: DatabaseSync,
  projectId: string,
  operationId: string,
  idempotencyKey: string,
  status: 'accepted' | 'running' | 'succeeded' | 'failed' | 'reconciling' | 'cancelled',
): void {
  db.prepare(
    `INSERT INTO operation (project_id, operation_id, operation_kind, idempotency_key, intent_hash,
                            status, lease_generation, attempt, receipt, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(projectId, operationId, 'report.deliver', idempotencyKey, HASH_A, status, 0, 1, null, NOW, NOW);
}

function seedSnapshotAndReport(
  db: DatabaseSync,
  projectId: string,
  taskId: string,
  snapshotId: string,
  taskSpecRevisionText: string,
  policyId: string,
  reportRevisionId?: string,
  validationRunId?: string,
): void {
  db.prepare(
    `INSERT INTO research_snapshot (project_id, snapshot_id, task_id, state, task_spec_revision,
                                    question_ids, source_version_ids, parse_revision_ids,
                                    claim_revision_ids, evidence_link_revision_ids,
                                    review_record_ids, claim_dependency_ids, retrieval_config,
                                    validation_policy_id, policy_epoch, sealed_manifest_hash, sealed_at)
     VALUES (?, ?, ?, 'sealed', ?, '["q1"]', '[]', '[]', '[]', '[]', '[]', '[]', '{}', ?, 'epoch-1', ?, ?)`,
  ).run(projectId, snapshotId, taskId, taskSpecRevisionText, policyId, HASH_A, NOW);

  if (reportRevisionId !== undefined) {
    db.prepare(
      `INSERT INTO report_revision (project_id, report_revision_id, snapshot_id, tree_hash,
                                    citation_manifest_hash, artifact_hash, validation_policy_id,
                                    validation_run_id, delivery_status, review_level)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', 'model_assisted')`,
    ).run(
      projectId,
      reportRevisionId,
      snapshotId,
      HASH_A,
      HASH_B,
      HASH_C,
      policyId,
      validationRunId ?? null,
    );
  }
  if (reportRevisionId !== undefined && validationRunId !== undefined) {
    db.prepare(
      `INSERT INTO validation_run (project_id, validation_run_id, report_revision_id, policy,
                                   layer_results, input_hashes, critical_question_coverage,
                                   unresolved_finding_ids, delivery_eligibility, created_at)
       VALUES (?, ?, ?, 'standard', '{"V0":"passed","V1":"passed","V2":"passed","V3":"passed","V4":"passed"}',
               '{}', '[]', '[]', 'complete', ?)`,
    ).run(projectId, validationRunId, reportRevisionId, NOW);
  }
}

// ---------------------------------------------------------------------------
// 1. §6.3 规范十进制修订号映射
// ---------------------------------------------------------------------------

test('§6.3：formatSpecRevision / parseSpecRevision / specRevisionEquals 合法与非法边界', () => {
  assert.equal(formatSpecRevision(0), '0');
  assert.equal(formatSpecRevision(1), '1');
  assert.equal(formatSpecRevision(42), '42');
  assert.equal(formatSpecRevision(Number.MAX_SAFE_INTEGER), '9007199254740991');

  assert.equal(parseSpecRevision('0'), 0);
  assert.equal(parseSpecRevision('1'), 1);
  assert.equal(parseSpecRevision('9007199254740991'), Number.MAX_SAFE_INTEGER);
  assert.equal(specRevisionEquals(7, '7'), true);
  assert.equal(specRevisionEquals(7, '8'), false);

  for (const badInt of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => formatSpecRevision(badInt),
      (err: unknown) =>
        err instanceof ResearchCoreError &&
        err.code === VALIDATION_BLOCKED &&
        err.details.reason === 'invalid_spec_revision_format',
    );
  }

  const badTexts = [
    '',
    '00',
    '01',
    '+1',
    '-1',
    ' 1',
    '1 ',
    '1.0',
    'spec_7',
    '9007199254740992',
    '999999999999999999999',
  ];
  for (const badText of badTexts) {
    assert.equal(isCanonicalSpecRevisionText(badText), false, `应拒绝非法文本：${JSON.stringify(badText)}`);
    assert.throws(
      () => parseSpecRevision(badText),
      (err: unknown) =>
        err instanceof ResearchCoreError &&
        err.code === VALIDATION_BLOCKED &&
        err.details.reason === 'invalid_spec_revision_format',
    );
  }
});

// ---------------------------------------------------------------------------
// 2. E14：v1 → v2 迁移、备份核验、幂等重跑与版本保护
// ---------------------------------------------------------------------------

test('E14：文件型 v1 库先备份并核验可读，迁移至 v2 且重复迁移幂等、initializeSchema 不降级', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'research.db');
    const backupPath = join(dir, 'backups', 'research.v1.bak.db');
    const db = openDatabase(dbPath);
    try {
      await initializeSchema(db);
      assert.equal(readSchemaVersion(db), SCHEMA_VERSION);

      const res1 = await migrateV1ToV2(db, { backupPath, migratedAt: NOW });
      assert.equal(res1.status, 'migrated');
      assert.equal(res1.previous_version, '1');
      assert.equal(res1.current_version, SCHEMA_VERSION_V2);
      assert.equal(res1.migrated_at, NOW);
      assert.ok(res1.backup !== null);
      assert.equal(res1.backup.quick_check, 'ok');
      assert.equal(res1.backup.schema_version, '1');
      assert.equal(existsSync(backupPath), true);
      assert.equal(res1.legacy_scan.has_legacy_gaps, false);
      assert.equal(assertV2SchemaReady(db), true);

      // 重复迁移完全幂等（不再触发备份、保留原 migrated_at）
      const res2 = await migrateToLatest(db, { backupPath });
      assert.equal(res2.status, 'already_v2');
      assert.equal(res2.backup, null);
      assert.equal(res2.migrated_at, NOW);

      // 再次运行 v1 的 initializeSchema 不得把 schema_version 降回 '1'
      await initializeSchema(db);
      assert.equal(readSchemaVersion(db), '2');
      assert.equal(assertV2SchemaReady(db), true);
    } finally {
      db.close();
    }
  });
});

test('§6.4 迁移门禁：无备份拒绝文件库迁移、不覆盖既有备份、拒绝未知高版本与未开外键', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'guarded.db');
    const existingBackup = join(dir, 'existing.bak.db');
    writeFileSync(existingBackup, 'occupied');

    const db = openDatabase(dbPath);
    try {
      // 未初始化 schema_meta
      await assert.rejects(() => migrateV1ToV2(db, { backupPath: join(dir, 'b0.db') }), /schema_meta/);

      await initializeSchema(db);

      // 文件库不提供 backupPath 默认拒绝
      await assert.rejects(
        () => migrateV1ToV2(db),
        (err: unknown) =>
          err instanceof ResearchCoreError &&
          err.code === VALIDATION_BLOCKED &&
          err.details.reason === 'backup_required_for_migration',
      );
      assert.equal(readSchemaVersion(db), '1');

      // 备份目标已存在 → 拒绝覆盖且不迁移
      assert.throws(() => backupAndVerifyDatabase(db, existingBackup), /已存在/);
      assert.equal(readSchemaVersion(db), '1');

      // 更高未知版本 '3' → 拒绝降级
      db.prepare(`UPDATE schema_meta SET value = '3' WHERE key = 'schema_version'`).run();
      await assert.rejects(
        () => migrateV1ToV2(db, { backupPath: join(dir, 'b3.db') }),
        (err: unknown) =>
          err instanceof ResearchCoreError &&
          err.code === VALIDATION_BLOCKED &&
          err.details.reason === 'unsupported_schema_version',
      );

      // 仅改版本号为 '2' 但未建 v2 表 → assertV2SchemaReady 拒绝
      db.prepare(`UPDATE schema_meta SET value = '2' WHERE key = 'schema_version'`).run();
      assert.throws(() => assertV2SchemaReady(db), /v2 schema 对象不完整/);

      // 关闭 foreign_keys → 拒绝迁移
      db.prepare(`UPDATE schema_meta SET value = '1' WHERE key = 'schema_version'`).run();
      db.exec('PRAGMA foreign_keys = OFF;');
      await assert.rejects(() => migrateV1ToV2(db, { allowWithoutBackup: true }), /foreign_keys/);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. E14：旧库五类缺口扫描（不静默修复，保留旧值与回滚备份）
// ---------------------------------------------------------------------------

test('E14：旧 v1 库含缺规格任务、缺正文报告、非法快照修订、未关联运行中操作与缺政策 → 如实报告且绝不静默改写', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'legacy.db');
    const backupPath = join(dir, 'legacy.v1.bak.db');
    const db = openDatabase(dbPath);
    try {
      await initializeSchema(db);
      seedProject(db, 'prj_1');
      seedTask(db, 'prj_1', 'task_old', 1);
      seedOperation(db, 'prj_1', 'op_run', 'k_run', 'running');
      seedOperation(db, 'prj_1', 'op_done', 'k_done', 'succeeded');
      seedSnapshotAndReport(db, 'prj_1', 'task_old', 'snap_legacy', 'spec_7', 'vpol_legacy', 'rr_old');
      seedSnapshotAndReport(db, 'prj_1', 'task_old', 'snap_canon', '1', 'vpol_legacy');

      // 迁移前扫描
      const preScan = scanLegacyV1Database(db);
      assert.equal(preScan.scanned_schema_version, '1');
      assert.equal(preScan.has_legacy_gaps, true);
      assert.equal(preScan.missing_task_spec.length, 1);
      assert.equal(preScan.missing_report_payload.length, 1);
      assert.deepEqual(
        preScan.legacy_spec_revision_format.map((x) => [x.snapshot_id, x.raw_task_spec_revision]),
        [['snap_legacy', 'spec_7']],
      );
      assert.deepEqual(
        preScan.legacy_unlinked_operation.map((x) => x.operation_id),
        ['op_run'], // op_done 已终态，不列为活动未关联操作
      );
      assert.deepEqual(preScan.missing_policy_revision, [
        {
          project_id: 'prj_1',
          validation_policy_id: 'vpol_legacy',
          referenced_by: ['report_revision', 'research_snapshot'],
        },
      ]);

      // 执行迁移
      const migrated = await migrateV1ToV2(db, { backupPath });
      assert.equal(migrated.status, 'migrated');
      assert.equal(migrated.legacy_scan.scanned_schema_version, '2');
      assert.equal(migrated.legacy_scan.has_legacy_gaps, true);
      assert.equal(migrated.legacy_scan.missing_task_spec.length, 1);
      assert.equal(migrated.legacy_scan.missing_report_payload.length, 1);
      assert.equal(migrated.legacy_scan.legacy_spec_revision_format.length, 1);
      assert.equal(migrated.legacy_scan.legacy_unlinked_operation.length, 1);
      assert.equal(migrated.legacy_scan.missing_policy_revision.length, 1);

      // 关键断言：旧快照 task_spec_revision 绝对未被静默改写（保持 sealed_manifest_hash 完整性）
      const snapRow = db
        .prepare(`SELECT task_spec_revision FROM research_snapshot WHERE project_id = 'prj_1' AND snapshot_id = 'snap_legacy'`)
        .get() as { task_spec_revision: string };
      assert.equal(snapRow.task_spec_revision, 'spec_7');

      // 尚未写入 v2 数据前允许核验回滚，且备份文件仍为完整 v1 数据
      assert.equal(hasV2Data(db), false);
      assert.equal(assertSafeToRollbackToV1(db), true);

      const backupDb = new DatabaseSync(backupPath);
      try {
        assert.equal(readSchemaVersion(backupDb), '1');
        const backupSnap = backupDb
          .prepare(`SELECT task_spec_revision FROM research_snapshot WHERE snapshot_id = 'snap_legacy'`)
          .get() as { task_spec_revision: string };
        assert.equal(backupSnap.task_spec_revision, 'spec_7');
      } finally {
        backupDb.close();
      }
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. §6.2 全部 9 张新表约束、跨项目组合外键、10 个不可变/写一次触发器与删除保护
// ---------------------------------------------------------------------------

test('§6.2：9 张新表完整写入链、跨项目拒绝、触发器保护、回滚禁令与 ON DELETE NO ACTION', async () => {
  await withTempDir(async (dir) => {
    const db = openDatabase(join(dir, 'v2-full.db'));
    try {
      await initializeSchema(db);
      await migrateV1ToV2(db, { backupPath: join(dir, 'v1.bak.db') });

      // 准备两个项目与基础 v1 记录
      seedProject(db, 'prj_1');
      seedProject(db, 'prj_2');
      seedContentObject(db, 'prj_1', 'obj_policy', HASH_A);
      seedContentObject(db, 'prj_1', 'obj_spec', HASH_B);
      seedContentObject(db, 'prj_1', 'obj_intent', HASH_C);
      seedContentObject(db, 'prj_1', 'obj_tree', sha256Hex('tree'));
      seedContentObject(db, 'prj_1', 'obj_cit', sha256Hex('cit'));
      seedContentObject(db, 'prj_1', 'obj_art', sha256Hex('art'));
      seedContentObject(db, 'prj_1', 'obj_res', sha256Hex('res'));
      seedContentObject(db, 'prj_2', 'obj_p2', HASH_A);

      seedTask(db, 'prj_1', 'task_1', 1);
      seedTask(db, 'prj_1', 'task_2', 1);
      seedOperation(db, 'prj_1', 'op_1', 'idem_1', 'succeeded');
      seedSnapshotAndReport(db, 'prj_1', 'task_1', 'snap_1', '1', 'vpol_1', 'rr_1', 'vr_1');

      // 1. validation_policy_revision
      db.prepare(
        `INSERT INTO validation_policy_revision
           (project_id, validation_policy_id, policy, policy_object_id, policy_hash, validator_build, created_at)
         VALUES ('prj_1', 'vpol_1', 'standard', 'obj_policy', ?, 'validator@1', ?)`,
      ).run(HASH_A, NOW);

      // 一旦写入 v2 业务数据 → hasV2Data=true 且严禁回滚至 v1
      assert.equal(hasV2Data(db), true);
      assert.throws(
        () => assertSafeToRollbackToV1(db),
        (err: unknown) =>
          err instanceof ResearchCoreError &&
          err.code === VALIDATION_BLOCKED &&
          err.details.reason === 'v2_data_present_rollback_forbidden',
      );

      // 不可变触发器：validation_policy_revision 禁止 UPDATE
      assert.throws(() => {
        db.prepare(`UPDATE validation_policy_revision SET validator_build = 'v2' WHERE validation_policy_id = 'vpol_1'`).run();
      }, /validation_policy_revision/);

      // 跨项目 FK 拒绝：prj_2 不能引用 prj_1 的 obj_policy
      assert.throws(() => {
        db.prepare(
          `INSERT INTO validation_policy_revision
             (project_id, validation_policy_id, policy, policy_object_id, policy_hash, validator_build, created_at)
           VALUES ('prj_2', 'vpol_x', 'standard', 'obj_policy', ?, 'validator@1', ?)`,
        ).run(HASH_A, NOW);
      }, /FOREIGN KEY/);

      // 2. task_spec_revision
      db.prepare(
        `INSERT INTO task_spec_revision
           (project_id, task_id, spec_revision, spec_object_id, spec_hash, validation_policy_id, deadline_at, created_at)
         VALUES ('prj_1', 'task_1', 1, 'obj_spec', ?, 'vpol_1', ?, ?)`,
      ).run(HASH_B, LATER, NOW);
      assert.throws(() => {
        db.prepare(`UPDATE task_spec_revision SET deadline_at = NULL WHERE task_id = 'task_1'`).run();
      }, /task_spec_revision/);

      // 3. task_operation（同一 operation 只属于一个任务）
      db.prepare(
        `INSERT INTO task_operation
           (project_id, operation_id, task_id, step_id, stage, input_spec_revision, input_refs,
            intent_schema_version, intent_object_id, intent_hash, created_at)
         VALUES ('prj_1', 'op_1', 'task_1', 'deliver:rr_1', 'deliver', 1, '{}', '1.0', 'obj_intent', ?, ?)`,
      ).run(HASH_C, NOW);
      assert.throws(() => {
        db.prepare(
          `INSERT INTO task_operation
             (project_id, operation_id, task_id, step_id, stage, input_spec_revision, input_refs,
              intent_schema_version, intent_object_id, intent_hash, created_at)
           VALUES ('prj_1', 'op_1', 'task_2', 'step2', 'deliver', 1, '{}', '1.0', 'obj_intent', ?, ?)`,
        ).run(HASH_C, NOW);
      }, /UNIQUE|PRIMARY KEY/);
      assert.throws(() => {
        db.prepare(`UPDATE task_operation SET step_id = 'other' WHERE operation_id = 'op_1'`).run();
      }, /task_operation/);

      // 4. operation_attempt（CHECK、身份不可变、dispatched_at 写一次不可清空）
      // CHECK：result_object_id 与 result_hash 必须成对
      assert.throws(() => {
        db.prepare(
          `INSERT INTO operation_attempt
             (project_id, operation_id, attempt, generation, control_revision, policy_epoch,
              request_fingerprint, side_effect_class, dispatched_at, external_request_id,
              result_object_id, result_hash, budget_reserved, budget_settled, budget_state,
              status, note, created_at, updated_at)
           VALUES ('prj_1', 'op_1', 1, 0, 0, 'epoch-1', ?, 'external_side_effect', NULL, NULL,
                   'obj_res', NULL, '{}', NULL, 'reserved', 'running', NULL, ?, ?)`,
        ).run(HASH_A, NOW, NOW);
      }, /CHECK/);

      // CHECK：budget_state='settled' 必须提供 budget_settled
      assert.throws(() => {
        db.prepare(
          `INSERT INTO operation_attempt
             (project_id, operation_id, attempt, generation, control_revision, policy_epoch,
              request_fingerprint, side_effect_class, dispatched_at, external_request_id,
              result_object_id, result_hash, budget_reserved, budget_settled, budget_state,
              status, note, created_at, updated_at)
           VALUES ('prj_1', 'op_1', 1, 0, 0, 'epoch-1', ?, 'external_side_effect', NULL, NULL,
                   NULL, NULL, '{}', NULL, 'settled', 'succeeded', NULL, ?, ?)`,
        ).run(HASH_A, NOW, NOW);
      }, /CHECK/);

      // 正常插入 attempt=1
      db.prepare(
        `INSERT INTO operation_attempt
           (project_id, operation_id, attempt, generation, control_revision, policy_epoch,
            request_fingerprint, side_effect_class, dispatched_at, external_request_id,
            result_object_id, result_hash, budget_reserved, budget_settled, budget_state,
            status, note, created_at, updated_at)
         VALUES ('prj_1', 'op_1', 1, 0, 0, 'epoch-1', ?, 'external_side_effect', NULL, NULL,
                 NULL, NULL, '{"model_calls":1}', NULL, 'reserved', 'running', 'claimed', ?, ?)`,
      ).run(HASH_A, NOW, NOW);

      // 允许写入 dispatched_at（从 NULL → 非空）与更新生命周期列（status / budget_state / note）
      db.prepare(
        `UPDATE operation_attempt
            SET dispatched_at = ?, budget_state = 'held_unknown', status = 'reconciling',
                note = 'timeout', updated_at = ?
          WHERE project_id = 'prj_1' AND operation_id = 'op_1' AND attempt = 1`,
      ).run(NOW, LATER);

      // dispatched_at 一经落盘不可清空或篡改
      assert.throws(() => {
        db.prepare(
          `UPDATE operation_attempt SET dispatched_at = NULL WHERE project_id = 'prj_1' AND operation_id = 'op_1' AND attempt = 1`,
        ).run();
      }, /dispatched_at/);
      assert.throws(() => {
        db.prepare(
          `UPDATE operation_attempt SET dispatched_at = ? WHERE project_id = 'prj_1' AND operation_id = 'op_1' AND attempt = 1`,
        ).run(LATER);
      }, /dispatched_at/);

      // 身份列不可原地修改
      assert.throws(() => {
        db.prepare(
          `UPDATE operation_attempt SET generation = 9 WHERE project_id = 'prj_1' AND operation_id = 'op_1' AND attempt = 1`,
        ).run();
      }, /operation_attempt/);

      // 5. task_checkpoint（kind='blocked' 必填 reason_code；整表只追加不可修改）
      assert.throws(() => {
        db.prepare(
          `INSERT INTO task_checkpoint
             (project_id, task_id, checkpoint_revision, stage, step_id, kind, input_spec_revision,
              control_revision, policy_epoch, operation_id, output_refs, budget_snapshot, reason_code, created_at)
           VALUES ('prj_1', 'task_1', 1, 'deliver', 'deliver:rr_1', 'blocked', 1, 0, 'epoch-1', 'op_1', '{}', NULL, NULL, ?)`,
        ).run(NOW);
      }, /CHECK/);

      db.prepare(
        `INSERT INTO task_checkpoint
           (project_id, task_id, checkpoint_revision, stage, step_id, kind, input_spec_revision,
            control_revision, policy_epoch, operation_id, output_refs, budget_snapshot, reason_code, created_at)
         VALUES ('prj_1', 'task_1', 1, 'plan', 'task:plan', 'committed', 1, 0, 'epoch-1', NULL, '{}', NULL, NULL, ?)`,
      ).run(NOW);
      assert.throws(() => {
        db.prepare(`UPDATE task_checkpoint SET kind = 'accepted' WHERE task_id = 'task_1' AND checkpoint_revision = 1`).run();
      }, /task_checkpoint/);

      // 6. report_payload（产物写一次挂接，核心列不可改）
      assert.throws(() => {
        db.prepare(
          `INSERT INTO report_payload
             (project_id, report_revision_id, tree_object_id, citation_object_id,
              artifact_object_id, renderer_build, created_at, artifact_attached_at)
           VALUES ('prj_1', 'rr_1', 'obj_tree', 'obj_cit', 'obj_art', NULL, ?, NULL)`,
        ).run(NOW);
      }, /CHECK/);

      db.prepare(
        `INSERT INTO report_payload
           (project_id, report_revision_id, tree_object_id, citation_object_id,
            artifact_object_id, renderer_build, created_at, artifact_attached_at)
         VALUES ('prj_1', 'rr_1', 'obj_tree', 'obj_cit', NULL, NULL, ?, NULL)`,
      ).run(NOW);

      // 首次挂接产物允许
      db.prepare(
        `UPDATE report_payload
            SET artifact_object_id = 'obj_art', renderer_build = 'md-renderer@1', artifact_attached_at = ?
          WHERE project_id = 'prj_1' AND report_revision_id = 'rr_1'`,
      ).run(LATER);

      // 第二次覆盖产物拒绝；改 tree_object_id 拒绝
      assert.throws(() => {
        db.prepare(
          `UPDATE report_payload SET artifact_object_id = 'obj_res' WHERE project_id = 'prj_1' AND report_revision_id = 'rr_1'`,
        ).run();
      }, /仅允许挂接一次/);
      assert.throws(() => {
        db.prepare(
          `UPDATE report_payload SET tree_object_id = 'obj_res' WHERE project_id = 'prj_1' AND report_revision_id = 'rr_1'`,
        ).run();
      }, /tree_object_id/);

      // 7. delivery_receipt（仅允许 delivered_complete/delivered_partial；单操作唯一；不可变）
      assert.throws(() => {
        db.prepare(
          `INSERT INTO delivery_receipt
             (project_id, delivery_id, task_id, spec_revision, operation_id, report_revision_id,
              validation_run_id, delivery_status, review_level, artifact_object_id, artifact_hash,
              policy_epoch, control_revision, created_at)
           VALUES ('prj_1', 'del_bad', 'task_1', 1, 'op_1', 'rr_1', 'vr_1', 'draft',
                   'model_assisted', 'obj_art', ?, 'epoch-1', 0, ?)`,
        ).run(HASH_C, NOW);
      }, /CHECK/);

      db.prepare(
        `INSERT INTO delivery_receipt
           (project_id, delivery_id, task_id, spec_revision, operation_id, report_revision_id,
            validation_run_id, delivery_status, review_level, artifact_object_id, artifact_hash,
            policy_epoch, control_revision, created_at)
         VALUES ('prj_1', 'del_1', 'task_1', 1, 'op_1', 'rr_1', 'vr_1', 'delivered_complete',
                 'model_assisted', 'obj_art', ?, 'epoch-1', 0, ?)`,
      ).run(HASH_C, NOW);

      // 同一 operation_id 不允许再登记第二条 delivery_receipt（E05-B）
      assert.throws(() => {
        db.prepare(
          `INSERT INTO delivery_receipt
             (project_id, delivery_id, task_id, spec_revision, operation_id, report_revision_id,
              validation_run_id, delivery_status, review_level, artifact_object_id, artifact_hash,
              policy_epoch, control_revision, created_at)
           VALUES ('prj_1', 'del_2', 'task_1', 1, 'op_1', 'rr_1', 'vr_1', 'delivered_complete',
                   'model_assisted', 'obj_art', ?, 'epoch-1', 0, ?)`,
        ).run(HASH_C, LATER);
      }, /UNIQUE/);

      assert.throws(() => {
        db.prepare(`UPDATE delivery_receipt SET delivery_status = 'delivered_partial' WHERE delivery_id = 'del_1'`).run();
      }, /delivery_receipt/);

      // 8. corpus_member & 9. retrieval_record
      db.prepare(`INSERT INTO corpus (project_id, corpus_id, name, revision) VALUES ('prj_1', 'cor_1', '默认', 1)`).run();
      db.prepare(
        `INSERT INTO source (project_id, source_id, origin_type, canonical_uri)
         VALUES ('prj_1', 'src_1', 'upload', 'urn:doc:1')`,
      ).run();
      db.prepare(
        `INSERT INTO source_version (project_id, source_version_id, source_id, object_id, version_label, first_observed_at)
         VALUES ('prj_1', 'sv_1', 'src_1', 'obj_spec', 'v1', ?)`,
      ).run(NOW);

      db.prepare(
        `INSERT INTO corpus_member (project_id, corpus_id, source_version_id, added_in_revision, removed_in_revision, created_at)
         VALUES ('prj_1', 'cor_1', 'sv_1', 1, NULL, ?)`,
      ).run(NOW);
      assert.throws(() => {
        db.prepare(
          `INSERT INTO corpus_member (project_id, corpus_id, source_version_id, added_in_revision, removed_in_revision, created_at)
           VALUES ('prj_1', 'cor_1', 'sv_1', 2, 2, ?)`,
        ).run(NOW);
      }, /CHECK/);

      db.prepare(
        `INSERT INTO retrieval_record
           (project_id, retrieval_id, task_id, question_id, spec_revision, query,
            retrieval_config_version, allowed_source_version_ids, candidate_results, policy_epoch, created_at)
         VALUES ('prj_1', 'ret_1', 'task_1', 'q1', 1, '本地嵌入', 'lex@1', '["sv_1"]', '[]', 'epoch-1', ?)`,
      ).run(NOW);
      assert.throws(() => {
        db.prepare(`UPDATE retrieval_record SET query = 'tampered' WHERE retrieval_id = 'ret_1'`).run();
      }, /retrieval_record/);

      // ON DELETE NO ACTION 引用保护：被 task_operation/operation_attempt/delivery_receipt 引用的 operation 禁止删除
      assert.throws(() => {
        db.prepare(`DELETE FROM operation WHERE project_id = 'prj_1' AND operation_id = 'op_1'`).run();
      }, /FOREIGN KEY/);

      // 所有实体补全后（task_2 无 spec 除外），task_1 / rr_1 / vpol_1 / op_1 不再出现在旧库缺口扫描中
      const postScan = scanLegacyV1Database(db);
      assert.deepEqual(
        postScan.missing_task_spec.map((x) => x.task_id),
        ['task_2'],
      );
      assert.equal(postScan.missing_report_payload.length, 0);
      assert.equal(postScan.legacy_unlinked_operation.length, 0);
      assert.equal(postScan.missing_policy_revision.length, 0);
    } finally {
      db.close();
    }
  });
});
