import { BadRequestException } from '@nestjs/common';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';
import type { PrismaService } from '../../../prisma/prisma.service';

export type OpsProbe<T> = { ok: true; value: T } | { ok: false; error: string };

export const OPS_ERROR = { envMissing: '这台环境没有', parse: '采集结果无法解析', failed: '采集失败' } as const;

export const OPS_WRITABLE_SETTING_KEY = 'ALERT_SMS_TO' as const;
export const ALERT_SMS_TO_RE = /^\+?[0-9]{6,20}$/;

function isRecord(body: unknown): body is Record<string, unknown> {
  return typeof body === 'object' && body !== null && !Array.isArray(body);
}

export const OPS_LOG_FILES = {
  'collab-health': '.data/collab-health.log',
  'pg-dump': '.data/pg-dump-daily.log',
  'pg-basebackup': '.data/pg-basebackup-daily.log',
} as const;
export type OpsLogName = keyof typeof OPS_LOG_FILES;
export interface OpsLogResult { name: OpsLogName; content: string; missing: boolean; truncated: boolean; truncatedBy: 'bytes' | 'lines' | null }

export const LOG_TAIL_BYTES = 262_144;
export const FULL_READ_LIMIT_BYTES = 1_048_576;
export const LOG_TAIL_LINES = 500;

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

/** 带 tailBytes=尾读窗口；不带=整读（>1MiB 在读取前抛 FILE_TOO_LARGE）。 */
export function readTail(p: string, opts: { tailBytes?: number } = {}): string {
  const fd = openSync(p, 'r');
  try {
    const size = fstatSync(fd).size;
    let offset: number;
    let len: number;
    if (opts.tailBytes === undefined) {
      if (size > FULL_READ_LIMIT_BYTES) throw new Error('FILE_TOO_LARGE');
      len = size;
      offset = 0;
    } else {
      len = Math.min(opts.tailBytes, size);   // 必须夹紧：小于窗口的文件偏移才不会为负
      offset = size - len;
    }
    const buf = Buffer.alloc(len);   // 不用 allocUnsafe：短读时不泄露未初始化内存
    const bytesRead = readSync(fd, buf, 0, len, offset);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    closeSync(fd);
  }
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

  async readLog(name: string): Promise<OpsLogResult> {
    if (!Object.prototype.hasOwnProperty.call(OPS_LOG_FILES, name)) throw new BadRequestException('未知日志');
    const logName = name as OpsLogName;
    const rel = OPS_LOG_FILES[logName];
    // 词法防线：先按白名单相对路径解析，再对齐文件名。
    const dataDir = path.resolve(this.deps.root, '.data');
    const lexical = path.resolve(this.deps.root, rel);
    if (!lexical.startsWith(dataDir + path.sep) || path.basename(lexical) !== path.basename(rel)) throw new BadRequestException('日志路径逃逸');
    // realpath 防线：词法通过也可能是指向别处的符号链接。
    let dataReal: string;
    let resolved: string;
    try {
      dataReal = this.deps.realpathFn(dataDir);
      resolved = this.deps.realpathFn(lexical);
    } catch (e) {
      if ((e as { code?: string })?.code === 'ENOENT') return { name: logName, content: '', missing: true, truncated: false, truncatedBy: null };
      throw e;
    }
    if (!resolved.startsWith(dataReal + path.sep) || path.basename(resolved) !== path.basename(rel)) throw new BadRequestException('日志路径逃逸');

    const { size } = this.deps.statFn(resolved);
    let content = this.deps.readFileFn(resolved, { tailBytes: LOG_TAIL_BYTES });
    let truncatedBy: 'bytes' | 'lines' | null = size > LOG_TAIL_BYTES ? 'bytes' : null;
    if (size > LOG_TAIL_BYTES) {
      // 尾读窗口首行是半行：丢到第一个 \n 之后；无换行说明整段只有一行且被截了。
      const nl = content.indexOf('\n');
      content = nl < 0 ? '' : content.slice(nl + 1);
    }
    // 行尾 \n 不是独立一行：只去这一个尾换行，内部空行是真行不能丢（否则 500 行按 501 算，多丢一行）。
    if (content.endsWith('\n')) content = content.slice(0, -1);
    let lines = content.split('\n');
    if (lines.length > LOG_TAIL_LINES) {
      lines = lines.slice(-LOG_TAIL_LINES);
      truncatedBy ??= 'lines';
    }
    // 多字节字符可能让 500 行仍超 262144 字节：从头丢整行到不超。
    while (Buffer.byteLength(lines.join('\n'), 'utf8') > LOG_TAIL_BYTES && lines.length > 0) {
      lines.shift();
      truncatedBy ??= 'bytes';
    }
    content = lines.join('\n');
    return { name: logName, content, missing: false, truncated: truncatedBy !== null, truncatedBy };
  }

  async readAlertSmsTo(): Promise<{ value: string; updatedAt: string | null }> {
    const row = await this.deps.prisma.systemSetting.findUnique({ where: { key: OPS_WRITABLE_SETTING_KEY } });
    if (row === null) return { value: '', updatedAt: null };
    return { value: row.value, updatedAt: row.updatedAt.toISOString() };
  }

  async writeAlertSmsTo(body: unknown): Promise<{ value: string; updatedAt: string }> {
    // 校验全部在 Prisma 之前：空库或缺表时非法请求也必须是 400，不是 500。
    if (!isRecord(body)) throw new BadRequestException('参数必须是对象');
    if (body.key !== OPS_WRITABLE_SETTING_KEY) throw new BadRequestException('未知配置项');
    if (typeof body.value !== 'string') throw new BadRequestException('号码必须是字符串');
    if (body.value !== '' && !ALERT_SMS_TO_RE.test(body.value)) throw new BadRequestException('号码格式不对');
    const row = await this.deps.prisma.systemSetting.upsert({
      where: { key: OPS_WRITABLE_SETTING_KEY },
      create: { key: OPS_WRITABLE_SETTING_KEY, value: body.value },
      update: { value: body.value },
    });
    return { value: row.value, updatedAt: row.updatedAt.toISOString() };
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
