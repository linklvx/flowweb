<!-- doc-status: draft | created: 2026-11-30 | 基线 HEAD=00378d10（新机 43.142.181.215 首装完成、工作树干净）；首节 §0 三项范围裁定待用户拍板后转 confirmed -->

# Y7 上线前运维批 设计 spec v1

> **状态：初稿，等三项范围裁定。** 本文件只负责把「Y7 到底是什么」写清楚，不含施工步骤（plan 阶段产出）。
> 三项裁定（§0.1/§0.2/§0.3）全部由用户拍板后，本 spec 才能转 `confirmed` 并进 plan。

---

## §0 立项纪律核对（v8.3 十一条）

| # | 条 | 本批落法 |
|---|---|---|
| 1 | 基线快照表 | §1（2026-11-30 实锚，HEAD=`00378d10`；含新机 SSH 实测） |
| 2 | 删除类五行 census | §7.1（唯一删除面=门禁清单内的 6 个失败用例；逐条给去向） |
| 3 | 出口判据+回滚+冻结契约 | §6 |
| 4 | 禁垫片 | §0.4 冻结契约；本批禁新增兼容分支、禁双源、禁「先跳过以后再补」 |
| 5 | 门禁先红 | §6.2（每条验收先给红相；charter 四项与 gate-collab 六例的红相已在今天实存） |
| 6 | RPO/RTO+观测面+CI 载体 | §8 单独作答 |
| 7 | 门禁载体声明 | §8.3（逐门给载体：CI job / deploy.sh preflight / 服务器窗手工；含「故意变红证据」列） |
| 8 | 运行面三件套 | §9（本批**改变**内存上限与进程托管形态——见 §0.2 裁定 B） |
| 9 | 无预算同步工作 | §9.2（PITR 归档命令、备份脚本均不在事件循环内；给出磁盘预算） |
| 10 | 探针前置+失败分支推演 | §6.3（每条新守卫给 5 分钟探针）+ §6.4（失败分支三行表） |
| 11 | 修改类冲击面清点 | §7.2（plan 阶段按符号 grep 落实；spec 先给面清单） |

### 0.1 裁定 A：多实例要不要做

**背景。** 总目录 Y7 行的第一项是「多实例全家桶（移除单实例租约+所有权注册表/HTTP 写转发/迁移协议/seq 水位锚/双实例 E2E）」。但 Y0a 的 E23/E35/E44 已经把「单实例 + PG 租约」定成**终局拓扑**而不是临时手段：

- `ecosystem.config.cjs:15` 与 `:44` 两处 `instances: 1`，注释都写「单实例钉死（E35）——多实例=移除租约+所有权注册表（Y7）」；
- `deploy/flowweb-pm2.service:35` `MemoryMax=1150M` 的算式（560+480+40.4+70）本身就以「双进程共居一台」为前提；
- `docs/superpowers/specs/2026-10-08-y0b-funds-and-access-design.md:873`（E 系 41 条）列出四处**依赖 instances:1 才成立**的机制：readServerSV / SnapshotDocCache / prom-client 注册表 / 模型缓存——多实例下 SV 门会拿陈旧本地 doc 产生**假接纳/假 SYNC_PENDING**；
- 同一份 spec `:847`（E 系 15 条）把多实例定义为**容量评估的触发线**而非路线图：RSS>600MiB 持续 15min ∨ loadedDocs>40 ∨ 部署窗口不可接受 → 才「启动 Y7 评估」。

**今天的新机实测（§1.3）**：4C / 3659MB 内存 / 已用 1157MB / 可用 2502MB。双进程稳态 p95 合计 477MB。**容量线未触发**（RSS 远低于 600MiB 评估线、loadedDocs 无 40 常驻证据）。

**三个选项**

| 选项 | 含义 | 代价 | 我的判断 |
|---|---|---|---|
| A1 | Y7 做多实例 | 移除租约+建所有权注册表+HTTP 写转发+迁移协议+seq 水位锚+双实例 E2E；同时必须重构 E41 四处依赖（SV 门/缓存/prom 注册表/模型缓存），否则多实例即**假接纳**；unit 算式与 MemoryMax 全部重算；nginx sticky 入仓 | 极大（按总目录原文=「全家桶」），且收益为 0（容量线未触发） | **不推荐** |
| A2 | Y7 明确**关闭**多实例线，把它写成「容量触发制」：评估线保留（RSS>600MiB/loadedDocs>40/部署窗不可接受），触发后再单独立项，且届时必须连 E41 四处一起做 | 零代码；只在总目录 Y7 行与 spec 落一条显式裁定 | 极小 | **推荐** |
| A3 | 折中：只做「多实例前置准备」（DocRegistry owner 抽象收窄+COLLAB_LEASE_SCOPE 加行），不做真多实例 | 中等；但抽象无消费方=投机性代码，违 AGENTS.md「不做任何推测性的尝试」 | 中 | 不推荐 |

