// N07 有限资料词项检索服务与检索审计记录（evidence.search，N02 §6.2.8、§7.2 #5、§7.3；
// v0.2 §5.2–§5.3；E02、E09、E13）。
//
// 核心不变量：
//   - 权限前过滤（Pre-filter）：仅查询与评分当前项目内、当前主体具读权、属任务授权资料范围且
//     content_object.object_state='visible' 的文档块；IDF 亦仅基于授权集合计算，杜绝通过计数、
//     摘要或评分侧信道暴露无权/跨项目/已删除资料；
//   - 展示前复查（Post-check）：在短事务落盘与返回前再次核对 project.policy_epoch、任务/资料集读权
//     与各候选源的实时可见状态；授权或策略纪元变化时立即丢弃无权候选或返回 ACCESS_REVOKED；
//   - 不可变检索审计：仅向 retrieval_record 写入已授权的 allowed_source_version_ids 与候选 ID/评分
//     （不存无权候选、不存正文），并受数据库触发器 trg_retrieval_record_immutable 保护；
//   - 幂等重放保护（E09）：重放历史成功检索前强制复查实时策略纪元、权限与非删除状态。

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { sortIds } from '../canonical.ts';
import {
  ACCESS_REVOKED,
  BUDGET_EXHAUSTED,
  ResearchCoreError,
  VALIDATION_BLOCKED,
} from '../errors.ts';
import { readCanonicalJsonObject } from '../persistence/canonical-objects.ts';
import {
  aggregateTaskBudgetUsage,
  appendTaskCheckpointRow,
  checkTaskBudgetAvailability,
  insertRetrievalRecordRow,
  isTerminalTaskStatus,
  listActiveCorpusSourceVersionIds,
  listRetrievalRecordsByTask,
  loadAuthorizedBlocksForRetrieval,
  loadParseRevisionOwnersMap,
  loadRetrievalRecordRow,
  loadSourceVersionMetadataMap,
  loadTaskRow,
  loadTaskSpecRevisionRow,
  zeroBudgetTotals,
  type DocumentBlockChainRow,
  type RetrievalCandidateAuditEntry,
  type RetrievalRecordRow,
} from '../persistence/repositories.ts';
import type { AnchorLocator, QualityFlag } from '../types.ts';
import {
  assertPlainObjectWithAllowedKeys,
  assertRequiredNonEmptyString,
  assertUniqueStringArray,
  hasGrant,
  requireGrant,
  runIdempotentSyncCommand,
  validateWriteControl,
  verifyContextAgainstProject,
  type RequestContext,
  type SyncCommandResult,
  type WriteControl,
} from './context.ts';
import { deriveQualityFlagsFromBlock } from './evidence.ts';
import type { TaskSpec } from './tasks.ts';

/** 当前确定性词项检索配置版本（写入 retrieval_record.retrieval_config_version）。 */
export const RETRIEVAL_CONFIG_VERSION = 'lexical-cjk-bm25-v1' as const;

/** 单次 evidence.search 允许返回的最大候选包数量上限（政策硬上限）。 */
export const MAX_RETRIEVAL_LIMIT = 50 as const;

// ---------------------------------------------------------------------------
// 纯函数：中英混写 / 版本号 / 数字单位分词与确定性 BM25 词项打分（v0.2 §5.3）
// ---------------------------------------------------------------------------

interface WeightedToken {
  term: string;
  weight: number;
}

const ASCII_COMPOUND_RE = /[a-z0-9]+(?:[._-][a-z0-9]+)*/g;
const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const DIGIT_LETTER_SPLIT_RE = /^([a-z]+)(\d+)$|^(\d+)([a-z]+)$/;

function pushUniqueWeighted(target: WeightedToken[], term: string, weight: number): void {
  if (term.length === 0) {
    return;
  }
  target.push({ term, weight });
}

/**
 * 面向中文单字/双字术语、中英混写、版本号（如 v1.0、2.1）、型号与数字单位（如 256MB、100ms）
 * 的确定性规范化分词（仅作检索特征，绝不改写原始 DocumentBlock.text，v0.2 §5.3）。
 */
