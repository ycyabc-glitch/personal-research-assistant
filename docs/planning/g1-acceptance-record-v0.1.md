# G1 工程闭环验收执行回执（N08 / v0.1）

本文档记录 N08（G1 工程闭环验收）在本机 Node/SQLite 环境下对 [下一阶段实施方案 §10](next-stage-research-loop-v0.1.md#10-可执行验收矩阵) 中 E01–E14 用例的**真实执行输出、重复运行结果、缺陷发现与检查范围边界**。

> **虚构样例与边界声明**
> - 本次验收使用的资料（组件甲 2.1、组件乙 1.4、虚构发布说明/转载/核验记录与 `*.example.invalid` URI）全部为项目自建虚构模拟材料，严格对应 [公开模拟样例](../../samples/STARTER.md) 与 [预期结果自检](../../samples/expected-results.md)，不描述任何真实产品，不包含真实凭据或外部网络请求。
> - G1 工程闭环验收仅代表**在所测虚构资料集、故障注入集与当前本机 Node/SQLite 环境下**通过确定性集成测试与真实 OS 子进程崩溃恢复测试；**不代表**对所有未知输入的安全性证明，亦**不代表** OpenClaw 宿主适配（N09）、G2 真实模型 15×3 评测、用户首用体验（N10）或完整本地运行就绪。
> - 因此，[项目清单](../../PROJECT_MANIFEST.json) 中的 `runtime_implemented` 与 `automatic_installation` 维持 `false`。

## 1. 基线与执行环境

| 项目 | 实测值 |
| --- | --- |
| 执行日期（UTC） | 2026-12-27 |
| 基线提交（`main`） | `a20abe6cd82b2491b65247e7097c3cb6d3adfb2d`（PR #7 N07 合并后） |
| 开发分支 | `feat/n08-g1-integration-acceptance` |
| Node.js 版本 | `v22.23.5`（原生类型剥离直跑 `.ts`；`package.json` 声明 `engines.node >= 23.6`） |
| 操作系统与架构 | `Linux 6.18.65 x86_64` |
| 包安装策略 | 零新装包（未执行 `npm install`、`tsc`、`npm run build` 或 `ajv`） |

## 2. 本轮新增与联动改动清单

- **虚构样例与集成夹具**：[`research-core/test/integration/fixtures/starter-comparison.ts`](../../research-core/test/integration/fixtures/starter-comparison.ts)
  - 逐段还原 `samples/STARTER.md` 中的 `[A§1]–[A§3]`（组件甲 2.1）与 `[B§1]–[B§3]`（组件乙 1.4），提供经公共桶出口 [`research-core/src/index.ts`](../../research-core/src/index.ts) 驱动的端到端比较研究流水线 `runStarterComparisonLoop`（支持 `complete_with_nonkey_gaps` 与 `partial_with_key_gaps` 双模式及重启重渲染与确定性指纹输出）。
- **确定性闭环与硬约束负例集成套件**：[`research-core/test/integration/research-loop.test.ts`](../../research-core/test/integration/research-loop.test.ts)（9 项测试，覆盖 E01–E04、E08–E11、E13，其中 `G1-E02` 单次内部即独立跑 3 遍完整比较闭环并比对确定性指纹）。
- **进程退出恢复与旧库迁移集成套件**：[`research-core/test/integration/recovery.test.ts`](../../research-core/test/integration/recovery.test.ts)（7 项测试，覆盖 E05 全部 3 个崩溃窗口的真实 OS 子进程 `process.exit` 恢复、E06、E07、E12、E14）。
- **G1 集成发现并修复的核心边界缺陷**：[`research-core/src/services/validation.ts`](../../research-core/src/services/validation.ts)
  - 在 `evaluateReportValidation` 调用外部 `semantic_reviewer.review()` 时，若提供方抛出非 `ResearchCoreError` 的网络/传输异常（如 `ECONNRESET` / `ETIMEDOUT`），现统一包装为 `RESULT_UNKNOWN`（`reason='semantic_reviewer_result_unknown'`），使 `executeReportValidationOperation` 与 `executeSourceIngestOperation` 保持一致，自动将已派发外部尝试转入 `reconciling` + `held_unknown`，避免卡死在 `running` + `reserved`。

## 3. 真实执行记录

### 3.1 G1 集成测试套件连续 3 次重复执行（满足 G1 确定性 3 次复跑门槛）

执行命令（工作目录 `research-core/`）：

```bash
node --test test/integration/research-loop.test.ts test/integration/recovery.test.ts
```

| 运行次序 | 用例总数 | 通过 | 失败 | 跳过 | 耗时（ms） | 硬约束负例错误交付数 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 第 1 次 | 16 | 16 | 0 | 0 | 22946.59 | 0 |
| 第 2 次 | 16 | 16 | 0 | 0 | 22699.96 | 0 |
| 第 3 次 | 16 | 16 | 0 | 0 | 24779.81 | 0 |

注：`G1-E02` 用例内部每次还会再独立执行 3 遍公开比较样例全闭环并严格断言 3 遍产出的 `deterministic_fingerprint`（检索命中原文、BM25 评分、问题覆盖、V0–V4 层结果、交付资格与状态、引用条数与原文引文）完全一致；3 次外层复跑累计完成 9 遍完整比较闭环与 12 次真实子进程崩溃退出恢复，全部零失败、零错引、零错误交付。

### 3.2 `research-core` 全量测试、Profile 校验与仓库检查

| 检查项 | 执行命令 | 实测结果 |
| --- | --- | --- |
| `research-core` 全量测试 | `npm --prefix research-core test` | `205/205` 通过，0 失败，0 跳过，耗时 `58804.04 ms`（`test/**/*.test.ts` 自动纳入原有 189 项 + N08 新增 16 项集成测试） |
| Profile 结构与跨字段校验 | `node profiles/tools/validate-profile.mjs profiles/example.json profiles/examples/*.json` | 全部 4 个文件 `PASS` |
| JSON 语法与 Manifest 路径核验 | Python 脚本校验全部 17 个非 `tsconfig.json` JSON 文件与 `PROJECT_MANIFEST.json` 路径 | 17/17 解析通过；缺失路径 `0`；`runtime_implemented=false`、`automatic_installation=false` |
| 静态 TypeScript 卫生审计 | Python 脚本核验 `.ts` 扩展名、`enum`/`namespace`、`as any`/`@ts-ignore`、`.all()` 强转与未使用导入 | 0 项问题 |

## 4. E01–E14 验收矩阵实测对照

| 编号 | 所在测试文件与用例标题 | 核心验证点 | 实测状态 |
| --- | --- | --- | --- |
| E01 | `research-loop.test.ts` — `G1-E01` | 重复导入复用 `content_object`/`source_version`/`parse_revision` 并新建 `acquisition`；同 URI 内容更新建新版本；同字节新解析配置建新 `parse_revision`；旧报告与旧锚点绝不改绑 | 通过 |
| E02 | `research-loop.test.ts` — `G1-E02` | 组件甲 2.1 vs 组件乙 1.4 公开样例 3 次独立全闭环确定性指纹一致；保留版本与 OCR 差异、拒绝完全离线宣称、不编造基准数值、区分 `【推断】`/`【有条件建议】`/`【信息缺口】`；重启重渲染精确一致、6 条引用 0 错引；`partial_with_key_gaps` 产出 `delivered_partial` + `Waiting` | 通过 |
| E03 | `research-loop.test.ts` — `G1-E03` | 错 1 字 quote、越界码点 span（含非 BMP 表情）、空 span、孤立代理项、跨项目 `block_id`/`task_id`/`report_revision_id` 全拒绝；错误响应零无权正文泄漏；0 次错误交付 | 通过 |
| E04 | `research-loop.test.ts` — `G1-E04` | `research.create`/`evidence.search`/`snapshot.seal`/`report.compose`/`report.validate`/`report.deliver` 同键重放返回原 ID，同键篡改参数一律抛 `IDEMPOTENCY_CONFLICT` | 通过 |
| E05 | `recovery.test.ts` — `G1-E05-Window1`、`G1-E05-Window2`、`G1-E05-Window3` | 全部 3 个崩溃窗口真实 OS 子进程退出（`41`/`42`/`43`）：T1 后派发前退出→重启接管锁续跑；派发后调用前退出（覆盖 `source.ingest` 与 `report.validate`）→连续两次重启保持 `Reconciling`、`held_unknown`、0 次外部调用；T2 `report.deliver` 提交后 0 字节退出→重启两次重放返回同一 `delivery_id` 且仅 1 条回执 | 通过 |
| E06 | `recovery.test.ts` — `G1-E06` | 取消任务递增 `control_revision` 与 `lease_generation`；在途 `source.ingest` 与 `report.validate` 旧代次迟到提交均被 `REVISION_CONFLICT(lease_generation_mismatch)` 拒绝；取消后核对仅结算费用不推进任务，0 交付 0 业务污染 | 通过 |
| E07 | `recovery.test.ts` — `G1-E07` | `source.ingest`（`ETIMEDOUT`）与 `report.validate` 外部语义复核（`ECONNRESET`）均转入 `RESULT_UNKNOWN` + `reconciling`；核对前 `research.resume` 与重复领取均被拒；模型主体禁止核对；可信核对结案后允许显式重试成功 | 通过 |
| E08 | `research-loop.test.ts` — `G1-E08` | 验证后错绑新报告树、追加 `report_revision` 复核（`review_records_set_hash` 漂移）、推进任务规格均抛 `STALE_VALIDATION`；篡改磁盘产物字节抛 `VALIDATION_BLOCKED`；0 错误交付；重验后正常交付 | 通过 |
| E09 | `research-loop.test.ts` — `G1-E09` | 多语料权限前过滤零 IDF 侧信道（无权高频语料 B 存在与否不改变语料 A 任何 BM25 分数与候选数）；检索中并发 `policy_epoch` 变更立即拒返 `ACCESS_REVOKED` 且不落盘审计记录；交付后撤销快照或标记底层源 `deleted` 阻断重放、产物读取与报告读回 | 通过 |
| E10 | `research-loop.test.ts` — `G1-E10` | 跳过 V2/V3 必须标 `not_run`（绝不标 `passed`）；关键问题缺 `gap` 且 `allow_partial_delivery=false` 阻断；`reviewed` 缺人工复核报 `HUMAN_REVIEW_REQUIRED` 阻断且绝不降级；补齐 `passed_human` 后以 `human_reviewed_scoped` 交付 | 通过 |
| E11 | `research-loop.test.ts` — `G1-E11` | `<script>`/`<img>`/`[99]`/`|` 安全转义且精确保留 `[1]` 引用；删除或损坏磁盘产物被 V4 阻断；模拟单字符锚点篡改被 V1（`ANCHOR_MISMATCH`）阻断；0 错误交付 | 通过 |
| E12 | `recovery.test.ts` — `G1-E12` | `RESULT_UNKNOWN` 保留 `held_unknown` 不归零；重试计入预算；触及上限或墙钟超期（`deadline_exceeded`）立即停派发、转 `Paused` 并暴露已用与剩余=0；不追加预算拒绝恢复；`research.revise` 追加预算后恢复运行 | 通过 |
| E13 | `research-loop.test.ts` — `G1-E13` | A10 版本失配（`3.0` vs `2.1`）在建链即被 `SCOPE_MISMATCH` 阻断；`disputed` 写为 `fact` 被 V2（`DISPUTED_CLAIM_AS_FACT`）阻断；A12 原创 S1 + 同源转载 S2 折叠为 `1` 条独立支持链；N02 §9.4 形态 2 `conflict` 节点诚实呈现分歧、适用版本条件与独立来源链数量 | 通过 |
| E14 | `recovery.test.ts` — `G1-E14` | 真实文件型 v1 库经 `backupAndVerifyDatabase` 备份核验与 `migrateToLatest` 幂等升级至 v2；`scanLegacyV1Database` 检出全部 5 类缺口且绝不改写旧快照 `'spec_v1'`；历史无材料任务/报告诚实拒绝（`missing_recovery_material` / `invalid_spec_revision_format`）；写入 v2 业务数据后 `assertSafeToRollbackToV1` 阻断回滚，v1 备份保持可读 | 通过 |

## 5. 检查限制与未完成边界（N09–N10 / G2）

1. **未执行的编译与 Schema 工具检查（环境约束）**：本轮遵守“不安装新包与环境”约束，未执行 `npm install`、`npm run typecheck`（`tsc --noEmit`）、`npm run build`（`tsc`）及 `ajv/dist/2020` JSON Schema 校验；上述项以“未执行”如实记账，不标为通过。
2. **尚未进入 G2 真实宿主与体验验收**：
   - **N09**：尚未开展 OpenClaw 宿主能力核查、版本锁定与 `src/ports/{host,model}.ts` 真实适配（对应验收项 E15、E16）。
   - **N10**：尚未开展 G2 15 任务 × 3 次真实模型评测、逐事实人工评分、资源/延迟统计与真实试用者首用记录。
   - **状态口径**：`PROJECT_MANIFEST.json` 保持 `runtime_implemented: false`、`automatic_installation: false`，仅在完成 G2 真实宿主验收并取得执行证据后再评估状态升级。
