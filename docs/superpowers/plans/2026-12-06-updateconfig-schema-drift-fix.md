# updateConfig 默认键漂移 4411 拒帧循环根修 Implementation Plan（v1）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 消除「添加视频节点 → 服务端 4411 unknown-data-key 拒帧 → resync 循环 → 自动下载多个 canvas-draft-*.json → diverged 横幅」的客户端根因：nodeStore 通用 defaults 按类型分流（M1）+ canvasIntents updateNodeData 未知 lww 键拒写（M2）+ addNodeWithEdge 复制载荷按源类型分流（A）。

**Architecture:** 三面全在 `apps/web/src/stores/`（nodeStore.ts / canvasIntents.ts / canvasStore.ts）+ 两测试文件（nodeStore.test.ts / canvasIntents.spec.ts）。判定单源=shared 既有 `DOC_SCHEMA_V4` 派生集合（nodeStore 本地派生 ROTATION_DEFAULT_TYPES；canvasIntents 本地派生 isSchemaLwwWritable——两派生同 import 同源零手写名单）。TDD：Task 1 红测先行（M1+M2 双面）→ Task 2 M1 实现 → Task 3 M2 实现 → Task 4 A 复制路径分流 → Task 5 全量门禁。

**Tech Stack:** TypeScript strict、vitest、zustand 既有测试装置（seedRwNodeForNs/_setIntentDocForTest 原样复用）。

**Spec:** `docs/superpowers/specs/2026-12-06-updateconfig-schema-drift-fix-design.md`（v1）

## Global Constraints

- **只碰四个文件**：`apps/web/src/stores/nodeStore.ts`、`apps/web/src/stores/canvasIntents.ts`、`apps/web/src/stores/canvasStore.ts`（仅 addNodeWithEdge :1443-1444 一行分流）、`apps/web/src/stores/nodeStore.test.ts`、`apps/web/src/stores/canvasIntents.spec.ts`（测试两文件，产品三文件）。零 shared 改动（DOC_SCHEMA_V4 只读消费——**本批不进 T34 shared 漂移面，但 apps/web 三文件漂移仍触发六份重认证，批末走**）。
- **派生集合禁手写类型名单**：`['imageGen','imageExtGen']` 字面量不得出现在产品代码——集合必须从 `DOC_SCHEMA_V4` 过滤派生（schema 加键自动跟进）。测试文件内断言具体类型名合法（断言面非判定源）。
- **M2 判定顺序钉死**：updateNodeData 循环内新判定必须放在 text/xml/array **域键四分支之后**、`v===undefined` 删键分支与 `data.set` **之前**——放前面会吞掉域键 seam 的专用拒绝文案（回归面=§0.5 用例 4）。
- **删键分支不拦**：`v===undefined` 走原路（本批零删键面变化）。
- **禁复用 CLIENT_FORBIDDEN_ON_UPDATE 载体**：M2 是「类型键集外=拒+上浮 rejectedKeys」，语义=全集拒写；FORBIDDEN 是「服务端产物键=strip 不上浮」，语义=子集禁写。两者并存不合并（spec §0.4 裁定）。
- **imageGen 全部既有行为零变化**：`nodeStore.test.ts:753-784`（22b/22c）与 `canvasIntents.spec.ts:566-580` 用例不改不红——它们是 M1 的合法面锚。
- **transformMode 无条件注入维持**（addNodeWithEdge A 面）：ephemeral 键 doc 零落，只有三 rotation 键按源类型分流。
- **nodeType==null 不再注入 defaults**（M1 边界）：现状 `mergeNodeData(existing, config, undefined)` 仅幽灵分支可达，其 dispatch no-op；改后 ns merged 面也少三键——该分支无断言锚（已核 :753-784 全部显式传类型）。
- **TDD 顺序**：Task 1 全部红测先落并跑红自证 → 产品改动才开工。不得先改产品后补测。
- **诊断口径**：M2 拒写 `recordCollabDiag('write_reject', { reason: 'unknown-data-key', via: 'schema' })`——与既有 write_reject 家族同形（单次留痕非每键噪声）。
- **精准修改**：`nodeStore.ts:649-651` 既有头注（「mergeNodeData 终态全量落 doc」）不改写——M1 后其语义仍真；只在其上方 defaults 段加必要的类型分流注记。

## Review Focus

1. **M1 误伤 imageGen**：派生集合过滤条件若写成 `def.data[k] !== undefined` 漏检 `server-forbidden` 形态——本批三键无 forbidden 形态，但 Review 须确认 filter 谓词只看键存在性（`imageGen/imageExtGen` 两类型命中、其余六类型不命中）。
2. **M2 顺序回归**：若新判定插在域键分支前，multiImageGen `allImages` 会从 `array-domain-write-path-required`（专用 seam 文案）变 `unknown-data-key`（M2 文案）——用例 4 钉此。
3. **updateConfig 幽灵分支（nodeType null）行为漂移**：改后不再注 defaults——现产无依赖（幽灵分支 dispatch no-op），但 Review 须确认无测试锚在此分支的 defaults 断言（已核：无）。
4. **A 面只改一行**：canvasStore.ts:1444 的三元分流，禁扩散到 :1439 sourceNsNode 读取或其他行。
5. **tsc 面新 import**：nodeStore/canvasIntents 各加 `DOC_SCHEMA_V4` import（shared index 出口既有）——不得从 `@flowweb/shared/canvas/doc-schema-v4` 深路径 import（仓内出口纪律：index 单出口）。

