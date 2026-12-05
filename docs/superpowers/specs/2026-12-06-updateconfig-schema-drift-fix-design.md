# updateConfig 默认键漂移：4411 拒帧循环根修（design）

- 状态：v4 收口定稿（用户现码核对后落 4 处契约+引用勘正（§0.10），机制不开新版本：①「mergeNodeData 零变化」改可执行约束+第 3 参必填 ②1.1a/1.1b/1.2 加零 write_reject ③㉘ 不作 K 证据、K 证据=三份实物+白名单表头注释同批勘正 ④Task 3 -t 钉死三用例名；frozenIdentityArgs 引用勘正至 execution-request.service.ts:584；**开工门已解除**：用户 v4 契约确认按本稿开发，开工前仅勘正规格三句——§0.4 frozenIdentityArgs 读点锚、§0.7 成功标准、§0.6 供应商外呼边界+计价字面量口径）
- 日期：2026-12-06
- 根因调查：2026-12-06 用户报告本地+远程同病（添加视频节点 → 同步循环崩、自动下载多个 `canvas-draft-*.json`、横幅三态轮换、删节点自愈）
- 修复形态：矩阵键登记（K——videoGen resolution/duration/audio 三键入矩阵+白名单+类型+契约）+ nodeStore defaults 按类型分流（M1，含类型回退+allImages 分流）+ canvasIntents 未知/禁键拒写（M2，updateNodeData 与 addNode 共用）+ addNodeWithEdge 复制行分流（A）
- v4 相对 v3 变更：v3 的 M1/M2/A 三面机制与现码对得上、维持；但按 v3 原文开工有两个问题——①会把视频节点真正要协作的三个配置键（resolution/duration/audio）拒掉（v3 规定 shared 零改动、矩阵没这三键，M2 落地后「清晰度/时长/声音」静默不落盘，执行与计价拿空值）②测试契约有两处假绿或自相矛盾（1.1 假绿钉不住删 `|| !nodeType`；:937 计划正文与 §0.5 种子冲突）。v4 落 K 面与测试契约四处修正（§0.9）；漂移面在 v3 三产品+三测试之上扩 shared/api 四文件；矩阵批新立 Task 0 同 commit 红转绿；手工验收扩「改清晰度/时长/声音+刷新后仍在」。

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

### 0.3 修复设计（四面：K 矩阵键登记 + M1 + M2 + A；判定单源=shared 既有 `DOC_SCHEMA_V4` 派生，产品代码零手写类型名单）

现码已钉死的事实（v4 全部实测核对）：

- `mergeNodeData` 只被 updateConfig 调用（:648）。
- `DOC_SCHEMA_V4` 已从 `@flowweb/shared` 入口导出（index.ts:72 `export * from './canvas/doc-schema-v4'`）。三键（imageRotation/flipH/flipV）只在 imageGen/imageExtGen，均 lww+canCreate+canWrite；`allImages` 的 `yType==='array'` 只在 imageGen/imageExtGen/videoGen；audioGen 矩阵无 allImages；forbidden() 工厂键在矩阵但 canCreate/canWrite=false、yType='server-forbidden'。**videoGen 矩阵本批增 resolution/duration/audio 三键（K 面）。**
- 服务端对缺键回 `unknown-data-key`、对 server-forbidden 键回 `forbidden-data-key`（frame-deny.ts:298/:305/:1056），均 4411；删除未知键回 `key-not-deletable`（:743）。客户端拒写诊断 reason 与服务端对齐：**本包全 forbidden → 'forbidden-data-key'，否则 'unknown-data-key'**。
- **视频三键写读对（v4 新钉——K 的依据）**：`VideoConfigPanel.tsx:381/418/433` 对视频节点 updateConfig 写 resolution/duration/audio（活写点）；服务端在活读——`pricing-input.util.ts` normalizeDimensions 读 resolution/duration，`execution.service.ts:721-722` callArgs 把 duration/audio 放进视频执行参数；**duration/audio 的冻结身份函数=`execution-request.service.ts:584` `frozenIdentityArgs`**（videoGen 分支对缺席收 null；`execution.service.ts:599` 附近是终态迁移、不是读点铺位）。三键今天也进不了服务端：每次 updateConfig 都带着三键旋转默认值，**整帧被 4411 拒**——「现在反正也没存上」不能当成不建键的理由；断掉 4411 之后它们必须能落进 doc，否则「清晰度/时长/声音」静默不落盘、执行与计价拿到空值——用拒写代替建键，后续开发会在这条缝上再补垫片。
- 漏斗尾 ns 来自 `applyUnifiedDocSnapshot → refreshNodeStoreFromDoc`（canvasCollabRuntime.ts:1535/:1584）——**outcome.node 已不是 ns 投影源**；复制节点的 ns 终写是 canvasStore.ts:1474 的原始 nsData 直写，与 doc 剥键结果各写各的。
- updateNodeData 循环序（canvasIntents.ts:225-263）：ephemeral(:226) → CLIENT_FORBIDDEN(:229) → text 域(:232) → xml 域(:244) → array 域(:253) → `v===undefined`(:261) → data.set(:262)。extConfig/storyboard 是 map，整对象 data.set 是现网合法形态（:582/:425 锚）。

