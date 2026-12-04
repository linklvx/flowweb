<!-- doc-status: canonical | anchors: - | superseded_by: - | verified_at: 2026-10-06 | verified_at_commit: 122cdf81 -->
# 技术债务台账

> 用途：集中登记 P2 及以下技术债，供下次集中修复时挑选任务。
> 约定：每项含【来源】【现状核查日期】【修复方向】；完成一项移入文末「已清账」并注明 commit。
> 新债发现时随手追加，修复前先核查现状（文件/行为可能已变化）。

最近核查：2026-10-06

## 前端（apps/web）

### TD-8 软删 Media 行的 MinIO 对象回收

- **来源**：canvas-create-unify-fix spec 明示「不会自愈」；TD-11 修复前已删节点泄漏的 MinIO 文件；localStorage 脏数据部分已随 3c 基线重构清账（v2 版本化快照 + 旧 key 一次性清扫）
- **现状**：无生产用户；TD-15 方案 B 落地后画布侧不再产生孤儿，唯一孤儿来源 = 库内软删（deletedAt）行的 MinIO 对象
- **处置**：上线前评估（D2 裁定维持）；届时按下述 checklist 逐项回答后再定方案
- **评估 checklist**（上线前逐项回答）：
  1. **引用安全（阻塞项）**：`getMediaUrl` / 画布渲染 / 历史记录查询是否过滤 `deletedAt`？软删行的 fileId 是否仍可能被画布节点引用？若不过滤，物理清扫会直接弄坏画布上的图
  2. **N 值**：软删后多少天物理回收？需产品输入（建议 30 天起步）
  3. **DB 行处理**：物理删 MinIO 对象后，Media 行是硬删还是保留为悬空标记？
  4. **存量对账**：DB media 全量 vs MinIO listing 对账脚本（服务端脚本域，有真实数据后写）
  5. **实现形态**：temp-cleanup.processor（apps/api/src/modules/temp-cleanup/）扩展软删清扫条件（`deletedAt < now() - N`）

## 后端（apps/api）

### TD-28 project.gone 残帧收割梯的退避梯键疑为裸 pid（应 documentName 口径族）——已修复

- **来源**：T40 B1 照搬披露——collab-persistence.service.ts :919 注释原文「裸 pid 形态逐字承 gateway 前文 :1462——疑点照搬不修登记遗留，后续批裁决」（2026-10-17 现场核实：行号与注释原文一致）；T41 W2 落盘（设计报告 t41-b2-design.md §9③/§12 承接账裁决）
- **现状**：onProjectGone 内 `spool.hasFrames(projectId)` 为真时 `schedulePersistRetry(projectId)` 传**裸 pid**。键口径消费面现场核实：persistRetry 台账其余写点全为 documentName=`project:${pid}` 口径（rearmQueues :721/卸载交接③保活梯 :804/store 失败分支 :282/:394/:400），且同函数上一行 :918 `cancelPersistRetry(\`project:${projectId}\`)` 先按带前缀键清、:919 再按裸键排=同函数双键分叉；retryPersist(裸 pid) 后 parseDocName 不匹配 ⇒ projectId 折空串，detached 双通道 pendingQueues.get('')/peekSpoolFrames('') 全落空 ⇒ 探空即 cancel——疑 Z11①「cancel 后保收割梯」空转，已删项目 spool 残帧的运行期 FK 收割退化为启动回灌 replayAll 兜底（帧不丢，运行期自愈延迟）
- **修复方向**：裁决键口径后（疑应传 `project:${projectId}`——与 :918 cancel 同键）单行修+regression spec（project.gone 后收割梯保排断言：persistRetryHas('project:'+pid) 真+retryPersist 实耗 spool 帧）。T41 B2 对 persistence 零回写红线（950 锚恰达，承接账⑤）⇒ 本批不修，登记待裁
- **修复（2026-10-18，TD-28/R5' 立即修复批）**：`:919` 改传 `project:${projectId}`（与 `:918` cancel 同键）；regression spec=collab-doc-lifecycle.spec.ts 入口③ describe 新 it（persistRetryHas('project:pid') 真+裸键禁+entry.timer 真值+retryPersist 实耗 spool 帧四断言，红→绿验证）；persistence 950 行锚不变（1:1 行替换）
- **登记**：2026-10-17（T41 W2）；核销 2026-10-18

