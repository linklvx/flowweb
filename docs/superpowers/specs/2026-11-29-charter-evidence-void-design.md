<!-- doc-status: draft | created: 2026-11-29 | v4 按用户 2026-11-30 执行合同收口（三处执行步骤：提交边界每笔过 doc-gate / 负控只动隔离副本 / 探针改 Node ESM；另两处收紧：合成用例循环加 beta、先导出常量看断言红）；基线 HEAD=8645cf66，四项仍 passed；JSON 不动 -->
# charter 证据作废批（发布门账本修正）设计 spec v4

> 范围：`scripts/production-charter.json` 中四项以 2026-11-11 旧机服务器窗为证据锚的项退出 `passed`（→`pending`），`trafficTier` 维持 `production`，`decideCharter` 增「作废标记 ⇒ 只允许 pending」一条判据。**不改运行时、不改 `deploy.sh`、不改备份文档、不重跑服务器窗、不碰 Y7/A3/§10.3/E33。**
> 依据：用户 2026-11-29 裁定（§2）+ 2026-11-29 基线实测（§1）+ v1 三条必修（§0.1）。

## §0 立项纪律核对（v8.3 十一条）

| # | 条 | 本批落法 |
|---|---|---|
| 1 | 基线快照表 | §1 行号/符号为 2026-11-29 实测（HEAD=`8645cf66`） |
| 2 | 删除类五行 census | 无删除任务；唯一「删除」是 runbook :807 计数快照，census 见 §3.7 |
| 3 | 出口判据+回滚+冻结契约 | §6 |
| 4 | 禁垫片 | 不新增状态、不加兼容分支、不保留双源 |
| 5 | 门禁先红 | **本批出口态即红**；三档证伪见 §6.2、负控见 §6.6 |
| 6 | RPO/RTO+观测面+CI 载体 | §7 单独作答（含被否决的 RPO 句） |
| 7 | 门禁载体声明 | `deploy.sh:86` preflight（唯一载体，不在 CI）；阻塞 `full`/`api` |
| 8 | 运行面三件套 | 不改进程定义/内存上限/关停时长（N/A） |
| 9 | 无预算同步工作 | N/A（不进事件循环） |
| 10 | 探针前置+失败分支推演 | §6.2 三档探针；§6.6 负控；§3.6 失败分支表 |
| 11 | 修改类冲击面清点 | §3.7 |

### 0.1 v1 的三条必修（用户 2026-11-29 裁定，本文已收口）

| # | v1 原文缺陷 | 本版收口 | 若不修的咬人面 |
|---|---|---|---|
| 1 | 作废标记只在 `deploy-guard.test.mjs` 里禁止 `passed` | 规则进 `decideCharter`：标记在则状态只允许 `pending`，**任何档**、`passed`/`waived`/`na`/`armed` 一律 fail | 改 `waived`（带 evidence）或 `na` 并留旧窗正文，生产档今天放行，`verify` 仍绿 |
| 2 | 四项尾巴都写备份文档名 | 文件名只留 `pitr` 原文里已有的那一次；其余三项用节号或项 id | doc-gate 只取前 3 条命中，多出的文件名会把 `reset-collab.mjs:11` 挤出 canonical |
| 3 | 纪律 6 宣告了一条与权威文档矛盾的机损 RPO 句 | 删除该断言；本批**不宣告任何现存恢复点**（§7 只留被否决记录） | 用一条新的假保护换掉旧的 `passed` |

## §1 事实基线（2026-11-29 实测）

**数据与判据**

