// apps/api/src/modules/collab/collab-maintenance-restore-forshare.int.spec.ts
// Y6 T7（spec §3.3.1 A5 / §0.4-3 / 用例 45）：关闸事务的 FOR SHARE 锁面 + 幂等三路的唯一约束兜底。
// 七档（用例 45 五档 + A5 服务面锁面一档 + 跨项目 fast-path/P2002 各自单档）：
//  ①A A5 服务面：旁路持目标快照行 FOR UPDATE ⇒ service.request() 在**校验 #3 的 FOR SHARE 点读**处
//      阻塞（plain 读不等待——即本档 RED 的形态）；放锁后请求成功。
//  ①  请求先提交：请求事务（闸已写+快照行 FOR SHARE 已读+op 行已建，未提交）⇒ 另一连接
//      repo.pruneSnapshots 阻塞；提交后剪枝继续、**目标行仍在**、非目标候选行照常收敛。
//  ②  剪枝先提交：剪枝先删目标行并提交 ⇒ 请求读缺行 → RESTORE_POINT_UNAVAILABLE + 闸回 NULL + 零新行。
//  ③  并发同键同四项：旁路持 lockProject ⇒ 两请求都过事务外 findUnique 后阻塞（pg_locks 双 waiter）⇒
//      放锁后先到者落闸建行、后到者走 **UPDATE 0 行分支** → 同一 maintenanceId、不换代。
//  ④  并发同键载荷不同（同编舞）→ 一方成功、另一方 IDEMPOTENCY_PAYLOAD_MISMATCH（响应不含 maintenanceId）。
//  ⑤a 跨项目同键（事务外 findUnique 快路径）→ IDEMPOTENCY_KEY_MISMATCH、响应不含对方 maintenanceId。
//  ⑤b 跨项目同键（**真并发 P2002 兜底**）：两项目旁路锁同时放行 ⇒ 一条 create 撞 idempotencyKey 唯一
//      约束 ⇒ 重读 → 异项目 → IDEMPOTENCY_KEY_MISMATCH；败方整笔事务回滚（闸 NULL、零新行）。
//
// 【PG16 实测裁定（本文件的核心证据，详见 task-7-report.md）】
//   单语句 `DELETE … WHERE <目标行谓词> AND NOT EXISTS(<op 子查询>)` 在行锁等待后只对**目标行**谓词做
//   EvalPlanQual 重判；`NOT EXISTS` 子查询仍用语句起始快照 ⇒ 被阻塞的 DELETE 在阻塞者提交后看不见新
//   插入的 op 行，照删目标行（真库实测：4 变体中唯「两段式」保得住目标行）。故 repository 侧的正确形态
//   是**两段式**：先对候选行取行锁（等 FOR SHARE 持有者提交），再单独发 DELETE（新语句=新快照 ⇒
//   NOT EXISTS 看得见已提交的 op）。① 的「目标行仍在」就是这条两段式的活证。
//
// 连接面：service 注入真 PrismaService（测试态写门生效）；夹具/旁路锁/旁路事务走独立裸 PrismaClient
// （跨连接并发必须**不同实例**：同一实例的池只是逻辑并发，且旁路事务要能独立持锁）。
// 阻塞断言一律「轮询 pg_locks 带上限」，禁固定长 sleep。
// 运行：DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" pnpm exec vitest run -c vitest.int.config.ts src/modules/collab/collab-maintenance-restore-forshare.int.spec.ts
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { PrismaClient, type Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import { CANVAS_DOC_SCHEMA_VERSION } from '@flowweb/shared';
import { CollabMaintenanceService } from './collab-maintenance.service';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { PrismaService } from '../../prisma/prisma.service';
import { ensureProjectFixture, cleanupProjectFixture } from '../../test-utils/db-fixtures';
import { createCanvasDoc } from './canvas-doc.factory';
import { lockProject } from './project-lock';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;

const PID = 'y6-t7-forshare-int';
const PID_X = 'y6-t7-forshare-x';
const PID_Y = 'y6-t7-forshare-y';
const GEN = 1;
/** 快照行集合：K=2 保留 top-2（rev2/rev3）⇒ rev0/rev1 是候选删除行；目标=rev0。 */
const REVS = [0n, 1n, 2n, 3n] as const;
const TARGET_REV = 0n;

const sha256hex = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function snapshotState(): Buffer {
  const doc = createCanvasDoc();
  try {
    const node = new Y.Map(); const data = new Y.Map();
    data.set('model', 'y6-t7-forshare');
    node.set('type', 'textInput'); node.set('data', data);
    doc.getMap('nodes').set('n1', node);
    return Buffer.from(Y.encodeStateAsUpdate(doc));
  } finally { doc.destroy(); }
}
const SNAP_STATE = snapshotState();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 轮询谓词（结构性等待；上限内未达成即断言失败——禁固定长 sleep 蒙时序）。 */
async function until(fn: () => Promise<boolean>, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(25);
  }
  return false;
}

