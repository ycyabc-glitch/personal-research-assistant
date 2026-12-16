// N03 任务规格、验证政策与资料集成员服务（docs/contracts/research-loop.md §6–§7）。
// 覆盖接口：research.create、research.revise、research.inspect，以及非模型前置入口
// registerValidationPolicy、addCorpusSourceVersion、removeCorpusSourceVersion。

import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { assertIso8601Timestamp, sortIds, stableHash } from '../canonical.ts';
import {
  ACCESS_REVOKED,
  REVISION_CONFLICT,
  ResearchCoreError,
  VALIDATION_BLOCKED,
} from '../errors.ts';
import {
  assertContentObjectVisible,
  MEDIA_TYPE_TASK_SPEC,
  MEDIA_TYPE_VALIDATION_POLICY,
  putCanonicalJsonObject,
  readCanonicalJsonObject,
} from '../persistence/canonical-objects.ts';
import {
  addCorpusMemberInTx,
  aggregateTaskBudgetUsage,
  appendTaskCheckpointRow,
  bumpActiveTaskOperationsGenerationInTx,
  corpusExistsInProject,
  insertTaskRow,
  insertTaskSpecRevisionRow,
  insertValidationPolicyRevisionRow,
  isTerminalTaskStatus,
  listTaskCheckpoints,
  loadClaimRevisionsByTask,
  loadTaskRow,
  loadTaskSpecRevisionRow,
  loadValidationPolicyRevisionRow,
  removeCorpusMemberInTx,
  type TaskBudgetUsageSummary,
  type TaskCheckpointRow,
  type TaskStatus,
  type ValidationPolicyRevisionRow,
} from '../persistence/repositories.ts';
import { withTransaction } from '../storage.ts';
import {
  assertNonNegativeSafeInteger,
  assertPlainObjectWithAllowedKeys,
  assertRequiredNonEmptyString,
  assertUniqueStringArray,
  hasGrant,
  requireGrant,
  requireNonModelPrincipal,
  runIdempotentSyncCommand,
  validateWriteControl,
  verifyContextAgainstProject,
  type RequestContext,
  type SyncCommandResult,
  type WriteControl,
} from './context.ts';

// ---------------------------------------------------------------------------
// 契约类型镜像（task-spec.schema.json & validation-policy.schema.json）
// ---------------------------------------------------------------------------

export interface ResearchQuestionSpec {
  question_id: string;
  text: string;
  is_key: boolean;
}

export interface TaskBudgetSpec {
  max_model_calls: number;
  max_input_tokens: number;
  max_output_tokens: number;
  max_source_count: number;
  max_source_bytes: number;
  deadline_at: string | null;
}

export interface TaskOutputPreferences {
  language?: string;
  profile_id?: string;
  workflow?: 'document-reading' | 'topic-comparison' | 'topic-research';
}

export interface TaskSpec {
  schema_version: '1.0';
  task_id: string;
  spec_revision: number;
  goal: string;
  questions: ResearchQuestionSpec[];
  corpus_ids: string[];
  pinned_source_version_ids?: string[];
  pinned_parse_revision_ids?: string[];
  as_of: string | null;
  validation_policy_id: string;
  report_template_id: string;
  output_preferences?: TaskOutputPreferences;
  budget: TaskBudgetSpec;
}

export interface ImmutableValidationPolicySpec {
  schema_version: '1.0';
  validation_policy_id: string;
  policy: 'exploratory' | 'standard' | 'reviewed';
  key_question_ids: string[];
  key_claim_revision_ids: string[];
  allow_partial_delivery: boolean;
  validator_build: string;
}

// ---------------------------------------------------------------------------
// 严格运行时校验（additionalProperties: false）
// ---------------------------------------------------------------------------

const POLICIES: readonly ('exploratory' | 'standard' | 'reviewed')[] = [
  'exploratory',
  'standard',
  'reviewed',
];
const WORKFLOWS: readonly ('document-reading' | 'topic-comparison' | 'topic-research')[] = [
  'document-reading',
  'topic-comparison',
  'topic-research',
];

function validateQuestions(raw: unknown, contextName: string): ResearchQuestionSpec[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName}.questions 必须是非空数组`, {
      details: { reason: 'schema_validation_failed', context: contextName, field: 'questions' },
    });
  }
  const seen = new Set<string>();
  const out: ResearchQuestionSpec[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const rec = assertPlainObjectWithAllowedKeys(
      raw[i],
      ['question_id', 'text', 'is_key'],
      `${contextName}.questions[${i}]`,
    );
    const qid = assertRequiredNonEmptyString(rec.question_id, 'question_id', `${contextName}.questions[${i}]`);
    const text = assertRequiredNonEmptyString(rec.text, 'text', `${contextName}.questions[${i}]`);
    if (typeof rec.is_key !== 'boolean') {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName}.questions[${i}].is_key 必须是布尔值`, {
        details: { reason: 'schema_validation_failed', context: contextName, field: 'is_key' },
      });
    }
    if (seen.has(qid)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName}.questions 存在重复 question_id`, {
        details: { reason: 'duplicate_question_id', question_id: qid },
      });
    }
    seen.add(qid);
    out.push({ question_id: qid, text, is_key: rec.is_key });
  }
  return out;
}

function validateBudget(raw: unknown, contextName: string): TaskBudgetSpec {
  const rec = assertPlainObjectWithAllowedKeys(
    raw,
    [
      'max_model_calls',
      'max_input_tokens',
      'max_output_tokens',
      'max_source_count',
      'max_source_bytes',
      'deadline_at',
    ],
    `${contextName}.budget`,
  );
  const deadline = rec.deadline_at;
  if (deadline !== null) {
    if (typeof deadline !== 'string') {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName}.budget.deadline_at 必须是 ISO-8601 字符串或 null`, {
        details: { reason: 'schema_validation_failed', context: contextName, field: 'deadline_at' },
      });
    }
    assertIso8601Timestamp(deadline, 'deadline_at');
  }
  return {
    max_model_calls: assertNonNegativeSafeInteger(rec.max_model_calls, 'max_model_calls', `${contextName}.budget`),
    max_input_tokens: assertNonNegativeSafeInteger(rec.max_input_tokens, 'max_input_tokens', `${contextName}.budget`),
    max_output_tokens: assertNonNegativeSafeInteger(rec.max_output_tokens, 'max_output_tokens', `${contextName}.budget`),
    max_source_count: assertNonNegativeSafeInteger(rec.max_source_count, 'max_source_count', `${contextName}.budget`),
    max_source_bytes: assertNonNegativeSafeInteger(rec.max_source_bytes, 'max_source_bytes', `${contextName}.budget`),
    deadline_at: deadline,
  };
}

