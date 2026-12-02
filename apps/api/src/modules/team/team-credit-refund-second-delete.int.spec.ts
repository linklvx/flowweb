// apps/api/src/modules/team/team-credit-refund-second-delete.int.spec.ts —— A3 义务代插槽红测（Task 1）
// 本批缺陷：RefundObligation 唯一键 (intentRowId, execSeq)——节点「删除→恢复→再删除」时，
// 第二轮 collectExecFinalize 的 createMany(skipDuplicates) 命中旧键插入 0 行，冻结永远拿不到释放。
// 修复（后续任务）：唯一键扩成 (intentRowId, execSeq, deleteWalSeq)，deleteWalSeq=产生义务的那次
// NODE_DELETED 的 walSeq（义务代）。
//
// 本文件红相记录（Task 1 对着未改实现写）：所有 collectExecFinalize 调用两参；读 deleteWalSeq 处用
// `as unknown as { deleteWalSeq?: bigint }` cast——旧实现读到 undefined ⇒ 断言红而非编译红。
// Task 4 已同步：调用全部三参、cast 改直读（用例 1/4 第一代 A、第二代 B；用例 2/3 同代 B）。
// 五例（旧实现下预期红相）：
//  1 恢复→再删除：第一次 drain 收第一代 SETTLED 且零资金动作（绿）；第二轮 collect 返回 0（红）。
//  2 同代幂等：两次 collect ⇒ 1/0、恰 1 行（绿——旧实现本来就同代幂等）。
//  3 两节点同 deleteWalSeq：各 collect 各 1 行、共 2 行（绿——旧键下退化为「两节点各 collect 一次」）。
//  4 只退一次：第二轮 collect 返回 0、只有一行义务 ⇒「两行都 PENDING」前置断言即失败（红）。
//  5 走清扫器（生产路径）：RefundObligation.deleteWalSeq 为 undefined（红）。
//
// 夹具纪律：所有义务行显式钉 createdAt 早值——drainRefundObligations 是全局 batch=50、createdAt asc
// 扫描；LifecycleObligation 的 claim 是全局 ORDER BY createdAt LIMIT 32——义务行同样要钉，否则共享
// dev 库里的他行会插批，红相会变成「没跑到」而不是「传错值」。
// 运行：cd apps/api && DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" \
//   pnpm exec vitest run -c vitest.int.config.ts src/modules/team/team-credit-refund-second-delete.int.spec.ts
// 前提：真 PG（dev 库）；无 DATABASE_URL 整档 skip；用例自带独立团队，afterAll 精确清理零残留。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { RuntimeFeedService } from '../collab/runtime-feed.service';
import { LifecycleObligationSweeper } from '../collab/lifecycle-obligation.sweeper';
import { TeamCreditService } from './team-credit.service';
import { CreditLedgerService } from './credit-ledger.service';
import { createIntentFixture, ledgerWipe, deleteTeamsWithPass } from '../../test-utils/intent-fixture';

const hasDb = !!process.env.DATABASE_URL;
const prisma = new PrismaClient();
const ledger = new CreditLedgerService(prisma as unknown as PrismaService);
const teamCredit = new TeamCreditService(prisma as unknown as PrismaService, ledger);
const feed = new RuntimeFeedService(prisma as unknown as PrismaService);
// 用例 5 装配与 collab/lifecycle-obligation-revived.int.spec.ts:34-36 一致（第三参 reconciler 不注入）
const sweeper = new LifecycleObligationSweeper(prisma as unknown as PrismaService, feed, null, teamCredit);

const stamp = Date.now();
const PID = `int-a3sd-${stamp}`;
const UID = `int-a3sd-owner-${stamp}`;
let TID = '';

/** 第一代删除帧 walSeq（= 修复后 deleteWalSeq A 的来源）与再删除帧 B；B > A，均非零。 */
const A = 11n;
const B = 12n;
/** 两代义务的 createdAt（drain 全局 createdAt asc 取批——第一代必早于第二代）。 */
const DATE_1 = new Date('2020-01-01T00:00:00Z');
const DATE_2 = new Date('2020-01-01T00:00:01Z');