| 锚 | 事实 |
|---|---|
| `scripts/production-charter.json:4` | `"trafficTier": "production"` |
| `scripts/production-charter.json:13/17/18` | `pitr` / `passed` / evidence 含 `docs/superpowers/full-stack-backup.md §5.2`（全文唯一一处该文件名） |
| `:21/25/26` | `pg-sync-commit` / `passed` / 2026-11-11 SHOW + PITR 恢复实证 |
| `:29/33/34` | `minio-versioning` / `passed` / 2026-11-11 生产桶 `flowai` 版本化实证 |
| `:37/41/42` | `restore-drill` / `passed` / 本地 T31（含 `drill-fault` 子串）+ 服务器复演 |
| `scripts/lib/gate-decision.mjs:40-41` | `CHARTER_TIERS`、`CHARTER_REQUIRED_FIELDS`（五个字段，**不含 evidence**） |
| `:44-58` | `decideCharter`：未过集合 = `pending` ∨ `armed`；production 档另查 `waived` 缺 evidence；**其他状态值一律视为已过** |
| `scripts/check-production-charter.mjs:21` | `process.exit(v.verdict === 'pass' ? 0 : 1)` |
| `deploy.sh:68-86` | charter 门在收据复用 `if/elif/else` **之外**（:86）——同 SHA 复用收据仍跑；`--skip-preflight` 才跳（:70-71 打印「本次部署不构成判据」） |
| `deploy.sh:286-288` | 仅 `full`/`api` 调 `preflight`；`web` 不调 |

**实测：判据对四种「伪造修复」的回答（本批的存在理由）**

| 输入（单机能跑，`decideCharter` 直调） | production | dev-test |
|---|---|---|
| `passed` + 作废标记 | **pass** | pass |
| `waived` + 作废标记 + 有 evidence | **pass** | pass |
| `na` + 作废标记 | **pass** | pass |
| `armed` + 作废标记 | fail | pass |
| `pending` + 作废标记 | fail | pass |
| 未知状态值（如 `expired`）无标记 | **pass**（既有洞，批外登记） | pass |

**CLI 层同样成立**（隔离副本实跑，`check-production-charter.mjs` 按自身路径找 `../production-charter.json`）：四项改回 `passed` 且正文保留标记 ⇒ `PASS（tier=production）`、`exit 0`。**所以 v1 那条只放测试的规则拦不住它。**

**doc-gate 的 canonical 截取机制**（`scripts/doc-gate.mjs`）

- `:127-129` 代码域按 `apps`/`packages`/`scripts`/`.github` 收集后 `sort()`——`scripts/production-charter.json` 排在 `scripts/reset-collab.mjs` 之前；
- `:167` 单文档最多收 5 条命中，`:218` 取 `slice(0, 3)`；
- 现状 `docs/_meta/canonical.json`：`full-stack-backup.md` 的 C1 证据**只有 2 条** = `[production-charter.json:18, reset-collab.mjs:11]`；`collab-ops-runbook.md` = `[check-collab-health.test.mjs:273, check-production-charter.mjs:3, production-charter.json:3]`。
- ⇒ **精确口径**：在 charter 里再出现 1 次备份文档名，会把 `reset-collab.mjs:11` 推到**第 3 条**，`slice(0,3)` 仍留得住；要把它挤掉需要**第 3 次更早的命中**（即 charter 内共 3 次）。前缀只改变 `:18` 摘录的前 120 字，**不增加命中数**。尽管如此，出口仍按最严形态钉死：两个 `grep -c` 都等于 1，尾巴里不写这两个名字。

**历史链（只读）**：`df2b16ce` 四项翻 `passed` → `aa182516` 改档（2026-11-11 用户指令）→ `73218949` 本文件最后一次改动（2026-11-13，早于 11-14 重装）。

**权威口径（不改）**：`docs/superpowers/full-stack-backup.md:55-57`「**PITR 未启用**——2026-11-14 重装清零；重开条件=下次服务器窗跑完 §5.2 并留 `crontab -l`/`SHOW archive_mode` 证据文件」。文首 `101.42.94.107` 是另一处漂移，**不混进本批**。

## §2 用户裁定（2026-11-29）

