# updateConfig 默认键漂移 4411 拒帧循环根修 Implementation Plan（v4）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **v4 收口定稿（用户现码核对落档，机制零改动）**：①「mergeNodeData 零变化」头注作废、改可执行约束+第 3 参必填（Global Constraints K 条）；②1.1a/1.1b/1.2 补零 write_reject（audioGen 腿=视频落盘锁盖不住的 M1 分流钉）；③census ㉘ 不作 K 证据、K=三份实物（Task 0.7）+snapshot-filter 表头注释同批勘正（Task 0.5）；④Task 3 `-t` 钉死固定用例名（Task 3.5）；⑤frozenIdentityArgs 真身=execution-request.service.ts:584（execution.service.ts:599 是终态迁移，不是读点）。详见 spec §0.10。**开工门已解除**：用户确认按 v4 契约开发；开工前仅勘正规格三句（§0.4/§0.7/§0.6），产品四面保持现稿。

**Goal:** 断掉「添加视频节点 → 4411 unknown-data-key 拒帧 → resync 循环 → 多个 canvas-draft-*.json → diverged 横幅」链：矩阵键登记（K——videoGen resolution/duration/audio 三键入矩阵+白名单+类型+契约，先立——后续三面的判定底表）+ nodeStore defaults 按类型分流（含类型回退+allImages 分流）（M1）+ canvasIntents 未知/禁键拒写·updateNodeData 与 addNode 共用（M2+A 后挡）+ addNodeWithEdge 复制行分流（A）。

**Architecture:** 判定单源=shared `DOC_SCHEMA_V4`（`@flowweb/shared` 入口 import，只读消费）。K 面扩 shared 三文件（doc-schema-v4.ts + 两测试）与 apps/api 快照白名单（键登记配套）。M1 派生 `ROTATION_DEFAULT_TYPES`+`ALLIMAGES_DEFAULT_TYPES`（谓词落在三键名/allImages 单键上）；M2 派生共用 `isSchemaWritable` + reason 分流函数（update/addNode 共用）。TDD：Task 0 矩阵批先立（同 commit 红转绿——pre-commit 静态档含 shared-test，红态提交不进去）→ Task 1 红测+改写并跑红自证 → Task 2 M1 → Task 3 M2（按固定用例名跑+落盘锁）→ Task 4 A → Task 5 全量门禁。

**Tech Stack:** TypeScript strict、vitest、既有测试装置原样复用（nodeStore.test.ts 的 seedRwNodeForNs / canvasIntents.spec.ts 的 rec+fillDoc+doc 装置 / canvasStore.test.ts 的 addNodeWithEdge 用例区 / shared frame-deny.spec.ts 的 frameOf+legalNode 构造器）。

**Spec:** `docs/superpowers/specs/2026-12-06-updateconfig-schema-drift-fix-design.md`（v4 收口定稿——含 §0.9 v3→v4 纠偏、§0.10 v4 收口记录与七条旧断言改写面 §0.5）

## Global Constraints

