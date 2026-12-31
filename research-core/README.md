# research-core

Research Core 的基础实现：把设计文档中已冻结的基础不变量落成 TypeScript 工具与服务层模块。对应 docs/design/research-assistant-architecture-v0.2.md §12 工作包 P0（契约冻结）、P2（资料版本与解析）、P3（锚点与结论关系）、P4（研究快照与报告）和 P5（操作记录与恢复）的部分职责；不代表完整工作包或端到端系统已验收。

## 当前范围

以下基础工具已有实现及对应测试文件：

- 码点 span（§3.3）：`codePointLength` / `sliceByCodePoints` / `validateSpan`。span 一律按 Unicode 码点（左闭右开区间），不用 `String.length` 的 UTF-16 code unit 长度冒充码点长度；契约样本覆盖中文、代理项对（𝄞）、ZWJ emoji 序列、组合字符与孤立代理项。
- 引文 hash（§3.3）：`sha256Hex` 按引文文本的 UTF-8 字节计算；`verifyQuoteAgainstBlock` 先校验 span，再要求 quote 与块切片严格相等（不自动 trim），最后重算 hash 比对，失败 reason 区分 `quote_mismatch` / `hash_mismatch`。
- 锚点跨字段校验（§4.1、附录 A 末段）：`verifyAnchor` 执行 JSON Schema 无法表达的检查——span 范围、quote 等于块切片、quote_sha256 重算一致；失败抛 `ANCHOR_MISMATCH` 并携带 anchor_id、block_id。
- 错误码（§8.3）：11 个错误码常量、retryable 标志（仅 STORAGE_BUSY 允许同幂等身份有界退避重试；RESULT_UNKNOWN 禁止盲目重放）与统一错误类型 `ResearchCoreError`。

模块范围：

- P2 已实现 SQLite 存储、对象字典 DDL、内容对象库与资料摄入服务；P3/P4 已实现证据、依赖、快照及报告纯逻辑；P5 已实现操作记录与幂等模块；N02–N07 已落地 `v1 → v2` 迁移、授权上下文与研究对象服务、异步操作编排与单进程恢复、报告持久化与受约束 Markdown 渲染、V0–V4 分层验证与受控交付门禁，以及有限资料词项检索服务；N08 已补充覆盖 E01–E14 的 G1 工程闭环与真实进程退出恢复集成测试及执行回执；N09 已落地零依赖宿主/模型适配端口（`src/ports/{host,model}.ts`）、OpenClaw 官方能力核查记录与 E15/E16 本机探针测试；N10 已补充 `test/e2e/` G2 15×3 本地桩评测脚手架、人工逐事实评分/真实首用统计器与 E15 首用演练脚本（见下文）。
- `verifyAnchor` 对传入块文本执行确定性文本校验；项目归属、版本链、访问授权与状态约束在存储层组合键/外键及服务层（N03–N07）中共同执行，并经 N08 G1 集成测试、N09 端口探针与 N10 本地桩 15×3 干跑校验。真实 OpenClaw Gateway 插件加载、真实模型 15×3 实测、人工逐事实评分与真实用户首用试验尚未完成，不能由当前测试推断完整本地运行或 G2 正式验收通过。
- locator 结构、quality_flags 等结构约束以已建立的 [证据锚点 Schema](../contracts/schemas/evidence-anchor.schema.json) 为准；`src/types.ts` 提供代码类型镜像，类型声明不等于运行时 Schema 校验。
- 当前模块运行时零外部依赖，仅使用 Node 内置模块（包括 `node:sqlite` 与原生 `fetch`）；V2 语义复核与外部模型调用通过 `ModelPort` / `SemanticReviewProvider` 接入。实装 OpenClaw Gateway 插件包、向量/混合检索扩展与 G2 真实宿主/真实模型/真实首用者正式验收尚未完成。

契约关系：已建立的 [contracts/schemas/](../contracts/schemas/) 是结构校验权威，语义与接口约定见 [docs/contracts/](../docs/contracts/)。版本化设计文档用于追溯设计依据，当前实现状态以代码及本说明为准。

## 命令

在 research-core/ 目录下执行：

- `npm install` — 安装 devDependencies（仅 typescript 与 @types/node）。
- `npm run typecheck` — `tsc --noEmit`，零错误为通过。
- `npm test` — `node --test "test/**/*.test.ts"`，由 Node 原生类型剥离直接运行 .ts 测试（需要 Node ≥ 23.6，与 package.json engines 一致）。覆盖引用基础工具、P2、P3/P4 与 P5；实际用例数量和通过情况以执行输出为准。不经过 build，dist/ 不参与测试。
- `npm run build` — `tsc` 输出到 dist/；源码中的 `.ts` 相对导入说明符在产物中重写为 `.js`（`rewriteRelativeImportExtensions`）。dist/ 已被仓库 .gitignore 排除。

运行环境说明：源码相对导入使用真实 `.ts` 扩展名（Node 运行 .ts 时不改写导入说明符，必须按真实路径解析）；tsconfig 同时启用 `rewriteRelativeImportExtensions` 保证 tsc 构建产物可用，`erasableSyntaxOnly` 保证源码只含 Node 类型剥离支持的可擦除语法。

