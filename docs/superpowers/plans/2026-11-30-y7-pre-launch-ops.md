# Y7 上线前运维批 Implementation Plan（v6）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让这台 4C / 3659MB 单机在「误删、坏迁移、误 DROP、磁盘还在」的前提下可按 PITR 恢复，并把门禁、内存口径、备份观测改成这台机器的事实。

**Architecture:** 仓库侧先落地可测的机器判据（`nice` 反向断言、`decideGateEvidence` 分档、`deploy.sh --bits-only`、`clear-bull-prefix.mjs`、四条巡检 finding、两个备份脚本、PITR drop-in），再跑服务器窗口。事故工序是**十二步单向流程**，两道闸（`historyId` 段头 + `restore.lock` 时间戳）在工序里接死；事故工序实弹预演分 A–D 四段取证（spec §14 第 11 步）。

**Tech Stack:** Bash 5 / Node 22（`node:test`、`node:url`、`ioredis` 经 `createRequire` 锚 `apps/api`）/ PostgreSQL 16.15 / pg_basebackup / redis-cli 语义由脚本自实现 / systemd。

**Spec:** `docs/superpowers/specs/2026-11-30-y7-pre-launch-ops-design.md`（**v12**）。**任务正文与 spec 正文同一句，不用头注裁决冲突**——每个任务抄写对应节时逐句核对，发现不一致改本任务正文，不靠引用节号选边。

**基线:** master 上 spec v12 的文档提交；生产码与 `daacbb9e` 相同。file:line 为 `daacbb9e` 实测。

**执行顺序:** T1 → T11 → T13（服务器窗口）→ T12。T12 的测试依赖窗口证据，**窗口完成前不得写进 `deploy-sh-pgrestore.test.mjs`**（否则 verify 必红，挡住 T13）。T12 的测试、四项 `passed` 与两份证据文件同一次提交。

## Global Constraints

- **TDD**：每个任务先写红测、跑红、再实现、跑绿、提交。**红相必须由实现前真实运行产出**，不许先写实现再补测试。
- **`pnpm verify` 不连真实数据库**：新增测试只用纯函数注入 / 临时目录 / 文本锚 / `bash -n`。
- **不动协作协议**：`apps/api/src/modules/collab/*` 零改动；`instances: 1` 不动；个人/团队分叉不动；`deploy.sh` 现有 pm2 调用行不动。
- **不新增 `--tier` 参数**；门禁分档只读 `scripts/production-charter.json` 的 `trafficTier`，档位常量直接用 `gate-decision.mjs` 已有的 `CHARTER_TIERS`（**不另抄数组**）。
- **新测试文件必须同时登记进 `scripts/verify-manifest.mjs` 的 `scripts-node-test` 列举**（`verify-chain.test.mjs` ⑥ 会对比磁盘集合）。
- **默认值落使用点**：Dump/base 脚本的 `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER` 用 `${VAR:-默认}`，不引入新 env 键到 `env.ts`。
- **`scripts/clear-bull-prefix.mjs` 整个文件（源码、注释、字符串）不得出现 `flushdb`/`flushall` 两词**（测试整文件匹配——注释写「禁止整库清空」）；禁把口令写进命令行、日志或 shell 历史。
- **所有新增 shell 脚本以 `set -euo pipefail` 开头**，并通过 `bash -n`。
- **文档面不出现「证据作废」四字**（`decideCharter` 整段 `includes` 检查）；charter evidence 整段换新。
- **TypeScript strict**；本批不新增 TS 生产代码。

## Review Focus

1. **`--bits-only` 的返回位置与产物源**——必须在 `case api` 里、`preflight` 之前返回；一旦落进 `deploy_api`，`:254`/`:263` 会先改线上 `src` 与 `prisma/migrations`，状态是「新源码 + 旧 dist」。**`api)` 分派是一行**——`--bits-only`/`--rollback`/正常三分支同行（`check-ecosystem.mjs:198` 的 `/api\)[^\n]*ROLLBACK/` 用 `[^\n]`，不跨行；拆两行会让批末 `pnpm verify` 红）；**函数定义行首 `deploy_api_bits_only() {`、闭合 `}` 单独成行、install 那行的 `{ ... }` 配平**——`extractBashFunction` 把「深度回到 0 但末行不是单独的 `}`」当提取失败，配平被打乱时文本锚会截到半个函数体。**`deploy.sh:16` 会 `cd` 到脚本自己的目录**：检出旧修订再跑 `./deploy.sh` 跑的是旧脚本（没有 `--bits-only`），绝对路径跑新脚本又会 `cd` 回新仓——**旧产物永远放 git worktree，产物/清单/lockfile sha/build-info 全部读 `--bits-src`（`git -C "$BITS_SRC"`）**。**集合比对打在服务器上的恢复库**：本地叶子比对在任何 `ssh` 之前（假叶子用例保持不触网），集合 SELECT 在 `ssh "$SERVER"` 的远端命令串里——`deploy.sh` 在操作者机器上跑，本机是 Windows、没有 `sudo -u postgres`，本机裸调读错库。**「集合全等」是两句**：操作者先比恢复库与服务器上当前发布物的 `apps/api/prisma/migrations`，全等即不调用工具、直接做第 9 步；工具的准入=恢复库与 `$BITS_SRC` 全等才上传（不等则退出、不打 tar）。
2. **`deploy_api_bits_only` 的换目录方向**——正向三步是 `rm -rf X.prev` → `[ ! -d X ] || mv X X.prev` → `mv X.next X`（与 `deploy_web` 同形，三步用分号配 `set -e`，不收成没有大括号的 `&&` 链）。`rm -rf X.next && mv X X.next && mv X.prev X` 是**回滚**形态，写进发布函数会删掉刚上传的产物；文本锚断言体内不出现 `mv X.prev X` 这一回滚动作（`rm -rf X.next` 本身在上传段是合法的——清空暂存目录）。远程脚本中途非 0 则 unit 保持停止。
3. **`deploy_api_bits_only` 的函数体清洁度与条件 install**——体内不许出现 `migrate deploy`、`pm2 startOrReload`、`cutover_api`、`deploy_web` 的调用、`ecosystem.config.cjs` 的上传、`scripts/` 的 `tar`；**不借 `deploy_api` 的上传段**（`:254` 先把 `src` 换上线、`:263` 原地清空 `prisma/migrations`）；上传前必须过磁盘水位（`USED` 非整数或 `>85` 即退）并**先 `ssh` 只读比对服务器上的恢复库**（不等即退、不做任何写——本地叶子比对在任何 `ssh` 之前）；**`RESTORED` 与 `LOCAL_SET` 两条都带 `tr -d '\r' | sed '/^$/d'`**——操作机是 Windows，`ls | sort` 进命令替换会带上 `\r`，只剥远端一侧会把对齐的库判成不等、拒绝上传。四目录换完后五个清单文件先 `cp` 成 `.prev` 再覆盖，再**原样抄 `deploy.sh:267-276` 的 `.installed-lock-sha` 条件 install**（体内必须有 `pnpm install --frozen-lockfile`——运行时依赖在服务器 `node_modules`，不接 install 时坏迁移回退后旧 dist 配新依赖；**`LOCK_DONE` 读回来也剥 `\r`**——不剥会把 lockfile 实际未变判成不等，每次事故都重跑 `pnpm install`），**install 后函数内再做一次 `ssh` 只读 SELECT 复查**（仍不等退出 1，不再只靠工序里人记得比）。`--bits-only` 只配 `api`：配 `--rollback`/`web`/`full`/`ffprobe` 退出 1，校验放在旗标解析之后、`case` 之前，**`api)` 分派一行**（`--bits-only`/`--rollback`/正常三分支同行）；`--bits-src` 不配 `--bits-only` 也退出 1。**web 在 `$BITS_SRC/apps/web` 构建、不调 `deploy_web()`**（它从脚本所在仓构建——集合不一致时会变成旧 API 配新 web；新鲜 worktree 没有现成的 web dist），解包与换上**两次 `set -e` 的 `ssh`**（`&&` 链后接分号三步会在 tar 失败后照样换上不完整的 `dist.next`）。**api、shared、web 的本地构建都在第一份 `tar` 之前**；体内 `check-no-testutils` 调用带 `--require-dist` 加路径（旗标被位置参数解析丢掉，路径仍命中，缺 dist 走既有失败）。
4. **`clear-bull-prefix.mjs` 的终止条件、源码与 `REDIS_URL` 来源**——「一整轮 SCAN 结果为空」才算清完，且末次复查要把游标走回 `'0'` 的一整轮；测试的滑动窗口末页是空页，`calls` 为 `['0','7','0','0']` 且 `page` 为 **4**。脚本注释不得出现 flush 两词（整文件匹配会把自己的绿测打红）。**脚本自己找 `REDIS_URL`**：环境已有就用它；没有则自读 `apps/api/.env` 的 `REDIS_URL=` 行（不打印口令）；两处都没有退出 2——事故第 9 步是 `systemctl stop` 之后手工执行，systemd 环境不在，只读环境会让命令因缺变量退出。
5. **巡检四条 finding 的健康路径**——`check-collab-health.test.mjs` 三处 `deepEqual(findings, [])` 必须继续为真；夹具要供「增量 0 + 未过期 `last_archived_time` + 未过期 mtime」，不许把键过滤掉再比；停摆判定代码块与 spec §4.2.1 同一段（`last_archived_time` 为空先记 insuff；`prev === undefined` 才是首跑）；psql 失败与备份目录采集各自独立，并有夹具钉死。
6. **`decideGateEvidence` 的非法档与 `main()` 形态**——非法 tier fail-closed；`main()` 只 `return` 退出码，CLI 用 `process.exitCode = main()`；干跑期望按当前 `trafficTier`（dev-test）写，不写死今天六份 manifest 红；beta 有违规 = `red-honest`、`blocking=false`、`main()` 返回 0。
7. **`--migration-head` 的比对对象**——`$BITS_SRC` 的 `apps/api/prisma/migrations` 排序**末项**；写成「包含」或「笔数」都错。
8. **PITR drop-in 的 `archive_command`**——`sync "$F.tmp"` 在 `mv` 之前；目录 `sync /var/lib/postgresql/wal-archive` 只有一处，在 `fi` 之后用 `&&` 接上（`cmp` 成功和复制成功都刷目录）。
9. **停机证明的进程匹配**——`ps` 行首锚，行首单列 `^(PM2|pm2) `（God 进程标题 `PM2 v…: God Daemon` 里没有 `pm2-runtime`/`dist` 路径，不单列会漏）；用 `pgrep -af` 会匹配检查命令自身；30 秒内不跑任何 `pm2` 命令。锁在 stop 返回后立刻写。
10. **演练四段（spec §14 第 11 步）**——锁探针从 `stop` 开始（对已 active 的 unit 再 start 是空操作，锁不会被重新读）；spool 里没有比 `epochStartedAt` 新的当前代段就记「第二闸本次无对象」；清队列单独一段、只在 unit `inactive` 时打服务器 Redis，不写进 55432 那一段。**段 C 用另起的可写实例**（复制 `base-*`、删 `postmaster.pid`、保留 `backup_label`、不放 `recovery.signal`——`pause` 态只读，DO 块会报 `25006`；**起之前 `ss -tln` 确认 55432 已空**；三份 SQL=原文 DO / `WHERE id = 2` 零行 RAISE / 去掉 `SET owner = NULL` 的 DO 必 RAISE 后原文 DO 断言 `owner IS NULL`）；pause 演练（T13 Step 5）不 promote。
11. **基础备份的磁盘探测顺序**——**先 `rm -rf` 那些 `.base-*.partial`，再探测**（失败的 plain 目录自己就能把盘顶过 85%，先探测再删除会让下一次运行永远删不掉它）；`used` 不是整数或 >85 就 `die`，不当成 0 继续；不删 WAL、不删已完成 `base-*`。
12. **提交顺序**——T1–T11 → T13 → T12；T12 的测试在窗口前不写入测试文件。charter 证据里不写「RTO ≤ 30 分钟已实测」（窗口不做生产数据目录对换，测不到这个数）。
13. **`check-no-testutils-in-dist.mjs` 的参数解析**——**只认不以 `--` 开头的位置参数**：verify 链的调用是 `node scripts/check-no-testutils-in-dist.mjs --require-dist`，把 `argv[2]` 当路径会把 `--require-dist` 解析成不存在的目录、按「dist 未构建」退出 1，`pnpm verify` 必红。有位置参数时只扫那个目录、不扫 `dist-drill`；无位置参数时三条行为保持现状。**体内调用写成 `--require-dist "$BITS_SRC/apps/api/dist"`**——旗标被解析丢掉、路径测试仍命中。
14. **`resolveRedisUrl` 的 `??` 优先级**——**先决定函数再调用**（`const read = readEnvFile ?? readRedisUrlFromApiEnv; const raw = read();`）：`readEnvFile ?? (() => {...})()` 在传入注入函数时会把**函数本身**当成 `raw`，测试夹具必红。CLI 不注入时才碰默认实现。
15. **V6 的 production 红只由夹具证明**——`main({ charter: { trafficTier: 'production' }, violations: ['v'] })` 返回 1；CLI 干跑读 `production-charter.json` 当前 `dev-test` 档、退出码 0。**不改档做干跑**。
16. **T10 的 runbook 红测钉现行核对值**——`assert.ok(!runbook.includes('1205862400'))` 且断言 runbook 的现行 `systemctl show` 核对命令写 `2306867200`（unit 文件已有字节数断言，runbook §1.1 的期望值也要被测试钉住）；旧机 1967MB 的 T32 段落保留为历史叙述，不动。

---

## 文件结构

```
scripts/check-ecosystem.mjs                  ← T1 删 nice=10 断言，加「两 app 无 nice」反向断言
scripts/check-ecosystem.test.mjs             ← T1 反向断言用例
ecosystem.config.cjs                         ← T1 删 :46
scripts/lib/gate-decision.mjs                ← T2 新增 decideGateEvidence（复用 CHARTER_TIERS，零 IO）
scripts/check-gate-evidence.mjs              ← T2 main() 接档 + 可注入依赖 + process.exitCode
scripts/check-gate-evidence.test.mjs         ← T2 纯函数四态 + main() 三档退出码 + 缺省读 charter
deploy.sh                                    ← T3 gate-evidence 一行；T4 --bits-only（--bits-src+条件 install+清单五文件+不 tar scripts/）；T7 :145 备份改环境变量
scripts/check-no-testutils-in-dist.mjs       ← T4 只认不以 -- 开头的位置参数（--bits-only 体内调用带 --require-dist "$BITS_SRC/apps/api/dist"；verify 链的 --require-dist 不被当成路径）
scripts/deploy-sh-bits-only.test.mjs         ← T4 文本锚 + 真实调用（新增）
scripts/clear-bull-prefix.mjs                ← T5 新增（URL 解析 + 循环 SCAN/DEL + 末轮复查；源码含注释不出现 flush 两词）
scripts/clear-bull-prefix.test.mjs           ← T5 循环到 0 + URL 解析（新增）
scripts/check-collab-health.mjs              ← T6 四条 finding + psql 采集
scripts/check-collab-health.test.mjs         ← T6 夹具补数据 + 四条用例 + 两项采集独立（三处空断言保持）
scripts/pg-dump-daily.sh                     ← T7 环境变量 + .pgpass
scripts/pg-basebackup-daily.sh               ← T8 新增（先清 .partial 再探水位；探测失败即 die）
scripts/deploy-sh-pgrestore.test.mjs         ← T3/T7/T8/T9/T10/T11 文本锚；T12 的用例在窗口之后才写入（复用现有文件）
deploy/postgres/99-y7-pitr.conf              ← T9 新增 drop-in 模板
deploy/postgres/pitr-template.conf           ← T9 删除
deploy/flowweb-pm2.service                   ← T10 MemoryMax 2200M
scripts/production-charter.json              ← T12 四项 evidence
docs/superpowers/full-stack-backup.md        ← T11 权威替换
docs/superpowers/collab-ops-runbook.md       ← T11 事故工序十二步 + 客户端三档
docs/superpowers/specs/2026-10-06-canvas-yjs-arch-upgrade-review.md ← T11 总目录 Y7 行
scripts/verify-manifest.mjs                  ← T4/T5 登记两份新测试文件（T2 的测试文件已在列举里）
```

