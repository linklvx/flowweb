# 执行受理失败投影 + fake 物化短路 + 门禁硬化 Implementation Plan（v2.2）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 批 A。预校验失败写入节点 exec 投影且句子来自闭包句表；fake 生产者 URL 走字节短路并让 video 跳过 ffprobe；付费队列每一处注册都显式 `attempts:1`；controllers 清单与 `pgRestoreTolerant` 入仓。

**Architecture:** 见 spec v2.2。`ValidationResult.errorEntries` 必填。`feedError` 的句子 id 由 `validationFeedSentence` 选择，面板只渲染 `entry.error`。fake 判据是两条生产者正则，且两个调用点各自判 `fakeAiEnabled()`。付费门禁解析 `name` 与一层 options 展开，并检查 `registerQueue` 的每个实参。

**Tech Stack:** NestJS 10.4.18 + TypeScript 5（strict）、vitest 2（默认单测池 + int 池）、React 18 + vitest/jsdom、node:test（scripts 门禁）。

**Spec:** `docs/superpowers/specs/2026-12-04-exec-error-projection-and-gate-hardening-design.md`（v2.2 定案）

**v2.2 勘正（用户六处定稿，同批落实）**：①头注 Task 8 落 `apps/api/src/test-utils/`（正文 Task 7 是 controllers 清单，不入 module-size 锚）；②int spec import 用 `../../test-utils/pg-restore-tolerant`；③红测标题统一带 `A1`；④Task 3 写入循环加「已有 RUNNING 行则跳过」；⑤Task 5 两处调用点加 `fakeAiEnabled()` 且 int 红测 `vi.stubEnv('COLLAB_FAKE_AI','1')`；⑥两份文档入库后再跑 37 步 verify。

## Global Constraints

- 返回体保持 `{ success:false, errors, results:[], totalCost:0 }`，不抛。`errors[]` 来自 `errorEntries`，带真实 `nodeId` 与 `errorCode`。
- 封闭句进文档。新增 `MODEL_NOT_SELECTED`「请先选择模型」、`MODEL_NOT_AVAILABLE`「所选模型不可用，请更换」。余额用已有「积分不足」。金额明细只留 HTTP `errors[].error`。
- 余额码在 `available < totalCost` 分支直写，不解析字符串。
- 余额投影写到 `plans` 的每个 `nodeId`，含拓扑上游可执行节点。空 `nodeId` 跳过。
- 余额投影写出前查 `generationIntent.findFirst({ projectId, nodeId, status:'RUNNING' })`：命中跳过该节点写入，查询失败同样跳过并计数——不得盖掉他人正在跑的 loading/done。
- 校验在 claim 之前，`feedError` 第三参 `null`。
- 按钮：「重试」当且仅当 error 档缺少 `intentId` 且缺少 `execSeq`；`attempts` 只提供剩余次数数值，不作判据。
- fake 不改 allowlist。字节短路只在 `fakeAiEnabled()` 为真时生效（两个调用点各自判）；`/mock/test.jpg` 与 `/mock/video.mp4` 不短路，生产进程因 env 拒启而结构性不可达。
- video fake 不调用 `probeNatural` / `runFfprobe`。natural 为 1280×720。
- `PAID_QUEUE_NAMES` 是名单单源。付费队列的每个 `registerQueue` 实参都查。`FAST_PREFIX_LEN` 保持 16。
- `pgRestoreTolerant` 落 `apps/api/src/test-utils/`（演练专用辅助，不入 module-size 锚），函数体逐字移动，注释改成与 `onlyVersionGuc` 一致。
- `trafficTier` 维持 `dev-test`。本 plan 不含批 B。
- 触及行号锚则同批改锚。

## Review Focus

