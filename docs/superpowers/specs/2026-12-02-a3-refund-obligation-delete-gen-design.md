# RefundObligation 义务代插槽 设计 spec（A3 SETTLED 收口）

> **一句话定义**：Y6 的 A3 判定（资金事务内 `lockBalance` 之后认 `NodeLifecycle` 当前行）已在代码里；本批只补它留下的那一个洞——`RefundObligation` 的 `unique(intentRowId, execSeq)` 在同一 intent 的第二次删除时静默吞掉新义务，使该笔冻结失去「删除义务即时收口」通道，直到执行完成或心跳停摆。

**本批的版本史**：v1 草稿（含 `@default(0)` 与三例测试）→ 独立评审挖出八处硬伤 → v2（用户 2026-12-02 定案）：`deleteWalSeq` 改**必填无默认值**（默认值会让漏传静默成功，那正是本批要关掉的失败方式）、补 `RefundObligationRow`/`Object.keys` 断言的同步改、补两例测试（两代同 PENDING 只退一次、走清扫器钉生产路径传值）、MIN_TOTAL 按 `it` 实数而非预填。→ v3（用户 2026-12-02 收口方案）：用例 1 断言前移（先钉槽位被烧掉，否则旧实现下最终断言也绿）、用例 4/5 时间锚写死（含 `LifecycleObligation.createdAt`）、迁移 SQL 收成单一形态（不许「可空列 + SET NOT NULL」，不许为此登记豁免）、allowlist 预期 diff 写死为三处增减。

## §0 本批的边界（先读这段，它决定其余各节读法）

**A3 的判定本体不在本批**。`apps/api/src/modules/team/team-credit.service.ts:434-466` 已经是 Y6 T13 fix round 2 的终态形态：`lockBalance` 之后两次族锁 + 平读 `NodeLifecycle` 当前行，`ACTIVE` ⇒ 义务 `SETTLED` 零资金动作、只跳过这一笔（`:461` 判定、`:464` 写 SETTLED、`:465` 裸 `return`；`:467` 起是后续的 intent CAS，不属于 A3 分支）。本批**不改这段一行**。

**本批改的是它的反面**：A3 把义务烧成 `SETTLED` 后，同一 `(intentRowId, execSeq)` 槽位已占用；节点若再次被删除，`collectExecFinalize` 的 `createMany({ skipDuplicates: true })`（`team-credit.service.ts:384-393`）静默插入 0 行——新一次删除产生的 `EXEC_FINALIZE` 义务（`LifecycleObligation` 行，walSeq 是新的）被正常 claim、正常执行，却在义务化那一步无声失败。intent 的冻结于是要挂到执行完成（R3 `orphaned-refund`，`artifact-commit.service.ts:404-408`）或心跳停摆（deadline reaper 批〇 `intent-reconcile.service.ts:246-250` 对心跳活着的行结构性放行）为止。

**用户 2026-11-29 签收裁定（Y6 spec §3.3.11 Ruling F / §10.2 第 1 条）**：本项**不留到生产**。「恢复后再删」是 Y6 上线后的正常画布动作，不是边角；有真实冻结之前必须解决。**明确不采用**：①把 `SETTLED` 重新武装回 `PENDING`（会和 drain 抢同一行）；②`ACTIVE` 时留下 `PENDING` 不结清（会占住 batch 50 队头）。这两条在本批是**硬约束**，不是倾向。

## §1 为什么现在做，为什么单独成批

改档回 `production` 的四项前置（Y7 spec §12）里，只有这一项是代码。另三项：Y7 出口已绿、T34 六份 manifest 重认证、云盘快照「开或未开」的运维记录。T34 必须排在**所有改生产代码的批次之后**——manifest 认证的是某个 commit，之后再有 `apps/` 或 `packages/` 落地就作废（当前 `1bbf078c` 对 HEAD 已漂移 769 个文件）。所以顺序是 A3 → 地址漂移短批 → T34 → 改档。

本批单独成批的理由与 ci-notify 同款：零交叉的产品面（只动 schema 一个唯一键 + `collectExecFinalize` 一个入参 + 一个迁移），与任何在途批次不共享文件。

## §2 缺陷的精确形态

修复前，同一 intent 的生命周期：

| 步 | 事件 | `NodeLifecycle` 当前行 | `RefundObligation` | intent |
|---|---|---|---|---|
| 1 | 节点删除 | 新 `DELETED` 行 | 插入 1 行 `PENDING` | RUNNING |
| 2 | 节点恢复 | 新 `ACTIVE` 行 | — | RUNNING |
| 3 | drain 跑到 | 见 `ACTIVE` | 该行 `SETTLED`（零资金动作） | **仍 RUNNING** |
| 4 | 节点再次删除 | 新 `DELETED` 行 | `createMany` 的 `skipDuplicates` 吞掉——**0 行** | RUNNING |
| 5 | drain 跑到 | 见 `DELETED` | 无 `PENDING` 行可收 | **冻结继续挂着** |

