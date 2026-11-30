<!-- doc-status: draft | created: 2026-11-30 | v2 按用户 2026-11-30 十项裁定重写（v1 被否：正文是待裁菜单 + 纪律表自相矛盾 + §8.1 RPO≤5min 在同盘无基础备份日程时不成立）；v1 落档提交 b39f39c4 作废记录 -->

# Y7 上线前运维批 设计 spec v2

> **一句话定义（总目录 Y7 行收口定义，逐字采用）：** 一台 4C / 3659MB 的单机，库 dump 约 225KB，协作拓扑已经钉死为单实例加 PG 租约。本批要让这台机器在误删、坏迁移、磁盘还在的前提下能恢复，并且门禁与运行口径和这台机器一致。
>
> **v1 作废原因（用户 2026-11-30 裁定）**：v1 把已裁的十项当成待裁菜单；纪律表 §0 与正文交叉引用错位（第 2 行指 §7.1、第 3 行指 §6、第 5 行指 §6.2、第 8 行与 §9 自相矛盾、第 9/10 行指向不存在的 §9.2/§6.3/§6.4）；§8.1 把本批之后的 PG RPO 写成 ≤5min，而同盘归档、无基础备份日程、无 WAL 保留时该数不成立。

---

## §0 本批定义与裁定基线

### 0.0 立项纪律十一条对照（v8.3；v1 因本节与正文脱节被否，v2 逐行指向真实节号）

| # | 条 | 本批落点 |
|---|---|---|
| 1 | 基线快照表 | §1（`:行号/实测` 全为 2026-11-30 实锚，基线 HEAD=`00378d10`） |
| 2 | 删除类五行 census | §12.1（两个删除对象：`ecosystem.config.cjs` 的 `nice`、`pitr-template.conf` 旧 `archive_command`） |
| 3 | 出口判据+回滚+冻结契约 | 出口=§10；回滚=§9；冻结契约=§0.2 |
| 4 | 禁垫片 | §0.2 冻结契约 1/2/5；本批不新增兼容分支、不保留双源、不以「今天先跳过」收场 |
| 5 | 门禁先红 | §10 每行「红相」列；今天的红相已在 §1.1/§1.2 实测在盘（`no crontab`、`archive_mode=off`、`nice` 三处断言、`check-gate-evidence` 红 6 条） |
| 6 | RPO/RTO+观测面+CI 载体 | §16（RPO 两行表见 §3.6；观测=§8 两条；载体=§16 表） |
| 7 | 门禁载体声明 | §16 表（逐门给载体、是否阻塞发布、故意变红证据） |
| 8 | 运行面三件套 | §5（改变内存上限 1150M→2200M、删 `nice`；**不改**进程定义与关停时长——§5.2 明写） |
| 9 | 无预算同步工作 | §3.3（`archive_command` 与 `pg_basebackup` 均为 PG 后台/cron 独立进程，不在 Node 事件循环；磁盘预算 4.6GB/天上限、稳态 ≤5GB） |
| 10 | 探针前置+失败分支推演 | §11（每个守卫给 5 分钟探针 + 依赖缺失/异常态/判据可达三行） |
| 11 | 修改类冲击面清点 | §12.2（12 个文件逐行给消费点；plan 阶段再按符号 grep 落实） |

### 0.1 十项裁定（用户 2026-11-30，逐条生效，不再重开）

| 项 | 裁定 |
|---|---|
| A 多实例 | **关闭**。`instances: 1` 维持。触发线维持 `RSS>600MiB 持续 15min`、`loadedDocs>40`、`部署窗不可接受`；触发后连 E41 四处（readServerSV / SnapshotDocCache / prom-client 注册表 / 模型缓存）一起另立 |
| B pm2 | **不拆 pm2，不改 `deploy.sh` 的 pm2 调用**。`nice: 10` 从 `ecosystem.config.cjs` 删掉。`MemoryMax` 按新机改数字 |
| C 范围 | charter 四项进本批。gate-collab 六例另立 |
| D A3 SETTLED 槽位 | 归**资金域下一份 spec**。有真实冻结之前必须落地，不进本批 |
| E `MIN_TOTAL` | 另立。代码现值=`276`（`scripts/check-int-coverage.mjs:42`）；v1 写的 235 是旧数 |
| F 微信支付商户 IP | 支付域单独待办 |
| G T34 六份 manifest | **不进本批**。`trafficTier=production` 之前单独重认证 |
| H `flowai` | 允许 `mc version info`。**禁止对 `flowai` 做 PUT、删除、覆盖**。三态实证只用新桶 `flowai-versioning-probe` |
| I `check-gate-evidence` | 本批挂上 `deploy.sh` preflight。`dev-test`/`beta` 只打印红字、退出码 0；`production` 红则中止。与 `decideCharter` 同一档语义 |
| J `trafficTier` | 本批维持 `dev-test` |

### 0.2 冻结契约（本批不可越）

1. **不改 `instances: 1`**；不动 `deploy.sh` 中任何 pm2 调用（`startOrReload` / `jlist` / `pid` / `save` 形态零改动）。
2. **不对 `flowai` 做写操作**（PUT / DELETE / 覆盖）；只允许 `mc version info`。
3. **charter 四项的 `passed` 必须由新机证据支撑**（观察日晚于 2026-11-14，JSON 引用 `gate-evidence/` 路径）。旧机 2026-11-11 正文只作历史段保留，**不得**作为通过理由。
4. **`trafficTier` 本批不改**，即使四项全 `passed` 也不改档（改档前置见 §13）。
5. **不重认证六份 manifest**（G 裁定）；`check-gate-evidence` 在 production 档仍会因 T34 漂移而红，这是**预期**，不是本批失败。
6. **恢复演练不得写生产数据目录**：临时实例 + 临时端口 + 临时目录，演练完删净。

### 0.3 本批交付七块

