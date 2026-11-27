// apps/api/src/modules/collab/collab-maintenance-restore-payload.int.spec.ts
// Y6 T9（spec §3.3.2 / §3.3.3 / §3.3.4 / §0.4-5 / §0.4-6）：恢复链主干——新代内容从快照行重建。
// 十一档（用例 12/13/14/17/18/19/40 + 用例 42 ②③ 真身注入腿）+ 指标发点一档：
//  ①正向：rev1/2/3 → 恢复到 rev1 → 新代 g+1、内容=rev1 快照行可见态、CanvasDocUpdate 零行、
//    指针 currentSnapshotRev=0、op COMPLETED、restoreTargetHash 64 hex；restore 终态指标 +1。
//  ②装载调用分布（用例 40 v2）：REBUILDING 段 loadForHydration/readAt/loadForHydrationAt/readConsistent
//    零调用；EXPORTING 1 次；VERIFYING 1 次；readSnapshotRow 恰 1 次（点读单源）。
//  ③删光该代全部增量行后恢复仍成功（用例 12 后半——锁死「没人把尾部拼回去」）。
//  ④中间行已 purge（seq∈(rev1.stateSeq, pgSeq] 被删）→ 仍成功（用例 13）。
//  ⑤rev0 (g,0,0) → 成功（用例 14）。
//  ⑥pin 活跃 → aborted canary-pin-active、解冻、零换代（用例 17）。
//  ⑦Y.Text 根 → aborted restore-unsupported-root、零换代（用例 18）。
//  ⑧vacuumEquivalent=false 注入桩 → aborted restore-equivalence-failed，断言不是 FAILED（用例 19）。
//  ⑨restoreTargetHash 与 recordsOfHydration({state: rebuiltState, updates: []}) 的 sha256 逐字节相等。
//  ⑩buildRestorePayload 内部 DB 异常（repo.count 抛）→ 外层 catch → aborted restore-rebuild-failed、
//    解冻、代数不变、重新读库 stage='ABORTED'（用例 42②）。
//  ⑪restoreTargetHash 写事务抛错 → 同一外层 catch 档（用例 42③）。
//  ⑫指标发点：maintenance 档三终态零计数（§0.4-5——restore 档才记）。
// 另：frameNodeIdsOf 直测（T9 新导出纯函数——T10 生命周期对齐的期望集来源）。
// 写门布景：service 注入真 PrismaService（测试态 writeGateProxy 生效——hash 事务首句 lockProject 的
// 合规性由它机器执法）；夹具行走裸 PrismaClient（既有 int 惯例）。
// 运行：DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" pnpm exec vitest run -c vitest.int.config.ts src/modules/collab/collab-maintenance-restore-payload.int.spec.ts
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
import { frameNodeIdsOf } from './collab-restore-align.service';
import { stableStringify, exportTimelineView, exportThreadsView } from './collab-canary-semantic';
import { collabRestoreDurationSeconds, collabRestoreTotal } from './collab-compact.metrics';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;

const PID = 'y6-t9-restore-payload-int';
const GEN = 3;                       // 快照所在代（CanvasDoc.generation）
const uid = (suffix: string) => `y6-t9-${suffix}-${randomUUID().slice(0, 8)}`;
const sha256hex = (b: Buffer) => createHash('sha256').update(b).digest('hex');

const noopLogger = { log: () => {}, warn: () => {}, error: () => {}, debug: () => {}, verbose: () => {}, fatal: () => {} } as unknown as Logger;

/** 节点构造（toReadModel 读面形态——与 t27/t12 int 夹具同款）。 */
function nodeMap(type: string): Y.Map<unknown> {
  const node = new Y.Map();
  const data = new Y.Map();
  data.set('model', 'y6-t9-restore');
  node.set('type', type);
  node.set('data', data);
  return node;
}

/** rev1/2/3 链：rev1=n1、rev2=+n2、rev3=-n2+n3（三份全量 state——快照行字节）。 */
function buildRevStates(): { rev1: Buffer; rev2: Buffer; rev3: Buffer } {
  const doc = createCanvasDoc();
  try {
    doc.getMap('nodes').set('n1', nodeMap('textInput'));
    const rev1 = Buffer.from(Y.encodeStateAsUpdate(doc));
    doc.getMap('nodes').set('n2', nodeMap('videoGen'));
    const rev2 = Buffer.from(Y.encodeStateAsUpdate(doc));
    doc.getMap('nodes').delete('n2');
    doc.getMap('nodes').set('n3', nodeMap('imageGen'));
    const rev3 = Buffer.from(Y.encodeStateAsUpdate(doc));
    return { rev1, rev2, rev3 };
  } finally { doc.destroy(); }
}

