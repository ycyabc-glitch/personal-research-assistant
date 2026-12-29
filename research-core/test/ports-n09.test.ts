// N09 单一聊天宿主与模型适配端口探针测试（E15、E16、工具权限/防伪造/OpenClaw v2 终检守卫、取消与预算边界）。
// 仅经公共桶出口 src/index.ts 运行；E16 断连与重连核对使用真实本机回环 node:http 服务器与真实 TCP socket.destroy() 断连。
// 声明：全部测试材料与模型端点均为本机自建虚构模拟数据，不包含任何真实凭据或外网请求。

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ACCESS_REVOKED,
  BUDGET_EXHAUSTED,
  RESULT_UNKNOWN,
  VALIDATION_BLOCKED,
  HttpHostBridgeClient,
  OpenAiCompatibleModelAdapter,
  PasteOnlyChatHostAdapter,
  ResearchCoreHostBridge,
  acceptReportValidateService,
  acceptSourceIngestService,
  composeReportService,
  createCorpus,
  createEvidenceAnchorService,
  createModelPortSemanticReviewer,
  createProject,
  createResearchTask,
  executeReportValidationOperation,
  inspectOperationService,
  inspectResearchTask,
  loadAssistantProfileInFreshSession,
  modelUsageToBudgetTotals,
  proposeClaimService,
  proposeEvidenceLinkService,
  registerReviewRecordService,
  registerValidationPolicy,
  sealSnapshotService,
  sha256Hex,
  type HostCapabilities,
  type HostSessionIdentity,
  type ResearchCoreToolName,
  type WriteControl,
} from '../src/index.ts';
import {
  G1_DEFAULT_BUDGET,
  STARTER_DOC_A,
  countRows,
  expectRejectCode,
  expectThrowCode,
  makeG1Context,
  withG1Workspace,
  type G1Workspace,
} from './integration/fixtures/starter-comparison.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const EXAMPLE_PROFILE_PATH = resolve(REPO_ROOT, 'profiles/example.json');

const LOCAL_HOST_CAPABILITIES: HostCapabilities = {
  host_id: 'openclaw_compatible_local_bridge',
  host_version: 'probe-v0.1',
  can_read_repository: true,
  can_write_files: true,
  can_invoke_tools: true,
  can_stream_abort_signal: true,
  can_deliver_direct_reply: true,
  supports_local_runtime: true,
};

async function startLocalHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: String(err) }));
      }
    });
  });
  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections();
        server.close(() => resolveClose());
      }),
  };
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text.trim().length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {};
}

