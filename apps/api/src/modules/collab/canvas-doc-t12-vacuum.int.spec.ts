// apps/api/src/modules/collab/canvas-doc-t12-vacuum.int.spec.ts
// Y1c T12（偏离 27/D2——真 PG int 池）：vacuum=generation++/新 docName(#g) 换代通道 DB 面。
// ①vacuumReplace 连续 seq 形态：新代快照 (g+1,rev0) 装载基线=旧代 maxSeq+旧代行同事务整删+
//   generation/vacuumEpoch（遥测 +1）落列+preVacuumSv 列退役（迁移 20261024160000——列在即红）。
// ②schemaVersion⇒generation 启动断言（spec §2 v5-5——违反拒启）：schemaVersion>current（downgrade
//   形态）与 schemaVersion≠current∧generation=0（未按「schema 硬切换必换代/清行」纪律收口）两类拒启；
//   正常行（sv=current）放行。
// ③T12 复核残留 I1.2 修红测（评审探针 3 真 PG 实证形态固化——era 定格 DB 真值化+expectedGeneration
//   改 ④ 源）：beginVacuumEra era 旧源=docGeneration.get(pid)??0（进程内）——doc 未装载投影恒 0
//   ⇒ Part A era≠DB 真值+4410 载荷 target 错（=1 非真代+1）；Part B expectedGeneration=0 ≠ 锁内
//   实读 ⇒ 永久 generation-drift 中止（可达：REST 显式 vacuum 不要求 doc 装载——gen≥1 项目重启后
//   首次/同进程连续第二次〔purge ③ 后 docGeneration 已清〕）。
// 运行：DATABASE_URL=postgresql://… pnpm --filter @flowweb/api test:int
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createHash } from 'node:crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import * as Y from 'yjs';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { CollabGateway } from './collab.gateway';
import { CollabShrinkService } from './collab-shrink.service';
import { CollabMaintenanceService } from './collab-maintenance.service';   // Y1c T27：vacuum 委托单换代入口
import { CollabSpoolService } from './collab-spool.service';
import { spoolForTest } from '../../test-utils/erasure-fixtures';
import { createLeaseStub } from './test-utils/lease-stub';
import { gatewayFacade } from './test-utils/collab-gateway-test-facade';
import { canvasDocName } from './doc-name.util';
import { createCanvasDoc } from './canvas-doc.factory';
import { stableStringify, exportTimelineView } from './collab-canary-semantic';   // Y4a T9：timelines 读回视图+稳定序列化单源（② 逐字节断言消费——禁第二份序列化）
import { CANVAS_DOC_SCHEMA_VERSION } from '@flowweb/shared';   // Y2 C1：sv 布景常量化（翻禁批 sv=3 拒载）
import { ensureProjectFixture, cleanupProjectFixture } from '../../test-utils/db-fixtures';
import { makeSpoolDir } from '../../test-utils/spool-dir';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;

const PID = 'y1c-t12-vacuum-int';

