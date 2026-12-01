<!-- doc-status: draft | created: 2026-12-01 | v5=第四轮勘正（整数字段先正则/系统单元按键取/收件号失败留一行固定日志/unknown 入参/隐藏面板断言/runbook 复制行）；v4=299f2df5 v3=25e6b1dd v2=8c425503 v1=cc246a7a 为历史记录。正文是唯一有效规则，头注不复述正文 -->

# 管理后台运维看板 设计 spec v5

> 平台 `ADMIN` 在现有管理后台看这台单机的巡检、备份、归档、进程和 cron，尾随三份日志，并只改 `ALERT_SMS_TO`。不进 Y7。单人团队和多人团队共用这一台库、这一份 spool，看板不按团队分叉。开发测试阶段没有用户数据，不加迁移，也不做「库空则读 .env」。

## §1 为什么单独成批

Y7 的观测面是 crontab、`.data/*.log`、短信和 SSH。画布用户和团队成员不看这些。管理后台已经有平台 `ADMIN` 门（`AdminGuard`：`req.user.role === 'ADMIN'`）和侧栏（`AdminLayout`）。运维看板挂在这条链上。

本批不把 PITR、crontab、`MemoryMax`、归档命令做成网页表单。那些改动会重启 PostgreSQL 或停掉正在提供这个页面的 unit。事故十二步仍只在 runbook 里由人在 shell 执行。

## §2 谁能看

- 路由 `/admin/ops`，侧栏一项「运维看板」。
- 接口前缀 `/api/admin/ops/`。未登录 401，非 `ADMIN` 403。沿用全局 `AuthGuard` + `AdminGuard`，不新加角色，不在控制器上再挂一套守卫。
- 团队里的 `OWNER` / `ADMIN` 进不了这个页。那是团队角色，不是平台 `ADMIN`。
- 控制器路径 `api/admin/ops` 与现有 admin 控制器一致，前面没有第二套全局前缀；`apiFetch` 自己加 `/api`。
- 成功响应走现有 `TransformInterceptor`，外壳是 `{ code: 0, data }`。控制器返回裸对象。`apiFetch` 已经拆 `data`。不加 `@NoTransform`，不在控制器里再包一层。

## §3 页面三块

### 3.1 状态（只读）

`GET /api/admin/ops/status` 一次返回。七个采集块各自 `try/catch`：某一项失败时该项为 `{ ok: false, error }`，其余项照常返回，整请求不因一项失败而 500。七块并发启动，最坏墙钟等于单块超时。

**API 进程与 `CollabGateway` 同进程，采集一律异步 `execFile`。** 同步调用会把事件循环停住、画布同步一起停。巡检脚本是 cron 里的独立进程，维持 `execFileSync`。

| 块 | 内容 | 来源 |
|---|---|---|
| 巡检 | 心跳文件 **mtime**、距现在的秒数。`ageSeconds = Math.floor((now - mtimeMs) / 1000)`；页面在 `ageSeconds > 900` 时把「巡检」标红 | `<root>/.data/collab-health-heartbeat.txt` 的 `stat` |
| 备份 | 最新 `daily-*.dump`、最新 `base-*` 的 mtime；没有匹配写「无」 | `COLLAB_HEALTH_BACKUP_DIR`，缺省 `/home/ubuntu/backups` |
| 磁盘 | `df --output=pcent /` 的整数。取**最后一行非空内容**，去掉尾部 `%` 再 `Number`；`Number.isInteger` 为假即解析失败，不显示 0 | 固定参数的 `execFile` |
| 归档 | `archive_mode`、`archive_timeout`（`pg_settings.setting` 的整数秒）、`archive_command`、`failed_count`、`last_archived_time` | 只读 `psql` |
| 进程 | `flowweb-pm2` 的 `ActiveState`、`MemoryMax` | `systemctl show` 固定参数 |
| cron | 三条是否都在 `crontab -l` 里。按行 `trim` 后**整行全等**比对 Y7 §2.1 的三行全文，只返回在/不在 | `crontab -l` |
| charter | `trafficTier` | `<root>/scripts/production-charter.json` 整段读到 |

**心跳用 mtime，不解析文件内容。** runbook 的 `find -mmin +15` 看的就是 mtime；读内容再 `Date.parse` 会和事故判据分叉。