---

## Task 1: `nice` 删除 + 「两 app 无 nice」反向断言

**Files:**
- Modify: `ecosystem.config.cjs:46`
- Modify: `scripts/check-ecosystem.mjs:4/135/240`
- Test: `scripts/check-ecosystem.test.mjs:3/17/109-113`

**Interfaces:**
- Produces: `checkEcosystem(apps, deploySrc)` 对 `app.nice !== undefined` 产生一条含 `nice` 的错误串（任何 role）。

- [ ] **Step 1: 写红测**

把 `check-ecosystem.test.mjs` 的 `worker nice=10 断言` 整块换成：

```js
test('两 app 均无 nice（pm2 7.0.3 不应用该字段——字段回潮即红）', () => {
  const ok = checkEcosystem([okApiApp, okWorkerApp], okDeploy);
  assert.deepEqual(ok, [], `两 app 无 nice 应零错（实得 ${JSON.stringify(ok)}）`);
  assert.ok(checkEcosystem([okApiApp, { ...okWorkerApp, nice: 10 }], okDeploy).some((e) => e.includes('nice')), 'worker 回潮必红');
  assert.ok(checkEcosystem([{ ...okApiApp, nice: 0 }, okWorkerApp], okDeploy).some((e) => e.includes('nice')), 'api 出现 nice 亦红');
});
```

同时从 `okWorkerApp` 夹具删掉 `nice: 10`。

- [ ] **Step 2: 跑红**

Run: `node --test scripts/check-ecosystem.test.mjs`
Expected: FAIL——`两 app 无 nice 应零错` 实得包含 `flowweb-worker nice=10`。

- [ ] **Step 3: 实现**

`check-ecosystem.mjs`：删 `:135` 的 `if (role === 'worker') app.nice === 10 …`，同位置换成

```js
    app.nice === undefined || fail(`${app.name} 出现 nice=${app.nice}（pm2 7.0.3 不应用该字段——改为 systemd CPUWeight 前不得回潮）`);
```

头注 `:4` 与 OK 串 `:240` 的 `worker nice=10` 改为 `两app无nice`。`ecosystem.config.cjs:46` 整行删除。

- [ ] **Step 4: 跑绿 + 全量门禁**

Run: `node --test scripts/check-ecosystem.test.mjs && node scripts/check-ecosystem.mjs`
Expected: 全绿；OK 串含 `两app无nice`。

- [ ] **Step 5: 提交**

```bash
git add ecosystem.config.cjs scripts/check-ecosystem.mjs scripts/check-ecosystem.test.mjs
git commit -m "chore(ops): 删 ecosystem nice:10 与对应断言，改「两 app 无 nice」反向断言（pm2 7.0.3 不应用）"
```

---

## Task 2: `decideGateEvidence` 纯函数 + `main()` 分档退出码

**Files:**
- Modify: `scripts/lib/gate-decision.mjs`（新增导出）
- Modify: `scripts/check-gate-evidence.mjs`（`main()` 导出并可注入依赖）
- Test: `scripts/check-gate-evidence.test.mjs`

**Interfaces:**
- Produces: `decideGateEvidence(tier, violations) → { verdict: 'pass'|'fail'|'red-honest', blocking: boolean, why: string }`
- Produces: `main(deps?) → number`（返回退出码；`deps` 可注入 `charter`/`violations`，缺省走真实读取）

- [ ] **Step 1: 写红测**

```js
import { decideGateEvidence } from './lib/gate-decision.mjs';
import { main as gateMain } from './check-gate-evidence.mjs';

test('decideGateEvidence：空违规 pass；production 违规 fail 阻塞；dev-test/beta 违规 red-honest 放行；非法档 fail 阻塞', () => {
  const empty = decideGateEvidence('production', []);
  assert.equal(empty.verdict, 'pass');
  assert.equal(empty.blocking, false);
  assert.equal(decideGateEvidence('dev-test', []).verdict, 'pass');
  const honest = decideGateEvidence('dev-test', ['x']);
  assert.equal(honest.verdict, 'red-honest');
  assert.equal(honest.blocking, false);
  const beta = decideGateEvidence('beta', ['x']);
  assert.equal(beta.verdict, 'red-honest', 'beta 有违规=red-honest');
  assert.equal(beta.blocking, false, 'beta 不阻塞');
  const fail = decideGateEvidence('production', ['x']);
  assert.equal(fail.verdict, 'fail');
  assert.equal(fail.blocking, true);
  const bogus = decideGateEvidence('bogus-tier', []);
  assert.equal(bogus.verdict, 'fail');
  assert.equal(bogus.blocking, true);
});

test('main() 夹具退出码：violations 非空 dev-test→0；beta→0；production→1；production 无违规→0；非法档→1', () => {
  assert.equal(gateMain({ charter: { trafficTier: 'dev-test' }, violations: ['v'] }), 0);
  assert.equal(gateMain({ charter: { trafficTier: 'beta' }, violations: ['v'] }), 0);
  assert.equal(gateMain({ charter: { trafficTier: 'production' }, violations: ['v'] }), 1);
  assert.equal(gateMain({ charter: { trafficTier: 'production' }, violations: [] }), 0);
  assert.equal(gateMain({ charter: { trafficTier: 'nope' }, violations: [] }), 1);
});

test('main() 不传 charter 依赖时读 charter 文件；当前档位 dev-test ⇒ 退出码 0（不静默当 production）', () => {
  // 不注入 charter ⇒ 必须从 scripts/production-charter.json 读 trafficTier。今天值为 dev-test，
  // 有/无违规都应退出码 0（有违规打印 red-honest，无违规打印 PASS（dev-test））。
  // 若实现把缺省档当 production，这条会红。不断言「今天六份 manifest 红」——那只属于本次干跑。
  assert.equal(gateMain({ violations: [] }), 0);
  assert.equal(gateMain({ violations: ['v'] }), 0);
});
```

- [ ] **Step 2: 跑红**

Run: `node --test scripts/check-gate-evidence.test.mjs`
Expected: FAIL——`decideGateEvidence` 未导出 / `main` 未导出。

- [ ] **Step 3: 实现纯函数（复用文件内已有的 `CHARTER_TIERS`）**

`gate-decision.mjs` 末尾追加——**不新抄一份档位数组**，直接用同文件第 40 行的 `CHARTER_TIERS`：

```js
/** Y7：gate-evidence 分档（T34 六份 manifest 门）——与 decideCharter 同档（CHARTER_TIERS 单源）；
 *  production 违规阻塞，其余合法档诚实放行；非法档 fail-closed。 */
export function decideGateEvidence(tier, violations) {
  if (!CHARTER_TIERS.includes(tier)) return { verdict: 'fail', blocking: true, why: `trafficTier=${JSON.stringify(tier)} 未知（合法=${CHARTER_TIERS.join('/')}）——fail-closed` };
  if (!violations.length) return { verdict: 'pass', blocking: false, why: '零违规' };
  if (tier === 'production') return { verdict: 'fail', blocking: true, why: `production 档 ${violations.length} 条违规——不发布` };
  return { verdict: 'red-honest', blocking: false, why: `${tier} 档 ${violations.length} 条违规——诚实登记放行（未开放生产流量）` };
}
```

- [ ] **Step 4: 实现 `main()` 注入口（只 return 退出码，不 `process.exit`）**

`check-gate-evidence.mjs`：`function main()` 改 `export function main(deps = {})`，体内**不许出现 `process.exit`**：

```js
export function main(deps = {}) {
  const tier = deps.charter?.trafficTier
    ?? JSON.parse(readFileSync(path.join(ROOT, 'scripts/production-charter.json'), 'utf8')).trafficTier;
  const violations = deps.violations ?? (() => { /* 现有 checkGateEvidence + EVIDENCE_FILES 检查 */ })();
  const verdict = decideGateEvidence(tier, violations);
  if (verdict.blocking) {
    console.error(`check-gate-evidence: 发布门红（${tier}）——${verdict.why}：`);
    for (const v of violations) console.error(`  - ${v}`);
    return 1;
  }
  if (violations.length) console.error(`check-gate-evidence: ${verdict.verdict}——${verdict.why}`);
  else console.log(`check-gate-evidence: PASS（${tier}）`);
  return 0;
}
```

CLI 尾部（保留 `import.meta.url` 判据）改成：

```js
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) process.exitCode = main();
```

`import { decideGateEvidence } from './lib/gate-decision.mjs'` 置于文件头。

- [ ] **Step 5: 跑绿 + 干跑**

Run: `node --test scripts/check-gate-evidence.test.mjs && node scripts/check-gate-evidence.mjs; echo "exit=$?"`
Expected: 测试全绿；**production 档的红只由夹具证明**（`main({ charter: { trafficTier: 'production' }, violations: ['v'] })` 返回 1——Step 1 已覆盖）；CLI 干跑读 `production-charter.json` 当前档位 `dev-test`，**退出码 0**——有违规时打印 `red-honest`（今天六份 manifest 的实际状态），无违规时打印 `PASS（dev-test）`。**两种输出都算通过**，因为期望按当前 `trafficTier` 推导，不是按 manifest 现状写死。**不要把 `production-charter.json` 里的 `trafficTier` 改成 `production` 来做这次干跑**。

- [ ] **Step 6: 提交**

```bash
git add scripts/lib/gate-decision.mjs scripts/check-gate-evidence.mjs scripts/check-gate-evidence.test.mjs
git commit -m "feat(gate): decideGateEvidence 按 trafficTier 分档 + main() 可注入退出码（production 阻塞，其他档 red-honest）"
```

---

## Task 3: `deploy.sh` 挂 gate-evidence 门

**Files:**
- Modify: `deploy.sh:86-87`

**Interfaces:**
- Consumes: Task 2 的 `scripts/check-gate-evidence.mjs` CLI 退出码。

- [ ] **Step 1: 写红测**

在 `scripts/deploy-sh-pgrestore.test.mjs` 追加文本锚：

```js
test('gate-evidence 挂在 charter 门之后、gate-collab 之前，受 --skip-preflight 约束', () => {
  const charter = SH.indexOf('check-production-charter.mjs');
  const evid = SH.indexOf('check-gate-evidence.mjs');
  const collab = SH.indexOf('gate-collab.mjs');
  assert.ok(charter >= 0 && evid > charter && collab > evid, `顺序 charter<evidence<gate-collab（实得 ${charter}/${evid}/${collab}）`);
  const line = SH.slice(SH.lastIndexOf('\n', evid) + 1, SH.indexOf('\n', evid));
  assert.match(line, /SKIP_PREFLIGHT.*==.*1.*\|\|.*check-gate-evidence/);
});
```

- [ ] **Step 2: 跑红**

Run: `node --test scripts/deploy-sh-pgrestore.test.mjs`
Expected: FAIL——`check-gate-evidence.mjs` 未出现。

- [ ] **Step 3: 实现**

`deploy.sh` 在 `:86` 与 `:87` 之间插入一行：

```bash
  [[ "$SKIP_PREFLIGHT" == "1" ]] || node scripts/check-gate-evidence.mjs   # Y7：T34 release 门按 trafficTier 分档（production 阻塞；其他档 red-honest 放行）
```

- [ ] **Step 4: 跑绿**

