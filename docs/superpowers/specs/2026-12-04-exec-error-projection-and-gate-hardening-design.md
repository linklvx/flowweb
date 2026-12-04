# 执行受理失败投影 + fake 物化短路 + 门禁硬化 设计 spec v2.2（定案）

**状态：定案，可按本 spec 与同名 plan 开发。**

**v2.2（2026-12-04）用户六处裁定并入**：①余额投影写前必须查该节点是否已有 RUNNING 意图行，命中或查询失败即跳过投影（§0.3/§2）——否则用户 B 的下游余额失败会盖掉用户 A 正在跑的上游 loading；②fake 字节短路只在 `fakeAiEnabled()` 为真时生效，两个调用点各自判旗标（§4.2），生产进程因 `env.ts` 拒启该旗标而永不打开短路；③`FAKE_VIDEO_BYTES` 实为 36 字节（§4.1）；④红测标题统一带 `A1`（§2.1）；⑤plan Task 8 头注与 `../../test-utils` import 订正；⑥文档入库先于 37 步 verify（§8）。

**v2.1（2026-12-04）四处勘正**：①§7 `pgRestoreTolerant` 落 `apps/api/src/test-utils/`（测试辅助非生产模块，避开 module-size 19 文件锚表的入锚裁决）；②§3.2 给五面板 alert 行具体插入点；③§0.4/§3.1 区分「是否显示次数的判据」与「次数值来源」；④§0.3 明写余额投影覆盖 `plans` 全集（含拓扑上游可执行节点）。

> **一句话定义**：批 A 收三条洞。①五面板与组执行走 `enqueue` → worker `execute()`，预校验失败发生在 HTTP 已经返回 `{jobId,status:'queued'}` 之后，唯一能让协作者看见的通道是节点 exec 投影；本批把 `validateAll` 的失败写进该投影，句子用封闭句表。②`COLLAB_FAKE_AI` 的产物 URL 过不了 `SafeRemoteFetch`，物化失败被「error 也清 loading」掩盖；本批只对生产者真实 URL 形态短路字节来源，video 同时跳过 ffprobe。③付费队列 `attempts:1` 的每一处 `registerQueue` 都要显式成立（含今天已经漏写的重注册），`collab.module` controllers 清单与 `pgRestoreTolerant` 的真实判据入仓。

## §0 边界

### §0.1 谁看得见失败

面板（Image / ImageExt / Text / Audio / Video）调用 `enqueueWorkflow` → `POST /execution/enqueue`。控制器入队后立刻返回，校验在 `ExecutionProcessor` 调用的同一次 `execute()` 里。组执行走 `POST /execution/execute`，`CanvasView` 不读 `success:false` 的响应体，注释已写明结构化错误由节点投影承载。

因此本批的用户可见面只有 `collabDoc.writeExecStatus`。HTTP 返回体继续 `{ success:false, errors, results:[], totalCost:0 }`，不抛。`errors[]` 改由 `errorEntries` 投影，带上真实 `nodeId` 与 `errorCode`，供直达调用方使用。组工具条不新增 toast：点击者与协作者读同一份节点投影。

`execute(requestId)` 在校验分支之前进入 `executeFrozenRequest`。受理端点 `execution-request.service.ts` 在入队前同步返回 400 `VALIDATION_FAILED`。画布不调用该端点。本批不改冻结路径。

### §0.2 句子在文档里，不在面板里重写

`assembleExecStatusPayload` 把任何不在 `FEED_SENTENCES` 里的 `error` 整段换成「生成失败」。`feedError` 总会写入 `error`。面板若再按 `errorCode` 覆盖文案，协作文档与屏幕就是两套句子。

本批向封闭句表加两句，`feedError` 按码选句，面板只显示 `entry.error`：

| errorCode | FeedSentenceId | 句 |
|---|---|---|
| `MODEL_NOT_SELECTED` | `MODEL_NOT_SELECTED` | 请先选择模型 |
| `MODEL_NOT_AVAILABLE` | `MODEL_NOT_AVAILABLE` | 所选模型不可用，请更换 |
| `CREDIT_INSUFFICIENT` | `CREDIT_INSUFFICIENT`（已有） | 积分不足 |
| 其余 | `EXEC_GENERIC`（已有） | 生成失败 |

