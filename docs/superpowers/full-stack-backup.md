<!-- doc-status: active | verified_at: 2026-12-01 -->
# 备份与恢复单一权威（Full-Stack Backup）

> **单一权威声明（Y0c T38/Z16 起）**：本文档=全仓备份/恢复唯一入口。三轨（部署面 deploy.sh pre-migrate／日常面 daily pg_dump crontab／大版本面手动全栈快照）合一于此；runbook（collab-ops-runbook.md §13）只留指针不复刻内容，避免双源。服务器=Ubuntu 24.04（43.142.181.215），PostgreSQL 16.15，备份目录 `~/backups/`。

> **⚠ 换机注记（2026-11-30）**：IP 已由 `101.42.94.107` 换为 `43.142.181.215`。2026-11-30 换机后由 Y7 批（2026-12-01 窗口）重新启用三轨并按 §5.2 重取证据：PITR `archive_mode=on`、三条 crontab、首份 base+daily 在盘，见 §5（证据 `gate-evidence/y7-pitr-server-window.txt`）。

## 1 现状三轨

| 轨 | 载体 | 触发 | 保留 | 用途 |
|---|---|---|---|---|
| ① 部署面 pre-migrate | `deploy.sh` ② `pg_dump -Fc ~/backups/pre-migrate-<ts>.dump` | 每次部署 migrate 前自动 | 5 份滚动（`ls -t \| tail -n +6 \| xargs -r rm`） | 迁移回滚锚（migrate=链上唯一不可逆操作；REBUILD_DB 回退锚） |
| ② 日常面 daily | `scripts/pg-dump-daily.sh`（crontab `17 3 * * *`，日志 `.data/pg-dump-daily.log`） | 每日 03:17 自动 | 14 份滚动 + 水位守护（>85% 删最旧） | 日常恢复面（RPO≤24h；atomic 命名+失败不删旧） |
| ③ 大版本面手动全栈快照 | 本文档 §6 方法论（v3.10 起） `backups/vX.X/` | 大版本节点人工仪式 | 永久（Git tag+backup 分支双锚） | 代码+DB+MinIO+Redis 全栈恢复 |

轨②脚本要点（详见脚本头注）：**连接参数走 `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER=flowweb_backup` + `~/.pgpass`**（口令只走 0600 的 `.pgpass`，不进命令行、不进证据、不进 shell 历史；不再从 `apps/api/.env` 的 `DATABASE_URL` 取连接串，也不剥 Prisma 参数拼 libpq）；atomic=`.daily-<ts>.dump.tmp` 先写→exit 0 且非空才 `mv` 转正；**失败不删旧**=任何失败路径零删除动作+exit 非零+ERROR 日志；`BACKUP_DIR`/`WATERMARK_PCT` 两 env=演练/测试面非配置灵活性（生产 crontab 恒默认值）。

## 2 保留分层表

| 族 | 份数 | 删除条件 | 删除者（唯一所有权） | 恢复语义 |
|---|---|---|---|---|
| `pre-migrate-*.dump` | 5 | 新备份成功后删第 6 份起（mtime 最旧） | `deploy.sh` ② | §7 PITR 优先；§3.4 逻辑恢复为第二档 |
| `daily-*.dump` | 14 | (a) 滚动：dump 成功后删超 14 份最旧（文件名字节序=时序，`LC_ALL=C sort`）(b) 水位：文件系统 >85%（df 口径对齐 deploy.sh 拒部署门）删最旧直到达标；**族耗尽仍 >85%⇒ERROR+exit 非零=守护失败可见须人工介入** | `scripts/pg-dump-daily.sh` | §7 PITR 优先；§3.4 逻辑恢复为第二档 |
| `base-<ts>`（plain 基础备份） | 2 | 新 base 转正后删更旧（mtime 最旧）；WAL 按最老 base 起始段 `pg_archivecleanup` | `scripts/pg-basebackup-daily.sh` | §7 PITR（WAL 回放起点） |
| `redis.conf.bak-*` | 不滚动 | 人工 | 人工 | runbook §12 回滚分支 |
| `backups/vX.X/`（手动快照） | 永久 | 不删 | — | §6 恢复步骤 |

**跨所有权红线（§0.6 偏离 60）**：pg-dump-daily.sh 水位守护只删 `daily-*` 族——`pre-migrate-*` 是部署回滚锚，跨所有者删除=越权（守护脚本删掉回滚锚的爆炸半径>磁盘水位本身）。`base-*` 只由 `pg-basebackup-daily.sh` 自己滚动。

## 3 恢复语义（Z16③④）

### 3.1 Redis 全丢恢复一句话

**看到队列空了别慌、禁手工重投**：api 启动 `verifyActive` 扫描按 jobId 查 BullMQ→查不到→三查（DB 意图行/账本/投影）→`rollbackRunning`+`settleStranded` 自动收敛——手工重投=与 reconcile 双写竞争，禁止。恢复工序里整前缀清空的唯一入口=§7 第 9 步的 `clear-bull-prefix.mjs`（扫到空为止、禁 flush）。

### 3.2 PG 恢复对象（collab 三表点名）

恢复必须完整覆盖 **`CanvasDoc` / `CanvasDocUpdate` / `CollabLease`** 三表（画布文档态+增量账本+租约）——只恢复业务表漏掉 collab 三表=文档状态与租约/账本漂移，协作面结构性损坏。主路径=PITR 到事故前时刻（§7），逻辑恢复是第二档（§3.4）；两者都是整库口径，**禁按表挑拣恢复**。

### 3.3 恢复后必须 bump `SystemHistory.historyId`（不是 `CanvasDoc.generation`）

恢复后的唯一代际动作是换 `SystemHistory` 单行的 `historyId`（同事务清 `CollabLease` 的 `scope='primary'` 行），由 §7 第 7 步的单事务 DO 块承载，用 `sudo -u postgres psql` 的 peer 连接执行。**旧文写的「恢复后对受影响 project bump `CanvasDoc.generation`（n+1，走 `POST /api/collab/doc/:projectId/vacuum`）」是错的，已撤**：vacuum 重建画布历史、也不换 `historyId`，段头栅栏（`collab-spool.service.ts:17/350-358`）不认它；bump 必须发生在 API 进程启动之前（§7 工序第 1/7 步），否则 `replayAll` 会把回滚的帧写回 PG。

### 3.4 逻辑恢复（第二档——只在目标时间早于两份 base 覆盖的 WAL 时使用）

**优先走 PITR（§7）。** `pg_restore -c --if-exists` **只用于目标时间已经早于两份 `base-*` 所覆盖的 WAL**，且**从不打正在服务的库**——恢复目标必须是临时集群，对在线库直接 `-c --if-exists` 会先清表再回灌，事故窗口里等于二次破坏。

```bash
# 临时集群（不是生产 5432——端口 55433、socket 在 /tmp）：自建与 dump 同名的角色后由 postgres 执行，保留 dump 里的属主
sudo -u postgres pg_restore -h /tmp -p 55433 -d flowweb ~/backups/daily-<ts>.dump
```