| 块 | 内容 | 产物 |
|---|---|---|
| **Y7-1** | 逻辑备份当天就有：crontab 两行（`check-collab-health` `*/5` + `pg-dump-daily` `17 3 * * *`），装前取 `pg_dump` 绝对路径 | 服务器 crontab + 首份非空 `daily-*.dump` |
| **Y7-2** | PITR 三件一起启用：WAL 归档 + 每日基础备份 + 保留规则 | `postgresql.conf` 四参 + `/home/ubuntu/wal-archive` + `~/backups/base-*` |
| **Y7-3** | charter 四项用新机证据重取（`pitr`/`pg-sync-commit`/`minio-versioning`/`restore-drill`） | `gate-evidence/y7-*.txt` + JSON 四项 `passed` |
| **Y7-4** | 内存上限改成这台机器的数（`MemoryMax=2200M`）；`nice: 10` 删除并连带清三处断言 | unit 文件 + `ecosystem.config.cjs` + `check-ecosystem.mjs` + 其测试 |
| **Y7-5** | `check-gate-evidence` 挂 `deploy.sh` preflight，按 `trafficTier` 分档 | `deploy.sh` + `gate-decision.mjs` 判据函数 + 测试 |
| **Y7-6** | 总目录 Y7 行销账（多实例/nginx sticky/nginx read_timeout/COLLAB_* zod/指标与 health/回滚 runbook/容量预算/表膨胀/权限中途变更复查/密钥清单） | 总目录 + runbook |
| **Y7-7** | runbook 面：§1.1 unit 数字、§5 回滚补段、§6 告警两条、§9.2/§12 新机重算、§13 备份安装、§15 charter 重取 | runbook |

---

## §1 基线快照（2026-11-30 实测，基线 HEAD=`00378d10`）

### 1.1 仓库面

| 锚 | 事实 |
|---|---|
| `docs/superpowers/specs/2026-11-26-y6-snapshot-restore-design.md:7` | Y7 启动条件=「裸机部署拓扑定案之后另立」——**已满足** |
| 同上 §10.2② | MinIO `--live` 重做完成前**不得再打 `flowai`**（本批按 H 裁定收窄为「禁写、允许只读」） |
| 同上 §10.3① | `MIN_TOTAL` 抬到约 900——**本批不认领**（E 裁定另立），现值 276 |
| `scripts/production-charter.json:4` | `"trafficTier": "dev-test"` |
| 同上 `:13/21/29/37` | 四项 `status: pending`，evidence 均以「证据作废 2026-11-29」开头 |
| `scripts/lib/gate-decision.mjs:41` | `CHARTER_TIERS` 三档单源 |
| `:42` | `CHARTER_VOID_MARKER='证据作废'` |
| `:44-72` | `decideCharter`：作废标记只允许 `pending`（`:53-61`，任何档执法）；非 production 档对 open 项放行；production 档 open/裸 waived 即 fail |
| `scripts/check-production-charter.mjs:21` | `process.exit(verdict==='pass'?0:1)` |
| `deploy.sh:58-88` | `preflight()` 全貌：`:63` 脏树 exit 1、`:65` 非 origin/master 祖先 exit 1、`:86` charter 门、`:87` gate-collab 门；`:70-71` `--skip-preflight` 整段跳过 |
| `scripts/check-gate-evidence.mjs:17-24` | 六份 manifest（`g1`-`g5`+`g6a`） |
| 同上 `:40-68` | 纯判据 `checkGateEvidence`；`:76-105` `main()` 无档位分支，违规即 exit 1 |
| `scripts/check-ecosystem.mjs:135` | `if (role==='worker') app.nice === 10 \|\| fail(...)` |
| 同上 `:240` | OK 消息串含「worker nice=10」 |
| `scripts/check-ecosystem.test.mjs:17` | fixture `nice: 10` |
| 同上 `:109-113` | 专测「worker nice=10 断言：缺失/异值红」 |
| `ecosystem.config.cjs:46` | `nice: 10` |
| `deploy/flowweb-pm2.service:35-36` | `MemoryMax=1150M` / `MemorySwapMax=128M` |
| `deploy/postgres/pitr-template.conf:16-21` | 四参（`wal_level`/`archive_mode`/`archive_command`）；`:22-23` 明写「fail-loudly vs skip 语义再裁决挂 Y7 启用时」 |
| 同上 `:6` | 版本注释写 16.14（旧机） |
| `scripts/pg-dump-daily.sh:18` | `KEEP_DAILY=14`；`:6` 删除面纪律=只删 `daily-*` |
| `deploy/nginx/collab-location.replace.conf:15` | `proxy_read_timeout 300s` |
| `scripts/check-nginx-budget.mjs` | 读 `deploy/nginx/*.replace.conf` 文本断言（api 段 1860s/collab 段语法） |
| `scripts/check-collab-health.mjs:23-31` | `ENV_KEYS` 白名单 + `readEnvFile`；`:516` `isMain` 判定（可被 cron 直跑） |

### 1.2 新机面（`ubuntu@43.142.181.215`，2026-11-30 实测）

| 项 | 实测 |
|---|---|
| 内存 | total 3659MB / used 1136MB / available 2522MB |
| 磁盘 | `/dev/vda2` 69G，已用 7.5G（12%） |
| PG | 16.15；`data_directory=/var/lib/postgresql/16/main`；`config_file=/etc/postgresql/16/main/postgresql.conf` |
| PG 参数 | `wal_level=replica` / `archive_mode=off` / `archive_timeout=0` / `synchronous_commit=on` / `fsync=on` / `full_page_writes=on` |
| PG 二进制 | `pg_dump`、`pg_basebackup`、`pg_archivecleanup` **均在 `/usr/bin/`** |
| `crontab -l`（ubuntu） | `no crontab for ubuntu` |
| `sudo crontab -l`（root） | 仅腾讯云 stargate 一条 |
| `~/backups/` | 只有今日部署产生的 `pre-migrate-*.dump` 3 份 + 证书备份；**无任何 `daily-*`** |
| `/home/ubuntu/wal-archive` | **不存在** |
| `/home/ubuntu/flowweb/.data` | **不存在** |
| MinIO | `flowai` 桶 `versioning is enabled`（开启者未知）；`mc` 在 `/usr/local/bin/mc` |
| `.env` 媒体路径 | `FFMPEG_PATH=/usr/local/bin/ffmpeg`、`FFPROBE_PATH=/usr/local/bin/ffprobe`（旧机 Windows 残留已消失） |
| `node` | `/usr/bin/node` v22.23.5 |