**建议 A2。** 理由：单实例拓扑是 E23/E35/E44 的**已定裁决**，不是欠账；把「多实例」留在 Y7 范围里会让 Y7 永远无法收口（它是个容量条件触发的评估，不是上线前置）。A2 把这件事从「欠账」改成「显式关闭 + 触发条件登记」，语义准确且零成本。

**A2 的落法（若采纳）**：总目录 Y7 行首项改写为「多实例=容量触发制（评估线 RSS>600MiB 持续 15min ∨ loadedDocs>40 ∨ 部署窗不可接受 → 另立；届时连 E41 四处依赖一并重构）」；`ecosystem.config.cjs` 两处注释的「Y7」改为「容量触发制」。**不动 `instances: 1` 本身。**

### 0.2 裁定 B：pm2 替代（方案 B）做不做

**背景。** `deploy/flowweb-pm2.service:19` 与 runbook `:77` 都登记了「方案 B（删 PM2，systemd 模板单元直管双进程）登记 Y7 评估（Z115）——pm2-runtime 是过渡托管层非终态」。今天的实测暴露了 pm2 的两个具体缺陷：

1. **`nice: 10` 静默无效**（runbook `:75`，T31 演练实证）：pm2 7.0.3 不应用 ecosystem 的 `nice` 字段，unit 拉起后 worker 进程 NI 实测=0。`ecosystem.config.cjs:46` 的 `nice: 10` 目前是**结构意图而非运行面事实**。
2. **pm2-runtime 自身常驻 77.3MB**（runbook `:483`），而 unit 的 `MemoryMax=1150M` 算式里给 god 只留了 40.4MB（旧 daemon 形态值）——差值 36.9MB 由「余量 70」项吸收，即**算式已经不准**。

**三个选项**

| 选项 | 含义 | 代价 | 我的判断 |
|---|---|---|---|
| B1 | 本批做方案 B：删 pm2，写两个 systemd 模板单元（api/worker），deploy.sh 全链改写（startOrReload→systemctl restart，pm2 jlist→systemctl show，pm2 save→unit enable），runbook §1 重写，check-ecosystem 门禁重写 | 大（deploy.sh 是唯一发布入口，改它=改每次发布）；收益=省 77.3MB+真 per-process cgroup+`nice` 真生效+MemoryMax 算式闭合 | 收益真实但**今天机器有 2.5GB 空闲**，收益不是刚需 |
| B2 | 本批**不做**，但把「MemoryMax 算式」与「nice 无效」两处口径勘正落档（数字零变更，注释改实话） | 小（纯文档+注释） | **推荐** |
| B3 | 折中：保留 pm2，但把 unit 的 `MemoryMax` 按实测 77.3MB 重算（1150M→1186M 或压低 mmr） | 小；但 1186M 与「宁被杀不换页」的保守取向相悖 | 不推荐 |

**建议 B2。** 理由：方案 B 的真实收益是「省 77MB + cgroup 精度」，而机器今天有 2.5GB available；`nice` 无效的实际后果是「worker 的 ffmpeg 重活与 api 事件循环抢 CPU」，但**媒体面今天无流量**（`.env` 里 FFMPEG_PATH 已是 Linux 路径，但业务面未开放）。在零流量面上重写发布链，是拿最大的风险面换最小的收益。B2 把两处错误口径改实话，把方案 B 留给「媒体面复活」或「容量触发」时一并做。

**B2 的落法（若采纳）**：`deploy/flowweb-pm2.service:13-14` 与 `ecosystem.config.cjs:19/49` 的注释改为「pm2-runtime 实测 77.3MB > 算式 40.4MB，差 36.9MB 由余量吸收——算式勘正归媒体面复活/容量触发时」；runbook `:75` 补一句「`nice:10` 运行面未兑现，保留为结构意图」。

### 0.3 裁定 C：charter 四项与 gate-collab 六例，本批内做还是另立

**背景。** 这两件事都是「Y7 上线前门槛」的实质内容，但性质不同：

- **charter 四项**（`pitr`/`pg-sync-commit`/`minio-versioning`/`restore-drill`）今天全部 `pending`，且 evidence 里都带「证据作废 2026-11-29：2026-11-14 服务器重装，旧机窗口不可复现」前缀。今天新机实测：`archive_mode=off`、**crontab 全空（无 pg_dump 每日任务）**、MinIO 桶 `flowai` 版本化**已 enabled**（新机建桶后不知何时被开，需查证）。`trafficTier` 今天=`dev-test`（2026-11-30 我改的，原 `production`）。
- **gate-collab 六例**：perf 用已退役的 `probe.reconcile`（Y2 A3 删除）、public 要真 MinIO PNG 但 gate 固定 `MINIO_INIT=skip`、另 4 例「改动前既存、尚未定性」。

