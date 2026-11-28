// apps/api/src/modules/collab/collab-gc-shell.int.spec.ts
// Y6 T18（spec §3.4 第三行 + §0.4-5 + §7）：GC 壳候选判据的发点=repo.compact() 成功返回前。
// 用例 24：tombstoneBytes ≥ max(1MiB, floor(snapshotBytes × 0.25)) ⇒ counter+1 且 gauge=tombstoneBytes；
// 未达标 ⇒ 零计数（两档都直调 repo.compact——锁死发点在 repository 内，worker poller 直调同路对称）。
//
// 布景说明（为什么不用「很多 set/delete 循环」）：Yjs 的 delete-set 按 **creator client** 聚合区间，
// 单 client 的 set→delete 循环坍缩成 1-2 个范围（实测 tombstone 恒 ~12B，与快照大小无关）。要达到 1MiB
// 删除集必须是「多 creator client」形态：每个 client 各插一个数组元素，最后一次删空 —— 每 client 贡献
// 一段独立的删除区间（实测 ≈8B/client）。本 spec 用真实 Yjs 编码来铺：先取一个单 struct 模板 update，
// 再拼成含 N 个 client 段的合法 V1 update（头段 `numClients | (numStructs, clientID, structs...)| numDsClients`），
// 一次 apply 得到 N 个 struct，删空后删除集 ≈ 1.28MB。拼装形态与 `Y.mergeUpdates` 同格式同 struct 体，
// 只是避免 mergeUpdates 在 15 万段上的退化——实测本形态 build <100ms、apply <500ms。
//
// 两档：
//  ① 达标档：snapshotBytes≈3.84MB，tombstoneBytes≈1.28MB ≥ 1MiB 阈值 → counter+1、gauge=tombstoneBytes；
//  ② 未达标档：同删除集 + 6MiB 活字节 → 快照 ≈10MB ⇒ 阈值 ≈2.5MB > tombstone → 零计数、gauge 不动。
// 两档都走 repo.compact(PID)（不经 maybeCompact）。
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { register } from 'prom-client';
import * as Y from 'yjs';
import { CANVAS_DOC_SCHEMA_VERSION } from '@flowweb/shared';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { isGcShellCandidate, GC_SHELL_MIN_BYTES } from './collab-compact.metrics';
import { ensureProjectFixture, cleanupProjectFixture, ensureLeaseFixture, restoreLeaseRow } from '../../test-utils/db-fixtures';
import { makeSeedSeq } from '../../test-utils/canvas-doc-row';

describe('Y6 T18 用例 24——GC 壳判据纯函数边界（1 MiB 下限，无 DB）', () => {
  it('1 MiB 下限：ratio-only 会放行、floor 必须拦住（brief 两档：8MiB 快照 / 1MiB 删除集）', () => {
    const MiB = 1024 * 1024;
    // ① brief 首档：tombstone=1MiB ∧ snapshot=8MiB ⇒ ratio 阈值 2MiB ⇒ 不命中（floor 生效）
    expect(isGcShellCandidate(MiB, 8 * MiB)).toBe(false);
    expect(Math.floor(8 * MiB * 0.25)).toBe(2 * MiB);
    // ② brief 次档：snapshot=2MiB（ratio 阈值 512KiB）∧ tombstone=1MiB ⇒ 命中（floor 抬到 1MiB 仍成立）
    expect(isGcShellCandidate(MiB, 2 * MiB)).toBe(true);
    // ③ 下限边界：1MiB-1 不命中；恰 1MiB 命中（ratio 只给 256KiB 的小快照）
    expect(isGcShellCandidate(MiB - 1, MiB)).toBe(false);
    expect(isGcShellCandidate(MiB, MiB)).toBe(true);
    expect(GC_SHELL_MIN_BYTES).toBe(MiB);
    // ④ ratio 主导档：大快照时 floor 不再是约束
    expect(isGcShellCandidate(Math.floor(4 * MiB * 0.25) - 1, 4 * MiB)).toBe(false);
    expect(isGcShellCandidate(Math.floor(4 * MiB * 0.25), 4 * MiB)).toBe(true);
    // ⑤ 整数取整（禁浮点 ceil）：3 字节快照 ⇒ 阈值仍是 1MiB 下限
    expect(isGcShellCandidate(MiB, 3)).toBe(true);
  });
});

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;

/** V1 varuint 编码（与 lib0/encoding.writeVarUint 同形）。 */
function varuint(n: number): number[] {
  const out: number[] = [];
  let v = n;
  while (v > 127) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
  out.push(v);
  return out;
}

