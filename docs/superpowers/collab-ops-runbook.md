<!-- doc-status: active -->

# collab 部署运维手册（Y0a-4）

协作画布上线后的部署、迁移、回滚与告警操作手册。所有数值实证出处：`docs/superpowers/deploy-server-profile-2026-10.md`（下称 server-profile，采集基准 commit `850b35cd`）。部署脚本唯一源=`deploy.sh`（v4.2），进程定义唯一源=`ecosystem.config.cjs`（冻结契约 9）——本章不复刻全量命令，只解释语义与判定。

## §0 前置条件

部署链每个外部前置及其 T0 实测状态——任何一条不满足，对应环节 fail-closed 拒绝。

> **✅ 换机完成（2026-11-30）**：服务器=`43.142.181.215`（旧机 `101.42.94.107` 停用），本文 ssh 指令已同步，
> 应用已从本地部署上线（`version.json` git=`a44e7d1f`）。**新机实测**：Ubuntu 24.04.4 LTS / VM-0-4-ubuntu /
> 4C·3659MB·69G(12%) / Node v22.23.5 / pnpm 9.15.9 / pm2 7.1.2 / PG **16.15** / Redis 7.0.15 / nginx 1.24.0 /
> ffmpeg·ffprobe **n8.1.3** pin / MinIO RELEASE.2025-07-23（`/data/minio`，桶 `flowai` 已开版本化）/
> Redis 三件=appendonly yes+everysec+maxmemory **256mb**+noeviction（新机内存 3.6G，未沿用旧机 128mb）。
> 下表「T0 实测」列仍为旧机档案值（判定方式列不变、仍然有效）；**§9.2/§12 的内存/容量数值需按新机 3.6G 重算**，
> 未重算前不得沿用旧机判据。部署期新增三项首装修复见 `deploy.sh`（patches/ 上传面 / ③.5 首装分流）。

| 前置 | 判定方式 | T0 实测（server-profile） |
|------|---------|--------------------------|
| 服务器 Node ≥22（fetch+WebSocket 双门——deploy-guard 用 fetch；collab-smoke 的 provider 用原生 WebSocket，Node 20 无→冒烟必挂 `WebSocket is not defined`） | cutover ⓪ 内置断言（`typeof fetch==='function'` + `typeof WebSocket==='function'` 双查） | v22.23.3 ✓（Y0a-4 T12 由 20.20.2 升级——nodesource 20.x→22.x） |
| pg_dump 在位（cutover ② 迁移前备份） | cutover ② 直接执行，缺即失败 | /usr/bin/pg_dump 16.14 ✓（[6]） |
| rsync（cutover ③.5 账本迁移加速） | 可选——缺失回退 `cp -a` | /usr/bin/rsync ✓（[6]） |
| SSH 私钥 | 本地 `~/.ssh/flowweb_server` | deploy.sh 内置路径 |
| COLLAB_ADMIN_TOKEN（drain 唯一凭据，W23） | cutover ① guard pre 段检查存在性 | **未设**（[2]/[F7]）——**首次部署前必须新增** |
| 服务器 .env 可被 shell 工具直读 | grep/cut 拼 DSN 前须 strip `\r` | CRLF/LF 混合行尾（[F8]）——psql 直读曾报 `database "flowweb" does not exist`（库名被 `\r` 污染）；应用侧 dotenv 加载器会 strip，仅裸 shell 工具受影响 |

**首次部署前必须做**：向服务器 `apps/api/.env` 追加 `COLLAB_ADMIN_TOKEN=<openssl rand -hex 32 生成>`（chmod 600 已满足，[4]）。无令牌时 drain 403 fail-closed，guard pre 段必失败——这是 W23 有意设计（无凭据=不可 drain=不可部署），不是故障。

**本地跑 preflight 前必须停本地 dev API**：preflight 的 int 单源链会操作 `CollabLease` 单行，会把在跑的 dev 实例 fenced（deploy.sh preflight 内有同款提示）。

**Windows 本地调试 deploy.sh**：用 Git Bash 绝对路径（如 `"C:\Program Files\Git\bin\bash.exe" ./deploy.sh api`）——PATH 上的 `bash` 是 WSL stub，实测 `E_ACCESSDENIED`；`bash -n` 语法校验由 CI 承载。

## §1 pm2 迁移（现行实例 → ecosystem 唯一定义）

把现行裸参数 pm2 实例（`--max-old-space-size=384`、kill_timeout 默认 1600ms、无 max_memory_restart，M1 基线）切换到 `ecosystem.config.cjs` 唯一定义（fork/1 实例/kill_timeout 45000/max_memory_restart 1G/old-space 512/COLLAB env 白名单注入）。

**唯一命令（幂等，首启/更新均同一条）**：

```bash
cd /home/ubuntu/flowweb && pm2 startOrReload ecosystem.config.cjs --update-env && pm2 save
```

- deploy.sh cutover ⑤ 自 T31 起为**三步序**（`--only flowweb-api`→ready 绿→`--only flowweb-worker`→`pm2 save`——§3.1）；上方单命令=双 app 一并拉起，仍是**事故手工恢复**的合法形态（顺序正确性由 worker ready 门兜底，见 §3.1）。本文列出是为手工恢复时与脚本语义保持一字不差。
- **禁 `pm2 delete flowweb-api` 再 start**：绕过 drain 拒重启机制，且制造无守护窗口（ WS 断连无计划窗口可言）。重生进程一律走 startOrReload。
- **禁 `pm2 restart` 代替**：restart 不重读 ecosystem 文件（B1′）——改了 `ecosystem.config.cjs` 只有用 startOrReload 才生效。
- `--update-env` 会把当前 shell 全量 env 记入 pm2_env——**部署会话禁止 export 无关变量**（B25；cutover/rollback 体内仅白名单 `GIT_COMMIT_HASH`）。

**迁移自证（独立 ssh，不依赖部署会话）**：

```bash
ssh -i ~/.ssh/flowweb_server ubuntu@43.142.181.215 \
  "pm2 jlist | node -e \"const a=JSON.parse(require('fs').readFileSync(0,'utf8'));const j=a.find(x=>x.name==='flowweb-api');console.log(JSON.stringify({mode:j.exec_mode,instances:j.instances,kill_timeout:j.pm2_env.kill_timeout,max_memory_restart:j.pm2_env.max_memory_restart,old_space:j.pm2_env.node_args,status:j.pm2_env.status,restart_time:j.pm2_env.restart_time,commit:j.pm2_env.GIT_COMMIT_HASH}))\""
```

期望：`mode=fork_mode`、`instances=1`（E35 单实例钉死）、`kill_timeout=45000`（≥关停链 22s+垫）、`max_memory_restart=1073741824`、`old_space` 含 `--max-old-space-size=512`、`status=online`。数值依据：server-profile 数值推导（算式 1/2：512+384=896≤1024；1710.6≤1900）。

**服务器 `apps/api/src` 目录**：零构建锚落地后服务器只作部署树（provision_tarball 不再上传 src……铺底 tar 含 src 但构建在本地），首次 full 部署后服务器 `apps/api/src` 即退役冗余，可删（不影响任何运行路径——运行只读 `apps/api/dist`）。

### §1.1 systemd 托管 unit（flowweb-pm2.service——Y0c T31/Z115 P3+Z85）

**形态唯一源=`deploy/flowweb-pm2.service`**（本节不复刻全文）：`pm2-runtime` 前台托管（`Type=simple`——无 PIDFile/forking 形态，日志直进 journal：`journalctl -u flowweb-pm2 -f`）+`User=ubuntu`+`Environment=PM2_HOME=/home/ubuntu/.pm2` 显式对齐**防第二 god**（root 的 pm2 daemon 与 ubuntu 的互不可见——systemctl/pm2 操作落空面）+`MemoryMax=2200M`+`MemorySwapMax=128M`+`Restart=on-failure`+`RestartSec=5`。

**分层防线（Z85 写死——各层各管各的，禁越权调参；关停时间轴层=T31 评审补）**：

| 层 | 机制 | 现值 | 语义 |
|----|------|------|------|
| 第一层 per-process | PM2 `max_memory_restart`（ecosystem） | **1G×2 维持**（T32 实测判据达标但 560/480 下调与 heap 算术冲突无解——§9.2/§0.6 偏离 50；重设计归 Y7） | 单进程超限→pm2 只重启该 app（另一进程无感） |
| 机器兜底 | cgroup `MemoryMax`（本 unit） | 2200M（稳态口径三句：p95 api 230.5+worker 树 197.4+pm2-runtime 77.3≈505MB；一次 4K ffmpeg 峰值 1411MB 合计约 1915<2200，旧值 1150M 会在机器还有空闲时杀掉这次 ffmpeg；两 Node 进程同时顶 1G 再叠 ffmpeg=第二层 cgroup 兜底杀 RSS 最大者） | 双进程+god 总量超限→内核杀 RSS 最大者（=泄漏者），pm2 autorestart 拉起=**设计行为**非事故 |
| unit 级故障 | systemd `Restart=on-failure` | RestartSec=5 | god 崩溃（pm2 autorestart 管不了自己）→systemd 拉起整 unit |
| 关停时间轴层（T31 评审补） | systemd `TimeoutStopSec`（本 unit） | 150s | `systemctl stop`/服务器重启→罩 worker `kill_timeout=120s` 排空（ffmpeg/4K 上界，Z10）+余量——防 systemd 缺省 DefaultTimeoutStopSec=90s 在排空完成前 SIGKILL 腰斩 |

`MemorySwapMax=128M`：宁被杀不换页——换页拖垮协居 PG/Redis/MinIO（新机 3.6G 内存画像恶化先行指标，§6③）。**双 unit（api/worker 各自 cgroup）=可选探针登记（Z85），未采用**——单 unit 兜底+pm2 第一层的分工已覆盖设计动机。

**Z10 worker nice:10 CPU 优先收益（§0.6 偏离 45）最终处置（T32 降口径登记 → Y7 字段删除）**：pm2 7.0.3 不应用 `nice`，字段与断言已删除；**CPU 隔离未做**；方案 B 触发条件=媒体面真实流量。

**方案 B（删 PM2，systemd 模板单元直管双进程）触发条件=媒体面真实流量（Z115）**——pm2-runtime 是过渡托管层非终态。

**安装步骤（一次性手动——deploy.sh 不自动化 systemctl，RB5：一次性 sudo 高危操作简洁优先；2026-10-16 T31 演练实录修订版）**：

```bash
# ⓪ 预检：现有 pm2 开机机制与 pm2-runtime 路径（防第二 god；结果留部署记录）
systemctl list-unit-files | grep -i pm2      # 勘察形态：pm2-ubuntu.service（pm2 startup 产物）
systemctl is-active pm2-ubuntu               # ★可能 inactive 而 daemon 仍活（孤儿态——见②陷阱）
which pm2-runtime                            # 期望 /usr/bin/pm2-runtime（不同则同批改 unit ExecStart）
# ① 上传 unit 文件（不在 deploy 上传面——手动 scp；服务器 deploy/ 可能不存在，先建）
ssh -i ~/.ssh/flowweb_server ubuntu@43.142.181.215 'mkdir -p ~/flowweb/deploy'
scp -i ~/.ssh/flowweb_server deploy/flowweb-pm2.service ubuntu@43.142.181.215:/home/ubuntu/flowweb/deploy/
#    LF 校验=0（.gitattributes *.service eol=lf 钉死——CRLF 上服务器 systemd 解析值带 \r 即无效）
# ② 停+禁旧开机机制。★孤儿 daemon 陷阱（T31 实录）：pm2-ubuntu 在 systemd 视角可能已 inactive
#    而 God Daemon 脱离 unit 独活（本机实测 Jul 11 起）——stop 不触发 ExecStop=pm2 kill ⇒ daemon 残留。
#    此时直接 start 新 unit，pm2-runtime 以 client 身份附着既有 daemon ⇒ apps 落 unit cgroup 之外
#    ⇒ MemoryMax 兜底失效（第二 god 变体，Z115 防范对象的实弹形态）。必须显式清场并确认死透：
sudo systemctl disable --now pm2-ubuntu
sudo systemctl stop flowweb-pm2 2>/dev/null || true   # 若已误 start（附着态）先停 client
pm2 kill                                              # SIGTERM apps（api 走关停链）+daemon 退出
pgrep -f "God Daemon" && echo "daemon 残留——sudo kill <pid> 后复核" || echo "daemon 已亡"
ls ~/.pm2/pm2.pid ~/.pm2/rpc.sock 2>/dev/null && echo "残留 sock/pid——复核" || echo "pm2 home 已清"
# ③ 安装+启用新 unit（无既有 daemon 时 pm2-runtime 自 spawn——apps=runtime 直子进程，全落 unit cgroup）
sudo cp /home/ubuntu/flowweb/deploy/flowweb-pm2.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now flowweb-pm2
# ④ 验证：双 app 拉起+ready 绿+★cgroup 包含性（MemoryMax 生效前提——②陷阱的直接判据）
systemctl status flowweb-pm2 --no-pager      # Tasks 含 main.js+main-worker.js；Memory=双 app 实量
pm2 ls                                       # flowweb-api+flowweb-worker 双 online
ps -o pid,ppid,cmd -p $(pm2 pid flowweb-api) $(pm2 pid flowweb-worker)   # ppid=unit Main PID
cat /proc/$(pm2 pid flowweb-api)/cgroup      # 期望 0::/system.slice/flowweb-pm2.service
curl -s http://127.0.0.1:3000/api/ready | grep '"ready":true'
systemctl show flowweb-pm2 -p MemoryMax -p MemorySwapMax   # 期望 2306867200/134217728（=2200M/128M）
pm2 jlist | node -e "JSON.parse(require('fs').readFileSync(0,'utf8')).forEach(a=>console.log(a.name,a.pm2_env.pm_cwd,a.pm2_env.COLLAB_ROLE))"
#    期望双 app pm_cwd=/home/ubuntu/flowweb+role 各自正确（全新条目从 ecosystem 建；遗留条目
#    cwd 不随 startOrReload 更新——§0.6 偏离 45 的 ⑥.b cwd 断言捕获面）
# ⑤ 日志面（journal 直收——pm2-logrotate 只管 pm2 文件日志，journal 面由 journald 自轮转）
journalctl -u flowweb-pm2 -n 50 --no-pager
```

**回退路径（unit 安装后双 app 拉不起且原因不明——按序执行勿反复试）**：`sudo systemctl stop flowweb-pm2 && sudo systemctl disable flowweb-pm2` → 恢复旧机制 `sudo systemctl enable --now pm2-ubuntu`（或直接 `pm2 resurrect` 恢复保存的 app 表）→ 报告。

**P10 探针结论（Z102③——`--only` 与 ecosystem per-app env 块注入组合语义，部署演练实证）＝采用（三步序成立，2026-10-16）**。判据三全过：①api 3000 `/metrics` `collab_role_info{role="api"} 1` ②worker 3002 `collab_role_info{role="worker"} 1`（带 token；无 token 3000/3002 双 403=production fail-closed 姿态实证）③`pm2 jlist` 两 app `COLLAB_ROLE` 各自正确+进程 environ 实测 `COLLAB_ROLE=api`/`=worker`。终轮部署（三步序全程）后复核仍全绿。伴生实证：`--update-env` 对既有 app 条目历史 env 键为 merge 语义（api 遗留 NODE_ENV=production 历经多次部署保持）；**新建条目无历史 env**——生效层完全依赖 dotenv `.env`（§8）。

**部署演练记录（T31 零 503 四判据，RB7）＝PASS（2026-10-16，终轮代际 d073d2da，unit 托管下全链 DEPLOY_EXIT=0）**。三轮全貌：首轮 fe8b95be 全链至 ⑥.b 被 cwd 断言拦（**断言价值实证**——捕获 pm2 遗留条目 cwd 不随 startOrReload 更新的失配态，§0.6 偏离 45）→unit 切换全新建条目归一；unit 切换后巡检 P0 暴露 worker 连接命名分裂（§0.6 偏离 46 根修 prefix:'bull'）；终轮 d073d2da 全绿。

| 判据 | 结果（终轮 d073d2da） |
|------|------|
| ① ready 绿 | ⑤三步序内 api ready 4s 绿→worker 起；⑥ ready barrier 1s；guard post verdict=pass epoch 递增 |
| ② 双冒烟 | collab-smoke OK（WS→auth→load→双端写→广播互见→store→PG→重放）+exec-smoke OK（ledgerRows=4，哨兵→ECONNREFUSED 零扣费→stub200 settle 全链→stub5xx 退款归零→清理残留 0＝worker 消费端到端无 503 烧 attempts） |
| ③ failed 零新增 | 三付费队列 ZCARD 前后=execution 0→0 / ai-image-edit 1→1（历史存量）/ ai-result-download 0→0 |
| ④ 日志噪声 | WORKER_ABSENT=0、503 零命中（pm2 日志+journal） |

同窗实测：⑥.b 双进程端口归属+cwd 一致断言 OK（3000/3001→api ∧ 3002→worker ∧ worker 名下无 3000/3001 ∧ 双 cwd=/home/ubuntu/flowweb）；unit cgroup 包含性=apps 为 pm2-runtime 直子进程（Memory max 1.1G/swap 128M 罩双 app）；命名修复服务器复验=Redis CLIENT LIST **17/17 `bull:` 零 `undefined:`**+巡检 check-collab-health **exit 0**（registered≥1 转绿）；双 app 无 token /metrics 403/403（production 姿态）；内存水位演练窗 available≈977MB。

## §2 连接池量纲

连接池上限按"每进程 PrismaClient 客户端数 × connection_limit"显式预算，总额不得超过 `max_connections` 减协作头寸。

- **量纲算式（T32 双进程实测口径）**：`(api 客户端数 3×8) + (worker 客户端数 2×4) + 协作头寸 ≤ max_connections 100` ⇒ 32+头寸≤100。实例数=1（E35）。plan 字面 `(8+4)` 系每进程单池假设、与 E46 三客户端现状不符——以实测客户端数口径勘正（§0.6 偏离 47）。
- **connection_limit = 显式设置（Y0c T32/Z11——显式预算替代继承默认 CPU×2+1=5）**：env.ts 单源 role 重写 `applyDatabaseUrlConnectionLimit`（api=8/worker=4/all=8——all 从 api 预算=降级瞬态；`DB_CONNECTION_LIMIT` 常量表单源），调用位=main.ts/main-worker.ts 引导层 dotenv 后**立即**（必须先于一切 PrismaClient 构造——authPrisma 在 auth/auth.ts:12 模块顶层自建随 app.module import 即构造；§0.6 偏离 47 时序实证）。URL 对象幂等替换既有 connection_limit 参数、其余参数保留；zod schema 零改动。
- **客户端数实测（T32 静态枚举生产面）**：**api=3**——PrismaService（DI 主客户端）+ authPrisma（betterAuth 模块顶层自建）+ preload 临时客户端（其 catch 已收口 disconnect，B30——按短时峰值计）；**worker=2**——PrismaService + authPrisma（worker.module→payment.gateway→auth.ts import 闭包实证；构造在位、消费面基本不用）+ 无 preload（main-worker 无 preloadDbConfig）。
- **协作头寸**：管理/迁移/备份连接（psql/pg_dump/prisma migrate deploy）+PG superuser 预留（默认 3）——预算按 ≤10 计。**实测对账（T32 观测面非门禁）**：`pg_stat_activity` usename=flowweb 计数（idle+active）——Prisma 池懒建，idle 数<上限是正常态（limit=上限非预分配）；实测值落 §9.2。
- **max_connections = 100**（server-profile [F4]）；flowweb 库现用连接 5（[F8]，T32 前旧值），余量充足。
- **Prisma 事务 timeout ≠ URL 上的 pool_timeout**：前者是单事务时长上限（默认 5s），后者是等连接池出票的上限——池打满时报错的是 pool_timeout，调事务 timeout 无效。
- **单例收敛已三次驳回（E46）**：auth.ts 在 DI 容器外模块顶层执行，重构初始化序的爆炸面 > 三池预算收益——Y0.5 重评，本批只纳管显式预算，不改代码。

## §3 部署链语义

按 deploy.sh 执行序解释每个环节的语义、门禁与失败复原——**命令以 deploy.sh 为唯一源**。

### 3.1 模式与旗标

| 命令 | 语义 |
|------|------|
| `./deploy.sh full` | 首次铺底：tar 铺底源码树 → web → api（install/generate/migrate 由 api 链单点负责） |
| `./deploy.sh web` | 仅前端：本地 vite 构建 → 上传 → 原子切换（后端不重启） |
| `./deploy.sh api` | 仅后端：preflight → 本地构建 → 上传 → 条件 install → cutover 全链 |
| `./deploy.sh api --rollback` | 快回滚（§5），30s，跳过 preflight |

