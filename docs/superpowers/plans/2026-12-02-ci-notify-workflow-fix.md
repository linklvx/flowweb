# ci-notify 失败通知断链修复 Implementation Plan（v2）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修好 `.github/workflows/ci-notify.yml` 里读不到 webhook 载荷导致失败通知从未写出的断链，并加静态测试防它再次静默断掉。

**Architecture:** 先写会红的静态测试，再改一处 JS 表达式（`github.event.workflow_run` → `context.payload.workflow_run`）与一行矛盾头注，两者同一次提交；随后把新测试点名进 `scripts/verify-manifest.mjs` 的 `scripts-node-test` 步骤，让 `verify-chain` 的测试 ⑥ 由红转绿。

**Tech Stack:** GitHub Actions（`actions/github-script@v7`）、`node:test` + `node:assert/strict`、仓库既有 `verify-manifest.mjs` / `verify-chain.test.mjs` 门禁。

**Spec:** `docs/superpowers/specs/2026-12-02-ci-notify-workflow-fix-design.md`（v1）

## Global Constraints

- **只改一处产品表达式**：`.github/workflows/ci-notify.yml` 脚本正文 `const run = github.event.workflow_run;` → `const run = context.payload.workflow_run;`。其余脚本行一字不动。
- **`if:` 条件一字不改**（第 14-17 行）。`github.event.workflow_run.conclusion` / `.head_branch` 是 Actions 表达式上下文，由 runner 求值，正确。`failure` / `timed_out` / `cancelled` 三种结论 + `head_branch == 'master'` 都维持。
- **通知语义不变**：按 title 找单条 tracking issue，有则评论、无则新建；`cancelled` 的「可能为 concurrency cancel-in-progress 被新 push 取代」注记保留。
- **不加运行时兜底**：不做 `if (!run) return`。缺 payload 就让作业红——通知作业不挡合并，红着能被看见；静默 return 会把它变绿。
- **不回填历史**。错误用法至少从 `212a9d8a`（2026-10-18）起就在文件里；已观测到的失败全部在 2026-12-02。修复只保证「从此之后」。
- **静态测试只扫 `script:` 正文**，不扫整文件——整文件禁 `github.event.` 会把 `if:` 那几行正确代码一起判红。
- **TDD 顺序固定**：测试先落地并在未改的 yml 上跑红（① ② 红，自证与 ③ 绿），然后才改 yml 转绿，两者一次提交。不做事后补演红的步骤。
- **新测试文件必须点名进 `scripts/verify-manifest.mjs` 的 `scripts-node-test` cmd**。`scripts/verify-chain.test.mjs` 的测试 ⑥ 要求磁盘 `*.test.mjs` 集合与 cmd 列举 `deepEqual`，不点名即红。
- **`pnpm verify:fast` 不覆盖本批**：`FAST_PREFIX_LEN = 16`，`scripts-node-test` 是第 35 个 id，在 fast 之外。验收跑 `node --test` 两个文件；全量 `pnpm verify` 才含该步。
- **shell 口径**：实施环境是 Git Bash，命令按 POSIX 写；若在 PowerShell 复核，退出码用 `$LASTEXITCODE`（`$?` 在 PowerShell 是布尔值，不能当退出码），且不要依赖 `grep`。
- 不改 `ci.yml`（其 `github.event_name` 全在 Actions 表达式里，用法正确）；不改触发器；不改通知目标；不修 `actions/github-script@v7` 自身的 Node 20 弃用警告。

## Review Focus

1. **`if:` 被连带误伤**：静态测试若扫整文件，`if:` 里四行正确的 `github.event.workflow_run.` 会被判红——测试必须只截取 `script: |` 块体。
2. **空提取假绿**：正则没匹配到 `script:` 块时得到空串，`doesNotMatch` 恒真。必须先断言提取结果非空。
3. **`context` 字段误用**：正文允许的只有 `context.payload` 与 `context.repo`；`github` 是 Octokit（`github.event` 那类误用由第 1 条钉）。
4. **manifest 漏点名**：新测试文件落地后测试 ⑥ 会红，直到 cmd 里点了名——这是必经步骤，不是可选项。
5. **验收用错档位**：`verify:fast` 绿不代表本批跑过；必须直接跑两个 `node --test` 命令。