- **漂移面（T34 清点口径）**：产品四文件=apps/web nodeStore.ts、canvasIntents.ts、canvasStore.ts（仅 :1444 一处）+ apps/api snapshot-filter.util.ts（WHITELIST.videoGen 一行+表头注释勘正）；shared 三文件=doc-schema-v4.ts（videoGen.data 三键）+ schema-contract.spec.ts + frame-deny.spec.ts；测试三文件=nodeStore.test.ts、canvasIntents.spec.ts、canvasStore.test.ts。零迁移、零垫数据。**没有第二份类型名单**——census/WHITELIST 是键登记配套单点。
- **判定全部从 DOC_SCHEMA_V4 派生，产品路径禁手写类型名单**（`'imageGen'`/`'imageExtGen'` 字面量不得出现在判定路径——测试断言面可用具体类型名）。`DOC_SCHEMA_V4` 从 `@flowweb/shared` 入口 import（nodeStore/canvasIntents 既有 import 行追加），禁深路径。
- **K 三键工厂**：`lww({ inExecutionPlan: true })`，与 imageGen.resolution、videoGen.ratio 同形；落位在 videoGen.data 的 ratio 行后（执行参数同族相邻）。**resolution/duration/audio 不进入任何 defaults**（默认值入 doc 会在用户没点配置时改掉计价身份；面板 `?? '1080p'/?? 5/?? true` 只做显示）。**mergeNodeData 仍按 M1 改两处注入条件**（三键/allImages 集合分流）并**删 imageGenDefaults 的 `|| !nodeType`**；mergeNodeData 第 3 参改必填 `nodeType: string`；updateConfig 在幽灵守卫之后取 `existing?.type ?? 画布节点 type`，取不到即 return、不再调用 merge——类型回退+守卫之后 `|| !nodeType` 是死代码，必填参数令该子句写不回来。
- **派生谓词落在键名上**：三键集合=「三键都 lww+canCreate+canWrite 才注入」——禁写成「该类型存在任意 lww 可写键」（videoGen 会重新注入三键）；allImages 集合只看 allImages 单键（multiImageGen.images 不在列）。
- **M1 类型回退**：updateConfig 类型=`existing?.type ?? 画布节点 type`（幽灵守卫之后）。`imageGenDefaults` 的 `|| !nodeType` 删除。**canvasIntents.spec.ts:566 用例（ns 缺席 imageGen 断言 imageRotation===0）全程绿、禁改**。
- **M2 禁误杀 map/text/xml/array**：`isSchemaWritable` 只拒「键不在类型 data ∨ yType==='server-forbidden'」；extConfig/storyboard 整对象 data.set 是现网合法形态。:582/:425 两锚全程绿、禁改。
- **M2 位置钉死**：`isMediaListDomainKey` 分支之后、`v===undefined` 之前。ephemeral（:226）与 CLIENT_FORBIDDEN（:229）的 continue 在前不动、不进 rejectedKeys。**未知键删除同拒；合法键删除照旧。**
- **诊断 reason 分流函数（update/addNode 共用）**：入参 (nodeType, keys)，全 server-forbidden → `reason:'forbidden-data-key'`；否则 → `reason:'unknown-data-key'`。via 恒 `'schema'`，detail 携 keys 数组。循环结束单次发射（非逐键噪声）。schema 拒键独立小集——域分支既有 write_reject 诊断面不动、不并入（防同键双发）。遥测值域外折 other 接受（spec §0.6——扩值域=改 shared，出批）。
- **addNode 后挡共用 isSchemaWritable**：`ensure*DomainDefaults` 之后、fillDoc 之前剥 `!EPHEMERAL_DATA_KEYS.has(k) && !isSchemaWritable(type,k)` 的键——ephemeral 留给既有 stripEphemeralDataKeys，不打 schema 诊断。fillDoc 与返回的 effectiveNode 用**剥后的同一份 data**。videoGen 的 allImages 空数组=创建 seam 合法域键，不是毒键。
- **复制行只改 :1444 一行**：三键按 `ROTATION_DEFAULT_TYPES.has(resolveNodeType(sourceNode.type!))` 条件注入；transformMode 无条件维持。集合经既有 `from './nodeStore'` import 行追加（顶层绑定安全——canvasStore↔nodeStore 循环依赖已存在，集合本身只依赖 schema），**模块初始化时不要调用它**，只在 addNodeWithEdge 函数体内读取。禁扩散到 :1439/:1474 或其他行。
- **测试改写纪律（Task 1）**：七条旧断言（:105/:678/:693/:709/:937/:954/:969）按 spec §0.5 改写表执行——只动夹具类型与非法键；ephemeral 剥除、mediaId 落创建、map 整对象、:566、22b/22c 期望值一字不动。**:937 以 spec §0.5 为准**（旧计划正文「mediaId 仍为 m-old」作废——种子改 {}、不断言 mediaId）。**:693 保持 textInput**（fileId 在 textInput 是未知键非 server-forbidden，不断言 reason）。**:105 第二半 Y.Map 直接种 temp**（不走 addNode——A 落地后走 addNode 种的未知键会被剥，删键用例没有键可拒）。
- **rec 改造**：加可选第 4 参 type（默认 `'textInput'`），其余用例不动；换类型的用例必须自带 data（默认 `{content:'hi'}` 的 content 在新类型上是未知键）。
- **症状 1 不在批**：不改横幅文案；「已连接后离线文案是否消失」单独观察另开根因，不混进视频验收。
- **imageGen 合法面锚原样**：22b/22c/:196/:566/:1415/:315 全程绿禁改。
- **pre-commit 静态档事实**（编排依据）：`--tier=fast --static-only` 12 步含 shared-build/shared-test/web-tsc（vitest 扫磁盘文件非 staged 面）——shared 红测不可红态提交；web-test 不在静态档——web 红测可红态提交。gitleaks 门禁另在（与测试无关）。