export function tokenizeForRetrieval(text: string): string[] {
  return tokenizeWeightedForRetrieval(text).map((t) => t.term);
}

function tokenizeWeightedForRetrieval(text: string): WeightedToken[] {
  const normalized = text.normalize('NFKC').toLowerCase();
  const tokens: WeightedToken[] = [];

  // 1) ASCII 词项、版本号（v1.0 / 2.1）、型号（alpha-1）及数字单位（256mb / 100ms）
  let match: RegExpExecArray | null;
  ASCII_COMPOUND_RE.lastIndex = 0;
  while ((match = ASCII_COMPOUND_RE.exec(normalized)) !== null) {
    const compound = match[0];
    const hasSep = /[._-]/.test(compound);
    pushUniqueWeighted(tokens, compound, hasSep || compound.length >= 2 ? 2.0 : 1.0);
    if (hasSep) {
      const parts = compound.split(/[._-]+/).filter((p) => p.length > 0);
      for (const part of parts) {
        if (part !== compound) {
          pushUniqueWeighted(tokens, part, 0.8);
        }
        const dl = DIGIT_LETTER_SPLIT_RE.exec(part);
        if (dl) {
          const left = dl[1] ?? dl[3];
          const right = dl[2] ?? dl[4];
          if (left) pushUniqueWeighted(tokens, left, 0.6);
          if (right) pushUniqueWeighted(tokens, right, 0.6);
        }
      }
      // 保留去掉前缀字母后的纯版本段（如 v1.0 → 1.0），便于不带 v 的版本查询命中
      const verSuffix = /^[a-z]+(\d+(?:\.\d+)+)$/.exec(compound);
      if (verSuffix && verSuffix[1]) {
        pushUniqueWeighted(tokens, verSuffix[1], 1.5);
      }
    } else {
      const dl = DIGIT_LETTER_SPLIT_RE.exec(compound);
      if (dl) {
        const left = dl[1] ?? dl[3];
        const right = dl[2] ?? dl[4];
        if (left) pushUniqueWeighted(tokens, left, 0.8);
        if (right) pushUniqueWeighted(tokens, right, 0.8);
      }
    }
  }

  // 2) 中日韩统一表意文字：同时抽取双字 bigram（高权，精准匹配双字/多字术语）与单字 unigram（覆盖单字术语）
  CJK_RUN_RE.lastIndex = 0;
  while ((match = CJK_RUN_RE.exec(normalized)) !== null) {
    const run = match[0];
    const chars = [...run];
    for (let i = 0; i < chars.length; i += 1) {
      pushUniqueWeighted(tokens, chars[i], chars.length === 1 ? 1.5 : 0.6);
      if (i + 1 < chars.length) {
        pushUniqueWeighted(tokens, `${chars[i]}${chars[i + 1]}`, 2.0);
      }
    }
  }

  return tokens;
}

export interface ScoredDocumentBlock {
  block: DocumentBlockChainRow;
  score: number;
}

function compareCodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * 仅在已授权文档块集合内执行确定性 BM25 词项打分与排序（v0.2 §5.2/§5.3）：
 *   - IDF 严格只按入参 blocks（已授权集合）计算，零无权语料统计泄漏；
 *   - 仅返回 score > 0 的候选，按 score 降序与确定性稳定键排序，截断至 limit；
 *   - 分数保留 6 位小数确保跨进程重复检索输出逐字节一致（G1 确定性）。
 */