**三个选项**

| 选项 | 含义 | 我的判断 |
|---|---|---|
| C1 | 两件都进 Y7 | Y7 变巨批：要动 PG 配置+写 crontab+重跑恢复演练+改 gate 装置+修 6 个 e2e；跨度从「配置」到「测试债」，风险混杂 |
| C2 | 两件都另立（Y7 只做 A2+B2 的文档裁定 + 剩下的运维清单） | Y7 退化为「文档批」，失去「上线前运维」的实质；且 charter 四项本来就是 Y7 的验收项 |
| C3 | **charter 四项进 Y7（它们是 Y7 的核心验收），gate-collab 六例另立** | **推荐**：charter 四项是「能不能开生产流量」的判据，属 Y7 本体；gate-collab 六例是测试债，性质独立，且用户 2026-11-30 已明确说「这 6 个失败另立项」 |

**建议 C3。** 这与用户 2026-11-30 的原话一致：「选第 1 条。先把新机跑起来，这 6 个失败另立项。」

**C3 的落法（若采纳）**：Y7 范围含 charter 四项重取（§3.2）；gate-collab 六例单独写一份 spec（可命名为 `2026-12-xx-collab-gate-triage-design.md`），本 spec 只在 §1.4 登记「六例清单与已知定性」作为移交输入。

### 0.4 冻结契约（三项裁定确认后不再改）

1. **不动 `instances: 1`**（若 A2）——多实例是容量触发制，不是 Y7 交付物。
2. **不重写发布链**（若 B2）——`deploy.sh` 的 pm2 调用形态本批零改动。
3. **charter 四项的通过必须带新机证据**——旧机 2026-11-11 窗口文本只能作为历史段保留，**不得**作为 `passed` 的理由（`docs/superpowers/collab-ops-runbook.md` §15「重取纪律」已写死）。
4. **MinIO `flowai` 桶在证据重取完成前不得被写入新对象**（Y6 spec §10.2 第 2 条：`--live` 重做完成前禁止打 `flowai`）——这条约束与 charter `minio-versioning` 项直接冲突，见 §3.2.3 的处置。
5. **gate-collab 六例不在本批修**（若 C3）——本批不得为了让 gate 变绿而改 `MINIO_INIT`、不得复活 `probe.reconcile`。

---

## §1 基线快照（2026-11-30 实测，HEAD=`00378d10`）

### 1.1 仓库面

| 锚 | 事实 |
|---|---|
| `docs/superpowers/specs/2026-11-26-y6-snapshot-restore-design.md:7` | 「Y7 挂起，启动条件改为『裸机部署拓扑定案之后另立』；『上线前』不再表示『首次上线之前』」——**该条件今天已满足**（新机裸机部署完成） |
| 同上 `:8` | 「E33 客户端 doc 重建不进 Y6，总目录 §0.2 另立挂起项」 |
| 同上 §10.2 | ①A3 SETTLED 槽位（`unique(intentRowId,execSeq)` 扩进生命周期代）②MinIO `--live` 重做前禁止打 `flowai` |
| 同上 §10.3 | ①`check-int-coverage` 的 `MIN_TOTAL` 235→约 900 ②`collab.module.ts` controllers 清单无门禁锚 ③`collab-env-single-source` 正则数字后缀缺口 |
| `scripts/production-charter.json:4` | `"trafficTier": "dev-test"`（2026-11-30 `99d5d76e` 由 production 改回） |
| 同上 `:17/:25/:33/:41` | 四项 `status: pending`，evidence 均以「证据作废 2026-11-29」开头 |
| `scripts/lib/gate-decision.mjs:44-58` | `decideCharter`：未过集合=`pending` ∨ `armed`；production 档另查 `waived` 缺 evidence |
| `deploy.sh:63` | 工作树脏即 exit 1——**`--skip-preflight` 也不豁免** |
| `deploy.sh:65` | HEAD 非 `origin/master` 祖先即 exit 1 |
| `deploy.sh:86-87` | charter 门与 gate-collab 均在 preflight 内，`--skip-preflight` 时整段跳过 |
| `scripts/gate-collab.mjs:26` | `MINIO_INIT: 'skip'` 硬编码 |
| `ecosystem.config.cjs:15/:44` | 两处 `instances: 1` |
| `ecosystem.config.cjs:46` | `nice: 10`（pm2 7.0.3 不应用——runbook `:75`） |
| `deploy/flowweb-pm2.service:35-36` | `MemoryMax=1150M` / `MemorySwapMax=128M` |
| `deploy/postgres/pitr-template.conf:3` | 「模板未启用——服务器零动作」 |
| `scripts/check-gate-evidence.mjs:17-24` | 六份 manifest：`g1`-`g5`+`g6a` |

