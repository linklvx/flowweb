# RefundObligation 义务代插槽 Implementation Plan（v2）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让同一次 intent 执行里的第二次删除能建出新的退款义务，从而在「恢复→再删除」后恢复删除义务的即时收口通道。

**Architecture:** `RefundObligation` 的唯一键从 `(intentRowId, execSeq)` 扩成 `(intentRowId, execSeq, deleteWalSeq)`，`deleteWalSeq` 必填、无默认值，值来自产生该义务的 `LifecycleObligation.walSeq`。A3 判定本体（资金事务内两次族锁 + 平读）一行不动。**测试先落地并在未改的实现上跑红**——用的是「不传第三参也能编译」的旧签名，然后才改 schema 与代码转绿。

**Tech Stack:** Prisma 5.22 + PostgreSQL 16、NestJS、vitest（`-c vitest.int.config.ts` 真库 int 池）、node:test（scripts 门禁）。

**Spec:** `docs/superpowers/specs/2026-12-02-a3-refund-obligation-delete-gen-design.md`（v3）

**版本史**：v1（`43204e25`）→ v2（用户 2026-12-02 收口方案四改）：①用例 1 断言前移——先钉「第一代已 SETTLED、intent 仍 RUNNING、release 0 行」，否则旧实现下最终断言也能绿、测不到要修的失败；②用例 4/5 时间锚写死（两代 `createdAt` 都钉 2020-01-01 且有序、`LifecycleObligation.createdAt` 也钉、drain 前先断言两行 PENDING）；③迁移 SQL 收成单一形态（可空+`SET NOT NULL` 的生成物合并回 `ADD COLUMN … NOT NULL`，不登记豁免）；④allowlist 预期 diff 是三处增减（`removed.indexes` / `added.indexes` / `added.columns` 的 `column_default` 为 null）。

## Global Constraints

- **`deleteWalSeq` 必填、无 `@default`**。默认值会让漏传静默落 0，那正是本批要关掉的失败方式：漏传必须在编译期红。生成物若带 `DEFAULT 0`，审阅时删掉。
- **A3 判定本体一格不改**：`team-credit.service.ts:434-466`（两次族锁 + 平读 + `ACTIVE` ⇒ `SETTLED` + `return`）。`:467` 起的 intent CAS 也不动。
- **`SETTLED` 不重新武装回 `PENDING`**；**`ACTIVE` 时不把 `PENDING` 留在队头**（Y6 §3.3.11 硬约束）。
- **只用义务行自己的 `walSeq` 做代际**。不用 `LifecycleObligation.id`（义务可从帧前缀重建，重建换 id 会双插）；不反查 `lifecycleSeq`（同帧删+恢复共享 `walSeq`，反查会命中两行）。
- **`reversesId` 继续不是唯一列**。给它加唯一约束会让第二代插不进去；防双退靠收口事务里的 `RUNNING ∧ execSeq` CAS + 台账 `reversesId` 反连接。
- **`execSeq` 必须留在键里**：同一次删除期间若发生 rearm，重放要能给新的执行代再插一行；只留 `(intentRowId, deleteWalSeq)` 会把新代冻结再次吞掉。
- **同一次 drain 里两代都 `PENDING` 时钱只动一次**：先处理的那行命中 `RUNNING ∧ execSeq` CAS，写出 release 并把 intent 打成 `FAILED`；后处理的那行在 `team-credit.service.ts:423-426` 的前置检查里看见已非 `RUNNING`，零资金 `SETTLED`。`:472` 事务内 CAS 0 命中是并发形态，那一行会暂时留在 `PENDING`，下一轮前置检查再结清——扩键之前就有的行为，本批不改 drain。
- **`RefundObligation` 的写入面是封闭的**：生产只有 `team-credit.service.ts:384` 一处 `createMany`；`refundObligation.create` 是 10 个文件 11 处；`intentRowId_execSeq` 复合输入是 2 个文件 4 处；无裸 SQL 插入。
- **不改 drain**：批大小 50、`createdAt` 排序、租约、attempts 全不动。
- **不改 `LifecycleObligation` / `NodeLifecycle` / `DeliveryFence` 三表**。
- **`shared` 契约三处同步**：`RefundObligationRow` 加 `deleteWalSeq: bigint`、`execution-chain.spec.ts:99-101` 的 `Object.keys` 期望数组、`REFUND_IDEMPOTENCY_CONTRACT.uniqueKey` 与 `:105` 的 `toBe`。漏任一处 `shared-test` 红。
- 迁移 `DROP INDEX` + `CREATE UNIQUE INDEX` **必须同一条迁移**（中间态无唯一约束不允许跨迁移暴露）。
- 迁移**要求表为空**（`ADD COLUMN … NOT NULL` 无默认值）。先实测 `count(*)`，非 0 则本地清空——一次性运维，不写进迁移。
- `trafficTier` 维持 `dev-test`；本批不含改档、不含 T34、不含 `admin.module.ts:63`。
- **TDD 顺序固定**：Task 1 先把五例测试写到磁盘，对着**未改的 schema 与两参签名**跑红（用例 1/4/5 必红），然后 Task 2 改 schema、Task 3 改生产代码、Task 4 改夹具并把测试同步成三参转绿。不做事后补演红的步骤。

