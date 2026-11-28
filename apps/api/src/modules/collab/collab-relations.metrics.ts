// apps/api/src/modules/collab/collab-relations.metrics.ts
// Y6 T18（spec §3.5 + §7 / 用例 25）：CanvasDocUpdate / CanvasDocSnapshot / CanvasDocCoalesced
// 三表的 pg_stat 膨胀观测面（api 单侧——与 yjs_updates_rows_total 同款：worker 无 gateway 读者）。
//
// 形态照 store.metrics.ts 的 keep-last reader 惯例（yjsImportCoverageOpen + yjsMetricsCollectErrorsTotal）；
// metrics 文件不 import prisma/gateway（反向依赖禁止——reader 由 api 侧 collab-observability-wiring.ts 注入）。
//
// 为什么必须有 `_max` 聚合系（spec §3.5）：check-collab-health.mjs:52 的 `get(name, labels)` 在省略
// labels 时 `labelsMatch` 恒真 ⇒ 只返回**任意一个** label 系列。给带 label 的指标挂阈值=读随机表=
// 假门禁。健康阈值因此挂无标签的 `_max` 名。
//
// 失败语义（spec §3.5 失败分支表）：
//   ① 查不到表 → 不 set 该 label（保留上次值）+ stats_fail_total；**禁置 0**；_max 从其余已知表算
//   ② last_autovacuum NULL → 写 -1；_max 排除 -1（全 -1 时 -1）
//   ③ 采集超时/池饥饿 → **2s 上限**（Promise.race，media-binding.metrics 同款）+ keep-last，不阻塞
//      scrape 的其他指标；一次失败 scrape 只记 **1 次** stats_fail_total（同 scrape 五个 gauge 共享
//      一次查询——见 readAggregates 的 inflight memo）
//   ④ 三表全查不到 → _max 写 -1（可辨识的「无数据」而非 0）
import { Counter, Gauge } from 'prom-client';

/** `{table}` 固定三值（spec §3.5——闭集：意外多行不污染聚合）。 */
export const RELATIONS_METRIC_TABLES = ['CanvasDocUpdate', 'CanvasDocSnapshot', 'CanvasDocCoalesced'] as const;
export type RelationsTable = (typeof RELATIONS_METRIC_TABLES)[number];

/** pg_stat_user_tables 单行（age=NULL→null；查询侧统一转 number）。 */
export interface RelationsStatRow {
  relname: string;
  n_dead_tup: number;
  n_live_tup: number;
  /** EXTRACT(EPOCH FROM (now() - last_autovacuum))；NULL=从未 autovacuum */
  age: number | null;
}

/** 三表聚合结果（纯函数出参——int spec 直接单元测试 -1/排除/missing 语义）。 */
export interface RelationsAggregates {
  rows: { table: RelationsTable; deadTup: number; liveTup: number; autovacuumAgeSeconds: number }[];
  /** 本次实际观测到的三表 dead_tup 最大值；三表全缺 → -1（「无数据」可辨识，不折 0） */
  deadTupMax: number;
  /** 本次实际观测到的三表年龄最大值，**排除 -1**；全 -1 或全缺 → -1 */
  autovacuumSecondsMax: number;
  /** 本次查询未返回行的表（不 set 该 label + 计 stats_fail_total） */
  missing: RelationsTable[];
}

/**
 * 纯聚合（无 IO）：把 pg_stat 行投影成三表样本 + 两个 `_max`。
 * - 非三表行被忽略（查询面意外多行不污染 max）
 * - `age == null`（last_autovacuum NULL）→ autovacuumAgeSeconds=-1
 * - `_max` 只从**本次实际观测到**的表算；`autovacuumSecondsMax` 排除 -1
 */
