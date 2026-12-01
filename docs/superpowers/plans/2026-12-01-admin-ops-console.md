# 管理后台运维看板 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 平台 `ADMIN` 在现有管理后台看这台单机的巡检/备份/归档/进程/cron 状态、尾随三份运维日志，并改 P0 短信收件号。

**Architecture:** 新增一个只读为主的 API 模块（`apps/api/src/modules/admin/ops/`）挂在既有 `AdminGuard` 前缀下，全部采集走固定参数的 `execFile`/`fs` 与已有的 `psql` 子进程通道（与 Y7 巡检同口径）；一个可写键 `ALERT_SMS_TO` 经 `SystemSetting` 表写入，并让 `scripts/check-collab-health.mjs` 改读该行。前端一页 `OpsPage.tsx` 三块（状态/日志/设置），侧栏与 `router.tsx` 各加一项。

**Tech Stack:** NestJS controller+service（注入 `PrismaService`）、antd ProLayout/ProTable（既有 admin 页模式）、vitest（api 单测 + web RTL）、node:test（巡检脚本）、`node:child_process.execFile`。

**Spec:** `docs/superpowers/specs/2026-12-01-admin-ops-console-design.md`（commit `cc246a7a`）

## Global Constraints

- `execFile` 的命令与参数**写死**，不拼接任何用户输入；超时 **5 秒**（spec §5）。
- 接口前缀 `/api/admin/ops/`；**不在控制器上再挂守卫**——靠全局 `AuthGuard` + `AdminGuard`（spec §2）。
- 响应键集合固定，**不得出现** `password`、`DATABASE_URL`、`REDIS_URL`、`pgpass`、`SECRET`（spec §4）。
- 日志路径校验：拼路径后 `realpath`，结果必须仍在 `<root>/.data/` 下且文件名等于白名单；其他 `name`、`..`、绝对路径一律 **400 且不读盘**（spec §3.2）。
- 日志返回末尾最多 **500 行**、不超过 **256KB**；文件不存在返回空串 + `missing: true`（spec §3.2）。
- `ALERT_SMS_TO` 值域：空串，或 `+?` 前缀 + 数字，长度 6–20；其他键一律 **400**（spec §3.3）。
- 巡检脚本改读库后**不再读 `process.env.ALERT_SMS_TO`**；**不做**「库空则回退环境变量」（spec §3.3 末两段）。
- 不改 `apps/api/src/modules/collab/*`；不加个人/团队两套看板；不新增告警通道；页面不执行 `systemctl stop`/`pg_switch_wal`/清队列/`--bits-only`（spec §5）。
- 新增 env 键 `FLOWWEB_ROOT` 必须同时登记进 `scripts/check-collab-census.mjs` 的 `ENV_READ_WHITELIST`——verify 链 ㉒ 组禁止未登记的 `process.env` 直读。
- 备份目录用 `OPS_BACKUP_DIR`（缺省 `/home/ubuntu/backups`），与 `FLOWWEB_ROOT` 一样要登记 census ㉒ 白名单（两键各一次读点）。

## Review Focus

1. **`FLOWWEB_ROOT` 是新增键**：spec 说「根目录是环境变量 `FLOWWEB_ROOT`，缺省为 API 进程的仓库根」，仓库内该键**零存在**；必须新增 zod schema 条目 + census ㉒ 白名单登记，否则 `pnpm verify` 的 ㉒ 组必红。读取点定在 `admin.module.ts` 的工厂里（Task 4 产生、Task 5 登记），缺省 `path.resolve(__dirname, '../../../../..')`——`__dirname` 在编译后是 `apps/api/dist/modules/admin`，五层上去正好是仓根；不要改写成 `process.cwd()`（测试/CI 的 cwd 不是仓根）。
2. **巡检脚本读库不引 Prisma**：`check-collab-health.mjs` 是零依赖根脚本，`SystemSetting` 查询必须复用已有的 `/usr/bin/psql -tA` 子进程通道（`archiverQuery` 同款 `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER` 默认值），否则 cron 里 `createRequire` 解析不到 `@prisma/client` 的 dist。
3. **psql 在开发机上不存在时**：`/usr/bin/psql` 在新机之外（Windows 本机无）会抛；`status` 的归档块与巡检脚本的收件号读取都必须折成 `ok: false`/不发短信，而不是 500 或结构性 exit 2。
4. **`systemctl` / `df` / `crontab` 在开发机上不存在**：三个采集各自独立 try/catch，对应块返回失败对象、页面显示「这台环境没有」，其余块照常（spec §3.1 末段）。
5. **`PUT` 校验必须在服务端**：前端表单校验不是判据——`PUT /api/admin/ops/settings` 收到 `archive_timeout`、`ALERT_SMS_TO=abc`、21 位号码都必须 400 且库中无该行（spec §6 第 3 条）。

---

## File Structure

| 文件 | 责任 |
|---|---|
| `apps/api/src/modules/admin/ops/ops.service.ts`（新建） | 六个状态采集块（各独立 try/catch）、日志读取与路径校验、`ALERT_SMS_TO` 读写 |
| `apps/api/src/modules/admin/ops/ops.controller.ts`（新建） | 四个端点：`GET status` / `GET logs?name=` / `GET settings` / `PUT settings` |
| `apps/api/src/modules/admin/ops/ops.service.spec.ts`（新建） | 采集失败隔离、路径逃逸、值域校验、响应键集合 |
| `apps/api/src/modules/admin/ops/ops.controller.spec.ts`（新建） | 路由参数透传 + 非法 `name` 400 |
| `apps/api/src/modules/admin/admin.module.ts`（改） | controllers/providers 各加一项 |
| `apps/api/src/config/env.ts`（改） | 新增 `FLOWWEB_ROOT` 可选键 |
| `scripts/check-collab-census.mjs`（改） | `ENV_READ_WHITELIST` 登记 `admin.module.ts` 的 `FLOWWEB_ROOT`/`OPS_BACKUP_DIR` 读取 |
| `scripts/check-collab-health.mjs`（改） | `makeSmsSender` 收件号改从 `SystemSetting` 读；ENV_KEYS 去掉 `ALERT_SMS_TO` |
| `scripts/check-collab-health.test.mjs`（改） | 收件号来源两用例（库有号码→发送；库空→不发） |
| `apps/web/src/api/adminApi.ts`（改） | 四个 `apiFetch` 包装 + 响应类型 |
| `apps/web/src/pages/admin/pages/OpsPage.tsx`（新建） | 三块页面 |
| `apps/web/src/pages/admin/pages/OpsPage.test.tsx`（新建） | 三块渲染 + 只提交 `ALERT_SMS_TO` |
| `apps/web/src/pages/admin/AdminLayout.tsx`（改） | 侧栏加「运维看板」一项 |
| `apps/web/src/router.tsx`（改） | `ops` 子路由 + lazy import |

