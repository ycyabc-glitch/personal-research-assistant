// 结构化不可变对象的 canonical JSON 存储与回读核验（N02 docs/contracts/research-loop.md §6.1）。
//
// 约束：
//   - 所有结构化不可变对象（TaskSpec、OperationIntent、ReportTree、CitationManifest、
//     ValidationPolicySpec、AttemptResult）一律先经 canonicalJsonStringify 序列化为 UTF-8 字节，
//     再走 putContentObject（先写临时对象、复核 hash/大小、再 markVisible）；
//   - content_object.sha256 严格等于 stableHash(value)；
//   - 提交指向 *_object_id 的行前，必须在事务内校验 content_object.object_state === 'visible'；
//   - 读取时若 object_state === 'deleted'，统一抛 ACCESS_REVOKED（D09）；不存在或损坏抛 VALIDATION_BLOCKED。

import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import { canonicalJsonStringify, stableHash } from '../canonical.ts';
import { putContentObject, readContentObject } from '../content.ts';
import { ACCESS_REVOKED, ResearchCoreError, VALIDATION_BLOCKED } from '../errors.ts';

/** N02 §6.1 约定的内部对象 media_type 常量。 */
export const MEDIA_TYPE_TASK_SPEC = 'application/vnd.pra.task-spec+json' as const;
export const MEDIA_TYPE_OPERATION_INTENT = 'application/vnd.pra.operation-intent+json' as const;
export const MEDIA_TYPE_REPORT_TREE = 'application/vnd.pra.report-tree+json' as const;
export const MEDIA_TYPE_CITATION_MANIFEST = 'application/vnd.pra.citation-manifest+json' as const;
export const MEDIA_TYPE_VALIDATION_POLICY = 'application/vnd.pra.validation-policy+json' as const;
export const MEDIA_TYPE_ATTEMPT_RESULT = 'application/vnd.pra.attempt-result+json' as const;
export const MEDIA_TYPE_MARKDOWN_ARTIFACT = 'text/markdown; charset=utf-8' as const;

export interface StoredCanonicalObject {
  object_id: string;
  sha256: string;
  byte_length: number;
  reused: boolean;
}

/**
 * 将结构化对象按 canonical JSON UTF-8 字节写入 content_object（事务外执行文件落盘与复核）。
 * 保证返回的 sha256 === stableHash(value) 且 object_state === 'visible'。
 */
export async function putCanonicalJsonObject(
  db: DatabaseSync,
  objectsRoot: string,
  projectId: string,
  value: unknown,
  mediaType: string,
): Promise<StoredCanonicalObject> {
  const canonicalText = canonicalJsonStringify(value);
  const bytes = new TextEncoder().encode(canonicalText);
  const expectedSha256 = createHash('sha256').update(bytes).digest('hex');
  const stored = await putContentObject(db, objectsRoot, projectId, bytes, mediaType);
  if (stored.sha256 !== expectedSha256 || stored.object_state !== 'visible') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, 'canonical 内容对象登记状态或哈希核验不一致', {
      details: {
        reason: 'canonical_object_integrity_mismatch',
        object_id: stored.object_id,
      },
    });
  }
  return {
    object_id: stored.object_id,
    sha256: stored.sha256,
    byte_length: stored.byte_length,
    reused: stored.reused,
  };
}

/**
 * 在事务内或只读路径核验 content_object 处于 'visible' 状态（且可选核验 sha256）。
 *   - 不存在 → VALIDATION_BLOCKED（不泄漏跨项目对象存在性）；
 *   - 'deleted' → ACCESS_REVOKED（D09）；
 *   - 'temporary' → VALIDATION_BLOCKED（A21 禁止引用临时对象）；
 *   - sha256 不一致 → VALIDATION_BLOCKED。
 */
export function assertContentObjectVisible(
  db: DatabaseSync,
  projectId: string,
  objectId: string,
  expectedSha256?: string,
): { object_id: string; sha256: string; byte_length: number } {
  const row = db
    .prepare(
      `SELECT object_id, sha256, byte_length, object_state
         FROM content_object
        WHERE project_id = ? AND object_id = ?`,
    )
    .get(projectId, objectId) as
    | { object_id: string; sha256: string; byte_length: number | bigint; object_state: string }
    | undefined;
  if (!row) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '内容对象不存在或不属于当前项目', {
      details: { reason: 'content_object_not_found', object_id: objectId },
    });
  }
  if (row.object_state === 'deleted') {
    throw new ResearchCoreError(ACCESS_REVOKED, '内容对象已删除，禁止访问或引用（D09）', {
      details: { reason: 'content_object_deleted', object_id: objectId },
    });
  }
  if (row.object_state !== 'visible') {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '内容对象未处于 visible 状态，禁止引用（A21）', {
      details: { reason: 'content_object_not_visible', object_id: objectId },
    });
  }
  if (expectedSha256 !== undefined && row.sha256 !== expectedSha256) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '内容对象 sha256 与预期哈希不一致', {
      details: { reason: 'content_object_hash_mismatch', object_id: objectId },
    });
  }
  return {
    object_id: row.object_id,
    sha256: row.sha256,
    byte_length: Number(row.byte_length),
  };
}

/**
 * 读取并校验 canonical JSON 内容对象：
 *   1. 检查 content_object.object_state === 'visible' 且库内 sha256 === expectedSha256；
 *   2. 读磁盘字节并重算字节 sha256 === expectedSha256；
 *   3. JSON.parse 并复核 stableHash(parsed) === expectedSha256。
 */
export function readCanonicalJsonObject<T>(
  db: DatabaseSync,
  objectsRoot: string,
  projectId: string,
  objectId: string,
  expectedSha256: string,
): T {
  assertContentObjectVisible(db, projectId, objectId, expectedSha256);
  let bytes: Uint8Array;
  try {
    bytes = readContentObject(db, objectsRoot, projectId, objectId);
  } catch {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '无法读取内容对象字节文件', {
      details: { reason: 'content_object_unreadable', object_id: objectId },
    });
  }
  const actualByteHash = createHash('sha256').update(bytes).digest('hex');
  if (actualByteHash !== expectedSha256) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '内容对象磁盘字节哈希与记录不一致', {
      details: { reason: 'content_object_hash_mismatch', object_id: objectId },
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '内容对象不是合法 UTF-8 JSON', {
      details: { reason: 'content_object_invalid_json', object_id: objectId },
    });
  }
  if (stableHash(parsed) !== expectedSha256) {
    throw new ResearchCoreError(VALIDATION_BLOCKED, '内容对象 canonical 哈希与预期不一致', {
      details: { reason: 'content_object_hash_mismatch', object_id: objectId },
    });
  }
  return parsed as T;
}
