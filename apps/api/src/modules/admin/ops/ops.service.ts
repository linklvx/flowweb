import path from 'node:path';
import type { PrismaService } from '../../../prisma/prisma.service';

export type OpsProbe<T> = { ok: true; value: T } | { ok: false; error: string };

export const OPS_ERROR = { envMissing: '这台环境没有', parse: '采集结果无法解析', failed: '采集失败' } as const;

export interface OpsExecResult { stdout: string; status?: number | null }
export type OpsExecFileFn = (cmd: string, args: string[]) => Promise<OpsExecResult> | OpsExecResult;

export interface OpsStatus {
  health: OpsProbe<{ mtimeMs: number; ageSeconds: number }>;
  backups: OpsProbe<{ dailyMaxMtimeMs: number | null; baseMaxMtimeMs: number | null }>;
  disk: OpsProbe<{ usedPct: number }>;
  archive: OpsProbe<{ archiveMode: string; archiveTimeoutS: number; archiveCommand: string; failedCount: number; lastArchivedAtMs: number | null }>;
  process: OpsProbe<{ activeState: string; memoryMax: string }>;
  cron: OpsProbe<{ health: boolean; dump: boolean; base: boolean }>;
  charter: OpsProbe<{ trafficTier: string }>;
}

/** 自 Task 1 起固定，后续任务只加方法不改字段 */
export interface OpsServiceDeps {
  prisma: PrismaService;
  root: string;
  backupDir: string;
  now: () => number;
  execFileFn: OpsExecFileFn;
  readFileFn: (p: string, opts?: { tailBytes?: number }) => string;   // 两模式，见 Task 2
  readdirFn: (p: string) => Array<{ name: string; isDirectory(): boolean; mtimeMs: number }>;
  realpathFn: (p: string) => string;
  statFn: (p: string) => { mtimeMs: number; size: number };
}

const OPS_PARSE = Symbol('ops-parse');
const parseFail = () => Object.assign(new Error('parse'), { cause: OPS_PARSE });

/** 执行采集：拒绝→ENOENT/采集失败；resolve 后先判 status，再解析（解析哨兵→无法解析）。 */
async function probe<T>(run: () => Promise<OpsExecResult> | OpsExecResult, parse: (r: OpsExecResult) => T, opts: { allowStatus1Empty?: boolean } = {}): Promise<OpsProbe<T>> {
  let r: OpsExecResult;
  try { r = await run(); }
  catch (e) {
    return { ok: false, error: (e as { code?: string })?.code === 'ENOENT' ? OPS_ERROR.envMissing : OPS_ERROR.failed };
  }
  try {
    const status = r.status ?? 0;
    if (status !== 0) {
      if (opts.allowStatus1Empty && status === 1 && r.stdout.trim() === '') return { ok: true, value: parse(r) };
      throw new Error('nonzero');
    }
    return { ok: true, value: parse(r) };
  } catch (e) {
    return { ok: false, error: e instanceof Error && (e as { cause?: unknown }).cause === OPS_PARSE ? OPS_ERROR.parse : OPS_ERROR.failed };
  }
}

/** 读文件（charter）：ENOENT→环境没有；FILE_TOO_LARGE/坏 JSON/字段不是字符串→无法解析。 */
async function readFileProbe<T>(read: () => string, parse: (s: string) => T): Promise<OpsProbe<T>> {
  try {
    return { ok: true, value: parse(read()) };
  } catch (e) {
    if ((e as { code?: string })?.code === 'ENOENT') return { ok: false, error: OPS_ERROR.envMissing };
    return { ok: false, error: OPS_ERROR.parse };   // FILE_TOO_LARGE、SyntaxError、trafficTier 非字符串
  }
}

/** 读目录（备份）：ENOENT→环境没有；EACCES 及其余→采集失败。 */
async function readDirProbe<T>(read: () => Array<{ name: string; mtimeMs: number }>, to: (rows: Array<{ name: string; mtimeMs: number }>) => T): Promise<OpsProbe<T>> {
  try { return { ok: true, value: to(read()) }; }
  catch (e) { return { ok: false, error: (e as { code?: string })?.code === 'ENOENT' ? OPS_ERROR.envMissing : OPS_ERROR.failed }; }
}

/** 排除列表与统计：无匹配是 null（不是错误）。 */
function maxMtime(entries: Array<{ name: string; mtimeMs: number }>, prefix: string, suffix: string): number | null {
  let max: number | null = null;
  for (const e of entries) {
    if (!e.name.startsWith(prefix) || !e.name.endsWith(suffix)) continue;
    if (max === null || e.mtimeMs > max) max = e.mtimeMs;
  }
  return max;
}

const CRON_HEALTH = '*/5 * * * * cd /home/ubuntu/flowweb && /usr/bin/node scripts/check-collab-health.mjs >> .data/collab-health.log 2>&1';
const CRON_DUMP = '17 3 * * * cd /home/ubuntu/flowweb && PATH=/usr/bin:/bin /usr/bin/bash scripts/pg-dump-daily.sh >> .data/pg-dump-daily.log 2>&1';
const CRON_BASE = '47 3 * * * cd /home/ubuntu/flowweb && PATH=/usr/bin:/bin /usr/bin/bash scripts/pg-basebackup-daily.sh >> .data/pg-basebackup-daily.log 2>&1';

