# Y6 快照与恢复能力（世代化维护）Implementation Plan（v1）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 交付「compact 门限从纯时间门改为四阈值自适应 + 快照保留 K/N 与旧代收敛 + C9 世代化恢复（含生命周期投影对齐与义务消费认当前行）+ 膨胀监控/容量模型/演练装置」六件，并先修好三处会钉死项目的控制流缺陷（A1/A2/A3/A4/A5/A6）。

**Architecture:** 门限判据落新纯函数叶子 `collab-compact-gate.ts`（两段式 SQL 读取在 repository）；env 读面单点 `collab-compact.config.ts`；恢复复用九段维护状态机，`kind='restore'` 分支在 REBUILDING 点读快照行重建、在 `vacuumReplace.inTx` 同事务做生命周期对齐、VERIFYING 只比 `restoreTargetHash`；恢复入口与收尾走新控制器（`perm.resolve` OWNER/ADMIN），维护控制器不动。

**Tech Stack:** NestJS 11 + Prisma 5.22 + PostgreSQL 16、yjs 13.6.32、vitest（unit + int 三池）、prom-client、Raw SQL（`$queryRaw`/`$executeRaw`）。

**Spec:** `docs/superpowers/specs/2026-11-26-y6-snapshot-restore-design.md`（**v7**——唯一有效规则=正文 §0；本 plan 全部引用 §0 条号与 §3.x 小节，冲突以 spec v7 为准）。

**基线:** master `bfb9c8d9`。file:line 均为该提交实测。

---

## Global Constraints

- **零 DDL 除一处**：唯一迁移=`MaintenanceOperation` 六列 additive + 四条 CHECK（§0.3-1）。`NodeLifecycle`/`DeliveryFence` 零 DDL。迁移零 `UPDATE`、零回填。
- **施工顺序（用户钉死，§9）**：①A1 持锁 `persistError`+`resume()`；②A2 提交前 ABORTED + A5 快照 `FOR SHARE` + A6 唯一冲突重读；③A3 资金事务内判定 + A4 代际墓碑 + 三执行器；④门限/K/N/目录/备份装置。**任务编号已按此顺序排**。
- **A1 是观测面前提**：`persistError` 修好前，所有「返回值说 FAILED」的断言都是假绿（写门抛 `WriteLockRequiredError` 被空 catch 吞）。任何 FAILED 相关测试必须**重新读库**断言，不许只看返回值。
- **A1 取消接缝 24 的绕行**：损坏态、VERIFYING 失败、DRAINING 超时、外层 catch、`resume()` 拨回 VERIFYING —— 全部走同一条持锁 `persistError`/持锁写，**不另写第二条**。
- **A2 边界**：只有「代数未前进」的失败落 ABORTED；**已提交（代数 ≥ target）的失败仍落 FAILED 只读**，只许 resume。
- **A3 资金域锁序不动**：`drainRefundObligation` 事务第一句仍是 `ledger.lockBalance`；`NodeLifecycle` 的 `FOR UPDATE` 在其**之后**；**不把 `lockProject` 塞进资金事务**。判定只跳**那一笔**义务，不整段 return。
- **A4 事件必须同事务**：`appendEventInTx(tx, …)`，**禁用 `appendEvent()`**（另开连接、看不到未提交代数）。
- **A5**：请求事务里校验 #3 的 PK 点读必须 `FOR SHARE`。
- **A6**：恢复控制器的 resume 只接「代数已前进的 FAILED」；同键重放不论终态返回原 op、不换代。
- **恢复读面**：`kind='restore'` 的 REBUILDING **只** `readSnapshotRow` + `repo.count`；**禁调** `loadForHydration`/`readConsistent`/`readAt`。VERIFYING 仍用 `loadForHydration`。
- **期望集类型**：`ReadonlySet<string>`，空集=有意义的「画布无帧节点、对齐仍要跑」；**只有 `kind='maintenance'` 传 `null` 才跳过**。
- **门限失败方向**：段一/段二任一失败=本轮不折 + `stats-error` + **不写 `lastCompactAt`**；纯函数不返回 `stats-error`，返回 `need`。
- **新 env 键必须 `COLLAB_` 前缀**（`collab-env-single-source.spec.ts:53` 正则）；默认值一律落使用点、zod 不写 `.default`。
- **本批不碰**：协作协议、客户端、`docName` 语义、`CanaryPin` 协议、`readAt`/`loadForHydrationAt` 签名与正文、compact 发布事务语义、维护 9 段与转移表、`compact()` 四档 reason、`NodeLifecycle`/`DeliveryFence` 表结构、`CollabMaintenanceController` 与其 guard。
- **TypeScript strict**；api 单测 `pnpm --filter @flowweb/api test`（单文件 `-- <path>`）；int 必走 `-c vitest.int.config.ts`（默认池 exclude 点名不跑）。

---

## Review Focus

1. **A1 的假绿面**——用例 41② / 22① 必须重新读库；只看 `{result:'failed'}` 会漏「库行仍是 SWITCHING/VERIFYING」。
2. **A2 的边界**——已提交的失败不许掉进 ABORTED（会把「已换代但校验失败」变成可重试，掩盖损坏）。反向：未提交的失败不许落 FAILED（只读闸）。
3. **A3 的饿死面**——ACTIVE 档只跳该笔，同批其它项目义务照常收口（用例 39 第二档）。
4. **A5 的时序**——请求先提交 / 剪枝先提交两个方向都要断言（用例 45 双腿）。
5. **对齐的事务边界**——对齐在 `vacuumReplace.inTx` 内，抛错必须整笔回滚（代数不动），不许出现「已换代未对齐」的窗口（用例 35④）。
6. **恢复不装载**——REBUILDING spy `loadForHydration` 必须零调用（用例 40）；改回「先装载再分叉」即红。

---

## 文件结构（决定全锁）

```
apps/api/src/modules/collab/collab-compact-gate.ts           ← T3 门限纯函数（入 module-size 锚）
apps/api/src/modules/collab/collab-compact.config.ts         ← T1 env 读面单点（七键）
apps/api/src/modules/collab/collab-compact.metrics.ts        ← T3 gate/prune 计数；T9 restore；T13 obligation skipped
apps/api/src/modules/collab/collab-relations.metrics.ts      ← T18 膨胀 gauge 三表 + `_max`
apps/api/src/modules/collab/collab-restore-align.service.ts  ← T10 `alignLifecycleProjectionInTx` + `frameNodeIdsOf`
apps/api/src/modules/collab/collab-restore.controller.ts     ← T12 五端点（含 resume）
apps/api/src/modules/collab/canvas-doc-update.repository.ts  ← T4 三读面；T15 prune；T16 purge；T17 count
apps/api/src/modules/collab/collab-persistence.service.ts    ← T14 maybeCompact 判据（1247/1247，同批抬锚）
apps/api/src/modules/collab/collab-compact.poller.ts         ← T14 keyset + 旧代扫描 + 关闸
apps/api/src/modules/collab/collab-maintenance.service.ts    ← T5 A1；T6 请求；T8 A2；T9 payload；T11 run/verify
apps/api/src/modules/collab/lifecycle-obligation.sweeper.ts  ← T13 A3/A4 三执行器
apps/api/src/modules/team/team-credit.service.ts             ← T13 A3 资金事务内判定
apps/api/src/modules/collab/collab-shrink.service.ts         ← T17 updateRowCount
apps/api/src/config/env.ts + apps/api/.env.example           ← T1 七键
apps/api/prisma/schema.prisma + migrations/20261126…         ← T2 六列 + 四 CHECK
scripts/check-collab-census.mjs                              ← T1 census；T21 新条目
scripts/check-collab-module-size.mjs + .test.mjs             ← T3 18→19
scripts/collab-health-thresholds.mjs + .test.mjs             ← T18 `_max` 阈值
scripts/collab-capacity-model.mjs                             ← T19 容量模型
scripts/verify-manifest.mjs                                  ← T21 点名新测试
.github/workflows/ci.yml                                     ← T21 30→40 + pg client
```

---

## 开工前冲突扫描（preflight）

### 共享文件/接口的成对任务

| 任务对 | 共享点 | 一方产出 vs 另一方消费 | 扫描结论 |
|---|---|---|---|
| T2↔T5/T6/T11 | `MaintenanceOperation.kind` 与四坐标列 | T2 产 schema+迁移；T5 的损坏态用例要 `kind='restore'` 行、T6 写六列、T11 读 `kind`/`restoreTargetHash` | 一致——T2 必须先派 |
| T3↔T14 | `decideCompactFoldHead/Bytes` + `CompactFoldParams` | T3 产纯函数与参数类型；T14 在 `maybeCompact`/`tick` 消费 | 一致——T14 Interfaces 已按 T3 签名写 |
| T3↔T14 | `collab_compact_gate_total{result}` 值集 | T3 建 counter（7 值）；T14 发事件 | 一致——`need` 不计数 |
| T4↔T6/T9 | `readSnapshotRow` vs `readSnapshotRowForShare` | T4 产两个方法（plain 供 T9/REBUILDING，FOR SHARE 供 T6 关闸事务） | 一致——两方法同表同列，仅锁面不同 |
| T6↔T7 | 校验 #3 的锁面 | T6 先用 plain 读（可工作但有剪枝竞态）；T7 换成 `readSnapshotRowForShare` 并落用例 45 | **有意分两步**——见 Ruling 2 |
| T8↔T9/T11 | `switchingStage` 的返回值与 catch | T8 加 `switch-tx-rolled-back`；T9 加 `restore-rebuild-failed` 包装；T11 读 stage | 一致 |
| T9↔T10 | `expectedNodes` 传递 | T9 产（`buildRestorePayload` 返回）；T10 消费（`switchingStage` 第四参 → `inTx`） | 一致——T9 Interfaces 已扩 `BuildRebuildPayload` 返回联合 |
| T10↔T11 | 对齐 vs 义务消费 | 两者都依赖「新代投影第一刻即正确」，但改的是不同表（前写 `NodeLifecycle`/`DeliveryFence`，后读 `isCurrent`） | 一致——T10 先落地让 T11 的判定有真值可读 |
| T13↔T11 | 义务执行器 vs `run()` | 无共享符号；T13 只改 sweeper + team-credit | 一致 |
| T15↔T16 | `pruneSnapshots`/`purgeBelow` | T15 改 prune（K/N + 目标行排除）；T16 改 purge（两批 DELETE 谓词） | 一致——同文件不同方法，先后无冲突 |
| T17↔T9/T11 | `repo.count(pid)` | T17 把三处 `updateRowCount` 改 count；T9 的 `buildRestorePayload` 已用 count | 一致——T9 先按新口径写，T17 收剩下的 |
| T18↔T21 | 健康阈值 vs verify 链 | T18 产 `_max` 指标与阈值；T21 确认载体 | 一致 |
| T19↔T21 | 新脚本点名 | T19 产脚本；T21 在 `verify-manifest.mjs:83` 点名 | 一致 |
| T21↔全部 | module-size 锚 | T3 落 `collab-compact-gate.ts` 入锚（18→19），其余新文件不入锚 | 一致——新文件若超锚由 T21 复核 |