1. 缺 `errorEntries` 时 validation 新断言因字段不存在而失败。execution 新断言因 `writeExecStatus` 没被调用而失败。
2. execution 红测调用 `execute('p1', undefined, ...)`。
3. 余额红测 mock 了 `resolver.resolve` 的 `creditCost`。不 mock 会落进 `VALIDATION_FAILED`。
4. 余额投影证明的是「传入 `validateAll` 的节点都进 `errorEntries`」；上游是否进这次运行由现有 `getScope` 负责（`topology.service.spec.ts` 已钉「节点 + 全部上游」），不在 mock 了 `validateAll` 的 execution 用例里假装测拓扑。
5. 余额红测里 `n1` 有 RUNNING 行、`n2` 没有；只断言 `n2` 被写入，`n1` 零写入。查询失败的跳过分支只由实现保证，不在本批单测里造 Prisma 抛错。
6. 面板夹具带 `error:'请先选择模型'`。不带 `error` 的夹具测的是线上不会出现的缺句投影。
7. video 红测同时断言 `fetchBuffer`、`probeNatural`、`runFfprobe` 零调用，且 `vi.stubEnv('COLLAB_FAKE_AI','1')`。
8. C1 在补注册之前对真实仓库退出码 1，并点名 `worker-presence.module.ts` 与 `execution-daemon.module.ts`。fixture 含「只给第二实参」的负控。
9. C2 先删 `CollabRestoreController` 必须红，恢复后绿。
10. C3 四档全在默认池。第 4 档没有任何 `error:` 行，必须抛。

---

### Task 1: 封闭句两句

**Files:**
- Modify: `packages/shared/src/collab/runtime-exec-status.ts`
- Test: `packages/shared/src/collab/runtime-exec-status.spec.ts`

**Interfaces:**
- Produces: `FeedSentenceId` 增加 `MODEL_NOT_SELECTED` | `MODEL_NOT_AVAILABLE`；`FEED_SENTENCES` 两句见 spec §0.2。

- [ ] **Step 1: 改枚举断言（对着未改实现）**

在 `Object.keys(FEED_SENTENCES)` 的期望数组按字母序插入 `MODEL_NOT_AVAILABLE`、`MODEL_NOT_SELECTED`，并断言两句原文。

- [ ] **Step 2: 跑红**

```bash
cd /d/flowweb/packages/shared && pnpm exec vitest run src/collab/runtime-exec-status.spec.ts
```

预期：键集不等。

- [ ] **Step 3: 最小实现**

`FeedSentenceId` 与 `FEED_SENTENCES` 加上两句。不改 `feedError` 的签名。

- [ ] **Step 4: 跑绿**

同一命令。预期全绿。

---

### Task 2: ValidationResult.errorEntries

**Files:**
- Modify: `apps/api/src/modules/execution/validation.service.ts`
- Test: `apps/api/src/modules/execution/validation.service.spec.ts`

**Interfaces:**
- Produces: spec §1 的 `ValidationErrorEntry` 与必填 `errorEntries`。

- [ ] **Step 1: 写红测**

三例，标题都带 `A1`，装置见 spec §2.1。余额例必须先 `resolver.resolve.mockResolvedValue({ creditCost: 10, pricingRuleId: 'pr', modelId: 'm1', resolutionId: null, durationId: null })`，两个 `imageGen`，`credits: 3`。

- [ ] **Step 2: 跑红**

```bash
cd /d/flowweb/apps/api && pnpm exec vitest run src/modules/execution/validation.service.spec.ts
```

预期：新断言读到 `undefined`。

- [ ] **Step 3: 最小实现**

按 spec §1。成功返回 `errorEntries: []`。节点失败与余额失败都填 `errorEntries`。余额条目来自 `plans.map`。

- [ ] **Step 4: 跑绿**

同一命令。既有 `errors[]` 断言保持通过。

---

### Task 3: execute() 写投影

**Files:**
- Modify: `apps/api/src/modules/execution/execution.service.ts`（`if (!validationResult.valid)` 一段）
- Test: `apps/api/src/modules/execution/execution.service.spec.ts`

- [ ] **Step 1: 写红测并改既有 mock**

三例见 spec §2.1，标题都带 `A1`，调用都是 `service.execute('p1', undefined, 'default-user')`。

第二例（余额）mock 两条 `CREDIT_INSUFFICIENT` 条目（`n1`、`n2`），`prisma.generationIntent.findFirst` 按 `where.nodeId` 分派：`n1` 返回 `{ id: 'i-running' }`、`n2` 返回 null。断言只有 `n2` 被写、`n1` 零写入——这对应「plans 全集但要跳过他人正在跑的节点」（spec §0.3）。夹具里 `topology.getScope` 与 `topology.sort` 各返回两节点即可。