## Review Focus

1. **漏传能不能编译通过**：改完后 `tsc` 必须在所有 `refundObligation.create` 处报错，直到补齐。若没报错，说明 schema 上残留了默认值。
2. **生产路径传的是不是义务自己的 walSeq**：只改签名时传任何 bigint 都能编译。用例 5 走 `sweeper.tick()` 才测得到。
3. **同代幂等没被扩键破坏**：用例 2 钉住。
4. **只退一次**：用例 4 钉住两代同 PENDING 时一次 drain 只产生一条 release。
5. **契约三处同步**：`RefundObligationRow` / `Object.keys` / `uniqueKey` + `toBe`，任一遗漏即 `shared-test` 红。

---

## File Structure

| 文件 | 责任 |
|---|---|
| `apps/api/prisma/schema.prisma` | `RefundObligation` 加 `deleteWalSeq BigInt` 与三列 `@@unique`；模型注释补语义 |
| `apps/api/prisma/migrations/<ts>_a3_refund_obligation_delete_gen/migration.sql`（新建） | 加列 + 换唯一索引，同一文件 |
| `apps/api/src/modules/team/team-credit.service.ts` | `collectExecFinalize` 第三参 + 写列；三处注释 |
| `apps/api/src/modules/collab/lifecycle-obligation.sweeper.ts` | `executeExecFinalize` 收 `walSeq` 并透传；注释 |
| `apps/api/src/modules/team/team-credit-refund-second-delete.int.spec.ts`（新建） | 五例（Task 1 建、Task 4 收口） |
| `packages/shared/src/collab/execution-chain.ts` | `RefundObligationRow`、`REFUND_IDEMPOTENCY_CONTRACT`、`LIFECYCLE_OBLIGATION_REFUND_PATH` |
| `packages/shared/src/collab/execution-chain.spec.ts` | `Object.keys` 期望、`toBe`、两处标题 |
| 既有 10 个 int 夹具文件 | 11 处 `create` 补列；4 处复合唯一输入改名 |
| `scripts/check-int-coverage.mjs` | `MIN_TOTAL` 按实数上调 |
| `scripts/rebaseline-delta-allowlist.json`、`scripts/migration-checksums.json` | 门禁数据随迁移更新 |

---

### Task 1: 先写红测试（对着未改的实现）

**Files:**
- Create: `apps/api/src/modules/team/team-credit-refund-second-delete.int.spec.ts`

**Interfaces:**
- Consumes: 当前形态的 `collectExecFinalize(projectId, nodeId)`（两参）
- Produces: 五例测试文件；其中用例 1 与用例 5 在未改实现上必红

**TDD 顺序理由**：本批改的是 schema 唯一键，而 schema 一改旧代码就编译不过——所以**测试必须先于 schema 落地**，否则红相永远是推演。此时 `collectExecFinalize` 还是两参，测试文件按两参调用；等 Task 3 改了签名，测试再同步加第三参（那是同一个测试文件的第二次改动，不是新的红）。

- [ ] **Step 1: 用现有夹具模板建文件**

照 `team-credit-refund-revived.int.spec.ts:1-80` 的头与 `beforeAll`/`afterAll`（`hasDb` 守卫、`describe.skip`、`ledgerWipe`/`deleteTeamsWithPass`、精确清理）。所有义务行**显式钉 `createdAt`**（早值，如 `new Date('2020-01-01T00:00:00Z')`）——`drainRefundObligations` 是全局 `batch = 50` 按 `createdAt asc` 扫描。

**此时不要写 `deleteWalSeq`**（列还不存在）。

- [ ] **Step 2: 写用例 1（恢复→再删除）**

布景：`n1` 的 `DELETED` 当前行 + RUNNING intent 已 reserve + 第一代 PENDING 义务（早 `createdAt`）。

步骤：翻 ACTIVE（`updateMany isCurrent=false` + `create` 新 ACTIVE 行）→ drain → 翻回 DELETED → `collectExecFinalize(PID, 'n1')` → drain。

断言（按此顺序，**前三条在第二次 collect 之前**）：