(hasDb ? describe : describe.skip)('A3 义务代插槽：RefundObligation 唯一键扩 deleteWalSeq（真 PG 五例）', () => {
  /** 本套件铸造的意图行 id（RefundObligation 按 intentRowId in 列表精确清理）。 */
  const createdIntentRowIds: string[] = [];

  beforeAll(async () => {
    await prisma.user.upsert({
      where: { id: UID },
      create: { id: UID, name: 'int-a3sd-owner', email: `${UID}@test.local`, emailVerified: false },
      update: {},
    });
    const team = await prisma.team.create({ data: { name: 'int-a3sd-team', ownerId: UID } });
    TID = team.id;
    await prisma.teamMember.create({ data: { teamId: TID, userId: UID, role: 'OWNER' } });
    await ledger.runInTx((tx) => ledger.ensureBalance(tx, TID));
    await ledger.runInTx((tx) => ledger.mutate(tx, {
      teamId: TID, operatorUserId: UID, type: 'register_grant', creditType: 'regular',
      balanceDelta: 100, frozenDelta: 0, referenceId: `it-a3sd-fund-${stamp}`,
    }));
    await prisma.canvasProject.create({ data: { id: PID, name: PID, teamId: TID, userId: UID } });
  }, 30_000);

  afterAll(async () => {
    // 测试卫生（共享 dev 库零残留）：义务/生命周期义务/意图/生命周期/项目逐表精确清理
    await prisma.refundObligation.deleteMany({ where: { intentRowId: { in: createdIntentRowIds } } });
    await prisma.lifecycleObligation.deleteMany({ where: { projectId: PID } });
    await prisma.generationIntent.deleteMany({ where: { projectId: PID } });
    await prisma.nodeLifecycle.deleteMany({ where: { projectId: PID } });
    await prisma.canvasProject.deleteMany({ where: { id: PID } });
    await ledgerWipe(ledger, { teamId: TID });
    await deleteTeamsWithPass(prisma as unknown as PrismaService, [TID]);
    await prisma.user.deleteMany({ where: { id: UID } });
    await prisma.$disconnect();
  }, 30_000);

  /** 铸造 RUNNING 意图并 reserve（冻结在案——release 断言以台账行为准）。 */
  async function makeReservedIntent(nodeId: string) {
    const row = await createIntentFixture(prisma as unknown as PrismaService, {
      projectId: PID, nodeId, userId: UID, teamId: TID, intentId: `i-${randomUUID()}`,
      kind: 'text', paramsHash: `h-${randomUUID()}`, creditCost: 5,
    });
    createdIntentRowIds.push(row.id);
    const r = await teamCredit.reserve(UID, { intentRowId: row.id, execSeq: row.execSeq });
    if (!r.success) throw new Error(`reserve 失败：${r.reason}`);
    return row;
  }

  /** 单条当前行布景（state=DELETED，walSeq=该次删除帧）。 */
  async function seedDeleted(nodeId: string, walSeq: bigint, lifecycleSeq = 1n): Promise<void> {
    await prisma.nodeLifecycle.create({ data: {
      projectId: PID, nodeId, lifecycleSeq, isCurrent: true, state: 'DELETED', walSeq,
    } });
  }

  /** 翻转当前行（与恢复/撤销同形：旧行 isCurrent=false + 新行）；lifecycleSeq 每翻一行 +1。 */
  async function flipCurrent(nodeId: string, state: 'ACTIVE' | 'DELETED', lifecycleSeq: bigint, walSeq: bigint): Promise<void> {
    await prisma.nodeLifecycle.updateMany({
      where: { projectId: PID, nodeId, isCurrent: true }, data: { isCurrent: false },
    });
    await prisma.nodeLifecycle.create({ data: {
      projectId: PID, nodeId, lifecycleSeq, isCurrent: true, state, walSeq,
    } });
  }

  const releaseCountOf = (intentRowId: string) => prisma.teamCreditTransaction.count({
    where: { teamId: TID, referenceId: `intent:${intentRowId}`, type: 'release' },
  });

  const frozenDeltaSumOf = async (intentRowId: string): Promise<number> => {
    const agg = await prisma.teamCreditTransaction.aggregate({
      _sum: { frozenDelta: true },
      where: { teamId: TID, referenceId: `intent:${intentRowId}` },
    });
    return Number(agg._sum.frozenDelta ?? 0);
  };

  /** collect 产出的义务行缺省走 DB now()——钉早值保证全局 drain（createdAt asc, batch 50）必入批且序确定。 */
  async function pinCreatedAt(obligationId: string, at: Date): Promise<void> {
    await prisma.refundObligation.update({ where: { id: obligationId }, data: { createdAt: at } });
  }

  // ── 用例 1：恢复→再删除，第二代义务能建出并收口 ──
  it('用例 1：恢复→再删除——第一代 SETTLED 零资金动作；第二轮 collect 返回 1 并最终收口', async () => {
    const nodeId = 'n1';
    await seedDeleted(nodeId, A, 1n);
    const gi = await makeReservedIntent(nodeId);
    // 第一代 PENDING 义务（deleteWalSeq=A 的语义来源=初始 DELETED 帧）
    const gen1 = await prisma.refundObligation.create({
      data: {
        intentRowId: gi.id, execSeq: gi.execSeq, deleteWalSeq: A, reversesId: `intent:${gi.id}`, creditAmount: 5,
        state: 'PENDING', createdAt: DATE_1,
      },
    });

    // 步骤 ①：翻 ACTIVE（旧行 isCurrent=false + 新 ACTIVE 行）→ drain——当前行 ACTIVE ⇒ 零资金动作结清
    await flipCurrent(nodeId, 'ACTIVE', 2n, 0n);
    await teamCredit.drainRefundObligations();

    // 断言 1-3（第二次 collect 之前）：槽位确实被烧掉；A3 只跳过这一笔；第一代零资金动作
    expect((await prisma.refundObligation.findUniqueOrThrow({ where: { id: gen1.id } })).state).toBe('SETTLED');
    expect((await prisma.generationIntent.findUniqueOrThrow({ where: { id: gi.id } })).status).toBe('RUNNING');
    expect(await releaseCountOf(gi.id)).toBe(0);

    // 步骤 ②：翻回 DELETED（新帧 walSeq=B，B > A）→ collect 第三参传 B
    await flipCurrent(nodeId, 'DELETED', 3n, B);
    const created = await teamCredit.collectExecFinalize(PID, nodeId, B);
    // 红点（旧键）：unique(intentRowId,execSeq) 命中第一代 ⇒ skipDuplicates 插 0 行
    expect(created).toBe(1);
    expect(await prisma.refundObligation.count({ where: { intentRowId: gi.id } })).toBe(2);
    const gen2 = await prisma.refundObligation.findFirstOrThrow({
      where: { intentRowId: gi.id, id: { not: gen1.id } },
    });
    expect(gen2.deleteWalSeq).toBe(B);
    expect(gen2.state).toBe('PENDING');
    // SETTLED 不重新武装：第二轮 collect 不得把第一代义务打回 PENDING
    expect((await prisma.refundObligation.findUniqueOrThrow({ where: { id: gen1.id } })).state).toBe('SETTLED');
    await pinCreatedAt(gen2.id, DATE_2);

    // 步骤 ③：最终 drain——第二代收口（FAILED + release 恰一条；该 referenceId 上 frozenDelta 归零）
    await teamCredit.drainRefundObligations();
    expect((await prisma.refundObligation.findUniqueOrThrow({ where: { id: gen2.id } })).state).toBe('SETTLED');
    expect((await prisma.generationIntent.findUniqueOrThrow({ where: { id: gi.id } })).status).toBe('FAILED');
    expect(await releaseCountOf(gi.id)).toBe(1);
    expect(await frozenDeltaSumOf(gi.id)).toBe(0);
  }, 30_000);

  // ── 用例 2：同一代重复 collect 仍幂等 ──
  it('用例 2：同代重复 collect 幂等——第一次 1、第二次 0、该 intent 恰 1 行', async () => {
    const nodeId = 'n2';
    await seedDeleted(nodeId, B, 1n);
    const gi = await makeReservedIntent(nodeId);

    // 两次调用用同一 deleteWalSeq B
    expect(await teamCredit.collectExecFinalize(PID, nodeId, B)).toBe(1);
    expect(await teamCredit.collectExecFinalize(PID, nodeId, B)).toBe(0);
    expect(await prisma.refundObligation.count({ where: { intentRowId: gi.id } })).toBe(1);
    const ob = await prisma.refundObligation.findFirstOrThrow({ where: { intentRowId: gi.id } });
    await pinCreatedAt(ob.id, DATE_1);
  }, 30_000);

  // ── 用例 3（负控）：同 deleteWalSeq、两节点、各一条 RUNNING ⇒ 各一行 ──
  it('用例 3：同 deleteWalSeq 两节点各 collect 各一行（负控：键非 deleteWalSeq 独占）', async () => {
    const nodeA = 'n3a';
    const nodeB = 'n3b';
    await seedDeleted(nodeA, B, 1n);
    await seedDeleted(nodeB, B, 1n);
    const giA = await makeReservedIntent(nodeA);
    const giB = await makeReservedIntent(nodeB);

    // 两节点的 collect 用同一 deleteWalSeq B
    expect(await teamCredit.collectExecFinalize(PID, nodeA, B)).toBe(1);
    expect(await teamCredit.collectExecFinalize(PID, nodeB, B)).toBe(1);
    expect(await prisma.refundObligation.count({ where: { intentRowId: giA.id } })).toBe(1);
    expect(await prisma.refundObligation.count({ where: { intentRowId: giB.id } })).toBe(1);
    expect(await prisma.refundObligation.count({
      where: { intentRowId: { in: [giA.id, giB.id] } },
    })).toBe(2);
    const rows = await prisma.refundObligation.findMany({
      where: { intentRowId: { in: [giA.id, giB.id] } }, select: { id: true },
    });
    for (const r of rows) await pinCreatedAt(r.id, DATE_1);
  }, 30_000);

  // ── 用例 4（「只退一次」）：两代同时 PENDING，一次 drain 只能动一笔钱 ──
  it('用例 4：两代同 PENDING，一次 drain 只退一次钱', async () => {
    const nodeId = 'n4';
    await seedDeleted(nodeId, A, 1n);
    const gi = await makeReservedIntent(nodeId);

    // collect(A) 不 drain
    expect(await teamCredit.collectExecFinalize(PID, nodeId, A)).toBe(1);
    const gen1 = await prisma.refundObligation.findFirstOrThrow({ where: { intentRowId: gi.id } });
    await pinCreatedAt(gen1.id, DATE_1);

    // 恢复 → 再删除（新帧 walSeq=B）→ collect(B)
    await flipCurrent(nodeId, 'ACTIVE', 2n, 0n);
    await flipCurrent(nodeId, 'DELETED', 3n, B);
    await teamCredit.collectExecFinalize(PID, nodeId, B);

    // drain 之前：两代都 PENDING（旧实现第二轮插 0 行，只有一行义务——红点在下一行）
    const beforeDrain = await prisma.refundObligation.findMany({
      where: { intentRowId: gi.id }, orderBy: { createdAt: 'asc' },
    });
    expect(beforeDrain).toHaveLength(2);
    expect(beforeDrain.every((r) => r.state === 'PENDING')).toBe(true);
    const gen2 = beforeDrain[1]!;
    await pinCreatedAt(gen2.id, DATE_2);

    // 只 drain 一次：第一代 CAS 命中 ⇒ FAILED+release；第二代撞 CAS 0 命中 ⇒ 让位零资金 SETTLED
    await teamCredit.drainRefundObligations();
    expect(await releaseCountOf(gi.id)).toBe(1);
    expect(await frozenDeltaSumOf(gi.id)).toBe(0);
    expect((await prisma.generationIntent.findUniqueOrThrow({ where: { id: gi.id } })).status).toBe('FAILED');
    const afterDrain = await prisma.refundObligation.findMany({ where: { intentRowId: gi.id } });
    expect(afterDrain).toHaveLength(2);
    expect(afterDrain.every((r) => r.state === 'SETTLED')).toBe(true);
  }, 30_000);

  // ── 用例 5（生产路径）：走清扫器，RefundObligation 携带义务自己的 walSeq ──
  it('用例 5：走清扫器——RefundObligation.deleteWalSeq 等于义务自身 walSeq（7n）', async () => {
    const nodeId = 'n5';
    // 节点当前行 walSeq 故意与义务 walSeq 不同（9n≠7n）：读节点行而非 row.walSeq 的实现必红
    await seedDeleted(nodeId, 9n, 1n);
    const gi = await makeReservedIntent(nodeId);
    await prisma.lifecycleObligation.create({
      data: {
        projectId: PID, nodeId, kind: 'EXEC_FINALIZE', walSeq: 7n, state: 'PENDING',
        // claim() 全局 ORDER BY createdAt LIMIT 32——不钉可能 claim 不到（红相会变成「没跑到」）
        createdAt: DATE_1,
      },
    });

    await sweeper.tick();

    // 布景守卫：义务确实被 claim 并消费（否则后面的红相不是「传错值」）
    const lo = await prisma.lifecycleObligation.findFirstOrThrow({
      where: { projectId: PID, nodeId, kind: 'EXEC_FINALIZE', walSeq: 7n },
    });
    expect(lo.state).toBe('DONE');

    // 意图确实被义务化；该义务行携带产生它的那次删除的 walSeq
    const ob = await prisma.refundObligation.findFirstOrThrow({ where: { intentRowId: gi.id } });
    expect(ob.deleteWalSeq).toBe(7n);
  }, 30_000);
});