### 1.2 门禁现状（今天实跑）

```
$ node scripts/check-gate-evidence.mjs
check-gate-evidence: 发布门红（T34）——缺证据/漂移，不发布：
  - gate-evidence/g1.json: commit 1bbf078c… 之后生产码漂移 756 文件（apps/packages）
  … g2/g3/g4/g5/g6a 同款
```

**含义**：T34 发布门今天**红**，六份 manifest 的 `commit` 锚点是 2026-11-06 的 `1bbf078c`，之后 756 个生产文件变更从未重认证。这不是 Y7 引入的，但**它是「上线前」必须处理的门**——按 Y6 spec §10.2 的口径，发布门漂移属「Y7 走到发布才必做」。

### 1.3 新机实测（2026-11-30，`ubuntu@43.142.181.215`）

| 项 | 实测值 | 与 Y7 的关系 |
|---|---|---|
| 内存 | total 3659MB / used 1157MB / available 2502MB | 多实例评估线（RSS>600MiB）**未触发** |
| 磁盘 | `/dev/vda2` 69G，已用 7.5G（12%） | PITR 归档目录预算充足 |
| PG | `wal_level=replica` / `archive_mode=off` / `synchronous_commit=on` / `fsync=on` / `full_page_writes=on` | charter `pg-sync-commit` 的四项**已有三项为 on**，`archive_mode` 未开=charter `pitr` 未实施 |
| `crontab -l`（ubuntu） | **`no crontab for ubuntu`** | 每日 pg_dump 任务**不存在**——`scripts/pg-dump-daily.sh` 在位但从未安装 |
| `sudo crontab -l`（root） | 仅腾讯云 stargate 一条 | 同上 |
| `/home/ubuntu/backups/` | 只有今天部署产生的 `pre-migrate-*.dump` 3 份 + 证书备份 | **无任何 `daily-*` 备份** |
| `/home/ubuntu/wal-archive` | **不存在** | PITR 归档目录未建 |
| MinIO `flowai` 版本化 | **`versioning is enabled`** | 见 §3.2.3：与 Y6「禁止打 flowai」约束冲突 |
| `.env` 媒体路径 | `FFMPEG_PATH=/usr/local/bin/ffmpeg`、`FFPROBE_PATH=/usr/local/bin/ffprobe` | 旧机 Windows 路径残留（runbook 偏离 44）**在新机已消失** |
| `mc` | `/usr/local/bin/mc` 在位 | 版本化操作可用 |

### 1.4 移交输入：gate-collab 六例清单（不在本批修，若 C3）

| 用例 | 现状定性 | 移交依据 |
|---|---|---|
| `collab-specb-perf.e2e.spec.ts` | 调 `probe.reconcile`——Y2 A3 已退役该函数（`apps/web/src/stores/specbPerfProbe.ts:6-7` 注释明载），`specbPerfProbe.test.ts` 同批断言 | 需重写探针或删用例 |
| `collab-specb-public.e2e.spec.ts` | 断言 `naturalWidth > 0` 需真 MinIO 对象，gate 固定 `MINIO_INIT=skip` | 需 gate 为该 spec 单独起 MinIO 或改用夹具对象 |
| `collab-r2-commands.e2e.spec.ts`（2 例） | 「改动前既存、尚未定性」 | 待 triage |
| `collab-specb-geometry.e2e.spec.ts` T2a / T5b | 同上 | 待 triage |

> 这 6 例的确切失败签名需在另立项时重跑取得；本表只登记「已知两类根因 + 两类未定性」。

---

## §2 范围与非目标

### 2.1 本批范围（按 C3 + A2 + B2 建议，待裁定）