**K（矩阵键登记——只把同时具备活写点和活读点的键补进矩阵）**：

| 键 | 处理 |
|---|---|
| videoGen.resolution（string）、duration（number）、audio（boolean） | 本批入矩阵。工厂 `lww({ inExecutionPlan: true })`，与 imageGen.resolution、videoGen.ratio 同形。inExecutionPlan 当前没有运行时读者，标 true 只为了和同族执行参数一致。 |
| imageRotation / flipH / flipV、错类型上的 allImages | 继续按 v3 停注、拒写。 |
| mode、quality、startImageUrl、endImageUrl、imageUrls | 执行侧有读、web 无活写点。不入矩阵。以后真有面板写它们，先改矩阵再写。 |
| thumbnailUrl | 维持 v3：创建帧剥除，不入矩阵。页面不靠 doc 里的这个键渲染。 |
| canDelete===false 的容器键删除 | 维持出批。现网删除走的是 referenceImage / mediaId 这种 canDelete===true 的键。 |

- doc-schema-v4.ts videoGen.data 增三键（建议落位 ratio 行后——执行参数同族相邻）。
- **不要在 mergeNodeData 里为这三键注入默认值**：面板 `?? '1080p'`、`?? 5`、`?? true` 只负责显示；自动选模型那一次只写 model。把默认值写进 doc 会在用户没点配置时改掉计价身份——normalizeDimensions 按声明维度（秒数/label）吃 duration/resolution、frozenIdentityArgs 对缺席收 null。**先例=ratio 同形态**（矩阵内有键、面板 `?? '16:9'`、文档可以没有）；验收标准是用户改过清晰度/时长/声音之后刷新仍在，不是「没点也要落默认值」。
- `VideoNodeData` 补 `resolution?: string`、`duration?: number`、`audio?: boolean` 三个可选字段——面板现在是 `as any`，类型上看不见这三键，census 才会漏。
- `snapshot-filter.util.ts` `WHITELIST.videoGen` 增三键——公开快照和克隆走同一张表（`CLONE_WHITELIST` 是本表展开再覆盖 group，改一处即可）。**这是键登记的一部分，不是新功能**：三键入 doc 之后若不进这张表，克隆和公开快照会把刚合法化的配置丢掉。**同一次编辑勘正表头注释**——现注把 resolution 钉死「仅 imageGen 根级」，三键入表后为错：不改则下一个人会按注释把视频清晰度从白名单里删掉。
- schema-contract.spec.ts `CENSUS_DATA_KEYS.videoGen` 同步 +3（矩阵-契约双向 setEqual 锚）。
- **K 的证据=三份实物**：frame-deny 三键帧 `ok:true` 正例、schema-contract census 双向 setEqual、视频配置落盘锁。census 静态门㉘ **不作 K 的证据**——㉘ 只提取 `applyNodeDataPatch(id, {…})` 对象字面量键与 `data.set('字面量')`，VideoConfigPanel 的 `updateConfig({resolution})` 扫不进去；三键入矩阵后 ㉘ 照样过，不能拿它当登记完成的证明。本批不扩大 ㉘——updateConfig 载荷里还有 editMode/transformMode 这类禁入矩阵的瞬态键，扫描器要先会排除它们，那是另一批。
- 无存量用户数据，不写迁移、不扫旧 IDB。已中毒的会话仍靠「放弃本地副本」退出，与 §0.6 相同。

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
- **mergeNodeData 第 3 参改必填 `nodeType: string`**（现 `nodeType?: string`，唯一调用点 :648）。updateConfig 在幽灵守卫之后取 `existing?.type ?? 画布节点 type`，**取不到即 return，不再调用 merge**。类型回退+守卫之后 `|| !nodeType` 是死代码——1.1b 的画布节点类型是 videoGen，回退一做该子句根本不会走到，钉不住删除；必填参数让这条子句写不回来。
- defaults 三键与 `allImages: []` 分别包在对应集合上，且 `nodeType != null`；`imageGenDefaults` 只在 `nodeType === NODE_TYPES.IMAGE_GEN` 时应用（**删 `|| !nodeType`**——类型真正未知时不再写 style/quality/ratio）。imageExtGen 的 extConfig 默认保持原分支不动。
- **不给视频三键加默认**：resolution/duration/audio 不出现在任何 defaults 面（矩阵登记≠默认注入）。

**M2（canvasIntents 拒写）**——canvasIntents.ts：