## 设计引用

- §3.3 解析块与原文映射：码点 span 规范、quote_sha256 按 UTF-8 字节计算、检查前不自动 trim。
- §4.1 EvidenceAnchor：字段与写入口径（anchor_id 宿主生成、quote_sha256 宿主重算）。
- §4.2 / §4.3：ClaimRevision 字段与 kind / epistemic_status / freshness_status、证据关系、复核方式与结果枚举。
- §8.3 错误语义：11 个错误码、retryable 与允许的下一步。
- §9.1 原文锚点示例：测试的固定样本（引文 14 码点、span [0,14)、已知 hash）。
- §10：跨字段约束由服务执行；附录 A：EvidenceAnchor JSON Schema（附录 A 末段列出 schema 无法表达的跨字段检查）。

## 存储与资料层（P2）

对应 v0.2 §12 工作包 P2 的存储侧：SQLite 存储基础设施（`src/storage.ts`）、全量对象字典 DDL（`src/schema.ts`）、内容对象库（`src/content.ts`）与资料摄入服务（`src/sources.ts`）。该服务登记调用方提供的字节与解析结果，不自行获取网页或解析文档。

### 用法

```ts
import { openDatabase, withTransaction } from './src/storage.ts';
import { initializeSchema } from './src/schema.ts';
import { createProject, createCorpus, ingestSource } from './src/sources.ts';
import { readContentObject, listVisibleContentObjects } from './src/content.ts';
import { sha256Hex } from './src/hash.ts';

const db = openDatabase('data/research.db'); // WAL + busy_timeout(2000) + foreign_keys=ON，全部 PRAGMA 回读核验
await initializeSchema(db);                  // 幂等 DDL；schema_meta 记录 schema_version = '1'

const project = createProject(db, {});       // project_id 宿主生成（prj_*）
await createCorpus(db, { project_id: project.project_id, name: '默认资料集' });

// 模型调用、网页获取和解析发生在写事务之外；本服务只登记宿主校验后的结果包（§7.4）。
const result = await ingestSource(db, 'data/objects', {
  project_id: project.project_id,
  canonical_uri: 'https://example.com/docs/v2.1', // 已按 §3.1 归一化；本服务按字面登记
  bytes: new TextEncoder().encode('# 标题\n\n正文内容。'),
  media_type: 'text/markdown',
  parser_build: 'parse-worker@1',
  normalizer_version: 'norm@1',
  config_hash: sha256Hex('config'),
  quality: 0.9,                              // 低于 min_quality（默认 0.5）整体拒绝：PARSE_QUALITY_LOW
  blocks: [
    { ordinal: 0, block_type: 'heading', text: '标题', locator: { kind: 'text_block', block_ordinal: 0 } },
    { ordinal: 1, block_type: 'paragraph', text: '正文内容。', locator: { kind: 'text_block', block_ordinal: 1 } },
  ],
});
// result = { source_id, acquisition_id, source_version_id, parse_revision_id, object_id,
//            block_ids, quality, reused: { content_object, source, source_version, parse_revision } }

const bytes = readContentObject(db, 'data/objects', project.project_id, result.object_id);
const visible = listVisibleContentObjects(db, project.project_id);
```

### 已实现的不变量

- A01（同一内容重复导入）：新 Acquisition 行总是创建；ContentObject 按 (project_id, sha256) 复用，SourceVersion 按 (source_id, object_id) 复用，不重复产生内容版本（D02）。
- A02（同 URI 正文改变）：Source 按 (project_id, canonical_uri) 复用，新字节建立新 SourceVersion（version_label 递增）；旧版本行与旧块不动，旧报告不改绑（§7.1）。
- A03（同内容新解析器重解析）：按 (source_version_id, parser_build, normalizer_version, config_hash) 找/建 ParseRevision；不同解析配置产生新修订与新块，旧块与旧锚点不动（D01）。
- 组合键（§10）：项目范围表一律组合主键 (project_id, <entity>_id) 与组合外键，防止“单个 ID 存在但归属错误”；EvidenceAnchor 通过与父表唯一键同链的两条组合外键，把 版本→解析→块 的同链性下沉到数据库层。
- 不可变触发器：DocumentBlock 的 text/text_sha256/locator/block_type、EvidenceAnchor 的全部引用与引文列、ClaimRevision 的 statement/kind/scope、ParseRevision 的 parser_build/normalizer_version/config_hash —— BEFORE UPDATE RAISE(ABORT)，修正一律走新修订（§3.1、§4.2）。
- 临时对象（A21、§7.4）：putContentObject 先写临时文件并原子改名，登记 state='temporary'，复核 hash 与大小后 markVisible；temporary 行不可见（listVisibleContentObjects 不返回、readContentObject 拒绝），崩溃遗留的 *.tmp 文件由 cleanupTempObjects 按 mtime 清理，且永不触碰正式对象文件。
- 连接与事务（§7.4/T1/T2）：openDatabase 对 journal_mode/busy_timeout/foreign_keys 全部回读核验（SQLite 不因 schema 声明外键就自动保证本连接执行它）；写入只用 withTransaction 短事务（BEGIN IMMEDIATE），SQLITE_BUSY 按有界指数退避重试 3 次，超限抛 STORAGE_BUSY（retryable=true）。
- 质量门槛（§8.3）：PARSE_QUALITY_LOW 在任何写入之前整体拒绝，不产生半登记状态；retryable=false（允许的下一步是换解析方式或标注缺口）。
- ID 与 hash 一律宿主/服务生成：`crypto.randomUUID` 加前缀（prj_/cor_/src_/acq_/obj_/sv_/parse_/block_），text_sha256 由服务按 `sha256Hex(text)` 计算，不接受调用方给定值。

