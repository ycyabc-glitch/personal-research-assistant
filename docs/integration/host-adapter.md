# 单一聊天宿主与模型适配规范及能力核查记录（N09 / v0.1）

本文档落实 [下一阶段实施方案（N09）](../planning/next-stage-research-loop-v0.1.md#9-任务清单与文件级交付) 与决策 `D-N03`：记录对候选单一聊天宿主 **OpenClaw** 官方文档与版本的实测核查、宿主/模型端口隔离契约（[`src/ports/host.ts`](../../research-core/src/ports/host.ts) 与 [`src/ports/model.ts`](../../research-core/src/ports/model.ts)）、能力不足时的替代降级路径（E15）、网络响应丢失核对协议（E16），以及进入 G2（N10）前的明确边界。

> **诚实状态声明**
> - 本文档中的 OpenClaw 能力与限制基于 **2026-12-29** 对 OpenClaw 官方文档与 GitHub Releases 的核查；本地验证环境（`Node v22.23.5` / `Linux 6.18.65 x86_64`）**未安装** `openclaw`、`ollama` 或真实模型凭据，也未运行 `npm install` 安装 `openclaw` / `typebox`。
> - 因此，N09 已交付零依赖的 `HostPort` / `ModelPort` 适配实现、纯文本粘贴降级适配器（E15）与本机真实回环 HTTP 断连重连探针（E16）；**真实 OpenClaw Gateway 插件加载（`openclaw plugins validate`）与真实模型 15×3 / 首用体验评测仍属于 G2（N10）前置待测项**，[PROJECT_MANIFEST.json](../../PROJECT_MANIFEST.json) 中的 `runtime_implemented` 与 `automatic_installation` 维持 `false`。

---

## 1. OpenClaw 能力核查与版本记录（2026-12-29）

### 1.1 核查来源与版本基线

| 核查项 | 实测记录 |
| --- | --- |
| 核查日期（UTC） | 2026-12-29 |
| 核查到的最新 OpenClaw 发布版本 | `openclaw/openclaw` `v2026.12.23`（GitHub Releases）；官方文档站点标注 `v2026.12.21`（部分页面 `v2026.12.17` / `v2026.12.15`） |
| 核查到的工具插件 SDK 最低版本 | `openclaw >= 2026.5.17`（导出 `openclaw/plugin-sdk/tool-plugin`；需同时携带运行时依赖 `typebox`、`openclaw.plugin.json` 与编译后 ESM 入口 `./dist/index.js`；官方推荐 Node 26） |
| 官方核查来源 | `https://docs.openclaw.ai/plugins/tool-plugins`、`https://docs.openclaw.ai/plugins/sdk-overview`、`https://docs.openclaw.ai/automation/hooks/event-types`、`https://docs.openclaw.ai/gateway/protocol/rpc-session-control`、`https://github.com/openclaw/openclaw/releases` |
| 本机实测环境探针 | `openclaw`：**未安装**；`ollama`：**未安装**；`node`: `v22.23.5`（当前 `research-core/package.json` 声明 `engines.node >= 23.6`） |

### 1.2 能力逐项对照与缺口结论

| 能力维度 | OpenClaw 官方文档已证实能力 | 核查发现的限制 / 缺口 | 本项目适配策略与替代路径 |
| --- | --- | --- | --- |
| **API 稳定性** | 提供 `defineToolPlugin` 与 `api.registerTool({ contextVersion: 2 })` | 官方明确警告：**全部 `openclaw/plugin-sdk/*`、Hook 与运行时 API 均为 experimental，跨版本可能破坏兼容**，必须锁死目标版本 | 严格执行 `D-N03`：核心业务与端口零依赖 OpenClaw SDK；未来真实插件壳层作为薄包装（`packages/openclaw-plugin/` 或独立入口）锁定单一 OpenClaw 版本 |
| **身份与实时授权终检** | `OpenClawPluginToolContext<2>` 提供 `requesterProfile?.id`、`requesterSenderId`、`senderIsOwner`、`inputProvenance`、`sandboxed`、`runId`，以及同步守卫 `assertInvocationCurrent()` / `assertMemoryAudienceCurrent?()` / `assertInputCommitAllowed` | 1. 官方明确 `toolContext` 只是策略事实、非最终权限；后台唤醒（`internal_system`）永不是 owner 回合，外部 steer 后不再背书 owner。<br>2. OpenClaw **不原生维护** Research Core 的 `project_id`、细粒度 `corpus`/`source_version`/`task` `grants[]` 与 `policy_epoch` | [`ResearchCoreHostBridge`](../../research-core/src/ports/host.ts) 仅经宿主侧 `resolvePolicy(identity)` 构造可信 `RequestContext`，拒绝 payload 中任何 `project_id`/`grants`/`policy_epoch` 字段；写入前同步执行 `assertInvocationCurrent()` 与 `assertMemoryAudienceCurrent()`（异步监听器中须用 `AsyncLocalStorage.snapshot()` 绑定上下文） |
| **工具返回值与防模型改写直交** | 1. 支持 `outputSchema`、`optional: true`（需用户显式白名单）与 `executionMode: "sequential"`。<br>2. 支持 `canDeliverSourceReply: true` 配合 `details.sourceReply` 直接交付报告而不经模型二次改写。<br>3. 支持 `resultContentSource: "network"` 标记网络污染 | **保留键冲突陷阱**：OpenClaw 保留 `details` 顶层的 `status`、`ok`、`success`、`error`、`timedOut`、`exitCode` 判定调用成败；直接把领域 `status`（如 `reconciling` / `Waiting` / `blocked`）放顶层会被误判 | 统一封装为 [`HostToolResultEnvelope`](../../research-core/src/ports/host.ts)：成功返回 `{ ok: true, request_id, tool_name, data, source_reply? }`，失败返回 `{ ok: false, request_id, tool_name, error }`，绝不在顶层暴露领域 `status`；`report.deliver` 在 `can_deliver_direct_reply=true` 时附带 `source_reply` 原文直交 V4 验证后的 Markdown |
| **取消与中止信号** | 工具 `execute` 接收 `AbortSignal`；`/stop`、`chat.abort`、`sessions.abort`、`/acp cancel` 触发 awaited 的 `command:stop` Hook | **关键缺口**：官方文档明确 **`command:stop` 不会在进程中断（interrupts）、重启（restarts）或 watchdog 触发时发出**；且 `gateway:shutdown` 最多仅等待 1 秒 | 取消安全**绝不单靠 OpenClaw Hook**：`handleHostAbort` 仅作为尽快通知路径，调用 `cancelResearchTaskService` 原子递增 `control_revision` 与 `lease_generation` 并触发 `runner.notifyCancelled` + 在途 `AbortController`；进程崩溃与 watchdog 仍完全由 Research Core 的 `SingleProcessRunner` PID 存活锁与重启恢复兜底 |
| **网络断连与幂等** | `chat.send.idempotencyKey` 对用户发言做索引去重（冲突返回 `chat-request-conflict`） | `message:sent` 文档明确：**缺失事件既不证明成功也不证明失败，禁止盲目重发**；且 OpenClaw 不替插件完成工具/模型预算的防重与防漏记账 | 所有写命令由 Research Core 的 `idempotency_key` + `operation.inspect` 护航；模型网络断连由 [`OpenAiCompatibleModelAdapter`](../../research-core/src/ports/model.ts) 统一报 `RESULT_UNKNOWN`、保留 `held_unknown`，重连后经 `reconcileInvocation(external_request_id)` + `reconcileOperationAttempt` 精确结算 |
| **无工具 / 纯文本粘贴宿主** | OpenClaw 需本地 Gateway、Node 26 与管理员权限 | 普通网页聊天窗口或受限会话无法安装插件、读取仓库或访问本地文件系统 | 提供 [`PasteOnlyChatHostAdapter`](../../research-core/src/ports/host.ts) 与 [`loadAssistantProfileInFreshSession`](../../research-core/src/ports/host.ts)（见 §3，E15 替代路径），明确区分对话试用与本地运行状态 |

---

## 2. 单一宿主与模型端口隔离架构（D-N03）

```mermaid
flowchart LR
    U["用户 / 聊天宿主（OpenClaw 或纯文本降级）"] --> HP["HostPort: ResearchCoreHostBridge / PasteOnlyChatHostAdapter"]
    HP -->|"可信 RequestContext + WriteControl + payload"| RC["Research Core 15 接口与 SingleProcessRunner"]
    RC -->|"V2 SemanticReviewProvider"| MP["ModelPort: OpenAiCompatibleModelAdapter"]
    MP -->|"HTTP POST + X-Request-Id + AbortSignal"| LLM["OpenAI 兼容本地或远端模型端点"]
    MP -.->|"断连后只读核对 GET /requests/{id} (E16)"| LLM
```

### 2.1 `HostPort`（[`research-core/src/ports/host.ts`](../../research-core/src/ports/host.ts)）

- **`HostCapabilities`**：显式声明宿主 6 项真实能力（`can_read_repository`、`can_write_files`、`can_invoke_tools`、`can_stream_abort_signal`、`can_deliver_direct_reply`、`supports_local_runtime`），禁止默认假设能力存在。
- **`ResearchCoreHostBridge`**：
  - 构造可信 `RequestContext`：仅从宿主核验的 `HostSessionIdentity` 与可信策略解析器 `resolvePolicy` 获取 `project_id`、`grants`、`policy_epoch`；若工具 `payload` 夹带 `project_id`、`principal_id`、`principal_kind`、`grants`、`policy_epoch` 任一键，直接拒绝 `VALIDATION_BLOCKED(reason='context_spoofing_rejected')`。
  - OpenClaw v2 终检守卫：调用任何 Research Core 服务前同步执行 `identity.assertInvocationCurrent?.()` 与 `identity.assertMemoryAudienceCurrent?.()`，失败即阻断为 `ACCESS_REVOKED(reason='host_invocation_guard_failed')`。
  - 管理命令边界：`snapshot.revoke` 等管理命令调用 `requireNonModelPrincipal`，禁止 `principal_kind='model'` 触发。
  - 原文直交：`report.deliver` 成功后，当 `can_deliver_direct_reply=true` 时经 `readDeliveredArtifactService` 读回 V4 校验通过的 Markdown 字节，附于 `source_reply: { text, final: true }`，对应 OpenClaw `canDeliverSourceReply: true`。
  - 取消联动：`createTaskAbortSignal(taskId)` + `handleHostAbort(...)` 在 `cancelResearchTaskService` 提交后同步触发 `runner.notifyCancelled(ids)` 并中止任务关联的全部在途 `AbortController`。
  - 工具调用账本：`getToolCallLedger()` 完整记录每次工具调用的 `request_id`、`idempotency_key`、成败、错误码、原因与耗时。
- **未来薄 OpenClaw 插件壳层接线方式（G2 / N10 目标机实施）**：
  - 使用 `api.registerTool({ contextVersion: 2, create(context) { ... } })` 注册 Research Core 工具，将 `context.assertInvocationCurrent` 与 `context.assertMemoryAudienceCurrent` 经 `AsyncLocalStorage.snapshot()` 绑定到 `HostSessionIdentity`；
  - 将 `command:stop` Hook 与 `execute(..., signal)` 接入 `bridge.handleHostAbort`；
  - 将 `report.deliver` 标记 `canDeliverSourceReply: true`、`catalogMode: "direct-only"` 与 `executionMode: "sequential"`。

### 2.2 `ModelPort`（[`research-core/src/ports/model.ts`](../../research-core/src/ports/model.ts)）

- **`OpenAiCompatibleModelAdapter`**：基于 Node 原生 `fetch` 与 `AbortController` 实现，零外部 npm 依赖；每次请求绑定稳定 `external_request_id`（同时发送 `X-Request-Id` 与 `X-Idempotency-Key`）。
- **严格错误分级（E16）**：
  - 调用前预算预检（`remaining_budget` 不足）或预取消 → 零网络发出，抛出 `BUDGET_EXHAUSTED` / `VALIDATION_BLOCKED` 并记录 `usage = 0`。
  - HTTP `4xx`（不含 `408`/`429`）→ 远端明确拒绝，记录 `status='failed'`、`usage = 0`。
  - HTTP `408`/`429`/`5xx`、超时、发出后中止、TCP 断连或响应 JSON 截断 → 一律归入 `RESULT_UNKNOWN`，记录 `status='result_unknown'`（`usage: null`），交由上层 `SingleProcessRunner` 保持 `reconciling` + `held_unknown`。
- **只读重连核对**：`reconcileInvocation(external_request_id)` 仅执行 `GET` 查询远端幂等回执与实测 `prompt_tokens`/`completion_tokens`，将 `reconciled_succeeded`/`reconciled_failed` 写入 `getInvocationLedger()`，再经 `modelUsageToBudgetTotals(usage)` 交由 `runner.reconcileOperationAttempt` 一次性精确结算预算。
- **V2 语义复核桥接**：`createModelPortSemanticReviewer` 实现 `SemanticReviewProvider`（`provider_kind='model'`），强制拦截模型输出中任何伪造 `method='human'`（`A16`：`model_cannot_claim_human_review`）；若模型返回非 JSON 自由文本，如实降级为 `status='unavailable'`（使 V2 记为 `not_run`，绝不标 `passed`）。

---

## 3. 替代降级路径：新会话配置加载与纯文本粘贴宿主（E15）

当用户所在聊天宿主无法安装 OpenClaw、无法读取仓库链接或没有本地文件/工具权限时，按 [CHAT_START.md](../../CHAT_START.md) 与 [completion-states.md](../../onboarding/completion-states.md) 执行降级路径：

1. **新会话加载配置**：调用 [`loadAssistantProfileInFreshSession`](../../research-core/src/ports/host.ts)（或 [`PasteOnlyChatHostAdapter.loadProfileFromText`](../../research-core/src/ports/host.ts)）对粘贴的 `AssistantProfile` JSON 运行与 [`validate-profile.mjs`](../../profiles/tools/validate-profile.mjs) 完全一致的 8 项结构与跨字段校验：
   - 仅结构/跨字段校验可标为 `check_method: 'program_validated'`，并显式说明校验范围；
   - 无法读取仓库且未提供样例正文时，显式返回阻塞状态 `blocked_on_project_read` 并提示复制 [samples/STARTER.md](../../samples/STARTER.md)；
   - 只要 `capabilities.supports_local_runtime === false` 或 `runtime_binding_status !== 'bound'`，**即使配置文本自称 `bound` 或 `future_runtime: "local_private"`，仍强制保留 `needs_runtime_binding`，严禁输出 `runtime_configured` 或 `runtime_trial_passed`**。
2. **对话试用评估**：用户粘贴公开模拟样例完成试用后，[`PasteOnlyChatHostAdapter.evaluatePastedStarterTrial`](../../research-core/src/ports/host.ts) 检查段落引用、版本条件、推断/建议区分与缺口展示，如实返回并存状态 `['profile_ready', 'conversation_trial_passed']` + `['needs_runtime_binding']`，且将试用语义检查标为 `trial_check_method: 'self_checked'`。
3. **工具缺失不伪装**：若尝试在该宿主上执行本地工具（如 `report.deliver`），`requestLocalToolExecution` 直接抛出 `VALIDATION_BLOCKED(reason='host_lacks_local_runtime')`。

---

## 4. 15 个冻结接口暴露与权限矩阵

| 工具名 | 同步/异步 | 允许模型提出 payload | 需 `WriteControl` | 备注与 OpenClaw 映射要点 |
| --- | --- | --- | --- | --- |
| `research.create` | 同步 | 可由宿主确认后发起 | 是 | `optional: true`，创建任务与初始规格 |
| `research.revise` | 同步 | 仅在用户确认规格/预算变更后 | 是（含 `expected_revision` / `expected_spec_revision`） | 递增受影响操作 `lease_generation` |
| `research.inspect` | 只读查询 | 是 | 否 | 领域 `status` 置于 `data.status`，避免顶层冲突 |
| `source.ingest` | 异步（`async_accepted`） | 是（仅受控 `upload_ref`/`approved_uri`） | 是 | 禁止任意本地路径与 `file://`；外网结果标记 `resultContentSource: "network"` |
| `evidence.search` | 同步（写审计） | 是 | 是 | 权限前过滤、零 IDF 侧信道、展示前复查 |
| `evidence.anchor.create` | 同步 | 是 | 是 | 码点 span 与 `quote_sha256` 严格校验 |
| `claim.propose` | 同步 | 是 | 是 | 默认 `unverified`，支持 A14 修订与依赖 |
| `evidence.link.propose` | 同步 | 是 | 是 | A10 范围校验；模型不可填人工复核 |
| `snapshot.seal` | 同步 | 是 | 是（含 `expected_revision` / `expected_spec_revision`） | 封存不可变研究快照 |
| `report.compose` | 同步 | 是 | 是 | 仅接受 `sealed` 快照，产出 `draft` |
| `report.validate` | 异步（`async_accepted`） | 是 | 是 | V0–V4 验证，禁止切换弱政策 |
| `report.deliver` | 同步（12 步短事务） | 须具备 `deliver` 授权 | 是（含 `expected_revision`） | 推荐配 OpenClaw `canDeliverSourceReply: true` 直交验证后正文 |
| `research.resume` | 同步 | 经宿主核对/确认后 | 是（含 `expected_revision`） | `reconciling` 期间绝不自动重放 |
| `research.cancel` | 同步 | 经宿主 `/stop` 或用户取消 | 是（含 `expected_revision`） | 原子递增 `control_revision` 与 `lease_generation` 并中止在途请求 |
| `operation.inspect` | 只读查询 | 是 | 否 | 如实返回六值状态，绝不把 `accepted` 显示成 `completed` |
| `snapshot.revoke`（管理命令） | 管理命令 | **禁止 `principal_kind='model'`** | 否 | 仅可信人类/服务主体可调（`interfaces.md §2` 末段） |

---

## 5. N09 契约探针实测记录（Node `v22.23.5` / `Linux 6.18.65 x86_64`）

探针套件位于 [`research-core/test/ports-n09.test.ts`](../../research-core/test/ports-n09.test.ts)，实测执行结果：

- `node --test test/ports-n09.test.ts test/index.test.ts`：**`7/7` 通过**（N09 探针 5 项 + N01 入口导出 2 项），0 失败，0 跳过，耗时 `2774.47 ms`；
- `npm --prefix research-core test`：**`210/210` 通过**（原有 205 项 + N09 新增 5 项），0 失败，0 跳过，耗时 `49121.72 ms`；
- 静态 TypeScript 卫生审计：0 项问题（零新装包约束下未执行 `npm install`、`tsc --noEmit`、`npm run build` 与 `ajv/dist/2020`，如实记为未执行）。

逐项探针覆盖：

- **`N09-1`（E15）**：新会话加载仓库真实 [`profiles/example.json`](../../profiles/example.json)、拦截伪造 `bound` 与非法配置、纯文本粘贴试用产出诚实双状态并拒绝伪装本地工具。
- **`N09-2`（工具/权限/OpenClaw v2 守卫/A16）**：拦截 payload 上下文伪造、拦截模型调用 `snapshot.revoke`、模拟 OpenClaw `assertInvocationCurrent()` 失效阻断写入、核验 `HostToolResultEnvelope` 不含顶层 `status` 且 `report.deliver` 输出 `source_reply` 原文直交、核验 `ModelPort` 语义复核拦截 `method='human'` 与非 JSON 降级为 `V2='not_run'`。
- **`N09-3`（取消与预算边界）**：真实本机 `node:http` 慢端点上验证预算预检零发出（`BUDGET_EXHAUSTED`）与宿主 `/stop`（`handleHostAbort`）立即中止在途 HTTP 模型请求并如实记为 `RESULT_UNKNOWN`（不断言零消耗）。
- **`N09-4`（E16-A 模型断连重连核对）**：真实本机 `node:http` 模型端点在服务端完成推理并保存回执后执行 `req.socket.destroy()` 断连；验证转入 `reconciling` + `held_unknown`、重连 `reconcileInvocation` 拉取精确 `640/180` token 用量并经 `reconcileOperationAttempt` 唯一结算、服务端推理次数严格为 `1`、模型账本同时保留初次断连与核对成功记录。
- **`N09-5`（E16-B 宿主工具交付断连重连核对）**：真实本机 `node:http` 宿主网桥在 `report.deliver` T2 提交后执行 `req.socket.destroy()` 断连；验证 [`HttpHostBridgeClient`](../../research-core/src/ports/host.ts) 抛 `RESULT_UNKNOWN` 并记账，重连按原幂等键重放返回同一 `delivery_id` 与 `source_reply`、`operation.inspect` 确认为 `succeeded`、`delivery_receipt` 严格为 `1` 行。

---

## 6. 薄插件壳层进展与进入 G2 正式验收的前置条件（目标机待执行）

1. **薄 OpenClaw 插件包壳层已落盘（待目标机真实校验）**：[`packages/openclaw-plugin/`](../../packages/openclaw-plugin/README.md) 已实现原生 `openclaw.plugin.json`、`package.json`（`openclaw.extensions` / `openclaw.runtimeExtensions` / `compat.pluginApi >= 2026.5.17`）、15 个 `pra_*` 工具的 `contextVersion: 2` 工厂、`AsyncLocalStorage.snapshot()` 守卫绑定、`details.sourceReply` 原文直交、顶层保留键零冲突检查、`command:stop` 与 `gateway:shutdown` Hook，并通过模拟宿主契约探针（`npm --prefix packages/openclaw-plugin test`）。**仍须在安装有真实 OpenClaw（例如 `v2026.12.23` 与 Node ≥ 24.16.0 / 推荐 Node 26）的目标机上执行 `npm install && npm run build && openclaw plugins validate --entry ./dist/index.js`**。
2. **接入真实模型提供方**：本地 Ollama / vLLM 或受控远端兼容端点，密钥仅经环境变量名（`modelApiKeyEnvVar` / `--api-key-env`）或宿主 SecretRef 注入，绝不入库或回显。
3. **执行 G2 正式评测与首用试验**：
   - 使用 [`research-core/test/e2e/run-g2-live.mjs`](../../research-core/test/e2e/run-g2-live.mjs) 在目标机执行阅读、比较、证据不足各 5 个任务共 15 任务 × 3 次（45 次实测），导出人工评分空白模板并由人工评委按事实逐条评分（`--aggregate-only --scores-file ...`），报告成功率、错误引用数、完整/阶段交付数、失败类别、调用量、token 与 45 次延迟分布（中位数与 p95，声明小样本限制）；
   - 邀请真实试用者完成首用流程并经 `--trials-file` 如实汇总（排除模拟演示）；
   - 仅在取得上述全部 G2 执行证据（`g2_acceptance_eligible === true`）后，才评估是否将 `PROJECT_MANIFEST.json` 的 `runtime_implemented` 升级。