- `isSchemaWritable(nodeType, k)`：`typeof nodeType === "string"` 且 `DOC_SCHEMA_V4[nodeType]?.data[k]` 存在且 `yType !== "server-forbidden"`。map/text/xml/array 因此为真，交给已有域分支或整对象 data.set；类型或键缺席为假。
- 插入点钉死：`isMediaListDomainKey` 分支**之后**、`v === undefined` 之前。顺序钉的理由：判定放三个域分支之后，避免有人把谓词写成「只放行 lww」时误杀 map（extConfig/storyboard 整对象锚 :582/:425）。
- 不可写时 `rejectedKeys.add(k)` 并 continue——同时挡住未知键的 data.set 与 data.delete；可写键的 `v===undefined` 仍走原删除。ephemeral 与 CLIENT_FORBIDDEN 的 continue 在前不动，不进 rejectedKeys。
- **schema 拒键另记独立小集**（与域分支共用 outcome.rejectedKeys 上浮、诊断分离）：域分支（text/xml/array）既有 rejectedKeys 记账与诊断面原样不动、不并入 schema 事件（避免同键双发）；schema 小集非空才在**循环结束后**发一次 `recordCollabDiag('write_reject', { reason, via: 'schema', keys })`——本包全是 server-forbidden 时 reason 为 `forbidden-data-key`，否则为 `unknown-data-key`。
- **reason 收成一个函数，update 与 addNode 共用**：入参 (nodeType, keys)，`keys.every(k => DOC_SCHEMA_V4[nodeType]?.data[k]?.yType === 'server-forbidden')` → forbidden-data-key，否则 unknown-data-key。via 恒为 'schema'。值域外遥测折 other，本批不改 shared 的遥测枚举。

**A（addNode 后挡 + 复制行分流）**：

- **addNode 共用拒写**（canvasIntents.ts:202-210）：`ensure*DomainDefaults` 之后、`fillDoc` 之前，从 data 去掉 `!EPHEMERAL_DATA_KEYS.has(k) && !isSchemaWritable(type, k)` 的键——ephemeral 留给既有 `stripEphemeralDataKeys`（fillDoc 载荷面），不打 schema 诊断。有剥键时打一次 `write_reject`（reason 同 M2 分流共用函数）。**fillDoc 与返回的 effectiveNode 使用剥后的同一份 data**——返回值与写入源同形，防后人把返回值当第二写入源。videoGen 的 allImages 空数组是创建 seam 的合法域键，剥键与红测都不把它当毒键。
- **复制行分流**（canvasStore.ts:1444，只改这一处）：

```ts
...(ROTATION_DEFAULT_TYPES.has(resolveNodeType(sourceNode.type!))
  ? { imageRotation: 0, flipH: false, flipV: false }
  : {}),
```

  `transformMode: true` 保持无条件；resolveNodeType 已在同文件（:152）；集合从 nodeStore 引入（既有 `from './nodeStore'` import 行追加——顶层绑定安全、**模块初始化时不要调用它**），只在 addNodeWithEdge 函数体内读取。`:1474` 的 ns 直写行**本批不改**（其载荷=nsData 同源，:1444 分流后该链 ns 与 doc 同时干净）。

### 0.4 殃及面（生产调用点实测）

| 调用点 | 类型 | 中招键 |
|---|---|---|
| `VideoConfigPanel.tsx:133` 自动选模型 | videoGen | 无（只写 model——v4 维持；三键旋转默认不再随帧上行） |
| `VideoConfigPanel.tsx:381/418/433` 清晰度/时长/声音 | videoGen | **v4 后合法落盘**（K 面入矩阵；M1 前整帧被拒的根因随 M1 消失） |
| `VideoGenNode.tsx:285/310/495` | videoGen | rotation 三键（M1 分流后不再注入） |
| `useStyleLibrary.ts:75/83` | imageGen/imageExtGen | 无（合法域） |
| `EraseBottomToolbar.tsx:199/238/278` | imageExtGen | 无 |
| `AddNodeMenu.tsx:247-254`（[refField]） | videoGen/imageGen/audioGen | videoGen 招三键；audioGen 招三键+allImages（M1 分流后消失；A 后挡兜底） |
| `AudioGenNode.tsx:93` | audioGen | 同上 |
| `CanvasView.tsx:216` 素材库应用 | imageGen/videoGen | `thumbnailUrl` 键不在矩阵——现状经 addNode 直落 doc、服务端今日即拒（unknown-data-key）；A 落地后被剥（见 §0.6 外观面注记） |

服务端活读点（K 面依据，不改其代码）：`pricing-input.util.ts` normalizeDimensions（resolution/duration→计价维度）、`execution.service.ts:719-722` callArgs、`frozenIdentityArgs`（**真身=`execution-request.service.ts:584`**，videoGen 分支读 duration/audio——缺席收 null、false 保留；`execution.service.ts:599` 附近是终态迁移，不是读点）。

### 0.5 红测清单（先落红再改产品；红测阶段不跑认证）

**改前必红（客户端 7）**：