## 数据 / 部署

## R1c 立项要件（2026-09-30 collab 恢复工程登记——master plan 裁决本轮不实施）

> 来源：`docs/superpowers/plans/2026-09-30-collab-recovery-master-plan.md`「R1c 登记」节（全工程闭环时留档，登记日=现状核查日）。R1c 立项时整块取用；动手前逐项重核现状（文件/行为可能已变化）。

### TD-17 编辑器数据双轨 ADR（F10）

- **来源**：collab spec v5.10 F10——视频编辑器数据在 editorStore（本地 autosave）而画布走 doc 协作，双轨并存
- **修复方向**：R1c 立项时裁决「入 doc vs 本地持久化」；入 doc 前置 = canvas_doc payload 体积量化
- **弃用触发条件（第九轮评估）**：R1c 立项被否决时，批 0d 五件套（autosave 单向 latch/beforeunload/handleClose 三选等）升级为长期件并重新设计——防「过渡」变「永久」

### TD-18 同步执行统一入队（execute 内联 → 全走队列，F13）

- **来源**：collab master plan 批 0.5 F13 登记；第十轮评估提级
- **定性**：同步路径恢复语义残缺的**根因**——队列路径有 stalled 可重入 claim 恢复、同步路径永远只能等 15min 三查判死；两套恢复语义长期并存的根源在此，非单纯一致性美化
- **修复方向**：execute 内联改全走队列；含前端 await 契约变更（超出批 0.5 范围故未做）。现状无资损（三查判死已闭环恢复语义）

### TD-19 y-indexeddb 立项要件 +2

- **来源**：collab master plan R1c 登记
- **要件**：在既有要件之上追加 tombstone 清理 / 多标签协调两项

### TD-20 意图表+客户端意图记录 = R1c 一半地基（B8）

- **性质**：非债务——批 0.5 已落地（GenerationIntent 表 + `apps/web/src/utils/intentRecord.ts`）；登记目的是 **R1c 立项时防重做**

### TD-21 socket.io 分两步退役

- **来源**：批 1 末评估（前移）+ 批 5 冻结确认；结论文档 `docs/superpowers/plans/socketio-retirement-assessment.md`
- **结论**：已死 1（execution:complete 零消费）+ 活 23（node:status 17 主路径 dual-write 已落；trim/separate/stitch 6 唯一通道、web 轮询兜底在）。保留 + 冻结分两步退役：trim/separate/stitch 补 6 个 writeExecStatus 写点后切 doc；包级移除被 /payment gateway 阻塞（另立评估）；批 5a 注记（plan Task 7-1 Step 2）：credits UI 刷新覆盖面=退役前置条件（DB 不变量断言不覆盖表现层——generation-intent.int.spec 双池和式已落地）

### TD-22 多实例退避协调（F12）

- **来源**：collab spec F12；批 7 已落恢复风暴观测（10+ 并发重连 + collabDiagnostics 突刺计数）——先观测后谈 shed
- **修复方向**：多实例部署时客户端恢复退避的跨实例协调

### TD-23 配对式看门狗 R3

- **来源**：collab spec R3 登记
- **修复方向**：批 1 已落单实例 watchdog（connectionMachine 3s tick + 恢复门）；配对式（进程对互监）属 R3 域

### TD-24 Throttler trust proxy 取值收紧

- **来源**：批 0c-8 注记（app.module.ts 代码注释同步登记）
- **现状（2026-10-06 例行核查漂移）**：main.ts:85 已设 `app.set('trust proxy', true)`（b9fa64a4 随 SmsModule 接线）——「未设置」原债已消，但 `true`=信任全链跃点，客户端可自带伪造 X-Forwarded-For 使 Express 取最左假 IP，限流桶仍可被轮换伪造绕过；部署形态=Nginx 单层反代
- **修复方向**：~~`true` → `1`（只信任一层）；同批更新过时锚点注释 app.module.ts:93/execution.gateway.ts:14~~ **已核销（2026-11-23 v12 回填核查）**：实态已被 Y0b-3 T1（`a9fb59d2`）收口为 `app.set('trust proxy', 'loopback')`（main.ts:126——与 WS 侧 X-Real-IP 同信任前提，较台账建议的 `1` 更严：仅回环环上首跳可信，Nginx 反代不在 loopback 段时按新链路为准）；app.module.ts:117 注释已同步勘正（Y0c T36 核销注）。execution.gateway.ts:14 锚点随 Y3 批 /execution 网关整体删除不复存在。本条目核销关闭。

