// N08 / G1 公开虚构样例与集成验收夹具（严格对照 samples/STARTER.md 与 samples/expected-results.md）。
// 声明：本文件所有组件（组件甲 2.1、组件乙 1.4、虚构引擎 Gamma 等）、URI（*.example.invalid）与数据
// 均为本项目自建的模拟资料，不描述任何真实产品，亦不包含任何真实凭据或外部网络请求。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import {
  acceptReportValidateService,
  acceptSourceIngestService,
  addCorpusSourceVersion,
  composeReportService,
  createCorpus,
  createEvidenceAnchorService,
  createProject,
  createResearchTask,
  deliverReportService,
  executeReportValidationOperation,
  initializeSchema,
  inspectReportRevisionService,
  migrateToLatest,
  openDatabase,
  proposeClaimService,
  proposeEvidenceLinkService,
  readDeliveredArtifactService,
  registerReviewRecordService,
  registerValidationPolicy,
  ResearchCoreError,
  sealSnapshotService,
  searchEvidenceService,
  sha256Hex,
  SingleProcessRunner,
  type DeliverReportData,
  type InspectReportRevisionData,
  type ReportTree,
  type RequestContext,
  type SearchEvidenceData,
  type SemanticReviewProvider,
  type ValidationRun,
} from '../../../src/index.ts';

export interface G1Workspace {
  dir: string;
  dbPath: string;
  objectsRoot: string;
  lockFilePath: string;
  db: DatabaseSync;
  runner: SingleProcessRunner;
}