**cron 判定**：三条都带 `>> .data/... 2>&1` 后缀，按整行全等——`includes` 会把被注释掉的行也算成已安装，多出来的后缀也不算。`crontab -l` 退出码 1 且 stdout 为空（stderr 一句 `no crontab`）是**空表**：`ok: true`，三个布尔全 `false`（新机装 cron 之前就是这个状态）。`crontab` 不是 `User=ubuntu` 的独立表——`flowweb-pm2.service` 以 ubuntu 运行，读到的就是 ubuntu 的表。

**归档查询是本看板自己的固定 SQL**，与巡检那条不同：

```sql
SELECT current_setting('archive_mode'), (SELECT setting FROM pg_settings WHERE name='archive_timeout'), current_setting('archive_command'), failed_count, extract(epoch from last_archived_time)*1000 FROM pg_stat_archiver
```

`-tA -F '|'`；列数不是 5 就当解析失败；`last_archived_time` 为 `NULL` 时末列是空字段，折成 `null`。`lastArchivedAtMs` 用 `Number.isFinite`（`extract(epoch)*1000` 可以带小数）。**`archiveTimeoutS` 与 `failedCount` 必须先匹配 `/^\d+$/` 再 `Number`**——`Number('')` 是 0 且 `Number.isInteger(0)` 为真，认证失败或拆出空字段会被显示成 0；`0` 本身仍合法，末列空串仍是 `null`。**不要改 `scripts/check-collab-health.mjs` 里那条四列 SQL**——它被现有测试钉死，且明确禁止 `COALESCE` 成空串。现网 `archive_command` 里没有 `|`，`-F '|'` 能拆成五列；以后命令里出现 `|`，列数不对，这块显示「采集结果无法解析」。

**`systemctl` 输出按键名取，不按行序。** 只认 `ActiveState` 与 `MemoryMax`，每行只在**第一个 `=`** 处切开（值里再出现 `=` 不截断）；缺任一键即解析失败。现网 `MemoryMax=2306867200` 与夹具一致。

**psql 两侧共用同一组参数**：`['-X', '-tA', '-F', '|', '-c', sql]`。`-X` 保证 psql 不读 `~/.psqlrc`（否则 `fieldsep` 一改，归档拆列就错）；`HOME` 仍要保留，`.pgpass` 是 libpq 读的，不受 `-X` 影响。不加 `-1`——一条 `-c` 就是 autocommit。

**备份目录复用 `COLLAB_HEALTH_BACKUP_DIR`**，不要为看板另立目录键——否则看板和 `backup-age` 各看一个目录。匹配规则与 `readBackupMtimes` 一致：`daily-` 前缀且以 `.dump` 结尾；`base-` 只看前缀，目录和文件都算，不按 `isDirectory()` 过滤。**目录不存在（ENOENT）是「这台环境没有」；EACCES 和其他错误是「采集失败」；目录在但没有匹配文件，两个 mtime 都是 `null`。**

**非零退出码在解析之前判定。** 空 stdout 再去 `split`，psql 认证失败会被误标成「采集结果无法解析」。

| 结果 | 文案 |
|---|---|
| `code === 'ENOENT'` | 这台环境没有 |
| `status` 为 0 或未给，随后列数/整数不对 | 采集结果无法解析 |
| 其他非零退出码、超时、其余异常 | 采集失败 |

唯一例外：`crontab` 的 `status === 1` 且 stdout 去空白后为空，是空表（`ok: true`，三个布尔全 `false`）。

**执行采集与读文件是两个分类器，不要合成一个。「采集失败」只属于子进程；读文件失败里只有 ENOENT 是「这台环境没有」。**

- 执行采集：先 `await`；拒绝时 `code === 'ENOENT'` →「这台环境没有」，其余拒绝 →「采集失败」。resolve 后先看 `status`：非 0（crontab 空表例外）→「采集失败」；status 为 0 才进入解析，解析哨兵 →「采集结果无法解析」。
- 读文件（charter）：ENOENT →「这台环境没有」；超过 1 MiB 上限（`FILE_TOO_LARGE`）、`SyntaxError`、`trafficTier` 不是字符串 →「采集结果无法解析」。
- 读目录（备份）：ENOENT →「这台环境没有」；EACCES 及其余 →「采集失败」。

**失败文案只有三句，不回传 `error.message`，也不回传 stderr。** psql 认证失败的原文带有 `password`，原样下发会撞上 §4 的「响应不得出现 password」——这条只有负向断言盖得住，成功路径的 JSON 断言盖不住。