### TD-25 付费能力新队列静默继承全局 attempts:3

- **来源**：文档治理批 1.5 措辞三定（2026-10-05）——attempts 现状=分层精准覆盖（全局 app.module.ts:49=3；execution/ai-image-edit 付费队列显式=1〔批 0c 防重复扣费〕；storyboard=2、subscription=3），但分层靠**逐队列显式覆盖**，无机制兜底
- **风险**：新增付费能力队列若忘写 `attempts: 1`，静默继承全局 3——失败重试可能造成重复扣费/重复外呼
- **修复方向**：守卫断言提案——静态扫描（AST 或 lint-gate 规则）：`@nestjs/bullmq` registerQueue 落在付费域模块（execution/ai-image-edit 等）时必须显式携带 `attempts: 1`，缺失即红
- **已收口（2026-12-04，批 A `725dafbb`）**：`scripts/check-paid-queue-attempts.mjs` 已落地并按提案形态执行——付费队列名从 `PAID_QUEUE_NAMES` 派生，扫 `apps/api/src/**/*.module.ts` 每一处 `registerQueue(` 的对象实参，能解出名字的付费队列其 `defaultJobOptions.attempts` 必须求值为 1（名解不出=exit 2 结构错误）；接进 `pnpm verify` 索引 26（verify 36→37 步），fixture 测试 `check-paid-queue-attempts.test.mjs` 同在 `scripts-node-test` 步。本条目核销关闭。

### TD-26 验证链的静默失败面

- **来源**：文档治理工程执行期三次实证（第七轮复核归并立项）——①管道 `| tail` 掩 doc-gate exit 1（一次带红 commit 落地）；②verify && 链在 web flaky 段中断，api 下游真回归（managed-redis B6 断言过时）被"看起来是 flaky"吸收；③派生器自引用——README 经代码注释入 C1 源集后成为 C4 晋升首证（索引赋权威）；④canonical 文档静默二进制化——tech-debt.md 自身被写入单颗 NUL 字节（f5f8bbd7 引入、第八轮复核发现，NUL 实为吞噬了 `$?` 两字符），git diff 判 binary 对该文件永久失明而门禁报绿（全仓唯一含 NUL 文本文件）；⑤nightly e2e-collab 连红 4 晚无人消费——MinIO 容器分发 2025 全网下架（docker.io repo 404/bitnami tags 清零/quay 匿名不可拉/dl.min.io 410）致 CI 上 api 启动 ensureBucket 连不上退出（本地绿=本地有真 MinIO 掩盖；当日一度裁决跳过——**同日终裁 B′ 已修**：gate-collab.mjs 注入 MINIO_INIT=skip 显式场景裁剪〔minio.module.spec 断言双路径〕，生产不设 env 即真连失败 throw，fail-fast 原样）；specb 套件段（collab-global-setup→specb-gate-seed putObject 素材+公开页 e2e）真消费 MinIO 且无镜像源可替代——**C′ 终裁（同日）：nightly schedule 已摘**（e2e-collab 转 dispatch-only 回归入口，runner 上当下仍红属已知非新回归；发布门禁以本地 gate 人工跑为准——本地有真 MinIO）
- **共性**：验证链里存在"看起来在验证、实际不验证"的环节——失败被掩成成功（①②）或成功被掩成失败（只读环境写副作用=EPERM 假红，第七轮 P0）；或验证对象自身已损坏而门禁无感（④：文档二进制化后"可读可 diff"前提被击穿），或文档红与环境红共用 exit 1 不可区分（第八轮复核者沙箱实证——修：三分契约）
- **处置**：①门禁命令禁接管道（判绿用 `>file; echo $?`）；②flaky 必须隔离复跑并显式记录（admin 页家族先例）；③派生器源集排除索引/登记表（doc-gate CANONICAL_META 已修）；④查询模式只读+比较模式漂移红（--write-canonical 唯一写者，已修）；⑤语料含 NUL ⇒ 红（doc-gate [binary-corpus] 守卫）+退出码三分 0=PASS/1=违规/2=结构性环境错误（lint-gate.mjs:271 先例）；⑥仓内既有文件内容变更一律 edit/patch 语义，整文件覆写必须先产出 diff 审阅——禁 node -e/sed -i 类单行命令改仓内文件（①写入事故与④NUL 同根源：整文件覆写 I/O 单次跳过校验直接产生不可逆结果）；⑦跳过的已知红必须登记红锚（⑤ nightly——后人见红先查 TD 防误判新回归，修复方案待 api 启动逻辑可安全变更时重启）

