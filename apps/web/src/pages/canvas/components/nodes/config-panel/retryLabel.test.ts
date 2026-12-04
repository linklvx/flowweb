import { describe, expect, it } from 'vitest';
import { retryLabelOf } from './retryLabel';
import type { ExecStatusEntry } from '@/stores/execStatusView';

describe('批 A：retryLabelOf（是否显示次数看身份键，数值看 attempts）', () => {
  it('无行 error → 「重试」（校验失败档：intentId/execSeq 双缺）', () => {
    expect(retryLabelOf({ status: 'error', errorCode: 'MODEL_NOT_SELECTED', attempts: 0, rearmable: false })).toBe('重试');
  });

  it('有行档 attempts:1 → 「重试（剩 2 次）」', () => {
    expect(retryLabelOf({ status: 'error', intentId: 'i1', execSeq: '42', attempts: 1 })).toBe('重试（剩 2 次）');
  });

  it('有行档 attempts:3 → 「重试（剩 0 次）」', () => {
    expect(retryLabelOf({ status: 'error', intentId: 'i1', execSeq: '42', attempts: 3 })).toBe('重试（剩 0 次）');
  });

  it('有行档即使 attempts:0 也报剩余次数（钉死「不许用 attempts===0 判」）', () => {
    expect(retryLabelOf({ status: 'error', intentId: 'i1', execSeq: '42', attempts: 0 })).toBe('重试（剩 3 次）');
  });

  it('非 error → undefined', () => {
    expect(retryLabelOf(undefined)).toBeUndefined();
    expect(retryLabelOf({ status: 'loading' })).toBeUndefined();
    expect(retryLabelOf({ status: 'done' })).toBeUndefined();
    expect(retryLabelOf({ status: 'skipped' })).toBeUndefined();
  });
});
