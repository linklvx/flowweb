<!-- doc-status: draft | created: 2026-12-03 | v1=初稿（Y7 §1.4 六例移交输入的现状取证；只定性不含实现方案）。v2=按实测重写——撤 v1 三处未经证实的机制推断。v3=T5b/r2 取证深化（selectedGroup 读作者缓存；buildCopyPlan 子未平移）。v4=修复批收口取证——S3 扩三层（模型 settle 竞态/通知两断线/节流丢弃）+§1.7 剥选同根（S3 :145 与 r2 :170）+§2 全表更新为已修态 -->

# gate-collab 六例红的取证 spec v4

> **一句话定义**：Y7 §1.4 把 gate-collab 的六条已知红移交「另立」。本文件记录**实测到的**每一例失败点与断言值，并把「已证根因」与「未证现象」分开标注。不写没验证过的机制。v4 起追加修复批的收口取证：每例的修法落地状态与复验实据（§1.6 三层链、§1.7 剥选同根）。

## §0 取证口径

- **环境**：本机 Windows，PG 5432 / Redis 6379 / MinIO 9000 在线，`apps/web/e2e/.auth/` 五个 state 在场。
- **全量**：`node scripts/gate-collab.mjs` 一轮 18.1 分钟 → **16 passed / 6 failed / 7 skipped**（retries=1 计入）。
- **隔离**：三条可疑用例单跑——`T2a` 红（3.4s）、`T5b` 红（13.4s）、`R2 命令链` 红（两 attempt 各 4.0m）。**全部是确定性失败**，不是负载抖动，`registered-flakes` 吸收不了。
- **7 例跳过**是文件头已记录的 `test.fixme`，不在本文件范围。

## §1 六例实测记录

### 1.1 `collab-specb-perf` —— 已证根因：调用已退役 API

```
Error: page.evaluate: TypeError: probe.reconcile is not a function
```

**证据链完整**：

| 事实 | 锚 |
|---|---|
| `attachSpecbPerfProbe` 现在只挂 `{ store, getDoc }`，无 `reconcile` | `apps/web/src/stores/specbPerfProbe.ts:20-27` |
| 该文件头注自述 reconcile 条目随 `reconcileGroupGeometry` 整删 | 同文件 `:6-7` |
| e2e 仍调用 `probe.reconcile(doc,'doc')` 三处 | `collab-specb-perf.e2e.spec.ts:57/58/64` |
| 生成该调用的提交 | `1ea5f2e9`（2026-10-05） |
| 删除 reconcile 的提交 | `89f41bf0`（2026-11-18） |

**结论**：spec 比被测 API 早六周，A3 落地那天起必然红；gate-collab 是 dispatch-only，没人跑过。

**锚的影响面**：该 case 四个锚中，②`reconcile≤5ms` 与 ③`零差异订阅=0` 的被测对象已不存在；①`首开预算 15s` 与 ④`拖拽帧 p95` 仍有效（与 reconcile 无关）。性能面的继任承载是 `apps/web/src/stores/projectCanvas.increment.test.ts`（Y2 第一片产物）。

**处置方向**：删 ②③ 两锚与三处死调用，保留 ①④。不删整个 case——那两个锚仍是有效判据。

### 1.2 `collab-specb-public` —— 已证根因：seed 写 `fileId`，服务端只读 `mediaId`

```
宫格缩略图未真实加载（naturalWidth=0）  期望 2 实得 0
```

**不是 MinIO 的问题**。Y7 §1.4 的原始定性（「需真 MinIO 对象，gate 固定 `MINIO_INIT=skip`」）**是错的**：`MINIO_INIT=skip` 只跳过 AppModule 启动期的 `ensureBucket`（`minio.module.ts:33-34`），不影响运行期 `generatePresignedGetUrl`。MinIO 在跑，`putThumbs()` 也真把两张 PNG 写进了桶。

**已证证据链**：

| 事实 | 锚 |
|---|---|
| seed 写入 `data: { status:'done', fileId: medias[i].id }` | `apps/api/prisma/specb-gate-seed.ts:161-162` |
| 服务端取媒体身份只走 `resolvePrimaryMediaId` | `video-work.service.ts:346-363` |
| 该函数只读 `data.mediaId`，无 `fileId` 回落 | `packages/shared/src/canvas/resolvePrimaryMediaId.ts:16-19` |
| 直接读 DB：`specb-public-canvas` g0/r0 快照的 `c1`/`c2` data 就是 `{"status":"done","fileId":"specb-thumb-1"}` | 本机实测 dump |
| 取不到身份 ⇒ `thumbnailUrls` 空 ⇒ 格子无 `thumbnailUrl` ⇒ `img src=undefined` ⇒ `naturalWidth=0` | 推导（同一函数的空表早退 `:351`） |

