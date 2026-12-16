// 操作账本与幂等层的契约测试（v0.2 §7.4、§8.1、§8.2 operation.inspect、§8.3；
// 对象字典 §6.1；验收用例 A22 / A23 / A24）：
//   - A23 幂等：相同幂等键 + 同语义 → replay:true 同一 operation_id；同键不同语义
//     → IDEMPOTENCY_CONFLICT 且带原操作线索；传输噪声键不参与语义 hash；
//   - expected_control_revision → task.control_revision（§8.1）；
//   - 生命周期 accepted → claimLease → markRunning → submitResult，attempt 递增与
//     failed 重试；
//   - A22 租约 generation：过期/取消后回执拒绝；
//   - A24 reconciling：resolveReconciliation 唯一出口，禁止盲目重放；
//   - bumpGeneration、operation.inspect 如实返回、幂等键清理、事务回滚不留半行。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';

import { openDatabase, withTransaction } from '../src/storage.ts';
import { initializeSchema } from '../src/schema.ts';
import { migrateToLatest } from '../src/migrations/index.ts';
import {
  IDEMPOTENCY_CONFLICT,
  REVISION_CONFLICT,
  VALIDATION_BLOCKED,
  ResearchCoreError,
} from '../src/errors.ts';
import {
  TRANSPORT_NOISE_KEYS,
  beginOperation,
  beginOperationInTx,
  bumpGeneration,
  cancelOperation,
  claimLease,
  claimLeaseInTx,
  inspectOperation,
  markReconciling,
  markRunning,
  markRunningInTx,
  purgeExpiredIdempotencyKeys,
  requeueInterruptedOperationInTx,
  resolveReconciliation,
  submitResult,
  submitResultInTx,
} from '../src/operations.ts';

const NOW = '2026-01-01T00:00:00.000Z';

interface TestDb {
  db: DatabaseSync;
  dir: string;
}