async function setupValidatedReportInWorkspace(ws: G1Workspace, prefix = 'n09') {
  const project = createProject(ws.db);
  const ctx = makeG1Context(project.project_id);
  const corpus = await createCorpus(ws.db, { project_id: project.project_id, name: `${prefix} 语料` });
  const policy = await registerValidationPolicy(ws.db, ws.objectsRoot, ctx, {
    validation_policy_id: `pol_${prefix}`,
    policy: 'standard',
    allow_partial_delivery: true,
    key_question_ids: ['q1'],
    key_claim_revision_ids: [],
    validator_build: 'validator@1',
  });
  const taskRes = await createResearchTask(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: `${prefix}-task` },
    {
      goal: `${prefix} 宿主适配探针任务`,
      questions: [{ question_id: 'q1', text: '组件甲 2.1 是否支持文本 PDF 导入？', is_key: true }],
      corpus_ids: [corpus.corpus_id],
      as_of: '2026-12-01T00:00:00Z',
      validation_policy_id: policy.validation_policy_id,
      report_template_id: `tpl_${prefix}`,
      budget: G1_DEFAULT_BUDGET,
    },
  );
  const taskId = taskRes.data.task_id;
  const text = STARTER_DOC_A.blocks[0].text;
  const bytes = new TextEncoder().encode(text);
  const ingAcc = await acceptSourceIngestService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: `${prefix}-ing` },
    { task_id: taskId, source_ref: { kind: 'upload_ref', upload_ref: `${prefix}_doc` }, corpus_id: corpus.corpus_id },
  );
  const ing = await ws.runner.executeSourceIngestOperation({
    db: ws.db,
    objectsRoot: ws.objectsRoot,
    context: ctx,
    operation_id: ingAcc.operation_id,
    side_effect_class: 'deterministic',
    budget_reserve: { source_count: 1, source_bytes: bytes.byteLength },
    provider: {
      async fetchAndParse() {
        return {
          canonical_uri: STARTER_DOC_A.canonical_uri,
          version_label: '2.1',
          bytes,
          media_type: 'text/markdown',
          parser_build: 'n09-parser@1',
          normalizer_version: 'norm@1',
          config_hash: sha256Hex('cfg-n09'),
          quality: 0.96,
          blocks: [
            {
              ordinal: 0,
              block_type: 'paragraph',
              text,
              locator: { kind: 'text_block', block_ordinal: 0, display_line_start: 1 },
            },
          ],
        };
      },
    },
  });
  const anc = await createEvidenceAnchorService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: `${prefix}-anc` },
    { task_id: taskId, block_id: ing.result.block_ids[0], span: { start: 0, end: [...text].length }, quote: text },
  );
  const claim = await proposeClaimService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: `${prefix}-claim` },
    {
      task_id: taskId,
      question_id: 'q1',
      kind: 'reported_fact',
      statement: '组件甲 2.1 支持 Markdown 与文本 PDF 导入，尚未提供扫描 PDF OCR。',
      scope: { object: '组件甲', version: '2.1' },
    },
  );
  const link = await proposeEvidenceLinkService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: `${prefix}-link` },
    { claim_revision_id: claim.data.claim_revision_id, anchor_ids: [anc.data.anchor_id], relation: 'supports' },
  );
  const rev = await registerReviewRecordService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: `${prefix}-rev` },
    {
      subject_type: 'evidence_link_revision',
      subject_revision_id: link.data.evidence_link_revision_id,
      method: 'model',
      judgement: 'passed_model',
      rationale: '原文逐字支撑',
      reviewer_build: 'n09-model@1',
    },
  );
  const snap = await sealSnapshotService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: `${prefix}-snap`, expected_revision: 0, expected_spec_revision: 1 },
    {
      task_id: taskId,
      source_version_ids: [ing.result.source_version_id],
      parse_revision_ids: [ing.result.parse_revision_id],
      claim_revision_ids: [claim.data.claim_revision_id],
      evidence_link_revision_ids: [link.data.evidence_link_revision_id],
      review_record_ids: [rev.data.review.review_id],
      claim_dependency_ids: [],
    },
  );
  const rep = await composeReportService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: `${prefix}-rep` },
    {
      snapshot_id: snap.data.snapshot_id,
      report_template_id: `tpl_${prefix}`,
      report_tree: {
        schema_version: '1.0',
        snapshot_id: snap.data.snapshot_id,
        nodes: [
          {
            node_id: 'f1',
            type: 'fact',
            claim_revision_id: claim.data.claim_revision_id,
            evidence_link_revision_ids: [link.data.evidence_link_revision_id],
          },
        ],
      },
    },
  );
  return {
    project,
    ctx,
    corpus,
    policy,
    taskId,
    snapId: snap.data.snapshot_id,
    reportRevisionId: rep.data.report_revision_id,
  };
}

// ---------------------------------------------------------------------------
// Test 1 (E15)：从新会话加载配置、只允许文本粘贴的宿主降级与诚实完成状态
// ---------------------------------------------------------------------------

