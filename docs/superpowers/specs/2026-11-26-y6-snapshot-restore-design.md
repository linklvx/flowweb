# Y6 快照与恢复能力（世代化维护）设计文档 v8

<!-- doc-status: confirmed | created: 2026-11-26 | confirmed: 2026-11-29 批末签收（用户签收通过、A–L 十二条裁定全维持；推送 `bfb9c8d9..ac1d3e48` 47 笔 + 4 笔 CI 修复，终态 CI run 162 五个必过 job 全绿）；唯一有效规则=§0（含 §0.4），§1 起为展开与依据，冲突处以 §0 为准；v8 = v7 正文 + §0.4 第六轮对齐；签收段=§10（三条运维口径勘正 / 两条「关闭不维持」已知问题 / 三件待办 / 一条工艺遗留） -->


- **日期**：2026-11-26。**基线**：master `bfb9c8d9`（Y5 三钉收尾批全闭环：CI run `45679592923` 五必过 job 全绿、`verify-chain --tier=full` 36/36、web 4359 passed、工作树干净）。
- **批次形态**：Y6 **单独启动**，不与 Y7 合并。Y7 挂起，启动条件改为「裸机部署拓扑定案之后另立」；「上线前」不再表示「首次上线之前」。
- **E33 归属**：客户端 doc 重建**不进 Y6**，总目录 §0.2 另立挂起项。Y6 只保留服务端机制定位。
- **验收口径**：批内闭环本机装置，服务器窗留批末外部门。本批**不改** charter 任何状态，**不**把 PITR 写成已重新启用；`full-stack-backup.md` 的「PITR 未启用」维持。COS 归档本体在外部门；批内只做本地 MinIO 同构。
- **v4 相对 v3 的八处实质变更**（历史记录——前三处=与现码对齐、保留；后五处=按现码改写；v5/v6 未推翻其中任何一条）：
  ① **恢复单位=快照行**保留：快照发布写 `encodeStateAsUpdate` 全量（`canvas-doc-update.repository.ts:896`）、换代快照同为全量（`:783-792`）、genesis 是种子字节；`readAt` 对中间缺行只做 seq 区间过滤、静默跳过（`:636-655`）。**但生产路径不再调用 `readAt`**（v3 借 `pgSeqAt = stateSeq` 把尾部配成空集，是在借该读路径「快照缺失折空重放」的副作用）——恢复只做 PK 点读。
  ② **新代 `stateSeq` 仍取换代时日志高水位**（`vacuumReplace:775-778` 的 `maxSeq`）保留；历史内容水位只记在维护行上。写低会让新帧落到 `seq > stateSeq` 之下，装载直接跳过。
  ③ **提交点仍是 `vacuumReplace` 那一个事务**保留：整表删增量、指针归零、`bindingsDirty=true`、提交后 4410 与 WAL 切代；`admitDocNameForGeneration` 已拒旧代名重连；单人团队与多人团队同走 `perm.resolve`（创建者 `:30` 与团队 OWNER `:36` 皆 `PROJECT_OWNER`）。
  ④ **门限失败方向反转**：段一（`count(*)`+`MIN(createdAt)`，不读 bytea）与段二（`SUM(octet_length)`，只在行数、行龄都没放行时跑）任一失败=**本轮不折**、计 `stats-error`、下轮再试。v3 的「失败照常折叠」作废——那会在库已不健康时把 worker 首 tick 的全量重放风暴从错误路径放回来。
  ⑤ **`baseBytes` 按指针读，不与 `aboveSeq` 共用参数**：compact 快照的 `snapshotRev` 与 `stateSeq` 同值（都等于当时 `pgSeq`），但换代/恢复之后指针是 `snapshotRev=0`、`stateSeq=maxSeq`。v3 用 `stateSeq` 去对 `snapshotRev`，每次换代后 `baseBytes` 恒 0、字节门退化为固定 128KiB。
  ⑥ **轮询改进程内 keyset**：两个扫描都 `projectId > cursor ORDER BY projectId LIMIT 50`，本批不足 50 时 cursor 回开头；cursor 不落库。并新增**维护关闸**：`CanvasDoc.maintenanceId IS NOT NULL` 的项目退出折叠候选 SQL、`resumePurges`、旧代扫描三处写路径，`maybeCompact` 在调 `repo.compact` 前把关闸一并判掉。
  ⑦ **恢复续跑的中止点移到 `run()` 入口**：`resumeActiveOnBoot` 调的是不带 `buildRebuildPayload` 的 `run()`，`REBUILDING` 在没有回调时走 `rebuildCanonical(hydrate)`（当前态）。只改 `derivePayloadForResume`（只在 `SWITCHING` 分支消费）挡不住「崩溃在 REBUILDING 的恢复在重启后续跑当前文档并换代」。判据用**代数**：`kind='restore'` 且 `CanvasDoc.generation < targetGeneration` → `ABORTED`（`reason='restore-resume-unsupported'`，解冻，代数不变）。
  ⑧ **通过条件落维护行 `restoreTargetHash`**：`DocAuditEvent` 180 天保留（`system-history.ts:112-113`）、同毫秒排序不定、排障可删。v3 把「恢复是否通过」放回审计 JSON——审计行被清或排序拿错时，已换代的恢复无法再通过、项目停在 FAILED 只读。改为在 v3 四列之外再加一列 `restoreTargetHash CHAR(64)`，`kind='restore'` 在换代前写入，`VERIFYING` 只比这一列。
- **立项输入**：三路只读普查 + 三轮外部评审（第一轮四条阻塞 B1-B4、第二轮四处必改、第三轮四项施工口径）+ 十九条裁定 + 总目录 Y6 行 + E 系裁决（E15/E19/E26/E33/E40/E62）。file:line 均为 `bfb9c8d9` 实测。

### v7 相对 v6 的六条改定（第五轮定死，v6 冲突处以此为准）

六条都是**现码控制流上的根因**：按 v6 原文施工，对齐抛错、校验失败、恢复后再删除、恢复与剪枝竞态，都会把项目留在只读闸上，或在节点已经回到画布之后仍退款。不另加表、不另加状态、不改资金锁序。

| 条 | 事项 | 现码会怎样 | 定案 |
|---|---|---|---|
| **A1** | **修好 `persistError`，取消绕行** | `:332-337` 是裸 `updateMany` + `.catch(() => {})`。`MaintenanceOperation` 在 `GUARDED_WRITE_MODELS` 内 ⇒ 测试态写门抛 `WriteLockRequiredError` 被吞，库行不变。接缝 24 只给损坏态另写一条持锁更新，**VERIFYING 失败（`:619`）与 `resume()`（`:693-696`）仍走坏写点** | `persistError` 先读 `projectId`，在 `lockProject` 事务里 `updateMany`，**删掉空 catch**；写失败就抛出，调用方不得报告「已 FAILED」而库行仍是原 stage。损坏态、VERIFYING 失败、DRAINING 超时、外层 catch 全走这一条。`resume()` 拨回 VERIFYING 的那次写同样持锁。用例 22/41 以**重新读库**为准 |
| **A2** | **代数未前进的失败落 ABORTED 并解冻** | 对齐或重建抛错逃出 `switchingStage`，掉进 `run()` 的 catch（`:634-638`）→ `persistError` 写 FAILED，**且 catch 不清 `frozen`**。此时库是干净的（`inTx` 在 `generation+1`、整表删除之后，事务已回滚），项目却停在只读闸上 | `vacuumReplace` 抛错且锁内代数仍 `< targetGeneration` ⇒ `switchingStage` 返回 `{ok:false, reason:'switch-tx-rolled-back'}`，`run()` 走现有 ABORTED 分支并解冻。恢复重建在调 `switchingStage` **之前**抛错 ⇒ 同样 ABORTED、解冻、`reason='restore-rebuild-failed'`。等价失败/缺行/schema 不符继续用 `{ok:false}` 不抛。**已提交（代数 ≥ target）的失败仍是 FAILED**，只许 resume 重跑 VERIFYING |
| **A3** | **退款判定放进资金事务（`lockBalance` 之后）** | v6 写「先开短事务判 ACTIVE → 再调 `drainRefundObligations`」：窗口里恢复可把节点翻回 ACTIVE，随后仍按「节点已删除」退款。且 `drainRefundObligations` 扫的是**全局 PENDING 队列**——节点已复活就整段 return 会把其它项目的退款一起饿死 | 资金事务首句仍是 `lockBalance`（`team-credit.service:433`）；**之后**按该笔意图的 `projectId + nodeId` 对 `NodeLifecycle` 当前行 `SELECT … FOR UPDATE`。当前行 `ACTIVE` ⇒ 这笔义务记 `SETTLED`，不把意图打 `FAILED`、不冲销冻结。`DELETED` 或无行 ⇒ 维持今天的 CAS 与冲销。**一批里只跳过这一笔**，后面照常收口。清扫器侧：当前行 ACTIVE 时跳过 `collectExecFinalize`，**仍调** `drainRefundObligations`。不把 `lockProject` 塞进资金事务 |
| **A4** | **墓碑去重带当前代，且与判定同事务** | `executeFeedTombstone:177-181` 去重只看 `projectId + kind + nodeId`，**不看代**。`foldEventsToSnapshot` 只折当代事件。恢复换代后旧代 `node.deleted` 还在；用户再删该节点时去重直接返回成功 ⇒ 新代 feed 没有墓碑，**执行徽章仍显示节点活着**（交付被 fence 挡住，feed 已经错了） | `FEED_TOMBSTONE` 与 `NODE_DELETED` 各自一把事务：第一句 `lockProject`，重读当前行；`ACTIVE` ⇒ 义务记 `DONE`，不写墓碑、不打 orphaned。`DELETED` 才执行原副作用。墓碑去重加 `generation = 当时 CanvasDoc.generation`。事件写入调 `appendEventInTx(tx)` 与判定同事务提交——`appendEvent()` 另开连接，看不到未提交的代数，也不能同生共死。同代「删除→撤销→再删除」去重是原有行为，本批不改 |
| **A5** | **关闸事务对目标快照 `FOR SHARE`** | `pruneSnapshots` 用 `NOT EXISTS` 保护未终态恢复目标行。请求事务顺序是「闸已写 → 点读快照 → create op」——在点读与插入之间剪枝事务看不见 op，把目标行删掉；请求随后提交，重建 404，操作 ABORTED | 四项校验里的 PK 点读改 `SELECT state, "stateHash", "schemaVersion", "stateSeq" … FOR SHARE`。**剪枝侧两段式**：先 `SELECT … FOR NO KEY UPDATE` 候选行（等锁 + 取新快照）、再单独 `DELETE`；单语句 `DELETE … NOT EXISTS` 在锁等待后不重判子查询（T7 PG16 实测）。prune 事务**首句 `lockProject`** 做项目级串行化——不同 `currentGeneration` 锚点的两笔 prune 否则会锁序倒置（40P01）。请求先提交 ⇒ 第二段新快照见 op 并保留该行；剪枝先提交 ⇒ 请求见缺行抛 404，闸一并回滚 |
| **A6** | **项目所有者能 resume** | 换代提交后哈希不符停在 FAILED（`maintenanceId` 仍在，重启会重新冻结）。`request()` 对「代数已 ≥ target 的 FAILED」返回 `FAILED_RESUME_REQUIRED`。现有 `POST …/maintenance/:projectId/resume`（`controller:55-62`）挂 `CollabAdminAuthGuard`，生产要 `COLLAB_ADMIN_TOKEN`——所有者把自己的项目锁死 | 恢复控制器增加 `POST …/restore/resume`，鉴权与另四个端点相同。只处理该项目**最新一条 `kind='restore'`**：代数已 ≥ target 且 stage FAILED ⇒ `resume()` 拨回 VERIFYING 再 `run()`；代数未前进 ⇒ 返回现有 `NEW_OPERATION_REQUIRED`（所有者换新幂等键走现成的 FAILED 接管）。**同键重放不论 op 已 COMPLETED/ABORTED/FAILED 都返回那一行、不再换代**；重试必须换键。并发双发撞 `idempotencyKey` 唯一约束 ⇒ 捕获后重读该行、按 `kind` 与四坐标对账，一致返回在档 op、不一致 `409 IDEMPOTENCY_PAYLOAD_MISMATCH` |

### 四轮已定、v7 维持（不再重开）

| # | 事项 | 定案（落点） |
|---|---|---|
| 16 | 恢复后对齐生命周期投影 | 算法零改动：期望集=快照里 `isFrameNodeTypeName` 为真的节点；缺/非 ACTIVE → 翻旧行 + 插新 ACTIVE 行 + fence ACTIVE；ACTIVE 但不在期望集 → 翻行 + 新 DELETED 行 + fence DELETED。同 `lockProject` 事务、历史行保留、`walSeq=0n`、零义务零 feed 零退款。**落点被 20 取代**（§3.3.10） |
| 17 | 删行栅栏落 DELETE | 调用方跳过只是优化。`purgeBelow` 两批 DELETE 各带 `maintenanceId IS NULL`；`pruneSnapshots` 排除未终态 restore 目标行（其余照常 K/N 收敛）；`hydrateWithRecovery` 调 compact 前读闸；`postSwitchActions` 的 prune 仍在提交后（§3.2） |
| 18 | 恢复 API 可用性 | 六项校验在闸 UPDATE 之后、op INSERT 之前且**必须抛错回滚**；`snapshotRev` 语法校验非法 400 不开闸；状态/取消走新控制器（`perm.resolve` OWNER/ADMIN），不复用挂 `CollabAdminAuthGuard` 的维护控制器。**坐标集被 22 扩为四项**（§3.3.1/§3.3.9） |
| 19 | 年龄门承诺 | 「该项目被扫到的那一轮，最老待折行已满 10 分钟就在这一轮折」；全库一圈上界 `ceil(候选数/50) × pollInterval`；候选 >50 无秒级 SLO；不加第二套按年龄排序；`stats-error` 不写 `lastCompactAt`（§3.2） |
| 20 | 对齐搬进换代事务 | 对齐在 `vacuumReplace` 的 `inTx`（代数 +1、增量整删、`lockProject` 仍持），期望集进锁前从重建字节算，`kind='maintenance'` 不跑。配套第二半=义务消费认当前行（§3.3.10 + §3.3.11） |
| 22 | `restoreConfirmGeneration` 落列 | 确认代=请求时 `CanvasDoc.generation`、快照代=快照所在代，从坐标推不出 ⇒ 落列并进 CHECK 与幂等四项对账（§3.3.1/§3.3.3） |
| 23 | 恢复重建不走装载读 | `kind='restore'` 的 REBUILDING 只 `readSnapshotRow` + `count`，不调 `loadForHydration`/`readConsistent`/`readAt`；VERIFYING 仍装载（看换代后活态）（§3.3.2/§3.3.6） |

### 施工接缝（v7 维持）

| 接缝 | 做法 |
|---|---|
| fence 写入 | 沿用 `upsertFencesInTx:176-181` 的 unnest 三数组 + `ON CONFLICT`；按 `nodeId` 去重后再写；期望集里要激活和要删除的节点互斥（一 id 至多一行） |
| 哈希 | `recordsOfHydration:398-411` 只吃 `state`/`updates`，不吃 `stateSeq`；两侧输入同形（重建字节 / 换代后活态读模型，`updates:[]`）；`timelines`/`threads` 腿天然进 hash 面 |
| 期望集类型 | `ReadonlySet<string>`，空集=有意义的「画布没有帧节点」；**只有 `kind='maintenance'` 传 `null` 才跳过**对齐 |
| 年龄门 | 承诺停在「被扫到的那一轮，最老行已满 10 分钟就折」；候选 >50 无秒级 SLO；不另做按年龄排序 |

**明确留下的结果**（v6 五条 + 一条细化）：①崩溃恢复粒度是保留下来的快照坐标（当代 top-K、旧代最近 N 代各一份），中间增量在 `purgeBelow` 之后没有独立恢复点；**更新日志的崩溃不丢，不在本批改口**。②执行记录、扣费、素材文件不随快照回到旧内容；已打成 `orphaned` 的投影行保持原样（对齐不去救回 `pending`）。③换一把幂等键对同一坐标再恢复会再换一代，内容仍是那一行。④候选超过 50 时年龄门只保证「扫到的那一轮已满 10 分钟就折」，无秒级承诺。⑤compact 发布事务语义不动；维护窗内 `compact` 仍可能在旧代多插一行快照，**由换代事务覆盖指针**、`purgeBelow` 的 DELETE 带 `maintenanceId IS NULL`。⑥`doc.vacuumed` 载荷不改，客户端认 4410 换代关闭；恢复与真空的区别留在 `RESTORE_TARGET` 审计行和 `kind` 列。

---

## §0 核心裁定（唯一有效规则）

### 0.1 范围六件

1. **compact 门限**：时间门降为「最小间隔」，新增**行数门 + 行年龄兜底 + 字节门（收益比自适应）**。
2. **快照保留 K/N**：当代 top-K、旧代最近 N 代各 top-1；修复旧代快照在零写入项目上永不收敛的缺口。
3. **C9 世代化恢复**：给定快照坐标驱动一次换代，新代内容=该快照行的可见态；复用九段维护状态机。
4. **可见态重建触发数字**：三档给数字；本批只做候选计数与巡检阈值，不新增第二个自动执行器。
5. **CanvasDocUpdate 表膨胀监控**：`pg_stat_user_tables` 三表 gauge + P1 阈值。
6. **容量模型（E19）+ 字节预算双口径声明**：纯脚本 + 文档。服务端只在 `repo.compact()` 成功返回前 observe 一个 histogram（§0.4-5），不改 `compact()` 的返回类型和发布事务。

### 0.2 四条基线勘正（目录原文与代码不一致）

| # | 目录原文 | 实测事实 | 处置 |
|---|---|---|---|
| ① | 「worker 隔离**实施化**」 | 已成立：`CollabCompactPoller` 只挂 `worker.module.ts:217`；api 侧仅 `COLLAB_ROLE==='all'` 补挂（`collab.module.ts:120`） | 写成基线，不重做；补 `role=all` 装配测试锚 |
| ② | 「保留 K 份（Y1c-1 已建 **K=1**）」 | 实为当代 **top-2** + 旧代各 top-1（`repository:1148-1175`），带 pin 豁免 | 在 top-2 上扩 K；下界 2 |
| ③ | 「带 schemaVersion/**state vector**/checksum」 | 五列在；**sv 列不在**（`preVacuumSv` 已随 Y1c T12 退役）；checksum 即 `stateHash` | 不补 sv 列；世代执法走 `docName` |
| ④ | 「worker 有 compact 全量指标」 | 指标**不对称**：`yjs_compact_*`/`yjs_doc_bytes*` 只由 api 路径产生 | 新增指标两侧都发 |

### 0.3 十八条纪律钉

1. **零 DDL 除一处**：门限与 K/N 走 env；restore 身份走 `MaintenanceOperation` 加 `kind` + 四坐标（`restoreGeneration`/`restoreSnapshotRev`/`restoreStateSeq`/`restoreConfirmGeneration`）+ `restoreTargetHash`（**唯一迁移**，additive nullable/default + 四条 CHECK）。`NodeLifecycle`/`DeliveryFence` **零 DDL**（§3.3.10 复用现有两表）。
2. **门限查询失败 → 本轮不折叠**（不是 fail-open 到折叠）：段一或段二抛错/超 2s → 计 `collab_compact_gate_total{result:'stats-error'}`，本轮跳过，写路径零影响，**不写 `lastCompactAt`**（下轮立刻可重试）。
3. **新 env 键必须带 `COLLAB_` 前缀**：`collab-env-single-source.spec.ts:53` 的正则只认该前缀 + `COMPACT_INTERVAL_MS` 一个历史例外。
4. **新代码优先落新文件**：`collab-persistence.service.ts`（1247/1247）与 `collab-doc-registry.service.ts`（1243/1243）行数余量**为零**；门限判据落新文件 `collab-compact-gate.ts`（入锚 18→19）、env 读面落 `collab-compact.config.ts`、投影对齐落新文件 `collab-restore-align.service.ts`，persistence 只留调用并同批抬锚。
5. **恢复只读快照行**：生产路径**不调 `readAt`**、不读任何增量尾。快照行缺行即 404，不做「缺行折空重放」。
6. **删行正确性只认 DELETE 自身谓词**：调用方跳过只是优化。`purgeBelow` 两批 DELETE 各带 `CanvasDoc.maintenanceId IS NULL`；`pruneSnapshots` 排除未终态 restore 的目标行。`repo.count(pid)` 当锁外栅栏才成立。
7. **续跑判据用代数不用段名**：`kind='restore'` 且 `generation < targetGeneration` → 提交点前 ABORTED；`generation >= targetGeneration` → 现有 roll-forward，不重建 payload。唯一的例外档=`stage='SWITCHING'` 且代数未前进（结构性不可达的损坏态）——转移表禁 `SWITCHING→ABORTED`，落 FAILED 只读等人工核对，**走修好的 `persistError`**（A1）。
8. **恢复重建不装载**：`kind='restore'` 的 REBUILDING 只 `readSnapshotRow` + `repo.count`；**不调 `loadForHydration`/`readConsistent`/`readAt`**。期望节点集从快照字节算。
9. **生命周期对齐与换代同一个事务**：对齐在 `vacuumReplace` 的 `inTx` 内做；期望集**进锁前**从重建字节算出（`ReadonlySet`，空集仍要跑）。`kind='maintenance'` 传 `null` 跳过。零义务零 feed 零退款。**不在 VERIFYING 做**。
10. **删除义务消费前认当前行**：三条义务的副作用事务第一句取项目锁、重读 `isCurrent` 行；`ACTIVE` → 记 `DONE` 零副作用，`DELETED` → 按今天逻辑。**退款的实际判定在资金事务 `lockBalance` 之后**（A3）：`ACTIVE` 则该笔 `SETTLED` 零资金动作、**不跳过整批 drain**。
11. **restore 请求失败必须抛错**：六项校验任一不过 → **抛 typed error 让事务回滚**；**不得用 `return { ok:false }`**（会提交孤儿闸）。
12. **本批不碰**：协作协议、客户端、`docName` 语义、`CanaryPin` 协议、`readAt`/`loadForHydrationAt` 签名与正文、compact 发布事务语义、维护 9 段与转移表、`compact()` 的四档 reason、`NodeLifecycle`/`DeliveryFence` 表结构、资金域「先 `lockBalance`」锁序。
13. **恢复换代是一次提交即整体可见**：代数、内容、生命周期当前行、fence 四者同事务落定。
14. **A1 `persistError` 必须真的落库**：先读 `projectId`、`lockProject` 事务内 `updateMany`、**无空 catch**；写失败就抛出。调用方不得报告「已 FAILED」而库行仍是原 stage。所有 FAILED 写入（损坏态、VERIFYING 失败、DRAINING 超时、外层 catch）与 `resume()` 的拨回 VERIFYING 全走持锁写。
15. **A2 提交点前的失败必须 ABORTED 且解冻**：`vacuumReplace` 抛错且锁内代数 `< target` ⇒ `switchingStage` 返 `{ok:false, reason:'switch-tx-rolled-back'}`；恢复重建抛错 ⇒ `reason='restore-rebuild-failed'`。两者都由 `run()` 走 ABORTED 分支 + `frozen.delete`。已提交的失败才落 FAILED。
16. **A4 墓碑去重带代且与判定同事务**：`FEED_TOMBSTONE`/`NODE_DELETED` 各自一把事务、首句 `lockProject`、重读当前行；墓碑去重加 `generation = 当时 CanvasDoc.generation`；事件写入用 `appendEventInTx(tx)`，**不用 `appendEvent()`**（另开连接，看不到未提交代数、不能同生共死）。
17. **A5 关闸事务锁住目标快照行**：四项校验的 PK 点读用 `SELECT … FOR SHARE`。**剪枝侧必须两段式**：先 `SELECT … FOR NO KEY UPDATE` 取候选并等锁、再单独 `DELETE`——单语句 `DELETE … NOT EXISTS` 在锁等待后不会重判子查询，`NOT EXISTS` 仍用语句起始快照（T7 PG16 实测，§3.3.1 A5）。**prune 事务首句 `lockProject`**：两笔锚点不同的 prune 会锁序倒置（40P01），项目级串行化是唯一解。
18. **A6 所有者能 resume**：恢复控制器加 `POST …/restore/resume`，鉴权同另四端点；只接代数已前进的 FAILED。同键重放不论终态都返回原 op、不换代；重试必须换键。同项目并发的对账主路径是关闸 `UPDATE` 的 **0 行分支**（`lockProject` 把同项目请求串行）；`P2002` 只兜「两笔都已过事务外 `findUnique`、且不共享同一把项目锁」的窗口。跨项目同键 = `IDEMPOTENCY_KEY_MISMATCH`，响应不含对方 `maintenanceId`。