两句分开，因为两个码的用户动作不同。余额金额（需要 N、当前 M）留在 HTTP `errors[].error`，不写入 Y.Doc。

### §0.3 余额写到本次计价节点

余额失败没有「空 nodeId」这种节点。`validateAll` 能走到余额分支时，每个参与计价的节点都在 `plans` 里。入队路径的作用域是 `topology.getScope(allNodes, allEdges, nodeId)` 的结果——**用户点的节点加上全部拓扑上游**（`execution.service.ts:210-215`、`topology.service.ts:54-58`）；组执行的作用域是组内可执行节点。把 `CREDIT_INSUFFICIENT` 写到这些 `plans[].nodeId` 上，是这次运行没开始的协作投影。

**投影覆盖 `plans` 全集，包括上游可执行节点。** 例：`textInput → imageGen` 的单节点入队，余额不足时两个节点各得一条 `积分不足`。这是有意行为——整次运行（含上游外呼）都没有开始，协作者在读任一参与节点时都该看到「这次运行没开始」而不是空白或陈旧 loading。§2.1 的余额红测断言的是 `nodeId` 集合等于全部计划节点，不只被点节点。

**但不得盖住别人正在跑的节点。** `mergeExecStatusSlot` 在任一边缺 `execSeq` 时只比 `nodeVersion`；校验失败投影没有 `execSeq`，新事件的 `nodeVersion` 必然更大，会无条件覆盖该节点当前的 loading/done。上游节点可能正被另一位团队成员执行（`GenerationIntent.status = RUNNING`，同节点 partial unique 至多一行）。规则：

- 每条 `errorEntries` 投影写出前，先查 `generationIntent.findFirst({ projectId, nodeId, status: 'RUNNING' })`（与 claim RUNNING 闸同表同形）。
- 已有 RUNNING 行 ⇒ 跳过该节点的 `writeExecStatus`。钱是安全的（再点会在 claim 撞 `NodeBusy`），但画面会在整段外呼期间错成「积分不足」+「重试」，而「重试」会铸新付费手势——跳过写入才是安全方向。
- 查询本身失败 ⇒ 同样跳过写入并计入 `countExecProjectionFailure`，返回体照常输出。写出去才是危险方向。
- 无 RUNNING 的上游照写「积分不足」。产物槽不动，被换掉的只是 exec 槽；这是「这次运行没开始」的共享事实。
- 不改 `mergeExecStatusSlot`，不加项目级 Y.Map。

`nodeId: ''` 不产生。执行侧若遇到空 `nodeId`，跳过该条，避免写出无主文档键。这是守卫，产品路径不依赖它。

### §0.4 按钮

`feedError(..., null)` 不写 `intentId` / `execSeq`。面板纯函数按两个判据分工：

- **是否显示剩余次数**：只看 `intentId === undefined && execSeq === undefined`。两键都缺（无行档，校验失败一律如此）⇒ 按钮为「重试」；否则维持「重试（剩 N 次）」。**判据不用 `attempts`**。
- **剩余次数的数值**：有行档时仍用 `entry.attempts` 按 `Math.max(0, 3 - (attempts ?? 1))` 计算。`attempts` 是意图行现值，不是判据。

`rearmable:false` 保持现有手势语义（无行可 rearm，下一击铸造新手势）。

### §0.5 fake 字节

短路只替换「字节从哪来」以及 video 的 natural，并且只在 `fakeAiEnabled()`（`provider-adapters.ts` 既有单源 helper）为真时开：两个调用点各自判旗标，`fake-artifact.ts` 本身不读环境变量。生产进程上 `COLLAB_FAKE_AI=1` 已被 `env.ts` superRefine 拒启，因此生产结构性打不开短路——真实供应商若回了生产者 URL 形态，生产下载失败并走现有退款，不会把夹具字节当付费产物提交。不加新的运行时守卫，不改 allowlist，不绑 MinIO `--live`。判据是生产者 URL 的两条正则，不是一切 `/mock/` 前缀。`/mock/test.jpg`、`/mock/video.mp4` 是单测桩，必须继续走 `SafeRemoteFetch`。

### §0.6 非目标

