<!-- doc-status: draft | created: 2026-12-03 | v2=定案（用户 2026-12-03 逐条核对 §0 代码面/§5.2 红相判据/§3.4 :589 原句/§2 两行脚本 后签字）；v1=初稿（单独短批，排在 T34 之前，不写进 A3 资金 spec） -->

# 运维看板备份采集的 readdir/stat 瞬时窗 设计 spec v2（定案）

> **一句话定义**：`admin.module.ts:63` 的 `readdirFn` 在「`readdirSync` 列出名字」与「逐个 `statSync` 取 mtime」之间有一个瞬时窗。备份轮转（`rm`）或原子发布（`mv`）落在这个窗里时，`statSync` 抛 `ENOENT`，该异常冒泡到 `readDirProbe`，把整个备份面板判成「这台环境没有」——而目录本身完全正常。

## §0 本批的边界

**行为只改一处**：备份采集遍历「列出名字 → 逐个取 mtime」这一步对「条目在遍历中消失」的处理。`readDirProbe` 的分类逻辑、`maxMtime` 的匹配规则、三句固定失败文案**全部不动**。

**代码面的改动是这几笔，一笔不多**：

| 文件 | 改动 |
|---|---|
| `apps/api/src/modules/admin/ops/readdir.ts`（新建） | 承接从工厂里提出来的一行实现，并按 §3.1 窄化 |
| `apps/api/src/modules/admin/admin.module.ts:63` | `readdirFn: readBackupEntries,` |
| `apps/api/src/modules/admin/admin.module.ts:3` 附近 | 补 `readBackupEntries` 的 import；删掉因此闲置的 `readdirSync` |
| `apps/api/src/modules/admin/ops/readdir.spec.ts`（新建） | 四条测试（§5.2） |

**提取的理由**：内联在模块装饰器工厂里的函数无法直接调用，测不到。这与该目录既有的 `exec-file.ts` 同款——纯函数、`export`、供 `admin.module.ts` 引用、有自己的 `.spec.ts`。

**`admin.module.ts:3` 的 import 行改后是 `import { realpathSync, statSync } from 'node:fs';`**——`statSync` 必须保留：同工厂的 `statFn`（`:65`）仍在用它，只有 `readdirSync` 因搬走而闲置。

**本批不改的行为（冻结）**：

| 现状 | 判定 |
|---|---|
| 目录不存在 → `OPS_ERROR.envMissing`（「这台环境没有」） | **正确**，今天就是对的——`readdirSync` 本身抛 ENOENT，说明目录真不在 |
| 目录不可读（EACCES 等）→ `OPS_ERROR.failed`（「采集失败」） | **正确** |
| 目录空、无 `daily-*.dump`、无 `base-*` → `{ dailyMaxMtimeMs: null, baseMaxMtimeMs: null }` | **正确**，今天已经是两个 null |
| `check-collab-health.mjs:588` 归档 catch 的 `e?.message` | **冻结**（admin-ops spec §3.3「归档查询那个既有 catch 不动」已锁定，要新 spec 才能动）；且它在 `scripts/`，不进 T34 漂移集 |

**本批只补第四种形态**：目录可读、列目录成功，但**遍历期间某个条目消失了**。这不是环境缺失，也不是权限问题，是采集瞬态。

## §1 为什么现在做，为什么单独成批

改档回 `production` 的四项前置（Y7 §12）里，A3 已闭合，剩 T34 六份 manifest 重认证与云盘快照记录。**T34 认证的是某个 commit 的 `apps/` 与 `packages/` 面**；`admin.module.ts` 在 `apps/` 里，本批落地之后 T34 才有一个稳定的认证目标。若把本批排到 T34 之后，六份 manifest 会因为这些行再红一次、再认证一次。

**必须独立于 A3 的理由**：A3 是资金域（`RefundObligation` 唯一键 + 义务代），本批是运维看板的采集健壮性。两者共享零文件。把它塞进 A3 的资金 spec 会让那份 spec 的「不动资金事务一行」边界失真——用户在 A3 定案时已明确要求「这一处必须落在 T34 之前，也不要写进 A3 的资金 spec」。

**不是纯理论风险**：`scripts/pg-dump-daily.sh:44-48` 每次 dump 成功后按 `KEEP_DAILY` 删除最旧的 `daily-*.dump`；`scripts/pg-basebackup-daily.sh:39` 同样 `rm -rf` 最旧的 `base-*`。两者都是 cron 定时跑。看板采集与轮转撞窗的窗口是「列目录 → 逐个 stat」这几微秒到几毫秒，概率低但每天都在重复。撞上时的表现是**整个备份面板报「这台环境没有」**，运维会误判为磁盘/挂载故障，去查一个不存在的环境问题。

