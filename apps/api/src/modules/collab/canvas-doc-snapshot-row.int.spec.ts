// Y6 T4（spec §3.3.2/§3.3.1 A5）：快照行点读两面——plain findUnique（T9/REBUILDING）与
// FOR SHARE（T6/T7 关闸事务内，锁活在调用方事务）。⑥命中四列；⑦缺行=null（不折空）；⑧事务内可读
// +直传 prisma 作 tx 亦成功（Prisma 不强制事务——只断言事务内正常，不断言事务外抛错）。
// 运行：DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" pnpm exec vitest run -c vitest.int.config.ts src/modules/collab/canvas-doc-snapshot-row.int.spec.ts
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { ensureProjectFixture, cleanupProjectFixture } from '../../test-utils/db-fixtures';
import { CANVAS_DOC_SCHEMA_VERSION } from '@flowweb/shared';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;
const PID = 'y6-t4-snapshot-row-int';
const REV = 7n;
const STATE = Buffer.from(Array.from({ length: 16 }, (_, i) => 0xa0 + i));
const HASH = createHash('sha256').update(STATE).digest('hex');

maybe('Y6 T4 快照行点读（真 PG）', () => {
  const prisma = new PrismaClient();
  const repo = new CanvasDocUpdateRepository(prisma as any);

  beforeAll(async () => { await ensureProjectFixture(prisma, PID); });
  beforeEach(async () => {
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDoc.deleteMany({ where: { projectId: PID } });
  });
  afterAll(async () => {
    await cleanupProjectFixture(prisma, PID);
    await prisma.$disconnect();
  });

  async function seed(): Promise<void> {
    await prisma.canvasDoc.create({
      data: {
        projectId: PID, generation: 1, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
        pgSeq: REV, walCheckpointSeq: REV, currentSnapshotRev: REV,
      },
    });
    await prisma.canvasDocSnapshot.create({
      data: {
        projectId: PID, generation: 1, snapshotRev: REV, stateSeq: REV,
        state: STATE, stateHash: HASH, vacuumEpoch: 0, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
      },
    });
  }

  it('⑥readSnapshotRow 命中返回四列（state 字节全等/stateSeq bigint/stateHash/schemaVersion）', async () => {
    await seed();
    const row = await repo.readSnapshotRow(PID, 1, REV);
    expect(row).not.toBeNull();
    expect(Buffer.compare(row!.state, STATE)).toBe(0);
    expect(row!.stateSeq).toBe(REV);
    expect(row!.stateHash).toBe(HASH);
    expect(row!.schemaVersion).toBe(CANVAS_DOC_SCHEMA_VERSION);
  });

  it('⑦缺行返回 null（不折空——恢复侧 404 判据）', async () => {
    await seed();
    expect(await repo.readSnapshotRow(PID, 1, REV + 1n)).toBeNull();
    expect(await repo.readSnapshotRow(PID, 9, REV)).toBeNull();
  });

  it('⑧a readSnapshotRowForShare 在调用方事务内读到值（FOR SHARE 锁活于该事务）', async () => {
    await seed();
    const row = await prisma.$transaction(async (tx) => repo.readSnapshotRowForShare(tx, PID, 1, REV));
    expect(row).not.toBeNull();
    expect(Buffer.compare(row!.state, STATE)).toBe(0);
    expect(row!.stateSeq).toBe(REV);
    expect(row!.stateHash).toBe(HASH);
    expect(row!.schemaVersion).toBe(CANVAS_DOC_SCHEMA_VERSION);
  });

  it('⑧b 直传 prisma 作 tx 亦成功（Prisma 不强制事务——仅断言正常返回，锁形态归调用方）', async () => {
    await seed();
    const row = await repo.readSnapshotRowForShare(prisma as any, PID, 1, REV);
    expect(row).not.toBeNull();
    expect(row!.stateSeq).toBe(REV);
  });
});