第 4 步的 `EXEC_FINALIZE` 义务（`LifecycleObligation`）是**新的一行**——`deriveLifecycleWrites`（`collab-lifecycle-observer.service.ts:104-114`）按 `shouldEmitDeleteObligation(cur.state)` 判定，第 4 步的当前态是 `ACTIVE`，所以三义务照发，`walSeq` 是新的帧序号。唯一键 `(projectId, nodeId, kind, walSeq)` 不冲突，义务行建得成、claim 得到、执行得到。它失败在**下游**：`collectExecFinalize` 按 `(intentRowId, execSeq)` 幂等，而这两个值在第 4 步和第 1 步完全相同（intent 行没换、execSeq 没 rearm）。

所以缺陷不在义务队列，在**义务化的幂等键粒度**。

## §3 修复方案：把义务代扩进唯一键

### 3.1 选型

三个候选，按 Y6 用户裁定排除前两个：

| 方案 | 裁定 |
|---|---|
| A. `SETTLED` 重新武装回 `PENDING` | **排除**（Y6 §3.3.11 明列）：与 drain 抢同一行；且「重新武装」本身要判断该行属于哪一代删除，等于把同一判断散到两处 |
| B. `ACTIVE` 时把 `PENDING` 留在队头 | **排除**（同上）：队头被占，`batch = 50` 的窗口被无意义行吃满 |
| C. 唯一键扩进义务代 | **采纳** |

**代际载体选 `deleteWalSeq`**，即产生这条义务的那次删除的 `LifecycleObligation.walSeq`。理由三条：

1. **它已经存在且是单源的**。`LifecycleObligation` 的 `@@unique([projectId, nodeId, kind, walSeq])`（`schema.prisma:1276`）就是靠它区分「同一次删除」与「下一次删除」；第二次删除天然产生不同的 `walSeq`（`collab-lifecycle-observer.service.ts:110-113` 按 `frame.walSeq` 建义务行）。
2. **它在消费路径上已经可得，无需新分配器**。这是决定性的优势：`claim()` 已经把 `walSeq` 选出来（`lifecycle-obligation.sweeper.ts:113`），`execute(row)` 的签名也收着它（`:155`），只是 `EXEC_FINALIZE` 分支现在把它丢了（`:158` 只传 `projectId`/`nodeId`——`FEED_TOMBSTONE` 那行 `:156` 才带 walSeq）。用 `lifecycleSeq` 做键则要多查一次 `NodeLifecycle`，而同帧内 delete+restore 两行共享同一个 `walSeq`，反查会歧义。
3. **不需要在 `LifecycleObligation` 上加列**。本批只在 `RefundObligation` 上加一列（§3.2）；义务队列表形一格不动。

### 3.2 新唯一键：必填列，无默认值

```prisma
model RefundObligation {
  // …
  deleteWalSeq BigInt                  // 产生本义务的那次 NODE_DELETED 的 walSeq（义务代）
  @@unique([intentRowId, execSeq, deleteWalSeq])
}
```

**没有 `@default`**。这一条是本批的硬要求，不是风格选择：

- 有默认值时 Prisma 把该字段当可选，`create`/`createMany` 漏传**编译通过、数据库也通过**——漏传的后果是落 `0`，第二次删除又插不进义务，与本批要关掉的失败方式一模一样。spec 若留默认值，等于自己造一个没有门禁的洞。
- 无默认值时，`RefundObligationRow` 类型与 Prisma 输入都把 `deleteWalSeq` 当必填，**11 处夹具与唯一的生产写入点漏传都在编译期红**。
- 帧序号从 `1n` 起、义务只从帧派生（`collab-spool.service.ts:531-535` 的 `allocateWalSeq` 起点 `?? 1n`；`collab-lifecycle-observer.service.ts:110-113`），所以没有任何真实义务需要 `0` 兜底。默认值唯一的作用就是让错误静默。

代价：迁移要求表为空（`ADD COLUMN … NOT NULL` 无默认值，非空表会失败）。处置见 §5.1——开发测试档，清空是一次性运维，**不写进迁移**。

**同一把键依赖 walSeq 的单调性**：`seedWalSeqFromPg`（`collab-spool.service.ts:525-530`）用 `pgSeq + 1` 做地板，换代不把计数器重置回 1（同文件 `:1606-1608` 的注释明载「计数器重置自 1」旧形态已废止）。恢复对齐路径会写 `NodeLifecycle.walSeq = 0n`（`collab-restore-align.service.ts:60`），但该路径零义务，不会撞进本列。若将来换代真把 walSeq 从 1 重开，`LifecycleObligation` 的四列唯一键会**先**撞——本键与它同一前提，本批不另加 generation 列。

**为什么用 walSeq 而不是队列行 id 或反查 `lifecycleSeq`**：

| 候选 | 否决理由 |
|---|---|
| `LifecycleObligation.id` | 义务可从帧前缀重建，重建会换 id ⇒ 同一次删除被再插一笔义务 |
| 反查 `lifecycleSeq` | 同帧内先删后恢复时两行 `NodeLifecycle` 共享一个 `walSeq`（`deriveLifecycleWrites` 93-114 行都写 `frame.walSeq`），按 walSeq 反查会命中两行。而 `EXEC_FINALIZE` 只由删除发出，`(projectId, nodeId, kind, walSeq)` 已把这一代删除定成一行——直接存这行的 walSeq 即可 |

