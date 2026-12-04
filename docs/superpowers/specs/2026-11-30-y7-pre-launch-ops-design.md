<!-- doc-status: draft | created: 2026-11-30 | v13=2026-12-05 时态补注（§12 四项前置已齐 + 改档由 8e3cbf56 独立完成，不改原裁定）；v12=2026-12-01 第六轮勘正（四处先改正文+窗口三条，裁定见 §16 末尾）；v11=48d1033d v10=88262b1e v9=aac56eda v8=edc5571e v7=173aa1c0 v6=daacbb9e v5=3bfeb589 v4=96cfb6cd v3=c27cedb5 v2=b2e02996 v1=b39f39c4 均为历史记录。正文是唯一有效规则，头注不复述正文 -->

# Y7 上线前运维批 设计 spec v12

> **一句话定义（总目录 Y7 行收口定义，逐字采用）：** 一台 4C / 3659MB 的单机，库 dump 约 225KB，协作拓扑已经钉死为单实例加 PG 租约。本批要让这台机器在误删、坏迁移、磁盘还在的前提下能恢复，并且门禁与运行口径和这台机器一致。
>
> **本批只解决一件事**：磁盘还在时，误删、坏迁移、误 DROP 能恢复；门禁和内存口径改成这台 4C / 3659MB 单机的事实。协作拓扑维持单实例 + `CollabLease`。**主机整盘丢失继续登记为未设防**，`trafficTier` 维持 `dev-test`。
>
> **v12 勘正四处+窗口三条（正文为准，这里只给节号）**：①「集合全等」拆成操作者比对与工具准入两句，api/shared/web 的本地构建都在第一份 `tar` 之前、`check-no-testutils` 体内调用带 `--require-dist` 加路径（§3.7 第 8 步、§0.3 第 17 条）。②`api)` 分派一行（`check-ecosystem.mjs:198` 的 `[^\n]` 不跨行）+ 定义行首、闭合 `}` 单独成行、install 行配平（§3.7 第 8 步契约第 2 条）。③集合比对两边剥 `\r`、`LOCK_DONE` 同（§3.7 第 8 步契约第 4/8 条）。④`pg_archivecleanup` 二进制缺失即 die、手工跑 `sg walarchive -c`、证据禁 WARNING 行（§3.4、§14 第 6 步）。窗口三条：T10 红测钉 runbook 现行核对值、段 C 起前 `ss -tln` + 三份 SQL、建角色重跑幂等（§14 第 4/6/11 步）。

---

## §0 本批定义与裁定基线

### 0.0 立项纪律十一条对照（v8.3；逐行指向真实节号）

| # | 条 | 本批落点 |
|---|---|---|
| 1 | 基线快照表 | §1（基线 HEAD=`daacbb9e`；`00378d10` 之后只有本 spec 自己的文档提交，生产码零变化；行号均为 `daacbb9e` 实测） |
| 2 | 删除类五行 census | §11.1 |
| 3 | 出口判据+回滚+冻结契约 | 出口=§9；回滚=§8；冻结契约=§0.3 |
| 4 | 禁垫片 | §0.3 1/2/3/4/6/13/17 |
| 5 | 门禁先红 | §9 每行「红相」列 |
| 6 | RPO/RTO+观测面+CI 载体 | §15（RPO 三行定义见 §3.5；载体=§15.3） |
| 7 | 门禁载体声明 | §15.3 |
| 8 | 运行面三件套 | §5（改内存上限；**不改**进程定义与关停时长） |
| 9 | 无预算同步工作 | §3.4（归档/base 均为 PG 后台或 cron 独立进程；**不给体积上限**，只给观测与磁盘水位门） |
| 10 | 探针前置+失败分支推演 | §10（含事故工序七条机器判据的探针与失败分支） |
| 11 | 修改类冲击面清点 | §11.2（含「只读引用、本批不改」清单） |

### 0.1 十项裁定（A–J，不再重开）

| 项 | 裁定 |
|---|---|
| A 多实例 | **关闭**。`instances: 1` 维持。触发线 `RSS>600MiB 持续 15min`、`loadedDocs>40`、`部署窗不可接受`；触发后连 E41 四处一起另立 |
| B pm2 | **不拆 pm2，不改 `deploy.sh` 的 pm2 调用**。`nice: 10` 只在 worker 上，pm2 7.0.3 不生效，字段与「必须等于 10」断言一起删。`MemoryMax` 改 2200M |
| C 范围 | charter 四项进本批；gate-collab 六例另立 |
| D A3 SETTLED | 归资金域下一份 spec，不进本批 |
| E `MIN_TOTAL` | 另立。代码现值 276 |
| F 微信支付商户 IP | 支付域单独待办 |
| G T34 六份 manifest | 不进本批 |
| H `flowai` | 允许 `mc version info`；禁止 PUT/删除/覆盖；三态实证只用 `flowai-versioning-probe` |
| I `check-gate-evidence` | 挂 `deploy.sh` preflight，按 `trafficTier` 分档 |
| J `trafficTier` | 本批维持 `dev-test` |

### 0.2 已成立、按原文做（本版不重议）

- 归档目录 `/var/lib/postgresql/wal-archive`，属主 `postgres:walarchive`，模式 **2770**——唯一同时满足「`archive_command` 以 postgres 运行要能创建段文件」与「ubuntu 的 cron 要能删旧段」。删除看的是**目录写权限**，段文件即使 600 也能清掉。路径落在 Ubuntu PostgreSQL 的 AppArmor 允许范围内（本机无 postgres profile）；postgres 写入探针就是这项检查。
- `archive_command` 语义：目标已存在走 `cmp -s`（一致返回 0，不一致则 `if` 的退出码就是 `cmp` 的非 0，PostgreSQL 重试）；目标不存在则 `cp` 到 `.tmp` → 对 `.tmp` 执行 `sync` → `mv` 转正。**目录 `sync` 只有一处，在 `fi` 之后用 `&&` 接上**——`cmp` 成功和复制成功都会刷目录。`mv` 返回后命令若退出 0，PostgreSQL 就把这段标成已归档——只刷文件内容不刷目录项时，掉电可能丢掉最终文件名，而这段不会再归档。目录 `sync` 若留在 `else` 里：`mv` 已成功而目录 `sync` 失败时，重试会看见目标文件、`cmp` 成功、返回 0，目录项从此不再刷盘。
- `archive_timeout=300`、**不建复制槽**、基础备份 `-Fp -X stream`、先写 `.partial` 再转正、`START WAL LOCATION` 对不上就 `die` 且不删 WAL。
- `MemoryMax=2200M`（2306867200 字节）；`MemorySwapMax=128M` 不动。`max_memory_restart` 仍是每进程 1G，`check-ecosystem.mjs` 里还有「单进程不超过 1.9GB」的断言——**这两条重启线不能加进稳态预算，也不能抬到 2200**。
- `decideGateEvidence` 与 `decideCharter` 同档；**不增加 `--tier` 命令行参数**；插在 `deploy.sh` charter 门与 gate-collab 门之间；受 `--skip-preflight` 约束。
- 协作拓扑单实例 + `CollabLease`；单人和多人团队走同一条租约、同一行 `SystemHistory`、同一份 spool，工序不分两套。
- 两道闸：`historyId` 段头栅栏（`collab-spool.service.ts:9/17/350-356`）+ `restore.lock` 时间戳栅栏（`collab-spool.service.ts:543-546`，`collab.gateway.ts:968-970`）。

### 0.3 冻结契约（本批不可越）

1. **不改 `instances: 1`**；不动 `deploy.sh` 中任何 pm2 调用。
2. **不对 `flowai` 做写操作**；只允许 `mc version info`。
3. **不用 vacuum 来 bump generation**——那会重写文档历史，不是这次恢复的栅栏。同代 PITR 的栅栏是 `SystemHistory.historyId`。
4. **不对正在服务的库执行 `pg_restore -c --if-exists`**。
5. **charter 四项的 `passed` 必须由新机证据支撑**（日期晚于 2026-11-14，引用 `gate-evidence/` 路径）。旧机 2026-11-11 正文只留在 git 历史与 `gate-evidence/server-window-2026-11-11.txt`。
6. **new evidence 正文不得出现「证据作废」四个字**——`decideCharter` 是整段 `includes` 检查。
7. **恢复演练不碰生产数据目录**。PITR 暂停演练（§3.8、§14 第 7 步）的临时实例**自带 `recovery.signal` 和自己的 `pg_hba.conf`**，不 promote。**段 C 另起的可写实例（§14 第 11 步）不放 `recovery.signal`，不写 `restore_command` 和 `recovery_target_*`**——备份一致性恢复结束后它自己可写，DO 块才有地方跑。两份都不碰生产数据目录。
8. **不建复制槽**；**不做异地归档**（主机丢失面归云盘快照登记）。
9. **`trafficTier` 本批不改**。
10. **事故工序只停 `flowweb-pm2` 与 `postgresql@16-main` 两个 unit，不 `pm2 stop`。** 前者是 `Restart=on-failure` 的失控面，只有 `systemctl stop` 能保证不被 5 秒后自动拉起。**连带摘掉三条 cron**（否则 `pg_archivecleanup` 会在换数据目录期间删掉恢复要用的 WAL）。
11. **`restore.lock` 由运维写、运维删；代码只读。** 本批不改 `collab-spool.service.ts` 的读面，也不加自动清理。路径是 `COLLAB_SPOOL_DIR` **本身**（`/home/ubuntu/flowweb-data/collab-spool`，`ecosystem.config.cjs:34`），不在 owner 子目录。
12. **bump `historyId` 与清 `CollabLease` 的 `scope='primary'` 行必须是自成异常的 DO 块，且用 `sudo -u postgres psql` 执行**：`UPDATE "SystemHistory"` 影响行数 ≠1 或清后仍有 `owner IS NOT NULL` 都 `RAISE EXCEPTION`。**行缺失算成功**（`attemptAcquire` 会 `INSERT … ON CONFLICT DO NOTHING` 自愈），`epoch` 列保留单调增加，**不 DELETE 租约行、不改 `epoch`**。`flowweb_backup` 保持只读（LOGIN/REPLICATION/`pg_read_all_data`/`pg_monitor`），**不授 `pg_write_all_data`**。
13. **事故恢复期间禁跑 `./deploy.sh full` 与 `./deploy.sh api`。** `cutover_api` 会先 `prisma migrate deploy`（`deploy.sh:172`）再 `pm2 startOrReload`（`deploy.sh:187` 与 `:189`），后者在 unit 停止态会起一个不归 unit 管理的进程。**对齐发布物只做只读集合比对**；需要旧产物时只走新增的 `./deploy.sh api --bits-only --migration-head <leaf> --bits-src <绝对路径>`，它在 **preflight 之前**分派返回——不进 `deploy_api` 的上传段，不跑 migrate，不调 pm2，不 `systemctl`，**不 `tar scripts/`**（旧修订会把 `clear-bull-prefix.mjs` 冲掉）。**工具永远用含 `--bits-only` 的这份 deploy.sh**——`deploy.sh:16` 会 `cd` 到脚本自己的目录：检出旧修订再跑 `./deploy.sh`，跑的是旧脚本（旧脚本没有 `--bits-only`，会 `migrate deploy` 再 `pm2 startOrReload`）；用绝对路径跑新脚本，它又会 `cd` 回新仓——**旧产物永远放在单独的 git worktree 里**（`git worktree add --detach /tmp/y7-bits <集合全等的那个修订>`，在 worktree 里安装并构建），`--bits-src` 指向这个 worktree。**四目录换完后原样接 `deploy_api` 按 `.installed-lock-sha` 判断的那段条件 install**（运行时依赖在服务器 `node_modules`，`prisma generate` 也靠它——只换 dist/src/prisma/shared 时，坏迁移回退后旧 dist 会配上新依赖）；为此五个清单文件（根 `package.json`、`apps/api/package.json`、`apps/web/package.json`、`packages/shared/package.json`、`pnpm-lock.yaml`）先 `cp` 成同名 `.prev` 再覆盖。**不调用 `deploy_web()`**——它从脚本所在仓构建（`deploy.sh:246-254`），集合不一致时会变成旧 API 配新 web；web 用同一套正向三步从 `$BITS_SRC/apps/web/dist` 换目录上传。**不上传 `ecosystem.config.cjs`**（旧 revision 的 ecosystem 会把 `nice` 带回去）。**`--bits-only` 只允许配 `api`**：配上 `--rollback`，或配上 `web` / `full` / `ffprobe`，直接退出 1；**分派是一行**——`api)` 行内依次是 `--bits-only` 分支、`--rollback` 分支、正常分支（`check-ecosystem.mjs:198` 用 `/api\)[^\n]*ROLLBACK/` 钉死回滚快路径，`[^\n]` 不跨行，拆成两行会让批末 `pnpm verify` 红）。
14. **起 unit 前必须按前缀把 `bull:*` 扫到空**：`scripts/clear-bull-prefix.mjs` 循环 `SCAN`+`DEL` 到一整轮结果为空；库号与口令从 `REDIS_URL` 用 `URL` 解析，口令只进进程环境；**禁 `FLUSHDB`**，**禁按 `queue.constants.ts` 点名删**。**禁手工重投被打断的 job。** **脚本源码（含注释、字符串）不得出现 `flushdb`/`flushall` 两词**——测试是整文件匹配，注释写「禁止整库清空」。**清队列只在 unit `inactive` 时打服务器 Redis**：不在 55432 临时实例那一段里做，unit 还在跑时 worker 会继续写入，循环也停不下来。**脚本自己找 `REDIS_URL`，不依赖 systemd 环境**（事故第 9 步是 `systemctl stop` 之后手工执行）：环境已有就用它；没有则从 `apps/api/.env` 读 `REDIS_URL=` 那一行放进进程环境（不打印口令）；文件里也没有则退出 2。口令不补进命令行或 shell 历史。**红线（2026-12-01 本机误清事故）：禁止对 `localhost:6379` 或任何真实 Redis 实例运行 `clear-bull-prefix.mjs`**——只允许单测夹具（注入 `scan`/`del`）或临时端口（**≥16399**）的 Redis；服务器 `127.0.0.1:6379` 的唯一合法落点是本工序第 9 步且 unit 已 `inactive`，开发机上不跑这个脚本（当日复审者在开发机实跑删 137 个 `bull:*` 键，`dump.rdb` 成空快照且无 AOF，不可恢复）。
15. **`.pgpass` 库名是 `*`**（`pg_basebackup` 查口令的库名是 `replication`）；`pg_hba` 的 `replication` 行不改，普通连接行只在探针失败时补。**应用角色 `flowweb` 不加 `REPLICATION`、不加 `pg_monitor`。**
16. **演练的 `recovery_target_time` 取探针提交后的下一拍**，并写 `recovery_target_inclusive = on`。**逻辑恢复/dump 轨临时集群要自建 `flowweb` 角色**（dump 里没有角色口令），并**保留属主**；`--no-owner --no-acl` 只用于丢弃的演练库。
17. **迁移对齐看集合全等，不看「笔数」、也不只看叶子**。这句是**两句**，不是一句：
    - **操作者先比**：恢复库 `SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name` 与**服务器上当前发布物**的 `apps/api/prisma/migrations` 目录名排序后的列表。这两边全等，**就不调用 `--bits-only`**，直接做第 9 步。
    - **工具的准入**：`deploy_api_bits_only` 只在恢复库和 `$BITS_SRC` 全等时上传——**全等是上传准入**，不等则退出、不打 tar。调用工具的前提是已经用 `git worktree add --detach` 检出了「目录名集合等于恢复库」的那个修订。不等 ⇒ 本地检出集合等于该列表的修订（见 0.3-13），再用 `--bits-only --migration-head <该修订的最后一项> --bits-src <worktree 绝对路径>` 上传；上传后再比一次；仍不等 ⇒ unit 保持停止，`restore.lock` 保持不删。**不拿当前 HEAD 去盖一个更老的库。**
18. **生产库上的锁探针不 bump、不清生产队列、不换数据目录**：先看 spool，没有当前代、且 `lastWriteAtMs` 严格大于 `epochStartedAt` 的段就记「第二闸本次无对象」，本段结束；有对象才 **`systemctl stop` → 写锁 → 启动**（对已 active 的 unit 再 start 是空操作，锁不会被重新读）→ 断言 `/api/ready` 非 ready 且日志有 `wal_recovery_blocked` → `systemctl stop` → 删锁 → 再启动 → 断言 ready。DO 块的零行回滚、`owner` 非空回滚、`expiresAt` 拨到未来再清掉，全部在**临时实例**上做 SQL 断言。**清队列单独一段，只在 unit `inactive` 时打服务器 Redis**，不写进 55432 那一段。**不把生产 API 的 `DATABASE_URL` 指到 55432**（那个进程仍连着生产 Redis）。四段的唯一写法见 §14 第 11 步。
19. **`archive_command` 在 `mv` 前对 `.tmp` 执行 `sync`；目录 `sync` 在 `fi` 之后用 `&&` 接上，`cmp` 成功和复制成功都会刷目录**（`/bin/sync "$F.tmp"` 只刷文件内容，不刷目录项；掉电可能丢掉最终文件名，而这段不会再归档）；巡检增加 `pg-archiver-stalled`：postgres 能连上、`failed_count` 窗口增量 0、而 `now() - last_archived_time` 超过 `2 × max(archive_timeout, checkpoint_timeout)` ⇒ P1。**阈值算术只用 `pg_settings.setting` 的整数秒**（`SHOW archive_timeout` 返回 `5min`，拿去乘会得 NaN，停摆检查恒不告警）；`SHOW` 的 `5min` 形态只写进证据文件给人看。**停摆判定按这个顺序**：`last_archived_time` 为空记 `insufficient-samples`，不记告警；否则 `prev === undefined` 才是首跑（`prev` 为 0 不是首跑，`!prev` 会把基线 0 当成首跑、与失败增量同报）；两者都过了，并且失败计数增量是 0、年龄超过阈值秒数，才记 P1。**采集失败不要合成一个 else**：`psql` 失败只记 `backup-observability-unavailable`，备份目录仍能 `stat` 时 `backup-age`/`base-backup-age` 照常判定；反过来备份目录采集失败时，归档按自己的数据判定。测试把这一条钉死：归档采集抛错、备份时间未过期 ⇒ 只有 `backup-observability-unavailable`，没有 `backup-age`；备份采集抛错、归档健康 ⇒ 只有可观测性那条，归档不告。

### 0.4 本批交付八块

| 块 | 内容 |
|---|---|
| **Y7-1** | 三条 cron（health / dump / base）+ 先 `mkdir -p .data` |
| **Y7-2** | PITR：归档目录 + drop-in（含 fsync 命令）+ 基础备份 + 保留 + `flowweb_backup` |
| **Y7-3** | charter 四项新机证据重取 + `full-stack-backup.md` 权威替换（**含十二步事故工序**） |
| **Y7-4** | `MemoryMax=2200M`；`nice` 五处删除 + **新增「两 app 无 nice」反向断言** |
| **Y7-5** | `decideGateEvidence` 挂 preflight 分档 |
| **Y7-6** | 总目录 Y7 行销账 |
| **Y7-7** | runbook 面（十二步事故工序 + `restore.lock` + BullMQ 清场脚本 + 客户端 4406/hold 一句） |
| **Y7-8** | **事故工序实弹预演（§14 第 11 步，V9 取证面）——只证明工序形态，不改协议** |

---

## §1 基线快照（2026-11-30 实测，基线 HEAD=`daacbb9e`；`deploy.sh` 的行号已按 Y7 实现树重锚至 2026-12-01——T4 新增 `--bits-only` 使行号整体下移，其余文件行号仍为基线实测）

### 1.1 仓库面

