# 备份采集 readdir/stat 瞬时窗 Implementation Plan（v2）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让运维看板的备份采集在「列目录成功、但某个条目在遍历中消失」时跳过该条目，而不是把整块备份面板判成「这台环境没有」。

**Architecture:** 把 `admin.module.ts:63` 内联的 `readdirFn` 实现提取成 `apps/api/src/modules/admin/ops/readdir.ts` 的 `readBackupEntries()`（因为内联在模块装饰器工厂里的函数测不到），先用**原样照抄的旧函数体**跑红，再用 `statSync(path, { throwIfNoEntry: false })` + `flatMap` 跳过消失条目。`readDirProbe` 的三分类、`maxMtime`、三句文案、`scripts/` 全部冻结。

**Tech Stack:** NestJS 10.4.18 + TypeScript 5（target ES2022）、vitest 2（默认单测池）、node:fs。

**Spec:** `docs/superpowers/specs/2026-12-03-admin-ops-readdir-stat-window-design.md`（v2 定案，commit `55ff6825`）

**版本史**：v1（`44c32ccc`）→ v2（用户 2026-12-03 审阅后五处收口）：①Task 4 边界预期的文件集改正——`55ff6825..HEAD` 区间里第四份文件是**计划本身**（`44c32ccc`），不是 spec 勘误；代码面仍是三份。②Review Focus 第 2 条（`EACCES` 仍须抛出）改指 Task 2 第 4 例——第 4 例钉的正是「`readdirSync` 的 ENOENT 不被吞」；spec §5.2 只有四条测试，不为 EACCES 单加一例。③第 2 例的 mtime 断言从「有限且大于 0」改成与 `statSync` 逐项相等。④技术栈 NestJS 11 → 10.4.18（仓库实际版本；本批不碰 Nest API）。⑤Task 4 的 `cd /d/flowweb` 是 Git Bash 写法，执行时用仓根 `D:\flowweb`。

## Global Constraints

- **行为只改一处**：遍历「列出名字 → 逐个取 mtime」对「条目消失」的处理。`readDirProbe` 的分类逻辑、`maxMtime` 的匹配规则、三句固定失败文案**全部不动**。
- **代码面封闭在这四笔**：新建 `apps/api/src/modules/admin/ops/readdir.ts`、`admin.module.ts:63` 改 `readdirFn: readBackupEntries,`、`admin.module.ts:3` 补 import 并删闲置的 `readdirSync`、新建 `apps/api/src/modules/admin/ops/readdir.spec.ts`。**不多一笔**。
- **`statSync` 必须留在 `admin.module.ts:3` 的 import 里**：同工厂的 `statFn`（`:65`）仍在用它。改后是 `import { realpathSync, statSync } from 'node:fs';`。
- **目录不存在仍抛 ENOENT**：`readdirSync` 本身抛，这一步不动——那是 `readDirProbe` 判「这台环境没有」的唯一依据。
- **只窄化「不存在」**：用 `throwIfNoEntry: false` 返回 `undefined` 后跳过；**不许**用 `try/catch` 吞错（那会把 `EACCES`/`ELOOP`/`ENOTDIR` 一起静默降级）。
- **红相必须判到成因**：旧实现下错误对象的 `code === 'ENOENT'`。`symlinkSync` 抛 `EPERM` 是**夹具失败**，不得记成红。
- **TDD 三步顺序固定**：① 纯搬移（函数体原样照抄旧表达式）→ ② 写测试并跑出真红 → ③ 才改函数体。不许先改函数体再补测试。
- **不加环境变量、不加配置项、不加重试参数**；不改 `check-collab-health.mjs` 任何一行（`:588` 由 admin-ops §3.3 冻结，`:589` 由本 spec §3.4 裁定不修）。
- 不新增 int 文件，`MIN_TOTAL` 维持 281；`trafficTier` 维持 `dev-test`；本批不含 T34、不含改档。

## Review Focus