1. **1.1a** nodeStore.test.ts（22c 后追加，ns 在场——用户链）：先 `useNodeStore.getState().addNode({ id:'vid-drift', type:'videoGen', data:{ model:'m' } })` 种 ns，再 `seedRwNodeForNs('vid-drift','videoGen',{model:'m'})`，再 `updateConfig({model:'m2'})` → 断言 ns `model==='m2'` 且三键旋转缺席，**且零 write_reject**（getRecentCollabDiag 过滤 `type==='write_reject'`——nodeStore.test :315 同款断言）。现状红。生产路径是面板打开时 ns 里已有 videoGen 节点。
2. **1.1b** nodeStore.test.ts（ns 缺席——钉类型回退+删 `|| !nodeType`）：只 `seedRwNodeForNs('vid-drift2','videoGen',{model:'m'})`（canvas 上类型 videoGen，不写 ns）→ `updateConfig('vid-drift2',{model:'m2'})` → 断言 `model==='m2'`，且 style/quality/ratio 与三键**全部缺席**，**且零 write_reject**（现状红：nodeType=undefined 时 `|| !nodeType` 注入 style/quality/ratio+三键）。只写 1.1a 时 existing 为空、nodeType 为 undefined、用例也红——但 ns 在场的生产路径 style/quality 本来就不注入，**只断言缺席是假绿，钉不住「删 || !nodeType」**，两条都要。`:566` 仍是 imageGen、ns 缺席、三键必须为 0 的正例，一字不改。
3. 1.2 nodeStore.test.ts：audioGen `updateConfig({referenceAudio:'f1'})` 后——ns `referenceAudio==='f1'`（合法键落盘）且 doc/ns 无 allImages、无三键，**且零 write_reject**。只断毒键缺席会在整包 no-op 时假绿——**合法键落盘断言必带**。零 write_reject 在此腿非装饰：allImages 在 videoGen 是 array 域、派发前就被拿掉，不进 schema 拒写——**视频落盘锁盖不住 audioGen**；M1 若没做 allImages 分流，audioGen 的毒键被 M2 拒写进 write_reject、此断言即红。
4. 1.3 canvasIntents.spec.ts：videoGen 同包 `{unknownKey:1, model:'m2'}`——unknownKey 进 rejectedKeys、doc 无该键、`model==='m2'` 照落。
5. 1.4 canvasIntents.spec.ts：videoGen `{status:'done'}`——rejectedKeys 含 status、doc 零键、诊断 reason=**forbidden-data-key**（与服务端一致——不是 unknown-data-key）。
6. 1.5 canvasIntents.spec.ts：addNode videoGen 载荷 `{model:'m', imageRotation:0, flipH:false, flipV:false, status:'idle', allImages:[]}`——doc `model` 在、`allImages` 为 Y.Array（创建 seam 合法域键，**不是毒键**）、三键/status 全无。
7. 1.6 canvasStore.test.ts（addNodeWithEdge 用例区 :308 后）：真 doc+rw 装置种 videoGen 源 → `addNodeWithEdge(sourceId)` → ns 新节点三键全缺、`transformMode===true`。

**改前必红（shared 1——Task 0 矩阵批内同 commit 转绿）**：

8. frame-deny.spec.ts：videoGen 节点帧写 resolution/duration/audio 三键 → `validateFrameDeny` `ok:true` 正例。今天红（reason 含 `unknown-data-key:videoGen.resolution` 族——矩阵无三键）；矩阵补键后转绿。红证据落台账与 commit message，**提交树恒绿**（见 §0.6 pre-commit 静态档注记）。

**改前必须已绿（错序防护锁——今天绿、全程禁改）**：

9. **视频配置落盘锁**（nodeStore.test.ts，Task 0 落）：`seedRwNodeForNs('vid-cfg','videoGen',{model:'m'})` → `updateConfig({resolution:'4K',duration:10,audio:false})` → doc/ns 三键落盘（resolution==='4K'、duration===10、audio===false）且零 write_reject。这条今天就是绿的（客户端还没拒未知键）；作用=拦「**M2 先落地、矩阵还没补键**」——M2 落地时矩阵若缺三键，三键变 rejectedKeys、此锁立刻红。**Task 3 验收必带此例**。

**测试改写面（Task 1 同批——七条旧断言把非法写入锁成了成功，不改编译可过但 M2/A 落地必红；为保绿放行=拒写门禁失效）**：