旗标：`--force-restart` 两类合法用法（drain 后未排空、目标机器不可达）——**每次使用留部署记录**；`--allow-legacy` 豁免 guard 的 legacy 进程形态检查；`--skip-smoke`/`--skip-preflight` = 本次部署**不构成判据**（强制留痕，禁用于常规发布）；`--rebuild-db` = **已退役**（Y1c T30 收口：reset 需旧 DB 消费者全停 vs cutover 链需 api 在线——结构性互斥，内嵌形态必撞死且 ssh 非交互 shell 不带 ecosystem env〔COLLAB_SPOOL_DIR 唯一注入载体〕；破坏性 reset 唯一入口=§16 人工序）；该旗标现=**指引退出**（打印 §16 人工序后 exit 1，不触任何部署/DB 操作）。**unobservable 档不可 force**：ready 无 pending（token 视图缺失）/drain 401/403（凭据失配）均属无账可算——放行即 at-risk 语义谎言；遇 guard 403 的唯一出路是核对令牌（§0/§1），不是 force。

cutover ① 的**拒重启三步**（scripts/deploy-guard.mjs）：drain（20s 续期轮询 r.ok）→ own 四零核验（own spool/stranded 帧，预算 90s，P40）→ 放行（写 `.deploy-guard-state.json` 交接 epoch）。guard 拒绝时 dist 未动、旧构建继续跑。drain 后部署中止的冻结由 **60s 自动解除**（SV12）兜底，可安全重试。重启后 post 段预算另账 120s（P35：收养窗 60s+reconciler 30s+回灌余量）。

**cutover ⑤ 三步序（Y0c T31/Z9②）**：`pm2 startOrReload ecosystem.config.cjs --only flowweb-api --update-env` → ready 短轮询绿（wait_api_ready，60s 上限）→ `--only flowweb-worker --update-env` → `pm2 save`。动机：worker 早于 api ready 时消费队列会撞 503 烧 attempts（付费队列 attempts:1=一次撞墙即用户作业失败）。**顺序是部署 UX，不是正确性承担者**——正确性兜底=worker ready 门（T26：main-worker 轮询 `/api/ready` 上限 60s 超限 exit(1) 交 pm2 autorestart，零成本退路，Z102①）。rollback 同法三步序（回滚窗不例外）。`--only` 与 per-app env 块注入的组合语义经 P10 探针部署演练实证（结论=§1.1）。⑥ post 段另有**双进程端口归属断言**（RB2/Z9③：`ss -tlnp` 判 3000/3001 listener=api 进程 ∧ 3002=worker 进程 ∧ worker 名下无 3000/3001——Z98 worker 零 HTTP/WS 面的运行态操作化）+两 app `/proc/<pid>/cwd` 一致断言（双进程同部署树）。

**⑤ 中断态如实描述（T31 评审补）**：wait_api_ready 60s 超时 ⇒ exit 1（trap SWITCHED=1 分支）时的真实状态=api dist 已切新代码（④ 已完成），而**旧 worker 进程仍持内存旧模块在消费队列**——Node 已加载代码不受 dist 切换影响，⑤ 的 worker startOrReload 未执行到。该 api 新/worker 旧**混跑窗无限期持续到人工干预**（无看门狗）；迁移 additive 锚只覆盖 DB 面，**不覆盖队列 payload 契约面**（新 api enqueue × 旧 worker consume——payload 契约不兼容时静默错处理）。处置=评估兼容性后速即 `./deploy.sh api --rollback` 或修复后重新部署，**勿过夜**。

**pre-cutover quiesce（Z114③）＝可选未采用（T31/RB4 评估结论）**：cutover ① guard 已承担「drain（POST /api/drain）+20s 续期+own 四零核验后才进重启」——「等 drain 完成再 SIGTERM」语义已在链上，独立 quiesce 步只剩缩短关停时间轴的一行脚本空间。**采用条件**＝部署窗实测关停超预算（api kill_timeout 45s 面撞线/`shutdown_undrained` 出现）时再落。

### 3.2 spool 账本目录（树外）与 ③.5 自动迁移

spool 账本目录在**部署树外** `/home/ubuntu/flowweb-data/collab-spool`（ecosystem env 注入，P47）——部署树内的 `.data` 被铺底 tar `--exclude` 纪律保护不再是唯一防线。

- **迁移在 cutover ③.5 内自动执行**（guard 之后、dist 切换之前的秒级窗口）——**勿提前手工迁移**（提前迁=guard 核验窗口内账本已被搬走，own 判据空转）。
- 改 `COLLAB_SPOOL_DIR` 必触发迁移，计数等式把关：迁移后 `old ≤ new`，不等即中止部署（人工核对）。
- T0 实测：两处旧候选目录均不存在（0 帧，[4]）⇒ 首次部署时 ③.5 判"无需迁移、仅建新目录"——属预期输出，不是跳过故障。

### 3.3 迁移 additive 纪律与 preflight 收据

- **additive 双检**：本地（preflight 内）+ 服务器（cutover ③）各跑一次 `check-migration-additive.mjs`；BASELINE='20261112120000_c1_rebaseline_init'（C1-1 终态 rebaseline，2026-11-12 第四次重置；前史=Y0b-2 T1 squash 2026-10-10 第三次重置）之后的迁移必须 additive（expand/contract）；收缩步骤（DROP 等）的豁免 = 同 commit 内抬高 BASELINE 常量并留注释。
- **migrate diff 棘轮（Y0b-2 T1）**：verify 链含 `check-migrate-diff.mjs`——prisma migrate diff（from-migrations vs schema datamodel）漂移行只许收窄禁新增，金标=`apps/api/prisma/migrate-diff-allowlist.txt`（逐字归一化行；唯一永久豁免=pricing_rule_natural_key——NULLS NOT DISTINCT 语义 Prisma 不可表达）。
- **服务器 rebuild（Y0b-2 squash）**：deploy.sh api --rebuild-db + 人工 tsx prisma/seed.ts + gate-seed + MinIO 孤儿清理 scripts/cleanup-orphaned-media.ts；数据=确认丢弃；服务器 .env 需人工补三枚 PROVIDER_MOONSHOT_API_KEY/PROVIDER_TENCENT_API_KEY/DASHSCOPE_API_KEY 密钥（deploy.sh 不传 .env——缺失=启动断言拒启）。**Y1c T30 起 DROP+migrate+seed+gate-seed 人工序已收编为 `scripts/reset-collab.mjs` 单命令全链（§16——含 spool quarantine+historyId bump 收尾）；`deploy.sh --rebuild-db` 旗标已退役=指引退出（§3.1）；MinIO 孤儿清理仍为独立人工步骤（§16 步 ④/⑥）**。
- **preflight 收据**：`.preflight-<SHA>.ok` 同 SHA 幂等复用（verify/int/migrate/additive 不重跑）；**gate-collab 不进收据**（有状态，每次部署都跑）。**收据的 CI 等价证据形态**（Y0a-4 run#1 实测登记）：本地全量 preflight 对偶 flaky（同 SHA 三轮各挂不同测试——persist-status/managed-redis/auth-reason，单跑全绿+CI 同 SHA 绿）时，收据可以"**CI 同 SHA 全绿**"为等价证据落（本例 CI run #25）——诚实登记，不复跑凑绿。
- **pm2 溯源口径（Y0a-4 T12 实测）**：pm2 8.0.0 剔除 GIT_* 前缀 shell env——显式 export+startOrReload --update-env 后 pm2_env 与 /proc environ 均无 GIT_COMMIT_HASH，P34 的 pm2_env 口径不成立；溯源以**产物口径**满足（dist/build-info.json≡本地 HEAD+cutover ④ sha256 锚绑定）；main.ts:68 Sentry release 保持 unknown（Sentry 未激活零实害；Y0.5 改名注入 FLOWWEB_GIT_SHA 或 ecosystem 承载）。
- **git 断言**：工作树不干净拒部署；HEAD 不在 origin/master 上（未经 CI）拒部署。
- **migrations 目录上传缺陷（Y0.5 登记）**：deploy_api tar 解包对远端 prisma/migrations **只覆盖不清理**——Y0a-4 T12 实测服务器残留 44 个目录含 20 个已删老迁移（已手工清理+全量重传镜像）。修复去向=Y0.5（deploy_api 上传 prisma 前清远端 migrations 目录）。**Y0b-2 squash 后首次部署必中此坑**（远端仍有 20261009031416_init/20261009040355_y0b1_funds_columns 两旧目录+_prisma_migrations 两行——migrate deploy 会判新 init 未应用而重放炸"类型已存在"）；rebuild-db 形态删库重建不受影响，普通部署前须先手工清远端旧目录。

### 3.4 失败复原（trap 三阶段）

`set -eo pipefail` 下任一环节失败即中止，trap 按 `SWITCH_BEGUN`/`SWITCHED` 分阶段给出指引：

| 阶段 | 状态 | 指引 |
|------|------|------|
| 切换前失败 | dist 未动，旧构建在跑 | 修复后重跑；若已 drain：60s 自动解除后重试 |
| 切换半途失败（SWITCH_BEGUN=1） | dist 可能已 mv 走、dist.next 未就位 | **勿重启 pm2**——跑 `./deploy.sh api --rollback` 或人工补 `mv dist.next dist` |
| 切换后 post/冒烟失败（SWITCHED=1） | 新构建已上线 | `./deploy.sh api --rollback`（30s）或修复后重新部署 |

### 3.5 nginx /collab block 替换

**替换语义（非追加）**：同 server 内双 `location /collab` = `nginx -t` duplicate 直接炸——配置片段在 `deploy/nginx/collab-location.replace.conf`，步骤：

```bash
# ① 备份站点文件（路径按服务器实际站点配置为准）
sudo cp /etc/nginx/sites-available/flowweb /etc/nginx/sites-available/flowweb.bak.$(date +%Y%m%d%H%M%S)
# ② 删除既有 /collab block 整段（T0 实测 /collab block 数=0（server-profile [F3]）——本次为纯新增，跳过）
# ③ 贴入 collab-location.replace.conf 全部内容（含 location = /api/drain { deny all; }）
# ④ 语法校验，失败即用备份回滚
sudo nginx -t || sudo cp /etc/nginx/sites-available/flowweb.bak.* /etc/nginx/sites-available/flowweb
# ⑤ 生效
sudo systemctl reload nginx
```

**检测式**（部署后核验，判据="存在且仅一个 location /collab"）：

```bash
ssh -i ~/.ssh/flowweb_server ubuntu@43.142.181.215 "sudo nginx -T 2>/dev/null | grep -c 'location /collab'"   # 期望 1
curl -s -o /dev/null -w '%{http_code}\n' https://www.flow123.com/api/drain                                   # 期望 403（deny 生效）
curl -s -o /dev/null -w '%{http_code}\n' -H 'Connection: Upgrade' -H 'Upgrade: websocket' https://www.flow123.com/collab  # 非 4xx/5xx 拒绝即通（ws 握手由后端应答）
```

`access_log off`（E13）：WS query token 不落 nginx access log——Y0b cookie-only 根治前的止血。`/api/drain` deny（B11）：deploy-guard 走 127.0.0.1:3000 直连不经 nginx，零副作用；@SkipThrottle 覆盖的 drain 爆破面经此关闭。

### 3.6 Y0a 与 Y0b 必须同批部署（§9.7 约束）

Y0a 数据完整性设计与 Y0b 客户端感知必须同批上线（spec `2026-10-06-y0a-data-integrity-design.md` §9 第 7 项）：崩溃租约接管等待（TTL 10s）与加载超时自愈（≤8s）叠加预计超过客户端 10s 同步死线——只上 Y0a 不上 Y0b 时，用户在租约丢失窗口（≈11s，§9 第 14 项）内会看到同步中断且无语义提示。

### 3.7 Y0b-5 部署清单（2026-10-12 落档——七步可执行；plan=2026-10-12-y0b-5-terminal-and-observability.md T18 Step 3）

1. **前置核对**：Y0b-4 部署（api+web 同批 csv=2）已执行？否=先执行或与本批同窗（§3.6 同批纪律同源）。
2. **`.env` 新键**：`SENTRY_DSN`（可选）、`PROMETHEUS_TOKEN`（★必设——/metrics 生产 fail-closed 403，巡检与外部抓取的消费前提）；零新必填键；web 零新依赖（离线副本=自研 IDB 适配器）。
3. **迁移**：T12 后常规 `migrate dev --create-only` 产物+`prisma migrate deploy`+fresh-replay 门禁绿+T12-0a「先清后传」生效（Y0b-4 偏离 52 pricing 索引 drift 残留形态由 dump-schema-objects 双向比对一并核对）。
4. **crontab 巡检**（§6 T15 节复制即用）：`*/5` 巡检+日志追加+心跳文件外层判据+第二机/uptime 外部探测行；★先于 crontab 装巡检启动自证——服务器本机 `curl -H "x-prometheus-token: $PROMETHEUS_TOKEN" http://localhost:3000/metrics` 期望 200、无 token 期望 403（fail-closed 生效双断言；token 缺失=巡检全 P1 insufficient）。⚠️ metrics 面不经公网暴露——nginx 无 /metrics 路由（公网该路径落前端 SPA 兜底页，2026-10-13 部署实测）；巡检/collab-ready token 视图（header 同名 `x-prometheus-token`，判定 `COLLAB_ADMIN_TOKEN ?? PROMETHEUS_TOKEN`）均走本机。
5. **deploy post**：exec-smoke 资金链冒烟进链（哨兵 moonshot+独立 NodeType `smoke:y0b5:text`——首跑观察）。
6. **部署后验证**：/api/ready token 视图 degraded 四键+/metrics 新指标族（带 PROMETHEUS_TOKEN 头——`yjs_doc_bytes` 直方图/`awareness_states`/`collab_pg_breaker_state`/`collab_telemetry_*`）+巡检 exit 0+浏览器手验：断网编辑→刷新→本地副本→恢复复合。
7. **回滚说明**：T8 回滚后浏览器残留 IDB 库**无害的前提=terminal 清副本已生效**（残留窗口=terminal 到达前；清库后无残留读者）；`maxDelay` pin=30_000（=库默认——声明与代码一致）。

**收件号改动（2026-12-01 起）**：收件号在运维看板写入 `SystemSetting`，巡检脚本只读该行。
部署后到运维看板保存一次号码，巡检脚本只读 `SystemSetting`。（服务器 `.env` 里的旧值上线后不再被读。）

**soak 两数（T15 正式档——4 docs×8 conns，soak 修复 fd8a5711 后绿）**：

- **并发容量上限**：本地 dev 单进程 4 docs×8 conns 无拐点（frameP99=6ms/maxRSS 219MB 稳定）；★服务器 2C1.9G 部署后复跑校准（`node apps/api/scripts/collab-soak.mjs`——命令行留档）。
- **spool 存活窗**：正常态零增长不构成约束（PG 故障窗语义归 T16 熔断——§6 巡检 P0 行）。
- **测量口径**：每 client 独立 user+错峰建连（同瞬并发 AUTH>4=semaphore 设计防线——部署窗由 1012 jitter 0-60s 缓解）。

### 3.8 T36 网络面核验记录（2026-10-16 落档——XFF/req.ip 单源+API_BIND_ADDR 绑定面+nginx .bak 处置；§0.6 偏离 57）

**代际**：`1daca1a2`（dist/build-info.json `{"git":"1daca1a2","builtAt":"2026-10-16T13:54:07Z"}`）；`./deploy.sh api` 全链 DEPLOY_EXIT=0（⑤ api ready 9s→worker 三步序 / ⑥.b 归属断言 3000/3001→api ∧ 3002→worker ∧ cwd 一致 / guard post pass epoch 12→13 / collab-smoke+exec-smoke 双 OK）。

**① 绑定面实证（Z14①）**：服务器 `ss -tlnp` = `127.0.0.1:3000`（api pid 名下）——非 `0.0.0.0`；3001/3002 同 127.0.0.1。3000 不公网监听，唯一路径=nginx 同机反代。巡检 `check-collab-health.mjs` exit 0；pm2 双 app online、restarts 3→4 与本次部署对应。

**② nginx /api location 原文摘录**（2026-10-16 现网复核，`/etc/nginx/sites-enabled/flowweb`）：

```nginx
location /api/ {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        # Y0b-2 T8 Z90 api 墙钟钉仓：1860s=EXEC_SYNC_HARD_CAP(1800s)+60s 核销余量（deploy/nginx/api-location.replace.conf 同值，改 EXEC_* 必须同批重算）
        proxy_read_timeout 1860s;
        proxy_send_timeout 1860s;
    }
```

头部三行语义（req.ip 单源链的 nginx 侧半边）：

- `X-Forwarded-For $proxy_add_x_forwarded_for` = **追加**语义——客户端伪造值居链首，真源（$remote_addr）追加在后；
- `X-Real-IP $remote_addr` = **替换**语义——nginx 无条件以直连对端真源覆写；
- api 侧 `trust proxy 'loopback'`（main.ts）= 只信 loopback 直连对端（nginx 同机），XFF **右起取首个非 loopback=真源**——链首伪造被结构性忽略（语义锚=xff-trust-proxy.spec）。

**仓内无 /api 完整模板**——`deploy/nginx/api-location.replace.conf` 仅为 timeout 两条指令的并入清单（其头注自证"不是完整 location block"）；头部配置唯一权威载体=服务器站点文件（运维面），**改配必须回写本节摘录**。

**③ RN5 四点探测数据**（端点=video-work recordView `POST /api/video-works/:id/view`，应用层限流 30/60s/IP、无鉴权；nginx 无 limit_req/limit_conn——429 只可能来自应用层；N=35/arm；操作化依据=§0.6 偏离 57）：

| 臂 | 入口 | 附加头 | 期望 | 实测 |
|---|---|---|---|---|
| a1 对照 | `http://127.0.0.1:3000` | 无 | 恒不限（127.0.0.1∈白名单） | non429=35 / 429=0 |
| a2 | `http://127.0.0.1:3000` | `X-Forwarded-For: 1.2.3.4` | 被限 | first429_at=31 / 429=5 |
| b | `https://www.flow123.com` | 无 | 被限（真源 IP 键控） | first429_at=31 / 429=5 |
| c | `https://www.flow123.com` | `X-Forwarded-For: 127.0.0.1`（伪造） | 仍被限 | first429_at=31 / 429=5 |

原始响应：非限=201 `{"code":0,"data":{"counted":false},"message":"ok"}`；限=429 `{"code":-1,"data":null,"message":"ThrottlerException: Too Many Requests"}`。判读：a1/a2 行为差=「req.ip 非恒 127.0.0.1」实证；b=真源键控非恒豁免（E58③ 假绿排除）；c 全新计数至 31 才限=b 桶键 60s TTL 自过期（零残留）+链首伪造被忽略。探测脚本一次性（服务器 /tmp 跑毕即删）；已知副作用=样品 work（gate-video-1）viewCount +1（a1 首次 counted:true，1h NX 去重窗内其余 counted:false）。

**④ RN6 nginx .bak 处置**：`sites-enabled/flowweb.bak-1791457973`（历史残留——含第二份被加载的 `location /api/`）：备份 `~/backups/flowweb.bak-1791457973`（1774B）→ 删除 → `nginx -t` 通过 → `systemctl reload nginx` → 复验 https=200/http=301、`location /api/` 2→**1**、server_name 实指令 4→**2**（`grep -c server_name` 6→4——差 2 行为 nginx.conf 自带注释行，非指令）、无 conflicting server name 告警。


## §4 部署窗口与用户可见影响

部署窗口内的用户可见影响以客户端实测消费行为为准（v4.1/J1 改正）——以下三条是当前真相，任何文档表述不得与之矛盾：

| 窗口事件 | 客户端现状 | 出处 |
|----------|-----------|------|
| WS 1012（计划内重启） | **已消费**：30s 计划内重启静默窗口 + 1~3s 短退避重连，窗口内不升红色 banner | canvasCollabRuntime.ts:107/:837-841（conn.spec:213-264 用例） |
| write-frozen 冻结通告 | **零消费**：gateway 已推送，客户端无处理（自注释"Y0b 消费"） | collab.gateway.ts:664 |
| drain 期画布写 503 | **走通用失败态**：红点+手动重试（Retry-After:2 + autosave 三次退避）——用户看不到"服务正在重启"语义 | main.ts 限流层 |

**Y0b 工作项 = 消费 write-frozen 通告 + 503 语义化提示**（pre-real-user 阻断项）——不是从零实现重启感知，**勿重做 1012 静默窗口**。

发布纪律：**发布应在无人编辑时进行**。单人项目同栈代价（J1/R6/R7）：部署者即用户，窗口内自己的画布也受影响；付费执行与克隆请求落在窗口内会吃 503（通用失败态可手动重试，不丢已提交数据）。

**A3 迁移窗风险（2026-12-02 登记，改档前必读）**：迁移 `20261202153016_a3_refund_obligation_delete_gen` 含 `ALTER TABLE "RefundObligation" ADD COLUMN "deleteWalSeq" BIGINT NOT NULL`（无默认值）。**在 migrate 成功到新二进制接管的窗口内，旧 api 进程写入该表会 23502 失败**；这会打穿 `EXEC_FINALIZE` 义务的收口——sweeper 消费失败约 15s 后把 `LifecycleObligation` 烧成 `DEAD`，而 `DEAD` 永不重投，该笔冻结失去即时释放通道（只能等执行完成或心跳停摆）。`check-migration-additive.mjs:34` 的 BREAKING 正则匹配 `SET NOT NULL` 但**不匹配** `ADD COLUMN … NOT NULL`，门禁对此结构性盲——不能指望 verify 拦。应对：部署窗口放在 drain 之后、且确认 spool 为空（`./deploy.sh full` 自带 drain+四零核验即为该形态）；`--bits-only` 不跑 migrate，不触发此窗。

