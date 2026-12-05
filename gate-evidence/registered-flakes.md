# 登记不修 flake 台账（Controller 台账——Y1c T19 双评审 spec-M-4 落痕）

- **ENOTEMPTY rmdir 竞态**（collab-project-actor.spec.ts per-connection 入站排队用例收尾）：
  复现条件=Windows 全池并发下偶现（2026-10-24 两次全池一次复现，单跑恒绿）；归因=collab-spool
  临时目录清理竞态存量（fs.rm/rmdir 与并发句柄释放窗口——非 Y1c T19 引入，T9 actor 落地起在库）；
  处置=CI 复现时单独收口（本批零动作——登记留痕防误判回归）。
  **2026-11-15 TD-33/C1a 核销注记**：写路径项目级 rmdir 已清零（owner 目录生命周期归进程+boot GC+收养保护），本族根因链关闭；`makeSpoolDir` maxRetries 保留为测试侧缓冲，观察期=CI 无复现后销案。

- 2026-10-26（Y1c T21 收口批登记）：apps/api collab-harness 系 spec 偶发端口竞态（`collab_state: starting→start-failed`——多套件并行抢 COLLAB_PORT/监听窗；净跑全绿〔api 全池 2957/2957 复验〕；quality 复核裁定=可接受环境 flake 需登记非回归）。
  **2026-11-15 判据更新（TD-32/C2 核销）**：随机端口段已清零（port 0+IPC 实报），固定端口=handover 唯一例外（[31001..31003]+typed 回退）；本形态（随机段抢口）判据作废，后续复现按新门禁（`check-no-random-ports`）与 typed 启动面定位。

- 2026-10-26（Y1c T22 G5 末轮小收口登记①）：web 池 stale-transform-cache flake——陈旧 vitest transform 缓存间歇供给旧版
  `@flowweb/shared`（症状=read-model-census compose 用例/runtimeStore 乱序·墓碑三例「undefined」形态=旧 merge/词表在跑）；
  处置=清 `node_modules/.vite/vitest`（web+root+shared 三处）复绿；建议=CI 缓存键纳 git SHA 或 vitest `cache:false`
  （登记留痕防误判代码回归——症状面=纯语义旧版供给非逻辑红）。

- 2026-10-26（Y1c T22 G5 末轮小收口登记②）：soak heavy echo p95 环境敏感——实测 18-42s 超预算 50ms（本机负载态放大
  echo 回声累积窗）；A/B 判定=pre-T22 基线 9d3ada45 同机同败 ⇒ 环境态非回归；该 spec 自注「环境抖动=单次重跑处置禁松阈值」
  （重跑绿即过，禁以环境态调预算——阈值口径冻结归 T33 负载基准卡）。

- 2026-10-26（Y1c T23 收口批补登记——派发词在册口径与台账文件对齐）：media-content/media-probe 两 int spec=
  MinIO ECONNREFUSED 127.0.0.1:9000 环境缺失（本机 MinIO 未起——T21/T22/T26 批 commit message 同款
  「media 两件=MinIO 环境存量」口径在批注而未落台账行）；处置=环境态非回归，起 MinIO 后复绿。

- 2026-10-27（Y1c T23 双评审收口 M-6 登记行）：collab.gateway.spec Y7 硬阈 coalesce 用例（600×8KB 累积折并
  队列元素 ≤1MB）本机全池负载态 20s 超时间歇红（T23 批 2980/2981 一例）、隔离跑 371ms 绿——T15 时已三员
  证实环境性（负载放大 coalesce 窗）；处置=复现时单独复跑收口（禁以环境态调阈值——与 soak echo p95 同款口径）。
  **C3b-6 复击中（2026-11-14）**：卡收口 verify full run1/run2 连续两轮同例 20s 超时〔run1 落盘
  .verify-logs/c3b6-verify-full.run1-flake.log——api-test 20/36 步 3143/3144 唯一红+池 collect
  820.69s；run2 同形（现场观测，输出未落盘——处置结论由隔离复跑+run3 全绿独立承载）〕；隔离 -t 复跑
  2/2 绿（442ms）；零代码交叠=HEAD b8664529 后零生产码变更（仅 docs/gate-evidence）；环境佐证=同码
  c3b5-r3（2026-11-14 00:16）36/36 绿中该 spec 文件 21.7s vs 失败轮 41.2s+池 collect 8.55s vs 820.69s
  ——本机用户态应用负载（视频/直播类常驻）放大池轮窗；处置=冷却重跑：run3 36/36 PASS
  （.verify-logs/c3b6-verify-full.log——T24/T28 同款先例，禁以环境态调阈值维持）。
  **2026-12-04 CI 面双击实录（21dee372 run）**：同用例于 markdown-only 台账笔（与绿跑 b0be4991
  零代码差异）attempt1/attempt2 连续 20s 超时（19:25–19:39 UTC 窗·两 fresh runner）、attempt3
  fresh runner 绿（19:52 后窗）；本机同码隔离 375ms+全文件 101/101 绿。按「同行红两次即升级」
  执行升级调查：定性=同码同日红绿红绿时间窗形态+在册族多击史，**非** managed-redis 先例的预算
  性确定性红（其反例形态=四轮连续红+隔离复跑也红）；维持「rerun 收口、禁调 20s 预算」处置。
  ★CI 面背靠背复击后此前的「CI-only 偶发」定性减弱——同窗两次同例在 CI 侧已成模式，第三次
  CI 面复击（不限 attempt）即按 managed-redis 同款升级路径开预算根修窗（先测隔离复跑形态
  判定，禁直接调预算）。
  **2026-12-05 CI 面第三次复击（3aa6ff12 run 47526618116 attempt1——纯台账提交）**：同用例
  `Test timed out in 20000ms`（api-test job，330 文件池 329 passed/1 failed，该文件 101 tests
  39196ms 总墙钟、collect 140.29s）。★按上文条款**第三次 CI 面复击成立→预算根修窗已开**。
  窗口第一步（隔离形态判定）实测=**本机隔离连跑 3/3 绿，363ms/373ms/396ms**，远在 20s 内——
  形态判定结果=**非** managed-redis 式确定性预算红（该先例反例=隔离复跑也红），仍属满载池
  放大窗。attempt2 fresh runner 全绿收口（test job success，长跑窗口 13:52→14:2x UTC）。
  与提交内容零代码交叠（`3aa6ff12` 只改本台账 21 行——与 2026-12-04 双击时的 markdown-only
  笔同构，第三次在「零代码差异」条件下复现，加固了「CI 侧环境放大而非回归」的定性）。
  **根修窗状态=已开、未关闭**：下一步（待下一次该族复击或单独窗口）=按 managed-redis 先例
  方向评估「20s 预算 vs 600×8KB mergeUpdates 在 330 文件池 collect 140s+ 后的真实墙钟」，
  判据仍须先有隔离形态证据（禁仅凭 CI 红直接调预算）；本条暂维持 rerun 收口。
  **2026-12-05 CI 面第四次复击（0cdd8bee run 47542878460 attempt1·test job）**：同用例
  `Test timed out in 20000ms`（api-test 3489/3490，同 attempt 的 `collab-core` 另有 collab-binding
  409≠400 一例，两 job 同时红）。隔离形态判定第二次执行=**本机 3/3 绿 363/373/396ms** 量级不变；
  attempt2 fresh runner **test job success** 收口。**这是本族在「根修窗已开」状态下的首击**——
  按窗口条款本可进入预算评估，但两次隔离形态证据（共 6 连跑）全部 ≪20s，与 managed-redis
  确定性超窗反例形态不符，故仍**不调预算**，维持 rerun 收口。★当日累计=Y7 coalesce 两次、
  spool 收养一次、bench 两次、collab-binding 一次，五击全在同一自然日、全在最末两笔纯台账
  提交的 CI 上——**runner 负载面整体劣化**已由多次独立观测坐实，见 bench 条目末段建议。