export function scoreDocumentBlocksLexically(
  query: string,
  blocks: readonly DocumentBlockChainRow[],
  limit: number,
): ScoredDocumentBlock[] {
  if (blocks.length === 0 || limit <= 0) {
    return [];
  }
  const queryTokens = tokenizeWeightedForRetrieval(query);
  if (queryTokens.length === 0) {
    return [];
  }

  // 查询词项去重并取最大权重，避免查询中重复词项扭曲评分。
  const queryWeightByTerm = new Map<string, number>();
  for (const qt of queryTokens) {
    const prev = queryWeightByTerm.get(qt.term);
    if (prev === undefined || qt.weight > prev) {
      queryWeightByTerm.set(qt.term, qt.weight);
    }
  }

  const normalizedQuery = query.normalize('NFKC').toLowerCase().trim();
  const docCount = blocks.length;
  const docTermFreqs: Map<string, number>[] = [];
  const docLengths: number[] = [];
  const docFreqByTerm = new Map<string, number>();
  let totalLength = 0;

  for (const block of blocks) {
    const terms = tokenizeForRetrieval(block.text);
    const tf = new Map<string, number>();
    for (const term of terms) {
      tf.set(term, (tf.get(term) ?? 0) + 1);
    }
    docTermFreqs.push(tf);
    docLengths.push(terms.length);
    totalLength += terms.length;
    for (const term of tf.keys()) {
      docFreqByTerm.set(term, (docFreqByTerm.get(term) ?? 0) + 1);
    }
  }

  const avgDocLength = totalLength > 0 ? totalLength / docCount : 1;
  const k1 = 1.2;
  const b = 0.75;

  const scored: ScoredDocumentBlock[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    const tfMap = docTermFreqs[i];
    const dl = docLengths[i];
    let rawScore = 0;

    for (const [term, qWeight] of queryWeightByTerm.entries()) {
      const tf = tfMap.get(term) ?? 0;
      if (tf === 0) {
        continue;
      }
      const df = docFreqByTerm.get(term) ?? 0;
      const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
      const tfNorm = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (dl / avgDocLength)));
      rawScore += qWeight * idf * tfNorm;
    }

    if (rawScore <= 0) {
      continue;
    }

    // 精确子串命中加权（保留版本号、专有名词短语顺序优先级）
    if (normalizedQuery.length >= 2) {
      const normBlockText = block.text.normalize('NFKC').toLowerCase();
      if (normBlockText.includes(normalizedQuery)) {
        rawScore += 1.0;
      }
    }

    const rounded = Math.round(rawScore * 1_000_000) / 1_000_000;
    if (rounded > 0) {
      scored.push({ block, score: rounded });
    }
  }

  scored.sort(
    (a, bEntry) =>
      bEntry.score - a.score ||
      compareCodeUnits(a.block.source_version_id, bEntry.block.source_version_id) ||
      compareCodeUnits(a.block.parse_revision_id, bEntry.block.parse_revision_id) ||
      a.block.ordinal - bEntry.block.ordinal ||
      compareCodeUnits(a.block.block_id, bEntry.block.block_id),
  );

  return scored.slice(0, limit);
}

// ---------------------------------------------------------------------------
// 内部辅助：权限前过滤范围解析（仅返回当前项目内已获读权且 visible 的版本）
// ---------------------------------------------------------------------------

function resolveAuthorizedSourceVersionScope(
  db: DatabaseSync,
  projectId: string,
  context: RequestContext,
  taskSpec: TaskSpec,
): {
  authorizedCorpusIds: string[];
  allowedSourceVersionIds: string[];
} {
  const authorizedCorpusIds = taskSpec.corpus_ids.filter((cid) =>
    hasGrant(context, 'corpus', cid, 'read'),
  );
  const activeFromCorpora = listActiveCorpusSourceVersionIds(db, projectId, authorizedCorpusIds);
  const allowedSet = new Set<string>(activeFromCorpora);

  // 固定版本（pinned_source_version_ids）：须在当前项目内处于 visible 且主体具备读权。
  const pinnedIds = taskSpec.pinned_source_version_ids ?? [];
  let hasAuthorizedPinned = false;
  if (pinnedIds.length > 0) {
    const pinnedMeta = loadSourceVersionMetadataMap(db, projectId, pinnedIds);
    for (const svId of pinnedIds) {
      const meta = pinnedMeta.get(svId);
      if (!meta || meta.object_state !== 'visible') {
        continue;
      }
      const readable =
        hasGrant(context, 'source_version', svId, 'read') ||
        authorizedCorpusIds.length > 0;
      if (readable) {
        allowedSet.add(svId);
        hasAuthorizedPinned = true;
      }
    }
  }

  // 若任务声明了资料集或固定版本，但当前主体对所有资料均无读权 → ACCESS_REVOKED。
  if (
    authorizedCorpusIds.length === 0 &&
    !hasAuthorizedPinned &&
    (taskSpec.corpus_ids.length > 0 || pinnedIds.length > 0)
  ) {
    throw new ResearchCoreError(ACCESS_REVOKED, '当前主体对任务关联资料集缺少读取授权（E09）', {
      details: { reason: 'missing_corpus_read_grant', task_id: taskSpec.task_id },
    });
  }

  return {
    authorizedCorpusIds,
    allowedSourceVersionIds: sortIds([...allowedSet]),
  };
}