**步骤 ② 之前（第一次 drain 之后）：**
1. 第一代义务 `state === 'SETTLED'`——槽位确实被烧掉了；
2. intent `status === 'RUNNING'`——A3 只跳过这一笔，不放款；
3. `referenceId: intent:${id}` 的 `release` 台账行数为 **0**——第一代零资金动作。

**步骤 ② 之后：**
4. `collectExecFinalize` 返回 `1`；
5. 该 intent 的 `refundObligation.count` 为 `2`；新行 `deleteWalSeq === B` 且 `PENDING`。

**最终 drain 之后：**
6. 第二代 `SETTLED`、intent `FAILED`；
7. `referenceId: intent:${id}` 的 `release` 恰一条，且**同一 `referenceId` 上 `frozenDelta` 之和为 0**。

第 1-3 条是 v2 新增的：若第一次 drain 没把第一代收成 `SETTLED`、intent 仍 `RUNNING`，旧实现下第二轮靠新键也能插行，最终断言照样绿——测不到本批要修的失败。归零看这一笔 `referenceId`，不看整个团队的冻结合计；夹具用独立团队。

- [ ] **Step 3: 写用例 2（同代幂等）、用例 3（两节点）、用例 4（只退一次）**

- 用例 2：连续两次 `collectExecFinalize(PID, n2)` ⇒ 第一次 `1`、第二次 `0`；该 intent 义务恰 1 行。
- 用例 3：同项目两个不同节点（`n3a`、`n3b`）各有 RUNNING intent，各 collect ⇒ 各 1 行，总数 2。
- 用例 4：**这一例在旧实现下无法构造成它要测的形态**——「两代同 PENDING」要求第二次 collect 能插入第二行，旧的两列唯一键做不到。处置：本步先按目标形态写（两轮 collect、断言两行都 PENDING），红相会是「第二轮返回 0、只有一行义务」；Task 4 转绿后它才真正覆盖「两代同 PENDING 时一次 drain 只退一次钱」。

  **两代 `createdAt` 都钉在 `2020-01-01T00:00:00Z`，第一代早于第二代**（第一代 `2020-01-01T00:00:00Z`，第二代 `2020-01-01T00:00:01Z`）。**drain 之前先断言两行都是 `PENDING`**，再只调一次 `drainRefundObligations()`。

  绿相：恰一条 `release`、该 `referenceId` 的 `frozenDelta` 之和为 0、intent `FAILED`、两行义务都 `SETTLED`。

- [ ] **Step 4: 写用例 5（走清扫器）**

建一条 `LifecycleObligation`（`kind: 'EXEC_FINALIZE'`、`walSeq: 7n`、`state: 'PENDING'`、**`createdAt` 钉 `2020-01-01T00:00:00Z`**）+ 节点 `n5` 当前行 `DELETED` + 一个 RUNNING intent 已 reserve。构造 `LifecycleObligationSweeper`（照 `lifecycle-obligation-revived.int.spec.ts` 的装配）后调 `tick()`。

**`createdAt` 必须钉**：`claim()` 是全局 `ORDER BY createdAt LIMIT 32`，只给 `RefundObligation` 行钉时间不够——不钉这条义务，清扫器可能根本 claim 不到它，红相就变成「没跑到」而不是「传错值」。

断言：该 intent 有 `RefundObligation` 行，且该行的 `deleteWalSeq === 7n`。

**红相形态（旧实现）**：属性不存在，读到 `undefined`——断言红，但**类型上不红**（读一个不存在的属性在 `as any` 下能编译）。为了让红相清晰，本步的读取写成 `(await prisma.refundObligation.findFirstOrThrow({ where: { intentRowId: id } }) as unknown as { deleteWalSeq?: bigint }).deleteWalSeq`，这样旧实现下断言红而编译通过。

- [ ] **Step 5: 跑红相并记录**

Run: `cd apps/api && DATABASE_URL="…" pnpm exec vitest run -c vitest.int.config.ts src/modules/team/team-credit-refund-second-delete.int.spec.ts`

Expected（旧实现）：

| 用例 | 红相 |
|---|---|
| 1 恢复→再删除 | 断言 1-3（第一代 `SETTLED`、intent `RUNNING`、release 0 行）在旧实现下**绿**——第一次 drain 确实把第一代烧成了 `SETTLED`；**红在第 4 条**：第二轮 `collectExecFinalize` 返回 `0`（`skipDuplicates` 命中旧唯一键），`count` 停在 1 |
| 2 同代幂等 | 绿（旧实现本来就同代幂等） |
| 3 两节点同 `deleteWalSeq` | 绿（不同节点本来就各建一行）——注意此时还没有 `deleteWalSeq` 概念，本用例在旧实现下只退化成「两节点各 collect 一次」，绿是预期的 |
| 4 只退一次 | **红**：第二轮返回 0，只有一行义务，「两行都 PENDING」这条前置断言即失败 |
| 5 走清扫器 | **红**：`deleteWalSeq` 为 `undefined` |