1. **红相是不是行为红**：搬移后、改函数体前，那条悬空符号链接测试必须因 `code === 'ENOENT'` 而红，且其余三条绿。
2. **窄化有没有过宽**：`EACCES` 等仍须抛出（不被跳过），否则「采集失败」会退化成「看起来正常」。判据是函数体不用 `try/catch`，且 `throwIfNoEntry: false` 只把 ENOENT 变成 `undefined`；spec §5.2 固定四条测试，不为 EACCES 单加一例（Task 2 第 4 例钉的是「`readdirSync` 的 ENOENT 不被吞」，与本条同源）。
3. **目录不存在仍归 envMissing**：`readdirSync` 的 ENOENT 不得被吞。
4. **import 收敛正确**：`readdirSync` 删掉、`statSync` 留着并仍被 `statFn` 使用（tsc 与 eslint 都会抓未使用/未定义）。
5. **零越界**：`ops.service.ts`、`scripts/` 零 diff。

---

## File Structure

| 文件 | 责任 |
|---|---|
| `apps/api/src/modules/admin/ops/readdir.ts`（新建） | `readBackupEntries(p)`：单次 `readdirSync` + 逐条 `statSync(..., { throwIfNoEntry: false })`，跳过消失条目 |
| `apps/api/src/modules/admin/ops/readdir.spec.ts`（新建） | 四条真 fs 测试（悬空链接/正常/空目录/目录不存在） |
| `apps/api/src/modules/admin/admin.module.ts` | `:63` 改为引用新函数；`:3` 的 import 删 `readdirSync`、留 `statSync`；补新函数的 import |

---

### Task 1: 纯搬移（行为零变化）

**Files:**
- Create: `apps/api/src/modules/admin/ops/readdir.ts`
- Modify: `apps/api/src/modules/admin/admin.module.ts`（`:3` import、`:63` 引用）

**Interfaces:**
- Consumes: 无
- Produces: `readBackupEntries(p: string): Array<{ name: string; isDirectory(): boolean; mtimeMs: number }>`（函数体仍是旧的 `map` + 裸 `statSync`）

- [ ] **Step 1: 建 `readdir.ts`，函数体原样照抄旧表达式**

```ts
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
```

**注意**：这一步**故意保留**裸 `statSync`（无 `throwIfNoEntry`）、保留 `.map`。行为与搬移前逐字等价——这是让下一步的红相成因唯一确定的前提。

- [ ] **Step 2: 改 `admin.module.ts` 的 import**

`:3` 现在是：

```ts
import { readdirSync, realpathSync, statSync } from 'node:fs';
```

改成：

```ts
import { realpathSync, statSync } from 'node:fs';
```

`statSync` **不能删**——`:65` 的 `statFn` 仍在用它。

在同处补新函数的 import（与 `:8` 的 `./ops/ops.service` 一组）：

```ts
import { readBackupEntries } from './ops/readdir';
```

- [ ] **Step 3: 改 `:63` 引用新函数**

```ts
        readdirFn: readBackupEntries,
```

其余 provider 键（`readFileFn`、`realpathFn`、`statFn`、`execFileFn`、`prisma`、`root`、`backupDir`、`now`）**一字不动**。

- [ ] **Step 4: 确认行为零变化（tsc + lint + 既有测试）**

Run:
```bash
cd apps/api && pnpm exec tsc -p tsconfig.json --noEmit && pnpm exec tsc -p tsconfig.spec.json --noEmit
cd /d/flowweb && pnpm --filter @flowweb/api exec eslint "src/modules/admin/**/*.ts"
```

Expected: 两条 tsc 零错误；eslint 无 error（warning 不计）。

Run: `cd apps/api && pnpm exec vitest run src/modules/admin/ops/ops.service.spec.ts`

