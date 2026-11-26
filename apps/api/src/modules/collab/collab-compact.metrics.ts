// apps/api/src/modules/collab/collab-compact.metrics.ts
// Y6 T3（spec §7）：compact 门限判定 + 快照剪枝删除观测面（api=maybeCompact / worker=poller 两侧同发）。
// 形态照 collab-maintenance.metrics.ts：模块级单例 + prom-client 缺省 registers（=globalRegistry）；
// 本仓无统一 registerMetric 逻辑（collab-observability-wiring.ts 只挂 gauge collect reader，非注册面）。
import { Counter } from 'prom-client';

/** 门限判定结果（result=rows|age|bytes|interval|below-threshold|stats-error|maintenance；need 中间态不计数） */
export const collabCompactGateTotal = new Counter({
  name: 'collab_compact_gate_total',
  help: 'Y6 T3 compact 门限判定结果（rows 行数达标/age 行龄达标/bytes 字节达标/interval 最小间隔未到不查库/below-threshold 字节不足/stats-error 段一或段二查询失败本轮不折/maintenance 维护关闸跳过；need 中间态不计；api+worker 双进程同发）',
  labelNames: ['result'] as const,
});

/** 快照剪枝删除行数（scope=current|old-generation|sweep——三值消费面 T15；pin 与未终态 restore 目标行豁免不计） */
export const collabSnapshotPruneDeletedTotal = new Counter({
  name: 'collab_snapshot_prune_deleted_total',
  help: 'Y6 T15 快照剪枝删除行数（scope=current 当代超 top-K/old-generation 旧代收敛/sweep 全库扫描；pin 豁免与未终态 restore 目标行不计）',
  labelNames: ['scope'] as const,
});