## Review Focus

1. **K 谓词形态**：三键必须逐键核对 DOC_SCHEMA_V4 真值——imageGen/imageExtGen 的 lww+canCreate+canWrite 为真、其余六类型为假（矩阵三键缺席=has 前置过滤）。三键新条目与 imageGen.resolution 同形（lww+inExecutionPlan:true+canCreate/canWrite/canDelete=true）。
2. **M2 误杀面**：若判定写错（如只放行 lww 系），extConfig/storyboard map 整对象写会变 unknown-data-key 拒——:582/:425 两用例是钉。若顺序插错（域键分支之前），域键文案会被本分支抢答——t17 全量是钉。
3. **错序防护**：视频配置落盘锁（Task 0 落、今天绿）在 Task 3 验收必带——矩阵若缺三键，M2 会把三键拒写、此锁立刻红。frame-deny 帧正例同理（矩阵批内转绿后恒绿）。
4. **addNode 剥键的写入源同形**：剥后 data 必须同时是 fillDoc 载荷与返回的 effectiveNode——两处不得各持一份形状（ns=漏斗尾 doc 快照，非 outcome.node）。
5. **红测反假绿**：1.1a/1.1b 拆分后各自钉一腿——a 钉「ns 在场（用户链）」，b 钉「ns 缺席时 style/quality/ratio 缺席（删 || !nodeType）」；1.2 必带 referenceAudio==='f1' 落盘断言；落盘锁与帧正例防「M2 先落地、矩阵没补键」。
6. **Task 3 验收边界**：按测试名跑 1.3/1.4/落盘锁 + t17 全量；1.5/1.6 与改写面目标态红仍红=预期。**不宣称 canvasIntents.spec 全绿**——那是 Task 4 后的态。

---

## File Structure

| 文件 | 责任 |
|---|---|
| `packages/shared/src/canvas/doc-schema-v4.ts` | K：videoGen.data 增 resolution/duration/audio 三键（lww({inExecutionPlan:true})） |
| `packages/shared/src/canvas/schema-contract.spec.ts` | K：CENSUS_DATA_KEYS.videoGen +3 同步 |
| `packages/shared/src/canvas/frame-deny.spec.ts` | K：videoGen 三键帧 ok:true 正例 |
| `apps/web/src/stores/nodeStore.ts` | M1：类型回退 + 三键/allImages 派生集合分流 + imageGenDefaults 收窄 + 集合导出；VideoNodeData +3 可选字段 |
| `apps/web/src/stores/canvasIntents.ts` | M2：isSchemaWritable + updateNodeData 新分支 + reason 分流函数 + addNode 后挡共用 |
| `apps/web/src/stores/canvasStore.ts` | A：addNodeWithEdge :1444 三键按源类型分流（集合经既有 nodeStore import 行追加） |
| `apps/api/src/modules/video-work/snapshot-filter.util.ts` | K：WHITELIST.videoGen +3（CLONE_WHITELIST 同表展开单点） |
| `apps/web/src/stores/nodeStore.test.ts` | 红测 1.1a/1.1b/1.2 + 落盘锁 + 22b/22c/:196/:1415/:315 锚维持 |
| `apps/web/src/stores/canvasIntents.spec.ts` | 红测 1.3/1.4/1.5 + 七条改写 + :566/:582/:425 锚维持；rec +第4参 |
| `apps/web/src/stores/canvasStore.test.ts` | 红测 1.6（addNodeWithEdge 用例区追加） |
| `apps/api/src/modules/video-work/snapshot-filter.util.spec.ts` | K：带三键的 videoGen 过滤后仍在断言 |

---

## Task 0：矩阵批（K——先立，后续三面的判定底表）