## §5 回滚

**快路径（默认，30 秒）**：`./deploy.sh api --rollback` = dist.prev 翻回 + startOrReload + post 段，跳过 preflight/verify/int（事故路径，runbook 与 deploy.sh 分派层一致）。

- **前置**：上次部署的状态文件 `.deploy-guard-state.json` 在且 SHA 一致（P39——post 段不删档）；无 `dist.prev` 时脚本报错退出，走完整路径。
- **回滚不重跑 preflight、不回滚 migrate**：migrate 在 dist 切换之前执行，回滚 dist 不回滚 schema——schema 层问题必须走"恢复备份 + git revert 重新部署"。
- **回滚后溯源 +3 语义（Y0a-4 口径更正）**：pm2 8.0 实测剔除 GIT_* 前缀 shell env——pm2_env.GIT_COMMIT_HASH 口径**失效**（P34/P46 的 pm2_env 读取路径不成立）；溯源以**产物口径**为准：`cat apps/api/dist/build-info.json`（cutover ④ sha256 锚绑定保证 ≡ 被提升 dist 的真实构建）——回滚后显示 ≠HEAD 的旧 SHA 是**正确状态**；dist.prev 无 build-info（早于 P46 的构建）时按 `unknown` 兜底。

**完整路径**（代码缺陷需撤销提交时）：`git revert <sha> && ./deploy.sh api`（走完整 preflight 链）。

**migrate 数据层回滚**：恢复 `~/backups/pre-migrate-*.dump`（cutover ② 每次迁移前自动 pg_dump，保留 5 份；server-profile [6] pg_dump 16.14）：

```bash
# 不在生产库上跑 -c --if-exists。临时集群（另起 55433/55432，自建 flowweb 角色、保留属主）：
# 见 §20.0 事故恢复顺序第 3–7 步；pg_restore 从不打正在服务的库（冻结契约 §0.3-4）。
# 禁止：pg_restore --clean --if-exists -d "$DSN" ~/backups/pre-migrate-<时间戳>.dump
#   （$DSN 在生产上下文=生产库，先清表再回灌=事故窗口里的二次破坏；旧文档残留，勿照抄）
```

**同机 dump ≠ 备份，且 `-c --if-exists` 从不打正在服务的库**：pg_dump 与库同机，磁盘/主机级故障时同归于尽；`pg_restore -c --if-exists` 只用于目标时间早于两份 `base-*` 覆盖的 WAL 的场景，且只打进临时集群。**优先走 PITR**——完整事故工序（十二步、两道闸、bump DO 块、清队列、发布物对齐）见 `docs/superpowers/full-stack-backup.md` §7，本节只留指针不复刻。

## §6 最小可用告警

上线后第一周手动巡检 + 以下四条最小配置——不建监控栈，只封已知的静默失败口：

```bash
# ① pm2 日志轮转（T0 实测未安装，[F2]——不装则 pino 日志无界增长）
pm2 install pm2-logrotate && pm2 set pm2-logrotate:max_size 10M && pm2 set pm2-logrotate:retain 7
# ② 磁盘水位（deploy_api 前置 >85% 已拒部署——平时巡检同阈值）
df --output=pcent / | tail -1
# ③ swap 水位（T0：swap 1.9G 已用 377M——存在历史内存压力信号；OOM killer 首选杀协居 postgres，swap 持续增长=内存画像恶化先行指标）
free -m | grep Swap
# ④ 开机自启核验（T31 起=flowweb-pm2 unit §1.1——pm2-runtime 从 ecosystem 声明式拉起双 app，不依赖 dump；
#    旧 pm2-ubuntu 已 disable——T31 前形态为 systemctl is-enabled pm2-ubuntu）
systemctl is-enabled flowweb-pm2
```

**max_memory_restart 触发的重启 = 崩溃路径**（区别于部署驱动的重启）：按 RPO 3s 窗口评估数据丢失面，并查日志中 `shutdown_undrained`/storeInFlight 记录确认关停链是否走完——`↺` 计数无部署对应增长时即此路径。

**RPO 契约钉死（Y0c T21/Z61）**：SIGKILL 窗口 ≤maxDebounce 3000ms（=debounce 2000×1.5 写死在 gateway `maxDebounce` 行；E43⑥ 正常腿契约值——常驻化把丢数据窗从 ~0 放宽到契约内，非回归）。**maxDebounce 禁调大**（RPO 契约值，调大即放宽丢数据窗——防为省内存放宽 RPO）；SIGTERM 路径不变（drainAllDocuments 兜底）。

**Y7 备份/归档四条 finding（`check-collab-health.mjs`，判定文本在权威文档 §5.4 与 spec §4；本节只登记判据与服务面）**：

1. **`pg-archiver-failed`**：`pg_stat_archiver.failed_count` 的**窗口增量 > 0** 记 P1；计数回落（重启/重置）只重基线，不记告警。`failed_count` 单调增加，增量存在 `.data/collab-health-last.json` 的 `counters` 里，键名 `pg_stat_archiver.failed_count`，不另建状态文件。
2. **`pg-archiver-stalled`（阈值口径）**：`last_archived_time` 为空记 `insufficient-samples`，不记告警；否则 `prev === undefined` 才是首跑（记 `insufficient-samples`）；两者都过了，并且 `failed_count` 窗口增量 0、而 `now() - last_archived_time` 超过 **`2 × max(archive_timeout, checkpoint_timeout)` 秒**，才记 P1。**秒数只读 `pg_settings.setting` 的纯秒整数**——`SHOW` 的 `5min` 形态只写进证据文件给人看，拿它做算术会 NaN、恒不告警。默认组合下 = 2 × 300s = 600s。**`prev` 为 0 是已有基线，不是首跑**——写成 `!prev` 会把基线 0 当首跑，失败增量与停摆同时误报。
3. **`backup-age`**：没有 `daily-*.dump`，或最新一份 mtime 超过 26 小时，记 P1。
4. **`base-backup-age`**：没有 `base-*`，或最新一份超过 26 小时，记 P1。**没有这一条时，dump 每天成功而 base 连续失败，巡检仍绿，WAL 会涨到撑满磁盘**——26 小时告警远早于撑满。

`psql` 不存在、连接失败、权限失败 → 记 `backup-observability-unavailable` **P1**；**备份目录仍能 `stat` 时，`backup-age`/`base-backup-age` 照常判定**（两项采集各自 try/catch，不做成一个 else）。`psql` 走 `execFileSync` **参数数组**，连接参数走 `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER=flowweb_backup` 环境变量，口令走 `.pgpass`（`flowweb_backup` 只读：`LOGIN`/`REPLICATION`/`pg_read_all_data`/`pg_monitor`，不加 `pg_write_all_data`）。

**Y0b-2 执行链观测处置三行**（资金运行时批新增——指标见 /api/metrics）：

1. **`intent_deadline_exceeded_total` 持续非零**——按 phase 分布三诊：`phase="queue"`=调度积压（查 pm2 worker 进程存活/BullMQ 队列深度）；`phase="call"`=provider 变慢（按 p99.9 标定上调对应 `EXEC_DEADLINE_*`——同批必须走下方 nginx 联动行）；`phase="waiting"`=队列积压升级档（**本次升级不耗用户 attempts**——服务端调度行为非用户重试，只查积压根因）。
2. **504（nginx 网关超时）处置**——服务端仍在执行（同步链超窗=回执丢失非工作丢失）：**禁止重启/发版**（会丢组内尾部未执行节点）；用 `GET /api/execution/intents` + doc exec 投影确认实际进度；`intent_claim_result_total{result="busy"}` 非零=超时重发已被幂等吸收（非资损，预期行为）。
3. **nginx 联动纪律**——改任一 `EXEC_DEADLINE_*` 或 `EXEC_SYNC_HARD_CAP` 必须同批重算 `deploy/nginx/api-location.replace.conf`（推导式=HARD_CAP+60s）并 `nginx -T` 复核生效值；`scripts/check-nginx-budget.mjs` 只锚 env.ts 默认值——**运行时 env 上调不覆盖**，须人工同步。

**解冻三触发线**（任一命中即重新评估冻结决策、考虑回退）：

1. 并发 WS >50 或常驻 doc >100；
2. store 写 P95 >1s 或 eventloop lag >200ms；
3. pm2 非部署驱动重启 >1 次/周（崩溃路径频发）。

**Y0b-5 T15 巡检（`scripts/check-collab-health.mjs`——cron */5+SMS+心跳自证）**：crontab 行（复制即用；禁提交 crontab 文件——日志与状态都在树外 `.data/` 不进 git）：

```bash
*/5 * * * * cd /home/ubuntu/flowweb && /usr/bin/node scripts/check-collab-health.mjs >> .data/collab-health.log 2>&1
```

- 退出码：0=健康；1=P1（ready=false 任何 reason/stuck 增量连续 2 轮=10min/zero_conn 不回落〔Y0c T20 口径=仅 WS 零且无 direct 持有——常驻会话持有的 doc 不计〕/auth bucket 高增/doc 超阈增量/degraded 四键越阈/awareness>8 持续/ws_close 4410+4404 占比；**Y0c T20 常驻重标（Z73/Z126①）**：overload tripped 连续——常驻集=预期态，冷 doc 拒绝期 tripped=1 是设计降级非静默故障，原 P0 重标 P1；**四稳态（Z122④）**：`yjs_shutdown_direct_leak_total`〔destroy_timeout 面〕/`collab_doc_vacuum_total{result="quiesce-timeout"}`/`collab_vacuum_autotrigger_stacked_total` 增量、`yjs_release_with_pending_total` 连续 2 轮增量〔refCount>0 瞬态 tick≠三出口病理——交织窗排除〕；**Z92 配对**：`yjs_resident_bytes` 超限而 over_limit/evicted 皆零〔连续 2 轮=字节约束死键〕或上限内 over_limit 连续 2 轮增量）；2=P0（not-serving>1min/资金不变量增量/spool 容量熔断+满仓）。P0/P1 清单与阈值单源=`scripts/collab-health-thresholds.mjs`（THRESHOLDS 键=实际注册指标名——`check-collab-health.test.mjs` 机器断言禁手抄）。**首跑（无上次采样）恒 exit 1**（增量类全 insufficient-samples）——装 crontab 后第一个周期属预期，勿当故障；api 进程重启（部署）后同样一轮重基线。
- **心跳自证**：每次运行写 `.data/collab-health-heartbeat.txt`——外层停更 >15min 即 P0 判据（巡检自身/整机 cron 死亡面，脚本无法自证）：

```bash
find /home/ubuntu/flowweb/.data/collab-health-heartbeat.txt -mmin +15 2>/dev/null && echo "collab-health heartbeat 停更>15min——按 P0 处置"
```

- **外部整机可达性探测**（巡检与 api 同机同死——无法自证整机死亡）：第二机 `curl https://www.flow123.com/api/health`（或第三方 uptime 服务）——第二机也哑=整机级事故（云平台/网络层），仅巡检哑=进程级（pm2/cron 面）。
- **SMS**：腾讯云 SDK（`tencentcloud-sdk-nodejs-sms`，脚本经 createRequire 锚 apps/api 解析——独立于 api 部署树）；`SystemSetting` 无号码→SMS 跳过 exit 不变（最小可用降级）；只发 P0、per-check 节流 15min/条（`.data/collab-health-sms-throttle.json`——新 P0 不被旧 P0 吞）；模板单参短键（`[P0]<check>`），明细看日志。
- **stuck 手工出口行**（`yjs_doc_stuck_total` 增量连续 2 轮=10min 时）：分诊=查库卸载守卫为何不满足（pendingQueues 残留/连接计数非零——pm2 日志 grep `doc_stuck`），**禁用驱逐器掩盖**；出口=POST /api/drain → `pm2 startOrReload ecosystem.config.cjs --update-env` → 观察 `yjs_zero_conn_docs` 回落。
- **SLO 数据侧**（Y0b-5 T2 两条直方图——`collab_telemetry_hydration_ms`/`collab_telemetry_reconnect_ms`，p95=桶累计 0.95 分位）：hydration p95 ≤2s；重连〔事件触发〕p95 ≤2s。
- **1012 部署窗恢复时长 ≤60s**（30s 计划内重启静默窗+1~3s 短退避重连——超 60s 即部署窗异常，查 /api/ready 与 pm2 日志）。

**C3 doc-append-gap-alert 审计面（生产就绪收尾批 C3-1——`CollabAppendAuditWorker`，worker.module 平铺，source=worker 3002；审计判据与 `test-utils/append-audit` JS 夹面单源对齐）**：

- **两指标语义注记**：`doc_append_gap_total`（counter）＝**新 gap 边沿**计数——(project,generation) 无违例→有违例转移才计一次（`CollabJobCursor.lastGap` 持久判重：持续 gap 不每 tick 重发、worker 重启不重基线）——报「新发生」（charter `increase(doc_append_gap_total[5m])>0`，P0/exit 2+SMS）；`collab_doc_append_gap_current`（gauge）＝当前在 gap (project,generation) 对数（每 tick 自 lastGap 持久态重算全域计数）——报「仍未修复」（持续>0 ⇒ P1；修复后 true→false 边沿回落 0 即闭环）。配套：`collab_append_audit_tick_total{result}`（ok/skip-singleflight/skip-no-doc/skip-inactive/error——红③ skip 面）＋`collab_append_audit_last_run_unix_seconds`（样本年龄判定面，红⑥）＋`collab_append_audit_purge_stale_total`（红② purge 义务年龄告警——`CanvasDoc.purgeBelowSeq` 持续非空>30min＝compact resumePurges 收敛链卡死的独立告警通道，不被审计三断言吞没）。
- **审计判据**（聚合域=(projectId,generation) 行 `seq>stateSeq`——purge 延迟窗旧行不参与零假阳性）：a) 行内密度 `frameCount==seq−firstWalSeq+1`；b) 行间衔接 `next.firstWalSeq==cur.lastWalSeq+1` ∨ 断点区间全在 `CanvasDocCoalesced`；c) 边界 `min(first)==stateSeq+1 ∧ max(last)==pgSeq`——**两端侧表豁免**（首端 `[stateSeq+1, min(first)−1]`/尾端 `[max(last)+1, pgSeq]` 全在侧表即豁免：M-1 重启窗首吞行/I-2 尾吞行形态；区间空〔号位越过水位〕无豁免面=真违例）。每 tick 项目数预算 200 分批轮转（`CollabJobCursor.lastKey` 按 projectId 轮转——尾部项目饿死根除）；advisory xact 单飞防双实例边沿双计。
- **P0 分诊**（`doc_append_gap_total` 窗口增量——行集断链=装载尾静默丢数据前兆）：①worker 日志 grep `doc append gap 审计违例` 取结构化输出 `{projectId,generation,snapshotFloor,pgSeq,violations:[{kind,rowSeq,missingCount,missingSample,note}]}`（snapshotFloor=指针快照水位〔契约 10 别名列〕；kind=a-density/b-link/c-head/c-tail；missingSample=缺失 seq 样本〔≤20〕，missingCount=区间全量计数）；②按 projectId 查库对拍：`SELECT seq,"firstWalSeq","frameCount" FROM "CanvasDocUpdate" WHERE … ORDER BY seq` 对照 `CanvasDoc.pgSeq` 与指针快照 stateSeq+侧表覆盖；③修复=人工补 `CanvasDocCoalesced` 覆盖记录（若吞行侧表丢失）或回灌缺帧行——**禁以调水位/删行掩盖**；④`collab_doc_append_gap_current` 回落 0 即闭环（Sentry 事件 reason=`doc-append-gap-audit` 同步在场）。
- **红⑥ worker 停跑处置**：进程死（3002 不可达）＝既有 `worker-metrics-unreachable` P0（exit 2+SMS）；**进程活而审计 tick 死**＝巡检样本年龄判定（`collab_append_audit_last_run_unix_seconds` 年龄>15min ⇒ P1 `collab-append-audit-stale`——error tick 不推进样本即升龄）——分诊：pm2 worker 日志 grep `append 审计 tick 失败`＋`collab_append_audit_tick_total{result="error"}` 增量；**族整体缺席**（audit worker 未装配/未注册）＝P1 缺样本 unobservable（`…-unobservable`）——查 worker.module `CollabAppendAuditWorker` 平铺注册与部署版本。红② purge 义务年龄（`collab_append_audit_purge_stale_total` 窗口增量 P1）：查 compact poller `resumePurges` 连续失败原因（pg 日志/锁竞争），义务由 `purgeBelowSeq` 持久承载恢复即自愈。
- **红⑦ SMS 实弹（测试号码+演练标签）**：真实链路演练步骤——①运维看板页保存测试号码（TENCENT_SMS_* 凭据同套）；②构造 `doc_append_gap_total` 窗口增量（演练环境注入违例行集后跑 worker tick，或直改 worker 侧样本）；③`node scripts/check-collab-health.mjs` ⇒ exit 2＋SMS 恰一条（短键 `[P0]doc_append_gap_total`——per-check 节流 15min）；④测试手机收到短信=实弹验证留档（收件截图/发送回执 RequestId 归档 `gate-evidence/`，标注**演练**非生产告警）；⑤验证毕在运维看板页恢复生产号码。counter 回落（worker 重启）重基线不误报已由 `check-collab-health.test.mjs` 机器钉死（测试内 SMS 发送面为注入桩——实弹走本步骤手工链）。

## §7 容量三数初始值

| 指标 | 初始值 | 依据与去向 |
|------|--------|-----------|
| 并发 WS 连接上限 | 50 | Y1c-3 enforcement；现值经 `yjs_connection_count` 观测 |
| 常驻 doc 字节上限 | **D7 未定**（标注 Y1c-3 裁决） | 需先有 loadedDocs 字节口径实测 |
| eventloop lag 阈值 | 200ms | 解冻触发线 ② 的观测侧 |

**指标名（引用既有真名，禁止另造）**：`process_resident_memory_bytes`、`nodejs_eventloop_lag_p99_seconds` 已由 collectDefaultMetrics 默认提供（B21）；本批新增 `yjs_loaded_documents`、`yjs_connection_count`（Y0a-4 T4）。

**`yjs_loaded_documents` 口径（B26）**：= WS 活跃 doc + 在飞直连——REST 直连 disconnect 在 connectionsCount>0 时不卸载、零连接才 unload。因此"常驻 doc 字节上限"只在有 WS 连接时有意义：无连接直连残留会抬高计数，不构成常驻证据。

本批三数只观测不拦截（enforcement 归 Y1c-3）——超线的处置动作是人工评估 + §6 解冻线，不是自动拒绝。

## §8 部署姿态 NODE_ENV

Effective NODE_ENV 以进程 environ 实测为准，不认 .env 之外的任何转述。T0 实测：**production**（server-profile [2]，pid 3968727 environ）。

**J5 两列制记录**（迁移前后各记一次——`--update-env` 用部署会话 env 替换进程 env，迁移会抹除历史手工设置的进程级变量；dotenv 运行期加载 `.env` 为最终生效层）：

| 记录点 | 命令 | 结果 |
|--------|------|------|
| 迁移前（T0 已记） | `sudo cat /proc/$(pm2 pid flowweb-api)/environ \| tr '\0' '\n' \| grep NODE_ENV` | production（server-profile [2]） |
| 首次 startOrReload 后（Y0a-4 T12 已记） | 同上 | production（无变化——会话 env 替换+dotenv 终层合成结果=production） |
| T31 unit 切换后（2026-10-16 实测） | 同上（environ 无 NODE_ENV 行）+无 token `curl 3000/3002 /metrics` | **production**（生效层换轨：pm2 app 条目全新建 ⇒ pm2_env/environ 均无 NODE_ENV ⇒ dotenv `.env` 成为生效层——`.env` 同窗根修 development→production〔§0.6 偏离 44，改前 environ 载体=pm2 遗留 app env 历史键〕；双端点无 token 403/403=production fail-closed 姿态实证） |

若首刷后 effective 值变化（会话 env 替换 + dotenv 终层的合成结果），=本批行为变更，按八读点逐条评估并记录：

| 读点 | production 语义 |
|------|----------------|
| auth.ts:43 | cookie `secure` 标志（HTTPS-only 传输） |
| api-caller:85 | FAKE_AI 防线开关 |
| prometheus-auth:7 | 令牌缺失 fail-closed（403） |
| spool 目录守卫 | Y0a-4 T4 起与 NODE_ENV 解耦——键在 `COLLAB_SPOOL_DIR`（绝对路径+树外断言） |
| admin-guard | dev fail-open / production fail-closed |
| debounce 双档 | dev 1000ms / 其余 2000ms |
| update-profile.dto | 字段校验档位 |
| main.ts | Sentry 环境标注 |

**升 production 的显式动作与八读点全量审计归 Y0.5/E58**——本批只落两列制基线与读点表，不改任何读点代码。

## §9 C0 基线三场景（A2 常驻化验收对照组——2026-10-14 落档）

