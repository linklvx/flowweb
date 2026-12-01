# 管理后台运维看板 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 平台 `ADMIN` 在现有管理后台看这台单机的巡检/备份/归档/进程/cron/charter 状态、尾随三份运维日志，并改 P0 短信收件号。

**Architecture:** 新增一个只读为主的 API 模块（`apps/api/src/modules/admin/ops/`）挂在既有 `AdminGuard` 前缀下，采集走异步 `execFile` 与 `psql` 子进程；一个可写键 `ALERT_SMS_TO` 经 `SystemSetting` 表写入，并让 `scripts/check-collab-health.mjs` 改读该行。前端一页 `OpsPage.tsx` 三块（状态/日志/设置），侧栏与 `router.tsx` 各加一项。

**Tech Stack:** NestJS controller+service、antd ProLayout/ProTable（既有 admin 页模式）、vitest（api 单测 + web RTL）、node:test（巡检脚本）、`node:child_process.execFile`（API）/`execFileSync`（cron 脚本）。

**Spec:** `docs/superpowers/specs/2026-12-01-admin-ops-console-design.md`（v3）

## Global Constraints

- **API 侧采集一律异步 `execFile`**：`{ encoding: 'utf8', timeout: 5_000, maxBuffer: 1_048_576 }`。`CollabGateway` 与这个接口同进程，同步调用会停住事件循环、画布同步一起停。**巡检脚本是独立进程，维持 `execFileSync`、超时 10 秒**。
- `execFile` 回调：`err.code === 'ENOENT'` → reject `{ code: 'ENOENT' }`；超时（`killed` 或 `ETIMEDOUT`）→ reject 一个不带 stderr 的错误；其余情况一律 resolve `{ stdout, status }`（status 取数字退出码，没有则 0）。**`err.message` 与 stderr 不进 reject、不进返回值**。
- **非零退出码在解析之前判定**：`ENOENT` →「这台环境没有」；`status` 为 0/未给、随后列数或整数不对 →「采集结果无法解析」；其他非零码/超时/异常 →「采集失败」。唯一例外：`crontab` 的 `status === 1` 且 stdout 去空白为空 = 空表（`ok: true`，三布尔全 false）。
- **失败文案只有三句**，不回传 `error.message`、不回传 stderr。
- **psql 两侧同一组 argv**：`['-X', '-tA', '-F', '|', '-c', sql]`。`-X` 防 `~/.psqlrc` 改 `fieldsep`；`HOME` 仍保留（`.pgpass` 由 libpq 读，不受 `-X` 影响）。不加 `-1`。
- **psql 环境继承再补四缺省**：`{ ...process.env, PGHOST: blankToDefault(process.env.PGHOST, '127.0.0.1'), PGPORT: …, PGDATABASE: …, PGUSER: … }`。`blankToDefault` 把未设/空串/纯空白都折成缺省；`??` 留不住空串。
- 接口前缀 `/api/admin/ops/`；不在控制器上再挂守卫；控制器返回裸对象（`TransformInterceptor` 加壳）。
- 日志先判名字（非法即 400，任何 fs 之前）→ 词法路径在 `<root>/.data/` 且文件名等于白名单 → `realpath`（ENOENT → missing；逃逸 → 400）。**日志只读末尾 256KB**；**charter 整段读到（上限 1 MiB）**。
- `ALERT_SMS_TO` 值域：空串或 `/^\+?[0-9]{6,20}$/`；`typeof !== 'string'`、缺 `value`、其他键、`null`、数组，**任何 Prisma 调用之前 400**。
- 巡检脚本：一条 autocommit `SELECT`，不是事务；空串/空白/失败都 `null`；**`ENV_KEYS` 数组体与注释里都不许出现该键**。
- `ALERT_SMS_TO` 不进 `SettingsService` 的 `sms` 分组。
- 六个 env 键两道门：`env.ts` `z.string().optional()` + `2026-10-08-y0b-funds-and-access-design.md` 的 `<!-- y0b0:env-keys -->` 围栏（93→99 键）+ census ㉒ 各一次；读点只在 `admin.module.ts` 的 `useFactory`；不进 `ecosystem.config.cjs`。
- 不改 `apps/api/src/modules/collab/*`；不加告警通道；页面不执行 `systemctl stop`/`pg_switch_wal`/清队列/`--bits-only`；不加迁移；不做日志脱敏、不做新审计类型、不做状态轮询。

## Review Focus

1. **API 同步采集会卡住画布**：`CollabGateway` 在同一进程，`execFileSync`/`spawnSync` 最长停 20 秒。Task 1/4 用异步 `execFile`，服务里 `await`。
2. **非零退出码先于解析**：空 stdout 再 `split` 会把 psql 认证失败标成「采集结果无法解析」。Task 1 的 `probe` 先判 status，再解析。
3. **`-X` 与 `HOME` 同时要**：不带 `-X` 时 `~/.psqlrc` 可改 `fieldsep`；只传四个 `PG*` 时 `HOME` 丢了 `~/.pgpass` 找不到。两处都由 Task 6 的 argv/环境断言钉死。
4. **围栏插点字母序**：`PGDATABASE < PGHOST < PGPORT < PGUSER < PORT`（第二位 `G < O`），四键插在 `NODE_ENV` 与 `PORT` 之间；`check-spec-consistency` 只比集合不比顺序，插错也会绿。
5. **两种读法**：日志尾读 256KB（禁整读），`production-charter.json` 22778 字节必须整段读（上限 1 MiB）。`statFn` 要返回 `size`，否则 `truncated` 判不实。