| 锚 | 事实 |
|---|---|
| `docs/superpowers/specs/2026-11-26-y6-snapshot-restore-design.md:7` | Y7 启动条件=「裸机部署拓扑定案之后另立」——已满足 |
| `scripts/production-charter.json:4` | `"trafficTier": "dev-test"` |
| 同上 `:13/21/29/37/41` | 四项 `status: pending`（`pitr`/`pg-sync-commit`/`minio-versioning`/`restore-drill`），evidence 以「证据作废 2026-11-29」开头 |
| `scripts/lib/gate-decision.mjs:40/42` | `CHARTER_TIERS` 三档；`CHARTER_VOID_MARKER='证据作废'` |
| 同上 `:44-72` | `decideCharter`：作废标记只允许 `pending`（`:53-61`，任何档） |
| `deploy.sh:81-112` | `preflight()`：`:86` 脏树、`:88` 祖先、`:104` 本地 `prisma migrate deploy`、`:109` charter、`:110` gate-evidence、`:111` gate-collab；`:91-93` `--skip-preflight` |
| `deploy.sh:147-149` | `wait_api_ready()`（60s 短轮询——仅部署链用，事故工序不调用） |
| `deploy.sh:161-217` | `cutover_api()`：`:168-169` 迁移前备份（**连接参数走 `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER=flowweb_backup` + `.pgpass`**）、`:172` 远端 `prisma migrate deploy`、`:180-184` dist/shared 原子切换、`:187`/`:189` `pm2 startOrReload`（api/worker 三步序） |
| `deploy.sh:332-379` | `deploy_api()`：`:335-338` 磁盘水位、`:340-346` 本地构建、`:348-365` 上传段（**`:354` 先把 `src` 换上线**、**`:363` 先清空并替换 `prisma/migrations`**）、`:367-376` 条件 install + `prisma generate`、`:378` `cutover_api` |
| `deploy.sh:16` / `deploy.sh:246-254` | **`cd "$(dirname "$0")"` 把相对路径基准钉在脚本所在仓**——检出旧修订再跑 `./deploy.sh` 跑的是旧脚本，绝对路径跑新脚本也会 `cd` 回新仓（`--bits-src` 的机器依据）；`deploy_web()` 同样从脚本所在仓构建 web |
| `scripts/check-no-testutils-in-dist.mjs:5` | 按脚本自身位置扫 `apps/api/dist`——`--bits-src` 场景须传可选 dist 路径参数，缺省行为不变 |
| `deploy.sh:388-397` | 分派：`api)` 先 `preflight; deploy_api`——**`--bits-only` 必须在这一行之前截住**（分派行=`391`） |
| `scripts/check-gate-evidence.mjs:17-24/40-68/76-105` | 六份 manifest / 纯判据 / `main()` 无档位分支 |
| `ecosystem.config.cjs:3-5` | 口径纪律原文：「`max_memory_restart` 是单进程重启触发项（上限口径），不是内存预算项——**两进程上限不可相加**进稳态预算判据」 |
| 同上 `:34` | `COLLAB_SPOOL_DIR=/home/ubuntu/flowweb-data/collab-spool`（树外绝对路径） |
| 同上 `:46` | `nice: 10`（worker） |
| `scripts/check-ecosystem.mjs:4/135/144/240` | nice 头注 / `app.nice===10` 断言 / **`rss <= 1900*MiB` 物理粗线** / OK 串 |
| `scripts/check-ecosystem.test.mjs:3/17/109-113` | nice 头注 / fixture / 专测整块 |
| `deploy/flowweb-pm2.service:13-14/19/31-32/34-36` | 1150M 算式注 / 方案 B 登记 / **`Restart=on-failure`+`RestartSec=5`（杀 node 5s 后拉起——事故工序必须走 `systemctl stop`）** / `TimeoutStopSec=150` / `MemoryMax=1150M`、`MemorySwapMax=128M` |
| `apps/api/prisma/schema.prisma:923-930` | `SystemHistory`：`id Int @id @default(1)` / `historyId String` / `epochStartedAt Timestamptz(3)` / `updatedAt @updatedAt`；行注释写明「bump 单事务提交后才允许启动；启动任一不匹配/缺失/为零=fail-closed」 |
| `apps/api/src/modules/collab/collab-spool.service.ts:9/17/350-358/543-546/1660/1793` | 段头 164B 含 `historyId`；**段级双栅栏（historyId 每次必查）**；整段隔离原因（`history-mismatch` 在内，零帧回放）；`restoreLockPresent()` 只读面（写入=运维工具，本服务只读不写不删）；`recoverScan`；`replayAll` |
| `apps/api/src/modules/collab/collab-spool.service.ts:765-780` | `adoptSilentForeignSegments`：`bad-header`/`history-mismatch`/`violation`/`truncate-failed`/`unproven-tail` 不收养，只有 `chain-stopped` 可收养 |
| `apps/api/src/modules/collab/collab.gateway.ts:945-949/963-970/988-1022` | `startCollabAfterLease`（租约持有后才跑 init 四步）；`requireSystemHistory` 快照 + `restoreLockPresent()` 求值门（`:969-970`）；violation/suspect → `wal_recovery_blocked` fail-closed 拒服务；`replayAll` 在 init 尾 |
| `apps/api/src/modules/collab/collab-lease.service.ts:69/147-163/193-194/225-226` | TTL 默认 **10s**（`COLLAB_LEASE_TTL_MS` 未设）；`attemptAcquire` 先 `INSERT … ON CONFLICT (scope) DO NOTHING` 再 CAS（仅 `owner IS NULL ∨ owner=self ∨ expiresAt<now()`），抢租约时 `epoch = epoch + 1`；release/renew 写形 |
| `apps/api/src/modules/collab/collab-write.port.ts:40/5` | `withDoc(projectId, fn)`=worker 写画布唯一端口（5 方法面），走 api 进程内的活文档 |
| `apps/api/src/config/queue.constants.ts:5-18` | 九条队列名（`execution`/`video-trim`/`video-separate`/`ai-image-edit`/`thumbnail-generator`/`temp-file-cleanup`/`banner-cleanup`/三条 subscription） |
| `apps/api/src/app.module.ts:57` / `apps/api/src/worker.module.ts:141` | `prefix: 'bull'`（两处同一值） |
| `apps/api/src/modules/execution/execution-daemon.module.ts:63-64` | `subscription-expire`、`subscription-grant-credit`（不在 `queue.constants.ts`） |
| `apps/api/src/modules/team/team.module.ts:24-25` | `team-recharge-close-expired`、`team-recharge-active-query`（不在 `queue.constants.ts`） |
| `apps/api/src/modules/storyboard/storyboard.constants.ts:5` | `STORYBOARD_STITCH_QUEUE = 'stitch'`（不在 `queue.constants.ts`） |
| `apps/api/src/modules/collab/collab-server.factory.ts:14-22/38-39` | `resolveCollabDebounce`：prod 2000ms，`maxDebounce=ceil(debounce×1.5)`=3000ms——**SIGKILL 丢数据窗契约值**（runbook `:334`） |
| `apps/api/src/modules/subscription/task/subscription-scheduler.service.ts:12-29` / `apps/api/src/modules/temp-cleanup/temp-cleanup.scheduler.service.ts:13-22` | repeatable job 在 `onModuleInit` 重建（jobId 固定）——**清队列不会永久丢掉周期任务**，但会丢被打断的一次窗口 |
| `apps/api/src/modules/collab/canvas-doc-update.repository.ts:1435-1446` | `assertSchemaGenerationDiscipline`：只比 `CanvasDoc.schemaVersion` 与代码常量（`schemaVersion` 不同且 `generation=0`，或高于代码 ⇒ 拒启）——**不看 Prisma 迁移、不看表上有没有列；发布物与库不一致时拦不住启动**。对齐手段=§3.7 第 8 步的迁移名集合全等，**不给这个函数加垫片** |
| `apps/api/src/modules/execution/intent-reconcile.service.ts:106` | `verifyActive` 启动全量扫（`IntentReconcile` 权威=恢复后的 PG 行） |
| `apps/web/src/stores/canvasCollabRuntime.ts:983-1003` | `handleClientOutdatedRecovery` 五步（导出信封→清 `knownHistoryId`+`localStorage['collab:history-id']`→`holdLocalDbIfDirty('client-outdated')` 真则留库、假则 `purgePidDbFamily`→BroadcastChannel 通告→`handleVersionTerminal` 强刷） |
| `scripts/pg-dump-daily.sh:28-42` | `DSN` 拼进 `pg_dump -Fc "$DSN"` **命令行**（本批改掉） |
| `scripts/check-collab-health.test.mjs:266/416/426` | 三处 `assert.deepEqual(r*.findings, [])`（**本批保持为空**） |
| `docs/superpowers/full-stack-backup.md:37/39-42/49-50/63/68-69` | §3.3 vacuum bump（**错**）、§3.4 `pg_restore -c --if-exists` 对在线库（**错**）、§5.1/§5.2 旧 `/home/ubuntu/wal-archive` + 手改 conf（**错**） |
| `deploy/nginx/collab-location.replace.conf:15` | `proxy_read_timeout 300s` |
| `apps/api/src/config/env.ts:149-219` | `COLLAB_*` 全族在 zod |

### 1.2 新机面（2026-11-30 实测）

| 项 | 实测 |
|---|---|
| 内存 / 磁盘 | 3659MB（available 2522MB）/ 69G 已用 7.5G（12%，约 61G 空闲）/ 4 核 |
| PG | 16.15；`data_directory=/var/lib/postgresql/16/main`；`config_file=/etc/postgresql/16/main/postgresql.conf` |
| PG 参数 | `wal_level=replica` / `archive_mode=off` / `archive_timeout=0` / `synchronous_commit=on` / `fsync=on` / `full_page_writes=on` / `checkpoint_timeout=5min`（默认） |
| 库 locale | `UTF8` / `datcollate=en_US.UTF-8` / `datctype=en_US.UTF-8`（`initdb` 空集群照抄） |
| **`conf.d`** | `/etc/postgresql/16/main/conf.d/` **已存在**（`postgres:postgres 755`）；`postgresql.conf:818` 有 `include_dir = 'conf.d'` |
| **`pg_hba.conf`** | **已有** `local replication all peer` + `host replication all 127.0.0.1/32 scram-sha-256` + `::1/128` 同款；文件在 `/etc/postgresql/16/main/`，**不在数据目录** |
| 角色 | `postgres` `repl=true super=true`；`flowweb` `repl=false super=false`，无 `pg_monitor` |
| `.pgpass` | **不存在**（本批新建，0600） |
| AppArmor | 模块已加载、24 profile enforce；**无 postgres profile**（本机不构成限制） |
| `crontab -l` | `no crontab for ubuntu`（**退出码 1——备份命令必须 `|| true`**）；root 仅腾讯云 stargate |
| `~/backups/` | 只有 3 份 `pre-migrate-*.dump` + 证书备份；**无 `daily-*`、无 `base-*`** |
| `/home/ubuntu/wal-archive` | 不存在（本批改到 `/var/lib/postgresql/wal-archive`） |
| `/home/ubuntu/flowweb/.data` | **不存在** |
| 服务器仓 | `/home/ubuntu/flowweb` **没有 `.git`**——切发布物只能本地按修订 `--bits-only` 上传 |
| `/var/lib/postgresql` 链路 | `/`、`/var`、`/var/lib`、`/var/lib/postgresql`、`.../16` 均 755 可穿越；`.../16/main` 700，归档目录是其**兄弟** |
| MinIO | `flowai` 版本化 enabled（开启者未知）；`mc` 在 `/usr/local/bin/mc` |
| `node` / DSN | `/usr/bin/node` v22.23.5；`postgresql://flowweb:***@127.0.0.1:5432/flowweb` |

### 1.3 六条落地事实

**① `.data/` 不存在 → 三条 cron 都会静默失败。** `check-collab-health.mjs:520` 的 `stateDir=ROOT/.data`；`pg-dump-daily.sh:5` 的注释也是 `>> .data/...`。安装任何 cron 前必须 `mkdir -p`。

**② `nice: 10` 被五处钉死。** `ecosystem.config.cjs:46`、`check-ecosystem.mjs:4/135/240`、`check-ecosystem.test.mjs:3/17/109-113`。runbook `:75` 现写「保留为结构意图，**禁删**」——与裁定 B 冲突，同批改写。

**③ 线上 nginx `/collab` 与仓内片段逐行一致**——本批零动作，只留 `nginx -T` 证据。

**④ `pg_hba` 已有 replication 行**——建 `flowweb_backup` 后探针若通过，**不加行、不 reload**。

**⑤ `conf.d` 目录与 `include_dir` 都已存在**——drop-in 直接放进去即生效，不改发行版 `postgresql.conf`。

**⑥ 协作 spool 的段头栅栏在代码里已在跑。** `collab-spool.service.ts:9` 段头 164B 含 `historyId`；`:17` 段级双栅栏「historyId 每次必查」；`:350-358` 整段隔离含 `history-mismatch`（零帧回放）。**这就是「PG 回滚后必须在起 API 之前 bump `SystemHistory.historyId`」的机器依据。**

### 1.4 移交输入：gate-collab 六例（C 裁定另立）

| 用例 | 已知定性 |
|---|---|
| `collab-specb-perf.e2e.spec.ts` | 调已退役的 `probe.reconcile`（`apps/web/src/stores/specbPerfProbe.ts:6-7` 头注明载 Y2 A3 整删） |
| `collab-specb-public.e2e.spec.ts` | 断言 `naturalWidth>0` 需真 MinIO 对象，gate 固定 `MINIO_INIT=skip`（`scripts/gate-collab.mjs:26`） |
| `collab-r2-commands.e2e.spec.ts`（2 例） | 既存、未定性 |
| `collab-specb-geometry.e2e.spec.ts` T2a / T5b | 既存、未定性 |

---

## §2 三条 cron（Y7-1）

### 2.1 安装序

```bash
mkdir -p /home/ubuntu/flowweb/.data     # 必须先建
```

```
*/5 * * * * cd /home/ubuntu/flowweb && /usr/bin/node scripts/check-collab-health.mjs >> .data/collab-health.log 2>&1
17 3 * * * cd /home/ubuntu/flowweb && PATH=/usr/bin:/bin /usr/bin/bash scripts/pg-dump-daily.sh >> .data/pg-dump-daily.log 2>&1
47 3 * * * cd /home/ubuntu/flowweb && PATH=/usr/bin:/bin /usr/bin/bash scripts/pg-basebackup-daily.sh >> .data/pg-basebackup-daily.log 2>&1
```

- 三条都在 `.data` 存在之后安装；基础备份与 dump 错开 30 分钟。
- **删除面纪律不变**：`pg-dump-daily.sh` 只删 `daily-*`；`pre-migrate-*` 归 `deploy.sh` ② 所有权。
- **摘 cron 的第一行必须容忍空表**：`crontab -l > ~/backups/crontab.bak-<ts> || true`（无 crontab 时 `crontab -l` 退出 1）；**有内容才** `crontab -r`。

### 2.2 首跑与自证

- 出口判据要求**一份非空 `daily-*.dump` 和一份 `base-*` 在盘**——手工先跑一次，不必等 03:17/03:47。
- `check-collab-health.mjs` 首跑恒 exit 1（`insufficient-samples`）。

---

## §3 PITR 三件（Y7-2）

### 3.1 归档目录

```bash
sudo groupadd --system walarchive
sudo usermod -aG walarchive ubuntu
sudo mkdir -p /var/lib/postgresql/wal-archive
sudo chown postgres:walarchive /var/lib/postgresql/wal-archive
sudo chmod 2770 /var/lib/postgresql/wal-archive
sudo -u postgres touch /var/lib/postgresql/wal-archive/.write-probe
sudo -u postgres rm /var/lib/postgresql/wal-archive/.write-probe
```

- 父目录 755 可穿越（实测）；归档目录是 `16/main` 的**兄弟**，不在 700 的 `main` 之下。
- setgid（2770）：postgres 新建的段文件自动归组 `walarchive`；目录组有写权限 ⇒ ubuntu 的 cron 能删旧段。
- **不放进 `/home/ubuntu`；不建复制槽。**
- `usermod -aG` 对已存在会话不生效；cron daemon 重新 fork 时读新组，手工立刻验证用 `sg walarchive -c` 或重登。
- **建完目录补一条 ubuntu 侧非交互写探针**：

  ```bash
  sg walarchive -c 'touch /var/lib/postgresql/wal-archive/.ubuntu-probe && rm /var/lib/postgresql/wal-archive/.ubuntu-probe' \
    || { sudo systemctl restart cron; sg walarchive -c 'touch /var/lib/postgresql/wal-archive/.ubuntu-probe && rm /var/lib/postgresql/wal-archive/.ubuntu-probe'; }
  ```

  组权限没生效时 `pg_archivecleanup` 删不掉段，而 85% 水位只拒绝新 base、**不阻止 WAL 把盘写满**——这条探针是那一面唯一的早期判据。

### 3.2 drop-in 配置

新建 `/etc/postgresql/16/main/conf.d/99-y7-pitr.conf`：

```
wal_level = replica
archive_mode = on
archive_timeout = 300
archive_command = 'F="/var/lib/postgresql/wal-archive/%f"; if [ -f "$F" ]; then /usr/bin/cmp -s "%p" "$F"; else /bin/cp "%p" "$F.tmp" && /bin/sync "$F.tmp" && /bin/mv "$F.tmp" "$F"; fi && /bin/sync /var/lib/postgresql/wal-archive'
```

- `archive_mode` 只在重启后生效（`systemctl restart postgresql`，非 reload）。
- **`.tmp` 必须在 `mv` 前 `sync`；目录 `sync` 只有一处，在 `fi` 之后用 `&&` 接上**——`cmp` 成功和复制成功都会刷目录。崩在 rename 前后都不会把未落盘的段当成「已归档」，也不会因为目录项未落盘而永久丢掉一个已经被 PostgreSQL 记账的段名。**目录 `sync` 不能放在 `else` 里**：`mv` 已成功而目录 `sync` 失败时，PostgreSQL 重试会看见目标文件、`cmp` 成功、返回 0，目录项从此不再刷盘；掉电后这个段名会丢，而且不会再归档。目标已存在走 `cmp -s` 幂等，不做二次覆盖。**spec §3.2、`deploy/postgres/99-y7-pitr.conf` 与 plan Task 9 都用上面这一行。**
- 启用后立刻：

```bash
# 给人看的证据（5min 形态原样落证据文件，不参与算术）：
sudo -u postgres psql -tAc "SHOW archive_mode; SHOW archive_timeout; SHOW checkpoint_timeout;"
# 脚本算术口径（纯秒整数）：
sudo -u postgres psql -tAc "SELECT name, setting, unit FROM pg_settings WHERE name IN ('archive_timeout','checkpoint_timeout');"
```

### 3.3 不一致探针（必须打在**当前即将归档的那一段**）

**v3 打错了**：改一个**已归档成功**的文件不会让它再归档一次。`pg_switch_wal()` 归档的是**上一段**，不是目录里随便一个旧名字。

正确五步：

1. `SELECT pg_walfile_name(pg_current_wal_lsn());` 得到**当前段名**；
2. 用 **postgres 用户**在归档目录预先放一个**同名但内容不同**的文件（属主必须是 postgres，`cmp` 才读得到字节）；内容写点随机串即可，长度不必等于 16MB——`cmp -s` 在第一处差异就返回非 0；
3. `SELECT pg_switch_wal();`，确认 `pg_stat_archiver.failed_count` 增加；
4. **移走这个坏文件**（用 ubuntu，目录组 `walarchive` 有写权限），等归档器自己重试，确认文件被**正确的段**替换，且 `failed_count` 不再增加；
5. 坏文件留下去的话，这一段会永远重试，`pg_wal` 无法回收。

五步与清场结论落证据文件。

### 3.4 基础备份（plain 格式）

```
PGHOST=127.0.0.1 PGPORT=5432 PGDATABASE=flowweb PGUSER=flowweb_backup \
  pg_basebackup -D "$PARTIAL" -Fp -X stream
```

