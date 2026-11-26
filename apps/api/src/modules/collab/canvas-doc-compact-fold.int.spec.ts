// Y6 T4（spec §3.1）：compact 门限两段式读面（段一 CTE / 段二 SUM）——真 PG int 池。
// ①段一指针快照水位/字节+pendingRows+oldestPendingAgeMs；②maintenanceId 随行；③无 CanvasDoc 行=null
// （Ruling 13——调用方静默跳过）；④段二 octet_length 之和（复用调用方 aboveSeq，不重读快照行）；
// ⑤换届后形态：currentSnapshotRev=0/快照 stateSeq=maxSeq——baseBytes 仍按指针点读非零
// （锁死 v3「baseBytes 与 aboveSeq 共参」退化缺陷）。
// 运行：DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" pnpm exec vitest run -c vitest.int.config.ts src/modules/collab/canvas-doc-compact-fold.int.spec.ts
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { ensureProjectFixture, cleanupProjectFixture } from '../../test-utils/db-fixtures';
import { CANVAS_DOC_SCHEMA_VERSION } from '@flowweb/shared';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;
const PID = 'y6-t4-compact-fold-int';

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const SNAP_BYTES = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));

maybe('Y6 T4 compact 门限读面（真 PG）', () => {
  const prisma = new PrismaClient();
  const repo = new CanvasDocUpdateRepository(prisma as any);

  beforeAll(async () => { await ensureProjectFixture(prisma, PID); });
  beforeEach(async () => {
    await prisma.canvasDocUpdate.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDoc.deleteMany({ where: { projectId: PID } });
  });
  afterAll(async () => {
    await cleanupProjectFixture(prisma, PID);
    await prisma.$disconnect();
  });

  /** 造 doc + 指针快照（stateSeq=100、state 有实际字节）+ 40 条 seq∈(100,140] 行。 */
  async function seedBase(): Promise<void> {
    await prisma.canvasDoc.create({
      data: {
        projectId: PID, generation: 1, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
        pgSeq: 140n, walCheckpointSeq: 140n, currentSnapshotRev: 100n,
      },
    });
    await prisma.canvasDocSnapshot.create({
      data: {
        projectId: PID, generation: 1, snapshotRev: 100n, stateSeq: 100n,
        state: SNAP_BYTES, stateHash: sha256(SNAP_BYTES), vacuumEpoch: 0,
        schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
      },
    });
    await seedRows(101, 40);
  }

  /** 逐帧行（Bytes 长度 10+i——段二 octet_length 断言可复算）。 */
  async function seedRows(fromSeq: number, count: number, generation = 1): Promise<number> {
    const rows = [];
    let total = 0;
    for (let i = 0; i < count; i++) {
      const seq = BigInt(fromSeq + i);
      const update = Buffer.alloc(10 + i, i + 1);
      total += update.length;
      rows.push({
        projectId: PID, generation, seq, firstWalSeq: seq, frameCount: 1,
        updateHash: sha256(Buffer.from(`${PID}:${generation}:${seq}`)), update,
      });
    }
    await prisma.canvasDocUpdate.createMany({ data: rows });
    return total;
  }

  it('①段一：指针快照水位/字节+pendingRows+oldestPendingAgeMs（maintenanceId=null）', async () => {
    await seedBase();
    // 行龄确定性：最老行回拨 2s（createdAt 默认事务 now()——同毫秒竞态不触碰断言）
    await prisma.$executeRaw`
      UPDATE "CanvasDocUpdate" SET "createdAt" = now() - interval '2 seconds'
      WHERE "projectId" = ${PID} AND generation = 1 AND seq = 101`;
    const head = await repo.readCompactFoldHead(PID);
    expect(head).not.toBeNull();
    expect(head!.generation).toBe(1);
    expect(head!.stateSeq).toBe(100n);
    expect(head!.pendingRows).toBe(40);
    expect(head!.oldestPendingAgeMs).toBeGreaterThan(0);
    expect(head!.baseBytes).toBe(SNAP_BYTES.length);
    expect(head!.maintenanceId).toBeNull();
  });

  it('②maintenanceId 置值 → 同一读随行非 null（行级关闸消费面）', async () => {
    await seedBase();
    await prisma.canvasDoc.update({ where: { projectId: PID }, data: { maintenanceId: 'maint-y6-t4' } });
    const head = await repo.readCompactFoldHead(PID);
    expect(head!.maintenanceId).toBe('maint-y6-t4');
  });

  it('③无 CanvasDoc 行 → null（CROSS JOIN 空 h 得零行；Ruling 13 调用方静默跳过）', async () => {
    expect(await repo.readCompactFoldHead(PID)).toBeNull();
  });

  it('④段二：readCompactFoldBytes(aboveSeq=100n)=40 行 octet_length 之和（不重读快照行）', async () => {
    await seedBase();
    expect(await repo.readCompactFoldBytes(PID, 1, 100n)).toBe(1180);   // Σ(10+i), i=0..39
    expect(await repo.readCompactFoldBytes(PID, 1, 140n)).toBe(0);       // 水位之上零行
  });

  it('⑤换代后形态：currentSnapshotRev=0/快照 stateSeq=maxSeq → baseBytes 仍按指针点读非零', async () => {
    await seedBase();
    // 模拟 vacuum 换代产物：新代 g=2、指针 rev=0、rev0 快照 stateSeq=maxSeq(=140)+有字节；
    // 旧代行集随换代整删（CanvasDoc 无 stateSeq 列——stateSeq 真值源=快照行）。
    await prisma.canvasDocUpdate.deleteMany({ where: { projectId: PID, generation: 1 } });
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDoc.update({ where: { projectId: PID }, data: { generation: 2, currentSnapshotRev: 0n } });
    const rev0 = Buffer.alloc(24, 9);
    await prisma.canvasDocSnapshot.create({
      data: {
        projectId: PID, generation: 2, snapshotRev: 0n, stateSeq: 140n,
        state: rev0, stateHash: sha256(rev0), vacuumEpoch: 1,
        schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
      },
    });
    await seedRows(141, 3, 2);
    const head = await repo.readCompactFoldHead(PID);
    expect(head).toMatchObject({ generation: 2, stateSeq: 140n, baseBytes: rev0.length, pendingRows: 3 });
    // 锁死 v3 缺陷：若 baseBytes 与 aboveSeq(stateSeq=140) 共参 → 点读 rev=140 无行 → 0
    expect(head!.baseBytes).toBe(24);
    expect(head!.baseBytes).toBeGreaterThan(0);
  });
});