// ---------------------------------------------------------------------------
// 1. evidence.search（N02 §7.2 接口 #5）
// ---------------------------------------------------------------------------

export interface SearchEvidencePayload {
  task_id: string;
  question_id: string;
  query: string;
  limit: number;
  source_version_ids?: string[];
  parse_revision_ids?: string[];
}

export interface SearchEvidencePacket {
  block_id: string;
  source_version_id: string;
  parse_revision_id: string;
  locator: AnchorLocator;
  text: string;
  score: number;
  quality_flags: QualityFlag[];
}

export interface SearchEvidenceData {
  retrieval_id: string;
  task_id: string;
  question_id: string;
  spec_revision: number;
  policy_epoch: string;
  retrieval_config_version: string;
  access_checked_at: string;
  allowed_source_version_ids: string[];
  packets: SearchEvidencePacket[];
}

export interface SearchEvidenceOptions {
  /** 测试/故障注入钩子：词项打分完成后、展示前复查与短事务落盘前触发（用于模拟并发撤权/删除，v0.2 §5.2）。 */
  onBeforeDisplayRecheck?: () => Promise<void> | void;
}

/**
 * 有限词项资料检索（evidence.search，N02 §7.2 #5）：
 *   1. 严格 Schema 校验与上限检查（limit ∈ [1, MAX_RETRIEVAL_LIMIT]）；
 *   2. 权限前过滤：仅从当前项目内已获读权、属任务资料范围且 visible 的资料版本加载并打分；
 *   3. 展示前复查（短事务内）：再次核对实时 policy_epoch、读权与非删除状态，丢弃失效候选或拒返 ACCESS_REVOKED；
 *   4. 落盘不可变 retrieval_record（不含无权候选与正文）与 search 检查点；幂等重放复查当前权限。
 */
