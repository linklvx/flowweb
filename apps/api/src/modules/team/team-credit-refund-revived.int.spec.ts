// apps/api/src/modules/team/team-credit-refund-revived.int.spec.ts —— Y6 T13-B（spec §3.3.11 A3）
// 真库两例：
//  ① 用例 44（A3 实弹窗口）：甲/乙各一条当前 DELETED NodeLifecycle 行 + RUNNING GenerationIntent
//     （已 reserve）+ PENDING RefundObligation。窗口注入：lockBalance 的 spy 在资金事务已持
//     TeamBalance 锁、**尚未**读生命周期行时，用独立事务把甲翻回 ACTIVE（旧行 isCurrent=false +
//     新 ACTIVE 行）——事务外预判（清扫器侧短事务）在翻转之前见 DELETED，只有资金事务内
//     lockBalance 之后的 `NodeLifecycle … FOR UPDATE` 能看到 ACTIVE。
//     四断言（顺序即「最先红」顺序）：
//       1) 甲 GenerationIntent 仍 RUNNING（A3 跳过=不 CAS FAILED；pre-fix 退款照跑=本档第一条红）；
//       2) 甲 RefundObligation SETTLED（结清但不退款）；
//       3) 甲无 release 台账行，且 Σ frozenDelta 相对 drain 前只减乙那笔（甲仍冻结）；
//       4) 乙（当前行仍 DELETED）照常 collected：乙 intent FAILED、有 release 行、乙义务 SETTLED，
//          drain.collected >= 1。
//    反档语义（不另写 it）：把判定挪回清扫器侧（事务外预判）时，预判发生在翻转之前（见 DELETED）⇒
//    仍会退款 ⇒ ①②③ 全红——这就是本用例锚住 A3 的原因。
//  ② 锁序探针（spec §9 登记，§0.4-8 锁序纪律）：两个独立 PrismaClient 各开一事务，first 一把
//     任意序——A=项目 advisory 锁（lockProject 同键）→ NodeLifecycle 当前行 FOR UPDATE；
//     B=TeamBalance FOR UPDATE（=lockBalance）→ 同一 NodeLifecycle 行。两边拿到第二把锁后
//     pg_sleep(0.2) 并提交；两向（A 先/B 先）均两 fulfilled 且总耗时 < 5000ms——两边都不在持
//     生命周期行锁时取对方第一把锁=锁序不成环（死锁不存在的实证，不新增锁序）。
// 运行：cd apps/api && DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" \
//   pnpm exec vitest run -c vitest.int.config.ts src/modules/team/team-credit-refund-revived.int.spec.ts
// 前提：真 PG（dev 库）+ 共享 dev 库零残留（用例自带 fixture 并在 afterAll 精确清理）；
//      无 DATABASE_URL 则整档 skip。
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

const PID = `int-t13b-${Date.now()}`;
const UID = `int-t13b-owner-${Date.now()}`;
let TID = '';

/** 冷冻额读法照 t23：frozen=台账派生（Σ frozenDelta）。 */
const balanceFrozenOf = async () => {
  const agg = await prisma.teamCreditTransaction.aggregate({ _sum: { frozenDelta: true }, where: { teamId: TID } });
  return Number(agg._sum.frozenDelta ?? 0);
};