- 2026-10-27（Y1c T24 收口批）：collab-rate-gate 两例（「成对用例 maxDocBytes+30B SS2」与「红门⑧
  8MB 回灌」）满载并行下 pollUntil 超时——spec 评审机满载触发（ms 级时序窗）；单独重跑 9/9 绿
  （口径同 Y7/soak 行——环境负载态非回归，禁以环境态调阈值）。
- 2026-10-27（Y1c T24 终验微批）：collab.gateway.auth-reason「session-expired 真协议透传」在 verify full
  背靠背满载轮下 10s 用例超时（用例含完整 onModuleInit 启动链——负载放大启动窗）；隔离 3/3 绿+同码
  冷却后 verify full 30/30 PASS（口径同 Y7 行——环境负载态非回归，禁以环境态调阈值）。
  **T28 复击中（2026-10-28）**：T28 出口 verify full 首轮〔四池跑完背靠背〕同例 10s 超时——隔离
  12/12 绿+冷却重跑 verify full PASS（同款处置；本行为族时间序列第三击，非回归）。

- 2026-10-28（Y1c T25b 双评审收口 spec M-2 登记）：collab-soak-t19.heavy.spec.ts 负载敏感 flake——本机高载态
  （多全池并行/宿主后台高 CPU）时间歇红，隔离/净载跑绿；baseline 高载同爆实证已录（T25b 批全池并行验证期）。
  处置=负载敏感族隔离重跑绿即过（禁以环境态调阈值——与 soak echo p95/Y7 同款口径；plan 收口批注同步）。

- 2026-10-28（Y1c T25b 终验 quality 残留注记登记；**Y1c T27 收尾 nano① 勘正：原「collab-delivery int」
  为台账文件名笔误——实际套件=collab-lifecycle-observer.t26.int.spec.ts（DeliveryFence 交付域）**）：
  collab-lifecycle-observer.t26.int「两项目同 nodeId 不互串」用例
  间歇红——T25b 终验轮单文件隔离态亦间歇（2 红 3 绿）；1caaaf6f 池轮同爆、与 T25b 三 commit 零代码
  交叠=先置时序/负载 flake 非回归。处置=隔离重跑绿即过（禁以环境态调阈值——与 soak 族同款口径）。
  **2026-11-15 指针**：spool ENOENT 根因链已随 TD-33/C1a 核销（`ce655ff8`）；本行为族观察期=push CI 绿+无复现。

- 2026-10-28（Y1c T27 首跑批登记；双评审 M-4(spec) 收口并入 mr4-1 枚举）：web canvasCollabRuntime.t25.spec
  **文件级顺序敏感间歇红**——单文件跑 closeout-1/closeout-2c/mr1-2/mr4-1/b1-1/b4-1 六例（mr4-1=T25b 批
  既有预算放宽族成员——本批观察并入同族枚举）中 1-4 例间歇红（逐例 -t 隔离恒绿；同日全 web 池两轮
  4168/4168 全绿）；**stash A/B 实证 HEAD（无 T27 改动+dist 同步重建）同形态复现**=先置状态非本批回归
  （怀疑面=fake timers+模块级 runtime 状态跨用例泄漏的时序窗口）。处置=隔离重跑绿即过；根修（文件内
  用例间状态隔离）归 T28 出口复核窗呈报 Controller 裁定。

- 2026-10-28（Y1c T27 双评审 M-6(quality) 两新观察例登记）：
  ① collab.gateway.persist-status 批3-4 族用例在高载池轮下间歇超时（负载放大真协议透传窗——与
    auth-reason T24 终验行同款口径）；
  ② collab-quota-gate「编码成本⑤」用例（真空编码全根重建段）满载并行下偶超（重编码 8MiB 级源 doc
    的 CPU 窗被并发池放大——隔离跑绿）。两例处置均=隔离重跑绿即过（禁以环境态调阈值——Y7/soak 同款）。

- 2026-10-28（Y1c T28 出口复核登记——T27 spec 复核移交 web 超时族入册）：web 池 admin/team 页测试族
  高载池轮超时（admin/TeamPage·TeamBillingPage·TeamSidebar·AdminLayout 四 .test.tsx——T27 spec 复核
  观察移交）。隔离绿证据=T28 出口 HEAD 单跑四文件 29/29 绿；零代码交叠=两目录 Y1c 全程零 commit
  （admin 末触 2026-10-13 3f327eec/team 末触 2026-09-19 a2f3b292——均先置）。处置=负载敏感族隔离重跑
  绿即过（与 soak/Y7 同款口径，禁以环境态调阈值）。