1. **四项退回 `pending`**；`trafficTier` 维持 `production`；**不新增状态**；**不重跑服务器窗**。
2. 原文证据**整段保留**；统一前缀 + 按项重取尾巴；尾巴**不得出现** `full-stack-backup` / `collab-ops-runbook` 这两个会被 doc-gate 当引用的名字。
3. 作废标记**进 `decideCharter`**，不只放测试；返回形状仍 `{verdict, why}`，不改字段集、不加状态枚举。
4. 真实文件测试改**自洽断言**，不断言当前整体 pass 或 fail；**不把 `pending` 焊进测试**；永久断言四个 id 仍在档。
5. runbook §15 三处：删计数快照、去「`dev-test`（当前）」、`pending` 补「证据环境失效须重取」；**不把当前档位写回 runbook**。
6. 本批不改 `deploy.sh`、不答 MinIO 三选一、不答 TD-8、不动 Y7 / A3 / §10.3 / E33、不改 `full-stack-backup.md` 一行。
7. 未知 status 在生产档放行是**既有洞，单独开批**，本批不修。

## §3 设计

### 3.1 状态一律 `pending`（`expired` 不成立）

现有 `decideCharter` 的未过集合只有 `pending` 与 `armed`；任何其他状态值在生产档都被当已过（§1 实测，`expired` 会 **pass**）。因此新增 `expired` 不但要改判据与四处测试，还会在改漏时形成「新增状态=放行」的反向洞。**四项统一 `pending`。**

`pending` + 非空 evidence 有先例：`git show 58efba47:scripts/production-charter.json` 八项 pending 均带 evidence 串。

### 3.2 作废标记进判据单源

**常量**（`scripts/lib/gate-decision.mjs` 导出，供判据、测试、runbook 引用）：

```js
export const CHARTER_VOID_MARKER = '证据作废';
```

**插入点固定**：`gate-decision.mjs` 空挂返回（现 `:48-51`）之后、`const open`（现 `:52`）之前，即**第 51 行与第 52 行之间**。

> **不得**放到 `:53` 的 `if (tier !== 'production')` 提前返回**之后**——那样 `dev-test` 上的伪造修复仍会放行，v1 的洞原样保留。

**规则**：

```js
const forged = items.filter(
  (it) => typeof it?.evidence === 'string'
    && it.evidence.includes(CHARTER_VOID_MARKER)
    && it.status !== 'pending',
);
if (forged.length) {
  return { verdict: 'fail', why: `证据作废项状态非法（只允许 pending）: ${forged.map((it) => `${it.id}(${it.status})`).join(', ')}——作废证据不得挂在已过状态上` };
}
```

**行为矩阵**（改后，逐格 = 测试用例）

| status + 标记 | production | dev-test / beta |
|---|---|---|
| `passed` | fail | **fail** |
| `waived`（有 evidence） | fail | **fail** |
| `na` | fail | **fail** |
| `armed` | fail | **fail** |
| `pending` | fail（未过项） | **pass**（诚实登记） |
| 无标记的任意状态 | 现状不变 | 现状不变 |

**TDD 顺序不可颠倒**：先只导出 `CHARTER_VOID_MARKER`（不加检查块），跑合成用例，必须看到 **`passed` + 标记仍返回 `pass`** 这一条断言红。若此时只看到 `import` 加载错误，那证明不了断言写对——补上导出、重跑、看到断言级红之后，才放检查块。缺导出的模块错误与「规则没执法」是两种红，不能混。

**约束**：不改 `CHARTER_REQUIRED_FIELDS`（不加 evidence，否则 pending 无证据项会被判空挂）；不改 `CHARTER_TIERS`；不改函数签名与返回形状；不改 CLI。

**`:54` 的「单机机损 RPO=PG 批延迟」保留**——那是协作 spool 的**活写口径**（进了 spool 还不等于已落 PG），与本批要删的「把 cutover ② pre-migrate dump 写成现存恢复点」是两句话，不是一句。本批只删后者（§7）。

### 3.3 evidence 文案：统一前缀 + 四项尾巴

**统一前缀**（四项相同，不含任何文档名）：

```
【证据作废 2026-11-29：2026-11-14 服务器重装，旧机 101.42.94.107 窗口不可复现；本项退回 pending，须下次服务器窗重取】
```

**排列**：前缀 + 原文整段（原文逐字保留，一字不改）+ 尾巴。`restore-drill` 例外：分界线插在原文「服务器形态复演」之前，见下表。

