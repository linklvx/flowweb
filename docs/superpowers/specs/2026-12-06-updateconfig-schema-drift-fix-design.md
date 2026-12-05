# updateConfig 默认键漂移：4411 拒帧循环根修（design）

- 状态：v3（用户对 v2 六处纠偏+测试契约七条改写表落档——红测先落、停开工确认门）
- 日期：2026-12-06
- 根因调查：2026-12-06 用户报告本地+远程同病（添加视频节点 → 同步循环崩、自动下载多个 `canvas-draft-*.json`、横幅三态轮换、删节点自愈）
- 修复形态：nodeStore defaults 按类型分流（M1，含类型回退+allImages 分流）+ canvasIntents 未知/禁键拒写（M2，updateNodeData 与 addNode 共用）+ addNodeWithEdge 复制行分流（A）
- v3 相对 v2 变更：v2 的测试契约与两处实现注记与现码冲突（六处，见 §0.8）；红测断言补合法键落盘防假绿；同族旧断言清点扩到七条（:105/:678/:693/:709/:937/:954/:969）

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

现码已钉死的事实（v3 全部实测核对）：

- `mergeNodeData` 只被 updateConfig 调用（:648）。
- `DOC_SCHEMA_V4` 已从 `@flowweb/shared` 入口导出（index.ts:72 `export * from './canvas/doc-schema-v4'`）。三键（imageRotation/flipH/flipV）只在 imageGen/imageExtGen，均 lww+canCreate+canWrite；`allImages` 的 `yType==='array'` 只在 imageGen/imageExtGen/videoGen；audioGen 矩阵无 allImages；forbidden() 工厂键在矩阵但 canCreate/canWrite=false、yType='server-forbidden'。
- 服务端对缺键回 `unknown-data-key`、对 server-forbidden 键回 `forbidden-data-key`（frame-deny.ts:298/:305/:1056），均 4411；删除未知键回 `key-not-deletable`（:743）。客户端拒写诊断 reason 与服务端对齐：**本包全 forbidden → 'forbidden-data-key'，否则 'unknown-data-key'**。
- 漏斗尾 ns 来自 `applyUnifiedDocSnapshot → refreshNodeStoreFromDoc`（canvasCollabRuntime.ts:1535/:1584）——**outcome.node 已不是 ns 投影源**；复制节点的 ns 终写是 canvasStore.ts:1474 的原始 nsData 直写，与 doc 剥键结果各写各的。
- updateNodeData 循环序（canvasIntents.ts:225-263）：ephemeral(:226) → CLIENT_FORBIDDEN(:229) → text 域(:232) → xml 域(:244) → array 域(:253) → `v===undefined`(:261) → data.set(:262)。extConfig/storyboard 是 map，整对象 data.set 是现网合法形态（:582/:425 锚）。

**M1（nodeStore defaults 分流，含类型回退）**——nodeStore.ts：

```ts
const ROTATION_KEYS = ["imageRotation", "flipH", "flipV"] as const;

// 三键都满足才注入。缺任一键、或 yType 不是 lww、或 canCreate/canWrite 为假，整型不注入。
// 谓词必须落在这三个键名上（键名是 defaults 的对象，类型名才是被禁止的手写名单）——
// 若写成「该类型存在任意 lww 且可写的键」，videoGen 会重新注入三键，根因还在。
export const ROTATION_DEFAULT_TYPES: ReadonlySet<string> = new Set(
  Object.entries(DOC_SCHEMA_V4)
    .filter(([, def]) =>
      ROTATION_KEYS.every((k) => {
        const s = def.data[k];
        return s?.yType === "lww" && s.canCreate && s.canWrite;
      }),
    )
    .map(([type]) => type),
);

// 只看 allImages 这一键。multiImageGen.images 不在此列。
export const ALLIMAGES_DEFAULT_TYPES: ReadonlySet<string> = new Set(
  Object.entries(DOC_SCHEMA_V4)
    .filter(([, def]) => {
      const s = def.data.allImages;
      return s?.yType === "array" && s.canCreate && s.canWrite;
    })
    .map(([type]) => type),
);
```

