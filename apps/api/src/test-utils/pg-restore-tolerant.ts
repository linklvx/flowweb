// apps/api/src/test-utils/pg-restore-tolerant.ts —— pg_restore 跨版本 GUC 容错（演练专用测试辅助）。
//
// 为什么在 test-utils/：这是 pg_restore 演练的专用辅助，生产代码零引用；落 modules/collab/ 会触发
// check-collab-module-size 的「collab 目录新生产模块文件入锚」纪律。tsconfig.json 与 tsconfig.drill.json
// 均 exclude **/test-utils/**，check-no-testutils-in-dist.mjs 同向兜底。
//
// 语义（与代码一致，不是注释里的 errors ignored on restore）：仅当捕获异常文本里存在 `error:` 行、
// 且每一行都匹配版本 GUC 正则时放行；否则把原异常抛出。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export function makePgRestoreTolerant(execFileFn: typeof execFileP) {
  const PG_RESTORE_VERSION_GUC_RE = /unrecognized configuration parameter "[a-z_]+"/;
  return async (bin: string, args: string[]): Promise<void> => {
    try {
      await execFileFn(bin, args);
    } catch (e) {
      const err = e as { stderr?: string; stdout?: string; message?: string };
      const text = `${err.stderr ?? ''}\n${err.stdout ?? ''}\n${err.message ?? ''}`;
      const errorLines = text.split(/\r?\n/).filter((l) => l.includes('error:'));
      const onlyVersionGuc = errorLines.length > 0 && errorLines.every((l) => PG_RESTORE_VERSION_GUC_RE.test(l));
      if (!onlyVersionGuc) throw e;
      // 版本 GUC 单类错误：恢复对象集已落（continue-on-error 语义），放行并留痕
      console.warn(`[T20] pg_restore 忽略跨版本 GUC 错误（client ${bin}）：${errorLines.join(' | ')}`);
    }
  };
}

/** 绑好 execFile 的默认实例（int 演练直接调用）。 */
export const pgRestoreTolerant = makePgRestoreTolerant(execFileP);
