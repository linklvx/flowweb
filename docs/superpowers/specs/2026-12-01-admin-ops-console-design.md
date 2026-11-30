<!-- doc-status: draft | created: 2026-12-01 | 正文是唯一有效规则，头注不复述正文 -->

# 管理后台运维看板 设计 spec

> 平台 `ADMIN` 在现有管理后台看这台单机的巡检、备份和日志，并改 P0 短信收件号。不进 Y7。Y7 继续只做备份、归档、门禁和事故工序，不改页面。

## §1 为什么单独成批

Y7 的观测面是 crontab、`.data/*.log`、短信和 SSH。画布用户和团队成员不看这些。管理后台已经有平台 `ADMIN` 门（`AdminGuard`：`req.user.role === 'ADMIN'`）和侧栏（`AdminLayout`）。运维看板挂在这条链上。

本批不把 PITR、crontab、`MemoryMax`、归档命令做成网页表单。那些改动会重启 PostgreSQL 或停掉正在提供这个页面的 unit。事故十二步仍只在 runbook 里由人在 shell 执行。

单人团队和多人团队共用这一台库、这一份 spool。看板不按团队分叉，也不做项目级备份开关。

## §2 谁能看

- 路由 `/admin/ops`，侧栏一项「运维看板」。
- 接口前缀 `/api/admin/ops/`。未登录 401，非 `ADMIN` 403。沿用全局 `AuthGuard` + `AdminGuard`，不新加角色，不在控制器上再挂一套守卫。
- 团队里的 `OWNER` / `ADMIN` 进不了这个页。那是团队角色，不是平台 `ADMIN`。

## §3 页面三块

### 3.1 状态（只读）

`GET /api/admin/ops/status` 一次返回。某一项采集失败时该项为 `{ ok: false, error }`，其余项照常返回，整请求不因一项失败而 500。

| 块 | 内容 | 来源 |
|---|---|---|
| 巡检 | 心跳文件 mtime、距现在的秒数；超过 15 分钟标红 | `/home/ubuntu/flowweb/.data/collab-health-heartbeat.txt` |
| 备份 | 最新 `daily-*.dump`、最新 `base-*` 的 mtime；没有文件写「无」 | `/home/ubuntu/backups` |
| 磁盘 | `df --output=pcent /` 的整数。不是整数则该项失败，不显示 0 | 固定参数的 `execFile` |
| 归档 | `archive_mode`、`failed_count`、`last_archived_time` | 只读 `psql`，连接参数走 `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER`，与 Y7 巡检同一口径 |
| 进程 | `flowweb-pm2` 的 `ActiveState`、`MemoryMax` | `systemctl show` 固定参数 |
| cron | 三行是否都在 `crontab -l` 里，只返回在/不在 | 比对 Y7 §2.1 那三行全文，不把整份 crontab 下发给浏览器 |

开发机上这些文件或命令不存在时，对应块显示「这台环境没有」，页面其余部分仍可打开。

### 3.2 日志（只读）

`GET /api/admin/ops/logs?name=<id>`。`name` 只允许：

| id | 文件 |
|---|---|
| `collab-health` | `.data/collab-health.log` |
| `pg-dump` | `.data/pg-dump-daily.log` |
| `pg-basebackup` | `.data/pg-basebackup-daily.log` |

根目录是环境变量 `FLOWWEB_ROOT`，缺省为 API 进程的仓库根（与 cron `cd /home/ubuntu/flowweb` 相同）。拼路径之后必须 `realpath`，结果必须仍在 `<root>/.data/` 下且文件名等于上表。其他 `name`、`..`、绝对路径一律 400，不读盘。

返回该文件末尾最多 500 行，且不超过 256KB。文件不存在返回空串和 `missing: true`。页面三个标签，手动刷新，不做轮询推送。

响应和日志正文里不回传 `DATABASE_URL`、`REDIS_URL`、`.pgpass`、短信密钥。本批不改日志格式；Y7 已经让 dump 不再把连接串放进命令行。