## §2 缺陷的精确形态

`admin.module.ts:63` 当前实现（单行）：

```ts
readdirFn: (p) => readdirSync(p, { withFileTypes: true }).map((d) => ({ name: d.name, isDirectory: () => d.isDirectory(), mtimeMs: statSync(path.join(p, d.name)).mtimeMs })),
```

三步在同一个表达式里：

1. `readdirSync(p, { withFileTypes: true })` — 一次系统调用拿到全部条目；
2. `.map(...)` 逐个展开；
3. `statSync(path.join(p, d.name))` — **对每个名字再发一次系统调用**。

第 1 步与第 3 步之间，条目可能被别的进程删掉或改名。此时 `statSync` 抛 `ENOENT`（实测：对悬空符号链接同样抛 ENOENT；`statSync(..., { throwIfNoEntry: false })` 返回 `undefined` 而不抛）。

**谁会在这个窗里动条目**——两种来源，都会踩进来：

| 来源 | 脚本 | 动作 | 涉及的名字 |
|---|---|---|---|
| 保留滚动 | `pg-dump-daily.sh:44-48`、`pg-basebackup-daily.sh:39` | `rm` / `rm -rf` 最旧的一份 | `daily-*.dump`、`base-*` |
| 原子发布 | `pg-dump-daily.sh:40`、`pg-basebackup-daily.sh:34` | `mv` 把进行中的产物转正 | `.daily-*.dump.tmp`、`.base-*.partial` |

后一行值得一提：`.daily-*.dump.tmp` 与 `.base-*.partial` **本来就不会进 `maxMtime`**（前缀不匹配 `daily-`/`base-`），但它们同样出现在 `readdirSync` 的返回里，也同样要在第 3 步被 `statSync`。它们在窗里消失时，今天一样会把整块备份面板判成「这台环境没有」。跳过消失条目把这条一并盖住——而且这是**唯一**会让 `.tmp`/`.partial` 影响面板的路径，因为它们的名字从不参与统计。

该异常沿 `map` 冒泡出 `readdirFn`，落进 `ops.service.ts:88-91` 的 `readDirProbe`：

```ts
async function readDirProbe<T>(read, to): Promise<OpsProbe<T>> {
  try { return { ok: true, value: to(read()) }; }
  catch (e) { return { ok: false, error: (e as { code?: string })?.code === 'ENOENT' ? OPS_ERROR.envMissing : OPS_ERROR.failed }; }
}
```

`ENOENT` 被归为 `OPS_ERROR.envMissing` = 「这台环境没有」。**这是错的**：`readDirProbe` 的这条分类本来是给「备份目录本身不存在」用的，而这里目录存在、只是某个条目在遍历中消失了。

注意 `readDirProbe` 的分类**不能改**：目录真不存在时它也走 ENOENT，那条路径必须继续返回「这台环境没有」（§0 冻结表第二行，现有测试 `ops.service.spec.ts:156-159` 钉着）。所以修复必须在**产生异常的源头**——`readdirFn` 实现——把「条目在遍历中消失」与「目录不存在」区分开。

## §3 修复方案

### 3.1 单条 `statSync` 加 `throwIfNoEntry: false`，跳过消失的条目

```ts
readdirFn: (p) => readdirSync(p, { withFileTypes: true }).flatMap((d) => {
  const st = statSync(path.join(p, d.name), { throwIfNoEntry: false });
  return st === undefined ? [] : [{ name: d.name, isDirectory: () => d.isDirectory(), mtimeMs: st.mtimeMs }];
}),
```

`statSync(path, { throwIfNoEntry: false })` 在目标不存在时返回 `undefined` 而不是抛错——这是 Node 的正式 API（`fs.statSync` 的 `StatSyncOptions`）。条目消失就跳过它，其余条目照常返回。

**为什么不是 `try/catch` 包住 `statSync` 再 `continue`**：两者等价，但 `throwIfNoEntry: false` 是声明式的一条，不给 catch 吞错留口子——`try/catch` 会把 `EACCES`、`ELOOP`、`ENOTDIR` 也一起吞掉，等于把「某条目不可 stat」的全部形态静默降级。本批只想跳过「不存在」这一种。