| 块 | 内容 | 性质 |
|---|---|---|
| **Y7-1** | 多实例线显式关闭 + 容量触发条件登记（总目录 Y7 行 + ecosystem 注释 + spec 落档） | 文档/注释，零代码 |
| **Y7-2** | pm2 口径勘正（MemoryMax 算式 77.3MB vs 40.4MB、`nice` 无效）落档 | 文档/注释，零代码 |
| **Y7-3** | charter `pg-sync-commit` 重取（四项 SHOW + 恢复腿随 Y7-4） | 服务器操作+证据 |
| **Y7-4** | charter `pitr` 重取：WAL 归档开启 + 归档目录 + 恢复演练（`full-stack-backup.md` §5.2 六步） | 服务器操作+证据 |
| **Y7-5** | charter `restore-drill` 重取：pg_dump 轨 + PITR 轨双轨实弹 | 服务器操作+证据 |
| **Y7-6** | charter `minio-versioning` 重取：处置 Y6「禁止打 flowai」约束后取证 | 需先解冲突（§3.2.3） |
| **Y7-7** | 每日 pg_dump crontab 安装 + 水位守护（新机今天完全没有） | 服务器操作 |
| **Y7-8** | T34 发布门六份 manifest 重认证（`check-gate-evidence` 756 文件漂移） | 需先裁定是否本批做（§2.2） |
| **Y7-9** | runbook §9.2/§12 内存与容量数字按新机重算（旧值来自 1.9G 机器，新机 3.6G） | 文档 |

### 2.2 本批不做（非目标）

1. **多实例**（若 A2）——容量触发制。
2. **pm2 替代方案 B**（若 B2）——留给媒体面复活/容量触发。
3. **gate-collab 六例修复**（若 C3）——另立项。
4. **E33 客户端 doc 重建**——Y6 spec §8 已明确「总目录 §0.2 另立挂起项」，不进 Y7。
5. **A3 SETTLED 槽位**——Y6 §10.2 说「下份 spec」处理，但它属恢复域，不是上线运维；**本 spec 明确不认领**，需在 Y7 立项时确认它归谁（见 §3.1 待裁项 D）。
6. **`check-int-coverage` 的 `MIN_TOTAL` 抬到 900**——Y6 §10.3 的杂务项，与本批无耦合，可顺手做也可另立（建议顺手，见 §3.1 待裁项 E）。
7. **`collab.module.ts` controllers 门禁锚**、**`collab-env-single-source` 数字后缀**——Y6 §10.3 另两项，建议另立。
8. **微信支付商户 IP 白名单核验**——今天迁移遗留的待验证项，属支付域，不属 Y7 运维面；本 spec 只登记（§1.3 未列，见 §3.1 待裁项 F）。

---

## §3 详细设计

### 3.1 待裁项汇总（spec 确认时必须逐条回答）

| # | 待裁项 | 我的建议 | 若不裁的后果 |
|---|---|---|---|
| A | 多实例做不做 | 不做（A2） | Y7 无法收口 |
| B | pm2 替代做不做 | 不做（B2） | 发布链大改，收益非刚需 |
| C | charter 四项进 Y7 / gate-collab 六例另立 | charter 进 Y7、六例另立（C3） | 批范围失控 |
| D | A3 SETTLED 槽位归谁 | 建议归「恢复域后续批」，Y7 不认领 | Y7 范围蔓延到恢复域 |
| E | `MIN_TOTAL` 235→900 是否顺手做 | 建议顺手做（一条 sed 级改动 + 复跑） | 门禁继续盖不住成片丢测试 |
| F | 微信支付商户 IP 白名单核验 | 建议单独一条待办（非本批） | 支付在换机后可能被商户平台拒 |
| G | T34 六份 manifest 重认证是否进 Y7 | 建议进（它是「上线前」的发布门，与 Y7 语义一致） | 发布门持续红，上线无门可过 |

### 3.2 charter 四项重取设计

#### 3.2.1 通则

`docs/superpowers/collab-ops-runbook.md` §15「重取纪律」已写死四步：保留原文作历史段 → 去掉「证据作废」前缀 → 追加新服务器窗证据 → `status` 改回 `passed`。本批严格照此执行，**不得**只删前缀。

每项的证据必须包含：①实测命令原文 ②输出 ③落盘文件路径（`gate-evidence/` 下）④观察日期晚于 2026-11-14。

#### 3.2.2 `pg-sync-commit`

四项 SHOW 今天已实测：`synchronous_commit=on` / `fsync=on` / `full_page_writes=on` / `wal_level=replica`。缺的是**恢复腿**——`synchronous_commit=on` 的恢复面实测依赖 PITR 演练（探针不丢），因此本项与 Y7-4 同窗执行、共用证据文件。

#### 3.2.3 `minio-versioning`（有硬冲突，必须先解）

**冲突**：Y6 spec §10.2 第 2 条写「MinIO `--live` 重做完成前**不得再打 `flowai`**」，而 charter `minio-versioning` 的原文证据正是「生产桶 `flowai` 版本化实证」。今天实测 `flowai` 已经是 `versioning is enabled`——即**版本化状态本身已满足**，缺的是「三态行为实证」（同 key 双 PUT=v1/v2 + 软删=DeleteMarker）。

