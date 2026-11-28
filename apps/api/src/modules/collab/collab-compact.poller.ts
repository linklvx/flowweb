// apps/api/src/modules/collab/collab-compact.poller.ts
// Y1c T11（plan Task 11——COLLAB_ROLE worker 调度）：compact 轮询 DB poller（worker 进程）。
// 职责三件（MediaProbePoller/MaterializeJob 同款「OnModuleInit+原生 setInterval unref」形态——
// @Cron 全仓未导入纪律；装配=worker.module 平铺 provider，API 进程不注册〔compact 触发面在 api
// 侧经 maybeCompact 原位承接不断链；本 poller 是「无人断连也收敛」的兜底扫描+启动续跑载体〕）：
//  ①启动续跑：resumePendingPurges——kill 在指针发布后/分批删完成前的清理义务不丢（purgeBelowSeq
//    已随发布事务持久，重启续删；红组②验收锚）；首步=schemaVersion⇒generation 启动断言（M1——
//    worker 启动面 fail-closed，违例拒启周期零 CanvasDoc 触碰）；
//  ②周期扫描：CanvasDoc ∃ 增量行 seq≤pgSeq（可折前缀在场）的 doc → 最小间隔门（import
//    COMPACT_INTERVAL_MS，api 侧 maybeCompact 同源常量）→ 段一/段二 stats 判据（与 maybeCompact
//    同一纯函数，不各抄一份阈值）→ repo.compact（重放+发布+分批删全管线——重放在 worker 进程）；
//  ③观测：tick 结果计数（candidate/compacted/miss/empty/abandoned/skipped-*/stats-error——worker
//    3002 侧可读）；门限判定同发 collab_compact_gate_total（api/worker 两侧对称，spec §0.2-④）。
// Y6 T14（spec §3.1/§3.2）：候选 SQL 加维护关闸+**keyset**（projectId > cursor）——修前无游标时
// 每轮都是字典序最小的 50 个，其余项目永远扫不到；折叠与旧代收敛**各用各的游标**（进程内态，不
// 落库，重启从头扫）。旧代扫描独立于折叠候选（零写入项目本就选不中折叠候选——缺口 A 成因）。
// compact 授权=行锁+generation/pgSeq CAS（不拿租约——本进程零 CollabLease 交互）；并发败者=
// {compacted:false,reason:'miss'} 正常折返（计数不告警）。
import { Inject, Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { Counter, register } from 'prom-client';
import { PrismaService } from '../../prisma/prisma.service';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { COMPACT_INTERVAL_MS } from './collab-persistence.service';
import { decideCompactFoldHead, decideCompactFoldBytes } from './collab-compact-gate';
import { readCompactFoldParams, readCompactPollIntervalMs, readCompactRetentionParams } from './collab-compact.config';
import { collabCompactGateTotal } from './collab-compact.metrics';
import { refreshOpsGateFrozenAgeGauge } from './collab-ops-gate.service';

/** 单 tick 候选上界（长库全扫有界化——剩余下轮续扫；keyset 游标使「剩余」下轮真能扫到）。
 *  **字面量 50**：批大小≠最小间隔≠轮询周期（三者各自语义，spec §3.1）。 */
const COMPACT_POLL_BATCH = 50;

export const compactPollTickTotal = new Counter({
  name: 'collab_compact_poll_tick_total',
  help: 'Y1c T11 compact 轮询 poller tick 计数（result=compacted 发布成功/miss 授权 CAS 败/empty 无前缀/abandoned pendingStructs/gate-frozen OpsGate 门拒〔C2-1〕/candidate 进 compact/error 意外/stats-error 段一/段二查询失败本轮跳过/skipped-interval 最小间隔未到〔不查库〕/skipped-below-threshold 字节门未过/skipped-maintenance 维护关闸跳过——worker 进程触发面）',
  labelNames: ['result'],
  registers: [register],
});

@Injectable()
export class CollabCompactPoller implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(CollabCompactPoller.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  /** 时间门台账（projectId→上次 compact 成功时点——maybeCompact.lastCompactAt 同义；进程内态）。 */
  private readonly lastCompactAt = new Map<string, number>();
  /** 折叠扫描 keyset 游标：本批满 50 ⇒ 批末 projectId；<50 ⇒ null（下轮从头扫）。进程内态。 */
  private foldCursor: string | null = null;
  /** 旧代收敛扫描 keyset 游标：**与折叠游标各用各的**（spec §3.2 扫描公平性——两个扫描互不等饿）。 */
  private oldGenCursor: string | null = null;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CanvasDocUpdateRepository) private readonly repo: CanvasDocUpdateRepository,
  ) {}

  /** 启动续跑先行（清理义务先于新扫描——kill 窗残留即刻收敛），随后武装周期 tick。
   *  M1（T12 双评审）：首步=schemaVersion⇒generation 启动断言（api 面 startCollabAfterLease 同源
   *  fail-closed——worker 进程原本不经断言：poller 是 worker 唯一 CanvasDoc 触碰面）。违例=拒启
   *  poller 周期+ERROR（不阻进程退出——与 api 面 throw=start-failed 语义可不同）+零 CanvasDoc
   *  触碰（resumePurges/compact/tick 武装全不达）。 */
  async onModuleInit(): Promise<void> {
    try {
      await this.repo.assertSchemaGenerationDiscipline();
    } catch (e) {
      this.logger.error(`compact poller 拒启（schemaVersion⇒generation 启动断言违反——零 CanvasDoc 触碰；deploy 纪律=换代或 reset-collab 清行）: ${(e as Error).message}`);
      return;
    }
    try {
      const resumed = await this.repo.resumePurges();
      if (resumed > 0) this.logger.log(`T11 启动续跑：${resumed} doc 的 purgeBelowSeq 清理义务已收敛`);
    } catch (e) {
      // 续跑失败不阻启动（tick 首步兜底重跑——Q-M2 复核 round-2：tick 扫描面只命中「seq≤pgSeq 在场」
      // doc，kill 窗残留行已删+快照已覆盖的纯清理义务不在其列，compact empty 早退于 ④ 不续删）
      this.logger.error(`T11 启动续跑失败（tick 首步兜底）: ${(e as Error).message}`);
    }
    // C2-1：boot 扫行初始化 frozen_age gauge（spec §3 C2——worker 是该 gauge 的确定性维护面：
    // boot 一次+每 tick 聚合刷新；gauge 在 3002 可服务前落定=巡检零假窗，C3 worker boot 先例同族）
    await refreshOpsGateFrozenAgeGauge(this.prisma);
    // Y6 T15（spec §3.2 :429「启动日志打印生效值」/§4 用例 8）：快照保留 K/N 生效值启动日志——越界
    // 钳制不拒启（K/N 是运维旋钮非契约），故必须把**钳制后的实际生效值**打到启动日志：运维设
    // COLLAB_COMPACT_SNAPSHOT_KEEP=1 时不会被静默吞成 2。本处读一次（poller=worker 确定性维护面，
    // 与 frozen_age gauge 同族 boot 点）；`pruneSnapshots` 内仍按调用期惰性读一次（运行期可调），
    // 不在此另建第二套读面。
    const retention = readCompactRetentionParams();
    this.logger.log(`快照保留生效值 keep=${retention.keep} oldGenerations=${retention.oldGenerations}（越界已钳制 K∈[2,10]/N∈[1,10]——COLLAB_COMPACT_SNAPSHOT_KEEP / COLLAB_COMPACT_SNAPSHOT_OLD_GENERATIONS）`);
    this.timer = setInterval(() => { void this.tick(); }, readCompactPollIntervalMs());   // Y6 T14：周期读面归 config 单点（原裸 env 读退役）
    this.timer.unref?.();
  }

  onApplicationShutdown(): void {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  /** 周期 tick：扫描可折前缀在场的 doc → 门限判据 → compact 全管线；随后旧代快照收敛扫描。
   *  单飞互斥（重放吃内存——防 tick 叠跑）。
   *  首步=清理义务兜底续跑（Q-M2 复核 round-2：boot resumePurges 单项目抛错即中断全部续跑〔无
   *  per-project try/catch〕，且 compact empty 分支早退于 ④——义务只能等重启；tick 首步重跑使
   *  purgeBelowSeq 持久义务的最长滞留=一个 tick 周期。失败仅 WARN 不阻 compact 主面）。
   *  Y6 T14 门限判据与 maybeCompact **同一组纯函数**：早退计 skipped-interval/gate{interval}（不查
   *  库）→ 段一 → 维护关闸 → 行数/行龄 → need 时段二 → 字节；stats-error 只跳本候选（不写台账，
   *  下轮立即重试）。 */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      try {
        await this.repo.resumePurges();
      } catch (e) {
        this.logger.warn(`T11 tick 清理义务续跑失败（义务由 purgeBelowSeq 持久承载——下轮 tick 再试）: ${(e as Error).message}`);
      }
      // C2-1：frozen_age gauge 每 tick 聚合刷新（冻结年龄随时间增长——观察面由本 tick 确定性推进；
      // 永不 throw：观测面 best-effort，失败保持最后值下轮重试）
      await refreshOpsGateFrozenAgeGauge(this.prisma);
      // —— 折叠候选扫描（spec §3.1 原文 SQL：维护关闸 + keyset）——
      const foldAfter = this.foldCursor ?? '';
      const candidates = await this.prisma.$queryRaw<{ projectId: string }[]>`
        SELECT d."projectId" FROM "CanvasDoc" d
        WHERE d."projectId" > ${foldAfter}::text AND d."maintenanceId" IS NULL
          AND EXISTS (
            SELECT 1 FROM "CanvasDocUpdate" u
            WHERE u."projectId" = d."projectId" AND u.generation = d.generation AND u.seq <= d."pgSeq"
            LIMIT 1
          )
        ORDER BY d."projectId" ASC LIMIT ${COMPACT_POLL_BATCH}`;
      for (const c of candidates) {
        const last = this.lastCompactAt.get(c.projectId);
        const now = Date.now();
        // 最小间隔早退**在查库之前**（spec §0.4-9：计 interval、段一零调用）
        if (last !== undefined && now - last < COMPACT_INTERVAL_MS) {
          compactPollTickTotal.inc({ result: 'skipped-interval' });
          collabCompactGateTotal.inc({ result: 'interval' });
          continue;
        }
        let goReason: 'rows' | 'age' | 'bytes';
        try {
          const head = await this.repo.readCompactFoldHead(c.projectId);
          if (head === null) continue;   // 无 CanvasDoc 行（懒建档档）——静默跳过，不计 stats-error（Ruling 13）
          if (head.maintenanceId !== null) {
            compactPollTickTotal.inc({ result: 'skipped-maintenance' });
            collabCompactGateTotal.inc({ result: 'maintenance' });
            continue;
          }
          const p = { minIntervalMs: COMPACT_INTERVAL_MS, ...readCompactFoldParams() };   // 最小间隔单源=import 常量
          const decision = decideCompactFoldHead(head, last, now, p);
          if ('go' in decision && decision.go) {
            goReason = decision.reason;
          } else if ('need' in decision) {
            const pendingBytes = await this.repo.readCompactFoldBytes(c.projectId, head.generation, head.stateSeq);
            const bytes = decideCompactFoldBytes(pendingBytes, head.baseBytes, p);
            if (!bytes.go) {
              compactPollTickTotal.inc({ result: 'skipped-below-threshold' });
              collabCompactGateTotal.inc({ result: 'below-threshold' });
              continue;
            }
            goReason = 'bytes';
          } else {
            compactPollTickTotal.inc({ result: 'skipped-interval' });
            collabCompactGateTotal.inc({ result: 'interval' });
            continue;
          }
          collabCompactGateTotal.inc({ result: goReason });
          compactPollTickTotal.inc({ result: 'candidate' });
        } catch (e) {
          // 段一/段二失败：本轮不折、台账不动（下一轮立即重试——stats-error 轮次不落 60s 静默窗）
          compactPollTickTotal.inc({ result: 'stats-error' });
          collabCompactGateTotal.inc({ result: 'stats-error' });
          this.logger.warn(`compact poll stats 读取失败（本轮跳过）for ${c.projectId}: ${(e as Error).message}`);
          continue;
        }
        try {
          const r = await this.repo.compact(c.projectId);
          if (r.compacted) {
            this.lastCompactAt.set(c.projectId, Date.now());   // 仅成功开新窗（maybeCompact 同义：miss/empty/abandoned 不开）
            compactPollTickTotal.inc({ result: 'compacted' });
          } else {
            compactPollTickTotal.inc({ result: r.reason ?? 'empty' });
          }
        } catch (e) {
          compactPollTickTotal.inc({ result: 'error' });
          this.logger.warn(`compact poll failed for ${c.projectId}: ${(e as Error).message}`);
        }
      }
      // 游标：本批满=批末 projectId；<批=null（下轮从头扫——全库一圈上界=ceil(候选/50)×周期）
      this.foldCursor = candidates.length === COMPACT_POLL_BATCH ? candidates[candidates.length - 1]!.projectId : null;
      // —— 旧代快照收敛扫描（spec §3.2 原文 SQL：独立于折叠候选——零写入项目本来选不中折叠候选）——
      const oldGenAfter = this.oldGenCursor ?? '';
      const oldGenDocs = await this.prisma.$queryRaw<{ projectId: string; generation: number; currentSnapshotRev: bigint }[]>`
        SELECT d."projectId", d.generation, d."currentSnapshotRev" FROM "CanvasDoc" d
        WHERE d."projectId" > ${oldGenAfter}::text AND d."maintenanceId" IS NULL
          AND EXISTS (
            SELECT 1 FROM "CanvasDocSnapshot" s
            WHERE s."projectId" = d."projectId" AND s.generation < d.generation
          )
        ORDER BY d."projectId" ASC LIMIT ${COMPACT_POLL_BATCH}`;
      for (const row of oldGenDocs) {
        // Ruling I：单项目失败不中止扫描（WARN 留痕；收敛是幂等的——下轮/重启兜底）
        try {
          await this.repo.pruneSnapshots(row.projectId, row.generation, BigInt(row.currentSnapshotRev));
        } catch (e) {
          this.logger.warn(`旧代快照收敛失败 for ${row.projectId}: ${(e as Error).message}`);
        }
      }
      this.oldGenCursor = oldGenDocs.length === COMPACT_POLL_BATCH ? oldGenDocs[oldGenDocs.length - 1]!.projectId : null;
    } catch (e) {
      compactPollTickTotal.inc({ result: 'error' });
      this.logger.error(`compact poll scan failed: ${(e as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