**为什么 `execSeq` 必须留在键里**：同一次删除期间若发生 rearm（新的执行代），重放必须能给新执行代再插一行；只留 `(intentRowId, deleteWalSeq)` 会把新代冻结再次吞掉。

**`reversesId` 继续不是唯一列**：两代义务在收口前都先写 `intent:${id}` 占位，给它加唯一约束会让第二代插不进去。真正防双退的是收口事务里的 `RUNNING ∧ execSeq` CAS 加台账 `reversesId` 反连接。

**同一次 drain 里两代都 `PENDING` 时钱只动一次**：先处理的那行命中 `RUNNING ∧ execSeq` CAS，写出 release 并把 intent 打成 `FAILED`；后处理的那行在 `team-credit.service.ts:423-426` 的前置检查里看见已非 `RUNNING`，零资金 `SETTLED`。`:472` 事务内 CAS 0 命中是并发形态，那一行暂时留在 `PENDING`，下一轮前置检查再结清——扩键之前就有的行为，本批不改 drain（详见 §9 风险 4）。

**写入面是封闭的**：生产只有 `team-credit.service.ts:384` 一处 `createMany`；`refundObligation.create` 是 10 个文件 11 处；`intentRowId_execSeq` 复合输入是 2 个文件 4 处；无裸 SQL 插入。

**既有 11 处 `create` 与 4 处 `intentRowId_execSeq` 按 §6.2 清单改，值用非零 bigint**（与帧序号从 1 起的事实一致；用 `0n` 会与「恢复对齐零义务」的哨兵语义混淆）。

三个既有调用点全部改：

| 调用点 | 现状 | 改后 |
|---|---|---|
| `lifecycle-obligation.sweeper.ts:158` → `:182` | `executeExecFinalize(row.projectId, row.nodeId)`，walSeq 在 `:155` 的 `row` 上但被丢弃 | `executeExecFinalize(row.projectId, row.nodeId, row.walSeq)` → `collectExecFinalize(pid, nodeId, deleteWalSeq)` |
| `t23-resource-recovery.int.spec.ts:172` | 两参直调 + 内联 cast `(p: string, n: string)` | 三参，cast 同步改成三参 |
| `t23-resource-recovery.int.spec.ts:176` | 同上（幂等断言） | 同上 |

### 3.3 `collectExecFinalize` 的改法（最小形态）

```ts
async collectExecFinalize(projectId: string, nodeId: string, deleteWalSeq: bigint): Promise<number> {
  const running = await this.prisma.generationIntent.findMany({
    where: { projectId, nodeId, status: 'RUNNING' },
    select: { id: true, execSeq: true, creditCost: true },
  });
  if (running.length === 0) return 0;
  const r = await this.prisma.refundObligation.createMany({
    data: running.map((i) => ({
      intentRowId: i.id,
      execSeq: i.execSeq,
      deleteWalSeq,                    // ← 本批新增
      reversesId: `intent:${i.id}`,
      creditAmount: i.creditCost,
      state: 'PENDING',
    })),
    skipDuplicates: true,   // unique(intentRowId,execSeq,deleteWalSeq)——同一代重扫恰一次，跨代各建一行
  });
  return r.count;
}
```

除入参与新增一列外**不改任何逻辑**：`skipDuplicates` 保留（同一代的重扫/崩溃窗重放仍必须幂等），`reversesId` 占位语义不动，`state: 'PENDING'` 不动。

### 3.4 drain 侧为什么不用改

`drainRefundObligation`（`team-credit.service.ts:421-464+`）按 `ob.id` 收口，用 `ob.intentRowId` + `ob.execSeq` 定位 intent，两者在新键下仍唯一确定一行 intent。多出来的 `deleteWalSeq` 只参与幂等判定（「这一代有没有插过」），不参与收口判定。

`drainRefundObligations` 的批扫描按 `state = 'PENDING'` + `createdAt` 排序，同一 intent 的第二代义务会比第一代晚建，自然排在后面——不会饿死也不会抢跑。

**A3 的判定对两代一视同仁**：第 3 步把第一代 `SETTLED`，第 5 步收第二代；如果第 5 步之前节点又被恢复，第二代同样按 A3 判 `ACTIVE` 而结清。语义自洽：**每一代删除独立产生一笔义务，每一笔义务独立按「当前是否可交付」收口**。

**同帧先删后恢复时不产生义务，本批不改**：清扫器的短事务此时看到当前行 `ACTIVE`，于是跳过 `collectExecFinalize`——这次删除不留 `RefundObligation` 行，槽位**没有被烧掉**。被 A3 收成 `SETTLED` 的那些行，是「收集时节点仍是删除、收口时已经恢复」的形态；下一次删除靠新的 `walSeq` 再插一行。这两种形态不同，不要混。

### 3.5 冻结契约类型、常量与字面量

改键会让共享契约的类型与多处字面量失准，必须同批改：