**逻辑恢复要保留 dump 里的属主**（这样表仍归 `flowweb`）；`--no-owner --no-acl` **只用于丢弃的演练库**。临时集群自建 `flowweb` 角色（单库 dump 里没有角色口令，不建角色 `pg_restore` 会因属主缺失失败），`pg_restore` 用 postgres 执行。恢复完成后同样走 §7 第 7 步的 bump，再按 §7 第 8-12 步收尾。

## 4 MinIO 版本化与主机丢失面（Z16②／本批裁定 H）

`flowai` 桶**已开版本化**（2026-11-30 实测 `mc version info` 可证；开启者未知）——同盘误删和覆盖按对象键查版本可回。**主机丢失 / 整盘丢失与 PG 同一条：未设防**（除非云盘快照已开并写进证据）——MinIO 与 WAL、dump 同机同盘。

本批**只跑 `mc version info`**：禁止对 `flowai` PUT/删除/覆盖；三态实证只在 `flowai-versioning-probe` 桶做，做完删桶。证据落 `gate-evidence/y7-minio-versioning-probe.txt`，正文写两句（版本化覆盖同盘误删与覆盖；主机丢失未设防，与云盘快照同一条，快照开或未开都写明）。

## 5 PITR 三件（Y7-2；**已启用**——2026-12-01 服务器窗口，证据 `gate-evidence/y7-pitr-server-window.txt`）

**当前状态（权威句，不设第三态）**：**已启用**——2026-12-01 服务器窗口已跑完 §5.2：`archive_mode=on`、`archive_timeout=300`（`pg_settings.setting` 纯秒口径）、三条 crontab 在位、首份 `base-*` 与 `daily-*.dump` 在盘；证据 `gate-evidence/y7-pitr-server-window.txt`（新机 43.142.181.215，PG 16.15）。**重开条件（历史/回滚说明，不适用当前状态）**：若证据环境失效（换机/重装/`archive_mode` 回落），本句退回停用处置；重跑 §5.2 并留下 `crontab -l`/`SHOW archive_mode` 证据文件后，才允许恢复「已启用」。

### 5.1 三件：归档目录 2770 + `99-y7-pitr.conf` + 基础备份

**① 归档目录 `/var/lib/postgresql/wal-archive`**（`16/main` 的兄弟，不在 700 的 `main` 之下；父目录 755 可穿越）：

```bash
sudo groupadd --system walarchive
sudo usermod -aG walarchive ubuntu
sudo mkdir -p /var/lib/postgresql/wal-archive
sudo chown postgres:walarchive /var/lib/postgresql/wal-archive
sudo chmod 2770 /var/lib/postgresql/wal-archive
sudo -u postgres touch /var/lib/postgresql/wal-archive/.write-probe
sudo -u postgres rm /var/lib/postgresql/wal-archive/.write-probe
```

setgid（2770）：postgres 新建的段文件自动归组 `walarchive`；目录组有写权限 ⇒ ubuntu 的 cron 能删旧段。**不放进 `/home/ubuntu`；不建复制槽。** `usermod -aG` 对已存在会话不生效，建完目录补一条 ubuntu 侧非交互写探针：

```bash
sg walarchive -c 'touch /var/lib/postgresql/wal-archive/.ubuntu-probe && rm /var/lib/postgresql/wal-archive/.ubuntu-probe' \
  || { sudo systemctl restart cron; sg walarchive -c 'touch /var/lib/postgresql/wal-archive/.ubuntu-probe && rm /var/lib/postgresql/wal-archive/.ubuntu-probe'; }
```

组权限没生效时 `pg_archivecleanup` 删不掉段，而 85% 水位只拒绝新 base、**不阻止 WAL 把盘写满**——这条探针是那一面唯一的早期判据。

**② drop-in `/etc/postgresql/16/main/conf.d/99-y7-pitr.conf`**（仓内=`deploy/postgres/99-y7-pitr.conf`；`conf.d` 与 `include_dir` 都已存在，不改发行版 `postgresql.conf`）：

```
wal_level = replica
archive_mode = on
archive_timeout = 300
archive_command = 'F="/var/lib/postgresql/wal-archive/%f"; if [ -f "$F" ]; then /usr/bin/cmp -s "%p" "$F"; else /bin/cp "%p" "$F.tmp" && /bin/sync "$F.tmp" && /bin/mv "$F.tmp" "$F"; fi && /bin/sync /var/lib/postgresql/wal-archive'
```

- `archive_mode` 只在重启后生效（`systemctl restart postgresql`，非 reload）。
- **`.tmp` 必须在 `mv` 前 `sync`；目录 `sync` 只有一处，在 `fi` 之后用 `&&` 接上**——`cmp` 成功和复制成功都会刷目录。崩在 rename 前后都不会把未落盘的段当成「已归档」，也不会因为目录项未落盘而永久丢掉一个已经被 PostgreSQL 记账的段名。**目录 `sync` 不能放在 `else` 里**：`mv` 已成功而目录 `sync` 失败时，PostgreSQL 重试会看见目标文件、`cmp` 成功、返回 0，目录项从此不再刷盘；掉电后这个段名会丢，而且不会再归档。目标已存在走 `cmp -s` 幂等，不做二次覆盖。
- 启用后立刻取证据：

```bash
# 给人看的证据（5min 形态原样落证据文件，不参与算术）：
sudo -u postgres psql -tAc "SHOW archive_mode; SHOW archive_timeout; SHOW checkpoint_timeout;"
# 脚本算术口径（纯秒整数）：
sudo -u postgres psql -tAc "SELECT name, setting, unit FROM pg_settings WHERE name IN ('archive_timeout','checkpoint_timeout');"
```

**③ 基础备份 `scripts/pg-basebackup-daily.sh`**（crontab `47 3 * * *`，与 dump 的 `17 3 * * *` 错开 30 分钟）：

- `pg_basebackup -D "$PARTIAL" -Fp -X stream`，连接只走 `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER=flowweb_backup` 与 `~/.pgpass`（**不带 `--dbname`、不带 URL**）。
- `-X stream` 保留；不用 `-z`；**不建永久复制槽，也不加 `--no-slot`**（PG 16 在 `-X stream` 下自建一个备份结束即删除的临时槽；`--no-slot` 会让一次稍长的备份因 WAL 被回收而失败）。
- **发布序**：先写 `~/backups/.base-<ts>.partial` → 从 `backup_label` 解析 `START WAL LOCATION: … (file <24 hex>)` → `mv` 成 `~/backups/base-<ts>`；解析对不上就 `die`，**不删任何 WAL、不猜段名**。
- **脚本开头先删上次留下的 `.base-*.partial`，再探 85% 水位**（失败的 plain 目录自己就能把盘顶过 85%）；`used` 不是整数或大于 85 就 `die`。`pg_archivecleanup` 的二进制必须找到，找不到即 `die`、不开始备份（cron 的 `PATH=/usr/bin:/bin` 上没有它）。
- 保留 2 份，按最老 base 起始段跑 `pg_archivecleanup`，命令失败只警告、不多删。
- **体积没有 `archive_timeout` 顶**：`archive_timeout=300` 只保证有提交时最迟 300 秒切出一段 16MB；量级约 **4.6GB/天**（16MB × 288），两份日备之间大约留两天，约 9GB。26 小时的 `base-backup-age` 会在磁盘被写满之前变红。

