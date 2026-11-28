// Y1c T11：CollabCompactPoller（worker 进程 compact 轮询 DB poller）——时间门/扫描候选/启动续跑
// 接线/装配面。unit 面=mock repo/prisma（tick 行为）；int 面（真 PG）=启动续跑 kill 窗收敛
// （红组②的 poller 侧锚——repo 侧语义锚在 canvas-doc-compact-publish.int.spec）。
// Y6 T14：候选 SQL 加维护关闸+keyset、门限判据接两段式 stats（readCompactFoldHead/Bytes）、
// 旧代收敛扫描（pruneSnapshots）；模块级 COMPACT_POLL_INTERVAL_MS 裸读退役（setInterval 用
// readCompactPollIntervalMs）——本 spec 的该常量断言删除（config 读面断言在 collab-compact.config.spec）。
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Logger } from '@nestjs/common';   // Y6 T15 I-1：启动日志生效值断言面
import { CollabCompactPoller } from './collab-compact.poller';
import { COMPACT_INTERVAL_MS } from './collab-persistence.service';
import type { CompactFoldHead } from './collab-compact-gate';

/** 段一读出形态（默认=行数达标可折——既有「时间窗过⇒compact」用例语义保持）。 */
const head = (o: Partial<CompactFoldHead> = {}): CompactFoldHead => ({
  generation: 1, stateSeq: 0n, pendingRows: 32, oldestPendingAgeMs: 0, baseBytes: 0, maintenanceId: null, ...o,
});

/** 最小 prisma 面（$queryRaw 按 SQL 形状分派：候选扫描/frozen_age 聚合/旧代收敛扫描——C2-1 tick
 *  增刷 gauge 面；gate 授权读在 repo.compact ⓪ 内部（tick 不直读），本 mock 的 repo.compact 为
 *  stub 故无此查询）。 */
const buildPrisma = (candidates: string[]) => ({
  $queryRaw: vi.fn(async (q: TemplateStringsArray, ..._vals: unknown[]) => {
    const sql = q.join('?');
    if (sql.includes('MIN("frozenAt")')) return [{ age: 0 }];                       // C2-1 frozen_age 聚合（boot/tick 刷新）
    if (sql.includes('"CanvasDocSnapshot" s')) return [];                            // Y6 T14：旧代收敛扫描（本 spec 无旧代布景）
    return candidates.map((projectId) => ({ projectId }));
  }),
});

/** Y6 T14：poller 的 repo 端口——stats 读面缺省齐（否则门限判据 TypeError）。 */
const buildRepo = (over: Record<string, unknown> = {}): {
  compact: ReturnType<typeof vi.fn>;
  resumePurges: ReturnType<typeof vi.fn>;
  readCompactFoldHead: ReturnType<typeof vi.fn>;
  readCompactFoldBytes: ReturnType<typeof vi.fn>;
  pruneSnapshots: ReturnType<typeof vi.fn>;
  assertSchemaGenerationDiscipline: ReturnType<typeof vi.fn>;
} => ({
  compact: vi.fn(async () => ({ compacted: true as const, snapshotBytes: 1, deletedRows: 2, tombstoneBytes: 0, snapshotRev: 1n, stateSeq: 1n, purgeBelowSeq: 1n })),
  resumePurges: vi.fn(async () => 0),
  readCompactFoldHead: vi.fn(async () => head()),
  readCompactFoldBytes: vi.fn(async () => 0),
  pruneSnapshots: vi.fn(async () => undefined),
  assertSchemaGenerationDiscipline: vi.fn(async () => undefined),
  ...over,
});

