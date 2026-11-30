#!/bin/bash
# 日常部署脚本（Y0a-4 T8 v4.2 定稿——本地构建+上传面+零服务器构建）
#   ./deploy.sh         全量部署（铺底 tar → web → api；install/generate/migrate 由 deploy_api→cutover 单点负责）
#   ./deploy.sh web     仅部署前端（本地构建 → 上传 → 原子切换）
#   ./deploy.sh api     仅部署后端（本地构建 → 上传 → 条件 install → cutover 全链：guard→备份→migrate→切换→重启→post）
#   ./deploy.sh api --rollback  快回滚（dist.prev 翻回+重启，30s；跳过 preflight）
#                         前置依赖：远端需先跑过一次 full 部署（workspace 结构/依赖在位）
#   ./deploy.sh ffprobe  服务器装同源 ffprobe/ffmpeg 8.1.x（Y1a T7/E4——人工触发，不进部署流，幂等）
#
# 注意：deploy.sh 不会覆盖服务器上的 .env 文件，环境变量需在服务器上手动管理。
# C1-4：服务器 DATABASE_URL 必须带连接级时区参数 ?options=-c%20timezone%3DUTC（生产 timezone=UTC——
# 依据/校验命令见 docs/superpowers/deployment-db-baseline.md「连接时区纪律」；本地 dev 不强改）。
# 发布门禁（0 号动作 E69①）：full/api 模式部署前本地跑 pnpm verify + int 单源链 + additive + gate-collab，
# 收据 .preflight-<SHA>.ok 同 SHA 幂等复用；任一失败即中止（set -e）。

cd "$(dirname "$0")"   # 相对路径基准固定（Y0a-4 T5）——后续 git rev-parse/tar/scp 一律仓根相对

SERVER="ubuntu@43.142.181.215"
KEY="$HOME/.ssh/flowweb_server"
REMOTE_DIR="/home/ubuntu/flowweb"
MODE="${1:-full}"
FORCE_RESTART=0; ALLOW_LEGACY=0; SKIP_SMOKE=0; SKIP_EXEC_SMOKE=0; SKIP_PREFLIGHT=0; ROLLBACK=0; REBUILD_DB=0
BITS_ONLY=0; MIGRATION_HEAD=""; BITS_SRC=""
args=("${@:2}")
for ((i = 0; i < ${#args[@]}; i++)); do
  arg="${args[$i]}"
  case "$arg" in
    --force-restart) FORCE_RESTART=1 ;;
    --allow-legacy) ALLOW_LEGACY=1 ;;
    --skip-smoke) SKIP_SMOKE=1 ;;
    --skip-exec-smoke) SKIP_EXEC_SMOKE=1 ;;
    --skip-preflight) SKIP_PREFLIGHT=1 ;;
    --rollback) ROLLBACK=1 ;;
    --rebuild-db) REBUILD_DB=1 ;;
    --bits-only) BITS_ONLY=1 ;;
    --migration-head)
      MIGRATION_HEAD="${args[$((i + 1))]:-}"
      [[ -n "$MIGRATION_HEAD" && "$MIGRATION_HEAD" != --* ]] || { echo "--migration-head 缺值（下一个参数不是值: '${MIGRATION_HEAD}'）"; exit 1; }
      i=$((i + 1)) ;;
    --bits-src)
      BITS_SRC="${args[$((i + 1))]:-}"
      [[ -n "$BITS_SRC" && "$BITS_SRC" != --* ]] || { echo "--bits-src 缺值（下一个参数不是值: '${BITS_SRC}'）"; exit 1; }
      i=$((i + 1)) ;;
    *) echo "未知旗标: $arg（部署脚本禁静默忽略）"; exit 1 ;;
  esac
done
# Y7：--bits-only 只配 api（事故对齐通道）；--bits-src 只在 --bits-only 下有意义。
# 校验放在这里（旗标解析之后、case "$MODE" 之前）——case 只改 api) 一支，其余分支不动。
if [[ $BITS_ONLY == 1 && ( $MODE != api || $ROLLBACK == 1 ) ]]; then
  echo "--bits-only 只允许 ./deploy.sh api --bits-only --migration-head <name> [--bits-src <绝对路径>]（当前 MODE=$MODE ROLLBACK=$ROLLBACK）"
  exit 1
fi
if [[ $BITS_ONLY != 1 && -n "$BITS_SRC" ]]; then
  echo "--bits-src 只在 --bits-only 下使用（事故对齐通道的产物源，其余模式一律脚本所在仓）"
  exit 1
fi
GIT_SHA=$(git rev-parse --short HEAD)

# Y1c T30 收口（评审 spec C1/I1）：REBUILD_DB 内嵌形态整体退役——reset-collab 前提=消费者全停与
# cutover 链前提=api 在线（①guard drain/③.5 spool 迁移均要求 api 在线）结构性互斥；且 ssh 非交互
# shell 不带 ecosystem env（COLLAB_SPOOL_DIR 唯一注入载体）——内嵌形态的 quarantine/verify 必假绿。
# 破坏性 reset 唯一入口=runbook §16 人工序；本旗标=指引退出（不执行任何部署/DB 操作）。
if [[ "$REBUILD_DB" == "1" ]]; then
  echo "=== REBUILD_DB 已退役（Y1c T30 收口）：维护关写+drain 后，先停全部旧 DB 消费者→按 runbook §16 步 ④-⑦ 起序（④备份→⑤reset-collab --rebuild-db --confirm→⑥部署新构建→⑦起序）——破坏性 reset 唯一入口=runbook §16 人工序 ==="
  echo "（⑤命令：node scripts/reset-collab.mjs --rebuild-db --confirm；内嵌形态与 cutover 前提互斥〔reset 需消费者全停 vs cutover 需 api 在线〕——本旗标现在=指引退出，不触任何 DB/部署操作；详 §16）"
  exit 1
fi

set -eo pipefail   # pipefail：上传管道（tar | ssh tar）tar 侧失败不被末位命令退 0 吞掉

# D3：trap 分阶段——SWITCH_BEGUN=进入切换（dist 可能已 mv 走）；SWITCHED=切换完整落地
SWITCHED=0; SWITCH_BEGUN=0
trap 'rc=$?; if [ $rc -ne 0 ]; then echo ""; echo "=== 部署中止（exit $rc）==="; \
  if [ "$BITS_ONLY" == 1 ]; then echo "bits-only 通道中止：四目录/清单可能已部分换上新修订——按 §8.1 用各目录 .prev 人工搬回；unit 保持停止，勿 pm2 重启"; \
  elif [ $SWITCHED == 1 ]; then echo "新构建已上线但 post/冒烟未过——快回滚：./deploy.sh api --rollback（30s；跳过 preflight）；或修复后重新部署；若败于⑤ ready 门：worker 仍为旧代码在消费（混跑窗勿过夜——runbook §3.1 ⑤中断态）"; \
  elif [ $SWITCH_BEGUN == 1 ]; then echo "切换半途失败（dist 可能已 mv 走、dist.next 未就位）——**勿重启 pm2**：跑 ./deploy.sh api --rollback 或人工补 mv dist.next dist"; \
  else echo "旧构建仍在跑（dist 未切换）——修复后重跑即可；若已 drain：60s 自动解除（SV12）可安全重试"; fi; fi' EXIT

