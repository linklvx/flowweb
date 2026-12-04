// packages/shared/src/collab/undo-policy.ts
// Y1c T5b（plan v1.7 Task 5 业务 DDL 段——Undo 策略 D6 维持）：撤销栈策略契约冻结。
// **CONTRACT-FREEZE**（T16/T18 已消费落地——T21 解冻窗口头注改记现状真值）：常量+纯函数。
// 消费现状（T18 落地真值——apps/web canvasUndo.ts）：构造面 trackedOrigins=new Set([Origin.LocalUser,
// ySyncPluginKey])（S3 ③——构造面一次到位，T16 addTrackedOrigin 后置接线已撤）+captureTimeout 引
// UNDO_CAPTURE_TIMEOUT_MS 单源+溢出整栈 clear 经 undoOverflowAction；旧 :41-43 undoStack.shift()
// 手动截断（「shift 字节回落」旧验收残留）已随 T18 删除——spec §6.7 删除清单兑现。
// 契约测试=undo-policy.spec.ts（TDD 红先行）。

/** 捕获窗（D6——同事务多 transact 合并一步 undo；500ms 窗=手势/命令单步左边界） */
export const UNDO_CAPTURE_TIMEOUT_MS = 500 as const;

/** 撤销栈上限（D6——100 步；含端点：≤100 保留） */
export const UNDO_STACK_LIMIT = 100 as const;

/** 溢出策略（D6——**溢出=整栈 clear**：撤销依赖栈内项的成对可逆性，丢弃最旧项会使 redo 链
 *  对不上前序状态；整栈复位=诚实语义）。禁用形态登记=UNDO_OVERFLOW_FORBIDDEN（负控）。 */
export const UNDO_OVERFLOW_ACTION = 'clear-whole-stack' as const;

/** 禁用溢出形态（负控常量——spec §6.7 删除清单「shift 字节回落」；禁复活） */
export const UNDO_OVERFLOW_FORBIDDEN = 'shift-oldest' as const;

/** E33 客户端文档重建关闭（docs/superpowers/specs/2026-12-05-e33-client-rebuild-close-design.md）。
 *  禁止改成按字节阈值或空闲换 Y.Doc。回收 keep 的生产路径只有 UNDO_OVERFLOW_ACTION。 */
export const CLIENT_DOC_REBUILD = 'closed' as const;

/** 栈基（Y.UndoManager scope——Y4a T1 扩第三根 timelines〔spec §0 条 7：撤销恢复只复活 scope
 *  之内的 item——scope 缺这棵根则删除的撤销带回节点边、时间轴仍消失〕；次序冻结；attach 面
 *  〔web canvasUndo.ts〕与 nodes/edges 同一启动方式 getMap 进 scope。T16/T18 attach 消费已落地。） */
export const UNDO_STACK_BASE = ['nodes', 'edges', 'timelines'] as const;

/** trackedOrigins 初始集（仅 LocalUser——Server/AutoEdge/Geometry origin 刻意不入栈：回放/自动边/
 *  几何修复非用户编辑，防啃 STACK_LIMIT；与 web canvasUndo.ts Origin.LocalUser='local-user' 同值）。
 *  **初始集非终集纪律：增补项同步本文件**——首项增补见 UNDO_TRACKED_ORIGINS_T18_ADDENDUM。 */
export const UNDO_TRACKED_ORIGINS = ['local-user'] as const;

/** T18 增补项登记（初始集非终集纪律的落地真值锚）：ySyncPluginKey=y-prosemirror PluginKey 单例
 *  **对象 origin**（非字符串——shared 无法以字符串常量承载，构造面直传 new Set([Origin.LocalUser,
 *  ySyncPluginKey])，apps/web canvasUndo.ts attachUndoManager 一处）。编辑器键入帧经
 *  ySyncPlugin 事务 origin 入栈（S3 ③ 结论：≠LocalUser 故 T18 构造面一次到位双 tracked）。 */
export const UNDO_TRACKED_ORIGINS_T18_ADDENDUM = 'ySyncPluginKey' as const;

/** Y4a T1 时间轴编辑 origin（spec §4 撤销域——时间轴编辑栈 trackedOrigins 专属值；web Origin
 *  枚举〔canvasUndo.ts〕引用同值 TimelineUser='timeline-user'）。域隔离由 origin 保证：画布栈
 *  trackedOrigins 不含本值（时间轴编辑不动画布栈）、时间轴栈只含本值。消费现状：T5 编辑器
 *  打开时创建时间轴栈；timeline-gate.ts measureTransactionFrames 缺省域=local-user（T4 量
 *  timeline-user 写时经 options.trackedOrigins 覆盖）。 */
export const UNDO_TIMELINE_ORIGIN = 'timeline-user' as const;

/** Y4b T7 threads 批注编辑 origin（spec §0 条 3——**不入任何撤销栈**：UNDO_STACK_BASE 三根不动、
 *  不建 threads 专栈；批注删除/清理不可 Ctrl+Z=终裁语义。manifest threads 条目 undo='none'
 *  〔canvas-doc-manifest DocUndoScope 第三值首消费〕同义登记）。消费现状（Task 10）：threadsStore
 *  单事务 createThread/addComment/setResolved/deleteThread/cleanupOrphans 全以本值提交；域隔离由
 *  origin 保证（画布/时间轴栈 trackedOrigins 均不含本值——undo 负控 A6 钉死）。 */
export const THREADS_ORIGIN = 'threads-user' as const;

/** 溢出判定（纯函数——入栈后栈长>UNDO_STACK_LIMIT 即整栈 clear） */
export function undoOverflowAction(newStackItemCount: number): 'within-limit' | 'clear-whole-stack' {
  return newStackItemCount > UNDO_STACK_LIMIT ? 'clear-whole-stack' : 'within-limit';
}
