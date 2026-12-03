<!-- doc-status: draft | created: 2026-12-03 | v1=初稿（Y7 §1.4 六例移交输入的现状取证；只定性不含实现方案）。v2=按实测重写——撤 v1 三处未经证实的机制推断 -->

# gate-collab 六例红的取证 spec v1

> **一句话定义**：Y7 §1.4 把 gate-collab 的六条已知红移交「另立」。本文件记录**实测到的**每一例失败点与断言值，并把「已证根因」与「未证现象」分开标注。不写没验证过的机制。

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

### 1.3 `collab-specb-geometry` T5b —— 实测：群组被选中但工具条不渲染

**隔离单跑**失败点固定为 `collab-specb-geometry.e2e.spec.ts:113`（`selectGroupAlone` 内），调用点 `:728`——**即建组后的第一次选组**，早于任何 resize：

```
Error: expect(locator).toBeVisible() failed
Locator: getByRole('button', { name: /排列子节点/ })
Timeout: 10000ms
Error: element(s) not found
```

**已证的反证**：失败时的页面快照里**有 `button "批量连线"`**。该按钮来自 `AddOutputHandle`，其 `resolveAddOutputTarget`（`groups/addOutput.ts:28-42`）要求「恰一个被选中的普通非折叠组」。所以**组是选中的**——问题不在选中，在 `GroupToolbar` 渲染。

`GroupToolbar` 的首行早退（`GroupToolbar.tsx:74-80`）：

```js
const w = internalNode?.measured?.width ?? internalNode?.width ?? 0;
if (!internalNode || w === 0) return null;
```

**未证**：`useInternalNode(groupId)` 为何拿不到可用宽度（是 undefined，还是宽度恒 0）。需要插桩才能定论，本文件不猜。

**旁证（不是定论）**：同一装置的 `T2e` 在 resize **之前**调 `selectGroupAlone` 能过（`T2e` 通过），说明这条路径在某些时序下可用。

**处置方向**：先插桩确认 `geo` 为 null 的具体分支，再决定是夹具等待条件不足还是产品侧组节点未注册。

### 1.4 `collab-r2-commands` 场景 1 —— 两种失败形态，其一已定位到点击拦截

**全量轮**失败在 `:142`（B 端子节点 transform 未收敛）：

```
Expected: "translate(335px, 330px)"
Received: "translate(515px, 330px)"      // 差 180px，y 完全相同
```

**隔离轮**则先过了 `:142` 与 `:152`（节点数 6 成立），失败在 `:155` → `selectGroupAlone` 的 `:65`：

```
Error: locator.click: Test ended.
  waiting for locator('.react-flow__node[data-id="..._3"]')   // 原组
  ... <div ... data-id="..._4" ...> intercepts pointer events   // 副本组挡住点击
```

**已证**：

1. `:155` 的失败是**副本组盖住原组的点击点**（Playwright 报 `_4` intercepts `_3`）。装置在 `duplicateGroup` 之后直接点原组，未处理重叠——`DUPLICATE_OFFSET = {x:40, y:0}`（`canvasStore.ts:135`），副本与原组横向只差 40px，原组 title 带内 (15,35) 落在副本的覆盖区。
2. 该轮的 DB 终态（画布52 dump）显示 6 个节点、两子坐标 335/695——**排列与副本都真落了 doc**。所以隔离轮里排列本身是成功的。
3. `:142` 的 180px 只在全量轮出现、隔离轮不出现。且全量轮同一 attempt 里**紧接着 `:152` 也红（节点数 3≠6）**——B 端连副本都没收到。两点合起来：**B 端这一轮没收到这批写**（连接/传播问题），不是排列写错了值。B 显示 335 = 排列前的位置，A 显示 515 = 排列后。

**未证**：B 端为何在该轮丢写（WS 重连？订阅时序？）。全量日志里该时段有 `ECONNABORTED`/`ECONNRESET` 的 vite ws proxy 报错，但不足以定论。

**v1 草稿的「abs 写进 rel 槽」推断已撤销**——`deriveRenderCanvas:63-66` 是把子 `position` **当绝对坐标**用的（`childrenAbs` 直接取 `c.position.x`），`toDocRecords` 也是 verbatim 拷贝 cs 的 abs。doc 子 position 就是 abs，不存在这个错配。

**处置方向**：先修 `selectGroupAlone` 的重叠点击（夹具，隔离轮已证是硬红线）；`:142` 的丢写另查（先取 WS 事件序列）。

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

**处置方向**：把 T2a 的帧断言改为 A3 后语义——「拖动期 A 帧随成员重派生（不冻结）」+「松手后双端帧≡bbox+padding」。原断言的反面成了新判据：**A 帧必须变化**，否则说明派生链断了。**:470 已绿**，说明「远端兄弟位移收敛」这条锚是好的，保留。

（`:470` 与 `:472` 相邻，全量轮的错误消息开头是 `:470` 的 `expectChildAbsConverged` 超时——那是**另一轮**的形态，隔离轮稳定落在 `:472`。两种形态都指向同一件事：A 端几何在远端写后发生了变化。）