把 `should return error when validation fails` 的 mock 补上 `errorEntries: [{ nodeId: 'n2', error: '余额不足', errorCode: 'CREDIT_INSUFFICIENT' }]`（并让 `findFirst` 默认返回 null），否则新返回体没有 `errors[0]`。`prisma` mock 需要新增 `generationIntent.findFirst`（现有只 mock 了 `findUnique`）。

其余 `valid:true` 的既有 mock（`execution.intent.spec.ts:39`、`execution.security.spec.ts:28`、`execution.service.nodeIds.spec.ts:44`、`video-project.regenerate.spec.ts:90`、本文件 `:64/:479/:723`）**不用补** `errorEntries`：它们不进失败分支，而 `validateAll` 是 `vi.fn()` 不受 `ValidationResult` 结构检查。唯一要改的是上面那条 `valid:false`。

- [ ] **Step 2: 跑红**

```bash
cd /d/flowweb/apps/api && pnpm exec vitest run src/modules/execution/execution.service.spec.ts -t "A1"
```

预期：缺模型例与余额例因 `writeExecStatus` 未按句子调用而红。空 `nodeId` 例在实现前已经是零调用，记入 task 报告，它是守卫。

- [ ] **Step 3: 最小实现**

按 spec §2 的 `validationFeedSentence`、`findFirst` RUNNING 跳过与循环。返回体映射 `errorEntries`。

- [ ] **Step 4: 跑绿**

```bash
cd /d/flowweb/apps/api && pnpm exec vitest run src/modules/execution/execution.service.spec.ts
```

预期全文件绿。

---

### Task 4: 五面板

**Files:**
- Create: `apps/web/src/pages/canvas/components/nodes/config-panel/retryLabel.ts`
- Create: `apps/web/src/pages/canvas/components/nodes/config-panel/execErrorText.ts`
- Test: 同目录 `retryLabel.test.ts`、`execErrorText.test.ts`
- Modify: `ImageConfigPanel.tsx`、`ImageExtConfigPanel.tsx`、`TextConfigPanel.tsx`、`AudioConfigPanel.tsx`、`VideoConfigPanel.tsx` 及各自测试

- [ ] **Step 1: 纯函数红测**

用例见 spec §3.3。文件不存在时编译失败即红。

- [ ] **Step 2: 实现两个纯函数**

逐字按 spec §3.1、§3.2。`execErrorText` 不 import `@flowweb/shared`。

- [ ] **Step 3: 跑绿纯函数**

```bash
cd /d/flowweb && pnpm --filter @flowweb/web exec vitest run src/pages/canvas/components/nodes/config-panel/retryLabel.test.ts src/pages/canvas/components/nodes/config-panel/execErrorText.test.ts
```

- [ ] **Step 4: 接线**

Image、ImageExt：`RunButton` 的 `label`。

Text、Audio、Video：执行按钮的 `title` 与 `aria-label` 都换成同一表达式。漏掉 `aria-label` 会留下「剩 N 次」。

表达式：`retryLabelOf(entry) ?? (status === 'done' ? '重新生成' : '执行')`。判据分工按 spec §0.4（键缺决定是否显示次数，`attempts` 只供数值）。

错误行按 spec §3.2 的位置表插入：底部 `justify-between` 行的**下一行**、面板容器闭合之前。class 为 `text-xs text-red-400 mt-1`，`role="alert"`，文本 `execErrorText(entry) ?? submitError`。五个面板逐字相同。

行号参考（改动前）：Image 底部行 `:184`、ImageExt `:216`、Text `:244`、Audio `:243`、Video `:306`。插入后本文件各按钮行号下移 3 行，不触及 `measured-readers` 表（五个面板都不在该表内）。

- [ ] **Step 5: 组件测试**

五面板夹具与 nodeId 见 spec §3.3。Audio 先给 `buildState` 加上 `mockExecStatus`。Image 加余额句一例。

- [ ] **Step 6: 跑绿**

```bash
cd /d/flowweb && pnpm --filter @flowweb/web exec vitest run src/pages/canvas/components/nodes/ImageConfigPanel.test.tsx src/pages/canvas/components/nodes/ImageExtConfigPanel.test.tsx src/pages/canvas/components/nodes/TextConfigPanel.test.tsx src/pages/canvas/components/nodes/AudioConfigPanel.test.tsx src/pages/canvas/components/nodes/VideoConfigPanel.test.tsx
```

---

### Task 5: fake 物化短路

