// apps/api/src/modules/team/team-credit-refund-epq.int.spec.ts —— Y6 T13 fix round 1（Ruling E）
// 真库实证档：A3 判定的 EPQ 幻读窗（评审 Critical C1，spec §3.3.11 伪码自身有洞）。
//
// 场景（真并发，确定性编舞）：翻转事务（旧当前行 UPDATE isCurrent=false + 新 ACTIVE 行 INSERT，
// 与 collab-restore-align / 画布撤销同形）**未提交**时，A3 判定语句已开始并在旧行行锁上阻塞；
// 翻转提交后：
//  - 单语句 `SELECT … WHERE … AND isCurrent FOR UPDATE`（spec 伪码原形）走 EvalPlanQual 只重判
//    旧行谓词（isCurrent=false 不再匹配），同事务新插入的 ACTIVE 行不在该语句快照里 ⇒ **0 行**。
//    代码按「当前行缺失=DELETED」退款——这正是 spec 声明已关闭的窗口。
//  - 两语句形态（先锁节点族行「不带 isCurrent」再新语句读当前行）⇒ 见到 ACTIVE。
//
// 档位：
//  ① EPQ 窗实证（裸 SQL 两级对拍）：单语句 0 行、两语句见 ACTIVE、库内当前态 ACTIVE。
//  ② 服务级实弹：在 A3 语句启动后才提交翻转 → `drainRefundObligations` 必须判 ACTIVE
//     （该笔 SETTLED、intent 仍 RUNNING、无 release）。pre-fix = FAILED + release（红）。
//  ③ 反档（回归保护）：翻转在 A3 语句之前就已提交（既有用例 44 形态）→ 同样按 ACTIVE 结清。
//
// 运行：cd apps/api && DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" \
//   pnpm exec vitest run -c vitest.int.config.ts src/modules/team/team-credit-refund-epq.int.spec.ts
// 前提：真 PG（dev 库）；无 DATABASE_URL 整档 skip。
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { TeamCreditService } from './team-credit.service';
import { CreditLedgerService } from './credit-ledger.service';
import { createIntentFixture, ledgerWipe, deleteTeamsWithPass } from '../../test-utils/intent-fixture';

const hasDb = !!process.env.DATABASE_URL;
const prisma = new PrismaClient();
const ledger = new CreditLedgerService(prisma as unknown as PrismaService);
const teamCredit = new TeamCreditService(prisma as unknown as PrismaService, ledger);

const PID = `int-t13epq-${Date.now()}`;
const UID = `int-t13epq-owner-${Date.now()}`;
let TID = '';

