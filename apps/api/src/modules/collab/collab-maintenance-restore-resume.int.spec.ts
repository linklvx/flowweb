// apps/api/src/modules/collab/collab-maintenance-restore-resume.int.spec.ts
// Y6 T11（spec §3.3.5 / §0.4-4——用例 21/21b/22/33 + 用例 41 的 ①③）：`run()` 入口代数判据 + 损坏态。
// fix-round-1（Ruling D / §0.4-10）：判据块只对 **boot 续跑语境** 生效——`run()` opts 新增 `entry?: 'boot'`；
// `resumeActiveOnBoot` 传标记，恢复控制器 POST/resume 不传（新鲜驱动=POST 刚落库的 REQUESTED 与
// REBUILDING/SWITCHING 中间态一律放行到段循环，§3.3.9 POST→run 到终态/§4 用例 40）。
// 判据块位置=readStage 之后、段循环之前（restore 且非终态且 entry='boot' 才判）：
//   committed（CanvasDoc.generation >= targetGeneration）⇒ roll-forward 由现有 stage 分支承载；
//   未提交 ⇒ SWITCHING 档=损坏态落 FAILED（persistError，转移表禁 SWITCHING→ABORTED）；
//   其余未提交 ⇒ ABORTED + 解冻（detail='restore-resume-unsupported'）。
// 六档（无 skip）：
//  ① 单元（用例 33）：run(mid, {entry:'boot'})（不带 buildRebuildPayload）对停在 REBUILDING 且
//     generation < target 的 restore op → {result:'aborted', detail:'restore-resume-unsupported'}、
//     frozen 清、闸清、loadForHydration 零调用。判据只在 boot 杀——测试必须同语境断言。
//  ② 端到端（用例 21）：REBUILDING 段「kill」（=直接造 stage='REBUILDING' 的行）→ resumeActiveOnBoot()
//     → op ABORTED、解冻、generation 不变。走 service 真身路径（resumeActiveOnBoot 传 entry:'boot'）。
//  ②′ fresh 不拦（Ruling D 核心）：同 REBUILDING 未提交坐标、run(mid) 不带 entry → 不 abort
//     （段循环真跑：非 aborted 返回、stage 离开 REBUILDING、若到 COMPLETED 则代数前进）。
//  ③ 损坏态（用例 21b + 41①③）：run(mid, {entry:'boot'}) 手工 stage='SWITCHING' 且代数未前进 →
//     failed + 返回 error 含 'switch-without-generation' + 重新读库 stage='FAILED' + loadForHydration
//     零调用 + 再跑不改写（stage/error/attempt 三列不变）。
//  ④ 不假绿（用例 22）：restoreTargetHash 清空 → VERIFYING FAILED（重新读库）；最新审计是 EXPORTING
//     且 exportHash 与活态读模型 hash **相等** → 仍 FAILED（锁死「禁止回落 EXPORTING 判据」）；失败后
//     CanvasDoc.maintenanceId 仍非空（FAILED 持留=只读维持）。T5 A1 后 persistError 真落库——本档为
//     T9 分支 + A1 的回归锚（修前即绿，非本任务的 RED 面）。
// A1 起 persistError 持锁写且失败抛出——所有 FAILED 断言重新读库（返回值说 FAILED 不可信）。
// 写门布景：service 注入真 PrismaService（测试态 writeGateProxy 生效）；夹具行走裸 PrismaClient（既有 int 惯例）。
// 运行：DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" pnpm exec vitest run -c vitest.int.config.ts src/modules/collab/collab-maintenance-restore-resume.int.spec.ts
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import { CANVAS_DOC_SCHEMA_VERSION, toReadModel } from '@flowweb/shared';
import type { Logger } from '@nestjs/common';
import { CollabMaintenanceService, type CollabMaintenanceHost } from './collab-maintenance.service';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { CollabDocRegistryService } from './collab-doc-registry.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ensureProjectFixture, cleanupProjectFixture } from '../../test-utils/db-fixtures';
import { createCanvasDoc } from './canvas-doc.factory';
import { stableStringify, exportTimelineView, exportThreadsView } from './collab-canary-semantic';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;

const PID = 'y6-t11-restore-resume-int';
const GEN = 3;            // 当前代（sourceGeneration）
const TARGET = GEN + 1;   // 换代目标（targetGeneration）
const uid = (suffix: string) => `y6-t11-${suffix}-${randomUUID().slice(0, 8)}`;
const sha256hex = (b: Buffer) => createHash('sha256').update(b).digest('hex');

