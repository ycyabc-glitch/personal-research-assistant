// 资料摄入服务（v0.2 §3.1/§3.2、对象字典 §1）：Project / Corpus 的登记入口，
// 以及 ingestSource——按“来源 → 内容版本 → 解析修订 → 稳定块”的链路登记导入结果。
//
// 对应验收用例（v0.2 §11.1）：
//   A01 同一内容重复导入：新 Acquisition 行总是创建；项目内 ContentObject 与
//       SourceVersion 按 (source_id, object_id) 复用，不重复产生版本。
//   A02 同 URI 正文改变：按 (project_id, canonical_uri) 找到既有 Source，为新字节
//       建立新 SourceVersion；旧版本行与旧块不动（旧报告不改绑）。
//   A03 同内容用新解析器重解析：按 (source_version_id, parser_build,
//       normalizer_version, config_hash) 找/建 ParseRevision——不同解析配置产生
//       新解析修订与新块，旧块与旧锚点不动（引用锚定不可变解析块，D01）。
//
// 事务与网络边界（§7.4）：本服务只用短事务（withTransaction）；解析结果的产生
// （parser_build、blocks、quality）发生在调用方/Parse Worker，模型调用、网页获取和
// 解析不在写事务里——本模块无网络调用，只登记宿主校验后的结果包（§2：模型输出视为
// 候选输入，服务可拒绝）。文件落盘在 src/content.ts 中同样不持有写事务。
//
// 范围边界：canonical_uri 的归一化（§3.1：只做经过验证的重定向与已知追踪参数处理）
// 由归一化模块/调用方完成，本服务按字面登记；操作幂等（idempotency_key / Operation
// 登记）属于后续工作包，此处以 A01 的内容/版本复用保证“相同内容重复导入”不产生
// 重复对象。ID 一律宿主/服务生成（crypto.randomUUID 加前缀），不受调用方指定。

import { randomUUID } from 'node:crypto';

import type { DatabaseSync } from 'node:sqlite';

import { PARSE_QUALITY_LOW, ResearchCoreError } from './errors.ts';
import { sha256Hex } from './hash.ts';
import type { AnchorLocator } from './types.ts';
import { putContentObject, type PutContentObjectResult } from './content.ts';
import { withTransaction } from './storage.ts';

/** 宿主/服务生成的不透明 ID：前缀 + UUID（§3.1：来源和版本 ID 均不可由模型指定）。 */
function generateId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

/** ISO 8601 时间戳（UTC）。 */
function nowIso(): string {
  return new Date().toISOString();
}