### Rulings

- **Ruling 1：A1 先于一切 FAILED 断言。** `persistError` 修好前，用例 22①/41② 会以「返回值对、库行错」的形式假绿。T5 必须第一个派发（T1/T2/T3/T4 是它的前置基建，可与它同批但要先提交）。
- **Ruling 2：A5 分两步落（T6 用 plain 读、T7 升 FOR SHARE）。** 让用例 45 在 T6 之后**真实红**（剪枝能删掉目标行）、T7 之后真绿。若把 `FOR SHARE` 直接塞进 T6，用例 45 从诞生即绿，失去 RED 锚。
- **Ruling 3：A2 的用例 42 分两次落。** T8 落两腿（`repo.vacuumReplace` 抛错 → `switch-tx-rolled-back`；`buildRestorePayload` 抛错 → `restore-rebuild-failed`）；T10 追加第三腿（对齐桩抛错 → 同样 `switch-tx-rolled-back` + 回滚断言）。理由：对齐函数 T10 才存在。
- **Ruling 4：T6 的「六项校验」在事务内抛错，不用 `return {ok:false}`。** 现码 0 行分支的 `return {ok:false}` 安全（闸未写）；restore 校验在闸写之后，返回即提交孤儿闸。typed error 由外层 catch 映射为 `MaintenanceRequestOutcome` 新 code。
- **Ruling 5：T12 的控制器的 resume 复用现成 `maintenance.resume()`**，不新增 service 方法。`resume()` 内部的 `update` 在 T5 已持锁；控制器只加路由与鉴权。
- **Ruling 6：T14 的 `maybeCompact` 改动会超 persistence 的 1247 锚。** 同批把锚抬到实测值 + 注释说明（`check-collab-module-size.mjs` 的锚语义=防倒退，抬锚须在 `.test.mjs` 同批改并写理由）。
- **Ruling 7：不把本 plan 注册进 `check-plan-anchors.mjs` 的 `ACTIVE_DOCS`。** 沿用 Y4a/Y5 先例（该白名单只对已冻结的单份 plan 开硬锚）。
- **Ruling 8：T6/T9 的恢复分支不进 `derivePayloadForResume`。** 该函数只在 `SWITCHING` 分支消费（`:605`），且 `generation>=target` 时返回空 payload 已是正确行为——**零改动**。

---

### Task 1: env 七键 + config 读面单点 + census

**Files:**
- Create: `apps/api/src/modules/collab/collab-compact.config.ts`
- Modify: `apps/api/src/config/env.ts`（+7 键）、`apps/api/.env.example`（+7 键注释）、`scripts/check-collab-census.mjs`（㉒ 删 poller 条目 + 加 config 条目）
- Test: `apps/api/src/modules/collab/collab-compact.config.spec.ts`

**Interfaces:**
- Produces:

```ts
export function readCompactFoldParams(): { minIntervalMs: number; maxIntervalMs: number; minRows: number; minBytes: number; minFoldRatio: number }
export function readCompactPollIntervalMs(): number            // 60_000 缺省
export function readCompactRetentionParams(): { keep: number; oldGenerations: number }   // 钳制 [2,10]/[1,10]
```

- Consumes: `process.env`（七键各一次，函数内惰性读）

- [ ] **Step 1: 写失败测试**

`collab-compact.config.spec.ts`：①七键全未设 → 默认值 `{60000, 600000, 32, 131072, 0.02}` 与 `{keep:2, oldGenerations:2}`；②`COLLAB_COMPACT_SNAPSHOT_KEEP='1'` → 钳制到 2；`'99'` → 10；`'abc'` → 2；③`COLLAB_COMPACT_MIN_ROWS='0'` → 钳制到 1（非零下界）；④`readCompactPollIntervalMs()` 未设=60_000。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -- src/modules/collab/collab-compact.config.spec.ts`
Expected: FAIL——模块不存在。

- [ ] **Step 3: 落 config 叶子 + env 键 + census**

`collab-compact.config.ts`：七个 `process.env.*` 字面量读（census ㉒ 计数各 1），全部 `Number()` + `Number.isFinite` 守卫 + 钳制；**不用模块级 const**（避免 dotenv/validateEnv 求值序）。

`env.ts` 在 `COMPACT_INTERVAL_MS`（`:169`）后加七键，全部 `z.preprocess(blankToUnset, z.coerce.number().int().positive().optional())`，**不写 `.default`**；`COLLAB_COMPACT_MIN_FOLD_RATIO` 用 `z.coerce.number().positive().max(1).optional()`。

`.env.example` 在 `COMPACT_INTERVAL_MS=60000` 之后加七段注释+注释掉的行（沿用既有风格：说明默认值落使用点）。

`check-collab-census.mjs`：**删除** `:1179-1181` 的 `'apps/api/src/modules/collab/collab-compact.poller.ts': { COMPACT_POLL_INTERVAL_MS: 1 }` 整条；**新增** `'apps/api/src/modules/collab/collab-compact.config.ts': { COLLAB_COMPACT_POLL_INTERVAL_MS: 1, COLLAB_COMPACT_MIN_ROWS: 1, COLLAB_COMPACT_MIN_BYTES: 1, COLLAB_COMPACT_MIN_FOLD_RATIO: 1, COLLAB_COMPACT_MAX_INTERVAL_MS: 1, COLLAB_COMPACT_SNAPSHOT_KEEP: 1, COLLAB_COMPACT_SNAPSHOT_OLD_GENERATIONS: 1 }`。

- [ ] **Step 4: 跑测试与三门**

Run: `pnpm --filter @flowweb/api test -- src/modules/collab/collab-compact.config.spec.ts && node scripts/check-collab-census.mjs && pnpm --filter @flowweb/api test -- src/config/collab-env-single-source.spec.ts && node scripts/check-spec-consistency.mjs`
Expected: 全 PASS（census ㉒ 新条目计数对上；env 单源双向绿——config 的七键全在 schema，poller 改后零裸读）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/collab-compact.config.ts apps/api/src/modules/collab/collab-compact.config.spec.ts apps/api/src/config/env.ts apps/api/.env.example scripts/check-collab-census.mjs
git commit -m "feat(y6): env 七键 + compact config 读面单点 + census ㉒ 迁移"
```

### Task 2: 迁移——MaintenanceOperation 六列 + 四条 CHECK

**Files:**
- Modify: `apps/api/prisma/schema.prisma`（`MaintenanceOperation` 加六字段）
- Create: `apps/api/prisma/migrations/20261126120000_y6_restore_identity/migration.sql`
- Test: `apps/api/src/modules/collab/maintenance-restore-identity.int.spec.ts`

**Interfaces:**
- Produces: `MaintenanceOperation` 新字段 `kind`/`restoreGeneration`/`restoreSnapshotRev`/`restoreStateSeq`/`restoreConfirmGeneration`/`restoreTargetHash`；四条 DB CHECK。
- Consumes: 无。

- [ ] **Step 1: 写失败测试（int，真 PG）**

`maintenance-restore-identity.int.spec.ts`（`-c vitest.int.config.ts` 载体）：①插一条 `kind='maintenance'` 全坐标 null 的行 → 成功；②插 `kind='restore'` 且三坐标齐、`restoreConfirmGeneration` 缺 → CHECK 拒（P2010/`23514`）；③插 `kind='restore'` 四坐标齐 → 成功；④`kind='maintenance'` 但 `restoreTargetHash` 非空 → CHECK 拒；⑤`kind='bogus'` → CHECK 拒；⑥`restoreConfirmGeneration=-1` → CHECK 拒；⑦`kind` 未写 → 默认 `'maintenance'`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/maintenance-restore-identity.int.spec.ts`
Expected: FAIL——列不存在（Prisma client 未生成该字段）。

- [ ] **Step 3: 落 schema + 迁移**

`schema.prisma` 在 `MaintenanceOperation` 模型内（`idempotencyKey` 之前）加：

```prisma
  kind                      String  @default("maintenance")
  restoreGeneration         Int?
  restoreSnapshotRev        BigInt?
  restoreStateSeq           BigInt?
  restoreConfirmGeneration  Int?
  restoreTargetHash         String? @db.Char(64)
```

`migration.sql`：六条 `ALTER TABLE … ADD COLUMN`（`kind TEXT NOT NULL DEFAULT 'maintenance'`、五个 nullable）+ 四条 `ADD CONSTRAINT`（§3.3.3 原文逐字）。**零 `UPDATE`、零回填**。跑 `pnpm --filter @flowweb/api exec prisma migrate dev` 生成 client。

- [ ] **Step 4: 跑测试与迁移门**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/maintenance-restore-identity.int.spec.ts && node scripts/check-migration-additive.mjs && node scripts/check-schema-timestamptz.mjs && node scripts/check-collab-census.mjs`
Expected: 全 PASS（additive 门：ADD COLUMN/ADD CONSTRAINT 不在硬拦集；census ㊲：`MaintenanceOperation` 已在清单，加列不需改）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/prisma/schema.prisma apps/api/prisma/migrations/20261126120000_y6_restore_identity apps/api/src/modules/collab/maintenance-restore-identity.int.spec.ts
git commit -m "feat(y6): MaintenanceOperation 恢复身份六列 + 四条 CHECK（唯一迁移）"
```

### Task 3: 门限纯函数 + gate 指标（用例 1-7）

**Files:**
- Create: `apps/api/src/modules/collab/collab-compact-gate.ts`、`apps/api/src/modules/collab/collab-compact.metrics.ts`
- Modify: `scripts/check-collab-module-size.mjs` + `scripts/check-collab-module-size.test.mjs`（18→19）
- Test: `apps/api/src/modules/collab/collab-compact-gate.spec.ts`

**Interfaces:**
- Produces（§3.1 原文逐字）：

```ts
export interface CompactFoldHead { generation: number; stateSeq: bigint; pendingRows: number; oldestPendingAgeMs: number; baseBytes: number; maintenanceId: string | null }
export interface CompactFoldParams { minIntervalMs: number; maxIntervalMs: number; minRows: number; minBytes: number; minFoldRatio: number }
export type CompactFoldHeadDecision = { go: true; reason: 'rows' | 'age' } | { go: false; reason: 'interval' } | { need: 'bytes' }
export type CompactFoldBytesDecision = { go: true; reason: 'bytes' } | { go: false; reason: 'below-threshold' }
export function decideCompactFoldHead(head, lastAt: number | undefined, now: number, p: CompactFoldParams): CompactFoldHeadDecision
export function decideCompactFoldBytes(pendingBytes: number, baseBytes: number, p: CompactFoldParams): CompactFoldBytesDecision
```

`collab-compact.metrics.ts` 产出 `collabCompactGateTotal`（`{result}` 七值）与 `collabSnapshotPruneDeletedTotal`（`{scope}` 三值）。

- [ ] **Step 1: 写失败测试（纯函数值域 + 用例 1-4）**

①`pendingRows=31∧age<10min∧bytes 不足` → `{need:'bytes'}`；`=32` → `{go:true,reason:'rows'}`；②`decideCompactFoldBytes(130*1024, 0, p)` → below；`131072` → go；`baseBytes=8MiB` 时 `Math.ceil(8MiB*0.02)=167772 > 160KiB` → 160KiB 以下 below、`167772` go；③`pendingRows=1∧age=600000` → `{go:true,reason:'age'}`；`599999` → `{need:'bytes'}`；④`lastAt=now-59900` → `{go:false,reason:'interval'}`（**即使 rows 达标**）；`lastAt=undefined` → 不返回 interval（未播种不生效）。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -- src/modules/collab/collab-compact-gate.spec.ts`
Expected: FAIL——模块不存在。