---

## File Structure

| 文件 | 责任 |
|---|---|
| `apps/api/src/modules/admin/ops/ops.service.ts`（新建） | 七块异步采集、`readTail`/整读两模式、日志路径校验、`ALERT_SMS_TO` 读写 |
| `apps/api/src/modules/admin/ops/ops.controller.ts`（新建） | 四个端点 |
| `apps/api/src/modules/admin/ops/ops.service.spec.ts`（新建） | 失败三句、status 先判、df 表头、cron 全等、日志尾读/逃逸、设置校验、sms 分组 |
| `apps/api/src/modules/admin/ops/ops.controller.spec.ts`（新建） | decorator metadata + `AdminGuard` 三路径三档 |
| `apps/api/src/modules/admin/admin.module.ts`（改） | controller + `useFactory`（唯一 env 读点，异步 execFile） |
| `apps/api/src/config/env.ts`（改） | 六个可选字符串键 |
| `docs/superpowers/specs/2026-10-08-y0b-funds-and-access-design.md`（改） | `y0b0:env-keys` 围栏 93→99 |
| `scripts/check-collab-census.mjs`（改） | `ENV_READ_WHITELIST` 六键各一次 |
| `scripts/check-collab-health.mjs`（改） | psql helper（argv+`-X`+保留 HOME）、收件号改读表 |
| `scripts/check-collab-health.test.mjs`（改） | 三条新测试（48 既有 + 3） |
| `apps/web/src/api/adminApi.ts`（改） | 四包装 + 类型 |
| `apps/web/src/pages/admin/pages/OpsPage.tsx`（新建） | 七块状态 + 三日志（各带刷新）+ 收件号 |
| `apps/web/src/pages/admin/pages/OpsPage.test.tsx`（新建） | `vi.hoisted` fixture + 五用例 |
| `apps/web/src/pages/admin/AdminLayout.tsx`（改） | 侧栏一项 |
| `apps/web/src/router.tsx`（改） | `ops` 路由 |
| `docs/superpowers/collab-ops-runbook.md`（改） | 三处收件号来源改写（Task 9） |

---

### Task 1: `OpsService` 状态七块（异步采集 + status 先判 + 三句文案）

**Files:**
- Create: `apps/api/src/modules/admin/ops/ops.service.ts`
- Test: `apps/api/src/modules/admin/ops/ops.service.spec.ts`

**Interfaces:**
- Produces:

```ts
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

export class OpsService {
  constructor(private readonly deps: OpsServiceDeps) {}
  async collectStatus(): Promise<OpsStatus>;
}
```

- 测试用 `new OpsService(defaults(over))` 注入；生产只在 `AdminModule` 的 `useFactory` 里装配。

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
    statFn: vi.fn(() => ({ mtimeMs: 999_999_000_000, size: 10 })),
    ...over,
  } as any;
}