### 0.4 第六轮对齐（v8 定死；下文及 plan 与本节冲突时以本节为准）

本节不新开范围、不加表、不分个人/团队入口。它只改掉 v7 正文和 plan v2 里会让实现或验收写反的句子。

1. **字节门用整数除法。** `ppm = round(minFoldRatio * 1_000_000)`，`threshold = max(minBytes, floor((baseBytes * ppm + 999_999) / 1_000_000))`。禁止 `Math.ceil(baseBytes * minFoldRatio)`。默认 `0.02` 时 `ppm = 20000`，8MiB 的阈值是 **167773**。`167772` 及「160KiB」都低于阈值。比例改成别的正数时仍走同一公式，不写死 `* 2 / 100`。§3.1 表里「8MiB 时阈值升为 160KiB」和 §4 用例 2 的「160KiB 以上是」以本条为准。
2. **旧代 DELETE 不碰当代。** 当代只删 `generation = current AND snapshotRev < MIN(top-K)`。保留窗是 `generation < current AND generation >= current - N`，各代留 `MAX(snapshotRev)`。更早是 `generation < current - N` 整代删。三条都带 pin 豁免和未终态 restore 目标行 `NOT EXISTS`。只写 `generation >= current - N`、不写 `< current`，会把当代收成一份，K 失效。
3. **幂等三路，一个对账函数。** 三处调用同一 `reconcileIdempotency`：同项目且 `kind` 与四坐标全同 = 返回该 op；同项目任一不同 = `IDEMPOTENCY_PAYLOAD_MISMATCH`；异项目 = `IDEMPOTENCY_KEY_MISMATCH`，响应不含对方 `maintenanceId`。①事务外 `findUnique` 是**已提交重放**的快路径，规则同上。现码 `request:208-214` 只比 `projectId` 就返回，会把「同键不同载荷」放成成功。已提交后再 `request` 打的是这条，**打不到 0 行分支**。②同项目后到者只有在 `findUnique` 未见行时才进 **0 行分支**（键相同走对账，键不同才走 FAILED 接管）。③`create` 撞 `P2002` 后重读，规则相同；重读不到行 = `PROJECT_NOT_FOUND`。用例 45③④ 的编舞：旁路连接先持 `lockProject`，两个 `request` 都已走过 `findUnique`（未见行）并阻塞在锁上，再释放旁路锁。「先提交再重放」只证明快路径。跨项目同键只打 ① 和 ③。0 行分支里的 `projectId` 比对留一行守卫，不为它拆掉 `lockProject`。
4. **A2 只有一条写路径。** `switchingStage` 把 `vacuumReplace` 的非 `vacuumRowsDrifted` 抛错收成 `{ok:false, reason:'switch-tx-rolled-back'}`，由 REBUILDING 段现有 `!sw.ok → ABORTED + frozen.delete` 处理。其余未预期抛错（含换代前的 `restoreTargetHash` 独立事务）进 `run()` 外层 catch，按**库内**事实分档：`readCanvasDocHead` 的代数，加上 `readStage` 的 stage（用库内 stage，不用循环变量）。`kind='restore'` 且代数 `< target` 且库内 stage ≠ `SWITCHING` → `advance(ABORTED)` + `frozen.delete`，`detail.reason='restore-rebuild-failed'`，原始 message 进日志。库内 `SWITCHING` 且代数未前进 → `persistError` FAILED。代数已 `≥ target` → FAILED，`frozen` 保留，只许 resume。`kind='maintenance'` 保持今天的 FAILED。不在 `buildRestorePayload` 外包第二层 catch 去写 ABORTED。§3.3.8⑧「不掉进外层 catch」作废。
5. **新指标发在 `repo.compact()` 成功返回前。** GC 壳判定与 `yjs_snapshot_bytes_per_live_node` 使用函数内的 `tombstone`、`newSnapshot.length`、`temp.getMap('nodes').size`，写在成功 `return` 之前（`temp.destroy()` 在 `finally`）。四档失败不发。不改 `compact()` 返回类型。`maybeCompact` 不发这两项；worker 直调 `repo.compact`，两侧自然对称。§3.4「落在 `persistence:754-755`」作废。§0.1 第 6 条的脚本仍是纯读；histogram 只是这一处 observe。`collab_restore_total` / `collab_restore_duration_seconds` 在 `run()` 的 restore 终态返回点各记一次（`completed` / `aborted` / `failed`），时长从本次 `run()` 进入算起。
6. **用例 40 的装载次数。** REBUILDING：`loadForHydration`、`readAt`、`readConsistent`、`loadForHydrationAt` 全部 0 次。EXPORTING：`loadForHydration` 1 次（活态审计，不参与通过判定，本段零改动）。VERIFYING：`loadForHydration` 1 次。§4 用例 40「只在 VERIFYING 调用一次」作废。
7. **对齐不保留表外脏行。** `frameNodeIdsOf` 只用 `isFrameNodeTypeName`。`alignLifecycleProjectionInTx` 不写类型过滤。`needDeleted` = 当前 `ACTIVE` 且不在期望集。`NodeLifecycle` 没有 type 列；手工插入的非帧 `nodeId` 当前行会被收成 `DELETED`。投影的含义是当前可交付帧集合，不为脏行留第二套过滤。用例 35⑧按「该行变为 DELETED，且期望集不含该 id」断言。
8. **清扫器先提交再进资金事务。** `executeExecFinalize` 用一把短事务（`lockProject` → 读当前行 → 提交）。提交之后：当前行 `ACTIVE` 则跳过 `collectExecFinalize`，**仍调用** `drainRefundObligations`。持有 `lockProject` 期间禁止进入资金事务。退款是否零资金动作，只在 `drainRefundObligation` 里、`lockBalance` 之后的 `NodeLifecycle … FOR UPDATE` 判定。§9 第 21 条登记的 TOCTOU 窗口关闭。
9. **最小间隔早退要计数。** `maybeCompact` 与 poller 在查库之前用 import 的 `COMPACT_INTERVAL_MS` 早退，并计 `collab_compact_gate_total{result='interval'}`，此轮 `readCompactFoldHead` 零调用。config 不读 `COMPACT_INTERVAL_MS`。census ㉒ 是 config 文件七键各一次（§8.3）。§3.1「census 计数 6」作废。无 `CanvasDoc` 行时 `readCompactFoldHead` 返回 `null`，调用方跳过，不计 `stats-error`。
10. **§3.3.5 判据块只对 boot 续跑生效。** `run()` 新增 opts `entry?: 'boot'`，代数判据块仅在 `entry === 'boot'` 时生效；`resumeActiveOnBoot` 传标记，恢复控制器 POST/resume 不传。新鲜恢复从 REQUESTED 走到 COMPLETED（§3.3.9/用例 40）不受判据拦截。§3.3.5 伪码块的字面（无 entry 标记）作废，动机段不变。

---

## §1 范围与非目标

**做到**：§0.1 六件。

**不做**：
- **COS 归档本体**（外部门；批内只做本地 MinIO 同构）
- **PITR 启用与 charter 状态变更**（外部门）
- **E33 客户端 doc 重建**（总目录另立）
- **多实例**（Y7）
- 快照表分区、`CanvasDocUpdate` 归档表、TTL 扫描
- `state vector` 列复活 / `preVacuumSv` 复活
- 「回到历史坐标并继续用旧 generation」（CRDT 并集无法回滚）
- 客户端 `keep` GC 面（E26 已落；只做口径声明）
- **客户端任何改动**（`flowweb:yjs:<uid>:<pid>:g<generation>:...` 已按代隔离；干净客户端换代后开新库从服务端水合，脏库走 hold 不并回）
- **恢复对快照字节做 schema 迁移**（快照行 `schemaVersion` 不符直接拒，不做字节迁移）

---

## §2 基线快照（现状锚，`bfb9c8d9` 实测）

### 2.1 compact 管线

| 锚点 | 事实 |
|---|---|
| `repository:841` | `compact(projectId, opts?)`；成功七字段 / 失败 `{compacted:false, reason:'abandoned'\|'empty'\|'miss'\|'gate-frozen'}`（**四档冻死，本批不增**） |
| `:850-857` | ⓪ OpsGate 授权读 |
| `:858-868` | ① 授权读三元组 `{g, pg, rev0}` + 指针快照 `stateSeq0`；`pg<=stateSeq0` → `empty` 早退 |
| `:870-898` | ② 前缀重放（`PAGE_ROWS=500`）+ `tombstone = encodeStateAsUpdate(temp, SV(temp))`（`:897`） |
| `:900-945` | ③ 发布事务（`FOR SHARE` → fence → `FOR UPDATE` → 三元组 CAS → INSERT 快照 `ON CONFLICT DO NOTHING` → 指针 + `purgeBelowSeq`）；预算 `5s/2s` |
| `:947-967` | ④ **发布事务之外** `purgeBelow`（`PURGE_BATCH_ROWS=500`）→ `pruneSnapshots` → `dischargePurgeObligation`；失败只 WARN |
| **锁面** | `compact()` 发布事务**不拿 `lockProject`**（advisory 只在 `appendBatch` 约 `:249` 与 `vacuumReplace` 约 `:727`）；发布事务只拿 gate 行与 doc 行。**例外（Y6 T7 起）：`compact()` 成功路径会调 `pruneSnapshots`，其事务首句取 `lockProject`**——只做项目级串行化（消跨锚点锁序倒置），不改发布事务本身的锁面 |
| `:1142-1177` | `pruneSnapshots`：当代 `rev < MIN(top2)`；旧代 `rev < MAX(同代)`；两式带 pin 排除；`:1176` `void currentRev` |
| `:1198-1211` | `resumePurges` **只扫 `purgeBelowSeq IS NOT NULL`**，逐 doc `purgeBelow`+`pruneSnapshots`+`dischargePurgeObligation` |
| `:619-621` | `count(projectId)` = `prisma.canvasDocUpdate.count({where:{projectId}})`，**生产零调用方**（死代码转活） |
| `persistence:27` | `COMPACT_INTERVAL_MS = Number(env) \|\| 60_000` |
| `persistence:740-757` | `maybeCompact`：唯一判据 `now - lastCompactAt < COMPACT_INTERVAL_MS`；仅成功开新窗；成功后 confirm spool 帧 |
| `persistence:152` + `:272-274` | api 侧 `lastCompactAt` + `seedCompactBaseline`（装载首步播种） |
| `persistence:434-440` | `maybeCompact` 调用点已有 try/catch → WARN + `yjsStoreCompactFailureTotal`，不抛 |
| `poller:22` | `COMPACT_POLL_INTERVAL_MS = Number(process.env.COMPACT_POLL_INTERVAL_MS) \|\| 60_000`（**不在 zod、不在 `apps/api/.env.example`**） |
| `poller:24` | `COMPACT_POLL_BATCH = 50`（不可 env） |
| `poller:39` | poller 自有 `lastCompactAt` Map，**无播种** |
| `poller:93-101` | 候选 SQL：`WHERE EXISTS(seq<=pgSeq LIMIT 1) ORDER BY projectId ASC LIMIT 50`——无时间谓词、**无游标、无 OFFSET** |
| `poller:103-107` | 时间门在 SQL 之后逐候选内存判定；跳过计 `skipped-gate`（grep 确认零外部消费方） |
| `persistence:24` | 唯一历史残留：注释提及 `原 COMPACT_THRESHOLD=32`；无活常量逻辑 |

### 2.2 快照与保留

| 锚点 | 事实 |
|---|---|
| `schema.prisma:943-958` | 九列 + PK `(projectId, generation, snapshotRev)`；`stateHash CHAR(64)`；**无二级索引** |
| 生产写入点 | 三处：genesis upsert（`canvas-doc-genesis.ts:61-74`）、compact 发布（`repository:925-930`）、vacuum 换代 `(g+1, rev0)`（`repository:783-792`） |
| 坐标关系 | compact 快照：`snapshotRev = stateSeq = 当时 pgSeq`；换代/恢复后指针行：`snapshotRev = 0`、`stateSeq = maxSeq`（旧代日志高水位） |
| 全仓 grep | `CanvasDocSnapshot` **零 UPDATE**；`stateHash/vacuumEpoch/schemaVersion/createdAt` 生产读路径零消费（**恢复是第一个消费者**） |
| `repository:754-761` | 漂移守卫：`findMany({where:{projectId}})` → `liveRows.length !== expectedRowCount` → throw（**全项目行数，不限代**） |
| `repository:775-778` | 新代快照 `stateSeq = maxSeq`（有行=末行 seq；零行=指针快照 stateSeq） |
| `repository:783-792` | 新代快照 `(g+1, rev0)` 写入；`stateHash=sha256(state)` |
| `repository:797` | `purgeBelowSeq = null` ⇒ `resumePurges` 不再扫该项目 |
| `repository:801` | `tx.canvasDocUpdate.deleteMany({where:{projectId}})` 整项目删除 |
| **缺口 A** | `vacuumReplace` 不调 `pruneSnapshots` + `purgeBelowSeq=null` ⇒ 零写入项目的旧代快照按代线性累积 |
| 历史坐标读面 | `readAt(pid,g,rev,pgSeqAt)`（`:623-657`）、`loadForHydrationAt`（`:659-692`）。**均只读，签名不动** |

### 2.3 恢复缝的关键事实（B1 的证据 + 第二轮否决 `readAt` 复用的依据）

| 锚点 | 事实 |
|---|---|
| `repository:636-655` | `readAt` 循环谓词 `seq > cursor AND seq <= pgSeqAt ORDER BY seq LIMIT 500`——**中间缺行静默跳过，无连续性断言** |
| `repository:639-641` | `const state = snap?.state ?? null`；快照行缺失时**静默折空 state 从 cursor=0 全量重放**——这是读路径的容错设计，不是恢复语义 |
| `repository:647-650` | 尾页推进以「本页末 seq」为 cursor，**不校验 page 数与 seq 连续性** |
| `persistence:746` → `repository:955` | compact ④ `purgeBelow` 删 `seq<=belowSeq` 前缀 |
| `repository:801` | 换代整项目删增量 |
| 结论 | ①「旧快照 + 后来的残留尾」= 缺口 A 型拼接，Yjs 当成合法合并、零报错；②`pgSeqAt=stateSeq` 让尾谓词恒空，但**快照行必须存在**这件事被 `?? null` 兜底掩盖。恢复因此改为**独立 PK 点读**（§3.3.2） |

### 2.4 维护状态机

| 锚点 | 事实 |
|---|---|
| `maintenance.ts:22-47` | 9 主段 + 2 终态；`SWITCHING` 唯一不可回退；`ABORTED` 仅其前可；终态无出边 |
| `schema.prisma:981-999` | `MaintenanceOperation`：`stage/sourceGeneration/targetGeneration/cutoffPgSeq/idempotencyKey @unique`；**无 kind、无坐标列、无 targetHash** |
| `service:203-207` | `request({source:'rest'\|'cli'\|'vacuum'})`——**`source` 只进审计 payload 与指标标签，不落 op 行**（`:259/:277`） |
| `service:226-282` | 关闸事务：`lockProject`+`fenceProject`+`UPDATE CanvasDoc SET maintenanceId WHERE maintenanceId IS NULL RETURNING generation,pgSeq,schemaVersion`；0 行分三支（FAILED 接管 / 孤儿 / 在档） |
| `service:252/:270` | 两处 `maintenanceOperation.create`（FAILED 接管档 / 常规档） |
| `service:374-387` | EXPORTING：`loadForHydration` → records → `exportHash` → `DocAuditEvent{stage:'EXPORTING',exportHash}` |
| `service:487-502` | VERIFYING：`findFirst orderBy createdAt desc`，**仅当 `payload.stage==='EXPORTING' && exportHash!=null` 才比对** |
| `service:420-432` | `rebuildCanonical`：`updateRowCount: hydrate.updates.length`（**装载尾长度，不是全项目行数**） |
| `service:474-484` | `postSwitchActions`：close 4410 + 切 WAL + 释放常驻 + 失效缓存 + `bindingBackfill.enqueue`（**不 prune**） |
| `service:505-645` | `run()`：读 op → 单飞 → 段循环；`REBUILDING` 无回调时走 `rebuildCanonical(hydrate)`（`:575-588`） |
| `service:649-661` | `derivePayloadForResume`：**只被 `SWITCHING` 分支消费**（`:605`）；`generation>=target` → 空 payload |
| `service:718-728` | `resumeActiveOnBoot`：非终态行重 freeze + `void this.run(op.maintenanceId)`（**不带任何 opts**） |
| `shrink.service:331-349` | vacuum 委托 `run`（`drainBudgetMs: VACUUM_QUIESCE_TIMEOUT_MS`、`onDrainTimeout:'abort'`）；payload 同样返回 `updateRowCount: hydrate.updates.length` |
| `scope-column.registry.ts:36-68/:120-129` | `MaintenanceOperation` 在 `PROJECT_COLUMN_MODELS` 与 `GUARDED_WRITE_MODELS` 内（加列触 schema 闭包门；op 行写点须在 `lockProject` 事务内） |

### 2.5 生命周期投影（恢复必须对齐的面）

| 锚点 | 事实 |
|---|---|
| `lifecycle-observer:190-210` | `deriveSeedWrites`：presence 里 `isFrameNodeTypeName` 为真者——**已在册**节点只产 fence 重对齐（`fenceSeq=cur.lifecycleSeq`、`state=cur.state`），**不写 lifecycle 行、不把 DELETED 翻回 ACTIVE**；未注册节点产新行（`walSeq=0n`）+ fence ACTIVE |
| `lifecycle-observer:127-137` | `evaluateDeliveryFence`：无 fence 行 → `unregistered` 丢弃；`fence.state !== 'ACTIVE'` → `node-deleted` 丢弃；`current.lifecycleSeq !== fence.fenceSeq` → `fence-stale` 丢弃。**三档都是丢弃不退款** |
| `lifecycle.ts:42-43` | `NODE_LIFECYCLE_STATES = ['ACTIVE','DELETED']` 二值；无第三态 |
| `lifecycle.ts:60-62` | 当前行 partial unique：`UNIQUE(projectId,nodeId) WHERE isCurrent`（migration `:2016` 实存）；历史行保留 |
| `lifecycle.ts:84-89` | 语义四则：delete 已删=no-op 不二次退款；undo 重建=新 lifecycleSeq+ACTIVE 新行；delete+restore 同帧=两行 |
| `lifecycle-observer:159-163` | `nextSeqBase` = per-project `MAX(lifecycleSeq)+1`（无 DB sequence，单写者=actor flush 临界区） |
| `lifecycle-observer:176-181` | `upsertFencesInTx`：`INSERT … ON CONFLICT (projectId,nodeId) DO UPDATE SET fenceSeq/state` |
| `runtime-feed:314-325` | `foldEventsToSnapshot`：`if (e.generation !== generation) continue`——**执行徽章随换代清空**是现有行为 |
| `frame-effects.ts:24-31` | `FRAME_EFFECT_NODE_TYPE_VOCABULARY = VIDEO_WORK_NODE_TYPES`；`isFrameNodeTypeName`（`:28`）引用同一常量（非第二份清单） |
| `schema.prisma:1229-1252` | `NodeLifecycle`（PK `(projectId,nodeId,lifecycleSeq)`，`isCurrent` 索引）与 `DeliveryFence`（PK `(projectId,nodeId)`）——**两表都不带 generation** |
| `scope-column.registry.ts:50-51` | 两表均在 `PROJECT_COLUMN_MODELS`（C 档，erasure 批删收编）；都**不在** `GUARDED_WRITE_MODELS` |

### 2.5b 删除义务消费面（换代与投影之间的第三条链路）

| 锚点 | 事实 |
|---|---|
| `lifecycle-obligation.sweeper.ts:104-149` | `claim()`：`SKIP LOCKED` 租约批，`kind IN ('FEED_TOMBSTONE','NODE_DELETED','EXEC_FINALIZE')`，**claim 时零生命周期读** |
| `:153-158` | `execute()` 按 kind 分派三条执行器——**每条都是副作用直调，无 `isCurrent` 重读** |
| `:173-192` | `executeFeedTombstone`：`RuntimeEvent` 同 `(pid,nodeId,kind='node.deleted')` 去重 → `feed.appendEvent(pid,'node.deleted',...)`；`lifecycleSeq` 取 `(pid,nodeId,walSeq)` 行。**代由 `appendEventInTx` 决定** |
| `runtime-feed.service.ts:124-147` | `appendEventInTx` ① `SELECT generation, pgSeq FROM CanvasDoc`——**用当时读到的代**落 `RuntimeEvent.generation`。换代已提交 ⇒ 墓碑落在新代 |
| `runtime-feed.service.ts:314-325` | `foldEventsToSnapshot` 只折 `e.generation === generation` 的事件——新代墓碑会进新代投影 |
| `:195-206` | `executeNodeDeletedCleanup`：`artifactProjection.updateMany({state: pending/projecting} → orphaned)` + `reconciler.requestReconcile(pid)`——**零资金动作但改行态** |
| `:163-170` | `executeExecFinalize`：`teamCredit.collectExecFinalize` + `drainRefundObligations` |
| `team-credit.service.ts:378-395` | `collectExecFinalize`：按 `{projectId,nodeId,status:'RUNNING'}` 找在飞意图 → `createMany RefundObligation(skipDuplicates)`（unique `(intentRowId,execSeq)`） |
| `:405-464` | `drainRefundObligations`：`RUNNING ∧ execSeq 命中` → CAS `FAILED` + 逆转 reserve 行 + 义务 `SETTLED`；文案硬写「节点已删除」（`:428`） |
| `:351-365` | `drainStage` 只等 `actor.appliedSeqOf` flush 与 `countInFlight`——**不等义务队列**（义务由独立 sweeper 3s tick 消费） |
| `lifecycle.ts:84-89` | 语义四则：delete 已删=no-op；undo 重建=新 `lifecycleSeq`+ACTIVE 新行——**撤销不取消未消费的删除义务**（今天的行为） |

### 2.6 观测面与门禁

| 锚点 | 事实 |
|---|---|
| `store.metrics.ts:355-360` | `doc_compaction_duration_seconds`（api/worker 双面） |
| `:345-349` | `doc_snapshot_bytes` |
| `:135-140`/`:157-162`/`:163-168` | `yjs_compact_duration_seconds`/`_deleted_rows`/`_tombstone_bytes`（**仅 api**） |
| `:1036-1041` | `yjs_updates_rows_total`（每 scrape `count()`） |
| `collab-compact.poller.ts:26-31` | `collab_compact_poll_tick_total{result}` 八值 |
| 全仓 grep | `pg_stat_user_tables` / `n_dead_tup` / `autovacuum` / `fillfactor` **零命中** |
| `collab-env-single-source.spec.ts:53` | 读点正则 `COLLAB_[A-Z_]+\|COMPACT_INTERVAL_MS\|EXEC_…`——前缀外新键双向盲区 |
| `check-collab-census.mjs:1179-1181` | poller 的裸 env 读白名单条目 `COMPACT_POLL_INTERVAL_MS: 1`（键级计数，改名须同批改） |
| `check-raw-sql-time.mjs:7` | 规则③：`extract(非 epoch)` 红；**`extract(epoch …)` 明文豁免** |
| `check-collab-module-size.mjs:15-40` | 18 文件锚；persistence **1247=1247**、DR **1243=1243**；自测断言 `keys.length===18` |
| `check-collab-health.test.mjs:23-25` | `THRESHOLDS` 键必须 ⊆ `*.metrics.ts` 机器提取的指标名 |
| `check-collab-health.mjs:52` | `get(name, labels)`——`labels` 省略时 `labelsMatch` 恒真 ⇒ **只拿到任意一个 label 系列** |
| `:325-337` | `gauge-max` 消费 `m.get(name)` 即该值 ⇒ 多 label 指标挂阈值=读随机表 |
| `check-int-coverage.mjs:79-83` | `numPendingTests>0` 即红；`MIN_TOTAL=235`；当前 111 个 int 文件 |
| `ci.yml:193-325` | `collab-core`：PG16+Redis7+RustFS，`timeout-minutes: 30` |
| `verify-manifest.mjs:83` | `scripts-node-test` 显式列举 30 个测试文件（**非 glob**） |
| `full-stack-backup.md:55-57` | **PITR 未启用**（2026-11-14 重装清零）；`:51-53` MinIO 服务器侧无备份 |
| `system-history.ts:112-113` | `DOC_AUDIT_RETENTION_DAYS = 180` ——**审计行有保留期，不能当身份/通过条件载体** |
| `collab-admin-auth.guard.ts:11-13` | `COLLAB_ADMIN_TOKEN` 未设且 `NODE_ENV==='development'` → `return true`（**dev fail-open，restore 不用**） |
| `collab-recovery-accept.controller.ts:25-31` | 既有鉴权先例：`perm.resolve` + `user.role==='ADMIN'` |
| `project-permission.service.ts:28-36` | `resolve`→`resolveWithTeam`：创建者 `:30` → `PROJECT_OWNER`；团队 `OWNER` `:36` → `PROJECT_OWNER`（个人/团队同一条链） |