const noopLogger = { log: () => {}, warn: () => {}, error: () => {}, debug: () => {}, verbose: () => {}, fatal: () => {} } as unknown as Logger;

/** 单节点 doc 字节（恢复重建/读模型布景——T9 int 同款形态）。 */
function makeState(generation: number): Buffer {
  const doc = createCanvasDoc();
  try {
    const node = new Y.Map(); const data = new Y.Map();
    data.set('model', `y6-t11-restore-${generation}`);
    node.set('type', 'textInput'); node.set('data', data);
    doc.getMap('nodes').set('n1', node);
    return Buffer.from(Y.encodeStateAsUpdate(doc));
  } finally { doc.destroy(); }
}

/** recordsOfHydration({state, updates: [], stateSeq: 0n}) 的 sha256（spec §3.3.4 算法独立复算）。 */
function hashOfState(state: Buffer): string {
  const doc = createCanvasDoc();
  try {
    Y.applyUpdate(doc, new Uint8Array(state));
    const records = toReadModel(doc);
    const payload = {
      nodes: records.nodes as unknown[],
      edges: records.edges as unknown[],
      timelines: stableStringify(exportTimelineView(doc.getMap('timelines'))),
      threads: stableStringify(exportThreadsView(doc.getMap('threads'))),
    };
    return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  } finally { doc.destroy(); }
}

