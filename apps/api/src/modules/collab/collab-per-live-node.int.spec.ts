// apps/api/src/modules/collab/collab-per-live-node.int.spec.ts
// Y6 T19（spec §3.6 用例 27 + §0.4-5）：`yjs_snapshot_bytes_per_live_node` 的发点=repo.compact()
// 成功返回前。口径=`newSnapshot.length / max(1, temp.getMap('nodes').size)`（两真值均在该函数内）。
// 三条腿：
//  ① 直调 repo.compact（**不经 maybeCompact**）——锁死 worker poller 直调同路径对称发；
//  ② 零节点 doc（nodes.size=0）⇒ 分母折 1：仍一发、observation=snapshotBytes、无 Infinity；
//  ③ 失败档（empty）不发——_count 不变。
// 布景形态照 collab-gc-shell.int.spec.ts（同 maybe guard/同 prisma fixture/同 seedOne 播种）。
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { register } from 'prom-client';
import * as Y from 'yjs';
import { CANVAS_DOC_SCHEMA_VERSION } from '@flowweb/shared';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { ensureProjectFixture, cleanupProjectFixture, ensureLeaseFixture, restoreLeaseRow } from '../../test-utils/db-fixtures';
import { makeSeedSeq } from '../../test-utils/canvas-doc-row';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;

const METRIC = 'yjs_snapshot_bytes_per_live_node';

/** histogram _count/_sum 读面（无标签——metricName 后缀取；族缺席折 0 让「未实现」也走到断言红）。
 *  **并发前提**：计数断言（`_count 恰 +1`）依赖 `vitest.int.config.ts` 的 `fileParallelism: false`
 *  （串行文件池）——同文件/同进程内本 spec 无并发，但 `collab-gc-shell.int.spec.ts` 也会触发同一
 *  histogram；若改为文件级并行，两条 spec 的 compact 可能交错使 delta 偏移。 */
async function perLiveNode(): Promise<{ count: number; sum: number }> {
  const m = register.getSingleMetric(METRIC);
  if (!m) return { count: 0, sum: 0 };
  const json = (await m.get()) as unknown as { values: { metricName?: string; value: number }[] };
  const pick = (suffix: string) => json.values.find((v) => v.metricName === `${METRIC}_${suffix}`)?.value ?? 0;
  return { count: pick('count'), sum: pick('sum') };
}

maybe('Y6 T19 用例 27——yjs_snapshot_bytes_per_live_node（发点=repo.compact() 成功返回前；真 PG）', () => {
  const prisma = new PrismaClient();
  const repo = new CanvasDocUpdateRepository(prisma as never);
  const PID = 'y6-t19-per-live-node-int';
  const seedAppend = makeSeedSeq(2_000_000n);   // 独立 seq 段（与既有 int fixture 不撞）

  beforeAll(async () => { await ensureProjectFixture(prisma, PID); });
  beforeEach(async () => {
    await ensureLeaseFixture(prisma, repo);
    await prisma.canvasDocUpdate.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDoc.deleteMany({ where: { projectId: PID } });
  });
  afterAll(async () => { await restoreLeaseRow(prisma); await cleanupProjectFixture(prisma, PID); await prisma.$disconnect(); });

  /** 播种一帧并推进 pgSeq（首帧建 CanvasDoc 行；后续帧 CAS 上文水位——gc-shell 同款）。 */
  async function seedOne(update: Uint8Array): Promise<bigint> {
    await prisma.$executeRawUnsafe(
      `INSERT INTO "CanvasDoc" ("projectId", generation, "schemaVersion", "updatedAt") VALUES ($1, 1, $2, now()) ON CONFLICT DO NOTHING`,
      PID, CANVAS_DOC_SCHEMA_VERSION,
    );
    const head = await prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID }, select: { pgSeq: true } });
    const row = seedAppend(update);
    const r = await repo.appendBatch(PID, [row], { expectedPgSeq: head.pgSeq, newPgSeq: row.lastWalSeq, walCheckpointSeq: row.lastWalSeq });
    expect(r.ok, `appendBatch 失败：${JSON.stringify(r)}`).toBe(true);
    return row.lastWalSeq;
  }

  it('case27：有 5 个活节点 ⇒ 直调 repo.compact 后 _count 恰 +1、_sum 增量=snapshotBytes/5', async () => {
    const before = await perLiveNode();
    const doc = new Y.Doc();
    for (let i = 0; i < 5; i++) doc.getMap('nodes').set(`n${i}`, new Y.Map([['x', i]]));
    const update = Uint8Array.from(Y.encodeStateAsUpdate(doc));
    doc.destroy();
    await seedOne(update);

    const r = await repo.compact(PID);
    expect(r.compacted).toBe(true);
    if (!r.compacted) return;

    const after = await perLiveNode();
    expect(after.count - before.count, '直调 compact 必发一发（锁死 worker 路径）').toBe(1);
    expect(after.sum - before.sum, 'observation=newSnapshot.length/活节点数').toBeCloseTo(r.snapshotBytes / 5, 9);
    expect(after.sum - before.sum).toBeGreaterThan(0);
  }, 120_000);

  it('case27b：零节点 doc（nodes.size=0）⇒ 仍一发且分母折 1（observation=snapshotBytes，无 Infinity）', async () => {
    const before = await perLiveNode();
    const doc = new Y.Doc();
    doc.getText('body').insert(0, 'x'.repeat(2048));   // 非 nodes 根：快照字节非零、活节点 0
    const update = Uint8Array.from(Y.encodeStateAsUpdate(doc));
    doc.destroy();
    await seedOne(update);

    const r = await repo.compact(PID);
    expect(r.compacted).toBe(true);
    if (!r.compacted) return;

    const after = await perLiveNode();
    const delta = after.sum - before.sum;
    expect(after.count - before.count, '除零腿仍恰一发').toBe(1);
    expect(Number.isFinite(delta), '无 Infinity（max(1,0) 分母）').toBe(true);
    expect(delta, 'observation=snapshotBytes/max(1,0)=snapshotBytes').toBeCloseTo(r.snapshotBytes, 9);
  }, 120_000);

  it('case27c：失败档（无 CanvasDoc 行 ⇒ empty）零发——_count 不变', async () => {
    const before = await perLiveNode();
    const r = await repo.compact(PID);
    expect(r).toMatchObject({ compacted: false, reason: 'empty' });
    expect((await perLiveNode()).count, '四档失败不发').toBe(before.count);
  }, 60_000);
});