### TD-27 分支保护付费墙（纪律代强制的防线缺口）

- **来源**：CI 收口步骤 2（2026-10-05 用户终裁）——GitHub required checks 需 Pro 或公仓库（API 原文 "Upgrade to GitHub Pro or make this repository public to enable this feature"），维持现状
- **现状**：四道防线全为纪律性、无机器强制（可直接 push master 跳过）：①push master 自动跑 CI（test+doc-gate 双绿基线 97bd5dd2）②doc-gate 阻塞态挂 verify 链首 ③推送前本地全量 verify 纪律 ④TD-26 纪律族在档
- **修复方向**：多人协作/对外交付时升 GitHub Pro → 一行 API 启用 required checks（届时空 PR 验证+Require PR 再开四步序，续跑路径见 doc-governance plan 完成记录表 CI 三族收口段）

## 集中修复建议批次

1. ~~**第二批（测试卫生）**：TD-9~~ ✅ 已完成（2026-08-21，3bcd50c）
2. **第三批（结构/上线）**：~~3a: TD-11~~ ✅ 已完成（2026-08-21，5584864）→ ~~3b: TD-10~~ ✅ 已完成（2026-08-21，d2cae05）→ ~~3c: TD-5/6/8~~ ✅ 已完成（2026-08-21，8be333a）→ ~~3d: TD-4~~ ✅ 已完成（2026-08-21，8397472，第三批全部收官）
3. ~~**随手清**：TD-3、TD-7、TD-12、TD-13、TD-14、TD-15、TD-16~~ ✅ 全部完成（2026-08-21/22，第四批 a20bab1/c939c20/c43ccc0/de9b744/257d86b；TD-15 于 08-22 方案 B 收口）

## 已清账

| 项目 | 完成日期 | Commit |
|---|---|---|
| 117 个 TypeScript 类型错误（阻断 `tsc -b` 构建） | 2026-08-20 | e42863f |
| StrictMode 双创建（首页一次点击建 2 个画布） | 2026-08-20 | 3151d51 |
| TD-2 allImages 双轨统一（根级）：useImageUpload/VideoConfigPanel/deleteRefs 三读取方迁移 + 测试基建修正 | 2026-08-21 | 7a62eb2 / bdf8fdd / 4af7834 |
| TD-1 projectId 硬编码（实际 15 处非台账原记 5 处，含 syncNodes/syncEdges 位置参数形式漏报；修复带节点画布生成 500 阻断） | 2026-08-21 | e82cf36 |
| TD-9 既有测试失败 9 例（5 文件，全部为实现演进后断言/mock 过时，零实现回归；结构性根因另立 TD-14） | 2026-08-21 | 3bcd50c |
| TD-11 删除链路三层断裂：remove 接线（三件套+DB 同步）+ videoGen/audioGen 清理分支（生成 fileId 不删，D1）；存量泄漏处置见 TD-8 / 3c；衍生 TD-15/TD-16 | 2026-08-21 | 5584864 |
| TD-10 Prisma migrate 历史断裂（基线重置为单一 init，沙箱重放自证；部署流程固化于 deployment-db-baseline.md；遗留：本地 `migrate dev` 需用户一次性执行 `ALTER ROLE flowweb CREATEDB`） | 2026-08-21 | d2cae05 |
| TD-5/6 localStorage 持久化合一：单一版本化快照 `flowweb_canvas_v2_${pid}`（nodeStore 数据权威 + 视图派生恢复 + isHydrating 抑制单写者 + 旧 key 一次性清扫）；TD-8 localStorage 部分随清，余 MinIO 对账 → 机制已于 2026-09-30 Yjs 上线退役（持久化归服务端 doc），见 specs/2026-09-29-collab-conn-status-recovery-design.md | 2026-08-21 | 8be333a |
| TD-4 慢请求覆盖窗口收口：写侧抑制（3c isHydrating 单写者，8be333a）+ 读侧遮罩封交互（isHydrating 全屏遮罩挡指针 + CanvasKeyboardHandler 首行守卫封键盘，浏览器 2s 慢 fetch 实证窗口内零交互零写入） → 机制已于 2026-09-30 Yjs 上线退役（hydration 四态+connStatus 派生取代窗口封堵），见 specs/2026-09-29-collab-conn-status-recovery-design.md | 2026-08-21 | 8be333a / 8397472 |
| TD-3 isSaving 死写入+类型删除；TD-7 nodeData 竞态空白换 Spin 占位（role=status）；TD-16 useReactFlowSync 死代码删除 | 2026-08-21 | a20bab1 |
| TD-12 PromptValue.allImages 僵尸字段移除：54 处锚点 mock 迁移（8 文件）+ PromptInput 类型化字面量/断言同步 + 产品侧双 ConfigPanel 嵌套写入点清理 + mergeImageRefs 参数与 PromptValue 解耦（legacy 兼容读取保留） | 2026-08-21 | c939c20 |
| TD-14 spec 编译安全网：tsconfig.spec.json（vitest/globals types）接入 test script 前置 tsc；清零 13 处潜伏类型错误（S2 单独清零 commit c43ccc0） | 2026-08-21 | c43ccc0 / de9b744 |
| TD-13 三分支覆盖补齐：interceptor @NoTransform 直通不包装 / sms SendStatusSet 非 Ok 拒绝（含状态码透传与 SMS_SEND_REJECTED 兜底）/ file controller type 非空过滤透传 | 2026-08-21 | 257d86b |

