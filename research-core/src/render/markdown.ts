// N05 受约束 Markdown 渲染器与产物完整性核验（docs/contracts/report-nodes.md §1.2、
// docs/contracts/research-loop.md §6.2.6 / §8.1 V4、E02、E11）。
//
// 约束：
//   - 纯函数、确定性输出：同一 (ReportTree, CitationManifest, context) 永远产出逐字节一致的
//     UTF-8 Markdown（LF 换行），供 V4 与重启后重渲染核验 artifact_sha256；
//   - 仅依据已登记的 ClaimRevision / EvidenceAnchor / Dependency / Gap 渲染，绝不扩充事实措辞；
//   - 安全转义：全部文本转义 HTML 尖括号（<、>、&）与 Markdown 特殊字符（\、`、*、_、[、]、~、|、#），
//     保留原意并杜绝原始 HTML 执行、表格列破坏或伪造 [N] 引用编号（E11）。

import { createHash } from 'node:crypto';

import { ResearchCoreError, VALIDATION_BLOCKED } from '../errors.ts';
import type { ReportIndex } from '../report.ts';
import type {
  AnchorLocator,
  CitationManifest,
  ClaimScope,
  ReportTree,
} from '../types.ts';

/** 当前受约束 Markdown 渲染器构建标识（写入 report_payload.renderer_build 与 V4 核验）。 */
export const MARKDOWN_RENDERER_BUILD = 'md-renderer@1.0.0' as const;

/** 引用清单分节标题（固定锚定，便于 V1/V4 解析正文与引用区）。 */
export const CITATION_SECTION_HEADING = '## 引用清单' as const;

export interface SourceVersionRenderInfo {
  source_version_id: string;
  source_id: string;
  canonical_uri: string;
  version_label: string;
}

export interface MarkdownRenderContext {
  index: ReportIndex;
  report_revision_id: string;
  title?: string;
  report_template_id?: string;
  validation_policy_id?: string;
  questions_by_id?: ReadonlyMap<string, { text: string; is_key: boolean }>;
  source_versions_by_id?: ReadonlyMap<string, SourceVersionRenderInfo>;
  /** 可选独立来源链映射（evidence_link_revision_id → root chain id，用于 conflict 节点呈现 A12 计数）。 */
  link_source_chain_ids?: ReadonlyMap<string, string>;
}

export interface RenderedMarkdownArtifact {
  markdown: string;
  bytes: Uint8Array;
  sha256: string;
  renderer_build: string;
  rendered_citation_numbers: number[];
}

export interface MarkdownIntegrityIssue {
  code:
    | 'ARTIFACT_EMPTY'
    | 'ARTIFACT_TRUNCATED'
    | 'RAW_HTML_DETECTED'
    | 'MISSING_CITATION_SECTION'
    | 'MISSING_RENDERED_CITATION'
    | 'MISSING_MANIFEST_FOOTNOTE'
    | 'DANGLING_RENDERED_CITATION';
  message: string;
}

export interface MarkdownIntegrityResult {
  ok: boolean;
  issues: MarkdownIntegrityIssue[];
  body_citation_numbers: number[];
  footnote_citation_numbers: number[];
}

// ---------------------------------------------------------------------------
// 安全转义工具（E11：保留字面原意，杜绝原始 HTML 执行与引用/表格注入）
// ---------------------------------------------------------------------------

/** 规范化换行为 LF 并转义 HTML 与 Markdown 特殊字符，适用于多行或单行正文文本。 */
export function escapeMarkdownText(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n');
  let out = '';
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    switch (ch) {
      case '&':
        out += '&amp;';
        break;
      case '<':
        out += '&lt;';
        break;
      case '>':
        out += '&gt;';
        break;
      case '\\':
      case '`':
      case '*':
      case '_':
      case '[':
      case ']':
      case '~':
      case '|':
      case '#':
        out += `\\${ch}`;
        break;
      default:
        out += ch;
        break;
    }
  }
  return out;
}

/** 单行转义：折叠换行为单空格后再做安全转义，用于标题、表格单元格与清单行。 */
export function escapeMarkdownInline(raw: string): string {
  return escapeMarkdownText(raw.replace(/\r\n?|\n/g, ' '));
}

/** 对内部 ID 做安全输出（剥离换行并转义 HTML/Markdown 控制符）。 */
function safeToken(id: string): string {
  return escapeMarkdownInline(id);
}

