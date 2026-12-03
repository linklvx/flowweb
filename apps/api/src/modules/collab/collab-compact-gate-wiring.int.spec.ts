// apps/api/src/modules/collab/collab-compact-gate-wiring.int.spec.ts
// Y6 T14（spec §3.1/§3.2 + §4 用例 32①-④/38 尾）：门限接线的真 PG 面——维护关闸三扫（折叠候选 SQL/
// resumePurges/旧代收敛扫描）+ maybeCompact 关闸，以及 stats-error 轮次不写 lastCompactAt（下一 tick
// 立即重试）。keyset 游标逻辑（<50 归零/批末推进）在 unit 文件 collab-compact-poller-gate.spec.ts 用
// prisma mock 断言（真 SQL 只验谓词）。
// 运行：DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" pnpm exec vitest run -c vitest.int.config.ts src/modules/collab/collab-compact-gate-wiring.int.spec.ts
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';
import { register } from 'prom-client';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { CollabCompactPoller } from './collab-compact.poller';
import { CollabPersistenceService, type CollabPersistenceHost } from './collab-persistence.service';
import { ensureProjectFixture, cleanupProjectFixture } from '../../test-utils/db-fixtures';
import { makeSpoolDir } from '../../test-utils/spool-dir';
import { spoolForTest } from '../../test-utils/erasure-fixtures';
import { CANVAS_DOC_SCHEMA_VERSION } from '@flowweb/shared';
import { Logger } from '@nestjs/common';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;
const MAIN = 'y6-t14-gate-int';

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** 最小 host（persistence 直构——collab-persistence.service.spec 同形）。 */
function makeHost(): CollabPersistenceHost {
  return {
    logger: new Logger('y6-t14-gate-int'),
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
  };
}

/** 全局 register 单例累计——断言恒用增量。 */
async function metricValue(name: string, label: { key: string; value: string }): Promise<number> {
  const m = (await register.getMetricsAsJSON()).find((x) => x.name === name) as
    { values: { labels: Record<string, string>; value: number }[] } | undefined;
  return m?.values.find((v) => v.labels[label.key] === label.value)?.value ?? 0;
}

