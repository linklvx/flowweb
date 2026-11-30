<!-- doc-status: draft | created: 2026-11-30 | v4 按用户 2026-11-30 恢复链收口重写（v3 被否：恢复演练到不了目标时间〔缺 recovery.signal〕、真出事时协作层会把库写回去〔缺 historyId bump 顺序〕、不一致探针打错段、巡检测试方向反、4.6GB/天不是上限）。v1=b39f39c4/v2=b2e02996/v3=c27cedb5 均为作废记录 -->

# Y7 上线前运维批 设计 spec v4

> **一句话定义（总目录 Y7 行收口定义，逐字采用）：** 一台 4C / 3659MB 的单机，库 dump 约 225KB，协作拓扑已经钉死为单实例加 PG 租约。本批要让这台机器在误删、坏迁移、磁盘还在的前提下能恢复，并且门禁与运行口径和这台机器一致。
>
> **本批只解决一件事**：磁盘还在时，误删、坏迁移、误 DROP 能恢复；门禁和内存口径改成这台 4C / 3659MB 单机的事实。协作拓扑维持单实例 + `CollabLease`。**主机整盘丢失继续登记为未设防**，`trafficTier` 维持 `dev-test`。
>
> **v3 被否的四处**：①恢复演练配置**缺 `recovery.signal`**——PG 12 起没有它只做 backup 一致性恢复，`restore_command` 与 `recovery_target_time` 都不生效，备份后的探针行必然不在。②**真出事时协作层会把库写回去**——`collab-spool` 段头 `historyId` 与 `SystemHistory` 一致时，API 在 bump 之前拉起会把已回滚的帧写回恢复后的库；v3 没有这条顺序。③**不一致探针打错段**——改一个已归档成功的文件不会让它再归档一次；必须打在当前即将归档的段上。④**巡检测试方向反**——v3 让三处 `deepEqual(findings,[])` 改成「过滤新增三键」，那会把健康路径的回归藏起来；正解是夹具提供「增量 0 + 未过期备份」。另有一处数字口径错：**4.6GB/天 与 WAL ≤10GB 不是上限**。

---

## §0 本批定义与裁定基线

### 0.0 立项纪律十一条对照（v8.3；逐行指向真实节号）

| # | 条 | 本批落点 |
|---|---|---|
| 1 | 基线快照表 | §1（基线 HEAD=`00378d10`，用户已确认与当前代码行号相符；`c27cedb5` 只是本 spec 自己的提交） |
| 2 | 删除类五行 census | §11.1 |
| 3 | 出口判据+回滚+冻结契约 | 出口=§9；回滚=§8；冻结契约=§0.3 |
| 4 | 禁垫片 | §0.3 1/2/3/6 |
| 5 | 门禁先红 | §9 每行「红相」列 |
| 6 | RPO/RTO+观测面+CI 载体 | §15（RPO 定义见 §3.5；载体=§15.3） |
| 7 | 门禁载体声明 | §15.3 |
| 8 | 运行面三件套 | §5（改内存上限；**不改**进程定义与关停时长） |
| 9 | 无预算同步工作 | §3.4（归档/base 均为 PG 后台或 cron 独立进程；**不给体积上限**，只给观测） |
| 10 | 探针前置+失败分支推演 | §10 |
| 11 | 修改类冲击面清点 | §11.2 |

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

### 0.4 本批交付七块