---

### Task 1: `OpsService` 采集六块状态（失败隔离）

**Files:**
- Create: `apps/api/src/modules/admin/ops/ops.service.ts`
- Test: `apps/api/src/modules/admin/ops/ops.service.spec.ts`

**Interfaces:**
- Consumes: `PrismaService`（仅 Task 3 的设置读写用）
- Produces:
  - `export interface OpsProbe<T> { ok: true; value: T } | { ok: false; error: string }`（用 discriminated union，两分支互斥）
  - `export interface OpsStatus { health: OpsProbe<{ mtimeMs: number; ageSeconds: number }>; backups: OpsProbe<{ dailyMaxMtimeMs: number | null; baseMaxMtimeMs: number | null }>; disk: OpsProbe<{ usedPct: number }>; archive: OpsProbe<{ archiveMode: string; failedCount: number; lastArchivedAtMs: number | null }>; process: OpsProbe<{ activeState: string; memoryMax: string }>; cron: OpsProbe<{ health: boolean; dump: boolean; base: boolean }> }`
  - `export class OpsService { collectStatus(): Promise<OpsStatus> }`
  - 构造参数从一开始就定为 `OpsServiceDeps`（含 `prisma`，Task 1 不用但 Task 3 要用——避免跨任务改签名）：

```ts
export interface OpsServiceDeps {
  prisma: PrismaService;
  root: string;
  backupDir: string;
  now: () => number;
  execFileFn: (cmd: string, args: string[]) => string;
  readFileFn: (p: string) => string;
  readdirFn: (p: string) => Array<{ name: string; isDirectory(): boolean; mtimeMs: number }>;
  realpathFn: (p: string) => string;
}
```

- 测试通过 `new OpsService({ ...defaults, ...over })` 注入；生产由 `AdminModule` 用 `useFactory` 装配。

- [ ] **Step 1: 写失败测试（采集失败隔离 + 各块正例）**

```ts
// apps/api/src/modules/admin/ops/ops.service.spec.ts
import { describe, it, expect, vi } from 'vitest';
import { OpsService } from './ops.service';

const okExec = (out: string) => vi.fn().mockReturnValue(out);
const fail = (msg: string) => vi.fn().mockImplementation(() => { throw new Error(msg); });

function makeService(over: Record<string, unknown> = {}) {
  return new OpsService({
    root: '/repo',
    now: () => 1_000_000_000,
    execFileFn: vi.fn((cmd: string) => {
      if (cmd === 'df') return '42%\n';
      if (cmd === 'systemctl') return 'ActiveState=active\nMemoryMax=2306867200\n';
      if (cmd === 'crontab') return '*/5 * * * * cd /home/ubuntu/flowweb && /usr/bin/node scripts/check-collab-health.mjs\n17 3 * * * cd /home/ubuntu/flowweb && PATH=/usr/bin:/bin /usr/bin/bash scripts/pg-dump-daily.sh\n47 3 * * * cd /home/ubuntu/flowweb && PATH=/usr/bin:/bin /usr/bin/bash scripts/pg-basebackup-daily.sh\n';
      if (cmd === '/usr/bin/psql') return 'on|3|1700000000000\n';
      throw new Error(`unexpected cmd ${cmd}`);
    }),
    readFileFn: vi.fn(() => '2026-12-01T00:00:00.000Z'),
    readdirFn: vi.fn(() => [
      { name: 'daily-20261201.dump', isDirectory: () => false, mtimeMs: 900_000_000 },
      { name: 'base-20261201', isDirectory: () => true, mtimeMs: 950_000_000 },
    ]),
    ...over,
  } as any);
}

describe('OpsService.collectStatus', () => {
  it('六块全成功时返回 ok:true 与解析后的值', async () => {
    const s = await makeService().collectStatus();
    expect(s.disk).toEqual({ ok: true, value: { usedPct: 42 } });
    expect(s.process).toEqual({ ok: true, value: { activeState: 'active', memoryMax: '2306867200' } });
    expect(s.archive).toEqual({ ok: true, value: { archiveMode: 'on', failedCount: 3, lastArchivedAtMs: 1_700_000_000_000 } });
    expect(s.backups).toEqual({ ok: true, value: { dailyMaxMtimeMs: 900_000_000, baseMaxMtimeMs: 950_000_000 } });
    expect(s.health.ok).toBe(true);
    expect(s.cron).toEqual({ ok: true, value: { health: true, dump: true, base: true } });
  });

  it('单一采集失败只标该块 ok:false，其余块照常返回（整请求不 500）', async () => {
    const s = await makeService({ execFileFn: vi.fn((cmd: string) => { if (cmd === 'systemctl') throw new Error('not found'); return cmd === 'df' ? '42%' : '*/5 * * * * x\n'; }) }).collectStatus();
    expect(s.process).toEqual({ ok: false, error: 'not found' });
    expect(s.disk.ok).toBe(true);
    expect(s.cron.ok).toBe(true);
  });

  it('磁盘百分比非整数时该块失败，不显示 0', async () => {
    const s = await makeService({ execFileFn: vi.fn((cmd: string) => (cmd === 'df' ? 'abc\n' : cmd === 'systemctl' ? 'ActiveState=active\nMemoryMax=1\n' : '*/5 * * * * a\n')) }).collectStatus();
    expect(s.disk.ok).toBe(false);
  });

  it('心跳文件不存在时该块失败', async () => {
    const s = await makeService({ readFileFn: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }) }).collectStatus();
    expect(s.health.ok).toBe(false);
  });

  it('cron 三行缺一行时对应布尔为 false（不返回整份 crontab）', async () => {
    const s = await makeService({ execFileFn: vi.fn((cmd: string) => {
      if (cmd === 'crontab') return '*/5 * * * * cd /home/ubuntu/flowweb && /usr/bin/node scripts/check-collab-health.mjs\n';
      if (cmd === 'df') return '10%';
      return 'ActiveState=inactive\nMemoryMax=0\n';
    }) }).collectStatus();
    expect(s.cron).toEqual({ ok: true, value: { health: true, dump: false, base: false } });
  });

  it('JSON 序列化后不含任何敏感键名或值', async () => {
    const s = await makeService().collectStatus();
    const text = JSON.stringify(await s);
    for (const bad of ['password', 'DATABASE_URL', 'REDIS_URL', 'pgpass', 'SECRET']) {
      expect(text).not.toContain(bad);
    }
  });
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: FAIL with `Cannot find module './ops.service'`

- [ ] **Step 3: 实现 `ops.service.ts`**

签名（body 见 spec 与上方断言）：

```ts
export type OpsProbe<T> = { ok: true; value: T } | { ok: false; error: string };

