# 契约包（contracts）

本目录是《个人研究与知识管理智能体：详细方案 v0.2》§12 工程拆解中 **P0「契约冻结」** 工作包的产物。P0 工作包的可检查产物为：对象字典、anchor schema、报告节点与错误码。

**当前状态：契约冻结文档。** 本目录只冻结结构、字段与语义约定，不代表 Research Core 的服务、数据库、解析器或接口已实现。实现状态以 [PROJECT_MANIFEST.json](../PROJECT_MANIFEST.json) 与 [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md) 的诚实状态记录为准。

## 目录布局

| 路径 | 内容 | 对应 v0.2 章节 |
| --- | --- | --- |
| [schemas/evidence-anchor.schema.json](schemas/evidence-anchor.schema.json) | EvidenceAnchor 契约 schema（JSON Schema Draft 2020-12），自附录 A 原样移植 | 附录 A |
| [schemas/evidence-anchor.schema.notes.md](schemas/evidence-anchor.schema.notes.md) | schema 边界说明：跨字段与外部对象约束不在 JSON Schema 内表达 | 附录 A 末段、§4.1、§10 |
| [examples/evidence-anchor-demo.json](examples/evidence-anchor-demo.json) | 示例锚点（演示数据，不代表真实来源） | §9.1 |
| [../docs/contracts/object-dictionary.md](../docs/contracts/object-dictionary.md) | 对象字典：字段表、写入口径与不变量 | §3.1、§3.4、§4、§5.1、§6.2、§6.5、§7.4、§8.1 |
| [../docs/contracts/error-codes.md](../docs/contracts/error-codes.md) | 11 个错误码与使用规则 | §8.3、§7.3 |
| [../docs/contracts/report-nodes.md](../docs/contracts/report-nodes.md) | ReportTree 节点类型、引用清单与交付绑定 | §6.1、§6.2 |
| [../docs/contracts/interfaces.md](../docs/contracts/interfaces.md) | 公共调用规则与最小接口清单 | §8.1、§8.2 |

## 版本规则

- 契约数据中的 `schema_version` 是**业务协议版本**（当前 `"1.0"`），与设计文档版本（v0.2）分开；设计文档修订不自动改变业务协议版本（v0.2 附录 A 首段）。
- 协议升级保留明确版本路由；**不兼容变更提升主版本**（v0.2 §10 末段）。
- 对象新增字段需按已约定契约处理：不能一面使用 `additionalProperties: false`，一面假设任何新增字段都对旧客户端兼容（v0.2 §10 末段）。
- Schema、业务契约、解析器规范化、索引构建、提示模板和验证政策分别版本化（v0.2 §10）。

## 权威顺序

1. **结构**：`schemas/` 下的 JSON Schema 是结构校验权威。JSON 输入先做结构校验，再做关系与策略校验（v0.2 §10）。
2. **语义**：`docs/contracts/` 下的字典文档解释字段含义、写入口径与不变量，术语与 v0.2 原文一致；与设计文档冲突时以设计文档为语义权威。
3. **边界**：JSON Schema 不表达 start < end、quote 等于指定块切片、hash 计算正确、项目链一致等跨字段和外部对象约束；这些由服务检查与验证层级 V1 重新核验（v0.2 附录 A 末段、§10）。

## N02 补充契约（研究闭环与运行时 Schema）

为支撑下一阶段研究闭环（N02–N08），本目录补充以下 Draft 2020-12 运行时 Schema，配套语义、持久化表结构、15 个接口逐项契约、验证与交付门槛见 [docs/contracts/research-loop.md](../docs/contracts/research-loop.md)：

| 路径 | 内容 | 对应 N02 章节 |
| --- | --- | --- |
| [schemas/task-spec.schema.json](schemas/task-spec.schema.json) | 不可变任务规格 `TaskSpec`（目标、稳定问题、资料范围、预算） | research-loop.md §6.2、§7.2 |
| [schemas/service-envelope.schema.json](schemas/service-envelope.schema.json) | 公共请求/控制/成功回执/错误信封与 15 个接口枚举 | research-loop.md §7.1–§7.3 |
| [schemas/report-tree.schema.json](schemas/report-tree.schema.json) | `ReportTree` 与 8 类 `ReportNode` 判别联合结构（含 `ConflictNode` 双形态） | research-loop.md §7.2、§9.4、report-nodes.md §1 |
| [schemas/citation-manifest.schema.json](schemas/citation-manifest.schema.json) | `CitationManifest` 与 `CitationEntry` 结构 | research-loop.md §7.2、report-nodes.md §2 |
| [schemas/validation-policy.schema.json](schemas/validation-policy.schema.json) | 不可变验证政策 `ValidationPolicySpec` 结构 | research-loop.md §6.2、§8.3 |
| [schemas/validation-run.schema.json](schemas/validation-run.schema.json) | `ValidationRun`（收窄后的 `layer_results` 与冻结 9 键 `input_hashes`） | research-loop.md §8.1–§8.3 |

这些文件属于 N02 契约定义，不代表对应的服务接线、迁移脚本或端到端运行已实现；所有 `additionalProperties: false` 之外的跨对象、归属与授权约束仍由服务层与 V0–V4 验证器执行。

## 尚未覆盖的内容

生产级传输绑定（HTTP/IPC 路由）、删除与授权管理命令的独立公开 Schema、`ClaimScope` 结构化时间区间形状与 `table` 单元显式类型系统仍未冻结；数据库迁移代码、服务接线以及 `evidence.ts`/`report.ts` 对 `research-loop.md` §9 冲突判定口径的代码对齐属于 N03–N08 后续工作包。