| 位置 | 现状 | 处置 |
|---|---|---|
| `execution-chain.ts:103-113` `RefundObligationRow` | 接口无 `deleteWalSeq` | **加** `deleteWalSeq: bigint`（否则共享契约类型比表少一列） |
| `execution-chain.spec.ts:99-101` | `Object.keys(row).sort()` 断言七键 | **同步加** `deleteWalSeq` 到期望数组——不改必红（漏了这一处，类型加列就会红在断言上） |
| `execution-chain.ts:116` `REFUND_IDEMPOTENCY_CONTRACT.uniqueKey` | `'(intentRowId, execSeq)'` | 改为 `'(intentRowId, execSeq, deleteWalSeq)'` |
| `execution-chain.spec.ts:105` | `toBe('(intentRowId, execSeq)')` | 同步新字面量 |
| `execution-chain.ts:225-228` `LIFECYCLE_OBLIGATION_REFUND_PATH` | 「**execSeq=执行代际族**，与 walSeq/lifecycleSeq 两无关」 | 改成：`(intentRowId, execSeq)` 定位执行代，`deleteWalSeq` 定位删除代；两者合起来才是义务的唯一身份 |
| `execution-chain.spec.ts:97,170` | 用例标题含 `unique(intentRowId,execSeq)` | 标题改；`:170` 的断言只校验字符串含 `RefundObligation` 与 `reversesId`，改文案时保留这两个词 |
| `schema.prisma:1180` | 模型注释未提义务代 | 补 `deleteWalSeq` 语义说明 |
| `team-credit.service.ts:371,377,392` | 三处注释写 `unique(intentRowId,execSeq)` | 改成三列键；`skipDuplicates` 那行的理由同步改写 |
| `lifecycle-obligation.sweeper.ts:14` | 同上 | 同上 |
| `t23-resource-recovery.int.spec.ts:153` | 注释「幂等：重复 drain 零新动作（unique(intentRowId,execSeq)）」 | 同上 |

**为什么改常量而不是登记偏离**：`REFUND_IDEMPOTENCY_CONTRACT` 是 shared 包对资金域的公开契约声明，其 `uniqueKey` 字段的用途就是让人一眼看到幂等键。留旧值等于让契约文档与库形相反——正是本批要消灭的那类不一致。`toBe` 与 `Object.keys` 是它的镜像，必须同批改。

## §4 不动的部分（硬约束）

- **不改 A3 判定本体**（`team-credit.service.ts:434-466`）。两次族锁 + 平读的形态、`ACTIVE` 分支的 `SETTLED` 写法、只跳过这一笔的 `return`——全部原样。
- **不把 `SETTLED` 重新武装回 `PENDING`**（Y6 明列排除）。
- **不在 `ACTIVE` 时留 `PENDING` 在队头**（Y6 明列排除）。
- **不改 `LifecycleObligation` 的表形与唯一键**。义务队列本来就是每代一行，没有缺陷。
- **不改 drain 的批大小 `batch = 50`**、不改 `createdAt` 排序、不改租约与 attempts 语义。
- **不改 `collectExecFinalize` 的 `where: { status: 'RUNNING' }` 范围**——它只给在飞意图建义务，这一条与 A3 配套（终态意图不该有删除义务）。
- **不动 `team-credit-refund-revived.int.spec.ts` 的 A3 断言**（四断言顺序与内容全保留）；只在夹具里补 `deleteWalSeq`。
- 不改 `intentRowId`/`execSeq` 的列语义与类型。

## §5 迁移与门禁

### 5.1 迁移（一条，additive，要求表为空）

**前置：先清表，再生成迁移。**

```bash
# 1. 实测存量
psql "$DATABASE_URL" -X -tAc 'SELECT count(*) FROM "RefundObligation"'
#    期望 0。
#    若不为 0：这是开发测试档，无用户资金（collab-ops-runbook.md:1211「这台机是 dev-test、无用户数据」；
#    Y6 spec §3.3.11「开发测试没有用户资金」），本地开发库清空是一次性运维：
#    DELETE FROM "RefundObligation";  —— 不写进迁移
# 2. 生成
cd apps/api && pnpm exec prisma migrate dev --create-only --name a3_refund_obligation_delete_gen
```

（`deployment-db-baseline.md` 的「`migrate dev --create-only` 人工合并纪律」：生成后人工审阅，剔除无关 DROP INDEX——本项目历史上 `migrate dev` 产物附带过无关 DDL。）

预期生成的 DDL（审阅基线，**唯一允许的形态**）：

```sql
ALTER TABLE "RefundObligation" ADD COLUMN "deleteWalSeq" BIGINT NOT NULL;

DROP INDEX "RefundObligation_intentRowId_execSeq_key";
CREATE UNIQUE INDEX "RefundObligation_intentRowId_execSeq_deleteWalSeq_key"
  ON "RefundObligation"("intentRowId", "execSeq", "deleteWalSeq");
```

生成物若被拆成「先可空列，再 `ALTER COLUMN … SET NOT NULL`」，**合成这一条** `ADD COLUMN … NOT NULL`——`ADD COLUMN … NOT NULL` 不命中 `check-migration-additive.mjs:34` 的 `SET NOT NULL` 破坏式正则，故不需要登记豁免。本批**不往 `EXEMPTIONS` 加任何条目**。