- [ ] **Step 3: 落纯函数与指标**

`collab-compact-gate.ts` 按 §3.1 原文实现两个函数（**值域不含 `stats-error`**——失败处理归调用方）。`collab-compact.metrics.ts` 用 `new Counter({ name: 'collab_compact_gate_total', labelNames: ['result'] })` 与 `collab_snapshot_prune_deleted_total`（`['scope']`），并加 `register`/单例导出（照 `collab-maintenance.metrics.ts` 惯例）。

`check-collab-module-size.mjs` 的 `SIZE_LIMITS` 加 `'apps/api/src/modules/collab/collab-compact-gate.ts': <实测+1.3 余量>`；`.test.mjs` 的 `keys.length===18` 改 19，并在这条断言的消息里写「Y6 T3 新文件入锚（18→19）」。

- [ ] **Step 4: 跑测试与锚自测**

Run: `pnpm --filter @flowweb/api test -- src/modules/collab/collab-compact-gate.spec.ts && node --test scripts/check-collab-module-size.test.mjs && node scripts/check-collab-module-size.mjs && node scripts/check-spec-consistency.mjs`
Expected: 全 PASS（spec-consistency 的 metric-names 域会把两个新指标名与 spec 比对——**spec §7 表已列**，故不红；若红则说明 spec 漏登）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/collab-compact-gate.ts apps/api/src/modules/collab/collab-compact-gate.spec.ts apps/api/src/modules/collab/collab-compact.metrics.ts scripts/check-collab-module-size.mjs scripts/check-collab-module-size.test.mjs
git commit -m "feat(y6): compact 门限两段式纯函数 + gate 指标（用例 1-4）"
```

### Task 4: repository 三读面（段一/段二/快照行点读）

**Files:**
- Modify: `apps/api/src/modules/collab/canvas-doc-update.repository.ts`
- Test: `apps/api/src/modules/collab/canvas-doc-compact-fold.int.spec.ts`、`apps/api/src/modules/collab/canvas-doc-snapshot-row.int.spec.ts`

**Interfaces:**
- Produces:

```ts
async readCompactFoldHead(projectId: string): Promise<CompactFoldHead | null>             // null=无 CanvasDoc 行
async readCompactFoldBytes(projectId: string, generation: number, aboveSeq: bigint): Promise<number>
async readSnapshotRow(projectId: string, generation: number, snapshotRev: bigint): Promise<{ state: Buffer; stateSeq: bigint; stateHash: string; schemaVersion: number } | null>
async readSnapshotRowForShare(projectId: string, generation: number, snapshotRev: bigint): Promise<…同上…>   // 仅事务内可用
```

- Consumes: `CompactFoldHead`（T3）

- [ ] **Step 1: 写失败测试（int，真 PG）**

`canvas-doc-compact-fold.int.spec.ts`：①造 doc + 指针快照（`stateSeq=100`、`state` 有字节）+ 40 条 `seq∈(100,140]` 的行 → `readCompactFoldHead` 返回 `{generation, stateSeq:100n, pendingRows:40, oldestPendingAgeMs>0, baseBytes>0, maintenanceId:null}`；②`maintenanceId` 置某值 → 同一读返回非 null；③无 CanvasDoc 行 → `null`；④`readCompactFoldBytes(pid, g, 100n)` = 40 行 `octet_length` 之和；⑤**换代后形态**：直接改 `CanvasDoc` 使 `currentSnapshotRev=0`、`stateSeq=maxSeq`，`baseBytes` 仍等于 rev0 快照字节（**这条锁死 v3 的退化缺陷**）。

`canvas-doc-snapshot-row.int.spec.ts`：⑥`readSnapshotRow` 命中返回四列；⑦缺行返回 `null`（**不折空**）；⑧`readSnapshotRowForShare` 在事务内可读，事务外调用抛错或超时（Prisma 不强制，本档只测事务内正常路径 + 一个非事务调用被 `$transaction` 包裹后成功）。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/canvas-doc-compact-fold.int.spec.ts src/modules/collab/canvas-doc-snapshot-row.int.spec.ts`
Expected: FAIL——方法不存在。

- [ ] **Step 3: 落三读面**

`readCompactFoldHead` 按 §3.1 的 CTE SQL 原文（`h`/`b`/`u` 三子查询 + `CROSS JOIN`），事务 `{timeout: 2_000, maxWait: 2_000}`；`stateSeq`/`baseBytes` 出参转 `bigint`/`number`。

`readCompactFoldBytes` 按 §3.1 原文（复用调用方传的 `aboveSeq`，**不重读快照行**）。

`readSnapshotRow` = `findUnique` + `select` 四列 + `?? null`；`readSnapshotRowForShare` = `$queryRaw` 带 `FOR SHARE`（§3.3.1 A5 原文 SQL），**签名要求调用方已在事务内**（JSDoc 写明）。

- [ ] **Step 4: 跑测试**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/canvas-doc-compact-fold.int.spec.ts src/modules/collab/canvas-doc-snapshot-row.int.spec.ts && node scripts/check-raw-sql-time.mjs && node scripts/check-collab-census.mjs`
Expected: 全 PASS（`EXTRACT(EPOCH …)` 在豁免面；`FOR SHARE` 不改 census 面）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/canvas-doc-update.repository.ts apps/api/src/modules/collab/canvas-doc-compact-fold.int.spec.ts apps/api/src/modules/collab/canvas-doc-snapshot-row.int.spec.ts
git commit -m "feat(y6): repository 三读面（段一/段二/快照行点读+FOR SHARE）"
```

### Task 5: A1——`persistError` 持锁 + `resume()` 持锁（用例 41）

**Files:**
- Modify: `apps/api/src/modules/collab/collab-maintenance.service.ts`（`persistError:332-337`、`resume:687-699`）
- Test: `apps/api/src/modules/collab/collab-maintenance-persist-error.int.spec.ts`

**Interfaces:**
- Produces: `persistError(maintenanceId, stage, error)` 签名不变、语义改为「持锁写、失败抛出」；`resume()` 的 FAILED→VERIFYING 写持锁。
- Consumes: T2 的 `kind` 列。

- [ ] **Step 1: 写失败测试（用例 41 的 ④⑤ 两档——①③ 归 T11）**

④`resume()` 对一个 `stage='FAILED'` 且 `generation >= target` 的 restore op → 重新读库断言 `stage='VERIFYING'`（A1 前必红：裸 delegate 写被测试态写门拒）；⑤`persistError` 在 op 不存在时抛 `PERSIST_ERROR_NO_OP`（而非静默）+ 直接调用后**重新读库**断言 `stage='FAILED'`（A1 前必红）。

> **①③ 不在本任务写**：它们依赖 T11 才落地的「`run()` 入口代数判据」。先写会变成 skip，而 `check-int-coverage` 的零 skip 是硬门（`:79-83`）。T11 一次写成红→绿。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-maintenance-persist-error.int.spec.ts`
Expected: FAIL——④⑤ 两档红（④ 库行未变、⑤ 不抛）。

- [ ] **Step 3: 改 persistError 与 resume**

按 §3.3.5 原文：`persistError` 先 `findUnique` 取 `projectId`（缺 op 抛 `PERSIST_ERROR_NO_OP`），再 `$transaction(async tx => { await lockProject(tx, pid); await tx.maintenanceOperation.updateMany({...}) })`，**删除 `.catch(() => {})`**。`resume()` 的 `update` 同样改为持锁事务（`:693-696`）。

- [ ] **Step 4: 跑测试**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-maintenance-persist-error.int.spec.ts && node scripts/check-collab-census.mjs && node scripts/check-int-coverage.mjs`
Expected: PASS（④⑤ 绿；**本文件零 skip**）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/collab-maintenance.service.ts apps/api/src/modules/collab/collab-maintenance-persist-error.int.spec.ts
git commit -m "fix(y6): A1 persistError 持锁写+删空 catch，resume() 拨回 VERIFYING 持锁（用例 41④⑤；①③ 归 T11）"
```

### Task 6: 恢复请求面——六项校验抛错回滚 + 幂等四项 + 六列写入（用例 15/16/20/34/37）

**Files:**
- Modify: `apps/api/src/modules/collab/collab-maintenance.service.ts`（`request:202-285`、`MaintenanceRequestOutcome:110-112`）
- Test: `apps/api/src/modules/collab/collab-maintenance-restore-request.int.spec.ts`

**Interfaces:**
- Produces: `request({ …, restore?: { generation: number; snapshotRev: bigint; confirmGeneration: number } })`；outcome 新增 code `RESTORE_GENERATION_STALE | RESTORE_POINT_FUTURE | RESTORE_POINT_UNAVAILABLE | RESTORE_SNAPSHOT_CORRUPT | RESTORE_SCHEMA_MISMATCH | IDEMPOTENCY_PAYLOAD_MISMATCH | RESTORE_POINT_INVALID`。
- Consumes: T2 六列、T4 `readSnapshotRow`（plain——A5 的 `FOR SHARE` 归 T7）。

- [ ] **Step 1: 写失败测试**

①`snapshotRev='-1'|'abc'|'1.5'` → `RESTORE_POINT_INVALID` 且 `CanvasDoc.maintenanceId` 仍 NULL、`MaintenanceOperation` 零新行；②`generation > 当前` → `RESTORE_POINT_FUTURE` 闸 NULL；③`confirmGeneration ≠ 当前` → `RESTORE_GENERATION_STALE` 闸 NULL；④快照 `stateHash` 被篡改 → `RESTORE_SNAPSHOT_CORRUPT` 闸 NULL；⑤`schemaVersion` 不符 → `RESTORE_SCHEMA_MISMATCH` 闸 NULL；⑥快照缺行 → `RESTORE_POINT_UNAVAILABLE` 闸 NULL；⑦正向 → `{ok:true}`、op 行六列齐（`kind='restore'`、四坐标、`restoreTargetHash=null`）；⑧同键同四项重放 → 同 `maintenanceId`、`generation` 只 +1；⑨同键但 `restoreGeneration` 不同 → `IDEMPOTENCY_PAYLOAD_MISMATCH`；⑩同键但 `restoreConfirmGeneration` 不同 → 同上 409；⑪同键但 `kind` 不同 → 同上；⑫**六档失败后 `CanvasDoc.maintenanceId` 必为 NULL**（孤儿闸检测——这是本任务的核心断言）。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-maintenance-restore-request.int.spec.ts`
Expected: FAIL——`restore` opts 未支持。