maybe('Y6 T14 门限接线（真 PG——维护关闸/stats-error 重试）', () => {
  const prisma = new PrismaClient();
  const real = new CanvasDocUpdateRepository(prisma as any);
  let dir: string; let cleanup: () => Promise<void>;

  beforeAll(async () => {
    await ensureProjectFixture(prisma, MAIN);
    ({ dir, cleanup } = await makeSpoolDir('y6-t14-gate-int-'));
  });
  beforeEach(async () => {
    await prisma.canvasDocUpdate.deleteMany({ where: { projectId: MAIN } });
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: MAIN } });
    await prisma.canvasDoc.deleteMany({ where: { projectId: MAIN } });
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => {
    await cleanup();
    await cleanupProjectFixture(prisma, MAIN);
    await prisma.$disconnect();
  });

  /** 造 doc 行（gen1/pgSeq=5/指针 rev0；maintenanceId/purgeBelowSeq 可选）。 */
  async function seedDoc(o: { maintenanceId?: string | null; purgeBelowSeq?: bigint | null } = {}): Promise<void> {
    await prisma.canvasDoc.create({
      data: {
        projectId: MAIN, generation: 1, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
        pgSeq: 5n, walCheckpointSeq: 5n, currentSnapshotRev: 0n,
        maintenanceId: o.maintenanceId ?? null, purgeBelowSeq: o.purgeBelowSeq ?? null,
      },
    });
  }

  async function seedSnapshot(generation: number, snapshotRev: bigint, stateSeq: bigint): Promise<void> {
    const state = Buffer.from([generation, Number(snapshotRev % 256n), 7]);
    await prisma.canvasDocSnapshot.create({
      data: {
        projectId: MAIN, generation, snapshotRev, stateSeq,
        state, stateHash: sha256(state), vacuumEpoch: 0, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
      },
    });
  }

  /** 5 条小增量行（seq 1..5，字节 10/条——段二远低于 128KiB：清闸后的 fold 判定落 below-threshold，
   *  不触发真 compact；候选 SQL 的 EXISTS 前提仍命中）。 */
  async function seedRows(): Promise<void> {
    const rows = [];
    for (let i = 1; i <= 5; i++) {
      const seq = BigInt(i);
      rows.push({
        projectId: MAIN, generation: 1, seq, firstWalSeq: seq, frameCount: 1,
        updateHash: sha256(Buffer.from(`${MAIN}:1:${i}`)), update: Buffer.alloc(10, i),
      });
    }
    await prisma.canvasDocUpdate.createMany({ data: rows });
  }

  const oldGenRevs = async (): Promise<bigint[]> =>
    (await prisma.canvasDocSnapshot.findMany({
      where: { projectId: MAIN, generation: 0 }, select: { snapshotRev: true }, orderBy: { snapshotRev: 'asc' },
    })).map((r) => r.snapshotRev);

  /** poller 的 repo 端口 spy：默认委托真 repo（真 SQL 面），compact 可计数。 */
  function makeRepoSpy(o: { readCompactFoldHead?: (pid: string) => Promise<Awaited<ReturnType<CanvasDocUpdateRepository['readCompactFoldHead']>>> } = {}) {
    return {
      resumePurges: vi.fn(() => real.resumePurges()),
      readCompactFoldHead: vi.fn(o.readCompactFoldHead ?? ((pid: string) => real.readCompactFoldHead(pid))),
      readCompactFoldBytes: vi.fn((pid: string, g: number, above: bigint) => real.readCompactFoldBytes(pid, g, above)),
      pruneSnapshots: vi.fn((pid: string, g: number, rev: bigint) => real.pruneSnapshots(pid, g, rev)),
      compact: vi.fn((pid: string) => real.compact(pid)),
    };
  }

  it('①维护关闸（用例 32①-④ 真 SQL）：候选 SQL 不返回/resumePurges 不扫/旧代扫描不 prune/maybeCompact 不折；清闸后旧代收敛', async () => {
    await seedDoc({ maintenanceId: 'maint-y6-t14', purgeBelowSeq: 5n });
    await seedSnapshot(1, 0n, 0n);   // 当代指针行（gen1 rev0）
    await seedSnapshot(0, 1n, 1n);   // 旧代两行：rev2=各代 MAX 恒留，rev1 是收敛删除目标
    await seedSnapshot(0, 2n, 2n);
    await seedRows();
    expect(await oldGenRevs()).toEqual([1n, 2n]);

    const r = makeRepoSpy();
    const poller = new CollabCompactPoller(prisma as never, r as never);
    await poller.tick();

    // ① 折叠候选 SQL 带 maintenanceId IS NULL ⇒ 关闸项目不成候选（head 零读）
    expect(r.readCompactFoldHead).not.toHaveBeenCalledWith(MAIN);
    // ② resumePurges 扫描带 maintenanceId IS NULL ⇒ 不 purge：行全在 + 义务未衰减
    expect(await prisma.canvasDocUpdate.count({ where: { projectId: MAIN } })).toBe(5);
    expect((await prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: MAIN } })).purgeBelowSeq).toBe(5n);
    // ③ 旧代扫描带 maintenanceId IS NULL ⇒ 不 prune：旧代两行全在
    expect(await oldGenRevs()).toEqual([1n, 2n]);
    // ④ maybeCompact 关闸：不调 repo.compact + gate{maintenance}
    const g0 = await metricValue('collab_compact_gate_total', { key: 'result', value: 'maintenance' });
    const svc = new CollabPersistenceService(r as never, spoolForTest(dir));
    svc.bindHost(makeHost());
    await svc.maybeCompact(MAIN);
    // 项目作用域断言：tick/maybeCompact 走全局扫描，共享 dev 库里其他项目（collab-gate-canvas 等）compact 合法
    expect(r.compact).not.toHaveBeenCalledWith(MAIN);
    expect(await metricValue('collab_compact_gate_total', { key: 'result', value: 'maintenance' })).toBe(g0 + 1);

    // 清闸+清义务 → 下一 tick：旧代扫描收敛（rev1 删 / rev2=MAX 留），fold 判定 below-threshold 不折
    await prisma.canvasDoc.update({ where: { projectId: MAIN }, data: { maintenanceId: null, purgeBelowSeq: null } });
    await poller.tick();
    expect(await oldGenRevs()).toEqual([2n]);
    expect(r.compact).not.toHaveBeenCalledWith(MAIN);
    expect(await prisma.canvasDocUpdate.count({ where: { projectId: MAIN } })).toBe(5);   // 未折（字节不足）
  });

  it('②stats-error 轮次不写 lastCompactAt（用例 38 尾）：段一抛错 → 计 stats-error；下一 tick 立即重试（无 60s 静默窗）', async () => {
    await seedDoc();
    await seedSnapshot(1, 0n, 0n);
    await seedRows();
    let calls = 0;
    const r = makeRepoSpy({
      readCompactFoldHead: async (pid: string) => {
        if (pid === MAIN) { calls += 1; throw new Error('injected stats down'); }
        return real.readCompactFoldHead(pid);
      },
    });
    const poller = new CollabCompactPoller(prisma as never, r as never);
    const e0 = await metricValue('collab_compact_poll_tick_total', { key: 'result', value: 'stats-error' });
    const lastMap = (poller as unknown as { lastCompactAt: Map<string, number> }).lastCompactAt;

    await poller.tick();
    expect(calls).toBe(1);
    expect(await metricValue('collab_compact_poll_tick_total', { key: 'result', value: 'stats-error' })).toBe(e0 + 1);
    expect(lastMap.has(MAIN)).toBe(false);
    expect(r.compact).not.toHaveBeenCalledWith(MAIN);

    await poller.tick();   // 立即重试：段一再次被读（台账未落 ⇒ 不落 60s 静默窗）
    expect(calls).toBe(2);
    expect(lastMap.has(MAIN)).toBe(false);
  });
});