function formatScopeSummary(scope: ClaimScope): string | null {
  const parts: string[] = [];
  if (scope.object !== undefined && scope.object.length > 0) {
    parts.push(`对象=${escapeMarkdownInline(scope.object)}`);
  }
  if (scope.version !== undefined && scope.version.length > 0) {
    parts.push(`版本=${escapeMarkdownInline(scope.version)}`);
  }
  if (scope.time !== undefined && scope.time.length > 0) {
    parts.push(`时间=${escapeMarkdownInline(scope.time)}`);
  }
  if (scope.sample_or_environment !== undefined && scope.sample_or_environment.length > 0) {
    parts.push(`样本或环境=${escapeMarkdownInline(scope.sample_or_environment)}`);
  }
  if (scope.conditions !== undefined && scope.conditions.length > 0) {
    parts.push(`条件=${scope.conditions.map(escapeMarkdownInline).join('；')}`);
  }
  return parts.length > 0 ? `（适用范围：${parts.join('，')}）` : null;
}

function formatLocatorSummary(locator: AnchorLocator): string {
  switch (locator.kind) {
    case 'pdf_page': {
      const pageNumber = locator.page_index + 1;
      return locator.display_page_label !== null && locator.display_page_label.length > 0
        ? `PDF 第 ${pageNumber} 页（页码标注：${escapeMarkdownInline(locator.display_page_label)}）`
        : `PDF 第 ${pageNumber} 页`;
    }
    case 'text_block':
      return locator.display_line_start !== undefined
        ? `文本块 #${locator.block_ordinal}（起始行 ${locator.display_line_start}）`
        : `文本块 #${locator.block_ordinal}`;
    case 'web_snapshot': {
      const heading =
        locator.heading_path !== undefined && locator.heading_path.length > 0
          ? ` / ${locator.heading_path.map(escapeMarkdownInline).join(' / ')}`
          : '';
      return `网页快照 ${safeToken(locator.snapshot_object_id)} 块 #${locator.block_ordinal}${heading}`;
    }
  }
}

function buildEndSentinel(reportRevisionId: string, rendererBuild: string): string {
  return `产物结束 | report_revision_id: ${safeToken(reportRevisionId)} | renderer_build: ${safeToken(rendererBuild)}`;
}

// ---------------------------------------------------------------------------
// 确定性受约束 Markdown 渲染（ReportTree + CitationManifest → UTF-8 Markdown）
// ---------------------------------------------------------------------------

/**
 * 将已通过 validateReportTree 的 ReportTree 与系统生成的 CitationManifest 确定性渲染为
 * 受约束 Markdown 产物。
 * 约束：不修改入参；任何引用的结论或锚点缺失时抛 VALIDATION_BLOCKED。
 */
