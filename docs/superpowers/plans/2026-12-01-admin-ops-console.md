# 管理后台运维看板 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 平台 `ADMIN` 在现有管理后台看这台单机的巡检/备份/归档/进程/cron/charter 状态、尾随三份运维日志，并改 P0 短信收件号。

**Architecture:** 新增一个只读为主的 API 模块（`apps/api/src/modules/admin/ops/`）挂在既有 `AdminGuard` 前缀下，采集走固定参数的 `execFileSync`/`fs` 与 `psql` 子进程；一个可写键 `ALERT_SMS_TO` 经 `SystemSetting` 表写入，并让 `scripts/check-collab-health.mjs` 改读该行。前端一页 `OpsPage.tsx` 三块（状态/日志/设置），侧栏与 `router.tsx` 各加一项。

**Tech Stack:** NestJS controller+service、antd ProLayout/ProTable（既有 admin 页模式）、vitest（api 单测 + web RTL）、node:test（巡检脚本）、`node:child_process.execFileSync`。

**Spec:** `docs/superpowers/specs/2026-12-01-admin-ops-console-design.md`（v2，八处契约勘正）

## Global Constraints

- `execFileSync` 的命令与参数**写死**，不经过 shell。**API 侧超时 5 秒**；巡检脚本侧维持 **10 秒**。
- psql 一律 `{ ...process.env, PGHOST: process.env.PGHOST ?? '127.0.0.1', PGPORT: … ?? '5432', PGDATABASE: … ?? 'flowweb', PGUSER: … ?? 'flowweb_backup' }`——**保留 `HOME`**，否则 `~/.pgpass` 找不到，短信静默发不出。
- 接口前缀 `/api/admin/ops/`；**不在控制器上再挂守卫**——靠全局 `AuthGuard` + `AdminGuard`。
- 成功响应走现有 `TransformInterceptor`（`{ code: 0, data }`），控制器返回裸对象；不加 `@NoTransform`。
- 响应键集合固定，**不得出现** `password`、`DATABASE_URL`、`REDIS_URL`、`pgpass`、`SECRET`。
- 失败文案**只有三句**：`这台环境没有`（ENOENT）/ `采集结果无法解析` / `采集失败`。**不回传 `error.message`**。
- 日志：先判名字（非法即 400，任何 fs 之前）→ 词法路径必须在 `<root>/.data/` 且文件名等于白名单 → `realpath`（ENOENT → missing；逃逸 → 400）。**只读末尾 256KB**，再留最后 500 行。禁止整文件读。
- `ALERT_SMS_TO` 值域：空串或 `/^\+?[0-9]{6,20}$/`；`typeof !== 'string'`、缺 `value`、其他键，**任何 Prisma 调用之前 400**。
- 巡检脚本：一条 autocommit `SELECT`，**不是事务**；空串/空白/查询失败都返回 `null`；**注释里也不许出现 `ALERT_SMS_TO` 前缀的环境读取写法**。`ENV_KEYS` 去掉该键。
- `ALERT_SMS_TO` 不进 `SettingsService` 的 `sms` 分组（否则单源变双源）。
- 新 env 六键（`FLOWWEB_ROOT`/`COLLAB_HEALTH_BACKUP_DIR`/`PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`）**两道门**：`env.ts` schema 可选字符串 + `2026-10-08-y0b-funds-and-access-design.md` 的 `<!-- y0b0:env-keys -->` 围栏按字母序；读点只在 `admin.module.ts` 的 `useFactory`，各一次；**不进 `ecosystem.config.cjs`**。
- 不改 `apps/api/src/modules/collab/*`；不加告警通道；页面不执行 `systemctl stop`/`pg_switch_wal`/清队列/`--bits-only`；不加迁移。

## Review Focus

1. **psql 环境继承**：只传四个 `PG*` 会丢 `HOME` → `~/.pgpass` 找不到 → 认证失败被折成「不发短信」，退出码看起来正常。巡检与 API 两侧都必须是 `{ ...process.env, ...四个缺省 }`。
2. **归档 SQL 是两条**：看板用五列（`archive_mode`/`archive_timeout`/`archive_command`/`failed_count`/`last_archived_time`），巡检用四列且被测试钉死、禁 `COALESCE`。改错一侧会打红现有测试或让看板恒解析失败。
3. **cron 是整行全等**：`includes` 会把注释行算成已安装。三条都带 `>> .data/... 2>&1`。`crontab -l` 退出 1 + 空 stdout 是空表（`ok: true`、三布尔全 false），不是失败。
4. **失败文案不回传原文**：psql 认证失败原文含 `password`，撞 §4 的键集合断言。
5. **日志必须尾读**：`readFileSync` 整读会把没有轮转的巡检日志整个拉进内存，顶满 `flowweb-pm2` 的 `MemoryMax`。

---

## File Structure

| 文件 | 责任 |
|---|---|
| `apps/api/src/modules/admin/ops/ops.service.ts`（新建） | 七块采集（六块+charter）、日志尾读与路径校验、`ALERT_SMS_TO` 读写 |
| `apps/api/src/modules/admin/ops/ops.controller.ts`（新建） | 四个端点 |
| `apps/api/src/modules/admin/ops/ops.service.spec.ts`（新建） | 采集失败三句文案、df 表头、cron 全等、日志尾读/逃逸、设置校验 |
| `apps/api/src/modules/admin/ops/ops.controller.spec.ts`（新建） | decorator metadata + `AdminGuard` 三路径三档 |
| `apps/api/src/modules/admin/admin.module.ts`（改） | controller + `useFactory` 装配（唯一 env 读点） |
| `apps/api/src/config/env.ts`（改） | 六个可选字符串键 |
| `docs/superpowers/specs/2026-10-08-y0b-funds-and-access-design.md`（改） | `y0b0:env-keys` 围栏按字母序补六键 |
| `scripts/check-collab-census.mjs`（改） | `ENV_READ_WHITELIST` 登记 `admin.module.ts` 六键各一次 |
| `scripts/check-collab-health.mjs`（改） | psql helper 共用、收件号改读 `SystemSetting` |
| `scripts/check-collab-health.test.mjs`（改） | 收件号四面 + runbook 断言 |
| `apps/web/src/api/adminApi.ts`（改） | 四包装 + 类型 |
| `apps/web/src/pages/admin/pages/OpsPage.tsx`（新建） | 三块页面 + 七块状态 + 非轮询 |
| `apps/web/src/pages/admin/pages/OpsPage.test.tsx`（新建） | 三块渲染、只提交一键、成功文案 |
| `apps/web/src/pages/admin/AdminLayout.tsx`（改） | 侧栏一项 |
| `apps/web/src/router.tsx`（改） | `ops` 路由 |
| `docs/superpowers/collab-ops-runbook.md`（改） | 三处收件号来源改写 |

---

### Task 1: `OpsService` 状态七块采集（失败隔离 + 三句文案）

**Files:**
- Create: `apps/api/src/modules/admin/ops/ops.service.ts`
- Test: `apps/api/src/modules/admin/ops/ops.service.spec.ts`

**Interfaces:**
- Consumes: 无（Task 3 起用 `deps.prisma`）
- Produces:

