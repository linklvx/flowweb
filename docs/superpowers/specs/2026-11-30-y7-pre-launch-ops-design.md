<!-- doc-status: draft | created: 2026-11-30 | v6 按用户 2026-11-30 六条绑定改死（v5 被否：第 9 步 `deploy.sh` 会先 migrate 再 pm2 另起进程、bump 靠人看 RETURNING、单遍 SCAN|DEL 会漏键、只停 node 未证 30 秒、target 取了提交前时刻、.pgpass 库名写成 flowweb）。v1=b39f39c4/v2=b2e02996/v3=c27cedb5/v4=96cfb6cd/v5=3bfeb589 均为作废记录 -->

# Y7 上线前运维批 设计 spec v6

> **一句话定义（总目录 Y7 行收口定义，逐字采用）：** 一台 4C / 3659MB 的单机，库 dump 约 225KB，协作拓扑已经钉死为单实例加 PG 租约。本批要让这台机器在误删、坏迁移、磁盘还在的前提下能恢复，并且门禁与运行口径和这台机器一致。
>
> **本批只解决一件事**：磁盘还在时，误删、坏迁移、误 DROP 能恢复；门禁和内存口径改成这台 4C / 3659MB 单机的事实。协作拓扑维持单实例 + `CollabLease`。**主机整盘丢失继续登记为未设防**，`trafficTier` 维持 `dev-test`。
>
> **v5 被否的六处**（本条取代 v4 那一段的结论，但 v4 指出的五处代码事实仍成立）：①**第 9 步照原文会把刚倒回去的迁移重新打上，并在清队列之前把 API 拉起来**——`cutover_api` 先 `prisma migrate deploy`（`deploy.sh:148`）再 `pm2 startOrReload`（`:163-165`），而 unit 的 `ExecStart` 是前台 `pm2-runtime`，`systemctl stop` 之后那条 pm2 会另起一个**不归 unit 管**的进程；此时 `historyId` 已换、锁已删、队列还在，worker 会把事故 job 写进新代。`assertSchemaGenerationDiscipline` 兜不住：它只拒 `schemaVersion` 高于代码、或不同且 `generation=0`；`generation>0` 缺列时放行。②**bump 不能靠人看 `RETURNING` 再决定 `COMMIT`**——要一段盘自己打回事务的 DO 块。③**单遍 `SCAN`+`DEL` 在哈希扩容时漏键**；且不能按 `queue.constants.ts` 点名（`team-recharge-close-expired`/`subscription-expire`/`subscription-grant-credit` 不在其中）。④**只停 node 不够**——要 `systemctl is-active`=inactive **且** 30 秒无进程；同时**三条 cron 必须先摘**。⑤**`recovery_target_time` 取了插入语句自己的 `clock_timestamp()`**，早于提交时间，有 `recovery.signal` 也读不到探针行。⑥**`.pgpass` 库名写 `flowweb` 时 `pg_basebackup` 不通**——它查口令用的库名是 `replication`。

---

## §0 本批定义与裁定基线

### 0.0 立项纪律十一条对照（v8.3；逐行指向真实节号）

| # | 条 | 本批落点 |
|---|---|---|
| 1 | 基线快照表 | §1（基线 HEAD=`00378d10`，用户已确认与当前代码行号相符；`c27cedb5`/`96cfb6cd`/`3bfeb589` 只是本 spec 自己的提交） |
| 2 | 删除类五行 census | §11.1 |
| 3 | 出口判据+回滚+冻结契约 | 出口=§9；回滚=§8；冻结契约=§0.3 |
| 4 | 禁垫片 | §0.3 1/2/3/6 |
| 5 | 门禁先红 | §9 每行「红相」列 |
| 6 | RPO/RTO+观测面+CI 载体 | §15（RPO 定义见 §3.5；载体=§15.3） |
| 7 | 门禁载体声明 | §15.3 |
| 8 | 运行面三件套 | §5（改内存上限；**不改**进程定义与关停时长） |
| 9 | 无预算同步工作 | §3.4（归档/base 均为 PG 后台或 cron 独立进程；**不给体积上限**，只给观测） |
| 10 | 探针前置+失败分支推演 | §10（含事故工序六条机器判据的探针与失败分支） |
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

- 归档目录 `/var/lib/postgresql/wal-archive`，属主 `postgres:walarchive`，模式 **2770**——唯一同时满足「`archive_command` 以 postgres 运行要能创建段文件」与「ubuntu 的 cron 要能删旧段」。删除看的是**目录写权限**，段文件即使 600 也能清掉。路径落在 Ubuntu PostgreSQL 的 AppArmor 允许范围内；postgres 写入探针就是这项检查。
- `archive_command` 三段语义：无目标文件先写 `.tmp` 再 `mv`；一致则 `cmp -s` 返回 0；不一致则 `if` 的退出码就是 `cmp` 的非 0，PostgreSQL 重试。
- `archive_timeout=300`、**不建复制槽**、基础备份 `-Fp -X stream`、先写 `.partial` 再转正、`START WAL LOCATION` 对不上就 `die` 且不删 WAL。
- `MemoryMax=2200M`（2306867200 字节）；`MemorySwapMax=128M` 不动。`max_memory_restart` 仍是每进程 1G，`check-ecosystem.mjs` 里还有「单进程不超过 1.9GB」的断言——**这两条重启线不能加进稳态预算，也不能抬到 2200**。
- `decideGateEvidence` 与 `decideCharter` 同档；**不增加 `--tier` 命令行参数**；插在 `deploy.sh` charter 门与 gate-collab 门之间；受 `--skip-preflight` 约束。

### 0.3 冻结契约（本批不可越）

1. **不改 `instances: 1`**；不动 `deploy.sh` 中任何 pm2 调用。
2. **不对 `flowai` 做写操作**；只允许 `mc version info`。
3. **不用 vacuum 来 bump generation**——那会重写文档历史，不是这次恢复的栅栏。同代 PITR 的栅栏是 `SystemHistory.historyId`。
4. **不对正在服务的库执行 `pg_restore -c --if-exists`**。
5. **charter 四项的 `passed` 必须由新机证据支撑**（日期晚于 2026-11-14，引用 `gate-evidence/` 路径）。旧机 2026-11-11 正文只留在 git 历史与 `gate-evidence/server-window-2026-11-11.txt`。
6. **new evidence 正文不得出现「证据作废」四个字**——`decideCharter` 是整段 `includes` 检查。
7. **恢复演练不碰生产数据目录**；临时实例自带 `recovery.signal`。
8. **不建复制槽**；**不做异地归档**（主机丢失面归云盘快照登记）。
9. **`trafficTier` 本批不改**。
10. **事故工序只停 `flowweb-pm2` 的 systemd unit，不 `pm2 stop`。** 前者是 `Restart=on-failure` 的失控面，只有 `systemctl stop` 能保证不被 5 秒后自动拉起。**连带摘掉三条 cron**（否则 `pg_archivecleanup` 会在换数据目录期间删掉恢复要用的 WAL），第 11 步 ready 之后装回。
11. **`restore.lock` 由运维写、运维删；代码只读。** 本批不改 `collab-spool.service.ts` 的读面，也不加自动清理。路径是 `COLLAB_SPOOL_DIR` **本身**（`/home/ubuntu/flowweb-data/collab-spool`），不在 owner 子目录。
12. **bump `historyId` 与清 `CollabLease` 的 `scope='primary'` 行必须是自带异常回滚的 DO 块**：`UPDATE` 影响行数 ≠1 或清后仍有 `owner IS NOT NULL` 都 `RAISE EXCEPTION`。**行缺失算成功**（`attemptAcquire` 会 `INSERT … ON CONFLICT DO NOTHING` 自愈），`epoch` 列保留单调增加。
13. **事故恢复期间禁跑 `./deploy.sh full` 与 `./deploy.sh api`。** `cutover_api` 会先 `prisma migrate deploy`（`deploy.sh:148`）再 `pm2 startOrReload`（`:163-165`），后者在 unit 停止态会起一个不归 unit 管理的进程。**对齐发布物只做只读叶子比对**；需要旧产物时只走新增的 `./deploy.sh api --bits-only --migration-head <leaf>`，它在 `cutover_api` 之前返回。
14. **起 unit 前必须按前缀把 `bull:*` 扫到空**（循环 `SCAN`+`DEL`，非单遍）；库号从 `REDIS_URL` 解析，口令走 `REDISCLI_AUTH`，**禁 `FLUSHDB`**，**禁按 `queue.constants.ts` 点名删**。**禁手工重投被打断的 job。**
15. **`.pgpass` 库名是 `*`**（`pg_basebackup` 查口令的库名是 `replication`）；`pg_hba` 的 `replication` 行不改，普通连接行只在探针失败时补。**应用角色 `flowweb` 不加 `REPLICATION`、不加 `pg_monitor`。**
16. **演练的 `recovery_target_time` 取探针提交后的下一拍**，并写 `recovery_target_inclusive = on`。**逻辑恢复/ dump 轨临时集群要自建 `flowweb` 角色**（dump 里没有角色口令），并**保留属主**；`--no-owner --no-acl` 只用于丢弃的演练库。

