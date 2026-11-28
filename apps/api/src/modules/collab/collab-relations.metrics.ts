// apps/api/src/modules/collab/collab-relations.metrics.ts
// Y6 T18（spec §3.5 + §7 / 用例 25）：CanvasDocUpdate / CanvasDocSnapshot / CanvasDocCoalesced
// 三表的 pg_stat 膨胀观测面（api 单侧——与 yjs_updates_rows_total 同款：worker 无 gateway 读者）。
//
// 形态照 store.metrics.ts 的 keep-last reader 惯例（yjsImportCoverageOpen + yjsMetricsCollectErrorsTotal）：
// 模块级单例 + prom-client 缺省 registers（=globalRegistry）；metrics 文件不 import prisma/gateway
// （反向依赖禁止——reader 由 api 侧 collab-observability-wiring.ts 注入）。
//
// 为什么必须有 `_max` 聚合系（spec §3.5）：check-collab-health.mjs:52 的 `get(name, labels)` 在省略
// labels 时 `labelsMatch` 恒真 ⇒ 只返回**任意一个** label 系列。给带 label 的指标挂阈值=读随机表=
// 假门禁。健康阈值因此挂无标签的 `_max` 名。
//
// 失败语义（spec §3.5 失败分支表）：
//   ① 查不到表 → 不 set 该 label（保留上次值）+ stats_fail_total；**禁置 0**；_max 从其余已知表算
//   ② last_autovacuum NULL → 写 -1；_max 排除 -1（全 -1 时 -1）
//   ③ 采集超时/池饥饿 → try/catch 跳过本次样本，不阻塞其他指标（keep-last）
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
 * （readCompactFoldHead 先例）；count 类读走 pg_stat 视图本身，不触业务表 heap。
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

/** 采集失败计数（无标签——一次失败 scrape 记一次；告警看速率不看 gauge 值）。 */
export const collabRelationsStatsFailTotal = new Counter({
  name: 'collab_relations_stats_fail_total',
  help: 'pg_stat_user_tables 三表膨胀采集失败次数（查询抛错/超时/缺表——keep-last：失败不置 0，告警看本计数速率）',
});

/** reader 注册面（api 侧 collab-observability-wiring.ts 注入 prisma 实现）。 */
let relationsStatsReader: (() => Promise<RelationsStatRow[]>) | null = null;
export function registerRelationsStatsReader(fn: () => Promise<RelationsStatRow[]>): void { relationsStatsReader = fn; }
export function unregisterRelationsStatsReader(): void { relationsStatsReader = null; }

/**
 * 一次 collect：reader 未接线=零样本零计数（worker 进程/api 未接线——与 yjs_updates_rows_total 的
 * 「无 reader 折 0」不同：这里**不 set**，避免把「未接线」伪造成 0 膨胀）；查询抛错=stats_fail_total
 * + 零样本（keep-last）；缺表=stats_fail_total + 其余表照常出样本（_max 排除缺失表）。
 */
async function readAggregates(): Promise<RelationsAggregates | null> {
  const reader = relationsStatsReader;
  if (reader == null) return null;
  try {
    const agg = computeRelationsAggregates(await reader());
    if (agg.missing.length > 0) collabRelationsStatsFailTotal.inc();   // 缺表=fail（不 set 该 label、_max 排除）
    return agg;
  } catch {
    collabRelationsStatsFailTotal.inc();   // 查询失败：keep-last（不 set 0）
    return null;
  }
}

export const collabRelationsDeadTup = new Gauge({
  name: 'collab_relations_dead_tup',
  help: 'pg_stat_user_tables.n_dead_tup（table=CanvasDocUpdate/CanvasDocSnapshot/CanvasDocCoalesced；查询失败或缺表=保留上次值不置 0）',
  labelNames: ['table'] as const,
  async collect() { const agg = await readAggregates(); if (!agg) return; for (const r of agg.rows) this.set({ table: r.table }, r.deadTup); },
});

export const collabRelationsLiveTup = new Gauge({
  name: 'collab_relations_live_tup',
  help: 'pg_stat_user_tables.n_live_tup（table 三值同上；查询失败或缺表=保留上次值不置 0）',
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