**`NOT NULL` 无默认值时，若表里有行这条 ALTER 会直接失败**——这正是 §5.1 前置存在的理由，也是「无默认值」的机械代价。生成物若带上 `DEFAULT 0`，审阅时删掉（§3.2）。

**索引名 53 个字符**（实测），在 PostgreSQL 63 字符限制内，不会被截断。

`DROP INDEX` 必须与 `CREATE UNIQUE INDEX` 同一条迁移内完成——中间态（无唯一约束）不允许跨迁移暴露，否则并发 collect 可插重复行。`check-migration-additive.mjs` 的 `DROP INDEX` 硬拦名单 `CRITICAL_INDEXES` 只有 `pricing_rule_natural_key`（`:33`），`judgeMigration` 对非名单项只计 `warned` 不计 `bad`（`:104-109`），`main` 只在 `bad` 时 exit 1（`:129-141`）。**plan 阶段必须实跑并贴出该迁移的 WARNING 输出**，不能只凭本条推断。

关于 `trafficTier` 曾为 `production` 的窗口（2026-11-11 至 2026-11-30，`aa182516..99d5d76e`；A3 本体正落在窗内 `56902f9a`）：2026-11-30 的新机（`43.142.181.215`）是全新裸机安装，库从零重建，故仍无存量。**以 §5.1 前置的实测计数为准**，不以回忆为准。

### 5.2 迁移落地后的四道机械步骤（漏任何一道都会在更晚的地方红）

| 序 | 动作 | 漏了会怎样 |
|---|---|---|
| 1 | `cd apps/api && pnpm exec prisma generate` | `deleteWalSeq` 不进 client 类型 ⇒ tsc 红 |
| 2 | 对本地 `DATABASE_URL` 库执行 `prisma migrate deploy`（或 `migrate dev` 已自动应用） | `check-fresh-replay`（verify 第 6 步）把迁移链重放进 scratch 库后与主库比对象集，主库没迁移 ⇒ 五组双向比对红 ⇒ **36 步绿不可达** |
| 3 | `node scripts/check-migration-immutability.mjs --write` | 新迁移目录不进 `scripts/migration-checksums.json`（现有 10 条，末条 `20261126120000_y6_restore_identity`）。该门对新增只打印 NOTICE 且 exit 0，所以 `pnpm verify` 仍绿——**但 `deploy-guard.mjs:116-135` 用同一基线比对部署树，会以「migrations 目录有仓外残留」在部署时报错** |
| 4 | `node scripts/check-rebaseline-delta.mjs --update`，人工审阅 allowlist diff | 三向 allowlist 不闭合 exit 1 |

第 3、4 步的产出的数据文件（`scripts/migration-checksums.json`、`scripts/rebaseline-delta-allowlist.json`）必须**与迁移同 commit** 入库，diff 可审阅。

### 5.3 会变红的门与处置

| 门 | 预计表现 | 处置 |
|---|---|---|
| `check-rebaseline-delta` | 新增一列 + 唯一索引名变化 ⇒ 三向 allowlist 不闭合，**exit 1** | 见 §5.2 第 4 步；`--update` 后预期 diff 恰三处：`removed.indexes` 加旧索引名、`added.indexes` 加三列索引名、`added.columns` 加 `RefundObligation.deleteWalSeq`（`is_nullable` `NO`、`column_default` `null`）。`column_default` 非 `null` 说明默认值还在，改 SQL 后重放再 `--update`；其他表/组若一起变，停下来查生成物，**不手改门禁脚本** |
| `check-collab-census` ㉔ 双等价索引 | schema 的唯一声明集合变了（`RefundObligation_intentRowId_execSeq_key` → 三列名）。该组纯静态：`parsePrismaUniques`（`check-collab-census.mjs:353-378`）按 `@@unique` 列集拼名，与 `deployment-db-baseline.md` 的 raw unique 锚比对；`RefundObligation` 在该文档零命中（grep 无结果），故不会撞锚 | 应自洽转绿；若红说明锚文档有未预期的同名条目 |
| `check-collab-census` ㊲ scope 列闭包 | `RefundObligation` 新增列未登记 | 该组只判字面声明 `projectId`/`teamId` 的模型（`:1820-1873`）；`RefundObligation` 两列皆无，新 BigInt 列在闭包外。应绿 |
| `check-int-coverage` | 新增一个 int 文件、五例 | **按 X16 纪律同步上调**：276 → 281。**plan 阶段以文件里 `it` 的实数为准**，不预填。注意这与 Y6 §10.3 的「下一笔抬到约 900」**不冲突**——那条是补齐下限到实测量级，本条只是随新增文件记账。新文件必须 `git add` 否则文件集断言红。**勘误（实施期实测）**：该门**不是** `pnpm verify` 的 36 步之一，而在 `scripts/deploy-preflight-int.mjs:34`——它读 `apps/api/int.json`（须先跑全量 int 池），故验收时要分别跑「int 池全量」与「该门」两步 |
| Prisma client 生成 | `deleteWalSeq` 进类型 | 见 §5.2 第 1 步 |

