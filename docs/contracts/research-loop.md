# N02 可恢复研究闭环与服务契约

本文定义 G1 研究闭环的任务与操作状态机、检查点、事务边界、重启判定（§1–§5），并冻结 N02 的内部持久化表与迁移规范（§6）、15 个服务接口逐项契约与错误映射（§7）、验证与交付门槛契约（§8）及重大未处理冲突判定契约（§9）。已完成步骤可查询，能确认安全的步骤可自动续跑，外部结果不明时进入「等待核对」并停止自动重试。G1 只允许一个执行进程持有调度权，使用公开模拟资料和可控外部调用替身验收。

**当前状态：N02 契约规范（尚未实现运行服务与迁移代码）。** 现有 P0 公共对象、接口命名与错误码语义保持不变；新增内部表、迁移脚本、验证与交付服务及故障用例（E05-A/B 等）属 N03–N08 待实现与待执行范围。[下一阶段方案](../planning/next-stage-research-loop-v0.1.md) · [N01–N10 任务表](../planning/next-stage-tasks-v0.1.csv) · [接口清单](interfaces.md) · [对象字典](object-dictionary.md) · [错误码](error-codes.md) · [报告节点](report-nodes.md)

## 1. 状态与转移

任务状态描述整次研究的进度，操作状态描述一个可追踪的业务步骤。一次任务可以包含多个操作，同一阶段也可以包含多个步骤。

| 事件或条件 | 任务状态 | 操作状态与写入要求 |
| --- | --- | --- |
| 规格和初始检查点已保存 | `Planned` | 等待首步获准执行 |
| 研究步骤受理、领取 | `Planned → Running`，后续研究步骤保持 `Running` | T1 登记 `accepted`，领取后在短事务内转为 `running` |
| 研究步骤提交成功 | 保持 `Running`，有后续步骤时继续调度 | `running → succeeded`，业务结果、回执与完成检查点一起提交 |
| 报告产物已保存，验证步骤受理 | `Running → Checking` | 验证使用独立操作。可修复的检查结果提交后，任务回到 `Running` |
| 缺输入、授权或指定的用户确认 | `Running/Checking → Waiting` | 记录等待原因并停止派发。条件补齐后重新鉴权，按检查点回到研究或验证阶段 |
| 预算耗尽或用户暂停 | `Running/Checking → Paused` | 停止派发。由用户显式恢复并通过授权、修订和预算检查后回到 `Running`，再按检查点进入相应阶段 |
| 外部结果不明 | `Running/Checking → Reconciling`，展示「等待核对」 | `running → reconciling`，记录 `RESULT_UNKNOWN` 并保留未结算占用。需要指定输入时，任务可以转为 `Waiting`，操作继续等待核对 |
| 已取得可信的外部核对结果 | 条件仍有效时回到对应的运行阶段，否则按阻塞原因或终态处理 | 核对路径可以将 `reconciling` 结为 `succeeded`、`failed` 或 `cancelled`。成功须按 T2 提交业务结果和回执。确认失败且政策与预算允许时，才登记新尝试 |
| 完整交付或阶段交付 | 完整交付进入 `Done`，阶段交付进入 `Waiting` 或 `Paused` | 交付回执与任务状态在同一事务提交。按新规格继续时，保留历史交付记录 |
| 不可恢复错误 | 活动任务进入 `Failed` | 已确认的操作失败保存回执和原因。允许重试的已知失败可在原操作下登记新尝试 |
| 用户取消 | 活动任务进入 `Cancelled` | 同一事务写入停止派发的任务状态、推进控制修订、提升受影响操作的 `generation` 并取消非终态操作。事务提交后通知执行者停止。已经派发且结果未知的尝试保留预算占用，后续只核对外部事实和费用 |