### 1.6 `collab-recovery` S3 —— 已证：enqueue 被静默拒（组装竞态）

```
B 端未捕获 loading 窗口（exec map loading 未达）
[S3-diag] jobId=1 intent=null
```

**已证**：`intent=null` 说明服务端**没有建意图行**（`jobId=1` 是队列里的 job，但意图行缺席）。spec 自己在 `:139-141` 记了这个竞态：配置面板 `fetchModels()` 回来后异步 `applyNodeDataPatch(nodeId, { model })`，补丁没落就 enqueue 会被服务端 validation 以「模型不存在」静默拒。该处 settle 是固定 `waitForTimeout(3_000)`，注释自承「1s 在高负载下不足」。

**定为真实产品缺陷的理由**：用户点「生成」时若配置补丁未落，服务端**静默拒**且不回明确错误（前端无提示）。脚本只是放大了它。

**处置方向**（两腿）：
- 夹具：settle 换成轮询 doc 里的 `model` 字段（事件驱动，机器速度无关）。
- 产品：`/execution/enqueue` 被 validation 拒时应返回明确错误码而非静默 200。**这一腿另立 spec**。

## §2 汇总表（按证据强度排序）

| # | 用例 | 失败位置 | 证据等级 |
|---|---|---|---|
| 1 | `specb-perf` | `probe.reconcile is not a function` | **已证**（源已无该导出，头注自述退役） |
| 2 | `specb-public` | `naturalWidth=0` | **已证**（DB 实测 data 键＝`fileId`；服务端只读 `mediaId`） |
| 3 | `specb-geometry` T2a | `:472` 帧变大（`:470` 已绿） | **已证**（A3 删了 `frozenFrames` 的渲染读者，组帧按成员重派生） |
| 4 | `collab-recovery` S3 | `intent=null` | **已证**（无意图行；spec 自记同类竞态） |
| 5 | `r2-commands` 场景1 | 隔离 `:155` 点击被副本拦截；全量 `:142` 差 180px | **隔离轮已证**（装置重叠点击）；全量轮的 B 端丢写未证 |
| 6 | `specb-geometry` T5b | `:113` 工具栏不渲染 | **部分已证**（组确实被选中——+号在场；`geo` 为 null 的具体分支未证） |

**v1 草稿已撤销的三处推断**（留档防复发）：

1. ~~r2/arrange 把 abs 写进 doc 的 rel 槽~~ —— 证伪：`deriveRenderCanvas` 把子 position 当 abs 用。
2. ~~T5b 是 resize 后丢选中~~ —— 证伪：trace 显示失败发生在 resize **之前**的第一次选组。
3. ~~T2a 的 `c2` 不收敛~~ —— 证伪：隔离轮 `:470` 通过，红的是 `:472`。

## §2.1 六例的共同教训

**这份 spec 里的三处错误推断（§2 末）全部来自「读代码猜机制」而不是「看失败输出」。** 三处都栽在同一个坑：拿一个看似可信的代码路径去解释一个没有实测的报错，然后把它写成结论。实际失败行号一取出来，三处全推翻。

**判据**：先取失败行号与断言值，再读代码；机制无法从代码唯一确定时，写「未证」而不是写推断。

## §3 与 Y7 §1.4 原始定性的勘正

| Y7 §1.4 原文 | 实测 |
|---|---|
| `specb-public`「需真 MinIO 对象，gate 固定 `MINIO_INIT=skip`」 | **错**。MinIO 在跑、对象在桶里；真因是 seed 写 `fileId` 而服务端只读 `mediaId` |
| `collab-r2-commands`（2 例）「既存、未定性」 | 场景 2（跨端复制）**通过**；场景 1 有两种失败形态（§1.4） |
| `specb-geometry` T2a / T5b「既存、未定性」 | T2a 的帧冻结断言依赖 A3 已撤语义；T5b 是工具栏不渲染（§1.3/§1.5） |

## §4 非目标

- 不删任何 `test.fixme`（7 例跳过各有文件头记录的原因）。
- 不动 `gate-collab.mjs` 的 `MINIO_INIT=skip`（该裁剪正确）。
- 不动 `collab-r2-commands` 场景 2、`collab-specb-public` 的红线断言 ②③④（全部有效且通过）。

## §5 修复批的输入边界

- 六例全部确定性红。
- 三例带真实产品面：`specb-public`（seed 键）、`collab-recovery` S3（enqueue 静默拒）、`specb-geometry` T2a（断言需随 A3 语义重写）。
- 两例是装置/夹具：`r2-commands` 的 `selectGroupAlone` 重叠点击、`T5b` 的选组等待条件。
- 一例是死断言：`specb-perf` 的 ②③。
- **#1 #2 #3 任何落地都会让 `apps/` 漂移**，使 T34 认证点 `b724d029` 失效，须重认证。