- **连接参数只走环境变量，`--dbname` 不出现**：口令来自 `~/.pgpass`（库名 `*`）；`pg_basebackup` 不带 `--dbname`，也不带任何 URL。§3.6 的三条一律同款。
- `-X stream` 保留；不用 `-z`；**不建永久复制槽，也不加 `--no-slot`**。PG 16 在 `-X stream` 下会自建一个备份结束即删除的**临时槽**；加 `--no-slot` 后 `wal_keep_size=0`（2026-11-30 实测）会让一次稍长的备份因 WAL 被回收而失败。
- **发布序**：先写 `~/backups/.base-<ts>.partial` → `backup_label` 解析出 **24 位段名** → `mv` 成 `~/backups/base-<ts>`。
- 解析规则只有一行：`START WAL LOCATION: … (file <24 hex>)`；对不上就 `die`，**不删任何 WAL、不猜段名**。
- **脚本开头删掉上次留下的 `.base-*.partial`**——失败的 plain 目录有一整份数据目录那么大，留着会每晚叠一份。**删除在磁盘探测之前**：失败的 plain 目录自己就能把盘顶过 85%，先探测再删除会让下一次运行永远删不掉它。删完再探测；`used` 不是整数，或者大于 85，就 `die`：不删 WAL，不删已经完成的 `base-*`（此刻 `.partial` 已清空，`die` 不会遗留新的）。**`pg_archivecleanup` 的二进制必须找到，找不到即 `die`、不开始备份**——cron 的 `PATH=/usr/bin:/bin` 上没有它（Debian 装在 `/usr/lib/postgresql/16/bin`），裸调用失败时每天的 base 仍报成功、WAL 按约 4.6GB/天涨，26 小时的 `base-backup-age` 看不见这件事，要等 `archive_command` 因磁盘满失败才红。**命令失败（段名、权限）维持只警告、不多删**：

  ```bash
  ARCHIVECLEANUP=$(command -v pg_archivecleanup || true)
  [[ -n "$ARCHIVECLEANUP" && -x "$ARCHIVECLEANUP" ]] || ARCHIVECLEANUP=/usr/lib/postgresql/16/bin/pg_archivecleanup
  [[ -x "$ARCHIVECLEANUP" ]] || die "pg_archivecleanup 不在 PATH，也不在 /usr/lib/postgresql/16/bin——不开始备份"
  "$ARCHIVECLEANUP" /var/lib/postgresql/wal-archive "$oldest_seg" || log "WARNING pg_archivecleanup 失败（只多留 WAL）"
  ```

  **与同仓 `pg-dump-daily.sh:54-55` 和 `--bits-only` 是同一句——探测失败即退出；不许把 `used` 设成 0 继续，那会把水位门绕开。**

**体积口径（v3 的「上限」撤回）**：`archive_timeout=300` 只保证**有提交时最迟 300 秒切出一段 16MB**；写得比这快，段会更密，**体积没有这个顶**。这台机器一旦打开归档，空闲也会按 `archive_timeout`（且期间有过任何 WAL 活动，含一次 checkpoint）的节奏出段，量级约 **4.6GB/天**（16MB × 288）；两份日备之间大约留两天，约 **9GB**。现有约 **61GB** 空闲放得下；26 小时的 `base-backup-age` 会在磁盘被写满之前变红。磁盘真满时 `archive_command` 失败、`pg-archiver-failed` 会红。归档是否停摆归 §4 的 `pg-archiver-stalled`（阈值 `2 × max(archive_timeout, checkpoint_timeout)`）。

### 3.5 RPO 的操作定义（三行，不得合并）

| 场景 | RPO | 依据 |
|---|---|---|
| 磁盘还在，当前段已经 `pg_switch_wal` 归档，或已从 `pg_wal` 补进归档目录 | **已提交事务在 WAL 里** | `synchronous_commit=on`；恢复回放到最后 |
| 磁盘还在，当前段丢失，归档在成功 | **≤ 5 分钟** | `archive_timeout=300`、`failed_count` 窗口增量为 0；丢的是最后一段未归档提交 |
| **主机丢失 / 整盘丢失** | **未设防**（除非云盘快照已开并写进证据） | WAL 与 dump 同机同盘 |

**不把 WAL 拷到同机 MinIO**——那不是异地。主机丢失面=腾讯云磁盘快照；登记快照策略**是否已开**。新 evidence 正文不得出现「证据作废」四字。

### 3.6 备份角色 `flowweb_backup`

新建 `flowweb_backup`：`LOGIN`、`REPLICATION`、`pg_read_all_data`、`pg_monitor`。**口令只用 `[A-Za-z0-9]`，只放在 `/home/ubuntu/.pgpass`（0600）；建角色的 SQL 写进 0600 文件、执行完立刻删除。口令不进命令行、不进证据、不进 shell 历史。**

**应用角色 `flowweb` 不加 `REPLICATION`，也不加 `pg_monitor`。** `pg_dump`、`pg_basebackup`、巡检读 `pg_stat_archiver` 都走 `flowweb_backup`。

**`flowweb_backup` 只读。不授 `pg_write_all_data`。** 事故工序第 7 步的 bump DO 块**不走它**——`pg_read_all_data` 只有读，写语句会权限失败、事务进不去。DO 块用 `sudo -u postgres psql` 的 peer 连接执行。

**连接参数放在环境变量里，不放进进程命令行**——`ps` 对所有用户可见命令行，环境变量只有本用户和 root 能读。**现有 `pg-dump-daily.sh:28-42` 把整段 URL 放进 `pg_dump` 参数，同批改掉；`deploy.sh:145` 那次迁移前备份同样改掉。**

**不再从 `apps/api/.env` 的 `DATABASE_URL` 里取 `flowweb` 的连接串。** `pg-dump-daily.sh`、新的 base 脚本、巡检里的 psql、`deploy.sh:145` 的 `pre-migrate-*` 一律用 `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER=flowweb_backup`，口令只走 `.pgpass`。这也是为什么备份面不需要动应用角色的权限：`flowweb` 仍然 `rolreplication=false`、无 `pg_monitor`。

**`.pgpass` 的库名必须是 `*`，不能写 `flowweb`。** `pg_basebackup` 的口令查找库名是 **`replication`**（不是目标库名）——只写 `flowweb` 一行时 `psql` 能通、基础备份探针不通。文件 0600，一行：

```
127.0.0.1:5432:*:flowweb_backup:<口令>
```

`pg_hba` 已有 `host replication all 127.0.0.1/32 scram-sha-256`——**replication 不为它再加行**。普通连接要单独一行；**先探，只在失败时补**：

```bash
# 普通连接探针（.pgpass 已就位后）
PGHOST=127.0.0.1 PGPORT=5432 PGDATABASE=flowweb PGUSER=flowweb_backup \
  psql -tAc "SELECT 1" || {
    # 仅在失败时补这一行，然后 reload（replication 行是 all，不加）
    echo 'host flowweb flowweb_backup 127.0.0.1/32 scram-sha-256' \
      | sudo tee -a /etc/postgresql/16/main/pg_hba.conf
    sudo -u postgres psql -c "SELECT pg_reload_conf();"
  }
```

两个探针（`pg_basebackup -Fp -X stream` 与 `SELECT failed_count FROM pg_stat_archiver`）**都通过之后**才认为角色面收口，并把 `flowweb` 仍是 `rolreplication=false`、无 `pg_monitor` 一并落证据。

```bash
# 建角色（superuser）。pg_hba 是 scram-sha-256——没有口令时两个探针都会失败，后面的归档和 cron 全部做不了。
# 口令只用 [A-Za-z0-9]，用 read -rs 读进变量：不进命令行、不进证据、不进 shell 历史。
# SQL 写进 0600 文件，执行完立刻删除。文件是 ubuntu 的 0600，postgres 读不了（-f 会 permission denied），
# 所以由 ubuntu 侧 shell 重定向喂 psql 的 stdin——等价于 -f，口令不进任何进程的命令行。
umask 077
read -rs -p 'flowweb_backup 口令: ' PW; echo
[[ "$PW" =~ ^[A-Za-z0-9]+$ ]] || { echo '口令只允许 [A-Za-z0-9]'; unset PW; exit 1; }
PW_FILE=$(mktemp /home/ubuntu/.y7-role-pw.XXXXXX)          # mktemp 已是 0600
printf "CREATE ROLE flowweb_backup LOGIN REPLICATION PASSWORD '%s';\n" "$PW" > "$PW_FILE"
sudo -u postgres psql -v ON_ERROR_STOP=1 < "$PW_FILE"
rm -f "$PW_FILE"
sudo -u postgres psql -c "GRANT pg_read_all_data, pg_monitor TO flowweb_backup;"
printf '127.0.0.1:5432:*:flowweb_backup:%s\n' "$PW" > /home/ubuntu/.pgpass
chmod 600 /home/ubuntu/.pgpass
unset PW
# 探针：环境变量传参，命令行不含口令
PGHOST=127.0.0.1 PGPORT=5432 PGDATABASE=flowweb PGUSER=flowweb_backup \
  pg_basebackup -D /tmp/y7-bb-probe -Fp -X stream
rm -rf /tmp/y7-bb-probe
# 归档统计探针（必须返回一行整数）
PGHOST=127.0.0.1 PGPORT=5432 PGDATABASE=flowweb PGUSER=flowweb_backup \
  psql -tAc "SELECT failed_count FROM pg_stat_archiver"
```

`pg_switch_wal()` 仍用 `sudo -u postgres`，不靠应用角色。

### 3.7 事故恢复顺序（磁盘还在时唯一的一条）

演练证明备份能在临时实例里读出来；**下面这条才是把数据放回生产**。

**先决：协作 spool 不在 PG 数据目录里，也不随 PITR 回滚。** 它的绝对路径由 `ecosystem.config.cjs:34` 写死（`COLLAB_SPOOL_DIR=/home/ubuntu/flowweb-data/collab-spool`）——`restore.lock` 就在这个目录下。段头 `historyId` 与 `SystemHistory` 不一致时启动**整段隔离、零帧回放**（`collab-spool.service.ts:17/350-358`）。

**两道闸都必须接上，缺一不可：**

- **闸一（historyId）**：`startCollabAfterLease`（`collab.gateway.ts:945`）在拿到 `scope='primary'` 租约之后才跑 `recoverScan`，init 尾 `replayAll` 把 `walSeq > pgSeq` 的帧写回 PG。**段头与库里的 `historyId` 相同时，这些帧会被接受**——所以 bump 必须发生在 API 进程启动之前。
- **闸二（`restore.lock`）**：`collab.gateway.ts:968-970` 只在 `restoreLockPresent()` 为真时才求值时间戳栅栏；为真且段比 `epochStartedAt` 新 → `recoverySuspect` → `wal_recovery_blocked` **启动失败、零回放**。**忘了 bump 时，这一闸就是唯一的拦截面。** 文件由运维写入，代码只读不写不删（`collab-spool.service.ts:543-546`）。

**工序：**

1. **摘 cron、停 `flowweb-pm2`、立刻写锁、证明 30 秒不拉起。** PG 仍在线（第 2 步要用 `pg_switch_wal`）；`postgresql@16-main` 在换数据目录前（第 5 步）才停。

   `deploy/flowweb-pm2.service` 的 `ExecStart` 是**前台** `pm2-runtime`，不是常驻 daemon——所以这条链只能走 `systemctl stop`；`TimeoutStopSec=150`（worker 排空），stop 会等到进程退出。`Restart=on-failure`+`RestartSec=5` 是失控面：杀掉 node 约 5 秒后 unit 会自己把 API 拉起来，那时 bump 还没做、段头与库里的 `historyId` 相同，`replayAll` 会把回滚的帧写回去。**「确认没有残留 node」挡不住这条路径。**

   **cron 必须先摘**：`pg_archivecleanup` 会在换数据目录期间删掉恢复还要用的 WAL。

   ```bash
   BAK=/home/ubuntu/backups/crontab.bak-$(date +%Y%m%d%H%M%S)
   crontab -l > "$BAK" || true          # 无 crontab 时 crontab -l 退出 1——必须容忍
   [ -s "$BAK" ] && crontab -r || true  # 空表不执行 crontab -r
   sudo systemctl stop flowweb-pm2
   # 停稳即写第二闸（赶在 RestartSec=5 的空窗之前，不等任何秒数）：
   printf 'y7 restore %s\n' "$(date -Is)" > /home/ubuntu/flowweb-data/collab-spool/restore.lock
   ```

   然后**连续 30 秒**同时满足两条才继续，任一条不满足就停在这里，**锁留着，不切 WAL，不换数据目录**：

   ```bash
   for i in $(seq 1 30); do
     systemctl show -p ActiveState --value flowweb-pm2 | grep -qx inactive || { echo 'unit 非 inactive'; exit 1; }
     # 行首锚=argv[0] 必须是 node/PM2；检查命令自身（ps/grep/bash -c）的 argv[0] 不是它们，天然排除。
     # v6 的 pgrep -af 'dist/main.js|…' 匹配自身命令行，30 秒证明恒失败——禁用。
     # ^(PM2|pm2) ：pm2 把 God 进程标题改成 "PM2 v…: God Daemon"，里面没有 pm2-runtime/dist 路径——不单列就漏过去。
     if ps -eo args= | grep -Eq '^(PM2|pm2) |^(node|/usr/bin/node|/usr/bin/pm2-runtime)( .*)?(pm2-runtime|dist/main\.js|dist/main-worker\.js)'; then
       echo '残留进程'; exit 1
     fi
     sleep 1
   done
   echo 'inactive-30s-no-process'
   ```

   **这 30 秒里不要跑任何 `pm2` 命令（含 `pm2 list`）**——`^(PM2|pm2) ` 会把它算成残留进程。v6 的 `pgrep -af 'dist/main.js|…'` 会匹配到自己的命令行，30 秒证明会永远失败；这里用 `ps` 行首锚排除自身。pm2 把 God 进程的标题改成 `PM2 v…: God Daemon`，里面没有 `pm2-runtime`、也没有 `dist/main.js`——只锚 node 路径时 God 进程会漏过去，所以行首单列 `^(PM2|pm2) `。**进程检查只有这一条命令，spec §3.7、§14 段 A 与 plan Task 13 同一句。**

   **锁的路径就是 `COLLAB_SPOOL_DIR` 本身**（`ecosystem.config.cjs:34` 写死），也就是 `restoreLockPresent()` 做 `stat(join(this.dir,'restore.lock'))` 的那个目录（`collab-spool.service.ts:543-546`）。**不在 owner 子目录里。**

2. **PG 仍能起来时**：用 postgres 用户 `SELECT pg_switch_wal();`，**等到刚切下来的那个段文件出现在 `/var/lib/postgresql/wal-archive`** 再继续。当前段还在 `pg_wal` 里、尚未归档时，只靠归档回放不到这段里的提交。
   **PG 已经起不来时**：把生产 `pg_wal` 里**尚未出现在归档目录**的段文件补进归档目录，**包含 `.history`**。**不要为了这一步去建复制槽**（`wal_keep_size=0` 实测）。

3. **在临时目录做 PITR。** 恢复目标时间用**事故前的 `timestamptz`**（带时区偏移，不用无时区本地时间字符串），或用 §3.8 那一拍。演练用 `pause`；**真事故用 `promote`**。核对探针或业务表之后，按第 4 步 promote、checkpoint、停干净、剥掉恢复配置。

4. **真事故的收尾顺序（演练不做这一段）：**

   ```bash
   # 临时实例 recovery_target_action = promote
   sudo -u postgres psql -h /tmp -p 55432 -tAc "SELECT pg_is_in_recovery();"   # 等到 false
   sudo -u postgres psql -h /tmp -p 55432 -c "CHECKPOINT;"
   sudo -u postgres /usr/lib/postgresql/16/bin/pg_ctl -D /tmp/y7-pitr-drill-<ts>/data -m fast stop
   rm -f /tmp/y7-pitr-drill-<ts>/data/recovery.signal
   # 去掉 postgresql.auto.conf 里的 restore_command 与 recovery_target_*
   ```

   **暂停中的数据目录控制文件仍处在恢复态**——直接删 `recovery.signal` 就换进生产，生产库起不来。必须先 `promote` 到非恢复态，再停干净、再剥配置。

5. **停生产 PostgreSQL，换数据目录。** 把 `/var/lib/postgresql/16/main` 改名为 `main.pre-restore-<ts>`——这是本次事故的回退副本，**先留着**。核对过的目录换成新的 `main`，`chown postgres:postgres`。**换上去之前确认目录里已经没有 `recovery.signal` 和 `recovery_target_*`/`restore_command`。** Debian 的正式配置在 `/etc/postgresql`，但 `postgresql.auto.conf` 和 `recovery.signal` **跟着数据目录走**。

6. **启动 PostgreSQL**，确认 `SHOW data_directory` 仍是 `/var/lib/postgresql/16/main`。

7. **用 postgres 跑一段会自己打回事务的 DO 块。** 执行前先核对目标，对不上就退出，DO 块不跑：

   ```bash
   sudo -u postgres psql -h /tmp -d flowweb -p "$TARGET_PORT" -v ON_ERROR_STOP=1 -c \
     "SELECT inet_server_port(), current_setting('data_directory');"
   ```

   演练端口不是 5432，`data_directory` 在 `/tmp/y7-pitr-drill-<ts>/data`。真事故端口是 5432，`data_directory` 是已经换上的 `/var/lib/postgresql/16/main`。

   ```bash
   sudo -u postgres psql -h /tmp -d flowweb -p "$TARGET_PORT" -v ON_ERROR_STOP=1 <<'SQL'
   DO $$
   DECLARE
     n int;
   BEGIN
     UPDATE "SystemHistory"
     SET "historyId" = gen_random_uuid()::text,
         "epochStartedAt" = now(),
         "updatedAt" = now()
     WHERE id = 1;
     GET DIAGNOSTICS n = ROW_COUNT;
     IF n <> 1 THEN
       RAISE EXCEPTION 'system history bump affected % rows', n;
     END IF;
     UPDATE "CollabLease"
     SET owner = NULL, "expiresAt" = NULL, "renewedAt" = NULL
     WHERE scope = 'primary';
     IF EXISTS (
       SELECT 1 FROM "CollabLease"
       WHERE scope = 'primary' AND owner IS NOT NULL
     ) THEN
       RAISE EXCEPTION 'primary lease still held';
     END IF;
   END $$;
   SQL
   ```

   **`CollabLease` 行可以不存在——缺行是成功。** `attemptAcquire` 先 `INSERT … ON CONFLICT (scope) DO NOTHING` 再抢（`collab-lease.service.ts:147-163`），缺行会被它自愈。**行还在且 `owner` 非空才是失败。** `epoch` 列保留，继续单调增加；**不 DELETE 租约行、不改 `epoch`**。行还在时，下次 `attemptAcquire` 会 `epoch + 1`；行不在时，启动会插入 `epoch = 0`——旧进程已经确认退出，这个回绕可以接受。

   **为什么租约行必须一起清**：换上去的数据目录带着**目标时刻**的 `CollabLease` 行。`attemptAcquire` 的 CAS 只在 `owner IS NULL`、`owner` 是自己、或 `expiresAt < now()` 时才能拿走 primary。恢复出来的行若 `expiresAt` 还在墙钟未来，新进程会一直 `ready=lease-*`。**「等 15 秒让租约过期」只属于「库还没换、放弃恢复、重新 `systemctl start`」那一条**——换上去的行不继承它；**成功路径以这段 SQL 清租约为准**。

   **异常即回滚，锁保持，unit 保持停止。**

   **这一 bump 会隔离哪一小段帧**：目标时刻之前**已经 fsync、但还没刷进 PG** 的 spool 帧。产品上这段的上限就是 `maxDebounce=ceil(2000×1.5)=3000ms`（`collab-server.factory.ts:14-22/38-39`；runbook `:334` 的 SIGKILL 丢数据窗契约值）。**实现时按整段隔离做，不做按时间挑帧回放。** 不一致的段由 `adoptSilentForeignSegments` 排除（`collab-spool.service.ts:765-780`：`bad-header`/`history-mismatch`/`violation`/`truncate-failed`/`unproven-tail` 不收养，并写 `.quarantine` sidecar）；**不使用 `--adopt-wal`，spool 目录留在原地，不删段。**