maybe('Y6 T11：run() 入口代数判据 + 损坏态（真 PG——用例 21/21b/22/33 + 41①③）', () => {
  const prisma = new PrismaClient();          // 夹具面（绕写门——既有 int 惯例）
  const prismaService = new PrismaService();  // service 面（测试态 writeGateProxy 生效）
  const repo = new CanvasDocUpdateRepository(prismaService as never);
  const registry = new CollabDocRegistryService(repo as never, {} as never);
  const service = new CollabMaintenanceService(prismaService as never, repo);

  // host 缝走真 DR（=T9 恢复真身；canonical rebuild/等价断言真实语义——「修前会真的续跑到底」的前提）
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
  service.bindHost(host);

  const headOf = () => prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID } });
  const opOf = (mid: string) => prisma.maintenanceOperation.findUnique({ where: { maintenanceId: mid } });

  const opBase = (mid: string) => ({
    maintenanceId: mid, projectId: PID,
    sourceGeneration: GEN, targetGeneration: TARGET,
    schemaVersion: CANVAS_DOC_SCHEMA_VERSION, cutoffPgSeq: 0n,
    idempotencyKey: `idem-${mid}`,
  });
  const restoreCoords = {
    kind: 'restore',
    restoreGeneration: GEN, restoreSnapshotRev: 0n, restoreStateSeq: 0n, restoreConfirmGeneration: GEN,
  };

  /** 头行（指定代）+ 指针快照 (generation, rev0, stateSeq=0) ——无增量行（装载尾为空）。 */
  async function seedDoc(generation: number, state: Buffer): Promise<void> {
    await prisma.canvasDocSnapshot.create({ data: {
      projectId: PID, generation, snapshotRev: 0n, stateSeq: 0n, state,
      stateHash: sha256hex(state), vacuumEpoch: 0, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
    } });
    await prisma.canvasDoc.create({ data: { projectId: PID, generation, schemaVersion: CANVAS_DOC_SCHEMA_VERSION } });
  }

  /** op 行落库 + CanvasDoc 闸（ABORTED 清闸/FAILED 持留由被测代码负责）。 */
  async function placeOp(mid: string, data: Record<string, unknown>): Promise<void> {
    await prisma.maintenanceOperation.create({ data: { ...opBase(mid), ...data } as never });
    await prisma.canvasDoc.update({ where: { projectId: PID }, data: { maintenanceId: mid } });
  }

  /** 轮询到终态（resumeActiveOnBoot 是 void 异步——禁只看返回值）。 */
  async function waitTerminal(mid: string, timeoutMs = 15_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const stage = (await opOf(mid))?.stage;
      if (stage != null && ['COMPLETED', 'ABORTED', 'FAILED'].includes(stage)) return stage;
      if (Date.now() > deadline) throw new Error(`timeout waiting terminal stage (last=${String(stage)})`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  beforeAll(async () => {
    await ensureProjectFixture(prisma, PID);
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    service.clearFrozenForTest();
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await prisma.docAuditEvent.deleteMany({ where: { projectId: PID } });
    await prisma.canaryPin.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });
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

  // ═══ ① 单元：boot 续跑入口（用例 33）═══
  it("① REBUILDING + generation < target 的 restore op：run(mid, {entry:'boot'}) 不带 buildRebuildPayload → aborted/restore-resume-unsupported、解冻、闸清、零装载", async () => {
    const mid = uid('rebuilding');
    await seedDoc(GEN, makeState(GEN));
    await placeOp(mid, { ...restoreCoords, stage: 'REBUILDING', status: 'ACTIVE' });
    await service.freezeForStage(mid);
    expect(service.isFrozen(PID), '布景前提：frozen 在档').toBe(true);
    const loadSpy = vi.spyOn(repo, 'loadForHydration');

    const run = await service.run(mid, { entry: 'boot' });   // boot 续跑语境（resumeActiveOnBoot 同形态——判据只在 boot 杀）

    // 修前：restore 分支从快照重建并续跑到 COMPLETED（generation+1）——detail/代数断言必红
    expect(run).toEqual({ result: 'aborted', stage: 'ABORTED', detail: 'restore-resume-unsupported' });
    expect(loadSpy, '未进段循环/未读当前态').not.toHaveBeenCalled();
    expect(service.isFrozen(PID), 'ABORTED 解冻').toBe(false);
    expect((await headOf()).generation, '代数不变').toBe(GEN);
    expect((await headOf()).maintenanceId, 'ABORTED 清闸').toBeNull();
    expect((await opOf(mid))?.stage, '重新读库').toBe('ABORTED');
  });

  // ═══ ② 端到端：REBUILDING 段 kill → boot（用例 21）═══
  it("② REBUILDING 段 kill（直接造行）→ resumeActiveOnBoot() → op ABORTED、解冻、generation 不变", async () => {
    const mid = uid('boot');
    await seedDoc(GEN, makeState(GEN));
    await placeOp(mid, { ...restoreCoords, stage: 'REBUILDING', status: 'ACTIVE' });

    await service.resumeActiveOnBoot();

    const stage = await waitTerminal(mid);
    // 修前：boot 续跑从快照重建并完成换代 → COMPLETED + generation+1——本断言必红
    expect(stage, 'boot 续跑中止（不续跑当前态）').toBe('ABORTED');
    // 解冻可能落后 stage 提交（advance 提交 → frozen.delete）——轮询补窗
    const deadline = Date.now() + 5_000;
    while (service.isFrozen(PID) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(service.isFrozen(PID), 'ABORTED 解冻').toBe(false);
    expect((await headOf()).generation, '代数不变').toBe(GEN);
    expect((await headOf()).maintenanceId, 'ABORTED 清闸').toBeNull();
    expect((await opOf(mid))?.stage, '重新读库').toBe('ABORTED');
  });

  // ═══ ②′ fresh 驱动不拦（Ruling D 核心——POST/控制器路径不带 entry）═══
  it("②′ REBUILDING + 未提交：run(mid) 不带 entry（新鲜驱动语境）→ 不被入口判据杀（非 aborted 返回、段循环真跑）", async () => {
    const mid = uid('fresh-rebuilding');
    await seedDoc(GEN, makeState(GEN));
    await placeOp(mid, { ...restoreCoords, stage: 'REBUILDING', status: 'ACTIVE' });
    await service.freezeForStage(mid);

    const run = await service.run(mid);   // 不带 entry=新鲜驱动（POST /restore 后 fire-and-forget 同形态）

    // 修前（判据块无 entry 缝）：同坐标被入口判据杀成 aborted/restore-resume-unsupported——本档必红
    expect(run.result, '新鲜驱动不被入口判据杀（非 aborted 返回）').not.toBe('aborted');
    expect((run as { detail?: string }).detail, '不落 restore-resume-unsupported').not.toBe('restore-resume-unsupported');
    // 段循环真跑的三面：非 aborted 返回、stage 未落 ABORTED、若跑完则代数前进。
    // 装载分布不禁 loadForHydration：全链路 REBUILDING 后进 VERIFYING（T9 契约=VERIFYING 装载 1 次）。
    expect((await opOf(mid))?.stage, 'stage 已离开 REBUILDING（段循环真跑）').not.toBe('ABORTED');
    if (run.result === 'completed') {
      expect((await headOf()).generation, '跑完则代数前进').toBe(TARGET);
    }
  });

  // ═══ ③ 损坏态：SWITCHING 在档但代数未前进（用例 21b + 41①③）═══
  it("③ stage='SWITCHING' 且代数未前进 → failed + error 含 switch-without-generation、重新读库 FAILED、零装载、再跑不改写", async () => {
    const mid = uid('switch-damaged');
    await seedDoc(GEN, makeState(GEN));
    await placeOp(mid, { ...restoreCoords, stage: 'SWITCHING', status: 'ACTIVE' });
    await service.freezeForStage(mid);
    const loadSpy = vi.spyOn(repo, 'loadForHydration');

    const run = await service.run(mid, { entry: 'boot' });   // boot 续跑语境（判据只在 boot 杀——用例 21b 真身入口）
    expect(run.result).toBe('failed');
    expect((run as { error: string }).error, '返回 error 含 switch-without-generation').toContain('switch-without-generation');
    expect(loadSpy, '未以当前态重建（零装载）').not.toHaveBeenCalled();
    expect((await headOf()).generation, '代数不变（损坏态不换代）').toBe(GEN);
    const afterFirst = await opOf(mid);
    expect(afterFirst?.stage, '重新读库——持锁 FAILED，非 ABORTED').toBe('FAILED');
    expect(afterFirst?.error, '持锁 FAILED 落库（A1 persistError）').toContain('restore-resume-unsupported');
    expect(service.isFrozen(PID), 'FAILED 只读维持（frozen 保留）').toBe(true);

    // ④（用例 41④）：再跑一次不改写（stage 已 FAILED，无出边；attempt/error/stage 三列不变）
    const run2 = await service.run(mid, { entry: 'boot' });
    expect(run2.result).toBe('failed');
    expect((run2 as { error: string }).error, '第二次 run 返回持留的 error').toBe(afterFirst?.error ?? '');
    const afterSecond = await opOf(mid);
    expect(afterSecond?.stage).toBe(afterFirst?.stage);
    expect(afterSecond?.error).toBe(afterFirst?.error);
    expect(afterSecond?.attempt, '不重复改写（attempt 不再 +1）').toBe(afterFirst?.attempt);
    expect(loadSpy, '第二次 run 仍零装载').not.toHaveBeenCalled();
  });

  // ═══ ④ 不假绿：restoreTargetHash 缺失 → FAILED（用例 22）═══
  it('④a restoreTargetHash 清空 → VERIFYING FAILED（重新读库）、frozen 保留、闸持留', async () => {
    const mid = uid('hash-empty');
    await seedDoc(TARGET, makeState(TARGET));
    await placeOp(mid, { ...restoreCoords, stage: 'VERIFYING', status: 'ACTIVE', restoreTargetHash: 'a'.repeat(64) });
    await prisma.maintenanceOperation.update({ where: { maintenanceId: mid }, data: { restoreTargetHash: null } });
    await service.freezeForStage(mid);

    const run = await service.run(mid);

    expect(run).toEqual({ result: 'failed', stage: 'FAILED', error: 'restore target hash missing' });
    const op = await opOf(mid);
    expect(op?.stage, '重新读库（A1 后真落库）').toBe('FAILED');
    expect(op?.error).toContain('restore target hash missing');
    expect((await headOf()).maintenanceId, 'FAILED 持留闸（只读维持）').toBe(mid);
    expect(service.isFrozen(PID), 'FAILED 只读维持（frozen 保留）').toBe(true);
  });

  it('④b restoreTargetHash 空且最新审计是 EXPORTING（exportHash 与活态读模型相等）→ 仍 FAILED（禁止回落 EXPORTING 判据）', async () => {
    const mid = uid('hash-empty-audit');
    const state = makeState(TARGET);
    await seedDoc(TARGET, state);
    await placeOp(mid, { ...restoreCoords, stage: 'VERIFYING', status: 'ACTIVE', restoreTargetHash: 'b'.repeat(64) });
    await prisma.maintenanceOperation.update({ where: { maintenanceId: mid }, data: { restoreTargetHash: null } });
    // 审计行 exportHash 刻意等于活态读模型 hash——若回落 EXPORTING 判据则本档会 COMPLETED（假绿）
    await prisma.docAuditEvent.create({ data: {
      id: randomUUID(), projectId: PID, kind: 'maintenance', userId: 'maintenance-service', requestId: mid,
      payload: { stage: 'EXPORTING', exportHash: hashOfState(state) },
    } });
    await service.freezeForStage(mid);

    const run = await service.run(mid);

    expect(run.result, '禁止回落 EXPORTING 判据').toBe('failed');
    expect((run as { error: string }).error).toBe('restore target hash missing');
    const op = await opOf(mid);
    expect(op?.stage, '重新读库').toBe('FAILED');
    expect((await headOf()).maintenanceId, 'FAILED 持留闸').toBe(mid);
  });
});