**Files:** packages/shared/src/canvas/doc-schema-v4.ts、schema-contract.spec.ts、frame-deny.spec.ts、apps/web/src/stores/nodeStore.ts（仅 VideoNodeData 三字段）、apps/api/src/modules/video-work/snapshot-filter.util.ts 及其 spec

**Steps:**

- [ ] 0.1 **红先行**：frame-deny.spec.ts 在「放置帧写 data.mediaId 放行」用例（:286-297）后追加三键正例——videoGen 节点帧 data 写 `resolution:'4K'`、`duration:10`、`audio:false` → `validateFrameDeny(f)).toEqual({ ok: true })`。单独跑：`pnpm --filter @flowweb/shared test -- --run frame-deny` → 该例红（reason 含 `unknown-data-key:videoGen.resolution` 族）。**红证据落台账与 commit message**（提交树恒绿——pre-commit 静态档 12 步含 shared-test，红态提交不进去）。
- [ ] 0.2 doc-schema-v4.ts videoGen.data：ratio 行后插 `resolution: lww({ inExecutionPlan: true })`、`duration: lww({ inExecutionPlan: true })`、`audio: lww({ inExecutionPlan: true })`，注记一行（三键=面板活写点+服务端活读点成对——pricing/execution 消费；不给默认：执行身份不随 defaults 漂移）。
- [ ] 0.3 schema-contract.spec.ts CENSUS_DATA_KEYS.videoGen 行尾 +3 键（与矩阵双向 setEqual——漏任一即 census② 键集漂移红）。
- [ ] 0.4 nodeStore.ts `VideoNodeData`（:173）补 `resolution?: string`、`duration?: number`、`audio?: boolean` 三可选字段（面板现为 as any、类型看不见三键——census 才漏；只加字段零行为变化）。
- [ ] 0.5 snapshot-filter.util.ts `WHITELIST.videoGen`（:50）+3 键；**同一次编辑勘正表头注释**（:40 现注把 resolution 钉死「仅 imageGen 根级」——三键入表后为错，不改则后人按错注回删视频清晰度）；snapshot-filter.util.spec.ts 在 videoGen 用例后追加「带 resolution/duration/audio 的视频节点过滤后三键仍在」断言（CLONE_WHITELIST 同表展开单点——不另写克隆表）。
- [ ] 0.6 转绿自证：①frame-deny 三键正例转绿；②`pnpm --filter @flowweb/shared test -- --run` 全绿（schema-contract census 同步）；③**落盘锁**（nodeStore.test.ts 22c 后追加，**用例名钉死**：`it('videoGen 清晰度时长声音落盘且零 write_reject')`）：`seedRwNodeForNs('vid-cfg','videoGen',{model:'m'})` → `updateConfig('vid-cfg',{resolution:'4K',duration:10,audio:false})` → doc/ns 三键落盘（`resolution==='4K'`、`duration===10`、`audio===false`）+ model 照落、零 write_reject——**今天绿、全程禁改**（M2 落地时矩阵若缺三键此锁即红=错序防护）；④`pnpm --filter @flowweb/web test -- --run nodeStore.test` 全绿（VideoNodeData 纯类型面）。
- [ ] 0.7 census 静态门自证：`node scripts/check-collab-census.mjs` PASS——**只证「无新增生产写键」，不是 K 的登记证据**。㉘ 扫描面=applyNodeDataPatch 对象字面量+data.set 字面量，VideoConfigPanel `updateConfig({resolution})` 结构性扫不进；三键入矩阵后 ㉘ 照样过、K 证据只认三份实物（frame-deny 帧正例+census 双向 setEqual+落盘锁）。本批不扩大 ㉘（updateConfig 载荷含 editMode/transformMode 等禁入矩阵的瞬态键，扫描器先会排除它们是另一批）。

**Verification:** shared 全绿+落盘锁绿+census 静态门 PASS；nodeStore.test 全绿。红 1.1-1.6 未落（Task 1）——此阶段三面未动、无其他红。

---

## Task 1：红测先行（客户端 7 红 + shared 帧正例已在 Task 0 转绿 + 7 改写 + 锚绿自证）

**Files:** nodeStore.test.ts、canvasIntents.spec.ts、canvasStore.test.ts

**Steps:**

