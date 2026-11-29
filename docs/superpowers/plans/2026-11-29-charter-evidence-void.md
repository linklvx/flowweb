# charter 证据作废批（发布门账本修正）Implementation Plan（v2）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 `decideCharter` 不再凭 2026-11-11 旧机服务器窗的证据放行生产档，把 `deploy.sh` 的 `full`/`api` 停在 charter 门；账本如实反映「PITR 与 MinIO 版本化在 2026-11-14 重装后已不存在」。

**Architecture:** 四件改动，全在 charter 账本层：①`gate-decision.mjs` 新增「证据作废 ⇒ 只允许 `pending`」判据（分档之前）；②`production-charter.json` 四项 `status` 改 `pending`、evidence 加统一前缀与按项尾巴；③`deploy-guard.test.mjs` 换成合成用例（三档）+ 真实文件按档分叉断言；④runbook §15 四处勘正。**不动 `deploy.sh`、不动运行时、不动 `full-stack-backup.md`。**

**Tech Stack:** 纯 Node ESM（`node:test` + `node:assert/strict`）、JSON 数据文件、Markdown。无框架、无 DB、无网络。

**Spec:** `docs/superpowers/specs/2026-11-29-charter-evidence-void-design.md`（**v4**——执行合同收口版。本 plan 与 spec 冲突时以 spec 为准）。

**基线:** master `8645cf66`。四项今天仍 `passed`，`check-production-charter.mjs` 今天 `PASS`/`exit 0`，`deploy-guard.test.mjs` 45 例，`pnpm verify` 36 步。

> **执行合同的四条硬约束（v2 新增，违反任一条都会得到错误结论）**
> 1. **提交边界**：`production-charter.json:18` 的前 120 字一变，canonical 就变 ⇒ pre-commit（fast 静态档 12 步，第 1 步 doc-gate）会拒。改 JSON 的那笔**必须同笔**带 `--write-canonical`。
> 2. **负控只动临时副本**：四项已是 `pending` 时，注释掉仓库判据再跑 CLI 仍会 `exit 1`（未过项）——那样会误判成「判据没执法」。负控对象必须是「四项 passed + 标记」的副本。
> 3. **探针用 Node 写**：本机 shell 是 PowerShell，`mktemp`/`/tmp`/`tee`/`grep -c` 不可用。用 `fs.mkdtempSync(os.tmpdir())` 搭副本。
> 4. **JSON 保持单行写法**：`evidence` 每项独占一行（`pitr`:18、`restore-drill`:42）。pretty-print 会顶掉行号、搅乱 canonical。

---

## Global Constraints

- **零运行时改动**：不碰 `apps/`、`packages/`、`deploy.sh`、`ecosystem.config.cjs`、迁移、Prisma。
- **`decideCharter` 公开形状冻结**：入参 `charter`、返回 `{ verdict, why }`；`CHARTER_TIERS`、`CHARTER_REQUIRED_FIELDS`（五项，**不加 evidence**）、外部调用点全不变。唯一新增=导出 `CHARTER_VOID_MARKER`。
- **插入点固定**：`scripts/lib/gate-decision.mjs` 第 51 行与第 52 行之间（空挂 `if` 之后、`const open` 之前）。**不得**放到 `if (tier !== 'production')` 之后——否则 `dev-test` 上的伪造修复仍放行。
- **TDD 顺序不可颠倒**：先只导出常量 → 看到「`passed` + 标记仍返回 `pass`」这条**断言级红** → 才放检查块。只看到一个 `import` 加载错误证明不了断言写对。
- **四项状态一律 `pending`**；**不新增状态枚举**；`trafficTier` 保持 `production`。
- **原文逐字保留**：四项现有 evidence 文本一字不改地嵌在新前缀之后（`restore-drill` 的作废句是**插入**，不是追加）。
- **尾巴禁止出现** `full-stack-backup`、`collab-ops-runbook` 两个文件名。出口要求两个 `grep` 计数都等于 **1**（与基线相同，本批零新增）。
- **不得写**「机损 RPO = 最近 pre-migrate dump」类现存恢复点断言。`:54` 的「单机机损 RPO=PG 批延迟」是 spool 活写口径，**保留不动**。
- **测试不得锁状态值**：不得断言四项当前是 `pending`、不得断言整体 `pass`/`fail`（除按档分叉的自洽断言）。永久断言只锁「四 id 仍在档」。
- **三条绕行登记不改**：`web` 不调 preflight（`deploy.sh:287`）、`--skip-preflight`（`:70-71`）、`api --rollback` 整段跳过（`:288`）。**禁止**把 charter 门补进回滚分支。
- **不碰**：`full-stack-backup.md` 任何一行；Y7 / A3 / §10.3 / E33；`check-gate-evidence` 六份 manifest（`EVIDENCE_FILES` 只有四件，新证据文件不在内）。
- TypeScript/ESLint 不涉及；`pnpm verify` 是唯一全量门。

