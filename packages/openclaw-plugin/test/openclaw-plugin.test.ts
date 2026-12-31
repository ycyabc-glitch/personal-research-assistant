// OpenClaw 薄插件壳层契约探针测试（零外部依赖，使用模拟 OpenClaw Plugin API v2 宿主）。
// 声明：本测试验证清单对齐、discovery 零触盘、15 工具 v2 注册、ALS 守卫、信任边界降权、
// 顶层保留键规避、sourceReply 直交、command:stop 与 gateway:shutdown 锁释放；
// 不等价于目标机真实 `openclaw plugins validate` 与真实模型 G2 验收。

import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ACCESS_REVOKED,
  VALIDATION_BLOCKED,
  addCorpusSourceVersion,
  createCorpus,
  executeReportValidationOperation,
  registerReviewRecordService,
  registerValidationPolicy,
  sha256Hex,
  type RequestContext,
} from '../../../research-core/src/index.ts';
import pluginEntry, {
  OPENCLAW_PLUGIN_ID,
  OPENCLAW_RESERVED_DETAIL_KEYS,
  PRA_TOOL_SPECS,
  OpenClawResearchRuntime,
  registerResearchAssistantPlugin,
  validateOpenClawPluginConfig,
  type OpenClawHookEvent,
  type OpenClawHookHandler,
  type OpenClawPluginApi,
  type OpenClawPluginConfig,
  type OpenClawRegistrationMode,
  type OpenClawToolContextV2,
  type OpenClawToolDefinition,
  type OpenClawToolExecuteResult,
  type OpenClawToolFactoryV2,
} from '../src/index.ts';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(TEST_DIR, '..');
const MANIFEST_PATH = join(PKG_ROOT, 'openclaw.plugin.json');
const PACKAGE_JSON_PATH = join(PKG_ROOT, 'package.json');

interface MockRegisteredEntry {
  factory: OpenClawToolFactoryV2;
  optional: boolean;
}

class MockOpenClawGatewayHost {
  public readonly tools = new Map<string, MockRegisteredEntry>();
  public readonly hooks = new Map<string, OpenClawHookHandler[]>();

  createApi(opts: {
    registrationMode: OpenClawRegistrationMode;
    pluginConfig?: OpenClawPluginConfig;
  }): OpenClawPluginApi {
    return {
      id: OPENCLAW_PLUGIN_ID,
      registrationMode: opts.registrationMode,
      pluginConfig: opts.pluginConfig,
      registerTool: (toolOrFactory, regOpts) => {
        assert.equal(
          'contextVersion' in toolOrFactory && toolOrFactory.contextVersion === 2,
          true,
          '所有研究工具必须注册为 OpenClaw contextVersion: 2 工厂',
        );
        const factory = toolOrFactory as OpenClawToolFactoryV2;
        const preview = factory.create({ sessionKey: 'probe_preview' });
        assert.ok(preview.name.length > 0);
        assert.ok(typeof preview.execute === 'function');
        assert.equal(typeof preview.parameters, 'object');
        this.tools.set(preview.name, {
          factory,
          optional: regOpts?.optional === true,
        });
      },
      registerHook: (eventKey, handler) => {
        const arr = this.hooks.get(eventKey) ?? [];
        arr.push(handler);
        this.hooks.set(eventKey, arr);
      },
    };
  }

