// 类型镜像：权威契约是 contracts/schemas/（JSON Schema）与 docs/contracts/（对象字典、
// 错误码、报告节点、接口清单），源自 docs/design/research-assistant-architecture-v0.2.md。
// 本文件只是代码镜像。两处不一致时以权威契约为准，并同步修订本文件。
//
// 字段命名与附录 A schema 保持一致（snake_case），便于对象直接对应 JSON 记录。

/** EvidenceAnchor 的 span：规范化文本中 Unicode 码点的左闭右开区间（§3.3）。 */
export interface AnchorSpan {
  start: number;
  end: number;
}

/** 质量标记，四个字面量与附录 A quality_flags 的 enum 一一对应；不允许静默丢弃（§4.1）。 */
export type QualityFlag =
  | 'ocr_text'
  | 'low_ocr_quality'
  | 'table_context_required'
  | 'source_map_incomplete';

/** PDF 定位：page_index 从 0 开始（第 7 页为 6）；印刷页码另存 display_page_label，取不到为 null（§3.3）。 */
export interface PdfPageLocator {
  kind: 'pdf_page';
  page_index: number;
  display_page_label: string | null;
}

/** 纯文本块定位：块序号；display_line_start 仅作展示，可选。 */
export interface TextBlockLocator {
  kind: 'text_block';
  block_ordinal: number;
  display_line_start?: number;
}

/** 网页定位：绑定保存的快照与块，不以当前在线 DOM 代替历史定位（§3.3）。 */
export interface WebSnapshotLocator {
  kind: 'web_snapshot';
  snapshot_object_id: string;
  block_ordinal: number;
  heading_path?: string[];
}

/** locator 三型联合，对应附录 A 的 pdfLocator / textLocator / webLocator。 */
export type AnchorLocator = PdfPageLocator | TextBlockLocator | WebSnapshotLocator;

/**
 * EvidenceAnchor，与附录 A 的 required 字段一一对应。
 * 写入口径（§4.1）：anchor_id 由宿主生成；quote_sha256 由宿主重算，不信任调用方给出的值；
 * locator 由块解析结果导出，不由模型自由填写。跨字段检查（span 范围、quote 等于块切片、
 * hash 重算一致）与项目归属/版本链一致性由服务执行，见 src/anchor.ts 的范围说明。
 */
export interface EvidenceAnchor {
  schema_version: '1.0';
  anchor_id: string;
  project_id: string;
  source_version_id: string;
  parse_revision_id: string;
  block_id: string;
  span: AnchorSpan;
  quote: string;
  quote_sha256: string;
  locator: AnchorLocator;
  quality_flags: QualityFlag[];
}

/** 主张类型（§4.2）：reported_fact 不等于已独立验证系统真实行为；inference 必须依赖已有结论修订。 */
export type ClaimKind = 'reported_fact' | 'empirical_result' | 'inference' | 'recommendation';

/** 认识状态（§4.2，由规则计算）：supported 指“在给定范围与复核政策下有支持”，不表示绝对真（§4.3）。 */
export type EpistemicStatus = 'supported' | 'disputed' | 'insufficient' | 'derived';

/** 新鲜度状态（§4.2）：存在版本或时间不匹配时为 review_required，先判断范围能否收窄。 */
export type FreshnessStatus = 'current_in_scope' | 'review_required' | 'out_of_scope';

/** 证据关系候选（§4.3）。 */
export type EvidenceRelation = 'supports' | 'contradicts' | 'qualifies' | 'context_only';

/** 复核方式（§4.3）：结构性规则只能检查文本和位置，不能替代语义支持判断。 */
export type ReviewMethod = 'model' | 'human';

/** 语义复核结果（§4.3）：同模型再次输出“正确”不能作为独立证据。 */
export type ReviewResult = 'passed_model' | 'passed_human' | 'needs_review' | 'rejected';

/**
 * 适用范围（§4.2：“对象、版本、时间、样本或环境、限制条件”）。
 * 注意：§4.2 尚未冻结 scope 的结构化形状，以下字段是按该行描述整理的最小镜像，
 * 各字段的必选性与最终命名以权威契约为准。
 */
