// apps/api/src/modules/collab/collab-compact-poller-gate.spec.ts
// Y6 T14（spec §3.1/§3.2 + §4 用例 5/6/7/31/32/38）：compact 门限接线单测——maybeCompact 两段式
// stats 判据（失败不折/不写 lastCompactAt）+ poller keyset 两游标（公平性/年龄门边界）+ 维护关闸
// 调用面 + 最小间隔单源（COMPACT_INTERVAL_MS）与「早退不查库」。unit 面=mock repo/prisma；
// 真 SQL 面（候选 SQL/旧代扫描/resumePurges 的 maintenanceId 谓词）=collab-compact-gate-wiring.int.spec。
// 先红证据：现码 maybeCompact 只有时间门、poller 无游标/无 stats 门——①-⑧ 的 stats 读数与游标断言全红。
// 运行：pnpm --filter @flowweb/api test -- src/modules/collab/collab-compact-poller-gate.spec.ts
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { register } from 'prom-client';
import { CollabPersistenceService, COMPACT_INTERVAL_MS, type CollabPersistenceHost } from './collab-persistence.service';
import { CollabCompactPoller } from './collab-compact.poller';
import type { CompactFoldHead } from './collab-compact-gate';
import { createMockRepo } from '../../test-utils/mock-repo';
import { makeSpoolDir } from '../../test-utils/spool-dir';
import { spoolForTest } from '../../test-utils/erasure-fixtures';

const PID = 'p1';

/** 最小 host（persistence 独立实例化装置——collab-persistence.service.spec 同形）。 */
function makeHost(over: Partial<CollabPersistenceHost> = {}): CollabPersistenceHost {
  return {
    logger: new Logger('y6-t14-gate-test'),
    getDocument: () => undefined,
    docStats: () => ({ loadedDocs: 0, connections: 0, directConns: 0 }),
    onUpdateDelta: () => {},
    onFencedByWrite: vi.fn(async () => {}),
    calibrateTruth: () => undefined,
    observeDocBytes: () => {},
    isIsolated: () => false,
    isServingState: () => true,
    isShuttingDownFlag: () => false,
    onSpoolRecoveredFlip: () => {},
    currentLeaseEpoch: () => null,
    ...over,
  };
}

/** 段一读出形态（默认=行数达标可折——让不含 stats 断言的既有用例保持「时间窗过即折」语义）。 */
const head = (o: Partial<CompactFoldHead> = {}): CompactFoldHead => ({
  generation: 1, stateSeq: 0n, pendingRows: 0, oldestPendingAgeMs: 0, baseBytes: 0, maintenanceId: null, ...o,
});

interface OldGenRow { projectId: string; generation: number; currentSnapshotRev: bigint }

/** poller 装置：$queryRaw 按 SQL 形状分派（frozen_age 聚合/旧代扫描/折叠候选——C2-1 tick 增刷 gauge 面）。 */
function makePoller(o: {
  fold?: string[][];
  oldGen?: OldGenRow[][];
  head?: () => Promise<CompactFoldHead | null>;
  bytes?: number;
} = {}) {
  const fold = [...(o.fold ?? [])];
  const oldGen = [...(o.oldGen ?? [])];
  const prisma = {
    $queryRaw: vi.fn(async (q: TemplateStringsArray, ..._vals: unknown[]) => {
      const sql = q.join('?');
      if (sql.includes('MIN("frozenAt")')) return [{ age: 0 }];                       // C2-1 frozen_age 聚合
      if (sql.includes('"CanvasDocSnapshot" s')) return oldGen.shift() ?? [];           // 旧代收敛扫描
      if (sql.includes('"CanvasDocUpdate" u')) return (fold.shift() ?? []).map((projectId) => ({ projectId }));
      throw new Error(`unexpected SQL: ${sql}`);
    }),
  };
  const repo = {
    resumePurges: vi.fn(async () => 0),
    readCompactFoldHead: vi.fn(o.head ?? (async () => head({ pendingRows: 32 }))),
    readCompactFoldBytes: vi.fn(async () => o.bytes ?? 0),
    pruneSnapshots: vi.fn(async () => undefined),
    compact: vi.fn(async (_pid: string) => ({ compacted: true as const, snapshotBytes: 1, deletedRows: 0, tombstoneBytes: 0, snapshotRev: 1n, stateSeq: 1n, purgeBelowSeq: 1n })),
  };
  const poller = new CollabCompactPoller(prisma as never, repo as never);
  return { poller, repo, prisma };
}

