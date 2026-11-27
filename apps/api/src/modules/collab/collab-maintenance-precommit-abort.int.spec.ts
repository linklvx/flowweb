// apps/api/src/modules/collab/collab-maintenance-precommit-abort.int.spec.ts
// Y6 T8（spec §3.3.5 A2 / §0.4-4——用例 42）：提交点前失败落 ABORTED 并解冻。
// 病灶：库是干净的（换代事务整笔回滚），但 run() 外层 catch 一律落 FAILED 且不清 frozen——项目被钉在只读闸上。
// 五档（无 skip）：
//  ① switchingStage 收非 vacuumRowsDrifted 抛错（vacuumReplace 事务整体回滚）→ run() 返回
//    {result:'aborted', detail:'switch-tx-rolled-back'}、frozen 已清、CanvasDoc.generation 不变、增量行集不变、
//    无新快照行、闸已清。kind='maintenance'（隔离面：只有 switchingStage 的收口能产出该 aborted——外层 catch
//    对 maintenance 恒 FAILED，若收口缺失本档必红）。
//  ②′ brief ②③ 的代偿档（控制器 Ruling 3）：REBUILDING 段的恢复真身（T9 落地：`buildRestorePayload`
//    + restoreTargetHash 写事务）任一步抛错 → 外层 catch → {result:'aborted', detail:'restore-rebuild-failed'}、
//    frozen 已清、代数不变、重新读库 stage='ABORTED'。本档注入 `readSnapshotRow` 抛错（真身首步），
//    并断言 `loadForHydration` **零调用**（restore 分支不该装载——T9 的 REBUILDING 不装载契约在此
//    同档锚定，禁「把恢复分支改回先装载再分叉」的静默回退）。
//    与 brief ②③ 同一 catch、同一 detail 固定值：同时覆盖「恢复重建抛错」与「换代前 hash 事务抛错」的落点面。
//  ④ 已提交后（代数 ≥ target）VERIFYING 抛错仍 {result:'failed'} 且 frozen 保留（只许 resume）。
//  ⑤ kind='maintenance' 的外层 catch 保持今天的 FAILED（零改动行为）。
//  ⑥ 库内 SWITCHING 且代数未前进（switch-without-generation 损坏态）→ 持锁 FAILED（重新读库），不误折 ABORTED。
// A1 起 persistError 持锁写且失败抛出——所有 FAILED 断言重新读库（返回值说 FAILED 不可信）。
// frozen 面用公开 isFrozen（禁私有方括号索引——tsc spec 门）。
// 写门布景：service 注入真 PrismaService（测试态 writeGateProxy 生效）；夹具行走裸 PrismaClient（既有 int 惯例）。
// 运行：DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" pnpm exec vitest run -c vitest.int.config.ts src/modules/collab/collab-maintenance-precommit-abort.int.spec.ts
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import { CANVAS_DOC_SCHEMA_VERSION } from '@flowweb/shared';
import type { Logger } from '@nestjs/common';
import { CollabMaintenanceService, type CollabMaintenanceHost } from './collab-maintenance.service';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { PrismaService } from '../../prisma/prisma.service';
import { ensureProjectFixture, cleanupProjectFixture } from '../../test-utils/db-fixtures';
import { createCanvasDoc } from './canvas-doc.factory';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;

const PID = 'y6-t8-precommit-abort-int';
const uid = (suffix: string) => `y6-t8-${suffix}-${randomUUID().slice(0, 8)}`;

const noopLogger = { log: () => {}, warn: () => {}, error: () => {}, debug: () => {}, verbose: () => {}, fatal: () => {} } as unknown as Logger;