```ts
export type OpsProbe<T> = { ok: true; value: T } | { ok: false; error: string };
export const OPS_ERROR = { envMissing: '这台环境没有', parse: '采集结果无法解析', failed: '采集失败' } as const;

export interface OpsStatus {
  health: OpsProbe<{ mtimeMs: number; ageSeconds: number }>;
  backups: OpsProbe<{ dailyMaxMtimeMs: number | null; baseMaxMtimeMs: number | null }>;
  disk: OpsProbe<{ usedPct: number }>;
  archive: OpsProbe<{ archiveMode: string; archiveTimeoutS: number; archiveCommand: string; failedCount: number; lastArchivedAtMs: number | null }>;
  process: OpsProbe<{ activeState: string; memoryMax: string }>;
  cron: OpsProbe<{ health: boolean; dump: boolean; base: boolean }>;
  charter: OpsProbe<{ trafficTier: string }>;
}

/** 从 Task 1 起固定，后续任务不再改签名 */
export interface OpsServiceDeps {
  prisma: PrismaService;
  root: string;
  backupDir: string;
  now: () => number;
  execFileFn: (cmd: string, args: string[]) => { stdout: string; status?: number | null };
  readFileFn: (p: string, opts?: { tailBytes?: number }) => string;   // 生产实现只读尾部
  readdirFn: (p: string) => Array<{ name: string; isDirectory(): boolean; mtimeMs: number }>;
  realpathFn: (p: string) => string;
  statFn: (p: string) => { mtimeMs: number };
}

export class OpsService {
  constructor(private readonly deps: OpsServiceDeps) {}
  async collectStatus(): Promise<OpsStatus>;
}
```

- 测试用 `new OpsService({ ...defaults, ...over })` 注入；生产只在 `AdminModule` 的 `useFactory` 里装配。

- [ ] **Step 1: 写失败测试**

```ts
// apps/api/src/modules/admin/ops/ops.service.spec.ts
import { describe, it, expect, vi } from 'vitest';
import { OpsService, OPS_ERROR } from './ops.service';

const CRON_HEALTH = '*/5 * * * * cd /home/ubuntu/flowweb && /usr/bin/node scripts/check-collab-health.mjs >> .data/collab-health.log 2>&1';
const CRON_DUMP = '17 3 * * * cd /home/ubuntu/flowweb && PATH=/usr/bin:/bin /usr/bin/bash scripts/pg-dump-daily.sh >> .data/pg-dump-daily.log 2>&1';
const CRON_BASE = '47 3 * * * cd /home/ubuntu/flowweb && PATH=/usr/bin:/bin /usr/bin/bash scripts/pg-basebackup-daily.sh >> .data/pg-basebackup-daily.log 2>&1';

function defaults(over: Record<string, unknown> = {}) {
  return {
    prisma: {} as any,
    root: '/repo',
    backupDir: '/backups',
    now: () => 1_000_000_000_000,
    execFileFn: vi.fn((cmd: string) => {
      if (cmd === 'df') return { stdout: 'Use%\n 42%\n' };            // GNU 表头形态
      if (cmd === 'systemctl') return { stdout: 'ActiveState=active\nMemoryMax=2306867200\n' };
      if (cmd === 'crontab') return { stdout: `${CRON_HEALTH}\n${CRON_DUMP}\n${CRON_BASE}\n` };
      if (cmd === '/usr/bin/psql') return { stdout: 'on|300|/bin/true on|3|1700000000000\n' };
      throw Object.assign(new Error(`unexpected ${cmd}`), { code: 'ENOENT' });
    }),
    readFileFn: vi.fn(() => JSON.stringify({ trafficTier: 'dev-test' })),
    readdirFn: vi.fn(() => [
      { name: 'daily-20261201.dump', isDirectory: () => false, mtimeMs: 900_000_000_000 },
      { name: 'base-20261201', isDirectory: () => true, mtimeMs: 950_000_000_000 },
      { name: 'daily-20261201.dump.tmp', isDirectory: () => false, mtimeMs: 999_000_000_000 },
    ]),
    realpathFn: vi.fn((p: string) => p),
    statFn: vi.fn(() => ({ mtimeMs: 999_999_000_000 })),   // 心跳 1s 前
    ...over,
  } as any;
}

describe('OpsService.collectStatus', () => {
  it('七块全成功：解析值与缺省语义正确', async () => {
    const s = await new OpsService(defaults()).collectStatus();
    expect(s.disk).toEqual({ ok: true, value: { usedPct: 42 } });
    expect(s.process).toEqual({ ok: true, value: { activeState: 'active', memoryMax: '2306867200' } });
    expect(s.archive).toEqual({ ok: true, value: { archiveMode: 'on', archiveTimeoutS: 300, archiveCommand: '/bin/true on', failedCount: 3, lastArchivedAtMs: 1_700_000_000_000 } });
    expect(s.backups).toEqual({ ok: true, value: { dailyMaxMtimeMs: 900_000_000_000, baseMaxMtimeMs: 950_000_000_000 } });
    expect(s.health).toEqual({ ok: true, value: { mtimeMs: 999_999_000_000, ageSeconds: 1 } });
    expect(s.cron).toEqual({ ok: true, value: { health: true, dump: true, base: true } });
    expect(s.charter).toEqual({ ok: true, value: { trafficTier: 'dev-test' } });
  });

  it('df 只喂 42% 时取最后一行仍得 42；非整数才是解析失败', async () => {
    const s = await new OpsService(defaults({ execFileFn: vi.fn((c: string) => (c === 'df' ? { stdout: '42%\n' } : c === 'systemctl' ? { stdout: 'ActiveState=active\nMemoryMax=1\n' } : { stdout: `${CRON_HEALTH}\n` })) })).collectStatus();
    expect(s.disk).toEqual({ ok: true, value: { usedPct: 42 } });
    const bad = await new OpsService(defaults({ execFileFn: vi.fn((c: string) => (c === 'df' ? { stdout: 'Use%\nabc\n' } : { stdout: '' })) })).collectStatus();
    expect(bad.disk).toEqual({ ok: false, error: OPS_ERROR.parse });
  });

  it('单块失败只标该块，文案是固定三句之一（不回传 error.message）', async () => {
    const s = await new OpsService(defaults({
      execFileFn: vi.fn((cmd: string) => {
        if (cmd === 'systemctl') throw Object.assign(new Error('systemctl: command not found'), { code: 'ENOENT' });
        if (cmd === 'df') throw new Error('password authentication failed for user "flowweb_backup"');
        if (cmd === 'crontab') return { stdout: `${CRON_HEALTH}\n` };
        if (cmd === '/usr/bin/psql') throw new Error('psql: error: connection failed');
        return { stdout: '' };
      }),
    })).collectStatus();
    expect(s.process).toEqual({ ok: false, error: OPS_ERROR.envMissing });
    expect(s.disk).toEqual({ ok: false, error: OPS_ERROR.failed });
    expect(s.archive).toEqual({ ok: false, error: OPS_ERROR.failed });
    expect(JSON.stringify(s)).not.toContain('password');
    expect(JSON.stringify(s)).not.toContain('command not found');
    expect(s.cron.ok).toBe(true);
  });

  it('archive 列数不是 5 是解析失败；NULL 末列折 null', async () => {
    const three = await new OpsService(defaults({ execFileFn: vi.fn((c: string) => (c === '/usr/bin/psql' ? { stdout: 'on|3|1700\n' } : { stdout: '' })) })).collectStatus();
    expect(three.archive).toEqual({ ok: false, error: OPS_ERROR.parse });
    const nullLast = await new OpsService(defaults({ execFileFn: vi.fn((c: string) => (c === '/usr/bin/psql' ? { stdout: 'on|300|cmd on|0|\n' } : { stdout: '' })) })).collectStatus();
    expect(nullLast.archive).toEqual({ ok: true, value: { archiveMode: 'on', archiveTimeoutS: 300, archiveCommand: 'cmd on', failedCount: 0, lastArchivedAtMs: null } });
  });

  it('cron 整行全等：注释行不算已安装；空表是 ok:true 三 false', async () => {
    const commented = await new OpsService(defaults({ execFileFn: vi.fn((c: string) => (c === 'crontab' ? { stdout: `# ${CRON_HEALTH}\n${CRON_DUMP}\n` } : { stdout: '' })) })).collectStatus();
    expect(commented.cron).toEqual({ ok: true, value: { health: false, dump: true, base: false } });
    const empty = await new OpsService(defaults({ execFileFn: vi.fn((c: string) => (c === 'crontab' ? { stdout: '', status: 1 } : { stdout: '' })) })).collectStatus();
    expect(empty.cron).toEqual({ ok: true, value: { health: false, dump: false, base: false } });
    const enoent = await new OpsService(defaults({ execFileFn: vi.fn((c: string) => { if (c === 'crontab') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return { stdout: '' }; }) })).collectStatus();
    expect(enoent.cron).toEqual({ ok: false, error: OPS_ERROR.envMissing });
  });

  it('备份：base- 目录也算；daily 必须 .dump 结尾；无匹配 null；目录不可读才是失败', async () => {
    const s = await new OpsService(defaults()).collectStatus();
    expect(s.backups).toEqual({ ok: true, value: { dailyMaxMtimeMs: 900_000_000_000, baseMaxMtimeMs: 950_000_000_000 } });   // 跳过 .tmp
    const none = await new OpsService(defaults({ readdirFn: vi.fn(() => []) })).collectStatus();
    expect(none.backups).toEqual({ ok: true, value: { dailyMaxMtimeMs: null, baseMaxMtimeMs: null } });
    const unreadable = await new OpsService(defaults({ readdirFn: vi.fn(() => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); }) })).collectStatus();
    expect(unreadable.backups).toEqual({ ok: false, error: OPS_ERROR.failed });
  });

  it('心跳用 mtime：statFn 抛 ENOENT 是「这台环境没有」，不做内容解析', async () => {
    const s = await new OpsService(defaults({ statFn: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }) })).collectStatus();
    expect(s.health).toEqual({ ok: false, error: OPS_ERROR.envMissing });
    const svc = new OpsService(defaults());
    await svc.collectStatus();
    expect((svc as any).deps.readFileFn).not.toHaveBeenCalledWith(expect.stringContaining('heartbeat'));
  });

  it('charter 读 trafficTier；文件缺失/JSON 坏分别是「这台环境没有」/解析失败', async () => {
    const missing = await new OpsService(defaults({ readFileFn: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }) })).collectStatus();
    expect(missing.charter).toEqual({ ok: false, error: OPS_ERROR.envMissing });
    const broken = await new OpsService(defaults({ readFileFn: vi.fn(() => '{not json') })).collectStatus();
    expect(broken.charter).toEqual({ ok: false, error: OPS_ERROR.parse });
  });

  it('成功路径 JSON 不含敏感键名', async () => {
    const text = JSON.stringify(await new OpsService(defaults()).collectStatus());
    for (const bad of ['password', 'DATABASE_URL', 'REDIS_URL', 'pgpass', 'SECRET']) expect(text).not.toContain(bad);
  });
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: FAIL with `Cannot find module './ops.service'`