- **类型回退**：updateConfig 的类型 = `existing?.type ?? useCanvasStore.getState().nodes.find((n) => n.id === id)?.type`（替换 nodeStore.ts:635，幽灵守卫之后）。useCanvasStore 已在文件顶部引入，action 体内读取，不新增循环依赖。ns 缺席、cs 在案时（canvasIntents.spec.ts:566 用例路径）类型回退为 imageGen，三键继续注入——:566 是 ns 缺席锚。
- defaults 三键与 `allImages: []` 分别包在对应集合上，且 `nodeType != null`；`imageGenDefaults` 只在 `nodeType === NODE_TYPES.IMAGE_GEN` 时应用（**删 `|| !nodeType`**——类型真正未知时不再写 style/quality/ratio）。imageExtGen 的 extConfig 默认保持原分支不动。

**M2（canvasIntents 拒写）**——canvasIntents.ts：

- `isSchemaWritable(nodeType, k)`：`typeof nodeType === "string"` 且 `DOC_SCHEMA_V4[nodeType]?.data[k]` 存在且 `yType !== "server-forbidden"`。map/text/xml/array 因此为真，交给已有域分支或整对象 data.set；类型或键缺席为假。
- 插入点钉死：`isMediaListDomainKey` 分支**之后**、`v === undefined` 之前。顺序钉的理由：判定放三个域分支之后，避免有人把谓词写成「只放行 lww」时误杀 map（extConfig/storyboard 整对象锚 :582/:425）。
- 不可写时 `rejectedKeys.add(k)` 并 continue——同时挡住未知键的 data.set 与 data.delete；可写键的 `v===undefined` 仍走原删除。ephemeral 与 CLIENT_FORBIDDEN 的 continue 在前不动，不进 rejectedKeys。
- **循环结束后**若 rejectedKeys 非空，一次 `recordCollabDiag('write_reject', { reason, via: 'schema', keys })`——本包全是 server-forbidden 时 reason 为 `forbidden-data-key`，否则为 `unknown-data-key`。

**A（addNode 后挡 + 复制行分流）**：

- **addNode 共用拒写**（canvasIntents.ts:202-210）：`ensure*DomainDefaults` 之后、`fillDoc` 之前，从 data 去掉 `!EPHEMERAL_DATA_KEYS.has(k) && !isSchemaWritable(type, k)` 的键——ephemeral 留给既有 `stripEphemeralDataKeys`（fillDoc 载荷面），不打 schema 诊断。有剥键时打一次 `write_reject`（reason 同 M2 分流）。**fillDoc 与返回的 effectiveNode 使用剥后的同一份 data**——返回值与写入源同形，防后人把返回值当第二写入源。videoGen 的 allImages 空数组是创建 seam 的合法域键，剥键与红测都不把它当毒键。
- **复制行分流**（canvasStore.ts:1444，只改这一处）：

```ts
...(ROTATION_DEFAULT_TYPES.has(resolveNodeType(sourceNode.type!))
  ? { imageRotation: 0, flipH: false, flipV: false }
  : {}),
```

  `transformMode: true` 保持无条件；resolveNodeType 已在同文件（:152）；集合从 nodeStore 引入，只在 addNodeWithEdge 函数体内读取。`:1474` 的 ns 直写行**本批不改**（其载荷=nsData 同源，:1444 分流后该链 ns 与 doc 同时干净）。

### 0.4 殃及面（生产调用点实测）

| 调用点 | 类型 | 中招键 |
|---|---|---|
| `VideoConfigPanel.tsx:133/155/203` | videoGen | rotation 三键 |
| `VideoGenNode.tsx:285/310/495` | videoGen | 同上 |
| `useStyleLibrary.ts:75/83` | imageGen/imageExtGen | 无（合法域） |
| `EraseBottomToolbar.tsx:199/238/278` | imageExtGen | 无 |
| `AddNodeMenu.tsx:247-254`（[refField]） | videoGen/imageGen/audioGen | videoGen 招三键；audioGen 招三键+allImages |
| `AudioGenNode.tsx:93` | audioGen | 同上 |
| `CanvasView.tsx:216` 素材库应用 | imageGen/videoGen | `thumbnailUrl` 键不在矩阵——现状经 addNode 直落 doc、服务端今日即拒（unknown-data-key）；A 落地后被剥（见 §0.6 外观面注记） |