function validateOutputPreferences(raw: unknown, contextName: string): TaskOutputPreferences {
  const rec = assertPlainObjectWithAllowedKeys(
    raw,
    ['language', 'profile_id', 'workflow'],
    `${contextName}.output_preferences`,
  );
  const out: TaskOutputPreferences = {};
  if (rec.language !== undefined) {
    out.language = assertRequiredNonEmptyString(rec.language, 'language', `${contextName}.output_preferences`);
  }
  if (rec.profile_id !== undefined) {
    out.profile_id = assertRequiredNonEmptyString(rec.profile_id, 'profile_id', `${contextName}.output_preferences`);
  }
  if (rec.workflow !== undefined) {
    if (typeof rec.workflow !== 'string' || !WORKFLOWS.includes(rec.workflow as (typeof WORKFLOWS)[number])) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName}.output_preferences.workflow 非法`, {
        details: { reason: 'schema_validation_failed', context: contextName, field: 'workflow' },
      });
    }
    out.workflow = rec.workflow as TaskOutputPreferences['workflow'];
  }
  return out;
}

function validateNullableIsoTimestamp(raw: unknown, field: string, contextName: string): string | null {
  if (raw === null) {
    return null;
  }
  if (typeof raw !== 'string') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName}.${field} 必须是 ISO-8601 字符串或 null`, {
      details: { reason: 'schema_validation_failed', context: contextName, field },
    });
  }
  assertIso8601Timestamp(raw, field);
  return raw;
}

/** 核验任务引用的资料集、政策与固定版本均归属当前项目且未删除。 */
function assertTaskSpecReferencesAccessible(
  db: DatabaseSync,
  ctx: RequestContext,
  spec: {
    corpus_ids: readonly string[];
    validation_policy_id: string;
    pinned_source_version_ids?: readonly string[];
    pinned_parse_revision_ids?: readonly string[];
  },
): ValidationPolicyRevisionRow {
  for (const corpusId of spec.corpus_ids) {
    requireGrant(ctx, 'corpus', corpusId, 'read');
    if (!corpusExistsInProject(db, ctx.project_id, corpusId)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '资料集不存在或不属于当前项目', {
        details: { reason: 'corpus_not_found', corpus_id: corpusId },
      });
    }
  }
  const policyRow = loadValidationPolicyRevisionRow(db, ctx.project_id, spec.validation_policy_id);
  if (!policyRow) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'validation_policy_id 未在当前项目登记', {
      details: { reason: 'validation_policy_not_found', validation_policy_id: spec.validation_policy_id },
    });
  }
  assertContentObjectVisible(db, ctx.project_id, policyRow.policy_object_id, policyRow.policy_hash);

  for (const svId of spec.pinned_source_version_ids ?? []) {
    const svRow = db
      .prepare(
        `SELECT sv.source_version_id, co.object_state
           FROM source_version sv
           JOIN content_object co
             ON co.project_id = sv.project_id AND co.object_id = sv.object_id
          WHERE sv.project_id = ? AND sv.source_version_id = ?`,
      )
      .get(ctx.project_id, svId) as { source_version_id: string; object_state: string } | undefined;
    if (!svRow) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, 'pinned_source_version_ids 中存在不属于当前项目的版本', {
        details: { reason: 'source_version_not_found', source_version_id: svId },
      });
    }
    if (svRow.object_state === 'deleted') {
      throw new ResearchCoreError(ACCESS_REVOKED, '固定版本对应的内容对象已删除（D09）', {
        details: { reason: 'source_content_deleted', source_version_id: svId },
      });
    }
    if (svRow.object_state !== 'visible') {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '固定版本对应的内容对象不可见', {
        details: { reason: 'content_object_not_visible', source_version_id: svId },
      });
    }
  }
  for (const parseId of spec.pinned_parse_revision_ids ?? []) {
    const prRow = db
      .prepare(
        `SELECT 1 AS found FROM parse_revision WHERE project_id = ? AND parse_revision_id = ?`,
      )
      .get(ctx.project_id, parseId) as { found?: number } | undefined;
    if (prRow?.found !== 1) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, 'pinned_parse_revision_ids 中存在不属于当前项目的解析修订', {
        details: { reason: 'parse_revision_not_found', parse_revision_id: parseId },
      });
    }
  }
  return policyRow;
}

// ---------------------------------------------------------------------------
// 1. 非模型前置入口：不可变验证政策登记 & 资料集成员管理（§7.4）
// ---------------------------------------------------------------------------

export interface RegisterValidationPolicyInput {
  validation_policy_id?: string;
  policy: 'exploratory' | 'standard' | 'reviewed';
  key_question_ids: string[];
  key_claim_revision_ids: string[];
  allow_partial_delivery: boolean;
  validator_build: string;
}

export interface RegisterValidationPolicyResult {
  validation_policy_id: string;
  policy_object_id: string;
  policy_hash: string;
  policy: 'exploratory' | 'standard' | 'reviewed';
  validator_build: string;
  created_at: string;
}