### 5.4 历史基线证据文件不动

`gate-evidence/schema-before-v2.sql` 与 `schema-before-v2.objects.json` 是 C1-1 的历史基线，被 `check-rebaseline-delta.mjs` 的 `baselineAnchors` 以 sha256 钉死（`baselineAnchors` 只覆盖这两份，`:44-45`/`:397-400`；不匹配即 exit 2，`:117-124`）。**本批不改这两份**——它们锚的是 C1-1 那个时点的库形，不是当前 schema。

`gate-evidence/schema-after-v2.objects.json` 是同期产物，但**没有任何脚本读它**（只在 `gate-evidence/schema-baseline-adr.md:24` 被引用为叙述）。本批同样不改，但它的保护强度只是「没人读」，不是哈希。

## §6 测试

### 6.1 新 int 用例（核心红测）

新建 `apps/api/src/modules/team/team-credit-refund-second-delete.int.spec.ts`（真 PG，与 `team-credit-refund-revived` 同夹具风格）。共五例。

**全部用例的夹具必须显式钉 `createdAt`**（照 `team-credit-refund-revived.int.spec.ts:106-113` 的做法给一个早值）：`drainRefundObligations()` 是全局 `batch = 50`、按 `createdAt asc` 扫描（`team-credit.service.ts:405-410`），共享 dev 库里别的用例留下的 `PENDING` 行会插入批次。**用例 5 的 `LifecycleObligation.createdAt` 同样要钉**——`claim()` 是全局 `ORDER BY createdAt LIMIT 32`，只给 `RefundObligation` 行钉时间不够，不钉这条义务清扫器可能根本 claim 不到它。`deleteWalSeq` 一律用**非零**值。

**用例 1：恢复→再删除，第二代义务能建出并收口**

布景：节点 `n1` 的 `DELETED` 当前行 + 一个 RUNNING intent 已 reserve + 第一代 PENDING 义务（`deleteWalSeq = A`，A 非零）。
步骤：① 翻 ACTIVE（旧行 `isCurrent=false` + 新 ACTIVE 行）→ drain。② 翻回 DELETED（新帧 `walSeq = B`，B > A）→ `collectExecFinalize(pid, n1, B)`。③ drain。

断言顺序按「最先红」排：

**步骤 ② 之前（第一次 drain 之后）：**
1. 第一代义务 `state === 'SETTLED'`——**槽位确实被烧掉了**；
2. intent `status === 'RUNNING'`——A3 只跳过这一笔，不放款；
3. `referenceId: intent:${id}` 的 `release` 台账行数为 **0**。

**步骤 ② 之后：**
4. `collectExecFinalize` 返回 **1**（修复前返回 0 —— 本用例的第一条红）；
5. 该 intent 的 `refundObligation.count` 为 2（修复前 1）；新行 `deleteWalSeq === B` 且 `state === 'PENDING'`。

**最终 drain 之后：**
6. 第二代 `SETTLED`、intent `FAILED`；
7. `referenceId: intent:${id}` 的 `release` 恰一条，且**同一 `referenceId` 上 `frozenDelta` 之和为 0**。

第 1-3 条不可省：若第一次 drain 没把第一代收成 `SETTLED`、intent 仍 `RUNNING`，旧实现下第二轮靠新键也能插行，最终断言照样绿——测不到本批要修的失败。归零看这一笔 `referenceId`，不看整个团队的冻结合计；夹具用独立团队；`lifecycleSeq` 每翻一行加一，同一时刻只有一条 `isCurrent`。

**用例 2：同一代重复 collect 仍幂等**

同一个 `deleteWalSeq` 调两次 `collectExecFinalize` ⇒ 第二次返回 0，该代仍 1 行。锚住「扩键没有把 `skipDuplicates` 的同代幂等弄丢」。

**用例 3（负控）：同 `deleteWalSeq`、两个节点、各一条 RUNNING ⇒ 各一行**

两个不同节点（同项目）各有自己的 RUNNING intent（`generation_intent_active_node_unique` 是 `(projectId, nodeId) WHERE status='RUNNING'`，`migrations/20261112120000_c1_rebaseline_init/migration.sql:1990-1992`），用同一个 `deleteWalSeq` 各 collect ⇒ 各一行。锚住键是三元组而不是「`deleteWalSeq` 独占」。

**用例 4（「只退一次」）：两代同时 PENDING，一次 drain 只能动一笔钱**

同一 intent 先 `collect(A)` **不 drain**，然后恢复、再删除、`collect(B)`——此刻两代都是 `PENDING`，当前行是 `DELETED`。然后 drain 一次。

**两代 `createdAt` 都钉在 `2020-01-01`，第一代早于第二代**（`…T00:00:00Z` / `…T00:00:01Z`）。**drain 之前先断言两行都是 `PENDING`**，再只调一次 `drainRefundObligations()`。

期望：**恰好一条 release**、该 `referenceId` 的 `frozenDelta` 之和为 0、intent `FAILED`、两行义务都 `SETTLED`。