| 块 | 内容 |
|---|---|
| **Y7-1** | 三条 cron（health / dump / base）+ 先 `mkdir -p .data` |
| **Y7-2** | PITR：归档目录 + drop-in + 基础备份 + 保留 + `flowweb_backup` |
| **Y7-3** | charter 四项新机证据重取 + `full-stack-backup.md` 权威替换 |
| **Y7-4** | `MemoryMax=2200M`；`nice` 五处删除 + **新增「两 app 无 nice」反向断言** |
| **Y7-5** | `decideGateEvidence` 挂 preflight 分档 |
| **Y7-6** | 总目录 Y7 行销账 |
| **Y7-7** | runbook 面 + 事故恢复顺序 + 客户端 4406/hold 一句 |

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
| `deploy/flowweb-pm2.service:13-14/35-36` | 1150M 算式注 / `MemoryMax=1150M`、`MemorySwapMax=128M` |
| `apps/api/prisma/schema.prisma:919-928` | `SystemHistory`：`id Int @id @default(1)` / `historyId String` / `epochStartedAt Timestamptz(3)` / `updatedAt @updatedAt` |
| `apps/api/src/modules/collab/collab-spool.service.ts:9/17/205` | 段头 164B 含 `historyId`；**段级双栅栏（historyId 每次必查）**；解码字段 |
| 同上 `:350-356/379-380` | 整段隔离原因档（`history-mismatch` 在内，零帧回放） |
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
2. 在归档目录预先放一个**同名但内容不同**的文件；
3. `SELECT pg_switch_wal();`，确认 `pg_stat_archiver.failed_count` 增加；
4. **移走这个坏文件**，等归档器自己重试，确认文件被**正确的段**替换，且 `failed_count` 不再增加；
5. 坏文件留下去的话，这一段会永远重试，`pg_wal` 无法回收。

五步与清场结论落证据文件。

### 3.4 基础备份（plain 格式）

```
pg_basebackup -D "$PARTIAL" -Fp -X stream --dbname="$DSN"
```

- `-X stream` 保留；不用 `-z`；不建复制槽。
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

`pg_hba` 已有 `host replication all 127.0.0.1/32 scram-sha-256`。探针若通过，**不加行、不 reload**。

