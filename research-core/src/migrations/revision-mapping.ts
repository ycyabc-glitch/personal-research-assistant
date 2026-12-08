// 任务规格修订号规范十进制映射（N02 docs/contracts/research-loop.md §6.3）。
//
// 背景：task.spec_revision（与 task_spec_revision.spec_revision）在 SQLite 为 INTEGER，
// 而 research_snapshot.task_spec_revision（src/schema.ts）为 TEXT。存储映射层必须使用
// 唯一十进制规范映射，禁止 SQLite 隐式类型亲和比较，且拒绝前导零、负数、前缀与超安全整数。

import { ResearchCoreError, VALIDATION_BLOCKED } from '../errors.ts';

/** 规范非负十进制整数文本：'0' 或无前导零的正整数（禁止 '+1'、'-1'、'01'、'spec_7'、空白）。 */
export const CANONICAL_SPEC_REVISION_RE = /^(0|[1-9][0-9]*)$/;

/**
 * 判断值是否为合法的规范十进制规格修订文本，且往返解析落入 JS 安全非负整数域
 * （0 ≤ n ≤ Number.MAX_SAFE_INTEGER）。纯谓词，不抛错。
 */
export function isCanonicalSpecRevisionText(value: unknown): value is string {
  if (typeof value !== 'string' || !CANONICAL_SPEC_REVISION_RE.test(value)) {
    return false;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 && String(parsed) === value;
}

/**
 * 编码整数规格修订号为规范十进制文本（用于写入 research_snapshot.task_spec_revision
 * 或与快照文本修订比对）。非法输入抛 VALIDATION_BLOCKED（reason='invalid_spec_revision_format'）。
 */
export function formatSpecRevision(revision: number): string {
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      'spec_revision 必须是非负安全整数（0 ≤ n ≤ MAX_SAFE_INTEGER）',
      {
        details: {
          reason: 'invalid_spec_revision_format',
          direction: 'encode',
        },
      },
    );
  }
  return String(revision);
}

/**
 * 解码规范十进制文本为整数规格修订号（用于读取 research_snapshot.task_spec_revision
 * 并与 task.spec_revision 显式比对）。拒绝前导零、符号、空白、前缀及超出安全整数范围的值。
 * 失败抛 VALIDATION_BLOCKED（reason='invalid_spec_revision_format'）；details 不回显原始文本。
 */
export function parseSpecRevision(text: string): number {
  if (!isCanonicalSpecRevisionText(text)) {
    throw new ResearchCoreError(
      VALIDATION_BLOCKED,
      'task_spec_revision 文本不符合规范非负十进制整数格式（N02 §6.3）',
      {
        details: {
          reason: 'invalid_spec_revision_format',
          direction: 'decode',
        },
      },
    );
  }
  return Number(text);
}

/**
 * 显式比较整数 task.spec_revision 与文本 research_snapshot.task_spec_revision。
 * 两侧均先经规范编解码校验，避免隐式类型转换；任一侧格式不合法抛 VALIDATION_BLOCKED。
 */
export function specRevisionEquals(integerRevision: number, snapshotTextRevision: string): boolean {
  const canonicalFromInt = formatSpecRevision(integerRevision);
  const parsedFromText = parseSpecRevision(snapshotTextRevision);
  return canonicalFromInt === formatSpecRevision(parsedFromText);
}
