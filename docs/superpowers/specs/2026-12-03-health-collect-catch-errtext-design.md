<!-- doc-status: draft | created: 2026-12-03 | v1=初稿（admin-ops console §3.3 冻结项的解冻 spec；§3.3 明写「归档查询那个既有 catch 不动」，故改动需本文件） -->

# 巡检两个采集 catch 的错误文本 设计 spec v1

> **一句话定义**：`scripts/check-collab-health.mjs:588-589` 的两个采集 catch 把 `e?.message` 原样拼进 `opsError`，既进巡检日志（`backup-observability-unavailable` 的 P1 detail），也经 cron 落盘。psql 失败原文会带上角色名、socket 路径、主机与库名；备份目录失败会带上绝对路径。本 spec 把这两处收成固定文本 + 错误码，不拼异常原文。

## §0 本批的边界

**只动 `scripts/check-collab-health.mjs:588-589` 两行**。同文件其余采集面（`workerMetrics` 的 `catch { /* 折 P0 */ }`、SMS 发送失败的 `console.error`）不动。

**本批不改的（冻结）**：

| 现状 | 判定 |
|---|---|
| `try { archive = await archiverQuery(); } catch (e) { ... }` / 备份那条同形——**两条各自独立 catch** | **冻结**：admin-ops §3.3 的前提「psql 挂了不拖累备份年龄判定」就是靠这两条独立 catch 实现的，合并成一个 `else` 会把健康路径判死。本批只改 catch **体内**拼什么字符串 |
| `evaluate()` 里 `sample.opsError` ⇒ `backup-observability-unavailable`（P1）的判定 | **冻结**：只要 `opsError` 非空就告警，与本批改的文本内容无关 |
| 收件号查询失败那行固定日志（`:484-487` 的 `check-collab-health: sms recipient lookup failed`） | **冻结**，admin-ops §3.3 已定，是本批的形态先例 |

## §1 为什么要改

三处实证：

1. **psql 的 stderr 带身份信息**。服务器实测：`psql: error: connection to server on socket "/var/run/postgresql/.s.PGSQL.5432" failed: FATAL: role "ubuntu" does not exist`——含 socket 路径与角色名。巡检查询走 `flowweb_backup`（`makePsqlRunner` 的 `PGUSER` 默认值），失败原文会暴露备份角色名。
2. **备份目录那条会带绝对路径**。`readBackupMtimes(env.COLLAB_HEALTH_BACKUP_DIR ?? '/home/ubuntu/backups')`——`readdirSync` 抛 ENOENT/EACCES 时 `message` 含完整路径。
3. **这两条文本会长期留存**。它们进 P1 的 `detail`，而 `findings` 每轮 `console.log`，cron 把 stdout 落盘；`backup-observability-unavailable` 是 P1 不是 P0，不进短信，所以文本留在磁盘与日志里而不是外发。**本批的收益是让磁盘上的巡检日志不带身份信息**，不是修一个安全漏洞。

## §2 改法

```js
// :588
try { archive = await archiverQuery(); } catch (e) { opsError = `archiver: ${errCode(e)}`; }
// :589
try { backups = await backupsQuery(); } catch (e) { opsError = `${opsError ? opsError + '; ' : ''}backups: ${errCode(e)}`; }
```

`errCode` 是一个两行的小函数，只取错误码，取不到就退成 `unknown`：

```js
/** 采集失败只留错误码（ENOENT/EACCES/ETIMEDOUT…）——异常原文含 socket/角色名/绝对路径，不进巡检日志。 */
function errCode(e) {
  return (e as { code?: unknown })?.code ?? 'unknown';
}
```

### 2.1 为什么是错误码而不是固定一句

`opsError` 的唯一消费方是 `backup-observability-unavailable` 的 detail 与运维排查。完全不写成因会让「psql 没装（ENOENT）」「口令错（psql 退出码 2，无 code）」「权限（EACCES）」三种处置混成一条。错误码是不含身份信息的最小成因面。

**代价**：psql 认证失败这类**没有 `code` 属性**的失败会退成 `unknown`——这正是本批要的取舍：`unknown` 促人去服务器上看，而不是把角色名写进日志。

### 2.2 为什么不是 `try/catch` 里再 try

不做错误码映射表、不做 `e.stderr` 抽取。`readdirSync`/`execFileSync` 的 `code` 已够用；从 `stderr` 里正则抠会更脆且更可能带身份信息。

## §3 与 SMS 那条的关系

admin-ops §3.3 定的 SMS 收件号查询失败是**固定一句日志**（`sms recipient lookup failed`），没有错误码——因为那条只需区分「查不到」，处置唯一（去库里看那行）。本批这两条要区分多种成因（psql/权限/路径），故取错误码。**两者形态不同是刻意的**，不合并成一个 helper。

## §4 测试

`scripts/check-collab-health.test.mjs` 增一条（现有一条已覆盖「归档抛错不拖累备份判定」，见 `:955-971`）：

- 归档采集抛 `Object.assign(new Error('psql: FATAL: role "flowweb_backup" does not exist'), { code: 'ECONNREFUSED' })` ⇒ `backup-observability-unavailable` 的 `detail` **含 `ECONNREFUSED`、不含 `flowweb_backup`、不含 `FATAL`**；
- 备份采集抛 `Object.assign(new Error('ENOENT: no such file or directory, scandir /home/ubuntu/backups'), { code: 'ENOENT' })` ⇒ detail **含 `ENOENT`、不含 `/home/ubuntu/backups`**；
- 无 `code` 的异常（`new Error('whatever with secret-token-abc')`）⇒ detail 含 `unknown`、**不含 `secret-token-abc`**。

这三条同时钉住「成因可见」与「原文不外泄」。

## §5 门禁影响

| 门 | 影响 |
|---|---|
| `scripts-node-test`（verify 步） | 新测试文件在该步内，必须绿 |
| `check-spec-consistency` | `ENV_KEYS` 不动，无影响 |
| `check-collab-health.test.mjs` 既有 20+ 例 | 不改断言；新增只追加 |

**不动 `apps/` 与 `packages/`**——`scripts/` 不在 T34 manifest 的漂移集内（`git diff <commit> -- apps packages`），所以本批落地不使 T34 认证失效。

## §6 非目标

- 不改 `workerMetrics` 那个空 catch（它不产生文本）。
- 不改 SMS 发送失败那条 `console.error`（含 `e?.message`）——它打的是短信 SDK 的错误，同样带身份信息，但不在 admin-ops §3.3 的冻结面点名范围内，且属另一份 spec 的范围。
- 不引入日志脱敏框架。
- 不改 `evaluate()` 的告警判定逻辑。

## §7 验收

1. 三条新测试绿，且每条都断言了「不含敏感子串」。
2. `pnpm verify` 的 `scripts-node-test` 步绿。
3. `git diff --stat` 只含 `scripts/check-collab-health.mjs` 与 `scripts/check-collab-health.test.mjs`。
4. `apps/`、`packages/` 零 diff（T34 认证点不失效）。