- 冻结请求路径、受理 400 的文案
- 组工具条 toast、新的项目级 Y.Map
- `SafeRemoteFetch` allowlist、MinIO `--live`、S3 e2e 文件
- `trafficTier` 改档与 T34（批 B）
- 把 `pgRestoreTolerant` 改成注释里的 `errors ignored on restore` 判据

## §1 校验结果

`ValidationErrorEntry` 与 `ValidationResult.errorEntries` 为必填字段。成功时 `errorEntries: []`。`errors: string[]` 保持字符串，`execution-request.service.ts` 的 `vr.errors.join` 不动。

```ts
export interface ValidationErrorEntry {
  nodeId: string;
  error: string;
  errorCode: string;
}
export interface ValidationResult {
  valid: boolean;
  errors: string[];
  errorEntries: ValidationErrorEntry[];
  totalCost: number;
  plans: NodePlan[];
}
```

`validateAll` 三处失败同时推两套数据：

- `MODEL_NOT_AVAILABLE` 分支：现有中文消息进 `errors` 与 `errorEntries`（`nodeId: node.id`，码 `MODEL_NOT_AVAILABLE`）。
- 通用 `catch`：`errorCode: e?.errorCode ?? 'VALIDATION_FAILED'`。`BusinessException` 的字段名就是 `errorCode`，`MODEL_NOT_SELECTED` 由此进入条目。
- 余额分支：`errors` 仍是一条 `余额不足: 需要 ${totalCost} 积分，当前 ${available} 积分`。`errorEntries` 为 `plans.map`，每条 `nodeId: plan.nodeId`，`error` 为同一条金额文案，`errorCode: 'CREDIT_INSUFFICIENT'`。码来自分支位置，不解析 `errors[]` 文本。

两条 `valid:false` 返回都带 `errorEntries`。成功返回带 `errorEntries: []`。

## §2 共享失败分支

`execution.service.ts` 的 `if (!validationResult.valid)` 在 return 之前：

```ts
function validationFeedSentence(code: string): FeedSentenceId {
  if (code === 'MODEL_NOT_SELECTED') return 'MODEL_NOT_SELECTED';
  if (code === 'MODEL_NOT_AVAILABLE') return 'MODEL_NOT_AVAILABLE';
  if (code === 'CREDIT_INSUFFICIENT') return 'CREDIT_INSUFFICIENT';
  return 'EXEC_GENERIC';
}

for (const e of validationResult.errorEntries) {
  if (!e.nodeId) continue;
  // §0.3：他人正在跑的节点不覆盖（查询失败=跳过写入，宁缺勿错）
  let running: { id: string } | null;
  try {
    running = await this.prisma.generationIntent.findFirst({
      where: { projectId, nodeId: e.nodeId, status: 'RUNNING' },
      select: { id: true },
    });
  } catch (err) {
    countExecProjectionFailure(err);
    continue;
  }
  if (running) continue;
  await this.collabDoc.writeExecStatus(
    projectId,
    e.nodeId,
    feedError(e.errorCode, validationFeedSentence(e.errorCode), null),
  ).catch(countExecProjectionFailure);
}
return {
  success: false,
  errors: validationResult.errorEntries.map((e) => ({
    nodeId: e.nodeId,
    status: 'error' as const,
    error: e.error,
    errorCode: e.errorCode,
  })),
  results: [],
  totalCost: 0,
};
```

`projectId` 是 `execute` 的第一参。`row=null` 得到 `attempts:0`、`rearmable:false`，且没有 `intentId` / `execSeq`。`feedError` 与 `countExecProjectionFailure` 已在该文件使用。

既有用例 `should return error when validation fails` 的 mock 改为带一条 `errorEntries`（`error` 仍含「余额不足」），否则新返回体没有 `errors[0]`。

### §2.1 红测

`validation.service.spec.ts`（真 `validateAll`，缺模型用例已有的 `imageGen` + `data:{}` 装置，三例标题都带 `A1`）：