### 0.4 本批交付七块

| 块 | 内容 |
|---|---|
| **Y7-1** | 三条 cron（health / dump / base）+ 先 `mkdir -p .data` |
| **Y7-2** | PITR：归档目录 + drop-in + 基础备份 + 保留 + `flowweb_backup` |
| **Y7-3** | charter 四项新机证据重取 + `full-stack-backup.md` 权威替换（**含 §3.7 十二步事故工序**） |
| **Y7-4** | `MemoryMax=2200M`；`nice` 五处删除 + **新增「两 app 无 nice」反向断言** |
| **Y7-5** | `decideGateEvidence` 挂 preflight 分档 |
| **Y7-6** | 总目录 Y7 行销账 |
| **Y7-7** | runbook 面（含十二步事故工序 + `restore.lock` + BullMQ 清场）+ 客户端 4406/hold 一句 |
| **Y7-8** | **事故工序实弹预演（§14 第 10 步，V9 取证面）——只证明工序形态，不改协议** |

---

## §1 基线快照（2026-11-30 实测，基线 HEAD=`00378d10`）

### 1.1 仓库面

| 锚 | 事实 |
|---|---|
| `docs/superpowers/specs/2026-11-26-y6-snapshot-restore-design.md:7` | Y7 启动条件=「裸机部署拓扑定案之后另立」——已满足 |
| `scripts/production-charter.json:4` | `"trafficTier": "dev-test"` |
| 同上 `:13/21/29/37` | 四项 `status: pending`，evidence 以「证据作废 2026-11-29」开头 |
| `scripts/lib/gate-decision.mjs:41/42` | `CHARTER_TIERS` 三档；`CHARTER_VOID_MARKER='证据作废'` |
| 同上 `:44-72` | `decideCharter`：作废标记只允许 `pending`（`:53-61`，任何档） |
| `deploy.sh:58-88` | `preflight()`：`:63` 脏树、`:65` 祖先、`:86` charter、`:87` gate-collab；`:70-71` `--skip-preflight` |
| `scripts/check-gate-evidence.mjs:17-24/40-68/76-105` | 六份 manifest / 纯判据 / `main()` 无档位分支 |
| `ecosystem.config.cjs:3-5` | 口径纪律原文：「`max_memory_restart` 是单进程重启触发项（上限口径），不是内存预算项——**两进程上限不可相加**进稳态预算判据」 |
| 同上 `:46` | `nice: 10`（worker） |
| `scripts/check-ecosystem.mjs:4/135/144/240` | nice 头注 / `app.nice===10` 断言 / **`rss <= 1900*MiB` 物理粗线** / OK 串 |
| `scripts/check-ecosystem.test.mjs:3/17/109-113` | nice 头注 / fixture / 专测整块 |
| `deploy/flowweb-pm2.service:13-14/19/31-32/35-36` | 1150M 算式注 / 方案 B 登记 / **`Restart=on-failure`+`RestartSec=5`（杀 node 5s 后拉起——事故工序必须走 `systemctl stop`）** / `MemoryMax=1150M`、`MemorySwapMax=128M` |
| `apps/api/prisma/schema.prisma:923-930` | `SystemHistory`：`id Int @id @default(1)` / `historyId String` / `epochStartedAt Timestamptz(3)` / `updatedAt @updatedAt`；行注释写明「bump 单事务提交后才允许启动；启动任一不匹配/缺失/为零=fail-closed」 |
| `apps/api/src/modules/collab/collab-spool.service.ts:9/17/543-546/1667/1948` | 段头 164B 含 `historyId`；**段级双栅栏（historyId 每次必查）**；`restoreLockPresent()` 只读面（写入=运维工具，本服务只读不写不删）；`recoverScan`；`replayAll` |
| 同上 `:350-356/379-380` | 整段隔离原因档（`history-mismatch` 在内，零帧回放） |
| `apps/api/src/modules/collab/collab.gateway.ts:945-949/966-970/978-987/1016-1022` | `startCollabAfterLease`（租约持有后才跑 init 四步）；`requireSystemHistory` 快照 + `restoreLockPresent()` 求值门；violation/suspect → `wal_recovery_blocked` fail-closed 拒服务；`replayAll` 在 init 尾 |
| `apps/api/src/modules/collab/collab-lease.service.ts:69/162/193-194/225-226` | TTL 默认 **10s**（`COLLAB_LEASE_TTL_MS` 未设）；`attemptAcquire` CAS 仅 `owner IS NULL ∨ owner=self ∨ expiresAt<now()`；release/renew 写形 |
| `apps/api/src/modules/collab/collab-write.port.ts:40/5` | `withDoc(projectId, fn)`=worker 写画布唯一端口（5 方法面），走 api 进程内的活文档 |
| `apps/api/src/config/queue.constants.ts:5-18` | 九条队列名（`execution`/`video-trim`/`video-separate`/`ai-image-edit`/`thumbnail-generator`/`temp-file-cleanup`/`banner-cleanup`/三条 subscription）；Redis 键前缀 `bull:`（今天服务器 db0 53 键，db1-3 空） |
| `apps/api/src/modules/collab/collab-server.factory.ts:14-22/38-39` | `resolveCollabDebounce`：prod 2000ms，`maxDebounce=ceil(debounce×1.5)`=3000ms——**SIGKILL 丢数据窗契约值**（runbook `:334`） |
| `apps/api/src/modules/subscription/task/subscription-scheduler.service.ts:12-29` / `apps/api/src/modules/temp-cleanup/temp-cleanup.scheduler.service.ts:13-22` | repeatable job 在 `onModuleInit` 重建（jobId 固定）——**清队列不会永久丢掉周期任务**，但会丢被打断的一次窗口 |
| `apps/api/src/modules/collab/canvas-doc-update.repository.ts:1435-1446` | `assertSchemaGenerationDiscipline`：`schemaVersion` 与代码常量不符且 `generation=0`，或高于代码 ⇒ 拒启——**发布物与库 schema 必须对齐的机器依据** |
| `apps/api/src/modules/execution/intent-reconcile.service.ts:106` | `verifyActive` 启动全量扫（`IntentReconcile` 权威=恢复后的 PG 行） |
| `scripts/pg-dump-daily.sh:32-42` | `DSN` 拼进 `pg_dump -Fc "$DSN"` **命令行**（本批改掉） |
| `docs/superpowers/full-stack-backup.md:37/39-42/49-50/63/68-69` | §3.3 vacuum bump（**错**）、§3.4 `pg_restore -c --if-exists` 对在线库（**错**）、§5.1/§5.2 旧 `/home/ubuntu/wal-archive` + 手改 conf（**错**） |
| `deploy/nginx/collab-location.replace.conf:15` | `proxy_read_timeout 300s` |
| `apps/api/src/config/env.ts:149-219` | `COLLAB_*` 全族在 zod |

### 1.2 新机面（2026-11-30 实测）

| 项 | 实测 |
|---|---|
| 内存 / 磁盘 | 3659MB（available 2522MB）/ 69G 已用 7.5G（12%） |
| PG | 16.15；`data_directory=/var/lib/postgresql/16/main`；`config_file=/etc/postgresql/16/main/postgresql.conf` |
| PG 参数 | `wal_level=replica` / `archive_mode=off` / `archive_timeout=0` / `synchronous_commit=on` / `fsync=on` / `full_page_writes=on` |
| 库 locale | `UTF8` / `datcollate=en_US.UTF-8` / `datctype=en_US.UTF-8`（`initdb` 空集群照抄） |
| **`conf.d`** | `/etc/postgresql/16/main/conf.d/` **已存在**（`postgres:postgres 755`）；`postgresql.conf:818` 有 `include_dir = 'conf.d'` |
| **`pg_hba.conf`** | **已有** `local replication all peer` + `host replication all 127.0.0.1/32 scram-sha-256` + `::1/128` 同款 |
| 角色 | `postgres` `repl=true super=true`；`flowweb` `repl=false super=false`，无 `pg_monitor` |
| `.pgpass` | **不存在**（本批新建，0600） |
| AppArmor | 模块已加载、24 profile enforce；**无 postgres profile**（本机不构成限制） |
| `crontab -l` | `no crontab for ubuntu`；root 仅腾讯云 stargate |
| `~/backups/` | 只有 3 份 `pre-migrate-*.dump` + 证书备份；**无 `daily-*`、无 `base-*`** |
| `/home/ubuntu/wal-archive` | 不存在（本批改到 `/var/lib/postgresql/wal-archive`） |
| `/home/ubuntu/flowweb/.data` | **不存在** |
| `/var/lib/postgresql` 链路 | `/`、`/var`、`/var/lib`、`/var/lib/postgresql`、`.../16` 均 755 可穿越；`.../16/main` 700，归档目录是其**兄弟** |
| MinIO | `flowai` 版本化 enabled（开启者未知）；`mc` 在 `/usr/local/bin/mc` |
| `node` / DSN | `/usr/bin/node` v22.23.5；`postgresql://flowweb:***@127.0.0.1:5432/flowweb` |

### 1.3 六条落地事实

