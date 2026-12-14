// N02 v1 → v2 内部持久化表 DDL（docs/contracts/research-loop.md §6.2）。
//
// 本文件仅定义 v2 新增的 7 张核心恢复/回执表 + 2 张 N03/N07 最小配套表、索引与不可变/写一次触发器：
//   - 不改动 src/schema.ts 已有的 23 张 v1 表，保证 v1 零破坏兼容；
//   - 所有项目范围表以 project_id 为组合主键首列，外键一律 (project_id, ...) 组合外键，
//     默认 ON DELETE NO ACTION（禁止借级联静默抹去历史与引用记录）；
//   - 语句全部 IF NOT EXISTS 幂等，不包含 BEGIN/COMMIT（事务由 migrate.ts 经 withTransaction 统一包装）。

/** v2 目标 schema 版本号。 */
export const SCHEMA_VERSION_V2 = '2' as const;

/** v2 新增的全部 9 张表（按外键依赖拓扑排序）。 */
export const V2_REQUIRED_TABLES: readonly string[] = [
  'validation_policy_revision',
  'task_spec_revision',
  'task_operation',
  'operation_attempt',
  'task_checkpoint',
  'report_payload',
  'delivery_receipt',
  'corpus_member',
  'retrieval_record',
];

/** v2 新增的必备辅助索引。 */
export const V2_REQUIRED_INDEXES: readonly string[] = [
  'idx_task_operation_task',
  'idx_operation_attempt_status',
  'idx_operation_attempt_budget',
  'idx_task_checkpoint_lookup',
  'idx_delivery_receipt_task',
  'idx_corpus_member_active',
];

/** v2 新增的必备不可变与写一次触发器。 */
export const V2_REQUIRED_TRIGGERS: readonly string[] = [
  'trg_validation_policy_revision_immutable',
  'trg_task_spec_revision_immutable',
  'trg_task_operation_immutable',
  'trg_operation_attempt_immutable_identity',
  'trg_operation_attempt_dispatched_once',
  'trg_task_checkpoint_immutable',
  'trg_report_payload_immutable_core',
  'trg_report_payload_artifact_write_once',
  'trg_delivery_receipt_immutable',
  'trg_retrieval_record_immutable',
];

/**
 * v1 → v2 增量 DDL。仅创建新对象，绝不改写或删除 v1 既有表与历史数据。
 * 事务与 schema_meta 版本推进由 migrate.ts 统一管理。
 */