---

## §3 详细设计

### 3.1 compact 门限（B4 / 第二轮 ①⑤ 收口）

**新文件** `apps/api/src/modules/collab/collab-compact-gate.ts`（入锚 18→19）：

```ts
export interface CompactFoldHead {
  generation: number;           // 段二谓词用（段一锁外读到的代）
  stateSeq: bigint;             // 指针快照水位（段二谓词用）
  pendingRows: number;
  oldestPendingAgeMs: number;   // now − MIN(createdAt)；无待折行=0。跨重启有效
  baseBytes: number;            // 指针快照字节（按 currentSnapshotRev 点读，见下）
  maintenanceId: string | null;
}
export interface CompactFoldParams {
  minIntervalMs: number; maxIntervalMs: number;
  minRows: number; minBytes: number; minFoldRatio: number;
}
export type CompactFoldHeadDecision =
  | { go: true; reason: 'rows' | 'age' }
  | { go: false; reason: 'interval' }
  | { need: 'bytes' };                                   // 行数/行龄都没放行 → 调用方再去查段二
export type CompactFoldBytesDecision =
  | { go: true; reason: 'bytes' }
  | { go: false; reason: 'below-threshold' };

export function decideCompactFoldHead(head: CompactFoldHead, lastAt: number | undefined, now: number, p: CompactFoldParams): CompactFoldHeadDecision {
  // 最小间隔：进程内台账，未到直接返回（不查库）
  if (lastAt !== undefined && now - lastAt < p.minIntervalMs) return { go: false, reason: 'interval' };
  // 行数与行龄门：不付 SUM 成本——段一本身也不读 bytea
  if (head.pendingRows >= p.minRows) return { go: true, reason: 'rows' };
  if (head.oldestPendingAgeMs >= p.maxIntervalMs) return { go: true, reason: 'age' };
  return { need: 'bytes' };
}
export function decideCompactFoldBytes(pendingBytes: number, baseBytes: number, p: CompactFoldParams): CompactFoldBytesDecision {
  // 百万分比整数取整（§0.4-1）。0.02 → ppm 20000；8MiB → 167773。禁止 baseBytes * ratio 的浮点 ceil。
  const ppm = Math.round(p.minFoldRatio * 1_000_000);
  const ratioThreshold = Math.floor((baseBytes * ppm + 999_999) / 1_000_000);
  const threshold = Math.max(p.minBytes, ratioThreshold);
  return pendingBytes >= threshold ? { go: true, reason: 'bytes' } : { go: false, reason: 'below-threshold' };
}
```

**为什么拆成两个纯函数**：`stats-error` 不在纯函数值域里（v3 的错误处）。查失败由调用方处理——纯函数只回答「已够/还不够/需要字节」。`need` 是中间态，不当成「低于阈值」，也不计指标。

**stats 读取（两段式，各自 2000ms 短事务）**：

```ts
// 段一：一条 SQL 同时取「指针快照水位/字节」与「该水位之上的行数与最老行龄」——不读任何 update 字节
async readCompactFoldHead(projectId: string): Promise<CompactFoldHead | null> {   // null=无 CanvasDoc 行
  return this.prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<CompactFoldHead[]>`
      WITH h AS (
        SELECT generation, "currentSnapshotRev", "maintenanceId"
        FROM "CanvasDoc" WHERE "projectId" = ${projectId}::text
      ), b AS (
        SELECT COALESCE(s."stateSeq", 0)::bigint AS "stateSeq",
               COALESCE(octet_length(s.state), 0)::bigint AS "baseBytes"
        FROM h LEFT JOIN "CanvasDocSnapshot" s
          ON s."projectId" = ${projectId}::text AND s.generation = h.generation
         AND s."snapshotRev" = h."currentSnapshotRev"
      ), u AS (
        SELECT count(*)::int AS "pendingRows",
               COALESCE(EXTRACT(EPOCH FROM (now() - MIN("createdAt"))) * 1000, 0)::float8 AS "oldestPendingAgeMs"
        FROM "CanvasDocUpdate"
        WHERE "projectId" = ${projectId}::text AND generation = (SELECT generation FROM h)
          AND seq > (SELECT "stateSeq" FROM b)
      )
      SELECT h.generation, b."stateSeq", b."baseBytes", u."pendingRows", u."oldestPendingAgeMs", h."maintenanceId"
      FROM u CROSS JOIN b CROSS JOIN h`;
    const row = rows[0];
    if (!row) return null;
    return { ...row, stateSeq: BigInt(row.stateSeq), baseBytes: Number(row.baseBytes) };
  }, { timeout: 2_000, maxWait: 2_000 });
}
// 段二（只在段一返回 need 时调用）：SUM(octet_length)——复用段一读到的 stateSeq，不重算
async readCompactFoldBytes(projectId: string, generation: number, aboveSeq: bigint): Promise<number> {
  const r = await this.prisma.$transaction(
    (tx) => tx.$queryRaw<{ bytes: bigint }[]>`
      SELECT COALESCE(SUM(octet_length(update)), 0)::bigint AS bytes FROM "CanvasDocUpdate"
      WHERE "projectId" = ${projectId}::text AND generation = ${generation}::int AND seq > ${aboveSeq}::bigint`,
    { timeout: 2_000, maxWait: 2_000 },
  );
  return Number(r[0]?.bytes ?? 0n);
}
```

段一返回 `stateSeq`（`b` 子查询的列）与 `generation` 一并给调用方，段二直接消费——**段二不再读快照行**，避免两次读之间指针变化导致字节口径分裂。

**`baseBytes` 按指针读**：`b` 子查询按 `currentSnapshotRev` 点读，与 `stateSeq`（seq 谓词用）各取各的。这一条是本版必改项——v3 把两者写成同一个 `aboveSeq` 参数，换代后指针是 `rev=0/stateSeq=maxSeq`，`baseBytes` 恒 0，字节门退化为 `MIN_BYTES=128KiB` 固定值。

**`EXTRACT(EPOCH …)`** 是 `check-raw-sql-time.mjs` 规则③明文豁免形态；`count(*)`+`MIN(createdAt)` 走 PK `(projectId, generation, seq)` 前缀范围扫，不做全行字节读取，尾部变大不增成本。段二只在「行数 <32 且最老行龄 <10min」时跑——此时尾部按定义是小的。

**维护关闸一并读出**：`maintenanceId != null` → 调用方计 `maintenance` 后跳过（不调 `repo.compact`）。这也让 `maybeCompact` 的关闸判断不额外多一次往返。

**失败处理（第二轮 ① 收口，v3 作废）**：

| 分支 | 行为 |
|---|---|
| 段一抛错/超 2s | 计 `stats-error`，**本轮不折叠**，`maybeCompact` 不调 `repo.compact`；写路径零影响（调用点已有 try/catch → WARN，`:434-440`） |
| 段二抛错/超 2s | 同上 |
| 段一返回 null（无 CanvasDoc 行） | 懒建档档——静默跳过（不折、不计错） |

> **为什么失败不能折叠**：段一是索引范围扫描（走 PK `(projectId, generation, seq)` 前缀），成本随**行数**增长但**不随行字节增长**——不读 heap、不碰 TOAST。段二 `SUM(octet_length(update))` 才是按字节的工作量。因此段一的失败不能用「尾部太大」解释，只能解释为库/连接异常；此时折叠会让 worker 首 tick 对最多 50 个候选各做一次全量重放，把 B4 要消掉的风暴从错误路径放回来。大尾由行龄门在 10 分钟内兜住，不依赖 `SUM`。

**参数**（默认值一律落使用点，zod 不写 `.default`）：

| 键 | 默认 | 依据 |
|---|---|---|
| `COMPACT_INTERVAL_MS`（原名保留） | `60000` | 最小间隔；`apps/api/.env.example` 与 `env.ts:169` 已在册，改名会让运维已设值静默失效 |
| `COLLAB_COMPACT_MIN_ROWS` | `32` | 历史 `COMPACT_THRESHOLD=32` 回归基线；32 行重放 <1ms |
| `COLLAB_COMPACT_MIN_BYTES` | `131072` | = `maxTxBytes`(256KiB)/2 |
| `COLLAB_COMPACT_MIN_FOLD_RATIO` | `0.02` | 折叠收益 ≥2% 快照字节；8MiB 时整数阈值 167773（§0.4-1） |
| `COLLAB_COMPACT_MAX_INTERVAL_MS` | `600000` | 最老待折行 10 分钟即折 |
| `COLLAB_COMPACT_POLL_INTERVAL_MS` | `60000` | 改名并补注册既有裸 env 键（census 见 §8.2） |
| `COLLAB_COMPACT_SNAPSHOT_KEEP` | `2` | 下界 2 / 上界 10 |
| `COLLAB_COMPACT_SNAPSHOT_OLD_GENERATIONS` | `2` | 下界 1 / 上界 10 |

**env 读面单点**：除 `COMPACT_INTERVAL_MS`（只在 `collab-persistence.service.ts:27` 读一次；poller 与 `maybeCompact` import 该常量，§0.4-9）外，七个 `COLLAB_COMPACT_*` 键全部落在 `collab-compact.config.ts`（`readCompactFoldParams()` 四键、`readCompactPollIntervalMs()`、`readCompactRetentionParams()` 的 K/N；越界钳制）。函数内 `process.env.*` 字面量各一次，census 七键（§8.3）。`readCompactFoldParams` 不含 `minIntervalMs`。

**接线**：
- `persistence:maybeCompact`：既有时间门早退（不查库）→ `readCompactFoldHead` → 若 `maintenanceId != null` 计 `maintenance` 后 return → `decideCompactFoldHead` → `need` 时 `readCompactFoldBytes` + `decideCompactFoldBytes` → 非 go 计指标后 return → go 则 `repo.compact`（其余逻辑原样）。
- `poller:tick`：候选 SQL 加**维护关闸 + keyset**（`poller:93-101` 的增量）：

```sql
SELECT d."projectId" FROM "CanvasDoc" d
WHERE d."projectId" > $cursor::text AND d."maintenanceId" IS NULL
  AND EXISTS (
    SELECT 1 FROM "CanvasDocUpdate" u
    WHERE u."projectId" = d."projectId" AND u.generation = d.generation AND u.seq <= d."pgSeq"
    LIMIT 1
  )
ORDER BY d."projectId" ASC LIMIT 50
```

随后同一判据（用 poller 自有 `lastCompactAt`）→ `skipped-gate` 拆成 `skipped-interval`/`skipped-below-threshold`/`skipped-maintenance`。
- 新 counter `collab_compact_gate_total{result}`，`result ∈ {rows, age, bytes, interval, below-threshold, stats-error, maintenance}`——两侧同发（修 §0.2-④）。`need` 不计。
- 新文件 `collab-compact.metrics.ts` 承载新指标（满足健康阈值表的 `*.metrics.ts` 提取）。

**失败分支推演**：

| 分支 | 行为 | 可达性 |
|---|---|---|
| ① 无 `CanvasDoc` 行（懒建档） | 段一 null → 本轮跳过 | 可达（`repository:382` 懒建档） |
| ② 段一/段二抛错或超时 | `stats-error` + **不折** | 可达（`P2024` 前科） |
| ③ 零写入项目 | 候选 SQL `EXISTS` 不命中 → 不成候选 | 设计意图 |
| ④ worker 首次 tick（`lastAt` 未播种） | 最小间隔不生效；但行数 <32 且行龄 <10min → `need` → 段二 → 低于阈值 → 不动 | 可达（本批新用例 6 专测） |
| ⑤ 维护关闸持有 | `maintenanceId != null` → 跳过，不调 `repo.compact` | 可达（本批新用例 32） |

### 3.2 快照保留 K/N + 旧代收敛缺口 + 扫描公平性 + 删行栅栏（第二轮 ⑥ + 收口 2/4）

**参数**：见 §3.1 表末两行。K 下界 2 的理由：尖端之外再留一个可恢复点；指针行是当代最大 `snapshotRev`，结构上必在 top-K 内。

**`pruneSnapshots` 改动**（`repository:1146-1177`，**签名不变**）：
- 当代：`LIMIT 2` → `LIMIT ${keep}`（`$queryRaw` 参数位）。
- 旧代两段（谓词必须带 `generation < currentGeneration`，§0.4-2）：①`currentGeneration - N ≤ generation < currentGeneration` 各保 `MAX(snapshotRev)` 一份、其余删；②`generation < currentGeneration - N` **整代删**。
- **三条 DELETE 全部保留 pin 豁免谓词**（含整代删那条——pin TTL 15min 内不可能跨过 N 代，但豁免是同一套判据，不做特例判断）。
- `void currentRev` 保留（指针行∈top-K）。
- `readCompactRetentionParams()` 从 env 读 K/N（越界钳制到 [2,10]/[1,10]，**不拒启**——K/N 是运维旋钮非契约；zod 层只做整数正数校验）。

> 与 v3 的差别：v3 写「越界 zod 拒启」。K/N 是运行期可调旋钮，拒启会让运维一次手误挡住整个进程启动；改为读取时钳制并在启动日志打印生效值。§4 用例 8 相应改为钳制断言。

**缺口 A 修复（三处，缺一不可）**：

1. `service:postSwitchActions`（`:474-484`，覆盖 `:441/:462/:468` 三条换代路径）换代成功后 `void repo.pruneSnapshots(pid, targetGeneration, 0n).catch(WARN)`；**不放进 `vacuumReplace` 事务**；幂等，下轮兜底。
2. **poller 每轮做一次「旧代快照收敛扫描」**——独立于折叠候选，**带 keyset**：

```sql
SELECT d."projectId", d.generation, d."currentSnapshotRev"
FROM "CanvasDoc" d
WHERE d."projectId" > $1::text AND d."maintenanceId" IS NULL
  AND EXISTS (
    SELECT 1 FROM "CanvasDocSnapshot" s
    WHERE s."projectId" = d."projectId" AND s.generation < d.generation
  )
ORDER BY d."projectId" ASC LIMIT 50
```

每 tick 至多 50 个，各调一次 `pruneSnapshots(pid, g, currentSnapshotRev)`。

3. **维护关闸**（`repository:1198-1211`）：`resumePurges` 的扫描加 `AND "maintenanceId" IS NULL`——维护窗内该项目的 `purgeBelowSeq` 义务留到终态清闸后由下一 tick 收敛（义务已持久，不丢）。

> **为什么不能挂在折叠候选查询上**：现有候选 SQL（`poller:93-101`）带 `EXISTS(seq<=pgSeq)` 前提，**零写入项目本来就选不中**——那正是缺口 A 的成因。挂在上面等于没修。

**扫描公平性与年龄门的承诺（第二轮 ⑥ + 收口 4）**：两个扫描都用**进程内 keyset**——`projectId > cursor ORDER BY projectId LIMIT 50`；本批返回 <50 时 cursor 归 null（下轮从头扫），返回 50 时 cursor=本批末 projectId。**折叠扫描与旧代扫描各用各的游标**，cursor 不落库、重启从头扫。
- 修前形态：`ORDER BY projectId ASC LIMIT 50` 无游标 ⇒ 每轮都是字典序最小的 50 个，其余项目 worker 永远扫不到。

**年龄门的准确语义（收口 4）**：年龄门承诺的是「**这个项目被扫到的那一轮**，若最老待折行已满 10 分钟，就在这一轮折叠」。全库转完一圈的上界 = `ceil(候选项目数 / 50) × COMPACT_POLL_INTERVAL_MS`。候选数 >50 时，**不存在「最老待折行满 10 分钟的下一秒一定被折」这类 SLO**——这是扫描周期与批大小的算术后果，不是缺陷。
- **不为此加按年龄排序的第二套调度**：字典序饥饿已由 keyset 消掉；再按年龄排序会让「刚折叠完、行龄从 0 重新计时」的项目一直堵在队列前部，反而饿死尚未到期的项目。
- `stats-error` **不写 `lastCompactAt`**（`persistence:756` 只在 `compacted===true` 时写，现状即如此）——下一轮可以立刻重试。

**维护关闸的接线（收口 2：正确性落 DELETE，调用方跳过只是优化）**

调用方跳过继续做（避免白跑一次全量重放）：折叠候选 SQL、`resumePurges` 扫描、旧代扫描、`maybeCompact` 前置判断、`hydrateWithRecovery` 前置判断。**但这些都不构成正确性保证**——`maybeCompact` 先读闸、再调 `compact()`，中间仍可能被 REQUESTED 插进来；`compact()` 的**发布事务**不拿 `lockProject`（只有其成功路径调用的 `pruneSnapshots` 拿，见上表），`purgeBelow` 在发布事务之外删行。因此**正确性只认删除语句自己的谓词**：

1. **`purgeBelow` 的两批 DELETE 各加闸谓词**（`repository:989-1000` 的 `CanvasDocUpdate` 批删 与 `:1009-1016` 的 `CanvasDocCoalesced` 单语句）：

```sql
-- CanvasDocUpdate 批删（victims CTE 内加一行）
WHERE u."projectId" = $1::text AND u.generation = $2::int AND u.seq <= $3::bigint
  AND EXISTS (SELECT 1 FROM "CanvasDoc" d WHERE d."projectId" = u."projectId" AND d."maintenanceId" IS NULL)
  AND NOT EXISTS (SELECT 1 FROM "CanaryPin" p WHERE ...)
```

```sql
-- CanvasDocCoalesced 单语句（同形，一条 AND）
AND EXISTS (SELECT 1 FROM "CanvasDoc" d WHERE d."projectId" = c."projectId" AND d."maintenanceId" IS NULL)
```

闸已写上时这批删 0 行；`purgeBelow` 返回值因此可能小于预期（`deletedRows` 契约不变——它本来就是「本次实删真值」）。

2. **`pruneSnapshots` 排除恢复目标行**（`repository:1148-1175` 三条 DELETE 各加一个 NOT EXISTS）：

```sql
AND NOT EXISTS (
  SELECT 1 FROM "MaintenanceOperation" o
  WHERE o."projectId" = s."projectId" AND o.kind = 'restore'
    AND o.stage NOT IN ('COMPLETED', 'FAILED', 'ABORTED')
    AND o."restoreGeneration" = s.generation AND o."restoreSnapshotRev" = s."snapshotRev"
)
```

**只排除目标行，其余快照照常按 K/N 收敛**——这样 `postSwitchActions` 换代后的 prune 不会被整段跳过（v4 只写了「三处扫描跳过」，如果连 prune 一起跳，旧代会在恢复期间堆积）。目标行保住直到操作进入终态，下一轮扫描再按 N 收敛。

3. **`hydrateWithRecovery` 前置判断**（`repository:603-617`）：调 `this.compact` 之前读 `CanvasDoc.maintenanceId`，非空则跳过 compact 直接重试装载。这是装载自愈直调 `compact()` 的路径，**不经过 `maybeCompact`**；冻结期新连接被 4413 拒绝，理论不可达，但写上避免维护窗里再做一次全量重放。

4. `postSwitchActions` 里的 prune **仍在换代提交之后**（不放进 `vacuumReplace` 事务）。

`compact()` 的四档 reason **不增加**；维护档在调用方判掉。

**新增观测**：`collab_snapshot_prune_deleted_total{scope='current'|'old-generation'|'sweep'}`（Counter）。

**失败分支推演**：

| 分支 | 行为 | 可达性 |
|---|---|---|
| ① pin 已过期 | 豁免不命中 → 正常删（`collab-replay-canary.c22a.int.spec.ts:240`） | 可达 |
| ② K/N 越界 | 读取时钳制 + 启动日志打印生效值 | 可达 |
| ③ 全部旧代被 pin 保护 | 删 0 行不报错；`EXISTS` 仍真 → 下轮再试（keyset 已保证不会卡住后续项目） | 可达 |
| ④ 维护窗内项目 | 三处扫描均跳过；`purgeBelow` 因 DELETE 谓词实删 0 行；`pruneSnapshots` 只保目标行、其余照常收敛；义务随 `purgeBelowSeq` 持久等到清闸 | 可达（本批用例 32） |
| ⑤ 恢复目标行恰是旧代 | `pruneSnapshots` 的 NOT EXISTS 保住它；终态后下一轮按 N 收敛 | 可达（用例 11b） |

### 3.3 C9 世代化恢复（B1/B2/B3 + 第二轮 ⑦⑧ 收口）

#### 3.3.1 请求体与请求前置校验

**请求体**：`{ generation: number, snapshotRev: string, confirmGeneration: number }`。`pgSeqAt` **不进 API**。

**鉴权**：`perm.resolve(projectId, user.id)`；`role === 'PROJECT_OWNER'` 或 `user.role === 'ADMIN'`，否则 403。**不挂 `CollabAdminAuthGuard`**（`collab-admin-auth.guard.ts:11-13` 在 dev 无 token 时 fail-open，恢复入口不能用）。个人项目创建者与团队 OWNER 都经 `resolveWithTeam` 归一为 `PROJECT_OWNER`（`project-permission.service.ts:30` / `:36`），**不分个人/团队两套入口**。

**校验落点与失败形态（收口 3 定死）**：**restore 专属的四项（#2/#3/#4/#5）在 `request()` 关闸事务内、`UPDATE CanvasDoc SET maintenanceId` 成功之后、`maintenanceOperation.create` 之前逐条校验**。任何一条不过 → **抛 typed error 让整个事务回滚**（闸写随之回滚 = 不开闸）。

> **不能用 `return { ok: false }`**：现有 0 行分支的 `return { ok: false, code }` 是安全的，因为它发生在 `UPDATE` 返回 0 行之后（闸没写上）。但 restore 校验发生在闸**已写上**之后——返回 `{ok:false}` 会提交事务，结果是 `CanvasDoc.maintenanceId` 指向一个从未创建的 op：项目停在孤儿闸上，后续任何写操作被 `rejectIfMaintenanceActiveInTx` 拒，且 `request()` 的 0 行分支会把 `prevOp == null` 判成 `PROJECT_NOT_FOUND`。必须抛错。

`#1`（`confirmGeneration`）用 `RETURNING generation` 的**锁内真值**比较，同样在事务内。`#6`（`requireNoInFlight`）**维持现行位置**（`:218-224`，事务外快失败，与 vacuum 完全同路）——它不受闸影响，无需进事务。

事务外的坐标预读只做快速 404（`restore-points` 目录同源读），**不作判据**：真值一律取事务内的 PK 点读。

| # | 校验 | 失败响应 | 闸 |
|---|---|---|---|
| 1 | `confirmGeneration === 锁内 CanvasDoc.generation` | `409 RESTORE_GENERATION_STALE` | 不开 |
| 2 | `restore.generation <= 锁内 generation` | `400 RESTORE_POINT_FUTURE` | 不开 |
| 3 | PK 点读 `(pid,g,rev)` 命中（**`FOR SHARE`**，见 A5） | `404 RESTORE_POINT_UNAVAILABLE` | 不开 |
| 4 | `sha256(snapshot.state) === snapshot.stateHash` | `409 RESTORE_SNAPSHOT_CORRUPT` | 不开 |
| 5 | `snapshot.schemaVersion === CANVAS_DOC_SCHEMA_VERSION` | `409 RESTORE_SCHEMA_MISMATCH` | 不开 |
| 6 | `requireNoInFlight` 且无在飞执行 | `409 IN_FLIGHT_EXECUTIONS` | 不开 |

`schemaVersion` 必须核**快照行自己的列**：若只核换代后的 `CanvasDoc` 行，核的是当前代码版本，旧快照字节会被标成当前 schema 而被放行。**不做字节迁移**。

**A5：校验 #3 的点读必须是 `FOR SHARE`**

`pruneSnapshots` 用 `NOT EXISTS` 保护未终态恢复的目标行（§3.2 第 2 条）。请求事务的顺序是「闸已写上 → 点读快照 → `create` op」——**在点读与插入之间，剪枝事务看不见 op**，会把目标行删掉；请求随后提交，重建时 404、操作 ABORTED。

```sql
SELECT state, "stateHash", "schemaVersion", "stateSeq"
FROM "CanvasDocSnapshot"
WHERE "projectId" = $1::text AND generation = $2::int AND "snapshotRev" = $3::bigint
FOR SHARE
```

