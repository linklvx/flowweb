# E33 客户端文档重建关闭 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 E33 从总目录的待做项收成关闭，并用撤销策略契约钉住「不自动重建」。

**Architecture:** 不增加运行时分支。`undo-policy` 增加冻结常量 `CLIENT_DOC_REBUILD = 'closed'`，契约测试锁住它和溢出策略。总目录改标题、导语和第 1 条，第 2 条整盘丢失不动。规格头注从 draft 改为 confirmed。

**Tech Stack:** TypeScript、Vitest、既有 `packages/shared` 契约测试。

**Spec:** `docs/superpowers/specs/2026-12-05-e33-client-rebuild-close-design.md`（用户 2026-12-05 已确认正文；执行时把头注改为 confirmed）

## Global Constraints

- 不改 `apps/web`。不实现按字节阈值、空闲或 `docBytes` 换 `Y.Doc`。
- 不调用 `keepItem`，不逐 struct 清 `keep`。
- 不改世代真空 `pendingGenerationReload`、终态/鉴权重建、Y5 回放超时丢弃该 `Y.Doc`。
- 不处理主机或整盘丢失。
- `CLIENT_DOC_REBUILD` 的值是 `'closed'`。`UNDO_OVERFLOW_ACTION` 保持 `'clear-whole-stack'`。
- 不提交。用户未要求 commit。

## Review Focus

- 常量被改成阈值策略：测试断言 `CLIENT_DOC_REBUILD === 'closed'`。
- 溢出策略被改成重建：同一测试断言 `UNDO_OVERFLOW_ACTION === 'clear-whole-stack'`。
- 总目录仍写「全仓无 E33 的 spec」或仍说两件都挂起：测试读总目录，断言关闭句在、这两句不在。
- 第 2 条整盘丢失被连带改掉：同一测试断言「主机/整盘丢失未设防」仍在。
- `apps/web` 开始引用 `CLIENT_DOC_REBUILD`：Task 1 的核对命令 `rg CLIENT_DOC_REBUILD apps/web` 必须无匹配。本计划不添加扫描测试，因为今天这条搜索已经是空的，写进去不会先红。

---

### Task 1: 撤销策略契约钉住关闭

**Files:**
- Modify: `packages/shared/src/collab/undo-policy.ts`（放在 `UNDO_OVERFLOW_FORBIDDEN` 之后）
- Test: `packages/shared/src/collab/undo-policy.spec.ts`

**Interfaces:**
- Consumes: 无
- Produces: `export const CLIENT_DOC_REBUILD = 'closed'`

- [ ] **Step 1: Write the failing test**

在 `undo-policy.spec.ts` 的 import 中加入 `CLIENT_DOC_REBUILD`。在现有「溢出策略」用例所在的 describe 内追加：

```ts
it('E33 关闭：CLIENT_DOC_REBUILD === closed，溢出仍是整栈 clear', () => {
  expect(CLIENT_DOC_REBUILD).toBe('closed');
  expect(UNDO_OVERFLOW_ACTION).toBe('clear-whole-stack');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @flowweb/shared exec vitest run src/collab/undo-policy.spec.ts`

Expected: FAIL，`CLIENT_DOC_REBUILD` 未导出。

- [ ] **Step 3: Add the constant**

在 `undo-policy.ts` 的 `UNDO_OVERFLOW_FORBIDDEN` 声明之后加入：

```ts
/** E33 客户端文档重建关闭（docs/superpowers/specs/2026-12-05-e33-client-rebuild-close-design.md）。
 *  禁止改成按字节阈值或空闲换 Y.Doc。回收 keep 的生产路径只有 UNDO_OVERFLOW_ACTION。 */
export const CLIENT_DOC_REBUILD = 'closed' as const;
```