describe('OpsService.collectStatus', () => {
  it('七块全成功：值解析正确', async () => {
    const s = await new OpsService(defaults()).collectStatus();
    expect(s.disk).toEqual({ ok: true, value: { usedPct: 42 } });
    expect(s.process).toEqual({ ok: true, value: { activeState: 'active', memoryMax: '2306867200' } });
    expect(s.archive).toEqual({ ok: true, value: { archiveMode: 'on', archiveTimeoutS: 300, archiveCommand: '/bin/true on', failedCount: 3, lastArchivedAtMs: 1_700_000_000_000 } });
    expect(s.backups).toEqual({ ok: true, value: { dailyMaxMtimeMs: 900_000_000_000, baseMaxMtimeMs: 950_000_000_000 } });
    expect(s.health).toEqual({ ok: true, value: { mtimeMs: 999_999_000_000, ageSeconds: 1 } });
    expect(s.cron).toEqual({ ok: true, value: { health: true, dump: true, base: true } });
    expect(s.charter).toEqual({ ok: true, value: { trafficTier: 'dev-test' } });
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
    expect(s.health).toEqual({ ok: true, value: { mtimeMs: 999_999_000_000, ageSeconds: 1 } });
    expect(svc['deps'].readFileFn).not.toHaveBeenCalledWith(expect.stringContaining('heartbeat'));
    const missing = await new OpsService(defaults({ statFn: vi.fn(() => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); }) })).collectStatus();
    expect(missing.health).toEqual({ ok: false, error: OPS_ERROR.envMissing });
  });

  it('charter 整段读（不带 tailBytes）；缺失/坏 JSON/超限分别折', async () => {
    const readFileFn = vi.fn(() => JSON.stringify({ trafficTier: 'dev-test' }));
    await new OpsService(defaults({ readFileFn })).collectStatus();
    expect(readFileFn).toHaveBeenCalledWith(expect.stringContaining('production-charter.json'));
    expect(readFileFn.mock.calls[0][1]).toBeUndefined();   // 不带 tailBytes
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
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: FAIL with `Cannot find module './ops.service'`

- [ ] **Step 3: 实现 `ops.service.ts`**

**统一的 probe（先 await 判 status，再解析）**：

```ts
const OPS_PARSE = Symbol('ops-parse');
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
    if (e instanceof Error && (e as { cause?: unknown }).cause === OPS_PARSE) return { ok: false, error: OPS_ERROR.parse };
    if (e instanceof Error && e.message === 'parse') return { ok: false, error: OPS_ERROR.parse };
    return { ok: false, error: OPS_ERROR.failed };
  }
}
```

解析函数内部用 `throw Object.assign(new Error('parse'), { cause: OPS_PARSE })` 标记解析失败；**绝不把 `e.message` 写进返回**。

**七个解析器**：

1. `disk`：`execFileFn('df', ['--output=pcent', '/'])`；`stdout.split('\n').map(s => s.trim()).filter(Boolean).at(-1)` → 去 `%` → `Number`；`!Number.isInteger` 抛解析哨兵。
2. `process`：`systemctl show flowweb-pm2 -p ActiveState -p MemoryMax`；按 `=` 拆两行；缺行抛解析哨兵。
3. `cron`：`execFileFn('crontab', ['-l'])`，`{ allowStatus1Empty: true }`；三个 `stdout.split('\n').map(trim)` 里**整行 `===`** 比对三条常量。
4. `archive`：`execFileFn('/usr/bin/psql', ['-X', '-tA', '-F', '|', '-c', ARCHIVE_SQL])`；`split('|')` 长度 ≠ 5 抛解析哨兵；`archiveMode`/`archiveCommand` 取字符串，`archiveTimeoutS`/`failedCount` 必须 `Number.isInteger`，末列空串 → `null`，否则 `Number.isFinite`。
5. `backups`：`readdirFn(backupDir)`；`daily-` + `.dump` 结尾、`base-` 只前缀；最大 `mtimeMs`；无匹配 `null`。
6. `health`：`statFn(path.join(root, '.data/collab-health-heartbeat.txt'))`；`ageSeconds = Math.floor((now() - mtimeMs) / 1000)`。
7. `charter`：`readFileFn(path.join(root, 'scripts/production-charter.json'))`（**不带 tailBytes**）→ `JSON.parse` → `trafficTier` 必须字符串。

`collectStatus`：`const [health, backups, disk, archive, process, cron, charter] = await Promise.all([...七个 probe...])`。

- [ ] **Step 4: 跑测试确认绿**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: PASS（10 tests）

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/admin/ops/ops.service.ts apps/api/src/modules/admin/ops/ops.service.spec.ts
git commit -m "feat(admin-ops): 七块异步采集（status 先判/三句文案/cron 全等/df 末行/心跳 mtime/归档五列）"
```

---

### Task 2: `readTail` 与两模式读取 + 日志路径校验

**Files:**
- Modify: `apps/api/src/modules/admin/ops/ops.service.ts`
- Modify: `apps/api/src/modules/admin/ops/ops.service.spec.ts`

**Interfaces:**
- Produces:

```ts
export const OPS_LOG_FILES = { 'collab-health': '.data/collab-health.log', 'pg-dump': '.data/pg-dump-daily.log', 'pg-basebackup': '.data/pg-basebackup-daily.log' } as const;
export type OpsLogName = keyof typeof OPS_LOG_FILES;
export interface OpsLogResult { name: OpsLogName; content: string; missing: boolean; truncated: boolean }
export const LOG_TAIL_BYTES = 262_144;
export const FULL_READ_LIMIT_BYTES = 1_048_576;
export function readTail(p: string, opts?: { tailBytes?: number }): string;   // 生产实现
// readLog(name: string): Promise<OpsLogResult>
```

- [ ] **Step 1: 写失败测试**

```ts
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
  await expect(svc.readLog('collab-health')).resolves.toEqual({ name: 'collab-health', content: '', missing: true, truncated: false });
});

it('readLog：尾读 262144；半行由服务丢；末 500 行；truncated = size > 262144', async () => {
  const line = 'x'.repeat(399);
  const all = Array.from({ length: 800 }, (_, i) => `${line}${String(i).padStart(4, '0')}`).join('\n');
  const bytes = Buffer.from(all, 'utf8');
  const readFileFn = vi.fn((_p: string, opts?: { tailBytes?: number }) => {
    expect(opts?.tailBytes).toBe(262_144);
    return bytes.subarray(bytes.length - 262_144).toString('utf8');   // 原始尾部，半行在
  });
  const svc = new OpsService(defaults({ readFileFn, statFn: vi.fn(() => ({ mtimeMs: 0, size: bytes.length })) }));
  const r = await svc.readLog('pg-dump');
  expect(r.truncated).toBe(true);
  expect(r.content.split('\n').length).toBeLessThanOrEqual(500);
  expect(r.content.startsWith(line.slice(1))).toBe(false);   // 半行已丢
  expect(r.content.at(-1)).toBe('8');                        // 末行完整（…0799）
  expect(Buffer.byteLength(r.content, 'utf8')).toBeLessThanOrEqual(262_144);
});