**Files:**
- Create: `apps/api/src/modules/artifact-core/fake-artifact.ts`
- Test: `apps/api/src/modules/artifact-core/fake-artifact.spec.ts`
- Modify: `apps/api/src/modules/artifact-core/artifact-commit.service.ts`
- Modify: `apps/api/src/modules/artifact-core/materialize-job.service.ts`
- Test: `artifact-commit.int.spec.ts`、`materialize.int.spec.ts`

- [ ] **Step 1: 纯函数红测**

spec §4.3 的 URL 与字节方向。模块不存在即红。视频字节按 `sniff.spec.ts` 的 `MP4_HEAD` 原样拷贝（36 字节），不要写成 32 字节。

- [ ] **Step 2: 实现 `fake-artifact.ts`**

正则、两类字节、`FAKE_VIDEO_NATURAL` 按 spec §4.1。图像字节抄 `artifact-commit.int.spec.ts` 的 `PNG_BUFFER`。视频字节抄 `sniff.spec.ts` 的 `MP4_HEAD`。模块不读环境变量。

- [ ] **Step 3: 跑绿纯函数**

```bash
cd /d/flowweb/apps/api && pnpm exec vitest run src/modules/artifact-core/fake-artifact.spec.ts
```

- [ ] **Step 4: commitImage 红测**

`vi.stubEnv('COLLAB_FAKE_AI', '1')`；`sourceUrl: '/mock/collab-fake-ai-image_1024x1024.jpg'`。断言 `fetchBuffer` 调用次数为 0、上传缓冲以 `89 50 4E 47` 开头、outcome `committed`。先跑，次数断言必须红。

- [ ] **Step 5: commitImage 短路后跑绿**

`fakeAiEnabled() && fakeImageBytes(params.sourceUrl)` 非 null 才替换下载。视频 URL 不替换；旗标为假时不替换。

- [ ] **Step 6: materialize 红测**

`vi.stubEnv('COLLAB_FAKE_AI', '1')`；公开方法 `materializeRow`。spy `probeNatural` 与 `runFfprobe`。断言见 spec §4.3。先跑必须红。

- [ ] **Step 7: materialize 短路后跑绿**

下载替换与 natural 替换按 spec §4.2，两处调用点各自判 `fakeAiEnabled()`。sniff 仍执行。

int 池需要 `DATABASE_URL`。没有库时该两例会 skip，在 task 报告写明，并仍以纯函数测试为已跑证据。

---

### Task 6: 付费队列门禁 + 补注册

**Files:**
- Create: `scripts/check-paid-queue-attempts.mjs`
- Create: `scripts/check-paid-queue-attempts.test.mjs`
- Modify: `apps/api/src/modules/worker-presence/worker-presence.module.ts`
- Modify: `apps/api/src/modules/execution/execution-daemon.module.ts`
- Modify: `scripts/verify-manifest.mjs`
- Modify: `scripts/verify-chain.test.mjs`

- [ ] **Step 1: fixture 测试**

导出扫描函数，入参为路径→文本。六例见 spec §5.4。先跑，脚本不存在即红。

```bash
cd /d/flowweb && node --test scripts/check-paid-queue-attempts.test.mjs
```

- [ ] **Step 2: 实现扫描**

规则见 spec §5.2。每个 `registerQueue` 实参都解 `name`。付费名字才求值 `defaultJobOptions`。

- [ ] **Step 3: 对真实仓库跑，预期红**

```bash
cd /d/flowweb && node scripts/check-paid-queue-attempts.mjs; echo EXIT=$LASTEXITCODE
```

预期退出码 1，输出包含 `worker-presence.module.ts` 与 `execution-daemon.module.ts`。把输出写入 task 报告。若退出码 0，门禁没看见重注册，停止并修扫描，不要进入补注册。

- [ ] **Step 4: 补四处展开**

按 spec §5.3 import 并展开已有 `EXECUTION_JOB_OPTIONS` / `AI_IMAGE_EDIT_JOB_OPTIONS`。

- [ ] **Step 5: 仓库跑绿，负控仍红**

```bash
cd /d/flowweb && node scripts/check-paid-queue-attempts.mjs
node --test scripts/check-paid-queue-attempts.test.mjs
```

- [ ] **Step 6: 入 verify 链**

位置与 `FAST_PREFIX_LEN` 见 spec §5.5。`BASELINE_IDS` 与 manifest 同步。步数注释改为 37。

