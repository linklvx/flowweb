# updateConfig 默认键漂移：4411 拒帧循环根修（design）

- 状态：v1（开工前用户确认门——未确认不开工）
- 日期：2026-12-06
- 根因调查：本对话（2026-12-06 用户报告本地+远程同病：添加视频节点 → 同步循环崩、自动下载多个 `canvas-draft-*.json`、横幅三态轮换）
- 修复形态：nodeStore defaults 按类型分流 + canvasIntents 未知 lww 键拒写上浮

## 0. 问题定性（唯一有效规则）

### 0.1 症状与链路（已取证）

用户报告两个症状，同根：

1. 新建画布 → 刷新 → 横幅「离线编辑中，重连后由服务端确认」长时间不消（hydration='local'——Y5 本地优先水合设计：WS 首次健康同步前正常显示，症状 2 拒帧循环介入时永不收敛）。
2. 添加视频节点 → 「有本地未上行副本（服务端暂停接收期间的编辑）」横幅 + 状态「连接断开，点击重试」+ 自动下载多个 `canvas-draft-*.json`（其一含 `nodes[0].data.imageRotation/flipH/flipV`）→ 点重试后横幅变「有未同步本地编辑，已阻止刷新——可导出本地副本」→ 删掉视频节点后横幅消失、「已连接」。

完整链（每步代码已核）：

- ① `VideoConfigPanel.tsx:133` 面板打开自动选首模型 → `updateConfig(nodeId, {model})`。
- ② `nodeStore.ts:339-371` `mergeNodeData` 给**所有**节点类型注入 defaults `imageRotation:0/flipH:false/flipV:false`（仅 imageGen/imageExtGen schema 允许），`existing.data` 全量摊开后进 `dispatchPatch`（:673-677）。
- ③ `canvasIntents.ts:225-263` `updateNodeData` 只拦 ephemeral（transformMode 在内）/CLIENT_FORBIDDEN/域键，其余 `data.set` 直落 doc——videoGen doc 上出现 schema 外三键。
- ④ 服务端 `frame-deny.ts:297-298` 按 `unknown-data-key:videoGen.imageRotation` 拒帧 4411 + 关项目全部连接 + WAL 截断。
- ⑤ 客户端 `canvasCollabRuntime.ts:878-909` `resyncFull` → `exportRecoveryEnvelope()`（下载一个 JSON 信封）→ `holdLocalDbIfDirty` 置 hold + `canvasDiverged=true` → `initCollab` 重建 → 本地库回放**同帧再次上行** → 再拒 → 循环，每轮一个 JSON 下载，deny 计数达 3 后 `enterDenyEscape` 恢复模式粘住。
- ⑥ 用户删除视频节点：三键随节点进删除集，DENY 矩阵对删除不执法（frame-deny :742-744）→ 服务端确认到齐 → `healthySync`（:2524）→ 3s tick 清 diverged/dirty → `armSession` 抬 ready → 横幅消失、「已连接」。用户观察到的「删除即自愈」正是本步。

### 0.2 根因（两层）

- **R1（主根因）**：`mergeNodeData` 通用 defaults 是类型盲的——imageGen 专属键被注入到 videoGen/textInput/audioGen/multiImageGen/group/videoEdit 全类型，经 updateConfig 全量摊开直写 doc。
- **R2（纵深缺口）**：`canvasIntents.updateNodeData` 对 lww 键不查 schema——客户端 doc 写面与服务端 DENY 矩阵之间没有键集校验，schema 外键畅通直达服务端才被拒（服务端拒帧是**整帧拒+关连**的重执法，代价=同步循环崩）。

### 0.3 殃及面（生产调用点实测）

全部 updateConfig 调用点及中招类型（doc-schema-v4 键集比对）：