**① `.data/` 不存在 → 三条 cron 都会静默失败。** `check-collab-health.mjs:520` 的 `stateDir=ROOT/.data`；`pg-dump-daily.sh:5` 的注释也是 `>> .data/...`。安装任何 cron 前必须 `mkdir -p`。

**② `nice: 10` 被五处钉死。** `ecosystem.config.cjs:46`、`check-ecosystem.mjs:4/135/240`、`check-ecosystem.test.mjs:3/17/109-113`。runbook `:75` 现写「保留为结构意图，**禁删**」——与裁定 B 冲突，同批改写。

**③ 线上 nginx `/collab` 与仓内片段逐行一致**——本批零动作，只留 `nginx -T` 证据。

**④ `pg_hba` 已有 replication 行**——建 `flowweb_backup` 后探针若通过，**不加行、不 reload**。

**⑤ `conf.d` 目录与 `include_dir` 都已存在**——drop-in 直接放进去即生效，不改发行版 `postgresql.conf`。

**⑥ 协作 spool 的段头栅栏在代码里已在跑。** `collab-spool.service.ts:9` 段头 164B 含 `historyId`；`:17` 段级双栅栏「historyId 每次必查」；`:350-356` 整段隔离含 `history-mismatch`（零帧回放）。**这就是「PG 回滚后必须在起 API 之前 bump `SystemHistory.historyId`」的机器依据。**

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

### 3.2 drop-in 配置

新建 `/etc/postgresql/16/main/conf.d/99-y7-pitr.conf`：

```
wal_level = replica
archive_mode = on
archive_timeout = 300
archive_command = 'F="/var/lib/postgresql/wal-archive/%f"; if [ -f "$F" ]; then /usr/bin/cmp -s "%p" "$F"; else /bin/cp "%p" "$F.tmp" && /bin/mv "$F.tmp" "$F"; fi'
```

`archive_mode` 只在重启后生效（`systemctl restart postgresql`，非 reload）。启用后立刻：

```bash
sudo -u postgres psql -tAc "SHOW archive_mode; SHOW archive_timeout;"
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
pg_basebackup -D "$PARTIAL" -Fp -X stream --dbname="$DSN"
```

- `-X stream` 保留；不用 `-z`；**不建永久复制槽，也不加 `--no-slot`**。PG 16 在 `-X stream` 下会自建一个备份结束即删除的**临时槽**；加 `--no-slot` 后 `wal_keep_size=0`（2026-11-30 实测）会让一次稍长的备份因 WAL 被回收而失败。
- **发布序**：先写 `~/backups/.base-<ts>.partial` → `backup_label` 解析出 **24 位段名** → `mv` 成 `~/backups/base-<ts>`。
- 解析规则只有一行：`START WAL LOCATION: … (file <24 hex>)`；对不上就 `die`，**不删任何 WAL、不猜段名**。
- **脚本开头删掉上次留下的 `.base-*.partial`**——失败的 plain 目录有一整份数据目录那么大，留着会每晚叠一份。
- 只在新备份发布成功之后把 `base-*` 收到 2 份（`.partial` 不算一份），再对**剩下最老那份**的起始段跑 `pg_archivecleanup`。
- **磁盘已超 85% 时直接 `die`，不删 WAL，也不删已完成的 `base-*`。`pg_archivecleanup` 失败只多留 WAL，不 `die`。**

**体积口径（v3 的「上限」撤回）**：`archive_timeout=300` 只保证**有提交时最迟 300 秒切出一段 16MB**；写得比这快，段会更密，**体积没有这个顶**。225KB 的库现在远低于这条线。磁盘真满时 `archive_command` 失败、`pg-archiver-failed` 会红。**空闲库长时间没有新段是正常的**，不用「最后归档时间」告警。

### 3.5 5 分钟 RPO 的操作定义

**逻辑损坏的 RPO ≤5 分钟只在三件事同时成立时有效**：

1. `archive_timeout=300`；
2. `archive_command` 正在成功（`failed_count` 窗口增量为 0）；
3. **恢复时磁盘上的当前段已经切出来并归档**（§3.7 第 2 步）。

**主机丢失仍然未设防。** 证据里两行都写。`requirement` 原文不改；新 evidence 正文不得出现「证据作废」四字。

### 3.6 备份角色 `flowweb_backup`

新建 `flowweb_backup`：`LOGIN`、`REPLICATION`、`pg_read_all_data`、`pg_monitor`。**口令只放在 `/home/ubuntu/.pgpass`（0600）。**

**应用角色 `flowweb` 不加 `REPLICATION`，也不加 `pg_monitor`。** `pg_dump`、`pg_basebackup`、巡检读 `pg_stat_archiver` 都走 `flowweb_backup`。

**连接参数放在环境变量里，不放进进程命令行**——`ps` 对所有用户可见命令行，环境变量只有本用户和 root 能读。**现有 `pg-dump-daily.sh:32-42` 把整段 URL 放进 `pg_dump` 参数，同批改掉。**

**不再从 `apps/api/.env` 的 `DATABASE_URL` 里取 `flowweb` 的连接串。** `pg-dump-daily.sh`、新的 base 脚本、巡检里的 psql 一律用 `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER=flowweb_backup`，口令只走 `.pgpass`。这也是为什么备份面不需要动应用角色的权限：`flowweb` 仍然 `rolreplication=false`、无 `pg_monitor`。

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
# 建角色（superuser）
sudo -u postgres psql -c "CREATE ROLE flowweb_backup LOGIN REPLICATION;"
sudo -u postgres psql -c "GRANT pg_read_all_data, pg_monitor TO flowweb_backup;"
# /home/ubuntu/.pgpass（0600）: 127.0.0.1:5432:*:flowweb_backup:<口令>
chmod 600 /home/ubuntu/.pgpass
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

**先决：协作 spool 不在 PG 数据目录里，也不随 PITR 回滚。** 它的绝对路径由 `ecosystem.config.cjs:34` 写死（`COLLAB_SPOOL_DIR=/home/ubuntu/flowweb-data/collab-spool`）——`restore.lock` 就在这个目录下。段头 `historyId` 与 `SystemHistory` 不一致时启动**整段隔离、零帧回放**（`collab-spool.service.ts:17/350-356`）。

**两道闸都必须接上，缺一不可：**

- **闸一（historyId）**：`startCollabAfterLease`（`collab.gateway.ts:945`）在拿到 `scope='primary'` 租约之后才跑 `recoverScan`，init 尾 `replayAll` 把 `walSeq > pgSeq` 的帧写回 PG。**段头与库里的 `historyId` 相同时，这些帧会被接受**——所以 bump 必须发生在 API 进程启动之前。
- **闸二（`restore.lock`）**：`collab.gateway.ts:968-970` 只在 `restoreLockPresent()` 为真时才求值时间戳栅栏；为真且段比 `epochStartedAt` 新 → `recoverySuspect` → `wal_recovery_blocked` **启动失败、零回放**。**忘了 bump 时，这一闸就是唯一的拦截面。** 文件由运维写入，代码只读不写不删（`collab-spool.service.ts:539-546`）。

**工序：**

1. **摘掉三条 cron，停 unit，并**证明**它没有被拉起。停稳后立刻写锁。**

   `deploy/flowweb-pm2.service` 的 `ExecStart` 是**前台** `pm2-runtime`，不是常驻 daemon——所以这条链只能走 `systemctl stop`；`TimeoutStopSec=150`（worker 排空），stop 会等到进程退出。`Restart=on-failure`+`RestartSec=5` 是失控面：杀掉 node 约 5 秒后 unit 会自己把 API 拉起来，那时 bump 还没做、段头与库里的 `historyId` 相同，`replayAll` 会把回滚的帧写回去。**「确认没有残留 node」挡不住这条路径。**

   **cron 必须先摘**：`pg_archivecleanup` 会在换数据目录期间删掉恢复还要用的 WAL。

   ```bash
   crontab -l > /home/ubuntu/backups/crontab.bak-$(date +%Y%m%d%H%M%S)   # 已有备份则复用
   crontab -r      # 摘掉三条（第 11 步装回）
   sudo systemctl stop flowweb-pm2
   # 立刻落第二闸（停稳即写，不等任何秒数）：
   printf 'y7 restore %s\n' "$(date -Is)" > /home/ubuntu/flowweb-data/collab-spool/restore.lock
   ```

   然后**两条同时满足才继续**，任一不满足就停在这里，不切 WAL、不换数据目录：

   ```bash
   systemctl is-active flowweb-pm2          # 必须是 inactive
   # 30 秒连续为空（覆盖 RestartSec=5）
   for i in $(seq 1 30); do
     pgrep -af 'dist/main.js|dist/main-worker.js' && { echo 'node 仍在'; exit 1; }
     sleep 1
   done
   echo 'no-node-30s'
   ```

   **锁的路径就是 `COLLAB_SPOOL_DIR` 本身**（`ecosystem.config.cjs:34` 写死 `/home/ubuntu/flowweb-data/collab-spool`），也就是 `restoreLockPresent()` 做 `stat(join(this.dir,'restore.lock'))` 的那个目录（`collab-spool.service.ts:543-546`）。**不在 owner 子目录里。**