### 0.5 红测清单（先落红再改产品；红测阶段不跑认证）

**改前必红（编号 6）**：

1. nodeStore.test.ts：videoGen `updateConfig({model:'m2'})` 后——ns `model==='m2'`（合法键落盘）且 rotation 三键 undefined、`style/quality` undefined（后两条钉 `imageGenDefaults` 删 `!nodeType`；ns 由漏斗尾 doc 快照刷新，断言 ns 即断言 doc）。
2. nodeStore.test.ts：audioGen `updateConfig({referenceAudio:'f1'})` 后——ns `referenceAudio==='f1'`（合法键落盘）且 doc/ns 无 allImages、无三键。只断毒键缺席会在整包 no-op 时假绿——**合法键落盘断言必带**。
3. canvasIntents.spec.ts：videoGen 同包 `{unknownKey:1, model:'m2'}`——unknownKey 进 rejectedKeys、doc 无该键、`model==='m2'` 照落。
4. canvasIntents.spec.ts：videoGen `{status:'done'}`——rejectedKeys 含 status、doc 零键、诊断 reason=**forbidden-data-key**（与服务端一致——不是 unknown-data-key）。
5. canvasIntents.spec.ts：addNode videoGen 载荷 `{model:'m', imageRotation:0, flipH:false, flipV:false, status:'idle', allImages:[]}`——doc `model` 在、`allImages` 为 Y.Array（创建 seam 合法域键，**不是毒键**）、三键/status 全无。
6. canvasStore.test.ts（addNodeWithEdge 用例区 :308 后）：真 doc+rw 装置种 videoGen 源 → `addNodeWithEdge(sourceId)` → ns 新节点三键全缺、`transformMode===true`。

**测试改写面（Task 1 同批——七条旧断言把非法写入锁成了成功，不改编译可过但 M2/A 落地必红；为保绿放行=拒写门禁失效）**：

| 旧断言 | 改成 |
|---|---|
| :105 删 temp（textInput 先种 temp 再 `{temp:undefined}` 断言键删掉） | ① 先种可删的 `model`，再 `{model:undefined}`，断言键消失（永久绿锚——合法键删除照旧）。② 追加：Y.Map 直接种上 temp 后 `{temp:undefined}` 被拒、键仍在（目标态红——M2 后绿） |
| :678 textInput 断言 `style==='写实'`（style 不在 textInput 矩阵） | 持久键改 textInput 的 `model`——doc `model` 落；editMode/transformMode 仍不进 doc（ephemeral 锚不动） |
| :693 addNode 断言 `fileId==='f1'` 落 doc/cs | doc 无 fileId、cs 无 fileId（forbidden 键创建帧服务端同样拒；Y2 B3 作者键=mediaId 由 :969 锚覆盖）；ephemeral 仍不进 doc（目标态红——A 后绿） |
| :709 textInput 上断言 `expanded===true`（expanded 只属 multiImageGen） | 节点类型改 multiImageGen：`expanded===true`、editMode 不进 doc（同语义换合法宿主，永久绿） |
| :937 textInput 断言 referenceImage/allImages 照写 | 种子去 mediaId（textInput 无该键——A 后剥），patch 加 `model:'m2'`：`model` 照写；referenceImage/allImages 不进 doc 且进 rejectedKeys（fileId/result 仍走 CLIENT_FORBIDDEN 剥除不进 rejectedKeys）（目标态红——M2 后绿） |
| :954 diff 断言 textInput 上 referenceImage 变更照落 doc | 节点改 imageGen（mediaId/referenceImage 均在矩阵）：`referenceImage='r1'` 照落、本地 fileId 变更不生成（同语义换合法宿主，永久绿） |
| :969 addNode 守卫 textInput 上 mediaId 直落 doc | 节点改 imageGen：doc `mediaId` 在、无 fileId（同语义换合法宿主，永久绿） |

改写纪律：只动夹具类型与非法键；ephemeral 剥除、mediaId 落创建、map 整对象（:582/:425）语义断言不动。

**改前必须已绿（锚——禁改用例）**：