/** 单 struct 模板（数组 `items` 插一个元素；clientID 固定 5 字节 varuint 宽度）。 */
function template(): { clientWidth: number; body: Uint8Array } {
  const w = new Y.Doc();
  (w as unknown as { clientID: number }).clientID = 300_000_000;   // 5-byte varuint
  w.getArray('items').insert(0, [0]);
  const u = Uint8Array.from(Y.encodeStateAsUpdate(w));
  w.destroy();
  if ((u[2]! & 0x80) === 0) throw new Error('模板 clientID 非多字节 varuint（Yjs 编码形态漂移）');
  // u = [numClients][numStructs][client varuint][clock=0][content...][numDsClients=0]
  return { clientWidth: 5, body: u.subarray(2 + 5, u.length - 1) };
}

/**
 * 构造「N 个 creator client 各插一个数组元素」的合法 update（头段 `numClients` 后逐段拼
 * `numStructs=1, clientID, struct body`；尾段 `numDsClients=0`）。删除集由随后一次 clear 产生
 * ——每 client 各一段删除区间 ⇒ tombstone ≈ 8B × N（真实 Yjs delete-set 编码形态）。
 */
function buildMultiClientUpdate(n: number): Uint8Array {
  const { clientWidth, body } = template();
  const head = varuint(n);
  const sectionLen = 1 + clientWidth + body.length;
  const out = new Uint8Array(head.length + n * sectionLen + 1);
  let off = 0;
  for (const b of head) out[off++] = b;
  for (let i = 0; i < n; i++) {
    out[off++] = 1;                                             // numStructs per client
    for (const b of varuint(300_000_000 + i)) out[off++] = b;    // 5-byte clientID
    out.set(body, off);
    off += body.length;
  }
  out[off] = 0;                                                 // numDsClients
  return out;
}

/** 铺一帧「N 个 creator client 全删」的增量行载荷（返回 compact 的输入字节）。 */
function buildAllDeletedPayload(n: number): Uint8Array {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, buildMultiClientUpdate(n));
  const len = doc.getArray('items').length;
  doc.getArray('items').delete(0, len);
  const payload = Uint8Array.from(Y.encodeStateAsUpdate(doc));
  doc.destroy();
  return payload;
}

async function metricValue(name: string): Promise<{ sum: number }> {
  const m = register.getSingleMetric(name);
  if (!m) return { sum: 0 };
  const json = (await m.get()) as unknown as { values: { value: number }[] };
  return { sum: json.values.reduce((a, v) => a + v.value, 0) };
}