- `A1 缺模型`：`errorEntries[0]` 为 `{ nodeId:'n1', errorCode:'MODEL_NOT_SELECTED' }`。
- `A1 停用模型`：沿用现有 Z101 装置，`errorCode` 为 `MODEL_NOT_AVAILABLE`。
- `A1 余额`：必须 `resolver.resolve.mockResolvedValue({ creditCost:10, pricingRuleId:'pr', modelId:'m1', resolutionId:null, durationId:null })`，余额 `credits:3`，两个 `imageGen`。`errors` 仍是一条且含「当前 3 积分」。`errorEntries` 的 `nodeId` 集合等于两个计划节点，码都是 `CREDIT_INSUFFICIENT`。不 mock `resolve` 时 `r.creditCost` 抛 `TypeError`，进的是 `VALIDATION_FAILED`，该测试无效。

`execution.service.spec.ts`（`execute('p1', undefined, 'default-user')`，与入队同源的无 `nodeId` 路径，标题都带 `A1`）：

- `A1 缺模型`：mock `errorEntries` 一条 `n2` / `MODEL_NOT_SELECTED`，`prisma.generationIntent.findFirst` mock 返回 null。断言 `writeExecStatus('p1','n2', objectContaining({ status:'error', errorCode:'MODEL_NOT_SELECTED', error:'请先选择模型', attempts:0, rearmable:false }))`，且对象上没有 `intentId`、`execSeq`。`claim` 与 `reserve` 零调用。
- `A1 余额`：mock 两条 `CREDIT_INSUFFICIENT`（`n1`、`n2`），`findFirst` 对 `n1` 返回 `{ id: 'i-running' }`、对 `n2` 返回 null（`mockImplementation` 按 `args.where.nodeId` 分派）。断言**只有** `n2` 被写入，`error` 为「积分不足」，`n1` 零写入；`claim` 与 `reserve` 零调用。
- `A1 守卫空 nodeId`：mock 一条 `nodeId:''`。实现前已经是零调用，报告里记为守卫，红的必须是前两例；断言 `writeExecStatus` 零调用，返回体 `errors[0].error` 仍含原文。

`packages/shared/src/collab/runtime-exec-status.spec.ts` 的全枚举断言加入两个新 id 与两句原文。这是句子表的红测：期望数组先改，实现未加键时失败。

## §3 面板

### §3.1 `retryLabelOf`

`apps/web/src/pages/canvas/components/nodes/config-panel/retryLabel.ts`：

```ts
import type { ExecStatusEntry } from '@/stores/execStatusView';

export function retryLabelOf(entry: ExecStatusEntry | undefined): string | undefined {
  if (entry?.status !== 'error') return undefined;
  if (entry.intentId === undefined && entry.execSeq === undefined) return '重试';
  return `重试（剩 ${Math.max(0, 3 - (entry.attempts ?? 1))} 次）`;
}
```

两个分支与 §0.4 的分工一致：`intentId`/`execSeq` 双缺决定「是否显示次数」，`attempts` 只在这个分支内提供数值。

四处使用（共 8 个表达式，title 与 aria-label 算两处）：

| 面板 | 接线 |
|---|---|
| `ImageConfigPanel.tsx`、`ImageExtConfigPanel.tsx` | `RunButton` 的 `label` |
| `TextConfigPanel.tsx`、`AudioConfigPanel.tsx`、`VideoConfigPanel.tsx` | 执行按钮的 `title` 与 `aria-label` 两处都换 |

表达式：`retryLabelOf(entry) ?? (status === 'done' ? '重新生成' : '执行')`。

### §3.2 `execErrorText`

```ts
import type { ExecStatusEntry } from '@/stores/execStatusView';

export function execErrorText(entry: ExecStatusEntry | undefined): string | null {
  if (entry?.status !== 'error') return null;
  if (typeof entry.error === 'string' && entry.error !== '') return entry.error;
  return null;
}
```

不按 `errorCode` 另造句子，不 import `FEED_SENTENCES`。

五个面板的插入点（同一行 JSX，位置已按实际结构核对）：

| 面板 | 容器 | 插入位置 |
|---|---|---|
| `ImageConfigPanel.tsx`、`ImageExtConfigPanel.tsx` | `<div className="p-3 flex flex-col gap-0">`（Image `:171`、ImageExt `:203`） | 底部 `justify-between` 行（Image `:184`、ImageExt `:216`）之后、容器闭合 `</div>` 之前 |
| `TextConfigPanel.tsx`、`AudioConfigPanel.tsx` | `<div className="pt-3 px-3 pb-1.5 flex flex-col gap-2 h-full">`（Text `:227`、Audio `:226`） | 底部 `justify-between` 行（Text `:244`、Audio `:243`）之后、容器闭合之前 |
| `VideoConfigPanel.tsx` | `<div className="p-3 flex flex-col gap-0">`（`:272`） | 底部 `justify-between` 行（`:306`）之后、容器闭合之前 |