it('readTail 生产实现：只读尾部（含头部标记的文件不带出头部）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ops-tail-'));
  try {
    const p = path.join(dir, 'big.log');
    const head = 'HEAD-MARKER'.padEnd(300_000, 'a');
    const tail = 'TAIL-MARKER'.padEnd(200_000, 'b');
    writeFileSync(p, `${head}\n${tail}`);
    const out = readTail(p, { tailBytes: 262_144 });
    expect(out).not.toContain('HEAD-MARKER');
    expect(out).toContain('TAIL-MARKER');
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(262_144);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: FAIL（`readLog`/`readTail` 未定义）

- [ ] **Step 3: 实现**

1. `readTail(p, { tailBytes = FULL_READ_LIMIT_BYTES })`：`openSync(p, 'r')` → `fstatSync(fd).size` → `readSync(fd, buf, 0, len, size - len)` → `closeSync`。**不调用 `readFileSync`**（测试用临时文件证明）。
2. `readLog`：
   - `hasOwnProperty(OPS_LOG_FILES, name)` 不过 → `BadRequestException('未知日志')`（在 `realpathFn`/`readFileFn` 之前）。
   - 词法：`path.resolve(root, rel)` 必须以 `path.resolve(root, '.data') + path.sep` 开头。
   - `realpathFn(lexical)` 与 `realpathFn(path.resolve(root, '.data'))` 比较：`startsWith` + `basename` 相等，否则 400「日志路径逃逸」；`realpath` 抛 ENOENT → missing。
   - `statFn(resolved).size` 取大小；`readFileFn(resolved, { tailBytes: LOG_TAIL_BYTES })` 取尾部。
   - 若 `size > LOG_TAIL_BYTES`：丢窗口内第一个 `\n` 之前的内容；否则保留。
   - 取最后 500 行；仍 > 256KB 从头丢。
   - `truncated = size > LOG_TAIL_BYTES`。
3. **整读模式**：`readFileFn(p)`（无 opts）在 1 MiB 处截断并抛 `FILE_TOO_LARGE`（生产实现）；charter 走这条。

- [ ] **Step 4: 跑测试确认绿**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: PASS（15 tests）

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/admin/ops/ops.service.ts apps/api/src/modules/admin/ops/ops.service.spec.ts
git commit -m "feat(admin-ops): readTail 尾读 256KB + 整读 1MiB 两模式；日志名先判与 realpath 逃逸防线"
```

---

### Task 3: `ALERT_SMS_TO` 读写 + `SettingsService` 分组断言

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
```

`ROOT` 在 spec 顶部：`const ROOT = path.resolve(__dirname, '../../../../..')`。

- [ ] **Step 2: 跑测试确认红**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: FAIL（方法未定义）

- [ ] **Step 3: 实现**

- `readAlertSmsTo`：`deps.prisma.systemSetting.findUnique({ where: { key: OPS_WRITABLE_SETTING_KEY } })`；无行 → `{ value: '', updatedAt: null }`。
- `writeAlertSmsTo(body: unknown)`：`isRecord(body)`（**拒 `null` 与数组**：`typeof body === 'object' && body !== null && !Array.isArray(body)`）；`body.key === OPS_WRITABLE_SETTING_KEY` 否则 400；`typeof body.value === 'string'` 且（`'' === body.value || ALERT_SMS_TO_RE.test(body.value)`）否则 400。**校验全部在 Prisma 之前。**
- upsert 后返回 `{ value, updatedAt: ISO }`。
- **不修改 `SettingsService.GROUP_KEYS.sms`。**

- [ ] **Step 4: 跑测试确认绿**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: PASS（20 tests）

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/admin/ops/ops.service.ts apps/api/src/modules/admin/ops/ops.service.spec.ts
git commit -m "feat(admin-ops): ALERT_SMS_TO 读写（isRecord 拒 null/数组，校验全在 Prisma 前）+ sms 分组断言"
```

---

### Task 4: 控制器 + 鉴权 metadata + 工厂装配（异步 execFile + blankToDefault）

**Files:**
- Create: `apps/api/src/modules/admin/ops/ops.controller.ts`
- Create: `apps/api/src/modules/admin/ops/ops.controller.spec.ts`
- Modify: `apps/api/src/modules/admin/admin.module.ts`

**Interfaces:**
- Produces: `@Controller('api/admin/ops')` 四方法；`AdminModule` 工厂。

- [ ] **Step 1: 写失败测试**

```ts
import 'reflect-metadata';
import { RequestMethod, BadRequestException } from '@nestjs/common';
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

- [ ] **Step 2: 跑测试确认红** — Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.controller.spec.ts`；Expected: FAIL

- [ ] **Step 3: 实现控制器 + 工厂**

控制器四 handler 直接 `return this.service.xxx()`。

`admin.module.ts`：

```ts
const blankToDefault = (v: string | undefined, d: string) => (v == null || v.trim() === '' ? d : v);

{
  provide: OpsService,
  inject: [PrismaService],
  useFactory: (prisma: PrismaService) => new OpsService({
    prisma,
    root: blankToDefault(process.env.FLOWWEB_ROOT, path.resolve(__dirname, '../../../../..')),
    backupDir: blankToDefault(process.env.COLLAB_HEALTH_BACKUP_DIR, '/home/ubuntu/backups'),
    now: () => Date.now(),
    execFileFn: (cmd, args) => new Promise((resolve, reject) => {
      execFile(cmd, args, {
        encoding: 'utf8',
        timeout: 5_000,
        maxBuffer: 1_048_576,
        env: {
          ...process.env,
          PGHOST: blankToDefault(process.env.PGHOST, '127.0.0.1'),
          PGPORT: blankToDefault(process.env.PGPORT, '5432'),
          PGDATABASE: blankToDefault(process.env.PGDATABASE, 'flowweb'),
          PGUSER: blankToDefault(process.env.PGUSER, 'flowweb_backup'),
        },
      }, (err, stdout) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') return reject(Object.assign(new Error('enoent'), { code: 'ENOENT' }));
          if ((err as { killed?: boolean }).killed || code === 'ETIMEDOUT') return reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
          const status = typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : (err as { code?: unknown }).code == null ? 1 : Number.NaN;
          return resolve({ stdout: stdout ?? '', status: Number.isFinite(status) ? status : 1 });
        }
        resolve({ stdout: stdout ?? '', status: 0 });
      });
    }),
    readFileFn: readTail,     // 见 Task 2：带 tailBytes 尾读；不带则整读（1 MiB 上限）
    readdirFn: (p) => readdirSync(p, { withFileTypes: true }).map((d) => ({ name: d.name, isDirectory: () => d.isDirectory(), mtimeMs: statSync(path.join(p, d.name)).mtimeMs })),
    realpathFn: (p) => realpathSync(p),
    statFn: (p) => { const s = statSync(p); return { mtimeMs: s.mtimeMs, size: s.size }; },
  }),
}
```

**注意**：`execFile` 在非零退出时也走 `err` 回调——上面把非 ENOENT/超时的 err 一律 resolve 成 `{ stdout, status }`，让 Task 1 的 `probe` 按 status 判定。`err.message` 与 stderr 都不外传。

- [ ] **Step 4: 跑测试 + DI 冒烟**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.controller.spec.ts`
Expected: PASS（3 tests）