2. **PG 仍能起来时**：用 postgres 用户 `SELECT pg_switch_wal();`，**等到新段出现在归档目录里**再继续。当前段还在 `pg_wal` 里、尚未归档时，只靠归档回放不到这段里的提交。
   **PG 已经起不来时**：把生产 `pg_wal` 里**尚未出现在归档目录**的段文件补进归档目录，再恢复。**不要为了这一步去建复制槽**（`wal_keep_size=0` 实测）。
3. 恢复目标时间用**探针行或事故前的 `timestamptz`**，带时区偏移（不用无时区本地时间字符串）。**若用探针行，目标时间要取探针提交之后的下一次 `clock_timestamp()`**——见 §3.8 的时序说明。
4. **在临时目录完成 PITR 或逻辑恢复并核对之后，再停生产 PostgreSQL。** 把 `/var/lib/postgresql/16/main` 改名为 `main.pre-restore-<ts>`——这是本次事故的回退副本，**先留着**。
5. 核对过的数据目录换成新的 `main`，`chown postgres:postgres`。**换上去之前删掉 `recovery.signal`，并去掉 `postgresql.auto.conf` 里的 `restore_command` 和 `recovery_target_*`。** Debian 的正式配置在 `/etc/postgresql`，但 `postgresql.auto.conf` 和 `recovery.signal` **跟着数据目录走**，留下来的话生产库会再次进入恢复。
6. 启动 PostgreSQL，确认 `SHOW data_directory` 仍是 `/var/lib/postgresql/16/main`。
7. **对这个端口跑一段会自己打回事务的 DO 块。** 不靠操作者看 `RETURNING` 再决定要不要 `COMMIT`——异常即回滚，锁保持，unit 保持停止。

```bash
# 连接参数用 PGHOST/PGPORT/PGDATABASE/PGUSER，口令走 .pgpass
# TARGET：演练=临时实例端口；生产事故=5432 且 SHOW data_directory 已是换上去的那份
PGHOST=127.0.0.1 PGPORT=<TARGET> PGDATABASE=flowweb PGUSER=flowweb_backup \
psql -v ON_ERROR_STOP=1 <<'SQL'
SELECT inet_server_port() AS target_port;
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

   **`CollabLease` 行可以不存在——缺行是成功。** `attemptAcquire` 先 `INSERT … ON CONFLICT (scope) DO NOTHING` 再抢（`collab-lease.service.ts:147-149`），缺行会被它自愈。**行还在且 `owner` 非空才是失败。** `epoch` 列保留，继续单调增加。

   **为什么租约行必须一起清**：换上去的数据目录带着**目标时刻**的 `CollabLease` 行。`attemptAcquire` 的 CAS（`collab-lease.service.ts:162`）只在 `owner IS NULL`、`owner` 是自己、或 `expiresAt < now()` 时才能拿走 primary。恢复出来的行若 `expiresAt` 还在墙钟未来，新进程会一直 `ready=lease-*`。**「等 15 秒让租约过期」只属于「库还没换、放弃恢复、重新 `systemctl start`」那一条**——换上去的行不继承它；**成功路径以这段 SQL 清租约为准**。

   **这一 bump 会隔离哪一小段帧**：目标时刻之前**已经 fsync、但还没刷进 PG** 的 spool 帧。产品上这段的上限就是 `maxDebounce=ceil(2000×1.5)=3000ms`（`collab-server.factory.ts:14-22/38-39`；runbook `:334` 的 SIGKILL 丢数据窗契约值）。**实现时按整段隔离做，不做按时间挑帧回放。** 不一致的段由 `adoptSilentForeignSegments` 排除（`collab-spool.service.ts:771-775`：`bad-header`/`history-mismatch`/`violation`/`truncate-failed`/`unproven-tail` 不收养，并写 `.quarantine` sidecar）；**不使用 `--adopt-wal`，spool 目录留在原地，不删段。**

8. **DO 块提交成功之后删 `restore.lock`。** 此时 `historyId` 已换代，旧段走隔离，服务可以起来；锁还留着又忘了 bump，启动会失败——这是想要的结果。

   ```bash
   rm /home/ubuntu/flowweb-data/collab-spool/restore.lock
   ```

9. **只读比对迁移叶子，禁止 `./deploy.sh full` 与 `./deploy.sh api`。**

   **为什么禁**：`cutover_api` 在重启之前跑 `npx prisma migrate deploy`（`deploy.sh:148`），随后 `pm2 startOrReload`（`deploy.sh:163-165`）。unit 的 `ExecStart` 是前台 `pm2-runtime` —— `systemctl stop` 之后这条 pm2 命令会另起一个**不归 unit 管**的进程。此时第 7 步已换 `historyId`、第 8 步已删锁，但**队列还在**：worker 会把事故 job 写进新代，段头栅栏不再隔离它们。**按你指出的，第 9 步会先把刚倒回去的迁移重新打上，并在清队列之前把 API 拉起来。**

   **`assertSchemaGenerationDiscipline` 也兜不住**：它只拒绝「`schemaVersion` 高于代码」和「`schemaVersion` 不同且 `generation = 0`」（`canvas-doc-update.repository.ts:1435-1446`）。**`generation > 0` 而库里缺列时断言放行，后面才写错表。**

   做法：

   - 在恢复出来的库上只读查 `_prisma_migrations` **最新一条 `finished_at` 非空的 `migration_name`**；
   - 与**即将运行的** `apps/api/prisma/migrations` 目录按**文件夹名排序的最后一项**比较；
   - **相等 ⇒ 什么都不部署**，直接跳到第 10 步；
   - **不相等 ⇒ 只从本地那个修订上传产物**，新增 `./deploy.sh api --bits-only --migration-head <这一项>`：复用现有上传段（`deploy_api` 的 dist/src/prisma/scripts 上传 + 条件 install），**在 `cutover_api` 之前返回**。**不跑 migrate、不调用 pm2、不 `systemctl start`。现有 pm2 调用行不动。**
   - 上传之后**在服务器上再比一次叶子名**；不一致就**保持 unit 停止**，`restore.lock` 按第 8 步的结果处理（已删则保持已删，但不要 start；未删则保持）。

   ```bash
   # 恢复库的叶子（只读）
   PGHOST=127.0.0.1 PGPORT=5432 PGDATABASE=flowweb PGUSER=flowweb_backup psql -tAc \
     "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1"
   # 即将运行的发布物叶子（本地仓）
   ls -1 apps/api/prisma/migrations | grep -v migration_lock | sort | tail -1
   ```

   **服务器 `/home/ubuntu/flowweb` 没有 `.git`**（2026-11-30 实测）——切发布物只能本地用该修订 `--bits-only` 上传，不能 `git checkout`。**不要把迁移笔数写死**，只比叶子名。

10. **清掉 `REDIS_URL` 指向的库里的 `bull:*`，扫到空为止，再启动 unit。**

    PITR 只倒 PG；worker 的画布写入不走 spool 回放，走 `CollabWritePort.withDoc`（`collab-write.port.ts:40`）进 API 上正在服务的 Hocuspocus 文档，并记成新 `historyId` 下的新帧。队列里若还留着目标时刻之后的 job，worker 一起来就会把那次事故重新写进刚恢复的库。`intent-reconcile` 的权威是**恢复后的 PG 行**，不是 Redis 里的 job 状态。

    **不能一边 SCAN 一边 DEL**——哈希表扩容时会漏键。unit 已停、没有新写入，所以循环到 `SCAN MATCH bull:*` **结果为空**为止。

    **不要按 `queue.constants.ts` 点名删**：`worker.module.ts` 里还有 `team-recharge-close-expired`，`execution-daemon.module.ts` 里还有 `subscription-expire` 与 `subscription-grant-credit`。前缀 `bull` 是 `worker.module.ts:141` 写死的——**按前缀清才覆盖得全**。

    **禁止 `FLUSHDB`**：同一 URL 上还有认证用的键。

    ```bash
    # 库号从 apps/api/.env 的 REDIS_URL 解析，缺省 /0
    REDIS_URL=$(grep -m1 '^REDIS_URL=' /home/ubuntu/flowweb/apps/api/.env | cut -d= -f2- | tr -d '"')
    RDB=$(printf '%s' "${REDIS_URL:-redis://localhost:6379/0}" | sed -E 's#.*/([0-9]+)$#\1#'); RDB=${RDB:-0}
    # 有口令时放 REDISCLI_AUTH，不放进命令行
    export REDISCLI_AUTH="$(printf '%s' "$REDIS_URL" | sed -En 's#redis://[^:]*:([^@]*)@.*#\1#p')"
    while :; do
      n=$(redis-cli -n "$RDB" --scan --pattern 'bull:*' | head -200 | tee /tmp/y7-bull-del.txt | wc -l)
      [ "$n" -eq 0 ] && break
      xargs -r -n 200 redis-cli -n "$RDB" del < /tmp/y7-bull-del.txt > /dev/null
    done
    redis-cli -n "$RDB" --scan --pattern 'bull:*' | wc -l   # 断言 0
    rm -f /tmp/y7-bull-del.txt
    ```

    `repeatable`（订阅两条、`temp-cleanup`）在 `onModuleInit` 重建（`subscription-scheduler.service.ts:12-29`、`temp-cleanup.scheduler.service.ts:13-22`），清掉只丢被打断的一次窗口。**清完不重投。**

    ```bash
    sudo systemctl start flowweb-pm2
    ```

11. **装回三条 cron。** 等 `/api/ready` 为 ready、`CollabLease` 的 `scope='primary'` 的 `owner` 是新进程之后，再 `crontab /home/ubuntu/backups/crontab.bak-<ts>`。**不手工重投任何 job。**
12. **MinIO 不随 PG 回滚。** 同盘上的误删和覆盖按对象键查版本；整盘丢失与 PG 同一条，本批登记为未设防。**本批不加自动回滚对象的步骤。**

**两条路径的选择**：**优先走 PITR**。`pg_restore -c --if-exists` 只用于**目标时间已经早于两份 base 所覆盖的 WAL**。**逻辑恢复要保留 dump 里的属主**（这样表仍归 `flowweb`）；`--no-owner --no-acl` **只用于丢弃的演练库**。

**客户端侧（已有裁定路径，本批不改协议）**：`handleClientOutdatedRecovery`（`apps/web/src/stores/canvasCollabRuntime.ts:983`）的行为就是——**旧 `historyId` 被关成 4406，先清本地 `h`**（`knownHistoryId = null` + `localStorage.removeItem('collab:history-id')`）；**本地有未确认编辑则 `hold===true` 并留下库**（`holdLocalDbIfDirty('client-outdated')` 返回真则跳过 purge）；**没有差分才删掉该画布的 IndexedDB**（`purgePidDbFamily`），然后 `handleVersionTerminal` 强刷，刷新后从恢复后的库装载。runbook 写明一句即可。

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
5. 临时实例：目录结构 `/tmp/y7-pitr-drill-<ts>/conf/postgresql.conf` + 同级 `data/`；`pg_ctl` 用 `-c config_file=...` 指向它。数据目录从某份 `base-*` 复制；**删 `postmaster.pid`，保留 `backup_label`**（实例自己消费掉它）。
6. **数据目录里必须有 `recovery.signal`。** PG 12 起没有这个文件就只做 backup 一致性恢复：用 base 里自带的 WAL 走到备份结束点就对外服务，`restore_command` 和目标时间都不会生效，**备份之后插入的探针行会不在**。
7. 配置项（逐条）：

```
data_directory = '/tmp/y7-pitr-drill-<ts>/data'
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