| 旧断言 | 改成 |
|---|---|
| :105 删 temp（textInput 先种 temp 再 `{temp:undefined}` 断言键删掉） | ① 先种可删的 `model`，再 `{model:undefined}`，断言键消失（永久绿锚——合法键删除照旧）。② 追加：**Y.Map 直接种**上 temp 后 `{temp:undefined}` 被拒、键仍在（目标态红——M2 后绿。不经 addNode：A 落地后走 addNode 种的未知键会被剥掉，删键用例没有键可拒） |
| :678 textInput 断言 `style==='写实'`（style 不在 textInput 矩阵） | 持久键改 textInput 的 `model`——doc `model` 落；editMode/transformMode 仍不进 doc（ephemeral 锚不动） |
| :693 addNode 断言 `fileId==='f1'` 落 doc/cs | doc 无 fileId、cs 无 fileId（forbidden 键创建帧服务端同样拒；Y2 B3 作者键=mediaId 由 :969 改 imageGen 锚覆盖）；ephemeral 仍不进 doc（目标态红——A 后绿）。**保持 textInput**：该键在 textInput 上是未知键非 server-forbidden，不断言 reason |
| :709 textInput 上断言 `expanded===true`（expanded 只属 multiImageGen） | 节点类型改 multiImageGen（`rec` 第 4 参——见下）：`expanded===true`、editMode 不进 doc（同语义换合法宿主，永久绿；data 自带 images/mainImageIndex——不吃默认 `{content:'hi'}`） |
| :937 textInput 断言 referenceImage/allImages 照写 | **以本表为准（计划正文旧句作废）**：种子改 `{}`（textInput 无 mediaId——不断言该键），patch 为 `{ fileId:'m-new', result:'server-text', referenceImage:'ref-1', allImages:[{id:'a1'}], model:'m2' }`。断言 `model==='m2'` 照写；referenceImage 与 allImages 不进 doc 且进 rejectedKeys；fileId/result 不进 doc 且不进 rejectedKeys（CLIENT_FORBIDDEN 剥除）。作者键由改到 imageGen 的 :969 覆盖（目标态红——M2 后绿） |
| :954 diff 断言 textInput 上 referenceImage 变更照落 doc | 节点改 imageGen（mediaId/referenceImage 均在矩阵）：`referenceImage='r1'` 照落、本地 fileId 变更不生成（同语义换合法宿主，永久绿） |
| :969 addNode 守卫 textInput 上 mediaId 直落 doc | 节点改 imageGen：doc `mediaId` 在、无 fileId（同语义换合法宿主，永久绿） |

**rec 改造**：加可选第 4 参 type（默认仍是 `'textInput'`），其余用例不动；换类型的那几条必须自带 data，不能吃默认的 `{content:'hi'}`——否则 content 在新类型上又是未知键。

改写纪律：只动夹具类型与非法键；ephemeral 剥除、mediaId 落创建、map 整对象（:582/:425）语义断言不动。

**改前必须已绿（锚——禁改）**：

10. `canvasIntents.spec.ts:566` ns 缺席 imageGen 仍注入三键（M1 类型回退唯一正例）。
11. `:582` updateExtConfig、`:425` storyboard 整对象落 doc（M2 不误杀 map）；multiImageGen allImages 仍 `array-domain-write-path-required`（顺序钉——判定在域分支后，域文案不变；t17 专文件全量）。
12. nodeStore.test.ts 22b/22c（imageGen defaults 面锚）；:196（updateConfig defaults 断言面）；:1415（extConfig 剥除面）；:315（imageGen 零 write_reject 噪声面）。
13. Task 3 验收用**固定用例名 -t 三条 + t17 全文件 + 锚组**：1.3/1.4/落盘锁的 `it()` 标题钉死为「videoGen 同包未知键拒写且 model 照落」「videoGen status 拒写且 reason 为 forbidden-data-key」「videoGen 清晰度时长声音落盘且零 write_reject」；另跑 `canvasIntents.t17-array-domains.spec.ts` 全文件 + `:582`、`:425`、`:566` 三锚。**名字不钉死时过滤会把仍应保持红的 1.5、:937 卷进来——执行者会把 A 提前做进 M2**；1.5/1.6/:105-②/:693/:937 此时仍红=预期，**不宣称 canvasIntents.spec 全绿**（Task 4 后三文件再全绿）。

### 0.6 边界与明确不做

