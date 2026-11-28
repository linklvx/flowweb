// apps/api/src/modules/collab/collab-relations-metrics.int.spec.ts
// Y6 T18（spec §3.5 + §7 / 用例 25）：CanvasDoc{Update,Snapshot,Coalesced} 三表的 pg_stat 膨胀面。
// 覆盖：
//  ① 纯聚合 helper（computeRelationsAggregates）——-1 排除 / 三表全缺 / _max 语义（无 DB 依赖）；
//  ② 真 PG 查询路径：三表有样本、DELETE 后 n_dead_tup 与 gauge 同值（读数回比）；
//  ③ SQL 失败 → collab_relations_stats_fail_total 递增且三表 gauge 保持上次值（不置 0）；
//  ④ last_autovacuum 为 NULL → 该表 -1 且 _max 排除（走纯函数+reader 双面）；
//  ⑤ 三表全查不到 → _max = -1 且三表 label 全部不 set。
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { register } from 'prom-client';
import {
  computeRelationsAggregates,
  collectRelationsStats,
  registerRelationsStatsReader,
  unregisterRelationsStatsReader,
  RELATIONS_METRIC_TABLES,
  RELATIONS_STATS_TIMEOUT_MS,
} from './collab-relations.metrics';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;

type GaugeSnapshot = { sum: number; samples: Record<string, number> };

async function gaugeSnapshot(name: string): Promise<GaugeSnapshot> {
  const m = register.getSingleMetric(name);
  if (!m) return { sum: 0, samples: {} };
  const json = (await m.get()) as unknown as { values: { value: number; labels: Record<string, string> }[] };
  const samples: Record<string, number> = {};
  for (const v of json.values) samples[v.labels.table ?? ''] = v.value;
  return { sum: json.values.reduce((a, v) => a + v.value, 0), samples };
}

async function counterTotal(name: string): Promise<number> {
  const m = register.getSingleMetric(name);
  if (!m) return 0;
  const json = (await m.get()) as unknown as { values: { value: number }[] };
  return json.values.reduce((a, v) => a + v.value, 0);
}

describe('Y6 T18 用例 25——表膨胀聚合纯函数（无 DB）', () => {
  it('三表齐全：_max = 三表 max；last_autovacuum NULL → -1 且 _max 排除该表', () => {
    const agg = computeRelationsAggregates([
      { relname: 'CanvasDocUpdate', n_dead_tup: 12, n_live_tup: 3, age: 3600 },
      { relname: 'CanvasDocSnapshot', n_dead_tup: 5000, n_live_tup: 7, age: -1 },   // NULL → -1
      { relname: 'CanvasDocCoalesced', n_dead_tup: 0, n_live_tup: 0, age: 7200 },
    ]);
    expect(agg.rows).toEqual([
      { table: 'CanvasDocUpdate', deadTup: 12, liveTup: 3, autovacuumAgeSeconds: 3600 },
      { table: 'CanvasDocSnapshot', deadTup: 5000, liveTup: 7, autovacuumAgeSeconds: -1 },
      { table: 'CanvasDocCoalesced', deadTup: 0, liveTup: 0, autovacuumAgeSeconds: 7200 },
    ]);
    expect(agg.deadTupMax).toBe(5000);
    // -1 不参与 max：7200（不是 3600，也不能是 -1 被 max 折成 7200——两者都在，正确就是 7200）
    expect(agg.autovacuumSecondsMax).toBe(7200);
    expect(agg.missing).toEqual([]);
  });

  it('三表全 last_autovacuum NULL（**真实 null 输入**，不是预折 -1）→ 该表 -1 且 _max 排除；全 NULL → _max = -1', () => {
    const mixed = computeRelationsAggregates([
      { relname: 'CanvasDocUpdate', n_dead_tup: 3, n_live_tup: 1, age: 60 },
      { relname: 'CanvasDocSnapshot', n_dead_tup: 4, n_live_tup: 1, age: null },   // 真 NULL（从未 autovacuum）
      { relname: 'CanvasDocCoalesced', n_dead_tup: 5, n_live_tup: 1, age: 120 },
    ]);
    // NULL 行被投影成 -1（不是 0、不是 null、不是被跳过）
    expect(mixed.rows.find((r) => r.table === 'CanvasDocSnapshot')?.autovacuumAgeSeconds).toBe(-1);
    expect(mixed.autovacuumSecondsMax, 'NULL 表不参与 _max（120 ≠ 排除前会得到的 max 也没问题，但 60/120 对比可辨）').toBe(120);
    const allNull = computeRelationsAggregates(RELATIONS_METRIC_TABLES.map((table) => ({ relname: table, n_dead_tup: 1, n_live_tup: 1, age: null })));
    expect(allNull.rows.map((r) => r.autovacuumAgeSeconds)).toEqual([-1, -1, -1]);
    expect(allNull.autovacuumSecondsMax, '全 NULL → -1（可辨识「从未 autovacuum」）').toBe(-1);
    expect(allNull.deadTupMax).toBe(1);
  });

  it('三表全 last_autovacuum NULL → _max = -1（无数据可辨识，不折 0）', () => {
    const agg = computeRelationsAggregates(RELATIONS_METRIC_TABLES.map((table) => ({ relname: table, n_dead_tup: 1, n_live_tup: 1, age: -1 })));
    expect(agg.autovacuumSecondsMax).toBe(-1);
    expect(agg.deadTupMax).toBe(1);
  });

  it('部分表缺行：missing 列出；_max 只从在场表算；全缺 → _max = -1', () => {
    const partial = computeRelationsAggregates([
      { relname: 'CanvasDocUpdate', n_dead_tup: 42, n_live_tup: 1, age: 60 },
    ]);
    expect(partial.missing).toEqual(['CanvasDocSnapshot', 'CanvasDocCoalesced']);
    expect(partial.deadTupMax).toBe(42);
    expect(partial.autovacuumSecondsMax).toBe(60);

    const none = computeRelationsAggregates([]);
    expect(none.rows).toEqual([]);
    expect(none.missing).toEqual([...RELATIONS_METRIC_TABLES]);
    expect(none.deadTupMax).toBe(-1);
    expect(none.autovacuumSecondsMax).toBe(-1);
  });

  it('非三表行被忽略（查询面意外多行不污染 max）', () => {
    const agg = computeRelationsAggregates([
      { relname: 'CanvasDoc', n_dead_tup: 999_999, n_live_tup: 1, age: 999_999 },
      { relname: 'CanvasDocUpdate', n_dead_tup: 5, n_live_tup: 1, age: 10 },
    ]);
    expect(agg.deadTupMax).toBe(5);
    expect(agg.autovacuumSecondsMax).toBe(10);
    expect(agg.missing).toEqual(['CanvasDocSnapshot', 'CanvasDocCoalesced']);
  });
});