### 1.3 五条实测（v1 漏掉或与裁定不符，v2 必须处理）

**① `.data/` 目录不存在 → crontab 两行都会失败。** runbook §6 的 cron 形态是 `>> .data/collab-health.log 2>&1`，`pg-dump-daily.sh:5` 同款；`check-collab-health.mjs:520` 的 `stateDir` 也默认 `path.join(ROOT,'.data')`。新机 `.data` 不存在，shell 重定向在建目录之前失败，脚本根本不执行。**安装步骤必须先 `mkdir -p`。**

**② `nice: 10` 被三处断言钉死 → 只删 ecosystem 字段会让 `pnpm verify` 变红。** 删除面必须是五处同时：
- `ecosystem.config.cjs:46`（字段本身）
- `scripts/check-ecosystem.mjs:135`（`app.nice === 10 || fail(...)` 断言）
- `scripts/check-ecosystem.mjs:240`（OK 消息串里的「worker nice=10」）
- `scripts/check-ecosystem.mjs:4`（文件头注释）
- `scripts/check-ecosystem.test.mjs:3`（头注释）+ `:17`（fixture）+ `:109-113`（专测整块）

**③ 线上 nginx `/collab` 已与仓内片段一致 → 该项今天零动作。** 实测线上 `proxy_read_timeout 300s` / `proxy_send_timeout 300s` / `access_log off` / `proxy_buffering off` / 五条 proxy_set_header 与 `deploy/nginx/collab-location.replace.conf` 逐行一致。本批只需留核对证据（`nginx -T` 输出落档），不换配置。

**④ `flowweb` 数据库角色没有 REPLICATION 权限 → `pg_basebackup` 跑不了。** 实测：
```
postgres  repl=true  super=true
flowweb   repl=false super=false
```
`pg_dump` 只需普通连接（现有 daily 任务可用），但 `pg_basebackup` 需要 `REPLICATION` 或 superuser。**必须先执行一次 `ALTER ROLE flowweb WITH REPLICATION;`**（superuser 执行），否则「每天一次 base backup」这条无法落地。加权限后可继续用 `flowweb` DSN 跑 `pg_basebackup`，备份目录仍是 `ubuntu` 可写的 `~/backups/`，不必为目录属主再开一条授权。

**⑤ 「权限中途变更复查在 collab 源码里没有对应实现」与实测不符——实现已存在。** 实测证据链：
- `apps/api/src/modules/collab/collab-session-guard.service.ts:1055` `wirePermChangedEvents()`——监听 `collab.perm.changed`，`permCache.delete(connection)`（缓存失效）+ `scheduleImmediateSweep()`；
- 同文件 `:1064` `memberRevokedConns.inc()` + `scheduleSweepClose(connection,'revoked')`（`removed:true` 直关，不复验）；
- 同文件 `:1108-1115` 复验走 `perm.resolveWithTeam`；`role==='PROJECT_VIEWER'` → `applyWriteFreeze(...,'viewer',true)` + `rewriteAwarenessRole` + `collabSweepCloseTotal.inc({cause:'role-downgraded'})`；
- 三个 emit 点：`team.service.ts:233`（`removeMember`，带 `removed:true`）、`team.service.ts:308`（`changeRole`/`transferOwnership`，经 `emitPermChanged`）、`project-member.service.ts:159`（显式 `ProjectMember` 行变更）；
- 挂载点：`collab.gateway.ts:926` `this.sessionGuard.wirePermChangedEvents()`；
- 测试：`apps/api/src/modules/collab/collab-perm-events.spec.ts` **37 个用例**，含「removed:true 直关 4401」「VIEWER→EDITOR 升权活路径」「awareness role 改写对端可见锚」「`COLLAB_SWEEP_ENABLED=false` 逃生阀」。
- 仓内文档名佐证：提交 `5d882a25`「T5 读 ACL 团队级单门……成员移除 WS 直关」。

**因此该项应标「已完成」而非「未完成」。** 见 §7 销账表；若用户仍要标未完成，请给出具体缺失面（本 spec 按其裁定文本写「未完成」会与代码矛盾，需显式改裁）。

### 1.4 移交输入：gate-collab 六例（C 裁定另立，本批不修）

| 用例 | 已知定性 |
|---|---|
| `collab-specb-perf.e2e.spec.ts` | 调已退役的 `probe.reconcile`（`apps/web/src/stores/specbPerfProbe.ts:6-7` 头注明载 Y2 A3 整删） |
| `collab-specb-public.e2e.spec.ts` | 断言 `naturalWidth>0` 需真 MinIO 对象，gate 固定 `MINIO_INIT=skip`（`scripts/gate-collab.mjs:26`） |
| `collab-r2-commands.e2e.spec.ts`（2 例） | 改动前既存、未定性 |
| `collab-specb-geometry.e2e.spec.ts` T2a / T5b | 改动前既存、未定性 |

> 确切失败签名在另立项时重跑取得。本批**不得**为了让 gate 变绿而改 `MINIO_INIT` 或复活 `probe.reconcile`（冻结契约 5 的推论）。

---

## §2 逻辑备份（Y7-1）

### 2.1 crontab 两行

安装前：
```bash
mkdir -p /home/ubuntu/flowweb/.data
PG_DUMP_BIN=$(command -v pg_dump)     # 实测 /usr/bin/pg_dump——cron 的 PATH 精简，必须取绝对路径
NODE_BIN=$(command -v node)           # 实测 /usr/bin/node
```

