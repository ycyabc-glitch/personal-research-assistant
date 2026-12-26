// 报告树与引用清单（v0.2 §6.1 / §6.2，docs/contracts/report-nodes.md）。
// D05：报告先生成受约束的结构树，再渲染；Writer 输入是 sealed 快照，
// 输出 ReportTree，不直接交付任意 Markdown。
//
// validateReportTree（§6.1 节点表 / §6.3 V0-V1）执行结构检查并产出 ValidationFinding[]
// （§6.5：code/layer/severity/target_type/target_revision_id/message/repair_action/evidence_refs）：
//   - 快照必须已 sealed（D06）；tree.snapshot_id 必须一致——这些是运行前提，
//     不满足直接抛 VALIDATION_BLOCKED（reason 区分）；
//   - 其余按节点产出 findings：结构类 severity='blocks_delivery'（§6.3：V0/V1 硬阻断，
//     不能降级为警告），repair_action 按 §6.5 受限枚举映射（映射表见各 finding 的注释）；
//   - 注：正文语义扫描（标题/摘要/表注/过渡句是否夹带事实）属 V2 语义层（A16），
//     本模块只做结构检查，不保证发现一切遗漏（§6.1）。
//
// buildCitationManifest（§6.2）：CitationManifest 由系统生成，将报告局部引用编号映射到
// claim_revision、EvidenceLinkRevision、EvidenceAnchor、资料版本（来自锚点）；
// 编号属于报告修订，不作为全局身份。按节点顺序确定性编号；同 claim 多节点合并 entry。
//
// composeReportRevision（§6.2）：tree_hash / citation_manifest_hash 以 canonical+stableHash 计算；
// 返回 delivery_status='draft' 的 ReportRevision（验证与交付记录由后续流程登记）。
//
// 全部为纯函数：不修改入参、不访问数据库/文件/网络。

import { ResearchCoreError, VALIDATION_BLOCKED } from './errors.ts';
import type {
  ClaimDependency,
  ClaimRevision,
  CitationDisplayPosition,
  CitationEntry,
  CitationManifest,
  EvidenceAnchor,
  EvidenceLinkRevision,
  ReportNode,
  ReportRevision,
  ReportTree,
  ResearchSnapshot,
  ReviewLevel,
  TableCell,
  TableColumn,
  ValidationFinding,
} from './types.ts';
import { stableHash } from './canonical.ts';

// ---------------------------------------------------------------------------
// ReportTree 严格运行时 Schema 校验（contracts/schemas/report-tree.schema.json）
// ---------------------------------------------------------------------------

function assertPlainJsonObject(
  value: unknown,
  allowedKeys: readonly string[],
  contextName: string,
): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName} 必须是普通 JSON 对象`, {
      details: { reason: 'schema_validation_failed', context: contextName },
    });
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName} 必须是普通 JSON 对象`, {
      details: { reason: 'schema_validation_failed', context: contextName },
    });
  }
  const rec = value as Record<string, unknown>;
  const allowed = new Set<string>(allowedKeys);
  for (const key of Object.keys(rec)) {
    if (!allowed.has(key)) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        `${contextName} 包含未声明字段 '${key}'（additionalProperties: false）`,
        {
          details: { reason: 'schema_validation_failed', context: contextName, field: key },
        },
      );
    }
  }
  return rec;
}