/** 等一个 NodeLifecycle 行锁等待者出现（确定性编舞——禁固定长 sleep）。 */
async function waitForLifecycleWaiter(timeoutMs = 10_000): Promise<boolean> {
  for (let i = 0; i < Math.ceil(timeoutMs / 20); i += 1) {
    const rows = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()
        AND query LIKE '%NodeLifecycle%'`;
    if (rows[0]!.n > 0) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

(hasDb ? describe : describe.skip)('Y6 T13 fix round 1：A3 判定的 EPQ 幻读窗（REPEATABLE READ 之外的 READ COMMITTED 语义）', () => {
  const createdIntentRowIds: string[] = [];

  beforeAll(async () => {
    await prisma.user.upsert({
      where: { id: UID },
      create: { id: UID, name: 'int-t13epq-owner', email: `${UID}@test.local`, emailVerified: false },
      update: {},
    });
    const team = await prisma.team.create({ data: { name: 'int-t13epq-team', ownerId: UID } });
    TID = team.id;
    await prisma.teamMember.create({ data: { teamId: TID, userId: UID, role: 'OWNER' } });
    await ledger.runInTx((tx) => ledger.ensureBalance(tx, TID));
    await ledger.runInTx((tx) => ledger.mutate(tx, {
      teamId: TID, operatorUserId: UID, type: 'register_grant', creditType: 'regular',
      balanceDelta: 1000, frozenDelta: 0, referenceId: `it-t13epq-fund-${Date.now()}`,
    }));
    await prisma.canvasProject.create({ data: { id: PID, name: PID, teamId: TID, userId: UID } });
  }, 30_000);

  afterAll(async () => {
    await prisma.refundObligation.deleteMany({ where: { intentRowId: { in: createdIntentRowIds } } });
    await prisma.generationIntent.deleteMany({ where: { projectId: PID } });
    await prisma.nodeLifecycle.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDoc.deleteMany({ where: { projectId: PID } });
    await prisma.canvasProject.deleteMany({ where: { id: PID } });
    await ledgerWipe(ledger, { teamId: TID });
    await deleteTeamsWithPass(prisma as unknown as PrismaService, [TID]);
    await prisma.user.deleteMany({ where: { id: UID } });
    await prisma.$disconnect();
  }, 30_000);

  /** 节点当前行布景（单条 DELETED 当前行）。 */
  async function seedDeleted(nodeId: string): Promise<void> {
    await prisma.nodeLifecycle.create({
      data: { projectId: PID, nodeId, lifecycleSeq: 1n, isCurrent: true, state: 'DELETED', walSeq: 0n },
    });
  }

  /** 造「DELETED 当前行 + RUNNING intent 已 reserve + PENDING 退款义务」。 */
  async function seedObligation(nodeId: string): Promise<{ intentRowId: string; execSeq: bigint; obligationId: string }> {
    const gi = await createIntentFixture(prisma as unknown as PrismaService, {
      projectId: PID, nodeId, userId: UID, teamId: TID, intentId: `it-${nodeId}-${randomUUID().slice(0, 8)}`,
      kind: 'text', paramsHash: `h-${randomUUID().slice(0, 8)}`, creditCost: 5,
    });
    createdIntentRowIds.push(gi.id);
    await teamCredit.reserve(UID, { intentRowId: gi.id, execSeq: gi.execSeq });
    const ob = await prisma.refundObligation.create({
      data: {
        intentRowId: gi.id, execSeq: gi.execSeq, deleteWalSeq: 1n, reversesId: `intent:${gi.id}`, creditAmount: 5, state: 'PENDING',
        createdAt: new Date('2020-01-01T00:00:00Z'),
      },
    });
    return { intentRowId: gi.id, execSeq: gi.execSeq, obligationId: ob.id };
  }

  /** 翻转换代事务（与恢复/撤销同形）：旧当前行 isCurrent=false + 新 ACTIVE 行。
   *  返回 release()——事务在写完两行后**挂住不提交**，直到 release 被调（编舞：探针必须先进入锁等待）。 */
  async function startFlipUncommitted(nodeId: string): Promise<{ release: () => Promise<void> }> {
    let prepared = false;
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => { releaseGate = r; });
    const done = prisma.$transaction(async (tx) => {
      await tx.nodeLifecycle.updateMany({ where: { projectId: PID, nodeId, isCurrent: true }, data: { isCurrent: false } });
      await tx.nodeLifecycle.create({
        data: { projectId: PID, nodeId, lifecycleSeq: 2n, isCurrent: true, state: 'ACTIVE', walSeq: 0n },
      });
      prepared = true;
      await gate;   // 持旧行锁挂起——探针必须以「已阻塞」形态到达
    }, { timeout: 60_000, maxWait: 5_000 });
    for (let i = 0; i < 500 && !prepared; i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(prepared, '翻转事务必须已写两行并持有旧行锁').toBe(true);
    return { release: async () => { releaseGate(); await done; } };
  }

  // ═══ ① EPQ 窗实证（裸 SQL 两级对拍）═══
  it('① 单语句 `WHERE isCurrent FOR UPDATE` 在翻转提交后返回 0 行，两语句形态见 ACTIVE', async () => {
    const nodeId = `epq-${randomUUID().slice(0, 8)}`;
    await seedDeleted(nodeId);

    const flip = await startFlipUncommitted(nodeId);
    // 先发起（不 await），确认已进入等锁，再放行翻转——否则 await 在前会自死锁
    const singleP = prisma.$transaction(async (tx) => tx.$queryRaw<{ state: string }[]>`
      SELECT state FROM "NodeLifecycle"
      WHERE "projectId" = ${PID}::text AND "nodeId" = ${nodeId}::text AND "isCurrent"
      FOR UPDATE`);
    const waiter = await waitForLifecycleWaiter(10_000);
    expect(waiter, '单语句必须真阻塞在翻转事务的旧行锁上（否则本档没有复现窗口）').toBe(true);
    await flip.release();
    const single = await singleP;
    expect(single, 'spec 伪码原形在 EPQ 下返回 0 行——幻读窗实证').toHaveLength(0);

    // 同状态再跑一次，用两语句形态
    await prisma.nodeLifecycle.updateMany({ where: { projectId: PID, nodeId }, data: { isCurrent: false } });
    await prisma.nodeLifecycle.deleteMany({ where: { projectId: PID, nodeId } });
    await seedDeleted(nodeId);
    const flip2 = await startFlipUncommitted(nodeId);
    const twoP = prisma.$transaction(async (tx) => {
      // 首锁：等翻转提交（EPQ 重判后可能一行都锁不到——正是本档要复现的形态）
      await tx.$queryRaw`SELECT 1::int AS one FROM "NodeLifecycle"
        WHERE "projectId" = ${PID}::text AND "nodeId" = ${nodeId}::text FOR UPDATE`;
      // 再锁一次：新快照能看见翻转插入的行，且谓词不含 isCurrent ⇒ EPQ 重判仍命中、锁得住
      await tx.$queryRaw`SELECT 1::int AS one FROM "NodeLifecycle"
        WHERE "projectId" = ${PID}::text AND "nodeId" = ${nodeId}::text FOR UPDATE`;
      // 平读（无 FOR UPDATE）：此时该节点已无在飞翻转
      return tx.$queryRaw<{ state: string }[]>`
        SELECT state FROM "NodeLifecycle"
        WHERE "projectId" = ${PID}::text AND "nodeId" = ${nodeId}::text AND "isCurrent"`;
    });
    await waitForLifecycleWaiter(10_000);
    await flip2.release();
    const two = await twoP;
    expect(two, '两族锁+平读形态必须见到翻转后的 ACTIVE 行').toHaveLength(1);
    expect(two[0]!.state).toBe('ACTIVE');
    const actual = await prisma.nodeLifecycle.findFirst({ where: { projectId: PID, nodeId, isCurrent: true } });
    expect(actual!.state, '库内真值').toBe('ACTIVE');
  }, 40_000);

  // ═══ ② 服务级实弹：A3 语句启动后翻转才提交 ═══
  it('② A3 判定在翻转未提交时启动：drain 必须判 ACTIVE（该笔 SETTLED、intent 仍 RUNNING、无 release）', async () => {
    const nodeId = `live-${randomUUID().slice(0, 8)}`;
    await seedDeleted(nodeId);
    const ob = await seedObligation(nodeId);
    const frozenBefore = Number((await prisma.teamCreditTransaction.aggregate({
      _sum: { frozenDelta: true }, where: { teamId: TID, referenceId: `intent:${ob.intentRowId}` },
    }))._sum.frozenDelta ?? 0);

    // 翻转事务先起（持旧行锁），drain 在锁上阻塞；等 A3 语句进入等待后翻转才提交
    const flip = await startFlipUncommitted(nodeId);
    const drainP = teamCredit.drainRefundObligations();
    const waiterSeen = await waitForLifecycleWaiter(10_000);
    expect(waiterSeen, 'drain 的 A3 语句必须真在 NodeLifecycle 行锁上等待（编舞证据）').toBe(true);
    await flip.release();
    const drained = await drainP;

    const intent = await prisma.generationIntent.findUniqueOrThrow({ where: { id: ob.intentRowId } });
    expect(intent.status, '节点已复活 ⇒ 不 CAS FAILED（pre-fix 在此红）').toBe('RUNNING');
    const obligation = await prisma.refundObligation.findUniqueOrThrow({ where: { id: ob.obligationId } });
    expect(obligation.state, '该笔义务零资金动作结清').toBe('SETTLED');
    const release = await prisma.teamCreditTransaction.findFirst({
      where: { teamId: TID, referenceId: `intent:${ob.intentRowId}`, type: 'release' },
    });
    expect(release, '无 release 台账行').toBeNull();
    const frozenAfter = Number((await prisma.teamCreditTransaction.aggregate({
      _sum: { frozenDelta: true }, where: { teamId: TID, referenceId: `intent:${ob.intentRowId}` },
    }))._sum.frozenDelta ?? 0);
    expect(frozenAfter, '冻结额不变').toBe(frozenBefore);
    expect(drained.collected, '这一笔不得计入 collected').toBe(0);
  }, 60_000);

  // ═══ ④ 第一族锁与读当前行之间的窗口（复评 C1 剩余面）═══
  it('④ 翻转在第一族锁之后、读当前行之前完成：drain 必须仍判 ACTIVE（EPQ 窗不得从第二条语句漏回）', async () => {
    const nodeId = `mid-${randomUUID().slice(0, 8)}`;
    await seedDeleted(nodeId);   // R0: DELETED 当前行（seq1）
    const ob = await seedObligation(nodeId);

    // F1（删除翻转）未提交：R0 → isCurrent=false，插入 R1 DELETED（当前）
    let f1Prepared = false;
    let releaseF1!: () => void;
    const f1Gate = new Promise<void>((r) => { releaseF1 = r; });
    const f1Done = prisma.$transaction(async (tx) => {
      await tx.nodeLifecycle.updateMany({ where: { projectId: PID, nodeId, isCurrent: true }, data: { isCurrent: false } });
      await tx.nodeLifecycle.create({ data: { projectId: PID, nodeId, lifecycleSeq: 2n, isCurrent: true, state: 'DELETED', walSeq: 0n } });
      f1Prepared = true;
      await f1Gate;
    }, { timeout: 60_000, maxWait: 5_000 });

    // F2（恢复翻转）在第一族锁之后启动：R1 → isCurrent=false，插入 R2 ACTIVE（当前）
    let f2Prepared = false;
    let releaseF2!: () => void;
    const f2Gate = new Promise<void>((r) => { releaseF2 = r; });
    let f2Done: Promise<unknown> | null = null;
    const startF2 = () => {
      f2Done = prisma.$transaction(async (tx) => {
        await tx.nodeLifecycle.updateMany({ where: { projectId: PID, nodeId, isCurrent: true }, data: { isCurrent: false } });
        await tx.nodeLifecycle.create({ data: { projectId: PID, nodeId, lifecycleSeq: 3n, isCurrent: true, state: 'ACTIVE', walSeq: 0n } });
        f2Prepared = true;
        await f2Gate;
      }, { timeout: 60_000, maxWait: 5_000 });
    };

    // 注入点：族锁语句返回后（第一条）起 F2 并等它就绪，再让被测事务继续读当前行。
    // **必须保持事务亲和性**（评审 I-1）：spy root `prisma.$queryRaw` 会让语句走自动提交连接、
    // 脱离被测事务（自证实测 ownVisible=false）。改为 spy `ledger.ledgerTx`，先取真身完成
    // SET LOCAL（通行证），再把 $queryRaw 包一层同事务 Proxy——其余方法原样绑定 tx。
    const realLedgerTx = ledger.ledgerTx.bind(ledger);
    let injected = false;
    const ledgerTxSpy = vi.spyOn(ledger, 'ledgerTx').mockImplementation((async (raw: unknown) => {
      const tx = await (realLedgerTx as unknown as (r: unknown) => Promise<Record<string | symbol, unknown>>)(raw);
      return new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop !== '$queryRaw') return Reflect.get(target, prop, target);
          const real = Reflect.get(target, prop, target) as (a: unknown, ...b: unknown[]) => Promise<unknown>;
          return async (q: unknown, ...args: unknown[]) => {
            const res = await real.call(target, q, ...args);
            const sql = Array.isArray(q) ? (q as string[]).join('') : String(q);
            if (!injected && sql.includes('FROM "NodeLifecycle"') && !sql.includes('isCurrent')) {
              injected = true;
              startF2();
              for (let i = 0; i < 500 && !f2Prepared; i += 1) await new Promise((r) => setTimeout(r, 5));
              expect(f2Prepared, 'F2 必须已写两行并持锁').toBe(true);
            }
            return res;
          };
        },
        // 保留原 receiver 语义（对象恒等/内部私有槽不因 Proxy 换绑）
      } as ProxyHandler<Record<string | symbol, unknown>>);
    }) as never);

    try {
      for (let i = 0; i < 500 && !f1Prepared; i += 1) await new Promise((r) => setTimeout(r, 5));
      expect(f1Prepared, 'F1 必须已写两行并持锁').toBe(true);
      const drainP = teamCredit.drainRefundObligations();
      // 等 drain 的第一族锁阻塞在 F1 上，再放行 F1
      const waiter1 = await waitForLifecycleWaiter(10_000);
      expect(waiter1, '第一族锁必须真阻塞在 F1 上').toBe(true);
      releaseF1();
      await f1Done;
      // 此时注入点已把 F2 起好并持锁；等 drain 的后续语句阻塞在 F2 上（或已完成）
      await new Promise((r) => setTimeout(r, 300));
      releaseF2();
      if (f2Done) await f2Done;
      await drainP;
    } finally {
      ledgerTxSpy.mockRestore();
      releaseF1();
      releaseF2();
    }

    const intent = await prisma.generationIntent.findUniqueOrThrow({ where: { id: ob.intentRowId } });
    const actual = await prisma.nodeLifecycle.findFirst({ where: { projectId: PID, nodeId, isCurrent: true } });
    expect(actual!.state, '布景自证：当前行 ACTIVE').toBe('ACTIVE');
    expect(intent.status, '当前行 ACTIVE ⇒ 不 CAS FAILED（旧两语句形态在此红）').toBe('RUNNING');
    expect((await prisma.refundObligation.findUniqueOrThrow({ where: { id: ob.obligationId } })).state).toBe('SETTLED');
  }, 90_000);

  // ═══ ③ 反档：翻转先提交（用例 44 既有形态）——行为不变 ═══
  it('③ 反档：翻转先提交 → 同样按 ACTIVE 结清（既有用例 44 语义不回归）', async () => {
    const nodeId = `pre-${randomUUID().slice(0, 8)}`;
    await seedDeleted(nodeId);
    const ob = await seedObligation(nodeId);
    const flip = await startFlipUncommitted(nodeId);
    await flip.release();

    const drained = await teamCredit.drainRefundObligations();
    const intent = await prisma.generationIntent.findUniqueOrThrow({ where: { id: ob.intentRowId } });
    expect(intent.status).toBe('RUNNING');
    expect((await prisma.refundObligation.findUniqueOrThrow({ where: { id: ob.obligationId } })).state).toBe('SETTLED');
    expect(drained.collected).toBe(0);
  }, 60_000);
});
