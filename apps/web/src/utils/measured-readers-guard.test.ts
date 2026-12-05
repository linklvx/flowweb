// apps/web/src/utils/measured-readers-guard.test.ts
// B7-1（Spec B 终裁 84+91）：measured 读者集合相等断言——apps/web/src（排除 *.test.*/*.spec.*/
// test/）.measured 命中逐行 ≡ 三列分类表（本文件内嵌=C0-3 表 B7-1 对账版），新增即红。
//
// A/B 表头判据句（终裁 92）：A=值参与投影布局（doc wh 权威——三档链 n.width ?? m?.width ?? 常量）/
// B=值只影响屏幕像素（measured 权威禁进投影；RF internals internalNode.measured=公开 API）。
// B7-1 对账基线（2026-10-03 实测 vs C0-3 冻结表 40 行/14 文件）：
//   - C 类 3 行（canvasStore:792-794 拖拽 clamp）随 Inner 化批去闸门删除——表内注销；
//   - B 类 +6 行：groups/addOutput.ts（B6-2/B6-3 新建 +号输出按钮/批量连线纯函数层——
//     屏幕空间 UI[+号锚框/源锚点/落点命中]，三档链形态[width 第一档]——固化窗口期无跳变）；
//   - 终态=43 行/15 文件（A 18 + B 25；总数由表推导禁独立写死）。
//   - Y0b-4 T12：B 类 +2 行——RemoteCursors selection 高亮层（presence 节点框 overlay，屏幕空间
//     可化不进投影；三档链 width 第一档=addOutput 同款）；终态=45 行/16 文件（A 18 + B 27）。
// A 形态断言（终裁 91+第二十六轮拆域）：每 A 行必含 ?? 链且链首=普通字段（首 `??` 先于首
// `.measured`——抓"分类 A 却 measured 优先"）；B 类 internalNode/node.measured 直读豁免不受
// 链形约束（样板=TextNodeToolbar:171/ImageNodeToolbar:363，防实现者"补链"）。
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

function findRepoRoot(start: string): string {
  let cur = start;
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(cur, 'pnpm-workspace.yaml'))) return cur;
    cur = join(cur, '..');
  }
  throw new Error('repo root not found');
}
const REPO_ROOT = findRepoRoot(process.cwd());
const WEB_SRC = join(REPO_ROOT, 'apps/web/src');

