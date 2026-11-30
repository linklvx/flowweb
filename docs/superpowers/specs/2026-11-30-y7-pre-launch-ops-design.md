<!-- doc-status: draft | created: 2026-11-30 | v3 按用户 2026-11-30 绑定方案重写（A–J 不再重开；v2 的落地步骤被否：WAL 目录属主/权限不可写、base 用 -Ft 与恢复步骤对不上、5min RPO 的操作定义缺失）。v2= b2e02996、v1=b39f39c4 均为作废记录 -->

# Y7 上线前运维批 设计 spec v3

> **一句话定义（总目录 Y7 行收口定义，逐字采用）：** 一台 4C / 3659MB 的单机，库 dump 约 225KB，协作拓扑已经钉死为单实例加 PG 租约。本批要让这台机器在误删、坏迁移、磁盘还在的前提下能恢复，并且门禁与运行口径和这台机器一致。
>
> **本批只解决一件事**：磁盘还在时，误删、坏迁移、误 DROP 能恢复；门禁和内存口径改成这台 4C / 3659MB 单机的事实。协作拓扑维持单实例 + `CollabLease`。**主机整盘丢失继续登记为未设防**，`trafficTier` 维持 `dev-test`。
>
> **v2 被否的三处落地缺陷**：①WAL 归档目录放在 `/home/ubuntu/wal-archive` 且未定属主/权限——`archive_command` 由 `postgres` 系统用户执行，归 `ubuntu` 且 755 时写不进；按旧文档 `chown postgres:postgres` 且 700 时 `ubuntu` 的 cron 删不掉旧段。②基础备份用 `pg_basebackup -Ft -z` 产出 `base.tar.gz`，没有可直接启动的数据目录，`backup_label` 在包内，`START WAL LOCATION` 解析落空，且 v2 恢复步骤写的是 `cp -a`。③v2 只写了两条 cron（无基础备份日程），且把 `1024+1024+77` 当稳态预算——与本仓 `ecosystem.config.cjs:3-5` 写死的口径相反（`max_memory_restart` 是单进程重启线，两个上限不能相加进稳态预算）。

---

## §0 本批定义与裁定基线

### 0.0 立项纪律十一条对照（v8.3；逐行指向真实节号）

| # | 条 | 本批落点 |
|---|---|---|
| 1 | 基线快照表 | §1（行号/实测全为 2026-11-30 实锚，基线 HEAD=`00378d10`；服务器数字沿用 spec 内实测，本版未重新登录） |
| 2 | 删除类五行 census | §11.1（两个删除对象：`nice` 字段族、`pitr-template.conf` 旧 `archive_command`；另有一个文件退役见 §11.4） |
| 3 | 出口判据+回滚+冻结契约 | 出口=§9；回滚=§8；冻结契约=§0.3 |
| 4 | 禁垫片 | §0.3 1/2/6；不新增兼容分支、不保留双源 |
| 5 | 门禁先红 | §9 每行「红相」列；今天的红相已在 §1.1/§1.2 实测在盘 |
| 6 | RPO/RTO+观测面+CI 载体 | §15（RPO 定义见 §3.5；观测=§4；载体=§15.3） |
| 7 | 门禁载体声明 | §15.3 表 |
| 8 | 运行面三件套 | §5（改内存上限 1150M→2200M、删 `nice`；**不改**进程定义与关停时长） |
| 9 | 无预算同步工作 | §3.4（归档与 base 备份均为 PG 后台/cron 独立进程；磁盘预算 4.6GB/天上限、WAL 稳态 ≤10GB） |
| 10 | 探针前置+失败分支推演 | §10 |
| 11 | 修改类冲击面清点 | §11.2（逐文件给消费点；plan 阶段按符号 grep 落实） |

### 0.1 十项裁定（A–J，不再重开）

| 项 | 裁定 |
|---|---|
| A 多实例 | **关闭**。`instances: 1` 维持。触发线 `RSS>600MiB 持续 15min`、`loadedDocs>40`、`部署窗不可接受`；触发后连 E41 四处一起另立 |
| B pm2 | **不拆 pm2，不改 `deploy.sh` 的 pm2 调用**。`nice: 10` 五处一起删。`MemoryMax` 改 2200M |
| C 范围 | charter 四项进本批；gate-collab 六例另立 |
| D A3 SETTLED | 归资金域下一份 spec，不进本批 |
| E `MIN_TOTAL` | 另立。代码现值 276（`scripts/check-int-coverage.mjs:42`） |
| F 微信支付商户 IP | 支付域单独待办 |
| G T34 六份 manifest | 不进本批。`trafficTier=production` 之前单独重认证 |
| H `flowai` | 允许 `mc version info`；禁止 PUT/删除/覆盖；三态实证只用 `flowai-versioning-probe` |
| I `check-gate-evidence` | 挂 `deploy.sh` preflight，按 `trafficTier` 分档 |
| J `trafficTier` | 本批维持 `dev-test` |

### 0.2 v2 可直接沿用（本版不重议）

`archive_command` 的「一致才跳过、不一致必须失败、先 `.tmp` 再 `mv`」；`archive_timeout=300`；base 留 2 份、dump 留 14 份；`flowai` 只读、三态只在 `flowai-versioning-probe`；`nice: 10` 五处一起删；`decideGateEvidence` 与 `decideCharter` 同档；权限中途变更标已完成。

### 0.3 冻结契约（本批不可越）

1. **不改 `instances: 1`**；不动 `deploy.sh` 中任何 pm2 调用。
2. **不对 `flowai` 做写操作**；只允许 `mc version info`。
3. **charter 四项的 `passed` 必须由新机证据支撑**（观察日晚于 2026-11-14，JSON 引用 `gate-evidence/` 路径）。旧机 2026-11-11 正文只作历史段保留。
4. **`trafficTier` 本批不改**（改档前置见 §12）。
5. **不重认证六份 manifest**（G 裁定）；`check-gate-evidence` 在 production 档仍红是**预期**。
6. **new evidence 正文不得出现「证据作废」四个字**——`decideCharter` 是整段 `includes` 检查，解释句里带上这四个字也会被判伪造。
7. **恢复演练不碰生产数据目录**：临时实例 + 临时端口 + 临时目录，演练完删净。
8. **不建复制槽**——槽在无人消费时会把 `pg_wal` 钉死。