**为什么不用 `readdirSync` 返回的 `Dirent` 自带信息**：`Dirent` 没有 mtime。`stats` 只能靠 `stat`/`lstat` 取。`withFileTypes: true` 省的是「判断类型」那次 stat，不是「取 mtime」这次。

**为什么不用 `lstat`**：`base-*` 是目录，`daily-*.dump` 是普通文件，两者都要 mtime。`stat` 对符号链接取目标 mtime，`lstat` 取链接自身 mtime；备份目录里没有符号链接，且 `check-collab-health.mjs:519` 的脚本体孪生逻辑同样用 `statSync`。保持 `stat` 与既有语义一致。

### 3.2 目录不存在仍然抛 ENOENT（不吞）

`readdirSync` 本身在目录不存在时抛 ENOENT，**这一步不动**。所以：

| 场景 | `readdirSync` | 每个 `statSync` | 最终分类 |
|---|---|---|---|
| 备份目录不存在 | 抛 ENOENT | 未执行 | `envMissing`（「这台环境没有」）——**正确** |
| 目录存在、某条目遍历中消失 | 成功 | 返回 `undefined`，跳过 | `ok: true` + 剩余条目的 max mtime——**本批修复** |
| 目录存在、所有条目都在 | 成功 | 全部有值 | `ok: true`——不变 |
| 目录不可读 | 抛 EACCES | 未执行 | `failed`（「采集失败」）——**正确** |
| 目录存在但空 | 成功返回 `[]` | 未执行 | `ok: true` + 两个 `null`——不变 |

**每条都在现有测试里各有一条断言，本批只新增第二行这一条。**

### 3.3 为什么不用「整个 readdir 重试」

不做重试。理由：备份面板是只读观测面，一次采集少算一个刚被轮转掉的条目，语义上是**正确的**——那个文件确实已经不在了，报它的 mtime 反而是错的。重试只会把「瞬时窗」变成「更宽的瞬时窗」，且引入次数/间隔这类新配置面（YAGNI）。

### 3.4 与脚本体孪生实现的关系

`scripts/check-collab-health.mjs:514-525` 的 `readBackupMtimes` 有**同一个形态**（`readdirSync` 后逐个 `statSync`），但**本批不改**。

**它的失败路径原文**（`check-collab-health.mjs:589`）：

```js
try { backups = await backupsQuery(); } catch (e) { opsError = `${opsError ? opsError + '; ' : ''}backups: ${e?.message ?? e}`; }
```

即：拼成一条 `backups: <message>` 字符串放进 `opsError`，与归档那条（`:588`）用 `'; '` 分隔后进巡检日志与告警评估，**不是**面向运维的面板分类。危害形态不同——它不会把「备份目录正常」说成「这台环境没有」，只会让巡检报告带一条错误文本。所以本批不动它，理由三条：

- 它在 `scripts/`，不在 T34 的漂移集（`apps/` + `packages/`）；
- 失败路径是上面那条日志字符串，不是 `readDirProbe` 的三分类；
- 用户已裁定本批排在 T34 之前，而 T34 只认证 `apps/`/`packages/`——动 `scripts/` 不改变认证目标但扩大 diff 面。

**`:588` 是归档那条 catch**（`opsError = \`archiver: ${e?.message ?? e}\``），被 admin-ops spec §3.3「归档查询那个既有 catch 不动」冻结——本批逐字不碰，包括它同款的 `e?.message` 拼装方式。

**这是一个已识别、有意不修的同源点**，登记在 §7 非目标里；将来若 `scripts/` 面要动，用同一手法。

## §4 不动的部分（硬约束）

- **不改 `readDirProbe`**（`ops.service.ts:88-91`）。它的 ENOENT ⇒ `envMissing` 分类是「目录不存在」的正确判据。
- **不改 `maxMtime`**（`:94-102`）：前缀/后缀匹配规则、`null` 语义、`>` 严格比较全不动。
- **不改 `backups()`**（`:221-225`）的调用形态。
- **不改 `OpsService` 的 `Deps` 接口**（`:44-53`）：`readdirFn` 的返回类型 `Array<{ name: string; isDirectory(): boolean; mtimeMs: number }>` 不变。
- **不改三句失败文案**（`OPS_ERROR`，`:8`）。
- **不动 `check-collab-health.mjs` 的任何一行**（含 `:588` 归档 catch 与 `:589` 备份 catch 的 `e?.message` 拼装——`:588` 由 admin-ops spec §3.3 冻结，`:589` 由 §3.4 裁定不修）。
- **不动 `admin.module.ts` 的其他 provider**（`OpsService` 的工厂里除 `readdirFn` 外的所有键，含 `statFn` 的 `statSync` 用法）。
- **不加环境变量、不加配置项、不加重试参数。**