## 资产处置记录（非债务——处置事实留档）

### backups/ 快照序列处置（2026-10-06，用户拍板启动）

- **处置结果**：删 v3.3~v3.9 七目录（回收 ≈11.87G，12G→135M）；留存 v3.10（135M——最近版本节点完整恢复点：bundle+config-files+db dump+minio zip+redis rdb 全组件）+2026-09-04-cleanup（102K——孤岛清理 pre/post 审计 JSON，被删对象清单唯一决策凭证）
- **保留规则**：最新完整快照+决策审计档；代码域权威=git tags（v3.01~v3.10 备份时点 commit 经对象级验证全为 HEAD 祖先）；旧 minio/db 域=2026-09-04 孤岛清理判废域+Prisma 旧基线断裂 dump，不具恢复价值
- **内容级证据要点**：source.zip/源码树=tag 态 CRLF 变体（归一 hash 抽验 MATCH）；v3.7~v3.9 bundle 全 refs（含侧分支）主仓对象存在；v3.9 minio zip 独有 19 文件全为 .minio.sys/.trash 回收站元数据（flowai 业务对象 ⊆ v3.10）；v3.8 minio zip 头部非 PK 魔数=坏档（声称的 2.4G 备份从未有效存在）；v3.4=v3.5 前 7 分钟前身残件
- **验证链**：mv 出仓 → pnpm verify（1 failed=collab.gateway ② onLoadDocument 已知 flaky〔TD-26 ⑤族〕，隔离复跑 41/41 绿）→ rm → git status 干净
- **后续义务**：full-stack-backup.md SOP 引用 backups/ 路径不变（新版本节点备份续写该处）；v3.10 恢复步骤见其 BACKUP.md
| TD-15 双实证（断路+埋雷，b3eafad）→ 方案 B 收口：移除 6 处死调用（deleteNode 四分支 + useImageUpload）固化「画布删除不触文件清理」语义——Media 行是素材库/历史资产（软删为产品语义）、生成结果不随节点删除（TD-11 D1 扩展至 imageGen/trim）；mergeImageRefs 随调用方退役 → 删除语义现行承载：committed intent 显式携带删除答案（批 4b 四件套退役），见 plans/2026-09-30-collab-recovery-master-plan.md 批 4b 行 | 2026-08-22 | b3eafad / a25f286 |

## 地基修复批登记（2026-11-13，C1-3 质量评审）

### TD-29 C1-3 时间代码批的四处登记项（M7–M10）

