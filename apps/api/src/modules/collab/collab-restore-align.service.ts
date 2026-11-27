// apps/api/src/modules/collab/collab-restore-align.service.ts
// Y6 T9/T10（spec §3.3.2 / §3.3.10）：恢复链生命周期对齐模块。
//  - `frameNodeIdsOf`（T9）：从快照字节算期望帧节点集（`buildRestorePayload` 消费）。
//  - `alignLifecycleProjectionInTx`（T10）：换代事务的 `inTx` 里按期望集对齐 `NodeLifecycle`/
//    `DeliveryFence`——**与换代同一个事务**（拒第二份内联实现/拒 VERIFYING 后置）。期望集来源=
//    快照（重建前），内容等价已由 vacuumEquivalent 断言，故可在进锁前算好、锁内只写表（§3.3.2）。
// 五条不可省略性质（§3.3.10）：①同事务（`lockProject` 由 vacuumReplace 持有——actor 的
// MAX+1 分配同锁，不重号）；②历史行只翻 `isCurrent` 不删；③零义务零 feed 零退款；
// ④`walSeq=0n`（非帧触发行，与 genesis 播种同口径）；⑤期望集两方向互斥 ⇒ 每个 nodeId 至多一行。
import * as Y from 'yjs';
import type { Prisma } from '@prisma/client';
import { isFrameNodeTypeName } from '@flowweb/shared';

/** 帧节点 id 集（节点读取形态与 `collab-project-actor.service.ts` 生命周期 presence 采集同源：
 *  `doc.getMap('nodes')` 逐值 `get('type')`；词表门=`isFrameNodeTypeName`——非帧 type/缺 type/
 *  非 Y.Map 值一概不入集）。返回普通 Set（调用方以 ReadonlySet 消费）。 */
export function frameNodeIdsOf(doc: Y.Doc): Set<string> {
  const nodes = doc.getMap('nodes');
  const out = new Set<string>();
  nodes.forEach((v: unknown, k: string) => {
    if (!v || typeof v !== 'object') return;
    const type = (v as { get?: (key: string) => unknown }).get?.('type');   // Y.Map 里取 'type'
    if (isFrameNodeTypeName(type)) out.add(k);
  });
  return out;
}

/** Y6 T10（spec §3.3.10 原文）：换代事务内的生命周期投影对齐。**必须传 vacuumReplace 的 tx**
 *  （=代数 +1/增量整删/`lockProject` 仍持的同一事务——回滚则投影与代数一起回滚）。
 *
 *  算法（§3.3.10 逐字）：
 *   - 当前行投影 `byId`；`baseSeq=MAX(lifecycleSeq)+1`（与 `nextSeqBase` 同口径）；
 *   - `needActive`=期望集里当前行缺失或非 ACTIVE 的 id（同时覆盖「无当前行」与「当前行 DELETED」）；
 *   - `needDeleted`=当前 ACTIVE 且不在期望集的 id（**不加类型过滤**——§0.4-7 非帧脏行收 DELETED）；
 *   - 两方向互斥 ⇒ `rows` 每个 nodeId 至多一行（fence upsert 无同行二次 conflict 禁形）；
 *   - 历史行只翻 `isCurrent=false`，**不删行**（partial unique `WHERE isCurrent` 保单活）。 */
export async function alignLifecycleProjectionInTx(
  tx: Prisma.TransactionClient, projectId: string, expected: ReadonlySet<string>,
): Promise<{ activated: number; deleted: number }> {
  const cur = await tx.nodeLifecycle.findMany({
    where: { projectId, isCurrent: true }, select: { nodeId: true, lifecycleSeq: true, state: true },
  });
  const byId = new Map(cur.map((r) => [r.nodeId, r]));
  let baseSeq = (await tx.$queryRaw<{ max: bigint | null }[]>`
    SELECT MAX("lifecycleSeq") AS max FROM "NodeLifecycle" WHERE "projectId" = ${projectId}::text`)[0]?.max ?? 0n;
  baseSeq += 1n;                                           // 与 nextSeqBase 同口径（MAX+1）

  const needActive = [...expected].filter((id) => byId.get(id)?.state !== 'ACTIVE');
  const needDeleted = cur.filter((r) => r.state === 'ACTIVE' && !expected.has(r.nodeId)).map((r) => r.nodeId);
  const flip = [...new Set([...needActive.filter((id) => byId.has(id)), ...needDeleted])];
  if (flip.length > 0) {
    await tx.nodeLifecycle.updateMany({ where: { projectId, nodeId: { in: flip }, isCurrent: true }, data: { isCurrent: false } });
  }
  const rows = [
    ...needActive.map((nodeId) => ({ nodeId, state: 'ACTIVE' as const })),
    ...needDeleted.map((nodeId) => ({ nodeId, state: 'DELETED' as const })),
  ].map((r, i) => ({ ...r, lifecycleSeq: baseSeq + BigInt(i) }));
  if (rows.length > 0) {
    await tx.nodeLifecycle.createMany({
      data: rows.map((r) => ({ projectId, nodeId: r.nodeId, lifecycleSeq: r.lifecycleSeq, isCurrent: true, state: r.state, walSeq: 0n })),
    });
    // fence：与末事件同值（needActive/needDeleted 互斥 ⇒ 每个 nodeId 至多一行）。形态与观察器
    // `upsertFencesInTx` 同源（unnest 三数组 + ON CONFLICT DO UPDATE——后值胜语义）。
    await tx.$executeRaw`
      INSERT INTO "DeliveryFence" ("projectId", "nodeId", "fenceSeq", "state", "updatedAt")
      SELECT ${projectId}::text, n, s, st, now()
      FROM unnest(${rows.map((r) => r.nodeId)}::text[], ${rows.map((r) => r.lifecycleSeq)}::bigint[], ${rows.map((r) => r.state)}::text[]) AS t(n, s, st)
      ON CONFLICT ("projectId", "nodeId") DO UPDATE SET "fenceSeq" = EXCLUDED."fenceSeq", "state" = EXCLUDED."state", "updatedAt" = now()`;
  }
  return { activated: needActive.length, deleted: needDeleted.length };
}