const ARCHIVE_SQL = `SELECT current_setting('archive_mode'), (SELECT setting FROM pg_settings WHERE name='archive_timeout'), current_setting('archive_command'), failed_count, extract(epoch from last_archived_time)*1000 FROM pg_stat_archiver`;

export class OpsService {
  constructor(private readonly deps: OpsServiceDeps) {}

  async collectStatus(): Promise<OpsStatus> {
    const [health, backups, disk, archive, process, cron, charter] = await Promise.all([
      this.health(),
      this.backups(),
      this.disk(),
      this.archive(),
      this.process(),
      this.cron(),
      this.charter(),
    ]);
    return { health, backups, disk, archive, process, cron, charter };
  }

  private async health(): Promise<OpsProbe<{ mtimeMs: number; ageSeconds: number }>> {
    try {
      const st = this.deps.statFn(path.join(this.deps.root, '.data/collab-health-heartbeat.txt'));
      return { ok: true, value: { mtimeMs: st.mtimeMs, ageSeconds: Math.floor((this.deps.now() - st.mtimeMs) / 1000) } };
    } catch (e) {
      return { ok: false, error: (e as { code?: string })?.code === 'ENOENT' ? OPS_ERROR.envMissing : OPS_ERROR.failed };
    }
  }

  private async backups(): Promise<OpsProbe<{ dailyMaxMtimeMs: number | null; baseMaxMtimeMs: number | null }>> {
    return readDirProbe(
      () => this.deps.readdirFn(this.deps.backupDir),
      (rows) => ({ dailyMaxMtimeMs: maxMtime(rows, 'daily-', '.dump'), baseMaxMtimeMs: maxMtime(rows, 'base-', '') }),
    );
  }

  private async disk(): Promise<OpsProbe<{ usedPct: number }>> {
    return probe(() => this.deps.execFileFn('df', ['--output=pcent', '/']), (r) => {
      const last = r.stdout.split('\n').map((s) => s.trim()).filter(Boolean).at(-1);
      if (last === undefined) throw parseFail();
      const usedPct = Number(last.replace(/%$/, ''));
      if (!Number.isInteger(usedPct)) throw parseFail();
      return { usedPct };
    });
  }

  private async archive(): Promise<OpsProbe<{ archiveMode: string; archiveTimeoutS: number; archiveCommand: string; failedCount: number; lastArchivedAtMs: number | null }>> {
    return probe(() => this.deps.execFileFn('/usr/bin/psql', ['-X', '-tA', '-F', '|', '-c', ARCHIVE_SQL]), (r) => {
      // 只去尾部换行再切列：末列为 NULL 时是空串（折成 null），'\n' 会被 Number 读成 0。
      const cols = r.stdout.trimEnd().split('|');
      if (cols.length !== 5) throw parseFail();
      const [archiveMode, timeoutS, archiveCommand, failedCount, lastArchivedAt] = cols;
      // Number('') 是 0 且 Number.isInteger(0) 为真：整数字段必须先过 /^\d+$/。
      if (!/^\d+$/.test(timeoutS)) throw parseFail();
      if (!/^\d+$/.test(failedCount)) throw parseFail();
      let lastArchivedAtMs: number | null = null;
      if (lastArchivedAt !== '') {
        lastArchivedAtMs = Number(lastArchivedAt);
        if (!Number.isFinite(lastArchivedAtMs)) throw parseFail();
      }
      return { archiveMode, archiveTimeoutS: Number(timeoutS), archiveCommand, failedCount: Number(failedCount), lastArchivedAtMs };
    });
  }

  private async process(): Promise<OpsProbe<{ activeState: string; memoryMax: string }>> {
    return probe(() => this.deps.execFileFn('systemctl', ['show', 'flowweb-pm2', '-p', 'ActiveState', '-p', 'MemoryMax']), (r) => {
      const map = new Map<string, string>();
      for (const raw of r.stdout.split('\n')) {
        const line = raw.trim();
        const eq = line.indexOf('=');
        if (eq < 0) continue;
        map.set(line.slice(0, eq), line.slice(eq + 1));   // 只在第一个 = 处切，值里的 = 保留
      }
      const activeState = map.get('ActiveState');
      const memoryMax = map.get('MemoryMax');
      if (activeState === undefined || memoryMax === undefined) throw parseFail();
      return { activeState, memoryMax };
    });
  }

  private async cron(): Promise<OpsProbe<{ health: boolean; dump: boolean; base: boolean }>> {
    return probe(() => this.deps.execFileFn('crontab', ['-l']), (r) => {
      const lines = r.stdout.split('\n').map((s) => s.trim());
      return { health: lines.includes(CRON_HEALTH), dump: lines.includes(CRON_DUMP), base: lines.includes(CRON_BASE) };
    }, { allowStatus1Empty: true });
  }

  private async charter(): Promise<OpsProbe<{ trafficTier: string }>> {
    return readFileProbe(
      () => this.deps.readFileFn(path.join(this.deps.root, 'scripts/production-charter.json')),
      (s) => {
        const j = JSON.parse(s) as { trafficTier?: unknown } | null;
        const tier = j?.trafficTier;
        if (typeof tier !== 'string') throw parseFail();
        return { trafficTier: tier };
      },
    );
  }
}