export interface OpsCronPresence { health: boolean; dump: boolean; base: boolean }

export interface OpsStatus {
  health: OpsProbe<{ mtimeMs: number; ageSeconds: number }>;
  backups: OpsProbe<{ dailyMaxMtimeMs: number | null; baseMaxMtimeMs: number | null }>;
  disk: OpsProbe<{ usedPct: number }>;
  archive: OpsProbe<{ archiveMode: string; failedCount: number; lastArchivedAtMs: number | null }>;
  process: OpsProbe<{ activeState: string; memoryMax: string }>;
  cron: OpsProbe<OpsCronPresence>;
}

export interface OpsServiceDeps {
  root: string;
  now: () => number;
  execFileFn: (cmd: string, args: string[]) => string;
  readFileFn: (p: string) => string;
  readdirFn: (p: string) => Array<{ name: string; isDirectory(): boolean; mtimeMs: number }>;
}

@Injectable()
export class OpsService {
  constructor(private readonly deps: OpsServiceDeps) {}
  async collectStatus(): Promise<OpsStatus> { /* 六块各自 try/catch */ }
}
```

实现要点（每条都由上面的测试钉死）：
- 六个采集互不共享 try/catch；`catch` 一律 `{ ok: false, error: e.message }`。
- `disk`：`execFileFn('df', ['--output=pcent', '/'])`；取末行 `trim()` 去掉 `%` 后 `Number()`，`Number.isInteger` 为假即失败。
- `process`：`execFileFn('systemctl', ['show', 'flowweb-pm2', '-p', 'ActiveState', '-p', 'MemoryMax'])`，按 `键=值` 解析两行。
- `cron`：`execFileFn('crontab', ['-l'])`，三行以 `includes` 全文比对 Y7 spec §2.1 那三行；缺 `crontab` 命令本身即整块失败。
- `archive`：`execFileFn('/usr/bin/psql', ['-tA', '-F', '|', '-c', "<与 check-collab-health.mjs 同一条 SELECT>"])`，环境变量 `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER` 缺省 `127.0.0.1`/`5432`/`flowweb`/`flowweb_backup`（与巡检同口径）。
- `backups`：`readdirFn(backupDir)`，缺省 `OPS_BACKUP_DIR`（默认 `/home/ubuntu/backups`）；按 `daily-` 前缀 + `.dump` 后缀、`base-` 前缀取最大 `mtimeMs`，无匹配即 `null`（不是失败）。
- `health`：读 `<root>/.data/collab-health-heartbeat.txt`，`Date.parse` 后算 `ageSeconds`。
- 生产默认 `execFileFn` 用 `execFileSync(cmd, args, { encoding: 'utf8', timeout: 5_000 })`。

- [ ] **Step 4: 跑测试确认绿**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: PASS（6 tests）

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/admin/ops/ops.service.ts apps/api/src/modules/admin/ops/ops.service.spec.ts
git commit -m "feat(admin-ops): 状态六块采集与失败隔离（每块独立 try/catch，非整数磁盘失败不显示 0）"
```

---

### Task 2: 日志读取与路径逃逸防线

**Files:**
- Modify: `apps/api/src/modules/admin/ops/ops.service.ts`
- Modify: `apps/api/src/modules/admin/ops/ops.service.spec.ts`

**Interfaces:**
- Produces:
  - `export const OPS_LOG_FILES = { 'collab-health': '.data/collab-health.log', 'pg-dump': '.data/pg-dump-daily.log', 'pg-basebackup': '.data/pg-basebackup-daily.log' } as const;`
  - `export type OpsLogName = keyof typeof OPS_LOG_FILES;`
  - `export type OpsLogResult = { name: OpsLogName; content: string; missing: boolean; truncated: boolean };`
  - `readLog(name: string): Promise<OpsLogResult>`——非法 `name` 抛 `BadRequestException`。

- [ ] **Step 1: 写失败测试**

```ts
it('readLog：白名单外的 name 一律 400（不读盘）', async () => {
  const readFileFn = vi.fn(() => 'SHOULD NOT READ');
  const svc = makeService({ readFileFn });
  for (const bad of ['../.env', '/etc/passwd', 'unknown', '../../apps/api/.env', '']) {
    await expect(svc.readLog(bad)).rejects.toThrow(/未知日志/);
  }
  expect(readFileFn).not.toHaveBeenCalled();
});

it('readLog：合法 name 读末尾 500 行以内、256KB 以内', async () => {
  const big = Array.from({ length: 800 }, (_, i) => `line-${i}`).join('\n');
  const svc = makeService({ readFileFn: vi.fn(() => big) });
  const r = await svc.readLog('pg-dump');
  const lines = r.content.split('\n');
  expect(lines.length).toBeLessThanOrEqual(500);
  expect(lines.at(-1)).toBe('line-799');
  expect(r.missing).toBe(false);
  expect(Buffer.byteLength(r.content, 'utf8')).toBeLessThanOrEqual(256 * 1024);
});

it('readLog：文件不存在返回空串 + missing:true（不是抛）', async () => {
  const svc = makeService({ readFileFn: vi.fn(() => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }) });
  await expect(svc.readLog('collab-health')).resolves.toEqual({ name: 'collab-health', content: '', missing: true, truncated: false });
});

it('readLog：realpath 结果逃出 <root>/.data/ 时 400（符号链接防护）', async () => {
  const svc = makeService({ realpathFn: vi.fn(() => '/etc/passwd') });
  await expect(svc.readLog('pg-dump')).rejects.toThrow(/逃逸/);
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: FAIL with `svc.readLog is not a function`

- [ ] **Step 3: 实现 `readLog`**

要点：
1. `OPS_LOG_FILES[name]` 未命中 → `throw new BadRequestException('未知日志')`，**在任何 fs 调用之前**。
2. `const target = path.join(root, OPS_LOG_FILES[name])`；`realpathFn(target)` 结果必须以 `path.join(realpathFn(root), '.data') + path.sep` 开头，且 `path.basename(resolved) === path.basename(OPS_LOG_FILES[name])`；两条任一不满足 → `BadRequestException('日志路径逃逸')`。
3. 读取后取最后 500 行；超过 256KB 时从头部继续丢弃直到 ≤256KB，`truncated: true`。
4. `ENOENT` → `{ content: '', missing: true, truncated: false }`；其他 fs 错误照抛（这是真故障）。
5. `realpathFn` 已在 Task 1 的 `OpsServiceDeps` 中。
6. 客户端传入的 `name` 先做类型收窄（`if (!Object.prototype.hasOwnProperty.call(OPS_LOG_FILES, name))` 抛），不要用 `as`。

- [ ] **Step 4: 跑测试确认绿**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: PASS（10 tests）

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/admin/ops/ops.service.ts apps/api/src/modules/admin/ops/ops.service.spec.ts
git commit -m "feat(admin-ops): 日志读取白名单+realpath 逃逸防线（非法 name 不读盘，末 500 行/256KB）"
```

