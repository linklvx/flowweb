// apps/api/src/modules/admin/ops/readdir.ts
// 备份目录条目（name + mtime）。提取自 admin.module.ts 的 OpsService 工厂——内联在装饰器里的
// 函数无法直接调用，测不到；本文件与同目录 exec-file.ts 同款（纯函数 + 自己的 .spec.ts）。
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

/** 备份目录条目（name + mtime）。 */
export function readBackupEntries(p: string): Array<{ name: string; isDirectory(): boolean; mtimeMs: number }> {
  return readdirSync(p, { withFileTypes: true }).map((d) => ({
    name: d.name,
    isDirectory: () => d.isDirectory(),
    mtimeMs: statSync(path.join(p, d.name)).mtimeMs,
  }));
}