export interface ClaimScope {
  /** 适用的对象或组件。 */
  object?: string;
  /** 适用的版本。 */
  version?: string;
  /** 适用的时间范围或时点。 */
  time?: string;
  /** 样本或环境：硬件、数据集、网络条件等。 */
  sample_or_environment?: string;
  /** 其他限制条件。 */
  conditions?: string[];
}

/**
 * ClaimRevision（§4.2，字段口径见 docs/contracts/object-dictionary.md）：Claim 是逻辑身份，
 * ClaimRevision 是特定措辞和范围；修改 statement、scope 或 kind 必须创建新修订，
 * 旧证据判断不能自动继承为已通过（A14）。epistemic_status 由规则计算，不由模型直接指定。
 */
export interface ClaimRevision {
  claim_id: string;
  claim_revision_id: string;
  project_id: string;
  task_id: string;
  question_id: string;
  statement: string;
  kind: ClaimKind;
  scope: ClaimScope;
  epistemic_status: EpistemicStatus;
  freshness_status: FreshnessStatus;
  /** 候选产生方式与时间（§4.2）：模型输出视为候选输入，由宿主登记。 */
  authored_by: string;
  created_at: string;
  /** 被更新的修订取代时指向新修订；不原地改语义（§10）。 */
  superseded_by?: string;
}

// ---------------------------------------------------------------------------
// 以下为 Wave 2 冻结的共享契约类型（依据 docs/contracts/object-dictionary.md 与 v0.2）。
// ---------------------------------------------------------------------------

/** 复核记录（§4.3）：judgement 为语义复核结果枚举，rationale 承载文字说明；
 *  同模型再次输出“正确”不能作为独立证据。与 docs/contracts/object-dictionary.md 及
 *  schema.ts 的单枚举 judgement 列口径一致。 */
export interface ReviewRecord {
  review_id: string;
  project_id: string;
  subject_type: 'evidence_link_revision' | 'claim_revision' | 'report_revision';
  subject_revision_id: string;
  judgement: ReviewResult;
  method: ReviewMethod;
  reviewer_build: string;
  /** 被复核输入的确定性 hash，绑定复核对象（§4.3）。 */
  input_hash: string;
  rationale: string;
  reviewed_at: string;
}

/** 推断依赖类型（§4.4）。 */
export type DependencyType = 'premise' | 'derivation' | 'qualification';

/** 推断依赖（§4.4）：有向无环；写入前检查项目范围、修订存在性、自引用和环（A13）。 */
export interface ClaimDependency {
  claim_dependency_id: string;
  project_id: string;
  parent_claim_revision_id: string;
  child_claim_revision_id: string;
  dependency_type: DependencyType;
  /** 推导说明：依赖关系必须为显式保存，不凭报告正文里的引用文字推测（§3.4）。 */
  rationale: string;
  created_at: string;
}

/** EvidenceLinkRevision（§4.3）：绑定一个 claim_revision 与一组锚点的候选关系。 */
export interface EvidenceLinkRevision {
  evidence_link_revision_id: string;
  project_id: string;
  claim_revision_id: string;
  anchor_ids: string[];
  relation: EvidenceRelation;
  authored_by: string;
  created_at: string;
}

/** 快照状态（§5.1）：资料删除、权限撤回可将旧快照标记 revoked，并禁止继续交付。 */
export type SnapshotState = 'draft' | 'sealed' | 'revoked';

/** 研究快照（§5.1）：固定本次研究输入与选中修订集合；seal 时生成确定性 manifest hash。
 *  快照用于复现本次输入，不承诺 LLM 在相同输入下逐字生成相同结果。 */
export interface ResearchSnapshot {
  snapshot_id: string;
  project_id: string;
  task_id: string;
  state: SnapshotState;
  task_spec_revision: string;
  question_ids: string[];
  source_version_ids: string[];
  parse_revision_ids: string[];
  claim_revision_ids: string[];
  evidence_link_revision_ids: string[];
  review_record_ids: string[];
  claim_dependency_ids: string[];
  retrieval_config?: Record<string, string | number | boolean>;
  validation_policy_id: string;
  policy_epoch: string;
  sealed_manifest_hash?: string;
  sealed_at?: string;
  revoked_reason?: string;
}