### 0.4 本批交付七块

| 块 | 内容 |
|---|---|
| **Y7-1** | 逻辑备份 + 基础备份 + 巡检三条 cron（先 `mkdir -p .data`） |
| **Y7-2** | PITR：drop-in 配置 + 归档目录（`postgres:walarchive` 2770）+ 三件保留 |
| **Y7-3** | charter 四项用新机证据重取 |
| **Y7-4** | `MemoryMax=2200M`；`nice: 10` 五处删除 |
| **Y7-5** | `decideGateEvidence` 挂 preflight 按档分档 |
| **Y7-6** | 总目录 Y7 行销账 |
| **Y7-7** | runbook 面（§1.1/§5/§6/§9.2/§12/§13/§15） |

---

## §1 基线快照（2026-11-30 实测，基线 HEAD=`00378d10`）

### 1.1 仓库面

| 锚 | 事实 |
|---|---|
| `docs/superpowers/specs/2026-11-26-y6-snapshot-restore-design.md:7` | Y7 启动条件=「裸机部署拓扑定案之后另立」——已满足 |
| 同上 §10.2② | MinIO `--live` 重做前不得打 `flowai`（本批按 H 收窄为「禁写、允许只读」） |
| `scripts/production-charter.json:4` | `"trafficTier": "dev-test"` |
| 同上 `:13/21/29/37` | 四项 `status: pending`，evidence 以「证据作废 2026-11-29」开头 |
| `scripts/lib/gate-decision.mjs:41` | `CHARTER_TIERS` 三档单源 |
| `:42` | `CHARTER_VOID_MARKER='证据作废'` |
| `:44-72` | `decideCharter`：作废标记只允许 `pending`（`:53-61`，任何档执法）；非 production 档对 open 项放行；production 档 open/裸 waived 即 fail |
| `deploy.sh:58-88` | `preflight()`：`:63` 脏树 exit 1、`:65` 非 origin/master 祖先 exit 1、`:86` charter 门、`:87` gate-collab 门；`:70-71` `--skip-preflight` 整段跳过 |
| `scripts/check-gate-evidence.mjs:17-24` | 六份 manifest |
| 同上 `:40-68` / `:76-105` | 纯判据 / `main()` 无档位分支，违规即 exit 1 |
| `ecosystem.config.cjs:3-5` | **口径纪律原文**：「`max_memory_restart` 是**单进程重启触发项**（上限口径），不是内存预算项——**两进程上限不可相加**进稳态预算判据」 |
| 同上 `:46` | `nice: 10` |
| `scripts/check-ecosystem.mjs:4/135/240` | nice 的头注释 / `app.nice===10` 断言 / OK 串「worker nice=10」 |
| `scripts/check-ecosystem.test.mjs:3/17/109-113` | nice 头注释 / fixture / 专测整块 |
| `deploy/flowweb-pm2.service:13-14/35-36` | 1150M 算式注 / `MemoryMax=1150M`、`MemorySwapMax=128M` |
| `deploy/postgres/pitr-template.conf:6/16-23` | 版本注 16.14 / 四参 + 待裁语义 |
| `scripts/pg-dump-daily.sh:5-6/18` | cron 注释形态 / `KEEP_DAILY=14` / 只删 `daily-*` |
| `scripts/check-collab-health.mjs:8-9` | 状态持久化 `.data/collab-health-last.json` + 首跑 `insufficient-samples` + 计数回落重基线 |
| 同上 `:76` | `nextLast.counters = {...(last?.counters ?? {})}` |
| 同上 `:449/492` | `lastPath` / 写回 |
| 同上 `:519-520` | `readEnvFile(...ENV_KEYS)` / `stateDir = ROOT/.data` |
| `scripts/check-collab-health.test.mjs` | 41 用例；**3 处 `deepEqual(findings, [])`（`:266/416/426`）** |
| `deploy/nginx/collab-location.replace.conf:15` | `proxy_read_timeout 300s` |
| `apps/api/src/config/env.ts:149-219` | `COLLAB_*` 全族在 zod schema |

### 1.2 新机面（`ubuntu@43.142.181.215`，2026-11-30 实测；本版未重新登录）

| 项 | 实测 |
|---|---|
| 内存 / 磁盘 | 3659MB（available 2522MB）/ 69G 已用 7.5G（12%） |
| PG | 16.15；`data_directory=/var/lib/postgresql/16/main`；`config_file=/etc/postgresql/16/main/postgresql.conf` |
| PG 参数 | `wal_level=replica` / `archive_mode=off` / `archive_timeout=0` / `synchronous_commit=on` / `fsync=on` / `full_page_writes=on` |
| PG 二进制 | `pg_dump`、`pg_basebackup`、`pg_archivecleanup`、`psql`、`cmp`、`cp`、`mv` 均在 `/usr/bin`（`cmp`/`cp`/`mv` 在 `/usr/bin` 亦在 `/bin`） |
| **`conf.d`** | `/etc/postgresql/16/main/conf.d/` **已存在**（`postgres:postgres 755`），且 `postgresql.conf:818` 有 `include_dir = 'conf.d'` |
| **`pg_hba.conf`** | **已有** `host replication all 127.0.0.1/32 scram-sha-256`（DSN 走 127.0.0.1） |
| **角色** | `postgres` `repl=true super=true`；`flowweb` `repl=false super=false`，**无 pg_monitor 成员关系** |
| `crontab -l` | `no crontab for ubuntu`；root 仅腾讯云 stargate |
| `~/backups/` | 只有 3 份 `pre-migrate-*.dump` + 证书备份；**无 `daily-*`** |
| `/home/ubuntu/wal-archive` | 不存在（本版改到 `/var/lib/postgresql/wal-archive`） |
| `/home/ubuntu/flowweb/.data` | **不存在** |
| `/var/lib/postgresql` 链路 | `/`、`/var`、`/var/lib`、`/var/lib/postgresql`、`/var/lib/postgresql/16` 均 755 可穿越；`/var/lib/postgresql/16/main` 是 700（归档目录是它的**兄弟**，不是子目录） |
| MinIO | `flowai` 版本化 enabled（开启者未知）；`mc` 在 `/usr/local/bin/mc` |
| `.env` 媒体路径 | `FFMPEG_PATH`/`FFPROBE_PATH` 已指向 `/usr/local/bin`（旧机 Windows 残留已消失） |
| `node` | `/usr/bin/node` v22.23.5 |
| DSN | `postgresql://flowweb:***@127.0.0.1:5432/flowweb` |

