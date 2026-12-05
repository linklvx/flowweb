# updateConfig 默认键漂移 4411 拒帧循环根修 Implementation Plan（v3）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 断掉「添加视频节点 → 4411 unknown-data-key 拒帧 → resync 循环 → 多个 canvas-draft-*.json → diverged 横幅」链：nodeStore defaults 按类型分流（含类型回退+allImages 分流）（M1）+ canvasIntents 未知/禁键拒写·updateNodeData 与 addNode 共用（M2+A 后挡）+ addNodeWithEdge 复制行分流（A）。

**Architecture:** 产品三文件全在 `apps/web/src/stores/`（nodeStore.ts / canvasIntents.ts / canvasStore.ts 仅 :1444 复制行）。判定单源=shared 既有 `DOC_SCHEMA_V4`（`@flowweb/shared` 入口 import，只读消费，零 shared 改动）。M1 派生 `ROTATION_DEFAULT_TYPES`+`ALLIMAGES_DEFAULT_TYPES`（谓词落在三键名/allImages 单键上，条件=`yType` + `canCreate` + `canWrite`）；M2 派生共用 `isSchemaWritable`（键不在类型 data 或 yType==='server-forbidden' 即拒，map/text/xml/array 因此为真）。TDD：Task 1 红测先落+旧断言改写并跑红自证 → Task 2 M1 → Task 3 M2（按测试名跑，不宣称整文件全绿）→ Task 4 A → Task 5 全量门禁。

**Tech Stack:** TypeScript strict、vitest、既有测试装置原样复用（nodeStore.test.ts 的 seedRwNodeForNs / canvasIntents.spec.ts 的 rec+fillDoc+doc 装置 / canvasStore.test.ts 的 addNodeWithEdge 用例区）。

**Spec:** `docs/superpowers/specs/2026-12-06-updateconfig-schema-drift-fix-design.md`（v3——含 v2→v3 六处纠偏记录 §0.8 与七条旧断言改写面 §0.5）

## Global Constraints

- **产品文件只三个**：nodeStore.ts、canvasIntents.ts、canvasStore.ts（仅 :1444 一处）。测试三文件：nodeStore.test.ts、canvasIntents.spec.ts、canvasStore.test.ts。零 shared 改动；零迁移、零垫数据。
- **判定全部从 DOC_SCHEMA_V4 派生，产品路径禁手写类型名单**（`'imageGen'`/`'imageExtGen'` 字面量不得出现在判定路径——测试断言面可用具体类型名）。`DOC_SCHEMA_V4` 从 `@flowweb/shared` 入口 import（nodeStore :3 import 行追加、canvasIntents :16-24 import 块追加），禁深路径。
- **派生谓词落在键名上**：三键集合=「三键都 lww+canCreate+canWrite 才注入」——禁写成「该类型存在任意 lww 可写键」（videoGen 会重新注入三键）；allImages 集合只看 allImages 单键（multiImageGen.images 不在列）。
- **M1 类型回退**：updateConfig 类型=`existing?.type ?? 画布节点 type`（幽灵守卫之后）。`imageGenDefaults` 的 `|| !nodeType` 删除。**canvasIntents.spec.ts:566 用例（ns 缺席 imageGen 断言 imageRotation===0）全程绿、禁改**。
- **M2 禁误杀 map/text/xml/array**：`isSchemaWritable` 只拒「键不在类型 data ∨ yType==='server-forbidden'」；extConfig/storyboard 整对象 data.set 是现网合法形态。:582/:425 两锚全程绿、禁改。
- **M2 位置钉死**：`isMediaListDomainKey` 分支之后、`v===undefined` 之前。ephemeral（:226）与 CLIENT_FORBIDDEN（:229）的 continue 在前不动、不进 rejectedKeys。**未知键删除同拒；合法键删除照旧。**
- **诊断 reason 分流（与服务端对齐）**：本包 rejectedKeys 全部来自 server-forbidden 键 → `reason:'forbidden-data-key'`；否则 → `reason:'unknown-data-key'`。via 恒 `'schema'`，detail 携 keys 数组。循环结束单次发射（非逐键噪声）。遥测值域外折 other 接受（spec §0.6——扩值域=改 shared，出批）。
- **addNode 后挡共用 isSchemaWritable**：`ensure*DomainDefaults` 之后、fillDoc 之前剥 `!EPHEMERAL_DATA_KEYS.has(k) && !isSchemaWritable(type,k)` 的键——ephemeral 留给既有 stripEphemeralDataKeys，不打 schema 诊断。fillDoc 与返回的 effectiveNode 用**剥后的同一份 data**。videoGen 的 allImages 空数组=创建 seam 合法域键，不是毒键。
- **复制行只改 :1444 一行**：三键按 `ROTATION_DEFAULT_TYPES.has(resolveNodeType(sourceNode.type!))` 条件注入；transformMode 无条件维持。禁扩散到 :1439/:1474 或其他行。
- **测试改写纪律（Task 1）**：七条旧断言（:105/:678/:693/:709/:937/:954/:969）按 spec §0.5 改写表执行——只动夹具类型与非法键；ephemeral 剥除、mediaId 落创建、map 整对象、:566、22b/22c 期望值一字不动。
- **症状 1 不在批**：不改横幅文案；「已连接后离线文案是否消失」单独观察另开根因，不混进视频验收。
- **imageGen 合法面锚原样**：22b/22c/:196/:566/:1415/:315 全程绿禁改。