- 2026-10-28（Y1c T28 出口复核新观察例）：collab.gateway.spec「绿9：队列身份恒定——软阈跨点闩锁
  flush」满载池轮单红（T28 四池轮 api 3061/3062 唯一失败）；定向 -t 隔离 2/2 绿+全文件隔离 92/92 绿。
  零代码交叠=夹具为 plain-object 节点值（无 data 信封/媒体字段——T28 collect 媒体引用差分根修分支
  结构性不可达）；断言面=队列身份/闩锁 flush（无 effects 消费）。处置=隔离重跑绿即过（Y7/persist-status
  同款负载族口径——禁以环境态调阈值）。

- 2026-11-03/04（Y1c T30b 演练批登记①——t25 族复发扩枚举）：web canvasCollabRuntime.t25.spec
  满载/新 shared 构建后 1-4 例轮换红（closeout/mr 族六例成员轮换）——同族先例行=2026-10-28 T27 首跑批
  登记条（mr4-1 族）；T30b 窗 clean HEAD 同机同红+逐例隔离绿实证已备（plan T30b 收尾批注备注段）。
  处置=同族口径隔离重跑绿即过；根修（文件内用例间状态隔离）仍归后续复核窗呈报裁定。

- 2026-11-03/04（Y1c T30b 演练批登记②——specb-perf reconcile 热机超限，**未定性**）：
  collab-specb-perf「reconcile≤5ms」断言高载窗超限观察（隔离跑绿）；T30b 收尾独立跑 perf 首试绿
  （首开 1845ms/reconcile 2.8ms——演练记录【五】）。**如实标注：clean-HEAD 同红 A/B 实证未做**
  （quality 双评审 P2 指出证据链缺）——现按负载敏感族处置（隔离重跑绿即过）；若确定性复现须先
  A/B 定性再归 flake 或立缺陷（禁无实证定性）。

- 2026-11-03/04（Y1c T30b 演练批登记③——drill --cutover 退出期噪声）：演练装置收尾 summary
  打印后 provider WS 清理竞态偶发噪声栈（演练已达终态、判据面全绿）；影响面=进程退出噪声非判据面。
  处置=不阻断（装置产物已定）；若后续复现于判据期再行登记升级。


- 2026-11-05（Y1c T32 收口批登记①——满载池轮三处；quality 双评审 P1 台账落位）：T32 六 commit
  满载窗观察=①web ThemeToggleButton.test.tsx 2 例高载池轮红（满载两轮后单跑+连跑两次 2/2 绿
  ——收口批定向复取证 2/2）②api order-no.spec ③api managed-redis.spec 满载偶红（定向单跑绿；
  收口批复取证两文件 10/10）。三处零代码交叠=工具域/通用域文件 T32 链零触碰。处置=隔离重跑绿
  即过（负载族同款口径——禁以环境态调阈值）。

- 2026-11-05（Y1c T32 收口批登记②——t27 int 红② standing red 复合定性+根修归档）：collab-
  maintenance.t27.int「红② FAILED 只读维持跨重启」expected 2 to be 1=T31 演练批残留 1 行 FAILED
  MaintenanceOperation（t31-vac 夹具、created 2026-11-04T13:15Z 先于 T32 链）× resumeActiveOnBoot
  全局域计数（boot 语义正确）×测试绝对值断言——环境残留×测试隔离缺陷复合（quality 员 PG 实测
  1+1=2 精确吻合+clean HEAD 同红=非 T32 回归）。**根修已落（本批）**：①断言改紧前基线等值
  （判别性双向亲证：残留在库旧断言红 2≠1/新断言绿 2=2——清残留后 14/14）②装置 cleanupFixtures
  补 maintenanceOperation 清理面（防复发）③残留行已清（演练证据在 t31-fault-drill.txt 不依赖 PG 行）。

- 2026-11-05（Y1c T33 收口批登记——t9-actor 临时目录清理族复发扩枚举）：T33 收尾满载轮
  collab-project-actor.spec（t9-actor）临时目录清理用例单红——同族先例=2026-10-24 ENOTEMPTY 条
  （同套件同根因：Windows rmdir×mkdir 竞态窗）。单跑 23/23 绿（implementer 收尾批）+quality 员
  定向复核绿。处置=隔离重跑绿即过（Windows fs 竞态族既有口径）。

- 2026-11-05（Y1c T34 发布门批登记——t25 族 verify:full 背靠背满载轮三击实录）：T34 verify:full
  终跑窗 run2/run3 连续两轮 web-test 唯一失败=t25.spec mr1-2（60s 超时）+单文件隔离一次 mr4-1
  成员轮换红（24/25）——族内成员轮换形态与 2026-10-28/11-03 两条登记吻合；逐例 -t 隔离双绿
  （mr1-2+mr4-1）=环境态定性成立；run4 冷却后 31/31 全绿（web 4157/4157 族未复发——T24 终验/
  T28 复击「背靠背满载轮冷却后 PASS」同款先例）。处置=冷却重跑全链（本窗已达成单次连续全绿）；
  根修（文件内用例间状态隔离）维持 Controller 裁定项（T28 出口复核窗呈报承袭——本卡不越权）。

- 2026-11-05（Y1c P4 CI 终验批登记——两族 CI/本地双面复发实录+CI 侧处置形态首立）：确认点⑤签认
  后 push 终验窗。①t25 族 CI 面复发：run #84 web-test 唯一失败=t25.spec 三例（closeout-1/closeout-
  2c/mr1-2）——#80 同位绿（池序非确定性）+本地 verify:full 同窗 t25.spec ★b1-1 单例红；族内成员
  轮换形态与 10-28/11-03/11-05(T34) 三条登记吻合。②ThemeToggleButton 族本地复发：本机 verify:full
  web-test 2 例（getByRole 多元素）+全套隔离复跑 1 文件 2 例红→定向连跑 2/2 绿（T32 登记①形态
  原样）。处置=CI 侧首立 rerun-failed-jobs（隔离重跑绿即过——台账「隔离重跑」处置的 CI 等价形态，
  run #84 attempt2 终态补登 t34-release-gate.txt【七】）；本地侧冷却+定向双绿维持既有口径。两族根修
  维持 Controller 裁定项不越权（t25=文件内用例间状态隔离；Theme=高载池轮）。
