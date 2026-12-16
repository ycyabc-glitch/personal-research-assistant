// N03 授权上下文与研究对象持久化服务验收测试（E01 / E03 / E09 / E13 / 重启读回 / 事务原子性）。

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import {
  ACCESS_REVOKED,
  addClaimDependencyService,
  addCorpusSourceVersion,
  ANCHOR_MISMATCH,
  beginOperation,
  createCorpus,
  createEvidenceAnchorService,
  createProject,
  createResearchTask,
  IDEMPOTENCY_CONFLICT,
  ingestSource,
  initializeSchema,
  inspectClaimEvidenceSummary,
  inspectResearchTask,
  inspectSnapshotService,
  migrateToLatest,
  openDatabase,
  proposeClaimService,
  proposeEvidenceLinkService,
  registerReviewRecordService,
  registerValidationPolicy,
  ResearchCoreError,
  reviseResearchTask,
  REVISION_CONFLICT,
  revokeSnapshotService,
  SCOPE_MISMATCH,
  sealSnapshotService,
  sha256Hex,
  VALIDATION_BLOCKED,
  type RequestContext,
} from '../src/index.ts';

function withTempEnv(
  fn: (env: { dir: string; dbPath: string; objectsRoot: string; db: DatabaseSync }) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'pra-n03-test-'));
  const dbPath = join(dir, 'research.db');
  const objectsRoot = join(dir, 'objects');
  const db = openDatabase(dbPath);
  return Promise.resolve()
    .then(async () => {
      await initializeSchema(db);
      await migrateToLatest(db, { backupPath: join(dir, 'v1.bak.db') });
      await fn({ dir, dbPath, objectsRoot, db });
    })
    .finally(() => {
      try {
        db.close();
      } catch {
        // 测试中可能已手动关闭连接验证重启
      }
      rmSync(dir, { recursive: true, force: true });
    });
}

function makeCtx(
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
    principal_id: opts.principal_id ?? 'user_1',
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
    request_id: opts.request_id ?? 'req_1',
  };
}

async function rejectsCode(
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
  assert.ok(caught instanceof ResearchCoreError, `期望 ResearchCoreError(${code})，实际：${String(caught)}`);
  assert.equal(caught.code, code);
  if (reason !== undefined) {
    assert.equal(caught.details.reason, reason);
  }
  return caught;
}

const DEFAULT_BUDGET = {
  max_model_calls: 20,
  max_input_tokens: 50000,
  max_output_tokens: 10000,
  max_source_count: 10,
  max_source_bytes: 5_000_000,
  deadline_at: '2026-12-31T23:59:59.000Z',
};

// ---------------------------------------------------------------------------
// 1. 授权边界、未知字段拒绝、跨项目隔离（E03 / A20 / §7.1 / §7.4）
// ---------------------------------------------------------------------------

