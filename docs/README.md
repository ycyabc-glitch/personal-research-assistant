# 设计与研究文档索引

这里收录项目的完整架构演进、30 天设计计划、整体方案与风险清单，以及两份原始研究资料。

文档编写日期为 2026-11-27。归档文件保留当时的设计与实现状态，不能单凭其中的“尚未实现”或未来规划判断当前功能。实际实现证据请结合当前代码、测试、项目 Manifest 和相关 PR；目标与约束以用户明确需求及已接受的设计决策为依据。

## 下一阶段实施方案

[可恢复的研究闭环与聊天宿主接入 v0.1](planning/next-stage-research-loop-v0.1.md) 将当前模块连接为可验收任务，包含持久化补充、事务边界、V0–V4 验证、取消恢复、N01–N10 任务与 G1/G2 门槛。配套 [实施任务表](planning/next-stage-tasks-v0.1.csv) 保留立项时的规划基线；N08 工程闭环验收实测记录见 [G1 工程闭环验收执行回执](planning/g1-acceptance-record-v0.1.md)，N09 OpenClaw 官方能力核查与宿主/模型适配规范见 [单一聊天宿主与模型适配规范及能力核查记录](integration/host-adapter.md)，N10 G2 15 项任务评测协议、本机回环桩干跑回执与待测边界见 [G2 评测方案、本机干跑回执与待测边界](planning/g2-acceptance-plan-and-record-v0.1.md)。

G1 工程闭环测试、N09 本机端口探针与 N10 本地桩 15×3 干跑仅覆盖所测虚构资料与本机 Node/SQLite/回环 HTTP 环境，不表示目标机 OpenClaw Gateway 插件验证、真实模型 15×3 评测、人工逐事实评分、真实首用者试用或完整本地运行已完成；不改写以下历史归档。

## 建议阅读顺序

1. [完整方案、演进路线与难点清单](planning/research-assistant-complete-blueprint-and-pitfalls-v1.0.md)：先了解完整目标、30 个风险和十个前置实验。
2. [30 天完整设计项目计划](planning/research-assistant-30-day-design-plan-v1.0.md)：查看六阶段、30 个工作包和各阶段验收。
3. [普通聊天上手设计 v0.3](design/research-assistant-architecture-v0.3.md)：理解用户如何生成自己的专属配置。
4. [详细设计 v0.2](design/research-assistant-architecture-v0.2.md)：细读资料、证据、结论、接口与报告验证契约。
5. [总体架构 v0.1](design/research-assistant-architecture-v0.1.md)：了解初始方案与后续调整的背景。

首次体验项目请从 [项目首页](../README.md)、[聊天上手说明](../CHAT_START.md) 和 [公开模拟样例](../samples/STARTER.md) 开始，无需先读完全部设计。

## 完整设计文档

| 文档 | 主要内容 | 版本关系 |
| --- | --- | --- |
| [总体架构 v0.1](design/research-assistant-architecture-v0.1.md) | 产品范围、主运行时、记忆、工具、任务与部署边界 | 初始架构基线，后续细化见 v0.2/v0.3 |
| [详细设计 v0.2](design/research-assistant-architecture-v0.2.md) | 稳定原文锚点、结论修订、快照、接口、恢复与 26 个约束用例 | 细化研究内核；不把检索 chunk 作为稳定引用 |
| [普通聊天配置 v0.3](design/research-assistant-architecture-v0.3.md) | 首用问答、专属档案、能力降级、本地导入及 14 个首用场景 | 调整首用交付形态，保留研究内核方向 |
| [30 天计划 v1.0](planning/research-assistant-30-day-design-plan-v1.0.md) | 六份主规格、30 个工作包、里程碑与实现协作 | 设计工作计划；不表示已经启动自动任务 |
| [完整蓝图与难点 v1.0](planning/research-assistant-complete-blueprint-and-pitfalls-v1.0.md) | 六类方案、五个产品里程碑、30 个风险与十个实验 | 跨阶段先行草案，后续按证据收敛 |

上述版本号属于设计文档，不是产品发行版本。计划中的实验与验收用例，只有出现对应环境和执行记录后才能标记通过。

## 原始研究资料

| 研究报告 | 用途 | 阅读边界 |
| --- | --- | --- |
| [个人 AI 助理本地私有化：GitHub 开源项目研究](research/private-assistant-open-source-research-2026-11-27.md) | OpenClaw、Hermes、Deep Agents、Letta、Mem0、Browser Use 等候选组件与初始架构分析 | 历史选型资料；后续设计已调整组件引入顺序与记忆边界 |
| [过去十二个月 GitHub 智能体搭建项目研究](research/github-agent-projects-research-2026-11-27.md) | 更广范围的框架与生态比较 | 历史背景；统计、评级、版本和事件描述需在实际决策前复核 |

研究报告已转换为可读 Markdown，分组引用转为 GitHub 脚注，保留原关联来源。此次归档没有重新验证所有外部事实，也不将来源链接的存在视为结论已证实。

## 给实现者的使用方式

1. 阅读根目录 AGENTS.md，确认当前代码、接口和测试入口。
2. 从当前用户目标选择本轮工作包，记录开始时的分支和 commit。
3. 结合 v0.3 理解用户体验，结合 v0.2 和完整蓝图确认业务契约与边界。
4. 将相关风险和实验转成可执行验收，不用宏观设计文字代替运行检查。
5. 若文档、代码与用户目标有冲突，记录具体差异、影响和替代建议，再更新对应设计；不要仅凭文件较新就覆盖已有实现。
6. 提交实现范围、最终 commit/PR、检查命令及结果、未完成项与待决定问题。

当前状态请先读 [项目清单](../PROJECT_MANIFEST.json)、[架构摘要](ARCHITECTURE.md) 与 [研究内核说明](../research-core/README.md)：资料存储与摄入、证据与报告纯逻辑、操作记录与幂等模块已有代码及测试，完整本地运行服务尚未实现。历史归档不随本次状态同步改写。

当前 [架构摘要](ARCHITECTURE.md) 仍作为快速入口。后续六份主规格尚属计划交付目标，不能把本索引当作它们全部已完成的声明。

## 公开归档处理

- 保留技术内容、设计版本与编写时的状态说明。
- 移除会话分享入口和本地工作区入口，避免公开不可访问或不必要的内部链接。
- 研究引用改为公开来源脚注，不上传原始导出对象中的会话、账号或工作流元数据。
- 原始文件名、正文来源 hash 和公开正文 hash 记录在 [文档目录](document-catalog.json)，便于核对归档内容。

归档目录不是当前实现状态数据库。新的能力、测试和验证结果应在其对应代码、契约、版本与回执中维护。