# 发布前置（D1/P20+P32+P36③）：git 断言→verify→int 单源链→本地 migrate+additive；收据同 SHA 幂等复用。
# 需本地基础设施在位（PG/Redis/MinIO——gate 自拉 API + playwright）。gate-collab 不进收据（有状态——每次都跑）。
preflight() {
  cd "$(dirname "$0")"
  local SHA; SHA=$(git rev-parse HEAD)
  # git 两条断言移出收据分支（毫秒级幂等；产物来自工作树——同 SHA 脏树禁部署）
  echo "=== 发布前置：git 状态断言 ==="
  git diff --quiet && git diff --cached --quiet || { echo "工作树不干净——先 commit"; exit 1; }
  git fetch -q origin master || echo "WARNING: git fetch 失败——ancestor 判定用本地 origin/master（可能陈旧）"
  git merge-base --is-ancestor HEAD origin/master \
    || { echo "HEAD 未在 origin/master 上（未经 CI 的提交禁部署）"; exit 1; }

  if [[ -f ".preflight-${SHA}.ok" && "$SKIP_PREFLIGHT" != "1" ]]; then
    echo "=== 复用预检收据 .preflight-${SHA}.ok（同 SHA 幂等步骤〔verify/int/migrate/additive+immutability〕不重跑） ==="
  elif [[ "$SKIP_PREFLIGHT" == "1" ]]; then
    echo "=== --skip-preflight：本次部署不构成判据（强制声明，留部署记录） ==="
  else
    echo "=== 发布前置：pnpm verify（含 check-ecosystem+node --test scripts/） ==="
    pnpm verify

    echo "=== 发布前置：int 真库套件单源链（P32——裸 test:int 在 DATABASE_URL 缺失时全 skip 退出码 0=假绿） ==="
    node scripts/deploy-preflight-int.mjs
    echo "=== 提示：跑 int 前确认本地 dev API 已停（int 操作 CollabLease 单行——会把 dev 实例 fenced） ==="

    echo "=== 发布前置：本地 prisma migrate deploy（防御）+迁移 additive+immutability 检查 ==="
    (cd apps/api && npx prisma migrate deploy)
    node scripts/check-migration-additive.mjs
    node scripts/check-migration-immutability.mjs   # Y0b-5 T12-0b：sha256 棘轮双载体本地档（服务器档=cutover ③）
    touch ".preflight-${SHA}.ok"   # 收据（gitignored）
  fi
  [[ "$SKIP_PREFLIGHT" == "1" ]] || node scripts/check-production-charter.mjs   # T29 生产前置 charter 门（秒级静态——production 档任一项未过即中止；spec 偏离 35）
  [[ "$SKIP_PREFLIGHT" == "1" ]] || node scripts/check-gate-evidence.mjs   # Y7：T34 release 门按 trafficTier 分档（production 阻塞；其他档 red-honest 放行）
  [[ "$SKIP_PREFLIGHT" == "1" ]] || node scripts/gate-collab.mjs
}

# cutover_api（P43 改名——v4.2 全链：⓪fetch 门→①guard→②备份→③additive+migrate→③.5 spool 树外迁移
# →④dist 原子切换→⑤重启→⑥post+冒烟）。进程定义唯一源=ecosystem.config.cjs（冻结契约 9）。
# GIT_COMMIT_HASH 从产物 build-info.json 派生（P46——rollback 后自动说实话）；B25：--update-env 记录
# 当前 shell 全量 env——部署会话禁 export 其他变量（cutover/rollback 体内 export 白名单锚）。

# Y0b-3 T5（M-10）：服务器侧 nginx 配置断言——/collab 段 access_log off（csv/cb query 不落日志）
# +index.html no-cache（旧 bundle 静态缓存钉死=版本拒绝循环；外审三意见三裁定 no-store→no-cache：
# no-store=bfcache 一票否决→返回键整页重载丢未同步编辑与 spec §5.5 契约冲突，no-cache 条件请求
# 304 等效防钉死）。本地无 nginx——运行态断言只在服务器侧；模板文本断言归
# scripts/check-nginx-budget.mjs 既有约定。三 fail 路径已手验
# （PASS/缺 access_log/缺 no-cache——本地 echo 测试文本喂同款 awk 管道，留档 commit message）。
# I-3：范围终点 /}/ 收紧为行首空白可容忍（防缩进贴入时范围延伸吞下一段）；grep 前滤整行注释
# （nginx -T 原样输出注释——"# access_log off;" 假 PASS 面；对齐 check-nginx-budget 非注释行锚定）。
# 外审收口（意见一 1.3(a)）：同一断言跑两次、语义不同都要留——nginx_assert=共享断言体；
# verify_nginx_static=静态配置预检（deploy_api 首步——配置缺失不扰动任何运行态即失败。原单挂
# cutover ⑥.5=dist 切换+pm2 重启之后，缺配=半部署失败态：新代码已上线+部署 exit 1+SWITCHED=1）；
# verify_nginx=运行态断言（⑥.5 原位保留——验证切换后 nginx 配置仍贴入）。
nginx_assert() {
  ssh -i "$KEY" "$SERVER" 'T=$(sudo nginx -T 2>/dev/null); f(){ echo "nginx 断言 FAIL: $1"; exit 1; }; echo "$T" | awk "/location \/collab/,/^[[:space:]]*}/" | grep -v "^[[:space:]]*#" | grep -q "access_log off" || f "/collab 段缺 access_log off（非注释行）"; echo "$T" | awk "/location = \/index.html/,/^[[:space:]]*}/" | grep -v "^[[:space:]]*#" | grep -q "no-cache" || f "index.html 段缺 no-cache（非注释行）"; echo "nginx 断言 OK: /collab access_log off + index.html no-cache"'
}
verify_nginx_static() {
  echo "=== 静态配置预检：nginx -T 两断言（/collab access_log off + index.html no-cache）——配置缺失在此失败，不扰动任何运行态 ==="
  nginx_assert
}
verify_nginx() {
  echo "=== ⑥.5 nginx 运行态断言（/collab access_log off + index.html no-cache——验证切换后配置仍贴入） ==="
  nginx_assert
}