/** 可见读模型（内容断言面——Y.Map 实例不可 toEqual，plain JSON 可比）。 */
function readModelOf(state: Buffer): { nodes: unknown[]; edges: unknown[] } {
  const doc = createCanvasDoc();
  try {
    Y.applyUpdate(doc, new Uint8Array(state));
    const m = toReadModel(doc);
    return { nodes: m.nodes as unknown[], edges: m.edges as unknown[] };
  } finally { doc.destroy(); }
}

/** recordsOfHydration({state, updates: [], stateSeq: 0n}) 的 sha256（独立复算——spec §3.3.4 算法原文）。 */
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

/** 指标读面（prom-client label 匹配）。 */
async function counterValue(result: string): Promise<number> {
  const v = (await collabRestoreTotal.get()).values.find((s: any) => s.labels.result === result);
  return v?.value ?? 0;
}
async function durationCount(): Promise<number> {
  const v = (await collabRestoreDurationSeconds.get()).values.find(
    (s: any) => s.metricName === 'collab_restore_duration_seconds_count',
  );
  return v?.value ?? 0;
}

// ═══ frameNodeIdsOf 直测（非 DB——T10 对齐的期望集来源，单源导出最小契约） ═══
describe('Y6 T9 frameNodeIdsOf（T10 生命周期对齐期望集单源）', () => {
  it('只收帧词表 type 的节点：Y.Map 缺 type/词表外值/非对象值不入集', () => {
    const doc = createCanvasDoc();
    try {
      doc.getMap('nodes').set('n1', new Y.Map([['type', 'textInput']]));
      doc.getMap('nodes').set('n2', new Y.Map([['type', 'bogusNode']]));
      doc.getMap('nodes').set('n3', new Y.Map([['data', new Y.Map()]]));
      doc.getMap('nodes').set('n4', 'not-a-map' as unknown as Y.Map<unknown>);
      doc.getMap('nodes').set('n5', new Y.Map([['type', 'videoGen']]));
      expect([...frameNodeIdsOf(doc)].sort()).toEqual(['n1', 'n5']);
    } finally { doc.destroy(); }
  });
});