Run: `pnpm --filter @flowweb/api exec vitest run src/di-smoke.int.spec.ts`
Expected: PASS 或全 skip（工厂实例化不启动子进程）

**本步之后 `check-collab-census` ㉒ 与 `check-spec-consistency` 会红**（六键未登记、围栏缺六键）——Task 5 专门修；**不要中间跑 `pnpm verify` 并因此回退接线**。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/admin/ops/ops.controller.ts apps/api/src/modules/admin/ops/ops.controller.spec.ts apps/api/src/modules/admin/admin.module.ts
git commit -m "feat(admin-ops): 四端点 + 工厂装配（异步 execFile 5s/1MiB，blankToDefault，psql 保 HOME）"
```

---

### Task 5: 六 env 键过两道门（schema + 围栏插点 + census）

**Files:**
- Modify: `apps/api/src/config/env.ts`
- Modify: `docs/superpowers/specs/2026-10-08-y0b-funds-and-access-design.md`
- Modify: `scripts/check-collab-census.mjs`

**Interfaces:**
- Produces: 围栏 93→99 键；`ENV_READ_WHITELIST['apps/api/src/modules/admin/admin.module.ts']` 六键各 1。

- [ ] **Step 1: 写失败测试**

只改 `env.ts` 加六键，跑：

Run: `node scripts/check-spec-consistency.mjs`
Expected: FAIL，`env 键未进 spec §10 块: COLLAB_HEALTH_BACKUP_DIR, FLOWWEB_ROOT, PGDATABASE, PGHOST, PGPORT, PGUSER`

Run: `node scripts/check-collab-census.mjs`
Expected: FAIL，㉒ 报 `admin.module.ts` 六键各一次

- [ ] **Step 2: 确认红相**（输出原文进 commit 说明）

- [ ] **Step 3: 三处一起改**

1. `env.ts`（`SENTRY_DSN` 同段）：

```ts
FLOWWEB_ROOT: z.string().optional(),
COLLAB_HEALTH_BACKUP_DIR: z.string().optional(),
PGHOST: z.string().optional(),
PGPORT: z.string().optional(),
PGDATABASE: z.string().optional(),
PGUSER: z.string().optional(),
```

2. `2026-10-08-y0b-funds-and-access-design.md` 的 `<!-- y0b0:env-keys -->` 围栏按字母序插入。**实测插点**（当前 93 键，插后 99 键；`check-spec-consistency` 只比集合不比顺序，插错也会绿——所以插点写死在这里）：

   - `COLLAB_HEALTH_BACKUP_DIR` → `- COLLAB_FAKE_AI` 与 `- COLLAB_HEAP_PRESSURE_RATIO` 之间；
   - `FLOWWEB_ROOT` → `- EXEC_SYNC_HARD_CAP` 与 `- MEDIA_X_ACCEL_PREFIX` 之间；
   - `PGDATABASE`、`PGHOST`、`PGPORT`、`PGUSER` → **`- NODE_ENV` 与 `- PORT` 之间**（字母序 `PGDATABASE < PGHOST < PGPORT < PGUSER < PORT`，第二位 `G < O`）。

   围栏下补一行 `<!-- admin-ops 键同步（93→99）：六键进 envSchema（运维看板日志根/备份目录/psql 只读连接四键） -->`。

3. `scripts/check-collab-census.mjs`：

```ts
'apps/api/src/modules/admin/admin.module.ts': {   // 管理后台运维看板：OpsService useFactory 装配期读（六键各一次；...process.env 整对象展开不计键）
  FLOWWEB_ROOT: 1, COLLAB_HEALTH_BACKUP_DIR: 1, PGHOST: 1, PGPORT: 1, PGDATABASE: 1, PGUSER: 1,
},
```

- [ ] **Step 4: 跑门禁确认绿**

Run: `node scripts/check-spec-consistency.mjs` → `OK: … env-keys 99 键 ≡ spec`
Run: `node scripts/check-collab-census.mjs` → PASS
Run: `node scripts/check-ecosystem.mjs` → OK

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/config/env.ts docs/superpowers/specs/2026-10-08-y0b-funds-and-access-design.md scripts/check-collab-census.mjs
git commit -m "feat(admin-ops): 六 env 键两道门（schema + y0b0 围栏 93→99 按字母序插点 + census ㉒ 各一次）"
```

---

### Task 6: 巡检脚本收件号改读 `SystemSetting`（三条测试，不含 runbook）