**环境**：本地 dev（Windows 11；PG/Redis/MinIO 本地进程；api 单进程 127.0.0.1:3000 + WS 3001）；代码=master `6a07c109`（api dist 构建=`9533b306`——其后 commit 不触 api 运行时；C0 观测面完整、A1/A2 行为改造未开始）；`COLLAB_SESSION_IDLE_TTL_MS` 未设（.env 无键+启动 shell 无注入）→ 使用点默认 **120_000ms**（ttlSource=default）；closepage 作业间隔=clamp(TTL/10, 2s, TTL/2)=**12_000ms**（三作业全落 TTL 窗内）。

**装置**：`node apps/api/scripts/collab-soak.mjs --scenario single|closepage|group20 --json <file>`（T0.5；提取器 histPair 含全桶捕获——p50/p99 由窗口桶差计算，count/sum 只支撑 avg）。**分位数口径：p50/p99=窗口桶差累计首达 p×n 的桶上界（与装置 bucketP99 同算法、无插值）**——表内分位值恒为桶界（如 1ms/5ms），非桶内真实时延；A2 对照必须同口径计算，换执行者/换插值口径分位数即漂移。原始 JSON 三份为会话工作产物未入仓——下表数字即 A2 对照全集。

**复测形态**：A2 复测应同形态（本地 dev 单进程）跑，否则时延判据须重基线。

| 场景 | 作业数 | docLoad{direct} | docLoad{ws/reconciler} | store{debounce/soft/disconnect/retry/drain} | store p50/p99 | withdoc 次数 | withdoc p50/p99 | withdocOpen 次数 | withdocOpen p50/p99 |
|------|--------|-----------------|------------------------|---------------------------------------------|---------------|--------------|-----------------|------------------|---------------------|
| ①single 单节点执行链（WS 常驻） | 1 | **0** | 0/0 | +3/0/0/0/0 | 1ms/5ms | 5 | 1ms/5ms | 5 | 1ms/1ms |
| ②closepage 关页作业完成（零连接 REST） | 3 | **11**（≈3.7/作业） | 0/0 | +3/0/0/0/0 | 1ms/1ms | 11 | 5ms/5ms | **11** | 1ms/5ms |
| ③group20 20 节点组执行（WS 常驻） | 20 | **0** | 0/0 | +60/0/0/0/0 | 1ms/5ms | 62 | 1ms/5ms | 62 | 1ms/1ms |

**形态注记（A2 对照读法）**：

- **判据 A 锚（closepage docLoad{direct}）**：零连接下 withdoc=withdocOpen=direct 三者严格相等（11）——每次 withDoc 调用即一次 open=一次 PG 直连装载（调用点级装载，非作业级驻留）；PG 装载延迟量级以 withdocOpen（装载段）为准——p50=1ms、p99=5ms；withdoc 是全路径（open 后含 transact/store 段），其 p50=5ms 为全路径量级，非纯装载段。A2 后同场景应收敛：装载次数骤降（常驻命中）+ withdoc/withdocOpen p99 降至内存量级。closepage 末端 docs gauge=0（零连接卸载生效；①③末端=1 常驻）。
- **常驻对照（①③）**：WS 连接下 docLoad 全 0（装载发生在窗前播种，不入观测窗）、withdocOpen p50/p99=1ms/1ms（表内①③列同值——全落最低桶界，常驻 open 不付装载）；group20 withdoc 62≈3/节点+2 固定、store debounce 60=3/节点（与①单节点 +3 同构——store 计数随节点数线性、不随作业数）。
- store 五 trigger 中 soft/disconnect/retry/drain 三场景全 0（基线窗口内零非常规 store）；store p99≤5ms 为本地 dev 单进程小 doc 量级基线，非服务器容量数（容量三数归 §7）。

### §9.1 A2 常驻化实测对照（T22 出口轮——2026-10-15 落档）

**环境**：与 §9 同形态（本地 dev 单进程、TTL 未设→default 120_000、closepage 作业间隔 12s）；代码=master `e9c0ef07`（T15-T22 全落地）；装置同款+`--ttl-pin 120000` 受控链；closepage 补 jobs=12 稳态窗（总长 135s 超 TTL——判据 B 长窗分母）。原始 JSON 落 `apps/api/.data/soak-t22/`（会话产物未入仓，下表即对照全集）。

| 场景 | docLoad{direct} | store{debounce} | 会话命中率 | yjs_resident_bytes |
|------|-----------------|-----------------|-----------|--------------------|
| ①single | 0（播种窗前，同基线） | **1**（基线 +3） | — | 188B/1 doc |
| ②closepage j3 | **1**（基线 **11**） | **1**（基线 +3） | 短窗上界 0.667（首装恒占 1/N，N=3 结构不可达） | — |
| ②closepage j12（135s>TTL） | **仍 1**（12s 间隔滑动续期，doc 永不中途卸载） | **1** | **0.917**（1−1/12） | — |
| ③group20 | 0 | **1**（基线 **+60**——组事务单段） | — | — |

**五判据**（spec :530）：A=PASS（load==1 含 12 作业超 TTL 窗；必带 TTL=120_000 default）/B=PASS（0.917≥0.9，j12 窗）/C=PASS（四窗 store 实测 1 远低于 ⌈窗/3s⌉+2 上界；degradedDocs=0）/字节绝对=PASS（188B≪384MiB——本地哨兵 doc 极小，平凡通过；生产分布待服务器轮）/单节点写段+组执行=PASS（1≤2；60→1）。**withDoc 计数塌缩为 0=预期**（REST 主路径迁 withSession——count 塌缩非流量塌缩）。

**完整性巡检首轮（Z111）**：四轮 sampled=1/matched=1/**drifted=0**（PG 行集重放 SV≡内存 SV；liveSource 两档如实：scenario-provider/probe-resync）。

**关停落档**：Windows 无 SIGTERM 通路（kill=TerminateProcess 探针实证）→ drill-server IPC 载体（write-frozen-drill 先例）真实 AppModule 关停：`release-all(shutdown): 1/1 released in 1ms`（Nest 钩子 0/1+步骤 0 显式 1/1 双跑）+`shutdown_drain_complete` pending 全 0+`shutdown_complete elapsedMs=33`（两轮 33/104ms）；零 destroy_timeout/零 resident-session-open hangReason/零 direct leak/双拒绝计数全 0。**drain 两数等价证据**=日志（进程退出后 /metrics 不可直读——无 pushgateway；服务器轮可补 /metrics 直读）。

**三数回填裁决（Z107/Z142/Z114②）**：**三维持**——TTL 120_000（12s 间隔全落窗+超窗滑动续期 load 恒 1，无调整依据）/条目 64（实测 p95 落 64KiB 最低桶但样本=装置哨兵 ≈63B/doc 非生产分布——不足以推翻 384MiB÷300KB≈20 余量的原假设；64=病态护栏语义在，生产 /metrics 攒数后重校）/18s hardDeadline（健康后端轻材料 drain 瞬时 33-104ms 远未触达；「数十秒级」重材料形态〔多 doc 脏批+fsync 慢〕本地未构造——服务器轮补强前不下调）。

**装置局限登记**：①Windows 信号通路=drill IPC 替代（服务器轮 SIGTERM 直测）②drain gauge 进程退出后不可直读（等价证据=日志；服务器轮 pushgateway/终态前抓取可补）③withSession 无独立 open 计数序列（spec :625 规划未落——判据 B 分母用装置作业数，后续批可补 yjs_write_session_open_total）④重材料 drain 形态待服务器轮。

### §9.2 D 轮双进程服务器实测（T32 出口轮——2026-10-16 落档）

**环境**：服务器双进程（unit 托管 flowweb-pm2.service，MemoryMax=1150M 生效；代际 `3238c34b`——connection_limit 显式预算生效轮，dist 探针四档 api⇒8/worker⇒4/all⇒8/未设⇒8 实证）；2 核/1967MB；TTL=120_000（default，--ttl-pin 受控通过）；soak 双端点（`--worker-metrics-url http://127.0.0.1:3002`，x-prometheus-token 同源）。原始 JSON 落 `apps/api/.data/soak-t32/`（会话产物不入仓——下表即判定全集，§9.1 同款惯例）。

**装置能力贴档（元纪律⑤/RC2①）**：扩展前现装置服务器实跑一轮（scenario single——EXIT=0/integrityProbe MATCH 1/1/双端点 rss 237.7(api)/210.0(worker 树)MB）；closepage 逐作业采样扩展（§0.6 偏离 48）后预检（closepage j1——samples=3 含 worker 嵌套/EXIT=0）。起跑门：available 966MB ≥300MB（两轮全程 953-966MB 稳定）。

**两轮形态**：①`--scenario closepage --jobs 8`（逐作业采样 n=10，窗 90s，gap=12s——执行链真实作业负载：api enqueue→worker 消费→HTTP 写端点回写；integrityProbe MATCH）②缺省编辑压测 `--docs 2 --clients 2 --rate 1000 --duration 5`（30s 序列 n=12——WS 双客户端编辑稳态；edits=598/connErrors=0/storeP99=100ms 无拐点）。

**p95 口径（Z117②——查询侧离线求，装置只压不统计）**：`sorted[floor(0.95×(n−1))]`（无插值——装置 frameP99 同索引形态；小样本下 p95≈保守上界如实声明）；api 序列=`process_resident_memory_bytes{role="api"}`，worker 序列=`process_tree_rss_bytes{role="worker"}`（进程树合计——Z91①）。

| 轮 | n | p95(api) | p95(worker 树) | max(api/wkr) | 备注 |
|----|---|----------|----------------|--------------|------|
| ①closepage j8 | 10 | 226.6MB | 195.9MB | 226.6/196.2MB | api 序列 220.5→226.6 单调缓升（作业负载） |
| ②编辑 2×2×5min | 12 | 230.5MB | 197.5MB | 230.5/197.5MB | api 序列 228.4→230.5 平稳 |
| **合并保守（判定采用）** | 22 | **230.5MB** | **197.4MB** | 230.5/197.5MB | 两轮池化后取分位=口径最保守 |

**协居实测（Z68① 第三项）=477.4MB**：minio 243.6 + postgres 11 进程合计 137.9 + redis-server 18.6 + **pm2-runtime 77.3**（unit 前台形态 god 实测——Z85 算式用 40.4 系旧 daemon 形态值，差 36.9MB 由余量 70 项吸收；§0.6 偏离 50 伴生登记）。口径声明三点：①server-profile [F1] 同法（ps RSS 按进程族求和）但**不含 flowweb-api/worker node**（两者各为判据独立 p95 项——profile 514.6 旧值含当时 api 138.8MB，故两值口径不同不可直接相减）②soak 装置客户端=瞬态 harness（跑窗内 node 进程），**不计入判据项**——窗内 available 953-966MB 实证余量充足③非协居常驻（YDService 70.9/journald 42.6/fwupd 28.8/multipathd 26.7≈169MB）沿 profile 先例不入算式，由「系统保留 300」项覆盖。

**稳态预算判据（Z68①——显式结论）**：

> `p95(api) 230.5 + p95(worker 树) 197.4 + 协居 477.4 + 300 = 1205.3 ≤ 1967` ⇒ **达标**（余量 761.7MB）。三口径同判：closepage 轮 1199.9 / soak 轮 1205.5 / 合并 1205.3——全达标，降级出口不触发（COLLAB_ROLE=all 单进程预案维持登记不启用）。

**ffmpeg 口径处理（RC2⑥=保留登记+standalone 附注两形态都落）**：soak 不驱动媒体作业（scenario=stub 文本节点零媒体外呼）⇒ **worker 树 p95 不含 ffmpeg 子进程峰值——判据结论带此保留**。附注数字（服务器 /usr/bin/ffmpeg 6.1.1，libx264 preset medium，lavfi testsrc2 合成源，`/usr/bin/time -v` Maximum resident set size）：1080p 10s ⇒ 峰值 RSS **479MB**（墙钟 13.0s）；4K 5s ⇒ 峰值 RSS **1411MB**（墙钟 45.7s）。风险登记：4K x264 单 ffmpeg 子进程峰值 > mmr 1G ⇒ 真实 4K 媒体作业形态下 worker 进程树将由第一层 mmr 兜底重启（stalled 重投+api 最终一致链承接，Z85/Z41 语义）；**现无流量面**——服务器 .env FFMPEG_PATH/FFPROBE_PATH 为 Windows 路径残留（§0.6 偏离 44），媒体面不可用属既有登记不修项；媒体 preset/分辨率治理归 Y7 媒体面复活评估携带。

**校准决策（RC3/Z84③——§0.6 偏离 50）**：判据达标且余量 762MB **内存面支持下调**，但 §5.1 设计值 560/480 与 check-ecosystem 既有算术**冲突无解**（api：Z126③ 下限 TRIP≥549,841,792 > 560M 制式 Z118 上限 377,487,360；worker：基线×4=555,200,000 < RELEASE < TRIP ≤ 293,601,280——全算式见偏离 50）⇒ **维持 old-space 512/mmr 1G×2**（现制式算术自洽 750MiB+200MiB≤1G）；ecosystem/heap-pressure/check-ecosystem/unit 四处〔待实测校准→T32〕注兑现为实测结论注（数值零变更，同 commit）。560/480 数字重设计（resident_cap 384MiB 下调 ∨ 基线×4 规则重构=spec 级数字面）=**停下问项呈报**（归控制方裁决/Y7），不擅改。**MemoryMax=1150M 张力说明**：维持 1G 制式下单进程趋近 mmr 时 unit 内合计（1G+对侧~200MB+pm2-runtime 77.3MB≈1.3G）**cgroup 1150M 先于 pm2 mmr 触发=机器兜底语义**（Z85 分层分工：mmr 管单进程泄漏快重启/MemoryMax 管机器不炸——触发顺序倒挂不破坏防线；「1150=560+480+40.4+70」闭合算式在 1G 制式下发散，数值闭合归 560/480 重设计同批）。

**T31 基线留档（RC4③——「↺ 计数无部署对应增长」判据基线）**：T32 部署前 pm2 restarts **api=2/worker=2**（uptime since 03:19:35Z/03:19:40Z=d073d2da 终轮）+available 945MB；T32 部署（3238c34b，06:41Z）后 restarts **3/3**——增量与部署一一对应，零异常重启。unit 同窗同步（RC4①）：/etc/systemd/system/flowweb-pm2.service 补 TimeoutStopSec=150（原文备份 `~/flowweb-pm2.service.bak-t32-20261016131724`；scp+sudo cp+daemon-reload 不重启服务；`systemctl show -p TimeoutStopUSec`=**2min 30s** 生效实证）。

**pg_stat_activity 观测（RC5——观测面非门禁）**：部署后稳态 `usename=flowweb` 共 **4 条（全 idle）** ≪ 预算上限 `(3×8)+(2×4)=32`——Prisma 池懒建口径（idle<上限=正常态；connection_limit=上限非预分配）。max_connections=100 实证不变（§2 算式余量充足）。

**T33 D 出口复核轮（2026-10-16，同代际无新部署——本节数字即 RC⑤「deploy 复验五数字」T33 新档）**：①代际=build-info `{"git":"3238c34b","builtAt":"2026-10-16T06:40:46Z"}`，pm2 双 app online/restarts **3/3**（与 T32 基线一致=零新增重启）/uptime 06:41Z（unit cgroup 托管不变）②gate=本地 gate-collab 23 项绿（T33 轮，MinIO 本地拉起后首试即过——首跑红系本地 MinIO 未起 ECONNREFUSED 9000 环境项非代码项）③ready epoch=**12**（holder 在位+holderRenewedAgoMs 2.9s+workers 维度 registered=1×三队列 execution/ai-result-download/ai-image-edit 全 waiting=0——token 授权档实读）④双冒烟=collab-smoke **exit 0**（WS→auth→load→双端写→广播互见→store→PG→重放链 OK）+exec-smoke **exit 0**（哨兵零可见→环1 ECONNREFUSED 零扣费→环2a settle 全链→环2b 退款归零→负例零 intent→清理 0，ledgerRows=4）⑤巡检=`node scripts/check-collab-health.mjs` 服务器本地 **exit 0**（workers 维度+3002+Z148④ 全链真实双进程绿）。旁证：free -m available **1066MB**（判据余量口径同 §9.2 上表）+pg_stat_activity flowweb **idle=4**（≪32 懒建口径不变）。DEPLOY_EXIT=N/A（T33 零部署——测试/文档面 commit，代际复核数字①承担部署态验证）。


## §10 依赖版本契约（Y0c T5/Z123 登记，2026-10-14）

- **@hocuspocus/\* pin 4.6.0 + yjs 13.6.32 不升级**：collab 全部行为结论（库行为锚 A5-A14+Z80 四锚）源码实证绑定 4.6.0 实现细节；`node scripts/check-hocuspocus-pin.mjs` 门禁锁版本（CI test job 常跑），任何漂移（含 ≥4.7.1）必须先重跑脚本输出里的「版本漂移必重跑锚清单」+契约锁全量用例再评估。
- **禁止重新引入 `@hocuspocus/extension-redis`**：上游缺陷已验证——#1167（impact:critical：store 锁失败跳全链）/#1170（OPEN：卸载未存 doc=静默丢数据/装载永久损坏）。Y0a-3 的整删裁定自 Z123 起升级为「已验证的上游 critical 缺陷规避」——任何「加 Redis 缓存提性能」的提案先读这两个 issue。


## §11 worker 指标面与存活侦测（Y0c T29-II/Z130/Z134/Z148⑤）

**无 Prometheus server 是有意取舍（Z134）**：api `/metrics`（3000，PROMETHEUS_TOKEN）与 worker 3002 两个指标端点都只被 `check-collab-health.mjs`（§6 crontab */5）消费——「巡检即采集面」。无时序库、无面板属现状一致性，不是欠账遗漏；阈值/分位数判定全部在巡检脚本与查询侧。

**升级路径=加 scrape job 打 loopback，禁进 nginx**：将来引入 Prometheus server 时，scrape targets 直接打 `127.0.0.1:3000/metrics` 与 `127.0.0.1:3002/metrics`（server 本机 agent 或同机部署）。**禁止为外部监控在 nginx 加 /metrics location**（Z130③——3002 loopback-only 是契约：重新引入暴露面=把 token 防线推到公网边界）。

**health 巡检必须服务器本地 crontab**：3002 绑 127.0.0.1，任何非本机执行者都不可达（P0 worker-metrics-unreachable 恒真）。§6 crontab 行即唯一合法载体。降级出口：`COLLAB_HEALTH_SKIP_WORKER=1` 跳过全部 worker 端点检查——仅供 `COLLAB_ROLE=all` 单进程降级档（无独立 worker 进程，3002 无监听属预期）使用；双进程正常档禁设（设了=worker 死亡侦测整面失明）。worker URL 可经 `COLLAB_HEALTH_WORKER_URL` 覆写（缺省 `http://127.0.0.1:3002`；端口漂移时与 `WORKER_METRICS_PORT` 同步改）。

**role 标签变更记录+查询侧适配**：T0（api）/T26（worker）起全部指标族样本带 `role` 默认标签（引导层 `setDefaultLabels` 单点，Z138）——**这是序列身份变化**：同名指标旧序列（无 role）与新序列（role="api"/"worker"）在时序库视角是两条线。查询侧适配清单一行：所有既有查询/告警表达式按指标名裸匹配处补 `{role="api"}` 选择器（双进程同机时防跨进程族混算）。**升级路径按 pull 设计**：push 形态（remote_write/OTLP exporter）会把 role 标签写进时序库固化成永久序列维度——pull+scrape job 形态下 relabel 可随时改写，两者需求不同，禁按 push 思路预配（Z148⑤）。

**p95 查询句（Z117②——分位数由查询侧承担，巡检只判存在+瞬时阈值）**：

```promql
# api 进程内存 p95（5 分钟窗）
quantile_over_time(0.95, process_resident_memory_bytes{role="api"}[5m])
# worker 进程树内存 p95（5 分钟窗——T29 process_tree_rss_bytes 口径）
quantile_over_time(0.95, process_tree_rss_bytes{role="worker"}[5m])
```

**keep-last gauge 采集失败告警（卡② K6）**：`yjs_import_coverage_open`/`media_binding_backfill_remaining` 两 gauge 采集失败不置 0（keep-last 保上次值）、只计数——告警看错误速率，不看 gauge 值：

```promql
# reader 闭集=import_coverage/bindings_backfill（>0 即有 reader 持续失败）
rate(yjs_metrics_collect_errors_total[5m]) > 0
```

**内存判定时点（Z91③）**：A2 出口后一次——已落 §9.1（三数回填裁决）；D 出口前一次——**已落 §9.2（T32 双进程服务器轮实测，2026-10-16：判据达标 1205.3≤1967；worker 480M 口径校准=维持 1G，下调算术冲突登记 §0.6 偏离 50）**。

**registered 活性语义（裁决②/偏离 39）**：ready workers 维度与 enqueue fail-closed 门共用 `queue.getWorkers()`（bullmq 5.75.1=Redis CLIENT LIST 形态）——**无 lastSeen 数据源，registered 即活性信号**：worker 进程死 ⇒ TCP 断 ⇒ CLIENT LIST 立即除名（秒级），registered=0 就是死亡判定，无需陈旧度维度。5s TTL 缓存窗（付费路径零额外 RTT）= 最坏 5s 内漏拒，属可接受窗（留队作业待 worker 恢复即被消费）。