### 1.3 五条落地事实（v2 漏掉，v3 必须处理）

**① `.data/` 不存在 → 三条 cron 都会静默失败。** `check-collab-health.mjs:520` 的 `stateDir=ROOT/.data`，`pg-dump-daily.sh:5` 的 cron 注释也是 `>> .data/pg-dump-daily.log`。安装任何 cron 之前必须 `mkdir -p`。

**② `nice: 10` 被五处钉死。** 删字段不删断言会让 `pnpm verify` 红：`ecosystem.config.cjs:46`、`check-ecosystem.mjs:4/135/240`、`check-ecosystem.test.mjs:3/17/109-113`。runbook `:75` 现在写「`nice:10`+断言保留为结构意图，**禁删**」——那是 T32 留给 Y7 的话，与裁定 B 冲突，同批改写。

**③ 线上 nginx `/collab` 与仓内片段逐行一致**（`proxy_read_timeout 300s`、`proxy_send_timeout 300s`、`access_log off`、`proxy_buffering off`、五条 `proxy_set_header`）。本批零动作，只留 `nginx -T` 证据。

**④ `flowweb` 角色 `rolreplication=false` 且不在 `pg_monitor` 里。** `pg_basebackup` 需要 REPLICATION；巡检读 `pg_stat_archiver` 需要 `pg_monitor`（或 superuser）。`pg_hba` 已有 `host replication 127.0.0.1/32 scram-sha-256`，**无需加行、无需 reload**（v2 曾预设需加 pg_hba 行并 reload——v3 实测确认不需要）。