| 调用点 | 写入类型 | 中招键 |
|---|---|---|
| `VideoConfigPanel.tsx:133/155/203`（选模型） | videoGen | imageRotation/flipH/flipV |
| `VideoGenNode.tsx:285/310`（aspectRatio 感知） | videoGen | 同上 |
| `VideoGenNode.tsx:495`（上传参考视频） | videoGen | 同上 |
| `useStyleLibrary.ts:75/83` | imageGen/imageExtGen | 无（合法域） |
| `EraseBottomToolbar.tsx:199/238/278` | imageExtGen | 无 |
| `AddNodeMenu.tsx:254`（[refField]=referenceVideo/referenceImage/referenceAudio） | videoGen/imageGen/audioGen | videoGen、audioGen 招 |
| `AudioGenNode.tsx:93`（上传参考音频） | audioGen | 招 |
| `ImageConfigPanel/ImageExtConfigPanel/ImageGenNode` | imageGen 系 | 无 |

注意 `multiImageGen` 的 `allImages:[]` 同属通用 defaults——multiImageGen schema 键集是 `images`（array 域）**不是** `allImages`，但域键在 canvasIntents/mergeNodeData 两层都被数组域键 seam 拦截（isMediaListDomainKey 判定按类型），不落 dispatchPatch，故不入本批红面；防回归守卫仍覆盖（§0.5）。

### 0.4 修复设计（双面）

**M1（defaults 按类型分流）**：`mergeNodeData` 通用 defaults 只对 schema 拥有这些键的类型注入。实现=派生集合单源（shared `DOC_SCHEMA_V4` 既有导出，零新表手写）：

```ts
// nodeStore.ts（新模块级派生，零硬编码类型名单）
import { DOC_SCHEMA_V4 } from '@flowweb/shared';
const ROTATION_DEFAULTS: Array<[string, unknown]> = [
  ['imageRotation', 0], ['flipH', false], ['flipV', false],
];
const ROTATION_DEFAULT_TYPES = new Set(
  Object.entries(DOC_SCHEMA_V4)
    .filter(([, def]) => ROTATION_DEFAULTS.every(([k]) => def.data[k] !== undefined))
    .map(([t]) => t),
);
```

注入条件从「无条件」改为 `nodeType != null && ROTATION_DEFAULT_TYPES.has(nodeType)`。`nodeType == null`（现状 updateConfig 幽灵守卫下半段）不再注入——updateConfig 传 null 仅发生在 ns/cs 双缺幽灵分支，其 dispatch 本就 no-op。

**M2（canvasIntents 未知 lww 键拒写）**：`updateNodeData` 分支的 `data.set(k,v)` 前加单源判定 `isSchemaLwwWritable(nodeType, k)`（shared 既有 `DOC_SCHEMA_V4` 派生：键存在且非域容器（text/xml/array/map）即真；类型缺席/键缺席=false），false 时 `rejectedKeys.add(k)` + `recordCollabDiag('write_reject', {reason:'unknown-data-key', via:'schema'})`，**不 data.set**。与既有 text/xml/array 域键拒绝同款上浮语义（rejectedKeys → ns 同剥）。

- 位置：`canvasIntents.ts` updateNodeData 循环内、域键四分支之后、`data.set` 之前（顺序钉死：域容器键先按既有 seam 判定——它们的合法面**不是** lww 写）。
- 删键语义（`v===undefined` 分支）不拦：删键面（clearMedia 等）维持既有行为，`key-not-deletable` 归服务端/读面口径，本批不扩。
- 禁止复制 `CLIENT_FORBIDDEN_ON_UPDATE` 形态做「键黑名单」——那是服务端产物键的**子集**语义（禁写但 ns 照写），本批是「类型键集外=拒」的**全集**语义，语义不同不得复用载体。
- 类型帧内不可解析（nodeType undefined）**不拒**（维持现状）——updateNodeData 的 nodeType 来自 doc `type` 键，非帧解码，恒可解析。

### 0.5 防回归守卫（红→绿用例）

