# updateConfig 默认键漂移 4411 拒帧循环根修 Implementation Plan（v2）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 断掉「添加视频节点 → 4411 unknown-data-key 拒帧 → resync 循环 → 多个 canvas-draft-*.json → diverged 横幅」链：nodeStore defaults 按类型分流（含类型回退+allImages 分流）（M1）+ canvasIntents 未知/禁键拒写·updateNodeData 与 addNode 共用（M2+A 后挡）+ addNodeWithEdge 复制行分流（A）。

**Architecture:** 产品三文件全在 `apps/web/src/stores/`（nodeStore.ts / canvasIntents.ts / canvasStore.ts 仅 :1443-1444 复制行）。判定单源=shared 既有 `DOC_SCHEMA_V4`（`@flowweb/shared` 入口 import，只读消费，零 shared 改动）。M1 派生 `ROTATION_DEFAULT_TYPES`+`ALLIMAGES_DEFAULT_TYPES`（条件=`yType==='lww' && canCreate && canWrite` / `yType==='array'`）；M2 派生共用拒写函数（键不在类型 data 或 yType==='server-forbidden' 即拒）。TDD：Task 1 红测先落跑红自证 → Task 2 M1 → Task 3 M2 → Task 4 addNode 后挡+复制行 → Task 5 全量门禁。

**Tech Stack:** TypeScript strict、vitest、既有测试装置原样复用（nodeStore.test.ts 的 seedRwNodeForNs / canvasIntents.spec.ts 的 fillDoc+doc 装置 / canvasStore.test.ts 的 addNodeWithEdge 用例区）。

**Spec:** `docs/superpowers/specs/2026-12-06-updateconfig-schema-drift-fix-design.md`（v2）

## Global Constraints

- **产品文件只三个**：nodeStore.ts、canvasIntents.ts、canvasStore.ts（仅 :1443-1444 一处）。测试三文件：nodeStore.test.ts、canvasIntents.spec.ts、canvasStore.test.ts（复制路径断言进既有 addNodeWithEdge 用例区）。零 shared 改动；零迁移、零垫数据。
- **判定全部从 DOC_SCHEMA_V4 派生，产品代码禁手写类型名单**（`'imageGen'`/`'imageExtGen'` 字面量不得出现在判定路径——测试断言面可用具体类型名）。
- **派生条件禁只查键存在**：三键集合=`yType==='lww' && canCreate && canWrite`；allImages 集合=`yType==='array'`。forbidden 键「存在」但 canCreate/canWrite=false——存在性判定的漏洞正是 v1 被否点之一。
- **M1 类型回退**：updateConfig 类型取 ns，ns 缺席回退画布节点 type（`useCanvasStore.getState().nodes`）。`imageGenDefaults` 的 `|| !nodeType` 删除——类型真未知不写 style/quality/ratio。**canvasIntents.spec.ts:566 用例（ns 缺席 imageGen 断言 imageRotation===0）必须全程绿、禁改**。
- **M2 禁误杀 map/text/xml/array**：判定只拒「键不在类型 data ∨ yType==='server-forbidden'」；extConfig/storyboard 整对象 data.set 是现网合法形态。updateExtConfig 用例（canvasIntents.spec.ts:582）与 storyboard 用例（:425/:311）全程绿、禁改。
- **M2 位置钉死**：text/xml/array 三域键分支之后、`v===undefined` 之前。**未知键的删除一并拒**；合法键删除照旧。fileId 仍走既有 CLIENT_FORBIDDEN 剥除（:229 在前不并案）；status/trimTaskStatus/nodeStatus 归 M2 挡。
- **addNode 后挡与 updateNodeData 共用同一拒写函数**：addNode 分支在 `ensure*DomainDefaults` 补齐之后、fillDoc 之前剥非法键+打一次 write_reject；ns 侧取剥后形态（ns 与 doc 不得一个有三键一个没有）。
- **复制行只改 :1444 一行**：三键按源类型 ∈ 三键集合条件注入；transformMode 无条件维持。禁扩散到 :1439 或其他行。
- **TDD 顺序**：Task 1 全部红测先落地并跑红自证，产品改动才开工；红测阶段不跑认证。
- **症状 1 不在批**：不改横幅文案；「已连接后离线文案是否消失」单独观察另开根因，不混进视频验收。
- **imageGen 22b/22c（nodeStore.test.ts:753-784）原样**：合法面锚，全程绿禁改。
- **诊断口径**：拒写统一 `recordCollabDiag('write_reject', { reason: 'unknown-data-key', via: 'schema' })`（与既有 write_reject 家族同形）。