### 5.2 上线前执行清单（Y7 携带）

1. 核查服务器 PG 大版本与布局（2026-11-30 实测 16.15；`data_directory=/var/lib/postgresql/16/main`；配置目录 `/etc/postgresql/16/main/`，`conf.d` 与 `include_dir` 已存在）。
2. 建归档目录 `/var/lib/postgresql/wal-archive` 2770（§5.1 ①），两条写探针都通过（postgres 侧 + ubuntu 侧 `sg walarchive -c`；失败先 `systemctl restart cron` 再探一次）。
3. 放 `99-y7-pitr.conf`（§5.1 ②，合入前 `sudo cp` 备份现有配置至 ~/backups/）→ `sudo systemctl restart postgresql` → 取 `SHOW archive_mode/archive_timeout/checkpoint_timeout` 与 `pg_settings.setting` 两个纯秒整数证据。
4. `SELECT pg_switch_wal();` → **等切下来的那个段文件出现在归档目录**（以文件在盘为准，不是只看 `pg_stat_archiver` 计数器）。
5. 不一致探针（必须打在**当前即将归档的那一段**，改一个已归档成功的文件不会让它再归档一次）：`SELECT pg_walfile_name(pg_current_wal_lsn());` 取当前段名 → 用 **postgres 用户**在归档目录预先放一个**同名但内容不同**的文件 → `SELECT pg_switch_wal();` 确认 `failed_count` 增加 → **移走坏文件**（用 ubuntu，目录组 `walarchive` 有写权限），等归档器自己重试，确认文件被**正确的段**替换、`failed_count` 不再增加 → 五步与清场结论落证据文件。坏文件留下去的话，这一段会永远重试、`pg_wal` 无法回收。
6. 手工跑一份非空 `daily-*.dump` 与一份 `base-*`（手工 base 用 `sg walarchive -c 'bash /home/ubuntu/flowweb/scripts/pg-basebackup-daily.sh'`——`usermod -aG` 不刷新当前 SSH 会话的组，直接跑会在清理最老 base 的一步缺组权限）；证据里不得出现 `WARNING pg_archivecleanup` 行，出现了就停、不装 cron。三条 cron 都在 `.data` 存在之后安装。
7. 演练与真事故的收尾方向不同：**演练用 `pause`**——临时实例留在恢复态可读，读完探针就停、删目录，**不 promote**；**真事故用 `promote`**——`recovery_target_action = promote`，等到 `pg_is_in_recovery()` 为假，执行 `CHECKPOINT;`，再 `sudo -u postgres /usr/lib/postgresql/16/bin/pg_ctl -D /tmp/y7-pitr-drill-<ts>/data -m fast stop`，停稳后删掉数据目录里的 `recovery.signal`，并去掉 `postgresql.auto.conf` 里的 `restore_command` 和 `recovery_target_*`。**暂停中的数据目录控制文件仍处在恢复态**——直接删 `recovery.signal` 就换进生产，生产库起不来。真事故的完整换目录与收尾见 §7 第 4-5 步。

### 5.3 RPO 的操作定义（三行，不得合并）

| 场景 | RPO | 依据 |
|---|---|---|
| 磁盘还在，当前段已经 `pg_switch_wal` 归档，或已从 `pg_wal` 补进归档目录 | **已提交事务在 WAL 里** | `synchronous_commit=on`；恢复回放到最后 |
| 磁盘还在，当前段丢失，归档在成功 | **≤ 5 分钟** | `archive_timeout=300`、`failed_count` 窗口增量为 0；丢的是最后一段未归档提交 |
| **主机丢失 / 整盘丢失** | **未设防**（除非云盘快照已开并写进证据） | WAL 与 dump 同机同盘 |

**不把 WAL 拷到同机 MinIO**——那不是异地。主机丢失面=腾讯云磁盘快照；登记快照策略**是否已开**。本窗口不测 RTO（不做生产数据目录对换），**不得写任何 RTO 实测结论**。

**快照策略记录（2026-12-03 核实，改档前置第 4 项）**：实例 `ins-dq46ohs1`（`ap-shanghai`），单盘 `vda` 70G ext4 挂 `/`，PG 数据目录 / WAL 归档 / dump / MinIO 全在同一块盘。服务器上没有任何快照或备份代理（`systemctl` 全量检索 `snapshot|backup|qcloud|tat` 无命中），本机与服务器均无云 API 凭据，**控制台侧策略未能核实——按「未开」登记**，主机丢失 / 整盘丢失维持「未设防」。改判条件：在控制台确认该实例存在快照策略后，需写入策略名、保留份数/周期与最近一次快照时间——缺这三项不据此宣称受保护。详见 `gate-evidence/y7-cloud-disk-snapshot-policy.txt`。

### 5.4 备份观测：四条 finding 的判定

载体=`scripts/check-collab-health.mjs`（cron `*/5`）；判据文本以本节为准。

| 检查 | 红条件 |
|---|---|
| `pg-archiver-failed` | `pg_stat_archiver.failed_count` 的窗口增量 > 0，记 P1；计数回落只重基线 |
| `pg-archiver-stalled` | `last_archived_time` 为空记 `insufficient-samples`，不记告警；否则 `prev === undefined` 才是首跑（记 `insufficient-samples`）；两者都过了，并且 `failed_count` 窗口增量 0、而 `now() - last_archived_time` 超过 `2 × max(archive_timeout, checkpoint_timeout)` 秒，记 P1。秒数只读 `pg_settings.setting` |
| `backup-age` | 没有 `daily-*.dump`，或最新一份 mtime 超过 26 小时，记 P1 |
| `base-backup-age` | 没有 `base-*`，或最新一份超过 26 小时，记 P1 |

- `psql` 不存在、连接失败、权限失败 → 记 `backup-observability-unavailable` **P1**；**备份目录仍能 `stat` 时，`backup-age`/`base-backup-age` 照常判定**（两项采集各自 try/catch，不做成一个 else）。
- 没有 `base-backup-age` 时，dump 每天成功而 base 连续失败，巡检仍绿，WAL 会涨到撑满磁盘。26 小时告警远早于撑满。
- **阈值不写死 5 分钟**：`2 × max(archive_timeout, checkpoint_timeout)` 的算术**只用 `pg_settings.setting` 的纯秒整数**；`SHOW` 的 `5min` 形态只写进证据文件给人看。默认组合下 = 2 × 300s = 600s。
- **停摆判定按这个顺序**：`last_archived_time` 为空，记 `insufficient-samples`，不记告警；否则 `prev === undefined` 才是首跑——`prev` 来自 `last.counters['pg_stat_archiver.failed_count']`，`prev` 为 0 不是首跑，`!prev` 会把「基线本来就是 0」错认成首跑，失败增量与停摆同时报；两者都过了，并且失败计数增量是 0、年龄超过 `2 × max(archive_timeout, checkpoint_timeout)` 秒，才记 P1。
- `psql` 走 `execFileSync` **参数数组**，连接参数走 `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER=flowweb_backup` 环境变量，口令走 `.pgpass`（§5.1 ③ / §1）。