- 2026-11-05（Y1c P4 CI 终验批补登——t25 族 CI 确定性定性升级）：#84 test job attempt1/attempt2
  （fresh runner×2）同三例复现（closeout-1/closeout-2c/mr1-2）——CI 慢机形态=确定性红非池序轮换
  （本地间歇面维持池序定性）；断言形态=provider 实例同一性未换新+排程计数 2≠1（时序敏感）。
  影响面=verify 链 [19/31] web-test 恒红（CI 侧）——**根修（文件内用例间状态隔离）优先级上调
  建议：CI 阻塞性**（required check=collab-core 不受影响；本地 verify:full 经定向复跑口径可全绿）。

- 2026-11-05（Y1c t25 族根修销案——提前开窗 2026-11-05 用户裁定）：根修落地 b313c033=①runtime
  resyncFull 会话同一性守卫（悬挂真异步链跨用例/跨卸载复活会话——CI #84 两 attempt 同三例确定
  性+本地红锚 29ms 同签名「expected 2 to be 1」机制坐实）②spec 固定窗族泵改造（closeout-1 重建
  等待+b1-1/b4-1/逃生口三循环+b4-1 resume 尾——pumpUntil 确定性排水）。验证=t25 文件 5/5 连跑
  26/26+全 web 池 t25 零红+**CI #87（b313c033）push run 全绿——test job 自 #75（2026-10-23）以来
  首绿**（doc-gate/test/gitleaks/collab-core 四 job success）。本族历史登记（2026-10-27 T27 首登/
  11-03/04 T30b 扩枚举/11-05 T34 三击/11-05 CI 终验两批）全部销案归档；ThemeToggleButton 族
  （T32 登记①）维持登记——本地高载形态、CI 未红，不在本次开窗范围。

- 2026-11-05（Y1c ThemeToggleButton 族根修销案+specb-perf A/B 收口）：①Theme 族机制解剖（webfull1
  实录+CI #78 签名比对）——test1=**墙钟超时**（满载池 CPU 饥饿下 5820ms＞5000 默认，非断言红）；
  test2 多元素=超时弃测后**被弃异步体迟到续跑**（vitest 不杀 promise——`await import→render()` 迟到
  落进下一用例窗、读的恰是 test2 的 localStorage='light'→注入第二个同 aria 按钮）。修=testTimeout
  20s 文件级带宽（t25/mr1-2 60s 先例）；RTL afterEach 清理救不了迟到注入（清理先于迟到体）——不做
  无证据基建改动。验证=全池 382/382 ×2 连跑全绿。②specb-perf「reconcile≤5ms」A/B 收口：clean HEAD
  （已提交态）静机 gate 定向 ×3 全绿——2.8/2.5/2.2ms（峰值=预算 56%）+历史独立跑 2.8ms 同值→
  **「clean-HEAD 不复现」定性成立**，超限观察=负载窗环境态，5ms 预算冻结维持、处置（隔离重跑绿
  即过）维持。v4.1 基线对照腿=worktree 环境受阻观察（gate-managed dist 对同库同凭证 401 而同树
  tsx 源码 201——dist/src 运行时差异待专窗；非 perf 信号，A/B 核心结论不受影响）。
- 2026-11-05（Y1c t25 泵化收净批补登）：6141f387 CI 红 [19/31] :206 4412 用例（provider 同一性）=前批
  （b313c033）漏扫的第六族成员——该文件「resync 重建完成」语义的固定 50ms 窗共六处（红①/4412/清零
  ×3/9b 竞态/M-R2 salvage），本批全改 pumpUntil；四处「导出闸悬挂窗内」语义位（closeout-1/mr1-1/
  mr1-2/iso-1）保留。终局=**0372904b push CI 四 job 全绿**（test job CI 面二连绿——t25/Theme 两族
  彻底销案）+t25 文件 5/5×26/26+tsc 0。
- 2026-11-07（服务器窗部署 preflight 登记）：collab-spool-wal.spec C1①「gap 段收养后 peek=裁定前缀」
  于 deploy.sh preflight verify full 满载轮红一例（02:5x——web 池背靠背后 api 池起步负载态）；同码
  隔离跑 2/2 绿+全文件连跑 48/48×2 绿（00:45 出口门 verify FULL 同码 31 步亦全绿）；归因=该用例族
  标题即含「fsync 时延失败尾」——文件系统时序敏感面在满载窗放大（与 Y7 硬阈 coalesce/rate-gate
  pollUntil 同族口径）；处置=复现时单独复跑收口（禁以环境态调阈值/不动判据）。
- 2026-11-07（服务器窗部署 preflight 登记②——同夜第二例同族）：collab-spool.service.spec W21
  「adoptSilentForeignSegments(0) mtime 静默后收养」满载轮红一例（expect [] length 1 got 0——03:17
  deploy#3；同码隔离跑 30/30 绿+00:45 出口门 verify FULL 同码全绿）；与同夜 C1① 同族=段收养
  mtime/fsync 时序窗（ms 边界竞态——写入与 stat 同毫秒时 NTFS mtime 取整可后移一 tick）；归因口径
  同台账 Y7 coalesce/rate-gate 行=环境负载态非回归；处置=复现时单独复跑收口（禁调阈值/不动判据）。
- 2026-11-07（服务器窗部署 gate-collab 观测——台账 2026-11-03/04「未定性」行第三次观测）：
  specb-perf reconcile max=5.100ms（retry 5.500ms）vs 冻结预算 5ms（v3.16 终裁 58②数字冻结）——
  首开 1622ms≪15s+零差异订阅回调=0 双绿（「先证伪零差异短路」前置已过=短路在位，超限=全表遍历
  成本边际）；同机同夜 deploy#7 gate-collab 全绿（≤5ms 过）+deploy#9 两试 5.1/5.5——满载后热机
  边际形态与非定性先例一致（隔离跑须 gate-collab.mjs 形态——spec 头注 ECONNREFUSED 3100 预期）；
  处置=复跑收口（禁调冻结预算——脏域优化不做=plan 终裁；定性归后续 nightly 观测面）。
- 2026-11-11（改档部署 preflight 登记③——同夜第三例）：collab-upgrade.spec T2「Origin 校验真连
  onUpgrade socket 直写」满载 api 池轮红一例（改档部署 verify full [20/31]）；同码隔离跑 15/15 绿
  +同夜此前 verify FULL 多轮全绿；同族口径=真连 socket 时序窗满载放大（与 spool 族两例/Y7 coalesce
  同判——环境态非回归）；处置=复跑收口（禁调判据）。