## Review Focus

1. **M1 回退漏路径**：类型回退只补 updateConfig（nodeStore :635 处）；其他 mergeNodeData 调用点无（已核唯一调用点）。回退后 ns 缺席+cs 在案的 imageGen 必须仍注入三键——:566 用例是唯一锚。
2. **M2 误杀面**：若判定写错（如只放行 lww 系），extConfig/storyboard map 整对象写会变 unknown-data-key 拒——:582/:425 两用例是钉。若顺序插错（域键分支之前），multiImageGen allImages 文案会从 array-domain 变 unknown-data-key——红测 8 钉。
3. **addNode 剥键的 ns 同步面**：剥后形态必须同时进 fillDoc 载荷与返回的 effectiveNode（canvasIntents addNode 分支返回值是 ns 投影源——:209-210）。
4. **派生条件的三元完整性**：Review 逐条比对 DOC_SCHEMA_V4 中三键条目（imageGen/imageExtGen 的 lww+canCreate+canWrite 真值）与 forbidden 条目形态。
5. **import 出口纪律**：`DOC_SCHEMA_V4` 从 `@flowweb/shared` 入口取（nodeStore :3 import 行、canvasIntents :16-24 import 块），禁深路径。

---

## File Structure

| 文件 | 责任 |
|---|---|
| `apps/web/src/stores/nodeStore.ts` | M1：类型回退 + 三键/allImages 派生集合分流 + imageGenDefaults 收窄 |
| `apps/web/src/stores/canvasIntents.ts` | M2：拒写函数（updateNodeData 新分支）+ addNode 后挡共用 |
| `apps/web/src/stores/canvasStore.ts` | A：addNodeWithEdge :1444 三键按源类型分流 |
| `apps/web/src/stores/nodeStore.test.ts` | 红测 1/2 + 22b/22c 锚维持 |
| `apps/web/src/stores/canvasIntents.spec.ts` | 红测 3/4/5 + 锚 7/8（:566/:582/:425/域键顺序）维持 |
| `apps/web/src/stores/canvasStore.test.ts` | 红测 6（addNodeWithEdge 用例区追加） |

---

## Task 1：红测先行（6 红 + 4 锚绿自证）

**Files:** nodeStore.test.ts、canvasIntents.spec.ts、canvasStore.test.ts

**Steps:**