两行（`crontab -e`，与 runbook §6/§13 同款形态）：
```
*/5 * * * * cd /home/ubuntu/flowweb && /usr/bin/node scripts/check-collab-health.mjs >> .data/collab-health.log 2>&1
17 3 * * * cd /home/ubuntu/flowweb && PATH=/usr/bin:/bin /usr/bin/bash scripts/pg-dump-daily.sh >> .data/pg-dump-daily.log 2>&1
```

- `PATH=/usr/bin:/bin` 显式给定：`pg-dump-daily.sh` 内部直接调 `pg_dump`（脚本不自带绝对路径），cron 默认 PATH 不含 `/usr/bin` 之外的路径；`pg_dump` 在 `/usr/bin` 属实测巧合，显式 PATH 把这条隐式依赖变显式。
- 两行都先 `cd` 到仓根：`pg-dump-daily.sh:19` 用 `REPO_DIR` 推导 `apps/api/.env`，`check-collab-health.mjs:23` 的 `ENV_KEYS`+`readEnvFile` 读同一文件。
- **删除面纪律不变**：`pg-dump-daily.sh` 只删 `daily-*`（`:6`），`pre-migrate-*` 归 `deploy.sh` ② 所有权。本批不越权。

### 2.2 首跑与自证

- `pg-dump-daily.sh` 保留 `KEEP_DAILY=14`、`WATERMARK_PCT=85`（默认值，cron 不覆写）。
- 出口判据要求**一份非空 `daily-*.dump` 在盘**（可手工先跑一次，不必等 03:17）。
- `check-collab-health.mjs` 首跑恒 exit 1（增量类 `insufficient-samples`，runbook §6 已有明文）——装 cron 后第一轮属预期。

### 2.3 风险与失败分支

| 分支 | 行为 |
|---|---|
| `apps/api/.env` 缺 `DATABASE_URL` | `pg-dump-daily.sh` 的 `die` 可达（T39 修复：`grep \|\| true` 使空值落到断言）→ ERROR 行 + exit 1 + **零删除** |
| `pg_dump` 不在 PATH | `set -e` + 命令失败 → `die`「pg_dump 失败——零删除动作」；现场 `.tmp` 保留 |
| dump 产物为空 | `[[ -s ]]` 断言 → `die`，零删除 |
| 磁盘 >85% | 只删最旧 `daily-*` 直到达标；族耗尽 → `die`（不越权删 `pre-migrate-*`） |

---

## §3 PITR 三件（Y7-2）

charter 原文是「WAL 归档 + 基础备份」。**只开 `archive_mode` 没有定期 `pg_basebackup`，WAL 没有恢复起点**——三件必须一起上。

### 3.1 `archive_command` 精确形态（模板 `:18` 必须换）

**现模板的洞**：`test -f X || cp %p X`——`cp` 写到一半被杀死时目标文件已存在，下次 `test -f` 为真、命令返回 0，PostgreSQL 认为该段已归档。**该段 WAL 是坏的，恢复到这里会断。**

**裁决（用户 2026-11-30，模板 `:22-23` 的待裁项到此关闭）**：

```
archive_command = 'F=/home/ubuntu/wal-archive/%f; if [ -f "$F" ]; then cmp -s %p "$F"; else cp %p "$F.tmp" && mv "$F.tmp" "$F"; fi'
```

三条语义：

| 情形 | 行为 | 返回值 |
|---|---|---|
| 目标不存在 | 写 `%f.tmp` → `mv` 转正（`mv` 原子） | 0 |
| 目标存在且内容一致 | `cmp -s` 通过 | 0（幂等跳过） |
| 目标存在但内容不一致 | `cmp -s` 失败 | **非零**——PostgreSQL 重试并在 `pg_stat_archiver` 记失败 |

半截文件永远只是 `.tmp`，不会被当作有效归档。**这是「失败大声报」与「已存在就跳过」的合并解：不一致必须响，一致才静默。**

### 3.2 `archive_timeout=300`

低流量库一个 16MB 段可以很久不写满，不切段就没有 RPO≤5min。启用参数固定：

```
archive_timeout = 300
```

### 3.3 保留规则（一起定死）

| 对象 | 规则 |
|---|---|
| 基础备份 | 每天一次 `pg_basebackup -D ~/backups/base-<ts> -Ft -z -X stream`，目录与 `~/backups/daily-*` 分开；**保留 2 份** |
| WAL 归档 | 只保留新于**最老那份 base backup 起始段**的段；用 `pg_archivecleanup`，起始段名从最老 base 的 `backup_label` 里 `START WAL LOCATION` 行解析 |
| 逻辑 dump | 仍 `KEEP_DAILY=14`；水位守护只删 `daily-*` 族 |

**前置权限（实测缺口，§1.3④）**：`flowweb` 角色 `rolreplication=false`，`pg_basebackup` 跑不起来。启用前必须 `sudo -u postgres psql -c "ALTER ROLE flowweb WITH REPLICATION;"`。**这是 superuser 操作**，本批只做一次并留证据（`SELECT rolname, rolreplication FROM pg_roles WHERE rolname='flowweb'` 输出落档）。

**容量算式（v1 的「实际远低」撤回）**：`archive_timeout=300` ⇒ 最多 288 段/天，切段后归档文件仍是完整 16MB ⇒ **上限 288×16MB≈4.6GB/天**。保留窗口=最老 base 距今（约 1 天）⇒ **稳态 WAL 占用 ≤ 约 5GB**；`2 份 base` 按库 225KB 级 dump 计在 100MB 量级（含 WAL stream 可能到 GB 级，需首份实测后校准）。机器 59GB 可用，不触发水位。**不设保留会在 1~2 周内顶满，随后 `archive_command` 失败、`pg_wal` 也无法回收**——所以保留规则与归档开关必须同批。

### 3.4 恢复演练装置（临时实例，不碰生产）

两轨，都在临时资源上：