| 项 | 状态 | 尾巴（追加在末尾，除 restore-drill 为插入） | 原文必须保留 |
|---|---|---|---|
| `pitr` | `pending` | 原文 §5.2 六步；并留下 `crontab -l` 与 `SHOW archive_mode` | `docs/superpowers/full-stack-backup.md`（**全文件唯一一处**，原文已有，不新增） |
| `pg-sync-commit` | `pending` | 新机 `SHOW synchronous_commit`/`fsync`/`full_page_writes`/`wal_level`；恢复腿随 pitr 同窗 | 原文；单机「本地提交」决策留在 `ha-decision`（不动） |
| `minio-versioning` | `pending` | 权威备份文档第 4 节三选一（不代答） | 原文；**尾巴不写文件名、不写 §5.2** |
| `restore-drill` | `pending` | **插入**在「服务器形态复演」之前：`【以下服务器形态复演腿作废 2026-11-29：旧机窗口重装后不可复现；本地腿仍然有效，不构成本项 passed。重取=新机 PITR / pg_dump 双轨】` | `drill-fault` 子串原文（`drill-fault.test.mjs:86` 依赖） |

**`restore-drill` 的插入点逐字**：原文该处为 `+**服务器形态复演（2026-11-11 服务器窗——基础设施面双轨实弹）**`（`+` 是前一句「服务端重放零复活）」的收尾）。作废句插在 **`+` 与 `**服务器形态复演`** 之间，即 `+【以下…】**服务器形态复演（…`。**不要丢掉 `+`**。

该作废句**不含「证据作废」四字**——它只否定 2026-11-11 的那条服务器腿，不是本项前缀。重取时它**保留**（§3.5 重取纪律）。

**doc-gate 不变式**：改后 `scripts/production-charter.json` 内 `full-stack-backup` 出现次数仍为 **1**、`collab-ops-runbook` 仍为 **1**（现测各 1；后者在 `:3` 元数据串，是 canonical item[1] 的 C1 证据之一，**不动**）。即：本批不得**新增**任何这两个名字。

**JSON 必须保持现有单行写法**：`production-charter.json` 是 132 行、每个 item 的 `evidence` 独占一行（`pitr` 在 `:18`、`restore-drill` 在 `:42`）。**重新排版（pretty-print 成多行对象）会把后续行号顶掉**，canonical 会出现原稿没预料的条目。本轮只做行内字符串替换。

**预期 diff 形态（精确）**：81 字前缀（`【证据作废 2026-11-29：2026-11-14 服务器重装，旧机 101.42.94.107 窗口不可复现；本项退回 pending，须下次服务器窗重取】`，实测 81 字符）把 `:18` 行摘录的前 120 字推到「服务器窗实弹（2026-11-11 ubuntu@101.42.94.107」——**重落后的摘录里不再含 `full-stack-backup.md`**，这是**预期**，不要为了让摘录仍看见文件名而缩短前缀。`reset-collab.mjs:11` 仍是该条目的第 2 条证据。

⇒ `--write-canonical` 后 diff 应只含：`full-stack-backup.md` 条目的 evidence[0].text 摘录变化；**`reset-collab.mjs:11` 仍在第 2 位**。这两条是 §6 出口判据。

### 3.4 测试：合成用例锁两档，真实文件按档分叉

**(a) 合成用例**（`scripts/deploy-guard.test.mjs`）——五个带标记的 status **每个都断言 production、dev-test、beta 三档**（v1 的洞是只测生产档时 `dev-test` 仍放行；行为矩阵是三档，循环必须覆盖三档）。夹具里的标记一律用导出常量 `CHARTER_VOID_MARKER`，**不在测试里抄第二份四字**。

| status | evidence | production | dev-test / beta |
|---|---|---|---|
| `passed` | 含标记 | fail | **fail** |
| `waived` | 含标记（必须非空——否则测到的是「豁免缺证据」而非标记规则） | fail | **fail** |
| `na` | 含标记 | fail | **fail** |
| `armed` | 含标记 | fail | **fail** |
| `pending` | 含标记 | fail（未过项） | **pass** |

**无标记的行为不重写**——现有 T29 用例原样保留。合成用例不读真实文件，因此四项将来合法重取、标记消失后规则仍被钉住，不会退化成空扫描。

