// apps/api/src/modules/collab/canvas-doc-snapshot-retention.int.spec.ts
// Y6 T15（spec §3.2 / §0.4-2 / 用例 8/9/10/11——真 PG int 池）：快照保留 K/N + 旧代收敛 + restore 目标行排除。
// 九档：
//  ①K 参数：K=2 当代保 2；K=3 三次「发布→prune」后仍保 3；K=1 钳到 2；K=99 钳到 10（12 rev → 留 10）。
//  ②N 窗口：N=2 最近两代各保 MAX(rev) 一份、更早整代删；N=1 只保上一代。
//  ③pin 豁免（当代域）：未过期 CanaryPin 引用的当代快照幸存（落出 top-K 也不删）；expiresAt 回拨后下轮收敛。
//  ④旧代收敛（用例 11）：repo 直调 `pruneSnapshots(pid, gen, 0n)` 模拟 postSwitchActions——旧代按 N
//    窗口收敛（窗内各代 MAX + 更早整代删）+scope=sweep 分档。
//  ⑤restore 目标行排除：当代域与整代删域的目标行都幸存、其余按 K/N 收敛；终态后下一轮收敛。
//  ⑥I-3 端到端：真 service `run()` 换代（零写入项目）⇒ ①调用序 vacuumReplace < pruneSnapshots；
//    ②库行收敛到 N 规则（旧代 MAX / 更早整代删）——postSwitchActions 的 prune 挪到换代提交前即红。
//  ⑦I-4.1 保留窗域 restore 目标行：窗外无、窗内非 MAX rev 的目标行幸存；终态后下轮删。
//  ⑧I-4.2 保留窗域 pin 豁免：窗内非 MAX rev 的 pinned 行幸存；过期后下轮删。
//  ⑨I-4.3 整代删域 pin 豁免：更早代的 pinned 行幸存、同代非 pinned 行照删；过期后下轮删。
// 指标：collab_snapshot_prune_deleted_total{scope}——current=当代 top-K 域实删；old-generation=旧代域实删
//   （currentRev≠0n 调用方）；sweep=旧代域实删（currentRev===0n=postSwitchActions 换代后形态，旧代域归此档）。
// RED 实况（实现前）：①②④ 红（LIMIT 2 字面量/无 N 窗口/无整代删），③ 绿（T7 pin 谓词已在——本档为
//   回归锁），⑤ 部分红（当代腿绿=回归锁；整代删域腿红=旧实现只留 MAX 不整代删）。
// 运行：DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" pnpm exec vitest run -c vitest.int.config.ts src/modules/collab/canvas-doc-snapshot-retention.int.spec.ts
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import { CANVAS_DOC_SCHEMA_VERSION } from '@flowweb/shared';
import type { Logger } from '@nestjs/common';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { CollabMaintenanceService, type CollabMaintenanceHost } from './collab-maintenance.service';
import { CollabDocRegistryService } from './collab-doc-registry.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ensureProjectFixture, cleanupProjectFixture } from '../../test-utils/db-fixtures';
import { createCanvasDoc } from './canvas-doc.factory';
import { collabSnapshotPruneDeletedTotal } from './collab-compact.metrics';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;
const PID = 'y6-t15-snapshot-retention-int';

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const noopLogger = { log: () => {}, warn: () => {}, error: () => {}, debug: () => {}, verbose: () => {}, fatal: () => {} } as unknown as Logger;