---

## Review Focus

1. **判据真的在执法**——第三档必须走**隔离副本上的 CLI**（`exit 1` + why「证据作废项状态非法」），只跑单测不算。同一副本删掉检查块必须回 `exit 0`。
2. **三档都锁**——五个带标记 status 在 `production`/`dev-test`/`beta` 各断言一次；`pending`+标记在非生产档必须 `pass`。
3. **原文字节不变**——四项原文逐字保留；`restore-drill` 的 `drill-fault` 子串必须仍在。
4. **canonical 命中面不变**——`--write-canonical` 后 diff 只含备份文档条目摘录，`reset-collab.mjs:11` 仍是第 2 条。
5. **测试不焊状态**——模拟重取（标记消失 + 状态回 `passed`）后，真实文件断言仍应绿。

---

## File Structure

| 文件 | 责任 | 本批改动 |
|---|---|---|
| `scripts/lib/gate-decision.mjs` | 判据单源 | 新增 `CHARTER_VOID_MARKER` 导出 + 一条检查块（+9 行） |
| `scripts/production-charter.json` | 账本数据单源 | 四项 `status` + `evidence`；其余 9 项与元字段零改 |
| `scripts/deploy-guard.test.mjs` | 判据自测 | 3 条合成用例 + 真实文件断言换按档分叉（45 → 48 例） |
| `docs/superpowers/collab-ops-runbook.md` | charter 人读面 | `:798`/`:801`/`:805`/`:807` + 重取纪律 |
| `docs/_meta/canonical.json` | doc-gate 派生清单 | 由 `--write-canonical` 生成（**与 C2 同笔**） |
| `gate-evidence/charter-evidence-void.txt` | 出口三档探针证据 | 新建（不在 `EVIDENCE_FILES`） |

---

## 提交顺序总览

| 提交 | 内容 | 提交时工作树 | 为何绿 |
|---|---|---|---|
| **C1** | `gate-decision.mjs` + `deploy-guard.test.mjs` | 四项仍 `passed`；canonical 不动 | 合成用例绿；按档断言在改数据前就是绿的；48 例 |
| **C2** | `production-charter.json` + `--write-canonical` | CLI `exit 1` 只列四项；测试仍绿 | 数据与 canonical 原子；分开提交任一半都红 |
| **C3** | runbook §15 | doc-gate 应仍绿 | 若 `[canonical-drift]` 则 canonical 并入本笔 |
| **C4** | `gate-evidence/charter-evidence-void.txt` | 三档探针已跑 | 新文件不在四件冻结清单 |

**「改数据之后、换断言之前」那次旧测试变红只在工作区观察，不提交**——C1 已把断言换新，这个中间态不存在于任何一笔。

---

## Task C1: 判据先行 + 断言换新（单笔提交）

**Files:**
- Modify: `scripts/lib/gate-decision.mjs`
- Modify: `scripts/deploy-guard.test.mjs`

**为什么两件事同笔**：如果只提交判据、断言仍是「真实 charter 必须 pass」，C1 笔的 verify 必红（旧断言看到四项 `passed` 但…不，此时数据未改，旧断言仍绿）。但若只提交断言、判据未就位，合成用例红。两条 lip 在同笔才不会出现红提交。

- [ ] **Step 1: 先只导出常量（不加检查块）**

在 `scripts/lib/gate-decision.mjs:40-41` 附近加：

```js
export const CHARTER_VOID_MARKER = '证据作废';
```

**此时不要加检查块。**

- [ ] **Step 2: 写三条合成用例 + 换真实文件断言**

在 `scripts/deploy-guard.test.mjs` 的 T29 组内、现有 `test('T29：真实 charter 数据回归…')` 位置：

**2a. 先把 `:125-131` 那个「真实 charter 必须 pass」换成按档分叉断言：**