- [ ] **Step 3: 实现 `ops.service.ts`**

实现要点（每条被上面断言钉死）：

1. **失败折文案的唯一入口**：

```ts
function probe<T>(fn: () => T, parseError?: (e: unknown) => boolean): OpsProbe<T> {
  try { return { ok: true, value: fn() }; }
  catch (e) {
    const code = (e as { code?: string })?.code;
    if (code === 'ENOENT') return { ok: false, error: OPS_ERROR.envMissing };
    if (parseError?.(e)) return { ok: false, error: OPS_ERROR.parse };
    return { ok: false, error: OPS_ERROR.failed };
  }
}
```

解析失败用 `throw new Error(OPS_PARSE)` 哨兵 + `parseError: (e) => e.message === OPS_PARSE`；**绝不下发 `e.message`**。

2. `disk`：`execFileFn('df', ['--output=pcent', '/'])`，`stdout.split('\n').map(trim).filter(Boolean).at(-1)` → 去 `%` → `Number`；`!Number.isInteger` 抛解析哨兵。
3. `process`：`systemctl show flowweb-pm2 -p ActiveState -p MemoryMax`，按 `键=值` 解析两行；缺行抛解析哨兵。
4. `cron`：`execFileFn('crontab', ['-l'])`；`status === 1 && stdout.trim() === ''` → 空表成功；否则三个 `stdout.split('\n').map(trim)` 里**整行 `===` 比对**三条常量。`crontab` 命令本身 ENOENT → 该块 envMissing。
5. `archive`：看板自己的五列 SQL（spec §3.1 那段原文），`-tA -F '|'`；`split('|')` 长度 ≠ 5 抛解析哨兵；末列空串 → `null`；`archiveTimeoutS` 用 `Number` 且 `isInteger`。
6. `backups`：`readdirFn(backupDir)`；`daily-` 前缀 + `.dump` 结尾、`base-` 只前缀；取最大 `mtimeMs`；无匹配 `null`。
7. `health`：`statFn(path.join(root, '.data/collab-health-heartbeat.txt'))`，`ageSeconds = Math.floor((now() - mtimeMs) / 1000)`。**不读文件内容。**
8. `charter`：`readFileFn(path.join(root, 'scripts/production-charter.json'))` → `JSON.parse` → `trafficTier` 必须是字符串，否则解析哨兵。
9. `collectStatus` 七块各自调用 `probe(...)`，互不影响。

- [ ] **Step 4: 跑测试确认绿**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: PASS（9 tests）

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/admin/ops/ops.service.ts apps/api/src/modules/admin/ops/ops.service.spec.ts
git commit -m "feat(admin-ops): 状态七块采集与三句失败文案（cron 整行全等/df 末行/心跳 mtime/归档五列）"
```

---

### Task 2: 日志名字判定 + realpath + 尾读

**Files:**
- Modify: `apps/api/src/modules/admin/ops/ops.service.ts`
- Modify: `apps/api/src/modules/admin/ops/ops.service.spec.ts`

**Interfaces:**
- Produces:

```ts
export const OPS_LOG_FILES = { 'collab-health': '.data/collab-health.log', 'pg-dump': '.data/pg-dump-daily.log', 'pg-basebackup': '.data/pg-basebackup-daily.log' } as const;
export type OpsLogName = keyof typeof OPS_LOG_FILES;
export interface OpsLogResult { name: OpsLogName; content: string; missing: boolean; truncated: boolean }
// readLog(name: string): Promise<OpsLogResult>——非法名/逃逸抛 BadRequestException
```

- [ ] **Step 1: 写失败测试**

```ts
it('readLog：白名单外的 name 在任何 fs 调用之前 400', async () => {
  const readFileFn = vi.fn(() => 'SHOULD NOT READ');
  const realpathFn = vi.fn((p: string) => p);
  const svc = new OpsService(defaults({ readFileFn, realpathFn }));
  for (const bad of ['../.env', '/etc/passwd', 'unknown', '../../apps/api/.env', '']) {
    await expect(svc.readLog(bad)).rejects.toThrow('未知日志');
  }
  expect(readFileFn).not.toHaveBeenCalled();
  expect(realpathFn).not.toHaveBeenCalled();
});