- [ ] 1.1a nodeStore.test.ts（22c 后追加）：videoGen updateConfig 毒键断流——**ns 在场（用户链）**：先 `useNodeStore.getState().addNode({ id:'vid-drift', type:'videoGen', data:{ model:'m' } })` 种 ns，再 `seedRwNodeForNs('vid-drift','videoGen',{model:'m'})`，再 `updateConfig('vid-drift', { model:'m2' })` → 断言 ns `model==='m2'`（合法键落盘）+ `imageRotation/flipH/flipV` undefined + **零 write_reject**（`getRecentCollabDiag()` 过滤 `type==='write_reject'`——nodeStore.test :315 同款断言；现状红——三键随 merged 全量摊开直落 doc/ns）。
- [ ] 1.1b nodeStore.test.ts（1.1a 后）：**ns 缺席（钉类型回退+删 `|| !nodeType`）**：只 `seedRwNodeForNs('vid-drift2','videoGen',{model:'m'})`（不写 ns）→ `updateConfig('vid-drift2',{model:'m2'})` → 断言 `model==='m2'`，且 `style/quality/ratio` 与三键**全部缺席**，**且零 write_reject**（现状红：nodeType=undefined 时 `|| !nodeType` 注入 style/quality/ratio+三键）。只按 v3 写一条时这条假绿钉不住删子句——两条都要。**:566 是 imageGen、ns 缺席、三键必须为 0 的正例，一字不改。**
- [ ] 1.2 nodeStore.test.ts：audioGen 同构——`seedRwNodeForNs('aud-drift','audioGen',{model:'m'})` → `updateConfig('aud-drift',{ referenceAudio:'f1' })` → ns 断言 `referenceAudio==='f1'`（合法键落盘——**必带**，整包 no-op 时毒键缺席断言假绿）+ doc/ns 无 allImages、无三键，**且零 write_reject**（现状红：mergeNodeData 无条件 `[]` 直落。此腿零诊断断言非装饰——videoGen 的 allImages 按数组域派发前拿掉、不进 schema 拒写，**视频落盘锁盖不住 audioGen**：M1 若没做 allImages 分流，audioGen 毒键被 M2 拒写进 write_reject、此断言即红）。
- [ ] 1.3 canvasIntents.spec.ts（**用例名钉死**：`it('videoGen 同包未知键拒写且 model 照落')`）：videoGen 同包未知键拒+合法键照落——fillDoc 种 videoGen → `dispatchCanvasIntent({type:'updateNodeData', patch:{ unknownKey:1, model:'m2' }})` → `rejectedKeys` 含 unknownKey、doc `data.get('unknownKey')===undefined`、`data.get('model')==='m2'`（现状红）。
- [ ] 1.4 canvasIntents.spec.ts（**用例名钉死**：`it('videoGen status 拒写且 reason 为 forbidden-data-key')`）：videoGen status 拒写——patch `{ status:'done' }` → rejectedKeys 含 status、doc 零键、诊断 reason=`forbidden-data-key`（`_resetCollabDiagForTest` 后经 `getRecentCollabDiag()` 过滤 `type==='write_reject'` 观测——t17 文件同款装置）（现状红：status 是 server-forbidden，现网 data.set 直落）。
- [ ] 1.5 canvasIntents.spec.ts：addNode 载荷剥键——`dispatchCanvasIntent({type:'addNode', node:{ id:'a1', type:'videoGen', position:{x:0,y:0}, data:{ model:'m', imageRotation:0, flipH:false, flipV:false, status:'idle', allImages:[] }}})` → doc `model` 在、`allImages` 为 Y.Array（创建 seam 合法域键——不按毒键断）、三键/status 全无（现状红：fillDoc 直写全部）。
- [ ] 1.6 canvasStore.test.ts（addNodeWithEdge 用例区 :308 后追加）：真 doc+rw 装置（`:308 用例同款：new Y.Doc + _setIntentDocForTest + hydration ready + collabReadOnly false`）种 videoGen 源（`useCanvasStore.getState().addNode('video', {x:100,y:100})`——菜单短名走 resolveNodeType）→ `addNodeWithEdge(sourceId)` → ns 新节点三键全缺、`transformMode===true`（现状红）。
- [ ] 1.7 **旧断言改写**（spec §0.5 改写面表格逐条执行）：
  - :105 → 拆两用例：①种 `model:'m'` → `{model:undefined}` → 键消失（永久绿）；②**Y.Map 直接种** temp 后 `{temp:undefined}` 被拒、键仍在（目标态红，M2 后绿——不走 addNode：A 后剥键让删键用例无键可拒）。
  - :678 → 持久键 `style:'写实'` 改 `model:'写实'`（textInput 矩阵内），doc 落 model；editMode/transformMode 断言不动。
  - :693 → addNode 载荷断言改「doc/cs 无 fileId」+ ephemeral 仍不进 doc（目标态红，A 后绿）；**保持 textInput**（fileId 未知键非 server-forbidden，不断言 reason）；mediaId 作者键面由 :969 改写后锚覆盖。
  - :709 → `rec` 加可选第 4 参 type（默认 `'textInput'`）；夹具改 `rec('m1', 10, { images:[], mainImageIndex:0, expanded:true, editMode:'crop' }, 'multiImageGen')`（expanded 合法宿主，data 自带——不吃默认 content）——`expanded===true` + editMode 不进 doc，语义断言原样（永久绿）。
  - :937 → 种子改 `{}`、patch 改 `{ fileId:'m-new', result:'server-text', referenceImage:'ref-1', allImages:[{id:'a1'}], model:'m2' }`：断言 `model==='m2'` 照写、referenceImage/allImages 不进 doc 且进 rejectedKeys、fileId/result 不进 doc 且**不进 rejectedKeys**（CLIENT_FORBIDDEN 剥除）；**不断言 mediaId**（textInput 无该键——计划正文旧句作废，以 spec §0.5 为准）（目标态红，M2 后绿）。
  - :954 → 夹具改 imageGen（`rec('n1', 10, { mediaId:'m-old', referenceImage:'r0' }, 'imageGen')`）+ 种 `referenceImage:'r0'`：`referenceImage='r1'` 照落 doc、本地 fileId 变更不生成（同语义换宿主，永久绿）。
  - :969 → 夹具改 imageGen：doc `mediaId` 在、无 fileId（同语义换宿主，永久绿）。
