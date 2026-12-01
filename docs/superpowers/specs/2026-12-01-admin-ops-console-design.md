<!-- doc-status: draft | created: 2026-12-01 | v2=2026-12-01 八处契约勘正（psql 环境继承/备份目录复用/归档两条 SQL/cron 整行全等/失败文案三句/心跳 mtime/日志尾读/新键两道门）；正文是唯一有效规则，头注不复述正文 -->

# 管理后台运维看板 设计 spec

> 平台 `ADMIN` 在现有管理后台看这台单机的巡检、备份、归档、进程和 cron，尾随三份日志，并只改 `ALERT_SMS_TO`。不进 Y7。单人团队和多人团队共用这一台库、这一份 spool，看板不按团队分叉。

## §1 为什么单独成批

Y7 的观测面是 crontab、`.data/*.log`、短信和 SSH。画布用户和团队成员不看这些。管理后台已经有平台 `ADMIN` 门（`AdminGuard`：`req.user.role === 'ADMIN'`）和侧栏（`AdminLayout`）。运维看板挂在这条链上。

本批不把 PITR、crontab、`MemoryMax`、归档命令做成网页表单。那些改动会重启 PostgreSQL 或停掉正在提供这个页面的 unit。事故十二步仍只在 runbook 里由人在 shell 执行。

## §2 谁能看

- 路由 `/admin/ops`，侧栏一项「运维看板」。
- 接口前缀 `/api/admin/ops/`。未登录 401，非 `ADMIN` 403。沿用全局 `AuthGuard` + `AdminGuard`，不新加角色，不在控制器上再挂一套守卫。
- 团队里的 `OWNER` / `ADMIN` 进不了这个页。那是团队角色，不是平台 `ADMIN`。
- 成功响应走现有 `TransformInterceptor`，外壳是 `{ code: 0, data }`。控制器返回裸对象。`apiFetch` 已经拆 `data`。不加 `@NoTransform`，不在控制器里再包一层。

## §3 页面三块

### 3.1 状态（只读）

`GET /api/admin/ops/status` 一次返回。六个采集块各自 `try/catch`：某一项失败时该项为 `{ ok: false, error }`，其余项照常返回，整请求不因一项失败而 500。

| 块 | 内容 | 来源 |
|---|---|---|
| 巡检 | 心跳文件 **mtime**、距现在的秒数。`ageSeconds = Math.floor((now - mtimeMs) / 1000)`；页面在 `ageSeconds > 900` 时把「巡检」标红 | `<root>/.data/collab-health-heartbeat.txt` 的 `stat` |
| 备份 | 最新 `daily-*.dump`、最新 `base-*` 的 mtime；没有匹配写「无」 | `COLLAB_HEALTH_BACKUP_DIR`，缺省 `/home/ubuntu/backups` |
| 磁盘 | `df --output=pcent /` 的整数。取**最后一行非空内容**，去掉尾部 `%` 再 `Number`；`Number.isInteger` 为假即解析失败，不显示 0 | 固定参数的 `execFile` |
| 归档 | `archive_mode`、`archive_timeout`（`pg_settings.setting` 的整数秒）、`archive_command`、`failed_count`、`last_archived_time` | 只读 `psql` |
| 进程 | `flowweb-pm2` 的 `ActiveState`、`MemoryMax` | `systemctl show` 固定参数 |
| cron | 三条是否都在 `crontab -l` 里。按行 `trim` 后**整行全等**比对 Y7 §2.1 的三行全文，只返回在/不在 | `crontab -l` |

**心跳用 mtime，不解析文件内容。** runbook 的 `find -mmin +15` 看的就是 mtime；读内容再 `Date.parse` 会和事故判据分叉。

**cron 判定**：三条都带 `>> .data/... 2>&1` 后缀，按整行全等——`includes` 会把被注释掉的行也算成已安装，多出来的后缀也不算。`crontab -l` 退出码 1 且 stdout 为空是**空表**：`ok: true`，三个布尔全 `false`（新机装 cron 之前就是这个状态）。

**归档查询是本看板自己的固定 SQL**，与巡检那条不同：

```sql
SELECT current_setting('archive_mode'), (SELECT setting FROM pg_settings WHERE name='archive_timeout'), current_setting('archive_command'), failed_count, extract(epoch from last_archived_time)*1000 FROM pg_stat_archiver
```

`-tA -F '|'`；列数不是 5 就当解析失败；`last_archived_time` 为 `NULL` 时末列是空字段，折成 `null`。**不要改 `scripts/check-collab-health.mjs` 里那条四列 SQL**——它被现有测试钉死，且明确禁止 `COALESCE` 成空串。

