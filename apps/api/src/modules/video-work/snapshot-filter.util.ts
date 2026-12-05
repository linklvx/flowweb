/** 快照/克隆共用白名单纯函数（spec §4.6/§4.7，D9）。
 *  type 键真值来源 = CanvasView.tsx:42-51 的 nodeTypes 注册表（8 键，含 videoEdit/group——
 *  nodeStore NODE_TYPES 只有 6 键不是全集；API 无法 import web 源码，静态照抄；
 *  全覆盖测试是唯一防线——新增节点类型时必须同步本表）。
 *  isTextNode 用 'text' 判断是既有不一致，勿参照。
 *
 *  Y1c T19（plan v1.7 卡）：读者改道——输入面=CanvasReadModel（doc-codec 唯一共享读类型；
 *  edges source/target 可选〔DocEdgeRecord 同形〕）；**公开快照出口=toPublicSnapshot**（芯=shared
 *  doc-codec.toPublicReadModel sanitize——RichTextValue 只余 text，红线 1：html/json 永不出公开面）
 *  +公开 wire 形状收口（content/prompt 恒 string——web ProcessSnapshot.tsx 消费契约）；
 *  克隆路径 buildFilteredSnapshot 维持域容器全保真（用户画布副本——fillDoc materialize.json 回灌面）。 */

import { GROUP_NODE_DATA_KEYS, toPublicReadModel, type CanvasReadModel } from '@flowweb/shared';

export interface RawNode {
  id: string;
  type: string;
  position?: { x: number; y: number };   // Y1c T19：可选对齐读模型真源（CanvasReadModelNode——normalizeNodeRecord 兜 {0,0}）
  width?: number;
  height?: number;
  parentId?: string | null;
  data: Record<string, unknown>;
}
/** Y1c T19：边形状对齐读模型真源（CanvasReadModelEdge——source/target 可选；fillDoc 写侧 `?? ''` 兜底）。 */
export interface RawEdge { id: string; source?: string; target?: string }
export interface RawCanvasData { nodes: RawNode[]; edges: RawEdge[] }

export interface FilterOptions {
  dropTypes: string[];        // 克隆传 ['videoEdit']；快照传 []（videoEdit 保留节点、data 全剥——spec:228/D9，第八轮裁定）
  dropIdPrefixes: string[];
  resetStatusIdle: boolean;   // 克隆 true（防"已完成却无产物"）
  injectThumbnails: boolean;  // 快照 true（由调用方在过滤前注入 data.thumbnailUrl，见 Task 5.2）
  whitelist?: Record<string, string[]>;  // 不传=WHITELIST（快照端）；clone 端传 CLONE_WHITELIST（R0a 分表）
}

export type FilteredNode = RawNode;
export interface FilteredEdge { id: string; source?: string; target?: string }

/** data 白名单表（C2 Task 5.1 第五轮定稿——按 nodeStore.ts:101-127 注释分组的字段实际分布）：
 *  aspectRatio 根级通用（两类都有）；aiTool 仅 imageExtGen 根级；style/model/quality/ratio/prompt
 *  仅 imageGen 根级（ext 节点的这些值在 extConfig 内、随整体剥离）；**resolution 不再仅 imageGen**——
 *  videoGen 亦根级（updateConfig 4411 根修 K 三键之一；勿按旧注从视频白名单回删清晰度）；
 *  duration/audio 仅 videoGen 根级；styleId/styleName 三类 gen 根级
 *  （风格库选中，spec §7.3）。缺失字段由 applyWhitelist 的
 *  `field in node.data` 检查 no-op——与 spec §4.6 合并行语义等价。 */