**双端点交集实测（T33 偏离 37 回填——Z138 B 内容断言的真实端点形态，2026-10-16 服务器代际 3238c34b）**：采集=`curl -s -H "x-prometheus-token: $PROMETHEUS_TOKEN" http://127.0.0.1:3000/metrics`（api 1191 行）与同 token `http://127.0.0.1:3002/metrics`（worker 970 行）两文本；分析=一次性 node 脚本（服务器 tmp 目录 t33-role-intersect.mjs，不入仓——全文如下，解析族名→role 值集合+断言三件）：

```js
// 用法: node t33-role-intersect.mjs <api.txt> <worker.txt>；exit=断言结果
import { readFileSync } from 'node:fs';
const [apiFile, workerFile] = process.argv.slice(2);
function parse(text) {   // prom 文本 → Map<族名, Set<role>>（#行跳过；无 role 记 '(none)'）
  const families = new Map();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const brace = line.indexOf('{');
    const name = (brace === -1 ? line.slice(0, line.indexOf(' ')) : line.slice(0, brace)).trim();
    if (!name) continue;
    let role = '(none)';
    if (brace !== -1) { const m = /role="([^"]*)"/.exec(line.slice(brace)); if (m) role = m[1]; }
    if (!families.has(name)) families.set(name, new Set());
    families.get(name).add(role);
  }
  return families;
}
function familySum(text, family) {   // 族样本值求和（无样本=0）
  let sum = 0, n = 0;
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const brace = line.indexOf('{');
    const name = (brace === -1 ? line.slice(0, line.indexOf(' ')) : line.slice(0, brace)).trim();
    if (name !== family) continue;
    const v = Number((brace === -1 ? line.slice(name.length) : line.slice(line.indexOf('}', brace) + 1)).trim());
    if (Number.isFinite(v)) { sum += v; n += 1; }
  }
  return { sum, n };
}
const api = parse(readFileSync(apiFile, 'utf8')), worker = parse(readFileSync(workerFile, 'utf8'));
const intersection = [...api.keys()].filter((f) => worker.has(f)).sort();
const problems = [];
for (const [f, r] of api) if ([...r].some((x) => x !== 'api')) problems.push(`api 侧族 ${f} role 异常: ${[...r]}`);
for (const [f, r] of worker) if ([...r].some((x) => x !== 'worker')) problems.push(`worker 侧族 ${f} role 异常: ${[...r]}`);
for (const f of intersection) { const a = [...api.get(f)], w = [...worker.get(f)];
  if (a.some((x) => w.includes(x))) problems.push(`交集族 ${f} 两侧 role 相同`); }
const storeSum = familySum(readFileSync(workerFile, 'utf8'), 'yjs_store_total');
if (storeSum.sum !== 0) problems.push(`worker yjs_store_total 和=${storeSum.sum}`);
console.log(JSON.stringify({ apiFamilies: api.size, workerFamilies: worker.size,
  intersectionCount: intersection.length, yjsStoreTotalWorker: storeSum, problems }, null, 2));
process.exit(problems.length ? 1 : 0);
```

输出（PASS，exit 0）：`apiFamilies=193 / workerFamilies=177 / intersectionCount=177`（worker⊆api，workerOnly=0，apiOnly=16=WS/gateway 专属族）；`problems=[]`——交集 177 族每族两侧 role 互异（api 侧全 role="api"∧worker 侧全 role="worker"）；`yjsStoreTotalWorker={sum:0,n:0}`=3002 无 yjs_store_total 样本行（无样本=0 口径，worker 不写 doc）。原始文本关键行摘录：`process_resident_memory_bytes{role="api"} 178278400` / `process_tree_rss_bytes{role="worker"} 140398592` / `nodejs_heap_size_used_bytes{role="api"} 100562904` vs `{role="worker"} 82153736`。结论=Z138 setDefaultLabels 引导层单点在真实双进程下的 B 内容断言成立（T29 进程内仿真〔偏离 37〕与真端点两面齐全，义务闭环）。

---

## §12 Redis 三件配置（Y0c T37/E58②——appendonly everysec+maxmemory 128mb+noeviction；2026-10-16 落地）

**仓内权威副本**=`deploy/redis/server-redis.conf`（服务器 /etc/redis/redis.conf 终态全文照抄+头注块+四条 [T37 旁注]——消灭「生产配置不在仓」）。

**三件终值与依据**（Redis 承载 BullMQ 付费队列+限流桶+会话缓存；服务器 2核/1.9GB）：

| 件 | 终值 | 依据 |
|---|---|---|
| appendonly + appendfsync | yes + everysec | AOF RPO≤1s=运行时持久化面（Y0b-5 RDB 备份=落盘面，两面互补） |
| maxmemory | 128mb | 实测 used_memory 3.11M/峰值 5.68M（2026-10-16，≪100MB 判定阈） |
| maxmemory-policy | noeviction | 队列数据不被逐出的安全底线（满限拒写不逐出） |

**变更流程**（三件任何一件变更必须全走，禁单改一面）：
1. 改仓内模板 `deploy/redis/server-redis.conf`（评审面=PR diff——语义注记〔T38〕：本步=**计划变更**的评审面，模板行是待生效期望值，尚非服务器终态）
2. 服务器备份：`sudo cp /etc/redis/redis.conf ~/backups/redis.conf.bak-<任务>-<ts>`
3. 运行时生效（免重启优先）：`redis-cli CONFIG SET <k> <v>`
4. 持久化：`redis-cli CONFIG REWRITE` + `sudo grep` 文件面复核与运行时一致
5. 断言步骤（下方）重跑
6. 同批回写仓内模板（全文照抄口径——语义注记〔T38〕：CONFIG REWRITE 归一后以**服务器真实终态**覆盖，此后模板=终态照抄件）+本节登记变更行

**回滚分支**〔T38 补〕：断言步骤任一失败⇒立即回滚不过夜——`sudo cp ~/backups/redis.conf.bak-<任务>-<ts> /etc/redis/redis.conf && sudo systemctl restart redis-server` →重跑断言步骤复验旧值→本节登记回滚行。

**断言步骤**（触三件/部署验收必跑）：
```bash
ssh -i ~/.ssh/flowweb_server ubuntu@43.142.181.215 \
  "redis-cli INFO persistence | grep -E 'aof_enabled|aof_last_write_status|loading'"
# 期望：aof_enabled:1 / aof_last_write_status:ok / loading:0
ssh -i ~/.ssh/flowweb_server ubuntu@43.142.181.215 \
  "redis-cli CONFIG GET appendonly; redis-cli CONFIG GET appendfsync; redis-cli CONFIG GET maxmemory; redis-cli CONFIG GET maxmemory-policy"
# 期望：yes / everysec / 134217728 / noeviction
```

**T37 落地实测**（2026-10-16，Redis 7.0.15，免重启路径，零键丢失）：
- 改前：appendonly no（aof_enabled:0=唯一缺口；conf :1378 与运行时一致为 no）/appendfsync everysec/maxmemory 134217728/noeviction 三件已达标零动作；used_memory 3.11M、db0 355 keys、rdb_last_bgsave_status:ok、uptime 97 天
- 操作：备份 `~/backups/redis.conf.bak-t37-20261016T223647`（改前 md5=a51803903c93b57b9f78a317cb5decb8）→ `CONFIG SET appendonly yes`（7.0 自动建 multipart AOF 基线：appendonlydir/appendonly.aof.1.base.rdb 230857B+incr.aof+manifest；日志「Background AOF rewrite finished successfully」）→ `CONFIG REWRITE`
- 改后：aof_enabled:1/aof_last_write_status:ok/loading:0；db0 358 keys（自然增长无丢失）；conf 终态 md5=a7c8bf56e264563ba2d67736cfcb6431
- CONFIG REWRITE 伴生归一（良性，均为运行时真值回写）：`daemonize no`（unit 命令行 `--daemonize no` 真相固化）/`supervised systemd`/`save 3600 1|300 100|60 10000` 三行显式化（原文件未写=内置默认在跑）/`user default on nopass ~* &* +@all`（ACL 真相；bind 127.0.0.1+protected-mode yes 防线不变）/引号与 `stream-node-max-bytes 4kb` 等价写法
- conf 形态核查：单文件无 include（「仓内全量副本」口径成立）；unit ExecStart=/usr/bin/redis-server /etc/redis/redis.conf --supervised systemd，User=redis

---

## §13 备份日常面（Y0c T38/Z16——daily pg_dump crontab+水位守护；2026-10-16 落地）

> **⚠️ 历史横幅**：本节安装面与演练记录为 **2026-10-16 历史记录，2026-11-14 重装后不在役，勿照此操作**；在役状态以权威文档 `docs/superpowers/full-stack-backup.md` §5「当前状态」段为准。

**备份/恢复单一权威=`docs/superpowers/full-stack-backup.md`**（三轨合一/保留分层表/恢复语义 Z16③④/MinIO 版本化已开且主机丢失未设防（裁定 H）/PITR 三件与 `99-y7-pitr.conf` drop-in/§7 事故恢复十二步/§5.3 RPO 三行/§5.4 四条 finding 判定，全在该文档——本节只登记安装面与演练记录，不复刻内容避免双源）。

**安装面**：
- 脚本=`scripts/pg-dump-daily.sh`（2026-10-16 scp 即时上服务器 `/home/ubuntu/flowweb/scripts/`；下次部署 provision tar 面自然同步——scp 是即时性补充）。T39 微修（§0.6 偏离 61③：缺键 die 可达性）入仓内版——服务器副本待下次部署/scp 同步，既有键在位场景行为零差异。
- crontab（check-collab-health 旁，改前仅 1 条已备份）：`17 3 * * * cd /home/ubuntu/flowweb && bash scripts/pg-dump-daily.sh >> .data/pg-dump-daily.log 2>&1`
- 水位守护只删 `daily-*` 族（`pre-migrate-*`=deploy.sh ② 迁移回滚锚所有权——跨所有者删除越权，spec §0.6 偏离 60）；`BACKUP_DIR`/`WATERMARK_PCT` 两 env=演练/测试面非配置灵活性。

**Y7 新增三件**（与 dump 同批 scp 上服务器 `/home/ubuntu/flowweb/scripts/`；`--bits-only` 不覆盖 `scripts/`——切旧修订对齐时**不许用旧修订的 tar 把它们冲掉**）：
- **PITR drop-in 与归档目录**：`deploy/postgres/99-y7-pitr.conf` → `/etc/postgresql/16/main/conf.d/`（不改发行版 `postgresql.conf`）；归档目录 `/var/lib/postgresql/wal-archive`，`postgres:walarchive` **2770**（`16/main` 的兄弟、不在 700 的 `main` 之下；setgid 让 ubuntu 的 cron 能删旧段）。`archive_command` 逐字：
  ```
  archive_command = 'F="/var/lib/postgresql/wal-archive/%f"; if [ -f "$F" ]; then /usr/bin/cmp -s "%p" "$F"; else /bin/cp "%p" "$F.tmp" && /bin/sync "$F.tmp" && /bin/mv "$F.tmp" "$F"; fi && /bin/sync /var/lib/postgresql/wal-archive'
  ```
  **文件 `sync` 在 `mv` 前；目录 `sync` 只有一处、在 `fi` 之后用 `&&` 接上**（`cmp` 成功和复制成功都会刷目录；放进 `else` 时 `mv` 成功而目录 `sync` 失败会让这段永久不再归档）。`archive_mode` 只在 `systemctl restart postgresql` 后生效。
- **`scripts/pg-basebackup-daily.sh`**（crontab `47 3 * * *`，与 dump 错开 30 分钟）：`pg_basebackup -Fp -X stream` → `~/backups/.base-<ts>.partial` → 从 `backup_label` 解析 24 位段名 → `mv` 转正成 `base-<ts>`；保留 2 份、`pg_archivecleanup` 按最老 base 起始段删旧 WAL；开头先删上次的 `.partial` 再探 85% 水位；连接只走 `PGHOST`/`PGPORT`/`PGDATABASE`/`PGUSER=flowweb_backup` + `.pgpass`。手工跑用 `sg walarchive -c 'bash /home/ubuntu/flowweb/scripts/pg-basebackup-daily.sh'`（`usermod -aG` 不刷新当前 SSH 会话的组）。
- **红线（2026-12-01 本机误清事故）：禁止对 `localhost:6379` 或任何真实 Redis 实例运行 `scripts/clear-bull-prefix.mjs`**——只允许单测夹具（注入 `scan`/`del`）或临时端口（**≥16399**）的 Redis。当日复审者按本节在开发机上实跑 `localhost:6379`，删 137 个 `bull:*` 键，`dump.rdb` 已成空快照且无 AOF，不可恢复（只伤本机 dev）。服务器 `127.0.0.1:6379` 只有一个合法场景：事故工序第 9 步且 unit 已 `inactive`——开发机上没有这个场景，不跑这个脚本。
- **`scripts/clear-bull-prefix.mjs`**（**不是** cron；只在事故工序第 9 步、**unit `inactive`** 时手工跑）：环境里的 `REDIS_URL` 优先，没有则自读 `apps/api/.env`（不打印口令），两处都没有退出 2；按前缀 `bull` 循环 `SCAN`+`DEL` **扫到空**（不能一边 SCAN 一边 DEL——扩容会漏键），末次复查走回游标 `'0'` 的一整轮；只 `SCAN`/`DEL`，**禁 flush**（同库还有认证键），也**不按 `queue.constants.ts` 点名删**（另有 subscription/team/storyboard 队列不在那清单里）。用法：`cd /home/ubuntu/flowweb && node scripts/clear-bull-prefix.mjs`，但服务器 `apps/api/.env` 没有 `REDIS_URL=` 键（只有 `REDIS_HOST`/`REDIS_PORT`），照抄会 exit 2——事故窗必须显式传 `REDIS_URL=redis://127.0.0.1:6379/0 node scripts/clear-bull-prefix.mjs`。清掉的一次性 job 不重投、repeatable 在 `onModuleInit` 重建——详见权威文档 §7 第 9 步。

**演练记录**（2026-10-16；两形态原始输出=会话产物未入仓，关键输出已内联本节、全量摘要见 commit `46bfc195` 消息——T39 指针自足化）：
- R3 手动全链（cron 同款调用）：exit 0+`daily-20261016230621.dump`（154606 bytes）+`pg_restore --list` 可读（TOC 352 条/dbname flowweb）+日志落 `.data/pg-dump-daily.log`+既有备份零变化（ls 前后对照）。日志末行（T39 ssh tail 复核原文）：`[2026-10-16 23:06:21] done OK：/home/ubuntu/backups/daily-20261016230621.dump`。
- R4 水位守护（/tmp 隔离+假 dump，真实备份零接触）：**首跑红=暴露 locale 排序缺陷**（服务器 `find|sort` 走 locale collation，删除顺序非字节时序）→根修=两处 sort 钉 `LC_ALL=C`→复跑绿：形态A（WATERMARK_PCT=1）5 假 dump 按最旧逐个删（01→05）→真新 dump→族耗尽 ERROR+exit 1（守护失败可见）；形态B（WATERMARK_PCT=99）零删除+exit 0；演练目录已清理。
- **crontab 首跑**=2026-10-17 03:17 自动轮（核 `.data/pg-dump-daily.log` 新增 done OK 行）。T39 已复核承接（2026-10-16 23:38 ssh 只读：crontab `17 3 * * *` 与巡检 `*/5` 两条在位+R3 日志末行 done OK+`daily-20261016230621.dump` 154606B 在 ~/backups）；**自动首跑核对义务归片 B 执行窗首日顺手项——已作废**（2026-11-14 重装后 crontab 不在位，义务随权威文档 §5 重开条件重生）。

### §13.1 项目擦除恢复 SOP（restore gate）+残余披露（C4 project-erasure——2026-11-05 落档；C4-c2）

**擦除三段语义（在线擦除+备份保留期+恢复重擦除）**：项目擦除=「在线介质清除」与「备份域清除」两半——
①在线擦除（worker saga DRAINING→PURGING_DB→PURGING_OBJECTS→PURGING_CACHE→VERIFYING→DONE）清除 DB 行/对象全版本/Redis 键族，DONE=在线介质零残留（VERIFYING 三重复验背书）；②**备份保留期残余=已知且接受**：pg_dump 每日备份（§13）仍含擦除前数据直至备份轮换出保留窗——这是备份系统的设计属性非缺陷（crypto-shredding/per-scope DEK=登记项，合规需求出现再立项）；③**恢复重擦除**：恢复「删除前」旧备份后，恢复的 DB 含已擦项目行——**开流量前必须过 restore gate**（下述序）对已擦项目重放擦除。manifest（`ERASURE_MANIFEST_DIR` 目录，缺省 `.data/erasure-manifest`）=重放锚：data-dir 外部耐久面，DB restore 不波及（R16）。

**恢复 SOP（restore gate——恢复后开流量前置）**：

1. 按 `docs/superpowers/full-stack-backup.md` 恢复 DB（pg_dump）；**暂不开流量**。
2. 确认 worker 进程在位（`pm2 ls`——erasure poller 在 worker 进程内，5s tick；`erasure_pending_age` 告警面在位）。
3. 跑 restore gate：`node scripts/restore-reerase.mjs`（可 `--manifest-dir`/`--wait-ms`/`--no-wait`）——扫 manifest 目录逐文件幂等重放：建 run 行（state=PURGING_DB+恢复锚——**禁重走 DRAINING**：重采集会使 manifest 缩水丢对象重放面）+tombstone（恢复后 ACTIVE→DELETING 禁用户写）+AuditLog `erasure_restore_replay`+sidecar `<erasureId>.replayed.json`；worker saga 全链承接（对象删除面=manifest−DB 现存行——detach 行对象保留语义与在线擦除单源）。
4. 退出码语义：**0**=全 planned run DONE（或无待重放——gate 前件满足）；**1**=有 run FAILED（处置=re-drive：`POST /api/admin/erasure/runs/:erasureId/re-drive`〔admin session——attempts 清零重数〕后重跑脚本等待）或等待超时（查 worker 进程）；**2=RESIDUAL_RISK 非成功**——DB 有擦除证据（run 行 manifestPath 索引）而 manifest 文件缺失/损坏=**双失诚实披露**：无法证明/重放已删对象的反向清除，**不声称零残留**，人工裁定（核对备份窗内是否有该 scope 的对象残留可对拍；结论登记审计）。
5. 开流量前置条件：脚本 exit 0＋`erasure_pending_age` 归零（无滞留 active run）＋无 FAILED run（`GET /api/admin/erasure/runs?state=FAILED` 空）。

**残余披露（诚实清单——不写「生产零残留」）**：

- **manifest=外部文件 host 丢失窗**：manifest 目录与 DB 同机（data-dir）——host 级丢失（磁盘/整机）即双失（上述 exit 2 档）；对象存储 `erasure/` 前缀可选副本=登记项未实装。
- **两阶段复核窗残余**：独占 media 删除经「首扫标记→跨 claim 周期复核」两阶段，但引用图采集与删除间「扫描后新引用」窗**缩小非根除**（MediaRef 引用计数权威表=登记项）；引用图八要素+他项目 doc 扫描（collectMediaRefs 端点）已覆盖已知面。
- **离线 IDB 残留**：客户端 IndexedDB 本地副本在**下次连接前**残留（4414 PROJECT_ERASED terminal→purgePidCaches 清该 uid:pid 全代库——仅在客户端下次连到服务端时发生；离线设备=窗内残留）。
- **VideoWork detach 语义**：作品视频/封面/计费/审计保留（/process 404、clone 404——产品裁定 2026-11-05）；Template 随项目擦除（产品裁定同日）。
- **replication/object-lock 能力披露**：桶配置复制规则/对象锁在位时，对象删除**不保证副本桶异步清除**、锁定版本在保留期内不可删（超出本系统权限域）——PURGING_OBJECTS detect 到即日志+`erasure_capability_disclosure_total{capability}` 计数+run 结果载荷 disclosure（非假绿非失败）；本部署（单 MinIO 桶）当前零规则在位。
- **日志/Sentry 数据最小化**：erasure 日志载荷=erasureId/scope 键族/计数（零用户内容）；AuditLog 擦除谓词行=操作留痕（状态翻转+run 锚）非项目内容（列级断言钉死）。
- **告警面**：`erasure_pending_age` P0@1h（tombstone 后介质残留窗撕开——查 worker/state 分布）；`erasure_runs_total{state="FAILED"}` P1（毒丸上界 attempts=5 兜底终态——人工 re-drive 处置）。

### §13.2 Media DELETING 状态机运维：复位/人工/审计语义（C3b-4——2026-11-13 落档；spec 2026-11-11-foundation-batch-design §3.4-5/§3.4-7）