it('readLog：词法逃逸（../ 拼出 .data 之外）在 realpath 之前 400', async () => {
  const realpathFn = vi.fn((p: string) => p);
  const svc = new OpsService(defaults({ root: '/repo', realpathFn, readFileFn: vi.fn(() => 'x') }));
  await expect(svc.readLog('../../etc/passwd')).rejects.toThrow('未知日志');   // 不在白名单
});

it('readLog：realpath 逃出 .data 时 400「日志路径逃逸」，不读文件', async () => {
  const readFileFn = vi.fn(() => 'x');
  const svc = new OpsService(defaults({ realpathFn: vi.fn((p: string) => (p.endsWith('.log') ? '/etc/passwd' : p)), readFileFn }));
  await expect(svc.readLog('pg-dump')).rejects.toThrow('日志路径逃逸');
  expect(readFileFn).not.toHaveBeenCalled();
});

it('readLog：文件或 .data ENOENT → 空串 + missing:true', async () => {
  const svc = new OpsService(defaults({ realpathFn: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }) }));
  await expect(svc.readLog('collab-health')).resolves.toEqual({ name: 'collab-health', content: '', missing: true, truncated: false });
});

it('readLog：尾读窗口 256KB + 末 500 行；先丢窗口开头的半行', async () => {
  // 800 行，每行 400 字节 ≈ 320KB > 256KB —— readFileFn 收到的 tailBytes 必须是 262144
  const line = 'x'.repeat(399);
  const big = Array.from({ length: 800 }, (_, i) => `${line}${i % 10}`).join('\n');
  const readFileFn = vi.fn((_p: string, opts?: { tailBytes?: number }) => {
    expect(opts?.tailBytes).toBe(262144);
    const bytes = Buffer.from(big, 'utf8');
    let tail = bytes.subarray(Math.max(0, bytes.length - 262144)).toString('utf8');
    const nl = tail.indexOf('\n');
    if (nl >= 0) tail = tail.slice(nl + 1);   // 半行丢弃
    return tail;
  });
  const svc = new OpsService(defaults({ readFileFn }));
  const r = await svc.readLog('pg-dump');
  const lines = r.content.split('\n');
  expect(lines.length).toBeLessThanOrEqual(500);
  expect(lines.at(-1)).toMatch(/799$/);
  expect(r.missing).toBe(false);
  expect(r.truncated).toBe(true);
  expect(Buffer.byteLength(r.content, 'utf8')).toBeLessThanOrEqual(262144);
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: FAIL（`readLog is not a function`）

- [ ] **Step 3: 实现**

1. `Object.prototype.hasOwnProperty.call(OPS_LOG_FILES, name)` 不过 → `BadRequestException('未知日志')`，**在 `realpathFn`/`readFileFn` 之前**。
2. 词法：`const rel = OPS_LOG_FILES[name]`；`const lexical = path.resolve(root, rel)`；必须 `lexical.startsWith(path.resolve(root, '.data') + path.sep)`——否则 400（防御性，白名单已保证）。
3. `realpathFn(lexical)`，并把 `realpathFn(path.resolve(root, '.data'))` 作为基准：`resolved.startsWith(realDataDir + path.sep) && path.basename(resolved) === path.basename(rel)`，否则 400「日志路径逃逸」。`realpath` 抛 ENOENT → missing 返回。
4. `readFileFn(resolved, { tailBytes: 262144 })`（**生产实现内部用 `openSync`+`fstatSync`+`readSync` 只读尾部，不是 `readFileSync` 整文件**）。
5. 半行丢弃：首个 `\n` 之后开始。取最后 500 行；若仍 > 256KB，从头部继续丢。`truncated = 原文件字节数 > 实际返回字节数`（用 `statFn.size` 或 readFileFn 返回 `truncated` 标记——二者取一，测试钉 `readFileFn` 的 `tailBytes` 入参 + 输出 `truncated: true`）。

- [ ] **Step 4: 跑测试确认绿**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: PASS（14 tests）

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/admin/ops/ops.service.ts apps/api/src/modules/admin/ops/ops.service.spec.ts
git commit -m "feat(admin-ops): 日志名字先判+realpath 逃逸防线+尾读 256KB/末 500 行（禁整文件读）"
```

---

### Task 3: `ALERT_SMS_TO` 读写（单条 SELECT、服务端校验）

**Files:**
- Modify: `apps/api/src/modules/admin/ops/ops.service.ts`
- Modify: `apps/api/src/modules/admin/ops/ops.service.spec.ts`

**Interfaces:**
- Produces:

```ts
export const OPS_WRITABLE_SETTING_KEY = 'ALERT_SMS_TO' as const;
export const ALERT_SMS_TO_RE = /^\+?[0-9]{6,20}$/;
// readAlertSmsTo(): Promise<{ value: string; updatedAt: string | null }>
// writeAlertSmsTo(body: unknown): Promise<{ value: string; updatedAt: string }>
```

- [ ] **Step 1: 写失败测试**

```ts
it('readAlertSmsTo：无行返回空串 + updatedAt null', async () => {
  const prisma = { systemSetting: { findUnique: vi.fn().mockResolvedValue(null) } };
  await expect(new OpsService(defaults({ prisma })).readAlertSmsTo()).resolves.toEqual({ value: '', updatedAt: null });
});

it('writeAlertSmsTo：合法号码 upsert 一次并返回 ISO 时间', async () => {
  const updatedAt = new Date('2026-12-01T00:00:00.000Z');
  const prisma = { systemSetting: { upsert: vi.fn().mockResolvedValue({ key: 'ALERT_SMS_TO', value: '+8613800000000', updatedAt }) } };
  const r = await new OpsService(defaults({ prisma })).writeAlertSmsTo({ key: 'ALERT_SMS_TO', value: '+8613800000000' });
  expect(r).toEqual({ value: '+8613800000000', updatedAt: '2026-12-01T00:00:00.000Z' });
  expect(prisma.systemSetting.upsert).toHaveBeenCalledWith({ where: { key: 'ALERT_SMS_TO' }, create: { key: 'ALERT_SMS_TO', value: '+8613800000000' }, update: { value: '+8613800000000' } });
});

it('writeAlertSmsTo：非法键/值/缺 value 全部在 Prisma 之前 400', async () => {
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
  ];
  for (const b of bad) await expect(svc.writeAlertSmsTo(b)).rejects.toThrow();
  expect(prisma.systemSetting.upsert).not.toHaveBeenCalled();
});

it('writeAlertSmsTo：空串合法（停发）', async () => {
  const prisma = { systemSetting: { upsert: vi.fn().mockResolvedValue({ key: 'ALERT_SMS_TO', value: '', updatedAt: new Date('2026-12-01T00:00:00Z') }) } };
  await expect(new OpsService(defaults({ prisma })).writeAlertSmsTo({ key: 'ALERT_SMS_TO', value: '' })).resolves.toMatchObject({ value: '' });
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: FAIL（方法未定义）

- [ ] **Step 3: 实现**

- `readAlertSmsTo`：`deps.prisma.systemSetting.findUnique({ where: { key: OPS_WRITABLE_SETTING_KEY } })`；无行 → `{ value: '', updatedAt: null }`；有行 → `{ value: row.value, updatedAt: row.updatedAt.toISOString() }`。
- `writeAlertSmsTo(body: unknown)`：类型收窄 `isRecord(body)`；`body.key === OPS_WRITABLE_SETTING_KEY` 否则 400「未知设置键」；`typeof body.value === 'string'` 且（`'' === body.value || ALERT_SMS_TO_RE.test(body.value)`）否则 400「号码格式不合法」。两处校验都在 Prisma 之前。upsert 后返回 ISO。
- **`ALERT_SMS_TO` 不加入 `SettingsService.GROUP_KEYS.sms`。**

- [ ] **Step 4: 跑测试确认绿**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: PASS（18 tests）

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/admin/ops/ops.service.ts apps/api/src/modules/admin/ops/ops.service.spec.ts
git commit -m "feat(admin-ops): ALERT_SMS_TO 读/写单键（值域校验全在 Prisma 之前，不进 SettingsService sms 分组）"
```

---

### Task 4: 控制器四端点 + 鉴权 metadata 测试 + 模块装配

**Files:**
- Create: `apps/api/src/modules/admin/ops/ops.controller.ts`
- Create: `apps/api/src/modules/admin/ops/ops.controller.spec.ts`
- Modify: `apps/api/src/modules/admin/admin.module.ts`

**Interfaces:**
- Produces:

```ts
@Controller('api/admin/ops')
export class OpsController {
  @Get('status') status();
  @Get('logs') logs(@Query('name') name: string);
  @Get('settings') getSettings();
  @Put('settings') putSettings(@Body() body: { key?: string; value?: string });
}
```

- [ ] **Step 1: 写失败测试（照 pricing-coverage 形态）**

```ts
import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { AdminGuard } from '../../../auth/admin.guard';
import { OpsController } from './ops.controller';

const ctx = (path: string | undefined, user: any) => ({ getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ path, user }) }) }) as any;

