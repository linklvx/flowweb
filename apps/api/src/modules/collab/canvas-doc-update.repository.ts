import { Injectable, Inject, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import * as Y from 'yjs';
import { CANVAS_DOC_SCHEMA_VERSION, canonicalUpdateHashPayload } from '@flowweb/shared';
import { createCanvasDoc, hasPendingStructs } from './canvas-doc.factory';
import { projectDocName } from './doc-name.util';
import { fenceProject, lockProject } from './project-lock';
import { readOpsGateCompact, checkOpsGateCompactForShare, type OpsGateCompactReject } from './collab-ops-gate.service';
import type { CompactFoldHead } from './collab-compact-gate';   // Y6 T4：段一出参形状（T3 纯函数入参单源）
import { readCompactRetentionParams } from './collab-compact.config';   // Y6 T15：快照保留 K/N 读面单点（§3.2）
import { collabSnapshotPruneDeletedTotal, collabGcShellRebuildCandidateTotal, yjsGcShellBytesGauge, isGcShellCandidate, yjsSnapshotBytesPerLiveNode } from './collab-compact.metrics';   // Y6 T15：剪枝实删观测面（scope 三值）；Y6 T18：GC 壳候选判据+两指标（compact 成功返回前发）；Y6 T19：每活节点快照字节 histogram（同发点）
import { compactGateSkipTotal } from './collab-ops-gate.metrics';
import { deletionBarrierAppendRejectedTotal } from './deletion-barrier.metrics';   // 卡② K7：ACTIVE 窗拒绝计数（:271 唯一拒绝点）
import { PrismaService } from '../../prisma/prisma.service';
import { captureCollabException } from '../../utils/sentry-scrub';
import {
  docCompactionDuration,
  docSnapshotBytes,
  walSeqResetTripwireTotal,
  yjsCompactAbandonedTotal,
  yjsCompactPurgeDeferredTotal,
  yjsHydrationHugeRowTotal,
  yjsSnapshotReadTotal,
  yjsStoreCompactFailureTotal,
} from './store.metrics';
import { observeMediaBindingGap, mediaBindingWatermarkLag } from './media-binding.metrics';   // C3a-8：gap_seq/watermark_lag 观测点

/** T18（Y1b T2）：一致读行形状（readConsistent 单源——装载/快照两出口共用）。
 *  Y1c T11（快照权威切换）：state/stateSeq 改源自 CanvasDocSnapshot（按 CanvasDoc.currentSnapshotRev
 *  指针行——非 CanvasDoc 旧列，旧列随本卡退役）；updates=增量尾（CanvasDocUpdate seq>stateSeq）。
 *  schemaVersion=CanvasDoc PG 列（版本门唯一判据；null=行缺失——懒建档，装载门放行）。
 *  state=null 两形态：CanvasDoc 行缺失（懒建档——全量行重放）∨ 指针行缺失（结构性不发生——
 *  genesis/发布/换代三写点与指针同事务；防御性折空尾全量重放，内容安全）。 */
export interface HydrationRow {
  state: Buffer | null;
  updates: Buffer[];
  stateSeq: bigint;
  generation?: number;
  schemaVersion?: number | null;
  /** C1①（T11 双评审）：CanvasDoc.pgSeq 随行（walSeq 计数器 PG 真值播种消费面——loadDocument 缝
   *  转发 spool.seedWalSeqFromPg；行缺失=null=懒建档无需播种）。 */
  pgSeq?: bigint | null;
  /** Y1c T19：公开快照缓存键轨 (pid,g,snapshotRev) 的 rev 维（CanvasDoc.currentSnapshotRev 随行——
   *  行缺失=null=懒建档）。 */
  currentSnapshotRev?: bigint | null;
  /** C3a-6（spec §3.2-3 恢复四路 boot 腿）：binding 水位两列随行（loadDocument 装载缝 boot 判定
   *  `replayed>0 ∨ mediaBindingSeq<pgSeq ∨ dirty` 消费——同一行读零额外 IO；行缺失=null=懒建档）。 */
  mediaBindingSeq?: bigint | null;
  bindingsDirty?: boolean | null;
}

/** C3-1（plan Task C3-1——doc-append-gap-alert）：append 审计违例行（SQL UNION 投影——列名随 SQL
 *  snake_case）：kind=a-density（行内密度）/b-link（行间衔接断点缺侧表覆盖）/c-head/c-tail（边界两端
 *  缺侧表覆盖）——c-* 越界形态（号位越过水位，区间空无豁免面）missing_count/sample 全 null。
 *  契约 10 形态注记：本类型与方法居 repository（快照水位 token 唯一生产容许域——worker 等 collab 外零引用；
 *  SQL 投影别名 snapshotFloor 即为此形态——消费面不触源列名）。
 *  M-2 单源对齐：语义与 test-utils/append-audit JS 夹面一致——c31 int 夹具双跑两版对拍钉死。 */
export interface AppendAuditViolation {
  projectId: string;
  generation: number;
  /** 指针快照水位（SQL 别名 snapshotFloor——worker 消费面契约 10 零 token 形态） */
  snapshotFloor: bigint;
  pgSeq: bigint;
  kind: 'a-density' | 'b-link' | 'c-head' | 'c-tail';
  row_seq: bigint | null;
  missing_count: bigint | null;
  missing_sample: readonly bigint[] | null;
  note: string;
}


@Injectable()
export class CanvasDocUpdateRepository {
  private readonly logger = new Logger(CanvasDocUpdateRepository.name);

  // 显式 @Inject：vitest esbuild 不生成设计时类型元数据（同 collab-document.service 模式）
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /** 契约 16（v2.5）：唯一写者=CollabLeaseService（获取/失守/释放时调用）；owner=null ⇒
   *  append 断言恒不通过=天然 fail-closed（P7：null 显式 throw——"lease service 从未注入"
   *  是排序/配置 bug，伪装 fenced 会误导自隔离方向）。禁逐调用点传参（漏传=静默破防）。
   *  Y1c T11：compact 授权换轴（行锁+generation/pgSeq CAS）——**不再读本值**（与写入方 lease
   *  正交：worker 进程无租约照常 compact）；本值辖 append 族（appendBatch/懒建档/adopt）。 */
  private leaseOwner: string | null = null;
  setLeaseOwner(owner: string | null): void { this.leaseOwner = owner; }

  /** P23/V26 锁键单源：**T27 收尾 I-3' 起两消费方**——vacuumReplace（T12 状态机化收口锚）+appendBatch
   *  （Y1c T27 收尾微批恢复锁先行——见 appendBatch 事务首语句论证；跨进程同键消费=scripts/
   *  collab-renumber-layer.mjs〔离线 CLI——api 停写前提下与 vacuumReplace 互斥保险〕）。
   *  C1-0：private lockProject 抽出 collab/project-lock.ts 单源（键字节不变——本 repo 改 import），
   *  guarded 写锁门禁/锁序文档随迁。 */

  /** T9：批 updateHash 单源（=有序 frameHash 列表 SHA-256——非 merged update 字节；重试/重组批幂等键）。
   *  actor drain 批/维护单帧/回灌行共用（禁第二份实现）。
   *  **T21 R2 双 preimage 退役（T12 评审移交「T21 审计/T32 核验」）**：本方法=唯一哈希入口，
   *  canonical 形态**委托 shared canonicalUpdateHashPayload**（system-history.ts T5b 冻结——
   *  JSON.stringify(有序 hex 列表)）→sha256hex。取舍论证：①JSON canonical 形态=T5b 冻结契约文本
   *  原意（「sha256hex 调用点归 api 侧消费」即本委托形态），payload 可打印可审计（排障直读批内帧序）；
   *  ②raw bytes 传递链（frameHash 在 api 侧是 Uint8Array）在**唯一入口处**一次 hex 化（≤512 帧×64
   *  字符——微不足道）；③开发期无兼容包袱：DB 既有 dev 行 hash 值随之更换（旧 raw-concat 值作废，
   *  不留兼容层）。raw-bytes concat 旧 preimage 就地退役（禁复活——canvas-doc-update.repository.spec
   *  T21 R2 用例锁「同输入同哈希≡shared canonical」）。 */
  static batchUpdateHash(frameHashes: ReadonlyArray<Uint8Array>): string {
    return createHash('sha256')
      .update(canonicalUpdateHashPayload(frameHashes.map((h) => Buffer.from(h).toString('hex'))))
      .digest('hex');
  }

  /** T9：单帧行构造便捷面（frameHash 由调用方算好——spool/actor 共用 walSeq 口径）。 */
  static singleFrameRow(input: { generation: number; walSeq: bigint; frameHash: Uint8Array; update: Uint8Array; actorRanges?: unknown }) {
    return {
      generation: input.generation,
      firstWalSeq: input.walSeq,
      lastWalSeq: input.walSeq,
      frameCount: 1,
      updateHash: CanvasDocUpdateRepository.batchUpdateHash([input.frameHash]),
      update: input.update,
      ...(input.actorRanges !== undefined ? { actorRanges: input.actorRanges } : {}),
    };
  }

  /** Y0a-3 T3 fence 下沉：单语句原子 append（取号+插入同一语句——消灭两语句间进程死窗口）+
   *  owner-only 写断言（SV1：WHERE EXISTS CollabLease owner——去 TTL，TTL 不参与正确性判定）+
   *  与 compact 同 key advisory lock（SV3：seq 序≡提交序，stateSeq 保持可信水位）。
   *  返回契约（spec v2.5 契约 15）：AppendResult 判别类型——fenced=0 行**不抛异常**，调用方
   *  禁以"未抛错"判成功。0 行时二次查区分（v2.5 消静默）：行在=真 fenced；行被删=leaseRowMissing
   *  throw（配置错误，重试无用——gateway 落 spool 不排梯 SV13）。 */
  /** Y1c T9 批行（新表形态——Controller 裁定 1：actor drain 批同事务多行 append；T10 精化 applied-driven
   *  连续批+水位 CAS）：行 seq=WAL 帧序号（firstWalSeq..lastWalSeq 单调）；ON CONFLICT DO NOTHING
   *  （无目标谓词=覆盖 PK+updateHash 双唯一）——updateHash=有序 frameHash 列表 SHA-256（重试/重组批幂等）。
   *  **T10 水位 CAS（v1.7 拆义——同事务原子）**：wm.expectedPgSeq 非 null=actor 单写者 CAS 形态
   *  （`UPDATE CanvasDoc SET walCheckpointSeq=<提交时刻 spoolHeadSeq>, pgSeq=$new WHERE projectId AND
   *  generation AND pgSeq=$expected RETURNING`——永不写 appliedSeq 口径）；null=恢复回灌 catch-up 形态
   *  （`SET pgSeq=$new WHERE pgSeq<$new` 单调追赶——replayAll 消费，禁回退）。CAS 0 行两分：pgSeq 已
   *  ≥new（回灌/reconciler 并发收敛——updateHash 幂等已覆盖）=ok；否则 fenced。
   *  **T10 删 advisory lock（census⑩）**：append/compact 不再取锁——actor 单写者+WAL walSeq 使「seq 序≡
   *  提交序」由构造保证（行 seq=已 fsync 的 walSeq，非 DB 取号）；compact 一致性=RR 快照（DELETE 只删
   *  快照可见行=被重放集，新 append 行天然幸存）。vacuumReplace 保留同键锁（T12 状态机化收口锚——
   *  CLI renumber 跨进程保险）。**Y1c T27 收尾 I-3'：appendBatch 恢复锁先行**（$transaction 首语句
   *  ——lifecycle inTx 写面串行化，论证见事务内注释；compact 维持去锁）。旧取号序列（canvas doc
   *  update seq——T9 退役 nextval 单帧取号）同批 DROP
   *  （迁移 20261024140000——行 seq=WAL walSeq 非取号）。返回 rows=实插行数（conflict 命中=幂等视为已提交）。 */
  /** C1（T10 收口）：缺行判定的 fenced 分型单点——CollabLease 行删=leaseRowMissing throw
   *  （配置错误非 fenced，重试无用——gateway 落 spool 不排梯 SV13）；行在=确 fenced〔owner≠me〕。 */
  private async fencedClassify(projectId: string): Promise<{ ok: false, reason: 'fenced' }> {
    const lease = await this.prisma.$queryRaw<{ owner: string | null }[]>`
      SELECT owner FROM "CollabLease" WHERE scope = 'primary'`;
    if (lease.length === 0) {
      throw Object.assign(
        new Error('CollabLease row missing（行被删——配置错误非 fenced；修复=补行后重启回灌）'),
        { leaseRowMissing: true },
      );
    }
    return { ok: false, reason: 'fenced' };
  }

  /** C1（T10 收口）：部分插入（inserted<rows.length——RC 批内租约易主窗）回查单点——**按 PK**（
   *  (projectId,generation,seq)）验证全行已落才放行 ok；缺行=按 fenced 档返回（调用方不 confirm
   *  对应前缀——缺行帧 WAL 副本保留，DB 水位亦不越过缺行）。禁以 inserted>0 短路吞缺口。 */
  private async verifyRowsLanded(projectId: string, rows: ReadonlyArray<{ generation: number; lastWalSeq: bigint }>): Promise<boolean> {
    for (const r of rows) {
      const exists = await this.prisma.$queryRaw<{ seq: bigint }[]>`
        SELECT seq FROM "CanvasDocUpdate"
        WHERE "projectId" = ${projectId}::text AND generation = ${r.generation}::int AND seq = ${r.lastWalSeq}::bigint
        LIMIT 1`;
      if (exists.length === 0) return false;
    }
    return true;
  }

  /** T30b 根修 B：cas-miss 分支的同内容幂等回查（**按 (generation,updateHash) 任意 seq**——与 0-行
   *  两分桶同判据）。
   *  盲区链（gate-collab S1 重连稳定红实弹）：进程重启后 spool 水位三元未重建 ⇒ actor 首刷
   *  expectedPgSeq=0 而 PG pgSeq>0 ⇒ CAS 恒 cas-miss；客户端重连同字节帧（空 SS2 更新〔空 doc
   *  SS2 差分恒 2 字节〕/幂等重试）以新 seq INSERT 被 @@updateHash 唯一吞行（inserted=0）⇒ PK
   *  回查（seq=新 seq）必缺行 → fenced → selfIsolate → 卸载拒绝/re-listen 死锁。行集 updateHash
   *  全在档=同内容已落定（真 fenced/计数器重置纪产**新内容新 hash** 不在此档）——放行 adopt 重定基。
   *  双评审微批 B2（2026-11-04）：回查补 generation 谓词对齐约束域（@@unique([projectId,generation,
   *  updateHash]）——「旧代行幸存」形态下跨代同 hash=异帙内容，禁误放行「并发收敛」档
   *  （红锚=append int T30b-B2：现行 vacuumReplace/seed 整删使跨代不可达，布景钉判据域）。 */
  private async verifyRowsLandedByHash(projectId: string, rows: ReadonlyArray<{ generation: number; updateHash: string }>): Promise<boolean> {
    for (const r of rows) {
      const exists = await this.prisma.$queryRaw<{ seq: bigint }[]>`
        SELECT seq FROM "CanvasDocUpdate"
        WHERE "projectId" = ${projectId}::text AND generation = ${r.generation}::int AND "updateHash" = ${r.updateHash}::char(64) LIMIT 1`;
      if (exists.length === 0) return false;
    }
    return true;
  }

  /** C3-0（T30b 吞行侧表）：行插入循环内 RETURNING 空=该帧行被 ON CONFLICT 吞（主形态=
   *  @@updateHash 幂等命中——同内容帧新 seq 重发）→ 同事务 INSERT CanvasDocCoalesced
   *  （seq=r.lastWalSeq、sourceSeq=在档同 hash 行 seq〔「重定基」目标行——行间衔接断点覆盖载体〕、
   *  reason='t30b-coalesced'，ON CONFLICT DO NOTHING 幂等）。lease fence 同族（契约 16）：fence
   *  拦下的零行不记侧表（内容未收敛、帧留 WAL 未 confirm 由恢复链重发，租约复得后重放才落）；
   *  同 hash 在档行不可得（fence/跨代异帙形态）=不记（本批由下方 PK/hash 回查折 fenced 档）。 */
  /** C3a-4（plan v3 Task C3a-4——spec §3.2-2/§3.2-3）：inTx 组合闭包返回契约——repository 据此决定
   *  ②（binding 水位）是否推进。调用方可结构化扩展（actor 侧组合闭包附 lifecycleCounts 计数——
   *  repository 只消费 bindingCovered）。void 返回=调用方无投影面（replayAll stale/persist、维护
   *  回退）——视作未覆盖，② 恒不执行（纯水位形态，既有调用方零波及）。
   *  **陷阱（C3a-4 实现期发现——闭包装配者必读）**：闭包 catch 分支置 dirty 必须
   *  `tx.canvasDoc.updateMany`——`tx.canvasDoc.update` 在行缺（懒建档布景）下 0 行抛 P2025 连坐
   *  整事务回滚，违 spec §3.2-2「binding 失败不连坐帧」（该形态 dirty 由懒建档 INSERT 显式置位兜底）。 */
  async appendBatch(projectId: string, rows: ReadonlyArray<{
    generation: number; firstWalSeq: bigint; lastWalSeq: bigint; frameCount: number;
    updateHash: string; update: Uint8Array; actorRanges?: unknown;
  }>, wm?: { expectedPgSeq: bigint | null; newPgSeq: bigint; walCheckpointSeq: bigint }, inTx?: (tx: Prisma.TransactionClient) => Promise<void | { bindingCovered: boolean }>): Promise<{ ok: true; rows: number } | { ok: false, reason: 'fenced' | 'wal-seq-reset' | 'deletion-barrier' }> {   // C3b-4a：deletion-barrier=team 级 fence 拒（非 fenced——调用方禁 selfIsolate，帧留队重试）
    const owner = this.leaseOwner;
    if (owner == null) throw Object.assign(new Error('append blocked: lease owner not set（契约 16 fail-closed）'), { leaseNotHeld: true });
    if (rows.length === 0) return { ok: true, rows: 0 };
    // —— C1②（T11 双评审 Critical）fail-closed tripwire：新帧调用形（actor CAS〔expectedPgSeq≠null〕/
    // 维护无 wm 形）若 lastWalSeq≤doc.pgSeq 且**非幂等重放在档**（同 seq 同 updateHash 行不在）→拒收。
    // 配合 C1① PG 播种（spool.seedWalSeqFromPg——boot+loadDocument 两缝）正常路径永不触发；触发=
    // 播种面缺口（计数器重置纪新帧落已发布 stateSeq 之下——readConsistent 尾谓词跳过+purgeBelow
    // 永删的静默丢数据链）。豁免面：replayAll 回灌 catch-up 形（expectedPgSeq=null——旧 seq 行幂等
    // 重放合法）不查；幂等重试（committed-未-confirm：行在+同 hash——ordered-commit 纪律下
    // walSeq≤pgSeq 必为此形态）放行。调用方（actor/维护回退）对 !ok 统一 fenced→selfIsolate——
    // tripwire 触发即进程级 fail-stop（数据完整性级事故面，禁静默续跑）。
    if (wm?.expectedPgSeq !== null) {
      const doc = await this.prisma.$queryRaw<{ pgSeq: bigint | null }[]>`
        SELECT "pgSeq" FROM "CanvasDoc" WHERE "projectId" = ${projectId}::text LIMIT 1`;
      const docPg = doc[0]?.pgSeq;
      if (docPg != null) {
        for (const r of rows.filter((x) => x.lastWalSeq <= docPg)) {
          const present = await this.prisma.$queryRaw<{ seq: bigint }[]>`
            SELECT seq FROM "CanvasDocUpdate"
            WHERE "projectId" = ${projectId}::text AND generation = ${r.generation}::int
              AND seq = ${r.lastWalSeq}::bigint AND "updateHash" = ${r.updateHash}::char(64) LIMIT 1`;
          if (present.length === 0) {
            walSeqResetTripwireTotal.inc();
            const err = new Error(`appendBatch walSeq reset tripwire: 新帧 lastWalSeq(${r.lastWalSeq})≤CanvasDoc.pgSeq(${docPg}) 且非幂等重放在档——C1① 播种面缺口（计数器重置纪），fail-closed 拒收（红链=行落已发布 stateSeq 之下装载尾跳过）`);
            this.logger.error(err.message);
            captureCollabException(err, { docName: projectDocName(projectId), reason: 'wal-seq-reset-tripwire', connectionId: '-' });
            return { ok: false, reason: 'wal-seq-reset' };
          }
        }
      }
    }
    // V8（Y0a-2 复审 I-1 落地）：交互式事务显式上界（5s/1s）——同旧单帧 append 语义
    const watermarkLanded = await this.prisma.$transaction(
      async (tx) => {
        // ── Y1c T27 收尾微批 I-3'（Controller 裁定 (a) 接线——2026-10-28）：$transaction 首语句恢复
        //    per-project advisory xact lock（lockProject 单源——vacuumReplace 同键 T12 锚）。论证：
        //    T10 删锁论据（行 seq=walSeq+ON CONFLICT 幂等）只覆盖帙行面、**不覆盖 inTx 钩内 lifecycleSeq
        //    MAX+1 分配面**——flush↔reconciler 并发窗可产生重复 lifecycleSeq（NodeLifecycle PK=
        //    (projectId,nodeId,lifecycleSeq)，跨节点不撞）与同 (nodeId,walSeq,state) 双行（不同 seq、
        //    无第二唯一约束）；锁先行后第二事务的 seen 幂等读落在第一事务提交后=去重成立；同键与
        //    vacuumReplace 互斥天然成立、同 tx 重入 no-op（PG advisory 可重入）、xact 域自动释放、
        //    hashtext 跨项目碰撞=仅多余串行无害；锁序 advisory→行锁全路径一致无环；derive 在事务外
        //    （spool replayAll 先 derive 后 appendBatch——长派生不持锁）。恢复锁先行=有据非回退。 ──
        await lockProject(tx, projectId);
        // C4-b（plan Task C4-2 R15 fence 补位）：advisory 后同事务 fenceProject（FOR SHARE 行锁读
        // lifecycleState——DELETING 抛 ProjectErasingError；ErasureContext 内豁免=worker 唯一合法
        // DELETING 写者）。锁序②位（advisory①→CanvasProject 行②→业务行）。actor 侧对该 throw 按
        // FK 族终态处置（弃置帧+收割——不进熔断/重试梯，见 flushPrefixToPg catch 注）。
        await fenceProject(tx, projectId);
        // C3b-4a（admission 面 2/3——spec §3.4-4 :77「appendBatch 事务首句查 barrier 行（ACTIVE 即拒）」）：
        // team 级 DeletionBarrier ACTIVE 行在档即拒（ACQUIRING=barrier 编排 ③ 的 flush 窗放行——已 apply
        // 帧经本面落 PG；ACTIVE=删除窗封——新 apply 不可达）。**本检查=全部 doc 写路径单收口**（actor
        // flush/persistence 维护回退/spool replayAll 三调用点——面 3「维护/worker 写同查」由此承载，
        // 调用方形态：帧 WAL 照写〔BOI〕+拒后留队/退避梯重试，释放后落定零丢失）。team 解析=子查询
        // 单查 CanvasProject.teamId（plan C3b-1 勘正注记）；性能取舍：每 appendBatch 事务+1 索引探针
        // （DeletionBarrier teamId @id PK+CanvasProject @id）≈一次 PK 读——本事务已含 advisory+fence+
        // INSERT 族多语句，边际可忽略。替代案（进程内 seal 标志短路）被否的论据〔C3b-4a spec 评审
        // Minor-2 勘正：replayAll 回灌=gateway 启动/persistence reconciler 两入口均 **api 进程内**调用，
        // 非「worker 进程跨进程可见性」〕：①标志读后 barrier 落库、事务续写的 check-后-acquire 竞窗
        // 无事务级闭合；②三写路径各自重复接线=漏接面——DB 探针=与业务写同事务的原子收口**单点**。
        // 过期门=expiresAt>now（崩溃持有者零阻塞——acquire 原位接管）。
        const barrier = await tx.$queryRaw<{ teamId: string }[]>`
          SELECT b."teamId" FROM "DeletionBarrier" b
          WHERE b.state = 'ACTIVE' AND b."expiresAt" > now()
            AND b."teamId" = (SELECT "teamId" FROM "CanvasProject" WHERE "id" = ${projectId}::text)
          LIMIT 1`;
        if (barrier.length > 0) {
          deletionBarrierAppendRejectedTotal.inc();   // 卡② K7：一次事务拒设计 1（帧留队释放后落定）
          return { ok: false as const, reason: 'deletion-barrier' as const };
        }
        let n = 0;
        for (const r of rows) {
          // 显式类型 cast（PG 参数类型推断：无 cast 的 unknown 参数在 INSERT..SELECT 列位会折
          // FK 判定失误——text/int/char(64) 三 cast 后真 PG 实测通过）
          const res = await tx.$queryRaw<{ seq: bigint }[]>`
          INSERT INTO "CanvasDocUpdate" ("projectId", generation, seq, "firstWalSeq", "frameCount", "updateHash", "actorRanges", update, "createdAt")
          SELECT ${projectId}::text, ${r.generation}::int, ${r.lastWalSeq}::bigint, ${r.firstWalSeq}::bigint, ${r.frameCount}::int, ${r.updateHash}::char(64), ${r.actorRanges === undefined ? null : JSON.stringify(r.actorRanges)}::jsonb, ${Buffer.from(r.update)}, now()
          WHERE EXISTS (SELECT 1 FROM "CollabLease"
                         WHERE scope = 'primary' AND owner = ${owner})
          ON CONFLICT DO NOTHING
          RETURNING seq`;
          n += res.length;
          // C3-0：RETURNING 空帧行（updateHash 幂等吞行）→ 同事务写侧表（ON CONFLICT DO NOTHING 幂等
          // ——重发不双计；sourceSeq=在档同 hash 行 seq；头注 C3-0 块全文）。同 hash 在档行不可得=不记。
          if (res.length === 0) {
            const src = await tx.$queryRaw<{ seq: bigint }[]>`
              SELECT seq FROM "CanvasDocUpdate"
              WHERE "projectId" = ${projectId}::text AND generation = ${r.generation}::int AND "updateHash" = ${r.updateHash}::char(64)
              LIMIT 1`;
            if (src.length > 0 && src[0].seq !== r.lastWalSeq) {
              // C3-0 评审 I-2：sourceSeq==lastWalSeq 恰为 PK 幂等重放（恢复链 kill 窗 replayAll 重放
              // 已落定帧——INSERT 被 PK 吞、hash 查到行自身）——真吞行必异 seq，自指行不落侧表。
              await tx.$executeRaw`
                INSERT INTO "CanvasDocCoalesced" ("projectId", generation, seq, "updateHash", "sourceSeq", reason, "createdAt")
                SELECT ${projectId}::text, ${r.generation}::int, ${r.lastWalSeq}::bigint, ${r.updateHash}::char(64), ${src[0].seq}::bigint, 't30b-coalesced', now()
                WHERE EXISTS (SELECT 1 FROM "CollabLease"
                               WHERE scope = 'primary' AND owner = ${owner})
                ON CONFLICT DO NOTHING`;
            }
          }
        }
        // Y1c T26：帧前缀同事务钩（帧↔义务原子——inTx 写失败=整事务回滚，帧行/水位/义务三方同生共死；
        // 调用方=actor flushPrefixToPg 闭包注入 CollabLifecycleObserverService.persistFramesInTx）。
        // C3a-4（spec §3.2-2/§3.2-3）：inTx 组合闭包可返回 typed {bindingCovered}（lifecycle persist 在
        // SAVEPOINT 外→SAVEPOINT media_binding_projection→投影→RELEASE；异常→ROLLBACK TO+同事务置
        // dirty——闭包装配归 actor 侧 C3a-5；本任务 repository 只消费返回值决定 ②）。组合闭包形态下
        // inTx（含 SAVEPOINT 段）仍在 ① 前，①② 在 inTx 返回后按结果执行。
        let bindingCovered = false;
        if (inTx) bindingCovered = (await inTx(tx))?.bindingCovered === true;
        if (!wm) return { inserted: n, watermark: 'skipped' as const, covered: bindingCovered, mediaSeqAfter: null, gapNewPg: null };
        // —— 水位推进（与行插入同事务——崩溃恢复=从 pgSeq 重放 WAL，不依赖进程内状态）——
        // C1（T10 收口）：两条 UPDATE 的 WHERE 各带 lease fence（与 INSERT fence 同 owner 语义）——
        // 否则「全 fenced」facet（租约丢失窗 CAS expected 恰匹配）INSERT 0 行而 CAS 照常推 pgSeq
        // =newPgSeq → DB 水位越过未插入行（恢复基线被污染——重启回灌从 pgSeq 起放将跳过缺行）。
        const newPg = wm.newPgSeq;
        const wc = wm.walCheckpointSeq > newPg ? wm.walCheckpointSeq : newPg;   // CHECK pgSeq≤walCheckpointSeq 守恒
        const updated = wm.expectedPgSeq != null
          ? await tx.$queryRaw<{ pgSeq: bigint; mediaBindingSeq: bigint }[]>`
              UPDATE "CanvasDoc" SET "walCheckpointSeq" = ${wc}::bigint, "pgSeq" = ${newPg}::bigint
              WHERE "projectId" = ${projectId}::text AND generation = ${rows[0].generation}::int AND "pgSeq" = ${wm.expectedPgSeq}::bigint
                AND EXISTS (SELECT 1 FROM "CollabLease" WHERE scope = 'primary' AND owner = ${owner})
              RETURNING "pgSeq", "mediaBindingSeq"`
          : await tx.$queryRaw<{ pgSeq: bigint; mediaBindingSeq: bigint }[]>`
              UPDATE "CanvasDoc" SET "walCheckpointSeq" = GREATEST("walCheckpointSeq", ${wc}::bigint), "pgSeq" = ${newPg}::bigint
              WHERE "projectId" = ${projectId}::text AND "pgSeq" < ${newPg}::bigint
                AND EXISTS (SELECT 1 FROM "CollabLease" WHERE scope = 'primary' AND owner = ${owner})
              RETURNING "pgSeq", "mediaBindingSeq"`;
        // —— C3a-4 ② binding 水位（第六轮 P0-1 两 UPDATE 解耦/第七轮 P0-4）：帧/binding 水位拆两条
        //    UPDATE——binding CAS 失败不卡 pgSeq（① 永远推进，与 binding 无关）。仅 ① 落定（rowCount=1）
        //    ∧ CAS 形态（catch-up 形无 expectedContiguous——replayAll 恒不覆盖）∧ bindingCovered（应用侧
        //    门：false 直接不发 SQL）时执行；四 WHERE 门与无 lease fence 论证见 advanceBindingWatermark。 ——
        const bindingAdvanced = updated.length > 0 && bindingCovered && wm.expectedPgSeq != null;
        if (bindingAdvanced) {
          await this.advanceBindingWatermark(tx, projectId, wm.expectedPgSeq!, newPg);
        }
        // C3a-8（spec §3.2-7 gap_seq/watermark_lag 观测）：① RETURNING 实读 mediaBindingSeq；② 落定
        // 时该值已被推至 newPg（覆盖连续——lag=0）。首现 gap=实时帧批（CAS 形态）投影未覆盖且帧水位
        // 推进——仅 gauge=0 时写（首现语义；rebuild 清 dirty 归 0）。
        const mediaSeqAfter = bindingAdvanced ? newPg : (updated[0]?.mediaBindingSeq ?? null);
        return {
          inserted: n,
          watermark: updated.length > 0 ? 'advanced' as const : (wm.expectedPgSeq != null ? 'cas-miss' as const : 'noop' as const),
          covered: bindingCovered,
          mediaSeqAfter,
          gapNewPg: updated.length > 0 && wm.expectedPgSeq != null && !bindingCovered ? newPg : null,
        };
      },
      { timeout: 5_000, maxWait: 1_000 },
    );
    // C3b-4a：barrier 拒早出口（事务零业务写——直接透传拒因；下游 watermark 族分支不可达）。
    if ('ok' in watermarkLanded && watermarkLanded.ok === false) return watermarkLanded;
    // C3a-8：观测点——仅 ① 落定（watermark=advanced）后有实读水位可报；lag=pgSeq−mediaBindingSeq。
    if (watermarkLanded.watermark === 'advanced' && watermarkLanded.mediaSeqAfter != null) {
      mediaBindingWatermarkLag.set(Number(wm!.newPgSeq - watermarkLanded.mediaSeqAfter));
      if (watermarkLanded.gapNewPg != null) observeMediaBindingGap(watermarkLanded.gapNewPg);
    }
    if (watermarkLanded.watermark === 'cas-miss') {
      // CAS 0 行两分：pgSeq 已 ≥ newPgSeq（回灌/reconciler 并发先收敛——行 updateHash 幂等已覆盖）=ok；
      // 行缺失=懒建档（旧链 compact create 同语义——首 CAS 建行）；其余=真 fenced（二次查区分同旧契约）。
      // C1（T10 收口）：本块内全部 ok 出口在 inserted<rows.length 时一律按 PK 回查全行在才 ok——
      // 「部分 fenced」facet（RC 批内两 INSERT 之间租约易主）缺行禁随 ok 放行（调用方会 splice+confirm
      // 全前缀=缺行帧 WAL 副本被段回收=不可恢复丢失）；缺行=按 fenced 档（不 confirm 对应前缀）。
      const row = await this.prisma.$queryRaw<{ pgSeq: bigint }[]>`
        SELECT "pgSeq" FROM "CanvasDoc" WHERE "projectId" = ${projectId}::text LIMIT 1`;
      // T10 Minor 移交（Y1c T11 根修）：adopt UPDATE 与懒建档 INSERT **先回查行全在**才执行——
      // lease「批内失→adopt/建档前复得」翻覆窗下，旧序（先提交水位再 partialOk）会把 pgSeq 推过
      // 缺行后折 fenced 返回=DB 恢复基线污染（重启从 pgSeq 起放跳过缺行）。行缺=按 fenced 档，
      // 水位零触碰（fenced 返回保 WAL 副本，自愈重发收敛）。
      if (!(await this.verifyRowsLanded(projectId, rows))) {
        // T30b 根修 B：PK 缺行先按 updateHash 复查（任意 seq）——同内容幂等吞行形态（重启窗首刷
        // cas-miss+同字节重发）放行 adopt 重定基；hash 亦缺=真 fenced（新内容零在档）。
        if (!(await this.verifyRowsLandedByHash(projectId, rows))) return this.fencedClassify(projectId);
      }
      if (row.length === 0) {
        // 懒建档（genesis 双路之外的老项目首写——行不在与 fenced 不可区分，单写者下 INSERT 幂等收敛；
        // updatedAt=Prisma @updatedAt 无 DB 默认——raw INSERT 须显式给值。Y1c T11：state/stateSeq 列
        // 退役（快照权威=CanvasDocSnapshot；懒建档 doc 无快照行 → 装载折空态全量行重放，内容安全）。
        // C1：建档 INSERT 同带 lease fence（建档即写 pgSeq——租约不在我手禁推水位，否则懒建档 facet
        // 同「水位越过未插入行」污染）。
        // T12 收口 M4：schemaVersion 绑 CANVAS_DOC_SCHEMA_VERSION 常量参数（原字面量 3 与 @default(3)
        // +常量三源——单源化；@default 保留为 DDL 兜底）。
        // C3a-4（第七轮 P0-4）：懒建档显式初始化 binding 水位两列——covered→mediaBindingSeq=newPg
        // （新建行 dirty 由本 INSERT 落定为 false——covered∧非 dirty 形直接指到 newPg=零缺口建档）；
        // 不 covered→mediaBindingSeq=0 且 bindingsDirty=true（防新项目 0<pgSeq 非 dirty 永久
        // bail-out——脏态交 C3a-6 rebuild/恢复四路收敛；ON CONFLICT DO NOTHING 下行已在=建档 no-op，
        // 既有行两列零触碰）。
        await this.prisma.$executeRaw`
          INSERT INTO "CanvasDoc" ("projectId", generation, "schemaVersion", "updatedAt", "pgSeq", "walCheckpointSeq", "mediaBindingSeq", "bindingsDirty")
          SELECT ${projectId}::text, ${rows[0].generation}::int, ${CANVAS_DOC_SCHEMA_VERSION}::int, now(), ${wm!.newPgSeq}::bigint, ${wm!.walCheckpointSeq > wm!.newPgSeq ? wm!.walCheckpointSeq : wm!.newPgSeq}::bigint, ${watermarkLanded.covered ? wm!.newPgSeq : 0n}::bigint, ${!watermarkLanded.covered}
          WHERE EXISTS (SELECT 1 FROM "CollabLease" WHERE scope = 'primary' AND owner = ${owner})
          ON CONFLICT DO NOTHING`;
        return { ok: true, rows: watermarkLanded.inserted };
      }
      if (row[0].pgSeq >= wm!.newPgSeq) {
        // 并发收敛（幂等——行全在已由上方回查担保）。C3a-4 ②：本出口**无 ② 调用——结构性 no-op**
        // （C3a-4 评审手递修正）：expectedContiguous=锁外实读 pgSeq≥newPg（本分支条件）与 ② 的
        // 防回退门 mediaBindingSeq<newPg 互斥恒 0 行；convergence 形=前批已推进（不变量形
        // mediaBindingSeq==pgSeq），重发旧批不产生新覆盖面。曾在此按「真值接力」多调一次 ②——已删。
        return { ok: true, rows: watermarkLanded.inserted };
      }
      {
        // 单写者内存水位滞后（T10 G2 ④：CAS 已提交但 confirm 未跑——崩溃窗/confirm 静默）：
        // 行已入（cas-miss 事务行照常提交+updateHash 幂等）——以 PG 行真值重试 CAS 一次（adopt）。
        // Q-M8：adopt 补 generation 谓词（与 CAS 主路径同判——T12 换代窗口防陈旧 adopt：doc 已换代
        // 时旧代 actor 不得推水位）。C1：同带 lease fence（行全在已验）。
        const adopt = await this.prisma.$queryRaw<{ pgSeq: bigint }[]>`
          UPDATE "CanvasDoc" SET "walCheckpointSeq" = GREATEST("walCheckpointSeq", ${wm!.walCheckpointSeq > wm!.newPgSeq ? wm!.walCheckpointSeq : wm!.newPgSeq}::bigint), "pgSeq" = ${wm!.newPgSeq}::bigint
          WHERE "projectId" = ${projectId}::text AND generation = ${rows[0].generation}::int AND "pgSeq" = ${row[0].pgSeq}::bigint
            AND EXISTS (SELECT 1 FROM "CollabLease" WHERE scope = 'primary' AND owner = ${owner})
          RETURNING "pgSeq"`;
        if (adopt.length > 0) {
          // C3a-4 ②：adopt 落定=① 的真值重试落定（崩溃窗 expected 陈旧形态）——② 以 row[0].pgSeq
          // （锁外实读连续前缀点，非调用方陈旧 expected）重 CAS 接力，免人工 lag 交 C3a-6 rebuild。
          if (watermarkLanded.covered) await this.advanceBindingWatermark(this.prisma, projectId, row[0].pgSeq, wm!.newPgSeq);
          return { ok: true, rows: watermarkLanded.inserted };
        }
      }
      return this.fencedClassify(projectId);
    }
    if (watermarkLanded.inserted === rows.length) return { ok: true, rows: watermarkLanded.inserted };
    if (watermarkLanded.inserted > 0) {
      // C1（T10 收口）：部分插入禁「inserted>0 即 ok」短路——按 PK 回查全行在才 ok（fence 窗后段
      // UPDATE 亦被拦/或 lease 失而复得的窗），缺行=按 fenced 档（不 confirm 对应前缀）。
      if (await this.verifyRowsLanded(projectId, rows)) return { ok: true, rows: watermarkLanded.inserted };
      return this.fencedClassify(projectId);
    }
    // 0 行两分（Y1c T9 幂等轴）：行已存在（updateHash 幂等命中——重试/重组批 no-op）=ok rows:0；
    // 全新行零插入=fenced（B2 不抛——二次查区分：CollabLease 行删=leaseRowMissing 配置错误〔重试
    // 无用——gateway 落 spool 不排梯 SV13〕；行在=确 fenced〔owner≠me〕）。
    for (const r of rows) {
      const exists = await this.prisma.$queryRaw<{ seq: bigint }[]>`
        SELECT seq FROM "CanvasDocUpdate"
        WHERE "projectId" = ${projectId}::text AND generation = ${r.generation}::int
          AND "updateHash" = ${r.updateHash}::char(64) LIMIT 1`;
      if (exists.length === 0) return this.fencedClassify(projectId);
    }
    return { ok: true, rows: 0 };   // 幂等重发：全部 updateHash 已在（DO NOTHING 吞行=正确 no-op）
  }

  /** C3a-4（plan v3 Task C3a-4——spec §0 水位不变量/§3.2-3 连续 CAS 形态）：② binding 水位推进——
   *  与 ① 帧水位两条 UPDATE 解耦（第六轮 P0-1：binding CAS 失败不卡 pgSeq）。执行条件=① 落定
   *  （事务内 rowCount=1 ∨ cas-miss 解析 adopt 出口〔崩溃窗 expected 陈旧——expectedContiguous
   *  取**锁外实读 pgSeq 真值**重 CAS 同形，非调用方陈旧 expected〕；convergence 出口 pgSeq≥newPg
   *  形按设计无 ②〔见调用点注——结构性 no-op 已删〕）
   *  ∧ 调用方闭包 bindingCovered（应用侧门——false 直接不执行）。WHERE 四门：
   *  ①mediaBindingSeq=expectedContiguous——连续 CAS：仅从已知连续前缀点推进（恒 invariant
   *  「dirty=false ⇒ mediaBindingSeq==pgSeq」下=pgSeq；落后/lag 时 CAS miss=保守 lag+可观测，
   *  修复归 C3a-6/8 rebuild——绝不越过未证前缀）；②bindingsDirty=false（§3.2-3 dirty 期间任何增量
   *  成功不得推进）；③pgSeq>=newPg（第七轮 P0-4——binding 水位不得超前帧水位）；④mediaBindingSeq
   *  <newPg（单调防回退——convergence 形旧批幂等重发 pgSeq 已超前，mediaBindingSeq 已≥newPg 时
   *  不得下退）。无 lease fence：本语句推进所指条件皆为已提交事实（帧行+投影写同事务提交、行全在
   *  已由出口前回查担保——fence 的「水位越过未插入行」facet 不存在；miss 恒保守 lag 无污染）。 */
  private async advanceBindingWatermark(
    db: Pick<Prisma.TransactionClient, '$executeRaw'>,
    projectId: string,
    expectedContiguous: bigint,
    newPg: bigint,
  ): Promise<void> {
    await db.$executeRaw`
      UPDATE "CanvasDoc" SET "mediaBindingSeq" = ${newPg}::bigint
      WHERE "projectId" = ${projectId}::text
        AND "mediaBindingSeq" = ${expectedContiguous}::bigint
        AND "mediaBindingSeq" < ${newPg}::bigint
        AND "bindingsDirty" = false
        AND "pgSeq" >= ${newPg}::bigint`;
  }

  /** Y1c T12（契约 1——CanvasDoc 读单源在 repository）：世代真值读面（auth 准入消费——E23 双校验①；
   *  行缺失=null ⇒ 调用方折 0〔懒建档 canonical=裸名〕）。 */
  async readGeneration(projectId: string): Promise<number | null> {
    const row = await this.prisma.$queryRaw<{ generation: number }[]>`
      SELECT generation FROM "CanvasDoc" WHERE "projectId" = ${projectId}::text LIMIT 1`;
    return row[0]?.generation ?? null;
  }

  /** C4-b（WS fast-path 拒帧·装载面）：lifecycleState 无过滤 raw 读（读过滤 Proxy 只辖 delegate 读
   *  ——raw 读分义 DELETING vs 缺失；DR.loadDocument 消费：auth 后装载前竞窗的擦除终端拒）。 */
  async readLifecycleState(projectId: string): Promise<string | null> {
    const rows = await this.prisma.$queryRaw<{ lifecycleState: string | null }[]>`
      SELECT "lifecycleState" FROM "CanvasProject" WHERE "id" = ${projectId}::text LIMIT 1`;
    return rows[0]?.lifecycleState ?? null;
  }

  /** T10：CanvasDoc 水位读面（恢复链/测试——pgSeq 权威从 PG 行读，非进程内状态）。 */
  /** Y1c T19：+currentSnapshotRev（公开快照缓存键 rev 维——readCanvasSnapshotCached fallback 活读
   *  包装水位三元消费；既有三列消费面零变化——纯增量列）。 */
  async readWatermark(projectId: string): Promise<{ pgSeq: bigint; walCheckpointSeq: bigint; generation: number; currentSnapshotRev: bigint } | null> {
    const row = await this.prisma.$queryRaw<{ pgSeq: bigint; walCheckpointSeq: bigint; generation: number; currentSnapshotRev: bigint }[]>`
      SELECT "pgSeq", "walCheckpointSeq", generation, "currentSnapshotRev" FROM "CanvasDoc" WHERE "projectId" = ${projectId}::text LIMIT 1`;
    return row[0] ?? null;
  }

  /** C3a-6（spec §0 水位不变量）：rebuild 锚读面（锁外快照三元——rebuild CAS 四条件的期望侧；
   *  行缺=null=未建档/已级联删除，调用方 no-op）。readWatermark 同族 PK 读（契约 1 装载单源
   *  不动摇——本面零 state/增量尾，binding-rebuild.service 消费）。
   *  C3a-8 质量收口 I-2：随行 bindingsDirty（reconcile 候选跳过判定——`dirty ∨ lag` 项目已有
   *  rebuild 在途，禁全量重放+假 drift 噪声；rebuild 侧零波及）。 */
  async readRebuildAnchor(projectId: string): Promise<{ generation: number; pgSeq: bigint; mediaBindingSeq: bigint; bindingsDirty: boolean } | null> {
    return this.prisma.canvasDoc.findUnique({
      where: { projectId },
      select: { generation: true, pgSeq: true, mediaBindingSeq: true, bindingsDirty: true },
    });
  }

  // ══════ Y6 T4（spec §3.1/§3.3.1 A5）：repository 三读面——compact 两段式 stats + 快照行点读 ══════

  /** Y6 T4（spec §3.1 段一原文）：一条 SQL 同时取「指针快照水位/字节」与「该水位之上的行数与最老行龄」
   *  ——不读任何 update 字节。null=无 CanvasDoc 行（CROSS JOIN 空 h 得零行——调用方静默跳过、不计
   *  stats-error，Ruling 13）。
   *  `baseBytes` 按 currentSnapshotRev **点读**（b 子查询），与 `stateSeq`（u 谓词用）各取各的——
   *  禁把两者写成同一个 aboveSeq 参数（v3 缺陷：换代后指针 rev=0/stateSeq=maxSeq，baseBytes 恒 0，
   *  字节门退化为 MIN_BYTES 固定值）。
   *  `EXTRACT(EPOCH …)` 是 check-raw-sql-time 规则③明文豁免形态。*/
  async readCompactFoldHead(projectId: string): Promise<CompactFoldHead | null> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<CompactFoldHead[]>`
        WITH h AS (
          SELECT generation, "currentSnapshotRev", "maintenanceId"
          FROM "CanvasDoc" WHERE "projectId" = ${projectId}::text
        ), b AS (
          SELECT COALESCE(s."stateSeq", 0)::bigint AS "stateSeq",
                 COALESCE(octet_length(s.state), 0)::bigint AS "baseBytes"
          FROM h LEFT JOIN "CanvasDocSnapshot" s
            ON s."projectId" = ${projectId}::text AND s.generation = h.generation
           AND s."snapshotRev" = h."currentSnapshotRev"
        ), u AS (
          SELECT count(*)::int AS "pendingRows",
                 COALESCE(EXTRACT(EPOCH FROM (now() - MIN("createdAt"))) * 1000, 0)::float8 AS "oldestPendingAgeMs"
          FROM "CanvasDocUpdate"
          WHERE "projectId" = ${projectId}::text AND generation = (SELECT generation FROM h)
            AND seq > (SELECT "stateSeq" FROM b)
        )
        SELECT h.generation, b."stateSeq", b."baseBytes", u."pendingRows", u."oldestPendingAgeMs", h."maintenanceId"
        FROM u CROSS JOIN b CROSS JOIN h`;
      const row = rows[0];
      if (!row) return null;
      return { ...row, stateSeq: BigInt(row.stateSeq), baseBytes: Number(row.baseBytes) };
    }, { timeout: 2_000, maxWait: 2_000 });
  }

  /** Y6 T4（spec §3.1 段二原文）：SUM(octet_length)——只在段一返回 need 时调用；复用段一读到的
   *  aboveSeq（调用方传），**不重读快照行**（避免两次读之间指针变化导致字节口径分裂）。 */
  async readCompactFoldBytes(projectId: string, generation: number, aboveSeq: bigint): Promise<number> {
    const r = await this.prisma.$transaction(
      (tx) => tx.$queryRaw<{ bytes: bigint }[]>`
        SELECT COALESCE(SUM(octet_length(update)), 0)::bigint AS bytes FROM "CanvasDocUpdate"
        WHERE "projectId" = ${projectId}::text AND generation = ${generation}::int AND seq > ${aboveSeq}::bigint`,
      { timeout: 2_000, maxWait: 2_000 },
    );
    return Number(r[0]?.bytes ?? 0n);
  }

  /** Y6 T4（spec §3.3.2 原文）：快照行 PK 点读——恢复侧硬契约（缺行=null 由调用方 404，不折空）。
   *  REBUILDING 的 kind='restore' 只消费本面 + count（禁 loadForHydration/readConsistent/readAt）。 */
  async readSnapshotRow(projectId: string, generation: number, snapshotRev: bigint): Promise<{ state: Buffer; stateSeq: bigint; stateHash: string; schemaVersion: number } | null> {
    const row = await this.prisma.canvasDocSnapshot.findUnique({
      where: { projectId_generation_snapshotRev: { projectId, generation, snapshotRev } },
      select: { state: true, stateSeq: true, stateHash: true, schemaVersion: true },
    });
    return row ?? null;   // 缺行=null（调用方 404），不做兜底
  }

  /** Y6 T4（spec §3.3.1 A5 原文）：校验 #3 的点读必须 **FOR SHARE**——剪枝的 DELETE 会等这把锁
   *  （请求先提交 ⇒ 剪枝随后见 NOT EXISTS 为假并保留该行；剪枝先提交 ⇒ 请求见缺行抛 404）。
   *  **调用方必须已在事务内；本方法不开启事务**（自开事务的锁在返回前释放=没锁）。锁只活在调用方
   *  事务里（毫秒级：一次 PK 点读 + SHA-256 + op INSERT）。 */
  async readSnapshotRowForShare(tx: Prisma.TransactionClient, projectId: string, generation: number, snapshotRev: bigint): Promise<{ state: Buffer; stateSeq: bigint; stateHash: string; schemaVersion: number } | null> {
    const rows = await tx.$queryRaw<{ state: Buffer; stateHash: string; schemaVersion: number; stateSeq: bigint }[]>`
      SELECT state, "stateHash", "schemaVersion", "stateSeq"
      FROM "CanvasDocSnapshot"
      WHERE "projectId" = ${projectId}::text AND generation = ${generation}::int AND "snapshotRev" = ${snapshotRev}::bigint
      FOR SHARE`;
    const row = rows[0];
    if (!row) return null;
    return { state: row.state, stateHash: row.stateHash, schemaVersion: row.schemaVersion, stateSeq: BigInt(row.stateSeq) };
  }

  private static readonly PAGE_ROWS = 500;

  /** Y0a-1 装载读唯一入口（spec §4.3-1）：委托 readConsistent（契约 1"一个实现、两出口"——
   *  装载出口；opts 供自愈路径重试时收紧预算透传）。
   *  T18（Y1b T2）：返回扩 schemaVersion（CanvasDoc PG 列——装载版本门唯一判据；行缺失=null=
   *  懒建档放行，首 store 建行走 @default(3)）。
   *  Y1c T12（偏离 27）：preVacuumSv 随 SV 代际门退役删除（列 Drop=迁移 20261024160000；世代
   *  执法改道 docName 段——admitDocNameForGeneration auth/load 双校验）。 */
  async loadForHydration(
    projectId: string,
    opts?: { timeoutMs?: number; maxWaitMs?: number },
  ): Promise<HydrationRow> {
    return this.readConsistent(projectId, opts);
  }

  /** 契约 1（"一个实现、两出口"）：投影出口（video-work 快照）——不 apply 到 doc、不触 store/
   *  compact；与装载出口共用同一单 RR 事务实现，禁复制第二份。T18：schemaVersion 随行（快照
   *  解码侧版本门——readConsistent 行值单源）。 */
  async readSnapshotOnly(projectId: string): Promise<HydrationRow> {
    yjsSnapshotReadTotal.inc();
    return this.readConsistent(projectId);
  }

  /** 两出口共用实现体：单 RR 事务覆盖「指针快照+增量尾」（Y1c T11 快照权威——CanvasDocSnapshot
   *  按 currentSnapshotRev 指针行 + CanvasDocUpdate >stateSeq 分页尾；E42①(i) MVCC 使发布事务对
   *  本快照不可见，指针与尾集恒一致——撕裂结构性不存在）。apply 由调用方在事务外执行。
   *  游标初值=指针快照 stateSeq（旧 SV3「恒 0n 全量」双保险随快照权威退役：单写者+WAL walSeq 构造性
   *  保证 seq 序≡提交序〔census⑩〕+insert-ratchet 静态门+本仓唯一 INSERT 单源——合法行结构性
   *  不可能落在 stateSeq 之下；绕锁直插行按设计排除在装载尾外）。分页 seq>cursor 谓词保留——
   *  去掉谓词=满页死循环（W15）。
   *  预算规则：timeout 8s < 客户端 synced 死线 10s−2s；maxWait 2s（池排队由 connection_limit 承担）；
   *  opts 供自愈路径重试时收紧预算（契约 13 v2.4）。
   *  raw SQL 规则：bigint 参数一律显式 ::bigint。 */
  private async readConsistent(
    projectId: string,
    opts?: { timeoutMs?: number; maxWaitMs?: number },
  ): Promise<HydrationRow> {
    return this.prisma.$transaction(
      async (tx) => {
        const docRow = await tx.canvasDoc.findUnique({ where: { projectId }, select: { generation: true, schemaVersion: true, currentSnapshotRev: true, pgSeq: true, mediaBindingSeq: true, bindingsDirty: true } });
        let state: Buffer | null = null;
        let stateSeq = 0n;
        if (docRow) {
          const snap = await tx.canvasDocSnapshot.findUnique({
            where: { projectId_generation_snapshotRev: { projectId, generation: docRow.generation, snapshotRev: docRow.currentSnapshotRev } },
            select: { state: true, stateSeq: true },
          });
          state = snap?.state ?? null;   // 指针行缺失=防御折空（全量行重放——内容安全）
          stateSeq = snap?.stateSeq ?? 0n;
        }
        const updates: Buffer[] = [];
        let cursor = stateSeq;
        for (;;) {
          const page = await tx.$queryRaw<{ seq: bigint; update: Buffer }[]>`
            SELECT seq, update FROM "CanvasDocUpdate"
            WHERE "projectId" = ${projectId} AND seq > ${cursor}::bigint
            ORDER BY seq ASC LIMIT ${CanvasDocUpdateRepository.PAGE_ROWS}`;
          if (page.length === 0) break;
          for (const r of page) {
            if (r.update.length > 4 * 1024 * 1024) {
              // 单行巨帧：观测不拒绝（源头治理归 Y0b 配额批——已入库数据不该在装载侧 DoS 自己）
              yjsHydrationHugeRowTotal.inc();
              this.logger.warn(`huge hydration row ${projectId} seq=${r.seq} bytes=${r.update.length}`);
            }
            updates.push(r.update);
          }
          cursor = page[page.length - 1].seq;
          if (page.length < CanvasDocUpdateRepository.PAGE_ROWS) break;
        }
        return { state, updates, stateSeq, generation: docRow?.generation ?? 0, schemaVersion: docRow?.schemaVersion ?? null, pgSeq: docRow?.pgSeq ?? null, currentSnapshotRev: docRow?.currentSnapshotRev ?? null, mediaBindingSeq: docRow?.mediaBindingSeq ?? null, bindingsDirty: docRow?.bindingsDirty ?? null };
      },
      { isolationLevel: 'RepeatableRead', timeout: opts?.timeoutMs ?? 8_000, maxWait: opts?.maxWaitMs ?? 2_000 },
    );
  }

  /** Y0a-1 超时自愈一次（契约 §4.3-13·v2.4：**仅可重试类触发，P2024 排除**）：装载事务失败且属
   *  P2028/P1008 或 timeout 语义 → 串行跑 compact{6s/1s}（装载事务已回滚，无并发装载——与 E42⑤
   *  "装载进行中 compact"警示不同态，注释写明时序）→ 以收紧预算 {2s/500ms} 重试装载一次——
   *  **自愈增量总 ≤8s**（v2.4 从 60s 下调：60s 挂在客户端已放弃的请求上下文=零收益纯挂 Nest handler
   *  与池连接，违 §7.2 预算规则；例外路径声明见 §7.2）。
   *  P2024（连接池取连接超时——池饥饿非事务超时）**不在自愈集**：compact 是交互式事务自身需持池
   *  连接，饥饿期执行=零成功率纯放大——直接上抛 fail-closed；P1000/P1001/P1010/P1017 同不放大。
   *  compact 自身失败→WARN+`yjsStoreCompactFailureTotal` 计数后**仍重试装载**（契约 13：不构成新
   *  fail-closed 死锁）；仍失败才向上抛（外层折 db-unavailable）。禁前置全量聚合探测（v2.2 证伪）。 */
  private static readonly RETRYABLE_HYDRATION_CODES = new Set(['P2028', 'P1008']);   // v2.4：P2024 移出（池饥饿）
  private isRetryableHydrationError(e: unknown): boolean {
    const code = (e as { code?: string })?.code;
    // code 存在即终判（不走 message 回退）：P2024 的排除不得依赖 Prisma 措辞——未来消息若改成
    // "connection pool timeout" 字样，message 回退会把池饥饿重新拉进自愈集=饥饿期零成功率纯放大
    if (code != null) return CanvasDocUpdateRepository.RETRYABLE_HYDRATION_CODES.has(code);
    return e instanceof Error && /timeout/i.test(e.message);
  }

  async hydrateWithRecovery(projectId: string): Promise<HydrationRow> {
    try {
      return await this.loadForHydration(projectId);
    } catch (first) {
      if (!this.isRetryableHydrationError(first)) throw first;
      // Y6 T16（spec §3.2「维护关闸的接线」第 3 条）：调 compact 前读行级关闸——维护窗内冻结/换代
      // 进行中不做全量重放自愈（冻结期新连接被 4413 拒绝，理论不可达——写上避免白做一次全量重放）。
      // 读闸有独立 try/catch：读闸自身失败时 compact 根本没跑，不得计入 yjsStoreCompactFailureTotal /
      // 发 hydrate-compact-failed；fail-open 语义=跳过 compact、仍按收紧预算重试装载（契约 13：
      // 不构成新 fail-closed）。
      let gated = true;   // 初值=跳过（读闸失败 fail-open：未知状态不做自愈重放）
      try {
        const row = await this.prisma.canvasDoc.findUnique({ where: { projectId }, select: { maintenanceId: true } });
        gated = row?.maintenanceId != null;
        if (gated) this.logger.warn(`hydrate recovery compact skipped during maintenance for ${projectId}（maintenanceId=${row?.maintenanceId}）——hydration retry proceeds`);
      } catch (gateErr) {
        this.logger.warn(`hydrate recovery maintenance gate read failed for ${projectId}——compact skipped, hydration retry proceeds: ${(gateErr as Error).message}`);
      }
      if (!gated) {
        try {
          await this.compact(projectId, { timeoutMs: 6_000, maxWaitMs: 1_000 });
        } catch (compactErr) {
          yjsStoreCompactFailureTotal.inc();
          this.logger.warn(`hydrate recovery compact failed for ${projectId}: ${(compactErr as Error).message}`);
          captureCollabException(compactErr, { docName: `project:${projectId}`, reason: 'hydrate-compact-failed', connectionId: '-' });   // T11：自愈 compact 放弃（契约 13：仍重试装载）
        }
      }
      return this.loadForHydration(projectId, { timeoutMs: 2_000, maxWaitMs: 500 });   // 重试一次；仍失败向上抛
    }
  }

  async count(projectId: string): Promise<number> {
    return this.prisma.canvasDocUpdate.count({ where: { projectId } });
  }

  /** C2-2a（plan Task C2-2 捕获侧）：canary pin 坐标读面（worker verify 重放输入——C2-2b 消费；
   *  红⑤-a 断言「pin 存活期仍可读」同面）。快照 PK 行（缺行=genesis 回退折空 state）+增量区间
   *  (stateSeq, pgSeqAt] 分页尾——pin 坐标由捕获协议② 保证 stateSeq≤pgSeqAt∧行存活（pin 存活
   *  谓词挡 prune/purge）。单 RR 事务（readConsistent 同族——指针快照+尾集一致快照读）。 */
  async readAt(
    projectId: string,
    generation: number,
    snapshotRev: bigint,
    pgSeqAt: bigint,
  ): Promise<{ state: Buffer | null; stateSeq: bigint; updates: Buffer[] }> {
    return this.prisma.$transaction(
      async (tx) => {
        const snap = await tx.canvasDocSnapshot.findUnique({
          where: { projectId_generation_snapshotRev: { projectId, generation, snapshotRev } },
          select: { state: true, stateSeq: true },
        });
        const state = snap?.state ?? null;   // genesis 回退坐标（rev 0）行缺=折空全量重放（readConsistent 防御同判）
        const updates: Buffer[] = [];
        let cursor = snap?.stateSeq ?? 0n;
        for (;;) {
          const page = await tx.$queryRaw<{ seq: bigint; update: Buffer }[]>`
            SELECT seq, update FROM "CanvasDocUpdate"
            WHERE "projectId" = ${projectId}::text AND generation = ${generation}::int
              AND seq > ${cursor}::bigint AND seq <= ${pgSeqAt}::bigint
            ORDER BY seq ASC LIMIT ${CanvasDocUpdateRepository.PAGE_ROWS}`;
          if (page.length === 0) break;
          for (const r of page) updates.push(r.update);
          cursor = page[page.length - 1].seq;
          if (page.length < CanvasDocUpdateRepository.PAGE_ROWS) break;
        }
        return { state, stateSeq: snap?.stateSeq ?? 0n, updates };
      },
      { isolationLevel: 'RepeatableRead', timeout: 8_000, maxWait: 2_000 },
    );
  }

  /** C3a-6（spec §0 水位不变量——第七轮 P0-5）：定代定水位装载（rebuild/漂移检测专用——**禁 live doc
   *  消费**：固定 generation G+pgSeq 上界 S 的 PG 前缀真值；vacuum 换代 pgSeq 不重置但内容变——换代行
   *  按代排除）。snapshot=代内 stateSeq<=S **最新**行（按坐标选取——非 readConsistent 的
   *  currentSnapshotRev 指针形：S 之下任意历史坐标可复现）；updates=(stateSeq,S] 同代尾（分页）。
   *  单 RR 事务（readConsistent 同族——快照与尾集一致快照读）；无快照行=折空全量重放（内容安全）。
   *  raw SQL 规则：bigint 参数一律显式 ::bigint。 */
  async loadForHydrationAt(
    projectId: string,
    at: { generation: number; pgSeq: bigint },
  ): Promise<{ state: Buffer | null; stateSeq: bigint; updates: Buffer[] }> {
    return this.prisma.$transaction(
      async (tx) => {
        const snap = await tx.$queryRaw<{ state: Buffer; stateSeq: bigint }[]>`
          SELECT state, "stateSeq" FROM "CanvasDocSnapshot"
          WHERE "projectId" = ${projectId}::text AND generation = ${at.generation}::int AND "stateSeq" <= ${at.pgSeq}::bigint
          ORDER BY "stateSeq" DESC, "snapshotRev" DESC LIMIT 1`;
        const updates: Buffer[] = [];
        let cursor = snap[0]?.stateSeq ?? 0n;
        for (;;) {
          const page = await tx.$queryRaw<{ seq: bigint; update: Buffer }[]>`
            SELECT seq, update FROM "CanvasDocUpdate"
            WHERE "projectId" = ${projectId}::text AND generation = ${at.generation}::int
              AND seq > ${cursor}::bigint AND seq <= ${at.pgSeq}::bigint
            ORDER BY seq ASC LIMIT ${CanvasDocUpdateRepository.PAGE_ROWS}`;
          if (page.length === 0) break;
          for (const r of page) updates.push(r.update);
          cursor = page[page.length - 1].seq;
          if (page.length < CanvasDocUpdateRepository.PAGE_ROWS) break;
        }
        return { state: snap[0]?.state ?? null, stateSeq: snap[0]?.stateSeq ?? 0n, updates };
      },
      { isolationLevel: 'RepeatableRead', timeout: 8_000, maxWait: 2_000 },
    );
  }

  /** Y0b-4 T9a（Q-U v6 报告1 P1-2/报告2 G-3）：vacuum ⑥ 单事务——快照代际替换。
   *  首行 lockProject（T10 后仅 vacuumReplace 消费——T27 状态机化收口）；被删增量行精确
   *  取号基准=锁内实读行集（禁 0/GREATEST 包装——canvas-doc-insert-ratchet 红线）；expected
   *  行数守卫=④ 读与锁内读之间有并发 append ⇒ 中止（行集在锁协议下只增不删〔append-only+
   *  compact 排队〕——长度相等即同一集合）。
   *  T12 收口 I1.2：锁内实读 generation 复核（头注「漂移即整体中止」的缺落实装）——
   *  锁内头行 generation ≠ 调用方传入 expectedGeneration（vacuumCore ④ 装载读行值——post-quiesce，
   *  复核窗口=④→⑥）⇒ 并发换代窗（跨进程 CLI/另一 vacuumer）⇒ 返回 aborted 档整体中止
   *  （先于任何写=事务提交零变更）。
   *  Y1c T11（快照权威过渡形态）：CanvasDoc.state/stateSeq 列退役——真空态字节落 **CanvasDocSnapshot
   *  (g+1, rev 0)**（新代权威快照，stateHash 同 genesis 口径）+指针 currentSnapshotRev=0+purgeBelowSeq
   *  清档（行已同事务整删）+generation 落列+按 projectId 整删。
   *  Y1c T12（换代通道定形——I2 三对齐**落定形态=跨代连续 seq**）：①新代快照 stateSeq=旧代 maxSeq
   *  （连续语义唯一自洽形——与 ②C1① 播种面〔seedWalSeqFromPg pgSeq+1 不分代/boot+装载两缝〕与
   *  spool.switchGeneration〔T12 起计数器/水位保留不重置〕三方单源对齐；「换代 walSeq 自 1 重起」
   *  形态废止——并存=新代帧落旧基线之下→readConsistent 尾谓词跳过=C1 重置链复刻）；③pgSeq/
   *  walCheckpointSeq **不重置**（连续 seq 下载入尾/compact 前缀/purgeBelow 谓词跨代单调恒成立；
   *  spec §4.4「水位重置」=T27 维护状态机 SWITCHING 事务单入口语义——本处为其 rebuild payload
   *  预演，快照替换+purgeBelow 清档两义务已兑现）。「水位重置预演」=本形态。
   *  T12（偏离 27）：preVacuumSv 参数/列写随 SV 代际门退役删除（迁移 20261024160000——世代执法
   *  =docName 段 auth/load 双校验）。 */
  async vacuumReplace(
    projectId: string,
    state: Buffer,
    expectedRowCount: number,
    expectedGeneration: number,
    /** Y1c T27：同事务钩（SWITCHING stage 写与换代 DB 族同生共死——appendBatch inTx 先例；
     *  消费方=CollabMaintenanceService.switchingStage）。 */
    inTx?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<{ generation: number } | { aborted: 'generation-drift'; dbGeneration: number } | { aborted: 'gate-frozen' } | { aborted: 'canary-pin-active' }> {
    let gateReject: OpsGateCompactReject | null = null;   // C2-1：前置 gate 检查拒档（提交后计数）
    const r = await this.prisma.$transaction(
      async (tx) => {
        await lockProject(tx, projectId);
        // C4-b（R15 fence 补位——appendBatch 同款）：DELETING 项目真空替换拒绝（ErasureContext 内
        // 豁免）；锁序②位。maintenance SWITCHING 通道对 DELETING 项目就此关闭（擦除域独占写）。
        await fenceProject(tx, projectId);
        // C2-1（plan Task C2-1）：换代真空替换前置 gate 检查（FROZEN 拒=aborted 档零写）——
        // FOR SHARE 两行校验与 compact ③ 发布事务同族（freeze UPDATE 互斥+行数==2 闭集）；
        // 锁序=advisory→gate 行→doc 行（compact ③ 无 advisory=gate→doc 行——两序无环）。
        const gate = await checkOpsGateCompactForShare(tx, projectId);
        if (!gate.ok) {
          gateReject = gate.result;
          return { aborted: 'gate-frozen' as const };
        }
        // C2-2b（C2-2a 评审 P1 骑手·freeze 实弹前置）：gate 检查与 pin 探测之间补 CanvasDoc
        // FOR UPDATE——镜像 compact ③ 发布事务的 doc 行锁（锁序 advisory→gate→doc 行——无环）。
        // 位次竞态根除：T1 捕获事务持 FOR SHARE 未提交（pin 未插）⇒ T2 在**此处**阻塞（修前=直落
        // upsert 处阻塞，pin 探测已过）→ T1 提交后 pin 对 T2 可见 → defer 非整删；反向 T2 先持
        // FOR UPDATE ⇒ T1 捕获 FOR SHARE 阻塞至换代提交 → 漂移守卫按新 generation 拒（零 pin）。
        // canary 侧零改动（C2-2a 捕获协议 ① 的 FOR SHARE 即互斥面）。
        await tx.$queryRaw<{ generation: number }[]>`
          SELECT generation FROM "CanvasDoc" WHERE "projectId" = ${projectId}::text FOR UPDATE`;
        // C2-2a（红⑤-b）：canary pin 存活谓词进 vacuumReplace 事务——换代整删增量行+快照换代会
        // 使 pin 坐标 (generation,snapshotRev,pgSeqAt] 全域失锚（readAt 撕裂），pin 存活期 defer
        // 本轮（先于任何写=零换代零删行；pin TTL 15min 上界——defer 非死锁，过期后重试照常）。
        const pin = await tx.$queryRaw<{ x: number }[]>`
          SELECT 1 AS x FROM "CanaryPin"
          WHERE "projectId" = ${projectId}::text AND "expiresAt" > now() LIMIT 1`;
        if (pin.length > 0) return { aborted: 'canary-pin-active' as const };
        const liveRows = await tx.canvasDocUpdate.findMany({
          where: { projectId },
          orderBy: { seq: 'asc' },
          select: { projectId: true, generation: true, seq: true },
        });
        if (liveRows.length !== expectedRowCount) {
          // T27 收口 M-1(quality)：drift throw 附锁内实读 dbGeneration（消费方 roll-forward 判据真值——
          // 修前恒由 catch 侧回填 sourceGeneration=恒假死分支）
          const driftHead = await tx.canvasDoc.findUnique({ where: { projectId }, select: { generation: true } });
          throw Object.assign(new Error('vacuum 增量行集在锁内漂移（读后有并发写——中止重试）'), { vacuumRowsDrifted: true, dbGeneration: driftHead?.generation ?? expectedGeneration });
        }
        const liveDoc = await tx.canvasDoc.findUnique({ where: { projectId }, select: { generation: true, schemaVersion: true, vacuumEpoch: true, currentSnapshotRev: true } });
        // I1.2：锁内 generation 复核——≠expectedGeneration（调用方 ④ 装载读行值）⇒ aborted 档（先于任何写=DB 零变更）
        const dbGeneration = liveDoc?.generation ?? 0;
        if (dbGeneration !== expectedGeneration) {
          return { aborted: 'generation-drift' as const, dbGeneration };
        }
        // 取号基准：有行=末行 seq；零行=当前指针快照 stateSeq（锁内实读——禁 0/GREATEST 包装）
        const curSnap = liveDoc
          ? await tx.canvasDocSnapshot.findUnique({
              where: { projectId_generation_snapshotRev: { projectId, generation: liveDoc.generation, snapshotRev: liveDoc.currentSnapshotRev } },
              select: { stateSeq: true },
            })
          : null;
        const maxSeq = liveRows.length > 0 ? liveRows[liveRows.length - 1].seq : (curSnap?.stateSeq ?? 0n);
        const generation = dbGeneration + 1;   // I1.2 复核后锁内实读单源（=expectedGeneration+1）
        // T12：vacuumEpoch=纯遥测计数列（spec §2 v5-5「不做任何 fence」——每次真空 +1；快照行随行携带）
        const vacuumEpoch = (liveDoc?.vacuumEpoch ?? 0) + 1;
        // 新代权威快照 (g+1, rev 0)：真空态字节（快照权威——T11 起 CanvasDoc 不再承载 doc 态列）
        await tx.canvasDocSnapshot.upsert({
          where: { projectId_generation_snapshotRev: { projectId, generation, snapshotRev: 0n } },
          create: {
            projectId, generation, snapshotRev: 0n, stateSeq: maxSeq, state,
            stateHash: createHash('sha256').update(state).digest('hex'),
            vacuumEpoch,
            schemaVersion: liveDoc?.schemaVersion ?? CANVAS_DOC_SCHEMA_VERSION,
          },
          update: {},
        });
        await tx.canvasDoc.upsert({
          where: { projectId },
          // C3a-8（spec §3.2-3 恢复四路 vacuum 腿）：换代内容变（pgSeq 不重置）——同事务置 dirty，
          // 任何增量投影成功不得推 binding 水位；清 dirty 唯一路径=全量 rebuild（定代重放）。
          update: { generation, vacuumEpoch, currentSnapshotRev: 0n, purgeBelowSeq: null, bindingsDirty: true },
          create: { projectId, generation, vacuumEpoch, bindingsDirty: true },
        });
        // 锁内实读=该项目全部增量行（append-only+compact 排队）——按 projectId 整删（行集=被删集等价）
        await tx.canvasDocUpdate.deleteMany({ where: { projectId } });
        // C3-0 评审 I-1：换代语义=主表全代整删——侧表同域随删（生命周期契约：purgeBelow 是 generation
        // 域、C4-3 是 scope 域，换代两域均不覆盖旧代侧表行；注释登记于 schema CanvasDocCoalesced 头注同源）。
        await tx.canvasDocCoalesced.deleteMany({ where: { projectId } });
        if (inTx) await inTx(tx);
        return { generation };
      },
      { timeout: 10_000, maxWait: 2_000 },
    );
    if (gateReject) compactGateSkipTotal.inc({ result: gateReject });   // 无写返回路径=tx 已提交（计数挂提交后纪律）
    return r;
  }

  /** Y1c T11 compact 重写（plan Task 11——快照发布+WAL 清理）：快照只从 **PG 前缀**生成且只到
   *  **pgSeq**。五段管线：
   *   ⓪OpsGate 授权读（C2-1 两阶段读第一面——非事务快速判定）：三档拒（frozen/fail-closed）⇒
   *     gate-frozen 早退零重放；api maybeCompact+worker tick 两触发面经此统一被守。
   *   ①授权读（无事务）：CanvasDoc 行 {generation,pgSeq,currentSnapshotRev}——compact 授权=行锁+
   *     generation/pgSeq CAS（**不拿租约**——与写入方 lease 正交：worker 进程无租约照常 compact，
   *     并发单写者 append 推 pgSeq ⇒ 发布 CAS miss 正常折返）。
   *   ②前缀重放（worker 进程内存，无事务）：指针快照行 (g,currentSnapshotRev) + 增量尾
   *     (stateSeq0, pgSeq] 分页重放 → encodeStateAsUpdate canonical 编码（genesis 同口径字节形态）
   *     +SHA-256 stateHash。pendingStructs!=null → abandoned（P0 计数+ERROR 落本分支单点，**禁
   *     throw**——gateway/hydrate 两路 catch 会把它计入 compact_failure 污染 abandoned 告警线）。
   *   ③发布事务（短事务·默认 RC+行锁）：**首语句=OpsGate 两行 FOR SHARE 校验（C2-1 红③——freeze
   *     UPDATE 互斥+行数==2 校验，<2=fail-closed 拒零写）**；锁内复核三元组 {generation,pgSeq,rev} 未漂移
   *     （漂移=miss——写入方推进/并发 compact 已发布；正常折返非异常）→ INSERT CanvasDocSnapshot
   *     ON CONFLICT DO NOTHING（0 行=miss）→ 条件 UPDATE 指针 currentSnapshotRev+purgeBelowSeq
   *     **同事务持久**（WHERE 三元组 CAS=跨表不变量 Snapshot.stateSeq≤pgSeq 的发布事务内验证
   *     ——偏离 26 v5.2 非 CHECK：锁内 pgSeq 已复核且 stateSeq≡捕获 pgSeq ⇒ 提交时刻不变量恒真）。
   *     **失败保留原可用快照与 WAL 不提前清理**（发布前零删除；purgeBelowSeq 与指针同事务落定）。
   *   ④提交后分批删（worker 分批）：CanvasDocUpdate (projectId,generation,seq≤purgeBelowSeq) 批删
   *     （500/批）+保留策略收敛（当前代 top-2+旧代各 top-1——指针行恒保留）+snapshot gauge/duration。
   *  返回契约：empty=指针快照已覆盖 pgSeq（无前缀可折）；abandoned/miss 同上；gate-frozen=OpsGate
   *  门拒（⓪授权读∨③两行校验——红③ abandoned 零写档）；deletedRows=本次
   *  实删增量行数（发布后批删真值——Y0b-5 T10 口径承继）。opts 预算辖发布事务（重放/批删无事务）。
   *  触发面（T9 后收敛=takeActorLanded/维护直调点/装载自愈）经 maybeCompact 原位接入，不断链；
   *  worker 进程轮询触发面=CollabCompactPoller（COLLAB_ROLE worker 调度——启动续跑同载体）。 */
  private static readonly PURGE_BATCH_ROWS = 500;

  async compact(
    projectId: string,
    opts?: { timeoutMs?: number; maxWaitMs?: number },
  ): Promise<
    | { compacted: true; snapshotBytes: number; deletedRows: number; tombstoneBytes: number; snapshotRev: bigint; stateSeq: bigint; purgeBelowSeq: bigint }
    | { compacted: false; reason?: 'abandoned' | 'empty' | 'miss' | 'gate-frozen' }
  > {
    const t0 = Date.now();
    try {
      // ⓪ OpsGate 授权读（C2-1 两阶段读第一面——非事务快速判定：重放内存工作前早退；api
      //    maybeCompact 与 worker tick 两触发面经本方法统一被守）。fail-closed/frozen 同拒
      //    （compact_gate_skip_total 闭集分档）；发布事务提交前 frozen 到达由 ③ FOR SHARE 兜底（红③）。
      const gate = await readOpsGateCompact(this.prisma, projectId);
      if (!gate.open) {
        compactGateSkipTotal.inc({ result: gate.result });
        return { compacted: false, reason: 'gate-frozen' as const };
      }
      // ①授权读（无事务——真值即捕获值；漂移由 ③ 锁内复核收口）
      const head = await this.prisma.$queryRaw<{ generation: number; pgSeq: bigint; currentSnapshotRev: bigint }[]>`
        SELECT generation, "pgSeq", "currentSnapshotRev" FROM "CanvasDoc" WHERE "projectId" = ${projectId}::text LIMIT 1`;
      if (head.length === 0) return { compacted: false, reason: 'empty' as const };
      const g = head[0].generation, pg = head[0].pgSeq, rev0 = head[0].currentSnapshotRev;
      const snap0 = await this.prisma.canvasDocSnapshot.findUnique({
        where: { projectId_generation_snapshotRev: { projectId, generation: g, snapshotRev: rev0 } },
        select: { stateSeq: true },
      });
      const stateSeq0 = snap0?.stateSeq ?? 0n;
      if (pg <= stateSeq0) return { compacted: false, reason: 'empty' as const };   // 指针快照已覆盖 pgSeq

      // ②前缀重放（worker 进程内存——快照+增量尾 (stateSeq0, pgSeq] 全页推进，禁 take/LIMIT 截断集）
      const temp = createCanvasDoc();
      let replayed = 0;
      try {
        const snapState = await this.prisma.canvasDocSnapshot.findUnique({
          where: { projectId_generation_snapshotRev: { projectId, generation: g, snapshotRev: rev0 } },
          select: { state: true },
        });
        if (snapState?.state) Y.applyUpdate(temp, new Uint8Array(snapState.state));
        let cursor = stateSeq0;
        for (;;) {
          const page = await this.prisma.$queryRaw<{ seq: bigint; update: Buffer }[]>`
            SELECT seq, update FROM "CanvasDocUpdate"
            WHERE "projectId" = ${projectId} AND generation = ${g}::int AND seq > ${cursor}::bigint AND seq <= ${pg}::bigint
            ORDER BY seq ASC LIMIT ${CanvasDocUpdateRepository.PAGE_ROWS}`;
          if (page.length === 0) break;
          for (const r of page) Y.applyUpdate(temp, new Uint8Array(r.update));
          replayed += page.length;
          cursor = page[page.length - 1].seq;
          if (page.length < CanvasDocUpdateRepository.PAGE_ROWS) break;
        }
        if (hasPendingStructs(temp)) {
          yjsCompactAbandonedTotal.inc();
          this.logger.error(`compact abandoned (pendingStructs non-null) for ${projectId}——保留全部行与原快照，下次触发立即重试`);
          return { compacted: false, reason: 'abandoned' as const };   // 零写零删：原可用快照与 WAL 全保留
        }
        const newSnapshot = Buffer.from(Y.encodeStateAsUpdate(temp));   // canonical 编码（genesis 种子同形态）
        const tombstone = Y.encodeStateAsUpdate(temp, Y.encodeStateVector(temp));   // Y0b-5 T10 口径承继（全 SV 滤零 structs 段余量近似）
        const stateHash = createHash('sha256').update(newSnapshot).digest('hex');

        // ③发布事务（短事务：行锁+三元组 CAS+指针/purgeBelowSeq 同事务持久）
        let gateReject: OpsGateCompactReject | null = null;   // C2-1 红③：FOR SHARE 两行校验拒档（提交后计数——tx 回滚不虚计）
        const publish = await this.prisma.$transaction(
          async (tx) => {
            // C2-1（plan Task C2-1 红③）：发布事务首语句=OpsGate 两行 FOR SHARE 校验（与 freeze
            // UPDATE 互斥——授权读 pass 后提交前 frozen 到达 ⇒ 此处见 FROZEN ⇒ 拒零写 abandoned；
            // 行数≠2=fail-closed）。锁序=gate 行→CanvasDoc 行（vacuumReplace 同序——无环）。
            const gateTx = await checkOpsGateCompactForShare(tx, projectId);
            if (!gateTx.ok) {
              gateReject = gateTx.result;
              return { ok: false as const, reason: 'gate-frozen' as const };
            }
            // C4-b（R15 fence 补位——compact 发布③）：DELETING 项目发布拒绝（ErasureContext 内豁免）；
            // 锁序=gate 行→CanvasProject 行→doc 行（vacuumReplace 为 advisory→CanvasProject→gate→doc——
            // 分歧对〔gate 行 vs CanvasProject 行〕双方均 FOR SHARE 不互斥，无环结论成立）。
            await fenceProject(tx, projectId);
            // Q-M5（T11 双评审）TOCTOU 收口：schemaVersion/vacuumEpoch 读入 ③ 锁内（随 FOR UPDATE
            // 行锁同读——旧实现锁前无锁读，读-锁间隙换代/升级列写=快照行携带陈旧版本对）。
            const locked = await tx.$queryRaw<{ generation: number; pgSeq: bigint; currentSnapshotRev: bigint; schemaVersion: number | null; vacuumEpoch: number | null }[]>`
              SELECT generation, "pgSeq", "currentSnapshotRev", "schemaVersion", "vacuumEpoch" FROM "CanvasDoc"
              WHERE "projectId" = ${projectId}::text FOR UPDATE`;
            if (locked.length === 0) return { ok: false as const, reason: 'empty' as const };
            if (locked[0].generation !== g || locked[0].pgSeq !== pg || locked[0].currentSnapshotRev !== rev0) {
              return { ok: false as const, reason: 'miss' as const };   // 行锁+generation/pgSeq CAS 授权：写入方推进/并发 compact 已发布
            }
            const inserted = await tx.$queryRaw<{ snapshotRev: bigint }[]>`
              INSERT INTO "CanvasDocSnapshot" ("projectId", generation, "snapshotRev", "stateSeq", state, "stateHash", "vacuumEpoch", "schemaVersion", "createdAt")
              SELECT ${projectId}::text, ${g}::int, ${pg}::bigint, ${pg}::bigint, ${newSnapshot}, ${stateHash}::char(64), ${locked[0].vacuumEpoch ?? 0}::int, ${(locked[0].schemaVersion ?? CANVAS_DOC_SCHEMA_VERSION)}::int, now()
              ON CONFLICT DO NOTHING
              RETURNING "snapshotRev"`;
            if (inserted.length === 0) return { ok: false as const, reason: 'miss' as const };   // 同 rev 已在（并发发布者先到）
            // 指针短事务+purgeBelowSeq 同事务持久；条件 UPDATE=跨表不变量 Snapshot.stateSeq≤pgSeq 的
            // 发布事务内验证（WHERE pgSeq=捕获值 ⇒ 锁内 pgSeq 未动且 stateSeq≡pgSeq——非 CHECK，偏离 26 v5.2）
            const moved = await tx.$queryRaw<{ currentSnapshotRev: bigint }[]>`
              UPDATE "CanvasDoc" SET "currentSnapshotRev" = ${pg}::bigint,
                "purgeBelowSeq" = GREATEST(COALESCE("purgeBelowSeq", 0), ${pg}::bigint), "updatedAt" = now()
              WHERE "projectId" = ${projectId}::text AND generation = ${g}::int
                AND "pgSeq" = ${pg}::bigint AND "currentSnapshotRev" = ${rev0}::bigint
              RETURNING "currentSnapshotRev"`;
            if (moved.length === 0) return { ok: false as const, reason: 'miss' as const };
            return { ok: true as const };
          },
          { timeout: opts?.timeoutMs ?? 5_000, maxWait: opts?.maxWaitMs ?? 2_000 },
        );
        if (gateReject) compactGateSkipTotal.inc({ result: gateReject });   // 无写返回路径=tx 已提交（计数挂提交后纪律）
        if (!publish.ok) return { compacted: false, reason: publish.reason };

        // ④提交后 worker 分批删+保留策略（发布已落定——清理义务由 purgeBelowSeq 持久承载，中途崩=启动续跑）。
        // Q-M4（T11 双评审）：④段错误不再以 throw 逸出 compact()——发布已成功，throw 会被
        // maybeCompact/hydrateWithRecovery 两路 catch 计入 yjsStoreCompactFailureTotal 污染 compact
        // 失败告警线；改 WARN+独立计数（yjsCompactPurgeDeferredTotal），义务由 purgeBelowSeq 持久
        // 承载（boot/tick resumePurges 续跑——Q-M3 衰减前）。deletedRows=本次实删真值（清理被
        // 延迟=0——「发布成功+清理延迟」与「发布失败」在返回契约上可区分）。
        let deletedRows = 0;
        try {
          deletedRows = await this.purgeBelow(projectId, g, pg);
          await this.pruneSnapshots(projectId, g, pg);
          await this.dischargePurgeObligation(projectId, g);   // Q-M3：两段全成→义务衰减（boot 空转扫描收敛）
        } catch (err) {
          yjsCompactPurgeDeferredTotal.inc();
          this.logger.warn(`compact ④清理段延迟 for ${projectId}（发布已落定——义务由 purgeBelowSeq 持久承载，boot/tick 续跑）: ${(err as Error).message}`);
          captureCollabException(err, { docName: projectDocName(projectId), reason: 'compact-purge-deferred', connectionId: '-' });
        }
        docSnapshotBytes.set(newSnapshot.length);   // T11：snapshot 独立观测 gauge（发布成功单点）
        // Y6 T18（spec §3.4 第三行 / §0.4-5）：可见态重建触发数字·删除项残留档——判据与两指标
        // **在成功 return 之前**（temp 仍存活；发点=repository 内 ⇒ api maybeCompact 与 worker poller
        // 直调 compact 两侧对称）。失败四档不发（上面各 early return 已覆盖）。
        // 判据单源=isGcShellCandidate（纯函数，含 1MiB 下限 + floor(snapshotBytes×0.25)）。
        if (isGcShellCandidate(tombstone.length, newSnapshot.length)) {
          collabGcShellRebuildCandidateTotal.inc();
          yjsGcShellBytesGauge.set(tombstone.length);
        }
        // Y6 T19（spec §3.6 + §0.4-5）：双口径 histogram——每活节点快照字节，**成功 return 之前**
        // observe（temp 仍存活；活节点数=重放 doc 的 nodes.size，除零折 max(1,·)）。发点=repository
        // 内 ⇒ worker 直调 compact 与 api maybeCompact 两侧对称；失败档已在上面各 early return 覆盖。
        yjsSnapshotBytesPerLiveNode.observe(newSnapshot.length / Math.max(1, temp.getMap('nodes').size));
        return {
          compacted: true, snapshotBytes: newSnapshot.length, deletedRows, tombstoneBytes: tombstone.length,
          snapshotRev: pg, stateSeq: pg, purgeBelowSeq: pg,
        };
      } finally {
        temp.destroy();
      }
    } finally {
      docCompactionDuration.observe((Date.now() - t0) / 1000);   // 采集挂 finally（家族纪律）：throw 的慢尾恰是最该被看见的样本
    }
  }

  /** T11 提交后分批删（幂等·续跑安全）：删 (projectId,generation,seq≤below) 增量行——500/批循环。
   *  行集=发布事务折叠的前缀（≤purgeBelowSeq=新快照 stateSeq）——快照权威已覆盖其内容；被删集⊆
   *  被重放集由 purgeBelowSeq≡发布 stateSeq 构造保证。跨代行不删：**现行语义=跨代连续 seq（T12 落定
   *  ——I2/Q-I2 钉锚）**：旧代行由 vacuumReplace 换代事务**同事务整删**（本 generation 谓词=换代竞态
   *  窗防御）；连续 seq 下跨代行 seq 单调（新代帧承接旧代 maxSeq）——若未来改「换代自 1 重起」须同步
   *  把本谓词改新代域+新代快照重定基+C1① 播种分代，否则跨代同 seq 撞行（repository 本头注=偏离面
   *  钉锚——readConsistent 尾谓词无 generation 过滤**同为设计**：换代正确性由「插行代辖正确+旧代行
   *  同事务整删」构造性保证，非读侧过滤）。返回实删行数。 */
  async purgeBelow(projectId: string, generation: number, belowSeq: bigint): Promise<number> {
    let deleted = 0;
    for (;;) {
      // C2-2a（红⑤-a）：pin 存活谓词进删除语句——canary pin 保护区间 (stateSeq, pgSeqAt] 的增量行
      // 不删（readAt 重放输入面；捕获窗 FOR SHARE 使 pin 先于本 purge 可见）；区间外行照常批删。
      // Y6 T16（spec §3.2 收口 2 第 1 条）：正确性落 DELETE 谓词——调用方跳过（maybeCompact/resumePurges/
      // 旧代扫描）只是优化；闸在「调用方读闸→DELETE」之间被 REQUESTED 写入时，本谓词保证行不删
      // （deletedRows 契约=本次实删真值 ⇒ 闸持有期恒 0，批循环首轮即 break）。
      // 缺 CanvasDoc 头行 ⇒ EXISTS 不命中 ⇒ 一行不删（fail-safe；现行调用方恒有头行——compact 发布
      // 成功路径本身要求头行在场，resumePurges 扫描亦从 CanvasDoc 出发）。
      const r = await this.prisma.$queryRaw<{ n: number }[]>`
        WITH victims AS (
          SELECT ctid FROM "CanvasDocUpdate" u
          WHERE u."projectId" = ${projectId}::text AND u.generation = ${generation}::int AND u.seq <= ${belowSeq}::bigint
            AND EXISTS (SELECT 1 FROM "CanvasDoc" d WHERE d."projectId" = u."projectId" AND d."maintenanceId" IS NULL)
            AND NOT EXISTS (
              SELECT 1 FROM "CanaryPin" p
              WHERE p."projectId" = u."projectId" AND p."expiresAt" > now()
                AND u.seq > p."stateSeq" AND u.seq <= p."pgSeqAt"
            )
          ORDER BY seq ASC LIMIT ${CanvasDocUpdateRepository.PURGE_BATCH_ROWS}
        )
        DELETE FROM "CanvasDocUpdate" WHERE ctid IN (SELECT ctid FROM victims) RETURNING 1`;
      const n = r.length;
      deleted += n;
      if (n < CanvasDocUpdateRepository.PURGE_BATCH_ROWS) break;
    }
    // C3-0：侧表同 seq 区间顺带删（seq<=belowSeq——被吞行随其号段清理，审计行间衔接断点覆盖面
    // 随之退役；侧表基数=吞行频度故单语句无批删必要，PK 前缀 (projectId,generation,seq) 走索引）。
    // 擦除随 scope 批删归 C4-3（介质 registry 将列 CanvasDocCoalesced——本处仅 compact 清理域）。
    // C2-2a：pin 存活谓词同域（审计覆盖行随保护区间一致幸存——C3 审计域与 pin 读域连贯）。
    await this.prisma.$executeRaw`
      DELETE FROM "CanvasDocCoalesced" c
      WHERE c."projectId" = ${projectId}::text AND c.generation = ${generation}::int AND c.seq <= ${belowSeq}::bigint
        AND EXISTS (SELECT 1 FROM "CanvasDoc" d WHERE d."projectId" = c."projectId" AND d."maintenanceId" IS NULL)
        AND NOT EXISTS (
          SELECT 1 FROM "CanaryPin" p
          WHERE p."projectId" = c."projectId" AND p."expiresAt" > now()
            AND c.seq > p."stateSeq" AND c.seq <= p."pgSeqAt"
        )`;
    return deleted;
  }

  /** C3-1 单条 SQL CTE 审计（红① 三断言+两端侧表豁免——消费方=CollabAppendAuditWorker tick③）。
   *  聚合域=(projectId,generation) 行 seq>stateSeq（指针快照折空 0）：
   *   a) 行内密度 frameCount==seq−firstWalSeq+1；
   *   b) 行间衔接 next.firstWalSeq==cur.lastWalSeq+1 ∨ 断点区间 [cur+1, next.first−1] 全在
   *     CanvasDocCoalesced（missing_count=区间长度−覆盖数——索引区间扫；missing_sample≤20 惰性展开；
   *     next.first≤cur+1 重叠形态区间空=不判〔JS 夹面同判——号位碰撞归 walSeq tripwire 域〕）；
   *   c) 边界 min(first)==stateSeq+1 ∧ max(last)==pgSeq——**两端侧表豁免**（C3-0 评审 M-1/m-3 裁定）：
   *     首端缺行→[stateSeq+1, min(first)−1] 全在侧表即豁免（M-1：compact 后重启窗同字节重发→stateSeq+1
   *     号位帧被吞→侧表已覆盖但存活行 min(first)=stateSeq+2）；尾端缺行→[max(last)+1, pgSeq] 全在侧表
   *     即豁免（I-2：尾吞行 pgSeq>存活行 max(last)，侧表覆盖该号位）；区间空（min(first)<stateSeq+1 /
   *     max(last)>pgSeq=号位越界/行越水位）无豁免面=真违例（c_*_inv 档）。
   *  行集空（全吞/全 purge）→ c 不判（JS 夹面 if(rows.length>0) 同判）。红② purge 延迟窗：旧行被
   *  seq>stateSeq 过滤不参与（零假阳性非 skip）。只读——advisory 单飞/游标回写归 worker tick 域。
   *  输出量界：per 密度违例行/per 衔接对/边界各 1 行（缺失区间不逐 seq 展开——样本+计数）。 */
  static async auditAppendBatch(tx: Prisma.TransactionClient, ids: readonly string[], missingSampleCap = 20): Promise<AppendAuditViolation[]> {
    if (ids.length === 0) return [];
    return tx.$queryRaw<AppendAuditViolation[]>`
      WITH heads AS (
        SELECT d."projectId", d.generation, d."pgSeq", COALESCE(s."stateSeq", 0) AS "snapshotFloor"
        FROM "CanvasDoc" d
        LEFT JOIN "CanvasDocSnapshot" s
          ON s."projectId" = d."projectId" AND s.generation = d.generation AND s."snapshotRev" = d."currentSnapshotRev"
        WHERE d."projectId" = ANY(${ids}::text[])
      ),
      tail AS (
        SELECT u."projectId", u.generation, u.seq, u."firstWalSeq", u."frameCount", h."snapshotFloor", h."pgSeq"
        FROM "CanvasDocUpdate" u
        JOIN heads h ON h."projectId" = u."projectId" AND h.generation = u.generation
        WHERE u.seq > h."snapshotFloor"
      ),
      a_density AS (
        SELECT "projectId", generation, seq, "firstWalSeq", "frameCount", "snapshotFloor", "pgSeq"
        FROM tail WHERE "frameCount" <> seq - "firstWalSeq" + 1
      ),
      b_pairs AS (
        SELECT "projectId", generation, seq AS cur_last, "snapshotFloor", "pgSeq",
               LEAD("firstWalSeq") OVER w AS next_first
        FROM tail
        WINDOW w AS (PARTITION BY "projectId", generation ORDER BY seq)
      ),
      b_gaps AS (
        SELECT * FROM b_pairs WHERE next_first IS NOT NULL AND next_first <> cur_last + 1
      ),
      b_link AS (
        SELECT p."projectId", p.generation, p."snapshotFloor", p."pgSeq", p.cur_last, p.next_first,
          (p.next_first - p.cur_last - 1) - (SELECT count(*) FROM "CanvasDocCoalesced" c
            WHERE c."projectId" = p."projectId" AND c.generation = p.generation
              AND c.seq > p.cur_last AND c.seq < p.next_first) AS missing_count,
          (SELECT COALESCE(array_agg(g.s ORDER BY g.s), '{}'::bigint[])
            FROM (SELECT s FROM generate_series(p.cur_last + 1, p.next_first - 1) AS gs(s) LIMIT ${missingSampleCap}) g
            LEFT JOIN "CanvasDocCoalesced" c
              ON c."projectId" = p."projectId" AND c.generation = p.generation AND c.seq = g.s
            WHERE c."projectId" IS NULL) AS missing_sample
        FROM b_gaps p
      ),
      c_bounds AS (
        SELECT h."projectId", h.generation, h."snapshotFloor", h."pgSeq",
               MIN(t."firstWalSeq") AS min_first, MAX(t.seq) AS max_last
        FROM heads h
        JOIN tail t ON t."projectId" = h."projectId" AND t.generation = h.generation
        GROUP BY h."projectId", h.generation, h."snapshotFloor", h."pgSeq"
      ),
      c_head_inv AS (
        SELECT "projectId", generation, "snapshotFloor", "pgSeq", min_first FROM c_bounds WHERE min_first < "snapshotFloor" + 1
      ),
      c_head AS (
        SELECT b."projectId", b.generation, b."snapshotFloor", b."pgSeq", b.min_first,
          (b.min_first - 1 - b."snapshotFloor") - (SELECT count(*) FROM "CanvasDocCoalesced" c
            WHERE c."projectId" = b."projectId" AND c.generation = b.generation
              AND c.seq >= b."snapshotFloor" + 1 AND c.seq <= b.min_first - 1) AS missing_count,
          (SELECT COALESCE(array_agg(g.s ORDER BY g.s), '{}'::bigint[])
            FROM (SELECT s FROM generate_series(b."snapshotFloor" + 1, b.min_first - 1) AS gs(s) LIMIT ${missingSampleCap}) g
            LEFT JOIN "CanvasDocCoalesced" c
              ON c."projectId" = b."projectId" AND c.generation = b.generation AND c.seq = g.s
            WHERE c."projectId" IS NULL) AS missing_sample
        FROM c_bounds b WHERE b.min_first > b."snapshotFloor" + 1
      ),
      c_tail_inv AS (
        SELECT "projectId", generation, "snapshotFloor", "pgSeq", max_last FROM c_bounds WHERE max_last > "pgSeq"
      ),
      c_tail AS (
        SELECT b."projectId", b.generation, b."snapshotFloor", b."pgSeq", b.max_last,
          (b."pgSeq" - b.max_last) - (SELECT count(*) FROM "CanvasDocCoalesced" c
            WHERE c."projectId" = b."projectId" AND c.generation = b.generation
              AND c.seq > b.max_last AND c.seq <= b."pgSeq") AS missing_count,
          (SELECT COALESCE(array_agg(g.s ORDER BY g.s), '{}'::bigint[])
            FROM (SELECT s FROM generate_series(b.max_last + 1, b."pgSeq") AS gs(s) LIMIT ${missingSampleCap}) g
            LEFT JOIN "CanvasDocCoalesced" c
              ON c."projectId" = b."projectId" AND c.generation = b.generation AND c.seq = g.s
            WHERE c."projectId" IS NULL) AS missing_sample
        FROM c_bounds b WHERE b.max_last < b."pgSeq"
      )
      SELECT v."projectId", v.generation, v."snapshotFloor", v."pgSeq", v.kind, v.row_seq, v.missing_count, v.missing_sample, v.note
      FROM (
        SELECT "projectId", generation, "snapshotFloor", "pgSeq", 'a-density' AS kind, seq AS row_seq,
               NULL::bigint AS missing_count, NULL::bigint[] AS missing_sample,
               format('frameCount=%s ≠ seq−firstWalSeq+1（firstWalSeq=%s）', "frameCount", "firstWalSeq") AS note
        FROM a_density
        UNION ALL
        SELECT "projectId", generation, "snapshotFloor", "pgSeq", 'b-link', NULL AS row_seq, missing_count, missing_sample,
               format('行间断点区间 [%s,%s] 缺 CanvasDocCoalesced 覆盖（行尾=%s→行首=%s）', cur_last + 1, next_first - 1, cur_last, next_first)
        FROM b_link WHERE missing_count > 0
        UNION ALL
        SELECT "projectId", generation, "snapshotFloor", "pgSeq", 'c-head', NULL, NULL::bigint, NULL::bigint[],
               format('首端违例：min(firstWalSeq)=%s 越过快照水位+1=%s（号位越界无豁免面）', min_first, "snapshotFloor" + 1)
        FROM c_head_inv
        UNION ALL
        SELECT "projectId", generation, "snapshotFloor", "pgSeq", 'c-head', NULL, missing_count, missing_sample,
               format('首端豁免区间 [%s,%s] 缺覆盖（min(firstWalSeq)=%s≠快照水位+1）', "snapshotFloor" + 1, min_first - 1, min_first)
        FROM c_head WHERE missing_count > 0
        UNION ALL
        SELECT "projectId", generation, "snapshotFloor", "pgSeq", 'c-tail', NULL, NULL::bigint, NULL::bigint[],
               format('尾端违例：max(lastWalSeq)=%s 越过 pgSeq=%s（行越水位无豁免面）', max_last, "pgSeq")
        FROM c_tail_inv
        UNION ALL
        SELECT "projectId", generation, "snapshotFloor", "pgSeq", 'c-tail', NULL, missing_count, missing_sample,
               format('尾端豁免区间 [%s,%s] 缺覆盖（max(lastWalSeq)=%s≠pgSeq）', max_last + 1, "pgSeq", max_last)
        FROM c_tail WHERE missing_count > 0
      ) v
      ORDER BY v."projectId", v.generation, v.kind, v.row_seq`;
  }

  /** T11 保留策略：当代 top-K（K=`COLLAB_COMPACT_SNAPSHOT_KEEP`，缺省 2）+旧代保留窗
   *  `current-N ≤ generation < current` 各代 MAX(rev) 一份+更早代整代删（N=
   *  `COLLAB_COMPACT_SNAPSHOT_OLD_GENERATIONS`，缺省 2）——Y6 T15 把 T7 的「top-2/各代 MAX」
   *  扩为 K/N（spec §3.2/§0.4-2）。
   *  指针行恒保留（两式删除域均排除 top 集合；currentSnapshotRev∈当代 top-1）。
   *  C2-2a（红⑤-a）：pin 存活谓词进删除语句——canary pin 坐标引用的快照行不删（readAt 快照 PK
   *  读面；pinned 快照落出 top-K 的发布窗内由本谓词幸存，pin 过期后下轮 resumePurges 收敛）。
   *  Y6 T7（spec §3.3.1 A5 / 用例 45①）：**两段式**——先对候选行取行锁（`FOR NO KEY UPDATE`，
   *  与恢复请求事务里校验 #3 的 `FOR SHARE` 在同一行上互斥：请求持锁未提交时本段在此等待；
   *  用 NO KEY 档而非 FOR UPDATE：只与 SHARE/NO KEY UPDATE/UPDATE 冲突，不与外键的 KEY SHARE 冲突），
   *  再单独发 DELETE（新语句=新快照）。单语句 DELETE 做不到：被行锁挡住的 DELETE 走
   *  EvalPlanQual 只重判**目标行**谓词，`NOT EXISTS(<op 子查询>)` 仍用语句起始快照 ⇒ 阻塞者
   *  提交后看不见它新插入的 op 行，照删目标行（PG16 真库实测）。第二段还带「未终态 restore
   *  目标行」保护谓词：请求先提交 ⇒ 新快照可见该 op ⇒ 目标行被排除（spec §0.4-2）。三个删除域
   *  （当代 top-K/保留窗各代 MAX/更早整代）同形各一对（候选锁+DELETE）；恢复可指向旧代快照——
   *  旧代两域同样是删除域，故豁免谓词三处齐全。
   *  **并发保证=per-project 串行化**：事务首句 `lockProject`（advisory xact 锁；本仓锁序①），
   *  故同项目同时最多一个 prune 处于两段式区间内——跨**锚点**（并发调用者传不同
   *  `currentGeneration`）的取锁序倒置结构性不成立（修前：T1 锚 5 先锁 gen5 再要 gen0-3、
   *  T2 锚 3 先锁 gen3 再要 gen0 ⇒ 40P01）。两条语句必须**同在本锁定事务内**（行锁跨语句存活
   *  才是两段式的意义；拆成两条 autocommit 语句＝没锁）。
   *  **指标 scope 规则**（`collab_snapshot_prune_deleted_total`，实删行数）：`current`=当代 top-K
   *  域；`old-generation`=旧代两域，**调用方传真实 `currentRev`**（poller 旧代扫描/resumePurges）；
   *  `sweep`=旧代两域，**`currentRev === 0n`**（`postSwitchActions` 换代后形态——新一代指针恒
   *  归 0，无需 currentRev 参与删除判定）。旧代两域一次调用只记一次（不双计）。 */
  async pruneSnapshots(projectId: string, currentGeneration: number, currentRev: bigint): Promise<void> {
    // K/N 一次读面（env 惰性读——调用期取值；三域共用同一对值，禁逐域重读漂移）
    const { keep, oldGenerations } = readCompactRetentionParams();
    const oldGenScope = currentRev === 0n ? 'sweep' : 'old-generation';
    const currentDeleted = await this.prisma.$transaction(async (tx) => {
      // 锁序①（R15 单源）：per-project advisory xact 锁——同项目 prune 串行化，消跨锚点锁序倒置。
      await lockProject(tx, projectId);
      // 第一段：当代候选行行锁（等恢复请求的 FOR SHARE；候选集=删除域超集即可，精确性交第二段）
      await tx.$queryRaw`
        SELECT s."snapshotRev" FROM "CanvasDocSnapshot" s
        WHERE s."projectId" = ${projectId}::text AND s.generation = ${currentGeneration}::int
          AND s."snapshotRev" < (
            SELECT COALESCE(MIN(t.rev), 0) FROM (
              SELECT "snapshotRev" AS rev FROM "CanvasDocSnapshot"
              WHERE "projectId" = ${projectId}::text AND generation = ${currentGeneration}::int
              ORDER BY "snapshotRev" DESC LIMIT ${keep}
            ) t
          )
        ORDER BY s."snapshotRev"
        FOR NO KEY UPDATE`;
      // 第一段（旧代保留窗）：删除域=窗内各代非最大 rev 的行（`< current` 防当代被收成一份）
      await tx.$queryRaw`
        SELECT s.generation, s."snapshotRev" FROM "CanvasDocSnapshot" s
        WHERE s."projectId" = ${projectId}::text
          AND s.generation < ${currentGeneration}::int
          AND s.generation >= ${currentGeneration - oldGenerations}::int
          AND s."snapshotRev" < (
            SELECT MAX(s2."snapshotRev") FROM "CanvasDocSnapshot" s2
            WHERE s2."projectId" = s."projectId" AND s2.generation = s.generation
          )
        ORDER BY s.generation, s."snapshotRev"
        FOR NO KEY UPDATE`;
      // 第一段（更早整代）：删除域=窗外旧代的全部行
      await tx.$queryRaw`
        SELECT s.generation, s."snapshotRev" FROM "CanvasDocSnapshot" s
        WHERE s."projectId" = ${projectId}::text
          AND s.generation < ${currentGeneration - oldGenerations}::int
        ORDER BY s.generation, s."snapshotRev"
        FOR NO KEY UPDATE`;
      // 第二段：当代真正删除（新语句快照 ⇒ NOT EXISTS 看得见先提交的 op）
      const cur = await tx.$executeRaw`
        DELETE FROM "CanvasDocSnapshot" s
        WHERE s."projectId" = ${projectId}::text AND s.generation = ${currentGeneration}::int
          AND s."snapshotRev" < (
            SELECT COALESCE(MIN(t.rev), 0) FROM (
              SELECT "snapshotRev" AS rev FROM "CanvasDocSnapshot"
              WHERE "projectId" = ${projectId}::text AND generation = ${currentGeneration}::int
              ORDER BY "snapshotRev" DESC LIMIT ${keep}
            ) t
          )
          AND NOT EXISTS (
            SELECT 1 FROM "CanaryPin" p
            WHERE p."projectId" = s."projectId" AND p.generation = s.generation
              AND p."snapshotRev" = s."snapshotRev" AND p."expiresAt" > now()
          )
          AND NOT EXISTS (
            SELECT 1 FROM "MaintenanceOperation" o
            WHERE o."projectId" = s."projectId" AND o.kind = 'restore'
              AND o.stage NOT IN ('COMPLETED', 'FAILED', 'ABORTED')
              AND o."restoreGeneration" = s.generation AND o."restoreSnapshotRev" = s."snapshotRev"
          )`;
      // 旧代保留窗：各代保留最大 rev 一份（vacuum 换代后的历史代快照收敛）
      const inWindow = await tx.$executeRaw`
        DELETE FROM "CanvasDocSnapshot" s
        WHERE s."projectId" = ${projectId}::text
          AND s.generation < ${currentGeneration}::int
          AND s.generation >= ${currentGeneration - oldGenerations}::int
          AND s."snapshotRev" < (
            SELECT MAX(s2."snapshotRev") FROM "CanvasDocSnapshot" s2
            WHERE s2."projectId" = s."projectId" AND s2.generation = s.generation
          )
          AND NOT EXISTS (
            SELECT 1 FROM "CanaryPin" p
            WHERE p."projectId" = s."projectId" AND p.generation = s.generation
              AND p."snapshotRev" = s."snapshotRev" AND p."expiresAt" > now()
          )
          AND NOT EXISTS (
            SELECT 1 FROM "MaintenanceOperation" o
            WHERE o."projectId" = s."projectId" AND o.kind = 'restore'
              AND o.stage NOT IN ('COMPLETED', 'FAILED', 'ABORTED')
              AND o."restoreGeneration" = s.generation AND o."restoreSnapshotRev" = s."snapshotRev"
          )`;
      // 更早整代删（pin 豁免同一套判据——不做特例判断；§3.2）
      const older = await tx.$executeRaw`
        DELETE FROM "CanvasDocSnapshot" s
        WHERE s."projectId" = ${projectId}::text
          AND s.generation < ${currentGeneration - oldGenerations}::int
          AND NOT EXISTS (
            SELECT 1 FROM "CanaryPin" p
            WHERE p."projectId" = s."projectId" AND p.generation = s.generation
              AND p."snapshotRev" = s."snapshotRev" AND p."expiresAt" > now()
          )
          AND NOT EXISTS (
            SELECT 1 FROM "MaintenanceOperation" o
            WHERE o."projectId" = s."projectId" AND o.kind = 'restore'
              AND o.stage NOT IN ('COMPLETED', 'FAILED', 'ABORTED')
              AND o."restoreGeneration" = s.generation AND o."restoreSnapshotRev" = s."snapshotRev"
          )`;
      return { cur, oldGen: inWindow + older };
    }, { timeout: 15_000, maxWait: 5_000 });   // 预算>请求事务上界（10s）——等待者不得比被等者先超时
    // 指标挂提交后（回滚不虚计；规范：current=当代域实删；old-generation|sweep=旧代两域实删合计）
    if (currentDeleted.cur > 0) collabSnapshotPruneDeletedTotal.inc({ scope: 'current' }, currentDeleted.cur);
    if (currentDeleted.oldGen > 0) collabSnapshotPruneDeletedTotal.inc({ scope: oldGenScope }, currentDeleted.oldGen);
    void currentRev;   // 指针行∈当代 top-1（rev 单调=pgSeq）——显式钉锚：删除域结构性排除指针行
  }

  /** Q-M3（T11 双评审）：清理义务衰减——purgeBelowSeq 在「分批删+保留策略两段全成」后置 null
   *  （义务闭环）。防随时间单调增长的空转扫描：resumePurges 的 NOT NULL 全量扫描在无衰减语义下
   *  恒命中全部已发布 doc（每 doc 每次发布 GREATEST 落定一次，永不清理）；衰减后稳态 boot/tick
   *  扫描=仅 kill 窗残留义务。幂等（WHERE IS NOT NULL——0 行 no-op）；换代竞态窗（vacuum 置
   *  null 后本 UPDATE 0 行）无害。
   *  C2-2a（红⑤-a）：pin 保护残余守卫——purgeBelow 被 pin 存活谓词跳过区间后仍有 ≤purgeBelowSeq
   *  行在场 ⇒ 不衰减（义务由 resumePurges 每 tick 续跑，pin 过期后收敛——「义务衰减+保护行滞留
   *  到无人再扫」的半闭环根除：compact ① empty 早退〔指针已覆盖 pgSeq〕不再触 ④，义务是唯一
   *  续跑通道）。 */
  private async dischargePurgeObligation(projectId: string, generation: number): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE "CanvasDoc" d SET "purgeBelowSeq" = NULL
      WHERE d."projectId" = ${projectId}::text AND d.generation = ${generation}::int AND d."purgeBelowSeq" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM "CanvasDocUpdate" u
          WHERE u."projectId" = d."projectId" AND u.generation = d.generation AND u.seq <= d."purgeBelowSeq"
        )`;
  }

  /** T11 启动续跑（kill 在指针发布后/分批删完成前 ⇒ 重启不丢清理义务）：扫全部 purgeBelowSeq 已
   *  持久化 doc，续跑批删+保留策略收敛。幂等（无残留行=no-op）；消费方=CollabCompactPoller
   *  onModuleInit（worker 进程）。返回续跑 doc 数（Q-M3 衰减后稳态=0——仅 kill 窗残留命中）。
   *  Y6 T14（spec §3.2 缺口A 修复 3/Ruling G）：扫描加 `maintenanceId IS NULL`——维护窗内该项目的
   *  purgeBelowSeq 义务留到终态清闸后由下一 tick 收敛（义务已持久，不丢）。 */
  async resumePurges(): Promise<number> {
    const pending = await this.prisma.$queryRaw<{ projectId: string; generation: number; purgeBelowSeq: bigint; currentSnapshotRev: bigint }[]>`
      SELECT "projectId", generation, "purgeBelowSeq", "currentSnapshotRev" FROM "CanvasDoc"
      WHERE "purgeBelowSeq" IS NOT NULL AND "maintenanceId" IS NULL`;
    for (const p of pending) {
      await this.purgeBelow(p.projectId, p.generation, p.purgeBelowSeq);
      await this.pruneSnapshots(p.projectId, p.generation, p.currentSnapshotRev);
      await this.dischargePurgeObligation(p.projectId, p.generation);   // Q-M3：两段全成→衰减（下轮扫描不再命中）
    }
    return pending.length;
  }

  /** C1①（T11 双评审 Critical）boot 播种读面：CanvasDoc (projectId,generation,pgSeq) 全集——gateway
   *  startCollabAfterLease init 步消费（逐行 spool.setProjectGeneration+spool.seedWalSeqFromPg——
   *  boot 三元组播种，**先于 replayAll**：generation 是回灌插行代辖单源〔C1' 复核 round-2 Critical——
   *  不播种则 genOf=??1 落错代×compact ② 代辖滤除=真空纪静默丢数据链〕；walSeq floor max 语义，段全
   *  回收项目计数器自 PG 真值重建，scan 面零段不可得）。单查询全表（CanvasDoc 每项目一行）。 */
  async pgSeqFloors(): Promise<Array<{ projectId: string; generation: number; pgSeq: bigint }>> {
    return this.prisma.$queryRaw`SELECT "projectId", generation, "pgSeq" FROM "CanvasDoc"`;
  }

  /** Y1c T12：schemaVersion⇒generation 启动断言（spec §2 v5-5「维持（违反拒绝启动）」——gateway
   *  boot init 消费，违例 throw=start-failed 有界重试不自动修复）。deploy 纪律：schema 硬切换
   *  （CANVAS_DOC_SCHEMA_VERSION bump）必伴随换代（generation++——docName/缓存键失效链）或行清理
   *  （reset-collab——本仓 schema 切换批既定「无迁移」纪律）。违例两类：
   *  ①schemaVersion≠current ∧ generation=0——旧 schema 残行未按纪律收口（换代或清理二选一）；
   *  ②schemaVersion>current——代码 downgrade 于数据（任何 generation 形态皆拒——新版数据结构
   *  不可由旧代码解释，per-row 版本门拒载=静默半服务，不如拒启显性）。 */
  async assertSchemaGenerationDiscipline(): Promise<void> {
    const violations = await this.prisma.$queryRaw<{ projectId: string; schemaVersion: number | null; generation: number }[]>`
      SELECT "projectId", "schemaVersion", generation FROM "CanvasDoc"
      WHERE ("schemaVersion" IS DISTINCT FROM ${CANVAS_DOC_SCHEMA_VERSION}::int AND generation = 0)
         OR "schemaVersion" > ${CANVAS_DOC_SCHEMA_VERSION}::int`;
    if (violations.length > 0) {
      throw Object.assign(
        new Error(`schemaVersion⇒generation 启动断言违反（${violations.length} 行——schema 硬切换未伴随换代/清理，或数据 schemaVersion 新于代码）：${violations.slice(0, 5).map((v) => `${v.projectId}(sv=${v.schemaVersion},g=${v.generation})`).join(',')}${violations.length > 5 ? '…' : ''}——拒启（deploy 纪律=换代或 reset-collab 清行）`),
        { schemaGenerationViolation: true },
      );
    }
  }
}