## Review Focus

1. **M1 谓词形态**：派生集合必须逐条核对 DOC_SCHEMA_V4 三键条目真值（imageGen/imageExtGen 的 lww+canCreate+canWrite）与 forbidden 条目（yType='server-forbidden'、canCreate/canWrite=false）——「键存在」≠「可写」。
2. **M2 误杀面**：若判定写错（如只放行 lww 系），extConfig/storyboard map 整对象写会变 unknown-data-key 拒——:582/:425 两用例是钉。若顺序插错（域键分支之前），域键文案会被本分支抢答——t17 全量是钉。
3. **addNode 剥键的写入源同形**：剥后 data 必须同时是 fillDoc 载荷与返回的 effectiveNode——两处不得各持一份形状（ns=漏斗尾 doc 快照，非 outcome.node）。
4. **红测反假绿**：1.1/1.2 必须同时断言合法键落上（model==='m2'、referenceAudio==='f1'）——整包 no-op 时毒键缺席断言假绿。
5. **Task 3 验收边界**：按测试名跑 1.3/1.4 + t17 全量；1.5/1.6 与改写面目标态红仍红=预期。**不宣称 canvasIntents.spec 全绿**——那是 Task 4 后的态。

---

## File Structure

| 文件 | 责任 |
|---|---|
| `apps/web/src/stores/nodeStore.ts` | M1：类型回退 + 三键/allImages 派生集合分流 + imageGenDefaults 收窄 + 集合导出 |
| `apps/web/src/stores/canvasIntents.ts` | M2：isSchemaWritable + updateNodeData 新分支 + reason 分流诊断 + addNode 后挡共用 |
| `apps/web/src/stores/canvasStore.ts` | A：addNodeWithEdge :1444 三键按源类型分流（集合从 nodeStore 引入） |
| `apps/web/src/stores/nodeStore.test.ts` | 红测 1/2 + 22b/22c/:196/:1415/:315 锚维持 |
| `apps/web/src/stores/canvasIntents.spec.ts` | 红测 3/4/5 + 七条改写 + :566/:582/:425 锚维持 |
| `apps/web/src/stores/canvasStore.test.ts` | 红测 6（addNodeWithEdge 用例区追加） |

---

## Task 1：红测先行（6 红 + 7 改写 + 锚绿自证）

**Files:** nodeStore.test.ts、canvasIntents.spec.ts、canvasStore.test.ts

**Steps:**

