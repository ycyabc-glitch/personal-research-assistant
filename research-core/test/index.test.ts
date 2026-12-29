// N01 公共入口导出校验（research-core/src/index.ts）。
// 确认 operations（P5）与 migrations（N02）均经公共 barrel 导出且可直接调用（含 E04 幂等烟雾测试）。

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import * as core from '../src/index.ts';

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'pra-index-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

test('N01：src/index.ts 公开导出 operations 与 migrations 全部符号', () => {
  const expectedFunctions: readonly (keyof typeof core)[] = [
    // P5 operations
    'computeIntentHash',
    'beginOperation',
    'claimLease',
    'submitResult',
    'markRunning',
    'markReconciling',
    'resolveReconciliation',
    'cancelOperation',
    'bumpGeneration',
    'inspectOperation',
    'purgeExpiredIdempotencyKeys',
    // N02 migrations & revision mapping
    'isCanonicalSpecRevisionText',
    'formatSpecRevision',
    'parseSpecRevision',
    'specRevisionEquals',
    'readSchemaVersion',
    'assertV2SchemaReady',
    'backupAndVerifyDatabase',
    'scanLegacyV1Database',
    'hasV2Data',
    'assertSafeToRollbackToV1',
    'migrateV1ToV2',
    'migrateToLatest',
    // N03 persistence & services
    'putCanonicalJsonObject',
    'readCanonicalJsonObject',
    'assertContentObjectVisible',
    'validateRequestContext',
    'validateWriteControl',
    'verifyContextAgainstProject',
    'hasGrant',
    'requireGrant',
    'requireNonModelPrincipal',
    'registerValidationPolicy',
    'addCorpusSourceVersion',
    'removeCorpusSourceVersion',
    'createResearchTask',
    'reviseResearchTask',
    'inspectResearchTask',
    'createEvidenceAnchorService',
    'proposeClaimService',
    'proposeEvidenceLinkService',
    'registerReviewRecordService',
    'addClaimDependencyService',
    'inspectClaimEvidenceSummary',
    'sealSnapshotService',
    'revokeSnapshotService',
    'inspectSnapshotService',
    // N04 transactional primitives, operations services & single-process runner
    'beginOperationInTx',
    'claimLeaseInTx',
    'submitResultInTx',
    'markRunningInTx',
    'markReconcilingInTx',
    'requeueInterruptedOperationInTx',
    'resolveReconciliationInTx',
    'cancelOperationInTx',
    'bumpGenerationInTx',
    'purgeExpiredIdempotencyKeysInTx',
    'registerIngestedSourceInTx',
    'validateIngestSourceInput',
    'inspectOperationService',
    'acceptAsyncTaskOperation',
    'acceptSourceIngestService',
    'pauseResearchTaskService',
    'cancelResearchTaskService',
    'resumeResearchTaskService',
    'inspectTaskRecoveryMaterials',
    'SingleProcessRunner',
    // N05 report schema, constrained markdown renderer & report storage/recovery services
    'validateReportTreeSchema',
    'escapeMarkdownText',
    'escapeMarkdownInline',
    'renderReportTreeToMarkdown',
    'splitMarkdownBodyAndFootnotes',
    'extractUnescapedCitationNumbers',
    'detectRawHtmlInMarkdown',
    'verifyRenderedMarkdownArtifact',
    'composeReportService',
    'renderReportArtifactService',
    'inspectReportRevisionService',
    // N06 validation (V0-V4), review input_hash helpers & controlled delivery services
    'computeEvidenceLinkReviewInputHash',
    'computeClaimReviewInputHash',
    'computeReportReviewInputHash',
    'deriveValidationReviewLevel',
    'collectValidationReviewRecords',
    'computeValidationInputHashes',
    'verifyHumanReviewForKeyClaims',
    'determineDeliveryEligibility',
    'evaluateReportValidation',
    'acceptReportValidateService',
    'executeReportValidationOperation',
    'inspectValidationRunService',
    'deliverReportService',
    'inspectDeliveryReceiptService',
    'listDeliveryReceiptsService',
    'readDeliveredArtifactService',
    // N07 finite lexical retrieval & audit services
    'deriveQualityFlagsFromBlock',
    'tokenizeForRetrieval',
    'scoreDocumentBlocksLexically',
    'searchEvidenceService',
    'inspectRetrievalRecordService',
    'listRetrievalRecordsService',
    // N09 host & model adapter ports
    'normalizeModelTokenUsage',
    'modelUsageToBudgetTotals',
    'OpenAiCompatibleModelAdapter',
    'createModelPortSemanticReviewer',
    'validateAssistantProfileStructure',
    'loadAssistantProfileInFreshSession',
    'PasteOnlyChatHostAdapter',
    'ResearchCoreHostBridge',
    'HttpHostBridgeClient',
  ];
  for (const name of expectedFunctions) {
    assert.equal(typeof core[name], 'function', `src/index.ts 应导出函数 ${String(name)}`);
  }

  assert.ok(Array.isArray(core.TRANSPORT_NOISE_KEYS));
  assert.ok(Array.isArray(core.OPERATION_TERMINAL_STATUSES));
  assert.equal(core.SCHEMA_VERSION, '1');
  assert.equal(core.SCHEMA_VERSION_V2, '2');
  assert.equal(core.V2_REQUIRED_TABLES.length, 9);
  assert.equal(core.V2_REQUIRED_INDEXES.length, 6);
  assert.equal(core.V2_REQUIRED_TRIGGERS.length, 10);
  assert.equal(typeof core.MARKDOWN_RENDERER_BUILD, 'string');
  assert.equal(core.CITATION_SECTION_HEADING, '## 引用清单');
  assert.equal(typeof core.DELIVERY_RECALL_BOUNDARY_NOTICE, 'string');
  assert.equal(typeof core.RETRIEVAL_CONFIG_VERSION, 'string');
  assert.equal(core.MAX_RETRIEVAL_LIMIT, 50);
});