/** 复审回归腿（memo 锁死）：清掉三表 label 序列后按 scrape 断言样本出现/不出现。
 *  用 metric.reset() 保证断言不被前序用例残留样本假绿——两腿专门咬「inflight 被同步 settle 的
 *  promise 锁死」缺陷（修前：无 reader/同步抛错一次后，进程余命内永远零样本）。 */
async function resetLabeledGauges(): Promise<void> {
  for (const name of [
    'collab_relations_dead_tup',
    'collab_relations_live_tup',
    'collab_relations_last_autovacuum_seconds',
    'collab_relations_dead_tup_max',
    'collab_relations_last_autovacuum_seconds_max',
  ]) {
    (register.getSingleMetric(name) as unknown as { reset(): void }).reset();
  }
}

const GOOD_ROWS = [
  { relname: 'CanvasDocUpdate', n_dead_tup: 7, n_live_tup: 1, age: 10 },
  { relname: 'CanvasDocSnapshot', n_dead_tup: 8, n_live_tup: 1, age: 20 },
  { relname: 'CanvasDocCoalesced', n_dead_tup: 9, n_live_tup: 1, age: 30 },
];

describe('Y6 T18 复审——memo 不锁死（无 DB）', () => {
  afterEach(() => { unregisterRelationsStatsReader(); });

  it('无 reader 的一次 scrape 之后注册 reader：下一次 scrape 必须产出三表样本（修前=永久零样本）', async () => {
    await resetLabeledGauges();
    unregisterRelationsStatsReader();
    await register.getMetricsAsJSON();   // ① 无 reader：同步早退（修前把已 settle 的 promise 装回 memo）
    expect(Object.keys((await gaugeSnapshot('collab_relations_dead_tup')).samples).length).toBe(0);

    registerRelationsStatsReader(async () => GOOD_ROWS);   // ② 后来才接线
    await register.getMetricsAsJSON();   // ③ 下一次 scrape
    const dead = await gaugeSnapshot('collab_relations_dead_tup');
    expect(dead.samples.CanvasDocUpdate, '修前此处=undefined（memo 锁死，五 gauge 永久空）').toBe(7);
    expect(dead.samples.CanvasDocCoalesced).toBe(9);
    expect((await gaugeSnapshot('collab_relations_dead_tup_max')).sum).toBe(9);
  });

  it('同步抛错（非 async）reader 的一次 scrape 之后换好 reader：下一次 scrape 必须重试并产出样本', async () => {
    await resetLabeledGauges();
    unregisterRelationsStatsReader();
    // 非 async 函数：调用即同步抛（IIFE 体在无 await 前同步完成——修前 finally 先于 inflight 赋值）
    registerRelationsStatsReader((() => { throw new Error('同步抛错（测试注入）'); }) as never);
    const failBefore = await counterTotal('collab_relations_stats_fail_total');
    await register.getMetricsAsJSON();
    expect(await counterTotal('collab_relations_stats_fail_total') - failBefore, '同步抛错也计一次失败').toBe(1);
    expect(Object.keys((await gaugeSnapshot('collab_relations_dead_tup')).samples).length).toBe(0);

    unregisterRelationsStatsReader();
    registerRelationsStatsReader(async () => GOOD_ROWS);
    await register.getMetricsAsJSON();
    const dead = await gaugeSnapshot('collab_relations_dead_tup');
    expect(dead.samples.CanvasDocUpdate, '修前此处=undefined（失败后不再重试）').toBe(7);
  });
});