maybe('Y1c T12 vacuum 换代通道（真 PG）', () => {
  const prisma = new PrismaClient();
  const repo = new CanvasDocUpdateRepository(prisma as never);
  repo.setLeaseOwner('t12-int-owner');

  beforeAll(async () => {
    await ensureProjectFixture(prisma, PID);
  });
  afterAll(async () => {
    await cleanupProjectFixture(prisma, PID);
    await prisma.$disconnect();
  });

  /** 真空态字节（fresh clientID 重写形态——一节点 doc 全量编码） */
  function vacuumState(): Buffer {
    const doc = createCanvasDoc();
    doc.getMap('nodes').set('n1', new Y.Map([['type', 'textInput']]));
    const bytes = Buffer.from(Y.encodeStateAsUpdate(doc));
    doc.destroy();
    return bytes;
  }

  it('①vacuumReplace 连续 seq：generation++ + 新代快照 (g+1,rev0) 基线=旧代 maxSeq + 旧代行同事务整删 + vacuumEpoch 遥测 +1 + preVacuumSv 列退役', async () => {
    // 布景：gen0 头（快照 rev0 基线 0）+ 三行旧代增量（seq 1..3——insert-ratchet 形态直插）
    const state0 = Buffer.from([0, 0]);   // 空 update 合法种子
    await prisma.$executeRaw`INSERT INTO "CanvasDocSnapshot" ("projectId", generation, "snapshotRev", "stateSeq", state, "stateHash", "vacuumEpoch", "schemaVersion")
      VALUES (${PID}::text, 0::int, 0::bigint, 0::bigint, ${state0}, ${createHash('sha256').update(state0).digest('hex')}::char(64), 0::int, ${CANVAS_DOC_SCHEMA_VERSION}::int) ON CONFLICT DO NOTHING`;
    await prisma.$executeRaw`INSERT INTO "CanvasDoc" ("projectId", generation, "schemaVersion", "updatedAt")
      VALUES (${PID}::text, 0::int, ${CANVAS_DOC_SCHEMA_VERSION}::int, now()) ON CONFLICT DO NOTHING`;
    for (let seq = 1n; seq <= 3n; seq++) {
      const upd = Buffer.from(Y.encodeStateAsUpdate(createCanvasDoc()));
      await prisma.$executeRaw`INSERT INTO "CanvasDocUpdate" ("projectId", generation, seq, "firstWalSeq", "frameCount", "updateHash", update, "createdAt")
        VALUES (${PID}::text, 0::int, ${seq}::bigint, ${seq}::bigint, 1::int, ${'h' + String(seq).padStart(63, '0')}::char(64), ${upd}, now()) ON CONFLICT DO NOTHING`;
    }

    // ⑥ vacuumReplace（T12 收口 I1.2 四参形态——expectedGeneration=④ 装载读行值 0：本布景 DB gen=0 对齐）
    const state = vacuumState();
    const replaced = await repo.vacuumReplace(PID, state, 3, 0);   // 第三参=expectedRowCount（三行布景——非 sv）
    if ('aborted' in replaced) throw new Error(`vacuumReplace 意外 aborted（I1.2 判别面）: ${JSON.stringify(replaced)}`);
    const { generation } = replaced;
    expect(generation).toBe(1);
    // C3a-8（spec §3.2-3 恢复四路 vacuum 腿）：换代内容变（pgSeq 不重置）→同事务置 dirty；
    // 清 dirty 唯一路径=全量 rebuild（定代重放新代前缀）。
    expect((await prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID }, select: { bindingsDirty: true } })).bindingsDirty).toBe(true);

    // 换代通道 name 面：canonical wire 名跨代互异（generation/docName 必变——v1.3 同 name 反例死）
    expect(canvasDocName(PID, 0)).not.toBe(canvasDocName(PID, generation));
    expect(canvasDocName(PID, generation)).toBe(`project:${PID}#g1`);

    // 新代快照 (1, rev 0)：stateSeq=旧代 maxSeq（连续 seq——I2 ① 对齐）+stateHash=SHA-256
    const snap = await prisma.$queryRaw<{ stateSeq: bigint; stateHash: string; vacuumEpoch: number }[]>`
      SELECT "stateSeq", "stateHash", "vacuumEpoch" FROM "CanvasDocSnapshot"
      WHERE "projectId" = ${PID}::text AND generation = 1::int AND "snapshotRev" = 0::bigint`;
    expect(snap).toHaveLength(1);
    expect(snap[0].stateSeq).toBe(3n);
    expect(snap[0].stateHash).toBe(createHash('sha256').update(state).digest('hex'));
    expect(snap[0].vacuumEpoch).toBe(1);   // 遥测计数 +1（无行为分支）
    // 头行：generation=1+指针 rev0+purgeBelow 清档+vacuumEpoch 同步
    const head = await prisma.$queryRaw<{ generation: number; currentSnapshotRev: bigint; purgeBelowSeq: bigint | null; vacuumEpoch: number; pgSeq: bigint; walCheckpointSeq: bigint }[]>`
      SELECT generation, "currentSnapshotRev", "purgeBelowSeq", "vacuumEpoch", "pgSeq", "walCheckpointSeq" FROM "CanvasDoc" WHERE "projectId" = ${PID}::text`;
    expect(head[0].generation).toBe(1);
    expect(head[0].currentSnapshotRev).toBe(0n);
    expect(head[0].purgeBelowSeq).toBeNull();
    expect(head[0].vacuumEpoch).toBe(1);
    // 水位重置预演（T27 SWITCHING 全量重置的前置义务）：pgSeq/walCheckpointSeq **保留**（连续 seq）
    expect(head[0].pgSeq).toBe(0n);
    // 旧代增量行同事务整删（readConsistent 无 generation 过滤=设计——正确性由整删构造保证）
    const rows = await prisma.$queryRaw<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM "CanvasDocUpdate" WHERE "projectId" = ${PID}::text`;
    expect(rows[0].n).toBe(0);
    // preVacuumSv 列退役（迁移 20261024160000——列在即红；verify-indexes.sql 否定断言同锚）
    const col = await prisma.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM information_schema.columns WHERE table_name = 'CanvasDoc' AND column_name = 'preVacuumSv'`;
    expect(col[0].n).toBe(0);
  });

  it('②schemaVersion⇒generation 启动断言（违反拒启）：downgrade 形态（sv>current）与未收口旧 schema 行（sv≠current∧gen=0）拒；正常行放行', async () => {
    // ①正常行（本 PID 换代后 gen=1、sv=4=current〔Y2 C1 bump〕）——放行（含 sv≠current∧gen>0 的换代收口形态）
    await expect(repo.assertSchemaGenerationDiscipline()).resolves.toBeUndefined();
    // ②未收口旧 schema 行：sv=2（≠current）∧ gen=0 ⇒ 拒启（Y2 C1 后 sv=3 同档——gen>0 换代行由 ① 收口形态覆盖）
    const pidBad = PID + '-bad';
    await ensureProjectFixture(prisma, pidBad);
    await prisma.$executeRaw`INSERT INTO "CanvasDoc" ("projectId", generation, "schemaVersion", "updatedAt")
      VALUES (${pidBad}::text, 0::int, 3::int, now()) ON CONFLICT DO NOTHING`;
    await expect(repo.assertSchemaGenerationDiscipline()).rejects.toMatchObject({ schemaGenerationViolation: true });
    await cleanupProjectFixture(prisma, pidBad);
    // ③downgrade 形态：sv=99（>current）即使 gen>0 ⇒ 拒启（新版数据不可由旧代码解释）
    const pidNew = PID + '-new';
    await ensureProjectFixture(prisma, pidNew);
    await prisma.$executeRaw`INSERT INTO "CanvasDoc" ("projectId", generation, "schemaVersion", "updatedAt")
      VALUES (${pidNew}::text, 4::int, 99::int, now()) ON CONFLICT DO NOTHING`;
    await expect(repo.assertSchemaGenerationDiscipline()).rejects.toMatchObject({ schemaGenerationViolation: true });
    await cleanupProjectFixture(prisma, pidNew);
    // 收尾：本批布景无残留违例
    await expect(repo.assertSchemaGenerationDiscipline()).resolves.toBeUndefined();
  });
});