Run: `node --test scripts/deploy-sh-pgrestore.test.mjs && bash -n deploy.sh`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add deploy.sh scripts/deploy-sh-pgrestore.test.mjs
git commit -m "feat(deploy): preflight 挂 check-gate-evidence（charter 后、gate-collab 前，受 --skip-preflight）"
```

---

## Task 4: `deploy.sh api --bits-only --migration-head <name> [--bits-src <绝对路径>]`

**Files:**
- Create: `scripts/deploy-sh-bits-only.test.mjs`
- Modify: `deploy.sh`（旗标解析、`deploy_api_bits_only()`、`case api` 分派）
- Modify: `scripts/check-no-testutils-in-dist.mjs`（只认不以 `--` 开头的位置参数；有位置参数时只扫目标目录、不扫 `dist-drill`；体内调用带 `--require-dist` 加路径）
- Modify: `scripts/verify-manifest.mjs:83`（登记新测试）

**Interfaces:**
- Produces: 函数 `deploy_api_bits_only()`；旗标 `--bits-only`、`--migration-head <name>`（`MIGRATION_HEAD` 变量）、`--bits-src <绝对路径>`（`BITS_SRC` 变量，缺省=脚本所在仓）；旗标解析后的组合校验（`--bits-only` 只配 `api`；`--bits-src` 不配 `--bits-only` 退出 1）。
- Consumes: `deploy_api` 里 `.installed-lock-sha` 条件 install 那一段（原样抄，`:267-276`，比对对象换成 `$BITS_SRC` 的 `pnpm-lock.yaml`）；`$GIT_SHA` 换成 `git -C "$BITS_SRC"` 的提交；`$KEY`/`$SERVER`/`$REMOTE_DIR`。**`deploy_web()` 不消费**（它从脚本所在仓构建——web 用同一套正向三步从 `$BITS_SRC/apps/web/dist` 换目录上传）。

> **`deploy.sh:16` 的 `cd` 是这条通道的机器依据**：检出旧修订再跑 `./deploy.sh`，跑到的是旧脚本（旧脚本没有 `--bits-only`，会 `migrate deploy` 再 `pm2 startOrReload`）；用绝对路径去跑新脚本，它又会 `cd` 回新仓。**工具永远用含 `--bits-only` 的这份 deploy.sh；旧产物放在单独的 git worktree**（`git worktree add --detach /tmp/y7-bits <集合全等的那个修订>`，在 worktree 里安装并构建），`--bits-src` 指向这个 worktree。**不借 `deploy_api` 的上传段**：`:254` 把 `src` 立刻换上线、`:263` 原地清空 `prisma/migrations`——`--bits-only` 必须停在 preflight 之前、只上传 `.next`。**不上传 `ecosystem.config.cjs`**（旧 revision 的 ecosystem 会把 `nice` 带回去）；不 `tar scripts/`（旧修订会冲掉 `clear-bull-prefix.mjs`）。**「集合全等」是两句**：操作者先比恢复库与服务器上当前发布物的 `apps/api/prisma/migrations`，全等即不调用工具、直接做第 9 步；工具的准入=恢复库与 `$BITS_SRC` 全等才上传（不等则退出、不打 tar）。

- [ ] **Step 1: 写红测**

新建 `scripts/deploy-sh-bits-only.test.mjs`：

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SH = readFileSync(path.join(ROOT, 'deploy.sh'), 'utf8');

function fnBody(name) {
  const start = SH.indexOf(`${name}()`);
  assert.ok(start >= 0, `${name} 必须存在`);
  const brace = SH.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < SH.length; i++) {
    if (SH[i] === '{') depth++;
    else if (SH[i] === '}' && --depth === 0) return SH.slice(brace, i + 1);
  }
  throw new Error(`${name} 函数体未闭合`);
}

test('bits-only 函数体不含 migrate/pm2/cutover/deploy_web 调用/ecosystem 上传/scripts tar，且换目录只有正向三步', () => {
  const body = fnBody('deploy_api_bits_only');
  assert.ok(!body.includes('migrate deploy'), '体内不得出现 migrate deploy');
  assert.ok(!body.includes('startOrReload'), '体内不得出现 pm2 startOrReload');
  assert.ok(!body.includes('cutover_api'), '体内不得调用 cutover_api');
  assert.ok(!/\bdeploy_web\b/.test(body), '体内不得调用 deploy_web（它从脚本所在仓构建——集合不一致时会变成旧 API 配新 web）');
  assert.ok(!body.includes('ecosystem.config.cjs'), '不得上传 ecosystem.config.cjs（旧 revision 会把 nice 带回去）');
  assert.ok(!/-C\s+\S*scripts\b/.test(body), '体内不得 tar scripts/（旧修订会冲掉 clear-bull-prefix.mjs）');
  for (const d of ['dist', 'prisma', 'src']) assert.ok(!body.includes(`mv ${d}.prev ${d}`), `发布方向不得把 ${d}.prev 搬回（那是回滚形态）`);
  assert.ok(body.includes('rm -rf dist.prev') && body.includes('mv dist.next dist'), '正向三步在体内');
  assert.ok(body.includes('[ ! -d dist ] || mv dist dist.prev; mv dist.next dist'), '三步用分号配 set -e，不收成 && 链');
  assert.ok(body.includes('ActiveState'), '远端先验 unit inactive');
  assert.ok(body.includes('df --output=pcent'), '上传前磁盘水位');
  assert.ok(body.includes('dist.next') && body.includes('prisma.next') && body.includes('src.next'), '只上传到 .next');
});

test('bits-only 产物源=--bits-src：git -C 取 SHA、check-no-testutils 带路径参数、lockfile sha 读 BITS_SRC', () => {
  const body = fnBody('deploy_api_bits_only');
  assert.ok(body.includes('BITS_SRC'), '必须有 BITS_SRC（deploy.sh:16 的 cd 会把相对路径钉在脚本所在仓）');
  assert.ok(body.includes('git -C "$BITS_SRC"'), 'build-info 的 git 用 git -C "$BITS_SRC" rev-parse --short HEAD');
  assert.ok(body.includes('check-no-testutils-in-dist.mjs --require-dist "$BITS_SRC/apps/api/dist"'), 'check-no-testutils 必须扫 $BITS_SRC 的 dist（脚本缺省只扫自己的仓）——旗标被位置参数解析丢掉，路径仍命中');
  const shaLocal = body.indexOf('sha256sum "$BITS_SRC/pnpm-lock.yaml"');
  assert.ok(shaLocal >= 0, 'lockfile sha 读 $BITS_SRC 的 pnpm-lock.yaml');
  assert.ok(!body.includes("sha256sum pnpm-lock.yaml |"), '不得用脚本所在仓的 lockfile 算 sha（cd 锚）');
  assert.ok(body.includes('"$BITS_SRC/apps/web/dist"'), 'web 产物从 $BITS_SRC 取');
  assert.ok(body.includes('"$BITS_SRC/package.json"'), '清单文件从 $BITS_SRC 取');
});

test('bits-only 上传前先 ssh 只读比对服务器恢复库：SELECT 在 ssh 远端命令串里、先于任何 tar、两边都 tr -d "\\r"', () => {
  const body = fnBody('deploy_api_bits_only');
  assert.ok(body.includes('finished_at IS NOT NULL'), '体内必须有恢复库已完成迁移的只读 SELECT');
  // 比对必须打在 ssh 远端——deploy.sh 在操作者机器上跑（本机 Windows 无 sudo -u postgres），本机裸调读错库。
  const selIdx = body.indexOf('finished_at IS NOT NULL');
  assert.ok(selIdx > 0 && body.lastIndexOf('ssh -i "$KEY" "$SERVER"', selIdx) > 0, '集合 SELECT 必须出现在某条 ssh 远端命令串里');
  // 两边都剥 \r——操作机是 Windows，ls | sort 进命令替换会带上 \r，只剥远端会把对齐的库判成不等。
  const localAt = body.indexOf("ls -1 \"$BITS_SRC/apps/api/prisma/migrations\"");
  assert.ok(localAt > 0, 'LOCAL_SET 必须读 $BITS_SRC 的迁移目录');
  const localLine = body.slice(localAt, body.indexOf('\n', localAt));
  assert.match(localLine, /tr -d '\\r'/, 'LOCAL_SET 同一条管道必须带 tr -d "\\r"');
  const compareAt = selIdx;
  const tarAt = body.indexOf('tar czf');
  assert.ok(tarAt > compareAt, '集合比对必须发生在任何 tar 之前（先比再传）');
  assert.ok(body.includes('集合不等') || body.includes('全等失败'), '不等时退出消息可见');
  const secondAt = body.indexOf('finished_at IS NOT NULL', compareAt + 1);
  assert.ok(secondAt > 0, 'install 之后必须再做同一次 ssh 只读 SELECT 复查（写进函数，不靠人记得比）');
});

test('bits-only web 在 BITS_SRC 构建、解包与换上两次 set -e ssh——没有 && 链后接分号三步的形态', () => {
  const body = fnBody('deploy_api_bits_only');
  assert.ok(body.includes('"$BITS_SRC/apps/web"'), 'web 必须在 $BITS_SRC/apps/web 里构建（新鲜 worktree 没有现成 dist）');
  assert.ok(body.includes('vite build'), '构建命令在（与 deploy_web 同源的 rm -rf dist && npx vite build）');
  // tar 失败后 && 链停住、分号后面的换目录照样执行——会把不完整的 dist.next 换上正在服务的 web。
  assert.ok(!/tar xzf - &&[^\n]*;\s*\[ ! -d dist \]/.test(body), '解包与换上不得在同一条命令里用 && 接分号三步');
  const webSwap = body.indexOf('apps/web && rm -rf dist.prev; [ ! -d dist ] || mv dist dist.prev; mv dist.next dist');
  assert.ok(webSwap > 0, '换上是一次独立的 set -e ssh（正向三步）');
  const webUntar = body.indexOf('"$BITS_SRC/apps/web/dist"');
  const firstSsh = body.indexOf('set -e; cd $REMOTE_DIR/apps/web && rm -rf dist.next && mkdir -p dist.next && cd dist.next && tar xzf -');
  assert.ok(firstSsh > webUntar, '解包是单独一次 set -e ssh，且在构建产物之后');
});

test('bits-only 四目录换完接条件 install：五个清单文件先 cp .prev，体内有 pnpm install --frozen-lockfile', () => {
  const body = fnBody('deploy_api_bits_only');
  assert.ok(body.includes('pnpm install --frozen-lockfile'), '体内必须有条件 install（运行时依赖在服务器 node_modules）');
  assert.ok(body.includes('.installed-lock-sha'), '按 .installed-lock-sha 判断（原样抄 deploy_api）');
  assert.ok(body.includes('prisma generate'), 'install 两分支各带 generate');
  for (const f of ['package.json', 'apps/api/package.json', 'apps/web/package.json', 'packages/shared/package.json', 'pnpm-lock.yaml']) {
    assert.ok(body.includes(f), `清单文件 ${f} 必须上传`);
  }
  assert.ok(body.includes('cp -p'), '覆盖前先 cp 成 .prev');
  const swapAt = body.indexOf('mv dist.next dist');
  const installAt = body.indexOf('pnpm install --frozen-lockfile');
  assert.ok(swapAt >= 0 && installAt > swapAt, 'install 必须在四目录换完之后');
});

test('--bits-only 只配 api：配 --rollback / web / full / ffprobe 都退出 1 且不触网；--bits-src 不配 --bits-only 也退出 1；case 其余分支不动', () => {
  const combos = [
    ['api', '--bits-only', '--rollback'],
    ['web', '--bits-only'],
    ['full', '--bits-only'],
    ['ffprobe', '--bits-only'],
    ['api', '--bits-src', '/tmp/somewhere'],
  ];
  for (const argv of combos) {
    const r = spawnSync('bash', [path.join(ROOT, 'deploy.sh'), ...argv], { encoding: 'utf8', timeout: 60_000 });
    assert.notEqual(r.status, 0, `${argv.join(' ')} 必须非零退出`);
    assert.match(`${r.stdout}${r.stderr}`, /--bits-only|--bits-src/);
    assert.doesNotMatch(`${r.stdout}${r.stderr}`, /未知旗标/, '--bits-only/--bits-src 是已识别旗标，不是未知旗标');
  }
  const head = SH.slice(SH.indexOf('case "$MODE" in'));
  for (const br of ['web)', 'full)', 'ffprobe)']) {
    const start = head.indexOf(br);
    assert.ok(start >= 0, `${br} 分支必须存在`);
    assert.ok(!head.slice(start, head.indexOf(';;', start)).includes('BITS_ONLY'), `${br} 分支不动`);
  }
});

test('api 分支内 bits-only 先于 preflight（同一分支块内比较位置）；分派行一行——api) 行内同时有 bits-only 与 ROLLBACK（check-ecosystem 的 [^\\n] 锚不跨行）', () => {
  const head = SH.slice(SH.indexOf('case "$MODE" in'));
  const start = head.indexOf('api)');
  assert.ok(start >= 0, 'case 必须有 api 分支');
  const branch = head.slice(start, head.indexOf(';;', start));
  const bits = branch.indexOf('deploy_api_bits_only');
  const pre = branch.indexOf('preflight');
  assert.ok(bits >= 0, 'api 分支必须调用 deploy_api_bits_only');
  assert.ok(pre < 0 || bits < pre, `bits-only 必须先于 preflight（bits=${bits} pre=${pre}）`);
  // check-ecosystem.mjs:198 用 /api\)[^\n]*ROLLBACK/ 钉回滚快路径——[^\n] 不跨行，
  // --bits-only 分支把 api) 拆成第二行会让那条锚在批末 pnpm verify 红（Task 4 单测自己看不到）。
  const apiLine = head.slice(start, head.indexOf('\n', start));
  assert.match(apiLine, /api\)[^\n]*BITS_ONLY[^\n]*ROLLBACK/, 'api) 分派必须一行：--bits-only/--rollback/正常三分支同行');
});

test('--bits-only 缺 --migration-head 时立即非零退出（不触网）', () => {
  const r = spawnSync('bash', [path.join(ROOT, 'deploy.sh'), 'api', '--bits-only'], { encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(r.status, 0, '必须非零退出');
  assert.match(`${r.stdout}${r.stderr}`, /migration-head/);
});

test('--migration-head 缺值时非零退出', () => {
  const r = spawnSync('bash', [path.join(ROOT, 'deploy.sh'), 'api', '--bits-only', '--migration-head'], { encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(r.status, 0);
  assert.match(`${r.stdout}${r.stderr}`, /缺值/);
});

test('--bits-src 缺值时非零退出；--bits-src 指向不存在/非 git 目录时非零退出（不触网）', () => {
  const noVal = spawnSync('bash', [path.join(ROOT, 'deploy.sh'), 'api', '--bits-only', '--bits-src'], { encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(noVal.status, 0);
  assert.match(`${noVal.stdout}${noVal.stderr}`, /缺值/);
  const bad = spawnSync('bash', [path.join(ROOT, 'deploy.sh'), 'api', '--bits-only', '--migration-head', 'x', '--bits-src', '/definitely/not/a/repo'],
    { encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(bad.status, 0, 'BITS_SRC 不存在必须非零退出');
  assert.match(`${bad.stdout}${bad.stderr}`, /bits-src|BITS_SRC/);
});

test('--migration-head 比对 $BITS_SRC 迁移末项：不匹配即退出且不说「上传」', () => {
  const head = execFileSync('bash', ['-c', "ls -1 apps/api/prisma/migrations | grep -v '^migration_lock' | sort | tail -1"], { cwd: ROOT, encoding: 'utf8' }).trim();
  assert.ok(/^\d{14}_/.test(head), `迁移末项形态（实得 ${head}）`);
  // --bits-src 缺省=脚本所在仓 ⇒ 这条用例同时钉死「比对对象是 BITS_SRC 而不是硬编码仓」
  const r = spawnSync('bash', [path.join(ROOT, 'deploy.sh'), 'api', '--bits-only', '--migration-head', '19990101000000_definitely_not_a_migration'],
    { encoding: 'utf8', timeout: 120_000, env: { ...process.env, HOME: process.env.HOME } });
  assert.notEqual(r.status, 0, '不匹配必须非零退出');
  assert.match(`${r.stdout}${r.stderr}`, /≠ --migration-head|不匹配|什么都不上传/);
});

test('check-no-testutils-in-dist.mjs 只认不以 -- 开头的位置参数；--require-dist 不被当成路径；带参时扫目标目录', () => {
  const src = readFileSync(path.join(ROOT, 'scripts/check-no-testutils-in-dist.mjs'), 'utf8');
  assert.ok(src.includes("!a.startsWith('--')"), '参数解析必须过滤 -- 开头的旗标（argv[2] 直读会把 --require-dist 当路径）');
  // 只带 --require-dist（verify 链的真实调用形态）：既不得把 --require-dist 解析成目录，也不得误报 dist 缺失。
  const flagOnly = spawnSync('node', [path.join(ROOT, 'scripts/check-no-testutils-in-dist.mjs'), '--require-dist'], { encoding: 'utf8' });
  assert.notEqual(flagOnly.status, 0, '本仓未构建 dist 时 --require-dist 按现状红——这是既有行为，不是参数解析破坏它');
  assert.match(`${flagOnly.stdout}${flagOnly.stderr}`, /dist not built|--require-dist/, '退出消息必须是 dist 缺失，不是「目录不存在」');
  assert.ok(!`${flagOnly.stdout}${flagOnly.stderr}`.includes('--require-dist is not a directory'), '不得把旗标当路径');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'no-testutils-'));
  try {
    fs.mkdirSync(path.join(tmp, 'test-utils'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'test-utils', 'leak.js'), '');
    const bad = spawnSync('node', [path.join(ROOT, 'scripts/check-no-testutils-in-dist.mjs'), tmp], { encoding: 'utf8' });
    assert.notEqual(bad.status, 0, '传入含 test-utils 的目录必须红');
    const goodDir = fs.mkdtempSync(path.join(os.tmpdir(), 'no-testutils-ok-'));
    try {
      fs.writeFileSync(path.join(goodDir, 'main.js'), '');
      const good = spawnSync('node', [path.join(ROOT, 'scripts/check-no-testutils-in-dist.mjs'), goodDir], { encoding: 'utf8' });
      assert.equal(good.status, 0, '干净目录必须绿');
    } finally { fs.rmSync(goodDir, { recursive: true, force: true }); }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('deploy.sh 语法可解析（bash -n）', () => {
  execFileSync('bash', ['-n', path.join(ROOT, 'deploy.sh')]);
});
```

- [ ] **Step 2: 跑红**

Run: `node --test scripts/deploy-sh-bits-only.test.mjs`
Expected: FAIL——`deploy_api_bits_only 必须存在`；组合用例因当前只打印「未知旗标」而红（`doesNotMatch` 那条断言）；`check-no-testutils` 参数用例因脚本只认 `--require-dist` 而红。

- [ ] **Step 3: 实现旗标解析与组合校验**

`deploy.sh:22-35`：把现有的 `for arg in "${@:2}"` 逐字改为下标循环，**保留全部既有旗标分支原样**，只新增 `--bits-only`、`--migration-head`、`--bits-src` 三个分支：

```bash
BITS_ONLY=0; MIGRATION_HEAD=""; BITS_SRC=""
args=("${@:2}")
for ((i = 0; i < ${#args[@]}; i++)); do
  arg="${args[$i]}"
  case "$arg" in
    --force-restart) FORCE_RESTART=1 ;;
    --allow-legacy) ALLOW_LEGACY=1 ;;
    --skip-smoke) SKIP_SMOKE=1 ;;
    --skip-exec-smoke) SKIP_EXEC_SMOKE=1 ;;
    --skip-preflight) SKIP_PREFLIGHT=1 ;;
    --rollback) ROLLBACK=1 ;;
    --rebuild-db) REBUILD_DB=1 ;;
    --bits-only) BITS_ONLY=1 ;;
    --migration-head)
      MIGRATION_HEAD="${args[$((i + 1))]:-}"
      [[ -n "$MIGRATION_HEAD" ]] || { echo "--migration-head 缺值"; exit 1; }
      i=$((i + 1)) ;;
    --bits-src)
      BITS_SRC="${args[$((i + 1))]:-}"
      [[ -n "$BITS_SRC" ]] || { echo "--bits-src 缺值"; exit 1; }
      i=$((i + 1)) ;;
    *) echo "未知旗标: $arg（部署脚本禁静默忽略）"; exit 1 ;;
  esac
done
# Y7：--bits-only 只配 api（事故对齐通道）；--bits-src 只在 --bits-only 下有意义。
# 校验放在这里（旗标解析之后、case "$MODE" 之前）——case 只改 api) 一支，其余分支不动。
if [[ $BITS_ONLY == 1 && ( $MODE != api || $ROLLBACK == 1 ) ]]; then
  echo "--bits-only 只允许 ./deploy.sh api --bits-only --migration-head <name> [--bits-src <绝对路径>]（当前 MODE=$MODE ROLLBACK=$ROLLBACK）"
  exit 1
fi
if [[ $BITS_ONLY != 1 && -n "$BITS_SRC" ]]; then
  echo "--bits-src 只在 --bits-only 下使用（事故对齐通道的产物源，其余模式一律脚本所在仓）"
  exit 1
fi
```

