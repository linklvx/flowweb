# T34 六份 manifest 重认证 第二轮（2026-12-03）

## 为什么有第二轮

第一轮（`output/t34-recert-2026-12-03/`）认证点 `107b0b70`。之后 `b724d029` 修了
`collab-compact-gate-wiring.int.spec.ts` 的两处全局作用域断言（在 `apps/` 下），
`git diff 107b0b70 -- apps packages` 变成 1 文件漂移 ⇒ 六份 manifest 失效，必须重认证。

## 跑批

- `steps.list` 43 条，其中 `g3-c15-runtime` 已改为存活承载面
  （local-yjs-store + deletegate + t21-barrier）——第一轮就改好，本轮继承。
- 结果：**43/43 全绿，0 失败**（第一轮是 42/43，唯一红是已退役文件）。
- G1 探针：`G1_COMMIT=b724d029 node scripts/g1-carrier-probe.mjs` → 11 cases 失败 0。

## 认证点

六份 manifest 的 `commit` = `b724d029`（当前 HEAD 的祖先，自它起 apps/packages 零漂移）。

`check-gate-evidence` → `PASS（dev-test）`：
G1(11c) G2(15c) G3(19c) G4(14c) G5(18c) G6a(18c) = 95 cases 全 pass、skipped 全 0。

注意：本目录的 `verify-full.log` 里 `[35/36] scripts-node-test` 有一次红，
原因是撰写中的 spec 文件当时尚未入库（`check-plan-census` 判据⑤「plans/specs 无未跟踪 md」）。
该文件入库后重跑见提交消息里的实测记录。
