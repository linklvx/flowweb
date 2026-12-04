// apps/api/src/test-utils/pg-restore-tolerant.spec.ts —— 批 A：四档容错判据（默认池）。
import { describe, it, expect, vi, afterEach } from 'vitest';
import { makePgRestoreTolerant } from './pg-restore-tolerant';

const tolerantWith = (err: unknown) =>
  makePgRestoreTolerant(vi.fn().mockRejectedValue(err) as never);

describe('批 A：pgRestoreTolerant（仅版本 GUC 单类错误放行）', () => {
  afterEach(() => vi.restoreAllMocks());

  it('普通 error: 行 → 原异常抛出', async () => {
    const err = { stderr: 'pg_restore: error: connection to server failed' };
    await expect(tolerantWith(err)('pg_restore', [])).rejects.toBe(err);
  });

  it('仅 unrecognized configuration parameter → 放行 + console.warn', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const err = { stderr: 'pg_restore: error: unrecognized configuration parameter "transaction_timeout"' };
    await expect(tolerantWith(err)('pg_restore', [])).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  it('GUC 一行加其它 error: 行 → 抛', async () => {
    const err = {
      stderr: 'pg_restore: error: unrecognized configuration parameter "transaction_timeout"\n'
        + 'pg_restore: error: could not execute query',
    };
    await expect(tolerantWith(err)('pg_restore', [])).rejects.toBe(err);
  });

  it('没有任何 error: 行（warning only）→ 抛', async () => {
    const err = { stderr: 'warning only' };
    await expect(tolerantWith(err)('pg_restore', [])).rejects.toBe(err);
  });
});