```js
test('T29：真实 charter 与判据按档自洽（不断言当前整体 pass/fail；四 id 永久在档）', () => {
  const charterPath = pathResolve(pathFileURLToPath(import.meta.url), '../production-charter.json');
  const charter = JSON.parse(readFileSync(charterPath, 'utf8'));

  // 与档无关的三条
  assert.equal(charter.items.length, 13);
  for (const it of charter.items) {
    for (const f of ['id', 'owner', 'date', 'requirement', 'status']) {
      assert.ok(it[f], `charter 项 ${it.id ?? '(无 id)'} 缺 ${f}`);
    }
  }
  for (const id of ['pitr', 'pg-sync-commit', 'minio-versioning', 'restore-drill']) {
    assert.ok(charter.items.some((it) => it.id === id), `charter 必须在档: ${id}`);
  }

  // 按档分叉（spec §3.4(b)）
  const MARK = CHARTER_VOID_MARKER;
  const open = charter.items.filter((it) => it.status === 'pending' || it.status === 'armed');
  const bareWaived = charter.items.filter((it) => it.status === 'waived' && !it.evidence);
  const forged = charter.items.filter(
    (it) => typeof it.evidence === 'string' && it.evidence.includes(MARK) && it.status !== 'pending',
  );
  const verdict = decideCharter(charter).verdict;
  const tier = charter.trafficTier;
  if (tier === 'production') {
    assert.equal(verdict, (open.length || bareWaived.length || forged.length) ? 'fail' : 'pass');
  } else if (tier === 'dev-test' || tier === 'beta') {
    assert.equal(verdict, forged.length ? 'fail' : 'pass');
  } else {
    assert.equal(verdict, 'fail');
  }
});
```

**2b. 在它之前追加三条合成用例（三档循环）：**

```js
const voidItem = (over = {}) => ({
  id: 'pitr', requirement: 'r', owner: 'o', date: '2026-11-03',
  status: 'pending',
  evidence: `【${CHARTER_VOID_MARKER} 2026-11-29：旧机窗口不可复现】原文`,
  ...over,
});

test('T29-void：passed/waived/na/armed + 标记 ⇒ production/dev-test/beta 三档都 fail', () => {
  for (const status of ['passed', 'waived', 'na', 'armed']) {
    for (const tier of ['production', 'dev-test', 'beta']) {
      const r = decideCharter({ trafficTier: tier, items: [voidItem({ status })] });
      assert.equal(r.verdict, 'fail', `${tier} 档 ${status}+标记 必须 fail`);
      assert.match(r.why, /证据作废|void/i, `${tier}/${status} 的 why 须指明作废项`);
    }
  }
});

test('T29-void：pending + 标记 ⇒ production fail（未过项）/ dev-test 与 beta pass（诚实登记）', () => {
  const prod = decideCharter({ trafficTier: 'production', items: [voidItem({ status: 'pending' })] });
  assert.equal(prod.verdict, 'fail');
  assert.match(prod.why, /pitr/);
  for (const tier of ['dev-test', 'beta']) {
    const r = decideCharter({ trafficTier: tier, items: [voidItem({ status: 'pending' })] });
    assert.equal(r.verdict, 'pass', `${tier} 档 pending+标记 必须 pass`);
  }
});

test('T29-void：无标记行为不回归——带 evidence 的 waived 在 production 仍 pass', () => {
  const r = decideCharter({ trafficTier: 'production', items: [voidItem({ status: 'waived', evidence: '实测未超标' })] });
  assert.equal(r.verdict, 'pass');
});
```

同时把文件顶部的 import 补上 `CHARTER_VOID_MARKER`（现有 import 是 `import * as gateDecisionNs from './lib/gate-decision.mjs';`，可在其后加 `const { CHARTER_VOID_MARKER } = gateDecisionNs;` 或直接具名 import——**与现有风格保持一致**）。

- [ ] **Step 3: 跑测试，确认是「断言级红」而不是「加载错误红」**

```bash
node --test scripts/deploy-guard.test.mjs 2>&1 | tail -30
```

预期：**常量已导出，所以没有模块加载错误**；红的是 `T29-void：passed/waived/na/armed + 标记…` 与 `T29-void：pending + 标记…` 里的 `passed`/`waived`/`na` 档（现判据返回 `pass`），第三条 `无标记` 绿。真实文件断言此刻也应绿（四项仍 `passed`、无标记、`open` 空 ⇒ 公式给 `pass`）。

> **若只看到 `SyntaxError`/`Cannot find module`**：说明 Step 1 没做，或 import 写错——**这是加载错误，不是断言红，不许往下走**。

- [ ] **Step 4: 放检查块（TDD 绿）**