/** 登记不可变验证政策（仅非模型主体可调用；一个 validation_policy_id 仅对应一份不可变政策）。 */
export async function registerValidationPolicy(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  input: RegisterValidationPolicyInput,
): Promise<RegisterValidationPolicyResult> {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  requireNonModelPrincipal(context, 'validation_policy.register');
  if (
    !hasGrant(context, 'project', context.project_id, 'admin') &&
    !hasGrant(context, 'project', context.project_id, 'write')
  ) {
    requireGrant(context, 'project', context.project_id, 'admin');
  }

  const rec = assertPlainObjectWithAllowedKeys(
    input,
    [
      'validation_policy_id',
      'policy',
      'key_question_ids',
      'key_claim_revision_ids',
      'allow_partial_delivery',
      'validator_build',
    ],
    'validation_policy.register',
  );
  const policyId =
    rec.validation_policy_id !== undefined
      ? assertRequiredNonEmptyString(rec.validation_policy_id, 'validation_policy_id', 'validation_policy.register')
      : `vpol_${randomUUID()}`;
  if (typeof rec.policy !== 'string' || !POLICIES.includes(rec.policy as (typeof POLICIES)[number])) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'policy 取值非法', {
      details: { reason: 'schema_validation_failed', field: 'policy' },
    });
  }
  const keyQuestionIds = sortIds(
    assertUniqueStringArray(rec.key_question_ids, 'key_question_ids', 'validation_policy.register'),
  );
  const keyClaimRevisionIds = sortIds(
    assertUniqueStringArray(
      rec.key_claim_revision_ids,
      'key_claim_revision_ids',
      'validation_policy.register',
    ),
  );
  if (typeof rec.allow_partial_delivery !== 'boolean') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'allow_partial_delivery 必须是布尔值', {
      details: { reason: 'schema_validation_failed', field: 'allow_partial_delivery' },
    });
  }
  const validatorBuild = assertRequiredNonEmptyString(
    rec.validator_build,
    'validator_build',
    'validation_policy.register',
  );

  const policySpec: ImmutableValidationPolicySpec = {
    schema_version: '1.0',
    validation_policy_id: policyId,
    policy: rec.policy as ImmutableValidationPolicySpec['policy'],
    key_question_ids: keyQuestionIds,
    key_claim_revision_ids: keyClaimRevisionIds,
    allow_partial_delivery: rec.allow_partial_delivery,
    validator_build: validatorBuild,
  };
  const policyHash = stableHash(policySpec);
  const stored = await putCanonicalJsonObject(
    db,
    objectsRoot,
    context.project_id,
    policySpec,
    MEDIA_TYPE_VALIDATION_POLICY,
  );

  return withTransaction(db, () => {
    const existing = loadValidationPolicyRevisionRow(db, context.project_id, policyId);
    if (existing) {
      if (existing.policy_hash === policyHash && existing.validator_build === validatorBuild) {
        return {
          validation_policy_id: existing.validation_policy_id,
          policy_object_id: existing.policy_object_id,
          policy_hash: existing.policy_hash,
          policy: existing.policy,
          validator_build: existing.validator_build,
          created_at: existing.created_at,
        };
      }
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        'validation_policy_id 已存在且内容不同（一个 ID 只对应一份不可变政策，§6.2.1）',
        {
          details: { reason: 'policy_id_immutable_conflict', validation_policy_id: policyId },
        },
      );
    }
    assertContentObjectVisible(db, context.project_id, stored.object_id, policyHash);
    const createdAt = new Date().toISOString();
    insertValidationPolicyRevisionRow(db, {
      project_id: context.project_id,
      validation_policy_id: policyId,
      policy: policySpec.policy,
      policy_object_id: stored.object_id,
      policy_hash: policyHash,
      validator_build: validatorBuild,
      created_at: createdAt,
    });
    return {
      validation_policy_id: policyId,
      policy_object_id: stored.object_id,
      policy_hash: policyHash,
      policy: policySpec.policy,
      validator_build: validatorBuild,
      created_at: createdAt,
    };
  });
}

/** 将项目内可见 SourceVersion 加入指定 Corpus（并递增 corpus.revision）。 */
export async function addCorpusSourceVersion(
  db: DatabaseSync,
  rawCtx: RequestContext,
  input: { corpus_id: string; source_version_id: string },
): Promise<{ corpus_id: string; source_version_id: string; corpus_revision: number; added: boolean }> {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const rec = assertPlainObjectWithAllowedKeys(
    input,
    ['corpus_id', 'source_version_id'],
    'corpus.add_member',
  );
  const corpusId = assertRequiredNonEmptyString(rec.corpus_id, 'corpus_id', 'corpus.add_member');
  const svId = assertRequiredNonEmptyString(
    rec.source_version_id,
    'source_version_id',
    'corpus.add_member',
  );
  requireGrant(context, 'corpus', corpusId, 'write');

  return withTransaction(db, () => {
    if (!corpusExistsInProject(db, context.project_id, corpusId)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '资料集不存在或不属于当前项目', {
        details: { reason: 'corpus_not_found', corpus_id: corpusId },
      });
    }
    const sv = db
      .prepare(
        `SELECT co.object_state
           FROM source_version sv
           JOIN content_object co
             ON co.project_id = sv.project_id AND co.object_id = sv.object_id
          WHERE sv.project_id = ? AND sv.source_version_id = ?`,
      )
      .get(context.project_id, svId) as { object_state: string } | undefined;
    if (!sv) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '内容版本不存在或不属于当前项目', {
        details: { reason: 'source_version_not_found', source_version_id: svId },
      });
    }
    if (sv.object_state === 'deleted') {
      throw new ResearchCoreError(ACCESS_REVOKED, '已删除的内容版本不可加入资料集（D09）', {
        details: { reason: 'source_content_deleted', source_version_id: svId },
      });
    }
    if (sv.object_state !== 'visible') {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '临时内容版本不可加入资料集（A21）', {
        details: { reason: 'content_object_not_visible', source_version_id: svId },
      });
    }
    const res = addCorpusMemberInTx(db, context.project_id, corpusId, svId, new Date().toISOString());
    return {
      corpus_id: corpusId,
      source_version_id: svId,
      corpus_revision: res.corpus_revision,
      added: res.added,
    };
  });
}