**三个解法**

| 解法 | 含义 | 风险 |
|---|---|---|
| M1 | 直接对 `flowai` 做三态实证（双 PUT + 软删 + 清理） | 违反 Y6 §10.2 禁令；若探针写坏对象，真实产物受损 |
| M2 | 建**专用探针桶** `flowai-versioning-probe`，在同一 MinIO 实例上做三态实证，charter evidence 写「同实例专用桶实证 + `flowai` 版本化状态只读确认（`mc version info`）」 | 与 Y6 §10.2 的重做清单第 1 条（专用探针桶）一致；**推荐** |
| M3 | 只记录 `mc version info flowai` 输出，不做行为实证 | 证据不足（charter requirement 是 RPO≤15min，需行为面） |

**建议 M2。** 理由：Y6 §10.2 的重做清单第 1 条就是「专用探针桶」，M2 正是照它执行；`flowai` 只用只读命令确认版本化在位，不写任何对象。

**若采纳 M2，需先裁一项**：Y6 §10.2 说「重做完成前不得再打 `flowai`」——本方案对 `flowai` 执行 `mc version info`（只读）。**我判断只读查询不属于「打」**，但这需要用户确认，因为 Y6 原文没有区分读写。见 §3.1 待裁项 H（新增）。

#### 3.2.4 `pitr` + `restore-drill`

按 `docs/superpowers/full-stack-backup.md` §5.2 六步执行。新机与旧机的三处差异必须处理：

1. **PG 版本**：新机 `psql (PostgreSQL) 16.15`（旧机 16.14）——`pitr-template.conf:6` 注释写的是 16.14，需勘正。
2. **`archive_command` 语义**：模板 `:18` 用 `test -f … || cp`（T39 修复版），注释 `:22-23` 明写「fail-loudly vs skip 的语义再裁决挂 Y7 启用时」——**本批必须给出裁决**（建议：维持 skip 语义，因为 `archive_command` 返回非零会阻塞 WAL 回收，空间风险大于「少归档一段」的 RPO 风险；但需在 spec 落明）。
3. **`restore-drill` 的两用例**：①PITR/pg_dump 恢复后 WAL 不复活（bump historyId→旧段 quarantine→fail-closed→换代再开放写）②主备切换后 Durable 不丢（单机档=主库本地提交口径）。用例①的本地腿（T31 装置 `scripts/drill-fault.mjs`）已实弹全绿，**服务器形态复演腿**才是重取对象。

### 3.3 每日 pg_dump crontab（Y7-7）

`scripts/pg-dump-daily.sh` 在位（3855 字节，2026-10-16）但**从未安装**。设计：

- 安装到 `ubuntu` 用户 crontab（与 check-collab-health 同用户，runbook §6 先例）；
- 时间=03:17（runbook `:633` 旧机历史值，沿用）；
- 水位守护：>85% 优先删最旧（脚本内已实现，需实测验证）；
- 保留分层：按 `full-stack-backup.md` 的保留表；
- 首跑证据落 `gate-evidence/`。

### 3.4 T34 发布门重认证（Y7-8，若待裁项 G 采纳）

六份 manifest（`g1`-`g5`+`g6a`）的 `commit` 字段从 `1bbf078c` 重认证到当前 HEAD。按 T34 的机器判定（`scripts/check-gate-evidence.mjs`）：

1. 每份 manifest 的 `cases` 全 `pass`（95 cases）；
2. `invariant` 全过（38 条）；
3. `artifact` 齐；
4. `commit` 认证 + 生产码零漂移（`git diff <commit> -- apps packages` 空）。

**这是本批最重的一块**——756 文件漂移意味着六份 manifest 的所有 case 都要在新代码树上重跑。是否本批做，取决于待裁项 G。

---

## §4 验收标准（红测先行）

| # | 验收 | 红相（先证伪） | 绿相 |
|---|---|---|---|
| V1 | 多实例裁定落档 | 总目录 Y7 行仍含「多实例全家桶」 | 行内改为「容量触发制」+ 触发条件三行 |
| V2 | pm2 口径勘正 | `flowweb-pm2.service:13` 仍写「40.4」且无勘正注 | 注释含实测 77.3MB 与差值去向 |
| V3 | `pg-sync-commit` 重取 | `decideCharter` 对 `pg-sync-commit` 报 pending | `check-production-charter` PASS（该档） |
| V4 | `pitr` 重取 | `SHOW archive_mode` = off | = on + 归档目录有段 + 恢复演练通过 |
| V5 | `restore-drill` 重取 | 只有本地腿证据 | 服务器双轨（pg_dump + PITR）证据落盘 |
| V6 | `minio-versioning` 重取 | evidence 含「证据作废」前缀 | 专用探针桶三态实证 + `flowai` 只读确认 |
| V7 | crontab 安装 | `crontab -l` 无 `pg-dump-daily` | 有 + 首跑产出 `daily-*` 文件 |
| V8 | T34 发布门（若 G 采纳） | `check-gate-evidence` 红 6 条 | exit 0 |
| V9 | runbook 数字重算 | §9.2/§12 仍写 1.9G 机器值 | 按 3659MB 重算并标注采集日 |