在 `scripts/lib/gate-decision.mjs` 第 51 行（空挂 `if` 结束）与第 52 行（`const open`）之间插入：

```js
  // 证据作废项：状态只允许 pending——作废证据不得挂在任何已过状态上（分档之前，任何档均执法）
  const forged = items.filter(
    (it) => typeof it?.evidence === 'string'
      && it.evidence.includes(CHARTER_VOID_MARKER)
      && it.status !== 'pending',
  );
  if (forged.length) {
    return { verdict: 'fail', why: `证据作废项状态非法（只允许 pending）: ${forged.map((it) => `${it.id}(${it.status})`).join(', ')}——作废证据不得挂在已过状态上` };
  }
```

- [ ] **Step 5: 跑测试确认全绿 48/48**

```bash
node --test scripts/deploy-guard.test.mjs 2>&1 | grep -E '^. (tests|pass|fail)'
```

预期：`tests 48`、`pass 48`、`fail 0`。

- [ ] **Step 6: 负控（仓库内，做完还原）**

把 `status !== 'pending'` 临时改成 `status === 'passed'`，跑：

```bash
node --test scripts/deploy-guard.test.mjs 2>&1 | grep -E 'not ok'
```

预期：`T29-void：passed/waived/na/armed + 标记` 红，报 `waived+标记 必须 fail` 或 `na+标记 必须 fail`。**还原**后必须回到 48/48。

- [ ] **Step 7: 跑 doc-gate 确认未引入漂移（canonical 本笔不动）**

```bash
node scripts/doc-gate.mjs 2>&1 | head -2
```

预期：`PASS`（本笔未改任何被 canonical 引用的文本，也未改 charter JSON）。

- [ ] **Step 8: commit C1**

```bash
git add scripts/lib/gate-decision.mjs scripts/deploy-guard.test.mjs
git commit -m "feat(charter): 证据作废标记进 decideCharter（任何档非 pending 即 fail）+ 测试按档分叉（C1）"
```

---

## Task C2: 账本移动 + canonical 同笔（原子）

**Files:**
- Modify: `scripts/production-charter.json`
- Modify: `docs/_meta/canonical.json`（工具生成，**同笔**）

**前置**：C1 已合并，标记规则在执法。

- [ ] **Step 1: 记录基线，供出口判据 4 比对**

```bash
node -e "
const c=require('./scripts/production-charter.json');
const FOUR=['pitr','pg-sync-commit','minio-versioning','restore-drill'];
const keep=c.items.filter(i=>!FOUR.includes(i.id));
require('fs').writeFileSync(require('os').tmpdir() + '/charter-keep9.json', JSON.stringify(keep,null,2));
console.log('kept', keep.length);
"
```

预期：`kept 9`。

- [ ] **Step 2: 单行内替换 `pitr`（`:18` 行）**

**用行内替换，不要重排 JSON。** `status`（`:17`）改 `"pending"`。`evidence`（`:18`）值改为：

前缀 + 原文逐字 + 尾巴，其中：

- 前缀（四项相同，81 字，不含文档名）：
  `【证据作废 2026-11-29：2026-11-14 服务器重装，旧机 101.42.94.107 窗口不可复现；本项退回 pending，须下次服务器窗重取】`
- 原文：从「服务器窗实弹（2026-11-11 ubuntu@101.42.94.107 PG16.14——docs/superpowers/full-stack-backup.md §5.2 六步全走）」到原文末尾，**一字不改**（这是全文件唯一一处该文件名）
- 尾巴（追加在末尾）：`【重取：原文 §5.2 六步；并留下 crontab -l 与 SHOW archive_mode】`

- [ ] **Step 3: `pg-sync-commit`（`:25`/`:26`）**

`status` → `"pending"`；前缀同上；原文逐字保留；尾巴：

`【重取：新机 SHOW synchronous_commit / fsync / full_page_writes / wal_level；恢复腿随 pitr 同一次服务器窗】`

- [ ] **Step 4: `minio-versioning`（`:33`/`:34`）**

`status` → `"pending"`；前缀同上；原文逐字保留；尾巴（**不写文件名、不写 §5.2**）：

`【重取：权威备份文档第 4 节三选一——对象级备份 / 异地复制 / 接受风险显式签字；本项不代答】`

- [ ] **Step 5: `restore-drill`（`:41`/`:42`）——插入，不是追加**

`status` → `"pending"`；前缀同上。