**状态机**（`Media.deletionState`：`ACTIVE|DELETING`——DB CHECK 约束）：删除流（GC sweep / project-erasure）经 CAS `UPDATE..WHERE deletionState='ACTIVE' RETURNING` 抢占进 `DELETING`（双 worker/两删除流并发恰一者得）；删除事务 recheck 命中任一引用证人 → **中止+DELETING→ACTIVE 回退**+`media_deletion_conflict_total{reason=media-gc|project-erasure}` 计数+复核窗重置；用户恢复（`deletedAt=null`）→ 回 `ACTIVE`。`DELETING` 期语义：**content 仍可读**（软删才 404）、facts 端点过滤、命令面（BindMedia/replace）拒新绑定、doc 帧投影照写 binding（recheck 证人——「引用即中止删除」）。删除序=**对象先删（404/NoSuchKey 容忍）→行删**——对象失败（非 404）行保留 `DELETING`（重试锚）。

**审计列读法**（CAS 抢占时落值；**回退不擦**=最近一次删除尝试痕迹）：`deletionRequestedAt`（抢占时刻）/`deletionRunId`（GC=每轮 sweep UUID；erasure=erasureId）/`deletionReason`（`media-gc`/`project-erasure`）。诊断口径：`deletionState='ACTIVE' ∧ deletionRunId 非空` = 上次尝试中止（conflict 计数同刻增长）或阀 bail-out 释放；`deletionState='DELETING' ∧ deletionRequestedAt < now()-10min` = 死轮（见复位段）。

**重试语义**（自愈面——人工介入前先看时钟）：持有陈旧阈值 `MEDIA_DELETING_STALE_MS`=10min（代码单源 `media-gc.service.ts`）——超过即视为死轮，下一删除流 CAS 接管：①GC 路径（软删+过 7d grace）每小时 sweep 自愈（对象删除失败/进程崩溃遗留行下轮接管重删——404 容忍幂等）；②erasure 路径（`deletedAt=null` 的独占行）**无 GC 兜底**——run 行（`ProjectErasureRun`）是唯一唤醒源：同 erasureId 跨 tick 幂等再持有直至删除；run 终态 FAILED 后遗留 `DELETING` 行=人工复位面（下述 SQL）。

**人工复位 SQL**（运维通道——按 `deletionReason` 分诊后执行；执行前先查 `media_deletion_conflict_total` 与审计列确认非活持有）：

```sql
-- 滞留 DELETING 复位（主形态=erasure run FAILED 遗留——erasure 无 GC 兜底；谓词收窄到 reason。
-- GC 遗留下轮 sweep 自愈通常无需人工；确需放弃删除时去掉 reason 谓词或改 'media-gc'）：
UPDATE "Media" SET "deletionState" = 'ACTIVE'
 WHERE "deletionState" = 'DELETING' AND "deletionRequestedAt" < now() - interval '10 minutes'
   AND "deletionReason" = 'project-erasure';
-- 审计列保留（最近一次尝试痕迹）；如需彻底清审计（行回到从未尝试形态）：
UPDATE "Media" SET "deletionRequestedAt" = NULL, "deletionRunId" = NULL, "deletionReason" = NULL
 WHERE "deletionState" = 'ACTIVE' AND "deletionRunId" IS NOT NULL;   -- 仅运维裁量，非默认动作
```

### §13.3 删除保护消费面（barrier 删除窗）——卡② K8 重写（shadow 双轨退役+认领拍 fence 化，2026-11-16）

**删除证人=围栏快照+isMediaReferenced+事务内复检（认领与删除同门）**：GC/erasure 两删除流的候选 CAS 抢占进 `DELETING` 后均经 **DeletionBarrier 持有窗**（GC=api 进程 Direct 端口；erasure=worker 经 Http loopback `POST /api/collab/doc/deletion-barrier`+`WORKER_WRITE_TOKEN`——认领拍与删除拍同门，认领写与删除写同围栏）。窗内决策=`isMediaReferenced` 三臂闭集单源（registry∪Binding∪Oracle——spec §3.4-6；旧引用面/活文档扫描链/对拍预算门/回滚开关随卡② K8 退役）。**GC**：窗内决策→删除序（对象先删 404 容忍→行删；**事务内 recheck 终裁**+逐候选 expiresAt 自查）→finally `release`。**erasure**：每拍先 cohort 规范化（sidecar∩本拍独占集——认领集只许缩小、差集按原因释放计 conflict），一拍一段（进入时无 sidecar=认领拍：prepare→verified 内逐 id 重算独占→marker 先写再 claim→claim 后过期回滚；进入时有 sidecar=窗未满零动作/窗满删除拍：kept=markerKeep−窗内证人面→只 claim kept→批删事务内逐 id recheck 终裁）→`release`（60s 批删事务不入 10s fence 窗）。认领拍 bail/空重算=进程内退避（15s 起倍增上限 5min——纯幻影尾段下不持续持围栏）。
**绑定收敛只走 backfill**（runner.countCandidates 谓词单源——`media_binding_backfill_remaining` 每 scrape 采集；漂移观测面=`media_binding_drift_total`）；stale binding 行的清理=漂移检测置 dirty→runner rebuild（不再有对拍触发的 rebuild 路径）。**valve-bailout 只解释围栏内判决和删除**：barrier bail-out（lost-race/flush-timeout/decision snapshot 不满足/预算过期）→回 `ACTIVE` 释放持有+`media_gc_outcome_total{outcome=valve-bailout}` 保守保留（下轮重判）——「快照不满足=不删」是常态安全态（oracle worker 重扫收敛后自动放行），持续 valve-bailout=oracle coverage 异常信号（§13 oracle 段分诊）。

---

## §14 Y1c 载体协议契约草节（T5a 冻结——2026-10-24；T8/T9/T10/T13 实装时的操作面输入；§14.1=C2 canary cron+处置序——2026-11-05；§14.2=MediaFact 观测金丝雀——2026-11-11；§14.3=MediaBinding 帧级投影与 backfill 运维——2026-11-12）

**单一真源=`packages/shared/src/collab/doc-protocol.ts`（+close-code 增补 constants/collab-close-code.ts）**——本节只列运维语义，数字/类型以代码单源为准。

- **水位三元 `0≤pgSeq≤appliedSeq≤spoolHeadSeq`**（内存；永不与持久列比较）：pgSeq=对外唯一「已保存」水位（ETag/docSeq/committedSeq 同源）；appliedSeq=完全整合（无 pending）上界；spoolHeadSeq=最后 fsync 帧。CanvasDoc 持久列改名 `walCheckpointSeq`（批提交时刻 spoolHeadSeq 采样+同行 CHECK pgSeq≤walCheckpointSeq——恢复以 WAL 扫描为准、列只作快路径）。
- **WAL 段头** `{magic 'FWWALS1\n', version 1, projectId, generation, historyId, lastWriteAt, createdAt}`（164B+52B 帧记录 {walSeq,generation,frameHash,payloadLen,crc32}——与 T0-S4 原型逐字节一致）：坏段四档 bad-crc/truncated/missing-seq/dup-hash；**quarantine 双栅栏**=段头 historyId≠SystemHistory（恢复后旧段禁重放）**或** lastWriteAt>epochStartedAt（忘 bump 拦截）→整段隔离 fail-closed；`--adopt-wal` 仅 historyId 已匹配+operator 显式确认+审计。F-S4-5 注记：时间戳栅栏求值作用域（恢复怀疑态才求值——restore.lock marker/PG 水位倒挂触发；常规重启不触发）**T8/T13 实装前必须钉死**。
- **fsync 失败分档**：写前失败/ENOSPC=截断回 last-good+复用已分配 seq（fail-closed 停收）；**EIO=fail-stop**（walHealthy=false/停收/close 1011 WSN/要求进程重启+磁盘检查——不进截断复用路径；`wal_fsync_error_total{device}` 告警不自动重试）。
- **毒帧协议**（WAL fsync 成功+apply 失败）：同步关项目全部连接（广播 flush 前）→停写→WAL 截断至 appliedSeq→close 4411→从 pgSeq 重放——不得跳帧续提交。
- **save barrier**（onStateless）：回执 `{nonce,clientSeq,committedSeq}`；触发=800ms idle/5s 上限/pagehide/执行前；服务端 flush 节流 ≤250ms；durable watermark 广播 ≤1 次/秒仅辅助。拒帧连接屏障不可成功；maintenance 期回错误回执 `{nonce,error:'maintenance',committedSeq}`（BarrierErrorReceipt 冻结线形——nonce 回显供幂等匹配，不产生 Durable）。
- **维护端点调用形态**（T31 发现④，2026-11-04）：`/api/collab/maintenance/:projectId/start|complete` 走全局 AuthGuard 非 public 路径——**双凭据**（`x-prometheus-token`〔=COLLAB_ADMIN_TOKEN〕+用户 session cookie `flowweb.session_token`）缺一 401；人工/脚本调用须两样齐。
- **版本硬门**=protocolVersion+schemaVersion+historyId 三元（4406 client-outdated 强刷）；build hash 仅遥测。**onAuthenticate 先比 historyId 再比 generation**（同代 PITR 的 SS2 复活形态）→server-restored 只读 recovery。
- **帧闸**（单源派生见代码）：普通帧=2×maxTxBytes=512KB；SS2 帧=maxDocBytes+包装余量≈8.06MiB；WS maxPayload=9MiB（T9 翻转 collab-limits 单源改引）；认证后入站排队上限=2×SS2 帧闸超限 1009；SS2 并发信号量 per-project 1+全局预算 4×SS2≈32MiB（工程值，T33 观测后调）。**HTTP seed 端点废止**——重开触发条件 cold p95>3s 或 loop block>50ms（T29 挂 gate，重开即新评审）。

### §14.1 C2 合成金丝雀+canary 处置序（2026-11-05 落档——C2-3；spec v5 §3 C2）

**装置单一真源=`apps/api/scripts/collab-smoke.mjs --canary`**（参数化六件全落脚本 flag/固定 ID，不复述于此）：专用服务账号 `canary-smoke-svc`+固定项目 `canary-smoke-project`（幂等 upsert 常驻——勿删）；单次写入上限 `--writes N` 默认 3 硬顶 8（超限即拒——cron 误配防刷帧）；**排除计费/统计面=账号面排除**（零 exec 节点→永不触 GenerationIntent/CreditLedger/配额/遥测；固定 ID 前缀 `canary-smoke-`=统计聚合排除锚）；定期清理三件（过期 session/旧 marker 删除帧先行〔doc 有界且纯删除帧每轮实弹过链〕/游标重置〔固定项目每小时强制 due——19.2h SLO 排程外的合成档节奏〕）；独立 smoke-heartbeat（仓根 `.data/collab-canary-smoke-heartbeat.txt` 每轮先写——check-collab-health「心跳先行」同律）。本地 gate 实跑留证=`gate-evidence/c23-canary-smoke.txt`（dist 双进程栈：捕获→verify ok→gate OPEN 闭环+删除帧轮换+上限拒+基线档非回归）。

**cron（服务器——§6 巡检同机位；charter「全局每小时」的合成承载：零用户活动期 canary 链路仍每小时过链）**：

```
7 * * * * cd /home/ubuntu/flowweb && pnpm --filter @flowweb/api exec node scripts/collab-smoke.mjs --canary >> .data/collab-canary-smoke.log 2>&1
```

- **heartbeat 停更判据**：`.data/collab-canary-smoke-heartbeat.txt` 停更>2h（2× 周期）=P1 人工查 cron 在档/`.data/collab-canary-smoke.log` 尾行退出码/pm2。
- **FAIL 自报两档**：`captured=false` 零捕获=poller 未拾取（查 api serving/`CANARY_POLL_INTERVAL_MS`/候选批）；`pin 残留`=verify worker 未消费（查 worker 进程/3002）。gate `FROZEN`=真 mismatch 冻结——直接进下述处置序。

**canary mismatch 处置序（五步——freeze 实弹档）**：

1. **确认**：Sentry（reason=`canary-replay-mismatch`）+worker 结构化日志（projectId/generation/snapshotRev/stateSeq/pgSeqAt/hashSkipped/canonicalBytes/semanticDigest/svMutual 诊断位）+`CollabOpsGate` 行（frozenBy=`canary-verify`）。冻结=保护动作：该 pid compact/vacuum 已停，其余项目不受影响。
2. **语义复核**：按 pin 坐标人工重放对比 nodes/edges 两根摘要（单源=`collab-canary-semantic.ts`）。诊断位分诊：**svMutual=true 而 mismatch=纯删除帧丢失指纹**（Yjs delete 不进 SV——保护行被 prune/vacuum 误删形态）；svMutual=false=帧内容篡改/缺失广面。
3. **修复 A/B**：**A（数据丢失在证）**=先取修复锚（pg_dump/当日在档 `daily-*` 备份）→三断言审计（C3 doc_append_gap SQL CTE）定位缺失区间→从锚恢复或经 §16 维护窗换代重建该 doc——**未闭环前不解冻**（compact 冻结=保护性停摆）；**B（非数据丢失——假信号）**=语义复核 digest 相等/SV 同代证据在档→登记根因（编码口径/快照选择/hashVersion）→修代码+`CANARY_HASH_VERSION` 演进→回归绿后解冻。
4. **解冻 ack（审计即 ack——AuditLog 与状态翻转同事务）**：`POST /api/admin/collab/ops-gate/unfreeze`（body `{projectId, remark?}`——remark=步 3 结论+证据指针）：
   ```bash
   curl -X POST http://127.0.0.1:3000/api/admin/collab/ops-gate/unfreeze \
     -H 'content-type: application/json' -H 'cookie: flowweb.session_token=<ADMIN 会话>' \
     -d '{"projectId":"<pid>","remark":"语义复核=删除帧丢失；修复 A 换代重建完成（Sentry <id>）"}'
   ```
   鉴权=admin 域惯例（session+ADMIN 角色——全局 AuthGuard+AdminGuard）；幂等（已 OPEN→`{unfrozen:false,afterState:'OPEN'}` 零审计行；`afterState:'MISSING'`=projectId 拼写错分型）；`projectId=''`（全局哨兵行 break-glass 形态）同端点——**'' 形态 remark 必填**（break-glass 凭证注记，DTO 条件校验承载）。
5. **强制维护窗判据**（解冻先于修复完成的唯一合法场景=维护窗本身即修复手段——gate FROZEN 会挡 maintenance run〔gate-frozen abort〕）：换代重建需解冻进维护窗前，三件齐备缺一不得解冻：①mismatch 证据留档（Sentry+日志）；②修复锚已取（pg_dump 在档）；③用户公告/低峰窗。齐备→解冻 ack（remark 注记强制维护窗）→T27 维护序（`POST /api/collab/maintenance/:projectId/start`——双凭据见 §14「维护端点调用形态」）。

**shadow→实弹切换序**（`CANARY_FREEZE_ENABLED`）：部署初窗 shadow（env 显式 `'false'`——只 Sentry 告警+`collab_canary_freeze_total{reason="freeze-suppressed"}` 计数不冻结）→观察窗判据：≥7 天零 mismatch 假信号（freeze-suppressed 零增量∧Sentry 零 canary-replay-mismatch）或全部 mismatch 经步 2 复核确认为真数据丢失→移除 env 键（不设=生产默认实弹 true）+`pm2 startOrReload ... --update-env` 留痕→回退通道=误冻率异常显式置回 `'false'`（运维裁定+登记，非静默）。

**三登记（C2-2b 评审移交——分诊面常驻注记）**：

- **delete-only 指纹**：`svMutual=true` 而 mismatch=纯删除帧丢失（SV 互支≠语义等——Yjs delete 不进 state vector；指纹面=worker 结构化日志 svMutual 诊断位+semanticDigest 两根摘要差）。
- **超限档盲区**：canonical>8MiB（`CANARY_HASH_MAX_BYTES`）捕获 hash+digest 双跳过→verify 降级 SV 同代辅助→**delete-only 形态在该档不可检**（10k doc 预算护栏的代价）；观测=`collab_canary_hash_skipped_total` 持续增长（该档覆盖面扩大信号）。
- **freeze-delete 间崩溃 Sentry 重复窗**：mismatch→freeze 落定→pin 删除前进程崩溃=pin 残留→TTL 15min 内每 verify tick 重复告警（间隔 60s≈≤15 条）；自愈=pin TTL 过期清扫；重复窗内处置以首条事件为准（SMS 侧由 P0 节流窗 SMS_THROTTLE_MS 承接）。

### §14.2 MediaFact 观测金丝雀（2026-11-11 落档——C2-5；spec 2026-11-11-foundation-batch-design §3.1-5）

**指标面三件（apps/api/src/modules/media/media-fact.metrics.ts；进程拓扑：read_total 在 api 进程〔facts 端点 3000〕、两行龄 gauge 在 worker 进程〔MediaProbePoller 每 10s tick 头刷新〕——Prometheus 双进程各自抓取聚合。**注意**：api 进程经 controller→metrics import 链也注册两 gauge 同名 series 但恒 0（api 侧永不刷新）——抓取/告警/聚合只认 worker 实例的行龄 series，否则 avg 类聚合被 0 稀释、且「冻结」分诊在 api 实例恒假阳性）**：

- `media_fact_age_seconds{factType}`：每 factType 最老当前态行行龄秒（dashboard 用；**不做 version_lag 告警**——Media.factVersion 跨 factType 全局递增，natural 行版本天然滞后=永久假 lag，反模式钉死）。空 factType 归零（防冻结陈旧正值）。
- `media_fact_unfinished_state_age_seconds`：state 维健康观测口径=Media.status≠completed 且未软删的最老 state 行龄（「status≠completed 且 age>阈值」——阈值**先不告警只观测**，P1 级记录性；告警定案时挂该 gauge 即可零代码变更）。
- `media_fact_read_total{result}`：facts 读计数（ok=进入响应的 MediaFact 表行数〔Media.status 合成 state 行不计〕；bad_payload=坏 payload 跳过行数——api 日志同步 warn〔count/teamId/sampleMediaId〕双出口）。

**canary 资产清单（装置单一真源=`apps/api/src/prisma/mediafact-canary.seed.ts` 固定 id——幂等 upsert，重跑不动行〔canary 行龄锚=首 seed 时点保真〕）**：

| 资产 | 固定 id | 备注 |
|---|---|---|
| User | `canary-mediafact-user` | synthetic 系统用户（无 session/无认证路径） |
| Team | `canary-mediafact-team` | 命名 `canary-` 前缀=防误清理误判；isDefault 恒 false；无钱包行（零台账交互） |
| TeamMember | （上两者 OWNER） | 完整团队形状 |
| Media | `canary-mediafact-media`（对象键 `canary/mediafact-age-probe.bin`——**无真实对象**） | 惰性行：completed+uploaded+sniffedMimeType NULL+expiresAt NULL=materialize/probe/retention/GC 全不触 |
| MediaFact ×2 | （mediaId+state / +natural） | state={status:'completed'}、natural={1×1}；canary 进 age 统计但 status=completed 不进 unfinished 口径（不污染健康信号） |

**注入与清理责任**：dev=`prisma db seed`（seed.ts 调 seedMediaFactCanary）；dev reset/擦库即清、重 seed 即复建（无需手工维护）。**生产不 seed**（seed 仅 dev 链路）——生产 canary=只读断言，**不写任何生产数据**。

**canary 断言形态（dev 实测序）**：
1. **行龄在预期窗（证 age 指标真在算）**：查 DB canary state 行 `updatedAt`（=首 seed 时点）→worker /metrics（3002）`media_fact_age_seconds{factType="state"}` ≥ (now−seededAt)−容差（canary 行必在 max 行龄统计内）；对照同 endpoint natural series 同理。
2. **read_total 在动（证计数器接线）**：任意 facts 读（如真实团队拉一批 media）后 api /metrics（3000）`media_fact_read_total{result="ok"}` 增量>0；坏 payload 路径同验 bad_payload。
3. **生产只读断言**：`curl -s <worker>/metrics | grep media_fact_age_seconds` 与 `curl -s <api>/metrics | grep media_fact_read_total` 两指标名存在即绿（指标缺失=观测面断链：查 worker 进程 MediaProbePoller tick 日志/api 进程部署面）——零生产写入。

**分诊速查**：age gauge 冻结（陈旧正值不动）→worker MediaProbePoller 停摆（查 pm2 worker/`probe tick` 日志）；unfinished-state 持续增长→查非终态 media 分布（processing 卡行=materialize 退避/lease 争用分诊面 §11）+bad_payload 增长→api 日志 `sampleMediaId` 锚定位坏行排查（读侧再校验命中=写点 payload 漂移信号）。

### §14.3 MediaBinding 帧级投影与 backfill 运维（2026-11-12 落档——C3a-9；spec §3.2-7/§3.2-3）

**指标面七件（`apps/api/src/modules/collab/media-binding.metrics.ts` + `store.metrics.ts`；低基数闭集标签、单实例 ADR 前提——逐项目分诊=结构化日志+ProjectionBackfillState 行）**：