/** 全局 register 单例累计——断言恒用增量。 */
async function metricValue(name: string, label?: { key: string; value: string }): Promise<number> {
  const m = (await register.getMetricsAsJSON()).find((x) => x.name === name) as
    { values: { labels: Record<string, string>; value: number }[] } | undefined;
  if (!m) return 0;
  if (!label) return m.values.reduce((s, v) => s + v.value, 0);
  return m.values.find((v) => v.labels[label.key] === label.value)?.value ?? 0;
}
const gate = (result: string) => metricValue('collab_compact_gate_total', { key: 'result', value: result });
const tickM = (result: string) => metricValue('collab_compact_poll_tick_total', { key: 'result', value: result });

const pidList = (n: number, from = 1): string[] =>
  Array.from({ length: n }, (_, i) => `p${String(from + i).padStart(3, '0')}`);

describe('Y6 T14 门限接线（unit——maybeCompact + poller.tick）', () => {
  let dir: string; let cleanup: () => Promise<void>;
  let repo: ReturnType<typeof createMockRepo>;
  let svc: CollabPersistenceService;

  beforeEach(async () => {
    ({ dir, cleanup } = await makeSpoolDir('y6-t14-gate-'));
    const spool = spoolForTest(dir);
    spool.setOwner('y6-t14-owner');
    repo = createMockRepo();
    svc = new CollabPersistenceService(repo as never, spool);
    svc.bindHost(makeHost());
  });
  afterEach(async () => { vi.useRealTimers(); await cleanup(); vi.restoreAllMocks(); });

  const lastAt = () => (svc as unknown as { lastCompactAt: Map<string, number> }).lastCompactAt;
  const pollerLastAt = (p: CollabCompactPoller) =>
    (p as unknown as { lastCompactAt: Map<string, number> }).lastCompactAt;

  it('①失败不折（用例 5）：段一抛错/段二抛错 → 不调 compact+计 stats-error+调用点不抛；pendingRows=10000 → 段二零调用且 rows 折叠', async () => {
    repo.readCompactFoldHead.mockRejectedValueOnce(new Error('stats down'));
    const g0 = await gate('stats-error');
    await expect(svc.maybeCompact(PID)).resolves.toBeUndefined();   // 调用点不抛（段一 catch 在 maybeCompact 内）
    expect(repo.compact).not.toHaveBeenCalled();
    expect(await gate('stats-error')).toBe(g0 + 1);
    expect(lastAt().has(PID)).toBe(false);   // 失败不写台账（下一轮立即重试）

    repo.readCompactFoldHead.mockResolvedValueOnce(head({ pendingRows: 1, oldestPendingAgeMs: 1_000 }));
    repo.readCompactFoldBytes.mockRejectedValueOnce(new Error('sum down'));
    const g1 = await gate('stats-error');
    await expect(svc.maybeCompact(PID)).resolves.toBeUndefined();   // 段二同上
    expect(repo.compact).not.toHaveBeenCalled();
    expect(await gate('stats-error')).toBe(g1 + 1);

    repo.readCompactFoldHead.mockResolvedValueOnce(head({ pendingRows: 10_000 }));
    repo.readCompactFoldBytes.mockClear();
    const gRows = await gate('rows');
    await svc.maybeCompact(PID);
    expect(repo.readCompactFoldBytes).not.toHaveBeenCalled();   // 行数放行不付 SUM 成本（两段式）
    expect(repo.compact).toHaveBeenCalledTimes(1);
    expect(await gate('rows')).toBe(gRows + 1);
  });

  it('②worker 首 tick 不风暴（用例 6）：lastAt 未播种+1 行+1s 龄+字节不足 → 不折（below-threshold 计）', async () => {
    const { poller, repo: prepo } = makePoller({
      fold: [[PID]],
      head: async () => head({ pendingRows: 1, oldestPendingAgeMs: 1_000 }),
      bytes: 1_000,
    });
    const g = await gate('below-threshold');
    const t = await tickM('skipped-below-threshold');
    await poller.tick();
    expect(prepo.compact).not.toHaveBeenCalled();
    expect(await gate('below-threshold')).toBe(g + 1);
    expect(await tickM('skipped-below-threshold')).toBe(t + 1);
  });

  it('③两侧一致（用例 7）：同一组 lastAt/stats 输入 → maybeCompact 与 poller.tick 对 compact 的决定一致（同时折/同时不折）', async () => {
    const past = Date.now() - 2 * COMPACT_INTERVAL_MS;
    // (a) rows 达标：两侧都折
    lastAt().set(PID, past);
    repo.readCompactFoldHead.mockResolvedValue(head({ pendingRows: 32 }));
    await svc.maybeCompact(PID);
    expect(repo.compact).toHaveBeenCalledTimes(1);
    const p1 = makePoller({ fold: [[PID]], head: async () => head({ pendingRows: 32 }) });
    pollerLastAt(p1.poller).set(PID, past);
    await p1.poller.tick();
    expect(p1.repo.compact).toHaveBeenCalledTimes(1);

    // (b) 行/龄/字节全不足：两侧都不折
    lastAt().set(PID, past);
    repo.readCompactFoldHead.mockResolvedValue(head({ pendingRows: 1, oldestPendingAgeMs: 1_000 }));
    repo.readCompactFoldBytes.mockResolvedValue(1_000);
    await svc.maybeCompact(PID);
    expect(repo.compact).toHaveBeenCalledTimes(1);   // 未增（上一次调用保留）
    const p2 = makePoller({ fold: [[PID]], head: async () => head({ pendingRows: 1, oldestPendingAgeMs: 1_000 }), bytes: 1_000 });
    pollerLastAt(p2.poller).set(PID, past);
    await p2.poller.tick();
    expect(p2.repo.compact).not.toHaveBeenCalled();   // 两侧同时不折（同一纯函数/同一阈值）
  });

  it('④公平性（用例 31）：60 候选 → tick1 前 50（游标=末位）、tick2 余 10（第 51-60 名被 repo.compact 调用）、<批归零', async () => {
    const pids = pidList(60);
    const { poller, repo: prepo, prisma } = makePoller({
      fold: [pids.slice(0, 50), pids.slice(50), []],
    });
    await poller.tick();
    expect(prepo.compact).toHaveBeenCalledTimes(50);
    expect(prepo.compact.mock.calls.map((c) => c[0])).toEqual(pids.slice(0, 50));
    const foldCalls = (): Array<[unknown, ...unknown[]]> =>
      (prisma.$queryRaw.mock.calls as unknown as Array<[unknown, ...unknown[]]>)
        .filter((c) => String(c[0]).includes('"CanvasDocUpdate" u'));
    expect(foldCalls()[0]![1]).toBe('');            // 首轮无游标（projectId > '' = 全表）
    await poller.tick();
    expect(prepo.compact.mock.calls.map((c) => c[0]).slice(50)).toEqual(pids.slice(50));
    expect(foldCalls()[1]![1]).toBe(pids[49]);      // 次轮 keyset=上批末 projectId（> 游标）
    await poller.tick();                             // 上批 10<50 → 游标归 null（下轮从头扫）
    expect(foldCalls()[2]![1]).toBe('');
  });

  it('⑤关闸（用例 32④ 调用面）：maintenanceId 非空 → maybeCompact/poller 都不调 compact 且计 maintenance', async () => {
    repo.readCompactFoldHead.mockResolvedValue(head({ maintenanceId: 'maint-y6-t14' }));
    const g = await gate('maintenance');
    await svc.maybeCompact(PID);
    expect(repo.compact).not.toHaveBeenCalled();
    expect(await gate('maintenance')).toBe(g + 1);

    const p = makePoller({ fold: [[PID]], head: async () => head({ maintenanceId: 'maint-y6-t14' }) });
    const t = await tickM('skipped-maintenance');
    await p.poller.tick();
    expect(p.repo.compact).not.toHaveBeenCalled();
    expect(await tickM('skipped-maintenance')).toBe(t + 1);
    expect(await gate('maintenance')).toBe(g + 2);   // 两侧同发同一 gate 指标
  });

  it('⑥年龄门边界（用例 38）：120 候选 → 三 tick 扫到 101-120；stats-error 不写 lastCompactAt（下一 tick 立即重试）', async () => {
    const pids = pidList(120, 1);
    const { poller, repo: prepo } = makePoller({
      fold: [pids.slice(0, 50), pids.slice(50, 100), pids.slice(100)],
    });
    await poller.tick();
    await poller.tick();
    expect(prepo.compact).toHaveBeenCalledTimes(100);
    await poller.tick();
    expect(prepo.compact.mock.calls.map((c) => c[0]).slice(100)).toEqual(pids.slice(100));

    // stats-error 轮次不更新 lastCompactAt：两次 tick 都读段一（未落入 60s 静默窗）
    let reads = 0;
    const p2 = makePoller({
      fold: [[PID], [PID]],
      head: async () => { reads += 1; throw new Error('stats down'); },
    });
    const e = await tickM('stats-error');
    await p2.poller.tick();
    await p2.poller.tick();
    expect(reads).toBe(2);
    expect(await tickM('stats-error')).toBe(e + 2);
    expect(pollerLastAt(p2.poller).has(PID)).toBe(false);
  });

  it('⑦最小间隔单源（v2 补锚）：两侧都以 imported COMPACT_INTERVAL_MS 为界——59_999ms 早退、60_000ms 放行', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const T = Date.now();
    // api 侧
    lastAt().set(PID, T - (COMPACT_INTERVAL_MS - 1));
    await svc.maybeCompact(PID);
    expect(repo.readCompactFoldHead).not.toHaveBeenCalled();   // 未到间隔=不查库
    expect(repo.compact).not.toHaveBeenCalled();
    lastAt().set(PID, T - COMPACT_INTERVAL_MS);                 // 恰到界=放行
    repo.readCompactFoldHead.mockResolvedValue(head({ pendingRows: 32 }));
    await svc.maybeCompact(PID);
    expect(repo.readCompactFoldHead).toHaveBeenCalledTimes(1);
    expect(repo.compact).toHaveBeenCalledTimes(1);

    // poller 侧（同一判据 + 同一 import 常量）
    const p = makePoller({ fold: [[PID], [PID]], head: async () => head({ pendingRows: 32 }) });
    pollerLastAt(p.poller).set(PID, T - (COMPACT_INTERVAL_MS - 1));
    await p.poller.tick();
    expect(p.repo.readCompactFoldHead).not.toHaveBeenCalled();
    expect(p.repo.compact).not.toHaveBeenCalled();
    pollerLastAt(p.poller).set(PID, T - COMPACT_INTERVAL_MS);
    await p.poller.tick();
    expect(p.repo.readCompactFoldHead).toHaveBeenCalledTimes(1);
    expect(p.repo.compact).toHaveBeenCalledTimes(1);
  });

  it('⑧最小间隔早退不查库（用例 4 接线腿）：lastAt 未到间隔 → readCompactFoldHead 零调用+gate{interval}（两侧同）', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const T = Date.now();
    lastAt().set(PID, T - 1_000);
    const g0 = await gate('interval');
    await svc.maybeCompact(PID);
    expect(repo.readCompactFoldHead).not.toHaveBeenCalled();
    expect(await gate('interval')).toBe(g0 + 1);

    const p = makePoller({ fold: [[PID]] });
    pollerLastAt(p.poller).set(PID, T - 1_000);
    const g1 = await gate('interval');
    await p.poller.tick();
    expect(p.repo.readCompactFoldHead).not.toHaveBeenCalled();
    expect(await gate('interval')).toBe(g1 + 1);
  });

  it('Ruling I：旧代扫描单项目 pruneSnapshots 失败不中断扫描（WARN 吞——后续项目照常 prune）', async () => {
    const { poller, repo: prepo } = makePoller({
      fold: [[]],
      oldGen: [[
        { projectId: 'p1', generation: 2, currentSnapshotRev: 0n },
        { projectId: 'p2', generation: 2, currentSnapshotRev: 0n },
      ]],
    });
    prepo.pruneSnapshots.mockRejectedValueOnce(new Error('prune boom'));
    await expect(poller.tick()).resolves.toBeUndefined();
    expect(prepo.pruneSnapshots).toHaveBeenCalledTimes(2);
    expect(prepo.pruneSnapshots).toHaveBeenNthCalledWith(1, 'p1', 2, 0n);
    expect(prepo.pruneSnapshots).toHaveBeenNthCalledWith(2, 'p2', 2, 0n);   // 前项失败不阻断后续
  });
});