export function renderReportTreeToMarkdown(
  tree: ReportTree,
  manifest: CitationManifest,
  context: MarkdownRenderContext,
): RenderedMarkdownArtifact {
  if (manifest.report_revision_id !== context.report_revision_id) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      '渲染上下文的 report_revision_id 与 CitationManifest 不一致',
      {
        details: {
          reason: 'manifest_report_revision_mismatch',
          manifest_report_revision_id: manifest.report_revision_id,
          report_revision_id: context.report_revision_id,
        },
      },
    );
  }

  const numberByClaimId = new Map<string, number>();
  for (const entry of manifest.entries) {
    numberByClaimId.set(entry.claim_revision_id, entry.number);
  }

  const requireClaim = (claimRevisionId: string) => {
    const claim = context.index.claims_by_id.get(claimRevisionId);
    if (!claim) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '渲染时缺少结论修订，无法生成产物', {
        details: { reason: 'claim_not_in_index', claim_revision_id: claimRevisionId },
      });
    }
    return claim;
  };

  const requireCitationNumber = (claimRevisionId: string): number => {
    const num = numberByClaimId.get(claimRevisionId);
    if (num === undefined) {
      throw new ResearchCoreError(VALIDATION_BLOCKED, '结论修订未在 CitationManifest 中编号', {
        details: { reason: 'claim_not_in_manifest', claim_revision_id: claimRevisionId },
      });
    }
    return num;
  };

  const lines: string[] = [];
  const titleText = context.title ? escapeMarkdownInline(context.title) : '研究报告';

  lines.push(`# ${titleText}`);
  lines.push('');
  lines.push(
    `报告修订：${safeToken(context.report_revision_id)} · 快照：${safeToken(tree.snapshot_id)}${
      context.validation_policy_id
        ? ` · 验证政策：${safeToken(context.validation_policy_id)}`
        : ''
    }${context.report_template_id ? ` · 模板：${safeToken(context.report_template_id)}` : ''}`,
  );
  lines.push('');

  for (const node of tree.nodes) {
    switch (node.type) {
      case 'heading': {
        lines.push(`## ${escapeMarkdownInline(node.text)}`);
        lines.push('');
        break;
      }
      case 'connective': {
        lines.push(escapeMarkdownText(node.text));
        lines.push('');
        break;
      }
      case 'fact': {
        const claim = requireClaim(node.claim_revision_id);
        const num = requireCitationNumber(node.claim_revision_id);
        const scopeText = formatScopeSummary(claim.scope);
        lines.push(
          `- ${escapeMarkdownText(claim.statement)}${scopeText ?? ''} [${num}]`,
        );
        lines.push('');
        break;
      }
      case 'inference': {
        const claim = requireClaim(node.claim_revision_id);
        const num = requireCitationNumber(node.claim_revision_id);
        const scopeText = formatScopeSummary(claim.scope);
        lines.push(
          `- 【推断】${escapeMarkdownText(claim.statement)}${scopeText ?? ''} [${num}]`,
        );
        for (const depId of node.dependency_ids) {
          const dep = context.index.claim_dependencies_by_id.get(depId);
          if (!dep) {
            throw new ResearchCoreError(VALIDATION_BLOCKED, '渲染时缺少推断前提依赖', {
              details: { reason: 'dependency_not_in_index', claim_dependency_id: depId },
            });
          }
          const parentNum = numberByClaimId.get(dep.parent_claim_revision_id);
          const parentRef =
            parentNum !== undefined
              ? `前提 [${parentNum}]（${safeToken(dep.parent_claim_revision_id)}）`
              : `前提 ${safeToken(dep.parent_claim_revision_id)}`;
          lines.push(
            `  - ${parentRef}（${safeToken(dep.dependency_type)}）：${escapeMarkdownInline(dep.rationale)}`,
          );
        }
        lines.push('');
        break;
      }
      case 'recommendation': {
        const claim = requireClaim(node.claim_revision_id);
        const num = requireCitationNumber(node.claim_revision_id);
        const scopeText = formatScopeSummary(claim.scope);
        lines.push(
          `- 【有条件建议】${escapeMarkdownText(claim.statement)}${scopeText ?? ''} [${num}]`,
        );
        lines.push('');
        break;
      }
      case 'conflict': {
        lines.push('### 【证据分歧】');
        lines.push('');
        for (const claimRevId of node.claim_revision_ids) {
          const claim = requireClaim(claimRevId);
          const num = requireCitationNumber(claimRevId);
          const scopeText = formatScopeSummary(claim.scope);
          lines.push(
            `- 结论（${safeToken(claim.epistemic_status)}）：${escapeMarkdownText(claim.statement)}${scopeText ?? ''} [${num}]`,
          );
        }
        const supportChains = new Set<string>();
        const contradictChains = new Set<string>();
        let supportCount = 0;
        let contradictCount = 0;
        for (const linkId of node.evidence_link_revision_ids) {
          const link = context.index.evidence_links_by_id.get(linkId);
          if (!link) {
            throw new ResearchCoreError(VALIDATION_BLOCKED, '渲染冲突节点时缺少证据关系修订', {
              details: { reason: 'link_not_in_index', evidence_link_revision_id: linkId },
            });
          }
          const chainId = context.link_source_chain_ids?.get(linkId) ?? linkId;
          if (link.relation === 'supports') {
            supportCount += 1;
            supportChains.add(chainId);
          } else if (link.relation === 'contradicts') {
            contradictCount += 1;
            contradictChains.add(chainId);
          }
          lines.push(
            `  - 证据关系 ${safeToken(linkId)}（${safeToken(link.relation)}，锚点：${link.anchor_ids.map(safeToken).join('、')}）`,
          );
        }
        if (context.link_source_chain_ids !== undefined) {
          lines.push(
            `  - 独立来源链统计：支持 ${supportChains.size} 条独立链（${supportCount} 条链接），反驳 ${contradictChains.size} 条独立链（${contradictCount} 条链接）`,
          );
        }
        lines.push('');
        break;
      }
      case 'gap': {
        const qInfo = context.questions_by_id?.get(node.question_id);
        const qLabel = qInfo
          ? `${safeToken(node.question_id)}（${escapeMarkdownInline(qInfo.text)}）`
          : safeToken(node.question_id);
        lines.push(`- 【信息缺口】问题 ${qLabel}：${escapeMarkdownText(node.reason)}`);
        lines.push('');
        break;
      }
      case 'table': {
        if (node.caption !== undefined) {
          lines.push(`表：${escapeMarkdownInline(node.caption)}`);
          lines.push('');
        }
        const headerCells = node.columns.map((col) =>
          col.unit !== undefined
            ? `${escapeMarkdownInline(col.label)}（${escapeMarkdownInline(col.unit)}）`
            : escapeMarkdownInline(col.label),
        );
        lines.push(`| ${headerCells.join(' | ')} |`);
        lines.push(`| ${node.columns.map(() => '---').join(' | ')} |`);
        for (const row of node.rows) {
          const cellByKey = new Map(row.map((cell) => [cell.key, cell]));
          const renderedCells = node.columns.map((col) => {
            const cell = cellByKey.get(col.key);
            if (!cell) {
              return '—';
            }
            const baseVal = escapeMarkdownInline(cell.value);
            if (cell.claim_revision_id !== undefined) {
              const num = requireCitationNumber(cell.claim_revision_id);
              return `${baseVal} [${num}]`;
            }
            return baseVal;
          });
          lines.push(`| ${renderedCells.join(' | ')} |`);
        }
        lines.push('');
        break;
      }
    }
  }

  // 引用清单区（系统生成映射，优先指向已保存的不可变资料版本，report-nodes.md §2）。
  lines.push(CITATION_SECTION_HEADING);
  lines.push('');
  if (manifest.entries.length === 0) {
    lines.push('本报告无编号结论引用。');
    lines.push('');
  } else {
    for (const entry of manifest.entries) {
      const claim = requireClaim(entry.claim_revision_id);
      lines.push(
        `- [${entry.number}] 结论 ${safeToken(entry.claim_revision_id)}（状态：${safeToken(claim.epistemic_status)}，时效：${safeToken(claim.freshness_status)}）：${escapeMarkdownInline(claim.statement)}`,
      );
      for (const anchorId of entry.anchor_ids) {
        const anchor = context.index.anchors_by_id.get(anchorId);
        if (!anchor) {
          throw new ResearchCoreError(VALIDATION_BLOCKED, '渲染引用清单时缺少锚点对象', {
            details: { reason: 'anchor_not_in_index', anchor_id: anchorId },
          });
        }
        const svInfo = context.source_versions_by_id?.get(anchor.source_version_id);
        const sourcePart = svInfo
          ? `保存版本 ${safeToken(svInfo.version_label)}（${safeToken(svInfo.source_version_id)}，来源：${escapeMarkdownInline(svInfo.canonical_uri)}）`
          : `保存版本 ${safeToken(anchor.source_version_id)}`;
        const flagsPart =
          anchor.quality_flags.length > 0
            ? ` · 质量标记：${anchor.quality_flags.map(safeToken).join('、')}`
            : '';
        lines.push(
          `  - 锚点 ${safeToken(anchor.anchor_id)} · ${sourcePart} · 解析修订 ${safeToken(anchor.parse_revision_id)} · 块 ${safeToken(anchor.block_id)} · 码点 ${anchor.span.start}..${anchor.span.end} · 定位：${formatLocatorSummary(anchor.locator)}${flagsPart} · 引文：「${escapeMarkdownInline(anchor.quote)}」`,
        );
      }
    }
    lines.push('');
  }

  lines.push('---');
  lines.push(buildEndSentinel(context.report_revision_id, MARKDOWN_RENDERER_BUILD));
  lines.push('');

  const markdown = lines.join('\n');
  const bytes = new TextEncoder().encode(markdown);
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  const bodyCitationNumbers = extractUnescapedCitationNumbers(
    splitMarkdownBodyAndFootnotes(markdown).body,
  );

  return {
    markdown,
    bytes,
    sha256,
    renderer_build: MARKDOWN_RENDERER_BUILD,
    rendered_citation_numbers: bodyCitationNumbers,
  };
}