`index.ts` 已有 `export * from './collab/undo-policy'`，不要改它。不要改 `apps/web`。

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @flowweb/shared exec vitest run src/collab/undo-policy.spec.ts`

Expected: PASS。

- [ ] **Step 5: 确认 web 未引用**

Run: `rg CLIENT_DOC_REBUILD apps/web`

Expected: 无匹配。

- [ ] **Step 6: 不提交**

### Task 2: 总目录销账与规格头注

**Files:**
- Modify: `docs/superpowers/specs/2026-10-06-canvas-yjs-arch-upgrade-review.md`（约 175–180 行的小节，以及第 1 行头注）
- Modify: `docs/superpowers/specs/2026-12-05-e33-client-rebuild-close-design.md`（仅头注）
- Test: `packages/shared/src/collab/undo-policy.spec.ts`

**Interfaces:**
- Consumes: 无（不读 `CLIENT_DOC_REBUILD`）
- Produces: 总目录关闭句；规格头注 `doc-status: confirmed`

- [ ] **Step 1: Write the failing test**

在 `undo-policy.spec.ts` 顶部增加 `import { readFileSync } from 'node:fs';`。追加一条用例，路径相对 `packages/shared`：

```ts
it('E33 关闭：总目录不再把重建写成待做，整盘丢失仍挂起', () => {
  const catalog = readFileSync(
    '../../docs/superpowers/specs/2026-10-06-canvas-yjs-arch-upgrade-review.md',
    'utf8',
  );
  const ruling = readFileSync(
    '../../docs/superpowers/specs/2026-12-05-e33-client-rebuild-close-design.md',
    'utf8',
  );
  expect(catalog).toContain('客户端 doc 重建**关闭**（2026-12-05');
  expect(catalog).toContain('2026-12-05-e33-client-rebuild-close-design.md');
  expect(catalog).toContain('主机/整盘丢失未设防');
  expect(catalog).not.toContain('全仓无 E33 的 spec');
  expect(catalog).not.toContain('这两件在本工程内被点名挂起');
  expect(ruling).toContain('doc-status: confirmed');
  expect(ruling).not.toContain('doc-status: draft');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @flowweb/shared exec vitest run src/collab/undo-policy.spec.ts`

Expected: FAIL，总目录仍含「全仓无 E33 的 spec」或「这两件在本工程内被点名挂起」，规格头注仍是 draft。

- [ ] **Step 3: 改两份文档**

规格头注改为：

```html
<!-- doc-status: confirmed | created: 2026-12-05 | confirmed: 2026-12-05 -->
```

总目录第 1 行头注的 `note` 末尾追加：`E33 关闭见 2026-12-05-e33-client-rebuild-close-design.md`。`verified_at: 2026-12-05` 不动。

小节「Y 系点名留下、无后续立项的两件」整段换成：

```markdown
### Y 系点名留下的两件（2026-12-05）：E33 关闭，整盘丢失仍挂起

Y7 收口后逐批核对的总账：E33 已关闭，见 [2026-12-05-e33-client-rebuild-close-design.md](2026-12-05-e33-client-rebuild-close-design.md)。整盘丢失仍挂起、没有后续批次。其余在册问题见 tech-debt.md（TD-26/27/34）与 Y6 §10.3/§10.4。

1. **E33** 客户端 doc 重建**关闭**（2026-12-05，[2026-12-05-e33-client-rebuild-close-design.md](2026-12-05-e33-client-rebuild-close-design.md)）。回收 `keep` 的生产路径只有撤销栈溢出时的整栈 `clear()`。禁止新增「字节超阈值或空闲就换 `Y.Doc`」的生产路径。若同一次会话在 `clear()` 之后 `encodeStateAsUpdate` 仍顶到单文档配额，另立批次；该批次只能在 `ready` 且没有未上行时重建，`local` 与未上行禁止进入。Y1c 已收掉的部分（`prompt` 迁 `Y.Text`、拒绝整键覆盖）维持。
2. **主机/整盘丢失未设防**：`gate-evidence/y7-cloud-disk-snapshot-policy.txt` 按「未开」登记（控制台策略未核实，缺证据按未设防计），`full-stack-backup.md` §5.3 同口径；Y7 只覆盖「磁盘还在」的误删、坏迁移、误 DROP。改判条件=控制台确认快照策略存在并把策略名、保留份数/周期、最近快照时间写进 `gate-evidence/` 新文件。
```

导语把「两件都挂起」改成「E33 已关闭、整盘丢失仍挂起」。这是计划补上的一句，避免标题已关闭而导语仍写挂起。第 2 条正文与现目录逐字相同。

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @flowweb/shared exec vitest run src/collab/undo-policy.spec.ts`

Expected: PASS（含 Task 1 的用例）。

- [ ] **Step 5: 不提交**