8. **只读比对迁移名集合，禁止 `./deploy.sh full` 与 `./deploy.sh api`。**

   **为什么禁**：`cutover_api` 在重启之前跑 `npx prisma migrate deploy`（`deploy.sh:172`），随后 `pm2 startOrReload`（`deploy.sh:187` 与 `:189`）。unit 的 `ExecStart` 是前台 `pm2-runtime` —— `systemctl stop` 之后这条 pm2 命令会另起一个**不归 unit 管**的进程。此时第 7 步已换 `historyId`，但**队列还在**：worker 会把事故 job 写进新代，段头栅栏不再隔离它们。而且 `deploy_api` 的上传段在 `cutover_api` 之前就已经把 `src` 换上线（`deploy.sh:354`）、清空并替换 `prisma/migrations`（`deploy.sh:363`），`dist`/`shared dist` 要到第 ④ 步才换——停在 `cutover_api` 之前 return 的路径只有 `--bits-only`。

   **`assertSchemaGenerationDiscipline` 也兜不住**：它只比 `CanvasDoc.schemaVersion` 与代码常量（`canvas-doc-update.repository.ts:1435-1446`）——**不看 Prisma 迁移、不看表上有没有列；`generation > 0` 而库里缺列时断言放行。** 对齐手段是下面的迁移名集合，**不是给这个函数加垫片**。

   做法：

   ```bash
   # 恢复库已完成迁移（只读）
   sudo -u postgres psql -d flowweb -p 5432 -tAc \
     "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name;"
   # 即将运行的发布物目录（对齐用 worktree）
   ls -1 "$BITS_SRC/apps/api/prisma/migrations" | grep -v migration_lock | sort
   ```

   - **操作者先比**：恢复库与**服务器上当前发布物**的 `apps/api/prisma/migrations` 目录名排序后的列表**集合全等** ⇒ 什么都不部署，直接跳到第 9 步。
   - **不等** ⇒ 本地 `git worktree add --detach /tmp/y7-bits <集合全等的那个修订>`，在 worktree 里安装并构建，再 `./deploy.sh api --bits-only --migration-head <该修订排序后的最后一项> --bits-src /tmp/y7-bits` 上传。该函数**在 `preflight` 之前分派返回**：不跑 preflight，不跑 migrate，不调用现有 pm2 行，不 `systemctl`；**工具侧先做只读比对**——本地叶子比对（任何 `ssh` 之前）过了，先 `ssh` 确认 `flowweb-pm2` 为 `inactive`，再 `ssh` 只读打**服务器上的恢复库**（`sudo -u postgres psql` 跑在远端，`deploy.sh` 在操作者机器上，本机没有这个库），不等即退、不做任何写；上传前再过与 `deploy_api` 相同的磁盘水位。**api、shared、web 的本地构建都在第一份 `tar` 之前**；四目录只上传到 `dist.next`/`packages/shared/dist.next`/`prisma.next`/`src.next`，再在同一个 `set -e` 远程脚本里一次性换上（正向三步 `rm -rf X.prev` → `[ ! -d X ] || mv X X.prev` → `mv X.next X`，三步用分号配 `set -e`），换完再换五个清单文件（先 `cp` 成 `.prev`）、原样接 `deploy_api` 的条件 install。**web 的解包和换上仍是条件 install 之后的两次 `set -e` 的 `ssh`**——解包一条（只解到 `dist.next`）、换上一条（正向三步），中间没有「`&&` 链断掉、分号后面的换目录照样执行」的路径。**工具永远用含 `--bits-only` 的这份 deploy.sh**——`deploy.sh:16` 会 `cd` 回它自己的仓：检出的旧修订里没有这个旗标（旧脚本会 `migrate deploy` 再 `pm2 startOrReload`），绝对路径跑新脚本也会 `cd` 回新仓，产物全部读 `--bits-src`。**条件 install 完成后，函数内再做同一次只读 `ssh` SELECT 比对**——仍不等则退出 1、unit 保持停止、锁不删；这一步写进函数，不只靠工序里人记得比。
   - **条件 install 完成后，函数内做同一次只读 `ssh` SELECT 比对**；仍不等 ⇒ **unit 保持停止，`restore.lock` 保持不删**、退出 1。**不拿当前 HEAD 去盖一个更老的库。**
   - 服务器 `/home/ubuntu/flowweb` 没有 `.git`——切发布物只能本地用该修订 `--bits-only` 上传，不能 `git checkout`。**不要把迁移笔数写死。**

**`./deploy.sh api --bits-only --migration-head <name> [--bits-src <绝对路径>]` 的契约（十条，实现与文本锚测试同源）：**

   1. **只允许配 `api`。** 配上 `--rollback`，或配上 `web` / `full` / `ffprobe`，直接退出 1。这条校验放在旗标解析之后、`case "$MODE"` 之前；**`case` 只改 `api)` 这一支，其余分支不动**。
   2. **在 `case api` 里、`preflight` 之前进入 `deploy_api_bits_only` 并 `exit`。** 不跑 preflight，不跑 `migrate deploy`，不调用现有那几行 `pm2 startOrReload`，不 `systemctl`。
   3. **`--bits-src <绝对路径>` 缺省是脚本所在仓。** `--bits-src` 不配 `--bits-only` 时退出 1。**本地迁移末项、构建产物、`prisma`、`src`、`packages/shared`、`apps/web/dist`、五个清单文件、`lockfile` 的 `sha256sum`、`build-info.json` 里的 git——全部读 `BITS_SRC`**（`git -C "$BITS_SRC" rev-parse --short HEAD`）；传给 `--migration-head` 的名字同样取 `$BITS_SRC` 的迁移末项。**旧产物永远放在单独的 git worktree**：`deploy.sh:16` 会 `cd` 到脚本自己的目录——检出旧修订再跑 `./deploy.sh`，跑到的是旧脚本（旧脚本没有 `--bits-only`，会 `migrate deploy` 再 `pm2 startOrReload`）；用绝对路径去跑新脚本，它又会 `cd` 回新仓。
   4. **`$BITS_SRC` 的 `apps/api/prisma/migrations` 按名字排序的最后一项必须等于 `--migration-head`**，否则退出，**什么都不上传、不连服务器**——叶子比对在本地、任何 `ssh` 之前（现网「假叶子」用例靠这一条保持不触网）。叶子通过之后：先 `ssh` 确认 `flowweb-pm2` 为 `inactive`，再 `ssh` 只读打**服务器上的恢复库**——`deploy.sh` 跑在操作者机器上，恢复库在那台机器的 5432，本机（Windows）没有 `sudo -u postgres`：

      ```bash
      RESTORED=$(ssh -i "$KEY" "$SERVER" "sudo -u postgres psql -d flowweb -p 5432 -tAc \"SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name;\"" | tr -d '\r' | sed '/^$/d')
      LOCAL_SET=$(ls -1 "$BITS_SRC/apps/api/prisma/migrations" | grep -v '^migration_lock' | sort | tr -d '\r' | sed '/^$/d')
      [[ "$RESTORED" == "$LOCAL_SET" ]] || { echo "迁移集合不等（恢复库 vs $BITS_SRC）——什么都不上传"; exit 1; }
      ```

      两边都剥 `\r` 再比——操作机是 Windows，`ls | sort` 进命令替换会带上 `\r`，对齐的库会被判成不等、拒绝上传；`sed '/^$/d'` 去空行。不等就退出，**不打 tar**。
   5. **远端先确认 `flowweb-pm2` 的 `ActiveState=inactive`**（`systemctl show -p ActiveState --value flowweb-pm2`）。不是 `inactive` 就退出，不上传。
   6. **上传前先过磁盘水位**，与 `deploy_api` 同一判据：`df --output=pcent /` 的 `USED` 不是整数或 `>85` 即退出，**什么都不上传**。
   7. **只上传到 `dist.next`、`packages/shared/dist.next`、`prisma.next`、`src.next`**，再在**同一个 `set -e` 远程脚本**里一次性换上 `dist`、`packages/shared/dist`、`prisma`、`src`。正向三步**每个目录都相同**，与 `deploy_web` 同形，**三步用分号配 `set -e`**：

      ```
      rm -rf X.prev
      [ ! -d X ] || mv X X.prev
      mv X.next X
      ```

      **不要收成一条没有大括号的 `&&` 链**：`rm -rf X.prev && [ ! -d X ] || mv X X.prev && mv X.next X` 在旧目录不存在时会短路，新目录换不上去。**这是发布形态，不是回滚形态。** §8.1 的 `rm -rf X.next && mv X X.next && mv X.prev X` 只能用于「已经换上去、要退回旧一份」；把它当发布命令会先删掉刚上传的 `.next`、再把旧目录搬回原处——脚本退出 0 但什么都没换。**远程脚本中途非 0 退出时 unit 保持停止**；某个目录同时有 `X` 和 `X.prev` 时，才用 §8.1 的回滚三步；`X` 已经不在、只剩 `X.prev` 时，执行 `mv X.prev X`。
   8. **四目录换完后，五个清单文件先 `cp` 成同名 `.prev` 再覆盖**：根 `package.json`、`apps/api/package.json`、`apps/web/package.json`、`packages/shared/package.json`、`pnpm-lock.yaml`——全部取自 `$BITS_SRC`。**然后原样抄 `deploy.sh` 里按 `.installed-lock-sha` 判断的那段 install**（`deploy.sh:267-276`：`$BITS_SRC` 的 `pnpm-lock.yaml` 的 sha 与服务器 `.installed-lock-sha` 相同就只 `npx prisma generate`；否则 `pnpm install --frozen-lockfile`、`npx prisma generate`，再写回 `.installed-lock-sha`；**`LOCK_DONE` 读回来也剥 `\r`**——不剥会把 `lockfile` 实际未变判成不等，每次事故都重跑 `pnpm install`）。**运行时依赖在服务器 `node_modules`，`prisma generate` 也靠它**——只换 dist/src/prisma/shared 时，坏迁移回退后旧 dist 会配上新依赖。这段的两个分支各自已带 `npx prisma generate`，不另加。**不跑 migrate，不调 pm2，不 `tar scripts/`**（`--bits-only` 不覆盖 `scripts/`，否则旧修订会把 `clear-bull-prefix.mjs` 冲掉）。
   9. **本地构建在 `$BITS_SRC` 里跑**（`rmSync`/`pnpm --filter build` 一律 `$BITS_SRC` 相对），**不调用 `deploy_web()`**——它从脚本所在仓构建 web（`deploy.sh:222-229`），集合不一致时会变成旧 API 配新 web。**`check-no-testutils-in-dist.mjs` 只认不以 `--` 开头的位置参数**——verify 链的调用是 `node scripts/check-no-testutils-in-dist.mjs --require-dist`（`verify-manifest.mjs`），把 `argv[2]` 当路径会把 `--require-dist` 解析成一个不存在的目录、按「dist 未构建」退出 1，`pnpm verify` 必红。**体内调用写成 `node scripts/check-no-testutils-in-dist.mjs --require-dist "$BITS_SRC/apps/api/dist"`**——旗标会被「不以 `--` 开头」的解析丢掉，路径测试仍能命中；缺 dist 时走现有的「dist 未构建」失败，不会打印 SKIP 后退出 0。有位置参数时只扫那个目录、**不扫脚本所在仓的 `dist-drill`**（`--bits-only` 不上传它）；没有位置参数时，`--require-dist`、缺省 dist、`dist-drill` 三条行为保持现状。
   10. **web 在 `$BITS_SRC/apps/web` 里构建**（与 `deploy_web` 相同的 `rm -rf dist && npx vite build`——新鲜 worktree 没有现成的 `apps/web/dist`，只构建 api/shared 会把旧的或空的 web 产物传上去），再用**两次 `set -e` 的 `ssh`** 换目录——解包与换上不在同一条命令里，中间没有「`&&` 链断掉、分号后面的换目录照样执行」的路径（`deploy.sh:227` 现网写法是整段 `&&` 并用 `{ [ ! -d dist ] || mv dist dist.prev; }` 括起判断）：

      ```bash
      tar czf - -C "$BITS_SRC/apps/web/dist" . | ssh -i "$KEY" "$SERVER" "set -e; cd $REMOTE_DIR/apps/web && rm -rf dist.next && mkdir -p dist.next && cd dist.next && tar xzf -"
      ssh -i "$KEY" "$SERVER" "set -e; cd $REMOTE_DIR/apps/web && rm -rf dist.prev; [ ! -d dist ] || mv dist dist.prev; mv dist.next dist"
      ```

      **web 上传不重启 API**。

   **文本锚测试钉死**：`deploy_api_bits_only` 函数体内**没有** `migrate deploy`、**没有** `pm2 startOrReload`、**没有** `cutover_api`、**没有** `deploy_web` 的调用、**没有** `mv X.prev X` 这一回滚搬回动作、**没有** `ecosystem.config.cjs` 的上传、**没有** `scripts/` 的 `tar`；四目录的换法只有 `rm -rf X.prev` / `[ ! -d X ] || mv X X.prev` / `mv X.next X` 这一种形态（上传段里 `rm -rf X.next` 是清空暂存目录，合法）；**web 换目录没有 `tar xzf - && … rm -rf dist.prev; …` 这种 `&&` 链后接分号三步的形态**——解包与换上是两次 `set -e` 的 `ssh`；体内**有** `pnpm install --frozen-lockfile`、有 `df --output=pcent`、有 `--bits-src`、有五个清单文件、有 `git -C "$BITS_SRC"`、有 `--require-dist "$BITS_SRC/apps/api/dist"` 这条调用、**集合比对打在 `ssh` 远端**（`sudo -u postgres psql` 出现在 `ssh "$SERVER"` 的远端命令串里，本机裸调即红）且**先于任何 `tar czf`**，`RESTORED` 与 `LOCAL_SET` 两条都带 `tr -d '\r'`；**install 之后、函数收尾前**有同一次 `ssh` 只读 SELECT 复查，仍不等则退出 1；**分派行是一行**——`api)` 行内既有 `--bits-only` 分支也有 `--rollback` 分支（`check-ecosystem.mjs:198` 的 `/api\)[^\n]*ROLLBACK/` 不跨行，`--bits-only` 分支把 `api)` 拆成第二行会让批末 `pnpm verify` 红）；**函数定义行首 `deploy_api_bits_only() {`、闭合 `}` 单独成行、install 那行的 `{ ... }` 配平**——`extractBashFunction` 把「深度回到 0 但末行不是单独的 `}`」当成提取失败，配平被打乱时文本锚会截到半个函数体；`--bits-only` 配 `--rollback`、`web`、`full`、`ffprobe` 四种组合都退出 1，且输出提到 `--bits-only`；`--bits-src` 不配 `--bits-only` 时退出 1。`check-no-testutils-in-dist.mjs`：只认不以 `--` 开头的位置参数，只带 `--require-dist`（无位置参数）时行为与现状一致。

9. **清掉 `REDIS_URL` 指向的库里的 `bull:*`，扫到空为止，再启动 unit。**

   PITR 只倒 PG；worker 的画布写入不走 spool 回放，走 `CollabWritePort.withDoc`（`collab-write.port.ts:40`）进 API 上正在服务的 Hocuspocus 文档，并记成新 `historyId` 下的新帧。队列里若还留着目标时刻之后的 job，worker 一起来就会把那次事故重新写进刚恢复的库。`intent-reconcile` 的权威是**恢复后的 PG 行**，不是 Redis 里的 job 状态。

   ```bash
   cd /home/ubuntu/flowweb && node scripts/clear-bull-prefix.mjs
   ```

   - **脚本自己找 `REDIS_URL`，不依赖 systemd 环境**（这一步是 `systemctl stop` 之后手工执行，systemd 的环境注入不在）：环境变量已有 `REDIS_URL` 就用它；没有则从 `apps/api/.env` 读 `REDIS_URL=` 那一行放进进程环境（不打印口令）；文件里也没有则退出 2。口令不补进命令行或 shell 历史。
   - **不能一边 SCAN 一边 DEL**——哈希表扩容时会漏键。unit 已停、没有新写入，所以**循环到一整轮 `SCAN MATCH bull:*` 结果为空**为止；最后再扫一次，**末次复查要把游标走回 `'0'` 的一整轮**逐页判空（空页且游标非 0 时后面还有键），计数不是 0 就退出非 0。
   - 脚本从环境里的 `REDIS_URL` 用 `URL` 解析**库号和口令**（无库号落到 0；无口令不设 auth），口令只进进程环境；只 `SCAN`/`DEL`，**拒绝任何 flush**。**脚本源码（含注释、字符串）不得出现 `flushdb`/`flushall` 两词**——测试是整文件匹配，注释写「禁止整库清空」。**只在 unit `inactive` 时跑**：unit 还在跑时 worker 会继续写入，循环也停不下来（§14 段 D）。
   - **测试只断言「循环直到 0」**：注入多轮非空页 + 末次一整轮为空页，断言 `calls === ['0','7','0','0']`、删除键序、末次复查页数 **4**；**不要断言「插 300 键单遍扫仍留键」**——Redis 扩容/缩容时的键搬迁未定义，那种夹具会变成对实现的误约束。
   - **不要按 `queue.constants.ts` 点名删**：`execution-daemon.module.ts:63-64` 还有 `subscription-expire` 与 `subscription-grant-credit`，`team.module.ts:24-25` 还有 `team-recharge-close-expired`/`team-recharge-active-query`，`storyboard.constants.ts:5` 还有 `stitch`。前缀 `bull` 是 `app.module.ts:57` 与 `worker.module.ts:141` 写死的——**按前缀清才覆盖得全**。
   - **禁止 `FLUSHDB`**：同一 URL 上还有认证用的键。

   `repeatable`（订阅两条、`temp-cleanup`）在 `onModuleInit` 重建（`subscription-scheduler.service.ts:12-29`、`temp-cleanup.scheduler.service.ts:13-22`），清掉只丢被打断的一次窗口。**清掉的一次性 job 不重投；执行类意图以恢复后的 PG 行为准。**

10. **删锁，紧接着启动 unit。**

    ```bash
    rm /home/ubuntu/flowweb-data/collab-spool/restore.lock
    sudo systemctl start flowweb-pm2
    ```

    **`rm restore.lock` 只放在 `systemctl start` 的上一行**，且必须在迁移集合已经相等、`bull:*` 已经扫空之后。bump 已经提交而锁还在时，磁盘上的旧段比新的 `epochStartedAt` 旧，时间戳栅栏不会误伤这一次启动；`history-mismatch` 会隔离旧段。锁若留过这次启动，之后新写的段会比 `epochStartedAt` 新，下一次正常重启会被栅栏打成 `wal_recovery_blocked`。**所以锁必须在启动前删掉，不能再早。**

11. **等服务就绪、装回 cron。** 等 `/api/ready` 为 ready，且 `CollabLease` 的 `scope='primary'` 的 `owner` 是新进程之后，再 `crontab /home/ubuntu/backups/crontab.bak-<ts>`。**不手工重投任何 job。**

12. **MinIO 不随 PG 回滚。** 同盘上的误删和覆盖按对象键查版本；整盘丢失与 PG 同一条，本批登记为未设防。**本批不加自动回滚对象的步骤。**

**两条路径的选择**：**优先走 PITR**。`pg_restore -c --if-exists` 只用于**目标时间已经早于两份 base 所覆盖的 WAL**。**逻辑恢复要保留 dump 里的属主**（这样表仍归 `flowweb`）；`--no-owner --no-acl` **只用于丢弃的演练库**。逻辑恢复只在目标时间早于两份 base 所覆盖的 WAL 时使用；临时集群自建 `flowweb` 角色，`pg_restore` 用 postgres 执行并保留属主。

**客户端侧（已有裁定路径，本批不改协议）**：`handleClientOutdatedRecovery`（`apps/web/src/stores/canvasCollabRuntime.ts:983-1003`）——旧 `historyId` 被关成 4406 后，**先导出信封**，再清内存里的 `knownHistoryId` 和 `localStorage` 的 `collab:history-id`；`holdLocalDbIfDirty('client-outdated')` 为真就留下本地库、不走 `purgePidDbFamily`，为假才清。`handleVersionTerminal` 强刷之后：**无本地差分的画布**从恢复后的库装载；**有本地差分的画布**刷新后可能把恢复点之后的本地编辑并回画布——这是既有 hold 契约，**不是恢复失败**。runbook 与 `full-stack-backup.md` 按这三档写，本批不改客户端代码。

### 3.8 演练装置（临时实例，配置在数据目录外）

**PITR 轨（55432）**：

**时序是判据的一部分**：探针必须插在 **base 之后**，并且 `pg_switch_wal()` 切出的那段**已经出现在归档目录**——探针插在 base 之前，或那段 WAL 还没进归档目录，**有 `recovery.signal` 也读不到那一行**。

1. 确认 `base-*` 已转正（`.partial` 不算）。
2. 在生产库插入探针行（**插在 base 之后**）：

```sql
CREATE TABLE IF NOT EXISTS y7_pitr_probe (id int primary key, at timestamptz not null);
INSERT INTO y7_pitr_probe VALUES (1, clock_timestamp()) ON CONFLICT (id) DO UPDATE SET at = excluded.at;
```

3. **`recovery_target_time` 取探针提交之后的下一拍，不是插入语句里的 `clock_timestamp()`。** `recovery_target_time` 比的是 WAL 里的**提交时间**；插入语句自己的 `clock_timestamp()` 早于这次提交，临时实例会在**有 `recovery.signal`** 的情况下仍然读不到探针行。所以插入并提交之后，再取一次：

```sql
SELECT clock_timestamp() AS recovery_target;   -- 用这个返回值做 recovery_target_time
SELECT at FROM y7_pitr_probe WHERE id = 1;     -- 记下来做断言比对
```

