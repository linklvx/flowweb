// apps/api/src/modules/collab/runtime-feed.service.ts
// Y1c T22（plan v1.7 Task 22——spec v5.4 §7 Runtime Feed 平面，G5 门主体）：RuntimeEvent 写入
// （feedSeq 分配=RuntimeFeedCursor upsert 行锁——分配序≡提交序）+HTTP 游标读面+首连快照折叠
// +心跳 latestFeedSeq。
// C1-1（生产就绪收尾批）：保留期清理 worker **迁出**（RuntimeFeedRetentionService——worker 进程
// 扇面；api timer/武装移除=本服务零 setInterval）+首连快照增**显式 unknown 面**（红⑦——retention
// 删事件后折叠缺槽但真源 NodeExecution 在场的节点集显式列出，非静默空白）。
//
// 锁序冻结（v5.4⑮+修正批 #10）：**业务行→counter（counter 恒最后拿）**；CanvasDoc 读=plain SELECT
// **禁 FOR SHARE**（MVCC 快照读零阻塞——不与维护/快照互斥）。负控=静态锁序断言（本文件读 CanvasDoc
// 的唯一 SELECT 无 FOR SHARE 字样——G5 锁序 lint）+正常序压力（N 次无 40P01）+「去 counter」负控
// （期望重复/缺口——见 g5 语料）。
//
// 唯一交付=HTTP 游标（spec §7）：stateless 通知/心跳只带 {type:'feed-hint',latestFeedSeq} 不带事件体
// ——通知在业务事务提交后发（notifyProject——≤1 次/秒合并）；客户端单 reducer 拉取应用。
// ExecutionOutbox=工作队列维持（**禁作 feed 日志**——可变队列使游标出洞）。
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  EVENT_KINDS, RUNTIME_EVENT_PAYLOAD_MAX_BYTES,
  runtimeEventPayloadPiiViolations, mergeRuntimeProjection, execStatusSlotOfPayload,
  type RuntimeEventKind, type RuntimeEventPayload,
  type RuntimeProjection, type RuntimeNodeProjectionEntry,
} from '@flowweb/shared';
import { PrismaService } from '../../prisma/prisma.service';
import { parseDocName } from './doc-name.util';
import { CollabSessionGuardService } from './collab-session-guard.service';
import { retentionUnknownNodeIds } from './runtime-feed.retention.service';

/** feed-hint stateless 载荷（通知/心跳共用形态——不带事件体）。 */
export const feedHintPayload = (latestFeedSeq: bigint | string): string =>
  JSON.stringify({ type: 'feed-hint', latestFeedSeq: String(latestFeedSeq) });

/** 通知合并窗口（≤1 次/秒——spec §7「durable watermark 广播 ≤1 次/秒，仅辅助」）。 */
const NOTIFY_THROTTLE_MS = 1_000;

/** 事件 wire 行（BigInt 一律 String——§5.2）。 */
export interface RuntimeEventWireRow {
  id: string;
  feedSeq: string;
  generation: number;
  kind: string;
  payload: RuntimeEventPayload;
  docSeq: string | null;
  createdAtMs: number;
}

/** 首连快照信封（spec §7：{snapshot,cursor,minRetainedSeq,historyId}——cursor 三元 wire string；
 *  C1-1 红⑦ 增 retention 显式 unknown 面）。 */
export interface RuntimeFeedSnapshotEnvelope {
  snapshot: RuntimeProjection;
  cursor: { historyId: string; generation: number; feedSeq: string };
  minRetainedSeq: string;
  historyId: string;
  /**
   * C1-1 红⑦ 显式 unknown 面：折叠缺槽但**真源在场**（NodeExecution/NodeArtifact——runtime 投影
   *   的权威行存续）的节点集——retention 删事件后这些节点的投影=unknown（客户端 unknown≠idle：
   *   生成按钮禁用），**非静默空白**（「从未执行」与「已执行但事件被清理」可区分）。null=无清除面。
   */
  retention: { unknownNodeIds: string[] } | null;
}