Expected: **全绿，与改动前一致**（`readdirFn` 在单测里是被 mock 的，搬移不影响它；这条命令是为了确认搬移没碰坏该文件的其它断言）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/admin/ops/readdir.ts apps/api/src/modules/admin/admin.module.ts
git commit -m "refactor(admin-ops): readdirFn 提取为 ops/readdir.ts 的 readBackupEntries（纯搬移，行为零变化）"
```

---

### Task 2: 写四条测试，跑出真红

**Files:**
- Create: `apps/api/src/modules/admin/ops/readdir.spec.ts`

**Interfaces:**
- Consumes: Task 1 的 `readBackupEntries`（当前是旧行为）
- Produces: 四条测试；其中第 1 条在旧行为下必红

- [ ] **Step 1: 写测试文件**

```ts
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
        throw new Error('夹具不可用：本机无法创建符号链接（EPERM）——不得记为本用例红');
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
```

- [ ] **Step 2: 跑红相并记录**

Run: `cd apps/api && pnpm exec vitest run src/modules/admin/ops/readdir.spec.ts`

Expected（旧行为）：

| 用例 | 红相 |
|---|---|
| 1 悬空链接跳过 | **红**：`readBackupEntries` 抛错，内层断言 `code === 'ENOENT'` 通过，随后 `throw e` 让用例失败 |
| 2 正常目录 | 绿 |
| 3 空目录 | 绿 |
| 4 目录不存在 | 绿（旧行为本来就抛 ENOENT） |

**把每例实际 pass/fail 与失败消息原文记进报告。** 若第 1 条以「夹具不可用：EPERM」失败，那是夹具问题，不是行为红——报告里必须如实写明并停下（本机与 CI 都能建悬空链接，正常不会走到这条）。

- [ ] **Step 3: Commit（测试先入库，红着）**

```bash
git add apps/api/src/modules/admin/ops/readdir.spec.ts
git commit -m "test(admin-ops): readBackupEntries 四例红测（悬空链接一条对着旧行为应红）"
```

`pnpm verify` 此刻会红（`api-test` 步含该文件且第 1 例红）——这是设计内，Task 3 消掉。

---

### Task 3: 改函数体，转绿

**Files:**
- Modify: `apps/api/src/modules/admin/ops/readdir.ts`

**Interfaces:**
- Consumes: Task 2 的红测
- Produces: `readBackupEntries` 跳过消失条目；其余行为不变

- [ ] **Step 1: 函数体改为 `flatMap` + `throwIfNoEntry: false`**

```ts
/** 备份目录条目（name + mtime）。遍历期间消失的条目跳过——备份轮转（rm）与原子发布（mv）
 *  落在这个窗里时 statSync 会抛 ENOENT，那不代表目录不存在（目录由 readdirSync 成功证明存在）。
 *  只窄化「不存在」：throwIfNoEntry 不吞 EACCES/ELOOP/ENOTDIR，那些仍照抛（→ 采集失败）。 */