test('N03 + E03：未知字段、过期 policy_epoch、缺授权、模型越权管理入口与跨项目引用一律拒绝', async () => {
  await withTempEnv(async ({ db, objectsRoot }) => {
    const p1 = createProject(db, { policy_epoch: 'epoch-1' });
    const p2 = createProject(db, { policy_epoch: 'epoch-1' });
    const c1 = await createCorpus(db, { project_id: p1.project_id, name: 'P1 资料集' });
    const c2 = await createCorpus(db, { project_id: p2.project_id, name: 'P2 资料集' });

    const ctx1 = makeCtx(p1.project_id, { policy_epoch: 'epoch-1' });
    const ctx2 = makeCtx(p2.project_id, { policy_epoch: 'epoch-1' });

    // 1a. 模型主体不能调用非模型管理入口（registerValidationPolicy）
    await rejectsCode(
      registerValidationPolicy(
        db,
        objectsRoot,
        makeCtx(p1.project_id, { principal_kind: 'model', policy_epoch: 'epoch-1' }),
        {
          policy: 'standard',
          key_question_ids: ['q1'],
          key_claim_revision_ids: [],
          allow_partial_delivery: true,
          validator_build: 'val@1',
        },
      ),
      VALIDATION_BLOCKED,
      'model_principal_forbidden',
    );

    // 1b. 未知字段（additionalProperties: false）拒绝
    await rejectsCode(
      registerValidationPolicy(db, objectsRoot, ctx1, {
        policy: 'standard',
        key_question_ids: ['q1'],
        key_claim_revision_ids: [],
        allow_partial_delivery: true,
        validator_build: 'val@1',
        // @ts-expect-error 测试运行期注入未知字段
        rogue_field: 'bypass',
      }),
      VALIDATION_BLOCKED,
      'schema_validation_failed',
    );

    // 1c. 过期 policy_epoch → ACCESS_REVOKED
    await rejectsCode(
      registerValidationPolicy(
        db,
        objectsRoot,
        makeCtx(p1.project_id, { policy_epoch: 'epoch-stale' }),
        {
          policy: 'standard',
          key_question_ids: ['q1'],
          key_claim_revision_ids: [],
          allow_partial_delivery: true,
          validator_build: 'val@1',
        },
      ),
      ACCESS_REVOKED,
      'policy_epoch_mismatch',
    );

    // 1d. 正常登记两项目政策与资料
    const pol1 = await registerValidationPolicy(db, objectsRoot, ctx1, {
      policy: 'standard',
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      allow_partial_delivery: true,
      validator_build: 'val@1',
    });
    const pol2 = await registerValidationPolicy(db, objectsRoot, ctx2, {
      policy: 'standard',
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      allow_partial_delivery: true,
      validator_build: 'val@1',
    });

    const ing1 = await ingestSource(db, objectsRoot, {
      project_id: p1.project_id,
      canonical_uri: 'https://example.invalid/comp-a-v2.1',
      bytes: new TextEncoder().encode('版本2.1支持本地嵌入模型。'),
      media_type: 'text/plain',
      version_label: '2.1',
      parser_build: 'p@1',
      normalizer_version: 'n@1',
      config_hash: sha256Hex('cfg'),
      quality: 0.95,
      blocks: [
        {
          ordinal: 0,
          block_type: 'paragraph',
          text: '版本2.1支持本地嵌入模型。',
          locator: { kind: 'text_block', block_ordinal: 0 },
        },
      ],
    });
    await addCorpusSourceVersion(db, ctx1, {
      corpus_id: c1.corpus_id,
      source_version_id: ing1.source_version_id,
    });

    // 缺 corpus read 授权 → ACCESS_REVOKED
    await rejectsCode(
      createResearchTask(
        db,
        objectsRoot,
        makeCtx(p1.project_id, {
          policy_epoch: 'epoch-1',
          grants: [{ scope_type: 'project', scope_id: p1.project_id, actions: ['write'] }],
        }),
        { idempotency_key: 'k_no_corpus_read' },
        {
          goal: '测试无资料读权',
          questions: [{ question_id: 'q1', text: '是否支持本地嵌入？', is_key: true }],
          corpus_ids: [c1.corpus_id],
          as_of: null,
          validation_policy_id: pol1.validation_policy_id,
          report_template_id: 'tpl_cmp_v1',
          budget: DEFAULT_BUDGET,
        },
      ),
      ACCESS_REVOKED,
      'missing_grant',
    );

    // 创建 P1 与 P2 任务
    const t1 = await createResearchTask(
      db,
      objectsRoot,
      ctx1,
      { idempotency_key: 'k_t1' },
      {
        goal: 'P1 比较任务',
        questions: [{ question_id: 'q1', text: '是否支持本地嵌入？', is_key: true }],
        corpus_ids: [c1.corpus_id],
        as_of: null,
        validation_policy_id: pol1.validation_policy_id,
        report_template_id: 'tpl_cmp_v1',
        budget: DEFAULT_BUDGET,
      },
    );
    const t2 = await createResearchTask(
      db,
      objectsRoot,
      ctx2,
      { idempotency_key: 'k_t2' },
      {
        goal: 'P2 比较任务',
        questions: [{ question_id: 'q1', text: 'P2 问题', is_key: true }],
        corpus_ids: [c2.corpus_id],
        as_of: null,
        validation_policy_id: pol2.validation_policy_id,
        report_template_id: 'tpl_cmp_v1',
        budget: DEFAULT_BUDGET,
      },
    );

    // 1e. 跨项目注入：P2 试图锚定 P1 的 block → SCOPE_MISMATCH 且不泄漏原文
    const crossErr = await rejectsCode(
      createEvidenceAnchorService(
        db,
        objectsRoot,
        ctx2,
        { idempotency_key: 'k_cross_blk' },
        {
          task_id: t2.data.task_id,
          block_id: ing1.block_ids[0],
          span: { start: 0, end: 14 },
          quote: '版本2.1支持本地嵌入模型。',
        },
      ),
      SCOPE_MISMATCH,
      'block_not_in_project',
    );
    assert.equal(crossErr.message.includes('本地嵌入'), false);

    // 1f. 错一个字符的伪引文 → ANCHOR_MISMATCH，且不泄漏原文
    const mismatchErr = await rejectsCode(
      createEvidenceAnchorService(
        db,
        objectsRoot,
        ctx1,
        { idempotency_key: 'k_bad_quote' },
        {
          task_id: t1.data.task_id,
          block_id: ing1.block_ids[0],
          span: { start: 0, end: 14 },
          quote: '版本2.1支持远端嵌入模型。',
        },
      ),
      ANCHOR_MISMATCH,
    );
    assert.equal(mismatchErr.message.includes('本地嵌入'), false);

    // 1g. 模型在 evidence.link.propose 与 registerReviewRecordService 自报 human → 拒绝
    const anc1 = await createEvidenceAnchorService(
      db,
      objectsRoot,
      ctx1,
      { idempotency_key: 'k_anc1' },
      {
        task_id: t1.data.task_id,
        block_id: ing1.block_ids[0],
        span: { start: 0, end: 14 },
        quote: '版本2.1支持本地嵌入模型。',
      },
    );
    const clm1 = await proposeClaimService(
      db,
      objectsRoot,
      ctx1,
      { idempotency_key: 'k_clm1' },
      {
        task_id: t1.data.task_id,
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '组件甲 2.1 支持本地嵌入模型。',
        scope: { object: '组件甲', version: '2.1' },
      },
    );

    const modelCtx1 = makeCtx(p1.project_id, {
      principal_id: 'model_agent',
      principal_kind: 'model',
      policy_epoch: 'epoch-1',
    });
    await rejectsCode(
      proposeEvidenceLinkService(
        db,
        objectsRoot,
        modelCtx1,
        { idempotency_key: 'k_fake_human_link' },
        {
          claim_revision_id: clm1.data.claim_revision_id,
          anchor_ids: [anc1.data.anchor_id],
          relation: 'supports',
          review_method: 'human',
        },
      ),
      VALIDATION_BLOCKED,
      'model_cannot_claim_human_review',
    );

    // P2 试图用 P1 的 anchor 绑定 P2 的 claim → SCOPE_MISMATCH
    const clm2 = await proposeClaimService(
      db,
      objectsRoot,
      ctx2,
      { idempotency_key: 'k_clm2' },
      {
        task_id: t2.data.task_id,
        question_id: 'q1',
        kind: 'reported_fact',
        statement: 'P2 结论',
        scope: { object: '组件甲' },
      },
    );
    await rejectsCode(
      proposeEvidenceLinkService(
        db,
        objectsRoot,
        ctx2,
        { idempotency_key: 'k_cross_anc' },
        {
          claim_revision_id: clm2.data.claim_revision_id,
          anchor_ids: [anc1.data.anchor_id],
          relation: 'supports',
        },
      ),
      SCOPE_MISMATCH,
      'anchor_not_in_project',
    );
  });
});