- [ ] 1.1 nodeStore.test.ts（22c 后追加）：「videoGen updateConfig 后 ns 与 doc 均无 rotation 三键」——`seedRwNodeForNs('vid-drift', 'videoGen', { model: 'm' })` → `updateConfig('vid-drift', { model: 'm2' })` → ns 快照三键 undefined（现状红）。
- [ ] 1.2 nodeStore.test.ts：「audioGen updateConfig 后 doc 无 allImages、ns 无三键」——同构种子 audioGen → `updateConfig({ referenceAudio: 'f1' })` → doc `data.get('allImages')===undefined`（现状红：mergeNodeData 无条件 `[]` 直落）。
- [ ] 1.3 canvasIntents.spec.ts：「updateNodeData 同包未知键拒+合法键照落」——fillDoc 种 videoGen → `dispatchCanvasIntent({type:'updateNodeData', patch:{ unknownKey:1, model:'m2' }})` → `rejectedKeys` 含 unknownKey、doc `data.get('unknownKey')===undefined`、`data.get('model')==='m2'`（现状红）。
- [ ] 1.4 canvasIntents.spec.ts：「videoGen status 拒写不 data.set」——patch `{ status:'done' }` → rejectedKeys 含 status、doc 零键（现状红：status 是 server-forbidden，现网 data.set 直落）。
- [ ] 1.5 canvasIntents.spec.ts：「addNode 载荷携矩阵外键 doc 不落」——`dispatchCanvasIntent({type:'addNode', node:{id:'a1', type:'videoGen', position:{x:0,y:0}, data:{ model:'m', imageRotation:0, flipH:false, flipV:false, status:'idle' }}})` → doc data 无三键无 status、model 在（现状红：fillDoc 直写全部）。
- [ ] 1.6 canvasStore.test.ts（addNodeWithEdge 用例区 :297-328 后追加）：「复制 videoGen 源新节点无三键、transformMode 在」——真 doc+rw 装置（同 :308 用例形态）种 videoGen 源 → `addNodeWithEdge(sourceId)` → ns 新节点三键全缺、`transformMode===true`（现状红）。
- [ ] 1.7 跑红自证：`pnpm --filter @flowweb/web test -- --run nodeStore.test canvasIntents.spec canvasStore.test` → 1.1-1.6 全红；同时锚组全绿：:566（ns 缺席 imageGen 注入三键）、:582 updateExtConfig、:425 storyboard、multiImageGen allImages array-domain 文案、22b/22c。记录红绿分布——任何锚红=装置错，先修装置。

**Verification:** 红 6（M1×2+M2×2+addNode 后挡×1+复制行×1）+锚 4 组全绿。

---

## Task 2：M1 实现——mergeNodeData 类型回退+三面分流

**Files:** nodeStore.ts

**Steps:**

- [ ] 2.1 import 行（:3）追加 `DOC_SCHEMA_V4`。
- [ ] 2.2 模块级派生（mergeNodeData 上方）：`ROTATION_DEFAULT_TYPES`（条件=`yType==='lww' && canCreate && canWrite` 三元齐备）+ `ALLIMAGES_DEFAULT_TYPES`（条件=`data.allImages?.yType==='array'`）。注记一行：派生单源、禁手写名单、forbidden「存在≠可写」。
- [ ] 2.3 updateConfig（:635）类型回退：`const nodeType = existing?.type ?? useCanvasStore.getState().nodes.find((n)=>n.id===id)?.type;`——注记一行（:566 ns 缺席路径锚）。
- [ ] 2.4 mergeNodeData 通用 defaults（:340-349）：三键注入改 `nodeType != null && ROTATION_DEFAULT_TYPES.has(nodeType)` 包住；`allImages: []` 改同款 `ALLIMAGES_DEFAULT_TYPES.has(nodeType)` 分流；`imageGenDefaults` 应用条件（:374）删 `|| !nodeType`。
- [ ] 2.5 跑 Task 1：1.1/1.2 转绿；:566、22b/22c 锚维持绿。`pnpm --filter @flowweb/web test -- --run nodeStore.test` 全绿。

**Verification:** nodeStore.test 全绿；1.3-1.6 仍红（M2/A 未实施——预期）。

---

## Task 3：M2 实现——updateNodeData 未知/禁键拒写

**Files:** canvasIntents.ts

**Steps:**

