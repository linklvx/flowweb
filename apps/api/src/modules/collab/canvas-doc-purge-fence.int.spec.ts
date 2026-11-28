// apps/api/src/modules/collab/canvas-doc-purge-fence.int.spec.ts
// Y6 T16（spec §3.2「维护关闸的接线（收口 2：正确性落 DELETE，调用方跳过只是优化）」/ 用例 32⑤⑥）：
// 删行栅栏落 DELETE 谓词 + hydrateWithRecovery 前置判闸——真 PG int 池。
// 六档：
//  ①闸持有 + 直调 purgeBelow → CanvasDocUpdate 行数不变（正确性在 DELETE 谓词，不是调用方跳过）。
//  ②同一调用下 CanvasDocCoalesced 行数不变（第二批 DELETE 同形谓词）。
//  ③deletedRows 如实返回 0（契约=本次实删真值；批循环首轮 n=0<batch 即 break）。
//  ④清闸后同坐标再调 → 正常删、deletedRows>0（谓词只判闸，不误伤正常路径；含侧表）。
//  ⑤闸持有期间 pruneSnapshots 仍删非目标快照行（超出 K 的旧 rev 照常收敛——不是整段跳过）。
//  ⑥闸持有 + 可重试装载错误（P2028）→ repo.compact 零调用 + WARN 记跳过 + 收紧预算重试装载仍执行。
// RED 实况（实现前）：①②③ 红（现码无闸谓词——行被删/deletedRows>0）、⑥ 红（compact 被调用）；
//   ④⑤ 绿（回归锁——④ 证明清闸即恢复，⑤ 证明 prune 不受闸影响）。
// 运行：DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" pnpm exec vitest run -c vitest.int.config.ts src/modules/collab/canvas-doc-purge-fence.int.spec.ts
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';
import { CANVAS_DOC_SCHEMA_VERSION } from '@flowweb/shared';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { ensureProjectFixture, cleanupProjectFixture } from '../../test-utils/db-fixtures';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;
const PID = 'y6-t16-purge-fence-int';
const GEN = 1;
const GATE = 'maint-y6-t16-purge-fence';

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

