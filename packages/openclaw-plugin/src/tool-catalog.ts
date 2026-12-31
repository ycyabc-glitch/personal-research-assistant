// OpenClaw 15 个冻结研究工具目录与参数 Schema 定义（单一权威来源，与 openclaw.plugin.json 对齐）。
// 注意：
//   - 管理命令 snapshot.revoke 严禁列入本目录，不得暴露给智能体模型调用；
//   - 全部工具采用小写下划线命名（pra_<snake_case>），兼容 OpenClaw 与全部 OpenAI/Anthropic/Gemini 工具名约束；
//   - 写命令通过 control 对象传递 idempotency_key / expected_revision / expected_spec_revision，
//     任何在参数中夹带 project_id / principal_id / principal_kind / grants / policy_epoch 的请求均由
//     ResearchCoreHostBridge 硬拒绝（context_spoofing_rejected）。

import {
  ResearchCoreError,
  VALIDATION_BLOCKED,
  type ResearchCoreToolName,
  type WriteControl,
} from '../../../research-core/src/index.ts';

export interface PraOpenClawToolSpec {
  readonly openclawName: string;
  readonly coreToolName: Exclude<ResearchCoreToolName, 'snapshot.revoke' | 'review.register'>;
  readonly label: string;
  readonly description: string;
  readonly optional: boolean;
  readonly requiresWriteControl: boolean;
  readonly executionMode: 'sequential';
  readonly catalogMode?: 'direct-only';
  readonly canDeliverSourceReply?: boolean;
  readonly resultContentSource?: 'network';
  readonly parameters: Record<string, unknown>;
}

const WRITE_CONTROL_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['idempotency_key'],
  properties: {
    idempotency_key: { type: 'string', minLength: 1 },
    expected_revision: { type: 'integer', minimum: 0 },
    expected_spec_revision: { type: 'integer', minimum: 1 },
  },
};

function writeToolParams(payloadDescription: string): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['control', 'payload'],
    properties: {
      control: WRITE_CONTROL_SCHEMA,
      payload: {
        type: 'object',
        description: payloadDescription,
      },
    },
  };
}

function readToolParams(payloadDescription: string): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['payload'],
    properties: {
      payload: {
        type: 'object',
        description: payloadDescription,
      },
    },
  };
}