8. **不 include `/etc/postgresql`**——Debian 上「配置不随数据目录走、`data_directory` 指回生产」这三个坑。
9. `chown -R postgres:postgres` 后 `pg_ctl` 启动。
10. 断言两件事：**在 55432 上能读到探针行**；**生产 `SHOW data_directory` 仍是 `/var/lib/postgresql/16/main`**。
11. 演练**不断开生产、不 bump 生产库的 `historyId`、不把临时目录换回生产**。
12. `pg_ctl stop` → `rm -rf` 临时目录 → `DROP` 生产库上的探针表。

**dump 轨（55433，在 PITR 实例停掉之后另起一份库）**：

1. **`initdb` 一个空集群**，编码和 `lc_collate` 从生产抄（实测 `UTF8` / `en_US.UTF-8` / `en_US.UTF-8`）；
2. `pg_ctl` 监听 `127.0.0.1:55433`，socket 放 `/tmp`；
3. **自己建角色**：`CREATE ROLE flowweb LOGIN PASSWORD '<apps/api/.env 里的当前口令>'`——单库 dump 里**没有角色口令**，不建角色 `pg_restore` 会因属主缺失失败；
4. `createdb`，再 `pg_restore` **保留属主**；
5. 断言这些对象在，且 `SystemHistory.historyId` 非空：**`CanvasProject`、`CanvasDoc`、`CanvasDocSnapshot`、`CanvasDocUpdate`、`CollabLease`、`SystemHistory`**。网关没有 `SystemHistory` 单行会拒绝服务。**不要把迁移笔数写死。**
6. `dropdb` → 停实例 → 删目录。

**逻辑恢复（真事故时的第二档）**：临时集群同样要自己建 `flowweb` 角色并用当前口令，再 `pg_restore` **保留属主**；`--no-owner --no-acl` **只用于丢掉的演练库**。

### 3.9 PostgreSQL 重启的连带影响

重启会让租约心跳停几秒（TTL 10 秒量级）。重启后离开窗口之前确认：`http://127.0.0.1:3000/api/ready` 为 ready；`CollabLease` 的 `scope=primary` 仍被持有。

### 3.10 RPO 表（两行，不得合并）

| 场景 | RPO | 依据 |
|---|---|---|
| 逻辑损坏（误删数据、坏迁移、误 DROP） | **≤5min** | §3.5 三条件同时成立 |
| **主机丢失 / 整盘丢失** | **未设防**（除非云盘快照已开） | WAL 与 dump 同机同盘 |

**不把 WAL 拷到同机 MinIO**——那不是异地。主机丢失面=腾讯云磁盘快照；登记快照策略**是否已开**。

### 3.11 restore-drill 两层

服务器这次只证明**基础设施双轨**（PITR + dump）；`historyId` bump、旧段 quarantine、忘 bump 的时间戳栅栏，**引用仍然有效的本地 T31（commit `3ac21213`）**。证据写两层；**事故步骤里的 `historyId` bump 写在权威文档里，演练不在生产库上执行**。`requirement` 原文不改。

### 3.12 Debian 布局三坑

1. `conf.d` 的 include 在 `/etc/postgresql/16/main/`，不在数据目录；
2. `data_directory` 会指回生产；
3. 配置在 `/etc` 下不随数据目录走——但 **`postgresql.auto.conf` 与 `recovery.signal` 跟着数据目录走**。

`pitr-template.conf:6` 版本注 16.14 改 **16.15**。

---

## §4 巡检三条 finding

### 4.1 状态复用现有文件

`failed_count` 单调增加。增量存在 `.data/collab-health-last.json` 的 `counters` 里（`:76/449/492`），首跑 `insufficient-samples`，计数回落重基线。**键名 `pg_stat_archiver.failed_count`，不另建状态文件。**

### 4.2 三条判定

| 检查 | 红条件 |
|---|---|
| `pg-archiver-failed` | 窗口增量 > 0，记 P1；计数回落只重基线 |
| `backup-age` | 没有 `daily-*.dump`，或最新一份 mtime 超过 26 小时，记 P1 |
| `base-backup-age` | 没有 `base-*`，或最新一份超过 26 小时，记 P1 |

- `psql` 不存在、DSN 失败、权限失败 → 都记 `backup-observability-unavailable` **P1**。
- **空闲库很久没有新归档段是正常的**，不用「最后归档时间」告警。
- 没有 `base-backup-age` 时，dump 每天成功而 base 连续失败，巡检仍绿，WAL 会涨到撑满磁盘。26 小时告警远早于撑满。

### 4.3 实现纪律

- `psql` 用 `execFileSync` **参数数组**（DSN 走环境变量，§3.6）。
- 评估函数保持**纯函数**，测试注入归档计数和文件 mtime。
- 目录固定 `/home/ubuntu/backups`，与 dump 脚本默认值相同。
- `/usr/bin/psql` 只在服务器 cron 里出现；`pnpm verify` 不跑真实数据库。

### 4.4 既有测试的处理（**v3 方向反了，此处纠正**）

`check-collab-health.test.mjs` 有 41 个用例、**3 处 `deepEqual(findings, [])`（`:266/416/426`）**。

**这三处保持为「结果就是空」**——测试夹具提供**归档增量 0** 和**未过期的备份时间**（`daily-*`/`base-*` 的 mtime 都在 26h 内）。**把这三键过滤掉再比较，会把健康路径的回归藏起来。**

---

## §5 内存上限与 nice（Y7-4）

### 5.1 `MemoryMax=2200M`：稳态口径

**v2 错在哪**：`1024+1024+77` 把两个 `max_memory_restart` 当稳态预算相加，与 `ecosystem.config.cjs:3-5` 写死的口径**相反**。`check-ecosystem.mjs:144` 还有 `rss <= 1900*MiB` 的物理粗线，也不能抬到 2200。

**这台机器上的正确口径（三句，直接写进总目录「容量预算」）**：

1. **稳态仍是 T32 实测**：api p95 约 230MB、worker 树 p95 约 197MB、pm2-runtime 77MB。
2. **一次 4K ffmpeg 峰值 1411MB**，加稳态合计约 **1915MB**，**低于 2200M**。旧值 1150M 会在机器还有空闲时杀掉这次 ffmpeg——**这是改数字的理由**。
3. **两个 Node 进程同时顶到 1G，再叠加 ffmpeg，cgroup 仍会杀掉 RSS 最大的那个，再由 pm2 拉起**。这是**第二层**，不是稳态预算。

`cgroup 2200MB` 加上测过的非 Node 占用，仍低于这台 3659MB。