4. `SELECT pg_switch_wal();`，**等切换前那一段的文件出现在归档目录里**——以文件在盘为准，不是只看 `pg_stat_archiver` 的计数器。
5. 临时实例：目录结构 `/tmp/y7-pitr-drill-<ts>/conf/postgresql.conf` + 同级 `conf/pg_hba.conf` + 同级 `conf/pg_ident.conf` + 同级 `data/`；`/usr/lib/postgresql/16/bin/pg_ctl` 用 `-c config_file=...` 指向它（Debian 的 `pg_ctl` 不在 sudo 的 `secure_path` 上）。数据目录从某份 `base-*` 复制；**删 `postmaster.pid`，保留 `backup_label`**（实例自己消费掉它）。
6. **数据目录里必须有 `recovery.signal`。** PG 12 起没有这个文件就只做 backup 一致性恢复：用 base 里自带的 WAL 走到备份结束点就对外服务，`restore_command` 和目标时间都不会生效，**备份之后插入的探针行会不在**。**这一条只约束 pause 轨。段 C 按 §14 第 11 步的表，不放 `recovery.signal`**。
7. 配置项（逐条）：

```
data_directory = '/tmp/y7-pitr-drill-<ts>/data'
hba_file = '/tmp/y7-pitr-drill-<ts>/conf/pg_hba.conf'
ident_file = '/tmp/y7-pitr-drill-<ts>/conf/pg_ident.conf'
port = 55432
listen_addresses = '127.0.0.1'
unix_socket_directories = '/tmp'
shared_buffers = 64MB
hot_standby = on
restore_command = 'cp /var/lib/postgresql/wal-archive/%f %p'
recovery_target_time = '<第 3 步那一拍的 timestamptz>'
recovery_target_inclusive = on
recovery_target_action = 'pause'
```

**临时实例必须自带 `pg_hba`。** Debian 的 `pg_hba.conf` 在 `/etc/postgresql/16/main/`，**不在 `pg_basebackup` 的数据目录里**；v6 的临时 `postgresql.conf` 没有 `hba_file`，55432 起不来。`conf/pg_hba.conf` 只放两行：

```
local all postgres peer
host all postgres 127.0.0.1/32 trust
```

演练 SQL 走 `sudo -u postgres`。

8. **不 include `/etc/postgresql`**——Debian 上「配置不随数据目录走、`data_directory` 指回生产、`hba_file` 在 `/etc`」这三个坑。
9. `chown -R postgres:postgres` 后 `/usr/lib/postgresql/16/bin/pg_ctl` 启动（Debian 的 `pg_ctl` 不在 sudo 的 `secure_path` 上，`sudo -u postgres pg_ctl` 会 command not found）。
10. 断言两件事：**在 55432 上能读到探针行**（`sudo -u postgres psql -h /tmp -p 55432`——实例 socket 在 `/tmp`）；**生产 `SHOW data_directory` 仍是 `/var/lib/postgresql/16/main`**。
11. 演练**不断开生产、不 bump 生产库的 `historyId`、不把临时目录换回生产**；`recovery_target_action` 保持 `pause`，读完探针就停、删目录，**不 promote**。
12. `/usr/lib/postgresql/16/bin/pg_ctl stop` → `rm -rf` 临时目录 → `DROP` 生产库上的探针表。

**真事故是另一条结尾**：临时实例用 `recovery_target_action = promote`。等到 `pg_is_in_recovery()` 为假，执行 `CHECKPOINT`，再 `/usr/lib/postgresql/16/bin/pg_ctl stop -m fast`。停稳后删掉数据目录里的 `recovery.signal`，并去掉 `postgresql.auto.conf` 里的 `restore_command` 和 `recovery_target_*`。然后才停生产库、把这份目录换上（§3.7 第 4-5 步）。

**dump 轨（55433，在 PITR 实例停掉之后另起一份库）**：

1. **`initdb` 一个空集群**，编码和 `lc_collate` 从生产抄（实测 `UTF8` / `en_US.UTF-8` / `en_US.UTF-8`）；
2. `/usr/lib/postgresql/16/bin/pg_ctl` 监听 `127.0.0.1:55433`，socket 放 `/tmp`（`unix_socket_directories = '/tmp'`——`psql`/`pg_restore` 都带 `-h /tmp`）；同样自带 `pg_hba.conf`（两行同款，端口不同）；
3. **自己建角色**：`CREATE ROLE flowweb LOGIN PASSWORD '<apps/api/.env 里的当前口令>'`——单库 dump 里**没有角色口令**，不建角色 `pg_restore` 会因属主缺失失败。口令从 `apps/api/.env` 读进 0600 文件再喂给 psql，**不进 shell 历史**；
4. `createdb`，再 `pg_restore` **保留属主**（`pg_restore` 用 postgres 执行）；
5. 断言这些对象在，且 `SystemHistory.historyId` 非空：**`CanvasProject`、`CanvasDoc`、`CanvasDocSnapshot`、`CanvasDocUpdate`、`CollabLease`、`SystemHistory`**。网关没有 `SystemHistory` 单行会拒绝服务。**不要把迁移笔数写死。**
6. `dropdb` → 停实例 → 删目录。

**逻辑恢复（真事故时的第二档）**：临时集群同样要自己建 `flowweb` 角色并用当前口令，再 `pg_restore` **保留属主**；`--no-owner --no-acl` **只用于丢掉的演练库**。

### 3.9 PostgreSQL 重启的连带影响

重启会让租约心跳停几秒（TTL 10 秒量级）。重启后离开窗口之前确认：`http://127.0.0.1:3000/api/ready` 为 ready；`CollabLease` 的 `scope=primary` 仍被持有。

### 3.10 RPO 表

见 §3.5（三行，主机丢失单独一行）。

### 3.11 restore-drill 两层

服务器这次只证明**基础设施双轨**（PITR + dump）；`historyId` bump、旧段 quarantine、忘 bump 的时间戳栅栏，**引用仍然有效的本地 T31（commit `3ac21213`）**。证据写两层；**事故步骤里的 `historyId` bump 写在权威文档里，演练不在生产库上执行**。`requirement` 原文不改。

### 3.12 Debian 布局四坑

1. `conf.d` 的 include 在 `/etc/postgresql/16/main/`，不在数据目录；
2. `data_directory` 会指回生产；
3. 配置在 `/etc` 下不随数据目录走——但 **`postgresql.auto.conf` 与 `recovery.signal` 跟着数据目录走**；
4. **`pg_hba.conf`/`pg_ident.conf` 在 `/etc/postgresql`，不在 `pg_basebackup` 的数据目录**——临时实例必须在自己的 `postgresql.conf` 里写 `hba_file`/`ident_file`。

`pitr-template.conf:6` 版本注 16.14 改 **16.15**（模板本批被 `99-y7-pitr.conf` 取代）。

---

## §4 巡检 finding（Y7-2 观测面）

### 4.1 状态复用现有文件

`failed_count` 单调增加。增量存在 `.data/collab-health-last.json` 的 `counters` 里（`:76/449/492`），首跑 `insufficient-samples`，计数回落重基线。**键名 `pg_stat_archiver.failed_count`，不另建状态文件。**

### 4.2 四条判定

| 检查 | 红条件 |
|---|---|
| `pg-archiver-failed` | 窗口增量 > 0，记 P1；计数回落只重基线 |
| `pg-archiver-stalled` | `last_archived_time` 为空记 `insufficient-samples`，不记告警；否则 `prev === undefined` 才是首跑（记 `insufficient-samples`）；两者都过了，并且 `failed_count` 窗口增量 0、而 `now() - last_archived_time` 超过 `2 × max(archive_timeout, checkpoint_timeout)` 秒，记 P1。秒数只读 `pg_settings.setting` |
| `backup-age` | 没有 `daily-*.dump`，或最新一份 mtime 超过 26 小时，记 P1 |
| `base-backup-age` | 没有 `base-*`，或最新一份超过 26 小时，记 P1 |

- `psql` 不存在、连接失败、权限失败 → 记 `backup-observability-unavailable` **P1**；**备份目录仍能 `stat` 时，`backup-age`/`base-backup-age` 照常判定**（两项采集各自 try/catch，不做成一个 else）。反过来，备份目录采集失败时归档按自己的数据判定——归档采集抛错、备份时间未过期 ⇒ 只有 `backup-observability-unavailable`，没有 `backup-age`；备份采集抛错、归档健康 ⇒ 只有可观测性那条。
- 没有 `base-backup-age` 时，dump 每天成功而 base 连续失败，巡检仍绿，WAL 会涨到撑满磁盘。26 小时告警远早于撑满。
- **阈值不写死 5 分钟**：`2 × max(archive_timeout, checkpoint_timeout)` 的算术**只用 `pg_settings.setting` 的纯秒整数**；`SHOW` 的 `5min` 形态只写进证据文件给人看。默认组合下 = 2 × 300s = 600s。
- **停摆判定按这个顺序**：`last_archived_time` 为空，记 `insufficient-samples`，不记告警；否则 `prev === undefined` 才是首跑——`prev` 来自 `last.counters['pg_stat_archiver.failed_count']`，`prev` 为 0 不是首跑，`!prev` 会把「基线本来就是 0」错认成首跑，失败增量与停摆同时报；两者都过了，并且失败计数增量是 0、年龄超过 `2 × max(archive_timeout, checkpoint_timeout)` 秒，才记 P1。秒数只读 `pg_settings.setting`。代码块见 §4.2.1，与 plan Task 6 是同一段。

### 4.2.1 `pg-archiver-stalled` 的判定形态

```js
if (ar.lastArchivedAtMs === null) {
  findings.push(insuff('pg-archiver-stalled', '尚无 last_archived_time'));
} else if (prev === undefined) {
  findings.push(insuff('pg-archiver-stalled', '首跑基线'));
} else if (ar.failedCount === prev && now - ar.lastArchivedAtMs > stallMs) {
  findings.push({ check: 'pg-archiver-stalled', level: 'P1', detail: '...' });
}
```

`prev` 是 `last?.counters?.['pg_stat_archiver.failed_count']`，`stallMs = 2 × max(archiveTimeoutS, checkpointTimeoutS) × 1000`，两个秒数来自 `pg_settings.setting`。`prev === 0` 是已有基线；写成 `!prev` 会把基线 0 当成首跑。

### 4.3 实现纪律

- `psql` 用 `execFileSync` **参数数组**（连接参数走 `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER=flowweb_backup` 环境变量，口令走 `.pgpass`，§3.6）。
- 评估函数保持**纯函数**，测试注入归档计数、`last_archived_time` 和文件 mtime。
- 目录固定 `/home/ubuntu/backups`，与 dump/base 脚本默认值相同。
- `/usr/bin/psql` 只在服务器 cron 里出现；`pnpm verify` 不跑真实数据库。

### 4.4 既有测试的处理

`check-collab-health.test.mjs` 有 41 个用例、**3 处 `deepEqual(findings, [])`（`:266/416/426`）**。

**这三处保持为「结果就是空」**——测试夹具提供**归档增量 0**、**未过期的 `last_archived_time`** 和**未过期的备份时间**（`daily-*`/`base-*` 的 mtime 都在 26h 内）。**把这几键过滤掉再比较，会把健康路径的回归藏起来。**

**再补一条夹具把「两项采集各自独立」钉死**：归档采集抛错、备份时间未过期 ⇒ 只有 `backup-observability-unavailable`，没有 `backup-age`；备份采集抛错、归档健康 ⇒ 只有可观测性那条，归档按自己的数据判定。停摆判定另加两例：基线已在但 `last_archived_time` 为空仍是 `insufficient-samples`、不记告警；基线为 0 时超阈值只报停摆、不报失败增量。

---

## §5 内存上限与 nice（Y7-4）

### 5.1 `MemoryMax=2200M`：稳态口径

**这台机器上的正确口径（三句，直接写进总目录「容量预算」）**：

1. **稳态仍是 T32 实测**：api p95 约 230MB、worker 树 p95 约 197MB、pm2-runtime 77MB。
2. **一次 4K ffmpeg 峰值 1411MB**，加稳态合计约 **1915MB**，**低于 2200M**。旧值 1150M 会在机器还有空闲时杀掉这次 ffmpeg——**这是改数字的理由**。
3. **两个 Node 进程同时顶到 1G，再叠加 ffmpeg，cgroup 仍会杀掉 RSS 最大的那个，再由 pm2 拉起**。这是**第二层**，不是稳态预算。

`cgroup 2200MB` 加上测过的非 Node 占用，仍低于这台 3659MB。

**数值**：`MemoryMax=2200M`（2306867200），`MemorySwapMax=128M` 不动。**`max_memory_restart` 仍是每进程 1G、`check-ecosystem` 的 1.9GB 粗线不抬到 2200**——两条都不是稳态预算。

**生效方式**：`deploy/flowweb-pm2.service` 不在 `deploy.sh` 上传面——手工 `scp` + `daemon-reload` + `systemctl restart flowweb-pm2`，`systemctl show flowweb-pm2 -p MemoryMax` 断言 `2306867200`。

**同批改文本**：unit `:13-14`/`:35`、runbook §1.1 与 §9.2 的 `1150M`/`1205862400`。

### 5.2 `nice: 10` 删除（五处）+ 新增反向断言

删 `ecosystem.config.cjs:46` + `check-ecosystem.mjs:4/135/240` + `check-ecosystem.test.mjs:3/17/109-113`。

**`check-ecosystem.mjs` 增加一条：两个 app 都没有 `nice` 字段。** 只删「必须等于 10」的话，这个字段可以无声回到 worker 上。

**runbook `:75` 同批改写**：现文「ecosystem `nice:10`+check-ecosystem 断言**保留为结构意图**（pm2 升级/替代后自动兑现，**禁删**）」改为「pm2 7.0.3 不应用 `nice`，字段与断言已删除；**CPU 隔离未做**；方案 B 的触发条件是**媒体面出现真实流量**」。

`deploy/flowweb-pm2.service:19` 的「方案 B 登记 Y7 评估」改为「触发条件=媒体面真实流量」。

---

## §6 `check-gate-evidence` 分档挂载（Y7-5）

### 6.1 判据函数

```
decideGateEvidence(tier, violations) →
  violations 空                  ⇒ { verdict:'pass',       blocking:false }
  tier === 'production' 且有违规 ⇒ { verdict:'fail',       blocking:true  }
  其他合法档（dev-test/beta）且有违规 ⇒ { verdict:'red-honest', blocking:false }
  非法档                         ⇒ { verdict:'fail',       blocking:true  }
```

档位只读 `scripts/production-charter.json` 的 `trafficTier`，**不加 `--tier` 参数**。

### 6.2 `main()` 接档

违规输出保留原文，退出码按 `blocking` 决定；非法档 exit 1。

### 6.3 `deploy.sh` 位置

`:86` charter 门之后、`:87` gate-collab 之前，与 charter 一样在预检收据复用分支**外面**，受 `--skip-preflight` 约束：

```
[[ "$SKIP_PREFLIGHT" == "1" ]] || node scripts/check-gate-evidence.mjs
```

### 6.4 测试形态

- 探针在测试里直接调用纯函数（三态 + 非法档）。
- **`main()` 测试用夹具钉退出码**：有违规且 `dev-test` → 0；有违规且 `beta` → 0（`decideGateEvidence('beta', ['x'])` 的 verdict 是 `red-honest`、blocking 是 `false`）；有违规且 `production` → 1；无违规且 `production` → 0。档位数组只用 `gate-decision.mjs:40` 现有的 `CHARTER_TIERS`，不另抄一份。
- **不要把「今天这六份 manifest 是红的」写进永久测试。**
- **production 档的红只由夹具证明**：`main({ charter: { trafficTier: 'production' }, violations: ['v'] })` 返回 1。**不要把 `production-charter.json` 里的 `trafficTier` 改成 `production` 来做这次干跑**——CLI 读的是仓库当前档位 `dev-test`，退出码 0（有违规打印 `red-honest`、无违规打印 `PASS（dev-test）`），两种输出都是通过形态。

---

## §7 总目录销账（Y7-6）

| 原项 | 收口 |
|---|---|
| 多实例、nginx sticky | **关闭**。触发线仍是 `RSS>600MiB 持续 15 分钟`、`loadedDocs>40`、`部署窗不可接受` |
| nginx `read_timeout` | **已完成**。仓内和线上都是 300s；本批只把 `nginx -T` 落档 |
| `COLLAB_*` zod | **已完成**（`env.ts:149-219`） |
| 密钥清单 | **已完成**。单点 `apps/api/.env`，不另写清单 |
| 指标与 health | 不建新告警系统。cron 加回，加四条 finding（§4） |
| 回滚 | 补 PITR drop-in、三条 cron、unit 数字。演练失败不回滚，对应 charter 项保持 `pending`（§8） |
| 容量 | **§5.1 三句**，不把 2200M 写成稳态预算 |
| 表膨胀 | 留在 Y6 行 |
| 「起服务就让协作层写回」 | **本批接入两道闸的工序**（§3.7：systemd stop+`restore.lock`、单事务 bump+清租约、清 `bull:*`、发布物对齐）。**不在本批改 collab 代码** |
| 权限中途变更 | **已完成**。`wirePermChangedEvents`（`collab.gateway.ts:926`）+ 三 emit 点（`team.service.ts:233/308`、`project-member.service.ts:159`）+ `applyWriteFreeze('viewer')`（`collab-session-guard.service.ts:1108-1115`）+ `removed:true` 直关 4401（`:1064`）+ `collab-perm-events.spec.ts` 37 用例。单人与多人团队同一条权限链 |

---

## §8 回滚

| 对象 | 回滚动作 |
|---|---|
| PITR drop-in | `sudo rm /etc/postgresql/16/main/conf.d/99-y7-pitr.conf` + `systemctl restart postgresql` |
| 三条 cron | 安装前 `crontab -l > ~/backups/crontab.bak-<ts> || true`；回滚=`crontab ~/backups/crontab.bak-<ts>` |
| unit `MemoryMax` | `scp` 回旧 unit + `daemon-reload` + `restart`；旧值 1150M 在 git 历史 |
| charter JSON | `git revert` |
| **数据目录（事故）** | `main.pre-restore-<ts>` 改名回 `main`，见 §8.1 第 3 步行 |
| **事故工序做到一半** | 见 §8.1——**分五个可辨识落定点**，每点有独立的可逆动作 |
| **演练失败** | **不构成回滚**：对应 charter 项保持 `pending` |

### 8.1 事故工序的中途回滚点（写在权威文档里，不只写在这里）

事故工序是**单向的**，但每个落定点之后都有明确的可逆动作。写进 `full-stack-backup.md` 的目的是：真出事时操作者不需要回来翻 spec。

| 已执行到 | 已发生的副作用 | 回滚动作 |
|---|---|---|
| 工序第 1 步已摘 cron、`systemctl stop flowweb-pm2`、写 `restore.lock`，**库未动** | 服务停；cron 已摘；spool 有锁文件 | `rm restore.lock` + `systemctl start flowweb-pm2` + `crontab crontab.bak-<ts>`。库没动，段头与库仍一致，安全 |
| 工序第 2 步的 `pg_switch_wal`（或补 WAL）已完成，**未换数据目录** | 多了一段归档 | 无需回滚（多一段归档无害）。按需删锁 + `systemctl start flowweb-pm2` + 装回 cron |
| 工序第 5 步的 `main` 改名已完成，**新目录未就位或 PG 未起** | 生产数据目录名变了 | `mv main.pre-restore-<ts> main` + `chown postgres:postgres` + `systemctl start postgresql`；**删 `restore.lock` 前先确认库是原库**（原库意味着 `historyId` 未换，锁必须清掉，否则启动会 fail-closed） |
| 工序第 7 步的 DO 块已提交，**unit 未起** | `historyId` 已换代；租约行已清 | **不可逆**。旧 spool 段已判定为旧代，只能向前。此时照样删锁 + `systemctl start flowweb-pm2`；**不要试图改回 `historyId`**（那会让旧段重新可被收养） |
| 工序第 8 步已用 `--bits-only` 覆盖了发布物，**unit 未起** | 服务器上的 dist/prisma/src/shared dist、五个清单文件已是旧修订那一份；条件 install 若已跑，`node_modules` 也已跟着换 | **先看每个目录的状态**：`X` 与 `X.prev` 同时在，才用**回滚形态（只在这一行使用，绝不用于发布）**——`rm -rf X.next && mv X X.next && mv X.prev X`：先把当前那一份挪到 `.next`、再把 `.prev` 搬回来，`.next` 里保留的是刚换上的那一份。`X` 已经不在、只剩 `X.prev` 时，执行 `mv X.prev X`。`packages/shared/dist`、`prisma`、`src` 同款。五个清单文件同样从各自的 `.prev` 搬回。**install 若已执行**：搬回清单后，在服务器上按搬回的 `pnpm-lock.yaml` 重跑 `pnpm install --frozen-lockfile` 与 `cd apps/api && npx prisma generate`，再 `sha256sum pnpm-lock.yaml \| cut -d' ' -f1 > .installed-lock-sha`（不经 deploy.sh，不起 unit）。**不执行 `rollback_api` 里的 `pm2 startOrReload`**。bump 之后同样不改回旧 `historyId` |
| 工序第 9 步的 `clear-bull-prefix.mjs` 已执行，**`systemctl start` 未执行** | 队列为空 | 不可逆但无害：repeatable 在 `onModuleInit` 重建；被清掉的一次性 job 由 `verifyActive` 按 PG 行收敛 |