**(b) 真实文件测试**（替换现 `:125-131` 的「必须 pass」）——**先过与档位无关的三条，再按档分叉**：

0. 与档无关：`items.length === 13`；每项 `id/owner/date/requirement/status` 齐全；四个 id（`pitr`/`pg-sync-commit`/`minio-versioning`/`restore-drill`）**仍在档**（只查存在，**不锁状态**）。
1. `production`：`verdict === 'fail'` **当且仅当** `open`、`bareWaived`、`forged` 至少一个非空。
2. `dev-test` / `beta`：`verdict === 'fail'` **当且仅当** `forged` 非空。
3. 其他档（含未知）：`verdict === 'fail'`。

其中 `open` = `status∈{pending,armed}` 的 id；`bareWaived` = `waived` 且 evidence 为空（`!it.evidence`）；`forged` = evidence 为字符串、含 `CHARTER_VOID_MARKER`、且 `status !== 'pending'`。**不读 `why` 文本，不断言任何具体 status 值。**

> **合取必须按档分叉**：v2 原稿把「`fail` ⟺ open ∨ bareWaived ∨ forged」写成永久断言，只在 `production` 成立；`dev-test`/`beta` 在 `pending` 非空时仍 `pass`。照原稿写，将来合法把档位改回 `dev-test` 时测试会红，就会有人改判据去迎合测试。

⇒ 这套断言**在改数据之前就是绿的**，它证明不了账本已经退回 `pending`——账本移动只由 §6.1 出口判据 1、2 证明。服务器窗重取后（标记消失、状态回 `passed`）也自然仍绿。

**(c) `scripts/drill-fault.test.mjs:82-87` 不改**，验证改后仍绿。

### 3.5 runbook §15 三处

| 行 | 现状 | 改法 |
|---|---|---|
| `:798` | 「13 项：id/…/status/trigger/evidence 全字段——缺任一即「空挂」红」——与 `CHARTER_REQUIRED_FIELDS`（五项）**矛盾** | 改为：13 项仍在；**空挂只认 `id/owner/date/requirement/status`**；`trigger`/`evidence` 可缺。**不把该常量导出**（runbook 仍写死五字段名，不做单源引用） |
| `:801` | “`dev-test`（当前）……” | 去掉“（当前）”——该标记早与 JSON 矛盾 |
| `:805` | “`pending`=生产流量开放前必过（未实施）” | 补“**（未实施，或已实施但证据环境失效须重取）**” |
| `:807` | 整段计数快照（`passed×1`/`pending×9`/…，已漂移两次） | **删除**，替换为一句：本节不复刻计数，状态一律以 JSON 为准；判据单源=`decideCharter` |

**重取人读纪律**（追加在 §15 操作序内，不新开节）：证据环境失效后退回 `pending` 的项，重取 = 保留原文作历史段 → **去掉含「证据作废」的前缀** → 在原文后追加新服务器窗（证据文件路径 + 观察日晚于 2026-11-14）→ 再把 `status` 改回 `passed`。**只删前缀、仍用 2026-11-11 旧窗当通过理由，禁止**。永久测试不锁 `pending`，故重取后无需改测试。

**`restore-drill` 的中间句在重取时保留**：那条「以下服务器形态复演腿作废…不构成本项 passed」**不含「证据作废」四字**，所以「去掉含证据作废的前缀」不会误删它。它只否定 2026-11-11 的服务器腿；新窗证据追加后，它仍如实描述历史。**实现时不要把它写成含「证据作废」的句子**，否则重取纪律会连带删掉它。

不新增 §15 之外内容；§6/§13/§16 零改动。

### 3.6 失败分支推演（纪律 10）