export async function searchEvidenceService(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  rawControl: WriteControl,
  payload: SearchEvidencePayload,
  options: SearchEvidenceOptions = {},
): Promise<SyncCommandResult<SearchEvidenceData>> {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const control = validateWriteControl(rawControl);

  const rec = assertPlainObjectWithAllowedKeys(
    payload,
    ['task_id', 'question_id', 'query', 'limit', 'source_version_ids', 'parse_revision_ids'],
    'evidence.search',
  );
  const taskId = assertRequiredNonEmptyString(rec.task_id, 'task_id', 'evidence.search');
  const questionId = assertRequiredNonEmptyString(rec.question_id, 'question_id', 'evidence.search');
  const query = assertRequiredNonEmptyString(rec.query, 'query', 'evidence.search');
  if (query.trim().length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'evidence.search.query 不可仅包含空白字符', {
      details: { reason: 'schema_validation_failed', field: 'query' },
    });
  }
  if (
    typeof rec.limit !== 'number' ||
    !Number.isSafeInteger(rec.limit) ||
    rec.limit < 1
  ) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'evidence.search.limit 必须是正整数', {
      details: { reason: 'schema_validation_failed', field: 'limit' },
    });
  }
  if (rec.limit > MAX_RETRIEVAL_LIMIT) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      `evidence.search.limit 超过政策上限 ${MAX_RETRIEVAL_LIMIT}`,
      {
        details: {
          reason: 'limit_exceeded',
          limit: rec.limit,
          max_limit: MAX_RETRIEVAL_LIMIT,
        },
      },
    );
  }
  const limit = rec.limit;

  const requestedSourceVersionIds =
    rec.source_version_ids !== undefined
      ? sortIds(
          assertUniqueStringArray(
            rec.source_version_ids,
            'source_version_ids',
            'evidence.search',
            { minItems: 1 },
          ),
        )
      : undefined;
  const requestedParseRevisionIds =
    rec.parse_revision_ids !== undefined
      ? sortIds(
          assertUniqueStringArray(
            rec.parse_revision_ids,
            'parse_revision_ids',
            'evidence.search',
            { minItems: 1 },
          ),
        )
      : undefined;

  // 若该幂等键尚未落库，则在事务外完成阶段 1（权限前过滤）与阶段 2（词项打分）。
  const preExistingOp = db
    .prepare(`SELECT 1 AS found FROM operation WHERE project_id = ? AND idempotency_key = ?`)
    .get(context.project_id, control.idempotency_key) as { found?: number } | undefined;

  let preScored:
    | {
        specRevision: number;
        scoredBlocks: ScoredDocumentBlock[];
        effectiveParseRevisionIds?: string[];
      }
    | undefined;

  if (preExistingOp?.found !== 1) {
    const task = loadTaskRow(db, context.project_id, taskId);
    if (!task) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
        details: { reason: 'task_not_found', task_id: taskId },
      });
    }
    requireGrant(context, 'task', taskId, 'read');
    if (isTerminalTaskStatus(task.status)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `终态任务（${task.status}）不可发起新检索`, {
        details: { reason: 'task_already_terminal', task_id: taskId, status: task.status },
      });
    }

    const specRow = loadTaskSpecRevisionRow(db, context.project_id, taskId, task.spec_revision);
    if (!specRow) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '任务缺少当前规格材料', {
        details: { reason: 'missing_recovery_material', task_id: taskId },
      });
    }
    const currentSpec = readCanonicalJsonObject<TaskSpec>(
      db,
      objectsRoot,
      context.project_id,
      specRow.spec_object_id,
      specRow.spec_hash,
    );
    if (!currentSpec.questions.some((q) => q.question_id === questionId)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, 'question_id 不在当前任务问题清单内', {
        details: { reason: 'question_not_in_task', question_id: questionId },
      });
    }

    // 预算/墙钟截止时间检查（§7.3：超墙钟截止时间拒绝 BUDGET_EXHAUSTED）。
    const usage = aggregateTaskBudgetUsage(db, context.project_id, taskId);
    const budgetAvail = checkTaskBudgetAvailability(
      currentSpec.budget,
      usage,
      zeroBudgetTotals(),
      new Date().toISOString(),
    );
    if (budgetAvail.deadline_exceeded) {
      throw new ResearchCoreError(BUDGET_EXHAUSTED, '任务已超过墙钟截止时间，停止新检索', {
        details: { reason: 'deadline_exceeded', task_id: taskId },
      });
    }

    // 阶段 1：权限前过滤——仅解析当前主体获权且 visible 的任务资料版本。
    const { allowedSourceVersionIds } = resolveAuthorizedSourceVersionScope(
      db,
      context.project_id,
      context,
      currentSpec,
    );
    const allowedSet = new Set(allowedSourceVersionIds);

    let effectiveSourceVersionIds = allowedSourceVersionIds;
    if (requestedSourceVersionIds !== undefined) {
      for (const svId of requestedSourceVersionIds) {
        if (!allowedSet.has(svId)) {
          // 不透明拒绝：绝不透露目标 ID 是否存在于其他项目或无权资料集（A18/A20/E09）。
          throw new ResearchCoreError(
            ACCESS_REVOKED,
            '请求的 source_version_ids 包含未获授权、已删除或不在任务范围内的资料版本（E09）',
            {
              details: { reason: 'source_version_not_authorized' },
            },
          );
        }
      }
      effectiveSourceVersionIds = requestedSourceVersionIds;
    }

    const effectiveSvSet = new Set(effectiveSourceVersionIds);
    let effectiveParseRevisionIds = requestedParseRevisionIds;
    if (effectiveParseRevisionIds !== undefined) {
      const owners = loadParseRevisionOwnersMap(db, context.project_id, effectiveParseRevisionIds);
      for (const prId of effectiveParseRevisionIds) {
        const ownerSv = owners.get(prId);
        if (ownerSv === undefined || !effectiveSvSet.has(ownerSv)) {
          throw new ResearchCoreError(
            ACCESS_REVOKED,
            '请求的 parse_revision_ids 包含未获授权或不属于允许资料版本的解析修订（E09）',
            {
              details: { reason: 'parse_revision_not_authorized' },
            },
          );
        }
      }
    } else if (
      currentSpec.pinned_parse_revision_ids !== undefined &&
      currentSpec.pinned_parse_revision_ids.length > 0
    ) {
      const owners = loadParseRevisionOwnersMap(
        db,
        context.project_id,
        currentSpec.pinned_parse_revision_ids,
      );
      const filteredPinned = currentSpec.pinned_parse_revision_ids.filter((prId) => {
        const ownerSv = owners.get(prId);
        return ownerSv !== undefined && effectiveSvSet.has(ownerSv);
      });
      if (filteredPinned.length > 0) {
        effectiveParseRevisionIds = sortIds(filteredPinned);
      }
    }

    // 阶段 2：仅加载已授权且 visible 的文档块并执行词项打分（零无权语料进入内存/评分）。
    const authorizedBlocks = loadAuthorizedBlocksForRetrieval(db, context.project_id, {
      source_version_ids: effectiveSourceVersionIds,
      parse_revision_ids: effectiveParseRevisionIds,
    });
    const scoredBlocks = scoreDocumentBlocksLexically(query, authorizedBlocks, limit);

    // 可选故障/并发撤权注入点：模拟检索完成到展示前期间发生撤权、删除或 policy_epoch 变化。
    if (options.onBeforeDisplayRecheck !== undefined) {
      await options.onBeforeDisplayRecheck();
    }

    preScored = {
      specRevision: task.spec_revision,
      scoredBlocks,
      effectiveParseRevisionIds,
    };
  }

  return runIdempotentSyncCommand<SearchEvidenceData>({
    db,
    objectsRoot,
    context,
    control,
    command: 'evidence.search',
    stage: 'search',
    normalizedIntent: {
      task_id: taskId,
      question_id: questionId,
      query,
      limit,
      ...(requestedSourceVersionIds !== undefined
        ? { source_version_ids: requestedSourceVersionIds }
        : {}),
      ...(requestedParseRevisionIds !== undefined
        ? { parse_revision_ids: requestedParseRevisionIds }
        : {}),
    },
    authorizeReplayInTx: (stored) => {
      // E09：重放历史成功检索前，必须复查实时 policy_epoch、任务读权、资料范围与所有已返回块的非删除状态。
      const { project: liveProject } = verifyContextAgainstProject(db, context);
      requireGrant(context, 'task', stored.task_id, 'read');
      if (stored.policy_epoch !== liveProject.policy_epoch) {
        throw new ResearchCoreError(
          ACCESS_REVOKED,
          '项目策略纪元已变化，禁止通过历史检索回执重放旧结果（E09）',
          {
            details: { reason: 'policy_epoch_mismatch', retrieval_id: stored.retrieval_id },
          },
        );
      }
      const liveTask = loadTaskRow(db, context.project_id, stored.task_id);
      const specRow = liveTask
        ? loadTaskSpecRevisionRow(db, context.project_id, stored.task_id, stored.spec_revision)
        : undefined;
      if (!liveTask || !specRow) {
        throw new ResearchCoreError(ACCESS_REVOKED, '历史检索关联的任务或规格材料不可访问（E09）', {
          details: { reason: 'task_spec_unavailable', retrieval_id: stored.retrieval_id },
        });
      }
      const spec = readCanonicalJsonObject<TaskSpec>(
        db,
        objectsRoot,
        context.project_id,
        specRow.spec_object_id,
        specRow.spec_hash,
      );
      const { allowedSourceVersionIds: liveAllowed } = resolveAuthorizedSourceVersionScope(
        db,
        context.project_id,
        context,
        spec,
      );
      const liveAllowedSet = new Set(liveAllowed);
      const returnedSvIds = [...new Set(stored.packets.map((p) => p.source_version_id))];
      for (const svId of returnedSvIds) {
        if (!liveAllowedSet.has(svId)) {
          throw new ResearchCoreError(
            ACCESS_REVOKED,
            '历史检索返回的部分资料已撤权、移出资料集或删除，禁止重放（D09 / E09）',
            {
              details: { reason: 'revoked_source_in_replay', retrieval_id: stored.retrieval_id },
            },
          );
        }
      }
    },
    executeInTx: (_operationId, now) => {
      if (!preScored) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '并发检索冲突，请按原幂等键重试', {
          details: { reason: 'concurrent_search_retry', task_id: taskId },
        });
      }

      // 阶段 3（展示前复查，v0.2 §5.2）：短事务内再次核对实时 policy_epoch、任务读权、
      // 资料集授权与每个候选源的实时 visible 状态；无权或已删候选一律丢弃，绝不暴露。
      const { project: liveProject } = verifyContextAgainstProject(db, context);
      const liveTask = loadTaskRow(db, context.project_id, taskId);
      if (!liveTask) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
          details: { reason: 'task_not_found', task_id: taskId },
        });
      }
      requireGrant(context, 'task', taskId, 'read');
      if (isTerminalTaskStatus(liveTask.status)) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, `终态任务（${liveTask.status}）不可提交新检索`, {
          details: { reason: 'task_already_terminal', task_id: taskId, status: liveTask.status },
        });
      }

      const liveSpecRow = loadTaskSpecRevisionRow(
        db,
        context.project_id,
        taskId,
        liveTask.spec_revision,
      );
      if (!liveSpecRow) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务缺少当前规格材料', {
          details: { reason: 'missing_recovery_material', task_id: taskId },
        });
      }
      const liveSpec = readCanonicalJsonObject<TaskSpec>(
        db,
        objectsRoot,
        context.project_id,
        liveSpecRow.spec_object_id,
        liveSpecRow.spec_hash,
      );

      const { allowedSourceVersionIds: liveScopeSvIds } = resolveAuthorizedSourceVersionScope(
        db,
        context.project_id,
        context,
        liveSpec,
      );
      const liveScopeSet = new Set(liveScopeSvIds);

      let finalAllowedSvIds = liveScopeSvIds;
      if (requestedSourceVersionIds !== undefined) {
        for (const svId of requestedSourceVersionIds) {
          if (!liveScopeSet.has(svId)) {
            throw new ResearchCoreError(
              ACCESS_REVOKED,
              '展示前复查发现请求的资料版本已撤权或删除（E09 / v0.2 §5.2）',
              {
                details: { reason: 'source_version_revoked_before_display' },
              },
            );
          }
        }
        finalAllowedSvIds = requestedSourceVersionIds;
      }
      const finalAllowedSet = new Set(finalAllowedSvIds);

      // 实时核查每个候选块对应的 content_object 仍为 visible 且属最终允许范围，失效者直接丢弃。
      const candidateSvIds = [...new Set(preScored.scoredBlocks.map((s) => s.block.source_version_id))];
      const liveMeta = loadSourceVersionMetadataMap(db, context.project_id, candidateSvIds);

      const surviving: ScoredDocumentBlock[] = [];
      for (const item of preScored.scoredBlocks) {
        const svId = item.block.source_version_id;
        if (!finalAllowedSet.has(svId)) {
          continue;
        }
        const meta = liveMeta.get(svId);
        if (!meta || meta.object_state !== 'visible') {
          continue;
        }
        surviving.push(item);
      }

      const packets: SearchEvidencePacket[] = surviving.map(({ block, score }) => ({
        block_id: block.block_id,
        source_version_id: block.source_version_id,
        parse_revision_id: block.parse_revision_id,
        locator: block.locator,
        text: block.text,
        score,
        quality_flags: deriveQualityFlagsFromBlock(block),
      }));

      // 审计记录仅保存已授权且通过展示前复查的候选 ID 与评分，绝不保存正文或无权候选（N02 §6.2.8）。
      const auditEntries: RetrievalCandidateAuditEntry[] = surviving.map(({ block, score }) => ({
        block_id: block.block_id,
        source_version_id: block.source_version_id,
        parse_revision_id: block.parse_revision_id,
        score,
      }));

      const retrievalId = `ret_${randomUUID()}`;
      insertRetrievalRecordRow(db, {
        project_id: context.project_id,
        retrieval_id: retrievalId,
        task_id: taskId,
        question_id: questionId,
        spec_revision: liveTask.spec_revision,
        query,
        retrieval_config_version: RETRIEVAL_CONFIG_VERSION,
        allowed_source_version_ids: finalAllowedSvIds,
        candidate_results: auditEntries,
        policy_epoch: liveProject.policy_epoch,
        created_at: now,
      });

      const usage = aggregateTaskBudgetUsage(db, context.project_id, taskId);
      appendTaskCheckpointRow(db, {
        project_id: context.project_id,
        task_id: taskId,
        stage: 'search',
        step_id: `evidence:search:${retrievalId}`,
        kind: 'committed',
        input_spec_revision: liveTask.spec_revision,
        control_revision: liveTask.control_revision,
        policy_epoch: liveProject.policy_epoch,
        operation_id: null,
        output_refs: {
          retrieval_id: retrievalId,
          question_id: questionId,
          retrieval_config_version: RETRIEVAL_CONFIG_VERSION,
          packet_count: packets.length,
        },
        budget_snapshot: usage as unknown as Record<string, unknown>,
        reason_code: null,
        created_at: now,
      });

      const data: SearchEvidenceData = {
        retrieval_id: retrievalId,
        task_id: taskId,
        question_id: questionId,
        spec_revision: liveTask.spec_revision,
        policy_epoch: liveProject.policy_epoch,
        retrieval_config_version: RETRIEVAL_CONFIG_VERSION,
        access_checked_at: now,
        allowed_source_version_ids: finalAllowedSvIds,
        packets,
      };

      return {
        data,
        taskLink: {
          task_id: taskId,
          step_id: `evidence:search:${retrievalId}`,
          input_spec_revision: liveTask.spec_revision,
          input_refs: {
            question_id: questionId,
            retrieval_id: retrievalId,
            limit,
          },
        },
      };
    },
  });
}