- **症状 1**：不在本批（§0.1-A）。
- **供应商请求不在本批**：`callVideoGen` 的 HTTP 体只有模型、提示词和图片 URL；`execution.service.ts:1023-1029` 的冻结外呼同样不把时长和声音传出去，视频外呼参数里也没有 resolution。把这些接上会改扣费哈希和外发契约，另开规格。本批做完，用户改完配置再刷新，界面上还在；这不表示生成请求已经带上这三项。
- **计价字面量口径（不垫片）**：视频面板存的是字面量 `'1080p' | '4K'` 和秒数 `5 | 10 | 15`，图片面板已经改存定价行 id。normalizeDimensions 按行 id、label 或秒数匹配。种子视频模型没声明分辨率维度，`'1080p'` 会被忽略，这是现有计价契约。若某个模型声明了分辨率、又没有 `'1080p'` / `'4K'` 这两档，用户第一次点清晰度并成功落盘后，生成会以 PRICING_DIMENSION_MISSING 失败——那是计价 fail-closed，不是 4411 复发，**本批不加 label 转换或默认值垫片**。
- **不在服务端剥未知键放行**：那会把漂移重新藏起来，团队里一个旧包照样能把整间房间打进拒帧循环。**不对已写入本地文档的旋转三键做清扫**；未知键删除服务端回 `key-not-deletable`，本地偷偷删是另一套分叉。**不改横幅文案**。**不改 nodeStore.updateNodeData 那个 action**：它在 dispatch 之后仍会本地 set，生产上只写多图的 expanded，不在视频链上。
- **历史 IDB 毒库**：不清扫、不垫数据。新会话开新代库不回放旧毒；病态会话刷新后进 diverged 冷启动只读档，点「放弃本地副本」即净。
- **shared 面口径（v4 修正）**：判定面零改动（DOC_SCHEMA_V4 消费只读）；本批授权改动=doc-schema-v4.ts videoGen 三键登记 + schema-contract.spec.ts census 同步 + frame-deny.spec.ts 三键正例。**矩阵批必须同 commit 红转绿**：pre-commit 静态档（`--tier=fast --static-only`）12 步含 shared-build/shared-test（vitest 扫磁盘文件非 staged 面）——shared 红态不可提交，红证据收进台账与 commit message。
- **服务端口径（v4 收窄）**：协作执法面（frame-deny.ts、collab 链）零改动；apps/api `snapshot-filter.util.ts` `WHITELIST.videoGen` +3 = 键登记配套（CLONE_WHITELIST 同表展开单点）。
- **extConfig/storyboard 不改 Y.Map**：整对象 data.set 是现网合法形态、测试锁死，本批不迁容器。
- **nodeStore.updateNodeData action（:586）不改**：生产调用只有多图节点写 expanded（矩阵内键）。
- **canDelete===false 的容器键**今天仍能被客户端 data.delete，服务端回 key-not-deletable；现网写点不走这条，不并进本批。
- **诊断遥测值域**：'unknown-data-key'/'forbidden-data-key'/'schema' 不在 TELEMETRY_DETAIL_SCHEMA 的 reason/via 受控值域——ring（本地诊断面 getRecentCollabDiag）留原值，遥测 sanitize 折 other。外观性折损接受（扩值域=改 shared，出批）。
- **thumbnailUrl**（CanvasView 素材库应用面）：键不在矩阵、服务端今日即拒——A 剥除后素材应用仍落 mediaId/mediaName（页面渲染面不消费 doc 内 thumbnailUrl；真读者=服务端 presign 注入面），本批不改 CanvasView 写点、不进矩阵。
- **不迁移、不垫历史数据**；**CLIENT_FORBIDDEN（fileId/result）语义载体不动**（strip 不上浮，与本批 rejectedKeys 语义不同、并存不合并）。
- **T34 重认证**：漂移面=v3 三产品文件+三测试文件之外，加 doc-schema-v4.ts、schema-contract.spec.ts、frame-deny.spec.ts、snapshot-filter.util.ts 及其测试；批末另开重认证窗、**在最后一笔 apps/ 与 packages/shared 改动落完再跑**（红测阶段不跑认证）。

### 0.7 验收

- §0.5 客户端红 7 全转绿 + shared 三键正例绿 + 落盘锁恒绿 + 改写面目标态红全转绿 + 锚全绿。
- `pnpm verify` 37/37。
- 成功标准（v4 收口口径）：**视频节点全生命周期无 4411、无信封下载、无 diverged；清晰度、时长、声音写入共享文档，刷新、克隆、公开快照还在；图片旋转行为不变。计价会读到用户写下的 resolution 和 duration；身份冻结已经读 duration 和 audio。**
- 手工验收**只认视频节点**（v4 形态）：新建画布→添加视频节点→选模型→**改清晰度、时长、声音**→上传参考视频→对视频节点点加号复制→**刷新**——全程无 4411、无 json 下载、无 diverged 横幅、右上角「已连接」、**刷新后三项配置仍在**。图片节点旋转/翻转保持原行为。
- 症状 1 单独观察口径见 §0.1-A（空画布刷新后离线文案另开，不混进本批验收）。

### 0.8 v2→v3 六处纠偏记录（why）

1. **「禁改旧用例、Task 3 后 canvasIntents.spec 全绿」做不到**：同文件五条旧断言把矩阵外键锁成 doc 成功写入（:105/:678/:937/:693/:709）；为保绿放行=拒写门禁失效。v3 改写面表格（§0.5）逐条给出改法。
2. **Task 3 验收命令与红测 1.5 打架**：1.5 在 canvasIntents.spec.ts、剥键在 Task 4——Task 3 跑整文件必还有红，执行者会把 A 提前做进 M2。v3 改成按测试名跑 1.3/1.4 + t17 全量，不宣称整文件全绿。
3. **Review Focus「剥后 ns 同步取剥后形态」过时**：outcome.node 已不是 ns 投影源（ns=漏斗尾 doc 快照）；正确要求=剥后 effectiveNode 与 fillDoc 载荷同形。复制链 ns 终写=:1474 原始 nsData，:1444 分流后 ns 与 doc 同时干净，:1474 本批不改。
4. **「multiImageGen 的 allImages 会从 array-domain 变 unknown-data-key」对不上代码**：array-domain-write-path-required 打在 updateConfig（nodeStore 侧、进 updateNodeData 之前），multiImageGen 数组域键是 images；域回归锚在 t17 专文件，Task 3 文件过滤匹配不到它。顺序钉（判定在三个域分支之后）保留——防「只放行 lww」谓词误杀 map。
5. **红测 1.1/1.2 只断毒键缺席会假绿**：updateConfig 整包 no-op 时毒键同 undefined——必须同时断言合法键落上（model==='m2'、referenceAudio==='f1'）；1.1 另断 style/quality 缺席钉 imageGenDefaults 收窄。
6. **诊断 reason 与 4411 日志对齐**：status 在服务端是 forbidden-data-key 非 unknown-data-key——M2/A 的 reason 按本包键集分流，不能一律 unknown-data-key。