maybe('Y6 T8 A2：提交点前失败落 ABORTED 并解冻（真 PG——用例 42）', () => {
  const prisma = new PrismaClient();          // 夹具面（绕写门——既有 int 惯例）
  const prismaService = new PrismaService();  // service 面（测试态 writeGateProxy 生效）
  const repo = new CanvasDocUpdateRepository(prismaService as never);
  const service = new CollabMaintenanceService(prismaService as never, repo);

  const host: CollabMaintenanceHost = {
    logger: noopLogger,
    docConnections: () => [],
    hardClose: () => {},
    thawQuotaAndWait: async () => {},
    isQuotaFrozen: () => false,
    releaseResidentDoc: async () => {},
    switchWalGeneration: async () => {},
    // canonical 重建替身：fresh doc 全量重编码（内容非本档断言面——REBUILDING→SWITCHING 编排即可）
    rebuildDocFaithful: (source) => {
      const fresh = createCanvasDoc();
      try { Y.applyUpdate(fresh, Y.encodeStateAsUpdate(source)); return fresh; }
      catch (e) { fresh.destroy(); throw e; }
    },
    // Y6 T9：恢复档等价断言缝（本档编排面不消费——形态占位满足 host 接口）
    vacuumEquivalent: () => true,
  };
  service.bindHost(host);

  /** 布景 doc：头行（generation 指定）+ 指针快照 (g, rev0) + 可选两行增量（seq 1..2）。 */
  async function seedDoc(generation: number, opts: { updates?: boolean } = {}): Promise<void> {
    const doc = createCanvasDoc();
    const node = new Y.Map(); const data = new Y.Map();
    data.set('model', 'y6-t8-precommit');
    node.set('type', 'textInput'); node.set('data', data);
    doc.getMap('nodes').set('n1', node);
    const state0 = Buffer.from(Y.encodeStateAsUpdate(doc));
    doc.destroy();
    await prisma.$executeRaw`INSERT INTO "CanvasDocSnapshot" ("projectId", generation, "snapshotRev", "stateSeq", state, "stateHash", "vacuumEpoch", "schemaVersion")
      VALUES (${PID}::text, ${generation}::int, 0::bigint, 0::bigint, ${state0}, ${createHash('sha256').update(state0).digest('hex')}::char(64), ${generation}::int, ${CANVAS_DOC_SCHEMA_VERSION}::int) ON CONFLICT DO NOTHING`;
    await prisma.$executeRaw`INSERT INTO "CanvasDoc" ("projectId", generation, "schemaVersion", "updatedAt")
      VALUES (${PID}::text, ${generation}::int, ${CANVAS_DOC_SCHEMA_VERSION}::int, now()) ON CONFLICT DO NOTHING`;
    if (opts.updates) {
      for (const seq of [1n, 2n]) {
        const upd = Buffer.from(Y.encodeStateAsUpdate(createCanvasDoc()));
        await prisma.$executeRaw`INSERT INTO "CanvasDocUpdate" ("projectId", generation, seq, "firstWalSeq", "frameCount", "updateHash", update, "createdAt")
          VALUES (${PID}::text, ${generation}::int, ${seq}::bigint, ${seq}::bigint, 1::int, ${'h' + String(seq).padEnd(63, '0')}::char(64), ${upd}, now()) ON CONFLICT DO NOTHING`;
      }
    }
  }

  /** 必填基线（stage/kind/坐标由各档覆盖）。kind='restore' 行必须四坐标齐（T2 的 CHECK）。 */
  const opBase = (maintenanceId: string) => ({
    maintenanceId,
    projectId: PID,
    sourceGeneration: 0,
    targetGeneration: 1,
    schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
    cutoffPgSeq: 0n,
    idempotencyKey: `idem-${maintenanceId}`,
  });
  const restoreCoords = { restoreGeneration: 0, restoreSnapshotRev: 0n, restoreStateSeq: 0n, restoreConfirmGeneration: 0 };

  /** op 行落库 + CanvasDoc 闸（行级关闸在档——ABORTED 须清、FAILED 须留）。 */
  async function placeOp(mid: string, data: Record<string, unknown>): Promise<void> {
    await prisma.maintenanceOperation.create({ data: { ...opBase(mid), ...data } as never });
    await prisma.canvasDoc.update({ where: { projectId: PID }, data: { maintenanceId: mid } });
  }

  beforeAll(async () => {
    await ensureProjectFixture(prisma, PID);
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    service.clearFrozenForTest();
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await prisma.docAuditEvent.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });   // FK 锚=CanvasProject（doc 删不级联）
    await prisma.canvasDocUpdate.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDoc.deleteMany({ where: { projectId: PID } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    service.clearFrozenForTest();
  });

  afterAll(async () => {
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await prisma.docAuditEvent.deleteMany({ where: { projectId: PID } });
    await cleanupProjectFixture(prisma, PID);
    await prisma.$disconnect();
    await prismaService.$disconnect();
  });

  // ═══ ① switchingStage 事务整体回滚 → 净 ABORTED ═══
  it("① switchingStage：vacuumReplace 抛非 drift 错误 → {result:'aborted', detail:'switch-tx-rolled-back'}、frozen 已清、代数/行集/快照不变、闸已清", async () => {
    const mid = uid('switch-rollback');
    await seedDoc(0, { updates: true });
    await placeOp(mid, { kind: 'maintenance', stage: 'REBUILDING', status: 'ACTIVE' });
    await service.freezeForStage(mid);   // 冻结面在档（净 abort 必须解冻）
    expect(service.isFrozen(PID), '布景前提：frozen 在档').toBe(true);

    const before = {
      generation: (await prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID } })).generation,
      updateSeqs: (await prisma.canvasDocUpdate.findMany({ where: { projectId: PID }, orderBy: { seq: 'asc' }, select: { seq: true } })).map((r) => r.seq),
      snapshotCount: await prisma.canvasDocSnapshot.count({ where: { projectId: PID } }),
    };
    const vacuumSpy = vi.spyOn(repo, 'vacuumReplace').mockRejectedValue(new Error('boom'));

    const run = await service.run(mid, { drainBudgetMs: 50 });

    expect(vacuumSpy).toHaveBeenCalledTimes(1);
    // 修前：异常穿出 switchingStage → 外层 catch → {result:'failed'} 且 frozen 仍在（本断言必红）
    expect(run).toEqual({ result: 'aborted', stage: 'ABORTED', detail: 'switch-tx-rolled-back' });
    expect(service.isFrozen(PID), 'ABORTED 解冻').toBe(false);
    const head = await prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID }, select: { generation: true, maintenanceId: true } });
    expect(head.generation, '代数不变').toBe(before.generation);
    expect(head.maintenanceId, '闸已清').toBeNull();
    expect(
      (await prisma.canvasDocUpdate.findMany({ where: { projectId: PID }, orderBy: { seq: 'asc' }, select: { seq: true } })).map((r) => r.seq),
      '增量行集不变',
    ).toEqual(before.updateSeqs);
    expect(await prisma.canvasDocSnapshot.count({ where: { projectId: PID } }), '无新快照行').toBe(before.snapshotCount);
    const op = await prisma.maintenanceOperation.findUniqueOrThrow({ where: { maintenanceId: mid } });
    expect(op.stage, '重新读库').toBe('ABORTED');
  });

  // ═══ ②′ 外层 catch 的 restore 未提交档（T9 起真身：buildRestorePayload 内部抛错）═══
  it("②′ buildRestorePayload 内部抛错（kind='restore'，未提交）→ {result:'aborted', detail:'restore-rebuild-failed'}、frozen 已清、代数不变、重新读库 stage='ABORTED'", async () => {
    const mid = uid('restore-rebuild');
    await seedDoc(0);
    await placeOp(mid, { ...restoreCoords, kind: 'restore', stage: 'REBUILDING', status: 'ACTIVE' });
    await service.freezeForStage(mid);
    expect(service.isFrozen(PID)).toBe(true);
    // T9 真身注入腿：恢复分支只消费 readSnapshotRow+count（buildRebuildPayload 注入面在恢复档不再被调）
    vi.spyOn(repo, 'readSnapshotRow').mockRejectedValueOnce(new Error('db-down'));
    const loadSpy = vi.spyOn(repo, 'loadForHydration');

    const run = await service.run(mid, {
      buildRebuildPayload: async () => { throw new Error('must-not-be-called'); },
    });

    // 修前：外层 catch 直落 FAILED 且 frozen 未清（库干净却被钉在只读闸——本档必红）
    expect(run).toEqual({ result: 'aborted', stage: 'ABORTED', detail: 'restore-rebuild-failed' });
    expect(loadSpy, '恢复分支不装载（REBUILDING 不装载契约）').not.toHaveBeenCalled();
    expect(service.isFrozen(PID), 'ABORTED 解冻').toBe(false);
    const head = await prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID }, select: { generation: true, maintenanceId: true } });
    expect(head.generation, '代数不变').toBe(0);
    expect(head.maintenanceId, '闸已清').toBeNull();
    const op = await prisma.maintenanceOperation.findUniqueOrThrow({ where: { maintenanceId: mid } });
    expect(op.stage, '重新读库').toBe('ABORTED');
  });

  // ═══ ④ 已提交边界：FAILED 只许 resume ═══
  it('④ 已提交后（代数≥target）VERIFYING 抛错仍 {result:"failed"} 且 frozen 保留（重新读库 stage=FAILED、闸持留）', async () => {
    const mid = uid('verify-fail');
    await seedDoc(1);   // 已换代：generation(1) >= targetGeneration(1)
    // T9：restore 档 VERIFYING 先比维护行列 hash（空=FAILED「restore target hash missing」）——
    // 本档要覆盖「loadForHydration 抛错」的已提交边界，故先放一个非空 hash 让流程走到装载。
    await placeOp(mid, { ...restoreCoords, kind: 'restore', stage: 'VERIFYING', status: 'ACTIVE', restoreTargetHash: 'a'.repeat(64) });
    await service.freezeForStage(mid);
    vi.spyOn(repo, 'loadForHydration').mockRejectedValueOnce(new Error('verify-load-boom'));

    const run = await service.run(mid);

    expect(run).toMatchObject({ result: 'failed', error: 'verify-load-boom' });
    expect(service.isFrozen(PID), '已提交 FAILED=frozen 保留（只读维持）').toBe(true);
    const op = await prisma.maintenanceOperation.findUniqueOrThrow({ where: { maintenanceId: mid } });
    expect(op.stage, '重新读库').toBe('FAILED');
    expect(op.error, '原始 message 进 error（failStage=VERIFYING）').toContain('VERIFYING: verify-load-boom');
    expect((await prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID }, select: { maintenanceId: true } })).maintenanceId, 'FAILED 持留闸').toBe(mid);
  });

  // ═══ ⑤ maintenance 档零改动：外层 catch 恒 FAILED ═══
  it("⑤ kind='maintenance' 外层 catch 保持 FAILED（零改动行为；重新读库 stage=FAILED、frozen 保留）", async () => {
    const mid = uid('maint-outer');
    await seedDoc(0);
    await placeOp(mid, { kind: 'maintenance', stage: 'REBUILDING', status: 'ACTIVE' });
    await service.freezeForStage(mid);

    const run = await service.run(mid, {
      buildRebuildPayload: async () => { throw new Error('maint-boom'); },
    });

    expect(run).toMatchObject({ result: 'failed', error: 'maint-boom' });
    expect(service.isFrozen(PID), 'FAILED 只读维持').toBe(true);
    const op = await prisma.maintenanceOperation.findUniqueOrThrow({ where: { maintenanceId: mid } });
    expect(op.stage, '重新读库').toBe('FAILED');
    expect(op.error).toContain('REBUILDING: maint-boom');
    expect((await prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID }, select: { maintenanceId: true } })).maintenanceId, 'FAILED 持留闸').toBe(mid);
  });

  // ═══ ⑥ 库内 SWITCHING + 代数未前进：持锁 FAILED（转移表禁 SWITCHING→ABORTED）═══
  it('⑥ 库内 SWITCHING 且代数未前进 → 外层 catch 持锁 FAILED（重新读库），不误折成 ABORTED', async () => {
    const mid = uid('switch-without-gen');
    await seedDoc(0);   // 损坏态：stage 已 SWITCHING 但 generation(0) < targetGeneration(1)
    await placeOp(mid, { ...restoreCoords, kind: 'restore', stage: 'SWITCHING', status: 'ACTIVE' });
    await service.freezeForStage(mid);
    // run() 从 SWITCHING 进入走 derivePayloadForResume → loadForHydration；让它在装载处抛错，
    // 使外层 catch 观察到库内 stage 仍是 SWITCHING（=本档要覆盖的分档谓词真值面）。
    vi.spyOn(repo, 'loadForHydration').mockRejectedValueOnce(new Error('derive-boom'));

    const run = await service.run(mid);

    expect(run).toMatchObject({ result: 'failed', error: 'derive-boom' });   // 原始 message 透出（非固定 detail）
    expect(service.isFrozen(PID), 'FAILED 只读维持').toBe(true);
    const op = await prisma.maintenanceOperation.findUniqueOrThrow({ where: { maintenanceId: mid } });
    expect(op.stage, '重新读库——持锁 FAILED，非 ABORTED').toBe('FAILED');
    expect(op.error).toContain('SWITCHING: derive-boom');
    expect(op.error, '不误折 restore-rebuild-failed').not.toContain('restore-rebuild-failed');
    expect((await prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID }, select: { maintenanceId: true } })).maintenanceId, 'FAILED 持留闸').toBe(mid);
  });
});