## §5 测试

### 5.1 一条新单测（真 fs，不用 mock）

测的是 `admin.module.ts:63` 的**真实实现**，不是 `OpsService` 对已 mock 的 `readdirFn` 的分类（那条 `ops.service.spec.ts:137-144` 已经覆盖）。

但 `readdirFn` 目前**内联在模块装饰器的工厂里**，无法直接调用。最简单的可测形态：把这一行提取成一个具名导出函数 `readBackupEntries(p: string)`，放在 `apps/api/src/modules/admin/ops/` 下（与该目录既有 `exec-file.ts` 同款：纯函数、`export`、供 `admin.module.ts` 引用、有自己的 `.spec.ts`）。这是本批唯一的文件结构变更。

```ts
// apps/api/src/modules/admin/ops/readdir.ts（新建）
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

/** 备份目录条目（name + mtime）。遍历期间消失的条目跳过——备份轮转（rm/mv）与采集撞窗时
 *  statSync 会抛 ENOENT，那不代表目录不存在（目录由 readdirSync 成功证明存在）。 */
export function readBackupEntries(p: string): Array<{ name: string; isDirectory(): boolean; mtimeMs: number }> {
  return readdirSync(p, { withFileTypes: true }).flatMap((d) => {
    const st = statSync(path.join(p, d.name), { throwIfNoEntry: false });
    return st === undefined ? [] : [{ name: d.name, isDirectory: () => d.isDirectory(), mtimeMs: st.mtimeMs }];
  });
}
```

`admin.module.ts:63` 改为 `readdirFn: readBackupEntries,`。

**TDD 落地顺序（避免「编译红」冒充「行为红」）**：

1. 先建 `readdir.ts`，但**函数体原样照抄旧的内联表达式**——即 `readdirSync(...).map((d) => ({ ..., mtimeMs: statSync(path.join(p, d.name)).mtimeMs }))`，不带 `throwIfNoEntry: false`、不 `flatMap`。同时把 `admin.module.ts:63` 换成 `readdirFn: readBackupEntries,`（纯搬移，行为零变化）。
2. 再写新测试文件。此时四条测试中「悬空符号链接」一条**真红**（抛 ENOENT），其余三条绿——这是本批的行为红证据，不是编译红。
3. 然后才改函数体为 `flatMap` + `throwIfNoEntry: false`，转绿。

把「搬移」与「修行为」分成两笔（或至少两步、红相记录在两者之间），这样红相的成因是唯一确定的：它证明的是 `statSync` 默认形态会抛，而不是「文件不存在所以编译不过」。

### 5.2 红测（先写，对着旧实现必红）

**红相构造**：`readdirSync` 返回之后、`statSync` 执行之前删掉一个条目——在单进程测试里可以用**悬空符号链接**确定性复现（不依赖竞态）：

```ts
const dir = mkdtempSync(path.join(tmpdir(), 'readdir-probe-'));
writeFileSync(path.join(dir, 'daily-real.dump'), 'x');
symlinkSync(path.join(dir, 'nonexistent-target'), path.join(dir, 'daily-broken.dump'));
// readdirSync 会列出 'daily-broken.dump'；statSync（默认）对它抛 ENOENT
```

**红相必须判到成因**：旧实现下 `readBackupEntries(dir)` 抛出的错误，`(e as { code?: string }).code === 'ENOENT'`。这是唯一可记的红相。

**`symlinkSync` 自己抛错不是行为红**。若夹具建不起来（Windows 无开发者模式/非管理员会抛 `EPERM`），那是**夹具失败**，不是本批缺陷的证明——此时应在报告里记「夹具不可用」，不得把该轮记成红。本机（Node 24.14.1）与 CI（Ubuntu + Node 22）都能建悬空符号链接；本机已实测：悬空链接的 `statSync` 默认抛 `ENOENT`，`{ throwIfNoEntry: false }` 返回 `undefined`，而 `ELOOP`（自引用环）两者都照抛——`ELOOP` 不在本批窄化面内。

**新实现的绿**：返回只有 `daily-real.dump` 一项。

为什么悬空符号链接等价于「遍历中消失」：两者对 `statSync` 是同一个形态——名字在目录项里、目标不可解析。