**为何是夹具缺陷而非产品缺陷**：真实画布走 `mediaId`（生成替代/放置都写它）；只有这个 seed 停在旧键。`fedb8ae6`（2026-11-19）改过同一文件（`schemaVersion` 3→4）却没改这里。

**处置方向**：seed 的 `fileId` → `mediaId`。一行。但它落在 `apps/` 下——**会触发 T34 六门重认证**。

### 1.3 `collab-specb-geometry` T5b —— 已证：`selectedGroup` 读作者缓存，而组只在渲染列表里

**隔离单跑**失败点固定为 `collab-specb-geometry.e2e.spec.ts:113`（`selectGroupAlone` 内），调用点 `:733`：

```
Error: expect(locator).toBeVisible() failed
Locator: getByRole('button', { name: /排列子节点/ })
Timeout: 10000ms
Error: element(s) not found
```

**诊断链**（四轮插桩，每轮都推翻了上一层假设）：

| 假设 | 诊断结果 | 判定 |
|---|---|---|
| 组没被选中 | 页面快照有「批量连线」按钮（其显示条件=恰一个选中的普通组） | 排除 |
| resize 后丢选中 | trace 显示失败发生在 resize **之前** | 排除 |
| `GroupToolbar` 的 `geo` 为 null | `hasInternalNode:false`，且 `renderNodes` 里有组（w=340,h=370） | 部分成立但不是根因 |
| RF 的 `nodeLookup` 缺组 | `rfNodeCount:2`，`rfPropsNodes` 只有两个 textInput | 是症状 |
| `onNodesChange` 发 `remove` 删了组 | 诊断从未触发 `remove` 批 | 排除 |

**决定性诊断**：`CanvasView` 的 `selectedGroup` 读的是 `nodes`（**作者缓存**），而诊断显示：

```
[selectedGroup-null] {"count":1,...,"allNodeIds":[{"id":"..._1","t":"textInput","sel":true}]}
[buildAuthorCache-no-group] {"ids":[{"id":"..._1","t":"textInput"}]}
```

**作者缓存里从头到尾只有 textInput，没有组**——而同一时刻 `renderNodes` 有 3 个节点含组（组能被点击、能被 RF 渲染）。DB 里的 doc 也确实有组。

**根因**：`selectedGroup`（`CanvasView.tsx:504-515`）从作者缓存 `nodes` 找选中的组，而组只在渲染列表 `renderNodes` 里。两者是 Y2 A3 的两份数据（D2），存在同步窗口——组刚建/刚 reload 时作者缓存还没含该组。`selectedGroup` 为 undefined ⇒ **整块工具栏不渲染** ⇒ 用户看不到「排列子节点/折叠/解组」。

**为什么 `AddOutputHandle`（+号）能出现**：它也读 `s.nodes`，但 `resolveAddOutputTarget` 的判据是「选中数 ≥1 且 type=group」——它读的是同一个 `nodes`，所以它也拿不到组。快照里的「批量连线」按钮是 `T5b` 之前某个状态残留的 DOM，不是当前状态（这条不成立，已从证据里移除）。

**处置**：`selectedGroup` 改读 `renderNodes`（RF 实际渲染的列表，选中态两份同源双写）。这与「工具栏显示与否应与画布上看到的选中一致」的语义相符。

### 1.4 `collab-r2-commands` 场景 1 —— 已证：副本组与源组精确重叠（子坐标未随组平移）

**隔离单跑**失败在 `:155` → `selectGroupAlone` 的 `:65`：

```
Error: locator.click: Test ended.
  waiting for locator('.react-flow__node[data-id="..._3"]')   // 原组
  ... <div ... data-id="..._4" ...> intercepts pointer events   // 副本组挡住点击
```

**已证根因（探针实证）**：`buildCopyPlan` 的闭包内子分支把子坐标**原样拷贝**：