7. `canvasIntents.spec.ts:566` ns 缺席 imageGen 仍注入三键（M1 类型回退唯一正例）。
8. `:582` updateExtConfig、`:425` storyboard 整对象落 doc（M2 不误杀 map）；multiImageGen allImages 仍 `array-domain-write-path-required`（顺序钉——判定在域分支后，域文案不变）。
9. nodeStore.test.ts 22b/22c（imageGen defaults 面锚）；:196（updateConfig defaults 断言面）；:1415（extConfig 剥除面）；:315（imageGen 零 write_reject 噪声面）。
10. Task 3 按测试名跑 1.3/1.4 + `canvasIntents.t17-array-domains.spec.ts` 全量——**不宣称 canvasIntents.spec 全绿**（1.5/1.6/:693/:105-②/:937 红是预期，Task 4 后三文件再全绿）。

### 0.6 边界与明确不做

- **症状 1**：不在本批（§0.1-A）。
- **历史 IDB 毒库**：不清扫、不垫数据。新会话开新代库不回放旧毒；病态会话刷新后进 diverged 冷启动只读档，点「放弃本地副本」即净。
- **服务端零改动**；shared 零改动（DOC_SCHEMA_V4 只读消费）。
- **extConfig/storyboard 不改 Y.Map**：整对象 data.set 是现网合法形态、测试锁死，本批不迁容器。
- **nodeStore.updateNodeData action（:586）不改**：生产调用只有多图节点写 expanded（矩阵内键）。
- **canDelete===false 的容器键**今天仍能被客户端 data.delete，服务端回 key-not-deletable；现网写点不走这条，不并进本批。
- **诊断遥测值域**：'unknown-data-key'/'forbidden-data-key'/'schema' 不在 TELEMETRY_DETAIL_SCHEMA 的 reason/via 受控值域——ring（本地诊断面 getRecentCollabDiag）留原值，遥测 sanitize 折 other。外观性折损接受（扩值域=改 shared，出批）。
- **thumbnailUrl**（CanvasView 素材库应用面）：键不在矩阵、服务端今日即拒——A 剥除后素材应用仍落 mediaId/mediaName（页面渲染面不消费 doc 内 thumbnailUrl；真读者=服务端 presign 注入面），本批不改 CanvasView 写点、不进矩阵。
- **不迁移、不垫历史数据**；**CLIENT_FORBIDDEN（fileId/result）语义载体不动**（strip 不上浮，与本批 rejectedKeys 语义不同、并存不合并）。
- **T34 重认证**：apps/web 三文件+三测试文件漂移面，批末另开重认证窗（红测阶段不跑认证）。

### 0.7 验收

- §0.5 编号 6 全红转绿、改写面目标态红全转绿、锚全绿。
- `pnpm verify` 37/37。
- 手工验收**只认视频节点**：新建画布→添加视频节点→选模型→上传参考视频→对视频节点点加号复制——全程无 4411、无 json 下载、无 diverged 横幅、右上角「已连接」。图片节点旋转/翻转保持原行为。
- 症状 1 单独观察口径见 §0.1-A。

### 0.8 v2→v3 六处纠偏记录（why）

1. **「禁改旧用例、Task 3 后 canvasIntents.spec 全绿」做不到**：同文件五条旧断言把矩阵外键锁成 doc 成功写入（:105/:678/:937/:693/:709）；为保绿放行=拒写门禁失效。v3 改写面表格（§0.5）逐条给出改法。
2. **Task 3 验收命令与红测 1.5 打架**：1.5 在 canvasIntents.spec.ts、剥键在 Task 4——Task 3 跑整文件必还有红，执行者会把 A 提前做进 M2。v3 改成按测试名跑 1.3/1.4 + t17 全量，不宣称整文件全绿。
3. **Review Focus「剥后 ns 同步取剥后形态」过时**：outcome.node 已不是 ns 投影源（ns=漏斗尾 doc 快照）；正确要求=剥后 effectiveNode 与 fillDoc 载荷同形。复制链 ns 终写=:1474 原始 nsData，:1444 分流后 ns 与 doc 同时干净，:1474 本批不改。
4. **「multiImageGen 的 allImages 会从 array-domain 变 unknown-data-key」对不上代码**：array-domain-write-path-required 打在 updateConfig（nodeStore 侧、进 updateNodeData 之前），multiImageGen 数组域键是 images；域回归锚在 t17 专文件，Task 3 文件过滤匹配不到它。顺序钉（判定在三个域分支之后）保留——防「只放行 lww」谓词误杀 map。
5. **红测 1.1/1.2 只断毒键缺席会假绿**：updateConfig 整包 no-op 时毒键同 undefined——必须同时断言合法键落上（model==='m2'、referenceAudio==='f1'）；1.1 另断 style/quality 缺席钉 imageGenDefaults 收窄。
6. **诊断 reason 与 4411 日志对齐**：status 在服务端是 forbidden-data-key 非 unknown-data-key——M2/A 的 reason 按本包键集分流，不能一律 unknown-data-key。