**Files:**
- Modify: `scripts/check-collab-health.mjs`
- Modify: `scripts/check-collab-health.test.mjs`

**Interfaces:**
- Produces: `export function makePsqlRunner({ execFileFn }?)`；`export function readAlertSmsToFromDb(runPsql?)`；`makeSmsSender(env, reqFromApi, alertTo)`

- [ ] **Step 1: 写失败测试（三条；既有 48 个不动）**

```ts
test('收件号四面：有号码/空/空白/查询失败', () => {
  expect(readAlertSmsToFromDb(() => '13800000000\n')).toBe('13800000000');
  expect(readAlertSmsToFromDb(() => '\n')).toBeNull();
  expect(readAlertSmsToFromDb(() => '   \n')).toBeNull();
  expect(readAlertSmsToFromDb(() => { throw new Error('psql: password authentication failed'); })).toBeNull();
  const req = () => ({ sms: { v20210111: { Client: class { constructor() {} SendSms = async () => ({ SendStatusSet: [{ Code: 'Ok' }] }); } } } });
  const env = { TENCENT_SMS_SECRET_ID: 'a', TENCENT_SMS_SECRET_KEY: 'b', TENCENT_SMS_SDK_APP_ID: 'c', TENCENT_SMS_SIGN_NAME: 'd' };
  expect(makeSmsSender(env, req, null)).toBeNull();
  expect(makeSmsSender(env, req, '13800000000')).not.toBeNull();
});

test('psql helper：argv 含 -X -tA -F |，环境继承 HOME，超时 10s', () => {
  const calls = [];
  const run = makePsqlRunner({ execFileFn: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return 'x'; } });
  run('SELECT 1');
  expect(calls[0].cmd).toBe('/usr/bin/psql');
  expect(calls[0].args).toEqual(['-X', '-tA', '-F', '|', '-c', 'SELECT 1']);
  expect(calls[0].opts.timeout).toBe(10_000);
  expect(calls[0].opts.env.HOME).toBe(process.env.HOME);
  expect(calls[0].opts.env.PGHOST).toBe(process.env.PGHOST?.trim() || '127.0.0.1');
  expect(calls[0].opts.env.PGUSER).toBe(process.env.PGUSER?.trim() || 'flowweb_backup');
});

test('源码断言：ENV_KEYS 数组体与注释都不含该键；SQL 里的键名保留', () => {
  const src = readFileSync(path.join(ROOT, 'scripts/check-collab-health.mjs'), 'utf8');
  const body = src.match(/const ENV_KEYS = \[([\s\S]*?)\];/)?.[1] ?? '';
  assert.ok(!body.includes('ALERT_SMS_TO'), 'ENV_KEYS 数组体不得含 ALERT_SMS_TO');
  assert.ok(!/env\.ALERT_SMS_TO|process\.env\.ALERT_SMS_TO/.test(src), '注释/代码都不得有该键的 env 读法');
  assert.match(src, /SystemSetting 表无号码/, '头注口径');
  assert.match(src, /'ALERT_SMS_TO'/, "SQL 里的键名必须保留");
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `node --test scripts/check-collab-health.test.mjs`
Expected: FAIL（`makePsqlRunner`/`readAlertSmsToFromDb` 未导出）

- [ ] **Step 3: 实现**

1. `makePsqlRunner({ execFileFn = execFileSync } = {})`：返回 `(sql) => String(execFileFn('/usr/bin/psql', ['-X', '-tA', '-F', '|', '-c', sql], { encoding: 'utf8', timeout: 10_000, env: { ...process.env, PGHOST: ..., PGPORT: ..., PGDATABASE: ..., PGUSER: ... } })).trim()`。四个缺省用 `blankToDefault` 同款判定（未设/空串/纯空白）。
2. 归档查询改用该 runner，**四列 SQL 原文不动**。
3. `readAlertSmsToFromDb(runPsql = makePsqlRunner())`：try 返回 trim；空 → `null`；catch → `null`。
4. `makeSmsSender(env, reqFromApi, alertTo)`：`if (!alertTo) return null`；`PhoneNumberSet: [alertTo]`；**删掉 `env.ALERT_SMS_TO` 读取**。
5. `ENV_KEYS` 删该键；头注改「SystemSetting 表无号码→SMS 跳过」；`main` 调 `makeSmsSender(env, null, readAlertSmsToFromDb())`。
6. **注释里也不许出现 `process.env.ALERT_SMS_TO` / `env.ALERT_SMS_TO`**；SQL 字符串里的 `'ALERT_SMS_TO'` 保留。

- [ ] **Step 4: 跑测试确认绿**

Run: `node --test scripts/check-collab-health.test.mjs`
Expected: PASS（48 + 3 = 51）

- [ ] **Step 5: Commit**

```bash
git add scripts/check-collab-health.mjs scripts/check-collab-health.test.mjs
git commit -m "feat(ops): 巡检收件号改读 SystemSetting（psql -X 保 HOME/10s，ENV_KEYS 与注释清键）"
```

---

### Task 7: 前端 API + `OpsPage`（可运行 mock + 刷新按钮）

**Files:**
- Modify: `apps/web/src/api/adminApi.ts`
- Create: `apps/web/src/pages/admin/pages/OpsPage.tsx`
- Test: `apps/web/src/pages/admin/pages/OpsPage.test.tsx`

**Interfaces:**
- Produces（`adminApi.ts`）：`OpsProbe<T>`/`OpsStatus`（含 `charter`）/`OpsLogName`/`OpsLogResult`/四函数。

- [ ] **Step 1: 写失败测试（文件顶部固定，`vi.hoisted` 让 mock 工厂可用）**

```tsx
// apps/web/src/pages/admin/pages/OpsPage.test.tsx
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { App as AntdApp } from 'antd';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { fixture } = vi.hoisted(() => ({
  fixture: (over: Record<string, unknown> = {}) => ({
    health: { ok: true, value: { mtimeMs: 0, ageSeconds: 30 } },
    backups: { ok: true, value: { dailyMaxMtimeMs: 0, baseMaxMtimeMs: null } },
    disk: { ok: true, value: { usedPct: 42 } },
    archive: { ok: true, value: { archiveMode: 'on', archiveTimeoutS: 300, archiveCommand: 'cmd', failedCount: 0, lastArchivedAtMs: null } },
    process: { ok: true, value: { activeState: 'active', memoryMax: '2306867200' } },
    cron: { ok: true, value: { health: true, dump: true, base: true } },
    charter: { ok: true, value: { trafficTier: 'dev-test' } },
    ...over,
  }),
}));