/** 报告树节点（§6.1 / docs/contracts/report-nodes.md）：先结构化，再渲染。
 *  事实节点的核心措辞取自登记的结论修订；Renderer 不能扩充事实表述。 */
export interface HeadingNode {
  node_id: string;
  type: 'heading';
  text: string;
}

export interface ConnectiveNode {
  node_id: string;
  type: 'connective';
  text: string;
}

export interface FactNode {
  node_id: string;
  type: 'fact';
  claim_revision_id: string;
  evidence_link_revision_ids: string[];
}

export interface InferenceNode {
  node_id: string;
  type: 'inference';
  claim_revision_id: string;
  dependency_ids: string[];
}

export interface RecommendationNode {
  node_id: string;
  type: 'recommendation';
  claim_revision_id: string;
}

export interface ConflictNode {
  node_id: string;
  type: 'conflict';
  /**
   * 冲突结论修订集合（N02 §9.4 双形态）：
   *   - 形态 1（跨结论对立）：≥2 条不同结论修订；
   *   - 形态 2（单结论正反冲突）：1 条 epistemic_status='disputed' 的结论修订，且
   *     evidence_link_revision_ids 同时包含至少 1 条 supports 与 1 条 contradicts 链接。
   */
  claim_revision_ids: string[];
  evidence_link_revision_ids: string[];
}

export interface GapNode {
  node_id: string;
  type: 'gap';
  question_id: string;
  reason: string;
}

export interface TableColumn {
  key: string;
  label: string;
  unit?: string;
}

/** 表格单元：承载事实的单元必须关联结论修订（§6.1 表格行）。 */
export interface TableCell {
  key: string;
  value: string;
  claim_revision_id?: string;
  evidence_link_revision_ids?: string[];
}

export interface TableNode {
  node_id: string;
  type: 'table';
  caption?: string;
  columns: TableColumn[];
  rows: TableCell[][];
}

export type ReportNode =
  | HeadingNode
  | ConnectiveNode
  | FactNode
  | InferenceNode
  | RecommendationNode
  | ConflictNode
  | GapNode
  | TableNode;

export interface ReportTree {
  schema_version: '1.0';
  snapshot_id: string;
  nodes: ReportNode[];
}

/** 引用在报告节点/产物中的展示位置（contracts/schemas/citation-manifest.schema.json）。 */
export interface CitationDisplayPosition {
  node_id: string;
  anchor_label?: string;
}

/** 引用清单条目（§6.2）：编号属于报告修订，不作为全局身份。 */
export interface CitationEntry {
  number: number;
  claim_revision_id: string;
  evidence_link_revision_ids: string[];
  anchor_ids: string[];
  source_version_ids: string[];
  display_positions?: CitationDisplayPosition[];
}

export interface CitationManifest {
  schema_version: '1.0';
  report_revision_id: string;
  entries: CitationEntry[];
}

/** 交付状态与复核等级（§6.4）：两者分开保存，没有单一的“绝对可信”开关。 */
export type DeliveryStatus = 'draft' | 'delivered_complete' | 'delivered_partial' | 'blocked';
export type ReviewLevel = 'model_assisted' | 'human_reviewed_scoped';

/** 报告修订（§6.2）：验证记录必须绑定这些精确输入。 */
export interface ReportRevision {
  report_revision_id: string;
  project_id: string;
  snapshot_id: string;
  tree_hash: string;
  citation_manifest_hash: string;
  artifact_hash?: string;
  validation_policy_id: string;
  validation_run_id?: string;
  delivery_status: DeliveryStatus;
  review_level: ReviewLevel;
}

/** 验证层级（§6.3）：V0/V1/V4 失败硬阻断，不能降级为警告。 */
export type ValidationLayer = 'V0' | 'V1' | 'V2' | 'V3' | 'V4';

export type ValidationSeverity = 'blocks_delivery' | 'blocks_complete_delivery' | 'warning';

/** 受限修复动作枚举（§6.5）：验证器只返回问题，不自行扩大资料权限或关闭检查项。 */
export type RepairAction =
  | 'repair_anchor'
  | 'revise_claim'
  | 'add_evidence'
  | 'resolve_scope'
  | 'show_conflict'
  | 'mark_gap'
  | 'rerender'
  | 'reauthorize';

