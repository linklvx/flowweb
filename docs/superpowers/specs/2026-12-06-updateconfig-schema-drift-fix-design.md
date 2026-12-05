# updateConfig 默认键漂移：4411 拒帧循环根修（design）

- 状态：v2（用户开工口径落档——v1 三处与代码/测试冲突已按对照结果修齐；开工已确认，红测先行）
- 日期：2026-12-06
- 根因调查：2026-12-06 用户报告本地+远程同病（添加视频节点 → 同步循环崩、自动下载多个 `canvas-draft-*.json`、横幅三态轮换、删节点自愈）
- 修复形态：nodeStore defaults 按类型分流（含类型回退+allImages 分流）+ canvasIntents 未知/禁键拒写（updateNodeData 与 addNode 共用）+ addNodeWithEdge 复制行分流

## 0. 问题定性（唯一有效规则）

### 0.1 症状与链路（已取证）

用户报告两个症状。**症状 2 是本批根因**；症状 1 分层定性（§0.1-A）：

1. 新建画布 → 刷新 → 横幅「离线编辑中，重连后由服务端确认」。
2. 添加视频节点 → 横幅「有本地未上行副本（服务端暂停接收期间的编辑）」+ 状态「连接断开，点击重试」+ 自动下载多个 `canvas-draft-*.json`（其一 videoGen 节点 data 含 `imageRotation:0/flipH:false/flipV:false`）→ 点重试后横幅变「有未同步本地编辑，已阻止刷新——可导出本地副本」→ 删掉视频节点后横幅消失、「已连接」。

链路（每步已对照代码）：

- ① `VideoConfigPanel.tsx:133` 面板打开自动选首模型 → `updateConfig(nodeId, {model})`。
- ② `nodeStore.ts:339-371` `mergeNodeData` **类型盲**注入通用 defaults `imageRotation:0/flipH:false/flipV:false` + `allImages:[]`，`existing.data` 全量摊开进 `dispatchPatch`（:673-677）。
- ③ `canvasIntents.ts:225-263` `updateNodeData` 只拦 ephemeral/CLIENT_FORBIDDEN(fileId,result)/text/xml/array 域键——三键是普通标量，`data.set` 直落 doc。
- ④ 服务端 `frame-deny.ts:297-298` 按 `unknown-data-key:videoGen.imageRotation` 拒帧 4411+关项目全部连接+WAL 截断。
- ⑤ `canvasCollabRuntime.ts:878-909` `resyncFull` → `exportRecoveryEnvelope()`（下载一个 JSON 信封）→ `holdLocalDbIfDirty` 置 hold+`canvasDiverged=true` → `initCollab` 重建 → 本地库回放同帧再上行 → 再拒 → 循环；每轮一个 JSON 下载；deny 达 3 进恢复模式粘住。
- ⑥ 用户删除视频节点：三键随节点进删除集，DENY 矩阵对删除不执法（frame-deny :742-744）→ 确认到齐 → `healthySync` → 3s tick 清 diverged/dirty → 横幅消失、「已连接」。

**0.1-A 症状 1 分层（本批不收口）**：「离线编辑中」= hydration='local' 档（Y5 本地先水合、等第一次健康同步的状态显示），只在未被 diverged 压住时可见。视频拒帧走的是另外两句横幅（diverged/escape-pending）。空画布刷新后右上角转「已连接」时离线文案应随之消失；**若已连接仍不消失，另开根因**，本批不改横幅文案、不并验收。

### 0.2 根因（两层）

- **R1**：`mergeNodeData` 通用 defaults 类型盲——imageGen 专属键（rotation 三键）与 videoGen 域键（allImages）被注入全部类型，经 updateConfig 全量摊开直写 doc。
- **R2**：`canvasIntents` 写面无 schema 键集判定——毒键直达服务端才被整帧拒+关连（重执法代价=同步循环崩）。

### 0.3 修复设计（三面，判定单源=shared 既有 `DOC_SCHEMA_V4` 派生，产品代码零手写类型名单）