// ---------------------------------------------------------------------------
// 产物解析与 V1/V4/E11 完整性核验工具
// ---------------------------------------------------------------------------

/** 切分 Markdown 正文区与「## 引用清单」区。 */
export function splitMarkdownBodyAndFootnotes(markdown: string): {
  hasCitationSection: boolean;
  body: string;
  footnotes: string;
} {
  const marker = `\n${CITATION_SECTION_HEADING}\n`;
  const idx = markdown.indexOf(marker);
  if (idx === -1) {
    return { hasCitationSection: false, body: markdown, footnotes: '' };
  }
  return {
    hasCitationSection: true,
    body: markdown.slice(0, idx),
    footnotes: markdown.slice(idx + marker.length),
  };
}

/**
 * 精确扫描文本中全部未转义的系统引用标记 [N]（N 为正整数）。
 * 统计 '[' 前连续反斜杠数量：仅当为偶数（0、2、4...）时视为未转义引用标记，
 * 因此经 escapeMarkdownText 转义的 \[1\] 或 \\\[1\] 绝不会误识别为系统引用。
 */
export function extractUnescapedCitationNumbers(text: string): number[] {
  const found = new Set<number>();
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '[') {
      continue;
    }
    let backslashes = 0;
    for (let j = i - 1; j >= 0 && text[j] === '\\'; j -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 1) {
      continue;
    }
    let end = i + 1;
    if (end >= text.length || text[end] < '1' || text[end] > '9') {
      continue;
    }
    while (end < text.length && text[end] >= '0' && text[end] <= '9') {
      end += 1;
    }
    if (end < text.length && text[end] === ']') {
      const num = Number(text.slice(i + 1, end));
      if (Number.isSafeInteger(num) && num >= 1) {
        found.add(num);
      }
      i = end;
    }
  }
  return [...found].sort((a, b) => a - b);
}