---

## File Structure

| 文件 | 责任 |
|---|---|
| `scripts/ci-notify-workflow.test.mjs`（新建） | 三条静态断言：正文无 `github.event.`、`run` 取自 `context.payload.workflow_run`、`context.` 仅允许两字段；含空提取自证 |
| `.github/workflows/ci-notify.yml`（改） | 脚本正文读 `context.payload.workflow_run`；第 12 行头注与现码一致 |
| `scripts/verify-manifest.mjs`（改） | `scripts-node-test` 的 cmd 点名新测试文件 |

---

### Task 1: 先写红测试，再改 workflow，一次提交

**Files:**
- Create: `scripts/ci-notify-workflow.test.mjs`
- Modify: `.github/workflows/ci-notify.yml:12`（头注）、`:23`（脚本正文）
- Test: `scripts/ci-notify-workflow.test.mjs`（自测）

**Interfaces:**
- Consumes: 无
- Produces: workflow 脚本正文含 `const run = context.payload.workflow_run;` 且不含 `github.event.`；`scripts/ci-notify-workflow.test.mjs` 导出四条 `node:test` 用例，被 Task 2 点名进 verify 链

**背景（实施者需要知道的）**：`actions/github-script@v7` 注入的 `github` 是 Octokit 客户端实例（有 `.rest` / `.paginate` / `.graphql`），**没有 `.event`**。webhook 载荷在 `context.payload` 上。当前脚本正文第 23 行读 `github.event.workflow_run`，在读取 `.workflow_run` 属性时即抛 TypeError（`Cannot read properties of undefined (reading 'workflow_run')`），`run` 从未赋值。

- [ ] **Step 1: 记录基线（改动前）**

Run: `git grep -n "github.event.workflow_run" HEAD -- .github/workflows/ci-notify.yml`

Expected: 五行，前四行是 `if:`（14-17），第五行是 `:23:            const run = github.event.workflow_run;`——**只有第 23 行要改，14-17 不动**。

- [ ] **Step 2: 写测试文件**

创建 `scripts/ci-notify-workflow.test.mjs`：

```js
// scripts/ci-notify-workflow.test.mjs —— ci-notify 失败通知脚本静态断言（node --test scripts/ 消费）
// 只扫 `script: |` 块体：`if:` 里的 github.event.workflow_run 是 Actions 表达式（runner 求值），正确用法。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW = path.join(ROOT, '.github/workflows/ci-notify.yml');

/** 截取 `script: |` 之后的块体（缩进更深的连续行），到块结束。找不到返回 ''。 */
function extractScriptBody(src) {
  const lines = src.split('\n');
  const start = lines.findIndex((l) => /^\s*script:\s*\|/.test(l));
  if (start < 0) return '';
  const baseIndent = lines[start].match(/^\s*/)[0].length;
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') { body.push(line); continue; }
    const indent = line.match(/^\s*/)[0].length;
    if (indent <= baseIndent) break;
    body.push(line);
  }
  return body.join('\n');
}

test('script 块体提取非空（正则失配会让下方断言恒真——自证）', () => {
  const src = fs.readFileSync(WORKFLOW, 'utf8');
  const body = extractScriptBody(src);
  assert.ok(body.length > 0, 'script: | 块体提取为空——提取器或文件形态漂移');
  assert.ok(body.includes('const run ='), `块体应含 run 赋值，实得:\n${body}`);
});

test('① 脚本正文不得出现 github.event.（github 是 Octokit 客户端，无 event）', () => {
  const body = extractScriptBody(fs.readFileSync(WORKFLOW, 'utf8'));
  assert.doesNotMatch(body, /github\.event\./, 'script 正文不得读 github.event.*（载荷在 context.payload）');
});

test('② run 必须取自 context.payload.workflow_run', () => {
  const body = extractScriptBody(fs.readFileSync(WORKFLOW, 'utf8'));
  assert.match(body, /const run = context\.payload\.workflow_run;/);
});

test('③ 正文的 context. 只允许 payload 与 repo 两字段', () => {
  const body = extractScriptBody(fs.readFileSync(WORKFLOW, 'utf8'));
  const fields = [...body.matchAll(/context\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
  assert.ok(fields.length > 0, '正文应至少使用一次 context.*（自证提取有效）');
  const bad = [...new Set(fields)].filter((f) => f !== 'payload' && f !== 'repo');
  assert.deepEqual(bad, [], `正文出现 context 上未允许的字段: ${bad.join(', ')}`);
});
```