---

### Task 3: `ALERT_SMS_TO` 读写与值域校验

**Files:**
- Modify: `apps/api/src/modules/admin/ops/ops.service.ts`
- Modify: `apps/api/src/modules/admin/ops/ops.service.spec.ts`

**Interfaces:**
- Produces:
  - `export const OPS_WRITABLE_SETTING_KEY = 'ALERT_SMS_TO' as const;`
  - `export const ALERT_SMS_TO_RE = /^\+?[0-9]{6,20}$/;`（空串单独放行）
  - `readAlertSmsTo(): Promise<{ value: string; updatedAt: string | null }>`
  - `writeAlertSmsTo(value: unknown): Promise<{ value: string; updatedAt: string }>`——非法值或非法键抛 `BadRequestException`。

- [ ] **Step 1: 写失败测试**

```ts
it('readAlertSmsTo：无行返回空串 + updatedAt null', async () => {
  const prisma = { systemSetting: { findUnique: vi.fn().mockResolvedValue(null) } };
  const svc = new OpsService({ prisma, ...deps } as any);
  await expect(svc.readAlertSmsTo()).resolves.toEqual({ value: '', updatedAt: null });
});

it('writeAlertSmsTo：合法号码 upsert 一次并返回读回值', async () => {
  const updatedAt = new Date('2026-12-01T00:00:00.000Z');
  const prisma = { systemSetting: { upsert: vi.fn().mockResolvedValue({ key: 'ALERT_SMS_TO', value: '+8613800000000', updatedAt }) } };
  const svc = new OpsService({ prisma, ...deps } as any);
  const r = await svc.writeAlertSmsTo({ key: 'ALERT_SMS_TO', value: '+8613800000000' });
  expect(r).toEqual({ value: '+8613800000000', updatedAt: updatedAt.toISOString() });
  expect(prisma.systemSetting.upsert).toHaveBeenCalledWith({
    where: { key: 'ALERT_SMS_TO' },
    create: { key: 'ALERT_SMS_TO', value: '+8613800000000' },
    update: { value: '+8613800000000' },
  });
});

it('writeAlertSmsTo：非法键/非法值一律 400 且不触库', async () => {
  const prisma = { systemSetting: { upsert: vi.fn() } };
  const svc = new OpsService({ prisma, ...deps } as any);
  const bad = [
    { key: 'archive_timeout', value: '300' },
    { key: 'ALERT_SMS_TO', value: 'abc123' },
    { key: 'ALERT_SMS_TO', value: '138' },
    { key: 'ALERT_SMS_TO', value: '+861380000000000000000' },   // 21 位
    { key: 'ALERT_SMS_TO', value: '138 0000 0000' },            // 空格
    { key: 'ALERT_SMS_TO' },                                    // 缺 value
  ];
  for (const b of bad) await expect(svc.writeAlertSmsTo(b)).rejects.toThrow();
  expect(prisma.systemSetting.upsert).not.toHaveBeenCalled();
});

it('writeAlertSmsTo：空串合法（=停发短信）', async () => {
  const prisma = { systemSetting: { upsert: vi.fn().mockResolvedValue({ key: 'ALERT_SMS_TO', value: '', updatedAt: new Date('2026-12-01T00:00:00Z') }) } };
  const svc = new OpsService({ prisma, ...deps } as any);
  await expect(svc.writeAlertSmsTo({ key: 'ALERT_SMS_TO', value: '' })).resolves.toMatchObject({ value: '' });
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: FAIL（`readAlertSmsTo`/`writeAlertSmsTo` 未定义）

- [ ] **Step 3: 实现读写**

要点：
- `readAlertSmsTo`：`deps.prisma.systemSetting.findUnique({ where: { key: OPS_WRITABLE_SETTING_KEY } })`；无行 → `{ value: '', updatedAt: null }`。
- `writeAlertSmsTo`：先校验 `body?.key === OPS_WRITABLE_SETTING_KEY`（否则 `BadRequestException('未知设置键')`），再 `body.value === '' || ALERT_SMS_TO_RE.test(body.value)`（否则 `BadRequestException('号码格式不合法')`），**两处校验都在任何 prisma 调用之前**。
- `updatedAt` 一律 `toISOString()` 下发。
- 依赖注入：`prisma` 已在 Task 1 的 `OpsServiceDeps` 内；生产 `AdminModule` 的 `useFactory` 把 `PrismaService` 塞进 deps 对象（见 Task 4）。

- [ ] **Step 4: 跑测试确认绿**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.service.spec.ts`
Expected: PASS（14 tests）

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/admin/ops/ops.service.ts apps/api/src/modules/admin/ops/ops.service.spec.ts
git commit -m "feat(admin-ops): ALERT_SMS_TO 读写单键白名单（服务端值域校验，非法键/值不触库）"
```

---

### Task 4: 控制器四端点 + 模块接线

**Files:**
- Create: `apps/api/src/modules/admin/ops/ops.controller.ts`
- Create: `apps/api/src/modules/admin/ops/ops.controller.spec.ts`
- Modify: `apps/api/src/modules/admin/admin.module.ts`

**Interfaces:**
- Consumes: Task 1–3 的 `OpsService` 全部方法
- Produces: `OpsController`，路由 `api/admin/ops`，四个 handler：`status()`、`logs(@Query('name'))`、`getSettings()`、`putSettings(@Body())`

- [ ] **Step 1: 写失败测试（路由透传 + 非法 name 400）**

```ts
import { Test } from '@nestjs/testing';
import { OpsController } from './ops.controller';
import { OpsService } from './ops.service';

it('logs 把 name 透传给 service；非法 name 由 service 抛 BadRequest', async () => {
  const service = { readLog: vi.fn().mockRejectedValue(new BadRequestException('未知日志')) };
  const mod = await Test.createTestingModule({ controllers: [OpsController], providers: [{ provide: OpsService, useValue: service }] }).compile();
  const c = mod.get(OpsController);
  await expect(c.logs('../.env')).rejects.toThrow('未知日志');
  expect(service.readLog).toHaveBeenCalledWith('../.env');
});