```bash
cd /d/flowweb && node --test scripts/verify-chain.test.mjs
```

---

### Task 7: controllers 清单

**Files:**
- Modify: `apps/api/src/modules/collab/collab.module.spec.ts`

- [ ] **Step 1: 加断言与 import**

spec §6。先跑，当前数组下应为绿。

```bash
cd /d/flowweb/apps/api && pnpm exec vitest run src/modules/collab/collab.module.spec.ts
```

- [ ] **Step 2: 变异**

从 `collab.module.ts` 的 controllers 数组去掉 `CollabRestoreController`，同一命令必须红。然后：

```bash
git checkout -- apps/api/src/modules/collab/collab.module.ts
```

再跑为绿。两次输出写入 task 报告。

---

### Task 8: pgRestoreTolerant

**Files:**
- Create: `apps/api/src/test-utils/pg-restore-tolerant.ts`
- Create: `apps/api/src/test-utils/pg-restore-tolerant.spec.ts`
- Modify: `apps/api/src/modules/collab/collab-pg-backup-restore.int.spec.ts`（改为 import，删掉本地函数）

- [ ] **Step 1: 写四档红测**

spec §7。从 `./pg-restore-tolerant` import `makePgRestoreTolerant`。文件未导出时编译红。

- [ ] **Step 2: 移动函数**

函数体逐字。注释按 spec §7 改写，去掉 `errors ignored on restore`。int spec 调用点保持 `pgRestoreTolerant(bin, args)`，import 改为 `../../test-utils/pg-restore-tolerant`（int spec 在 `src/modules/collab/`，少一层会解析到不存在的 `src/modules/test-utils/`）。

不要放 `src/modules/collab/`：那会让 `check-collab-module-size.mjs` 的入锚纪律被触发（19 文件白名单 + 自测计数），而这是演练专用辅助，生产零引用。`test-utils/` 已被 `tsconfig.json` / `tsconfig.drill.json` exclude，`check-no-testutils-in-dist.mjs` 同向兜底。

- [ ] **Step 3: 跑绿默认池**

```bash
cd /d/flowweb/apps/api && pnpm exec vitest run src/test-utils/pg-restore-tolerant.spec.ts
```

- [ ] **Step 4: int 行为**

有 `DATABASE_URL` 与 `pg_restore` 时跑 `collab-pg-backup-restore.int.spec.ts`。否则在 task 报告写明：`pnpm verify` 的 api-test 不含 int 池。

---

### Task 9: 批 A 出口

- [ ] **Step 0: 文档入库（必须先于 verify）**

两份文档已在 Task 1 之前提交（`scripts/verify-chain.test.mjs` 第 ⑤ 条要求 plans/specs 无未跟踪 md）。若仍有未跟踪改动，先提交再进入 Step 1。

- [ ] **Step 1: 全量 verify**

```bash
cd /d/flowweb && pnpm verify
```

预期 37 步绿。负载族 flake 按 `gate-evidence/registered-flakes.md` 隔离复跑。不改阈值。

- [ ] **Step 2: 行号锚**

```bash
cd /d/flowweb && node scripts/check-collab-module-size.mjs && node scripts/check-collab-census.mjs
```

漂移则同批改锚。

- [ ] **Step 3: 定向补跑**

```bash
cd /d/flowweb/apps/api && pnpm exec vitest run src/modules/execution/validation.service.spec.ts src/modules/execution/execution.service.spec.ts src/modules/artifact-core/fake-artifact.spec.ts src/modules/collab/collab.module.spec.ts src/test-utils/pg-restore-tolerant.spec.ts
```

int 两例在 Task 5 已按库是否存在记录。

- [ ] **Step 4: 台账**

只有新 flake 才追加 `gate-evidence/registered-flakes.md`。

---

### Task 10: 批 B（本 plan 不执行）

1. `apps/` 与 `packages/` 落定后重跑六份 manifest（G1–G6a），`g1.commit` 移到该点。
2. `node scripts/check-gate-evidence.mjs` 为 PASS。
3. 另有「改档」指令后，才把 `scripts/production-charter.json` 的 `trafficTier` 改为 `production`。
4. `./deploy.sh full`，核 `/api/ready`、两 app、cron 三行。
5. `ALERT_SMS_TO` 要在 `/admin/ops` 保存一次后才会读到库里的值。
