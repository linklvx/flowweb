<!-- doc-status: draft | created: 2026-12-02 | v1 初稿。正文是唯一有效规则，头注不复述正文 -->

# ci-notify 失败通知断链修复 设计 spec v1

> **一句话定义**：`ci-notify.yml` 是 master CI 失败时写 tracking issue 的配套工作流（非合并 gate）。它自 2026-12-02 起每次触发都抛 `TypeError: Cannot read properties of undefined (reading 'workflow_run')`，从未成功写过一条通知。本批只修这一处断链，并加一条静态测试防止它再次静默断掉。不改通知语义、不回填历史失败、不动 `if:` 条件。

## §1 为什么单独成批

`ci-notify` 不挡合并。错误用法至少从 `212a9d8a`（2026-10-18）起就在 `ci-notify.yml` 的脚本正文里，一直没被察觉；已观测到的 notify 作业失败都集中在 2026-12-02（`d967c8f4` 两次、`8d9da27c` 两次、`e80c2ad6` 一次，同签名 TypeError）。这类「失败通知自己失败」的缺陷，暴露面是「事故期间才发现」，所以修复要与治理一起做：**一处脚本修正 + 一条机器可查的静态断言**。

它不进已推送的 admin-ops 运维看板批（那批已推、已 CI 绿，范围冻结）。本批零产品代码，改动面为三处：`.github/workflows/ci-notify.yml`（脚本正文一行 + 头注一行）、新增 `scripts/ci-notify-workflow.test.mjs`、`scripts/verify-manifest.mjs`（点名单步进链）。

## §2 根因

`actions/github-script@v7` 注入的 `github` 是 **Octokit 客户端实例**：有 `.rest`、`.paginate`、`.graphql`，**没有 `.event`**。因此 `.github/workflows/ci-notify.yml` 脚本正文的第 23 行：

```js
const run = github.event.workflow_run;   // github.event === undefined ⇒ 读取 .workflow_run 即抛错，run 从未赋值
```

抛错就发生在第 23 行本身：读取 `workflow_run` 属性时即抛 TypeError，`run.run_number` 从未被执行到。CI 日志实证（run 46804996032 的 notify job 注解）：

```
failure | Unhandled error: TypeError: Cannot read properties of undefined (reading 'workflow_run')
```

**已核实不是其它形态**：`github-script` 把 webhook 载荷放在 `context.payload`。脚本里 `context.repo` 在同一对象的另一字段上被使用（第 26（两处）、31、33 行），说明 `context` 本身可用——但注意：**第 23 行抛错后脚本即中止，那几行本次失败日志里并未执行到**，它们只是既有代码，不是「已运行且正常」的证据。

## §3 不动的部分（明确边界）

- **`if:` 条件一字不改**。第 14-17 行的 `github.event.workflow_run.conclusion` / `.head_branch` 是 **Actions 表达式上下文**（由 runner 求值，不是 JS），该上下文里 `github.event` 是正确的 webhook 载荷。整文件禁 `github.event.` 会把这几行正确代码一起判红——所以静态测试只扫 `script:` 正文。
- 通知语义不变：`failure`、`timed_out`、`cancelled` 三种结论 + `head_branch == 'master'` 都通知。
- 幂等策略不变：按 title 找单条 tracking issue，有则评论、无则新建。
- `cancelled` 那条注释文案不变（"可能为 concurrency cancel-in-progress 被新 push 取代"）。
- 不回填 2026-12-02 已发生的历史失败。修复后只记录新失败。
- 不加运行时兜底（不做 `if (!run) return`）。缺 payload 就让作业红——通知作业不挡合并，红着能被看见；静默 return 会把它变绿，反而更难发现触发器坏了。

## §4 改动一：脚本正文读 `context.payload`

`.github/workflows/ci-notify.yml` 脚本正文第 23 行：

```js
const run = context.payload.workflow_run;
```

其余行不动。

## §5 改动二：第 12 行头注与现码对齐

现状头注与代码矛盾：头注说「只匹配 failure=治理缺口原样保留」，而紧邻的 `if:` 实际匹配 `failure`、`timed_out`、`cancelled` 三种。

改为如实描述：

```
# v3：22 连败形态=6h 超时被 cancel——cancelled/timed_out 与 failure 一同通知（见下方 if:）
```

只改注释，条件本身不动（§3 已声明）。

## §6 改动三：静态测试

新增 `scripts/ci-notify-workflow.test.mjs`（`node:test` + `node:assert/strict`，与仓库既有脚本测试同形态），三条断言：