- [ ] 1.1 nodeStore.test.ts（22c 后追加）：videoGen updateConfig 毒键断流——`seedRwNodeForNs('vid-drift', 'videoGen', { model: 'm' })` → `updateConfig('vid-drift', { model: 'm2' })` → ns 断言 `model==='m2'`（合法键落盘）+ `imageRotation/flipH/flipV` undefined + `style/quality` undefined（钉 imageGenDefaults 收窄；现状红）。ns 由漏斗尾 doc 快照刷新，断言 ns 即断言 doc。
- [ ] 1.2 nodeStore.test.ts：audioGen 同构——`seedRwNodeForNs('aud-drift', 'audioGen', { model: 'm' })` → `updateConfig({ referenceAudio: 'f1' })` → ns 断言 `referenceAudio==='f1'`（合法键落盘）+ doc/ns 无 allImages、无三键（现状红：mergeNodeData 无条件 `[]` 直落）。
- [ ] 1.3 canvasIntents.spec.ts：videoGen 同包未知键拒+合法键照落——fillDoc 种 videoGen → `dispatchCanvasIntent({type:'updateNodeData', patch:{ unknownKey:1, model:'m2' }})` → `rejectedKeys` 含 unknownKey、doc `data.get('unknownKey')===undefined`、`data.get('model')==='m2'`（现状红）。
- [ ] 1.4 canvasIntents.spec.ts：videoGen status 拒写——patch `{ status:'done' }` → rejectedKeys 含 status、doc 零键、诊断 reason=`forbidden-data-key`（现状红：status 是 server-forbidden，现网 data.set 直落）。
- [ ] 1.5 canvasIntents.spec.ts：addNode 载荷剥键——`dispatchCanvasIntent({type:'addNode', node:{ id:'a1', type:'videoGen', position:{x:0,y:0}, data:{ model:'m', imageRotation:0, flipH:false, flipV:false, status:'idle', allImages:[] }}})` → doc `model` 在、`allImages` 为 Y.Array（创建 seam 合法域键——不按毒键断）、三键/status 全无（现状红：fillDoc 直写全部）。
- [ ] 1.6 canvasStore.test.ts（addNodeWithEdge 用例区 :308 后追加）：真 doc+rw 装置种 videoGen 源 → `addNodeWithEdge(sourceId)` → ns 新节点三键全缺、`transformMode===true`（现状红）。
- [ ] 1.7 **旧断言改写**（spec §0.5 改写面表格逐条执行）：
  - :105 → 拆两用例：①种 `model:'m'` → `{model:undefined}` → 键消失（永久绿）；②Y.Map 直接种 temp → `{temp:undefined}` 被拒、键仍在（目标态红，M2 后绿）。
  - :678 → 持久键 `style:'写实'` 改 `model:'写实'`（textInput 矩阵内），doc 落 model；editMode/transformMode 断言不动。
  - :693 → addNode 载荷去 fileId 断言改「doc/cs 无 fileId」+ ephemeral 仍不进 doc（目标态红，A 后绿）；mediaId 作者键面由 :969 改写后锚覆盖。
  - :709 → 夹具类型改 multiImageGen（expanded 合法宿主），`expanded===true` + editMode 不进 doc，语义断言原样（永久绿）。
  - :937 → 种子改 `{}`、patch 改 `{ fileId:'m-new', result:'server-text', referenceImage:'ref-1', allImages:[{id:'a1'}], model:'m2' }`：断言 `model==='m2'` 照写、referenceImage/allImages 不进 doc 且进 rejectedKeys、fileId/result 仍走 CLIENT_FORBIDDEN 剥除（doc 零键、不进 rejectedKeys）、mediaId 仍 'm-old'（种子不变时）（目标态红，M2 后绿）。
  - :954 → 夹具改 imageGen + 种 `referenceImage:'r0'`（合法宿主）：`referenceImage='r1'` 照落 doc、本地 fileId 变更不生成（同语义换宿主，永久绿）。
  - :969 → 夹具改 imageGen：doc `mediaId` 在、无 fileId（同语义换宿主，永久绿）。