// ---------------------------------------------------------------------------
// 2. 检索审计记录受控查询（不含正文，强制鉴权与实时 policy_epoch 核查）
// ---------------------------------------------------------------------------

export interface InspectRetrievalRecordPayload {
  retrieval_id: string;
}

export interface ListRetrievalRecordsPayload {
  task_id: string;
}

/** 受控查询单条不可变检索审计记录（仅返回 ID 与评分摘要，不含原文正文）。 */
export function inspectRetrievalRecordService(
  db: DatabaseSync,
  rawCtx: RequestContext,
  payload: InspectRetrievalRecordPayload,
): RetrievalRecordRow {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const rec = assertPlainObjectWithAllowedKeys(payload, ['retrieval_id'], 'retrieval.inspect');
  const retrievalId = assertRequiredNonEmptyString(
    rec.retrieval_id,
    'retrieval_id',
    'retrieval.inspect',
  );
  const row = loadRetrievalRecordRow(db, context.project_id, retrievalId);
  if (!row) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '检索审计记录不存在或不属于当前项目', {
      details: { reason: 'retrieval_record_not_found', retrieval_id: retrievalId },
    });
  }
  requireGrant(context, 'task', row.task_id, 'read');
  return row;
}

/** 受控列出任务的检索审计记录（按 created_at 降序）。 */
export function listRetrievalRecordsService(
  db: DatabaseSync,
  rawCtx: RequestContext,
  payload: ListRetrievalRecordsPayload,
): RetrievalRecordRow[] {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const rec = assertPlainObjectWithAllowedKeys(payload, ['task_id'], 'retrieval.list');
  const taskId = assertRequiredNonEmptyString(rec.task_id, 'task_id', 'retrieval.list');
  const task = loadTaskRow(db, context.project_id, taskId);
  if (!task) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
      details: { reason: 'task_not_found', task_id: taskId },
    });
  }
  requireGrant(context, 'task', taskId, 'read');
  return listRetrievalRecordsByTask(db, context.project_id, taskId);
}