渲染片段（五个面板逐字相同）：

```tsx
{(execErrorText(entry) ?? submitError) && (
  <p role="alert" className="text-xs text-red-400 mt-1">{execErrorText(entry) ?? submitError}</p>
)}
```

放在底部按钮行的**下一行**（不是同一 flex 行内），因为它需要独占一行显示长句子；`mt-1` 提供与按钮行的间距上下文的对比参考是 `AuthModal.tsx:104` 与 `LightingModal.tsx:167` 已有的 `text-red-400` 错误行形态。

仓库没有 `--color-error`。`text-red-400` 是 `AuthModal` / `LightingModal` 已有的错误字色。投影句优先于入队 HTTP 失败的本地 `submitError`。

### §3.3 红测

`retryLabel.test.ts`：无行 error →「重试」；有 `intentId`+`execSeq` 且 `attempts:1` →「重试（剩 2 次）」；`attempts:3` →「重试（剩 0 次）」；非 error → `undefined`。有行档即使 `attempts:0` 也报剩余次数，用来钉死「不许用 attempts===0 判」。

`execErrorText.test.ts`：有 `error` 返回该串；非 error 返回 null；error 缺省或空串返回 null。不断言按码映射。

五面板各一例，`setExec` 必须带上线文档会有的 `error` 字段：

```ts
setExec({
  status: 'error',
  errorCode: 'MODEL_NOT_SELECTED',
  error: '请先选择模型',
  attempts: 0,
  rearmable: false,
});
```

断言 `role=alert` 文本为「请先选择模型」，`getByTitle('重试')` 存在。键与 nodeId：Image `img1`、ImageExt `imgext1`、Text `n1`、Video `v1`、Audio `a1`。

`AudioConfigPanel.test.tsx` 的 `buildState()` 没有 `execStatus`。在 `mockNodeData` 旁加 `let mockExecStatus = new Map()`，放进 `buildState`，`beforeEach` 清空。不要把 Image 的 `getMockExec` 原样搬过来。

Image 再加一例：`error:'积分不足'`、`errorCode:'CREDIT_INSUFFICIENT'`、无 `intentId`。alert 为「积分不足」，标题为「重试」。

## §4 fake 物化

### §4.1 判据与字节

`apps/api/src/modules/artifact-core/fake-artifact.ts`：

```ts
const FAKE_IMAGE_URL = /^\/mock\/collab-fake-ai-image(?:_\d+x\d+)?\.jpg$/;
const FAKE_VIDEO_URL = /^\/mock\/collab-fake-ai-video\.mp4$/;
```

生产者实况：

- `api-caller.service.ts` `fakeImageUrl`：`/mock/collab-fake-ai-image_${w}x${h}.jpg`
- 四条编辑/打光：`/mock/collab-fake-ai-image.jpg`
- `callVideoGen` fake 档：`/mock/collab-fake-ai-video.mp4`，返回值没有宽高

`isFakeArtifactUrl` 为两条正则的或。`fakeImageBytes(url)` 命中图像正则时返回字节与 `image/png`，否则 `null`。`fakeVideoBytes(url)` 同理，`contentType: 'video/mp4'`。

`FAKE_IMAGE_BYTES` 与 `artifact-commit.int.spec.ts` 现有 `PNG_BUFFER` 逐字节相同（PNG 魔数 + 64 字节 `0x42`）。`FAKE_VIDEO_BYTES` 与 `apps/api/src/modules/media/sniff.spec.ts` 的 `MP4_HEAD` 逐字节相同（`Buffer.from([0,0,0,0x20])` + `ftypisom` + `Buffer.alloc(24, 0)`，**36 字节**：4 + 8 + 24）。该缓冲能被 sniff 成 `video/mp4`，不能被 ffprobe 解码。不要另造 `moov` 空壳。

`fake-artifact.ts` 不读环境变量：它只做 URL 判据与字节常量。旗标判断在两个调用点。