**M1（nodeStore defaults 分流，含类型回退）**：
- 通用 defaults 三键：注入条件=`nodeType != null && ROTATION_DEFAULT_TYPES.has(nodeType)`。派生条件=**`yType==='lww' && canCreate && canWrite`**（`forbidden()` 工厂产物 yType='server-forbidden' 且 canCreate/canWrite=false——「键存在」不等于「可写」，禁只查存在性）。
- **类型回退**：updateConfig 的类型只取 nodeStore（`nodeStore.ts:635`）；ns 缺席、cs 在案时（canvasIntents.spec.ts:566 用例路径）类型现为 undefined。回退源=画布节点 `useCanvasStore.getState().nodes.find((n)=>n.id===id)?.type`——该路径 dispatch **真实写 doc 非空操作**，回退后 imageGen 继续注入三键（:566 用例保绿），同形态 videoGen 不注入。
- `imageGenDefaults`（style/quality/ratio）条件 `IMAGE_GEN || !nodeType` **删掉 `!nodeType`**——类型真正未知时不再写 style/quality/ratio（三键不在 videoGen 等矩阵）。
- `allImages: []` **同规则分流**：只给 `DOC_SCHEMA_V4[t].data.allImages.yType==='array'` 的类型注入（今日=imageGen/imageExtGen/videoGen）。这三类注入后仍被现有数组域剔除（`isMediaListDomainKey` 按 `ARRAY_DOMAINS[nodeType]` 查——audioGen/textInput/group/videoEdit/multiImageGen 的数组域键**不是** allImages，现状 `[]` 作普通键送出、服务端同样 unknown-data-key 拒；「域键 seam 已拦」的 v1 判断不成立，v2 修正）。M2 是后挡，不能靠后挡留着错误默认值。

**M2（canvasIntents 拒写）**：
- 判定（updateNodeData 循环内新分支）：键不在 `DOC_SCHEMA_V4[nodeType].data`，**或 yType==='server-forbidden'** → 拒：`rejectedKeys.add(k)` + `recordCollabDiag('write_reject',{reason:'unknown-data-key',via:'schema'})` + continue。**map/text/xml/array 继续走进现有分支不误杀**（extConfig/storyboard 的 map 整对象 data.set 是现网合法形态、有测试锚——v1「只放行 lww 系」会误杀，v2 修正）。
- 位置钉死：text/xml/array 三个域键分支**之后**、`v===undefined` 之前。
- 删键语义：合法键删除照旧（`v===undefined` 分支不动）；**未知键的删除一并拒绝**（删一个矩阵外的键=同样不可达状态）。
- `fileId` 仍先走既有 CLIENT_FORBIDDEN 剥除（:229 在前），不并进本判定；status/trimTaskStatus/nodeStatus 等禁键由本判定挡住（与既有「这些键必须是 undefined」用例一致）。

**A（addNode 后挡 + 复制行分流）**：
- **addNode 共用拒写**：fillDoc 对非域键是 data.set 直写、不经 updateNodeData（`canvasIntents.ts:186-210` addNode 分支）——非法键一旦进本地库，重连 SyncStep2 再次上行（即循环面）。修法=addNode 分支在 `ensure*DomainDefaults` 补齐之后、`fillDoc` 之前，用**同一个拒写函数**剥掉非法键并打一次 `write_reject`。ns 侧同步取剥后形态（nodeStore 与 doc 不出现一个有三键、一个没有）。
- **复制行分流**：`canvasStore.ts:1443-1444` addNodeWithEdge 的 nsData 三元——三键改按 `源类型 ∈ ROTATION_DEFAULT_TYPES` 条件注入（transformMode 维持无条件——ephemeral 本就不落 doc）。

### 0.4 殃及面（updateConfig 生产调用点实测）

| 调用点 | 类型 | 中招键 |
|---|---|---|
| `VideoConfigPanel.tsx:133/155/203` | videoGen | rotation 三键 |
| `VideoGenNode.tsx:285/310/495` | videoGen | 同上 |
| `useStyleLibrary.ts:75/83` | imageGen/imageExtGen | 无（合法域） |
| `EraseBottomToolbar.tsx:199/238/278` | imageExtGen | 无 |
| `AddNodeMenu.tsx:254`（[refField]） | videoGen/imageGen/audioGen | videoGen 招三键；**audioGen 招三键+allImages** |
| `AudioGenNode.tsx:93` | audioGen | 同上 |

### 0.5 红测清单（先落红再改产品；红测阶段不跑认证）

改前必红：
1. videoGen `updateConfig({model})` 后——ns 与 doc 双面 rotation 三键全缺（nodeStore.test.ts）。
2. audioGen `updateConfig({referenceAudio})` 后——doc 无 allImages、三键全缺（nodeStore.test.ts）。
3. 同一 updateNodeData 包：`unknownKey` 进 rejectedKeys 且不落 doc、`model` 照落（canvasIntents.spec.ts）。
4. videoGen patch 携 `status` 被拒不 data.set（canvasIntents.spec.ts）。
5. addNode 载荷携三键时 doc 不落（canvasIntents.spec.ts addNode 分支面）。
6. 复制 videoGen 源后新节点无三键、transformMode 还在（canvasStore.test.ts addNodeWithEdge 用例区）。