**备份目录复用 `COLLAB_HEALTH_BACKUP_DIR`**，不要为看板另立目录键——否则看板和 `backup-age` 各看一个目录。匹配规则与 `readBackupMtimes` 一致：`daily-` 前缀且以 `.dump` 结尾；`base-` 只看前缀，目录和文件都算，不按 `isDirectory()` 过滤。没有匹配是 `null`，**目录不可读才是采集失败**。

**失败文案只有三句，不回传 `error.message`**：

| 情形 | 文案 |
|---|---|
| 命令或文件不存在（`ENOENT`） | 这台环境没有 |
| 输出无法解析（非整数百分比、归档列数不对） | 采集结果无法解析 |
| 其他异常（含 psql 认证失败） | 采集失败 |

psql 认证失败的原文带有 `password`，原样下发会撞上 §4 的「响应不得出现 password」——这条只有负向断言盖得住，成功路径的 JSON 断言盖不住。

**开发机上这些文件或命令不存在**时，对应块显示「这台环境没有」，页面其余部分仍可打开。

### 3.2 日志（只读）

`GET /api/admin/ops/logs?name=<id>`。`name` 只允许：

| id | 文件 |
|---|---|
| `collab-health` | `.data/collab-health.log` |
| `pg-dump` | `.data/pg-dump-daily.log` |
| `pg-basebackup` | `.data/pg-basebackup-daily.log` |

根目录是环境变量 `FLOWWEB_ROOT`，缺省为 `path.resolve(__dirname, '../../../../..')`（源码在 `apps/api/src/modules/admin`、编译后在 `apps/api/dist/modules/admin`，都是五层到仓根）。**不要改成 `process.cwd()`**——`ecosystem.config.cjs` 的 `cwd` 在服务器上是仓根，但测试和 CI 的 cwd 不是。

判定顺序固定：

1. **先判名字**。`name` 不在白名单时，任何 `fs` 调用之前就 `400「未知日志」`。
2. **词法路径**必须落在 `<root>/.data/` 下且文件名等于白名单。
3. **再 `realpath`**。`.data` 或文件 `ENOENT` → `{ content: '', missing: true, truncated: false }`；`realpath` 结果逃出 `.data/` → `400「日志路径逃逸」`。

**只读文件末尾 256KB**（先丢掉窗口开头的半行），再留最后 500 行；仍超过 256KB 就从头部丢掉。文件大于窗口时 `truncated: true`。**禁止 `readFileSync` 整文件**——巡检日志没有轮转，整读会顶满 `flowweb-pm2` 的 `MemoryMax`。

页面三个标签，手动刷新，**不做轮询**。

响应和日志正文里不回传 `DATABASE_URL`、`REDIS_URL`、`.pgpass`、短信密钥。本批不改日志格式；Y7 已经让 dump 不再把连接串放进命令行。

### 3.3 可改的设置（只有一项）

可写键只有 `ALERT_SMS_TO`：P0 短信的手机号。空串表示停发。

- 存在已有表 `SystemSetting`（`key` 唯一）。只允许这个键经 `PUT /api/admin/ops/settings` 写入。
- 值只允许空串，或 `/^\+?[0-9]{6,20}$/`。`typeof value !== 'string'`、缺 `value`、其他键，**都在任何 Prisma 调用之前 400**。
- 页面保存成功的文案是「下一次巡检（最多 5 分钟）生效」。**不要抄参数配置页的「请 pm2 restart」**。
- 页面不展示、也不接受腾讯云 `SecretId` / `SecretKey`。这两项仍只在服务器 `apps/api/.env`。模板 ID 和签名仍在现有「参数配置」页，本批不搬。
- `GET` 返回这个键的当前值和 `updatedAt`。没有行则值为空串。
- **`ALERT_SMS_TO` 不进 `SettingsService` 的 `sms` 分组。** 那个服务现在是「库没有就读 `process.env`」；放进去会把单源做回双源。

巡检脚本 `scripts/check-collab-health.mjs` 的收件号只读这一行：`SELECT value FROM "SystemSetting" WHERE key = 'ALERT_SMS_TO'`——**一条 autocommit 的 `SELECT`，不是事务**。查不到、空串、只有空白都返回 `null`（不发短信），退出码规则不变。脚本不再读 `process.env.ALERT_SMS_TO`（注释里也不留这个串）。密钥、模板、签名仍读环境变量。

服务器上如果 `.env` 里已经有旧的 `ALERT_SMS_TO`，上线后短信会停，直到管理员在这个页面保存一次号码。这是收口，不是迁移。**不在代码里做「库空则回退环境变量」。**

## §4 页面上看见、但不能改的配置

状态区用只读文字列出当前值，并写明改道：

| 项 | 改道 |
|---|---|
| `archive_mode` / `archive_timeout` / `archive_command` | 服务器上的 `99-y7-pitr.conf`，改完重启 PostgreSQL |
| 三条 cron | `crontab`，事故时按 Y7 工序摘除和装回 |
| `MemoryMax` | `flowweb-pm2.service`，`daemon-reload` 后重启 unit |
| `trafficTier` | 仓库 `scripts/production-charter.json`，本批维持 `dev-test` |
| 备份口令、库连接串、Redis 连接串、腾讯云密钥 | 不出现在接口里。状态只表示备份目录和归档查询是否成功 |