### 3.3 可改的设置（只有一项）

可写键只有 `ALERT_SMS_TO`：P0 短信的手机号。空串表示不发短信。

- 存在已有表 `SystemSetting`（`key` 唯一）。只允许这个键经 `PUT /api/admin/ops/settings` 写入。其他键 400。
- 值只允许空串，或一串数字、可选的前导 `+`，长度 6–20。不接受空格和字母。
- 页面不展示、也不接受腾讯云 `SecretId` / `SecretKey`。这两项仍只在服务器 `apps/api/.env`。模板 ID 和签名仍在现有「参数配置」页，本批不搬。
- `GET` 返回这个键的当前值和 `updatedAt`。没有行则值为空串。

巡检脚本 `scripts/check-collab-health.mjs` 的收件号只读这一行：`SELECT value FROM "SystemSetting" WHERE key = 'ALERT_SMS_TO'`。查不到或为空则不发短信，退出码规则不变。脚本不再读 `process.env.ALERT_SMS_TO`。密钥、模板、签名仍读环境变量。这样收件号只有一个写入点，避免页面写库、cron 仍读环境变量。

服务器上如果 `.env` 里已经有旧的 `ALERT_SMS_TO`，上线后短信会停，直到管理员在这个页面保存一次号码。不在代码里做「库空则回退环境变量」。

## §4 页面上看见、但不能改的配置

状态区用只读文字列出当前值，并写明改道：

| 项 | 改道 |
|---|---|
| `archive_mode` / `archive_timeout` / `archive_command` | 服务器上的 `99-y7-pitr.conf`，改完重启 PostgreSQL |
| 三条 cron | `crontab`，事故时按 Y7 工序摘除和装回 |
| `MemoryMax` | `flowweb-pm2.service`，`daemon-reload` 后重启 unit |
| `trafficTier` | 仓库 `scripts/production-charter.json`，本批维持 `dev-test` |
| 备份口令、库连接串、Redis 连接串 | 不出现在接口里。状态只表示备份目录和归档查询是否成功 |

接口响应的键集合固定。测试断言响应 JSON 不含 `password`、`DATABASE_URL`、`REDIS_URL`、`pgpass`、`SECRET`。

## §5 实现边界

- 新增 `apps/api/src/modules/admin/ops/`（controller + service）和 `apps/web/src/pages/admin/pages/OpsPage.tsx`。侧栏和 `router.tsx` 各加一项。
- `execFile` 的命令和参数写死，不拼接用户输入。超时 5 秒。
- 不改 `apps/api/src/modules/collab/*`。不改协作协议，不加个人/团队两套看板。
- 不新增告警通道。P0 仍走现有腾讯云短信，P1（含 Y7 四条备份/归档）仍只进巡检日志，由这个页面尾随查看。
- 不从页面执行 `systemctl stop`、`pg_switch_wal`、清队列、`--bits-only`。
- 开发测试阶段无用户数据。`SystemSetting` 已存在，本批只写入一个新键，不做数据迁移。

## §6 测试

- 非 `ADMIN` 调用三个接口：401 或 403。
- `logs?name=../.env` 和未知 `name`：400，且不出现读文件成功的内容。
- `PUT` 写入 `ALERT_SMS_TO` 合法值后，`GET` 读回同一值；写入 `archive_timeout` 或其他键：400，库中无该键。
- `status` 在采集函数被注入失败时，失败项 `ok: false`，其他项仍在。
- 巡检脚本：表里有号码则 `makeSmsSender` 使用该号码；表空则不发送。夹具注入查询结果，测试不连真实数据库。
- 页面测试：三块都渲染；保存时只提交 `ALERT_SMS_TO`。

## §7 顺序与非目标

本批在 Y7 的巡检日志路径和 `psql` 环境变量落地之后实现。Y7 的 spec / plan 不加入本页。

非目标：Grafana 或新监控栈、按项目的备份策略、在页面上跑事故恢复、编辑 crontab 或 PostgreSQL 配置、把短信密钥移进数据库、团队成员可见的运维页。