| 分支 | 行为 |
|---|---|
| ① 依赖缺失/拼错 | 四个 id 中任一被删/拼错 ⇒ §3.4(b)-0 第 3 条红（id 在档断言）。**永久盲区只剩一种**：删掉前缀、把 status 改回 `passed`、正文仍是 2026-11-11 旧窗——机器分不出这种编辑和一次真重取（原文必须整段保留）。**接受该残余，不加第二字段去堵。** |
| ② 异常态（某项改回 `passed`/`waived`/`na`/`armed` 但正文仍有标记） | §3.2 判据在**所有档**fail，CLI 自身 exit 1（不是单测红） |
| ③ 判据不可达（恒 fail） | §6.2 绿档：旧数据必须 pass |
| ④ 标记误伤（未来合法项正文出现「证据作废」四字） | 四字是强语义词，规则方向 fail-closed（要求状态为 `pending`），可接受；不使用更宽泛的词 |
| ⑤ `--skip-preflight` / `deploy.sh web` / `api --rollback` | 三条既有显式绕行，见 §6.7 冻结表，**本批不改** |
| ⑥ evidence 缺字段或非字符串 | `typeof === 'string'` 守卫跳过标记检查。**空挂检查只认 `id/owner/date/requirement/status` 五项，不含 evidence**——所以「无 evidence 的 pending」不会被判空挂（§3.5 同批勘正 runbook :798 的错误表述） |

### 3.7 修改类冲击面清点（纪律 11）

| 文件 | 改动 | 消费点（grep 实测） | 处置 |
|---|---|---|---|
| `scripts/production-charter.json` | 4 项 `status`+`evidence`；其余 9 项与元字段零改 | `check-production-charter.mjs:14`；`deploy-guard.test.mjs:127`；`drill-fault.test.mjs:83`；`canonical.json` item[1]/[3] | 测试同批改；drill-fault 保持绿；canonical 重落 |
| `scripts/lib/gate-decision.mjs` | 新增导出常量 + 一条检查块 | `check-production-charter.mjs`、`deploy-guard.test.mjs`、`drill-fault.test.mjs` | 签名/返回形状不变 |
| `scripts/deploy-guard.test.mjs` | 1 个 test 体改写 + 6 条合成用例 | verify 链 `scripts-node-test`（`verify-manifest.mjs:83`） | 全池跑 |
| `docs/superpowers/collab-ops-runbook.md` | :801/:805/:807 | `check-production-charter.mjs:3`（只引 §15 节号，不断言正文）；`canonical.json` item[1] 证据均非本节正文 | 只改三行 |
| `docs/_meta/canonical.json` | `doc-gate --write-canonical` 生成 | doc-gate 自身 | 显式重落 + review diff |
| `deploy.sh` / `full-stack-backup.md` / `drill-fault.test.mjs` / 其余 9 项 | **零改动** | — | 冻结 |

## §4 四项待定：已按仓库收口（不再待确认）

| 选择 | 收口 | 依据 |
|---|---|---|
| 4.1 状态名 | `pending` | 新增 `expired` 在现有判据里会被当成已过（open 集合只有 `pending`/`armed`） |
| 4.2 标记 | 进 `decideCharter`；合成用例钉死 | 只放测试拦不住 CLI（§1 实测 exit 0） |
| 4.3 真实数据测试 | 自洽断言 + 四 id 永久在档；不焊 `pending` | 重取后自然变绿，不形成反向棘轮 |
| 4.4 两条绕行 | 登记即通过，本批不改 | `web` 不走 preflight；`--skip-preflight` 已打印「不构成判据」 |

## §5 本批明确不做（含批外登记）

- 不重跑服务器窗；不改 `trafficTier`；不把任何项改 `waived`/`na`；不代答 MinIO 三选一；不答 TD-8。
- 不改 `full-stack-backup.md` 任何一行（**文首旧机地址是另一处漂移，另批**）。
- 不加状态枚举；**未知 status 在生产档被当已过=既有洞，单独开批**（本批只登记）。
- 不动 Y7（继续「裸机部署拓扑定案之后另立」）、A3、§10.3 三件、E33、总目录批次表。
- 不碰 `check-gate-evidence` 六份 manifest 漂移（发布门，Y7 走到发布才必做）。
- `replay-canary` 的服务器 crontab 安装、`doc-append-gap-alert` 的短信真网实弹：代码腿已过，**运维腿另记**，不随本批作废。
- 登记不动：runbook `:798` 的「trigger/evidence 缺一即空挂」与 `CHARTER_REQUIRED_FIELDS`（五项）不符——该行在 §3.5 **同批勘正**；`trigger`/`evidence` 仍可缺，**不把常量导出成单源引用**。
- 本批无迁移、无用户数据、无第二套账本；Yjs 文档模型与个人/团队分叉碰不到。