export const WHITELIST: Record<string, string[]> = {
  textInput: ['content', 'prompt'],                                  // content=HTML→纯文本；prompt={text}（Y1c T15 Y.Map 域——下方 prompt 分支取 .text）
  // T17 P1-3：slot=分镜格位真源（快照丢 slot ⇒ 宫格退化 id 序）——imageGen/imageExtGen 皆可入格
  //（dropImageIntoStoryboard 两型受纳）
  imageGen: ['prompt', 'style', 'model', 'quality', 'ratio', 'resolution', 'aspectRatio', 'styleId', 'styleName', 'slot'],
  imageExtGen: ['prompt', 'aspectRatio', 'aiTool', 'styleId', 'styleName', 'slot'],          // prompt 通常在 extConfig 内随整体剥离——保留为 no-op 兜底
  // updateConfig 4411 根修 K：resolution/duration/audio 入表（帧正例+census 之外的第三份 K 实物=落盘锁）
  videoGen: ['model', 'ratio', 'resolution', 'duration', 'audio', 'prompt', 'trimStart', 'trimEnd', 'label', 'styleId', 'styleName'],
  audioGen: ['model', 'prompt'],   // Y1c T15：content:string 同卡迁 prompt（Y.Text 域——读模型=string 原样）
  multiImageGen: ['prompt', 'label'],
  videoEdit: [],   // 仅结构字段
  // O0c-1 派生输入完备：group 补 storyboard/collapsed——缺任一，web deriveRenderCanvas（O0c-2）组模式判定
  // 退化 auto（frameMode oracle 只认 data.groupType/storedFrame 三键）。
  // nameCustom/color 仍剥（R2c 前向键，公开渲染不消费）。T17（Z17''）：cells 派生不落 doc——
  // 快照源 doc 无 cells，白名单键删（格位=子 slot 白名单携带）。
  group: ['groupType', 'name', 'storyboard', 'collapsed'],
};

/** clone 端白名单（spec F21/R0a）：与 snapshot 表唯一差异是 group 7 键（真源=@flowweb/shared GROUP_NODE_DATA_KEYS 值导入，R1a 起合法；O0b-5 manuallyResized 摘键 9→8、O0c-3 savedSize 摘键 8→7）。
 *  R0b 公开模板过滤复用本表（媒体引用剥离政策：克隆与公开模板同款——spec v10 裁决 2）。
 *  group 展开拷贝防共享数组被原地 mutate；浅拷贝共享其余数组——只读，勿原地改。 */
export const CLONE_WHITELIST: Record<string, string[]> = {
  ...WHITELIST,
  group: [...GROUP_NODE_DATA_KEYS],
};

/** 信封边界归一单入口（R0b 模板导出/applyWhitelist 尾部共用，R1a 收编 shared nodeEnvelope）：
 *  parentId/width/height null→undefined（JSON.stringify 键消失）；position/data undefined/null→兜底（?? 双吃）。
 *  注意 cells 的 null 是"空宫格占位"必须保留——本函数只碰信封键，不碰 data 内部。
 *  R1a 分家登记：shared normalizeCanvasRecord 是写侧真删键语义（Object.keys 形态不同）——
 *  本函数保留 API JSON 序列化边界（??undefined 在 stringify 后键消失，与真删键等价）。 */
export function normalizeNodeRecord(n: RawNode): RawNode {
  return {
    ...n,
    parentId: n.parentId ?? undefined,
    width: n.width ?? undefined,
    height: n.height ?? undefined,
    position: n.position ?? { x: 0, y: 0 },
    data: n.data ?? {},
  };
}

/** HTML → 纯文本（红线 2 的服务端半边）：剥全部标签，解码基础实体。
 *  已知边界（第十三轮登记，勿修）：顺序替换存在二次解码——源码字面 `&amp;lt;`（用户想显示 "&lt;"）
 *  先解出 & 得 "&lt;"、随即被 &lt; 规则命中变 "<"，仅显示层差异；输出走 JSON → React 文本节点渲染，
 *  无 HTML 解析、不构成 XSS 面。改一次性回调解码反而破坏 &amp; 正常语义，得不偿失。
 *  单次解码 `&lt;tag&gt;`（tiptap 对字面尖括号文本的常规存储形态）同样重生标签形文本——安全性同依赖
 *  React 文本节点渲染（JSON 输出路径），勿在其他 HTML 渲染上下文复用本函数输出。 */
export function stripHtmlToText(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .trim();
}