```js
// copyPlan.ts:120-127
if (inClosure) {
  // 闭包内子：parentId=组副本 id、rel 原样；分镜组子 position 归零 {0,0}
  copies.push({ id: idMap.get(id)!, type: rec.type, parentId: idMap.get(rec.parentId!)!, ...base,
    position: storyboardChild ? { x: 0, y: 0 } : { ...rec.position } });
}
```

而顶层组副本加了 `offset`（`:145` `position: { x: absX + dx, y: absY + dy }`）。

**探针输出**（`packages/shared` 内跑真实 `buildCopyPlan`，输入 = gate 夹具形状的 auto 组 + 两子）：

```
CLOSURE [ 'g1', 'c1', 'c2' ]
COPY group     n1 parent=undefined pos={"x":375,"y":280}   ← 组 +40
COPY textInput n2 parent=n1        pos={"x":335,"y":330}   ← 子原样！
COPY textInput n3 parent=n1        pos={"x":695,"y":330}   ← 子原样！
```

**为何这是产品缺陷而非夹具问题**：

1. `position` 在 doc/cs 里是**绝对坐标**（Y2 A3 坐标域终裁——`deriveRenderCanvas:63-66` 把子 position 当 abs 用，`toDocRecords` verbatim 拷贝）。
2. auto 组的帧**完全由子 bbox 派生**（`deriveGroupFrame:182-187`：`mode==='auto'` 时 `calcGroupBounds(childrenAbs)`）。
3. 所以：组副本的位置（+40）**根本不参与**帧派生，帧跟着**没动的子**走 ⇒ 副本与源组**精确重叠**。
4. 注释里的「rel 原样」是 A3 之前的语义残留——那时子 position 是 rel，组平移自然带动子。A3 翻成 abs 后这条注释没跟着改，代码也没跟着改。

**后果**：任何「复制组」操作在 auto 组上产出精确重叠的副本，用户看到的是「什么都没发生」，且副本挡住原组的点击。这是线上可见的功能缺陷。

**全量轮的另一形态**（`:142` 差 180px、同轮 `:152` 节点数 3≠6）是**另一个问题**：B 端那一轮没收到这批写（连副本都没到）。两点无关，不要混为一谈。**v4 勘正**：`:142` 的 `Received: "translate(515px, 330px)"` 与 arrange 网格步长 180px 同值是巧合——515 是**加载段占位排版**的产物（c2 初始落位），335 是排列后位置；红因是 B 端根本没收到排列+副本这批写（同轮 `:152` 节点数 3≠6 佐证），不是「排列值写错」。根修子平移之后两形态是否都消除，以复验轮为准。

**处置方向**：闭包内子分支在非分镜档也要加 `dx/dy`（组平移带动子，abs 域下必须显式做）。**必须先写红测**：`buildCopyPlan` 输入 auto 组 + 两子，断言副本子位置 = 原位置 + offset。

### 1.5 `collab-specb-geometry` T2a —— 已证：断言依赖 A3 已撤掉的「让位即冻结」

**隔离单跑**失败在 `:472`（不是 `:470`——`expectChildAbsConverged` **通过了**）：

```
Error: expect(received).toEqual(expected) // deep equality
  - "h": 370,  - "w": 557
  + "h": 398,  + "w": 603
    "x": 495,  "y": 280

470 | await expectChildAbsConverged(pageA, pageB, c2);   // ← 这一行过了
471 | // A 帧仍冻结（让位硬规则：frozenFrames 组帧不随成员位移重算）
> 472 | expect(await groupFrame(pageA, groupId)).toEqual(frozen);
```

即：B 对 c2 的远端写**确实到达并收敛了 A**（`:470` 绿），但 **A 的组帧跟着成员位移变大**（宽 +46、高 +28）——而断言要求它逐位不变。

**已证（代码级）**：Y2 A3 之后，渲染列表重算只对**被拖节点本身**和 **resize 目标组**保留旧对象：

```js
// canvasCollabRuntime.ts:1502-1507
const gestureLive = new Set<string>();
if (sess) {
  for (const id of sess.draggingIds) gestureLive.add(id);
  if (sess.resizeTargetId != null) gestureLive.add(sess.resizeTargetId);
}
```

**被拖节点的父组不在这个集合里**。`canvasStore` 里的 `frozenFrames` 仍存在，但只被 `dragOriginOf`（提交数学）和 `emptyGroupSealFrame`（空组密封）消费，**不再被渲染派生读取**。Y2 spec D1 明写「禁止在内核输出之上叠一层『手势帧改写』」。

