// apps/api/src/modules/collab/collab-restore-align.int.spec.ts
// Y6 T10（spec §3.3.10 / §0.4-7——用例 35 对齐档 + 用例 42 第三腿）：生命周期对齐搬进
// `vacuumReplace` 的 `inTx`——与换代同一个事务（代数 +1、增量整删、`lockProject` 仍持）。
// 九档（无 skip）：
//  ① 甲被恢复：快照后删甲 → 恢复 → 甲当前行 `ACTIVE`（新 lifecycleSeq）、`DeliveryFence.state='ACTIVE'`
//     且 `fenceSeq` = 新行值、甲旧行 `isCurrent=false` 仍在。
//  ② 乙被拿掉：快照后新建乙 → 恢复 → 乙当前行 `DELETED`、fence `DELETED`、`LifecycleObligation` 计数不变
//     （不调用 tick——义务行集原样）。
//  ③ 钱与已完成义务：`RefundObligation` 行数不变、已 `DONE` 的义务（`LifecycleObligation`）不改写。
//  ④ 同事务回滚：对齐**写完**再注入抛错 → `CanvasDoc.generation` 不变、`CanvasDocUpdate` 行集不变、
//     `CanvasDocSnapshot` 无新行、`NodeLifecycle`/`DeliveryFence` 原样（对齐写随换代事务回滚）、
//     `maintenanceId` 由后续 ABORTED 清掉。
//  ⑤ 空期望集仍跑：恢复到无帧节点的画布 → 所有当前 `ACTIVE` 行收成 `DELETED`（锁死「空集不是跳过」）。
//  ⑥ `kind='maintenance'` 不跑对齐（payload 故意带 expectedNodes 也不写 NodeLifecycle——锁
//     `op.kind === 'restore'` 门，生产 vacuum 委托档从不提供 expectedNodes）。
//  ⑦ 非帧脏行被收成 `DELETED`（§0.4-7——对齐函数不加类型过滤；`frameNodeIdsOf` 不含该 id）。
//  ⑧ 用例 42 第三腿：对齐桩抛错 → `run()` 返回 `{result:'aborted', detail:'switch-tx-rolled-back'}` 且
//     `frozen` 已清。
//  ⑤ 用例 35⑤（T13）：恢复后清扫一轮——三条 PENDING 义务全 DONE（零墓碑/零 orphaned/零退款）。
// 用例 35 的「清扫一轮」归 T13（本任务的清扫器还不认当前行——在这里跑 tick() 要么红、要么假绿）。
// ④/⑧ 的桩：`alignLifecycleProjectionInTx` 是模块级导出（非注入面）——vi.mock 模块并 pass-through
// 到真身，由 failMode 控制抛错点位（before=事务内零对齐写；after=对齐写完再抛=锁死整笔回滚含对齐写）。
// 写门布景：service 注入真 PrismaService（测试态 writeGateProxy 生效）；夹具行走裸 PrismaClient（既有 int 惯例）。
// 运行：DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" pnpm exec vitest run -c vitest.int.config.ts src/modules/collab/collab-restore-align.int.spec.ts
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { PrismaClient, type Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import { CANVAS_DOC_SCHEMA_VERSION } from '@flowweb/shared';
import type { Logger } from '@nestjs/common';
import { CollabMaintenanceService, type CollabMaintenanceHost } from './collab-maintenance.service';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { CollabDocRegistryService } from './collab-doc-registry.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ensureProjectFixture, cleanupProjectFixture } from '../../test-utils/db-fixtures';
import { createCanvasDoc } from './canvas-doc.factory';
import { frameNodeIdsOf } from './collab-restore-align.service';
import { RuntimeFeedService } from './runtime-feed.service';
import { LifecycleObligationSweeper } from './lifecycle-obligation.sweeper';
import { TeamCreditService } from '../team/team-credit.service';
import { CreditLedgerService } from '../team/credit-ledger.service';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;

const PID = 'y6-t10-restore-align-int';
const GEN = 3;                       // 快照所在代（CanvasDoc.generation）
const uid = (suffix: string) => `y6-t10-${suffix}-${randomUUID().slice(0, 8)}`;
const sha256hex = (b: Buffer) => createHash('sha256').update(b).digest('hex');

const noopLogger = { log: () => {}, warn: () => {}, error: () => {}, debug: () => {}, verbose: () => {}, fatal: () => {} } as unknown as Logger;

// ═══ 对齐桩（模块级导出非注入面——vi.mock pass-through + failMode 控制抛错点位）═══
const alignCtl = vi.hoisted(() => ({ mode: 'pass' as 'pass' | 'throw-before' | 'throw-after', calls: 0 }));

vi.mock('./collab-restore-align.service', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./collab-restore-align.service')>();
  // RED 相位该导出尚不存在——用宽松取值避免类型门先于断言门（Step 3 后恒有值）。
  const realAlign = (orig as Record<string, unknown>).alignLifecycleProjectionInTx as
    ((tx: Prisma.TransactionClient, projectId: string, expected: ReadonlySet<string>) => Promise<{ activated: number; deleted: number }>) | undefined;
  return {
    ...orig,
    alignLifecycleProjectionInTx: async (tx: Prisma.TransactionClient, projectId: string, expected: ReadonlySet<string>) => {
      alignCtl.calls += 1;
      if (alignCtl.mode === 'throw-before') throw new Error('align-boom');
      if (!realAlign) throw new Error('alignLifecycleProjectionInTx missing（RED 相位——断言应已红）');
      const out = await realAlign(tx, projectId, expected);
      if (alignCtl.mode === 'throw-after') throw new Error('align-boom-after');
      return out;
    },
  };
});