## 6 手动全栈快照（轨三——大版本节点仪式，v3.10 方法论）

版本节点（核心功能稳定后）执行完整备份，覆盖应用层、数据层、存储层、缓存层。每层独立备份独立恢复，不依赖任何单一工具。**开发机（Windows）本地面**——与服务器 daily 轨互补（快照含 MinIO/Redis/代码，daily 只含 PG）。本节承自 v3.10 方法论：**命令逐字保留，版面重排**（Y0c T38 单一权威重写，方法论语义零变更）。

### 备份结构

```
backups/vX.X/
├── BACKUP.md              # 版本信息、凭证、恢复步骤
├── code/
│   ├── flowweb-vX.X-source.zip   # git archive 源码包
│   └── config-files/
│       ├── api.env                # 环境变量（密钥/连接串）
│       ├── .gitignore / package.json / turbo.json 等 # 项目元配置
│       ├── claude/                # .claude 配置（launch.json 等）
│       ├── superpowers/           # .superpowers 配置（brainstorm 等）
│       └── services/redis/        # Redis 服务配置
├── db/
│   ├── flowweb.dump        # pg_dump -Fc 自定义格式
│   └── flowweb_plain.sql   # pg_dump 纯文本 SQL
├── minio/
│   ├── main_data/          # .data/minio 完整复制
│   └── shadow_data/        # flowweb.data/minio 完整复制
└── redis/
    └── dump.rdb            # Redis RDB 快照
```

### 执行步骤

1. **锁定版本**：`git tag vX.X -m "vX.X: 描述"` + `git branch backup/vX.X`
2. **备份源码**：

```bash
git archive --format=zip HEAD -o backups/vX.X/code/flowweb-vX.X-source.zip
# 手动复制 .gitignore 排除的配置文件
cp apps/api/.env backups/vX.X/code/config-files/api.env
cp -r .claude backups/vX.X/code/config-files/claude
cp -r .superpowers backups/vX.X/code/config-files/superpowers
cp services/redis/redis.windows.conf backups/vX.X/code/config-files/services/redis/
cp .gitignore package.json turbo.json tsconfig.base.json pnpm-workspace.yaml pnpm-lock.yaml \
   backups/vX.X/code/config-files/
```

3. **备份数据库**：

```bash
# 自定义格式（推荐用于恢复）
pg_dump -h localhost -U flowweb -d flowweb -Fc --no-owner --no-acl \
  -f backups/vX.X/db/flowweb.dump
# 纯文本 SQL（兼容性备选）
pg_dump -h localhost -U flowweb -d flowweb --no-owner --no-acl \
  -f backups/vX.X/db/flowweb_plain.sql
```

4. **备份 MinIO**：`cp -r .data/minio/* backups/vX.X/minio/main_data/` + `cp -r flowweb.data/minio/* backups/vX.X/minio/shadow_data/`
5. **备份 Redis**：`cp "C:\Program Files\Redis\dump.rdb" backups/vX.X/redis/dump.rdb`

### 恢复步骤

- **数据库**：
  ```bash
  # 禁止：pg_restore -h localhost -U flowweb -d flowweb -c --if-exists backups/vX.X/db/flowweb.dump
  #   （旧文档残留，勿照抄——-c --if-exists 先清表再回灌，在线库=二次破坏；
  #    pg_restore 只打临时集群，从不打正在服务的库）
  ```
  方式 A 的恢复改走**临时集群**（§7 第 3–7 步的做法：另起 55433/55432，自建 `flowweb` 角色、保留属主）：
  ```bash
  createdb -h /tmp -p 55433 -O flowweb flowweb
  pg_restore -h /tmp -p 55433 -d flowweb backups/vX.X/db/flowweb.dump
  # 方式 B（纯文本 SQL）同方式 A：只打进临时集群，不打在线库
  psql -h /tmp -p 55433 -U flowweb -d flowweb -f backups/vX.X/db/flowweb_plain.sql
  ```
  核对后按 §7 第 7 步 bump、第 8–12 步收尾。恢复后走 §3 恢复语义（collab 三表覆盖 + bump `SystemHistory.historyId`，见 §3.3）。
- **MinIO**：`cp -r backups/vX.X/minio/main_data/* .data/minio/` + `cp -r backups/vX.X/minio/shadow_data/* flowweb.data/minio/`
- **Redis**：`cp backups/vX.X/redis/dump.rdb "C:\Program Files\Redis\dump.rdb"`（Redis 恢复语义见 §3.1——禁手工重投）
- **代码**：`git checkout vX.X`（或 unzip 源码包）+ `cp backups/vX.X/code/config-files/api.env apps/api/.env` + `pnpm install`

### 设计原则

- **每层独立**：即使 Git 仓库损坏也能从 code/ 目录完整还原
- **双格式数据库**：`-Fc` 高效恢复 + 纯文本 SQL 兼容备选
- **完整存储层**：对象存储（MinIO）数据直接文件复制，不依赖工具导出
- **双重锚定**：Git tag + backup 分支防止误删
- **自文档化**：BACKUP.md 记录恢复步骤，无需外部知识

## 7 事故恢复顺序（十二步——磁盘还在时唯一的一条）

演练证明备份能在临时实例里读出来；**这一节才是把数据放回生产**。命令方向只有一套：**发布=正向三步**（`rm -rf X.prev` / `[ ! -d X ] || mv X X.prev` / `mv X.next X`），**回滚形态**（`rm -rf X.next && mv X X.next && mv X.prev X`）**只在 §7.1「中途回滚」出现，绝不用于发布**。runbook 有同款副本（同一 commit）；两处都要能逐条对上代码。

**先决：协作 spool 不在 PG 数据目录里，也不随 PITR 回滚。** 它的绝对路径由 `ecosystem.config.cjs:34` 写死（`COLLAB_SPOOL_DIR=/home/ubuntu/flowweb-data/collab-spool`）——`restore.lock` 就在这个目录下。段头 `historyId` 与 `SystemHistory` 不一致时启动**整段隔离、零帧回放**（`collab-spool.service.ts:17/350-358`）。

**两道闸都必须接上，缺一不可：**