原文该处逐字为 `+**服务器形态复演（2026-11-11 服务器窗——基础设施面双轨实弹）**`。**作废句插在 `+` 与 `**服务器形态复演` 之间**（`+` 是前句「服务端重放零复活）」的收尾，**不要丢**）：

`+【以下服务器形态复演腿作废 2026-11-29：旧机窗口重装后不可复现；本地腿仍然有效，不构成本项 passed。重取=新机 PITR / pg_dump 双轨】**服务器形态复演（…`

作废句**不含「证据作废」四字**（它只否定 2026-11-11 那条服务器腿，重取时保留）。

- [ ] **Step 6: 校验 JSON 仍是 132 行、锚行未移位、三条硬约束**

用 Node（不要用 PowerShell 的 grep）：

```bash
node -e "
const fs=require('fs'), os=require('os'), path=require('path');
const raw=fs.readFileSync('scripts/production-charter.json','utf8');
const lines=raw.split('\n');
console.log('lines', lines.length, '(须 132)');
console.log(':3 是 charter 元数据行:', lines[2].includes('\"charter\"'));
console.log(':18 是 pitr evidence:', lines[17].includes('\"evidence\"'));
const c=JSON.parse(raw);
const FOUR=['pitr','pg-sync-commit','minio-versioning','restore-drill'];
for (const id of FOUR) {
  const it=c.items.find(i=>i.id===id);
  if (!it) throw new Error('missing '+id);
  if (it.status!=='pending') throw new Error(id+' status='+it.status);
  if (!it.evidence.includes('证据作废')) throw new Error(id+' 缺前缀');
}
const rd=c.items.find(i=>i.id==='restore-drill');
if (!rd.evidence.includes('drill-fault')) throw new Error('restore-drill 丢 drill-fault 子串');
if (!rd.evidence.includes('+【以下服务器形态复演腿作废')) throw new Error('restore-drill 插入点错：+ 被丢了');
const fsb=(raw.match(/full-stack-backup/g)||[]).length;
const run=(raw.match(/collab-ops-runbook/g)||[]).length;
console.log('full-stack-backup count:', fsb, '(须 1)');
console.log('collab-ops-runbook count:', run, '(须 1)');
if (fsb!==1||run!==1) throw new Error('文档名命中数变了');
console.log('four items OK');
"
```

预期：`lines 132`、两个 `true`、`1`/`1`、`four items OK`。

- [ ] **Step 7: CLI 必须红，且 why 顺序与 JSON 一致**

```bash
node scripts/check-production-charter.mjs; echo "exit=$?"
```

预期：`FAIL（tier=production）——未过项: pitr(pending), pg-sync-commit(pending), minio-versioning(pending), restore-drill(pending)——任一未过不得开放生产流量（spec 偏离 35）`、`exit=1`。

- [ ] **Step 8: 同笔重落 canonical，并确认 diff 形态**

```bash
node scripts/doc-gate.mjs --write-canonical
git diff docs/_meta/canonical.json
```

预期：diff **只**含 `docs/superpowers/full-stack-backup.md` 条目 `evidence[0].text` 的摘录变化（前 120 字里不再有 `full-stack-backup.md`——**这是预期**，不要为了让摘录看见文件名去缩短前缀）；`reset-collab.mjs:11` **仍是该条目第 2 条证据**。

**若出现别的文档条目变化 ⇒ 停下核对**（说明误加了别的文件名或 JSON 被重排）。

- [ ] **Step 9: 跑测试仍绿**

```bash
node --test scripts/deploy-guard.test.mjs 2>&1 | grep -E '^. (tests|pass|fail)'
```

预期：`tests 48` / `pass 48` / `fail 0`。真实文件断言此时仍绿（按档分叉公式：`production` 下 `open` 非空 ⇒ `fail`，与 `verdict` 一致）。

- [ ] **Step 10: commit C2（JSON 与 canonical 必须同一笔）**

```bash
git add scripts/production-charter.json docs/_meta/canonical.json
git commit -m "fix(charter): 四项旧机窗口证据作废退回 pending + canonical 同笔重落（C2）"
```

> 提交前若 pre-commit 因 doc-gate 变红，说明 Step 8 漏了——**补上再提交，不要 --no-verify**。

---

## Task C3: runbook §15 四处勘正 + 重取纪律

**Files:**
- Modify: `docs/superpowers/collab-ops-runbook.md:798/801/805/807` + §15 操作序

- [ ] **Step 1: 改 `:798`**