1. **nodeStore.test.ts**（既有文件追加）：`updateConfig('vid-x', {model:'m'})` on videoGen → ns 快照 `imageRotation/flipH/flipV` **三键全缺**（现状红——三键全在）；imageGen 同款断言三键仍在（防误伤既有合法行为，对应既有用例 :753-784 维持）。
2. **nodeStore.test.ts**：audioGen `updateConfig({referenceAudio})` 同款三键缺断言（殃及面表格实测路径）。
3. **canvasIntents.spec.ts**：`updateNodeData` patch 携 `unknownKey:1` on videoGen → `outcome.rejectedKeys` 含 `unknownKey`、doc `data.get('unknownKey')===undefined`（现状红：直落 doc）。
4. **canvasIntents.spec.ts 防回归**：multiImageGen patch 携 `allImages` → 仍走数组域键 seam 拒（`array-domain-write-path-required` 语义维持）——钉死 M2 新判定**不吞**域键既有分支（顺序敏感回归面）。
5. **nodeStore.test.ts**：imageGen `updateNodeData` 写 `model/quality/ratio` 合法 lww 键 → 照落（M2 白名单不误伤合法写）。
6. **本批不复原 22b/22c**（:753-784 imageGen defaults 断言）——它们是合法行为锚，必须维持绿。

### 0.6 边界与明确不修

- **`canvasStore.ts:1443-1444` addNodeWithEdge 显式写 `transformMode:true,imageRotation:0,flipH:false,flipV:false`**：本批不动。它把图片/视频节点的**复制品**置入旋转编辑模式，源类型可为 imageGen（合法）或 videoGen（毒）。修法=按源类型条件写（imageGen 系带三键、其余只 transformMode），但 transformMode 是 ephemeral（EPHEMERAL_DATA_KEYS 拦截、doc 零落），imageRotation 三键复制品 payload 落毒面**恒经 M2 拦截**（毒源复制出的 nsData 走 addNode→fillDoc 面**不经 M2**——M2 只管 updateNodeData）。**结论：M1+M2 落地后该路径残余风险=addNode 载荷带毒三键 → 服务端 4411 一次拒 → hold 横幅**，即「对 videoGen 节点点 + 号复制」仍可复现单次拒帧（无循环——无本地回放再上行环路；resyncFull 会 hold）。**已向用户呈明此残余面，用户裁定随本批修掉**（见 §0.6-A）。修法=该行三键注入改按 `resolveNodeType(sourceNode.type) ∈ ROTATION_DEFAULT_TYPES` 条件分流（transformMode 维持无条件——ephemeral 本就不落 doc）。
- **A3/H 历史库中已落盘的毒三键**：不清扫。新会话打开旧代库→回放上行→服务端拒→hold 横幅（diverged 冷启动只装载不连接——`canvasCollabRuntime.ts:2395-2399` 恰为此形态设计）。用户侧出口=横幅「放弃本地副本」→ reload 即净（服务端 doc 从未收过毒键——服务端 WAL 在拒帧点已截断）。**部署后用户无需任何手动动作**：新会话本地库 schemaVersion/historyToken 与旧代不同名（buildYjsDbName 四元），新库不回放旧毒。若用户已在病态会话中，刷新即入 diverged 冷启动只读档，点「放弃本地副本」收尾。
- **服务端**：零改动。DENY 矩阵执法正确，本批是客户端对齐 schema。
- **`updateNodeData` action（nodeStore :586-606）**：patch 浅合并直 dispatch，无 defaults 注入，无本病。不入本批。
- **现象 1 的「离线编辑中」横幅**：Y5 设计行为（hydration='local' 状态显示），拒帧循环消除后自然收敛。不在本批断言面（其消除依赖 WS 真同步，集成面归 e2e/手工）。
- **修正既有用例 22b（:753）**：其用例名「default rotation/flip on new image node」语义正确（imageGen 合法），维持；本批红用例是它的 videoGen 镜像（现状不存在——新增）。

### 0.7 验收判据

- 新红测 1-5 全绿（M1 双类型断言 + M2 未知键拒 + 域键 seam 顺序 + 合法 lww 键不误伤）。
- 既有 `nodeStore.test.ts` :753-784（imageGen defaults）与 `canvasIntents.spec.ts:566-580`（「mergeNodeData 终态全量落 doc」）全维持绿——后者**不修改**（imageGen 面行为不变，其 `imageRotation:0` 断言在 imageGen 上依旧成立）。
- `pnpm verify` 37/37（web-test 4381+ 全量、tsc 零错——nodeStore/canvasIntents 新 import 经 shared 出口）。
- 手工冒烟（用户侧验收）：新建画布→添加视频节点→选模型→无横幅、无 JSON 下载、「已连接」；对 videoGen 节点点 + 复制→同左。