v3 补充核对（用户六处之外）：**:954/:969 同族**（textInput 上 referenceImage/mediaId 直落 doc——M2/A 落地同样红）进改写面；**thumbnailUrl**（CanvasView addNode 载荷、矩阵外键）进 §0.6 外观面；**遥测值域折叠**进 §0.6。

### 0.9 v3→v4 纠偏记录（why——用户开工收口）

1. **三配置键会被 v3 的 M2 拒掉**：VideoConfigPanel :381/:418/:433 活写点与服务端活读点（pricing-input normalizeDimensions / execution.service callArgs+frozenIdentityArgs）成对在跑；v3 规定 shared 零改动、矩阵没这三键——M2 会把三键当未知键剥掉=用拒写代替建键，后续开发在这条缝上再补垫片。v4 落 K 面入矩阵（工厂与 imageGen.resolution 同形）。**「现在反正也没存上」不成立**：每次 updateConfig 都带着三键旋转默认值、整帧被 4411 拒；断掉 4411 后它们必须能落进 doc。
2. **红测 1.1 拆 a/b**：seedRwNodeForNs 只种 doc 和 canvas store、不种 nodeStore。只按 v3 写（ns 缺席）时 existing 空、nodeType 为 undefined、`|| !nodeType` 注入 style/quality、用例红——但 ns 在场的生产路径本来就不注入，只断言缺席是假绿钉不住删子句。1.1a（ns 在场，用户链）+1.1b（ns 缺席，钉删子句）两条都要。
3. **视频配置落盘锁 + frame-deny 三键正例**：拦「M2 先落地、矩阵还没补键」的错序——落盘锁今天绿、M2 之后仍绿；帧正例今天红（unknown-data-key）矩阵补键后转绿。矩阵批同 commit 红转绿（pre-commit 静态档含 shared-test，红态提交不进去）。
4. **:937 以 spec §0.5 为准**：v3 计划正文「mediaId 仍为 m-old」与 §0.5 种子改 `{}` 冲突（textInput 无 mediaId——改写后不该断言该键）。种子 {}、patch 含 model:'m2'；断言 model 照写 + referenceImage/allImages 进 rejectedKeys + fileId/result 两不；作者键面由 :969 改 imageGen 覆盖。
5. **rec 加可选第 4 参 type（默认 textInput）**：:709/:954/:969 换 multiImageGen/imageGen/imageGen 宿主才可执行（现在的 rec 写死 textInput）；换类型用例必须自带 data（默认 `{content:'hi'}` 的 content 在新类型上是未知键）。:693 保持 textInput（fileId=未知键非 server-forbidden，不断言 reason）。:105 第二半必须 Y.Map 直接种 temp——走 addNode 种未知键会在 A 落地后被剥掉，删键用例没有键可拒。
6. **漂移面扩**：doc-schema-v4.ts、schema-contract.spec.ts、frame-deny.spec.ts（shared）+ snapshot-filter.util.ts 及其测试（apps/api）随矩阵批入 T34 清点。

### 0.10 v4 收口定稿记录（why——用户现码核对，机制零改动）