```bash
# 建角色（superuser）
sudo -u postgres psql -c "CREATE ROLE flowweb_backup LOGIN REPLICATION;"
sudo -u postgres psql -c "GRANT pg_read_all_data, pg_monitor TO flowweb_backup;"
# /home/ubuntu/.pgpass（0600）: 127.0.0.1:5432:flowweb:flowweb_backup:<口令>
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

**先决：协作 spool 不在 PG 数据目录里。** 它在 `/home/ubuntu/flowweb-data/collab-spool`；段头 `historyId` 与 `SystemHistory` 不一致时启动**整段隔离、零帧回放**（`collab-spool.service.ts:17/350-356`）。PITR 不会碰这个目录。**API 若在 bump 之前拉起，段头与库里的 `historyId` 仍然相同，启动会把已回滚的帧写回刚恢复的库。**

1. **停 `flowweb-pm2`，确认没有残留的 node。** 租约 TTL 默认 10 秒（`COLLAB_LEASE_TTL_MS` 未设置时就是这个值）。停稳后**等 15 秒**，让 `CollabLease` 过期。
2. **PG 仍能起来时**：用 postgres 用户 `SELECT pg_switch_wal();`，**等到新段出现在归档目录里**再继续。当前段还在 `pg_wal` 里、尚未归档时，只靠归档回放不到这段里的提交。
   **PG 已经起不来时**：把生产 `pg_wal` 里**尚未出现在归档目录**的段文件补进归档目录，再恢复。**不要为了这一步去建复制槽。**
3. 恢复目标时间用**探针行或事故前的 `timestamptz`**，带时区偏移（不用无时区本地时间字符串）。
4. **在临时目录完成 PITR 或逻辑恢复并核对之后，再停生产 PostgreSQL。** 把 `/var/lib/postgresql/16/main` 改名为 `main.pre-restore-<ts>`——这是本次事故的回退副本，**先留着**。
5. 核对过的数据目录换成新的 `main`，`chown postgres:postgres`。**换上去之前删掉 `recovery.signal`，并去掉 `postgresql.auto.conf` 里的 `restore_command` 和 `recovery_target_*`。** Debian 的正式配置在 `/etc/postgresql`，但 `postgresql.auto.conf` 和 `recovery.signal` **跟着数据目录走**，留下来的话生产库会再次进入恢复。
6. 启动 PostgreSQL，确认 `SHOW data_directory` 仍是 `/var/lib/postgresql/16/main`。**然后、并且只在启动 API 之前**执行：

```sql
UPDATE "SystemHistory"
SET "historyId" = gen_random_uuid(), "epochStartedAt" = now(), "updatedAt" = now()
WHERE id = 1;
```

7. **再启动 `flowweb-pm2`。** 等 `/api/ready` 为 ready，并确认 `scope=primary` 的租约已被新进程持有。**Redis 队列走现有的 `verifyActive` 收敛，不要手工重投。**
8. **MinIO 不随 PG 回滚。** 同盘上的误删和覆盖用版本化找回；整盘丢失与 PG 同一条，本批登记为未设防。

**两条路径的选择**：**优先走 PITR**。`pg_restore -c --if-exists` 只用于**目标时间已经早于两份 base 所覆盖的 WAL**。**逻辑恢复要保留 dump 里的属主**（这样表仍归 `flowweb`）；`--no-owner --no-acl` **只用于丢弃的演练库**。

**客户端侧（已有裁定路径，本批不改协议）**：已提交的坏迁移在客户端上是干净文档——服务端把旧 `historyId` 判为 **4406**，客户端清掉本地 `h`；本地库不脏就删掉 IndexedDB，刷新后从恢复后的库装载。**未确认的本地编辑会走现有的 hold 横幅（导出或放弃）**，启动清扫不会删 `hold===true` 的库。runbook 写明一句即可。

### 3.8 演练装置（临时实例，配置在数据目录外）

**PITR 轨（55432）**：

- 目录结构：`/tmp/y7-pitr-drill-<ts>/conf/postgresql.conf` + 同级的 `data/`；`pg_ctl` 用 `-c config_file=...` 指向它。
- 数据目录从某份 `base-*` 复制；**删 `postmaster.pid`，保留 `backup_label`**（实例自己消费掉它）。
- **数据目录里必须有 `recovery.signal`。** PG 12 起没有这个文件就只做 backup 一致性恢复：用 base 里自带的 WAL 走到备份结束点就对外服务，`restore_command` 和目标时间都不会生效，**备份之后插入的探针行会不在**。
- 配置项（逐条）：

```
data_directory = '/tmp/y7-pitr-drill-<ts>/data'
port = 55432
listen_addresses = '127.0.0.1'
unix_socket_directories = '/tmp'
shared_buffers = 64MB
hot_standby = on
restore_command = 'cp /var/lib/postgresql/wal-archive/%f %p'
recovery_target_time = '<探针的 timestamptz>'
recovery_target_action = 'pause'
```

- **不 include `/etc/postgresql`**——Debian 上「配置不随数据目录走、`data_directory` 指回生产」这三个坑。
- `chown -R postgres:postgres` 后 `pg_ctl` 启动。
- 断言两件事：**探针行在**；**生产 `SHOW data_directory` 仍是 `/var/lib/postgresql/16/main`**。
- 演练**不断开生产、不 bump 生产库的 `historyId`、不把临时目录换回生产**。
- `pg_ctl stop` → `rm -rf` 临时目录 → `DROP` 生产库上的探针表。

**dump 轨（55433，在 PITR 实例停掉之后另起一份库）**：

1. **`initdb` 一个空集群**，编码和 `lc_collate` 从生产抄（实测 `UTF8` / `en_US.UTF-8` / `en_US.UTF-8`）；
2. `pg_ctl` 监听 `127.0.0.1:55433`，socket 放 `/tmp`；
3. `createdb`，再 `pg_restore --no-owner --no-acl`；
4. 断言这些对象在，且 `SystemHistory.historyId` 非空：**`CanvasProject`、`CanvasDoc`、`CanvasDocSnapshot`、`CanvasDocUpdate`、`CollabLease`、`SystemHistory`**。网关没有 `SystemHistory` 单行会拒绝服务。**不要把迁移笔数写死。**
5. `dropdb` → 停实例 → 删目录。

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
| 权限中途变更 | **已完成**。`wirePermChangedEvents`（`collab.gateway.ts:926`）+ 三 emit 点（`team.service.ts:233/308`、`project-member.service.ts:159`）+ `applyWriteFreeze('viewer')`（`collab-session-guard.service.ts:1108-1115`）+ `removed:true` 直关 4401（`:1064`）+ `collab-perm-events.spec.ts` 37 用例。单人与多人团队同一条权限链 |

---

## §8 回滚

| 对象 | 回滚动作 |
|---|---|
| PITR drop-in | `sudo rm /etc/postgresql/16/main/conf.d/99-y7-pitr.conf` + `systemctl restart postgresql` |
| 三条 cron | 安装前 `crontab -l > ~/backups/crontab.bak-<ts>`；回滚=`crontab ~/backups/crontab.bak-<ts>` |
| unit `MemoryMax` | `scp` 回旧 unit + `daemon-reload` + `restart`；旧值 1150M 在 git 历史 |
| charter JSON | `git revert` |
| **数据目录（事故）** | `main.pre-restore-<ts>` 改名回 `main`（§3.7 第 4 步刻意保留） |
| **演练失败** | **不构成回滚**：对应 charter 项保持 `pending` |

---

## §9 验收（出口判据）

| # | 判据 | 红相（今天） |
|---|---|---|
| V1 | `crontab -l` 是**三行**，且 `.data` 已存在 | `no crontab`；`.data` 不存在 |
| V2 | `archive_mode=on`、`archive_timeout=5min`、归档目录有段、一份**普通格式** `base-*`、`backup_label` 能解析、`pg_archivecleanup` 按最老 base 跑过、`flowweb_backup` 四项权限齐（LOGIN/REPLICATION/pg_read_all_data/pg_monitor）、`pg_basebackup` 与 `pg_stat_archiver` 两个探针都成功过 | `archive_mode=off`、`archive_timeout=0`、无 base、无角色、无 `.pgpass` |
| V3 | 临时实例 `data_directory` 在 `/tmp/y7-pitr-drill-<ts>/data`、**有 `recovery.signal`**、生产 `SHOW data_directory` 不变、目标时间带时区、演练前做过 `pg_switch_wal`、**dump 轨用 `initdb` 空集群 + 断言六对象（含 `SystemHistory` 且 `historyId` 非空）** | 无装置 |
| V4 | 四项 `pending`→`passed`；evidence **不含「证据作废」四字**；`restore-drill` 写两层；日期晚于 2026-11-14；引用 `gate-evidence/` 路径 | 四项 pending + 作废前缀 |
| V5 | `systemctl show flowweb-pm2 -p MemoryMax` = `2306867200`；`ecosystem.config.cjs` 无 `nice`；`check-ecosystem` 有「两 app 无 nice」反向断言；runbook 不再写禁删；`pnpm verify` 绿 | 1205862400 + `nice` 五处 + runbook 禁删句 |
| V6 | `trafficTier` 仍 `dev-test`；production 干跑 `decideCharter` 四项判 `pass`；production 干跑 `check-gate-evidence` 仍红（**预期**） | — |
| V7 | **首份 dump 和 base 都在盘之后，跑第二轮巡检，不得再出现 `backup-age`、`base-backup-age`、`pg-archiver-failed`**（第一轮是 `insufficient-samples` 基线；其他计数器的 insuff 仍可出现） | 三条 finding 存在但无数据 |
| V8 | `pnpm verify` 全绿，工作树干净 | — |

---

## §10 探针与失败分支

| 守卫 | 探针 | 失败分支 |
|---|---|---|
| `archive_command` 不一致 | §3.3 五步（当前段名 → 预放坏文件 → switch → failed_count+1 → 移走 → 正确段替换且不再增） | ①目录不存在→PG 重试并记失败；②磁盘满→`cp` 失败→同；③可达（`failed_count`） |
| `recovery.signal` | 删掉它再起临时实例，观察探针行不在（证伪） | ①缺失→只做 backup 一致性恢复；②存在→按 target 恢复；③可达（探针行有无） |
| `backup_label` 解析 | 对 `base-*` 取 `START WAL LOCATION`，打印 24 hex | ①缺失→`die`（不猜段名、不删 WAL）；②解析失败→`die`；③可达 |
| `pg_archivecleanup` | 对最老 base 起始段跑一次 | ①段不存在→只留多余 WAL，不 die；②权限不足→同；③可达 |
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
| `deploy.sh` | 插一行 | 自身 |
| `scripts/production-charter.json` | 四项 status + evidence 整段换新 | `decideCharter`、`deploy-guard.test.mjs:136` |
| **`docs/superpowers/full-stack-backup.md`** | **§3.3/§3.4/§5.1/§5.2 按 §3.7 全文替换**；§4 按 §7/H 收口 | doc-gate canonical |
| 总目录 `:158` | Y7 行整行改写 | doc-gate canonical |
| `docs/superpowers/collab-ops-runbook.md` | §1.1/§5/§6/§9.2/§12/§13/§15 + 事故恢复顺序 + 客户端 4406/hold 一句 | doc-gate canonical |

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

1. 本批出口（§9 V1-V8 全绿）；
2. T34 六份 manifest 重认证（G）；
3. A3 SETTLED 槽位那份资金 spec 落地（D）；
4. 云盘快照策略有明确「开」或「未开」的记录（§3.10）。

---

## §13 非目标

客户端 hold 协议、gate-collab 六例、六份 manifest 重认证、复制槽、异地归档、把 `MemoryMax` 写成稳态预算、多实例、pm2 方案 B、A3 SETTLED、`MIN_TOTAL`、微信支付 IP 白名单、E33 客户端 doc 重建、表膨胀监控、独立密钥清单。

---

## §14 服务器窗口顺序

1. **仓库先落地**：失败测试、脚本、drop-in 模板、巡检、`decideGateEvidence`、`deploy.sh` 一行、`nice` 删除、`pg-dump-daily.sh` 改环境变量。charter 仍 `pending`。
2. `mkdir -p .data`；建 `walarchive` 组与归档目录，通过 postgres 写入探针。
3. 建 `flowweb_backup` + `.pgpass`(0600)；`pg_basebackup` 探针与 `pg_stat_archiver` 探针；`pg_hba` 探针若过则不加行。
4. 备份现有配置；放 `99-y7-pitr.conf`；重启 PostgreSQL；`SHOW`；`pg_switch_wal` 看到新段；做完 §3.3 不一致探针并清掉坏文件；确认 `/api/ready` 与 `CollabLease`。
5. 手工跑一份非空 `daily-*.dump` 和一份 `base-*`，再装三条 cron。
6. PITR 演练（55432，带 `recovery.signal`）→ dump 演练（55433，`initdb` 空集群）。生产 `data_directory` 不变。删临时目录，`DROP` 探针表。
7. `flowai` 只跑 `mc version info`。三态在 `flowai-versioning-probe`，做完删桶。证据写两句（版本化覆盖同盘误删与覆盖；主机丢失未设防，与云盘快照同一条，快照开或未开都写明）。
8. 更新四项 charter：evidence **整段换新**，引用 `gate-evidence/y7-*.txt` 与 `server-window-2026-11-11.txt`，正文不出现「证据作废」；`trafficTier` 仍 `dev-test`。
9. 最后改 unit 到 2200M 并重启 `flowweb-pm2`。再确认 ready。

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
| 2026-11-30 | 事故恢复八步（停 pm2 等 15s → switch_wal → 临时实例核对 → main 改名保留 → 换目录删 recovery.signal/auto.conf → 起 PG → **bump historyId** → 起 pm2）；不用 vacuum bump | 用户（绑定） |
| 2026-11-30 | 临时实例配置在数据目录外 + `recovery.signal` + `hot_standby=on`；dump 轨 `initdb` + 六对象断言 | 用户（绑定） |
| 2026-11-30 | `flowweb_backup` 四权 + `.pgpass` 0600 + 连接参数走环境变量不进命令行；应用角色不扩权 | 用户（绑定） |
| 2026-11-30 | 巡检三 finding 复用 counters；**三处空断言保持为空，夹具补数据** | 用户（绑定） |
| 2026-11-30 | `MemoryMax=2200M` 按 T32 稳态口径；`check-ecosystem` **新增「两 app 无 nice」**；`main()` 测试用夹具不写死今天红 | 用户（绑定） |
| 2026-11-30 | `full-stack-backup.md` 列入本批修改面（§3.3/§3.4/§5.1/§5.2 全文替换） | 用户（绑定） |