export function ensureParentFirst(nodes: RawNode[]): RawNode[] {
  // 依赖序输出（spec §4.6：RF v12 要求父先子后；"先有子后建组"的 Y.Map 插入序不保证）
  const byId = new Map(nodes.map(n => [n.id, n]));
  const emitted = new Set<string>();
  const visiting = new Set<string>();  // 环守卫：A↔B 互指命中即跳过（nodeOrder.ts:4,11,15 仓内同款先例，"不抛栈溢出"）
  const out: RawNode[] = [];
  const visit = (n: RawNode) => {
    if (emitted.has(n.id) || visiting.has(n.id)) return;  // visiting 命中=环，跳过不爆栈
    visiting.add(n.id);
    const p = n.parentId ? byId.get(n.parentId) : undefined;
    if (p) visit(p);                                       // 悬空 parentId：byId 未命中 → 安全跳过
    emitted.add(n.id); out.push(n);
    visiting.delete(n.id);
  };
  for (const n of nodes) visit(n);
  return out;
}

function applyWhitelist(node: RawNode, opts: FilterOptions): FilteredNode {
  const table = opts.whitelist ?? WHITELIST; // R0a 分表：不传=快照表，clone 端传 CLONE_WHITELIST
  const allowed = table[node.type] ?? []; // 未知类型默认全剥
  // 第十一轮：readCanvas 的 data 可为 undefined（collab-document.service.ts:71 ?.toJSON()，节点无 data map 时），
  // `field in undefined` 是 TypeError → /process 500——与 position 兜底（下行）同款归一
  const src: Record<string, unknown> = node.data ?? {};
  const data: Record<string, unknown> = {};
  for (const field of allowed) {
    if (!(field in src)) continue;
    const v = src[field];
    if (field === 'content' && node.type === 'textInput' && typeof v === 'string') {
      data.content = stripHtmlToText(v);           // 旧 string 载体（HTML 语义）→ 纯文本；T16 后 content=XmlFragment ⇒ 读模型 RichTextValue 走 else 全保真（json 回灌面）
    } else if (field === 'prompt') {
      data.prompt = (v && typeof v === 'object' && Array.isArray((v as any).json))
        ? v                                        // RichTextValue 全保真（Y1c T19——克隆域容器回灌面 materialize.json；公开面走 toPublicSnapshot 不经此分支）
        : (v && typeof v === 'object')
          ? String((v as any).text ?? '')          // 旧 PromptValue → 只取 .text 原文（红线 1：永不返回 .html；.text 本身是纯文本，勿再 strip——防正常尖括号文本被吃）
          : v;                                     // audioGen/multiImageGen 的 string prompt（Y.Text 域——读模型=string）
    } else {
      data[field] = v;
    }
  }
  if (opts.injectThumbnails && typeof src.thumbnailUrl === 'string') {
    data.thumbnailUrl = src.thumbnailUrl;   // Task 5.2 注入字段（快照侧）
  }
  // 克隆：白名单外强制重置（§4.7）——multiImageGen 的态字段是 nodeStatus（nodeStore.ts:158 必填），
  // 且限定到声明了态字段的类型（给 textInput/group 塞 status 是无害噪音，勿加）
  if (opts.resetStatusIdle) {
    if (node.type === 'multiImageGen') data.nodeStatus = 'idle';
    else if (['imageGen', 'imageExtGen', 'videoGen', 'audioGen'].includes(node.type)) data.status = 'idle';
  }
  // position 兜底：readCanvas 的 position 可 undefined（collab-document.service.ts:70 ?.toJSON()），shared SnapshotNode.position 必填；
  // width/height 归一：readCanvas 是 m.get('width') ?? null（:68-69）→ 实际 number|null，而 RawNode/shared 声明 number|undefined——
  // 在边界把 null 折成 undefined（第十二轮：类型不撒谎，下游 RF 拿到一致的 undefined=未测量）
  return normalizeNodeRecord({ ...node, data });
}

export function buildFilteredSnapshot(raw: RawCanvasData | CanvasReadModel, opts: FilterOptions): { nodes: FilteredNode[]; edges: FilteredEdge[] } {
  const dropped = new Set<string>();
  const kept = raw.nodes.filter(n => {
    if (opts.dropTypes.includes(n.type)) { dropped.add(n.id); return false; }
    if (opts.dropIdPrefixes.some(p => n.id.startsWith(p))) { dropped.add(n.id); return false; }
    return true;
  });
  const edges = raw.edges
    .filter(e => !(e.source != null && dropped.has(e.source)) && !(e.target != null && dropped.has(e.target)))
    .map(e => ({ id: e.id, source: e.source, target: e.target })); // edges 单形状 source/target（R1a 收敛——Y1c T19 起可选透传，克隆 remap 时收口必填）
  const nodes = ensureParentFirst(kept).map(n => applyWhitelist(n, opts));
  // T17（Z17'' cells 派生删）：旧 cells 槽位剪枝段死代码删——快照源 doc 无 cells（格位=子 slot，
  // 节点被剥即格位随节点消失；clone 端 CLONE_WHITELIST 的 cs cells 缓存键由 service 层
  // video-work-clone 的 slot 语义维持——本层零槽位清理职责）
  return { nodes, edges };
}