---

## §5 出口判据 / 回滚 / 冻结契约

**出口判据**（全部满足才可出口）：

1. V1-V7、V9 全绿；V8 视待裁项 G。
2. `pnpm verify` 全绿（含 doc-gate / spec-consistency / census）。
3. 工作树干净，HEAD 在 `origin/master`。
4. 每项 charter 证据落 `gate-evidence/` 并在 JSON 中引用路径。
5. `trafficTier` 是否改回 `production` ——**本批不改**，由用户在四项全 `passed` 后单独裁定（避免重演「改档后证据作废」）。

**回滚**：

- PG 配置（`archive_mode`/`archive_command`）：`cp ~/backups/postgresql.conf.bak-<ts>` 恢复 + `systemctl restart postgresql`。
- crontab：`crontab -r`（或恢复备份）。
- charter JSON：`git revert`。
- **恢复演练失败不构成回滚**——它说明 PITR 未就绪，`pitr` 项继续 `pending`，这正是门禁的语义。

**冻结契约**：见 §0.4。

---

## §6 探针与失败分支

### 6.1 探针前置（每条新守卫 5 分钟可证伪）

| 守卫 | 探针 | 预期 |
|---|---|---|
| `decideCharter` 对重取项的判据 | 把 `pg-sync-commit` 临时改 `passed` 但 evidence 仍带「证据作废」前缀 | 应 fail（若 fail 则重取纪律有机器执法） |
| `archive_command` 幂等 | 手工执行两次 `test -f X \|\| cp %p X` | 第二次 exit 0 且不覆盖 |
| crontab 水位守护 | `BACKUP_DIR=/tmp` 灌满假文件到 >85% | 删最旧、保留最新 |
| T34 门 | 临时改一份 manifest 的 commit | 红 |

### 6.2 失败分支三行表

| 守卫 | ①依赖缺失 | ②异常态 | ③判据可达 |
|---|---|---|---|
| `archive_command` | 归档目录不存在 → PG 无限重试阻塞 WAL 回收 | 磁盘满 → `cp` 失败 → 同上 | 可达（归档失败即 `pg_stat_archiver` 有失败计数） |
| crontab 水位守护 | `BACKUP_DIR` 不存在 → 脚本应 die 而非静默 | 备份文件损坏 → 保留最新 N 份时需校验 | 可达 |
| `decideCharter` | JSON 缺字段 → zod 拒 | 未知状态值 → **既有洞**（Y6 批外登记），本批不改 | 可达 |
| 专用探针桶 | 桶不存在 → 建桶 | MinIO 不可达 → 跳过并记 fail | 可达 |

---

## §7 冲击面

### 7.1 删除类 census

本批**无代码删除**。唯一「删除」是 `gate-evidence/` 内旧证据文件的处置：

| 对象 | 生产调用点 | 测试夹具 | 扫描门禁 | allow 自证 | re-export |
|---|---|---|---|---|---|
| 旧 `server-window-2026-11-11.txt` 内的作废段 | 零 | 零 | `check-gate-evidence` 不读它 | N/A | N/A |
| 无 | — | — | — | — | — |

### 7.2 修改类冲击面（plan 阶段按符号 grep 落实）

| 文件 | 改动 | 消费点 |
|---|---|---|
| `scripts/production-charter.json` | 四项 status + evidence | `decideCharter`、`deploy-guard.test.mjs:136`、`check-production-charter.mjs` |
| `docs/superpowers/specs/2026-10-06-canvas-yjs-arch-upgrade-review.md`（总目录 Y7 行） | 范围改写 | doc-gate canonical（该文件是 canonical） |
| `ecosystem.config.cjs` | 注释 | `check-ecosystem.mjs` |
| `deploy/flowweb-pm2.service` | 注释 | 无门禁读注释 |
| `docs/superpowers/collab-ops-runbook.md` | §9.2/§12/§15 | doc-gate canonical |
| `deploy/postgres/pitr-template.conf` | 版本号 + 语义裁决注 | 无 |
| `gate-evidence/*.json`（若 G） | 六份 manifest 重认证 | `check-gate-evidence.mjs` |

---