/** 从指定 Corpus 移除 SourceVersion（并递增 corpus.revision，不删除历史成员行）。 */
export async function removeCorpusSourceVersion(
  db: DatabaseSync,
  rawCtx: RequestContext,
  input: { corpus_id: string; source_version_id: string },
): Promise<{ corpus_id: string; source_version_id: string; corpus_revision: number; removed: boolean }> {
  const { context } = verifyContextAgainstProject(db, rawCtx);
  const rec = assertPlainObjectWithAllowedKeys(
    input,
    ['corpus_id', 'source_version_id'],
    'corpus.remove_member',
  );
  const corpusId = assertRequiredNonEmptyString(rec.corpus_id, 'corpus_id', 'corpus.remove_member');
  const svId = assertRequiredNonEmptyString(
    rec.source_version_id,
    'source_version_id',
    'corpus.remove_member',
  );
  requireGrant(context, 'corpus', corpusId, 'write');

  return withTransaction(db, () => {
    if (!corpusExistsInProject(db, context.project_id, corpusId)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '资料集不存在或不属于当前项目', {
        details: { reason: 'corpus_not_found', corpus_id: corpusId },
      });
    }
    const res = removeCorpusMemberInTx(db, context.project_id, corpusId, svId);
    return {
      corpus_id: corpusId,
      source_version_id: svId,
      corpus_revision: res.corpus_revision,
      removed: res.removed,
    };
  });
}

// ---------------------------------------------------------------------------
// 2. research.create（N02 §7.2 接口 #1）
// ---------------------------------------------------------------------------

export interface CreateResearchTaskPayload {
  goal: string;
  questions: ResearchQuestionSpec[];
  corpus_ids: string[];
  pinned_source_version_ids?: string[];
  pinned_parse_revision_ids?: string[];
  as_of: string | null;
  validation_policy_id: string;
  report_template_id: string;
  output_preferences?: TaskOutputPreferences;
  budget: TaskBudgetSpec;
}

export interface CreateResearchTaskData {
  task_id: string;
  status: TaskStatus;
  spec_revision: number;
  control_revision: number;
  spec_hash: string;
  spec_object_id: string;
  checkpoint_revision: number;
}