**开发机上这些文件或命令不存在**时，对应块显示「这台环境没有」，页面其余部分仍可打开。

**charter 整段读到，不走尾读**：`production-charter.json` 现在 22778 字节，必须完整解析。读取上限 1 MiB，超过即解析失败。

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
3. **再 `realpath`**。`.data` 或文件 `ENOENT` → `{ content: '', missing: true, truncated: false, truncatedBy: null }`；`realpath` 结果逃出 `.data/` → `400「日志路径逃逸」`。

**日志只读末尾 256KB**：带 `tailBytes: 262144` 打开文件，只读窗口。**窗口长度 `len = Math.min(tailBytes, size)`，从 `size - len` 读**——不夹紧时小于 256KB 的日志（新机就是这样）偏移为负，`readSync` 抛错，整条日志接口 500。文件大于窗口时，丢掉窗口开头第一个换行之前的半行；文件不超过窗口时保留首行。再留最后 500 行；仍超过 256KB 就从头部丢。**`truncated` 在两种情况下为真，文案分开**：文件大于 262144 字节 →「已截断（末尾 256KB）」；否则 500 行上限丢掉了更早的行 →「已截断（末尾 500 行）」。**禁止 `readFileSync` 整文件**——巡检日志没有轮转，整读会顶满 `flowweb-pm2` 的 `MemoryMax`。

**不带 `tailBytes` 是整读模式**（charter 用）：`size > 1_048_576` 时在读内容之前抛 `FILE_TOO_LARGE`；否则从偏移 0 读全文件。`closeSync` 放 `finally`。

页面三个标签，**只挂载当前标签的面板**（rc-tabs 15.4.0 / antd 5.22.5：没打开过的面板不会挂上，但切走过一次后默认 `removeOnLeave: false`，旧面板留在 DOM 里带 `aria-hidden`）。所以三个「刷新」在默认 Tabs 下**肉眼看不见、按角色查会漏**，测试必须带 `hidden: true` 才能量到真实节点数；`destroyInactiveTabPane` 或条件渲染都能把离开的面板真正卸掉，二选一。**拉取放在面板组件里面**，不要在父组件里对三个 name 各拉一次。各带一个「刷新」按钮，只重拉当前标签，不做轮询。当前标签第一次显示时拉一次，点「刷新」再拉一次，参数只有当前 name。状态区只在进入页面时请求一次。

响应和日志正文里不回传 `DATABASE_URL`、`REDIS_URL`、`.pgpass`、短信密钥。本批不改日志格式；Y7 已经让 dump 不再把连接串放进命令行。

### 3.3 可改的设置（只有一项）

可写键只有 `ALERT_SMS_TO`：P0 短信的手机号。空串表示停发。

- 存在已有表 `SystemSetting`（`key` 唯一）。只允许这个键经 `PUT /api/admin/ops/settings` 写入。
- 值只允许空串，或 `/^\+?[0-9]{6,20}$/`。`typeof value !== 'string'`、缺 `value`、其他键、`null`、数组，**都在任何 Prisma 调用之前 400**。
- 页面保存成功的文案是「下一次巡检（最多 5 分钟）生效」。**不要抄参数配置页的「请 pm2 restart」**。
- 页面不展示、也不接受腾讯云 `SecretId` / `SecretKey`。这两项仍只在服务器 `apps/api/.env`。模板 ID 和签名仍在现有「参数配置」页，本批不搬。
- `GET` 返回这个键的当前值和 `updatedAt`。没有行则值为空串。
- **`ALERT_SMS_TO` 不进 `SettingsService` 的 `sms` 分组。** 那个分组是「库没有就读环境变量」；放进去会把刚收成单源的号码做回双源。

巡检脚本 `scripts/check-collab-health.mjs` 的收件号只读这一行：`SELECT value FROM "SystemSetting" WHERE key = 'ALERT_SMS_TO'`——**一条 autocommit 的 `SELECT`，不是事务**。查不到、空串、只有空白都返回 `null`（不发短信），退出码规则不变。**查询失败也返回 `null`，并打一行固定日志**——不拼接异常对象、`message` 或 stderr：

```js
catch {
  console.error('check-collab-health: sms recipient lookup failed');
  return null;
}
```