maybe('Y6 T9 恢复 payload：快照行点读重建 + REBUILDING 不装载 + restoreTargetHash（真 PG）', () => {
  const prisma = new PrismaClient();          // 夹具面（绕写门——既有 int 惯例）
  const prismaService = new PrismaService();  // service 面（测试态 writeGateProxy 生效）
  const repo = new CanvasDocUpdateRepository(prismaService as never);
  const registry = new CollabDocRegistryService(repo as never, {} as never);

  /** service 工厂：host 缝默认走真 DR（rebuildDocFaithful/vacuumEquivalent 真实语义——用例 ⑦ 的
   *  Y.Text 根判定、用例 ⑧ 的注入桩覆盖都经此单点）。prisma 可换（用例 ⑪ 的首事务失败门）。 */
  function makeService(opts: {
    vacuumEquivalent?: (oldDoc: Y.Doc, newDoc: Y.Doc) => boolean;
    prisma?: unknown;
  } = {}): CollabMaintenanceService {
    const svc = new CollabMaintenanceService((opts.prisma ?? prismaService) as never, repo);
    const host: CollabMaintenanceHost = {
      logger: noopLogger,
      docConnections: () => [],
      hardClose: () => {},
      thawQuotaAndWait: async () => {},
      isQuotaFrozen: () => false,
      releaseResidentDoc: async () => {},
      switchWalGeneration: async () => {},
      rebuildDocFaithful: (source) => registry.rebuildDocFaithful(source),
      vacuumEquivalent: opts.vacuumEquivalent ?? ((a, b) => registry.vacuumEquivalent(a, b)),
    };
    svc.bindHost(host);
    return svc;
  }

  const stageOf = async (mid: string): Promise<string> =>
    (await prisma.maintenanceOperation.findUnique({ where: { maintenanceId: mid }, select: { stage: true } }))?.stage ?? 'missing';

  const snapshotCount = () => prisma.canvasDocSnapshot.count({ where: { projectId: PID } });
  const headOf = () => prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID } });
  const snapOf = (generation: number, snapshotRev: bigint) =>
    prisma.canvasDocSnapshot.findUnique({ where: { projectId_generation_snapshotRev: { projectId: PID, generation, snapshotRev } } });

  async function insertHead(generation: number, currentSnapshotRev: bigint, pgSeq = 0n): Promise<void> {
    await prisma.canvasDoc.create({
      // raw CHECK canvas_doc_watermark_order_check：pgSeq ≤ walCheckpointSeq（同值即合法）
      data: { projectId: PID, generation, schemaVersion: CANVAS_DOC_SCHEMA_VERSION, currentSnapshotRev, pgSeq, walCheckpointSeq: pgSeq },
    });
  }

  async function insertSnapshots(generation: number, rows: Array<{ rev: bigint; stateSeq: bigint; state: Buffer }>): Promise<void> {
    for (const r of rows) {
      await prisma.canvasDocSnapshot.create({
        data: {
          projectId: PID, generation, snapshotRev: r.rev, stateSeq: r.stateSeq, state: r.state,
          stateHash: sha256hex(r.state), vacuumEpoch: 0, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
        },
      });
    }
  }

  /** 增量行（内容非恢复输入面——只喂 repo.count 与 vacuumReplace 行集守卫）。 */
  async function insertUpdates(generation: number, seqs: bigint[]): Promise<void> {
    for (const seq of seqs) {
      const upd = Buffer.from(Y.encodeStateAsUpdate(createCanvasDoc()));
      await prisma.$executeRaw`INSERT INTO "CanvasDocUpdate" ("projectId", generation, seq, "firstWalSeq", "frameCount", "updateHash", update, "createdAt")
        VALUES (${PID}::text, ${generation}::int, ${seq}::bigint, ${seq}::bigint, 1::int, ${'h' + String(seq).padStart(63, '0')}::char(64), ${upd}, now()) ON CONFLICT DO NOTHING`;
    }
  }

  /** 标准链布景：rev1/2/3（stateSeq 0/1/2）+ 指针 rev3 + 两行增量。 */
  async function seedRevChain(opts: { rows?: bigint[] } = {}): Promise<{ rev1: Buffer; rev2: Buffer; rev3: Buffer }> {
    const states = buildRevStates();
    await insertHead(GEN, 3n, 2n);
    await insertSnapshots(GEN, [
      { rev: 1n, stateSeq: 0n, state: states.rev1 },
      { rev: 2n, stateSeq: 1n, state: states.rev2 },
      { rev: 3n, stateSeq: 2n, state: states.rev3 },
    ]);
    await insertUpdates(GEN, opts.rows ?? [1n, 2n]);
    return states;
  }

  const opBase = (mid: string) => ({
    maintenanceId: mid, projectId: PID,
    sourceGeneration: GEN, targetGeneration: GEN + 1,
    schemaVersion: CANVAS_DOC_SCHEMA_VERSION, cutoffPgSeq: 0n,
    idempotencyKey: `idem-${mid}`,
  });

  /** op 行落库 + CanvasDoc 闸（终态 ABORTED 清闸/COMPLETED 清闸由被测代码负责）。 */
  async function placeOp(mid: string, data: Record<string, unknown>): Promise<void> {
    await prisma.maintenanceOperation.create({ data: { ...opBase(mid), ...data } as never });
    await prisma.canvasDoc.update({ where: { projectId: PID }, data: { maintenanceId: mid } });
  }

  const restoreCoords = (over: { snapshotRev?: bigint; stateSeq?: bigint } = {}) => ({
    kind: 'restore',
    restoreGeneration: GEN,
    restoreSnapshotRev: over.snapshotRev ?? 1n,
    restoreStateSeq: over.stateSeq ?? 0n,
    restoreConfirmGeneration: GEN,
  });

  beforeAll(async () => {
    await ensureProjectFixture(prisma, PID);
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await prisma.docAuditEvent.deleteMany({ where: { projectId: PID } });
    await prisma.canaryPin.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });   // FK 锚=CanvasProject（doc 删不级联）
    await prisma.canvasDocUpdate.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDoc.deleteMany({ where: { projectId: PID } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await prisma.docAuditEvent.deleteMany({ where: { projectId: PID } });
    await prisma.canaryPin.deleteMany({ where: { projectId: PID } });
    await cleanupProjectFixture(prisma, PID);
    await prisma.$disconnect();
    await prismaService.$disconnect();
  });

  // ═══ ① 正向（用例 12 主档）═══
  it('① 恢复到 rev1 → 新代 g+1、内容=rev1 可见态、增量行 0、指针 rev0、COMPLETED、hash 64 hex；restore completed 指标 +1', async () => {
    const { rev1 } = await seedRevChain();
    const mid = uid('forward');
    await placeOp(mid, { ...restoreCoords(), stage: 'REBUILDING', status: 'ACTIVE' });
    const svc = makeService();
    await svc.freezeForStage(mid);
    const completedBefore = await counterValue('completed');
    const durationBefore = await durationCount();

    const run = await svc.run(mid);

    expect(run).toEqual({ result: 'completed', generation: GEN + 1 });
    expect(svc.isFrozen(PID), 'COMPLETED 解冻').toBe(false);
    const head = await headOf();
    expect(head.generation).toBe(GEN + 1);
    expect(head.currentSnapshotRev).toBe(0n);
    expect(head.maintenanceId, 'COMPLETED 清闸').toBeNull();
    expect(await prisma.canvasDocUpdate.count({ where: { projectId: PID } }), '旧代增量整删').toBe(0);
    const op = await prisma.maintenanceOperation.findUniqueOrThrow({ where: { maintenanceId: mid } });
    expect(op.stage).toBe('COMPLETED');
    expect(op.restoreTargetHash).toMatch(/^[0-9a-f]{64}$/);
    const newSnap = await snapOf(GEN + 1, 0n);
    expect(newSnap, '新代 rev0 快照在档').not.toBeNull();
    expect(readModelOf(newSnap!.state), '内容=rev1 快照行可见态').toEqual(readModelOf(rev1));
    expect(await counterValue('completed'), 'restore completed 指标').toBe(completedBefore + 1);
    expect(await durationCount(), 'restore 时长观测').toBe(durationBefore + 1);
  });

  // ═══ ② 装载调用分布（用例 40 v2 定稿）═══
  it('② 装载分布：REBUILDING 零装载（loadForHydration/readAt/loadForHydrationAt/readConsistent）、EXPORTING 1、VERIFYING 1、readSnapshotRow 恰 1', async () => {
    await seedRevChain();
    const mid = uid('load-dist');
    await placeOp(mid, { ...restoreCoords(), stage: 'EXPORTING', status: 'ACTIVE' });

    const loadStages: string[] = [];
    const origLoad = repo.loadForHydration.bind(repo);
    vi.spyOn(repo, 'loadForHydration').mockImplementation(async (pid: string) => {
      loadStages.push(await stageOf(mid));
      return origLoad(pid);
    });
    const repoInternals = repo as unknown as { readConsistent: (pid: string, opts?: unknown) => Promise<unknown> };
    const readConsistentStages: string[] = [];
    const origReadConsistent = repoInternals.readConsistent.bind(repo);
    vi.spyOn(repoInternals, 'readConsistent').mockImplementation(async (pid: string, opts?: unknown) => {
      readConsistentStages.push(await stageOf(mid));
      return origReadConsistent(pid, opts);
    });
    const readAtSpy = vi.spyOn(repo, 'readAt');
    const loadAtSpy = vi.spyOn(repo, 'loadForHydrationAt');
    const readSnapshotSpy = vi.spyOn(repo, 'readSnapshotRow');

    const svc = makeService();
    const run = await svc.run(mid);

    expect(run).toEqual({ result: 'completed', generation: GEN + 1 });
    // 段级分布（stage 标签在调用发生时读库真值）：REBUILDING 恒不出现
    expect(loadStages, 'EXPORTING 1 次 + VERIFYING 1 次；REBUILDING 零').toEqual(['EXPORTING', 'VERIFYING']);
    expect(readConsistentStages, 'readConsistent 同分布（无第三处直读）').toEqual(['EXPORTING', 'VERIFYING']);
    expect(readAtSpy, 'readAt 零调用').not.toHaveBeenCalled();
    expect(loadAtSpy, 'loadForHydrationAt 零调用').not.toHaveBeenCalled();
    expect(readSnapshotSpy, '点读快照行=恢复唯一输入面').toHaveBeenCalledTimes(1);
  });

  // ═══ ③ 删光增量行仍成功（用例 12 后半）═══
  it('③ 删光该代全部增量行后恢复仍成功（快照行=唯一输入；updates 语义自证）', async () => {
    const { rev1 } = await seedRevChain();
    await prisma.canvasDocUpdate.deleteMany({ where: { projectId: PID } });
    const mid = uid('no-rows');
    await placeOp(mid, { ...restoreCoords(), stage: 'REBUILDING', status: 'ACTIVE' });

    const run = await makeService().run(mid);

    expect(run).toEqual({ result: 'completed', generation: GEN + 1 });
    const newSnap = await snapOf(GEN + 1, 0n);
    expect(readModelOf(newSnap!.state)).toEqual(readModelOf(rev1));
    expect(await prisma.canvasDocUpdate.count({ where: { projectId: PID } })).toBe(0);
  });

  // ═══ ④ 中间行已 purge（用例 13）═══
  it('④ 中间行已 purge：seq∈(rev1.stateSeq, pgSeq] 被删 → 仍成功且内容=rev1 快照态', async () => {
    const { rev1 } = buildRevStates();
    // rev1 的 stateSeq=1（快照已覆盖 seq1）；pgSeq=3。删掉 seq>1 的中段行——只剩前缀行 seq1。
    await insertHead(GEN, 3n, 3n);
    await insertSnapshots(GEN, [
      { rev: 1n, stateSeq: 1n, state: rev1 },
      { rev: 2n, stateSeq: 2n, state: rev1 },
      { rev: 3n, stateSeq: 3n, state: rev1 },
    ]);
    await insertUpdates(GEN, [1n, 2n, 3n]);
    await prisma.canvasDocUpdate.deleteMany({ where: { projectId: PID, seq: { gt: 1n } } });
    const mid = uid('mid-purged');
    await placeOp(mid, { ...restoreCoords({ stateSeq: 1n }), stage: 'REBUILDING', status: 'ACTIVE' });

    const run = await makeService().run(mid);

    expect(run).toEqual({ result: 'completed', generation: GEN + 1 });
    const newSnap = await snapOf(GEN + 1, 0n);
    expect(readModelOf(newSnap!.state), '内容=rev1 快照态（尾部未被拼回）').toEqual(readModelOf(rev1));
    expect(await prisma.canvasDocUpdate.count({ where: { projectId: PID } })).toBe(0);
  });

  // ═══ ⑤ rev0（用例 14）═══
  it('⑤ rev0 坐标 (g,0,0)（genesis 行在）→ 成功；可见态=genesis 态', async () => {
    const { rev1 } = buildRevStates();
    await insertHead(GEN, 0n, 0n);
    await insertSnapshots(GEN, [{ rev: 0n, stateSeq: 0n, state: rev1 }]);
    const mid = uid('rev0');
    await placeOp(mid, { ...restoreCoords({ snapshotRev: 0n, stateSeq: 0n }), stage: 'REBUILDING', status: 'ACTIVE' });

    const run = await makeService().run(mid);

    expect(run).toEqual({ result: 'completed', generation: GEN + 1 });
    const newSnap = await snapOf(GEN + 1, 0n);
    expect(readModelOf(newSnap!.state)).toEqual(readModelOf(rev1));
  });

  // ═══ ⑥ pin 活跃（用例 17）═══
  it('⑥ pin 活跃：run() 把 vacuumReplace 的 canary-pin-active 映射成 aborted + 解冻 + 零换代', async () => {
    await seedRevChain();
    await prisma.canaryPin.create({
      data: {
        projectId: PID, generation: GEN, snapshotRev: 1n, stateSeq: 0n, pgSeqAt: 2n,
        hashVersion: 1, leaseUntil: new Date(Date.now() + 60_000), expiresAt: new Date(Date.now() + 15 * 60_000),
      },
    });
    const mid = uid('pin');
    await placeOp(mid, { ...restoreCoords(), stage: 'REBUILDING', status: 'ACTIVE' });
    const svc = makeService();
    await svc.freezeForStage(mid);
    const snapshotsBefore = await snapshotCount();

    const run = await svc.run(mid);

    expect(run).toEqual({ result: 'aborted', stage: 'ABORTED', detail: 'canary-pin-active' });
    expect(svc.isFrozen(PID), 'ABORTED 解冻').toBe(false);
    expect((await headOf()).generation, '零换代').toBe(GEN);
    expect(await snapshotCount(), '零新快照行').toBe(snapshotsBefore);
    const op = await prisma.maintenanceOperation.findUniqueOrThrow({ where: { maintenanceId: mid } });
    expect(op.stage, '重新读库').toBe('ABORTED');
  });

  // ═══ ⑦ Y.Text 根（用例 18）═══
  it('⑦ Y.Text 根快照 → aborted restore-unsupported-root、零换代（真 DR 根判定）', async () => {
    const doc = createCanvasDoc();
    let state: Buffer;
    try {
      doc.getText('t').insert(0, 'root-text');
      state = Buffer.from(Y.encodeStateAsUpdate(doc));
    } finally { doc.destroy(); }
    await insertHead(GEN, 0n, 0n);
    await insertSnapshots(GEN, [{ rev: 0n, stateSeq: 0n, state }]);
    const mid = uid('text-root');
    await placeOp(mid, { ...restoreCoords({ snapshotRev: 0n, stateSeq: 0n }), stage: 'REBUILDING', status: 'ACTIVE' });
    const svc = makeService();
    await svc.freezeForStage(mid);
    const snapshotsBefore = await snapshotCount();
    const abortedBefore = await counterValue('aborted');

    const run = await svc.run(mid);

    expect(run).toEqual({ result: 'aborted', stage: 'ABORTED', detail: 'restore-unsupported-root' });
    expect(svc.isFrozen(PID)).toBe(false);
    expect((await headOf()).generation).toBe(GEN);
    expect(await snapshotCount()).toBe(snapshotsBefore);
    expect((await prisma.maintenanceOperation.findUniqueOrThrow({ where: { maintenanceId: mid } })).stage).toBe('ABORTED');
    expect(await counterValue('aborted'), 'restore aborted 指标').toBe(abortedBefore + 1);
  });

  // ═══ ⑧ 等价断言失败（用例 19）═══
  it('⑧ vacuumEquivalent=false 注入桩 → aborted restore-equivalence-failed、零换代、断言不是 FAILED', async () => {
    await seedRevChain();
    const mid = uid('equiv');
    await placeOp(mid, { ...restoreCoords(), stage: 'REBUILDING', status: 'ACTIVE' });
    const svc = makeService({ vacuumEquivalent: () => false });
    await svc.freezeForStage(mid);
    const snapshotsBefore = await snapshotCount();

    const run = await svc.run(mid);

    expect(run.result, '断言不是 FAILED').toBe('aborted');
    expect(run).toEqual({ result: 'aborted', stage: 'ABORTED', detail: 'restore-equivalence-failed' });
    expect(svc.isFrozen(PID), '解冻').toBe(false);
    expect((await headOf()).generation).toBe(GEN);
    expect(await snapshotCount()).toBe(snapshotsBefore);
    expect((await prisma.maintenanceOperation.findUniqueOrThrow({ where: { maintenanceId: mid } })).stage).toBe('ABORTED');
  });

  // ═══ ⑨ hash 逐字节（spec §3.3.4）═══
  it('⑨ restoreTargetHash = sha256(recordsOfHydration({state: rebuiltState, updates: []}))（独立复算逐字节相等）', async () => {
    await seedRevChain();
    const mid = uid('hash');
    await placeOp(mid, { ...restoreCoords(), stage: 'REBUILDING', status: 'ACTIVE' });

    const run = await makeService().run(mid);
    expect(run.result).toBe('completed');

    const op = await prisma.maintenanceOperation.findUniqueOrThrow({ where: { maintenanceId: mid } });
    const newSnap = await snapOf(GEN + 1, 0n);
    expect(op.restoreTargetHash).toBe(hashOfState(newSnap!.state));
  });

  // ═══ ⑩ buildRestorePayload 内部 DB 异常（用例 42②）═══
  it("⑩ buildRestorePayload 内部 repo.count 抛 DB 异常 → 外层 catch → aborted restore-rebuild-failed、解冻、代数不变、库 stage='ABORTED'", async () => {
    await seedRevChain();
    const mid = uid('payload-db');
    await placeOp(mid, { ...restoreCoords(), stage: 'REBUILDING', status: 'ACTIVE' });
    const svc = makeService();
    await svc.freezeForStage(mid);
    vi.spyOn(repo, 'count').mockRejectedValueOnce(new Error('count-boom'));

    const run = await svc.run(mid);

    expect(run).toEqual({ result: 'aborted', stage: 'ABORTED', detail: 'restore-rebuild-failed' });
    expect(svc.isFrozen(PID), 'ABORTED 解冻').toBe(false);
    const head = await headOf();
    expect(head.generation, '代数不变').toBe(GEN);
    expect(head.maintenanceId, '闸已清').toBeNull();
    expect((await prisma.maintenanceOperation.findUniqueOrThrow({ where: { maintenanceId: mid } })).stage, '重新读库').toBe('ABORTED');
  });

  // ═══ ⑪ restoreTargetHash 写事务抛错（用例 42③）═══
  it("⑪ restoreTargetHash 写事务抛错 → 同一外层 catch 档：aborted restore-rebuild-failed、重新读库 stage='ABORTED'", async () => {
    await seedRevChain();
    const mid = uid('hash-tx');
    await placeOp(mid, { ...restoreCoords(), stage: 'REBUILDING', status: 'ACTIVE' });
    // 首笔 service 级事务=hash 写事务（REBUILDING 起步无 advance；buildRestorePayload 零事务）
    let txCalls = 0;
    const failingPrisma = new Proxy(prismaService as object, {
      get(target, prop, receiver) {
        if (prop === '$transaction') {
          const raw = Reflect.get(target, prop, target) as (arg: unknown, opts?: unknown) => Promise<unknown>;
          return (arg: unknown, opts?: unknown) => {
            txCalls += 1;
            if (txCalls === 1) return Promise.reject(new Error('hash-tx-boom'));
            return raw.call(target, arg, opts);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const svc = makeService({ prisma: failingPrisma });
    await svc.freezeForStage(mid);

    const run = await svc.run(mid);

    expect(txCalls, '布景自证：hash 事务确实被触发并失败').toBeGreaterThanOrEqual(1);
    expect(run).toEqual({ result: 'aborted', stage: 'ABORTED', detail: 'restore-rebuild-failed' });
    expect(svc.isFrozen(PID), 'ABORTED 解冻').toBe(false);
    const head = await headOf();
    expect(head.generation, '代数不变').toBe(GEN);
    expect(head.maintenanceId, '闸已清').toBeNull();
    const op = await prisma.maintenanceOperation.findUniqueOrThrow({ where: { maintenanceId: mid } });
    expect(op.stage, '重新读库').toBe('ABORTED');
    expect(op.restoreTargetHash, 'hash 事务未提交').toBeNull();
  });

  // ═══ ⑫ maintenance 档不记 restore 指标（§0.4-5）═══
  it('⑫ 指标发点：maintenance 档跑到 COMPLETED 不计 restore 三终态/时长', async () => {
    await insertHead(GEN, 0n, 0n);
    await insertSnapshots(GEN, [{ rev: 0n, stateSeq: 0n, state: Buffer.from(Y.encodeStateAsUpdate(createCanvasDoc())) }]);
    const mid = uid('maint-metrics');
    await placeOp(mid, { kind: 'maintenance', stage: 'REBUILDING', status: 'ACTIVE' });
    const before = { completed: await counterValue('completed'), aborted: await counterValue('aborted'), failed: await counterValue('failed'), duration: await durationCount() };
    const payloadState = Buffer.from(Y.encodeStateAsUpdate(createCanvasDoc()));

    const run = await makeService().run(mid, {
      buildRebuildPayload: async () => ({ ok: true as const, state: payloadState, updateRowCount: 0 }),
    });

    expect(run).toEqual({ result: 'completed', generation: GEN + 1 });
    expect(await counterValue('completed'), 'maintenance 档不记 completed').toBe(before.completed);
    expect(await counterValue('aborted')).toBe(before.aborted);
    expect(await counterValue('failed')).toBe(before.failed);
    expect(await durationCount(), 'maintenance 档不记时长').toBe(before.duration);
  });
});
