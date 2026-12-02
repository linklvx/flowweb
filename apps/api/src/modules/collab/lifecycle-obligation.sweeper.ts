// apps/api/src/modules/collab/lifecycle-obligation.sweeper.ts
// Y1c T22（plan v1.7 Task 22——T26 裁定面落地）：LifecycleObligation 义务队列消费面（#11 定队列
// 的 sweeper——SKIP LOCKED 租约 claim+nextObligationQueueState 单源转移）。
//
// 消费分派（closed——kind 词表单源=lifecycle.ts OBLIGATION_KINDS）：
//  - **FEED_TOMBSTONE → node.deleted feed 事件投递**（RuntimeEvent 写入——客户端清 Runtime Store
//    投影；lifecycleSeq 自 NodeLifecycle 触发 walSeq 对应行取值；同代幂等：去重键
//    (projectId,kind='node.deleted',generation,payload->>'nodeId') 已在档=直达 DONE）。
//  - **NODE_DELETED → 两清扫面**（Y4a T8：VideoProject 级联臂随表整删；plan T26②卡主钉住范围收敛）：
//    ①MediaBinding 漂移检测入队=BindingReconcileService.requestReconcile（只读检测；处置=置 dirty+runner rebuild）；
//    ②ArtifactProjection 投递前拦截=该节点 pending/projecting 行置 orphaned（投递主拦截在
//      deliverArtifact fence——此处收尾在飞行，退款走 poller/R3 既有链非本 sweeper）。
//  - **EXEC_FINALIZE → RefundObligation 收口**（Y1c T23 接线——T22 期留 T23 位）：collect
//    （该节点在飞 RUNNING 意图逐行义务化——unique(intentRowId,execSeq,deleteWalSeq) 同代幂等）+drain（pinned
//    代际命中=FAILED+release 精确逆转 exact reserve 行；迟到旧义务 pinned 对换代行 0 命中=让位
//    零资金动作——spec §6.3 退款 fencing；资金主体=TeamCreditService.collectExecFinalize/
//    drainRefundObligations，本 sweeper 只做义务出队与驱动）。
//
// 转移纪律：claim（PENDING→CLAIMED+租约）→执行→complete（DONE）/fail（attempts+1，≥5→DEAD
// fail-closed 人工面）——nextObligationQueueState 纯函数单源（shared execution-chain.ts §5）。
import { Inject, Injectable, Logger, OnApplicationShutdown, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { nextObligationQueueState, LIFECYCLE_OBLIGATION_LEASE } from '@flowweb/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { RuntimeFeedService } from './runtime-feed.service';
import { BindingReconcileService } from '../media-delivery/binding-reconcile.service';
import { TeamCreditService } from '../team/team-credit.service';   // Y1c T23：EXEC_FINALIZE 退款主体（@Optional——直构测试无资金面）
import { lockProject } from './project-lock';   // Y6 T13-A（spec §3.3.11）：三执行器副作用事务首句项目锁
import { lifecycleObligationSkippedTotal } from './collab-compact.metrics';   // Y6 T13-A（spec §3.3.11 观测）：ACTIVE 跳过计数

/** sweeper tick 周期（义务面=秒级可见性足够——FEED_TOMBSTONE 投递延迟直接关系 UI 删除收敛）。 */
const OBLIGATION_SWEEP_INTERVAL_MS = 3_000;
/** 每轮 claim 批上限。 */
const OBLIGATION_BATCH = 32;
/** claim 租约时长（行级执行为轻量 PG 面——60s 充裕；到期回 PENDING 重派）。 */
const OBLIGATION_LEASE_MS = 60_000;

@Injectable()
export class LifecycleObligationSweeper implements OnApplicationShutdown {
  private readonly logger = new Logger(LifecycleObligationSweeper.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;
  private destroyed = false;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RuntimeFeedService) private readonly feed: RuntimeFeedService,
    /** ①清扫面注入（media-delivery 模块——CollabModule 不 import MediaDeliveryModule=本图结构性
     *  null（@Optional+@Inject 语义：无 provider 即 null）；@Inject 补解析=防联合注解反射 Object
     *  真装配断链族〔T33 双评审普查〕——图内含该模块的形态（worker/全量）解析真值）。 */
    @Optional() @Inject(BindingReconcileService) private readonly reconciler?: BindingReconcileService | null,
    /** Y1c T23：EXEC_FINALIZE 退款主体（team 模块——@Optional 解耦直构测试：无资金面时该 kind
     *  执行 false 转 fail 档重试）。**T33 双评审普查 P1-① 根修**：联合注解反射 Object→真装配恒
     *  undefined=生产退款恒不履行——补 @Inject(token)（TeamModule 在 CollabModule imports 且
     *  exports〔team.module:38〕——本可注入，反射缺陷而已；红锚=collab-di-real-assembly.spec）。 */
    @Optional() @Inject(TeamCreditService) private readonly teamCredit?: TeamCreditService | null,
  ) {}

  onModuleInit(): void {
    const t = setInterval(() => {
      void this.tick().catch((e) => this.logger.warn(`obligation sweep: ${(e as Error).message}`));
    }, OBLIGATION_SWEEP_INTERVAL_MS);
    t.unref?.();
    this.timer = t;
  }

  onApplicationShutdown(): void {
    this.destroyed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 一轮：claim 批（T23 起 EXEC_FINALIZE 入消费域）→逐行执行→complete/fail。 */
  async tick(): Promise<{ claimed: number; done: number; failed: number }> {
    if (this.destroyed || this.busy) return { claimed: 0, done: 0, failed: 0 };
    this.busy = true;
    const summary = { claimed: 0, done: 0, failed: 0 };
    try {
      const rows = await this.claim();
      summary.claimed = rows.length;
      for (const row of rows) {
        const ok = await this.execute(row).catch((e) => {
          this.logger.warn(`[obligation] 执行失败 kind=${row.kind} node=${row.nodeId}: ${(e as Error).message}`);
          return false;
        });
        if (ok) {
          await this.transition(row.id, { type: 'complete' });
          summary.done += 1;
        } else {
          await this.transition(row.id, { type: 'fail' });
          summary.failed += 1;
        }
      }
      return summary;
    } finally {
      this.busy = false;
    }
  }

  /** SKIP LOCKED 租约 claim（PENDING∨〔CLAIMED∧租约过期〕——MaterializeJob/投影 poller 同族纪律）。
   *  T22 收口批 I-5：原谓词只 state='PENDING'（PENDING 行 claimUntilMs 恒 NULL——租约形同虚设；
   *  CLAIMED∧租约过期行崩溃后永久卡死）。修=谓词扩 lease-expired 档+重派按 shared
   *  nextObligationQueueState lease-expired 分支计 attempts（CLAIMED 过期=attempts+1；
   *  ≥maxAttempts=DEAD fail-closed 不再重派）。
   *  Y1c T23：EXEC_FINALIZE 入 claim 域（消费面=collect+drain——T22 期「留 T23」兑现）。 */
  private async claim() {
    const owner = `obligation-${randomUUID().slice(0, 8)}`;
    const untilMs = BigInt(Date.now() + OBLIGATION_LEASE_MS);
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        { id: string; kind: string; projectId: string; nodeId: string; walSeq: bigint; state: string; attempts: number }[]
      >`
        SELECT "id", "kind", "projectId", "nodeId", "walSeq", "state", "attempts" FROM "LifecycleObligation"
        WHERE ("state" = 'PENDING' OR ("state" = 'CLAIMED' AND "claimUntilMs" IS NOT NULL AND "claimUntilMs" < ${Date.now()}::bigint))
          AND "kind" IN ('FEED_TOMBSTONE', 'NODE_DELETED', 'EXEC_FINALIZE')
        ORDER BY "createdAt"
        LIMIT ${OBLIGATION_BATCH}
        FOR UPDATE SKIP LOCKED`;
      if (rows.length === 0) return [] as Array<{ id: string; kind: string; projectId: string; nodeId: string; walSeq: bigint; claimOwner: string }>;
      // I-5：lease-expired 重派结算（shared 单源语义——CLAIMED 过期=attempts+1；≥max → DEAD）
      const expired = rows.filter((r) => r.state === 'CLAIMED');
      const maxAttempts = LIFECYCLE_OBLIGATION_LEASE.maxAttempts;
      const dead = expired.filter((r) => r.attempts + 1 >= maxAttempts);
      const rearm = expired.filter((r) => r.attempts + 1 < maxAttempts);
      const fresh = rows.filter((r) => r.state === 'PENDING');
      if (dead.length > 0) {
        await tx.lifecycleObligation.updateMany({
          where: { id: { in: dead.map((r) => r.id) } },
          data: { state: 'DEAD', attempts: { increment: 1 }, claimOwner: null, claimUntilMs: null },
        });
        for (const r of dead) this.logger.error(`[obligation] 租约过期且 attempts 达上限 DEAD（人工面）id=${r.id} node=${r.nodeId}`);
      }
      const claimable = [...fresh, ...rearm];
      await tx.lifecycleObligation.updateMany({
        where: { id: { in: claimable.map((r) => r.id) } },
        data: {
          state: 'CLAIMED',
          claimOwner: owner,
          claimUntilMs: untilMs,
        },
      });
      // 重派行 attempts+1（lease-expired 计一次尝试——与 fresh 行分语句：PENDING claim 不加 attempts）
      if (rearm.length > 0) {
        await tx.lifecycleObligation.updateMany({
          where: { id: { in: rearm.map((r) => r.id) } },
          data: { attempts: { increment: 1 } },
        });
      }
      return claimable.map((r) => ({ id: r.id, kind: r.kind, projectId: r.projectId, nodeId: r.nodeId, walSeq: r.walSeq, claimOwner: owner }));
    });
  }

  /** 执行器（kind 分派——异常=fail 档交 transition 计 attempts）。projectId 自 claim 行值直用
   *  （I-9：原按 nodeId 全库 findFirst 反查——两项目同 nodeId 时作用于错误项目）。 */
  private async execute(row: { id: string; kind: string; projectId: string; nodeId: string; walSeq: bigint }): Promise<boolean> {
    if (row.kind === 'FEED_TOMBSTONE') return this.executeFeedTombstone(row.projectId, row.nodeId, row.walSeq);
    if (row.kind === 'NODE_DELETED') return this.executeNodeDeletedCleanup(row.projectId, row.nodeId);
    if (row.kind === 'EXEC_FINALIZE') return this.executeExecFinalize(row.projectId, row.nodeId, row.walSeq);
    return false;   // 结构性不可达（claim 已滤 kind）
  }

  /** EXEC_FINALIZE（Y1c T23）：在飞意图义务化（collect）+退款收口（drain）——资金主体=TeamCreditService
   *  （pinned execSeq fencing：命中=FAILED+release 逆转 exact reserve 行/迟到旧义务=让位零资金动作）。
   *  @Optional 缺席（直构测试三参形态）=false 转 fail 档（生产装配恒注入——collab.module imports TeamModule）。
   *  Y6 T13-A（spec §3.3.11 表三 / Ruling 9）：先一把短事务判当前行（lockProject→读→提交），**提交之后**
   *  才进资金面——持锁期间禁调 teamCredit.*（防与「退款等生命周期行」的债权事务成环）。ACTIVE 档只跳
   *  collectExecFinalize；drainRefundObligations 无条件调（队列继续转，A3 判定在资金事务内兜底）。 */
  private async executeExecFinalize(pid: string, nodeId: string, deleteWalSeq: bigint): Promise<boolean> {
    if (!pid) return true;
    if (!this.teamCredit) return false;
    const revived = await this.prisma.$transaction(async (tx) => {
      await lockProject(tx, pid);
      const cur = await tx.nodeLifecycle.findFirst({
        where: { projectId: pid, nodeId, isCurrent: true }, select: { state: true },
      });
      return cur?.state === 'ACTIVE';
    });
    let created = 0;
    if (revived) {
      lifecycleObligationSkippedTotal.inc({ kind: 'EXEC_FINALIZE', reason: 'node-revived' });
    } else {
      created = await this.teamCredit.collectExecFinalize(pid, nodeId, deleteWalSeq);
    }
    const drained = await this.teamCredit.drainRefundObligations();
    this.logger.log(`[obligation] EXEC_FINALIZE node=${nodeId}：collect ${created} 行义务化，drain settled=${drained.settled} collected=${drained.collected}`);
    return true;
  }

  /** FEED_TOMBSTONE：node.deleted 事件投递（幂等：同代同 nodeId 墓碑已在档=true）。
   *  Y6 T13-A（spec §3.3.11 / Ruling 10 / A4）：判定与事件同事务——`appendEventTransaction` 包住
   *  （appendEvent 自开连接看不到本事务未提交的代数，也不能与判定同生共死）；首句 lockProject；
   *  重读当前行 ACTIVE=义务失效（记 DONE 零副作用）；去重带**事务内**读到的 CanvasDoc.generation
   *  （事务持项目锁与恢复换代互斥⇒读到的即提交代；禁事务外预读传参）；notifyProject 在提交后。 */
  private async executeFeedTombstone(pid: string, nodeId: string, walSeq: bigint): Promise<boolean> {
    if (!pid) return true;
    const ok = await this.feed.appendEventTransaction(pid, async (tx, append) => {
      await lockProject(tx, pid);
      const cur = await tx.nodeLifecycle.findFirst({
        where: { projectId: pid, nodeId, isCurrent: true }, select: { state: true },
      });
      if (cur?.state === 'ACTIVE') {
        lifecycleObligationSkippedTotal.inc({ kind: 'FEED_TOMBSTONE', reason: 'node-revived' });
        return true;
      }
      const head = await tx.$queryRaw<{ generation: number }[]>`
        SELECT generation FROM "CanvasDoc" WHERE "projectId" = ${pid}::text`;
      const generation = head[0]?.generation ?? 0;
      const dup = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "RuntimeEvent"
        WHERE "projectId" = ${pid}::text AND "kind" = 'node.deleted'
          AND generation = ${generation}::int
          AND payload->>'nodeId' = ${nodeId}::text
        LIMIT 1`;
      if (dup.length > 0) return true;   // 同代幂等（崩溃窗：事件已落义务未 DONE）
      // lifecycleSeq=触发 walSeq 对应生命周期行（帧↔义务原子——同 walSeq 行必在）
      const lifecycleRow = await tx.nodeLifecycle.findFirst({
        where: { projectId: pid, nodeId, walSeq },
        select: { lifecycleSeq: true },
      });
      await append('node.deleted', () => ({ nodeId, lifecycleSeq: (lifecycleRow?.lifecycleSeq ?? 0n).toString() }));
      return true;
    });
    if (ok) this.feed.notifyProject(pid);   // 提交后通知（事务内禁）
    return ok;
  }

  /** NODE_DELETED 两清扫：MediaBinding 惰性 reconcile 入队+ArtifactProjection 在飞行收尾（Y4a T8：VideoProject 级联臂随表整删）。
   *  Y6 T13-A（spec §3.3.11 表二）：一把事务（首句 lockProject）重读当前行；ACTIVE=义务失效（不入队
   *  reconcile、不打 orphaned）；事务返回枚举，外层映射布尔——ACTIVE 跳过必须 true（false 会被 tick
   *  当失败记 attempts）。 */
  private async executeNodeDeletedCleanup(pid: string, nodeId: string): Promise<boolean> {
    if (!pid) return true;
    const outcome = await this.prisma.$transaction(async (tx) => {
      await lockProject(tx, pid);
      const cur = await tx.nodeLifecycle.findFirst({
        where: { projectId: pid, nodeId, isCurrent: true }, select: { state: true },
      });
      if (cur?.state === 'ACTIVE') {
        lifecycleObligationSkippedTotal.inc({ kind: 'NODE_DELETED', reason: 'node-revived' });
        return 'skip' as const;
      }
      // ②ArtifactProjection 在飞拦截：pending/projecting 行置 orphaned（投递主拦截=fence；退款归
      // poller orphaned 路径/R3 窗⑥——本处只收尾行态，零资金动作）
      await tx.artifactProjection.updateMany({
        where: { projectId: pid, nodeId, state: { in: ['pending', 'projecting'] } },
        data: { state: 'orphaned', lastError: 'node-deleted:obligation-sweep' },
      });
      return 'run' as const;
    });
    // ①MediaBinding 漂移检测入队=BindingReconcile 惰性入队（fire-and-forget——处置=置 dirty+runner rebuild）
    if (outcome === 'run') this.reconciler?.requestReconcile(pid);
    return true;
  }

  /** 状态转移（nextObligationQueueState 单源——CLAIMED 行 claimOwner CAS）。 */
  private async transition(id: string, ev: { type: 'complete' | 'fail' }): Promise<void> {
    const row = await this.prisma.lifecycleObligation.findUnique({ where: { id }, select: { state: true, attempts: true } });
    if (!row) return;
    const next = nextObligationQueueState({ state: row.state as 'PENDING' | 'CLAIMED' | 'DONE' | 'DEAD', attempts: row.attempts }, ev);
    if (next === null) return;
    await this.prisma.lifecycleObligation.updateMany({
      where: { id, state: row.state },
      data: {
        state: next.state,
        attempts: next.attempts,
        ...(next.state === 'CLAIMED' ? { claimOwner: next.claimOwner ?? undefined, claimUntilMs: next.claimUntilMs ?? undefined } : { claimOwner: null, claimUntilMs: null }),
      },
    }).catch((e) => this.logger.warn(`[obligation] 转移失败 id=${id}: ${(e as Error).message}`));
    if (next.state === 'DEAD') {
      this.logger.error(`[obligation] 义务行 DEAD（人工面）id=${id}`);
    }
  }
}