## §6 出口判据、三档探针与回滚

### 6.1 出口判据（plan 阶段转任务）

1. `node scripts/check-production-charter.mjs` ⇒ `exit 1`，`why` 为未过项列表且**只含** `pitr(pending)`、`pg-sync-commit(pending)`、`minio-versioning(pending)`、`restore-drill(pending)`，**顺序与 JSON 中四项的先后一致**。
2. 四 id 逐一在档、`status === 'pending'`（防 §3.6① 拼写盲区）。**账本移动只由本条与第 1 条证明**——§3.4(b) 的分档断言在改数据前就是绿的，不构成证据。
3. `grep -c 'full-stack-backup' scripts/production-charter.json` = **1**；`grep -c 'collab-ops-runbook'` = **1**（两者与基线相同，即本批零新增）。
4. 其余九项 `status` 与 `evidence` 与基线字节相同。
5. `node --test scripts/deploy-guard.test.mjs scripts/drill-fault.test.mjs` 全绿。
6. `node scripts/doc-gate.mjs` 绿；`--write-canonical` 后 diff 仅含备份文档条目摘录变化，`reset-collab.mjs:11` 仍在第 2 位。
7. `pnpm verify` **36/36**（tier=full）。
8. 三档探针输出落 `gate-evidence/charter-evidence-void.txt`。

### 6.2 三档探针（纪律 5 的反转形态）

| 档 | 输入 | 期望 |
|---|---|---|
| 红·新数据 | 改后 charter 走 CLI | `exit 1`，why 只列四项，均 `pending` |
| 绿·旧数据 | `git show 8645cf66:scripts/production-charter.json` → `decideCharter` | `pass`（红来自数据，不是判据坏了） |
| 红·伪造修复 | 四项改回 `passed`、正文保留标记 → **CLI** | **CLI 自身 `exit 1`**，why 报「证据作废项状态非法」 |

第三档用隔离副本（CLI 按自身路径解析 `../production-charter.json`，可原样搬 `scripts/` 三件到临时目录跑），**不得只跑单测**。

### 6.3 提交边界（每笔都要过 doc-gate）

`production-charter.json:18` 的前 120 字一变，`docs/_meta/canonical.json` 里 `full-stack-backup.md` 的第一条摘录就变 ⇒ **pre-commit（fast 静态档 12 步，第 1 步 doc-gate）与 `pnpm verify` 第 1 步都会红**。所以改 JSON 的那一笔必须**同笔**带上 `--write-canonical` 的产物。`scripts-node-test` 不在 pre-commit 的 12 步内，所以「真实 charter 必须 pass」那条旧断言不会在钩子里拦——它只会在全量 verify 红，直到换断言。

**四笔提交，每笔的树都自证绿**：

| 提交 | 内容 | 提交时的工作树 | 绿的理由 |
|---|---|---|---|
| **C1** | `gate-decision.mjs`（常量+检查块）、`deploy-guard.test.mjs`（3 条合成用例 + 真实文件断言换按档分叉） | 四项仍 `passed`，canonical 不动 | 合成用例绿；新按档断言在改数据前就是绿的（`production` 下 open 空 ⇒ pass）；48 例 |
| **C2** | 四项 `status`+`evidence`，**同笔** `doc-gate --write-canonical` | CLI `exit 1`、why 只列四项 `pending`；测试仍绿；canonical diff 只有备份文档摘录 | 改数据与 canonical 重落原子；任何一半单独提交都会红 |
| **C3** | runbook §15（`:798`/`:801`/`:805`/`:807` + 重取纪律） | 若出现 `[canonical-drift]`，把 canonical 并进这一笔，**不要再拆一笔红的** | §15 正文非任何 canonical 证据，正常应无漂移 |
| **C4** | `gate-evidence/charter-evidence-void.txt` | 三档探针跑完再提交 | 新文件不在 `EVIDENCE_FILES` 四件冻结清单（`check-gate-evidence.mjs:28-33`），加它不用改六份 manifest |

