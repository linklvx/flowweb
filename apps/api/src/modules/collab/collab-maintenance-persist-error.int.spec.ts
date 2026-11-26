// apps/api/src/modules/collab/collab-maintenance-persist-error.int.spec.ts
// Y6 T5（spec §3.3.5 A1）：persistError 持锁写+缺行抛出；resume() 的 FAILED→VERIFYING 写持锁。
// 用例 41 的 ④⑤ 两档（①③ 依赖 T11 才落地的 run() 入口代数判据——归 T11，本文件不写）。
//  ④ resume()：stage='FAILED' 且 CanvasDoc.generation>=targetGeneration 的 restore op → 重新读库
//    stage='VERIFYING'。A1 前必红：裸 delegate 写被测试态写门拒（WriteLockRequiredError）。
//  ⑤ persistError：op 不存在 → 抛 PERSIST_ERROR_NO_OP（不静默）；真实行调用后重新读库
//    stage='FAILED'、error 含 'VERIFYING: boom'。A1 前必红：.catch(()=>{}) 吞写门错、库行停在原 stage。
// 写门布景：service 注入真 PrismaService（测试态 writeGateProxy 生效=A1 病灶面）；夹具行走裸
//  PrismaClient（门禁不可见——既有 int 惯例，详见 maintenance-restore-identity.int.spec）。
// 无 DATABASE_URL 自动 skip（int 池惯例）。
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { CollabMaintenanceService } from './collab-maintenance.service';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { PrismaService } from '../../prisma/prisma.service';
import { ensureProjectFixture, cleanupProjectFixture } from '../../test-utils/db-fixtures';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;

const PID = 'y6-t5-persist-error-int';
const uid = (suffix: string) => `y6-t5-${suffix}-${randomUUID().slice(0, 8)}`;

/** persistError 私有面直调形态（结构化 cast 非方括号索引——仓库既有纪律，方括号触 tsc spec 门红）。 */
type PersistErrorFn = { persistError: (maintenanceId: string, stage: string, error: string) => Promise<void> };

maybe('Y6 T5 A1：persistError 持锁 + resume() 持锁（真 PG——用例 41④⑤）', () => {
  const prisma = new PrismaClient();          // 夹具面（绕写门——既有 int 惯例）
  const prismaService = new PrismaService();  // service 面（测试态 writeGateProxy 生效=A1 病灶面）
  const service = new CollabMaintenanceService(prismaService as never, new CanvasDocUpdateRepository(prismaService as never));

  /** 必填基线（stage/status/kind 由各档覆盖）。 */
  const opBase = (maintenanceId: string) => ({
    maintenanceId,
    projectId: PID,
    sourceGeneration: 0,
    targetGeneration: 1,
    schemaVersion: 6,
    cutoffPgSeq: 0n,
    idempotencyKey: `idem-${maintenanceId}`,
  });

  beforeAll(async () => {
    await ensureProjectFixture(prisma, PID);
  });

  beforeEach(async () => {
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDoc.deleteMany({ where: { projectId: PID } });
    // ④ 的 roll-forward 判据=CanvasDoc.generation >= op.targetGeneration（targetGeneration=1）
    await prisma.canvasDoc.create({ data: { projectId: PID, generation: 1 } });
  });

  afterAll(async () => {
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await cleanupProjectFixture(prisma, PID);
    await prisma.$disconnect();
    await prismaService.$disconnect();
  });

  it('④ resume()：stage=FAILED 且 generation>=target 的 restore op → 重新读库 stage=VERIFYING', async () => {
    const mid = uid('resume');
    await prisma.maintenanceOperation.create({
      data: {
        ...opBase(mid),
        kind: 'restore',
        stage: 'FAILED',
        status: 'FAILED',
        restoreGeneration: 1,
        restoreSnapshotRev: 0n,
        restoreStateSeq: 0n,
        restoreConfirmGeneration: 1,
      },
    });
    const r = await service.resume(mid);
    expect(r).toEqual({ ok: true });
    const row = await prisma.maintenanceOperation.findUnique({ where: { maintenanceId: mid } });
    expect(row?.stage).toBe('VERIFYING');
  });

  it('⑤a persistError：op 不存在 → 抛 PERSIST_ERROR_NO_OP（不静默）', async () => {
    const call = service as unknown as PersistErrorFn;
    await expect(call.persistError('nonexistent-maintenance-id', 'VERIFYING', 'boom')).rejects.toThrow(/PERSIST_ERROR_NO_OP/);
  });

  it('⑤b persistError：真实行直接调用 → 重新读库 stage=FAILED、error 含 VERIFYING: boom', async () => {
    const mid = uid('persist');
    await prisma.maintenanceOperation.create({ data: { ...opBase(mid), stage: 'VERIFYING', status: 'ACTIVE' } });
    const call = service as unknown as PersistErrorFn;
    await call.persistError(mid, 'VERIFYING', 'boom');
    const row = await prisma.maintenanceOperation.findUnique({ where: { maintenanceId: mid } });
    expect(row?.stage).toBe('FAILED');
    expect(row?.error).toContain('VERIFYING: boom');
  });
});