**数值**：`MemoryMax=2200M`（2306867200），`MemorySwapMax=128M` 不动。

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
  其他合法档且有违规             ⇒ { verdict:'red-honest', blocking:false }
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
- **`main()` 测试用夹具钉退出码**：有违规且 `dev-test` → 0；有违规且 `production` → 1；无违规且 `production` → 0。
- **不要把「今天这六份 manifest 是红的」写进永久测试。**
- V6 的现场干跑仍期望 production 档 `check-gate-evidence` 为红。

---

## §7 总目录销账（Y7-6）

| 原项 | 收口 |
|---|---|
| 多实例、nginx sticky | **关闭**。触发线仍是 `RSS>600MiB 持续 15 分钟`、`loadedDocs>40`、`部署窗不可接受` |
| nginx `read_timeout` | **已完成**。仓内和线上都是 300s；本批只把 `nginx -T` 落档 |
| `COLLAB_*` zod | **已完成**（`env.ts:149-219`） |
| 密钥清单 | **已完成**。单点 `apps/api/.env`，不另写清单 |
| 指标与 health | 不建新告警系统。cron 加回，加三条 finding（§4） |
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
| 三条 cron | 安装前 `crontab -l > ~/backups/crontab.bak-<ts>`；回滚=`crontab ~/backups/crontab.bak-<ts>` |
| unit `MemoryMax` | `scp` 回旧 unit + `daemon-reload` + `restart`；旧值 1150M 在 git 历史 |
| charter JSON | `git revert` |
| **数据目录（事故）** | `main.pre-restore-<ts>` 改名回 `main`，见 §8.1 第 4 步行 |
| **事故工序做到一半** | 见 §8.1——**分五个可辨识落定点**，每点有独立的可逆动作 |
| **演练失败** | **不构成回滚**：对应 charter 项保持 `pending` |

### 8.1 事故工序的中途回滚点（写在权威文档里，不只写在这里）

事故工序是**单向的**，但每个落定点之后都有明确的可逆动作。写进 `full-stack-backup.md` 的目的是：真出事时操作者不需要回来翻 spec。

| 已执行到 | 已发生的副作用 | 回滚动作 |
|---|---|---|
| 工序第 1 步已摘 cron、`systemctl stop`、写 `restore.lock`，**库未动** | 服务停；cron 已摘；spool 有锁文件 | `rm restore.lock` + `systemctl start flowweb-pm2` + `crontab crontab.bak-<ts>`。库没动，段头与库仍一致，安全 |
| 工序第 2 步的 `pg_switch_wal`（或补 WAL）已完成，**未换数据目录** | 多了一段归档 | 无需回滚（多一段归档无害）。按需删锁 + `systemctl start flowweb-pm2` + 装回 cron |
| 工序第 4 步的 `main` 改名已完成，**新目录未就位或 PG 未起** | 生产数据目录名变了 | `mv main.pre-restore-<ts> main` + `chown postgres:postgres` + `systemctl start postgresql`；**删 `restore.lock` 前先确认库是原库**（原库意味着 `historyId` 未换，锁必须清掉，否则启动会 fail-closed） |
| 工序第 7 步的 DO 块已提交，**unit 未起** | `historyId` 已换代；租约行已清 | **不可逆**。旧 spool 段已判定为旧代，只能向前。此时照样删锁 + `systemctl start flowweb-pm2`；**不要试图改回 `historyId`**（那会让旧段重新可被收养） |
| 工序第 9 步已用 `--bits-only` 覆盖了发布物，**unit 未起** | 服务器上的 dist/prisma/scripts 已是新一份 | **把上一份 `dist.prev` 按现有回滚方式移回**（`rm -rf dist.next && mv dist dist.next && mv dist.prev dist`，`packages/shared` 同款）；**不执行 `rollback_api` 里的 `pm2 startOrReload`**。bump 之后同样不改回旧 `historyId` |
| 工序第 10 步的 `redis-cli … del` 已执行，**`systemctl start` 未执行** | 队列为空 | 不可逆但无害：repeatable 在 `onModuleInit` 重建；被清掉的一次性 job 由 `verifyActive` 按 PG 行收敛 |

**红线**：bump 提交之后不要「回滚到旧 `historyId`」、不要「把旧 spool 段放回去」。这两件都会把已回滚的帧重新变成可回放。

---

## §9 验收（出口判据）

| # | 判据 | 红相（今天） |
|---|---|---|
| V1 | `crontab -l` 是**三行**，且 `.data` 已存在 | `no crontab`；`.data` 不存在 |
| V2 | `archive_mode=on`、`archive_timeout=5min`、归档目录有段、一份**普通格式** `base-*`、`backup_label` 能解析、`pg_archivecleanup` 按最老 base 跑过、`flowweb_backup` 四项权限齐（LOGIN/REPLICATION/pg_read_all_data/pg_monitor）、`pg_basebackup` 与 `pg_stat_archiver` 两个探针都成功过、**`flowweb` 角色仍是 `rolreplication=false` 且无 `pg_monitor`** | `archive_mode=off`、`archive_timeout=0`、无 base、无角色、无 `.pgpass` |
| V3 | 临时实例 `data_directory` 在 `/tmp/y7-pitr-drill-<ts>/data`、**有 `recovery.signal`**、生产 `SHOW data_directory` 不变、目标时间带时区、**探针插在 base 之后**且演练前 `pg_switch_wal` 切出的段**已在归档目录**、**dump 轨用 `initdb` 空集群 + 断言六对象（含 `SystemHistory` 且 `historyId` 非空）** | 无装置 |
| V4 | 四项 `pending`→`passed`；evidence **不含「证据作废」四字**；`restore-drill` 写两层；日期晚于 2026-11-14；引用 `gate-evidence/` 路径 | 四项 pending + 作废前缀 |
| V5 | `systemctl show flowweb-pm2 -p MemoryMax` = `2306867200`；`ecosystem.config.cjs` 无 `nice`；`check-ecosystem` 有「两 app 无 nice」反向断言；runbook 不再写禁删；`pnpm verify` 绿 | 1205862400 + `nice` 五处 + runbook 禁删句 |
| V6 | `trafficTier` 仍 `dev-test`；production 干跑 `decideCharter` 四项判 `pass`；production 干跑 `check-gate-evidence` 仍红（**预期**） | — |
| V7 | **首份 dump 和 base 都在盘之后，跑第二轮巡检，不得再出现 `backup-age`、`base-backup-age`、`pg-archiver-failed`**（第一轮是 `insufficient-samples` 基线；其他计数器的 insuff 仍可出现） | 三条 finding 存在但无数据 |
| V8 | `pnpm verify` 全绿，工作树干净 | — |
| V9 | **事故工序的判据在权威文档与 runbook 里都能逐条对上代码**：①摘三条 cron、`systemctl is-active`=inactive 且 `pgrep` **连续 30 秒**为空（`flowweb-pm2.service:31-32`）②`restore.lock` 写在 `COLLAB_SPOOL_DIR` 本身（`collab-spool.service.ts:543`；`collab.gateway.ts:970`）③bump 与清租约是**自带异常回滚的 DO 块**，缺行算成功、`owner` 非空算失败 ④**只读比对迁移叶子**，需要时只走新增的 `--bits-only`（禁 `deploy.sh full/api`，因 `deploy.sh:148` 的 migrate 在 `:163` pm2 之前）⑤**扫到空**的 `bull:*` 清理，`REDISCLI_AUTH`、禁 `FLUSHDB`、禁按名单点删 ⑥客户端 `handleClientOutdatedRecovery` 三档一句 | 文档仍只写「停 pm2 等 15 秒 → 起 pm2」，或仍写 `deploy.sh full` 对齐 |

---

## §10 探针与失败分支