export const SCHEMA_V2_SQL = `
-- ---------------------------------------------------------------
-- §6.2.1 validation_policy_revision：不可变验证政策登记表
-- 一个 validation_policy_id 仅对应一份不可变政策。
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS validation_policy_revision (
  project_id TEXT NOT NULL,
  validation_policy_id TEXT NOT NULL CHECK (length(validation_policy_id) > 0),
  policy TEXT NOT NULL CHECK (policy IN ('exploratory','standard','reviewed')),
  policy_object_id TEXT NOT NULL,
  policy_hash TEXT NOT NULL CHECK (length(policy_hash) = 64),
  validator_build TEXT NOT NULL CHECK (length(validator_build) > 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, validation_policy_id),
  FOREIGN KEY (project_id) REFERENCES project (project_id),
  FOREIGN KEY (project_id, policy_object_id) REFERENCES content_object (project_id, object_id)
);

-- ---------------------------------------------------------------
-- §6.2.2 task_spec_revision：不可变任务规格修订表
-- task.spec_revision 指向当前最新修订；规格正文存 canonical JSON 对象。
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS task_spec_revision (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  spec_revision INTEGER NOT NULL CHECK (spec_revision >= 0),
  spec_object_id TEXT NOT NULL,
  spec_hash TEXT NOT NULL CHECK (length(spec_hash) = 64),
  validation_policy_id TEXT NOT NULL,
  deadline_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, task_id, spec_revision),
  FOREIGN KEY (project_id, task_id) REFERENCES task (project_id, task_id),
  FOREIGN KEY (project_id, spec_object_id) REFERENCES content_object (project_id, object_id),
  FOREIGN KEY (project_id, validation_policy_id)
    REFERENCES validation_policy_revision (project_id, validation_policy_id)
);

-- ---------------------------------------------------------------
-- §6.2.3 task_operation：任务与操作归属及持久化最小意图
-- PRIMARY KEY (project_id, operation_id) 保证每个操作只属于一个任务。
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS task_operation (
  project_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  step_id TEXT NOT NULL CHECK (length(step_id) > 0),
  stage TEXT NOT NULL CHECK (stage IN
    ('plan','ingest','search','evidence','snapshot','compose','validate','deliver','control')),
  input_spec_revision INTEGER NOT NULL CHECK (input_spec_revision >= 0),
  input_refs TEXT NOT NULL,
  intent_schema_version TEXT NOT NULL CHECK (length(intent_schema_version) > 0),
  intent_object_id TEXT NOT NULL,
  intent_hash TEXT NOT NULL CHECK (length(intent_hash) = 64),
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, operation_id),
  FOREIGN KEY (project_id, operation_id) REFERENCES operation (project_id, operation_id),
  FOREIGN KEY (project_id, task_id) REFERENCES task (project_id, task_id),
  FOREIGN KEY (project_id, task_id, input_spec_revision)
    REFERENCES task_spec_revision (project_id, task_id, spec_revision),
  FOREIGN KEY (project_id, intent_object_id) REFERENCES content_object (project_id, object_id)
);

-- ---------------------------------------------------------------
-- §6.2.4 operation_attempt：尝试、派发标记、核对与预算台账
-- dispatched_at 一经非空不可清空或改写；预算恢复与派发以本表汇总为准。
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS operation_attempt (
  project_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  control_revision INTEGER NOT NULL CHECK (control_revision >= 0),
  policy_epoch TEXT NOT NULL CHECK (length(policy_epoch) > 0),
  request_fingerprint TEXT NOT NULL CHECK (length(request_fingerprint) = 64),
  side_effect_class TEXT NOT NULL CHECK (side_effect_class IN ('deterministic','external_side_effect')),
  dispatched_at TEXT,
  external_request_id TEXT,
  result_object_id TEXT,
  result_hash TEXT CHECK (result_hash IS NULL OR length(result_hash) = 64),
  budget_reserved TEXT NOT NULL,
  budget_settled TEXT,
  budget_state TEXT NOT NULL CHECK (budget_state IN ('reserved','settled','released','held_unknown')),
  status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','reconciling','cancelled')),
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, operation_id, attempt),
  CHECK ((result_object_id IS NULL AND result_hash IS NULL) OR
         (result_object_id IS NOT NULL AND result_hash IS NOT NULL)),
  CHECK (budget_state <> 'settled' OR budget_settled IS NOT NULL),
  FOREIGN KEY (project_id, operation_id) REFERENCES operation (project_id, operation_id),
  FOREIGN KEY (project_id, result_object_id) REFERENCES content_object (project_id, object_id)
);

-- ---------------------------------------------------------------
-- §6.2.5 task_checkpoint：任务检查点只追加日志
-- 仅 kind='committed' 推进已完成位置；kind='blocked' 必填 reason_code。
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS task_checkpoint (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  checkpoint_revision INTEGER NOT NULL CHECK (checkpoint_revision >= 1),
  stage TEXT NOT NULL CHECK (stage IN
    ('plan','ingest','search','evidence','snapshot','compose','validate','deliver','control')),
  step_id TEXT NOT NULL CHECK (length(step_id) > 0),
  kind TEXT NOT NULL CHECK (kind IN ('accepted','committed','blocked')),
  input_spec_revision INTEGER NOT NULL CHECK (input_spec_revision >= 0),
  control_revision INTEGER NOT NULL CHECK (control_revision >= 0),
  policy_epoch TEXT NOT NULL CHECK (length(policy_epoch) > 0),
  operation_id TEXT,
  output_refs TEXT NOT NULL DEFAULT '{}',
  budget_snapshot TEXT,
  reason_code TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, task_id, checkpoint_revision),
  CHECK (kind <> 'blocked' OR (reason_code IS NOT NULL AND length(reason_code) > 0)),
  FOREIGN KEY (project_id, task_id) REFERENCES task (project_id, task_id),
  FOREIGN KEY (project_id, task_id, input_spec_revision)
    REFERENCES task_spec_revision (project_id, task_id, spec_revision),
  FOREIGN KEY (project_id, operation_id) REFERENCES operation (project_id, operation_id)
);

-- ---------------------------------------------------------------
-- §6.2.6 report_payload：报告正文与产物对象绑定表
-- tree_object_id / citation_object_id 不可变；artifact_object_id 允许写一次挂接。
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS report_payload (
  project_id TEXT NOT NULL,
  report_revision_id TEXT NOT NULL,
  tree_object_id TEXT NOT NULL,
  citation_object_id TEXT NOT NULL,
  artifact_object_id TEXT,
  renderer_build TEXT,
  created_at TEXT NOT NULL,
  artifact_attached_at TEXT,
  PRIMARY KEY (project_id, report_revision_id),
  CHECK ((artifact_object_id IS NULL AND renderer_build IS NULL AND artifact_attached_at IS NULL) OR
         (artifact_object_id IS NOT NULL AND renderer_build IS NOT NULL AND
          length(renderer_build) > 0 AND artifact_attached_at IS NOT NULL)),
  FOREIGN KEY (project_id, report_revision_id)
    REFERENCES report_revision (project_id, report_revision_id),
  FOREIGN KEY (project_id, tree_object_id) REFERENCES content_object (project_id, object_id),
  FOREIGN KEY (project_id, citation_object_id) REFERENCES content_object (project_id, object_id),
  FOREIGN KEY (project_id, artifact_object_id) REFERENCES content_object (project_id, object_id)
);

-- ---------------------------------------------------------------
-- §6.2.7 delivery_receipt：交付决策回执台账
-- UNIQUE (project_id, operation_id) 保证单次交付操作至多一条交付回执（E05-B）。
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS delivery_receipt (
  project_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL CHECK (length(delivery_id) > 0),
  task_id TEXT NOT NULL,
  spec_revision INTEGER NOT NULL CHECK (spec_revision >= 0),
  operation_id TEXT NOT NULL,
  report_revision_id TEXT NOT NULL,
  validation_run_id TEXT NOT NULL,
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('delivered_complete','delivered_partial')),
  review_level TEXT NOT NULL CHECK (review_level IN ('model_assisted','human_reviewed_scoped')),
  artifact_object_id TEXT NOT NULL,
  artifact_hash TEXT NOT NULL CHECK (length(artifact_hash) = 64),
  policy_epoch TEXT NOT NULL CHECK (length(policy_epoch) > 0),
  control_revision INTEGER NOT NULL CHECK (control_revision >= 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, delivery_id),
  UNIQUE (project_id, operation_id),
  FOREIGN KEY (project_id, task_id) REFERENCES task (project_id, task_id),
  FOREIGN KEY (project_id, task_id, spec_revision)
    REFERENCES task_spec_revision (project_id, task_id, spec_revision),
  FOREIGN KEY (project_id, operation_id) REFERENCES operation (project_id, operation_id),
  FOREIGN KEY (project_id, report_revision_id)
    REFERENCES report_revision (project_id, report_revision_id),
  FOREIGN KEY (project_id, validation_run_id)
    REFERENCES validation_run (project_id, validation_run_id),
  FOREIGN KEY (project_id, artifact_object_id) REFERENCES content_object (project_id, object_id)
);

-- ---------------------------------------------------------------
-- §6.2.8 N03/N07 最小配套表：corpus_member 与 retrieval_record
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS corpus_member (
  project_id TEXT NOT NULL,
  corpus_id TEXT NOT NULL,
  source_version_id TEXT NOT NULL,
  added_in_revision INTEGER NOT NULL CHECK (added_in_revision >= 1),
  removed_in_revision INTEGER CHECK (removed_in_revision IS NULL OR removed_in_revision > added_in_revision),
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, corpus_id, source_version_id, added_in_revision),
  FOREIGN KEY (project_id, corpus_id) REFERENCES corpus (project_id, corpus_id),
  FOREIGN KEY (project_id, source_version_id) REFERENCES source_version (project_id, source_version_id)
);

CREATE TABLE IF NOT EXISTS retrieval_record (
  project_id TEXT NOT NULL,
  retrieval_id TEXT NOT NULL CHECK (length(retrieval_id) > 0),
  task_id TEXT NOT NULL,
  question_id TEXT NOT NULL CHECK (length(question_id) > 0),
  spec_revision INTEGER NOT NULL CHECK (spec_revision >= 0),
  query TEXT NOT NULL CHECK (length(query) > 0),
  retrieval_config_version TEXT NOT NULL CHECK (length(retrieval_config_version) > 0),
  allowed_source_version_ids TEXT NOT NULL,
  candidate_results TEXT NOT NULL,
  policy_epoch TEXT NOT NULL CHECK (length(policy_epoch) > 0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (project_id, retrieval_id),
  FOREIGN KEY (project_id, task_id) REFERENCES task (project_id, task_id),
  FOREIGN KEY (project_id, task_id, spec_revision)
    REFERENCES task_spec_revision (project_id, task_id, spec_revision)
);

-- ---------------------------------------------------------------
-- 辅助索引
-- ---------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_task_operation_task
  ON task_operation (project_id, task_id, input_spec_revision, step_id);

CREATE INDEX IF NOT EXISTS idx_operation_attempt_status
  ON operation_attempt (project_id, operation_id, status);

CREATE INDEX IF NOT EXISTS idx_operation_attempt_budget
  ON operation_attempt (project_id, operation_id, budget_state);

CREATE INDEX IF NOT EXISTS idx_task_checkpoint_lookup
  ON task_checkpoint (project_id, task_id, input_spec_revision, kind, checkpoint_revision DESC);

CREATE INDEX IF NOT EXISTS idx_delivery_receipt_task
  ON delivery_receipt (project_id, task_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_corpus_member_active
  ON corpus_member (project_id, corpus_id, removed_in_revision);

-- ---------------------------------------------------------------
-- 不可变与写一次保护触发器（N02 §6.2）
-- ---------------------------------------------------------------
CREATE TRIGGER IF NOT EXISTS trg_validation_policy_revision_immutable
BEFORE UPDATE ON validation_policy_revision
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'validation_policy_revision 不可原地修改：一个 validation_policy_id 只对应一份不可变政策（N02 §6.2.1）');
END;

CREATE TRIGGER IF NOT EXISTS trg_task_spec_revision_immutable
BEFORE UPDATE ON task_spec_revision
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'task_spec_revision 不可原地修改：修改规格请追加新 spec_revision（N02 §6.2.2）');
END;

CREATE TRIGGER IF NOT EXISTS trg_task_operation_immutable
BEFORE UPDATE ON task_operation
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'task_operation 不可原地修改：已登记操作归属与意图保持不可变（N02 §6.2.3）');
END;

CREATE TRIGGER IF NOT EXISTS trg_operation_attempt_immutable_identity
BEFORE UPDATE OF project_id, operation_id, attempt, generation, control_revision,
                 policy_epoch, request_fingerprint, side_effect_class, budget_reserved, created_at
ON operation_attempt
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'operation_attempt 的身份、代次、指纹与初始预算预留不可原地修改（N02 §6.2.4）');
END;

CREATE TRIGGER IF NOT EXISTS trg_operation_attempt_dispatched_once
BEFORE UPDATE OF dispatched_at ON operation_attempt
FOR EACH ROW
WHEN OLD.dispatched_at IS NOT NULL AND NEW.dispatched_at IS NOT OLD.dispatched_at
BEGIN
  SELECT RAISE(ABORT, 'operation_attempt.dispatched_at 一经落盘不可清空或改写（N02 §6.2.4）');
END;

CREATE TRIGGER IF NOT EXISTS trg_task_checkpoint_immutable
BEFORE UPDATE ON task_checkpoint
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'task_checkpoint 为只追加日志，不可原地修改（N02 §6.2.5）');
END;

CREATE TRIGGER IF NOT EXISTS trg_report_payload_immutable_core
BEFORE UPDATE OF project_id, report_revision_id, tree_object_id, citation_object_id, created_at
ON report_payload
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'report_payload 的 tree_object_id/citation_object_id 不可原地修改（N02 §6.2.6）');
END;

CREATE TRIGGER IF NOT EXISTS trg_report_payload_artifact_write_once
BEFORE UPDATE OF artifact_object_id, renderer_build, artifact_attached_at
ON report_payload
FOR EACH ROW
WHEN OLD.artifact_object_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'report_payload 的产物对象仅允许挂接一次，重渲染不同字节须创建新 ReportRevision（N02 §6.2.6）');
END;

CREATE TRIGGER IF NOT EXISTS trg_delivery_receipt_immutable
BEFORE UPDATE ON delivery_receipt
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'delivery_receipt 不可原地修改：历史交付记录保持不可变（N02 §6.2.7）');
END;

CREATE TRIGGER IF NOT EXISTS trg_retrieval_record_immutable
BEFORE UPDATE ON retrieval_record
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'retrieval_record 不可原地修改：检索审计记录为只追加（N02 §6.2.8）');
END;
`;