- **来源**：C1-3（地基修复批）质量评审逐条登记（2026-11-13，commit 59260b29 声明「登记卡外债」但未落盘，本条目补盘）
- **现状**：
  - M7：`object-manifest.service.ts:28` 的 `ORPHAN_MIN_AGE_MS` 未被使用，`:91/:104` SQL 硬编码 `interval '24 hours'`（C1-3 仅去时区包装，未增不一致）。
  - M8：`media-binding-oracle-contract.int.spec.ts:182` 在 `NODE_ENV=development` 下因 Yjs dev-mode deepFreeze 对循环 plain 对象无限递归必炸栈（int 复跑须 `NODE_ENV=test` 或不导出 development）。
  - M9：`node-artifact.service.ts:93/105`、`object-manifest.service.ts:100` 与脚本 bump 的显式 `updatedAt=now()` 与 `set_updated_at` 触发器同值冗余（无害，保留作 SQL 自文档）。
  - M10：`dist-drill` 构建产物目录（gitignored）仍含 C1 前补偿式时间文本；drill 默认重建，仅 `T31_SKIP_BUILD=1` 时有旧码风险。
- **修复方向**：M7 常量单源或删常量；M8 spec 加环境守卫或统一 int 运行 env；M9 维持现状（可选注释说明）；M10 一律 `T31_SKIP_BUILD=1` 前先重建或删旧产物。
- **登记**：2026-11-13（C1-3 质量评审）

## 地基修复批登记（2026-11-13，C1-4 质量评审）

### TD-30 raw SQL 时间门静态盲区（变量间接/动态拼接）

- **来源**：C1-4（地基修复批，commit 66a30052）raw SQL 门自身登记的边界注记（`scripts/check-raw-sql-time.mjs:22:已知边界注释`）。
- **现状**：
  - 变量间接传 SQL（`const sql = '…'; $executeRaw(sql)`）不扫——`scripts/check-raw-sql-time.mjs:66:rawCallArgText` 只取调用点字面实参，变量实参在静态扫描时不可解析；
  - 动态拼接/函数名拼装（`Prisma.sql` 插值内非字面 SQL、运行时拼表名）不扫——`scripts/check-raw-sql-time.mjs:32:RAW_CALL` 按调用头定位后仅对实参文本做正则分类（`scripts/check-raw-sql-time.mjs:217:scanRawSqlTime`），无 AST/数据流分析；
  - 测试文件整体豁免（布景/负控素材合法）——`scripts/check-raw-sql-time.mjs:34:isTestFile`，故负控字面量不触发门；
  - 属性访问/类型化面不覆盖：`$queryRawTyped`、括号访问 `prisma['$queryRaw']`（`scripts/check-raw-sql-time.mjs:32:RAW_CALL` 只认点号方法名形态）；
  - 更多会话时区依赖日历函数未入规则（补登记）：`to_char(...)`、`now()::date`/`col::date`、`CURRENT_DATE`/`CURRENT_TIME`/`LOCALTIMESTAMP`（`scripts/check-raw-sql-time.mjs:217:scanRawSqlTime` 规则集外）；
  - 门只扫 TS/`.mjs` 的 Prisma raw 调用面：`prisma/migrations/*.sql`、独立 `.sql` 脚本，以及不经 Prisma raw 的 pg Client 直发 SQL（seed/运维脚本）不在扫描域（`scripts/check-raw-sql-time.mjs:217:scanRawSqlTime` 的调用头口径）。
- **修复方向**：维持静态绊线定位（评审兜底：新增 raw SQL 时间形态须 grep/评审）；若未来出现第二 SQL 构建层或 pg Client 直发面，再评估 AST 化/扩展扫描域/把 SQL 收敛到单组装点后按结构扫描（本卡不扩）。
- **登记**：2026-11-13（C1-4 质量评审 Minor-6；M2/M11 补登记：timezone() 规则已加、其余盲区入账）

## 地基修复批登记（2026-11-13，C1-4 质量评审 第二轮）

### TD-31 双时区 spec 共享库副作用 + 生产连接串 options 回滚/编码