**⑤ `conf.d` 目录与 `include_dir` 都已存在。** drop-in 直接放 `/etc/postgresql/16/main/conf.d/99-y7-pitr.conf` 即生效，**不必改发行版 `postgresql.conf`**。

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
mkdir -p /home/ubuntu/flowweb/.data     # 必须先建——三条 cron 的重定向目标
```

```
*/5 * * * * cd /home/ubuntu/flowweb && /usr/bin/node scripts/check-collab-health.mjs >> .data/collab-health.log 2>&1
17 3 * * * cd /home/ubuntu/flowweb && PATH=/usr/bin:/bin /usr/bin/bash scripts/pg-dump-daily.sh >> .data/pg-dump-daily.log 2>&1
47 3 * * * cd /home/ubuntu/flowweb && PATH=/usr/bin:/bin /usr/bin/bash scripts/pg-basebackup-daily.sh >> .data/pg-basebackup-daily.log 2>&1
```

- 三条都在 `.data` 存在之后安装。
- `PATH=/usr/bin:/bin` 显式给定（cron 默认 PATH 精简；脚本内部直接调 `pg_dump` / `pg_basebackup` / `pg_archivecleanup`）。
- 基础备份与 dump 错开 30 分钟（`17:03` vs `47:03`），避免两个 PG 重活撞同一时段。
- **删除面纪律不变**：`pg-dump-daily.sh` 只删 `daily-*`；`pre-migrate-*` 归 `deploy.sh` ② 所有权。

### 2.2 首跑与自证

- 出口判据要求**一份非空 `daily-*.dump` 和一份 `base-*` 在盘**——可手工先跑一次，不必等 03:17/03:47。
- `check-collab-health.mjs` 首跑恒 exit 1（`insufficient-samples`，runbook §6 已有明文）。

### 2.3 失败分支

| 分支 | 行为 |
|---|---|
| `.env` 缺 `DATABASE_URL` | `pg-dump-daily.sh` 的 `die` 可达（T39 修复）→ ERROR + exit 1 + **零删除** |
| `pg_dump` 失败 | `set -e` → `die`，现场 `.tmp` 保留，不删旧 |
| dump 为空 | `[[ -s ]]` → `die`，零删除 |
| 磁盘 >85% | 只删最旧 `daily-*`；族耗尽 → `die`（不越权删 `pre-migrate-*`） |

---

## §3 PITR 三件（Y7-2）

### 3.1 归档目录（属主与权限是 v2 的致命缺口）

`archive_command` 由 **postgres 系统用户**执行；`pg_archivecleanup` 由 **ubuntu 的 cron** 执行。两个身份都要能操作同一目录，用**组 + setgid** 是唯一能同时满足的形态：

```bash
sudo groupadd --system walarchive
sudo usermod -aG walarchive ubuntu
sudo mkdir -p /var/lib/postgresql/wal-archive
sudo chown postgres:walarchive /var/lib/postgresql/wal-archive
sudo chmod 2770 /var/lib/postgresql/wal-archive
sudo -u postgres touch /var/lib/postgresql/wal-archive/.write-probe
sudo -u postgres rm /var/lib/postgresql/wal-archive/.write-probe
```

- 父目录 `/var/lib/postgresql`、`/var/lib/postgresql/16` 均 755 **可穿越**（实测）；归档目录是 `16/main` 的**兄弟**，不在 700 的 `main` 之下。
- **setgid（2770）**：`postgres` 新建的段文件自动归组 `walarchive`；目录组有写权限 ⇒ `ubuntu` 能删旧段。postgres 的 umask 即使把文件建成 600，**删除看的是目录写权限**，清理仍可做。
- **不放进 `/home/ubuntu`**（postgres 写不进 755 的 ubuntu 家目录）。
- **不建复制槽**（槽在无人消费时把 `pg_wal` 钉死）。
- 迁移注意：`usermod -aG` 对已存在的登录会话不生效，`ubuntu` 的 cron 由 cron daemon 重新 fork，组关系在下次 cron 触发时生效；若立刻手工验证，用 `sg walarchive -c '...'` 或重新登录。

### 3.2 drop-in 配置（不手改发行版 conf）

新建 `/etc/postgresql/16/main/conf.d/99-y7-pitr.conf`（`conf.d` 目录与 `include_dir='conf.d'` 均已实测存在）：

```
wal_level = replica
archive_mode = on
archive_timeout = 300
archive_command = 'F="/var/lib/postgresql/wal-archive/%f"; if [ -f "$F" ]; then /usr/bin/cmp -s "%p" "$F"; else /bin/cp "%p" "$F.tmp" && /bin/mv "$F.tmp" "$F"; fi'
```

三条语义：

| 情形 | 行为 | 返回 |
|---|---|---|
| 目标不存在 | `/bin/cp` 写 `.tmp` → `/bin/mv` 转正（原子） | 0 |
| 目标存在且内容一致 | `/usr/bin/cmp -s` 通过 | 0（幂等跳过） |
| 目标存在但内容不一致 | `cmp -s` 失败 | **非零**——PG 重试并在 `pg_stat_archiver` 记失败 |

半截文件永远只是 `.tmp`，不会被当作有效归档。

`archive_mode` **只在重启后生效**（需 `systemctl restart postgresql`，非 reload）。启用后立刻断言：

```bash
sudo -u postgres psql -tAc "SHOW archive_mode; SHOW archive_timeout;"
```

### 3.3 不一致探针必须在同一次会话里收干净

1. 放一个**内容不同**的同名段到归档目录（用已有的段名，改内容）；
2. 触发归档（`SELECT pg_switch_wal();`），确认 `pg_stat_archiver.failed_count` 增加；
3. **移走坏文件**，再归档一次，确认 `failed_count` 不再增加。

**留下坏文件会让这一段永远重试，`pg_wal` 无法回收。** 探针的三步与清场结论都落证据文件。

### 3.4 基础备份用普通目录（不用 tar）

`-Ft` 的目录里是 `base.tar.gz`，没有可直接启动的数据目录，`backup_label` 在包内 —— 恢复步骤和保留规则都接不上。

```
pg_basebackup -D "$PARTIAL" -Fp -X stream --dbname="$DSN"
```

- `-X stream` 保留（WAL 随流写出，恢复时不必再从归档补齐这一窗）；**不用 `-z`**；**不建复制槽**。
- 脚本 `scripts/pg-basebackup-daily.sh` 与 `pg-dump-daily.sh` 同一纪律：DSN 从 `apps/api/.env` 提取、剥 `?` 之后参数、**不写进日志**。

**发布序（.partial → 转正）**：

1. 先写 `~/backups/.base-<ts>.partial`（目录形态）；
2. `backup_label` 存在且能解析出 **24 位段名**之后，`mv` 成 `~/backups/base-<ts>`；
3. 解析规则只有一行：`START WAL LOCATION: … (file <24 hex>)`；对不上就 `die`，**不删任何 WAL、不猜段名**；
4. 只在新备份发布成功之后，把 `base-*` 收到 2 份（`.partial` 不算一份）；
5. 然后对剩下**最老那份**的起始段执行 `pg_archivecleanup`。清理失败只留下多余 WAL（不删 base、不 die）。

**容量**：有活动时每 300 秒切一段完整 16MB ⇒ 上限约 **4.6GB/天**。两份日备里较老的那份最久约 48 小时 ⇒ **WAL 稳态上限 10GB**。59GB 空闲装得下。空闲库不会每 5 分钟切段——那是 PostgreSQL 行为，不改变「有提交时最迟 300 秒归档」这条。

### 3.5 5 分钟 RPO 的操作定义

**逻辑损坏的 RPO ≤5 分钟只在三件事同时成立时有效**：

1. `archive_timeout=300`（保证有提交时最迟 300 秒切段）；
2. `archive_command` 正在成功（`pg_stat_archiver.failed_count` 窗口增量为 0）；
3. **恢复时磁盘上的当前段已经切出来并归档**。

**主机丢失仍然未设防。** 证据里两行都写上。charter 的 `requirement` 原文不改；新 evidence 正文不得出现「证据作废」四个字（§0.3-6）。

### 3.6 权限前置（每步以探针为准）

```bash
sudo -u postgres psql -c "ALTER ROLE flowweb WITH REPLICATION;"
# 探针：用与 cron 相同的 DSN 跑一次基础备份，然后删掉探针目录
pg_basebackup -D /tmp/y7-bb-probe -Fp -X stream --dbname="$DSN"
rm -rf /tmp/y7-bb-probe
```

- 若报没有 `pg_hba.conf` 项：加一条与 DSN 主机与认证方式一致的 `host replication flowweb …`，`SELECT pg_reload_conf();`，再探针一次。**pg_hba 重新加载即可，不必重启**。（实测本机**已有** `host replication all 127.0.0.1/32 scram-sha-256`，预计不需要加行。）
- 巡检要读归档统计：同一 DSN 执行 `SELECT failed_count FROM pg_stat_archiver`；权限不够时 `GRANT pg_monitor TO flowweb;`，**探针必须返回一行整数**。
- 实际授予的权限与 `rolreplication=true` 一起写进证据。
- `pg_switch_wal()` 仍用 `sudo -u postgres`，不靠 `flowweb`。

### 3.7 恢复演练装置（临时实例，不碰生产）

**磁盘还在时的恢复顺序**（先决条件，写进证据）：

1. 停写之后由 `postgres` 用户执行 `SELECT pg_switch_wal();`，**等到新段出现在归档目录**。误操作若还在未切段的当前 WAL 里，只靠已归档段回放不到它前面的那个时间点。
2. 恢复目标时间取**探针行的 `timestamptz`**，带明确时区偏移（仓内 T31 已踩过的规则：不用无时区的本地时间字符串）。

**PITR 轨（端口 55432）**：

1. 临时目录 `/tmp/y7-pitr-drill-<ts>`，从某份 `base-*` **复制**（`cp -a` 整个普通格式目录）；复制后**删除 `postmaster.pid`**；保留 `backup_label`（PG 12+ 靠它进入恢复）。
2. 临时实例自带 `postgresql.conf`：`data_directory` 指向该临时目录、`port=55432`、`listen_addresses=127.0.0.1`、`restore_command` 用绝对路径 `cp` 归档目录、`recovery_target_action=pause`。**不 include `/etc/postgresql`**——这是 Debian 上「配置不随数据目录走、`data_directory` 会指回生产」的三个坑。
3. `chown postgres:postgres` 后用 `pg_ctl` 启动。断言**探针行在**，且生产库的 `SHOW data_directory` 仍是 `/var/lib/postgresql/16/main`。
4. `pg_ctl stop` 后 `rm -rf` 临时目录。生产库上的探针表 `y7_pitr_probe` 随后 `DROP`。

**dump 轨（端口 55433，在 PITR 实例停掉之后做）**：

1. `createdb -p 55433 y7_dump_drill`；
2. `pg_restore --no-owner --no-acl -d y7_dump_drill ~/backups/daily-*.dump`（`pg_dump -Fc` 对应 `--no-owner --no-acl`）；
3. 断言四张表在：`CanvasProject`、`CanvasDoc`、`CanvasDocUpdate`、`CollabLease`；
4. `dropdb`、停实例、删目录。

> 端口错开 55432/55433 是为了避免清场不净时撞车。

### 3.8 PostgreSQL 重启的连带影响

重启会让租约心跳停几秒（TTL 是 10 秒量级）。重启后离开窗口之前必须确认：

- `http://127.0.0.1:3000/api/ready` 为 ready；
- `CollabLease` 的 `scope=primary` 仍被持有。