test('N09-1 (E15)：新会话加载配置与纯文本粘贴宿主降级 → 状态诚实、绝不伪装本地运行', () => {
  const pasteHost = new PasteOnlyChatHostAdapter({ host_id: 'generic_paste_chat', host_version: 'unknown' });
  const exampleProfileJson = readFileSync(EXAMPLE_PROFILE_PATH, 'utf8');

  // 1) 新会话首次加载仓库真实 example.json（尚未粘贴公开样例正文）
  const loaded = pasteHost.loadProfileFromText(exampleProfileJson, {
    user_confirmed_preferences: true,
    starter_materials_provided: false,
  });
  assert.equal(loaded.ok, true);
  assert.equal(loaded.check_method, 'program_validated');
  assert.deepEqual(loaded.completion_states, ['profile_ready']);
  assert.deepEqual(loaded.blocking_states, ['blocked_on_project_read', 'needs_runtime_binding']);
  assert.ok(!loaded.completion_states.includes('runtime_configured'));
  assert.ok(!loaded.completion_states.includes('runtime_trial_passed'));
  assert.ok(loaded.assistant_card_markdown.includes('我的技术研究助理'));
  assert.ok(loaded.next_step_guidance.includes('samples/STARTER.md'));

  // 2) 即使粘贴的配置文本自称 runtime_binding_status='bound'，纯文本宿主仍绝不伪装本地运行
  const claimedBound = JSON.parse(exampleProfileJson) as Record<string, unknown>;
  claimedBound.runtime_binding_status = 'bound';
  const loadedBoundClaim = loadAssistantProfileInFreshSession(claimedBound, pasteHost.capabilities, {
    user_confirmed_preferences: true,
    starter_materials_provided: true,
  });
  assert.equal(loadedBoundClaim.ok, true);
  assert.ok(loadedBoundClaim.blocking_states.includes('needs_runtime_binding'));
  assert.ok(!loadedBoundClaim.completion_states.includes('runtime_configured'));
  assert.ok(!loadedBoundClaim.completion_states.includes('runtime_trial_passed'));
  assert.ok(loadedBoundClaim.honest_status_notice.includes('不代表本地实例已部署'));

  // 3) 非法配置（主工作流不在 enabled_workflows 或关闭 citations_required）被精确拒绝
  const invalidProfile = JSON.parse(exampleProfileJson) as Record<string, unknown>;
  invalidProfile.primary_workflow = 'topic_research';
  (invalidProfile.research_requirements as Record<string, unknown>).citations_required = false;
  const loadedInvalid = loadAssistantProfileInFreshSession(invalidProfile, pasteHost.capabilities);
  assert.equal(loadedInvalid.ok, false);
  assert.ok(loadedInvalid.errors.some((e) => e.includes('primary_workflow')));
  assert.ok(loadedInvalid.errors.some((e) => e.includes('citations_required')));

  // 4) 用户粘贴公开样例完成对话试用 → 诚实双状态（profile_ready + conversation_trial_passed + needs_runtime_binding），语义复核标 self_checked
  const trialEval = pasteHost.evaluatePastedStarterTrial({
    pasted_material_text: STARTER_DOC_A.blocks[0].text,
    trial_output_markdown: '结论 [A§1]；【推断】...；【信息缺口】无基准测试。',
    has_paragraph_citations: true,
    preserves_version_and_scope: true,
    distinguishes_inference_and_recommendation: true,
    lists_evidence_gaps: true,
  });
  assert.deepEqual(trialEval.completion_states, ['profile_ready', 'conversation_trial_passed']);
  assert.deepEqual(trialEval.blocking_states, ['needs_runtime_binding']);
  assert.equal(trialEval.profile_check_method, 'program_validated');
  assert.equal(trialEval.trial_check_method, 'self_checked');

  // 5) 纯文本宿主拒绝伪装调用本地工具
  expectThrowCode(
    () => pasteHost.requestLocalToolExecution('report.deliver'),
    VALIDATION_BLOCKED,
    'host_lacks_local_runtime',
  );
});

// ---------------------------------------------------------------------------
// Test 2（工具与权限边界探针）：防上下文伪造、管理边界、OpenClaw v2 终检守卫、直交产物与 A16
// ---------------------------------------------------------------------------