`FAKE_VIDEO_NATURAL = { naturalWidth: 1280, naturalHeight: 720, naturalRotation: null }`。这是 fixture 自己的展示尺寸。`callVideoGen` 的 fake 档没有分辨率常量，不要写成 1024×576。

### §4.2 两处短路

`commitImage`：仅当 `fakeAiEnabled()` 为真时 `const fake = fakeImageBytes(params.sourceUrl)`；非 null 则用该缓冲，否则 `safeFetch.fetchBuffer`。旗标为假时即使 URL 命中生产者正则也照常下载——真实供应商若回了 `/mock/collab-fake-ai-image.jpg`，生产应下载失败并走现有退款，而不是把夹具 PNG 当成已付费产物提交。后续 sha / sniff / 上传 / finalize 不动。视频 URL 落到 `commitImage` 时 `fakeImageBytes` 为 null，继续走下载失败，不用 PNG 冒充视频。

`materializeBytes`：同样是 `fakeAiEnabled() && fakeVideoBytes(row.sourceUrl)` 才替换下载。sniff 照旧（fixture 必须过 `video/`，否则现有 mismatch 分支会退款）。`probeNatural` 只在 fake 为 null 时调用；fake 档使用 `FAKE_VIDEO_NATURAL`。图像 URL 落到物化时不短路。

两个调用点各自判旗标；`fake-artifact.ts` 仍不读环境变量，URL 单测保持纯函数形状。生产启动会拒绝 `COLLAB_FAKE_AI=1`（`env.ts` superRefine），所以生产进程上这个短路结构性不可达。

### §4.3 红测

`fake-artifact.spec.ts`：

- `/mock/collab-fake-ai-image.jpg`、`/mock/collab-fake-ai-image_1024x1024.jpg`、`/mock/collab-fake-ai-video.mp4` 为 true
- `https://example.com/mock/collab-fake-ai-image.jpg`、`/mock/test.jpg`、`/mock/video.mp4`、`/mock/collab-fake-ai-image.jpg.evil`、空串为 false
- `fakeImageBytes` 对带尺寸的图像 URL 返回 PNG 魔数开头的缓冲；对视频 URL 返回 null
- `fakeVideoBytes` 对视频 URL 返回 `video/mp4`；对图像 URL 返回 null

`artifact-commit.int.spec.ts`：`vi.stubEnv('COLLAB_FAKE_AI', '1')`，`sourceUrl: '/mock/collab-fake-ai-image_1024x1024.jpg'`。断言 `fakeFetch.fetchBuffer` 零调用（现状会调用，这是红相；默认 fakeFetch 返回 PNG，只看 `committed` 会假绿），`fakeMinio.upload` 的缓冲以 PNG 魔数开头，outcome `committed`。

`materialize.int.spec.ts`：`vi.stubEnv('COLLAB_FAKE_AI', '1')`，造 `Media(processing, mimeType 以 video/ 开头, sourceUrl='/mock/collab-fake-ai-video.mp4')`，调用公开的 `materializeRow`。断言 `fetchBuffer` 零调用，`probeNatural` 与 `runFfprobe` 零调用（`vi.spyOn(job as any, ...)`），返回 `'completed'`，行上 `naturalWidth===1280`、`naturalHeight===720`、`mimeType` 以 `video/` 开头。只断 fetch 不断 probe 会放过「假字节进 ffprobe → mismatch → 退款」。

## §5 付费队列 attempts:1

### §5.1 现状

`PAID_QUEUE_NAMES` 是两行：`QUEUE_NAMES.EXECUTION`（`'execution'`）、`QUEUE_NAMES.AI_IMAGE_EDIT`（`'ai-image-edit'`）。文件头「付费三队列」已过时，门禁读数组，不读注释。

显式 `attempts:1` 的注册只有：

- `execution-core.module.ts`：`defaultJobOptions: { ...EXECUTION_JOB_OPTIONS }`，常量文件 `{ attempts: 1 }`
- `ai-image-edit-core.module.ts`：`{ ...AI_IMAGE_EDIT_JOB_OPTIONS }`，同形

同名队列还有四处没有 `defaultJobOptions`：