**红线**：bump 提交之后不要「回滚到旧 `historyId`」、不要「把旧 spool 段放回去」。这两件都会把已回滚的帧重新变成可回放。

---

## §9 验收（出口判据）

| # | 判据 | 红相（今天） |
|---|---|---|
| V1 | `crontab -l` 是**三行**，且 `.data` 已存在 | `no crontab`；`.data` 不存在 |
| V2 | `archive_mode=on`、`archive_timeout=5min`、归档目录有段、一份**普通格式** `base-*`、`backup_label` 能解析、`pg_archivecleanup` 按最老 base 跑过、`flowweb_backup` 四项权限齐（LOGIN/REPLICATION/pg_read_all_data/pg_monitor）且**有口令**（`.pgpass` 库名 `*`）、`pg_basebackup` 与 `pg_stat_archiver` 两个探针都成功过、**`flowweb` 角色仍是 `rolreplication=false` 且无 `pg_monitor`**、`archive_command` 含**文件 `sync`（`mv` 前），目录 `sync` 只有一处、在 `fi` 之后用 `&&` 接上**且不一致探针五步走完并清场、**`sg walarchive -c` 写探针通过** | `archive_mode=off`、`archive_timeout=0`、无 base、无角色、无 `.pgpass` |
| V3 | 临时实例 `data_directory` 在 `/tmp/y7-pitr-drill-<ts>/data`、**自带 `hba_file`/`ident_file`**、**有 `recovery.signal`**、生产 `SHOW data_directory` 不变、目标时间带时区、**探针插在 base 之后**且演练前 `pg_switch_wal` 切出的段**已在归档目录**、`recovery_target_action=pause` 且**未 promote**、**dump 轨用 `initdb` 空集群 + 断言六对象（含 `SystemHistory` 且 `historyId` 非空）** | 无装置 |
| V4 | 四项 `pending`→`passed`；evidence **不含「证据作废」四字**；`restore-drill` 写两层；日期晚于 2026-11-14；引用 `gate-evidence/` 路径 | 四项 pending + 作废前缀 |
| V5 | `systemctl show flowweb-pm2 -p MemoryMax` = `2306867200`；`ecosystem.config.cjs` 无 `nice`；`check-ecosystem` 有「两 app 无 nice」反向断言；**runbook 不再写禁删、§1.1 现行核对命令写 `2306867200`（旧机 1967MB 的 T32 段落保留为历史叙述）**；`pnpm verify` 绿 | 1205862400 + `nice` 五处 + runbook 禁删句 + runbook 核对值仍是 1205862400 |
| V6 | `trafficTier` 仍 `dev-test`；**production 档的红只由夹具证明**（`main({ charter: { trafficTier: 'production' }, violations: ['v'] })` 返回 1）；CLI 干跑读 `production-charter.json` 当前 `dev-test` 档、退出码 0（**不改档做干跑**） | — |
| V7 | **首份 dump 和 base 都在盘之后，跑第二轮巡检，不得再出现 `backup-age`、`base-backup-age`、`pg-archiver-failed`、`pg-archiver-stalled`**（第一轮是 `insufficient-samples` 基线；其他计数器的 insuff 仍可出现） | 四条 finding 存在但无数据 |
| V8 | `pnpm verify` 全绿，工作树干净；`clear-bull-prefix` 的「循环直到 0」测试与 `--bits-only` 文本锚测试都在 verify 链里——后者断言体内有 `pnpm install --frozen-lockfile`、体内没有 `scripts/` 的 `tar`；前者断言脚本源码（含注释）不含 flush 两词 | — |
| V9 | **事故工序的判据在权威文档与 runbook 里都能逐条对上代码**：①摘三条 cron（空表 `\|\| true`）、`systemctl show -p ActiveState`=inactive **连续 30 秒**且 `ps` 行首锚（含 `^(PM2\|pm2) `）展示无残留（`flowweb-pm2.service:31-32`）②`restore.lock` 写在 `COLLAB_SPOOL_DIR` 本身、**stop 返回后立刻写**（`collab-spool.service.ts:543`；`collab.gateway.ts:970`）③bump 与清租约是**用 postgres 执行的 DO 块**，缺行算成功、`owner` 非空算失败 ④**迁移名集合全等**（操作者先比恢复库与服务器现发布物、全等即不调用工具；工具的准入=恢复库与 `$BITS_SRC` 全等才上传），需要时只走 `--bits-only --migration-head --bits-src`（禁 `deploy.sh full/api`，因 `deploy.sh:81/148` 的 migrate 在 `:163` pm2 之前；`--bits-only` 在 preflight 之前返回、只配 `api`，**`api)` 分派一行**（`--bits-only`/`--rollback`/正常三分支同行——`check-ecosystem.mjs:198` 的 `[^\n]` 不跨行），产物全部读 `--bits-src`、上传前先 `ssh` 只读比对**服务器上的恢复库**（两边剥 `\r`），正向三步与 `deploy_web` 同形、web 在 `$BITS_SRC` 构建且解包/换上两次 `set -e` `ssh`、不调 `deploy_web()`/不传 `ecosystem.config.cjs`，四目录换完先换五个清单文件、再原样接条件 install（`LOCK_DONE` 剥 `\r`）、**install 后函数内再做一次 `ssh` 只读复查**，不 `tar scripts/`）⑤`clear-bull-prefix.mjs` **扫到空**（末次复查走一整轮），`URL` 解析库号/口令，**`REDIS_URL` 环境没有则自读 `apps/api/.env`**，禁 `FLUSHDB`，禁按名单点删 ⑥生产锁探针**不 bump、从 `stop` 开始**，且文档写明「须有比 `epochStartedAt` 新的当前代段，否则记第二闸本次无对象」；清队列只在 unit `inactive` 时打服务器 Redis，不写进 55432 那一段⑦客户端 `handleClientOutdatedRecovery` 三档一句（无差分从恢复库装载 / 有差分库留下并可能并回 / 强刷两档都不阻断） | 文档仍只写「停 pm2 等 15 秒 → 起 pm2」，或仍写 `deploy.sh full` 对齐，或仍用 `flowweb_backup` 跑 DO 块，或 `--bits-only` 写着回滚命令或没带条件 install 或没带 `--bits-src`，或 **`api)` 分派被 `--bits-only` 分支拆成两行**（批末 `pnpm verify` 在 `check-ecosystem` 红），或清队列依赖 systemd 环境/写进了 55432 那一段 |

---

## §10 探针与失败分支

| 守卫 | 探针 | 失败分支 |
|---|---|---|
| `archive_command` 不一致 | §3.3 五步（当前段名 → postgres 预放坏文件 → switch → failed_count+1 → 移走 → 正确段替换且不再增） | ①目录不存在→PG 重试并记失败；②磁盘满→`cp` 失败→同；③可达（`failed_count`） |
| `archive_command` 的 fsync | 文本锚断言命令含 `sync "$F.tmp"` 且它在 `mv` **之前**，另含 `sync /var/lib/postgresql/wal-archive` 且它在 `fi` **之后**（`fi && /bin/sync`——`cmp` 成功和复制成功都会刷目录）；不一致探针里坏文件替换后目标内容正确 | ①缺文件 sync→rename 前未落盘，崩溃后归档目录可能留下空/半文件；②缺目录 sync→`mv` 已被记账而目录项可能丢，这段永久不再归档；③目录 sync 放在 `else` 里→`mv` 成功而目录 sync 失败时，重试走 `cmp` 返回 0，目录项不再刷盘；④`cmp -s` 保留；⑤可达（文本+文件内容） |
| `recovery.signal` | 删掉它再起临时实例，观察探针行不在（证伪） | ①缺失→只做 backup 一致性恢复；②存在→按 target 恢复；③可达（探针行有无） |
| **临时实例 `pg_hba`** | 不带 `hba_file` 起 55432 → 起不来（证伪）；带两行 `pg_hba` → `sudo -u postgres` 能连 | ①缺 `hba_file`→实例无法启动；②`host all postgres 127.0.0.1/32 trust` 只对演练实例；③可达（`pg_isready -p 55432`） |
| **备份时序（探针在 base 之后）** | 演练前先查 `pg_walfile_name`/归档目录有那段再做；反向：用插在 base 之前的行做 target → 断言读不到 | ①时序不对→演练恒假绿；②按 §3.8 第 4 步轮询文件在盘；③可达 |
| **target 取提交后下一拍** | 用插入语句里的 `clock_timestamp()` 做 target → 断言读不到探针行；改用提交后那一拍 + `recovery_target_inclusive=on` → 能读到 | ①用插入时刻→恢复停在提交前；②`inclusive` 缺省 off 时边界同秒亦可能漏；③可达（探针行有无） |
| **真事故 promote 收尾** | 演练不 promote；真事故在临时实例上等到 `pg_is_in_recovery()=false`、`CHECKPOINT`、`/usr/lib/postgresql/16/bin/pg_ctl stop -m fast`、删 `recovery.signal`、剥 `postgresql.auto.conf` | ①暂停态目录直接换生产→起不来；②漏清 `restore_command`→生产再次进恢复；③可达（`pg_is_in_recovery`+启动日志） |
| `backup_label` 解析 | 对 `base-*` 取 `START WAL LOCATION`，打印 24 hex | ①缺失→`die`（不猜段名、不删 WAL）；②解析失败→`die`；③可达 |
| `pg_archivecleanup` | 对最老 base 起始段跑一次 | ①**二进制缺失（cron `PATH=/usr/bin:/bin` 上没有）→die、不开始备份**（裸调用失败会让 WAL 按约 4.6GB/天无声涨到盘满）；②段不存在→只留多余 WAL，不 die；③权限不足→同；④可达（`command -v` + `/usr/lib/postgresql/16/bin` 兜底） |
| **systemd 拉起** | `systemctl show -p ActiveState`=inactive **且** `ps` 行首锚（§3.7 第 1 步那一条，行首单列 `^(PM2\|pm2) `——God 进程的标题是 `PM2 v…: God Daemon`）连续 30 秒无 `PM2`/`pm2-runtime`/`dist/main.js`/`dist/main-worker.js`（`Restart=on-failure`+`RestartSec=5` 面已证伪）；**停 → 立刻写锁 → 30 秒证明 →（失败则锁留着停在这里）→ 删锁**，删锁只放在 `systemctl start` 上一行；演练只在生产 unit 上做这一段 | ①只 `kill`→5s 后 unit 拉起→写回；②`stop` 后仍拉起→unit 未接管（查 `pm2 list` 残留）；③`pgrep` 自匹配→证明恒假红（v6 形态，禁用）；④只锚 node 路径→God 进程漏过去；⑤30 秒内跑了 `pm2 list`→假红；⑥可达（unit 状态+进程表） |
| **`restore.lock` 第二闸** | **生产上只做不 bump 的探针**：**先取证**——spool 里存在至少一个当前代段，且段头 `lastWriteAtMs` **严格大于** `SystemHistory.epochStartedAt`；有对象才：**先 `systemctl stop`**（对已 active 的 unit 再 start 是空操作，锁不会被重新读）→ 写 marker → 起 unit → 断言 `wal_recovery_blocked` 且 `/api/ready` 非 ready；`systemctl stop`、删 marker、再起 → 断言 ready。**没有这样的段就记「第二闸本次无对象」，不记通过，也不许往 spool 里造段。不 bump、不清生产队列、不换数据目录** | ①marker 不在→时间戳栅栏零求值（忘 bump 无拦截）；②**没有比 `epochStartedAt` 新的段→写锁启动直接 ready，这次探针不能记成「第二闸已证明」**（`shouldQuarantineSegment` 只在 `lastWriteAtMs > epochStartedAtMs` 时置 `recoverySuspect`；`historyId` 不匹配只隔离段、不拒启动）；③代码只读→本批不改读面；④unit 已 active 时直接 start→空操作，探针假绿；⑤可达（`recoverySuspect` 计数） |
| **bump DO 块** | 在**临时实例**（`target_port` ≠ 5432）用 **postgres** 跑整段 DO：正常提交；再造零行（改 `WHERE id = 2`）断言 `RAISE EXCEPTION` 回滚且 `historyId` 未变；把 `expiresAt` 拨到未来再跑，断言行 `owner IS NULL` | ①零行→异常回滚，锁保持、unit 停；②`owner` 非空→第二处 `RAISE`；③用 `flowweb_backup` 跑→权限失败（反例）；④可达（`SELECT historyId` 前后比对） |
| **租约清行** | PITR 演练副本上把 `expiresAt` 置未来、`owner` 置非空 → 跑 DO 后断言行 `owner IS NULL`（§14 段 C；不在临时实例上起 API） | ①不清→新进程永远拿不到 primary；②不清但等 TTL→白等且依赖墙钟；③可达（SQL 断言） |
| **BullMQ 残留** | `clear-bull-prefix.mjs` 的「循环直到 0」测试：注入多轮非空 SCAN 结果 → 断言循环继续、DEL 分批、最终一轮为空；脚本自身再扫一次断言 0。文本锚：只 `scan`/`del`、整文件（含注释、字符串）无 `flushdb`/`flushall` 两词、无 `queue.constants` 点名、**`REDIS_URL` 环境缺失时自读 `apps/api/.env`（不打印口令）、两处都没有则退出 2**；**只在 unit `inactive` 时跑**（§14 段 D，打服务器 Redis，不进 55432 那一段） | ①单遍 `SCAN|DEL`→扩容漏键；②`FLUSHDB`→会清掉认证键（禁）；③`head` 管道+SIGPIPE→141 提前退出（v6 形态，禁用）；④`REDIS_URL` 无库号→落到 0；⑤注释里写了 flush 两词→自己的绿测红；⑥**只读环境、不读 `.env`→`systemctl stop` 后的手工执行因缺变量退出**（v9 形态，禁用）；⑦unit 在跑时清→worker 继续写入，循环停不下来；⑧可达（最终 `SCAN` 计数=0） |
| **发布物对齐** | 恢复库 `_prisma_migrations` 已完成**名字集合** vs `--bits-src` 的 `apps/api/prisma/migrations` 目录名集合**全等**——**比对打在 `ssh` 远端的服务器 5432**（操作者本机是 Windows，没有 `sudo -u postgres`，本机裸调即错库）；反向：故意造不一致 → 断言只 `--bits-only --migration-head --bits-src` 上传、`pm2` 未被调用、unit 仍 inactive；文本锚断言 `deploy_api_bits_only` 函数体内无 `migrate deploy`/`pm2 startOrReload`/`cutover_api`/`deploy_web` 调用/`ecosystem.config.cjs` 上传/`scripts/` 的 `tar`/「`&&` 链后接分号三步」的 web 换目录、有 `pnpm install --frozen-lockfile`、有 `git -C "$BITS_SRC"`、产物路径读 `$BITS_SRC`、**集合 SELECT 在 `ssh "$SERVER"` 的远端命令串里且先于任何 `tar czf`**、比对前有 `tr -d '\r'`、**install 后有同一次 `ssh` 只读 SELECT 复查**，且分派在 `preflight` 之前；`--bits-only` 配 `--rollback`/`web`/`full`/`ffprobe` 四种组合都退出 1，`--bits-src` 不配 `--bits-only` 也退出 1 | ①跑 `deploy.sh api`→migrate 重打+pm2 另起→写回；②只比叶子→集合差一项也放行（v6 形态，禁用）；③`generation>0` 缺列时 `assertSchemaGenerationDiscipline` 放行；④只换四目录不接 install→旧 dist 配新依赖；⑤`tar scripts/`→旧修订冲掉 `clear-bull-prefix.mjs`；⑥**不带 `--bits-src` 跑旧修订的 `./deploy.sh`→`:16` 的 cd 使上传变成新仓产物配旧库**（v9 形态，禁用）；⑦**集合 SELECT 在本机裸跑→读到操作者自己的库或直接失败，绿测盖不住错库**（v10 形态，禁用）；⑧可达（unit 状态 + `_prisma_migrations` 集合） |
| `decideGateEvidence` | 纯函数四输入 + `main()` 夹具三档退出码 | ①manifest 不可读→violations 非空；②非法 tier→fail-closed；③可达 |
| `backup-age`/`base-backup-age` | 改 mtime 超 26h → P1；夹具给未过期 mtime → 无 finding | ①`psql` 缺失→observability P1；②目录缺→P1；③可达 |
| `pg-archiver-failed` | 注入 1→2 → P1；注入 2→1 → 只重基线 | ①DSN 失败→observability P1；②权限失败→同；③可达 |
| `pg-archiver-stalled` | 按 §4.2.1 的顺序：`last_archived_time` 为空 → `insufficient-samples`（基线已在时也为空、不记告警）；否则首跑（`prev` 未定义）→ `insufficient-samples`；两者都过、`failed_count` 增量 0 且老于 `2 × max(pg_settings.setting)` → P1；基线 0 时只报停摆、不报失败增量；夹具给未过期值 → 无 finding。**两项采集各自独立**：归档采集抛错、备份未过期 → 只有 `backup-observability-unavailable`；备份采集抛错、归档健康 → 只有可观测性那条 | ①阈值写死 5min→`checkpoint_timeout` 调大后假绿；②用 `SHOW` 的 `5min` 做算术→NaN→恒不告警；③`prev` 判据写成 `!prev`→基线 0 时与失败增量同报；④`last_archived_time` NULL 直接红→首跑误报；⑤两项采集合成一个 else→psql 挂了但 daily/base 都在的健康路径被判死；⑥可达（`pg_stat_archiver` 行） |

---

## §11 冲击面

### 11.1 删除面 census

| 对象 | 生产调用点 | 测试夹具 | 扫描门禁 | allow 自证 | re-export |
|---|---|---|---|---|---|
| `ecosystem.config.cjs` 的 `nice: 10` | 无（pm2 7.0.3 不应用） | `check-ecosystem.test.mjs:17` + `:109-113` | `check-ecosystem.mjs:135` 断言 + `:4`/`:240` | N/A | N/A |
| `pitr-template.conf` 旧 `archive_command` | 服务器零动作 | 无 | 无 | N/A | N/A |
| `full-stack-backup.md` §3.3（vacuum bump） | 操作者文档 | 无 | doc-gate canonical | N/A | N/A |
| `full-stack-backup.md` §3.4（在线库 `pg_restore -c`） | 同上 | 无 | 同上 | N/A | N/A |
| `full-stack-backup.md` §5.1/§5.2（旧路径+手改 conf） | 同上 | 无 | 同上 | N/A | N/A |

### 11.2 修改面