// ══════════════════════════════════════════════════════════════════════════
// Y1c T19：公开快照出口 toPublicSnapshot——芯=shared doc-codec.toPublicReadModel
// （RichTextValue 只余 text〔红线 1〕+逐类型 data 键白名单+dropTypes 连带边剔除）+公开 wire
// 形状收口（content/prompt {text}→string——web ProcessSnapshot.tsx:36-43 消费契约）+
// thumbnailUrl（服务端注入键——sanitize 后注入不进白名单）+克隆同款 resetStatusIdle/
// ensureParentFirst/normalizeNodeRecord 复用。克隆路径（读径④）不走本出口（域容器全保真）。
// ══════════════════════════════════════════════════════════════════════════

export interface PublicSnapshotOptions {
  /** 丢弃节点类型（连带触达边） */
  dropTypes: string[];
  /** 克隆同款态字段重置（公开快照传 false——态字段不进白名单天然不出现） */
  resetStatusIdle: boolean;
  /** 服务端注入缩略图（nodeId→presigned URL——injectThumbnails 的 sanitize 后注入面） */
  thumbnailUrls?: Record<string, string>;
}

/** 富文本 sanitize 残留（{text}）→ 公开 wire string（形状收口——t19 spec 消费契约）；
 *  旧 string 载体（HTML 语义）→ stripHtmlToText（legacy 兜底——post-T16 读模型恒 RichTextValue）。 */
const publicTextOf = (v: unknown, legacyStrip: (s: string) => string): unknown =>
  v !== null && typeof v === 'object' && !Array.isArray(v) && typeof (v as { text?: unknown }).text === 'string'
    ? (v as { text: string }).text
    : typeof v === 'string' ? legacyStrip(v) : v;

export function toPublicSnapshot(model: CanvasReadModel, opts: PublicSnapshotOptions): { nodes: FilteredNode[]; edges: FilteredEdge[] } {
  // ① sanitize：toPublicReadModel（RichTextValue→{text}+逐类型键白名单+dropTypes 连带边剔除）
  //    ——白名单表与 applyWhitelist 同源单表（dataKeys=WHITELIST，禁第二份逐类型表）。
  const sanitized = toPublicReadModel(model, { dropTypes: opts.dropTypes, dataKeys: WHITELIST });
  // ② wire 形状收口：content/prompt 富文本残留 {text}→string（公开面恒纯文本——web
  //    ProcessSnapshot.tsx:36-43 消费契约）+thumbnailUrl 服务端注入键（sanitize 后注入——
  //    非用户内容白名单面）+态字段重置（克隆 resetStatusIdle 同款，公开档缺省关）。
  const shaped: RawNode[] = sanitized.nodes.map((n) => {
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(n.data ?? {})) {
      data[k] = k === 'content' || k === 'prompt' ? publicTextOf(v, k === 'content' ? stripHtmlToText : (x) => x) : v;
    }
    if (opts.thumbnailUrls && opts.thumbnailUrls[n.id] != null) data.thumbnailUrl = opts.thumbnailUrls[n.id];
    if (opts.resetStatusIdle) {
      if (n.type === 'multiImageGen') data.nodeStatus = 'idle';
      else if (['imageGen', 'imageExtGen', 'videoGen', 'audioGen'].includes(n.type)) data.status = 'idle';
    }
    return { ...n, data } as RawNode;
  });
  // ③ 克隆同款后处理：父先序+信封归一（applyWhitelist 不再过——thumbnailUrl 注入键会被白名单剥除）。
  const nodes = ensureParentFirst(shaped).map((n) => normalizeNodeRecord(n));
  return { nodes, edges: sanitized.edges.map((e) => ({ id: e.id, source: e.source, target: e.target })) };
}