- **来源**：C1-4 第二轮质量评审 M10/M12。
- **现状**：
  - M10：`apps/api/src/modules/collab/time-semantics.dual-tz.int.spec.ts` 走真实服务方法——probe/materialize/projection-outbox claim 会认领共享 dev 库中其它遗留 due 行、object-manifest sweep 会清扫其它遗留 orphan 行（stub 删除零 IO；execution-retention 用 claim 记录桩不消费状态）。int 池 fileParallelism=false 串行+各文件自清为纪律兜底，CI 空库无该面。
  - M12：生产 `DATABASE_URL` 的 `options` 查询参数回滚=删 query 后**重启 api/worker**（连接池重建才生效）；URL 中空格须 `%20`（libpq/Prisma URL 解析不保证 `+` 解码为空格——本仓落 `%20`，禁 `+` 形态）。
- **修复方向**：M10 维持（夹具卫生纪律；int 池并行化时再评估 scope 化 claim/sweep）；M12 回滚步骤已注 deployment-db-baseline.md「连接时区纪律」节。
- **登记**：2026-11-13（C1-4 质量评审 M10/M12）

## provider 4.8.0 升级批登记（2026-11-14，CI 三跑间歇面）

### TD-32 drill startServer 随机端口无占用探测（Linux CI 间歇 EADDRINUSE）

- **来源**：b69f74a7（@hocuspocus 4.6.0→4.8.0 升级批）CI 三跑收敛期发现的间歇红——drill usurp B 腿 Nest listen EADDRINUSE。A/B 对照升级前亦间歇（升级放大非引入）；4.8.0 时序变化放大既有竞态的机制未逐点定位（间歇+Linux only，复现成本高）。
- **现状**：`apps/api/scripts/collab-kill9-drill.ts:118-119` startServer 端口=`20000 + Math.floor(Math.random() * 20000)` 纯随机、无占用探测无重试；Linux CI 多 job 并行时同段撞口即整腿红（60s 超时+stderr 才见因）。Windows 本地并发度低恒绿。
- **修复方向**：spawn 前端口预占探测（net.createServer 试绑→close→传子进程）+撞口重试 ≤N 次；不建议改 port=0 内核分配（kit 侧 `collab-residency-durability.int.spec.ts:83` 注释登记 port=0 库不回写 configuration.port 的限制，涉及面大）。
- **影响**：Y2/Y3（投影统一+真源反转合并批）为重 CI 批次（三门 PR 级必跑+影子双跑跨批验收），drill 高频触面，间歇红污染门禁信号——建议 Y2 立项前或首批内修。
- **核销（2026-11-15，C2 `48b97e28`）**：drill 驱动改端口 0+IPC 实报（控制库 `scripts/lib/drill-server-control.js`——typed EADDRINUSE 即拒/旧 attempt 不误判/grace 重挂）；handover 固定非临时段 `[31001..31003]`+typed 回退；同批 `resolveCollabPort` 单源+`check-no-random-ports` 门禁清零随机端口。证据=本地 9 腿+usurp×10+预绑回退/三口耗尽 typed（检测 ≤2s，冷启另计）。**正式销案（2026-11-15：CI 绿两轮〔批头 #125+双审修复批 ab8d96a8 rerun〕+用户签收 spec/plan v16）**。
- **门禁边界登记（2026-11-15，双审 F7）**：§1 宽正则=历史惯用法绊线非通用随机口检测器——反序形态 `Math.floor(Math.random()*N)+M`/`round`·`ceil`·`~~` 变体/`crypto.randomInt`/跨行拆分不在命中面（probe 实证）。**维持原正则裁定**：扩面会命中合法非端口随机算术（如 `Math.floor(Math.random()*900)+100`），与三 section 零 allowlist 纪律冲突——新写端口代码一律 `listen(0)` 惯用法；§3 同批补字符串口 `listen('3001')` 命中（自测锁）。

### TD-33 t26 int spec spool ENOENT（appendRaw mkdir→writeFile 窗口竞态）