这样「没配号码」和「psql 没连上」在巡检日志里能分开，页面尾随日志时也不会带上认证原文。归档查询那个既有 catch 不动。脚本不再读 `process.env.ALERT_SMS_TO`（注释里也不留这个串，`ENV_KEYS` 数组体里也不留）。密钥、模板、签名仍读环境变量。

`flowweb_backup` 在 PostgreSQL 16 已有 `pg_read_all_data`，`SELECT "SystemSetting"` 现在就能读。不授新权限，不做迁移。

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

接口响应的键集合固定。测试断言响应 JSON 不含 `password`、`DATABASE_URL`、`REDIS_URL`、`pgpass`、`SECRET`。

## §5 实现边界

- 新增 `apps/api/src/modules/admin/ops/`（controller + service）和 `apps/web/src/pages/admin/pages/OpsPage.tsx`。侧栏和 `router.tsx` 各加一项。
- **控制器入参类型写死 `unknown`**：`@Body() body: unknown`、`@Query('name') name: string`。校验只在 `writeAlertSmsTo` 里；**不加 DTO、不加 `ValidationPipe`、不写成内联对象类型**——`body-param-ratchet` 把内联对象/联合/数组算作新增 inline body，`pnpm verify` 会红；`unknown` 不进它的两个桶。
- **API 侧采集一律异步 `execFile`**：`encoding: 'utf8'`、`timeout: 5000`、`maxBuffer: 1048576`、`env` 见下。回调收成一个纯函数 `settleExecFile(err, stdout)`（导出以便直测）：**先看 `killed`**——为真则 reject（超时，Node 24 上 `code` 是 null、`signal` 是 SIGTERM，超时不是字符串 `ETIMEDOUT`）；再看 `code === 'ENOENT'` → reject 一个只带 `code: 'ENOENT'` 的错误；其余情况一律 resolve `{ stdout, status }`，`status` 取数字退出码，没有则 0。`err.message` 和 `stderr` 不进入 reject 的 Error，也不进入返回值。服务里 `await` 该函数。
- **巡检脚本是独立进程，维持 `execFileSync`，超时 10 秒**，参数数组写死、不经过 shell。
- **psql 环境必须继承再补四个缺省**：`{ ...process.env, PGHOST: blankToDefault(process.env.PGHOST, '127.0.0.1'), PGPORT: …, PGDATABASE: …, PGUSER: … }`。这样 `HOME` 还在，psql 才能找到 `~/.pgpass`。**只传四个 `PG*` 会把 `HOME` 丢掉，库里有号码时短信仍发不出，而且失败被折成「不发」，退出码看起来正常。** `blankToDefault` 把未设、空串、纯空白都折成缺省——`??` 留不住空串，`FLOWWEB_ROOT=` 会把日志根解析到错误位置。schema 仍是 `z.string().optional()`，因为校验结果不会写回 `process.env`。
- 新 env 键要过**两道门**，不是只登记 census：

| 键 | 缺省 |
|---|---|
| `FLOWWEB_ROOT` | `__dirname` 上溯五层 |
| `COLLAB_HEALTH_BACKUP_DIR` | `/home/ubuntu/backups` |
| `PGHOST` | `127.0.0.1` |
| `PGPORT` | `5432` |
| `PGDATABASE` | `flowweb` |
| `PGUSER` | `flowweb_backup` |

  `validateEnv` 的 schema 加可选字符串（按字母序写进 `docs/superpowers/specs/2026-10-08-y0b-funds-and-access-design.md` 的 `<!-- y0b0:env-keys -->` 围栏；`check-spec-consistency` 在 `verify:fast` 里，只改 `env.ts` 会在这一步红）。**读点只在 `admin.module.ts` 的 `useFactory` 里，各出现一次**；`ops.service.ts` 只接收已经装配好的 deps，自己不读 `process.env`（`...process.env` 整对象展开不计入 census ㉒ 的按键计数，注释会被剥离也不计）。这些键**不进 `ecosystem.config.cjs`**。
- 不改 `apps/api/src/modules/collab/*`。不改协作协议，不加个人/团队两套看板。
- 不新增告警通道。P0 仍走现有腾讯云短信，P1（含 Y7 四条备份/归档）仍只进巡检日志，由这个页面尾随查看。
- 不从页面执行 `systemctl stop`、`pg_switch_wal`、清队列、`--bits-only`。
- 不给日志正文加脱敏。不给这个键新做审计类型；参数配置页的批量写入今天也没有审计，`updatedAt` 就是这个键的记录。
- 开发测试阶段无用户数据。`SystemSetting` 已存在，本批只写入一个新键，不做数据迁移。