/** 验证单层结果枚举（N02 §8.1 冻结：not_run 绝不视为 passed）。 */
export type ValidationLayerResult = 'passed' | 'failed' | 'not_run';

/** V0–V4 五键三值结果映射（N02 §8.1）。 */
export type ValidationLayerResults = Record<ValidationLayer, ValidationLayerResult>;

/** ValidationRun.input_hashes 冻结的 9 个 64 位小写十六进制 SHA-256 键（N02 §8.2）。 */
export interface ValidationInputHashes {
  task_spec_hash: string;
  snapshot_manifest_hash: string;
  report_tree_hash: string;
  citation_manifest_hash: string;
  artifact_sha256: string;
  validation_policy_hash: string;
  validator_build_hash: string;
  renderer_build_hash: string;
  review_records_set_hash: string;
}

/** 单个研究问题的 V3 覆盖状态（N02 §8.3.1）。 */
export type QuestionCoverageStatus = 'answered' | 'partial' | 'gap';

/** 单个研究问题的 V3 覆盖记录（N02 §8.3.1，按 question_id 升序排列）。 */
export interface QuestionCoverageRecord {
  question_id: string;
  is_key: boolean;
  status: QuestionCoverageStatus;
  supporting_claim_revision_ids: string[];
  gap_node_ids: string[];
}

/** ValidationFinding（§6.5 / validation-run.schema.json）：语义发现另存 method 与 reviewer_build。 */
export interface ValidationFinding {
  finding_id?: string;
  code: string;
  layer: ValidationLayer;
  severity: ValidationSeverity;
  target_type: string;
  target_revision_id: string;
  message: string;
  repair_action: RepairAction;
  evidence_refs: string[];
  method?: ReviewMethod;
  reviewer_build?: string;
}

/** ValidationRun（§6.5 / N02 §8 / validation-run.schema.json）：任何相关输入变动使旧验证失效（STALE_VALIDATION）。 */
export interface ValidationRun {
  schema_version: '1.0';
  validation_run_id: string;
  project_id: string;
  report_revision_id: string;
  validation_policy_id: string;
  policy: 'exploratory' | 'standard' | 'reviewed';
  review_level: ReviewLevel;
  layer_results: ValidationLayerResults;
  findings: ValidationFinding[];
  critical_question_coverage: QuestionCoverageRecord[];
  unresolved_finding_ids: string[];
  delivery_eligibility: 'complete' | 'partial_only' | 'blocked';
  input_hashes: ValidationInputHashes;
  created_at: string;
}

/** 验证政策规格（§6.3/§6.4）：关键问题与关键结论在任务规格中预先声明，
 *  模型不能在验证失败后自行取消其关键地位；政策版本随对象一起版本化（§10）。 */
export interface ValidationPolicySpec {
  validation_policy_id: string;
  policy: 'exploratory' | 'standard' | 'reviewed';
  key_question_ids: string[];
  key_claim_revision_ids: string[];
}

// ---------------------------------------------------------------------------
// 操作账本（§7.4/§8.1，与 schema.ts operation 表一致）。
// ---------------------------------------------------------------------------

/** 操作状态（§8.2 operation.inspect）。 */
export type OperationStatus =
  | 'accepted'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'reconciling'
  | 'cancelled';

/**
 * Operation 记录（§7.4/§8.1）：operation 表无 task_id 列，任务关联保存在 intent 载荷中。
 * intent_hash 基于版本化的规范化业务字段计算，排除 request_id 等传输噪声；
 * 相同幂等键和同语义请求返回既有 operation_id，相同键但参数变化返回 IDEMPOTENCY_CONFLICT。
 */
export interface OperationRecord {
  project_id: string;
  operation_id: string;
  operation_kind: string;
  idempotency_key: string;
  intent_hash: string;
  status: OperationStatus;
  /** 作业租约代际：取消或改变相关输入时递增，使迟到回执失效（A22）。 */
  lease_generation: number;
  attempt: number;
  /** 结果回执（JSON，形状未冻结）；外部动作结果不明时先进入 reconciling（A24）。 */
  receipt?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}
