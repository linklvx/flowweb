// apps/api/src/modules/collab/collab-compact.config.spec.ts
// Y6 T1：compact env 读面单点（七个 COLLAB_COMPACT_* 键）——默认值落使用点/越界钳制/空串=未设。
// 形态：vi.stubEnv 逐键夹具（函数内惰性读=每次调用重读 process.env——模块级常量形态不成立）。
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  readCompactFoldParams,
  readCompactPollIntervalMs,
  readCompactRetentionParams,
} from './collab-compact.config';

const KEYS = [
  'COLLAB_COMPACT_MIN_ROWS',
  'COLLAB_COMPACT_MIN_BYTES',
  'COLLAB_COMPACT_MIN_FOLD_RATIO',
  'COLLAB_COMPACT_MAX_INTERVAL_MS',
  'COLLAB_COMPACT_POLL_INTERVAL_MS',
  'COLLAB_COMPACT_SNAPSHOT_KEEP',
  'COLLAB_COMPACT_SNAPSHOT_OLD_GENERATIONS',
] as const;

const unsetAll = (): void => {
  for (const k of KEYS) vi.stubEnv(k, undefined);
};

afterEach(() => { vi.unstubAllEnvs(); });

describe('Y6 T1 compact config 读面', () => {
  it('七键全未设 → 默认值（fold 恰四键无 minIntervalMs；retention 2/2；poll 60_000）', () => {
    unsetAll();
    const fold = readCompactFoldParams();
    expect(fold).toEqual({ maxIntervalMs: 600_000, minRows: 32, minBytes: 131_072, minFoldRatio: 0.02 });
    expect(Object.keys(fold).sort()).toEqual(['maxIntervalMs', 'minBytes', 'minFoldRatio', 'minRows']);
    expect(readCompactRetentionParams()).toEqual({ keep: 2, oldGenerations: 2 });
    expect(readCompactPollIntervalMs()).toBe(60_000);
  });

  it('显式设值生效且逐调重读（无模块级缓存）', () => {
    unsetAll();
    vi.stubEnv('COLLAB_COMPACT_MIN_ROWS', '40');
    vi.stubEnv('COLLAB_COMPACT_MIN_BYTES', '65536');
    vi.stubEnv('COLLAB_COMPACT_MIN_FOLD_RATIO', '0.5');
    vi.stubEnv('COLLAB_COMPACT_MAX_INTERVAL_MS', '120000');
    vi.stubEnv('COLLAB_COMPACT_POLL_INTERVAL_MS', '1500');
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_KEEP', '5');
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_OLD_GENERATIONS', '3');
    expect(readCompactFoldParams()).toEqual({ maxIntervalMs: 120_000, minRows: 40, minBytes: 65_536, minFoldRatio: 0.5 });
    expect(readCompactRetentionParams()).toEqual({ keep: 5, oldGenerations: 3 });
    expect(readCompactPollIntervalMs()).toBe(1_500);
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_KEEP', '6');
    expect(readCompactRetentionParams().keep).toBe(6);
  });

  it('COLLAB_COMPACT_SNAPSHOT_KEEP 钳制 [2,10]：1→2 / 99→10 / 非数→默认 2', () => {
    unsetAll();
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_KEEP', '1');
    expect(readCompactRetentionParams().keep).toBe(2);
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_KEEP', '99');
    expect(readCompactRetentionParams().keep).toBe(10);
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_KEEP', 'abc');
    expect(readCompactRetentionParams().keep).toBe(2);
  });

  it('COLLAB_COMPACT_SNAPSHOT_OLD_GENERATIONS 钳制 [1,10]：0→1 / 99→10 / 非数→默认 2', () => {
    unsetAll();
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_OLD_GENERATIONS', '0');
    expect(readCompactRetentionParams().oldGenerations).toBe(1);
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_OLD_GENERATIONS', '99');
    expect(readCompactRetentionParams().oldGenerations).toBe(10);
    vi.stubEnv('COLLAB_COMPACT_SNAPSHOT_OLD_GENERATIONS', 'abc');
    expect(readCompactRetentionParams().oldGenerations).toBe(2);
  });

  it('COLLAB_COMPACT_MIN_ROWS=0 钳制到非零下界 1；非数→默认 32', () => {
    unsetAll();
    vi.stubEnv('COLLAB_COMPACT_MIN_ROWS', '0');
    expect(readCompactFoldParams().minRows).toBe(1);
    vi.stubEnv('COLLAB_COMPACT_MIN_ROWS', 'abc');
    expect(readCompactFoldParams().minRows).toBe(32);
  });

  it('MIN_FOLD_RATIO 越界：>1 钳到 1；≤0/非数回落默认 0.02', () => {
    unsetAll();
    vi.stubEnv('COLLAB_COMPACT_MIN_FOLD_RATIO', '2');
    expect(readCompactFoldParams().minFoldRatio).toBe(1);
    vi.stubEnv('COLLAB_COMPACT_MIN_FOLD_RATIO', '0');
    expect(readCompactFoldParams().minFoldRatio).toBe(0.02);
    vi.stubEnv('COLLAB_COMPACT_MIN_FOLD_RATIO', '-0.5');
    expect(readCompactFoldParams().minFoldRatio).toBe(0.02);
    vi.stubEnv('COLLAB_COMPACT_MIN_FOLD_RATIO', 'abc');
    expect(readCompactFoldParams().minFoldRatio).toBe(0.02);
  });

  it('空串=未设（env.ts blankToUnset B13 同义）：七键全空 → 全部默认', () => {
    unsetAll();
    for (const k of KEYS) vi.stubEnv(k, '');
    expect(readCompactFoldParams()).toEqual({ maxIntervalMs: 600_000, minRows: 32, minBytes: 131_072, minFoldRatio: 0.02 });
    expect(readCompactRetentionParams()).toEqual({ keep: 2, oldGenerations: 2 });
    expect(readCompactPollIntervalMs()).toBe(60_000);
  });

  it('readCompactPollIntervalMs：非数→60_000；0→钳制到 1', () => {
    unsetAll();
    vi.stubEnv('COLLAB_COMPACT_POLL_INTERVAL_MS', 'abc');
    expect(readCompactPollIntervalMs()).toBe(60_000);
    vi.stubEnv('COLLAB_COMPACT_POLL_INTERVAL_MS', '0');
    expect(readCompactPollIntervalMs()).toBe(1);
  });
});