- [ ] **Step 3: 对着未改的 yml 跑，确认 ① ② 红**

Run: `node --test scripts/ci-notify-workflow.test.mjs`

Expected: `tests 4`、`pass 2`、`fail 2`——**红的是 ① 和 ②**（正文仍含 `github.event.`、不含 `context.payload.workflow_run`）；**绿的是自证与 ③**（正文仍有 `const run =`，且现有 `context.repo` 在允许集内）。PowerShell 下用 `$LASTEXITCODE` 确认非零。

- [ ] **Step 4: 改脚本正文第 23 行**

把：

```js
            const run = github.event.workflow_run;
```

改为：

```js
            const run = context.payload.workflow_run;
```

缩进保持 12 个空格不变（与相邻行对齐，`script: |` 块内嵌在 `with:` 下）。

- [ ] **Step 5: 改第 12 行头注**

把：

```
    # v3：22 连败形态=6h 超时被 cancel（conclusion=cancelled/timed_out 非 failure）——只匹配 failure=治理缺口原样保留
```

改为：

```
    # v3：22 连败形态=6h 超时被 cancel——cancelled/timed_out 与 failure 一同通知（见下方 if:）
```

理由：现头注声称「只匹配 failure」，而紧邻的 `if:` 实际匹配三种结论，注与码矛盾。**只改注释，条件本身不动。**

- [ ] **Step 6: 同一条命令跑绿**

Run: `node --test scripts/ci-notify-workflow.test.mjs`

Expected: `tests 4`、`pass 4`、`fail 0`。

- [ ] **Step 7: 确认 `if:` 未被动到**

Run: `git diff .github/workflows/ci-notify.yml`

Expected: 只有两处 `-`/`+` 行——第 12 行注释、第 23 行表达式。`if:` 的四行（14-17）只出现在上下文里，无 `+`/`-` 前缀。

Run: `git grep -n "github.event.workflow_run" -- .github/workflows/ci-notify.yml`

Expected: 只剩 14-17 四行（工作树形态），第 23 行不再命中。

- [ ] **Step 8: 一次提交 workflow 与测试文件**

```bash
git add scripts/ci-notify-workflow.test.mjs .github/workflows/ci-notify.yml
git commit -m "fix(ci): notify 脚本读 context.payload.workflow_run（github 是 Octokit 无 event）+ 头注与现码对齐 + 三条静态断言"
```

**本步验收到此为止**：此刻 `scripts/verify-chain.test.mjs` 的测试 ⑥ 仍红（新测试文件在磁盘上、未进 manifest 列举）——那是 Task 2 的活，不在本任务验收内。

---

### Task 2: manifest 接线

**Files:**
- Modify: `scripts/verify-manifest.mjs`（`scripts-node-test` 步骤的 cmd 字符串）
- Test: `scripts/verify-chain.test.mjs`

**Interfaces:**
- Consumes: Task 1 的 `scripts/ci-notify-workflow.test.mjs`
- Produces: `pnpm verify` 的 `scripts-node-test` 步骤覆盖新文件；`verify-chain` 测试 ⑥ 由红转绿

**背景**：`scripts/verify-chain.test.mjs:123` 的测试 ⑥ 把 `scripts/` 与 `apps/api/scripts/` 下的 `*.test.mjs` 磁盘集合，与 `scripts-node-test` cmd 里列举的名字做 `deepEqual`。

**前置条件**：`docs/superpowers/plans/` 与 `docs/superpowers/specs/` 下不能有未跟踪的 md——同文件的测试 ⑤ 会判红，且会与 ⑥ 的红混在一起。本 plan 与 spec 必须先提交。核对命令：

Run: `git status --short -- docs/superpowers/plans docs/superpowers/specs`