- [ ] **Step 3: 落请求面**

`opts.restore` 加入；入口先做**语法校验**（非负整数字符串 `/^(0|[1-9]\d*)$/` + `BigInt` 可解析 + `Number.isSafeInteger`），非法直返 `RESTORE_POINT_INVALID`（**进事务前**，不开闸）。

闸事务内、`UPDATE` 成功之后、`create` 之前：①`confirmGeneration === gated.generation`；②`restore.generation <= gated.generation`；③`readSnapshotRow` 命中；④`sha256(state) === stateHash`；⑤`schemaVersion === CANVAS_DOC_SCHEMA_VERSION`。任一不过 → **`throw new RestoreRequestError(code)`**（typed），外层 `catch` 映射为 outcome code。`requireNoInFlight` 维持事务外（`:218-224`）。

两处 `maintenanceOperation.create` 的 `data` 加 `kind`（恒写 `'maintenance'`）与四坐标（`opts.restore` 时写）。

幂等分支（`:208-217`）：命中在档行时比 `kind` 与四坐标，任一不符 → `IDEMPOTENCY_PAYLOAD_MISMATCH`。

- [ ] **Step 4: 跑测试**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-maintenance-restore-request.int.spec.ts && node scripts/check-raw-sql-time.mjs`
Expected: PASS（十二档全绿；尤其 ⑫ 证明抛错回滚而非孤儿闸）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/collab-maintenance.service.ts apps/api/src/modules/collab/collab-maintenance-restore-request.int.spec.ts
git commit -m "feat(y6): 恢复请求面六项校验抛错回滚+幂等四项对账+六列写入（用例 15/16/20/34/37）"
```

### Task 7: A5 快照 `FOR SHARE` + A6 唯一冲突重读（用例 45）

**Files:**
- Modify: `apps/api/src/modules/collab/collab-maintenance.service.ts`（校验 #3 换 `readSnapshotRowForShare`；`P2002` 捕获）
- Test: `apps/api/src/modules/collab/collab-maintenance-restore-forshare.int.spec.ts`

**Interfaces:**
- Produces: 校验 #3 在事务内用 `readSnapshotRowForShare`；`create` 处捕获 `P2002` → 重读 → 四列对账。
- Consumes: T4 `readSnapshotRowForShare`、T6 的校验序。

- [ ] **Step 1: 写失败测试（用例 45 双腿 + P2002）**

①**请求先提交**：连接 A 开事务（闸已写 + `readSnapshotRowForShare` 已读，未提交）；连接 B 跑 `pruneSnapshots(pid, g, rev)`（应阻塞）→ A 提交 → B 继续 → 断言目标快照行**仍在**、`pruneSnapshots` 返回的删除计数不含它；②**剪枝先提交**：B 先删目标行提交 → A 的请求读到缺行 → `RESTORE_POINT_UNAVAILABLE`、`CanvasDoc.maintenanceId` 回 NULL；③`P2002`：两个并发 `request` 用同一 key 同载荷 → 一方成功、另一方返回**同一** `maintenanceId`（重读对账），不换代；④同 key 但载荷不同并发 → 一方成功、另一方 `IDEMPOTENCY_PAYLOAD_MISMATCH`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-maintenance-restore-forshare.int.spec.ts`
Expected: FAIL——① 目标行被 B 删掉（plain 读不阻塞剪枝）；③④ 抛未捕获 `P2002`。

- [ ] **Step 3: 换锁面 + 加 P2002 捕获**

校验 #3 改 `readSnapshotRowForShare(tx, …)`（§3.3.1 A5 原文）。`create` 包 `try/catch`：`err.code === 'P2002'` → 重读 `idempotencyKey` → 存在且四列全符 ⇒ 返回该 op；四列不符 ⇒ `IDEMPOTENCY_PAYLOAD_MISMATCH`；重读不到 ⇒ `PROJECT_NOT_FOUND`（Ruling：极端并发回滚，保守拒、不重试）。

- [ ] **Step 4: 跑测试**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-maintenance-restore-forshare.int.spec.ts`
Expected: PASS（①②③④ 全绿；①的阻塞用 `pg_locks` 或超时前置等待断言）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/collab-maintenance.service.ts apps/api/src/modules/collab/collab-maintenance-restore-forshare.int.spec.ts
git commit -m "fix(y6): A5 关闸事务 FOR SHARE 抗剪枝 + A6 幂等唯一冲突重读对账（用例 45）"
```

### Task 8: A2——提交前失败落 ABORTED 并解冻（用例 42 两腿）

**Files:**
- Modify: `apps/api/src/modules/collab/collab-maintenance.service.ts`（`switchingStage:436-470`、`run()` 的 REBUILDING 分支）
- Test: `apps/api/src/modules/collab/collab-maintenance-precommit-abort.int.spec.ts`

**Interfaces:**
- Produces: `switchingStage` 返回 `{ok:false, reason:'switch-tx-rolled-back'}`；REBUILDING 的 payload 构建包 try/catch → `restore-rebuild-failed`。
- Consumes: T2 的 `kind`。

- [ ] **Step 1: 写失败测试（用例 42 两腿）**

①`repo.vacuumReplace` 抛非 `vacuumRowsDrifted` 的 `Error` → `run()` 返回 `{result:'aborted', detail:'switch-tx-rolled-back'}`、**`frozen` 已清**（用 `isFrozen(pid)` 或 `docConnections` 面断言）、`CanvasDoc.generation` 不变、增量行集不变、无新快照行、`maintenanceId` 已清；②`buildRestorePayload` 抛 DB 异常 → `{result:'aborted', detail:'restore-rebuild-failed'}`、`frozen` 已清、代数不变。**A2 前两档都红**（异常逃出 → `run()` catch → FAILED 且 `frozen` 未清）。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-maintenance-precommit-abort.int.spec.ts`
Expected: FAIL——两档返回 `{result:'failed'}` 且 `frozen` 仍在。

- [ ] **Step 3: 落 A2**

`switchingStage` 的 `.catch` 加分支：非 `vacuumRowsDrifted` → `{aborted:'switch-tx-rolled-back', cause}`；`'aborted' in replaced` 的分档里加 `if (replaced.aborted === 'switch-tx-rolled-back') return { ok: false, reason: 'switch-tx-rolled-back' }`。`run()` 的 REBUILDING 分支把 `buildRestorePayload` 调用包 try/catch → `advance(ABORTED, {detail:{reason:'restore-rebuild-failed'}})` + `this.frozen.delete(pid)`。

**边界**：`generation >= targetGeneration` 的失败路径不改（仍 FAILED）——加一条断言锚在测试里（③：已提交后 VERIFYING 失败仍 `{result:'failed'}` 且 `frozen` 保留到 `advance` 之外）。

- [ ] **Step 4: 跑测试**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-maintenance-precommit-abort.int.spec.ts`
Expected: PASS（①② 绿、③ 锚绿）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/collab-maintenance.service.ts apps/api/src/modules/collab/collab-maintenance-precommit-abort.int.spec.ts
git commit -m "fix(y6): A2 提交点前失败落 ABORTED+解冻（switch-tx-rolled-back / restore-rebuild-failed）"
```

### Task 9: `buildRestorePayload` + REBUILDING 分叉 + `restoreTargetHash`（用例 12/13/14/40）

**Files:**
- Modify: `apps/api/src/modules/collab/collab-maintenance.service.ts`（`BuildRebuildPayload:105-108`、`run()` REBUILDING、新增 `buildRestorePayload`、`verifyingStage` restore 分支、`recordsOfHydration` 复用）
- Test: `apps/api/src/modules/collab/collab-maintenance-restore-payload.int.spec.ts`

**Interfaces:**
- Produces:

```ts
export type BuildRebuildPayload = (ctx: { hydrate: HydrationRow; sourceGeneration: number }) => Promise<
  | { ok: true; state: Buffer; updateRowCount: number; expectedNodes?: ReadonlySet<string> }
  | { ok: false; reason: string }
>;
async buildRestorePayload(pid: string, restore: { generation: number; snapshotRev: bigint }, sourceGeneration: number): Promise<…同上…>
```

- Consumes: T4 `readSnapshotRow`；T6/T7 的坐标列。

- [ ] **Step 1: 写失败测试（用例 12/13/14/17/18/19/40）**