/** 检出未转义的原始 HTML 标签或注释（E11 / V4：不得执行原始 HTML）。 */
export function detectRawHtmlInMarkdown(markdown: string): string[] {
  const matches: string[] = [];
  const htmlRe = /<!--[\s\S]*?-->|<!--|<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = htmlRe.exec(markdown)) !== null) {
    matches.push(m[0]);
  }
  return matches;
}

/**
 * 核验渲染后的 Markdown 产物是否满足 V1/V4/E11 结构完整性：
 *   1. 非空且包含完整的 report_revision_id + renderer_build 结束标记（防截断）；
 *   2. 零未转义原始 HTML 标签或注释；
 *   3. 存在「## 引用清单」分节；
 *   4. CitationManifest 中每个编号 1..k 均在正文与引用清单中出现；
 *   5. 正文中不出现未登记在 CitationManifest 中的悬空 [N] 引用编号。
 */
export function verifyRenderedMarkdownArtifact(
  markdown: string,
  manifest: CitationManifest,
  reportRevisionId: string,
  rendererBuild: string = MARKDOWN_RENDERER_BUILD,
): MarkdownIntegrityResult {
  const issues: MarkdownIntegrityIssue[] = [];
  if (typeof markdown !== 'string' || markdown.trim().length === 0) {
    return {
      ok: false,
      issues: [{ code: 'ARTIFACT_EMPTY', message: '渲染产物为空' }],
      body_citation_numbers: [],
      footnote_citation_numbers: [],
    };
  }

  const expectedSentinel = buildEndSentinel(reportRevisionId, rendererBuild);
  if (!markdown.includes(expectedSentinel)) {
    issues.push({
      code: 'ARTIFACT_TRUNCATED',
      message: '渲染产物缺少完整结束标记或已发生截断',
    });
  }

  const rawHtml = detectRawHtmlInMarkdown(markdown);
  if (rawHtml.length > 0) {
    issues.push({
      code: 'RAW_HTML_DETECTED',
      message: `渲染产物包含 ${rawHtml.length} 处未转义的原始 HTML 标签或注释`,
    });
  }

  const split = splitMarkdownBodyAndFootnotes(markdown);
  if (!split.hasCitationSection) {
    issues.push({
      code: 'MISSING_CITATION_SECTION',
      message: `渲染产物缺少 ${CITATION_SECTION_HEADING} 分节`,
    });
  }

  const bodyNums = extractUnescapedCitationNumbers(split.body);
  const footnoteNums = extractUnescapedCitationNumbers(split.footnotes);
  const bodySet = new Set(bodyNums);
  const footnoteSet = new Set(footnoteNums);
  const expectedSet = new Set(manifest.entries.map((e) => e.number));

  for (const entry of manifest.entries) {
    if (!bodySet.has(entry.number)) {
      issues.push({
        code: 'MISSING_RENDERED_CITATION',
        message: `正文缺少引用清单编号 [${entry.number}]`,
      });
    }
    if (split.hasCitationSection && !footnoteSet.has(entry.number)) {
      issues.push({
        code: 'MISSING_MANIFEST_FOOTNOTE',
        message: `引用清单区缺少编号 [${entry.number}]`,
      });
    }
  }

  for (const num of bodyNums) {
    if (!expectedSet.has(num)) {
      issues.push({
        code: 'DANGLING_RENDERED_CITATION',
        message: `正文包含未登记在引用清单中的编号 [${num}]`,
      });
    }
  }

  if (split.hasCitationSection) {
    for (const num of footnoteNums) {
      if (!expectedSet.has(num)) {
        issues.push({
          code: 'DANGLING_RENDERED_CITATION',
          message: `引用清单区包含未登记的编号 [${num}]`,
        });
      }
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    body_citation_numbers: bodyNums,
    footnote_citation_numbers: footnoteNums,
  };
}