**把每例的实际 pass/fail 与失败消息原文记进报告**。这是本批的 TDD 红证据。

- [ ] **Step 6: Commit（测试先入库，红着）**

```bash
git add apps/api/src/modules/team/team-credit-refund-second-delete.int.spec.ts
git commit -m "test(a3): 五例义务代插槽红测（对着未改实现——用例 1/4/5 应红）"
```

`pnpm verify` 此刻会红（新文件未进 `MIN_TOTAL` 记账、且 int 用例红）——这是设计内，后续任务消掉。

---

### Task 2: schema + 迁移 + 生成 client

**Files:**
- Modify: `apps/api/prisma/schema.prisma`（`RefundObligation` 模型）
- Create: `apps/api/prisma/migrations/<timestamp>_a3_refund_obligation_delete_gen/migration.sql`
- Modify: `scripts/migration-checksums.json`（`--write` 产出）

**Interfaces:**
- Consumes: 无
- Produces: `RefundObligation.deleteWalSeq`（Prisma 类型为必填 `bigint`）；复合唯一输入名变为 `intentRowId_execSeq_deleteWalSeq`

- [ ] **Step 1: 记录基线并确认表为空**

Run: `psql "$DATABASE_URL" -X -tAc 'SELECT count(*) FROM "RefundObligation"'`

Expected: `0`。

若非 0：这是开发测试档（`docs/superpowers/collab-ops-runbook.md:1211`「这台机是 dev-test、无用户数据」；Y6 spec §3.3.11「开发测试没有用户资金」），执行 `DELETE FROM "RefundObligation";` 后重新计数。**清空动作不写进迁移**。把实测值记进报告。

注意：Task 1 的红测刚跑过，会留下夹具行——**先跑完 Step 5 的红相，再清表**，或者清表后重跑确认。顺序在本步明确：清表发生在 Task 1 Step 5 之后。

- [ ] **Step 2: 改 schema**

`apps/api/prisma/schema.prisma` 的 `RefundObligation` 模型（当前 :1183-1194）：加一行 `deleteWalSeq BigInt`，并把 `@@unique([intentRowId, execSeq])` 改成 `@@unique([intentRowId, execSeq, deleteWalSeq])`。同时在该模型的文档注释（:1180 附近）补一句义务代语义。

`deleteWalSeq` 字段注释写：`产生本义务的那次 NODE_DELETED 的 walSeq（义务代——同一 intent 的第二次删除靠它插入新行）`。

**不要写 `@default(0)`。**

- [ ] **Step 3: 生成迁移（只生成，不应用）**

Run: `cd apps/api && pnpm exec prisma migrate dev --create-only --name a3_refund_obligation_delete_gen`

Expected: 新建一个迁移目录，内含 `migration.sql`。

- [ ] **Step 4: 审阅并修正生成的 DDL**

打开生成的 `migration.sql`，确认形态是：

```sql
ALTER TABLE "RefundObligation" ADD COLUMN "deleteWalSeq" BIGINT NOT NULL;

DROP INDEX "RefundObligation_intentRowId_execSeq_key";
CREATE UNIQUE INDEX "RefundObligation_intentRowId_execSeq_deleteWalSeq_key"
  ON "RefundObligation"("intentRowId", "execSeq", "deleteWalSeq");
```

三点必查：
1. 若 `ADD COLUMN` 行带 `DEFAULT 0`，**删掉**。
2. 若生成物被拆成「先可空列，再 `ALTER COLUMN … SET NOT NULL`」，**合成这一条**：

   ```sql
   ALTER TABLE "RefundObligation" ADD COLUMN "deleteWalSeq" BIGINT NOT NULL;
   ```

   `ADD COLUMN … NOT NULL` 不命中 `check-migration-additive.mjs:34` 的 `SET NOT NULL` 破坏式正则，所以不需要登记豁免。表必须先是空的（Step 1）。
3. 若 `DROP INDEX` 与 `CREATE UNIQUE INDEX` 被分到两个迁移文件里，合回同一个文件；用 `CREATE UNIQUE INDEX`（与 init 迁移一致，对象落在 `indexes` 组）。若出现与本批无关的 DDL（历史上有过 `migrate dev` 附带无关 `DROP INDEX` 的先例），按 `deployment-db-baseline.md` 的「`migrate dev --create-only` 人工合并纪律」剔除。

本批迁移**只允许**是上面这一种形态——不许出现「可空列 + SET NOT NULL」，也不许为此在 `EXEMPTIONS` 里添加条目。

- [ ] **Step 5: 应用迁移并实跑 additive 门**