- [ ] 1.8 跑红自证：`pnpm --filter @flowweb/web test -- --run nodeStore.test canvasIntents.spec canvasStore.test` → 记录红绿分布：1.1-1.6 红、1.7 目标态红项（:105-②/:693/:937）红、永久绿改写项绿；锚组全绿：:566、:582、:425、t17 array-domain 文案、22b/22c、:196、:1415、:315。任何锚红=装置错，先修装置。**红测阶段不跑认证。**

**Verification:** 红 6+改写目标态红 3；改写永久绿项与锚 4 组全绿。

---

## Task 2：M1 实现——mergeNodeData 类型回退+三面分流

**Files:** nodeStore.ts

**Steps:**

- [ ] 2.1 import 行（:3）追加 `DOC_SCHEMA_V4`。
- [ ] 2.2 模块级派生（mergeNodeData 上方）：`ROTATION_KEYS` + `ROTATION_DEFAULT_TYPES`（三键都 lww+canCreate+canWrite 才注入——谓词落在键名上，禁「任意 lww 可写键」形态）+ `ALLIMAGES_DEFAULT_TYPES`（只看 allImages 单键 yType==='array'+canCreate+canWrite）。加 `export`（Task 4 复制行消费）。注记一行：派生单源、禁手写名单、forbidden「存在≠可写」。
- [ ] 2.3 updateConfig（:635）类型回退：`const nodeType = existing?.type ?? useCanvasStore.getState().nodes.find((n)=>n.id===id)?.type;`——注记一行（:566 ns 缺席路径锚）。
- [ ] 2.4 mergeNodeData 通用 defaults（:340-349）：三键注入改 `nodeType != null && ROTATION_DEFAULT_TYPES.has(nodeType)` 包住；`allImages: []` 改 `nodeType != null && ALLIMAGES_DEFAULT_TYPES.has(nodeType)` 分流；`imageGenDefaults` 应用条件（:374）删 `|| !nodeType`；imageExtGen 的 extConfig 分支原样。
- [ ] 2.5 跑 1.1/1.2 转绿；:566、22b/22c、:196、:1415、:315 锚维持绿。`pnpm --filter @flowweb/web test -- --run nodeStore.test` 全绿。

**Verification:** nodeStore.test 全绿；1.3-1.6 与 1.7 目标态红仍红（M2/A 未实施——预期）。

---

## Task 3：M2 实现——updateNodeData 未知/禁键拒写

**Files:** canvasIntents.ts

**Steps:**

- [ ] 3.1 import 块追加 `DOC_SCHEMA_V4`。
- [ ] 3.2 模块级 `export function isSchemaWritable(nodeType: unknown, k: string): boolean`——`typeof nodeType === 'string'` 且 `DOC_SCHEMA_V4[nodeType]?.data[k]` 存在且 `yType !== 'server-forbidden'`。注记一行：map/text/xml/array 走现有分支/整对象 data.set（本函数只拒键缺席与禁键，禁只放行 lww 系）。
- [ ] 3.3 updateNodeData 循环插入判定——**位置钉死**：`isMediaListDomainKey` 分支之后、`v===undefined` 之前；`!isSchemaWritable(nodeType, k)` 时 `rejectedKeys.add(k)` + continue（未知键 data.set 与 data.delete 同拦；可写键 `v===undefined` 照旧走删）。
- [ ] 3.4 循环结束后：rejectedKeys 非空时单次 `recordCollabDiag('write_reject', { reason: <全 forbidden ? 'forbidden-data-key' : 'unknown-data-key'>, via: 'schema', keys: [...rejectedKeys] })`。
- [ ] 3.5 跑 1.3/1.4 转绿（**按测试名跑**：`pnpm --filter @flowweb/web test -- --run canvasIntents.spec -t "…" ` 点名 1.3/1.4 两用例）+ `canvasIntents.t17-array-domains.spec.ts` 全量绿（顺序钉+域文案不变）；:582/:425/:566 锚绿。**1.5/1.6/:105-②/:937 仍红=预期，不宣称 canvasIntents.spec 全绿。**