export function computeRelationsAggregates(rows: readonly RelationsStatRow[]): RelationsAggregates {
  const byTable = new Map<RelationsTable, RelationsStatRow>();
  for (const r of rows) {
    if ((RELATIONS_METRIC_TABLES as readonly string[]).includes(r.relname)) byTable.set(r.relname as RelationsTable, r);
  }
  const out: RelationsAggregates['rows'] = [];
  let deadTupMax = -1;
  let autovacuumSecondsMax = -1;
  for (const table of RELATIONS_METRIC_TABLES) {
    const r = byTable.get(table);
    if (!r) continue;
    const age = r.age == null ? -1 : r.age;
    out.push({ table, deadTup: r.n_dead_tup, liveTup: r.n_live_tup, autovacuumAgeSeconds: age });
    deadTupMax = Math.max(deadTupMax, r.n_dead_tup);
    if (age !== -1) autovacuumSecondsMax = Math.max(autovacuumSecondsMax, age);
  }
  return {
    rows: out,
    deadTupMax,
    autovacuumSecondsMax,
    missing: RELATIONS_METRIC_TABLES.filter((t) => !byTable.has(t)),
  };
}

/** 查询客户端最小结构面（PrismaService/stub 两面可赋——OpsGateReadClient 同族局部命名）。 */
export type RelationsStatsClient = {
  $queryRaw: <T = unknown>(q: TemplateStringsArray, ...values: unknown[]) => Promise<T>;
};

/**
 * pg_stat_user_tables 单查询（三表过滤）。`EXTRACT(EPOCH …)` 是 check-raw-sql-time 规则③明文豁免形态
 * （readCompactFoldHead 先例）；pg_stat 是内存视图，不触业务表 heap。
 */
export async function collectRelationsStats(client: RelationsStatsClient): Promise<RelationsStatRow[]> {
  const rows = await client.$queryRaw<{ relname: string; n_dead_tup: bigint | number; n_live_tup: bigint | number; age: number | null }[]>`
    SELECT relname, n_dead_tup::bigint AS n_dead_tup, n_live_tup::bigint AS n_live_tup,
           EXTRACT(EPOCH FROM (now() - last_autovacuum))::float8 AS age
    FROM pg_stat_user_tables
    WHERE relname = ANY(${[...RELATIONS_METRIC_TABLES]}::text[])`;
  return rows.map((r) => ({
    relname: r.relname,
    n_dead_tup: Number(r.n_dead_tup),
    n_live_tup: Number(r.n_live_tup),
    age: r.age == null ? null : Number(r.age),
  }));
}

/** 采集失败计数（无标签——**一次失败 scrape 记 1 次**：同 scrape 五个 gauge 共享一次查询）。 */
export const collabRelationsStatsFailTotal = new Counter({
  name: 'collab_relations_stats_fail_total',
  help: 'pg_stat_user_tables 三表膨胀采集失败次数（查询抛错/超时/缺表——keep-last：失败不置 0；同一次 scrape 五 gauge 共享一查⇒一次失败记 1 次；告警看本计数速率）',
});

/** reader 注册面（api 侧 collab-observability-wiring.ts 注入 prisma 实现）。 */
let relationsStatsReader: (() => Promise<RelationsStatRow[]>) | null = null;
export function registerRelationsStatsReader(fn: () => Promise<RelationsStatRow[]>): void { relationsStatsReader = fn; }
export function unregisterRelationsStatsReader(): void { relationsStatsReader = null; }

/** 单次 scrape 采集超时上限（spec §3.5 分支③——池饥饿/慢查不得拖住整个 /api/metrics）。 */
export const RELATIONS_STATS_TIMEOUT_MS = 2_000;

/**
 * 同一次 scrape 的五个 gauge 共享一查一失败：prom-client 的 registry.metrics()/getMetricsAsJSON()
 * 用 `Promise.all` 并发调各 metric 的 collect()，五 gauge 的 collect 在同一 microtask 批内同步启动 ⇒
 * 首个建 inflight、其余复用；settle 后清空（下一次 scrape 重新查）。
 * 返回 null=本次无样本（无 reader 或失败——keep-last：调用方不 set）。
 *
 * **清空必须挂在赋值之后**（复审 IMPORTANT）：IIFE 体若同步完成
 * （无 reader 的早退 / 同步抛错的 reader），体内 finally 会先于外层 `inflight = (async …)()` 赋值执行
 * ⇒ 赋值把已 settle 的 promise 重新装回 memo，进程余命内五 gauge 永久零样本、stats_fail_total 停止
 * 计数（膨胀门静默常绿）。改为：赋值后对**同一个** promise 挂微任务清理（`then(clear, clear)`——
 * 不用 `finally`，它派生的链在 p reject 时是未处理拒绝），且只在 memo 仍指向它时清
 * （不清别的 scrape 后来建的新 entry）。
 */
