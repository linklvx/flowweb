// apps/api/src/modules/collab/collab-restore-align.service.ts
// Y6 T9（spec §3.3.2 / §3.3.10）：恢复链生命周期对齐模块。**本任务只落期望集纯函数
// `frameNodeIdsOf`**（T10 往同一文件加 `alignLifecycleProjectionInTx`——禁第二份内联实现）。
// 消费面：`buildRestorePayload` 从**快照字节**算出 expectedNodes 随 payload 返回；换代事务的
// inTx 里按该集合做生命周期对齐（T10）。期望集来源=快照（重建前），内容等价已由
// vacuumEquivalent 断言，故可在进锁前算好、锁内只写表（spec §3.3.2）。
import * as Y from 'yjs';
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
