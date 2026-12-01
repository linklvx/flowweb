import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { FULL_READ_LIMIT_BYTES, LOG_TAIL_LINES, OpsService, OPS_ERROR, readTail } from './ops.service';

const ROOT = path.resolve(__dirname, '../../../../../..');

const CRON_HEALTH = '*/5 * * * * cd /home/ubuntu/flowweb && /usr/bin/node scripts/check-collab-health.mjs >> .data/collab-health.log 2>&1';
const CRON_DUMP = '17 3 * * * cd /home/ubuntu/flowweb && PATH=/usr/bin:/bin /usr/bin/bash scripts/pg-dump-daily.sh >> .data/pg-dump-daily.log 2>&1';
const CRON_BASE = '47 3 * * * cd /home/ubuntu/flowweb && PATH=/usr/bin:/bin /usr/bin/bash scripts/pg-basebackup-daily.sh >> .data/pg-basebackup-daily.log 2>&1';

function defaults(over: Record<string, unknown> = {}) {
  return {
    prisma: {} as any,
    root: '/repo',
    backupDir: '/backups',
    now: () => 1_000_000_000_000,
    execFileFn: vi.fn(async (cmd: string) => {
      if (cmd === 'df') return { stdout: 'Use%\n 42%\n', status: 0 };          // GNU 表头
      if (cmd === 'systemctl') return { stdout: 'ActiveState=active\nMemoryMax=2306867200\n', status: 0 };
      if (cmd === 'crontab') return { stdout: `${CRON_HEALTH}\n${CRON_DUMP}\n${CRON_BASE}\n`, status: 0 };
      if (cmd === '/usr/bin/psql') return { stdout: 'on|300|/bin/true on|3|1700000000000\n', status: 0 };
      throw Object.assign(new Error('unexpected'), { code: 'ENOENT' });
    }),
    readFileFn: vi.fn(() => JSON.stringify({ trafficTier: 'dev-test' })),
    readdirFn: vi.fn(() => [
      { name: 'daily-20261201.dump', isDirectory: () => false, mtimeMs: 900_000_000_000 },
      { name: 'base-20261201', isDirectory: () => true, mtimeMs: 950_000_000_000 },
      { name: 'daily-20261201.dump.tmp', isDirectory: () => false, mtimeMs: 999_000_000_000 },
    ]),
    realpathFn: vi.fn((p: string) => p),
    statFn: vi.fn(() => ({ mtimeMs: 999_999_999_000, size: 10 })),   // now − mtime = 1_000ms ⇒ ageSeconds=1（1000 秒是 999_999_000_000，别写混）
    ...over,
  } as any;
}