**结论**：T2a 的「A 帧冻结恒等」断言测的是 **A3 已撤掉的语义**——不是偶发，是结构性的。远端写一到，A 端 `applyDocToStore` → `recomputeRenderNodes` → 组帧按新成员重派生 → 帧变大。实测 +46/+28 正是组帧吃进了 c2 的新位置（c2 在 B 端被拖了 55.125×33.375）。

**用户裁定（2026-12-03）**：D1 是有意为之，**冻结不补回投影层**。核对依据：

- D1（2026-11-18 确认）把让位账本与同批仲裁零件一起删了，并写明 auto 组恒派生、`liveFrame` 只喂正在 resize 的 manual/storyboard 组、**禁止在内核输出上再叠一层手势帧改写**。
- `frozenFrames` 留下来只给提交数学（`dragOriginOf`）和空组密封用，没有渲染读者。
- 把父组塞回 `gestureLive`、用 `frozenFrames` 盖住派生帧，等于把删掉的让位焊回渲染出口。

**断言改法**：保持期判据写成「**帧 ≡ 当时 doc 成员集的 bbox+padding**」，用现成的 `expectFrameEqualsBounds`——不要只写「必须变化」。`:470` 通过之后、松手之前，A 的组帧等于「c1 仍在提交前位置、c2 已是 B 的新位置」这套成员的 bbox 加 padding。本夹具里 55.125×33.375 越出旧框，所以该帧与 `startDrag` 后捕获的 `frozen` 不等；**不等是这次的见证，但不断言 +46/+28 这两个数**。松手后「双端帧 ≡ bbox+padding」原样保留。

**不重开的两件事**：本地未提交的拖动仍走空 gesture 加被拖节点活对象，父组不跟手指走——那是 A3 落地时就定的覆盖层，不在本六例里补 D1 的折入。`T2e` 的「远端 manual 密封帧在保持期不改 A」是另一条谓词，全量轮没红；要动它先单跑取失败行。

### 1.6 `collab-recovery` S3 —— 已证：三层叠加（模型 settle 竞态 / 通知通道两断线 / 节流丢弃）

S3 是六例中取证最深的：v2 只取到第一层（模型补丁竞态），修复批继续深挖出**另外两层**——通知通道在生产接线下是死的（两条断线），以及活的通道上还有节流丢包。

**层一（v2 已证）：enqueue 被静默拒（model 补丁未落）**。`intent=null` 说明服务端没建意图行；配置面板 `fetchModels()` 回来后异步 `applyNodeDataPatch(nodeId, { model })`，补丁没落就 enqueue 会被服务端 validation 以「模型不存在」静默拒（`collab-recovery.e2e.spec.ts:139-141` 自记）。修法=settle 改事件驱动：轮询 `ModelSelector` 按钮文本从「选择模型」变成具体模型名（`ModelSelector.tsx:29`）——这是「model 已落 doc 且回显」的可见投影。3a/3b 两处都已换（`:145`/`:176`）。产品腿（enqueue 被拒应回显错误码）另立 spec。

**层二（v4 已证）：feed-hint 实时推送在生产接线下是死的——两条断线**。v2 的断语「通知丢失无害：心跳/次事件再追平」掩盖了一个前提——通知根本发不出去：

| 断线 | 机制 | 实据 |
|---|---|---|
| 断线 1 | `RuntimeFeedService` 原以 `@Optional() @Inject(CollabGateway)` 反向依赖 gateway；`CollabGateway → CollabMaintenanceService → RuntimeFeedService → CollabGateway` 是 ES 导入环，`nest start`（tsc→CJS）求值序下 token=undefined ⇒ Nest 启动日志 `Nest encountered an undefined dependency` 打出后抛 `UndefinedDependencyException` 被 `@Optional` 吞成 undefined ⇒ `notifySink` 永不装 | 修前 `output/gate-collab-s3-feeddiag.log`：`sink=false` 实证 + 启动警告 1 次；修后警告 1→0 |
| 断线 2 | `broadcastStatelessToProject` 遍历 `doc.connections.values()`——Hocuspocus 4.8 的 `Document.connections` 是 `Map<Connection,{clients}>`（连接对象为键），`sendStateless?.()` 静默零字节 | 修前 B 端 trace：job 启动后无任何 `events?after=` 增量请求；红测 `collab-feed-hint-broadcast.spec.ts`（修前 `spy called 0 times`） |

