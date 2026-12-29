#!/usr/bin/env node
// N10 首用引导与公开样例试用脚本（E15 零依赖 CLI 演练入口）。
// 用途：
//   1. 在新会话 / 命令行中加载并程序化校验 AssistantProfile JSON（对齐 profiles/tools/validate-profile.mjs）；
//   2. 展示助理卡片、诚实完成状态（profile_ready / needs_runtime_binding，绝不伪造 runtime_configured 或 runtime_trial_passed）；
//   3. 提示如何使用 samples/STARTER.md 完成一次公开虚构样例对话试用与 4 项自检，以及真实宿主 G2 验收前置清单。
//
// 示例：
//   node test/e2e/first-run-script.mjs --profile ../profiles/example.json --non-interactive
//   node test/e2e/first-run-script.mjs --profile ../profiles/example.json --non-interactive --json
//   node test/e2e/first-run-script.mjs --profile ../profiles/example.json --no-starter --non-interactive --json

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PasteOnlyChatHostAdapter } from '../../src/index.ts';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..', '..', '..');
const DEFAULT_PROFILE_PATH = resolve(REPO_ROOT, 'profiles', 'example.json');
const DEFAULT_STARTER_PATH = resolve(REPO_ROOT, 'samples', 'STARTER.md');

function parseArgs(argv) {
  const opts = {
    profilePath: DEFAULT_PROFILE_PATH,
    starterPath: DEFAULT_STARTER_PATH,
    noStarter: false,
    nonInteractive: false,
    json: false,
    hostId: 'first_run_cli_paste_only',
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--non-interactive') {
      opts.nonInteractive = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--no-starter') {
      opts.noStarter = true;
      opts.starterPath = null;
    } else if (arg === '--profile') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('--profile 缺少文件路径参数');
      }
      opts.profilePath = resolve(process.cwd(), next);
      i += 1;
    } else if (arg === '--starter') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('--starter 缺少文件路径参数');
      }
      opts.starterPath = resolve(process.cwd(), next);
      opts.noStarter = false;
      i += 1;
    } else if (arg === '--host') {
      const next = argv[i + 1];
      if (!next) {
        throw new Error('--host 缺少宿主标识参数');
      }
      opts.hostId = next;
      i += 1;
    } else {
      throw new Error(`未识别参数：${arg}`);
    }
  }

  return opts;
}