maybe('Y6 T18 用例 24——GC 壳候选（发点=repo.compact() 成功返回前；真 PG）', () => {
  const prisma = new PrismaClient();
  const repo = new CanvasDocUpdateRepository(prisma as never);
  const PID = 'y6-t18-gc-shell-int';
  const seedAppend = makeSeedSeq(1_000_000n);   // 独立 seq 段（与既有 int fixture 不撞——真实 PK 隔离靠 projectId）

  beforeAll(async () => { await ensureProjectFixture(prisma, PID); });
  beforeEach(async () => {
    await ensureLeaseFixture(prisma, repo);
    await prisma.canvasDocUpdate.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDoc.deleteMany({ where: { projectId: PID } });
  });
  afterAll(async () => { await restoreLeaseRow(prisma); await cleanupProjectFixture(prisma, PID); await prisma.$disconnect(); });

  /** 播种一帧并推进 pgSeq（首帧建 CanvasDoc 行；后续帧 CAS 上文水位）。 */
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

  // I-3：1 MiB 下限的**发射点实弹锚**——ratio-only 公式（tombstone 280KB ≥ floor(snapshot×0.25)=210KB）
  // 会误计数；带 floor 的真判据必须不计数。用例只用真 Yjs 编码（35k creator client 全删）。
  it('case24c：ratio 达标但 1MiB 下限未达 ⇒ 零计数（锁死 floor——ratio-only 公式在此档会误计）', async () => {
    const beforeCounter = (await metricValue('collab_gc_shell_rebuild_candidate_total')).sum;
    const beforeGauge = (await metricValue('yjs_gc_shell_bytes')).sum;

    const payload = buildAllDeletedPayload(35_000);
    await seedOne(payload);
    const probe = new Y.Doc();
    Y.applyUpdate(probe, payload);
    const snapBytes = Y.encodeStateAsUpdate(probe).byteLength;
    const tombBytes = Y.encodeStateAsUpdate(probe, Y.encodeStateVector(probe)).byteLength;
    probe.destroy();
    const ratioOnly = Math.floor(snapBytes * 0.25);
    expect(tombBytes, '布景失效：本档要「ratio 达标」').toBeGreaterThanOrEqual(ratioOnly);
    expect(tombBytes, '布景失效：本档要「1MiB 下限未达」').toBeLessThan(GC_SHELL_MIN_BYTES);
    expect(isGcShellCandidate(tombBytes, snapBytes)).toBe(false);

    const r = await repo.compact(PID);
    expect(r.compacted).toBe(true);
    if (!r.compacted) return;
    expect(r.snapshotBytes).toBe(snapBytes);
    expect(r.tombstoneBytes).toBe(tombBytes);
    expect((await metricValue('collab_gc_shell_rebuild_candidate_total')).sum - beforeCounter,
      'ratio 达标但 <1MiB ⇒ 零计数（ratio-only 实现此处 +1=红）').toBe(0);
    expect((await metricValue('yjs_gc_shell_bytes')).sum, 'gauge 也不 set（保持上次值）').toBe(beforeGauge);
  }, 300_000);

  it('case24：两次直调 repo.compact——达标档 counter+1 且 gauge=tombstoneBytes；未达标档零计数 gauge 不动', async () => {
    const beforeCounter = await metricValue('collab_gc_shell_rebuild_candidate_total');

    // ===== 档① 达标：16 万 creator client 全删 ⇒ tombstone ≈1.28MB；快照 ≈3.84MB ⇒ 阈值 1MiB =====
    const qualifying = buildAllDeletedPayload(160_000);
    await seedOne(qualifying);
    // 期望口径与 repo.compact 内一致（apply 到空 doc 后 encodeStateVector→encodeStateAsUpdate）
    const probe = new Y.Doc();
    Y.applyUpdate(probe, qualifying);
    const expectSnapshotBytes = Y.encodeStateAsUpdate(probe).byteLength;
    const expectTombstoneBytes = Y.encodeStateAsUpdate(probe, Y.encodeStateVector(probe)).byteLength;
    probe.destroy();
    const expectThreshold = Math.max(1024 * 1024, Math.floor(expectSnapshotBytes * 0.25));
    expect(expectTombstoneBytes, `布景失效：tombstone(${expectTombstoneBytes}) 未达阈值(${expectThreshold})——Yjs 删除集编码形态漂移`).toBeGreaterThanOrEqual(expectThreshold);

    const r1 = await repo.compact(PID);
    expect(r1.compacted).toBe(true);
    if (!r1.compacted) return;
    expect(r1.snapshotBytes).toBe(expectSnapshotBytes);
    expect(r1.tombstoneBytes).toBe(expectTombstoneBytes);

    const afterCounter = await metricValue('collab_gc_shell_rebuild_candidate_total');
    const gauge1 = (await metricValue('yjs_gc_shell_bytes')).sum;
    expect(afterCounter.sum - beforeCounter.sum, '达标档 counter 必须 +1').toBe(1);
    expect(gauge1, 'gauge=tombstoneBytes（命中时单点 set）').toBe(r1.tombstoneBytes);

    // ===== 档② 未达标：新一帧 6MiB 活字节（大 Y.Text insert）——快照 ≈10MB ⇒ 阈值 ≈2.5MB > tombstone =====
    const big = new Y.Doc();
    big.getText('body').insert(0, 'x'.repeat(6 * 1024 * 1024));
    const blobUpdate = Uint8Array.from(Y.encodeStateAsUpdate(big));
    big.destroy();
    await seedOne(blobUpdate);
    const r2 = await repo.compact(PID);
    expect(r2.compacted).toBe(true);
    if (!r2.compacted) return;
    const threshold2 = Math.max(1024 * 1024, Math.floor(r2.snapshotBytes * 0.25));
    expect(r2.tombstoneBytes, '布景失效：第二档删除集被折叠掉（tombstone 应保留在快照里）').toBe(r1.tombstoneBytes);
    expect(r2.tombstoneBytes, '布景失效：第二档 tombstone 仍达阈值').toBeLessThan(threshold2);

    const after2Counter = await metricValue('collab_gc_shell_rebuild_candidate_total');
    expect(after2Counter.sum - beforeCounter.sum, '未达标档零计数（只档① 的 +1）').toBe(1);
    const gauge2 = (await metricValue('yjs_gc_shell_bytes')).sum;
    expect(gauge2, '未达标档 gauge 保持上次值（不 set 0——keep-last 语义；且 docs 不变量：只在命中时 set）').toBe(gauge1);
  }, 600_000);

  it('case24b：compact 失败档（empty）零发——不计数不 set（四档 reason 不发）', async () => {
    const beforeCounter = (await metricValue('collab_gc_shell_rebuild_candidate_total')).sum;
    const r = await repo.compact(PID);   // 无 CanvasDoc 行 → empty
    expect(r).toMatchObject({ compacted: false, reason: 'empty' });
    expect((await metricValue('collab_gc_shell_rebuild_candidate_total')).sum).toBe(beforeCounter);
  }, 60_000);
});