vi.mock('@/api/adminApi', () => ({
  fetchOpsStatus: vi.fn(async () => fixture()),
  fetchOpsLog: vi.fn(async () => ({ name: 'collab-health', content: '', missing: true, truncated: false })),
  fetchOpsSettings: vi.fn(async () => ({ value: '', updatedAt: null })),
  saveOpsSettings: vi.fn(async () => ({ value: '13900000000', updatedAt: '2026-12-01T00:00:00.000Z' })),
}));

import OpsPage from './OpsPage';

beforeEach(() => vi.clearAllMocks());

it('三块都渲染：状态七块、三个日志标签、收件号', async () => {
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

it('ageSeconds > 900 时「巡检」标红', async () => {
  const { fetchOpsStatus } = await import('@/api/adminApi');
  vi.mocked(fetchOpsStatus).mockResolvedValueOnce(fixture({ health: { ok: true, value: { mtimeMs: 0, ageSeconds: 901 } } }));
  render(<MemoryRouter><AntdApp><OpsPage /></AntdApp></MemoryRouter>);
  const el = await screen.findByText('巡检');
  expect(el.className).toMatch(/red|danger|error/i);
});

it('刷新只重拉当前标签；非法号码前端拦截', async () => {
  const user = userEvent.setup();
  render(<MemoryRouter><AntdApp><OpsPage /></AntdApp></MemoryRouter>);
  const { fetchOpsLog, saveOpsSettings } = await import('@/api/adminApi');
  await user.click(screen.getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(fetchOpsLog).toHaveBeenCalledTimes(1));
  const input = screen.getByLabelText('收件号');
  await user.clear(input);
  await user.type(input, 'abc');
  await user.click(screen.getByText('保存'));
  expect(saveOpsSettings).not.toHaveBeenCalled();
});
```

- [ ] **Step 2: 跑测试确认红** — Run: `pnpm --filter @flowweb/web exec vitest run src/pages/admin/pages/OpsPage.test.tsx`；Expected: FAIL

- [ ] **Step 3: 实现**

`adminApi.ts` 四包装走 `apiFetch('/admin/ops/...')`；`saveOpsSettings(value)` body `JSON.stringify({ key: 'ALERT_SMS_TO', value })`。

`OpsPage.tsx`：
- `PageContainer`「运维看板」；七块状态卡（`ok ? 值 : error`）；`health.ageSeconds > 900` 时标题用 `Typography.Text type="danger"`（class 含 `danger` 或 antd 的 red 类）。
- 只读配置区（spec §4 表）+ charter 改道说明。
- `Tabs` 三日志，**每个面板一个「刷新」按钮，只 `fetchOpsLog(当前 name)`**；`missing` 显示「文件不存在」，`truncated` 显示「已截断（末尾 256KB）」。
- `Form` 一个 `Input`（`label="收件号"`）+ 保存；前端校验 `/^\+?[0-9]{6,20}$|^$/`；成功 `message.success('下一次巡检（最多 5 分钟）生效')`。
- 状态区只在 mount 请求一次；**无 `setInterval`**。

- [ ] **Step 4: 跑测试确认绿** — Run: 同 Step 2；Expected: PASS（5 tests）

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/api/adminApi.ts apps/web/src/pages/admin/pages/OpsPage.tsx apps/web/src/pages/admin/pages/OpsPage.test.tsx
git commit -m "feat(admin-web): 运维看板七块/三日志（各带刷新）/收件号（vi.hoisted fixture，无轮询）"
```

---

### Task 8: 侧栏与路由接线

**Files:** `AdminLayout.tsx`、`router.tsx`、`AdminLayout.test.tsx`

- [ ] **Step 1: 写失败测试**

```tsx
it('侧栏含「运维看板」且指向 /admin/ops', async () => {
  render(<MemoryRouter initialEntries={['/admin/ops']}><AdminLayout /></MemoryRouter>);
  const link = await screen.findByRole('link', { name: /运维看板/ });
  expect(link.getAttribute('href')).toBe('/admin/ops');
});
```

- [ ] **Step 2: 红** — Run: `pnpm --filter @flowweb/web exec vitest run src/pages/admin/AdminLayout.test.tsx`；Expected: FAIL
- [ ] **Step 3: 接线** — 侧栏「参数配置」后加 `{ path: '/admin/ops', name: '运维看板', icon: <DashboardOutlined /> }`；`router.tsx` 加 lazy import + `{ path: 'ops', element: <OpsPage /> }`。
- [ ] **Step 4: 绿** — Expected: PASS
- [ ] **Step 5: Commit**

```bash
git add apps/web/src/pages/admin/AdminLayout.tsx apps/web/src/router.tsx apps/web/src/pages/admin/AdminLayout.test.tsx
git commit -m "feat(admin-web): 侧栏「运维看板」+ /admin/ops 路由"
```

---

### Task 9: runbook 三处改写（断言先红）

**Files:**
- Modify: `scripts/check-collab-health.test.mjs`（加 runbook 断言）
- Modify: `docs/superpowers/collab-ops-runbook.md`

- [ ] **Step 1: 写失败测试（放在本任务，Task 6 不做）**

```ts
test('runbook：号码在运维看板写入；.env 与 ALERT_SMS_TO 不得同行', () => {
  const rb = readFileSync(path.join(ROOT, 'docs/superpowers/collab-ops-runbook.md'), 'utf8');
  assert.match(rb, /SystemSetting|运维看板/, '新来源必须写进 runbook');
  for (const line of rb.split('\n')) {
    assert.ok(!(line.includes('.env') && line.includes('ALERT_SMS_TO')), `同行出现 .env 与 ALERT_SMS_TO：${line}`);
  }
});
```

- [ ] **Step 2: 跑测试确认红** — Run: `node --test scripts/check-collab-health.test.mjs`；Expected: FAIL（第 227、385 行现在就是同行）

- [ ] **Step 3: 改三处**

1. 第 227 行 `.env` 新键清单：删 `ALERT_SMS_TO`，改为「收件号在运维看板写入 `SystemSetting`，巡检脚本只读该行」。
2. §6 SMS 段：`ALERT_SMS_TO 未设→SMS 跳过` → `SystemSetting 无号码→SMS 跳过`。
3. 红⑦①：`'.env' ALERT_SMS_TO=测试号码` → 「运维看板页保存测试号码」；⑤：「在运维看板页恢复生产号码」。

`full-stack-backup.md` 无该键，不改；`2026-10-08` 历史 spec 不动。

- [ ] **Step 4: 绿 + 文档门** — Run: `node --test scripts/check-collab-health.test.mjs`（PASS）；`node scripts/doc-gate.mjs`（PASS；若 `[canonical-drift]` 则 `--write-canonical` 后复跑并在 commit 说明注明）
- [ ] **Step 5: Commit**

```bash
git add scripts/check-collab-health.test.mjs docs/superpowers/collab-ops-runbook.md
git commit -m "docs(ops): 收件号唯一写入点改运维看板/SystemSetting（runbook 三处 + 同行禁令断言）"
```

---

### Task 10: 出口验证（人工门）

- [ ] **Step 1: 全量门禁** — `pnpm verify`；全步 PASS。`bench-load-smoke`/`api-test-heavy` 若红先查 `gate-evidence/registered-flakes.md`，安静重跑；仍红停下报告。
- [ ] **Step 2: 定向汇总**

```bash
pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/
pnpm --filter @flowweb/web exec vitest run src/pages/admin/
node --test scripts/check-collab-health.test.mjs
node scripts/check-spec-consistency.mjs
node scripts/check-collab-census.mjs
```

- [ ] **Step 3: 真实页面冒烟** — 起 api+web，平台 ADMIN 访问 `/admin/ops`：七块渲染、三日志各刷新、保存号码后 GET 读回、成功文案正确、「巡检」在 >900s 时红色。
- [ ] **Step 4: 报告** — verify 结论、定向用例数、页面可见性、GET 读回值；不放宽判据。

---

## Self-Review

**1. Spec coverage**

| spec 节 | 任务 |
|---|---|
| §2 路由/守卫/裸对象 | Task 4、Task 8 |
| §3.1 七块 + 异步 + status 先判 + 三句 + df 末行 + cron 全等 + 五列 + 备份复用 + 心跳 mtime + charter 整读 | Task 1 |
| §3.2 名字先判/realpath/尾读 256KB/刷新按钮/不轮询 | Task 2、Task 7 |
| §3.3 单键/值域/isRecord/不进 sms 分组/成功文案 | Task 3、Task 7 |
| §3.3 巡检单条 SELECT/argv -X/ENV_KEYS | Task 6 |
| §4 只读配置 + 键集合 | Task 1、Task 7 |
| §5 异步 execFile/两档超时/六键两道门/读点唯一 | Task 1、Task 4、Task 5、Task 6 |
| §6 鉴权 metadata/df 表头/小数毫秒/日志尾读/sms 数组/三测试/页面 | Task 1、Task 3、Task 4、Task 6、Task 7 |

**2. Step scan**：代码步给签名+断言；`probe`、`readTail`、`execFile` 回调是算法才给 body。无空步。

**3. Type consistency**：`OpsServiceDeps` 自 Task 1 固定九字段（`statFn` 含 `size`）；`execFileFn` 返回 Promise、服务 `await`（测试 `vi.fn` 直返对象也成立）；`OpsStatus` 七块含 `charter`，web 同形。

**4. Review Focus coverage**：五条 → Task 1（异步/status 先判）、Task 6（`-X`+HOME）、Task 5（插点）、Task 2（两读法/`truncated`）。

**5. Proportion**：10 任务；比 spec 长主要是断言代码，无程序转录。