这一例钉住扩键没有引入双退：drain 按 `createdAt asc` 收第一代（`RUNNING ∧ execSeq` CAS 命中 ⇒ FAILED + release），第二代随后撞上同一 CAS 的 0 命中 ⇒ 走「让位」档零资金 `SETTLED`（`team-credit.service.ts:423-427`）。扩键之后这个状态是正常可达的，必须显式覆盖。

**用例 5（生产路径）：走清扫器，传的是义务自己的 walSeq**

建一条 `LifecycleObligation`（`kind='EXEC_FINALIZE'`，`walSeq = B`），节点当前行 `DELETED`，一个 RUNNING intent 已 reserve。跑 `sweeper.tick()`，然后查新建的 `RefundObligation`：`deleteWalSeq === B`。

这一例的存在理由：只改函数签名时，sweeper 里传**任何一个固定的 bigint**（包括 `0n` 或 `1n`）都能编译通过。用例 1-4 都是直接调 `collectExecFinalize`，覆盖不到「production 路径到底传了什么」。这一段只有走 `tick()` 才测得到。

### 6.2 既有用例的改动面

| 文件 | 改动 |
|---|---|
| `t23-resource-recovery.int.spec.ts` | `collectExecFinalize` 两处调用（`:172`、`:176`）加第三参 + 内联 cast 改三参；`refundObligation.create`（`:122`）补 `deleteWalSeq`；`intentRowId_execSeq` 两处（`:151`、`:188`）改三列名；注释（`:153`）改 |
| `team-credit-refund-revived.int.spec.ts` | `create`（`:106`、`:112`）补 `deleteWalSeq`；**四条 A3 断言一字不改** |
| `team-credit-refund-epq.int.spec.ts` | `create`（`:98`）补 `deleteWalSeq` |
| `collab-restore-align.int.spec.ts` | `create`（`:313`）补 `deleteWalSeq` |
| `lifecycle-obligation-revived.int.spec.ts` | `create`（`:135`）补 `deleteWalSeq`；`intentRowId_execSeq` 两处（`:171`、`:236`）改三列名 |
| `project-erasure.kill9.c4c1.int.spec.ts`（`:72`）、`project-erasure.purge.c4c1.int.spec.ts`（`:101`）、`project-erasure.saga.c4c2.int.spec.ts`（`:132`）、`project/project-erasure.c24a.int.spec.ts`（`:154`）、`team-erasure.c24a.int.spec.ts`（`:262`） | 各 `create` 补 `deleteWalSeq` |
| `packages/shared/src/collab/execution-chain.spec.ts` | `:99-101` 的 `Object.keys` 期望数组加 `deleteWalSeq`；`:105` 的 `toBe` 改新字面量；`:97`、`:170` 标题改（保留 `RefundObligation`/`reversesId` 两词） |
| `project-erasure.stages.ts:285` | 批删按 `intentRowId IN (…)` —— **不改**（一次删掉该 intent 的全部代，正是想要的） |

**这份清单是封闭集**：全仓 `refundObligation.create` 恰好 10 文件 11 处，`createMany` 只有生产一处（`team-credit.service.ts:384`），无裸 SQL 插入。复合唯一输入名 `intentRowId_execSeq` 恰好 4 处 2 文件——改成三列名后必须同步，否则 tsc 红。

### 6.3 定向验收命令

```
cd apps/api && DATABASE_URL="…" pnpm exec vitest run -c vitest.int.config.ts \
  src/modules/team/team-credit-refund-second-delete.int.spec.ts \
  src/modules/team/team-credit-refund-revived.int.spec.ts \
  src/modules/team/team-credit-refund-epq.int.spec.ts \
  src/modules/artifact-core/t23-resource-recovery.int.spec.ts \
  src/modules/collab/lifecycle-obligation-revived.int.spec.ts
```

全量 `pnpm verify` 的 int 步骤必须绿（int 池默认排除，必须走 `-c vitest.int.config.ts`——Y7 起的环境事实）。

## §7 非目标

- 不改 A3 判定本体；不改 `NodeLifecycle` / `DeliveryFence` / `LifecycleObligation` 三表。
- 不改 `drainRefundObligations` 的批、排序、租约。
- 不做历史回填（存量 `SETTLED` 行不回改成多代形态——它们本就没有代的概念）。
- 不抬 `MIN_TOTAL` 到 Y6 §10.3 说的「约 900」量级——那是独立一笔，排在 T34 之后。本批只按 X16 纪律随新增文件记账 276 → 281（§5.3，以文件里 `it` 实数为准）。
- 不改归档 psql 既有 catch 的 `e?.message`（`check-collab-health.mjs:588`，被 admin-ops spec §3.3 冻结，要新 spec 才能动；且它在 `scripts/`，不进 T34 漂移集）。
- 不动 `admin.module.ts:63` 的 readdir/stat 瞬时窗口（在 `apps/`，**必须单独一份短 spec 且排在 T34 之前**，不写进本批）。

## §8 验收