it('路由 metadata：@Controller("api/admin/ops") + 四方法', () => {
  expect(Reflect.getMetadata(PATH_METADATA, OpsController)).toBe('api/admin/ops');
  expect(Reflect.getMetadata(PATH_METADATA, OpsController.prototype.status)).toBe('status');
  expect(Reflect.getMetadata(METHOD_METADATA, OpsController.prototype.status)).toBe(RequestMethod.GET);
  expect(Reflect.getMetadata(PATH_METADATA, OpsController.prototype.logs)).toBe('logs');
  expect(Reflect.getMetadata(METHOD_METADATA, OpsController.prototype.logs)).toBe(RequestMethod.GET);
  expect(Reflect.getMetadata(PATH_METADATA, OpsController.prototype.getSettings)).toBe('settings');
  expect(Reflect.getMetadata(METHOD_METADATA, OpsController.prototype.getSettings)).toBe(RequestMethod.GET);
  expect(Reflect.getMetadata(PATH_METADATA, OpsController.prototype.putSettings)).toBe('settings');
  expect(Reflect.getMetadata(METHOD_METADATA, OpsController.prototype.putSettings)).toBe(RequestMethod.PUT);
});

it('AdminGuard 三路径三档：未登录 401、USER/OWNER 403、ADMIN 放行', async () => {
  const guard = new AdminGuard();
  for (const p of ['/api/admin/ops/status', '/api/admin/ops/logs', '/api/admin/ops/settings']) {
    await expect(guard.canActivate(ctx(p, undefined))).rejects.toThrow();
    await expect(guard.canActivate(ctx(p, { role: 'USER' }))).rejects.toThrow('需要管理员权限');
    await expect(guard.canActivate(ctx(p, { role: 'OWNER' }))).rejects.toThrow('需要管理员权限');
    await expect(guard.canActivate(ctx(p, { role: 'ADMIN' }))).resolves.toBe(true);
  }
});