/** 每个用例独立的临时目录 + 已初始化 schema 的连接；结束自动清理（Windows 重试删除）。 */
async function withDb(fn: (t: TestDb) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-operations-'));
  const db = openDatabase(path.join(dir, 'test.db'));
  try {
    await initializeSchema(db);
    await fn({ db, dir });
  } finally {
    try {
      db.close();
    } catch {
      // 清理失败不掩盖用例本身的结果
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

function seedProject(db: DatabaseSync, projectId: string): void {
  db.prepare(`INSERT INTO project (project_id, policy_epoch, created_at) VALUES (?, ?, ?)`).run(
    projectId,
    'epoch-0',
    NOW,
  );
}

function seedTask(db: DatabaseSync, projectId: string, taskId: string, controlRevision: number): void {
  db.prepare(
    `INSERT INTO task (project_id, task_id, status, spec_revision, control_revision, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(projectId, taskId, 'Planned', 0, controlRevision, NOW);
}

function count(db: DatabaseSync, sql: string, ...params: (string | number)[]): number {
  const row = db.prepare(sql).get(...params) as { n: number | bigint };
  return Number(row.n);
}

/** 断言 Promise 以指定错误码的 ResearchCoreError 拒绝，并执行补充检查。 */
async function rejectsWithCode(
  run: Promise<unknown> | (() => unknown),
  code: string,
  check?: (error: ResearchCoreError) => void,
): Promise<void> {
  // 同步抛错的函数在这里包装为 async 调用：同步 throw 转为拒绝（assert.rejects 不代为捕获）。
  const actual =
    typeof run === 'function'
      ? (async () => (run as () => unknown)())()
      : (run as Promise<unknown>);
  await assert.rejects(actual, (error: unknown) => {
    assert.ok(error instanceof ResearchCoreError, `期望 ResearchCoreError，实际：${String(error)}`);
    assert.equal((error as ResearchCoreError).code, code);
    if (check) {
      check(error as ResearchCoreError);
    }
    return true;
  });
}

/** 常用起步：种子项目后 beginOperation 一次（replay=false），返回 operation_id。 */
async function beginSeed(db: DatabaseSync, idempotencyKey?: string): Promise<string> {
  const { operation } = await beginOperation(db, {
    project_id: 'prj_1',
    operation_kind: 'source.ingest',
    intent: { task_id: 'task_1', canonical_uri: 'https://example.com/a' },
    idempotency_key: idempotencyKey ?? `key-${count(db, 'SELECT COUNT(*) AS n FROM operation') + 1}`,
  });
  return operation.operation_id;
}

// ---------------------------------------------------------------------------
// A23：幂等键与请求语义 hash
// ---------------------------------------------------------------------------

test('A23 幂等重放：同键同语义（不同键序、不同传输噪声）→ replay:true 同一 operation_id', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    const first = await beginOperation(db, {
      project_id: 'prj_1',
      operation_kind: 'source.ingest',
      intent: { task_id: 'task_1', canonical_uri: 'https://example.com/a', request_id: 'req-1' },
      idempotency_key: 'idem-1',
    });
    assert.equal(first.replay, false);
    assert.equal(first.operation.status, 'accepted');
    assert.equal(first.operation.lease_generation, 0);
    assert.equal(first.operation.attempt, 0);
    assert.equal(first.operation.receipt, undefined);

    // 键插入顺序不同 + 传输噪声不同：语义不变 → replay。
    const second = await beginOperation(db, {
      project_id: 'prj_1',
      operation_kind: 'source.ingest',
      intent: { request_id: 'req-2', request_time: NOW, canonical_uri: 'https://example.com/a', task_id: 'task_1' },
      idempotency_key: 'idem-1',
    });
    assert.equal(second.replay, true);
    assert.equal(second.operation.operation_id, first.operation.operation_id);
    assert.equal(count(db, `SELECT COUNT(*) AS n FROM operation WHERE project_id = 'prj_1'`), 1);

    // 终态后重放：仍返回既有幂等结果（§8.1：不能因状态/revision 变化先拒绝合法重试）。
    await claimLease(db, { project_id: 'prj_1', operation_id: first.operation.operation_id });
    await markRunning(db, { project_id: 'prj_1', operation_id: first.operation.operation_id });
    await submitResult(db, {
      project_id: 'prj_1',
      operation_id: first.operation.operation_id,
      lease_generation: 0,
      outcome: 'succeeded',
      receipt: { blocks: 3 },
    });
    const third = await beginOperation(db, {
      project_id: 'prj_1',
      operation_kind: 'source.ingest',
      intent: { task_id: 'task_1', canonical_uri: 'https://example.com/a' },
      idempotency_key: 'idem-1',
    });
    assert.equal(third.replay, true);
    assert.equal(third.operation.status, 'succeeded');
    assert.deepEqual(third.operation.receipt, { blocks: 3 });
  });
});

test('A23 冲突：同键不同 intent → IDEMPOTENCY_CONFLICT，带 original_operation_id，不执行新语义', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    const first = await beginOperation(db, {
      project_id: 'prj_1',
      operation_kind: 'source.ingest',
      intent: { task_id: 'task_1', canonical_uri: 'https://example.com/a' },
      idempotency_key: 'idem-1',
    });
    await rejectsWithCode(
      beginOperation(db, {
        project_id: 'prj_1',
        operation_kind: 'source.ingest',
        intent: { task_id: 'task_1', canonical_uri: 'https://example.com/b' }, // 语义变化
        idempotency_key: 'idem-1',
      }),
      IDEMPOTENCY_CONFLICT,
      (error) => {
        assert.equal(error.details.original_operation_id, first.operation.operation_id);
        assert.equal(error.details.reason, 'intent_hash_mismatch');
      },
    );
    // 冲突路径不创建新行（A23：不执行新语义）。
    assert.equal(count(db, `SELECT COUNT(*) AS n FROM operation WHERE project_id = 'prj_1'`), 1);
  });
});

test('A23：同键同 intent 但 operation_kind 不同 → IDEMPOTENCY_CONFLICT（kind 属于命令语义）', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    const first = await beginOperation(db, {
      project_id: 'prj_1',
      operation_kind: 'source.ingest',
      intent: { task_id: 'task_1' },
      idempotency_key: 'idem-1',
    });
    await rejectsWithCode(
      beginOperation(db, {
        project_id: 'prj_1',
        operation_kind: 'report.render',
        intent: { task_id: 'task_1' },
        idempotency_key: 'idem-1',
      }),
      IDEMPOTENCY_CONFLICT,
      (error) => {
        assert.equal(error.details.reason, 'operation_kind_mismatch');
        assert.equal(error.details.original_operation_id, first.operation.operation_id);
      },
    );
    assert.equal(count(db, `SELECT COUNT(*) AS n FROM operation WHERE project_id = 'prj_1'`), 1);
  });
});

test('extra_noise_keys 生效：仅额外噪声键不同 → replay；不传则视为语义变化冲突', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    const base = {
      project_id: 'prj_1',
      operation_kind: 'snapshot.seal',
      intent: { task_id: 'task_1', trace_id: 'trace-1' },
      idempotency_key: 'idem-1',
      extra_noise_keys: ['trace_id'],
    };
    const first = await beginOperation(db, base);
    assert.equal(first.replay, false);

    const replay = await beginOperation(db, { ...base, intent: { task_id: 'task_1', trace_id: 'trace-2' } });
    assert.equal(replay.replay, true);
    assert.equal(replay.operation.operation_id, first.operation.operation_id);

    // 不声明 extra_noise_keys 时，trace_id 是业务字段 → 同键不同语义 → 冲突。
    await rejectsWithCode(
      beginOperation(db, {
        project_id: 'prj_1',
        operation_kind: 'snapshot.seal',
        intent: { task_id: 'task_1', trace_id: 'trace-1' },
        idempotency_key: 'idem-1',
      }),
      IDEMPOTENCY_CONFLICT,
    );
  });
});

test('intent_hash 为 64 位小写 hex；默认噪声集为指定 4 键；intent 不可序列化时报 VALIDATION_BLOCKED', async () => {
  await withDb(async ({ db }) => {
    assert.deepEqual([...TRANSPORT_NOISE_KEYS], ['request_id', 'request_time', 'client_nonce', 'request_meta']);
    seedProject(db, 'prj_1');
    const { operation } = await beginOperation(db, {
      project_id: 'prj_1',
      operation_kind: 'source.ingest',
      intent: { task_id: 'task_1', request_meta: { ua: 'x' } },
      idempotency_key: 'idem-1',
    });
    assert.match(operation.intent_hash, /^[0-9a-f]{64}$/);

    // canonical.ts 对 undefined / 非普通对象拒绝（VALIDATION_BLOCKED，错误先于写事务）。
    await rejectsWithCode(
      beginOperation(db, {
        project_id: 'prj_1',
        operation_kind: 'source.ingest',
        intent: { task_id: undefined } as unknown as Record<string, unknown>,
        idempotency_key: 'idem-bad',
      }),
      VALIDATION_BLOCKED,
    );
    assert.equal(count(db, `SELECT COUNT(*) AS n FROM operation WHERE idempotency_key = 'idem-bad'`), 0);
  });
});

// ---------------------------------------------------------------------------
// expected_control_revision（§8.1：expected_revision 对应 control_revision）
// ---------------------------------------------------------------------------

test('expected_control_revision：与 task.control_revision 匹配 → 创建成功', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    seedTask(db, 'prj_1', 'task_1', 3);
    const { operation, replay } = await beginOperation(db, {
      project_id: 'prj_1',
      operation_kind: 'claim.propose',
      intent: { task_id: 'task_1', statement: '判断甲 2.1 支持本地嵌入' },
      idempotency_key: 'idem-1',
      expected_control_revision: { task_id: 'task_1', revision: 3 },
    });
    assert.equal(replay, false);
    assert.equal(operation.status, 'accepted');
  });
});

test('expected_control_revision：不匹配 → REVISION_CONFLICT（control_revision_mismatch），无落行', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    seedTask(db, 'prj_1', 'task_1', 3);
    await rejectsWithCode(
      beginOperation(db, {
        project_id: 'prj_1',
        operation_kind: 'claim.propose',
        intent: { task_id: 'task_1' },
        idempotency_key: 'idem-1',
        expected_control_revision: { task_id: 'task_1', revision: 2 },
      }),
      REVISION_CONFLICT,
      (error) => {
        assert.equal(error.details.reason, 'control_revision_mismatch');
        assert.equal(error.details.current_control_revision, 3);
        assert.equal(error.details.expected_revision, 2);
      },
    );
    assert.equal(count(db, `SELECT COUNT(*) AS n FROM operation WHERE project_id = 'prj_1'`), 0);
  });
});

test('expected_control_revision：task 不存在 → REVISION_CONFLICT（reason=task_not_found）', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    await rejectsWithCode(
      beginOperation(db, {
        project_id: 'prj_1',
        operation_kind: 'claim.propose',
        intent: { task_id: 'task_missing' },
        idempotency_key: 'idem-1',
        expected_control_revision: { task_id: 'task_missing', revision: 0 },
      }),
      REVISION_CONFLICT,
      (error) => {
        assert.equal(error.details.reason, 'task_not_found');
      },
    );
  });
});

test('project 不存在 → VALIDATION_BLOCKED（project_not_found）；重放路径不校验 expected_control_revision', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    seedTask(db, 'prj_1', 'task_1', 1);
    const { operation } = await beginOperation(db, {
      project_id: 'prj_1',
      operation_kind: 'source.ingest',
      intent: { task_id: 'task_1' },
      idempotency_key: 'idem-1',
      expected_control_revision: { task_id: 'task_1', revision: 1 },
    });
    // 归属检查：未登记的项目直接拒绝（§8.1 不能只信任上下文 project_id）。
    await rejectsWithCode(
      beginOperation(db, {
        project_id: 'prj_missing',
        operation_kind: 'source.ingest',
        intent: { task_id: 'task_1' },
        idempotency_key: 'idem-1',
      }),
      VALIDATION_BLOCKED,
      (error) => assert.equal(error.details.reason, 'project_not_found'),
    );
    // §8.1：重放路径不再校验 expected_control_revision（revision 已变化不拒绝合法重试）。
    db.prepare(`UPDATE task SET control_revision = 2 WHERE project_id = 'prj_1' AND task_id = 'task_1'`).run();
    const replay = await beginOperation(db, {
      project_id: 'prj_1',
      operation_kind: 'source.ingest',
      intent: { task_id: 'task_1' },
      idempotency_key: 'idem-1',
      expected_control_revision: { task_id: 'task_1', revision: 1 },
    });
    assert.equal(replay.replay, true);
    assert.equal(replay.operation.operation_id, operation.operation_id);
  });
});

// ---------------------------------------------------------------------------
// 生命周期：accepted → claimLease → markRunning → submitResult；failed 重试
// ---------------------------------------------------------------------------

test('生命周期：accepted → claimLease → markRunning → submitResult succeeded（receipt 落库）', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    const operationId = await beginSeed(db);
    const accepted = inspectOperation(db, { project_id: 'prj_1', operation_id: operationId });
    assert.equal(accepted.status, 'accepted');

    const lease = await claimLease(db, { project_id: 'prj_1', operation_id: operationId });
    assert.deepEqual(lease, { operation_id: operationId, lease_generation: 0, attempt: 1 });
    // 领取不改变状态：状态推进由 markRunning 显式表达（inspect 如实反映 accepted）。
    assert.equal(inspectOperation(db, { project_id: 'prj_1', operation_id: operationId }).status, 'accepted');

    const running = await markRunning(db, { project_id: 'prj_1', operation_id: operationId });
    assert.equal(running.status, 'running');

    const done = await submitResult(db, {
      project_id: 'prj_1',
      operation_id: operationId,
      lease_generation: 0,
      outcome: 'succeeded',
      receipt: { parse_revision_id: 'parse_1', blocks: 5 },
    });
    assert.equal(done.status, 'succeeded');
    assert.deepEqual(done.receipt, { parse_revision_id: 'parse_1', blocks: 5 });

    const inspected = inspectOperation(db, { project_id: 'prj_1', operation_id: operationId });
    assert.equal(inspected.status, 'succeeded');
    assert.deepEqual(inspected.receipt, { parse_revision_id: 'parse_1', blocks: 5 });
    assert.equal(inspected.attempt, 1);
    assert.equal(inspected.lease_generation, 0);
  });
});

test('failed 可重新 claimLease 重试：attempt 递增，generation 不变', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    const operationId = await beginSeed(db);
    await claimLease(db, { project_id: 'prj_1', operation_id: operationId });
    await markRunning(db, { project_id: 'prj_1', operation_id: operationId });
    await submitResult(db, {
      project_id: 'prj_1',
      operation_id: operationId,
      lease_generation: 0,
      outcome: 'failed',
      receipt: { error: 'parse_quality_low' },
    });

    // failed → 再次领取即重试（attempt 1 → 2），generation 不变。
    const retryLease = await claimLease(db, { project_id: 'prj_1', operation_id: operationId });
    assert.equal(retryLease.attempt, 2);
    assert.equal(retryLease.lease_generation, 0);
    await markRunning(db, { project_id: 'prj_1', operation_id: operationId, note: '第二次尝试' });
    const done = await submitResult(db, {
      project_id: 'prj_1',
      operation_id: operationId,
      lease_generation: 0,
      outcome: 'succeeded',
      receipt: { blocks: 4 },
    });
    assert.equal(done.status, 'succeeded');
    assert.equal(done.attempt, 2);
    assert.deepEqual(done.receipt, { blocks: 4 });
  });
});

// ---------------------------------------------------------------------------
// A22：租约 generation 是防旧结果令牌
// ---------------------------------------------------------------------------

test('A22：submitResult 携带过期 generation → REVISION_CONFLICT（lease_generation_mismatch）', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    const operationId = await beginSeed(db);
    const lease = await claimLease(db, { project_id: 'prj_1', operation_id: operationId });
    assert.equal(lease.lease_generation, 0);
    await markRunning(db, { project_id: 'prj_1', operation_id: operationId });

    // 工作进程拿着不存在的 generation=1 提交 → 迟到回执拒绝（A22）。
    await rejectsWithCode(
      submitResult(db, {
        project_id: 'prj_1',
        operation_id: operationId,
        lease_generation: 1,
        outcome: 'succeeded',
        receipt: { stale: true },
      }),
      REVISION_CONFLICT,
      (error) => {
        assert.equal(error.details.reason, 'lease_generation_mismatch');
        assert.equal(error.details.current_lease_generation, 0);
        assert.equal(error.details.provided_lease_generation, 1);
      },
    );
    // 拒绝后状态未被破坏：携带正确 generation 的提交仍成功。
    const done = await submitResult(db, {
      project_id: 'prj_1',
      operation_id: operationId,
      lease_generation: 0,
      outcome: 'succeeded',
      receipt: { ok: true },
    });
    assert.equal(done.status, 'succeeded');
    assert.deepEqual(done.receipt, { ok: true });
  });
});

test('A22：取消后 generation 已递增，旧回执再提交被拒；终态取消幂等', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    const operationId = await beginSeed(db);
    const lease = await claimLease(db, { project_id: 'prj_1', operation_id: operationId });
    assert.equal(lease.lease_generation, 0);

    const cancelled = await cancelOperation(db, { project_id: 'prj_1', operation_id: operationId });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.lease_generation, 1); // 取消提升 generation（§8.1、A22）

    // 旧工作进程（generation=0）迟到回执 → 拒绝。
    await rejectsWithCode(
      submitResult(db, {
        project_id: 'prj_1',
        operation_id: operationId,
        lease_generation: 0,
        outcome: 'succeeded',
        receipt: { late: true },
      }),
      REVISION_CONFLICT,
      (error) => assert.equal(error.details.reason, 'lease_generation_mismatch'),
    );
    // 防御性状态门：即使带上当前 generation，cancelled 也不可提交。
    await rejectsWithCode(
      submitResult(db, {
        project_id: 'prj_1',
        operation_id: operationId,
        lease_generation: 1,
        outcome: 'succeeded',
      }),
      VALIDATION_BLOCKED,
      (error) => assert.equal(error.details.reason, 'invalid_state'),
    );
    // 重复取消幂等：generation 不再递增。
    const again = await cancelOperation(db, { project_id: 'prj_1', operation_id: operationId });
    assert.equal(again.status, 'cancelled');
    assert.equal(again.lease_generation, 1);
  });
});

test('claimLease 状态门：succeeded / reconciling / cancelled 不可领取', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    // succeeded。
    const doneId = await beginSeed(db, 'k-done');
    await claimLease(db, { project_id: 'prj_1', operation_id: doneId });
    await markRunning(db, { project_id: 'prj_1', operation_id: doneId });
    await submitResult(db, {
      project_id: 'prj_1',
      operation_id: doneId,
      lease_generation: 0,
      outcome: 'succeeded',
    });
    await rejectsWithCode(
      claimLease(db, { project_id: 'prj_1', operation_id: doneId }),
      VALIDATION_BLOCKED,
      (error) => assert.equal(error.details.reason, 'invalid_state'),
    );

    // reconciling。
    const recId = await beginSeed(db, 'k-rec');
    await claimLease(db, { project_id: 'prj_1', operation_id: recId });
    await markRunning(db, { project_id: 'prj_1', operation_id: recId });
    await markReconciling(db, { project_id: 'prj_1', operation_id: recId });
    await rejectsWithCode(
      claimLease(db, { project_id: 'prj_1', operation_id: recId }),
      VALIDATION_BLOCKED,
      (error) => assert.equal(error.details.reason, 'invalid_state'),
    );

    // cancelled。
    const cancelId = await beginSeed(db, 'k-cancel');
    await cancelOperation(db, { project_id: 'prj_1', operation_id: cancelId });
    await rejectsWithCode(
      claimLease(db, { project_id: 'prj_1', operation_id: cancelId }),
      VALIDATION_BLOCKED,
      (error) => assert.equal(error.details.reason, 'invalid_state'),
    );
  });
});

// ---------------------------------------------------------------------------
// A24：reconciling 只能经 resolveReconciliation 出口
// ---------------------------------------------------------------------------

test('A24：running → reconciling；盲目 submitResult 被状态门拒绝；resolve 后 inspect 显示终态 + receipt', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    const operationId = await beginSeed(db);
    // accepted 不能直接进 reconciling（只有 running 可迁入）。
    await rejectsWithCode(
      markReconciling(db, { project_id: 'prj_1', operation_id: operationId, note: '外部提交超时' }),
      VALIDATION_BLOCKED,
      (error) => assert.equal(error.details.reason, 'invalid_state'),
    );

    await claimLease(db, { project_id: 'prj_1', operation_id: operationId });
    await markRunning(db, { project_id: 'prj_1', operation_id: operationId });
    const reconciling = await markReconciling(db, {
      project_id: 'prj_1',
      operation_id: operationId,
      note: '外部动作超时，结果不明',
    });
    assert.equal(reconciling.status, 'reconciling');

    // 盲目 submitResult（当前 generation=0）被状态门拒绝：reconciling 不经 submitResult
    // 出口，resolveReconciliation 是唯一出路（A24 禁止盲目重放；待契约确认口径见
    // operations.ts 文件头）。
    await rejectsWithCode(
      submitResult(db, {
        project_id: 'prj_1',
        operation_id: operationId,
        lease_generation: 0,
        outcome: 'succeeded',
        receipt: { blind: true },
      }),
      VALIDATION_BLOCKED,
      (error) => {
        assert.equal(error.details.reason, 'invalid_state');
        assert.equal(error.details.current_status, 'reconciling');
      },
    );

    const resolved = await resolveReconciliation(db, {
      project_id: 'prj_1',
      operation_id: operationId,
      outcome: 'succeeded',
      receipt: { verified_by: 'manual-check', delivered: true },
    });
    assert.equal(resolved.status, 'succeeded');
    assert.deepEqual(resolved.receipt, { verified_by: 'manual-check', delivered: true });

    const inspected = inspectOperation(db, { project_id: 'prj_1', operation_id: operationId });
    assert.equal(inspected.status, 'succeeded');
    assert.deepEqual(inspected.receipt, { verified_by: 'manual-check', delivered: true });

    // 非 reconciling 再 resolve → 拒绝。
    await rejectsWithCode(
      resolveReconciliation(db, {
        project_id: 'prj_1',
        operation_id: operationId,
        outcome: 'failed',
      }),
      VALIDATION_BLOCKED,
      (error) => assert.equal(error.details.reason, 'invalid_state'),
    );
  });
});

test('A24：resolveReconciliation 的 cancelled 出口；reconciling 不可 submit 也不可重跑 running', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    const operationId = await beginSeed(db);
    await claimLease(db, { project_id: 'prj_1', operation_id: operationId });
    await markRunning(db, { project_id: 'prj_1', operation_id: operationId });
    await markReconciling(db, { project_id: 'prj_1', operation_id: operationId });

    const resolved = await resolveReconciliation(db, {
      project_id: 'prj_1',
      operation_id: operationId,
      outcome: 'cancelled',
    });
    assert.equal(resolved.status, 'cancelled');
    assert.equal(resolved.receipt, undefined);

    // 终态后不可再标记 running。
    await rejectsWithCode(
      markRunning(db, { project_id: 'prj_1', operation_id: operationId }),
      VALIDATION_BLOCKED,
      (error) => assert.equal(error.details.reason, 'invalid_state'),
    );
  });
});

// ---------------------------------------------------------------------------
// bumpGeneration（§8.1：修改资料范围 / 授权撤回时提升受影响作业 generation）
// ---------------------------------------------------------------------------

test('bumpGeneration 后旧 generation 提交被拒；可按 idempotency_key 定位；终态 bump 幂等', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    const operationId = await beginSeed(db, 'k-bump');
    const lease = await claimLease(db, { project_id: 'prj_1', operation_id: operationId });
    assert.equal(lease.lease_generation, 0);

    // 授权撤回类事件按 operation_id 提升。
    const bumped = await bumpGeneration(db, { project_id: 'prj_1', operation_id: operationId });
    assert.equal(bumped.operation_id, operationId);
    assert.equal(bumped.lease_generation, 1);

    // 旧租约回执（generation=0）→ 拒绝（A22 同源语义）。
    await rejectsWithCode(
      submitResult(db, {
        project_id: 'prj_1',
        operation_id: operationId,
        lease_generation: 0,
        outcome: 'succeeded',
      }),
      REVISION_CONFLICT,
      (error) => assert.equal(error.details.reason, 'lease_generation_mismatch'),
    );

    // 新 generation 提交成功。
    const done = await submitResult(db, {
      project_id: 'prj_1',
      operation_id: operationId,
      lease_generation: 1,
      outcome: 'succeeded',
      receipt: { ok: true },
    });
    assert.equal(done.status, 'succeeded');

    // 终态 bump：不递增，幂等返回当前值（待契约确认，见 operations.ts 文件头注释）。
    const byKey = await bumpGeneration(db, { project_id: 'prj_1', idempotency_key: 'k-bump' });
    assert.equal(byKey.operation_id, operationId);
    assert.equal(byKey.lease_generation, 1);

    // 恰好提供一个定位键：两个都给或都不给 → 调用方编程错误（异步 API 以拒绝表达）。
    await assert.rejects(
      bumpGeneration(db, {
        project_id: 'prj_1',
        operation_id: operationId,
        idempotency_key: 'k-bump',
      }),
      /恰好提供/,
    );
    await assert.rejects(bumpGeneration(db, { project_id: 'prj_1' }), /恰好提供/);

    // 不存在的操作 → operation_not_found。
    await rejectsWithCode(
      bumpGeneration(db, { project_id: 'prj_1', operation_id: 'op_missing' }),
      VALIDATION_BLOCKED,
      (error) => assert.equal(error.details.reason, 'operation_not_found'),
    );
  });
});

// ---------------------------------------------------------------------------
// inspectOperation（§8.2 operation.inspect）
// ---------------------------------------------------------------------------

test('inspectOperation：accepted 如实返回（不显示成 completed）；不存在 → operation_not_found', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    const operationId = await beginSeed(db);
    const inspected = inspectOperation(db, { project_id: 'prj_1', operation_id: operationId });
    assert.equal(inspected.status, 'accepted'); // §8.1：accepted 不能显示成 completed
    assert.equal(inspected.project_id, 'prj_1');
    assert.equal(typeof inspected.intent_hash, 'string');
    assert.match(inspected.created_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.match(inspected.updated_at, /^\d{4}-\d{2}-\d{2}T/);

    // 跨项目隔离：项目名空间下查不到即拒绝。
    seedProject(db, 'prj_2');
    await rejectsWithCode(
      () => inspectOperation(db, { project_id: 'prj_2', operation_id: operationId }),
      VALIDATION_BLOCKED,
      (error) => assert.equal(error.details.reason, 'operation_not_found'),
    );
    await rejectsWithCode(
      () => inspectOperation(db, { project_id: 'prj_1', operation_id: 'op_missing' }),
      VALIDATION_BLOCKED,
      (error) => assert.equal(error.details.reason, 'operation_not_found'),
    );
  });
});

// ---------------------------------------------------------------------------
// purgeExpiredIdempotencyKeys（§7.4：幂等键保留期由调用方按任务与可重试窗口决定）
// ---------------------------------------------------------------------------

test('purge：只删 before 之前的终态操作；未过期 / 非终态保留；删除数正确；键释放后可新建', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    const okId = await beginSeed(db, 'k-ok'); // → succeeded（过期，删）
    const failId = await beginSeed(db, 'k-fail'); // → failed（过期，删）
    const cancelId = await beginSeed(db, 'k-cancel'); // → cancelled（过期，删）
    const liveId = await beginSeed(db, 'k-live'); // → accepted（非终态，留）
    await submitResult(db, {
      project_id: 'prj_1',
      operation_id: okId,
      lease_generation: 0,
      outcome: 'succeeded',
    });
    await submitResult(db, {
      project_id: 'prj_1',
      operation_id: failId,
      lease_generation: 0,
      outcome: 'failed',
    });
    await cancelOperation(db, { project_id: 'prj_1', operation_id: cancelId });

    // 测试夹具：把 updated_at 回拨到过去，模拟“很久以前完成 / 很久以前建立”。
    for (const id of [okId, failId, cancelId, liveId]) {
      db.prepare(`UPDATE operation SET updated_at = ? WHERE project_id = 'prj_1' AND operation_id = ?`).run(
        '2025-06-01T00:00:00.000Z',
        id,
      );
    }
    // 新建立的 accepted（未过期）：updated_at 是现在。
    const freshId = await beginSeed(db, 'k-fresh');

    // 截止时间在回拨行之后 → 三个终态行被删；accepted（无论多旧）与未过期行保留。
    const deleted = await purgeExpiredIdempotencyKeys(db, {
      project_id: 'prj_1',
      before: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(deleted, 3);
    assert.equal(count(db, `SELECT COUNT(*) AS n FROM operation WHERE project_id = 'prj_1'`), 2);
    assert.equal(inspectOperation(db, { project_id: 'prj_1', operation_id: liveId }).status, 'accepted');
    assert.equal(inspectOperation(db, { project_id: 'prj_1', operation_id: freshId }).status, 'accepted');

    // 早于一切的截止时间 → 0 行。
    const deletedNone = await purgeExpiredIdempotencyKeys(db, {
      project_id: 'prj_1',
      before: '2020-01-01T00:00:00.000Z',
    });
    assert.equal(deletedNone, 0);

    // 幂等键随行删除而释放：同键 + 同语义可重新建立新操作身份（§7.4：显式重新获取
    // 必须用新操作身份——键释放后的新键入由调用方以新幂等键或此处验证的重建完成）。
    const rebuilt = await beginOperation(db, {
      project_id: 'prj_1',
      operation_kind: 'source.ingest',
      intent: { task_id: 'task_1', canonical_uri: 'https://example.com/a' },
      idempotency_key: 'k-ok',
    });
    assert.equal(rebuilt.replay, false);
    assert.notEqual(rebuilt.operation.operation_id, okId);

    // 非法 before 格式拒绝。
    await rejectsWithCode(
      purgeExpiredIdempotencyKeys(db, { project_id: 'prj_1', before: 'not-a-timestamp' }),
      VALIDATION_BLOCKED,
      (error) => assert.equal(error.details.reason, 'invalid_timestamp'),
    );
  });
});

// ---------------------------------------------------------------------------
// 事务回滚：校验或写入失败不留半行（§7.4 短事务）
// ---------------------------------------------------------------------------

test('事务回滚：beginOperation 中途被注入失败 → 不留半行；解除后同键可重试', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    db.exec(`CREATE TRIGGER trg_operations_test_fail_insert
             BEFORE INSERT ON operation
             FOR EACH ROW
             BEGIN
               SELECT RAISE(ABORT, 'injected failure');
             END;`);
    const input = {
      project_id: 'prj_1',
      operation_kind: 'source.ingest',
      intent: { task_id: 'task_1' },
      idempotency_key: 'k-rollback',
    };
    await assert.rejects(beginOperation(db, input), /injected failure/);
    assert.equal(count(db, `SELECT COUNT(*) AS n FROM operation WHERE idempotency_key = 'k-rollback'`), 0);

    db.exec('DROP TRIGGER trg_operations_test_fail_insert');
    const { operation, replay } = await beginOperation(db, input);
    assert.equal(replay, false);
    assert.equal(operation.status, 'accepted');
    assert.equal(count(db, `SELECT COUNT(*) AS n FROM operation WHERE idempotency_key = 'k-rollback'`), 1);
  });
});

test('事务回滚：submitResult 写入被注入失败 → 状态与 attempt 保持原值', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');
    const operationId = await beginSeed(db);
    await claimLease(db, { project_id: 'prj_1', operation_id: operationId }); // attempt=1
    await markRunning(db, { project_id: 'prj_1', operation_id: operationId });

    db.exec(`CREATE TRIGGER trg_operations_test_fail_update
             BEFORE UPDATE OF status ON operation
             FOR EACH ROW
             BEGIN
               SELECT RAISE(ABORT, 'injected update failure');
             END;`);
    await assert.rejects(
      submitResult(db, {
        project_id: 'prj_1',
        operation_id: operationId,
        lease_generation: 0,
        outcome: 'succeeded',
        receipt: { ok: true },
      }),
      /injected update failure/,
    );
    db.exec('DROP TRIGGER trg_operations_test_fail_update');

    const inspected = inspectOperation(db, { project_id: 'prj_1', operation_id: operationId });
    assert.equal(inspected.status, 'running'); // 未被写成 succeeded
    assert.equal(inspected.receipt, undefined); // 未写入 receipt
    assert.equal(inspected.attempt, 1);
    // 解除注入后同一提交成功（STORAGE_BUSY 族之外的业务错误原样抛出后，同幂等语义可重试）。
    const done = await submitResult(db, {
      project_id: 'prj_1',
      operation_id: operationId,
      lease_generation: 0,
      outcome: 'succeeded',
      receipt: { ok: true },
    });
    assert.equal(done.status, 'succeeded');
  });
});

// ---------------------------------------------------------------------------
// N04（N02 §6.4）：*InTx 单事务组合、v2 note 落盘与 purge 引用保护
// ---------------------------------------------------------------------------

test('N04 *InTx 组合：在同一 withTransaction 内串联 begin/claim/running/submit 且异常整笔回滚', async () => {
  await withDb(async ({ db }) => {
    seedProject(db, 'prj_1');

    // 异常时整笔回滚，不留半行。
    await assert.rejects(
      withTransaction(db, () => {
        const begun = beginOperationInTx(db, {
          project_id: 'prj_1',
          operation_kind: 'source.ingest',
          intent: { step: 'rollback-check' },
          idempotency_key: 'k-tx-rollback',
        });
        claimLeaseInTx(db, { project_id: 'prj_1', operation_id: begun.operation.operation_id });
        markRunningInTx(db, { project_id: 'prj_1', operation_id: begun.operation.operation_id });
        throw new Error('boom-after-mark-running');
      }),
      /boom-after-mark-running/,
    );
    assert.equal(count(db, `SELECT COUNT(*) AS n FROM operation WHERE idempotency_key = 'k-tx-rollback'`), 0);

    // 正常单事务组合成功，且 requeueInterruptedOperationInTx 推进 generation 并回置 accepted。
    const opId = await withTransaction(db, () => {
      const begun = beginOperationInTx(db, {
        project_id: 'prj_1',
        operation_kind: 'source.ingest',
        intent: { step: 'atomic-ok' },
        idempotency_key: 'k-tx-ok',
      });
      claimLeaseInTx(db, { project_id: 'prj_1', operation_id: begun.operation.operation_id });
      markRunningInTx(db, { project_id: 'prj_1', operation_id: begun.operation.operation_id });
      const requeued = requeueInterruptedOperationInTx(db, {
        project_id: 'prj_1',
        operation_id: begun.operation.operation_id,
      });
      assert.equal(requeued.status, 'accepted');
      assert.equal(requeued.lease_generation, 1);
      submitResultInTx(db, {
        project_id: 'prj_1',
        operation_id: begun.operation.operation_id,
        lease_generation: 1,
        outcome: 'succeeded',
        receipt: { atomic: true },
      });
      return begun.operation.operation_id;
    });
    const inspected = inspectOperation(db, { project_id: 'prj_1', operation_id: opId });
    assert.equal(inspected.status, 'succeeded');
    assert.equal(inspected.lease_generation, 1);
    assert.deepEqual(inspected.receipt, { atomic: true });
  });
});

test('N04 v2：markRunning / markReconciling 将 note 持久化至 operation_attempt.note，purge 保护被引用的 operation', async () => {
  await withDb(async ({ db, dir }) => {
    await migrateToLatest(db, { backupPath: path.join(dir, 'v1.bak.db') });
    seedProject(db, 'prj_1');

    // 操作 1：有 operation_attempt 引用（不应被 purge 删除，且 note 写入 operation_attempt.note）
    const linkedOpId = await beginSeed(db, 'k-v2-linked');
    const lease = await claimLease(db, { project_id: 'prj_1', operation_id: linkedOpId });
    const fp = 'a'.repeat(64);
    db.prepare(
      `INSERT INTO operation_attempt (
         project_id, operation_id, attempt, generation, control_revision, policy_epoch,
         request_fingerprint, side_effect_class, dispatched_at, external_request_id,
         result_object_id, result_hash, budget_reserved, budget_settled, budget_state,
         status, note, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 0, 'epoch-0', ?, 'external_side_effect', ?, NULL, NULL, NULL, ?, NULL, 'reserved', 'running', NULL, ?, ?)`,
    ).run(
      'prj_1',
      linkedOpId,
      lease.attempt,
      lease.lease_generation,
      fp,
      NOW,
      '{"input_tokens":0,"model_calls":1,"output_tokens":0,"source_bytes":0,"source_count":0}',
      NOW,
      NOW,
    );

    await markRunning(db, {
      project_id: 'prj_1',
      operation_id: linkedOpId,
      note: 'running-attempt-note',
    });
    let attemptRow = db
      .prepare(`SELECT note FROM operation_attempt WHERE project_id = 'prj_1' AND operation_id = ? AND attempt = ?`)
      .get(linkedOpId, lease.attempt) as { note: string | null };
    assert.equal(attemptRow.note, 'running-attempt-note');

    await markReconciling(db, {
      project_id: 'prj_1',
      operation_id: linkedOpId,
      note: 'reconciling-timeout-note',
    });
    attemptRow = db
      .prepare(`SELECT note FROM operation_attempt WHERE project_id = 'prj_1' AND operation_id = ? AND attempt = ?`)
      .get(linkedOpId, lease.attempt) as { note: string | null };
    assert.equal(attemptRow.note, 'reconciling-timeout-note');

    await resolveReconciliation(db, {
      project_id: 'prj_1',
      operation_id: linkedOpId,
      outcome: 'succeeded',
      receipt: { reconciled: true },
    });

    // 操作 2：无任何 v2 表引用的独立过期终态操作（应被 purge 删除）
    const unlinkedOpId = await beginSeed(db, 'k-v2-unlinked');
    await submitResult(db, {
      project_id: 'prj_1',
      operation_id: unlinkedOpId,
      lease_generation: 0,
      outcome: 'succeeded',
    });

    // 回拨两行 updated_at 至过期时间
    for (const id of [linkedOpId, unlinkedOpId]) {
      db.prepare(`UPDATE operation SET updated_at = ? WHERE project_id = 'prj_1' AND operation_id = ?`).run(
        '2025-01-01T00:00:00.000Z',
        id,
      );
    }

    const deleted = await purgeExpiredIdempotencyKeys(db, {
      project_id: 'prj_1',
      before: '2026-01-01T00:00:00.000Z',
    });
    assert.equal(deleted, 1, '仅删除无 v2 引用的过期终态操作，不触发 FK 违规');
    assert.equal(inspectOperation(db, { project_id: 'prj_1', operation_id: linkedOpId }).status, 'succeeded');
    await rejectsWithCode(
      () => inspectOperation(db, { project_id: 'prj_1', operation_id: unlinkedOpId }),
      VALIDATION_BLOCKED,
      (error) => assert.equal(error.details.reason, 'operation_not_found'),
    );
  });
});