- `media_binding_write_total{source=append|rebuild}`：**仅净 upsert 行写**（source=append 帧级投影闭包 RELEASE 成功后 / rebuild 每页短事务提交后）；diff/尾删不计，回滚批次不计数。
- `media_binding_skip_total{reason=missing|cross-team|soft-deleted}`：投影成功的槽位准入跳过（与 projector 预检序单源）；失败回滚批不计数。
- `media_binding_projection_failed_total{reason=typed|unexpected|rebuild-page}`：投影失败（typed=`BindingProjectionFailedError` / unexpected=帧级闭包非 typed / rebuild-page=rebuild 分页事务失败）；帧照常提交由闭包承接（SAVEPOINT 回滚+置 dirty）。
- `media_binding_gap_seq`：**首现 gap 序号**——实时帧批投影未覆盖（含 import 申报未覆盖批）且帧水位已推进时记该批 newPgSeq（仅 gauge=0 时写入=首现语义）；**任意项目 rebuild CAS 清 dirty 即归 0**（gap 闭合；全局 gauge=最后观测语义）。观测面=appendBatch **advanced 出口**（懒建档 uncovered 形态不写 gap——其 dirty 由建档 INSERT 兜底）。catch-up 形（replayAll，expectedPgSeq=null）不观测——其覆盖由 dirty+rebuild 承载。
- `media_binding_watermark_lag`：pgSeq−mediaBindingSeq——appendBatch 落定/rebuild 清 dirty/backfill 候选三观测点更新；全局 gauge=最后观测项目，**任意项目 rebuild 成功即清零**。
- `media_binding_backfill_remaining`：候选剩余数（`bindingsDirty=true ∨ mediaBindingSeq<pgSeq` 全表计数）；**有处理的 drain 末尾刷新**（processed>0——覆盖枚举+处理收尾拍与 enqueue 直排；空转零 COUNT 保留上次值）。
- `binding_delta_bytes`：帧级 bindingDelta 序列化字节直方图（C3a-3；计入 applied 队列预算，帧无 touched=零观测）。

**水位不变量（一句话）**：`mediaBindingSeq`=连续投影前缀（恒 ≤pgSeq）；`bindingsDirty=true` 期间任何增量成功不得推进；**唯一清 dirty+推水位面=全量 rebuild 的 CAS 四条件**（`mediaBindingSeq=expected ∧ pgSeq=S ∧ generation=G ∧ bindingsDirty=true`）——任一移动即 0 行失败、dirty 保持下轮重试（分页写覆盖竞态/换代窗同为该 CAS 门兜底）。

**全局 gauge 判据纪律**：`media_binding_gap_seq` / `media_binding_watermark_lag` 是**最后观测全局 gauge**（任意项目 rebuild 成功即清零）——**不得以 gauge=0 判逐项目闭合**。逐项目闭合判据=`CanvasDoc.bindingsDirty=false ∧ mediaBindingSeq==pgSeq`，或 ProjectionBackfillState `state='DONE' ∧ verifiedSeq==该项目当前 pgSeq` 对齐。

**ProjectionBackfillState 查询面**（持久完成状态行——跨进程 GC/erasure 可查；`state` 域 CHECK IN `PENDING|RUNNING|DONE|FAILED`，`backfillEpoch`=runner 实例启动生成的轮次标识）：

| 列 | 语义 |
|---|---|
| projectId | 主键（独立状态行，非 FK；项目删除清行=erasure registry 批删承载） |
| backfillEpoch | runner 启动轮次（UUID——同轮可追踪/断点续跑观测） |
| state | RUNNING→DONE（cleared）/FAILED（失败/cas-miss/no-doc〔行缺或并发清理〕；失败/cas-miss 候选保持可续跑，no-doc 行缺不再枚举）；PENDING 无消费者 |
| verifiedSeq | DONE 时=rebuild CAS 落定的 pgSeq；其余保留旧值/0 |
| updatedAt | 最后写点（timestamptz） |

读面=runner `stateOf(projectId)`（返回 `{backfillEpoch,state,verifiedSeq} | null`）。典型 SQL（非 DONE 行——排查待回填/失败项目）：

```sql
SELECT "projectId", "backfillEpoch", state, "verifiedSeq", "updatedAt"
FROM "ProjectionBackfillState"
WHERE state <> 'DONE'
ORDER BY "updatedAt" DESC;
```

候选口径与 runner 枚举同源（`"bindingsDirty" = true OR "mediaBindingSeq" < "pgSeq"`）；DONE 后项目退出候选集。非 ACTIVE（ERASING/删除中）项目=runner **bail-out**（不写 DONE、dirty 保留、固定 5min 复查；恢复 ACTIVE 后收敛）。

**漂移处置**：`binding-reconcile.service` 只读检测（发现面=CanvasDoc 全表；仅 **clean 项目**——dirty/lag 跳过——按 `loadForHydrationAt` 定代重放 doc@pgSeq 对拍 DB 行，**禁活 doc**）→ `media_binding_drift_total{kind=missing|extra|mismatch}` → 漂移命中=置 dirty+`runner.enqueue`（**唯一修复路径=rebuild；reconcile 零 MediaBinding 写**）。建议全局告警阈值（先观测后定案，避免假阳性）：①`media_binding_gap_seq > 0` 持续（如 >5min）——投影覆盖中断在证，查 `projection_failed_total`/api 日志定位失败帧（**import 未覆盖 gap 不增 projection_failed_total**——该档走 dirty 通道，定位看 import 申报/spool 回灌日志）；②`media_binding_backfill_remaining > 0` 长时间不降（如 >10min 或持续增长）——runner 停摆/候选风暴，查 runner tick 日志+ProjectionBackfillState 非 DONE 行；③`media_binding_drift_total` 增速>0——binding 与 doc 真值漂移（写路径漏投影/命令面越权写信号），处置=置 dirty 后 runner rebuild，不手工改行。

**与 §14.2（MediaFact）分界**：§14.2 是 media 事实（state/natural 当前态）的读侧健康金丝雀；本节是 MediaBinding（doc 引用索引）的投影/回填/漂移观测——同挂 media 段分诊，修复路径互不交叉（facts=MediaFact 表；binding=rebuild 全量重算）。

---

## §15 T29 生产前置批 charter（2026-11-03 落档——spec 偏离 35 D10+偏离 38⑳）

**数据单一真源=`scripts/production-charter.json`**（13 项；空挂只认 `id`/`owner`/`date`/`requirement`/`status` 五个字段——`trigger`/`evidence` 可缺）。**判据单一真源=`scripts/lib/gate-decision.mjs` decideCharter**（node:test 消费=`scripts/deploy-guard.test.mjs`）。**发布自动化挂载=`deploy.sh` preflight**（`node scripts/check-production-charter.mjs`——production 档任一项未过即中止部署）。本节只登记语义与操作序，不复刻数据避免双源。

**档位语义**（`trafficTier` 是 charter 单源字段，改档经 git 留痕）：
- `dev-test`：单机开发/测试——诚实登记放行，未开放生产流量（Spooled≠已保存；单机机损 RPO=PG 批延迟）。
- `beta`：公测受控用户面——诚实登记放行。
- `production`：开放生产流量——任一项 `pending`/`armed`、或 `waived` 缺实测证据，即 FAIL 不得发布（不可 force——「任一未过不得开放生产流量」）。

**状态语义**：`pending`=生产流量开放前必过（**未实施，或已实施但证据环境失效须重取**）；`armed`=触发条件待实测裁决（production 前须裁为 waived[实测未超标+数据]或 passed[已实施]；`frame-audit` 特例=合规需求确认→na[确认记录]或 passed）；`passed`=达标有证据；`waived`=实测豁免（必须有 evidence）；`na`=不适用（须确认记录）。

**项状态不复刻计数**：状态一律以 `scripts/production-charter.json` 为准，判据一律以 `decideCharter` 为准——本节不写计数快照（历史上两次与 JSON 漂移，2026-11-29 批即因该段不一致而清扫）。

**开放生产流量操作序**（本批=P4 交付线出口，实际操作时点由用户指令）：
1. 逐项裁决 13 项：pending→passed（实施+证据落 evidence）；armed→waived（实测数据）或 passed；frame-audit→na（合规确认记录）或 passed。
2. `slo`/`doc-append-gap-alert` 数值定案（建议锚已登记 JSON：月可用性≥99.5%+save barrier p95≤2s+RTO≤30min；increase(doc_append_gap_total[5m])>0）——发布前不得有 TBD（T33 口径）。
3. 改 `trafficTier`=`production` 并 commit（显式改档留痕）。
4. 部署——`deploy.sh` preflight charter 门机器判定，FAIL 即中止；PASS 后 charter 判定行随部署记录留档。

**本序已执行（2026-12-05，`8e3cbf56`）**：第 3 步落讫——`trafficTier` 由 `dev-test` 改 `production`（`production-charter.json` 单字段 + 两处档位钉随档自洽，未知档仍 fail-closed）；`production` 档下 `check-production-charter` 13 项全过、`check-gate-evidence` PASS（认证点 `725dafbb` 零漂移）、`pnpm verify` 37/37。第 4 步是下次部署的自然动作，本次改档提交不含部署。**再改档或回退档位同样走本序第 3-4 步，不得只改 JSON 不跑 preflight 验证。**

**重取纪律（证据环境失效后退回 `pending` 的项）**：保留原文作历史段 → **去掉含「证据作废」的前缀** → 在原文后追加新服务器窗（证据文件路径 + 观察日晚于 2026-11-14）→ 再把 `status` 改回 `passed`。**只删前缀、仍用 2026-11-11 旧窗当通过理由，禁止。**（`restore-drill` 中间那句「以下服务器形态复演腿作废…」不含「证据作废」，重取时**保留**——它只否定 2026-11-11 的服务器腿。）永久测试不锁 `pending`，重取后无需改测试。

**与后续卡的联动**（evidence 供给线，避免空挂）：`restore-drill` 两用例证据可由 T31 故障演练矩阵产出（本地实弹形态——pg_dump 恢复→bump historyId→旧 WAL 段 quarantine 不复活+忘 bump 时间戳栅栏拦截；同代恢复 SS2 拦截）；`http-seed`/`exec-input-bundle` 实测裁决由 T33 负载基准产出（cold p95/loop block/input 表规模实测）；`slo` 数值与 T33 硬门同源（save barrier p95≤2s）。备份/恢复现状基线见 §13（现状以权威文档 full-stack-backup.md §5「当前状态」段为准）。

**Y7 服务器窗口证据八项**（`gate-evidence/y7-pitr-server-window.txt` 与 `gate-evidence/y7-minio-versioning-probe.txt` 两份承载；窗口内**不改** charter 四项 `passed`——charter 换新是窗口收尾后的一次独立提交。窗口当时 `trafficTier` 仍 `dev-test`；2026-12-05 已由 `8e3cbf56` 独立改档 `production`，与本窗口无关）：

1. **归档目录与组权限**：`/var/lib/postgresql/wal-archive` 2770、`postgres:walarchive`；postgres 写入探针与 ubuntu 侧 `sg walarchive -c` 写探针**两条**都通过（失败先 `systemctl restart cron` 再探一次）。
2. **drop-in 生效三值**：`SHOW archive_mode`=on、`SHOW archive_timeout`=5min、`SHOW checkpoint_timeout`（5min 形态原样落证据）+ `pg_settings.setting` 的两个纯秒整数（算术口径）。
3. **首段归档与 `archive_command` fsync 形态**：`pg_switch_wal` 切下的段文件出现在归档目录（以文件在盘为准）；`99-y7-pitr.conf` 的 `archive_command` 文件 `sync` 在 `mv` 前、目录 `sync` 只有一处且在 `fi` 之后用 `&&` 接上。
4. **不一致探针五步与清场**：当前段名 → postgres 预放同名坏文件 → `pg_switch_wal` 后 `failed_count` +1 → 移走坏文件 → 正确段替换且 `failed_count` 不再增；坏文件已清、`pg_wal` 可回收。
5. **`flowweb_backup` 角色与两探针**：四项权限齐（`LOGIN`/`REPLICATION`/`pg_read_all_data`/`pg_monitor`）+ `.pgpass` 0600、库名 `*`；`pg_basebackup -Fp -X stream` 与 `SELECT failed_count FROM pg_stat_archiver` 都成功；`flowweb` 仍是 `rolreplication=false` 且无 `pg_monitor`。
6. **首份 `base-*` 与 `daily-*.dump`**：两份非空在盘；`base-*` 的 `backup_label` 能解析出 24 位段名、`pg_archivecleanup` 按最老 base 跑过且**证据里不得出现 `WARNING pg_archivecleanup` 行**（出现即停、不装 cron）。
7. **PITR 演练 55432 + dump 演练 55433**：55432 临时实例 `data_directory` 在 `/tmp/y7-pitr-drill-<ts>/data`、自带 `hba_file`/`ident_file`、**有 `recovery.signal`**、`recovery_target_action=pause` 且**未 promote**、探针插在 base 之后且切出的段已在归档目录、读得到探针行、生产 `SHOW data_directory` 不变；55433 用 `initdb` 空集群 + 自建 `flowweb` 角色 + 保留属主，断言六对象（含 `SystemHistory` 且 `historyId` 非空）。
8. **事故工序实弹预演四段（A 停止证明 / B 锁探针 / C SQL / D 清队列）与 MinIO 三态**：四段逐条落证据（含段 B 的「第二闸本次无对象」前提判定）；`flowai` 只跑 `mc version info`，三态在 `flowai-versioning-probe` 桶做完即删，证据写明版本化覆盖同盘误删/覆盖、主机丢失未设防。证据正文**不得带退回事由前缀**（口径见本节「重取纪律」），**不得写任何 RTO 实测结论**（本窗口不做生产数据目录对换，测不到这个数）。

---

## §16 Y1c T30 破坏性发布流程（reset-collab 工具——2026-11-03 落档+收口批重排；spec §4.4 恢复+偏离 35/38⑳）

**T30b 切换演练（2026-11-03 实弹——本节八步序的本地实弹验证+演练装置）**：装置=`scripts/drill-cutover.mjs`（三模式）；演练记录（耗时表+问题清单+形态偏差+M-A/M-B 处置）=`gate-evidence/t30b-cutover-drill.txt`；实弹发现 P-1（T25 路由 json limit 名字碰撞压制全局 body parser）/P-2（T24 4406 close 帧 live 投递断链）两生产级缺陷已随演练批修复。

**工具单一真源=`scripts/reset-collab.mjs`**（判据单一真源=`scripts/lib/gate-decision.mjs` decideResetGuard；测试载体=`scripts/deploy-guard.test.mjs` T30 组）。收编 §3.3「服务器 rebuild」人工序（rebuild-db.mjs DROP+人工 tsx seed+gate-seed）为单命令七阶段机器流程。**T30 收口裁定（评审 spec C1/I1）：`deploy.sh --rebuild-db` 内嵌形态整体退役**——reset 前提=消费者全停 vs deploy.sh cutover 链前提=api 在线（①guard drain/③.5 spool 迁移均要求 api 在线）**结构性互斥**，且 ssh 非交互 shell 不带 ecosystem env（COLLAB_SPOOL_DIR 唯一注入载体）——内嵌形态的 quarantine/verify 必假绿；该旗标现=**指引退出**（打印本节人工序后 exit 1，不触任何部署/DB 操作）。破坏性 reset 唯一入口=本节人工序。

**用法**：

```bash
node scripts/reset-collab.mjs --rebuild-db --confirm              # 破坏性全链（--confirm 缺失=拒，exit 非 0 零副作用）
node scripts/reset-collab.mjs --rebuild-db --confirm --hold-after migrate   # 中断演练锚（该阶段落盘后挂起，kill -9 后重跑续感知；缺值/未知值=exit 2）
node scripts/reset-collab.mjs --status                             # 只读：在档阶段/剩余阶段
```

**七阶段表**（每阶段完成即**原子**落盘仓根 `.reset-collab-state.json`〔tmp+rename——kill 落在半写窗=断点全丢；gitignored——DB 正被 drop 状态不能存 PG〕；重跑跳过已完成阶段——中途失败重跑感知已完成阶段，不依赖人工判断；全链成功后状态文件删除=下次全新全链，reset 可重复执行。**串行锁**：precheck 确保后、首个破坏性阶段前 `pg_try_advisory_lock` 取得，围 drop-recreate→verify 全程——并行第二者显式红不排队）：

| # | 阶段 | 内容 |
|---|------|------|
| 1 | precheck | DSN 可得+owner 核查（防连错库两合法形态）+**消费者在线断言**（pg_stat_activity 同库活连接**过滤 `backend_type='client backend'`**>0=红——autovacuum 等后台进程不计；明细全量打印透出 backend_type）+租约判定（CollabLease held=红）+inflight/stranded 判据（decideResetGuard——pending 可观测时阻断） |
| 2 | drop-recreate | DROP 前计数留档（GenerationIntent/CanvasDocUpdate）+`DROP SCHEMA public CASCADE; CREATE SCHEMA public` |
| 3 | migrate | `prisma migrate deploy`（apps/api cwd，串行锁内） |
| 4 | seed | `tsx prisma/seed.ts`+`tsx prisma/gate-seed.ts`（§3.3 人工序收编） |
| 5 | quarantine-spool | 旧 spool/WAL **整目录**挪 `.quarantine-<ts>/` 兄弟目录（保证据不删；目录不存在=已完成语义幂等；detail 落盘两态） |
| 6 | bump-history | `UPDATE SystemHistory SET historyId=gen_random_uuid(), epochStartedAt=now(), updatedAt=now() WHERE id=1`（T13/T29 恢复契约收尾步：bump 后旧 WAL 段 historyId 不匹配=boot 不收养，时间戳栅栏对新一代恒假。**C1 rebaseline 后口径——裸 `now()` 即 timestamptz 瞬时值**：epoch 列已 `timestamptz(3)`，会话时区无关〔T31 P-1 的补偿式时区转换=naive 列时代形态，已随 C1 拆除；彼时 epoch 列=timestamp without tz 按会话时区墙钟存+Prisma 按 UTC 读=+8h 漂移，2026-11-04 实弹根修〕。**T7 genesis bootstrap 行裸 `now()` 在 tsz 列下同为正解**（C1 前 naive 列时代登记为迁移不可改残留/漂移窗——随 rebaseline 销案）；忘 bump 场景由 restore.lock marker 时间戳栅栏双保险兜底〔T31 restore-fence 实弹证〕） |
| 7 | verify | SystemHistory id=1 非零非空+核心 collab 表 4/4（CanvasDoc/CanvasDocUpdate/CanvasDocSnapshot/SystemHistory）+spool 目录净；quarantine=不存在态且本链 DROP 前计数非零时打显式注记（空库 reset 合法不强红——宣称面诚实） |

**spool 目录解析口径（收口 spec C1）**：`COLLAB_SPOOL_DIR`（env→apps/api/.env）双缺回退树内默认（apps/api/.data/collab-spool）时工具打显式 WARNING 不红——本地 dev 该默认即真实目录（合法）；**服务器 P47 后真实目录=树外 `/home/ubuntu/flowweb-data/collab-spool` 且 env 只经 ecosystem 注入到 api 进程（工具不可见）——步 ⑤ 前人工 `export COLLAB_SPOOL_DIR=/home/ubuntu/flowweb-data/collab-spool` 或核对 WARNING 打印的目录**。

**判据语义（decideResetGuard，比 deploy-guard decidePre 严——reset=破坏性最后一步）**：①同库活连接>0=fail；②租约持有=fail；③inflight>0（/api/ready pending 口径 projects+batches）=fail；④**stranded>0=fail**（reset 语境外来段=未决数据阻断；pre 档同输入仅 WARNING）。pending 不可观测（消费者已停常态）=放行+显式注记——inflight 观测责任=流程前置步 ②；连接/PID/租约三查全量接线归 T30b 演练卡。

**破坏性发布流程（八步可执行序——破坏性代际切换/灾难性 schema 变更）**：

1. **维护公告+维护关写**（gate freeze——写路径拒绝，读路径维持）。
2. **drain**（api 在线窗）：等 `spoolHeadSeq==pgSeq`（或与用户裁定后强制 1012 断连）——inflight 归零证据在此步产出；可经 deploy-guard 的 drain 面（POST /api/drain+own 四零核验）复核。
3. **按序停全部旧 DB 消费者**（feed→execution→compact——单机双进程形态=子系统随进程整体停，worker 先停消费面先断）：
   ```bash
   pm2 stop flowweb-worker && pm2 stop flowweb-api
   # 三查确认无 in-flight（DB 连接/PID/租约）：
   DSN=$(grep -m1 "^DATABASE_URL=" ~/flowweb/apps/api/.env | cut -d= -f2- | tr -d '"' | sed 's/?.*$//')
   psql "$DSN" -c "SELECT pid,usename,backend_type,state FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()"   # 期望 0 行（计数口径=client backend）
   pm2 pid flowweb-api; pm2 pid flowweb-worker   # 期望空/0（进程已停）
   psql "$DSN" -c "SELECT owner,\"expiresAt\" FROM \"CollabLease\" WHERE scope='primary'"   # 期望无行/owner 空/已过期（reset-collab precheck 复验）
   ```
4. **DB 快照+对象存储 manifest 备份**（reset 的回退锚——deploy.sh ②常规 pre-migrate dump 不覆盖本步）：
   ```bash
   pg_dump -Fc "$DSN" -f ~/backups/pre-reset-$(date +%Y%m%d%H%M%S).dump
   # 对象存储 manifest（MinIO 孤儿清理对照基线——scripts/cleanup-orphaned-media.ts 消费）：
   mc ls --recursive local/flowweb > ~/backups/pre-reset-minio-manifest-$(date +%Y%m%d%H%M%S).txt
   ```