| 文件 | 改动 | 消费点 |
|---|---|---|
| `ecosystem.config.cjs` | 删 `:46` | `check-ecosystem.mjs` |
| `scripts/check-ecosystem.mjs` | 删 `:135`；**新增「两 app 无 nice」断言**；改 `:4`/`:240` | 自身 + verify |
| `scripts/check-ecosystem.test.mjs` | 删 nice=10 专测；改 `:3`/`:17`；新增反向断言用例（两 app 都无 nice 才绿，任一有就红） | 自身 |
| `deploy/flowweb-pm2.service` | `MemoryMax` 2200M + `:13-14` + `:19` | runbook 文本 |
| `deploy/postgres/99-y7-pitr.conf` | 新增 drop-in（`archive_command` 文件 `sync` 在 `mv` 前、目录 `sync` 在 `fi` 后；`archive_timeout=300`） | 无门禁 |
| `deploy/postgres/pitr-template.conf` | 删除；内容并入 `99-y7-pitr.conf`；引用处同批改写 | `deploy-server-profile-2026-10.md:245`、`full-stack-backup.md` |
| `scripts/pg-dump-daily.sh` | 改 `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER=flowweb_backup`+`.pgpass`，DSN 不进命令行 | 自身 |
| `scripts/pg-basebackup-daily.sh` | 新增（`-Fp -X stream` + `.partial` 发布 + 24hex 解析 + 保留 2 份 + `pg_archivecleanup`（**二进制缺失即 die**）+ 开头清 `.partial` + **磁盘探测失败或 >85% 即 die——`used` 不是整数不当成 0**） | `docs` |
| `scripts/check-collab-health.mjs` | 四条 finding（`pg-archiver-failed`/`pg-archiver-stalled`/`backup-age`/`base-backup-age`）+ `execFileSync` psql 环境变量面 | `check-collab-health.test.mjs` |
| `scripts/check-no-testutils-in-dist.mjs` | **只认不以 `--` 开头的位置参数**（verify 链的 `--require-dist` 不得被当成路径；有位置参数时只扫那个目录、不扫 `dist-drill`；无位置参数时 `--require-dist`/缺省 dist/`dist-drill` 三条行为不变） | `deploy_api_bits_only`（体内带参数调用） |
| `scripts/check-collab-health.test.mjs` | **三处空断言保持为空**，夹具补「增量 0 + 未过期 `last_archived_time` + 未过期 mtime」；新增四条 finding 用例 + **「两项采集各自独立」夹具** + 停摆判定两例（基线已在但 `last_archived_time` 为空仍 insuff；基线 0 只报停摆不报失败增量） | 自身 |
| `scripts/clear-bull-prefix.mjs` | 新增（URL 解析库号/口令、循环 SCAN+DEL 到空、禁 flush——**源码含注释不出现 flush 两词**、最终计数断言；**`REDIS_URL` 环境缺失时自读 `apps/api/.env`（不打印口令）、两处都没有则退出 2**；**只在 unit inactive 时跑**） | `scripts/clear-bull-prefix.test.mjs`、事故工序第 9 步 |
| `scripts/lib/gate-decision.mjs` | 新增 `decideGateEvidence` | `check-gate-evidence.mjs` + 新测试 |
| `scripts/check-gate-evidence.mjs` | `main()` 按档退出码 | `deploy.sh:86` 后新行 |
| `deploy.sh` | 插一行 gate-evidence；**新增 `--bits-only --migration-head <name> --bits-src <绝对路径>` 旗标与 `deploy_api_bits_only()` 函数**：在 `case api` 里 `preflight` 之前分派返回，**`api)` 分派一行**（`--bits-only`/`--rollback`/正常三分支同行——`check-ecosystem.mjs:198` 的 `[^\n]` 不跨行）；函数定义行首、闭合 `}` 单独成行、install 那行的 `{ ... }` 配平；`--bits-src` 缺省=脚本所在仓、不配 `--bits-only` 时退出 1，本地迁移末项、构建、`prisma`/`src`/shared dist/web dist、五个清单、`lockfile` sha、`build-info.json` 的 git 全部读 `BITS_SRC`（`git -C "$BITS_SRC"`）；不跑 preflight/migrate/pm2/systemctl；**上传前先 `ssh` 只读比对服务器上的恢复库**（远端 `sudo -u postgres psql`，两边 `tr -d '\r'` 后比，不等即退、不做任何写；本地叶子比对在任何 `ssh` 之前）；**上传前过与 `deploy_api` 相同的磁盘水位（`USED` 非整数或 >85 即退，什么都不上传）**；远端先验 `flowweb-pm2` 为 inactive；只上传到 `dist.next`/`packages/shared/dist.next`/`prisma.next`/`src.next` 后在一个 `set -e` 远程脚本里按**正向三步**（`rm -rf X.prev` / `[ ! -d X ] \|\| mv X X.prev` / `mv X.next X`）一次性换；换完再换五个清单文件（先 `cp` 成 `.prev`）、原样接 `deploy_api` 的 `.installed-lock-sha` 条件 install（`pnpm install --frozen-lockfile` + `prisma generate`，**`LOCK_DONE` 剥 `\r`**），**install 后函数内再做一次 `ssh` 只读 SELECT 复查**；**不 `tar scripts/`、不上传 `ecosystem.config.cjs`、不调用 `deploy_web()`**——web 在 `$BITS_SRC/apps/web` 构建、解包与换上两次 `set -e` `ssh`，体内调用 `check-no-testutils-in-dist.mjs --require-dist "$BITS_SRC/apps/api/dist"`；`--bits-only` 只配 `api`（配 `--rollback` 或 `web`/`full`/`ffprobe` 退出 1——校验在旗标解析之后、`case` 之前）。**现有 pm2 调用行不动**；`:145` 迁移前备份改环境变量 | 自身（事故工序第 8 步） |
| `scripts/production-charter.json` | 四项 status + evidence 整段换新 | `decideCharter`、`deploy-guard.test.mjs:136` |
| **`docs/superpowers/full-stack-backup.md`** | **§3.3/§3.4/§5.1/§5.2 按 §3.7 全文替换**（含十二步事故工序、`restore.lock`、postgres DO 块、`clear-bull-prefix.mjs`、`--bits-only` 集合对齐与条件 install、promote 收尾）；§4 按 §7/H 收口；RPO 三行 | doc-gate canonical |
| 总目录 `:158` | Y7 行整行改写 | doc-gate canonical |
| `docs/superpowers/collab-ops-runbook.md` | §1.1/§5/§6/§9.2/§12/§13/§15 + **§事故恢复顺序（十二步全文）** + 客户端 4406/hold 一句 + `restore.lock` 处置口径 + `clear-bull-prefix.mjs` | doc-gate canonical |

**只读引用、本批不改**：`apps/api/src/modules/collab/*`（`restore.lock` 只读面、`recoverScan`/`replayAll`、租约 CAS）、`deploy/flowweb-pm2.service:31-32` 的 `Restart=on-failure`、`queue.constants.ts` 队列名、`ecosystem.config.cjs:34` 的 `COLLAB_SPOOL_DIR`、`app.module.ts:57`/`worker.module.ts:141` 的 `prefix: 'bull'`。**事故工序只消费它们，不改协议、不加垫片。**

### 11.3 新增文件

| 文件 | 用途 |
|---|---|
| `scripts/pg-basebackup-daily.sh` | `pg_basebackup -Fp -X stream` + `.partial` 发布 + 保留 2 份 + `pg_archivecleanup`（**二进制缺失即 die**）+ 开头清 `.partial` + 磁盘探测失败或 >85% die |
| `scripts/clear-bull-prefix.mjs` | 按 `bull:*` 前缀循环 `SCAN`+`DEL` 到空（URL 解析库号/口令；禁 flush——源码含注释不出现 flush 两词） |
| `deploy/postgres/99-y7-pitr.conf` | drop-in 模板（仓内留档；`archive_command` 含文件 `sync` 与 `fi` 之后的目录 `sync`） |
| `gate-evidence/y7-pitr-server-window.txt` | `pitr`/`pg-sync-commit`/`restore-drill` 证据 |
| `gate-evidence/y7-minio-versioning-probe.txt` | `minio-versioning` 证据 |

### 11.4 文件退役

`deploy/postgres/pitr-template.conf` 内容并入 `deploy/postgres/99-y7-pitr.conf` 后删除；`deploy-server-profile-2026-10.md:245` 与 `full-stack-backup.md` 的引用同批改写。按 doc-gate 规则处置（plan 阶段定 `dead-symbols.json` 或历史注记）。

---

## §12 档位与改档前置

`trafficTier` **本批维持 `dev-test`**。改回 `production` 的四项前置，齐了再单独改档：

1. 本批出口（§9 V1-V9 全绿）；
2. T34 六份 manifest 重认证（G）；
3. A3 SETTLED 槽位那份资金 spec 落地（D）；
4. 云盘快照策略有明确「开」或「未开」的记录（§3.5）。

**时态补注（2026-12-05 回填，不改本节原文）**：四项前置已齐——①本批 2026-12-01 窗口八块交付（两份证据 `gate-evidence/y7-pitr-server-window.txt`/`y7-minio-versioning-probe.txt`）；②T34 第四轮重认证 `a47b0e49`（认证点 `725dafbb`）；③A3 义务代批 `a8cfb6f4..6e27958f`（`deleteWalSeq` 进唯一键）；④云盘快照按「未开」登记（`gate-evidence/y7-cloud-disk-snapshot-policy.txt`）。改档由 `8e3cbf56`（2026-12-05）单独完成（`production-charter.json` 改 `production` + 两处档位钉随档自洽，`check-production-charter` 13 项全过、`check-gate-evidence` PASS）——**改档不在 Y7 批内**，本窗口交付的是证据。

---

## §13 非目标

客户端 hold 协议、gate-collab 六例、六份 manifest 重认证、复制槽、异地归档、把 `MemoryMax` 写成稳态预算、多实例、拆 pm2、A3 SETTLED、`MIN_TOTAL`、微信支付 IP 白名单、E33 客户端 doc 重建、表膨胀监控、独立密钥清单、用 vacuum 换代、对正在服务的库执行 `pg_restore -c`。

---

## §14 服务器窗口顺序

1. **仓库先落地**：失败测试、脚本、drop-in 模板、巡检、`decideGateEvidence`、`deploy.sh` 的一行门禁 + **`--bits-only --migration-head` 旗标**、`clear-bull-prefix.mjs`、`nice` 删除、`pg-dump-daily.sh` 与 `deploy.sh:145` 改环境变量、**`full-stack-backup.md` 十二步事故工序与 runbook 同段改写**。charter 仍 `pending`。
2. **scp 把新脚本放到服务器**。服务器 `/home/ubuntu/flowweb` **没有 `.git`**——cron 和事故工序第 9 步都在 `/home/ubuntu/flowweb/scripts/` 上执行，文件不会自己出现；也**不走 `./deploy.sh api`**（那会 `migrate deploy` 再 `pm2 startOrReload`）。逐件放：

   ```
   scripts/pg-dump-daily.sh
   scripts/pg-basebackup-daily.sh
   scripts/clear-bull-prefix.mjs
   scripts/check-collab-health.mjs
   deploy/postgres/99-y7-pitr.conf        → 放到 /etc/postgresql/16/main/conf.d/（不改发行版 postgresql.conf）
   ```

   `--bits-only` **不覆盖 `scripts/`**；清队列脚本必须来自本次 Y7 提交——为了对齐迁移检出的旧修订里没有这个文件，**不许用旧修订的 tar 把它冲掉**。健康检查脚本若晚于 cron 安装到位，第二轮巡检看不到四条 finding，V7 会假绿。
3. `mkdir -p .data`；建 `walarchive` 组与归档目录 2770，通过 postgres 写入探针 + **ubuntu 侧 `sg walarchive -c` 写探针**（失败先 `systemctl restart cron` 再探一次）。
4. 建 `flowweb_backup`（**口令只用 `[A-Za-z0-9]`，用 `read -rs` 读进变量，写进 0600 文件，由 ubuntu 侧 shell 重定向喂 `psql` 的 stdin 执行，执行完立刻删；`.pgpass` 用同一口令；口令不进命令行、不进证据、不进 shell 历史**——§3.6）+ `.pgpass`(0600，库名 `*`)；`pg_basebackup` 探针与 `pg_stat_archiver` 探针；普通连接探针失败才补 `host flowweb flowweb_backup …` 一行并 reload；**确认 `flowweb` 角色权限未被扩**。**建角色失败后重跑时先看角色是否已存在**——CREATE ROLE 无 `IF NOT EXISTS`，已存在就只补 `GRANT` 与 `.pgpass`，不再执行第二次 `CREATE ROLE`。
5. 备份现有配置；放 `99-y7-pitr.conf`；重启 PostgreSQL；`SHOW archive_mode/archive_timeout/checkpoint_timeout`（证据文件）+ `pg_settings.setting` 两秒数（算术口径）；`pg_switch_wal` 看到新段；做完 §3.3 不一致探针（**坏文件用 postgres 预放**）并清掉坏文件；确认 `/api/ready` 与 `CollabLease`。
6. 手工跑一份非空 `daily-*.dump` 和一份 `base-*`，再装三条 cron。**手工 base 用 `sg walarchive -c 'bash /home/ubuntu/flowweb/scripts/pg-basebackup-daily.sh'`**——`usermod -aG walarchive` 不刷新当前 SSH 会话的组，当前会话直接跑会在清理最老 base 的一步缺组权限；证据里不得出现 `WARNING pg_archivecleanup` 行，出现了就停、不装 cron。
7. **PITR 演练（55432）**：先插探针 → 取提交后下一拍的 `clock_timestamp()` 做 target（`recovery_target_inclusive=on`）→ `pg_switch_wal` → 等段进归档 → 再起 55432 临时实例（**带 `recovery.signal` 和自己的 `pg_hba.conf`，`recovery_target_action=pause`**，不 promote）；再 **dump 演练（55433，`initdb` 空集群 + 自建 `flowweb` 角色 + 保留属主）**。生产 `data_directory` 不变。删临时目录，`DROP` 探针表。**不顺带在临时实例上把生产 `DATABASE_URL` 指过去起 API。** 第 11 步段 C 的可写实例在这份 pause 目录删掉**之后**才另起（§14 第 11 步段 C 表格——`pause` 态只读，DO 块的 UPDATE 会报 `25006`，不在它上面跑）。
8. `flowai` 只跑 `mc version info`。三态在 `flowai-versioning-probe`，做完删桶。证据写两句（版本化覆盖同盘误删与覆盖；主机丢失未设防，与云盘快照同一条，快照开或未开都写明）。
9. 两份证据落盘（`gate-evidence/y7-pitr-server-window.txt`、`gate-evidence/y7-minio-versioning-probe.txt`）。**charter 四项的 `passed` 不在窗口内改**：窗口收尾后由 plan Task 12 把四项 evidence 整段换新（引用这两份与 `server-window-2026-11-11.txt`，正文不出现「证据作废」），测试、charter 与证据文件同一次提交；`trafficTier` 仍 `dev-test`。
10. 最后改 unit 到 2200M 并重启 `flowweb-pm2`。再确认 ready。
11. **事故工序实弹预演**，分四段记，因为取证面不同。**演练只按下面这张表写，spec §14 与 plan Task 13 用同一张表：**

    | 段 | 对象 | 做法 | 结束状态 |
    |---|---|---|---|
    | A 停止证明 | 生产 unit | 摘 cron（空表 `\|\| true`，有内容才 `crontab -r`）→ `systemctl stop flowweb-pm2` → 立刻写 `restore.lock` → 连续 30 秒 `ActiveState=inactive`，且下面那条进程检查为空 → 删锁 → `systemctl start` → ready → 装回 cron | unit 在跑，锁已删 |
    | B 锁探针 | 生产 unit，不 bump | 先看 spool。没有当前代、且 `lastWriteAtMs` 严格大于 `epochStartedAt` 的段：记「第二闸本次无对象」，本段到此结束。有对象：先 `systemctl stop`，再写锁，再 `systemctl start`，断言 `/api/ready` 非 ready 且日志有 `wal_recovery_blocked`，再 `systemctl stop`、删锁、`systemctl start`、ready。不 bump、不清生产队列、不换数据目录 | unit 在跑，未改 historyId，未清队列 |
    | C SQL | 55432 另起的可写实例（§14 第 7 步的 pause 实例停掉并删目录**之后**另起；**起之前确认 `ss -tln \| grep -q ':55432 '` 为空**） | 复制一份已转正的 `base-*`，**删 `postmaster.pid`，保留 `backup_label`**；**不放 `recovery.signal`，不写 `restore_command` 和 `recovery_target_*`**（备份一致性恢复结束后实例自己可写——`pause` 态的 55432 是只读 hot standby，DO 块的 UPDATE 会报 `25006`）；自带 `hba_file`/`ident_file`，端口 55432，**`unix_socket_directories = '/tmp'`（psql 用 `-h /tmp`）**，只听 `127.0.0.1`。只用 postgres 跑 DO 块（`target_port` ≠ 5432），**三份 SQL**：①原文 DO——提交后断言 `historyId` 已变、`scope='primary'` 的 `owner` 为空；②把 `WHERE id = 1` 改成 `WHERE id = 2` 跑一份——必须 RAISE、`historyId` 与执行前相同（零行回滚）；③先把 `owner` 写成非空、`expiresAt` 拨到未来，再跑一份去掉 `SET owner = NULL`、只留 EXISTS 检查的 DO——必须 RAISE、`historyId` 不变，然后再跑原文 DO、断言 `owner IS NULL`。第 8 步的迁移集合比对在这里只做只读 SELECT；`--bits-only` 只做文本锚与测试，不在生产产物上覆盖。生产库不碰，生产 `DATABASE_URL` 不指向 55432。做完停实例、删目录 | 生产库未碰，实例目录已删 |
    | D 清队列 | 服务器 Redis | 先 `systemctl stop flowweb-pm2` 并确认 `inactive`。跑 `clear-bull-prefix.mjs`（脚本测试先绿才允许这一步；这台机是 `dev-test`、无用户数据）直到 `bull:*` 为 0。再 `systemctl start`，等 ready。不重投 job | unit 在跑，队列已空 |

    段 A 的进程检查只有这一条命令（§3.7 第 1 步同一句）：

    ```
    ps -eo args= | grep -Eq '^(PM2|pm2) |^(node|/usr/bin/node|/usr/bin/pm2-runtime)( .*)?(pm2-runtime|dist/main\.js|dist/main-worker\.js)'
    ```

    55432 / 55433 的备份演练仍按 §3.8，不在这四段里起 API，不把生产 `DATABASE_URL` 指到 55432。DO 块与清队列分开证明：DO 块在另起的可写实例（段 C 表格里那一份），清队列在服务器 Redis 且 unit 必须是 `inactive`——对已 active 的 unit 再 start 是空操作，锁不会被重新读；unit 还在跑时 worker 会继续写入，循环也停不下来。

> **注意**：第 11 步的演练就是 V9 的取证面。它证明的是**工序能跑通、命令形态与代码锚对得上**，不是「生产恢复成功」。

---

## §15 门禁载体与观测面

### 15.1 RPO / RTO

| 场景 | 本批前 | 本批后 | 依据 |
|---|---|---|---|
| 逻辑损坏（当前段已归档/已补 WAL） | 无自动备份 | 已提交事务在 WAL 里 | §3.5 第 1 行、§3.7 第 2 步 |
| 逻辑损坏（当前段丢失、归档在成功） | 无自动备份 | RPO **≤5min** | §3.5 第 2 行 |
| 主机/整盘丢失 | 未设防 | **仍未设防**（除非云盘快照已开） | §3.5 第 3 行 |
| RTO | — | 本窗口不测（窗口不做生产数据目录对换；charter 证据不写「RTO ≤ 30 分钟已实测」） | §3.7 为唯一工序文本 |
| MinIO 对象 | 版本化已开 | 同；主机丢失与 PG 共用云盘快照一条 | §3.5、H |
| 站点可用性 | 未测 | 本批不测 | — |

### 15.2 新增观测面

| 观测 | 载体 | 判据 |
|---|---|---|
| `pg_stat_archiver.failed_count` 窗口增量 | `check-collab-health.mjs` | >0 ⇒ P1 |
| `now() - last_archived_time` | 同上 | `last_archived_time` 空 ⇒ insuff（不记告警）；否则首跑（`prev === undefined`）⇒ insuff；两者都过、失败增量 0 且 > `2 × max(pg_settings.setting 两秒数)` ⇒ P1 |
| 最新 `daily-*.dump` 年龄 | 同上 | >26h 或无 ⇒ P1 |
| 最新 `base-*` 年龄 | 同上 | >26h 或无 ⇒ P1 |
| psql/连接/权限不可用 | 同上 | `backup-observability-unavailable` P1（备份目录采集独立 try/catch，仍照常判 age） |

### 15.3 门禁载体声明

| 门 | 载体 | 是否阻塞发布 | 故意变红证据 |
|---|---|---|---|
| `check-production-charter` | `deploy.sh:86` preflight | production 阻塞；其他档放行 | 2026-11-29 批三档探针 |
| `check-gate-evidence`（改造后） | `deploy.sh:86` 后新行 | production 阻塞；其他档 exit 0 | §6.4 夹具三档退出码 |
| `doc-gate` | `pnpm verify` 链 | 阻塞 verify | 既有历史 |
| `check-ecosystem` | `pnpm verify` 链 | 阻塞 verify | 删字段不删断言 ⇒ 必红；新增反向断言 |
| `deploy.sh --bits-only` 文本锚 | `node --test scripts/deploy-sh-bits-only.test.mjs` | 阻塞 verify | 函数体内出现 `migrate deploy`/`pm2 startOrReload`/`cutover_api`、`mv X.prev X`（回滚搬回方向）或 `scripts/` 的 `tar` 即红；体内缺 `pnpm install --frozen-lockfile` 即红；`--bits-only` 配 `--rollback`/`web`/`full`/`ffprobe` 不退出 1 即红 |
| `clear-bull-prefix` 循环测试 | `node --test scripts/clear-bull-prefix.test.mjs` | 阻塞 verify | 改单遍 SCAN 即红；脚本整文件（含注释）出现 flush 两词即红 |
| 三条 cron | 服务器 crontab | 不阻塞；由四条 finding 暴露 | 装 cron 后首轮 `backup-age` 必红（自证） |
| `nginx -T` 两断言 | `deploy.sh:110/114` | 阻塞 full/api | 既有 |