maybe('Y6 T18 用例 25——三表 pg_stat 真库路径', () => {
  const prisma = new PrismaClient();

  afterEach(() => { unregisterRelationsStatsReader(); });
  afterAll(async () => { await prisma.$disconnect(); });

  it('三表有样本：gauge 值 = 库内 n_dead_tup/n_live_tup 读数；_max = 三表 max', async () => {
    const dbRows = await prisma.$queryRawUnsafe<{ relname: string; n_dead_tup: bigint; n_live_tup: bigint; age: number | null }[]>(
      `SELECT relname, n_dead_tup::bigint AS n_dead_tup, n_live_tup::bigint AS n_live_tup, EXTRACT(EPOCH FROM (now() - last_autovacuum))::float8 AS age
         FROM pg_stat_user_tables WHERE relname = ANY($1)`,
      [...RELATIONS_METRIC_TABLES],
    );
    const byTable = new Map(dbRows.map((r) => [r.relname, r]));
    for (const t of RELATIONS_METRIC_TABLES) {
      expect(byTable.has(t), `真库缺 pg_stat 行：${t}（P3 探针前提被破坏）`).toBe(true);
    }

    registerRelationsStatsReader(() => collectRelationsStats(prisma as never));
    await (register.getSingleMetric('collab_relations_dead_tup') as { get(): Promise<unknown> }).get();
    await (register.getSingleMetric('collab_relations_live_tup') as { get(): Promise<unknown> }).get();
    await (register.getSingleMetric('collab_relations_dead_tup_max') as { get(): Promise<unknown> }).get();
    await (register.getSingleMetric('collab_relations_last_autovacuum_seconds') as { get(): Promise<unknown> }).get();
    await (register.getSingleMetric('collab_relations_last_autovacuum_seconds_max') as { get(): Promise<unknown> }).get();

    const dead = await gaugeSnapshot('collab_relations_dead_tup');
    const live = await gaugeSnapshot('collab_relations_live_tup');
    let expectedMax = -1;
    let expectedAgeMax = -1;
    for (const t of RELATIONS_METRIC_TABLES) {
      const row = byTable.get(t)!;
      expect(dead.samples[t], `${t} dead gauge 与库内读数同值`).toBe(Number(row.n_dead_tup));
      expect(live.samples[t], `${t} live gauge 与库内读数同值`).toBe(Number(row.n_live_tup));
      expectedMax = Math.max(expectedMax, Number(row.n_dead_tup));
      if (row.age != null) expectedAgeMax = Math.max(expectedAgeMax, row.age);
    }
    expect((await gaugeSnapshot('collab_relations_dead_tup_max')).sum).toBe(expectedMax);

    // I-4 第二半：autovacuum 年龄 gauge **真库读数**（NULL→-1；_max 排除 -1）——不能只有纯函数腿。
    const age = await gaugeSnapshot('collab_relations_last_autovacuum_seconds');
    expect(Object.keys(age.samples).length, '三表 autovacuum 年龄都必须有 label 样本').toBe(RELATIONS_METRIC_TABLES.length);
    for (const t of RELATIONS_METRIC_TABLES) {
      const row = byTable.get(t)!;
      const expected = row.age == null ? -1 : row.age;
      // 真库读数与断言之间只隔一次查询往返；年龄是秒级浮点——容许 5s 漂移（NULL 的 -1 精确相等）
      if (expected === -1) expect(age.samples[t], `${t} last_autovacuum NULL ⇒ -1`).toBe(-1);
      else expect(Math.abs(age.samples[t]! - expected), `${t} autovacuum 年龄 ≈ 库内读数（±5s）`).toBeLessThanOrEqual(5);
    }
    const ageMax = (await gaugeSnapshot('collab_relations_last_autovacuum_seconds_max')).sum;
    if (expectedAgeMax === -1) expect(ageMax, '全 NULL ⇒ _max=-1').toBe(-1);
    else expect(Math.abs(ageMax - expectedAgeMax), '_max = 排除 -1 后的最大年龄（±5s）').toBeLessThanOrEqual(5);
  }, 60_000);

  it('人为 DELETE 后：gauge 逐字等于库内 n_dead_tup 读数（pg_stat 估计值，不钉 >0）', async () => {
    // 造一批可删数据（CanvasDocCoalesced 无 FK——直接插最小形态行），批量删后 ANALYZE 让统计刷新。
    const PID = 'y6-t18-relations-int';
    const before = await prisma.$queryRawUnsafe<{ n_dead_tup: bigint }[]>(
      `SELECT n_dead_tup::bigint AS n_dead_tup FROM pg_stat_user_tables WHERE relname = 'CanvasDocCoalesced'`,
    );
    const bulk = Array.from({ length: 400 }, (_, i) => ({
      projectId: PID, generation: 1, seq: BigInt(990_100 + i), updateHash: '0'.repeat(64), sourceSeq: 990_000n, reason: 'y6-t18-probe', createdAt: new Date(),
    }));
    await prisma.canvasDocCoalesced.createMany({ data: bulk, skipDuplicates: true });
    await prisma.canvasDocCoalesced.deleteMany({ where: { projectId: PID } });
    await prisma.$executeRawUnsafe(`ANALYZE "CanvasDocCoalesced"`);

    const db = await prisma.$queryRawUnsafe<{ n_dead_tup: bigint; n_live_tup: bigint }[]>(
      `SELECT n_dead_tup::bigint AS n_dead_tup, n_live_tup::bigint AS n_live_tup FROM pg_stat_user_tables WHERE relname = 'CanvasDocCoalesced'`,
    );
    expect(db.length).toBe(1);
    const dbDead = Number(db[0]!.n_dead_tup);
    // `n_dead_tup` 是 ANALYZE/autovacuum 维护的**估计值**：本机 autovacuum 可能在断言前把它清零，
    // 钉 `> 0` 会随机红（已实测）。本用例的真不变量=**gauge 与库内读数逐字相等**（读数可以是 0）。
    expect(dbDead, 'n_dead_tup 非负（估计值域）').toBeGreaterThanOrEqual(0);
    expect(dbDead).toBeGreaterThanOrEqual(Number(before[0]?.n_dead_tup ?? 0n) - 0);   // 不因本用例写入而减少（autovacuum 窗内可为 0）

    registerRelationsStatsReader(() => collectRelationsStats(prisma as never));
    await (register.getSingleMetric('collab_relations_dead_tup') as { get(): Promise<unknown> }).get();
    const dead = await gaugeSnapshot('collab_relations_dead_tup');
    expect(dead.samples.CanvasDocCoalesced, 'gauge 必须等于库内真值（不是 >0 的模糊断言）').toBe(dbDead);
  }, 60_000);

  it('SQL 失败：**一次失败 scrape** 只 +1 stats_fail_total，三表 gauge 保持上次值（不置 0）', async () => {
    // 先建一次正常样本（保证 keep-last 有值可保）
    registerRelationsStatsReader(() => collectRelationsStats(prisma as never));
    await (register.getSingleMetric('collab_relations_dead_tup') as { get(): Promise<unknown> }).get();
    const last = await gaugeSnapshot('collab_relations_dead_tup');
    const lastLive = await gaugeSnapshot('collab_relations_live_tup');
    const lastAge = await gaugeSnapshot('collab_relations_last_autovacuum_seconds');
    expect(Object.keys(last.samples).length, '前置：先行样本必须有三个 label').toBe(RELATIONS_METRIC_TABLES.length);
    const failBefore = await counterTotal('collab_relations_stats_fail_total');

    // 换成抛错 reader（模拟连接/权限失败）
    unregisterRelationsStatsReader();
    registerRelationsStatsReader(async () => { throw new Error('pg_stat_user_tables 查询失败（测试注入）'); });
    // 一次真实 scrape（prom-client registry.metrics() 等价面：全部 metric 各 collect 一次——五 gauge 并发）
    await register.getMetricsAsJSON();

    const failAfter = await counterTotal('collab_relations_stats_fail_total');
    expect(failAfter - failBefore, '一次失败 scrape 恰 +1（五 gauge 共享一查；红相=每 gauge 各记一次 ⇒ +5）').toBe(1);
    expect((await gaugeSnapshot('collab_relations_dead_tup')).samples, 'keep-last：失败不清 label 序列、不置 0').toEqual(last.samples);
    expect((await gaugeSnapshot('collab_relations_live_tup')).samples, 'live_tup 同样 keep-last').toEqual(lastLive.samples);
    expect((await gaugeSnapshot('collab_relations_last_autovacuum_seconds')).samples, 'autovacuum 年龄同样 keep-last').toEqual(lastAge.samples);
    // `_max` 也不被失败冲成 0（不 set 保上次值；两 `_max` 命中时才有样本，故只断言「不因失败变成 0 的新样本」）
    const maxAfter = (await gaugeSnapshot('collab_relations_dead_tup_max')).sum;
    expect(maxAfter).toBeGreaterThan(0);
  }, 60_000);

  it('采集超时（spec §3.5 分支③）：2s 上限、不阻塞 scrape、一次失败只 +1', async () => {
    unregisterRelationsStatsReader();
    registerRelationsStatsReader(() => new Promise<never>(() => {}));   // 永不 settle=池饥饿/慢查
    const failBefore = await counterTotal('collab_relations_stats_fail_total');
    const t0 = Date.now();
    await register.getMetricsAsJSON();   // 整个 scrape 必须返回（不被挂住的 reader 拖死）
    const elapsed = Date.now() - t0;
    expect(elapsed, '集采必须在 2s 上限附近返回（不无限挂）').toBeLessThan(RELATIONS_STATS_TIMEOUT_MS + 3_000);
    expect(elapsed).toBeGreaterThanOrEqual(RELATIONS_STATS_TIMEOUT_MS - 200);
    expect(await counterTotal('collab_relations_stats_fail_total') - failBefore, '超时=一次失败 scratch ⇒ +1').toBe(1);
  }, 30_000);

  it('三表全查不到：_max = -1，三表 label **保持上次值**（不 set、不置 0；stats_fail_total 计数）', async () => {
    // 先建三表正常样本（M-4：全缺时三 labeled gauge 必须不被触碰）
    registerRelationsStatsReader(() => collectRelationsStats(prisma as never));
    await register.getMetricsAsJSON();
    const beforeDead = await gaugeSnapshot('collab_relations_dead_tup');
    const beforeLive = await gaugeSnapshot('collab_relations_live_tup');
    const beforeAge = await gaugeSnapshot('collab_relations_last_autovacuum_seconds');
    expect(Object.keys(beforeDead.samples).length, '前置：三表样本在').toBe(RELATIONS_METRIC_TABLES.length);

    // 空行 reader 驱动「查询成功但零行」——与生产查询同一聚合函数（computeRelationsAggregates）
    unregisterRelationsStatsReader();
    registerRelationsStatsReader(async () => []);
    const failBefore = await counterTotal('collab_relations_stats_fail_total');
    await (register.getSingleMetric('collab_relations_dead_tup') as { get(): Promise<unknown> }).get();
    await (register.getSingleMetric('collab_relations_dead_tup_max') as { get(): Promise<unknown> }).get();
    await (register.getSingleMetric('collab_relations_last_autovacuum_seconds_max') as { get(): Promise<unknown> }).get();
    expect((await gaugeSnapshot('collab_relations_dead_tup_max')).sum, '全缺 → _max = -1（可辨识「无数据」）').toBe(-1);
    expect((await gaugeSnapshot('collab_relations_last_autovacuum_seconds_max')).sum).toBe(-1);
    expect(await counterTotal('collab_relations_stats_fail_total'), '缺表计 stats_fail_total').toBeGreaterThan(failBefore);
    // M-4：三个 labeled gauge 的样本与值逐字不动（不 set 缺失表、更不置 0）
    expect((await gaugeSnapshot('collab_relations_dead_tup')).samples, '全缺时 dead_tup 三 label 原值不动').toEqual(beforeDead.samples);
    expect((await gaugeSnapshot('collab_relations_live_tup')).samples, '全缺时 live_tup 三 label 原值不动').toEqual(beforeLive.samples);
    expect((await gaugeSnapshot('collab_relations_last_autovacuum_seconds')).samples, '全缺时 autovacuum 三 label 原值不动').toEqual(beforeAge.samples);
  }, 30_000);
});