export async function createResearchTask(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  rawControl: WriteControl,
  payload: CreateResearchTaskPayload,
): Promise<SyncCommandResult<CreateResearchTaskData>> {
  const { context, project } = verifyContextAgainstProject(db, rawCtx);
  requireGrant(context, 'project', context.project_id, 'write');
  const control = validateWriteControl(rawControl);

  const rec = assertPlainObjectWithAllowedKeys(
    payload,
    [
      'goal',
      'questions',
      'corpus_ids',
      'pinned_source_version_ids',
      'pinned_parse_revision_ids',
      'as_of',
      'validation_policy_id',
      'report_template_id',
      'output_preferences',
      'budget',
    ],
    'research.create',
  );
  const goal = assertRequiredNonEmptyString(rec.goal, 'goal', 'research.create');
  const questions = validateQuestions(rec.questions, 'research.create');
  const corpusIds = sortIds(
    assertUniqueStringArray(rec.corpus_ids, 'corpus_ids', 'research.create', { minItems: 1 }),
  );
  const pinnedSourceVersionIds =
    rec.pinned_source_version_ids !== undefined
      ? sortIds(
          assertUniqueStringArray(
            rec.pinned_source_version_ids,
            'pinned_source_version_ids',
            'research.create',
          ),
        )
      : undefined;
  const pinnedParseRevisionIds =
    rec.pinned_parse_revision_ids !== undefined
      ? sortIds(
          assertUniqueStringArray(
            rec.pinned_parse_revision_ids,
            'pinned_parse_revision_ids',
            'research.create',
          ),
        )
      : undefined;
  const asOf = validateNullableIsoTimestamp(rec.as_of, 'as_of', 'research.create');
  const validationPolicyId = assertRequiredNonEmptyString(
    rec.validation_policy_id,
    'validation_policy_id',
    'research.create',
  );
  const reportTemplateId = assertRequiredNonEmptyString(
    rec.report_template_id,
    'report_template_id',
    'research.create',
  );
  const outputPreferences =
    rec.output_preferences !== undefined
      ? validateOutputPreferences(rec.output_preferences, 'research.create')
      : undefined;
  const budget = validateBudget(rec.budget, 'research.create');

  // 校验所有引用资源属于当前项目且已授权
  assertTaskSpecReferencesAccessible(db, context, {
    corpus_ids: corpusIds,
    validation_policy_id: validationPolicyId,
    pinned_source_version_ids: pinnedSourceVersionIds,
    pinned_parse_revision_ids: pinnedParseRevisionIds,
  });

  const normalizedIntent: Record<string, unknown> = {
    goal,
    questions,
    corpus_ids: corpusIds,
    ...(pinnedSourceVersionIds !== undefined
      ? { pinned_source_version_ids: pinnedSourceVersionIds }
      : {}),
    ...(pinnedParseRevisionIds !== undefined
      ? { pinned_parse_revision_ids: pinnedParseRevisionIds }
      : {}),
    as_of: asOf,
    validation_policy_id: validationPolicyId,
    report_template_id: reportTemplateId,
    ...(outputPreferences !== undefined ? { output_preferences: outputPreferences } : {}),
    budget,
  };

  // 若该幂等键已存在则跳过预写新的 TaskSpec 内容对象，避免产生无引用对象。
  const preExistingOp = db
    .prepare(`SELECT 1 AS found FROM operation WHERE project_id = ? AND idempotency_key = ?`)
    .get(context.project_id, control.idempotency_key) as { found?: number } | undefined;

  let candidateTaskId: string | undefined;
  let storedSpec: { object_id: string; sha256: string } | undefined;
  if (preExistingOp?.found !== 1) {
    candidateTaskId = `task_${randomUUID()}`;
    const taskSpec: TaskSpec = {
      schema_version: '1.0',
      task_id: candidateTaskId,
      spec_revision: 1,
      goal,
      questions,
      corpus_ids: corpusIds,
      ...(pinnedSourceVersionIds !== undefined
        ? { pinned_source_version_ids: pinnedSourceVersionIds }
        : {}),
      ...(pinnedParseRevisionIds !== undefined
        ? { pinned_parse_revision_ids: pinnedParseRevisionIds }
        : {}),
      as_of: asOf,
      validation_policy_id: validationPolicyId,
      report_template_id: reportTemplateId,
      ...(outputPreferences !== undefined ? { output_preferences: outputPreferences } : {}),
      budget,
    };
    storedSpec = await putCanonicalJsonObject(
      db,
      objectsRoot,
      context.project_id,
      taskSpec,
      MEDIA_TYPE_TASK_SPEC,
    );
  }

  return runIdempotentSyncCommand<CreateResearchTaskData>({
    db,
    objectsRoot,
    context,
    control,
    command: 'research.create',
    stage: 'plan',
    normalizedIntent,
    authorizeReplayInTx: (stored) => {
      requireGrant(context, 'task', stored.task_id, 'read');
      assertContentObjectVisible(db, context.project_id, stored.spec_object_id, stored.spec_hash);
    },
    executeInTx: (operationId, now) => {
      if (candidateTaskId === undefined || storedSpec === undefined) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '并发重放冲突，请按原幂等键重试', {
          details: { reason: 'concurrent_create_retry' },
        });
      }
      // 事务内再次核对关联对象可见与权限
      assertContentObjectVisible(db, context.project_id, storedSpec.object_id, storedSpec.sha256);
      assertTaskSpecReferencesAccessible(db, context, {
        corpus_ids: corpusIds,
        validation_policy_id: validationPolicyId,
        pinned_source_version_ids: pinnedSourceVersionIds,
        pinned_parse_revision_ids: pinnedParseRevisionIds,
      });

      insertTaskRow(db, {
        project_id: context.project_id,
        task_id: candidateTaskId,
        status: 'Planned',
        spec_revision: 1,
        control_revision: 0,
        created_at: now,
      });
      insertTaskSpecRevisionRow(db, {
        project_id: context.project_id,
        task_id: candidateTaskId,
        spec_revision: 1,
        spec_object_id: storedSpec.object_id,
        spec_hash: storedSpec.sha256,
        validation_policy_id: validationPolicyId,
        deadline_at: budget.deadline_at,
        created_at: now,
      });

      // 注意：operation 尚未插入，初始检查点为任务级检查点（operation_id=null，由 task_operation 关联本次创建操作）。
      const checkpoint = appendTaskCheckpointRow(db, {
        project_id: context.project_id,
        task_id: candidateTaskId,
        stage: 'plan',
        step_id: 'task:plan',
        kind: 'committed',
        input_spec_revision: 1,
        control_revision: 0,
        policy_epoch: project.policy_epoch,
        operation_id: null,
        output_refs: {
          task_id: candidateTaskId,
          spec_revision: 1,
          spec_hash: storedSpec.sha256,
          spec_object_id: storedSpec.object_id,
        },
        budget_snapshot: null,
        reason_code: null,
        created_at: now,
      });

      const data: CreateResearchTaskData = {
        task_id: candidateTaskId,
        status: 'Planned',
        spec_revision: 1,
        control_revision: 0,
        spec_hash: storedSpec.sha256,
        spec_object_id: storedSpec.object_id,
        checkpoint_revision: checkpoint.checkpoint_revision,
      };
      return {
        data,
        taskLink: {
          task_id: candidateTaskId,
          step_id: `task:create:${operationId}`,
          input_spec_revision: 1,
          input_refs: {
            corpus_ids: corpusIds,
            validation_policy_id: validationPolicyId,
            spec_object_id: storedSpec.object_id,
          },
        },
      };
    },
  });
}

// ---------------------------------------------------------------------------
// 3. research.revise（N02 §7.2 接口 #2）
// ---------------------------------------------------------------------------

export interface ReviseTaskSpecPatch {
  goal?: string;
  questions?: ResearchQuestionSpec[];
  corpus_ids?: string[];
  pinned_source_version_ids?: string[];
  pinned_parse_revision_ids?: string[];
  as_of?: string | null;
  validation_policy_id?: string;
  report_template_id?: string;
  output_preferences?: TaskOutputPreferences;
  budget?: TaskBudgetSpec;
}

export interface ReviseResearchTaskPayload {
  task_id: string;
  spec_patch: ReviseTaskSpecPatch;
}

export interface ReviseResearchTaskData {
  task_id: string;
  spec_revision: number;
  control_revision: number;
  spec_hash: string;
  spec_object_id: string;
  invalidated_operation_ids: string[];
  checkpoint_revision: number;
}

