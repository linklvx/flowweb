// apps/api/src/modules/collab/collab-compact-gate.spec.ts
// Y6 T3（spec §3.1/§4 用例 1-4）：compact 门限两段式纯函数值域——行数/行龄/字节/最小间隔四档。
// 红相：模块不存在 import 失败。纯函数零 DB 零指标：stats-error/maintenance 不在值域（归调用方 T14）。
import { describe, it, expect } from 'vitest';
import {
  decideCompactFoldHead,
  decideCompactFoldBytes,
  type CompactFoldHead,
  type CompactFoldParams,
} from './collab-compact-gate';

/** spec §3.1 表默认档；minIntervalMs 由调用方传 COMPACT_INTERVAL_MS（persistence:27 import）。 */
const p: CompactFoldParams = { minIntervalMs: 60_000, maxIntervalMs: 600_000, minRows: 32, minBytes: 131_072, minFoldRatio: 0.02 };

/** 段一读出形态（generation/stateSeq 本批纯函数不消费，只要求类型在场）。 */
const head = (o: Partial<CompactFoldHead> = {}): CompactFoldHead => ({
  generation: 1, stateSeq: 0n, pendingRows: 0, oldestPendingAgeMs: 0, baseBytes: 0, maintenanceId: null, ...o,
});

const NOW = 1_000_000;

describe('Y6 T3 compact 门限纯函数（用例 1-4）', () => {
  it('①行数门：31 行且行龄/字节未放行 → need（去查段二）；32 行 → rows（不付 SUM 成本）', () => {
    const lastAt = NOW - 60_000;   // 最小间隔恰已过（边界外侧）
    expect(decideCompactFoldHead(head({ pendingRows: 31, oldestPendingAgeMs: 599_999 }), lastAt, NOW, p)).toEqual({ need: 'bytes' });
    expect(decideCompactFoldHead(head({ pendingRows: 32, oldestPendingAgeMs: 0 }), lastAt, NOW, p)).toEqual({ go: true, reason: 'rows' });
  });

  it('②字节门：minBytes 兜底 + 8MiB×2% 整数除法阈值 167773（禁浮点 ceil）', () => {
    // baseBytes=0 ⇒ ratioThreshold=0，阈值退化为 minBytes=131072（>= 语义：131071 不折 / 131072 折）
    expect(decideCompactFoldBytes(131_071, 0, p)).toEqual({ go: false, reason: 'below-threshold' });
    expect(decideCompactFoldBytes(131_072, 0, p)).toEqual({ go: true, reason: 'bytes' });
    // baseBytes=8MiB、minFoldRatio=0.02：ppm=20000，floor((8388608×20000+999999)/1000000)=167773，
    // 比例阈值压过 minBytes（max 语义）——167772 不折 / 167773 折（锁死整数除法）。
    const base = 8 * 1024 * 1024;
    expect(decideCompactFoldBytes(167_772, base, p)).toEqual({ go: false, reason: 'below-threshold' });
    expect(decideCompactFoldBytes(167_773, base, p)).toEqual({ go: true, reason: 'bytes' });
  });

  it('③行龄门：1 行且 600000ms → age；599999 → need', () => {
    const lastAt = NOW - 60_000;
    expect(decideCompactFoldHead(head({ pendingRows: 1, oldestPendingAgeMs: 600_000 }), lastAt, NOW, p)).toEqual({ go: true, reason: 'age' });
    expect(decideCompactFoldHead(head({ pendingRows: 1, oldestPendingAgeMs: 599_999 }), lastAt, NOW, p)).toEqual({ need: 'bytes' });
  });

  it('④最小间隔：59900ms → interval（即使 rows 达标）；恰 60000ms 放行；lastAt 未播种不生效', () => {
    expect(decideCompactFoldHead(head({ pendingRows: 100 }), NOW - 59_900, NOW, p)).toEqual({ go: false, reason: 'interval' });
    expect(decideCompactFoldHead(head({ pendingRows: 100 }), NOW - 60_000, NOW, p)).toEqual({ go: true, reason: 'rows' });
    expect(decideCompactFoldHead(head({ pendingRows: 1, oldestPendingAgeMs: 0 }), undefined, NOW, p)).toEqual({ need: 'bytes' });
  });
});