/** 三列分类表（B7-1 对账终态——file[相对 apps/web/src] → line[] → 类别；改动 .measured 行必须同批改本表）。 */
const CLASSIFICATION: Record<'A' | 'B', Record<string, number[]>> = {
  A: {
    // 派生/布局/复制（doc wh 权威）=18 行：canvasStore 复制/落位族 13 + GroupNode 2 +
    // handleMenu 2 + product-node 1
    // Y0b-2 T7：writeFrozen 字段两处插入（interface +3/初始值 +1）——canvasStore 13 行 +4；
    // GroupToolbar canExecute prop（interface +2）——81,82→83,84；ImageGenNode import +3——160,161→163,164
    // Y0b-3 T9：collabEscapePending 字段两处插入（interface +4/初始值 +1）——canvasStore 13 行再 +5（行号漂移）
    // Y0b-4 T5：doc-status 快照族字段两处插入（interface +16/初始值 +10——本表 13 行 +25）
    // Y0b-4 T10：分块粘贴块工具族插入（assembleRecords 后 +68——本表 13 行同步漂移，集合不变）
    // Y0b-4 T11 存量漂移修复+登记：f709b5fb（T10 toast 动态容量/软阈单源）改 canvasStore 未同步本表
    //（+13 漂移——T11 全量回归暴露）；本批 wsQuotaTerminal 字段两处插入（interface +4/初始值 +1）再 +5
    // Y0b-4 T13：applyQuotaWatermark 单写者 action 两处插入（interface +4/实现 +3——实现在 1701 之后，
    // 本表 13 行仅 interface 段 +4 漂移，集合不变）
    // Y0b-5 T4：localCacheReady/readyProbeHint 字段两处插入（interface +9/初始值 +2）——13 行整体 +11 漂移
    // Y0b-5 T6：横幅单链字段族两处插入（interface +20/初始值 +6——本表 13 行整体再 +20 漂移，集合不变）
    // Y0b-5 T8：pendingBacklog 字段两处插入（interface +4/初始值 +1——本表 13 行整体再 +4 漂移，集合不变）
    // T17：序域片（allocator import/persistArrangeOrder helper/addNodeInner order 键/arrange 读序
    // 换芯/duplicate·paste allocator）+cells→slot 片（syncStoryboardCells 族）——13 行整体漂移（集合不变）
    // T18 顺修③：persistArrangeOrder slot 域防御过滤 +4 行——13 行尾部两行 1836,1837→1840,1841 漂移（集合不变）
    // Y1c T1：nodeTypeMap 惰性化(+5)/创建断言(+4)/nodeTypes 常量化等插入——13 行 +16 行号漂移（零增删行）
    // Y1c T15：addChildNode 域键缺省补齐 +3；T15 收口 G（纯预填五构造点）——13 行再 +4 漂移（集合不变）
    // Y1c T16：resolveNodeType 别名表吸收（-7）/addChildNode·addChildNodes·transform·addNodeAndBatchConnect
    // ensureXmlDomainDefaults 复合（+4/-2）——13 行漂移至 1047..1902（集合不变）
    // Y1c T17：媒体列表域 ensureArrayDomainDefaults 复合（前半批 addNode/addChildNode 两构造点 +4；
    // 后半批补齐 addChildNodes/transform/addNodeAndBatchConnect 三构造点 +6）——13 行漂移至
    // 1051..1912（集合不变——域键缺省预填不改 measured 读者集）
    // Y1c T25：recoveryPending 字段两处插入（interface +4/初始值 +1）——13 行整体 +5 漂移（集合不变）
    // T25b 面 B：recoveryPending 扩 envelope 载体+draftMergeAnomalies/recoveryPanelOpen 字段两处插入
    //（interface +9/初始值 +3）+rebindCopiedMedia helper +31——13 行整体 +40 漂移（集合不变）
    // C3a-8 批：HEAD=a953e55a（C3a-7 收口）在 canvasStore:561 附近注释段净 +1 行未同步本表
    //（本卡零 web 改动——机械行号同步，集合不变；隔离复跑绿）
    'stores/canvasStore.ts': [1258, 1259, 1265, 1266, 1329, 1330, 1408, 1409, 1415, 1416, 1579, 2126, 2127],   // updateConfig 4411 根修 A：复制行 :1444 分流+注释净 +4 行——改动点之后 3 行机械漂移（集合不变）   // Y5 T8：hydration 字段注释 +1 行——13 行整体机械 +1 漂移（集合语义不变）   // Y4a T5 评审 round1：deleteNode 拒绝路径分层/deleteTransformNode deletedIds 消费净增行——13 行机械漂移（集合语义不变）   // Y2 D1t：rebindCopiedMedia 重写净 +6 行——13 行机械同步（集合语义不变）   // Y2 B3：五写点退役+splitImageNode/放置面改写——行号机械同步（集合语义不变）   // Y2 A5：±行漂移机械同步（集合语义不变——computeStoryboardCellsPatch 读侧单源化/clearStoryboard 旧档回退删净等增删行所致）   // Y2 D5t：localPreview 表字段/清面/建链 helper 净 +89 行——13 行整体机械漂移（集合语义不变）   // Y4a T8：cascadeDeleteVideoProject 函数删除（-11）/editorDirty 字段两处删除（-2）/onNodesChange 级联段删除（-2）——13 行整体 −16 机械漂移（集合不变）
    'pages/canvas/components/groups/GroupNode.tsx': [22, 23],   // Y2 B3：折叠卡 resolver 改写行漂移
    'utils/handleMenu.ts': [53, 54],  // Y1c T1：注释+import 插入 +4 漂移
    'pages/canvas/video-editor/export/product-node.ts': [18],  // Y1c T1：import 插入 +1 漂移；Y4a T8 re-key 注释 +2——→18（集合不变）
  },
  B: {
    // 屏幕空间 UI+RF internals（measured 权威禁进投影）=27 行：六 Toolbar 12 + ImageGen setCenter 2 +
    // Banner setCenter 2 + VideoGen 落位 1 + TextInput 盒镜像 2 + addOutput 6（B6-2 屏幕空间 +号/连线）+
    // RemoteCursors 2（Y0b-4 T12 selection 高亮层——presence 节点框 overlay 不进投影，width 第一档三档链）
    'pages/canvas/components/groups/GroupToolbar.tsx': [92, 93],   // gate-collab 六例红修复批：geo useMemo 帧来源双档注释+回退源 +9——83,84→92,93 行号机械同步（集合不变——T5b 根修「组帧回退源=renderNodes 派生帧」）
    'pages/canvas/components/nodes/AnnotationToolbar.tsx': [117, 118],
    'pages/canvas/components/nodes/EditToolbar.tsx': [301, 302],
    'pages/canvas/components/nodes/ImageNodeToolbar.tsx': [363, 364],
    'pages/canvas/components/nodes/TextNodeToolbar.tsx': [166, 171],
    'pages/canvas/components/nodes/TransformToolbar.tsx': [94, 95],
    'pages/canvas/components/nodes/ImageGenNode.tsx': [250, 251],   // Y2 B3：socket 回填退役+标注/裁剪改写行漂移 // Y1c T22：scheduleUploadFactPull import 删 -1（尺寸回写链删除）——205,206→204,205； Y0b-2 T6：旧手势 id 记忆 ref 两行删除+3（搬运=重审）；T7：import +3——160,161→163,164；Y0b-5 T6：unloadGuard import +1——→164,165；Y1a+Y1b T6③：toFlowaiUrl import +1——→165,166；Y1a T11：nodeStore 具名 import+collabApi import +2——→167,168；F2（裁定②③）：pending 预览层/op token 声明+confirmMediaOverwrite 模块函数 +31——→197,198；F2 评审 P1-1/P1-2：pendingRef/naturalSizeRef 声明+fit 单源抽取 +7——→204,205（集合不变）；F4c P0：scheduleUploadFactPull import +1——→205,206（集合不变）；T22 收口批 C-2：runtimeMediaIdOf import+读径注释 +5——→209,210（集合不变）；Y3 T7（受理结局批）：双 socket 订阅段删除+收场函数/基线 ref 净增 ——209,210→250,251（集合不变）
    'pages/canvas/components/CanvasReferenceSelectBanner.tsx': [32, 33],
    'pages/canvas/components/nodes/VideoGenNode.tsx': [415],   // Y2 B3：截帧建图改写行漂移   // Y1b T16：useMediaFact/pullMediaFactsForIds import+overlay +4——399→403；T19 登记收口：applyIntrinsicFit 换芯+facts natural 决策 effect +30——403→433（集合不变）；T22 收口批 C-2：runtimeMediaIdOf import+注释 +3——→436；Y1c T32：fileId legacy 兜底读径退役注释收窄 +1——→437；Y3 T5/T7（轮询单通道+订阅退役批）：taskSocket/ensureExecutionSocket 段+node:status 订阅段删除 ——432→415（集合不变）
    'pages/canvas/components/nodes/TextInputNode.tsx': [39, 40],   // Y5 T8：canEdit import +1——两行机械 +1 漂移（集合不变）   // Y2 A4：叶子会话化 ±行漂移机械同步（集合不变）   // Y4b T5：sanitizeRichTextHtml import 插入 +1 行号机械同步（集合不变）   // Y4b T11：批注浮标 import/状态 +4 行号机械同步（集合不变）
    'pages/canvas/components/groups/addOutput.ts': [80, 81, 138, 139, 199, 200],  // Y1c T1：import 插入 +1 漂移
    'pages/canvas/components/RemoteCursors.tsx': [26, 27],   // Y0b-4 T12 E38：selection 高亮层（overlay 屏幕空间）
  },
};