- 剪枝的 DELETE 会等这把锁：**请求先提交** ⇒ 剪枝随后见 `NOT EXISTS` 为假（op 已在）并保留该行；**剪枝先提交** ⇒ 请求见缺行抛 404，闸一并回滚。
- **但光有 `FOR SHARE` + 单语句 `DELETE … NOT EXISTS` 抗不住（T7 真库实测，PG16）**：被行锁挡住的 DELETE 在锁释放后只对**目标行谓词**做 EvalPlanQual 重判，`NOT EXISTS` 子查询**仍用语句起始快照**——看不见阻塞者事务提交时插入的 op，于是照删目标行。因此 `pruneSnapshots` 必须**两段式**：第一段对删除域候选行 `SELECT … FOR NO KEY UPDATE`（等请求事务的 `FOR SHARE` 释放、并取到新快照），第二段单独发 `DELETE`（此时 `NOT EXISTS` 看得见已提交的 op）。两段同一事务；**事务首句 `lockProject(tx, projectId)`**——两笔锚点（`currentGeneration`）不同的 prune 会锁序倒置（40P01），项目级串行化是唯一解（T7 裸 PG 交叉锚实测）。**只加 `NOT EXISTS` 不加两段式 = 用例 45① 红；不加 `lockProject` = 并发 prune 可死锁。**
- 这把锁只在请求事务内存活（毫秒级：一次 PK 点读 + SHA-256 + op INSERT），不进九段。
- 事务外的坐标预读（`restore-points` 目录同源）**不加锁**、不作判据。

`drain` 超时：`run()` 以 `onDrainTimeout:'abort'` 驱动，`ABORTED` + 解冻（与 vacuum 同档，`shrink.service:331-333`）。

**实现形态**：`request()` 的 `opts` 扩一个可选 `restore?: { generation: number; snapshotRev: bigint; confirmGeneration: number }`。事务内 typed error 抛出后由外层 catch 映射为 `MaintenanceRequestOutcome` 的新 code（`RESTORE_*`）——不新增第三条 `maintenanceOperation.create`，两处 create 各自补写 `kind` 与四坐标（§3.3.3）。

**幂等对账（收口 3 + 第四轮定案 22 + §0.4-3）**：`x-idempotency-key` 头复用现有（8–128 字符，控制器已校验）。事务外 `findUnique`、关闸 `UPDATE` 的 0 行分支、`create` 的 `P2002` 重读**三处调用同一个对账函数**。命中在档行时，除项目相同外还须 `kind`、`restoreGeneration`、`restoreSnapshotRev`、`restoreConfirmGeneration` 四项全部一致——**四项都落列**（§3.3.3），逐列直比。任一不符 → `409 IDEMPOTENCY_PAYLOAD_MISMATCH`（新 code，与现有 `IDEMPOTENCY_KEY_MISMATCH`「同键异项目」区分）。全符 → 返回在档操作，**不第二次换代**。已提交后的第二次 `request` 只走 `findUnique`。

> 为什么 `restoreConfirmGeneration` 必须落列而不是「从坐标推出」：确认代是**请求时**的 `CanvasDoc.generation`，快照代是**快照所在代**，两者独立。同一 `(generation, snapshotRev)` 在项目换代前后各请求一次，坐标相同、确认代不同——只有落列才分得清「同一次请求被重放」还是「用户换了个时机又发了一次」。后者若误判成回放，用户会拿到一个指向旧代的 op，而库里代数已经前进。

**确认代的第二道用途**：关闸事务里与锁内 `generation` 比较（校验 #1），不符 → `409 RESTORE_GENERATION_STALE`、事务回滚、不留孤儿闸。

**`snapshotRev` 语法校验（收口 3）**：进事务前先验 `snapshotRev` 是**非负整数字符串**（`/^(0|[1-9]\d*)$/`，并 `BigInt` 可解析），非法直接 `400 RESTORE_POINT_INVALID`——**不开闸**。同样校验 `generation`/`confirmGeneration` 是非负安全整数。

#### 3.3.2 恢复单位=快照行（PK 点读，**不走 `readAt`**）

**为什么去掉 `readAt`**：v3 用 `pgSeqAt = stateSeq` 让尾谓词恒空——这是借 `readAt` 的容错语义（快照缺失折空、从 0 重放）来拼恢复，读路径一旦演化（例如未来加尾页连续性校验或缺失判定），恢复会静默变行为。恢复需要的是「快照行必须存在」这一硬契约，不是「缺失也能读出点什么」。

**新 repository 方法**（唯一新增读面，`readAt` 签名与正文不动）：

```ts
async readSnapshotRow(projectId: string, generation: number, snapshotRev: bigint): Promise<
  { state: Buffer; stateSeq: bigint; stateHash: string; schemaVersion: number } | null
> {
  const row = await this.prisma.canvasDocSnapshot.findUnique({
    where: { projectId_generation_snapshotRev: { projectId, generation, snapshotRev } },
    select: { state: true, stateSeq: true, stateHash: true, schemaVersion: true },
  });
  return row ?? null;   // 缺行=null（调用方 404），不做兜底
}
```

**REBUILDING 的恢复 payload**（`buildRestorePayload`）：

```ts
const snap = await repo.readSnapshotRow(pid, restore.generation, restore.snapshotRev);
if (!snap) return { ok: false, reason: 'restore-point-unavailable' };                  // 请求后、重建前被 prune（可达）
if (createHash('sha256').update(snap.state).digest('hex') !== snap.stateHash) return { ok: false, reason: 'restore-snapshot-corrupt' };
if (snap.schemaVersion !== CANVAS_DOC_SCHEMA_VERSION) return { ok: false, reason: 'restore-schema-mismatch' };
const src = createCanvasDoc();
Y.applyUpdate(src, new Uint8Array(snap.state));          // 一次 apply，零增量尾
const rebuilt = registry.rebuildDocFaithful(src);        // 与 vacuum 同一拷贝器
if (rebuilt === null) return { ok: false, reason: 'restore-unsupported-root' };
if (!registry.vacuumEquivalent(src, rebuilt)) return { ok: false, reason: 'restore-equivalence-failed' };
// 期望节点集：从快照字节算（换代事务里要用——见 §3.3.10）
const expected = frameNodeIdsOf(src);
return { ok: true, state: Buffer.from(Y.encodeStateAsUpdate(rebuilt)), updateRowCount: await repo.count(pid), expectedNodes: expected };
```

- **`src` 与 `rebuilt` 必须 `destroy`**：与 `rebuildCanonical:422-431` 同形，包在 `try/finally`。漏掉会在 API 进程上按每次恢复泄漏两份 Y.Doc。`recordsOfHydration` 会销毁自己内部的 doc，不代替这两个。
- **REBUILDING 段不得先装载**：`run()` 现在无条件 `const hydrate = await this.repo.loadForHydration(pid)`（`:576`）；restore 档必须在这一步之前分叉。`loadForHydration` = `readConsistent`（指针快照 + `seq > stateSeq` 尾），尾 SQL **不带 `generation` 谓词**（`:564-566`）——留着这次装载，后续任何一个「顺手把 `hydrate.updates` 也串进来」的改动都会把活文档尾巴拼回快照。恢复分支的读面只有 `readSnapshotRow` 与 `count` 两次短查询。
- 快照行零 UPDATE（全仓 grep），请求事务里校验过的字节与这里读到的一致；不把 `state` 缓存到 op 行。
- `updates.length === 0` 的语义自证放在测试里：删光该代全部增量行后恢复仍成功且内容等于快照行（§4 用例 12）。
- **`updateRowCount = repo.count(pid)`**：恢复的 payload 内容来自快照行，这个计数只表示「准备期间活行集没有变」——由维护关闸保证（§3.2）。**不是** `hydrate.updates.length`。
- **`expectedNodes` 随 payload 一起返回**：换代事务的 `inTx` 里要用它做生命周期对齐（§3.3.10）。它是从**重建前**的快照字节算的（内容与重建后等价已由 `vacuumEquivalent` 断言），因此可以在进锁前算好，锁内只写表。

**等价断言（裁定 11 保留）**：`vacuumEquivalent` 失败 → `{ ok: false }` → 状态机在换代前 `ABORTED` 并解冻（**不能抛**：抛异常落 `FAILED`，项目保持只读）。这是与 vacuum 完全同构的既有路径（`shrink.service:339-343` 每次 vacuum 都在跑），顺序敏感性由 `toReadModel:344`「键序保持」+ `fillDoc:102` 按序写入结构性保证；`exec` 根两侧都过滤（`collab-doc-registry.service.ts:845`）。

#### 3.3.3 恢复身份落维护行（B2 + 第二轮 ⑧）

**唯一迁移**（additive）：

| 列 | 类型 | 默认/可空 | 含义 |
|---|---|---|---|
| `kind` | `String` | `NOT NULL DEFAULT 'maintenance'` | `maintenance` \| `restore` |
| `restoreGeneration` | `Int?` | null | 快照所在代 |
| `restoreSnapshotRev` | `BigInt?` | null | 快照修订 |
| `restoreStateSeq` | `BigInt?` | null | 请求时从快照行抄下的内容水位（人读记录，不参与判定） |
| `restoreConfirmGeneration` | `Int?` | null | 请求时的 `CanvasDoc.generation`（幂等载荷对账的第四坐标） |
| `restoreTargetHash` | `CHAR(64)?` | null | 换代前写入的重建目标 hash（**通过条件的唯一载体**） |

**四条 CHECK（raw SQL，Prisma 不可表达）**：

```sql
ALTER TABLE "MaintenanceOperation"
  ADD CONSTRAINT "maintenance_operation_kind_check"
    CHECK ("kind" IN ('maintenance','restore')),
  ADD CONSTRAINT "maintenance_operation_restore_coords_check"
    CHECK (("kind" = 'restore') = ("restoreGeneration" IS NOT NULL
       AND "restoreSnapshotRev" IS NOT NULL AND "restoreStateSeq" IS NOT NULL
       AND "restoreConfirmGeneration" IS NOT NULL)),
  ADD CONSTRAINT "maintenance_operation_restore_target_hash_check"
    CHECK ("kind" = 'restore' OR "restoreTargetHash" IS NULL),
  ADD CONSTRAINT "maintenance_operation_restore_confirm_positive_check"
    CHECK ("restoreConfirmGeneration" IS NULL OR "restoreConfirmGeneration" >= 0);
```

- `kind='restore'` 的 `restoreTargetHash` 在 REBUILDING 末才写，故不能做「restore 必非空」CHECK——非空由 VERIFYING 判（空 → FAILED）。
- **`restoreConfirmGeneration` 必须落列**：`confirmGeneration` 是**请求时**的 `CanvasDoc.generation`，`restoreGeneration` 是**快照所在代**——同一快照坐标可以配不同的确认代（例如 `(g=3,rev=100)` 在 `doc.generation=5` 时请求，确认代=5；换代到 6 后再请求同坐标，确认代=6）。从坐标推不出确认代，幂等载荷对账必须比对四列。
- **开发测试无存量行，不写回填**（用户裁定）；迁移里零 `UPDATE`。
- 第四条 CHECK 只挡负数；`restoreGeneration`/`restoreSnapshotRev`/`restoreStateSeq` 的非负由 Prisma `Int`/`BigInt` 类型与请求侧语法校验承担（不做「`restoreSnapshotRev >= 0`」CHECK——`BigInt` 列加范围 CHECK 会触 `check-raw-sql-time` 无关面，收益为零）。

**同 INSERT 写入**：`service:252/:270` 两处 `maintenanceOperation.create` 的 `data` 加 `kind`（恒写）与四坐标（仅 restore 档写）；`restoreTargetHash` 两处都不写（null）。

**`RESTORE_TARGET` 审计行**：与 `restoreTargetHash` **同一个 `lockProject` 事务**写入（`MaintenanceOperation` 在 `GUARDED_WRITE_MODELS` 内，delegate 写必须在锁事务里）：

```ts
await this.prisma.$transaction(async (tx) => {
  await lockProject(tx, pid);
  await tx.maintenanceOperation.updateMany({ where: { maintenanceId }, data: { restoreTargetHash: hash } });
  await tx.docAuditEvent.create({ data: { id: randomUUID(), projectId: pid, kind: 'maintenance',
    userId: 'maintenance-service', requestId: maintenanceId, payload: { stage: 'RESTORE_TARGET', targetHash: hash } } });
});
```

**审计行只给人读，不参与判定**（180 天保留、同毫秒排序不定、排障可删——三条都使它不能当载体）。

#### 3.3.4 `restoreTargetHash` 的算法与 VERIFYING（第二轮 ⑧）

```ts
// REBUILDING 末：与导出哈希同算法，复用 recordsOfHydration（不另写哈希）
const hash = createHash('sha256')
  .update(JSON.stringify(this.recordsOfHydration({ state: rebuiltState, updates: [], stateSeq: 0n })))
  .digest('hex');

// VERIFYING：kind='restore' 只比维护行列
if (op.kind === 'restore') {
  if (op.restoreTargetHash == null) return { ok: false, reason: 'restore target hash missing' };
  const hydrate = await this.repo.loadForHydration(pid);      // 读的是换代后的活态读模型（见下）
  if (hydrate.schemaVersion != null && hydrate.schemaVersion !== CANVAS_DOC_SCHEMA_VERSION) {
    return { ok: false, reason: `schemaVersion mismatch: ${hydrate.schemaVersion}` };
  }
  const actual = createHash('sha256').update(JSON.stringify(this.recordsOfHydration(hydrate))).digest('hex');
  if (op.restoreTargetHash !== actual) return { ok: false, reason: `restore hash mismatch: expected ${op.restoreTargetHash} got ${actual}` };
  return { ok: true };
}
// 非 restore 档：现有 EXPORTING 分支零改动
```

- **REBUILDING 不装载，VERIFYING 装载**——两者不矛盾，因为问的不是同一个问题。REBUILDING 要的是「这一行快照的字节」（拼尾巴是错的）；VERIFYING 要的是「换代之后活态读模型长什么样」（拼尾巴是对的，它正是客户端会读到的东西）。尾 SQL 不带代谓词这一点在 VERIFYING 面反而是**漂移探测**：若冻结期真有写穿进来，`loadForHydration` 会把它读进来、hash 不符、落 FAILED——而点读快照行会把这个漂移静默吞掉。
- 换代后 `hydrate.updates` 按定义为空（`vacuumReplace:801` 整表删），因此两侧输入同形（`state` + `updates:[]`）；`recordsOfHydration` 的 `timelines`/`threads` 腿天然进入 hash 面，`stateSeq` 不吃。
- **对齐不在这里做**：已随换代事务落定（§3.3.10）。VERIFYING 只剩纯读比对。

**为什么不能用审计行做通过条件**：删掉/归档审计行时已换代的恢复会永久停在 FAILED 只读，而项目代际已经前进、无法重放——这是「排障数据承担执法职责」的经典错误。

#### 3.3.5 续跑中止点= `run()` 入口（第二轮 ⑦ + A2）

`resumeActiveOnBoot` 调用的是 **不带 opts 的 `run()`**（`:718-728`）；`REBUILDING` 分支在没有 `buildRebuildPayload` 时走 `rebuildCanonical(hydrate)`（当前态）。因此只改 `derivePayloadForResume`（只在 `SWITCHING` 分支被消费，`:605`）挡不住「崩溃在 REBUILDING 的恢复在重启后续跑当前文档并换代」。

**`run()` 新增单点判断**（读 op 之后、进入段循环之前）：

```ts
let stage = (await this.readStage(maintenanceId))?.stage ?? 'FAILED';
// v8 勘误：本块仅 entry==='boot' 生效（§0.4-10）。
if (op.kind === 'restore' && !['COMPLETED', 'ABORTED', 'FAILED'].includes(stage)) {
  const head = await readCanvasDocHead(this.prisma, pid);
  const committed = head.status === 'found' && head.row.generation >= op.targetGeneration;
  if (!committed) {
    if (stage === 'SWITCHING') {
      // 结构性不可达（stage 写与换代同事务，提交则代数必前进）。防御档：转移表禁 SWITCHING→ABORTED，
      // 也不能拿当前态重建——只能是损坏态，落 FAILED 只读等人工核对（不静默走重建路径）。
      // A1 修好后 persistError 自身持锁且不吞错，本档直接复用。
      await this.persistError(maintenanceId, 'SWITCHING', 'restore-resume-unsupported（SWITCHING 在档但代数未前进——损坏态，禁以当前态重建）');
      return { result: 'failed', stage: 'FAILED', error: 'restore-resume-unsupported (switch-without-generation)' };
    }
    stage = await this.advance(maintenanceId, 'ABORTED', { detail: { reason: 'restore-resume-unsupported' } });
    this.frozen.delete(pid);
    return { result: 'aborted', stage, detail: 'restore-resume-unsupported' };
  }
  // committed ⇒ 已过提交点，roll-forward 由现有 stage 分支承载（不重建 payload）
}
```

- **判据用代数不用段名**：`SWITCHING` 与换代写在同一个事务里，提交后代数已经加上。`generation < target` = 提交点未过（stage 应为 REBUILDING 及其之前），ABORTED 在转移表内合法。
- **`stage === 'SWITCHING' ∧ generation < target`**：转移表禁 `SWITCHING→ABORTED`（`maintenance.ts:41-43`），且此时任何「重建 payload」都是拿当前态——**落 FAILED 只读 + 明确 error**，由人工核对 DB。此档走 **A1 修好的 `persistError`**（verifyingStage 失败、DRAINING 超时、外层 catch 同一条），不再另写一条持锁更新——A1 之后它就是持锁且不吞错的那一条。
- `generation >= target` = 已过提交点，`derivePayloadForResume` 现状就会返回空 payload（`:652-654`），**该函数零改动**。
- head 缺失（项目已删）：按未提交处理 → REBUILDING 档 ABORTED。
- 终态跳过：`advance` 对 FAILED/ABORTED/COMPLETED 无出边，先判 stage 避免无意义 CAS。

**A1：`persistError` 修好（这是本批的第一块砖）**

```ts
private async persistError(maintenanceId: string, stage: MaintenanceStage, error: string): Promise<void> {
  const op = await this.prisma.maintenanceOperation.findUnique({ where: { maintenanceId }, select: { projectId: true } });
  if (!op) throw new Error(`PERSIST_ERROR_NO_OP: ${maintenanceId}（调用方不得报告「已 FAILED」）`);
  await this.prisma.$transaction(async (tx) => {
    await lockProject(tx, op.projectId);
    await tx.maintenanceOperation.updateMany({
      where: { maintenanceId, stage: { in: ['REQUESTED', 'FREEZING', 'DRAINING', 'DRAINED', 'EXPORTING', 'REBUILDING', 'SWITCHING', 'VERIFYING'] } },
      data: { stage: 'FAILED', status: 'FAILED', error: `${stage}: ${error}`.slice(0, 500), attempt: { increment: 1 } },
    });
  });
}
```

- **删掉 `.catch(() => {})`**：写失败就抛出。现状是「返回值说 FAILED、库行还是原 stage」——`MaintenanceOperation` 在 `GUARDED_WRITE_MODELS` 内，测试态写门抛 `WriteLockRequiredError` 被那个空 catch 吞掉。用例 22/41 的断言以**重新读库**为准。
- `resume()` 拨回 VERIFYING 的那次 `update`（`:695`）同样改成 `lockProject` 事务内写——它也是 `MaintenanceOperation` 的写点。
- 四个调用点全部受益且不改结构：损坏态、VERIFYING 失败（`:619`）、DRAINING 超时（`:555`）、外层 catch（`:636`）。

**A2：代数未前进的失败落 ABORTED 并解冻**

现码 `switchingStage` 只把 `vacuumRowsDrifted` 收成 abort（`:447-451`），其它异常逃出去，落进 `run()` 的 catch（`:634-638`）→ `persistError` 写 FAILED，**且 catch 不清 `frozen`**。对齐发生在已回滚的事务里，库是干净的，项目却停在只读闸上。

```ts
const replaced = await this.repo.vacuumReplace(...).catch((err) => {
  if (err?.vacuumRowsDrifted) return { aborted: 'rows-drifted' as const, dbGeneration: err.dbGeneration ?? sourceGeneration };
  // A2：事务已回滚（vacuumReplace 的 $transaction 未提交）——锁内代数仍 < target ⇒ 提交点前净失败
  return { aborted: 'switch-tx-rolled-back' as const, cause: (err as Error).message };
});
// ... 既有 aborted 分档之后：
if (replaced.aborted === 'switch-tx-rolled-back') return { ok: false, reason: 'switch-tx-rolled-back' };
```

`run()` 侧无需新增分支——现有 `if (!sw.ok) → advance(ABORTED) + frozen.delete`（`:593-597`）就是目标行为。两处例外：

| 档 | 行为 |
|---|---|
| 恢复重建或换代前 `restoreTargetHash` 事务抛错 | 不包第二层 catch。异常落到 `run()` 外层 catch，按 §0.4-4 分档：未提交且库内 stage ≠ `SWITCHING` ⇒ `advance(ABORTED, { detail: { reason: 'restore-rebuild-failed' } })` + `frozen.delete` |
| **已提交**（代数 ≥ target）后的失败（VERIFYING hash 不符、投影对齐之后的任何异常） | 仍落 FAILED 只读，只许 `resume()` 重跑 VERIFYING（A6） |

等价失败/缺行/schema 不符继续用 `{ ok: false, reason }`，**不靠抛错**——它们有明确的业务语义，走 ABORTED 分支即可。

**审计 payload 仍抄一份坐标供人读，不参与身份判断。**

`scope-column.registry.ts` 已含 `MaintenanceOperation`（`PROJECT_COLUMN_MODELS:44`、`GUARDED_WRITE_MODELS:126`）——加列触 schema 闭包门；该表已有 `set_updated_at` 触发器，新列不影响。

#### 3.3.6 段动作 diff

| 段 | restore 档 |
|---|---|
| REQUESTED | 现事务 + 六项前置校验（§3.3.1）+ 六列写入（`kind`/四坐标/`restoreTargetHash=null`） |
| FREEZING / DRAINING / DRAINED | 零改动（`onDrainTimeout='abort'` 由入口传入） |
| EXPORTING | 零改动（仍导出活态做运维记录，**不作通过条件**） |
| REBUILDING | **不调 `loadForHydration`**（`run()` 在 `:576` 处按 `op.kind` 分叉）→ `buildRestorePayload`（PK 点读+校验+重建+等价断言+`count`+期望节点集）→ `restoreTargetHash`+审计行同事务写 → `switchingStage`（payload 携带 `expectedNodes`，把对齐钩子传给 `vacuumReplace.inTx`） |
| SWITCHING | `vacuumReplace` 原子换代 + **同事务生命周期对齐**（`kind='restore'` 才跑；§3.3.10） |
| VERIFYING | **只比 `restoreTargetHash`**（§3.3.4），**不读审计行**、**不再做对齐**（对齐已在换代事务内完成） |
| COMPLETED / FAILED / ABORTED | 零改动 |

> **对齐与校验的顺序变了**：v5 是「VERIFYING 里先对齐、再比 hash」。v6 把对齐提前到换代事务内（收口 20），VERIFYING 因此只剩纯读比对。这解决了两件事：①换代提交与投影对齐之间不再有窗口（删除义务不会拿旧结论盖到新代上）；②VERIFYING 不需要再写 `NodeLifecycle`，也就不会出现「校验失败但投影已被改写」的半截态。对齐失败 = 事务回滚 = 代数不前进，交给 §3.3.5 的代数判据处理。

**漂移口径（裁定 10 保留，按关闸栅栏修）**：`rebuildCanonical` 与 vacuum 委托的 `updateRowCount` 一律改 `await repo.count(pid)`，与 `vacuumReplace` 锁内 `findMany({projectId})` 同一集合。`rebuildCanonical` 因此变 async（`:420`），`derivePayloadForResume` 与 `run()` 的 `REBUILDING` 分支随之 await。**守卫仍数全项目行**——改成只数尾部会让「活尾非空」的恢复每次都误失败。
牵动：`canvas-doc-update.repository.spec` 的 drift 用例、`collab-shrink.spec:1313`（mock 面）、`collab-maintenance.t27.int.spec:302`（夹具里自造的 `updateRowCount` 保持合法但需按 count 语义改写）。

**幂等**：同 `idempotencyKey` → 返回在档 op；换 key 重发同坐标 → 另一次换代（二次换代仍从同一快照行重建，因此结果内容相同、代数再 +1——可接受，登记）。