it('控制器只透传，不吞错', async () => {
  const service = { collectStatus: vi.fn().mockResolvedValue({}), readLog: vi.fn().mockRejectedValue(new BadRequestException('未知日志')), readAlertSmsTo: vi.fn(), writeAlertSmsTo: vi.fn() };
  const c = new OpsController(service as any);
  await c.status();
  await expect(c.logs('../.env')).rejects.toThrow('未知日志');
  expect(service.readLog).toHaveBeenCalledWith('../.env');
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.controller.spec.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现控制器 + 工厂装配**

控制器：四个 handler 直接 `return this.service.xxx()`，不加守卫、不加 `@NoTransform`。

`admin.module.ts`：`controllers` 加 `OpsController`；`providers` 加：

```ts
{
  provide: OpsService,
  inject: [PrismaService],
  useFactory: (prisma: PrismaService) => new OpsService({
    prisma,
    root: process.env.FLOWWEB_ROOT ?? path.resolve(__dirname, '../../../../..'),
    backupDir: process.env.COLLAB_HEALTH_BACKUP_DIR ?? '/home/ubuntu/backups',
    now: () => Date.now(),
    execFileFn: (cmd, args) => {
      const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 5_000, env: {
        ...process.env,
        PGHOST: process.env.PGHOST ?? '127.0.0.1',
        PGPORT: process.env.PGPORT ?? '5432',
        PGDATABASE: process.env.PGDATABASE ?? 'flowweb',
        PGUSER: process.env.PGUSER ?? 'flowweb_backup',
      } });
      if (r.error) throw r.error;
      return { stdout: r.stdout ?? '', status: r.status };
    },
    readFileFn: readTail,          // 见 Step 3 说明：只读尾部
    readdirFn: (p) => readdirSync(p, { withFileTypes: true }).map((d) => ({ name: d.name, isDirectory: () => d.isDirectory(), mtimeMs: statSync(path.join(p, d.name)).mtimeMs })),
    realpathFn: (p) => realpathSync(p),
    statFn: (p) => statSync(p),
  }),
}
```

`readTail` 是 `ops.service.ts` 导出的生产实现（`openSync`+`fstatSync`+`readSync`，`opts.tailBytes`）；**不要用 `readFileSync`**。

- [ ] **Step 4: 跑测试 + DI 冒烟**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.controller.spec.ts`
Expected: PASS（3 tests）

Run: `pnpm --filter @flowweb/api exec vitest run src/di-smoke.int.spec.ts`
Expected: PASS 或全 skip（`AdminModule compile` 会实例化新控制器）

**本步之后 `check-collab-census` ㉒ 与 `check-spec-consistency` 会红**（六个 env 读点未登记、y0b0 围栏缺六键）——**不在本任务修**，Task 5 专门处理；不要中间跑 `pnpm verify` 并因此回退接线。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/admin/ops/ops.controller.ts apps/api/src/modules/admin/ops/ops.controller.spec.ts apps/api/src/modules/admin/admin.module.ts
git commit -m "feat(admin-ops): 四端点控制器 + useFactory 装配（唯一 env 读点，psql 保 HOME，API 超时 5s）"
```

---

### Task 5: 六个 env 键过两道门（schema + y0b0 围栏 + census）

**Files:**
- Modify: `apps/api/src/config/env.ts`
- Modify: `docs/superpowers/specs/2026-10-08-y0b-funds-and-access-design.md`
- Modify: `scripts/check-collab-census.mjs`

**Interfaces:**
- Produces: `envSchema` 增六键；`y0b0:env-keys` 围栏字母序含六键；`ENV_READ_WHITELIST['apps/api/src/modules/admin/admin.module.ts'] = { FLOWWEB_ROOT: 1, COLLAB_HEALTH_BACKUP_DIR: 1, PGHOST: 1, PGPORT: 1, PGDATABASE: 1, PGUSER: 1 }`

- [ ] **Step 1: 写失败测试（spec 一致性门先红）**

先只改 `env.ts` 加六键（不动 y0b0 围栏），跑：

Run: `node scripts/check-spec-consistency.mjs`
Expected: FAIL，`env 键未进 spec §10 块: COLLAB_HEALTH_BACKUP_DIR, FLOWWEB_ROOT, PGDATABASE, PGHOST, PGPORT, PGUSER`

Run: `node scripts/check-collab-census.mjs`
Expected: FAIL，㉒ 报 `admin.module.ts` 六键各一次

- [ ] **Step 2: 确认红相**

上一步输出原文进 commit 说明。

- [ ] **Step 3: 三处一起改**

1. `env.ts` schema（`SENTRY_DSN` 同段，字母序无关紧要，但六键相邻）：

```ts
FLOWWEB_ROOT: z.string().optional(),              // 运维看板：日志根（缺省 __dirname 上溯五层）
COLLAB_HEALTH_BACKUP_DIR: z.string().optional(),  // 运维看板：备份目录（缺省 /home/ubuntu/backups）
PGHOST: z.string().optional(),                    // 运维看板：psql 只读连接（缺省 127.0.0.1）
PGPORT: z.string().optional(),                    // 缺省 5432
PGDATABASE: z.string().optional(),                // 缺省 flowweb
PGUSER: z.string().optional(),                    // 缺省 flowweb_backup
```

2. `2026-10-08-y0b-funds-and-access-design.md` 的 `<!-- y0b0:env-keys -->` 围栏**按字母序**插入六项。实测当前块 93 键，插入后 99 键，插点是：

   - `COLLAB_HEALTH_BACKUP_DIR` → 在 `- COLLAB_FAKE_AI`（:913）与 `- COLLAB_HEAP_PRESSURE_RATIO`（:914）之间；
   - `FLOWWEB_ROOT` → 在 `- EXEC_SYNC_HARD_CAP` 与 `- MEDIA_X_ACCEL_PREFIX` 之间；
   - `PGDATABASE`、`PGHOST`、`PGPORT`、`PGUSER` → 在 `- PORT` 与 `- PROMETHEUS_TOKEN` 之间（字母序 `PGDATABASE` < `PGHOST` < `PGPORT` < `PGUSER` < `PROMETHEUS_TOKEN`）。

   围栏下面补一行 `<!-- admin-ops 键同步（93→99）：六键进 envSchema（运维看板日志根/备份目录/psql 只读连接四键） -->` 形式的补记。

3. `scripts/check-collab-census.mjs` 的 `ENV_READ_WHITELIST` 加：

```ts
'apps/api/src/modules/admin/admin.module.ts': {   // 管理后台运维看板：OpsService useFactory 装配期读（六键各一次；...process.env 整对象展开不计键）
  FLOWWEB_ROOT: 1, COLLAB_HEALTH_BACKUP_DIR: 1, PGHOST: 1, PGPORT: 1, PGDATABASE: 1, PGUSER: 1,
},
```

- [ ] **Step 4: 跑门禁确认绿**

Run: `node scripts/check-spec-consistency.mjs`
Expected: `check-spec-consistency OK: … env-keys N 键 ≡ spec`

Run: `node scripts/check-collab-census.mjs`
Expected: PASS，㉒ 计数一致

Run: `node scripts/check-ecosystem.mjs`
Expected: OK（六键不进 ecosystem env 块）

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/config/env.ts docs/superpowers/specs/2026-10-08-y0b-funds-and-access-design.md scripts/check-collab-census.mjs
git commit -m "feat(admin-ops): 六 env 键过两道门（env.ts schema + y0b0 围栏字母序 + census ㉒ 各一次）"
```

---

### Task 6: 巡检脚本收件号改读 `SystemSetting`

**Files:**
- Modify: `scripts/check-collab-health.mjs`
- Modify: `scripts/check-collab-health.test.mjs`

**Interfaces:**
- Produces: `export function readAlertSmsToFromDb(runPsql = defaultPsql): string | null`；`makeSmsSender(env, reqFromApi, alertTo)`

- [ ] **Step 1: 写失败测试**

```ts
test('收件号读 SystemSetting：库有号码→sender 用它；空/空白/失败→null 不构造 SDK', () => {
  expect(readAlertSmsToFromDb(() => '13800000000\n')).toBe('13800000000');
  expect(readAlertSmsToFromDb(() => '\n')).toBeNull();
  expect(readAlertSmsToFromDb(() => '   \n')).toBeNull();
  expect(readAlertSmsToFromDb(() => { throw new Error('psql: password authentication failed'); })).toBeNull();
  const req = () => ({ sms: { v20210111: { Client: class { constructor() {} SendSms = async () => ({ SendStatusSet: [{ Code: 'Ok' }] }); } } } });
  const env = { TENCENT_SMS_SECRET_ID: 'a', TENCENT_SMS_SECRET_KEY: 'b', TENCENT_SMS_SDK_APP_ID: 'c', TENCENT_SMS_SIGN_NAME: 'd' };
  expect(makeSmsSender(env, req, null)).toBeNull();
  expect(makeSmsSender(env, req, '13800000000')).not.toBeNull();
});

test('psql helper 继承现有环境（HOME 在，~/.pgpass 才找得到）并补四个缺省', () => {
  const calls = [];
  const runPsql = makePsqlRunner({ execFileFn: (cmd, args, opts) => { calls.push({ cmd, args, env: opts.env, timeout: opts.timeout }); return 'ok'; } });
  runPsql("SELECT value FROM \"SystemSetting\" WHERE key = 'ALERT_SMS_TO'");
  expect(calls[0].cmd).toBe('/usr/bin/psql');
  expect(calls[0].args).toEqual(['-tA', '-c', "SELECT value FROM \"SystemSetting\" WHERE key = 'ALERT_SMS_TO'"]);
  expect(calls[0].env.HOME).toBe(process.env.HOME);        // 继承面
  expect(calls[0].env.PGHOST).toBe(process.env.PGHOST ?? '127.0.0.1');
  expect(calls[0].env.PGUSER).toBe(process.env.PGUSER ?? 'flowweb_backup');
  expect(calls[0].timeout).toBe(10_000);
});

test('源码断言：除 helper 两处外无 env.ALERT_SMS_TO / process.env.ALERT_SMS_TO；ENV_KEYS 不含该键', () => {
  const src = readFileSync(path.join(ROOT, 'scripts/check-collab-health.mjs'), 'utf8');
  assert.ok(!/env\.ALERT_SMS_TO|process\.env\.ALERT_SMS_TO/.test(src), '收件号唯一来源=SystemSetting 表（注释里也不留）');
  assert.match(src, /SystemSetting 表无号码/, '头注口径');
});

test('runbook：号码在运维看板写入；.env 与 ALERT_SMS_TO 不得同行', () => {
  const rb = readFileSync(path.join(ROOT, 'docs/superpowers/collab-ops-runbook.md'), 'utf8');
  assert.match(rb, /SystemSetting|运维看板/, '新来源必须写进 runbook');
  for (const line of rb.split('\n')) {
    assert.ok(!(line.includes('.env') && line.includes('ALERT_SMS_TO')), `runbook 同行出现 .env 与 ALERT_SMS_TO：${line}`);
  }
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `node --test scripts/check-collab-health.test.mjs`
Expected: FAIL（`readAlertSmsToFromDb` / `makePsqlRunner` 未导出）

- [ ] **Step 3: 实现**

1. 抽出 `export function makePsqlRunner({ execFileFn = execFileSync } = {})`，返回 `(sql) => String(execFileFn('/usr/bin/psql', ['-tA', '-c', sql], { encoding: 'utf8', timeout: 10_000, env: { ...process.env, PGHOST: process.env.PGHOST ?? '127.0.0.1', PGPORT: process.env.PGPORT ?? '5432', PGDATABASE: process.env.PGDATABASE ?? 'flowweb', PGUSER: process.env.PGUSER ?? 'flowweb_backup' } })).trim()`。
2. 归档查询改用 `makePsqlRunner()` 产出的 runner，**SQL 四列原文不动**。
3. `readAlertSmsToFromDb(runPsql = makePsqlRunner())`：try 调用，返回 `trim()`；空 → `null`；catch → `null`。
4. `makeSmsSender(env, reqFromApi, alertTo)`：`if (!alertTo) return null;`；`PhoneNumberSet: [alertTo]`；**删掉 `env.ALERT_SMS_TO` 读取**。
5. `ENV_KEYS` 删 `'ALERT_SMS_TO'`。
6. 头注第 12 行改「SystemSetting 表无号码→SMS 跳过」。
7. `main`：`makeSmsSender(env, null, readAlertSmsToFromDb())`。
8. **注释里也不许出现 `process.env.ALERT_SMS_TO` / `env.ALERT_SMS_TO` 字面**（源码断言会红）。

- [ ] **Step 4: 跑测试确认绿**

Run: `node --test scripts/check-collab-health.test.mjs`
Expected: PASS（既有 48 + 新增 4）

- [ ] **Step 5: Commit**

```bash
git add scripts/check-collab-health.mjs scripts/check-collab-health.test.mjs
git commit -m "feat(ops): 巡检收件号改读 SystemSetting（psql helper 保 HOME，空/失败均不发短信）"
```

---

### Task 7: 前端 API 包装 + `OpsPage` 三块

**Files:**
- Modify: `apps/web/src/api/adminApi.ts`
- Create: `apps/web/src/pages/admin/pages/OpsPage.tsx`
- Test: `apps/web/src/pages/admin/pages/OpsPage.test.tsx`

**Interfaces:**
- Produces（`adminApi.ts`）：`OpsProbe<T>`/`OpsStatus`（与 api 侧同形，含 `charter`）/`OpsLogName`/`OpsLogResult`/`fetchOpsStatus`/`fetchOpsLog`/`fetchOpsSettings`/`saveOpsSettings(value: string)`

- [ ] **Step 1: 写失败测试**

```tsx
it('三块都渲染：状态七块、三个日志标签、收件号输入', async () => {
  render(<MemoryRouter><AntdApp><OpsPage /></AntdApp></MemoryRouter>);
  for (const t of ['巡检', '备份', '磁盘', '归档', '进程', 'cron', 'charter']) expect(await screen.findByText(t)).toBeTruthy();
  for (const t of ['巡检日志', 'dump 日志', 'base 备份日志']) expect(screen.getByText(t)).toBeTruthy();
  expect(screen.getByLabelText('收件号')).toBeTruthy();
});

it('保存只提交一个值 + 成功文案是「下一次巡检（最多 5 分钟）生效」', async () => {
  const user = userEvent.setup();
  render(<MemoryRouter><AntdApp><OpsPage /></AntdApp></MemoryRouter>);
  const input = await screen.findByLabelText('收件号');
  await user.clear(input);
  await user.type(input, '13900000000');
  await user.click(screen.getByText('保存'));
  const { saveOpsSettings } = await import('@/api/adminApi');
  await waitFor(() => expect(saveOpsSettings).toHaveBeenCalledWith('13900000000'));
  expect(vi.mocked(saveOpsSettings).mock.calls[0]).toHaveLength(1);
  expect(await screen.findByText(/下一次巡检（最多 5 分钟）生效/)).toBeTruthy();
  expect(screen.queryByText(/pm2 restart/)).toBeNull();
});

it('某块 ok:false 显示固定文案，其余块仍在', async () => {
  const { fetchOpsStatus } = await import('@/api/adminApi');
  vi.mocked(fetchOpsStatus).mockResolvedValueOnce(fixture({ disk: { ok: false, error: '这台环境没有' }, archive: { ok: false, error: '采集失败' } }));
  render(<MemoryRouter><AntdApp><OpsPage /></AntdApp></MemoryRouter>);
  expect(await screen.findByText('这台环境没有')).toBeTruthy();
  expect(screen.getByText('采集失败')).toBeTruthy();
  expect(screen.getByText('巡检')).toBeTruthy();
});

it('ageSeconds > 900 时「巡检」标红；≤900 不标', async () => {
  const { fetchOpsStatus } = await import('@/api/adminApi');
  vi.mocked(fetchOpsStatus).mockResolvedValueOnce(fixture({ health: { ok: true, value: { mtimeMs: 0, ageSeconds: 901 } } }));
  render(<MemoryRouter><AntdApp><OpsPage /></AntdApp></MemoryRouter>);
  const el = await screen.findByText('巡检');
  expect(el.className).toMatch(/red|danger|error/i);
});

it('非法号码前端拦截，不发请求', async () => {
  const user = userEvent.setup();
  render(<MemoryRouter><AntdApp><OpsPage /></AntdApp></MemoryRouter>);
  const input = await screen.findByLabelText('收件号');
  await user.clear(input);
  await user.type(input, 'abc');
  await user.click(screen.getByText('保存'));
  const { saveOpsSettings } = await import('@/api/adminApi');
  expect(saveOpsSettings).not.toHaveBeenCalled();
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `pnpm --filter @flowweb/web exec vitest run src/pages/admin/pages/OpsPage.test.tsx`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现**

`adminApi.ts`：四包装走 `apiFetch('/admin/ops/...')`；`saveOpsSettings` body 为 `JSON.stringify({ key: 'ALERT_SMS_TO', value })`。

`OpsPage.tsx`：
- `PageContainer` 标题「运维看板」。
- 七块状态卡：`ok ? 渲染值 : error`；`health.ageSeconds > 900` 时标题加 `className="text-red-500"`（或 antd `Typography.Text type="danger"`）。
- 只读配置区（§4 表）：`archive_mode`/`archive_timeout`/`archive_command`/三条 cron/`MemoryMax`/`trafficTier` 显示当前值 + 改道说明。
- `Tabs` 三个日志（`pre` 渲染），`missing` 显示「文件不存在」，`truncated` 显示「已截断（末尾 256KB）」。
- `Form` 一个 `Input`（`label="收件号"`）+ 保存；前端校验 `/^\+?[0-9]{6,20}$|^$/`，不合法 `message.error` 且不发请求；成功后 `message.success('下一次巡检（最多 5 分钟）生效')`。
- **不做轮询**（无 `setInterval`/`useEffect` 定时刷新）。

- [ ] **Step 4: 跑测试确认绿**

Run: `pnpm --filter @flowweb/web exec vitest run src/pages/admin/pages/OpsPage.test.tsx`
Expected: PASS（5 tests）

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/api/adminApi.ts apps/web/src/pages/admin/pages/OpsPage.tsx apps/web/src/pages/admin/pages/OpsPage.test.tsx
git commit -m "feat(admin-web): 运维看板页七块状态/三日志/收件号（成功文案=下一次巡检生效，无轮询）"
```

---

### Task 8: 侧栏与路由接线

**Files:**
- Modify: `apps/web/src/pages/admin/AdminLayout.tsx`
- Modify: `apps/web/src/router.tsx`
- Modify: `apps/web/src/pages/admin/AdminLayout.test.tsx`

- [ ] **Step 1: 写失败测试**

```tsx
it('侧栏含「运维看板」且指向 /admin/ops', async () => {
  render(<MemoryRouter initialEntries={['/admin/ops']}><AdminLayout /></MemoryRouter>);
  const link = await screen.findByRole('link', { name: /运维看板/ });
  expect(link.getAttribute('href')).toBe('/admin/ops');
});
```

- [ ] **Step 2: 跑测试确认红** — Run: `pnpm --filter @flowweb/web exec vitest run src/pages/admin/AdminLayout.test.tsx`；Expected: FAIL

- [ ] **Step 3: 接线** — 侧栏在「参数配置」后加 `{ path: '/admin/ops', name: '运维看板', icon: <DashboardOutlined /> }`；`router.tsx` 加 lazy import 与 `{ path: 'ops', element: <OpsPage /> }`。

- [ ] **Step 4: 跑测试确认绿** — Run: 同目录两文件；Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/pages/admin/AdminLayout.tsx apps/web/src/router.tsx apps/web/src/pages/admin/AdminLayout.test.tsx
git commit -m "feat(admin-web): 侧栏「运维看板」+ /admin/ops 路由"
```

---

### Task 9: runbook 三处改写

**Files:**
- Modify: `docs/superpowers/collab-ops-runbook.md`
- （文档断言已放 Task 6 的 `check-collab-health.test.mjs`，本任务只改文案）

- [ ] **Step 1: 改三处**

1. 第 227 行的 `.env` 新键清单：**删掉 `ALERT_SMS_TO`**，改为「收件号在运维看板写入 `SystemSetting`，巡检脚本只读该行」。
2. §6 SMS 段：`ALERT_SMS_TO 未设→SMS 跳过` 改为 `SystemSetting 无号码→SMS 跳过`。
3. 红⑦ SMS 实弹：①「`.env` `ALERT_SMS_TO`=测试号码」改为「运维看板页保存测试号码」；⑤「恢复 `ALERT_SMS_TO` 生产值」改为「在运维看板页恢复生产号码」。

`full-stack-backup.md` 现在没有这个键，不改；`2026-10-08` 那份历史 spec 不动（除 Task 5 的 env 围栏）。

- [ ] **Step 2: 跑断言确认绿**

Run: `node --test scripts/check-collab-health.test.mjs`
Expected: PASS（含 runbook 断言）

Run: `node scripts/doc-gate.mjs`
Expected: PASS；若报 `[canonical-drift]`，跑 `node scripts/doc-gate.mjs --write-canonical` 后复跑，commit 说明注明。

- [ ] **Step 3: Commit**

```bash
git add docs/superpowers/collab-ops-runbook.md
git commit -m "docs(ops): 收件号唯一写入点改运维看板/SystemSetting（runbook 三处同步）"
```

---

### Task 10: 出口验证（人工门）

- [ ] **Step 1: 全量门禁** — Run: `pnpm verify`；Expected: 全步 PASS。`bench-load-smoke`/`api-test-heavy` 若红先查 `gate-evidence/registered-flakes.md` 是否在册，安静重跑一次；仍红则停下报告。

- [ ] **Step 2: 定向汇总**

```bash
pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/
pnpm --filter @flowweb/web exec vitest run src/pages/admin/
node --test scripts/check-collab-health.test.mjs
node scripts/check-spec-consistency.mjs
node scripts/check-collab-census.mjs
```

- [ ] **Step 3: 真实页面冒烟** — 起 api+web，用平台 ADMIN 访问 `/admin/ops`：七块渲染（开发机上 disk/归档/进程/cron/charter 显示「这台环境没有」或实际值）、三日志可切换、保存测试号码后 GET 读回同值、成功文案正确。

- [ ] **Step 4: 报告** — 写出 verify 结论、定向用例数、页面可见性、GET 读回值。不放宽判据。

---

## Self-Review

**1. Spec coverage**

| spec 节 | 任务 |
|---|---|
| §2 路由/守卫/TransformInterceptor 裸对象 | Task 4（metadata+guard 断言）、Task 8 |
| §3.1 六块 + 失败三句 + df 末行 + cron 全等 + 归档五列 + 备份复用目录 + 心跳 mtime | Task 1 |
| §3.2 名字先判/词法/realpath/尾读 256KB/末 500 行/不轮询 | Task 2、Task 7 |
| §3.3 单键/值域/Prisma 前 400/不进 SettingsService/成功文案 | Task 3、Task 7 |
| §3.3 巡检单条 SELECT/空白 null/ENV_KEYS 删键/注释不留 | Task 6 |
| §4 只读配置 + 第七块 charter + 键集合断言 | Task 1（charter）、Task 7 |
| §5 psql 继承环境/超时两档/新键两道门/读点唯一 | Task 4、Task 5、Task 6 |
| §6 鉴权照 pricing-coverage、df 表头夹具、runbook 断言 | Task 4、Task 1、Task 6/9 |

**2. Step scan**：所有代码步给签名+断言；`probe` 与 `readTail` 是算法才给 body。无空步。

**3. Type consistency**：`OpsServiceDeps` 自 Task 1 固定（`prisma/root/backupDir/now/execFileFn/readFileFn/readdirFn/realpathFn/statFn`），Task 2/3 只加方法不改 deps；`OpsStatus` 含 `charter`，web 侧同形；`execFileFn` 返回 `{ stdout, status }` 两处一致。

**4. Review Focus coverage**：五条分别由 Task 6（HOME）、Task 1（两条 SQL）、Task 1（cron 全等）、Task 1（三句文案）、Task 2（尾读）承载。

**5. Proportion**：10 任务；比 spec 长主要是断言代码，无程序转录。