// ══ ③ T12 复核残留 I1.2 修（红测——评审探针 3 真 PG 实证形态固化）══
//  era 旧源=docGeneration.get(pid)??0（进程内投影）：doc 未装载（REST 显式 vacuum 不要求装载）
//  ⇒ 投影恒 0——Part A era≠DB 真值（4410 载荷 target=1 非真代+1）；Part B vacuumCore ⑥
//  expectedGeneration=era.current=0 ≠ 锁内实读 generation ⇒ aborted generation-drift——且无
//  装载回种即**永久中止**（同进程第二次 vacuum 时 purge ③ 已清 docGeneration，投影再恒 0）。
//  装置：真 PG repo 直构 gateway（shrink.spec buildGateway 先例）+CollabShrinkService 直构
//  （perm mock/docs mock）——doc 恒不装载（documents Map 空+无 loadDocument 调用）。
const PID_ERA = 'y1c-t12-vacuum-int-era';

maybe('Y1c T12 复核残留 I1.2：era 定格 DB 真值化+expectedGeneration ④ 源（真 PG——未装载 REST vacuum 形态）', () => {
  const prisma = new PrismaClient();
  const repo = new CanvasDocUpdateRepository(prisma as never);
  const spoolCleanups: Array<() => Promise<void>> = [];

  beforeAll(async () => { await ensureProjectFixture(prisma, PID_ERA); });
  beforeEach(async () => {
    await prisma.canvasDocUpdate.deleteMany({ where: { projectId: PID_ERA } });
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID_ERA } });
    await prisma.canvasDoc.deleteMany({ where: { projectId: PID_ERA } });
  });
  afterAll(async () => {
    for (const c of spoolCleanups.splice(0)) await c();
    await cleanupProjectFixture(prisma, PID_ERA);
    await prisma.$disconnect();
  });

  /** 布景：CanvasDoc 行 generation=g+指针快照 (g,rev0)——doc 未装载（gen≥1 项目重启后形态） */
  async function seedUnloadedDoc(generation: number): Promise<void> {
    const doc = createCanvasDoc();
    doc.getMap('nodes').set('n1', new Y.Map([['type', 'textInput']]));
    const state = Buffer.from(Y.encodeStateAsUpdate(doc));
    doc.destroy();
    await prisma.$executeRaw`INSERT INTO "CanvasDocSnapshot" ("projectId", generation, "snapshotRev", "stateSeq", state, "stateHash", "vacuumEpoch", "schemaVersion")
      VALUES (${PID_ERA}::text, ${generation}::int, 0::bigint, 0::bigint, ${state}, ${createHash('sha256').update(state).digest('hex')}::char(64), 0::int, ${CANVAS_DOC_SCHEMA_VERSION}::int)`;
    await prisma.$executeRaw`INSERT INTO "CanvasDoc" ("projectId", generation, "schemaVersion", "currentSnapshotRev", "updatedAt")
      VALUES (${PID_ERA}::text, ${generation}::int, ${CANVAS_DOC_SCHEMA_VERSION}::int, 0::bigint, now())`;
  }

  /** 直构 gateway（真 PG repo——DR era 定格 DB 读单源）+shrink service（REST vacuum 调用面） */
  async function buildKit(): Promise<{ gateway: CollabGateway; svc: CollabShrinkService }> {
    const d = await makeSpoolDir('y1c-t12-era-');
    spoolCleanups.push(d.cleanup);
    const spool = spoolForTest(d.dir);
    spool.setOwner('t12-era-owner');
    const gateway = new CollabGateway(
      {} as any, new EventEmitter2() as any, repo as any, createLeaseStub() as any,
      { resolve: vi.fn() } as any,
      0,
      undefined, undefined, undefined, spool,
    );
    gatewayFacade(gateway).forceCollabState('serving');
    // Y1c T27：vacuum 委托维护状态机（单换代入口）——真 CollabMaintenanceService over 真 PG
    // （actor 缺席=drain 走 spool 水面/在飞计数面；host=gateway 生产接线形态最小 adapter）
    const maintenance = new CollabMaintenanceService(prisma as never, repo, null, spool);
    maintenance.bindHost({
      logger: { log: () => {}, warn: () => {}, error: () => {}, debug: () => {}, verbose: () => {}, fatal: () => {} } as never,
      docConnections: () => [],
      hardClose: () => {},
      thawQuotaAndWait: async () => {},
      isQuotaFrozen: () => false,
      releaseResidentDoc: async () => {},
      switchWalGeneration: async () => {},
      // Y4a T2：rebuildDocFaithful host 缝（canonical 重建——生产=gateway 转发 DR 唯一拷贝器；
      // 本 kit 有真 gateway ⇒ 直连其 DR 单源〔vacuum 委托档断言面=rebuildVacuumDoc 等价链〕）。
      rebuildDocFaithful: (source) => gateway.rebuildDocFaithful(source),
      // Y6 T9：恢复档等价断言缝（同一 DR 单源）
      vacuumEquivalent: (oldDoc, newDoc) => gateway.vacuumEquivalent(oldDoc, newDoc),
    });
    const svc = new CollabShrinkService(
      { assertEditorWithTeam: vi.fn().mockResolvedValue({ role: 'PROJECT_EDITOR', teamId: 't1' }) } as any,
      { invalidateSnapshotCache: vi.fn() } as any,
      gateway,
      {} as any, {} as any,
      repo,
      maintenance,
    );
    return { gateway, svc };
  }

  // Y1c T32：era 定格用例（beginVacuumEra 驱动）随 vacuum era 死码删除——换代代际真值=T27
  // 状态机 SWITCHING 事务（vacuumReplace 锁内实读复核）承载，4410 载荷=t27.int :282 断言。

  it('未装载 doc 连续二次 REST vacuum：gen=1 布景 ⇒ 两次均成功换代 1→2→3（红=era 投影恒 0 ⇒ expectedGeneration=0≠DB ⇒ 永久 generation-drift 中止）', async () => {
    await seedUnloadedDoc(1);
    const { svc } = await buildKit();
    const r1 = await svc.vacuum(PID_ERA, 'u1');
    expect(r1.result).toBe('ok');   // Part B：红=旧 'generation-drift'（era.current=0 投影 ⇒ ⑥ 锁内复核 1≠0 中止）
    expect(r1.generation).toBe(2);
    // 第一次 vacuum purge ③ 后 docGeneration 已清+无装载回种——同进程连续第二次（形态②：era 再读 DB=2）
    const r2 = await svc.vacuum(PID_ERA, 'u1');
    expect(r2.result).toBe('ok');   // 红=旧形态第二次仍 era 投影 0=永久 generation-drift（直到某次装载回种）
    expect(r2.generation).toBe(3);
    const head = await prisma.$queryRaw<{ generation: number }[]>`SELECT generation FROM "CanvasDoc" WHERE "projectId" = ${PID_ERA}::text`;
    expect(head[0].generation).toBe(3);
    expect(canvasDocName(PID_ERA, 3)).toBe(`project:${PID_ERA}#g3`);   // 换代通道 DB 面（① 同锚）
  });

  // ══ Y4a T2（spec §0 条 7）：真空重建×timelines 根——shapeOf 两侧对称+内容搬入新代 ══
  it('Y4a T2-A：旧形态 doc（快照无 timelines 根）⇒ vacuum 仍 ok（fillDoc 物化后 fresh 恒带根——old 侧同造根才 shapeOf 等）', async () => {
    await seedUnloadedDoc(1);
    const { svc } = await buildKit();
    const r = await svc.vacuum(PID_ERA, 'u1');
    // 红序锚：fillDoc 物化 timelines 后、vacuumEquivalent 两侧 getMap 对称前 ⇒ shapeOf 单侧造根
    // ⇒ equivalence-failed（meta :780-781 假红同根因——修实现侧非改测试）。
    expect(r.result).toBe('ok');
    expect(r.generation).toBe(2);
  }, 60_000);

  it('Y4a T2-B：doc 带 timelines 根+内容 ⇒ vacuum ok 且时间轴搬入新代（rebuildDocFaithful 单源——deepCopyYMap U-2 既有路径）', async () => {
    // 布景：gen1 快照带 timelines.n1 工程子树（clip c1 mediaId=m-1）
    const doc = createCanvasDoc();
    try {
      doc.getMap('nodes').set('n1', new Y.Map([['type', 'textInput']]));
      const entry = new Y.Map();
      entry.set('version', 1);
      entry.set('fps', 30);
      const clips = new Y.Map();
      clips.set('c1', new Y.Map([['type', 'video'], ['mediaId', 'm-1'], ['span', { trackId: 'n1:video', start: 0, duration: 5 }]]));
      entry.set('clips', clips);
      doc.getMap('timelines').set('n1', entry);
      const state = Buffer.from(Y.encodeStateAsUpdate(doc));
      await prisma.$executeRaw`INSERT INTO "CanvasDocSnapshot" ("projectId", generation, "snapshotRev", "stateSeq", state, "stateHash", "vacuumEpoch", "schemaVersion")
        VALUES (${PID_ERA}::text, 1::int, 0::bigint, 0::bigint, ${state}, ${createHash('sha256').update(state).digest('hex')}::char(64), 0::int, ${CANVAS_DOC_SCHEMA_VERSION}::int)`;
      await prisma.$executeRaw`INSERT INTO "CanvasDoc" ("projectId", generation, "schemaVersion", "currentSnapshotRev", "updatedAt")
        VALUES (${PID_ERA}::text, 1::int, ${CANVAS_DOC_SCHEMA_VERSION}::int, 0::bigint, now())`;
    } finally { doc.destroy(); }
    const { svc } = await buildKit();
    const r = await svc.vacuum(PID_ERA, 'u1');
    expect(r.result).toBe('ok');
    expect(r.generation).toBe(2);
    // 新代快照重放：timelines.n1 工程搬入新代（clip c1 在——真空不丢时间轴）
    const snap = await prisma.$queryRaw<{ state: Buffer }[]>`
      SELECT state FROM "CanvasDocSnapshot" WHERE "projectId" = ${PID_ERA}::text AND generation = 2::int AND "snapshotRev" = 0::bigint`;
    expect(snap).toHaveLength(1);
    const revived = createCanvasDoc();
    try {
      Y.applyUpdate(revived, new Uint8Array(snap[0].state));
      const tl = revived.getMap('timelines').get('n1');
      expect(tl).toBeInstanceOf(Y.Map);
      const clipsOut = (tl as Y.Map<unknown>).get('clips') as Y.Map<unknown>;
      expect((clipsOut.get('c1') as Y.Map<unknown>).get('mediaId')).toBe('m-1');
      // ── Y4a T9（spec §0 条 7）：②真时间轴 vacuum 前后 stableStringify(timelines) 逐字节相等 ──
      //    （T2-B 档补断言——deepCopyYMap 搬内容后 exportTimelineView 单源视图两侧恒等）。
      const entry = new Y.Map();
      entry.set('version', 1);
      entry.set('fps', 30);
      const clips = new Y.Map();
      clips.set('c1', new Y.Map([['type', 'video'], ['mediaId', 'm-1'], ['span', { trackId: 'n1:video', start: 0, duration: 5 }]]));
      entry.set('clips', clips);
      const source = createCanvasDoc();
      try {
        source.getMap('timelines').set('n1', entry);
        // 逐字节断言（Y.Map 实例不可 toEqual——stableStringify 单源序列化后字符串恒等）
        expect(stableStringify(exportTimelineView(revived.getMap('timelines')))).toBe(stableStringify(exportTimelineView(source.getMap('timelines'))));
      } finally { source.destroy(); }
    } finally { revived.destroy(); }
  }, 60_000);

  // ══ Y4a T9（spec §0 条 7「哈希和真空等价比较包含 timelines」）：③负控——vacuumEquivalent
  //    timelines 内容深比。修前红：:821-838 现只 shapeOf+toReadModel 双比（toReadModel 结构性
  //    不含 timelines——公开零泄漏），深拷贝漏拷片段（fresh 缺 clip）仍判等价 ⇒ 断言 false 必红。 ══
  it('Y4a T9 ③负控：fresh 缺一个片段（深拷贝漏拷形态）⇒ vacuumEquivalent 判假（修前只比 toReadModel/shapeOf——时间轴差异不可见=红）', async () => {
    const { gateway } = await buildKit();
    // old：带 timelines.n1 两片段工程（c1 mediaId=m-a/c2 mediaId=m-b）
    const oldDoc = createCanvasDoc();
    try {
      oldDoc.getMap('nodes').set('n1', new Y.Map([['type', 'textInput']]));
      const entry = new Y.Map();
      entry.set('version', 1);
      entry.set('fps', 30);
      const clips = new Y.Map();
      clips.set('c1', new Y.Map([['type', 'video'], ['mediaId', 'm-a'], ['span', { trackId: 'n1:video', start: 0, duration: 5 }]]));
      clips.set('c2', new Y.Map([['type', 'video'], ['mediaId', 'm-b'], ['span', { trackId: 'n1:video', start: 5, duration: 3 }]]));
      entry.set('clips', clips);
      oldDoc.getMap('timelines').set('n1', entry);
      // fresh=rebuildDocFaithful 产物形态（nodes/edges 经 toReadModel+fillDoc——公开读模型等价），
      // 再模拟 deepCopyYMap 漏拷片段 c2（负控变异——「把信任 fillDoc 变成验证 fillDoc」的时间轴腿）。
      const rebuilt = gateway.rebuildDocFaithful(oldDoc);
      expect(rebuilt).not.toBeNull();
      try {
        ((rebuilt!.getMap('timelines').get('n1') as Y.Map<unknown>).get('clips') as Y.Map<unknown>).delete('c2');   // 漏拷变异
        expect(gateway.vacuumEquivalent(oldDoc, rebuilt!)).toBe(false);   // ★核心先红档：修前无内容比较 ⇒ true
      } finally { rebuilt!.destroy(); }
      // 对照组：未变异的 rebuild 产物恒等价（内容比较不引入假红——nodes/edges 等价档）
      const clean = gateway.rebuildDocFaithful(oldDoc);
      expect(clean).not.toBeNull();
      try { expect(gateway.vacuumEquivalent(oldDoc, clean!)).toBe(true); } finally { clean!.destroy(); }
      // 对照组：空根档两侧恒等（T2-A 不破——fillDoc 物化空根形态）
      const emptyOld = createCanvasDoc();
      try { expect(gateway.vacuumEquivalent(emptyOld, gateway.rebuildDocFaithful(emptyOld)!)).toBe(true); } finally { emptyOld.destroy(); }
    } finally { oldDoc.destroy(); }
  }, 60_000);
});