- [ ] 3.1 import 块（:16-24）追加 `DOC_SCHEMA_V4`。
- [ ] 3.2 模块级新增共用拒写函数 `isSchemaWritable(nodeType: string, k: string): boolean`——`DOC_SCHEMA_V4[nodeType]?.data[k]` 存在且 `yType!=='server-forbidden'` 即真；类型/键缺席=false。注记一行：map/text/xml/array 走现有分支（本函数只管标量+map 整对象两类 data.set 面，禁只放行 lww 系）。
- [ ] 3.3 updateNodeData 循环插入判定——**位置钉死**：`isMediaListDomainKey` 分支之后、`v===undefined` 之前；`!isSchemaWritable(nodeType,k)` 时 `rejectedKeys.add(k)`+`recordCollabDiag('write_reject',{reason:'unknown-data-key',via:'schema'})`+continue。**未知键删除同拒**（判定移到删键分支之前统一拦截——合法键 `v===undefined` 照旧走删）。
- [ ] 3.4 跑 Task 1：1.3/1.4 转绿；1.5/1.6 仍红（A 未实施）；:582/:425/storyboard、multiImageGen array-domain 文案、:566 全绿。`pnpm --filter @flowweb/web test -- --run canvasIntents.spec` 全绿。

**Verification:** canvasIntents.spec 全绿（锚零改动零变红）。

---

## Task 4：A 实现——addNode 后挡 + 复制行分流

**Files:** canvasIntents.ts、canvasStore.ts、nodeStore.ts（导出集合）

**Steps:**

- [ ] 4.1 nodeStore.ts 导出 `ROTATION_DEFAULT_TYPES`（测试/复制行消费面）。
- [ ] 4.2 canvasIntents.ts addNode 分支（:202-209）：`ensure*DomainDefaults` 补齐之后、fillDoc 之前，对 `effectiveNode.data` 过一遍 `isSchemaWritable(node.type,k)`——非法键剥除+一次 `recordCollabDiag('write_reject',{reason:'unknown-data-key',via:'schema'})`（整包单次非逐键噪声）+剥后形态同时进 fillDoc 载荷与返回的 effectiveNode（ns 投影源同形态）。
- [ ] 4.3 canvasStore.ts :1444 复制行分流：三键改 `...(ROTATION_DEFAULT_TYPES.has(resolveNodeType(sourceNode.type!)) ? { imageRotation:0, flipH:false, flipV:false } : {})`；transformMode 无条件维持。注记一行（复制源类型分流——毒源不携三键）。
- [ ] 4.4 跑 Task 1：1.5/1.6 转绿；canvasStore.test 全量绿（imageGen 复制用例 :271/:297/:308 维持——imageGen 源分流后行为不变）。

**Verification:** 红 6 全绿；三测试文件全绿。

---

## Task 5：全量门禁 + 批末收口

**Steps:**

- [ ] 5.1 `pnpm verify`（37 步全绿：web-test 全量、tsc 零错、lint）。任一步红→先隔离复跑定性（四族在册 flake 判据），隔离仍红=本批回归回修。
- [ ] 5.2 手工验收清单（只认视频节点）：新建画布→添加视频节点→选模型→上传参考视频→对视频节点点加号复制——全程无 4411、无 json 下载、无 diverged 横幅、右上角「已连接」。图片节点旋转/翻转回归原行为。空画布刷新单独观察「已连接后离线文案是否消失」（症状 1 分层口径 spec §0.1-A——若不消失另开根因，不在本批）。
- [ ] 5.3 T34 重认证：apps/web 三文件漂移面，批末另开窗口跑六份 manifest+G1 探针（按「最后一笔 apps/ 改动落完再跑探针」顺序规则）；红测阶段不跑认证。
- [ ] 5.4 final-report 落档；CI 面 flake 按四族判据处置。

**Verification:** verify 37/37 + 手工验收全过 + 工作树干净。

---

## Success Criteria

1. Task 1 红绿分布精确（红 6=两面根因+后挡+复制；锚 4 组=imageGen 合法面/map 不误杀/顺序钉/ns 缺席回退）。
2. 产品改动三文件、判定零手写名单（产品面 grep 不出 `'imageGen','imageExtGen'` 判定字面量）。
3. `pnpm verify` 37/37；T34 重认证另窗完成。
4. 视频节点全生命周期无 4411、无信封下载、无 diverged 横幅；imageGen 行为零变化。