---

## File Structure

| 文件 | 责任 |
|---|---|
| `apps/web/src/stores/nodeStore.ts` | M1：ROTATION_DEFAULT_TYPES 派生 + mergeNodeData 注入条件分流 |
| `apps/web/src/stores/canvasIntents.ts` | M2：isSchemaLwwWritable 派生 + updateNodeData 未知 lww 键拒写上浮 |
| `apps/web/src/stores/canvasStore.ts` | A：addNodeWithEdge :1444 三键按源类型条件注入 |
| `apps/web/src/stores/nodeStore.test.ts` | 红测 1/2/5/6 + 既有 22b/22c 维持 |
| `apps/web/src/stores/canvasIntents.spec.ts` | 红测 3/4 + 既有 :566-580 维持 |

---

## Task 1：红测先行（M1 双类型 + M2 未知键 + 顺序回归钉 + 合法面）

**Files:** `apps/web/src/stores/nodeStore.test.ts`、`apps/web/src/stores/canvasIntents.spec.ts`

**Steps:**

- [ ] 1.1 nodeStore.test.ts 追加（describe 尾部、22c 之后）：用例「videoGen updateConfig 不注入 rotation/flip 三键（4411 根因锚）」——`seedRwNodeForNs('vid-schema-drift', 'videoGen', { model: 'm' })` → `updateConfig('vid-schema-drift', { model: 'm2' })` → ns 快照断言 `imageRotation/flipH/flipV` 三键全 undefined（现状红：mergeNodeData 注入 0/false/false）。
- [ ] 1.2 同文件追加：用例「audioGen updateConfig 不注入 rotation/flip 三键」——同构（殃及面表格 AddNodeMenu referenceAudio 路径）。
- [ ] 1.3 同文件追加：用例「imageGen 合法 lww 键照落（M2 白名单不误伤）」——`seedRwNodeForNs('img-lww-ok', 'imageGen')` → `updateConfig('img-lww-ok', { quality: 'high', ratio: '16:9' })` → ns 快照 `quality==='high' && ratio==='16:9'` 且三 rotation 键**仍在**（imageGen 合法 defaults 维持）。
- [ ] 1.4 canvasIntents.spec.ts 追加：用例「updateNodeData 未知 lww 键拒写上浮」——fillDoc 种 videoGen 节点 → `dispatchCanvasIntent({type:'updateNodeData', id, patch:{ unknownKey: 1, model:'m2' }})` → 断言 `outcome.rejectedKeys` 含 `unknownKey`、doc `data.get('unknownKey')===undefined`、`data.get('model')==='m2'`（同 patch 合法键照落——非整 patch 全拒）（现状红：unknownKey 直落 doc）。
- [ ] 1.5 同文件追加：用例「multiImageGen allImages 仍走数组域 seam（M2 顺序回归钉）」——fillDoc 种 multiImageGen → `updateNodeData` patch 携 `allImages` → 断言 `recordCollabDiag` spy 收到 `write_reject` reason=`array-domain-write-path-required`（域键 seam 文案维持，非 unknown-data-key）。
- [ ] 1.6 跑红自证：`pnpm --filter @flowweb/web test -- --run nodeStore.test canvasIntents.spec` → 1.1/1.2/1.4 红（M1/M2 面未实现）、1.3/1.5 绿（既有面锚——此时必须已绿，否则装置错）。记录红测输出。

**Verification:** 红 3 例（1.1/1.2/1.4）+绿 2 例（1.3/1.5）——红绿分布精确对应 M1/M2 面；既有 22b/22c/:566-580 全程绿。

---

## Task 2：M1 实现——mergeNodeData defaults 按类型分流

**Files:** `apps/web/src/stores/nodeStore.ts`

**Steps:**

- [ ] 2.1 import 行追加 `DOC_SCHEMA_V4`（`@flowweb/shared` 既有出口——nodeStore :3 import 行同源扩展）。
- [ ] 2.2 mergeNodeData 上方新增模块级派生（零手写名单）：`ROTATION_DEFAULT_TYPES = new Set(Object.entries(DOC_SCHEMA_V4).filter(([, def]) => ['imageRotation','flipH','flipV'].every((k) => def.data[k] !== undefined)).map(([t]) => t))` + 一行注记（派生单源：schema 加键自动跟进；三键=图片域专属）。
- [ ] 2.3 `mergeNodeData` defaults 注入段（:369-371）改条件：`if (nodeType != null && ROTATION_DEFAULT_TYPES.has(nodeType))` 包住三键循环；`allImages: []` 默认**维持无条件**（域键两层面已拦 multiImageGen 面——spec §0.3 裁定不动）。`imageGenDefaults`/extConfig 段零改动。
- [ ] 2.4 跑 Task 1 全部用例：1.1/1.2 转绿、1.3 维持绿、22b/22c 维持绿。`pnpm --filter @flowweb/web test -- --run nodeStore.test` 全绿。