- 2026-11-13（C1-4 独立全链复核登记）：collab-rate-gate.spec 两例满载并行下红——「红门⑧-b（128KB
  档真 refill——60KB 帧）pollUntil timeout 10s」与「bytes 桶持续超速率滴灌」30s 用例超时（verify
  full [21/35] api-test-heavy；同窗有另一评审代理并发跑 int/DB 负载）。同文件隔离复跑 9/9 绿
  （8.2s，05:42 本机）；同族口径=该 spec 的 ms 级 pollUntil/时序窗在满载态放大（依次承 2026-10-27
  T24 行与 Y7 coalesce/soak 行）；处置=复跑收口，禁调阈值/不动判据。
- 2026-11-13（C1-5 出口 verify full 登记——t9-actor 族第三次复现）：collab-project-actor.spec
  「per-connection 入站排队字节上限：2×ss2FrameGate 超限 → close 1009」verify full [20/36] api-test
  单红，失败签名=**ENOTEMPTY: directory not empty, rmdir `%TEMP%\t9-actor-*`**（用例收尾目录清理竞态，
  非断言面）——同族先例=2026-10-24 首登/2026-11-05 T33 复现条；文件隔离跑 23/23 绿（5.3s）定性环境态
  非回归。处置=隔离重跑绿即过；C1-5 变更面（scripts/ gate+int spec+docs）与本 spec 零交叠。
- 2026-11-13（C3b-3 spec 评审补登——申报无凭转正式登记）：collab-lifecycle-observer.t26.int.spec
  两用例（「两项目同 nodeId 不互串」/「wal-append-failed」）于实现者红测阶段全 int 池满载轮红一例
  （实现者申报隔离复跑 16/16 绿但未落盘未登记——spec 评审 P1-2 指出无凭）；族先例=2026-10-28 台账
  原条目同套件同两用例（复发第三次）；本登记收口证据=评审收口后全 int 池重跑 719 passed+9 skipped
  （728 总）全绿含 t26（18:53-18:58，.verify-logs/c3b3-media-reference-r2.log——同码同库）；
  C3b-3 变更面（media-reference/registry/门㊴/size 锚）与 t26 DeliveryFence 域零代码交叠；
  处置=复现时单独复跑收口（禁调判据——承 2026-10-28 原条目口径）。
  **2026-11-15 指针**：同 TD-33/C1a 核销（写路径 rmdir 清零+boot GC）；ENOENT 形态观察期=push CI 绿+无复现。残余文件级交叉见 spec §7.1。
- 2026-11-17（素材恢复批 push CI 登记——rate-gate 族第三击·CI 面首击）：collab-rate-gate.spec
  三例（红门⑧-b 128KB 档真 refill/bytes 桶持续超速率滴灌/msg 桶瞬时超限）于 run #43915807514
  attempt1 满载 heavy 池轮红（api-test-heavy [21/36]；CI runner 慢机形态——msg 桶腿为本族 CI 面
  首次扩枚举，本地历击未见）。定性证据=HEAD d0472a78 本机 heavy 隔离复跑 9/9 绿（11.1s）+批变更
  面（material restore/GC claim 谓词/quota lockTeamQuota）与速率闸域零代码交叠；族先例=2026-10-27
  T24 首登/2026-11-13 C1-4 复现（同两例同处置）。处置=CI 侧 rerun-failed-jobs（P4 首立形态）——
  attempt2 test job success 全绿收口；禁调阈值/不动判据。

- 2026-11-19（Y2 批 push CI 首推登记——spool 族 CI 面第二形态）：collab-spool.service.spec
  「干净分支收养」adoptSilentForeignSegments 返回 [] 用例于 run attempt1 红一例（11ms fail）；
  定性证据链=同 job 首推（7dcafe6e CI）绿+本机六跑全绿不可复现+CI 日志逐行静态排除全判据
  （buildOwnerName sanitizeHost/hostKey 在 CI runner hostname 形态下恒一致；PidSeamSpool 覆写
  isPidAlive 恒 false；silentMs=0 恒过 mtime 判）+邻近日志仅 recoverScan 用例两条外来段跳过
  WARN（前一用例正常输出）。零代码交叠=5fc71e0b 零触碰 spool 面。族先例=2026-11-07 服务器窗
  两例（同函数 mtime/fsync 时序窗——NTFS 取整可后移一 tick；CI 形态=返回空而非 rmdir 竞态）。
  处置=CI 侧 rerun-failed-jobs（rerun① 73/73 转绿）——偶发定性成立；同族再红先单跑归因、
  连续三红升级调查；禁调判据。
  **2026-12-04 复击中（21dee372 run attempt1·CI 面第三击）**：同函数同断言 expected [] length 1
  got 0（「干净分支收养」:745）attempt1 红、attempt2 即绿消；同码前推 b0be4991 run test job 绿
  ——窗口敏感性维持，处置照旧。
  **2026-12-05 CI 面第四击（37542d0d run 47530970989 attempt1）**：同函数同断言同标签（「干净分支
  收养」:745，expected [] length 1 got 0），池 330 文件 329 passed/1 failed、collect 139.47s；
  提交为纯台账笔（`37542d0d` 只增本文件 11 行）、与 3aa6ff12 同构零代码差异——**连续第二笔
  markdown-only 提交各红一例（前者 Y7 coalesce、后者本条）**，两族均在册、形态均为满载池窗口。
  隔离形态判定=本机连跑 3/3 绿（30ms/39ms/29ms，全文件 73 tests 1 passed/72 skipped 定向跑）。
  attempt2 已受理（rerun-failed-jobs HTTP 201）。**处置照旧=rerun 收口、禁调判据**；该族自 2026-11-19
  首登起已有「同族再红先单跑归因、连续三红升级调查」条款，本次为第四击且**每击隔离均绿**——
  维持偶发定性，但若第五击出现，建议与 Y7 coalesce 的预算根修窗合并评估 CI 池负载面。