| 守卫 | 探针 | 失败分支 |
|---|---|---|
| `archive_command` 不一致 | §3.3 五步（当前段名 → postgres 预放坏文件 → switch → failed_count+1 → 移走 → 正确段替换且不再增） | ①目录不存在→PG 重试并记失败；②磁盘满→`cp` 失败→同；③可达（`failed_count`） |
| `recovery.signal` | 删掉它再起临时实例，观察探针行不在（证伪） | ①缺失→只做 backup 一致性恢复；②存在→按 target 恢复；③可达（探针行有无） |
| **备份时序（探针在 base 之后）** | 演练前先查 `pg_walfile_name`/归档目录有那段再做；反向：用插在 base 之前的行做 target → 断言读不到 | ①时序不对→演练恒假绿；②按 §3.8 第 4 步轮询文件在盘；③可达 |
| **target 取提交后下一拍** | 用插入语句里的 `clock_timestamp()` 做 target → 断言读不到探针行；改用提交后那一拍 + `recovery_target_inclusive=on` → 能读到 | ①用插入时刻→恢复停在提交前；②`inclusive` 缺省 off 时边界同秒亦可能漏；③可达（探针行有无） |
| `backup_label` 解析 | 对 `base-*` 取 `START WAL LOCATION`，打印 24 hex | ①缺失→`die`（不猜段名、不删 WAL）；②解析失败→`die`；③可达 |
| `pg_archivecleanup` | 对最老 base 起始段跑一次 | ①段不存在→只留多余 WAL，不 die；②权限不足→同；③可达 |
| **systemd 拉起** | `systemctl is-active`=inactive **且** `pgrep` 连续 30 秒为空（`Restart=on-failure`+`RestartSec=5` 面已证伪）；演练只在生产 unit 上做这一段：停→30 秒空→写锁→删锁→起 | ①只 `kill`→5s 后 unit 拉起→写回；②`stop` 后仍拉起→unit 未接管（查 `pm2 list` 残留）；③可达 |
| **`restore.lock` 第二闸** | 在生产 spool 目录写 marker、不 bump、起 unit → 断言 `wal_recovery_blocked` 且 `/api/ready` 非 ready；删 marker+bump 后恢复 | ①marker 不在→时间戳栅栏零求值（忘 bump 无拦截）；②代码只读→本批不改读面；③可达（`recoverySuspect` 计数） |
| **bump DO 块** | 在**临时实例**（`target_port` ≠ 5432）跑整段 DO：正常提交；再造零行（改 `WHERE id = 2`）断言 `RAISE EXCEPTION` 回滚且 `historyId` 未变 | ①零行→异常回滚，锁保持、unit 停；②`owner` 非空→第二处 `RAISE`；③可达（`SELECT historyId` 前后比对） |
| **租约清行** | PITR 演练副本上把 `expiresAt` 置未来、`owner` 置非空 → 跑 DO 后断言行 `owner IS NULL`；再起进程断言 ready | ①不清→新进程永远拿不到 primary；②不清但等 TTL→白等且依赖墙钟；③可达（`/api/ready` 的 `lease` 字段） |
| **BullMQ 残留** | 按前缀循环 `SCAN`+`DEL` 到空；反向：先塞 300 个 `bull:` 键断言一遍 `SCAN|DEL` 后仍非空（复现漏键），循环版断言 0 | ①单遍 `SCAN|DEL`→扩容漏键；②`FLUSHDB`→会清掉认证键（禁）；③可达（`--scan --pattern 'bull:*' \| wc -l`） |
| **发布物对齐** | 恢复库 `_prisma_migrations` 叶子 vs `apps/api/prisma/migrations` 排序末项；反向：故意造不一致 → 断言只 `--bits-only` 上传、`pm2` 未被调用、unit 仍 inactive | ①跑 `deploy.sh api`→migrate 重打+pm2 另起→写回；②`generation>0` 缺列时 `assertSchemaGenerationDiscipline` 放行；③可达（unit 状态 + `_prisma_migrations` 行数） |
| `decideGateEvidence` | 纯函数四输入 + `main()` 夹具三档退出码 | ①manifest 不可读→violations 非空；②非法 tier→fail-closed；③可达 |
| `backup-age`/`base-backup-age` | 改 mtime 超 26h → P1；夹具给未过期 mtime → 无 finding | ①`psql` 缺失→observability P1；②目录缺→P1；③可达 |
| `pg-archiver-failed` | 注入 1→2 → P1；注入 2→1 → 只重基线 | ①DSN 失败→observability P1；②权限失败→同；③可达 |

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
| `scripts/check-ecosystem.test.mjs` | 删 `:109-113`；改 `:3`/`:17`；新增反向断言用例 | 自身 |
| `deploy/flowweb-pm2.service` | `MemoryMax` 2200M + `:13-14` + `:19` | runbook 文本 |
| `deploy/postgres/pitr-template.conf` | `:18` 新命令、`archive_timeout`、`:22-23` 裁决、`:6` 16.15 | 无门禁 |
| `scripts/pg-dump-daily.sh` | DSN 走环境变量，不进命令行 | 自身 |
| `scripts/check-collab-health.mjs` | 三条 finding + `execFileSync` psql | `check-collab-health.test.mjs` |
| `scripts/check-collab-health.test.mjs` | **三处空断言保持为空**，夹具补「增量 0 + 未过期 mtime」；新增三键注入用例 | 自身 |
| `scripts/lib/gate-decision.mjs` | 新增 `decideGateEvidence` | `check-gate-evidence.mjs` + 新测试 |
| `scripts/check-gate-evidence.mjs` | `main()` 按档退出码 | `deploy.sh:86` 后新行 |
| `deploy.sh` | 插一行 gate-evidence；**新增 `--bits-only --migration-head <name>` 旗标**：复用 `deploy_api` 的上传段（dist/src/prisma/scripts/manifests + 条件 install），**在 `cutover_api` 之前返回**——不 migrate、不 pm2、不 `systemctl`。**现有 pm2 调用行不动** | 自身（事故工序第 9 步） |
| `scripts/production-charter.json` | 四项 status + evidence 整段换新 | `decideCharter`、`deploy-guard.test.mjs:136` |
| **`docs/superpowers/full-stack-backup.md`** | **§3.3/§3.4/§5.1/§5.2 按 §3.7 全文替换**（含 12 步事故工序、`restore.lock`、单事务 bump、清 BullMQ、发布物对齐）；§4 按 §7/H 收口 | doc-gate canonical |
| 总目录 `:158` | Y7 行整行改写 | doc-gate canonical |
| `docs/superpowers/collab-ops-runbook.md` | §1.1/§5/§6/§9.2/§12/§13/§15 + **§事故恢复顺序（12 步全文）** + 客户端 4406/hold 一句 + `restore.lock` 处置口径 | doc-gate canonical |

**只读引用、本批不改**：`apps/api/src/modules/collab/*`（`restore.lock` 只读面、`recoverScan`/`replayAll`、租约 CAS）、`deploy/flowweb-pm2.service:31-32` 的 `Restart=on-failure`、`queue.constants.ts` 队列名、`ecosystem.config.cjs:34` 的 `COLLAB_SPOOL_DIR`。**事故工序只消费它们，不改协议、不加垫片。**

### 11.3 新增文件

| 文件 | 用途 |
|---|---|
| `scripts/pg-basebackup-daily.sh` | `pg_basebackup -Fp -X stream` + `.partial` 发布 + 保留 2 份 + `pg_archivecleanup` + 开头清 `.partial` + >85% die |
| `deploy/postgres/99-y7-pitr.conf` | drop-in 模板（仓内留档） |
| `gate-evidence/y7-pitr-server-window.txt` | `pitr`/`pg-sync-commit`/`restore-drill` 证据 |
| `gate-evidence/y7-minio-versioning-probe.txt` | `minio-versioning` 证据 |

### 11.4 文件退役

`deploy/postgres/pitr-template.conf` 内容并入 `deploy/postgres/99-y7-pitr.conf` 后删除；按 doc-gate 规则处置（plan 阶段定 `dead-symbols.json` 或历史注记）。

---

## §12 档位与改档前置

`trafficTier` **本批维持 `dev-test`**。改回 `production` 的四项前置，齐了再单独改档：

1. 本批出口（§9 V1-V9 全绿）；
2. T34 六份 manifest 重认证（G）；
3. A3 SETTLED 槽位那份资金 spec 落地（D）；
4. 云盘快照策略有明确「开」或「未开」的记录（§3.10）。

---

## §13 非目标

客户端 hold 协议、gate-collab 六例、六份 manifest 重认证、复制槽、异地归档、把 `MemoryMax` 写成稳态预算、多实例、pm2 方案 B、A3 SETTLED、`MIN_TOTAL`、微信支付 IP 白名单、E33 客户端 doc 重建、表膨胀监控、独立密钥清单。

---

## §14 服务器窗口顺序

1. **仓库先落地**：失败测试、脚本、drop-in 模板、巡检、`decideGateEvidence`、`deploy.sh` 的一行门禁 + **`--bits-only --migration-head` 旗标**、`nice` 删除、`pg-dump-daily.sh` 改环境变量、**`full-stack-backup.md` 十二步事故工序与 runbook 同段改写**。charter 仍 `pending`。
2. `mkdir -p .data`；建 `walarchive` 组与归档目录，通过 postgres 写入探针。
3. 建 `flowweb_backup` + `.pgpass`(0600，库名 `*`)；`pg_basebackup` 探针与 `pg_stat_archiver` 探针；普通连接探针失败才补 `host flowweb flowweb_backup …` 一行并 reload；**确认 `flowweb` 角色权限未被扩**。
4. 备份现有配置；放 `99-y7-pitr.conf`；重启 PostgreSQL；`SHOW`；`pg_switch_wal` 看到新段；做完 §3.3 不一致探针（**坏文件用 postgres 预放**）并清掉坏文件；确认 `/api/ready` 与 `CollabLease`。
5. 手工跑一份非空 `daily-*.dump` 和一份 `base-*`，再装三条 cron。
6. PITR 演练：**先插探针 → 取提交后下一拍的 `clock_timestamp()` 做 target（`recovery_target_inclusive=on`）→ `pg_switch_wal` → 等段进归档 → 再起 55432 临时实例（带 `recovery.signal`）**；再 dump 演练（55433，`initdb` 空集群 + **自建 `flowweb` 角色** + 保留属主）。生产 `data_directory` 不变。删临时目录，`DROP` 探针表。
7. `flowai` 只跑 `mc version info`。三态在 `flowai-versioning-probe`，做完删桶。证据写两句（版本化覆盖同盘误删与覆盖；主机丢失未设防，与云盘快照同一条，快照开或未开都写明）。
8. 更新四项 charter：evidence **整段换新**，引用 `gate-evidence/y7-*.txt` 与 `server-window-2026-11-11.txt`，正文不出现「证据作废」；`trafficTier` 仍 `dev-test`。
9. 最后改 unit 到 2200M 并重启 `flowweb-pm2`。再确认 ready。
10. **事故工序实弹预演**，分两段记，因为两段的取证面不同：
    - **生产 unit 上只做第 1 步的停止段**：摘 cron → `systemctl stop flowweb-pm2` → `systemctl is-active` 为 inactive 且 `pgrep` **连续 30 秒**为空 → 写 `restore.lock` → 删锁 → `systemctl start` → ready → 装回 cron。这证明的是 `Restart=on-failure` 不会把进程拉起来。
    - **`/tmp` 演练副本上做其余**：第 7 步 DO 块（`target_port` ≠ 5432，是临时实例端口）+ 第 8 步删锁 + 第 10 步 `bull:*` 扫到空 + 第 11 步 ready。**不 bump 生产、不换生产目录、不 `--bits-only` 覆盖生产产物。**