第六块之外**另加第七块 charter**：读 `<root>/scripts/production-charter.json` 的 `trafficTier`，旁边写明改道是仓库里的这份文件。

接口响应的键集合固定。测试断言响应 JSON 不含 `password`、`DATABASE_URL`、`REDIS_URL`、`pgpass`、`SECRET`。

## §5 实现边界

- 新增 `apps/api/src/modules/admin/ops/`（controller + service）和 `apps/web/src/pages/admin/pages/OpsPage.tsx`。侧栏和 `router.tsx` 各加一项。
- `execFileSync` 的命令和参数写死，不经过 shell。**API 侧超时 5 秒**；巡检脚本侧维持 10 秒。
- **psql 必须继承现有环境再补四个缺省**：`{ ...process.env, PGHOST: process.env.PGHOST ?? '127.0.0.1', PGPORT: …, PGDATABASE: …, PGUSER: … }`。这样 `HOME` 还在，psql 才能找到 `~/.pgpass`。**只传四个 `PG*` 会把 `HOME` 丢掉，库里有号码时短信仍发不出，而且失败被折成「不发」，退出码看起来正常。** 脚本里的归档查询和收件号查询**共用这一个 helper**。
- 新 env 键要过**两道门**，不是只登记 census：

| 键 | 缺省 |
|---|---|
| `FLOWWEB_ROOT` | `__dirname` 上溯五层 |
| `COLLAB_HEALTH_BACKUP_DIR` | `/home/ubuntu/backups` |
| `PGHOST` | `127.0.0.1` |
| `PGPORT` | `5432` |
| `PGDATABASE` | `flowweb` |
| `PGUSER` | `flowweb_backup` |

  `validateEnv` 的 schema 加可选字符串（按字母序写进 `docs/superpowers/specs/2026-10-08-y0b-funds-and-access-design.md` 的 `<!-- y0b0:env-keys -->` 围栏；`check-spec-consistency` 在 `verify:fast` 里，只改 `env.ts` 会在这一步红）。**读点只在 `admin.module.ts` 的 `useFactory` 里，各出现一次**；`ops.service.ts` 只接收已经装配好的 deps，自己不读 `process.env`（`...process.env` 整对象展开不计入 census ㉒ 的按键计数）。这些键**不进 `ecosystem.config.cjs`**。
- 不改 `apps/api/src/modules/collab/*`。不改协作协议，不加个人/团队两套看板。
- 不新增告警通道。P0 仍走现有腾讯云短信，P1（含 Y7 四条备份/归档）仍只进巡检日志，由这个页面尾随查看。
- 不从页面执行 `systemctl stop`、`pg_switch_wal`、清队列、`--bits-only`。
- 开发测试阶段无用户数据。`SystemSetting` 已存在，本批只写入一个新键，不做数据迁移。

## §6 测试

- **鉴权照 `pricing-coverage.controller.spec.ts`**：断言 `@Controller('api/admin/ops')` 与四个方法的 decorator metadata；再用 `AdminGuard` 对 `/api/admin/ops/status`、`/logs`、`/settings` 检查未登录 401、`role: 'USER'` 与 `role: 'OWNER'` 403、`ADMIN` 放行。
- `logs?name=../.env` 和未知 `name`：400，且不出现读文件成功的内容；`realpath` 逃逸 400。
- `PUT` 写入 `ALERT_SMS_TO` 合法值后，`GET` 读回同一值；写入 `archive_timeout`、`value: 'abc'`、21 位号码、缺 `value`：400 且库中无该键。
- `status` 在采集函数被注入失败时，失败项只出现三句固定文案之一，其他项仍在；成功路径的 JSON 断言不含敏感键。
- `df` 夹具带 GNU 表头（`Use%\n 42%\n`）——只喂 `42%` 会让「取第一行」的实现在 Ubuntu 上永远解析失败。
- 巡检脚本：表里有号码则 `makeSmsSender` 使用该号码；表空、空白、查询失败都不发。夹具注入查询结果，测试不连真实数据库。
- 页面测试：三块都渲染；保存时只提交 `ALERT_SMS_TO`；保存成功文案是「下一次巡检（最多 5 分钟）生效」。

## §7 顺序与非目标

本批在 Y7 的巡检日志路径和 `psql` 环境变量落地之后实现。Y7 的 spec / plan 不加入本页。

非目标：Grafana 或新监控栈、按项目的备份策略、在页面上跑事故恢复、编辑 crontab 或 PostgreSQL 配置、把短信密钥移进数据库、团队成员可见的运维页。
