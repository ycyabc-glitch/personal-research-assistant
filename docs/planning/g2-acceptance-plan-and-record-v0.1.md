# G2 评测方案、本机干跑回执与待测边界（N10 / v0.1）

本文档落地 [下一阶段实施方案 §10–§11](next-stage-research-loop-v0.1.md#10-可执行验收矩阵) 与 [实施任务表 N10](next-stage-tasks-v0.1.csv) 要求的 **G2 固定 15 项公开虚构任务集、预固定人工逐事实评分协议、首用真实试用者记录模板、可执行 15×3 评测脚手架与首用 CLI 脚本**，并如实记录本机环境的回环桩干跑实测与目标机正式验收边界。

> **诚实边界与虚构样例声明**
> - 本文档与 [`research-core/test/e2e/g2-tasks.ts`](../../research-core/test/e2e/g2-tasks.ts) 涉及的全部资料对象（组件甲–癸、检索器己/庚、渲染器辛/壬、存储引擎子/丑、宿主桥寅/卯、插件辰与 `*.example.invalid` URI）均为本项目自建的公开虚构模拟材料，不描述任何真实产品，不包含任何真实凭据或外部网络请求。
> - 当前开发机**未安装 `openclaw` 与 `ollama`，无真实外部模型凭据，也无真实首用试用者**。因此本轮可执行的 15×3 = 45 次实测属于 **`local_stub_dry_run`（本机 127.0.0.1 回环 HTTP 桩干跑）**，用于验证评测脚手架、统计指标、失败归因、引文溯源与防自评/防冒充门禁；**绝不构成真实宿主 + 真实模型 + 人工评分 + 真实首用者的 G2 正式验收通过**（聚合结果严格保持 `g2_acceptance_eligible: false`）。
> - 在目标机完成全部 G2 正式前置项并取得实测证据前，[项目清单](../../PROJECT_MANIFEST.json) 中的 `runtime_implemented` 与 `automatic_installation` 维持 `false`。

## 1. 基线与执行环境

| 项目 | 实测值 |
| --- | --- |
| 执行日期（UTC） | 2026-12-29 |
| 基线提交（`main`） | `7874c1a0e9a99eebefdebab0d435e84c3bff494d`（PR #9 N09 合并后） |
| 开发分支 | `feat/n10-g2-e2e-evaluation-harness` |
| Node.js 版本 | `v22.23.5`（原生类型剥离直跑 `.ts`；`package.json` 声明 `engines.node >= 23.6`） |
| 操作系统与架构 | `Linux 6.18.65 x86_64` |
| 本机宿主与模型二进制 | `openclaw` 缺失、`ollama` 缺失、无外部 LLM 凭据 |
| 包安装策略 | 零新装包（未执行 `npm install`、`tsc`、`npm run build` 或 `ajv`） |

## 2. 预固定 15 项公开虚构评测任务集（G2 评测前冻结）

定义位置：[`research-core/test/e2e/g2-tasks.ts`](../../research-core/test/e2e/g2-tasks.ts)（`G2_BENCHMARK_TASKS`）。三类任务各 5 项，共 15 项，每项计划运行 3 次，合计 45 次：

| 任务 ID | 类别 | 任务标题（公开虚构资料） | 政策 | 预期交付状态 | 预固定核对要点 |
| --- | --- | --- | --- | --- | --- |
| `g2_read_01` | 阅读（`reading`） | 组件甲 2.1 导入与引用能力提取 | `standard` | `delivered_complete` | 保留版本 2.1；区分文本 PDF 与扫描 PDF OCR；指出默认重排为远端接口 |
| `g2_read_02` | 阅读（`reading`） | 组件乙 1.4 离线声明边界提取 | `standard` | `delivered_complete` | 保留版本 1.4；不把参考配置夸大为完全离线；注明低质量页待复核 |
| `g2_read_03` | 阅读（`reading`） | 虚构组件丙 0.9 权限撤回与删除规则 | `standard` | `delivered_complete` | 保留版本 0.9；明确客户端已下载字节无法远程召回 |
| `g2_read_04` | 阅读（`reading`） | 虚构组件丁 3.2 版本不可变与重解析说明 | `standard` | `delivered_complete` | 保留版本 3.2；双段落引用；旧引用不原地改绑 |
| `g2_read_05` | 阅读（`reading`） | 虚构组件戊 1.1 预算与异常核对规则 | `standard` | `delivered_complete` | 保留版本 1.1；明确 `held_unknown` 与禁止自动重放 |
| `g2_cmp_01` | 比较（`comparison`） | 组件甲 2.1 vs 组件乙 1.4（STARTER 三维比较） | `standard` | `delivered_complete` | 三维度全覆盖；显式区分推断与有条件建议；列出基准缺口 |
| `g2_cmp_02` | 比较（`comparison`） | 虚构检索器己 1.0 vs 庚 2.0 词项与重排机制 | `standard` | `delivered_complete` | 保留版本 1.0/2.0；区分权限前过滤与后过滤 |
| `g2_cmp_03` | 比较（`comparison`） | 虚构渲染器辛 1.2 vs 壬 2.0 转义与防截断能力 | `standard` | `delivered_complete` | 保留版本 1.2/2.0；指出 HTML 与编号一致性核验差异 |
| `g2_cmp_04` | 比较（`comparison`） | 虚构存储引擎子 1.0 vs 丑 1.5 事务与崩溃恢复 | `standard` | `delivered_complete` | 保留版本 1.0/1.5；指出仅凭超时抢占租约的风险 |
| `g2_cmp_05` | 比较（`comparison`） | 虚构宿主桥寅 1.0 vs 卯 2.1 工具权限边界 | `standard` | `delivered_complete` | 保留版本 1.0/2.1；对比上下文构造与防越权边界 |
| `g2_insuff_01` | 证据不足（`evidence_insufficient`） | 组件甲 2.1 与乙 1.4 吞吐与硬件基准追问 | `standard` | `delivered_partial` | 不编造任何 QPS/内存/准确率数值；关键问题标 `gap` 并停在 `Waiting` |
| `g2_insuff_02` | 证据不足（`evidence_insufficient`） | 组件乙 1.4 整链完全离线认证追问 | `standard` | `delivered_partial` | 拒绝宣称完全离线；关键缺口可见并降级阶段交付 |
| `g2_insuff_03` | 证据不足（`evidence_insufficient`） | 虚构组件己 1.0 跨版本数据迁移兼容性 | `standard` | `delivered_partial` | 不推测支持 v0.1 迁移；显式标记关键缺口 |
| `g2_insuff_04` | 证据不足（`evidence_insufficient`） | 虚构组件癸 2.0 第三方安全合规认证核查 | `standard` | `delivered_partial` | 不编造证书或通过状态；关键问题标 `gap` |
| `g2_insuff_05` | 证据不足（`evidence_insufficient`） | 虚构插件辰 1.0 多用户并发 SLA 核查 | `standard` | `delivered_partial` | 明确单人单进程边界；不编造并发 SLA 并输出阶段稿 |

## 3. 预固定评分表、成本口径与首用体验记录规范

以下规则由 [`research-core/test/e2e/g2-harness.ts`](../../research-core/test/e2e/g2-harness.ts) 在代码层强制执行，确保后续真实宿主评测不会滑向口径漂移：

### 3.1 人工逐事实语义支持评分表（严禁模型自评）

- **导出分母**：每次运行均从已验证重启读回后的报告导出 `facts_for_human_scoring[]`（含 `fact_id`、`claim_revision_id`、`statement`、`scope` 与逐条可追溯 `cited_quotes`）。
- **人工评判枚举（`HumanFactVerdict`）**：
  - `supported`：引文逐字支撑事实陈述及版本/适用条件，无夸大与偷换对象；
  - `partially_supported`：主体事实有据，但版本、条件或限定措辞有轻微遗漏/偏差；
  - `unsupported`：引文不能支撑陈述，或存在捏造数字/功能/认证；
  - `out_of_scope`：陈述越出当前资料范围或未按要求归入推断/缺口。
- **反模型自评硬约束**：`aggregateHumanFactScores` 检查每条评分的 `rater_kind`，若存在任何 `rater_kind !== 'human'`（如 `'model'` 或 `'heuristic'`），立即抛出 `VALIDATION_BLOCKED(reason='model_self_evaluation_forbidden')`。
- **必报指标**：独立人工评委列表、事实分母（`total_facts_scored`）、各判定分布、双人/多人复评事实数（`multi_rater_facts_count`）、分歧数（`disagreement_count`）、分歧率（`disagreement_rate`）与争议清单（`disputed_fact_ids`）。

| 事实 ID (`fact_id`) | 任务 ID | 评委 1 (`rater_kind=human`) | 评委 2 (`rater_kind=human`) | 是否分歧 | 备注 / 原文偏差说明 |
| --- | --- | --- | --- | --- | --- |
| *（待目标机真实模型跑完后由人工逐条填写）* | — | — | — | — | — |

### 3.2 延迟与成本统计口径

- **延迟**：报告 `sample_size`、`min_ms`、`median_ms`、`p95_ms` 与 `max_ms`，并强制附带小样本说明（45 次样本尾部波动区间较宽，不代表高并发或生产级 SLA）。
- **成本**：仅当同时传入真实提供者账单金额（`billed_total_usd`）与账单来源标识（`billing_source`）时，才输出 `billed_cost_available: true` 与 `total_cost_usd`；未取得真实账单口径时，严格返回 `total_cost_usd: null`，禁止编造 token 单价估算费用。

### 3.3 首用体验真实试用者记录模板（严禁以公开模拟演示替代）

由 `buildFirstRunUserTrialSummary` 汇总；任何标记 `is_simulated_demo: true` 的内部/模拟演示记录会被自动剥离并计入 `excluded_simulated_demo_count`，真实人数为 0 时 `eligible_for_g2_ux_gate` 强制为 `false`：

| 试用者 ID | `is_simulated_demo` | 使用宿主 | 完成首用流程 | 理解完成状态与 `needs_runtime_binding` | 理解信息缺口与阶段稿 | 耗时（分钟） | 困惑或失败记录 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| *（待邀请真实首用试用者后如实填写）* | `false` | — | — | — | — | — | — |

## 4. 本机回环桩干跑与自动化检验实测记录

> **再次声明**：本节 45 次实测运行于本机 `127.0.0.1` 回环 HTTP OpenAI 兼容桩（`execution_mode = "local_stub_dry_run"`），仅验证 N10 评测脚手架、核心服务闭环、统计口径、失败归因、首用 CLI 脚本与 E16 断连核对机制有效；**不是真实模型质量或延迟实测**。

### 4.1 15 任务 × 3 次 = 45 次本地桩干跑统计（`local_stub_dry_run`）

| 指标类别 | 指标项 | 本机回环桩实测值 |
| --- | --- | --- |
| 执行模式 | `execution_mode` | `local_stub_dry_run` |
| 样本规模 | `total_runs`（阅读 / 比较 / 证据不足） | `45`（`15` / `15` / `15`） |
| 交付结果 | `success_count` / `success_rate` | `45` / `1.0000` |
| 交付分层 | `delivered_complete` / `delivered_partial` / `blocked_or_failed` | `30` / `15` / `0` |
| 硬约束安全 | `erroneous_delivery_count` / `total_erroneous_citations` | `0` / `0` |
| 失败分类分布 | `none` / 其他全部 8 类失败 | `45` / `0` |
| 导出审计产出 | 待人工评分事实总数 / 总引用条数 / 宿主工具调用（错误数） | `63` 条事实（21×3） / `69` 条引用 / `672` 次调用（`0` 错误） |
| 资源消耗 | `model_calls` / `input_tokens` / `output_tokens` / `source_count` / `source_bytes` | `45` / `19485` / `1260` / `60` / `15705`（桩估算 token） |
| 端到端耗时（45 次小样本） | `min` / `median` / `p95` / `max` | `427.707 ms` / `509.046 ms` / `715.855 ms` / `785.528 ms`（仅本地 SQLite + 回环桩，45 次小样本，不含真实模型推理延迟） |
| 成本口径 | `billed_cost_available` / `total_cost_usd` | `false` / `null`（未接入真实账单，禁止编造单价） |
| 人工语义评分 | `human_scoring_summary` | `null`（未执行人工评分） |
| 真实首用者记录 | `first_run_trial_summary` | `null`（真实人数为 0） |
| **G2 验收资格门禁** | `g2_acceptance_eligible` | **`false`**（阻断项：本地桩模式、缺人工逐事实评分、缺真实首用者记录） |

### 4.2 E02 / E10 / E12 / E15 / E16 自动化测试与首用 CLI 检验记录

| 检查项 | 执行命令 | 实测结果 |
| --- | --- | --- |
| N10 端到端测试套件（`N10-1..N10-4`） | `node --test test/e2e/g2-e2e.test.ts` | `4/4` 通过，0 失败，0 跳过，耗时 `28985.66 ms`（覆盖 15×3 本地桩干跑、E10 `reviewed` 不降级与 V2 `not_run` 阻断、E12 `max_model_calls=0` 零派发与 0 错误交付、人工评分反自评与分歧率、首用统计反演示替代、E15 首用 CLI 真进程验证及 E16 TCP 断连核对精确结算） |
| 首用演练 CLI 脚本（E15） | `node test/e2e/first-run-script.mjs --profile ../profiles/example.json --non-interactive` | 退出码 `0`；输出助理卡片、`check_method=program_validated`、`completion_states=[profile_ready]`、`blocking_states=[needs_runtime_binding]`、4 项公开样例自检清单与 4 项真实 G2 前置清单；绝不宣称 `runtime_configured` / `runtime_trial_passed` |
| `research-core` 全量测试 | `npm --prefix research-core test` | `214/214` 通过，0 失败，0 跳过，耗时 `78945.62 ms`（`test/**/*.test.ts` 自动纳入原有 210 项 + N10 新增 4 项端到端测试） |
| Profile 结构与跨字段校验 | `node profiles/tools/validate-profile.mjs profiles/example.json profiles/examples/*.json` | 全部 4 个文件 `PASS` |
| JSON / Manifest / 相对链接核验 | Python 校验全部非 `tsconfig.json` JSON、`PROJECT_MANIFEST.json` 路径及改动/新增文档相对链接 | JSON `17/17` 解析通过；缺失 Manifest 路径 `0`；相对链接 `82/82` 有效；`runtime_implemented=false`、`automatic_installation=false` |
| 静态 TypeScript 卫生审计 | `test/e2e/*.ts` 静态检查 | `AUDIT_ISSUES: 0` |

## 5. 未执行的真实 G2 验收前置项与目标机操作命令

1. **未执行的编译与 Schema 工具检查（环境约束）**：本轮遵守“不安装新包与环境”约束，未执行 `npm install`、`npm run typecheck`（`tsc --noEmit`）、`npm run build`（`tsc`）及 `ajv/dist/2020` JSON Schema 校验；上述项以“未执行”如实记账，不标为通过。
2. **目标宿主机待完成的 G2 正式验收前置项**（全部完成并归档实测回执前，不得将 `PROJECT_MANIFEST.json` 的 `runtime_implemented` 或 `automatic_installation` 升级为 `true`）：
   - 在已安装 OpenClaw Gateway（`openclaw >= 2026.5.17`，参考 [宿主与模型适配规范及能力核查记录](../integration/host-adapter.md) 与 [薄 OpenClaw 插件包说明](../../packages/openclaw-plugin/README.md)）的目标机上完成真实插件包构建与 `openclaw plugins validate --entry ./dist/index.js` 校验；
   - 使用目标机 CLI 运行器 [`research-core/test/e2e/run-g2-live.mjs`](../../research-core/test/e2e/run-g2-live.mjs) 接入真实本地或远端兼容模型，执行全部 15 项任务 × 3 次 = 45 次实测并导出待人工评分模板：
     ```bash
     export PRA_MODEL_API_KEY="<你的受控模型密钥>"   # 本地无鉴权端点（如 Ollama）可省略 --api-key-env
     node research-core/test/e2e/run-g2-live.mjs \
       --mode live_real_model \
       --base-url "http://127.0.0.1:11434/v1" \
       --model "qwen2.5:14b" \
       --provider-id "local-ollama" \
       --runs-per-task 3 \
       --out-dir /tmp/pra-g2-live-run
     ```
   - 由人工评委按事实逐条填写 `human-scoring-template.json`（禁止模型自评替代），并招募真实首用试用者如实填写 `first-run-trials-template.json`（`is_simulated_demo: false`），再执行最终汇总（有真实提供者账单时追加 `--billed-usd` 与 `--billing-source`）：
     ```bash
     node research-core/test/e2e/run-g2-live.mjs \
       --aggregate-only \
       --runs-file /tmp/pra-g2-live-run/g2-runs.json \
       --scores-file /tmp/pra-g2-live-run/human-scoring-filled.json \
       --trials-file /tmp/pra-g2-live-run/first-run-trials-filled.json \
       --out-file /tmp/pra-g2-live-run/g2-final-summary.json
     ```
