import { it, expect } from 'vitest';
import { blankToDefault, settleExecFile } from './exec-file';

it('ENOENT：拒绝且新错误上只有 code', async () => {
  const err = Object.assign(new Error('spawn psql ENOENT'), { code: 'ENOENT' });
  const p = settleExecFile(err as any, '');
  await expect(p).rejects.toMatchObject({ code: 'ENOENT', message: 'enoent' });
  await p.catch((e) => { expect(Object.keys(e)).toEqual(['code']); expect(JSON.stringify(e)).not.toContain('spawn psql'); });
});

it('退出码 2：resolve { stdout, status: 2 }', async () => {
  const err = Object.assign(new Error('Command failed: psql'), { code: 2, killed: false });
  await expect(settleExecFile(err as any, 'partial out')).resolves.toEqual({ stdout: 'partial out', status: 2 });
});

it('超时：killed=true 且 code=null → 拒绝（不是 ETIMEDOUT 字符串；?? 会把 null 当 0）', async () => {
  const err = Object.assign(new Error('Command failed'), { code: null, killed: true, signal: 'SIGTERM' });
  await expect(settleExecFile(err as any, 'late out')).rejects.toMatchObject({ code: 'ETIMEDOUT' });
});

it('非数字 code（EACCES）：没有数字退出码 → status 0', async () => {
  await expect(settleExecFile(Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }), '')).resolves.toEqual({ stdout: '', status: 0 });
});

it('成功：err 为 null → status 0', async () => {
  await expect(settleExecFile(null, 'ok\n')).resolves.toEqual({ stdout: 'ok\n', status: 0 });
});

it('blankToDefault：未设/空串/纯空白折缺省', () => {
  expect(blankToDefault(undefined, 'd')).toBe('d');
  expect(blankToDefault('', 'd')).toBe('d');
  expect(blankToDefault('   ', 'd')).toBe('d');
  expect(blankToDefault('v', 'd')).toBe('v');
});