# Y0c T31（RB1/Z9②）：三步序共享 ready 短轮询——⑤/rollback 的 api 重启后 ready 绿才起 worker
# （worker 早于 api ready 消费撞 503 烧 attempts——付费队列 attempts:1）。顺序是部署 UX；正确性
# 兜底=worker ready 门（T26 main-worker 轮询 /api/ready 上限 60s 超限 exit(1) 交 pm2 autorestart
# ——零成本退路，Z102①），本函数不承担正确性只缩短撞墙窗。
wait_api_ready() {   # $1=上下文标签
  ssh -i "$KEY" "$SERVER" 'CTX="'"$1"'"; i=0; body=""; while [ $i -lt 60 ]; do i=$((i+1)); body=$(curl -s http://127.0.0.1:3000/api/ready 2>/dev/null); if echo "$body" | grep -q "\"ready\":true"; then echo "$CTX: api ready 绿（${i}s）"; exit 0; fi; sleep 1; done; echo "$CTX: api ready 60s 未达（最后响应: $body）——不起 worker（Z9② 顺序门）；注意：api 已切目标代码而旧 worker 进程仍持内存旧模块在消费（混跑窗勿过夜——runbook §3.1 ⑤中断态）；排查后重新部署或 ./deploy.sh api --rollback"; exit 1'
}

# Y1a T7（E4 裁定 2026-10-20 后半）：生产侧 ffprobe/ffmpeg 8.1.x 同源对齐——worker probe（Y1b T7
# media-probe.poller）+media-process 消费 ffmpeg/ffprobe（缺省 PATH 查找；FFPROBE_PATH/FFMPEG_PATH
# env 可覆写）。二进制源=本仓 Release ffmpeg-pin-8.1（与 CI test/collab-core 两 job 同一资产+同
# sha256 内容锁——Ubuntu 24.04 apt 只有 ffmpeg 6.1.x）。**人工触发模式**：./deploy.sh ffprobe
# ——不进任何部署流（全量/api 均不含），幂等可重跑；worker 无需重启（每次 spawn 按 PATH 解析）。
install_ffprobe_pin() {
  echo "=== E4：服务器装同源 ffprobe/ffmpeg 8.1.x（自托管 Release→/usr/local/bin——人工触发，不随部署流） ==="
  ssh -i "$KEY" "$SERVER" 'set -e; f(){ echo "ffprobe pin FAIL: $1"; exit 1; }; command -v curl >/dev/null || f "服务器缺 curl"; curl -sfL -o /tmp/ffmpeg-81.tar.xz https://github.com/linklvx/flowweb/releases/download/ffmpeg-pin-8.1/ffmpeg-n8.1-linux64-gpl-8.1.tar.xz || f "下载失败（Release 资产 URL/sha 见 .github/workflows/ci.yml test job 注释）"; echo "e3ae56bf0e735159fb7aa522a01d347e9d842219cd3bbe751e09f6f6be26079e  /tmp/ffmpeg-81.tar.xz" | sha256sum -c - || f "sha256 不匹配（重 pin 后未同步 deploy.sh——以 ci.yml 同步更新）"; tar -xJf /tmp/ffmpeg-81.tar.xz -C /tmp; sudo install -m 0755 /tmp/ffmpeg-n8.1-latest-linux64-gpl-8.1/bin/ffprobe /usr/local/bin/ffprobe; sudo install -m 0755 /tmp/ffmpeg-n8.1-latest-linux64-gpl-8.1/bin/ffmpeg /usr/local/bin/ffmpeg; ffprobe -version | head -1; ffprobe -version | head -1 | grep -Eq "^ffprobe version n?8\.1\." || f "版本漂移（非 8.1.x 线）"; echo "ffprobe pin OK: $(command -v ffprobe)"'
}