/**
 * 持锁事务外壳：body 跑完（其内部语句全部完成=锁已取）后在 gate 上挂起，事务保持打开；
 * release() 放行并等待提交。body 内错误不变成 unhandled rejection：由 release() 重抛。
 * 「锁真已取」的就绪判定由调用方用**功能性探测**（NOWAIT / try-lock）轮询——见 hold* 辅助。
 */
function startHeldTx(prisma: PrismaClient, body: (tx: Prisma.TransactionClient) => Promise<void>): { release: () => Promise<void>; bodyDone: Promise<void> } {
  let release!: () => void;
  let err: unknown;
  let markDone!: () => void;
  const bodyDone = new Promise<void>((r) => { markDone = r; });
  const gate = new Promise<void>((res) => { release = res; });
  let released = false;
  const held = prisma.$transaction(async (tx) => {
    await body(tx);
    markDone();
    await gate;
  }, { timeout: 30_000, maxWait: 5_000 }).then(() => undefined, (e) => { err = e; markDone(); });
  return {
    bodyDone,
    release: async () => { if (!released) { released = true; release(); } await held; if (err !== undefined) throw err; },
  };
}

maybe('Y6 T7 A5 FOR SHARE + A6 P2002 兜底（用例 45，真 PG 跨连接）', () => {
  const prisma = new PrismaClient();          // 夹具面（绕写门）
  const bypass = new PrismaClient();          // 旁路事务/旁路锁（独立实例=真跨连接）
  const probe = new PrismaClient();           // pg_locks 轮询面（不被在途事务占住）
  const prismaService = new PrismaService();  // service 面（测试态写门生效）
  const repo = new CanvasDocUpdateRepository(prismaService as never);
  const service = new CollabMaintenanceService(prismaService as never, repo);

  const key = () => `k-${randomUUID()}`;
  const coords = (snapshotRev: bigint) => ({ generation: GEN, snapshotRev, confirmGeneration: GEN });
  const gateOf = (pid: string) => prisma.canvasDoc.findUnique({ where: { projectId: pid }, select: { maintenanceId: true, generation: true } });
  const opCountOf = (pid: string) => prisma.maintenanceOperation.count({ where: { projectId: pid } });
  const revsOf = async (pid: string) => (await prisma.canvasDocSnapshot.findMany({ where: { projectId: pid }, select: { snapshotRev: true } }))
    .map((r) => r.snapshotRev.toString()).sort((a, b) => Number(a) - Number(b));

  /** 当前库上正等锁的后端数（排除轮询自身）——「对端真在等锁」的结构证据。 */
  /** 本文件关心的「快照行锁等待者」数：只数当前语句触碰 CanvasDocSnapshot 的后端
   *  （排除库内任何无关活动把『有等待』断言喂成真）。 */
  const lockWaiters = async () =>
    (await probe.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()
        AND query LIKE '%CanvasDocSnapshot%'`)[0]!.n;

  /** 指定项目 lockProject 键上的 advisory 等待者数（键=hashtext 高低 32 位，与 project-lock.ts 同源）。 */
  const advisoryWaiters = async (pid: string) =>
    (await probe.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_locks
      WHERE locktype = 'advisory' AND NOT granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND classid::bigint = ((hashtext(${pid})::bigint >> 32) & 4294967295)
        AND objid::bigint = (hashtext(${pid})::bigint & 4294967295)`)[0]!.n;

  /** 旁路持项目锁（lockProject advisory xact lock 挂起至 release；30s 上界=夹具事务自身上限）。
   *  就绪判定=probe 侧对同一键**try-lock 失败**（证旁路真持该 advisory 锁），再立即解锁。 */
  async function holdProjectLocks(pids: string[]): Promise<() => Promise<void>> {
    const h = startHeldTx(bypass, async (tx) => { for (const pid of pids) await lockProject(tx, pid); });
    await h.bodyDone;
    const ready = await until(async () => {
      for (const pid of pids) {
        const got = await probe.$queryRaw<{ ok: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(hashtext(${pid})::bigint) AS ok`;
        // try-lock 成功=旁路尚未持锁；探针事务随语句结束即释放（xact 域）
        if (got[0]!.ok) return false;
      }
      return true;
    });
    expect(ready, '旁路项目锁必须已授予（probe try-lock 全失败）').toBe(true);
    return h.release;
  }

  /** 旁路持目标快照行 FOR UPDATE（=A5 的对抗面：请求的 FOR SHARE 点读必须在此等锁）。 */
  async function holdSnapshotRowLock(pid: string, generation: number, rev: bigint): Promise<() => Promise<void>> {
    const h = startHeldTx(bypass, async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "CanvasDocSnapshot"
        WHERE "projectId" = ${pid}::text AND generation = ${generation}::int AND "snapshotRev" = ${rev}::bigint
        FOR UPDATE`;
    });
    await h.bodyDone;
    // 就绪判定=probe 侧对同一行 FOR UPDATE NOWAIT 失败（证旁路真持行锁）
    const ready = await until(async () => {
      try {
        await probe.$queryRaw`SELECT 1 FROM "CanvasDocSnapshot"
          WHERE "projectId" = ${pid}::text AND generation = ${generation}::int AND "snapshotRev" = ${rev}::bigint
          FOR UPDATE NOWAIT`;
        return false;   // 拿到了=旁路还没锁上
      } catch { return true; }
    });
    expect(ready, '旁路必须已持目标快照行的 FOR UPDATE（probe NOWAIT 失败）').toBe(true);
    return h.release;
  }

  /**
   * 请求事务的最小复制体（brief ① 原文：闸已写 + FOR SHARE 已读 + op 已建，未提交）。
   * 闸 UPDATE 与 op 行形状跟 service.request 的闸事务一致（kind='restore' 四坐标同现——T2 CHECK）。
   * 就绪判定=从 probe 视角**可见 uncommitted 闸**做不到（未提交不可见），故用行锁探测：
   * probe 对该快照行 FOR UPDATE NOWAIT 必须失败（请求已 FOR SHARE 持有）。release() 提交。
   */
  async function beginRequestTx(pid: string, rev: bigint, idempotencyKey: string): Promise<() => Promise<void>> {
    const maintenanceId = `mt-${randomUUID()}`;
    const h = startHeldTx(bypass, async (tx) => {
      await tx.$queryRaw<{ generation: number }[]>`
        UPDATE "CanvasDoc" SET "maintenanceId" = ${maintenanceId}::text, "updatedAt" = now()
        WHERE "projectId" = ${pid}::text AND "maintenanceId" IS NULL
        RETURNING generation`;
      const snap = await repo.readSnapshotRowForShare(tx, pid, GEN, rev);
      if (snap == null) throw new Error(`fixture: 目标快照行缺失（${pid} g=${GEN} rev=${rev}）`);
      await tx.maintenanceOperation.create({ data: {
        maintenanceId, projectId: pid, stage: 'REQUESTED', status: 'ACTIVE', attempt: 0,
        sourceGeneration: GEN, targetGeneration: GEN + 1, schemaVersion: CANVAS_DOC_SCHEMA_VERSION, cutoffPgSeq: 0n,
        idempotencyKey, kind: 'restore',
        restoreGeneration: GEN, restoreSnapshotRev: rev, restoreStateSeq: snap.stateSeq, restoreConfirmGeneration: GEN,
      } });
    });
    await h.bodyDone;
    const ready = await until(async () => {
      try {
        await probe.$queryRaw`SELECT 1 FROM "CanvasDocSnapshot"
          WHERE "projectId" = ${pid}::text AND generation = ${GEN}::int AND "snapshotRev" = ${rev}::bigint
          FOR UPDATE NOWAIT`;
        return false;   // 拿到了=请求还没 FOR SHARE（RED 形态）
      } catch { return true; }
    });
    expect(ready, '请求事务必须已 FOR SHARE 持锁（probe NOWAIT 失败）').toBe(true);
    return h.release;
  }

  async function seedProject(pid: string): Promise<void> {
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: pid } });
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: pid } });
    await prisma.canvasDoc.deleteMany({ where: { projectId: pid } });
    await prisma.canvasDoc.create({ data: {
      projectId: pid, generation: GEN, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
      pgSeq: 0n, walCheckpointSeq: 0n, currentSnapshotRev: REVS[REVS.length - 1]!,
    } });
    for (const rev of REVS) {
      await prisma.canvasDocSnapshot.create({ data: {
        projectId: pid, generation: GEN, snapshotRev: rev, stateSeq: rev,
        state: SNAP_STATE, stateHash: sha256hex(SNAP_STATE), vacuumEpoch: 0,
        schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
      } });
    }
  }

  beforeAll(async () => {
    for (const pid of [PID, PID_X, PID_Y]) await ensureProjectFixture(prisma, pid);
  });

  beforeEach(async () => {
    for (const pid of [PID, PID_X, PID_Y]) await seedProject(pid);
  });

  afterAll(async () => {
    for (const pid of [PID, PID_X, PID_Y]) {
      await prisma.maintenanceOperation.deleteMany({ where: { projectId: pid } });
      await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: pid } });
      await cleanupProjectFixture(prisma, pid);
    }
    await prisma.$disconnect();
    await bypass.$disconnect();
    await probe.$disconnect();
    await prismaService.$disconnect();
  });

  // ═══ ①A A5 服务面锁面：校验 #3 必须 FOR SHARE（plain 读不等待 ⇒ RED）═══
  it('①A A5 服务面：旁路持目标快照行 FOR UPDATE ⇒ service.request() 在校验 #3 点读处阻塞，放锁后成功', async () => {
    const release = await holdSnapshotRowLock(PID, GEN, TARGET_REV);
    let settled = false;
    try {
      const pending = service.request({
        projectId: PID, idempotencyKey: key(), requestedBy: 'int', source: 'rest', restore: coords(TARGET_REV),
      }).finally(() => { settled = true; });
      const blocked = await until(async () => (await lockWaiters()) >= 1);
      expect(blocked, '请求事务应在目标快照行的 FOR SHARE 上等旁路的 FOR UPDATE（plain 读不等待=本档 RED）').toBe(true);
      expect(settled, '旁路锁未放行前请求不得完成').toBe(false);
      await release();
      const res = await pending;
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect((await gateOf(PID))?.maintenanceId).toBe(res.maintenanceId);
    } finally {
      await release().catch(() => undefined);
    }
  }, 20_000);

  // ═══ ① 请求先提交：剪枝阻塞后继续，目标行仍在 ═══
  it('① 请求先提交：pruneSnapshots 在目标行 FOR SHARE 上阻塞；请求提交后目标行仍在、非目标候选行照常收敛', async () => {
    const releaseRequest = await beginRequestTx(PID, TARGET_REV, key());
    try {
      const pruneP = repo.pruneSnapshots(PID, GEN, REVS[REVS.length - 1]!);
      const blocked = await until(async () => (await lockWaiters()) >= 1);
      expect(blocked, '请求事务持快照行 FOR SHARE 未提交时剪枝必须阻塞').toBe(true);
      await releaseRequest();
      await pruneP;
      const left = await revsOf(PID);
      expect(left, '恢复目标行（rev0）必须幸存——FOR SHARE 等锁 + 新语句快照可见已提交 op').toContain(String(TARGET_REV));
      expect(left, '非目标候选行（rev1）照常收敛=不是整段跳过剪枝').not.toContain('1');
      expect(left).toEqual(['0', '2', '3']);
    } finally {
      await releaseRequest().catch(() => undefined);
    }
  }, 20_000);

  // ═══ ② 剪枝先提交：请求见缺行 ═══
  it('② 剪枝先提交：目标行已剪 → RESTORE_POINT_UNAVAILABLE、闸回 NULL、零新行', async () => {
    await repo.pruneSnapshots(PID, GEN, REVS[REVS.length - 1]!);
    expect(await revsOf(PID), '前置：剪枝已删 rev0/rev1').toEqual(['2', '3']);
    const res = await service.request({
      projectId: PID, idempotencyKey: key(), requestedBy: 'int', source: 'rest', restore: coords(TARGET_REV),
    });
    expect(res).toEqual({ ok: false, code: 'RESTORE_POINT_UNAVAILABLE' });
    const head = await gateOf(PID);
    expect(head?.maintenanceId, '校验失败=闸随事务回滚（禁孤儿闸）').toBeNull();
    expect(head?.generation, '代数不变（用例 16）').toBe(GEN);
    expect(await opCountOf(PID)).toBe(0);
  }, 20_000);

  // ═══ ③ 并发同键同四项 → 0 行分支（同项目主路径）═══
  it('③ 并发同键同四项：两请求都过 findUnique 后阻塞在 lockProject → 后到者走 UPDATE 0 行分支，返回同一 maintenanceId、不换代', async () => {
    const sharedKey = key();
    const release = await holdProjectLocks([PID]);
    try {
      const p1 = service.request({ projectId: PID, idempotencyKey: sharedKey, requestedBy: 'int', source: 'rest', restore: coords(TARGET_REV) });
      const p2 = service.request({ projectId: PID, idempotencyKey: sharedKey, requestedBy: 'int', source: 'rest', restore: coords(TARGET_REV) });
      const bothQueued = await until(async () => (await advisoryWaiters(PID)) >= 2);
      expect(bothQueued, '两个请求都必须在 lockProject 的 advisory 等待队列里（证明都已过事务外 findUnique）').toBe(true);
      await release();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.ok && r2.ok).toBe(true);
      if (!r1.ok || !r2.ok) return;
      expect(r2.maintenanceId, '后到者 0 行分支对账：同一在档 op').toBe(r1.maintenanceId);
      expect(r1.stage).toBe('REQUESTED');
      expect(r2.stage).toBe('REQUESTED');
      expect(await opCountOf(PID), '同键并发只建一行').toBe(1);
      const head = await gateOf(PID);
      expect(head?.maintenanceId).toBe(r1.maintenanceId);
      expect(head?.generation, '不第二次换代').toBe(GEN);
    } finally {
      await release().catch(() => undefined);
    }
  }, 20_000);

  // ═══ ④ 并发同键载荷不同（同编舞）═══
  it('④ 并发同键载荷不同：一方成功、另一方 IDEMPOTENCY_PAYLOAD_MISMATCH（响应不含 maintenanceId）', async () => {
    const sharedKey = key();
    const release = await holdProjectLocks([PID]);
    try {
      // 两载荷都合法（rev0/rev1 都在档）——差异只在 restoreSnapshotRev，胜负与校验顺序无关
      const p1 = service.request({ projectId: PID, idempotencyKey: sharedKey, requestedBy: 'int', source: 'rest', restore: coords(0n) });
      const p2 = service.request({ projectId: PID, idempotencyKey: sharedKey, requestedBy: 'int', source: 'rest', restore: coords(1n) });
      const bothQueued = await until(async () => (await advisoryWaiters(PID)) >= 2);
      expect(bothQueued).toBe(true);
      await release();
      const results = await Promise.all([p1, p2]);
      const ok = results.filter((r) => r.ok);
      const fail = results.filter((r) => !r.ok);
      expect(ok).toHaveLength(1);
      expect(fail).toHaveLength(1);
      expect(fail[0]).toEqual({ ok: false, code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' });
      expect('maintenanceId' in fail[0]!, '载荷不符响应不得携带在档 maintenanceId').toBe(false);
      expect(await opCountOf(PID), '载荷不符=不新建 op 行').toBe(1);
    } finally {
      await release().catch(() => undefined);
    }
  }, 20_000);

  // ═══ ⑤a 跨项目同键：事务外 findUnique 快路径 ═══
  it('⑤a 跨项目同键（已提交重放）：IDEMPOTENCY_KEY_MISMATCH，响应不含 X 的 maintenanceId，Y 零副作用', async () => {
    const sharedKey = key();
    const first = await service.request({ projectId: PID_X, idempotencyKey: sharedKey, requestedBy: 'int', source: 'rest', restore: coords(TARGET_REV) });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = await service.request({ projectId: PID_Y, idempotencyKey: sharedKey, requestedBy: 'int', source: 'rest', restore: coords(TARGET_REV) });
    expect(second).toEqual({ ok: false, code: 'IDEMPOTENCY_KEY_MISMATCH' });
    expect('maintenanceId' in second, '异项目响应绝不返回对方 maintenanceId').toBe(false);
    // X 的在档 op 不受影响；Y 的闸/行零副作用
    expect((await gateOf(PID_X))?.maintenanceId).toBe(first.maintenanceId);
    expect(await opCountOf(PID_X)).toBe(1);
    expect((await gateOf(PID_Y))?.maintenanceId).toBeNull();
    expect(await opCountOf(PID_Y)).toBe(0);
  }, 20_000);

  // ═══ ⑤b 跨项目同键：真并发 P2002 兜底 ═══
  it('⑤b 跨项目同键（真并发 P2002 兜底）：一条 create 撞唯一约束 → 重读 → 异项目拒；败方闸回滚为 NULL', async () => {
    const sharedKey = key();
    // 两项目锁同时持有：两请求都过 findUnique 后分别阻塞在**各自**项目的 lockProject（不同键 ⇒ 真并发）
    const release = await holdProjectLocks([PID_X, PID_Y]);
    try {
      const pX = service.request({ projectId: PID_X, idempotencyKey: sharedKey, requestedBy: 'int', source: 'rest', restore: coords(TARGET_REV) });
      const pY = service.request({ projectId: PID_Y, idempotencyKey: sharedKey, requestedBy: 'int', source: 'rest', restore: coords(TARGET_REV) });
      const bothQueued = await until(async () => (await advisoryWaiters(PID_X)) >= 1 && (await advisoryWaiters(PID_Y)) >= 1);
      expect(bothQueued, '两请求分别阻塞在各自项目锁上（都已过 findUnique——P2002 的前提）').toBe(true);
      await release();
      // 无 P2002 兜底时败方以 Prisma P2002 抛出（本档 RED 形态）
      const [rX, rY] = await Promise.all([pX, pY]);
      const rows = [{ pid: PID_X, r: rX }, { pid: PID_Y, r: rY }];
      const ok = rows.filter((x) => x.r.ok);
      const fail = rows.filter((x) => !x.r.ok);
      expect(ok, '恰一方成功').toHaveLength(1);
      expect(fail, '恰一方撞唯一约束被兜底拒绝').toHaveLength(1);
      expect(fail[0]!.r, 'P2002 重读后异项目 ⇒ IDEMPOTENCY_KEY_MISMATCH').toEqual({ ok: false, code: 'IDEMPOTENCY_KEY_MISMATCH' });
      expect('maintenanceId' in fail[0]!.r, '异项目响应绝不返回对方 maintenanceId').toBe(false);
      // 败方整笔事务回滚：闸 NULL、零 op 行；胜方在档
      const winner = ok[0]!;
      const loserPid = fail[0]!.pid;
      expect((await gateOf(loserPid))?.maintenanceId, 'P2002 后整笔事务回滚（闸不得残留）').toBeNull();
      expect(await opCountOf(loserPid), 'P2002 后整笔事务回滚（零新行）').toBe(0);
      expect(await opCountOf(winner.pid)).toBe(1);
      if (!winner.r.ok) return;
      expect((await gateOf(winner.pid))?.maintenanceId).toBe(winner.r.maintenanceId);
      const op = await prisma.maintenanceOperation.findUniqueOrThrow({ where: { idempotencyKey: sharedKey } });
      expect(op.projectId, '在档行属于胜方项目').toBe(winner.pid);
    } finally {
      await release().catch(() => undefined);
    }
  }, 30_000);
});