- `worker-presence.module.ts` 一次 `registerQueue` 的两个实参（`QUEUE_NAMES.EXECUTION` 与 `QUEUE_NAMES.AI_IMAGE_EDIT`）
- `execution-daemon.module.ts` 的 `EXECUTION_QUEUE_NAME` 与 `AI_IMAGE_EDIT_QUEUE_NAME`

`registerQueue` 的 `name` 全是导入常量或 `QUEUE_NAMES.X`，没有 `'execution'` 字面量。只匹配字符串字面量、或只看第一个实参，会把这四处漏掉，门禁对当前仓库假绿。

全局 `forRoot` 是 `attempts:3`。`execution-daemon.module.ts` 已记录：重注册不带 `defaultJobOptions` 会改变 attempts 的实际值。付费队列的每一处注册都要展开同一份 `*_JOB_OPTIONS`。

### §5.2 门禁

`scripts/check-paid-queue-attempts.mjs` 导出纯函数，测试传虚拟文件表，CLI 再读真实仓库。退出码 0 通过、1 违规、2 结构无法解析。

名单：从 `worker-presence.service.ts` 的 `PAID_QUEUE_NAMES` 数组取出 `QUEUE_NAMES.X`，再到 `queue.constants.ts` 解出字符串。解不出 → 退出码 2。

扫描 `apps/api/src/**/*.module.ts` 的每一次 `registerQueue(`，括号配对后检查每一个对象实参，不只第一个。

`name` 解到字符串的规则，一层，解不出 → 退出码 2：

- 字符串字面量
- `QUEUE_NAMES.X` → `queue.constants.ts`
- 标识符 → 本文件 import 的模块里 `export const ID = '...'` 或 `export const ID = QUEUE_NAMES.X`

名字不在付费名单：不看 attempts。在名单内，对 `defaultJobOptions` 从左到右求值：`...IDENT` 读该常量对象里的 `attempts`；随后的 `attempts: <数字>` 覆盖。求值结果必须是 `1`。缺省、非 1、展开目标解不出，都是违规（解不出为退出码 2）。不允许因为「写了常量名」就放行。

### §5.3 同批补注册

门禁落地后当前仓库为红，红点就是 §5.1 的四处。同批改为展开已有常量，不新写第三份 `attempts: 1` 字面量：

- `worker-presence.module.ts` 两个实参分别展开 `EXECUTION_JOB_OPTIONS`、`AI_IMAGE_EDIT_JOB_OPTIONS`
- `execution-daemon.module.ts` 两处同理

这两个 options 文件只有常量，没有 Nest 依赖。

### §5.4 测试

fixture 文本，不改仓库来制造负例：

1. 正控：`name` 为标识符，import 解到 `'execution'`，`defaultJobOptions: { ...EXECUTION_JOB_OPTIONS }`，常量文件 `attempts: 1`。旁路一条非付费队列 `attempts: 3`，不得报违规。
2. 负控：付费队列 `defaultJobOptions` 缺省。
3. 负控：付费队列 `attempts: 3`。
4. 负控：展开的常量文件是 `attempts: 3`。
5. 负控：`registerQueue(非付费对象, 付费对象)`，第二个实参缺 attempts。只扫第一实参的实现会假绿。
6. 名单派生：fixture 的 `PAID_QUEUE_NAMES` 多一个名字，对应注册缺 attempts → 违规。

真实仓库在 §5.3 补完后 `node scripts/check-paid-queue-attempts.mjs` 退出码 0。补完之前必须是退出码 1，且输出点名 presence 与 daemon。这一步要记在 task 报告里。

### §5.5 verify 链

插在 `check-collab-test-facade` 与 `check-collab-module-size` 之间：`{ id: 'check-paid-queue-attempts', cmd: 'node scripts/check-paid-queue-attempts.mjs', db: false }`。`scripts/verify-chain.test.mjs` 的 `BASELINE_IDS` 同一位置插入。`scripts-node-test` 的列举命令追加 `scripts/check-paid-queue-attempts.test.mjs`。步数注释 36→37。`FAST_PREFIX_LEN` 保持 16，本步在 fast 外。

## §6 controllers 清单

`collab.module.spec.ts` 已 `import 'reflect-metadata'`，并用 `Reflect.getMetadata('providers', CollabModule)`。同一文件加：