Run: `cd apps/api && pnpm exec prisma migrate deploy && cd ../.. && node scripts/check-migration-additive.mjs`

Expected: 迁移成功应用；`check-migration-additive` 打印该迁移的 WARNING 行且 **exit 0**。`CRITICAL_INDEXES` 只有 `pricing_rule_natural_key`（`scripts/check-migration-additive.mjs:33`），本条的 `DROP INDEX` 应计 WARNING 不计 bad（`judgeMigration` :104-109，`main` 只在 bad 时 exit 1 :129-141）。

若 exit 1：说明实际命中了硬拦或表名提取失败——**停下来报告**，不要改门禁。

- [ ] **Step 6: 生成 client 并确认漏传编译报错**

Run: `cd apps/api && pnpm exec prisma generate && pnpm exec tsc -p tsconfig.json --noEmit`

Expected: `prisma generate` 成功；`tsc` **报错**，指向 `collectExecFinalize` 的 `createMany`（缺 `deleteWalSeq`）以及 10 个夹具文件里的 `refundObligation.create`。这是本批设计内的红，Task 3/4 会消掉。

把报错条数与文件列表记进报告——它同时验证了「无默认值」真的生效。

- [ ] **Step 7: 落 checksums**

Run: `node scripts/check-migration-immutability.mjs --write`

Expected: 打印新增目录条目。`scripts/migration-checksums.json` 从 10 条变 11 条。

**这一步不能漏**：该门对合法新增只打印 NOTICE 且 exit 0，所以 `pnpm verify` 会绿；但 `deploy-guard.mjs:116-135` 用同一基线比对部署树，缺条目会在部署时以「migrations 目录有仓外残留」报错。

- [ ] **Step 8: Commit**

```bash
git add apps/api/prisma/schema.prisma apps/api/prisma/migrations scripts/migration-checksums.json
git commit -m "feat(a3): RefundObligation 唯一键扩义务代 deleteWalSeq（必填无默认值）+ 迁移 + checksums"
```

---

### Task 3: 生产写入点与清扫器

**Files:**
- Modify: `apps/api/src/modules/team/team-credit.service.ts`（`collectExecFinalize` + 三处注释）
- Modify: `apps/api/src/modules/collab/lifecycle-obligation.sweeper.ts`（`execute` 分派 + `executeExecFinalize` + 注释）

**Interfaces:**
- Consumes: Task 2 的 `deleteWalSeq` 列
- Produces: `collectExecFinalize(projectId: string, nodeId: string, deleteWalSeq: bigint): Promise<number>`；`executeExecFinalize(pid: string, nodeId: string, deleteWalSeq: bigint): Promise<boolean>`

- [ ] **Step 1: 改 `collectExecFinalize`**

`team-credit.service.ts:378` 起，签名加第三参 `deleteWalSeq: bigint`；`:384-393` 的 `createMany` 在 map 里加 `deleteWalSeq,`（与 `execSeq` 相邻）。

其余一字不动：`where: { projectId, nodeId, status: 'RUNNING' }`、`reversesId: \`intent:${i.id}\``、`creditAmount: i.creditCost`、`state: 'PENDING'`、`skipDuplicates: true`。

把 `:392` 那行注释 `// unique(intentRowId,execSeq)——重扫/崩溃窗重放恰一次` 改成 `// unique(intentRowId,execSeq,deleteWalSeq)——同代重扫恰一次，跨代各建一行`。同文件 `:371`、`:377` 两处注释同款改。

- [ ] **Step 2: 改清扫器**

`lifecycle-obligation.sweeper.ts`：

- `:158` 的 `if (row.kind === 'EXEC_FINALIZE') return this.executeExecFinalize(row.projectId, row.nodeId);` 改成传 `row.walSeq`。
- `:168` 的 `executeExecFinalize(pid: string, nodeId: string)` 加第三参 `deleteWalSeq: bigint`。
- `:182` 的 `collectExecFinalize(pid, nodeId)` 改成 `collectExecFinalize(pid, nodeId, deleteWalSeq)`。
- `:14` 的注释 `unique(intentRowId,execSeq)` 改成三列键。

`revived` 短路分支（`:179-181`）不动：`ACTIVE` 时仍只跳 `collectExecFinalize`，`drainRefundObligations` 仍无条件调。

- [ ] **Step 3: 确认生产面 tsc 干净**

Run: `cd apps/api && pnpm exec tsc -p tsconfig.json --noEmit`

Expected: **生产代码零错误**。仍会红的是测试夹具（Task 4 处理）——若生产文件还有错，先修完再往下。

- [ ] **Step 4: Commit**