- [ ] 1.8 跑红自证：`pnpm --filter @flowweb/web test -- --run nodeStore.test canvasIntents.spec canvasStore.test` → 记录红绿分布：1.1a/1.1b/1.2/1.3/1.4/1.5/1.6 红、1.7 目标态红项（:105-②/:693/:937）红、永久绿改写项（:678/:709/:954/:969/:105-①）绿；锚组全绿：:566、:582、:425、t17 array-domain 文案、22b/22c、:196、:1415、:315、**视频配置落盘锁（Task 0）**。任何锚红=装置错，先修装置。**红测阶段不跑认证。**

**Verification:** 客户端红 7+改写目标态红 3；改写永久绿项与锚组全绿。

---

## Task 2：M1 实现——mergeNodeData 类型回退+三面分流

**Files:** nodeStore.ts

**Steps:**

- [ ] 2.1 import 行（:3）追加 `DOC_SCHEMA_V4`。
- [ ] 2.2 模块级派生（mergeNodeData 上方）：`ROTATION_KEYS` + `ROTATION_DEFAULT_TYPES`（三键都 lww+canCreate+canWrite 才注入——谓词落在键名上，禁「任意 lww 可写键」形态）+ `ALLIMAGES_DEFAULT_TYPES`（只看 allImages 单键 yType==='array'+canCreate+canWrite）。加 `export`（Task 4 复制行消费）。注记一行：派生单源、禁手写名单、forbidden「存在≠可写」。
- [ ] 2.3 updateConfig（:635）类型回退：`const nodeType = existing?.type ?? useCanvasStore.getState().nodes.find((n)=>n.id===id)?.type;`——**幽灵守卫之后、merge 调用之前**；取不到（undefined）即 `return`，不再调用 merge。注记一行（:566 ns 缺席路径锚）。
- [ ] 2.4 mergeNodeData 通用 defaults（:340-349）：**第 3 参改必填 `nodeType: string`**（现 `nodeType?: string`，唯一调用点 :648——必填令 `|| !nodeType` 子句写不回来）；三键注入改 `nodeType != null && ROTATION_DEFAULT_TYPES.has(nodeType)` 包住；`allImages: []` 改 `nodeType != null && ALLIMAGES_DEFAULT_TYPES.has(nodeType)` 分流；`imageGenDefaults` 应用条件（:374）删 `|| !nodeType`；imageExtGen 的 extConfig 分支原样。**不给视频三键加默认**（resolution/duration/audio 不出现在任何 defaults 面）。
- [ ] 2.5 跑 1.1a/1.1b/1.2 转绿；:566、22b/22c、:196、:1415、:315、**落盘锁**锚维持绿。`pnpm --filter @flowweb/web test -- --run nodeStore.test` 全绿。