```ts
it('controllers 清单与 @Module 装饰器实参逐项相等', () => {
  const controllers = Reflect.getMetadata('controllers', CollabModule) as unknown[];
  expect(controllers).toEqual([
    CollabReadyController, CollabDocController, CollabReadController, CollabWriteController,
    TelemetryController, CollabMediaController, RuntimeFeedController, CollabRecoveryImportController,
    CollabBindingController, CollabRecoveryAcceptController, CollabCanvasReadController,
    CollabMaintenanceController, CollabRestoreController,
  ]);
});
```

13 项与 `collab.module.ts` 的 `controllers` 数组顺序一致。测试文件补上这些类的 import。精确数组同时拦住缺失、冗余和换序。

对着当前代码该测试是绿的。红相用变异：从模块数组删掉 `CollabRestoreController`，测试必须红；`git checkout -- apps/api/src/modules/collab/collab.module.ts` 后恢复为绿。两次输出写入 task 报告。

## §7 pgRestoreTolerant

函数今天写在 `collab-pg-backup-restore.int.spec.ts`。单元测试若 import 该 spec，会把 Prisma、`pg`、Yjs 和整组 int 用例拉进默认池。把函数移到 **`apps/api/src/test-utils/pg-restore-tolerant.ts`**，int spec 改为 import 绑定好的 `pgRestoreTolerant`：int spec 位于 `src/modules/collab/`，路径是 `../../test-utils/pg-restore-tolerant`（`../test-utils/...` 会解析到不存在的 `src/modules/test-utils/`）。函数体逐字保留，包括 `errorLines.length > 0` 与 `console.warn`。

**为什么是 `test-utils/` 而不是 `modules/collab/`**：这是 pg_restore 演练的专用测试辅助，生产代码零引用。落 `modules/collab/` 会触发 `check-collab-module-size.mjs` 的「collab 目录新生产模块文件入锚」纪律（该表 19 文件、自测钉死计数），一个演练辅助没有理由占那个锚。`test-utils/` 已被 `tsconfig.json` 与 `tsconfig.drill.json` 的 `exclude` 排除出生产构建，`check-no-testutils-in-dist.mjs` 同向兜底，且仓库已有 `apps/api/src/test-utils/db-fixtures.ts` 等 11 个同族文件被 int/默认池 spec 共用。

```ts
export function makePgRestoreTolerant(execFileFn: typeof execFileP) {
  const PG_RESTORE_VERSION_GUC_RE = /unrecognized configuration parameter "[a-z_]+"/;
  return async (bin: string, args: string[]): Promise<void> => {
    // 现函数体逐字
  };
}
export const pgRestoreTolerant = makePgRestoreTolerant(execFileP);
```

函数上方注释改成与代码一致：仅当存在 `error:` 行且每一行都匹配版本 GUC 正则时放行，否则把原异常抛出。删掉注释里的 `errors ignored on restore`。不按那句注释改代码。

`apps/api/src/test-utils/pg-restore-tolerant.spec.ts`（默认池）四档，`execFileFn` 为 `vi.fn().mockRejectedValue(err)`：

1. `stderr` 为 `pg_restore: error: connection to server failed` → `rejects.toBe(err)`
2. `stderr` 为 `pg_restore: error: unrecognized configuration parameter "transaction_timeout"` → resolve；`console.warn` 被调用过，不断言文案
3. GUC 一行加 `pg_restore: error: could not execute query` → reject
4. `stderr: 'warning only'`（没有任何 `error:` 行）→ reject

int 演练行为不变。本机有 PG 则跑该 int spec；没有则在 task 报告写明 int 池不在 `pnpm verify` 的 api-test 步里，由 `pnpm --filter @flowweb/api run test:int` 覆盖。

## §8 出口

- 两份文档（本 spec 与同名 plan）先入库，再跑 `pnpm verify`：`scripts/verify-chain.test.mjs` 第 ⑤ 条要求 `docs/superpowers/plans` 与 `specs` 下没有未跟踪 md，未入库会让 Task 9 与实现无关地红。
- `pnpm verify` 37 步全绿。`pnpm verify:fast` 仍是 16 步（本步在 fast 外）。
- 本批若移动 `measured-readers` 或 `check-collab-module-size` 的锚行号，同批改锚。
- `trafficTier` 维持 `dev-test`。
- 新 flake 才写入 `gate-evidence/registered-flakes.md`。
