// apps/api/src/modules/collab/collab-maintenance.service.ts
// Y1c T27（plan :354-361——spec §6.6 v5.4）：维护窗口+世代切换状态机（9 主段+2 终态——**单换代入口**）。
//
// ═══ 状态机（stage 单源=MaintenanceOperation；转移判定=shared canTransitionMaintenanceStage）═══
//   REQUESTED→FREEZING→DRAINING→DRAINED→EXPORTING→REBUILDING→SWITCHING→VERIFYING→COMPLETED
//                                     ↘FAILED（任意阶段：保持只读+告警+人工显式 resume——不自动恢复写）
//                                     ↘ABORTED（仅 SWITCHING 之前可 abort 解冻恢复）
//
// · REQUESTED=**同一 PG 事务**写 MaintenanceOperation+CanvasDoc.maintenanceId（行级关闸——UPDATE 拿
//   行锁 IS NULL 守卫；执行受理读 IS NULL 才放行〔rejectIfMaintenanceActiveInTx=受理落库事务内 FOR SHARE
//   复核——非 check-then-act〕；**先关入口再查/等 in-flight**：in-flight 判定范围=GenerationIntent/
//   ExecutionNodePlan+ExecutionOutbox/delivery·materialize 在飞/退款义务，drain 在 DRAINING 段等终态
//   或换代后 generation fence 显式拒绝〔v5.4⑯〕）。sensitive 操作同事务写 DocAuditEvent(kind='maintenance')。
// · FREEZING=进程内 freeze 面（isFrozen）+**4413 完整 close 投递**（附言①：stateless 载荷
//   {code:4413,reason:'maintenance-freeze',retryAfterMs}+hardClose 两段——T24 closeUpgradeTerminal 码
//   权威先例，禁只发 stateless 不关连接的半投递）。quota 冻结态先 thaw 回灌（beginVacuumEra ⓪ 段语义）。
// · DRAINING=等 spoolHeadSeq==pgSeq（actor flushThrough——freeze 拒**新连接帧**但 drain/维护帧通道照常：
//   准入链 ⓪ 冻结检查豁免 item.conn==null 帧〔红①〕）+in-flight drain（预算耗尽→FAILED 只读；vacuum
//   委托档 onDrainTimeout='abort'=SWITCHING 前显式 abort 解冻——中止恢复 P1-2 契约保持）+关空闲连接
//   （4413）+常驻释放（unload）。
// · EXPORTING=DocCodec canonical 导出（toReadModel records 真值）+exportRecordsHash 持久化
//   （DocAuditEvent.requestId=maintenanceId——重启后 VERIFYING 复核基准）+归档=SWITCHING 前
//   pg_dump --table 载体族（CanvasDoc/CanvasDocUpdate/CanvasDocSnapshot/MaintenanceOperation 四表
//   ——T27 spec 复核 M-2 软化口径：生产大库全量 dump 不现实）+PITR 常规备份兜底（T29 charter
//   承载；运维面操作说明落审计 payload）。
// · REBUILDING=fresh doc（新 clientID）重放 rebuild payload——canonical 模式=toReadModel→fillDoc；
//   vacuum 委托=调用方 buildRebuildPayload 回调（**T12 vacuumReplace 委托本状态机**：vacuum 只做 rebuild
//   payload〔红⑥〕；payload abort〔unsupported-root/equivalence-failed〕=SWITCHING 前净 abort）。
// · SWITCHING=**单 PG 事务只做 DB**：repo.vacuumReplace（lockProject+行集漂移守卫+锁内 generation 复核
//   +generation++〔跨代连续 seq——spoolHeadSeq/pgSeq 水位**保留不重置**〔T12 落定形态〕+purgeBelowSeq
//   清档+currentSnapshotRev 归 0 指针复位+插新代 Snapshot(g,rev0)〔快照基线=旧代 maxSeq 承接非归零〕
//   +旧代增量行同事务整删〕）+**同事务**写 stage=SWITCHING（inTx 钩——appendBatch 先例）。**提交成功后**
//   由本服务 close 4410（doc-vacuuming 换代通道载荷）+切 WAL namespace（spool.switchGeneration）+清进程
//   doc 态（close 失败无害：旧客户端重连被 generation auth 拒；**事务内禁 close**——网络关闭非事务性）。
//   崩溃窗：提交后未 close → 重启 stage=SWITCHING 已在档 → roll-forward（generation≥target 检出跳重切）。
// · VERIFYING=从 PG 重载新代 doc→toReadModel 与 exportRecordsHash 对比（等价复核）——失败=FAILED 只读
//   （已过提交点=只许 roll-forward：resume 重跑 VERIFYING）。
// · COMPLETED=单事务 {stage=COMPLETED+CanvasDoc.maintenanceId=NULL+audit}（解冻开放写）+feed 事件
//   doc.vacuumed{generation}（RuntimeFeedService @Optional——缺席跳过记日志）。
// · FAILED=**保持只读不超时自愈**（红③）：maintenanceId 不清+freeze 维持；resume=人工显式操作面动作
//   （post-SWITCHING FAILED→VERIFYING roll-forward 重开；pre-SWITCHING FAILED=新 operation 行）。
// · ABORTED=仅 SWITCHING 之前：单事务 {stage=ABORTED+maintenanceId=NULL}+解冻恢复。
// 每阶段幂等+attempt/leaseOwner/error 持久化（**重启从 PG stage 继续**——resumeActiveOnBoot 扫 ACTIVE
// 行重 freeze+续跑；freeze 进程内面随 boot 扫描重建，listen 前置位=窗口期新帧仍 4413）。空画布保头升代
// （头行在即升代——readModel 空集合法 rebuild payload）。
import { Injectable, Inject, Logger, Optional } from '@nestjs/common';
import { randomUUID, createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import * as Y from 'yjs';
import {
  CANVAS_DOC_SCHEMA_VERSION,
  CollabCloseCode,
  DOC_VACUUMING_TERMINAL_REASON,
  canTransitionMaintenanceStage,
  toReadModel,
  type MaintenanceStage,
} from '@flowweb/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { CanvasDocUpdateRepository, type HydrationRow } from './canvas-doc-update.repository';
import { CollabProjectActorService } from './collab-project-actor.service';
import { CollabSpoolService } from './collab-spool.service';
import { RuntimeFeedService } from './runtime-feed.service';
import { ProjectionBackfillRunner } from './projection-backfill.runner';   // C3a-8：vacuum 换代后 binding 回填入队
import { createCanvasDoc } from './canvas-doc.factory';
import { readCanvasDocHead } from './canvas-doc-head';   // 契约 1 豁免读面（缺头三态——CanvasDoc 头行读不绕 repository 装载单源）
import { stableStringify, exportTimelineView, exportThreadsView } from './collab-canary-semantic';   // Y4a T2：records hash 面 timelines 稳定序列化单源；Y4a T9：读回视图单源（三消费面同源）；Y4b T8：threads 腿同源
import { collabMaintenanceCloseTotal, collabMaintenanceRequestedTotal, collabMaintenanceStageAdvanceTotal } from './collab-maintenance.metrics';
import { collabRestoreDurationSeconds, collabRestoreTotal } from './collab-compact.metrics';   // Y6 T9（spec §0.4-5）：restore 三终态结果+时长
import { frameNodeIdsOf, alignLifecycleProjectionInTx } from './collab-restore-align.service';   // Y6 T9/T10（spec §3.3.2/§3.3.10）：恢复期望节点集单源+换代事务内生命周期对齐
import { fenceProject, lockProject } from './project-lock';

/** 4413 Retry-After（wire 载荷 retryAfterMs——T25 I-4 30s 档同口径）。 */
export const MAINTENANCE_FREEZE_RETRY_AFTER_MS = 30_000;
/** in-flight drain 默认预算（REST/CLI 面——vacuum 委托沿用 VACUUM_QUIESCE_TIMEOUT_MS 30s 量级）。 */
export const MAINTENANCE_DRAIN_DEFAULT_BUDGET_MS = 30_000;

/** 受理落库事务内行级关闸复核（非 check-then-act——⑧事务首句 FOR SHARE 行锁读：与 REQUESTED 的
 *  UPDATE 行锁在 CanvasDoc 同行互斥，先到先得；maintenanceId 在=typed throw→admit 503）。 */
export async function rejectIfMaintenanceActiveInTx(tx: Prisma.TransactionClient, projectId: string): Promise<void> {
  const head = await tx.$queryRaw<{ maintenanceId: string | null }[]>`
    SELECT "maintenanceId" FROM "CanvasDoc" WHERE "projectId" = ${projectId}::text FOR SHARE`;
  if (head[0]?.maintenanceId != null) {
    throw Object.assign(new Error(`MAINTENANCE_ACTIVE(maintenanceId=${head[0].maintenanceId})`), { maintenanceActive: true, maintenanceId: head[0].maintenanceId });
  }
}

/** host 最小接口（gateway 1 行转发族——bindHost 后置绑定先例；直构缺 host=无连接面维护〔CLI/离线形态〕）。 */
export interface CollabMaintenanceHost {
  readonly logger: Logger;
  /** 活 doc 连接快照（DR live doc connections——4413/4410 完整投递面；元素=库 Connection〔含 sendStateless〕）。 */
  docConnections(pid: string): unknown[];
  /** code 权威投递关闭（SG.hardClose——close 帧完整投递）。 */
  hardClose(conn: unknown, code: number, reason: string): void;
  /** quota 冻结 thaw+settle 等待（beginVacuumEra ⓪ 段语义——U-5 保命：冻结期客户端编辑 SyncStep1 回灌）。 */
  thawQuotaAndWait(pid: string): Promise<void>;
  isQuotaFrozen(pid: string): boolean;
  /** 进程 doc 态清理+常驻释放（DR.purgeDocState+tryRelease——旧代不跨换代窗）。 */
  releaseResidentDoc(pid: string): Promise<void>;
  /** WAL 段 namespace 切代（spool.switchGeneration——**事务提交后**；事务内禁切）。 */
  switchWalGeneration(pid: string, generation: number): Promise<void>;
  /** Y4a T2（spec §0 条 7）rebuildDocFaithful 单源消费缝：canonical 重建委托 DR 侧唯一拷贝器
   *  （gateway 1 行转发族——DR.rebuildDocFaithful；禁 canonical 自手搓第二套 fillDoc 拷贝器）。 */
  rebuildDocFaithful(source: Y.Doc): Y.Doc | null;
  /** Y6 T9（spec §3.3.2）：恢复重建的等价断言缝——与 vacuum 同一 DR 单源（gateway 1 行转发族
   *  DR.vacuumEquivalent；「把信任 fillDoc 变成验证 fillDoc」在恢复档同样必跑）。 */
  vacuumEquivalent(oldDoc: Y.Doc, newDoc: Y.Doc): boolean;
}

/** rebuild payload 提供方（vacuum 委托=shrink 注入 rebuildVacuumDoc+equivalence；canonical=本服务内置）。
 *  Y6 T9（spec §3.3.2）：`expectedNodes`=恢复档期望帧节点集（从重建前快照字节算出；T10 换代事务
 *  inTx 生命周期对齐消费）。vacuum 委托档不提供（缺省 undefined=不做对齐）。 */
export type BuildRebuildPayload = (ctx: { hydrate: HydrationRow; sourceGeneration: number }) => Promise<
  | { ok: true; state: Buffer; updateRowCount: number; expectedNodes?: ReadonlySet<string> }
  | { ok: false; reason: string }   // payload abort（unsupported-root/equivalence-failed）——SWITCHING 前净 abort
>;

export type MaintenanceRequestOutcome =
  | { ok: true; maintenanceId: string; stage: MaintenanceStage }
  | { ok: false; code: 'PROJECT_NOT_FOUND' | 'CANVAS_DOC_MISSING' | 'MAINTENANCE_ACTIVE' | 'IN_FLIGHT_EXECUTIONS' | 'IDEMPOTENCY_KEY_MISMATCH' | 'IDEMPOTENCY_PAYLOAD_MISMATCH' | 'FAILED_RESUME_REQUIRED' | 'RESTORE_GENERATION_STALE' | 'RESTORE_POINT_FUTURE' | 'RESTORE_POINT_UNAVAILABLE' | 'RESTORE_SNAPSHOT_CORRUPT' | 'RESTORE_SCHEMA_MISMATCH' | 'RESTORE_POINT_INVALID'; maintenanceId?: string };   // FAILED_RESUME_REQUIRED=T27 收口 I-1：post-SWITCHING FAILED 准确指引（resume roll-forward）；RESTORE_*/IDEMPOTENCY_PAYLOAD_MISMATCH=Y6 T6（spec §3.3.1 六项校验）

/** Y6 T6（spec §3.3.1）：恢复请求校验失败——**必须抛错让关闸事务回滚**（`return {ok:false}` 会提交
 *  孤儿闸：CanvasDoc.maintenanceId 指向从未创建的 op）。外层 catch 映射为 MaintenanceRequestOutcome。
 *  码域=闸后五校验（语法校验在事务前进，直接返回不抛）。 */
export type RestoreRequestCode = 'RESTORE_GENERATION_STALE' | 'RESTORE_POINT_FUTURE' | 'RESTORE_POINT_UNAVAILABLE' | 'RESTORE_SNAPSHOT_CORRUPT' | 'RESTORE_SCHEMA_MISMATCH';

export class RestoreRequestError extends Error {
  constructor(readonly code: RestoreRequestCode) {
    super(`RESTORE_REQUEST_REJECTED: ${code}`);
    this.name = 'RestoreRequestError';
  }
}

/** collab_maintenance_requested_total 的 result label 映射——**label 值是冻结值，禁静默改名**
 *  （外部 dashboards/alerts 按 label 匹配；改名=告警静默）。
 *  既有六码逐字保留基码 `78d0c532` 的实际拼写：`idempotency-key-mismatch` / `in-flight` 是显式连字符
 *  （两处裸字面量），`project_not_found` / `canvas_doc_missing` / `maintenance_active` /
 *  `failed_resume_required` 是 `out.code.toLowerCase()` 的下划线形态（同一表达式产出）。
 *  本批新码（无历史消费者）统一连字符形态（对齐 idempotency-key-mismatch 族）。 */
const REQUEST_RESULT_LABELS: Readonly<Record<string, string>> = {
  // —— 既有六码（冻结，禁改）——
  IDEMPOTENCY_KEY_MISMATCH: 'idempotency-key-mismatch',
  IN_FLIGHT_EXECUTIONS: 'in-flight',
  PROJECT_NOT_FOUND: 'project_not_found',
  CANVAS_DOC_MISSING: 'canvas_doc_missing',
  MAINTENANCE_ACTIVE: 'maintenance_active',
  FAILED_RESUME_REQUIRED: 'failed_resume_required',
  // —— Y6 T6 新码（统一连字符）——
  IDEMPOTENCY_PAYLOAD_MISMATCH: 'idempotency-payload-mismatch',
  RESTORE_POINT_INVALID: 'restore-point-invalid',
  RESTORE_GENERATION_STALE: 'restore-generation-stale',
  RESTORE_POINT_FUTURE: 'restore-point-future',
  RESTORE_POINT_UNAVAILABLE: 'restore-point-unavailable',
  RESTORE_SNAPSHOT_CORRUPT: 'restore-snapshot-corrupt',
  RESTORE_SCHEMA_MISMATCH: 'restore-schema-mismatch',
};

/** result label 解析（导出供 label 冻结测试消费——见 collab-maintenance-restore-request.int.spec ⑭）。 */
export function requestResultLabel(code: string): string {
  return REQUEST_RESULT_LABELS[code] ?? code.toLowerCase();   // 兜底：未来新码未登记时保底可见
}

/** 恢复请求坐标（api 层字符串形态→服务层 bigint 形态；语法校验在 request() 入口）。 */
export interface RestoreRequestCoords { generation: number; snapshotRev: bigint; confirmGeneration: number }

/** 幂等对账请求面（reconcileIdempotency 第二参——三路共用同一形状）。 */
interface IdempotencyExpectation {
  projectId: string;
  kind: 'maintenance' | 'restore';
  restore?: RestoreRequestCoords;
}

/** request() 事务返回值形状（reconcileIdempotency 命中为 ok:true+stage；新建行为 ok:true+generation）。 */
type TxRequestOutcome =
  | { ok: true; maintenanceId: string; stage: MaintenanceStage }
  | { ok: true; maintenanceId: string; generation: number }
  | Extract<MaintenanceRequestOutcome, { ok: false }>;

export type MaintenanceRunResult =
  | { result: 'completed'; generation: number }
  | { result: 'aborted'; stage: MaintenanceStage; detail?: string }
  | { result: 'failed'; stage: MaintenanceStage; error: string }
  | { result: 'not-found' };

/** in-flight 判定范围（v5.4⑯ 五面）——单 SQL 计数（真值 join；RefundObligation 无 projectId 经 intentRowId 锚项目）。 */
async function countInFlight(db: Prisma.TransactionClient | PrismaService, projectId: string): Promise<number> {
  const r = await db.$queryRaw<{ n: number }[]>`
    SELECT (
      (SELECT COUNT(*) FROM "GenerationIntent" gi WHERE gi."projectId" = ${projectId}::text AND gi.status IN ('RUNNING', 'UNKNOWN'))
      + (SELECT COUNT(*) FROM "ExecutionNodePlan" p JOIN "ExecutionRequest" r ON r.id = p."requestId"
          WHERE r."projectId" = ${projectId}::text AND r.state IN ('ADMITTED', 'EXECUTING') AND p.status IN ('PENDING', 'EXECUTING'))
      + (SELECT COUNT(*) FROM "ExecutionOutbox" o WHERE o."projectId" = ${projectId}::text AND o.state = 'PENDING')
      + (SELECT COUNT(*) FROM "MaterializeRun" m WHERE m."projectId" = ${projectId}::text AND m.state = 'RUNNING')
      + (SELECT COUNT(*) FROM "RefundObligation" ro WHERE ro.state = 'PENDING' AND ro."intentRowId" IN
          (SELECT id FROM "GenerationIntent" WHERE "projectId" = ${projectId}::text))
    )::int AS n`;
  return r[0]?.n ?? 0;
}

/** DocAuditEvent 快捷写（敏感操作审计——kind='maintenance' 单源词表）。 */
async function audit(tx: Prisma.TransactionClient, projectId: string, maintenanceId: string, userId: string, payload: Record<string, unknown>): Promise<void> {
  await tx.docAuditEvent.create({ data: { id: randomUUID(), projectId, kind: 'maintenance', userId, requestId: maintenanceId, payload: payload as never } });
}

@Injectable()
export class CollabMaintenanceService {
  private readonly defaultLogger = new Logger(CollabMaintenanceService.name);
  private host: CollabMaintenanceHost | null = null;
  /** freeze 进程内面（FREEZING 起、终态止；FAILED 维持——红③）。键=projectId。 */
  private readonly frozen = new Map<string, { maintenanceId: string; retryAfterMs: number }>();
  /** 单项目运行互斥（同 pid 并发 run 合并——REQUESTED 行级关闸已挡第二维护，此闸=run 重入防线）。 */
  private readonly running = new Map<string, Promise<MaintenanceRunResult>>();

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CanvasDocUpdateRepository) private readonly repo: CanvasDocUpdateRepository,
    @Optional() @Inject(CollabProjectActorService) private readonly actor?: CollabProjectActorService | null,
    @Optional() @Inject(CollabSpoolService) private readonly spool?: CollabSpoolService | null,
    @Optional() @Inject(RuntimeFeedService) private readonly feed?: RuntimeFeedService | null,
    /** C3a-8（spec §3.2-3 vacuum 腿）：换代后 binding 回填入队（Dirty 已随 vacuumReplace 同事务置位；
     *  入队=即时收敛；未注入（直构/测试）=null 无队列，候选由 runner 周期枚举兜底）。 */
    @Optional() @Inject(ProjectionBackfillRunner) private readonly bindingBackfill?: ProjectionBackfillRunner | null,
  ) {}

  bindHost(host: CollabMaintenanceHost): void { this.host = host; }

  /** SnapshotDocCache 失效晚绑（CollabDocumentService 经 gateway 构造=DI 环——shrink 构造器接线，
   *  其持 docs+maintenance 双面；旧代投影条目随换代失效——键含 g 自然 miss，本面=在飞旧 g 读防御）。 */
  private snapshotInvalidator: ((pid: string) => void) | null = null;
  attachSnapshotInvalidator(fn: (pid: string) => void): void { this.snapshotInvalidator = fn; }

  private get logger(): Logger { return this.host?.logger ?? this.defaultLogger; }

  // ═══ freeze 面（actor 准入链 ⓪ 消费——gateway 经 host 缝接线）═══

  isFrozen(pid: string): boolean { return this.frozen.has(pid); }
  freezeInfo(pid: string): { maintenanceId: string; retryAfterMs: number } | undefined { return this.frozen.get(pid); }

  /** 4413 完整 close 投递（附言①：stateless 载荷先行+hardClose 码权威——两段缺一=半投递红线）。 */
  private deliverFreezeClose(pid: string): void {
    const info = this.frozen.get(pid);
    if (!info || !this.host) return;
    for (const conn of this.host.docConnections(pid)) {
      try {
        (conn as { sendStateless?: (p: string) => void }).sendStateless?.(JSON.stringify({ code: CollabCloseCode.MAINTENANCE_FREEZE, reason: 'maintenance-freeze', retryAfterMs: info.retryAfterMs }));
      } catch { /* 已断——close 权威投递仍在 */ }
      try { this.host.hardClose(conn, CollabCloseCode.MAINTENANCE_FREEZE, 'maintenance-freeze'); } catch { /* 已断 */ }
      collabMaintenanceCloseTotal.inc({ code: String(CollabCloseCode.MAINTENANCE_FREEZE) });
    }
  }

  /** 4410 换代通道完整投递（SWITCHING 提交后——载荷 {generation,discardLocalCache:true}；close 失败无害：
   *  旧客户端重连被 generation auth 拒）。 */
  private deliverSwitchClose(pid: string, targetGeneration: number): void {
    if (!this.host) return;
    for (const conn of this.host.docConnections(pid)) {
      try {
        (conn as { sendStateless?: (p: string) => void }).sendStateless?.(JSON.stringify({ code: CollabCloseCode.GENERATION_SUPERSEDED, reason: DOC_VACUUMING_TERMINAL_REASON, generation: targetGeneration, discardLocalCache: true }));
      } catch { /* 已断 */ }
      try { this.host.hardClose(conn, CollabCloseCode.GENERATION_SUPERSEDED, DOC_VACUUMING_TERMINAL_REASON); } catch { /* 已断 */ }
      collabMaintenanceCloseTotal.inc({ code: String(CollabCloseCode.GENERATION_SUPERSEDED) });
    }
  }

  // ═══ REQUESTED（行级关闸——同一 PG 事务）═══

  /** 幂等对账（spec §0.4-3 三路共用）：同项目且 kind 与四坐标全同=返回在档 op；同项目任一不同=
   *  `IDEMPOTENCY_PAYLOAD_MISMATCH`；异项目=`IDEMPOTENCY_KEY_MISMATCH`（**响应不含对方 maintenanceId**）。 */
  private reconcileIdempotency(
    existing: { projectId: string; maintenanceId: string; stage: MaintenanceStage; kind: string; restoreGeneration: number | null; restoreSnapshotRev: bigint | null; restoreConfirmGeneration: number | null },
    opts: IdempotencyExpectation,
  ): { ok: true; maintenanceId: string; stage: MaintenanceStage } | { ok: false; code: 'IDEMPOTENCY_KEY_MISMATCH' | 'IDEMPOTENCY_PAYLOAD_MISMATCH' } {
    if (existing.projectId !== opts.projectId) return { ok: false, code: 'IDEMPOTENCY_KEY_MISMATCH' };   // 异项目：不带对方 maintenanceId
    const same =
      existing.kind === opts.kind &&
      (opts.restore == null
        // 四坐标全比（spec §0.4-3）：T2 的 CHECK 只强制 restore⇒四全非空，不拦 maintenance 带残留坐标——
        // 只比 restoreGeneration 会把「kind=maintenance 但有 restoreSnapshotRev/Confirm 残留」的损坏行
        // 误判成同载荷回放。
        ? existing.restoreGeneration == null && existing.restoreSnapshotRev == null && existing.restoreConfirmGeneration == null
        : existing.restoreGeneration === opts.restore.generation &&
          existing.restoreSnapshotRev === opts.restore.snapshotRev &&
          existing.restoreConfirmGeneration === opts.restore.confirmGeneration);
    if (!same) return { ok: false, code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' };
    return { ok: true, maintenanceId: existing.maintenanceId, stage: existing.stage };
  }

  /** 闸事务内的恢复点五校验（spec §3.3.1 #1-#5——**在 UPDATE 成功之后、create 之前**）。
   *  任一不过抛 typed error 让外层事务回滚（**禁 return {ok:false}**——会提交孤儿闸）。
   *  返回校验 #3 点读到的快照行 `stateSeq`（restoreStateSeq 抄它；请求体不传）。
   *  A5（Y6 T7）：校验 #3 的点读=**FOR SHARE**（`readSnapshotRowForShare` 显式传本事务 tx——
   *  锁活到本事务结束）；plain 读不取锁，剪枝的候选行锁等不到它。 */
  private async validateRestorePointInTx(
    tx: Prisma.TransactionClient,
    projectId: string,
    gatedGeneration: number,
    restore: RestoreRequestCoords,
  ): Promise<{ stateSeq: bigint }> {
    // #1 确认代=锁内 CanvasDoc.generation（rebalance 后重发=stale）
    if (restore.confirmGeneration !== gatedGeneration) throw new RestoreRequestError('RESTORE_GENERATION_STALE');
    // #2 快照代不得晚于当前代
    if (restore.generation > gatedGeneration) throw new RestoreRequestError('RESTORE_POINT_FUTURE');
    // #3 PK 点读快照行（缺行=404，不折空——恢复硬契约；A5：FOR SHARE 抗剪枝）
    const snapshot = await this.repo.readSnapshotRowForShare(tx, projectId, restore.generation, restore.snapshotRev);
    if (snapshot == null) throw new RestoreRequestError('RESTORE_POINT_UNAVAILABLE');
    // #4 字节自证（请求事务内校验过的字节与重建时读的一致——快照行零 UPDATE）
    if (createHash('sha256').update(snapshot.state).digest('hex') !== snapshot.stateHash) throw new RestoreRequestError('RESTORE_SNAPSHOT_CORRUPT');
    // #5 快照行自己的 schemaVersion（核 CanvasDoc 行=核当前代码版本，旧快照会被静默放行）
    if (snapshot.schemaVersion !== CANVAS_DOC_SCHEMA_VERSION) throw new RestoreRequestError('RESTORE_SCHEMA_MISMATCH');
    return { stateSeq: snapshot.stateSeq };
  }

  async request(opts: {
    projectId: string; idempotencyKey: string; requestedBy: string; source: 'rest' | 'cli' | 'vacuum';
    /** 「无在飞执行」前置（v5.4⑲ 切代前置——vacuum 委托档传入：in-flight 在场=拒，不进状态机）。 */
    requireNoInFlight?: boolean;
    leaseOwner?: string;
    /** Y6 T6（spec §3.3.1）：恢复坐标——存在即 kind='restore'。`snapshotRev` 在本层是 bigint
     *  （API 层字符串→控制器解析；语法校验见下）。 */
    restore?: RestoreRequestCoords;
  }): Promise<MaintenanceRequestOutcome> {
    // —— 入口语法校验（spec §3.3.1 收口 3）：**进事务前**，非法直返不开闸、零新行 ——
    if (opts.restore != null) {
      const { generation, snapshotRev, confirmGeneration } = opts.restore;
      const valid =
        Number.isSafeInteger(generation) && generation >= 0 &&
        Number.isSafeInteger(confirmGeneration) && confirmGeneration >= 0 &&
        typeof snapshotRev === 'bigint' && snapshotRev >= 0n;
      if (!valid) {
        collabMaintenanceRequestedTotal.inc({ source: opts.source, result: 'restore-point-invalid' });
        return { ok: false, code: 'RESTORE_POINT_INVALID' };
      }
    }
    const idem = await this.prisma.maintenanceOperation.findUnique({ where: { idempotencyKey: opts.idempotencyKey } });
    if (idem) {
      // 幂等键回放（§0.4-3 ①事务外 findUnique=已提交重放快路径）：同项目且 kind 与四坐标全同=返回在档
      // op；同项目任一不同=IDEMPOTENCY_PAYLOAD_MISMATCH；异项目=IDEMPOTENCY_KEY_MISMATCH。
      const reconciled = this.reconcileIdempotency(idem, { projectId: opts.projectId, kind: opts.restore ? 'restore' : 'maintenance', restore: opts.restore });
      if (!reconciled.ok) {
        collabMaintenanceRequestedTotal.inc({ source: opts.source, result: requestResultLabel(reconciled.code) });
        return reconciled;
      }
      collabMaintenanceRequestedTotal.inc({ source: opts.source, result: 'idempotent-replay' });
      return reconciled;
    }
    if (opts.requireNoInFlight) {
      const n = await countInFlight(this.prisma, opts.projectId);
      if (n > 0) {
        collabMaintenanceRequestedTotal.inc({ source: opts.source, result: 'in-flight' });
        return { ok: false, code: 'IN_FLIGHT_EXECUTIONS' };
      }
    }
    const maintenanceId = `mt-${randomUUID()}`;
    // 六列写入（spec §3.3.3）：kind 恒写；四坐标仅 restore 档（校验通过后才有 stateSeq——签名强制两者同现）；
    // restoreStateSeq 由闸内点读抄列。restoreTargetHash 两处都不写（REBUILDING 末才落）。
    const restoreIdentity = (restore: RestoreRequestCoords, stateSeq: bigint): Partial<Prisma.MaintenanceOperationUncheckedCreateInput> => ({
      restoreGeneration: restore.generation,
      restoreSnapshotRev: restore.snapshotRev,
      restoreStateSeq: stateSeq,
      restoreConfirmGeneration: restore.confirmGeneration,
    });
    let out: TxRequestOutcome;
    try {
      out = await this.prisma.$transaction(async (tx) => {
        // C4-b（R15 fence 接线）：维护请求=项目维写——首句 lockProject（advisory·锁序①——appendBatch
        // 同键 doc 序）→fenceProject（DELETING 抛 ProjectErasingError→MAINTENANCE 不可开新窗；ErasureContext
        // 内豁免）。锁序②位先于 CanvasDoc 行（gate UPDATE）。
        await lockProject(tx, opts.projectId);
        await fenceProject(tx, opts.projectId);
        // —— 行级关闸（先关入口）：UPDATE 拿 CanvasDoc 行锁，IS NULL 守卫=并发第二维护/与受理 FOR SHARE 互斥 ——
        const gated = await tx.$queryRaw<{ generation: number; pgSeq: bigint; schemaVersion: number | null }[]>`
          UPDATE "CanvasDoc" SET "maintenanceId" = ${maintenanceId}::text, "updatedAt" = now()
          WHERE "projectId" = ${opts.projectId}::text AND "maintenanceId" IS NULL
          RETURNING generation, "pgSeq", "schemaVersion"`;
        if (gated.length === 0) {
          const head = await readCanvasDocHead(tx, opts.projectId);
          if (head.status === 'missing') return { ok: false as const, code: 'CANVAS_DOC_MISSING' as const };
          const prevId = head.row.maintenanceId!;
          const prevOp = await tx.maintenanceOperation.findUnique({ where: { maintenanceId: prevId } });
          // 幂等对账（§0.4-3 ②0 行分支）：闸上已有那条 op 且 idempotencyKey 相同=同键对账；
          // 键不同才走 FAILED 接管/在档拒（prevOp 的键未必等于本次请求的键）。
          if (prevOp != null && prevOp.idempotencyKey === opts.idempotencyKey) {
            return this.reconcileIdempotency(prevOp, { projectId: opts.projectId, kind: opts.restore ? 'restore' : 'maintenance', restore: opts.restore });
          }
          if (prevOp != null && prevOp.stage === 'FAILED') {
            // Y1c T27 收口 I-1（双员收敛）：FAILED 恢复出口——pre-SWITCHING FAILED=新 op 接管
            //（旧行 status=SUPERSEDED+闸换新 id，同事务原子——单点修 REST/CLI/vacuum 三路；修前
            // PROJECT_NOT_FOUND 误报=项目受理永久 503 唯手工 SQL）；post-SWITCHING FAILED=拒+准确指引
            //（resume roll-forward——禁新行跳过 VERIFYING）。
            if (head.row.generation >= prevOp.targetGeneration) {
              return { ok: false as const, code: 'FAILED_RESUME_REQUIRED' as const, maintenanceId: prevId };
            }
            // 恢复档 FAILED 接管同样要重做五校验（锁内真值=head.row.generation——与常规档同语义）
            const takeover = opts.restore ? { restore: opts.restore, ...(await this.validateRestorePointInTx(tx, opts.projectId, head.row.generation, opts.restore)) } : null;
            await tx.maintenanceOperation.update({ where: { maintenanceId: prevId }, data: { status: 'SUPERSEDED' } });   // stage 恒 FAILED（11 值转移表冻结——终态无出边；SUPERSEDED=被接管标记，status 自由域）
            await tx.canvasDoc.updateMany({ where: { projectId: opts.projectId, maintenanceId: prevId }, data: { maintenanceId, updatedAt: new Date() } });
            await tx.maintenanceOperation.create({ data: {
              maintenanceId, projectId: opts.projectId, stage: 'REQUESTED', status: 'ACTIVE', attempt: 0,
              sourceGeneration: head.row.generation, targetGeneration: head.row.generation + 1,
              schemaVersion: head.row.schemaVersion ?? CANVAS_DOC_SCHEMA_VERSION, cutoffPgSeq: head.row.pgSeq,
              idempotencyKey: opts.idempotencyKey, leaseOwner: opts.leaseOwner ?? null,
              kind: opts.restore ? 'restore' : 'maintenance', ...(takeover ? restoreIdentity(takeover.restore, takeover.stateSeq) : {}),
            } });
            await audit(tx, opts.projectId, maintenanceId, opts.requestedBy, {
              stage: 'REQUESTED', source: opts.source, takeoverOf: prevId,
              sourceGeneration: head.row.generation, targetGeneration: head.row.generation + 1,
              cutoffPgSeq: String(head.row.pgSeq), note: 'FAILED 接管（I-1 收口——旧行 SUPERSEDED）',
            });
            return { ok: true as const, maintenanceId, generation: head.row.generation };
          }
          if (prevOp == null) return { ok: false as const, code: 'PROJECT_NOT_FOUND' as const };   // 孤儿闸（maintenanceId 指向不存在 op——数据损坏态保守拒；处置=人工核对）
          if (['COMPLETED', 'ABORTED'].includes(prevOp.stage)) return { ok: false as const, code: 'MAINTENANCE_ACTIVE' as const, maintenanceId: prevId };   // 终态行+闸在=终态清闸事务被绕过的损坏态——按关闸在拒
          return { ok: false as const, code: 'MAINTENANCE_ACTIVE' as const, maintenanceId: prevOp.maintenanceId };
        }
        const { generation, pgSeq, schemaVersion } = gated[0]!;
        // —— 闸已写上：恢复点五校验（spec §3.3.1 #1-#5）——任一不过抛错回滚，闸一并回滚 ——
        const checked = opts.restore ? { restore: opts.restore, ...(await this.validateRestorePointInTx(tx, opts.projectId, generation, opts.restore)) } : null;
        await tx.maintenanceOperation.create({ data: {
          maintenanceId, projectId: opts.projectId, stage: 'REQUESTED', status: 'ACTIVE', attempt: 0,
          sourceGeneration: generation, targetGeneration: generation + 1,
          schemaVersion: schemaVersion ?? CANVAS_DOC_SCHEMA_VERSION, cutoffPgSeq: pgSeq,
          idempotencyKey: opts.idempotencyKey, leaseOwner: opts.leaseOwner ?? null,
          kind: opts.restore ? 'restore' : 'maintenance', ...(checked ? restoreIdentity(checked.restore, checked.stateSeq) : {}),
        } });
        await audit(tx, opts.projectId, maintenanceId, opts.requestedBy, {
          stage: 'REQUESTED', source: opts.source, sourceGeneration: generation,
          targetGeneration: generation + 1, cutoffPgSeq: String(pgSeq),
          note: '归档=SWITCHING 前 pg_dump --table 四表（CanvasDoc/CanvasDocUpdate/CanvasDocSnapshot/MaintenanceOperation）+PITR 兜底（T27 spec M-2 软化口径——运维面操作说明随审计）',
        });
        return { ok: true as const, maintenanceId, generation };
      }, { timeout: 10_000, maxWait: 5_000 });
    } catch (err) {
      if (err instanceof RestoreRequestError) {
        // 恢复校验失败：事务已回滚（闸一并回滚）——映射为 outcome code
        collabMaintenanceRequestedTotal.inc({ source: opts.source, result: requestResultLabel(err.code) });
        return { ok: false, code: err.code };
      }
      if ((err as { code?: string }).code === 'P2002') {
        // A6 唯一约束兜底（spec §0.4-3 ③）：`create` 撞 `idempotencyKey @unique`=跨锁窗并发（不同项目
        // 才可能——同项目被 lockProject 串行进 0 行分支）。**捕获位置必须在事务回调之外**：P2002 抛出后
        // PG 事务已 abort，回调内 catch 只会让 Prisma 静默把 COMMIT 变成 ROLLBACK（随后任何查询 P2010），
        // 返回值看似成功而库零行。走到这里时事务已整笔回滚（闸/audit 一并撤销），故可在事务外重读在档行
        // 再对账：同项目且 kind 与四坐标全同=返回在档 op（不第二次换代）；同项目任一不同=
        // IDEMPOTENCY_PAYLOAD_MISMATCH；异项目=IDEMPOTENCY_KEY_MISMATCH（**不带对方 maintenanceId**）；
        // 重读不到=极端并发回滚（保守拒、不重试）。三路共用同一 reconcileIdempotency（T6 口径）。
        // 假设：本事务内的 create 只有 idempotencyKey 这**一个**唯一约束可撞（该表其余唯一面=主键
        // maintenanceId，由 randomUUID 生成、同事务内不重号）——故不按 err.meta.target 分列判定。
        const reread = await this.prisma.maintenanceOperation.findUnique({ where: { idempotencyKey: opts.idempotencyKey } });
        if (reread == null) {
          collabMaintenanceRequestedTotal.inc({ source: opts.source, result: requestResultLabel('PROJECT_NOT_FOUND') });
          return { ok: false, code: 'PROJECT_NOT_FOUND' };
        }
        const reconciled = this.reconcileIdempotency(reread, { projectId: opts.projectId, kind: opts.restore ? 'restore' : 'maintenance', restore: opts.restore });
        if (!reconciled.ok) {
          collabMaintenanceRequestedTotal.inc({ source: opts.source, result: requestResultLabel(reconciled.code) });
          return reconciled;
        }
        // 撞键者的 create 说明对方事务已提交（若对方回滚则本 INSERT 会成功）——按「已提交重放」计口径
        collabMaintenanceRequestedTotal.inc({ source: opts.source, result: 'idempotent-replay' });
        return reconciled;
      }
      throw err;   // 其余错误照原样抛（现行为不变）
    }
    collabMaintenanceRequestedTotal.inc({ source: opts.source, result: out.ok ? 'ok' : requestResultLabel(out.code) });
    return out.ok
      ? { ok: true, maintenanceId: out.maintenanceId, stage: 'stage' in out ? out.stage : 'REQUESTED' }
      : out;
  }

  // ═══ stage 推进原语（CAS——幂等续跑）═══

  private async readStage(maintenanceId: string): Promise<{ projectId: string; stage: MaintenanceStage; sourceGeneration: number; targetGeneration: number } | null> {
    const op = await this.prisma.maintenanceOperation.findUnique({ where: { maintenanceId }, select: { projectId: true, stage: true, sourceGeneration: true, targetGeneration: true } });
    return op ?? null;
  }

  /** CAS 推进（cur→to——cur 实时读取〔from 推导〕；0 行=他者已推进/终态→重读现值返回）。终态写入同事务
   *  清算（COMPLETED/ABORTED 清 maintenanceId；FAILED 持留=只读维持）。
   *  **SWITCHING 写入不在此**——换代 stage 写与 DB 族同事务（switchingStage inTx——事务回滚=stage 留
   *  REBUILDING 幂等重试；事务前 advance=回滚后 stage 已前移的错误形态）。 */
  private async advance(maintenanceId: string, to: MaintenanceStage, extra?: { drained?: boolean; detail?: Record<string, unknown> }): Promise<MaintenanceStage> {
    const cur = await this.readStage(maintenanceId);
    if (cur == null) return 'FAILED';
    if (!canTransitionMaintenanceStage(cur.stage, to)) {
      // 幂等重入（cur.stage===to=动作面重入）or 终态：返回现值（run 循环按现值分派）
      collabMaintenanceStageAdvanceTotal.inc({ to, result: 'cas-miss' });
      return cur.stage;
    }
    const from = cur.stage;
    if (to === 'COMPLETED' || to === 'ABORTED') {
      await this.prisma.$transaction(async (tx) => {
        // C4-b（写锁门禁——终态清闸写 CanvasDoc/MaintenanceOperation/DocAuditEvent）：lockProject
        // 先行（advisory；**不 fence**——终态清闸对 DELETING 项目放行=擦除 worker 排干面受益：
        // 闸清后 DRAINING 无 maintenanceId 残留；行写本身随 scope 批删）。
        await lockProject(tx, cur.projectId);
        const moved = await tx.maintenanceOperation.updateMany({ where: { maintenanceId, stage: from }, data: { stage: to, status: to } });
        if (moved.count === 0) return;
        await tx.canvasDoc.updateMany({ where: { projectId: cur.projectId, maintenanceId }, data: { maintenanceId: null } });
        await audit(tx, cur.projectId, maintenanceId, 'maintenance-service', { stage: to, ...(extra?.detail ?? {}) });
      });
    } else {
      const data: Record<string, unknown> = { stage: to, status: 'ACTIVE', attempt: { increment: 1 } };
      if (extra?.drained) data.drainedAt = new Date();
      // C4-b（写锁门禁）：stage 推进写同经锁事务（advance 面已按 projectId 序——advisory 先行）。
      await this.prisma.$transaction(async (tx) => {
        await lockProject(tx, cur.projectId);
        await tx.maintenanceOperation.updateMany({ where: { maintenanceId, stage: from }, data: data as never });
      });
    }
    collabMaintenanceStageAdvanceTotal.inc({ to, result: 'ok' });
    const after = await this.readStage(maintenanceId);
    return after?.stage ?? to;
  }

  private async persistError(maintenanceId: string, stage: MaintenanceStage, error: string): Promise<void> {
    const op = await this.prisma.maintenanceOperation.findUnique({ where: { maintenanceId }, select: { projectId: true } });
    if (!op) throw new Error(`PERSIST_ERROR_NO_OP: ${maintenanceId}（调用方不得报告「已 FAILED」）`);
    await this.prisma.$transaction(async (tx) => {
      await lockProject(tx, op.projectId);
      await tx.maintenanceOperation.updateMany({
        where: { maintenanceId, stage: { in: ['REQUESTED', 'FREEZING', 'DRAINING', 'DRAINED', 'EXPORTING', 'REBUILDING', 'SWITCHING', 'VERIFYING'] } },
        data: { stage: 'FAILED', status: 'FAILED', error: `${stage}: ${error}`.slice(0, 500), attempt: { increment: 1 } },
      });
    });
  }

  // ═══ 段动作 ═══

  /** FREEZING 段动作：freeze 置位+thaw 回灌+4413 完整投递（幂等——重入重投剩余连接）。 */
  async freezeForStage(maintenanceId: string): Promise<void> {
    const op = await this.readStage(maintenanceId);
    if (op == null) return;
    this.frozen.set(op.projectId, { maintenanceId, retryAfterMs: MAINTENANCE_FREEZE_RETRY_AFTER_MS });
    if (this.host?.isQuotaFrozen(op.projectId)) await this.host.thawQuotaAndWait(op.projectId);
    this.deliverFreezeClose(op.projectId);
  }

  /** DRAINING 段动作：spoolHeadSeq==pgSeq（actor flush——freeze 期照常）+in-flight drain+关空闲连接+常驻释放。 */
  private async drainStage(pid: string, budgetMs: number): Promise<{ ok: true } | { ok: false; reason: 'drain-timeout' }> {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      // ① actor 帧落定（applied 前缀→PG；维护帧通道不 freeze——红① 契约）
      const target = this.actor?.appliedSeqOf(pid) ?? 0n;
      const flushed = this.actor ? await this.actor.flushThrough(pid, target, { maxWaitMs: 2_000 }) : undefined;
      const wm = this.spool?.watermark(pid);
      const settled = (!this.actor || (flushed?.targetReached ?? true)) && (wm == null || wm.spoolHeadSeq === wm.pgSeq);
      const inFlight = await countInFlight(this.prisma, pid);
      if (settled && inFlight === 0) break;
      if (Date.now() >= deadline) {
        return { ok: false, reason: 'drain-timeout' };
      }
      await new Promise((r) => setTimeout(r, Math.min(1_000, Math.max(20, deadline - Date.now()))));
    }
    // ② 关空闲连接（4413——freeze 面投递幂等）+常驻释放（unload：旧代 doc 不跨换代窗）
    this.deliverFreezeClose(pid);
    await this.host?.releaseResidentDoc(pid).catch(() => {});
    this.snapshotInvalidator?.(pid);
    return { ok: true };
  }

  /** EXPORTING 段动作：装载读→canonical records 真值+hash 持久化（audit requestId=maintenanceId）。 */
  private async exportStage(pid: string, maintenanceId: string, requestedBy: string): Promise<{ exportHash: string; hydrate: HydrationRow }> {
    const hydrate = await this.repo.loadForHydration(pid);
    const records = this.recordsOfHydration(hydrate);
    const exportHash = createHash('sha256').update(JSON.stringify(records)).digest('hex');
    // C4-b（写锁门禁）：audit 单点写经锁事务（原裸 create——guard 模型 delegate 写）。
    await this.prisma.$transaction(async (tx) => {
      await lockProject(tx, pid);
      await tx.docAuditEvent.create({ data: {
        id: randomUUID(), projectId: pid, kind: 'maintenance', userId: requestedBy, requestId: maintenanceId,
        payload: { stage: 'EXPORTING', exportHash, nodeCount: records.nodes.length, edgeCount: records.edges.length, schemaVersion: CANVAS_DOC_SCHEMA_VERSION },
      } });
    });
    return { exportHash, hydrate };
  }

  /** 装载行→records（EXPORTING/VERIFYING 共用——快照+增量尾重放后 toReadModel）。
   *  Y4a T2（spec §0 条 7「哈希和真空等价比较包含 timelines」）：返回值加 timelines 根稳定
   *  序列化（stableStringify——collab-canary-semantic 单源导出，键序稳定防深拷贝后假红）进
   *  hash 面；节点/边公开读模型保持原样（toReadModel 结构性不含 timelines——公开零泄漏）。
   *  Y4a T9：timelines 腿改消费 exportTimelineView 单源（inline 形态换单源——**hash 输出逐字节
   *  不变**〔canonical pin/迁移历史 hash 锚不可漂移〕；三消费面同源见 canary 文件注）。
   *  Y4b T8（spec §0 条 2/7）：返回形状加 threads 腿——stableStringify(exportThreadsView) 进
   *  hash 面（仅线程差异的两份 hydration ⇒ hash 必不同——threads 静默出 hash=清盘漏检；同批
   *  落地即 Y4b T8 起的 hash 新摘要基线，hash.spec 互比档钉死）。 */
  private recordsOfHydration(hydrate: HydrationRow): { nodes: unknown[]; edges: unknown[]; timelines: string; threads: string } {
    const doc = createCanvasDoc();
    try {
      if (hydrate.state) Y.applyUpdate(doc, new Uint8Array(hydrate.state));
      for (const u of hydrate.updates) Y.applyUpdate(doc, new Uint8Array(u));
      const records = toReadModel(doc);
      return {
        nodes: records.nodes as unknown[],
        edges: records.edges as unknown[],
        timelines: stableStringify(exportTimelineView(doc.getMap('timelines'))),
        threads: stableStringify(exportThreadsView(doc.getMap('threads'))),
      };
    } finally { doc.destroy(); }
  }

  /** REBUILDING 段动作（canonical 内置模式）：fresh doc（新 clientID）重放 records 真值。
   *  Y4a T2（spec §0 条 7）rebuildDocFaithful 单源：改经 host 缝委托 DR 侧唯一拷贝器——
   *  「toReadModel+fillDoc 直写」在时间轴进 doc 后=canonical 重建丢整棵 timelines（禁形）；
   *  rebuildDocFaithful 的 fillDoc 物化 timelines 根+deepCopyYMap 搬内容（canonical 重建
   *  保留时间轴后 EXPORTING/VERIFYING hash 面〔recordsOfHydration timelines〕两侧恒等——
   *  校验仍过；负控钉死=T12 vacuum int Y4a 档）。host 缺席（直构离线形态）=不支持 canonical
   *  档净失败（typed error——真空委托档不受影响：buildRebuildPayload 由 shrink 注入走同源）。
   *  Y6 T17（spec §3.3.6 漂移口径/§0.3-6/用例 30）：`updateRowCount` 口径=**`await repo.count(pid)`**
   *  （全项目/跨代——与 `vacuumReplace` 锁内 `findMany({projectId})` 同一集合）；`hydrate.updates.length`
   *  只是**装载尾**长度（`seq > 指针快照 stateSeq`）。两侧都是行数（`readConsistent` 每行一个 update，
   *  合并帧不改行数），分歧唯一来源=**指针快照 stateSeq 水位裁剪**（指针之下仍有未清档行）⇒ 假 drift。
   *  计数在锁外（维护关闸保证准备窗内行集不变——§3.2）。 */
  private async rebuildCanonical(pid: string, hydrate: HydrationRow): Promise<{ state: Buffer; updateRowCount: number }> {
    if (!this.host) throw new Error('REBUILD_NO_HOST: canonical 重建须 host.rebuildDocFaithful 缝（gateway 转发 DR 单源——直构离线形态不支持 canonical 档）');
    const oldDoc = createCanvasDoc();
    try {
      if (hydrate.state) Y.applyUpdate(oldDoc, new Uint8Array(hydrate.state));
      for (const u of hydrate.updates) Y.applyUpdate(oldDoc, new Uint8Array(u));
      const fresh = this.host.rebuildDocFaithful(oldDoc);
      if (fresh === null) throw new Error('REBUILD_UNSUPPORTED_ROOT: canonical 重建遇 Text/Array 序列根（vacuum 降级通道档——维护状态机不应达）');
      try {
        return { state: Buffer.from(Y.encodeStateAsUpdate(fresh)), updateRowCount: await this.repo.count(pid) };
      } finally { fresh.destroy(); }
    } finally { oldDoc.destroy(); }
  }

  /** Y6 T9（spec §3.3.2 原文）：恢复 payload——**PK 点读快照行**（不走 readAt/loadForHydration：
   *  尾 SQL 的拼接语义在恢复面是错的），字节自证+schema 门→单次 `applyUpdate`（零增量尾）→
   *  `rebuildDocFaithful`（与 vacuum 同一拷贝器）→ `vacuumEquivalent`（把信任 fillDoc 变成验证
   *  fillDoc）→ 期望节点集从**快照字节**算出。`src`/`rebuilt` 双 destroy（同 rebuildCanonical 形）。
   *  失败档一律 `{ok:false, reason}`（业务语义→SWITCHING 前净 abort）；DB/重建异常**不在此接**
   *  ——落到 run() 外层 catch（§0.4-4 restore-rebuild-failed 档）。 */
  async buildRestorePayload(
    pid: string,
    restore: { generation: number; snapshotRev: bigint },
    /** 源代（brief 定形第三参；坐标已定——快照行按 (g,rev) PK 点读，本档不消费）。 */
    _sourceGeneration: number,
  ): Promise<{ ok: true; state: Buffer; updateRowCount: number; expectedNodes: ReadonlySet<string> } | { ok: false; reason: string }> {
    const snap = await this.repo.readSnapshotRow(pid, restore.generation, restore.snapshotRev);
    if (!snap) return { ok: false, reason: 'restore-point-unavailable' };   // 请求后、重建前被 prune（可达）
    if (createHash('sha256').update(snap.state).digest('hex') !== snap.stateHash) return { ok: false, reason: 'restore-snapshot-corrupt' };
    if (snap.schemaVersion !== CANVAS_DOC_SCHEMA_VERSION) return { ok: false, reason: 'restore-schema-mismatch' };
    if (!this.host) throw new Error('REBUILD_NO_HOST: 恢复重建须 host.rebuildDocFaithful/vacuumEquivalent 缝（gateway 转发 DR 单源）');
    const registry = this.host;
    const src = createCanvasDoc();
    try {
      Y.applyUpdate(src, new Uint8Array(snap.state));   // 一次 apply，零增量尾
      const rebuilt = registry.rebuildDocFaithful(src);   // 与 vacuum 同一拷贝器
      if (rebuilt === null) return { ok: false, reason: 'restore-unsupported-root' };
      try {
        if (!registry.vacuumEquivalent(src, rebuilt)) return { ok: false, reason: 'restore-equivalence-failed' };
        const expected = frameNodeIdsOf(src);   // 期望集从重建前快照字节算（等价已断言——§3.3.10）
        return {
          ok: true,
          state: Buffer.from(Y.encodeStateAsUpdate(rebuilt)),
          updateRowCount: await this.repo.count(pid),
          expectedNodes: expected,
        };
      } finally { rebuilt.destroy(); }
    } finally { src.destroy(); }
  }

  /** SWITCHING 段动作：单 PG 事务（vacuumReplace DB 族+同事务 stage 写）→提交后 close 4410+切 WAL+清进程态。
   *  幂等：generation≥target=前次提交已落 → 跳重切只做事务后动作。 */
  private async switchingStage(
    pid: string,
    maintenanceId: string,
    sourceGeneration: number,
    targetGeneration: number,
    payload: { state: Buffer; updateRowCount: number; expectedNodes?: ReadonlySet<string> },
  ): Promise<{ ok: true } | { ok: false; reason: 'generation-drift' | 'gate-frozen' | 'canary-pin-active' | 'switch-tx-rolled-back' }> {
    const live = await readCanvasDocHead(this.prisma, pid);
    if (live.status === 'found' && live.row.generation >= targetGeneration) {
      // 前次 SWITCHING 已提交（崩溃窗 roll-forward）——只补事务后动作
      // T27 收口 M-5(spec)：4410 载荷 generation=DB 真值（spec R3 口径——非 target 投影；并发更高代时载荷如实）
      await this.postSwitchActions(pid, live.row.generation);
      return { ok: true };
    }
    const replaced = await this.repo.vacuumReplace(pid, payload.state, payload.updateRowCount, sourceGeneration, async (tx) => {
      // 同事务 stage 写（SWITCHING=唯一不可回退点在档——崩溃后重启 roll-forward 判据）
      await tx.maintenanceOperation.updateMany({ where: { maintenanceId, stage: 'REBUILDING' }, data: { stage: 'SWITCHING', status: 'ACTIVE', attempt: { increment: 1 } } });
      // Y6 T10（spec §3.3.10）：恢复档生命周期对齐——**与换代同一个事务**（代数 +1/增量整删/
      // lockProject 仍持——提交则投影与代数一起可见，回滚则一起回滚）。放在既有 stage 写之后。
      // `op.kind === 'restore'` 门在调用方：maintenance/vacuum 委托与 SWITCHING roll-forward 档
      // 都不转发 expectedNodes（undefined=跳过——§3.3.10「只在 restore 时把对齐钩子传进 inTx」）。
      if (payload.expectedNodes != null) {
        await alignLifecycleProjectionInTx(tx, pid, payload.expectedNodes);
      }
    }).catch((err: { vacuumRowsDrifted?: boolean; dbGeneration?: number }) => {
      // T27 收口 M-1(quality)：透传 drift throw 附着的锁内实读 dbGeneration（roll-forward 判据真值——
      // 修前回填 sourceGeneration=恒假死分支）
      if (err?.vacuumRowsDrifted) return { aborted: 'rows-drifted' as const, dbGeneration: err.dbGeneration ?? sourceGeneration };
      // Y6 T8（spec §3.3.5 A2）：事务内任何其他未预期抛错（对齐/投影/DB 错）⇒ 整笔回滚——
      // 代数不变、增量行集不变、无新快照行。收成净 abort 档（非 FAILED：库是干净的，FAILED 会把
      // 项目钉在只读闸上）。cause 只用于日志/分诊，不改变 detail 形状。
      return { aborted: 'switch-tx-rolled-back' as const, cause: (err as Error).message };
    });
    if ('aborted' in replaced) {
      // Y6 T8：换代事务整体回滚=SWITCHING 前净退出（run() → ABORTED+解冻，重试从同一 payload 重来）。
      // 原始 message 只进日志（detail 固定值供外部按档匹配——spec §3.3.8 ⑦）。
      if (replaced.aborted === 'switch-tx-rolled-back') {
        this.logger.error(`switch tx rolled back for ${pid}: ${replaced.cause}`);
        return { ok: false, reason: 'switch-tx-rolled-back' };
      }
      // C2-1：换代前置 OpsGate 拒（FROZEN/fail-closed）——非 drift 档（解冻 ack 前重试恒拒；
      // ABORTED detail 如实分档，运维分诊=冻结处置序 runbook §14）
      if (replaced.aborted === 'gate-frozen') return { ok: false, reason: 'gate-frozen' };
      // C2-2a（红⑤-b）：canary pin 存活期换代 defer 本轮——非 drift 档（pin TTL 15min 上界；
      // 维护重请求即可重试——ABORTED 净退出解冻，运维分诊=pin TTL/续租面〔verify 归 C2-2b〕）
      if (replaced.aborted === 'canary-pin-active') return { ok: false, reason: 'canary-pin-active' };
      // 锁内 generation 复核漂移（跨进程 CLI 换代竞态窗）——pre-SWITCHING 净 abort 档
      if (replaced.dbGeneration >= targetGeneration) {
        await this.postSwitchActions(pid, replaced.dbGeneration);   // M-5(spec)：4410 载荷=DB 真值
        return { ok: true };
      }
      return { ok: false, reason: 'generation-drift' };
    }
    collabMaintenanceStageAdvanceTotal.inc({ to: 'SWITCHING', result: 'ok' });
    await this.postSwitchActions(pid, targetGeneration);
    return { ok: true };
  }

  /** SWITCHING 事务提交后动作（事务内禁 close/禁切 WAL——网络与文件系统非事务性）：close 4410+namespace
   *  切代+进程 doc 态清理（generation 真值随下代装载/播种重建）。 */
  private async postSwitchActions(pid: string, targetGeneration: number): Promise<void> {
    this.deliverSwitchClose(pid, targetGeneration);
    await this.host?.switchWalGeneration(pid, targetGeneration).catch((e) => {
      this.logger.warn(`maintenance switchWalGeneration failed for ${pid}: ${(e as Error).message}（namespace 未切——新代帧仍落旧段文件名，正确性由段头 generation 承载；重跑本段幂等）`);
    });
    await this.host?.releaseResidentDoc(pid).catch(() => {});
    this.snapshotInvalidator?.(pid);
    // C3a-8（spec §3.2-3 vacuum 腿）：换代内容变（pgSeq 不重置，dirty 已随 vacuumReplace 同事务置位）
    // ——入队 rebuild（定代重放新代前缀）；崩溃窗由持久 dirty+runner 全表枚举兜底。
    this.bindingBackfill?.enqueue(pid);
    // Y6 T15（spec §3.2 缺口 A 修复 1）：换代成功后立即触发一次快照收敛——**在换代提交之后**（不进
    // vacuumReplace 事务：prune 要在新语句快照里看见已提交的 op 行/新代指针；事务内调用=锁序环）。
    // `0n` 锚=换代后指针瞬态（新代仅 rev0）——repo 侧据此把旧代域实删归 `scope='sweep'`。
    // 幂等：poller 旧代扫描 + 下一轮 resumePurges 兜底（本调用失败只 WARN）。
    void this.repo.pruneSnapshots(pid, targetGeneration, 0n).catch((e) => {
      this.logger.warn(`maintenance post-switch pruneSnapshots failed for ${pid} g=${targetGeneration}: ${(e as Error).message}（收敛义务由 poller 旧代扫描兜底）`);
    });
  }

  /** VERIFYING 段动作：PG 重载新代→records hash 对比 EXPORTING 基准（audit 行）。
   *  Y6 T9（spec §3.3.4）：restore 档**只比维护行 restoreTargetHash**（不读审计行、不做对齐——
   *  对齐已随换代事务落定，T10）：空 hash=FAILED（非空由 VERIFYING 判，CHECK 不强制）；
   *  loadForHydration 读的是**换代后的活态读模型**（尾 SQL 无代谓词=漂移探测面——冻结期写穿
   *  会被读进来、hash 不符、落 FAILED）。 */
  private async verifyingStage(
    pid: string,
    maintenanceId: string,
    isRestore: boolean,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (isRestore) {
      // 维护行列真值**重读**（run() 入口的 op 快照是 REBUILDING 前的——hash 由本次 run 稍后写入）
      const row = await this.prisma.maintenanceOperation.findUnique({
        where: { maintenanceId }, select: { restoreTargetHash: true },
      });
      const restoreTargetHash = row?.restoreTargetHash ?? null;
      if (restoreTargetHash == null) return { ok: false, reason: 'restore target hash missing' };
      const hydrate = await this.repo.loadForHydration(pid);
      if (hydrate.schemaVersion != null && hydrate.schemaVersion !== CANVAS_DOC_SCHEMA_VERSION) {
        return { ok: false, reason: `schemaVersion mismatch: ${hydrate.schemaVersion}` };
      }
      const actual = createHash('sha256').update(JSON.stringify(this.recordsOfHydration(hydrate))).digest('hex');
      if (restoreTargetHash !== actual) return { ok: false, reason: `restore hash mismatch: expected ${restoreTargetHash} got ${actual}` };
      return { ok: true };
    }
    const auditRow = await this.prisma.docAuditEvent.findFirst({
      where: { requestId: maintenanceId, kind: 'maintenance' },
      orderBy: { createdAt: 'desc' }, select: { payload: true },
    });
    const expected = (auditRow?.payload as { stage?: string; exportHash?: string } | null);
    const hydrate = await this.repo.loadForHydration(pid);
    const actual = createHash('sha256').update(JSON.stringify(this.recordsOfHydration(hydrate))).digest('hex');
    if (hydrate.schemaVersion != null && hydrate.schemaVersion !== CANVAS_DOC_SCHEMA_VERSION) {
      return { ok: false, reason: `schemaVersion mismatch: ${hydrate.schemaVersion}` };
    }
    if (expected?.stage === 'EXPORTING' && expected.exportHash != null && expected.exportHash !== actual) {
      return { ok: false, reason: `export hash mismatch: expected ${expected.exportHash} got ${actual}` };
    }
    return { ok: true };
  }

  // ═══ 运行循环（幂等续跑——重启从 PG stage 继续）═══

  /** 驱动到终态。opts.onDrainTimeout='abort'=vacuum 委托档（drain 超时净 abort 解冻——P1-2 中止恢复）；
   *  缺省 'fail'=FAILED 只读（人工 resume）。opts.entry='boot'=boot 续跑语境标记（fix-round-1 Ruling D /
   *  spec §0.4-10）：入口代数判据只在 boot 续跑生效；恢复控制器 POST/resume 不传（新鲜驱动判据不拦）。 */
  async run(maintenanceId: string, opts?: {
    drainBudgetMs?: number; onDrainTimeout?: 'fail' | 'abort'; buildRebuildPayload?: BuildRebuildPayload; entry?: 'boot';
  }): Promise<MaintenanceRunResult> {
    const op = await this.prisma.maintenanceOperation.findUnique({ where: { maintenanceId } });
    if (!op) return { result: 'not-found' };
    const pid = op.projectId;
    const drainBudget = opts?.drainBudgetMs ?? MAINTENANCE_DRAIN_DEFAULT_BUDGET_MS;
    const onDrainTimeout = opts?.onDrainTimeout ?? 'fail';
    // 单项目运行互斥（重入合并）
    const inFlightRun = this.running.get(pid);
    if (inFlightRun) return inFlightRun;
    // Y6 T9（spec §0.4-5）：restore 指标从本次 run() 进入算起
    const restoreStartedAtMs = Date.now();
    const p = (async (): Promise<MaintenanceRunResult> => {
      let stage = (await this.readStage(maintenanceId))?.stage ?? 'FAILED';
      let payload: { state: Buffer; updateRowCount: number } | undefined;
      try {
        // Y6 T11 fix-round-1（Ruling D / spec §0.4-10）：下方代数判据块**仅 boot 续跑语境生效**
        // （entry==='boot'——resumeActiveOnBoot 崩溃续跑）。未标记入口=新鲜驱动，判据不拦——与
        // §3.3.9 POST→run 到终态、§4 用例 40 对齐。
        if (opts?.entry === 'boot') {
          // Y6 T11（spec §3.3.5——第二轮 ⑦ 原文）：恢复续跑中止点=run() 入口。resumeActiveOnBoot 调的是
          // **不带 buildRebuildPayload 的 run()**，REBUILDING 分支在没有回调时走 rebuildCanonical(pid, hydrate)
          // （当前态）——只改 derivePayloadForResume 挡不住「崩溃在 REBUILDING 的恢复重启后续跑当前文档
          // 并换代」。判据用**代数不用段名**（SWITCHING 与换代同事务：提交则代数必前进）。
          // 终态跳过（advance 对 FAILED/ABORTED/COMPLETED 无出边——避免无意义 CAS）。
          if (op.kind === 'restore' && !['COMPLETED', 'ABORTED', 'FAILED'].includes(stage)) {
            const head = await readCanvasDocHead(this.prisma, pid);
            const committed = head.status === 'found' && head.row.generation >= op.targetGeneration;
            if (!committed) {
              if (stage === 'SWITCHING') {
                // 结构性不可达（stage 写与换代同事务，提交则代数必前进）。防御档：转移表禁 SWITCHING→ABORTED，
                // 也不能拿当前态重建——只能是损坏态，落 FAILED 只读等人工核对（不静默走重建路径）。
                // A1 修好后 persistError 自身持锁且不吞错，本档直接复用。
                await this.persistError(maintenanceId, 'SWITCHING', 'restore-resume-unsupported（SWITCHING 在档但代数未前进——损坏态，禁以当前态重建） (switch-without-generation)');
                return { result: 'failed', stage: 'FAILED', error: 'restore-resume-unsupported (switch-without-generation)' };
              }
              // head 缺失（项目已删）按未提交处理 → ABORTED（spec §3.3.5）
              stage = await this.advance(maintenanceId, 'ABORTED', { detail: { reason: 'restore-resume-unsupported' } });
              this.frozen.delete(pid);
              return { result: 'aborted', stage, detail: 'restore-resume-unsupported' };
            }
            // committed ⇒ 已过提交点，roll-forward 由现有 stage 分支承载（不重建 payload——
            // derivePayloadForResume 对 generation≥target 已返回空 payload，零改动）
          }
        }
        for (;;) {
          if (stage === 'COMPLETED') {
            this.frozen.delete(pid);
            return { result: 'completed', generation: op.targetGeneration };
          }
          if (stage === 'ABORTED') {
            this.frozen.delete(pid);
            return { result: 'aborted', stage };
          }
          if (stage === 'FAILED') {
            // FAILED=只读维持（红③）——不自动恢复；resume=人工显式（resume()）
            return { result: 'failed', stage, error: op.error ?? 'unknown' };
          }
          switch (stage) {
            case 'REQUESTED': {
              stage = await this.advance(maintenanceId, 'FREEZING');
              break;
            }
            case 'FREEZING': {
              await this.freezeForStage(maintenanceId);
              stage = await this.advance(maintenanceId, 'DRAINING');
              break;
            }
            case 'DRAINING': {
              this.frozen.set(pid, { maintenanceId, retryAfterMs: MAINTENANCE_FREEZE_RETRY_AFTER_MS });   // 续跑重 freeze（boot 扫描外兜底）
              const drained = await this.drainStage(pid, drainBudget);
              if (!drained.ok) {
                if (onDrainTimeout === 'abort') {
                  stage = await this.advance(maintenanceId, 'ABORTED', { detail: { reason: 'drain-timeout' } });
                  this.frozen.delete(pid);
                  return { result: 'aborted', stage, detail: 'drain-timeout' };
                }
                await this.persistError(maintenanceId, 'DRAINING', 'drain-timeout（in-flight/spool 未收敛——预算耗尽，保持只读人工 resume）');
                return { result: 'failed', stage: 'FAILED', error: 'drain-timeout' };
              }
              stage = await this.advance(maintenanceId, 'DRAINED', { drained: true });
              break;
            }
            case 'DRAINED': {
              const pending = await countInFlight(this.prisma, pid);
              if (pending > 0) {
                await this.persistError(maintenanceId, 'DRAINED', `pending=${pending}（DRAINED 校验失败）`);
                return { result: 'failed', stage: 'FAILED', error: `pending=${pending}` };
              }
              stage = await this.advance(maintenanceId, 'EXPORTING');
              break;
            }
            case 'EXPORTING': {
              await this.exportStage(pid, maintenanceId, 'maintenance-service');
              stage = await this.advance(maintenanceId, 'REBUILDING');
              break;
            }
            case 'REBUILDING': {
              let expectedNodes: ReadonlySet<string> | undefined;
              if (op.kind === 'restore') {
                // Y6 T9（spec §0.4-6 / 用例 40）：恢复档**不装载**——读面只有快照行 PK 点读+count
                // （快照行字节=唯一输入；loadForHydration 的尾 SQL 会把活文档尾巴拼回快照）。
                const built = await this.buildRestorePayload(pid, {
                  generation: op.restoreGeneration!, snapshotRev: op.restoreSnapshotRev!,
                }, op.sourceGeneration);
                if (!built.ok) {
                  // 恢复 payload abort（缺行/损坏/schema/unsupported-root/equivalence-failed）——净 abort
                  stage = await this.advance(maintenanceId, 'ABORTED', { detail: { reason: built.reason } });
                  this.frozen.delete(pid);
                  return { result: 'aborted', stage, detail: built.reason };
                }
                payload = { state: built.state, updateRowCount: built.updateRowCount };
                expectedNodes = built.expectedNodes;   // T10 换代事务 inTx 生命周期对齐消费（本任务先随 payload 传下去）
                // Y6 T9（spec §3.3.3 / §3.3.4）：restoreTargetHash + RESTORE_TARGET 审计行——**换代之前**
                // 的独立 lockProject 事务（MaintenanceOperation/DocAuditEvent 在 GUARDED_WRITE_MODELS 内）。
                // 不包 catch：抛错落 run() 外层 catch（T8 四档——未提交且库内 stage≠SWITCHING ⇒ ABORTED）。
                const hash = createHash('sha256')
                  .update(JSON.stringify(this.recordsOfHydration({ state: built.state, updates: [], stateSeq: 0n })))
                  .digest('hex');
                await this.prisma.$transaction(async (tx) => {
                  await lockProject(tx, pid);
                  await tx.maintenanceOperation.updateMany({ where: { maintenanceId }, data: { restoreTargetHash: hash } });
                  await tx.docAuditEvent.create({ data: {
                    id: randomUUID(), projectId: pid, kind: 'maintenance', userId: 'maintenance-service', requestId: maintenanceId,
                    payload: { stage: 'RESTORE_TARGET', targetHash: hash },
                  } });
                });
              } else {
                const hydrate = await this.repo.loadForHydration(pid);
                if (opts?.buildRebuildPayload) {
                  const built = await opts.buildRebuildPayload({ hydrate, sourceGeneration: op.sourceGeneration });
                  if (!built.ok) {
                    // payload abort（vacuum：unsupported-root/equivalence-failed）——SWITCHING 前净 abort
                    stage = await this.advance(maintenanceId, 'ABORTED', { detail: { reason: built.reason } });
                    this.frozen.delete(pid);
                    return { result: 'aborted', stage, detail: built.reason };
                  }
                  payload = { state: built.state, updateRowCount: built.updateRowCount };
                  expectedNodes = built.expectedNodes;
                } else {
                  payload = await this.rebuildCanonical(pid, hydrate);
                }
              }
              // **SWITCHING 不经 advance**——stage 写与换代 DB 族同事务（vacuumReplace inTx：
              // 事务回滚=stage 留 REBUILDING 幂等重试；事务前写=回滚后 stage 已前移的错误形态）
              // Y6 T10（spec §3.3.10）：`op.kind === 'restore'` 门——maintenance/vacuum 委托档
              // 不传对齐钩子（vacuum 内容不变，再写一轮生命周期行没有意义）。
              const built = { state: payload.state, updateRowCount: payload.updateRowCount, expectedNodes: op.kind === 'restore' ? expectedNodes : undefined };
              const sw = await this.switchingStage(pid, maintenanceId, op.sourceGeneration, op.targetGeneration, built);
              if (!sw.ok) {
                stage = await this.advance(maintenanceId, 'ABORTED', { detail: { reason: sw.reason } });
                this.frozen.delete(pid);
                return { result: 'aborted', stage, detail: sw.reason };
              }
              await this.advance(maintenanceId, 'SWITCHING');   // inTx 已写则自环 no-op；缺写（不可达防御）单步补
              stage = await this.advance(maintenanceId, 'VERIFYING');
              break;
            }
            case 'SWITCHING': {
              // 在档=前次提交已落（vacuumReplace inTx 同事务写）→ roll-forward 事务后动作+VERIFYING；
              // 进程内 payload 丢失（重启窗）→ derivePayloadForResume 重建（generation≥target=roll-forward）
              // Y6 T10（spec §3.3.10「幂等与崩溃」）：**本档 expectedNodes 恒 undefined（正确，非漏接线）**
              // ——roll-forward 档代数已前进、对齐已随前次换代事务提交落定，不再重跑对齐（重跑=无意义
              // 的二次写；derivePayloadForResume 也不返回期望集）。
              const built = payload ?? await this.derivePayloadForResume(pid, maintenanceId, opts);
              const sw = await this.switchingStage(pid, maintenanceId, op.sourceGeneration, op.targetGeneration, built);
              if (!sw.ok) {
                stage = await this.advance(maintenanceId, 'ABORTED', { detail: { reason: sw.reason } });
                this.frozen.delete(pid);
                return { result: 'aborted', stage, detail: sw.reason };
              }
              await this.advance(maintenanceId, 'SWITCHING');   // inTx 已写则自环 no-op；缺写（不可达防御）单步补
              stage = await this.advance(maintenanceId, 'VERIFYING');
              break;
            }
            case 'VERIFYING': {
              const v = await this.verifyingStage(pid, maintenanceId, op.kind === 'restore');
              if (!v.ok) {
                await this.persistError(maintenanceId, 'VERIFYING', v.reason);
                return { result: 'failed', stage: 'FAILED', error: v.reason };
              }
              stage = await this.advance(maintenanceId, 'COMPLETED', { detail: { generation: op.targetGeneration } });
              this.frozen.delete(pid);
              // COMPLETED 段动作：feed 事件 doc.vacuumed{generation}（解冻开放写后）
              this.emitVacuumedFeedEvent(pid, op.targetGeneration);
              return { result: 'completed', generation: op.targetGeneration };
            }
            default: {
              const exhaust: never = stage;
              return { result: 'failed', stage: 'FAILED', error: `unreachable stage ${String(exhaust)}` };
            }
          }
        }
      } catch (err) {
        const msg = (err as Error).message;
        // Y6 T8（spec §3.3.5 A2 / §0.4-4）：未预期抛错的分档**唯一 ABORTED 写路径**（buildRestorePayload
        // 与换代前 restoreTargetHash 事务都不包第二层 catch——异常落到这里）。分档读**库内**代数与
        // 库内 stage（循环变量 stage 是进程内进度，不代表库真值）：
        //  · kind='restore' 且未过提交点（generation < target）且库内 stage≠SWITCHING ⇒ 库是干净的
        //    （重建/写 hash 失败，换代未发生）⇒ ABORTED+解冻，可重试；FAILED 会把项目钉在只读闸上。
        //  · 已提交 ⇒ FAILED 只许 resume（roll-forward 重跑 VERIFYING）。
        //  · 库内 SWITCHING 且代数未前进 ⇒ 损坏态（stage 写与换代同事务，结构性不可达）——转移表
        //    禁 SWITCHING→ABORTED ⇒ 持锁 FAILED 人工核对（switch-without-generation）。
        //  · kind='maintenance' ⇒ 零改动行为（FAILED 只读维持）。
        let failStage: MaintenanceStage = stage;
        if (op.kind === 'restore') {
          const head = await readCanvasDocHead(this.prisma, pid);
          const dbStage = (await this.readStage(maintenanceId))?.stage;
          if (dbStage) failStage = dbStage;
          const committed = head.status === 'found' && head.row.generation >= op.targetGeneration;
          if (!committed && dbStage !== 'SWITCHING') {
            stage = await this.advance(maintenanceId, 'ABORTED', { detail: { reason: 'restore-rebuild-failed' } });
            this.frozen.delete(pid);
            this.logger.error(`restore pre-commit abort for ${pid}: ${msg}`);
            return { result: 'aborted', stage, detail: 'restore-rebuild-failed' };
          }
        }
        await this.persistError(maintenanceId, failStage, msg);
        this.logger.error(`maintenance run failed at ${failStage} for ${pid}: ${msg}`);
        return { result: 'failed', stage: 'FAILED', error: msg };
      } finally {
        this.running.delete(pid);
      }
    })();
    // Y6 T9（spec §0.4-5）：restore 三终态各记一次（completed/aborted/failed），时长从本次 run()
    // 进入算起。**单点发**（终态返回点有八处——逐点插 inc 易漏易重）：`.then` 挂在本 run 的唯一
    // 出口上，按 result 值分档；`kind!=='restore'` 零计数（maintenance 档不记）。重入合并的
    // 后续调用方直接返回本 promise，不重复挂观测。
    const tracked = p.then((result) => {
      if (op.kind === 'restore' && (result.result === 'completed' || result.result === 'aborted' || result.result === 'failed')) {
        collabRestoreTotal.inc({ result: result.result });
        collabRestoreDurationSeconds.observe((Date.now() - restoreStartedAtMs) / 1000);
      }
      return result;
    });
    this.running.set(pid, tracked);
    return tracked;
  }

  /** SWITCHING 续跑（stage=SWITCHING 在档但进程内 payload 丢失——重启窗）：canonical 内置重建。
   *  vacuum 委托档不可达（vacuum 续跑经 shrink 重新委托+幂等 replay：generation≥target 直接 roll-forward）。 */
  private async derivePayloadForResume(pid: string, maintenanceId: string, opts?: { buildRebuildPayload?: BuildRebuildPayload }): Promise<{ state: Buffer; updateRowCount: number }> {
    const live = await readCanvasDocHead(this.prisma, pid);
    const op = await this.readStage(maintenanceId);
    if (live.status === 'found' && op != null && live.row.generation >= op.targetGeneration) {
      return { state: Buffer.alloc(0), updateRowCount: 0 };   // 已提交——switchingStage 走 roll-forward 分支不消费 payload
    }
    const hydrate = await this.repo.loadForHydration(pid);
    if (opts?.buildRebuildPayload) {
      const built = await opts.buildRebuildPayload({ hydrate, sourceGeneration: op?.sourceGeneration ?? 0 });
      if (built.ok) return { state: built.state, updateRowCount: built.updateRowCount };
    }
    return this.rebuildCanonical(pid, hydrate);
  }

  private emitVacuumedFeedEvent(pid: string, generation: number): void {
    if (!this.feed) {
      this.logger.log(`maintenance COMPLETED for ${pid} g=${generation}（feed 缺席——doc.vacuumed 事件跳过）`);
      return;
    }
    void this.feed.appendEvent(pid, 'doc.vacuumed', () => ({ v: 1, generation })).catch((e) => {
      this.logger.warn(`doc.vacuumed feed event failed for ${pid}: ${(e as Error).message}`);
    });
  }

  // ═══ 操作面（REST/CLI）═══

  /** abort：仅 SWITCHING 之前（解冻恢复）；SWITCHING 起=NOT_ABORTABLE（唯一不可回退点）。 */
  async abort(maintenanceId: string): Promise<{ ok: true } | { ok: false; code: 'NOT_FOUND' | 'NOT_ABORTABLE' }> {
    const op = await this.prisma.maintenanceOperation.findUnique({ where: { maintenanceId }, select: { projectId: true, stage: true } });
    if (!op) return { ok: false, code: 'NOT_FOUND' };
    if (!canTransitionMaintenanceStage(op.stage, 'ABORTED')) return { ok: false, code: 'NOT_ABORTABLE' };
    await this.advance(maintenanceId, 'ABORTED');
    this.frozen.delete(op.projectId);
    return { ok: true };
  }

  /** 人工显式 resume（FAILED 出口——操作面动作非转移表边）：post-SWITCHING FAILED（已过提交点）=
   *  roll-forward 重开（FAILED→VERIFYING 重跑）；pre-SWITCHING FAILED=新 operation 行（返回指引）。 */
  async resume(maintenanceId: string): Promise<{ ok: true } | { ok: false; code: 'NOT_FOUND' | 'NEW_OPERATION_REQUIRED' | 'SUPERSEDED' }> {
    const op = await this.prisma.maintenanceOperation.findUnique({ where: { maintenanceId } });
    if (!op) return { ok: false, code: 'NOT_FOUND' };
    if (op.status === 'SUPERSEDED') return { ok: false, code: 'SUPERSEDED' };   // 被接管旧行（I-1——接管行承载续跑，旧行无面）
    if (op.stage !== 'FAILED') return { ok: false, code: 'NEW_OPERATION_REQUIRED' };   // 非 FAILED 无 resume 面（运行中/终态）
    const live = await readCanvasDocHead(this.prisma, op.projectId);
    if (live.status === 'found' && live.row.generation >= op.targetGeneration) {
      // 已过 SWITCHING 提交点：roll-forward——FAILED→VERIFYING（转移表外操作面动作：spec「resume=重开 attempt」）
      await this.prisma.$transaction(async (tx) => {
        await lockProject(tx, op.projectId);
        await tx.maintenanceOperation.update({ where: { maintenanceId }, data: { stage: 'VERIFYING', status: 'ACTIVE', attempt: { increment: 1 }, error: null } });
      });
      return { ok: true };
    }
    return { ok: false, code: 'NEW_OPERATION_REQUIRED' };
  }

  /** 项目活跃/末次维护读面（REST GET）。 */
  async operationOf(projectId: string): Promise<{ maintenanceId: string; stage: MaintenanceStage; status: string; error: string | null; attempt: number; sourceGeneration: number; targetGeneration: number; cutoffPgSeq: string; drainedAt: Date | null; createdAt: Date; updatedAt: Date } | null> {
    const op = await this.prisma.maintenanceOperation.findFirst({ where: { projectId }, orderBy: { createdAt: 'desc' } });
    if (!op) return null;
    return {
      maintenanceId: op.maintenanceId, stage: op.stage, status: op.status, error: op.error, attempt: op.attempt,
      sourceGeneration: op.sourceGeneration, targetGeneration: op.targetGeneration, cutoffPgSeq: String(op.cutoffPgSeq),
      drainedAt: op.drainedAt, createdAt: op.createdAt, updatedAt: op.updatedAt,
    };
  }

  /** boot 恢复（gateway startCollabAfterLease init 消费——**重启从 PG stage 继续**）：非终态行重 freeze
   *  +续跑（listen 前置位=freeze 窗口新帧 4413——重启空窗不放进新写）。
   *  Y1c T27 收口 I-2(spec)：**FAILED 行纳入重 freeze（只维持只读不续跑）**——修前排除 FAILED=重启后
   *  frozen 进程面空+doc 帧写静默恢复（违 spec「不自动恢复写」）；FAILED 终态无续跑面（等人工接管：
   *  request 新行〔I-1 出口——接管时 frozen 键随新 op 重置〕∨ resume roll-forward）。SUPERSEDED 行
   *  （被接管旧 FAILED）排除——freeze/run 均归接管行。 */
  async resumeActiveOnBoot(): Promise<number> {
    const pending = await this.prisma.maintenanceOperation.findMany({
      where: { stage: { notIn: ['COMPLETED', 'ABORTED'] }, status: { not: 'SUPERSEDED' } },
      select: { maintenanceId: true, projectId: true, stage: true },
    });
    for (const op of pending) {
      this.frozen.set(op.projectId, { maintenanceId: op.maintenanceId, retryAfterMs: MAINTENANCE_FREEZE_RETRY_AFTER_MS });
      if (op.stage === 'FAILED') continue;   // 只读维持不续跑（无自动恢复写）
      // fix-round-1（Ruling D / §0.4-10）：boot 续跑带 entry 标记——入口代数判据（§3.3.5）在此语境拦
      // 「崩溃后拿当前态续跑」；恢复控制器 POST/resume 的 run() 不带标记（新鲜驱动判据不拦）。
      void this.run(op.maintenanceId, { entry: 'boot' }).catch((e) => this.logger.error(`boot resume failed for ${op.projectId}: ${(e as Error).message}`));
    }
    return pending.length;
  }

  /** 测试面：freeze 台账清（beforeEach 布景复位）。 */
  clearFrozenForTest(): void { this.frozen.clear(); }
}