## §6 测试

- **鉴权照 `pricing-coverage.controller.spec.ts`**：断言 `@Controller('api/admin/ops')` 与四个方法的 decorator metadata；再用 `AdminGuard` 对 `/api/admin/ops/status`、`/logs`、`/settings` 检查未登录 401、`role: 'USER'` 与 `role: 'OWNER'` 403、`ADMIN` 放行。
- `logs?name=../.env` 和未知 `name`：400，且不出现读文件成功的内容；`realpath` 逃逸 400。
- `PUT` 写入 `ALERT_SMS_TO` 合法值后，`GET` 读回同一值；写入 `archive_timeout`、`value: 'abc'`、21 位号码、缺 `value`、`null`、`[]`：400 且库中无该键。
- `status` 在采集函数被注入失败时，失败项只出现三句固定文案之一，其他项仍在；`psql` 返回 `{ stdout: '', status: 2 }` 时归档块是「采集失败」，整段 JSON 不含 `password`。
- `df` 夹具带 GNU 表头（`Use%\n 42%\n`）——只喂 `42%` 会让「取第一行」的实现在 Ubuntu 上永远解析失败。
- `lastArchivedAtMs` 接受小数（`Number.isFinite`）；`archiveTimeoutS`/`failedCount` 非整数是解析失败；**拆出空字段（认证失败/五列里有空）不得显示成 0**——`Number('')` 是 0 且 `Number.isInteger(0)` 为真，必须先过 `/^\d+$/`。
- `systemctl` 输出**按行序打乱**（`MemoryMax` 在前、`ActiveState` 在后）仍解析正确；值里带 `=` 不被截断；缺任一键是解析失败。
- 控制器签名：`putSettings` 的 `@Body()` 参数类型是 `unknown`（`body-param-ratchet` 双桶不命中）。
- 日志：名字先判、`realpath` 逃逸、`ENOENT` missing、尾读半行丢弃、两种 `truncated` 文案、`tailBytes` 大于文件（10 字节文件 + `tailBytes: 262144` 不抛）、整读上限 1 MiB（charter 走整读）、charter 坏 JSON 是「采集结果无法解析」。
- 工厂回调 `settleExecFile(err, stdout)` 是纯函数，三种实测形状各一测：`ENOENT` 拒绝且新错误上只有 `code`；退出码 2 → `{ stdout, status: 2 }`；`killed: true` 且 `code: null` 拒绝。**先看 `killed` 再看 `code`**——超时不是字符串 `ETIMEDOUT`，`code: null` 的 `typeof` 是 `object`，`??` 会把它当 0，超时就会被解析成成功。`err.message` 与 stderr 不进拒绝值也不进返回值。
- `settings.service.ts` 的 `sms` 分组数组不含 `ALERT_SMS_TO`。
- 巡检脚本：三条——收件号四面（有号码/空/空白/失败）、psql helper（argv 与 HOME）、源码断言（`ENV_KEYS` 数组体无该键）。
- 页面测试：**面板只在 `activeKey` 等于该标签时渲染**；切换到第二个标签后用 `getAllByRole('button', { name: '刷新', hidden: true })` 断言仍是 1（rc-tabs 15.4.0 对切走过的面板默认 `removeOnLeave: false`，旧面板留在 DOM 里带 `aria-hidden`，不带 `hidden: true` 的断言会假绿）；三块都渲染；保存时只提交 `ALERT_SMS_TO`；保存成功文案是「下一次巡检（最多 5 分钟）生效」；「刷新」在点击后新增 1 次且参数是当前标签；`vi.spyOn(global, 'setInterval')` 断言未被调用；收件号旁显示 `updatedAt`，`null` 显示「未设置」并有断言。

## §7 顺序与非目标

本批在 Y7 的巡检日志路径和 `psql` 环境变量落地之后实现。Y7 的 spec / plan 不加入本页。

非目标：Grafana 或新监控栈、按项目的备份策略、在页面上跑事故恢复、编辑 crontab 或 PostgreSQL 配置、把短信密钥移进数据库、团队成员可见的运维页、日志正文脱敏、新审计类型、状态轮询。