/** 扫描面自证非空+收集命中（file 相对路径:行号 → 行文本）。 */
function scanMeasuredHits(): Map<string, string> {
  const hits = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === 'test' || entry.name === '__tests__' || entry.name === 'node_modules') continue;
        walk(join(dir, entry.name));
        continue;
      }
      if (!/\.(ts|tsx)$/.test(entry.name) || /\.(test|spec)\./.test(entry.name)) continue;
      const full = join(dir, entry.name);
      const rel = full.slice(WEB_SRC.length + 1).split('\\').join('/');
      readFileSync(full, 'utf8').split('\n').forEach((raw, i) => {
        const t = raw.trim();
        if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return; // 注释行不入计数
        if (raw.includes('.measured')) hits.set(`${rel}:${i + 1}`, raw);
      });
    }
  };
  walk(WEB_SRC);
  return hits;
}

describe('B7-1 census：measured 读者集合相等断言（终裁 84——命中逐行≡分类表，新增即红）', () => {
  it('扫描面非空自证 + 命中集合 ≡ 三列分类表（45 行/16 文件=表推导：A 18+B 27）', () => {
    const hits = scanMeasuredHits();
    expect(hits.size).toBeGreaterThan(0);   // 扫描面非空自证（防路径漂移恒绿）
    const expected = new Set<string>();
    let expectedCount = 0;
    for (const cls of ['A', 'B'] as const) {
      for (const [file, lines] of Object.entries(CLASSIFICATION[cls])) {
        for (const ln of lines) { expected.add(`${file}:${ln}`); expectedCount += 1; }
      }
    }
    const unexpected = [...hits.keys()].filter((k) => !expected.has(k));
    const missing = [...expected].filter((k) => !hits.has(k));
    expect(
      { unexpected, missing, hitCount: hits.size, expectedCount },
      '新增 .measured 读者须同批入表（并判 A/B 类）；表内行被移动/删除须同批改表',
    ).toEqual({ unexpected: [], missing: [], hitCount: expectedCount, expectedCount });
  });

  it('A 形态断言（终裁 91）：每 A 类行含 ?? 链且链首=普通字段——首 `??` 先于首 `.measured`（抓 measured 优先）', () => {
    const hits = scanMeasuredHits();
    const violations: string[] = [];
    for (const [file, lines] of Object.entries(CLASSIFICATION.A)) {
      for (const ln of lines) {
        const line = hits.get(`${file}:${ln}`);
        if (line == null) continue;   // 缺行由集合相等断言报
        const q = line.indexOf('??');
        const m = line.indexOf('.measured');
        if (q < 0 || m < 0 || q > m) violations.push(`${file}:${ln}: ${line.trim()}`);
      }
    }
    expect(violations, `A 类行链首不得是 .measured（三档链 doc wh 第一档）：\n${violations.join('\n')}`).toEqual([]);
  });

  it('B 类直读豁免样板在表（internalNode.measured 直读不受链形约束——防实现者"补链"）', () => {
    const hits = scanMeasuredHits();
    // 样板行（终裁 91 点名）：B 类 internalNode.measured 直读合法——不得为过 A 形态断言而"补链"
    expect(hits.get('pages/canvas/components/nodes/TextNodeToolbar.tsx:171')?.trim())
      .toBe('const { width: nodeWidth, height: nodeHeight } = internalNode.measured;');
    expect(hits.get('pages/canvas/components/nodes/ImageNodeToolbar.tsx:363')?.trim())
      .toBe('const nodeWidth = internalNode?.measured?.width;');
  });
});