### 运行时要求

- 使用 Node 内置 `node:sqlite`（`DatabaseSync`/`StatementSync`），运行时零新依赖；本项目运行要求以 package.json engines 为准（Node ≥ 23.6）。
- 数据库文件须位于支持 WAL 的本地文件系统；openDatabase 回读失败会拒绝该连接（环境问题不被静默降级）。
- 质量门槛字段命名为 `min_quality`（默认 0.5），与其余字典风格字段保持 snake_case。

### 与字典/类型镜像的口径说明

- ReviewRecord：字典与 §4.3 只定义枚举 judgement（passed_model/passed_human/needs_review/rejected）；src/types.ts 镜像已统一为该口径（不再有独立 result 字段），schema.ts 的单枚举列与之一致。
- ReportRevision.validation_run_id 是验证完成后回填的回指针，与 validation_run 构成双向引用，回填方向不建外键；绑定的精确性由 validation_run.input_hashes 与服务核对（§6.5）。
- IndexBuild 在字典的 corpus_revision 之外增补 corpus_id 以承载组合外键（最小补充列，已注释）。
- SQL 无法表达的约束（引文与块切片一致、依赖无环、JSON 数组成员归属、多态 subject 引用、IndexBuild 的 ready 切换）不写成数据库保证，由服务层与快照封存检查执行（§10、§5.3）。

### 设计引用

- v0.2 §3.1/§3.2/§3.3：来源与版本、去重与访问边界、解析块与原文映射；对象地址只由宿主解析、项目内 hash 去重。
- v0.2 §7.4/§8.1：操作单元、临时对象先写后登记、lease_generation（operation 表与 P5 操作模块已有实现，端到端接线待完成）、短事务与 SQLITE_BUSY、foreign_keys 回读。
- v0.2 §10：数据约束落实——组合键第一责任层、外键职责边界；§11.1：A01/A02/A03/A21 验收用例。
- docs/contracts/object-dictionary.md：全部 23 个业务对象（Project 至 Operation）的字段、写入口径与枚举，DDL 逐对象建模并附 schema_meta 版本表。

## 证据、依赖、快照与报告逻辑（P3/P4，纯函数）

以下模块为纯函数层，不接数据库、不做网络请求；存储接线属后续工作包。

- `canonical.ts`：确定性 JSON 序列化与稳定 hash（对象键排序、集合先排序，拒绝 NaN/undefined/循环引用/孤立代理项；§5.1）。
- `evidence.ts`：结论修订 append 语义（修改措辞/范围/类型必须新修订，复核不继承，A14）、证据关系登记（模型不能把复核方式填成人工，§8.2）、epistemic_status/freshness_status 判定表（§4.3）、来源链独立计数（A12）。
- `dependencies.ts`：推断依赖写入校验与环检测（A13）、影响传播收集（§4.4）。
- `snapshot.ts`：快照封存（全链完整性核对 → 确定性 manifest hash）、撤销（§5.1）。
- `report.ts`：`validateReportTreeSchema`（按 [report-tree.schema.json](../contracts/schemas/report-tree.schema.json) 执行 `additionalProperties: false` 运行时结构校验）、`validateReportTree`（产出 ValidationFinding，含 N02 §9.4 `ConflictNode` 双形态与未声明表格列 `TABLE_COLUMN_INVALID` 检查）、`buildCitationManifest`（引用清单确定性编号与 `display_positions`）、`composeReportRevision`（tree_hash / citation_manifest_hash；§6.1/§6.2）。

对应测试文件：test/canonical.test.ts、evidence.test.ts、dependencies.test.ts、snapshot.test.ts、report.test.ts。测试通过情况以实际执行记录为准。

### 口径收敛与仍待冻结项（实现已在代码注释标注）