test('N09-2（工具与权限探针）：拒绝 payload 伪造上下文、禁止模型调用管理命令、OpenClaw v2 守卫失效即阻断、交付支持原文直交', async () => {
  await withG1Workspace(async (ws) => {
    const f = await setupValidatedReportInWorkspace(ws, 'p2');
    const valAcc = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      f.ctx,
      { idempotency_key: 'p2-val' },
      { report_revision_id: f.reportRevisionId, validation_policy_id: f.policy.validation_policy_id },
    );
    const valExec = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: f.ctx,
      operation_id: valAcc.operation_id,
    });

    const bridge = new ResearchCoreHostBridge({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      runner: ws.runner,
      capabilities: LOCAL_HOST_CAPABILITIES,
      resolvePolicy: () => ({
        project_id: f.project.project_id,
        grants: f.ctx.grants,
      }),
    });

    const modelIdentity: HostSessionIdentity = {
      session_id: 'sess_n09_1',
      run_id: 'run_n09_1',
      principal_id: 'agent_model',
      principal_kind: 'model',
      sender_is_owner: false,
      input_provenance: 'direct_user',
    };
    const humanIdentity: HostSessionIdentity = {
      session_id: 'sess_n09_1',
      run_id: 'run_n09_2',
      principal_id: 'owner_human',
      principal_kind: 'human',
      sender_is_owner: true,
      input_provenance: 'direct_user',
    };

    // 1) 模型试图在 payload 夹带 grants / project_id / policy_epoch → 立即拒返 context_spoofing_rejected
    const spoofRes = await bridge.dispatchToolCall({
      tool_name: 'research.inspect',
      identity: modelIdentity,
      payload: { task_id: f.taskId, grants: [{ scope_type: 'project', scope_id: 'other', actions: ['admin'] }] },
    });
    assert.equal(spoofRes.ok, false);
    assert.equal('status' in spoofRes, false, 'OpenClaw 兼容信封顶层不得暴露保留键 status');
    if (!spoofRes.ok) {
      assert.equal(spoofRes.error.code, VALIDATION_BLOCKED);
      assert.equal(spoofRes.error.details.reason, 'context_spoofing_rejected');
    }

    // 2) 模型主体试图调用管理命令 snapshot.revoke → model_principal_forbidden
    const adminAttempt = await bridge.dispatchToolCall({
      tool_name: 'snapshot.revoke',
      identity: modelIdentity,
      payload: { snapshot_id: f.snapId, reason: '模型企图越权撤销' },
    });
    assert.equal(adminAttempt.ok, false);
    if (!adminAttempt.ok) {
      assert.equal(adminAttempt.error.code, VALIDATION_BLOCKED);
      assert.equal(adminAttempt.error.details.reason, 'model_principal_forbidden');
    }

    // 3) OpenClaw v2 终检守卫（assertInvocationCurrent）失效 → ACCESS_REVOKED，0 条交付写入
    const expiredGuardIdentity: HostSessionIdentity = {
      ...humanIdentity,
      assertInvocationCurrent() {
        throw new Error('invocation_expired_after_session_steered');
      },
    };
    const guardBlocked = await bridge.dispatchToolCall({
      tool_name: 'report.deliver',
      identity: expiredGuardIdentity,
      control: { idempotency_key: 'p2-del-guarded', expected_revision: 0, expected_spec_revision: 1 },
      payload: {
        report_revision_id: f.reportRevisionId,
        validation_run_id: valExec.validation_run.validation_run_id,
      },
    });
    assert.equal(guardBlocked.ok, false);
    if (!guardBlocked.ok) {
      assert.equal(guardBlocked.error.code, ACCESS_REVOKED);
      assert.equal(guardBlocked.error.details.reason, 'host_invocation_guard_failed');
    }
    assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`), 0);

    // 4) ModelPort 语义复核桥（在任务交付终态前验证）：
    //    4a) 模型输出伪造 method='human' → 触发 A16 硬拒绝 model_cannot_claim_human_review；
    //    4b) 模型返回非 JSON 自由文本 → 降级为 unavailable / V2='not_run'（绝不标 passed）。
    let forgedCallCount = 0;
    const forgedServer = await startLocalHttpServer((_req, res) => {
      forgedCallCount += 1;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      if (forgedCallCount === 1) {
        res.end(
          JSON.stringify({
            id: 'resp_forged',
            model: 'mock-forger',
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    status: 'completed',
                    findings: [
                      {
                        code: 'FAKE_HUMAN',
                        severity: 'warning',
                        target_type: 'claim_revision',
                        target_revision_id: 'cr_1',
                        message: '模型冒充人工',
                        repair_action: 'revise_claim',
                        evidence_refs: [],
                        method: 'human',
                      },
                    ],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 40 },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          id: 'resp_nonjson',
          model: 'mock-forger',
          choices: [{ finish_reason: 'stop', message: { content: '这是一段非 JSON 自由文本' } }],
          usage: { prompt_tokens: 80, completion_tokens: 20 },
        }),
      );
    });
    try {
      const modelPort = new OpenAiCompatibleModelAdapter({
        provider_id: 'local-mock',
        model_id: 'mock-forger',
        base_url: forgedServer.baseUrl,
      });
      const reviewer = createModelPortSemanticReviewer({ model_port: modelPort });
      const valForgeAcc = await acceptReportValidateService(
        ws.db,
        ws.objectsRoot,
        f.ctx,
        { idempotency_key: 'p2-val-forge' },
        { report_revision_id: f.reportRevisionId, validation_policy_id: f.policy.validation_policy_id },
      );
      await expectRejectCode(
        executeReportValidationOperation({
          runner: ws.runner,
          db: ws.db,
          objectsRoot: ws.objectsRoot,
          context: f.ctx,
          operation_id: valForgeAcc.operation_id,
          semantic_reviewer: reviewer,
        }),
        VALIDATION_BLOCKED,
        'model_cannot_claim_human_review',
      );

      const valNonJsonAcc = await acceptReportValidateService(
        ws.db,
        ws.objectsRoot,
        f.ctx,
        { idempotency_key: 'p2-val-nonjson' },
        { report_revision_id: f.reportRevisionId, validation_policy_id: f.policy.validation_policy_id },
      );
      const valNonJsonExec = await executeReportValidationOperation({
        runner: ws.runner,
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: f.ctx,
        operation_id: valNonJsonAcc.operation_id,
        semantic_reviewer: reviewer,
      });
      assert.equal(valNonJsonExec.validation_run.layer_results.V2, 'not_run');
      assert.notEqual(valNonJsonExec.validation_run.delivery_eligibility, 'complete');
    } finally {
      await forgedServer.close();
    }

    // 5) 合法人类主体经网桥使用已通过的 valExec 交付 → OpenClaw 安全信封 + canDeliverSourceReply 原文直交
    const delivered = await bridge.dispatchToolCall({
      tool_name: 'report.deliver',
      identity: humanIdentity,
      control: { idempotency_key: 'p2-del-ok', expected_revision: 0, expected_spec_revision: 1 },
      payload: {
        report_revision_id: f.reportRevisionId,
        validation_run_id: valExec.validation_run.validation_run_id,
      },
    });
    assert.equal(delivered.ok, true);
    assert.equal('status' in delivered, false);
    if (delivered.ok) {
      assert.ok(delivered.source_reply !== undefined);
      assert.equal(delivered.source_reply.final, true);
      assert.ok(delivered.source_reply.text.includes('组件甲 2.1'));
    }

    // 核验工具账本记录了所有 4 次网桥调用（3 次拒绝 + 1 次成功）。
    const ledger = bridge.getToolCallLedger();
    assert.equal(ledger.length, 4);
    assert.equal(ledger.filter((e) => !e.ok).length, 3);
    assert.equal(ledger.filter((e) => e.ok).length, 1);
  });
});

// ---------------------------------------------------------------------------
// Test 3（取消与预算探针）：宿主 /stop 联锁中止真实在途 HTTP 模型请求 + 预检预算零发出
// ---------------------------------------------------------------------------

test('N09-3（取消与预算探针）：宿主 /stop 立即中止在途 HTTP 模型调用并转 Cancelled，超预算预检 0 次外发', async () => {
  await withG1Workspace(async (ws) => {
    const f = await setupValidatedReportInWorkspace(ws, 'p3');
    let serverHits = 0;
    let notifyServerReceived!: () => void;
    const serverReceivedPromise = new Promise<void>((r) => {
      notifyServerReceived = r;
    });

    const slowServer = await startLocalHttpServer((req, res) => {
      serverHits += 1;
      notifyServerReceived();
      // 故意挂起响应，等待客户端 AbortSignal 中止或关闭连接
      req.on('close', () => {
        res.destroy();
      });
    });

    try {
      const bridge = new ResearchCoreHostBridge({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        runner: ws.runner,
        capabilities: LOCAL_HOST_CAPABILITIES,
        resolvePolicy: () => ({
          project_id: f.project.project_id,
          grants: f.ctx.grants,
        }),
      });
      const modelPort = new OpenAiCompatibleModelAdapter({
        provider_id: 'slow-mock',
        model_id: 'slow-1',
        base_url: slowServer.baseUrl,
        timeout_ms: 15_000,
      });

      // 1) 超预算预检：remaining_budget.model_calls=0 → 发出前即阻断 BUDGET_EXHAUSTED，serverHits 保持 0
      await expectRejectCode(
        modelPort.invoke({
          external_request_id: 'req_budget_zero',
          messages: [{ role: 'user', content: '不应发出' }],
          remaining_budget: { model_calls: 0, input_tokens: 100, output_tokens: 100 },
        }),
        BUDGET_EXHAUSTED,
        'model_calls_exhausted',
      );
      assert.equal(serverHits, 0);

      // 2) 真实在途 HTTP 模型请求在收到宿主 /stop（handleHostAbort）后立即收到 AbortSignal 中止
      const { signal, cleanup } = bridge.createTaskAbortSignal(f.taskId);
      const inFlightPromise = modelPort.invoke({
        external_request_id: 'req_abort_live',
        messages: [{ role: 'user', content: '挂起请求等待取消' }],
        signal,
      });
      await serverReceivedPromise;
      assert.equal(serverHits, 1);

      const humanIdentity: HostSessionIdentity = {
        session_id: 'sess_abort',
        run_id: 'run_abort',
        principal_id: 'owner_human',
        principal_kind: 'human',
        sender_is_owner: true,
      };
      const cancelEnv = await bridge.handleHostAbort({
        identity: humanIdentity,
        task_id: f.taskId,
        idempotency_key: 'p3-host-stop',
        expected_revision: 0,
      });
      assert.equal(cancelEnv.ok, true);
      assert.equal(signal.aborted, true, '宿主 /stop 必须触发在途任务 AbortSignal');

      // 在途外部请求被中止时因远端已收到请求，ModelPort 必须如实报 RESULT_UNKNOWN（不得当作零消耗）
      await expectRejectCode(inFlightPromise, RESULT_UNKNOWN, 'aborted_after_dispatch_result_unknown');
      cleanup();

      const taskAfterStop = inspectResearchTask(ws.db, ws.objectsRoot, f.ctx, { task_id: f.taskId });
      assert.equal(taskAfterStop.status, 'Cancelled');
      const mLedger = modelPort.getInvocationLedger();
      assert.equal(mLedger.length, 2);
      assert.equal(mLedger[0].error_code, BUDGET_EXHAUSTED);
      assert.equal(mLedger[1].status, 'result_unknown');
    } finally {
      await slowServer.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Test 4 (E16-A)：真实 HTTP 模型请求成功但响应丢失 → 重连只读核对，零重复调用与精确预算结算
// ---------------------------------------------------------------------------

test('N09-4 (E16-A 真实网络断连)：模型 HTTP 请求在服务端成功后断连丢失响应 → 转 reconciling + held_unknown，重连核对精确结算零重复', async () => {
  await withG1Workspace(async (ws) => {
    const f = await setupValidatedReportInWorkspace(ws, 'e16a');
    let serverExecutions = 0;
    const savedReceipts = new Map<string, Record<string, unknown>>();

    const modelServer = await startLocalHttpServer(async (req, res) => {
      const url = req.url ?? '/';
      if (req.method === 'POST' && url === '/v1/chat/completions') {
        await readJsonBody(req);
        const extId = String(req.headers['x-request-id'] ?? '');
        serverExecutions += 1;
        const responseObj = {
          id: `cmpl_${extId}`,
          model: 'qwen-mock-e16',
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify({ status: 'completed', findings: [] }) },
            },
          ],
          usage: { prompt_tokens: 640, completion_tokens: 180 },
        };
        savedReceipts.set(extId, { status: 'succeeded', response: responseObj });
        // 服务端已成功执行并落盘回执，但在发送任何响应字节前强制断开 TCP 连接（模拟真实网络响应丢失）！
        req.socket.destroy();
        return;
      }
      if (req.method === 'GET' && url.startsWith('/v1/requests/')) {
        const extId = decodeURIComponent(url.slice('/v1/requests/'.length));
        const saved = savedReceipts.get(extId);
        if (!saved) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'not_found' }));
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(saved));
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    try {
      const modelPort = new OpenAiCompatibleModelAdapter({
        provider_id: 'local-e16-model',
        model_id: 'qwen-mock-e16',
        base_url: `${modelServer.baseUrl}/v1`,
      });
      const extReqId = 'ext_e16a_val_001';
      const valAcc = await acceptReportValidateService(
        ws.db,
        ws.objectsRoot,
        f.ctx,
        { idempotency_key: 'e16a-val-op' },
        { report_revision_id: f.reportRevisionId, validation_policy_id: f.policy.validation_policy_id },
      );

      // 1) 发起 report.validate：真实 HTTP POST 在服务端成功后断连 → RESULT_UNKNOWN + reconciling + held_unknown
      await expectRejectCode(
        executeReportValidationOperation({
          runner: ws.runner,
          db: ws.db,
          objectsRoot: ws.objectsRoot,
          context: f.ctx,
          operation_id: valAcc.operation_id,
          side_effect_class: 'external_side_effect',
          external_request_id: extReqId,
          budget_reserve: { model_calls: 1, input_tokens: 800, output_tokens: 300 },
          semantic_reviewer: createModelPortSemanticReviewer({
            model_port: modelPort,
            external_request_id: extReqId,
            operation_id: valAcc.operation_id,
            attempt: 1,
          }),
        }),
        RESULT_UNKNOWN,
      );

      assert.equal(serverExecutions, 1, '服务端应只执行过 1 次模型推理');
      assert.equal(inspectOperationService(ws.db, f.ctx, { operation_id: valAcc.operation_id }).status, 'reconciling');
      const taskReconciling = inspectResearchTask(ws.db, ws.objectsRoot, f.ctx, { task_id: f.taskId });
      assert.equal(taskReconciling.status, 'Reconciling');
      assert.equal(taskReconciling.budget_usage.reserved_or_held_unknown.model_calls, 1);
      assert.equal(taskReconciling.budget_usage.reserved_or_held_unknown.input_tokens, 800);
      assert.equal(taskReconciling.budget_usage.settled.model_calls, 0);

      // 2) 重连后通过只读核对接口查询原 external_request_id，取得服务端精确结果与 token 用量（640/180）
      const reconciled = await modelPort.reconcileInvocation(extReqId);
      assert.equal(reconciled.status, 'succeeded');
      if (reconciled.status !== 'succeeded') {
        throw new Error('预期核对为 succeeded');
      }
      assert.deepEqual(reconciled.response.usage, {
        model_calls: 1,
        input_tokens: 640,
        output_tokens: 180,
      });

      // 3) 经 SingleProcessRunner 核对出口按实测用量结算（零重复调用、零重复或遗漏记账）
      const settled = await ws.runner.reconcileOperationAttempt({
        db: ws.db,
        objectsRoot: ws.objectsRoot,
        context: f.ctx,
        operation_id: valAcc.operation_id,
        attempt: 1,
        outcome: 'succeeded',
        external_request_id: extReqId,
        budget_settled: modelUsageToBudgetTotals(reconciled.response.usage),
        receipt: {
          reconciled_from_external_request_id: extReqId,
          provider_response_id: reconciled.response.provider_response_id,
        },
      });
      assert.equal(settled.operation_status, 'succeeded');
      assert.equal(settled.budget_state, 'settled');
      assert.equal(serverExecutions, 1, '重连核对绝不得触发第 2 次模型推理');

      const taskSettled = inspectResearchTask(ws.db, ws.objectsRoot, f.ctx, { task_id: f.taskId });
      assert.equal(taskSettled.budget_usage.reserved_or_held_unknown.model_calls, 0);
      assert.equal(taskSettled.budget_usage.settled.model_calls, 1);
      assert.equal(taskSettled.budget_usage.settled.input_tokens, 640);
      assert.equal(taskSettled.budget_usage.settled.output_tokens, 180);

      // 核验模型调用账本完整记录了初次断连错误与重连核对成功两条记录。
      const ledger = modelPort.getInvocationLedger();
      assert.equal(ledger.length, 2);
      assert.equal(ledger[0].status, 'result_unknown');
      assert.equal(ledger[0].error_code, RESULT_UNKNOWN);
      assert.equal(ledger[1].status, 'reconciled_succeeded');
      assert.deepEqual(ledger[1].usage, { model_calls: 1, input_tokens: 640, output_tokens: 180 });
    } finally {
      await modelServer.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Test 5 (E16-B)：真实 HTTP 宿主工具交付提交后响应丢失 → 重连按原幂等键核对返回同一交付回执
// ---------------------------------------------------------------------------

test('N09-5 (E16-B 真实网络断连)：HTTP 宿主 report.deliver 提交后断连丢响应 → 重连按原幂等键核对返回同一 delivery_id 且零重复交付', async () => {
  await withG1Workspace(async (ws) => {
    const f = await setupValidatedReportInWorkspace(ws, 'e16b');
    const valAcc = await acceptReportValidateService(
      ws.db,
      ws.objectsRoot,
      f.ctx,
      { idempotency_key: 'e16b-val' },
      { report_revision_id: f.reportRevisionId, validation_policy_id: f.policy.validation_policy_id },
    );
    const valExec = await executeReportValidationOperation({
      runner: ws.runner,
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: f.ctx,
      operation_id: valAcc.operation_id,
    });

    const bridge = new ResearchCoreHostBridge({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      runner: ws.runner,
      capabilities: LOCAL_HOST_CAPABILITIES,
      resolvePolicy: () => ({
        project_id: f.project.project_id,
        grants: f.ctx.grants,
      }),
    });
    const humanIdentity: HostSessionIdentity = {
      session_id: 'sess_e16b',
      run_id: 'run_e16b',
      principal_id: 'owner_human',
      principal_kind: 'human',
      sender_is_owner: true,
    };

    let dropFirstDeliverResponse = true;
    const hostServer = await startLocalHttpServer(async (req, res) => {
      const url = req.url ?? '/';
      if (req.method === 'POST' && url.startsWith('/tools/')) {
        const toolName = decodeURIComponent(url.slice('/tools/'.length)) as ResearchCoreToolName;
        const body = await readJsonBody(req);
        const envelope = await bridge.dispatchToolCall({
          tool_name: toolName,
          identity: humanIdentity,
          control: body.control as WriteControl | undefined,
          payload: body.payload,
          request_id: typeof body.request_id === 'string' ? body.request_id : undefined,
        });
        if (toolName === 'report.deliver' && dropFirstDeliverResponse) {
          dropFirstDeliverResponse = false;
          // 宿主端已完成 report.deliver T2 短事务提交，在响应写出前断开 TCP 连接！
          req.socket.destroy();
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(envelope));
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    try {
      const client = new HttpHostBridgeClient({ base_url: hostServer.baseUrl });
      const deliverControl: WriteControl = {
        idempotency_key: 'e16b-deliver-idem-1',
        expected_revision: 0,
        expected_spec_revision: 1,
      };
      const deliverPayload = {
        report_revision_id: f.reportRevisionId,
        validation_run_id: valExec.validation_run.validation_run_id,
      };

      // 1) 首次 HTTP 调用：服务端已提交 T2，但客户端遇断连获 RESULT_UNKNOWN
      await expectRejectCode(
        client.invokeTool({
          tool_name: 'report.deliver',
          control: deliverControl,
          payload: deliverPayload,
        }),
        RESULT_UNKNOWN,
        'host_transport_response_lost',
      );
      assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`), 1);

      // 2) 重连后按原幂等键重放核对，并查询 operation.inspect
      const replayedEnv = await client.invokeTool<{
        operation_id: string;
        replayed: boolean;
        data: { delivery_id: string; delivery_status: string };
      }>({
        tool_name: 'report.deliver',
        control: deliverControl,
        payload: deliverPayload,
      });
      assert.equal(replayedEnv.ok, true);
      if (!replayedEnv.ok) {
        throw new Error('重连重放应返回已提交回执');
      }
      assert.equal(replayedEnv.data.replayed, true);
      assert.equal(replayedEnv.data.data.delivery_status, 'delivered_complete');
      assert.ok(replayedEnv.source_reply?.text.includes('组件甲 2.1'));
      assert.equal(countRows(ws.db, `SELECT COUNT(*) AS n FROM delivery_receipt`), 1, '绝不得产生重复交付回执');

      // 经 operation.inspect 再次核对同一操作状态为 succeeded
      const inspectedOp = await client.invokeTool<{ operation_id: string; status: string }>({
        tool_name: 'operation.inspect',
        payload: { operation_id: replayedEnv.data.operation_id },
      });
      assert.equal(inspectedOp.ok, true);
      if (inspectedOp.ok) {
        assert.equal(inspectedOp.data.operation_id, replayedEnv.data.operation_id);
        assert.equal(inspectedOp.data.status, 'succeeded');
      }

      // 核验客户端与宿主双侧账本完整记录了断连错误与重连核对
      const clientLedger = client.getClientLedger();
      assert.equal(clientLedger.length, 3);
      assert.equal(clientLedger[0].outcome, 'transport_response_lost');
      assert.equal(clientLedger[0].error_code, RESULT_UNKNOWN);
      assert.equal(clientLedger[1].outcome, 'ok');
      assert.equal(clientLedger[2].outcome, 'ok');
      assert.equal(bridge.getToolCallLedger().length, 3);
    } finally {
      await hostServer.close();
    }
  });
});