`Done`、`Failed`、`Cancelled` 为任务终态。继续研究时建立关联的新运行。取消或撤权后，迟到结果不可推进任务或交付。已经发生的外部动作及历史交付记录按实际发生情况保留，历史产物的再次读取仍需当前授权。[任务状态定义](../design/research-assistant-architecture-v0.2.md#64-交付政策)

## 2. 检查点与恢复依据

所有任务关联限定在同一 `project_id`。任务规格、已登记操作意图和业务结果保持不可变。检查点按任务追加，`checkpoint_revision` 递增。当前运行进度由当前规格最近的 `committed` 检查点，加上之后的受理、等待和尝试记录决定。规格变更后复用历史结果须重新核验，并在新规格的检查点明确引用。

### 2.1 记录与字段

| 记录 | 字段与含义 |
| --- | --- |
| `task_spec_revision` | `project_id`、`task_id`、`spec_revision`、`spec_object_id`、`spec_hash`、`created_at`。不可变规格保存目标、稳定问题 ID 及关键性、授权资料范围和精确版本约束、时点、验证政策引用、输出模板及预算。 |
| `task_checkpoint` | `project_id`、`task_id`、`checkpoint_revision`、`stage`、`step_id`、`kind`、`input_spec_revision`、`control_revision`、`policy_epoch`、可空 `operation_id`、`output_refs`、可空 `reason_code`、`created_at`。任务级检查点可省略操作 ID。 |
| `task_operation` | `project_id`、`task_id`、`operation_id`、`step_id`、`input_spec_revision`、精确输入对象引用、`intent_schema_version`、`intent_object_id`、`intent_hash`。每个操作只属于一个任务。意图只存恢复所需的已校验业务参数和引用。 |
| `operation_attempt` | 以 `project_id`、`operation_id`、`attempt` 标识。保存 `generation`、本次获准执行的 `control_revision` 和 `policy_epoch`、请求指纹、可空的派发登记时间和外部请求标识、可空的可核验结果引用、预算预留与结算状态。每次重试追加尝试记录。 |

- `stage` 表达业务阶段，例如资料摄入、检索、证据登记、封存、报告生成、验证或交付。`step_id` 在同一任务规格内稳定，用于区分同一阶段中的步骤，例如对两份资料分别摄入。
- `kind=accepted` 表示一步已受理，`kind=committed` 表示结果已提交，`kind=blocked` 记录暂停、等待、核对或失败的原因。只有 `committed` 推进已完成位置。检查点中的 `output_refs` 指向已提交的不可变业务对象。
- `spec_revision` 固定本次工作的目标和输入范围，`control_revision` 校验运行控制，`policy_epoch` 校验当前授权，`generation` 校验当前可提交的执行代次。显式恢复后，服务可重新授权未派发且输入仍有效的操作，并在新尝试记录中绑定当前控制修订。历史受理记录保持原值。
- 预算可在检查点展示快照。恢复和派发以持久化尝试的结算值与未结算占用为准，并检查持久化的墙钟截止时间。结果不明的占用继续计入预算。
- 缺完整规格、最小意图或所需正文对象的旧记录标记为「缺少恢复材料」。哈希用于核验现存内容。历史记录可按权限查询，结果不明的旧外部动作等待核对。

### 2.2 报告与回执

报告步骤保留不可变的 ReportTree、引用清单和 Markdown 对象引用，验证回执绑定准确的报告修订、验证输入与政策版本。交付回执记录 `delivery_id`、`report_revision_id`、`validation_run_id`、`artifact_hash`、`policy_epoch`、`control_revision` 和 `created_at`，并由原操作回执关联到该交付。受控产物引用在读取时再次鉴权。交付回执证明交付决策已提交，网络响应是否送达由宿主另行观察。

## 3. T1、派发登记和 T2

| 写入边界 | 进入条件 | 原子写入及事务外行为 |
| --- | --- | --- |
| **T1 受理** | 验证可信上下文与当前权限。访问旧结果须通过当前读取权限检查。同键同语义复用原操作，同键异语义返回 `IDEMPOTENCY_CONFLICT`。只有新命令检查预期规格与控制修订 | 同一短事务登记 `operation=accepted`、`task_operation`、受理检查点及必要的任务状态。命中旧操作时保持原回执和结果 ID |
| **领取与派发登记** | 确认单执行进程拥有独占调度权，重新读取操作状态、输入修订、当前授权与预算 | 同一短事务登记新尝试、确定有效 `generation` 和 `attempt`、预留所需预算、推进到 `running`。外部调用在该事务中登记「可能已派发」标记，事务提交后才能调用。解析、模型调用、验证计算与渲染在写事务外运行 |
| **T2 结果提交** | 同一短事务内核对任务状态、规格、控制修订、当前策略纪元与授权，以及本次尝试的 `generation` 和 `attempt`。同时核对输入身份与结果引用。交付还须核对精确的验证输入、产物哈希及删除或撤回状态 | 成功时原子提交业务结果引用、操作状态与回执、预算结算、完成检查点及任务状态。交付同时登记 `delivery_receipt`。提交条件不满足时整笔回滚。只有在不可变结果对象可读且身份已核验后，T2 才能提交对它的引用 |

派发标记的含义是调用**可能已发出**。进程退出可能发生在登记提交后、调用之前。能取得可信外部响应时，可以先保存与原请求和尝试绑定的结果对象，供 T2 和重启恢复核验。外部结果仍不明时，用短事务登记 `reconciling` 和阻塞检查点，保留该尝试的预算占用。

已确认失败且通过提交条件检查时，T2 保存失败回执和相应预算结算。任务若因此阻塞，则追加阻塞检查点。已完成位置只随成功提交推进。

独占调度权在进程失去所有权后才能转交。恢复接管已运行的操作时，确认原执行者已退出，再显式推进该操作的 `generation`。现有 `claimLease` 只增加 `attempt`。核对到旧尝试的可信结果时，新执行者可以按当前权限和提交条件接纳该结果，旧执行者持有的代次无权提交。任务已取消时，后续核对只用于结算或审计。[现有操作实现](../../research-core/src/operations.ts) · [服务写入规则](interfaces.md#12-幂等修订与异步)

## 4. 重启判定

重启先确认独占执行权，读取任务状态、当前规格和策略，再判断进度。先处理取消、暂停、等待和权限变化。查询回执遵循当前读取权限，续跑还须满足当前规格、控制与预算。授权撤回或验证过期按现有错误码返回 `ACCESS_REVOKED` 或 `STALE_VALIDATION`。

| 已落盘的事实 | 判定 | 恢复动作 |
| --- | --- | --- |
| T1 尚未提交 | 未受理 | 调用方可用原幂等键重新发起 |
| 已有 T2 提交的操作或交付回执 | 查回执 | 通过原幂等键、操作 ID 或交付 ID 查同一结果，已提交步骤无需再次执行 |
| 已受理，外部派发标记尚未登记 | 续跑 | 凭原操作和持久化意图重新检查授权、修订和预算，登记有效尝试后派发 |
| 确定性步骤中断，固定输入与执行版本仍可核验 | 续跑 | 复用已核验且绑定原输入的产物，或按固定输入重算，再完成 T2 |
| 已登记外部派发，并有可核验的结果对象或经可信查询确认的结果 | 继续提交 | 核对原请求、尝试与结果身份，通过当前 T2 检查后提交。已确认为失败的尝试按失败规则结算 |
| 已登记外部派发，缺少可信结果 | 等待核对 | 进入或保持 `reconciling`。存在可用外部请求标识时可只读查询。结果未知期间停止自动重试，预算占用保留 |
| 旧记录缺少完整规格、操作意图或所需内容对象 | 缺少恢复材料 | 返回目前可读的历史记录和缺失原因。补齐所需材料或建立关联的新运行后再继续 |

## 5. G1 故障注入验收

以下是现有 E05 的两个具体验收用例。派发用例同时覆盖 E07 的结果未知与 E12 的未结算占用。每个用例从独立的 SQLite 测试库和公开模拟资料开始，在指定提交点后终止执行进程，再由新进程打开同一数据库及对象存储。用例须记录操作 ID、尝试号、检查点修订、回执 ID、外部调用次数及预算变化，状态均为待执行。[验收矩阵](../planning/next-stage-research-loop-v0.1.md#10-可执行验收矩阵)

### E05-A 派发登记提交后、外部调用前退出

**前置条件**。准备有效授权及足够预算，将一个可产生外部副作用的步骤受理为操作 O。外部替身可记录收到的调用，恢复服务在本用例中无法取得任何可确认结果的外部回执。

**注入与恢复**。提交派发登记，确认 O 已有 `running` 尝试、派发标记和一笔预算预留。在真正调用外部替身之前终止进程。随后重启并恢复同一任务，再重复一次重启检查。

**通过条件**

- 两次恢复都指向原操作 O，任务为 `Reconciling` 并显示「等待核对」，操作状态为 `reconciling`，记录 `RESULT_UNKNOWN`。
- 注入时外部替身收到的调用数为 0，两个恢复周期结束后仍为 0。恢复服务仅凭持久化派发标记把结果视为未知。
- 原尝试的未结算预算保留一次，额度未释放且未新增预留。没有业务结果、成功回执或推进该步骤的 `committed` 检查点。

### E05-B T2 提交后、首次响应前退出

**前置条件**。使用公开样例生成已有精确验证回执的报告，准备当前仍有效的授权、控制修订和幂等键 K。以完整交付作为被测步骤，记录测试前的业务对象数、回执数和预算。

**注入与恢复**。用 K 执行交付，在 T2 提交已确认、尚未向调用方写出响应时终止进程。重启后用相同请求和 K 重发原交付命令两次，再查询操作状态和读取报告。

**通过条件**

- 两次请求都指向同一操作 ID、交付 ID、报告修订和验证回执。完整交付对应的任务状态为 `Done`，同一业务步骤有且仅有一个完成检查点。
- 初次 T2 增加一条交付回执，关联的产物可读取且哈希一致。重启重放前后业务对象和回执计数相同，重放未新增交付、渲染调用、外部调用或预算记账。
- 测试记录同时证明首次响应写出的字节数为 0，以及重启后调用方可查询到已提交的结果。已提交回执的重放仍经过当前读取权限检查。

---

## 6. 内部持久化表结构、映射与迁移规范（v1 → v2）

本节在现有 [schema.ts](../../research-core/src/schema.ts)（`SCHEMA_VERSION = '1'`）的 23 个业务对象表之上，冻结 N02 新增的内部持久化表、映射规范与 `v1 → v2` 迁移约束。所有既有 v1 表结构保持零破坏性兼容。

### 6.1 公共建模约定

- **组合主键与组合外键**：全部新增项目范围表以 `project_id` 为复合主键首列，跨表引用一律使用 `(project_id, ...)` 组合外键，默认 `ON DELETE NO ACTION`（不靠级联静默抹去历史记录）。
- **内容对象复用与 canonical 字节一致**：结构化不可变对象（任务规格、操作意图、报告树、引用清单、验证政策、尝试结果）一律先以 [canonical.ts](../../research-core/src/canonical.ts) 的 `canonicalJsonStringify` 序列化为 UTF-8 字节，再经 `putContentObject`（先写临时对象、复核 hash 与大小、再标记 `visible`）存入 `content_object`。因此：
  - `content_object.sha256` 严格等于对象的 `stableHash(...)`（即 `spec_hash`、`intent_hash`、`tree_hash`、`citation_manifest_hash`、`policy_hash`、`result_hash`）。
  - 任何持久化表引用的 `*_object_id` 在提交时必须满足 `content_object.object_state = 'visible'`；禁止提交指向 `'temporary'` 的引用；若事后变为 `'deleted'`，读取与交付一律按 `ACCESS_REVOKED` 拒绝。
  - 推荐 `media_type` 约定：`application/vnd.pra.task-spec+json`、`application/vnd.pra.operation-intent+json`、`application/vnd.pra.report-tree+json`、`application/vnd.pra.citation-manifest+json`、`application/vnd.pra.validation-policy+json`、`application/vnd.pra.attempt-result+json`、渲染产物 `text/markdown; charset=utf-8`。因 `content_object` 按 `(project_id, sha256)` 项目内去重，对象的业务类型以引用列及读取时 Schema 校验为准，不单凭 `media_type` 判断。
- **不透明 ID 前缀约定**：延续既有前缀（`prj_`、`cor_`、`src_`、`acq_`、`obj_`、`sv_`、`parse_`、`block_`、`anc_`、`clm_`、`cr_`、`elr_`、`rev_`、`dep_`、`snap_`、`rr_`、`vr_`、`vf_`、`op_`），v2 新增宿主/服务生成前缀：`task_`（Task）、`vpol_`（ValidationPolicyRevision）、`del_`（DeliveryReceipt）、`ret_`（RetrievalRecord）。
- **时间戳**：所有 `*_at` 列为 ISO-8601 UTC 字符串，按 `assertIso8601Timestamp` 校验。

### 6.2 新增内部表完整列、约束与触发器

以下按外键依赖拓扑顺序给出 7 张核心恢复/回执表，以及支撑 N03/N07 的 2 张最小配套表（`corpus_member`、`retrieval_record`）。

#### 6.2.1 `validation_policy_revision`（不可变验证政策登记表）

| 列名 | SQLite 类型 | 可空 | 约束与说明 |
| --- | --- | --- | --- |
| `project_id` | `TEXT` | 否 | 所属项目 |
| `validation_policy_id` | `TEXT` | 否 | 不可变政策 ID（`vpol_*`）；一个 ID 仅对应一份政策 |
| `policy` | `TEXT` | 否 | `CHECK (policy IN ('exploratory','standard','reviewed'))` |
| `policy_object_id` | `TEXT` | 否 | `ValidationPolicySpec` canonical JSON 对应的 `content_object` |
| `policy_hash` | `TEXT` | 否 | `CHECK (length(policy_hash) = 64)`，等于 `stableHash(ValidationPolicySpec)` 与 `content_object.sha256` |
| `validator_build` | `TEXT` | 否 | `CHECK (length(validator_build) > 0)`，政策冻结所对应的验证器/规则集构建标识 |
| `created_at` | `TEXT` | 否 | ISO-8601 UTC |

- **主键与外键**：`PRIMARY KEY (project_id, validation_policy_id)`；`FOREIGN KEY (project_id) REFERENCES project (project_id)`；`FOREIGN KEY (project_id, policy_object_id) REFERENCES content_object (project_id, object_id)`。
- **不可变触发器**：`trg_validation_policy_revision_immutable`（`BEFORE UPDATE OF policy, policy_object_id, policy_hash, validator_build, created_at` → `RAISE(ABORT)`）。

#### 6.2.2 `task_spec_revision`（不可变任务规格修订表）

| 列名 | SQLite 类型 | 可空 | 约束与说明 |
| --- | --- | --- | --- |
| `project_id` | `TEXT` | 否 | 所属项目 |
| `task_id` | `TEXT` | 否 | 所属任务 |
| `spec_revision` | `INTEGER` | 否 | `CHECK (spec_revision >= 0)`；`research.create` 创建的 v2 任务从 `1` 起严格递增，`task.spec_revision` 指向当前最新值 |
| `spec_object_id` | `TEXT` | 否 | `TaskSpec` canonical JSON 对应的 `content_object`（结构见 [task-spec.schema.json](../../contracts/schemas/task-spec.schema.json)） |
| `spec_hash` | `TEXT` | 否 | `CHECK (length(spec_hash) = 64)`，等于 `stableHash(TaskSpec)` 与 `content_object.sha256` |
| `validation_policy_id` | `TEXT` | 否 | 镜像 `TaskSpec.validation_policy_id`，必须指向已登记不可变政策 |
| `deadline_at` | `TEXT` | 是 | 镜像 `TaskSpec.budget.deadline_at`（ISO-8601 UTC），便于重启与派发快速核对墙钟截止时间 |
| `created_at` | `TEXT` | 否 | ISO-8601 UTC |

- **主键与外键**：`PRIMARY KEY (project_id, task_id, spec_revision)`；`FOREIGN KEY (project_id, task_id) REFERENCES task (project_id, task_id)`；`FOREIGN KEY (project_id, spec_object_id) REFERENCES content_object (project_id, object_id)`；`FOREIGN KEY (project_id, validation_policy_id) REFERENCES validation_policy_revision (project_id, validation_policy_id)`。
- **不可变触发器**：`trg_task_spec_revision_immutable`（`BEFORE UPDATE OF spec_object_id, spec_hash, validation_policy_id, deadline_at, created_at` → `RAISE(ABORT)`）。

#### 6.2.3 `task_operation`（任务与操作归属及持久化意图）

| 列名 | SQLite 类型 | 可空 | 约束与说明 |
| --- | --- | --- | --- |
| `project_id` | `TEXT` | 否 | 所属项目 |
| `operation_id` | `TEXT` | 否 | 对应 `operation.operation_id`；主键保证同一操作只属于一个任务 |
| `task_id` | `TEXT` | 否 | 所属任务 |
| `step_id` | `TEXT` | 否 | `CHECK (length(step_id) > 0)`，同一 `(task_id, input_spec_revision)` 内稳定步骤标识 |
| `stage` | `TEXT` | 否 | `CHECK (stage IN ('plan','ingest','search','evidence','snapshot','compose','validate','deliver','control'))` |
| `input_spec_revision` | `INTEGER` | 否 | `CHECK (input_spec_revision >= 0)`，登记操作时绑定的任务规格修订 |
| `input_refs` | `TEXT` | 否 | canonical JSON 对象：本步精确依赖的不可变输入对象 ID 集合（如 `source_version_ids`、`snapshot_id`、`report_revision_id`、`validation_run_id`） |
| `intent_schema_version` | `TEXT` | 否 | `CHECK (length(intent_schema_version) > 0)`，当前 `'1.0'` |
| `intent_object_id` | `TEXT` | 否 | 剥离传输噪声、完成受控引用解析后的最小已校验意图 JSON 对应的 `content_object`（严禁含凭据、完整提示词或任意本地路径） |
| `intent_hash` | `TEXT` | 否 | `CHECK (length(intent_hash) = 64)`，服务强制不变量：`task_operation.intent_hash = operation.intent_hash = content_object(intent_object_id).sha256` |
| `created_at` | `TEXT` | 否 | ISO-8601 UTC |

- **主键、外键与索引**：`PRIMARY KEY (project_id, operation_id)`；`FOREIGN KEY (project_id, operation_id) REFERENCES operation (project_id, operation_id)`；`FOREIGN KEY (project_id, task_id) REFERENCES task (project_id, task_id)`；`FOREIGN KEY (project_id, task_id, input_spec_revision) REFERENCES task_spec_revision (project_id, task_id, spec_revision)`；`FOREIGN KEY (project_id, intent_object_id) REFERENCES content_object (project_id, object_id)`；索引 `idx_task_operation_task (project_id, task_id, input_spec_revision, step_id)`。
- **不可变触发器**：`trg_task_operation_immutable`（`BEFORE UPDATE OF task_id, step_id, stage, input_spec_revision, input_refs, intent_schema_version, intent_object_id, intent_hash, created_at` → `RAISE(ABORT)`）。

#### 6.2.4 `operation_attempt`（尝试、派发标记、核对与预算台账）

| 列名 | SQLite 类型 | 可空 | 约束与说明 |
| --- | --- | --- | --- |
| `project_id` | `TEXT` | 否 | 所属项目 |
| `operation_id` | `TEXT` | 否 | 所属操作 |
| `attempt` | `INTEGER` | 否 | `CHECK (attempt >= 1)`，与 `operation.attempt` 一一对应，每次重试追加新行 |
| `generation` | `INTEGER` | 否 | `CHECK (generation >= 0)`，领取时绑定的 `operation.lease_generation` |
| `control_revision` | `INTEGER` | 否 | `CHECK (control_revision >= 0)`，获准执行时的 `task.control_revision` |
| `policy_epoch` | `TEXT` | 否 | `CHECK (length(policy_epoch) > 0)`，获准执行时的 `project.policy_epoch` |
| `request_fingerprint` | `TEXT` | 否 | `CHECK (length(request_fingerprint) = 64)`，等于 `stableHash({ project_id, operation_id, attempt, generation, intent_hash })` |
| `side_effect_class` | `TEXT` | 否 | `CHECK (side_effect_class IN ('deterministic','external_side_effect'))` |
| `dispatched_at` | `TEXT` | 是 | ISO-8601 UTC；非空即「可能已派发」持久化标记，须在事务提交后再调用外部动作；一旦非空不可清空或改写 |
| `external_request_id` | `TEXT` | 是 | 外部提供者/宿主可用于只读核对的请求标识 |
| `result_object_id` | `TEXT` | 是 | 外部或计算产出的可核验结果对象 `content_object`（须与 `request_fingerprint` 绑定） |
| `result_hash` | `TEXT` | 是 | `CHECK (result_hash IS NULL OR length(result_hash) = 64)`，非空时等于 `content_object(result_object_id).sha256` |
| `budget_reserved` | `TEXT` | 否 | canonical JSON：`{"model_calls":int,"input_tokens":int,"output_tokens":int,"source_count":int,"source_bytes":int}`（均为非负整数） |
| `budget_settled` | `TEXT` | 是 | canonical JSON，同结构；实际结算值，`budget_state='settled'` 时非空 |
| `budget_state` | `TEXT` | 否 | `CHECK (budget_state IN ('reserved','settled','released','held_unknown'))` |
| `status` | `TEXT` | 否 | `CHECK (status IN ('running','succeeded','failed','reconciling','cancelled'))` |
| `note` | `TEXT` | 是 | 诊断备注（不含凭据、路径或无权正文；承接 `markRunning`/`markReconciling` 的 `note`） |
| `created_at` | `TEXT` | 否 | ISO-8601 UTC |
| `updated_at` | `TEXT` | 否 | ISO-8601 UTC |

- **主键、约束、外键与索引**：
  - `PRIMARY KEY (project_id, operation_id, attempt)`
  - `CHECK ((result_object_id IS NULL AND result_hash IS NULL) OR (result_object_id IS NOT NULL AND result_hash IS NOT NULL))`
  - `CHECK (budget_state <> 'settled' OR budget_settled IS NOT NULL)`
  - `FOREIGN KEY (project_id, operation_id) REFERENCES operation (project_id, operation_id)`
  - `FOREIGN KEY (project_id, result_object_id) REFERENCES content_object (project_id, object_id)`
  - 索引 `idx_operation_attempt_status (project_id, operation_id, status)`、`idx_operation_attempt_budget (project_id, operation_id, budget_state)`。
- **不可变与写一次触发器**：
  - `trg_operation_attempt_immutable_identity`（`BEFORE UPDATE OF generation, control_revision, policy_epoch, request_fingerprint, side_effect_class, budget_reserved, created_at` → `RAISE(ABORT)`）。
  - `trg_operation_attempt_dispatched_once`（`BEFORE UPDATE OF dispatched_at WHEN OLD.dispatched_at IS NOT NULL AND NEW.dispatched_at IS NOT OLD.dispatched_at` → `RAISE(ABORT)`，确保派发标记一经落盘永不被抹除）。

#### 6.2.5 `task_checkpoint`（任务检查点追加日志）

| 列名 | SQLite 类型 | 可空 | 约束与说明 |
| --- | --- | --- | --- |
| `project_id` | `TEXT` | 否 | 所属项目 |
| `task_id` | `TEXT` | 否 | 所属任务 |
| `checkpoint_revision` | `INTEGER` | 否 | `CHECK (checkpoint_revision >= 1)`，按 `(project_id, task_id)` 严格单调递增 |
| `stage` | `TEXT` | 否 | `CHECK (stage IN ('plan','ingest','search','evidence','snapshot','compose','validate','deliver','control'))` |
| `step_id` | `TEXT` | 否 | `CHECK (length(step_id) > 0)`；任务级事件使用 `task:plan` / `task:control`，步骤级与 `task_operation.step_id` 一致 |
| `kind` | `TEXT` | 否 | `CHECK (kind IN ('accepted','committed','blocked'))`；仅 `committed` 推进已完成位置 |
| `input_spec_revision` | `INTEGER` | 否 | `CHECK (input_spec_revision >= 0)` |
| `control_revision` | `INTEGER` | 否 | `CHECK (control_revision >= 0)` |
| `policy_epoch` | `TEXT` | 否 | `CHECK (length(policy_epoch) > 0)` |
| `operation_id` | `TEXT` | 是 | 步骤级检查点必填；任务级事件可为空 |
| `output_refs` | `TEXT` | 否 | 默认 `'{}'`；canonical JSON 对象，指向已提交的不可变业务对象 ID |
| `budget_snapshot` | `TEXT` | 是 | canonical JSON 展示快照（累计已结算 + 未结算占用）；恢复与派发以 `operation_attempt` 汇总为准 |
| `reason_code` | `TEXT` | 是 | `kind='blocked'` 时必填（既有错误码或 `USER_PAUSED` / `USER_CANCELLED` / `WAITING_INPUT` / `WAITING_APPROVAL` / `PARTIAL_DELIVERED`） |
| `created_at` | `TEXT` | 否 | ISO-8601 UTC |

- **主键、约束、外键与索引**：
  - `PRIMARY KEY (project_id, task_id, checkpoint_revision)`
  - `CHECK (kind <> 'blocked' OR (reason_code IS NOT NULL AND length(reason_code) > 0))`
  - `FOREIGN KEY (project_id, task_id) REFERENCES task (project_id, task_id)`
  - `FOREIGN KEY (project_id, task_id, input_spec_revision) REFERENCES task_spec_revision (project_id, task_id, spec_revision)`
  - `FOREIGN KEY (project_id, operation_id) REFERENCES operation (project_id, operation_id)`（`operation_id IS NULL` 时 SQLite 跳过外键检查）
  - 索引 `idx_task_checkpoint_lookup (project_id, task_id, input_spec_revision, kind, checkpoint_revision DESC)`。
- **不可变触发器**：`trg_task_checkpoint_immutable`（`BEFORE UPDATE` 全部非主键列 → `RAISE(ABORT)`，只追加不修改）。

#### 6.2.6 `report_payload`（报告正文对象绑定表）

| 列名 | SQLite 类型 | 可空 | 约束与说明 |
| --- | --- | --- | --- |
| `project_id` | `TEXT` | 否 | 所属项目 |
| `report_revision_id` | `TEXT` | 否 | 对应 `report_revision.report_revision_id` |
| `tree_object_id` | `TEXT` | 否 | `ReportTree` canonical JSON 对应 `content_object`，`sha256 = report_revision.tree_hash` |
| `citation_object_id` | `TEXT` | 否 | `CitationManifest` canonical JSON 对应 `content_object`，`sha256 = report_revision.citation_manifest_hash` |
| `artifact_object_id` | `TEXT` | 是 | 渲染产物（G1 为 Markdown UTF-8 字节）对应 `content_object`，`sha256 = report_revision.artifact_hash`；渲染前可为空，V4 与交付时必需 |
| `renderer_build` | `TEXT` | 是 | 渲染器构建标识（如 `md-renderer@1.0.0`）；与 `artifact_object_id` 同为空或同为非空 |
| `created_at` | `TEXT` | 否 | ISO-8601 UTC |
| `artifact_attached_at` | `TEXT` | 是 | 产物挂接时刻（ISO-8601 UTC）；与 `artifact_object_id` 同为空或同为非空 |

- **主键、约束与外键**：
  - `PRIMARY KEY (project_id, report_revision_id)`
  - `CHECK ((artifact_object_id IS NULL AND renderer_build IS NULL AND artifact_attached_at IS NULL) OR (artifact_object_id IS NOT NULL AND renderer_build IS NOT NULL AND length(renderer_build) > 0 AND artifact_attached_at IS NOT NULL))`
  - `FOREIGN KEY (project_id, report_revision_id) REFERENCES report_revision (project_id, report_revision_id)`
  - `FOREIGN KEY (project_id, tree_object_id) REFERENCES content_object (project_id, object_id)`
  - `FOREIGN KEY (project_id, citation_object_id) REFERENCES content_object (project_id, object_id)`
  - `FOREIGN KEY (project_id, artifact_object_id) REFERENCES content_object (project_id, object_id)`
- **不可变与写一次触发器**：
  - `trg_report_payload_immutable_core`（`BEFORE UPDATE OF tree_object_id, citation_object_id, created_at` → `RAISE(ABORT)`）。
  - `trg_report_payload_artifact_write_once`（`BEFORE UPDATE OF artifact_object_id, renderer_build, artifact_attached_at WHEN OLD.artifact_object_id IS NOT NULL` → `RAISE(ABORT)`；重渲染产生不同字节时必须建立新 `ReportRevision`）。

#### 6.2.7 `delivery_receipt`（交付决策回执台账）

| 列名 | SQLite 类型 | 可空 | 约束与说明 |
| --- | --- | --- | --- |
| `project_id` | `TEXT` | 否 | 所属项目 |
| `delivery_id` | `TEXT` | 否 | 宿主/服务生成（`del_*`） |
| `task_id` | `TEXT` | 否 | 所属任务 |
| `spec_revision` | `INTEGER` | 否 | `CHECK (spec_revision >= 0)`，交付绑定的规格修订 |
| `operation_id` | `TEXT` | 否 | 执行本次 `report.deliver` 的操作 ID（支撑 E05-B 响应丢失后幂等查询） |
| `report_revision_id` | `TEXT` | 否 | 被交付的报告修订 |
| `validation_run_id` | `TEXT` | 否 | 通过门禁的验证运行记录 |
| `delivery_status` | `TEXT` | 否 | `CHECK (delivery_status IN ('delivered_complete','delivered_partial'))` |
| `review_level` | `TEXT` | 否 | `CHECK (review_level IN ('model_assisted','human_reviewed_scoped'))` |
| `artifact_object_id` | `TEXT` | 否 | 交付时锁定的不可变产物对象 ID |
| `artifact_hash` | `TEXT` | 否 | `CHECK (length(artifact_hash) = 64)`，等于 `report_revision.artifact_hash` 与 `content_object.sha256` |
| `policy_epoch` | `TEXT` | 否 | `CHECK (length(policy_epoch) > 0)`，交付瞬间核对通过的 `project.policy_epoch` |
| `control_revision` | `INTEGER` | 否 | `CHECK (control_revision >= 0)`，交付前核对通过的 `task.control_revision` |
| `created_at` | `TEXT` | 否 | ISO-8601 UTC |

- **主键、唯一键、外键与索引**：
  - `PRIMARY KEY (project_id, delivery_id)`
  - `UNIQUE (project_id, operation_id)`（单次交付操作至多产生一条交付回执）
  - `FOREIGN KEY (project_id, task_id) REFERENCES task (project_id, task_id)`
  - `FOREIGN KEY (project_id, task_id, spec_revision) REFERENCES task_spec_revision (project_id, task_id, spec_revision)`
  - `FOREIGN KEY (project_id, operation_id) REFERENCES operation (project_id, operation_id)`
  - `FOREIGN KEY (project_id, report_revision_id) REFERENCES report_revision (project_id, report_revision_id)`
  - `FOREIGN KEY (project_id, validation_run_id) REFERENCES validation_run (project_id, validation_run_id)`
  - `FOREIGN KEY (project_id, artifact_object_id) REFERENCES content_object (project_id, object_id)`
  - 索引 `idx_delivery_receipt_task (project_id, task_id, created_at DESC)`。
- **不可变触发器**：`trg_delivery_receipt_immutable`（`BEFORE UPDATE` 全部非主键列 → `RAISE(ABORT)`）。

#### 6.2.8 N03/N07 最小配套表（纳入同一 `v2` 迁移）

1. **`corpus_member`**（资料集成员关系，支撑 `corpus.revision` 与任务资料范围解析）：
   - 列：`project_id TEXT NOT NULL`、`corpus_id TEXT NOT NULL`、`source_version_id TEXT NOT NULL`、`added_in_revision INTEGER NOT NULL CHECK (added_in_revision >= 1)`、`removed_in_revision INTEGER CHECK (removed_in_revision IS NULL OR removed_in_revision > added_in_revision)`、`created_at TEXT NOT NULL`。
   - 主键与外键：`PRIMARY KEY (project_id, corpus_id, source_version_id, added_in_revision)`；`FOREIGN KEY (project_id, corpus_id) REFERENCES corpus (project_id, corpus_id)`；`FOREIGN KEY (project_id, source_version_id) REFERENCES source_version (project_id, source_version_id)`。
   - 索引：`idx_corpus_member_active (project_id, corpus_id, removed_in_revision)`。
2. **`retrieval_record`**（检索审计记录，支撑 N07 `evidence.search`）：
   - 列：`project_id TEXT NOT NULL`、`retrieval_id TEXT NOT NULL`（`ret_*`）、`task_id TEXT NOT NULL`、`question_id TEXT NOT NULL`、`spec_revision INTEGER NOT NULL CHECK (spec_revision >= 0)`、`query TEXT NOT NULL`、`retrieval_config_version TEXT NOT NULL`、`allowed_source_version_ids TEXT NOT NULL`（排序后 JSON 数组）、`candidate_results TEXT NOT NULL`（canonical JSON 数组，每项含 `block_id`、`source_version_id`、`parse_revision_id`、`score`，**不存无权候选、不存正文**）、`policy_epoch TEXT NOT NULL`、`created_at TEXT NOT NULL`。
   - 主键与外键：`PRIMARY KEY (project_id, retrieval_id)`；`FOREIGN KEY (project_id, task_id) REFERENCES task (project_id, task_id)`；`FOREIGN KEY (project_id, task_id, spec_revision) REFERENCES task_spec_revision (project_id, task_id, spec_revision)`。
   - 不可变触发器：`trg_retrieval_record_immutable`（`BEFORE UPDATE` 全部非主键列 → `RAISE(ABORT)`）。

### 6.3 `task.spec_revision` 与快照文本修订的规范映射

`task.spec_revision`（及 `task_spec_revision.spec_revision`）为 SQLite `INTEGER`，而 `research_snapshot.task_spec_revision`（见 [schema.ts](../../research-core/src/schema.ts#L356) 与 [types.ts](../../research-core/src/types.ts#L181)）为 `TEXT`。存储映射层必须执行唯一规范十进制映射，**禁止 SQL 隐式类型转换比较**：

| 规则 | 规范定义 |
| --- | --- |
| 合法整数域 | `Number.isSafeInteger(n) && n >= 0`（`0 ≤ n ≤ 9007199254740991`）；v2 `research.create` 新建任务从 `1` 起递增 |
| 合法文本格式 | 精确匹配正则 `^(0\|[1-9][0-9]*)$`；拒绝前导零（`"01"`）、正负号（`"+1"`、`"-1"`）、空白、小数及前缀（`"spec_7"`） |
| 编码 `formatSpecRevision(n)` | 校验合法整数域后返回 `String(n)`；非法输入抛 `VALIDATION_BLOCKED`（`reason='invalid_spec_revision_format'`） |
| 解码 `parseSpecRevision(s)` | 校验正则匹配后取 `n = Number(s)`，且同时校验 `Number.isSafeInteger(n) && String(n) === s`；失败抛 `VALIDATION_BLOCKED`（`reason='invalid_spec_revision_format'`） |
| SQL 比较禁止 | 严禁在 SQL 中直接写 `task.spec_revision = research_snapshot.task_spec_revision`；一律先在映射层显式转换并比对，或以文本参数查询 `research_snapshot` 后做双向校验 |
| 旧值不可静默改写 | `research_snapshot.task_spec_revision` 参与 `sealed_manifest_hash` 计算。迁移扫描发现不符合规范格式的旧快照行时，**禁止改写该列**，须在迁移审计中标记为 `legacy_spec_revision_format`；旧快照在权限允许下仍可只读检查，但不得用于自动续跑或重新封存 |

### 6.4 `v1 → v2` 迁移规范、旧数据降级与 P5 操作口径收敛

1. **迁移前备份与只读检查**：
   - 执行 `v1 → v2` 前，先核验连接已开启 `PRAGMA foreign_keys = ON`，保存当前 `schema_meta.schema_version` 并生成一致性备份（如 `VACUUM INTO` 或 WAL checkpoint 后完整副本），对备份运行 `PRAGMA quick_check` 并读取 `schema_version` 确认可读；备份校验失败则中止迁移。
2. **只读扫描旧库缺口（禁止从 hash 猜测内容）**：
   - 迁移工具必须输出结构化扫描报告，识别以下五类旧记录且**不得伪装为可自动恢复**：
     - `missing_task_spec`：存在 `task` 行但缺少对应 `task_spec_revision` → 标记「缺少恢复材料」，允许按权只读查询，禁止自动续跑，需建立关联新运行。
     - `missing_report_payload`：存在 `report_revision` 行但缺少 `report_payload` → 标记「缺少恢复材料」，禁止交付或假装已迁移可用。
     - `legacy_spec_revision_format`：`research_snapshot.task_spec_revision` 不符合 §6.3 正则 → 保留原值不破坏 `sealed_manifest_hash`，禁止自动续跑。
     - `legacy_unlinked_operation`：存在 `status IN ('accepted','running')` 且无 `task_operation` 意图的旧 `operation` → 禁止自动重发；可确认结果则结案，无法确认则置入 `reconciling` 等待核对。
     - `missing_policy_revision`：旧快照/报告引用的 `validation_policy_id` 未在 `validation_policy_revision` 登记 → 不得重验或交付，须先登记对应不可变政策或重建新运行。
3. **幂等事务迁移与版本校验**：
   - 仅当 `schema_version = '1'` 时在单个 `BEGIN IMMEDIATE` 事务内创建 §6.2 全部新表、索引与触发器（全部 `IF NOT EXISTS`），并在事务末尾将 `schema_meta.schema_version` 更新为 `'2'`，同时记录 `schema_v2_migrated_at`。
   - 当 `schema_version = '2'` 时重复执行迁移必须是无副作用的幂等操作（校验必备对象存在、零重复建行）。
   - 遇到未知或更高 `schema_version`（如 `'3'`）立即报错拒绝，不静默降级。
4. **回滚边界**：
   - 仅在**尚未写入任何 v2 专属业务数据**前，允许通过恢复迁移前已校验备份回滚至 v1。
   - 一旦写入任意 `task_spec_revision`、`task_operation`、`operation_attempt`、`task_checkpoint`、`report_payload`、`validation_policy_revision` 或 `delivery_receipt` 行，**严禁通过仅改低 `schema_meta.schema_version` 实现回滚**。
5. **P5 操作层待确认口径收敛（N02 冻结，不改动已冻结的 11 个错误码）**：
   - **过期 `lease_generation` 回执**：统一归入 `REVISION_CONFLICT`（`reason='lease_generation_mismatch'`），与现有 [operations.ts](../../research-core/src/operations.ts) 一致。
   - **`reconciling` 唯一出路**：仅允许通过 `resolveReconciliation` 迁出至 `succeeded` / `failed` / `cancelled`；`submitResult` 与 `claimLease` 一律拒绝 `reconciling` 状态（A24 禁止盲目重放）。
   - **终态操作幂等语义**：对已处 `succeeded` / `failed` / `cancelled` 的操作重复提交回执、取消或提升 `generation`，均幂等返回当前记录，不覆盖 `receipt`、不递增 `lease_generation`。
   - **`markRunning` / `markReconciling` 的 `note` 落点**：持久化至 `operation_attempt.note`（不改动 v1 `operation` 表列）。
   - **幂等键清理（`purgeExpiredIdempotencyKeys`）引用保护**：因 `task_operation`、`operation_attempt`、`task_checkpoint`、`delivery_receipt` 均以 `ON DELETE NO ACTION` 引用 `operation(project_id, operation_id)`，清理查询必须附加 `AND NOT EXISTS (...)` 排除任何仍被上述表引用的记录；任务绑定操作遵循任务归档/审计保留期，禁止在引用存续期间删除 `operation` 行。
   - **事务组合方式（N03/N04 实现约束）**：N04 须从 [operations.ts](../../research-core/src/operations.ts) 抽取可复用的事务内私有函数（接受已开启事务的 `DatabaseSync`）供 T1/T2 单元工作（UnitOfWork）组合，同时保留现有公共异步包装签名兼容，避免嵌套 `BEGIN` 或跨事务崩溃窗口。

---

## 7. 15 个接口逐项契约与错误映射

本节沿用 [interfaces.md](interfaces.md) 冻结的 15 个接口名称，补齐公共信封、未知字段策略、同步/异步形态、必填/可选字段与逐接口错误映射。对应运行时信封 Schema 见 [service-envelope.schema.json](../../contracts/schemas/service-envelope.schema.json)。

### 7.1 公共信封、未知字段策略与传输噪声

| 部分 | 结构与规则 | 生成与校验方 |
| --- | --- | --- |
| 请求外层 `ServiceRequest` | `schema_version: '1.0'`、`command`（15 个接口名之一）、`context`（`RequestContext`）、`control`（13 个写/记录命令必填；2 个查询接口禁止携带）、`payload` | 宿主组装信封，服务先做 Schema 校验再做归属与权限检查 |
| 可信 `RequestContext` | `principal_id`、`principal_kind`（`'human' \| 'model' \| 'service'`）、`project_id`、`grants[]`（`{ scope_type, scope_id, actions[] }`）、`policy_epoch`、`request_id` | **仅由可信宿主生成**；资料正文与模型输出不得构造 `grants`、`project_id` 或将 `principal_kind` 伪造为 `'human'` |
| 写控制参数 `control` | `idempotency_key`（必填非空字符串）；按接口要求携带 `expected_revision`（`task.control_revision`）及 `expected_spec_revision`（`task.spec_revision`） | 调用方提交；`expected_revision` / `expected_spec_revision` **参与** `intent_hash` 计算；同键同语义重放时不因当前修订已前进拒绝合法重试（重放前须先通过当前读取权限检查） |
| 未知字段策略（冻结） | 全部信封、控制对象与 15 个接口的 `payload` 一律执行 **`additionalProperties: false`**（严格 fail-closed）；任何未声明字段直接拒绝为 `VALIDATION_BLOCKED`（`reason='schema_validation_failed'`） | 服务边界统一拦截，防止模型偷渡 `project_id`、`epistemic_status`、`review_method` 或原始路径 |
| 传输噪声排除 | 顶层传输噪声键 `request_id`、`request_time`、`client_nonce`、`request_meta` 仅存于 `context`/传输层，不进入业务 `payload`，且排除在 `intent_hash` 之外（与 [operations.ts](../../research-core/src/operations.ts#L67) `TRANSPORT_NOISE_KEYS` 一致） | `computeIntentHash` 纯函数剥离 |
| 成功回执 `SuccessEnvelope` | `ok: true`、`schema_version: '1.0'`、`request_id`、`command`、`execution_mode`（`'sync' \| 'async_accepted' \| 'query'`）、`replayed`（`boolean`）、可选 `operation_id` 与 `operation_status`、`data` | 服务生成；`execution_mode='async_accepted'` 时 `operation_status` 必为 `'accepted'`，**绝不得渲染为已完成** |
| 错误回执 `ErrorEnvelope` | `ok: false`、`schema_version: '1.0'`、`request_id`、`error: { code, retryable, message, next_step, reason?, object_refs?, findings? }` | `code` 仅限 P0 冻结的 11 个错误码；`retryable` 以 [errors.ts](../../research-core/src/errors.ts) 为准（仅 `STORAGE_BUSY` 为 `true`）；严禁包含凭据、任意本地路径或无权资料正文 |

### 7.2 15 个接口逐项契约

说明：所有写/记录接口（除 `research.inspect`、`operation.inspect` 两个纯查询外）均需携带 `control.idempotency_key`；表内仅额外列出修订控制要求（`expected_revision` / `expected_spec_revision`）及业务 `payload` 与 `data`。

| # | 接口 | 形态 | 修订控制要求 | 必填业务 `payload`（及关键可选字段） | 成功 `data` 输出与完成条件 |
| --- | --- | --- | --- | --- | --- |
| 1 | `research.create` | `sync` | 无 | `goal`、`questions[]`（含稳定 `question_id`、`text`、`is_key`）、`corpus_ids[]`、`as_of`（ISO-8601 或 `null`）、`validation_policy_id`、`report_template_id`、`budget`（见 [task-spec.schema.json](../../contracts/schemas/task-spec.schema.json)）；可选 `pinned_source_version_ids[]`、`pinned_parse_revision_ids[]`、`output_preferences` | `task_id`、`status: 'Planned'`、`spec_revision: 1`、`control_revision: 0`、`spec_hash`、`checkpoint_revision: 1`；任务、规格与初始 `committed` 检查点同事务落盘 |
| 2 | `research.revise` | `sync` | 必填 `expected_revision`、`expected_spec_revision` | `task_id`、`spec_patch`（至少修改 `goal`/`questions`/`corpus_ids`/`pinned_source_version_ids`/`pinned_parse_revision_ids`/`as_of`/`validation_policy_id`/`report_template_id`/`budget` 之一；且**不得在验证失败后静默取消失败关键问题的 `is_key`**） | `task_id`、`spec_revision`（`+1`）、`control_revision`（`+1`）、`spec_hash`、`invalidated_operation_ids[]`；已 `sealed` 快照不原地更改；受影响在途操作提升 `lease_generation` |
| 3 | `research.inspect` | `query` | 禁止 `control` | `task_id`；可选 `include_checkpoints_limit`（正整数，默认 20） | `task_id`、`status`、`spec_revision`、`control_revision`、`policy_epoch`、`current_spec_hash`、`question_coverage[]`、`budget_usage`（按 `operation_attempt` 实时汇总已结算与未结算占用）、`latest_checkpoints[]`、`active_operations[]`、`gaps[]`、`missing_recovery_material`（布尔与原因列表） |
| 4 | `source.ingest` | `async_accepted` | 可选 `expected_revision` | `task_id`、`source_ref`（二选一：`{ kind: 'upload_ref', upload_ref }` 或 `{ kind: 'approved_uri', uri }`，**禁止任意本地路径**）；可选 `corpus_id`、`parser_profile_id`、`min_quality`（默认 `0.5`） | T1 返回 `operation_id`、`operation_status: 'accepted'`、`step_id`；T2 完成后操作回执含 `source_id`、`acquisition_id`、`source_version_id`、`parse_revision_id`、`object_id`、`block_ids[]`、`quality`、`reused` |
| 5 | `evidence.search` | `sync`（写 `retrieval_record`） | 无 | `task_id`、`question_id`、`query`（非空字符串）、`limit`（正整数上限由政策限制）；可选 `source_version_ids[]`、`parse_revision_ids[]`（须为当前授权且属任务资料集子集） | `retrieval_id`、`policy_epoch`、`retrieval_config_version`、`access_checked_at`、`packets[]`（`block_id`、`source_version_id`、`parse_revision_id`、`locator`、`text`、`score`、`quality_flags`）；**检索前过滤授权，展示前复查 `policy_epoch`，绝不暴露无权候选、摘要、计数或评分** |
| 6 | `evidence.anchor.create` | `sync` | 无 | `task_id`、`block_id`、`span: { start, end }`、`quote`（非空字符串，不做自动 trim） | 完整 `EvidenceAnchor`（`anchor_id` 宿主生成、`quote_sha256` 宿主重算、`locator` 与 `quality_flags` 由块导出，符合 [evidence-anchor.schema.json](../../contracts/schemas/evidence-anchor.schema.json)）；拒绝伪引文 |
| 7 | `claim.propose` | `sync` | 无 | `task_id`、`question_id`、`kind`（`reported_fact`/`empirical_result`/`inference`/`recommendation`）、`statement`、`scope`；可选 `supersedes_claim_revision_id`（修订旧结论时必填，触发 `reviseClaim` 语义变化与复核清零）、`dependencies[]`（`kind='inference'` 时非空，每项含 `parent_claim_revision_id`、`dependency_type`、`rationale`） | `claim_id`、`claim_revision_id`、`epistemic_status`（新修订默认 `'insufficient'`，不由调用方给定）、`freshness_status`、`dependency_ids[]`、`superseded_claim_revision_id?` |
| 8 | `evidence.link.propose` | `sync` | 无 | `claim_revision_id`、`anchor_ids[]`（非空、去重）、`relation`（`supports`/`contradicts`/`qualifies`/`context_only`）；可选 `review_method`（仅允许 `'model'`；`principal_kind='model'` 提交 `'human'` 一律拒绝） | `evidence_link_revision_id`、`claim_revision_id`、`anchor_ids[]`（经 `sortIds` 排序）、`relation`、`recomputed_epistemic_status`、`recomputed_freshness_status` |
| 9 | `snapshot.seal` | `sync` | 必填 `expected_revision`、`expected_spec_revision` | `task_id`、`source_version_ids[]`、`parse_revision_ids[]`、`claim_revision_ids[]`、`evidence_link_revision_ids[]`、`review_record_ids[]`、`claim_dependency_ids[]`；可选 `retrieval_config` | `snapshot_id`、`state: 'sealed'`、`task_spec_revision`（§6.3 规范十进制文本）、`sealed_manifest_hash`、`policy_epoch`、`sealed_at`；全链完整性与 DAG 无环通过并落盘 `committed` 检查点 |
| 10 | `report.compose` | `sync`（或大产物时 `async_accepted`） | 可选 `expected_revision` | `snapshot_id`（必须 `sealed`）、`report_template_id`、`report_tree`（符合 [report-tree.schema.json](../../contracts/schemas/report-tree.schema.json) 且 `report_tree.snapshot_id === snapshot_id`） | `report_revision_id`、`snapshot_id`、`delivery_status: 'draft'`、`review_level`、`tree_hash`、`citation_manifest_hash`、`artifact_hash`（渲染完成时非空）、`payload_refs: { tree_object_id, citation_object_id, artifact_object_id }`、`renderer_build` |
| 11 | `report.validate` | `async_accepted` | 可选 `expected_revision` | `report_revision_id`、`validation_policy_id`（必须与任务规格及报告修订一致，不可切换弱政策） | T1 返回 `operation_id`、`operation_status: 'accepted'`；T2 完成后操作回执含完整 `ValidationRun` 摘要（`validation_run_id`、`layer_results`、`delivery_eligibility`、`review_level`、`critical_question_coverage`、`findings[]`、`input_hashes`，符合 [validation-run.schema.json](../../contracts/schemas/validation-run.schema.json)） |
| 12 | `report.deliver` | `sync`（T2 短事务） | 必填 `expected_revision` | `report_revision_id`、`validation_run_id`；可选 `expected_spec_revision`、`accept_partial`（布尔，默认 `false`；交付 `partial_only` 时显式确认接收阶段稿） | `delivery_id`、`report_revision_id`、`validation_run_id`、`delivery_status`（`'delivered_complete'` 或 `'delivered_partial'`）、`review_level`、`artifact_object_id`、`artifact_hash`、`task_status`（`'Done'` 或 `'Waiting'`/`'Paused'`）、`control_revision`（`+1`）；通过 §8.4 12 步核对并原子登记 `delivery_receipt` |
| 13 | `research.resume` | `sync` | 必填 `expected_revision` | `task_id`；可选 `resolution`（当从 `Waiting` 补齐输入或用户显式恢复 `Paused` 时提供恢复确认） | `task_id`、`decision`（`'resumed' \| 'reconciling' \| 'waiting' \| 'blocked'`）、`task_status`、`control_revision`、`next_operation_ids[]`、`reconciling_operation_ids[]`、`missing_recovery_material[]`；严格按 §4 重启判定执行，外部结果不明先核对 |
| 14 | `research.cancel` | `sync` | 必填 `expected_revision` | `task_id`；可选 `reason`（非空字符串） | `task_id`、`task_status: 'Cancelled'`、`control_revision`（`+1`）、`cancelled_operation_ids[]`、`held_unknown_attempt_refs[]`；同事务推进控制修订、提升受影响操作 `generation`、保留已派发未知结果的预算占用 |
| 15 | `operation.inspect` | `query` | 禁止 `control` | `operation_id` | `operation_id`、`task_id?`、`step_id?`、`operation_kind`、`status`（六值之一，**`accepted` 原样返回**）、`lease_generation`、`attempt`、`receipt?`、`latest_attempt_summary?`（含 `dispatched_at`、`budget_state`、`note`）、`updated_at` |

### 7.3 逐接口错误码映射

下表仅使用 [error-codes.md](error-codes.md) 冻结的 11 个错误码；**仅 `STORAGE_BUSY` 的 `retryable=true`，其余 10 个均为 `retryable=false`**。所有涉及跨项目 ID 或无权对象的请求，不得在 `message` 或 `object_refs` 中泄漏目标是否存在或资料正文。

| 接口 | 公共错误（写命令含 `IDEMPOTENCY_CONFLICT`、`STORAGE_BUSY`、`ACCESS_REVOKED`、`VALIDATION_BLOCKED`） | 专属与高频错误码映射 |
| --- | --- | --- |
| `research.create` | 全部 4 项公共错误 | `VALIDATION_BLOCKED`（规格 Schema 失败、政策未登记、问题 ID 重复） |
| `research.revise` | 全部 4 项公共错误 | `REVISION_CONFLICT`（`expected_revision` 或 `expected_spec_revision` 不匹配）、`VALIDATION_BLOCKED`（空补丁、终态任务、企图撤销失败关键问题） |
| `research.inspect` | `ACCESS_REVOKED`、`VALIDATION_BLOCKED` | 无权或 `policy_epoch` 过期 → `ACCESS_REVOKED`；不存在 → `VALIDATION_BLOCKED` |
| `source.ingest` | 全部 4 项公共错误 | `PARSE_QUALITY_LOW`（低于 `min_quality`，零半登记）、`RESULT_UNKNOWN`（外部获取/解析结果不明进入 `reconciling`）、`BUDGET_EXHAUSTED`（资料数量/字节超预算）、`REVISION_CONFLICT`（预期修订或 T2 `generation` 失配） |
| `evidence.search` | 全部 4 项公共错误 | `ACCESS_REVOKED`（无读权或展示前 `policy_epoch` 变化）、`BUDGET_EXHAUSTED`（超预算） |
| `evidence.anchor.create` | 全部 4 项公共错误 | `ANCHOR_MISMATCH`（span 越界/孤立代理项/quote 差一字符/hash 失配）、`SCOPE_MISMATCH`（块不属于项目或任务授权资料集） |
| `claim.propose` | 全部 4 项公共错误 | `SCOPE_MISMATCH`（跨项目依赖/父修订跨项目）、`VALIDATION_BLOCKED`（依赖成环/自引用/无实质语义变化/`inference` 缺依赖或空 `rationale`） |
| `evidence.link.propose` | 全部 4 项公共错误 | `SCOPE_MISMATCH`（跨项目锚点，或锚点版本与 `claim.scope.version` 冲突，A10/A20）、`VALIDATION_BLOCKED`（`model_cannot_claim_human_review`、空或重复锚点） |
| `snapshot.seal` | 全部 4 项公共错误 | `REVISION_CONFLICT`（`expected_revision` / `expected_spec_revision` 失配）、`SCOPE_MISMATCH`（跨项目成员）、`VALIDATION_BLOCKED`（版本/解析/块链不一致、依赖成环、`inference` 缺依赖、重复 ID、非 `draft` 状态） |
| `report.compose` | 全部 4 项公共错误 | `REVISION_CONFLICT`（提供 `expected_revision` 且失配）、`ACCESS_REVOKED`（快照已 `revoked` 或底层对象已删除）、`VALIDATION_BLOCKED`（快照非 `sealed`、`ReportTree` Schema 或 `validateReportTree` 产生阻断 findings） |
| `report.validate` | 全部 4 项公共错误 | `BUDGET_EXHAUSTED`（模型复核预算不足）、`RESULT_UNKNOWN`（模型复核外部调用结果不明进入 `reconciling`）、`VALIDATION_BLOCKED`（政策不匹配、报告缺正文/产物对象；若运行完成但 `delivery_eligibility='blocked'`，仍持久化 `ValidationRun` 并在交付阻断处返回 findings） |
| `report.deliver` | 全部 4 项公共错误 | `REVISION_CONFLICT`（`expected_revision` / `generation` 失配）、`STALE_VALIDATION`（任一 `input_hashes` 变化、任务规格已推进）、`ACCESS_REVOKED`（当前授权撤回、快照 `revoked`、任一源或产物 `deleted`、`policy_epoch` 变化）、`VALIDATION_BLOCKED`（`delivery_eligibility='blocked'`、`reviewed` 缺人工复核、`partial_only` 未确认或政策不允许） |
| `research.resume` | 全部 4 项公共错误 | `REVISION_CONFLICT`（`expected_revision` 失配）、`BUDGET_EXHAUSTED`（恢复前墙钟超时或预算已尽）、`RESULT_UNKNOWN`（存在未核对外部派发尝试，保持 `Reconciling`）、`VALIDATION_BLOCKED`（任务已终态或 `missing_recovery_material`） |
| `research.cancel` | 全部 4 项公共错误 | `REVISION_CONFLICT`（`expected_revision` 失配）、`VALIDATION_BLOCKED`（对已 `Done`/`Failed` 的终态任务发起新取消命令） |
| `operation.inspect` | `ACCESS_REVOKED`、`VALIDATION_BLOCKED` | 无权或跨项目 → `ACCESS_REVOKED` / 不透明拒绝；不存在 → `VALIDATION_BLOCKED`（`reason='operation_not_found'`） |

### 7.4 非模型入口与管理命令边界

以下能力不属于面向研究模型的 15 个工具表面，仅由可信宿主/人工操作界面或 Policy/Admin 端口调用（`principal_kind` 必须为 `'human'` 或 `'service'`，且持有对应 `admin` / 复核授权）：

- **不可变验证政策登记**（写入 `validation_policy_revision`）：在 `research.create` 或 `research.revise` 引用前由宿主/服务预登记；模型不可修改已有政策或创建弱化政策绕过关键检查。
- **人工复核回执登记**（写入 `review_record(method='human', ...)`）：仅接受经宿主身份认证的人工操作；模型调用任何接口传入 `method='human'` 均直接拒绝。
- **删除与授权撤回管理命令**（更新 `project.policy_epoch`、`content_object.object_state='deleted'`、撤销受影响快照与递增在途操作 `lease_generation`）：执行后立即阻断检索、历史回执重放与报告交付（D09、A18）。

---

## 8. 验证与交付门槛契约（面向 N06）

本节冻结 N06 验证与交付服务的枚举收窄、精确输入绑定、交付资格判定与交付前短事务门禁。对应运行时 Schema 见 [validation-policy.schema.json](../../contracts/schemas/validation-policy.schema.json) 与 [validation-run.schema.json](../../contracts/schemas/validation-run.schema.json)。

### 8.1 `ValidationRun.layer_results` 收窄枚举（冻结）

现有 [types.ts](../../research-core/src/types.ts#L353) 中 `layer_results: Record<ValidationLayer, string>` 在 N02 收窄为**严格五键三值枚举**（N06 同步收敛 TypeScript 类型镜像）：

- **键集合（精确固定）**：必须恰好包含 `V0`、`V1`、`V2`、`V3`、`V4`（不允许缺失或额外键）。
- **值枚举（精确固定）**：`"passed" | "failed" | "not_run"`。

| 层级 | `"passed"` 条件 | `"failed"` 条件 | `"not_run"` 条件 |
| --- | --- | --- | --- |
| **V0**（身份、归属、授权、Schema） | 本层全部检查执行完毕且产出 0 条 finding | 产出任意 finding（V0 finding 强制 `severity='blocks_delivery'`） | 未执行（任何原因未运行均视为阻断） |
| **V1**（码点 span/quote/hash、版本链、引用清单与渲染引用对应） | 本层全部检查执行完毕且产出 0 条 finding | 产出任意 finding（V1 finding 强制 `severity='blocks_delivery'`） | 未执行（例如被 V0 短路；视为阻断） |
| **V2**（语义支持、数字单位、适用条件、冲突呈现、结构元数据夹带扫描） | 本层全部必需语义检查执行完毕，且 0 条 `blocks_delivery` 与 0 条 `blocks_complete_delivery`（允许 `warning`） | 已执行，但存在 ≥1 条 `blocks_delivery` 或 `blocks_complete_delivery` finding | 未执行或未完成必需检查（如模型复核不可用、预算耗尽、被前层短路）；**严禁标为 `"passed"`** |
| **V3**（问题覆盖、关键问题、冲突、来源独立性、缺口显式呈现） | 本层全部覆盖检查执行完毕，所有关键问题均为 `answered`，且 0 条 `blocks_delivery` / `blocks_complete_delivery` | 已执行，但存在关键问题 `partial`/`gap` 或来源独立性/冲突阻断发现（≥1 条 `blocks_delivery` 或 `blocks_complete_delivery`） | 未执行或未完成；**严禁标为 `"passed"`** |
| **V4**（产物字节存在、hash 一致、引用全可解析、渲染未截断、无原始 HTML 执行） | 本层全部检查执行完毕且产出 0 条 finding | 产出任意 finding（V4 finding 强制 `severity='blocks_delivery'`） | 未执行（如缺产物对象或前层短路；视为阻断） |

**不可降级铁律**：任何政策或调用方都不得将 V0 / V1 / V4 的 finding `severity` 降级为 `blocks_complete_delivery` 或 `warning`，也不得将 `"not_run"` 记为 `"passed"`。

### 8.2 `ValidationRun.input_hashes` 冻结键集与确定性编码

`ValidationRun.input_hashes` 冻结为以下 **9 个必填键**（`additionalProperties: false`，全部为 64 位小写十六进制 SHA-256），全部复用 [canonical.ts](../../research-core/src/canonical.ts) 的 `canonicalJsonStringify` / `stableHash` / `sortIds`：

| # | 冻结键名 | 绑定对象与精确计算规则 |
| --- | --- | --- |
| 1 | `task_spec_hash` | `task_spec_revision.spec_hash` = `stableHash(TaskSpec)` |
| 2 | `snapshot_manifest_hash` | `research_snapshot.sealed_manifest_hash` = `stableHash(buildSnapshotManifest(snapshot))`（7 组 ID 集合先经 `sortIds` 排序） |
| 3 | `report_tree_hash` | `report_revision.tree_hash` = `stableHash(ReportTree)`（`nodes` 保持文档顺序） |
| 4 | `citation_manifest_hash` | `report_revision.citation_manifest_hash` = `stableHash(CitationManifest)`（`entries` 保持编号顺序） |
| 5 | `artifact_sha256` | `report_revision.artifact_hash` = `sha256Hex(rawArtifactUtf8Bytes)`（渲染产物的原始 UTF-8 字节；未渲染不得通过 V4） |
| 6 | `validation_policy_hash` | `validation_policy_revision.policy_hash` = `stableHash(ValidationPolicySpec)`（政策内 `key_question_ids`、`key_claim_revision_ids` 先经 `sortIds` 排序） |
| 7 | `validator_build_hash` | `stableHash({ validator_build })`（绑定实际执行本次验证的验证器构建标识） |
| 8 | `renderer_build_hash` | `stableHash({ renderer_build })`（绑定 `report_payload.renderer_build`） |
| 9 | `review_records_set_hash` | `stableHash(sortedReviewRecords)`：收集本次验证所依赖的全部 `ReviewRecord`（包含 `snapshot.review_record_ids` 全部记录 + 关联本 `report_revision_id` 的复核记录），按 `review_id` 做 UTF-16 code unit 升序排序（拒绝重复 `review_id`），对完整规范化记录数组计算 `stableHash` |

**确定性编码与排除项约定**：

- 对象键递归按 UTF-16 code unit 升序排序；集合类数组先经 `sortIds` 升序排列并拒绝重复元素；顺序敏感数组（`nodes`、`entries`、`columns`、`rows`）保持语义顺序；拒绝 `NaN`、`±Infinity`、`undefined`、循环引用与孤立 UTF-16 代理项。
- `ValidationRun.created_at` 不参与 `input_hashes`（同一套不可变输入重复验证产生相同 `input_hashes`）。
- 实时 `project.policy_epoch` 与 `task.control_revision` 不重复塞入 `input_hashes`（快照封存时的 `policy_epoch` 已在 `snapshot_manifest_hash` 内），二者在交付前短事务（§8.4）中对照数据库最新状态实时核对。

### 8.3 `delivery_eligibility`、交付状态与政策判定表

#### 8.3.1 `critical_question_coverage` 结构

V3 必须为 `TaskSpec.questions` 中的**每一个问题**输出一条覆盖记录（按 `question_id` 经 `sortIds` 排序）：

`{ question_id, is_key, status: 'answered' | 'partial' | 'gap', supporting_claim_revision_ids[], gap_node_ids[] }`

其中 `is_key` 必须严格取自 `TaskSpec` 与 `ValidationPolicySpec.key_question_ids` 的预先声明，**禁止在验证失败后将关键问题改为非关键**。

#### 8.3.2 `delivery_eligibility` 冻结判定规则（自上而下短路）

| 优先级 | 条件 | `delivery_eligibility` | 交付动作与说明 |
| --- | --- | --- | --- |
| 1 | `V0 !== 'passed'` 或 `V1 !== 'passed'` 或 `V4 !== 'passed'` | `blocked` | 硬阻断，任何政策不可交付 |
| 2 | `findings` 中存在任意 `severity === 'blocks_delivery'` | `blocked` | 硬阻断，返回 findings 清单 |
| 3 | `policy === 'reviewed'` 且 `key_claim_revision_ids` 中任一关键结论缺少针对当前修订及 `input_hash` 的有效 `ReviewRecord(method='human', judgement='passed_human')` | `blocked` | 阻断交付；**严禁自动降级为 `standard` 或 `exploratory`** |
| 4 | `policy === 'exploratory'` 且 `V2 === 'not_run'` | `blocked` | v0.2 §6.4 要求 `exploratory` 对已登记事实执行模型辅助检查；未执行不得交付 |
| 5 | `policy === 'exploratory'`（满足优先级 1–4） | `partial_only` | `exploratory` 政策永不产出 `complete`，只允许阶段稿并标注复核方法 |
| 6 | `policy IN ('standard','reviewed')`，且 `V0..V4` **全部 `'passed'`**、无 `blocks_complete_delivery` finding、全部 `is_key=true` 问题为 `'answered'`（且 `reviewed` 已满足人工复核） | `complete` | 允许完整交付 |
| 7 | `policy IN ('standard','reviewed')` 不满足规则 6，但满足：`allow_partial_delivery === true`、`V2 !== 'not_run'`（已纳入报告的关键事实均完成 V2 且无 `blocks_delivery`）、且全部未完整回答的关键问题在 `ReportTree` 中均有对应 `gap` 节点显式呈现局限 | `partial_only` | 允许显式确认后的阶段交付；缺 `gap` 呈现或 `allow_partial_delivery === false` 则落入规则 8 |
| 8 | 其余全部情况（含 `V2 === 'not_run'` 或 `V3 === 'not_run'` 且政策不允许、缺少关键缺口说明等） | `blocked` | 阻断交付 |

#### 8.3.3 交付结果、复核等级与任务状态联动

| `delivery_eligibility` | `report_revision.delivery_status` | `task.status`（交付提交后） | `review_level` 规则 |
| --- | --- | --- | --- |
| `complete` | `delivered_complete` | `Done` | `policy === 'reviewed'` 且人工复核范围已核验 → `'human_reviewed_scoped'`；其余 → `'model_assisted'`。模型复核永不可标 `'human_reviewed_scoped'`，且 `review_level` 不代表来源绝对真实 |
| `partial_only` | `delivered_partial` | `Waiting`（若预算耗尽则为 `Paused`）；**不得进入 `Done`**，除非用户显式修订收窄规格并重新完成 | 同上 |
| `blocked` | `blocked`（不写 `delivery_receipt`） | 保持非终态（回 `Running` / `Waiting` / `Paused` 视原因） | 沿用验证记录 |

### 8.4 交付前短事务核对清单（`report.deliver` T2 原子门禁）

`report.deliver` 在单个 `BEGIN IMMEDIATE` 短事务（已核验 `PRAGMA foreign_keys = ON`）内按顺序执行以下 **12 步核对**；任意一步失败立即整笔回滚，不写入 `delivery_receipt`，不修改 `report_revision` 或 `task`：

1. **幂等键核对**：查 `operation(project_id, idempotency_key)`；同键异 `intent_hash` → `IDEMPOTENCY_CONFLICT`；同键同 `intent_hash` 且已 `succeeded` → 跳过新建，但**必须先执行第 2、9、10 步的当前授权与非删除/非撤权复查**，通过后再返回既有 `delivery_receipt`（E05-B + E09）。
2. **可信上下文与实时授权**：核对 `project` 存在、`RequestContext.policy_epoch === project.policy_epoch`、调用方对项目/任务及报告涉及资料仍具备 `deliver` 权限；任一不满足 → `ACCESS_REVOKED`。
3. **任务状态与乐观修订控制**：核对 `task` 存在且非终态（非 `Done`/`Failed`/`Cancelled`），`expected_revision === task.control_revision`（若传入 `expected_spec_revision`，同步核对 `task.spec_revision`）；失配 → `REVISION_CONFLICT`。
4. **执行代次校验**：若通过异步/追踪步骤提交，核对 `attempt.generation === operation.lease_generation`；失配 → `REVISION_CONFLICT`（`reason='lease_generation_mismatch'`）。
5. **报告与快照状态核对**：核对 `report_revision` 存在、`research_snapshot` 存在且属于同一 `task_id`；快照为 `'revoked'` → `ACCESS_REVOKED`；非 `'sealed'` → `VALIDATION_BLOCKED`；以 §6.3 `parseSpecRevision(snapshot.task_spec_revision)` 核对等于当前 `task.spec_revision`（规格已变动 → `STALE_VALIDATION`）。
6. **验证记录归属与政策一致性**：核对 `validation_run` 存在且 `validation_run.report_revision_id === report_revision.report_revision_id`，且 `report_revision.validation_policy_id === task_spec_revision.validation_policy_id`；不匹配 → `STALE_VALIDATION` 或 `VALIDATION_BLOCKED`。
7. **9 键 `input_hashes` 精确复核**：逐一比对 `validation_run.input_hashes` 与当前持久化的 `task_spec_revision.spec_hash`、`research_snapshot.sealed_manifest_hash`、`report_revision.tree_hash`、`report_revision.citation_manifest_hash`、`report_revision.artifact_hash`、`validation_policy_revision.policy_hash`、`validator_build_hash`、`renderer_build_hash`、`review_records_set_hash`；任一不一致 → `STALE_VALIDATION`。
8. **验证门禁与政策核验**：复核 `layer_results.V0/V1/V4 === 'passed'`、无 `blocks_delivery`、且 `delivery_eligibility` 为 `'complete'` 或 `'partial_only'`（为 `'blocked'` → `VALIDATION_BLOCKED`）；若 `partial_only` 则核对政策 `allow_partial_delivery === true` 且请求已确认 `accept_partial === true`；若 `policy === 'reviewed'`，再次确认全部指定 `key_claim_revision_ids` 的有效人工复核记录存在且未失效（绝不降级政策）。
9. **正文与产物对象完整性**：核对 `report_payload` 存在，`tree_object_id`、`citation_object_id`、`artifact_object_id` 全部非空，对应 `content_object.object_state === 'visible'`（若任一 `'deleted'` → `ACCESS_REVOKED`），数据库 `sha256` 与 `report_revision` 哈希一致，且产物字节对象可读且重算 SHA-256 等于 `artifact_hash`（缺失或损坏 → `VALIDATION_BLOCKED`）。
10. **底层资料非删除与实时策略纪元核对**：核对 `snapshot.policy_epoch === project.policy_epoch`，且 `snapshot.source_version_ids` 关联的全部 `content_object` 均为 `object_state === 'visible'`（无一 `'deleted'`）；任一变化 → `ACCESS_REVOKED`（同时不得绕过 D09）。
11. **原子状态落盘**：在同一事务内写入 `delivery_receipt`、更新 `report_revision.delivery_status` 与 `validation_run_id`、更新 `task.status` 并递增 `task.control_revision`、追加 `task_checkpoint(stage='deliver', kind='committed', output_refs={delivery_id, report_revision_id, validation_run_id, artifact_object_id})`、标记 `operation(status='succeeded')` 并写入含 `delivery_id` 的回执。
12. **交付后读取与召回边界**：事务提交后仅返回受控 `artifact_object_id` 引用；后续经服务查看或下载产物时，必须重新执行当前权限与非删除检查（撤权后返回 `ACCESS_REVOKED`）。已被用户下载或传输至客户端设备的字节无法事后远程召回，界面须如实提示该边界。

---

## 9. 重大未处理冲突判定契约（N02 冻结）

本节冻结 P3/P4 中「重大未处理冲突」的判定规则、封闭式消解路径、`inference` 冲突传播与 `ConflictNode` 结构对齐口径。本契约不新增或修改 P0 已冻结枚举（`EpistemicStatus`、`EvidenceRelation`、`ReviewResult` 均保持原样），在 G1 不引入主观数值权重投票（防止同源转载以数量压倒独立反证，违背 A12）。

### 9.1 单结论内 `contradicts` 判定规则（[`computeEpistemicStatus`](../../research-core/src/evidence.ts) 收敛目标）

对某条已存在按当前政策通过复核的 `supports` 链接的 `ClaimRevision`，逐条检查其锚点可解析的 `relation='contradicts'` 链接 `L`：

| 判定顺序 | 情形 | 分类 | 对 `epistemic_status` / `freshness_status` 与验证的影响 |
| --- | --- | --- | --- |
| 1 | `L` 的锚点版本或时间与 `claim.scope` 明确不匹配（命中 A10） | **范围错配（非直接冲突）** | 置 `freshness_status='review_required'`（遵循 v0.2 §4.3 表末行「先判断范围能否收窄，不机械认定反驳」）；V2 产出 `repair_action='resolve_scope'`，在未收窄或确认同范围前**阻断 `complete`** |
| 2 | 同一适用范围内，`L` 存在按当前政策有效的 `judgement='rejected'` 复核，且**不存在未被人工推翻的 `passed_human`**（`reviewed` 政策下驳回关键结论的反驳须 `method='human'`） | **已驳回（不构成未处理冲突）** | 不阻断 `supported`；必须保留该 `ReviewRecord` 的 `rationale` 与 `input_hash` 供审计。驳回单条链接不自动驳回其他独立来源链上的反驳 |
| 3 | 同一适用范围内，`L` 存在 `passed_model` 或 `passed_human` 复核 | **已证实重大冲突** | `epistemic_status` 判 **`disputed`**；禁止以 `fact` 节点写入报告，须按 §9.2 消解或以 `conflict` 节点显式呈现 |
| 4 | 同一适用范围内，`L` 尚无复核或最新复核为 `needs_review`（含仅带 `low_ocr_quality` 等质量标记而尚未核查者） | **待复核反驳（保守阻断）** | **不得跳过复核判 `supported`**；`epistemic_status` 保持 **`disputed`**，且 V2 产出 `CONFLICT_UNREVIEWED`（`severity='blocks_complete_delivery'`，`repair_action='add_evidence'` 或 `'show_conflict'`），防止通过不复核反驳绕过冲突检查 |

### 9.2 三条唯一封闭式消解路径

禁止在原结论修订上仅凭自由文本说明把 `disputed` 改为 `supported`；“已处理 / 已解释差异”仅允许通过以下三条可核验路径之一达成：

1. **路径 A（复核驳回反驳链接）**：对反驳链接本身登记按当前政策有效的 `ReviewRecord(judgement='rejected')`，且严格遵守权限阶梯——模型复核（`method='model'`）**不得**推翻人工已确认的 `passed_human` 反驳。
2. **路径 B（收窄适用范围，创建新修订）**：若反驳因版本、时间或环境条件差异成立，调用 `claim.propose(supersedes_claim_revision_id=旧ID)` 创建更窄 `scope` 的**新 `ClaimRevision`**（按 A14 清零旧复核并重审支持链接），并将原反驳锚点登记为新修订上的 `relation='qualifies'` 或拆为另一适用范围的独立结论；旧宽泛修订被 `superseded_by` 取代而不进入新快照。
3. **路径 C（保留真冲突并在报告中显式呈现）**：同一适用范围内确实存在均已通过复核的支持与反驳（A11、E13）时，结论保持 `disputed`，在 `ReportTree` 中以 `conflict` 节点完整呈现正反双方结论/证据、适用条件与**独立来源链计数**（调用 `countIndependentSourceChains`，A12）。在 `standard` / `reviewed` 政策下，只要全部反驳已完成复核且真冲突已通过 `conflict` 节点诚实呈现，V2/V3 视为通过，不因客观分歧永久死锁交付。

### 9.3 关联边界与 V2/V3 门禁联动

- **仅反驳、无通过的 `supports`**：维持 `epistemic_status='insufficient'`（不得作为肯定事实写入）；若需表达“来源明确否认某能力”，应新建否定陈述的 `ClaimRevision` 并以该锚点作为 `supports`。
- **`kind='inference'` 的冲突传播**：
  - 上游父修订为 `disputed` 或 `insufficient` → 下游 `inference` 降为 `insufficient`（与现有 `evidence.ts` 一致）。
  - 若 `inference` 自身挂有未按 §9.1 驳回的直接 `relation='contradicts'` 链接 → 不可保持 `derived`，直接降为 **`disputed`**（不得以“前提完备”忽略针对推断本身的直接反证）。
- **V2/V3 强制门禁**：
  - `ReportTree` 中任何 `fact` 节点或表格事实单元引用了 `epistemic_status IN ('disputed','insufficient')` 的结论修订 → V2 产出 `DISPUTED_CLAIM_AS_FACT` 或 `UNSUPPORTED_CLAIM_AS_FACT`（`severity='blocks_delivery'`，**硬阻断**，不可降级）。
  - 快照中存在属于某关键问题的 `disputed` 结论修订，但 `ReportTree` 未通过 `conflict` 节点覆盖 → V2/V3 产出 `UNSHOWN_CONFLICT`（`severity='blocks_complete_delivery'`，`repair_action='show_conflict'`）。

### 9.4 `ConflictNode` 结构对齐规则（双形态支持）

为消除单结论 `disputed` 与 `ConflictNode` 之间的结构断层，N02 冻结 `ConflictNode` 合法性规则（对应 [report-tree.schema.json](../../contracts/schemas/report-tree.schema.json) `claim_revision_ids.minItems = 1`，跨字段规则由 `validateReportTree` 与 V2 执行）：

- **形态 1（跨结论对立）**：`claim_revision_ids` 包含 **≥ 2 条**不同结论修订，且 `evidence_link_revision_ids` 非空、全部属于所列结论修订。
- **形态 2（单结论正反冲突）**：`claim_revision_ids` 包含 **1 条**结论修订，且该结论修订在快照内 `epistemic_status === 'disputed'`，同时 `evidence_link_revision_ids` 至少包含 **1 条 `supports`** 与 **1 条 `contradicts`** 链接（均属于该结论修订）。
- 不满足任一形态时，`validateReportTree` 产出 `CONFLICT_INVALID`（`layer='V2'`、`severity='blocks_delivery'`、`repair_action='show_conflict'`）。

代码同步边界：现有 [evidence.ts](../../research-core/src/evidence.ts) 与 [report.ts](../../research-core/src/report.ts) 尚停留在 P3/P4 早期保守口径，按本节冻结规则的代码收敛与测试补齐归入 N03/N06 实施。

---

## 10. 配套 JSON Schema 与实现边界

本契约配套的 Draft 2020-12 运行时 Schema 位于 `contracts/schemas/`：

- [evidence-anchor.schema.json](../../contracts/schemas/evidence-anchor.schema.json)（P0 已冻结，保持原样）
- [task-spec.schema.json](../../contracts/schemas/task-spec.schema.json)（N02：`TaskSpec`）
- [service-envelope.schema.json](../../contracts/schemas/service-envelope.schema.json)（N02：请求/控制/成功回执/错误信封与 15 接口枚举）
- [report-tree.schema.json](../../contracts/schemas/report-tree.schema.json)（N02：`ReportTree` 与 8 类节点，含 §9.4 `ConflictNode` 双形态）
- [citation-manifest.schema.json](../../contracts/schemas/citation-manifest.schema.json)（N02：`CitationManifest`）
- [validation-policy.schema.json](../../contracts/schemas/validation-policy.schema.json)（N02：`ValidationPolicySpec`）
- [validation-run.schema.json](../../contracts/schemas/validation-run.schema.json)（N02：`ValidationRun`、收窄 `layer_results` 与冻结 9 键 `input_hashes`）

**实现与验证边界**：

- 以上文档与 JSON Schema 属于 N02 设计契约，不代表 `research-core/src/migrations/`、服务层接线（N03–N07）或 G1 故障注入用例（N08）已实现或已运行通过。
- JSON Schema 仅负责结构与局部格式校验；跨字段、项目归属、权限、版本链、DAG 无环、码点引文、冲突判定与 9 键哈希一致性仍由服务层与 V0–V4 验证器负责。
- 既有 [evidence.ts](../../research-core/src/evidence.ts) 与 [report.ts](../../research-core/src/report.ts) 对 §9 冻结口径的代码对齐将在 N03/N06 随测试一并落地。