**Verification:** nodeStore.test.ts 全量绿；canvasIntents.spec.ts 1.4 仍红（M2 未实施——预期保持红）。

---

## Task 3：M2 实现——updateNodeData 未知 lww 键拒写

**Files:** `apps/web/src/stores/canvasIntents.ts`

**Steps:**

- [ ] 3.1 import 行追加 `DOC_SCHEMA_V4`（:16-24 shared import 块内）。
- [ ] 3.2 模块级新增派生判定 `isSchemaLwwWritable(nodeType: string, k: string): boolean`——`DOC_SCHEMA_V4[nodeType]?.data[k]` 存在且 `yType` 为 `lww` 系（`'lww'|'lww-array'`——与 frame-deny :308-309 lww 执法同口径）即真；类型/键缺席=false。一行注记（纵深缺口收口：客户端与服务端 DENY 矩阵键集同源——spec §0.2 R2）。
- [ ] 3.3 updateNodeData 循环（:225-263）内插入判定——**位置钉死**：`isMediaListDomainKey` 分支之后、`v===undefined` 分支之前；命中（false）时 `rejectedKeys.add(k)` + `recordCollabDiag('write_reject', {reason:'unknown-data-key', via:'schema'})` + `continue`。
- [ ] 3.4 跑 Task 1 用例：1.4 转绿、1.5 维持绿（顺序钉——若红说明 3.3 位置吞了域键分支，回退重插）。`pnpm --filter @flowweb/web test -- --run canvasIntents.spec` 全绿。

**Verification:** canvasIntents.spec.ts 全量绿（含 :566-580 既有锚）。

---

## Task 4：A 面实现——addNodeWithEdge 复制载荷分流

**Files:** `apps/web/src/stores/canvasStore.ts`（仅 :1443-1444）

**Steps:**

- [ ] 4.1 nodeStore.ts 导出 `ROTATION_DEFAULT_TYPES`（测试断言面需要——export const，非新 API 面）。
- [ ] 4.2 canvasStore.ts :1444 的 `nsData` 三元分流：`sourceNsNode?.data ? { ...sourceNsNode.data, transformMode: true, ...(ROTATION_DEFAULT_TYPES.has(resolveNodeType(sourceNode.type!)) ? { imageRotation: 0, flipH: false, flipV: false } : {}) } : { transformMode: true }`——transformMode 无条件维持；三键按源类型注入。一行注记（A 面=spec §0.6-A 用户裁定；毒源复制不落 schema 外键）。
- [ ] 4.3 nodeStore.test.ts 追加用例「addNodeWithEdge 复制 videoGen 源不携三键」：cs/ns 种 videoGen 源节点 + 相邻位 → `addNodeWithEdge(sourceId)` → 新节点 ns 快照三键全缺、transformMode 仍在（ephemeral 不落 doc 断言面维持）。现状先跑红（改前三键必在）再改后绿——若 4.2 与 4.3 同一提交，须先独立跑红自证再落实现。
- [ ] 4.4 `pnpm --filter @flowweb/web test -- --run nodeStore.test` 全绿。

**Verification:** A 面红→绿闭环；imageGen 源复制用例（若既有覆盖 :1415 邻域断言）维持绿。

---

## Task 5：全量门禁 + 批末收口

**Steps:**

- [ ] 5.1 `pnpm verify`（37 步全绿——web-test 全量、tsc 零错、lint）。任何一步红→按 flake 台账口径先隔离复跑定性（本批改面小，预期无 flake 交集；隔离仍红=本批回归，回修）。
- [ ] 5.2 手工冒烟清单（用户侧验收面，交付时呈报）：新建画布→添加视频节点→选模型→无横幅/无下载/「已连接」；videoGen 上传参考视频→同左；对 videoGen 点 + 复制→同左；imageGen 全流程回归（旋转/翻转工具条照常）。
- [ ] 5.3 T34 重认证批末流程（apps/web 三文件漂移面）：六份 manifest 重跑 + G1 探针——按既定「最后一笔 apps/packages/ 改动落完再跑探针」顺序规则（memory: gate-collab six-red fix batch），本批产品改动全部落完后的收尾批执行。
- [ ] 5.4 落 final-report + registered-flakes 台账若遇 CI 面 flake 按四族判据处置。

**Verification:** verify 37/37 + T34 认证点更新 + 工作树干净。

---

## Success Criteria

1. Task 1 六用例红绿分布精确（红=M1×2+M2×1，绿锚=imageGen 合法面+域键顺序钉）。
2. 产品改动三文件、每处一行注记、零手写类型名单（grep `imageGen.*imageExtGen` 产品面零命中——名单只活在 DOC_SCHEMA_V4）。
3. `pnpm verify` 37/37；T34 重认证批末完成。
4. 用户症状链全断：视频节点全生命周期无 4411、无信封下载、无 diverged 横幅。