---

## §16 裁定记录

| 日期 | 裁定 | 来源 |
|---|---|---|
| 2026-11-30 | v1 否决（待裁菜单 + 纪律表错位 + RPO 声明不成立） | 用户 |
| 2026-11-30 | A–J 十项裁定落定 | 用户 |
| 2026-11-30 | v2 否决（WAL 目录不可写 / base 格式不对 / 稳态口径错） | 用户 |
| 2026-11-30 | v3 否决（缺 `recovery.signal` / 缺 historyId bump 顺序 / 探针打错段 / 巡检测试方向反 / 体积上限不成立） | 用户 |
| 2026-11-30 | 归档目录 `postgres:walarchive` 2770；drop-in；不建复制槽；`-Fp -X stream`；`.partial` 发布；24hex 解析 | 用户（绑定） |
| 2026-11-30 | 临时实例配置在数据目录外 + `recovery.signal` + `hot_standby=on`；dump 轨 `initdb` + 六对象断言 | 用户（绑定） |
| 2026-11-30 | `flowweb_backup` 四权 + `.pgpass` 0600 + 连接参数走环境变量不进命令行；应用角色不扩权 | 用户（绑定） |
| 2026-11-30 | 巡检 finding 复用 counters；**三处空断言保持为空，夹具补数据** | 用户（绑定） |
| 2026-11-30 | `MemoryMax=2200M` 按 T32 稳态口径；`check-ecosystem` **新增「两 app 无 nice」**；`main()` 测试用夹具不写死今天红 | 用户（绑定） |
| 2026-11-30 | `full-stack-backup.md` 列入本批修改面（§3.3/§3.4/§5.1/§5.2 全文替换） | 用户（绑定） |
| 2026-11-30 | **v4 否决**（systemd `Restart=on-failure` 5s 拉起不受「确认无 node」约束 / `restore.lock` 第二闸未进工序 / bump 未与租约清行同事务 / BullMQ 残留会重写 / 坏迁移未对齐发布物） | 用户 |
| 2026-11-30 | 事故工序改十二步：`systemctl stop`+进程证明 → 写 `restore.lock` → `switch_wal`/补 WAL → 目标时刻带 tz → 临时目录核对 → 起 PG → 单事务 bump+清租约 → 对齐发布物 → 清 `bull:*` → `systemctl start` → ready+租约 → MinIO 不随回滚 | 用户（绑定） |
| 2026-11-30 | bump 隔离的帧段=整段，**不做按时间挑帧回放**；上限=spool `maxDebounce` 3000ms（`collab-server.factory.ts:38-39`） | 用户（绑定） |
| 2026-11-30 | 演练时序：**探针插在 base 之后**，且 `pg_switch_wal` 切出的段**已在归档目录**才能起临时实例；坏文件用 **postgres** 预放 | 用户（绑定） |
| 2026-11-30 | `-Fp -X stream` 下 PG 16 自建临时槽；**不加 `--no-slot`**（`wal_keep_size=0` 实测） | 用户（绑定） |
| 2026-11-30 | 备份三处（dump/base/巡检 psql）一律 `PGHOST/PGPORT/PGDATABASE/PGUSER=flowweb_backup`+`.pgpass`，**不再从 `DATABASE_URL` 取连接串**；`deploy.sh:145` 同改 | 用户（绑定） |
| 2026-11-30 | **v5 否决**（第 9 步按原文会先 `migrate deploy` 再起一个不归 unit 管的 pm2 进程；bump 以 `COMMIT` 结尾靠人看 `RETURNING`；单遍 `SCAN`+`DEL` 扩容会漏键；只停 node 未证 30 秒；`recovery_target_time` 取了插入语句自己的 `clock_timestamp()`；`.pgpass` 库名写 `flowweb` 而 `pg_basebackup` 查 `replication`） | 用户 |
| 2026-11-30 | **第 9 步只做只读叶子比对**；新增 `./deploy.sh api --bits-only --migration-head <leaf>`（复用上传段、在 `cutover_api` 之前返回），**禁 `deploy.sh full/api`**。理由=`deploy.sh:148` migrate 在 `:163` pm2 之前，且 `assertSchemaGenerationDiscipline` 对 `generation>0` 缺列放行 | 用户（绑定，v7 扩为集合全等） |
| 2026-11-30 | **bump 用自带异常回滚的 DO 块**（`GET DIAGNOSTICS` 行数≠1 或清后仍 `owner IS NOT NULL` 即 `RAISE`）；**`CollabLease` 缺行=成功**（`attemptAcquire` 自愈 `INSERT … ON CONFLICT DO NOTHING`）；`epoch` 保留 | 用户（绑定） |
| 2026-11-30 | **`bull:*` 循环 `SCAN`+`DEL` 到空**；库号解析自 `REDIS_URL`；口令走进程环境；**禁 `FLUSHDB`**；**禁按 `queue.constants.ts` 点名** | 用户（绑定） |
| 2026-11-30 | **第 1 步同时摘三条 cron**（否则 `pg_archivecleanup` 会删掉恢复要用的 WAL），第 11 步 ready 后装回；`systemctl` inactive **且** 连续 30 秒无进程才继续 | 用户（绑定） |
| 2026-11-30 | **演练 target 取探针提交后的下一拍 `clock_timestamp()`** + `recovery_target_inclusive = on`；逻辑恢复/dump 轨**自建 `flowweb` 角色**并保留属主 | 用户（绑定） |
| 2026-11-30 | **`.pgpass` 库名 `*`**（`pg_basebackup` 查 `replication`）；普通连接行只在探针失败时补；replication 行是 `all`，不加 | 用户（绑定） |
| 2026-11-30 | V9 与 PITR 分开记；生产 unit 上只做停止段（证明 `Restart=on-failure` 不拉起），bump DO 块只打临时实例（`target_port`≠5432） | 用户（绑定） |
| 2026-11-30 | **v6 否决**（bump 用只读角色 `flowweb_backup` 会权限失败；`--bits-only` 未独立于 preflight 且未覆盖 `:254`/`:263` 的不可逆上传段；临时实例无 `pg_hba` 且真事故未 promote；停机证明用 `pgrep` 自匹配、锁写在 30 秒观察之后；`bull` 清理 `head` 管道在 pipefail 下 141 退出；生产锁探针仍 bump；`archive_command` 无 fsync 且缺归档停摆巡检） | 用户 |
| 2026-11-30 | **bump 用 `sudo -u postgres psql`**（peer 连接）；`flowweb_backup` 保持只读、不授 `pg_write_all_data`；执行前核对 `inet_server_port()` 与 `data_directory`，对不上就退出 | 用户（绑定，v7） |
| 2026-11-30 | **`--bits-only` 单独成函数、在 `preflight` 之前分派返回**；远端先验 `ActiveState=inactive`；只上传 `.next` 后一次性换；本地迁移目录末项必须等于 `--migration-head`；文本锚断言函数体内无 `migrate deploy`/`pm2 startOrReload`/`cutover_api`；web dist 同 SHA 按目录换法上传且不重启 API | 用户（绑定，v7） |
| 2026-11-30 | **迁移对齐看集合全等**（不再只看叶子）：恢复库 `_prisma_migrations` 已完成名字集合 vs 发布物目录名集合；不等则本地检出集合等于该列表的修订再 `--bits-only`；上传后再比；仍不等 ⇒ unit 停、锁不删 | 用户（绑定，v7） |
| 2026-11-30 | **临时实例必须有 `hba_file`/`ident_file`**（`pg_hba.conf` 两行：`local all postgres peer`、`host all postgres 127.0.0.1/32 trust`）；演练 `pause` 不 promote；**真事故 `promote`→`CHECKPOINT`→`pg_ctl stop -m fast`→删 `recovery.signal`/剥 `postgresql.auto.conf` 后才换目录** | 用户（绑定，v7） |
| 2026-11-30 | 停 `postgresql@16-main` 与 `flowweb-pm2` 两个 unit；摘 cron 用 `crontab -l > … \|\| true`、有内容才 `crontab -r`；`systemctl stop flowweb-pm2` 返回后**立刻**写锁；连续 30 秒 `ActiveState=inactive`；进程检查用 `ps` 行首锚（排除检查命令自身）；30 秒内不跑 `pm2 start`；任一不满足即停；`rm restore.lock` 只在 `systemctl start` 上一行 | 用户（绑定，v7） |
| 2026-11-30 | **`scripts/clear-bull-prefix.mjs`**：`URL` 解析库号/口令；只 `SCAN MATCH bull:*`、分批 `DEL`、从头扫到一整轮为空、最后再扫计数=0；口令只进进程环境；拒绝任何 flush；测试只断言「循环直到 0」 | 用户（绑定，v7） |
| 2026-11-30 | **生产锁探针不 bump**：写锁→启动→断言 `wal_recovery_blocked` 且 ready 非 ready→停→删锁→再启动→ready；DO 块零行/owner 非空/`expiresAt` 未来三断言只在临时实例；生产 `DATABASE_URL` 不指向 55432 | 用户（绑定，v7） |
| 2026-11-30 | **`archive_command` 在 `mv` 前 `sync .tmp`、`mv` 后 `sync` 归档目录**；新增 `pg-archiver-stalled`（阈值 `2 × max(archive_timeout, checkpoint_timeout)` 的算术**只读 `pg_settings.setting` 整数秒**，`SHOW` 的 `5min` 只进证据文件；首跑判据 `prev === undefined`；夹具给未过期 `last_archived_time`） | 用户（绑定，v7/v8） |
| 2026-11-30 | **v7 否决（六处）**：`--bits-only` 正向换目录抄成了回滚命令；阈值口径三套（§4.2/§10/§16 仍写「用 SHOW」）；§3.4 仍把 DSN 放命令行；`clear-bull-prefix` 测试末次断言与实现差一页；§10 把锁探针顺序改回「先证明再写锁」且缺「须有比 epoch 新的段」代码前提；plan Task 2 把「今天一定 red-honest」写死 | 用户 |
| 2026-11-30 | **`--bits-only` 正向三步逐字等于 `deploy_web`**（`rm -rf X.prev` / `[ ! -d X ] \|\| mv X X.prev` / `mv X.next X`）；§8.1 的三步只用于回滚；上传前加与 `deploy_api` 相同的磁盘水位；文本锚断言体内无 `mv X.prev X`（回滚搬回动作） | 用户（绑定，v8） |
| 2026-11-30 | **锁探针先取证**：spool 须有当前代段且 `lastWriteAtMs > SystemHistory.epochStartedAt`，否则 `shouldQuarantineSegment` 不置 `recoverySuspect`（`historyId` 只隔离不拒启动），写锁启动会直接 ready——记「第二闸本次无对象」，不记通过、不造段 | 用户（绑定，v8） |
| 2026-11-30 | **`production-charter` 建角色须带 `PASSWORD`**（`pg_hba` 是 scram-sha-256），SQL 落 0600 文件 `psql -f` 执行后立刻删除；`.pgpass` 用同一口令；服务器无 `.git`，五个新文件靠 `scp` 到位（`--bits-only` 不覆盖 `scripts/`） | 用户（绑定，v8） |
| 2026-11-30 | **plan 干跑期望按当前档位**：不注入 charter 时读 `production-charter.json`，`dev-test` 恒 exit 0（有违规印 `red-honest`、无违规印 `PASS（dev-test）`）；不把今天六份 manifest 是红的写进永久测试 | 用户（绑定，v8） |
| 2026-12-01 | **v9 否决（五处，先改正文）**：`--bits-only` 只换四目录不接条件 install（坏迁移回退后旧 dist 配新依赖）；演练把清 `bull:*` 写进 55432 那一段、锁探针对已 active 的 unit 再 start 是空操作；`archive_command` 目录 `sync` 在 `else` 里（`mv` 成功而目录 `sync` 失败时重试走 `cmp`，目录项不再刷盘）；基础备份 `df` 失败当成 0 继续；Task 12 的红测在窗口前无法变绿会挡住 Task 13，清队列注释含 flush 两词让自己的测试红。plan 开头「两边已改成同一句」在停摆判定代码块（漏 `last_archived_time` 为空）等三处不成立——先改正文，再删掉这句保证 | 用户 |
| 2026-12-01 | **`--bits-only` 带上条件 install**：四目录换完 → 五个清单文件先 `cp` 成 `.prev` 再覆盖 → 原样抄 `deploy.sh:267-276` 的 `.installed-lock-sha` 条件 install（两分支各带 `prisma generate`）→ `deploy_web`；不 migrate、不 pm2、不 `tar scripts/`；只配 `api`（配 `--rollback`/`web`/`full`/`ffprobe` 退出 1；校验在旗标解析后、`case` 前，`case` 只改 `api)` 一支）；换目录三步用分号配 `set -e`；远程脚本中途非 0 则 unit 保持停止，`X` 与 `X.prev` 并存才用回滚三步、只剩 `X.prev` 则 `mv X.prev X` | 用户（绑定，v9） |
| 2026-12-01 | **演练四段 A–D**：停止证明 / 锁探针从 `stop` 开始（无对象即记第二闸本次无对象）/ 55432 只跑 postgres DO 块 / 清队列单独一段、只在 unit `inactive` 时打服务器 Redis；进程检查正则行首补 `^(PM2\|pm2) `（God 进程） | 用户（绑定，v9） |
| 2026-12-01 | **`archive_command` 目录 `sync` 挪到 `fi` 之后用 `&&` 接上**（`cmp` 成功和复制成功都刷目录）；spec §3.2、drop-in、plan Task 9 同一行 | 用户（绑定，v9） |
| 2026-12-01 | **基础备份磁盘探测失败即退出**：`used` 不是整数或 >85 就 `die`，不删 WAL、不删已完成 `base-*`；`pg_archivecleanup` 失败只警告 | 用户（绑定，v9） |
| 2026-12-01 | **任务顺序 T1–T11 → T13（窗口）→ T12**：T12 的测试、四项 `passed` 与两份证据文件同一次提交；清队列脚本源码（含注释）不出现 flush 两词；`decideGateEvidence` 补 beta 用例、档位只用现有 `CHARTER_TIERS`；巡检补「两项采集各自独立」夹具；§4.2.1 代码块改成与正文同一句；建角色口令只用 `[A-Za-z0-9]`、不进命令行/证据/shell 历史（0600 文件 postgres 读不了——改为 ubuntu 侧重定向喂 `psql` stdin，等价于 `-f`） | 用户（绑定，v9；stdin 形态为实现勘正） |
| 2026-12-01 | **待裁→已裁定（v10）**：段 C 的 55432 在 `pause` 态只读（v9 发现）——采 (b) 另起一份不带 `recovery.signal` 的 55432 实例（同一份 `base-*` 复制，备份一致性恢复结束即可写）；V3 与 §3.8 的「不 promote」不动 | 用户（裁定于 v10） |
| 2026-12-01 | **v10 四条先改正文（第四轮）**：①`--bits-only` 增加 `--bits-src <绝对路径>`——`deploy.sh:16` 的 `cd` 使「检出旧修订跑 `./deploy.sh`」跑的是旧脚本、「绝对路径跑新脚本」`cd` 回新仓；旧产物只放 git worktree，产物/清单/lockfile sha/build-info 全读 `BITS_SRC`；上传前先做迁移集合全等（不凭叶子放行）；不调 `deploy_web()`（从脚本所在仓构建，会旧 API 配新 web）、不上传 `ecosystem.config.cjs`、web 用正向三步从 `$BITS_SRC/apps/web/dist` 换目录；`check-no-testutils-in-dist.mjs` 加可选 dist 路径参数、缺省不变。②段 C 用另起的可写实例（§14 第 11 步段 C 表格），55432 的 `pause` 演练不 promote。③基础备份**先删 `.base-*.partial` 再探测磁盘水位**——失败的 plain 目录自己就能顶过 85%，先探测后删除会让下一次运行永远删不掉它。④`clear-bull-prefix.mjs` 自己读 `REDIS_URL`（环境没有则自读 `apps/api/.env` 不打印口令，两处都没有退出 2——事故第 9 步是 `systemctl stop` 后手工执行，systemd 环境不在）。另：§4.2 删「空闲库很久没有新归档段是正常的」（与 §4.2.1 停摆口径互斥）；RTO 行改「本窗口不测」，charter 证据不写「RTO ≤ 30 分钟已实测」 | 用户 |
| 2026-12-01 | **v11 五处先改正文（第五轮）**：①迁移集合比对打**服务器上的恢复库**——`deploy.sh` 在操作者机器上跑、本机是 Windows 没有 `sudo -u postgres`，本机裸调读错库；叶子比对仍在本地、任何 `ssh` 之前（假叶子用例保持不触网），集合 SELECT 在 `ssh "$SERVER"` 远端命令串里、两边 `tr -d '\r'` 后比、先于任何 `tar`；条件 install 完成后函数内再做同一次 `ssh` 只读复查，仍不等退出 1。②`check-no-testutils-in-dist.mjs` 只认不以 `--` 开头的位置参数——verify 链的 `--require-dist` 不得被当成路径（`argv[2]` 直读会让 `pnpm verify` 必红）。③web 在 `$BITS_SRC/apps/web` 构建、解包与换上**两次 `set -e` 的 `ssh`**——`&&` 链后接分号三步会在 tar 失败后照样换上不完整的 dist.next。④冻结契约第 7 条补段 C 例外（pause 轨带 `recovery.signal`、段 C 可写实例不放），§3.8 第 6 步加「只约束 pause 轨」。⑤V6 的 production 红只由夹具证明，CLI 干跑按当前档位（不改档做干跑）。plan 头注「冲突以这次改过的…为准」删掉，改「任务正文与 spec 正文同一句」 | 用户 |
| 2026-12-01 | **v12 四处先改正文+窗口三条（第六轮）**：①「集合全等」拆成**两句**——操作者先比恢复库与服务器上当前发布物的 `apps/api/prisma/migrations`，全等即不调用 `--bits-only`、直接做第 9 步；工具的准入=恢复库与 `$BITS_SRC` 全等才上传（不等则退出、不打 tar，调用前提=已用 worktree 检出集合相等的修订）；api/shared/web 的本地构建都在第一份 `tar` 之前，web 解包/换上仍是 install 后两次 `set -e` 的 `ssh`；`check-no-testutils` 体内调用写成 `--require-dist "$BITS_SRC/apps/api/dist"`（旗标被位置参数解析丢掉、路径仍命中，缺 dist 走既有失败不打 SKIP）。②**`api)` 分派一行**（`--bits-only`/`--rollback`/正常三分支同行）——`check-ecosystem.mjs:198` 的 `/api\)[^\n]*ROLLBACK/` 用 `[^\n]` 不跨行，拆两行会让批末 `pnpm verify` 红；函数定义行首、闭合 `}` 单独成行、install 行 `{ ... }` 配平——`extractBashFunction` 对「深度回 0 但末行非独立 `}`」fail-closed，配平被打乱会截到半个函数体。③集合比对**两边**都 `tr -d '\r' | sed '/^$/d'`（操作机是 Windows，`ls | sort` 带进 `\r` 会把对齐的库判成不等）；`LOCK_DONE` 同剥 `\r`（否则每次事故都重跑 `pnpm install`）。④`pg_archivecleanup` **二进制缺失即 die**（cron `PATH=/usr/bin:/bin` 上没有它，裸调用失败=WAL 按约 4.6GB/天无声涨到盘满，`base-backup-age` 看不见）、命令失败维持只警告；**手工 base 用 `sg walarchive -c`**（`usermod -aG` 不刷新当前 SSH 会话），证据禁 `WARNING pg_archivecleanup` 行。窗口三条：T10 红测钉 runbook 现行核对值 `2306867200`（旧机 T32 段落保留为历史）；段 C 起前 `ss -tln` 确认 55432 已空 + 三份 SQL（原文 DO / `WHERE id = 2` 零行 RAISE / 只留 EXISTS 的 DO 必 RAISE 后原文 DO 断言 `owner IS NULL`）；建角色重跑先查角色已存在则只补 `GRANT` 与 `.pgpass` | 用户 |