- [ ] **Step 4: 实现 `deploy_api_bits_only()`**

放在 `deploy_api()` 之前。**`deploy.sh:16` 的 `cd` 把相对路径钉在脚本所在仓——旧产物一律经 `--bits-src` 传入，函数内不出现任何指向脚本所在仓产物的裸相对路径**（`prisma`、`src`、`dist`、`packages/shared`、`apps/web` 一律 `$BITS_SRC/...` 前缀）：

```bash
# Y7：事故恢复专用发布物对齐——只换 api/shared 产物与清单文件、条件 install + generate，不 migrate、不 pm2、不 systemctl、
# 不 tar scripts/、不上传 ecosystem.config.cjs、不调 deploy_web（它从脚本所在仓构建）。
# 产物源=--bits-src（git worktree 绝对路径；缺省=脚本所在仓）。deploy.sh:16 的 cd 决定了：
# 检出旧修订跑 ./deploy.sh 跑的是旧脚本（没有本旗标），绝对路径跑新脚本又会 cd 回新仓——旧产物只放 worktree。
# 与 deploy_api 的差别：上传段只写 .next，四个目录在一个 set -e 远程脚本里按正向三步一次性换；
# 换完再换五个清单文件（先 cp 成 .prev），再原样接 deploy_api 的 .installed-lock-sha 条件 install。
# 换目录三步与 deploy_web 同形，用分号配 set -e；§8.1 的 rm -rf X.next / mv X.prev X 是回滚形态，不在此处。
deploy_api_bits_only() {
  [[ -n "$MIGRATION_HEAD" ]] || { echo "--bits-only 需要 --migration-head <name>"; exit 1; }
  local BITS_SRC="${BITS_SRC:-$(pwd)}"
  [[ -d "$BITS_SRC/apps/api/prisma/migrations" ]] || { echo "--bits-src $BITS_SRC 不是本仓检出（缺 apps/api/prisma/migrations）——退出"; exit 1; }
  git -C "$BITS_SRC" rev-parse --short HEAD >/dev/null 2>&1 || { echo "--bits-src $BITS_SRC 不是 git 检出——退出"; exit 1; }
  # 叶子比对在本地、任何 ssh 之前（假叶子用例靠这一条保持不触网）。
  local LOCAL_HEAD
  LOCAL_HEAD=$(ls -1 "$BITS_SRC/apps/api/prisma/migrations" | grep -v '^migration_lock' | sort | tail -1)
  [[ "$LOCAL_HEAD" == "$MIGRATION_HEAD" ]] || { echo "本地迁移末项 $LOCAL_HEAD ≠ --migration-head $MIGRATION_HEAD——什么都不上传"; exit 1; }
  # 先确认 unit inactive（只读）。
  local STATE
  STATE=$(ssh -i "$KEY" "$SERVER" "systemctl show -p ActiveState --value flowweb-pm2")
  [[ "$STATE" == "inactive" ]] || { echo "flowweb-pm2 ActiveState=$STATE（要求 inactive）——不上传"; exit 1; }
  # 集合比对打在服务器上的恢复库——deploy.sh 在操作者机器上跑（本机 Windows 无 sudo -u postgres），
  # 本机裸调读错库。远端 CRLF/空行先剥掉再比。
  local RESTORED LOCAL_SET
  RESTORED=$(ssh -i "$KEY" "$SERVER" "sudo -u postgres psql -d flowweb -p 5432 -tAc \"SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name;\"" | tr -d '\r' | sed '/^$/d')
  LOCAL_SET=$(ls -1 "$BITS_SRC/apps/api/prisma/migrations" | grep -v '^migration_lock' | sort | tr -d '\r' | sed '/^$/d')
  [[ "$RESTORED" == "$LOCAL_SET" ]] || { echo "迁移集合不等（恢复库 vs $BITS_SRC）——什么都不上传"; exit 1; }
  echo "=== bits-only：磁盘水位前置（与 deploy_api 同判据） ==="
  USED=$(ssh -i "$KEY" "$SERVER" "df --output=pcent / | tail -1 | tr -dc '0-9'")
  [[ "$USED" =~ ^[0-9]+$ ]] || { echo "磁盘水位探测失败（USED='${USED}'）——fail-closed，什么都不上传"; exit 1; }
  [[ "$USED" -le 85 ]] || { echo "服务器磁盘 ${USED}%>85%——先清理，什么都不上传"; exit 1; }
  echo "=== bits-only：本地构建（在 $BITS_SRC 内——零服务器构建；web 同批构建，新鲜 worktree 没有现成 dist） ==="
  ( cd "$BITS_SRC" && node -e "require('node:fs').rmSync('apps/api/dist',{recursive:true,force:true});require('node:fs').rmSync('packages/shared/dist',{recursive:true,force:true})" \
    && pnpm --filter @flowweb/shared build && pnpm --filter @flowweb/api build )
  node scripts/check-no-testutils-in-dist.mjs --require-dist "$BITS_SRC/apps/api/dist"
  printf '{"git":"%s","builtAt":"%s"}\n' "$(git -C "$BITS_SRC" rev-parse --short HEAD)" "$(date -u +%FT%TZ)" > "$BITS_SRC/apps/api/dist/build-info.json"
  ( cd "$BITS_SRC/apps/web" && rm -rf dist && GIT_COMMIT_HASH="$(git -C "$BITS_SRC" rev-parse --short HEAD)" npx vite build && printf '{"git":"%s","builtAt":"%s"}\n' "$(git -C "$BITS_SRC" rev-parse --short HEAD)" "$(date -u +%FT%TZ)" > dist/version.json )
  echo "=== bits-only：上传 .next（dist/shared dist/prisma/src——全部取自 $BITS_SRC） ==="
  tar czf - -C "$BITS_SRC/apps/api/dist" . | ssh -i "$KEY" "$SERVER" "rm -rf $REMOTE_DIR/apps/api/dist.next && mkdir -p $REMOTE_DIR/apps/api/dist.next && cd $REMOTE_DIR/apps/api/dist.next && tar xzf -"
  tar czf - -C "$BITS_SRC/packages/shared/dist" . | ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR/packages/shared && rm -rf dist.next && mkdir -p dist.next && cd dist.next && tar xzf -"
  tar czf - -C "$BITS_SRC/apps/api/prisma" . | ssh -i "$KEY" "$SERVER" "rm -rf $REMOTE_DIR/apps/api/prisma.next && mkdir -p $REMOTE_DIR/apps/api/prisma.next && cd $REMOTE_DIR/apps/api/prisma.next && tar xzf -"
  tar czf - -C "$BITS_SRC/apps/api/src" . | ssh -i "$KEY" "$SERVER" "rm -rf $REMOTE_DIR/apps/api/src.next && mkdir -p $REMOTE_DIR/apps/api/src.next && cd $REMOTE_DIR/apps/api/src.next && tar xzf -"
  echo "=== bits-only：一次性换四个目录（同一个 set -e 远程脚本；中途非 0 即停，unit 保持 inactive） ==="
  # 正向三步（与 deploy_web 同形）：保留一份 .prev，绝不删 .next、绝不把 .prev 搬回。
  ssh -i "$KEY" "$SERVER" "set -e; cd $REMOTE_DIR/apps/api; rm -rf dist.prev; [ ! -d dist ] || mv dist dist.prev; mv dist.next dist; rm -rf prisma.prev; [ ! -d prisma ] || mv prisma prisma.prev; mv prisma.next prisma; rm -rf src.prev; [ ! -d src ] || mv src src.prev; mv src.next src; cd $REMOTE_DIR/packages/shared; rm -rf dist.prev; [ ! -d dist ] || mv dist dist.prev; mv dist.next dist"
  echo "=== bits-only：五个清单文件先 cp 成 .prev 再覆盖（条件 install 比对的 pnpm-lock.yaml 在服务器上） ==="
  ssh -i "$KEY" "$SERVER" "set -e; cd $REMOTE_DIR; for f in package.json apps/api/package.json apps/web/package.json packages/shared/package.json pnpm-lock.yaml; do [ ! -f \"\$f\" ] || cp -p \"\$f\" \"\$f.prev\"; done"
  scp -i "$KEY" "$BITS_SRC/package.json" "$BITS_SRC/pnpm-lock.yaml" "$SERVER:$REMOTE_DIR/"
  scp -i "$KEY" "$BITS_SRC/apps/api/package.json" "$SERVER:$REMOTE_DIR/apps/api/package.json"
  scp -i "$KEY" "$BITS_SRC/apps/web/package.json" "$SERVER:$REMOTE_DIR/apps/web/package.json"
  scp -i "$KEY" "$BITS_SRC/packages/shared/package.json" "$SERVER:$REMOTE_DIR/packages/shared/package.json"
  echo "=== bits-only：原样接 deploy_api 的条件 install + generate（两分支各带 generate，不另加） ==="
  LOCK_LOCAL=$(sha256sum "$BITS_SRC/pnpm-lock.yaml" | cut -d' ' -f1)
  LOCK_DONE=$(ssh -i "$KEY" "$SERVER" "cat $REMOTE_DIR/.installed-lock-sha 2>/dev/null || true" | tr -d '\r')
  if [[ -n "$LOCK_DONE" && "$LOCK_LOCAL" == "$LOCK_DONE" ]]; then
    echo "lockfile 未变（.installed-lock-sha 命中）——跳过 pnpm install"
    ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR/apps/api && npx prisma generate"
  else
    ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR && pnpm install --frozen-lockfile && cd apps/api && npx prisma generate && test -x node_modules/.bin/prisma || { echo 'devDependency prisma 缺失——install 裁掉了部署链 load-bearing 的 CLI（A3 行为断言）'; exit 1; }" \
      && ssh -i "$KEY" "$SERVER" "sha256sum $REMOTE_DIR/pnpm-lock.yaml | cut -d' ' -f1 > $REMOTE_DIR/.installed-lock-sha"
  fi
  echo "=== bits-only：web 解包与换上分两次 set -e ssh（不调 deploy_web——它从脚本所在仓构建；不重启 API） ==="
  # tar 失败后 && 链停住、分号后面的换目录照样执行——两次 ssh 之间没有这条路径。
  tar czf - -C "$BITS_SRC/apps/web/dist" . | ssh -i "$KEY" "$SERVER" "set -e; cd $REMOTE_DIR/apps/web && rm -rf dist.next && mkdir -p dist.next && cd dist.next && tar xzf -"
  ssh -i "$KEY" "$SERVER" "set -e; cd $REMOTE_DIR/apps/web && rm -rf dist.prev; [ ! -d dist ] || mv dist dist.prev; mv dist.next dist"
  echo "=== bits-only：install 后只读复查集合（仍不等退出 1——unit 保持停止、锁不删） ==="
  RESTORED2=$(ssh -i "$KEY" "$SERVER" "sudo -u postgres psql -d flowweb -p 5432 -tAc \"SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name;\"" | tr -d '\r' | sed '/^$/d')
  [[ "$RESTORED2" == "$LOCAL_SET" ]] || { echo "install 后集合比对失败——unit 保持停止，restore.lock 保持不删"; exit 1; }
  echo "=== bits-only 完成（unit 仍为 inactive；不 migrate、不 pm2、不 systemctl、未动 scripts/ 与 ecosystem.config.cjs） ==="
}
```

`local BITS_SRC` 与全局 `BITS_SRC` 同名是有意的：函数在旗标校验之后才会被调用，此时全局值已定（缺省在函数内补 `$(pwd)`——`:16` 的 `cd` 之后即脚本所在仓根）。**注意：`deploy_api_bits_only` 会经 `check-ecosystem.mjs` 的 `extractBashFunction` 提取**——闭合 `}` 单独成行、install 那行的 `{ ... }` 配平（配平被打乱=提取失败、锚截到半个函数体）。

- [ ] **Step 5: 接分派 + 参数化 `check-no-testutils-in-dist.mjs`**

`case "$MODE" in` 里的 `api)` 分支改为（`full`/`web`/`ffprobe` 分支保持原样；**`api)` 分派必须是一行**——`check-ecosystem.mjs:198` 用 `/api\)[^\n]*ROLLBACK/` 钉死回滚快路径，`[^\n]` 不跨行，`--bits-only` 分支另起一行会让批末 `pnpm verify` 在 `check-ecosystem` 红、Task 4 自己的单测看不见；下面是完整可 `bash -n` 的形态，实际只替换 `api)` 那一行）：

```bash
case "$MODE" in
  api)  if [[ $BITS_ONLY == 1 ]]; then deploy_api_bits_only; exit 0; fi; if [[ $ROLLBACK == 1 ]]; then echo "=== 快回滚：跳过 preflight/verify/int（事故路径——runbook §5） ==="; deploy_api; else preflight; deploy_api; fi ;;
esac
```

**函数定义行首 `deploy_api_bits_only() {`、闭合 `}` 单独成行、install 那行里的 `{ ... }` 保持配平**——`extractBashFunction`（`check-ecosystem.mjs:45`）把「深度回到 0 但末行不是单独的 `}`」当提取失败，配平被打乱时文本锚会截到半个函数体。

用法串同步补 `--bits-only|--migration-head <name>|--bits-src <绝对路径>`。

`scripts/check-no-testutils-in-dist.mjs`：`const dist = path.join(...)` 那行改为**只认不以 `--` 开头的位置参数**——

```js
// Y7：只认不以 -- 开头的位置参数——verify 链的调用是 `--require-dist`（verify-manifest.mjs），
// 把 argv[2] 直读成路径会把旗标解析成不存在的目录、按「dist 未构建」退出 1，pnpm verify 必红。
const positional = process.argv.slice(2).find((a) => !a.startsWith('--'));
const dist = positional
  ? path.resolve(positional)
  : path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'api', 'dist');
```

**有位置参数时只扫那个目录、不扫 `dist-drill`**（`--bits-only` 不上传 drill 产物；`if (existsSync(distDrill)) walk(distDrill)` 那行收进「无位置参数」分支）。没有位置参数时，`--require-dist`、缺省 dist、`dist-drill` 三条行为保持现状。

- [ ] **Step 6: 跑绿 + 登记 manifest**

Run: `node --test scripts/deploy-sh-bits-only.test.mjs`
Expected: PASS。把 `scripts/deploy-sh-bits-only.test.mjs` 加入 `verify-manifest.mjs:83` 的 `node --test` 列举（按字母序放在 `deploy-sh-pgrestore.test.mjs` 旁）。

- [ ] **Step 7: 提交**

```bash
git add deploy.sh scripts/check-no-testutils-in-dist.mjs scripts/deploy-sh-bits-only.test.mjs scripts/verify-manifest.mjs
git commit -m "feat(deploy): --bits-only --migration-head --bits-src 事故对齐通道（产物源=worktree，preflight 前返回，上传前集合全等，不 migrate/pm2）"
```

---

## Task 5: `scripts/clear-bull-prefix.mjs` + 循环到 0 测试

**Files:**
- Create: `scripts/clear-bull-prefix.mjs`
- Test: `scripts/clear-bull-prefix.test.mjs`
- Modify: `scripts/verify-manifest.mjs:83`

**Interfaces:**
- Produces: `parseRedisUrl(raw) → { host, port, db, password|null }`；`resolveRedisUrl({ env, readEnvFile }) → { raw } | { error }`（环境已有用环境；没有则读 `apps/api/.env` 的 `REDIS_URL=` 行；两处都没有返回 error）；`clearBullPrefix({ scan, del, prefix, log }) → Promise<number>`（返回最后清零轮之前的删除总数；最后再扫一次断言 0）。
- Consumes: `scan(cursor) → Promise<{ cursor: string, keys: string[] }>`；`del(keys) → Promise<number>`。

