// apps/api/src/modules/collab/collab-compact.metrics.ts
// Y6 T3（spec §7）：compact 门限判定 + 快照剪枝删除观测面（api=maybeCompact / worker=poller 两侧同发）。
// 形态照 collab-maintenance.metrics.ts：模块级单例 + prom-client 缺省 registers（=globalRegistry）；
// 本仓无统一 registerMetric 逻辑（collab-observability-wiring.ts 只挂 gauge collect reader，非注册面）。
import { Counter, Gauge, Histogram } from 'prom-client';

/** 门限判定结果（result=rows|age|bytes|interval|below-threshold|stats-error|maintenance；need 中间态不计数） */
export const collabCompactGateTotal = new Counter({
  name: 'collab_compact_gate_total',
  help: 'Y6 T3 compact 门限判定结果（rows 行数达标/age 行龄达标/bytes 字节达标/interval 最小间隔未到不查库/below-threshold 字节不足/stats-error 段一或段二查询失败本轮不折/maintenance 维护关闸跳过；need 中间态不计；api+worker 双进程同发）',
  labelNames: ['result'] as const,
});

/** 快照剪枝删除行数（scope=current|old-generation|sweep——三值消费面 T15；pin 与未终态 restore 目标行豁免不计）
 *  分档实现规则（T15 落定，metric help 与之一致）：current=当代 top-K 域实删（恒此档）；
 *  old-generation=旧代两域实删（调用方传真实 currentRev——poller 旧代扫描/resumePurges 例常收敛）；
 *  sweep=旧代两域实删（调用方传 currentRev=0n——postSwitchActions 换代后零写入项目收敛）。 */
export const collabSnapshotPruneDeletedTotal = new Counter({
  name: 'collab_snapshot_prune_deleted_total',
  help: 'Y6 T15 快照剪枝删除行数（scope=current 当代超 top-K/old-generation 例常旧代收敛/sweep 换代后零写入项目的旧代整代收敛（调用方传 currentRev=0n）；pin 豁免与未终态 restore 目标行不计）',
  labelNames: ['scope'] as const,
});

/** Y6 T9（spec §0.4-5 / §7）：恢复终态计数（result=completed|aborted|failed——**只在
 *  `kind='restore'` 的 run() 三终态返回点各记一次**；maintenance 档零计数）。 */
export const collabRestoreTotal = new Counter({
  name: 'collab_restore_total',
  help: 'Y6 恢复操作终态结果（result=completed 换代+校验通过/aborted 提交点前净退出/failed 已提交后校验失败只读；仅 kind=restore 计数）',
  labelNames: ['result'] as const,
});

/** Y6 T9（spec §0.4-5）：恢复单次 run() 耗时秒（从本次 run() 进入算起——三终态同观测；仅
 *  kind='restore'，maintenance 档不 observe）。 */
export const collabRestoreDurationSeconds = new Histogram({
  name: 'collab_restore_duration_seconds',
  help: 'Y6 恢复操作单次 run() 耗时秒（从进入 run() 到终态返回；completed/aborted/failed 三档同观测，仅 kind=restore）',
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
});

/** Y6 T13（spec §3.3.11）：义务因节点已复活（恢复/撤销翻回 ACTIVE）而跳过副作用的计数
 *  （reason=node-revived 单值；三执行器 ACTIVE 分支各记一次）。 */
export const lifecycleObligationSkippedTotal = new Counter({
  name: 'collab_lifecycle_obligation_skipped_total',
  help: '义务因节点已复活（恢复/撤销翻回 ACTIVE）而跳过副作用的计数（reason=node-revived 单值；§3.3.11）',
  labelNames: ['kind', 'reason'] as const,
});

/** Y6 T18（spec §3.4 第三行 / §0.4-5）：GC 壳重建候选计数——`repo.compact()` 成功返回前判定
 *  `tombstoneBytes >= max(1MiB, floor(snapshotBytes × 0.25))` 命中各 +1；四档失败不发。
 *  **不触发任何自动动作**（建议档：健康阈值 counter-delta 增量>0 记 P1 供人工分诊）。 */
export const collabGcShellRebuildCandidateTotal = new Counter({
  name: 'collab_gc_shell_rebuild_candidate_total',
  help: 'Y6 T18 GC 壳重建候选计数（compact 成功返回前判定 tombstoneBytes ≥ max(1MiB, snapshotBytes×0.25)；仅候选计数，不触发自动动作）',
});

/** Y6 T18（spec §3.4 / §0.4-5）：候选命中时的删除集字节（单点 set=命中样本值；未命中不 set）。 */
export const yjsGcShellBytesGauge = new Gauge({
  name: 'yjs_gc_shell_bytes',
  help: 'Y6 T18 GC 壳删除集字节（compact 成功且命中候选时单点 set；未命中不 set，保留上次命中值）',
});

/** Y6 T19（spec §3.6 + §0.4-5）：**双口径 histogram**——每活节点快照字节。
 *  发点=`repo.compact()` 成功返回前：`newSnapshot.length / max(1, temp.getMap('nodes').size)`
 *  （api maybeCompact 与 worker poller 直调 compact 两侧对称；四档失败不发）。
 *  桶标定：yjs_doc_bytes 五桶（64KiB..16MiB）按「单节点预算 ~253B 服务端口径」（runbook「字节预算双口径」）
 *  下移三档到节点级语义——256B≈最小节点体、256KiB≈典型上限段，顶桶 1MiB=单节点异常胖档；
 *  比例型观测，桶宽按 4× 步进（256 → 1_048_576 = 七桶）。 */
export const yjsSnapshotBytesPerLiveNode = new Histogram({
  name: 'yjs_snapshot_bytes_per_live_node',
  help: '每活节点快照字节（compact 成功返回前 observe：snapshotBytes / max(1, 活节点数)——活节点数=重放 doc 的 nodes.size；双口径的服务端半边，客户端 keep 不在内）',
  buckets: [256, 1024, 4096, 16384, 65536, 262144, 1_048_576],
});

/** GC 壳候选阈值下限（spec §3.4：`max(1 MiB, snapshotBytes × 0.25)` 的 1 MiB 项）。 */
export const GC_SHELL_MIN_BYTES = 1024 * 1024;

/**
 * Y6 T18（spec §3.4 第三行）判据单源——纯函数：`tombstoneBytes >= max(1MiB, floor(snapshotBytes × 0.25))`。
 * 发点=repo.compact() 成功返回前（tombstone/newSnapshot 在手）；本函数只回答「是否命中」，不做 IO/计数。
 * 整数取整（§0.4-1 同族纪律：禁浮点 ceil）。
 */
export function isGcShellCandidate(tombstoneBytes: number, snapshotBytes: number): boolean {
  return tombstoneBytes >= Math.max(GC_SHELL_MIN_BYTES, Math.floor(snapshotBytes * 0.25));
}