function printUsage() {
  const lines = [
    '用法：node test/e2e/first-run-script.mjs [选项]',
    '',
    '选项：',
    '  --profile <path>     指定 AssistantProfile JSON 路径（默认 profiles/example.json）',
    '  --starter <path>     指定公开虚构模拟样例路径（默认 samples/STARTER.md）',
    '  --no-starter         模拟无法读取仓库文件的纯文本粘贴宿主（触发 blocked_on_project_read）',
    '  --host <id>          指定宿主标识（默认 first_run_cli_paste_only）',
    '  --non-interactive    非交互输出首用引导与校验回执',
    '  --json               以纯 JSON 格式输出，便于自动化检验',
    '  -h, --help           显示本帮助信息',
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`参数错误：${msg}\n`);
    process.exit(2);
  }

  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  if (!existsSync(opts.profilePath)) {
    const errorPayload = {
      ok: false,
      errors: [`找不到配置文件：${opts.profilePath}`],
      completion_states: [],
      blocking_states: ['needs_runtime_binding'],
      honest_status_notice: '配置文件不存在，当前未就绪，也未连接本地运行环境。',
    };
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(errorPayload, null, 2)}\n`);
    } else {
      process.stderr.write(`错误：找不到配置文件 ${opts.profilePath}\n`);
    }
    process.exit(1);
  }

  const profileRaw = readFileSync(opts.profilePath, 'utf8');
  let starterLoaded = false;
  let starterExcerptBytes = 0;
  if (!opts.noStarter && opts.starterPath && existsSync(opts.starterPath)) {
    const starterText = readFileSync(opts.starterPath, 'utf8');
    starterLoaded = starterText.trim().length > 0;
    starterExcerptBytes = Buffer.byteLength(starterText, 'utf8');
  }

  const adapter = new PasteOnlyChatHostAdapter({
    host_id: opts.hostId,
    host_version: 'first-run-cli-v0.1',
  });

  const loaded = adapter.loadProfileFromText(profileRaw, {
    user_confirmed_preferences: true,
    starter_materials_provided: starterLoaded,
  });

  const payload = {
    ok: loaded.ok,
    script_mode: opts.nonInteractive
      ? 'first_run_non_interactive_check'
      : 'first_run_guided_walkthrough',
    host_capabilities: adapter.capabilities,
    profile_path: opts.profilePath,
    starter_path: starterLoaded ? opts.starterPath : null,
    starter_loaded: starterLoaded,
    starter_bytes: starterExcerptBytes,
    check_method: loaded.check_method,
    check_scope: loaded.check_scope,
    completion_states: loaded.completion_states,
    blocking_states: loaded.blocking_states,
    errors: loaded.errors,
    assistant_card_markdown: loaded.assistant_card_markdown,
    next_step_guidance: loaded.next_step_guidance,
    honest_status_notice: loaded.honest_status_notice,
    starter_trial_checklist: [
      '每项关键事实均附段落级引用（例如 [A§1]、[B§2]）',
      '保留对象版本号与配置适用条件，不把参考配置泛化为整链完全离线',
      '显式区分事实、推断（【推断】）与有条件建议（【有条件建议】）',
      '显式列出资料未覆盖的信息缺口（【信息缺口】，如吞吐、准确率与硬件基准）',
    ],
    live_g2_prerequisites: [
      '在具备真实 OpenClaw Gateway（openclaw/plugin-sdk/tool-plugin >= 2026.5.17）的目标宿主机完成 RuntimeBindings 与插件部署',
      '接入真实本地或远端 OpenAI 兼容模型并运行 15 项任务 × 3 次 = 45 次实测',
      '由人工按事实逐条完成语义支持评分并报告分母与评委分歧（禁止模型自评替代）',
      '招募真实首用试用者并如实记录完成率、状态理解度与失败点（公开模拟演示不可替代）',
    ],
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else if (!loaded.ok) {
    process.stderr.write('=== 个人研究助理首用配置校验失败 ===\n');
    for (const err of loaded.errors) {
      process.stderr.write(`- ${err}\n`);
    }
    process.stderr.write(`\n诚实边界：${loaded.honest_status_notice}\n`);
  } else {
    const out = [
      '=== 个人研究助理 · 首用配置加载与公开样例演练（N10 / E15） ===',
      `配置文件：${opts.profilePath}`,
      `公开模拟样例：${starterLoaded ? `${opts.starterPath}（已载入 ${starterExcerptBytes} 字节，仅作公开虚构试用）` : '未载入（纯文本粘贴模式）'}`,
      `校验方式：${loaded.check_method}（${loaded.check_scope}）`,
      '',
      loaded.assistant_card_markdown,
      '',
      `诚实边界说明：${loaded.honest_status_notice}`,
      `下一步指引：${loaded.next_step_guidance}`,
      '',
      '公开样例对话试用 4 项自检清单（仅作 self_checked，不构成真实本地运行验收）：',
      ...payload.starter_trial_checklist.map((item, idx) => `  ${idx + 1}. ${item}`),
      '',
      '真实宿主 G2 验收前置清单（满足前不得将 runtime_implemented 设为 true）：',
      ...payload.live_g2_prerequisites.map((item, idx) => `  ${idx + 1}. ${item}`),
    ];
    process.stdout.write(`${out.join('\n')}\n`);
  }

  process.exit(loaded.ok ? 0 : 1);
}

main();
