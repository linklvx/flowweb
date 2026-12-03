// apps/api/src/modules/admin/ops/readdir.spec.ts
// 真 fs（不用 mock）：钉住 readBackupEntries 对「条目在遍历中消失」的跳过语义。
// 悬空符号链接 = 确定性复现「名字在目录项里、目标不可解析」——与备份轮转/原子发布撞窗同形态。
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readBackupEntries } from './readdir';

let dir: string;

beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'readdir-probe-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('readBackupEntries', () => {
  it('遍历中消失的条目被跳过（悬空符号链接——旧行为在此抛 ENOENT）', () => {
    writeFileSync(path.join(dir, 'daily-real.dump'), 'x');
    try {
      symlinkSync(path.join(dir, 'nonexistent-target'), path.join(dir, 'daily-broken.dump'));
    } catch (e) {
      // 无权限建符号链接（Windows 无开发者模式）= 夹具不可用，不是本用例要证明的行为
      if ((e as { code?: string }).code === 'EPERM') {
        throw new Error('夹具不可用：本机无法创建符号链接（EPERM）——不得记为本用例红', { cause: e });
      }
      throw e;
    }

    let rows: Array<{ name: string; mtimeMs: number }>;
    try {
      rows = readBackupEntries(dir);
    } catch (e) {
      // 旧行为：裸 statSync 对悬空链接抛 ENOENT。红相必须判到成因，不是「抛了就红」。
      expect((e as { code?: string }).code).toBe('ENOENT');
      throw e;
    }
    expect(rows.map((r) => r.name)).toEqual(['daily-real.dump']);
  });

  it('正常目录：全部条目返回且 mtime 与 statSync 逐项相等', () => {
    const daily = path.join(dir, 'daily-a.dump');
    const base = path.join(dir, 'base-b');
    writeFileSync(daily, 'a');
    writeFileSync(base, 'b');
    const rows = readBackupEntries(dir).sort((x, y) => x.name.localeCompare(y.name));
    expect(rows.map((r) => r.name)).toEqual(['base-b', 'daily-a.dump']);
    expect(rows.map((r) => r.mtimeMs)).toEqual([statSync(base).mtimeMs, statSync(daily).mtimeMs]);
  });

  it('空目录返回 []（不是抛，也不是 null）', () => {
    expect(readBackupEntries(dir)).toEqual([]);
  });

  it('目录不存在仍抛 ENOENT（readDirProbe 判「这台环境没有」的唯一依据）', () => {
    const missing = path.join(dir, 'nope');
    let caught: unknown;
    try { readBackupEntries(missing); } catch (e) { caught = e; }
    expect((caught as { code?: string })?.code).toBe('ENOENT');
  });
});