- **闸一（historyId）**：`startCollabAfterLease`（`collab.gateway.ts:945`）在拿到 `scope='primary'` 租约之后才跑 `recoverScan`，init 尾 `replayAll` 把 `walSeq > pgSeq` 的帧写回 PG。**段头与库里的 `historyId` 相同时，这些帧会被接受**——所以 bump 必须发生在 API 进程启动之前。
- **闸二（`restore.lock`）**：`collab.gateway.ts:968-970` 只在 `restoreLockPresent()` 为真时才求值时间戳栅栏；为真且段比 `epochStartedAt` 新 → `recoverySuspect` → `wal_recovery_blocked` **启动失败、零回放**。**忘了 bump 时，这一闸就是唯一的拦截面。** 文件由运维写入，代码只读不写不删（`collab-spool.service.ts:543-546`）。

### 7.0 工序（十二步）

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

   **这 30 秒里不要跑任何 `pm2` 命令（含 `pm2 list`）**——`^(PM2|pm2) ` 会把它算成残留进程。pm2 把 God 进程的标题改成 `PM2 v…: God Daemon`，里面没有 `pm2-runtime`、也没有 `dist/main.js`——只锚 node 路径时 God 进程会漏过去，所以行首单列 `^(PM2|pm2) `。**进程检查只有这一条命令。**

   **锁的路径就是 `COLLAB_SPOOL_DIR` 本身**（`ecosystem.config.cjs:34` 写死），也就是 `restoreLockPresent()` 做 `stat(join(this.dir,'restore.lock'))` 的那个目录（`collab-spool.service.ts:543-546`）。**不在 owner 子目录里。**

2. **PG 仍能起来时**：用 postgres 用户 `SELECT pg_switch_wal();`，**等到刚切下来的那个段文件出现在 `/var/lib/postgresql/wal-archive`** 再继续。当前段还在 `pg_wal` 里、尚未归档时，只靠归档回放不到这段里的提交。
   **PG 已经起不来时**：把生产 `pg_wal` 里**尚未出现在归档目录**的段文件补进归档目录，**包含 `.history`**。**不要为了这一步去建复制槽**（`wal_keep_size=0` 实测）。

3. **在临时目录做 PITR。** 恢复目标时间用**事故前的 `timestamptz`**（带时区偏移，不用无时区本地时间字符串），或用演练那拍 `clock_timestamp()` 的返回值。演练用 `pause`；**真事故用 `promote`**。核对探针或业务表之后，按第 4 步 promote、checkpoint、停干净、剥掉恢复配置。

4. **真事故的收尾顺序（演练不做这一段）：**

   ```bash
   # 临时实例 recovery_target_action = promote
   sudo -u postgres psql -h /tmp -p 55432 -tAc "SELECT pg_is_in_recovery();"   # 等到 false
   sudo -u postgres psql -h /tmp -p 55432 -c "CHECKPOINT;"
   sudo -u postgres /usr/lib/postgresql/16/bin/pg_ctl -D /tmp/y7-pitr-drill-<ts>/data -m fast stop
   rm -f /tmp/y7-pitr-drill-<ts>/data/recovery.signal
   # 去掉 postgresql.auto.conf 里的 restore_command 与 recovery_target_*
   ```

   **暂停中的数据目录控制文件仍处在恢复态**——直接删 `recovery.signal` 就换进生产，生产库起不来。必须先 `promote` 到非恢复态，再停干净、再剥配置。**`pg_ctl` 走 `/usr/lib/postgresql/16/bin/pg_ctl` 全路径**（Debian 的这个二进制不在 sudo 的 `secure_path` 上）；演练实例的 socket 在 `/tmp`（§3.8 的 `unix_socket_directories = '/tmp'`），所以 `psql` 都要带 `-h /tmp`。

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

   **bump 只能走 `sudo -u postgres psql` 的 peer 连接**——备份角色 `flowweb_backup` 是只读的（`pg_read_all_data`，无 `pg_write_all_data`），用它跑 DO 块会权限失败、事务进不去。

   **`CollabLease` 行可以不存在——缺行是成功。** `attemptAcquire` 先 `INSERT … ON CONFLICT (scope) DO NOTHING` 再抢（`collab-lease.service.ts:147-163`），缺行会被它自愈。**行还在且 `owner` 非空才是失败。** `epoch` 列保留，继续单调增加；**不 DELETE 租约行、不改 `epoch`**。行还在时，下次 `attemptAcquire` 会 `epoch + 1`；行不在时，启动会插入 `epoch = 0`——旧进程已经确认退出，这个回绕可以接受。

   **为什么租约行必须一起清**：换上去的数据目录带着**目标时刻**的 `CollabLease` 行。`attemptAcquire` 的 CAS 只在 `owner IS NULL`、`owner` 是自己、或 `expiresAt < now()` 时才能拿走 primary。恢复出来的行若 `expiresAt` 还在墙钟未来，新进程会一直 `ready=lease-*`。**「等 15 秒让租约过期」只属于「库还没换、放弃恢复、重新 `systemctl start`」那一条**——换上去的行不继承它；**成功路径以这段 SQL 清租约为准**。

   **异常即回滚，锁保持，unit 保持停止。**

   **这一 bump 会隔离哪一小段帧**：目标时刻之前**已经 fsync、但还没刷进 PG** 的 spool 帧。产品上这段的上限就是 `maxDebounce=ceil(2000×1.5)=3000ms`（`collab-server.factory.ts:14-22/38-39`；runbook `:334` 的 SIGKILL 丢数据窗契约值）。**实现时按整段隔离做，不做按时间挑帧回放。** 不一致的段由 `adoptSilentForeignSegments` 排除（`collab-spool.service.ts:765-780`：`bad-header`/`history-mismatch`/`violation`/`truncate-failed`/`unproven-tail` 不收养，并写 `.quarantine` sidecar）；**不使用 `--adopt-wal`，spool 目录留在原地，不删段。**