**Verification:** nodeStore.test 全绿；1.3-1.6 与 1.7 目标态红仍红（M2/A 未实施——预期）。

---

## Task 3：M2 实现——updateNodeData 未知/禁键拒写

**Files:** canvasIntents.ts

**Steps:**

- [ ] 3.1 import 块追加 `DOC_SCHEMA_V4`。
- [ ] 3.2 模块级 `export function isSchemaWritable(nodeType: unknown, k: string): boolean`——`typeof nodeType === 'string'` 且 `DOC_SCHEMA_V4[nodeType]?.data[k]` 存在且 `yType !== 'server-forbidden'`。注记一行：map/text/xml/array 走现有分支/整对象 data.set（本函数只拒键缺席与禁键，禁只放行 lww 系）。
- [ ] 3.3 reason 分流函数（update/addNode 共用）：`schemaRejectReason(nodeType, keys)`——keys.every 全 server-forbidden → `'forbidden-data-key'`，否则 `'unknown-data-key'`。
- [ ] 3.4 updateNodeData 循环插入判定——**位置钉死**：`isMediaListDomainKey` 分支之后、`v===undefined` 之前；`!isSchemaWritable(nodeType, k)` 时独立小集 add(k) + continue（未知键 data.set 与 data.delete 同拦；可写键 `v===undefined` 照旧走删）。schema 小集非空才在**循环结束后**单次 `recordCollabDiag('write_reject', { reason: schemaRejectReason(nodeType, keys), via: 'schema', keys: [...keys] })`——域分支既有 rejectedKeys 记账与诊断不动、不并入（防同键双发）。
- [ ] 3.5 跑 1.3/1.4 转绿（**按固定用例名跑，禁用未钉死的过滤串**——名字不钉死时 -t 会把仍应保持红的 1.5、:937 卷进来、诱导把 A 提前做进 M2。vitest `-t` 单值旗标，多条必须一条正则交替）：
  `pnpm --filter @flowweb/web test -- --run canvasIntents.spec -t "videoGen 同包未知键拒写且 model 照落|videoGen status 拒写且 reason 为 forbidden-data-key"`
  + 落盘锁（nodeStore.test）：`pnpm --filter @flowweb/web test -- --run nodeStore.test -t "videoGen 清晰度时长声音落盘且零 write_reject"`
  + 三锚绿：`pnpm --filter @flowweb/web test -- --run canvasIntents.spec -t "updateExtConfig：extConfig 合并终态落 doc data|convertGroup→storyboard|updateConfig：mergeNodeData 终态全量落 doc data（含 defaults）"`（= :582/:425/:566，顺序钉+域文案不变）
  + `canvasIntents.t17-array-domains.spec.ts` 全量绿。**1.5/1.6/:105-②/:693/:937 仍红=预期，不宣称 canvasIntents.spec 全绿。**

**Verification:** 1.3/1.4 绿 + 落盘锁绿 + t17 全绿 + 锚绿；改写目标态红与 1.5/1.6 留待 Task 4。

---

## Task 4：A 实现——addNode 后挡 + 复制行分流

**Files:** canvasIntents.ts、canvasStore.ts、（nodeStore 集合已在 Task 2 导出）

**Steps:**

