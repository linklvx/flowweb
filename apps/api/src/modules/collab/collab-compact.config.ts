// apps/api/src/modules/collab/collab-compact.config.ts
// Y6 T1：compact 族 env 读面单点——七个 COLLAB_COMPACT_* 键唯一读点（census ㉒ 七键各 1）。
// 纪律（spec §3.1/§8.3）：
//  - 函数内惰性读（**不用模块级 const 读 env**——避免 dotenv/validateEnv 求值序：引导层 dotenv
//    先行在位，但测试/子进程装配面须调用期取值才可靠）；
//  - 默认值落本读面（zod 只验形态不写 .default——防双源 P3）；
//  - 越界钳制不拒启（K/N 等是运维旋钮非契约；zod 层只做整数正数校验）；
//  - `COMPACT_INTERVAL_MS`（最小间隔）**不在本读面**——只在 collab-persistence.service.ts 读一次，
//    api/poller 调用方 import 该常量传给 decideCompactFoldHead（spec §0.4-9）。
// 空串=未设（env.ts blankToUnset B13 同义：dotenv/shell 清开关常见形态）。

/** 正整数读面：未设/空串/非数（NaN/Infinity）→ fallback；有限数 → Math.trunc 后钳入 [min, max]。 */
function readInt(raw: string | undefined, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** 折叠收益比读面：未设/空串/非数/非正 → fallback（zod .positive() 同向）；正数钳上界 1（=100%）。 */
function readRatio(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, 1);
}

/** 折叠门限四键（`minIntervalMs` 不在此——见头注）。默认：10min 行龄/32 行/128KiB/2%。
 *  消费面=maybeCompact 与 poller.tick 的 decideCompactFoldHead/FoldBytes 参数（T3/T14 接线）。 */
export function readCompactFoldParams(): { maxIntervalMs: number; minRows: number; minBytes: number; minFoldRatio: number } {
  return {
    maxIntervalMs: readInt(process.env.COLLAB_COMPACT_MAX_INTERVAL_MS, 600_000, 1),
    minRows: readInt(process.env.COLLAB_COMPACT_MIN_ROWS, 32, 1),
    minBytes: readInt(process.env.COLLAB_COMPACT_MIN_BYTES, 131_072, 1),
    minFoldRatio: readRatio(process.env.COLLAB_COMPACT_MIN_FOLD_RATIO, 0.02),
  };
}

/** 轮询周期 ms（worker compact poller setInterval——原 COMPACT_POLL_INTERVAL_MS 裸读改名收口）。
 *  默认 60_000；非法落默认；0/负数钳到 1（zod .positive() 启动面已拒——读面为运行期兜底）。 */
export function readCompactPollIntervalMs(): number {
  return readInt(process.env.COLLAB_COMPACT_POLL_INTERVAL_MS, 60_000, 1);
}

/** 快照保留 K/N：K 当代保留份数 [2,10]、N 旧代保留代数 [1,10]（spec §3.2——下界=尖端外至少一个
 *  可恢复点；越界钳制不拒启，启动日志由消费方打印生效值）。消费面=pruneSnapshots（T7）。 */
export function readCompactRetentionParams(): { keep: number; oldGenerations: number } {
  return {
    keep: readInt(process.env.COLLAB_COMPACT_SNAPSHOT_KEEP, 2, 2, 10),
    oldGenerations: readInt(process.env.COLLAB_COMPACT_SNAPSHOT_OLD_GENERATIONS, 2, 1, 10),
  };
}