export async function reviseResearchTask(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  rawControl: WriteControl,
  payload: ReviseResearchTaskPayload,
): Promise<SyncCommandResult<ReviseResearchTaskData>> {
  const { context, project } = verifyContextAgainstProject(db, rawCtx);
  const control = validateWriteControl(rawControl, {
    requireExpectedRevision: true,
    requireExpectedSpecRevision: true,
  });

  const rec = assertPlainObjectWithAllowedKeys(payload, ['task_id', 'spec_patch'], 'research.revise');
  const taskId = assertRequiredNonEmptyString(rec.task_id, 'task_id', 'research.revise');
  requireGrant(context, 'task', taskId, 'write');

  const patchRec = assertPlainObjectWithAllowedKeys(
    rec.spec_patch,
    [
      'goal',
      'questions',
      'corpus_ids',
      'pinned_source_version_ids',
      'pinned_parse_revision_ids',
      'as_of',
      'validation_policy_id',
      'report_template_id',
      'output_preferences',
      'budget',
    ],
    'research.revise.spec_patch',
  );
  if (Object.keys(patchRec).length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'spec_patch 不能为空（至少修订一项规格字段）', {
      details: { reason: 'empty_spec_patch', task_id: taskId },
    });
  }

  const normalizedPatch: Record<string, unknown> = {};
  if (patchRec.goal !== undefined) {
    normalizedPatch.goal = assertRequiredNonEmptyString(patchRec.goal, 'goal', 'research.revise.spec_patch');
  }
  if (patchRec.questions !== undefined) {
    normalizedPatch.questions = validateQuestions(patchRec.questions, 'research.revise.spec_patch');
  }
  if (patchRec.corpus_ids !== undefined) {
    normalizedPatch.corpus_ids = sortIds(
      assertUniqueStringArray(patchRec.corpus_ids, 'corpus_ids', 'research.revise.spec_patch', {
        minItems: 1,
      }),
    );
  }
  if (patchRec.pinned_source_version_ids !== undefined) {
    normalizedPatch.pinned_source_version_ids = sortIds(
      assertUniqueStringArray(
        patchRec.pinned_source_version_ids,
        'pinned_source_version_ids',
        'research.revise.spec_patch',
      ),
    );
  }
  if (patchRec.pinned_parse_revision_ids !== undefined) {
    normalizedPatch.pinned_parse_revision_ids = sortIds(
      assertUniqueStringArray(
        patchRec.pinned_parse_revision_ids,
        'pinned_parse_revision_ids',
        'research.revise.spec_patch',
      ),
    );
  }
  if (patchRec.as_of !== undefined) {
    normalizedPatch.as_of = validateNullableIsoTimestamp(
      patchRec.as_of,
      'as_of',
      'research.revise.spec_patch',
    );
  }
  if (patchRec.validation_policy_id !== undefined) {
    normalizedPatch.validation_policy_id = assertRequiredNonEmptyString(
      patchRec.validation_policy_id,
      'validation_policy_id',
      'research.revise.spec_patch',
    );
  }
  if (patchRec.report_template_id !== undefined) {
    normalizedPatch.report_template_id = assertRequiredNonEmptyString(
      patchRec.report_template_id,
      'report_template_id',
      'research.revise.spec_patch',
    );
  }
  if (patchRec.output_preferences !== undefined) {
    normalizedPatch.output_preferences = validateOutputPreferences(
      patchRec.output_preferences,
      'research.revise.spec_patch',
    );
  }
  if (patchRec.budget !== undefined) {
    normalizedPatch.budget = validateBudget(patchRec.budget, 'research.revise.spec_patch');
  }

  // 检查是否已存在同幂等键记录：若为合法重放，不因当前修订已前进先拒绝（interfaces.md §1.2）。
  const preExistingOp = db
    .prepare(`SELECT 1 AS found FROM operation WHERE project_id = ? AND idempotency_key = ?`)
    .get(context.project_id, control.idempotency_key) as { found?: number } | undefined;

  let nextSpecObj: { object_id: string; sha256: string; spec: TaskSpec } | undefined;
  if (preExistingOp?.found !== 1) {
    const task = loadTaskRow(db, context.project_id, taskId);
    if (!task) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
        details: { reason: 'task_not_found', task_id: taskId },
      });
    }
    if (isTerminalTaskStatus(task.status)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `终态任务（${task.status}）不可修订规格`, {
        details: { reason: 'task_already_terminal', task_id: taskId, status: task.status },
      });
    }
    if (task.control_revision !== control.expected_revision) {
      throw new ResearchCoreError(REVISION_CONFLICT, 'expected_revision 与当前 task.control_revision 不一致', {
        details: {
          reason: 'control_revision_mismatch',
          task_id: taskId,
          current_control_revision: task.control_revision,
        },
      });
    }
    if (task.spec_revision !== control.expected_spec_revision) {
      throw new ResearchCoreError(REVISION_CONFLICT, 'expected_spec_revision 与当前 task.spec_revision 不一致', {
        details: {
          reason: 'spec_revision_mismatch',
          task_id: taskId,
          current_spec_revision: task.spec_revision,
        },
      });
    }
    const currentSpecRow = loadTaskSpecRevisionRow(db, context.project_id, taskId, task.spec_revision);
    if (!currentSpecRow) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '任务缺少当前规格材料，无法执行增量修订', {
        details: { reason: 'missing_recovery_material', task_id: taskId },
      });
    }
    const currentSpec = readCanonicalJsonObject<TaskSpec>(
      db,
      objectsRoot,
      context.project_id,
      currentSpecRow.spec_object_id,
      currentSpecRow.spec_hash,
    );

    const nextValidationPolicyId =
      (normalizedPatch.validation_policy_id as string | undefined) ?? currentSpec.validation_policy_id;
    const nextQuestions =
      (normalizedPatch.questions as ResearchQuestionSpec[] | undefined) ?? currentSpec.questions;

    // 禁止在同一验证政策下静默取消已有关键问题的 is_key 标记（§6.3 / §7.2）。
    if (nextValidationPolicyId === currentSpec.validation_policy_id && normalizedPatch.questions !== undefined) {
      const policyRow = loadValidationPolicyRevisionRow(db, context.project_id, nextValidationPolicyId);
      if (policyRow) {
        const policySpec = readCanonicalJsonObject<ImmutableValidationPolicySpec>(
          db,
          objectsRoot,
          context.project_id,
          policyRow.policy_object_id,
          policyRow.policy_hash,
        );
        const nextById = new Map(nextQuestions.map((q) => [q.question_id, q]));
        for (const keyQid of policySpec.key_question_ids) {
          const updatedQ = nextById.get(keyQid);
          if (!updatedQ || !updatedQ.is_key) {
            throw new ResearchCoreError(
              VALIDATION_BLOCKED,
              '不得在同一验证政策下取消预先声明的关键问题地位（§6.3 / §7.2）',
              {
                details: { reason: 'cannot_demote_key_question', question_id: keyQid },
              },
            );
          }
        }
      }
    }

    const nextSpec: TaskSpec = {
      schema_version: '1.0',
      task_id: taskId,
      spec_revision: task.spec_revision + 1,
      goal: (normalizedPatch.goal as string | undefined) ?? currentSpec.goal,
      questions: nextQuestions,
      corpus_ids: (normalizedPatch.corpus_ids as string[] | undefined) ?? currentSpec.corpus_ids,
      ...((normalizedPatch.pinned_source_version_ids ?? currentSpec.pinned_source_version_ids) !== undefined
        ? {
            pinned_source_version_ids: (normalizedPatch.pinned_source_version_ids ??
              currentSpec.pinned_source_version_ids) as string[],
          }
        : {}),
      ...((normalizedPatch.pinned_parse_revision_ids ?? currentSpec.pinned_parse_revision_ids) !== undefined
        ? {
            pinned_parse_revision_ids: (normalizedPatch.pinned_parse_revision_ids ??
              currentSpec.pinned_parse_revision_ids) as string[],
          }
        : {}),
      as_of:
        normalizedPatch.as_of !== undefined
          ? (normalizedPatch.as_of as string | null)
          : currentSpec.as_of,
      validation_policy_id: nextValidationPolicyId,
      report_template_id:
        (normalizedPatch.report_template_id as string | undefined) ?? currentSpec.report_template_id,
      ...((normalizedPatch.output_preferences ?? currentSpec.output_preferences) !== undefined
        ? {
            output_preferences: (normalizedPatch.output_preferences ??
              currentSpec.output_preferences) as TaskOutputPreferences,
          }
        : {}),
      budget: (normalizedPatch.budget as TaskBudgetSpec | undefined) ?? currentSpec.budget,
    };

    assertTaskSpecReferencesAccessible(db, context, nextSpec);
    const stored = await putCanonicalJsonObject(
      db,
      objectsRoot,
      context.project_id,
      nextSpec,
      MEDIA_TYPE_TASK_SPEC,
    );
    nextSpecObj = { object_id: stored.object_id, sha256: stored.sha256, spec: nextSpec };
  }

  return runIdempotentSyncCommand<ReviseResearchTaskData>({
    db,
    objectsRoot,
    context,
    control,
    command: 'research.revise',
    stage: 'control',
    normalizedIntent: { task_id: taskId, spec_patch: normalizedPatch },
    authorizeReplayInTx: (stored) => {
      requireGrant(context, 'task', stored.task_id, 'read');
      assertContentObjectVisible(db, context.project_id, stored.spec_object_id, stored.spec_hash);
    },
    executeInTx: (_operationId, now) => {
      if (!nextSpecObj) {
        throw new ResearchCoreError(REVISION_CONFLICT, '并发修订冲突，请重新读取任务状态后重试', {
          details: { reason: 'concurrent_revise_retry', task_id: taskId },
        });
      }
      const task = loadTaskRow(db, context.project_id, taskId);
      if (!task) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
          details: { reason: 'task_not_found', task_id: taskId },
        });
      }
      if (isTerminalTaskStatus(task.status)) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, `终态任务（${task.status}）不可修订规格`, {
          details: { reason: 'task_already_terminal', task_id: taskId, status: task.status },
        });
      }
      if (task.control_revision !== control.expected_revision) {
        throw new ResearchCoreError(REVISION_CONFLICT, 'expected_revision 与当前 task.control_revision 不一致', {
          details: {
            reason: 'control_revision_mismatch',
            task_id: taskId,
            current_control_revision: task.control_revision,
          },
        });
      }
      if (task.spec_revision !== control.expected_spec_revision) {
        throw new ResearchCoreError(REVISION_CONFLICT, 'expected_spec_revision 与当前 task.spec_revision 不一致', {
          details: {
            reason: 'spec_revision_mismatch',
            task_id: taskId,
            current_spec_revision: task.spec_revision,
          },
        });
      }

      assertContentObjectVisible(db, context.project_id, nextSpecObj.object_id, nextSpecObj.sha256);
      assertTaskSpecReferencesAccessible(db, context, nextSpecObj.spec);

      const nextSpecRevision = task.spec_revision + 1;
      const nextControlRevision = task.control_revision + 1;

      insertTaskSpecRevisionRow(db, {
        project_id: context.project_id,
        task_id: taskId,
        spec_revision: nextSpecRevision,
        spec_object_id: nextSpecObj.object_id,
        spec_hash: nextSpecObj.sha256,
        validation_policy_id: nextSpecObj.spec.validation_policy_id,
        deadline_at: nextSpecObj.spec.budget.deadline_at,
        created_at: now,
      });

      db.prepare(
        `UPDATE task
            SET spec_revision = ?, control_revision = ?
          WHERE project_id = ? AND task_id = ?`,
      ).run(nextSpecRevision, nextControlRevision, context.project_id, taskId);

      // 提升受影响在途操作的 lease_generation，阻止旧规格下的迟到回执提交（§8.1、A22）。
      const invalidatedOpIds = bumpActiveTaskOperationsGenerationInTx(
        db,
        context.project_id,
        taskId,
        now,
      );

      const checkpoint = appendTaskCheckpointRow(db, {
        project_id: context.project_id,
        task_id: taskId,
        stage: 'control',
        step_id: `task:revise:${nextSpecRevision}`,
        kind: 'committed',
        input_spec_revision: nextSpecRevision,
        control_revision: nextControlRevision,
        policy_epoch: project.policy_epoch,
        operation_id: null,
        output_refs: {
          task_id: taskId,
          spec_revision: nextSpecRevision,
          spec_hash: nextSpecObj.sha256,
          spec_object_id: nextSpecObj.object_id,
          invalidated_operation_ids: invalidatedOpIds,
        },
        budget_snapshot: null,
        reason_code: null,
        created_at: now,
      });

      const data: ReviseResearchTaskData = {
        task_id: taskId,
        spec_revision: nextSpecRevision,
        control_revision: nextControlRevision,
        spec_hash: nextSpecObj.sha256,
        spec_object_id: nextSpecObj.object_id,
        invalidated_operation_ids: invalidatedOpIds,
        checkpoint_revision: checkpoint.checkpoint_revision,
      };
      return {
        data,
        taskLink: {
          task_id: taskId,
          step_id: `task:revise:${nextSpecRevision}`,
          input_spec_revision: nextSpecRevision,
          input_refs: {
            previous_spec_revision: task.spec_revision,
            spec_object_id: nextSpecObj.object_id,
          },
        },
      };
    },
  });
}