**「改数据之后、换断言之前」那次旧测试变红只在工作区观察，不提交。** C1 已经把断言换成新的，所以这个中间态不存在于任何一笔提交里。

### 6.4 回滚

`git revert` 本批三文件提交即可：无迁移、无数据变更、无服务器动作。回滚后回到「四项 passed + 门禁 PASS」即当前（错误）状态。

### 6.5 冻结契约

`decideCharter` 签名与返回形状、charter item 字段集、`CHARTER_TIERS`、`CHARTER_REQUIRED_FIELDS`（五项，**不加 evidence**）、`deploy.sh` preflight 调用点、四项 `id`/`requirement`/`owner`/`date`、`full-stack-backup.md` 全文、`drill-fault.test.mjs`。

### 6.6 三档之外的负控（纪律 5「假门禁先修真」）

**负控只动临时副本，不动仓库里的判据文件，也不在工作区留改了一半的检查块。**

- **正向（副本）**：四项改回 `passed`、正文保留标记 ⇒ 副本 CLI 必须 `exit 1` 且 `why` 含「证据作废项状态非法」。
- **负向（同一副本）**：再从**副本**的 `gate-decision.mjs` 删掉该检查块 ⇒ 同一份副本必须回到 `exit 0`。
- 把 `status !== 'pending'` 误写成 `status === 'passed'` ⇒ 合成用例中 `waived`/`na`/`armed` 三格必红（这条在仓库里做，做完还原）。

> **为什么不能「注释掉仓库里的检查块再跑 CLI」**：四项已是 `pending` 之后，即使判据坏了，`check-production-charter` 仍会因**未过项**返回 `exit 1`。照那个做法会误判成「判据没在执法」，进而去改不该改的分支。**负控的对象必须是「四项 passed + 标记」的副本**，这样唯一的红因就是标记规则。

### 6.7 第三条绕行：`api --rollback`（登记即通过，代码不动）

`deploy.sh:288` 的 `api --rollback` 整段跳过 `preflight`，charter 门一并跳过。**事故回滚必须还能走**——本批不把回滚补进 charter 门。三条绕行并列登记：

| 绕行 | 位置 | 处置 |
|---|---|---|
| `web` 模式不调 `preflight` | `deploy.sh:287` | 不改（web 面无 DB 动作） |
| `--skip-preflight` | `deploy.sh:70-71` 打印「本次部署不构成判据」 | 不改（既有显式声明） |
| `api --rollback` | `deploy.sh:288` | **不改**（事故路径必须可达） |

**实现时禁止**把 charter 门补进回滚分支。

## §7 纪律 6 作答：RPO/RTO、观测面、CI 载体

**运行时影响：无。** 本批不改进程定义、内存上限、关停时长、数据库、迁移、任何请求路径。

**RPO/RTO 诚实口径：本批不宣告任何现存恢复点。** PITR 与 daily crontab 已随 2026-11-14 重装清零（权威文档 §5「当前状态」句）；本批不改 `full-stack-backup.md`、不启用 PITR、不重建 crontab。因此本批之后，账本状态与真实保护水平一致：**没有 PITR、没有离机备份、MinIO 无备份**，发布门停在 charter 关。

**被否决的断言（留档，防止回流）**：「机损 RPO = 最近一次 pre-migrate dump（保留 5 份）之后的写入」**不采用**——pre-migrate dump 只在 `deploy.sh` cutover ② 产生，而本批正是要让 `full`/`api` 停在 charter 门；把它写成保护等于用一条新的假断言替换旧的 `passed`。该句不得进入 evidence、runbook 或任何证据文件。

**观测面：无新增。** 本批不改指标、日志、告警阈值。

**CI 载体：** `pnpm verify` 的 `scripts-node-test` 步（含 `deploy-guard.test.mjs`、`drill-fault.test.mjs`）。**发布门本身不在 CI**，只在 `deploy.sh:86` preflight；`web` 模式不触发（§5 登记）。