①**正向**：造 rev1/2/3 → 恢复到 rev1 → 新代 `generation=+1`、内容=rev1 快照行可见态、`CanvasDocUpdate` 行数 0、指针 `currentSnapshotRev=0`、op `COMPLETED`、`restoreTargetHash` 非空 64 字符；②**零 `readAt`/`loadForHydration`（REBUILDING）**：spy 断言 `readAt`/`loadForHydrationAt` 全程零调用、`loadForHydration` **仅在 VERIFYING 段一次**（用例 40）；③**删光该代全部增量行后恢复仍成功**（用例 12 后半）；④**中间行已 purge**：`seq∈(rev1.stateSeq, pgSeq]` 被 `purgeBelow` 删 → 仍成功（用例 13）；⑤**rev0**：`(g,0,0)` → 成功（用例 14）；⑥**pin 活跃（用例 17）**：`CanaryPin` 未过期行在位 → `aborted: canary-pin-active`、解冻、零换代（这条在 `vacuumReplace:750-753` 的既有分支上，本任务只断言 restore 档的 `run()` 把它正确映射成 aborted + 清 frozen）；⑦`Y.Text` 根 → `aborted: restore-unsupported-root`、零换代（用例 18）；⑧`vacuumEquivalent` 返回 false（注入桩）→ `aborted: restore-equivalence-failed`、**断言不是 FAILED**（用例 19）；⑨`restoreTargetHash` 与 `recordsOfHydration({state: rebuiltState, updates:[]})` 的 sha256 逐字节相等。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-maintenance-restore-payload.int.spec.ts`
Expected: FAIL——`buildRestorePayload` 不存在、REBUILDING 仍先装载。

- [ ] **Step 3: 落 payload 与分叉**

`buildRestorePayload` 按 §3.3.2 原文（`readSnapshotRow` → SHA-256 校验 → `schemaVersion` 校验 → 单次 `applyUpdate` → `rebuildDocFaithful` → `vacuumEquivalent` → `expectedNodes = frameNodeIdsOf(src)` → `updateRowCount: await repo.count(pid)`）。`frameNodeIdsOf` 从 T10 的 `collab-restore-align.service.ts` import——**若 T10 未派则本任务先内联一份并在 T10 改 import**（Ruling 9）。

`run()` 的 REBUILDING 分支：`if (op.kind === 'restore') { payload = await this.buildRestorePayload(...) 包 try/catch(A2) } else { const hydrate = await loadForHydration; …原逻辑 }`——**restore 分支不调 `loadForHydration`**。

REBUILDING 末：`restoreTargetHash` + `RESTORE_TARGET` 审计行写在同一 `lockProject` 事务（§3.3.3 原文）。

`verifyingStage` 加 `if (op.kind === 'restore')` 分支：空 hash → FAILED；`loadForHydration` → `recordsOfHydration` → 比对；`schemaVersion` 不符 → FAILED。**不读审计行**、**不做对齐**。

`collab-compact.metrics.ts` 加 `collab_restore_total{result}` 与 `collab_restore_duration_seconds`。

- [ ] **Step 4: 跑测试**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-maintenance-restore-payload.int.spec.ts && node scripts/check-spec-consistency.mjs`
Expected: PASS（八档全绿）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/collab-maintenance.service.ts apps/api/src/modules/collab/collab-maintenance-restore-payload.int.spec.ts apps/api/src/modules/collab/collab-compact.metrics.ts
git commit -m "feat(y6): 恢复 payload 点读重建+REBUILDING 不装载+restoreTargetHash（用例 12/13/14/18/19/40）"
```

### Task 10: 生命周期对齐搬进 `vacuumReplace.inTx`（用例 35 + 用例 42 第三腿）

**Files:**
- Create: `apps/api/src/modules/collab/collab-restore-align.service.ts`
- Modify: `apps/api/src/modules/collab/collab-maintenance.service.ts`（`switchingStage` 第四参 + `inTx` 回调）
- Test: `apps/api/src/modules/collab/collab-restore-align.int.spec.ts`

**Interfaces:**
- Produces:

```ts
export function frameNodeIdsOf(doc: Y.Doc): Set<string>
export async function alignLifecycleProjectionInTx(tx: Prisma.TransactionClient, projectId: string, expected: ReadonlySet<string>): Promise<{ activated: number; deleted: number }>
```

- Consumes: T9 的 `expectedNodes`。

- [ ] **Step 1: 写失败测试（用例 35 七档 + 用例 42 第三腿）**

①**甲被恢复**：快照后删甲 → 恢复 → 甲当前行 `state='ACTIVE'`（新 `lifecycleSeq`）、`DeliveryFence.state='ACTIVE'` 且 `fenceSeq` = 新行值、甲旧行 `isCurrent=false` 仍在；②**乙被拿掉**：快照后新建乙 → 恢复 → 乙当前行 `DELETED`、fence `DELETED`、`LifecycleObligation` 计数不变；③`RefundObligation` 行数不变、已 `DONE` 的义务不改写；④**同事务回滚**：注入抛错桩 → `CanvasDoc.generation` 不变、`CanvasDocUpdate` 行集不变、`CanvasDocSnapshot` 无新行、`maintenanceId` 由后续 ABORTED 清掉；⑤**清扫一轮**：`LifecycleObligationSweeper.tick()` → 新代 `RuntimeEvent` 无甲 `node.deleted`、甲的在飞 `ArtifactProjection` 不 `orphaned`、`RefundObligation` 不新增；⑥**空期望集仍跑**：恢复到无帧节点的画布 → 所有当前 ACTIVE 帧节点收成 `DELETED`（锁死「空集不是跳过」）；⑦`kind='maintenance'` 不跑对齐（维护换代后 `NodeLifecycle` 行数不变）；⑧**用例 42 第三腿**：对齐桩抛错时 `run()` 返回 `{result:'aborted', detail:'switch-tx-rolled-back'}` 且 `frozen` 已清（补 T8 两腿之外的对齐档，见 Ruling 3）。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-restore-align.int.spec.ts`
Expected: FAIL——对齐不存在，①②⑥ 全红（甲停在 DELETED、乙仍 ACTIVE）。

- [ ] **Step 3: 落对齐**

`collab-restore-align.service.ts` 按 §3.3.10 原文（`frameNodeIdsOf` + `alignLifecycleProjectionInTx` 五行逻辑 + `MAX(lifecycleSeq)+1` + `createMany` + fence `unnest` upsert）。`vacuumReplace.inTx` 由 `switchingStage` 传入：`if (op.kind === 'restore' && expectedNodes != null) await alignLifecycleProjectionInTx(tx, pid, expectedNodes)`——放在既有 stage 写之后、`inTx` 结束前。

`switchingStage` 第四参扩 `expectedNodes?: ReadonlySet<string>`。

- [ ] **Step 4: 跑测试与锚**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-restore-align.int.spec.ts && node scripts/check-collab-census.mjs && node scripts/check-raw-sql-time.mjs`
Expected: PASS（八档全绿〔用例 35 七档 + 用例 42 第三腿〕；新文件无 `process.env` 读、raw SQL 时间语义零命中）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/collab-restore-align.service.ts apps/api/src/modules/collab/collab-maintenance.service.ts apps/api/src/modules/collab/collab-restore-align.int.spec.ts
git commit -m "feat(y6): 生命周期对齐搬进 vacuumReplace.inTx（用例 35 七档）"
```

### Task 11: `run()` 入口代数判据 + 损坏态（用例 21/21b/22/33）

**Files:**
- Modify: `apps/api/src/modules/collab/collab-maintenance.service.ts`（`run:508-645` 入口）
- Test: `apps/api/src/modules/collab/collab-maintenance-restore-resume.int.spec.ts`

**Interfaces:**
- Produces: `run()` 入口的 restore 代数判据（未提交 → ABORTED / `SWITCHING` 未前进 → FAILED 持锁写 / 已提交 → roll-forward）；`verifyingStage` 的 restore 分支拒绝回落 EXPORTING。
- Consumes: T5 的持锁 `persistError`、T9 的 verifying 分支。

- [ ] **Step 1: 写失败测试（用例 21/21b/22/33 + 用例 41 的 ①③）**

①**单元（用例 33）**：`run(mid)`（不带 `buildRebuildPayload`）对停在 `REBUILDING` 且 `generation < target` 的 restore op → `{result:'aborted', detail:'restore-resume-unsupported'}`、`frozen` 清、`loadForHydration` 零调用；②**端到端（用例 21）**：REBUILDING 段 kill → `resumeActiveOnBoot()` → op `ABORTED`、解冻、代数不变；③**损坏态（用例 21b + 41①③）**：手工 `stage='SWITCHING'` 且代数未前进 → `failed` + error 含 `switch-without-generation` + **重新读库 `stage='FAILED'`** + `loadForHydration` 零调用 + 再跑不改写；④**不假绿（用例 22）**：清空 `restoreTargetHash` → VERIFYING `FAILED`（**重新读库**）；`restoreTargetHash` 空且最新审计是 `EXPORTING` → 仍 FAILED；失败后 `maintenanceId` 仍非空（FAILED 持留）。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-maintenance-restore-resume.int.spec.ts`
Expected: FAIL——①②③ 红（REBUILDING 崩溃后续跑当前态；损坏态落库假绿）。

- [ ] **Step 3: 落判据**

`run()` 在 `readStage` 之后、段循环之前插入 §3.3.5 原文的 restore 判据块（`op.kind === 'restore'` + 非终态 + `readCanvasDocHead`）：未提交 → `SWITCHING` 档走 `persistError`（A1 后可真落库）+ FAILED；其余 → `advance(ABORTED, {restore-resume-unsupported})` + `frozen.delete`。已提交 → 继续现有分支（`derivePayloadForResume` 零改动）。

①③ 两档**写在同一个 spec 文件里**（`collab-maintenance-restore-resume.int.spec.ts` 或 T5 那个文件，二选一但同一批跑）；T5 未写它们，故无 skip 可解——`check-int-coverage` 的零 skip 从 T5 起就成立。

- [ ] **Step 4: 跑测试与覆盖率门**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-maintenance-restore-resume.int.spec.ts src/modules/collab/collab-maintenance-persist-error.int.spec.ts && node scripts/check-int-coverage.mjs`
Expected: PASS（四档全绿；零 skip 恢复）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/collab-maintenance.service.ts apps/api/src/modules/collab/collab-maintenance-restore-resume.int.spec.ts apps/api/src/modules/collab/collab-maintenance-persist-error.int.spec.ts
git commit -m "fix(y6): run() 入口代数判据+损坏态持锁 FAILED（用例 21/21b/22/33）"
```

### Task 12: 恢复控制器五端点（用例 23/36/46）

**Files:**
- Create: `apps/api/src/modules/collab/collab-restore.controller.ts`
- Modify: `apps/api/src/modules/collab/collab.module.ts`（注册控制器）
- Test: `apps/api/src/modules/collab/collab-restore.controller.int.spec.ts`

**Interfaces:**
- Produces:

```
POST   /api/collab/doc/:projectId/restore
GET    /api/collab/doc/:projectId/restore-points
GET    /api/collab/doc/:projectId/restore/status
POST   /api/collab/doc/:projectId/restore/abort
POST   /api/collab/doc/:projectId/restore/resume
```

- Consumes: `perm.resolve`、`maintenance.request/abort/resume/run`、T9 的 payload。

- [ ] **Step 1: 写失败测试（用例 23/36/46）**

①**目录（用例 23）**：`GET .../restore-points` 返回剪枝后仍在的坐标集，不含已 prune 的；②**所有者可用（用例 36）**：`PROJECT_OWNER`（个人创建者 + 团队 OWNER 两档）在**未设 `COLLAB_ADMIN_TOKEN`** 下**五个端点**全通；非 OWNER 编辑者 403；③**status 只返 restore（用例 36 后半）**：并存一条 maintenance op 时仍只返回 `kind='restore'` 最新一条；④**resume（用例 46）**：已换代 FAILED → 拨回 VERIFYING 并跑到终态；代数未前进 → `409 NEW_OPERATION_REQUIRED`，换新键再请求走 FAILED 接管；同键重放（op 已 COMPLETED/ABORTED）→ 同 `maintenanceId` 不换代；⑤**abort**：SWITCHING 前 → 解冻+清闸；SWITCHING 起 → `409 NOT_ABORTABLE`；无 op → 404。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-restore.controller.int.spec.ts`
Expected: FAIL——控制器不存在。