function assertNonEmpty(value: string, name: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${name} 必须是非空字符串`);
  }
}

/** Project 行镜像（对象字典 §1.1）。 */
export interface ProjectRecord {
  project_id: string;
  policy_epoch: string;
  created_at: string;
}

/** Corpus 行镜像（对象字典 §1.2）。 */
export interface CorpusRecord {
  corpus_id: string;
  project_id: string;
  name: string;
  revision: number;
}

/** createProject 的选项。 */
export interface CreateProjectOptions {
  /** 初始策略纪元；省略时为 'epoch-0'（Policy Service 后续维护，§7.2）。 */
  policy_epoch?: string;
}

/**
 * 创建项目（project_id 宿主/服务生成）。返回新项目记录。
 * 与 ensureProject 的分工：创建新项目走本函数；持有既有 project_id 的调用方
 * （可信上下文）用 ensureProject 校验存在性。
 */
export function createProject(db: DatabaseSync, options: CreateProjectOptions = {}): ProjectRecord {
  const project: ProjectRecord = {
    project_id: generateId('prj'),
    policy_epoch: options.policy_epoch ?? 'epoch-0',
    created_at: nowIso(),
  };
  db.prepare(
    `INSERT INTO project (project_id, policy_epoch, created_at) VALUES (?, ?, ?)`,
  ).run(project.project_id, project.policy_epoch, project.created_at);
  return project;
}

/**
 * 校验项目存在并返回其记录；不存在时抛 Error（来源、资料集与任务 ID 均需再检查归属，
 * 不能只信任上下文有某个 project_id，§8.1）。
 * 只读，不开启写事务。
 */
export function ensureProject(db: DatabaseSync, projectId: string): ProjectRecord {
  assertNonEmpty(projectId, 'project_id');
  const row = db
    .prepare(`SELECT project_id, policy_epoch, created_at FROM project WHERE project_id = ?`)
    .get(projectId) as ProjectRecord | undefined;
  if (!row) {
    throw new Error(`project 不存在：project_id=${projectId}`);
  }
  return row;
}

/**
 * 创建资料集（corpus_id 宿主/服务生成，revision 从 1 开始；成员变化使 revision 增加，
 * §3.1）。短事务执行；project 不存在时抛 Error。
 */
export async function createCorpus(
  db: DatabaseSync,
  input: { project_id: string; name: string },
): Promise<CorpusRecord> {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.name, 'name');
  return withTransaction(db, () => {
    ensureProject(db, input.project_id);
    const corpus: CorpusRecord = {
      corpus_id: generateId('cor'),
      project_id: input.project_id,
      name: input.name,
      revision: 1,
    };
    db.prepare(
      `INSERT INTO corpus (project_id, corpus_id, name, revision) VALUES (?, ?, ?, ?)`,
    ).run(corpus.project_id, corpus.corpus_id, corpus.name, corpus.revision);
    return corpus;
  });
}

/** 单个解析块输入（解析输出，§3.3：稳定块 + 规范化文本 + 定位与映射）。 */
export interface IngestBlockInput {
  /** 块序号（0 起），必须恰好覆盖 0..blocks.length-1 且不重复。 */
  ordinal: number;
  /** 段落、标题、列表项、表格单元、图片说明等稳定块（§3.3）；取值未冻结。 */
  block_type: string;
  /** 规范化文本（NFC、LF）；text_sha256 由服务计算，不接受调用方给定值。 */
  text: string;
  /** 原始资料位置（§3.3 三型 locator，见 src/types.ts AnchorLocator）。 */
  locator: AnchorLocator;
  /** 与原文的映射；坐标以页面为单位，记录旋转与坐标系（§3.3）。可为 null/undefined。 */
  source_map?: unknown;
}

/** ingestSource 的输入（宿主校验后的获取与解析结果包，§2）。 */
export interface IngestSourceInput {
  project_id: string;
  /** 已按 §3.1 归一化规则处理的规范 URI（本服务按字面登记）。 */
  canonical_uri: string;
  /** 来源类型（取值未在 v0.2 中枚举）；省略时登记为 'import'。 */
  origin_type?: string;
  publisher?: string | null;
  upstream_source_id?: string | null;
  /** 实际生效 URI；省略时取 canonical_uri。 */
  effective_uri?: string;
  /** 实际获取时间；省略时为当前时间。发布时间未知则为空，不用获取日冒充（§3.1）。 */
  observed_at?: string;
  /** 响应元数据（JSON 登记；可为 undefined）。 */
  response_metadata?: Record<string, unknown>;
  /** 原始字节；hash 与 byte_length 由服务计算。 */
  bytes: Uint8Array;
  media_type: string;
  /** 版本标签；省略时按既有版本数生成 v1、v2…… */
  version_label?: string;
  /** 解析器构建标识（Parse Worker 结果包，宿主校验后登记，§2）。 */
  parser_build: string;
  normalizer_version: string;
  /** 解析配置 hash（UTF-8 SHA-256 十六进制；由调用方按约定计算）。 */
  config_hash: string;
  /** 解析质量（解析质量报告）。低于 min_quality 时整体拒绝（PARSE_QUALITY_LOW）。 */
  quality: number;
  /** 质量门槛，默认 0.5。 */
  min_quality?: number;
  /** 解析输出块（≥1 个；ordinal 必须覆盖 0..n-1）。 */
  blocks: IngestBlockInput[];
}

/** reused 标记：true 表示该层复用既有行（未新建）。 */
export interface IngestSourceReused {
  content_object: boolean;
  source: boolean;
  source_version: boolean;
  parse_revision: boolean;
}

/** ingestSource 的返回（v0.2 §8.2 source.ingest 的完成形态）。 */
export interface IngestSourceResult {
  source_id: string;
  acquisition_id: string;
  source_version_id: string;
  parse_revision_id: string;
  /** 内容对象 ID（不透明；对象地址只由宿主解析，§3.1）。 */
  object_id: string;
  /** 本次登记（或复用）的块 ID，按 ordinal 排序。 */
  block_ids: string[];
  quality: number;
  reused: IngestSourceReused;
}

/** 默认质量门槛（§8.3 PARSE_QUALITY_LOW 的服务侧阈值）。 */
const DEFAULT_MIN_QUALITY = 0.5;

/** 校验块序列：≥1 个，ordinal 为整数且恰好覆盖 0..n-1（解析输出的确定形态）。 */
function validateBlocks(blocks: IngestBlockInput[]): void {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new Error('blocks 必须是非空数组（解析输出至少一个稳定块）');
  }
  const seen = new Set<number>();
  for (const block of blocks) {
    if (!Number.isInteger(block.ordinal) || (block.ordinal as number) < 0) {
      throw new Error(`block.ordinal 必须是非负整数，收到 ${String(block.ordinal)}`);
    }
    if (seen.has(block.ordinal)) {
      throw new Error(`block.ordinal 重复：${block.ordinal}`);
    }
    seen.add(block.ordinal);
    assertNonEmpty(block.block_type, 'block.block_type');
    if (typeof block.text !== 'string') {
      throw new Error('block.text 必须是字符串（规范化文本，NFC、LF）');
    }
    if (block.locator === null || typeof block.locator !== 'object') {
      throw new Error('block.locator 必须是对象（§3.3 定位）');
    }
  }
  for (let expected = 0; expected < blocks.length; expected += 1) {
    if (!seen.has(expected)) {
      throw new Error(`block.ordinal 必须从 0 连续编号，缺少 ${expected}`);
    }
  }
}

/**
 * 校验 ingestSource / N04 source.ingest T2 所需的输入完整性与质量门槛（PARSE_QUALITY_LOW）。
 * 纯校验，不执行落盘或写库；返回规范化后的 minQuality。
 */
export function validateIngestSourceInput(input: IngestSourceInput): number {
  assertNonEmpty(input.project_id, 'project_id');
  assertNonEmpty(input.canonical_uri, 'canonical_uri');
  assertNonEmpty(input.media_type, 'media_type');
  assertNonEmpty(input.parser_build, 'parser_build');
  assertNonEmpty(input.normalizer_version, 'normalizer_version');
  assertNonEmpty(input.config_hash, 'config_hash');
  if (typeof input.quality !== 'number' || !Number.isFinite(input.quality)) {
    throw new Error('quality 必须是有限数字');
  }
  const minQuality = input.min_quality ?? DEFAULT_MIN_QUALITY;
  if (typeof minQuality !== 'number' || !Number.isFinite(minQuality)) {
    throw new Error('min_quality 必须是有限数字');
  }
  validateBlocks(input.blocks);
  if (input.quality < minQuality) {
    throw new ResearchCoreError(PARSE_QUALITY_LOW, '关键内容解析质量不足', {
      details: { quality: input.quality, min_quality: minQuality },
    });
  }
  return minQuality;
}

/**
 * 事务内登记已落盘的内容对象及其来源、获取回执、版本、解析修订与文档块（N04 T2 组合原语）。
 * 调用方必须已在事务外通过质量检查与 putContentObject 落盘，且当前已处于 BEGIN IMMEDIATE 短事务内。
 */
export function registerIngestedSourceInTx(
  db: DatabaseSync,
  input: IngestSourceInput,
  put: PutContentObjectResult,
): IngestSourceResult {
  ensureProject(db, input.project_id);

  // Source：URI 是身份线索（§3.1）；同项目同规范 URI 只有一个 Source。
  const existingSource = db
    .prepare(`SELECT source_id FROM source WHERE project_id = ? AND canonical_uri = ?`)
    .get(input.project_id, input.canonical_uri) as { source_id: string } | undefined;
  let sourceId: string;
  const sourceReused = existingSource !== undefined;
  if (existingSource) {
    sourceId = existingSource.source_id;
  } else {
    sourceId = generateId('src');
    db.prepare(
      `INSERT INTO source (project_id, source_id, origin_type, canonical_uri, publisher, upstream_source_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      input.project_id,
      sourceId,
      input.origin_type ?? 'import',
      input.canonical_uri,
      input.publisher ?? null,
      input.upstream_source_id ?? null,
    );
  }

  // SourceVersion：同来源同内容对象复用版本（§3.1）。
  const existingVersion = db
    .prepare(`SELECT source_version_id FROM source_version WHERE project_id = ? AND source_id = ? AND object_id = ?`)
    .get(input.project_id, sourceId, put.object_id) as { source_version_id: string } | undefined;
  let sourceVersionId: string;
  const versionReused = existingVersion !== undefined;
  if (existingVersion) {
    sourceVersionId = existingVersion.source_version_id;
  } else {
    sourceVersionId = generateId('sv');
    const versionCount = db
      .prepare(`SELECT COUNT(*) AS n FROM source_version WHERE project_id = ? AND source_id = ?`)
      .get(input.project_id, sourceId) as { n: number | bigint };
    const versionLabel = input.version_label ?? `v${Number(versionCount.n) + 1}`;
    db.prepare(
      `INSERT INTO source_version (project_id, source_version_id, source_id, object_id, version_label, first_observed_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(input.project_id, sourceVersionId, sourceId, put.object_id, versionLabel, nowIso());
  }

  // Acquisition：每次实际获取保留独立回执（D02、A01）——总是新建。
  const acquisitionId = generateId('acq');
  db.prepare(
    `INSERT INTO acquisition (project_id, acquisition_id, source_id, source_version_id,
                              observed_at, effective_uri, response_metadata)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.project_id,
    acquisitionId,
    sourceId,
    sourceVersionId,
    input.observed_at ?? nowIso(),
    input.effective_uri ?? input.canonical_uri,
    input.response_metadata == null ? null : JSON.stringify(input.response_metadata),
  );

  // ParseRevision：同版本同解析配置复用；不同解析器产生独立修订（A03）。
  const existingParse = db
    .prepare(
      `SELECT parse_revision_id FROM parse_revision
        WHERE project_id = ? AND source_version_id = ?
          AND parser_build = ? AND normalizer_version = ? AND config_hash = ?`,
    )
    .get(input.project_id, sourceVersionId, input.parser_build, input.normalizer_version, input.config_hash) as
    | { parse_revision_id: string }
    | undefined;
  let parseRevisionId: string;
  let blockIds: string[];
  const parseReused = existingParse !== undefined;
  if (existingParse) {
    // 复用既有解析修订与既有块（不重复插块）。
    parseRevisionId = existingParse.parse_revision_id;
    const rows = db
      .prepare(`SELECT block_id FROM document_block WHERE project_id = ? AND parse_revision_id = ? ORDER BY ordinal`)
      .all(input.project_id, parseRevisionId) as unknown as { block_id: string }[];
    blockIds = rows.map((r) => r.block_id);
  } else {
    parseRevisionId = generateId('parse');
    db.prepare(
      `INSERT INTO parse_revision (project_id, parse_revision_id, source_version_id,
                                   parser_build, normalizer_version, config_hash, quality)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.project_id,
      parseRevisionId,
      sourceVersionId,
      input.parser_build,
      input.normalizer_version,
      input.config_hash,
      input.quality,
    );
    // DocumentBlock：block_id 宿主生成；text_sha256 服务计算，不接受调用方给定值（§4.1 同口径）。
    const insertBlock = db.prepare(
      `INSERT INTO document_block (project_id, block_id, parse_revision_id, ordinal,
                                   block_type, text, text_sha256, locator, source_map)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const ordered = [...input.blocks].sort((a, b) => a.ordinal - b.ordinal);
    blockIds = [];
    for (const block of ordered) {
      const blockId = generateId('block');
      insertBlock.run(
        input.project_id,
        blockId,
        parseRevisionId,
        block.ordinal,
        block.block_type,
        block.text,
        sha256Hex(block.text),
        JSON.stringify(block.locator),
        block.source_map === undefined || block.source_map === null
          ? null
          : JSON.stringify(block.source_map),
      );
      blockIds.push(blockId);
    }
  }

  return {
    source_id: sourceId,
    acquisition_id: acquisitionId,
    source_version_id: sourceVersionId,
    parse_revision_id: parseRevisionId,
    object_id: put.object_id,
    block_ids: blockIds,
    quality: input.quality,
    reused: {
      content_object: put.reused,
      source: sourceReused,
      source_version: versionReused,
      parse_revision: parseReused,
    },
  };
}

/**
 * 摄入一份资料（获取回执 + 内容对象 + 版本 + 解析修订 + 块），对应 §8.2 source.ingest。
 */
export async function ingestSource(
  db: DatabaseSync,
  objectsRoot: string,
  input: IngestSourceInput,
): Promise<IngestSourceResult> {
  // -- 1. 校验输入与质量门槛（写入之前整体拒绝；§8.3：换解析方式或标注缺口）--
  validateIngestSourceInput(input);

  // -- 2. 内容对象（文件落盘与登记不在主事务内，见 content.ts）------------
  const put: PutContentObjectResult = await putContentObject(
    db,
    objectsRoot,
    input.project_id,
    input.bytes,
    input.media_type,
  );

  // -- 3. 主业务事务：来源 / 回执 / 版本 / 解析修订 / 块 -------------------
  return withTransaction(db, () => registerIngestedSourceInTx(db, input, put));
}