function assertNonEmptyStringField(
  value: unknown,
  field: string,
  contextName: string,
): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName}.${field} 必须是非空字符串`, {
      details: { reason: 'schema_validation_failed', context: contextName, field },
    });
  }
  return value;
}

function assertUniqueNonEmptyStringArrayField(
  value: unknown,
  field: string,
  contextName: string,
  minItems: number,
): string[] {
  if (!Array.isArray(value) || value.length < minItems) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      `${contextName}.${field} 必须是至少含 ${minItems} 项的非空字符串数组`,
      {
        details: { reason: 'schema_validation_failed', context: contextName, field },
      },
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) {
      throw new ResearchCoreError(
        VALIDATION_BLOCKED,
        `${contextName}.${field} 仅允许非空字符串`,
        {
          details: { reason: 'schema_validation_failed', context: contextName, field },
        },
      );
    }
    if (seen.has(item)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `${contextName}.${field} 不允许重复项`, {
        details: { reason: 'schema_validation_failed', context: contextName, field },
      });
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

/**
 * 严格按 contracts/schemas/report-tree.schema.json 校验 ReportTree 运行时结构
 * （additionalProperties: false、nodes.minItems=1、8 类节点白名单与唯一字符串数组）。
 * 返回规范化拷贝（不修改入参）；任一结构错误抛 VALIDATION_BLOCKED(schema_validation_failed)。
 */
export function validateReportTreeSchema(raw: unknown): ReportTree {
  const root = assertPlainJsonObject(raw, ['schema_version', 'snapshot_id', 'nodes'], 'report_tree');
  if (root.schema_version !== '1.0') {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      `不支持的 report_tree.schema_version：${String(root.schema_version)}`,
      {
        details: { reason: 'unsupported_schema_version', schema_version: root.schema_version },
      },
    );
  }
  const snapshotId = assertNonEmptyStringField(root.snapshot_id, 'snapshot_id', 'report_tree');
  if (!Array.isArray(root.nodes) || root.nodes.length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'report_tree.nodes 必须是非空数组', {
      details: { reason: 'schema_validation_failed', context: 'report_tree', field: 'nodes' },
    });
  }

  const nodes: ReportNode[] = [];
  for (let i = 0; i < root.nodes.length; i += 1) {
    const rawNode = root.nodes[i];
    const ctx = `report_tree.nodes[${i}]`;
    if (rawNode === null || typeof rawNode !== 'object' || Array.isArray(rawNode)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, `${ctx} 必须是普通 JSON 对象`, {
        details: { reason: 'schema_validation_failed', context: ctx },
      });
    }
    const type = (rawNode as Record<string, unknown>).type;
    switch (type) {
      case 'heading': {
        const rec = assertPlainJsonObject(rawNode, ['node_id', 'type', 'text'], ctx);
        nodes.push({
          node_id: assertNonEmptyStringField(rec.node_id, 'node_id', ctx),
          type: 'heading',
          text: assertNonEmptyStringField(rec.text, 'text', ctx),
        });
        break;
      }
      case 'connective': {
        const rec = assertPlainJsonObject(rawNode, ['node_id', 'type', 'text'], ctx);
        nodes.push({
          node_id: assertNonEmptyStringField(rec.node_id, 'node_id', ctx),
          type: 'connective',
          text: assertNonEmptyStringField(rec.text, 'text', ctx),
        });
        break;
      }
      case 'fact': {
        const rec = assertPlainJsonObject(
          rawNode,
          ['node_id', 'type', 'claim_revision_id', 'evidence_link_revision_ids'],
          ctx,
        );
        nodes.push({
          node_id: assertNonEmptyStringField(rec.node_id, 'node_id', ctx),
          type: 'fact',
          claim_revision_id: assertNonEmptyStringField(rec.claim_revision_id, 'claim_revision_id', ctx),
          evidence_link_revision_ids: assertUniqueNonEmptyStringArrayField(
            rec.evidence_link_revision_ids,
            'evidence_link_revision_ids',
            ctx,
            1,
          ),
        });
        break;
      }
      case 'inference': {
        const rec = assertPlainJsonObject(
          rawNode,
          ['node_id', 'type', 'claim_revision_id', 'dependency_ids'],
          ctx,
        );
        nodes.push({
          node_id: assertNonEmptyStringField(rec.node_id, 'node_id', ctx),
          type: 'inference',
          claim_revision_id: assertNonEmptyStringField(rec.claim_revision_id, 'claim_revision_id', ctx),
          dependency_ids: assertUniqueNonEmptyStringArrayField(
            rec.dependency_ids,
            'dependency_ids',
            ctx,
            1,
          ),
        });
        break;
      }
      case 'recommendation': {
        const rec = assertPlainJsonObject(rawNode, ['node_id', 'type', 'claim_revision_id'], ctx);
        nodes.push({
          node_id: assertNonEmptyStringField(rec.node_id, 'node_id', ctx),
          type: 'recommendation',
          claim_revision_id: assertNonEmptyStringField(rec.claim_revision_id, 'claim_revision_id', ctx),
        });
        break;
      }
      case 'conflict': {
        const rec = assertPlainJsonObject(
          rawNode,
          ['node_id', 'type', 'claim_revision_ids', 'evidence_link_revision_ids'],
          ctx,
        );
        nodes.push({
          node_id: assertNonEmptyStringField(rec.node_id, 'node_id', ctx),
          type: 'conflict',
          claim_revision_ids: assertUniqueNonEmptyStringArrayField(
            rec.claim_revision_ids,
            'claim_revision_ids',
            ctx,
            1,
          ),
          evidence_link_revision_ids: assertUniqueNonEmptyStringArrayField(
            rec.evidence_link_revision_ids,
            'evidence_link_revision_ids',
            ctx,
            1,
          ),
        });
        break;
      }
      case 'gap': {
        const rec = assertPlainJsonObject(rawNode, ['node_id', 'type', 'question_id', 'reason'], ctx);
        nodes.push({
          node_id: assertNonEmptyStringField(rec.node_id, 'node_id', ctx),
          type: 'gap',
          question_id: assertNonEmptyStringField(rec.question_id, 'question_id', ctx),
          reason: assertNonEmptyStringField(rec.reason, 'reason', ctx),
        });
        break;
      }
      case 'table': {
        const rec = assertPlainJsonObject(
          rawNode,
          ['node_id', 'type', 'caption', 'columns', 'rows'],
          ctx,
        );
        const nodeId = assertNonEmptyStringField(rec.node_id, 'node_id', ctx);
        const caption =
          rec.caption !== undefined
            ? assertNonEmptyStringField(rec.caption, 'caption', ctx)
            : undefined;
        if (!Array.isArray(rec.columns) || rec.columns.length === 0) {
          throw new ResearchCoreError(VALIDATION_BLOCKED, `${ctx}.columns 必须是非空数组`, {
            details: { reason: 'schema_validation_failed', context: ctx, field: 'columns' },
          });
        }
        const columns: TableColumn[] = rec.columns.map((rawCol, cIdx) => {
          const colCtx = `${ctx}.columns[${cIdx}]`;
          const colRec = assertPlainJsonObject(rawCol, ['key', 'label', 'unit'], colCtx);
          return {
            key: assertNonEmptyStringField(colRec.key, 'key', colCtx),
            label: assertNonEmptyStringField(colRec.label, 'label', colCtx),
            ...(colRec.unit !== undefined
              ? { unit: assertNonEmptyStringField(colRec.unit, 'unit', colCtx) }
              : {}),
          };
        });
        if (!Array.isArray(rec.rows)) {
          throw new ResearchCoreError(VALIDATION_BLOCKED, `${ctx}.rows 必须是数组`, {
            details: { reason: 'schema_validation_failed', context: ctx, field: 'rows' },
          });
        }
        const rows: TableCell[][] = rec.rows.map((rawRow, rIdx) => {
          const rowCtx = `${ctx}.rows[${rIdx}]`;
          if (!Array.isArray(rawRow)) {
            throw new ResearchCoreError(VALIDATION_BLOCKED, `${rowCtx} 必须是单元格数组`, {
              details: { reason: 'schema_validation_failed', context: rowCtx },
            });
          }
          return rawRow.map((rawCell, cellIdx) => {
            const cellCtx = `${rowCtx}[${cellIdx}]`;
            const cellRec = assertPlainJsonObject(
              rawCell,
              ['key', 'value', 'claim_revision_id', 'evidence_link_revision_ids'],
              cellCtx,
            );
            const key = assertNonEmptyStringField(cellRec.key, 'key', cellCtx);
            if (typeof cellRec.value !== 'string') {
              throw new ResearchCoreError(VALIDATION_BLOCKED, `${cellCtx}.value 必须是字符串`, {
                details: { reason: 'schema_validation_failed', context: cellCtx, field: 'value' },
              });
            }
            const claimRevisionId =
              cellRec.claim_revision_id !== undefined
                ? assertNonEmptyStringField(cellRec.claim_revision_id, 'claim_revision_id', cellCtx)
                : undefined;
            const evidenceLinkIds =
              cellRec.evidence_link_revision_ids !== undefined
                ? assertUniqueNonEmptyStringArrayField(
                    cellRec.evidence_link_revision_ids,
                    'evidence_link_revision_ids',
                    cellCtx,
                    0,
                  )
                : undefined;
            return {
              key,
              value: cellRec.value,
              ...(claimRevisionId !== undefined ? { claim_revision_id: claimRevisionId } : {}),
              ...(evidenceLinkIds !== undefined
                ? { evidence_link_revision_ids: evidenceLinkIds }
                : {}),
            };
          });
        });
        nodes.push({
          node_id: nodeId,
          type: 'table',
          ...(caption !== undefined ? { caption } : {}),
          columns,
          rows,
        });
        break;
      }
      default: {
        throw new ResearchCoreError(VALIDATION_BLOCKED, `${ctx}.type 不在允许的 8 类节点枚举内`, {
          details: { reason: 'schema_validation_failed', context: ctx, field: 'type' },
        });
      }
    }
  }

  return {
    schema_version: '1.0',
    snapshot_id: snapshotId,
    nodes,
  };
}

// ---------------------------------------------------------------------------
// 验证索引（由调用方从存储层/sealed 快照构建；结构与 SnapshotRegistry 的对应子集兼容）
// ---------------------------------------------------------------------------

/** validateReportTree / buildCitationManifest 所需的只读索引（内容来自 sealed 快照）。 */
export interface ReportIndex {
  claims_by_id: ReadonlyMap<string, ClaimRevision>;
  evidence_links_by_id: ReadonlyMap<string, EvidenceLinkRevision>;
  anchors_by_id: ReadonlyMap<string, EvidenceAnchor>;
  claim_dependencies_by_id: ReadonlyMap<string, ClaimDependency>;
}

/**
 * 结构检查的 finding 组装。severity 一律 'blocks_delivery'（§6.3：结构类检查失败
 * 硬阻断交付，不能通过降低 severity 变成可忽略警告）。
 * repair_action 映射（§6.5 受限枚举）：
 *   - INVALID_NODE_REF / DUPLICATE_NODE_ID / INVALID_NODE_SHAPE / TABLE_COLUMN_INVALID /
 *     DANGLING_DEPENDENCY（依赖 id 不存在）→ 'rerender'（结构树必须对照 sealed 快照重新生成）
 *     或 'revise_claim'（引用的结论修订需先正确登记/修订）；
 *   - MISSING_CLAIM_LINK / TABLE_CELL_UNBOUND → 'add_evidence'（补齐证据关系）；
 *   - GAP_INVALID → 'mark_gap'（按缺口规范呈现）；
 *   - CONFLICT_INVALID → 'show_conflict'（按分歧呈现规范修正节点）。
 */
function structuralFinding(
  code: string,
  layer: ValidationFinding['layer'],
  targetType: string,
  targetRevisionId: string,
  message: string,
  repairAction: ValidationFinding['repair_action'],
  evidenceRefs: readonly string[],
): ValidationFinding {
  return {
    code,
    layer,
    severity: 'blocks_delivery',
    target_type: targetType,
    target_revision_id: targetRevisionId,
    message,
    repair_action: repairAction,
    evidence_refs: [...evidenceRefs],
  };
}

/** heading/connective 按类型不允许出现的事实承载字段（§6.1：结构元数据不承载未经登记的事实）。 */
const FACT_CARRYING_FIELDS: readonly string[] = [
  'claim_revision_id',
  'claim_revision_ids',
  'evidence_link_revision_ids',
  'dependency_ids',
  'question_id',
  'columns',
  'rows',
];

/** 校验 fact/recommendation/inference/conflict 引用的结论修订存在；返回该结论修订或 null。 */
function requireClaimReference(
  claimRevisionId: string,
  nodeId: string,
  index: ReportIndex,
  findings: ValidationFinding[],
  evidenceRefs: readonly string[] = [],
): ClaimRevision | null {
  const claim = index.claims_by_id.get(claimRevisionId);
  if (claim === undefined) {
    findings.push(
      structuralFinding(
        'INVALID_NODE_REF',
        'V0',
        'claim_revision',
        claimRevisionId,
        `节点 ${nodeId} 引用的结论修订未登记在快照中`,
        'revise_claim',
        [...evidenceRefs, nodeId],
      ),
    );
    return null;
  }
  return claim;
}

/**
 * 校验报告树（§6.1 / §6.3 V0-V1 / report-nodes.md §1 / N02 §9.4 ConflictNode 双形态）。
 * 运行前提（不满足抛 VALIDATION_BLOCKED）：
 *   - snapshot.state === 'sealed'（reason='snapshot_not_sealed'，D06：报告绑定 sealed 快照）；
 *   - tree.snapshot_id === snapshot.snapshot_id（reason='snapshot_id_mismatch'）；
 *   - tree.schema_version === '1.0'（reason='unsupported_schema_version'）。
 * 逐节点检查（产出 findings，全部 severity='blocks_delivery'）：
 *   - node_id 唯一（DUPLICATE_NODE_ID，V0/rerender）；
 *   - fact：claim_revision_id ∈ 快照结论；evidence_link_revision_ids 非空、存在且属于该 claim；
 *   - inference：claim_revision_id ∈ 快照；dependency_ids 非空、存在且 child 为该 claim；
 *   - recommendation：claim_revision_id ∈ 快照；
 *   - conflict（N02 §9.4 双形态）：
 *     * 形态 1（跨结论对立）：≥2 条不同结论修订且 evidence_link_revision_ids 非空、全部属于所列结论；
 *     * 形态 2（单结论正反冲突）：1 条在快照中 epistemic_status==='disputed' 的结论修订，且
 *       evidence_link_revision_ids 至少包含 1 条 supports 与 1 条 contradicts（均属于该结论）；
 *     * 不满足任一形态 → CONFLICT_INVALID（V2/blocks_delivery/show_conflict）；
 *   - gap：question_id ∈ 快照 question_ids 且 reason 非空；
 *   - table：列 key 唯一、单元列 key 有效；承载事实的单元必须绑定结论修订且其 evidence links 属于该结论；
 *   - heading/connective：不得携带事实承载字段（INVALID_NODE_SHAPE，V0/rerender）。
 */
export function validateReportTree(
  tree: ReportTree,
  snapshot: ResearchSnapshot,
  index: ReportIndex,
): ValidationFinding[] {
  if (snapshot.state !== 'sealed') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告树校验要求快照已 sealed（D06）', {
      details: { reason: 'snapshot_not_sealed', snapshot_id: snapshot.snapshot_id },
    });
  }
  if (tree.snapshot_id !== snapshot.snapshot_id) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告树绑定的快照与给定快照不一致', {
      details: {
        reason: 'snapshot_id_mismatch',
        tree_snapshot_id: tree.snapshot_id,
        snapshot_id: snapshot.snapshot_id,
      },
    });
  }
  if (tree.schema_version !== '1.0') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `不支持的报告树 schema_version：${String(tree.schema_version)}`, {
      details: { reason: 'unsupported_schema_version', schema_version: tree.schema_version },
    });
  }

  const findings: ValidationFinding[] = [];
  const seenNodeIds = new Set<string>();

  for (const node of tree.nodes) {
    // node_id 唯一（§6.1 结构树的最基本约束）。
    if (seenNodeIds.has(node.node_id)) {
      findings.push(
        structuralFinding(
          'DUPLICATE_NODE_ID',
          'V0',
          'report_node',
          node.node_id,
          `节点 id 重复：${node.node_id}`,
          'rerender',
          [node.node_id],
        ),
      );
    } else {
      seenNodeIds.add(node.node_id);
    }

    switch (node.type) {
      case 'fact': {
        requireClaimReference(node.claim_revision_id, node.node_id, index, findings);
        if (node.evidence_link_revision_ids.length === 0) {
          findings.push(
            structuralFinding(
              'MISSING_CLAIM_LINK',
              'V1',
              'report_node',
              node.node_id,
              `fact 节点 ${node.node_id} 没有引用任何证据关系修订`,
              'add_evidence',
              [node.node_id],
            ),
          );
        }
        for (const linkId of node.evidence_link_revision_ids) {
          const link = index.evidence_links_by_id.get(linkId);
          if (link === undefined) {
            findings.push(
              structuralFinding(
                'MISSING_CLAIM_LINK',
                'V1',
                'evidence_link_revision',
                linkId,
                `fact 节点 ${node.node_id} 引用的证据关系修订未登记在快照中`,
                'add_evidence',
                [node.node_id, linkId],
              ),
            );
          } else if (link.claim_revision_id !== node.claim_revision_id) {
            findings.push(
              structuralFinding(
                'MISSING_CLAIM_LINK',
                'V1',
                'evidence_link_revision',
                linkId,
                `fact 节点 ${node.node_id} 引用的证据关系修订不属于其结论修订`,
                'add_evidence',
                [node.node_id, linkId],
              ),
            );
          }
        }
        break;
      }
      case 'inference': {
        requireClaimReference(node.claim_revision_id, node.node_id, index, findings);
        if (node.dependency_ids.length === 0) {
          findings.push(
            structuralFinding(
              'DANGLING_DEPENDENCY',
              'V0',
              'report_node',
              node.node_id,
              `inference 节点 ${node.node_id} 没有引用任何前提依赖（§4.4：推断必须能回到前提结论）`,
              'revise_claim',
              [node.node_id],
            ),
          );
        }
        for (const dependencyId of node.dependency_ids) {
          const dependency = index.claim_dependencies_by_id.get(dependencyId);
          if (dependency === undefined) {
            findings.push(
              structuralFinding(
                'DANGLING_DEPENDENCY',
                'V0',
                'claim_dependency',
                dependencyId,
                `inference 节点 ${node.node_id} 引用的前提依赖未登记在快照中`,
                'rerender',
                [node.node_id, dependencyId],
              ),
            );
          } else if (dependency.child_claim_revision_id !== node.claim_revision_id) {
            findings.push(
              structuralFinding(
                'DANGLING_DEPENDENCY',
                'V0',
                'claim_dependency',
                dependencyId,
                `inference 节点 ${node.node_id} 引用的前提依赖不指向该结论修订（依赖 child 端应为推断本身）`,
                'revise_claim',
                [node.node_id, dependencyId],
              ),
            );
          }
        }
        break;
      }
      case 'recommendation': {
        requireClaimReference(node.claim_revision_id, node.node_id, index, findings);
        break;
      }
      case 'conflict': {
        const distinctClaims = new Set(node.claim_revision_ids);
        const resolvedClaims: ClaimRevision[] = [];
        for (const claimRevisionId of node.claim_revision_ids) {
          const claim = requireClaimReference(claimRevisionId, node.node_id, index, findings);
          if (claim !== null) {
            resolvedClaims.push(claim);
          }
        }
        if (node.evidence_link_revision_ids.length === 0) {
          findings.push(
            structuralFinding(
              'MISSING_CLAIM_LINK',
              'V1',
              'report_node',
              node.node_id,
              `conflict 节点 ${node.node_id} 没有引用任何证据关系修订`,
              'add_evidence',
              [node.node_id],
            ),
          );
        }
        const ownedLinks: EvidenceLinkRevision[] = [];
        for (const linkId of node.evidence_link_revision_ids) {
          const link = index.evidence_links_by_id.get(linkId);
          if (link === undefined) {
            findings.push(
              structuralFinding(
                'MISSING_CLAIM_LINK',
                'V1',
                'evidence_link_revision',
                linkId,
                `conflict 节点 ${node.node_id} 引用的证据关系修订未登记在快照中`,
                'add_evidence',
                [node.node_id, linkId],
              ),
            );
          } else if (!node.claim_revision_ids.includes(link.claim_revision_id)) {
            findings.push(
              structuralFinding(
                'MISSING_CLAIM_LINK',
                'V1',
                'evidence_link_revision',
                linkId,
                `conflict 节点 ${node.node_id} 引用的证据关系修订不属于其列出的结论`,
                'add_evidence',
                [node.node_id, linkId],
              ),
            );
          } else {
            ownedLinks.push(link);
          }
        }

        // N02 §9.4 双形态规则：
        //   形态 1：≥2 条不同结论修订；
        //   形态 2：1 条 epistemic_status==='disputed' 的结论修订，且同时包含 ≥1 supports 与 ≥1 contradicts 链接。
        if (distinctClaims.size === 0) {
          findings.push(
            structuralFinding(
              'CONFLICT_INVALID',
              'V2',
              'report_node',
              node.node_id,
              `conflict 节点 ${node.node_id} 未列出任何结论修订（N02 §9.4）`,
              'show_conflict',
              [node.node_id],
            ),
          );
        } else if (distinctClaims.size === 1) {
          const soleClaimId = [...distinctClaims][0];
          const soleClaim = resolvedClaims.find((c) => c.claim_revision_id === soleClaimId);
          const hasSupports = ownedLinks.some(
            (link) => link.claim_revision_id === soleClaimId && link.relation === 'supports',
          );
          const hasContradicts = ownedLinks.some(
            (link) => link.claim_revision_id === soleClaimId && link.relation === 'contradicts',
          );
          const validSingleDisputedForm =
            soleClaim !== undefined &&
            soleClaim.epistemic_status === 'disputed' &&
            hasSupports &&
            hasContradicts;
          if (!validSingleDisputedForm) {
            findings.push(
              structuralFinding(
                'CONFLICT_INVALID',
                'V2',
                'report_node',
                node.node_id,
                `conflict 节点 ${node.node_id} 须包含 ≥2 条不同结论，或包含 1 条 disputed 结论并同时给出 supports 与 contradicts 证据链接（N02 §9.4）`,
                'show_conflict',
                [node.node_id, soleClaimId],
              ),
            );
          }
        }
        break;
      }
      case 'gap': {
        if (!snapshot.question_ids.includes(node.question_id)) {
          findings.push(
            structuralFinding(
              'GAP_INVALID',
              'V0',
              'question',
              node.question_id,
              `gap 节点 ${node.node_id} 引用的子问题不在快照问题清单内`,
              'mark_gap',
              [node.node_id],
            ),
          );
        }
        if (typeof node.reason !== 'string' || node.reason.trim().length === 0) {
          findings.push(
            structuralFinding(
              'GAP_INVALID',
              'V3',
              'report_node',
              node.node_id,
              `gap 节点 ${node.node_id} 缺少缺口原因（§6.1：gap 必须写明缺口）`,
              'mark_gap',
              [node.node_id],
            ),
          );
        }
        break;
      }
      case 'table': {
        const columnKeys = new Set<string>();
        for (const column of node.columns) {
          if (columnKeys.has(column.key)) {
            findings.push(
              structuralFinding(
                'TABLE_COLUMN_INVALID',
                'V0',
                'table_column',
                column.key,
                `table 节点 ${node.node_id} 的列 key 重复：${column.key}`,
                'rerender',
                [node.node_id],
              ),
            );
          }
          columnKeys.add(column.key);
        }
        for (let rowIndex = 0; rowIndex < node.rows.length; rowIndex += 1) {
          const row = node.rows[rowIndex];
          for (const cell of row) {
            if (!columnKeys.has(cell.key)) {
              findings.push(
                structuralFinding(
                  'TABLE_COLUMN_INVALID',
                  'V0',
                  'table_column',
                  cell.key,
                  `table 节点 ${node.node_id} 第 ${rowIndex} 行单元引用了未声明的列 key：${cell.key}`,
                  'rerender',
                  [node.node_id, cell.key],
                ),
              );
            }
            // 承载事实的单元（声明了证据引用）必须绑定结论修订（§6.1 表格行）。
            if (
              cell.claim_revision_id === undefined &&
              cell.evidence_link_revision_ids !== undefined &&
              cell.evidence_link_revision_ids.length > 0
            ) {
              findings.push(
                structuralFinding(
                  'TABLE_CELL_UNBOUND',
                  'V1',
                  'table_cell',
                  `${node.node_id}[${rowIndex}].${cell.key}`,
                  `table 节点 ${node.node_id} 第 ${rowIndex} 行单元 ${cell.key} 声明了证据但未绑定结论修订`,
                  'add_evidence',
                  [node.node_id, cell.key],
                ),
              );
            }
            if (cell.claim_revision_id !== undefined) {
              requireClaimReference(cell.claim_revision_id, `${node.node_id}[${rowIndex}].${cell.key}`, index, findings, [
                node.node_id,
                cell.key,
              ]);
              for (const linkId of cell.evidence_link_revision_ids ?? []) {
                const link = index.evidence_links_by_id.get(linkId);
                if (link === undefined) {
                  findings.push(
                    structuralFinding(
                      'MISSING_CLAIM_LINK',
                      'V1',
                      'evidence_link_revision',
                      linkId,
                      `table 节点 ${node.node_id} 单元 ${cell.key} 引用的证据关系修订未登记在快照中`,
                      'add_evidence',
                      [node.node_id, cell.key, linkId],
                    ),
                  );
                } else if (link.claim_revision_id !== cell.claim_revision_id) {
                  findings.push(
                    structuralFinding(
                      'MISSING_CLAIM_LINK',
                      'V1',
                      'evidence_link_revision',
                      linkId,
                      `table 节点 ${node.node_id} 单元 ${cell.key} 引用的证据关系修订不属于其绑定的结论`,
                      'add_evidence',
                      [node.node_id, cell.key, linkId],
                    ),
                  );
                }
              }
            }
          }
        }
        break;
      }
      case 'heading':
      case 'connective': {
        // 结构元数据不承载未经登记的事实（§6.1）。注意：正文语义扫描（标题/摘要/
        // 表注/过渡句是否夹带新事实）属 V2 语义层（A16），结构检查不保证发现一切遗漏。
        const record = node as unknown as Record<string, unknown>;
        const forbidden = FACT_CARRYING_FIELDS.filter((field) => record[field] !== undefined);
        if (forbidden.length > 0) {
          findings.push(
            structuralFinding(
              'INVALID_NODE_SHAPE',
              'V0',
              'report_node',
              node.node_id,
              `${node.type} 节点 ${node.node_id} 携带事实承载字段：${forbidden.join(', ')}`,
              'rerender',
              [node.node_id],
            ),
          );
        }
        break;
      }
      default: {
        // 未知节点类型：类型层已约束 ReportNode 联合；运行期 JSON 输入需在此拒绝。
        findings.push(
          structuralFinding(
            'INVALID_NODE_SHAPE',
            'V0',
            'report_node',
            (node as { node_id?: string }).node_id ?? '',
            `未知节点类型：${String((node as { type?: string }).type)}`,
            'rerender',
            [],
          ),
        );
        break;
      }
    }
  }

  return findings;
}

// ---------------------------------------------------------------------------
// CitationManifest（§6.2）
// ---------------------------------------------------------------------------

/**
 * 生成引用清单（§6.2：CitationManifest 由系统生成）。
 *   - 按节点顺序遍历；fact/inference/recommendation/conflict/table（承载事实单元）引用的
 *     结论修订按首次出现顺序确定性编号（从 1 开始）；
 *   - 同一 claim 在多个节点出现时合并 entry：evidence_link_revision_ids / anchor_ids
 *     按出现顺序去重合并，source_version_ids 由锚点经 index.anchors_by_id 解析后同样合并；
 *   - 同步记录确定性 display_positions（node_id + 局部引用标签，对应 citation-manifest.schema.json）；
 *   - 编号属于报告修订，不作为全局身份（§6.2）。
 * 前提：树已通过 validateReportTree。引用了索引中不存在的 claim/link/anchor 时
 * 抛 VALIDATION_BLOCKED（reason='claim_not_in_index' / 'link_not_in_index' / 'anchor_not_in_index'）。
 */
export function buildCitationManifest(
  tree: ReportTree,
  reportRevisionId: string,
  index: ReportIndex,
): CitationManifest {
  if (typeof reportRevisionId !== 'string' || reportRevisionId.length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '引用清单缺少 report_revision_id', {
      details: { reason: 'report_revision_id_required' },
    });
  }

  const entryByClaim = new Map<string, CitationEntry>();
  const entries: CitationEntry[] = [];

  const ensureEntry = (claimRevisionId: string): CitationEntry => {
    if (!index.claims_by_id.has(claimRevisionId)) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '结论修订不在索引中，无法生成引用清单', {
        details: { reason: 'claim_not_in_index', claim_revision_id: claimRevisionId },
      });
    }
    let entry = entryByClaim.get(claimRevisionId);
    if (entry === undefined) {
      entry = {
        number: entries.length + 1,
        claim_revision_id: claimRevisionId,
        evidence_link_revision_ids: [],
        anchor_ids: [],
        source_version_ids: [],
        display_positions: [],
      };
      entryByClaim.set(claimRevisionId, entry);
      entries.push(entry);
    }
    return entry;
  };

  const recordPosition = (entry: CitationEntry, nodeId: string, anchorLabel?: string): void => {
    const positions = entry.display_positions ?? [];
    const label = anchorLabel ?? `[${entry.number}]`;
    const exists = positions.some((p) => p.node_id === nodeId && p.anchor_label === label);
    if (!exists) {
      const pos: CitationDisplayPosition = { node_id: nodeId, anchor_label: label };
      positions.push(pos);
      entry.display_positions = positions;
    }
  };

  const addLink = (entry: CitationEntry, linkId: string): void => {
    if (entry.evidence_link_revision_ids.includes(linkId)) {
      return;
    }
    const link = index.evidence_links_by_id.get(linkId);
    if (link === undefined) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '证据关系修订不在索引中，无法生成引用清单', {
        details: {
          reason: 'link_not_in_index',
          evidence_link_revision_id: linkId,
        },
      });
    }
    entry.evidence_link_revision_ids.push(linkId);
    for (const anchorId of link.anchor_ids) {
      if (entry.anchor_ids.includes(anchorId)) {
        continue;
      }
      const anchor = index.anchors_by_id.get(anchorId);
      if (anchor === undefined) {
        throw new ResearchCoreError(VALIDATION_BLOCKED, '锚点不在索引中，无法生成引用清单', {
          details: { reason: 'anchor_not_in_index', anchor_id: anchorId },
        });
      }
      entry.anchor_ids.push(anchorId);
      if (!entry.source_version_ids.includes(anchor.source_version_id)) {
        entry.source_version_ids.push(anchor.source_version_id);
      }
    }
  };

  for (const node of tree.nodes) {
    switch (node.type) {
      case 'fact': {
        const entry = ensureEntry(node.claim_revision_id);
        recordPosition(entry, node.node_id);
        for (const linkId of node.evidence_link_revision_ids) {
          addLink(entry, linkId);
        }
        break;
      }
      case 'inference':
      case 'recommendation': {
        const entry = ensureEntry(node.claim_revision_id);
        recordPosition(entry, node.node_id);
        break;
      }
      case 'conflict': {
        for (const claimRevisionId of node.claim_revision_ids) {
          const entry = ensureEntry(claimRevisionId);
          recordPosition(entry, node.node_id);
        }
        for (const linkId of node.evidence_link_revision_ids) {
          const link = index.evidence_links_by_id.get(linkId);
          if (link === undefined) {
            throw new ResearchCoreError(VALIDATION_BLOCKED, '证据关系修订不在索引中，无法生成引用清单', {
              details: { reason: 'link_not_in_index', evidence_link_revision_id: linkId },
            });
          }
          addLink(ensureEntry(link.claim_revision_id), linkId);
        }
        break;
      }
      case 'table': {
        for (let rowIndex = 0; rowIndex < node.rows.length; rowIndex += 1) {
          const row = node.rows[rowIndex];
          for (const cell of row) {
            if (cell.claim_revision_id !== undefined) {
              const entry = ensureEntry(cell.claim_revision_id);
              recordPosition(entry, node.node_id, `[${entry.number}] (row ${rowIndex}, col ${cell.key})`);
              for (const linkId of cell.evidence_link_revision_ids ?? []) {
                addLink(entry, linkId);
              }
            }
          }
        }
        break;
      }
      case 'heading':
      case 'connective':
      case 'gap':
      default:
        break;
    }
  }

  return {
    schema_version: '1.0',
    report_revision_id: reportRevisionId,
    entries,
  };
}

// ---------------------------------------------------------------------------
// ReportRevision（§6.2 / D06）
// ---------------------------------------------------------------------------

/** composeReportRevision 的元数据：身份与政策字段由服务记录（§6.2 写入口径）。 */
export interface ReportRevisionMeta {
  report_revision_id: string;
  project_id: string;
  validation_policy_id: string;
  review_level: ReviewLevel;
}

/**
 * 组装报告修订（§6.2）：tree_hash / citation_manifest_hash 以 canonical+stableHash 计算
 * （相同内容、不同键插入顺序得到相同 hash）；delivery_status='draft'
 * （report.compose 完成后仍是 draft，§8.2）；artifact_hash / validation_run_id
 * 留待渲染与验证流程登记。
 */
export function composeReportRevision(
  tree: ReportTree,
  manifest: CitationManifest,
  meta: ReportRevisionMeta,
): ReportRevision {
  if (typeof meta.report_revision_id !== 'string' || meta.report_revision_id.length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告修订缺少 report_revision_id', {
      details: { reason: 'report_revision_id_required' },
    });
  }
  if (typeof meta.project_id !== 'string' || meta.project_id.length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告修订缺少 project_id', {
      details: { reason: 'project_id_required' },
    });
  }
  if (typeof meta.validation_policy_id !== 'string' || meta.validation_policy_id.length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告修订缺少 validation_policy_id', {
      details: { reason: 'validation_policy_required' },
    });
  }
  if (meta.review_level !== 'model_assisted' && meta.review_level !== 'human_reviewed_scoped') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, `review_level 取值非法：${String(meta.review_level)}`, {
      details: { reason: 'invalid_review_level' },
    });
  }
  if (typeof tree.snapshot_id !== 'string' || tree.snapshot_id.length === 0) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '报告树缺少 snapshot_id', {
      details: { reason: 'snapshot_id_required' },
    });
  }
  if (manifest.report_revision_id !== meta.report_revision_id) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '引用清单所属的报告修订与元数据不一致', {
      details: {
        reason: 'manifest_report_revision_mismatch',
        manifest_report_revision_id: manifest.report_revision_id,
        report_revision_id: meta.report_revision_id,
      },
    });
  }

  return {
    report_revision_id: meta.report_revision_id,
    project_id: meta.project_id,
    snapshot_id: tree.snapshot_id,
    tree_hash: stableHash(tree),
    citation_manifest_hash: stableHash(manifest),
    validation_policy_id: meta.validation_policy_id,
    delivery_status: 'draft',
    review_level: meta.review_level,
  };
}