  async invokeTool(
    toolName: string,
    ctx: OpenClawToolContextV2,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<OpenClawToolExecuteResult> {
    const entry = this.tools.get(toolName);
    assert.ok(entry, `未注册工具：${toolName}`);
    const instance: OpenClawToolDefinition = entry.factory.create(ctx);
    const res = await instance.execute(`call_${Date.now()}`, params, signal);
    // 强制校验 OpenClaw 顶层 details 保留键零冲突
    for (const reserved of OPENCLAW_RESERVED_DETAIL_KEYS) {
      assert.equal(
        reserved in res.details,
        false,
        `工具 ${toolName} 返回的 details 顶层严禁包含 OpenClaw 保留键 '${reserved}'`,
      );
    }
    return res;
  }

  async emitHook(eventKey: string, event: OpenClawHookEvent): Promise<void> {
    const handlers = this.hooks.get(eventKey) ?? [];
    for (const h of handlers) {
      await h(event);
    }
  }
}

function makeTempDataDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// Test 1：Manifest / package.json / PRA_TOOL_SPECS 双向一致性与 discovery 零触盘
// ---------------------------------------------------------------------------

test('OC-1（清单与发现模式探针）：openclaw.plugin.json、package.json 与 15 个工具注册严格一致，discovery 不碰磁盘与锁', () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as {
    id: string;
    version: string;
    categories: string[];
    recommendedPrompts: string[];
    contracts: { tools: string[] };
    toolMetadata: Record<string, { optional: boolean }>;
    configSchema: { type: string; additionalProperties: boolean; properties: Record<string, unknown> };
  };
  const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8')) as {
    openclaw: { extensions: string[]; runtimeExtensions: string[]; compat: { pluginApi: string } };
  };

  assert.equal(manifest.id, OPENCLAW_PLUGIN_ID);
  assert.equal(manifest.id, pluginEntry.id);
  assert.deepEqual(manifest.categories, ['research']);
  assert.equal(manifest.configSchema.additionalProperties, false);
  assert.ok(!('apiKey' in manifest.configSchema.properties), '配置 Schema 禁止声明明文 apiKey 字段');
  assert.ok(manifest.recommendedPrompts.length >= 1 && manifest.recommendedPrompts.length <= 3);
  for (const prompt of manifest.recommendedPrompts) {
    assert.ok([...prompt].length <= 128, 'recommendedPrompts 每条不得超过 128 码点');
  }
  assert.equal(pkg.openclaw.extensions.length, pkg.openclaw.runtimeExtensions.length);
  assert.ok(pkg.openclaw.compat.pluginApi.includes('2026.5.17'));