**Verification:** 1.3/1.4 绿 + t17 全绿 + 锚绿；改写目标态红与 1.5/1.6 留待 Task 4。

---

## Task 4：A 实现——addNode 后挡 + 复制行分流

**Files:** canvasIntents.ts、canvasStore.ts、（nodeStore 集合已在 Task 2 导出）

**Steps:**

- [ ] 4.1 canvasIntents.ts addNode 分支（:202-210）：`ensure*DomainDefaults` 之后、fillDoc 之前，从 data 剥掉 `!EPHEMERAL_DATA_KEYS.has(k) && !isSchemaWritable(intent.node.type, k)` 的键——ephemeral 留给既有 `stripEphemeralDataKeys`；有剥键时单次 `recordCollabDiag('write_reject', { reason: <全 forbidden ? 'forbidden-data-key' : 'unknown-data-key'>, via: 'schema', keys })`。**fillDoc 与返回的 effectiveNode 用剥后的同一份 data**（写入源同形——返回值不是第二写入源）。
- [ ] 4.2 canvasStore.ts :1444 复制行分流：三键改 `...(ROTATION_DEFAULT_TYPES.has(resolveNodeType(sourceNode.type!)) ? { imageRotation:0, flipH:false, flipV:false } : {})`；transformMode 无条件维持。集合从 nodeStore 引入（action 体内读取）。注记一行（复制源类型分流——毒源不携三键）。:1474 不改（载荷=nsData 同源，分流后 ns 与 doc 同时干净）。
- [ ] 4.3 跑 1.5/1.6 转绿 + 1.7 目标态红项（:105-②/:693/:937）转绿；canvasStore.test 全量绿（imageGen 复制用例 :270/:297/:308 维持——imageGen 源分流后行为不变）。

**Verification:** 红 6 全绿；三测试文件全绿。

---

## Task 5：全量门禁 + 批末收口

**Steps:**

- [ ] 5.1 三测试文件全量：`pnpm --filter @flowweb/web test -- --run nodeStore.test canvasIntents.spec canvasStore.test` 全绿（Task 4 后的态——此前每步已分批验过）。
- [ ] 5.2 `pnpm verify`（37 步全绿：web-test 全量、tsc 零错、lint）。任一步红→先隔离复跑定性（四族在册 flake 判据），隔离仍红=本批回归回修。
- [ ] 5.3 手工验收清单（只认视频节点）：新建画布→添加视频节点→选模型→上传参考视频→对视频节点点加号复制——全程无 4411、无 json 下载、无 diverged 横幅、右上角「已连接」。图片节点旋转/翻转回归原行为。空画布刷新单独观察「已连接后离线文案是否消失」（症状 1 分层口径 spec §0.1-A——若不消失另开根因，不在本批）。
- [ ] 5.4 T34 重认证：apps/web 三文件+三测试文件漂移面，批末另开窗口跑六份 manifest+G1 探针（按「最后一笔 apps/ 改动落完再跑探针」顺序规则）；红测阶段不跑认证。
- [ ] 5.5 final-report 落档；CI 面 flake 按四族判据处置。

**Verification:** verify 37/37 + 手工验收全过 + 工作树干净。

---

## Success Criteria

1. Task 1 红绿分布精确（红 6=两面根因+后挡+复制；改写面七条按表执行、目标态红 3 在册；锚 4 组=imageGen 合法面/map 不误杀/顺序钉/ns 缺席回退）。
2. 产品改动三文件、判定零手写名单（产品面 grep 不出 `'imageGen','imageExtGen'` 判定字面量）。
3. `pnpm verify` 37/37；T34 重认证另窗完成。
4. 视频节点全生命周期无 4411、无信封下载、无 diverged 横幅；imageGen 行为零变化。
