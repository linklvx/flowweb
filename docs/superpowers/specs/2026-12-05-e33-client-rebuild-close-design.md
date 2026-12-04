<!-- doc-status: confirmed | created: 2026-12-05 | confirmed: 2026-12-05 -->

# E33 客户端文档重建——关闭

把 E33 从「挂起、全仓无 spec」收成一条关闭裁定。以后改撤销或协作的人看到的是禁止自动重建，而不是一个待做的回收功能。

## 为什么关

`keep` 不进 update。刷新或把编码装进新 `Y.Doc` 再 apply，丢掉的是撤销栈里留住的已删结构。还在画布上的内容在 update 里，会留下。

自动重建的前提是已经同步且没有未上行。这和离线窗口相反。在 `local` 或还有未上行时换文档，会拆掉正在编辑的内容。Y5 ruling 第 19 行、Y5 spec §0.8、Y6 spec 第 8 行、Y7 spec §13 都因此不收 E33。

会话内暴涨的来源已经收掉：整串覆盖改成 `Y.Text`（Y1c T15），撤销栈超过 100 项整栈 `clear()`（`undo-policy.ts` 的 `UNDO_OVERFLOW_ACTION = 'clear-whole-stack'`，`canvasUndo.ts` 消费）。`clear()` 是公开 API 里唯一的 `keep` 释放口。同一份文档在 `clear()` 之后字节不回落，要降只能重建；现码没有这条生产路径。`docBytes` 只做遥测（`collab_telemetry_client_doc_bytes`），不触发换文档。

没有「`clear()` 之后同一次会话仍顶到文档配额」的测量。在这之前做自动重建，就是把 Y5 拒绝的路径做成功能。

## 目标

- 总目录不再把 E33 写成待做、也不再写「全仓无 E33 的 spec」。
- 撤销策略契约上多一个冻结值：客户端文档重建 = 关闭。改这个值，现有契约测试变红。
- 运行时行为不变：不换文档、不清栈、不改遥测。

## 非目标

- 不实现按字节阈值、空闲窗口或 `docBytes` 触发的换 `Y.Doc`。
- 不调用 `keepItem`，不逐 struct 清 `keep`。
- 不改这些已有的换文档路径：世代真空 `pendingGenerationReload`、终态/鉴权重建、Y5 回放超时丢弃该 `Y.Doc` 后用水合新文档。
- 不处理主机或整盘丢失（总目录第 2 件维持原句）。

## 反目标

在 `local`、未同步、或 `unsyncedChanges !== 0` 时替换正在编辑的 `Y.Doc`。

## 方案

1. **关闭并钉进契约（采用）。** 总目录改一句；`undo-policy` 增加冻结常量，测试断言它是 `closed`。不增加运行时分支。
2. **按阈值自动重建（否决）。** 没有配额测量。做错的时机会丢掉离线编辑和当前撤销栈。
3. **只在 `canvasUndo.ts` 加注释（否决）。** 总目录仍写着无 spec，下一次立项仍会把它当成洞。

## 确认后要改的两处

总目录 `docs/superpowers/specs/2026-10-06-canvas-yjs-arch-upgrade-review.md` 小节「Y 系点名留下、无后续立项的两件」：

- 标题改为「Y 系点名留下的两件（2026-12-05）：E33 关闭，整盘丢失仍挂起」。
- 第 1 条改为：E33 客户端 doc 重建**关闭**（2026-12-05，本 spec）。回收 `keep` 的生产路径只有撤销栈溢出时的整栈 `clear()`。禁止新增「字节超阈值或空闲就换 `Y.Doc`」的生产路径。若同一次会话在 `clear()` 之后 `encodeStateAsUpdate` 仍顶到单文档配额，另立批次；该批次只能在 `ready` 且没有未上行时重建，`local` 与未上行禁止进入。Y1c 已收掉的部分（`prompt` 迁 `Y.Text`、拒绝整键覆盖）维持。
- 第 2 条整盘丢失原文不动。
- 头注 `verified_at` 维持 2026-12-05，补一句：E33 关闭见本 spec。

`packages/shared/src/collab/undo-policy.ts`：

- 新增 `CLIENT_DOC_REBUILD = 'closed' as const`。注释指向本 spec，并写明禁止把它改成按阈值重建。
- `undo-policy.spec.ts` 先红后绿：断言该常量等于 `'closed'`，且 `UNDO_OVERFLOW_ACTION` 仍是 `'clear-whole-stack'`。

不改 `apps/web`。
