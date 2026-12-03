# T34 六份 manifest 重认证跑批（2026-12-03）

## 判据（scripts/check-gate-evidence.mjs）

六份 `gate-evidence/g*.json` 各自：
- `skipped === 0`、`cases` 非空且全部 `status === 'pass'`、`invariants` 非空；
- `commit` 是 40-hex、是 HEAD 祖先、且**自该 commit 起 `apps/` 与 `packages/` 零漂移**（`git diff <commit> -- apps packages` 为空 = manifest 认证的就是最终代码）；
- 四份配套证据文件在位。

门在 `dev-test` 档下有违规时印 `red-honest` 并 exit 0（不阻塞开发流）；`production` 档 blocking。

## 认证对象

`107b0b70`（A3 义务代批 + admin-ops readdir 瞬时窗短批之后的 apps/packages 面）。
旧认证点 `1bbf078c` 对本 HEAD 漂移 774 文件。

## 跑批

- `steps.list`：43 条归组命令（按 manifest case 目标文件归组，整文件跑 ⊇ 逐 case `-t` 定向）。
- `runner.sh`：幂等（`ok/` marker 跳过），逐条 `bash -c` 不留管道吞码。
- 结果：**42 绿 / 1 红**。
- 唯一红 `g3-c15-runtime`：目标文件 `apps/web/src/stores/canvasCollabRuntime.t18.spec.ts` 已被
  `41c71d5d`「旧 per-tab 快照层整层退役（Y5 spec §0.1.1 撤旧层非迁移）」删除，其行为不在本 build。
- G1 探针：`G1_COMMIT=107b0b70 node scripts/g1-carrier-probe.mjs` → 11 cases（负控 N/V×7）失败 0，
  `gate-evidence/g1.json` 重写。

## G3-C15 改写（Ruling）

不删 case：`savedSeq 只由服务端持久化回执推进` 这条不变式仍在本 build 生效。
改指 Y5 之后的存活承载面：

```
cd apps/web && npx vitest run src/collab/local-yjs-store.spec.ts \
  src/collab/local-yjs-store.deletegate.spec.ts \
  src/stores/canvasCollabRuntime.t21-barrier.spec.ts
```

实跑 3 文件 43/43 绿。`g3.json` 的 `env.suite` / `env.scope` / `env.redEvidence` 同步勘正（保留历史红证据陈述，标注其对象已退役）。

**代价若错**：per-tab 快照层的双 tab 并集行为不再有专门断言——但那层已按 spec 删除，
旧断言若保留只会是跑不起来的死步。

## 门判定

`node scripts/check-gate-evidence.mjs` → `PASS（dev-test）`，exit 0。
六门：G1(11c) G2(15c) G3(19c) G4(14c) G5(18c) G6a(18c) = 95 cases 全 pass，skipped 全 0，
commit 全 = `107b0b70`，四证据文件在位。