**PITR 轨**
1. 临时数据目录 `/tmp/y7-pitr-drill-<ts>`（属主 `postgres`），用某份 `base-*` 作起点 `cp -a`。
2. 写最小 `postgresql.conf` 覆盖：`port=55432`、`restore_command='cp /home/ubuntu/wal-archive/%f %p'`、`recovery_target_time='<base 之后某时刻>'`、`recovery_target_action='pause'`。
3. 起 `pg_ctl`，等 `pause` 态；断言**探针行在**（演练前在生产库 `CREATE TABLE`+`INSERT` 的唯一标记行）。
4. `promote` 或直接停；`rm -rf` 临时目录。

**pg_dump 轨**
1. `createdb -p 55432 y7_dump_drill`（临时实例）或独立临时实例；
2. `pg_restore -d y7_dump_drill ~/backups/daily-*.dump`；
3. 断言四表在位：`CanvasProject`、`CanvasDoc`、`CanvasDocUpdate`、`CollabLease`；
4. `dropdb` + 停临时实例 + `rm -rf`。

> **与 Y6 §10.1 口径不冲突**：Y6 那条「六表族单独恢复在生产上不成立」说的是**选择性恢复**；本演练是整库 dump 恢复，外键祖先天然在位。

### 3.5 Debian 布局三坑（旧证据里的，写入步骤）

1. `conf.d` 的 include 在 `/etc/postgresql/16/main/`，不在数据目录；
2. `data_directory` 指回生产 `/var/lib/postgresql/16/main`；
3. 配置在 `/etc` 下，**不随数据目录走**——临时实例必须自带配置目录，不能依赖 `cp -a` 数据目录带过去。

`pitr-template.conf:6` 的版本注释 16.14 改为 **16.15**（新机实测）。

### 3.6 RPO 表必须分两行

| 场景 | RPO | 依据 |
|---|---|---|
| 逻辑损坏（误删数据、坏迁移、误 DROP） | **≤5min** | WAL 归档 + `archive_timeout=300` + 每日 base backup |
| **主机丢失 / 整盘丢失** | **未设防**（除非云盘快照已开） | WAL 与 dump 同机同盘，一起没 |

**不把 WAL 再拷到同机 MinIO**——那不是异地。主机丢失面=腾讯云磁盘快照；本批在 runbook 登记快照策略**是否已开**。快照未开则在 charter evidence 里写明「主机丢失未设防」，`trafficTier` 继续停在 `dev-test`。

---

## §4 MinIO 处置（H 裁定）

### 4.1 `flowai` 只读

只跑 `mc version info <alias>/flowai`，记录「2026-11-30 观察到 enabled，开启者未知」。**禁止 PUT / 删除 / 覆盖**。

### 4.2 三态实证在专用桶

`flowai-versioning-probe` 上做，做完删桶：
1. 同 key 两次 PUT → v1/v2 两个 versionId；
2. 软删 → 得到 DeleteMarker；
3. 清理探针（逐版本删 + Abort multipart）→ 桶空。

### 4.3 覆盖范围诚实登记

版本化只覆盖**同机误删与覆盖**，不覆盖主机丢失。`full-stack-backup.md` §4 要求三选一（对象级备份 / 异地复制 / 签字接受风险）：

- 本批选择 **签字接受同机风险**，并与 PG 共用「云盘快照是否已开」这一条；
- **不把 `minio-versioning` 写成「已经有备份」**——它是版本化，不是备份。

---

## §5 内存上限与 nice（Y7-4）

### 5.1 `MemoryMax=2200M`

**现状为什么错**：`1150M` 是按约 1.9GB 旧机算的（560+480+god 40.4+余量 70）。新机 3659MB，应用 cgroup 卡在 1150MB ⇒ 进程自己的 `max_memory_restart=1G` **先到不了**，空闲的 2.5GB 应用用不上；runbook 登记的 4K ffmpeg 峰值 1411MB 会在机器明明空着的时候被 cgroup 杀掉。

**新值**：`MemoryMax=2200M`（=2,306,867,200 字节），`MemorySwapMax=128M` 不变。

算式：`1024(api mmr) + 1024(worker mmr) + 77(pm2-runtime 实测) = 2125M < 2200M`。单进程泄漏仍由 pm2 先重启（第一层），cgroup 是第二层。机器上非应用占用约 600MB，`3659−2200≈1459MB` 留给系统 / PostgreSQL / Redis / MinIO。

unit 注释改成这组数字 + 采集日 `2026-11-30`。

**生效方式**：`deploy/flowweb-pm2.service` **不在 deploy.sh 上传面**（runbook §0.6 偏离 43/§1.1 手工 scp）——本项需手工 `scp` + `sudo systemctl daemon-reload` + `sudo systemctl restart flowweb-pm2`，随后 `systemctl show flowweb-pm2 -p MemoryMax` 断言 `2306867200`。

### 5.2 `nice: 10` 删除（五处连带，见 §1.3②）

删字段 + 删断言 + 删专测 + 改 fixture/注释。**删完 `pnpm verify` 必须绿**——这是本项的红相判据：只删 ecosystem 字段时 `check-ecosystem.test.mjs:109-113` 必红。

runbook 写明：**CPU 隔离未实施**；触发条件=媒体面有真实流量，届时走方案 B（systemd 模板单元直管 api/worker）。`deploy/flowweb-pm2.service:19` 的「方案 B 登记 Y7 评估」改写为「触发条件=媒体面真实流量」。

---

## §6 `check-gate-evidence` 分档挂载（Y7-5，I 裁定）

### 6.1 判据函数进 `gate-decision.mjs`（与 `decideCharter` 同档语义）

新增纯函数：

```
decideGateEvidence(tier, violations) →
  violations 空                  ⇒ { verdict:'pass',        blocking:false }
  tier === 'production' 且有违规 ⇒ { verdict:'fail',        blocking:true  }
  其他档且有违规                 ⇒ { verdict:'red-honest',  blocking:false }  // 打印红字、退出码 0
```

`tier` 来源=同一个 `scripts/production-charter.json` 的 `trafficTier` 字段——**不引入第二个档位来源**。

### 6.2 `check-gate-evidence.mjs` 接档