// ---------------------------------------------------------------------------
// 4. research.inspect（N02 §7.2 接口 #3，只读查询）
// ---------------------------------------------------------------------------

export interface InspectResearchTaskPayload {
  task_id: string;
  include_checkpoints_limit?: number;
}

export interface InspectResearchTaskData {
  task_id: string;
  status: TaskStatus;
  spec_revision: number;
  control_revision: number;
  policy_epoch: string;
  current_spec: TaskSpec | null;
  current_spec_hash: string | null;
  question_coverage: Array<{
    question_id: string;
    is_key: boolean;
    claim_count: number;
    supported_or_derived_count: number;
    disputed_count: number;
  }>;
  budget_usage: TaskBudgetUsageSummary;
  latest_checkpoints: TaskCheckpointRow[];
  active_operations: Array<{
    operation_id: string;
    step_id: string;
    stage: string;
    status: string;
    lease_generation: number;
    attempt: number;
  }>;
  missing_recovery_material: {
    has_missing: boolean;
    reasons: string[];
  };
}

export function inspectResearchTask(
  db: DatabaseSync,
  objectsRoot: string,
  rawCtx: RequestContext,
  payload: InspectResearchTaskPayload,
): InspectResearchTaskData {
  const { context, project } = verifyContextAgainstProject(db, rawCtx);
  const rec = assertPlainObjectWithAllowedKeys(
    payload,
    ['task_id', 'include_checkpoints_limit'],
    'research.inspect',
  );
  const taskId = assertRequiredNonEmptyString(rec.task_id, 'task_id', 'research.inspect');
  requireGrant(context, 'task', taskId, 'read');

  let limit = 20;
  if (rec.include_checkpoints_limit !== undefined) {
    limit = assertNonNegativeSafeInteger(
      rec.include_checkpoints_limit,
      'include_checkpoints_limit',
      'research.inspect',
    );
    if (limit < 1 || limit > 200) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, 'include_checkpoints_limit 须在 1..200 之间', {
        details: { reason: 'schema_validation_failed', field: 'include_checkpoints_limit' },
      });
    }
  }

  const task = loadTaskRow(db, context.project_id, taskId);
  if (!task) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '任务不存在或不属于当前项目', {
      details: { reason: 'task_not_found', task_id: taskId },
    });
  }

  const missingReasons: string[] = [];
  let currentSpec: TaskSpec | null = null;
  let currentSpecHash: string | null = null;
  const specRow = loadTaskSpecRevisionRow(db, context.project_id, taskId, task.spec_revision);
  if (!specRow) {
    missingReasons.push('missing_task_spec');
  } else {
    currentSpecHash = specRow.spec_hash;
    try {
      currentSpec = readCanonicalJsonObject<TaskSpec>(
        db,
        objectsRoot,
        context.project_id,
        specRow.spec_object_id,
        specRow.spec_hash,
      );
    } catch (error) {
      if (error instanceof ResearchCoreError && error.code === ACCESS_REVOKED) {
        throw error;
      }
      missingReasons.push('spec_object_unreadable');
    }
  }

  const claims = loadClaimRevisionsByTask(db, context.project_id, taskId).filter(
    (c) => c.superseded_by === undefined,
  );
  const questionCoverage = (currentSpec?.questions ?? []).map((q) => {
    const qClaims = claims.filter((c) => c.question_id === q.question_id);
    return {
      question_id: q.question_id,
      is_key: q.is_key,
      claim_count: qClaims.length,
      supported_or_derived_count: qClaims.filter(
        (c) => c.epistemic_status === 'supported' || c.epistemic_status === 'derived',
      ).length,
      disputed_count: qClaims.filter((c) => c.epistemic_status === 'disputed').length,
    };
  });

  const activeOps = db
    .prepare(
      `SELECT o.operation_id, t.step_id, t.stage, o.status, o.lease_generation, o.attempt
         FROM operation o
         JOIN task_operation t
           ON t.project_id = o.project_id AND t.operation_id = o.operation_id
        WHERE t.project_id = ? AND t.task_id = ?
          AND o.status IN ('accepted', 'running', 'reconciling')
        ORDER BY o.created_at ASC, o.operation_id ASC`,
    )
    .all(context.project_id, taskId) as unknown as Array<{
    operation_id: string;
    step_id: string;
    stage: string;
    status: string;
    lease_generation: number | bigint;
    attempt: number | bigint;
  }>;

  return {
    task_id: task.task_id,
    status: task.status,
    spec_revision: task.spec_revision,
    control_revision: task.control_revision,
    policy_epoch: project.policy_epoch,
    current_spec: currentSpec,
    current_spec_hash: currentSpecHash,
    question_coverage: questionCoverage,
    budget_usage: aggregateTaskBudgetUsage(db, context.project_id, taskId),
    latest_checkpoints: listTaskCheckpoints(db, context.project_id, taskId, limit),
    active_operations: activeOps.map((op) => ({
      operation_id: op.operation_id,
      step_id: op.step_id,
      stage: op.stage,
      status: op.status,
      lease_generation: Number(op.lease_generation),
      attempt: Number(op.attempt),
    })),
    missing_recovery_material: {
      has_missing: missingReasons.length > 0,
      reasons: missingReasons,
    },
  };
}