修法（依赖反转，根修）：feed 删 gateway 依赖，`CollabGateway` 尾参注入 feed 并构造期 `feed?.setNotifySink(...)`；广播改 `doc.getConnections()`。**forwardRef 已否**：真装配 spec 实测，被依赖者被打 forwardRef 标志后 Nest `resolveComponentHost` 对其余依赖方一律发仅带原型的半成品实例（`CollabResidencyService` 构造器即炸）。装配断言在 `collab-di-real-assembly.spec.ts`（修前红 `feed.notifySink is not a function`）。

**层三（v4 已证）：活通道上的前沿节流丢包——3b 残余红的根因**。层二修通后 3a 全过、3b 仍红 `:178`（`expectNodeLoading(pageB, nodeId2)` 30s 未捕获）。零成本取证闭合（上轮 gate 的 trace + PG 行，未跑新轮）：

```
PG RuntimeEvent（collab-gate-canvas，上轮 gate 残留）：
  seq 18  exec.status  节点1 error    00:16:54.731
  seq 19  exec.status  节点2 loading  00:16:55.122   ← 距 seq18 仅 391ms
  seq 20  exec.status  节点2 error    00:16:56.749

B 端 trace network（attempt1）：
  16:16:52.846  events?after=16
  16:16:54.734  events?after=18        ← 节点1 error 通知（窗外，扇出）
  （30s 内再无任何拉取）
  16:16:56.751  events?after=20        ← 节点2 error 通知（距前沿 2.0s，窗外）
```

`notifyProject` 的节流是「前沿+丢弃」：seq19 的 `notifyProject` 落在 seq18 通知的 1s 窗内被整条 `return`，无尾沿补发；B 的增量拉取把 seq19+seq20 **同批拿到**，`生成中` 短暂闪过但 100ms 采样轮询在两事件间无机会命中 ⇒ `expectNodeLoading` 红。retry #1 的形态反证同机制：时序抖开后 loading 通知落在窗外，B 捕获到 loading，红点移到 `:186`（intent=FAILED——kill 慢于 fake 完成）。次选假设（B 端 `syncing` 飞行中丢唤醒）排除：若通知发出，B 在 `:55` 必有拉取，而 trace 里没有。

修法（根修）：`notifyProject` 改**尾沿合并节流**——前沿立即扇出并起 1s 窗，窗内到达不丢只挂起，窗到期补发一次（取补发时刻 `latestFeedSeq`，窗内多事件天然并成一个水位；定时器 `unref` 不养事件循环）。红测 `runtime-feed.notify-trailing.spec.ts` 四例（修前 2 红 2 绿）。修后 S3 隔离 PASS（`output/gate-collab-s3-trailing.log`）。

**未修（另立，已定性）**：`COLLAB_FAKE_AI=1` 的 fake 产物 `/mock/collab-fake-ai-image_*.jpg` 是 MaterializeJob（11-14 落地）之前的占位字符串，仓库无此资源，`safe-remote-fetch` 只收 https+allowlist 绝对 URL ⇒ fake 图片执行必败（日志 `[exec-failed] safe-fetch 非法 URL`）；S3 靠「error 也清 loading」的断言语义通过。`/execution/enqueue` 静默拒错误码同前另立。

### 1.7 修复批内新定性：渲染列表值变换剥选（S3 `:145` 与 r2 `:170` 同根）

根修落地过程中暴露的第七项缺陷，与六例中两例（r2 场景1、S3）直接耦合，并入本批根修：

**机制（已证）**：React Flow v12 的 `adoptUserNodes` 按**对象身份**采纳内部节点——`recomputeRenderNodes` 对节点做值变换产出新对象时，若不携带 `selected/dragging` 会籍字段，RF 视为换节点 ⇒ **剥选**。受影响的路径=「对**选中节点**的 data 补丁」（model 补丁落 doc / 组设色 / 组排列）——补丁触发 `applyDocToStore` → `recomputeRenderNodes` 值变换 ⇒ 配置面板与组工具条整块卸载。