- [ ] **Step 1: 写红测**

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRedisUrl, resolveRedisUrl, clearBullPrefix } from './clear-bull-prefix.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('parseRedisUrl：库号/口令/缺省', () => {
  assert.deepEqual(parseRedisUrl('redis://localhost:6379/0'), { host: 'localhost', port: 6379, db: 0, password: null });
  assert.deepEqual(parseRedisUrl('redis://:s3cret@127.0.0.1:6380/3'), { host: '127.0.0.1', port: 6380, db: 3, password: 's3cret' });
  assert.equal(parseRedisUrl('redis://127.0.0.1:6379').db, 0, '无库号落 0');
  assert.equal(parseRedisUrl('redis://127.0.0.1:6379').password, null, '无口令=null（不设空串 auth）');
});

test('clearBullPrefix：循环直到一整轮 SCAN 为空；末次复查也走完整轮，最后断言 0', async () => {
  const pages = [
    { cursor: '7', keys: ['bull:a', 'bull:b'] },
    { cursor: '0', keys: ['bull:c'] },
    { cursor: '0', keys: [] },   // 第二轮从头扫：一整轮空 ⇒ 清空循环停
    { cursor: '0', keys: [] },   // 末次复查的一整轮：空页且 cursor=0 ⇒ 0
  ];
  let page = 0;
  const deleted = [];
  const calls = [];
  const n = await clearBullPrefix({
    prefix: 'bull:',
    scan: async (cursor) => { calls.push(cursor); return pages[page++] ?? { cursor: '0', keys: [] }; },
    del: async (keys) => { deleted.push(...keys); return keys.length; },
  });
  assert.deepEqual(deleted, ['bull:a', 'bull:b', 'bull:c']);
  assert.equal(n, 3);
  assert.deepEqual(calls, ['0', '7', '0', '0']);   // 首轮 0→7→0；清空轮 0；末次复查 0
  assert.equal(page, 4);                            // 末次复查取走了第 4 页
});

test('clearBullPrefix：末次复查时游标非 0 的空页要继续走完一整轮，仍在即有键就抛', async () => {
  // 只测「一整轮」语义本身：构造一次清空轮返回空、但末次复查首叶 cursor 非 0 且后续有键。
  const pages = [
    { cursor: '0', keys: [] },              // 清空轮：一整轮空
    { cursor: '9', keys: [] },              // 末次复查第 1 叶：空页但 cursor≠0
    { cursor: '0', keys: ['bull:late'] },   // 末次复查第 2 叶：仍有键
  ];
  let page = 0;
  await assert.rejects(() => clearBullPrefix({
    prefix: 'bull:',
    scan: async () => pages[page++] ?? { cursor: '0', keys: [] },
    del: async (keys) => keys.length,
  }), /bull:\* 仍有 1 键/);
});

test('脚本源不含 flush，且只按前缀 scan', () => {
  const src = readFileSync(path.join(ROOT, 'scripts/clear-bull-prefix.mjs'), 'utf8');
  assert.ok(!/flushdb|flushall/i.test(src), '禁任何 flush');
  assert.match(src, /scan\(/, '必须用 SCAN');
  assert.match(src, /MATCH.*bull:/, '必须按 bull 前缀 MATCH');
});

test('resolveRedisUrl：环境已有用环境；环境没有读 apps/api/.env；两处都没有报错——不打印口令', () => {
  const line = 'REDIS_URL=redis://:s3cret@127.0.0.1:6379/2';
  const envOnly = resolveRedisUrl({ env: { REDIS_URL: 'redis://h:6379/1' }, readEnvFile: () => { throw new Error('不应读文件'); } });
  assert.equal(envOnly.raw, 'redis://h:6379/1', '环境已有就不读文件');
  const fileOnly = resolveRedisUrl({ env: {}, readEnvFile: () => line });
  assert.equal(fileOnly.raw, 'redis://:s3cret@127.0.0.1:6379/2', '环境缺则读 .env 的 REDIS_URL 行');
  assert.equal(resolveRedisUrl({ env: {}, readEnvFile: () => null }).error, 'no-redis-url', '两处都没有=报错（CLI 按此退出 2）');
});
```

- [ ] **Step 2: 跑红**

Run: `node --test scripts/clear-bull-prefix.test.mjs`
Expected: FAIL——模块不存在。

- [ ] **Step 3: 实现**

**脚本整个文件（源码、注释、字符串）不得出现 `flushdb`/`flushall` 两词**——测试是整文件匹配，注释里写了就会让自己的绿测红；注释写「禁止整库清空」。

```js
#!/usr/bin/env node
// Y7：事故恢复清 BullMQ 键——循环 SCAN MATCH bull:*，每批 DEL，直到一整轮为空；最后再扫一次断言 0。
// 禁止整库清空（同一 REDIS_URL 上还有认证键）；禁按 queue.constants 点名（team/storyboard 队列不在其中）。
// REDIS_URL 自己找：环境已有就用它；没有则读 apps/api/.env 的 REDIS_URL= 行（不打印口令——
// 事故第 9 步是 systemctl stop 之后手工执行，systemd 的环境注入不在）。
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function parseRedisUrl(raw) {
  const u = new URL(raw);
  return {
    host: u.hostname || '127.0.0.1',
    port: Number(u.port || 6379),
    db: u.pathname && u.pathname !== '/' ? Number(u.pathname.slice(1)) : 0,
    password: u.password ? decodeURIComponent(u.password) : null,
  };
}

/** 环境已有用环境；没有则读 apps/api/.env 的 REDIS_URL= 行（只把值放进进程环境，不打印）。
 *  两处都没有返回 { error }——CLI 按此退出 2。deps 可注入（env/readEnvFile），测试不碰真文件。
 *  注意 ?? 的优先级低于调用：必须先决定函数再调用——`readEnvFile ?? (() => {...})()` 在传入
 *  注入函数时会把函数本身当成返回值，测试夹具必红。 */
function readRedisUrlFromApiEnv() {
  const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../apps/api/.env');
  let text; try { text = readFileSync(envPath, 'utf8'); } catch { return null; }
  const line = text.split('\n').find((l) => l.startsWith('REDIS_URL='));
  return line ? line.slice('REDIS_URL='.length).trim().replace(/^"|"$/g, '') : null;
}

export function resolveRedisUrl({ env = process.env, readEnvFile } = {}) {
  if (env.REDIS_URL) return { raw: env.REDIS_URL };
  const read = readEnvFile ?? readRedisUrlFromApiEnv;
  const raw = read();
  if (!raw) return { error: 'no-redis-url' };
  return { raw };
}

/** 循环到一整轮 SCAN 结果为空。scan(cursor)→{cursor,keys}；del(keys)→删除数。返回总删除数。
 *  末次复查也走「游标走回 0 的一整轮」——空页且 cursor 非 0 时后面还有键。 */
export async function clearBullPrefix({ scan, del, prefix = 'bull:', log = () => {} }) {
  let total = 0;
  for (;;) {
    let cursor = '0';
    let roundKeys = 0;
    do {
      const { cursor: next, keys } = await scan(cursor);
      cursor = next;
      roundKeys += keys.length;
      if (keys.length) total += await del(keys);
    } while (cursor !== '0');
    log(`scan round: ${roundKeys} keys, total deleted ${total}`);
    if (roundKeys === 0) break;
  }
  let cursor = '0';
  do {
    const page = await scan(cursor);
    if (page.keys.length !== 0) throw new Error(`bull:* 仍有 ${page.keys.length} 键（清零失败）`);
    cursor = page.cursor;
  } while (cursor !== '0');
  return total;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const resolved = resolveRedisUrl();
  if (resolved.error) { console.error('缺 REDIS_URL（环境与 apps/api/.env 都没有）'); process.exit(2); }
  const { host, port, db, password } = parseRedisUrl(resolved.raw);
  const require = createRequire(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../apps/api/package.json'));
  const { default: Redis } = require('ioredis');          // 锚 apps/api 依赖（root 无 ioredis）
  const redis = new Redis({ host, port, db, ...(password ? { password } : {}) });
  redis.on('error', (e) => { console.error(`redis error: ${e.message}`); process.exitCode = 2; });
  clearBullPrefix({
    scan: async (cursor) => {
      const [next, keys] = await redis.scan(cursor, 'MATCH', 'bull:*', 'COUNT', 500);
      return { cursor: next, keys };
    },
    del: async (keys) => redis.del(...keys),
    log: (m) => console.log(m),
  }).then((n) => { console.log(`clear-bull-prefix: 删除 ${n} 键，bull:* = 0`); redis.quit(); })
    .catch((e) => { console.error(`clear-bull-prefix FAIL: ${e.message}`); process.exitCode = 1; redis.quit(); });
}
```

- [ ] **Step 4: 跑绿 + 登记**

Run: `node --test scripts/clear-bull-prefix.test.mjs`
Expected: PASS。把测试文件加入 `verify-manifest.mjs:83` 列举。

- [ ] **Step 5: 提交**

```bash
git add scripts/clear-bull-prefix.mjs scripts/clear-bull-prefix.test.mjs scripts/verify-manifest.mjs
git commit -m "feat(ops): clear-bull-prefix 循环 SCAN+DEL 到空（REDIS_URL 自读环境或 apps/api/.env，禁 flush，末次断言 0）"
```

---

## Task 6: 巡检四条 finding（含 `pg-archiver-stalled`）

**Files:**
- Modify: `scripts/check-collab-health.mjs`（`runCheck` 采集 + `evaluate` 判定）
- Modify: `scripts/check-collab-health.test.mjs`（夹具 + 四条用例 + 「两项采集各自独立」夹具；三处空断言不动）
- Modify: `scripts/collab-health-thresholds.mjs`（如需新常量）

**Interfaces:**
- Produces: `runCheck(opts)` 新增可选注入 `archiver: () => Promise<{ failedCount: number, lastArchivedAtMs: number|null, archiveTimeoutS: number, checkpointTimeoutS: number }>` 与 `backups: () => Promise<{ dailyMaxMtimeMs: number|null, baseMaxMtimeMs: number|null }>`；缺省实现用 `execFileSync` psql + `fs` stat。
- Produces: `evaluate(sample, last, now, env)` 消费 `sample.archive` / `sample.backups`。
- finding 名：`pg-archiver-failed`、`pg-archiver-stalled`、`backup-age`、`base-backup-age`、`backup-observability-unavailable`。

- [ ] **Step 1: 改测试夹具（一处包装，保持三处空断言）**

`check-collab-health.test.mjs` 顶部：`import { parsePromText, evaluate, runCheck as runCheckReal } from './check-collab-health.mjs';`，加：

```js
/** Y7：健康基建默认夹具——归档增量 0、last_archived 60s 前、daily/base 1h 前。 */
const runCheck = (opts) => runCheckReal({
  archiver: async () => ({ failedCount: 0, lastArchivedAtMs: opts.now - 60_000, archiveTimeoutS: 300, checkpointTimeoutS: 300 }),
  backups: async () => ({ dailyMaxMtimeMs: opts.now - 3_600_000, baseMaxMtimeMs: opts.now - 3_600_000 }),
  ...opts,
});
```

- [ ] **Step 2: 写红测（四条）**

```js
test('pg-archiver-failed：窗口增量 >0 记 P1；回落只重基线', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const base = (now, failedCount) => ({ now, stateDir, env: {}, smsSender: async () => {}, archiver: async () => ({ failedCount, lastArchivedAtMs: now - 60_000, archiveTimeoutS: 300, checkpointTimeoutS: 300 }), fetchImpl: makeFetch({ metricsText: promText() }) });
  await runCheck(base(1_000_000, 0));
  const r = await runCheck(base(1_300_000, 2));
  assert.ok(r.findings.some((f) => f.check === 'pg-archiver-failed' && f.level === 'P1'));
  const back = await runCheck(base(1_600_000, 1));
  assert.ok(!back.findings.some((f) => f.check === 'pg-archiver-failed'), '计数回落只重基线');
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('pg-archiver-stalled：last_archived_time 为空记 insuff 不记告警；prev === undefined 才是首跑；prev 为 0 不是首跑；增量 0 且超阈值才 P1', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const mk = (now, failedCount, lastArchivedAtMs) => ({ now, stateDir, env: {}, smsSender: async () => {}, archiver: async () => ({ failedCount, lastArchivedAtMs, archiveTimeoutS: 300, checkpointTimeoutS: 300 }), fetchImpl: makeFetch({ metricsText: promText() }) });
  const first = await runCheck(mk(1_000_000, 0, 1_000_000 - 60_000));        // 首跑：prev 未定义（last_archived_time 有值）⇒ insuff
  assert.ok(first.findings.some((f) => f.check === 'pg-archiver-stalled' && f.insufficient), '首跑基线 insuff');
  const nullAgain = await runCheck(mk(1_300_000, 0, null));                    // 基线已在，但 last_archived_time 为空
  assert.ok(nullAgain.findings.some((f) => f.check === 'pg-archiver-stalled' && f.insufficient), '为空仍是 insuff');
  assert.ok(!nullAgain.findings.some((f) => f.check === 'pg-archiver-stalled' && !f.insufficient), '为空不记告警');
  const ok = await runCheck(mk(1_600_000, 0, 1_600_000 - 60_000));
  assert.ok(!ok.findings.some((f) => f.check === 'pg-archiver-stalled'));
  const stalled = await runCheck(mk(1_900_000, 0, 1_900_000 - 700_000));      // 700s > 2×300，failed_count 仍 0
  assert.ok(stalled.findings.some((f) => f.check === 'pg-archiver-stalled' && f.level === 'P1' && !f.insufficient));
  assert.ok(!stalled.findings.some((f) => f.check === 'pg-archiver-failed' && !f.insufficient), '基线 0 不是首跑——不得与失败增量同报');
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('两项采集各自独立：归档采集抛错、备份未过期 ⇒ 只有 observability 没有 backup-age；备份采集抛错、归档健康 ⇒ 只有 observability，归档不告', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const now = 1_000_000;
  const base = { now, stateDir, env: {}, smsSender: async () => {}, fetchImpl: makeFetch({ metricsText: promText() }) };
  const a = await runCheck({ ...base,
    archiver: async () => { throw new Error('psql: command not found'); },
    backups: async () => ({ dailyMaxMtimeMs: now - 3_600_000, baseMaxMtimeMs: now - 3_600_000 }) });
  assert.ok(a.findings.some((f) => f.check === 'backup-observability-unavailable' && f.level === 'P1'));
  assert.ok(!a.findings.some((f) => f.check === 'backup-age' || f.check === 'base-backup-age'), '备份时间未过期不得告 age');
  assert.ok(!a.findings.some((f) => f.check === 'pg-archiver-failed' || f.check === 'pg-archiver-stalled'), '归档无数据不合成告警');
  const b = await runCheck({ ...base,
    backups: async () => { throw new Error('EACCES'); },
    archiver: async () => ({ failedCount: 0, lastArchivedAtMs: now - 60_000, archiveTimeoutS: 300, checkpointTimeoutS: 300 }) });
  assert.ok(b.findings.some((f) => f.check === 'backup-observability-unavailable'));
  assert.ok(!b.findings.some((f) => f.check.startsWith('pg-archiver') && !f.insufficient), '归档按自己的数据判定——健康即不告');
  fs.rmSync(stateDir, { recursive: true, force: true });
});

test('backup-age/base-backup-age：超 26h 或无文件记 P1；未过期不告', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-health-'));
  const mk = (now, dailyMaxMtimeMs, baseMaxMtimeMs) => ({ now, stateDir, env: {}, smsSender: async () => {}, backups: async () => ({ dailyMaxMtimeMs, baseMaxMtimeMs }), fetchImpl: makeFetch({ metricsText: promText() }) });
  await runCheck(mk(1_000_000, 1_000_000 - 3_600_000, 1_000_000 - 3_600_000));
  const old = await runCheck(mk(1_300_000, 1_000_000 - 27 * 3_600_000, 1_000_000 - 27 * 3_600_000));
  assert.ok(old.findings.some((f) => f.check === 'backup-age' && f.level === 'P1'));
  assert.ok(old.findings.some((f) => f.check === 'base-backup-age' && f.level === 'P1'));
  const none = await runCheck(mk(1_600_000, null, null));
  assert.ok(none.findings.some((f) => f.check === 'backup-age'));
  assert.ok(none.findings.some((f) => f.check === 'base-backup-age'));
  fs.rmSync(stateDir, { recursive: true, force: true });
});
```

- [ ] **Step 3: 跑红**

Run: `node --test scripts/check-collab-health.test.mjs`
Expected: FAIL——四条用例找不到 finding；同时确认三处空断言仍为绿（`runCheck` 包装供足夹具）。

- [ ] **Step 4: 实现采集（`runCheck`）**

在 `runCheck` 的 `evaluate(...)` 调用前加：

```js
  const archiverQuery = opts.archiver ?? (() => {
    // 阈值读 pg_settings.setting（纯秒整数）；SHOW 返回 '5min' 形态不能直接参与算术。
    const out = execFileSync('/usr/bin/psql', ['-tA', '-F', '|', '-c',
      "SELECT (SELECT setting FROM pg_settings WHERE name='archive_timeout'), (SELECT setting FROM pg_settings WHERE name='checkpoint_timeout'), failed_count, COALESCE(extract(epoch from last_archived_time)*1000, '') FROM pg_stat_archiver"],
      { encoding: 'utf8', env: { ...process.env, PGHOST: process.env.PGHOST ?? '127.0.0.1', PGPORT: process.env.PGPORT ?? '5432', PGDATABASE: process.env.PGDATABASE ?? 'flowweb', PGUSER: process.env.PGUSER ?? 'flowweb_backup' }, timeout: 10_000 }).trim();
    const [aT, cT, failed, lastMs] = out.split('|');
    return { failedCount: Number(failed), lastArchivedAtMs: lastMs ? Number(lastMs) : null, archiveTimeoutS: Number(aT), checkpointTimeoutS: Number(cT) };
  });
  const backupsQuery = opts.backups ?? (() => {
    const dir = env.COLLAB_HEALTH_BACKUP_DIR ?? '/home/ubuntu/backups';
    const maxMtime = (prefix, suffix) => {
      let best = null;
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!f.name.startsWith(prefix) || !f.name.endsWith(suffix)) continue;
        const t = fs.statSync(path.join(dir, f.name)).mtimeMs;   // base-* 是目录——用 stat 不筛类型
        if (best === null || t > best) best = t;
      }
      return best;
    };
    return { dailyMaxMtimeMs: maxMtime('daily-', '.dump'), baseMaxMtimeMs: maxMtime('base-', '') };
  });
  let archive = null; let backups = null; let opsError = null;
  // 两项采集各自 try/catch——psql 失败不拖累备份年龄判定（反之亦然），合并成一个 else 会把
  // 「psql 挂了但 daily/base 都在」这种健康路径判死。
  try { archive = await archiverQuery(); } catch (e) { opsError = `archiver: ${e?.message ?? e}`; }
  try { backups = await backupsQuery(); } catch (e) { opsError = `${opsError ? opsError + '; ' : ''}backups: ${e?.message ?? e}`; }
  // 现有 evaluate 入参（metricsOk/metrics/readyOk/ready/workerOk/workerMetrics/workerSkipped）逐字保留，追加三键：
  const { findings, nextLast } = evaluate({ metricsOk, metrics, readyOk, ready, workerOk, workerMetrics, workerSkipped, archive, backups, opsError }, last, now, env);