describe('Y1c T11 CollabCompactPoller（unit——tick 行为）', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('最小间隔常量仍与 api 侧 maybeCompact 同源（COMPACT_INTERVAL_MS=60s；轮询周期读面归 config——本 spec 不钉模块常量）', () => {
    expect(COMPACT_INTERVAL_MS).toBe(60_000);   // 时间门与 api 侧 maybeCompact 同源常量（不抄第二份）
  });

  // 评审 I-2 正锚：onModuleInit 的 setInterval 周期必须来自 readCompactPollIntervalMs()（config 单点），
  // 不是字面量 60_000——否则 COLLAB_COMPACT_POLL_INTERVAL_MS 被静默忽略且全绿。
  it('setInterval 周期=readCompactPollIntervalMs()（COLLAB_COMPACT_POLL_INTERVAL_MS=1500 → 武装 1500ms；字面量 60_000 即红）', async () => {
    vi.stubEnv('COLLAB_COMPACT_POLL_INTERVAL_MS', '1500');
    const spy = vi.spyOn(globalThis, 'setInterval');
    const repo = buildRepo();
    const poller = new CollabCompactPoller(buildPrisma([]) as never, repo as never);
    await poller.onModuleInit();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]![1]).toBe(1_500);   // 红相：写死 60_000 时此处=60000
    await poller.onApplicationShutdown();
    vi.unstubAllEnvs();
    vi.stubEnv('COLLAB_COMPACT_POLL_INTERVAL_MS', '');   // 空串=未设 → 缺省 60_000（读面 blankToUnset 同义）
    const spy2 = vi.spyOn(globalThis, 'setInterval');
    const p2 = new CollabCompactPoller(buildPrisma([]) as never, buildRepo() as never);
    await p2.onModuleInit();
    expect(spy2.mock.calls[0]![1]).toBe(60_000);
    await p2.onApplicationShutdown();
  });

  it('tick：候选 → compact 全管线；时间门（同窗二跳=skipped）；失败面分档计数不告警污染', async () => {
    const repo = buildRepo();
    const poller = new CollabCompactPoller(buildPrisma(['p1']) as never, repo as never);
    await poller.tick();
    expect(repo.compact).toHaveBeenCalledWith('p1');
    // 时间门：同窗二跳=skipped（仅成功开新窗——maybeCompact 同义；Y6 T14 档名 skipped-interval）
    await poller.tick();
    expect(repo.compact).toHaveBeenCalledTimes(1);
    // miss 档=正常折返（授权 CAS 败——计数非告警）
    (repo.compact as ReturnType<typeof vi.fn>).mockResolvedValue({ compacted: false, reason: 'miss' as const });
    const fresh = new CollabCompactPoller(buildPrisma(['p2']) as never, repo as never);
    await fresh.tick();
    expect(await metricValue('miss')).toBeGreaterThanOrEqual(1);
  });

  it('tick 单飞互斥：running 期二入即返（重放吃内存——防 tick 叠跑）', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const repo = buildRepo({
      compact: vi.fn(async () => { await gate; return { compacted: false as const, reason: 'empty' as const }; }),
    });
    const poller = new CollabCompactPoller(buildPrisma(['p1']) as never, repo as never);
    const first = poller.tick();
    expect(await poller.tick()).toBeUndefined();   // 二入即返（不叠跑）
    release();
    await first;
  });

  it('onModuleInit：启动续跑先行+周期 timer 武装（unref）+shutdown 清 timer；C2-1 boot 扫行初始化 frozen_age gauge', async () => {
    const repo = buildRepo({ resumePurges: vi.fn(async () => 2), assertSchemaGenerationDiscipline: vi.fn(async () => undefined) });
    const prisma = buildPrisma([]);
    const poller = new CollabCompactPoller(prisma as never, repo as never);
    await poller.onModuleInit();
    expect(repo.resumePurges).toHaveBeenCalledTimes(1);   // kill 窗清理义务先于新扫描
    // C2-1：boot 即扫 FROZEN 行初始化 collab_ops_gate_frozen_age（MIN(frozenAt) 聚合——非等首 tick）
    expect(prisma.$queryRaw.mock.calls.some((c) => String(c[0]).includes('MIN("frozenAt")'))).toBe(true);
    await poller.onApplicationShutdown();
  });

  // M1（T12 双评审）：worker 启动面同断言——api 面 startCollabAfterLease 的 schemaVersion⇒generation
  // 断言原本不经 worker 进程（poller 是 worker 唯一 CanvasDoc 触碰面）。fail-closed 形态：违例=拒启
  // poller 周期+ERROR（不阻进程退出语义可不同）+零 CanvasDoc 触碰（resumePurges/compact 不达）。
  it('M1 启动面断言：违例布景 ⇒ poller 拒启周期（timer 不武装）+resumePurges 零调用（红=旧实现无断言直达续跑）', async () => {
    const repo = buildRepo({
      assertSchemaGenerationDiscipline: vi.fn(async () => {
        throw Object.assign(new Error('schemaVersion⇒generation 启动断言违反（1 行——schema 硬切换未伴随换代/清理）'), { schemaGenerationViolation: true });
      }),
    });
    const poller = new CollabCompactPoller(buildPrisma([]) as never, repo as never);
    await poller.onModuleInit();
    expect(repo.assertSchemaGenerationDiscipline).toHaveBeenCalledTimes(1);
    expect(repo.resumePurges).not.toHaveBeenCalled();   // 零 CanvasDoc 触碰（红：旧实现=1 次）
    expect(repo.compact).not.toHaveBeenCalled();
    expect((poller as unknown as { timer: unknown }).timer).toBeNull();   // 周期未武装（拒启 poller 周期）
  });

  // Y6 T15 评审 I-1（spec §3.2 :429 / §4 用例 8「启动日志打印生效值」）：越界钳制不拒启 ⇒ 必须以
  // 启动日志把**钳制后生效值**打出来，否则运维设 KEEP=1 时静默变 2。断言日志内容（钳制值 2/10），
  // 不只看「读过一次」。
  it('T15 I-1 启动日志：KEEP=1/OLD_GENERATIONS=99 ⇒ 打印钳制后生效值 keep=2 oldGenerations=10', async () => {
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_KEEP', '1');             // 下界钳制 → 2
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_OLD_GENERATIONS', '99');  // 上界钳制 → 10
    const logSpy = vi.spyOn(Logger.prototype, 'log');
    const repo = buildRepo();
    const poller = new CollabCompactPoller(buildPrisma([]) as never, repo as never);
    await poller.onModuleInit();
    await poller.onApplicationShutdown();
    const lines = logSpy.mock.calls.map((c) => String(c[0]));
    const retentionLine = lines.find((l) => l.includes('快照保留生效值'));
    expect(retentionLine, `启动日志须含「快照保留生效值」（实际: ${JSON.stringify(lines)}）`).toBeDefined();
    expect(retentionLine).toContain('keep=2');             // 红：未钳制/未打印时为 keep=1
    expect(retentionLine).toContain('oldGenerations=10');  // 红：未钳制/未打印时为 oldGenerations=99
  });
});

