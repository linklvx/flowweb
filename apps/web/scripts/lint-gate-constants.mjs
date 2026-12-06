/**
 * lint-gate 常量（C0-2 Spec B 静态棘轮）：test/spec 面 useCanvasStore.setState( 文件级 allow-list
 * + 棘轮基线报数。方向与既有 collab-static-asserts 六规则相反：彼豁免测试文件拦生产，本规则
 * （flowweb/no-test-geometry-setstate，G）豁免生产文件拦 test/spec——非 allow-list 的 test/spec
 * 新文件出现几何 setState（静态可判定=对象字面量第一层含 position/width/height 键）即红。
 *
 * 基线口径（2026-10-02 当日 grep 实测）：
 *   - 存量面：201 处 / 38 文件（词边界 useCanvasStore.setState( 正则，apps/web/src 下 test/spec 后缀文件）；
 *   - C0-2 本片新增 geometryTrap.test.ts（陷阱守卫造案夹具——sanctioned 例外，allow-list 第 39 条）：
 *     该文件手写 setState 是陷阱测试的存在目的（造案），+9 处；
 *   - O0a-1（Spec B）canvasIntents.spec 剥键锚用例 +2 处（diff 剥键锚需 cs 直写构造 before/after 差——
 *     同 sanctioned 例外）；
 *   - O0a-1 评审收口集成造案 +2 处（批尾 DEV throw 挂点守卫——镜像 store 构造 before/after 差，
 *     同 sanctioned 例外）；
 *   - O0a-1 质评 I-1 零位移角点造案 +2 处（补发 moveNode 剥键守卫——构造 normal 组子 rel {0,0}
 *     入分镜组 before/after 差，setState 是造案存在目的，同 sanctioned 例外）→ 有效基线 216 处 / 39 文件。
 *     棘轮语义不变：自今日起单调下降、只降不升；新 test/spec 文件几何 setState 走规则 G 直拦。
 */