### 3.9 RPO 表（两行，不得合并）

| 场景 | RPO | 依据 |
|---|---|---|
| 逻辑损坏（误删数据、坏迁移、误 DROP） | **≤5min** | §3.5 三条件同时成立 |
| **主机丢失 / 整盘丢失** | **未设防**（除非云盘快照已开） | WAL 与 dump 同机同盘，一起没 |

**不把 WAL 拷到同机 MinIO**——那不是异地。主机丢失面=腾讯云磁盘快照；登记快照策略**是否已开**，未开则在 evidence 写明「主机丢失未设防」。

### 3.10 restore-drill 两层（写进度时）

服务器这次只证明**基础设施双轨**；`historyId` bump、旧段 quarantine、忘 bump 的时间戳栅栏，**引用仍然有效的本地 T31**（commit `3ac21213`）。证据里写明「服务器演练没有重证应用链那一层」。`requirement` 不改写。

### 3.11 Debian 布局三坑（写进步骤）

1. `conf.d` 的 include 在 `/etc/postgresql/16/main/`，不在数据目录；
2. `data_directory` 会指回生产 `/var/lib/postgresql/16/main`；
3. 配置在 `/etc` 下，**不随数据目录走**——临时实例必须自带配置目录，不能依赖 `cp -a` 数据目录带过去。

`pitr-template.conf:6` 的版本注释 16.14 改为 **16.15**。

---

## §4 巡检三条 finding（Y7-3 的一部分）

### 4.1 状态复用现有文件，不另建

`pg_stat_archiver.failed_count` 从统计重置以来**单调增加**。不落盘则一次历史失败会一直红，或每次进程重启从零再报。本脚本已有纪律（`:8-9`）：增量存在 `.data/collab-health-last.json` 的 `counters` 里，首跑 `insufficient-samples`，计数回落则重基线、不告警。**归档失败沿用这套，键名 `pg_stat_archiver.failed_count`。不另建状态文件。**

### 4.2 三条判定

| 检查 | 红条件 |
|---|---|
| `pg-archiver-failed` | 窗口增量 > 0，记 P1；计数回落只重基线 |
| `backup-age` | 没有 `daily-*.dump`，或最新一份 mtime 超过 26 小时，记 P1 |
| `base-backup-age` | 没有 `base-*`，或最新一份超过 26 小时，记 P1 |

- `psql` 不存在、DSN 失败、权限失败 → 都记 `backup-observability-unavailable` **P1**。
- **空闲库很久没有新归档段是正常的**，不用「最后归档时间超过 N 分钟」做告警。
- 没有 `base-backup-age` 时，dump 每天成功、基础备份连续失败，巡检仍然绿，WAL 会按天涨到撑满磁盘。26 小时告警远早于约 10GB 的两日上限。

### 4.3 实现纪律

- `psql` 用 `execFileSync` **参数数组**调用，DSN **不经 shell**。
- 评估函数保持**纯函数**，测试注入归档行和文件 mtime。
- `/usr/bin/psql` 只在服务器 cron 里出现；`pnpm verify` 不跑真实数据库。
- **注意既有测试的连带面**：`check-collab-health.test.mjs` 有 **3 处 `deepEqual(findings, [])`（`:266/416/426`）**，加三条 finding 后健康路径会多出 `insufficient-samples` 或 `backup-observability-unavailable`。三处断言必须同批改为「过滤掉新增三键后为空」，否则 `pnpm verify` 必红。这是本块的红相。

---

## §5 内存上限与 nice（Y7-4）

### 5.1 `MemoryMax=2200M`：稳态口径按 T32 实测，不是两条 mmr 相加

**v2 错在哪**：`1024+1024+77=2125` 把两个 `max_memory_restart` 当稳态预算相加，与 `ecosystem.config.cjs:3-5` 写死的口径**相反**——`max_memory_restart` 是**单进程重启触发线**（上限口径），不是预算项；「两进程上限不可相加进稳态预算判据」。

**这台机器上的正确口径（三句，直接写进总目录「容量预算」）**：

1. **稳态仍是 T32 实测**：api p95 约 230MB、worker 树 p95 约 197MB、pm2-runtime 77MB。
2. **一次 4K ffmpeg 峰值 1411MB**，加稳态合计约 1915MB，**低于 2200M**。旧值 1150M 会在机器还有空闲时杀掉这次 ffmpeg——**这是改数字的理由**。
3. **两个 Node 进程同时顶到 1G，再叠加 ffmpeg，cgroup 仍会杀掉 RSS 最大的那个，再由 pm2 拉起**。这是**第二层**，不是稳态预算。

**数值**：`MemoryMax=2200M`（=2,306,867,200 字节），`MemorySwapMax=128M` 不动。

**生效方式**：`deploy/flowweb-pm2.service` 不在 `deploy.sh` 上传面（runbook §0.6 偏离 43/§1.1 手工 scp）——手工 `scp` + `sudo systemctl daemon-reload` + `sudo systemctl restart flowweb-pm2`，`systemctl show flowweb-pm2 -p MemoryMax` 断言 `2306867200`。

