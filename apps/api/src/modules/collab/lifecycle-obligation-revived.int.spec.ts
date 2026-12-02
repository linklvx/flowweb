// apps/api/src/modules/collab/lifecycle-obligation-revived.int.spec.ts
// Y6 T13-A（spec §3.3.11 / §0.4-8、§0.4-16；plan Task 13）：删除义务消费前认当前行 + A4 代际墓碑。
// 用例 43 三档（同一项目 PID43，CanvasDoc.generation=2）：
//  ① 旧代（generation=1）已有甲 node.deleted → 新代再删甲 → 新代墓碑落库（共 2 条，新条 generation=2）；
//     RED 锚：修前去重不看代（pre-fix 命中旧代=1 条）。
//  ② 同代重复删除（甲再插一条 FEED_TOMBSTONE）→ 去重命中，事件仍 2 条，新义务 DONE。
//  ③ 换节点丙（去重键含 nodeId——用甲会被 ② 先命中而绕过 append）→ `appendEventInTx` 注入抛错 →
//     义务不记 DONE（PENDING attempts+1）、丙零事件（判定与事件同事务回滚）。
// 用例 39（PID_A 甲当前行 ACTIVE + 三条义务；同 team 的 PID_B 乙当前行 DELETED + 一条 PENDING 退款义务）：
//  ① 三条义务 DONE；② 甲零 node.deleted 事件（RED 锚——pre-fix=1 条）；③ 甲 ArtifactProjection 仍
//  pending（非 orphaned）；④ 甲零退款新增（collect 被跳）；⑤ drainRefundObligations 仍被调用；
//  ⑥ 同一 tick 的 drain 收口 PID_B（A3 不饿死：义务 SETTLED+intent FAILED+release 台账行）。
//  反档 it：甲当前行改 DELETED（翻旧行 isCurrent=false 再插 DELETED 当前行）→ 原逻辑三副作用照常
//  （墓碑落库/投影 orphaned/退款新增）。
//  Ruling 9 锁序锚 it：drain 被调时清扫器短事务已提交——探针连接 `pg_try_advisory_xact_lock(hashtext(pid))`
//  得 true（若在持有项目 advisory 锁的事务内调 drain，探针必 false）。
// 前提：真 PG（DATABASE_URL）；资金夹具=user/team/teamMember/ledger.ensureBalance/register_grant/
// createIntentFixture+teamCredit.reserve（t23-resource-recovery.int.spec 形态）；真 TeamCreditService。
// 运行：DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" pnpm exec vitest run -c vitest.int.config.ts src/modules/collab/lifecycle-obligation-revived.int.spec.ts
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { RuntimeFeedService } from './runtime-feed.service';
import { LifecycleObligationSweeper } from './lifecycle-obligation.sweeper';
import { TeamCreditService } from '../team/team-credit.service';
import { CreditLedgerService } from '../team/credit-ledger.service';
import { createIntentFixture, ledgerWipe, deleteTeamsWithPass } from '../../test-utils/intent-fixture';

const hasDb = !!process.env.DATABASE_URL;
const prisma = new PrismaClient();
const ledger = new CreditLedgerService(prisma as unknown as PrismaService);
const teamCredit = new TeamCreditService(prisma as unknown as PrismaService, ledger);
const feed = new RuntimeFeedService(prisma as unknown as PrismaService);
// 第四参注入资金主体；③清扫面 reconciler 不注入（@Optional null——NODE_DELETED 的 reconcile 腿非本卡断言面）
const sweeper = new LifecycleObligationSweeper(prisma as unknown as PrismaService, feed, null, teamCredit);

const stamp = Date.now();
const UID = `int-t13a-owner-${stamp}`;
const PID_A = `int-t13a-a-${stamp}`;
const PID_B = `int-t13a-b-${stamp}`;
const PID43 = `int-t13a-c-${stamp}`;
const NODE_A = '甲';
const NODE_B = '乙';
const NODE_C = '丙';
let TID = '';
/** 本套件铸造的 intent 行 id（退款义务清理键——intentRowId=行 cuid 无前缀，按 in 列表精确清）。 */
const intentIds: string[] = [];
/** 用例 39 主档的甲意图（反档 it 复用于退款计数断言）。 */
let intentAId = '';
let intentAExecSeq = 0n;

