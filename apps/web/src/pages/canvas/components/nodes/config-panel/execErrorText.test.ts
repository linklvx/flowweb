import { describe, expect, it } from 'vitest';
import { execErrorText } from './execErrorText';

describe('批 A：execErrorText（只读投影封闭句）', () => {
  it('error 有句子 → 原样返回', () => {
    expect(execErrorText({ status: 'error', error: '请先选择模型' })).toBe('请先选择模型');
  });

  it('非 error → null', () => {
    expect(execErrorText(undefined)).toBeNull();
    expect(execErrorText({ status: 'loading', error: '旧句' })).toBeNull();
    expect(execErrorText({ status: 'done' })).toBeNull();
  });

  it('error 缺省或空串 → null（不按 errorCode 映射）', () => {
    expect(execErrorText({ status: 'error', errorCode: 'MODEL_NOT_SELECTED' })).toBeNull();
    expect(execErrorText({ status: 'error', error: '' })).toBeNull();
  });
});