- 2026-11-19（Y2 批 push CI 登记②——bench-load-smoke CI runner 磁盘争抢首例）：
  bench-load-smoke 硬门 2 项于 rerun① 红（WAL fsync p95=50ms>20ms+慢项目隔离 p95=215ms）——
  GitHub 免费档 4C runner 磁盘争抢形态；先例=批末环境事实「bench-load-smoke 必须安静环境跑」
  （本机三池并行抢同 PG 库 convergence/replaySuperset 假红——安静重跑硬门全过）。处置=CI 侧
  rerun-failed-jobs（rerun② 全绿收口）；同族再红先安静环境单跑归因、连续三红升级调查；
  禁调硬门阈值（fsync/隔离 p95 预算口径冻结）。
  **2026-12-05 CI 面第二击（37542d0d run 47530970989 attempt2·同 run 的 api-test 已全绿 3490/3490）**：
  `walFsyncP95: 100 vs 阈值 20`（[BLOCK]）+ `walFsyncP99: 250 vs 预算 40`（WARN:band），
  机器=linux/x64 4C/16G、sustained-disk 场景 105.8s；同 attempt 的 4 个 heavy spec 12/12 全绿
  （soak/heartbeat 链路无异常）、场景墙钟与首击（2026-11-19）同量级。形态=纯磁盘争抢，非代码面
  （本次提交为纯台账笔 `37542d0d`，零代码差异）。处置照旧=rerun-failed-jobs（attempt3 已受理
  HTTP 201）；禁调硬门阈值。**两族（Y7 coalesce / spool 收养）与 bench 硬门在连续两笔
  markdown-only 提交上各红一次=CI 免费 runner 负载面整体劣化的信号**——建议下一个独立窗口
  统一评估 runner 档位（larger runner）与三族豁免口径，而非逐族调判据。

- 2026-11-20（Y3 批本机全量池登记——collab-project-actor 背压超时偶发）：collab-project-actor.spec
  「per-project 写入背压」用例于 T8 全量池首跑超时红（30s 档全池并行形态）；定性证据=单跑该文件
  23/23 绿+复跑全池 316/3385 全绿+与本批 diff 零 import 交集（collab actor 域零触碰）。族先例=
  2026-11-19 T6 时点 canvasIntents.t17 模块加载竞态（同族=本机全池并行时敏面）。处置=全量池重跑
  即绿；同族再红先单跑归因、连续三红升级调查；禁调判据。

- 2026-11-20（Y3 批本机登记②——canvasIntents.t17 模块加载竞态）：canvasIntents.t17 恢复拒绝
  用例族于 T6 全量池单次红（RecoveryDenyTracker is not a constructor）；定性证据=stash 隔离复跑
  绿（非 T6 diff 引入）+单次运行 26/26 绿。族属=本机全池并行时敏面（模块加载竞态）。处置=重跑
  即绿；同族再红先单跑归因、连续三红升级调查；禁调判据。

- 2026-11-23（Y5 基线门 v12 回填批——**超时预算根修非 flake，登记史留档**）：api managed-redis.spec「authPrisma 纳管——AuthModule.onApplicationShutdown 断开」满载池轮连续四轮 15s 超时红（verify full run2/3/4+单池探针轮；隔离复跑 4.5s 绿）。升级调查（连续三红触发）：本例**非间歇环境 flake**——`auth.ts` 动态 import 链冷启探针实测 8.1s（`@sentry/nestjs` 2.2s + better-auth 1.5s + Prisma/team bootstrap 链），15s 窗为 2026-10-13 `4fc1d8b9` 按 305 文件池定档；Y4a/Y4b 后池 305→318 文件，满载争抢下确定性超窗。**处置=预算上抬 15s→30s**（`4fc1d8b9` 同款先例：断言语义零变化；本条首登的「隔离重跑绿即过」临时定性作废）。教训：负载族处置「重跑即绿即过」在**连续同例红**面前须按台账纪律升级调查——本例若按首登口径第三轮就收场，会把确定性预算红误留为长期假 flake。

- 2026-11-26（Y5 三钉收尾批 push CI——bench-load-smoke 同族第三击）：verify 链 [22/36]
  bench-load-smoke 硬门 1 项红（WAL fsync p95=100ms>20ms+p99 250ms 软带劣化——GitHub 免费档
  4C runner 磁盘争抢形态）。族先例=2026-11-19 Y2 批首例（p95=50ms+慢项目隔离同红）与
  collab.gateway.spec 同日登记——本击零代码交叠（收尾批仅 web 侧 runtime/spec/census 三钉，
  api 面零触碰；全测试批次先于 bench 全绿：web 402 文件+api 319 文件+heavy 12 例）。
  处置=CI 侧 rerun-failed-jobs（同族先例 rerun 即绿）；连续三红升级调查；禁调硬门阈值。
  **2026-12-05 连续两笔 CI 面（第三、四击，升级调查已执行）**：①`37542d0d` run 47530970989
  attempt2 `walFsyncP95: 100 vs 20`+p99 250（WARN:band），同 attempt 的 api-test 3490/3490 全绿、
  heavy 12/12 绿、sustained-disk 105.8s；②`1ad959de` run 47537559995 attempt1 `walFsyncP95: 50 vs 20`
  +p99 250，api-test 3490/3490 全绿、sustained-disk 105.4s。两笔提交均为纯台账笔（零代码差异）。
  **升级调查（连续三红纪律）结论=隔离归因成立、维持「环境态非回归」定性**：本机安静环境
  同档 `--profile smoke --confirm` 实跑 **硬门全过**（win32/20C32G，cold-load 28.8s、
  sustained-disk 105.1s——场景墙钟与 CI 同量级，排除代码面劣化）；阈值 20ms 出自
  `scripts/lib/load-bench-verdict.mjs:15`（spec §9.4 冻结口径，改动=有意识动作），
  **处置=rerun 收口、禁调阈值**（两 run 的 attempt 后继均全绿：47530970989 attempt3、47537559995
  attempt2 五必过 job 全 done）。
  ★**升级信号（非本族单独问题）**：2026-12-05 当日 CI 在全为 markdown-only/doc 提交上撞出
  **四族**在册红——Y7 coalesce 20s 超时（两击）、spool 收养（一击）、bench 硬门（两击）、
  collab-binding 败方 409≠400（一击）。四族共同点=满载池/4C runner 磁盘争抢，且每族隔离均绿
  （含 collab-binding 26+3 连跑）。这不是某一族的缺口，是**免费 runner 负载面当日整体劣化**。
  2026-12-06 裁定：**四族判据全部冻结**（Y7 coalesce 20s、spool 收养、bench fsync 20ms、
  binding 败方 400），下个独立窗口统一评估 **larger runner 或 CI 面豁免**——评估对象是 runner
  负载，**禁逐族调判据**；Y7 预算根修窗保持打开，但不在该窗改 20s，并入同一次评估。