原文「13 项：id/requirement/owner/date/status/trigger/evidence 全字段——缺任一即「空挂」红」与 `CHARTER_REQUIRED_FIELDS`（五项）矛盾。改为：

```
**数据单一真源=`scripts/production-charter.json`**（13 项；空挂只认 `id`/`owner`/`date`/`requirement`/`status` 五个字段——`trigger`/`evidence` 可缺）。
```

（保留该行原有后半段——判据单源与发布自动化挂载两句照旧。）

- [ ] **Step 2: 改 `:801`**

`- \`dev-test\`（当前）：…` → 去掉「（当前）」；档位不写回 runbook，以 JSON 的 `trafficTier` 为准。

- [ ] **Step 3: 改 `:805`**

`pending`=生产流量开放前必过（未实施）→ 补为：

```
`pending`=生产流量开放前必过（**未实施，或已实施但证据环境失效须重取**）
```

- [ ] **Step 4: 删 `:807` 计数快照**

整段「项状态快照（…passed×1/pending×9/…）」替换为：

```
**项状态不复刻计数**：状态一律以 `scripts/production-charter.json` 为准，判据一律以 `decideCharter` 为准——本节不写计数快照（历史上两次与 JSON 漂移，本批即因该段不一致而清扫）。
```

- [ ] **Step 5: 在 §15 操作序四条之后加重取纪律**

```
**重取纪律（证据环境失效后退回 pending 的项）**：保留原文作历史段 → **去掉含「证据作废」的前缀** → 在原文后追加新服务器窗（证据文件路径 + 观察日晚于 2026-11-14）→ 再把 `status` 改回 `passed`。**只删前缀、仍用 2026-11-11 旧窗当通过理由，禁止。**（`restore-drill` 中间那句「以下服务器形态复演腿作废…」不含「证据作废」，重取时**保留**——它只否定 2026-11-11 的服务器腿。）永久测试不锁 `pending`，重取后无需改测试。
```

- [ ] **Step 6: 跑 doc-gate**

```bash
node scripts/doc-gate.mjs 2>&1 | head -3; echo "exit=$?"
```

预期：`PASS`、`exit=0`。§15 正文不是任何 canonical 证据（证据是 `:3` 注释与 `check-collab-health.test.mjs:273`），正常无漂移。**若出现 `[canonical-drift]`，把 canonical 并进这一笔，不要再拆一笔红的。**

- [ ] **Step 7: commit C3**

```bash
git add docs/superpowers/collab-ops-runbook.md docs/_meta/canonical.json
git commit -m "docs(runbook): §15 charter 勘正——空挂五字段/去当前档位/删计数快照/补重取纪律（C3）"
```

（若 Step 6 无漂移，`git add` canonical 是个 no-op，不会带入多余改动。）

---

## Task C4: 三档探针（Node 脚本，不用 bash 工具链）

**Files:**
- Create: `gate-evidence/charter-evidence-void.txt`（由 Node 脚本写出）

- [ ] **Step 1: 写探针脚本并执行（全程 Node ESM + 顶层 await，`fs.mkdtempSync`）**

把下面保存为 `/tmp/p` 同级不落仓的临时脚本不方便（PowerShell），**直接用 `--input-type=module` 内联**：