8. **只读比对迁移名集合，禁止 `./deploy.sh full` 与 `./deploy.sh api`。**

   **为什么禁**：`cutover_api` 在重启之前跑 `npx prisma migrate deploy`（`deploy.sh:172`），随后 `pm2 startOrReload`（`deploy.sh:187` 与 `deploy.sh:189`）。unit 的 `ExecStart` 是前台 `pm2-runtime`——`systemctl stop` 之后这条 pm2 命令会另起一个**不归 unit 管**的进程。此时第 7 步已换 `historyId`，但**队列还在**：worker 会把事故 job 写进新代，段头栅栏不再隔离它们。而且 `deploy_api` 的上传段在 `cutover_api` 之前就已经把 `src` 换上线（`deploy.sh:354`）、清空并替换 `prisma/migrations`（`deploy.sh:363`），`dist`/`shared dist` 要到第 ④ 步才换——停在 `cutover_api` 之前 return 的路径只有 `--bits-only`。

   **`assertSchemaGenerationDiscipline` 也兜不住**：它只比 `CanvasDoc.schemaVersion` 与代码常量（`canvas-doc-update.repository.ts:1435-1446`）——**不看 Prisma 迁移、不看表上有没有列；`generation > 0` 而库里缺列时断言放行。** 对齐手段是下面的迁移名集合，**不是给这个函数加垫片**。

   做法：

   ```bash
   # ① 恢复库已完成迁移（只读；deploy.sh 在操作者机器上跑，SELECT 打在 ssh 远端的服务器 5432，两边都剥 \r）
   ssh -i "$KEY" "$SERVER" "sudo -u postgres psql -d flowweb -p 5432 -tAc \"SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name;\"" | tr -d '\r' | sed '/^$/d'
   # ② 服务器上当前发布物的迁移目录（操作者先比对的是这个）
   ssh -i "$KEY" "$SERVER" "ls -1 /home/ubuntu/flowweb/apps/api/prisma/migrations" | grep -v migration_lock | sort | tr -d '\r' | sed '/^$/d'
   # ③ 工具侧准入用：$BITS_SRC（worktree）的迁移目录（下一句「工具的准入」比对对象）
   ls -1 "$BITS_SRC/apps/api/prisma/migrations" | grep -v migration_lock | sort | tr -d '\r' | sed '/^$/d'
   ```

   - **操作者先比**：恢复库与**服务器上当前发布物**的 `apps/api/prisma/migrations` 目录名排序后的列表**集合全等** ⇒ 什么都不部署，直接跳到第 9 步。
   - **不等** ⇒ 本地 `git worktree add --detach /tmp/y7-bits <集合全等的那个修订>`，在 worktree 里安装并构建，再 `./deploy.sh api --bits-only --migration-head <该修订排序后的最后一项> --bits-src /tmp/y7-bits` 上传。该函数**在 `preflight` 之前分派返回**：不跑 preflight，不跑 migrate，不调用现有 pm2 行，不 `systemctl`；**工具侧先做只读比对**——本地叶子比对（任何 `ssh` 之前）过了，先 `ssh` 确认 `flowweb-pm2` 为 `inactive`，再 `ssh` 只读打**服务器上的恢复库**，不等即退、不做任何写；上传前再过与 `deploy_api` 相同的磁盘水位。**api、shared、web 的本地构建都在第一份 `tar` 之前**；四目录只上传到 `dist.next`/`packages/shared/dist.next`/`prisma.next`/`src.next`，再在同一个 `set -e` 远程脚本里一次性换上，换完再换五个清单文件（先 `cp` 成 `.prev`）、原样接 `deploy_api` 的条件 install。**web 的解包和换上仍是条件 install 之后的两次 `set -e` 的 `ssh`**——解包一条（只解到 `dist.next`）、换上一条（正向三步），中间没有「`&&` 链断掉、分号后面的换目录照样执行」的路径。
   - **工具永远用含 `--bits-only` 的这份 deploy.sh**——`deploy.sh:16` 会 `cd` 回它自己的仓：检出的旧修订里没有这个旗标（旧脚本会 `migrate deploy` 再 `pm2 startOrReload`），绝对路径跑新脚本也会 `cd` 回新仓，产物全部读 `--bits-src`。
   - **条件 install 完成后，函数内再做同一次只读 `ssh` SELECT 比对**；仍不等 ⇒ **unit 保持停止，`restore.lock` 保持不删**、退出 1。**不拿当前 HEAD 去盖一个更老的库。**
   - 服务器 `/home/ubuntu/flowweb` 没有 `.git`——切发布物只能本地用该修订 `--bits-only` 上传，不能 `git checkout`。**不要把迁移笔数写死。**
   - `--bits-only` 的准入：**只允许配 `api`**（配 `--rollback` 或 `web`/`full`/`ffprobe` 直接退出 1，校验在旗标解析之后、`case "$MODE"` 之前）；**`api)` 分派一行**——`--bits-only`/`--rollback`/正常三分支写在同一个 `api)` 行内，**不能把 `api)` 拆成第二行**：`check-ecosystem.mjs:198` 的 `/api\)[^\n]*ROLLBACK/` 用 `[^\n]` 不跨行，拆两行会让批末 `pnpm verify` 红。**`case` 只改 `api)` 这一支，其余分支（`full`/`web`/`ffprobe`）不动。** `--bits-src <绝对路径>` 缺省=脚本所在仓；**传相对路径会被拒**（`deploy.sh:266` 只认 `/` 开头，相对路径直接退出 1——`deploy.sh:16` 的 `cd` 会把相对基准挪回脚本仓）。`--bits-src` 不配 `--bits-only` 时退出 1；`$BITS_SRC` 迁移目录排序末项必须等于 `--migration-head`，否则什么都不上传、不连服务器；远端先验 `flowweb-pm2` 为 `inactive`；上传前过 85% 磁盘水位（`df --output=pcent /` 的 `USED` 不是整数或 `>85` 即退出）。

   **正向三步（发布形态，不是回滚形态；每个目录都相同，三步用分号配 `set -e`）：**

   ```
   rm -rf X.prev
   [ ! -d X ] || mv X X.prev
   mv X.next X
   ```

   **不要收成一条没有大括号的 `&&` 链**：`rm -rf X.prev && [ ! -d X ] || mv X X.prev && mv X.next X` 在旧目录不存在时会短路，新目录换不上去。回滚形态（`rm -rf X.next && mv X X.next && mv X.prev X`）只在 §7.1 使用——把它当发布命令会先删掉刚上传的 `.next`、再把旧目录搬回原处，脚本退出 0 但什么都没换。

   **条件 install 原样抄 `deploy.sh` 里按 `.installed-lock-sha` 判断的那段**（`--bits-only` 侧=`deploy.sh:309-320`；`deploy_api` 侧=`deploy.sh:367-376`）：`$BITS_SRC` 的 `pnpm-lock.yaml` 的 sha 与服务器 `.installed-lock-sha` 相同就只 `npx prisma generate`；否则 `pnpm install --frozen-lockfile`、`npx prisma generate`，再写回 `.installed-lock-sha`（`LOCK_DONE` 读回来也剥 `\r`——不剥会把 lockfile 实际未变判成不等，每次事故都重跑 `pnpm install`）。**运行时依赖在服务器 `node_modules`，`prisma generate` 也靠它**——只换 dist/src/prisma/shared 时，坏迁移回退后旧 dist 会配上新依赖。**不跑 migrate，不调 pm2，不 `tar scripts/`**（`--bits-only` 不覆盖 `scripts/`，否则旧修订会把 `clear-bull-prefix.mjs` 冲掉），**不传 `ecosystem.config.cjs`**，**不调用 `deploy_web()`**（web 在 `$BITS_SRC/apps/web` 里用与 `deploy_web` 相同的 `rm -rf dist && npx vite build` 构建，解包与换上是两次 `set -e` 的 `ssh`；web 上传不重启 API）。

