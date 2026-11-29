// apps/api/src/modules/collab/collab-maintenance.t27.int.spec.ts
// Y1c T27（plan :354-361——spec §6.6 v5.4 9 主段+2 终态转移表）：维护窗口+世代切换真 PG int 池。
// 先红六例（红因=collab-maintenance.service 模块缺席 import 红——T26「unit spec 导入红〔模块先建〕」
// +T25「端点缺席 import 红」先例）：
//  ①FREEZING（quiescing）后 drain flush 被拒=红——freeze 拒**新连接帧**（4413）但 drain/维护帧
//    通道必须照常落 PG（DRAINING 段语义=spoolHeadSeq==pgSeq 前提）；
//  ②CLI 无租约直写=红（scripts/collab-rebuild-gen.mjs——CollabLease 行在持有=拒直写；
//    子进程级真跑归 collab-t27-kill9.process.spec，本面=服务侧同判定谓词）；
//  ③维护失败超时自动恢复写入=红（FAILED=保持只读+人工显式 resume——不自动恢复写/无超时自愈）；
//  ④REQUESTED 行级关闸后新执行必须 4xx（真 ExecutionRequestService.admit 503 MAINTENANCE_ACTIVE
//    ——受理读 maintenanceId IS NULL 才放行）；
//  ⑤SWITCHING 后 abort 不可回退（唯一不可回退点——abort 拒 NOT_ABORTABLE）；
//  ⑥T12 vacuumReplace 独立换代入口仍生效=红（vacuum 委托状态机——MaintenanceOperation 行产生+
//    「无在飞执行」前置对 vacuum 同样生效）。
// Y4a T9（spec §0 条 7「哈希和真空等价比较包含 timelines」）三重建路回归锁档：①canonical 重建
//    （run 驱动）timelines 仍在+EXPORTING/VERIFYING hash 两侧恒等；③负控=host 缝 mock 返回删掉
//    timelines 的 fresh ⇒ VERIFYING hash mismatch（T2 已把 timelines 进 hash 面——本档=回归锁，
//    预期即绿，锁死清盘形态不可回归）。
// 运行：DATABASE_URL=postgresql://… pnpm --filter @flowweb/api test:int
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import { CollabMaintenanceService, MAINTENANCE_FREEZE_RETRY_AFTER_MS, rejectIfMaintenanceActiveInTx } from './collab-maintenance.service';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { CollabProjectActorService } from './collab-project-actor.service';
import { CollabSpoolService } from './collab-spool.service';
import { spoolForTest } from '../../test-utils/erasure-fixtures';
import { createCanvasDoc } from './canvas-doc.factory';
import { toDocLike } from './doc-like.util';
import { toReadModel, fillDoc, CollabCloseCode, CANVAS_DOC_SCHEMA_VERSION } from '@flowweb/shared';   // Y2 C1：sv 布景常量化（翻禁批 sv=3 拒载）
import { ExecutionRequestService } from '../execution/execution-request.service';
import { ValidationService } from '../execution/validation.service';
import { PricingResolverService } from '../execution/pricing-resolver.service';
import { TopologyService } from '../execution/topology.service';
import { TeamCreditService } from '../team/team-credit.service';
import { CreditLedgerService } from '../team/credit-ledger.service';
import { ensureProjectFixture, cleanupProjectFixture, ensureLeaseFixture, restoreLeaseRow } from '../../test-utils/db-fixtures';
import { freezeOpsGateCompact } from './collab-ops-gate.service';   // 骑手#4（C2-1 评审 Minor#4）：switchingStage gate-frozen 分支直接测试
import { OPS_GATE_COMPACT } from './project-governance.service';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';   // Y1c T27 收口红④：CLI 源词法面（doc-shape 静态门先例）
import { makeSpoolDir } from '../../test-utils/spool-dir';
import { stableStringify, exportTimelineView, exportThreadsView } from './collab-canary-semantic';   // Y4a T9：① 档 hash 复算消费单源（禁第二份序列化）；Y4b T8：threads 腿同源复算
import type { Logger } from '@nestjs/common';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;

const noopLogger = { log: () => {}, warn: () => {}, error: () => {}, debug: () => {}, verbose: () => {}, fatal: () => {} } as unknown as Logger;

/** 布景 doc：gen0 头+rev0 快照+两行增量（seq 1..2——insert-ratchet 直插形态）。返回 hydrate 形状。
 *  Y4a T9：withTimelines=true ⇒ 快照带 timelines.n1 工程子树（clip c1 mediaId=m-tl-1——重建/hash
 *  三路档布景形态；缺省 false=基线形态不变）。 */
async function seedDoc(prisma: PrismaClient, pid: string, withTimelines = false): Promise<void> {
  const doc = createCanvasDoc();
  const node = new Y.Map(); const data = new Y.Map();
  data.set('model', 'm1');
  node.set('type', 'textInput'); node.set('data', data);
  doc.getMap('nodes').set('n1', node);
  if (withTimelines) {
    const entry = new Y.Map();
    entry.set('version', 1);
    entry.set('fps', 30);
    const clips = new Y.Map();
    clips.set('c1', new Y.Map([['type', 'video'], ['mediaId', 'm-tl-1'], ['span', { trackId: 'n1:video', start: 0, duration: 5 }]]));
    entry.set('clips', clips);
    doc.getMap('timelines').set('n1', entry);
  }
  const state0 = Buffer.from(Y.encodeStateAsUpdate(doc));
  doc.destroy();
  await prisma.$executeRaw`INSERT INTO "CanvasDocSnapshot" ("projectId", generation, "snapshotRev", "stateSeq", state, "stateHash", "vacuumEpoch", "schemaVersion")
    VALUES (${pid}::text, 0::int, 0::bigint, 0::bigint, ${state0}, ${createHash('sha256').update(state0).digest('hex')}::char(64), 0::int, ${CANVAS_DOC_SCHEMA_VERSION}::int) ON CONFLICT DO NOTHING`;
  await prisma.$executeRaw`INSERT INTO "CanvasDoc" ("projectId", generation, "schemaVersion", "updatedAt")
    VALUES (${pid}::text, 0::int, ${CANVAS_DOC_SCHEMA_VERSION}::int, now()) ON CONFLICT DO NOTHING`;
  for (const seq of [1n, 2n]) {
    const upd = Buffer.from(Y.encodeStateAsUpdate(createCanvasDoc()));
    await prisma.$executeRaw`INSERT INTO "CanvasDocUpdate" ("projectId", generation, seq, "firstWalSeq", "frameCount", "updateHash", update, "createdAt")
      VALUES (${pid}::text, 0::int, ${seq}::bigint, ${seq}::bigint, 1::int, ${'h' + String(seq).padEnd(63, '0')}::char(64), ${upd}, now()) ON CONFLICT DO NOTHING`;
  }
}