5. **reset**：`node scripts/reset-collab.mjs --rebuild-db --confirm`（服务器先 `export COLLAB_SPOOL_DIR=/home/ubuntu/flowweb-data/collab-spool`；七阶段内含 migrate/seed——M2 server rebuild 的人工序已收编）。
6. **部署新构建到部署树**（上传→**新树 migrate**→**dist 原子切换**——deploy.sh cutover ③④ 同形态；**排除面只剩**：⓪Node 版检查〔可保留——无 api 在线依赖〕①guard〔drain 需 api 在线〕②备份〔步 ④ 已做〕③.5〔spool 迁移需 api pid〕⑤重启+⑥post〔步 ⑦ 起序替代〕）：
   ```bash
   # 6a 上传（deploy_api 构建/上传段形态——本地构建后 tar/scp）：
   #    本地 pnpm --filter @flowweb/shared build && pnpm --filter @flowweb/api build
   #    +dist.next/src/prisma 迁移树 tar 上传+条件 install+npx prisma generate；web 侧 ./deploy.sh web 可直用
   # 6b 新树 migrate（cutover ③ 同形态——reset-collab 步 ⑤ 跑的是旧树迁移；新构建携带新迁移则此步增量。
   #     ⚠ squash/基线重构形态必红：新 init 名视 pending 在既有 schema 上 CREATE TABLE SQL 红——
   #     squash 形态下 6a 先行于步 ⑤（reset 的 migrate 即新树迁移；T30 复核 M-A 注记，2026-11-03 T30b 演练批）：
   #     先上传新树→reset-collab 的 migrate 阶段按新树跑→6b 省略）：
   ssh -i ~/.ssh/flowweb_server ubuntu@43.142.181.215 "cd ~/flowweb/apps/api && npx prisma migrate deploy"
   # 6c dist.next 原子切换（cutover ④ 同形态：sha256 先验后换+dist.prev 保留一代+shared 同窗切换）：
   ssh -i ~/.ssh/flowweb_server ubuntu@43.142.181.215 'cd ~/flowweb/apps/api && test -f dist.next/main.js && echo "<本地 sha256sum dist/main.js>  dist.next/main.js" | sha256sum -c - && rm -rf dist.prev && { [ ! -d dist ] || mv dist dist.prev; } && mv dist.next dist && test -f dist/main.js'
   ssh -i ~/.ssh/flowweb_server ubuntu@43.142.181.215 'cd ~/flowweb/packages/shared && rm -rf dist.prev && { [ ! -d dist ] || mv dist dist.prev; } && mv dist.next dist'
   ```
   本地/演练=树内直跑无需上传（工作树即新树——6b 可省略〔reset-collab 已按当前树跑过〕、6c 无 dist 切换面）。MinIO 孤儿清理（scripts/cleanup-orphaned-media.ts）可在此步跑（对照步 ④ manifest）。
7. **人工起序**（**RB1 三步序——api 先起→ready 绿→worker→pm2 save**；代码真值=main-worker.ts:47-56 先门后装配〔worker 轮询 api ready 60s 超限 exit(1)、3002 监听在门后——api 停态下 worker 永远到不了 3002，必须 api 先起〕+deploy.sh 冻结序+Z9②）+就绪检查：
   ```bash
   pm2 startOrReload ecosystem.config.cjs --only flowweb-api --update-env
   # wait ready（deploy.sh wait_api_ready 同形态——60s 循环**带失败分支**〔T30 复核 M-B 修，2026-11-03
   # T30b 演练批：60 轮空转无失败分支=超时后仍起 worker 的顺序门破洞——超限必须 exit 1 不起 worker）：
   i=0; ok=""; while [ $i -lt 60 ]; do i=$((i+1)); curl -s http://127.0.0.1:3000/api/ready | grep -q '"ready":true' && { ok=1; break; }; sleep 1; done; [ -n "$ok" ] || { echo "api ready 60s 未达——不起 worker（RB1 三步序；查 pm2 logs flowweb-api）"; exit 1; }
   pm2 startOrReload ecosystem.config.cjs --only flowweb-worker --update-env && pm2 save
   # 就绪检查（⚠ gate-collab 与在跑栈 3000/3001 结构性端口冲突〔preflight 要求空闲+自拉 API〕——
   # pm2 栈在跑窗内不可跑：栈停窗内跑或作为独立收尾步〔T30b 演练发现——演练记录 gate-evidence/t30b-cutover-drill.txt〕；
   # 在跑栈的就绪检查=collab-smoke+exec-smoke〔本演练形态〕）：
   node scripts/gate-collab.mjs && pnpm --filter @flowweb/api exec node scripts/collab-smoke.mjs
   ```
   本地实弹演练形态=scripts/drill-cutover.mjs 三模式（--cutover §16 ①-⑦ 计时全序 / --rollback ⑦ 一次性硬切+两向 4406 / --final-reset 空库链）——2026-11-03 实弹记录见 gate-evidence/t30b-cutover-drill.txt（总耗时 51s/4.5s/16s，RTO 30min 内）。
8. **开放写**（解除维护关写+公告解除）。

**缓存清理口径**（诚实登记，工具无动作面）：**公开快照缓存**=进程内 TTL+LRU 单实例（snapshot-doc-cache 32 条）——消费者进程停+新进程起=天然清空；**本地缓存键（客户端 IDB）**=服务端无清客户端缓存能力（spec 偏离 38⑳ 口径）——唯一服务端动作=bump historyId 使客户端缓存键五元 (uid,pid,generation,schemaVersion,historyId) 自燃失效（4406/4410 客户端自清），由阶段 6 承载。

**失败续跑**：任一阶段失败=状态文件在档（已完成阶段保真）；修复后**重跑同一命令**即自断点续跑（例：migrate 失败→修复迁移树→重跑自 migrate 起）。**续跑前提=消费者仍处停态（步 ③）——串行锁只互斥 reset-collab 跨实例，不拦消费者重启**；中途续跑前重验三查（连接/PID/租约——步 ③ 同款）。`.reset-collab-state.json` 损坏=fail-closed 拒续跑（人工核查或确认放弃后删除再全新重跑）。旧 `.quarantine-<ts>/` 目录=保留证据不删；`restore.lock` marker 若在位随整目录隔离，清除=bump 后人工删除（T13 口径）。

**状态文件清单（C1-1 rebaseline 注记，2026-11-12）**：迁移树 squash/重建后需同批核对的本地状态文件——
① `scripts/migration-checksums.json`（immutability 棘轮基线）：旧模式 `--write` 单向只增不删，squash 后 missingDirs 永红；唯一收敛通道=`node scripts/check-migration-immutability.mjs --rebaseline --confirm`（双旗标显式；整文件替换，git diff 审阅）。**仅限无生产环境窗**（同 additive BASELINE 抬高纪律），带生产数据的环境禁跑；
② `apps/api/prisma/migrate-diff-allowlist.txt`（`--update` 重生成）与 DB 侧 `_prisma_migrations`（dev=`prisma migrate reset --force`；服务器=本 §16 全链 drop/recreate）；
③ scratch 库 `flowweb_fresh_replay`/`flowweb_shadow_tmp`/`flowweb_census_new`（门禁/工具自建自清；残留时先 DROP 再跑门）。
C1-1 起新 init 含 `set_updated_at()` 触发器（每 updatedAt 表）——显式历史 `updatedAt` 写入（restore/backfill/测试）须 `SET LOCAL app.skip_updated_at = 'on'`（事务内），否则 UPDATE 恒被改写为 `now()`；`INSERT` 显式非空值默认保留（仅 NULL 设）。

**C1 rebaseline 代际切换注记（C1-6 收口，2026-11-12）**：迁移树已切**单一 init `20261112120000_c1_rebaseline_init`**（24 旧链目录退役，git 历史保留）。
①**部署形态**=步 6b ⚠ 已注记的 squash 形态：**6a 先行**（上传新树）→步 ⑤ reset-collab 的 migrate 阶段即按新树跑新 init→6b 省略——新 init 在旧 schema 上 CREATE TABLE 必红，不可增量部署。
②**回滚锚**=步 ④ pre-reset pg_dump **+ 代码树 tag `pre-c1-rebaseline`**（=ab622d60，C1 前末位提交）；回滚序=步 ③ 停消费者→整库恢复（**先 DROP SCHEMA public CASCADE 再 pg_restore**——drill-cutover --rollback 确定性形态，裸 restore/-c 依赖 dump 内 DROP 序不可靠）→checkout tag 构建部署→步 ⑦ 起序——代码与 DB 必须同代：旧代码跑新 init=补偿谓词（`AT TIME ZONE 'utc'` 族）在 timestamptz 列上语义反转（+8h 漂移族）；新代码跑旧 dump=migrate deploy 对既有 schema 重放 init 必红。
③**reset 后 seed 预期**（八类——dev 全链演练实测，证据 `gate-evidence/c1-6-reset-drill.txt`）：NodeType 8/AIModel 6/ModelResolution 7/ModelDuration 3/PricingRule 16/SystemHistory 1/CollabLease 1/**CollabOpsGate 1**（全局哨兵 `gate='compact' AND "projectId"=''`——int 测试会另插行/短删哨兵行〔c21〕，核对须按此过滤）。

---

## §17 Y1c T33 负载基准门禁两档（2026-11-05 落档——spec v5.4 §9.4 分档语义）

**装置单一真源=`scripts/bench-load.mjs`**（七场景 CLI 断言装置——drill-fault 同族：自拉 api（COLLAB_ROLE=all）+provider 驱动+分段落盘 JSONL+全局超时上界+`--confirm` 破坏性守卫）。**判据单一真源=`scripts/lib/load-bench-verdict.mjs`**（硬门六项+软 warn 预算带——node --test 消费=`scripts/load-bench.test.mjs`）。**阈值冻结**：硬 block=正确性/数据丢失不变量任一失败、错误率>0（v1.7 口径=仅 5xx/未处理异常/非预期 1011/数据断言失败——预期 4411/4412/4404/4406/4413 单列不计入；负载 5xx<0.1% 无超时雪崩>1%）、WAL fsync p95>20ms、save barrier p95>2s、10k 冷加载 p95>3s、恢复 RTO>5min、feed lag>30s；软 warn=吞吐/CPU/RSS/IO/p99 及 1.0-1.2× 预算带、feed lag 5-30s、apply_replay_ms/echo_bytes 软预算（超限=触发 fork/patch 评审非只测不补）。发布前无 TBD 阈值（每项预算带依据注记在 SOFT_BUDGETS）。

**两档接线（spec §9.4「硬门固定 runner——PR 只跑 smoke，nightly/release 跑硬门」）**：

| 档 | 触发 | 载体 | 口径 |
|---|---|---|---|
| **smoke（PR/push）** | CI test job verify 链 `bench-load-smoke` 步（32 步链——fast 外，db:true） | `node scripts/bench-load.mjs --profile smoke --confirm --skip-build` | 微规模装置自检（场景链路+判据接线+JSON schema——非阈值裁定档） |
| **full 硬门（nightly/release）** | CI `load-bench-hard` job（workflow_dispatch 手动调度——release 前实弹；schedule 不挂=schedule 已摘先例，恢复 nightly 归用户裁定） | `node scripts/bench-load.mjs --profile full --confirm --out gate-evidence/t33-load-benchmark.ci.jsonl`（package.json `bench:load:full`） | 七场景实弹规模+硬门判定 exit——固定 runner 口径=ubuntu-latest+PG16/Redis7 容器规格固定（跨跑可比）；产物=artifact JSONL+bench.json |

**固定 runner 与绝对阈值口径**（T0-S4 spike §1 平台注记承接）：Windows NTFS fsync（FlushFileBuffers）与 Linux fsync 语义/时延不同——**硬门绝对阈值（fsync p95≤20ms 判据）的生产裁定以固定 Linux runner 档为权威**；本地实弹档（win32，机器形态注记随证据落档）数字=开发基线+外推校准源（容量评估衔接），两档独立登记不混算。首次本地实弹记录=`gate-evidence/t33-load-benchmark.txt`（T33 阶段③产物）。

**错误率口径与观测面**：装置侧 5xx=HTTP 观测面（ready/metrics/feed/exec-status 轮询计数）；未处理异常=api 日志 ring 正则扫描；非预期 close 码=ws 层计数（1011 单列+其它非预期码→断言失败账；1005/1006=provider destroy/SIGKILL 断连预期形态单列不计入）；数据断言失败=装置内收敛/隔离/完整性断言。**预期 4412=pending 区间拒绝**（TTL 驱逐后重连的差量帧——协议预期）单列不计入。

## §18 擦除一致性与端口根修批运维约束（TD-32/TD-33——2026-11-15 落档；spec 2026-11-14 §7.4）

1. **`ProjectErasureRun` 行=墓碑记录，禁清理**：blocked/purgeable 集合由 DB 事实派生；手工 DELETE 行会令擦除屏障回退。未来 retention 需求→`ProjectErasureTombstone` 立项卡（spec §7.6；tech-debt TD-34），不直接删 run 行。
2. **restore 必须走 restore-reerase 重擦后开流量，且为离线操作**：registry 放行≠spool 残段已清；端点 check 与 mark 之间插行为窄窗，唯一承载=离线纪律。`terminal run ∧ CanvasProject ACTIVE`=restore-pending（拒写不清）。
3. **旧格式（无 `o-` 前缀）owner 目录=unknown，永久保留**，清理走手工步骤（确认无进程持有后删除），不入自动 GC。自动 GC 只收：空目录∧同 host∧pid 明确死∧mtime>10min，或跨 host∧mtime>24h（`yjs_spool_owner_dir_reclaimed_total` 观测）。
4. **manifestPath 缺失不阻断清理**：行不存在即 purgeable；缺失计 `erasure_manifest_missing_total`+日志（审计证据链缺口登记，不要求人工裁定）。
5. **team 恢复两档**：子 run 未建立（无 run 行）→重启即恢复（registry load 按 DB 事实放行）；子 run 已 terminal→必须 restore-reerase+离线重启（terminal∧ACTIVE=restore-pending 拒写不清）。
6. **端口面（TD-32）**：生产 `COLLAB_PORT=0` 拒启（`COLLAB_ALLOW_EPHEMERAL=1` 仅 drill/test）；本机 drill handover 固定段 `[31001..31003]` 被占时 typed 回退/耗尽（检测在服务就绪后 ≤2s，冷启另计）；生产单实例不受 handover 段约束。端口冲突诊断=失败面 `sudo ss -ltnp`（CI drill 失败步已挂 artifact 路径）。

## §19 字节预算双口径（Y6 T19——spec 2026-11-26-y6-snapshot-restore-design §3.6；2026-11-28 落档）

**服务端口径** = `A + 253B × 活节点 + ~15B × 累计删除项`（不含 tombstone 与客户端 keep）。

**客户端口径** = 服务端 + UndoManager 栈内 `keep` 保留量（E26，`keep` 不随 update 传输）。

两口径的差值恒为客户端撤销栈持有的 keep 量——服务端观测不到，判容量上限时以客户端口径为准（客户端预算 < 服务端上限时，服务端口径是乐观下界）。

**`yjs_snapshot_bytes_per_live_node` 的口径与读法**：Histogram，发点=`repo.compact()` **成功返回前** observe（api `maybeCompact` 与 worker poller 直调 `repo.compact` 两侧对称，四档失败不发）；值=`newSnapshot.length / max(1, 活节点数)`（活节点数=重放 doc 的 `temp.getMap('nodes').size`，零节点 doc 分母折 1）。读法=单节点快照字节分布的服务端半边：分位升高⇒单节点体量膨胀（内容/历史/墓碑哪些主导需交叉 `yjs_compact_deleted_rows`/`yjs_gc_shell_bytes` 分诊）；它**不含**客户端 keep，故与客户端口径对拍时的缺口即撤销栈保留量。

**派生量脚本**：`node scripts/collab-capacity-model.mjs --metrics-file <api:3000/metrics ⊕ worker:3002/metrics 拼接文本> --max-resident-doc-bytes <n>`——纯读输出五派生量 JSON（内存占用率/单 doc 平均字节/连接密度/compact 写放大/增量行斜率；缺项 null，`loaded_documents=0` 除零保护返回 0）。

**`compactWriteAmplification` 口径与局限**：分子=`yjs_compact_tombstone_bytes_sum`（墓碑编码字节）、分母=`yjs_compact_deleted_rows_sum`（删除行数），量纲=**bytes/row（每次删除的墓碑编码成本强度）**，**不是**无量纲放大率。刻意不用 `yjs_doc_bytes_sum`——该直方图是三锚求和（装载播种 + compact + shrink），装载流量会主导分子。守卫：`yjs_compact_deleted_rows_count=0`（无 compact 样本）⇒ null；有样本但 `_sum=0`（删了 0 行）⇒ null。**欠计披露**：`yjs_compact_*` 只在 api 侧 `collab-persistence.service.ts` 观测，worker 直调 `repo.compact` 的样本不进 api 指标面——split-role 部署（worker 轮询为主）下本量只覆盖 api 触发的那部分 compact。

---

## §20 事故恢复顺序（十二步——磁盘还在时唯一的一条；Y7 落档）

> **本节与 `docs/superpowers/full-stack-backup.md` §7 互为副本、同一 commit**——真出事时两处都能逐条对上代码（spec V9 判据）。命令方向只有一套：**发布=正向三步**（`rm -rf X.prev` / `[ ! -d X ] || mv X X.prev` / `mv X.next X`）；**回滚形态**（`rm -rf X.next && mv X X.next && mv X.prev X`）**只在 §20.1「中途回滚」出现，绝不用于发布**。

**先决：协作 spool 不在 PG 数据目录里，也不随 PITR 回滚。** 它的绝对路径由 `ecosystem.config.cjs:34` 写死（`COLLAB_SPOOL_DIR=/home/ubuntu/flowweb-data/collab-spool`）——`restore.lock` 就在这个目录下。段头 `historyId` 与 `SystemHistory` 不一致时启动**整段隔离、零帧回放**（`collab-spool.service.ts:17/350-358`）。

**两道闸都必须接上，缺一不可：**

- **闸一（historyId）**：`startCollabAfterLease`（`collab.gateway.ts:945`）在拿到 `scope='primary'` 租约之后才跑 `recoverScan`，init 尾 `replayAll` 把 `walSeq > pgSeq` 的帧写回 PG。**段头与库里的 `historyId` 相同时，这些帧会被接受**——所以 bump 必须发生在 API 进程启动之前。
- **闸二（`restore.lock`）**：`collab.gateway.ts:968-970` 只在 `restoreLockPresent()` 为真时才求值时间戳栅栏；为真且段比 `epochStartedAt` 新 → `recoverySuspect` → `wal_recovery_blocked` **启动失败、零回放**。**忘了 bump 时，这一闸就是唯一的拦截面。** 文件由运维写入，代码只读不写不删（`collab-spool.service.ts:543-546`）。

### §20.0 工序（十二步）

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

   **不要收成一条没有大括号的 `&&` 链**：`rm -rf X.prev && [ ! -d X ] || mv X X.prev && mv X.next X` 在旧目录不存在时会短路，新目录换不上去。回滚形态（`rm -rf X.next && mv X X.next && mv X.prev X`）只在 §20.1 使用——把它当发布命令会先删掉刚上传的 `.next`、再把旧目录搬回原处，脚本退出 0 但什么都没换。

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

### §20.1 中途回滚点（事故工序做到一半时）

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

### §20.2 实弹预演（四段，V9 取证面）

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

55432 / 55433 的备份演练不在这四段里起 API，不把生产 `DATABASE_URL` 指到 55432。DO 块与清队列分开证明：DO 块在另起的可写实例（段 C），清队列在服务器 Redis 且 unit 必须是 `inactive`。

**锁探针的代码前提**：`shouldQuarantineSegment` 只在 `lastWriteAtMs > epochStartedAtMs` 时置 `recoverySuspect`；`historyId` 不匹配只隔离段、不拒启动。**没有比 `epochStartedAt` 新的当前代段，就记「第二闸本次无对象」，不记通过，也不许往 spool 里造段**。探针**不 bump、从 `systemctl stop` 开始**：对已 active 的 unit 再 start 是空操作，锁不会被重新读。

### §20.3 客户端侧 4406 / hold 三档（本批不改协议）

`handleClientOutdatedRecovery`（`apps/web/src/stores/canvasCollabRuntime.ts:983-1003`）三档：

1. **收到 4406**：**先导出信封**，再清内存里的 `knownHistoryId` 和 `localStorage` 的 `collab:history-id`；`holdLocalDbIfDirty('client-outdated')` 为真就留下本地库、不走 `purgePidDbFamily`，为假才清。
2. **无本地差分**：`handleVersionTerminal` 强刷之后，从恢复后的库装载。
3. **有本地差分**：本地库留下，强刷后可能把恢复点之后的本地编辑并回画布——这是既有 hold 契约，**不是恢复失败**。

强刷两档都不阻断。本批不改客户端代码。