1. **「mergeNodeData 零变化」头注作废**：v4 早期把 Task 2.4 盖成了「不给三键加默认=defaults 面不动」——执行者照做则旋转三键继续类型盲注入、4411 还在。修正为可执行约束（M1 段+§0.5 测试腿）：三键/allImages 注入改集合分流、imageGenDefaults 删 `|| !nodeType`、**mergeNodeData 第 3 参必填**（类型回退+守卫后 `|| !nodeType` 是死代码，1.1b 钉不住删除；必填参数令该子句写不回来）、updateConfig 取不到类型即 return。1.1b 节点 id 与 plan 对齐为 `vid-drift2`。
2. **1.1a/1.1b/1.2 补零 write_reject 断言**：只断毒键缺席时 M1 退化（毒键被 M2 拒写）也绿；且视频落盘锁盖不住 audioGen——videoGen 的 allImages 按数组域在派发前拿掉、不进 schema 拒写，audioGen 的毒键必须由「M1 分流+零诊断」双断言钉死。
3. **㉘ 不作 K 证据**：㉘ 扫描面=applyNodeDataPatch 对象字面量+data.set 字面量，VideoConfigPanel 三写点结构性扫不进；K 证据=frame-deny 帧正例+census 双向 setEqual+落盘锁三份实物。snapshot-filter 表头注释（「resolution 仅 imageGen 根级」）与白名单同批勘正，防后人按错注回删视频清晰度。
4. **Task 3 -t 钉固定用例名**：名字不钉死时 -t 过滤会把仍应保持红的 1.5/:937 卷进来，诱导执行者把 A 提前做进 M2。三用例名与命令见 §0.5 条 13。
5. **frozenIdentityArgs 引用勘正**：冻结函数真身=execution-request.service.ts:584（videoGen 分支缺席收 null）；execution.service.ts:599 是交付失败日志、:721-722 是 callArgs 的 duration/audio——引用改到真函数，防执行者对错函数后误判 K 无读点。

## 1. 背景

（§0 已含全部背景。实物证据=用户信封 JSON 三键；契约锚=`frame-deny.spec`/`collab-t24-deny-matrix.spec` unknown-data-key 拒 4411；defaults 注入有意设计锚=nodeStore.test.ts:753（imageGen 面合法）但类型判定缺失。）

## 2. 目标 / 非目标

**目标**：§0.3 四面（K 键登记三处同步 / M1 含类型回退与 allImages 分流 / M2 含禁键执法与 reason 分流 / A 两点）。**非目标**：§0.6 全部。

## 3. 既有行为对齐（按原文做）

- imageGen 全部既有行为零变化（22b/22c/:196/:566 锚全绿）。
- text/xml/array 域键四分支顺序与文案原样；CLIENT_FORBIDDEN 剥除位次（:229 在前）原样。
- `EPHEMERAL_DATA_KEYS`/transformMode 无条件注入原样；frame-deny 服务端契约执法面不动；updateExtConfig/storyboard 整对象落 doc 形态原样。
- 合法键删除照旧（`v===undefined` 走原删）；ephemeral 键不入 rejectedKeys、不打诊断。
- 视频三键（resolution/duration/audio）v4 后为新合法键面：面板写→doc/ns 落盘→克隆与公开快照保留；不注入默认、自动选模型只写 model。

## 4. 修复后行为（可执行面）

1. videoGen/audioGen/textInput/multiImageGen/group/videoEdit 的 updateConfig：rotation 三键与错类型 allImages 不再出现于 ns 与 doc；model/referenceAudio/referenceVideo 与 **videoGen resolution/duration/audio** 照落。
2. updateNodeData：类型键集外或 server-forbidden 键——doc 零写+rejectedKeys 上浮（ns 随 doc 快照同拒）+单次 write_reject（reason 分流）留痕；合法键删除照旧。
3. addNode 载荷：矩阵外/禁键 fillDoc 前剥除（fillDoc 与返回 effectiveNode 同用剥后 data；域键 seam 物化不受影响）。
4. 复制：videoGen 源新节点无三键（transformMode 保留）；imageGen 源行为全同现状。
5. 用户症状 2 全链断：视频节点全生命周期无 4411、无信封下载、无 diverged 横幅；清晰度/时长/声音落盘、刷新仍在、克隆与公开快照不丢。

## 5. 风险与裁定记录

- **K 键边界**：只补「活写点∧活读点」都具备的键——mode/quality/startImageUrl/endImageUrl/imageUrls 执行侧有读但 web 无活写点，不入；以后真有面板写它们，先改矩阵再写。三键不给默认：默认值入 doc 会在用户没点配置时改掉执行身份。
- **M2 拒写改变「未知键静默落 ns/doc」现状**：§0.4 调用点全集比对，现产无 schema 外合法键消费者（thumbnailUrl 见 §0.6）。
- **派生条件用 yType+canCreate+canWrite 三元**：forbidden 键「存在」但不可写——键名集合谓词必须落在三键名上，禁写成「该类型存在任意 lww 可写键」。
- **nodeType 回退读 cs**：幽灵守卫（双缺才丢）已保证 cs 命中时节点真在案；回退只影响 defaults 判定，不改变 dispatch 语义；:566 是唯一正例锚。
- **schema 诊断与域分支诊断分离**：域分支既有 write_reject 面不动；schema 小集独立分流 forbidden/unknown——避免域键被并进 schema 事件双发。
- **测试改写面**：七条旧断言锁的是「矩阵外键也能落 doc」——改写只动夹具类型与非法键，语义锚（ephemeral/mediaId 落创建/map 整对象/:566/22b/22c）一字不动。
- **矩阵批错序防护**：落盘锁今天绿、Task 3 验收必带——矩阵缺键时 M2 把三键拒写、此锁即红。
- **未来新键上线**：先改 shared 矩阵（同批走 T34 漂移流程），客户端派生集合自动跟进。