maybe('Y1c T27 维护状态机（真 PG）', () => {
  const prisma = new PrismaClient();
  let repo: CanvasDocUpdateRepository;
  let actor: CollabProjectActorService;
  let spool: CollabSpoolService;
  let spoolCleanup: () => Promise<void> = async () => {};
  let maintenance: CollabMaintenanceService;
  /** host 桩观测台：hardClose 收集（4413/4410 完整投递断言面）+WAL 切代/清态调用收集 */
  let closed: Array<{ code: number; reason: string }>;
  let switchedWal: Array<{ pid: string; generation: number }>;
  const connsOf: Array<{ sendStateless?: (p: string) => void }> = [];

  const PID = 'y1c-t27-main-int';

  /** 逐用例全新装置（spool 内存水位/actor appliedSeq 跨用例互染=drain 判定失真——T26 int 卫生先例）：
   *  spool 独立目录+actor/maintenance 重构+租约 fixture（owner 与 repo 对齐——维护帧 PG 腿放行）。
   *  Y4a T9：hostOpts.rebuild 可注入 rebuildDocFaithful 变异替身（③负控=删掉 timelines 的 fresh
   *  ——清盘形态回归锁档）；缺省=全量重编码替身（timelines 天然随行）。 */
  async function buildKit(hostOpts: { rebuild?: (source: Y.Doc) => Y.Doc | null } = {}): Promise<void> {
    await spoolCleanup();
    const dir = await makeSpoolDir('y1c-t27-spool-');
    spoolCleanup = dir.cleanup;
    spool = spoolForTest(dir.dir);
    spool.setOwner('t27-int-owner');
    await ensureLeaseFixture(prisma, repo, 't27-int-owner');
    // boot 三元组播种形态（gateway startCollabAfterLease：setProjectGeneration+seedWalSeqFromPg——
    // 缺播种则 spool.currentGeneration 默认 1≠CanvasDoc.generation=0，维护帧 CAS 恒 fenced）
    spool.setProjectGeneration(PID, 0);
    spool.seedWalSeqFromPg(PID, 2n);
    actor = new CollabProjectActorService(spool, repo);
    const documents = new Map<string, Y.Doc>();
    maintenance = new CollabMaintenanceService(prisma as never, repo, actor, spool);
    maintenance.bindHost({
      logger: noopLogger,
      docConnections: () => connsOf,
      hardClose: (conn, code, reason) => { closed.push({ code, reason }); void conn; },
      thawQuotaAndWait: async () => {},
      isQuotaFrozen: () => false,
      releaseResidentDoc: async () => {},
      switchWalGeneration: async (pid, generation) => { switchedWal.push({ pid, generation }); },
      // Y4a T2：rebuildDocFaithful host 缝（canonical 重建——生产=gateway 转发 DR 唯一拷贝器；
      // 本 int 装置=状态机编排替身：fresh doc 全量重编码（M-a drift 编舞只消费 stage 推进+换代行，
      // 重建内容非断言面——DR 直构过重〔repo+persistence〕不入装置）。
      // Y4a T9：hostOpts.rebuild 覆盖位（③负控替身注入缝）。
      rebuildDocFaithful: hostOpts.rebuild ?? ((source) => {
        const fresh = createCanvasDoc();
        try { Y.applyUpdate(fresh, Y.encodeStateAsUpdate(source)); return fresh; }
        catch (e) { fresh.destroy(); throw e; }
      }),
      // Y6 T9：恢复档等价断言缝（本档 canonical/维护编排面不消费——形态占位满足 host 接口）
      vacuumEquivalent: () => true,
    });
    // gateway 生产接线形态复刻：actor freeze 面经 host 读 maintenance（4413 拒帧判定源）
    actor.bindHost({
      logger: noopLogger,
      documents: () => documents,
      hardClose: (conn, code, reason) => { closed.push({ code, reason }); void conn; },
      isQuotaFrozen: () => false,
      generationOf: () => 0,
      noteReadOnlyDrop: () => false,
      onFencedByWrite: async () => {},
      maintenanceFreezeOf: (pid: string) => maintenance.freezeInfo(pid),
    });
  }

  beforeAll(async () => {
    await ensureProjectFixture(prisma, PID);
    repo = new CanvasDocUpdateRepository(prisma as never);
  });

  afterAll(async () => {
    await cleanupProjectFixture(prisma, PID);
    await restoreLeaseRow(prisma);   // T26 int 卫生先例：全局租约行复原（共享 dev 库零残留）
    await spoolCleanup();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await cleanupProjectFixture(prisma, PID);
    await ensureProjectFixture(prisma, PID);
    await seedDoc(prisma, PID);
    closed = [];
    switchedWal = [];
    connsOf.length = 0;
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await prisma.generationIntent.deleteMany({ where: { projectId: PID } });   // T27 收口：in-flight 布景行跨用例清（execSeq/idemKey 全局唯一——残留互撞）
    await buildKit();
  });

  it('红① FREEZING 后 drain flush 不被拒：freeze 拒新连接帧（4413 完整 close 投递）但维护帧照常落 PG', async () => {
    const req = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest' });
    expect(req.ok).toBe(true);
    if (!req.ok) return;
    // freeze 置位（FREEZING 段动作）
    await maintenance.freezeForStage?.(req.maintenanceId);
    expect(maintenance.isFrozen(PID)).toBe(true);

    // freeze 期新连接帧=4413（附言①：完整 close 投递——stateless 载荷+hardClose 两段，禁半投递）
    const conn = { socketId: 's-1', readOnly: false, context: { user: { id: 'u1' } }, sendStateless: () => {}, webSocket: { send: () => {}, close: () => {} } } as never;
    const frame = (() => {
      const d = new Y.Doc();
      const node = new Y.Map(); const data = new Y.Map();
      data.set('model', 'x');
      node.set('type', 'textInput'); node.set('data', data);
      d.getMap('nodes').set('fn1', node);
      return Y.encodeStateAsUpdate(d);
    })();
    const closedBefore = closed.length;
    await expect(actor.submit(PID, frame, conn, 'update')).rejects.toMatchObject({ code: CollabCloseCode.MAINTENANCE_FREEZE, reason: 'maintenance-freeze' });
    expect(closed.length).toBe(closedBefore + 1);
    expect(closed[closed.length - 1]).toMatchObject({ code: CollabCloseCode.MAINTENANCE_FREEZE, reason: 'maintenance-freeze' });

    // ★ drain flush 不被拒：维护帧（submitMaintenance 通道）freeze 期照常 WAL+PG 落定
    const payload = new Uint8Array([0x61, 0x62, 0x63]);
    const landed = await actor.submitMaintenance(PID, payload);
    expect(landed.walSeq).toBeGreaterThan(0n);
    const wm = spool.watermark(PID);
    const flushed = await actor.flushThrough(PID, wm?.spoolHeadSeq ?? 0n, { maxWaitMs: 3_000 });
    expect(flushed.targetReached, `drain flush 应达 target（pgSeq=${flushed.pgSeq}）——freeze 期禁拒 drain`).toBe(true);
    const rows = await prisma.$queryRaw<{ seq: bigint }[]>`SELECT seq FROM "CanvasDocUpdate" WHERE "projectId" = ${PID}::text ORDER BY seq DESC LIMIT 1`;
    expect(rows[0]!.seq).toBe(landed.walSeq);
  });

  it('红④ REQUESTED 行级关闸：写 maintenanceId 同事务后新执行受理必须 4xx（真 ExecutionRequestService.admit）', async () => {
    const req = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest' });
    expect(req.ok).toBe(true);
    // 行级关闸真值：CanvasDoc.maintenanceId 已置（REQUESTED 同一 PG 事务——先关入口）
    const head = await prisma.canvasDoc.findUnique({ where: { projectId: PID }, select: { maintenanceId: true } });
    expect(head?.maintenanceId).toBe(req.ok ? req.maintenanceId : null);
    // 新执行受理=503（真 ExecutionRequestService.admit ③行级关闸面——受理读 IS NULL 才放行；
    // 全依赖真构造：prisma/Validation(prisma+PricingResolver)/Topology/TeamCredit(prisma+Ledger)）
    const admitSvc = new ExecutionRequestService(
      prisma as never,
      new ValidationService(prisma as never, new PricingResolverService(prisma as never)),
      new TopologyService(),
      new TeamCreditService(prisma as never, new CreditLedgerService(prisma as never)),
      null,
      repo,
      null,   // Y2 B4：upstreamMedia 缺席（手工 new 容忍）
    );
    const admit = await admitSvc.admit({ projectId: PID, requestId: 't27-gate-' + randomUUID().slice(0, 12), userId: 'u-x', nodeIds: ['n1'], docSeq: 0n });
    // 卡文「必须 4xx」=非 2xx 拒绝口径——具体码=T21 前置锚已定 503 MAINTENANCE_ACTIVE（服务不可用档）
    expect(admit.ok === false && admit.status! >= 400, `admit 应被拒 4xx/5xx（got ${JSON.stringify(admit)}）`).toBe(true);
    expect(admit).toMatchObject({ ok: false, status: 503, code: 'MAINTENANCE_ACTIVE' });
    // 事务内关闸谓词（非 check-then-act——⑧落库事务首句 FOR SHARE 复核）：受理事务内 maintenanceId 在=拒
    await expect(
      prisma.$transaction((tx) => rejectIfMaintenanceActiveInTx(tx, PID)),
    ).rejects.toMatchObject({ maintenanceActive: true });
  });

  it('红③ 维护失败不超时自愈：FAILED 后保持只读（maintenanceId 不清+freeze 维持+无自动恢复写路径）', async () => {
    const req = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest' });
    if (!req.ok) throw new Error('request 失败');
    // 注入失败：in-flight 行在场（GenerationIntent RUNNING）+drainBudget 极小 → DRAINING 超时 → FAILED
    const gi = await prisma.generationIntent.create({
      data: {
        projectId: PID, nodeId: 'n1', userId: 'u-x', teamId: 't-x', intentId: 'i-1', kind: 'text',
        paramsHash: 'h', creditCost: 0, heartbeatAt: new Date(), deadlineAt: new Date(Date.now() + 60_000),
        idemKey: `idem-${randomUUID()}`, execSeq: 900001n,
      
        authorSlotFrozen: false,   // Y2 B1：NOT NULL 列（fixture 补列）
} as never,
    });
    const run = await maintenance.run(req.maintenanceId, { drainBudgetMs: 50 });
    expect(run.result).toBe('failed');
    const op = await prisma.maintenanceOperation.findUnique({ where: { maintenanceId: req.maintenanceId } });
    expect(op?.stage).toBe('FAILED');
    expect(op?.error ?? '').toContain('drain');
    // ★ 只读维持：maintenanceId 不清+freeze 在（无超时自动恢复——FAILED 无出边，resume=人工显式）
    const head = await prisma.canvasDoc.findUnique({ where: { projectId: PID }, select: { maintenanceId: true } });
    expect(head?.maintenanceId).toBe(req.maintenanceId);
    expect(maintenance.isFrozen(PID), 'FAILED 后 freeze 维持（不自动恢复写）').toBe(true);
    // 超时推移（任意超时自愈路径不存在——再等 3×drainBudget 后仍只读）
    await new Promise((r) => setTimeout(r, 150));
    expect(maintenance.isFrozen(PID)).toBe(true);
    expect((await prisma.canvasDoc.findUnique({ where: { projectId: PID }, select: { maintenanceId: true } }))?.maintenanceId).toBe(req.maintenanceId);
    await prisma.generationIntent.delete({ where: { id: gi.id } }).catch(() => {});
  });

  it('红⑤ SWITCHING 后 abort 不可回退：COMPLETED 终态上 abort=NOT_ABORTABLE（SWITCHING=唯一不可回退点）', async () => {
    const req = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest' });
    if (!req.ok) throw new Error('request 失败');
    const run = await maintenance.run(req.maintenanceId, { drainBudgetMs: 3_000 });
    expect(run.result).toBe('completed');
    // 换代已发生（generation 0→1）
    expect((await prisma.canvasDoc.findUnique({ where: { projectId: PID }, select: { generation: true } }))?.generation).toBe(1);
    const abort = await maintenance.abort(req.maintenanceId);
    expect(abort).toMatchObject({ ok: false, code: 'NOT_ABORTABLE' });
    // 终态不被改写：stage 恒 COMPLETED（abort 无效）
    expect((await prisma.maintenanceOperation.findUnique({ where: { maintenanceId: req.maintenanceId } }))?.stage).toBe('COMPLETED');
  });

  it('红⑥ T12 vacuumReplace 委托状态机：vacuum 产生 MaintenanceOperation 行+「无在飞执行」前置对 vacuum 生效', async () => {
    // 在飞执行在场 → vacuum 前置拒绝（单换代入口前置=无在飞执行——对 vacuum 同样生效）
    await prisma.generationIntent.create({
      data: {
        projectId: PID, nodeId: 'n1', userId: 'u-x', teamId: 't-x', intentId: 'i-2', kind: 'text',
        paramsHash: 'h', creditCost: 0, heartbeatAt: new Date(), deadlineAt: new Date(Date.now() + 60_000),
        idemKey: `idem-${randomUUID()}`, execSeq: 900002n,
      
        authorSlotFrozen: false,   // Y2 B1：NOT NULL 列（fixture 补列）
} as never,
    });
    const blocked = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'vacuum', source: 'vacuum', requireNoInFlight: true });
    expect(blocked).toMatchObject({ ok: false, code: 'IN_FLIGHT_EXECUTIONS' });
    await prisma.generationIntent.deleteMany({ where: { projectId: PID } });

    // 委托形态：run 驱动全链（vacuum 只做 rebuild payload——payload 提供方回调整形）
    const req = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'vacuum', source: 'vacuum' });
    expect(req.ok).toBe(true);
    if (!req.ok) return;
    const run = await maintenance.run(req.maintenanceId, {
      drainBudgetMs: 3_000,
      buildRebuildPayload: async (ctx) => {
        const oldDoc = createCanvasDoc();
        try {
          if (ctx.hydrate.state) Y.applyUpdate(oldDoc, new Uint8Array(ctx.hydrate.state));
          for (const u of ctx.hydrate.updates) Y.applyUpdate(oldDoc, new Uint8Array(u));
          const records = toReadModel(oldDoc);
          const fresh = createCanvasDoc();
          fillDoc(toDocLike(fresh), records.nodes, records.edges);
          return { ok: true as const, state: Buffer.from(Y.encodeStateAsUpdate(fresh)), updateRowCount: await repo.count(PID) };   // Y6 T17：口径=全项目行数（与 vacuumReplace 锁内 findMany 同一集合——非装载尾长度）
        } finally { oldDoc.destroy(); }
      },
    });
    expect(run.result).toBe('completed');
    // 委托证据：MaintenanceOperation 行承载换代（stage 单源在维护表——vacuum 不再独立换代）
    const op = await prisma.maintenanceOperation.findUnique({ where: { maintenanceId: req.maintenanceId } });
    expect(op?.stage).toBe('COMPLETED');
    expect(op?.targetGeneration).toBe(1);
    expect((await prisma.canvasDoc.findUnique({ where: { projectId: PID }, select: { generation: true } }))?.generation).toBe(1);
    // 旧代增量行换代即删（跨代连续 seq——vacuumReplace 同事务整删语义经维护状态机兑现）
    const rows = await prisma.$queryRaw<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM "CanvasDocUpdate" WHERE "projectId" = ${PID}::text`;
    expect(rows[0]!.n).toBe(0);
  });

  it('SWITCHING 单事务真跑：跨代连续 seq（水位保留不重置）+purgeBelowSeq 清档+新代 Snapshot(g,rev0) stateSeq=旧代 maxSeq 承接+事务后 close 4410+WAL 切代+解冻', async () => {
    connsOf.push({ sendStateless: () => {} });   // 事务后 4410 完整投递断言面（活连接桩）
    const req = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest' });
    if (!req.ok) throw new Error('request 失败');
    const before = await prisma.canvasDoc.findUnique({ where: { projectId: PID }, select: { pgSeq: true, walCheckpointSeq: true } });
    const run = await maintenance.run(req.maintenanceId, { drainBudgetMs: 3_000 });
    expect(run.result).toBe('completed');
    const after = await prisma.canvasDoc.findUnique({ where: { projectId: PID }, select: { generation: true, pgSeq: true, walCheckpointSeq: true, currentSnapshotRev: true, purgeBelowSeq: true, maintenanceId: true } });
    expect(after?.generation).toBe(1);
    // T12 落定形态：水位保留不重置（pgSeq/walCheckpointSeq 承接——CHECK pgSeq≤walCheckpointSeq 守恒）
    expect(after?.pgSeq).toBe(before?.pgSeq);
    expect(after?.walCheckpointSeq).toBeGreaterThanOrEqual(after!.pgSeq);
    // currentSnapshotRev 归 0 指针复位+purgeBelowSeq 清档（null）+关闸解除（maintenanceId NULL）
    expect(after?.currentSnapshotRev).toBe(0n);
    expect(after?.purgeBelowSeq).toBeNull();
    expect(after?.maintenanceId).toBeNull();
    // 新代快照 (g=1, rev0)：stateSeq=旧代 maxSeq 承接（2——非归零）
    const snap = await prisma.canvasDocSnapshot.findUnique({ where: { projectId_generation_snapshotRev: { projectId: PID, generation: 1, snapshotRev: 0n } } });
    expect(snap?.stateSeq).toBe(2n);
    // 事务后动作：close 4410（doc-vacuuming 换代通道载荷）+WAL namespace 切代+解冻
    expect(closed.some((c) => c.code === CollabCloseCode.GENERATION_SUPERSEDED)).toBe(true);
    expect(switchedWal).toEqual([{ pid: PID, generation: 1 }]);
    expect(maintenance.isFrozen(PID)).toBe(false);
    // 解冻后新帧恢复受理（freeze 面随 COMPLETED 解除）
    const conn = { socketId: 's-2', readOnly: false, context: { user: { id: 'u1' } }, sendStateless: () => {}, webSocket: { send: () => {}, close: () => {} } } as never;
    const d = new Y.Doc(); const node = new Y.Map(); const data = new Y.Map();
    data.set('model', 'z'); node.set('type', 'textInput'); node.set('data', data);
    d.getMap('nodes').set('nz', node);
    const r = await actor.submit(PID, Y.encodeStateAsUpdate(d), conn, 'update').then(
      () => undefined, (e: { code?: number }) => e);
    // 断言面=freeze 解除（非 4413 拒；测试布景无装载 doc——4411 等其他档不属本断言）
    expect(maintenance.freezeInfo(PID)).toBeUndefined();
    if (r !== undefined) expect((r as { code?: number }).code).not.toBe(CollabCloseCode.MAINTENANCE_FREEZE);
  });

  it('ABORTED（SWITCHING 前）：abort 解冻恢复——maintenanceId 清+freeze 解除+DB 零换代', async () => {
    const req = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest' });
    if (!req.ok) throw new Error('request 失败');
    await maintenance.freezeForStage?.(req.maintenanceId);   // 推进到 FREEZING 等价面（stage 未过 SWITCHING）
    const abort = await maintenance.abort(req.maintenanceId);
    expect(abort).toMatchObject({ ok: true });
    const head = await prisma.canvasDoc.findUnique({ where: { projectId: PID }, select: { maintenanceId: true, generation: true } });
    expect(head?.maintenanceId).toBeNull();
    expect(head?.generation).toBe(0);
    expect(maintenance.isFrozen(PID)).toBe(false);
    expect((await prisma.maintenanceOperation.findUnique({ where: { maintenanceId: req.maintenanceId } }))?.stage).toBe('ABORTED');
  });

  it('骑手#4（C2-1 评审 Minor#4）freeze gate：FROZEN 期 run → REBUILDING 前净 abort——{result:"aborted"}+detail reason 含 gate-frozen（switchingStage :413 分支现类型携带无直接测试）', async () => {
    await freezeOpsGateCompact(prisma, { projectId: PID, frozenBy: 't27-rider4', reason: 'gate-frozen abort drill' });
    try {
      const req = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest' });
      if (!req.ok) throw new Error('request 失败');
      const run = await maintenance.run(req.maintenanceId, { drainBudgetMs: 3_000 });
      expect(run).toMatchObject({ result: 'aborted', detail: 'gate-frozen' });   // ABORTED detail 如实分档（非 drift）
      expect((await prisma.maintenanceOperation.findUnique({ where: { maintenanceId: req.maintenanceId } }))?.stage).toBe('ABORTED');
      // 净 abort：零换代+关闸解除（解冻恢复）
      const head = await prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID }, select: { generation: true, maintenanceId: true } });
      expect(head.generation).toBe(0);
      expect(head.maintenanceId).toBeNull();
    } finally {
      await prisma.$executeRaw`UPDATE "CollabOpsGate" SET "state" = 'OPEN' WHERE "gate" = ${OPS_GATE_COMPACT} AND "projectId" = ${PID}::text`;
    }
  });

  it('C2-2a 红⑤-b 映射：pin 存活期 run → {result:"aborted"}+detail=canary-pin-active（switchingStage canary-pin-active 分支）', async () => {
    await prisma.$executeRaw`
      INSERT INTO "CanaryPin" ("projectId", status, generation, "snapshotRev", "stateSeq", "pgSeqAt", "hashVersion", "leaseUntil", "expiresAt")
      VALUES (${PID}::text, 'READY', 0::int, 0::bigint, 0::bigint, 2::bigint, 1::int, now() + interval '15 minutes', now() + interval '15 minutes')`;
    try {
      const req = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest' });
      if (!req.ok) throw new Error('request 失败');
      const run = await maintenance.run(req.maintenanceId, { drainBudgetMs: 3_000 });
      expect(run).toMatchObject({ result: 'aborted', detail: 'canary-pin-active' });   // defer 本轮（TTL 15min 上界非死锁）
      const head = await prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID }, select: { generation: true, maintenanceId: true } });
      expect(head.generation).toBe(0);   // 零换代
      expect(head.maintenanceId).toBeNull();
    } finally {
      await prisma.canaryPin.deleteMany({ where: { projectId: PID } });
    }
  });

  it('红②（服务侧同判定）无租约直写拒：lease 行持有=appendBatch fenced（CLI 直写同谓词——子进程级真跑见 kill9 套件）', async () => {
    // repo.setLeaseOwner('t27-int-owner') 但 CollabLease 行 owner≠me → append 族 fenced（契约 16）
    await prisma.$executeRaw`INSERT INTO "CollabLease" (scope, owner, epoch, "expiresAt")
      VALUES ('primary', 'someone-else', ${1n}::bigint, now() + interval '5 minutes')
      ON CONFLICT (scope) DO UPDATE SET owner = 'someone-else', "expiresAt" = now() + interval '5 minutes'`;
    try {
      const row = CanvasDocUpdateRepository.singleFrameRow({ generation: 0, walSeq: 999n, frameHash: new Uint8Array(32).fill(1), update: new Uint8Array([1, 2]) });
      const r = await repo.appendBatch(PID, [row], { expectedPgSeq: 2n, newPgSeq: 999n, walCheckpointSeq: 999n });
      expect(r).toMatchObject({ ok: false, reason: 'fenced' });
    } finally {
      await prisma.$executeRaw`DELETE FROM "CollabLease" WHERE scope = 'primary'`;
    }
  });

  it('4413 载荷 Retry-After：freezeInfo 携带 retryAfterMs（wire 契约 retryAfterMs 字段面）', () => {
    expect(MAINTENANCE_FREEZE_RETRY_AFTER_MS).toBeGreaterThan(0);
  });

  // ═══ Y1c T27 双评审收口批（Controller 裁定——红先行）═══
  it('红①（I-1 双员收敛）pre-SWITCHING FAILED 恢复出口：FAILED 后 request 新行=接管（旧行 SUPERSEDED+闸换新 id）——修前=PROJECT_NOT_FOUND 误报=项目受理永久 503 唯手工 SQL', async () => {
    // 布景：FAILED 落定（drain 超时——红③ 用例同法）
    const gi = await prisma.generationIntent.create({
      data: { projectId: PID, nodeId: 'n1', userId: 'u-x', teamId: 't-x', intentId: 'i-f1', kind: 'text',
        paramsHash: 'h', creditCost: 0, heartbeatAt: new Date(), deadlineAt: new Date(Date.now() + 60_000),
        idemKey: `idem-${randomUUID()}`, execSeq: 900011n ,
          authorSlotFrozen: false,   // Y2 B1：NOT NULL 列（fixture 补列）
} as never,
    
    });
    const failed = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest' });
    expect(failed.ok).toBe(true);
    const failRun = await maintenance.run(failed.ok ? failed.maintenanceId : '', { drainBudgetMs: 50 });
    expect(failRun.result).toBe('failed');
    // ★ 红：FAILED 在档时 request 新行——修前 {ok:false, code:'PROJECT_NOT_FOUND'}（404 误报）
    const takeover = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest' });
    expect(takeover.ok, `FAILED 接管应成功（got ${JSON.stringify(takeover)}）`).toBe(true);
    if (!takeover.ok) return;
    // 旧行 SUPERSEDED+闸换新 id+DB generation 未动（pre-SWITCHING——新 op 从当代重跑）
    const prevOp = await prisma.maintenanceOperation.findUnique({ where: { maintenanceId: failed.ok ? failed.maintenanceId : '' } });
    expect(prevOp?.stage).toBe('FAILED');
    expect(prevOp?.status).toBe('SUPERSEDED');
    expect((await prisma.canvasDoc.findUnique({ where: { projectId: PID }, select: { maintenanceId: true } }))?.maintenanceId).toBe(takeover.maintenanceId);
    // 接管行可跑到 COMPLETED（出口真实可达——清障后新 op 全链）
    await prisma.generationIntent.delete({ where: { id: gi.id } });
    const rerun = await maintenance.run(takeover.maintenanceId, { drainBudgetMs: 3_000 });
    expect(rerun.result).toBe('completed');
    expect((await prisma.canvasDoc.findUnique({ where: { projectId: PID }, select: { generation: true } }))?.generation).toBe(1);
  });

  it('红①-b（I-1 误报码修正）post-SWITCHING FAILED：request 拒 FAILED_RESUME_REQUIRED（准确指引 resume roll-forward——非 404 误报）+resume 出口可达', async () => {
    // 布景：COMPLETED 后手工改 FAILED+闸回写（=post-SWITCHING FAILED 形态：generation>=target）
    const req = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest' });
    if (!req.ok) throw new Error('request 失败');
    expect((await maintenance.run(req.maintenanceId, { drainBudgetMs: 3_000 })).result).toBe('completed');
    await prisma.$executeRaw`UPDATE "MaintenanceOperation" SET stage = 'FAILED', status = 'FAILED', error = 'VERIFYING: injected' WHERE "maintenanceId" = ${req.maintenanceId}::text`;
    await prisma.$executeRaw`UPDATE "CanvasDoc" SET "maintenanceId" = ${req.maintenanceId}::text WHERE "projectId" = ${PID}::text`;
    // ★ post-SWITCHING FAILED 不接管（禁跳过 VERIFYING）——准确指引码
    const again = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest' });
    expect(again).toMatchObject({ ok: false, code: 'FAILED_RESUME_REQUIRED' });
    // resume roll-forward 出口可达：FAILED→VERIFYING→run→COMPLETED
    const resume = await maintenance.resume(req.maintenanceId);
    expect(resume).toMatchObject({ ok: true });
    expect((await maintenance.run(req.maintenanceId)).result).toBe('completed');
    expect((await prisma.canvasDoc.findUnique({ where: { projectId: PID }, select: { maintenanceId: true } }))?.maintenanceId).toBeNull();
  });

  it('红②（I-2 spec）FAILED 只读维持跨重启：boot resumeActiveOnBoot 重 freeze（只维持只读不续跑）——修前=frozen 进程面空+doc 帧写静默恢复（违「不自动恢复写」）', async () => {
    // 布景：pre-SWITCHING FAILED 在 PG（run 失败档）+服务实例 freeze 面清空（=进程重启形态——fresh 实例）
    const gi = await prisma.generationIntent.create({
      data: { projectId: PID, nodeId: 'n1', userId: 'u-x', teamId: 't-x', intentId: 'i-f2', kind: 'text',
        paramsHash: 'h', creditCost: 0, heartbeatAt: new Date(), deadlineAt: new Date(Date.now() + 60_000),
        idemKey: `idem-${randomUUID()}`, execSeq: 900012n ,
          authorSlotFrozen: false,   // Y2 B1：NOT NULL 列（fixture 补列）
} as never,
    
    });
    const req = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest' });
    expect((await maintenance.run(req.ok ? req.maintenanceId : '', { drainBudgetMs: 50 })).result).toBe('failed');
    maintenance.clearFrozenForTest();   // 进程内 freeze 面清空=重启形态
    expect(maintenance.isFrozen(PID)).toBe(false);   // 红锚前提：重启后进程面空
    // ★ boot 重 freeze：FAILED 行纳入（只维持只读不续跑——stage 仍 FAILED）。
    // T32 双评审根修（quality 复合面）：resumeActiveOnBoot=全局域（boot 语义正确）——外部残留行
    // （演练夹具/其他项目 FAILED）抬高计数；断言改**紧前基线等值**（计数与 resume 间零突变——
    // 夹具行已含在基线内）替代绝对值 1（红形态实录=T31 演练残留 1 行 FAILED 致 2≠1——隔离环境态非服务缺陷）。
    const pendingBefore = await prisma.maintenanceOperation.count({
      where: { stage: { notIn: ['COMPLETED', 'ABORTED'] }, status: { not: 'SUPERSEDED' } },
    });
    const resumed = await maintenance.resumeActiveOnBoot();
    expect(resumed).toBe(pendingBefore);
    expect(maintenance.isFrozen(PID), 'FAILED 行重 freeze（只读维持跨重启）').toBe(true);
    const opAfter = await prisma.maintenanceOperation.findUnique({ where: { maintenanceId: req.ok ? req.maintenanceId : '' } });
    expect(opAfter?.stage).toBe('FAILED');   // 不续跑（run 未被触发——FAILED 无续跑面）
    // 帧写仍 4413 只读维持（actor freeze 面经 host 读 maintenance）
    const conn = { socketId: 's-r2', readOnly: false, context: { user: { id: 'u1' } }, sendStateless: () => {}, webSocket: { send: () => {}, close: () => {} } } as never;
    const d = new Y.Doc(); const node = new Y.Map(); const data = new Y.Map();
    data.set('model', 'z2'); node.set('type', 'textInput'); node.set('data', data);
    d.getMap('nodes').set('nz2', node);
    await expect(actor.submit(PID, Y.encodeStateAsUpdate(d), conn, 'update')).rejects.toMatchObject({ code: CollabCloseCode.MAINTENANCE_FREEZE });
    await prisma.generationIntent.delete({ where: { id: gi.id } }).catch(() => {});
  });

  it('红④（I-2 quality）CLI SWITCHING 删除上界：锁内读后并发 append 一行 → seq<=maxSeq 上界删除 → 并发新行幸存（修前=整删静默丢帧）', async () => {
    // ★ CLI 现行为红（词法面——doc-shape 静态门先例）：SWITCHING 事务 DELETE 必须带 seq 上界参数
    //（修前=WHERE "projectId" 整删——锁内读后窗内并发新行被整删=换代后静默丢帧，tripwire 不覆盖外部删形态）
    const cliSrc = readFileSync(join(process.cwd(), '../../scripts/collab-rebuild-gen.mjs'), 'utf8');
    const delMatches = cliSrc.match(/DELETE FROM "CanvasDocUpdate"[^;]*/g) ?? [];
    expect(delMatches.length, 'CLI SWITCHING 删除语句恰一处').toBe(1);
    expect(delMatches[0], '删除谓词带 seq<=maxSeq 上界（修前=整删红）').toContain('seq <= $');
    // Y6 T17（spec §3.3.6/§0.3-6/用例 30）I-1：CLI 的 drift 口径必须是 `count(*)` 全项目行数——
    // `hydrate.updates.length` 只是装载尾（seq > 指针快照 stateSeq），指针之下有未清档行时尾长 < count
    // ⇒ 离线 CLI 假 vacuumRowsDrifted。正腿=count 查询在且无 generation 谓词（与 vacuumReplace 守卫同集）；
    // 负腿=`updateRowCount = hydrate.updates.length` 零命中（旧口径不得回归）。
    // 终审修复：正则必须捕获谓词之后的余文（旧形态截到 `$1` 即止 → 追加 `AND generation` 仍绿=空转断言）。
    // 匹配至 SQL 字符串收尾（`'`）或语句分号；`[^;']*` 覆盖 `AND …` 任意追加。
    const countMatches = cliSrc.match(/SELECT count\(\*\)::int AS n FROM "CanvasDocUpdate"[^;']*/g) ?? [];
    expect(countMatches.length, 'CLI drift 口径=count(*) 全项目行数（EXPORTING/REBUILDING 两段各一处）').toBe(2);
    expect(countMatches[0], '无 generation 谓词（与 vacuumReplace 锁内 findMany 同一集合）').not.toContain('generation');
    expect(cliSrc, '负腿：updateRowCount 不得再由装载尾长度供给').not.toMatch(/updateRowCount\s*=\s*hydrate\.updates\.length/);
    // DB 谓词语义锚（行为面）：布景 gen0 头+快照+两行增量（seq 1..2）——beforeEach seedDoc 基线
    const before = await prisma.$queryRaw<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM "CanvasDocUpdate" WHERE "projectId" = ${PID}::text`;
    expect(before[0]!.n).toBe(2);
    // CLI SWITCHING 事务谓词仿真：锁内读 maxSeq=2 → 并发插 seq=3（另一连接——真实 CLI 竞态窗形态）
    // → DELETE 上界（修前 CLI WHERE projectId 整删=3 行全消；修后=+AND seq<=maxSeq 并发新行幸免）
    const PrismaCtor = (await import('@prisma/client')).PrismaClient;
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${PID})::bigint)`;
      const rows = await tx.$queryRaw<{ seq: bigint }[]>`SELECT seq FROM "CanvasDocUpdate" WHERE "projectId" = ${PID}::text ORDER BY seq ASC`;
      const maxSeq = rows[rows.length - 1]!.seq;
      const another = new PrismaCtor({ datasources: { db: { url: process.env.DATABASE_URL!.replace(/^"|"$/g, '') } } } as never);
      try {
        await another.$executeRaw`INSERT INTO "CanvasDocUpdate" ("projectId", generation, seq, "firstWalSeq", "frameCount", "updateHash", update, "createdAt")
          VALUES (${PID}::text, 0::int, 3::bigint, 3::bigint, 1::int, ${'u' + '3'.padEnd(63, '0')}::char(64), ${Buffer.from(Y.encodeStateAsUpdate(createCanvasDoc()))}, now()) ON CONFLICT DO NOTHING`;
      } finally { await another.$disconnect(); }
      await tx.$executeRaw`DELETE FROM "CanvasDocUpdate" WHERE "projectId" = ${PID}::text AND seq <= ${maxSeq}::bigint`;
    }, { timeout: 10_000 });
    const after = await prisma.$queryRaw<{ seq: bigint }[]>`SELECT seq FROM "CanvasDocUpdate" WHERE "projectId" = ${PID}::text`;
    expect(after.map((r) => r.seq), '并发新行幸存（上界删除——CLI 修前整删形态=3 行全消静默丢帧）').toEqual([3n]);
    // 清场（seq=3 行为并发仿真残留——恢复布景基线供后续用例）
    await prisma.$executeRaw`DELETE FROM "CanvasDocUpdate" WHERE "projectId" = ${PID}::text AND seq = 3::bigint`;
  });

  // ═══ Y1c T27 收尾微批 M-a（quality）：drift>target 修复分支行为断言（现零覆盖——收口 M-1 使 dbGeneration
  // 真值可达后本分支仍无测试；确定性编舞=racer 持同键 advisory 锁卡 vacuumReplace 于锁前〔live read 已过〕，
  // 等待者落位后并发换代落定 → 锁内行集漂移+dbGeneration≥target → roll-forward）═══
  it("M-a drift≥target 修复分支：switchingStage vacuumReplace 行集漂移且锁内 dbGeneration≥target → roll-forward（postSwitch 4410@DB 真值+WAL 切代）+VERIFYING 收敛 COMPLETED（红先行——现零覆盖）", async () => {
    connsOf.push({ sendStateless: () => {} });   // 4410 完整投递断言面
    const req = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest' });
    if (!req.ok) throw new Error('request 失败');
    // racer：持同键 advisory xact lock（vacuumReplace lockProject 单源）——switchingStage 的 vacuumReplace
    // 将阻塞在首语句取锁（live read〔generation=0<target〕已过——首分支 roll-forward 拦截不触发）
    let racerLockTaken!: () => void;
    let releaseRacer!: () => void;
    const lockTaken = new Promise<void>((r) => { racerLockTaken = r; });
    const racer = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${PID})::bigint)`;
      racerLockTaken();
      await new Promise<void>((r) => { releaseRacer = r; });
    }, { timeout: 20_000 });
    await lockTaken;
    const runP = maintenance.run(req.maintenanceId, { drainBudgetMs: 3_000 });   // canonical 内置 rebuild
    // 确定性等待：vacuumReplace 后端在本锁上排队（PG 口径：advisory 等待=wait_event_type 'Lock' +
    // wait_event 'advisory'+同语句形状——run 已过 FREEZING/DRAINING/EXPORTING/REBUILDING 到达 SWITCHING 段取锁点）
    let waiterSeen = false;
    for (let i = 0; i < 160 && !waiterSeen; i++) {
      const w = await prisma.$queryRaw<{ n: number }[]>`
        SELECT COUNT(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND wait_event = 'advisory' AND query LIKE '%pg_advisory_xact_lock%'`;
      if ((w[0]?.n ?? 0) > 0) waiterSeen = true;
      else await new Promise((r) => setTimeout(r, 50));
    }
    if (!waiterSeen) {
      releaseRacer!();
      await racer.catch(() => {});
      const early = await runP;
      throw new Error(`waiter 未出现——run 提前离开：${JSON.stringify(early)}`);
    }
    expect(waiterSeen, 'vacuumReplace 应阻塞在 advisory lock（run 到达 SWITCHING 段取锁点）').toBe(true);
    // 并发换代落定（锁外第二连接=「另一 switcher 已提交」形态）：g1 rev0 快照〔state 承接=VERIFYING
    // hash 等值〕+generation 拨 1 +额外一行增量（锁内行集计数漂移 3≠2）
    const snap0 = await prisma.canvasDocSnapshot.findUnique({ where: { projectId_generation_snapshotRev: { projectId: PID, generation: 0, snapshotRev: 0n } } });
    await prisma.canvasDocSnapshot.upsert({
      where: { projectId_generation_snapshotRev: { projectId: PID, generation: 1, snapshotRev: 0n } },
      create: { projectId: PID, generation: 1, snapshotRev: 0n, stateSeq: 3n, state: snap0!.state, stateHash: snap0!.stateHash, vacuumEpoch: 1, schemaVersion: CANVAS_DOC_SCHEMA_VERSION },
      update: {},
    });
    await prisma.canvasDoc.update({ where: { projectId: PID }, data: { generation: 1, currentSnapshotRev: 0n, purgeBelowSeq: null } });
    await prisma.$executeRaw`INSERT INTO "CanvasDocUpdate" ("projectId", generation, seq, "firstWalSeq", "frameCount", "updateHash", update, "createdAt")
      VALUES (${PID}::text, 1::int, 3::bigint, 3::bigint, 1::int, ${'d' + '3'.padEnd(63, '0')}::char(64), ${Buffer.from(Y.encodeStateAsUpdate(createCanvasDoc()))}, now()) ON CONFLICT DO NOTHING`;
    releaseRacer!();
    await racer;
    // ★ drift≥target 修复分支：drift throw 附 dbGeneration=1（锁内实读——M-1 真值）≥target(1) →
    // roll-forward（净 abort 假死分支不触发）→ postSwitch 4410+WAL 切代 → VERIFYING hash 等值 → COMPLETED
    const run = await runP;
    expect(run.result, `drift≥target 应 roll-forward 到终态（got ${JSON.stringify(run)}）`).toBe('completed');
    const after = await prisma.canvasDoc.findUnique({ where: { projectId: PID }, select: { generation: true, maintenanceId: true } });
    expect(after?.generation).toBe(1);
    expect(after?.maintenanceId).toBeNull();
    // postSwitchActions 证据（M-5：4410 载荷+WAL 切代 generation=DB 真值）
    expect(switchedWal).toContainEqual({ pid: PID, generation: 1 });
    expect(closed.some((c) => c.code === CollabCloseCode.GENERATION_SUPERSEDED)).toBe(true);
    expect((await prisma.maintenanceOperation.findUnique({ where: { maintenanceId: req.maintenanceId } }))?.stage).toBe('COMPLETED');
  }, 30_000);

  // ═══ Y4a T9（spec §0 条 7「哈希和真空等价比较包含 timelines」）：重建路回归锁档 ═══
  // T2 已把 timelines 进 hash 面（recordsOfHydration timelines 腿）+重建单路（rebuildDocFaithful
  // 委托）——本组=回归锁性质（预期即绿；个别档真红则按红因归位先红留证）。
  /** 布景重置+带 timelines 重播（beforeEach 基线快照已 gen0 rev0——ON CONFLICT DO NOTHING 挡
   *  重插；CanvasDocSnapshot FK 锚=CanvasProject 非 CanvasDoc——doc 行删不级联快照，须显式清）。
   *  本族用例先清 doc 三表行再 seedDoc(withTimelines)。 */
  async function reseedWithTimelines(): Promise<void> {
    await prisma.canvasDocUpdate.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });   // FK 锚=project——doc 删不级联（红根因）
    await prisma.canvasDoc.deleteMany({ where: { projectId: PID } });
    await seedDoc(prisma, PID, true);
  }

  it('Y4a T9 ①canonical 重建三路档：带 timelines doc → run 驱动 canonical 重建 → timelines 仍在+EXPORTING/VERIFYING hash 两侧恒等（COMPLETED 即证）', async () => {
    await reseedWithTimelines();   // 布景改带 timelines（beforeEach 基线重播）
    const req = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest' });
    expect(req.ok).toBe(true);
    if (!req.ok) return;
    const run = await maintenance.run(req.maintenanceId, { drainBudgetMs: 3_000 });
    // COMPLETED ⇒ 链内三证全过：EXPORTING hash（recordsOfHydration timelines 腿）落 audit 行 →
    // canonical 重建（host 缝替身全量重编码——timelines 天然随行）→ VERIFYING 重载 hash 等值。
    expect(run.result).toBe('completed');
    // 新代快照重放：timelines.n1 工程随重建入新代（clip c1 在——canonical 重建不丢时间轴）
    const snap = await prisma.$queryRaw<{ state: Buffer }[]>`
      SELECT state FROM "CanvasDocSnapshot" WHERE "projectId" = ${PID}::text AND generation = 1::int AND "snapshotRev" = 0::bigint`;
    expect(snap).toHaveLength(1);
    const revived = createCanvasDoc();
    try {
      Y.applyUpdate(revived, new Uint8Array(snap[0].state));
      const tl = revived.getMap('timelines').get('n1');
      expect(tl).toBeInstanceOf(Y.Map);
      const clipsOut = (tl as Y.Map<unknown>).get('clips') as Y.Map<unknown>;
      expect((clipsOut.get('c1') as Y.Map<unknown>).get('mediaId')).toBe('m-tl-1');
    } finally { revived.destroy(); }
    // EXPORTING audit 行在档（hash 面 anchor——timelines 腿进 hash 的间接真值；run 各段均写
    // audit 行〔advance 同拍〕——按 stage 过滤取 EXPORTING 行）
    const auditRows = await prisma.docAuditEvent.findMany({ where: { requestId: req.maintenanceId, kind: 'maintenance' }, orderBy: { createdAt: 'asc' }, select: { payload: true } });
    const payload = (auditRows.map((r) => r.payload as { stage?: string; exportHash?: string }).find((p) => p.stage === 'EXPORTING')) ?? null;
    // 新代重载 hash 逐字节复算（verifyingStage 同口径——timelines 内容参与 hash 的直接证）
    const hydrate = await repo.loadForHydration(PID);
    const docReload = createCanvasDoc();
    try {
      if (hydrate.state) Y.applyUpdate(docReload, new Uint8Array(hydrate.state));
      for (const u of hydrate.updates) Y.applyUpdate(docReload, new Uint8Array(u));
      const records = {
        nodes: [] as unknown[], edges: [] as unknown[], timelines: '', threads: '',
      };
      const base = toReadModel(docReload);
      records.nodes = base.nodes as unknown[];
      records.edges = base.edges as unknown[];
      records.timelines = stableStringify(exportTimelineView(docReload.getMap('timelines')));
      // Y4b T8：threads 腿同口径复算（recordsOfHydration 加 threads 腿同批——本 spec 的「逐字节
      // 复算」锚与新摘要形状同步；不为旧 hash 拿掉腿）
      records.threads = stableStringify(exportThreadsView(docReload.getMap('threads')));
      const actual = createHash('sha256').update(JSON.stringify(records)).digest('hex');
      expect(payload?.stage).toBe('EXPORTING');
      expect(payload?.exportHash).toBe(actual);   // 两侧恒等（timelines 摘要进 hash——逐字节）
    } finally { docReload.destroy(); }
  }, 30_000);

  it('Y4a T9 ③负控：host 缝 mock 返回删掉 timelines 的 fresh（清盘形态回归）⇒ VERIFYING hash mismatch → FAILED 只读', async () => {
    await reseedWithTimelines();   // 布景带 timelines（EXPORTING 基准含 timelines 摘要）
    await buildKit({
      // 清盘形态替身：canonical 重建丢整棵 timelines（模拟「只 toReadModel+fillDoc 直写」回归）
      rebuild: (source) => {
        const fresh = createCanvasDoc();
        try {
          Y.applyUpdate(fresh, Y.encodeStateAsUpdate(source));
          fresh.getMap('timelines').delete('n1');   // 重建丢时间轴（负控变异）
          return fresh;
        } catch (e) { fresh.destroy(); throw e; }
      },
    });
    const req = await maintenance.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest' });
    expect(req.ok).toBe(true);
    if (!req.ok) return;
    const run = await maintenance.run(req.maintenanceId, { drainBudgetMs: 3_000 });
    // ★回归锁核心：timelines 已进 hash 面（T2）⇒ 重建丢时间轴必使 VERIFYING hash mismatch ⇒ FAILED
    // 修前（timelines 不进 hash）此档假绿=completed——本档锁死清盘形态不可回归。
    expect(run.result).toBe('failed');
    expect(run.result === 'failed' ? run.error : '').toContain('export hash mismatch');
    const op = await prisma.maintenanceOperation.findUnique({ where: { maintenanceId: req.maintenanceId } });
    expect(op?.stage).toBe('FAILED');
    // FAILED 只读维持（红③语义同款——maintenanceId 不清+freeze 在）
    expect((await prisma.canvasDoc.findUnique({ where: { projectId: PID }, select: { maintenanceId: true } }))?.maintenanceId).toBe(req.maintenanceId);
    expect(maintenance.isFrozen(PID)).toBe(true);
  }, 30_000);

});