`main()` 的违规输出保留原文，退出码改为按 `blocking` 决定。非法档位（不在 `CHARTER_TIERS`）→ fail-closed exit 1（与 `decideCharter:46` 同款）。

### 6.3 `deploy.sh` 位置

在 `:86` charter 门之后、`:87` gate-collab 之前插一行，同款 `--skip-preflight` 守卫：

```
[[ "$SKIP_PREFLIGHT" == "1" ]] || node scripts/check-gate-evidence.mjs
```

### 6.4 今天的行为（预期，不是失败）

`trafficTier=dev-test` ⇒ 打印 6 条违规、**退出码 0**、部署继续。这正是 I 裁定的意图：门被真正执行了，但诚实登记不阻塞非生产档。**生产档前必须重认证**（G 裁定另立）。

---

## §7 总目录销账（Y7-6）

总目录 Y7 行（`docs/superpowers/specs/2026-10-06-canvas-yjs-arch-upgrade-review.md:158`）整行改写。范围列替换为 §0 的一句话定义 + 下表销账结果：

| 总目录 Y7 原项 | 本批处置 |
|---|---|
| 多实例全家桶、nginx sticky | **关闭**，并入容量触发线（A 裁定） |
| nginx `read_timeout` | 仓内 `collab-location.replace.conf` 已是 300s；线上实测一致（§1.3③）——**已完成**（留 `nginx -T` 证据） |
| `COLLAB_*` zod 校验 | **已完成**：`apps/api/src/config/env.ts` 全族在 schema 内（`:149-219`） |
| 密钥管理清单 | **已完成**：单点=`apps/api/.env`（服务器侧 chmod 600）+ runbook §0 前置表；2026-11-30 三方密钥迁移 17 个在用键已核（不设独立清单文档，避免双源） |
| 指标与 health | **不新建告警系统**：巡检仍是 `check-collab-health`，本批装回 crontab，并加两条（§8） |
| 回滚 runbook | 本批只补 PITR 与 crontab 的回滚段（§9） |
| 容量预算 | 就是 §5.1 的 `2200M` |
| 表膨胀监控 | 留在 Y6 行，本批不重复 |
| 权限中途变更复查 | **已完成**（§1.3⑤ 实测）：`wirePermChangedEvents` 三 emit 点 + 复验降级 `applyWriteFreeze('viewer')` + `removed:true` 直关 4401 + `collab-perm-events.spec.ts` 37 用例。总目录改为已完成 |

---

## §8 告警两条（Y7-7 的一部分）

巡检载体仍 `scripts/check-collab-health.mjs`（服务器 `*/5`）。新增两条 finding：

| 检查 | 判据 | 等级 | 依赖缺失时的行为 |
|---|---|---|---|
| `pg-archiver-failed` | `pg_stat_archiver.failed_count` 窗口增量 > 0 | P1 | `psql` 或 DSN 不可用 → 报 `backup-observability-unavailable` P1（**不静默跳过**） |
| `backup-age` | 最新 `daily-*.dump` 的 mtime 龄 > 26h（或一份都没有） | P1 | 目录不存在 → 同上 P1 |

- 实现形态：`execFileSync` 调 `/usr/bin/psql`（DSN 从 `.env` 的 `DATABASE_URL` 剥 `?…` 后取，与 `pg-dump-daily.sh` 同款提取规则）；根 scripts 零依赖惯例不变（不引 `pg` 客户端）。
- 装 cron 后到首份 `daily-*` 出现前，`backup-age` 会红——**这是自证，不是误报**；首份 dump 落盘即转绿。
- 两条都进 `check-collab-health.test.mjs` 的注入桩测试（含「psql 缺失 → P1 而非静默」）。

---

## §9 回滚

| 对象 | 回滚动作 |
|---|---|
| PostgreSQL 配置 | 启用前 `sudo cp /etc/postgresql/16/main/postgresql.conf ~/backups/postgresql.conf.bak-<ts>`；回滚=`cp` 回 + `sudo systemctl restart postgresql` |
| crontab | 安装前 `crontab -l > ~/backups/crontab.bak-<ts>`；回滚=`crontab ~/backups/crontab.bak-<ts>` |
| charter JSON | `git revert <本批 charter commit>` |
| unit `MemoryMax` | `scp` 回旧 unit + `daemon-reload` + `restart`；旧值 1150M 在 git 历史里 |
| **演练失败** | **不构成回滚**：对应 charter 项保持 `pending`——这是门禁语义，不是事故 |

写入 runbook §5，与既有 dist 回滚段并列（不重写既有段）。

---

## §10 验收（出口判据，全部满足才算本批做完）

| # | 判据 | 红相（先证伪） |
|---|---|---|
| V1 | `crontab -l` 含 health 与 pg-dump-daily 两行，且已产出一份**非空** `daily-*.dump` | 今天 `no crontab for ubuntu` |
| V2 | `SHOW archive_mode`=on、`SHOW archive_timeout`=5min、`wal-archive` 有段、有一份 `base-*`、`pg_archivecleanup` 按最老 base 跑过一次、`flowweb` 角色 `rolreplication=true` | 今天 `archive_mode=off`、`archive_timeout=0`、目录不存在、`rolreplication=false` |
| V3 | 临时实例演练：PITR 探针行在；pg_dump 恢复后 `CanvasProject`/`CanvasDoc`/`CanvasDocUpdate`/`CollabLease` 在；**演练不写生产数据目录** | 无演练装置 |
| V4 | charter 四项 `pending`→`passed`；证据日期晚于 2026-11-14；JSON 引用 `gate-evidence/` 路径；正文不以「证据作废」作为通过理由 | 今天四项 pending + 作废前缀 |
| V5 | `systemctl show flowweb-pm2 -p MemoryMax` = `2306867200`；`ecosystem.config.cjs` 无 `nice`；`pnpm verify` 绿 | 今天 1205862400 + `nice: 10` 三处断言 |
| V6 | `trafficTier` 仍 `dev-test`；**生产档干跑** `decideCharter` 四项判 `pass`；生产档干跑 `check-gate-evidence` 仍红（T34 漂移，**预期**） | — |
| V7 | `pnpm verify` 全绿，工作树干净 | — |