```bash
node --input-type=module -e "
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import { decideCharter } from './scripts/lib/gate-decision.mjs';

const ROOT = process.cwd();
const lines = [];
const log = (s) => { lines.push(s); console.log(s); };
const run = (cmd) => {
  try { return { out: cp.execSync(cmd, { encoding: 'utf8' }).trim(), code: 0 }; }
  catch (e) { return { out: ((e.stdout || '') + (e.stderr || '')).trim(), code: e.status }; }
};

log('=== charter evidence-void 三档探针（' + new Date().toISOString() + '，HEAD=' +
    cp.execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim() + '）===');
log('');

log('--- 档 1 红·新数据（当前仓库 CLI）---');
const d1 = run('node scripts/check-production-charter.mjs');
log(d1.out); log('exit=' + d1.code);
log('');

log('--- 档 2 绿·旧数据（8645cf66 的 charter → decideCharter）---');
const oldRaw = cp.execSync('git show 8645cf66:scripts/production-charter.json', { encoding: 'utf8' });
log('verdict=' + decideCharter(JSON.parse(oldRaw)).verdict);
log('');

log('--- 档 3 红·伪造修复（隔离副本 CLI）---');
const FOUR = ['pitr', 'pg-sync-commit', 'minio-versioning', 'restore-drill'];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'charter-void-'));
fs.mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
fs.copyFileSync('scripts/check-production-charter.mjs', path.join(dir, 'scripts', 'check-production-charter.mjs'));
fs.copyFileSync('scripts/lib/gate-decision.mjs', path.join(dir, 'scripts', 'lib', 'gate-decision.mjs'));
const forged = JSON.parse(fs.readFileSync('scripts/production-charter.json', 'utf8'));
for (const it of forged.items) if (FOUR.includes(it.id)) it.status = 'passed';
fs.writeFileSync(path.join(dir, 'scripts', 'production-charter.json'), JSON.stringify(forged, null, 2) + '\n');
const cliCopy = path.join(dir, 'scripts', 'check-production-charter.mjs');
const d3 = run('node \"' + cliCopy + '\"');
log(d3.out); log('exit=' + d3.code);
log('');

log('--- 档 4 负控·同一副本删掉检查块 ---');
const gdPath = path.join(dir, 'scripts', 'lib', 'gate-decision.mjs');
let gd = fs.readFileSync(gdPath, 'utf8');
const start = gd.indexOf('  // 证据作废项：状态只允许 pending');
const endMarker = '作废证据不得挂在已过状态上\` };';
const end = gd.indexOf(endMarker);
if (start < 0 || end < 0) throw new Error('副本里找不到检查块（C1 是否已合并？）');
gd = gd.slice(0, start) + gd.slice(end + endMarker.length);
fs.writeFileSync(gdPath, gd);
const d4 = run('node \"' + cliCopy + '\"');
log(d4.out); log('exit=' + d4.code);
log('');

log('期望：档1 exit=1 / 档2 pass / 档3 exit=1 含「证据作废项状态非法」/ 档4 exit=0');
if (d1.code !== 1) log('!!! 档 1 期望 exit 1');
if (d3.code !== 1 || !d3.out.includes('证据作废项状态非法')) log('!!! 档 3 期望 exit 1 + 证据作废项状态非法');
if (d4.code !== 0) log('!!! 档 4 期望 exit 0');

fs.writeFileSync('gate-evidence/charter-evidence-void.txt', lines.join('\n') + '\n');
fs.rmSync(dir, { recursive: true, force: true });
console.log('written gate-evidence/charter-evidence-void.txt');
"
```

预期输出要点：

- **档 1**：`FAIL` + `未过项: pitr(pending), pg-sync-commit(pending), minio-versioning(pending), restore-drill(pending)`、`exit=1`
- **档 2**：`verdict=pass`
- **档 3**：`FAIL` + `证据作废项状态非法（只允许 pending）: pitr(passed), …`、`exit=1`
- **档 4**：`PASS`、`exit=0`

**若档 3 报的是「未过项」而不是「证据作废项状态非法」** ⇒ 前缀被误删/插入点错，停下核对 C2。
**若档 4 不是 0** ⇒ 检查块未被真正移除（`endMarker` 没匹配上），停下核对，**不要 git checkout 仓库里的判据文件**。

- [ ] **Step 2: 人工复核证据文件**

```bash
node -e "console.log(require('fs').readFileSync('gate-evidence/charter-evidence-void.txt','utf8'))"
```

逐档核对四行结论都在。

- [ ] **Step 3: 确认新证据文件不触发 manifest 门**

```bash
node -e "
const { EVIDENCE_FILES } = await import('./scripts/check-gate-evidence.mjs');
" 2>/dev/null; node --input-type=module -e "
const m = await import('./scripts/check-gate-evidence.mjs').catch(()=>null);
console.log('EVIDENCE_FILES 是否含本批文件:', m ? m.EVIDENCE_FILES.some(f=>f.includes('charter-evidence-void')) : '(导出不可用，改看源码)');
"
```

预期：`false`（清单只有四件：`t30b-cutover-drill.txt`/`t31-fault-drill.txt`/`t33-load-benchmark.txt`/`registered-flakes.md`）。因此加本文件**不用改六份 manifest**。

- [ ] **Step 4: commit C4**

```bash
git add gate-evidence/charter-evidence-void.txt
git commit -m "test(charter): 三档探针证据——新数据红/旧数据绿/伪造修复红/删判据负控绿（C4）"
```

---

## Task C5: 全量出口验证（不产生新提交，只留档）

- [ ] **Step 1: 出口判据 1-8 逐条跑**