```

`execFileSync` 需在文件头 import。`base-*` 是目录，`isFile()` 会把目录排除——改成 `f.isDirectory() || f.isFile()` 并用 stat mtime。

- [ ] **Step 5: 实现判定（`evaluate`）**

放在 metrics 段之后：

```js
  // —— Y7：备份/归档观测面（纯输入——sample.archive / sample.backups / sample.opsError） ——
  // 两个维度各自判定：opsError 只证明「有采集失败」，不阻止另一维用已有数据判定。
  if (sample.opsError) {
    findings.push({ check: 'backup-observability-unavailable', level: 'P1', detail: `psql/备份目录不可用：${sample.opsError}（runbook §6 处置）` });
  }
  const ar = sample.archive;
  if (ar) {
    const key = 'pg_stat_archiver.failed_count';
    const prev = last?.counters?.[key];
    nextLast.counters[key] = ar.failedCount;
    if (prev === undefined) {   // 首跑基线——prev=0 也是「有基线」，不能用 !prev
      findings.push(insuff('pg-archiver-failed', `首跑基线（failed_count=${ar.failedCount}）`));
    } else if (ar.failedCount < prev) {
      // 计数回落只重基线（nextLast 已更新）
    } else if (ar.failedCount - prev > 0) {
      findings.push({ check: 'pg-archiver-failed', level: 'P1', detail: `failed_count 增量 ${ar.failedCount - prev}（archive_command 失败——WAL 无法回收）` });
    }

    const stallMs = 2 * Math.max(ar.archiveTimeoutS, ar.checkpointTimeoutS) * 1000;   // 秒→毫秒，源=pg_settings.setting
    if (ar.lastArchivedAtMs === null) {
      findings.push(insuff('pg-archiver-stalled', '尚无 last_archived_time'));
    } else if (prev === undefined) {
      findings.push(insuff('pg-archiver-stalled', '首跑基线'));
    } else if (ar.failedCount === prev && now - ar.lastArchivedAtMs > stallMs) {
      findings.push({ check: 'pg-archiver-stalled', level: 'P1', detail: `last_archived ${Math.floor((now - ar.lastArchivedAtMs) / 1000)}s 前 > 2×max(${ar.archiveTimeoutS},${ar.checkpointTimeoutS})s 且 failed_count 无增量` });
    }
  }
  const bk = sample.backups;
  if (bk) {   // 备份目录采集独立于 psql——psql 挂了这里照常判
    const age = (ms) => (ms === null ? null : now - ms);
    const d = age(bk.dailyMaxMtimeMs); const b = age(bk.baseMaxMtimeMs);
    if (d === null) findings.push({ check: 'backup-age', level: 'P1', detail: '无 daily-*.dump（pg-dump-daily.sh 未跑成）' });
    else if (d > 26 * 3_600_000) findings.push({ check: 'backup-age', level: 'P1', detail: `最新 daily-*.dump 已 ${Math.floor(d / 3_600_000)}h（>26h）` });
    if (b === null) findings.push({ check: 'base-backup-age', level: 'P1', detail: '无 base-*（pg-basebackup-daily.sh 未跑成）' });
    else if (b > 26 * 3_600_000) findings.push({ check: 'base-backup-age', level: 'P1', detail: `最新 base-* 已 ${Math.floor(b / 3_600_000)}h（>26h）` });
  }
```

- [ ] **Step 6: 跑绿（含三处空断言）**

Run: `node --test scripts/check-collab-health.test.mjs`
Expected: 全绿；`:266/416/426` 三处 `deepEqual(findings, [])` 未改且为真。

- [ ] **Step 7: 提交**

```bash
git add scripts/check-collab-health.mjs scripts/check-collab-health.test.mjs scripts/collab-health-thresholds.mjs
git commit -m "feat(health): 四条备份/归档 finding（failed/stalled/backup-age/base-age）+ 纯输入夹具（三处空断言保持）"
```

---

## Task 7: dump 与迁移前备份改环境变量（DSN 不进命令行）

**Files:**
- Modify: `scripts/pg-dump-daily.sh:26-42`
- Modify: `deploy.sh:145`
- Test: `scripts/deploy-sh-pgrestore.test.mjs`

- [ ] **Step 1: 写红测**

```js
test('pg_dump 不使用 DATABASE_URL 命令行；dump 与迁移前备份走 PGUSER=flowweb_backup + .pgpass', () => {
  const dump = readFileSync(path.join(ROOT, 'scripts/pg-dump-daily.sh'), 'utf8');
  assert.ok(!dump.includes('pg_dump -Fc "$DSN"'), 'dump 脚本不得把 DSN 拼进命令行');
  assert.ok(!/DATABASE_URL=/.test(dump), 'dump 脚本不再读 DATABASE_URL');
  assert.match(dump, /PGUSER:-flowweb_backup/);
  assert.match(dump, /PGHOST/);
  const pre = SH.split('\n').find((l) => l.includes('pre-migrate-'));
  assert.ok(pre && pre.includes('PGUSER=flowweb_backup'), 'deploy.sh ② 迁移前备份改用备份角色');
  assert.ok(pre && !/pg_dump -Fc "\$DSN"/.test(pre), 'deploy.sh ② 不再拼 DSN');
});
```

- [ ] **Step 2: 跑红**

Run: `node --test scripts/deploy-sh-pgrestore.test.mjs`
Expected: FAIL。

- [ ] **Step 3: 实现 dump 脚本**

删 `ENV_FILE`/`DSN` 两段，替换为：

```bash
# Y7：连接参数走环境变量（不进命令行、不读 DATABASE_URL），口令只走 ~/.pgpass（0600）。
export PGHOST=${PGHOST:-127.0.0.1}
export PGPORT=${PGPORT:-5432}
export PGDATABASE=${PGDATABASE:-flowweb}
export PGUSER=${PGUSER:-flowweb_backup}
```

`pg_dump -Fc "$DSN" -f "$TMP"` 改 `pg_dump -Fc -f "$TMP"`。其余保留滚动/水位逻辑。

- [ ] **Step 4: 实现 deploy.sh ②**

```bash
  ssh -i "$KEY" "$SERVER" 'mkdir -p ~/backups && PGHOST=127.0.0.1 PGPORT=5432 PGDATABASE=flowweb PGUSER=flowweb_backup pg_dump -Fc -f ~/backups/pre-migrate-$(date +%Y%m%d%H%M%S).dump && ls -t ~/backups/pre-migrate-*.dump | tail -n +6 | xargs -r rm'
```

- [ ] **Step 5: 跑绿**

Run: `node --test scripts/deploy-sh-pgrestore.test.mjs && bash -n scripts/pg-dump-daily.sh && bash -n deploy.sh`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add scripts/pg-dump-daily.sh deploy.sh scripts/deploy-sh-pgrestore.test.mjs
git commit -m "fix(backup): dump 与迁移前备份改 PGHOST/PGPORT/PGDATABASE/PGUSER=flowweb_backup（口令只走 .pgpass）"
```

---

## Task 8: `scripts/pg-basebackup-daily.sh`

**Files:**
- Create: `scripts/pg-basebackup-daily.sh`
- Test: `scripts/deploy-sh-pgrestore.test.mjs`（文本锚 + `bash -n`）

**Interfaces:**
- Produces: 每日基础备份，`~/backups/base-<ts>/`；失败留 `.base-<ts>.partial`；保留 2 份；对最老 base 的起始段跑 `pg_archivecleanup`（**二进制缺失即 die——cron 的 `PATH=/usr/bin:/bin` 上没有它，裸调用失败会让 WAL 按约 4.6GB/天无声涨到盘满**；命令失败只警告）。

- [ ] **Step 1: 写红测**

```js
test('pg-basebackup-daily.sh 契约：-Fp -X stream、无 --no-slot、.partial 转正、24hex 解析、保留 2、archivecleanup、先清 .partial 再探水位、连接只走环境变量', () => {
  const p = path.join(ROOT, 'scripts/pg-basebackup-daily.sh');
  const s = readFileSync(p, 'utf8');
  assert.match(s, /pg_basebackup -D "\$PARTIAL" -Fp -X stream/);
  assert.ok(!s.includes('--no-slot'), '不加 --no-slot（wal_keep_size=0 会让长备份失败）');
  assert.ok(!s.includes('--dbname'), '连接只走 PGHOST/PGPORT/PGDATABASE/PGUSER——不带 --dbname/URL');
  assert.ok(!/DATABASE_URL/.test(s), '不读 DATABASE_URL');
  assert.match(s, /PGUSER:-flowweb_backup/);
  assert.match(s, /START WAL LOCATION/);
  assert.match(s, /\^\[0-9A-F\]\{24\}|\[0-9A-F\]\{24\}/, '24 位段名解析');
  assert.match(s, /KEEP_BASE=2|保留 2/);
  assert.match(s, /pg_archivecleanup/);
  assert.match(s, /ARCHIVECLEANUP/, 'archivecleanup 走变量+兜底路径（cron PATH=/usr/bin:/bin 上没有它）');
  assert.match(s, /die "pg_archivecleanup 不在 PATH，也不在 \/usr\/lib\/postgresql\/16\/bin/, '二进制缺失即 die、不开始备份');
  assert.match(s, /85/, '水位门');
  const rmAt = s.indexOf('rm -rf "$BACKUP_DIR"/.base-*.partial');
  const probeAt = s.indexOf('used=$(df --output=pcent');
  assert.ok(rmAt >= 0 && probeAt >= 0 && rmAt < probeAt, '先 rm .partial 再探水位——失败的 plain 目录自己就能顶过 85%，先探测后删除会让下一次运行永远删不掉它');
  assert.match(s, /\[\[ \$used =~ \^\[0-9\]\+\$ \]\] \|\| die/, 'used 不是整数就 die（探测失败不当成 0）');
  assert.ok(!/used=0\b/.test(s), '不得把 used 设成 0 继续');
  assert.match(s, /\.partial/);
  execFileSync('bash', ['-n', p]);
});
```

- [ ] **Step 2: 跑红**

Run: `node --test scripts/deploy-sh-pgrestore.test.mjs`
Expected: FAIL——文件不存在。

- [ ] **Step 3: 实现**

脚本骨架（保留既有脚本的错误处理风格）：