- 2026-11-30（新机首装 gate-collab 暴露——**非 flake：Y4a 批漏删的陈旧用例**）：`apps/web/e2e/collab-recovery.e2e.spec.ts` 的 **S7 用例**（编辑器打开→杀 API→编辑触保存失败红点→重启重试回已保存）断言的 `data-testid="save-state-dot"` 已在 Y4a 批 commit `283446c9`（REST autosave 退场——`EditorTopBar.tsx` 头注明载 SAVE_DOT 状态点与 onManualRetry 随链删除）中整链移除；`editorStore.test.ts` 同批断言 `saveState` 为 undefined。该用例最后一次改动=2026-10-11 `59734a13`（Y0b-3），Y4a 删除 SAVE_DOT 未连带退役。**为何长期未暴露**：CI `e2e-collab` job 是 `workflow_dispatch`-only（`if: github.event_name == 'workflow_dispatch'`），从不随 push 自动跑；本地 `deploy.sh` preflight 的 gate-collab 才每次执行。**处置**：按用户裁定删除 S7 用例整块（注释头+测试体）——删除后全套 gate-collab 复跑验证 S8/S9 等其余用例不受影响；helper（killApi/startApi/currentNodeIds/waitForNewNode/addNodeViaMenu）均有其他用例引用，零孤儿。**同类风险**：Y4a 若还有别的 e2e 依赖已删 testid，只会在下次 gate-collab 暴露——登记在此供后续排查。

- 2026-12-02（admin-ops 批 push CI——**非纯 flake：耗时断言顺序偏置，已根修**）：
  `apps/web/src/stores/projectCanvas.increment.test.ts`「带复用投影短于同夹具全量重建对照」
  同一行（:248 `expect(reuseMs).toBeLessThan(fullMs * 1.5)`）在 CI 三次运行里红两次
  （比值 1.59× / 2.11×），另一次是同文件族外的 `canvasStore.t25b-binding` + `CanvasView.theme-perf`
  两例（本机全量重跑 403/403 绿、单独跑 3/3 绿）。升级调查（连续三红纪律）结论：
  **该用例测量方法有结构缺陷**——复用路径先跑（冷 JIT）、对照路径后跑（已热），偏置方向恰好
  抬高比值；作者自记量级=复用 0.9ms/轮 vs 对照 0.7ms/轮（比值 1.29，对 1.5× 界只剩 16% 余量），
  4 核 runner 上任一负载/GC 窗落在单侧即击穿。零代码交叠证据=该文件最后一次改动
  `89f41bf0`（2026-11-18，Y2 批），本批 13 笔零触碰 web canvas 域；本机三连跑全绿。
  **处置=根修测量方法而非放宽判据**：预热双路（`runReuse(); runFull(); runReuse(); runFull();`）
  + 交替计时（单循环 20 轮，两路各自 `performance.now()` 计时），1.5× 量级界与语义不变
  （`1f0a24c8`）。修复后实测量级 0.79–1.19（约 21% 余量），目标文件 5 连跑全绿。
  教训：串行两段式微基准在共享 runner 上必有顺序偏置——凡「A 是否快于 B」类断言，
  必须预热+交替，否则单侧负载窗即假红。同族再红（同用例）→ 改 per-path 中位数，禁调 1.5× 界。

- 2026-12-02（admin-ops 批 CI 第三红——**非 flake：测试桩未抽干 stdin，SIGPIPE 抢跑**）：
  `scripts/deploy-sh-bits-only.test.mjs` C1 用例（install 的 ssh 桩 255 ⇒ 函数须非零退出）在 CI 红，
  actual 显示 `tar: Child returned status 141`（SIGPIPE）。根因=`ssh`/`scp` 桩只解析参数立即返回，
  不消费 stdin；`tar czf - | ssh …` 形态下上游 tar 写已关闭管道即 141，`set -eo pipefail` 抢在
  `pnpm install` 判断之前中止，断言自然落空。本机小夹具 tar 常在桩退出前写完，故 18/18 恒绿；
  CI 快机必现。零代码交叠（该文件最后改动 `ce62f8bd`，Y7 批；本批未触 deploy 面）。
  **处置=修测试装置**（`bb601554`）：桩首句 `cat >/dev/null 2>&1 || true` 抽干 stdin，断言零改动；
  5 连跑绿。教训：凡 stub 会被 `cmd | stub` 管道使用，必须显式抽干 stdin，否则 SIGPIPE(141) 在
  快速环境上会先于被测逻辑触发。

