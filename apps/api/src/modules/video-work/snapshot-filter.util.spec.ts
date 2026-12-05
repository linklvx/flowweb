import {
  buildFilteredSnapshot, WHITELIST, stripHtmlToText, ensureParentFirst, CLONE_WHITELIST, normalizeNodeRecord,
  type RawCanvasData, type FilterOptions,
} from './snapshot-filter.util';
import { VIDEO_WORK_NODE_TYPES } from '@flowweb/shared'; // 测试文件值导入（vitest 转译；tsconfig exclude **/*.spec.ts，永不进 dist）。生产源码值导入自 R1a 起合法（shared main→dist CJS 真构建+内联 check-shared-dist 门禁，见 admin.guard.ts:3-4 注释）——勿删本导入（:154-156/:269-271 键集锚定依赖，删了退回自指清单）
// B7-1 四兜底 census（repo 根发现——vitest cwd=apps/api 包根）
import { readFileSync, existsSync } from 'node:fs';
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

const rawNode = (id: string, type: string, data: Record<string, unknown>, extra: any = {}) =>
  ({ id, type, position: { x: 0, y: 0 }, data, ...extra });

describe('snapshot-filter 白名单（spec §4.6 表，键以 CanvasView nodeTypes 8 键为真值、shared VIDEO_WORK_NODE_TYPES 锚定——第八轮更正）', () => {
  // 两个口径（第八轮裁定，spec:228/D9）：快照【不】剥 videoEdit——保留节点、data 全剥（WHITELIST['videoEdit']=[]）；
  // 剥除是克隆独有差异。下方白名单用例走快照口径 base；剥除行为用例走克隆口径 cloneOpts。
  const base: FilterOptions = { dropTypes: [], dropIdPrefixes: [], resetStatusIdle: false, injectThumbnails: false };       // 快照口径（getProcessSnapshot 实参——批5-1 删信箱后不再剥 shadow-）
  const cloneOpts: FilterOptions = { dropTypes: ['videoEdit'], dropIdPrefixes: [], resetStatusIdle: false, injectThumbnails: false }; // 剥除口径——仅 dropTypes 维度与 clone 一致（clone 真实实参另传 resetStatusIdle:true；本组用例只测剥除行为，第十轮注）

  it('textInput：content HTML→纯文本、prompt={text}（Y1c T15 Y.Map 域读模型形态）取 .text 保留', () => {
    const input: RawCanvasData = {
      nodes: [rawNode('n1', 'textInput', { content: '<p>一只猫在窗台上</p>', prompt: { text: '副提示词' } })],
      edges: [],
    };
    const out = buildFilteredSnapshot(input, base);
    expect(out.nodes[0].data.content).toBe('一只猫在窗台上');
    expect(out.nodes[0].data.prompt).toBe('副提示词');   // prompt 分支 object→String(.text)——出口恒 string
  });

  it('imageGen：prompt.text 保留；html/fileId/mediaUrl/allImages/referenceImage/mediaName/generationBatchId/extConfig 全剥', () => {
    const input: RawCanvasData = {
      nodes: [rawNode('n1', 'imageGen', {
        prompt: { text: '一只猫', html: '<p>一只猫</p>', referencedImageIds: ['r1'] },
        style: 's', model: 'm', quality: 'q', ratio: '1:1', resolution: '2k', aspectRatio: 1,
        fileId: 'f1', mediaUrl: 'http://x', referenceImage: 'ri', mediaName: 'cat.png',
        allImages: [{ id: 'i1', url: 'http://y', name: 'a.png', status: 'success' }],
        generationBatchId: 'g1', extConfig: { model: 'm2', prompt: { text: 't', html: '<p>x</p>' } }, status: 'done',
      })],
      edges: [],
    };
    const out = buildFilteredSnapshot(input, base);
    const d = out.nodes[0].data;
    expect(d.prompt).toBe('一只猫');           // PromptValue → .text 字符串化
    expect(d.style).toBe('s'); expect(d.model).toBe('m'); expect(d.aspectRatio).toBe(1); // aiTool 是 imageExtGen 根级专属（nodeStore.ts:126），不在 imageGen 白名单（C2 Task 5.1 第五轮）
    const keys = Object.keys(d);
    for (const banned of ['html', 'fileId', 'mediaUrl', 'allImages', 'referenceImage', 'mediaName', 'generationBatchId', 'extConfig', 'referencedImageIds', 'status']) {
      expect(keys).not.toContain(banned);
    }
  });

  it('imageExtGen：aiTool/aspectRatio 保留（根级专属）；extConfig 整体剥离、style/prompt 不外显（第五轮 C2 独立用例——第八轮回写正文）', () => {
    const input: RawCanvasData = {
      nodes: [rawNode('n1', 'imageExtGen', {
        aiTool: 'grid_25', aspectRatio: 1, style: 's',
        extConfig: { model: 'm2', prompt: { text: 't', html: '<x>' } },
      })],
      edges: [],
    };
    const out = buildFilteredSnapshot(input, base);
    const d = out.nodes[0].data;
    expect(d.aiTool).toBe('grid_25');
    expect(d.aspectRatio).toBe(1);
    expect(Object.keys(d).sort()).toEqual(['aiTool', 'aspectRatio']); // 无 extConfig 无 html 无 style 无 prompt（ext 节点提示词在 extConfig 内随整体剥离）
  });

  it('videoGen：label/model/ratio/prompt.text/trim 保留；origin/sourceNodeId/fileId 剥离（Y4a T8 re-key——旧键 videoProjectId 亦被白名单外剥离不回流）', () => {
    const input: RawCanvasData = {
      nodes: [rawNode('n1', 'videoGen', { origin: 'video-edit', sourceNodeId: 'edit-1', videoProjectId: 'vp-legacy', fileId: 'f1', label: '末班地铁 · 导出 1', model: 'video-01', ratio: '16:9', prompt: { text: 'p', html: 'h' }, trimStart: 0, trimEnd: 5, status: 'done' })],
      edges: [],
    };
    const out = buildFilteredSnapshot(input, base);
    const d = out.nodes[0].data;
    expect(d.label).toBe('末班地铁 · 导出 1');
    expect(d.origin).toBeUndefined(); expect(d.sourceNodeId).toBeUndefined(); expect(d.videoProjectId).toBeUndefined(); expect(d.fileId).toBeUndefined();
  });

  // updateConfig 4411 根修 K：三键入白名单的第三份实物面（公开快照/克隆同表展开）
  it('videoGen：resolution/duration/audio 过滤后仍在（K 三键白名单——audio:false 假值不被丢）', () => {
    const input: RawCanvasData = {
      nodes: [rawNode('n1', 'videoGen', { model: 'video-01', resolution: '4K', duration: 10, audio: false })],
      edges: [],
    };
    const out = buildFilteredSnapshot(input, base);
    expect(out.nodes[0].data.resolution).toBe('4K');
    expect(out.nodes[0].data.duration).toBe(10);
    expect(out.nodes[0].data.audio).toBe(false);
    expect('audio' in out.nodes[0].data).toBe(true);   // 假值键经 `field in data` 拷贝不丢失
  });

  it('audioGen：model/prompt 保留（类型键是 audioGen 非 audio；Y1c T15 content→prompt 同卡迁）', () => {
    const input: RawCanvasData = { nodes: [rawNode('n1', 'audioGen', { model: 'tts', prompt: '旁白文字', fileId: 'f', status: 'done' })], edges: [] };
    const out = buildFilteredSnapshot(input, base);
    expect(out.nodes[0].data.prompt).toBe('旁白文字');
    expect(out.nodes[0].data.fileId).toBeUndefined();
  });

  it('multiImageGen：prompt（string）/label 保留；images/generationBatchId/nodeStatus 剥离', () => {
    const input: RawCanvasData = { nodes: [rawNode('n1', 'multiImageGen', { prompt: '分镜提示', label: 'L', images: [{ url: 'u' }], generationBatchId: 'g', nodeStatus: 'done', mainImageIndex: 0, expanded: false })], edges: [] };
    const out = buildFilteredSnapshot(input, base);
    expect(out.nodes[0].data.prompt).toBe('分镜提示');
    expect(out.nodes[0].data.images).toBeUndefined();
  });

  it('group（O0c-1 派生输入完备）：groupType/name/storyboard/collapsed 保留——否则 O0c-2 deriveRenderCanvas 派生退化 auto；nameCustom/color 仍剥；T17（Z17）cells 派生键剥（快照源 doc 无 cells——格位=子 slot）', () => {
    const input: RawCanvasData = { nodes: [rawNode('n1', 'group', {
      groupType: 'storyboard', cells: ['ghost-id', null], name: '分镜1', collapsed: true,
      storyboard: { aspectRatio: '16:9', gridRows: 2, gridCols: 2, showIndex: true, stitchResolution: '2K' },
      nameCustom: true, color: 'red',
    })], edges: [] };
    const out = buildFilteredSnapshot(input, base);
    const d = out.nodes[0].data;
    expect(d.groupType).toBe('storyboard');
    expect(d.cells).toBeUndefined();   // T17：cells 派生不落 doc——白名单键删（格位=子 slot 白名单携带）
    expect(d.name).toBe('分镜1');
    expect(d.storyboard).toEqual({ aspectRatio: '16:9', gridRows: 2, gridCols: 2, showIndex: true, stitchResolution: '2K' });
    expect(d.collapsed).toBe(true);
    expect(d.nameCustom).toBeUndefined();
    expect(d.color).toBeUndefined();
  });

  it('T17 P1-3：imageGen/imageExtGen 分镜子 slot 保留（丢 slot ⇒ 宫格退化 id 序）', () => {
    const input: RawCanvasData = { nodes: [
      rawNode('g1', 'group', { groupType: 'storyboard', storyboard: { aspectRatio: '16:9', gridRows: 1, gridCols: 2, showIndex: false, stitchResolution: '2K' } }),
      rawNode('c1', 'imageGen', { prompt: 'p', slot: 0 }),
      rawNode('c2', 'imageExtGen', { aspectRatio: 1.5, slot: 1 }),
    ], edges: [] };
    const out = buildFilteredSnapshot(input, base);
    expect((out.nodes.find(n => n.id === 'c1')!.data as any).slot).toBe(0);
    expect((out.nodes.find(n => n.id === 'c2')!.data as any).slot).toBe(1);
  });

  it('剪枝（Task 21 v4 域改 T17）：过滤剥除节点照剥——cells 槽位清理段随键死代码删（格位=子 slot：节点被剥即格位随节点消失）；__ephemeral 标记节点存活（批5 评审 L1：写入方已删，标记不再是过滤判据）', () => {
    const input: RawCanvasData = {
      nodes: [
        rawNode('g1', 'group', { groupType: 'storyboard', cells: ['c1', 'edit1', 'shadow-x', 'eph', 'ghost', null], name: '分镜' }),
        rawNode('c1', 'videoGen', { model: 'm' }),
        rawNode('edit1', 'videoEdit', { timeline: [] }),
        rawNode('shadow-x', 'imageGen', {}),
        rawNode('eph', 'videoGen', { model: 'm', __ephemeral: true }),
      ],
      edges: [],
    };
    const out = buildFilteredSnapshot(input, { ...cloneOpts, dropIdPrefixes: ['shadow-'] });
    const ids = out.nodes.map(n => n.id);
    expect(ids).not.toContain('edit1');      // dropTypes 剥除
    expect(ids).not.toContain('shadow-x');   // dropIdPrefixes 剥除
    expect(ids).toContain('eph');            // __ephemeral 存活（批5-1 语义维持）
    expect(ids).toContain('c1');
    // T17：snapshot 表 group 无 cells 键——零槽位清理面（死代码删除断言）
    expect((out.nodes.find(n => n.id === 'g1')!.data as any).cells).toBeUndefined();
  });

  it('dropIdPrefixes 机制：前缀节点及相连边剥除；__ephemeral 标记节点（无前缀）不再剥除（批5 评审 L1：死判据清除——写入方批5 已删）——util 能力单测（批5-1 删信箱后生产口径不传前缀）', () => {
    const input: RawCanvasData = {
      nodes: [
        rawNode('n1', 'videoGen', { model: 'm' }),
        rawNode('n2', 'videoEdit', { timeline: [1] }),
        rawNode('shadow-tmp', 'imageGen', { prompt: { text: 'x', html: 'y' } }),
        rawNode('n3', 'videoGen', { model: 'm', __ephemeral: true }), // 无 shadow- 前缀、带标记——L1 后不剥（data.__ephemeral 仍被白名单剥）
      ],
      edges: [
        { id: 'e1', source: 'n1', target: 'n2' },
        { id: 'e2', source: 'n1', target: 'shadow-tmp' },
        { id: 'e3', source: 'n1', target: 'n3' },
      ],
    };
    const out = buildFilteredSnapshot(input, { ...cloneOpts, dropIdPrefixes: ['shadow-'] });
    expect(out.nodes.map(n => n.id)).toEqual(['n1', 'n3']);
    expect(out.edges).toEqual([{ id: 'e3', source: 'n1', target: 'n3' }]);
  });

  it('快照口径：videoEdit 节点保留、data 全剥为 {}、连线保留（spec:228"仅结构字段→全部 data"——剥除仅是克隆差异 D9，第八轮裁定）', () => {
    const input: RawCanvasData = {
      nodes: [rawNode('n1', 'videoGen', { model: 'm' }), rawNode('n2', 'videoEdit', { timeline: [1], draft: '内部时间轴' })],
      edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
    };
    const out = buildFilteredSnapshot(input, base);
    const edit = out.nodes.find(n => n.id === 'n2')!;
    expect(edit).toBeTruthy();          // 节点保留（前端 TYPE_LABEL 有"视频剪辑"）
    expect(edit.data).toEqual({});      // data 全剥
    expect(out.edges).toHaveLength(1);  // 连线保留
  });

  it('剥离范围收口（第七轮；Y1c T15 更正键面）：audioGen.prompt 是纯文本旁白——含尖括号的正常文本原样保留；PromptValue.text 不做二次 strip', () => {
    const input: RawCanvasData = {
      nodes: [
        rawNode('a1', 'audioGen', { model: 'tts', prompt: '若 3 < 5 且 6 > 4 则对', fileId: 'f', status: 'done' }),
        rawNode('i1', 'imageGen', { prompt: { text: '数量 2 < 10 的猫', html: '<p>x</p>' }, style: 's' }),
      ],
      edges: [],
    };
    const out = buildFilteredSnapshot(input, base);
    expect(out.nodes[0].data.prompt).toBe('若 3 < 5 且 6 > 4 则对'); // 不剥——audioGen prompt 非 HTML（Y1c T15 迁键后 strip 面仅 textInput.content）
    expect(out.nodes[1].data.prompt).toBe('数量 2 < 10 的猫');        // .text 原文，不再 strip
  });

  it('injectThumbnails: true 时保留注入的 thumbnailUrl 且剥 fileId', () => {
    const input: RawCanvasData = { nodes: [rawNode('n1', 'imageGen', { prompt: { text: 'a' }, fileId: 'f1', thumbnailUrl: 'http://x/ok.webp' })], edges: [] };
    const out = buildFilteredSnapshot(input, { ...base, injectThumbnails: true });
    expect(out.nodes[0].data.thumbnailUrl).toBe('http://x/ok.webp'); // 注入字段在白名单外但 injectThumbnails 分支放行（util :92-94）
    expect(out.nodes[0].data).not.toHaveProperty('fileId');
  });

  it('未知类型默认全剥 data（仅结构字段）', () => {
    const input: RawCanvasData = { nodes: [rawNode('n1', 'futureType', { secret: 'x', nice: 'y' })], edges: [] };
    const out = buildFilteredSnapshot(input, base);
    expect(out.nodes[0].data).toEqual({});
  });

  it('nodeTypes 注册表全覆盖：WHITELIST keys ⊇ VIDEO_WORK_NODE_TYPES（shared 锚定，第八轮裁定——替代本文件硬编码清单的自指断言；配套 web 侧锚定见 Task 9.3）', () => {
    for (const t of VIDEO_WORK_NODE_TYPES) expect(Object.keys(WHITELIST)).toContain(t);
  });

  // 第十二轮 T1/补强：两处"因缺陷而生"的防御分支此前零用例（违反本 plan TDD 铁律）——readCanvas 的
  // position/data 均为 ?.toJSON()（collab-document.service.ts:70-71）可为 undefined、互指 parentId 会爆栈，
  // 都是 readCanvas 真实可达形态。顺带消费 import 的 ensureParentFirst/stripHtmlToText（原未用导入）。
  it('ensureParentFirst 互指 parentId（A↔B）不死循环不爆栈，两节点均保留（visiting 环守卫——C2-B7）', () => {
    const a = rawNode('a', 'group', { groupType: 'normal' }, { parentId: 'b' });
    const b = rawNode('b', 'group', { groupType: 'normal' }, { parentId: 'a' });
    const out = ensureParentFirst([a, b]);
    expect(out.map(n => n.id).sort()).toEqual(['a', 'b']);
    // 第十三轮补：钉 visiting 提前返回的输出序——visit(a) 先递归父 b、b 先 emit（父先子后），out=[b,a]
    expect(out.map(n => n.id)).toEqual(['b', 'a']);
  });

  it('节点缺 data/position（readCanvas 两个 ?.toJSON() 可为 undefined）→ 兜底不抛、输出空 data 与原点', () => {
    const out = buildFilteredSnapshot({ nodes: [{ id: 'n1', type: 'imageGen' } as any], edges: [] }, base);
    expect(out.nodes[0].data).toEqual({});
    expect(out.nodes[0].position).toEqual({ x: 0, y: 0 });
  });

  // 第十三轮补：width/height 归一（TDD 缺口——第十一轮加了实现 ?? undefined 但无用例，违反本 plan TDD 铁律）
  it('width/height 为 null（readCanvas 的 m.get(...) ?? null，collab-document.service.ts:68-69）→ 归一为 undefined', () => {
    const out = buildFilteredSnapshot({ nodes: [{ id: 'n1', type: 'imageGen', width: null, height: null } as any], edges: [] }, base);
    expect(out.nodes[0].width).toBeUndefined();
    expect(out.nodes[0].height).toBeUndefined();
  });

  it('stripHtmlToText 剥标签并解码基础实体（同实体多次亦被 /g 全替换）', () => {
    // 夹具含两个 &nbsp;（第十三轮修：原夹具仅一个，期望串 "猫 & <狗>" 的 & 与 < 之间空格无处可来——必红）
    expect(stripHtmlToText('<p>猫&nbsp;&amp;&nbsp;&lt;狗&gt;</p>')).toBe('猫 & <狗>');
  });

  // Step 4 追加：ensureParentFirst（spec §4.6 排序）——plan 写"spec 文件追加"，代码引用上方 base 常量，
  // 文件级追加是 TS2304（describe 块级作用域），故置于本 describe 内、代码逐字不变
  describe('ensureParentFirst（spec §4.6 排序）', () => {
    it('子先父后的输入 → 输出父在前（index(parent) < index(child)）', () => {
      const child = rawNode('c1', 'videoGen', {}, { parentId: 'g1' });
      const parent = rawNode('g1', 'group', { groupType: 'normal', cells: ['c1'] });
      const out = buildFilteredSnapshot({ nodes: [child, parent], edges: [] }, base);
      expect(out.nodes.findIndex(n => n.id === 'g1')).toBeLessThan(out.nodes.findIndex(n => n.id === 'c1'));
    });
    it('悬空 parentId 不死循环不报错', () => {
      const out = buildFilteredSnapshot({ nodes: [rawNode('c1', 'videoGen', {}, { parentId: 'ghost' })], edges: [] }, base);
      expect(out.nodes).toHaveLength(1);
    });
  });

  // Step 5 追加：危险夹具用例（XSS 红线终验）
  it('危险夹具：content 嵌 <img onerror> → 输出纯文本无标签残留', () => {
    const input: RawCanvasData = { nodes: [rawNode('n1', 'textInput', { content: '<p>ok</p><img src=x onerror=alert(1)>' })], edges: [] };
    const out = buildFilteredSnapshot(input, base);
    expect(out.nodes[0].data.content).not.toContain('<');
    expect(out.nodes[0].data.content).toBe('ok');
  });

  it('实体编码变体：tiptap 常规存储形态 &lt;img...&gt; 单次解码重生标签形文本（安全性依赖 React 文本节点渲染，非无标签输出）', () => {
    const out = stripHtmlToText('<p>a</p>&lt;img src=x&gt;');
    expect(out).toBe('a<img src=x>'); // 钉实际行为：剥标签（&lt;/&gt; 不匹配标签正则）→ 实体解码在后，单次解码即得标签形字符串
  });

  it('styleId/styleName 进入 imageGen/imageExtGen/videoGen 白名单且快照保留（field 级，spec §7.3——现有断言只做 type 级，漏字段全绿）', () => {
    for (const t of ['imageGen', 'imageExtGen', 'videoGen'] as const) {
      expect(WHITELIST[t]).toContain('styleId');
      expect(WHITELIST[t]).toContain('styleName');
    }
    for (const t of ['imageGen', 'imageExtGen', 'videoGen'] as const) {
      const out = buildFilteredSnapshot(
        { nodes: [rawNode('n1', t, { styleId: 'st1', styleName: '胶片' })], edges: [] },
        base,
      );
      expect(out.nodes[0].data.styleId).toBe('st1');
      expect(out.nodes[0].data.styleName).toBe('胶片');
    }
  });

  // ↓↓↓ 以下追加进既有外层 describe 内部 ↓↓↓

  it("clone 表 group 保留全部 6 键（R0a——manuallyResized 随 O0b-5 摘键、savedSize 随 O0c-3 全链删、cells 随 T18 顺修② 摘键〔Z17'' 派生不落 doc——no-op 死键〕）", () => {
    const input: RawCanvasData = {
      nodes: [rawNode('g1', 'group', {
        groupType: 'storyboard', cells: ['n1', null], name: '分镜',
        storyboard: { aspectRatio: '16:9', gridRows: 2, gridCols: 2, showIndex: true, stitchResolution: '2K' },
        collapsed: false,
        nameCustom: true, color: 'red',
      })],
      edges: [],
    };
    const out = buildFilteredSnapshot(input, {
      dropTypes: ['videoEdit'], dropIdPrefixes: [], resetStatusIdle: true, injectThumbnails: false, // clone 真实实参（批5-1 后不传前缀）
      whitelist: CLONE_WHITELIST,
    });
    expect(Object.keys(out.nodes[0].data).sort()).toEqual(
      ['collapsed', 'color', 'groupType', 'name', 'nameCustom', 'storyboard'].sort(),   // cells 剥（T18）
    );
  });

  it('不传 whitelist 维持 snapshot 表（group 5 键——O0c-1 派生输入完备：storyboard/collapsed 入表；nameCustom/color 仍剥）', () => {
    const input: RawCanvasData = {
      nodes: [rawNode('g1', 'group', {
        groupType: 'storyboard', cells: ['n1'], name: '分镜',
        storyboard: { aspectRatio: '16:9' }, collapsed: true, nameCustom: true, color: 'red',
      })],
      edges: [],
    };
    const out = buildFilteredSnapshot(input, base);
    // T17：cells 出 snapshot 表（派生键——doc 恒无；格位=子 slot）
    expect(Object.keys(out.nodes[0].data).sort()).toEqual(['collapsed', 'groupType', 'name', 'storyboard']);
  });

  it('CLONE_WHITELIST.group 与 shared GROUP_NODE_DATA_KEYS parity（防 R1a 切值导入漏项）', async () => {
    const { GROUP_NODE_DATA_KEYS } = await import('@flowweb/shared');
    expect([...CLONE_WHITELIST.group].sort()).toEqual([...GROUP_NODE_DATA_KEYS].sort());
  });

  it('CLONE_WHITELIST 覆盖全部节点类型（WHITELIST 侧既有 :154-156 已锚定——本条只补 clone 侧对称半边）', () => {
    for (const t of VIDEO_WORK_NODE_TYPES) expect(Object.keys(CLONE_WHITELIST)).toContain(t);
  });

  it('normalizeNodeRecord：parentId/width/height null → undefined（JSON.stringify 键消失）', () => {
    const out = normalizeNodeRecord({ id: 'n1', type: 'group', position: { x: 1, y: 2 }, data: {}, parentId: null, width: null, height: null } as any);
    expect(JSON.parse(JSON.stringify(out)).parentId).toBeUndefined();
    expect(JSON.parse(JSON.stringify(out)).width).toBeUndefined();
  });

  it('normalizeNodeRecord：有值全保留；position undefined → {x:0,y:0}；data undefined → {}', () => {
    const out = normalizeNodeRecord({ id: 'g1', type: 'group', position: { x: 0, y: 0 }, data: { groupType: 'normal' }, width: 320, height: 180 });
    expect(out.width).toBe(320);
    expect(out.parentId).toBeUndefined();
    const out2 = normalizeNodeRecord({ id: 'n1', type: 'textInput', data: undefined, position: undefined } as any);
    expect(out2.position).toEqual({ x: 0, y: 0 });
    expect(out2.data).toEqual({});
  });

  // ── B7-1（Spec B）：四兜底 census（终裁 54③——C0-3 四兜底表核对）──
  // 四项：①normalizeCanvasRecord[nodeEnvelope]（O0a-1 删✓）②snapshot-filter normalizeNodeRecord
  // （**登记偏差**——见下）③readDocCanvas[collab-document.service]（O0a-2 收编删✓——api 侧同款
  // 断言=doc-shape-single-source.guard.spec）④template.service:286（随 M0 删✓）。
  // ②偏差理由（B7-1 对账，2026-10-03）：O0c-2 起 /process 载荷=作者态记录（auto 组 doc 无
  // position），web 端 deriveRenderCanvas（第 4 渲染面）单点派生——payload 归一行为 JSON 序列化
  // 边界兜底（SnapshotNode.position 必填类型）；克隆链 doc 面由 create 内 stripAuthorState 剥键
  // 回作者态（帧键不泄漏）。"空 auto 组公开页 {0,0}"=O0c-2 已登记记录契约固有极限（§5 台账候选
  // =buildFilteredSnapshot 丢弃空组）——删除本兜底须连同 SnapshotNode.position 可选化+公开页
  // 渲染面改造，非 B7-1 辖域。census 钉其辖域收敛：兜底恰 1 处（normalizeNodeRecord 内）+doc 面
  // 剥键保护接线在场。
  describe('B7-1 四兜底 census（终裁 54③）', () => {
    const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf8');
    // 注：literal 扫描不做全仓——cs 构造默认 {0,0}（三层表第三层：hydrate/结构默认/determine 帧
    // 兜底）在 web/shared 是合法写，与本 census 的"api 读侧/记录归一侧兜底"分属两域。辖域=四兜底
    // 表点名的四个文件。
    it('①nodeEnvelope.normalizeCanvasRecord 无 position 兜底（O0a-1 删）+④template.service 无 position 兜底（M0 删）', () => {
      expect(read('packages/shared/src/canvas/nodeEnvelope.ts')).not.toContain('?? { x: 0, y: 0 }');
      expect(read('apps/api/src/modules/template/template.service.ts')).not.toContain('?? { x: 0, y: 0 }');
    });

    it('②snapshot-filter position 兜底辖域收敛：本文件恰 1 处（normalizeNodeRecord 内）+③readDocCanvas 符号零命中', () => {
      const src = read('apps/api/src/modules/video-work/snapshot-filter.util.ts');
      expect(src.split('?? { x: 0, y: 0 }').length - 1,
        'position 兜底唯一合法落点=normalizeNodeRecord（JSON 序列化边界——登记偏差见上）；出现第二处即红')
        .toBe(1);
      // ③readDocCanvas/writeNodeToYMap 符号级不存在（O0a-2 收编——同款主断言在 doc-shape-single-source.guard.spec）
      expect(read('apps/api/src/modules/collab/collab-document.service.ts')).not.toContain('readDocCanvas');
    });
  });
});