```bash
#!/usr/bin/env bash
# scripts/pg-basebackup-daily.sh — Y7：每日 plain 基础备份（-Fp -X stream，先 .partial 后转正）。
set -euo pipefail
BACKUP_DIR=${BACKUP_DIR:-$HOME/backups}
WATERMARK_PCT=${WATERMARK_PCT:-85}
KEEP_BASE=2
export PGHOST=${PGHOST:-127.0.0.1} PGPORT=${PGPORT:-5432} PGDATABASE=${PGDATABASE:-flowweb} PGUSER=${PGUSER:-flowweb_backup}
log() { echo "[$(date '+%F %T')] $*"; }
die() { log "ERROR $*"; exit 1; }

mkdir -p "$BACKUP_DIR"
# 先删上次的 .partial 再探水位（顺序是判据）：失败的 plain 目录有一整份数据目录那么大，
# 自己就能把盘顶过 85%——先探测后删除会让下一次运行永远删不掉它。此时 .partial 已清空，
# die 不会遗留新的。
rm -rf "$BACKUP_DIR"/.base-*.partial
# 磁盘探测失败即退出（与 pg-dump-daily.sh:54-55、deploy.sh --bits-only 同一句）：used 不是整数或超水位就 die，
# 不删 WAL、不删已完成的 base、不开始备份。|| true 是为了让 die 的消息可见（df 失败经 pipefail 会静默退出）。
used=$(df --output=pcent "$BACKUP_DIR" 2>/dev/null | tail -1 | tr -dc '0-9' || true)
[[ $used =~ ^[0-9]+$ ]] || die "磁盘水位探测失败（used='${used}'）——fail-closed：不删 WAL、不删已完成 base、不开始备份"
(( used <= WATERMARK_PCT )) || die "磁盘 ${used}%>${WATERMARK_PCT}%——不删 WAL、不删已完成 base"
TS=$(date +%Y%m%d%H%M%S)
PARTIAL=$BACKUP_DIR/.base-$TS.partial
FINAL=$BACKUP_DIR/base-$TS
pg_basebackup -D "$PARTIAL" -Fp -X stream || die "pg_basebackup 失败（保留 $PARTIAL 排障）"
label=$PARTIAL/backup_label
[[ -f $label ]] || die "缺 backup_label——不猜段名、不删 WAL"
seg=$(sed -n 's/.*START WAL LOCATION:.*(file \([0-9A-F]\{24\}\).*/\1/p' "$label" | head -1)
[[ $seg =~ ^[0-9A-F]{24}$ ]] || die "START WAL LOCATION 解析失败（不猜段名、不删 WAL）"
mv "$PARTIAL" "$FINAL"
log "base 发布：$FINAL（起始段 $seg）"
# 发布成功后收到 KEEP_BASE 份（.partial 不算）
mapfile -t BASES < <(find "$BACKUP_DIR" -maxdepth 1 -type d -name 'base-*' | LC_ALL=C sort)
if (( ${#BASES[@]} > KEEP_BASE )); then
  printf '%s\n' "${BASES[@]:0:${#BASES[@]}-KEEP_BASE}" | while read -r old; do rm -rf "$old"; done
fi
mapfile -t BASES < <(find "$BACKUP_DIR" -maxdepth 1 -type d -name 'base-*' | LC_ALL=C sort)
[[ ${#BASES[@]} -gt 0 ]] || die "base-* 族为空（不应发生）"
oldest=${BASES[0]}
oldest_label=$oldest/backup_label
oldest_seg=$(sed -n 's/.*START WAL LOCATION:.*(file \([0-9A-F]\{24\}\).*/\1/p' "$oldest_label" | head -1)
if [[ $oldest_seg =~ ^[0-9A-F]{24}$ ]]; then
  # 二进制缺失即 die：cron 的 PATH=/usr/bin:/bin 上没有 pg_archivecleanup（Debian 装在 /usr/lib/postgresql/16/bin），
  # 裸调用失败会让每天的 base 仍报成功、WAL 按约 4.6GB/天无声涨，要等 archive_command 因磁盘满失败才红。
  # 命令失败（段名、权限）维持只警告、不多删。
  ARCHIVECLEANUP=$(command -v pg_archivecleanup || true)
  [[ -n "$ARCHIVECLEANUP" && -x "$ARCHIVECLEANUP" ]] || ARCHIVECLEANUP=/usr/lib/postgresql/16/bin/pg_archivecleanup
  [[ -x "$ARCHIVECLEANUP" ]] || die "pg_archivecleanup 不在 PATH，也不在 /usr/lib/postgresql/16/bin——不开始备份"
  "$ARCHIVECLEANUP" /var/lib/postgresql/wal-archive "$oldest_seg" || log "WARNING pg_archivecleanup 失败（只多留 WAL）"
fi
log "done OK：$FINAL"
```

- [ ] **Step 4: 跑绿**

Run: `node --test scripts/deploy-sh-pgrestore.test.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add scripts/pg-basebackup-daily.sh scripts/deploy-sh-pgrestore.test.mjs
git commit -m "feat(backup): pg-basebackup-daily.sh（-Fp -X stream/.partial 发布/24hex 解析/保留 2/archivecleanup/85% 门）"
```

---

## Task 9: PITR drop-in 模板 + 退役旧模板

**Files:**
- Create: `deploy/postgres/99-y7-pitr.conf`
- Delete: `deploy/postgres/pitr-template.conf`
- Modify: `docs/superpowers/deploy-server-profile-2026-10.md:245`、`docs/superpowers/full-stack-backup.md:63`（T11 统一改写时一并处理；本任务只加文件与文本锚测试）
- Test: `scripts/deploy-sh-pgrestore.test.mjs`

- [ ] **Step 1: 写红测**

```js
test('99-y7-pitr.conf：archive_mode/timeout；文件 sync 在 mv 前、目录 sync 只有一处且在 fi 之后；旧模板已退役', () => {
  const p = path.join(ROOT, 'deploy/postgres/99-y7-pitr.conf');
  const s = readFileSync(p, 'utf8');
  assert.match(s, /^wal_level = replica$/m);
  assert.match(s, /^archive_mode = on$/m);
  assert.match(s, /^archive_timeout = 300$/m);
  const cmd = s.split('\n').find((l) => l.startsWith('archive_command ='));
  assert.ok(cmd, 'archive_command 必须在');
  const fileSyncAt = cmd.indexOf('/bin/sync "$F.tmp"');
  const mvAt = cmd.indexOf('/bin/mv "$F.tmp" "$F"');
  const fiAt = cmd.indexOf('; fi && ');
  const dirSyncAt = cmd.indexOf('/bin/sync /var/lib/postgresql/wal-archive');
  assert.ok(fileSyncAt > 0 && mvAt > fileSyncAt, '文件 sync 必须早于 mv');
  assert.ok(fiAt > mvAt && dirSyncAt > fiAt, '目录 sync 必须在 fi 之后（cmp 成功也刷目录）');
  assert.equal(cmd.split('/bin/sync /var/lib/postgresql/wal-archive').length - 1, 1, '目录 sync 只有一处');
  assert.ok(!/\/bin\/mv "\$F\.tmp" "\$F" && \/bin\/sync/.test(cmd), '目录 sync 不许挂在 mv 的 && 链上（那是 else 里的旧形态）');
  assert.ok(!existsSync(path.join(ROOT, 'deploy/postgres/pitr-template.conf')), '旧模板删除');
});
```

- [ ] **Step 2: 跑红**

Run: `node --test scripts/deploy-sh-pgrestore.test.mjs`
Expected: FAIL——文件不存在。

- [ ] **Step 3: 实现**

`scripts/deploy-sh-pgrestore.test.mjs` 头部的 `import { readFileSync } from 'node:fs'` 改为 `import { readFileSync, existsSync } from 'node:fs'`（现有文件只 import 了 `readFileSync`）。

新建 `deploy/postgres/99-y7-pitr.conf`（内容逐字取 spec §3.2 四行 + 头注说明安装位置）：

```
# deploy/postgres/99-y7-pitr.conf — Y7 PITR drop-in（安装到 /etc/postgresql/16/main/conf.d/）
wal_level = replica
archive_mode = on
archive_timeout = 300
archive_command = 'F="/var/lib/postgresql/wal-archive/%f"; if [ -f "$F" ]; then /usr/bin/cmp -s "%p" "$F"; else /bin/cp "%p" "$F.tmp" && /bin/sync "$F.tmp" && /bin/mv "$F.tmp" "$F"; fi && /bin/sync /var/lib/postgresql/wal-archive'
```

删除 `deploy/postgres/pitr-template.conf`。

- [ ] **Step 4: 跑绿 + 引用检索**

Run: `node --test scripts/deploy-sh-pgrestore.test.mjs && grep -rn "pitr-template" docs scripts deploy .github || true`
Expected: PASS；剩余引用只允许在历史 spec/plan 与 `deploy-server-profile-2026-10.md`（T11 处理）。

- [ ] **Step 5: 提交**

```bash
git add deploy/postgres/99-y7-pitr.conf deploy/postgres/pitr-template.conf scripts/deploy-sh-pgrestore.test.mjs
git commit -m "feat(pitr): 99-y7-pitr.conf drop-in（文件 sync 在 mv 前、目录 sync 在 fi 之后用 && 接上）+ 退役 pitr-template.conf"
```

---

## Task 10: unit `MemoryMax=2200M` + 文本口径

**Files:**
- Modify: `deploy/flowweb-pm2.service:13-14/19/35`
- Modify: `docs/superpowers/collab-ops-runbook.md`（§1.1/§9.2 的 1150M 与 `:75` 的 nice 段）

- [ ] **Step 1: 写红测**

```js
test('unit MemoryMax=2200M（2306867200）；nice 段不再是「禁删」；runbook 现行核对值同步', () => {
  const unit = readFileSync(path.join(ROOT, 'deploy/flowweb-pm2.service'), 'utf8');
  assert.match(unit, /^MemoryMax=2200M$/m);
  assert.ok(!unit.includes('MemoryMax=1150M'));
  assert.match(unit, /2306867200/);
  const runbook = readFileSync(path.join(ROOT, 'docs/superpowers/collab-ops-runbook.md'), 'utf8');
  assert.ok(!runbook.includes('禁删'), 'runbook 不再把 nice 写成禁删');
  assert.ok(!runbook.includes('MemoryMax=1150M'));
  assert.ok(!runbook.includes('1205862400'), 'runbook 现行核对值不得仍是旧机 1150M 的字节数（旧机 1967MB 的 T32 段落是历史叙述，现行 §1.1 核对命令必须写本机的 2306867200）');
  assert.ok(/2306867200/.test(runbook), 'runbook 的 systemctl show 期望值必须写 2306867200');
});
```

- [ ] **Step 2: 跑红**

Run: `node --test scripts/deploy-sh-pgrestore.test.mjs`
Expected: FAIL。

- [ ] **Step 3: 实现**

unit `:35` → `MemoryMax=2200M`；`:13-14` 算式注改成三句稳态口径（p95 230+197+77；4K ffmpeg 1411 峰值合计约 1915 < 2200；两进程同时 1G+ffmpeg=第二层 cgroup 兜底）；`:19` 方案 B 登记改「触发条件=媒体面真实流量」。runbook §1.1/§9.2 的 `1150M`/`1205862400` 与新三句同步——**现行 `systemctl show` 核对命令的期望值写本机的 `2306867200`**；T32 那段旧机 1967MB 的实测保留为历史叙述（只动现行核对命令，不重写历史段）；`:75` 改为「pm2 7.0.3 不应用 `nice`，字段与断言已删除；CPU 隔离未做；方案 B 触发条件=媒体面真实流量」。

- [ ] **Step 4: 跑绿**