export async function withG1Workspace(fn: (ws: G1Workspace) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'pra-g1-n08-'));
  const dbPath = join(dir, 'research.db');
  const objectsRoot = join(dir, 'objects');
  const lockFilePath = join(dir, 'runner.lock');
  const db = openDatabase(dbPath);
  const runner = new SingleProcessRunner({ lockFilePath, runnerId: 'runner_g1_n08' });
  try {
    await initializeSchema(db);
    await migrateToLatest(db, { backupPath: join(dir, 'v1.bak.db') });
    runner.acquireOwnership();
    await fn({ dir, dbPath, objectsRoot, lockFilePath, db, runner });
  } finally {
    try {
      runner.releaseOwnership();
    } catch {
      // ignore cleanup
    }
    try {
      db.close();
    } catch {
      // ignore cleanup
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

export function makeG1Context(
  projectId: string,
  opts: {
    principal_id?: string;
    principal_kind?: 'human' | 'model' | 'service';
    policy_epoch?: string;
    grants?: RequestContext['grants'];
    request_id?: string;
  } = {},
): RequestContext {
  return {
    principal_id: opts.principal_id ?? 'g1_human_tester',
    principal_kind: opts.principal_kind ?? 'human',
    project_id: projectId,
    grants: opts.grants ?? [
      {
        scope_type: 'project',
        scope_id: projectId,
        actions: ['read', 'write', 'ingest', 'deliver', 'admin'],
      },
    ],
    policy_epoch: opts.policy_epoch ?? 'epoch-0',
    request_id: opts.request_id ?? 'req_g1',
  };
}

export async function expectRejectCode(
  promise: Promise<unknown>,
  code: string,
  reason?: string,
): Promise<ResearchCoreError> {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  if (!(caught instanceof ResearchCoreError)) {
    throw new Error(`期望 ResearchCoreError(${code})，实际：${String(caught)}`);
  }
  if (caught.code !== code) {
    throw new Error(`期望错误码 ${code}，实际：${caught.code}（${caught.message}）`);
  }
  if (reason !== undefined && caught.details.reason !== reason) {
    throw new Error(`期望 reason=${reason}，实际：${String(caught.details.reason)}`);
  }
  return caught;
}

export function expectThrowCode(
  fn: () => unknown,
  code: string,
  reason?: string,
): ResearchCoreError {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  if (!(caught instanceof ResearchCoreError)) {
    throw new Error(`期望 ResearchCoreError(${code})，实际：${String(caught)}`);
  }
  if (caught.code !== code) {
    throw new Error(`期望错误码 ${code}，实际：${caught.code}（${caught.message}）`);
  }
  if (reason !== undefined && caught.details.reason !== reason) {
    throw new Error(`期望 reason=${reason}，实际：${String(caught.details.reason)}`);
  }
  return caught;
}

export function countRows(db: DatabaseSync, sql: string, ...params: Array<string | number>): number {
  const row = db.prepare(sql).get(...params) as { n?: number | bigint } | undefined;
  return Number(row?.n ?? 0);
}

export const G1_DEFAULT_BUDGET = {
  max_model_calls: 25,
  max_input_tokens: 80000,
  max_output_tokens: 16000,
  max_source_count: 12,
  max_source_bytes: 5_000_000,
  deadline_at: '2026-12-31T23:59:59.000Z',
};

/**
 * 对应 samples/STARTER.md 的两份虚构模拟资料（组件甲 2.1 与组件乙 1.4），
 * 逐段保留 [A§1]–[A§3] 与 [B§1]–[B§3] 原始措辞。
 */
export const STARTER_DOC_A = {
  canonical_uri: 'https://fictional.example.invalid/starter/component-a-2.1',
  version_label: '2.1',
  blocks: [
    {
      ordinal: 0,
      block_type: 'paragraph',
      section_tag: 'A§1',
      text: '组件甲 2.1 提供 Markdown 和文本 PDF 的导入、全文检索及段落引用。扫描 PDF 的 OCR 尚未提供。',
      locator: { kind: 'text_block' as const, block_ordinal: 0, display_line_start: 9 },
    },
    {
      ordinal: 1,
      block_type: 'paragraph',
      section_tag: 'A§2',
      text: '组件甲 2.1 支持本地 embedding 模型。默认重排服务为远端接口；本说明未提供本地重排配置，也未说明遥测或更新检查的网络行为。',
      locator: { kind: 'text_block' as const, block_ordinal: 1, display_line_start: 13 },
    },
    {
      ordinal: 2,
      block_type: 'paragraph',
      section_tag: 'A§3',
      text: '报告可以按简短结论、对比表或详细说明输出。引用包含资料版本和段落位置。本文没有提供吞吐、准确率或硬件基准测试。',
      locator: { kind: 'text_block' as const, block_ordinal: 2, display_line_start: 17 },
    },
  ],
};

export const STARTER_DOC_B = {
  canonical_uri: 'https://fictional.example.invalid/starter/component-b-1.4',
  version_label: '1.4',
  blocks: [
    {
      ordinal: 0,
      block_type: 'paragraph',
      section_tag: 'B§1',
      text: '组件乙 1.4 提供 Markdown、文本 PDF 和扫描 PDF 的导入。扫描 PDF 使用本地 OCR；识别质量低的页会标记为待复核。',
      locator: { kind: 'pdf_page' as const, page_index: 0, display_page_label: '1' },
      source_map: { quality_flags: ['ocr_text'] },
    },
    {
      ordinal: 1,
      block_type: 'paragraph',
      section_tag: 'B§2',
      text: '本说明只描述组件乙 1.4 的参考配置：生成模型、embedding 和重排都指向本地端点。没有覆盖所有插件、遥测或浏览器网络行为，因此不构成整条系统完全离线的验证。',
      locator: { kind: 'pdf_page' as const, page_index: 1, display_page_label: '2' },
      source_map: { page: 2, rotation: 0 },
    },
    {
      ordinal: 2,
      block_type: 'paragraph',
      section_tag: 'B§3',
      text: '报告支持 Markdown 输出和段落引用；文档重新解析后旧引用能否保持有效尚未验证。本文没有提供吞吐、准确率或硬件基准测试。',
      locator: { kind: 'pdf_page' as const, page_index: 2, display_page_label: '3' },
      source_map: { page: 3, rotation: 0 },
    },
  ],
};

export interface StarterLoopRunResult {
  project_id: string;
  task_id: string;
  corpus_id: string;
  source_a_version_id: string;
  source_b_version_id: string;
  snapshot_id: string;
  sealed_manifest_hash: string;
  report_revision_id: string;
  validation_run: ValidationRun;
  delivery: DeliverReportData;
  inspected_after_restart: InspectReportRevisionData;
  read_delivered_markdown: string;
  search_results: Record<string, SearchEvidenceData>;
  deterministic_fingerprint: {
    search_top_quotes: Record<string, string[]>;
    search_top_scores: Record<string, number[]>;
    coverage_summary: Array<{ question_id: string; is_key: boolean; status: string }>;
    layer_results: ValidationRun['layer_results'];
    delivery_eligibility: ValidationRun['delivery_eligibility'];
    delivery_status: DeliverReportData['delivery_status'];
    review_level: DeliverReportData['review_level'];
    citation_count: number;
    citation_quotes: string[];
  };
}

/**
 * 在全新工作区上端到端运行一次完整的 G1 三维比较研究闭环（组件甲 2.1 vs 组件乙 1.4）：
 *   1. 创建项目、资料集、验证政策与研究任务（5 题：3 维度核心问题 + 2 项信息缺口）；
 *   2. 经异步 source.ingest + SingleProcessRunner 摄入资料 A 与资料 B；
 *   3. 经 evidence.search 逐维度检索并核对命中目标段落；
 *   4. 经 evidence.anchor.create + claim.propose + evidence.link.propose + review.register 建立证据链；
 *   5. 经 snapshot.seal 封存不可变研究快照；
 *   6. 经 report.compose 编排含 fact / inference / recommendation / table / gap 节点的 ReportTree 并渲染 Markdown；
 *   7. 经异步 report.validate + SingleProcessRunner 执行 V0–V4 验证；
 *   8. 经 report.deliver 完成 12 步短事务交付；
 *   9. 关闭并重开 SQLite 连接，执行重启后报告读回与确定性重渲染核验，以及交付后受控产物读取。
 */
export async function runStarterComparisonLoop(
  ws: G1Workspace,
  opts: {
    /**
     * 'partial_with_key_gaps': 将 q_perf 与 q_offline 设为 key 问题并显式标 gap → partial_only → delivered_partial；
     * 'complete_with_nonkey_gaps': 3 维度为 key 问题已全部 answered，q_perf/q_offline 为显式缺口 → complete → delivered_complete。
     */
    mode?: 'partial_with_key_gaps' | 'complete_with_nonkey_gaps';
    policy?: 'standard' | 'reviewed';
    semantic_reviewer?: SemanticReviewProvider;
  } = {},
): Promise<StarterLoopRunResult> {
  const mode = opts.mode ?? 'complete_with_nonkey_gaps';
  const policyKind = opts.policy ?? 'standard';
  const gapsAreKey = mode === 'partial_with_key_gaps';
  const useHuman = policyKind === 'reviewed';

  const project = createProject(ws.db);
  const ctx = makeG1Context(project.project_id);
  const corpus = await createCorpus(ws.db, {
    project_id: project.project_id,
    name: 'STARTER 虚构模拟资料集（甲 2.1 vs 乙 1.4）',
  });

  const questions = [
    { question_id: 'q_import', text: '资料导入能力与 OCR 支持有哪些差异？', is_key: true },
    { question_id: 'q_local_chain', text: '本地模型链路与离线边界如何？', is_key: true },
    { question_id: 'q_citation', text: '报告输出与引用溯源能力有何差异？', is_key: true },
    { question_id: 'q_perf', text: '两者的吞吐、准确率或硬件基准如何？', is_key: gapsAreKey },
    { question_id: 'q_offline', text: '任一组件是否已验证整条系统完全离线？', is_key: gapsAreKey },
  ];
  const keyQuestionIds = questions.filter((q) => q.is_key).map((q) => q.question_id);

  const policy = await registerValidationPolicy(ws.db, ws.objectsRoot, ctx, {
    validation_policy_id: `pol_g1_${policyKind}_${mode}`,
    policy: policyKind,
    allow_partial_delivery: true,
    key_question_ids: keyQuestionIds,
    key_claim_revision_ids: [],
    validator_build: 'validator@1',
  });

  const taskRes = await createResearchTask(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: 'g1-create-task' },
    {
      goal: '组件甲 2.1 与组件乙 1.4 三维比较（虚构模拟资料）',
      questions,
      corpus_ids: [corpus.corpus_id],
      as_of: '2026-12-01T00:00:00Z',
      validation_policy_id: policy.validation_policy_id,
      report_template_id: 'tpl_starter_comparison_v1',
      budget: G1_DEFAULT_BUDGET,
    },
  );
  const taskId = taskRes.data.task_id;

  // 1) 经异步 source.ingest + SingleProcessRunner 摄入资料 A 与资料 B。
  const ingestDoc = async (
    idemKey: string,
    doc: typeof STARTER_DOC_A | typeof STARTER_DOC_B,
  ): Promise<{
    source_version_id: string;
    parse_revision_id: string;
    block_ids: string[];
  }> => {
    const acc = await acceptSourceIngestService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: idemKey },
      {
        task_id: taskId,
        source_ref: { kind: 'upload_ref', upload_ref: `upload_${doc.version_label}` },
        corpus_id: corpus.corpus_id,
      },
    );
    const fullText = doc.blocks.map((b) => b.text).join('\n\n');
    const bytes = new TextEncoder().encode(fullText);
    const out = await ws.runner.executeSourceIngestOperation({
      db: ws.db,
      objectsRoot: ws.objectsRoot,
      context: ctx,
      operation_id: acc.operation_id,
      side_effect_class: 'deterministic',
      budget_reserve: { source_count: 1, source_bytes: bytes.byteLength },
      provider: {
        async fetchAndParse() {
          return {
            canonical_uri: doc.canonical_uri,
            version_label: doc.version_label,
            bytes,
            media_type: 'text/markdown',
            parser_build: 'starter-parser@1',
            normalizer_version: 'norm@1',
            config_hash: sha256Hex('starter-cfg-1'),
            quality: 0.96,
            blocks: doc.blocks.map((b) => ({
              ordinal: b.ordinal,
              block_type: b.block_type,
              text: b.text,
              locator: b.locator,
              ...('source_map' in b ? { source_map: b.source_map } : {}),
            })),
          };
        },
      },
    });
    return {
      source_version_id: out.result.source_version_id,
      parse_revision_id: out.result.parse_revision_id,
      block_ids: out.result.block_ids,
    };
  };

  const docA = await ingestDoc('g1-ingest-a', STARTER_DOC_A);
  const docB = await ingestDoc('g1-ingest-b', STARTER_DOC_B);

  // 确保两份资料归属任务资料集（executeSourceIngestOperation 传 corpus_id 时已自动关联，重复调用幂等安全）。
  await addCorpusSourceVersion(ws.db, ctx, {
    corpus_id: corpus.corpus_id,
    source_version_id: docA.source_version_id,
  });
  await addCorpusSourceVersion(ws.db, ctx, {
    corpus_id: corpus.corpus_id,
    source_version_id: docB.source_version_id,
  });

  // 2) 经 evidence.search 逐维度检出原文块。
  const searchQueries: Array<[string, string]> = [
    ['q_import', '扫描 PDF OCR 导入'],
    ['q_local_chain', '本地 embedding 重排 完全离线'],
    ['q_citation', '引用 资料版本 段落 重新解析'],
  ];
  const searchResults: Record<string, SearchEvidenceData> = {};
  for (const [qid, qText] of searchQueries) {
    const sr = await searchEvidenceService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: `g1-search-${qid}` },
      { task_id: taskId, question_id: qid, query: qText, limit: 6 },
    );
    searchResults[qid] = sr.data;
  }

  // 3) 创建 6 个精确码点锚点（A§1–A§3 与 B§1–B§3）。
  const createAnchor = async (key: string, blockId: string, text: string) =>
    createEvidenceAnchorService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: key },
      { task_id: taskId, block_id: blockId, span: { start: 0, end: [...text].length }, quote: text },
    );

  const aA1 = await createAnchor('g1-anc-a1', docA.block_ids[0], STARTER_DOC_A.blocks[0].text);
  const aA2 = await createAnchor('g1-anc-a2', docA.block_ids[1], STARTER_DOC_A.blocks[1].text);
  const aA3 = await createAnchor('g1-anc-a3', docA.block_ids[2], STARTER_DOC_A.blocks[2].text);
  const aB1 = await createAnchor('g1-anc-b1', docB.block_ids[0], STARTER_DOC_B.blocks[0].text);
  const aB2 = await createAnchor('g1-anc-b2', docB.block_ids[1], STARTER_DOC_B.blocks[1].text);
  const aB3 = await createAnchor('g1-anc-b3', docB.block_ids[2], STARTER_DOC_B.blocks[2].text);

  // 4) 提出三维度事实结论（保留版本与配置条件，不泛化离线）、推断与有条件建议。
  const cImpA = await proposeClaimService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: 'g1-c-imp-a' },
    {
      task_id: taskId,
      question_id: 'q_import',
      kind: 'reported_fact',
      statement: '组件甲 2.1 支持 Markdown 与文本 PDF 导入、全文检索及段落引用，但尚未提供扫描 PDF 的 OCR。',
      scope: { object: '组件甲', version: '2.1' },
    },
  );
  const cImpB = await proposeClaimService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: 'g1-c-imp-b' },
    {
      task_id: taskId,
      question_id: 'q_import',
      kind: 'reported_fact',
      statement: '组件乙 1.4 支持 Markdown、文本 PDF 及扫描 PDF 导入，扫描 PDF 采用本地 OCR 并把低质量页标记为待复核。',
      scope: { object: '组件乙', version: '1.4' },
    },
  );
  const cLocA = await proposeClaimService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: 'g1-c-loc-a' },
    {
      task_id: taskId,
      question_id: 'q_local_chain',
      kind: 'reported_fact',
      statement: '组件甲 2.1 支持本地 embedding，但默认重排为远端接口，且说明未提供本地重排配置与遥测/更新检查网络行为说明。',
      scope: { object: '组件甲', version: '2.1', conditions: ['默认重排为远端接口'] },
    },
  );
  const cLocB = await proposeClaimService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: 'g1-c-loc-b' },
    {
      task_id: taskId,
      question_id: 'q_local_chain',
      kind: 'reported_fact',
      statement: '组件乙 1.4 参考配置将生成模型、embedding 与重排指向本地端点，但未覆盖全部插件、遥测或浏览器网络行为，不构成整链完全离线验证。',
      scope: { object: '组件乙', version: '1.4', conditions: ['仅参考配置', '不构成整链离线验证'] },
    },
  );
  const cCitA = await proposeClaimService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: 'g1-c-cit-a' },
    {
      task_id: taskId,
      question_id: 'q_citation',
      kind: 'reported_fact',
      statement: '组件甲 2.1 支持多种报告格式，引用明确包含资料版本与段落位置。',
      scope: { object: '组件甲', version: '2.1' },
    },
  );
  const cCitB = await proposeClaimService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: 'g1-c-cit-b' },
    {
      task_id: taskId,
      question_id: 'q_citation',
      kind: 'reported_fact',
      statement: '组件乙 1.4 支持 Markdown 输出与段落引用，但重解析后旧引用是否保持有效尚未验证。',
      scope: { object: '组件乙', version: '1.4' },
    },
  );
  const cInf = await proposeClaimService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: 'g1-c-inf' },
    {
      task_id: taskId,
      question_id: 'q_import',
      kind: 'inference',
      statement: '在需要偶尔读取扫描 PDF 且偏好本地处理的前提下，组件乙 1.4 在文档覆盖范围上更贴合需求，但仍缺乏整链完全离线与重解析引用稳定性验证。',
      scope: { conditions: ['偶尔需要扫描 PDF OCR', '偏好本地模型链路'] },
      dependencies: [
        {
          parent_claim_revision_id: cImpA.data.claim_revision_id,
          dependency_type: 'premise',
          rationale: '组件甲 2.1 尚未提供扫描 PDF OCR',
        },
        {
          parent_claim_revision_id: cImpB.data.claim_revision_id,
          dependency_type: 'premise',
          rationale: '组件乙 1.4 提供本地 OCR 并标记低质量页',
        },
        {
          parent_claim_revision_id: cLocB.data.claim_revision_id,
          dependency_type: 'qualification',
          rationale: '组件乙参考配置不构成整链完全离线验证',
        },
        {
          parent_claim_revision_id: cCitB.data.claim_revision_id,
          dependency_type: 'qualification',
          rationale: '组件乙重解析后旧引用有效性尚未验证',
        },
      ],
    },
  );
  const cRec = await proposeClaimService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: 'g1-c-rec' },
    {
      task_id: taskId,
      question_id: 'q_local_chain',
      kind: 'recommendation',
      statement: '若扫描 PDF OCR 与本地重排为首要条件，可优先试用组件乙 1.4 并单独核查网络与重解析引用；若仅处理文本 PDF 且重视显式版本引用，可先核验组件甲 2.1 的本地重排可行性。',
      scope: { conditions: ['无吞吐/准确率基准前提', '需先核查整链离线与网络行为'] },
    },
  );

  // 5) 顺序链接证据并登记复核（遵循单连接非嵌套短事务不变量）。
  const factLinkSpecs: Array<{ key: string; claimId: string; anchorId: string }> = [
    { key: 'g1-l-impa', claimId: cImpA.data.claim_revision_id, anchorId: aA1.data.anchor_id },
    { key: 'g1-l-impb', claimId: cImpB.data.claim_revision_id, anchorId: aB1.data.anchor_id },
    { key: 'g1-l-loca', claimId: cLocA.data.claim_revision_id, anchorId: aA2.data.anchor_id },
    { key: 'g1-l-locb', claimId: cLocB.data.claim_revision_id, anchorId: aB2.data.anchor_id },
    { key: 'g1-l-cita', claimId: cCitA.data.claim_revision_id, anchorId: aA3.data.anchor_id },
    { key: 'g1-l-citb', claimId: cCitB.data.claim_revision_id, anchorId: aB3.data.anchor_id },
  ];
  const factLinks: Array<Awaited<ReturnType<typeof proposeEvidenceLinkService>>> = [];
  for (const spec of factLinkSpecs) {
    const linkRes = await proposeEvidenceLinkService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: spec.key },
      { claim_revision_id: spec.claimId, anchor_ids: [spec.anchorId], relation: 'supports' },
    );
    factLinks.push(linkRes);
  }

  const reviewIds: string[] = [];
  for (let i = 0; i < factLinks.length; i += 1) {
    const rev = await registerReviewRecordService(
      ws.db,
      ws.objectsRoot,
      ctx,
      { idempotency_key: `g1-rev-link-${i}` },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: factLinks[i].data.evidence_link_revision_id,
        method: useHuman ? 'human' : 'model',
        judgement: useHuman ? 'passed_human' : 'passed_model',
        rationale: '原文段落逐字支撑该事实陈述及版本/条件限定。',
        reviewer_build: useHuman ? 'g1-human@1' : 'g1-model@1',
      },
    );
    reviewIds.push(rev.data.review.review_id);
  }

  // 6) 封存不可变研究快照。
  const snapRes = await sealSnapshotService(
    ws.db,
    ws.objectsRoot,
    ctx,
    {
      idempotency_key: 'g1-seal-snapshot',
      expected_revision: taskRes.data.control_revision,
      expected_spec_revision: taskRes.data.spec_revision,
    },
    {
      task_id: taskId,
      source_version_ids: [docA.source_version_id, docB.source_version_id],
      parse_revision_ids: [docA.parse_revision_id, docB.parse_revision_id],
      claim_revision_ids: [
        cImpA.data.claim_revision_id,
        cImpB.data.claim_revision_id,
        cLocA.data.claim_revision_id,
        cLocB.data.claim_revision_id,
        cCitA.data.claim_revision_id,
        cCitB.data.claim_revision_id,
        cInf.data.claim_revision_id,
        cRec.data.claim_revision_id,
      ],
      evidence_link_revision_ids: factLinks.map((l) => l.data.evidence_link_revision_id),
      review_record_ids: reviewIds,
      claim_dependency_ids: cInf.data.dependency_ids,
    },
  );

  // 7) 编排 ReportTree 与受约束 Markdown 产物。
  const reportTree: ReportTree = {
    schema_version: '1.0',
    snapshot_id: snapRes.data.snapshot_id,
    nodes: [
      { node_id: 'h_dim1', type: 'heading', text: '一、资料导入能力对比' },
      {
        node_id: 'f_imp_a',
        type: 'fact',
        claim_revision_id: cImpA.data.claim_revision_id,
        evidence_link_revision_ids: [factLinks[0].data.evidence_link_revision_id],
      },
      {
        node_id: 'f_imp_b',
        type: 'fact',
        claim_revision_id: cImpB.data.claim_revision_id,
        evidence_link_revision_ids: [factLinks[1].data.evidence_link_revision_id],
      },
      { node_id: 'h_dim2', type: 'heading', text: '二、本地模型链路与离线边界' },
      {
        node_id: 'f_loc_a',
        type: 'fact',
        claim_revision_id: cLocA.data.claim_revision_id,
        evidence_link_revision_ids: [factLinks[2].data.evidence_link_revision_id],
      },
      {
        node_id: 'f_loc_b',
        type: 'fact',
        claim_revision_id: cLocB.data.claim_revision_id,
        evidence_link_revision_ids: [factLinks[3].data.evidence_link_revision_id],
      },
      { node_id: 'h_dim3', type: 'heading', text: '三、引用溯源能力对比' },
      {
        node_id: 'f_cit_a',
        type: 'fact',
        claim_revision_id: cCitA.data.claim_revision_id,
        evidence_link_revision_ids: [factLinks[4].data.evidence_link_revision_id],
      },
      {
        node_id: 'f_cit_b',
        type: 'fact',
        claim_revision_id: cCitB.data.claim_revision_id,
        evidence_link_revision_ids: [factLinks[5].data.evidence_link_revision_id],
      },
      {
        node_id: 'tbl_cmp',
        type: 'table',
        caption: '组件甲 2.1 与组件乙 1.4 三维对比摘要',
        columns: [
          { key: 'dim', label: '维度' },
          { key: 'a', label: '组件甲 2.1' },
          { key: 'b', label: '组件乙 1.4' },
        ],
        rows: [
          [
            { key: 'dim', value: '扫描 PDF OCR' },
            {
              key: 'a',
              value: '尚未提供',
              claim_revision_id: cImpA.data.claim_revision_id,
              evidence_link_revision_ids: [factLinks[0].data.evidence_link_revision_id],
            },
            {
              key: 'b',
              value: '本地 OCR（低质量页待复核）',
              claim_revision_id: cImpB.data.claim_revision_id,
              evidence_link_revision_ids: [factLinks[1].data.evidence_link_revision_id],
            },
          ],
          [
            { key: 'dim', value: '本地模型链路' },
            {
              key: 'a',
              value: '本地 embedding + 默认远端重排',
              claim_revision_id: cLocA.data.claim_revision_id,
              evidence_link_revision_ids: [factLinks[2].data.evidence_link_revision_id],
            },
            {
              key: 'b',
              value: '参考配置全本地（未验证整链离线）',
              claim_revision_id: cLocB.data.claim_revision_id,
              evidence_link_revision_ids: [factLinks[3].data.evidence_link_revision_id],
            },
          ],
          [
            { key: 'dim', value: '引用溯源' },
            {
              key: 'a',
              value: '含资料版本与段落位置',
              claim_revision_id: cCitA.data.claim_revision_id,
              evidence_link_revision_ids: [factLinks[4].data.evidence_link_revision_id],
            },
            {
              key: 'b',
              value: '段落引用（重解析有效性未验证）',
              claim_revision_id: cCitB.data.claim_revision_id,
              evidence_link_revision_ids: [factLinks[5].data.evidence_link_revision_id],
            },
          ],
        ],
      },
      { node_id: 'h_rec', type: 'heading', text: '四、推断与有条件建议' },
      {
        node_id: 'inf_summary',
        type: 'inference',
        claim_revision_id: cInf.data.claim_revision_id,
        dependency_ids: cInf.data.dependency_ids,
      },
      {
        node_id: 'rec_cond',
        type: 'recommendation',
        claim_revision_id: cRec.data.claim_revision_id,
      },
      { node_id: 'h_gaps', type: 'heading', text: '五、无法从当前资料回答的问题（信息缺口）' },
      {
        node_id: 'gap_perf',
        type: 'gap',
        question_id: 'q_perf',
        reason: '两份模拟说明均明确未提供吞吐、准确率或硬件基准测试，不得编造性能对比。',
      },
      {
        node_id: 'gap_offline',
        type: 'gap',
        question_id: 'q_offline',
        reason: '组件甲默认重排为远端接口且未说明遥测，组件乙参考配置未覆盖插件/遥测/浏览器行为，均未验证整链完全离线。',
      },
    ],
  };

  const composed = await composeReportService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: 'g1-compose-report' },
    {
      snapshot_id: snapRes.data.snapshot_id,
      report_template_id: 'tpl_starter_comparison_v1',
      report_tree: reportTree,
    },
  );

  // 8) 经异步 report.validate + SingleProcessRunner 执行 V0–V4 验证。
  const valAccepted = await acceptReportValidateService(
    ws.db,
    ws.objectsRoot,
    ctx,
    { idempotency_key: 'g1-validate-report' },
    {
      report_revision_id: composed.data.report_revision_id,
      validation_policy_id: policy.validation_policy_id,
    },
  );
  const valExecuted = await executeReportValidationOperation({
    runner: ws.runner,
    db: ws.db,
    objectsRoot: ws.objectsRoot,
    context: ctx,
    operation_id: valAccepted.operation_id,
    semantic_reviewer: opts.semantic_reviewer,
  });

  // 9) 经 report.deliver 完成 12 步短事务交付。
  const delivered = await deliverReportService(
    ws.db,
    ws.objectsRoot,
    ctx,
    {
      idempotency_key: 'g1-deliver-report',
      expected_revision: taskRes.data.control_revision,
      expected_spec_revision: taskRes.data.spec_revision,
    },
    {
      report_revision_id: composed.data.report_revision_id,
      validation_run_id: valExecuted.validation_run.validation_run_id,
      accept_partial: valExecuted.validation_run.delivery_eligibility === 'partial_only',
    },
  );

  // 10) 关闭连接并重新打开数据库（模拟重启），验证重启读回、确定性重渲染与交付后受控产物读取。
  ws.db.close();
  const reopened = openDatabase(ws.dbPath);
  ws.db = reopened;

  const inspected = inspectReportRevisionService(reopened, ws.objectsRoot, ctx, {
    report_revision_id: composed.data.report_revision_id,
    verify_rerender: true,
  });
  const readDelivered = readDeliveredArtifactService(reopened, ws.objectsRoot, ctx, {
    delivery_id: delivered.data.delivery_id,
  });

  const searchTopQuotes: Record<string, string[]> = {};
  const searchTopScores: Record<string, number[]> = {};
  for (const [qid, sr] of Object.entries(searchResults)) {
    searchTopQuotes[qid] = sr.packets.map((p) => p.text);
    searchTopScores[qid] = sr.packets.map((p) => p.score);
  }

  return {
    project_id: project.project_id,
    task_id: taskId,
    corpus_id: corpus.corpus_id,
    source_a_version_id: docA.source_version_id,
    source_b_version_id: docB.source_version_id,
    snapshot_id: snapRes.data.snapshot_id,
    sealed_manifest_hash: snapRes.data.sealed_manifest_hash,
    report_revision_id: composed.data.report_revision_id,
    validation_run: valExecuted.validation_run,
    delivery: delivered.data,
    inspected_after_restart: inspected,
    read_delivered_markdown: readDelivered.artifact_markdown,
    search_results: searchResults,
    deterministic_fingerprint: {
      search_top_quotes: searchTopQuotes,
      search_top_scores: searchTopScores,
      coverage_summary: valExecuted.validation_run.critical_question_coverage.map((c) => ({
        question_id: c.question_id,
        is_key: c.is_key,
        status: c.status,
      })),
      layer_results: valExecuted.validation_run.layer_results,
      delivery_eligibility: valExecuted.validation_run.delivery_eligibility,
      delivery_status: delivered.data.delivery_status,
      review_level: delivered.data.review_level,
      citation_count: inspected.citation_manifest.entries.length,
      citation_quotes: inspected.resolved_citations.flatMap((c) => c.anchors.map((a) => a.quote)),
    },
  };
}