/** 全部 15 个可暴露给 OpenClaw 智能体循环的研究内核工具（不含 snapshot.revoke 管理命令）。 */
export const PRA_TOOL_SPECS: readonly PraOpenClawToolSpec[] = [
  {
    openclawName: 'pra_research_create',
    coreToolName: 'research.create',
    label: 'Create Research Task',
    description: 'Create a persisted research task with goal, questions, corpora, validation policy, and explicit budget.',
    optional: true,
    requiresWriteControl: true,
    executionMode: 'sequential',
    parameters: writeToolParams('CreateResearchTaskPayload (goal, questions, corpus_ids, as_of, validation_policy_id, report_template_id, budget).'),
  },
  {
    openclawName: 'pra_research_revise',
    coreToolName: 'research.revise',
    label: 'Revise Research Task',
    description: 'Revise task spec, validation policy, or budget after user confirmation; advances control_revision and invalidates stale operations.',
    optional: true,
    requiresWriteControl: true,
    executionMode: 'sequential',
    parameters: writeToolParams('ReviseResearchTaskPayload (task_id, spec_patch).'),
  },
  {
    openclawName: 'pra_research_inspect',
    coreToolName: 'research.inspect',
    label: 'Inspect Research Task',
    description: 'Read current task status, spec revision, budget settled/held_unknown totals, and active operations.',
    optional: false,
    requiresWriteControl: false,
    executionMode: 'sequential',
    parameters: readToolParams('InspectResearchTaskPayload (task_id).'),
  },
  {
    openclawName: 'pra_source_ingest',
    coreToolName: 'source.ingest',
    label: 'Accept Source Ingestion',
    description: 'Accept an asynchronous source ingestion request using controlled upload_ref or approved_uri (never arbitrary local file paths).',
    optional: true,
    requiresWriteControl: true,
    executionMode: 'sequential',
    resultContentSource: 'network',
    parameters: writeToolParams('SourceIngestPayload (task_id, source_ref, corpus_id).'),
  },
  {
    openclawName: 'pra_evidence_search',
    coreToolName: 'evidence.search',
    label: 'Search Authorized Evidence',
    description: 'Run permission-prefiltered lexical retrieval across authorized task corpora and persist an immutable retrieval_record.',
    optional: true,
    requiresWriteControl: true,
    executionMode: 'sequential',
    parameters: writeToolParams('SearchEvidencePayload (task_id, question_id, query, limit?).'),
  },
  {
    openclawName: 'pra_evidence_anchor_create',
    coreToolName: 'evidence.anchor.create',
    label: 'Create Evidence Anchor',
    description: 'Bind an exact Unicode codepoint span and SHA-256 verified quote against an immutable DocumentBlock.',
    optional: true,
    requiresWriteControl: true,
    executionMode: 'sequential',
    parameters: writeToolParams('CreateEvidenceAnchorPayload (task_id, block_id, span, quote).'),
  },
  {
    openclawName: 'pra_claim_propose',
    coreToolName: 'claim.propose',
    label: 'Propose Claim Revision',
    description: 'Propose an immutable ClaimRevision (reported_fact, inference, or recommendation) with explicit scope and optional dependencies.',
    optional: true,
    requiresWriteControl: true,
    executionMode: 'sequential',
    parameters: writeToolParams('ProposeClaimPayload (task_id, question_id, kind, statement, scope, dependencies?).'),
  },
  {
    openclawName: 'pra_evidence_link_propose',
    coreToolName: 'evidence.link.propose',
    label: 'Link Evidence Anchors',
    description: 'Link a ClaimRevision to verified EvidenceAnchors with scope checks (A10).',
    optional: true,
    requiresWriteControl: true,
    executionMode: 'sequential',
    parameters: writeToolParams('ProposeEvidenceLinkPayload (claim_revision_id, anchor_ids, relation).'),
  },
  {
    openclawName: 'pra_snapshot_seal',
    coreToolName: 'snapshot.seal',
    label: 'Seal Research Snapshot',
    description: 'Seal an immutable ResearchSnapshot binding sources, parse revisions, claims, links, reviews, and dependencies.',
    optional: true,
    requiresWriteControl: true,
    executionMode: 'sequential',
    parameters: writeToolParams('SealSnapshotPayload (task_id, source_version_ids, parse_revision_ids, claim_revision_ids, evidence_link_revision_ids, review_record_ids, claim_dependency_ids).'),
  },
  {
    openclawName: 'pra_report_compose',
    coreToolName: 'report.compose',
    label: 'Compose Draft Report',
    description: 'Validate ReportTree schema, render constrained deterministic Markdown, and persist an immutable draft ReportRevision.',
    optional: true,
    requiresWriteControl: true,
    executionMode: 'sequential',
    parameters: writeToolParams('ComposeReportPayload (snapshot_id, report_template_id, report_tree).'),
  },
  {
    openclawName: 'pra_report_validate',
    coreToolName: 'report.validate',
    label: 'Accept Report Validation',
    description: 'Accept an asynchronous V0-V4 layered validation run bound to the current task validation policy.',
    optional: true,
    requiresWriteControl: true,
    executionMode: 'sequential',
    parameters: writeToolParams('AcceptReportValidatePayload (report_revision_id, validation_policy_id).'),
  },
  {
    openclawName: 'pra_report_deliver',
    coreToolName: 'report.deliver',
    label: 'Deliver Validated Report',
    description: 'Run the 12-step short-transaction delivery gate and emit an immutable delivery_receipt plus verified Markdown sourceReply.',
    optional: true,
    requiresWriteControl: true,
    executionMode: 'sequential',
    catalogMode: 'direct-only',
    canDeliverSourceReply: true,
    parameters: writeToolParams('DeliverReportPayload (report_revision_id, validation_run_id, accept_partial?).'),
  },
  {
    openclawName: 'pra_research_resume',
    coreToolName: 'research.resume',
    label: 'Resume Paused Research Task',
    description: 'Resume a paused task after confirming no reconciling external attempts remain and budget/deadline allow continuation.',
    optional: true,
    requiresWriteControl: true,
    executionMode: 'sequential',
    parameters: writeToolParams('ResumeResearchTaskPayload (task_id, reason?).'),
  },
  {
    openclawName: 'pra_research_cancel',
    coreToolName: 'research.cancel',
    label: 'Cancel Research Task',
    description: 'Cancel an active research task, advance control_revision and lease_generation, and abort in-flight operations.',
    optional: true,
    requiresWriteControl: true,
    executionMode: 'sequential',
    parameters: writeToolParams('CancelResearchTaskPayload (task_id, reason?).'),
  },
  {
    openclawName: 'pra_operation_inspect',
    coreToolName: 'operation.inspect',
    label: 'Inspect Operation Status',
    description: 'Inspect the truthful six-state lifecycle of an accepted operation without conflating accepted with completed.',
    optional: false,
    requiresWriteControl: false,
    executionMode: 'sequential',
    catalogMode: 'direct-only',
    parameters: readToolParams('InspectOperationPayload (operation_id).'),
  },
];