Run: `node --test scripts/deploy-sh-pgrestore.test.mjs && node scripts/doc-gate.mjs`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add deploy/flowweb-pm2.service docs/superpowers/collab-ops-runbook.md scripts/deploy-sh-pgrestore.test.mjs
git commit -m "chore(ops): unit MemoryMax 2200M 与稳态三句；runbook 撤 nice 禁删口径"
```

---

## Task 11: 权威文档——事故十二步 + 客户端一句 + 总目录

**Files:**
- Modify: `docs/superpowers/full-stack-backup.md`（§3.3/§3.4/§5.1/§5.2 全文替换；§4 按 H；RPO 三行）
- Modify: `docs/superpowers/collab-ops-runbook.md`（新增「事故恢复顺序（十二步）」；§6/§13/§15 同批）
- Modify: `docs/superpowers/specs/2026-10-06-canvas-yjs-arch-upgrade-review.md`（Y7 行）
- Modify: `docs/superpowers/deploy-server-profile-2026-10.md:245`（pitr 模板引用改 99-y7-pitr.conf）

**Interfaces:**
- Consumes: spec §3.7/§3.8/§3.10/§4 为唯一文本源。

- [ ] **Step 1: 写红测**

```js
test('权威文档事故工序：十二步锚 + postgres DO 块 + 集合全等 + 不 bump 锁探针 + 客户端三档', () => {
  const bk = readFileSync(path.join(ROOT, 'docs/superpowers/full-stack-backup.md'), 'utf8');
  const rb = readFileSync(path.join(ROOT, 'docs/superpowers/collab-ops-runbook.md'), 'utf8');
  for (const doc of [bk, rb]) {
    assert.match(doc, /restore\.lock/);
    assert.match(doc, /sudo -u postgres psql/, 'bump 走 postgres，不是 flowweb_backup');
    assert.ok(!/flowweb_backup[\s\S]{0,200}DO \$\$/.test(doc), 'flowweb_backup 不得出现在 DO 块上下文');
    assert.match(doc, /_prisma_migrations/, '迁移集合比对');
    assert.match(doc, /--bits-only --migration-head/);
    assert.match(doc, /--bits-src/, '产物源参数必须进权威文档（deploy.sh:16 的 cd 锚）');
    assert.match(doc, /clear-bull-prefix\.mjs/);
    assert.match(doc, /ActiveState/);
    assert.match(doc, /第二闸本次无对象/, '锁探针的代码前提必须写进文档');
    assert.match(doc, /rm -rf [A-Za-z./]*\.prev/, '换目录正向三步在文档里（发布方向）');
    assert.match(doc, /回滚形态|中途回滚/, '回滚方向有显式标注，不和发布方向混写');
    assert.match(doc, /pnpm install --frozen-lockfile/, 'bits-only 带条件 install（旧 dist 不配新依赖）');
    assert.match(doc, /--bits-src/, 'bits-only 产物源参数必须在文档里（deploy.sh:16 的 cd 锚）');
    assert.match(doc, /\^\(PM2\|pm2\) /, '进程检查正则行首单列 PM2 God 进程');
    assert.match(doc, /fi && \/bin\/sync \/var\/lib\/postgresql\/wal-archive/, 'archive_command 目录 sync 在 fi 之后');
    assert.match(doc, /只在 unit `inactive` 时跑/, '清队列只在 unit inactive 时跑');
    assert.match(doc, /\| B 锁探针 \|/, '预演四段表逐字进文档（spec §14 第 11 步）');
    assert.match(doc, /recovery\.signal/, '段 C 可写实例的前提必须可见（不放 recovery.signal——pause 态只读）');
  }
  assert.match(rb, /handleClientOutdatedRecovery|4406/);
  assert.match(rb, /purgePidDbFamily/);   // 无差分才清库这一档
  assert.match(bk, /未设防/);   // RPO 第三行
});
```

- [ ] **Step 2: 跑红**

Run: `node --test scripts/deploy-sh-pgrestore.test.mjs`
Expected: FAIL。

- [ ] **Step 3: 改写文档**

- `full-stack-backup.md`：§3.3（vacuum bump）整段删除并指向新工序第 7 步的 DO 块；§3.4 的「在线库 `pg_restore -c`」改为「只用于目标时间早于两份 base 覆盖的 WAL，且从不打正在服务的库」；§5.1/§5.2 换成 `/var/lib/postgresql/wal-archive` 2770 + `99-y7-pitr.conf`（`archive_command` 逐字取 spec §3.2 那一行：文件 sync 在 `mv` 前，目录 sync 只有一处、在 `fi` 之后）+ promote 收尾；新增「事故恢复（十二步）」直接采用 spec §3.7 全文（含 30 秒证明与那一条进程检查正则、立刻写锁、`rm` 只放 start 上一行、`--bits-only --migration-head --bits-src` 正向三步 + 五个清单文件 + 条件 install + 不 `tar scripts/` + 不传 `ecosystem.config.cjs` + 不调 `deploy_web()`、`clear-bull-prefix.mjs` 自读 `REDIS_URL` 且只在 unit `inactive` 时跑、锁探针「第二闸本次无对象」前提）；预演四段表逐字取 spec §14 第 11 步（段 C=另起的可写实例）；RPO 表按 spec §3.5 三行。**发布与回滚的命令方向要分开写**：发布=`rm -rf X.prev` / `[ ! -d X ] || mv X X.prev` / `mv X.next X`；回滚只出现在「中途回滚」小节。
- `collab-ops-runbook.md`：新增同款十二步与四段表（与备份文档互为副本、同一 commit；四段表的段 C=另起的可写实例——复制 `base-*`、删 `postmaster.pid`、保留 `backup_label`、不放 `recovery.signal`）；§6 加四条 finding；§13 加 `clear-bull-prefix.mjs`；§15 加八个服务器窗口证据项；客户端 4406/hold **三档**（收到 4406 先导出信封、清 `knownHistoryId` 与 `localStorage['collab:history-id']`；无本地差分→purge 本地库、强刷后从恢复库装载；有本地差分→库留下、刷新后可能把恢复点之后的本地编辑并回画布，这是既有 hold 契约不是恢复失败）。
- 总目录 Y7 行改写为 v9 口径（八块交付、`trafficTier` 维持 dev-test、主机丢失未设防）。
- `deploy-server-profile-2026-10.md:245` 的 `pitr-template.conf` 改 `99-y7-pitr.conf`。

- [ ] **Step 4: 跑绿 + 文档门禁**

Run: `node --test scripts/deploy-sh-pgrestore.test.mjs && node scripts/doc-gate.mjs && node scripts/check-spec-consistency.mjs && node scripts/check-plan-anchors.mjs`
Expected: 全绿。

- [ ] **Step 5: 提交**

```bash
git add docs/superpowers/full-stack-backup.md docs/superpowers/collab-ops-runbook.md docs/superpowers/specs/2026-10-06-canvas-yjs-arch-upgrade-review.md docs/superpowers/deploy-server-profile-2026-10.md scripts/deploy-sh-pgrestore.test.mjs
git commit -m "docs(ops): 事故十二步落两处权威文档（postgres DO/集合全等/不 bump 锁探针/清队列/第二闸无对象前提）+ 客户端 4406 三档 + 总目录 Y7 销账"
```

---

## Task 12: charter 四项 evidence 换新（**在 Task 13 之后做**）

> 执行顺序 T1–T11 → T13 → T12。本任务的测试断言四项 `passed`，窗口完成前写进文件会让 `pnpm verify` 必红、挡住 T13 Step 12——**Step 1 的测试只能在 T13 收尾之后再追加**。本任务的测试、`production-charter.json` 与两份 `gate-evidence/y7-*.txt` 同一次提交。

**Files:**
- Modify: `scripts/production-charter.json:13-44`
- Test: `scripts/deploy-sh-pgrestore.test.mjs`（T13 之后才追加）
- Add: `gate-evidence/y7-pitr-server-window.txt`、`gate-evidence/y7-minio-versioning-probe.txt`（T13 窗口产出，随本任务提交）

- [ ] **Step 1: 写红测（结构，不写今天内容）**

```js
test('charter 四项 evidence 整段换新且不含作废标记', () => {
  const c = JSON.parse(readFileSync(path.join(ROOT, 'scripts/production-charter.json'), 'utf8'));
  for (const id of ['pitr', 'pg-sync-commit', 'minio-versioning', 'restore-drill']) {
    const it = c.items.find((x) => x.id === id);
    assert.ok(it, `${id} 必须存在`);
    assert.equal(it.status, 'passed', `${id} 窗口后应为 passed`);
    assert.ok(!it.evidence.includes('证据作废'), `${id} evidence 不得含作废标记`);
    assert.match(it.evidence, /gate-evidence\/y7-/, `${id} 引用 y7 证据文件`);
  }
  assert.equal(c.trafficTier, 'dev-test');
});
```

- [ ] **Step 2: 跑红**

Run: `node --test scripts/deploy-sh-pgrestore.test.mjs`
Expected: FAIL——四项仍 pending。

- [ ] **Step 3: 实现（Task 13 收尾后）**

按 Task 13 产出的 `gate-evidence/y7-pitr-server-window.txt` 与 `gate-evidence/y7-minio-versioning-probe.txt` 写四项 evidence：`pitr`（archive_mode/archive_timeout/首份 base/不一致探针五步）、`pg-sync-commit`（`synchronous_commit=on` 实测 + RPO 三行）、`restore-drill`（55432/55433 两轨 + 四段预演 + 两层证据引用 T31 `3ac21213`）、`minio-versioning`（`mc version info` + 三态探针）。正文不得含「证据作废」；**不写「RTO ≤ 30 分钟已实测」**——本窗口不做生产数据目录对换，测不到这个数。

- [ ] **Step 4: 跑绿**

Run: `node --test scripts/deploy-sh-pgrestore.test.mjs && node scripts/check-production-charter.mjs && node scripts/check-gate-evidence.mjs; echo "exit=$?"`
Expected: charter 绿；gate-evidence 在 `dev-test` 档**退出码 0**——六份 manifest 若仍红则打印 `red-honest`，若已换新则打印 `PASS（dev-test）`。两者都是通过形态，判据只看退出码与档位。

- [ ] **Step 5: 提交（测试 + charter + 两份证据文件同一次）**

```bash
git add scripts/production-charter.json scripts/deploy-sh-pgrestore.test.mjs gate-evidence/y7-pitr-server-window.txt gate-evidence/y7-minio-versioning-probe.txt
git commit -m "docs(charter): 四项新机证据落档（pitr/pg-sync-commit/restore-drill/minio-versioning），trafficTier 维持 dev-test"
```

提交后 `pnpm verify` 全绿、工作树干净——这是批末出口。
---

## Task 13: 服务器窗口（人工序，non-code）

> 本任务不用 TDD；每步的判据写进 `gate-evidence/y7-pitr-server-window.txt`。任何一步失败即停，不继续后续步骤。**本任务在 T1–T11 全部提交之后做；Task 12 在本任务收尾之后做。**

- [ ] **Step 0（新脚本落地）：** 服务器 `/home/ubuntu/flowweb` **没有 `.git`**，新脚本不会自己出现；也**不走 `./deploy.sh api`**（那会 `migrate deploy` 再 `pm2 startOrReload`）。`scp` 逐件放：

  ```bash
  scp -i "$KEY" scripts/pg-dump-daily.sh scripts/pg-basebackup-daily.sh scripts/clear-bull-prefix.mjs scripts/check-collab-health.mjs \
    ubuntu@43.142.181.215:/home/ubuntu/flowweb/scripts/
  scp -i "$KEY" deploy/postgres/99-y7-pitr.conf ubuntu@43.142.181.215:/tmp/99-y7-pitr.conf
  ssh -i "$KEY" ubuntu@43.142.181.215 'sudo install -m 0644 -o root -g root /tmp/99-y7-pitr.conf /etc/postgresql/16/main/conf.d/99-y7-pitr.conf && rm /tmp/99-y7-pitr.conf'
  ```

  `--bits-only` **不覆盖 `scripts/`**；清队列脚本必须来自本次 Y7 提交——为了对齐迁移检出的旧修订里没有这个文件，**不许用旧修订的 tar 把它冲掉**。健康检查脚本若晚于 cron 到位，第二轮巡检看不到四条 finding，V7 会假绿。
- [ ] **Step 1:** `mkdir -p /home/ubuntu/flowweb/.data`；建 `walarchive` 组 + 归档目录 2770 + postgres 写入探针 + **ubuntu 侧 `sg walarchive -c` 写探针**（失败先 `systemctl restart cron` 再探一次）（spec §3.1）。
- [ ] **Step 2:** 建 `flowweb_backup`（命令逐字取 spec §3.6 那一段）：**口令只用 `[A-Za-z0-9]`，用 `read -rs` 读进变量（不进命令行、不进证据、不进 shell 历史），带 `PASSWORD` 的 SQL 写进 0600 文件，由 ubuntu 侧 shell 重定向喂 `sudo -u postgres psql` 的 stdin 执行（文件是 ubuntu 的 0600，postgres 用 `-f` 读不了），执行完立刻 `rm`**（`pg_hba` 是 scram-sha-256，没口令两个探针都失败）；`.pgpass` 0600（库名 `*`，用 `printf` 写同一个变量）；`GRANT pg_read_all_data, pg_monitor`；两个探针（`pg_basebackup -Fp -X stream`、`SELECT failed_count FROM pg_stat_archiver`）；普通连接失败才补 `pg_hba` 行并 reload；断言 `flowweb` 仍 `rolreplication=false` 且无 `pg_monitor`。**建角色失败后重跑时，先查 `\du` 或 `pg_roles` 看角色是否已经存在**——已存在就只补 `GRANT` 与 `.pgpass`，不再执行第二次 `CREATE ROLE`（CREATE ROLE 无 IF NOT EXISTS，重复建会红）。
- [ ] **Step 3:** 备份现有配置；`99-y7-pitr.conf` 已在 Step 0 放好；`systemctl restart postgresql`；`SHOW archive_mode/archive_timeout/checkpoint_timeout`（三值原样落证据）+ `SELECT name, setting FROM pg_settings WHERE name IN ('archive_timeout','checkpoint_timeout')`（纯秒，算术口径）；`pg_switch_wal` 看新段；跑不一致探针五步并清掉坏文件；确认 `/api/ready` 与 `CollabLease`。
- [ ] **Step 4:** 手工跑一份非空 `daily-*.dump` 与一份 `base-*`；**手工 base 用 `sg walarchive -c 'bash /home/ubuntu/flowweb/scripts/pg-basebackup-daily.sh'`——`usermod -aG walarchive` 不刷新当前 SSH 会话的组，当前会话直接跑会在清理最老 base 的一步缺组权限**；证据里不得出现 `WARNING pg_archivecleanup` 行，出现了就停、不装 cron。装三条 cron（`.data` 已存在）。
- [ ] **Step 5:** PITR 演练 55432：插探针（base 之后）→ 取提交后下一拍 `clock_timestamp()` 做 target（`inclusive=on`）→ `pg_switch_wal` → 等段进归档 → 起临时实例（`recovery.signal` + 自带 `hba_file`/`ident_file`，`recovery_target_action=pause`）→ 断言探针行在、生产 `data_directory` 不变 → 停、删目录、`DROP` 探针表。**不 promote（V3 判据）**；段 C 的可写实例在这份 pause 目录删掉**之后**才另起（Step 10 段 C）。
- [ ] **Step 6:** dump 演练 55433：`initdb` 空集群 → 自建 `flowweb` 角色（口令从 `apps/api/.env` 读进 0600 文件再喂 psql，不进 shell 历史）→ `pg_restore` 保留属主 → 断言六对象（含 `SystemHistory.historyId` 非空）→ `dropdb`、停、删目录。
- [ ] **Step 7:** `flowai` 只跑 `mc version info`；三态在 `flowai-versioning-probe`，做完删桶；证据写两句（同盘误删/覆盖由版本化覆盖；主机丢失未设防）。
- [ ] **Step 8:** 两份证据落盘：`gate-evidence/y7-pitr-server-window.txt`（第 1–7 步与第 10 步 A–D 的判据逐条）、`gate-evidence/y7-minio-versioning-probe.txt`（第 7 步）。**charter 四项此时仍 `pending`**——Task 12 在本任务收尾之后才做。
- [ ] **Step 9:** 手工 `scp` unit + `daemon-reload` + `restart flowweb-pm2`；`systemctl show flowweb-pm2 -p MemoryMax` = `2306867200`；确认 ready。
- [ ] **Step 10:** 事故工序预演（V9 取证面），四段。**演练只按下面这张表写，spec §14 第 11 步与本步用同一张表：**

  | 段 | 对象 | 做法 | 结束状态 |
  |---|---|---|---|
  | A 停止证明 | 生产 unit | 摘 cron（空表 `\|\| true`，有内容才 `crontab -r`）→ `systemctl stop flowweb-pm2` → 立刻写 `restore.lock` → 连续 30 秒 `ActiveState=inactive`，且下面那条进程检查为空 → 删锁 → `systemctl start` → ready → 装回 cron | unit 在跑，锁已删 |
  | B 锁探针 | 生产 unit，不 bump | 先看 spool。没有当前代、且 `lastWriteAtMs` 严格大于 `epochStartedAt` 的段：记「第二闸本次无对象」，本段到此结束。有对象：先 `systemctl stop`，再写锁，再 `systemctl start`，断言 `/api/ready` 非 ready 且日志有 `wal_recovery_blocked`，再 `systemctl stop`、删锁、`systemctl start`、ready。不 bump、不清生产队列、不换数据目录 | unit 在跑，未改 historyId，未清队列 |
  | C SQL | 55432 另起的可写实例（Step 5 的 pause 实例停掉并删目录**之后**另起；**起之前确认 `ss -tln | grep -q ':55432 '` 为空**） | 复制一份已转正的 `base-*`，**删 `postmaster.pid`，保留 `backup_label`**；**不放 `recovery.signal`，不写 `restore_command` 和 `recovery_target_*`**（备份一致性恢复结束后实例自己可写——`pause` 态的 55432 是只读 hot standby，DO 块的 UPDATE 会报 `25006`，不在它上面跑）；自带 `hba_file`/`ident_file`，端口 55432，只听 `127.0.0.1`。只用 postgres 跑 DO 块（`target_port` ≠ 5432），**三份 SQL**：①原文 DO——提交后断言 `historyId` 已变、`scope='primary'` 的 `owner` 为空；②把 `WHERE id = 1` 改成 `WHERE id = 2` 跑一份——必须 RAISE、`historyId` 与执行前相同（零行回滚）；③先把 `owner` 写成非空、`expiresAt` 拨到未来，再跑一份去掉 `SET owner = NULL`、只留 EXISTS 检查的 DO——必须 RAISE、`historyId` 不变，然后再跑原文 DO、断言 `owner IS NULL`。第 8 步的迁移集合比对在这里只做只读 SELECT；`--bits-only` 只做文本锚与测试，不在生产产物上覆盖。生产库不碰，生产 `DATABASE_URL` 不指向 55432。做完停实例、删目录 | 生产库未碰，实例目录已删 |
  | D 清队列 | 服务器 Redis | 先 `systemctl stop flowweb-pm2` 并确认 `inactive`。跑 `clear-bull-prefix.mjs`（脚本测试先绿才允许这一步；这台机是 `dev-test`、无用户数据）直到 `bull:*` 为 0。再 `systemctl start`，等 ready。不重投 job | unit 在跑，队列已空 |

  段 A 的进程检查只有这一条命令（spec §3.7 第 1 步同一句）：

  ```
  ps -eo args= | grep -Eq '^(PM2|pm2) |^(node|/usr/bin/node|/usr/bin/pm2-runtime)( .*)?(pm2-runtime|dist/main\.js|dist/main-worker\.js)'
  ```

  55432 / 55433 的备份演练仍按 spec §3.8，不在这四段里起 API，不把生产 `DATABASE_URL` 指到 55432。段 C 已按 spec §14 第 11 步的裁定用另起的可写实例（v9「待裁」不复存在）。
- [ ] **Step 11:** 第二轮巡检：`pg-archiver-failed`/`pg-archiver-stalled`/`backup-age`/`base-backup-age` 不得出现（首轮 insuff 基线除外）。
- [ ] **Step 12:** 收尾：`pnpm verify` 全绿（charter 四项仍 `pending`、Task 12 的测试还没写入——这是预期）；工作树只多两份未跟踪的 `gate-evidence/y7-*.txt`；`crontab -l` 三行。**然后才做 Task 12**（测试 + 四项 `passed` + 两份证据文件同一次提交）。

---

## 用例 → 任务归属

| spec 判据 | 任务 |
|---|---|
| §9 V1（cron 三行 + `.data`） | T13-0/1/4 |
| §9 V2（archive_mode/timeout/base/角色两探针/文件+目录 sync/不一致五步/`sg` 写探针） | T8、T9、T13-1/2/3/4 |
| §9 V3（临时实例 `hba_file`+`recovery.signal`+pause+dump 六对象） | T13-5/6 |
| §9 V4（charter 四项 + 无作废 + 两层） | T12、T11 |
| §9 V5（2200M + 无 nice + 反向断言 + runbook） | T1、T10 |
| §9 V6（trafficTier dev-test + gate-evidence 红相） | T2、T12 |
| §9 V7（四条 finding 不出现） | T6、T13-11 |
| §9 V8（verify 绿 + 两个新测试在链里） | T2/T4/T5/T6 的提交 + T13-12 + T12（批末） |
| §9 V9（十二步七条锚 + 第二闸无对象前提 + 四段预演） | T4、T5、T11、T13-10 |
## 出口判据（对应 spec §9）

- **提交顺序 T1–T11 → T13 → T12**；T12 = 测试 + charter 四项 `passed` + 两份证据文件同一次提交。
- `pnpm verify` 全绿（36 步），工作树干净。
- `node --test` 新增两份测试文件（`deploy-sh-bits-only`/`clear-bull-prefix`）全在 `scripts-node-test` 列举里；`check-gate-evidence`/`check-ecosystem`/`check-collab-health` 三份既有测试按本 plan 改写。
- `check-ecosystem`/`check-gate-evidence`（dev-test）/`check-production-charter` 三处手工干跑通过。**V6 的 production 红只由夹具证明**（`main({ charter: { trafficTier: 'production' }, violations: ['v'] })` 返回 1）；CLI 干跑按 `production-charter.json` 当前 `dev-test` 档、退出码 0——**不改档做干跑**。
- 服务器窗口十二步的证据在 `gate-evidence/y7-pitr-server-window.txt`，charter 四项 `passed`。
- `bash -n` 覆盖 `deploy.sh`、`pg-dump-daily.sh`、`pg-basebackup-daily.sh`。