**同批改文本**：unit 注释（`:13-14` 算式注、`:35` 数值）、runbook §1.1 与 §9.2 里的 `1150M` / `1205862400`。

### 5.2 `nice: 10` 删除（五处）

删 `ecosystem.config.cjs:46` 字段 + `check-ecosystem.mjs:4/135/240` + `check-ecosystem.test.mjs:3/17/109-113`。

**`check-ecosystem` 删掉「必须等于 10」的断言即可，不必再加一条「禁止出现 nice」。**

**红相**：只删 ecosystem 字段而不删 `:135` 断言 ⇒ `check-ecosystem.test.mjs:109-113` 必红。

**runbook `:75` 同批改写**（现原文与裁定 B 冲突）：

> 现文：「ecosystem `nice:10`+check-ecosystem 断言**保留为结构意图**（pm2 升级/替代后自动兑现，**禁删**）」

改为：pm2 7.0.3 不应用 `nice`，字段与三处断言已删除；**CPU 隔离未做**；方案 B 的触发条件是**媒体面出现真实流量**。

`deploy/flowweb-pm2.service:19` 的「方案 B 登记 Y7 评估」改为「触发条件=媒体面真实流量」。

---

## §6 `check-gate-evidence` 分档挂载（Y7-5）

### 6.1 判据函数（纯函数，进 `gate-decision.mjs`）

```
decideGateEvidence(tier, violations) →
  violations 空                  ⇒ { verdict:'pass',        blocking:false }
  tier === 'production' 且有违规 ⇒ { verdict:'fail',        blocking:true  }
  其他合法档且有违规             ⇒ { verdict:'red-honest',  blocking:false }   // 打印红字、退出码 0
  非法档                         ⇒ { verdict:'fail',        blocking:true  }   // fail-closed exit 1
```

档位只读 `scripts/production-charter.json` 的 `trafficTier`，**不增加 `--tier` 命令行参数**。

### 6.2 `check-gate-evidence.mjs` 接档

`main()` 的违规输出保留原文，退出码按 `blocking` 决定；非法档位 exit 1（与 `decideCharter:46` 同款）。

### 6.3 `deploy.sh` 位置

在 `:86` charter 门之后、`:87` gate-collab 之前插一行，与 charter 一样**放在预检收据复用分支的外面**，受 `--skip-preflight` 约束：

```
[[ "$SKIP_PREFLIGHT" == "1" ]] || node scripts/check-gate-evidence.mjs
```

### 6.4 测试形态

- 探针放在测试里，**直接调用纯函数**（三态 + 非法档）。
- 再加一个**拉起 `main()` 的测试**，钉死 `dev-test` 退出码 0、`production` 退出码 1。

### 6.5 今天的行为（预期）

`trafficTier=dev-test` ⇒ 部署打印 6 条 T34 违规并**继续**；production 干跑仍然红。

---

## §7 总目录销账（Y7-6）

| 总目录 Y7 原项 | 收口 |
|---|---|
| 多实例、nginx sticky | **关闭**。触发线仍是 `RSS>600MiB 持续 15 分钟`、`loadedDocs>40`、`部署窗不可接受` |
| nginx `read_timeout` | **已完成**。仓内和线上都是 300s；本批只把 `nginx -T` 落档 |
| `COLLAB_*` zod | **已完成**。`env.ts:149-219` 已收口 |
| 密钥清单 | **已完成**。单点是 `apps/api/.env`，不另写清单 |
| 指标与 health | 不建新告警系统。cron 加回，并加上面三条 finding（§4） |
| 回滚 | 只补 PITR drop-in、三条 cron、unit 数字。演练失败不回滚，对应 charter 项保持 `pending`（§8） |
| 容量 | **见 §5.1 三句**，不把 2200M 写成稳态预算 |
| 表膨胀 | 留在 Y6 行 |
| 权限中途变更 | **已完成**。`wirePermChangedEvents` 已挂在 gateway（`collab.gateway.ts:926`）；`removeMember` 带 `removed:true` 直关（`team.service.ts:233`）；`changeRole`/`transferOwnership`（`:308`）和 `ProjectMember` 变更（`project-member.service.ts:159`）失效缓存并复验；`PROJECT_VIEWER` 走 `applyWriteFreeze`（`collab-session-guard.service.ts:1108-1115`）。单人团队与多人团队走同一条团队权限链，没有第二套实现要补。`collab-perm-events.spec.ts` 覆盖这条链 |

---

## §8 回滚

| 对象 | 回滚动作 |
|---|---|
| PITR drop-in | `sudo rm /etc/postgresql/16/main/conf.d/99-y7-pitr.conf` + `systemctl restart postgresql`（启用前 `sudo cp` 备份目录列表落 `~/backups/`） |
| 三条 cron | 安装前 `crontab -l > ~/backups/crontab.bak-<ts>`；回滚=`crontab ~/backups/crontab.bak-<ts>` |
| unit `MemoryMax` | `scp` 回旧 unit + `daemon-reload` + `restart`；旧值 1150M 在 git 历史里 |
| charter JSON | `git revert <本批 charter commit>` |
| **演练失败** | **不构成回滚**：对应 charter 项保持 `pending` |

---

## §9 验收（出口判据）

