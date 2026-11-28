// apps/api/src/modules/collab/canvas-doc-snapshot-retention.int.spec.ts
// Y6 T15（spec §3.2 / §0.4-2 / 用例 8/9/10/11——真 PG int 池）：快照保留 K/N + 旧代收敛 + restore 目标行排除。
// 五档：
//  ①K 参数：K=2 当代保 2；K=3 三次「发布→prune」后仍保 3；K=1 钳到 2；K=99 钳到 10（12 rev → 留 10）。
//  ②N 窗口：N=2 最近两代各保 MAX(rev) 一份、更早整代删；N=1 只保上一代。
//  ③pin 豁免：未过期 CanaryPin 引用的当代快照幸存（落出 top-K 也不删）；expiresAt 回拨后下轮收敛。
//  ④旧代收敛（用例 11）：repo 直调 `pruneSnapshots(pid, gen, 0n)` 模拟 postSwitchActions——旧代按 N
//    窗口收敛（窗内各代 MAX + 更早整代删）；同时断言 service.postSwitchActions 真以 (pid,gen,0n) 触发
//    prune（private 直调=hash.spec「TS private 类型化窄面」先例；run() 全链在本档零收益且会引入
//    host/状态机噪声——接线面用 spy 单点钉死）。
//  ⑤restore 目标行排除：未终态 restore op 指向的当代/旧代快照行幸存、其余按 K/N 收敛；终态后下一轮收敛。
// 指标：collab_snapshot_prune_deleted_total{scope}——current=当代 top-K 域实删；old-generation=旧代域实删
//   （currentRev≠0n 调用方）；sweep=旧代域实删（currentRev===0n=postSwitchActions 换代后形态，旧代域归此档）。
// 说明（与 brief 预期的差异）：③⑤ 在 T7 已落地的 pin/restore 谓词上属回归锁——落地即绿；本档仍逐条钉死
//   （K/N 改造不得回退谓词）。
// 运行：DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" pnpm exec vitest run -c vitest.int.config.ts src/modules/collab/canvas-doc-snapshot-retention.int.spec.ts
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { CANVAS_DOC_SCHEMA_VERSION } from '@flowweb/shared';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { CollabMaintenanceService } from './collab-maintenance.service';
import { ensureProjectFixture, cleanupProjectFixture } from '../../test-utils/db-fixtures';
import { collabSnapshotPruneDeletedTotal } from './collab-compact.metrics';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;
const PID = 'y6-t15-snapshot-retention-int';

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