(hasDb ? describe : describe.skip)('Y6 T13-B：A3 退款判定进资金事务（lockBalance 之后的 NodeLifecycle 当前行）——真 PG', () => {
  /** 本套件铸造的意图行 id（含 intentRowId 精确清理——义务表按此 in 列表删） */
  const createdIntentRowIds: string[] = [];

  beforeAll(async () => {
    await prisma.user.upsert({
      where: { id: UID },
      create: { id: UID, name: 'int-t13b-owner', email: `${UID}@test.local`, emailVerified: false },
      update: {},
    });
    const team = await prisma.team.create({ data: { name: 'int-t13b-team', ownerId: UID } });
    TID = team.id;
    await prisma.teamMember.create({ data: { teamId: TID, userId: UID, role: 'OWNER' } });
    await ledger.runInTx((tx) => ledger.ensureBalance(tx, TID));
    await ledger.runInTx((tx) => ledger.mutate(tx, {
      teamId: TID, operatorUserId: UID, type: 'register_grant', creditType: 'regular',
      balanceDelta: 100, frozenDelta: 0, referenceId: `it-t13b-fund-${Date.now()}`,
    }));
    // 项目行（A3 读的是 NodeLifecycle——不需要 CanvasDoc）
    await prisma.canvasProject.create({ data: { id: PID, name: PID, teamId: TID, userId: UID } });
  });

  afterAll(async () => {
    // 测试卫生（共享 dev 库零残留）：义务/意图/生命周期/项目逐表精确清理
    await prisma.refundObligation.deleteMany({ where: { intentRowId: { in: createdIntentRowIds } } });
    await prisma.generationIntent.deleteMany({ where: { projectId: PID } });
    await prisma.nodeLifecycle.deleteMany({ where: { projectId: PID } });
    await prisma.canvasProject.deleteMany({ where: { id: PID } });
    await ledgerWipe(ledger, { teamId: TID });
    await deleteTeamsWithPass(prisma as unknown as PrismaService, [TID]);
    await prisma.user.deleteMany({ where: { id: UID } });
    await prisma.$disconnect();
  });

  it('用例 44（A3 实弹）：资金事务 lockBalance 之后窗口内节点翻回 ACTIVE——该笔义务 SETTLED 零资金动作；同批乙照常 collected', async () => {
    const nodeA = `nA-${randomUUID().slice(0, 8)}`;
    const nodeB = `nB-${randomUUID().slice(0, 8)}`;
    // 布景：甲乙各一条当前 DELETED 行（生命周期序 1）
    await prisma.nodeLifecycle.createMany({
      data: [
        { projectId: PID, nodeId: nodeA, lifecycleSeq: 1n, isCurrent: true, state: 'DELETED', walSeq: 0n },
        { projectId: PID, nodeId: nodeB, lifecycleSeq: 1n, isCurrent: true, state: 'DELETED', walSeq: 0n },
      ],
    });
    const giA = await createIntentFixture(prisma as unknown as PrismaService, {
      projectId: PID, nodeId: nodeA, userId: UID, teamId: TID,
      intentId: `${PID}-a`, kind: 'text', paramsHash: `h-${randomUUID().slice(0, 8)}`, creditCost: 5,
    });
    const giB = await createIntentFixture(prisma as unknown as PrismaService, {
      projectId: PID, nodeId: nodeB, userId: UID, teamId: TID,
      intentId: `${PID}-b`, kind: 'text', paramsHash: `h-${randomUUID().slice(0, 8)}`, creditCost: 5,
    });
    createdIntentRowIds.push(giA.id, giB.id);
    // 各一行 RUNNING 意图且已 reserve（冻结各 5）
    expect((await teamCredit.reserve(UID, { intentRowId: giA.id, execSeq: giA.execSeq })).mayCall).toBe(true);
    expect((await teamCredit.reserve(UID, { intentRowId: giB.id, execSeq: giB.execSeq })).mayCall).toBe(true);
    // 各一行 PENDING 义务：甲先建、乙后建（createdAt 显式远早于当下且错开——drainRefundObligations
    // 按 createdAt asc 取批，保证甲必在本批且先于乙；共享库若有他残留义务也不挡本批取到甲乙）
    const obA = await prisma.refundObligation.create({
      data: {
        intentRowId: giA.id, execSeq: giA.execSeq, deleteWalSeq: 1n, reversesId: `intent:${giA.id}`, creditAmount: 5,
        state: 'PENDING', createdAt: new Date('2020-01-01T00:00:00Z'),
      },
    });
    const obB = await prisma.refundObligation.create({
      data: {
        intentRowId: giB.id, execSeq: giB.execSeq, deleteWalSeq: 1n, reversesId: `intent:${giB.id}`, creditAmount: 5,
        state: 'PENDING', createdAt: new Date('2020-01-01T00:00:01Z'),
      },
    });
    const before = await balanceFrozenOf();
    expect(before).toBe(10);   // 甲乙各冻结 5

    // 窗口注入（A3 的实弹关键）：spy 的 lockBalance 先取真锁，再以独立事务把甲翻回 ACTIVE——
    // 该翻转发生在资金事务已持 TeamBalance 锁、尚未读生命周期行时；翻转事务只写 NodeLifecycle，
    // 与 TeamBalance 无冲突，必然提交成功。
    const realLock = ledger.lockBalance.bind(ledger);
    let flipped = false;
    const spy = vi.spyOn(ledger, 'lockBalance').mockImplementation(async (tx, teamId) => {
      await realLock(tx, teamId);
      if (!flipped) {
        flipped = true;
        await prisma.$transaction(async (t) => {
          await t.nodeLifecycle.updateMany({
            where: { projectId: PID, nodeId: nodeA, isCurrent: true },
            data: { isCurrent: false },
          });
          await t.nodeLifecycle.create({
            data: { projectId: PID, nodeId: nodeA, lifecycleSeq: 2n, isCurrent: true, state: 'ACTIVE', walSeq: 0n },
          });
        });
      }
    });

    let drain!: { settled: number; collected: number };
    try {
      drain = await teamCredit.drainRefundObligations();
    } finally {
      spy.mockRestore();
    }

    // ① 第一条断言（pre-fix 必红——退款照跑把甲行打 FAILED）：甲 intent 仍 RUNNING
    const rowA = await prisma.generationIntent.findUniqueOrThrow({ where: { id: giA.id } });
    expect(rowA.status).toBe('RUNNING');
    // ② 甲义务 SETTLED（结清但不退款）
    expect((await prisma.refundObligation.findUniqueOrThrow({ where: { id: obA.id } })).state).toBe('SETTLED');
    // ③ 甲无 release 台账行；Σ frozenDelta 只减乙那笔（甲仍冻结）
    expect(await prisma.teamCreditTransaction.findFirst({
      where: { teamId: TID, referenceId: `intent:${giA.id}`, type: 'release' },
    })).toBeNull();
    const after = await balanceFrozenOf();
    expect(after).toBe(before - 5);
    // ④ 乙（当前行仍 DELETED）照常 collected：FAILED+release+义务 SETTLED
    const rowB = await prisma.generationIntent.findUniqueOrThrow({ where: { id: giB.id } });
    expect(rowB.status).toBe('FAILED');
    expect(await prisma.teamCreditTransaction.findFirst({
      where: { teamId: TID, referenceId: `intent:${giB.id}`, type: 'release' },
    })).not.toBeNull();
    expect((await prisma.refundObligation.findUniqueOrThrow({ where: { id: obB.id } })).state).toBe('SETTLED');
    expect(drain.collected).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it('锁序探针（§9 登记）：项目锁→生命周期行 vs lockBalance→生命周期行——两向均不成环（各两 fulfilled，<5000ms）', async () => {
    const nodeP = `np-${randomUUID().slice(0, 8)}`;
    await prisma.nodeLifecycle.create({
      data: { projectId: PID, nodeId: nodeP, lifecycleSeq: 1n, isCurrent: true, state: 'DELETED', walSeq: 0n },
    });
    // 两个独立连接（不是本文件共用的 prisma——探针要真并发事务）
    const pa = new PrismaClient();
    const pb = new PrismaClient();
    // A：项目 advisory 锁（lockProject 同键）→ 生命周期当前行 FOR UPDATE
    const txA = () => pa.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${PID})::bigint)`;
      await tx.$queryRaw`SELECT state FROM "NodeLifecycle" WHERE "projectId" = ${PID}::text AND "nodeId" = ${nodeP}::text AND "isCurrent" FOR UPDATE`;
      await tx.$executeRaw`SELECT pg_sleep(0.2)`;
    }, { timeout: 15_000, maxWait: 5_000 });
    // B：TeamBalance FOR UPDATE（=lockBalance）→ 同一生命周期行 FOR UPDATE
    const txB = () => pb.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '5s'`;
      await tx.$queryRaw`SELECT "teamId" FROM "TeamBalance" WHERE "teamId" = ${TID} FOR UPDATE`;
      await tx.$queryRaw`SELECT state FROM "NodeLifecycle" WHERE "projectId" = ${PID}::text AND "nodeId" = ${nodeP}::text AND "isCurrent" FOR UPDATE`;
      await tx.$executeRaw`SELECT pg_sleep(0.2)`;
    }, { timeout: 15_000, maxWait: 5_000 });
    const runBoth = async (first: () => Promise<unknown>, second: () => Promise<unknown>) => {
      const t0 = Date.now();
      const f = first();
      await new Promise((r) => setTimeout(r, 120));   // 先启动方先取第一把锁（次方在第二把锁上排队）
      const s = second();
      const results = await Promise.allSettled([f, s]);
      return { statuses: results.map((r) => r.status), ms: Date.now() - t0 };
    };
    try {
      // 正向：A 先启动（项目锁先于余额锁）
      const fwd = await runBoth(txA, txB);
      expect(fwd.statuses).toEqual(['fulfilled', 'fulfilled']);   // 无环：B 等生命周期行而 A 不等 B 任何锁
      expect(fwd.ms).toBeLessThan(5000);
      // 反向：B 先启动（余额锁先于项目锁）——同样两 fulfilled
      const rev = await runBoth(txB, txA);
      expect(rev.statuses).toEqual(['fulfilled', 'fulfilled']);
      expect(rev.ms).toBeLessThan(5000);
    } finally {
      await pa.$disconnect();
      await pb.$disconnect();
    }
  }, 30_000);
});