1. 新 int 五例绿；用例 1 与用例 5 在修复前必红（先写测试后改代码，红相须记录）。用例 1 的红是「第二轮 collect 返回 0、义务数停在 1」（其前置三条断言第一代已 `SETTLED`、intent 仍 `RUNNING`、release 0 行在旧实现下应为绿——它们的作用是证明槽位确实被烧掉，不是红相本身）；用例 5 的红是「`deleteWalSeq` 列不存在 / 传错值」。
2. 五个既有 int 文件（§6.3 命令里的后四个 + 新文件自身）全绿，`team-credit-refund-revived` 的四条 A3 断言不变。
3. `pnpm verify` 全量 36 步绿（含 `check-rebaseline-delta`、`check-collab-census` 37/37、`check-migration-immutability` 含新目录、`check-fresh-replay`）。`check-int-coverage` 不在该 36 步内（见 §5.3 勘误），须先跑全量 int 池再单独跑它。
4. 迁移在本地库 `migrate deploy` 通过；`check-migration-additive` 对该迁移输出 WARNING 已实跑贴出；迁移前 `SELECT count(*)` 的实测值已记录。
5. `shared-test` 绿（`RefundObligationRow` 加列 + `Object.keys` 断言 + `uniqueKey` 字面量三处同步）。
6. 线上无行为变化：`trafficTier` 维持 `dev-test`。

## §9 风险与代价

- **风险 1（传错值，不是漏传）**：`deleteWalSeq` 若传了**非删除事件**的 walSeq（例如恢复事件的），键「看起来正确但不区分代」，缺陷原样复现。缓解：唯一来源是 sweeper 的 `row.walSeq`，而 `LifecycleObligation` 行的 `walSeq` 由 `deriveLifecycleWrites` 从产生该义务的 `NODE_DELETED` 帧赋值（`collab-lifecycle-observer.service.ts:110-113`）；用例 1 的断言 3 直接钉 `deleteWalSeq === B`，用例 5 钉住 production 路径传的就是义务自己的 walSeq。
  **漏传不再是风险**：无 `@default` 让它在编译期红（§3.2），11 处夹具与生产写入点共 12 个缺口全部被 tsc 拦下。
- **风险 2**：迁移里 `DROP INDEX` + `CREATE UNIQUE INDEX` 的锁窗。开发测试档、表小、无并发写者，可接受；`check-migration-additive` 会以 WARNING 记录（§5.1）。
- **风险 3**：Prisma 复合输入名变化会红 tsc。这是**设计内的红**，4 处调用点是封闭集（§6.2）。
- **风险 4（两代都被 drain 并发扫到时的瞬时 PENDING）**：两代义务被两个进程同时 drain 时，输掉 CAS 的那一行会**暂时留在 `PENDING`**——`drainRefundObligation` 在 CAS 0 命中时直接 `return`，该行要等下一轮开头的「已非 RUNNING」分支才标 `SETTLED`。**钱只动一次**，因为 `lockBalance` 把同一团队串行化了。这是扩键之前就有的行为，本批不改 drain。用例 4 覆盖的是单进程按 `createdAt` 顺序收口，也就是清扫器自己的形态。
- **风险 5（迁移在滚动部署窗内对新旧代码的兼容性——改档前必须遵守的运行约束）**：`ADD COLUMN … NOT NULL` **无默认值**时，迁移提交后、新二进制重启前的窗口内，**旧 api 的 `collectExecFinalize` 插入会 23502 失败**；sweeper 的 3s 节奏会在约 15s 内把该 `LifecycleObligation` 烧成 `DEAD`，而 `DEAD` 不会重新入队——那一代删除就失去即时收口通道（退回到执行完成/心跳停摆兜底）。
  `check-migration-additive.mjs:34` 的破坏式正则只匹配 `SET NOT NULL`，**不匹配 `ADD COLUMN … NOT NULL`**，所以这类迁移结构性逃过门禁，不能靠它兜底。
  本批暴露 ≈ 零：`trafficTier` 是 dev-test、表空、`deploy-guard` 先排 collab 写。**但改档到 production 后，凡「必填无默认」加列必须先停 api 或要求空表 + 零活跃用户的窗口**；本批不改部署流程，只把这条作为改档前的运行约束记录在此。
- **代价**：一个迁移（要求表为空）、一列（无默认值）、一个入参、共享契约类型与常量、约十处夹具、一个新 int 文件五例。相对「生产上冻结挂到执行完成或进程停摆」，这是必要成本。

## §10 与既有裁定的关系

- **Y6 §3.3.11 A3**：判定本体不动，本批补的正是它 Ruling F 登记的边界。
- **Y6 §10.2 第 1 条**：「下份 spec 把 `unique(intentRowId, execSeq)` 扩进生命周期代（或义务代）」——本批选义务代，理由是 §3.1 的三条。
- **Y6 §10.2 两条明确不采用**：本批一格不碰。
- **Y7 §12 改档前置第 3 项**（A3 SETTLED 资金 spec 落地）：本批完成后该项闭合，剩下 T34 重认证与云盘快照记录。
- **Y7 §13 非目标清单**里的「A3 SETTLED」：指的是 Y7 批不做，本批是另立的下一批——不冲突。