- **S3 `:145` 症状**：节点 1 选中后 model 补丁落 doc，`canvas-node-image-model-select` 面板消失（根修前全量轮 S3 retry #1 实证 `element(s) not found`）。
- **r2 `:170` 症状**：组设色（data 补丁）后 GroupToolbar 卸载，`getByRole('button', { name: '折叠' })` 240s 未解析（根修 A 之后的全量轮 `output/gate-collab-full-after-fix.log` 两 attempt 同点红——本红点即该轮 r2 #1 的真身，v1 表里记的 `:155` 副本拦截已被 copyPlan 根修消除）。
- `buildAuthorCache` 与 `refreshNodeStoreFromDoc` 本就保留这两个 UI 会籍字段，唯独渲染列表漏做——`recomputeRenderNodes` 值变换分支补齐 `selected/dragging`（根修 A）。红测在 `canvasCollabRuntime.projection.test.ts`（修前红值 `{author:true, render:undefined}`）。

**连带夹具**：S3 3b 加节点前 `pageA.mouse.click(180,600)` 取消节点 1 选中并断言 `.react-flow__node.selected` 归零——旧脚本不知情地依赖了剥选缺陷（选中节点 z 序抬高，同位新节点点击被拦截）。geometry 的 `createGroupOfTwo`（`:170` 双子分离轮询）同为根修 A 的受益者（根修后 T2a 隔离 PASS）。



## §2 汇总表（v4：修复批收口态——含初轮红点、已落修法与复验状态）

| # | 用例 | 失败位置（根修前实测） | 定性 | 修法（已落） | 复验 |
|---|---|---|---|---|---|
| 1 | `specb-perf` | `:50 probe.reconcile is not a function` | **已证**：源无该导出（A3 整删） | 删 ②③ 两锚与三处死调用，留 ①④ | 根修后全量轮已绿 |
| 2 | `specb-public` | `:51 naturalWidth=0`（期望 2 实得 0） | **已证**：seed 写 `fileId`，服务端只读 `mediaId` | seed 键名 `fileId→mediaId` | 根修后全量轮已绿 |
| 3 | `r2-commands` 场景1 | 初轮 `:155` 副本拦截；根修 A 后全量轮 `:170` 折叠按钮不在场 | **已证（两段）**：`buildCopyPlan` 子未随组平移（§1.4）+ 渲染列表值变换剥选（§1.7） | 子分支加 `dx/dy`+红测；`recomputeRenderNodes` 携带 `selected/dragging` | 隔离 PASS ×2（`gate-collab-r2-postfixA.log`，3.8s——含设色→折叠段） |
| 4 | `specb-geometry` T2a | `:472` 帧变大 +46/+28（`:470` 已绿） | **已证**：A3 删了 `frozenFrames` 渲染读者（用户裁定 D1 有意） | 保持期改「帧≡doc 成员集 bbox+padding」 | 隔离 PASS（`gate-collab-t2a-postfixA.log`，4.3s） |
| 5 | `collab-recovery` S3 | 初轮 `:138/:146`（intent=null+面板剥选）；根修后 `:178`（B 未见 loading） | **已证（三层，§1.6）**：模型 settle 竞态 + feed-hint 两断线 + 节流丢弃 | 事件驱动 settle ×2 + 依赖反转 `setNotifySink` + `getConnections()` + 尾沿节流补发（红测 ×4） | 隔离 PASS（`gate-collab-s3-trailing.log`，1.7m，含 3b `:178`） |
| 6 | `specb-geometry` T5b | `:113` 工具栏不渲染（调用点 `:728`） | **已证**：`selectedGroup` 读作者缓存，组只在渲染列表里 | 改读 `renderNodes`；GroupToolbar 组帧回退源同改 | 根修后全量轮已绿 |
| 7 | （批内新增，§1.7） | S3 `:145` 面板卸载 / r2 `:170` 工具条卸载 | **已证**：`recomputeRenderNodes` 值变换剥选（RF v12 按对象身份采纳） | 携带 `selected/dragging`+红测；S3 夹具补取消选中 | S3/geometry T2a/r2 隔离 PASS（`gate-collab-r2-postfixA.log`——设色→折叠段走通即剥选已收口） |

**v1 草稿已撤销的三处推断**（留档防复发）：

1. ~~r2/arrange 把 abs 写进 doc 的 rel 槽~~ —— 证伪：`deriveRenderCanvas` 把子 position 当 abs 用；真因是副本子坐标没随组平移。
2. ~~T5b 是 resize 后丢选中~~ —— 证伪：trace 显示失败发生在 resize **之前**的第一次选组。
3. ~~T2a 的 `c2` 不收敛~~ —— 证伪：隔离轮 `:470` 通过，红的是 `:472`。