- [ ] **Step 3: 落控制器**

按 §3.3.9 原文：类级**不挂** `CollabAdminAuthGuard`；每个 handler 首段 `perm.resolve` + `role === 'PROJECT_OWNER' || user.role === 'ADMIN'`，否则 `ForbiddenException`。`restore-points` 的 SQL 按 §3.3.7。`status`/`abort`/`resume` 都先 `findFirst({ where: { projectId, kind: 'restore' }, orderBy: { createdAt: 'desc' } })`。`resume` 委托 `maintenance.resume(mid)` 再 `void maintenance.run(mid)`（照现有维护控制器 `:59-61` 形态）。

- [ ] **Step 4: 跑测试**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-restore.controller.int.spec.ts && node scripts/check-collab-census.mjs`
Expected: PASS（八档全绿）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/collab-restore.controller.ts apps/api/src/modules/collab/collab.module.ts apps/api/src/modules/collab/collab-restore.controller.int.spec.ts
git commit -m "feat(y6): 恢复控制器五端点（perm.resolve OWNER/ADMIN，含 resume）（用例 23/36/46）"
```

### Task 13: A3 资金事务内判定 + A4 代际墓碑 + 三执行器（用例 39/43/44）

**Files:**
- Modify: `apps/api/src/modules/collab/lifecycle-obligation.sweeper.ts`（`executeFeedTombstone:173-192`、`executeNodeDeletedCleanup:195-206`、`executeExecFinalize:163-170`）
- Modify: `apps/api/src/modules/team/team-credit.service.ts`（`drainRefundObligation:421-464`）
- Test: `apps/api/src/modules/collab/lifecycle-obligation-revived.int.spec.ts`、`apps/api/src/modules/team/team-credit-refund-revived.int.spec.ts`

**Interfaces:**
- Produces: 三条执行器各自的持锁事务 + `isCurrent` 重读；`executeFeedTombstone` 去重加代际谓词 + `appendEventInTx`；`drainRefundObligation` 在 `lockBalance` 之后读 `NodeLifecycle` 当前行 `FOR UPDATE`。`collab_lifecycle_obligation_skipped_total{kind,reason}`。
- Consumes: `GenerationIntent.projectId/nodeId`（`schema.prisma:1464-1465`，已存在）。

- [ ] **Step 1: 写失败测试（用例 39/43/44）**

**用例 39**：三条义务各一行 + 当前行 `ACTIVE` → `tick()` → ①三行 `DONE`；②`RuntimeEvent` 无新 `node.deleted`；③`ArtifactProjection` 非 `orphaned`；④**同批另一项目一条 DELETED 节点的 PENDING 退款义务照常收口**（不饿死）；⑤`drainRefundObligations` 仍被调用（spy）。反档：当前行 `DELETED` → 三行按原逻辑。

**用例 43**：①恢复换代后旧代已有甲 `node.deleted` → 新代再删甲 → 新代 `RuntimeEvent` 有新的甲 `node.deleted`；②同代重复删除去重命中 → 无第二条；③`appendEventInTx` 抛错 → 义务不记 `DONE`（回滚）。

**用例 44**：甲 `DELETED` 下产生 PENDING 退款 → 在同一资金事务边界内翻成 `ACTIVE` → `drainRefundObligations` → ①该笔 `SETTLED`；②`GenerationIntent` 仍 `RUNNING`；③无 `release` 台账行；④同批另一笔正常义务照常 `collected`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/lifecycle-obligation-revived.int.spec.ts src/modules/team/team-credit-refund-revived.int.spec.ts`
Expected: FAIL——39①②③④、43①、44①②③ 全红（执行器零重读、去重不看代、资金事务无判定）。

- [ ] **Step 3: 落三处**

`sweeper`：`executeFeedTombstone`/`executeNodeDeletedCleanup` 各自 `$transaction(async tx => { await lockProject(tx, pid); 重读 isCurrent; ACTIVE → return true; … })`；墓碑去重 SQL 加 `AND generation = ${generation}::int`，事件写 `this.feed.appendEventInTx(tx, …)`，`notifyProject` 移到事务 `.then()` 之后。`executeExecFinalize`：先读当前行，`ACTIVE` → 跳 `collectExecFinalize`，**仍调 `drainRefundObligations`**。

`team-credit.service.ts`：`drainRefundObligation` 的 `$transaction` 内 `lockBalance` 之后加 §3.3.11 A3 的 `SELECT state FROM "NodeLifecycle" … FOR UPDATE`；`ACTIVE` → `refundObligation.updateMany({id, state:'PENDING'} → SETTLED)` + `return`（**只出这一笔**，函数返 `'settled'`）。

- [ ] **Step 4: 跑测试与资金域门**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/lifecycle-obligation-revived.int.spec.ts src/modules/team/team-credit-refund-revived.int.spec.ts && node scripts/check-ledger-single-writer.mjs && node scripts/check-raw-sql-time.mjs`
Expected: PASS（全绿；资金域锁序门不红——`lockBalance` 仍是首句）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/lifecycle-obligation.sweeper.ts apps/api/src/modules/team/team-credit.service.ts apps/api/src/modules/collab/lifecycle-obligation-revived.int.spec.ts apps/api/src/modules/team/team-credit-refund-revived.int.spec.ts
git commit -m "fix(y6): A3 退款判定进资金事务+A4 代际墓碑+三执行器认当前行（用例 39/43/44）"
```

### Task 14: 门限接线——`maybeCompact` + poller keyset + 关闸（用例 5/6/31/32①-④/38）

**Files:**
- Modify: `apps/api/src/modules/collab/collab-persistence.service.ts`（`maybeCompact:740-757`）
- Modify: `apps/api/src/modules/collab/collab-compact.poller.ts`（`tick`、候选 SQL、两游标）
- Modify: `scripts/check-collab-module-size.mjs`（persistence 锚上抬）
- Test: `apps/api/src/modules/collab/collab-compact-poller-gate.spec.ts`、`apps/api/src/modules/collab/collab-compact-gate-wiring.int.spec.ts`

**Interfaces:**
- Consumes: T3 纯函数 + `readCompactFoldParams`（T1）+ T4 `readCompactFoldHead/FoldBytes`。
- Produces: poller 两个独立 keyset 游标（折叠 / 旧代）；`collab_compact_poll_tick_total` 的 `skipped-gate` 拆成 `skipped-interval`/`skipped-below-threshold`/`skipped-maintenance`。

- [ ] **Step 1: 写失败测试（用例 5/6/7/31/32①-④/38）**

①**失败不折（用例 5）**：段一抛错 → 不调 `repo.compact`、计 `stats-error`、调用点不抛；段二抛错 → 同；`pendingRows=10000` → **段二零调用**且折叠；②**worker 首 tick 不风暴（用例 6）**：`lastAt` 未播种 + 1 行 + 1s 龄 + 字节不足 → 不折；③**两侧一致（用例 7）**：同一组 stats 输入分别喂 `maybeCompact` 与 `poller.tick`，两者对 `repo.compact` 的调用决定一致（同时折 / 同时不折）——这条锁死「api 与 worker 用同一个纯函数、不各抄一份阈值」；④**公平性（用例 31）**：60 候选 → tick1 处理前 50、tick2 处理剩余 10（第 51-60 名被 `repo.compact` 调用）；⑤**关闸（用例 32①-④）**：`maintenanceId` 非空 → 候选 SQL 不返回它、`maybeCompact` 不调 compact（计 `maintenance`）、`resumePurges` 不扫它、旧代扫描不扫它；⑥**年龄门边界（用例 38）**：120 候选 → 三 tick 扫到 101-120；`stats-error` 轮次**不更新 `lastCompactAt`**（下一 tick 立即重试）。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -- src/modules/collab/collab-compact-poller-gate.spec.ts && pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-compact-gate-wiring.int.spec.ts`
Expected: FAIL——现码只有时间门、无游标。

- [ ] **Step 3: 接线**

`maybeCompact`：既有时间门早退 → `readCompactFoldHead` → `maintenanceId != null` 计 `maintenance` 后 return → `decideCompactFoldHead` → `need` 时 `readCompactFoldBytes` + `decideCompactFoldBytes` → 非 go 计指标后 return → go 则 `repo.compact`。**失败（catch）→ 计 `stats-error` 且不写 `lastCompactAt`**（现状 `:756` 只在 `compacted===true` 时写，保持）。

`poller.tick`：候选 SQL 加 keyset + `maintenanceId IS NULL`（§3.1 原文 SQL，`COMPACT_POLL_BATCH=50` 改 import `readCompactPollIntervalMs`）；同一判据用 poller 自有 `lastCompactAt`；新增旧代收敛扫描（§3.2 原文 SQL）+ 独立游标。

- [ ] **Step 4: 跑测试与锚**

Run: `pnpm --filter @flowweb/api test -- src/modules/collab/collab-compact-poller-gate.spec.ts && pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-compact-gate-wiring.int.spec.ts && node scripts/check-collab-module-size.mjs && node --test scripts/check-collab-module-size.test.mjs`
Expected: PASS（persistence 锚按实测上抬 + `.test.mjs` 同批改并写理由）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/collab-persistence.service.ts apps/api/src/modules/collab/collab-compact.poller.ts apps/api/src/modules/collab/collab-compact-poller-gate.spec.ts apps/api/src/modules/collab/collab-compact-gate-wiring.int.spec.ts scripts/check-collab-module-size.mjs scripts/check-collab-module-size.test.mjs
git commit -m "feat(y6): maybeCompact 四阈值+poller keyset 两游标+维护关闸（用例 5/6/31/32/38）"
```

### Task 15: K/N 保留 + `pruneSnapshots` + 旧代收敛（用例 8/9/10/11）

**Files:**
- Modify: `apps/api/src/modules/collab/canvas-doc-update.repository.ts`（`pruneSnapshots:1142-1177`）
- Modify: `apps/api/src/modules/collab/collab-maintenance.service.ts`（`postSwitchActions` 加 prune）
- Test: `apps/api/src/modules/collab/canvas-doc-snapshot-retention.int.spec.ts`

**Interfaces:**
- Consumes: T1 `readCompactRetentionParams`；T7 的 restore op 行（目标行排除用）。

- [ ] **Step 1: 写失败测试（用例 8/9/10/11）**

①`K=2` → 当代保 2；`K=3` → 第三次发布后仍保 3；`K=1`/`K=99` → 钳制到 2/10；②`N=2` → 最近两代各保 top-1、更早整代删；`N=1` → 只保上一代；③**pin 豁免**：未过期 pin 引用的行仍在、过期后下轮收敛；④**旧代收敛（用例 11）**：零写入项目 `vacuumReplace` 后 `postSwitchActions` 触发 prune → 按 N 收敛（**修复前红**）；poller 旧代扫描在无新写入时也收敛（**修复前红**）；⑤**restore 目标行排除**：未终态 restore op 指向的快照行不被删（K/N 收紧时）、其余行照常收敛；终态后下一轮按 N 收敛。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/canvas-doc-snapshot-retention.int.spec.ts`
Expected: FAIL——①② 红（`LIMIT 2` 字面量）、④ 红（无 prune 调用）、⑤ 红（目标行被删）。