## 1. 背景

（§0 已含全部背景——本 spec 无历史包袱层。四个直接证据锚：用户贴的 DraftEnvelope JSON 三键在 data；`frame-deny.spec`/`collab-t24-deny-matrix.spec:112` 既有「unknown-data-key 拒 4411」契约测试；`nodeStore.test.ts:753` 证实 defaults 注入是**有意设计**（imageGen 面）但类型判定缺失；信封下载文件名 `canvas-draft-` 前缀与用户报告吻合。）

## 2. 目标 / 非目标

**目标**：
1. videoGen/audioGen 等非图片类型的 doc 写面不再出现 `imageRotation/flipH/flipV`（M1）。
2. 客户端 updateNodeData 面 schema 外 lww 键拒写+上浮 rejectedKeys（M2 纵深）。
3. addNodeWithEdge 复制路径按源类型分流三键（§0.6-A 用户裁定）。

**非目标**：
- 服务端任何改动。
- 历史 IDB 毒库清扫（§0.6 边界——自愈路径已述）。
- hydration='local' 横幅行为变化。
- updateNodeData action（:586）面的任何变化。
- multiImageGen allImages defaults 的「无害性」重设计（域键 seam 已拦）。

## 3. 既有行为对齐（按原文做）

- `mergeNodeData` imageGen defaults 断言（:753-784）原文维持——imageGen 面零行为变化。
- `canvasIntents.spec.ts:566-580` 用例原文维持——其断言面=imageGen（合法），修后依旧绿。
- `EPHEMERAL_DATA_KEYS`（transformMode 拦截）原文不动。
- `CLIENT_FORBIDDEN_ON_UPDATE` 语义/载体不动（§0.4 禁复用裁定）。
- `frame-deny` 服务端契约不动——客户端对齐它，非它对齐客户端。
- addNodeWithEdge transformMode 无条件注入语义维持（ephemeral、doc 零落、UI 瞬态需要）。

## 4. 修复后行为（本 spec 的可执行面）

1. `updateConfig` on videoGen/audioGen/textInput/multiImageGen/group/videoEdit：ns 与 doc 均不再出现 rotation/flip 三键；model/aspectRatio/referenceVideo/referenceAudio 等合法键照落。
2. `dispatchCanvasIntent({type:'updateNodeData'})` 载荷 schema 外 lww 键：doc 零写 + rejectedKeys 上浮（ns 同剥）+ `write_reject{reason:'unknown-data-key',via:'schema'}` 单次留痕。
3. `addNodeWithEdge` 复制 imageGen 源：行为与现状全同；复制 videoGen 源：新节点 data 无三键（transformMode 保留）。
4. 用户症状全消：视频节点全生命周期（创建/选模型/上传参考/复制）无 4411 拒帧、无恢复信封下载、无 diverged 横幅。

## 5. 风险与裁定记录

- **M2 拒写会改变「未知键静默落 ns」现状**：现产无 schema 外合法键消费者（§0.3 全调用点表格=全集比对），拒=正确执法。若未来新键上线，先改 shared schema（T34 漂移面纪律——shared 改动同样触发重认证，与本批 apps/ 改动同批走）。
- **T34 重认证**：本批改 apps/web 两文件 + 测试——apps/ 整树漂移，六份 manifest 认证作废，批末需跑 T34 重认证（43 组真 PG + G1 探针）。这是既定流程成本，spec 阶段明示用户。
- **派生集合零手写名单**：ROTATION_DEFAULT_TYPES 从 DOC_SCHEMA_V4 派生，schema 未来加键（如 group 需要旋转）自动跟进，无第二表漂移面。
- **「mergeNodeData 终态全量落 doc」注释（nodeStore :649-651）**：M1 落地后其语义仍真（全量摊开不变，defaults 注入收窄），注释不改动面（本批精准修改纪律）。
