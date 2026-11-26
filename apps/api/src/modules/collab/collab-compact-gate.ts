// apps/api/src/modules/collab/collab-compact-gate.ts
// Y6 T3（spec §3.1）：compact 门限两段式纯函数——最小间隔早退 → 行数/行龄放行 → 仍需字节（段二）。
// 纯函数零 DB 零指标：stats-error/maintenance 不在值域（失败处理与关闸判定归调用方——T14 接线）；
// `need` 是中间态：不当「低于阈值」计，也不发指标。字节门整数除法（§0.4-1）：禁 Math.ceil(base*ratio)。

export interface CompactFoldHead {
  generation: number;           // 段二谓词用（段一锁外读到的代）
  stateSeq: bigint;             // 指针快照水位（段二谓词用）
  pendingRows: number;
  oldestPendingAgeMs: number;   // now − MIN(createdAt)；无待折行=0。跨重启有效
  baseBytes: number;            // 指针快照字节（按 currentSnapshotRev 点读）
  maintenanceId: string | null;
}
export interface CompactFoldParams {
  minIntervalMs: number; maxIntervalMs: number;
  minRows: number; minBytes: number; minFoldRatio: number;
}
export type CompactFoldHeadDecision =
  | { go: true; reason: 'rows' | 'age' }
  | { go: false; reason: 'interval' }
  | { need: 'bytes' };                                   // 行数/行龄都没放行 → 调用方再去查段二
export type CompactFoldBytesDecision =
  | { go: true; reason: 'bytes' }
  | { go: false; reason: 'below-threshold' };

export function decideCompactFoldHead(head: CompactFoldHead, lastAt: number | undefined, now: number, p: CompactFoldParams): CompactFoldHeadDecision {
  // 最小间隔：进程内台账，未到直接返回（不查库）
  if (lastAt !== undefined && now - lastAt < p.minIntervalMs) return { go: false, reason: 'interval' };
  // 行数与行龄门：不付 SUM 成本——段一本身也不读 bytea
  if (head.pendingRows >= p.minRows) return { go: true, reason: 'rows' };
  if (head.oldestPendingAgeMs >= p.maxIntervalMs) return { go: true, reason: 'age' };
  return { need: 'bytes' };
}
export function decideCompactFoldBytes(pendingBytes: number, baseBytes: number, p: CompactFoldParams): CompactFoldBytesDecision {
  // 百万分比整数取整（§0.4-1）。0.02 → ppm 20000；8MiB → 167773。禁止 baseBytes * ratio 的浮点 ceil。
  const ppm = Math.round(p.minFoldRatio * 1_000_000);
  const ratioThreshold = Math.floor((baseBytes * ppm + 999_999) / 1_000_000);
  const threshold = Math.max(p.minBytes, ratioThreshold);
  return pendingBytes >= threshold ? { go: true, reason: 'bytes' } : { go: false, reason: 'below-threshold' };
}
