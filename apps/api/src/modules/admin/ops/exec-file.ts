export const blankToDefault = (v: string | undefined, d: string) => (v == null || v.trim() === '' ? d : v);

/** Node 24 execFile 回调：先看 killed（超时形态 code=null），再看 ENOENT，其余按 status。 */
export function settleExecFile(err: (Error & { code?: unknown; killed?: boolean }) | null, stdout: string): Promise<{ stdout: string; status: number }> {
  if (!err) return Promise.resolve({ stdout, status: 0 });
  if (err.killed) return Promise.reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
  if (err.code === 'ENOENT') return Promise.reject(Object.assign(new Error('enoent'), { code: 'ENOENT' }));
  const status = typeof err.code === 'number' ? err.code : 0;
  return Promise.resolve({ stdout, status });
}