test('N01 + E04 烟雾：经公共入口完成建库、迁移、幂等重放与同键冲突拒绝', async () => {
  await withTempDir(async (dir) => {
    const dbPath = join(dir, 'research.db');
    const backupPath = join(dir, 'research.v1.bak.db');
    const db = core.openDatabase(dbPath);
    try {
      await core.initializeSchema(db);
      const migration = await core.migrateToLatest(db, { backupPath });
      assert.equal(migration.status, 'migrated');
      assert.equal(migration.current_version, '2');

      const project = core.createProject(db);
      const first = await core.beginOperation(db, {
        project_id: project.project_id,
        operation_kind: 'source.ingest',
        idempotency_key: 'idem-index-smoke-1',
        intent: { command: 'source.ingest', task_id: 'task_1', request_id: 'req-1' },
      });
      assert.equal(first.replay, false);

      // 同键同语义（不同 request_id 传输噪声）→ 幂等重放
      const replay = await core.beginOperation(db, {
        project_id: project.project_id,
        operation_kind: 'source.ingest',
        idempotency_key: 'idem-index-smoke-1',
        intent: { command: 'source.ingest', task_id: 'task_1', request_id: 'req-2' },
      });
      assert.equal(replay.replay, true);
      assert.equal(replay.operation.operation_id, first.operation.operation_id);

      // 同键不同语义 → IDEMPOTENCY_CONFLICT
      await assert.rejects(
        core.beginOperation(db, {
          project_id: project.project_id,
          operation_kind: 'source.ingest',
          idempotency_key: 'idem-index-smoke-1',
          intent: { command: 'source.ingest', task_id: 'task_2', request_id: 'req-3' },
        }),
        (error: unknown) =>
          error instanceof core.ResearchCoreError && error.code === core.IDEMPOTENCY_CONFLICT,
      );
    } finally {
      db.close();
    }
  });
});