describe('OpsService.collectStatus', () => {
  it('七块全成功：值解析正确', async () => {
    const deps = defaults();
    const s = await new OpsService(deps).collectStatus();
    expect(s.disk).toEqual({ ok: true, value: { usedPct: 42 } });
    expect(s.process).toEqual({ ok: true, value: { activeState: 'active', memoryMax: '2306867200' } });
    expect(s.archive).toEqual({ ok: true, value: { archiveMode: 'on', archiveTimeoutS: 300, archiveCommand: '/bin/true on', failedCount: 3, lastArchivedAtMs: 1_700_000_000_000 } });
    expect(s.backups).toEqual({ ok: true, value: { dailyMaxMtimeMs: 900_000_000_000, baseMaxMtimeMs: 950_000_000_000 } });
    expect(s.health).toEqual({ ok: true, value: { mtimeMs: 999_999_999_000, ageSeconds: 1 } });
    expect(s.cron).toEqual({ ok: true, value: { health: true, dump: true, base: true } });
    expect(s.charter).toEqual({ ok: true, value: { trafficTier: 'dev-test' } });
    // argv 逐一钉死：mock 按 cmd 分派，unit 名/参数写错也必须红
    expect(deps.execFileFn).toHaveBeenCalledWith('df', ['--output=pcent', '/']);
    expect(deps.execFileFn).toHaveBeenCalledWith('systemctl', ['show', 'flowweb-pm2', '-p', 'ActiveState', '-p', 'MemoryMax']);
    expect(deps.execFileFn).toHaveBeenCalledWith('crontab', ['-l']);
    const psqlArgs = (deps.execFileFn.mock.calls as string[][]).find((c) => c[0] === '/usr/bin/psql')![1];
    expect(psqlArgs.slice(0, 5)).toEqual(['-X', '-tA', '-F', '|', '-c']);
    expect(psqlArgs).toHaveLength(6);
    expect(psqlArgs[5]).toContain('FROM pg_stat_archiver');
    expect(psqlArgs[5]).toContain('extract(epoch from last_archived_time)*1000');
  });

  it('psql 返回 { stdout: "", status: 2 } 时归档块是「采集失败」——非零码先于解析', async () => {
    const s = await new OpsService(defaults({
      execFileFn: vi.fn(async (cmd: string) => (cmd === '/usr/bin/psql'
        ? { stdout: '', status: 2 }
        : cmd === 'df' ? { stdout: '42%\n', status: 0 } : { stdout: '', status: 0 })),
    })).collectStatus();
    expect(s.archive).toEqual({ ok: false, error: OPS_ERROR.failed });
    expect(JSON.stringify(s)).not.toContain('password');
  });

  it('df 取最后一行非空；非整数才是解析失败', async () => {
    const ok = await new OpsService(defaults({ execFileFn: vi.fn(async () => ({ stdout: 'Use%\n 42%\n', status: 0 })) })).collectStatus();
    expect(ok.disk).toEqual({ ok: true, value: { usedPct: 42 } });
    const bad = await new OpsService(defaults({ execFileFn: vi.fn(async () => ({ stdout: 'Use%\nabc\n', status: 0 })) })).collectStatus();
    expect(bad.disk).toEqual({ ok: false, error: OPS_ERROR.parse });
  });

  it('ENOENT 是「这台环境没有」；其他拒绝是「采集失败」；文案不含原文', async () => {
    const s = await new OpsService(defaults({
      execFileFn: vi.fn(async (cmd: string) => {
        if (cmd === 'systemctl') throw Object.assign(new Error('systemctl: command not found'), { code: 'ENOENT' });
        if (cmd === 'df') throw Object.assign(new Error('spawn df ETIMEDOUT'), { code: 'ETIMEDOUT' });
        throw Object.assign(new Error('password authentication failed'), { code: 'ENOEXEC' });
      }),
    })).collectStatus();
    expect(s.process).toEqual({ ok: false, error: OPS_ERROR.envMissing });
    expect(s.disk).toEqual({ ok: false, error: OPS_ERROR.failed });
    expect(s.archive).toEqual({ ok: false, error: OPS_ERROR.failed });
    expect(JSON.stringify(s)).not.toContain('password');
    expect(JSON.stringify(s)).not.toContain('command not found');
  });

  it('archive：列数不是 5 → 解析失败；NULL 末列 → null；小数毫秒接受', async () => {
    const three = await new OpsService(defaults({ execFileFn: vi.fn(async () => ({ stdout: 'on|3|1700\n', status: 0 })) })).collectStatus();
    expect(three.archive).toEqual({ ok: false, error: OPS_ERROR.parse });
    const nullLast = await new OpsService(defaults({ execFileFn: vi.fn(async (cmd: string) => (cmd === '/usr/bin/psql' ? { stdout: 'on|300|cmd on|0|\n', status: 0 } : { stdout: 'Use%\n 1%\n', status: 0 })) })).collectStatus();
    expect(nullLast.archive).toEqual({ ok: true, value: { archiveMode: 'on', archiveTimeoutS: 300, archiveCommand: 'cmd on', failedCount: 0, lastArchivedAtMs: null } });
    const frac = await new OpsService(defaults({ execFileFn: vi.fn(async (cmd: string) => (cmd === '/usr/bin/psql' ? { stdout: 'on|300|cmd on|0|1700000000123.456\n', status: 0 } : { stdout: 'Use%\n 1%\n', status: 0 })) })).collectStatus();
    expect(frac.archive).toEqual({ ok: true, value: { archiveMode: 'on', archiveTimeoutS: 300, archiveCommand: 'cmd on', failedCount: 0, lastArchivedAtMs: 1_700_000_000_123.456 } });
  });

  it('archive：整数字段先匹配 /^\\d+$/ 再 Number——空字段不得显示成 0', async () => {
    // Number('') === 0 且 Number.isInteger(0) 为真：只查 isInteger 会把空字段读成 0
    const emptyTimeout = await new OpsService(defaults({ execFileFn: vi.fn(async (cmd: string) => (cmd === '/usr/bin/psql' ? { stdout: 'on||cmd on|0|\n', status: 0 } : { stdout: 'Use%\n 1%\n', status: 0 })) })).collectStatus();
    expect(emptyTimeout.archive).toEqual({ ok: false, error: OPS_ERROR.parse });
    const emptyFailed = await new OpsService(defaults({ execFileFn: vi.fn(async (cmd: string) => (cmd === '/usr/bin/psql' ? { stdout: 'on|300|cmd on||\n', status: 0 } : { stdout: 'Use%\n 1%\n', status: 0 })) })).collectStatus();
    expect(emptyFailed.archive).toEqual({ ok: false, error: OPS_ERROR.parse });
    const negative = await new OpsService(defaults({ execFileFn: vi.fn(async (cmd: string) => (cmd === '/usr/bin/psql' ? { stdout: 'on|-1|cmd on|0|\n', status: 0 } : { stdout: 'Use%\n 1%\n', status: 0 })) })).collectStatus();
    expect(negative.archive).toEqual({ ok: false, error: OPS_ERROR.parse });   // -1 不匹配 \d+
    const zero = await new OpsService(defaults({ execFileFn: vi.fn(async (cmd: string) => (cmd === '/usr/bin/psql' ? { stdout: 'on|0|cmd on|0|\n', status: 0 } : { stdout: 'Use%\n 1%\n', status: 0 })) })).collectStatus();
    expect(zero.archive).toEqual({ ok: true, value: { archiveMode: 'on', archiveTimeoutS: 0, archiveCommand: 'cmd on', failedCount: 0, lastArchivedAtMs: null } });   // 0 合法
  });

  it('process：按行序打乱仍按键名取；值里带 = 不截断；缺键是解析失败', async () => {
    const shuffled = await new OpsService(defaults({ execFileFn: vi.fn(async (cmd: string) => (cmd === 'systemctl'
      ? { stdout: 'MemoryMax=2306867200\nActiveState=active\n', status: 0 }                 // 行序与 -p 参数顺序相反
      : { stdout: 'Use%\n 1%\n', status: 0 })) })).collectStatus();
    expect(shuffled.process).toEqual({ ok: true, value: { activeState: 'active', memoryMax: '2306867200' } });
    const withEquals = await new OpsService(defaults({ execFileFn: vi.fn(async (cmd: string) => (cmd === 'systemctl'
      ? { stdout: 'ActiveState=active\nMemoryMax=1G=x\n', status: 0 }
      : { stdout: 'Use%\n 1%\n', status: 0 })) })).collectStatus();
    expect(withEquals.process).toEqual({ ok: true, value: { activeState: 'active', memoryMax: '1G=x' } });   // 只在第一个 = 处切
    const missing = await new OpsService(defaults({ execFileFn: vi.fn(async (cmd: string) => (cmd === 'systemctl'
      ? { stdout: 'ActiveState=active\n', status: 0 }                                        // 缺 MemoryMax
      : { stdout: 'Use%\n 1%\n', status: 0 })) })).collectStatus();
    expect(missing.process).toEqual({ ok: false, error: OPS_ERROR.parse });
  });

  it('cron 整行全等：注释行不算；空表是 ok:true 三 false；ENOENT 是环境没有', async () => {
    const commented = await new OpsService(defaults({ execFileFn: vi.fn(async (c: string) => (c === 'crontab' ? { stdout: `# ${CRON_HEALTH}\n${CRON_DUMP}\n`, status: 0 } : { stdout: 'Use%\n 1%\n', status: 0 })) })).collectStatus();
    expect(commented.cron).toEqual({ ok: true, value: { health: false, dump: true, base: false } });
    const empty = await new OpsService(defaults({ execFileFn: vi.fn(async (c: string) => (c === 'crontab' ? { stdout: '', status: 1 } : { stdout: 'Use%\n 1%\n', status: 0 })) })).collectStatus();
    expect(empty.cron).toEqual({ ok: true, value: { health: false, dump: false, base: false } });
    const enoent = await new OpsService(defaults({ execFileFn: vi.fn(async (c: string) => { if (c === 'crontab') throw Object.assign(new Error('x'), { code: 'ENOENT' }); return { stdout: 'Use%\n 1%\n', status: 0 }; }) })).collectStatus();
    expect(enoent.cron).toEqual({ ok: false, error: OPS_ERROR.envMissing });
  });

  it('备份：base- 目录也算；daily 必须 .dump 结尾；无匹配 null；目录不可读失败', async () => {
    const s = await new OpsService(defaults()).collectStatus();
    expect(s.backups).toEqual({ ok: true, value: { dailyMaxMtimeMs: 900_000_000_000, baseMaxMtimeMs: 950_000_000_000 } });
    const none = await new OpsService(defaults({ readdirFn: vi.fn(() => []) })).collectStatus();
    expect(none.backups).toEqual({ ok: true, value: { dailyMaxMtimeMs: null, baseMaxMtimeMs: null } });
    const unreadable = await new OpsService(defaults({ readdirFn: vi.fn(() => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); }) })).collectStatus();
    expect(unreadable.backups).toEqual({ ok: false, error: OPS_ERROR.failed });
  });

  it('心跳用 mtime，不读内容；ENOENT → 环境没有', async () => {
    const svc = new OpsService(defaults());
    const s = await svc.collectStatus();
    expect(s.health).toEqual({ ok: true, value: { mtimeMs: 999_999_999_000, ageSeconds: 1 } });
    const deps = (svc as unknown as { deps: { readFileFn: ReturnType<typeof vi.fn> } }).deps;
    expect(deps.readFileFn).not.toHaveBeenCalledWith(expect.stringContaining('heartbeat'));
    const missing = await new OpsService(defaults({ statFn: vi.fn(() => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }) })).collectStatus();
    expect(missing.health).toEqual({ ok: false, error: OPS_ERROR.envMissing });
  });

  it('备份目录不存在是「这台环境没有」；无匹配文件是两个 null', async () => {
    const missingDir = await new OpsService(defaults({ readdirFn: vi.fn(() => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }) })).collectStatus();
    expect(missingDir.backups).toEqual({ ok: false, error: OPS_ERROR.envMissing });
    const emptyDir = await new OpsService(defaults({ readdirFn: vi.fn(() => []) })).collectStatus();
    expect(emptyDir.backups).toEqual({ ok: true, value: { dailyMaxMtimeMs: null, baseMaxMtimeMs: null } });
  });

  it('charter 整段读（不带 tailBytes）；缺失/坏 JSON/超限分别折', async () => {
    const readFileFn = vi.fn(() => JSON.stringify({ trafficTier: 'dev-test' }));
    await new OpsService(defaults({ readFileFn })).collectStatus();
    expect(readFileFn).toHaveBeenCalledWith(expect.stringContaining('production-charter.json'));
    expect((readFileFn.mock.calls[0] as unknown[])[1]).toBeUndefined();   // 不带 tailBytes（cast：vi.fn() 是零参 mock，calls 元组为空）
    const missing = await new OpsService(defaults({ readFileFn: vi.fn(() => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }) })).collectStatus();
    expect(missing.charter).toEqual({ ok: false, error: OPS_ERROR.envMissing });
    const broken = await new OpsService(defaults({ readFileFn: vi.fn(() => '{not json') })).collectStatus();
    expect(broken.charter).toEqual({ ok: false, error: OPS_ERROR.parse });
    const tooBig = await new OpsService(defaults({ readFileFn: vi.fn(() => { throw new Error('FILE_TOO_LARGE'); }) })).collectStatus();
    expect(tooBig.charter).toEqual({ ok: false, error: OPS_ERROR.parse });
  });

  it('成功路径 JSON 不含敏感键名', async () => {
    const text = JSON.stringify(await new OpsService(defaults()).collectStatus());
    for (const bad of ['password', 'DATABASE_URL', 'REDIS_URL', 'pgpass', 'SECRET']) expect(text).not.toContain(bad);
  });

  it('readLog：白名单外名字在任何 fs 之前 400', async () => {
    const readFileFn = vi.fn(() => 'SHOULD NOT READ');
    const realpathFn = vi.fn((p: string) => p);
    const svc = new OpsService(defaults({ readFileFn, realpathFn }));
    for (const bad of ['../.env', '/etc/passwd', 'unknown', '']) await expect(svc.readLog(bad)).rejects.toThrow('未知日志');
    expect(readFileFn).not.toHaveBeenCalled();
    expect(realpathFn).not.toHaveBeenCalled();
  });

  it('readLog：realpath 逃出 .data → 400「日志路径逃逸」，不读文件', async () => {
    const readFileFn = vi.fn(() => 'x');
    const svc = new OpsService(defaults({ realpathFn: vi.fn((p: string) => (p.endsWith('.log') ? '/etc/passwd' : p)), readFileFn }));
    await expect(svc.readLog('pg-dump')).rejects.toThrow('日志路径逃逸');
    expect(readFileFn).not.toHaveBeenCalled();
  });

  it('readLog：文件 ENOENT → 空串 + missing', async () => {
    const svc = new OpsService(defaults({ realpathFn: vi.fn(() => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }) }));
    await expect(svc.readLog('collab-health')).resolves.toEqual({ name: 'collab-health', content: '', missing: true, truncated: false, truncatedBy: null });
  });

  it('readLog：尾读半行丢弃 + 末 500 行 + truncated=bytes', async () => {
    // 每行 403 字符（399 个 x + 4 位行号），800 行、以 \n 连接：文件 323199 字节（> 262144）。
    const line = 'x'.repeat(399);
    const all = Array.from({ length: 800 }, (_, i) => `${line}${String(i).padStart(4, '0')}`).join('\n');
    const bytes = Buffer.from(all, 'utf8');
    expect(bytes.length).toBe(323_199);   // 夹具体量先钉死，免得未来改参数悄悄削弱
    const readFileFn = vi.fn((_p: string, opts?: { tailBytes?: number }) => {
      expect(opts?.tailBytes).toBe(262_144);
      return bytes.subarray(bytes.length - 262_144).toString('utf8');   // 原始尾部：窗口首行是半行
    });
    const svc = new OpsService(defaults({ readFileFn, statFn: vi.fn(() => ({ mtimeMs: 0, size: bytes.length })) }));
    const r = await svc.readLog('pg-dump');
    const lines = r.content.split('\n');
    expect(r.truncated).toBe(true);
    expect(r.truncatedBy).toBe('bytes');
    expect(lines.length).toBe(LOG_TAIL_LINES);                  // 末 500 行
    expect(lines[0]).toMatch(/^x{399}\d{4}$/);                  // 首行完整（半行已被丢掉）
    expect(lines.at(-1)!.endsWith('0799')).toBe(true);          // 末行是文件最后一行
    expect(lines.at(-1)!.at(-1)).toBe('9');
    expect(Buffer.byteLength(r.content, 'utf8')).toBeLessThanOrEqual(262_144);
  });

  it('readLog：小文件不截断（10 字节文件 + tailBytes 262144 不抛、不丢首行）', async () => {
    const small = 'line1\nline2';                       // 11 字节 < 窗口
    const readFileFn = vi.fn((_p: string, opts?: { tailBytes?: number }) => {
      expect(opts?.tailBytes).toBe(262_144);
      return small;
    });
    const svc = new OpsService(defaults({ readFileFn, statFn: vi.fn(() => ({ mtimeMs: 0, size: Buffer.byteLength(small) })) }));
    await expect(svc.readLog('pg-dump')).resolves.toEqual({ name: 'pg-dump', content: small, missing: false, truncated: false, truncatedBy: null });
  });

  it('readLog：行数上限按行计（尾换行不算一行）——600 行留 101..600；恰好 500 行不截断', async () => {
    const mk = (n: number) => Array.from({ length: n }, (_, i) => `L${String(i).padStart(4, '0')}`).join('\n') + '\n';   // 行尾 \n：真日志常态
    const big = mk(600);
    expect(Buffer.byteLength(big, 'utf8')).toBeLessThanOrEqual(262_144);   // 触发的是行数上限，不是字节窗口
    const r = await new OpsService(defaults({ readFileFn: vi.fn(() => big), statFn: vi.fn(() => ({ mtimeMs: 0, size: Buffer.byteLength(big) })) })).readLog('pg-dump');
    const lines = r.content.split('\n');
    expect(lines.length).toBe(LOG_TAIL_LINES);                  // 恰好 500 行（不是 499）
    expect(lines[0]).toBe('L0100');                             // 第 101 行
    expect(lines.at(-1)).toBe('L0599');                         // 第 600 行
    expect(r.truncated).toBe(true);
    expect(r.truncatedBy).toBe('lines');

    const exact = mk(500);
    const e = await new OpsService(defaults({ readFileFn: vi.fn(() => exact), statFn: vi.fn(() => ({ mtimeMs: 0, size: Buffer.byteLength(exact) })) })).readLog('pg-dump');
    expect(e.content.split('\n').length).toBe(LOG_TAIL_LINES);   // 一行不少
    expect(e.content.split('\n')[0]).toBe('L0000');
    expect(e.truncated).toBe(false);                            // 尾换行曾让它误报截断
    expect(e.truncatedBy).toBe(null);
  });

  it('readTail 生产实现：只读尾部，小文件从 0 读（负偏移会抛）', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ops-tail-'));
    try {
      const big = path.join(dir, 'big.log');
      writeFileSync(big, `${'HEAD-MARKER'.padEnd(300_000, 'a')}\n${'TAIL-MARKER'.padEnd(200_000, 'b')}`);
      const out = readTail(big, { tailBytes: 262_144 });
      expect(out).not.toContain('HEAD-MARKER');
      expect(out).toContain('TAIL-MARKER');
      expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(262_144);

      const tiny = path.join(dir, 'tiny.log');
      writeFileSync(tiny, '0123456789');                 // 10 字节
      expect(readTail(tiny, { tailBytes: 262_144 })).toBe('0123456789');   // len=min(窗口,size)，偏移 0
      expect(readTail(tiny)).toBe('0123456789');         // 整读模式

      const huge = path.join(dir, 'huge.log');
      writeFileSync(huge, 'x'.repeat(FULL_READ_LIMIT_BYTES + 1));
      expect(() => readTail(huge)).toThrow(/FILE_TOO_LARGE/);   // 整读：读内容之前就抛
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('OpsService.ALERT_SMS_TO', () => {
  it('readAlertSmsTo：无行 → 空串 + null', async () => {
    const prisma = { systemSetting: { findUnique: vi.fn().mockResolvedValue(null) } };
    await expect(new OpsService(defaults({ prisma })).readAlertSmsTo()).resolves.toEqual({ value: '', updatedAt: null });
  });

  it('writeAlertSmsTo：合法值 upsert 一次并返回 ISO', async () => {
    const updatedAt = new Date('2026-12-01T00:00:00.000Z');
    const prisma = { systemSetting: { upsert: vi.fn().mockResolvedValue({ key: 'ALERT_SMS_TO', value: '+8613800000000', updatedAt }) } };
    const r = await new OpsService(defaults({ prisma })).writeAlertSmsTo({ key: 'ALERT_SMS_TO', value: '+8613800000000' });
    expect(r).toEqual({ value: '+8613800000000', updatedAt: '2026-12-01T00:00:00.000Z' });
    expect(prisma.systemSetting.upsert).toHaveBeenCalledWith({ where: { key: 'ALERT_SMS_TO' }, create: { key: 'ALERT_SMS_TO', value: '+8613800000000' }, update: { value: '+8613800000000' } });
  });

  it('writeAlertSmsTo：非法键/值/缺 value/null/数组 全在 Prisma 之前 400', async () => {
    const prisma = { systemSetting: { upsert: vi.fn() } };
    const svc = new OpsService(defaults({ prisma }));
    const bad = [
      { key: 'archive_timeout', value: '300' },
      { key: 'ALERT_SMS_TO', value: 'abc123' },
      { key: 'ALERT_SMS_TO', value: '138' },
      { key: 'ALERT_SMS_TO', value: '+861380000000000000000' },
      { key: 'ALERT_SMS_TO', value: '138 0000 0000' },
      { key: 'ALERT_SMS_TO', value: 13800000000 },
      { key: 'ALERT_SMS_TO' },
      null,
      [],
    ];
    for (const b of bad) await expect(svc.writeAlertSmsTo(b)).rejects.toThrow();
    expect(prisma.systemSetting.upsert).not.toHaveBeenCalled();
  });

  it('writeAlertSmsTo：空串合法（停发）', async () => {
    const prisma = { systemSetting: { upsert: vi.fn().mockResolvedValue({ key: 'ALERT_SMS_TO', value: '', updatedAt: new Date('2026-12-01T00:00:00Z') }) } };
    await expect(new OpsService(defaults({ prisma })).writeAlertSmsTo({ key: 'ALERT_SMS_TO', value: '' })).resolves.toMatchObject({ value: '' });
  });

  it('SettingsService 的 sms 分组不含 ALERT_SMS_TO（单源不被做回双源）', () => {
    const src = readFileSync(path.join(ROOT, 'apps/api/src/modules/admin/settings/settings.service.ts'), 'utf8');
    const smsBlock = src.match(/sms:\s*\[([\s\S]*?)\]/)?.[1] ?? '';
    expect(smsBlock).not.toContain('ALERT_SMS_TO');
    expect(smsBlock).toContain('TENCENT_SMS_SDK_APP_ID');
  });
});