/** 结构性等待（轮询谓词——禁固定 sleep 蒙时序；上限内未达成即断言失败）。 */
async function until(fn: () => Promise<boolean>, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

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
  it('④ 旧代收敛：repo 直调 (pid,gen,0n) 按 N 窗口收敛（整代删）+ scope=sweep', async () => {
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
  }, 20_000);

  // ═══ ⑤ restore 目标行排除（用例 11b）═══
  it('⑤ restore 目标行排除：当代域与整代删域的目标行都幸存、其余按 K/N 收敛；终态后下一轮收敛', async () => {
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

  // ═══ ⑥ I-3 端到端：真 service run() 换代 → 提交序 + 零写入项目库行收敛 ═══
  /** 零写入项目换代端到端装置：真 PrismaService（写门禁生效）+真 repo +真 DR 重建缝。
   *  布景=current=5 的头行 + 旧代快照残留（gen3=窗内两行、gen4=窗内两行、gen2=窗外两行）+当代快照，
   *  **零 CanvasDocUpdate 行**（正是缺口 A 的成因：零写入项目选不中折叠候选）。
   *  驱动=service.run()（kind='restore' 会走 buildRestorePayload；用 maintenance 档 kind 让 REBUILDING
   *  走 canonical 重建）→ switchingStage → vacuumReplace 提交 → postSwitchActions。 */
  async function seedZeroWriteProjectForSwitch(): Promise<void> {
    const doc = createCanvasDoc();
    doc.getMap('nodes').set('n1', new Y.Map([['type', 'textInput']]));
    const state = Buffer.from(Y.encodeStateAsUpdate(doc));
    doc.destroy();
    // 旧代残留（换代前形态）
    await seedRevs(2, [1n, 2n]);   // 窗外（current=5, N=2 → gen<3）→ 整代删
    await seedRevs(3, [1n, 2n]);   // 窗内 → 留 MAX=2
    await seedRevs(4, [1n, 2n]);   // 窗内 → 留 MAX=2
    // 当代指针快照 rev0（vacuumReplace 取号基准读它；stateSeq=maxSeq=0 零行）
    await prisma.canvasDocSnapshot.create({ data: {
      projectId: PID, generation: 5, snapshotRev: 0n, stateSeq: 0n, state,
      stateHash: sha256(state), vacuumEpoch: 0, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
    } });
    await prisma.canvasDoc.create({ data: {
      projectId: PID, generation: 5, schemaVersion: CANVAS_DOC_SCHEMA_VERSION, currentSnapshotRev: 0n, pgSeq: 0n, walCheckpointSeq: 0n,
    } });
  }

  it('⑥ I-3 端到端：service.run() 换代 ⇒ vacuumReplace 先于 pruneSnapshots，且零写入项目旧代按 N 收敛（库行断言）', async () => {
    await seedZeroWriteProjectForSwitch();
    expect(await prisma.canvasDocUpdate.count({ where: { projectId: PID } }), '布景自证：零写入项目').toBe(0);
    expect(await coords(), '布景自证：三代旧代 + 当代 rev0').toEqual([
      '2:1', '2:2', '3:1', '3:2', '4:1', '4:2', '5:0',
    ]);

    const prismaService = new PrismaService();
    try {
      const svcRepo = new CanvasDocUpdateRepository(prismaService as never);
      const registry = new CollabDocRegistryService(svcRepo as never, {} as never);
      const svc = new CollabMaintenanceService(prismaService as never, svcRepo);
      const host: CollabMaintenanceHost = {
        logger: noopLogger,
        docConnections: () => [],
        hardClose: () => {},
        thawQuotaAndWait: async () => {},
        isQuotaFrozen: () => false,
        releaseResidentDoc: async () => {},
        switchWalGeneration: async () => {},
        rebuildDocFaithful: (source) => registry.rebuildDocFaithful(source),
        vacuumEquivalent: (a, b) => registry.vacuumEquivalent(a, b),
      };
      svc.bindHost(host);

      // 提交序锚：两个真 repo 方法都上 spy（wrapper 转发原实现——非 mock 替换）
      const vacuumSpy = vi.spyOn(svcRepo, 'vacuumReplace');
      const pruneSpy = vi.spyOn(svcRepo, 'pruneSnapshots');

      const maintenanceId = `mt-t15-${randomUUID()}`;
      await prisma.maintenanceOperation.create({ data: {
        maintenanceId, projectId: PID, stage: 'REQUESTED', status: 'ACTIVE', attempt: 0,
        sourceGeneration: 5, targetGeneration: 6, schemaVersion: CANVAS_DOC_SCHEMA_VERSION, cutoffPgSeq: 0n,
        idempotencyKey: `k-t15-${randomUUID()}`, kind: 'maintenance',
      } });
      await prisma.canvasDoc.update({ where: { projectId: PID }, data: { maintenanceId } });
      await svc.freezeForStage(maintenanceId);

      const run = await svc.run(maintenanceId);
      expect(run, `run() 应到 COMPLETED（got ${JSON.stringify(run)}）`).toEqual({ result: 'completed', generation: 6 });

      // ① 提交序：vacuumReplace 必须**先于** pruneSnapshots（prune 挪进/挪到换代事务之前即红）
      expect(vacuumSpy, '换代事务真跑一次').toHaveBeenCalledTimes(1);
      expect(pruneSpy, '换代提交后 prune 真跑（fire-and-forget——轮询到落定）').toHaveBeenCalled();
      const vacuumOrder = vacuumSpy.mock.invocationCallOrder[0]!;
      const pruneOrder = pruneSpy.mock.invocationCallOrder[0]!;
      expect(pruneOrder, `prune（#${pruneOrder}）必须在 vacuumReplace（#${vacuumOrder}）之后`).toBeGreaterThan(vacuumOrder);
      // ①′ 第三参钉锚（复审 Important）：`0n` 是 `scope='sweep'` 的选档判据（repository 内
      // `currentRev === 0n ? 'sweep' : 'old-generation'`）——换成 1n 等非零值即静默改档；本处用
      // run() 实际到达的 targetGeneration（=6，与下方库行断言一致）钉死。
      expect(pruneSpy, 'postSwitchActions 必须以 (pid, targetGeneration, 0n) 调用（0n=scope sweep 判据）')
        .toHaveBeenCalledWith(PID, 6, 0n);

      // ② 库行收敛（不是只看 spy 触发——必须看见旧代按 N 规则落定；prune 是 void 异步，等落定再断言）
      // 换代后 current=6、N=2 → 窗 {4,5}：gen4 留 MAX=2、gen5 留 rev0；gen2/gen3 整代删。
      const expectedAfterSwitch = ['4:2', '5:0', '6:0'];
      const converged = await until(async () => JSON.stringify(await coords()) === JSON.stringify(expectedAfterSwitch));
      expect(converged, `旧代应按 N 收敛（实际 ${JSON.stringify(await coords())}）`).toBe(true);
      expect(await coords(), '零写入项目换代后：gen2/gen3 整代删、gen4 留 MAX、gen5 留 rev0、新代 rev0').toEqual(expectedAfterSwitch);
      expect(await prisma.canvasDocSnapshot.count({ where: { projectId: PID, generation: { in: [2, 3] } } }), '窗外整代删净').toBe(0);
    } finally {
      await prismaService.$disconnect();
    }
  }, 40_000);

  // ═══ ⑦ I-4.1 保留窗域 restore 目标行（非 MAX rev）═══
  it('⑦ I-4.1 保留窗域 restore 目标行：窗内非 MAX rev 的未终态目标幸存；终态后下轮删', async () => {
    // current=5, N=2 → 窗 {3,4}；gen4 rev1 是窗内非 MAX（MAX=2）
    await seedRevs(3, [1n, 2n]);
    await seedRevs(4, [1n, 2n]);
    await seedRevs(5, [9n, 10n]);
    const mid = await placeRestoreOp(4, 1n, 'REBUILDING');
    await repo.pruneSnapshots(PID, 5, 10n);
    expect(await coords(), '窗内目标（gen4/rev1）幸存；gen3/rev1 等非 MAX 行按各代 MAX 规则删、各代 MAX 行保留').toEqual([
      '3:2', '4:1', '4:2', '5:9', '5:10',
    ]);
    await prisma.maintenanceOperation.update({ where: { maintenanceId: mid }, data: { stage: 'COMPLETED', status: 'COMPLETED' } });
    await repo.pruneSnapshots(PID, 5, 10n);
    expect(await coords(), '终态后窗内非 MAX 行照常删').toEqual(['3:2', '4:2', '5:9', '5:10']);
  }, 20_000);

  // ═══ ⑧ I-4.2 保留窗域 pin 豁免（非 MAX rev）═══
  it('⑧ I-4.2 保留窗域 pin：窗内非 MAX rev 的 pinned 行幸存；过期后下轮删', async () => {
    await seedRevs(3, [1n, 2n]);
    await seedRevs(4, [1n, 2n]);
    await seedRevs(5, [9n, 10n]);
    await prisma.canaryPin.create({ data: {
      projectId: PID, status: 'READY', generation: 4, snapshotRev: 1n, stateSeq: 1n, pgSeqAt: 10n,
      hashVersion: 1, leaseUntil: new Date(Date.now() + 900_000), expiresAt: new Date(Date.now() + 900_000),
    } });
    await repo.pruneSnapshots(PID, 5, 10n);
    expect(await coords(), '窗内 pinned gen4/rev1 幸存；gen3/rev1 与 gen4 其余非 MAX 行照删').toEqual([
      '3:2', '4:1', '4:2', '5:9', '5:10',
    ]);
    await prisma.$executeRaw`UPDATE "CanaryPin" SET "expiresAt" = now() - interval '1 second' WHERE "projectId" = ${PID}::text`;
    await repo.pruneSnapshots(PID, 5, 10n);
    expect(await coords(), 'pin 过期后窗内非 MAX 行照常删').toEqual(['3:2', '4:2', '5:9', '5:10']);
  }, 20_000);

  // ═══ ⑨ I-4.3 整代删域 pin 豁免 ═══
  it('⑨ I-4.3 整代删域 pin：更早代 pinned 行幸存、同代非 pinned 行照删；过期后下轮删', async () => {
    await seedRevs(2, [1n, 2n]);   // 窗外（current=5, N=2 → gen<3）→ 整代删域
    await seedRevs(5, [9n, 10n]);
    await prisma.canaryPin.create({ data: {
      projectId: PID, status: 'READY', generation: 2, snapshotRev: 1n, stateSeq: 1n, pgSeqAt: 10n,
      hashVersion: 1, leaseUntil: new Date(Date.now() + 900_000), expiresAt: new Date(Date.now() + 900_000),
    } });
    await repo.pruneSnapshots(PID, 5, 10n);
    expect(await coords(), '整代删域 pin 保住 gen2/rev1；同代 rev2 照删').toEqual(['2:1', '5:9', '5:10']);
    await prisma.$executeRaw`UPDATE "CanaryPin" SET "expiresAt" = now() - interval '1 second' WHERE "projectId" = ${PID}::text`;
    await repo.pruneSnapshots(PID, 5, 10n);
    expect(await coords(), 'pin 过期后整代删净').toEqual(['5:9', '5:10']);
  }, 20_000);
});