```bash
node -e "
const fs=require('fs'), os=require('os'), path=require('path'), cp=require('child_process');
const r=(cmd)=>{ try { return {out:cp.execSync(cmd,{encoding:'utf8'}).trim(), code:0}; } catch(e){ return {out:((e.stdout||'')+(e.stderr||'')).trim(), code:e.status}; } };

// 1. CLI 红且 why 只列四项
const cli=r('node scripts/check-production-charter.mjs');
console.log('[1] exit=' + cli.code + ' | ' + cli.out.split('\n')[0]);

// 2. 四 id 在档且 pending
const c=JSON.parse(fs.readFileSync('scripts/production-charter.json','utf8'));
const FOUR=['pitr','pg-sync-commit','minio-versioning','restore-drill'];
console.log('[2] ' + FOUR.map(id=>{const it=c.items.find(i=>i.id===id);return id+':'+(it?it.status:'MISSING');}).join(' '));

// 3. 两文档名各 1 次
const raw=fs.readFileSync('scripts/production-charter.json','utf8');
console.log('[3] full-stack-backup=' + (raw.match(/full-stack-backup/g)||[]).length +
            ' collab-ops-runbook=' + (raw.match(/collab-ops-runbook/g)||[]).length);

// 4. 其余九项字节不变
const keep=JSON.parse(fs.readFileSync(path.join(os.tmpdir(),'charter-keep9.json'),'utf8'));
const ids=keep.map(i=>i.id);
const nowKeep=c.items.filter(i=>ids.includes(i.id));
console.log('[4] 九项零改动=' + (JSON.stringify(nowKeep)===JSON.stringify(keep)));

// 5. 测试全绿
const t=r('node --test scripts/deploy-guard.test.mjs scripts/drill-fault.test.mjs');
console.log('[5] ' + (t.out.split('\n').filter(l=>/^. (tests|pass|fail)/.test(l)).join(' | ')));

// 6. doc-gate
const d=r('node scripts/doc-gate.mjs');
console.log('[6] exit=' + d.code + ' | ' + d.out.split('\n')[0]);

// 7. canonical 第 2 条仍是 reset-collab.mjs:11
const canon=JSON.parse(fs.readFileSync('docs/_meta/canonical.json','utf8'));
const fsb=canon.items.find(i=>i.path.endsWith('full-stack-backup.md'));
console.log('[7] backup 证据=' + fsb.evidence.map(e=>e.src.split('/').pop()+':'+e.line).join(' , '));

// 8. 证据文件四档齐
const ev=fs.readFileSync('gate-evidence/charter-evidence-void.txt','utf8');
console.log('[8] 四档标记齐=' + ['档 1 红','档 2 绿','档 3 红','档 4 负控'].every(s=>ev.includes(s)));
"
```

预期：`[1] exit=1`；`[2]` 四行全 `pending`；`[3] 1/1`；`[4] true`；`[5] tests 48 … fail 0`（drill-fault 另计）；`[6] exit=0 PASS`；`[7] production-charter.json:18 , reset-collab.mjs:11`；`[8] true`。

- [ ] **Step 2: 全量 verify**

```bash
pnpm verify 2>&1 | tail -20
```

预期：**36/36 PASS**（tier=full）。

- [ ] **Step 3: 工作树干净确认**

```bash
git status --short
```
预期：空（C1-C4 四笔已提交，C5 不产生新文件）。

---

## 回滚

`git revert` C1-C4 四笔。无迁移、无数据、无服务器动作。回滚后回到 `8645cf66` 的「四项 passed + 门禁 PASS」状态。

## 明确不做

- 不改 `deploy.sh`（尤其不把 charter 门补进 `api --rollback` 分支）。
- 不重跑服务器窗、不答 MinIO 三选一、不答 TD-8。
- 不动 Y7 / A3 / §10.3 / E33 / 总目录批次表。
- 不改 `full-stack-backup.md`（文首旧机地址是另一处漂移）。
- **不加状态枚举**：未知 status 在生产档被当已过是**另一条洞**，本批标记规则已经盖住「未知状态 + 标记」（非 pending 即 fail）；删掉标记再写未知状态不归本批管。**单独开一批**：生产档的 status 必须落在 `passed`/`waived`/`na`/`pending`/`armed`，其余 fail-closed。塞进本批会改冻结契约、还要改按档自洽公式，根因不同。
- 不碰 `check-gate-evidence` 六份 manifest。
- `replay-canary` / `doc-append-gap-alert` 维持 `passed`；`ha-decision` 是单机无 HA 的拓扑裁定，不随 PITR 退回。