const SPOOF_KEYS = new Set(['project_id', 'principal_id', 'principal_kind', 'grants', 'policy_epoch']);

/**
 * 拆解 OpenClaw 工具入参为 `{ control?, payload }`：
 *   - 写命令必须携带对象形式的 `control` 与 `payload`；
 *   - 若调用方在顶层夹带了任何可信上下文字段，则原样透传进 `payload`，交由 `ResearchCoreHostBridge`
 *     统一拒返 `context_spoofing_rejected` 并落入工具调用审计账本。
 */
export function splitOpenClawToolArgs(
  rawArgs: unknown,
  spec: PraOpenClawToolSpec,
): { control?: WriteControl; payload: Record<string, unknown> } {
  if (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `${spec.openclawName} 参数必须是普通 JSON 对象`, {
      details: { reason: 'invalid_tool_arguments', tool_name: spec.openclawName },
    });
  }
  const args = rawArgs as Record<string, unknown>;

  // 透传顶层伪造字段到 payload，确保由 ResearchCoreHostBridge 统一记账并拦截
  const topSpoof: Record<string, unknown> = {};
  for (const key of Object.keys(args)) {
    if (SPOOF_KEYS.has(key)) {
      topSpoof[key] = args[key];
    }
  }

  const rawPayload = args.payload;
  const payloadObj: Record<string, unknown> =
    typeof rawPayload === 'object' && rawPayload !== null && !Array.isArray(rawPayload)
      ? { ...(rawPayload as Record<string, unknown>), ...topSpoof }
      : Object.keys(topSpoof).length > 0
        ? topSpoof
        : (() => {
            throw new ResearchCoreError(VALIDATION_BLOCKED, `${spec.openclawName} 缺少对象字段 payload`, {
              details: { reason: 'missing_payload', tool_name: spec.openclawName },
            });
          })();

  if (!spec.requiresWriteControl) {
    return { payload: payloadObj };
  }

  const rawControl = args.control;
  if (typeof rawControl !== 'object' || rawControl === null || Array.isArray(rawControl)) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      `${spec.openclawName} 写命令必须提供 control.idempotency_key`,
      { details: { reason: 'missing_write_control', tool_name: spec.openclawName } },
    );
  }
  return {
    control: rawControl as WriteControl,
    payload: payloadObj,
  };
}