**v2 草稿撤销的一处**：~~r2 的 `:142` 是 B 端丢写（与副本重叠无关）~~ —— 隔离轮的探针实证把真因定到 `buildCopyPlan`；全量轮的 `:142` 仍可能是丢写，但它不是本 case 隔离红的因，不能混算。

**v3 草稿撤销的两处（T5b 取证）**：~~组没被选中（+号按钮在场证明）~~ —— 快照里的「批量连线」不是当前状态的可靠判据；~~`geo` 为 null 是根因~~ —— 它只是症状，真正的 null 发生在更上游的 `selectedGroup`。

**v4 勘正一处（r2 `:142`）**：~~「差 180px」暗示排列值算错~~ —— `translate(515px,330px)` 是加载段占位排版的产物（c2 初始落位），515-335=180 与网格步长同值是巧合；红因是 B 端没收到这批写（`:152` 节点数 3≠6 同轮佐证），与排列数学无关。另：v1 表把「根修 A 之后 r2 #1 的红点」记为 `:155`——copyPlan 根修消除副本拦截后，该轮实际红点已移到 `:170`（§1.7 剥选面），表已按实测更新。

## §2.1 六例的共同教训

**这份 spec 里的三处错误推断（§2 末）全部来自「读代码猜机制」而不是「看失败输出」。** 三处都栽在同一个坑：拿一个看似可信的代码路径去解释一个没有实测的报错，然后把它写成结论。实际失败行号一取出来，三处全推翻。

**判据**：先取失败行号与断言值，再读代码；机制无法从代码唯一确定时，写「未证」而不是写推断。

## §3 与 Y7 §1.4 原始定性的勘正

| Y7 §1.4 原文 | 实测 |
|---|---|
| `specb-public`「需真 MinIO 对象，gate 固定 `MINIO_INIT=skip`」 | **错**。MinIO 在跑、对象在桶里；真因是 seed 写 `fileId` 而服务端只读 `mediaId` |
| `collab-r2-commands`（2 例）「既存、未定性」 | 场景 2（跨端复制）**通过**；场景 1 有两种失败形态（§1.4） |
| `specb-geometry` T2a / T5b「既存、未定性」 | T2a 的帧冻结断言依赖 A3 已撤语义；T5b 是工具栏不渲染（§1.3/§1.5） |
| （批内新发现，Y7 未登记） | **feed-hint 实时推送在生产接线下是死的**（§1.6 层二）+ 前沿节流丢包（§1.6 层三）——S3 的红有三层，不止 v1 取到的第一层 |

## §4 非目标

- 不删任何 `test.fixme`（7 例跳过各有文件头记录的原因）。
- 不动 `gate-collab.mjs` 的 `MINIO_INIT=skip`（该裁剪正确）。
- 不动 `collab-r2-commands` 场景 2、`collab-specb-public` 的红线断言 ②③④（全部有效且通过）。

## §5 修复批的输入边界（v4：收口态）

- 七项全部确定性红、全部有明确修法且已落地（§2 表）：产品代码四条（`buildCopyPlan` 子平移〔`packages/shared`〕、`selectedGroup`+GroupToolbar 读 `renderNodes`〔`apps/web`〕、seed 键名〔`apps/api`〕、**feed-hint 依赖反转+广播遍历+尾沿节流**〔`apps/api`——批内最深挖，修复「实时推送在生产接线下是死的」〕），断言/夹具四条（`specb-perf` 删死锚、`T2a` 改帧语义、`S3` 事件驱动 settle ×2+取消选中、r2 剥选连带）。
- **全部落地使 `apps/`/`packages/` 漂移**，T34 认证点 `b724d029` 失效——**六例（+§1.7）合成一批、T34 只重认证一次**（用户裁定）。
- 两条产品腿另立 spec：①`/execution/enqueue` 静默拒的错误码；②`COLLAB_FAKE_AI` fake 产物 `/mock/collab-fake-ai-image_*.jpg` 是 MaterializeJob 之前的占位字符串，safe-remote-fetch 必拒（S3 靠「error 也清 loading」语义通过——见 §1.6 未修段）。
- 取证纪律产物：三层实据链（trace network 时间线 ×2 轮、PG RuntimeEvent 行、启动警告 1→0、修前/修后隔离对比）全部留档于 `output/gate-collab-s3-*.log` 与 `gate-collab-full-after-fix.log`。