| # | 判据 | 红相（今天） |
|---|---|---|
| V1 | `crontab -l` 是**三行**，且 `.data` 已存在 | `no crontab for ubuntu`；`.data` 不存在 |
| V2 | `archive_mode=on`、`archive_timeout=5min`、归档目录有段、有一份**普通格式** `base-*`、`backup_label` 能解析、`pg_archivecleanup` 按最老 base 跑过、`rolreplication=true`、`pg_basebackup` 探针与 `pg_stat_archiver` 探针都成功过 | `archive_mode=off`、`archive_timeout=0`、无 base、`rolreplication=false`、无 pg_monitor |
| V3 | 临时实例 `data_directory` 在 `/tmp/y7-` 下；生产数据目录不变；目标时间带时区；演练前做过 `pg_switch_wal` | 无装置 |
| V4 | 四项 `pending`→`passed`；evidence **不含「证据作废」四字**；`restore-drill` 写明本地 T31 与服务器双轨是两层；日期晚于 2026-11-14；引用 `gate-evidence/` 路径 | 四项 pending + 作废前缀 |
| V5 | `systemctl show flowweb-pm2 -p MemoryMax` = `2306867200`；unit 注释按 §5.1；`ecosystem.config.cjs` 无 `nice`；runbook 不再写 nice 禁删；`pnpm verify` 绿 | 1205862400 + `nice` 五处 + runbook 禁删句 |
| V6 | `trafficTier` 仍 `dev-test`；production 干跑 `decideCharter` 四项判 `pass`；production 干跑 `check-gate-evidence` 仍红（**预期**） | — |
| V7 | **首份 dump 和 base 都在盘之后，跑一轮巡检，不得再报 `backup-age`、`base-backup-age`、`pg-archiver-failed`**（其他计数器的 `insufficient-samples` 仍可出现） | 三条 finding 存在但无数据 |
| V8 | `pnpm verify` 全绿，工作树干净 | — |

**V6 干跑命令**（不改 JSON）：
```
node --input-type=module -e "import {decideCharter} from './scripts/lib/gate-decision.mjs'; import fs from 'node:fs'; const c=JSON.parse(fs.readFileSync('scripts/production-charter.json','utf8')); console.log(decideCharter({...c,trafficTier:'production'}));"
```

---

## §10 探针与失败分支

| 守卫 | 5 分钟探针 | 失败分支三行 |
|---|---|---|
| `archive_command` 不一致检测 | 造内容不同的同名段 → 触发归档 → `failed_count` +1 → 移走坏文件 → 再归档 → 不增 | ①目录不存在→PG 重试并记失败；②磁盘满→`cp` 失败→同；③判据可达（`pg_stat_archiver.failed_count`） |
| `backup_label` 解析 | 对某份 `base-*` 取 `START WAL LOCATION` 行，打印 24 hex 段名 | ①`backup_label` 缺失→脚本 `die`（不猜段名、不删 WAL）；②段名解析失败→`die`；③可达 |
| `pg_archivecleanup` 起点 | 对最老 base 的起始段跑一次，观察旧段被删 | ①段不存在→**只留多余 WAL**，不 die；②权限不足→同上；③可达 |
| `decideGateEvidence` 三态 | 纯函数直调：空违规/合法非生产违规/production 违规/非法档 | ①manifest 不可读→violations 非空；②非法 tier→fail-closed；③可达 |
| `backup-age` / `base-backup-age` | 把 `daily-*`/`base-*` 全改名，跑一次巡检 | ①`psql` 缺失→`backup-observability-unavailable` P1；②目录缺→P1；③可达 |
| `pg-archiver-failed` 增量 | 注入两次样本（值 1→2），断言 P1；再注入回落（2→1）断言只重基线 | ①DSN 失败→observability P1；②权限失败→同；③可达 |

---

## §11 冲击面

### 12.1 删除面 census

| 对象 | 生产调用点 | 测试夹具 | 扫描门禁 | allow 自证 | re-export |
|---|---|---|---|---|---|
| `ecosystem.config.cjs` 的 `nice: 10` | 无（pm2 7.0.3 不应用） | `check-ecosystem.test.mjs:17` fixture + `:109-113` 专测 | `check-ecosystem.mjs:135` 断言 + `:240` OK 串 + `:4` 注释 | N/A | N/A |
| `pitr-template.conf` 旧 `archive_command` | 服务器零动作（模板未启用） | 无 | 无 | N/A | N/A |

### 12.2 修改面

| 文件 | 改动 | 消费点 |
|---|---|---|
| `ecosystem.config.cjs` | 删 `:46` | `check-ecosystem.mjs` |
| `scripts/check-ecosystem.mjs` | 删 `:135` 断言、改 `:4`/`:240` | 自身 + verify |
| `scripts/check-ecosystem.test.mjs` | 删 `:109-113`、改 `:3`/`:17` | 自身 |
| `deploy/flowweb-pm2.service` | `MemoryMax` 2200M + `:13-14` 注释 + `:19` 方案 B 触发条件 | runbook 文本 |
| `deploy/postgres/pitr-template.conf` | `:18` 新 `archive_command`、`archive_timeout`、`:22-23` 裁决、`:6` 16.15 | 无门禁 |
| `scripts/check-collab-health.mjs` | 三条 finding + `execFileSync` psql | `check-collab-health.test.mjs`（**3 处 `deepEqual(findings,[])` 必改**） |
| `scripts/check-collab-health.test.mjs` | 改 3 处空断言 + 新增三键注入用例 | 自身 |
| `scripts/lib/gate-decision.mjs` | 新增 `decideGateEvidence` | `check-gate-evidence.mjs` + 新测试 |
| `scripts/check-gate-evidence.mjs` | `main()` 按档决定退出码 | `deploy.sh:86` 后新行 |
| `deploy.sh` | 插一行 | 自身 |
| `scripts/production-charter.json` | 四项 status + evidence + 引用路径 | `decideCharter`、`deploy-guard.test.mjs:136` |
| 总目录 `:158` | Y7 行整行改写 | doc-gate canonical |
| `docs/superpowers/collab-ops-runbook.md` | §1.1 / §5 / §6 / §9.2 / §12 / §13 / §15 | doc-gate canonical |

### 12.3 新增文件

| 文件 | 用途 |
|---|---|
| `scripts/pg-basebackup-daily.sh` | 每日 `pg_basebackup -Fp -X stream` + `.partial` 发布 + 保留 2 份 + `pg_archivecleanup` |
| `deploy/postgres/99-y7-pitr.conf` | drop-in 模板（仓内留档，服务器手工放入 `conf.d`） |
| `gate-evidence/y7-pitr-server-window.txt` | `pitr` / `pg-sync-commit` / `restore-drill` 证据 |
| `gate-evidence/y7-minio-versioning-probe.txt` | `minio-versioning` 证据 |

### 12.4 文件退役

`deploy/postgres/pitr-template.conf` 在 drop-in 形态落地后**内容并入 `deploy/postgres/99-y7-pitr.conf`**，原文件删除并登记 `docs/_meta/dead-symbols.json`（若适用）或保留为历史注记（plan 阶段按 doc-gate 规则定）。