- 2026-12-04（gate-collab 六例红批 push CI——collab-binding 并发超限档 CI 面首击，**机制未证**）：
  `collab-binding.int.spec.ts:579`「★并发超限恰一笔过门」于 run 47174889353 attempt1 红
  （int 池 1008/1009 唯一红，断言 `expected 409 to be 400`——败方应得配额超限 400，实得 409）。
  定性证据链=①attempt2（rerun-failed-jobs，fresh runner+fresh PG）全绿；②本机同码同库
  26 连跑不可复现（全文件 5 轮 105/105+单用例 20 轮全绿）；③批 diff（gateway 广播/feed 节流/
  web 投影/锚表 manifest）与粘贴受理链（binding controller/配额门/槽写）零代码路径交集；
  ④前一推 `9c61910a` 同 job CI success。**机制如实标注=未证**：409 三可达分支中
  BIND_COMMAND_MISMATCH（两腿 commandId 不同）与 BIND_COMPLETION_CONFLICT（两腿各建各行）
  被结构性排除，唯一 code-coherent 分支=SLOT_OCCUPIED（败方过门后槽上撞车）——但 Team 行
  已播种（spec :383）+lockTeamQuota FOR UPDATE 锁真行，READ COMMITTED 串行化下双过门
  理论不可达；锁逃逸具体机制 attempt1 日志无法唯一确定（BusinessException 不经 Nest logger，
  日志无 errorCode 留痕）。**再红取证升级路径**：int.json artifact 的 failureMessages 不含
  reason.errorCode——若再红，先加一行测试断言消息打印 reason.errorCode（SLOT_OCCUPIED vs
  BIND_COMPLETION_CONFLICT 分支定性，测试面小改另行裁定），禁凭推断升级。
  处置=CI 侧 rerun-failed-jobs（P4 首立形态）——attempt2 success 已收口；同族再红先单跑归因，
  连续三红升级调查；禁调判据（败方 400+恰一过门语义不动）。
  **2026-12-05 第二击（0cdd8bee run 47542878460 attempt1·collab-core job）**：同用例同断言
  `expected 409 to be 400`（int 池 1010/1011 唯一红）。★按上文「再红取证升级路径」执行第一步=
  本机隔离连跑 **3/3 绿**（该用例 21 tests 1 passed/20 skipped，三次均过）；attempt2 fresh runner
  **collab-core success**。**errorCode 取证打印尚未加**——那需要改 `apps/api` 的 int spec
  （一行断言消息打印 `reason.errorCode`），会使六份 manifest 认证整批失效，属「测试面小改
  **另行裁定**」范围；**未获裁定前不加**。现状=第二次同签名红、隔离两轮均绿（首击 26 连跑、
  本次 3 连跑），维持偶发定性。
  **2026-12-06 裁定：errorCode 取证打印不加、不单发。**两次同签名（`expected 409 to be 400`）、
  隔离 **26+3 连跑全绿**、两次 rerun 收口，维持偶发定性，400 语义不动。打印跟下一次 `apps/`
  冻结与六份 manifest 重认证走——理由唯一：`check-gate-evidence.mjs` 把 `apps/`、`packages/`
  **整树**算生产漂移，多印一个 `reason.errorCode` 即令六份认证一起失效，而这一行只在下一次
  CI 再红时才有信息。**窗口打开前第三次同签名红仍先隔离**：隔离绿则 rerun 收口、打印继续等窗口；
  隔离也红则**停掉 flake 处置、另开机制调查**（那时才有理由动这行测试，且因碰 `apps/api` 仍走
  规格确认）。**四族判据全部冻结**（Y7 coalesce 20s、spool 收养、bench fsync 20ms、binding 败方
  400），下个独立窗口统一评估 **larger runner 或 CI 面豁免**——评估对象是 runner 负载，不是逐族
  放宽；Y7 预算根修窗保持打开，但不在该窗改 20s，并入同一次评估。
  （同口径先例=本台账 `collab-pg-breaker` 故障腿条目：int spec 小改跟下一次 `apps/` 冻结走。）

- 2026-12-04（批 A exec 错误投影批末 verify full 登记——t25b-binding + theme-perf 合成行，本族
  **第二次**）：`apps/web/src/stores/canvasStore.t25b-binding.spec.ts`（断言 `expected +0 to be 1`）
  与 `apps/web/src/pages/canvas/components/CanvasView.theme-perf.test.tsx`（30s 超时）于 20 核满池
  全量轮红；定性证据=两例单跑均绿 + 限线程全量绿（`--poolOptions.threads.minThreads=1
  --poolOptions.threads.maxThreads=6`，405 文件 4381 passed/5 skipped）+ 与批 A diff（exec 投影/
  fake 物化/付费队列门禁）零代码交集。族先例勘正=2026-12-02 同文件登记行的处置对象是 increment
  微基准根修，仅在其旁证里点过这两例、**不构成本两例的处置**，故本行为第二次独立观测。
  处置=隔离重跑绿即过，禁调超时。

- 2026-12-04（批 A exec 错误投影批末 verify full 登记——ModelsPage / PlansPage 首例）：
  `apps/web/src/pages/admin/pages/ModelsPage.test.tsx`（2 例）与 `PlansPage.test.tsx`（1 例）同轮
  20 核满池全量轮超时红；定性证据=单跑均绿 + 限线程全量绿（同上 405 文件 4381 passed/5 skipped）+
  与批 A 零代码交集。既有 admin 族行（2026-10-28 T28 出口登记）=TeamPage/TeamBillingPage/
  TeamSidebar/AdminLayout，**不含这两页**——本行为首例。处置与上一行相同=隔离重跑绿即过，
  禁调超时；**连续三红再升级**。

- 2026-12-05（`deploy.sh full` 部署 `3fdee5cc` 首跑 preflight int 段登记——collab-pg-breaker 故障腿
  **首击**）：`apps/api/src/modules/collab/collab-pg-breaker.int.spec.ts`「故障腿：真实连接失败装载→open
  （窗口判据经 gateway 真路径），gauge=1」于满载池红：20 次装载循环走完 breaker 仍是 `closed`
  （`expected 'closed' to be 'open'`，实测约 20.2s）。**用例超时是 60s，所以这是 20 次上限用尽，
  不是用例超时**。定性证据=①隔离重跑该 spec **4/4 绿**，故障腿 9.1s、**9089ms 时 open**（连接族
  样本在安静态约 9 次失败即聚满 5）；②随后 `pnpm verify` 37/37、int 单源链 **1011/1011 零 skip**，
  才建 `3fdee5cc` 收据（**未用 `--skip-preflight`**）；③与本次上线代码零交叠——首跑在 dist 切换前
  fail-closed 中止，服务器全程仍是 `8e3cbf56`，运行中的熔断器未被这次红测碰到。
  机制=故障腿在满载下会混出两类错误：连接初始化失败（无 code，消息回退「Can't reach database server」）
  进 30s 窗口，P2024 池等待只计 `failures_total{class="pool"}` 不进窗口；循环写死 20 次，池子忙时
  这 20 次里连接族样本不够 5 个，闸按设计保持 closed，断言就红。
  **处置写死=隔离重跑绿即过**。`BREAKER_WINDOW_MS`（30s）、`BREAKER_MIN_SAMPLES`（5）、
  `BREAKER_OPEN_RATIO`（0.5）和这 20 次上限都**不许因这一击改动**；P2024 继续只进
  `failures_total{class="pool"}`，不进推闸窗口。
  **再红判别**（先看两个计数）：connection 不到 5、pool 偏高 → 就是这一条，隔离重跑收口；
  connection 已经 ≥ 5 而状态仍是 closed → **停**，那是熔断器本身的缺陷，不按这条 flake 放行。
  **第二次同签名再红的修法=改测试不改熔断器**：故障腿把固定 20 次换成在现有 60s 预算内轮询到 open，
  断言保持三条（状态 open、gauge 为 1、connection ≥ 5），不把 P2024 算进推闸、不动那四个常量。
  该改动在 `apps/api` 的 int spec 里，会使当前六份 manifest 认证失效——**跟下一次 `apps/` 冻结与
  重认证走，不单独为它再发一版**。