/** 节点构造（toReadModel 读面形态——与 T9 夹具同款；type 取自帧词表）。 */
function nodeMap(type: string): Y.Map<unknown> {
  const node = new Y.Map();
  const data = new Y.Map();
  data.set('model', 'y6-t10-restore');
  node.set('type', type);
  node.set('data', data);
  return node;
}

/** 由构造回调产全量快照字节（快照行 state 载荷）。 */
function stateOf(build: (doc: Y.Doc) => void): Buffer {
  const doc = createCanvasDoc();
  try { build(doc); return Buffer.from(Y.encodeStateAsUpdate(doc)); } finally { doc.destroy(); }
}

/** 快照字节 → frameNodeIdsOf（⑦ 的期望集不含脏行断言面）。 */
function frameIdsOfState(state: Buffer): Set<string> {
  const doc = createCanvasDoc();
  try { Y.applyUpdate(doc, new Uint8Array(state)); return frameNodeIdsOf(doc); } finally { doc.destroy(); }
}

maybe('Y6 T10 生命周期对齐搬进 vacuumReplace.inTx（真 PG——用例 35 对齐档 + 用例 42 第三腿）', () => {
  const prisma = new PrismaClient();          // 夹具面（绕写门——既有 int 惯例）
  const prismaService = new PrismaService();  // service 面（测试态 writeGateProxy 生效）
  const repo = new CanvasDocUpdateRepository(prismaService as never);
  const registry = new CollabDocRegistryService(repo as never, {} as never);

  function makeService(): CollabMaintenanceService {
    const svc = new CollabMaintenanceService(prismaService as never, repo);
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
    return svc;
  }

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

  /** 增量行（喂 repo.count 与 vacuumReplace 行集守卫；④ 断言行集不变）。 */
  async function insertUpdates(generation: number, seqs: bigint[]): Promise<void> {
    for (const seq of seqs) {
      const upd = Buffer.from(Y.encodeStateAsUpdate(createCanvasDoc()));
      await prisma.$executeRaw`INSERT INTO "CanvasDocUpdate" ("projectId", generation, seq, "firstWalSeq", "frameCount", "updateHash", update, "createdAt")
        VALUES (${PID}::text, ${generation}::int, ${seq}::bigint, ${seq}::bigint, 1::int, ${'h' + String(seq).padStart(63, '0')}::char(64), ${upd}, now()) ON CONFLICT DO NOTHING`;
    }
  }

  const opBase = (mid: string) => ({
    maintenanceId: mid, projectId: PID,
    sourceGeneration: GEN, targetGeneration: GEN + 1,
    schemaVersion: CANVAS_DOC_SCHEMA_VERSION, cutoffPgSeq: 0n,
    idempotencyKey: `idem-${mid}`,
  });

  /** op 行落库 + CanvasDoc 闸（终态 ABORTED/COMPLETED 清闸由被测代码负责）。 */
  async function placeOp(mid: string, data: Record<string, unknown>): Promise<void> {
    await prisma.maintenanceOperation.create({ data: { ...opBase(mid), ...data } as never });
    await prisma.canvasDoc.update({ where: { projectId: PID }, data: { maintenanceId: mid } });
  }

  const restoreCoords = {
    kind: 'restore',
    restoreGeneration: GEN,
    restoreSnapshotRev: 1n,
    restoreStateSeq: 0n,
    restoreConfirmGeneration: GEN,
  };

  /** NodeLifecycle 当前行/历史行直插（C 档不在 GUARDED_WRITE_MODELS——spec 明说可直接 create）。 */
  async function seedLifecycle(rows: Array<{ nodeId: string; seq: bigint; state: 'ACTIVE' | 'DELETED'; isCurrent?: boolean }>): Promise<void> {
    await prisma.nodeLifecycle.createMany({
      data: rows.map((r) => ({ projectId: PID, nodeId: r.nodeId, lifecycleSeq: r.seq, isCurrent: r.isCurrent ?? true, state: r.state, walSeq: 0n })),
    });
  }

  async function seedFence(nodeId: string, seq: bigint, state: 'ACTIVE' | 'DELETED'): Promise<void> {
    await prisma.deliveryFence.create({ data: { projectId: PID, nodeId, fenceSeq: seq, state } });
  }

  const lifecycleRows = () => prisma.nodeLifecycle.findMany({
    where: { projectId: PID }, orderBy: [{ nodeId: 'asc' }, { lifecycleSeq: 'asc' }],
  });
  const fenceRows = () => prisma.deliveryFence.findMany({
    where: { projectId: PID }, orderBy: { nodeId: 'asc' },
  });
  const currentOf = (nodeId: string) => prisma.nodeLifecycle.findFirst({ where: { projectId: PID, nodeId, isCurrent: true } });
  const fenceOf = (nodeId: string) => prisma.deliveryFence.findUnique({ where: { projectId_nodeId: { projectId: PID, nodeId } } });
  const headOf = () => prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID } });
  const snapshotCount = () => prisma.canvasDocSnapshot.count({ where: { projectId: PID } });
  const snapOfNewGen = () => prisma.canvasDocSnapshot.findUnique({
    where: { projectId_generation_snapshotRev: { projectId: PID, generation: GEN + 1, snapshotRev: 0n } },
  });

  /** 标准恢复布景：快照 rev1（载荷由 build 产）+ 头行 + 可选增量行。 */
  async function seedRestoreDoc(rev1: Buffer, updates: bigint[] = []): Promise<void> {
    await insertHead(GEN, 1n, updates.length > 0 ? updates[updates.length - 1] : 0n);
    await insertSnapshots(GEN, [{ rev: 1n, stateSeq: 0n, state: rev1 }]);
    if (updates.length > 0) await insertUpdates(GEN, updates);
  }

  /** 恢复到 rev1 的执行入口（REBUILDING 起跑——EXPORTING 跳过；④ 需要行集时自行传 updates）。 */
  async function runRestore(mid: string): Promise<Awaited<ReturnType<CollabMaintenanceService['run']>>> {
    await placeOp(mid, { ...restoreCoords, stage: 'REBUILDING', status: 'ACTIVE' });
    const svc = makeService();
    await svc.freezeForStage(mid);
    return svc.run(mid);
  }

  beforeAll(async () => {
    await ensureProjectFixture(prisma, PID);
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    alignCtl.mode = 'pass';
    alignCtl.calls = 0;
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await prisma.docAuditEvent.deleteMany({ where: { projectId: PID } });
    await prisma.lifecycleObligation.deleteMany({ where: { projectId: PID } });
    await prisma.nodeLifecycle.deleteMany({ where: { projectId: PID } });
    await prisma.deliveryFence.deleteMany({ where: { projectId: PID } });
    await prisma.refundObligation.deleteMany({ where: { intentRowId: { startsWith: PID } } });
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });   // FK 锚=CanvasProject（doc 删不级联）
    await prisma.canvasDocUpdate.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDoc.deleteMany({ where: { projectId: PID } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    alignCtl.mode = 'pass';
  });

  afterAll(async () => {
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await prisma.docAuditEvent.deleteMany({ where: { projectId: PID } });
    await prisma.lifecycleObligation.deleteMany({ where: { projectId: PID } });
    await prisma.nodeLifecycle.deleteMany({ where: { projectId: PID } });
    await prisma.deliveryFence.deleteMany({ where: { projectId: PID } });
    await prisma.refundObligation.deleteMany({ where: { intentRowId: { startsWith: PID } } });
    await cleanupProjectFixture(prisma, PID);
    await prisma.$disconnect();
    await prismaService.$disconnect();
  });

  // ═══ ① 甲被恢复（快照后删甲 → 恢复）═══
  it('① 甲被恢复：当前行 ACTIVE（新 lifecycleSeq）+ fence ACTIVE 同值 + 旧行 isCurrent=false 保留', async () => {
    const rev1 = stateOf((d) => { d.getMap('nodes').set('n1', nodeMap('textInput')); });
    await seedRestoreDoc(rev1);
    // 快照后删甲：当前行 DELETED（seq1）+ fence DELETED
    await seedLifecycle([{ nodeId: 'n1', seq: 1n, state: 'DELETED' }]);
    await seedFence('n1', 1n, 'DELETED');
    const mid = uid('restore-a');

    const run = await runRestore(mid);

    expect(run).toEqual({ result: 'completed', generation: GEN + 1 });
    const cur = await currentOf('n1');
    expect(cur, '甲当前行在档').not.toBeNull();
    expect(cur!.state, '甲被恢复=ACTIVE').toBe('ACTIVE');
    expect(cur!.lifecycleSeq, '新 lifecycleSeq=MAX+1').toBe(2n);
    expect(cur!.walSeq, '非帧触发行——walSeq=0n').toBe(0n);
    const old = await prisma.nodeLifecycle.findUnique({
      where: { projectId_nodeId_lifecycleSeq: { projectId: PID, nodeId: 'n1', lifecycleSeq: 1n } },
    });
    expect(old, '甲旧行保留').not.toBeNull();
    expect(old!.isCurrent, '旧行只翻 isCurrent=false（不删）').toBe(false);
    expect(old!.state).toBe('DELETED');
    const fence = await fenceOf('n1');
    expect(fence!.state, 'fence 随新行=ACTIVE').toBe('ACTIVE');
    expect(fence!.fenceSeq, 'fenceSeq=新 lifecycleSeq').toBe(cur!.lifecycleSeq);
    expect(await prisma.nodeLifecycle.count({ where: { projectId: PID, nodeId: 'n1', isCurrent: true } }), '当前行唯一').toBe(1);
  });

  // ═══ ② 乙被拿掉（快照后新建乙 → 恢复）═══
  it('② 乙被拿掉：当前行 DELETED + fence DELETED + LifecycleObligation 计数不变（不跑清扫）', async () => {
    const rev1 = stateOf((d) => { d.getMap('nodes').set('n1', nodeMap('textInput')); });
    await seedRestoreDoc(rev1);
    // 快照后新建乙：两条当前 ACTIVE 行（n1 在期望集、n2 不在）
    await seedLifecycle([
      { nodeId: 'n1', seq: 1n, state: 'ACTIVE' },
      { nodeId: 'n2', seq: 2n, state: 'ACTIVE' },
    ]);
    await seedFence('n1', 1n, 'ACTIVE');
    await seedFence('n2', 2n, 'ACTIVE');
    // 义务行在档（对齐不写义务——计数/行集必须原样）
    await prisma.lifecycleObligation.create({
      data: { projectId: PID, nodeId: 'n2', kind: 'NODE_DELETED', walSeq: 9n, state: 'PENDING', attempts: 0 },
    });
    const obligationsBefore = await prisma.lifecycleObligation.findMany({ where: { projectId: PID }, orderBy: { id: 'asc' } });
    const mid = uid('restore-b');

    const run = await runRestore(mid);

    expect(run).toEqual({ result: 'completed', generation: GEN + 1 });
    const n2 = await currentOf('n2');
    expect(n2!.state, '乙被拿掉=DELETED').toBe('DELETED');
    expect(n2!.lifecycleSeq, '新 DELETED 行 seq=MAX+1').toBe(3n);
    const fenceN2 = await fenceOf('n2');
    expect(fenceN2!.state, 'fence 随新行=DELETED').toBe('DELETED');
    expect(fenceN2!.fenceSeq).toBe(n2!.lifecycleSeq);
    // n1 已在期望集且 ACTIVE ⇒ 零写（行原样、fence 原样）
    const n1 = await currentOf('n1');
    expect(n1!.lifecycleSeq, 'n1 不产生新行').toBe(1n);
    expect((await fenceOf('n1'))!.fenceSeq).toBe(1n);
    const obligationsAfter = await prisma.lifecycleObligation.findMany({ where: { projectId: PID }, orderBy: { id: 'asc' } });
    expect(obligationsAfter, '零义务：LifecycleObligation 行集/计数不变（不跑清扫）').toEqual(obligationsBefore);
  });

  // ═══ ③ 钱与已完成义务 ═══
  it('③ RefundObligation 行数不变、已 DONE 的义务不改写', async () => {
    const rev1 = stateOf((d) => { d.getMap('nodes').set('n1', nodeMap('videoGen')); });
    await seedRestoreDoc(rev1);
    await seedLifecycle([{ nodeId: 'n1', seq: 1n, state: 'DELETED' }]);   // 让对齐确有写入（甲被恢复）
    await seedFence('n1', 1n, 'DELETED');
    await prisma.refundObligation.create({
      data: { intentRowId: `${PID}-intent`, execSeq: 1n, deleteWalSeq: 1n, reversesId: `${PID}-rev`, creditAmount: 42, state: 'DONE' },
    });
    await prisma.lifecycleObligation.create({
      data: { projectId: PID, nodeId: 'n1', kind: 'EXEC_FINALIZE', walSeq: 5n, state: 'DONE', attempts: 3 },
    });
    const refundBefore = await prisma.refundObligation.findMany({ where: { intentRowId: `${PID}-intent` } });
    const obligationsBefore = await prisma.lifecycleObligation.findMany({ where: { projectId: PID } });
    const mid = uid('money');

    const run = await runRestore(mid);

    expect(run).toEqual({ result: 'completed', generation: GEN + 1 });
    expect(await prisma.refundObligation.findMany({ where: { intentRowId: `${PID}-intent` } }), '退款行原样').toEqual(refundBefore);
    expect(await prisma.lifecycleObligation.findMany({ where: { projectId: PID } }), 'DONE 义务原样（不改写/不新增）').toEqual(obligationsBefore);
    expect((await currentOf('n1'))!.state, '布景自证：对齐确实跑过').toBe('ACTIVE');
  });

  // ═══ ④ 同事务回滚（对齐写完再抛）═══
  it('④ 对齐写完再抛错 → 整笔回滚：代数/增量行集/快照/生命周期行全不变、闸由 ABORTED 清掉', async () => {
    const rev1 = stateOf((d) => { d.getMap('nodes').set('n1', nodeMap('textInput')); });
    await seedRestoreDoc(rev1, [1n, 2n]);
    await seedLifecycle([{ nodeId: 'n1', seq: 1n, state: 'DELETED' }]);
    await seedFence('n1', 1n, 'DELETED');
    const mid = uid('tx-rollback');
    const before = {
      generation: (await headOf()).generation,
      updateSeqs: (await prisma.canvasDocUpdate.findMany({ where: { projectId: PID }, orderBy: { seq: 'asc' }, select: { seq: true } })).map((r) => r.seq),
      snapshotCount: await snapshotCount(),
      lifecycle: await lifecycleRows(),
      fences: await fenceRows(),
    };
    alignCtl.mode = 'throw-after';

    const run = await runRestore(mid);

    expect(run).toEqual({ result: 'aborted', stage: 'ABORTED', detail: 'switch-tx-rolled-back' });
    expect(alignCtl.calls, '布景自证：对齐桩确实进入（写后抛=锁死整笔回滚含对齐写）').toBe(1);
    expect(alignCtl.mode, '布景自证：桩字段生效面').toBe('throw-after');
    const head = await headOf();
    expect(head.generation, 'algebra 不变').toBe(before.generation);
    expect(head.maintenanceId, '闸由后续 ABORTED 清掉').toBeNull();
    expect(
      (await prisma.canvasDocUpdate.findMany({ where: { projectId: PID }, orderBy: { seq: 'asc' }, select: { seq: true } })).map((r) => r.seq),
      'CanvasDocUpdate 行集不变',
    ).toEqual(before.updateSeqs);
    expect(await snapshotCount(), 'CanvasDocSnapshot 无新行').toBe(before.snapshotCount);
    expect(await lifecycleRows(), '对齐写随换代事务回滚（NodeLifecycle 原样）').toEqual(before.lifecycle);
    expect(await fenceRows(), 'DeliveryFence 原样').toEqual(before.fences);
    const op = await prisma.maintenanceOperation.findUniqueOrThrow({ where: { maintenanceId: mid } });
    expect(op.stage, '重新读库').toBe('ABORTED');
  });

  // ═══ ⑤ 空期望集仍跑 ═══
  it('⑤ 空期望集仍跑：恢复到无帧节点的画布 → 所有当前 ACTIVE 行收成 DELETED', async () => {
    // 快照里只有一个非帧 type 节点 ⇒ frameNodeIdsOf 空集（空集不是跳过）
    const rev1 = stateOf((d) => { d.getMap('nodes').set('plain', nodeMap('stickyNote')); });
    await seedRestoreDoc(rev1);
    await seedLifecycle([{ nodeId: 'n1', seq: 1n, state: 'ACTIVE' }]);
    await seedFence('n1', 1n, 'ACTIVE');
    const mid = uid('empty-expected');

    const run = await runRestore(mid);

    expect(run).toEqual({ result: 'completed', generation: GEN + 1 });
    const snap = await snapOfNewGen();
    expect(frameIdsOfState(snap!.state).size, '布景自证：新代画布无帧节点').toBe(0);
    const n1 = await currentOf('n1');
    expect(n1!.state, '空期望集仍跑对齐：ACTIVE → DELETED').toBe('DELETED');
    expect(n1!.lifecycleSeq).toBe(2n);
    const fence = await fenceOf('n1');
    expect(fence!.state).toBe('DELETED');
    expect(fence!.fenceSeq).toBe(2n);
  });

  // ═══ ⑥ maintenance 不跑对齐 ═══
  it("⑥ kind='maintenance' 不跑对齐：payload 带 expectedNodes 也不写 NodeLifecycle（行集/计数不变）", async () => {
    await insertHead(GEN, 0n, 0n);
    await insertSnapshots(GEN, [{ rev: 0n, stateSeq: 0n, state: stateOf(() => {}) }]);
    await seedLifecycle([{ nodeId: 'n1', seq: 1n, state: 'DELETED' }]);
    await seedFence('n1', 1n, 'DELETED');
    const mid = uid('maint-no-align');
    const before = { lifecycle: await lifecycleRows(), fences: await fenceRows() };
    const payloadState = stateOf((d) => { d.getMap('nodes').set('n1', nodeMap('textInput')); });

    await placeOp(mid, { kind: 'maintenance', stage: 'REBUILDING', status: 'ACTIVE' });
    const svc = makeService();
    await svc.freezeForStage(mid);
    const run = await svc.run(mid, {
      // 生产 vacuum 委托档从不提供 expectedNodes——本档故意提供以锁死 `op.kind === 'restore'` 门
      buildRebuildPayload: async () => ({ ok: true as const, state: payloadState, updateRowCount: 0, expectedNodes: new Set(['n1']) }),
    });

    expect(run).toEqual({ result: 'completed', generation: GEN + 1 });
    expect(alignCtl.calls, "kind='maintenance' 对齐钩子零进入（payload 带 expectedNodes 也不跑）").toBe(0);
    expect(await lifecycleRows(), '维护换代零生命周期写（行集含 seq 不变）').toEqual(before.lifecycle);
    expect(await fenceRows(), '维护换代零 fence 写').toEqual(before.fences);
    expect((await currentOf('n1'))!.state, 'n1 仍 DELETED（未被对齐翻回）').toBe('DELETED');
  });

  // ═══ ⑦ 非帧脏行被收成 DELETED（§0.4-7）═══
  it('⑦ 非帧脏行被收成 DELETED（对齐不加类型过滤）；frameNodeIdsOf 不含该 id', async () => {
    const rev1 = stateOf((d) => { d.getMap('nodes').set('n1', nodeMap('textInput')); });
    await seedRestoreDoc(rev1);
    await seedLifecycle([
      { nodeId: 'n1', seq: 1n, state: 'ACTIVE' },
      { nodeId: 'dirty-node', seq: 2n, state: 'ACTIVE' },   // 非帧 nodeId 的当前 ACTIVE 脏行
    ]);
    await seedFence('n1', 1n, 'ACTIVE');
    await seedFence('dirty-node', 2n, 'ACTIVE');
    const mid = uid('dirty');

    const run = await runRestore(mid);

    expect(run).toEqual({ result: 'completed', generation: GEN + 1 });
    const dirty = await currentOf('dirty-node');
    expect(dirty!.state, '脏行收成 DELETED').toBe('DELETED');
    expect(dirty!.lifecycleSeq).toBe(3n);
    expect((await fenceOf('dirty-node'))!.state).toBe('DELETED');
    const snap = await snapOfNewGen();
    const ids = frameIdsOfState(snap!.state);
    expect(ids.has('dirty-node'), 'frameNodeIdsOf 不含脏 id').toBe(false);
    expect(ids.has('n1')).toBe(true);
    expect((await currentOf('n1'))!.state, 'n1 在期望集且 ACTIVE ⇒ 零写').toBe('ACTIVE');
  });

  // ═══ ⑧ 用例 42 第三腿：对齐抛错 → switch-tx-rolled-back ═══
  it("⑧ 对齐抛错（用例 42 第三腿）→ {result:'aborted', detail:'switch-tx-rolled-back'} 且 frozen 已清、零换代", async () => {
    const rev1 = stateOf((d) => { d.getMap('nodes').set('n1', nodeMap('textInput')); });
    await seedRestoreDoc(rev1);
    await seedLifecycle([{ nodeId: 'n1', seq: 1n, state: 'DELETED' }]);
    await seedFence('n1', 1n, 'DELETED');
    const mid = uid('align-fail');
    const before = { lifecycle: await lifecycleRows(), fences: await fenceRows() };
    alignCtl.mode = 'throw-before';

    await placeOp(mid, { ...restoreCoords, stage: 'REBUILDING', status: 'ACTIVE' });
    const svc = makeService();
    await svc.freezeForStage(mid);
    expect(svc.isFrozen(PID), '布景前提：frozen 在档').toBe(true);
    const run = await svc.run(mid);

    expect(run).toEqual({ result: 'aborted', stage: 'ABORTED', detail: 'switch-tx-rolled-back' });
    expect(alignCtl.calls, '布景自证：对齐桩确实进入（首步抛）').toBe(1);
    expect(svc.isFrozen(PID), 'ABORTED 解冻').toBe(false);
    expect((await headOf()).generation, '零换代').toBe(GEN);
    expect((await headOf()).maintenanceId, '闸已清').toBeNull();
    expect(await lifecycleRows(), 'NodeLifecycle 原样').toEqual(before.lifecycle);
    expect(await fenceRows(), 'DeliveryFence 原样').toEqual(before.fences);
    expect((await prisma.maintenanceOperation.findUniqueOrThrow({ where: { maintenanceId: mid } })).stage, '重新读库').toBe('ABORTED');
  });

  // ═══ ⑤（用例 35⑤——T13）恢复后清扫一轮 ═══
  // 用例 35⑤ 从 T10 移来——没有 PENDING 义务的清扫断言不算通过；本档依赖 §3.3.11 已落地。
  it('⑤ 恢复后清扫一轮：甲的三条 PENDING 义务全部 DONE 且零副作用（用例 35⑤——T13）', async () => {
    const rev1 = stateOf((d) => { d.getMap('nodes').set('n1', nodeMap('textInput')); });
    await seedRestoreDoc(rev1);
    // 快照后删甲：当前行 DELETED（seq1）+ fence DELETED
    await seedLifecycle([{ nodeId: 'n1', seq: 1n, state: 'DELETED' }]);
    await seedFence('n1', 1n, 'DELETED');
    // 重跑卫生：本档断言的 RuntimeEvent/投影为本文件清单外模型（fixture 不清理）——先清掉旧跑残留
    await prisma.runtimeEvent.deleteMany({ where: { projectId: PID } });
    await prisma.artifactProjection.deleteMany({ where: { projectId: PID, nodeId: 'n1' } });
    const artifactId = uid('art-35e');
    await prisma.artifactProjection.create({
      data: { artifactId, artifactRev: 1, projectId: PID, nodeId: 'n1', targetField: 'mediaId', targetItemId: '', mediaId: 'm-35e', state: 'pending' },
    });
    // 甲删除时留下的三条 PENDING 义务（walSeq=1n 与本行一致——清扫器按 claim 行值直用）
    await prisma.lifecycleObligation.createMany({ data: [
      { projectId: PID, nodeId: 'n1', kind: 'FEED_TOMBSTONE', walSeq: 1n, state: 'PENDING', attempts: 0 },
      { projectId: PID, nodeId: 'n1', kind: 'NODE_DELETED', walSeq: 1n, state: 'PENDING', attempts: 0 },
      { projectId: PID, nodeId: 'n1', kind: 'EXEC_FINALIZE', walSeq: 1n, state: 'PENDING', attempts: 0 },
    ] });
    const obligationsBefore = await prisma.lifecycleObligation.findMany({ where: { projectId: PID }, orderBy: { id: 'asc' } });
    const refundBefore = await prisma.refundObligation.count();
    const mid = uid('cleanup-35e');

    // 先证恢复成功（否则后面是假绿）
    const run = await runRestore(mid);
    expect(run).toEqual({ result: 'completed', generation: GEN + 1 });

    // 清扫一轮：第三参 reconciler=null（不关心 MediaBinding 入队）；第四参真资金面（EXEC_FINALIZE 路径）
    const feed = new RuntimeFeedService(prismaService as never);
    const teamCredit = new TeamCreditService(prismaService as never, new CreditLedgerService(prismaService as never));
    const sweeper = new LifecycleObligationSweeper(prismaService as never, feed, null, teamCredit);
    const summary = await sweeper.tick();
    expect(summary.done, '一轮清扫至少收口本档三条').toBeGreaterThanOrEqual(3);

    // ① 三条义务全 DONE（按执行前 id 逐条查）
    for (const ob of obligationsBefore) {
      const after = await prisma.lifecycleObligation.findUnique({ where: { id: ob.id } });
      expect(after!.state, `义务 ${ob.kind} 收口`).toBe('DONE');
    }
    // ② 新代无甲的墓碑（pre-fix 会写 1 条 ⇒ 红锚）
    const tombstones = await prisma.runtimeEvent.findMany({ where: { projectId: PID, kind: 'node.deleted' } });
    expect(tombstones.filter((e) => (e.payload as { nodeId?: string }).nodeId === 'n1'), '甲零 node.deleted 事件').toHaveLength(0);
    // ③ 甲的在飞投影仍 pending、lastError 为 null（pre-fix 会变 orphaned ⇒ 红锚）
    const proj = await prisma.artifactProjection.findUnique({ where: { artifactId_artifactRev: { artifactId, artifactRev: 1 } } });
    expect(proj!.state, '在飞投影不被打成 orphaned').toBe('pending');
    expect(proj!.lastError, '无 orphaned 错误标记').toBeNull();
    // ④ EXEC_FINALIZE 在 ACTIVE 档不 collect：退款义务零新增
    expect(await prisma.refundObligation.count(), '零退款新增').toBe(refundBefore);
    // ⑤ 布景自证：对齐确实把甲翻回 ACTIVE（否则本用例无意义）
    expect((await currentOf('n1'))!.state, '布景自证：甲当前行 ACTIVE').toBe('ACTIVE');

    await prisma.artifactProjection.deleteMany({ where: { artifactId } });
  }, 30_000);
});
