# Personal Research Assistant

通过普通聊天配置适合自己的研究与知识管理助理。

**当前阶段：对话流程原型、研究内核服务与宿主/模型端口及 G2 评测脚手架。** 本仓库提供上手说明、配置 Schema、工作流模板、公开样例、P0/N02 契约文档、Research Core 持久化/异步恢复/验证交付/词项检索服务、N08 G1 工程闭环测试、N09 宿主与模型适配端口，以及 N10 首用演练脚本与 G2 15×3 评测脚手架。实装 OpenClaw Gateway 插件运行态、真实模型与人工评分的 G2 正式验收、真实首用者试用、完整本地运行服务及图形化导入向导尚未完成（`runtime_implemented: false`、`automatic_installation: false`）。

## 从这里开始

把本仓库链接交给你常用的聊天智能体，并发送：

> 请阅读这个项目的 CHAT_START.md。我想配置一个适合自己的研究助理。请用少量问题了解我的用途、资料类型和输出偏好，生成助理卡片与配置，再用仓库中的公开样例带我完成一次试用。请区分配置生成、对话试用和本地运行的完成状态。

如果聊天智能体无法读取链接，打开 [CHAT_START.md](CHAT_START.md)，将内容复制到对话中。无需先选择显卡、数据库或模型端口。

## 你会得到什么

- 一张可直接修改的助理卡片。
- 一份可保存的 [专属配置档案](profiles/example.json)。
- 资料阅读、技术比较或专题研究的默认工作方式。
- 一次使用 [公开模拟资料](samples/STARTER.md) 的对话试用。

“专属”体现为研究步骤、报告结构、语言和追问方式。实际工具、持久记忆与后台执行取决于所使用的宿主及后续运行环境。

## 三种完成状态

| 状态 | 实际含义 |
| --- | --- |
| 配置就绪 | 需求与偏好已整理，并记录检查方法 |
| 对话试用通过 | 当前会话实际完成了样例任务并检查依据 |
| 本地运行就绪 | 目标环境已完成绑定并通过运行验证；尚待实现 |

生成 JSON 不代表已经部署。初次配置和试用只需要公开样例，不需要上传私人知识库或提供密码、cookie、API key。

## 设计方向

研究结果应能沿着“报告 → 结论 → 证据片段 → 资料版本”回到原文，并明确呈现推断、条件和资料缺口。

拟议运行架构采用 OpenClaw 作为交互与主 Agent 底座，Research Core 管理资料、证据、任务和报告验证。该架构仍需适配验证。

详见 [架构与路线图](docs/ARCHITECTURE.md) 与 [完整设计和研究文档索引](docs/README.md)。

## 仓库导航

| 文件 | 用途 |
| --- | --- |
| [CHAT_START.md](CHAT_START.md) | 普通聊天的配置与试用流程 |
| [PROJECT_MANIFEST.json](PROJECT_MANIFEST.json) | 当前入口、能力和实现状态 |
| [profiles/assistant-profile.schema.json](profiles/assistant-profile.schema.json) | 专属配置的结构约束与校验规则 |
| [profiles/example.json](profiles/example.json) | 不含凭据和私有正文的配置示例 |
| [onboarding/](onboarding/) | 三问流程与完成状态说明 |
| [workflows/research/](workflows/research/) | 资料阅读、技术比较、专题研究模板 |
| [samples/STARTER.md](samples/STARTER.md) | 可直接复制的模拟资料与首个任务 |
| [samples/expected-results.md](samples/expected-results.md) | 样例预期结果与自检对照 |
| [contracts/](contracts/) | P0 与 N02 契约冻结：锚点、任务规格、服务信封、报告树、引用清单与验证 Schema |
| [research-core/](research-core/) | 研究内核基础/核心服务（N01–N07）、G1 闭环测试（N08）、宿主/模型端口（N09）与 G2 评测脚手架/CLI 运行器（N10） |
| [packages/openclaw-plugin/](packages/openclaw-plugin/) | 薄 OpenClaw 原生插件壳层（`openclaw.plugin.json`、15 工具 v2 工厂、`command:stop`/关机 Hook 与模拟宿主契约探针；待目标机 `openclaw plugins validate`） |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 产品边界、研究内核和实施路线 |
| [docs/README.md](docs/README.md) | 全部架构、30 天计划、完整蓝图与研究资料索引 |
| [docs/design/](docs/design/) | 设计文档 v0.1–v0.3 归档全文 |
| [AGENTS.md](AGENTS.md) | 面向编程智能体的维护说明 |

## 下一步

实施方案见 [下一阶段：可恢复的研究闭环与聊天宿主接入](docs/planning/next-stage-research-loop-v0.1.md) 和 [N01–N10 任务表](docs/planning/next-stage-tasks-v0.1.csv)。当前已完成并有实测回执的阶段：

- **研究内核服务与 G1 工程闭环（N01–N08）**：已完成持久化服务、异步恢复、受约束 Markdown 渲染、V0–V4 验证交付、权限前过滤词项检索与覆盖 E01–E14 的集成/进程退出恢复测试，见 [G1 工程闭环验收执行回执](docs/planning/g1-acceptance-record-v0.1.md)。
- **单一聊天宿主/模型适配端口与 OpenClaw 薄插件壳层（N09+）**：已完成零依赖 `HostPort`/`ModelPort`、纯文本粘贴降级、E15/E16 本机探针及对齐 OpenClaw `v2026.12.23` 规范的薄插件包壳层（[packages/openclaw-plugin/](packages/openclaw-plugin/)，含模拟宿主 v2 契约探针测试），见 [宿主与模型适配规范及能力核查记录](docs/integration/host-adapter.md)。
- **G2 评测脚手架、首用脚本与目标机 CLI 运行器（N10+）**：已完成 15 项公开虚构任务集、15×3 统计驱动、人工评分反自评与首用记录反演示替代校验、E15 首用 CLI 脚本及目标机真实评测/汇总工具（`research-core/test/e2e/run-g2-live.mjs`），详见 [G2 评测方案、本机干跑回执与待测边界](docs/planning/g2-acceptance-plan-and-record-v0.1.md)。

**仍待目标环境完成的正式验收项（完成前 `PROJECT_MANIFEST.json` 的 `runtime_implemented` 与 `automatic_installation` 保持 `false`）**：在具备真实 OpenClaw Gateway 的目标机上完成插件包编译与 `openclaw plugins validate` 验证、接入真实模型运行 `run-g2-live.mjs --mode live_real_model`（15×3 = 45 次实测）、由人工按事实逐条完成语义支持评分与分歧统计，并邀请真实首用试用者验证上手流程与状态理解度。本机干跑、模拟宿主探针与基础模块测试不等于完整本地运行或 G2 正式验收通过。

欢迎通过 Issues 反馈上手中断的位置、希望改善的工作流和配置迁移需求。请使用模拟资料描述问题，不在公开 Issue 中附上凭据或私人文档。