async function metricValue(result: string): Promise<number> {
  const reg = (await import('prom-client')).register;
  const text: string = await reg.getMetricsAsJSON().then((ms) => JSON.stringify(ms.find((m) => m.name === 'collab_compact_poll_tick_total')));
  const m = JSON.parse(text) as { values: { labels: { result: string }; value: number }[] };
  return m.values.find((v) => v.labels.result === result)?.value ?? 0;
}

describe('Y1c T11 CollabCompactPoller（真 PG——启动续跑 kill 窗）', () => {
  const maybeDb = process.env.DATABASE_URL ? describe : describe.skip;
  maybeDb('resumePendingPurges 接线', () => {
    it('启动续跑=repo.resumePurges 单点（红组②poller 侧——kill 在指针后/分批删前不丢清理义务）', async () => {
      const repo = buildRepo({ resumePurges: vi.fn(async () => 1), assertSchemaGenerationDiscipline: vi.fn(async () => undefined) });
      const poller = new CollabCompactPoller(buildPrisma([]) as never, repo as never);
      await poller.onModuleInit();
      expect(repo.resumePurges).toHaveBeenCalledWith();   // 启动即续跑（消费 repo 单点——真 PG 语义锚在 publish int spec 红组②）
      await poller.onApplicationShutdown();
    });
  });
});