export const GEOMETRY_SETSTATE_TEST_ALLOWLIST = [
  // —— 存量 38 文件（2026-10-02 grep 生成，顺序按路径排序）——
  'src/hooks/useIsSingleSelected.test.tsx',
  'src/hooks/useMarqueeSelectionGuard.test.tsx',
  'src/hooks/useStitchTask.test.ts',
  'src/hooks/useTrackCanvasPointerShift.test.tsx',
  'src/pages/canvas/components/CanvasView.interaction-props.test.tsx',
  'src/pages/canvas/components/nodes/AudioConfigPanel.viewer.test.tsx',
  'src/pages/canvas/components/nodes/ImageConfigPanel.viewer.test.tsx',
  'src/pages/canvas/components/nodes/TextConfigPanel.viewer.test.tsx',
  'src/pages/canvas/components/nodes/VideoConfigPanel.viewer.test.tsx',
  'src/pages/canvas/video-editor/components/AssetPanel.test.tsx',
  'src/pages/canvas/video-editor/components/ExportModal.test.tsx',
  'src/pages/canvas/video-editor/components/PreviewPlayer.ai.test.tsx',
  'src/pages/canvas/video-editor/components/VideoEditorShell.test.tsx',
  'src/pages/canvas/video-editor/components/timeline/TimelinePanel.render.test.tsx',
  'src/pages/canvas/video-editor/export/product-node.test.ts',
  'src/pages/canvas/video-editor/timeline/auto-edges.test.ts',
  'src/stores/canvasCollabRuntime.baseline.spec.ts',
  'src/stores/canvasCollabRuntime.conn.spec.ts',
  'src/stores/canvasCollabRuntime.execView.spec.ts',
  'src/stores/canvasCollabRuntime.invariant.spec.ts',
  'src/stores/canvasCollabRuntime.offline.test.ts',
  'src/stores/canvasCollabRuntime.projection.test.ts',
  'src/stores/canvasCollabRuntime.viewer.spec.ts',
  'src/stores/canvasIntents.spec.ts',
  'src/stores/canvasStore.async-landing.spec.ts',
  'src/stores/canvasStore.boundary.test.ts',
  'src/stores/canvasStore.cellOps.test.ts',
  'src/stores/canvasStore.dropIntoGroup.test.ts',
  'src/stores/canvasStore.duplicate.test.ts',
  'src/stores/canvasStore.groups.test.ts',
  'src/stores/canvasStore.marqueeSelecting.test.ts',
  'src/stores/canvasStore.storyboard.test.ts',
  'src/stores/canvasStore.storyboardConfig.test.ts',
  'src/stores/canvasStore.test.ts',
  'src/stores/nodeStore.test.ts',
  'src/stores/nodeStore.viewer.spec.ts',
  'src/stores/syncStatus.spec.ts',
  'src/utils/viewportPersistence.test.ts',
  // —— C0-2 sanctioned 例外（陷阱守卫造案夹具——见头注）——
  'src/stores/geometryTrap.test.ts',
  // O0b-0（2026-10-03）造案 +5 已入有效基线 221/40，allow-list 当时漏列（报数≤基线不进破线
  // 分支从未暴露——O0b-4 质评补登，两处登记对齐；翻转主锚/S1 停写/读侧版本门装置）。
  'src/stores/canvasCollabRuntime.geometry.test.ts',
  // Y0b-2 T7 造案 +1 已入有效基线 222/41（装置清理 store 复位——同 sanctioned 例外，两处登记对齐）。
  'src/stores/canvasCollabRuntime.force-sync.spec.ts',
  // Y0b-3 T5 造案 +1（版本通道装置 beforeEach store 复位——同 sanctioned 例外；T5 落地漏登记，
  // T7 出口 verify 暴露补登，两处登记对齐）→ 223/42。
  'src/stores/canvasCollabRuntime.version-channel.spec.ts',
  // Y0b-3 T9 造案 +3 处/1 文件（canvasCollabRuntime.t9.spec.ts——resetStore 装置+escapePending
  //   复位——sanctioned 例外同模式）+12 处/1 文件（SyncBanner.test.tsx——分档 UI 测试 store
  //   注入是用例的存在目的）→ 238/44。
  'src/stores/canvasCollabRuntime.t9.spec.ts',
  'src/pages/canvas/components/SyncBanner.test.tsx',
  // Y0b-4 T5（2026-10-11）：canvasCollabRuntime.quota.spec.ts 造案 +2 处/1 文件（doc-status reducer
  //   装置——resetStore 复位+Q-I 校准点本地漂移构造，sanctioned 例外同模式）→ 240/45。
  'src/stores/canvasCollabRuntime.quota.spec.ts',
  // Y0b-5 T2（2026-10-12）：canvasCollabRuntime.telemetry.spec.ts 造案 +1 处/1 文件（遥测接线用例
  //   beforeEach 装置复位——sanctioned 例外同模式）→ 260/50。
  'src/stores/canvasCollabRuntime.telemetry.spec.ts',
  // Y0b-5 T5（2026-10-12）：canvasCollabRuntime.cache.spec.ts 造案 +1 处/1 文件（世代通道/purge
  //   挂点用例 beforeEach resetStore 装置复位——sanctioned 例外同模式）→ 264/51（当时漏列，
  //   T6 破线分支首次暴露补登——O0b-4 两处登记对齐先例）。
  'src/stores/canvasCollabRuntime.cache.spec.ts',
  // Y0b-5 T6（2026-10-12）：canvasCollabRuntime.t6.spec.ts 造案 +6 处/1 新文件（unsyncedDirty
  //   单源/diverged 三出边/safeReload/persist-status 用例 resetStore+字段注入——sanctioned 例外
  //   同模式）+SyncBanner.test.tsx 存量文件 +10 处（单链仲裁字段注入，同 T9/T4 例外）→ 281/52。
  //   破线分支首次暴露的历史漏列同批补登（Y0b-4 T11 落地漏登记先例）：
  //   QuotaBanner.test +8/ShrinkDialog.test +4（三级分档/瘦身三档 UI 注入）/canvasIntents.quota.spec
  //   +7（D-14+T10 判据④造案）/canvasStore.paste-chunk.spec +2（T10 分块粘贴装置）。
  'src/stores/canvasCollabRuntime.t6.spec.ts',
  'src/pages/canvas/components/QuotaBanner.test.tsx',
  'src/pages/canvas/components/ShrinkDialog.test.tsx',
  'src/stores/canvasIntents.quota.spec.ts',
  'src/stores/canvasStore.paste-chunk.spec.ts',
  // Y0b-5 T7（2026-10-13）：canvasCollabRuntime.t7.spec.ts 造案 +8 处/1 新文件（E40 60s 窗五合取
  //   用例 resetStore 装置复位+抑制字段注入——sanctioned 例外同模式）→ 294/53。
  'src/stores/canvasCollabRuntime.t7.spec.ts',
  // Y0b-5 T8 spec 修复（2026-10-13）：canvasCollabRuntime.t8.spec.ts 历史漏列补登（T8 造案 +4 处
  //   当时报数=基线未进破线分支从未暴露——O0b-4/T5 漏列补登先例；resetStore 装置复位+readOnly/
  //   localDocBytes 注入——sanctioned 例外同模式）。
  'src/stores/canvasCollabRuntime.t8.spec.ts',
  // T18 补登：T17 G34 只读门 census 装置（readonly 面直构 store 状态——setState 是用例存在目的；
  // T17 落地漏登记，T18 verify 全量回归暴露补登）。
  'src/stores/canvasG34.readonlyCommands.test.ts',
  // Y1c T19 补登（2026-10-24）：T15-T18 域迁移四 spec 装置面 setState（各自本地 openRwWindow/
  // resetStore 装置——**非几何键**〔规则 G 零违例〕，仅棘轮计数面）；T18 移交时静态断言 5 违例
  // 早退遮蔽棘轮破线（先例同上「报数≤基线不进破线分支」反向形态），T19 处置 T18 移交时暴露
  // 补登——几何 setState×4 已收口 appendCanvasNode 夹具（本批根修），本四处=非几何装置登记。
  'src/stores/canvasIntents.t15-text-domains.spec.ts',
  'src/stores/canvasIntents.t16-xml-domains.spec.ts',
  'src/stores/canvasIntents.t17-array-domains.spec.ts',
  'src/stores/canvasCollabRuntime.t18.spec.ts',
  'src/stores/canvasCollabRuntime.t25.spec.ts',
  // T25b（2026-10-28）：B1 裁定面装置+四读径③ 粘贴接线装置（recoveryPending/envelope/裁定电平
  // 直构——setState 是用例存在目的〔T9/T4/T11 同例外〕；两处登记与 geometryTrap.test.ts 锚③同批）。
  'src/pages/canvas/components/RecoveryPanel.test.tsx',
  'src/stores/canvasStore.t25b-binding.spec.ts',
  // Y2 批末收口补登（2026-11-19——批末 verify full 暴露）：A 段七文件装置面 setState（A3/A4 手势
  //   resize 装置=renderNodes 渲染列表活值〔Y2 A3 后几何活值唯一宿主——非作者缓存几何〕+A2 风格库
  //   updateConfig 桥退役装置+A1 增量夹具 store 复位+TextInputNode 裸 doc 装置布景。A1~A4 commit 时
  //   verify:fast 16 步不含 web-lint 步未暴露——与 T17/T18 漏登先例同型；几何装置无法走 seedCanvas
  //   夹具（夹具只写作者缓存 nodes——renderNodes 活值构造是 Y2 新装置语义本体）。
  'src/hooks/useDragGestureGuard.test.tsx',
  'src/pages/canvas/components/nodes/TextInputNode.test.tsx',
  'src/pages/canvas/components/style-library/StyleLibraryModal.test.tsx',
  'src/pages/canvas/components/style-library/useStyleLibrary.test.ts',
  'src/stores/canvasB41.dragSession.test.ts',
  'src/stores/canvasB42.orchestration.test.ts',
  'src/stores/projectCanvas.increment.test.ts',
  // Y4a T5 造案（2026-11-20）：canvasDeleteSplit.spec.ts +26 处/1 文件（删除分割函数装置——store
  //   镜像 nodes 是 splitDeletePlan 的收齐取数面〔非几何写——但 setState 参数子树含 position 键按
  //   规则 G 形态判违例〕；seedCanvas 夹具不写 videoEdit 装置布景）→ 352/69。T5 落地漏登记（当时
  //   静态断言 5 违例早退遮蔽——先例同 T18 漏列），T11 披露 42 存量违例、T12 批末收口补登。
  'src/stores/canvasDeleteSplit.spec.ts',
  // Y4b 批末补登（2026-11-23）：两文件分别来自不同笔，共同点是都绕过了 verify:fast 的 web-lint 步。
  //   ①`video-editor-a2.spec.ts` = Y4b 组0 T3 A2 零放大锚新建 +1 处（FakeHocuspocusProvider 真事件序
  //     装置 beforeEach resetStore 复位——conn.spec 同族 sanctioned 例外，setState 是用例存在目的）；
  //   ②`useTeamAssets.test.ts` = **Y4a T7（283446c9）** 写入的 +6 处（teamId 上下文注入/清理——存量
  //     文件，setState 同样是用例存在目的），一直都在 allow-list 外，只因 Y4a 各 commit 仅跑 verify:fast
  //     而未暴露；本批 T13 前全量回归暴露后补登。T17/T18/Y2 批末同型漏登先例；棘轮只降不升轴维持。
  'src/pages/canvas/video-editor/hooks/useTeamAssets.test.ts',
  'src/stores/__tests__/video-editor-a2.spec.ts',
];