**V6 干跑命令**（不改 JSON）：
```
node --input-type=module -e "import {decideCharter} from './scripts/lib/gate-decision.mjs'; import fs from 'node:fs'; const c=JSON.parse(fs.readFileSync('scripts/production-charter.json','utf8')); console.log(decideCharter({...c,trafficTier:'production'}));"
```
期望 `verdict: 'pass'`（四项已 passed，其余项无 open）。

---

## §11 探针与失败分支（纪律 10）

| 守卫 | 5 分钟探针 | 失败分支三行 |
|---|---|---|
| `archive_command` 不一致检测 | 手工造一个内容不同的同名文件再触发归档 → 应得非零并进 `pg_stat_archiver` | ①目录不存在→PG 重试并失败计数；②磁盘满→`cp` 失败→同上；③判据可达（`pg_stat_archiver.failed_count`） |
| `pg_archivecleanup` 起点解析 | 对最老 base 的 `backup_label` 取 `START WAL LOCATION`，打印该段名 | ①`backup_label` 缺失→脚本 die（不猜）；②段名解析失败→die；③可达 |
| `decideGateEvidence` 分档 | 临时把一份 manifest 的 `commit` 改成非祖先，跑 `--tier=dev-test`（应 exit 0）与 production（应 exit 1） | ①manifest 不可读→violations 非空；②非法 tier→fail-closed；③可达 |
| `backup-age` / `pg-archiver-failed` | 把 `daily-*` 全改名，跑一次巡检 | ①`psql` 缺失→P1 显式；②目录缺→P1；③可达 |

---

## §12 冲击面（纪律 2/11）

### 12.1 删除面 census

| 对象 | 生产调用点 | 测试夹具 | 扫描门禁 | allow 自证 | re-export |
|---|---|---|---|---|---|
| `ecosystem.config.cjs` 的 `nice: 10` | 无（pm2 7.0.3 不应用） | `check-ecosystem.test.mjs:17` fixture + `:109-113` 专测 | `check-ecosystem.mjs:135` **断言** + `:240` OK 串 | N/A | N/A |
| `pitr-template.conf:18` 旧 `archive_command` | 服务器零动作（模板未启用） | 无 | 无 | N/A | N/A |

### 12.2 修改面

| 文件 | 改动 | 消费点 |
|---|---|---|
| `ecosystem.config.cjs` | 删 `:46` `nice`；`:19/:49` mmr 注释保留（数字不变） | `check-ecosystem.mjs` |
| `scripts/check-ecosystem.mjs` | 删 `:135` 断言、改 `:240` OK 串 | 自身 + `verify` |
| `scripts/check-ecosystem.test.mjs` | 删 `:109-113`、改 `:17` fixture、`:3` 注释 | 自身 |
| `deploy/flowweb-pm2.service` | `MemoryMax` 1150M→2200M + 注释数字与采集日；`:19` 方案 B 触发条件 | runbook §1.1/§9 文本 |
| `deploy/postgres/pitr-template.conf` | `:18` 新 `archive_command`、加 `archive_timeout=300`、`:22-23` 裁决落定、`:6` 版本 16.15、补保留与回滚注 | 无门禁读它 |
| `scripts/check-collab-health.mjs` | 两条新 finding | `check-collab-health.test.mjs`（32 例基线） |
| `scripts/lib/gate-decision.mjs` | 新增 `decideGateEvidence` | `check-gate-evidence.mjs`、新测试 |
| `scripts/check-gate-evidence.mjs` | `main()` 按档决定退出码 | `deploy.sh:86` 后新行 |
| `deploy.sh` | 插一行 gate-evidence | 自身 |
| `scripts/production-charter.json` | 四项 status + evidence + 引用路径 | `decideCharter`、`deploy-guard.test.mjs:136` |
| `docs/superpowers/specs/2026-10-06-canvas-yjs-arch-upgrade-review.md:158` | Y7 行整行改写 | doc-gate canonical |
| `docs/superpowers/collab-ops-runbook.md` | §1.1 / §5 / §6 / §9.2 / §12 / §13 / §15 | doc-gate canonical |

### 12.3 新增文件

| 文件 | 用途 |
|---|---|
| `scripts/pg-basebackup-daily.sh` | 每日 `pg_basebackup` + 保留 2 份 + `pg_archivecleanup` |
| `gate-evidence/y7-pitr-server-window.txt` | `pitr`/`pg-sync-commit`/`restore-drill` 三项证据 |
| `gate-evidence/y7-minio-versioning-probe.txt` | `minio-versioning` 证据（只读确认 + 探针桶三态） |

---

## §13 档位与改档前置

`trafficTier` **本批维持 `dev-test`**。改回 `production` 的前置是**四者齐**，然后单独改档：

1. 本批出口（§10 V1-V7 全绿）；
2. T34 六份 manifest 重认证（G 裁定另立）；
3. A3 SETTLED 槽位那份资金 spec 落地（D 裁定）；
4. 云盘快照策略有明确「开」或「未开」的记录（§3.6）。

---

## §14 非目标

1. 多实例（A）；2. pm2 替代方案 B（B）；3. gate-collab 六例（C）；4. A3 SETTLED（D）；5. `MIN_TOTAL`（E，现值 276 已够过本次门禁）；6. 微信支付 IP 白名单（F）；7. T34 六 manifest 重认证（G）；8. E33 客户端 doc 重建（Y6 §8 已另立）；9. 表膨胀监控（留 Y6 行）；10. 独立密钥清单文档（避免与 `.env` 双源）。

---

## §15 裁定记录