cutover_api() {
  echo "=== ⓪前置（Node≥18 fetch+Node≥22 WebSocket 双门——deploy-guard 用 fetch；collab-smoke 的 provider 用原生 WebSocket（Node 20 无——Y0a-4 实测冒烟挂 WebSocket is not defined 后服务器已升 22） ==="
  ssh -i "$KEY" "$SERVER" 'node -e "process.exit(typeof fetch===\"function\"?0:1)" && node -e "process.exit(typeof WebSocket===\"function\"?0:1)" || { echo "服务器 Node 不满足（需 ≥18 fetch/≥22 WebSocket）——runbook §0 前置条件"; exit 1; }'

  echo "=== ①部署拒重启三步（guard 写 .deploy-guard-state.json——epoch 经状态文件交接+全退出路径含 degraded+放行点基线收口） ==="
  ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR && GIT_SHA=$GIT_SHA node scripts/deploy-guard.mjs $([[ $FORCE_RESTART == 1 ]] && echo --force) $([[ $ALLOW_LEGACY == 1 ]] && echo --allow-legacy)"

  echo "=== ②迁移前备份（D6：migrate=链上唯一不可逆操作。pg_dump 走 libpq——DSN 去引号+剥 Prisma 参数；保留 5 份） ==="
  ssh -i "$KEY" "$SERVER" 'DSN=$(grep -m1 "^DATABASE_URL=" '"$REMOTE_DIR"'/apps/api/.env | cut -d= -f2- | tr -d "\"" | sed "s/?.*$//"); mkdir -p ~/backups && pg_dump -Fc "$DSN" -f ~/backups/pre-migrate-$(date +%Y%m%d%H%M%S).dump && ls -t ~/backups/pre-migrate-*.dump | tail -n +6 | xargs -r rm'

  echo "=== ③additive+immutability 双检+迁移（drain 只冻结 collab 写路径，HTTP 面继续打库——安全性由 additive 锚承担非由顺序承担；T12-0b 服务器档：迁移树 tamper 在 migrate 前红——单进 verify 本地载体可被 --skip-preflight 绕过） ==="
  ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR && node scripts/check-migration-immutability.mjs && node scripts/check-migration-additive.mjs && cd apps/api && npx prisma migrate deploy"

  echo "=== ③.5 spool 账本条件迁移（P47——guard 后/切换前秒级窗口；目标=树外 flowweb-data；幂等可重跑；Z9④/RB3 fail-closed——pid 空/多值/非数或 readlink 失败⇒显式日志+exit 1 未定义态不放行） ==="
  # 首装分流（2026-11-30 新机首装实证）：pm2 jlist 无 flowweb-api ⇒ 本机从无旧进程 ⇒ 无旧 spool 可迁
  # （旧 spool 目录由旧进程 cwd 推导，无进程即无从推导）——按 runbook :169「首装仅建新目录」预期放行。
  # app 存在而 pid 空/多值/非数/readlink 失败 ⇒ 维持 Z9④ fail-closed（该档=未定义态，不得放行）。
  ssh -i "$KEY" "$SERVER" 'f(){ echo "spool 迁移 FAIL（Z9④ fail-closed）: $1"; exit 1; }; NEW_DIR=/home/ubuntu/flowweb-data/collab-spool; HAS_APP=$(pm2 jlist 2>/dev/null | node -e "let d=\"\";process.stdin.on(\"data\",c=>d+=c).on(\"end\",()=>{try{const a=JSON.parse(d);process.stdout.write(a.some(p=>p&&p.name===\"flowweb-api\")?\"1\":\"0\")}catch(e){process.stdout.write(\"err\")}})"); case "$HAS_APP" in 0) echo "pm2 无 flowweb-api（首装——本机无旧进程，旧 spool 目录无从推导）——无需迁移（仅建新目录）"; mkdir -p "$NEW_DIR"; exit 0;; err) f "pm2 jlist 解析失败（未定义态不放行）";; esac; API_PID=$(pm2 pid flowweb-api); case "$API_PID" in ""|*[!0-9]*) f "pm2 pid flowweb-api=[$API_PID]（空/多值/非数——多 app 下 pid 解析未定义态不放行）";; esac; API_CWD=$(sudo readlink "/proc/$API_PID/cwd") || f "/proc/$API_PID/cwd readlink 失败（api 进程在线？）"; OLD_DIR="$API_CWD/.data/collab-spool"; if [ "$OLD_DIR" = "$NEW_DIR" ]; then echo "旧目录=新目录（$NEW_DIR）——无需迁移"; exit 0; fi; if [ ! -d "$OLD_DIR" ]; then echo "旧目录 $OLD_DIR 不存在（Y0a-4 迁移完成后稳态——§0.6 偏离 42 显式日志非静默）——无需迁移（仅建新目录）"; mkdir -p "$NEW_DIR"; exit 0; fi; OLD_N=$(find "$OLD_DIR" -type f | wc -l); if [ "$OLD_N" = 0 ]; then echo "旧目录 $OLD_DIR 存在但空——无需迁移（仅建新目录）"; mkdir -p "$NEW_DIR"; exit 0; fi; echo "迁移 $OLD_DIR → $NEW_DIR（$OLD_N 个文件）"; (command -v rsync >/dev/null && rsync -a "$OLD_DIR"/ "$NEW_DIR"/) || cp -a "$OLD_DIR"/. "$NEW_DIR"/; NEW_N=$(find "$NEW_DIR" -type f | wc -l); echo "迁移后：old=$OLD_N new=$NEW_N"; [ "$OLD_N" -le "$NEW_N" ] || f "计数不等（old=$OLD_N new=$NEW_N）——中止部署（人工核对）"'

  echo "=== ④dist 原子切换（guard 拒→dist 未动=旧构建继续跑；全链 && 禁 ; 吞错+test -f+sha256 先验后换〔P49②〕+shared 同窗切换〔P49③〕+删 SWITCH_BEGUN 失败复位〔C6〕） ==="
  SWITCH_BEGUN=1
  ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR/apps/api && test -f dist.next/main.js && echo '$MAIN_SHA  dist.next/main.js' | sha256sum -c - && rm -rf dist.prev && { [ ! -d dist ] || mv dist dist.prev; } && mv dist.next dist && test -f dist/main.js" \
    && ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR/packages/shared && rm -rf dist.prev && { [ ! -d dist ] || mv dist dist.prev; } && mv dist.next dist" \
    && SWITCHED=1 || { echo "切换失败——dist 可能已 mv 走/半切换：**勿重启 pm2**，跑 ./deploy.sh api --rollback 或人工补 mv dist.next dist"; exit 1; }

  echo "=== ⑤重启（RB1 三步序 Z9②：api 先起→ready 绿→worker→pm2 save；GIT_COMMIT_HASH 从产物派生〔P46——rollback 后自动说实话〕，pm2 8 剔除 GIT_* env——溯源以 build-info.json 产物口径为准〔runbook §3.3〕；P10 探针=--only 与 env 块注入组合语义部署演练实证〔runbook §1.1〕） ==="
  ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR && export GIT_COMMIT_HASH=\$(node -e \"console.log(require('./apps/api/dist/build-info.json').git)\") && pm2 startOrReload ecosystem.config.cjs --only flowweb-api --update-env"
  wait_api_ready "⑤三步序"
  ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR && pm2 startOrReload ecosystem.config.cjs --only flowweb-worker --update-env && pm2 save"

  echo "=== ⑥post-deploy：ready 轮询（读 body 非 -f 状态码）+上传面三件+3001 监听+post 段+冒烟+NODE_ENV 姿态 ==="
  ssh -i "$KEY" "$SERVER" 'i=0; ok=""; body=""; while [ $i -lt 60 ]; do i=$((i+1)); body=$(curl -s http://127.0.0.1:3000/api/ready 2>/dev/null); if echo "$body" | grep -q "\"ready\":true"; then ok=1; break; fi; sleep 1; done; if [ -z "$ok" ]; then echo "ready 60s 未达（最后响应: $body）"; exit 1; fi; echo "ready barrier after ${i}s（RTO 见 guard post JSON elapsedMs）"'
  ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR && test -f ecosystem.config.cjs && test -d scripts && test -d apps/api/scripts || { echo '上传面三件缺失（ecosystem/scripts/apps-api-scripts）'; exit 1; }"
  ssh -i "$KEY" "$SERVER" 'node -e "require(\"net\").connect(3001,\"127.0.0.1\").on(\"connect\",()=>{console.log(\"3001 listening\");process.exit(0)}).on(\"error\",()=>{console.error(\"3001 未监听\");process.exit(1)})"'
  # T31/RB2（Z9③）：双进程端口归属+cwd 一致——worker 无 HTTP 面，readiness=pm2 status+本断言+冒烟。
  # 判据：3000/3001 listener pid=api 进程 ∧ 3002=worker 进程 ∧ worker pid 名下无 3000/3001（Z98 零面）
  # ∧ 两 app /proc/<pid>/cwd 等值（双进程同部署树——spool/prisma 相对路径面）。
  # 3002 有界等待：pm2 online≠引导完成（main-worker=ready 门→createApplicationContext→listen 3002，
  # 2 核机秒~十秒级）——先等监听再归属断言，60s 未达 fail-closed（崩溃循环面交 pm2 logs 诊断）。
  echo "=== ⑥.b 双进程端口归属+cwd 一致断言（RB2/Z9③：3000/3001→api ∧ 3002→worker ∧ worker 名下无 3000/3001） ==="
  ssh -i "$KEY" "$SERVER" 'f(){ echo "双进程归属断言 FAIL: $1"; exit 1; }; command -v ss >/dev/null || f "ss 缺失（iproute2）——断言形态不满足（降级形态须人工裁决，禁静默跳过）"; API_PID=$(pm2 pid flowweb-api); WORKER_PID=$(pm2 pid flowweb-worker); case "$API_PID" in ""|*[!0-9]*) f "api pid=[$API_PID]（空/多值/非数）";; esac; case "$WORKER_PID" in ""|*[!0-9]*) f "worker pid=[$WORKER_PID]（空/多值/非数——worker 未起？）";; esac; W=0; while ! ss -tln | grep -q ":3002 "; do W=$((W+1)); [ "$W" -ge 60 ] && f "3002 60s 未监听（worker 引导未完成/崩溃循环——pm2 logs flowweb-worker）"; sleep 1; done; [ "$W" -gt 0 ] && echo "3002 监听等待 ${W}s"; SS=$(ss -tlnp 2>/dev/null); for P in 3000 3001; do echo "$SS" | grep ":$P " | grep -q "pid=$API_PID," || f "$P listener pid ≠ api($API_PID)：[$(echo "$SS" | grep ":$P ")]"; done; echo "$SS" | grep ":3002 " | grep -q "pid=$WORKER_PID," || f "3002 listener pid ≠ worker($WORKER_PID)：[$(echo "$SS" | grep ":3002 ")]"; echo "$SS" | grep "pid=$WORKER_PID," | grep -qE ":(3000|3001) " && f "worker($WORKER_PID) 监听 3000/3001（Z98：worker 零 HTTP/WS 面）"; API_CWD=$(sudo readlink "/proc/$API_PID/cwd") || f "api cwd readlink 失败"; WORKER_CWD=$(sudo readlink "/proc/$WORKER_PID/cwd") || f "worker cwd readlink 失败"; [ "$API_CWD" = "$WORKER_CWD" ] || f "cwd 不一致：api=$API_CWD worker=$WORKER_CWD（双进程必须同部署树）"; echo "双进程归属断言 OK：3000/3001→api($API_PID) 3002→worker($WORKER_PID) cwd=$API_CWD"'
  ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR && GIT_SHA=$GIT_SHA node scripts/deploy-guard.mjs --post-restart"
  verify_nginx
  if [[ $SKIP_SMOKE == 1 ]]; then
    echo "=== 冒烟已跳过（--skip-smoke）——本次部署不构成完整判据 ==="
  else
    ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR && pnpm --filter @flowweb/api exec node scripts/collab-smoke.mjs"
  fi
  # Y0b-5 T17：exec-smoke 资金链冒烟（默认跑；独立显式档 --skip-exec-smoke——与 --skip-smoke 正交：
  # collab-smoke 验 WS 协作链，本脚本验 执行→claim→reserve→外呼→settle/refund 台账全链）
  if [[ $SKIP_EXEC_SMOKE == 1 ]]; then
    echo "=== 资金链冒烟已跳过（--skip-exec-smoke）——本次部署不构成完整判据 ==="
  else
    ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR && pnpm --filter @flowweb/api exec node scripts/exec-smoke.mjs"
  fi
  ssh -i "$KEY" "$SERVER" 'grep -q "^NODE_ENV=.\+" '"$REMOTE_DIR"'/apps/api/.env || echo "WARNING: 服务器 NODE_ENV 未设/空——语义不一致，Y0.5/E58 审计"'
}

# rollback_api（P37 快回滚：dist.prev 翻回+重启——30 秒；分派层跳过 preflight）+post 段带 GIT_SHA
# （P39 同 SHA 复用基线）；GIT_COMMIT_HASH 从 dist.prev 的 build-info 派生（P46；早于 P46 的构建缺失时 unknown 兜底）。
rollback_api() {
  echo "=== 快回滚（P37：dist.prev 翻回+重启——30 秒；分派层跳过 preflight）+post 段带 GIT_SHA（P39 同 SHA 复用基线）；GIT_COMMIT_HASH 从 dist.prev 的 build-info 派生（P46） ==="
  ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR/apps/api && [ -d dist.prev ] || { echo '无 dist.prev——回滚走 git revert+重新部署'; exit 1; } && rm -rf dist.next && mv dist dist.next && mv dist.prev dist && test -f dist/main.js"
  # RB1 同法：回滚也三步序（双 app 一致——worker 早于 api ready 消费撞 503 烧 attempts，回滚窗不例外）
  ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR && export GIT_COMMIT_HASH=\$(node -e \"console.log(require('./apps/api/dist/build-info.json').git)\" 2>/dev/null || echo unknown) && pm2 startOrReload ecosystem.config.cjs --only flowweb-api --update-env"
  wait_api_ready "回滚三步序"
  ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR && pm2 startOrReload ecosystem.config.cjs --only flowweb-worker --update-env && pm2 save"
  ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR && GIT_SHA=$GIT_SHA node scripts/deploy-guard.mjs --post-restart"
  echo "=== 回滚完成（上一代 dist 已上线，pm2_env.GIT_COMMIT_HASH=上一代构建 SHA）——回滚不构成判据；修复后正式部署仍需完整链 ==="
}

# P48：provision_tarball=原 full tar 铺底段改造（清单含 ecosystem.config.cjs；exclude 补三标记文件——
# 被上传=服务器"看起来像已预检"语义污染）；install/generate/migrate 不在此（唯一所有者=deploy_api/cutover）。
provision_tarball() {
  echo "=== 铺底：上传源码树（服务器只作部署树，不构建——零构建锚） ==="
  tar czf - \
    --exclude='node_modules' --exclude='dist' --exclude='.turbo' \
    --exclude='backups' --exclude='.data' --exclude='.worktrees' \
    --exclude='.claude' --exclude='.git' --exclude='.env' \
    --exclude='.deploy-guard-state.json' --exclude='.preflight-*.ok' --exclude='.installed-lock-sha' \
    apps/ packages/ scripts/ patches/ ecosystem.config.cjs package.json pnpm-workspace.yaml pnpm-lock.yaml \
    turbo.json tsconfig.base.json .eslintrc.base.json .gitignore \
    | ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR && tar xzf -"
}

deploy_web() {
  echo "=== 本地构建前端（子 shell——cd 不污染后续相对路径；version.json 与 api build-info 同构〔P46〕；GIT_COMMIT_HASH 注入 __CLIENT_BUILD__〔Y0b-3 T5/M-9——collab cb 审计参数〕） ==="
  ( cd "$(dirname "$0")/apps/web" && rm -rf dist && GIT_COMMIT_HASH="$GIT_SHA" npx vite build && printf '{"git":"%s","builtAt":"%s"}\n' "$GIT_SHA" "$(date -u +%FT%TZ)" > dist/version.json )

  echo "=== 上传+原子切换（dist.next→mv——对齐 api 侧形态；dist.prev 保留一代） ==="
  tar czf - -C apps/web/dist . | ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR/apps/web && rm -rf dist.next && mkdir -p dist.next && cd dist.next && tar xzf - && cd .. && rm -rf dist.prev && { [ ! -d dist ] || mv dist dist.prev; } && mv dist.next dist"

  echo "=== 完成（后端无需重启；version.json 可验：curl -s https://www.flow123.com/version.json） ==="
}

# Y7：事故恢复专用发布物对齐——只换 api/shared 产物与清单文件、条件 install + generate，不 migrate、不 pm2、不 systemctl、
# 不 tar scripts/、不上传 ecosystem.config.cjs、不调 deploy_web（它从脚本所在仓构建）。
# 产物源=--bits-src（git worktree 绝对路径；缺省=脚本所在仓）。deploy.sh:16 的 cd 决定了：
# 检出旧修订跑 ./deploy.sh 跑的是旧脚本（没有本旗标），绝对路径跑新脚本又会 cd 回新仓——旧产物只放 worktree。
# 与 deploy_api 的差别：上传段只写 .next，四个目录在一个 set -e 远程脚本里按正向三步一次性换；
# 换完再换五个清单文件（先 cp 成 .prev），再原样接 deploy_api 的 .installed-lock-sha 条件 install。
# 换目录三步与 deploy_web 同形，用分号配 set -e；§8.1 的 rm -rf X.next / mv X.prev X 是回滚形态，不在此处。
deploy_api_bits_only() {
  [[ -n "$MIGRATION_HEAD" ]] || { echo "--bits-only 需要 --migration-head <name>"; exit 1; }
  local BITS_SRC="${BITS_SRC:-$(pwd)}"
  [[ "$BITS_SRC" == /* ]] || { echo "--bits-src 必须是绝对路径（当前 '${BITS_SRC}'）——退出"; exit 1; }
  [[ -d "$BITS_SRC/apps/api/prisma/migrations" ]] || { echo "--bits-src $BITS_SRC 不是本仓检出（缺 apps/api/prisma/migrations）——退出"; exit 1; }
  git -C "$BITS_SRC" rev-parse --short HEAD >/dev/null 2>&1 || { echo "--bits-src $BITS_SRC 不是 git 检出——退出"; exit 1; }
  # 叶子比对在本地、任何 ssh 之前（假叶子用例靠这一条保持不触网）。
  local LOCAL_HEAD
  LOCAL_HEAD=$(ls -1 "$BITS_SRC/apps/api/prisma/migrations" | grep -v '^migration_lock' | sort | tr -d '\r' | sed '/^$/d' | tail -1)
  [[ "$LOCAL_HEAD" == "$MIGRATION_HEAD" ]] || { echo "本地迁移末项 $LOCAL_HEAD ≠ --migration-head $MIGRATION_HEAD——什么都不上传"; exit 1; }
  # 先确认 unit inactive（只读）。
  local STATE
  STATE=$(ssh -i "$KEY" "$SERVER" "systemctl show -p ActiveState --value flowweb-pm2")
  [[ "$STATE" == "inactive" ]] || { echo "flowweb-pm2 ActiveState=$STATE（要求 inactive）——不上传"; exit 1; }
  # 集合比对打在服务器上的恢复库——deploy.sh 在操作者机器上跑（本机 Windows 无 sudo -u postgres），
  # 本机裸调读错库。远端 CRLF/空行先剥掉再比。
  local RESTORED LOCAL_SET
  RESTORED=$(ssh -i "$KEY" "$SERVER" "sudo -u postgres psql -d flowweb -p 5432 -tAc \"SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name;\"" | tr -d '\r' | sed '/^$/d')
  LOCAL_SET=$(ls -1 "$BITS_SRC/apps/api/prisma/migrations" | grep -v '^migration_lock' | sort | tr -d '\r' | sed '/^$/d')
  [[ "$RESTORED" == "$LOCAL_SET" ]] || { echo "迁移集合不等（恢复库 vs $BITS_SRC）——什么都不上传"; exit 1; }
  echo "=== bits-only：磁盘水位前置（与 deploy_api 同判据） ==="
  USED=$(ssh -i "$KEY" "$SERVER" "df --output=pcent / | tail -1 | tr -dc '0-9'")
  [[ "$USED" =~ ^[0-9]+$ ]] || { echo "磁盘水位探测失败（USED='${USED}'）——fail-closed，什么都不上传"; exit 1; }
  [[ "$USED" -le 85 ]] || { echo "服务器磁盘 ${USED}%>85%——先清理，什么都不上传"; exit 1; }
  echo "=== bits-only：本地构建（在 $BITS_SRC 内——零服务器构建；web 同批构建，新鲜 worktree 没有现成 dist） ==="
  ( cd "$BITS_SRC" && node -e "require('node:fs').rmSync('apps/api/dist',{recursive:true,force:true});require('node:fs').rmSync('packages/shared/dist',{recursive:true,force:true})" \
    && pnpm --filter @flowweb/shared build && pnpm --filter @flowweb/api build )
  node scripts/check-no-testutils-in-dist.mjs --require-dist "$BITS_SRC/apps/api/dist"
  printf '{"git":"%s","builtAt":"%s"}\n' "$(git -C "$BITS_SRC" rev-parse --short HEAD)" "$(date -u +%FT%TZ)" > "$BITS_SRC/apps/api/dist/build-info.json"
  ( cd "$BITS_SRC/apps/web" && rm -rf dist && GIT_COMMIT_HASH="$(git -C "$BITS_SRC" rev-parse --short HEAD)" npx vite build && printf '{"git":"%s","builtAt":"%s"}\n' "$(git -C "$BITS_SRC" rev-parse --short HEAD)" "$(date -u +%FT%TZ)" > dist/version.json )
  echo "=== bits-only：上传 .next（dist/shared dist/prisma/src——全部取自 $BITS_SRC） ==="
  tar czf - -C "$BITS_SRC/apps/api/dist" . | ssh -i "$KEY" "$SERVER" "rm -rf $REMOTE_DIR/apps/api/dist.next && mkdir -p $REMOTE_DIR/apps/api/dist.next && cd $REMOTE_DIR/apps/api/dist.next && tar xzf -"
  tar czf - -C "$BITS_SRC/packages/shared/dist" . | ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR/packages/shared && rm -rf dist.next && mkdir -p dist.next && cd dist.next && tar xzf -"
  tar czf - -C "$BITS_SRC/apps/api/prisma" . | ssh -i "$KEY" "$SERVER" "rm -rf $REMOTE_DIR/apps/api/prisma.next && mkdir -p $REMOTE_DIR/apps/api/prisma.next && cd $REMOTE_DIR/apps/api/prisma.next && tar xzf -"
  tar czf - -C "$BITS_SRC/apps/api/src" . | ssh -i "$KEY" "$SERVER" "rm -rf $REMOTE_DIR/apps/api/src.next && mkdir -p $REMOTE_DIR/apps/api/src.next && cd $REMOTE_DIR/apps/api/src.next && tar xzf -"
  echo "=== bits-only：一次性换四个目录（同一个 set -e 远程脚本；中途非 0 即停，unit 保持 inactive） ==="
  # I1：进入换目录前记账——trap 对 bits-only 走专用分支，但仍要能区分「一个目录都没动」与「已部分换上」。
  SWITCH_BEGUN=1
  # 正向三步（与前端部署函数同形——本函数不调用它）：保留一份 .prev，绝不删 .next、绝不把 .prev 搬回。
  ssh -i "$KEY" "$SERVER" "set -e; cd $REMOTE_DIR/apps/api; rm -rf dist.prev; [ ! -d dist ] || mv dist dist.prev; mv dist.next dist; rm -rf prisma.prev; [ ! -d prisma ] || mv prisma prisma.prev; mv prisma.next prisma; rm -rf src.prev; [ ! -d src ] || mv src src.prev; mv src.next src; cd $REMOTE_DIR/packages/shared; rm -rf dist.prev; [ ! -d dist ] || mv dist dist.prev; mv dist.next dist"
  echo "=== bits-only：五个清单文件先 cp 成 .prev 再覆盖（条件 install 比对的 pnpm-lock.yaml 在服务器上） ==="
  ssh -i "$KEY" "$SERVER" "set -e; cd $REMOTE_DIR; for f in package.json apps/api/package.json apps/web/package.json packages/shared/package.json pnpm-lock.yaml; do [ ! -f \"\$f\" ] || cp -p \"\$f\" \"\$f.prev\"; done"
  scp -i "$KEY" "$BITS_SRC/package.json" "$BITS_SRC/pnpm-lock.yaml" "$SERVER:$REMOTE_DIR/"
  scp -i "$KEY" "$BITS_SRC/apps/api/package.json" "$SERVER:$REMOTE_DIR/apps/api/package.json"
  scp -i "$KEY" "$BITS_SRC/apps/web/package.json" "$SERVER:$REMOTE_DIR/apps/web/package.json"
  scp -i "$KEY" "$BITS_SRC/packages/shared/package.json" "$SERVER:$REMOTE_DIR/packages/shared/package.json"
  echo "=== bits-only：原样接 deploy_api 的条件 install + generate（两分支各带 generate，不另加） ==="
  LOCK_LOCAL=$(sha256sum "$BITS_SRC/pnpm-lock.yaml" | cut -d' ' -f1)
  LOCK_DONE=$(ssh -i "$KEY" "$SERVER" "cat $REMOTE_DIR/.installed-lock-sha 2>/dev/null || true" | tr -d '\r')
  if [[ -n "$LOCK_DONE" && "$LOCK_LOCAL" == "$LOCK_DONE" ]]; then
    echo "lockfile 未变（.installed-lock-sha 命中）——跳过 pnpm install"
    ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR/apps/api && npx prisma generate"
  else
    # C1：install 的 ssh 后接显式 || { ...; exit 1; }——&& 链的非末位命令失败不触发 set -e（假绿：四目录已换、依赖没装）。
    ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR && pnpm install --frozen-lockfile && cd apps/api && npx prisma generate && test -x node_modules/.bin/prisma || { echo 'devDependency prisma 缺失——install 裁掉了部署链 load-bearing 的 CLI（A3 行为断言）'; exit 1; }" \
      || { echo "install/generate 失败——unit 保持停止，restore.lock 保持不删"; exit 1; }
    ssh -i "$KEY" "$SERVER" "sha256sum $REMOTE_DIR/pnpm-lock.yaml | cut -d' ' -f1 > $REMOTE_DIR/.installed-lock-sha"
  fi
  echo "=== bits-only：web 解包与换上分两次 set -e ssh（不调前端部署函数——它从脚本所在仓构建；不重启 API） ==="
  # tar 失败后 && 链停住、分号后面的换目录照样执行——两次 ssh 之间没有这条路径。
  tar czf - -C "$BITS_SRC/apps/web/dist" . | ssh -i "$KEY" "$SERVER" "set -e; cd $REMOTE_DIR/apps/web && rm -rf dist.next && mkdir -p dist.next && cd dist.next && tar xzf -"
  ssh -i "$KEY" "$SERVER" "set -e; cd $REMOTE_DIR/apps/web && rm -rf dist.prev; [ ! -d dist ] || mv dist dist.prev; mv dist.next dist"
  SWITCHED=1
  echo "=== bits-only：install 后只读复查集合（仍不等退出 1——unit 保持停止、锁不删） ==="
  RESTORED2=$(ssh -i "$KEY" "$SERVER" "sudo -u postgres psql -d flowweb -p 5432 -tAc \"SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY migration_name;\"" | tr -d '\r' | sed '/^$/d')
  [[ "$RESTORED2" == "$LOCAL_SET" ]] || { echo "install 后集合比对失败——unit 保持停止，restore.lock 保持不删"; exit 1; }
  echo "=== bits-only 完成（unit 仍为 inactive；不 migrate、不 pm2、不 systemctl、未动 scripts/ 与 pm2 生态配置） ==="
}

deploy_api() {
  if [[ $ROLLBACK == 1 ]]; then rollback_api; return; fi
  verify_nginx_static   # 外审收口（意见一 1.3(a)）：静态预检挂首步——构建/上传/guard/migrate/切换之前，nginx 配置缺失零运行态扰动即失败
  echo "=== 磁盘水位前置（pg_dump 与 dist tar 需空间——>85% 拒；USED 空串/非数 fail-closed） ==="
  USED=$(ssh -i "$KEY" "$SERVER" "df --output=pcent / | tail -1 | tr -dc '0-9'")
  [[ "$USED" =~ ^[0-9]+$ ]] || { echo "磁盘水位探测失败（USED='${USED}'）——fail-closed 拒部署"; exit 1; }
  [[ "$USED" -le 85 ]] || { echo "服务器磁盘 ${USED}%>85%——先清理再部署（pg_dump/dist tar 可能半途失败）"; exit 1; }

  echo "=== 本地构建（构建前清 dist——nest-cli 无 deleteOutDir，不清=旧 .js 残留随 tar 上传=幽灵代码搬层） ==="
  node -e "require('node:fs').rmSync('apps/api/dist',{recursive:true,force:true});require('node:fs').rmSync('packages/shared/dist',{recursive:true,force:true})"
  pnpm --filter @flowweb/shared build && pnpm --filter @flowweb/api build
  node scripts/check-no-testutils-in-dist.mjs   # J7：检查对象=即将上传的 dist（verify 链里那次的产物已被 rmSync 丢弃）
  test ! -e apps/api/dist/tsconfig.drill.tsbuildinfo && test ! -d apps/api/dist/scripts || { echo "dist 新鲜度锚红：drill 产物残留（rmSync 未生效或构建混入）"; exit 1; }
  printf '{"git":"%s","builtAt":"%s"}\n' "$GIT_SHA" "$(date -u +%FT%TZ)" > apps/api/dist/build-info.json   # P46：溯源随产物
  MAIN_SHA=$(sha256sum apps/api/dist/main.js | cut -d' ' -f1)   # P44②：cutover ④ 远端等值断言用（先验后换）

  echo "=== 上传（dist.next+prisma/scripts×2/ecosystem/manifests+src；shared dist 解 dist.next 不先 rm 远端〔P49③〕；prisma 段先清后传〔T12-0a〕） ==="
  # src 恢复上传（Y0b-1 重建流程实测盲区）：ssh seed 是 REBUILD_DB 部署时序的人工步骤（runbook），
  # seed.ts 经 tsx 直跑且 import ../src/*（auth/credit-ledger/platform-team）——src 缺位则远端 seed 必炸
  # （本地有 src 测不出）。零构建锚不受影响：服务器仍不构建、运行仍只读 dist——src 仅作 seed 运行原料。
  scp -i "$KEY" ecosystem.config.cjs "$SERVER:$REMOTE_DIR/"
  tar czf - -C apps/api/dist . | ssh -i "$KEY" "$SERVER" "rm -rf $REMOTE_DIR/apps/api/dist.next && mkdir -p $REMOTE_DIR/apps/api/dist.next && cd $REMOTE_DIR/apps/api/dist.next && tar xzf -"
  tar czf - -C apps/api/src . | ssh -i "$KEY" "$SERVER" "rm -rf $REMOTE_DIR/apps/api/src.next && mkdir -p $REMOTE_DIR/apps/api/src.next && cd $REMOTE_DIR/apps/api/src.next && tar xzf - && cd $REMOTE_DIR/apps/api && rm -rf src && mv src.next src"
  scp -i "$KEY" apps/api/package.json "$SERVER:$REMOTE_DIR/apps/api/package.json"
  scp -i "$KEY" apps/web/package.json "$SERVER:$REMOTE_DIR/apps/web/package.json"
  scp -i "$KEY" packages/shared/package.json "$SERVER:$REMOTE_DIR/packages/shared/package.json"
  scp -i "$KEY" pnpm-lock.yaml package.json "$SERVER:$REMOTE_DIR/"
  tar czf - -C packages/shared/dist . | ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR/packages/shared && rm -rf dist.next && mkdir dist.next && cd dist.next && tar xzf -"
  # prisma 段先清后传（Y0b-5 T12-0a 根修）：tar 解包无删除语义——不清理则仓内已删目录（squash 形态）在远端
  # 永久残留，字典序先跑必炸（runbook:96 实录 44 目录残留）。清理由无条件 tar 前置承担（原 REBUILD_DB 专属
  # 清理段已收编于此——先清后传对一切 api 部署成立）；残留断言后置=post-restart 集合断言的近端防线。
  tar czf - -C apps/api/prisma . | ssh -i "$KEY" "$SERVER" "mkdir -p $REMOTE_DIR/apps/api/prisma && cd $REMOTE_DIR/apps/api/prisma && mkdir -p migrations && rm -rf migrations/* && [ -z \"\$(ls migrations 2>/dev/null)\" ] || { echo 'prisma tar 前清理后仍有残留'; exit 1; } && tar xzf -"
  tar czf - -C scripts . | ssh -i "$KEY" "$SERVER" "mkdir -p $REMOTE_DIR/scripts && cd $REMOTE_DIR/scripts && tar xzf -"
  tar czf - -C apps/api/scripts . | ssh -i "$KEY" "$SERVER" "mkdir -p $REMOTE_DIR/apps/api/scripts && cd $REMOTE_DIR/apps/api/scripts && tar xzf -"

  echo "=== 服务器：generate+标记文件条件 install（比较对象=.installed-lock-sha；默认 install 装 prod+dev——prisma CLI 是 devDep 却被部署链 load-bearing，行为断言承载） ==="
  LOCK_LOCAL=$(sha256sum pnpm-lock.yaml | cut -d' ' -f1)
  LOCK_DONE=$(ssh -i "$KEY" "$SERVER" "cat $REMOTE_DIR/.installed-lock-sha 2>/dev/null || true")
  if [[ -n "$LOCK_DONE" && "$LOCK_LOCAL" == "$LOCK_DONE" ]]; then
    echo "lockfile 未变（.installed-lock-sha 命中）——跳过 pnpm install"
    ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR/apps/api && npx prisma generate"
  else
    ssh -i "$KEY" "$SERVER" "cd $REMOTE_DIR && pnpm install --frozen-lockfile && cd apps/api && npx prisma generate && test -x node_modules/.bin/prisma || { echo 'devDependency prisma 缺失——install 裁掉了部署链 load-bearing 的 CLI（A3 行为断言）'; exit 1; }" \
      && ssh -i "$KEY" "$SERVER" "sha256sum $REMOTE_DIR/pnpm-lock.yaml | cut -d' ' -f1 > $REMOTE_DIR/.installed-lock-sha"
  fi

  cutover_api
}

# P48：三行顺次——每行独立语句=errexit 逐条生效（B28：fn1 && fn2; 非末位失败被吞+未定义函数被 AND-OR 吞）
deploy_full() {   # 首次铺底专用：tar 铺底 → web → api（install/generate/migrate 由 deploy_api→cutover 单点负责）
  provision_tarball
  deploy_web
  deploy_api
}

case "$MODE" in
  full) [[ $ROLLBACK == 1 ]] && { echo "--rollback 仅支持 api 模式（web 无回滚点/full=铺底）"; exit 1; }; preflight; deploy_full ;;
  web)  deploy_web ;;
  api)  if [[ $BITS_ONLY == 1 ]]; then deploy_api_bits_only; exit 0; fi; if [[ $ROLLBACK == 1 ]]; then echo "=== 快回滚：跳过 preflight/verify/int（事故路径——runbook §5） ==="; deploy_api; else preflight; deploy_api; fi ;;
  ffprobe) [[ $# -gt 1 ]] && { echo "ffprobe 模式无附加旗标（E4 人工触发——不进部署流）"; exit 1; }; install_ffprobe_pin ;;
  *)
    echo "用法: ./deploy.sh [full|web|api|ffprobe] [--force-restart|--allow-legacy|--skip-smoke|--skip-exec-smoke|--skip-preflight|--rollback|--rebuild-db|--bits-only|--migration-head <name>|--bits-src <绝对路径>]"
    exit 1
    ;;
esac

echo ""
echo "=== 部署完成 === https://www.flow123.com"