Expected: 空输出。非空就先提交文档，再做本任务。

- [ ] **Step 1: 确认测试 ⑥ 红**

Run: `node --test scripts/verify-chain.test.mjs`

Expected: `fail 1`，失败消息含 `scripts/ci-notify-workflow.test.mjs`（磁盘有、cmd 未列）。

- [ ] **Step 2: 在 manifest 里点名**

在 `scripts/verify-manifest.mjs` 中 `id: 'scripts-node-test'` 那一条的 `cmd` 字符串里，把新文件按字母序插入——`ci-notify-workflow.test.mjs` 排在 `check-updated-at-triggers.test.mjs` 之后、`clear-bull-prefix.test.mjs` 之前：

```
… scripts/check-updated-at-triggers.test.mjs scripts/ci-notify-workflow.test.mjs scripts/clear-bull-prefix.test.mjs …
```

只加这一个文件名加它前面那一个空格，不改其它任何字符。

- [ ] **Step 3: 跑门禁确认绿**

Run: `node --test scripts/verify-chain.test.mjs`

Expected: `tests 11`、`pass 11`、`fail 0`（含 ⑤ 无未跟踪 md、⑥ 列举 ≡ 磁盘）。

Run: `node --test scripts/ci-notify-workflow.test.mjs scripts/verify-chain.test.mjs`

Expected: 两个文件全部通过（4 + 11 = 15 条）。

- [ ] **Step 4: Commit**

```bash
git add scripts/verify-manifest.mjs
git commit -m "chore(verify): scripts-node-test 点名 ci-notify-workflow 测试（测试 ⑥ 列举≡磁盘）"
```

---

## Self-Review

**1. Spec coverage**

| spec 节 | 任务 |
|---|---|
| §2 根因（`github` 是 Octokit、载荷在 `context.payload`） | Task 1 Step 2-4 |
| §3 不动的部分（`if:`/语义/幂等/注释/不回填/不加兜底） | Global Constraints + Task 1 Step 5、7 |
| §4 改 `context.payload.workflow_run` | Task 1 Step 4 |
| §5 头注与现码对齐 | Task 1 Step 5 |
| §6 三条静态断言 + 只扫 `script:` + 空提取自证 | Task 1 Step 2 |
| §7 manifest 接线（测试 ⑥ 驱动） | Task 2 |
| §8 非目标 | Global Constraints（不改 ci.yml/触发器/目标/不修 Node20 警告） |
| §9 验收 1-4 | Task 1 Step 6、Task 2 Step 3 |
| §9 验收 5（真实 CI 观察） | 出口门，见下方「出口验证」 |
| §9 验收 6（不回填） | Global Constraints |

**2. Step scan**：Task 1 的 Step 3 是真正的先红（对着未改的 yml），Step 6 是转绿，中间没有「改坏再改回」的补演步骤。Task 2 Step 1 是 ⑥ 的先红，Step 3 是转绿。每步一个动作、一个可检结果。

**3. Type consistency**：`extractScriptBody(src)` 在四条 test 里同名同义；`ROOT`/`WORKFLOW` 常量单点定义；`fields`/`bad` 局部变量不跨用例。

**4. Review Focus coverage**：五条各有对应——1→Task 1 Step 2 的 `extractScriptBody`（只扫块体）；2→自证 test；3→③；4→Task 2 Step 1 先确认红相；5→Global Constraints + Task 2 Step 3 的命令。

**5. Proportion**：两个任务、约 90 行新代码，与 spec 体量相称；测试全文给出是因为断言文本本身就是规格。

---

## 出口验证（人工门）

1. `node --test scripts/ci-notify-workflow.test.mjs` 绿（4 条）。
2. `node --test scripts/verify-chain.test.mjs` 绿（11 条）。
3. 全量 `pnpm verify` 绿（含 `scripts-node-test` 第 35 步）。
4. 推送后等下一次 master CI 结束：`ci` success → `ci-notify` **skipped**；`ci` failure/timed_out/cancelled → `ci-notify` **success** 且 tracking issue 出现新评论。**这是唯一能证明通知链路真的活了的验证**；静态测试只防回归。