**共四条测试**：

1. 悬空符号链接被跳过，其余条目照常返回（**旧实现必红，且红相须断言 `code === 'ENOENT'`**）；
2. 正常目录：两个文件都在，返回 2 项且 mtime 正确；
3. 空目录：返回 `[]`（不是抛，也不是 `null`）；
4. 目录不存在：抛 `ENOENT`（**必须继续抛**——这是 `readDirProbe` 判「这台环境没有」的唯一依据）。

### 5.3 不加 `ops.service.spec.ts` 的集成断言

理由：`readDirProbe` 的分类语义已有测试钉住——全成功（`:138-139`）、空目录无匹配（`:140-141`）、`EACCES ⇒ failed`（`:142-143`）、`ENOENT ⇒ envMissing`（`:157-158`）。“部分条目存在” 的输入等价于「小于 N 项的数组」，而 `maxMtime` 的匹配规则与空数组路径都已覆盖。再加一条同形断言不新增覆盖，属噪音。

### 5.4 不新增 int 文件

本批不碰真库，`MIN_TOTAL` 不变（281）。新单测文件在默认单测池（`ops/*.spec.ts` 不进 int 池）。

## §6 门禁

| 门 | 影响 |
|---|---|
| `api-tsc` / `api-tsc-scripts` | 新文件与 `admin.module.ts` 的 import 必须过 |
| `api-eslint` | 新函数与既有风格一致（该目录已有 `exec-file.spec.ts` 先例） |
| `check-int-coverage` | **不受影响**（无新 int 文件，`MIN_TOTAL` 不变） |
| `check-collab-census` | 不受影响（`admin/ops` 不在其面） |
| `pnpm verify` 36 步 | 全绿；`api-test` 步会跑新单测 |
| T34 六份 manifest | **必须在 T34 之前落地**——`admin.module.ts` 在 `apps/` 漂移集内 |

## §7 非目标

- 不改 `scripts/check-collab-health.mjs:514-525` 的 `readBackupMtimes`（同源形态，见 §3.4）。
- 不改 `check-collab-health.mjs:588` 的归档 catch（admin-ops §3.3 冻结）。
- 不改 `OpsService` 的任何方法体。
- 不加「目录 mtime」这类替代口径——`Dirent` 无 mtime，目录自身 mtime 也不等于备份产物的 mtime。
- 不做重试、不做缓存、不加配置。
- 不改其他 `readdirSync` 调用点（`collab-spool.service.ts` 等——它们各自有自己的错误语义）。

## §8 验收

1. 新单测四条绿；其中「悬空符号链接跳过」一条在旧实现上必红（红相须记录）。
2. `pnpm --filter @flowweb/api test` 绿（含新文件）。
3. `pnpm verify` 36 步绿。
4. `admin.module.ts:63` 的 `readdirFn` 指到新函数，其余键一字未动。
5. `readDirProbe` / `maxMtime` / `OPS_ERROR` / `check-collab-health.mjs` 零 diff。
6. `trafficTier` 维持 `dev-test`；本批不含 T34、不含改档。

## §9 风险

- **风险 1（跳过条目导致少算最新备份）**：若某个 `daily-*.dump` 在遍历中消失，面板显示的 max mtime 会退到次新的一份。这是**正确**的——消失的那份确实不在了。若它只是被 `mv` 改名（`.tmp` → 正式名），最终名会出现在下一次采集里。最坏情况是面板滞后一次采集周期，而看板本来就是轮询。
- **风险 2（把真故障掩盖成「部分成功」）**：若某个条目的 `statSync` 因 EACCES 而非 ENOENT 失败，`throwIfNoEntry: false` **不会**吞它——仍会抛，仍走 `failed`。只有「不存在」被跳过，这是刻意的窄化。
- **代价**：一个新文件（约 12 行）+ 一个 import 改动 + 一个新测试文件（约 40 行）。无迁移、无 schema、无共享契约、无配置面。

## §10 与既有裁定的关系

- **admin-ops spec §3.3**：本批不碰归档 catch 的既有冻结（§0 冻结表第四行）。
- **Y7 §12 改档前置**：本批是 T34 的前置（`apps/` 面必须稳定后才认证），不是改档前置本身。
- **A3 spec §7 非目标**：「不动 `admin.module.ts:63` 的 readdir/stat 瞬时窗口（在 `apps/`，**必须单独一份短 spec 且排在 T34 之前**，不写进本批）」——本批就是那份 spec，边界与当时裁定一致。