**同步工作预算（纪律 9）**：REBUILDING 的恢复重建是同步 CPU 段——`Y.applyUpdate`（单份快照，≤16MiB，`canvas_doc_snapshot_state_size_check` 硬上限）+ `rebuildDocFaithful` + `vacuumEquivalent`（两次编码+三次结构比对）。**这与 vacuum 的 `buildRebuildPayload`（`shrink.service:339-349`）逐项同形，走的是同一条已在产线运行的路径**，因此预算面不新增档位；差别只在输入来源（快照行 vs 活态装载）。三点边界：
- 段内不持 DB 连接（`buildRestorePayload` 只做一次 PK 点读 `readSnapshotRow` + `count`，两次短查询，不包事务）。
- 段内不持任何进程锁（`run()` 的单飞是 `running` Map，非跨进程）。
- 同一时刻最多一个 restore（`maintenanceId` 行级关闸 + partial unique）。
- **不为它改事件循环**：契约上限定为 8MiB doc（`QUOTA_DEFAULTS.maxDocBytes`），单次重建与 vacuum 同量级；若 plan 期探针实测 `vacuumEquivalent` 在 8MiB 冻结尾上 > 500ms，处置=把 `vacuumEquivalent` 的 `JSON.stringify` 两次调用改成单次（不动机制），或登记为已知暂停面——**不引入 worker 线程**。

#### 3.3.7 只读目录 `GET .../restore-points`

返回剪枝后仍在的坐标：

```json
{ "points": [ { "generation": 3, "snapshotRev": "1234", "stateSeq": "1234", "createdAt": "...", "bytes": 524288 } ] }
```

SQL：`SELECT generation, "snapshotRev", "stateSeq", "createdAt", octet_length(state) FROM "CanvasDocSnapshot" WHERE "projectId"=$1 ORDER BY generation DESC, "snapshotRev" DESC`。上限 K+N×1 ≈ ≤20 行，**无需分页**。鉴权同 restore 入口。

#### 3.3.8 失败分支推演

| 分支 | 行为 | 可达性 |
|---|---|---|
| ① 快照行已 prune | 请求校验 3 → 404，零副作用；或请求后/重建前被剪 → payload `restore-point-unavailable` → ABORTED | 可达（K/N 收敛后正常终态） |
| ② pin 活跃 / gate FROZEN / 行集漂移 | 现有 aborted 三档原样（`canary-pin-active`/`gate-frozen`/`generation-drift`） | 可达（既有 int 用例） |
| ③ `restoreTargetHash` 缺失 | VERIFYING → FAILED（不回落 EXPORTING） | 可达（人为清列/旧行） |
| ④ 快照 `state` 为 null | **不可达**（列 `state BYTEA NOT NULL`，`schema.prisma:947`） | 结构性不可达 |
| ⑤ `rebuildDocFaithful` 返回 null | `restore-unsupported-root` → ABORTED（非 409：此时闸已开，只能走状态机） | 可达（`Y.Text` 根） |
| ⑥ `stage='SWITCHING'` 且 `generation < target` | 转移表禁 `→ABORTED`；走 **A1 修好的 `persistError`** 落 **FAILED 只读** + `restore-resume-unsupported (switch-without-generation)`（损坏态，人工核对） | 结构性不可达（stage 写与换代同事务）；防御档可达=手工改库 |
| ⑦ 投影对齐抛错（DB 错） | 对齐在换代事务内 ⇒ **整笔回滚**：代数不前进、增量行集不变、无新快照行。`switchingStage` 收成 `{ok:false, reason:'switch-tx-rolled-back'}`（A2）→ `run()` 落 `ABORTED`（SWITCHING 前净退出）+ **解冻**；重试即从同一快照重来（对齐幂等） | 可达（`P2024` 前科） |
| ⑧ 恢复重建或换代前 hash 事务抛错 | 不另写局部 catch。异常进 `run()` 外层 catch，按 §0.4-4 用库内代数与库内 stage 分档：未提交且库内 stage ≠ `SWITCHING` ⇒ `ABORTED` + 解冻，`detail.reason='restore-rebuild-failed'` | 可达（`P2024` 前科） |
| ⑨ VERIFYING 装载读到漂移（冻结期写穿） | hash 不符 → FAILED 只读；已换代无法回退，所有者走 `POST …/restore/resume`（A6） | 可达（推理面，非正常路径） |

#### 3.3.9 恢复控制器（收口 3）

**新文件** `apps/api/src/modules/collab/collab-restore.controller.ts`（不挂 `CollabAdminAuthGuard`——该守卫 `:11-13` 在 dev 无 token 时 `return true`，而生产项目所有者拿不到 `COLLAB_ADMIN_TOKEN`）。

```
POST   /api/collab/doc/:projectId/restore            → 请求（x-idempotency-key 必填）
GET    /api/collab/doc/:projectId/restore-points     → 目录（§3.3.7）
GET    /api/collab/doc/:projectId/restore/status     → 最新一次恢复操作
POST   /api/collab/doc/:projectId/restore/abort      → 取消
POST   /api/collab/doc/:projectId/restore/resume     → 已换代 FAILED 重跑 VERIFYING（A6）
```

**鉴权（五个端点同一套）**：

```ts
const user = (req as Request & { user?: { id?: string; role?: string } }).user;
const role = await this.perm.resolve(projectId, user?.id as string);   // 创建者/团队 OWNER 皆 PROJECT_OWNER
if (role !== 'PROJECT_OWNER' && user?.role !== 'ADMIN') throw new ForbiddenException('恢复操作需项目 OWNER 或平台管理员');
```

与 `collab-recovery-accept.controller.ts:25-31` 逐字同套，**不分个人/团队两条入口**。

**`GET .../restore/status`**（不用现有维护控制器 `GET :projectId`）：返回该项目**最新一次 `kind='restore'`** 操作的 `maintenanceId`、`stage`、`error`、`sourceGeneration`/`targetGeneration`、`restoreGeneration`/`restoreSnapshotRev`、`createdAt`/`updatedAt`。无恢复操作 → `{ active: false, operation: null }`。

```ts
const op = await this.prisma.maintenanceOperation.findFirst({
  where: { projectId, kind: 'restore' }, orderBy: { createdAt: 'desc' },
});
```

**`POST .../restore/abort`**：取同一条最新 restore op，委托现有 `maintenance.abort(maintenanceId)`：
- `SWITCHING` 之前 → 解冻 + 清闸（现有 `advance(…, 'ABORTED')` 已做两件事），返回 `{ ok: true }`。
- `SWITCHING` 起 → 现有 `abort()` 返回 `NOT_ABORTABLE` → `409 NOT_ABORTABLE`（转移表禁，不可回退）。
- 无恢复操作 → 404。
- **排空超时仍由 `onDrainTimeout:'abort'` 自动中止**，不依赖这个端点。

**`POST .../restore/resume`（A6）**

换代提交后哈希不符会停在 FAILED（`maintenanceId` 仍在，重启会重新冻结）。`request()` 对「代数已 ≥ target 的 FAILED」返回 `FAILED_RESUME_REQUIRED`；现有 `POST /api/collab/maintenance/:projectId/resume`（`collab-maintenance.controller.ts:55-62`）挂 `CollabAdminAuthGuard`，生产要 `COLLAB_ADMIN_TOKEN`——所有者会把项目锁死。

```ts
/** 只处理该项目最新一条 kind='restore'（与 status/abort 同源查询）。 */
const op = await this.prisma.maintenanceOperation.findFirst({
  where: { projectId, kind: 'restore' }, orderBy: { createdAt: 'desc' },
});
if (!op) throw new HttpException({ code: 'NOT_FOUND' }, 404);
const r = await this.maintenance.resume(op.maintenanceId);
// resume() 内部判：stage !== 'FAILED' → NEW_OPERATION_REQUIRED（含"代数未前进"的情形）
if (!r.ok) throw new HttpException({ code: r.code }, r.code === 'NOT_FOUND' ? 404 : 409);
void this.maintenance.run(op.maintenanceId).catch(() => { /* FAILED 持久化承载 */ });
return { ok: true, maintenanceId: op.maintenanceId };
```

| 档 | 行为 |
|---|---|
| 代数已 ≥ `targetGeneration` 且 `stage='FAILED'` | `resume()` 拨回 `VERIFYING`（**持锁写**，A1），再 `run()`；VERIFYING 是对齐已落定后的纯读比对，重跑幂等 |
| 代数未前进 | `resume()` 返回现有 `NEW_OPERATION_REQUIRED` → `409`；所有者换**新**幂等键再请求，走现成的 FAILED 接管分支（`request():242-264`） |
| 无 restore op | `404` |

**`resume()` 的写必须持锁（A1 的一部分）**：`:693-696` 的那个 `update` 是 `MaintenanceOperation` 的写点，同样在 `GUARDED_WRITE_MODELS` 内。

**幂等与并发（A6 后半）**：

- **同键重放**：不论在档 op 已是 `COMPLETED`/`ABORTED`/`FAILED`，`request()` 的幂等分支（`:208-217`）都返回那一行、不再换代。**重试必须换键**——这与「换 key 同坐标再恢复会再换一代」是同一条已知行为。
- **同项目并发走 0 行分支，跨项目才走 `P2002`**（§0.4-3）：`request()` 事务首句是 `lockProject`，同项目后到者在闸已写上之后进入 `UPDATE` 0 行分支，按键、`kind` 与四坐标对账。两个不同项目同时过了事务外 `findUnique` 时，后写的 `create` 撞 `idempotencyKey @unique` 抛 `P2002`；重读后 `projectId` 不同 ⇒ `IDEMPOTENCY_KEY_MISMATCH`（响应不含对方 `maintenanceId`），同项目且四坐标一致 ⇒ 返回在档操作，任一坐标或 `kind` 不同 ⇒ `409 IDEMPOTENCY_PAYLOAD_MISMATCH`，重读不到行 ⇒ `PROJECT_NOT_FOUND`。

> **为什么不复用 `CollabMaintenanceController`**：那个控制器类级 `@UseGuards(CollabAdminAuthGuard)`（`:15`），dev fail-open、生产要求 `COLLAB_ADMIN_TOKEN`。项目所有者在生产环境没有该 token，用它就等于「恢复只能由运维代做」——与「项目 OWNER 可用」的要求冲突。恢复控制器自带 `perm.resolve` 鉴权，**不修改现有维护控制器**（它的 admin 面保留给运维）。

#### 3.3.10 生命周期投影对齐（收口 20：与换代同一个事务）

**问题**：真空换代内容不变，`NodeLifecycle` 当前行与 `DeliveryFence` 仍与画布一致。**恢复会改内容，这两张表不带 generation，不会跟着变**。现有 `deriveSeedWrites:198-207` 的缺口正在这里：

| 场景 | `deriveSeedWrites` 现状 | 后果 |
|---|---|---|
| 快照之后被删、又被恢复带回来的节点 | `cur` 存在（`state='DELETED'`）→ 只产 `fences.push({fenceSeq: cur.lifecycleSeq, state: cur.state})`，**fence 也是 DELETED** | `evaluateDeliveryFence:132` 判 `node-deleted` → 丢弃不退款。用户画布上看得见节点、点生成被拦 |
| 快照之后才出现的节点 | `cur` 存在（`state='ACTIVE'`）→ fence 重对齐为 ACTIVE | 节点已不在画布，却仍可交付 |

**为什么必须在换代事务里做（v5 放 VERIFYING 是错的）**：

删除一帧同时留下三条未消费义务（§2.5b）。`drainStage:351-365` 只等在飞执行与 actor flush，**不等这条队列**。若对齐在 VERIFYING 做，从换代提交到对齐完成之间存在一个窗口，清扫器在这个窗口里会：

| 义务 | 窗口内会发生什么 | 现码依据 |
|---|---|---|
| `FEED_TOMBSTONE` | `appendEventInTx` 读**当时的** `CanvasDoc.generation`（已是新代）→ 墓碑落新代 → `foldEventsToSnapshot` 只折同代事件 → 新代投影把刚恢复的节点标成已删 | `runtime-feed:124-147`、`:314-325` |
| `NODE_DELETED` | 该节点在飞的 `ArtifactProjection` 被打成 `orphaned` | `sweeper:199-202` |
| `EXEC_FINALIZE` | 契约文案就是「节点已删除，交付不可能」→ 走退款收口 | `team-credit:428`、`:435-438` |

**只改队列行挡不住**：义务可能已经是 `CLAIMED`——执行函数拿着 claim 时的旧结论继续写。因此①对齐搬进换代事务（让新代从第一刻起投影就是对的），②义务消费前重读当前行（让已经起跑的那批也认新事实）——两条都要，见 §3.3.11。

**对齐位置**：`vacuumReplace` 的 `inTx` 回调内（`repository:805`），**在 `generation++`、快照写入、增量整表删之后，事务提交之前**。此时：

- `lockProject` 已由 `vacuumReplace:727` 持有（advisory xact 锁 → 事务结束释放）；
- `CanvasDoc.generation` 已是新代；
- `CanvasDocUpdate`/`CanvasDocCoalesced` 已整项目删空（`:801/:804`）；
- 提交则代数与投影一起可见；回滚则代数不动（§3.3.5 的「未提交 ⇒ 重启后 ABORTED」继续成立）。

**期望集来源**：`buildRestorePayload` 算好随 payload 返回（§3.3.2 的 `expectedNodes`）。它在进锁前从**快照字节**算出，内容与重建字节等价已由 `vacuumEquivalent` 断言，因此锁内不再解析文档——`inTx` 只做表写。

```ts
// 与 collector NODE_CREATED/RESTORED 同一个词表门（frame-effects.ts:28 的 isFrameNodeTypeName）
export function frameNodeIdsOf(doc: Y.Doc): Set<string> {
  const out = new Set<string>();
  for (const [id, val] of doc.getMap('nodes').entries()) {
    const type = (val as { get?: (k: string) => unknown })?.get?.('type');
    if (isFrameNodeTypeName(type)) out.add(id);
  }
  return out;
}
```

**对齐算法**（新文件 `collab-restore-align.service.ts`，纯数据面，不进九段、不走帧观察器）：

```ts
export async function alignLifecycleProjectionInTx(
  tx: Prisma.TransactionClient, projectId: string, expected: ReadonlySet<string>,
): Promise<{ activated: number; deleted: number }> {
  const cur = await tx.nodeLifecycle.findMany({
    where: { projectId, isCurrent: true }, select: { nodeId: true, lifecycleSeq: true, state: true },
  });
  const byId = new Map(cur.map((r) => [r.nodeId, r]));
  let baseSeq = (await tx.$queryRaw<{ max: bigint | null }[]>`
    SELECT MAX("lifecycleSeq") AS max FROM "NodeLifecycle" WHERE "projectId" = ${projectId}::text`)[0]?.max ?? 0n;
  baseSeq += 1n;                                           // 与 nextSeqBase:159-163 同口径（MAX+1）

  const needActive = [...expected].filter((id) => byId.get(id)?.state !== 'ACTIVE');
  const needDeleted = cur.filter((r) => r.state === 'ACTIVE' && !expected.has(r.nodeId)).map((r) => r.nodeId);
  const flip = [...new Set([...needActive.filter((id) => byId.has(id)), ...needDeleted])];
  if (flip.length > 0) {
    await tx.nodeLifecycle.updateMany({ where: { projectId, nodeId: { in: flip }, isCurrent: true }, data: { isCurrent: false } });
  }
  const rows = [
    ...needActive.map((nodeId) => ({ nodeId, state: 'ACTIVE' as const })),
    ...needDeleted.map((nodeId) => ({ nodeId, state: 'DELETED' as const })),
  ].map((r, i) => ({ ...r, lifecycleSeq: baseSeq + BigInt(i) }));
  if (rows.length > 0) {
    await tx.nodeLifecycle.createMany({
      data: rows.map((r) => ({ projectId, nodeId: r.nodeId, lifecycleSeq: r.lifecycleSeq, isCurrent: true, state: r.state, walSeq: 0n })),
    });
    // fence：与末事件同值（needActive/needDeleted 互斥 ⇒ 每个 nodeId 至多一行）
    await tx.$executeRaw`
      INSERT INTO "DeliveryFence" ("projectId", "nodeId", "fenceSeq", "state", "updatedAt")
      SELECT ${projectId}::text, n, s, st, now()
      FROM unnest(${rows.map((r) => r.nodeId)}::text[], ${rows.map((r) => r.lifecycleSeq)}::bigint[], ${rows.map((r) => r.state)}::text[]) AS t(n, s, st)
      ON CONFLICT ("projectId", "nodeId") DO UPDATE SET "fenceSeq" = EXCLUDED."fenceSeq", "state" = EXCLUDED."state", "updatedAt" = now()`;
  }
  return { activated: needActive.length, deleted: needDeleted.length };
}
```

**为什么 `needActive` 的判据是 `byId.get(id)?.state !== 'ACTIVE'`**：同时覆盖「当前行缺失」与「当前行 DELETED」两档。前者产新 `lifecycleSeq` 行、无翻转；后者翻旧行再插新行。

**五条不可省略的性质**：

1. **在 `vacuumReplace` 的同一事务内**（不是 VERIFYING、不是另一个事务）。`NodeLifecycle`/`DeliveryFence` 不在 `GUARDED_WRITE_MODELS`（C 档），但 actor 的 flush 临界区是另一写者——`vacuumReplace` 已持 `lockProject`，actor 的 `persistFramesInTx` 同锁，因此 `MAX+1` 不会重号。
2. **历史行保留**：只 `isCurrent=false` 翻转，**不删行**（partial unique `WHERE isCurrent` 保证单活；`lifecycle.ts:60-62`）。
3. **零义务、零 feed、零退款**：不写 `LifecycleObligation`、不 `feed.appendEvent`、不动 `RefundObligation`。钱和素材库资产保持原样——`NodeArtifact`/`Media` 不受本对齐影响。
4. **`walSeq=0n`**：与 genesis 播种同口径（`persistFramesInTx:242`）——这批行不是帧触发的。
5. **期望集两个方向互斥**：`needActive ∩ needDeleted = ∅`（一个 id 要么在期望集里要么不在），因此 `rows` 里每个 `nodeId` 至多一行，不触 `onnflict` 同行两次的禁形；fence upsert 按 `nodeId` 去重后再写（沿用 `upsertFencesInTx:176-181` 那条 unnest 三数组 + `ON CONFLICT` 形态）。

**`kind='maintenance'` 不跑**：真空内容没变，再写一轮生命周期行没有意义；且 `switchingStage` 只在 `op.kind === 'restore'` 时把对齐钩子传进 `inTx`。

**幂等与崩溃**：

- 对齐在事务内 ⇒ 失败即整笔回滚（代数不动、投影不动），不是「半对齐」。
- 换代提交后崩溃在 VERIFYING 之前：重启走 roll-forward（`generation >= target`），VERIFYING 只比 hash，**不再重跑对齐**（已随提交落定）。
- 事务内重入（理论不可达——同一 op 不会并发两次换代）：`byId` 按当时的当前行重算，已对齐的部分自然是空集。

**验收锚（§4 用例 35）**：快照后删节点甲、新建节点乙，恢复到该快照 →

| 断言 | 通过条件 |
|---|---|
| 甲被恢复 | 当前行 `state='ACTIVE'`（新 `lifecycleSeq`），`DeliveryFence.state='ACTIVE'` 且 `fenceSeq` = 该新行的 `lifecycleSeq`；甲旧行 `isCurrent=false` 仍在 |
| 乙被拿掉 | 当前行 `state='DELETED'`，`DeliveryFence.state='DELETED'`；**不新插删除义务**（`LifecycleObligation` 计数不变） |
| 钱和已完成义务 | `RefundObligation` 行数不变；已是 `DONE` 的义务不改写 |
| 未消费的删除义务 | 恢复完成后跑一轮清扫：新代 `RuntimeEvent` 没有甲的 `node.deleted`；甲的在飞 `ArtifactProjection` 不被打成 `orphaned`；不新增退款 |
| 非帧脏行（§0.4-7） | 手工插入一条非帧 `nodeId` 的当前 `ACTIVE` 行 → 恢复后该行 `DELETED`；`frameNodeIdsOf` 不含该 id。对齐函数不加类型过滤 |

#### 3.3.11 删除义务消费前认当前行（收口 21 + A3/A4）

**问题**：对齐解决「新代从第一刻起投影正确」，但**已经 CLAIMED 的义务**是在对齐之前起跑的：`claim()`（`sweeper:104-149`）只按 `state` 与租约挑行，`execute()`（`:153-158`）直接调三条副作用执行器，**零生命周期重读**。恢复把甲从 DELETED 翻回 ACTIVE 之后，一条已经起跑的 `EXEC_FINALIZE` 仍会按「节点已删除」去收口退款。

**三条执行器各自一把事务，第一句 `lockProject`、随后重读当前行**：

| 执行器 | 现状（`bfb9c8d9`） | v7 |
|---|---|---|
| `executeFeedTombstone:173-192` | 去重 `projectId+kind='node.deleted'+payload->>'nodeId'`（**不看代**）→ `feed.appendEvent()`（**另开连接**） | 一个事务：`lockProject` → 重读 `isCurrent`；`ACTIVE` ⇒ `return true`（记 DONE，不写墓碑）；`DELETED` ⇒ 去重**加 `generation = 当时 CanvasDoc.generation`** → `feed.appendEventInTx(tx, …)`（同事务提交） |
| `executeNodeDeletedCleanup:195-206` | `updateMany({state: pending/projecting} → orphaned)` + `requestReconcile` | 一个事务：`lockProject` → 重读；`ACTIVE` ⇒ `return true`（不打 orphan、不入队 reconcile）；`DELETED` ⇒ 原逻辑 |
| `executeExecFinalize:163-170` | `collectExecFinalize` + `drainRefundObligations` | 先一把短事务（`lockProject` → 读当前行 → **提交**）。提交之后：`ACTIVE` 跳过 `collectExecFinalize`，**仍调** `drainRefundObligations`。持有 `lockProject` 时禁止进入资金事务（§0.4-8）。零资金动作只在 `lockBalance` 之后的 `FOR UPDATE` 里判定 |

**A4：墓碑去重带当前代 + 与判定同事务**

```ts
private async executeFeedTombstone(pid: string, nodeId: string, walSeq: bigint): Promise<boolean> {
  if (!pid) return true;
  return this.prisma.$transaction(async (tx) => {
    await lockProject(tx, pid);
    const cur = await tx.nodeLifecycle.findFirst({
      where: { projectId: pid, nodeId, isCurrent: true }, select: { state: true },
    });
    if (cur?.state === 'ACTIVE') return true;                    // 义务失效：节点已复活
    const head = await tx.$queryRaw<{ generation: number }[]>`
      SELECT generation FROM "CanvasDoc" WHERE "projectId" = ${pid}::text`;
    const generation = head[0]?.generation ?? 0;
    const dup = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "RuntimeEvent"
      WHERE "projectId" = ${pid}::text AND "kind" = 'node.deleted'
        AND generation = ${generation}::int                        -- A4：代际谓词
        AND payload->>'nodeId' = ${nodeId}::text
      LIMIT 1`;
    if (dup.length > 0) return true;                               // 同代幂等（崩溃窗）
    const lifecycleRow = await tx.nodeLifecycle.findFirst({
      where: { projectId: pid, nodeId, walSeq }, select: { lifecycleSeq: true },
    });
    await this.feed.appendEventInTx(tx, pid, 'node.deleted', () => ({
      nodeId, lifecycleSeq: (lifecycleRow?.lifecycleSeq ?? 0n).toString(),
    }));
    return true;
  }, { timeout: 10_000, maxWait: 5_000 }).then((ok) => {
    if (ok) this.feed.notifyProject(pid);                          // 提交后通知（事务内禁）
    return ok;
  });
}
```

- **为什么必须带代**：`foldEventsToSnapshot` 只折 `e.generation === generation` 的事件（`runtime-feed:314-325`）。恢复换代后旧代 `node.deleted` 还在；用户再删该节点时若去重不看代会直接返回成功 ⇒ **新代 feed 没有墓碑，执行徽章仍显示节点活着**。交付被 fence 挡住，但 feed 已经错了。
- **为什么必须 `appendEventInTx`**：`appendEvent()`（`:152-160`）自开事务、另拿连接，看不到本次判定事务里未提交的代数，也不能与判定同生共死（判定说 DELETED、事件写失败回滚后义务白记 DONE）。
- **同代「删除→撤销→再删除」的去重是原有行为**，本批不改；代际谓词只盖住「恢复之后的第一次删除」。

**A3：退款的零资金动作判定在资金事务 `lockBalance` 之后**

v6 的形态是「清扫器先开短事务判 ACTIVE → 提交 → 再调 `collectExecFinalize`/`drainRefundObligations`」——这个窗口里恢复可以把节点翻回 ACTIVE，随后仍按「节点已删除」退款。而且 `drainRefundObligations:405-418` 扫的是**全局 PENDING 队列**：节点已复活就整段 `return`，会把其它项目的退款一起饿死。

**定案**：资金事务首句仍是 `lockBalance`（`team-credit.service:433`，契约 20 锁序不动），**之后**加一步判定：

```ts
// drainRefundObligation（:421-464）事务体内，lockBalance 之后
const tx = await this.ledger.ledgerTx(raw);
await this.ledger.lockBalance(tx, intent.teamId);
// A3：这笔意图对应的节点当前还在册且活着？
// **两族锁+平读（Ruling E，2026-11-28 EPQ 实测勘误）**：翻转形态=旧行 UPDATE isCurrent=false
// + 新 ACTIVE 行 INSERT（恢复/撤销同形）。三种写法在 READ COMMITTED 下都有洞：
//  ① 单语句 `WHERE … AND isCurrent FOR UPDATE`：翻转未提交时开始会阻塞在旧行锁上，提交后
//     EvalPlanQual 只重判**旧行**谓词（isCurrent=false 不再匹配），新插入行不在该语句快照里
//     ⇒ 0 行 ⇒ 按「缺失=DELETED」退款。
//  ② 一次族锁 + `AND isCurrent FOR UPDATE`：族锁快照可能漏掉上一笔翻转刚插入的当前行
//     （提交落在两条语句之间），第二条语句仍落进 ① 的 EPQ 空集。
//  ③ 一次族锁 + 平读：族锁漏锁的行可被下一笔翻转更新，平读看到「翻转未提交的旧版本」。
// 定案=族锁两次（谓词只含 projectId+nodeId ⇒ EPQ 恒可重判；第二次的新快照覆盖存在提交的
// 翻转并锁住新当前行）+ 平读（新快照取最新提交态）。
await tx.$queryRaw`
  SELECT 1::int AS one FROM "NodeLifecycle"
  WHERE "projectId" = ${intent.projectId}::text AND "nodeId" = ${intent.nodeId}::text
  FOR UPDATE`;