```bash
git add apps/api/src/modules/team/team-credit.service.ts apps/api/src/modules/collab/lifecycle-obligation.sweeper.ts
git commit -m "feat(a3): collectExecFinalize 收义务代 walSeq——清扫器透传 row.walSeq（生产写入点）"
```

---

### Task 4: 共享契约 + 既有夹具 + 红测转绿

**Files:**
- Modify: `packages/shared/src/collab/execution-chain.ts`（`:103-113` 接口、`:116` 常量、`:225-228` 文案）
- Modify: `packages/shared/src/collab/execution-chain.spec.ts`（`:93-96` row 字面量、`:99-101` 期望数组、`:105` toBe、`:97`/`:170` 标题）
- Modify: 10 个既有 int 夹具文件（11 处 `create` + 4 处复合唯一输入）
- Modify: `apps/api/src/modules/team/team-credit-refund-second-delete.int.spec.ts`（Task 1 的文件：两参调用改三参、加 `deleteWalSeq` 断言）

**Interfaces:**
- Consumes: Task 2（列）、Task 3（签名）
- Produces: 全仓 tsc 绿；`shared-test` 绿；Task 1 的五例转绿

- [ ] **Step 1: 改 `RefundObligationRow` 与契约常量**

`execution-chain.ts:103-113` 的 `RefundObligationRow` 在 `execSeq` 之后加 `deleteWalSeq: bigint;`，配一行注释（义务代）。

`:116` 的 `uniqueKey: '(intentRowId, execSeq)'` 改为 `'(intentRowId, execSeq, deleteWalSeq)'`。

`:225-228` 的 `LIFECYCLE_OBLIGATION_REFUND_PATH.EXEC_FINALIZE` 文案：保留 `RefundObligation` 与 `reversesId` 两个词（`:170` 的断言校验这两个子串），把 `unique(intentRowId,execSeq)` 改成三列键，并把「execSeq=执行代际族，与 walSeq/lifecycleSeq 两无关」改成「`(intentRowId, execSeq)` 定位执行代，`deleteWalSeq` 定位删除代」。

- [ ] **Step 2: 同步 `execution-chain.spec.ts` 三处**

- `:93-96` 的 `row` 字面量加 `deleteWalSeq: 1n`。
- `:99-101` 的 `Object.keys(row).sort()` 期望数组加 `'deleteWalSeq'`（字母序在 `creditAmount` 之后、`execSeq` 之前）。
- `:105` 的 `toBe('(intentRowId, execSeq)')` 改成新字面量。
- `:97` 与 `:170` 的标题里的 `unique(intentRowId,execSeq)` 改成三列键；`:170` 的两条 `toContain` 保持。

Run: `pnpm --filter @flowweb/shared test`

Expected: 全绿。若 `Object.keys` 断言红，说明期望数组没同步。

- [ ] **Step 3: 补 11 处 `create` 的 `deleteWalSeq`**

按下表逐处加 `deleteWalSeq`，值用**非零 bigint**（`1n` 或与上下文 walSeq 一致的显式值；不要用 `0n`——那是恢复对齐路径的哨兵语义）：

| 文件 | 行 | 备注 |
|---|---|---|
| `apps/api/src/modules/artifact-core/t23-resource-recovery.int.spec.ts` | `:122` | |
| `apps/api/src/modules/collab/collab-restore-align.int.spec.ts` | `:313` | |
| `apps/api/src/modules/collab/lifecycle-obligation-revived.int.spec.ts` | `:135` | |
| `apps/api/src/modules/collab/project-erasure.kill9.c4c1.int.spec.ts` | `:72` | |
| `apps/api/src/modules/collab/project-erasure.purge.c4c1.int.spec.ts` | `:101` | |
| `apps/api/src/modules/collab/project-erasure.saga.c4c2.int.spec.ts` | `:132` | |
| `apps/api/src/modules/project/project-erasure.c24a.int.spec.ts` | `:154` | |
| `apps/api/src/modules/team/team-credit-refund-epq.int.spec.ts` | `:98` | |
| `apps/api/src/modules/team/team-credit-refund-revived.int.spec.ts` | `:106`、`:112` | **两处**；A3 四条断言一字不改 |
| `apps/api/src/modules/team/team-erasure.c24a.int.spec.ts` | `:262` | |

`project-erasure.stages.ts:285` 的批删**不改**（按 `intentRowId IN (…)` 一次删掉该 intent 的全部代，正是想要的）。

- [ ] **Step 4: 改 4 处复合唯一输入名**

`schema.prisma` 的 `@@unique` 变了之后，Prisma 生成的三列复合输入名是 `intentRowId_execSeq_deleteWalSeq`：

| 文件 | 行 |
|---|---|
| `apps/api/src/modules/artifact-core/t23-resource-recovery.int.spec.ts` | `:151`、`:188` |
| `apps/api/src/modules/collab/lifecycle-obligation-revived.int.spec.ts` | `:171`、`:236` |