it('status/settings 三端点各自转发到 service 且不吞错', async () => {
  const service = { collectStatus: vi.fn().mockResolvedValue({}), readAlertSmsTo: vi.fn().mockResolvedValue({ value: '', updatedAt: null }), writeAlertSmsTo: vi.fn().mockResolvedValue({ value: '', updatedAt: null }) };
  const mod = await Test.createTestingModule({ controllers: [OpsController], providers: [{ provide: OpsService, useValue: service }] }).compile();
  const c = mod.get(OpsController);
  await c.status();
  await c.getSettings();
  await c.putSettings({ key: 'ALERT_SMS_TO', value: '' });
  expect(service.collectStatus).toHaveBeenCalled();
  expect(service.readAlertSmsTo).toHaveBeenCalled();
  expect(service.writeAlertSmsTo).toHaveBeenCalledWith({ key: 'ALERT_SMS_TO', value: '' });
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.controller.spec.ts`
Expected: FAIL with `Cannot find module './ops.controller'`

- [ ] **Step 3: 实现控制器 + 接线**

```ts
@Controller('api/admin/ops')
export class OpsController {
  constructor(@Inject(OpsService) private readonly service: OpsService) {}
  @Get('status') status() { return this.service.collectStatus(); }
  @Get('logs') logs(@Query('name') name: string) { return this.service.readLog(name); }
  @Get('settings') getSettings() { return this.service.readAlertSmsTo(); }
  @Put('settings') putSettings(@Body() body: { key?: string; value?: string }) { return this.service.writeAlertSmsTo(body); }
}
```

`admin.module.ts`：`controllers` 数组加 `OpsController`；`providers` 加一个工厂 provider（`OpsService` 的 deps 需要 `PrismaService`，而类 provider 无法注入对象字面量）：

```ts
{
  provide: OpsService,
  inject: [PrismaService],
  useFactory: (prisma: PrismaService) => new OpsService({
    prisma,
    root: process.env.FLOWWEB_ROOT ?? path.resolve(__dirname, '../../../../..'),
    backupDir: process.env.OPS_BACKUP_DIR ?? '/home/ubuntu/backups',
    now: () => Date.now(),
    execFileFn: (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 5_000 }),
    readFileFn: (p) => readFileSync(p, 'utf8'),
    readdirFn: (p) => readdirSync(p, { withFileTypes: true }).map((d) => ({ name: d.name, isDirectory: () => d.isDirectory(), mtimeMs: statSync(path.join(p, d.name)).mtimeMs })),
    realpathFn: (p) => realpathSync(p),
  }),
}
```

**注意**：`root`/`backupDir` 两处 `process.env` 读点在 `useFactory` 体里，census ㉒ 会按文件计数——Task 5 的白名单条目必须同时登记 `FLOWWEB_ROOT: 1` 与 `OPS_BACKUP_DIR: 1`，且登记在 `admin.module.ts` 名下（不是 `ops.service.ts`）。**不新增守卫**（spec §2）。`PrismaService` 由全局 `PrismaModule` 提供。

- [ ] **Step 4: 跑测试确认绿 + DI 装配冒烟**

Run: `pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/ops.controller.spec.ts`
Expected: PASS（2 tests）

Run: `pnpm --filter @flowweb/api exec vitest run src/di-smoke.int.spec.ts`（需 `DATABASE_URL`；无则 skip）
Expected: PASS 或全 skip——`AdminModule compile` 用例会把新控制器实例化，DI 破损在此显形。

**本步之后 census ㉒ 会红**（工厂里的 `FLOWWEB_ROOT`/`OPS_BACKUP_DIR` 两个读点尚未登记）——**不在本任务修**，Task 5 专门处理；不要在这一步跑 `pnpm verify` 并因此回退。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/admin/ops/ops.controller.ts apps/api/src/modules/admin/ops/ops.controller.spec.ts apps/api/src/modules/admin/admin.module.ts
git commit -m "feat(admin-ops): 四端点控制器与 AdminModule 接线（不新挂守卫，靠全局 AuthGuard+AdminGuard）"
```

---

### Task 5: `FLOWWEB_ROOT` env 键 + census ㉒ 登记

**Files:**
- Modify: `apps/api/src/config/env.ts`（schema 区域，`SENTRY_DSN` 附近）
- Modify: `apps/api/src/modules/admin/ops/ops.service.ts`（读取该键）
- Modify: `scripts/check-collab-census.mjs`（`ENV_READ_WHITELIST`）

**Interfaces:**
- Produces: `env.ts` schema 新增 `FLOWWEB_ROOT: z.string().optional()` 与 `OPS_BACKUP_DIR: z.string().optional()`；两个键的实际读取点都在 `admin.module.ts` 的 `OpsService` 工厂里（`ops.service.ts` 只接收 `deps`，不读 env）。

- [ ] **Step 1: 写失败测试（census 会红）**

先在 `admin.module.ts` 加工厂（含两处 `process.env` 读取），不登记白名单，跑：

Run: `node scripts/check-collab-census.mjs`
Expected: FAIL，㉒ 组报 `白名单外未登记直读 apps/api/src/modules/admin/admin.module.ts FLOWWEB_ROOT ×1` 与 `OPS_BACKUP_DIR ×1`

- [ ] **Step 2: 跑测试确认红**

上一步即红相记录（census 组号与消息原文进 commit 说明）。

- [ ] **Step 3: 登记白名单 + env schema**

1. `scripts/check-collab-census.mjs` 的 `ENV_READ_WHITELIST` 加：

```ts
'apps/api/src/modules/admin/admin.module.ts': {   // 管理后台运维看板：OpsService 工厂装配期读（日志根/备份目录——同值键，两进程共读，非分叉）
  FLOWWEB_ROOT: 1, OPS_BACKUP_DIR: 1,
},
```

2. `apps/api/src/config/env.ts` 的 schema 里加两行（与 `SENTRY_DSN` 同段）：

```ts
FLOWWEB_ROOT: z.string().optional(),      // 运维看板：日志根（缺省=从 admin.module.ts 上溯五层到仓根）
OPS_BACKUP_DIR: z.string().optional(),    // 运维看板：备份目录（缺省 /home/ubuntu/backups）
```

3. 工厂里的两处读点是唯一读点（census 计数 1/1 才匹配白名单）。

- [ ] **Step 4: 跑门禁确认绿**

Run: `node scripts/check-collab-census.mjs`
Expected: PASS，㉒ 组计数与白名单一致

Run: `node scripts/check-ecosystem.mjs`
Expected: OK（`FLOWWEB_ROOT` 不进 ecosystem env 块——它是同值键）

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/config/env.ts apps/api/src/modules/admin/ops/ops.service.ts scripts/check-collab-census.mjs
git commit -m "feat(admin-ops): FLOWWEB_ROOT 入 env schema+census ㉒ 白名单（日志根缺省回退仓根）"
```

---

### Task 6: 巡检脚本收件号改读 `SystemSetting`

**Files:**
- Modify: `scripts/check-collab-health.mjs`
- Modify: `scripts/check-collab-health.test.mjs`

**Interfaces:**
- Produces: `export function readAlertSmsToFromDb(psqlFn): string | null`（事务性读取，失败返回 `null`）；`makeSmsSender(env, reqFromApi, alertTo)` 第三参改为**必传的收件号来源**（`null` = 不发）。

- [ ] **Step 1: 写失败测试**

```ts
test('收件号只读 SystemSetting：库里有号码则 makeSmsSender 用它发送', async () => {
  const sent = [];
  const psqlFn = () => '13800000000\n';
  const alertTo = readAlertSmsToFromDb(psqlFn);
  expect(alertTo).toBe('13800000000');
  const sender = makeSmsSender({ TENCENT_SMS_SECRET_ID: 'a', TENCENT_SMS_SECRET_KEY: 'b', TENCENT_SMS_SDK_APP_ID: 'c', TENCENT_SMS_SIGN_NAME: 'd' }, () => ({ sms: { v20210111: { Client: class { constructor() {} SendSms = async () => ({ SendStatusSet: [{ Code: 'Ok' }] }); } } } }), alertTo);
  expect(sender).not.toBeNull();
  await sender('p0-check', 'x');
});

test('收件号库空则不构造 sender（不发短信，退出码规则不变）', () => {
  expect(readAlertSmsToFromDb(() => '\n')).toBeNull();
  expect(makeSmsSender({}, () => { throw new Error('不应构造 SDK'); }, null)).toBeNull();
});

test('收件号查询失败折 null——psql 不存在不导致结构性 exit 2', () => {
  expect(readAlertSmsToFromDb(() => { throw new Error('ENOENT'); })).toBeNull();
});

test('脚本不再读 process.env.ALERT_SMS_TO', () => {
  const src = readFileSync(path.join(ROOT, 'scripts/check-collab-health.mjs'), 'utf8');
  assert.ok(!/process\.env\.ALERT_SMS_TO|env\.ALERT_SMS_TO/.test(src), '收件号唯一来源=SystemSetting 表');
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `node --test scripts/check-collab-health.test.mjs`
Expected: FAIL with `readAlertSmsToFromDb is not a function`

- [ ] **Step 3: 实现**

1. 新增导出：

```js
/** 收件号唯一来源=SystemSetting 表（spec §3.3）。psql 采集注入可测；失败返回 null（不发短信）。 */
export function readAlertSmsToFromDb(runPsql = defaultPsql) {
  try {
    const out = runPsql("SELECT value FROM \"SystemSetting\" WHERE key = 'ALERT_SMS_TO'");
    const v = String(out ?? '').trim();
    return v === '' ? null : v;
  } catch { return null; }
}
```

`defaultPsql` 复用 `archiverQuery` 同款 `execFileSync('/usr/bin/psql', ['-tA', '-c', sql], { env: {PGHOST, PGPORT, PGDATABASE, PGUSER}, timeout: 10_000 })`——把两个查询的 `execFileSync` 抽成一个内部 helper，避免第二份 env 默认值。

2. `makeSmsSender(env, reqFromApi, alertTo)`：`if (!alertTo) return null;`；`PhoneNumberSet: [alertTo]`；删掉 `env.ALERT_SMS_TO` 读取。
3. `ENV_KEYS` 数组删 `'ALERT_SMS_TO'`（它不再从 `.env` 读）。
4. `main` 分支：`makeSmsSender(env, null, readAlertSmsToFromDb())`。
5. 头注第 12 行「ALERT_SMS_TO 未设→SMS 跳过」改写为「SystemSetting 表无号码→SMS 跳过」。

- [ ] **Step 4: 跑测试确认绿**

Run: `node --test scripts/check-collab-health.test.mjs`
Expected: PASS（既有 48 + 新增 4）

- [ ] **Step 5: Commit**

```bash
git add scripts/check-collab-health.mjs scripts/check-collab-health.test.mjs
git commit -m "feat(ops): 巡检收件号改读 SystemSetting 单源（库空/psql 缺失均不发短信，不阻断 exit 码）"
```

---

### Task 7: 前端 API 包装 + `OpsPage` 三块

**Files:**
- Modify: `apps/web/src/api/adminApi.ts`
- Create: `apps/web/src/pages/admin/pages/OpsPage.tsx`
- Test: `apps/web/src/pages/admin/pages/OpsPage.test.tsx`

**Interfaces:**
- Produces（adminApi.ts）：

```ts
export interface OpsProbe<T> { ok: true; value: T } | { ok: false; error: string }
export interface OpsStatus { health: OpsProbe<{ mtimeMs: number; ageSeconds: number }>; backups: OpsProbe<{ dailyMaxMtimeMs: number | null; baseMaxMtimeMs: number | null }>; disk: OpsProbe<{ usedPct: number }>; archive: OpsProbe<{ archiveMode: string; failedCount: number; lastArchivedAtMs: number | null }>; process: OpsProbe<{ activeState: string; memoryMax: string }>; cron: OpsProbe<{ health: boolean; dump: boolean; base: boolean }> }
export type OpsLogName = 'collab-health' | 'pg-dump' | 'pg-basebackup';
export interface OpsLogResult { name: OpsLogName; content: string; missing: boolean; truncated: boolean }
export async function fetchOpsStatus(): Promise<OpsStatus>;
export async function fetchOpsLog(name: OpsLogName): Promise<OpsLogResult>;
export async function fetchOpsSettings(): Promise<{ value: string; updatedAt: string | null }>;
export async function saveOpsSettings(value: string): Promise<{ value: string; updatedAt: string }>;
```

- [ ] **Step 1: 写失败测试**

```tsx
// apps/web/src/pages/admin/pages/OpsPage.test.tsx
vi.mock('@/api/adminApi', async (orig) => ({
  ...(await orig<typeof import('@/api/adminApi')>()),
  fetchOpsStatus: vi.fn().mockResolvedValue({
    health: { ok: true, value: { mtimeMs: 0, ageSeconds: 30 } },
    backups: { ok: true, value: { dailyMaxMtimeMs: 0, baseMaxMtimeMs: null } },
    disk: { ok: true, value: { usedPct: 42 } },
    archive: { ok: true, value: { archiveMode: 'on', failedCount: 0, lastArchivedAtMs: null } },
    process: { ok: true, value: { activeState: 'active', memoryMax: '2306867200' } },
    cron: { ok: true, value: { health: true, dump: false, base: true } },
  }),
  fetchOpsLog: vi.fn().mockResolvedValue({ name: 'collab-health', content: 'hello-log', missing: false, truncated: false }),
  fetchOpsSettings: vi.fn().mockResolvedValue({ value: '13800000000', updatedAt: '2026-12-01T00:00:00.000Z' }),
  saveOpsSettings: vi.fn().mockResolvedValue({ value: '13900000000', updatedAt: '2026-12-01T00:00:00.000Z' }),
}));

it('三块都渲染：状态卡、三个日志标签、收件号输入', async () => {
  render(<MemoryRouter><AntdApp><OpsPage /></AntdApp></MemoryRouter>);
  expect(await screen.findByText('巡检')).toBeTruthy();
  expect(screen.getByText('备份')).toBeTruthy();
  expect(screen.getByText('磁盘')).toBeTruthy();
  for (const t of ['巡检日志', 'dump 日志', 'base 备份日志']) expect(screen.getByText(t)).toBeTruthy();
  expect(screen.getByLabelText('收件号')).toBeTruthy();
});

it('保存只提交一个值（fetchOpsSettings 预填后改值→saveOpsSettings 收到同一字符串）', async () => {
  const user = userEvent.setup();
  render(<MemoryRouter><AntdApp><OpsPage /></AntdApp></MemoryRouter>);
  const input = await screen.findByLabelText('收件号');
  await user.clear(input);
  await user.type(input, '13900000000');
  await user.click(screen.getByText('保存'));
  const { saveOpsSettings } = await import('@/api/adminApi');
  await waitFor(() => expect(saveOpsSettings).toHaveBeenCalledWith('13900000000'));
  expect(vi.mocked(saveOpsSettings).mock.calls[0]).toHaveLength(1);
});

it('某块 ok:false 时显示该块错误、其余块仍在（页面不死）', async () => {
  const { fetchOpsStatus } = await import('@/api/adminApi');
  // 独立夹具直接给定，不依赖上一次 mock 实现的返回值
  vi.mocked(fetchOpsStatus).mockResolvedValueOnce({
    health: { ok: true, value: { mtimeMs: 0, ageSeconds: 30 } },
    backups: { ok: true, value: { dailyMaxMtimeMs: 0, baseMaxMtimeMs: null } },
    disk: { ok: false, error: '这台环境没有' },
    archive: { ok: false, error: '这台环境没有' },
    process: { ok: true, value: { activeState: 'active', memoryMax: '2306867200' } },
    cron: { ok: true, value: { health: true, dump: true, base: true } },
  } as any);
  render(<MemoryRouter><AntdApp><OpsPage /></AntdApp></MemoryRouter>);
  expect(await screen.findByText('这台环境没有')).toBeTruthy();
  expect(screen.getByText('巡检')).toBeTruthy();
});

it('非法号码：前端提示且不发请求（服务端仍会再校验）', async () => {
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
Expected: FAIL with `Cannot find module './OpsPage'`

- [ ] **Step 3: 实现 `adminApi.ts` 四个包装 + `OpsPage.tsx`**

`adminApi.ts` 四个函数一律 `apiFetch('/admin/ops/...')`，`saveOpsSettings` 的 body 是 `JSON.stringify({ key: 'ALERT_SMS_TO', value })`。

`OpsPage.tsx` 结构：
- `PageContainer` 标题「运维看板」。
- `Card` 网格：六块状态，每块显示 `ok ? 值 : error`；`health.ageSeconds > 900` 时该块标题红（spec §3.1「超过 15 分钟标红」）。
- `Tabs` 三个日志标签，`content` 放 `<pre>`；到顶/尾部按需，`missing` 时显示「文件不存在」。
- `Form` 一个 `Input`（`label="收件号"`）+ 保存按钮；前端校验 `^\+?[0-9]{6,20}$|^$`，不合法 `message.error` 且不发请求。
- `systemctl`/`df`/`crontab`/`psql` 不可用导致的 `ok:false` 直接显示 error 文案（服务端已折好）。
- 只读配置区按 spec §4 表格渲染 `archive_mode`/cron/`MemoryMax`/`trafficTier` 的改道说明。

- [ ] **Step 4: 跑测试确认绿**

Run: `pnpm --filter @flowweb/web exec vitest run src/pages/admin/pages/OpsPage.test.tsx`
Expected: PASS（4 tests）

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/api/adminApi.ts apps/web/src/pages/admin/pages/OpsPage.tsx apps/web/src/pages/admin/pages/OpsPage.test.tsx
git commit -m "feat(admin-web): 运维看板页三块（状态/日志/收件号）+ adminApi 四包装"
```

---

### Task 8: 侧栏与路由接线

**Files:**
- Modify: `apps/web/src/pages/admin/AdminLayout.tsx`
- Modify: `apps/web/src/router.tsx`
- Modify: `apps/web/src/pages/admin/AdminLayout.test.tsx`

**Interfaces:**
- Produces: 菜单项 `{ path: '/admin/ops', name: '运维看板', icon: <DashboardOutlined /> }`；路由 `{ path: 'ops', element: <OpsPage /> }`

- [ ] **Step 1: 写失败测试**

```tsx
it('侧栏含「运维看板」且指向 /admin/ops', async () => {
  render(<MemoryRouter initialEntries={['/admin/ops']}><AdminLayout /></MemoryRouter>);
  const link = await screen.findByRole('link', { name: /运维看板/ });
  expect(link.getAttribute('href')).toBe('/admin/ops');
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `pnpm --filter @flowweb/web exec vitest run src/pages/admin/AdminLayout.test.tsx`
Expected: FAIL（找不到「运维看板」）

- [ ] **Step 3: 接线**

1. `AdminLayout.tsx`：菜单数组在「参数配置」后加一行；从 `@ant-design/icons` 补 `DashboardOutlined`。
2. `router.tsx`：补 `const OpsPage = lazy(() => import('@/pages/admin/pages/OpsPage'));`，`children` 里在 `content/video-works` 后加 `{ path: 'ops', element: <OpsPage /> }`。

- [ ] **Step 4: 跑测试确认绿**

Run: `pnpm --filter @flowweb/web exec vitest run src/pages/admin/AdminLayout.test.tsx src/pages/admin/pages/OpsPage.test.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/pages/admin/AdminLayout.tsx apps/web/src/router.tsx apps/web/src/pages/admin/AdminLayout.test.tsx
git commit -m "feat(admin-web): 侧栏「运维看板」+ /admin/ops 路由"
```

---

### Task 9: 出口门与文档回写

**Files:**
- Modify: `docs/superpowers/collab-ops-runbook.md`（§6 SMS 段：收件号来源改为页面/`SystemSetting`）
- Modify: `docs/superpowers/full-stack-backup.md`（若 §5.4 相关句提到 `ALERT_SMS_TO` 环境变量则同步）
- Modify: `scripts/deploy-sh-pgrestore.test.mjs` 或 `scripts/clear-bull-prefix.test.mjs`（二选一，加一条文档断言：runbook 不再把 `ALERT_SMS_TO` 写成 `.env` 配置项）

**Interfaces:**
- Consumes: Task 6 的行为变更（这是文档必须同步的理由）

- [ ] **Step 1: 写失败测试**

```js
test('runbook：ALERT_SMS_TO 唯一写入点=运维看板/SystemSetting，不再是 .env 配置项', () => {
  const rb = readFileSync(path.join(ROOT, 'docs/superpowers/collab-ops-runbook.md'), 'utf8');
  assert.match(rb, /SystemSetting|运维看板/, '收件号新来源必须写进 runbook');
  // `.env` 新键清单那句不得再把 ALERT_SMS_TO 列为 .env 键
  assert.ok(!/\.env.*新键.*`ALERT_SMS_TO`/.test(rb), '.env 新键清单不得仍列 ALERT_SMS_TO');
});
```

- [ ] **Step 2: 跑测试确认红**

Run: `node --test scripts/clear-bull-prefix.test.mjs`（或放你选中的那个文件）
Expected: FAIL（runbook 仍把 `ALERT_SMS_TO` 列为 `.env` 新键）

- [ ] **Step 3: 改文档**

1. `collab-ops-runbook.md:227` 的 `.env` 新键清单删掉 `ALERT_SMS_TO`，并把它的说明移到 §6 SMS 段：收件号在「运维看板」页写入 `SystemSetting`，巡检脚本只读该行；`.env` 里若还有旧值不再生效。
2. `collab-ops-runbook.md:374` 的「`ALERT_SMS_TO` 未设→SMS 跳过」改为「`SystemSetting` 无号码→SMS 跳过」。
3. `collab-ops-runbook.md:385` 的红⑦ SMS 实弹步骤：①改为「运维看板页保存测试号码」；⑤改为「在运维看板页恢复生产号码」。

- [ ] **Step 4: 跑门禁确认绿**

Run: `node --test scripts/clear-bull-prefix.test.mjs`
Expected: PASS

Run: `node scripts/doc-gate.mjs`
Expected: PASS（若报 `[canonical-drift]`，按既有惯例跑 `node scripts/doc-gate.mjs --write-canonical` 后复跑确认，并在 commit 说明中注明）

Run: `pnpm verify:fast`
Expected: PASS（16 步，汇总行 `verify-chain: PASS`）

- [ ] **Step 5: Commit**

```bash
git add docs/superpowers/collab-ops-runbook.md scripts/clear-bull-prefix.test.mjs
git commit -m "docs(ops): 收件号唯一写入点改运维看板/SystemSetting；runbook 三处同步+文档断言"
```

---

### Task 10: 出口验证（人工门）

- [ ] **Step 1: 全量门禁**

Run: `pnpm verify`
Expected: 全步 PASS；`bench-load-smoke` / `api-test-heavy` 若红，先查 `gate-evidence/registered-flakes.md` 是否在册，安静重跑一次；仍红则停下报告。

- [ ] **Step 2: 定向测试汇总**

Run:
```bash
pnpm --filter @flowweb/api exec vitest run src/modules/admin/ops/
pnpm --filter @flowweb/web exec vitest run src/pages/admin/
node --test scripts/check-collab-health.test.mjs scripts/clear-bull-prefix.test.mjs
```
Expected: 全 PASS。

- [ ] **Step 3: 启动真实页面冒烟（开发机）**

Run: `pnpm --filter @flowweb/api start:dev` + `pnpm --filter @flowweb/web dev`，以平台 ADMIN 登录后访问 `/admin/ops`。
Expected: 六块全部渲染；`disk`/归档/进程/cron 在 Windows 开发机上显示「这台环境没有」而不是页面崩溃；三个日志标签可切换；保存一个测试号码后 `GET /api/admin/ops/settings` 读回同值。

- [ ] **Step 4: 报告出口状态**

写出：`pnpm verify` 步数结论、定向用例数、真实页面三块可见性、`/api/admin/ops/settings` 读回值。不放宽任何判据。

---

## Self-Review

**1. Spec coverage**

| spec 节 | 覆盖任务 |
|---|---|
| §2 路由/接口前缀/守卫复用 | Task 4（控制器前缀）+ Task 8（路由） |
| §3.1 状态六块 | Task 1 |
| §3.1 末段「开发机显示这台环境没有」 | Task 1（每块独立 catch）+ Task 7（前端渲染 error） |
| §3.2 日志三 id/realpath/末 500 行/256KB/missing | Task 2 |
| §3.2「不回传连接串与密钥」 | Task 1 Step 1 最后一条断言（JSON 不含敏感键）+ Task 2 只读白名单文件 |
| §3.3 单键读写/值域 | Task 3 |
| §3.3 巡检脚本改读表/不回退 env | Task 6 |
| §4 只读配置与改道文案 | Task 7 Step 3 |
| §5 实现边界（execFile 写死/超时 5s/不改 collab/不加告警通道） | Global Constraints + Task 1/2 |
| §6 六条测试 | Task 1–4、6、7 各自的 Red 步骤 |
| §7 非目标 | Global Constraints（不改 collab、不加监控栈） |

**2. Step scan**：所有代码步给的是签名 + 断言，body 只在算法不被签名/测试决定时出现（`readLog` 的截断算法、`collectStatus` 的分块解析）。没有「处理边界情况」这类空步。

**3. Type consistency**：`OpsProbe<T>` 在 api 与 web 两边同形；`OpsLogName` 联合类型与 `OPS_LOG_FILES` 键集合一致；`readAlertSmsTo` 返回 `updatedAt: string | null`，前端类型同。`makeSmsSender` 第三参在 Task 6 内改签名，无其他地方调用（已 grep 确认只有 `main` 分支一处）。

**4. Review Focus coverage**：五条分别由 Task 5（FLOWWEB_ROOT/census）、Task 6（psql 通道/零依赖）、Task 1+6（psql 不存在折失败）、Task 1+7（systemctl/df/crontab 不存在）、Task 3（服务端校验）承载。

**5. Proportion**：10 任务、约 460 行；spec 104 行。plan 比 spec 长主要因为每条断言都写了可执行代码，但无整段程序转录——`ops.service.ts` 的六个采集器只给了解析契约，未写 body。