await tx.$queryRaw`
  SELECT 1::int AS one FROM "NodeLifecycle"
  WHERE "projectId" = ${intent.projectId}::text AND "nodeId" = ${intent.nodeId}::text
  FOR UPDATE`;
const curRows = await tx.$queryRaw<{ state: string }[]>`
  SELECT state FROM "NodeLifecycle"
  WHERE "projectId" = ${intent.projectId}::text AND "nodeId" = ${intent.nodeId}::text AND "isCurrent"`;
if (curRows[0]?.state === 'ACTIVE') {
  // 节点已回到画布：这笔义务零资金动作结清（不 CAS FAILED、不冲销冻结）
  await tx.refundObligation.updateMany({ where: { id: ob.id, state: 'PENDING' }, data: { state: 'SETTLED' } });
  return;                                                   // 只跳过这一笔——外层 for 继续下一笔
}
// …既有 CAS RUNNING→FAILED + anti-join 冲销…
```

- **只跳过这一笔**：`drainRefundObligations` 的 for 循环照常推进，其它项目的义务不受影响。
- **不把 `lockProject` 塞进资金事务**：恢复事务是「项目锁 → 生命周期行」，资金事务是「余额锁 → 生命周期行」——两边都不会反过来等对方，**锁序不成环**。资金域「先 `lockBalance`」的契约不动。
- **清扫器侧**：当前行 ACTIVE 时跳过 `collectExecFinalize`（不新造义务），**仍调 `drainRefundObligations`**（队列继续转）。
- **公平抢到锁的旧删除可以先退款再被恢复盖过**：这是 v6 已接受的「扣费不随快照回滚」。判定与退款同一事务之后，不再存在「画布上节点已活着、这笔退款还按删除收口」——**该结论以「族锁两次 + 平读」形态为前提**（Ruling E 勘误：单语句与「一次族锁 + `AND isCurrent FOR UPDATE`」在 EPQ 下都会返回 0 行而误判删除；见上）。
- **Ruling F（2026-11-28 边界登记，未在本次实现；2026-11-28 终审勘正界限）**：A3 结清走 `RefundObligation` 的 `unique(intentRowId,execSeq)` 槽并置 `SETTLED`，而 intent 保持 `RUNNING`；若节点随后**再次被删除**，`collectExecFinalize` 的 `skipDuplicates` 无法重建 PENDING 义务——该 intent 的冻结失去删除义务即时收口的通道。义务语义（「节点当前不可交付」）在第二次删除时不成立。
  **终审勘正（2026-11-28）——界限不是「只能由 deadline reaper 兜底」**：`deadline` reaper 的批〇对「心跳活着」的行**结构性放行**（`intent-reconcile.service.ts:246-250`：`if (row.heartbeatAt >= row.deadlineAt) return;`），所以一条**持续心跳且已越过 deadline** 的 RUNNING 意图**永远不会被该批收敛**。真实的释放界限有两条：①**执行完成** → 交付栅栏 → R3 `orphaned-refund`（`artifact-commit.service.ts:400-408`，投影行 `orphaned` ⇒ `rollbackDeliveryFailed` 冲销冻结）；②**心跳停摆**（`heartbeatAt < deadlineAt`）→ 批〇 deadline 收敛（5 min 轮询周期）。故**不存在「≤15 分钟必释放」的 SLO**——心跳活着的死结会把冻结带到执行完成或进程停摆为止。
  **用户签收裁定（2026-11-29，关闭不维持）**：**本项不留到生产。** 义务语义是「这一代删除使节点当前不可交付」；恢复或撤销把节点翻回 `ACTIVE` 时把 `unique(intentRowId, execSeq)` 烧成 `SETTLED`，同一次执行里再删除就无法再建 PENDING——**「恢复后再删」是 Y6 上线后的正常画布动作，不是边角**。当前实现在资金方向上是收紧的（活节点不会被误退款），冻结时长是放开的；开发测试没有用户资金，故不挡 2026-11-29 的推送，但**有真实冻结之前，下一份 spec 必须把唯一键扩进生命周期代（或义务代）**，让新的一次删除能插入新的 PENDING。**明确不采用**：①把 `SETTLED` 重新武装回 `PENDING`（会和 drain 抢同一行）；②`ACTIVE` 时留下 PENDING 不结清（会占住 batch 50 的队头）。
- `GenerationIntent` 已有 `projectId`/`nodeId`（`schema.prisma:1464-1465`），无需 join。

**这条规则同时覆盖画布上的撤销删除**：撤销也是新开一条 `ACTIVE` 行（`lifecycle.ts:84-89`），今天同样不会取消未消费的删除义务。加了判定后撤销删除也会让未消费的义务失效——**行为改进而非回归**：义务语义是「节点当前不可交付」，节点回来了就不该退款。

**为什么不能只在 `claim()` 里判**：claim 与 execute 之间隔着整批执行（`OBLIGATION_BATCH=32`）——判在 claim 上等于把窗口拉长到一批。

**失败分支推演**：

| 分支 | 行为 | 可达性 |
|---|---|---|
| ① 当前行 ACTIVE（恢复/撤销翻回来了） | 墓碑/清理两条记 `DONE` 零副作用；退款那条在资金事务内记该笔 `SETTLED` | 可达（用例 39 实弹锚） |
| ② 当前行 DELETED | 按今天逻辑执行 | 常态 |
| ③ 当前行缺失（从未在册） | 按 DELETED 处理（与 `evaluateDeliveryFence` 的 `unregistered` 同向） | 可达（词表外 type 节点零播种） |
| ④ 同代重复删除 | 墓碑去重命中 → DONE（原有行为） | 常态 |
| ⑤ 恢复后再删同一节点 | 旧代墓碑因代际谓词不命中 → 新代墓碑正常落库（**A4 修复点**） | 可达（用例 43） |
| ⑥ 取锁/资金事务超时（P2024 前科） | 执行器返回 false → `fail` 档 attempts+1 → 下轮重试（`>=5` 转 `DEAD`） | 可达（既有机械） |

**观测**：新增 `collab_lifecycle_obligation_skipped_total{kind,reason='node-revived'}`（Counter）。

### 3.4 可见态重建触发数字

| 档 | 数字 | 落点 |
|---|---|---|
| 恢复需求 | 无阈值（人工） | C9 入口 |
| schema 翻转 | `CANVAS_DOC_SCHEMA_VERSION` 变更时 | 现有启动断言 + reset/vacuum |
| 删除项残留 | `tombstoneBytes ≥ max(1 MiB, snapshotBytes × 0.25)` | `repo.compact()` 成功返回前（§0.4-5；`tombstone` 与 `newSnapshot` 已在函数内） |

命中 → `collab_gc_shell_rebuild_candidate_total.inc()` + `yjs_gc_shell_bytes` Gauge 单点 set。健康阈值：候选计数 `counter-delta` 增量>0 记 P1（建议档），**不触发任何自动动作**。与既有 `AUTO_VACUUM_RESIDUE_RATIO=0.6` 自动执行器无关、不改。

### 3.5 表膨胀监控

**新文件** `collab-relations.metrics.ts`：

| 指标 | 类型 | SQL/口径 |
|---|---|---|
| `collab_relations_dead_tup{table}` | Gauge | `n_dead_tup` |
| `collab_relations_live_tup{table}` | Gauge | `n_live_tup` |
| `collab_relations_last_autovacuum_seconds{table}` | Gauge | `EXTRACT(EPOCH FROM (now() - last_autovacuum))`；**NULL 写 -1** |
| `collab_relations_stats_fail_total` | Counter | 采集失败 |
| `collab_relations_dead_tup_max` | Gauge | **无标签：三表取 max**（健康门禁专用） |
| `collab_relations_last_autovacuum_seconds_max` | Gauge | 无标签：三表取 max，**排除 -1**（全 -1 时写 -1） |

`{table}` 固定三值：`CanvasDocUpdate`/`CanvasDocSnapshot`/`CanvasDocCoalesced`。

> **为什么必须有 `_max` 聚合系**：`check-collab-health.mjs:52` 的 `get(name, labels)` 在 `labels` 省略时 `labelsMatch` 恒真，只返回**任意一个** label 系列；`:326` 的 `gauge-max` 消费正是这个值。给带 label 的指标挂阈值 = 读随机表 = 假门禁。健康阈值因此挂 `_max` 名（`THRESHOLDS` 键 ⊆ `*.metrics.ts` 提取集仍成立）。

接法：`registerMetricsCollector`（`collab-observability-wiring.ts` 惯例），**只挂 api**（与 `yjs_updates_rows_total` 同款——worker 无 gateway 读者）。

**失败分支推演**：

| 分支 | 行为 | 可达性 |
|---|---|---|
| ① `pg_stat_user_tables` 查不到表 | 不 set 该 label（保留上次值）+ `stats_fail_total`；**禁置 0**；`_max` 从其余已知表算 | 可达（权限/表重建） |
| ② `last_autovacuum` 为 NULL | 写 `-1`；`_max` 排除 `-1`；阈值判据显式排除 | 可达（新库首日） |
| ③ 采集超时/池饥饿 | try/catch 跳过本次样本，不阻塞其他指标 | 可达（`P2024` 前科） |
| ④ 三表全查不到 | `_max` 写 `-1`（可辨识的「无数据」而非 0） | 可达 |

**健康阈值**（`collab-health-thresholds.mjs` + `check-collab-health.test.mjs`）：`collab_relations_dead_tup_max` `gauge-max 100000` P1；`collab_relations_last_autovacuum_seconds_max` `gauge-max 86400` P1；`collab_relations_stats_fail_total` `counter-delta 0` P1。

### 3.6 容量模型 + 双口径

`scripts/collab-capacity-model.mjs`（纯读）：输入两进程 `/metrics` 文本 + env 上界，输出派生量（内存占用率 / 单 doc 平均字节 / 连接密度 / compact 写放大 / 增量行斜率）。除零保护。CI 载体=`scripts-node-test`（**须在 `verify-manifest.mjs:83` 点名**）。

**双口径**（落 `collab-ops-runbook.md` 新节）：服务端口径=`A + 253B × 活节点 + ~15B × 累计删除项`（不含 tombstone 与客户端 keep）；客户端口径=服务端 + UndoManager 栈内 `keep` 保留量（E26，`keep` 不随 update 传输）。新 `yjs_snapshot_bytes_per_live_node` 在 `repo.compact()` 成功返回前 observe：`newSnapshot.length / max(1, temp.getMap('nodes').size)`（§0.4-5）。

### 3.7 恢复演练装置（批内本机）

**A. PG 逻辑备份/恢复**（int，`collab-core` 载体）：`collab-pg-backup-restore.int.spec.ts`——`pg_dump -Fc` 六表族 → scratch 库 → `pg_restore` → 断言表集/行数/世代纪律/`SystemHistory` 单行 → 在 scratch 上跑通一次 C9 → `DROP DATABASE`。**（T20 实测勘正：六表族无法独立恢复——`-t` 级 dump 不带 enum `MaintenanceStage`/trigger fn `set_updated_at()`/FK 祖先 `CanvasProject→Team→User`，C9 还需 `CollabOpsGate` 两行。故实际形态=schema 走全库 `--schema-only` + data 走六表族+FK 祖先+`CollabOpsGate`，仍为真 dump/真 restore/真行数对拍。六表族作「数据面有界」经三条负控证明。）** `PG_BIN_DIR` 或 PATH 探测；**缺失即红**（`check-int-coverage` 零 skip 硬门）。

**B. MinIO 版本化**：mock 调用序单测（`scripts-node-test`）+ `--live` 对本地 MinIO 实跑产出证据文件（**不进 CI**，RustFS 能力未验）。**不改变**「服务器侧无备份」结论。

---

## §4 验收标准（红测先行）

**先失败测试（v3 编号稳定保留；5/12/22/30/35 改写；31-34 第三轮新增；39-41 第四轮新增；42-46 第五轮新增）**：

1. **门限—行数**：`pendingRows=31` 且年龄<10min 且字节不足 → 不 compact；`=32` → compact（`rows`）。
2. **门限—字节**：`131071` → 不；`131072` → 是；`baseBytes=8MiB` 时 `167772` 以下不、`167773` 是（§0.4-1 整数除法）。
3. **门限—年龄**：`pendingRows=1` 且 `oldestPendingAgeMs≥600000` → compact（`age`）；`=599999` → 不。
4. **门限—最小间隔**：`elapsed=59.9s` → 不（即使 rows 达标），且**不查库**（断言 repository 方法零调用）。
5. **门限—失败不折（改写）**：① 段一抛错 → **不 compact**、计 `stats-error`、写路径不抛；② 段二抛错 → 同上；③ `pendingRows=10000` → **段二零调用**且因 `rows` 折叠（两段式成本证明）。
6. **门限—worker 首 tick 不风暴**：`lastAt` 未播种 + `pendingRows=1` + `oldestPendingAgeMs=1000` + 字节不足 → **不 compact**（B4 回归锚）。
7. **门限—两侧一致**：同 stats 输入，api 与 poller 产生同一决定。
8. **保留下界与钳制**：`K=2` → 当代保 2（现状锚）；`K=3` → 第三次发布后仍保 3；`K=1`/`K=99` → 读取钳制到 2/10（启动日志打印生效值）。
9. **保留旧代**：`N=2` → 最近两代各保 top-1、更早整代删；`N=1` → 只保上一代。
10. **pin 豁免**：K/N 收紧时未过期 pin 引用的快照行仍在；过期后下轮收敛。
11. **旧代收敛缺口**：零写入项目 `vacuumReplace` 后 `postSwitchActions` 触发一次 prune → 按 N 收敛；**且 poller 的旧代扫描在无新写入时也收敛**（**修复前两条都红=本批 RED 锚**）。
12. **C9 正向（改写）**：造 rev1/2/3 → 恢复到 rev1 → 新代 `generation=+1`、内容=rev1 **快照行**的可见态、旧增量行清空、指针复位、op `COMPLETED`、维护行 `restoreTargetHash` 非空。**并断言生产路径零 `readAt` 调用**（spy）；**删光该代全部增量行后恢复仍成功**（锁死「没有人把尾部拼回去」）。
13. **C9 中间行已 purge 仍正确**：恢复到 rev1、同代 `seq∈(rev1.stateSeq, pgSeq]` 的行已被 `purgeBelow` 删 → 仍成功且内容=rev1 快照态。
14. **C9 rev0**：坐标 `(g,0,0)`（genesis 行在）→ 成功；可见态=genesis 态。
15. **C9 快照行缺失**：→ `404 RESTORE_POINT_UNAVAILABLE`，零 freeze 零换代（`canvasDocSnapshot.count()` 与 `CanvasDoc.maintenanceId` 前后相等）。
16. **C9 future / stale**：`generation>当前` → `400 RESTORE_POINT_FUTURE`；`confirmGeneration≠当前` → `409 RESTORE_GENERATION_STALE`；两者闸前后均 `maintenanceId IS NULL`。
17. **C9 pin 活跃**：→ `aborted: canary-pin-active`，解冻。
18. **C9 unsupported root**：`Y.Text` 根 → `aborted: restore-unsupported-root`，零换代。
19. **C9 等价断言失败**：注入一份 `rebuildDocFaithful` 后内容≠源快照的布景 → `aborted: restore-equivalence-failed`，零换代、解冻（**断言不是 FAILED**）。
20. **C9 幂等**：同 `idempotencyKey` 重放 → 同 `maintenanceId`、generation 只 +1。
21. **C9 崩溃不续跑（端到端）**：`REBUILDING` 段 kill → boot（`resumeActiveOnBoot`）→ op `ABORTED` + `reason='restore-resume-unsupported'` + 解冻 + `generation` 不变。
21b. **C9 SWITCHING 损坏态防御（新增）**：手工把 `stage` 置 `SWITCHING` 且代数未前进 → `run()` 落 `FAILED` + error 含 `switch-without-generation` + **`repo.loadForHydration` 零调用**（证明未以当前态重建）。
22. **C9 通过条件不假绿（改写 + A1）**：① 清空维护行 `restoreTargetHash` → VERIFYING `FAILED`，且**重新读库**确认 `stage='FAILED'`（A1：修前 `persistError` 的写在测试态被写门挡住、空 catch 吞掉，返回值说 FAILED 而库行仍是 `VERIFYING`——本档在 A1 前必红）；② `restoreTargetHash` 为空**且**库里最新审计是 `EXPORTING`（带 `exportHash`）→ **仍 FAILED**（禁止回落 EXPORTING 判据）；③ 失败后 `CanvasDoc.maintenanceId` 仍非空（FAILED 持留=只读维持，`advance` 只对 COMPLETED/ABORTED 清闸）。
23. **C9 恢复点目录**：`GET .../restore-points` 返回剪枝后仍在的坐标集；不含已 prune 的。
24. **GC 壳候选**：`tombstoneBytes=1MiB ∧ snapshotBytes=8MiB` → 不计数；`snapshotBytes=2MiB` → +1。
25. **bloat gauge**：真 PG 下三表 + `_max` 有样本；人为 DELETE 后 `n_dead_tup>0`；SQL 失败 → `stats_fail_total` 且不置 0；`last_autovacuum` NULL → `-1` 且 `_max` 排除。
26. **容量模型**：给定 metrics 样本 → 派生值正确（含 `loaded_documents=0` 除零保护）。
27. **双口径 histogram**：compact 后 `yjs_snapshot_bytes_per_live_node` 有样本。
28. **PG 备份演练**：dump→scratch restore→断言→C9 可跑→drop 全绿。
29. **MinIO 版本化（mock）**：调用序六步；`--live` 本地实跑产出证据。
30. **drift 口径（改写）**：维护闸持有期间行集不变 → `rebuildCanonical`/shrink 的 `updateRowCount === repo.count(pid)` → `vacuumReplace` 不抛 `vacuumRowsDrifted`；**修复前该用例红**（`hydrate.updates.length` 与实际行数不等）。
31. **扫描公平性（新增）**：造 60 个可折候选 → 第一 tick 处理前 50（cursor 前进）→ 第二 tick 处理剩余 10，**第 51-60 名被 `repo.compact` 调用**；`lastCompactAt` 未播种时正确。
32. **维护关闸（新增）**：`maintenanceId` 非空的项目——① 折叠候选 SQL 不返回它；② `resumePurges` 不对它调 `purgeBelow`；③ 旧代扫描不对它调 `pruneSnapshots`；④ `maybeCompact` 不调 `repo.compact`（计 `maintenance`）；⑤ **闸持有期间直接调 `purgeBelow`，`CanvasDocUpdate` 行数不变**（正确性落 DELETE 谓词——这是收口 2 的实弹锚）；⑥ **`pruneSnapshots` 仍收敛非目标快照行**（证明不是整段跳过）。
33. **续跑入口（新增，单元）**：直接 `run(maintenanceId)`（**不带 `buildRebuildPayload`**）对停在 `REBUILDING` 的 restore op（`generation < target`）→ `ABORTED` + `reason` + `frozen` 清除 + `repo.loadForHydration` **零调用**（证明未进段循环、未读当前态）。
34. **请求前置校验（新增）**：快照 `stateHash` 不符 → `409 RESTORE_SNAPSHOT_CORRUPT`；`schemaVersion` 不符 → `409 RESTORE_SCHEMA_MISMATCH`；`snapshotRev='-1'`/`'abc'`/`'1.5'` → `400 RESTORE_POINT_INVALID` 且**零开闸**；两者 `CanvasDoc.generation` 与 `maintenanceId` 前后不变；**校验失败后 `CanvasDoc.maintenanceId` 必为 NULL**（抛错回滚，非孤儿闸）。
35. **生命周期对齐（改写，收口 20）**：快照后删节点甲、新建节点乙 → 恢复到该快照 → ① 甲当前行 `state='ACTIVE'`（新 `lifecycleSeq`），`DeliveryFence.state='ACTIVE'` 且 `fenceSeq` = 该新行值，甲旧行 `isCurrent=false` 仍在；② 乙当前行 `state='DELETED'`、`DeliveryFence.state='DELETED'`，**不新插删除义务**（`LifecycleObligation` 计数不变）；③ `RefundObligation` 行数不变，已是 `DONE` 的义务不改写；④ **对齐与换代同事务**：注入一个在 `alignLifecycleProjectionInTx` 内抛错的桩 → 换代整笔回滚（`CanvasDoc.generation` 不变、`CanvasDocUpdate` 行集不变、`CanvasDocSnapshot` 无新行、`maintenanceId` 由后续 ABORTED 清掉）；⑤ 恢复完成后跑一轮清扫（`LifecycleObligationSweeper.tick()`）：新代 `RuntimeEvent` 无 `node.deleted`（甲），甲的在飞 `ArtifactProjection` 不被打成 `orphaned`，`RefundObligation` 不新增。⑤ 依赖 §3.3.11 已经落地，并且删除甲时留下的义务仍是未消费的 PENDING。只写对齐、不改清扫器时，这条要么红，要么因为没有 PENDING 义务而假绿。与用例 39 同一批验收。
36. **恢复控制器可用性（新增，收口 3 + A6）**：`PROJECT_OWNER`（含团队 OWNER）在**未设 `COLLAB_ADMIN_TOKEN`** 的环境下**五个端点**全通；非 OWNER 编辑者 403；`GET .../restore/status` 只返回 `kind='restore'` 的最新一条（不受并存的 maintenance 操作干扰）。
37. **幂等载荷对账（新增，收口 3 + 定案 22）**：已提交后的重放走事务外 `findUnique`（§0.4-3 ①），不走 0 行分支。同 key 同项目但 `restoreGeneration` 不同 → `409 IDEMPOTENCY_PAYLOAD_MISMATCH`、**不换代**；同 key 同坐标但 `restoreConfirmGeneration` 不同（项目已换代后重发）→ 同上 **409**、不换代（这是 `restoreConfirmGeneration` 落列的实弹锚——v5 的「从坐标推出」形态下该断言必假绿）；同 key 同四项 → 同 `maintenanceId`、代数只 +1；同 key 但 `kind` 不同（先 maintenance 后 restore）→ 同上 409。
38. **年龄门承诺边界（新增，收口 4）**：造 120 个候选（>50×2）→ 三个 tick 后第 101-120 名被扫到；断言 `stats-error` 轮次**不更新 `lastCompactAt`**（下一 tick 立即重试，不等 60s）。
39. **义务清扫认当前行（改写，收口 21 + A3/A4）**：造三条义务各一行（`FEED_TOMBSTONE`/`NODE_DELETED`/`EXEC_FINALIZE`）且当前行 `ACTIVE`（模拟恢复把她翻回来了）→ `tick()` → ① 三行均 `DONE`；② `RuntimeEvent` **无新** `node.deleted`；③ `ArtifactProjection` 行态不变（非 `orphaned`）；④ `refundObligation.count()` 不变。**A3 实弹档**：另造一笔**别的项目**的 PENDING `RefundObligation`（节点 DELETED）→ 同一 `drainRefundObligations` 批次里那笔**照常收口**（证明没有整段 `return` 饿死他人）；⑤ `teamCredit.drainRefundObligations` **仍被调用**（spy，证明 ACTIVE 档只跳 collect 不跳 drain）。反档：当前行 `DELETED` → 三行按原逻辑执行（墓碑落库、投影 `orphaned`、退款收口）。**修复前该用例红**（执行器零生命周期重读）。
40. **恢复重建零装载（§0.4-6）**：`run(restoreOp)` 到 `COMPLETED`。REBUILDING：`loadForHydration` / `readAt` / `readConsistent` / `loadForHydrationAt` 全部 0 次。EXPORTING：`loadForHydration` 1 次。VERIFYING：`loadForHydration` 1 次。反档：REBUILDING 改回「先装载再分叉」→ REBUILDING 档红。附带断言：换代后 `CanvasDocUpdate` 行数为 0，且新代 rev0 的 `state` 字节是 `restoreTargetHash` 的输入。
41. **损坏态 FAILED 落库（改写，A1）**：手工把 op 置 `stage='SWITCHING'`、`generation < targetGeneration`、`maintenanceId` 在位 → `run(maintenanceId)` → ① 返回 `failed` 且 error 含 `switch-without-generation`；② **重新读库断言 `stage='FAILED'`**（A1 修好前这里是假绿：写门抛错被空 catch 吞掉，库行仍是 `SWITCHING`）；③ `repo.loadForHydration` 零调用；④ 再跑一次 `run()` 不会重复改写（`stage` 已是 `FAILED`，无出边）。
42. **提交前失败落 ABORTED（§0.4-4，A2）**：① `alignLifecycleProjectionInTx` 抛错 → `aborted` / `switch-tx-rolled-back`、`frozen` 已清、代数与增量行集不变、无新快照行、闸已清；② `buildRestorePayload` 抛 DB 异常 → 外层 catch → `aborted` / `restore-rebuild-failed`、`frozen` 已清、代数不变、**重新读库 `stage='ABORTED'`**；③ `restoreTargetHash` 独立事务抛错 → 同一外层 catch 档，同样 `ABORTED` + 解冻。已提交后的 VERIFYING 失败仍是 `FAILED` 且 `frozen` 保留。`kind='maintenance'` 的外层 catch 仍是 `FAILED`。库内 `SWITCHING` 且代数未前进 → `FAILED`（重新读库），不折成 `ABORTED`。
43. **墓碑代际去重（新增，A4）**：① 恢复换代后，旧代已有一条 `node.deleted`（甲的）→ 在新代再删甲 → 清扫后**新代** `RuntimeEvent` 有甲的新 `node.deleted`（旧代那条不吞它）；② 同代重复删除第二次（去重命中）→ 无第二条事件（原有行为不变）；③ `appendEventInTx` 与判定同事务：注入 `appendEventInTx` 抛错 → 义务不被记 `DONE`（回滚到 `CLAIMED` 过期重派）。
44. **退款判定在资金事务内（新增，A3）**：造甲节点 `DELETED` 状态下产生一笔 `RefundObligation`（PENDING）→ **在同一资金事务边界内**把甲翻成 ACTIVE（模拟恢复已提交）→ `drainRefundObligations` → ① 该笔 `SETTLED`；② `GenerationIntent` **仍是 `RUNNING`**（未被打 FAILED）；③ 冻结金额未变（无 `release` 台账行）；④ 同批另一笔正常义务照常 `collected`。反档：把判定挪回清扫器侧的事务外预判 → 本用例红（窗口里翻转后仍退款）。
45. **关闸事务 FOR SHARE 抗剪枝 + 幂等三路（§0.4-3、A5）**：① 请求事务已写闸、已 `FOR SHARE` 点读、未提交，另一连接 `pruneSnapshots` 阻塞（`pg_locks` 可见等待）→ 请求提交后目标行仍在；② 剪枝先提交 → `404 RESTORE_POINT_UNAVAILABLE`、`maintenanceId` 回到 NULL；③ 同项目并发同键同四项 → 后到者走 **0 行分支**，返回同一 `maintenanceId`，不换代；④ 同项目并发同键载荷不同 → 一方成功，另一方 `IDEMPOTENCY_PAYLOAD_MISMATCH`；⑤ 跨项目同键 → `IDEMPOTENCY_KEY_MISMATCH`，响应不含对方 `maintenanceId`（测事务外快路径与 `P2002` 兜底；不拆 `lockProject` 去逼 0 行分支看见别的项目）。③④ 的编舞：旁路连接先持 `lockProject`，两个 `request` 都已通过 `findUnique` 并阻塞，再释放旁路锁。「先提交再重放」只打快路径，不能当 ③④ 的证据。反档：点读去掉 `FOR SHARE` → ①的目标行被删。
46. **所有者 resume（新增，A6）**：① 造「换代已提交 + `restoreTargetHash` 对不上」的 FAILED → `POST …/restore/resume`（**未设 `COLLAB_ADMIN_TOKEN`**、`PROJECT_OWNER`）→ 拨回 VERIFYING 并 `run()` 到终态（`run()` 是 `void` 异步，测试必须轮询到库里 `stage` 进入 COMPLETED/FAILED，不许只看 HTTP 200）；② 代数未前进的 FAILED → `409 NEW_OPERATION_REQUIRED`（现码 `resume:692-698` 已按代数返回这个 code，本批只把那次 `update` 改成持锁，不在控制器再写第二套代数判断），换新幂等键再请求 → 走 FAILED 接管（`SUPERSEDED` 旧行 + 新 op）；③ 同键重放（op 已 `COMPLETED`/`ABORTED`）→ 返回**同一** `maintenanceId`、不换代；④ 同项目并发双发同键 → 后到者走 **0 行分支**返回在档 op（载荷不符时 `409 IDEMPOTENCY_PAYLOAD_MISMATCH`）。`P2002` 只属于跨项目同键（用例 45⑤），本档不要求同项目打出 `P2002`；⑤ `resume()` 的写持锁（测试态写门下不抛 `WriteLockRequiredError`、库行确实变 VERIFYING）。

**回归锚**：compact 时间门既有四例（`collab.gateway.spec.ts:555/567/586/605`）、`check-int-coverage` 零 skip、`verify-chain --tier=full` 36/36、「当代 top-2 + 旧代各 top-1」int 用例按 N 语义改写、restore 入口 401/403/404、`compact` 七字段契约与四档 reason 零变化、`readAt`/`loadForHydrationAt` 签名与正文零变化。

---

## §5 出口判据 / 回滚 / 冻结契约

**出口五件**：①§4 的 1-46 与 21b 全绿（先红后绿）+ 回归零红；②`pnpm verify` full 36/36 + int 零 skip；③新增门禁全有 CI 载体 + 故意变红证据入 `gate-evidence/y6-gates-red.txt`；④本地 MinIO `--live` 证据在盘；⑤双评审 + 用户签收。

**回滚**：

| 变更 | 回滚 | 风险 |
|---|---|---|
| 门限 | 四阈值调 `1 行 / 1 字节 / 0 / 60 秒` → 回到「间隔一到就折」 | 低 |
| K/N | `K=2`/`N=10` 宽松档；已删快照不可逆（故 N 默认 2、pin 可挡未过期） | 中 |
| restore 路由 | 不注册即无入口；**六列留着零行为**（additive nullable/default + CHECK 对 maintenance 档恒真） | 低 |
| 生命周期对齐（换代事务内） | `switchingStage` 里 `inTx` 的对齐回调是可拆的一段；拆掉后代数仍正确、投影退回 stale（等于 v5 前形态） | 中（拆掉即恢复旧缺陷） |
| A1 `persistError` 持锁修 | 单点 revert（回到裸 `updateMany` + 空 catch）——**不要 revert**：退回即 FAILED 假绿 | 高（不可回滚档，登记） |
| A2 提交前失败 ABORTED | `switchingStage` 的 `catch` 分支单点 revert | 中（退回即只读闸） |
| A3 资金事务内判定 | `drainRefundObligation` 里 `lockBalance` 之后的那段 SELECT 可拆 | 低（拆掉退回窗口退款） |
| A4 墓碑代际谓词 | 去重 SQL 的 `AND generation = $n` 单行 revert | 低（拆掉退回徽章不消失） |
| A5 快照 `FOR SHARE` | `FOR SHARE` 两字删除 | 低（拆掉退回剪枝竞态） |
| A6 所有者 resume | 路由不注册即无入口；`resume()` 的持锁写单点 revert | 低（拆掉退回所有者锁死） |
| 义务清扫认当前行 | 三条执行器的判定可逐个 revert（各 2 行）；已 `DONE` 的义务不可逆但无害 | 低 |
| 删行栅栏（DELETE 谓词） | 三处谓词逐个 revert（`purgeBelow` 两批 + `pruneSnapshots` NOT EXISTS）；`hydrateWithRecovery` 判据独立 | 低 |
| bloat gauge | 关 collect 回调 | 低 |
| 容量模型 | 删脚本 | 无 |
| drift 口径修复 | 单点 revert（三处 `updateRowCount`） | 低 |

**冻结契约**：快照行不可 UPDATE；`currentSnapshotRev` 只增、指针行恒在；compact 发布事务锁/CAS/零预删不动；`compact()` 四档 reason 不动；`readAt`/`loadForHydrationAt` 签名与正文不动；`CanaryPin` 协议不动；`docName` 语义不动；维护 9 段与转移表不新增；`NodeLifecycle`/`DeliveryFence` 表结构不动；`deriveSeedWrites`/`evaluateDeliveryFence` 正文不动；`CollabMaintenanceController` 与其 guard 不动；资金域锁序（`lockBalance` 先于台账）不动；客户端零改动。

---

## §6 CI 载体与门禁声明

| 门禁 | 载体 | 阻塞 | 故意变红证据 |
|---|---|---|---|
| 门限纯函数（两段式值域） | `api-test`（verify） | 是 | 判据改回纯时间门 → 1-4 红；把 `need` 当 below-threshold → 2 红 |
| 门限失败不折 | `collab-core` int + `api-test` | 是 | 改回「失败即折」→ 5 红；段一不放行仍查段二 → 5③ 红 |
| worker 首 tick 不风暴 | `collab-core` int | 是 | 恢复「`lastAt===undefined ⇒ Infinity`」语义 → 6 红 |
| K/N 保留 | `collab-core` int | 是 | `LIMIT` 写回字面量 2 → 8 红；旧代整代删谓词去掉 → 9 红 |
| 旧代收敛（三处） | `collab-core` int | 是 | 去掉任一 → 11 红 |
| 扫描公平性（keyset） | `collab-core` int | 是 | 去掉 `projectId > cursor` → 31 红 |
| 维护关闸（三路+前置+DELETE 谓词） | `collab-core` int | 是 | 去掉任一 → 32 红；只留调用方跳过、去掉 DELETE 谓词 → 32⑤ 红 |
| 生命周期对齐（换代事务内） | `collab-core` int | 是 | 去掉 `inTx` 对齐回调 → 35①② 红；把对齐挪回 VERIFYING → 35④（同事务回滚）红 |
| 义务清扫认当前行 | `collab-core` int | 是 | 去掉三条判定 → 39 红（墓碑落新代、投影 orphaned、退款新增） |
| A1 `persistError` 持锁 | `collab-core` int | 是 | 回退空 catch → 22①/41② 红（库行不变） |
| A2 提交前失败 ABORTED | `collab-core` int | 是 | 去掉 `switch-tx-rolled-back` 收口 → 42 红（FAILED + frozen 未清） |
| A3 资金事务内判定 | `collab-core` int | 是 | 把判定挪回清扫器侧 → 44 红 |
| A4 墓碑代际去重 | `collab-core` int | 是 | 去掉代际谓词 → 43① 红；改回 `appendEvent` → 43③ 红 |
| A5 快照 `FOR SHARE` | `collab-core` int | 是 | 去掉 `FOR SHARE` → 45 红 |
| A6 所有者 resume | `collab-core` int | 是 | 路由不注册 → 46① 红；`resume()` 不持锁 → 46⑤ 红 |
| 恢复重建零装载 | `collab-core` int | 是 | REBUILDING 改回先 `loadForHydration` → 40 红 |
| 损坏态 FAILED 落库 | `collab-core` int | 是 | 改回 `persistError` → 41② 红（DB 行仍是 SWITCHING） |
| 恢复控制器鉴权 | `collab-core` int + 单测 | 是 | 改挂 `CollabAdminAuthGuard` → 36 红 |
| 幂等载荷对账 | `collab-core` int | 是 | 只比项目 → 37 红；去掉 `restoreConfirmGeneration` 比对 → 37 第二档红 |
| C9 全链 | `collab-core` int | 是 | 不注册路由 → 12-23 红 |
| C9 不读增量尾 | `collab-core` int | 是 | 在 payload 里补 `readAt` 调用 → 12 红 |
| C9 续跑入口 | `collab-core` int + `api-test` | 是 | 只保留 `derivePayloadForResume` 改动 → 33 红（21 也红）；把 SWITCHING 档也走 ABORTED → 21b 红 |
| C9 请求前置校验 | `collab-core` int | 是 | 去掉 hash 校验 → 34 红 |
| C9 通过条件不假绿 | `collab-core` int | 是 | 把 restore 分支改回 `orderBy desc` 取最新审计 → 22② 绿（证其必要） |
| drift 口径 | `collab-core` int | 是 | 回退 `hydrate.updates.length` → 30 红 |
| bloat gauge | `collab-core` int + 单测 | 是 | 去掉 `stats_fail_total` → 25 红 |
| 容量模型 | `scripts-node-test`（点名） | 是 | 改错公式 → 26 红 |
| 健康阈值 | `check-collab-health.test.mjs` | 是 | 删条目 → 单源断言红 |
| 模块行数锚 | `check-collab-module-size.mjs` | 是 | 新文件超锚 / 自测 `keys.length` 未改 → 红 |
| env 单源 + census | `collab-env-single-source.spec` + `check-collab-census.mjs` | 是 | 新键不进 zod / 改名漏 census → 红 |

**探针（纪律 10，5 分钟内可跑）**：

| # | 前提 | 探针 | 不成立时 |
|---|---|---|---|
| P1 | RustFS 支持 versioning | 起 rustfs 双 PUT + ListObjectVersions | 降级：CI 只留 mock |
| P2 | CI 有 `pg_dump`/`pg_restore` 16 | `which pg_dump && pg_dump --version` | 加 `apt-get install postgresql-client-16` |
| P3 | service PG 的 `pg_stat_user_tables` 可读 | `SELECT n_dead_tup ... WHERE relname='CanvasDocUpdate'` | 降级：真库档退存在性断言 |
| P4 | 连接用户有 `CREATEDB` | `SELECT rolcreatedb FROM pg_roles WHERE rolname=current_user` | 改 `CREATE SCHEMA` + `search_path` |
| P5 | `vacuumEquivalent` 对「历史快照重建」恒真 | 用现网真实 doc 造 rev1→rev3 后恢复到 rev1，跑等价断言 | **风险已排除**：与 vacuum 逐项同构（`shrink.service:339-343` 已在上产跑）；顺序敏感性由 `toReadModel:344`「键序保持」+ `fillDoc:102` 按序写入结构性保证 |
| P6 | 维护窗内 `hydrateWithRecovery` 的自愈 compact 不可达 | 维护中尝试 `loadDocument`（应 4413 拒）→ 观察 `repo.compact` 零调用 | **已落为机制**（收口 2 第 3 条）：`hydrateWithRecovery` 调 `compact` 前读 `maintenanceId` 非空即跳过。探针只用于确认冻结期 4413 已挡住，不改 `compact()` 契约 |
| P7 | 恢复的同步重建段在 API 进程可接受（≤真空同量级） | 造 8MiB doc 走一次恢复，量 `rebuildDocFaithful + vacuumEquivalent` 耗时 | 若 >500ms：把 `vacuumEquivalent` 的 `JSON.stringify` 两次调用改单次；不引入 worker 线程 |
| P8 | 生命周期对齐的 `MAX(lifecycleSeq)+1` 与 actor 无重号 | 对齐事务与 actor flush 并发布景，断言无 `NodeLifecycle` PK 冲突 | **风险已排除**：对齐在 `vacuumReplace` 的 `inTx` 内，该事务首句已 `lockProject:727`；actor 的 `persistFramesInTx` 走同一 advisory 锁 ⇒ 两写者串行化，`MAX+1` 分配序≡提交序。探针只作实证锚（并发布景下断言无 PK 冲突） |

**运行面三件套**：进程定义不变；内存不变（C9 峰值≈2×8MiB 瞬时，`COLLAB_MAX_RESIDENT_DOC_BYTES=384MiB` 余量内；门限的段一不读 bytea）；关停时长不变；CI `collab-core` `30→40min` 同批改注释算式。

---

## §7 RPO/RTO 与观测面

**RPO** 零变化（compact 不参与持久化承诺）。**RTO** 从「无历史坐标恢复」变为「有」；批内装置数字入 `gate-evidence/`，生产 RTO 以服务器窗为准。

**新增观测**（禁 `projectId` 标签）：

| 指标 | 类型 | 文件 |
|---|---|---|
| `collab_compact_gate_total{result}` | Counter | `collab-compact.metrics.ts`（双发） |
| `collab_snapshot_prune_deleted_total{scope}` | Counter | 同上 |
| `collab_gc_shell_rebuild_candidate_total` | Counter | 同上 |
| `yjs_gc_shell_bytes` | Gauge | 同上 |
| `yjs_snapshot_bytes_per_live_node` | Histogram | 同上 |
| `collab_restore_total{result}` | Counter | 同上 |
| `collab_restore_duration_seconds` | Histogram | 同上 |
| `collab_lifecycle_obligation_skipped_total{kind,reason}` | Counter | 同上（`reason='node-revived'` 单值；§3.3.11） |
| `collab_relations_{dead_tup,live_tup,last_autovacuum_seconds}{table}` | Gauge | `collab-relations.metrics.ts` |
| `collab_relations_{dead_tup,last_autovacuum_seconds}_max` | Gauge | 同上（健康门禁专用） |
| `collab_relations_stats_fail_total` | Counter | 同上 |

**健康阈值新增**：`_max` 两档 100k / 86400 P1；`stats_fail_total` 增量 P1；`gc_shell_rebuild_candidate_total` 增量 P1（建议档）。

---

## §8 施工冲击面

**本批零删除类任务**（无文件/符号/表删除；纪律 2 的五行 census 不适用）。唯一「改名」是 §8.2 的 env 键，按 rename census 五类逐行列出。schema 变更全 additive（六列 + 四条 CHECK，零 UPDATE 零 DROP）。

| 文件 | 性质 | 关键点 |
|---|---|---|
| `canvas-doc-update.repository.ts`（1241，无锚） | Modify：`pruneSnapshots` 参数化 K/N + 恢复目标行排除 + 新 `readCompactFoldHead/FoldBytes` + 新 `readSnapshotRow` + `resumePurges` 关闸谓词 + **`purgeBelow` 两批 DELETE 各加闸谓词** + **`hydrateWithRecovery` 前置判闸** | `pruneSnapshots` 签名不变；`readAt`/`loadForHydrationAt` 正文不动 |
| `collab-persistence.service.ts`（1247/1247） | Modify：`maybeCompact` 插判据（约 +12 行） | **同批抬锚** |
| `collab-compact.poller.ts`（129，无锚） | Modify：tick 插判据 + keyset 两游标 + 旧代扫描 + 维护关闸 + label 细分 | 无风险 |
| `collab-maintenance.service.ts`（733，无锚） | Modify：**A1 `persistError` 持锁重写（删空 catch；四个调用点全受益）**、**`resume()` 的拨回 VERIFYING 持锁**、`request` 扩 `restore` 与六项校验（抛错回滚，**校验 #3 用 `FOR SHARE`**）+ 幂等三路同一对账函数 + `P2002` 重读、六列写入、`run()` 入口代数判据、REBUILDING 按 `op.kind` 分叉（**restore 不装载**；`buildRestorePayload` 与换代前 hash 事务**不包局部 catch**，抛错进 `run()` 外层 catch，§0.4-4）、`buildRestorePayload`、`restoreTargetHash` 写入、`switchingStage` 传对齐钩子 + **`switch-tx-rolled-back` 收口**、`verifyingStage` restore 分支（**只比 hash，不对齐**）、`postSwitchActions` prune、`rebuildCanonical` 行数口径（变 async） | `derivePayloadForResume` 零改动；`persistError` 的**签名不变**（四个调用点不动）；`resume()` 的代数判断保持现码 `:692-698` |
| 新 `collab-restore.controller.ts` | Add：`POST .../restore` + `GET .../restore-points` + `GET .../restore/status` + `POST .../restore/abort` + **`POST .../restore/resume`（A6）**，`perm.resolve` OWNER/ADMIN 鉴权 | **不挂 `CollabAdminAuthGuard`**；不入 module-size 锚（薄路由） |
| 新 `collab-restore-align.service.ts` | Add：`alignLifecycleProjectionInTx` + `frameNodeIdsOf` | 投影对齐走 `vacuumReplace` 的 `inTx`；**不入锚**（薄纯函数+一条 raw upsert） |
| `lifecycle-obligation.sweeper.ts`（226，无锚） | Modify：三条执行器各自一把事务（`lockProject` + 重读 `isCurrent`）；**`executeFeedTombstone` 去重加代际谓词 + 改 `appendEventInTx`**；`executeExecFinalize` 只跳 `collect`、**仍调 `drain`** | `claim()`/`transition()` 零改动；资金面锁序不动 |
| `team-credit.service.ts`（无锚） | Modify：`drainRefundObligation` 在 `lockBalance` **之后**加生命周期当前行 `SELECT … FOR UPDATE`；`ACTIVE` ⇒ 该笔 `SETTLED` 零资金动作（A3） | 事务第一句仍是 `lockBalance`（契约 20）；**只跳这一笔**，循环继续 |
| `collab-shrink.service.ts`（499，无锚） | Modify：payload `updateRowCount` 改 `await docRepo.count(pid)` | 牵动 `collab-shrink.spec:1313` |
| `collab-lifecycle-observer.service.ts`（363，无锚） | **不改** | 对齐代码在独立新文件；`deriveSeedWrites` 零改动 |
| 新 `collab-compact-gate.ts` | Add | **入锚**（18→19，`check-collab-module-size.test.mjs` 同批改） |
| 新 `collab-compact.config.ts` | Add | env 读面单点（七个 `COLLAB_COMPACT_*` 键，不含 `COMPACT_INTERVAL_MS`）；不入锚（薄配置叶子） |
| 新 `collab-compact.metrics.ts` / `collab-relations.metrics.ts` | Add | **不入锚**（metrics 文件惯例） |
| `prisma/schema.prisma` + 新迁移 | Modify/Add | `MaintenanceOperation` 六列 additive + 四条 CHECK；零 UPDATE；在 `PROJECT_COLUMN_MODELS`/`GUARDED_WRITE_MODELS` 内 |
| `config/env.ts` + `apps/api/.env.example` | Modify：+7 键（全部新注册，其中 1 个是既有裸键改名） | 全 `COLLAB_` 前缀；默认值落使用点 |
| `scripts/collab-health-thresholds.mjs` + `.test.mjs` | Modify | `_max` 聚合系 |
| `scripts/check-collab-census.mjs` | Modify | poller 条目改名 + 新文件条目（§8.3） |
| `scripts/verify-manifest.mjs` | Modify：点名新测试 | 步数不变 |
| `.github/workflows/ci.yml` | Modify：30→40 + pg client 步 | 注释算式同批 |

### 8.1 新增符号消费面

`decideCompactFoldHead`/`decideCompactFoldBytes`/`CompactFoldHead`/`CompactFoldParams`：生产消费 2 处（`maybeCompact`、`poller.tick`）；测试=新 `collab-compact-gate.spec.ts` + 两腿。改造前全仓 0 命中（新文件）。

`readCompactFoldHead`/`readCompactFoldBytes`/`readSnapshotRow`：生产消费各 1 处（`maybeCompact`/`tick`、`buildRestorePayload`）；`repository.spec` 扩例不改既有形状。

`readCompactFoldParams`/`readCompactRetentionParams`：消费 3 处（`maybeCompact`、`tick`、`pruneSnapshots`）。

`pruneSnapshots` 签名不变（K/N 从 env 读），保护 2 调用点（`resumePurges`、compact ④）+ `postSwitchActions` 新调用 + 既有 4 测试。

`alignLifecycleProjectionInTx`/`frameNodeIdsOf`：生产消费 2 处（`switchingStage` 的 `inTx` 回调传 `expectedNodes`；REBUILDING 段调用 `frameNodeIdsOf`）；测试=新 `collab-restore-align.spec.ts` + 用例 35。

`nodeStillDeleted`（sweeper 私有）：**v7 取消**——退款判定搬进 `drainRefundObligation`（A3）；墓碑/清理两条改为内联在各自事务里。测试=用例 39/43/44。

**A1-A6 的消费面**：`persistError`（签名不变，四个调用点 + `resume()`）；`switchingStage` 的 `catch` 新增 `switch-tx-rolled-back` 档；`drainRefundObligation` 多一次 `FOR UPDATE` 读；`executeFeedTombstone` 的去重 SQL 加代际谓词 + 改 `appendEventInTx`；`request()` 的校验 #3 加 `FOR SHARE` + `P2002` 重读；控制器新增第五个路由。全部为**既有符号内部改动**，除控制器路由外零新增导出。

**`expectedNodes` 的传递路径**：`buildRestorePayload` 返回 → `run()` 的 `REBUILDING` 分支存入 `payload` → `switchingStage(pid, mid, src, tgt, payload)` 的第四参扩一个可选 `expectedNodes?: ReadonlySet<string>` → `vacuumReplace(..., inTx)` 的闭包里判 `op.kind === 'restore' && expectedNodes != null` 时调 `alignLifecycleProjectionInTx`。`BuildRebuildPayload` 的返回联合需加 `expectedNodes?: ReadonlySet<string>`（vacuum 分支不填=undefined）。

### 8.2 env 改名 census（`COMPACT_POLL_INTERVAL_MS` → `COLLAB_COMPACT_POLL_INTERVAL_MS`）

| 类别 | 命中 | 处置 |
|---|---|---|
| 生产调用点 | `poller:22`（唯一 `process.env` 读） | **移出**——改读 `collab-compact.config.ts`；poller 改 `export const COLLAB_COMPACT_POLL_INTERVAL_MS = readCompactPollIntervalMs();` |
| 生产消费点 | `poller:69`（setInterval 周期） | 改引用新常量名 |
| 测试夹具 | `collab-compact.poller.spec.ts:5/:19-22`（import 名+两条断言；`COMPACT_INTERVAL_MS` 那条**不动**） | 逐行改 |
| 扫描门禁 | `check-collab-census.mjs` ㉒：`'collab-compact.poller.ts': { COMPACT_POLL_INTERVAL_MS: 1 }` | **整条删除**（该文件改后零 `process.env` 读）；新条目归 `collab-compact.config.ts`（§8.3） |
| allow 自证 | 无 | — |
| re-export | `persistence:27` 的 `COMPACT_INTERVAL_MS` 与 `gateway:40` 的再导出是**另一个键** | 零改动 |

同批：`apps/api/.env.example` 注释 + `env.ts` zod 键（`COLLAB_COMPACT_POLL_INTERVAL_MS`）；`collab-env-single-source.spec.ts` 自动捕获新名（键名符合 `COLLAB_` 正则）。

> 说明：census ㉒ 按「文件→键→出现次数」建账，因此「键从 poller 搬到 config」表现为**删一条 + 加一条**，不是原地改名。若只改键名留在 poller，config 文件的新键会漏账；若两处都读，`collab-env-single-source.spec.ts` 会因重复读通过、但 census 计数会红。

### 8.3 census 新增条目

`check-collab-census.mjs` ㉒ 按文件+键计数：新增
`'apps/api/src/modules/collab/collab-compact.config.ts': { COLLAB_COMPACT_POLL_INTERVAL_MS: 1, COLLAB_COMPACT_MIN_ROWS: 1, COLLAB_COMPACT_MIN_BYTES: 1, COLLAB_COMPACT_MIN_FOLD_RATIO: 1, COLLAB_COMPACT_MAX_INTERVAL_MS: 1, COLLAB_COMPACT_SNAPSHOT_KEEP: 1, COLLAB_COMPACT_SNAPSHOT_OLD_GENERATIONS: 1 }`（七键各一次；函数内惰性读，不用模块级 const——避免 dotenv/validateEnv 求值序问题）。
其余文件零新增 `process.env` 直读（全部经 config 单点）。schema 闭包门㊲：`MaintenanceOperation` 已在 `PROJECT_COLUMN_MODELS`，加列不需改清单。

---

## §9 裁定记录

**第一轮八条 + 两处追加（v3 定死，继续有效）**：

| # | 事项 | 决定 |
|---|---|---|
| 1 | K / N | `2 / 2`；下界 2/1，上界均 10 |
| 2 | 门限 | 32 行 / 128KiB / 2% / 10min；最小间隔沿用 `COMPACT_INTERVAL_MS` |
| 3 | 轮询键 | 改名 `COLLAB_COMPACT_POLL_INTERVAL_MS` |
| 4 | 鉴权 | 项目 OWNER 或平台 ADMIN（`recovery-accept` 同套）；带 `confirmGeneration` |
| 5 | 崩溃 | 提交前一律 ABORTED；已提交只 roll-forward；不用当前态续跑 |
| 6 | 膨胀阈值 | 10 万 dead tuple / 24h；NULL 记 -1 不告警；健康门禁看无标签三表最大值 |
| 7 | CI | `collab-core` 30→40min；pg client 缺失就装，不允许 skip |
| 8 | 零写入旧代 | 换代后 prune + poller 每轮再扫 |
| 9 | 客户端 | 本批不改 |
| 10 | drift 行数口径 | 同批修：`rebuildCanonical` 与 shrink 的 `updateRowCount` 改用 `repo.count()` |
| 11 | 等价断言 | 加：restore 提交前用 `vacuumEquivalent` 校验；失败 `{ok:false}` → ABORTED 解冻（不抛） |

**第二轮四处必改（v4 定死）**：

| # | 事项 | 决定 |
|---|---|---|
| 12 | 门限失败方向 | 段一/段二任一失败=本轮不折、计 `stats-error`；纯函数不返回 `stats-error`，返回 `need`；`baseBytes` 按 `currentSnapshotRev` 点读，与 `aboveSeq` 分开取 |
| 13 | 轮询公平性 + 维护关闸 | 两个扫描进程内 keyset（`projectId > cursor`，不足则回开头）；`maintenanceId IS NOT NULL` 退出折叠候选/`resumePurges`/旧代扫描三处 + `maybeCompact` 前置判断；`compact()` 四档 reason 不增 |
| 14 | 恢复续跑中止点 | 移到 `run()` 入口：`kind='restore' ∧ generation < target` → ABORTED（`restore-resume-unsupported`）+ 解冻；用代数不用段名；`derivePayloadForResume` 零改动 |
| 15 | 通过条件载体 | `MaintenanceOperation.restoreTargetHash CHAR(64)`（迁移 v5 版为五列+三 CHECK；**v6 扩为六列+四 CHECK**，见 #22）；REBUILDING 末与 `RESTORE_TARGET` 审计同 `lockProject` 事务写入；VERIFYING 只比该列，空则 FAILED；审计行只给人读 |

**第三轮四项施工口径（v5 定死）**：

| # | 事项 | 决定 |
|---|---|---|
| 16 | 恢复后生命周期对齐 | `NodeLifecycle`/`DeliveryFence` 不带 generation，恢复改内容后不跟着变；VERIFYING restore 分支、比 hash 之前做一次投影对齐（期望集=`isFrameNodeTypeName` 为真的 nodes；缺/非 ACTIVE→新 ACTIVE 行+fence ACTIVE；ACTIVE 但不在期望集→新 DELETED 行+fence DELETED）；同 `lockProject` 事务、历史行保留、零义务零 feed 零退款、幂等、`kind='maintenance'` 不跑。`deriveSeedWrites:202` 只重对齐 fence 不翻 DELETED 是缺口来源；`evaluateDeliveryFence:132` 对 DELETED 丢弃不退款是后果 — **落点被 #20 取代（见下）** |
| 17 | 删行栅栏落 DELETE | 调用方跳过只是优化；正确性只认 DELETE 自身：`purgeBelow` 两批 DELETE 加 `CanvasDoc.maintenanceId IS NULL`；`pruneSnapshots` 排除未终态 restore 的目标行（其余照常 K/N 收敛）；`hydrateWithRecovery` 调 compact 前读闸跳过；`postSwitchActions` 的 prune 仍在提交后 |
| 18 | 恢复 API 可用性 | 幂等键按 `kind`+坐标对账，不符 `409 IDEMPOTENCY_PAYLOAD_MISMATCH`；六项校验在闸 UPDATE 之后、op INSERT 之前且**必须抛错回滚**（`return {ok:false}` 会留孤儿闸）；`snapshotRev` 语法校验（非负整数字符串）非法 400 不开闸；状态查询与取消走**新控制器**（`perm.resolve` OWNER/ADMIN），不复用挂 `CollabAdminAuthGuard` 的维护控制器 — **坐标集被 #22 扩为四项（见下）** |
| 19 | 年龄门承诺 | 含义=「该项目被扫到的那一轮，最老待折行已满 10 分钟就在这一轮折」；全库一圈上界 `ceil(候选数/50) × pollInterval`；候选数 >50 时无「满 10 分钟下一秒必折」SLO；不加按年龄排序的第二套调度；`stats-error` 不写 `lastCompactAt` |

**第四轮三项定案 + 两项接缝（v6 定死，v5 冲突处以此为准）**：

| # | 事项 | 决定 |
|---|---|---|
| 20 | 对齐提交点 | **取代 #16 的落点**：对齐搬进 `vacuumReplace` 的 `inTx`，在 `generation++` 与删增量之后、提交之前。期望集进锁前从重建字节算（`frameNodeIdsOf`）。理由：删除帧产三条义务（`FEED_TOMBSTONE`/`NODE_DELETED`/`EXEC_FINALIZE`），`drain` 不等这条队列；`FEED_TOMBSTONE` 经 `appendEventInTx` 按**当时**的 `CanvasDoc.generation` 落事件代，换代已提交时墓碑落新代 → 新代投影把刚恢复的节点标成已删。对齐算法本身（`alignLifecycleProjectionInTx` 的五行逻辑、`needActive` 判据含「缺失∨非 ACTIVE」、历史行保留、`walSeq=0n`、零义务零 feed 零退款）零改动；只改调用点与事务边界。`kind='maintenance'` 不跑 |
| 21 | 义务清扫认当前行（20 的第二半） | 三条义务的**副作用事务第一句**取项目锁并重读 `isCurrent` 行：`ACTIVE` → 记 `DONE`、零副作用；`DELETED` → 按今天逻辑。覆盖画布撤销删除（撤销也是新开 ACTIVE 行）。`executeExecFinalize` 因资金域锁序先拿一把短事务读当前行再**提交**，提交之后才调资金面（§0.4-8：持有 `lockProject` 期间禁止进资金事务）。**本条旧稿「短事务里判完就当退款结论、并登记 TOCTOU」作废**：零资金动作只在 `drainRefundObligation` 里、`lockBalance` 之后的 `NodeLifecycle … FOR UPDATE` 判定（A3）。那个窗口关闭 |
| 22 | 确认代落列 | 加 `restoreConfirmGeneration Int?`；`kind='restore'` 时与三坐标一起受 CHECK 非空；幂等回放比对四项。理由：确认代=请求时 `CanvasDoc.generation`、快照代=快照所在代，同一坐标可配不同确认代，从坐标推不出 |
| 23 | 恢复重建零装载 | `kind='restore'` 的 REBUILDING **不调 `loadForHydration`**（它在 `run():576` 先于 payload 决定运行，且尾 SQL 不带代谓词 `:564-566`）。只 `readSnapshotRow` + `count`。VERIFYING 仍用 `loadForHydration`——那里要问的正是「换代后活态读模型长什么样」，尾谓词不带代反而成漂移探测 |
| 24 | 损坏态直写 | `stage='SWITCHING' ∧ generation < target` 落 FAILED **必须**在持锁事务里直写；`persistError:332-337` 是裸 `updateMany`+空 catch，`MaintenanceOperation` 在 `GUARDED_WRITE_MODELS` 内 ⇒ 测试态写门抛错被吞、DB 行不变、重启反复进入 — **被 #A1 吸收（改好 persistError，全档复用同一条）** |

**第五轮六条控制流改定（v7 定死，v6 冲突处以此为准）**：

| 条 | 事项 | 决定 |
|---|---|---|
| A1 | 修好 `persistError` | 先读 `projectId` → `lockProject` 事务内 `updateMany` → **删空 catch**；写失败抛出。四个调用点（损坏态/VERIFYING 失败/DRAINING 超时/外层 catch）+ `resume()` 的拨回 VERIFYING 全走持锁写。**取消 #24 的绕行**——不再给损坏态另写一条 |
| A2 | 提交前失败落 ABORTED | `vacuumReplace` 非 drift 抛错 ⇒ `switchingStage` 返 `switch-tx-rolled-back`。其余未预期抛错（含换代前 hash 事务）走 `run()` 外层 catch 一条路径，按库内代数与库内 stage 分档（§0.4-4）。已提交的失败仍 FAILED，只许 resume |
| A3 | 退款判定进资金事务 | `drainRefundObligation` 在 `lockBalance` **之后**对 `NodeLifecycle` 当前行 `SELECT … FOR UPDATE`：`ACTIVE` ⇒ 该笔 `SETTLED` 零资金动作；`DELETED`/无行 ⇒ 原逻辑。**只跳这一笔**（不整段 return，不饿死他人）。清扫器跳过 `collect` 但**仍调 `drain`**。不把 `lockProject` 放进资金事务 |
| A4 | 墓碑去重带当前代 | `FEED_TOMBSTONE`/`NODE_DELETED` 各自一把事务、首句 `lockProject`、重读当前行；去重加 `generation = 当时 CanvasDoc.generation`；事件写 `appendEventInTx(tx)`（**不用 `appendEvent()`**——另开连接、看不到未提交代数、不能同生共死） |
| A5 | 关闸事务锁快照行 | 校验 #3 的 PK 点读改 `SELECT … FOR SHARE`；`pruneSnapshots` 两段式（`FOR NO KEY UPDATE` 候选后单独 `DELETE`）——单语句 `NOT EXISTS` 在锁等待后不重判子查询，会照删目标行（§3.3.1 A5 实测）。请求先提交则 `NOT EXISTS` 见 op 保留、剪枝先提交则请求 404 闸回滚 |
| A6 | 所有者能 resume | 恢复控制器加 `POST …/restore/resume`（鉴权同另四端点）；只接代数已前进的 FAILED；同键重放不论终态返回原 op、不换代。同项目并发对账走 0 行分支；`P2002` 是跨锁窗兜底（§0.4-3） |

**五轮评审收口位置**：B1→§3.3.2；B2→§3.3.3；B3→§3.3.4；B4→§3.1；第二轮 ①→§3.1；②→§3.2；③→§3.3.5；④→§3.3.3/§3.3.4；第三轮 16→§3.3.10（落点被 20 取代）；17→§3.2；18→§3.3.1/§3.3.9；19→§3.2；第四轮 20(+21 为其第二半)→§3.3.10+§3.3.11；22→§3.3.1/§3.3.3；23→§3.3.2/§3.3.6；24→**被 A1 吸收**；第五轮 A1→§3.3.5；A2→§3.3.5/§3.3.8；A3→§3.3.11；A4→§3.3.11；A5→§3.3.1；A6→§3.3.9。

**施工顺序（用户钉死，plan 必须照此切任务）**：

1. **A1 持锁 `persistError` + `resume()` 持锁**（第一块砖）→ 用例 22、41 才可能变绿。
2. **A2 提交前失败分类 ABORTED** + **A5 快照 `FOR SHARE`** + **A6 幂等唯一冲突重读**。
3. **A3 资金事务内判定** + **A4 代际墓碑** + 义务三条执行器 → 用例 35、39、43、44。
4. 门限、K/N、恢复点目录与备份装置按 v6 原文做。

> 顺序的理由：A1 是所有 FAILED 断言的观测面——修好之前，用例 22/41 会以「返回值对、库行错」的形式假绿，任何后续 FAILED 相关断言都不可信。A2/A5/A6 都是「请求/换代路径的分类与锁」，改动集中在 `collab-maintenance.service.ts` 与控制器，同一批改完可一次性跑通 12-23 的恢复链。A3/A4 在义务面，与恢复链解耦，可独立红绿。

**本版登记、需 plan 期确认的残余**：
- §3.2 的「`maybeCompact` 关闸读 → `repo.compact` ④ purge」毫秒级窗：**已由收口 17 的 DELETE 谓词结构性消除**（不再依赖调用方时序）。留下的唯一后果是该批删 0 行（`deletedRows` 如实为 0），不是 ABORTED。
- §6 P7：恢复同步重建段耗时需用 8MiB doc 实测；>500ms 的处置是合并 `vacuumEquivalent` 的 `JSON.stringify` 两次调用，**不引入 worker 线程**。
- §6 P8：生命周期对齐的 `MAX(lifecycleSeq)+1` 与 actor flush 并发——两写者都持同一 advisory 锁（`vacuumReplace:727` vs `persistFramesInTx`），理论无重号；探针只作实证锚。
- §3.3.6 幂等档「换 key 重发同坐标」会产生第二次换代（内容相同）；接受并登记，不加额外幂等约束。
- **A3 的锁面**：资金事务现在多读一次 `NodeLifecycle` 当前行（`FOR UPDATE`）。锁序是「余额 → 生命周期行」，恢复事务是「项目锁 → 生命周期行」——两者都在生命周期行上取 `FOR UPDATE`，但**没有任何一方在持生命周期行锁时去取对方的另一把锁**，因此不成环。plan 期用一条并发探针实证（余额锁与项目锁并持时无死锁）。
- **A5 的锁面**：快照行的 `FOR SHARE` 与 `pruneSnapshots` 第一段候选行的 `FOR NO KEY UPDATE` 是同一行的读写互斥（第二段 DELETE 才能拿到新快照）；`vacuumReplace:750-753` 已有 `CanaryPin` 的 `FOR SHARE` 先例，语义同族。prune 事务首句 `lockProject` 是**正确性组成部分**（跨锚点锁序倒置的唯一解），不是可选优化。
- **A6 的 `P2002` 捕获点**：捕获 `idempotencyKey @unique` 冲突后重读；若重读也拿不到行（极端：另一事务回滚），按 `PROJECT_NOT_FOUND` 保守拒——不重试，避免把瞬时冲突放大成循环。
- **对齐搬进 `vacuumReplace.inTx` 的连带面**：`switchingStage` 的第四参需扩 `expectedNodes?`，`BuildRebuildPayload` 返回联合需加 `expectedNodes?`（vacuum 分支不填）。这是签名扩宽，非冻结契约变更。
- **T20 MinIO 版本化装置的清理危害（自永续，登记）**：`scripts/minio-versioning.mjs` 的 cleanup 不在 `finally`，且 `versioningBefore` **每次运行重新读**（`:70`）、清扫判据是 `versioningBefore !== 'Enabled'`（`:110`）。故一次失败把桶留在 **Enabled** 后，**下一次成功运行**读到的 `versioningBefore` 仍是 `Enabled` ⇒ 清扫分支**永不执行** `PutBucketVersioning(Suspended)`，状态**自我永续**——对 app 实际使用的 `flowai` 桶而言即「失败一次 = 停在 Enabled 直到人工复原」。本波只登记，不改脚本行为。
  **用户签收裁定（2026-11-29，关闭不维持）——重做完成前冻结 `--live`**：`node scripts/minio-versioning.mjs --live` **不得再对 `flowai`（`apps/api/.env` 的 `MINIO_BUCKET`）运行**。重做完成并验收前，`--live` 对应用桶一律禁止；已提交的 `gate-evidence/y6-minio-versioning.json` 是干净运行（Suspended → Enabled → 2 版本 → DeleteObjects + Suspended），保留为历史证据，不构成装置可再用。**重做清单（下一份小 spec）**：①专用探针桶（不用应用桶）；②拒绝应用桶名（显式黑名单 + 启动即校验）；③开启版本化**之前**把 `versioningBefore` 落盘；④清理放进 `finally`（任何退出路径都复原）；⑤修复路径读那份落盘值，而不是再问一遍桶（否则「读到 Enabled 就跳过复原」的自永续仍在）。

---

## §10 签收记录

**Y6 批签收（2026-11-29）——用户签收通过，A–L 十二条裁定全部维持。**

推送范围=本地 master 相对 origin/master 的整段 47 笔 `bfb9c8d9..ac1d3e48`（T1–T13 前 27 笔 + T14–T21 后 20 笔，同一条线不可拆），随后 4 笔 CI 修复，终态 HEAD=`d8efe43c`，CI run 162 五个必过 job 全绿（`test`/`collab-core`/`doc-gate`/`gitleaks`/`timezone-matrix`）。

### 10.1 三条运维口径勘正（本批实测，按此进入后续运维）

1. **恢复演练**=`schema` 全库 `--schema-only` + 数据走六表族、外键祖先与 `CollabOpsGate`。`pg_dump -t` 带不走 enum `MaintenanceStage`、触发器函数 `set_updated_at()`、外键祖先 `CanvasProject→Team→User`；**六表族单独恢复在生产上不成立**。
2. **`n_dead_tup`** 用 `pg_stat_force_next_flush()`（PG16，同事务内）保持 `> 0` 断言。那是共享内存统计滞后（默认约 1s flush），**不是测试写错**；`ANALYZE` 不清零也无助。
3. **写放大**=`yjs_compact_tombstone_bytes_sum / yjs_compact_deleted_rows_sum`（**bytes/row**，非无量纲放大率）。刻意不用 `yjs_doc_bytes_sum`（三锚求和：装载播种 + compact + shrink，装载流量会主导分子）。**split-role 下 worker 触发的 compact 不在 api 指标面 ⇒ 该值不能当全集 SLO。**

### 10.2 两条「关闭不维持」的已知问题（细则见 §3.3.11 与文末残余节）

1. **A3 SETTLED 槽位**：下份 spec 把 `unique(intentRowId, execSeq)` 扩进生命周期代（或义务代）。**不把 `SETTLED` 再武装回 `PENDING`**（与 drain 抢同一行），**不在 `ACTIVE` 时把 PENDING 留在 batch 50 队头**。有真实冻结之前必须解决。
2. **MinIO `--live`**：重做完成前**不得再打 `flowai`**。重做=`专用探针桶 / 拒绝应用桶名 / 开启版本化之前把 versioningBefore 落盘 / 清理放进 finally / 修复路径读落盘而不是再问一遍桶`。

### 10.3 本批不动、留给后续的三件

1. **`check-int-coverage` 的 `MIN_TOTAL`**：235→276（本批 +41 例）可过本次门禁，但相对实测 1004 盖不住成片丢测试。**下一笔杂务抬到约 900（留一成余量），不要抬到 1004。** **已落地（2026-12-03 `b724d029`）**：`check-int-coverage.mjs:46` 缺省 `INT_MIN_TOTAL ?? 900`，负控用例 `INT_MIN_TOTAL=1010` 红已验。
2. **模块级控制器注册缺门禁锚**：`collab.module.ts` 的 `controllers` 清单无任何门禁断言；decorator 层摘除仍能变红（T21 门禁证据行 20 实证）。另案补锚。 **已落地（2026-12-04 `725dafbb`）**：`collab.module.spec.ts:29-40` 断言 `@Module` 实参逐项相等（缺失/冗余/换序都红）。
3. **`collab-env-single-source` 数字后缀缺口**：正则 `COLLAB_[A-Z_]+` 现无带数字键，`COLLAB_Y6_*` 会被截成 `COLLAB_Y` 然后变红（无害）。**真正缺口=带数字后缀且字母前缀恰等于已注册键**（例 `COLLAB_MAX_DOC_BYTES_2` 会被当成 `COLLAB_MAX_DOC_BYTES`）→ **第一个这类键出现的那个 commit 里把字符类改掉**。

### 10.4 一条工艺遗留（下次碰到该文件时补）

`collab-pg-backup-restore.int.spec.ts` 的 `pgRestoreTolerant` 谓词（跨版本 GUC 单类放行）目前只有本地三档实证，未入仓测试；且函数头注释提到 `errors ignored on restore` 而代码无该判断（**以代码为准**）。下次碰到该文件时，把「真错误抛 / 单类 GUC 放行 / 混合抛」收成同目录纯函数测试。 **已落地（2026-12-04 `725dafbb`）**：纯函数提取到 `apps/api/src/test-utils/pg-restore-tolerant.ts`（生产代码零引用，tsconfig 与 dist 守卫同向排除），四档用例在 `pg-restore-tolerant.spec.ts`（普通 error 抛 / 仅 GUC 放行+warn / GUC 混真错抛 / 无 error 行抛）；头注同步改为「与代码一致，不是注释里的 errors ignored on restore」。