同时 `t23-resource-recovery.int.spec.ts` 的 `collectExecFinalize` 两处调用（`:172`、`:176`）加第三参，内联 cast 改为三参。

`t23-resource-recovery.int.spec.ts:153` 的注释改成三列键。

- [ ] **Step 5: 把 Task 1 的测试改成三参并补列断言**

`team-credit-refund-second-delete.int.spec.ts` 的所有 `collectExecFinalize` 调用加第三参 `deleteWalSeq`：

- 用例 1：第一次 `A`、第二次 `B`，且 **`B > A`**；第二轮 collect 之后追加拿到的行断言 `deleteWalSeq === B` 且 `state === 'PENDING'`；最终断言该行 `SETTLED`。
- 用例 2：两次调用用同一 `deleteWalSeq`。
- 用例 3：两个节点用同一 `deleteWalSeq`。
- 用例 4：两轮分别用 `A`/`B`，两代 `createdAt` 依次为 `2020-01-01T00:00:00Z`/`2020-01-01T00:00:01Z`。
- 用例 5：保留 `deleteWalSeq === 7n` 断言。

- [ ] **Step 6: 全仓 tsc 归零**

Run: `cd apps/api && pnpm exec tsc -p tsconfig.json --noEmit && pnpm exec tsc -p tsconfig.spec.json --noEmit`

Expected: 两条命令都零错误。

- [ ] **Step 7: 跑五个 int 文件**

Run: `cd apps/api && DATABASE_URL="…" pnpm exec vitest run -c vitest.int.config.ts src/modules/team/team-credit-refund-second-delete.int.spec.ts src/modules/team/team-credit-refund-revived.int.spec.ts src/modules/team/team-credit-refund-epq.int.spec.ts src/modules/artifact-core/t23-resource-recovery.int.spec.ts src/modules/collab/lifecycle-obligation-revived.int.spec.ts`

Expected: 全绿。`team-credit-refund-revived` 的四条 A3 断言不变。

- [ ] **Step 8: 上调 `MIN_TOTAL`**

Run: `grep -c "^  it(" apps/api/src/modules/team/team-credit-refund-second-delete.int.spec.ts`

把 `scripts/check-int-coverage.mjs:42` 的 `276` 改成 `276 + <实数>`（实数=5 则 281），并在该文件顶部的变更注释里追加一条 X16 记账行（与既有格式同款）。

- [ ] **Step 9: Commit**

```bash
git add packages/shared/src/collab apps/api/src scripts/check-int-coverage.mjs
git commit -m "feat(a3): shared 契约三处同步 + 11 处夹具补义务代 + 红测转绿 + MIN_TOTAL 上调"
```

---

### Task 5: 门禁数据与全量验收

**Files:**
- Modify: `scripts/rebaseline-delta-allowlist.json`（`--update` 产出）
- 可能 Modify: `apps/api/prisma/deployment-db-baseline.md`（若 census ㉔ 红）

**Interfaces:**
- Consumes: Task 1-4 全部
- Produces: `pnpm verify` 36 步绿

- [ ] **Step 1: 刷新 rebaseline allowlist**

Run: `node scripts/check-rebaseline-delta.mjs --update`

Expected: 重写 `scripts/rebaseline-delta-allowlist.json`。

- [ ] **Step 2: 人工审阅 diff**

Run: `git diff scripts/rebaseline-delta-allowlist.json`

Expected: **只有三处增减**，全部与 `RefundObligation` 相关：
1. `removed.indexes` 增加 `RefundObligation_intentRowId_execSeq_key`
2. `added.indexes` 增加 `RefundObligation_intentRowId_execSeq_deleteWalSeq_key`
3. `added.columns` 增加 `RefundObligation.deleteWalSeq`，`is_nullable` 为 `NO`，`column_default` 为 `null`

`column_default` 不是 `null`，说明默认值还在——改 SQL 后重放再 `--update`。`constraints`、`functions`、`triggers` 以及其他表的条目若一起变了，**停下来查生成物，不手改门禁脚本**。

- [ ] **Step 3: 跑 census 与 additive 两道门**

Run: `node scripts/check-collab-census.mjs && node scripts/check-migration-additive.mjs`

Expected: census `37/37 PASS`；additive exit 0（含该迁移的 WARNING 行）。

若 census ㉔ 红：`docs/superpowers/deployment-db-baseline.md` 里有同名 raw 锚需同步——按报错补，**不要动 census 脚本**。

- [ ] **Step 4: 全量 verify**

Run: `pnpm verify`

Expected: `verify-chain: PASS（36 步，tier=full）`，exit 0。