@Injectable()
export class RuntimeFeedService {
  private readonly logger = new Logger(RuntimeFeedService.name);
  /** per-project 通知节流（进程内——合并窗；窗口内到达的挂起补发，窗到期扇出一次最新水位）。 */
  private readonly lastNotifyAt = new Map<string, number>();
  /** 尾沿补发挂起面（projectId→定时器；窗内新通知只挂不丢——见 notifyProject）。 */
  private readonly pendingNotify = new Map<string, ReturnType<typeof setTimeout>>();
  /** 事务提交后通知回调（gateway 注入——sendStateless 广播；缺省 no-op 供测试/独立构造）。 */
  private notifySink: ((projectId: string, payload: string) => void) | null = null;

  /** 心跳增补快照（进程内 lastKnown——本进程写入过的项目最新 feedSeq；同步读供心跳 enricher，
   *  心跳=追平兜底「仅辅助」故陈旧可接受：空=未写过→心跳纯形态，客户端周期拉取兜底）。 */
  private readonly lastKnown = new Map<string, bigint>();

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Optional() @Inject(CollabSessionGuardService) private readonly sessionGuard?: CollabSessionGuardService | null,
  ) {}

  /** gateway 通知缝（sendStateless 广播——由 CollabGateway 构造期接线；测试可覆写）。
   *  本类**不得**依赖 CollabGateway：gateway→maintenance→本类→gateway 是 ES 环兼 provider 环，
   *  急切 token 随求值序取 undefined（CJS 生产序实测）⇒ @Optional 吞成 null ⇒ sink 不装、
   *  feed-hint 永不广播；forwardRef 亦不可（被依赖者被打 forwardRef 标志后，其余依赖方拿到
   *  半成品实例）。依赖反转经本缝落地。 */
  setNotifySink(sink: (projectId: string, payload: string) => void): void { this.notifySink = sink; }

  /** 进程内 lastKnown 读面（心跳 enricher 同步快照——null=本进程未写过）。 */
  peekLatestFeedSeq(projectId: string): bigint | null { return this.lastKnown.get(projectId) ?? null; }

  /** T22 接线：心跳 latestFeedSeq 增补（SG enricher）。通知 sink 归 CollabGateway 构造期接线。 */
  onModuleInit(): void {
    this.sessionGuard?.setHeartbeatEnricher((conn) => {
      const pid = conn.document?.name ? parseDocName(conn.document.name)?.projectId : undefined;
      if (!pid) return null;
      const seq = this.lastKnown.get(pid);
      return seq === undefined ? null : { latestFeedSeq: String(seq) };
    });
  }

  // ═══ 写入（业务事务内——counter 恒最后拿）════════════════════════════════════════════

  /**
   * 事件写入（业务事务内原子——执行状态变更与 RuntimeEvent 同一 PG 事务，spec §7）。
   * 顺序=锁序契约：①CanvasDoc plain SELECT（generation/docSeq 快照读——**禁 FOR SHARE**）
   * ②counter upsert（RUNTIME_FEED_CURSOR_UPSERT_SQL——行锁持有至提交，分配序≡提交序；空项目
   * 首事件 upsert 自建行）③payload 构造（nodeVersion=自身 feedSeq——单名单义）④校验
   * （kind∈EVENT_KINDS 闭表+PII 扫描+payload≤64KB 超限拒写=业务 bug 非截断）⑤INSERT。
   * payloadFactory 收 feedSeq——调用方禁自带 nodeVersion（单源=本方法）。
   */
  async appendEventInTx(
    tx: Prisma.TransactionClient,
    projectId: string,
    kind: RuntimeEventKind,
    payloadFactory: (feedSeq: bigint) => Record<string, unknown>,
  ): Promise<{ feedSeq: bigint; generation: number; docSeq: bigint }> {
    if (!(EVENT_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`RUNTIME_EVENT_KIND_UNKNOWN: ${kind}（closed registry——EVENT_KINDS 外禁写）`);
    }
    // ①业务行读（plain SELECT——锁序第一步；禁 FOR SHARE 见类头注）
    const docRows = await tx.$queryRaw<{ generation: number; pgSeq: bigint }[]>`
      SELECT "generation", "pgSeq" FROM "CanvasDoc" WHERE "projectId" = ${projectId}::text`;
    const generation = docRows[0]?.generation ?? 0;
    const docSeq = docRows[0]?.pgSeq ?? 0n;
    // ②counter（最后拿——行锁至提交；upsert 空项目首事件自建行=genesis 同源形态）
    const cursorRows = await tx.$queryRaw<{ lastSeq: bigint }[]>`
      INSERT INTO "RuntimeFeedCursor" ("projectId", "lastSeq", "minRetainedSeq") VALUES (${projectId}::text, 1, 0)
      ON CONFLICT ("projectId") DO UPDATE SET "lastSeq" = "RuntimeFeedCursor"."lastSeq" + 1
      RETURNING "lastSeq"`;
    const feedSeq = cursorRows[0]!.lastSeq;
    // ③payload（nodeVersion=自身 feedSeq 单源铸造）
    const raw = { ...(payloadFactory(feedSeq) as Record<string, unknown>), v: 1, kind } as unknown as RuntimeEventPayload;
    (raw as { nodeVersion?: string }).nodeVersion = String(feedSeq);
    // ④校验：PII 扫描+payload≤64KB（超限拒写——业务 bug 非截断）
    const violations = runtimeEventPayloadPiiViolations(raw);
    if (violations.length > 0) {
      throw new Error(`RUNTIME_EVENT_PII_FORBIDDEN: payload 键 ${violations.join(',')} 命中禁写模式（禁 prompt/正文/URL 原文）`);
    }
    const bytes = Buffer.byteLength(JSON.stringify(raw), 'utf8');
    if (bytes > RUNTIME_EVENT_PAYLOAD_MAX_BYTES) {
      throw new Error(`RUNTIME_EVENT_PAYLOAD_TOO_LARGE: ${bytes}>${RUNTIME_EVENT_PAYLOAD_MAX_BYTES}（拒写——resultText 大文本放 NodeArtifact 事件只带引用）`);
    }
    // ⑤INSERT（与业务行同事务提交）
    await tx.runtimeEvent.create({ data: { projectId, generation, feedSeq, kind, payload: raw as unknown as Prisma.InputJsonValue, docSeq } });
    return { feedSeq, generation, docSeq };
  }

  /** 便捷写入（无业务事务上下文——自开事务；语义同 appendEventInTx）。 */
  async appendEvent(
    projectId: string,
    kind: RuntimeEventKind,
    payloadFactory: (feedSeq: bigint) => Record<string, unknown>,
  ): Promise<{ feedSeq: bigint; generation: number; docSeq: bigint }> {
    const r = await this.prisma.$transaction((tx) => this.appendEventInTx(tx, projectId, kind, payloadFactory), { timeout: 10_000, maxWait: 5_000 });
    this.lastKnown.set(projectId, r.feedSeq);   // 心跳快照（提交后值）
    return r;
  }

  /**
   * 业务事务包装（T22 deliverArtifact 消费面）：调用方在 body 内先做业务判定（fence 等——
   * 业务行锁序在前），再经 append 闭包写事件（counter 恒最后拿）。返回 body 的返回值；
   * 通知（notifyProject）由调用方在返回后触发（事务提交后——spec §7）。
   *  T22 收口批 M-15：lastKnown **提交后写**（原在 append 闭包内事务提交前即写——心跳 enricher
   *  同步读会广播未提交 feedSeq，客户端 h>cursor 拉取却查不到该事件=幽灵水位；现收集至
   *  $transaction resolve 后落值，与 appendEvent「提交后值」同语义）。
   */
  async appendEventTransaction<T>(
    projectId: string,
    body: (
      tx: Prisma.TransactionClient,
      append: (kind: RuntimeEventKind, payloadFactory: (feedSeq: bigint) => Record<string, unknown>) => Promise<void>,
    ) => Promise<T>,
  ): Promise<T> {
    let latest: bigint | null = null;
    const r = await this.prisma.$transaction(async (tx) => {
      const append = async (kind: RuntimeEventKind, payloadFactory: (feedSeq: bigint) => Record<string, unknown>) => {
        const e = await this.appendEventInTx(tx, projectId, kind, payloadFactory);
        latest = e.feedSeq;
      };
      return body(tx, append);
    }, { timeout: 10_000, maxWait: 5_000 });
    if (latest !== null) this.lastKnown.set(projectId, latest);   // 提交后写（M-15）
    return r;
  }

  /** 交付幂等前置（deliverArtifact）：同 (nodeId, artifactRev) exec.artifact 事件在档 ⇒ true
   *  （poller 重投/ambiguous commit 安全——事件唯一性按业务键非 feedSeq）。
   *  T22 收口批 M-10：tx 可选参——调用方在交付事务**首步**内检（原实现事务外先检=TOCTOU 窗：
   *  并发重投双过检双写事件；迁事务内后第二事务见首事务已提交事件即 no-op）。 */
  async hasArtifactEvent(projectId: string, nodeId: string, artifactRev: number, tx?: Prisma.TransactionClient): Promise<boolean> {
    const db = tx ?? this.prisma;
    const rows = await db.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "RuntimeEvent"
      WHERE "projectId" = ${projectId}::text AND "kind" = 'exec.artifact'
        AND payload->>'nodeId' = ${nodeId}::text
        AND (payload->>'artifactRev')::int = ${artifactRev}::int
      LIMIT 1`;
    return rows.length > 0;
  }

  /**
   * 业务事务提交后通知（spec §7「通知在业务事务提交后发」——调用方在 tx 提交后调；节流 ≤1/s/project）。
   * 尾沿合并节流：前沿立即扇出并起 1s 窗；窗内到达不丢只挂起，窗到期补发**一次**（取补发时刻
   * latestFeedSeq——窗内多事件天然并成一个水位）。修前=前沿丢弃：S3 实证 seq19(loading :55.122)
   * 落 seq18(error :54.731) 窗内（391ms）被整条丢弃且无补发，B 端 30s 未见「生成中」——「窗内事件
   * 等心跳/次事件再追平」在「本事件即窗口末班车、次事件要 1.5s 后」的链路上把 loading 可见期
   * 整段吞掉。补发失败无害（心跳兜底不变）。
   */
  notifyProject(projectId: string): void {
    const now = Date.now();
    const last = this.lastNotifyAt.get(projectId) ?? 0;
    if (now - last < NOTIFY_THROTTLE_MS) {
      // 窗内：挂尾沿补发（已挂不重挂——补发读到期时刻水位，多次到达并成一次）
      if (!this.pendingNotify.has(projectId)) {
        const dueAt = last + NOTIFY_THROTTLE_MS;
        const t = setTimeout(() => {
          this.pendingNotify.delete(projectId);
          this.dispatchNotify(projectId);
        }, Math.max(0, dueAt - Date.now()));
        t.unref?.();   // 不养事件循环（关停不被挂起补发卡死）
        this.pendingNotify.set(projectId, t);
      }
      return;
    }
    this.lastNotifyAt.set(projectId, now);
    this.dispatchNotify(projectId);
  }

  /** 水位扇出（前沿与尾沿共用——latestFeedSeq>0 才发；失败静默）。 */
  private dispatchNotify(projectId: string): void {
    try {
      void this.latestFeedSeq(projectId).then((s) => {
        if (this.notifySink && s > 0n) this.notifySink(projectId, feedHintPayload(s));
      }).catch(() => undefined);
    } catch { /* 通知失败无害——心跳/次事件再追平 */ }
  }

  // ═══ 读面（HTTP 游标——升序 limit≤200）══════════════════════════════════════════════

  /** cursor 之后事件（feedSeq 升序 LIMIT≤200——缺口判定归客户端 reducer：返回不连续=从 cursor 重取）。 */
  async readAfter(projectId: string, after: bigint, limit: number): Promise<RuntimeEventWireRow[]> {
    const capped = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    const rows = await this.prisma.runtimeEvent.findMany({
      where: { projectId, feedSeq: { gt: after } },
      orderBy: { feedSeq: 'asc' },
      take: capped,
    });
    return rows.map(toWire);
  }

  async latestFeedSeq(projectId: string): Promise<bigint> {
    const r = await this.prisma.runtimeFeedCursor.findUnique({ where: { projectId } });
    return r?.lastSeq ?? 0n;
  }

  async minRetainedSeq(projectId: string): Promise<bigint> {
    const r = await this.prisma.runtimeFeedCursor.findUnique({ where: { projectId } });
    return r?.minRetainedSeq ?? 0n;
  }

  /** 服务端当前 historyId（首连快照信封与 cursor 比对基准——SystemHistory 缺席 fail-closed）。 */
  async currentHistoryId(): Promise<string> {
    const row = await this.prisma.systemHistory.findUnique({ where: { id: 1 }, select: { historyId: true } });
    if (!row) throw new Error('SYSTEM_HISTORY_MISSING: SystemHistory 权威行缺失（feed 快照 fail-closed）');
    return row.historyId;
  }

  /**
   * 首连 RR 快照（spec §7：{snapshot,cursor,minRetainedSeq,historyId}——snapshot=全量替换+统一
   * cursor：保留事件全折叠成 RuntimeProjection；#10 换代必须全量 snapshot 的服务端半链）。
   * 折叠纯函数=foldEventsToProjection（shared merge 单源消费——本服务不持第二套 merge）。
   * T22 收口批 C-3（quality 真 PG probe 实证 cursorLastSeq=2 > maxFoldedEventSeq=1）：原
   * ReadCommitted+先读 events 后读 cursor——两语句间并发提交 ⇒ 信封 cursor 领先折叠事件 ⇒
   * 客户端 `seq<=cursorSeq` 去重+`h<=cursor` 忽略=永久漏事件。修=RepeatableRead（语句单快照）
   * +语句序先 cursor 后 events（cursor 读锚定快照——events 只见 ≤快照态）+过滤 feedSeq≤lastSeq
   * （belt-and-braces：即便时点差也被谓词收死——cursor 恒 ≥ 折叠尾）。
   * Y1c T27 附言③裁定（T22 观察级登记收口）：historyId 读**入事务内**（首语句——原事务外读在
   * vacuum 换代窗/bump 窗可产混纪元信封〔cursor.historyId 与事件流纪元不一致〕；自愈面=客户端
   * historyId 不匹配→全量快照+4410 兜底仍承载）。成本论证：SystemHistory id=1 单行 PK 点读，
   * RR 快照锚从 cursor 语句改为 historyId 语句——零额外锁面（plain SELECT 非 FOR UPDATE）零额外
   * 往返（同事务语句），bump 事务（单行 UPDATE）与本读的相交窗=仅 bump 提交瞬间的快照选择差
   * ——语义恰好收口（全旧或全新，无混态）。
   */
  async snapshotEnvelope(projectId: string): Promise<RuntimeFeedSnapshotEnvelope> {
    return this.prisma.$transaction(async (tx) => {
      const historyRow = await tx.systemHistory.findUnique({ where: { id: 1 }, select: { historyId: true } });   // ⓪先 historyId（RR 快照锚——T27 附言③：与 cursor/events/docRows 同快照）
      if (!historyRow) throw new Error('SYSTEM_HISTORY_MISSING: SystemHistory 权威行缺失（feed 快照 fail-closed）');
      const historyId = historyRow.historyId;
      const cursorRow = await tx.runtimeFeedCursor.findUnique({ where: { projectId } });   // ①先 cursor（C-3：events 只见 ≤快照态）
      const lastSeq = cursorRow?.lastSeq ?? 0n;
      const events = await tx.runtimeEvent.findMany({   // ②后 events+≤lastSeq 过滤（C-3）
        where: { projectId, feedSeq: { lte: lastSeq } },
        orderBy: { feedSeq: 'asc' },
      });
      const docRows = await tx.$queryRaw<{ generation: number; pgSeq: bigint }[]>`
        SELECT "generation", "pgSeq" FROM "CanvasDoc" WHERE "projectId" = ${projectId}::text`;
      const generation = docRows[0]?.generation ?? 0;
      const pgSeq = docRows[0]?.pgSeq ?? 0n;
      const projection = foldEventsToSnapshot(projectId, generation, events.map(toWire), pgSeq, lastSeq);
      // C1-1 红⑦ 显式 unknown 面（真源=NodeExecution——PG 权威行存续；NodeArtifact 经由节点域间接
      // 同判）：折叠缺槽的已执行节点显式列出（非静默空白——与「从未执行」可区分）。
      // RR 同快照读（与 events 同语句快照——清除面与折叠面一致性由事务承担）。
      const execRows = await tx.$queryRaw<{ nodeId: string }[]>`
        SELECT "nodeId" FROM "NodeExecution" WHERE "projectId" = ${projectId}::text`;
      const unknownNodeIds = retentionUnknownNodeIds(projection.nodes, execRows);
      return {
        snapshot: projection,
        cursor: { historyId, generation, feedSeq: lastSeq.toString() },
        minRetainedSeq: (cursorRow?.minRetainedSeq ?? 0n).toString(),
        historyId,
        retention: unknownNodeIds.length > 0 ? { unknownNodeIds } : null,
      };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

}

// ── 纯函数（可测面）────────────────────────────────────────────────────────────────────

/** 行 → wire（BigInt 一律 String）。 */
export function toWire(r: { id: string; feedSeq: bigint; generation: number; kind: string; payload: unknown; docSeq: bigint | null; createdAt: Date }): RuntimeEventWireRow {
  return {
    id: r.id, feedSeq: r.feedSeq.toString(), generation: r.generation, kind: r.kind,
    payload: r.payload as RuntimeEventPayload,
    docSeq: r.docSeq === null ? null : r.docSeq.toString(),
    createdAtMs: r.createdAt.getTime(),
  };
}

/**
 * 保留事件全折叠 → 快照投影（服务端发布时 join 面+首连快照共用）：
 * 逐事件升序投影成节点槽（merge 语义由 shared mergeRuntimeProjection 单源承载——本函数只做
 * event→slot 的形状转换，逐事件构造 delta 走 merge；快照统一 cursor=lastSeq/pgSeq=CanvasDoc 水位）。
 */
export function foldEventsToSnapshot(projectId: string, generation: number, events: readonly RuntimeEventWireRow[], pgSeq: bigint, lastSeq: bigint): RuntimeProjection {
  let current: RuntimeProjection = { projectId, generation, feedSeq: '0', pgSeq: pgSeq.toString(), nodes: {} };
  for (const e of events) {
    if (e.generation !== generation) continue;   // 旧代隔离（feedSeq 跨代不重置——按 generation 过滤）
    const slot = slotOfEvent(e.payload);
    if (slot === null) continue;   // unknown kind 忽略（服务端折叠面——客户端同规则+计数）
    const [nodeId, entry] = slot;
    current = mergeDelta(current, { [nodeId]: entry }, e.feedSeq);
  }
  current = { ...current, feedSeq: lastSeq.toString(), pgSeq: pgSeq.toString() };
  return current;
}

function mergeDelta(current: RuntimeProjection, nodes: Record<string, RuntimeNodeProjectionEntry>, feedSeq: string): RuntimeProjection {
  // shared merge 单源（fullSnapshot=false 同代增量——单事件 delta 形态）
  return mergeRuntimeProjection(current, {
    projection: { projectId: current.projectId, generation: current.generation, feedSeq, pgSeq: current.pgSeq, nodes },
    fullSnapshot: false,
  });
}

/** payload → 单节点槽（unknown/非节点事件=null）。
 *  Y3 Task2（spec §3 S2）：exec.status 分支改调 shared execStatusSlotOfPayload（键有值才拷+
 *  缺合法 nodeVersion→null=整事件跳过 unknown 计数——与客户端 slotOfEventWire 同调单源；
 *  修前手拼字面量把缺键写成 undefined 值漂移面删除；fileId/jobId/reason/v/kind 不进 Fact）。 */
export function slotOfEvent(p: RuntimeEventPayload): [string, RuntimeNodeProjectionEntry] | null {
  if (p.kind === 'exec.status') {
    const slot = execStatusSlotOfPayload(p as Record<string, unknown>);
    return slot === null ? null : [p.nodeId, slot];
  }
  if (p.kind === 'exec.artifact') {
    return [p.nodeId, { artifact: { mediaId: p.mediaId, resultRef: p.resultRef, artifactRev: p.artifactRev, nodeVersion: p.nodeVersion } }];
  }
  if (p.kind === 'node.deleted') {
    return [p.nodeId, { deletedAt: { lifecycleSeq: p.lifecycleSeq, nodeVersion: p.nodeVersion } }];
  }
  if (p.kind === 'node.restored') {
    // 复活槽：restored.nodeVersion ≥ deletedAt.nodeVersion ⇒ 墓碑失活（undo 重建回渲染面）
    return [p.nodeId, { restored: { lifecycleSeq: p.lifecycleSeq, nodeVersion: p.nodeVersion } }];
  }
  return null;   // doc.vacuumed=换代通知（非节点槽——换代走全量快照）
}