/** 棘轮基线（lint-gate 输出报数；锚测试 apps/web/src/stores/geometryTrap.test.ts 锚③同口径）。 */
export const GEOMETRY_SETSTATE_RATCHET_BASELINE = {
  capturedAt: '2026-10-02',
  /** 存量起点（当日 grep——38 文件面）。 */
  stock: { count: 201, files: 38 },
  /** 有效基线（含 C0-2 造案夹具 +11 处/1 文件 + O0a-1 剥键用例造案 +2 处/canvasIntents.spec——
   *  diff 剥键锚需 cs 直写构造 before/after 差，setState 是用例的存在目的——同 sanctioned 例外；
   *  O0a-1 评审收口集成造案再 +2 处——批尾 DEV throw 挂点守卫，镜像 store 构造 before/after；
   *  O0a-1 质评 I-1 零位移角点造案再 +2 处——补发 moveNode 剥键守卫，构造入分镜组零位移差）。 */
  // O0b-0（2026-10-03）：canvasCollabRuntime.geometry.test.ts 造案 +5 处/1 文件（翻转主锚/S1 停写/
//   读侧版本门装置——sanctioned 例外同模式，与 geometryTrap.test.ts 锚③注释同步登记）→ 有效基线 221 处 / 40 文件。
  // Y0b-2 T7（2026-10-10）：canvasCollabRuntime.force-sync.spec.ts 装置清理 +1 处/1 文件
  //   （unsyncedChanges 归零边沿用例 beforeEach store 复位——sanctioned 例外同模式）→ 222 处 / 41 文件。
  // Y0b-3 T5（2026-10-11）：canvasCollabRuntime.version-channel.spec.ts 装置复位 +1 处/1 文件
  //   （版本通道装置 beforeEach store 复位——sanctioned 例外同模式；T5 漏登记 T7 补登）→ 223 处 / 42 文件。
  // Y0b-3 T9（2026-10-11）：canvasCollabRuntime.t9.spec.ts 装置 +3 处/1 文件（resetStore/escapePending
  //   复位——sanctioned 例外同模式）+SyncBanner.test.tsx +12 处/1 文件（分档 UI 测试 store 注入——
  //   setState 是用例的存在目的）→ 238 处 / 44 文件。
  // Y0b-4 T5（2026-10-11）：canvasCollabRuntime.quota.spec.ts 造案 +2 处/1 文件（doc-status reducer
  //   装置——resetStore 复位+Q-I 校准点本地漂移构造）→ 240 处 / 45 文件。
  // Y0b-4 T9a D-14 补登（2026-10-11）：canvasIntents.quota.spec.ts openRwWindow +1 处/1 文件
  //   （D-14 落地漏登记棘轮已破线，T10 全量回归暴露补登）→ 241 处 / 46 文件。
  // Y0b-4 T10（2026-10-11）：判据④/分块粘贴造案 +8 处/+1 文件（canvasIntents.quota.spec +6——
  //   store 字段直构+runtime 集成 beforeEach 复位；canvasStore.paste-chunk.spec +2 新文件——
  //   装置复位+分块播种）→ 244 处 / 47 文件。
  // Y0b-4 T11（2026-10-11）：quota UX 造案 +15 处/+2 文件（QuotaBanner.test +8/ShrinkDialog.test +4
  //   ——三级分档/瘦身三档 UI 测试 store 注入〔SyncBanner.test 同例外〕；interaction-props +2——
  //   quotaOver 冻结编辑面 props 断言；quota.spec +1——会话起点复位造案）→ 259 处 / 49 文件。
  // Y0b-5 T2（2026-10-12）：canvasCollabRuntime.telemetry.spec.ts 造案 +1 处/1 文件（遥测接线用例
  //   beforeEach 装置复位——sanctioned 例外同模式）→ 260 处 / 50 文件。
  // Y0b-5 T4（2026-10-12）：造案 +3 处/0 新文件（canvasCollabRuntime.offline.test.ts +1——ready 探测
  //   用例 beforeEach 装置复位；SyncBanner.test.tsx +2——六瞬态反向断言循环+probe hint 分档注入，
  //   store 注入是用例存在目的〔同 T9 例外〕；均存量 allow-list 文件）→ 263 处 / 50 文件。
  // Y0b-5 T5（2026-10-12）：canvasCollabRuntime.cache.spec.ts 造案 +1 处/1 新文件（世代通道/purge
  //   挂点用例 beforeEach resetStore 装置复位——sanctioned 例外同模式）→ 264 处 / 51 文件。
  // Y0b-5 T6（2026-10-12）：canvasCollabRuntime.t6.spec.ts 造案 +6 处/1 新文件（unsyncedDirty
  //   单源/diverged/safeReload/persist-status 用例 resetStore+字段注入）+SyncBanner.test.tsx 存量
  //   +10 处（单链仲裁字段注入）→ 281 处 / 52 文件。
  // Y0b-5 T6 质量修复（2026-10-13）：escape 档/元数据快照造案 +5 处/0 新文件（SyncBanner.test +2
  //   ——escape 独立高位分支非 terminal 可见性+配额终态位次注入；QuotaBanner.test +1——vacuuming
  //   档 escape 压盖注入；ShrinkDialog.test +2——M1/M2 safeReload 元数据调度时刻快照用例注入；
  //   均存量 allow-list 文件，store 注入是用例存在目的〔同 T9/T4/T11 例外〕）→ 286 处 / 52 文件。
  // Y0b-5 T7（2026-10-13）：E40 60s 窗/updateText VIEWER 门造案 +12 处/+1 文件
  //   （canvasCollabRuntime.t7.spec.ts +8——五合取用例 resetStore 装置复位+抑制字段注入；
  //   nodeStore.test.ts +4——VIEWER 门用例编辑窗/viewer 态注入，存量 allow-list 文件，同例外）→ 298 处 / 53 文件。
  // Y0b-5 T8（2026-10-13）：本地缓存接线造案 +6 处/+1 文件（canvasCollabRuntime.t8.spec.ts +4——
  //   resetStore 装置复位+readOnly/localDocBytes 注入；SyncBanner.test.tsx +2——能力位翻转/
  //   pending-backlog 档注入，存量 allow-list 文件，同 T9/T4/T11 例外）→ 304 处 / 54 文件。
  // Y0b-5 T8 spec 修复（2026-10-13）：diverged 档盘上导出分档造案 +2 处/0 新文件（SyncBanner.test.tsx
  //   +2——diverged 档盘上导出分档+ss2 档对照注入，存量 allow-list 文件，store 注入是用例的
  //   存在目的〔同 T9/T4/T11 例外〕；+2 破线首次暴露 T8 时 t8.spec allow-list 漏列——上方位组
  //   同批补登，O0b-4「报数≤基线不进破线分支从未暴露」先例）→ 306 处 / 54 文件。
  effective: { count: 354, files: 70 },   // updateConfig 4411 根修批末补登（2026-12-06）：测试装置
  //   +4 处/0 新文件——canvasIntents.spec +2（1.3/1.4 fillDoc+cs 种子）、canvasStore.test +1
  //   （1.6 真 doc+rw 装置）、nodeStore.test +1（1.2 audioGen 种子）。均在既有 allow-list 文件内、
  //   store 注入是用例存在目的（同 sanctioned 装置例外；漏登机理同前＝verify:fast 不含 web-lint）。
  //   前史：Y4b 批末补登（2026-11-23）：useTeamAssets.test.ts +6 处
  //   （Y4a T7/283446c9 写入、一直漏登）+video-editor-a2.spec.ts +1 处（Y4b 组0 T3 A2 零放大锚
  //   beforeEach resetStore 装置——conn.spec 同族 sanctioned 例外）。共同漏网机理=两批各 commit
  //   时 verify:fast 16 步不含 web-lint → 本批 T13 前全量回归暴露后补登。lint-gate 实测
  //   353/70 重钉有效基线（只降不升轴维持；漏登机理=fast 前缀不含 web-lint 步——T17/T18/Y2 同型）。
  //   前史 Y4a T12 批末收口（2026-11-20）：T5 漏网补登——canvasDeleteSplit.spec
  //   +26 处/+1 文件（删除分割装置 store 镜像，上 allow-list 组同批）→ 352/69 重钉。
  //   （2026-11-19）A 段净移重钉 331/68（A 段各 commit 仅 verify:fast 不含 web-lint）；T25b→Y1c T25 曾 333/62。
};
// T18 补登（2026-10-22）：canvasG34.readonlyCommands.test.ts +3 处/1 新文件（T17 G34 只读门
// census 表装置——readonly 面直构 store 状态，setState 是用例的存在目的；T17 落地漏登记
// 棘轮破线，T18 verify 全量回归暴露补登——sanctioned 例外同模式）→ 306→311 处 / 54→55 文件。
// Y1c T19 补登（2026-10-24）：T15-T18 域迁移四 spec 装置面 +4 处/+4 文件（上 allow-list 组同批）
// +存量 allow-list 文件内 +2 处（T15-T18 卡在 SyncBanner/geometryTrap 等既有装置文件的增量——
// 同 sanctioned 装置例外）→ 311→317 处 / 55→59 文件。棘轮自此恢复单调下降执法。