特别关注这四步：
- `check-fresh-replay`：要求本地库已 `migrate deploy`（Task 2 Step 5 已做）；
- `check-migration-immutability`：含新目录（Task 2 Step 7 已 `--write`）；
- `check-int-coverage`：文件集含新测试——该门用 `git ls-files`，所以**新文件必须在跑 verify 之前已入 git**（Task 1 Step 6 已提交）；
- `shared-test`：契约三处同步（Task 4 Step 1-2 已做）。

- [ ] **Step 5: Commit**

```bash
git add scripts/rebaseline-delta-allowlist.json
git commit -m "chore(a3): rebaseline allowlist 登记义务代列与索引换名"
```

---

## Self-Review

**1. Spec coverage**

| spec 节 | 任务 |
|---|---|
| §3.1 选型（walSeq 而非 id/lifecycleSeq） | Global Constraints + Task 3 Step 2 |
| §3.2 必填无默认值 + 迁移前提 | Task 2 Step 2、4、6 |
| §3.3 `collectExecFinalize` 改法 | Task 3 Step 1 |
| §3.4 drain 不改 + 同帧删恢复不产生义务 | Global Constraints（不改 drain）+ 本计划不涉及 |
| §3.5 契约类型/常量/字面量 | Task 4 Step 1-2 + Step 4 |
| §5.1 迁移前置清表 + WARNING 实跑 | Task 2 Step 1、5 |
| §5.2 四道机械步骤 | Task 2 Step 5、6、7；Task 5 Step 1-4 |
| §5.3 门禁表现（含 MIN_TOTAL） | Task 4 Step 8；Task 5 |
| §5.4 历史证据文件不动 | 本计划不涉及 |
| §6.1 五例测试 | Task 1（写红）+ Task 4 Step 5（转绿） |
| §6.2 夹具封闭集（10 文件 11 处 + 4 处复合输入） | Task 4 Step 3-4 |
| §6.3 定向命令 | Task 4 Step 7 |
| §7 非目标 | Global Constraints |
| §8 验收 1-6 | Task 1 Step 5（红相）、Task 4 Step 7（绿）、Task 5（门禁）、Task 4 Step 2（契约）、Global Constraints（trafficTier） |

**2. Step scan**：Task 1 是真正的先红——测试文件对着**未改的 schema 与两参签名**写。红相按用例分档（见 Task 1 Step 5 的表）：1/4/5 红，2/3 绿（旧实现本来就满足它们）。Task 2 改 schema 后红相进入「编译不过」阶段（设计内），Task 3 消生产面，Task 4 消夹具面并把测试同步成三参，五例转绿。**没有「改坏再改回」的补演**。

两处必须诚实看待的地方：
- **用例 3 在旧实现下是绿的**，因为「两节点同 deleteWalSeq」在旧键下等于「两节点各 collect 一次」。它在 Task 4 转绿后才真正测到「键含 deleteWalSeq 且不要求它全局唯一」。
- **用例 4 在旧实现下无法构造成目标形态**（两代同 PENDING 需要第二次 collect 能插行）。它的红相是「第二轮返回 0」，绿相才是「两代都 PENDING 时一次 drain 只退一次钱」。Escrow 语义的保护在绿相，不在红相。

**3. Type consistency**：`collectExecFinalize(projectId, nodeId, deleteWalSeq: bigint)` 与 `executeExecFinalize(pid, nodeId, deleteWalSeq: bigint)` 在 Task 3 定义、Task 4 消费；`RefundObligationRow.deleteWalSeq: bigint` 在 Task 4 定义，只被 shared 自己的测试消费（int 夹具用 Prisma 类型）。

**4. Review Focus coverage**：五条各有对应——1→Task 2 Step 6；2→Task 1 Step 4（`as unknown as` 读取）+ Task 5 Step 4；3→Task 1 Step 3；4→Task 1 Step 3；5→Task 4 Step 1-2。

**5. Proportion**：五个任务。Task 1 是红测（约 240 行）、Task 2 是 schema + 迁移（约 30 行）、Task 3 是生产代码（约 10 行）、Task 4 是机械同步 + 转绿、Task 5 是门禁数据。与 spec 体量相称。

---

## 出口验证（人工门）

1. `pnpm verify` 全量 36 步绿。
2. 定向五个 int 文件绿（新文件 5 例 + 四个既有）。
3. `shared-test` 绿（契约三处同步）。
4. `check-migration-additive` 对该迁移的输出已贴出（WARNING 非失败）。
5. 迁移前 `SELECT count(*) FROM "RefundObligation"` 的实测值已记录在 Task 1 报告。
6. 推送后 master CI 绿；本批不改用户可见行为，`trafficTier` 维持 `dev-test`。
