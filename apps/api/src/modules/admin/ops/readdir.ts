// apps/api/src/modules/admin/ops/readdir.ts
// 备份目录条目（name + mtime）。提取自 admin.module.ts 的 OpsService 工厂——内联在装饰器里的
// 函数无法直接调用，测不到；本文件与同目录 exec-file.ts 同款（纯函数 + 自己的 .spec.ts）。
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

/** 备份目录条目（name + mtime）。遍历期间消失的条目跳过——备份轮转（rm）与原子发布（mv）
 *  落在这个窗里时 statSync 会抛 ENOENT，那不代表目录不存在（目录由 readdirSync 成功证明存在）。
 *  只窄化「不存在」：throwIfNoEntry 不吞 EACCES/ELOOP/ENOTDIR，那些仍照抛（→ 采集失败）。 */
export function readBackupEntries(p: string): Array<{ name: string; isDirectory(): boolean; mtimeMs: number }> {
  return readdirSync(p, { withFileTypes: true }).flatMap((d) => {
    const st = statSync(path.join(p, d.name), { throwIfNoEntry: false });
    return st === undefined ? [] : [{ name: d.name, isDirectory: () => d.isDirectory(), mtimeMs: st.mtimeMs }];
  });
}