/** 铸造 RUNNING 意图并 reserve（冻结在案——退款断言以台账 release 行为准）。 */
async function makeReservedIntent(projectId: string, nodeId: string, creditCost = 5) {
  const row = await createIntentFixture(prisma as unknown as PrismaService, {
    projectId, nodeId, userId: UID, teamId: TID, intentId: `i-${randomUUID()}`, kind: 'text',
    paramsHash: `h-${randomUUID()}`, creditCost,
  });
  intentIds.push(row.id);
  const r = await teamCredit.reserve(UID, { intentRowId: row.id, execSeq: row.execSeq });
  if (!r.success) throw new Error(`reserve 失败：${r.reason}`);
  return row;
}

/** 某项目某节点的 node.deleted 事件（payload.nodeId 谓词——事件表按项目存多节点）。 */
async function tombstonesOf(projectId: string, nodeId: string) {
  const events = await prisma.runtimeEvent.findMany({
    where: { projectId, kind: 'node.deleted' }, orderBy: { feedSeq: 'asc' },
  });
  return events.filter((e) => (e.payload as { nodeId?: string }).nodeId === nodeId);
}

(hasDb ? describe : describe.skip)('Y6 T13-A：删除义务认当前行 + A4 代际墓碑（真 PG——用例 39/43）', () => {
  beforeAll(async () => {
    await prisma.user.upsert({
      where: { id: UID },
      create: { id: UID, name: 'int-t13a-owner', email: `${UID}@test.local`, emailVerified: false },
      update: {},
    });
    const team = await prisma.team.create({ data: { name: `int-t13a-team-${stamp}`, ownerId: UID } });
    TID = team.id;
    await prisma.teamMember.create({ data: { teamId: TID, userId: UID, role: 'OWNER' } });
    await ledger.runInTx((tx) => ledger.ensureBalance(tx, TID));
    await ledger.runInTx((tx) => ledger.mutate(tx, {
      teamId: TID, operatorUserId: UID, type: 'register_grant', creditType: 'regular',
      balanceDelta: 100, frozenDelta: 0, referenceId: `it-t13a-fund-${stamp}`,
    }));
    for (const pid of [PID_A, PID_B, PID43]) {
      await prisma.canvasProject.create({ data: { id: pid, name: pid, teamId: TID, userId: UID } });
      // 当代=2（A4 代际谓词的真值源）；PID43 布景旧代墓碑在 generation=1
      await prisma.canvasDoc.create({ data: { projectId: pid, generation: 2, pgSeq: 0n, walCheckpointSeq: 0n } });
    }
  }, 20_000);

  afterAll(async () => {
    const pids = [PID_A, PID_B, PID43];
    await prisma.runtimeEvent.deleteMany({ where: { projectId: { in: pids } } });
    await prisma.runtimeFeedCursor.deleteMany({ where: { projectId: { in: pids } } });
    await prisma.nodeLifecycle.deleteMany({ where: { projectId: { in: pids } } });
    await prisma.deliveryFence.deleteMany({ where: { projectId: { in: pids } } });
    await prisma.lifecycleObligation.deleteMany({ where: { projectId: { in: pids } } });
    await prisma.artifactProjection.deleteMany({ where: { projectId: { in: pids } } });
    await prisma.refundObligation.deleteMany({ where: { intentRowId: { in: intentIds } } });
    await prisma.generationIntent.deleteMany({ where: { id: { in: intentIds } } });
    await prisma.canvasDoc.deleteMany({ where: { projectId: { in: pids } } });
    await prisma.canvasProject.deleteMany({ where: { id: { in: pids } } });
    await ledgerWipe(ledger, { teamId: TID });
    await deleteTeamsWithPass(prisma as unknown as PrismaService, [TID]);
    await prisma.user.deleteMany({ where: { id: UID } });
    await prisma.$disconnect();
  }, 20_000);

  // ── 用例 39：当前行 ACTIVE → 三条义务零副作用（A3 同 tick 不饿死另一项目）──
  it('用例 39：ACTIVE 三义务 DONE 零副作用；同 tick drain 收口 PID_B（A3 不饿死）', async () => {
    const intentA = await makeReservedIntent(PID_A, NODE_A);
    intentAId = intentA.id;
    intentAExecSeq = intentA.execSeq;
    await prisma.nodeLifecycle.create({ data: {
      projectId: PID_A, nodeId: NODE_A, lifecycleSeq: 7n, isCurrent: true, state: 'ACTIVE', walSeq: 41n,
    } });
    await prisma.lifecycleObligation.createMany({ data: [
      { projectId: PID_A, nodeId: NODE_A, kind: 'FEED_TOMBSTONE', walSeq: 42n },
      { projectId: PID_A, nodeId: NODE_A, kind: 'NODE_DELETED', walSeq: 42n },
      { projectId: PID_A, nodeId: NODE_A, kind: 'EXEC_FINALIZE', walSeq: 42n },
    ] });
    await prisma.artifactProjection.create({ data: {
      artifactId: `art-t13a-a-${stamp}`, artifactRev: 1, projectId: PID_A, nodeId: NODE_A,
      targetField: 'mediaId', targetItemId: '', mediaId: `m-t13a-a-${stamp}`, state: 'pending',
    } });
    // PID_B：乙已删除 + 在飞意图 + PENDING 退款义务（A3 不饿死锚——同 tick drain 必须收口它）
    const intentB = await makeReservedIntent(PID_B, NODE_B);
    await prisma.nodeLifecycle.create({ data: {
      projectId: PID_B, nodeId: NODE_B, lifecycleSeq: 3n, isCurrent: true, state: 'DELETED', walSeq: 60n,
    } });
    await prisma.refundObligation.create({ data: {
      intentRowId: intentB.id, execSeq: intentB.execSeq, deleteWalSeq: 60n, reversesId: `intent:${intentB.id}`,
      creditAmount: intentB.creditCost, state: 'PENDING',
    } });

    const refundsBefore = await prisma.refundObligation.count({ where: { intentRowId: intentA.id } });
    const drainSpy = vi.spyOn(teamCredit, 'drainRefundObligations');
    try {
      const summary = await sweeper.tick();
      expect(summary.claimed).toBeGreaterThanOrEqual(3);

      // ① 三条义务 DONE
      const obligations = await prisma.lifecycleObligation.findMany({ where: { projectId: PID_A, nodeId: NODE_A } });
      expect(obligations.map((o) => o.kind).sort()).toEqual(['EXEC_FINALIZE', 'FEED_TOMBSTONE', 'NODE_DELETED']);
      expect(obligations.every((o) => o.state === 'DONE')).toBe(true);
      // ② RED 锚：甲的墓碑零条（pre-fix=1——不认当前行照写）
      expect(await tombstonesOf(PID_A, NODE_A)).toHaveLength(0);
      // ③ 在飞投影不被打成 orphaned
      expect((await prisma.artifactProjection.findFirst({ where: { projectId: PID_A, nodeId: NODE_A } }))?.state).toBe('pending');
      // ④ collect 被跳：甲的退款义务零新增
      expect(await prisma.refundObligation.count({ where: { intentRowId: intentA.id } })).toBe(refundsBefore);
      // ⑤ ACTIVE 档只跳 collect 不跳 drain
      expect(drainSpy).toHaveBeenCalled();
      // ⑤′ 指标锚（spec §7 / §3.3.11 观测）：三执行器 kind 各记一次 reason=node-revived
      const { lifecycleObligationSkippedTotal } = await import('./collab-compact.metrics');
      const skipped = (await lifecycleObligationSkippedTotal.get()).values;
      for (const kind of ['FEED_TOMBSTONE', 'NODE_DELETED', 'EXEC_FINALIZE']) {
        const series = skipped.find((v) => v.labels.kind === kind && v.labels.reason === 'node-revived');
        expect(series, `指标 ${kind}/node-revived 必须有样本`).toBeDefined();
        expect(series!.value, `指标 ${kind} 至少记一次`).toBeGreaterThanOrEqual(1);
        expect(Object.keys(series!.labels).sort(), '禁 projectId 标签（spec §7）').toEqual(['kind', 'reason']);
      }
      // ⑥ A3 不饿死：同 tick drain 收口 PID_B（SETTLED+FAILED+release）
      const intentBAfter = await prisma.generationIntent.findUniqueOrThrow({ where: { id: intentB.id } });
      expect(intentBAfter.status).toBe('FAILED');
      const obB = await prisma.refundObligation.findUniqueOrThrow({
        where: { intentRowId_execSeq_deleteWalSeq: { intentRowId: intentB.id, execSeq: intentB.execSeq, deleteWalSeq: 60n } },
      });
      expect(obB.state).toBe('SETTLED');
      const releaseB = await prisma.teamCreditTransaction.findFirst({
        where: { teamId: TID, referenceId: `intent:${intentB.id}`, type: 'release' },
      });
      expect(releaseB).not.toBeNull();
    } finally {
      drainSpy.mockRestore();
    }
  }, 30_000);

  // ── Ruling 9 锁序锚（两条）：①短事务确实取过项目锁（正锚）；②drain 被调时该锁已释放 ──
  it('Ruling 9 锁序锚：drain 被调时清扫器判定短事务已提交', async () => {
    await prisma.lifecycleObligation.create({ data: {
      projectId: PID_A, nodeId: NODE_A, kind: 'EXEC_FINALIZE', walSeq: 53n,
    } });
    const probe = new PrismaClient();
    let lockFree: boolean | null = null;
    // 正锚（评审 M3）：短事务必须**真取过**项目 advisory 锁——否则「锁已释放」在实现从不取锁时
    // 也恒真。直接 spy 服务面 prisma 的 $executeRaw，记录 lockProject 的取锁语句是否被执行。
    const execRaw = vi.spyOn(prisma as unknown as { $executeRaw: (...a: unknown[]) => Promise<unknown> }, '$executeRaw');
    const drainSpy = vi.spyOn(teamCredit, 'drainRefundObligations').mockImplementation(async () => {
      const rows = await probe.$queryRaw<{ ok: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtext(${PID_A})::bigint) AS ok`;
      lockFree = rows[0]?.ok ?? null;
      return { settled: 0, collected: 0 };
    });
    try {
      await sweeper.tick();
    } finally {
      drainSpy.mockRestore();
      await probe.$disconnect();
    }
    const tookProjectLock = execRaw.mock.calls.some((call) =>
      String((call[0] as TemplateStringsArray)?.join?.('') ?? '').includes('pg_advisory_xact_lock'));
    execRaw.mockRestore();
    expect(tookProjectLock, '正锚：执行器短事务确实取过项目 advisory 锁').toBe(true);
    expect(lockFree).toBe(true);   // false=清扫器在持有项目锁的事务内进资金事务
    const ob = await prisma.lifecycleObligation.findFirst({
      where: { projectId: PID_A, nodeId: NODE_A, kind: 'EXEC_FINALIZE', walSeq: 53n },
    });
    expect(ob?.state).toBe('DONE');
  }, 30_000);

  // ── 反档：当前行 DELETED → 原逻辑三副作用照常 ──
  it('反档：当前行 DELETED → 墓碑落库/投影 orphaned/退款新增（原逻辑）', async () => {
    await prisma.nodeLifecycle.updateMany({
      where: { projectId: PID_A, nodeId: NODE_A, isCurrent: true }, data: { isCurrent: false },
    });
    await prisma.nodeLifecycle.create({ data: {
      projectId: PID_A, nodeId: NODE_A, lifecycleSeq: 8n, isCurrent: true, state: 'DELETED', walSeq: 51n,
    } });
    await prisma.lifecycleObligation.createMany({ data: [
      { projectId: PID_A, nodeId: NODE_A, kind: 'FEED_TOMBSTONE', walSeq: 52n },
      { projectId: PID_A, nodeId: NODE_A, kind: 'NODE_DELETED', walSeq: 52n },
      { projectId: PID_A, nodeId: NODE_A, kind: 'EXEC_FINALIZE', walSeq: 52n },
    ] });
    const refundsBefore = await prisma.refundObligation.count({ where: { intentRowId: intentAId } });
    await sweeper.tick();
    expect(await tombstonesOf(PID_A, NODE_A)).toHaveLength(1);
    expect((await prisma.artifactProjection.findFirst({ where: { projectId: PID_A, nodeId: NODE_A } }))?.state).toBe('orphaned');
    const refundsAfter = await prisma.refundObligation.count({ where: { intentRowId: intentAId } });
    expect(refundsAfter).toBeGreaterThan(refundsBefore);   // collect 造义务 + drain 收口
    const ob = await prisma.refundObligation.findUniqueOrThrow({
      where: { intentRowId_execSeq_deleteWalSeq: { intentRowId: intentAId, execSeq: intentAExecSeq, deleteWalSeq: 52n } },
    });
    expect(ob.state).toBe('SETTLED');
  }, 30_000);

  // ── 用例 43①：恢复换代后旧代墓碑不吞新代 ──
  it('用例 43①：generation=2 新代再删甲——旧代（generation=1）墓碑不吞新代，新代墓碑落库', async () => {
    await prisma.runtimeEvent.create({ data: {
      projectId: PID43, generation: 1, feedSeq: 1n, kind: 'node.deleted',
      payload: { v: 1, kind: 'node.deleted', nodeId: NODE_A, lifecycleSeq: '1', nodeVersion: '1' } as Prisma.InputJsonValue,
    } });
    await prisma.runtimeFeedCursor.create({ data: { projectId: PID43, lastSeq: 1n, minRetainedSeq: 0n } });
    await prisma.nodeLifecycle.create({ data: {
      projectId: PID43, nodeId: NODE_A, lifecycleSeq: 7n, isCurrent: true, state: 'DELETED', walSeq: 42n,
    } });
    await prisma.lifecycleObligation.create({ data: {
      projectId: PID43, nodeId: NODE_A, kind: 'FEED_TOMBSTONE', walSeq: 42n,
    } });
    await sweeper.tick();
    const events = await tombstonesOf(PID43, NODE_A);
    expect(events).toHaveLength(2);                        // RED 锚：pre-fix=1（去重不看代）
    expect(events[1]!.generation).toBe(2);                 // 新条=当代（Ruling 10 事务内读代）
    expect((events[1]!.payload as { lifecycleSeq: string }).lifecycleSeq).toBe('7');
    const ob = await prisma.lifecycleObligation.findFirstOrThrow({
      where: { projectId: PID43, nodeId: NODE_A, kind: 'FEED_TOMBSTONE', walSeq: 42n },
    });
    expect(ob.state).toBe('DONE');
  }, 30_000);

  // ── 用例 43②：同代重复删除去重命中（原有行为）──
  it('用例 43②：同代重复删除去重命中——事件仍 2 条，新义务 DONE', async () => {
    await prisma.lifecycleObligation.create({ data: {
      projectId: PID43, nodeId: NODE_A, kind: 'FEED_TOMBSTONE', walSeq: 43n,
    } });
    await sweeper.tick();
    expect(await tombstonesOf(PID43, NODE_A)).toHaveLength(2);
    const ob = await prisma.lifecycleObligation.findFirstOrThrow({
      where: { projectId: PID43, nodeId: NODE_A, kind: 'FEED_TOMBSTONE', walSeq: 43n },
    });
    expect(ob.state).toBe('DONE');
  }, 30_000);

  // ── 用例 43③：事件写失败 → 判定/事件同事务回滚，义务不记 DONE ──
  it('用例 43③：appendEventInTx 抛错 → 义务 PENDING attempts+1、丙零事件（事务回滚）', async () => {
    await prisma.nodeLifecycle.create({ data: {
      projectId: PID43, nodeId: NODE_C, lifecycleSeq: 9n, isCurrent: true, state: 'DELETED', walSeq: 44n,
    } });
    await prisma.lifecycleObligation.create({ data: {
      projectId: PID43, nodeId: NODE_C, kind: 'FEED_TOMBSTONE', walSeq: 44n,
    } });
    const appendSpy = vi.spyOn(feed, 'appendEventInTx').mockRejectedValueOnce(new Error('boom'));
    try {
      await sweeper.tick();
      expect(appendSpy).toHaveBeenCalled();
    } finally {
      appendSpy.mockRestore();   // mockRestore 清调用记录——断言必须先于它
    }
    const ob = await prisma.lifecycleObligation.findFirstOrThrow({
      where: { projectId: PID43, nodeId: NODE_C, kind: 'FEED_TOMBSTONE', walSeq: 44n },
    });
    expect(ob.state).toBe('PENDING');
    expect(ob.attempts).toBe(1);
    expect(await tombstonesOf(PID43, NODE_C)).toHaveLength(0);
  }, 30_000);
});