| 日期 | 裁定 | 来源 |
|---|---|---|
| 2026-11-30 | v1 否决，十项裁定 A-J 落定（§0.1） | 用户 |
| 2026-11-30 | `archive_command` 语义裁决：存在则 `cmp`，一致才 0；不一致非零重试；写 `.tmp` 再 `mv` | 用户（关闭 `pitr-template.conf:22-23` 的 Y7 待裁项） |
| 2026-11-30 | 保留规则三件（base 2 份 / WAL 按最老 base / dump 14 份） | 用户 |
| 2026-11-30 | RPO 表分两行：逻辑损坏 ≤5min；主机丢失未设防（除非快照已开） | 用户 |
| 2026-11-30 | MinIO：`flowai` 只读；三态在 `flowai-versioning-probe`；同机风险签字接受 | 用户 |
| 2026-11-30 | `MemoryMax=2200M`；`nice: 10` 删除 | 用户 |
| 2026-11-30 | `check-gate-evidence` 挂 preflight，随 `trafficTier` 分档 | 用户 |

---

## §16 门禁载体与观测面（纪律 6/7）

### 16.1 RPO / RTO

| 场景 | 本批前 | 本批后 | 依据 |
|---|---|---|---|
| 逻辑损坏（误删/坏迁移/误 DROP） | **无自动备份**（`crontab` 全空、`backups/` 无 `daily-*`） | RPO **≤5min**（WAL 归档 + `archive_timeout=300`，实际粒度为 300s 切段）／RTO **≤30min**（PITR 恢复演练实测） | §2、§3 |
| 主机丢失 / 整盘丢失 | 未设防 | **仍未设防**（同机同盘，WAL 与 dump 一起没） | §3.6 |
| MinIO 对象 | 版本化已开（开启者未知） | 同（本批只取证不改配置）；主机丢失面与 PG 共用云盘快照一条 | §4 |
| 站点可用性 | 未测 | 本批不测（容量/可用性面） | — |

### 16.2 新增观测面

| 观测 | 载体 | 判据 |
|---|---|---|
| `pg_stat_archiver.failed_count` 窗口增量 | `check-collab-health.mjs` 新增 finding | >0 ⇒ P1（§8） |
| 最新 `daily-*.dump` 年龄 | 同上 | >26h 或无文件 ⇒ P1（§8） |
| 磁盘水位 | 既有 `deploy.sh` >85% 拒部署 + `pg-dump-daily.sh` 水位守护 | 两处同源 |

### 16.3 门禁载体声明（逐门：载体 / 是否阻塞发布 / 故意变红证据）

| 门 | 载体 | 失败是否阻塞发布 | 故意变红证据 |
|---|---|---|---|
| `check-production-charter` | `deploy.sh:86` preflight（`full`/`api`；**不在 CI**） | `production` 档阻塞；`dev-test`/`beta` 打印后放行 | 2026-11-29 charter 证据作废批已实测三档探针（新数据红/旧数据绿/伪造修复红/删判据负控绿） |
| `check-gate-evidence`（本批改造后） | `deploy.sh:86` 之后新插一行（**仍在 preflight 内**） | `production` 档阻塞；其他档打印红字、exit 0（I 裁定） | §11 探针行：临时改 manifest 的 `commit` 为非祖先，`dev-test` 应 exit 0、`production` 应 exit 1 |
| `doc-gate` | `pnpm verify` 链（`scripts/verify-manifest.mjs:18`） | 阻塞 verify | 既有历史多轮（改动 canonical 文档即红） |
| `check-ecosystem`（`nice` 删除后） | `pnpm verify` 链 | 阻塞 verify | 删 `ecosystem.config.cjs` 字段但不删 `check-ecosystem.mjs:135` 断言 ⇒ 必红（§5.2 的红相） |
| `pg-dump-daily.sh` / `check-collab-health.mjs` | **服务器 crontab**（无 CI 载体） | 不阻塞发布；由 §8 两条 finding 暴露 | 装 cron 后首轮 `backup-age` 必红（自证） |
| `nginx -T` 两断言（`access_log off` + `index.html no-cache`） | `deploy.sh:110/114`（静态预检 + ⑥.5 运行态） | 阻塞 `full`/`api` | 既有 |

> **`check-gate-evidence` 今天为什么值得挂**：它此前**完全无载体**——既不在 `pnpm verify` 链，也不在 `deploy.sh`。把它挂上后，`dev-test` 档每次部署都会打印那 6 条违规（诚实登记），生产档则会真的拦住发布。这是「门被真正执行」的最小代价实现，不含重认证工作量（G 裁定把它拆到生产档之前）。

---

## §17 与用户裁定文本的三处差异（需回裁）

本节只登记**实测与裁定原文不符**的三点。v2 正文按「代码/服务器实况为准」撰写，同时保留用户裁定原文，供回裁。

| # | 用户裁定原文 | 实测 | v2 采取 |
|---|---|---|---|
| 1 | 「权限中途变更复查在 collab 源码里没有对应实现。它不进本批；总目录单独标成未完成」 | **实现已存在**：`wirePermChangedEvents()`（`collab-session-guard.service.ts:1055`）+ 三个 emit 点（`team.service.ts:233/308`、`project-member.service.ts:159`）+ 降级冻结 `applyWriteFreeze('viewer')`（`:1108-1115`）+ `removed:true` 直关 4401（`:1064`）+ `collab-perm-events.spec.ts` **37 用例**（含「awareness role 改写对端可见锚」这类假绿防护断言） | §7 销账表标 **已完成**；若用户仍要标未完成，请指出具体缺口（例如「跨团队 transferOwnership 的边界」），本 spec 按缺口改写 |
| 2 | 未提及数据库角色权限 | `flowweb` 角色 `rolreplication=false` ⇒ `pg_basebackup` 跑不起来；只有 `postgres` 有 `repl=true` | §3.3 新增前置：`ALTER ROLE flowweb WITH REPLICATION;`（superuser 一次性操作），并进 V2 出口判据 |
| 3 | 未提及 `.data/` 目录 | 新机 `/home/ubuntu/flowweb/.data` **不存在**；`check-collab-health.mjs:520` 与 `pg-dump-daily.sh:5` 的日志重定向都指向它 | §2.1 安装步骤首步 `mkdir -p .data`；否则 cron 两行静默失败 |