- [ ] **Step 3: 落 K/N 与收敛**

`pruneSnapshots`：当代 `LIMIT ${keep}`；旧代两段（`generation >= current-N` 各保 `MAX(rev)`、`< current-N` 整代删）；三条 DELETE 全带 pin 豁免 + restore 目标行 `NOT EXISTS`（§3.2 原文 SQL）；`void currentRev` 保留。

`postSwitchActions` 加 `void repo.pruneSnapshots(pid, targetGeneration, 0n).catch(WARN)`（**在换代提交之后**，不放进 `vacuumReplace` 事务）。

`collabSnapshotPruneDeletedTotal` 按 `scope` 发。

- [ ] **Step 4: 跑测试**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/canvas-doc-snapshot-retention.int.spec.ts`
Expected: PASS（五档全绿）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/canvas-doc-update.repository.ts apps/api/src/modules/collab/collab-maintenance.service.ts apps/api/src/modules/collab/canvas-doc-snapshot-retention.int.spec.ts
git commit -m "feat(y6): 快照 K/N 保留+旧代收敛+restore 目标行排除（用例 8/9/10/11）"
```

### Task 16: 删行栅栏落 DELETE 谓词（用例 32⑤⑥）

**Files:**
- Modify: `apps/api/src/modules/collab/canvas-doc-update.repository.ts`（`purgeBelow:984-1018`、`hydrateWithRecovery:603-617`）
- Test: `apps/api/src/modules/collab/canvas-doc-purge-fence.int.spec.ts`

**Interfaces:**
- Produces: `purgeBelow` 两批 DELETE 各带 `CanvasDoc.maintenanceId IS NULL`；`hydrateWithRecovery` 调 compact 前读闸跳过。
- Consumes: 无。

- [ ] **Step 1: 写失败测试（用例 32⑤⑥）**

①闸持有期间**直接调** `purgeBelow(pid, g, belowSeq)` → `CanvasDocUpdate` 行数**不变**（正确性落 DELETE 谓词，不是调用方跳过）；②`CanvasDocCoalesced` 行数同样不变；③`deletedRows` 如实返回 0；④清闸后再调 → 正常删、`deletedRows>0`；⑤**非目标行仍收敛**：闸持有期间 `pruneSnapshots` 仍删非目标快照行（证明不是整段跳过）；⑥`hydrateWithRecovery` 在闸持有 + 可重试装载错误下 → `repo.compact` 零调用（spy）。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/canvas-doc-purge-fence.int.spec.ts`
Expected: FAIL——① 行被删（现码无闸谓词）、⑥ `compact` 被调用。

- [ ] **Step 3: 落谓词**

`purgeBelow` 的 `CanvasDocUpdate` 批删 victims CTE 加 `AND EXISTS (SELECT 1 FROM "CanvasDoc" d WHERE d."projectId" = u."projectId" AND d."maintenanceId" IS NULL)`；`CanvasDocCoalesced` 单语句同形加一条。`hydrateWithRecovery` 调 `this.compact` 之前读 `CanvasDoc.maintenanceId`，非空则跳过 compact 直接收紧预算重试装载。

- [ ] **Step 4: 跑测试**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/canvas-doc-purge-fence.int.spec.ts && node scripts/check-raw-sql-time.mjs`
Expected: PASS（六档全绿）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/canvas-doc-update.repository.ts apps/api/src/modules/collab/canvas-doc-purge-fence.int.spec.ts
git commit -m "fix(y6): purgeBelow 两批 DELETE 自带维护闸谓词+hydrateWithRecovery 前置判闸（用例 32⑤⑥）"
```

### Task 17: drift 行数口径（用例 30）

**Files:**
- Modify: `apps/api/src/modules/collab/collab-maintenance.service.ts`（`rebuildCanonical:420-432` 变 async）
- Modify: `apps/api/src/modules/collab/collab-shrink.service.ts`（`:339-349` 的 `updateRowCount`）
- Test: `apps/api/src/modules/collab/collab-maintenance-drift-count.int.spec.ts`

**Interfaces:**
- Produces: `rebuildCanonical` 返回 `updateRowCount: await repo.count(pid)`（async）；shrink payload 同口径。
- Consumes: T4 已存在的 `repo.count`。

- [ ] **Step 1: 写失败测试（用例 30）**

维护闸持有期间行集不变 → `rebuildCanonical` 与 shrink 的 `updateRowCount === repo.count(pid)`（全项目行数）→ `vacuumReplace` 不抛 `vacuumRowsDrifted`；**修复前红**（`hydrate.updates.length` 只是装载尾、与实际行数不等）。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-maintenance-drift-count.int.spec.ts`
Expected: FAIL——`updateRowCount` 用装载尾长度。

- [ ] **Step 3: 改口径**

`rebuildCanonical` 改 async、返回 `count`；`run()` 的 REBUILDING 与 `derivePayloadForResume` 随之 `await`；shrink 的 `buildRebuildPayload` 返回 `updateRowCount: await this.docRepo.count(pid)`。

同批改既有夹具：`canvas-doc-update.repository.spec` 的 drift 用例、`collab-shrink.spec:1313`、`collab-maintenance.t27.int.spec:302`。

- [ ] **Step 4: 跑测试 + 相邻回归**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-maintenance-drift-count.int.spec.ts && pnpm --filter @flowweb/api test -- src/modules/collab/collab-shrink.spec.ts src/modules/collab/canvas-doc-update.repository.spec.ts`
Expected: PASS（含既有两套 spec 全绿——夹具按 count 语义改写）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/collab-maintenance.service.ts apps/api/src/modules/collab/collab-shrink.service.ts apps/api/src/modules/collab/collab-maintenance-drift-count.int.spec.ts apps/api/src/modules/collab/canvas-doc-update.repository.spec.ts apps/api/src/modules/collab/collab-shrink.spec.ts apps/api/src/modules/collab/collab-maintenance.t27.int.spec.ts
git commit -m "fix(y6): drift 行数口径改 repo.count（用例 30）"
```

### Task 18: GC 壳候选 + 表膨胀 gauge + `_max` 阈值（用例 24/25）

**Files:**
- Create: `apps/api/src/modules/collab/collab-relations.metrics.ts`
- Modify: `apps/api/src/modules/collab/collab-observability-wiring.ts`（挂 collect 回调）、`collab-compact.metrics.ts`（gc shell 两指标）
- Modify: `scripts/collab-health-thresholds.mjs` + `.test.mjs`
- Test: `apps/api/src/modules/collab/collab-relations-metrics.int.spec.ts`

**Interfaces:**
- Produces: `collab_relations_{dead_tup,live_tup,last_autovacuum_seconds}{table}`、`collab_relations_{dead_tup,last_autovacuum_seconds}_max`、`collab_relations_stats_fail_total`、`collab_gc_shell_rebuild_candidate_total`、`yjs_gc_shell_bytes`。
- Consumes: `tombstoneBytes`/`snapshotBytes`（compact 成功分支）。

- [ ] **Step 1: 写失败测试（用例 24/25）**