- **来源**：同批 CI 三跑第二例——collab-lifecycle-observer.t26.int.spec.ts 间歇 spool ENOENT（与 TD-32 同夜同族）。
- **现状**：`apps/api/src/modules/collab/collab-spool.service.ts:887-888` appendRawInner 先 `mkdir(adir, {recursive})` 后（:925 起）`writeFile`/追加 open——窗口内 owner 目录被并发删除（跨文件/进程级竞态）即 ENOENT；CI（Linux）间歇复现，本地串行恒绿。归因=装置健壮性债（4.8.0 时序放大），非 4.8.0 引入。
- **修复方向**：两线择一——①产物侧：appendRaw 对 ENOENT 分类自愈重入（mkdir 幂等重试一次再写，计数器观察）；②装置侧：先定位真删点（int 池清理逻辑/其它 spec 共享 spool 根），按文件隔离 spool 根。修复前先复核现状（间歇形态可能随 CI 池变化）。
- **影响**：同 TD-32——t26/DeliveryFence 域在 Y2/Y3 触面，建议同批修。
- **核销（2026-11-15，C1a `ce655ff8`/C1b `4dced28b`）**：owner 目录生命周期归进程（写路径项目级 rmdir 清零+boot GC+收养保护）+WAL 链精确覆盖（`writeNewSegmentFile`/`readSegmentFile` seam+chainWalIo 全覆盖+index 驱动 quarantine）；ENOENT 根因链（并发删 owner 目录窗口）关闭。**残余=文件级面**（旧 owner isolate 后 in-flight 写与新 owner replayAll unlink 交叉）——spec §7.1 登记。**正式销案（2026-11-15：CI 绿两轮+用户签收；t26 复现观察移交 registered-flakes 指针条目——复现即经台账重开）**。
- **登记**：2026-11-14（provider 4.8.0 升级批 CI 三跑间歇面；TD-32/TD-33 为「立卡后续批」裁定补盘）
- **Minor×8 索引（2026-11-16 卡②）**：双审 Minor×8 处置（2 销项/2 移出/4 无源句无实现——不处置不登记，重提须带源句+文件行号）→ `specs/2026-11-16-collab-closing-bag-design.md` §4

### TD-34 ProjectErasureTombstone 立项卡（延后——spec 2026-11-14 §7.6）

- **状态**：立项不实现（2026-11-15，C3 T26 登记）。**触发**=run 行历史增长使 registry load 全表扫成本/内存压力显现。
- **方案**：`ProjectErasureTombstone(projectId PK, erasedAt)` 与 run 同事务写、registry 查 tombstone；gauge 五枚（blocked/purgeable/restore-pending/purgeable_bytes/registry_age）已为其供数。备选（硬化优先）=DB trigger 拒 DELETE（测试清理需绕过），不新表。
- **约束**：当前 `ProjectErasureRun` 行=墓碑，禁清理（runbook §18①）。

## Y4b parked Minor 保留项登记（2026-11-23，HEAD 770cd964 核查）

- **来源**：Y4b 批末 parked Minor triage（2026-11-23，HEAD 770cd964 核查）；本轮只登记保留项，代码不动。
- **T5-2 @types/dompurify 弃用存根**（`apps/web/package.json:59`）：dompurify 自带类型，存根依赖可删；**修复方向**=随独立依赖批移除并验证 tsc，本批不动 lockfile。
- **T6-1 anchor 字段逐键测试**（`packages/shared/src/canvas/threads-frame-predicate.test.ts`）：谓词已有 46 用例，逐键断言缺失；**修复方向**=补逐键断言。重提须带评审原句+行号（原文未落盘，无源句不开工）。
- **T6-2 跨作者 delete 档缺失**（同上）：评审称缺跨作者删除覆盖，产品语义未判缺陷；**修复方向**=补测试档；重提须带源句+行号。
- **T6-5 死语句 `test:413`**（同上）：评审原文未落盘，行号漂移无法定位；**修复方向**=重提须带原句+当前行号后删除。
- **T9 M-1 peek 全量读 head-of-line**（`apps/api/src/modules/collab/collab-spool.service.ts:1414-1438`）：peek 读全部未 confirm 帧、replayAll 才 slice；**修复方向**=读上限下沉 `peekInner` 或新增 `peekLimited`（带读时长观测）；**不**把 peek 重新纳入 `chainWalIo`，**不**在 spool 侧加第二道 seq 过滤。
- **T11 M-3 cleanupOrphans 返回值被吞**（`apps/web/src/pages/canvas/page.tsx:432`）：清理语义在 store，UI 对 -1/0/>0 无反馈；**修复方向**=UI 批按返回值分档文案，本轮不加 toast。
- **T12 M-4 observeDeep 计变更非事务**（`apps/api/src/modules/collab/collab-threads-collab.int.spec.ts:161-188`）：活性探针已在档③后半；**修复方向**=严格化则另加 `doc.on('update')` origin 计数，不改观察器。