maybe('Y6 T16 删行栅栏落 DELETE 谓词 + hydrateWithRecovery 前置判闸（真 PG）', () => {
  const prisma = new PrismaClient();
  const repo = new CanvasDocUpdateRepository(prisma as never);

  beforeAll(async () => { await ensureProjectFixture(prisma, PID); });
  beforeEach(async () => {
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_KEEP', '2');   // ⑤ 用 K=2 固定删除域（env 读面调用期取值）
    await prisma.canvasDocCoalesced.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDocUpdate.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDoc.deleteMany({ where: { projectId: PID } });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    await cleanupProjectFixture(prisma, PID);
    await prisma.$disconnect();
  });

  /** 造 doc 行（pgSeq=5/指针 rev0；maintenanceId 可带闸）。 */
  async function seedDoc(o: { maintenanceId?: string | null; currentSnapshotRev?: bigint } = {}): Promise<void> {
    await prisma.canvasDoc.create({ data: {
      projectId: PID, generation: GEN, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
      pgSeq: 5n, walCheckpointSeq: 5n, currentSnapshotRev: o.currentSnapshotRev ?? 0n,
      maintenanceId: o.maintenanceId ?? null,
    } });
  }

  /** 3 条小增量行（seq 1..3——purgeBelow 只做删除面，update 字节任意合法 Bytes）。 */
  async function seedUpdates(fromSeq: number, count: number): Promise<void> {
    const rows = [];
    for (let i = 0; i < count; i++) {
      const seq = BigInt(fromSeq + i);
      rows.push({
        projectId: PID, generation: GEN, seq, firstWalSeq: seq, frameCount: 1,
        updateHash: sha256(Buffer.from(`${PID}:${GEN}:${seq}`)), update: Buffer.alloc(10, Number(seq % 256n)),
      });
    }
    await prisma.canvasDocUpdate.createMany({ data: rows });
  }

  /** 被吞行侧表行（T30b 形态：seq>sourceSeq 异 seq——purgeBelow 同 seq 区间顺带删）。 */
  async function seedCoalesced(seq: bigint, sourceSeq: bigint): Promise<void> {
    await prisma.canvasDocCoalesced.create({ data: {
      projectId: PID, generation: GEN, seq, updateHash: sha256(Buffer.from(`coalesced:${PID}:${seq}`)),
      sourceSeq, reason: 't30b-coalesced',
    } });
  }

  async function seedSnapshot(generation: number, rev: bigint): Promise<void> {
    const state = Buffer.from([generation & 0xff, Number(rev) & 0xff]);
    await prisma.canvasDocSnapshot.create({ data: {
      projectId: PID, generation, snapshotRev: rev, stateSeq: rev, state,
      stateHash: sha256(state), vacuumEpoch: 0, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
    } });
  }

  // ═══ ① 闸持有：主表行不删 ═══
  it('① 闸持有 + 直调 purgeBelow → CanvasDocUpdate 行数不变（谓词在 DELETE 上）', async () => {
    await seedDoc({ maintenanceId: GATE });
    await seedUpdates(1, 3);
    expect(await prisma.canvasDocUpdate.count({ where: { projectId: PID } })).toBe(3);

    await repo.purgeBelow(PID, GEN, 5n);

    expect(await prisma.canvasDocUpdate.count({ where: { projectId: PID } }), '闸持有期间直调 purgeBelow 不得删行').toBe(3);
  });

  // ═══ ② 闸持有：侧表行不删 ═══
  it('② 闸持有 → CanvasDocCoalesced 行数不变（第二批 DELETE 同形谓词）', async () => {
    await seedDoc({ maintenanceId: GATE });
    await seedUpdates(1, 3);
    await seedCoalesced(2n, 1n);
    expect(await prisma.canvasDocCoalesced.count({ where: { projectId: PID } })).toBe(1);

    await repo.purgeBelow(PID, GEN, 5n);

    expect(await prisma.canvasDocCoalesced.count({ where: { projectId: PID } }), '闸持有期间侧表行不得删').toBe(1);
  });

  // ═══ ③ 闸持有：返回值如实 0 ═══
  it('③ 闸持有 → deletedRows 如实返回 0（契约=本次实删真值）', async () => {
    await seedDoc({ maintenanceId: GATE });
    await seedUpdates(1, 3);

    expect(await repo.purgeBelow(PID, GEN, 5n)).toBe(0);
  });

  // ═══ ④ 清闸后恢复正常删除 ═══
  it('④ 清闸后同坐标调 → 正常删、deletedRows>0（含侧表删净）', async () => {
    await seedDoc({ maintenanceId: GATE });
    await seedUpdates(1, 3);
    await seedCoalesced(2n, 1n);
    await prisma.canvasDoc.update({ where: { projectId: PID }, data: { maintenanceId: null } });

    const n = await repo.purgeBelow(PID, GEN, 5n);

    expect(n, '清闸后实删 3 行').toBe(3);
    expect(await prisma.canvasDocUpdate.count({ where: { projectId: PID } })).toBe(0);
    expect(await prisma.canvasDocCoalesced.count({ where: { projectId: PID } }), '侧表同域删净').toBe(0);
  });

  // ═══ ⑤ 非目标行仍收敛（证明不是整段跳过）═══
  it('⑤ 闸持有期间 pruneSnapshots 仍删非目标快照行（超出 K 的旧 rev 照常收敛）', async () => {
    await seedDoc({ maintenanceId: GATE, currentSnapshotRev: 4n });
    for (const rev of [1n, 2n, 3n, 4n]) await seedSnapshot(GEN, rev);

    await repo.pruneSnapshots(PID, GEN, 4n);   // K=2 → 当代 top {3,4}；rev1/2 是删除域

    const revs = (await prisma.canvasDocSnapshot.findMany({
      where: { projectId: PID, generation: GEN }, select: { snapshotRev: true }, orderBy: { snapshotRev: 'asc' },
    })).map((r) => r.snapshotRev);
    expect(revs, '闸持有不阻断 pruneSnapshots 的非目标行收敛').toEqual([3n, 4n]);
  });

  // ═══ ⑥ hydrateWithRecovery 前置判闸（用例 32⑥）═══
  it('⑥ 闸持有 + 可重试装载错误 → compact 零调用 + WARN 记跳过 + 收紧预算重试装载仍执行', async () => {
    await seedDoc({ maintenanceId: GATE });
    await seedUpdates(1, 3);
    const loadSpy = vi.spyOn(repo, 'loadForHydration')
      .mockRejectedValueOnce(Object.assign(new Error('Transaction query timeout'), { code: 'P2028' }));
    const compactSpy = vi.spyOn(repo, 'compact').mockResolvedValue({
      compacted: true, snapshotBytes: 0, deletedRows: 0, tombstoneBytes: 0, snapshotRev: 0n, stateSeq: 0n, purgeBelowSeq: 0n,
    });
    const warnSpy = vi.spyOn((repo as unknown as { logger: { warn: (msg: string) => void } }).logger, 'warn');

    const h = await repo.hydrateWithRecovery(PID);

    expect(compactSpy, '维护关闸持有 ⇒ 自愈 compact 必须跳过').not.toHaveBeenCalled();
    expect(loadSpy, '首败 + 重试恰两次').toHaveBeenCalledTimes(2);
    expect(loadSpy).toHaveBeenLastCalledWith(PID, { timeoutMs: 2_000, maxWaitMs: 500 });
    expect(h.updates.length, '重试装载仍执行（收紧预算）').toBe(3);
    const skipWarns = warnSpy.mock.calls.filter((c) => /维护|maintenance/i.test(String(c[0])));
    expect(skipWarns.length, 'WARN 记录 compact 因维护关闸跳过').toBeGreaterThan(0);
  });
});