改前必须已绿（锚——禁改用例）：
7. `canvasIntents.spec.ts:566` imageGen（**ns 缺席路径**）仍写 `imageRotation===0`（M1 类型回退的锚）。
8. multiImageGen `allImages` 仍 `array-domain-write-path-required`（M2 顺序钉）；`updateExtConfig` 与 storyboard 整对象仍落 doc（M2 不误杀 map 的锚）；nodeStore.test.ts 22b/22c imageGen defaults 锚。

### 0.6 边界与明确不做

- **症状 1**：不在本批（§0.1-A）。空画布刷新「已连接后离线文案是否消失」单独观察，不与视频验收混线。
- **历史 IDB 毒库**：不清扫、不垫数据。新会话开新代库不回放旧毒；病态会话刷新后进 diverged 冷启动只读档，点「放弃本地副本」即净。
- **服务端零改动**：frame-deny 执法正确，客户端对齐它。
- **extConfig/storyboard 不改 Y.Map**：整对象 data.set 是现网合法形态、测试锁死，本批不迁容器。
- **nodeStore.updateNodeData action（:586）不改**：生产调用只有多图节点写 expanded（矩阵内键）。
- **不迁移、不垫历史数据**。
- **CLIENT_FORBIDDEN（fileId/result）语义载体不动**：strip 不上浮，与本批拒写（上浮 rejectedKeys）语义不同、并存不合并。
- **T34 重认证**：apps/web 三文件漂移面（本批零 shared 改动——DOC_SCHEMA_V4 只读消费），六份 manifest 批末另开重认证窗（红测阶段不跑认证）。

### 0.7 验收

- §0.5 全部红转绿、锚全绿。
- `pnpm verify` 37/37。
- 手工验收**只认视频节点**：新建画布→添加视频节点→选模型→上传参考视频→对视频节点点加号复制——全程无 4411、无 json 下载、无 diverged 横幅、右上角「已连接」。图片节点旋转/翻转保持原行为。
- 症状 1 单独观察口径见 §0.1-A。

## 1. 背景

（§0 已含全部背景。实物证据=用户信封 JSON 三键；契约锚=`frame-deny.spec`/`collab-t24-deny-matrix.spec:112` unknown-data-key 拒 4411；defaults 注入有意设计锚=nodeStore.test.ts:753（imageGen 面合法）但类型判定缺失。）

## 2. 目标 / 非目标

**目标**：§0.3 三面（M1 含类型回退与 allImages 分流 / M2 含禁键执法 / A 两点）。**非目标**：§0.6 全部。

## 3. 既有行为对齐（按原文做）

- imageGen 全部既有行为零变化（22b/22c/:566 锚全绿）。
- text/xml/array 域键四分支顺序与文案原样。
- CLIENT_FORBIDDEN 剥除位次（:229 在前）原样。
- `EPHEMERAL_DATA_KEYS`/transformMode 无条件注入原样。
- frame-deny 服务端契约不动。
- updateExtConfig/storyboard 整对象落 doc 形态原样。

## 4. 修复后行为（可执行面）

1. videoGen/audioGen/textInput/multiImageGen/group/videoEdit 的 updateConfig：rotation 三键与 allImages 不再出现于 ns 与 doc；model/referenceAudio/referenceVideo 等合法键照落。
2. updateNodeData：类型键集外或 server-forbidden 键——doc 零写+rejectedKeys 上浮（ns 同剥）+单次 write_reject 留痕；合法键删除照旧。
3. addNode 载荷：矩阵外键 fillDoc 前剥除（doc/ns 同形态）。
4. 复制：videoGen 源新节点无三键（transformMode 保留）；imageGen 源行为全同现状。
5. 用户症状 2 全链断：视频节点全生命周期无 4411、无信封下载、无 diverged 横幅。

## 5. 风险与裁定记录

- **M2 拒写改变「未知键静默落 ns」现状**：§0.4 全调用点=键集全集比对，现产无 schema 外合法键消费者。
- **派生条件用 yType+canCreate+canWrite 三元**（v1 只查存在性被否）：forbidden 键「存在」但不可写——三键今日无 forbidden 形态，但条件写对一次到位。
- **nodeType 回退读 cs**：updateConfig 幽灵守卫（双缺才丢）已保证 cs 命中时节点真在案；回退只影响 defaults 判定，不改变 dispatch 语义。
- **未来新键上线**：先改 shared 矩阵（同批走 T34 漂移流程），客户端派生集合自动跟进。