9. **清掉 `REDIS_URL` 指向的库里的 `bull:*`，扫到空为止，再启动 unit。**

   PITR 只倒 PG；worker 的画布写入不走 spool 回放，走 `CollabWritePort.withDoc`（`collab-write.port.ts:40`）进 API 上正在服务的 Hocuspocus 文档，并记成新 `historyId` 下的新帧。队列里若还留着目标时刻之后的 job，worker 一起来就会把那次事故重新写进刚恢复的库。`intent-reconcile` 的权威是**恢复后的 PG 行**，不是 Redis 里的 job 状态。

   ```bash
   # 服务器 apps/api/.env 没有 REDIS_URL= 键（只有 REDIS_HOST/REDIS_PORT，应用走 env.ts 默认值），
   # 事故窗必须显式传：REDIS_URL=redis://127.0.0.1:6379/0 node scripts/clear-bull-prefix.mjs
   # （脚本自身仍保持「环境与 .env 都没有就 exit 2」的 fail-closed）
   cd /home/ubuntu/flowweb && REDIS_URL=redis://127.0.0.1:6379/0 node scripts/clear-bull-prefix.mjs
   ```

   - **脚本自己找 `REDIS_URL`，不依赖 systemd 环境**（这一步是 `systemctl stop` 之后手工执行，systemd 的环境注入不在）：环境变量已有 `REDIS_URL` 就用它；没有则从 `apps/api/.env` 读 `REDIS_URL=` 那一行放进进程环境（不打印口令）；文件里也没有则退出 2。口令不补进命令行或 shell 历史。
   - 从环境里的 `REDIS_URL` 用 `URL` 解析**库号和口令**（无库号落到 0；无口令不设 auth），只 `SCAN`/`DEL`，**拒绝任何 flush**（脚本源码含注释、字符串不得出现 flush 两词——注释写「禁止整库清空」）。**不能一边 SCAN 一边 DEL**——哈希表扩容时会漏键。unit 已停、没有新写入，所以**循环到一整轮 `SCAN MATCH bull:*` 结果为空**为止；最后再扫一次，**末次复查要把游标走回 `'0'` 的一整轮**逐页判空（空页且游标非 0 时后面还有键），计数不是 0 就退出非 0。
   - **只在 unit `inactive` 时跑**：unit 还在跑时 worker 会继续写入，循环也停不下来。
   - **不要按 `queue.constants.ts` 点名删**：`execution-daemon.module.ts:63-64` 还有 `subscription-expire` 与 `subscription-grant-credit`，`team.module.ts:24-25` 还有 `team-recharge-close-expired`/`team-recharge-active-query`，`storyboard.constants.ts:5` 还有 `stitch`。前缀 `bull` 是 `app.module.ts:57` 与 `worker.module.ts:141` 写死的——**按前缀清才覆盖得全**。
   - **禁止 `FLUSHDB`**：同一 URL 上还有认证用的键。
   - **红线（2026-12-01 本机误清事故）：禁止对 `localhost:6379` 或任何真实 Redis 实例运行 `clear-bull-prefix.mjs`。** 只允许单测夹具（注入 `scan`/`del`）或临时端口（**≥16399**）的 Redis。当日复审者按本工序在开发机上对 `localhost:6379` 实跑，删掉 137 个 `bull:*` 键，`dump.rdb` 已被 95 字节空快照覆盖且无 AOF，不可恢复（只伤本机 dev，生产无影响）。本工序第 9 步的落点只有服务器 `127.0.0.1:6379`，且 unit 必须已 `inactive`——开发机上没有「事故第 9 步」这个场景，不跑这个脚本。

   `repeatable`（订阅两条、`temp-cleanup`）在 `onModuleInit` 重建（`subscription-scheduler.service.ts:12-29`、`temp-cleanup.scheduler.service.ts:13-22`），清掉只丢被打断的一次窗口。**清掉的一次性 job 不重投；执行类意图以恢复后的 PG 行为准。**

10. **删锁，紧接着启动 unit。**

    ```bash
    rm /home/ubuntu/flowweb-data/collab-spool/restore.lock
    sudo systemctl start flowweb-pm2
    ```

    **`rm restore.lock` 只放在 `systemctl start` 的上一行**，且必须在迁移集合已经相等、`bull:*` 已经扫空之后。bump 已经提交而锁还在时，磁盘上的旧段比新的 `epochStartedAt` 旧，时间戳栅栏不会误伤这一次启动；`history-mismatch` 会隔离旧段。锁若留过这次启动，之后新写的段会比 `epochStartedAt` 新，下一次正常重启会被栅栏打成 `wal_recovery_blocked`。**所以锁必须在启动前删掉，不能再早。**

11. **等服务就绪、装回 cron。** 等 `/api/ready` 为 ready，且 `CollabLease` 的 `scope='primary'` 的 `owner` 是新进程之后，再 `crontab /home/ubuntu/backups/crontab.bak-<ts>`。**不手工重投任何 job。**

12. **MinIO 不随 PG 回滚。** 同盘上的误删和覆盖按对象键查版本；整盘丢失与 PG 同一条，本批登记为未设防。**本批不加自动回滚对象的步骤。**

**两条路径的选择**：**优先走 PITR**。`pg_restore -c --if-exists` 只用于**目标时间已经早于两份 base 所覆盖的 WAL**。**逻辑恢复要保留 dump 里的属主**（这样表仍归 `flowweb`）；`--no-owner --no-acl` **只用于丢弃的演练库**。逻辑恢复只在目标时间早于两份 base 所覆盖的 WAL 时使用；**恢复目标必须是临时集群，不是生产 5432**——`sudo -u postgres pg_restore -h /tmp -p 55433 -d flowweb ~/backups/daily-<ts>.dump`；临时集群自建 `flowweb` 角色，`pg_restore` 用 postgres 执行并保留属主。

### 7.1 中途回滚点（事故工序做到一半时）

事故工序是**单向的**，但每个落定点之后都有明确的可逆动作。