- §4.3 重大未处理冲突判定、`inference` 直接反驳判定与 `ConflictNode` 双形态已在 [docs/contracts/research-loop.md §9](../docs/contracts/research-loop.md#9-重大未处理冲突判定契约n02-冻结) 冻结，并于 N03（`evidence.ts`）与 N05（`report.ts`）落地收敛；仅反驳、无通过支持仍维持 `insufficient`。
- ClaimScope 结构尚未完全冻结：版本排除沿用 `exclude_version:<label>` 条件约定；时间区间比较待 scope 进一步结构化。
- table 单元以“声明 evidence_link_revision_ids”作为承载事实的结构标志（§6.1 单元类型系统未冻结）。

## 操作记录与幂等层（P5，基础模块）

`src/operations.ts` 基于 P2 SQLite 与短事务实现操作记录，不自行执行外部动作。已有 `test/operations.test.ts`；现已由 `src/index.ts` 公开再导出（N01，含 `test/index.test.ts` 入口校验）。

- `computeIntentHash` / `beginOperation`：按请求语义生成 hash，同键同语义返回既有操作，同键异义拒绝；新建路径检查 `expected_control_revision`。
- `claimLease` / `submitResult`：领取租约、递增尝试次数，提交时检查当前 `lease_generation`，拒绝过期结果。
- `markRunning` / `markReconciling` / `resolveReconciliation`：记录执行中与结果不明状态；`reconciling` 只能经过结果核对出口处理，不能盲目重放。
- `cancelOperation` / `bumpGeneration`：取消或提升租约代次，使在途旧回执失效。
- `inspectOperation` / `purgeExpiredIdempotencyKeys`：查询真实状态、按调用方给定截止时间清理过期终态记录。

测试定义覆盖 A22（过期回执）、A23（幂等重放与冲突）、A24（结果核对），以及 revision 检查、状态门、取消、清理与事务回滚。测试文件存在不等于本次已执行通过。

当前实现不包含自动恢复调度器、宿主工具适配、任务执行器或完整研究流程接线。外部动作须由调用方在数据库写事务之外执行，再登记其结果；尚不能宣称 P5 端到端恢复验收通过。

### 已在 N02/N04 落地收敛的操作口径（[research-loop.md §6.4](../docs/contracts/research-loop.md#64-v1--v2-迁移规范旧数据降级与-p5-操作口径收敛)）

- 过期 generation 回执归入 `REVISION_CONFLICT`（`lease_generation_mismatch`）。
- `reconciling` 仅由 `resolveReconciliation` 离开，不接受直接 `submitResult` 或 `claimLease`。
- 终态操作的重复回执、取消与 generation 提升返回既有记录，不覆盖已有回执。
- `markRunning` / `markReconciling` 的 `note` 在 v2 库且当前尝试行存在时落盘至 `operation_attempt.note`（v1 库零破坏兼容）。
- 幂等键清理（`purgeExpiredIdempotencyKeys`）在 v2 库自动通过 `NOT EXISTS` 排除仍被 `task_operation`、`operation_attempt`、`task_checkpoint`、`delivery_receipt` 引用的记录；`src/operations.ts` 同时导出 `*InTx` 事务内原语供 N04 T1/T2 单事务组合。

## 数据库迁移与修订映射（N02）

`src/migrations/` 落实 [docs/contracts/research-loop.md §6](../docs/contracts/research-loop.md#6-内部持久化表结构映射与迁移规范v1--v2) 的 `v1 → v2` 增量持久化与映射规范，并由 `src/index.ts` 公开再导出：

- `revision-mapping.ts`：`formatSpecRevision` / `parseSpecRevision` / `specRevisionEquals` / `isCanonicalSpecRevisionText` 实现 `task.spec_revision`（整数）与 `research_snapshot.task_spec_revision`（十进制文本）的唯一规范映射，拒绝前导零、符号、前缀与超安全整数。
- `v2-schema.ts`：增量 DDL 定义 7 张核心恢复/回执表（`validation_policy_revision`、`task_spec_revision`、`task_operation`、`operation_attempt`、`task_checkpoint`、`report_payload`、`delivery_receipt`）与 2 张 N03/N07 配套表（`corpus_member`、`retrieval_record`）、6 个索引与 10 个不可变/写一次触发器。不改动 `src/schema.ts` 的 v1 既有表。
- `migrate.ts`：`backupAndVerifyDatabase`（`VACUUM INTO` + `PRAGMA quick_check` + `schema_version` 回读）、`scanLegacyV1Database`（只读识别 5 类旧库缺口，绝不静默改写旧快照修订）、`migrateV1ToV2` / `migrateToLatest`（单事务幂等升级至 `schema_version='2'`，拒绝未知或更高版本降级）、`assertV2SchemaReady` 与 `assertSafeToRollbackToV1`（含 v2 业务数据后禁止降版本号回滚）。

对应测试文件：`test/index.test.ts`（N01 入口导出与 E04 烟雾）与 `test/migrations.test.ts`（§6.2–§6.4 与 E14）。

## 授权上下文与研究对象服务（N03）

`src/persistence/` 与 `src/services/` 落实 N03 可信上下文校验、权限边界与研究对象持久化接线（复用既有 `anchor.ts`、`evidence.ts`、`dependencies.ts`、`snapshot.ts` 纯函数），并由 `src/index.ts` 公开再导出：

- `src/persistence/canonical-objects.ts` / `repositories.ts`：结构化不可变对象按 canonical JSON 写入 `content_object` 并核验 `object_state='visible'` 与 `sha256`；提供项目隔离的事务内 SQLite 读写仓库、预算实时聚合、任务操作/尝试持久化与来源 lineage 根链解析（A12）。
- `src/services/context.ts`：`RequestContext` 与 `WriteControl` 严格白名单校验（`additionalProperties: false`）、实时 `project.policy_epoch` 与 `grants` 核验、非模型管理入口保护，以及同步写命令的单事务幂等执行器（重放时复查当前读取与非删除权限）。
- `src/services/tasks.ts`：`registerValidationPolicy`、`addCorpusSourceVersion` / `removeCorpusSourceVersion`、`createResearchTask`（`research.create`）、`reviseResearchTask`（`research.revise`，同步递增受影响在途操作的 `lease_generation`，禁止取消关键问题地位）与 `inspectResearchTask`（`research.inspect`）。
- `src/services/evidence.ts`：`createEvidenceAnchorService`（`evidence.anchor.create`）、`proposeClaimService`（`claim.propose`，含 A14 修订与推断依赖）、`proposeEvidenceLinkService`（`evidence.link.propose`，含 A10 范围校验）、`registerReviewRecordService`（含拓扑序后代影响传播）、`addClaimDependencyService`（A13 DAG 环拒绝）与 `inspectClaimEvidenceSummary`（独立来源链计数）；同时 `src/evidence.ts` 的 `computeEpistemicStatus` 已按 [research-loop.md §9](../docs/contracts/research-loop.md#9-重大未处理冲突判定契约n02-冻结) 收敛复核权限阶梯与 `inference` 直接反驳判定。
- `src/services/snapshots.ts`：`sealSnapshotService`（`snapshot.seal`，使用 §6.3 规范十进制 `task_spec_revision`）、`revokeSnapshotService` 与 `inspectSnapshotService`（撤权/删除后立即返回 `ACCESS_REVOKED`，D09/E09）。

## 异步操作编排与单进程恢复（N04）

`src/services/operations.ts`、`src/services/runner.ts` 与 `src/operations.ts`（`*InTx` 原语）、`src/sources.ts`（`registerIngestedSourceInTx`）落实 [docs/contracts/research-loop.md §1–§5](../docs/contracts/research-loop.md) 的 T1/T2 边界、取消、预算、结果核对与单进程恢复：

- `src/services/operations.ts`：`inspectOperationService`（`operation.inspect`，如实返回六值状态与最新尝试摘要）、`acceptAsyncTaskOperation`（通用 T1 受理与重放鉴权）、`acceptSourceIngestService`（`source.ingest` T1，禁止任意本地路径与 `file://`）、`pauseResearchTaskService`、`cancelResearchTaskService`（`research.cancel`，原子递增 `control_revision` 与受影响操作 `lease_generation` 并保留已派发外部尝试的 `held_unknown` 占用）与 `resumeResearchTaskService`（`research.resume`，严格按 §4 判定外部结果未知与预算/墙钟条件）。
- `src/services/runner.ts`：`SingleProcessRunner` 基于独占锁文件与 OS 进程存活校验（绝不仅凭超时抢占）提供单进程调度权，串联 `claimAndMarkDispatched`（短事务登记 `operation_attempt`、预留预算与 `dispatched_at`；超预算或超墙钟截止时间原子暂停并抛 `BUDGET_EXHAUSTED`）、事务外执行与 `attachAttemptResultObject`、`markAttemptReconciling`（`RESULT_UNKNOWN` → `reconciling` + `held_unknown`）、`commitOperationResult`（T2 短事务原子校验 `policy_epoch` / `grants` / `lease_generation` / `spec_revision` / `control_revision` 并同事务落盘业务结果与检查点）、`reconcileOperationAttempt`（A24 唯一核对出口及已取消任务事后预算结算）、`recoverTaskOnRestart`（幂等重启判定）与 `executeSourceIngestOperation`（完整异步资料摄入流水线）。

对应测试文件：`test/services-n03.test.ts`、`test/services-n04.test.ts`（含 E04、E05-A/E05-B 真实子进程退出恢复、E06、E07、E12 与单进程锁排他）、`test/operations.test.ts` 新增 v2 用例及 `test/evidence.test.ts` 新增 §9 用例。

## 报告保存与受约束渲染（N05）

`src/report.ts`（N05 增强）、`src/render/markdown.ts`（`src/render/index.ts`）、`src/persistence/repositories.ts` 报告存储原语与 `src/services/reports.ts` 落实 [docs/contracts/research-loop.md §6.2.6 / §7.2 #10 / §9.4](../docs/contracts/research-loop.md) 与 [docs/contracts/report-nodes.md](../docs/contracts/report-nodes.md)，并由 `src/index.ts` 公开再导出：

- `src/report.ts`：新增 `validateReportTreeSchema` 严格运行时 Schema 校验；`validateReportTree` 对齐 N02 §9.4 `ConflictNode` 双形态（≥2 条不同结论，或 1 条 `disputed` 结论同时含 `supports` 与 `contradicts` 链接）及未声明表格列检查（`TABLE_COLUMN_INVALID`）；`buildCitationManifest` 确定性记录 `display_positions`。
- `src/render/markdown.ts`：纯函数受约束确定性 Markdown 渲染器（`renderReportTreeToMarkdown`、`MARKDOWN_RENDERER_BUILD`、`CITATION_SECTION_HEADING`）仅依据已登记结论/锚点/依赖/缺口渲染（含 `AnchorLocator` 三型定位、`ClaimScope` 适用范围与冲突节点独立来源链统计），对 HTML 与 Markdown 控制符（含 `[N]` 与 `|`）做安全转义；`verifyRenderedMarkdownArtifact` / `detectRawHtmlInMarkdown` / `extractUnescapedCitationNumbers` 核验防截断、零原始 HTML 与正文/引用清单编号精确一致（E11）。
- `src/services/reports.ts`：`composeReportService`（`report.compose`，要求 `sealed` 快照、实时 `policy_epoch`、任务规格修订与模板一致，事务外将 ReportTree / CitationManifest / 可选 Markdown 字节写入不可变 `content_object`，单短事务落盘 `report_revision(delivery_status='draft')`、`report_payload`、`citation_manifest_entry` 与检查点）；`renderReportArtifactService`（写一次 `artifact_object_id` 挂接与确定性重渲染核验，字节或构建不同禁止原地覆盖）；`inspectReportRevisionService`（重启后复查实时权限/撤权/删除与磁盘 SHA-256、可选确定性重渲染比对，缺失 `report_payload` 时显式拒绝 `missing_recovery_material`）。

对应测试文件：`test/services-n05.test.ts`（覆盖 E02、E08、E09/D09、E11、纯渲染器空引用边界与 E14 缺失恢复材料）、`test/report.test.ts` 新增 N05 用例及 `test/index.test.ts` 导出校验。

## 分层验证与受控交付（N06）

`src/types.ts`（收敛 `ValidationLayerResult` 为 `'passed' | 'failed' | 'not_run'` 并对齐 [validation-run.schema.json](../contracts/schemas/validation-run.schema.json)）、`src/persistence/repositories.ts` 验证与交付回执存储原语、`src/services/validation.ts` 与 `src/services/delivery.ts` 落实 [docs/contracts/research-loop.md §6.2.7 / §7.2 #11–#12 / §8 / §9](../docs/contracts/research-loop.md)，并由 `src/index.ts` 公开再导出：

- `src/services/validation.ts`：
  - `SemanticReviewProvider`（V2 语义复核可插拔适配入口；模型提供方产出 `method='human'` 一律拒绝 `model_cannot_claim_human_review`）；
  - `evaluateReportValidation`：事务外执行 V0–V4 全分层校验（V0 身份/归属/授权/非删除/DAG 无环/关键问题未被降级；V1 锚点码点切片与 `quote_sha256` 重算、版本链、CitationManifest 与渲染引用编号一致；V2 复核 `input_hash` 校验、§9 冲突与 A10 范围检查、`reviewed` 政策关键结论人工复核硬门槛及可选语义复核；V3 逐问题 `critical_question_coverage`、关键缺口、未呈现冲突与 A12 独立来源链折叠；V4 磁盘产物存在性、SHA-256、防截断、零原始 HTML 与确定性重渲染核验），精确计算冻结的 9 键 `input_hashes` 与 8 级短路 `delivery_eligibility`（`not_run` 绝不标 `passed`、`reviewed` 绝不降级、`exploratory` 永不 `complete`）；
  - `acceptReportValidateService`（`report.validate` T1 `async_accepted`，禁止切换弱政策）、`executeReportValidationOperation`（经 `SingleProcessRunner` 串联派发、预算、`RESULT_UNKNOWN → reconciling` 与 T2 原子落盘 `validation_run` / `validation_finding` 并回填 `report_revision`）与 `inspectValidationRunService`。
- `src/services/delivery.ts`：
  - `deliverReportService`（`report.deliver` T2 短事务，严格按 N02 §8.4 执行 12 步原子门禁：幂等重放实时复查权限与非删除状态、乐观修订与执行代次校验、9 键 `input_hashes` 精确比对防 `STALE_VALIDATION`、政策与人工复核二次核验、产物磁盘 SHA-256 与底层源非删除检查，同事务写入不可变 `delivery_receipt`、更新 `report_revision` 与 `task` 状态/控制修订并追加检查点；阶段稿不进 `Done`）；
  - `inspectDeliveryReceiptService`、`listDeliveryReceiptsService` 与 `readDeliveredArtifactService`（交付后再次读取强制实时鉴权与非删除核查，并附客户端召回边界声明 `DELIVERY_RECALL_BOUNDARY_NOTICE`）。

对应测试文件：`test/services-n06.test.ts`（覆盖 E03、E05-B、E08、E09/D09、E10、E11、A12、A16、N02 §9 冲突门禁、`RESULT_UNKNOWN` 与取消迟到提交防护）及 `test/index.test.ts` 导出校验。

## 有限资料词项检索与审计（N07）

`src/persistence/repositories.ts` 权限前过滤块查询与 `retrieval_record` 仓库原语，以及 `src/services/retrieval.ts` 落实 [docs/contracts/research-loop.md §6.2.8 / §7.2 #5 / §7.3](../docs/contracts/research-loop.md) 与 v0.2 §5.2–§5.3，并由 `src/index.ts` 公开再导出：

- `tokenizeForRetrieval` / `scoreDocumentBlocksLexically`：纯函数确定性中英混写词项分词与 BM25 打分（覆盖中文单字/双字术语、版本号、型号与数字单位，绝不改写原始 `DocumentBlock.text`；IDF 严格仅基于已授权候选块集合计算，消除无权语料评分侧信道）。
- `searchEvidenceService`（`evidence.search`）：先执行项目、任务与资料集/固定版本读权与 `object_state='visible'` 权限前过滤（不透明拒绝显式越权/跨项目/已删除 `source_version_ids` 或 `parse_revision_ids`），多解析修订默认选取最新修订（支持显式 `parse_revision_ids` 与任务固定修订）；展示与落盘前在短事务内再次核对实时 `policy_epoch`、授权与非删除状态，失效候选立即丢弃或返回 `ACCESS_REVOKED`；向不可变 `retrieval_record` 仅写入已授权的 `allowed_source_version_ids` 与候选 ID/评分（不存正文、不存无权候选），并在幂等重放时复查实时授权与非删除状态（E09）。
- `inspectRetrievalRecordService` / `listRetrievalRecordsService`：受控查询检索审计记录。

对应测试文件：`test/services-n07.test.ts`（覆盖 E02、E13、A03、E09/D09/A18/A20 权限前过滤/零 IDF 侧信道/展示前并发撤权/重放阻断，以及 Schema、上限与墙钟预算校验）及 `test/index.test.ts` 导出校验。

## G1 工程闭环验收测试（N08）

`test/integration/` 通过公共桶出口 `src/index.ts` 端到端串联资料摄入、词项检索、锚点/结论/复核/快照、报告编排与受约束 Markdown 渲染、V0–V4 分层验证、12 步受控交付、重启恢复与 `v1 → v2` 迁移，覆盖 [下一阶段实施方案 §10](../docs/planning/next-stage-research-loop-v0.1.md#10-可执行验收矩阵) 中的 E01–E14：

- `test/integration/fixtures/starter-comparison.ts`：严格对照 [公开模拟样例](../samples/STARTER.md) 与 [预期结果自检](../samples/expected-results.md) 的虚构资料夹具（组件甲 2.1 vs 组件乙 1.4，全部使用 `*.example.invalid` 虚构 URI 与模拟文本，不描述任何真实产品）。
- `test/integration/research-loop.test.ts`：覆盖 E01（重复导入、同 URI 更新、同字节新解析配置不改绑旧引用）、E02（完整闭环 3 次独立确定性重复与 `partial_with_key_gaps` 阶段交付）、E03（错 quote、越界/非法码点 span、跨项目 ID 零泄漏）、E04（全链路幂等重放与 `IDEMPOTENCY_CONFLICT`）、E08（规格/复核/报告树/产物字节变动触发 `STALE_VALIDATION` 或硬阻断）、E09（多语料前过滤零 IDF 侧信道、检索中并发撤权、交付后快照撤回与删源阻断）、E10（V2/V3 `not_run` 绝不标 `passed`、缺关键缺口阻断、`reviewed` 不降级）、E11（HTML/特殊字符安全转义、单字符锚点篡改 V1 阻断、产物删改 V4 阻断）与 E13（同源转载独立来源链折叠 A12、N02 §9.4 形态 2 冲突呈现、A10 版本范围失配拦截）。
- `test/integration/recovery.test.ts`：覆盖 E05 全部 3 个崩溃窗口的真实 OS 子进程退出恢复（T1 后派发前 `process.exit(41)`、派发后调用前 `process.exit(42)` 同时覆盖 `source.ingest` 与 `report.validate`、T2 交付提交后响应前 `process.exit(43)`）、E06（取消后旧代次迟到提交拒绝与事后预算结算）、E07（`source.ingest` 与 `report.validate` 外部 `RESULT_UNKNOWN → reconciling`）、E12（预算与墙钟耗尽、`held_unknown` 保留与修订追加预算恢复）及 E14（真实 v1 旧库备份、幂等迁移、5 类缺口扫描、缺失材料拒绝假装恢复与写 v2 后禁止回滚）。
- 完整执行记录、3 次连续复跑数据与检查边界见 [G1 工程闭环验收执行回执](../docs/planning/g1-acceptance-record-v0.1.md)。

边界说明：G1 工程闭环测试仅在所测虚构资料集、故障注入集与本机 Node/SQLite 环境下成立，不等于真实模型质量评测或完整本地助理运行。

## 单一聊天宿主与模型适配端口（N09）

`src/ports/` 落实 [单一聊天宿主与模型适配规范及能力核查记录](../docs/integration/host-adapter.md)（D-N03、E15、E16），并由 `src/index.ts` 公开再导出：

- `src/ports/model.ts`：
  - `ModelPort` 契约与零外部依赖的 `OpenAiCompatibleModelAdapter`（基于 Node 原生 `fetch` + `AbortController` + `X-Request-Id`/`X-Idempotency-Key`），对调用前预算耗尽与取消零外发拦截，对 4xx 明确失败与 408/429/5xx/TCP 断连/超时（`RESULT_UNKNOWN`）严格区分，维护 `getInvocationLedger()` 调用与错误账本，并提供 `reconcileInvocation(external_request_id)` 只读重连核对出口；
  - `createModelPortSemanticReviewer`：将 `ModelPort` 桥接为 N06 `SemanticReviewProvider`（`provider_kind='model'`），强制拦截伪造 `method='human'`（A16），并将非 JSON 输出安全降级为 `unavailable` / `V2='not_run'`。
- `src/ports/host.ts`：
  - `validateAssistantProfileStructure`、`loadAssistantProfileInFreshSession` 与 `PasteOnlyChatHostAdapter`（E15 降级路径）：支持新会话粘贴 JSON 加载与 8 项结构/跨字段校验，如实产出并存状态（`profile_ready` / `conversation_trial_passed` + `blocked_on_project_read` / `needs_runtime_binding`），绝不伪造 `runtime_configured` / `runtime_trial_passed` 或本地执行；
  - `ResearchCoreHostBridge`：对齐 OpenClaw `OpenClawPluginToolContext<2>`（支持 `assertInvocationCurrent` / `assertMemoryAudienceCurrent` 终检守卫、规避 OpenClaw `details` 顶层保留键冲突、`report.deliver` 原文直交 `source_reply`），仅从可信宿主身份与策略解析器构造 `RequestContext`、禁止 payload 上下文伪造与模型调用管理命令，并桥接宿主 `/stop`（`handleHostAbort`）至 `cancelResearchTaskService` + `SingleProcessRunner.notifyCancelled` + 在途 `AbortController`；
  - `HttpHostBridgeClient`：面向真实 HTTP 断连响应丢失（E16）的重连重放与错误记账客户端。

对应测试文件：`test/ports-n09.test.ts`（覆盖 E15、工具/权限/OpenClaw v2 守卫/A16、真实本机回环 HTTP `/stop` 取消与预算边界、E16-A 模型断连重连精确预算结算与 E16-B 宿主交付断连按原幂等键核对）及 `test/index.test.ts` 导出校验。

边界说明：本机环境未安装 `openclaw` 或 `ollama`，目标机真实 OpenClaw Gateway 插件包验证（`openclaw plugins validate`）与真实模型实测尚未执行。

## G2 评测脚手架与首用演练脚本（N10）

`test/e2e/` 提供面向 [下一阶段实施方案 §10](../docs/planning/next-stage-research-loop-v0.1.md#10-可执行验收矩阵) G2 验收与 E02/E10/E12/E15/E16 的可执行评测脚手架、统计器与首用演练入口：

- `test/e2e/g2-tasks.ts`：预固定的 15 项公开虚构评测任务集（阅读 5 项 `g2_read_01..05`、比较 5 项 `g2_cmp_01..05` 含组件甲 2.1 vs 组件乙 1.4、证据不足 5 项 `g2_insuff_01..05` 预期 `delivered_partial` + `Waiting`），全部使用 `*.example.invalid` 虚构 URI 与模拟文本。
- `test/e2e/g2-harness.ts`：`runSingleG2Task`、`runG2BenchmarkSuite`、`summarizeG2BenchmarkReport`（报告成功率、错误引用数、完整/阶段交付数、失败分类、调用量/token 与 45 次中位数/p95 耗时并附小样本限制说明；无真实提供者账单口径时拒绝编造单价；`local_stub_dry_run` 强制保持 `g2_acceptance_eligible = false`）、`aggregateHumanFactScores`（硬拒绝任何 `rater_kind !== 'human'` 模型自评，精确报告事实分母与多评委分歧率）与 `buildFirstRunUserTrialSummary`（严格排除 `is_simulated_demo: true` 公开模拟演示，仅统计真实首用者记录）。
- `test/e2e/first-run-script.mjs`：零依赖首用引导与配置加载 CLI（`node test/e2e/first-run-script.mjs --profile ../profiles/example.json --non-interactive`），校验 AssistantProfile 结构并如实输出 `profile_ready` / `needs_runtime_binding`（及 `--no-starter` 下的 `blocked_on_project_read`），绝不伪造 `runtime_configured` / `runtime_trial_passed`。
- `test/e2e/run-g2-live.mjs`：面向目标宿主机的 G2 评测与汇总 CLI（支持 `--mode local_stub_dry_run | live_real_model` 导出 `g2-runs.json`、`g2-summary.json`、人工逐事实评分空白模板与首用记录模板，以及 `--aggregate-only` 合并人工评分、真实首用者记录与真实账单口径；禁止命令行直接传明文 `--api-key`，仅支持 `--api-key-env <ENV>` 且零回显）。
- `test/e2e/g2-e2e.test.ts`：自动化端到端测试套件（被 `npm test` 自动纳入），覆盖 15×3 = 45 次本地回环桩完整干跑、E10/E12 负例失败归因与零错误交付、人工评分反自评与真实首用反演示替代、首用 CLI 真进程验证、E16 TCP 断连后核对精确结算，以及 `run-g2-live.mjs` 导出/聚合/防密钥泄漏检验。
- 预固定评分表、本机 45 次干跑实测统计与目标机 G2 正式验收前置清单见 [G2 评测方案、本机干跑回执与待测边界](../docs/planning/g2-acceptance-plan-and-record-v0.1.md)；配套薄 OpenClaw 插件包壳层见 [packages/openclaw-plugin/](../packages/openclaw-plugin/README.md)。

边界说明：本机 15×3 干跑运行于 `local_stub_dry_run`（本地回环 HTTP 桩），绝不等价于真实 OpenClaw 宿主、真实模型推理、人工逐事实评分或真实首用者试验结果；`PROJECT_MANIFEST.json` 的 `runtime_implemented` 与 `automatic_installation` 维持 `false`。