> **注意**：第 10 步的演练就是 V9 的取证面。它证明的是**工序能跑通、命令形态与代码锚对得上**，不是「生产恢复成功」。`bull:*` 的删除**会作用于服务器 Redis**——这台机器是 `dev-test` 且没有用户数据，删的是**已停止 unit** 的队列，不是一份可以随便重放的副本；演练块里要写明这一点。真正事故时仍以 §3.7 为准。

---

## §15 门禁载体与观测面

### 15.1 RPO / RTO

| 场景 | 本批前 | 本批后 | 依据 |
|---|---|---|---|
| 逻辑损坏 | **无自动备份** | RPO **≤5min**（§3.5 三条件）；RTO ≤30min（演练实测） | §2、§3 |
| 主机丢失 | 未设防 | **仍未设防** | §3.10 |
| MinIO 对象 | 版本化已开 | 同；主机丢失与 PG 共用云盘快照一条 | §3.10、H |
| 站点可用性 | 未测 | 本批不测 | — |

### 15.2 新增观测面

| 观测 | 载体 | 判据 |
|---|---|---|
| `pg_stat_archiver.failed_count` 窗口增量 | `check-collab-health.mjs` | >0 ⇒ P1 |
| 最新 `daily-*.dump` 年龄 | 同上 | >26h 或无 ⇒ P1 |
| 最新 `base-*` 年龄 | 同上 | >26h 或无 ⇒ P1 |
| psql/DSN/权限不可用 | 同上 | `backup-observability-unavailable` P1 |

### 15.3 门禁载体声明

| 门 | 载体 | 是否阻塞发布 | 故意变红证据 |
|---|---|---|---|
| `check-production-charter` | `deploy.sh:86` preflight | production 阻塞；其他档放行 | 2026-11-29 批三档探针 |
| `check-gate-evidence`（改造后） | `deploy.sh:86` 后新行 | production 阻塞；其他档 exit 0 | §6.4 夹具三档退出码 |
| `doc-gate` | `pnpm verify` 链 | 阻塞 verify | 既有历史 |
| `check-ecosystem` | `pnpm verify` 链 | 阻塞 verify | 删字段不删断言 ⇒ 必红；新增反向断言 |
| 三条 cron | 服务器 crontab | 不阻塞；由三条 finding 暴露 | 装 cron 后首轮 `backup-age` 必红（自证） |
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
| 2026-11-30 | 事故恢复八步（停 pm2 等 15s → switch_wal → 临时实例核对 → main 改名保留 → 换目录删 recovery.signal/auto.conf → 起 PG → **bump historyId** → 起 pm2）；不用 vacuum bump。**（v4 形态，已被下方 12 步取代；八步缺 systemd stop / restore.lock / 租约清行 / BullMQ / 发布物对齐）** | 用户（绑定） |
| 2026-11-30 | 临时实例配置在数据目录外 + `recovery.signal` + `hot_standby=on`；dump 轨 `initdb` + 六对象断言 | 用户（绑定） |
| 2026-11-30 | `flowweb_backup` 四权 + `.pgpass` 0600 + 连接参数走环境变量不进命令行；应用角色不扩权 | 用户（绑定） |
| 2026-11-30 | 巡检三 finding 复用 counters；**三处空断言保持为空，夹具补数据** | 用户（绑定） |
| 2026-11-30 | `MemoryMax=2200M` 按 T32 稳态口径；`check-ecosystem` **新增「两 app 无 nice」**；`main()` 测试用夹具不写死今天红 | 用户（绑定） |
| 2026-11-30 | `full-stack-backup.md` 列入本批修改面（§3.3/§3.4/§5.1/§5.2 全文替换） | 用户（绑定） |
| 2026-11-30 | **v4 否决**（systemd `Restart=on-failure` 5s 拉起不受「确认无 node」约束 / `restore.lock` 第二闸未进工序 / bump 未与租约清行同事务 / BullMQ 残留会重写 / 坏迁移未对齐发布物） | 用户 |
| 2026-11-30 | **事故工序改 12 步**：`systemctl stop`+`pgrep` → **立刻**写 `restore.lock` → 等 15s → `switch_wal`/补 WAL → 目标时刻带 tz → 临时目录核对 → 起 PG → **单事务 bump+清租约（`RETURNING` 恰一行）** → 删锁 → **对齐发布物与 `_prisma_migrations` 头（服务器无 `.git`）** → **清 `bull:*`** → `systemctl start` → ready+租约 | 用户（绑定） |
| 2026-11-30 | bump 隔离的帧段=整段，**不做按时间挑帧回放**；上限=spool `maxDebounce` 3000ms（`collab-server.factory.ts:38-39`） | 用户（绑定） |
| 2026-11-30 | 演练时序：**探针插在 base 之后**，且 `pg_switch_wal` 切出的段**已在归档目录**才能起临时实例；坏文件用 **postgres** 预放 | 用户（绑定） |
| 2026-11-30 | `-Fp -X stream` 下 PG 16 自建临时槽；**不加 `--no-slot`**（`wal_keep_size=0` 实测） | 用户（绑定） |
| 2026-11-30 | 备份三处（dump/base/巡检 psql）一律 `PGHOST/PGPORT/PGDATABASE/PGUSER=flowweb_backup`+`.pgpass`，**不再从 `DATABASE_URL` 取连接串** | 用户（绑定） |
| 2026-11-30 | **v5 否决**（第 9 步按原文会先 `migrate deploy` 再起一个不归 unit 管的 pm2 进程；bump 以 `COMMIT` 结尾靠人看 `RETURNING`；单遍 `SCAN`+`DEL` 扩容会漏键；只停 node 未证 30 秒；`recovery_target_time` 取了插入语句自己的 `clock_timestamp()`；`.pgpass` 库名写 `flowweb` 而 `pg_basebackup` 查 `replication`） | 用户 |
| 2026-11-30 | **第 9 步只做只读叶子比对**；新增 `./deploy.sh api --bits-only --migration-head <leaf>`（复用上传段、在 `cutover_api` 之前返回），**禁 `deploy.sh full/api`**。理由=`deploy.sh:148` migrate 在 `:163` pm2 之前，且 `assertSchemaGenerationDiscipline` 对 `generation>0` 缺列放行 | 用户（绑定） |
| 2026-11-30 | **bump 用自带异常回滚的 DO 块**（`GET DIAGNOSTICS` 行数≠1 或清后仍 `owner IS NOT NULL` 即 `RAISE`）；**`CollabLease` 缺行=成功**（`attemptAcquire` 自愈 `INSERT … ON CONFLICT DO NOTHING`）；`epoch` 保留 | 用户（绑定） |
| 2026-11-30 | **`bull:*` 循环 `SCAN`+`DEL` 到空**；库号解析自 `REDIS_URL`；口令走 `REDISCLI_AUTH`；**禁 `FLUSHDB`**（同 URL 有认证键）；**禁按 `queue.constants.ts` 点名**（`team-recharge-close-expired`/`subscription-expire`/`subscription-grant-credit` 不在其中，前缀 `bull` 在 `worker.module.ts:141`） | 用户（绑定） |
| 2026-11-30 | **第 1 步同时摘三条 cron**（否则 `pg_archivecleanup` 会删掉恢复要用的 WAL），第 11 步 ready 后装回；`systemctl is-active`=inactive **且** `pgrep` 连续 30 秒为空才继续 | 用户（绑定） |
| 2026-11-30 | **演练 target 取探针提交后的下一拍 `clock_timestamp()`** + `recovery_target_inclusive = on`；逻辑恢复/dump 轨**自建 `flowweb` 角色**并保留属主 | 用户（绑定） |
| 2026-11-30 | **`.pgpass` 库名 `*`**（`pg_basebackup` 查 `replication`）；普通连接行只在探针失败时补；replication 行是 `all`，不加 | 用户（绑定） |
| 2026-11-30 | V9 与 PITR 分开记；生产 unit 上只做第 1 步停止段（证明 `Restart=on-failure` 不拉起），bump DO 块只打临时实例（`target_port`≠5432） | 用户（绑定） |