export function readBackupEntries(p: string): Array<{ name: string; isDirectory(): boolean; mtimeMs: number }> {
  return readdirSync(p, { withFileTypes: true }).flatMap((d) => {
    const st = statSync(path.join(p, d.name), { throwIfNoEntry: false });
    return st === undefined ? [] : [{ name: d.name, isDirectory: () => d.isDirectory(), mtimeMs: st.mtimeMs }];
  });
}
```

- [ ] **Step 2: 跑绿**

Run: `cd apps/api && pnpm exec vitest run src/modules/admin/ops/readdir.spec.ts`

Expected: **4/4 绿**，输出无警告。

- [ ] **Step 3: 确认既有备份面板测试不受影响**

Run: `cd apps/api && pnpm exec vitest run src/modules/admin/ops/`

Expected: 全绿（含 `ops.service.spec.ts`、`ops.controller.spec.ts`、`exec-file.spec.ts`）。

- [ ] **Step 4: Commit**

```bash
git add apps/api/src/modules/admin/ops/readdir.ts
git commit -m "fix(admin-ops): readBackupEntries 跳过遍历中消失的条目——throwIfNoEntry:false 只窄化 ENOENT"
```

---

### Task 4: 全量验收

**Files:** 无（只跑门禁）

- [ ] **Step 1: 定向确认**

```bash
cd D:/flowweb && node scripts/doc-gate.mjs
cd D:/flowweb && node scripts/check-spec-consistency.mjs
cd D:/flowweb && node scripts/check-int-coverage.mjs
```

Expected: 三道都 exit 0（`check-int-coverage` 读 `apps/api/int.json`；`MIN_TOTAL` 未变、本次无新增 int 文件，应仍绿）。

- [ ] **Step 2: 全量 verify**

Run: `cd D:/flowweb && pnpm verify`

Expected: `verify-chain: PASS（36 步，tier=full）`，exit 0。

若 `api-test` 步红且指到本批文件，修；若红在无关文件，先查 `gate-evidence/registered-flakes.md`（`collab.gateway.spec` 的 600×8KB coalesce 是已登记 flake，处置=隔离复跑，禁调阈值）。

- [ ] **Step 3: 边界复核（越界即停）**

```bash
git diff --stat 55ff6825..HEAD
```

Expected: 恰好四个文件——`docs/superpowers/plans/2026-12-03-admin-ops-readdir-stat-window.md`（本计划，`44c32ccc` 起就在区间内）、`admin/ops/readdir.ts`、`admin/ops/readdir.spec.ts`、`admin/admin.module.ts`。**代码面是三份**；第四份是计划本身，不是 spec 勘误（spec 在区间起点 `55ff6825`，不再变动）。**若出现 `ops.service.ts`、任何 `scripts/` 下的文件、`admin.module.ts` 里除 import 与 `readdirFn` 以外的 provider 键变动，或 spec 文件出现在区间里，停下来报告。**

- [ ] **Step 4: Commit（仅当 Step 2 需要改动时；否则跳过）**

---

## Self-Review

**1. Spec coverage**

| spec 节 | 任务 |
|---|---|
| §0 代码面四笔 | Task 1 Step 1-3（文件与引用）、Task 2 Step 1（测试文件） |
| §0 冻结表四行 | Task 4 Step 3 边界复核 + Global Constraints |
| §3.1 `throwIfNoEntry: false` + `flatMap` | Task 3 Step 1 |
| §3.1 不许 `try/catch` 吞错 | Global Constraints |
| §3.2 目录不存在仍抛 | Task 2 第 4 例 + Task 3 不改 `readdirSync` |
| §5.1 提取到 `ops/readdir.ts` | Task 1 |
| §5.1 TDD 三步顺序 | Task 1（搬移）→ Task 2（红）→ Task 3（改） |
| §5.2 四条测试 + 红相判 ENOENT | Task 2 |
| §5.3 不加 ops.service.spec 断言 | 本计划不涉及 |
| §5.4 不加 int 文件 / MIN_TOTAL 不变 | Task 4 Step 1 |
| §8 验收 1-6 | Task 2 Step 2（红相）、Task 3 Step 2（绿）、Task 4（门禁）、Task 4 Step 3（边界） |

**2. Step scan**：Task 1 是纯搬移、行为零变化，因此 Task 2 的红相成因唯一——只能是裸 `statSync` 对悬空链接抛 ENOENT。Task 2 的测试在 `catch` 里先断言 `code === 'ENOENT'` 再 `throw e`，把「红了」与「因 ENOENT 而红」分开。Task 3 只改函数体，不动测试。Task 4 的边界复核用 `git diff --stat` 硬拦越界。

**3. Type consistency**：`readBackupEntries(p: string): Array<{ name: string; isDirectory(): boolean; mtimeMs: number }>` 在 Task 1 定义，与 `OpsService.Deps.readdirFn`（`ops.service.ts:50`）的类型逐字一致——Task 1 Step 3 直接引用它必须能过 tsc，这是最强的形状校验。

**4. Review Focus coverage**：1→Task 2 Step 2；2→Task 3 Step 1 的注释（不用 `try/catch`）+ spec §5.2 四条边界（不为 EACCES 加例）；3→Task 2 第 4 例；4→Task 1 Step 2 与 tsc；5→Task 4 Step 3。

**5. Proportion**：四个任务、约 40 行新测试 + 约 12 行新实现 + 3 行改动。与 spec 的「一个瞬时窗」体量相称。

---

## 出口验证（人工门）

1. `readdir.spec.ts` 四例绿；第 1 例在 Task 1 之后的旧行为上必红，且红相 `code === 'ENOENT'` 已记录。
2. `pnpm --filter @flowweb/api test` 绿。
3. `pnpm verify` 36 步绿。
4. `git diff --stat` 只含本批四个文件（三份代码面 + 本计划）；`ops.service.ts` 与 `scripts/` 零 diff。
5. `trafficTier` 维持 `dev-test`；本批不含 T34、不含改档。
6. T34 可在本批落地后开始（`apps/` 面已稳定）。