v3 补充核对（用户六处之外）：**:954/:969 同族**（textInput 上 referenceImage/mediaId 直落 doc——M2/A 落地同样红）进改写面；**thumbnailUrl**（CanvasView addNode 载荷、矩阵外键）进 §0.6 外观面；**遥测值域折叠**进 §0.6。

## 1. 背景

（§0 已含全部背景。实物证据=用户信封 JSON 三键；契约锚=`frame-deny.spec`/`collab-t24-deny-matrix.spec` unknown-data-key 拒 4411；defaults 注入有意设计锚=nodeStore.test.ts:753（imageGen 面合法）但类型判定缺失。）

## 2. 目标 / 非目标

**目标**：§0.3 三面（M1 含类型回退与 allImages 分流 / M2 含禁键执法与 reason 分流 / A 两点）。**非目标**：§0.6 全部。

## 3. 既有行为对齐（按原文做）

- imageGen 全部既有行为零变化（22b/22c/:196/:566 锚全绿）。
- text/xml/array 域键四分支顺序与文案原样；CLIENT_FORBIDDEN 剥除位次（:229 在前）原样。
- `EPHEMERAL_DATA_KEYS`/transformMode 无条件注入原样；frame-deny 服务端契约不动；updateExtConfig/storyboard 整对象落 doc 形态原样。
- 合法键删除照旧（`v===undefined` 走原删）；ephemeral 键不入 rejectedKeys、不打诊断。

## 4. 修复后行为（可执行面）

1. videoGen/audioGen/textInput/multiImageGen/group/videoEdit 的 updateConfig：rotation 三键与 allImages 不再出现于 ns 与 doc；model/referenceAudio/referenceVideo 等合法键照落。
2. updateNodeData：类型键集外或 server-forbidden 键——doc 零写+rejectedKeys 上浮（ns 随 doc 快照同拒）+单次 write_reject（reason 分流）留痕；合法键删除照旧。
3. addNode 载荷：矩阵外/禁键 fillDoc 前剥除（fillDoc 与返回 effectiveNode 同用剥后 data；域键 seam 物化不受影响）。
4. 复制：videoGen 源新节点无三键（transformMode 保留）；imageGen 源行为全同现状。
5. 用户症状 2 全链断：视频节点全生命周期无 4411、无信封下载、无 diverged 横幅。

## 5. 风险与裁定记录

- **M2 拒写改变「未知键静默落 ns/doc」现状**：§0.4 调用点全集比对，现产无 schema 外合法键消费者（thumbnailUrl 见 §0.6）。
- **派生条件用 yType+canCreate+canWrite 三元**：forbidden 键「存在」但不可写——键名集合谓词必须落在三键名上，禁写成「该类型存在任意 lww 可写键」。
- **nodeType 回退读 cs**：幽灵守卫（双缺才丢）已保证 cs 命中时节点真在案；回退只影响 defaults 判定，不改变 dispatch 语义；:566 是唯一正例锚。
- **测试改写面**：七条旧断言锁的是「矩阵外键也能落 doc」——改写只动夹具类型与非法键，语义锚（ephemeral/mediaId 落创建/map 整对象/:566/22b/22c）一字不动。
- **未来新键上线**：先改 shared 矩阵（同批走 T34 漂移流程），客户端派生集合自动跟进。