// ---------------------------------------------------------------------------
// 2. 完整持久化闭环 + 关闭重启读回同一修订 + E09 撤权/删除阻断
// ---------------------------------------------------------------------------

test('N03 + E01 + E09：任务修订、结论/依赖/复核/快照持久化，重启后读回一致；撤权与删除立即阻断', async () => {
  await withTempEnv(async ({ db, dbPath, objectsRoot }) => {
    const p1 = createProject(db, { policy_epoch: 'epoch-1' });
    const ctx = makeCtx(p1.project_id, { policy_epoch: 'epoch-1' });
    const corpus = await createCorpus(db, { project_id: p1.project_id, name: '比较样例资料集' });

    const pol = await registerValidationPolicy(db, objectsRoot, ctx, {
      policy: 'standard',
      key_question_ids: ['q_embed'],
      key_claim_revision_ids: [],
      allow_partial_delivery: true,
      validator_build: 'val@1',
    });

    // E01：导入两份不同版本资料（2.1 与 3.0）
    const ingV21 = await ingestSource(db, objectsRoot, {
      project_id: p1.project_id,
      canonical_uri: 'https://example.invalid/comp-a',
      bytes: new TextEncoder().encode('版本2.1支持本地嵌入模型。'),
      media_type: 'text/plain',
      version_label: '2.1',
      parser_build: 'p@1',
      normalizer_version: 'n@1',
      config_hash: sha256Hex('cfg'),
      quality: 0.95,
      blocks: [
        {
          ordinal: 0,
          block_type: 'paragraph',
          text: '版本2.1支持本地嵌入模型。',
          locator: { kind: 'text_block', block_ordinal: 0 },
        },
      ],
    });
    const ingV30 = await ingestSource(db, objectsRoot, {
      project_id: p1.project_id,
      canonical_uri: 'https://example.invalid/comp-a',
      bytes: new TextEncoder().encode('版本3.0默认改为远端嵌入。'),
      media_type: 'text/plain',
      version_label: '3.0',
      parser_build: 'p@1',
      normalizer_version: 'n@1',
      config_hash: sha256Hex('cfg'),
      quality: 0.95,
      blocks: [
        {
          ordinal: 0,
          block_type: 'paragraph',
          text: '版本3.0默认改为远端嵌入。',
          locator: { kind: 'text_block', block_ordinal: 0 },
        },
      ],
    });
    assert.equal(ingV21.source_id, ingV30.source_id);
    assert.notEqual(ingV21.source_version_id, ingV30.source_version_id);

    await addCorpusSourceVersion(db, ctx, {
      corpus_id: corpus.corpus_id,
      source_version_id: ingV21.source_version_id,
    });
    await addCorpusSourceVersion(db, ctx, {
      corpus_id: corpus.corpus_id,
      source_version_id: ingV30.source_version_id,
    });

    // research.create + 幂等重放 + 同键冲突
    const created = await createResearchTask(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem_create_1' },
      {
        goal: '评估组件甲 2.1 本地嵌入能力',
        questions: [{ question_id: 'q_embed', text: '2.1 是否支持本地嵌入？', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: '2026-12-08T00:00:00.000Z',
        validation_policy_id: pol.validation_policy_id,
        report_template_id: 'tpl_cmp_v1',
        budget: DEFAULT_BUDGET,
      },
    );
    assert.equal(created.replayed, false);
    assert.equal(created.data.spec_revision, 1);
    assert.equal(created.data.control_revision, 0);

    const createdReplay = await createResearchTask(
      db,
      objectsRoot,
      makeCtx(p1.project_id, { policy_epoch: 'epoch-1', request_id: 'req_retry' }),
      { idempotency_key: 'idem_create_1' },
      {
        goal: '评估组件甲 2.1 本地嵌入能力',
        questions: [{ question_id: 'q_embed', text: '2.1 是否支持本地嵌入？', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: '2026-12-08T00:00:00.000Z',
        validation_policy_id: pol.validation_policy_id,
        report_template_id: 'tpl_cmp_v1',
        budget: DEFAULT_BUDGET,
      },
    );
    assert.equal(createdReplay.replayed, true);
    assert.equal(createdReplay.data.task_id, created.data.task_id);
    assert.equal(createdReplay.operation_id, created.operation_id);

    await rejectsCode(
      createResearchTask(
        db,
        objectsRoot,
        ctx,
        { idempotency_key: 'idem_create_1' },
        {
          goal: '改了目标但复用幂等键',
          questions: [{ question_id: 'q_embed', text: '2.1 是否支持本地嵌入？', is_key: true }],
          corpus_ids: [corpus.corpus_id],
          as_of: '2026-12-08T00:00:00.000Z',
          validation_policy_id: pol.validation_policy_id,
          report_template_id: 'tpl_cmp_v1',
          budget: DEFAULT_BUDGET,
        },
      ),
      IDEMPOTENCY_CONFLICT,
    );

    // 登记一条在途操作关联该任务，验证 research.revise 会提升其 lease_generation
    const pendingOp = await beginOperation(db, {
      project_id: p1.project_id,
      operation_kind: 'source.ingest',
      idempotency_key: 'idem_inflight_1',
      intent: { task_id: created.data.task_id },
    });
    db.prepare(
      `INSERT INTO task_operation
         (project_id, operation_id, task_id, step_id, stage, input_spec_revision, input_refs,
          intent_schema_version, intent_object_id, intent_hash, created_at)
       VALUES (?, ?, ?, 'ingest:1', 'ingest', 1, '{}', '1.0', ?, ?, '2026-12-08T12:00:00.000Z')`,
    ).run(
      p1.project_id,
      pendingOp.operation.operation_id,
      created.data.task_id,
      created.data.spec_object_id,
      pendingOp.operation.intent_hash,
    );

    // 禁止取消关键问题地位
    await rejectsCode(
      reviseResearchTask(
        db,
        objectsRoot,
        ctx,
        { idempotency_key: 'idem_demote_key', expected_revision: 0, expected_spec_revision: 1 },
        {
          task_id: created.data.task_id,
          spec_patch: {
            questions: [{ question_id: 'q_embed', text: '降级关键问题', is_key: false }],
          },
        },
      ),
      VALIDATION_BLOCKED,
      'cannot_demote_key_question',
    );

    // 合法 research.revise（追加第二个子问题）
    const revised = await reviseResearchTask(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem_revise_1', expected_revision: 0, expected_spec_revision: 1 },
      {
        task_id: created.data.task_id,
        spec_patch: {
          questions: [
            { question_id: 'q_embed', text: '2.1 是否支持本地嵌入？', is_key: true },
            { question_id: 'q_rec', text: '是否建议用于本地原型？', is_key: false },
          ],
        },
      },
    );
    assert.equal(revised.data.spec_revision, 2);
    assert.equal(revised.data.control_revision, 1);
    assert.deepEqual(revised.data.invalidated_operation_ids, [pendingOp.operation.operation_id]);
    const bumpedOp = db
      .prepare(`SELECT lease_generation FROM operation WHERE project_id = ? AND operation_id = ?`)
      .get(p1.project_id, pendingOp.operation.operation_id) as { lease_generation: number | bigint };
    assert.equal(Number(bumpedOp.lease_generation), 1);

    // 创建锚点、结论、修订（A14）、A10 范围检查、证据链接、复核、推断依赖、封存快照
    const anc21 = await createEvidenceAnchorService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem_anc_21' },
      {
        task_id: created.data.task_id,
        block_id: ingV21.block_ids[0],
        span: { start: 0, end: 14 },
        quote: '版本2.1支持本地嵌入模型。',
      },
    );
    const anc30 = await createEvidenceAnchorService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem_anc_30' },
      {
        task_id: created.data.task_id,
        block_id: ingV30.block_ids[0],
        span: { start: 0, end: 14 },
        quote: '版本3.0默认改为远端嵌入。',
      },
    );

    const factV1 = await proposeClaimService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem_clm_v1' },
      {
        task_id: created.data.task_id,
        question_id: 'q_embed',
        kind: 'reported_fact',
        statement: '组件甲支持本地嵌入。',
        scope: { object: '组件甲', version: '2.1' },
      },
    );
    // A14 修订措辞：新修订 epistemic_status 重置为 insufficient，旧修订 superseded_by 指向新修订
    const factV2 = await proposeClaimService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem_clm_v2' },
      {
        task_id: created.data.task_id,
        question_id: 'q_embed',
        kind: 'reported_fact',
        statement: '组件甲 2.1 文档说明其支持本地嵌入模型。',
        scope: { object: '组件甲', version: '2.1' },
        supersedes_claim_revision_id: factV1.data.claim_revision_id,
      },
    );
    assert.equal(factV2.data.claim_id, factV1.data.claim_id);
    assert.equal(factV2.data.superseded_claim_revision_id, factV1.data.claim_revision_id);
    assert.equal(factV2.data.epistemic_status, 'insufficient');

    // A10：用 3.0 锚点 supports 2.1 结论 → SCOPE_MISMATCH
    await rejectsCode(
      proposeEvidenceLinkService(
        db,
        objectsRoot,
        ctx,
        { idempotency_key: 'idem_link_a10' },
        {
          claim_revision_id: factV2.data.claim_revision_id,
          anchor_ids: [anc30.data.anchor_id],
          relation: 'supports',
        },
      ),
      SCOPE_MISMATCH,
      'anchor_version_out_of_scope',
    );

    const link21 = await proposeEvidenceLinkService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem_link_21' },
      {
        claim_revision_id: factV2.data.claim_revision_id,
        anchor_ids: [anc21.data.anchor_id],
        relation: 'supports',
      },
    );
    assert.equal(link21.data.recomputed_epistemic_status, 'insufficient'); // 尚未复核

    const rev21 = await registerReviewRecordService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem_rev_21' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: link21.data.evidence_link_revision_id,
        judgement: 'passed_model',
        method: 'model',
        reviewer_build: 'reviewer@1',
        rationale: '原文明确说明 2.1 支持本地嵌入。',
      },
    );
    assert.equal(rev21.data.recomputed_claim_status?.epistemic_status, 'supported');

    // 推断结论（依赖 factV2）→ derived
    const inf = await proposeClaimService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem_inf_1' },
      {
        task_id: created.data.task_id,
        question_id: 'q_rec',
        kind: 'inference',
        statement: '在仅需本地嵌入的场景下，组件甲 2.1 可纳入本地原型评估。',
        scope: { object: '组件甲', version: '2.1' },
        dependencies: [
          {
            parent_claim_revision_id: factV2.data.claim_revision_id,
            dependency_type: 'premise',
            rationale: '已证实 2.1 支持本地嵌入模型。',
          },
        ],
      },
    );
    assert.equal(inf.data.epistemic_status, 'derived');

    // snapshot.seal（错误 expected_revision → REVISION_CONFLICT）
    await rejectsCode(
      sealSnapshotService(
        db,
        objectsRoot,
        ctx,
        { idempotency_key: 'idem_seal_bad_rev', expected_revision: 0, expected_spec_revision: 2 },
        {
          task_id: created.data.task_id,
          source_version_ids: [ingV21.source_version_id],
          parse_revision_ids: [ingV21.parse_revision_id],
          claim_revision_ids: [factV2.data.claim_revision_id, inf.data.claim_revision_id],
          evidence_link_revision_ids: [link21.data.evidence_link_revision_id],
          review_record_ids: [rev21.data.review.review_id],
          claim_dependency_ids: inf.data.dependency_ids,
        },
      ),
      REVISION_CONFLICT,
      'control_revision_mismatch',
    );

    const sealed = await sealSnapshotService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'idem_seal_ok', expected_revision: 1, expected_spec_revision: 2 },
      {
        task_id: created.data.task_id,
        source_version_ids: [ingV21.source_version_id],
        parse_revision_ids: [ingV21.parse_revision_id],
        claim_revision_ids: [factV2.data.claim_revision_id, inf.data.claim_revision_id],
        evidence_link_revision_ids: [link21.data.evidence_link_revision_id],
        review_record_ids: [rev21.data.review.review_id],
        claim_dependency_ids: inf.data.dependency_ids,
      },
    );
    assert.equal(sealed.data.state, 'sealed');
    assert.equal(sealed.data.task_spec_revision, '2');

    // --- 模拟进程重启：关闭 SQLite 连接并重新打开同一磁盘库 ---
    db.close();
    const reopened = openDatabase(dbPath);
    try {
      const inspectedTask = inspectResearchTask(reopened, objectsRoot, ctx, {
        task_id: created.data.task_id,
      });
      assert.equal(inspectedTask.spec_revision, 2);
      assert.equal(inspectedTask.control_revision, 1);
      assert.equal(inspectedTask.current_spec_hash, revised.data.spec_hash);
      assert.equal(inspectedTask.current_spec?.questions.length, 2);
      assert.equal(inspectedTask.missing_recovery_material.has_missing, false);
      assert.equal(inspectedTask.latest_checkpoints.length, 3); // create + revise + seal

      const summary = inspectClaimEvidenceSummary(reopened, ctx, factV2.data.claim_revision_id);
      assert.equal(summary.claim.epistemic_status, 'supported');
      assert.equal(summary.independent_support_chains, 1);

      const snapReloaded = inspectSnapshotService(reopened, ctx, sealed.data.snapshot_id);
      assert.equal(snapReloaded.sealed_manifest_hash, sealed.data.sealed_manifest_hash);
      assert.equal(snapReloaded.task_spec_revision, '2');

      // --- E09：撤销快照并推进 policy_epoch → 旧上下文与历史幂等重放全部被拒 ---
      await revokeSnapshotService(reopened, ctx, {
        snapshot_id: sealed.data.snapshot_id,
        reason: '用户撤回资料授权',
        new_policy_epoch: 'epoch-2',
      });

      // 旧 epoch-1 立即失效
      assert.throws(
        () => inspectSnapshotService(reopened, ctx, sealed.data.snapshot_id),
        (err: unknown) => err instanceof ResearchCoreError && err.code === ACCESS_REVOKED,
      );

      // 即使换新 epoch-2，已撤销快照依然禁止读取与幂等重放（D09 / E09）
      const ctxEpoch2 = makeCtx(p1.project_id, { policy_epoch: 'epoch-2' });
      assert.throws(
        () => inspectSnapshotService(reopened, ctxEpoch2, sealed.data.snapshot_id),
        (err: unknown) =>
          err instanceof ResearchCoreError &&
          err.code === ACCESS_REVOKED &&
          err.details.reason === 'snapshot_revoked',
      );
      await rejectsCode(
        sealSnapshotService(
          reopened,
          objectsRoot,
          ctxEpoch2,
          { idempotency_key: 'idem_seal_ok', expected_revision: 1, expected_spec_revision: 2 },
          {
            task_id: created.data.task_id,
            source_version_ids: [ingV21.source_version_id],
            parse_revision_ids: [ingV21.parse_revision_id],
            claim_revision_ids: [factV2.data.claim_revision_id, inf.data.claim_revision_id],
            evidence_link_revision_ids: [link21.data.evidence_link_revision_id],
            review_record_ids: [rev21.data.review.review_id],
            claim_dependency_ids: inf.data.dependency_ids,
          },
        ),
        ACCESS_REVOKED,
        'snapshot_revoked',
      );

      // 删除底层 content_object → 重放锚点创建也必须返回 ACCESS_REVOKED（E09）
      reopened
        .prepare(`UPDATE content_object SET object_state = 'deleted' WHERE project_id = ? AND object_id = ?`)
        .run(p1.project_id, ingV21.object_id);
      await rejectsCode(
        createEvidenceAnchorService(
          reopened,
          objectsRoot,
          ctxEpoch2,
          { idempotency_key: 'idem_anc_21' },
          {
            task_id: created.data.task_id,
            block_id: ingV21.block_ids[0],
            span: { start: 0, end: 14 },
            quote: '版本2.1支持本地嵌入模型。',
          },
        ),
        ACCESS_REVOKED,
        'source_content_deleted',
      );
    } finally {
      reopened.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. E13 / A12 独立来源链 + §9 冲突与多跳拓扑传播 + A13 环拒绝与事务原子性
// ---------------------------------------------------------------------------

test('N03 + E13 + A12 + A13：同源转载只计 1 条链、reviewed 冲突权限阶梯、多跳推断传播与环拒绝原子回滚', async () => {
  await withTempEnv(async ({ db, objectsRoot }) => {
    const p1 = createProject(db, { policy_epoch: 'epoch-1' });
    const ctx = makeCtx(p1.project_id, { policy_epoch: 'epoch-1' });
    const corpus = await createCorpus(db, { project_id: p1.project_id, name: 'E13 资料集' });

    const pol = await registerValidationPolicy(db, objectsRoot, ctx, {
      policy: 'reviewed',
      key_question_ids: ['q1'],
      key_claim_revision_ids: [],
      allow_partial_delivery: false,
      validator_build: 'val@1',
    });

    // 原始来源 + 两条指向同一原始来源的转载 + 一条独立反方来源
    const orig = await ingestSource(db, objectsRoot, {
      project_id: p1.project_id,
      canonical_uri: 'https://orig.invalid/doc',
      bytes: new TextEncoder().encode('官方说明：支持离线模式。'),
      media_type: 'text/plain',
      version_label: '2.1',
      parser_build: 'p@1',
      normalizer_version: 'n@1',
      config_hash: sha256Hex('cfg'),
      quality: 0.95,
      blocks: [
        { ordinal: 0, block_type: 'paragraph', text: '官方说明：支持离线模式。', locator: { kind: 'text_block', block_ordinal: 0 } },
      ],
    });
    const repost1 = await ingestSource(db, objectsRoot, {
      project_id: p1.project_id,
      canonical_uri: 'https://mirror1.invalid/doc',
      upstream_source_id: orig.source_id,
      bytes: new TextEncoder().encode('转载一：支持离线模式。'),
      media_type: 'text/plain',
      version_label: '2.1',
      parser_build: 'p@1',
      normalizer_version: 'n@1',
      config_hash: sha256Hex('cfg'),
      quality: 0.95,
      blocks: [
        { ordinal: 0, block_type: 'paragraph', text: '转载一：支持离线模式。', locator: { kind: 'text_block', block_ordinal: 0 } },
      ],
    });
    const repost2 = await ingestSource(db, objectsRoot, {
      project_id: p1.project_id,
      canonical_uri: 'https://mirror2.invalid/doc',
      upstream_source_id: orig.source_id,
      bytes: new TextEncoder().encode('转载二：支持离线模式。'),
      media_type: 'text/plain',
      version_label: '2.1',
      parser_build: 'p@1',
      normalizer_version: 'n@1',
      config_hash: sha256Hex('cfg'),
      quality: 0.95,
      blocks: [
        { ordinal: 0, block_type: 'paragraph', text: '转载二：支持离线模式。', locator: { kind: 'text_block', block_ordinal: 0 } },
      ],
    });
    const indepContra = await ingestSource(db, objectsRoot, {
      project_id: p1.project_id,
      canonical_uri: 'https://audit.invalid/report',
      bytes: new TextEncoder().encode('独立评测：离线模式仍会调用远端重排。'),
      media_type: 'text/plain',
      version_label: '2.1',
      parser_build: 'p@1',
      normalizer_version: 'n@1',
      config_hash: sha256Hex('cfg'),
      quality: 0.95,
      blocks: [
        { ordinal: 0, block_type: 'paragraph', text: '独立评测：离线模式仍会调用远端重排。', locator: { kind: 'text_block', block_ordinal: 0 } },
      ],
    });

    for (const sv of [
      orig.source_version_id,
      repost1.source_version_id,
      repost2.source_version_id,
      indepContra.source_version_id,
    ]) {
      await addCorpusSourceVersion(db, ctx, { corpus_id: corpus.corpus_id, source_version_id: sv });
    }

    const task = await createResearchTask(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'e13_task' },
      {
        goal: 'E13 来源独立性与冲突测试',
        questions: [{ question_id: 'q1', text: '是否支持完全离线？', is_key: true }],
        corpus_ids: [corpus.corpus_id],
        as_of: null,
        validation_policy_id: pol.validation_policy_id,
        report_template_id: 'tpl_cmp_v1',
        budget: DEFAULT_BUDGET,
      },
    );

    const aRep1 = await createEvidenceAnchorService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'e13_a1' },
      { task_id: task.data.task_id, block_id: repost1.block_ids[0], span: { start: 0, end: 11 }, quote: '转载一：支持离线模式。' },
    );
    const aRep2 = await createEvidenceAnchorService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'e13_a2' },
      { task_id: task.data.task_id, block_id: repost2.block_ids[0], span: { start: 0, end: 11 }, quote: '转载二：支持离线模式。' },
    );
    const aContra = await createEvidenceAnchorService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'e13_a3' },
      {
        task_id: task.data.task_id,
        block_id: indepContra.block_ids[0],
        span: { start: 0, end: 18 },
        quote: '独立评测：离线模式仍会调用远端重排。',
      },
    );

    const cBase = await proposeClaimService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'e13_cbase' },
      {
        task_id: task.data.task_id,
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '组件甲 2.1 支持离线模式。',
        scope: { object: '组件甲', version: '2.1' },
      },
    );

    const linkRep1 = await proposeEvidenceLinkService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'e13_l1' },
      { claim_revision_id: cBase.data.claim_revision_id, anchor_ids: [aRep1.data.anchor_id], relation: 'supports' },
    );
    await proposeEvidenceLinkService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'e13_l2' },
      { claim_revision_id: cBase.data.claim_revision_id, anchor_ids: [aRep2.data.anchor_id], relation: 'supports' },
    );

    // 两条同源转载只计 1 条独立来源链（A12 / E13）
    const sumBefore = inspectClaimEvidenceSummary(db, ctx, cBase.data.claim_revision_id);
    assert.equal(sumBefore.independent_support_chains, 1);

    // reviewed 政策下人工通过支持链接 → supported
    await registerReviewRecordService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'e13_rev_sup' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: linkRep1.data.evidence_link_revision_id,
        judgement: 'passed_human',
        method: 'human',
        reviewer_build: 'human@1',
        rationale: '确认原文表述支持。',
      },
    );

    // 建立两跳推断链 cBase -> inf1 -> inf2
    const inf1 = await proposeClaimService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'e13_inf1' },
      {
        task_id: task.data.task_id,
        question_id: 'q1',
        kind: 'inference',
        statement: '一层推断：可用于内网部署。',
        scope: { object: '组件甲', version: '2.1' },
        dependencies: [
          { parent_claim_revision_id: cBase.data.claim_revision_id, dependency_type: 'premise', rationale: '基于离线支持' },
        ],
      },
    );
    const inf2 = await proposeClaimService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'e13_inf2' },
      {
        task_id: task.data.task_id,
        question_id: 'q1',
        kind: 'inference',
        statement: '二层推断：满足高密离线场景。',
        scope: { object: '组件甲', version: '2.1' },
        dependencies: [
          { parent_claim_revision_id: inf1.data.claim_revision_id, dependency_type: 'derivation', rationale: '由内网部署推导' },
        ],
      },
    );
    assert.equal(inf1.data.epistemic_status, 'derived');
    assert.equal(inf2.data.epistemic_status, 'derived');

    // 加入独立反驳链接 → cBase 立即转 disputed，且两跳后代 inf1、inf2 均自动降为 insufficient！
    const linkContra = await proposeEvidenceLinkService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'e13_l_contra' },
      { claim_revision_id: cBase.data.claim_revision_id, anchor_ids: [aContra.data.anchor_id], relation: 'contradicts' },
    );
    assert.equal(linkContra.data.recomputed_epistemic_status, 'disputed');
    assert.equal(inspectClaimEvidenceSummary(db, ctx, inf1.data.claim_revision_id).claim.epistemic_status, 'insufficient');
    assert.equal(inspectClaimEvidenceSummary(db, ctx, inf2.data.claim_revision_id).claim.epistemic_status, 'insufficient');
    assert.equal(inspectClaimEvidenceSummary(db, ctx, cBase.data.claim_revision_id).independent_contradict_chains, 1);

    // reviewed 政策下模型 rejected 不可驳回反驳（§9.1）
    const modelRev = await registerReviewRecordService(
      db,
      objectsRoot,
      makeCtx(p1.project_id, { principal_kind: 'model', policy_epoch: 'epoch-1' }),
      { idempotency_key: 'e13_model_rej' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: linkContra.data.evidence_link_revision_id,
        judgement: 'rejected',
        method: 'model',
        reviewer_build: 'm@1',
        rationale: '模型尝试驳回',
      },
    );
    assert.equal(modelRev.data.recomputed_claim_status?.epistemic_status, 'disputed');

    // 人工 rejected 驳回反驳 → cBase 恢复 supported，且 inf1、inf2 拓扑顺序全部恢复 derived！
    const humanRev = await registerReviewRecordService(
      db,
      objectsRoot,
      ctx,
      { idempotency_key: 'e13_human_rej' },
      {
        subject_type: 'evidence_link_revision',
        subject_revision_id: linkContra.data.evidence_link_revision_id,
        judgement: 'rejected',
        method: 'human',
        reviewer_build: 'human@1',
        rationale: '人工核查该评测针对非默认配置，驳回反驳。',
      },
    );
    assert.equal(humanRev.data.recomputed_claim_status?.epistemic_status, 'supported');
    assert.equal(inspectClaimEvidenceSummary(db, ctx, inf1.data.claim_revision_id).claim.epistemic_status, 'derived');
    assert.equal(inspectClaimEvidenceSummary(db, ctx, inf2.data.claim_revision_id).claim.epistemic_status, 'derived');

    // A13 环检查 + 事务原子性：尝试添加 inf2 -> cBase 闭合环，必须拒绝且 operation/dependency 表无残留
    const opCountBefore = Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM operation WHERE project_id = ?`).get(p1.project_id) as { n: number | bigint }).n,
    );
    const depCountBefore = Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM claim_dependency WHERE project_id = ?`).get(p1.project_id) as { n: number | bigint }).n,
    );
    await rejectsCode(
      addClaimDependencyService(
        db,
        objectsRoot,
        ctx,
        { idempotency_key: 'e13_cycle_attempt' },
        {
          parent_claim_revision_id: inf2.data.claim_revision_id,
          child_claim_revision_id: cBase.data.claim_revision_id,
          dependency_type: 'premise',
          rationale: '制造环依赖',
        },
      ),
      VALIDATION_BLOCKED,
      'dependency_cycle',
    );
    const opCountAfter = Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM operation WHERE project_id = ?`).get(p1.project_id) as { n: number | bigint }).n,
    );
    const depCountAfter = Number(
      (db.prepare(`SELECT COUNT(*) AS n FROM claim_dependency WHERE project_id = ?`).get(p1.project_id) as { n: number | bigint }).n,
    );
    assert.equal(opCountAfter, opCountBefore, '失败事务不得留下孤立 operation 行');
    assert.equal(depCountAfter, depCountBefore, '失败事务不得留下部分 claim_dependency 行');
  });
});