| 已执行到 | 已发生的副作用 | 回滚动作 |
|---|---|---|
| 工序第 1 步已摘 cron、`systemctl stop flowweb-pm2`、写 `restore.lock`，**库未动** | 服务停；cron 已摘；spool 有锁文件 | `rm restore.lock` + `systemctl start flowweb-pm2` + `crontab crontab.bak-<ts>`。库没动，段头与库仍一致，安全 |
| 工序第 2 步的 `pg_switch_wal`（或补 WAL）已完成，**未换数据目录** | 多了一段归档 | 无需回滚（多一段归档无害）。按需删锁 + `systemctl start flowweb-pm2` + 装回 cron |
| 工序第 5 步的 `main` 改名已完成，**新目录未就位或 PG 未起** | 生产数据目录名变了 | `mv main.pre-restore-<ts> main` + `chown postgres:postgres` + `systemctl start postgresql`；**删 `restore.lock` 前先确认库是原库**（原库意味着 `historyId` 未换，锁必须清掉，否则启动会 fail-closed） |
| 工序第 7 步的 DO 块已提交，**unit 未起** | `historyId` 已换代；租约行已清 | **不可逆**。旧 spool 段已判定为旧代，只能向前。此时照样删锁 + `systemctl start flowweb-pm2`；**不要试图改回 `historyId`**（那会让旧段重新可被收养） |
| 工序第 8 步已用 `--bits-only` 覆盖了发布物，**unit 未起** | 服务器上的 dist/prisma/src/shared dist、五个清单文件已是旧修订那一份；条件 install 若已跑，`node_modules` 也已跟着换 | **先看每个目录的状态**：`X` 与 `X.prev` 同时在，才用**回滚形态（只在这一行使用，绝不用于发布）**——`rm -rf X.next && mv X X.next && mv X.prev X`：先把当前那一份挪到 `.next`、再把 `.prev` 搬回来，`.next` 里保留的是刚换上的那一份。`X` 已经不在、只剩 `X.prev` 时，执行 `mv X.prev X`。`packages/shared/dist`、`prisma`、`src` 同款。五个清单文件同样从各自的 `.prev` 搬回。**install 若已执行**：搬回清单后，在服务器上按搬回的 `pnpm-lock.yaml` 重跑 `pnpm install --frozen-lockfile` 与 `cd apps/api && npx prisma generate`，再 `sha256sum pnpm-lock.yaml \| cut -d' ' -f1 > .installed-lock-sha`（不经 deploy.sh，不起 unit）。**不执行 `rollback_api` 里的 `pm2 startOrReload`**。bump 之后同样不改回旧 `historyId` |
| 工序第 9 步的 `clear-bull-prefix.mjs` 已执行，**`systemctl start` 未执行** | 队列为空 | 不可逆但无害：repeatable 在 `onModuleInit` 重建；被清掉的一次性 job 由 `verifyActive` 按 PG 行收敛 |

**红线**：bump 提交之后不要「回滚到旧 `historyId`」、不要「把旧 spool 段放回去」。这两件都会把已回滚的帧重新变成可回放。

### 7.2 实弹预演（四段，V9 取证面）

演练只按下面这张表写。**它证明的是工序能跑通、命令形态与代码锚对得上，不是「生产恢复成功」。**

| 段 | 对象 | 做法 | 结束状态 |
|---|---|---|---|
| A 停止证明 | 生产 unit | 摘 cron（空表 `\|\| true`，有内容才 `crontab -r`）→ `systemctl stop flowweb-pm2` → 立刻写 `restore.lock` → 连续 30 秒 `ActiveState=inactive`，且下面那条进程检查为空 → 删锁 → `systemctl start` → ready → 装回 cron | unit 在跑，锁已删 |
| B 锁探针 | 生产 unit，不 bump | 先看 spool。没有当前代、且 `lastWriteAtMs` 严格大于 `epochStartedAt` 的段：记「第二闸本次无对象」，本段到此结束。有对象：先 `systemctl stop`，再写锁，再 `systemctl start`，断言 `/api/ready` 非 ready 且日志有 `wal_recovery_blocked`，再 `systemctl stop`、删锁、`systemctl start`、ready。不 bump、不清生产队列、不换数据目录 | unit 在跑，未改 historyId，未清队列 |
| C SQL | 55432 另起的可写实例（pause 演练实例停掉并删目录**之后**另起；**起之前确认 `ss -tln \| grep -q ':55432 '` 为空**） | 复制一份已转正的 `base-*`，**删 `postmaster.pid`，保留 `backup_label`**；**不放 `recovery.signal`，不写 `restore_command` 和 `recovery_target_*`**（备份一致性恢复结束后实例自己可写——`pause` 态的 55432 是只读 hot standby，DO 块的 UPDATE 会报 `25006`）；自带 `hba_file`/`ident_file`，端口 55432，**socket 目录 `/tmp`（`unix_socket_directories = '/tmp'`，psql 用 `-h /tmp`）**，只听 `127.0.0.1`。只用 postgres 跑 DO 块（`target_port` ≠ 5432），**三份 SQL**：①原文 DO——提交后断言 `historyId` 已变、`scope='primary'` 的 `owner` 为空；②把 `WHERE id = 1` 改成 `WHERE id = 2` 跑一份——必须 RAISE、`historyId` 与执行前相同（零行回滚）；③先把 `owner` 写成非空、`expiresAt` 拨到未来，再跑一份去掉 `SET owner = NULL`、只留 EXISTS 检查的 DO——必须 RAISE、`historyId` 不变，然后再跑原文 DO、断言 `owner IS NULL`。第 8 步的迁移集合比对在这里只做只读 SELECT；`--bits-only` 只做文本锚与测试，不在生产产物上覆盖。生产库不碰，生产 `DATABASE_URL` 不指向 55432。做完停实例、删目录 | 生产库未碰，实例目录已删 |
| D 清队列 | 服务器 Redis | 先 `systemctl stop flowweb-pm2` 并确认 `inactive`。跑 `clear-bull-prefix.mjs`（脚本测试先绿才允许这一步；2026-12-01 窗口实跑时这台机是 `dev-test`、无用户数据，因此可直接扫空。**2026-12-05 已改档 `production`**——再演练或事故时须先确认无在飞付费 job、且已按事故工序摘 cron，不能用「dev-test」当清空理由）直到 `bull:*` 为 0。再 `systemctl start`，等 ready。不重投 job | unit 在跑，队列已空 |

段 A 的进程检查只有这一条命令：

```
ps -eo args= | grep -Eq '^(PM2|pm2) |^(node|/usr/bin/node|/usr/bin/pm2-runtime)( .*)?(pm2-runtime|dist/main\.js|dist/main-worker\.js)'
```

55432 / 55433 的备份演练不在这四段里起 API，不把生产 `DATABASE_URL` 指到 55432。DO 块与清队列分开证明：DO 块在另起的可写实例（段 C），清队列在服务器 Redis 且 unit 必须是 `inactive`——对已 active 的 unit 再 start 是空操作，锁不会被重新读。

**锁探针的代码前提**：`shouldQuarantineSegment` 只在 `lastWriteAtMs > epochStartedAtMs` 时置 `recoverySuspect`；`historyId` 不匹配只隔离段、不拒启动。**没有比 `epochStartedAt` 新的当前代段，就记「第二闸本次无对象」，不记通过，也不许往 spool 里造段**。探针**不 bump、从 `systemctl stop` 开始**：对已 active 的 unit 再 start 是空操作，锁不会被重新读。

### 7.3 客户端侧（已有裁定路径，本批不改协议）

`handleClientOutdatedRecovery`（`apps/web/src/stores/canvasCollabRuntime.ts:983-1003`）三档：

1. **收到 4406**：**先导出信封**，再清内存里的 `knownHistoryId` 和 `localStorage` 的 `collab:history-id`；`holdLocalDbIfDirty('client-outdated')` 为真就留下本地库、不走 `purgePidDbFamily`，为假才清。
2. **无本地差分**：`handleVersionTerminal` 强刷之后，从恢复后的库装载。
3. **有本地差分**：本地库留下，强刷后可能把恢复点之后的本地编辑并回画布——这是既有 hold 契约，**不是恢复失败**。

强刷两档都不阻断。本批不改客户端代码。