---

## §12 档位与改档前置

`trafficTier` **本批维持 `dev-test`**。改回 `production` 的前置是四者齐，然后单独改档：

1. 本批出口（§9 V1-V8 全绿）；
2. T34 六份 manifest 重认证（G 裁定另立）；
3. A3 SETTLED 槽位那份资金 spec 落地（D 裁定）；
4. **云盘快照策略有明确「开」或「未开」的记录**（§3.9）。

---

## §13 非目标

1. 多实例（A）；2. pm2 替代方案 B（B）；3. gate-collab 六例（C）；4. A3 SETTLED（D）；5. `MIN_TOTAL`（E）；6. 微信支付 IP 白名单（F）；7. T34 六 manifest 重认证（G）；8. E33 客户端 doc 重建；9. 表膨胀监控；10. 独立密钥清单文档；11. 复制槽；12. 异地归档（主机丢失面归云盘快照）。

---

## §14 服务器窗口顺序（施工序，plan 按此拆任务）

1. **仓库先落地**：失败测试、脚本、drop-in 模板、巡检、`decideGateEvidence`、`deploy.sh` 一行、`nice` 删除。charter 此时仍 `pending`。
2. `mkdir -p .data`；建立 `walarchive` 组与归档目录，通过 postgres 写入探针。
3. `REPLICATION`、`pg_basebackup` 探针、`pg_stat_archiver` 探针。
4. 备份现有配置；放入 `99-y7-pitr.conf`；重启 PostgreSQL；`SHOW`；`pg_switch_wal` 看到新段；做完不一致探针并清掉坏文件；确认 `/api/ready` 与 `CollabLease`。
5. 手工跑出一份非空 `daily-*.dump` 和一份 `base-*`，再装三条 cron。
6. PITR 演练（55432）然后 dump 演练（55433）。生产 `data_directory` 不变。删临时目录，`DROP` 探针表。
7. `flowai` 只跑 `mc version info`。三态在 `flowai-versioning-probe`，做完删桶。证据写明版本化覆盖同机误删和覆盖，主机丢失与云盘快照同一条；快照开或未开都要有一句记录。
8. 更新四项 charter。evidence 引用 `gate-evidence/y7-*.txt`，日期晚于 2026-11-14，正文不含「证据作废」。`trafficTier` 仍 `dev-test`。
9. 最后改 unit 到 2200M 并重启 `flowweb-pm2`。再确认 ready。

---

## §15 门禁载体与观测面

### 16.1 RPO / RTO

| 场景 | 本批前 | 本批后 | 依据 |
|---|---|---|---|
| 逻辑损坏 | **无自动备份**（crontab 全空） | RPO **≤5min**（§3.5 三条件）；RTO ≤30min（演练实测） | §2、§3 |
| 主机丢失 / 整盘丢失 | 未设防 | **仍未设防** | §3.9 |
| MinIO 对象 | 版本化已开 | 同；主机丢失面与 PG 共用云盘快照一条 | §3.9、H 裁定 |
| 站点可用性 | 未测 | 本批不测 | — |

### 16.2 新增观测面

| 观测 | 载体 | 判据 |
|---|---|---|
| `pg_stat_archiver.failed_count` 窗口增量 | `check-collab-health.mjs` | >0 ⇒ P1（§4） |
| 最新 `daily-*.dump` 年龄 | 同上 | >26h 或无 ⇒ P1 |
| 最新 `base-*` 年龄 | 同上 | >26h 或无 ⇒ P1 |
| psql/DSN/权限不可用 | 同上 | `backup-observability-unavailable` P1 |

### 16.3 门禁载体声明

| 门 | 载体 | 是否阻塞发布 | 故意变红证据 |
|---|---|---|---|
| `check-production-charter` | `deploy.sh:86` preflight | production 阻塞；其他档放行 | 2026-11-29 批已实测三档探针 |
| `check-gate-evidence`（改造后） | `deploy.sh:86` 后新行 | production 阻塞；其他档 exit 0 | §6.4 测试（纯函数三态 + `main()` 退出码 0/1） |
| `doc-gate` | `pnpm verify` 链 | 阻塞 verify | 既有历史 |
| `check-ecosystem` | `pnpm verify` 链 | 阻塞 verify | 删字段不删断言 ⇒ 必红（§5.2） |
| 三条 cron | 服务器 crontab | 不阻塞；由 §4 三 finding 暴露 | 装 cron 后首轮 `backup-age` 必红（自证） |
| `nginx -T` 两断言 | `deploy.sh:110/114` | 阻塞 full/api | 既有 |

---

## §16 裁定记录

| 日期 | 裁定 | 来源 |
|---|---|---|
| 2026-11-30 | v1 否决（待裁菜单 + 纪律表错位 + RPO 声明不成立） | 用户 |
| 2026-11-30 | A–J 十项裁定落定 | 用户 |
| 2026-11-30 | v2 否决（WAL 目录不可写 / base 格式与恢复不对应 / 稳态预算口径错） | 用户 |
| 2026-11-30 | 归档目录 `/var/lib/postgresql/wal-archive` + `postgres:walarchive` + 2770 setgid；drop-in 不手改 conf；不建复制槽 | 用户（绑定） |
| 2026-11-30 | 基础备份 `-Fp -X stream` + `.partial` 发布 + `START WAL LOCATION` 24hex 解析；三例失败测试先行 | 用户（绑定） |
| 2026-11-30 | 5min RPO 三条件操作定义；恢复前 `pg_switch_wal` 等新段；目标时间带时区 | 用户（绑定） |
| 2026-11-30 | 巡检三 finding 复用 `.data/collab-health-last.json` 的 counters；observability P1 | 用户（绑定） |
| 2026-11-30 | `MemoryMax=2200M` 按 T32 稳态 + 4K ffmpeg 峰值口径，不写「2200M=预算」 | 用户（绑定） |
| 2026-11-30 | `check-ecosystem` 只删「必须等于 10」断言，不加「禁止出现」 | 用户（绑定） |
| 2026-11-30 | `decideGateEvidence` 不加 `--tier` 参数；探针在测试里；`main()` 退出码 0/1 各一测 | 用户（绑定） |