  const dir = makeTempDataDir('pra-oc-discovery-');
  const dataDir = join(dir, 'never-created-during-discovery');
  try {
    const host = new MockOpenClawGatewayHost();
    const handle = registerResearchAssistantPlugin(
      host.createApi({
        registrationMode: 'discovery',
        pluginConfig: { dataDir },
      }),
    );

    // 15 个工具完整对齐 manifest.contracts.tools 与 toolMetadata.*.optional
    assert.equal(handle.registeredToolNames.length, 15);
    assert.deepEqual(handle.registeredToolNames, manifest.contracts.tools);
    assert.equal(manifest.contracts.tools.includes('pra_snapshot_revoke'), false);
    assert.equal(manifest.contracts.tools.includes('snapshot.revoke'), false);

    for (const spec of PRA_TOOL_SPECS) {
      const reg = host.tools.get(spec.openclawName);
      assert.ok(reg, `缺少注册工具 ${spec.openclawName}`);
      assert.equal(reg.optional, spec.optional);
      assert.equal(manifest.toolMetadata[spec.openclawName]?.optional, spec.optional);
    }

    // 确认 hooks 注册完成且 discovery 阶段完全未创建目录、SQLite 或锁文件
    assert.deepEqual(handle.registeredHooks, ['command:stop', 'gateway:shutdown', 'gateway:pre-restart']);
    assert.equal(handle.runtime.isInitialized(), false);
    assert.equal(existsSync(dataDir), false, 'discovery 阶段严禁碰磁盘或创建 runner.lock');

    // 配置校验严格拒绝未声明明文密钥字段
    assert.throws(
      () => validateOpenClawPluginConfig({ dataDir, apiKey: 'sk-leaked' } as unknown as OpenClawPluginConfig),
      (err: unknown) =>
        err instanceof Error &&
        'code' in err &&
        (err as { code: string; details?: { reason?: string } }).code === VALIDATION_BLOCKED &&
        (err as { details?: { reason?: string } }).details?.reason === 'unknown_plugin_config_key',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 2：OpenClaw v2 信任边界、ALS 快照守卫、上下文防伪造与非 owner 降权
// ---------------------------------------------------------------------------

test('OC-2（安全与 v2 守卫探针）：拒返 payload 伪造、ALS 跨异步执行 v2 终检守卫、internal_system/steered 禁止继承 owner', async () => {
  const dir = makeTempDataDir('pra-oc-security-');
  const dataDir = join(dir, 'state');
  const host = new MockOpenClawGatewayHost();
  const handle = registerResearchAssistantPlugin(
    host.createApi({
      registrationMode: 'full',
      pluginConfig: {
        dataDir,
        ownerIds: ['owner_alice'],
        allowModelWriteTools: false,
      },
    }),
  );

  try {
    // 1) 模型试图在 payload 或顶层夹带 grants / project_id → context_spoofing_rejected
    const spoofRes = await host.invokeTool(
      'pra_research_inspect',
      {
        sessionKey: 'sess_sec',
        runId: 'run_sec_1',
        requesterProfile: { id: 'owner_alice' },
        senderIsOwner: true,
        inputProvenance: 'direct_user',
      },
      {
        payload: { task_id: 'tsk_none', grants: [{ scope_type: 'project', scope_id: 'other', actions: ['admin'] }] },
      },
    );
    assert.equal(spoofRes.details.pra_ok, false);
    const spoofFailure = spoofRes.details.failure as { code: string; details: { reason: string } };
    assert.equal(spoofFailure.code, VALIDATION_BLOCKED);
    assert.equal(spoofFailure.details.reason, 'context_spoofing_rejected');

    // 2) internal_system / steered 即使带 senderIsOwner=true 也强制降权，配合 allowModelWriteTools=false 拒绝写操作
    const bgWakeRes = await host.invokeTool(
      'pra_research_create',
      {
        sessionKey: 'sess_sec',
        runId: 'run_sec_2',
        requesterProfile: { id: 'owner_alice' },
        senderIsOwner: true,
        inputProvenance: 'internal_system',
      },
      {
        control: { idempotency_key: 'oc-bg-create' },
        payload: {
          goal: '后台唤醒企图冒充 owner 创建任务',
          questions: [{ question_id: 'q1', text: '测试问题', is_key: true }],
          corpus_ids: ['cor_x'],
          as_of: '2026-12-31T00:00:00Z',
          validation_policy_id: 'pol_x',
          report_template_id: 'tpl_x',
          budget: {
            max_model_calls: 1,
            max_input_tokens: 1000,
            max_output_tokens: 200,
            max_source_count: 1,
            max_source_bytes: 1000,
            deadline_at: null,
          },
        },
      },
    );
    assert.equal(bgWakeRes.details.pra_ok, false);
    const bgFailure = bgWakeRes.details.failure as { code: string };
    assert.equal(bgFailure.code, ACCESS_REVOKED);

    // 3) AsyncLocalStorage.snapshot() 绑定 assertInvocationCurrent 与 assertMemoryAudienceCurrent：
    //    在 ALS 上下文内创建工具实例，退出该上下文并异步执行时仍能读取原 ALS 值并触发终检守卫！
    const als = new AsyncLocalStorage<{ invocationValid: boolean; audienceValid: boolean }>();
    const entry = host.tools.get('pra_research_inspect');
    assert.ok(entry);

    const alsState = { invocationValid: true, audienceValid: true };
    const capturedTool = als.run(alsState, () =>
      entry.factory.create({
        sessionKey: 'sess_als',
        runId: 'run_als_1',
        requesterProfile: { id: 'owner_alice' },
        senderIsOwner: true,
        inputProvenance: 'direct_user',
        assertInvocationCurrent() {
          const store = als.getStore();
          assert.ok(store, 'assertInvocationCurrent 必须在捕获的 ALS 快照中执行');
          if (!store.invocationValid) {
            throw new Error('invocation_revoked_in_als_snapshot');
          }
        },
        assertMemoryAudienceCurrent() {
          const store = als.getStore();
          assert.ok(store, 'assertMemoryAudienceCurrent 必须在捕获的 ALS 快照中执行');
          if (!store.audienceValid) {
            throw new Error('audience_drifted_in_als_snapshot');
          }
        },
      }),
    );

    // 外部使会话受众失效后异步执行：应经 ALS 快照精确读到 audienceValid=false 并阻断
    alsState.audienceValid = false;
    const guardedRes = await capturedTool.execute('call_als_1', {
      payload: { task_id: 'tsk_any' },
    });
    assert.equal(guardedRes.details.pra_ok, false);
    const guardedFailure = guardedRes.details.failure as { code: string; details: { reason: string } };
    assert.equal(guardedFailure.code, ACCESS_REVOKED);
    assert.equal(guardedFailure.details.reason, 'host_invocation_guard_failed');
  } finally {
    handle.runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 3：全链路工具执行 + pra_report_deliver 原文直交 sourceReply + 操作员撤销快照
// ---------------------------------------------------------------------------

test('OC-3（全链路交付与直交探针）：经 OpenClaw v2 工具闭环完成研究并输出 details.sourceReply 原文直交，管理撤销仅操作员可达', async () => {
  const dir = makeTempDataDir('pra-oc-e2e-');
  const dataDir = join(dir, 'state');
  const host = new MockOpenClawGatewayHost();
  const handle = registerResearchAssistantPlugin(
    host.createApi({
      registrationMode: 'full',
      pluginConfig: {
        dataDir,
        ownerIds: ['owner_bob'],
        allowDirectSourceReply: true,
      },
    }),
  );

  const ownerCtx: OpenClawToolContextV2 = {
    sessionKey: 'sess_bob_1',
    runId: 'run_bob_1',
    requesterProfile: { id: 'owner_bob' },
    senderIsOwner: true,
    inputProvenance: 'direct_user',
  };

  try {
    const active = await handle.runtime.ensureInitialized();
    const adminCtx: RequestContext = {
      principal_id: 'owner_bob',
      principal_kind: 'human',
      project_id: active.projectId,
      grants: [
        {
          scope_type: 'project',
          scope_id: active.projectId,
          actions: ['read', 'write', 'ingest', 'deliver', 'admin'],
        },
      ],
      policy_epoch: 'epoch-0',
      request_id: 'req_oc_setup',
    };

    const corpus = await createCorpus(active.db, {
      project_id: active.projectId,
      name: 'OpenClaw 虚构样例资料集',
    });
    const policy = await registerValidationPolicy(active.db, active.objectsRoot, adminCtx, {
      validation_policy_id: 'pol_oc_standard',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });

    // 1) pra_research_create
    const createdRes = await host.invokeTool('pra_research_create', ownerCtx, {
      control: { idempotency_key: 'oc-create-1' },
      payload: {
        goal: '验证 OpenClaw 壳层全链路交付与原文直交',
        questions: [{ question_id: 'q1', text: '虚构组件甲 2.1 是否提供扫描 PDF OCR？', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: '2026-12-31T00:00:00Z',
        validation_policy_id: policy.validation_policy_id,
        report_template_id: 'tpl_oc_1',
        budget: {
          max_model_calls: 10,
          max_input_tokens: 10000,
          max_output_tokens: 2000,
          max_source_count: 4,
          max_source_bytes: 100000,
          deadline_at: '2027-01-01T00:00:00.000Z',
        },
      },
    });
    assert.equal(createdRes.details.pra_ok, true);
    const taskId = (createdRes.details.result as { data: { task_id: string } }).data.task_id;
    assert.ok(handle.runtime.getTrackedTasksForSession('sess_bob_1').includes(taskId));

    // 2) pra_source_ingest + Runner 执行摄入
    const ingAccRes = await host.invokeTool('pra_source_ingest', ownerCtx, {
      control: { idempotency_key: 'oc-ing-1' },
      payload: {
        task_id: taskId,
        source_ref: { kind: 'upload_ref', upload_ref: 'oc_starter_a' },
        corpus_id: corpus.corpus_id,
      },
    });
    assert.equal(ingAccRes.details.pra_ok, true);
    const ingOpId = (ingAccRes.details.result as { operation_id: string }).operation_id;

    const quoteText = '组件甲 2.1 提供 Markdown 和文本 PDF 导入，扫描 PDF 的 OCR 尚未提供。';
    const bytes = new TextEncoder().encode(quoteText);
    const ingExec = await active.runner.executeSourceIngestOperation({
      db: active.db,
      objectsRoot: active.objectsRoot,
      context: adminCtx,
      operation_id: ingOpId,
      side_effect_class: 'deterministic',
      budget_reserve: { source_count: 1, source_bytes: bytes.byteLength },
      provider: {
        async fetchAndParse() {
          return {
            canonical_uri: 'https://fictional.example.invalid/openclaw/component-a-2.1',
            version_label: '2.1',
            bytes,
            media_type: 'text/markdown',
            parser_build: 'oc-parser@1',
            normalizer_version: 'norm@1',
            config_hash: sha256Hex('oc-cfg-1'),
            quality: 0.96,
            blocks: [
              {
                ordinal: 0,
                block_type: 'paragraph',
                text: quoteText,
                locator: { kind: 'text_block', block_ordinal: 0, display_line_start: 1 },
              },
            ],
          };
        },
      },
    });
    await addCorpusSourceVersion(active.db, adminCtx, {
      corpus_id: corpus.corpus_id,
      source_version_id: ingExec.result.source_version_id,
    });

    // 3) pra_operation_inspect + pra_evidence_search + anchor + claim + link + review + seal
    const opInspect = await host.invokeTool('pra_operation_inspect', ownerCtx, {
      payload: { operation_id: ingOpId },
    });
    assert.equal(opInspect.details.pra_ok, true);
    assert.equal((opInspect.details.result as { status: string }).status, 'succeeded');

    const searchRes = await host.invokeTool('pra_evidence_search', ownerCtx, {
      control: { idempotency_key: 'oc-search-1' },
      payload: { task_id: taskId, question_id: 'q1', query: '组件甲 2.1 OCR', limit: 5 },
    });
    assert.equal(searchRes.details.pra_ok, true);

    const ancRes = await host.invokeTool('pra_evidence_anchor_create', ownerCtx, {
      control: { idempotency_key: 'oc-anc-1' },
      payload: {
        task_id: taskId,
        block_id: ingExec.result.block_ids[0],
        span: { start: 0, end: [...quoteText].length },
        quote: quoteText,
      },
    });
    assert.equal(ancRes.details.pra_ok, true);
    const anchorId = (ancRes.details.result as { data: { anchor_id: string } }).data.anchor_id;

    const claimRes = await host.invokeTool('pra_claim_propose', ownerCtx, {
      control: { idempotency_key: 'oc-claim-1' },
      payload: {
        task_id: taskId,
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '组件甲 2.1 尚未提供扫描 PDF OCR。',
        scope: { object: '组件甲', version: '2.1' },
      },
    });
    assert.equal(claimRes.details.pra_ok, true);
    const claimId = (claimRes.details.result as { data: { claim_revision_id: string } }).data.claim_revision_id;

    const linkRes = await host.invokeTool('pra_evidence_link_propose', ownerCtx, {
      control: { idempotency_key: 'oc-link-1' },
      payload: { claim_revision_id: claimId, anchor_ids: [anchorId], relation: 'supports' },
    });
    assert.equal(linkRes.details.pra_ok, true);
    const linkId = (linkRes.details.result as { data: { evidence_link_revision_id: string } }).data
      .evidence_link_revision_id;

    const reviewRec = await registerReviewRecordService(
      active.db,
      active.objectsRoot,
      adminCtx,
      { idempotency_key: 'oc-rev-1' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: linkId,
        method: 'model',
        judgement: 'passed_model',
        rationale: '原文逐字支撑',
        reviewer_build: 'oc-model@1',
      },
    );

    const sealRes = await host.invokeTool('pra_snapshot_seal', ownerCtx, {
      control: { idempotency_key: 'oc-seal-1', expected_revision: 0, expected_spec_revision: 1 },
      payload: {
        task_id: taskId,
        source_version_ids: [ingExec.result.source_version_id],
        parse_revision_ids: [ingExec.result.parse_revision_id],
        claim_revision_ids: [claimId],
        evidence_link_revision_ids: [linkId],
        review_record_ids: [reviewRec.data.review.review_id],
        claim_dependency_ids: [],
      },
    });
    assert.equal(sealRes.details.pra_ok, true);
    const snapId = (sealRes.details.result as { data: { snapshot_id: string } }).data.snapshot_id;

    // 4) pra_report_compose + pra_report_validate + pra_report_deliver（验证 sourceReply 原文直交）
    const composeRes = await host.invokeTool('pra_report_compose', ownerCtx, {
      control: { idempotency_key: 'oc-compose-1' },
      payload: {
        snapshot_id: snapId,
        report_template_id: 'tpl_oc_1',
        report_tree: {
          schema_version: '1.0',
          snapshot_id: snapId,
          nodes: [
            { node_id: 'h1', type: 'heading', text: '组件甲 2.1 OCR 核查' },
            { node_id: 'f1', type: 'fact', claim_revision_id: claimId, evidence_link_revision_ids: [linkId] },
          ],
        },
      },
    });
    assert.equal(composeRes.details.pra_ok, true);
    const reportRevId = (composeRes.details.result as { data: { report_revision_id: string } }).data
      .report_revision_id;

    const valAccRes = await host.invokeTool('pra_report_validate', ownerCtx, {
      control: { idempotency_key: 'oc-val-1' },
      payload: { report_revision_id: reportRevId, validation_policy_id: policy.validation_policy_id },
    });
    assert.equal(valAccRes.details.pra_ok, true);
    const valOpId = (valAccRes.details.result as { operation_id: string }).operation_id;

    const valExec = await executeReportValidationOperation({
      runner: active.runner,
      db: active.db,
      objectsRoot: active.objectsRoot,
      context: adminCtx,
      operation_id: valOpId,
    });

    const deliverEntry = host.tools.get('pra_report_deliver');
    assert.ok(deliverEntry);
    const deliverToolMeta = deliverEntry.factory.create(ownerCtx);
    assert.equal(deliverToolMeta.canDeliverSourceReply, true);
    assert.equal(deliverToolMeta.catalogMode, 'direct-only');

    const deliverRes = await host.invokeTool('pra_report_deliver', ownerCtx, {
      control: { idempotency_key: 'oc-deliver-1', expected_revision: 0, expected_spec_revision: 1 },
      payload: {
        report_revision_id: reportRevId,
        validation_run_id: valExec.validation_run.validation_run_id,
      },
    });
    assert.equal(deliverRes.details.pra_ok, true);
    const sourceReply = deliverRes.details.sourceReply as { text: string; final: boolean } | undefined;
    assert.ok(sourceReply, 'pra_report_deliver 必须在 details.sourceReply 附带直交原文');
    assert.equal(sourceReply.final, true);
    assert.ok(sourceReply.text.includes('组件甲 2.1'));
    assert.equal(deliverRes.content[0].text, sourceReply.text);

    // 5) 独立非模型操作员撤销快照成功（而智能体工具目录中完全不存在 snapshot.revoke）
    const revoked = await handle.runtime.revokeSnapshotAsOperator({
      operator_id: 'owner_bob',
      principal_kind: 'human',
      snapshot_id: snapId,
      reason: '测试操作员独立撤权边界',
    });
    assert.equal(revoked.ok, true);
  } finally {
    handle.runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 4：command:stop 取消会话任务与 gateway:shutdown 释放独占锁支持无缝重启
// ---------------------------------------------------------------------------

test('OC-4（Hook 生命周期探针）：command:stop 取消当前会话活跃任务并触发 AbortSignal；gateway:shutdown 释放锁供新实例接管', async () => {
  const dir = makeTempDataDir('pra-oc-hooks-');
  const dataDir = join(dir, 'state');
  const host = new MockOpenClawGatewayHost();
  const handle = registerResearchAssistantPlugin(
    host.createApi({
      registrationMode: 'full',
      pluginConfig: { dataDir, ownerIds: ['owner_carol'] },
    }),
  );

  const carolCtx: OpenClawToolContextV2 = {
    sessionKey: 'sess_carol_stop',
    runId: 'run_carol_1',
    requesterProfile: { id: 'owner_carol' },
    senderIsOwner: true,
    inputProvenance: 'direct_user',
  };

  try {
    const active = await handle.runtime.ensureInitialized();
    const adminCtx: RequestContext = {
      principal_id: 'owner_carol',
      principal_kind: 'human',
      project_id: active.projectId,
      grants: [
        {
          scope_type: 'project',
          scope_id: active.projectId,
          actions: ['read', 'write', 'ingest', 'deliver', 'admin'],
        },
      ],
      policy_epoch: 'epoch-0',
      request_id: 'req_carol_setup',
    };

    const corpus = await createCorpus(active.db, { project_id: active.projectId, name: 'StopTestCorpus' });
    const policy = await registerValidationPolicy(active.db, active.objectsRoot, adminCtx, {
      validation_policy_id: 'pol_oc_stop',
      policy: 'standard',
      allow_partial_delivery: true,
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      validator_build: 'validator@1',
    });

    const createdRes = await host.invokeTool('pra_research_create', carolCtx, {
      control: { idempotency_key: 'oc-stop-create' },
      payload: {
        goal: '验证 OpenClaw /stop 与关机锁释放',
        questions: [{ question_id: 'q1', text: '测试问题', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: '2026-12-31T00:00:00Z',
        validation_policy_id: policy.validation_policy_id,
        report_template_id: 'tpl_stop',
        budget: {
          max_model_calls: 5,
          max_input_tokens: 5000,
          max_output_tokens: 1000,
          max_source_count: 2,
          max_source_bytes: 50000,
          deadline_at: null,
        },
      },
    });
    assert.equal(createdRes.details.pra_ok, true);
    const taskId = (createdRes.details.result as { data: { task_id: string } }).data.task_id;

    // 模拟在途任务监听 AbortSignal，发送 OpenClaw command:stop Hook
    const trackedSignal = active.bridge.createTaskAbortSignal(taskId);
    assert.equal(trackedSignal.signal.aborted, false);

    await host.emitHook('command:stop', {
      type: 'command',
      action: 'stop',
      sessionKey: 'sess_carol_stop',
      timestamp: new Date().toISOString(),
    });

    assert.equal(trackedSignal.signal.aborted, true, 'command:stop 必须同步中止在途 AbortSignal');
    trackedSignal.cleanup();

    const inspected = await host.invokeTool('pra_research_inspect', carolCtx, {
      payload: { task_id: taskId },
    });
    assert.equal(inspected.details.pra_ok, true);
    const taskAfterStop = inspected.details.result as { status: string; control_revision: number };
    assert.equal(taskAfterStop.status, 'Cancelled');
    assert.equal(taskAfterStop.control_revision, 1);

    // 触发 gateway:shutdown Hook → 释放 runner.lock 并关闭 SQLite
    await host.emitHook('gateway:shutdown', {
      type: 'gateway',
      action: 'shutdown',
      timestamp: new Date().toISOString(),
      context: { reason: 'shutdown' },
    });
    assert.equal(handle.runtime.isInitialized(), false);

    // 重启新运行时实例能够无缝接管锁并读回同一 Cancelled 任务状态
    const restartedRuntime = new OpenClawResearchRuntime({
      config: { dataDir, ownerIds: ['owner_carol'] },
      runnerId: 'openclaw_runner_restarted',
    });
    try {
      const restartedInspect = await restartedRuntime.executeAgentTool(
        PRA_TOOL_SPECS.find((s) => s.openclawName === 'pra_research_inspect')!,
        carolCtx,
        { payload: { task_id: taskId } },
      );
      assert.equal(restartedInspect.details.pra_ok, true);
      assert.equal((restartedInspect.details.result as { status: string }).status, 'Cancelled');
    } finally {
      restartedRuntime.dispose();
    }
  } finally {
    handle.runtime.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