1. **脚本正文不得出现 `github.event.`**。只扫 `script: |` 块体，**不扫整文件**——`if:` 里的 `github.event.workflow_run` 是正确用法，整文件禁会误判。
2. **`run` 必须从 `context.payload.workflow_run` 取**。断言正文含 `const run = context.payload.workflow_run;`。

提取 `script:` 块体的方式：读文件全文，正则截取 `script: |` 之后缩进更深的连续行（到块结束），得到正文再断言。测试同时断言提取结果非空（防「正则没匹配到 ⇒ 空串 ⇒ 断言恒真」的假绿——这是本仓库既有测试反复强调的自证要求）。

**防御性断言（顺带，同一文件）**：正文里出现的 `context.` 只允许 `context.payload` 与 `context.repo` 两种。这条不是本批根因——挡住的是 **`context` 上除 `payload` 和 `repo` 以外的字段**（`github` 才是 Octokit，那一类误用已由第 1 条 `github.event.` 负责）——但能挡住「下次在 `context` 上取错字段」这一类重演，成本一行。这是第 3 条，与上面两条合计三条。

## §7 接线：进 verify 链

新测试文件必须点名进 `scripts/verify-manifest.mjs` 的 `scripts-node-test` 步骤 cmd 字符串。

**已核实的约束**（纠正初稿的两处错误）：

- 光加文件**会**被既有门禁抓到。`scripts/verify-chain.test.mjs:62` 的正则是 `[A-Za-z0-9._/-]+\.mjs`——`.` 与 `-` 在字符类内，`scripts/ci-notify-workflow.test.mjs` **会**命中，该测试要求引用的文件存在（此方向无害）。真正卡住「磁盘上的测试必须写进 manifest」的是**同文件测试 ⑥**（`verify-chain.test.mjs:123`）：它把 `scripts/` 与 `apps/api/scripts/` 下的 `*.test.mjs` 磁盘集合，与 `scripts-node-test` cmd 里列举的名字做 `deepEqual`。新文件一落地，测试 ⑥ 就红，直到 cmd 点了它的名。所以本条接线是**必须**的，不是可选的。
- 「36 步 id 序列逐字相等」只比较 `id` 列表，加测试文件不改 id，因此不受影响。

## §8 非目标

- 不改 `ci.yml`（其 `github.event_name` 全部在 Actions 表达式里，用法正确）。
- 不引入 `workflow_run` 之外的新触发器。
- 不改 notification 的目标（仍是 issues API、同一 title、同一仓库）。
- 不修通知作业里的 `Node.js 20 is deprecated` 警告（`actions/github-script@v7` 自身的 action 版本问题，与本断链无关）。
- 不做历史失败回填。
- 不加运行时兜底分支。

## §9 验收

1. `node --test scripts/ci-notify-workflow.test.mjs` 绿（含空提取自证）。
2. 反向对照的**红**已在实现时对未修改的 yml 演示过：预期 tests 4 / pass 2 / fail 2，其中 ① ② 红。该证据记录在实现记录里，本验收不再重演（重演需手工改回再改回，有把修复留在工作树外的风险）。
3. `node --test scripts/verify-chain.test.mjs` 绿（36 步序列未变，测试 ⑥ 的列举集合与磁盘一致）。
4. **`pnpm verify:fast` 不够**：`FAST_PREFIX_LEN = 16`，`scripts-node-test` 是第 35 个 id，在 fast 之外——fast 绿不代表新测试或测试 ⑥ 跑过。验收直接跑第 1、3 条的两个命令；全量 `pnpm verify` 才包含 `scripts-node-test` 这一步。
5. 推送到 master 后，等下一次 master CI 结束：若 `ci` 为 success，`ci-notify` 应为 **skipped**；若 `ci` 为 failure/timed_out/cancelled，`ci-notify` 应 **success** 且 tracking issue 出现新评论。**这是唯一能证明"通知链路真的活了"的验证**，静态测试只防回归。
6. 错误用法至少从 `212a9d8a`（2026-10-18）起就在文件里；已观测到的失败全部在 2026-12-02。修复只保证「从此之后」，**不回填**这段历史。

## §10 风险与代价

- **风险**：`context.payload.workflow_run` 在某些触发器形态下可能缺字段。本批按 `workflow_run` 触发器编写，payload 契约由 GitHub 保证。若将来改触发器，该字段可能不存在——**那时应当报错而不是静默**（§3 已裁定不加兜底）。
- **代价**：多一个测试文件与一条 verify 链引用。相比「失败通知再次静默断掉」，这是必要成本。