- [ ] 4.1 canvasIntents.ts addNode 分支（:202-210）：`ensure*DomainDefaults` 之后、fillDoc 之前，从 data 剥掉 `!EPHEMERAL_DATA_KEYS.has(k) && !isSchemaWritable(intent.node.type, k)` 的键——ephemeral 留给既有 `stripEphemeralDataKeys`；有剥键时单次 `recordCollabDiag('write_reject', { reason: schemaRejectReason(type, keys), via: 'schema', keys })`。**fillDoc 与返回的 effectiveNode 用剥后的同一份 data**（写入源同形——返回值不是第二写入源）。videoGen 的 allImages 空数组=创建 seam 合法域键，不是毒键（arraySpec in matrix → isSchemaWritable true → 留）。
- [ ] 4.2 canvasStore.ts :1444 复制行分流：三键改 `...(ROTATION_DEFAULT_TYPES.has(resolveNodeType(sourceNode.type!)) ? { imageRotation:0, flipH:false, flipV:false } : {})`；transformMode 无条件维持。集合经既有 `import { useNodeStore, IMAGE_EXT_DEFAULTS, NODE_TYPES, CANVAS_NODE_TYPES } from './nodeStore'`（:7）追加 `ROTATION_DEFAULT_TYPES`——顶层绑定安全、**模块初始化时不要调用它**，只在 addNodeWithEdge 函数体内读取。注记一行（复制源类型分流——毒源不携三键）。:1474 不改（载荷=nsData 同源，分流后 ns 与 doc 同时干净）。
- [ ] 4.3 跑 1.5/1.6 转绿 + 1.7 目标态红项（:105-②/:693/:937）转绿；canvasStore.test 全量绿（imageGen 复制用例 :270/:297/:308 维持——imageGen 源分流后行为不变）。

**Verification:** 客户端红 7 全绿；三测试文件全绿。

---

## Task 5：全量门禁 + 批末收口

**Steps:**

- [ ] 5.1 三测试文件全量+shared 全量：`pnpm --filter @flowweb/shared test -- --run` + `pnpm --filter @flowweb/web test -- --run nodeStore.test canvasIntents.spec canvasStore.test` 全绿（Task 4 后的态——此前每步已分批验过）。
- [ ] 5.2 `pnpm verify`（37 步全绿：shared/web/api 测试、tsc、lint、census 静态门）。任一步红→先隔离复跑定性（四族在册 flake 判据），隔离仍红=本批回归回修。
- [ ] 5.3 手工验收清单（只认视频节点）：新建画布→添加视频节点→选模型→**改清晰度、时长、声音**→上传参考视频→对视频节点点加号复制→**刷新**——全程无 4411、无 json 下载、无 diverged 横幅、右上角「已连接」、**刷新后三项配置仍在**。图片节点旋转/翻转回归原行为。空画布刷新单独观察「已连接后离线文案是否消失」（症状 1 分层口径 spec §0.1-A——若不消失另开根因，不在本批）。
- [ ] 5.4 T34 重认证：漂移面=apps/web 三产品+三测试 + apps/api snapshot-filter 两文件 + shared 三文件，批末另开窗口跑六份 manifest+G1 探针（按「最后一笔 apps/ 与 packages/shared 改动落完再跑」顺序规则）；红测阶段不跑认证。
- [ ] 5.5 final-report 落档；CI 面 flake 按四族判据处置。

**Verification:** verify 37/37 + 手工验收全过 + 工作树干净。

---

## Success Criteria

1. Task 0 矩阵批三处同步零第二名单（doc-schema/census/WHITELIST）；帧正例红转绿留证；落盘锁今天绿、Task 3 验收带。
2. Task 1 红绿分布精确（客户端红 7=1.1a/1.1b 两腿+1.2+两面根因+后挡+复制；改写面七条按表执行、目标态红 3 在册；锚组含落盘锁）。
3. 产品改动零手写类型名单（产品面 grep 不出 `'imageGen','imageExtGen'` 判定字面量）。
4. `pnpm verify` 37/37；T34 重认证另窗完成。
5. 视频节点全生命周期无 4411、无信封下载、无 diverged；清晰度、时长、声音写入共享文档，刷新、克隆、公开快照还在；图片旋转行为不变。计价会读到用户写下的 resolution 和 duration；身份冻结已经读 duration 和 audio。**供应商请求不在本批**（callVideoGen HTTP 体只有模型/提示词/图片 URL；frozenCall 不传时长声音与 resolution）——刷新后配置仍在 ≠ 生成请求已带三项。
