# `@personal-research-assistant/openclaw-plugin`

面向 OpenClaw Gateway（对齐已核查的 `v2026.12.23` 官方插件规范与 `openclaw >= 2026.5.17` 插件 SDK）的薄插件壳层，零外部运行时依赖包装 [`research-core`](../../research-core/) 的 `HostPort` / `ModelPort` 与 15 个冻结研究工具。

> **诚实状态声明**
> - 本包已在开发机通过 **模拟 OpenClaw Plugin API v2 契约探针测试**（`npm test`），验证清单一致性、`discovery` 模式零磁盘触碰、15 个工具 v2 工厂注册、`AsyncLocalStorage.snapshot()` 终检守卫、保留键防冲突、`sourceReply` 原文直交、`command:stop` 取消与 `gateway:shutdown` 锁释放。
> - 开发机未安装真实 `openclaw` 二进制，**目标机 `npm install && npm run build && openclaw plugins validate --entry ./dist/index.js` 与真实模型 G2 15×3 实测尚未执行**；[PROJECT_MANIFEST.json](../../PROJECT_MANIFEST.json) 中的 `runtime_implemented` 与 `automatic_installation` 维持 `false`。

## 文件结构

- [openclaw.plugin.json](openclaw.plugin.json)：原生 OpenClaw 插件清单（声明 `id`、`categories: ["research"]`、`contracts.tools` 15 个工具、`toolMetadata.*.optional`、`configSchema`、`uiHints` 与 3 条 `recommendedPrompts`；不含 `snapshot.revoke` 管理命令，且不设 `generationOverlap` 以保护 SQLite 单进程独占锁）。
- [package.json](package.json)：声明 `openclaw.extensions`、`openclaw.runtimeExtensions` 与 `openclaw.compat.pluginApi >= 2026.5.17`。
- [src/types.ts](src/types.ts)：OpenClaw Plugin SDK v2 最小类型镜像与顶层保留键清单（`status`/`ok`/`success`/`error`/`timedOut`/`exitCode`）。
- [src/tool-catalog.ts](src/tool-catalog.ts)：15 个 `pra_*` 工具目录、严格参数 Schema 与 `control`/`payload` 拆解。
- [src/identity.ts](src/identity.ts)：`OpenClawToolContextV2` → `HostSessionIdentity` 映射（含 `AsyncLocalStorage.snapshot()` 守卫绑定与 `internal_system`/`steered`/`external_user` 降权）、最小权限策略解析与保留键安全信封格式化。
- [src/runtime.ts](src/runtime.ts)：`OpenClawResearchRuntime` 懒初始化、严格配置校验（拒绝明文密钥等未声明键）、会话任务追踪、`command:stop` 中止、`gateway:shutdown` 释放锁与独立操作员 `revokeSnapshotAsOperator`。
- [src/index.ts](src/index.ts)：默认插件入口 `register(api)`（`contextVersion: 2` 工厂与 Hook 注册）。
- [test/openclaw-plugin.test.ts](test/openclaw-plugin.test.ts)：零依赖 OpenClaw v2 模拟宿主契约探针套件。

## 本机测试（无需安装 OpenClaw）

```bash
npm --prefix packages/openclaw-plugin test
```

## 目标宿主机验证步骤（需真实 OpenClaw >= 2026.5.17 与 Node >= 24.16.0 / 推荐 Node 26）

1. 在目标机安装依赖并编译 ESM 产物：
   ```bash
   cd packages/openclaw-plugin
   npm install
   npm run typecheck
   npm run build
   ```
2. 执行 OpenClaw 官方清单与入口校验：
   ```bash
   npm run plugin:validate
   ```
3. 在 OpenClaw 配置中通过 `plugins.entries.personal-research-assistant.config` 指定 `dataDir`、`modelBaseUrl`、`modelId` 与环境变量名 `modelApiKeyEnvVar`（**切勿在配置 JSON 中写入明文 API Key**），并参考 [宿主与模型适配规范及能力核查记录](../../docs/integration/host-adapter.md) 完成受控权限白名单。