## §8 RPO/RTO、观测面、CI 载体（纪律 6/7）

### 8.1 RPO/RTO 影响

| 项 | 本批前 | 本批后 |
|---|---|---|
| PG RPO | **≤24h**（每日 pg_dump 未安装 ⇒ 实际**无自动备份**） | ≤5min（PITR 归档，`archive_timeout=300`） |
| PG RTO | 无演练数据 | ≤30min（PITR 恢复演练实测值） |
| MinIO RPO | 版本化已开（今天实测） | 同（本批只取证不改配置） |
| 站点 RTO | 未测 | 本批不测（属容量/可用性面） |

> **重要**：今天新机**没有任何自动备份**（crontab 全空、`backups/` 只有部署产生的 pre-migrate dump）。这是当前最严重的运维缺口，Y7-7 优先级应高于其它项。

### 8.2 新增观测面

| 观测 | 载体 |
|---|---|
| `pg_stat_archiver` 失败计数 | 服务器巡检（runbook §6 告警链已有框架，本批接一条） |
| 备份文件龄 | 同上（>26h 未更新即 P1） |
| 磁盘水位 | 已有（deploy.sh >85% 拒部署） |

### 8.3 CI 载体与门禁声明

| 门 | 载体 | 失败是否阻塞发布 | 故意变红证据 |
|---|---|---|---|
| `check-production-charter` | `deploy.sh:86` preflight（唯一载体，**不在 CI**） | 阻塞 `full`/`api` | 今天 `dev-test` 档放行；改 `production` 后四项 pending 必红（Y6 批已实测） |
| `check-gate-evidence` | **无载体**（未挂 verify、未挂 deploy） | 不阻塞（这是已知缺口） | 今天手跑红 6 条 |
| `doc-gate` | `verify` 链（`scripts/verify-manifest.mjs:18`） | 阻塞 verify | 已有多轮历史 |
| crontab 安装 | **无自动载体**（手工操作） | 不阻塞 | 本批须补一条 runbook 检查项 |

> **待裁项 I（新增）**：`check-gate-evidence` 今天**无任何载体**——它是「发布门」但没人跑。是否本批给它挂一个载体（建议挂 `deploy.sh` preflight 的 release 档，或单独 `pnpm verify:release`）？若不挂，Y7-8 做完也只是「今天绿」，下次照样漂移。

---

## §9 运行面三件套（纪律 8/9）

| 项 | 本批是否改变 | 说明 |
|---|---|---|
| 进程定义 | **否**（若 B2） | pm2 双进程形态零改动 |
| 内存上限 | **否**（若 B2） | `MemoryMax=1150M` 数字不变，只勘正注释口径 |
| 关停时长 | **否** | `kill_timeout` 45000/120000 零改动 |
| 事件循环预算 | **不涉及** | `archive_command` 由 PG 后台进程执行，不在 Node 事件循环；`pg-dump-daily.sh` 是 cron 独立进程 |

磁盘预算：PITR 归档按当前写入量估算（新机库 225KB dump，WAL 段 16MB/段，`archive_timeout=300` 意味着低流量下每 5min 最多一段）→ 每天最多 288 段 × 16MB ≈ 4.6GB 上限（实际远低）；磁盘 59G 可用，纳入 >85% 水位巡检。

---

## §10 待用户裁定清单（spec 确认前必须回答）

| # | 问题 | 选项 | 我的建议 |
|---|---|---|---|
| A | 多实例做不做 | 做 / 不做（容量触发制） | **不做** |
| B | pm2 替代方案 B 做不做 | 做 / 不做（只勘正口径） | **不做** |
| C | charter 四项与 gate-collab 六例的归属 | 都进 / 都另立 / charter 进+六例另立 | **charter 进、六例另立** |
| D | A3 SETTLED 槽位归谁 | Y7 / 恢复域后续批 | **恢复域后续批** |
| E | `MIN_TOTAL` 235→900 是否顺手做 | 做 / 另立 | **顺手做** |
| F | 微信支付商户 IP 白名单核验 | 本批 / 单独待办 | **单独待办** |
| G | T34 六份 manifest 重认证是否进 Y7 | 进 / 另立 | **进**（它是上线发布门） |
| H | `mc version info flowai`（只读）是否违反 Y6「禁止打 flowai」 | 允许只读 / 完全禁碰 | **允许只读**（需你确认） |
| I | `check-gate-evidence` 是否本批挂载体 | 挂 / 不挂 | **挂**（否则门形同虚设） |
| J | `trafficTier` 何时改回 `production` | 本批 / 四项全过后单独裁 | **四项全过后单独裁** |

---

## §11 裁定记录

（待 §10 逐条回答后回填。）