maybe('Y6 T15 快照保留 K/N + 旧代收敛 + restore 目标行排除（真 PG）', () => {
  const prisma = new PrismaClient();
  const repo = new CanvasDocUpdateRepository(prisma as never);

  beforeAll(async () => { await ensureProjectFixture(prisma, PID); });
  beforeEach(async () => {
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await prisma.canaryPin.deleteMany({ where: { projectId: PID } });
    await prisma.docAuditEvent.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDoc.deleteMany({ where: { projectId: PID } });
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await prisma.canaryPin.deleteMany({ where: { projectId: PID } });
    await prisma.docAuditEvent.deleteMany({ where: { projectId: PID } });
    await cleanupProjectFixture(prisma, PID);
    await prisma.$disconnect();
  });

  /** 快照行播种（prune 只消费坐标——state 字节任意合法 Bytes，hash 同步复算）。 */
  async function seedSnapshot(generation: number, rev: bigint): Promise<void> {
    const state = Buffer.from([generation & 0xff, Number(rev) & 0xff]);
    await prisma.canvasDocSnapshot.create({ data: {
      projectId: PID, generation, snapshotRev: rev, stateSeq: rev, state,
      stateHash: sha256(state), vacuumEpoch: 0, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
    } });
  }
  async function seedRevs(generation: number, revs: readonly bigint[]): Promise<void> {
    for (const rev of revs) await seedSnapshot(generation, rev);
  }
  /** 现存快照坐标集合（'g:rev' 字符串——BigInt 排序友好）。 */
  async function coords(): Promise<string[]> {
    const rows = await prisma.canvasDocSnapshot.findMany({ where: { projectId: PID }, select: { generation: true, snapshotRev: true } });
    return rows.map((r) => `${r.generation}:${r.snapshotRev.toString()}`)
      .sort((a, b) => {
        const [ga, ra] = a.split(':').map(Number); const [gb, rb] = b.split(':').map(Number);
        return ga - gb || ra - rb;
      });
  }
  /** scope 指标当前值（prom-client 全局 counter——档内取 before/after 差值）。 */
  async function pruneDeleted(scope: string): Promise<number> {
    const m = await collabSnapshotPruneDeletedTotal.get();
    return m.values.find((v: { labels: Record<string, unknown> }) => v.labels.scope === scope)?.value ?? 0;
  }
  /** restore 维护行（T2 四坐标 CHECK 全覆盖——kind='restore' 四坐标必非空）。 */
  async function placeRestoreOp(generation: number, rev: bigint, stage: 'REBUILDING' | 'COMPLETED'): Promise<string> {
    const maintenanceId = `mt-t15-${randomUUID()}`;
    await prisma.maintenanceOperation.create({ data: {
      maintenanceId, projectId: PID, stage, status: stage === 'COMPLETED' ? 'COMPLETED' : 'ACTIVE', attempt: 0,
      sourceGeneration: generation, targetGeneration: generation + 1, schemaVersion: CANVAS_DOC_SCHEMA_VERSION, cutoffPgSeq: 0n,
      idempotencyKey: `k-t15-${randomUUID()}`,
      kind: 'restore', restoreGeneration: generation, restoreSnapshotRev: rev,
      restoreStateSeq: rev, restoreConfirmGeneration: generation,
    } });
    return maintenanceId;
  }

  // ═══ ① K 参数（用例 8）═══
  it('① K：K=2 保 2；K=3 三次发布后仍保 3；K=1 钳到 2；K=99 钳到 10（12 rev → 留 10）', async () => {
    // K=2（缺省）：「发布→prune」三次后保 top-2
    const currentBefore = await pruneDeleted('current');
    for (const rev of [1n, 2n, 3n]) {
      await seedSnapshot(1, rev);
      await repo.pruneSnapshots(PID, 1, rev);
    }
    expect(await coords(), 'K=2：当代保 2（rev1 删）').toEqual(['1:2', '1:3']);
    expect(await pruneDeleted('current') - currentBefore, 'current scope 记实删 1 行').toBe(1);

    // K=3：三次发布后仍保 3
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_KEEP', '3');
    for (const rev of [1n, 2n, 3n]) {
      await seedSnapshot(1, rev);
      await repo.pruneSnapshots(PID, 1, rev);
    }
    expect(await coords(), 'K=3：三次发布后保 3').toEqual(['1:1', '1:2', '1:3']);

    // K=1：钳到下界 2（不拒启、不破可恢复点）
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_KEEP', '1');
    for (const rev of [1n, 2n, 3n]) {
      await seedSnapshot(1, rev);
      await repo.pruneSnapshots(PID, 1, rev);
    }
    expect(await coords(), 'K=1 钳到 2').toEqual(['1:2', '1:3']);

    // K=99：钳到上界 10（12 rev → 留 top-10=rev2..rev11）
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_KEEP', '99');
    for (let rev = 0n; rev <= 11n; rev++) {
      await seedSnapshot(1, rev);
      await repo.pruneSnapshots(PID, 1, rev);
    }
    const left = await coords();
    expect(left, 'K=99 钳到 10：12 rev 留 10').toHaveLength(10);
    expect(left[0], '最老幸存=rev2（rev0/rev1 删）').toBe('1:2');
    expect(left[left.length - 1]).toBe('1:11');
  }, 20_000);

  // ═══ ② N 窗口（用例 9）═══
  it('② N：N=2 最近两代各保 MAX 一份、更早整代删；N=1 只保上一代', async () => {
    await seedRevs(1, [1n, 2n, 3n]);
    await seedRevs(2, [1n, 2n, 3n]);
    await seedRevs(3, [1n, 2n, 3n]);
    await seedRevs(4, [1n, 2n, 3n]);
    await seedRevs(5, [9n, 10n]);
    const before = await pruneDeleted('old-generation');
    await repo.pruneSnapshots(PID, 5, 10n);   // N=2 → 窗 {3,4}
    expect(await coords(), 'N=2：gen1/2 整代删；gen3/4 各留 MAX=3；当代 top-2').toEqual([
      '3:3', '4:3', '5:9', '5:10',
    ]);
    expect(await pruneDeleted('old-generation') - before, 'old-generation scope=4（gen3/4 各删 2）+6（整代 3+3）=10').toBe(10);

    // N=1 → 窗 {4}：gen1/2/3 整代删
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_OLD_GENERATIONS', '1');
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });
    await seedRevs(1, [1n, 2n, 3n]);
    await seedRevs(2, [1n, 2n, 3n]);
    await seedRevs(3, [1n, 2n, 3n]);
    await seedRevs(4, [1n, 2n, 3n]);
    await seedRevs(5, [9n, 10n]);
    await repo.pruneSnapshots(PID, 5, 10n);
    expect(await coords(), 'N=1：只保上一代 gen4 MAX=3；gen1/2/3 整代删').toEqual([
      '4:3', '5:9', '5:10',
    ]);
  }, 20_000);

  // ═══ ③ pin 豁免（用例 10）═══
  it('③ pin 豁免：未过期 pin 引用的快照落出 top-K 仍幸存；expiresAt 回拨后下轮收敛', async () => {
    await seedRevs(5, [5n, 6n, 7n, 8n, 9n, 10n]);   // K=2 → top {9,10}，候选 5..8
    await prisma.canaryPin.create({ data: {
      projectId: PID, status: 'READY', generation: 5, snapshotRev: 6n, stateSeq: 6n, pgSeqAt: 10n,
      hashVersion: 1, leaseUntil: new Date(Date.now() + 900_000), expiresAt: new Date(Date.now() + 900_000),
    } });
    await repo.pruneSnapshots(PID, 5, 10n);
    expect(await coords(), 'pinned rev6 幸存、非 pinned 候选（5/7/8）照删').toEqual(['5:6', '5:9', '5:10']);
    // 过期后下轮收敛（TTL 语义闭环）
    await prisma.$executeRaw`UPDATE "CanaryPin" SET "expiresAt" = now() - interval '1 second' WHERE "projectId" = ${PID}::text`;
    await repo.pruneSnapshots(PID, 5, 10n);
    expect(await coords(), 'pin 过期 → rev6 按 top-K 收敛').toEqual(['5:9', '5:10']);
  }, 20_000);

  // ═══ ④ 旧代收敛（用例 11）═══
  it('④ 旧代收敛：repo 直调 (pid,gen,0n) 按 N 窗口收敛（整代删）+ scope=sweep；postSwitchActions 以 (pid,gen,0n) 触发 prune', async () => {
    await seedRevs(0, [0n, 1n, 2n]);   // 窗外（current=3,N=2 → gen<1）→ 整代删
    await seedRevs(1, [5n, 9n]);       // 窗内 → 留 MAX=9
    await seedRevs(2, [7n]);           // 窗内单行 → 留
    await seedRevs(3, [10n, 11n, 12n, 13n]);   // 当代 K=2 → 留 12/13
    const sweepBefore = await pruneDeleted('sweep');
    const currentBefore = await pruneDeleted('current');
    await repo.pruneSnapshots(PID, 3, 0n);   // 0n 锚=postSwitchActions 形态
    expect(await coords(), '旧代收敛：gen0 整代删、gen1 留 MAX、gen2 单行留、当代 top-2').toEqual([
      '1:9', '2:7', '3:12', '3:13',
    ]);
    expect(await pruneDeleted('sweep') - sweepBefore, 'sweep scope=旧代域实删 4（gen0 3 行+gen1 1 行）').toBe(4);
    expect(await pruneDeleted('current') - currentBefore, 'current scope=当代实删 2').toBe(2);

    // N=1：只保上一代（gen2）——gen0/gen1 整代删
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_OLD_GENERATIONS', '1');
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });
    await seedRevs(0, [0n, 1n, 2n]);
    await seedRevs(1, [5n, 9n]);
    await seedRevs(2, [7n]);
    await seedRevs(3, [10n, 11n, 12n, 13n]);
    await repo.pruneSnapshots(PID, 3, 0n);
    expect(await coords(), 'N=1：只保 gen2（上一代）+当代 top-2').toEqual(['2:7', '3:12', '3:13']);

    // service 接线（postSwitchActions private 直调——hash.spec「TS private 类型化窄面」先例）：
    // 换代提交后必须真以 (pid,targetGeneration,0n) 触发 prune（sweep 入口）。
    const pruneSpy = vi.fn(async () => undefined);
    const svc = new CollabMaintenanceService({} as never, { pruneSnapshots: pruneSpy } as never);
    await (svc as unknown as { postSwitchActions: (pid: string, g: number) => Promise<void> }).postSwitchActions(PID, 3);
    await new Promise((r) => setTimeout(r, 0));   // fire-and-forget 的 void Promise 微任务落定
    expect(pruneSpy, 'postSwitchActions 触发 pruneSnapshots(pid, targetGeneration, 0n)').toHaveBeenCalledTimes(1);
    expect(pruneSpy).toHaveBeenCalledWith(PID, 3, 0n);
  }, 20_000);

  // ═══ ⑤ restore 目标行排除（用例 11b）═══
  it('⑤ restore 目标行排除：当代与整代删两个域的目标行都幸存、其余按 K/N 收敛；终态后下一轮收敛', async () => {
    // A. 当代域：目标=rev6（K=2 候选域内）
    await seedRevs(5, [5n, 6n, 7n, 8n, 9n, 10n]);
    const midA = await placeRestoreOp(5, 6n, 'REBUILDING');
    await repo.pruneSnapshots(PID, 5, 10n);
    expect(await coords(), '未终态 restore 目标（当代 rev6）幸存；5/7/8 照删').toEqual(['5:6', '5:9', '5:10']);
    await prisma.maintenanceOperation.update({ where: { maintenanceId: midA }, data: { stage: 'COMPLETED', status: 'COMPLETED' } });
    await repo.pruneSnapshots(PID, 5, 10n);
    expect(await coords(), '终态后 rev6 按 top-K 收敛').toEqual(['5:9', '5:10']);

    // B. 整代删域：目标=gen0/rev1（gen0 < current-N → 整代删域）
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await seedRevs(0, [0n, 1n]);
    await seedRevs(5, [9n, 10n]);
    const midB = await placeRestoreOp(0, 1n, 'REBUILDING');
    await repo.pruneSnapshots(PID, 5, 10n);
    expect(await coords(), '整代删域目标（gen0/rev1）幸存、非目标 rev0 删').toEqual(['0:1', '5:9', '5:10']);
    await prisma.maintenanceOperation.update({ where: { maintenanceId: midB }, data: { stage: 'COMPLETED', status: 'COMPLETED' } });
    await repo.pruneSnapshots(PID, 5, 10n);
    expect(await coords(), '终态后整代删域照常收敛').toEqual(['5:9', '5:10']);
  }, 20_000);
});