let inflight: Promise<RelationsAggregates | null> | null = null;
function readAggregates(): Promise<RelationsAggregates | null> {
  if (inflight) return inflight;
  const p = (async (): Promise<RelationsAggregates | null> => {
    const reader = relationsStatsReader;
    if (reader == null) return null;   // worker/未接线：零样本零计数（api 单侧登记面）
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const rows = await Promise.race([
        reader(),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('relations stats collect 超时')), RELATIONS_STATS_TIMEOUT_MS); }),
      ]);
      const agg = computeRelationsAggregates(rows);
      if (agg.missing.length > 0) collabRelationsStatsFailTotal.inc();   // 缺表=fail（不 set 该 label、_max 排除）
      return agg;
    } catch {
      collabRelationsStatsFailTotal.inc();   // 查询失败/超时：keep-last（不 set 0）
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  })();
  inflight = p;
  // 微任务上清（此刻 inflight 已赋值）：只清自己这一条，避免误清下一次 scrape 的新 entry。
  // 用 `then(onFulfilled, onRejected)` 而非 `finally`——后者派生链在 p reject 时成为未处理拒绝。
  const clear = () => { if (inflight === p) inflight = null; };
  void p.then(clear, clear);
  return p;
}

export const collabRelationsDeadTup = new Gauge({
  name: 'collab_relations_dead_tup',
  help: 'pg_stat_user_tables.n_dead_tup（table=CanvasDocUpdate/CanvasDocSnapshot/CanvasDocCoalesced；查询失败/超时/缺表=保留上次值不置 0）',
  labelNames: ['table'] as const,
  async collect() { const agg = await readAggregates(); if (!agg) return; for (const r of agg.rows) this.set({ table: r.table }, r.deadTup); },
});

export const collabRelationsLiveTup = new Gauge({
  name: 'collab_relations_live_tup',
  help: 'pg_stat_user_tables.n_live_tup（table 三值同上；查询失败/超时/缺表=保留上次值不置 0）',
  labelNames: ['table'] as const,
  async collect() { const agg = await readAggregates(); if (!agg) return; for (const r of agg.rows) this.set({ table: r.table }, r.liveTup); },
});

export const collabRelationsLastAutovacuumSeconds = new Gauge({
  name: 'collab_relations_last_autovacuum_seconds',
  help: '距上次 autovacuum 秒数（table 三值同上；last_autovacuum NULL=从未 autovacuum 写 -1）',
  labelNames: ['table'] as const,
  async collect() { const agg = await readAggregates(); if (!agg) return; for (const r of agg.rows) this.set({ table: r.table }, r.autovacuumAgeSeconds); },
});

/** 健康门禁专用（无标签——check-collab-health 的 gauge-max 只读单 series，带 label 会读随机表）。 */
export const collabRelationsDeadTupMax = new Gauge({
  name: 'collab_relations_dead_tup_max',
  help: '三表 n_dead_tup 的本次观测最大值（健康阈值挂本名——带 label 的 collab_relations_dead_tup 只到任意一表；三表全缺=-1）',
  async collect() { const agg = await readAggregates(); if (!agg) return; this.set(agg.deadTupMax); },
});

export const collabRelationsLastAutovacuumSecondsMax = new Gauge({
  name: 'collab_relations_last_autovacuum_seconds_max',
  help: '三表距上次 autovacuum 秒数的本次观测最大值（排除 -1=从未 autovacuum；全 -1 或全缺=-1）',
  async collect() { const agg = await readAggregates(); if (!agg) return; this.set(agg.autovacuumSecondsMax); },
});