①**GC 壳（用例 24）**：`tombstoneBytes=1MiB ∧ snapshotBytes=8MiB`（阈值 `max(1MiB, 8MiB*0.25)=2MiB`）→ 不计数；`snapshotBytes=2MiB`（阈值 1MiB）→ counter +1、gauge set；②**bloat（用例 25）**：真 PG 下三表有样本；人为 DELETE 后 `n_dead_tup>0`；SQL 失败 → `stats_fail_total` 且**不置 0**；`last_autovacuum` NULL → `-1` 且 `_max` 排除（全 -1 时 `_max=-1`）；三表全查不到 → `_max=-1`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-relations-metrics.int.spec.ts`
Expected: FAIL——模块不存在。

- [ ] **Step 3: 落指标**

`collab-relations.metrics.ts` 按 §3.5 表（`{table}` 三值、`_max` 无标签）。`registerMetricsCollector` 挂 api（照 `yjs_updates_rows_total` 惯例）。compact 成功分支加 gc 壳判据（§3.4）。健康阈值加三档（`_max` 两档 + `stats_fail_total`），`check-collab-health.test.mjs` 的 `THRESHOLDS` 键 ⊆ `*.metrics.ts` 提取集自动覆盖。

- [ ] **Step 4: 跑测试与健康门**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-relations-metrics.int.spec.ts && node --test scripts/check-collab-health.test.mjs && node scripts/check-spec-consistency.mjs`
Expected: PASS（metric-names 域：五个新指标名须与 spec §7 一致）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/collab-relations.metrics.ts apps/api/src/modules/collab/collab-observability-wiring.ts apps/api/src/modules/collab/collab-compact.metrics.ts apps/api/src/modules/collab/collab-relations-metrics.int.spec.ts scripts/collab-health-thresholds.mjs scripts/check-collab-health.test.mjs
git commit -m "feat(y6): 表膨胀 gauge+_max 聚合+GC 壳候选（用例 24/25）"
```

### Task 19: 容量模型 + 双口径（用例 26/27）

**Files:**
- Create: `scripts/collab-capacity-model.mjs`
- Modify: `apps/api/src/modules/collab/collab-compact.metrics.ts`（`yjs_snapshot_bytes_per_live_node`）
- Test: `scripts/collab-capacity-model.test.mjs`

**Interfaces:**
- Produces: `collab-capacity-model.mjs` 的纯函数（`computeDerived(metricsText, envUpperBounds)`）与 CLI；`yjs_snapshot_bytes_per_live_node` histogram（compact 单点 `snapshotBytes / temp.getMap('nodes').size`）。
- Consumes: 两进程 `/metrics` 文本。

- [ ] **Step 1: 写失败测试（用例 26/27）**

①给固定 metrics 样本 → 派生值（内存占用率/单 doc 平均字节/连接密度/compact 写放大/增量行斜率）正确；②`loaded_documents=0` → 除零保护（返回 0 或 null，不 NaN/Infinity）；③缺指标 → 该项 null 不整体崩；④`yjs_snapshot_bytes_per_live_node` 在 compact 后有样本（int）。

- [ ] **Step 2: 跑测试确认失败**

Run: `node --test scripts/collab-capacity-model.test.mjs`
Expected: FAIL——脚本不存在。

- [ ] **Step 3: 落脚本与 histogram**

`collab-capacity-model.mjs` 纯读 + 除零保护（照 `check-*` 家族形态：export helper 供 node:test、`isMain` 才跑 CLI）。compact 成功分支加 `yjs_snapshot_bytes_per_live_node.observe(snapshotBytes / max(1, liveNodes))`。

`collab-ops-runbook.md` 加「字节预算双口径」新节（§3.6 原文）。

- [ ] **Step 4: 跑测试**

Run: `node --test scripts/collab-capacity-model.test.mjs && node scripts/collab-capacity-model.mjs --metrics-file <样例路径>`
Expected: PASS（纯读 CLI 对样例文件输出派生量；无样例时 `mjs` 打用法并以 exit 2 退出——与 `check-*` 家族结构性子命令惯例一致）。

- [ ] **Step 5: Commit**

```bash
git add scripts/collab-capacity-model.mjs scripts/collab-capacity-model.test.mjs apps/api/src/modules/collab/collab-compact.metrics.ts docs/superpowers/collab-ops-runbook.md
git commit -m "feat(y6): 容量模型脚本+双口径声明+yjs_snapshot_bytes_per_live_node（用例 26/27）"
```

### Task 20: 恢复演练装置——PG 备份/恢复 + MinIO 版本化（用例 28/29）

**Files:**
- Create: `apps/api/src/modules/collab/collab-pg-backup-restore.int.spec.ts`、`scripts/minio-versioning.mjs` + `.test.mjs`
- Modify: `.github/workflows/ci.yml`（pg client 步，与 T21 同批）

**Interfaces:**
- Produces: PG 六表族 dump→scratch→restore→C9→drop 全链 int 用例；MinIO 调用序 mock + `--live` 模式。
- Consumes: T12 的 restore 端点面（scratch 库上跑一次 C9）。

- [ ] **Step 1: 写失败测试（用例 28/29）**

①**PG 演练（用例 28）**：`pg_dump -Fc` 六表族 → `pg_restore` 到 scratch 库 → 断言表集/行数/世代纪律/`SystemHistory` 单行 → 在 scratch 上跑通一次 C9 → `DROP DATABASE`。`PG_BIN_DIR` 或 PATH 探测，**缺失即红**（不 skip——`check-int-coverage` 零 skip 硬门）。②**MinIO mock（用例 29）**：调用序六步断言；`--live` 模式对本地 MinIO 实跑产出证据文件到 `gate-evidence/`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-pg-backup-restore.int.spec.ts && node --test scripts/minio-versioning.test.mjs`
Expected: FAIL——两文件不存在。

- [ ] **Step 3: 落装置**

PG 用例：scratch 库 URL 从 `DATABASE_URL` 派生（**注意 `.env` DB URL 带引号+双段路径陷阱**——用 `new URL` 解析后改 pathname，不用字符串拼接）。MinIO 脚本：`isMain` 才跑 CLI，`--live` 才触网。

- [ ] **Step 4: 跑测试（含 `--live` 本机）**

Run: `pnpm --filter @flowweb/api test -c vitest.int.config.ts -- src/modules/collab/collab-pg-backup-restore.int.spec.ts && node --test scripts/minio-versioning.test.mjs && node scripts/minio-versioning.mjs --live --out gate-evidence/y6-minio-versioning.json`
Expected: PASS（`--live` 产出证据文件；若本地 MinIO 未起，先验活再跑——**证据缺失=出口⑤ 不成立**）。

- [ ] **Step 5: Commit**

```bash
git add apps/api/src/modules/collab/collab-pg-backup-restore.int.spec.ts scripts/minio-versioning.mjs scripts/minio-versioning.test.mjs gate-evidence/y6-minio-versioning.json
git commit -m "test(y6): PG 备份恢复演练装置+MinIO 版本化 mock/live（用例 28/29）"
```

### Task 21: CI 载体 + 门禁证据 + 出口

**Files:**
- Modify: `.github/workflows/ci.yml`（`collab-core` `timeout-minutes: 30→40` + 注释算式 + pg client 安装步）、`scripts/verify-manifest.mjs:83`（点名新 `.test.mjs`）
- Create: `gate-evidence/y6-gates-red.txt`

**Interfaces:**
- Consumes: T1-T20 全部产出。

- [ ] **Step 1: 点名新测试 + CI 载体**

`verify-manifest.mjs` 的 `scripts-node-test` 命令串追加 `scripts/collab-capacity-model.test.mjs scripts/minio-versioning.test.mjs`（**步数不变**——仍是第 34 步）。`ci.yml` 的 `collab-core` 改 `30→40`，注释算式写明增量来源（四档新增 int 用例 + pg client 步）。加 `apt-get install -y postgresql-client-16`（P2 探针缺失时）。

- [ ] **Step 2: 跑门禁故意变红证据**

逐条按 spec §6 表的「故意变红证据」列实弹验证（每条：改一处 → 跑对应测试 → 确认红 → 记录输出 → revert）。至少覆盖：门限值域、失败不折、keyset、维护关闸、对齐 `inTx` 回调、义务清扫三判定、恢复零装载、损坏态落库、控制器鉴权、幂等四项。输出汇总进 `gate-evidence/y6-gates-red.txt`。

- [ ] **Step 3: 全链验证**

Run: `pnpm verify`
Expected: `--tier=full` 36/36 PASS；int 零 skip；`collab-core` 五必过 job 全绿（本地先跑 int 三池）。

- [ ] **Step 4: 双评审 + 出口五件核对**

按 spec §5 出口五件逐条核对：①1-46 + 21b 全绿；②verify full 36/36 + int 零 skip；③门禁载体+变红证据在盘；④MinIO `--live` 证据在盘；⑤双评审通过 + 用户签收。

- [ ] **Step 5: Commit**

```bash
git add .github/workflows/ci.yml scripts/verify-manifest.mjs gate-evidence/y6-gates-red.txt
git commit -m "chore(y6): CI collab-core 30→40min+pg client+门禁变红证据+新测试点名"
```

---

## §4 用例 → 任务归属表（逐条闭合，防漏）

| 用例 | 归属任务 | 说明 |
|---|---|---|
| 1-4 门限纯函数 | T3 | 四档值域 |
| 5 失败不折 | T14 | 段一/段二抛错 + 两段式成本 |
| 6 worker 首 tick 不风暴 | T14 | B4 回归锚 |
| 7 两侧一致 | T14 | api 与 poller 同纯函数 |
| 8-10 K/N + pin | T15 | 钳制 + 旧代 + pin 豁免 |
| 11 旧代收敛缺口 | T15 | 修复前两条都红 |
| 12 C9 正向（含零 readAt、删尾仍成功） | T9 | spy + 尾部语义 |
| 13 中间行已 purge | T9 | |
| 14 C9 rev0 | T9 | genesis 坐标 |
| 15 快照行缺失 | T6 | 404 零副作用 |
| 16 future / stale | T6 | 400/409 闸 NULL |
| 17 pin 活跃 | T9 | 既有 `vacuumReplace` 分支的 restore 档映射 |
| 18 unsupported root | T9 | |
| 19 等价断言失败 | T9 | 断言不是 FAILED |
| 20 C9 幂等 | T6 | 同键同四项 |
| 21 崩溃不续跑（端到端） | T11 | `resumeActiveOnBoot` |
| 21b SWITCHING 损坏态 | T11 | 零 `loadForHydration` |
| 22 通过条件不假绿 | T11 | A1 后重新读库 |
| 23 恢复点目录 | T12 | |
| 24 GC 壳候选 | T18 | |
| 25 bloat gauge | T18 | |
| 26 容量模型 | T19 | |
| 27 双口径 histogram | T19 | |
| 28 PG 备份演练 | T20 | |
| 29 MinIO 版本化 | T20 | |
| 30 drift 口径 | T17 | 修复前红 |
| 31 扫描公平性 | T14 | keyset |
| 32 维护关闸 ①-④ | T14 | 三扫描 + maybeCompact |
| 32 维护关闸 ⑤ | T16 | **DELETE 谓词实弹锚** |
| 32 维护关闸 ⑥ | T16 | prune 仍收敛非目标行 |
| 33 续跑入口（单元） | T11 | |
| 34 请求前置校验 | T6 | 含孤儿闸断言 ⑫ |
| 35 生命周期对齐（五档 → 本 plan 七档） | T10 | 含同事务回滚 + 空集仍跑 |
| 36 恢复控制器可用性 | T12 | 五端点 + 无 admin token |
| 37 幂等载荷对账 | T6 | `restoreConfirmGeneration` 实弹锚 |
| 38 年龄门承诺边界 | T14 | 120 候选 + stats-error |
| 39 义务清扫认当前行 | T13 | 含 A3 不饿死他人 |
| 40 恢复重建零装载 | T9 | |
| 41 损坏态 FAILED 落库 | T5（④⑤）+ T11（①③） | **跨两任务——T5 不写 ①③（避免 skip），T11 一次写成红→绿** |
| 42 提交前失败落 ABORTED | T8（两腿）+ T10（第三腿：对齐桩抛错） | Ruling 3 |
| 43 墓碑代际去重 | T13 | 三档 |
| 44 退款判定在资金事务内 | T13 | 含反向证伪 |
| 45 关闸事务 FOR SHARE 抗剪枝 | T7 | 双腿 + P2002 |
| 46 所有者 resume | T12 | 五档 |

**缺口为零**：1-46 + 21b 全部有归属；用例 41 与 42 各跨两任务，已在表内显式标注并由 Ruling 1/3 钉死交接条件。

---

## 出口判据（对应 spec §5）

- [ ] §4 的 1-46 与 21b 全绿（先红后绿，证据在 `gate-evidence/`）
- [ ] `pnpm verify` full 36/36 + int 零 skip
- [ ] 新增门禁全有 CI 载体 + 故意变红证据入 `gate-evidence/y6-gates-red.txt`
- [ ] 本地 MinIO `--live` 证据在盘
- [ ] 双评审 + 用户签收
- [ ] 回滚档登记（spec §5 表九行 + A1-A6 六行）
- [ ] 冻结契约复核：`readAt`/`loadForHydrationAt` 签名与正文、`compact()` 四档 reason、九段转移表、`NodeLifecycle`/`DeliveryFence` 结构、`CollabMaintenanceController` + guard、资金域 `lockBalance` 先 —— 逐项 diff 确认零改动
