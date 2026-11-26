// apps/api/src/modules/collab/collab-maintenance-restore-request.int.spec.ts
// Y6 T6（spec §3.3.1 / §3.3.3 / §0.4-3）：恢复请求面——六项校验抛错回滚+幂等四项对账+六列写入。
// 十二档（用例 15/16/20/34/37）：
//  ① snapshotRev/generation/confirmGeneration 语法非法（非非负整数）→ RESTORE_POINT_INVALID、闸 NULL、零新行；
//  ② generation > 当前 → RESTORE_POINT_FUTURE；③ confirmGeneration ≠ 当前 → RESTORE_GENERATION_STALE；
//  ④ stateHash 被篡改 → RESTORE_SNAPSHOT_CORRUPT；⑤ schemaVersion 不符 → RESTORE_SCHEMA_MISMATCH；
//  ⑥ 快照缺行 → RESTORE_POINT_UNAVAILABLE；
//  ⑦ 正向：ok + op 行六列齐（restoreStateSeq 抄自快照行 stateSeq 列，非请求体；restoreTargetHash=null）；
//  ⑧ 快路径（已提交重放）：同键同四项第二次 request → 同一 maintenanceId、代数不变（op 停在 REQUESTED）；
//  ⑨ 同键但 restoreGeneration 不同 → IDEMPOTENCY_PAYLOAD_MISMATCH（现码只比 projectId 必红）；
//  ⑩ 同键但 restoreConfirmGeneration 不同 → 同上；
//  ⑪ 同键但 kind 不同（先 maintenance 后 restore）→ 同上；
//  ⑫ ①-⑥ 各失败档后 CanvasDoc.maintenanceId 必为 NULL（孤儿闸检测——本任务核心断言；各档内联断言）。
// 写门布景：service 注入真 PrismaService（测试态 writeGateProxy 生效）；夹具行走裸 PrismaClient
// （门禁不可见——collab-maintenance-persist-error.int.spec 先例）。MaintenanceOperation 在
// GUARDED_WRITE_MODELS 内——本文件不直接写 op 行（走 service.request()）。
// 运行：DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" pnpm exec vitest run -c vitest.int.config.ts src/modules/collab/collab-maintenance-restore-request.int.spec.ts
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import { CANVAS_DOC_SCHEMA_VERSION } from '@flowweb/shared';
import { CollabMaintenanceService, requestResultLabel } from './collab-maintenance.service';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { PrismaService } from '../../prisma/prisma.service';
import { ensureProjectFixture, cleanupProjectFixture } from '../../test-utils/db-fixtures';
import { createCanvasDoc } from './canvas-doc.factory';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;

const PID = 'y6-t6-restore-request-int';
const CURRENT_GEN = 1;          // CanvasDoc.generation 锁内真值
const SNAP_REV = 0n;
const SNAP_STATE_SEQ = 7n;      // 快照行 stateSeq 列——restoreStateSeq 必须抄它（请求体不传）

const sha256hex = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** 快照字节（内容非断言面——hash/schemaVersion 校验只认行值）。 */
function snapshotState(): Buffer {
  const doc = createCanvasDoc();
  try {
    const node = new Y.Map(); const data = new Y.Map();
    data.set('model', 'y6-t6-restore');
    node.set('type', 'textInput'); node.set('data', data);
    doc.getMap('nodes').set('n1', node);
    return Buffer.from(Y.encodeStateAsUpdate(doc));
  } finally { doc.destroy(); }
}
const SNAP_STATE = snapshotState();

// ═══ ⑭ metric result label 冻结（真 PG 无关——无 DATABASE_URL 也必跑）═══
// 既有六码逐字=基码 78d0c532 实测形态（`git show 78d0c532:…`：两处裸字面量连字符 + 其余
// out.code.toLowerCase() 下划线）；本批新码统一连字符。改名会让外部 dashboard/alert 静默。
describe('Y6 T6 ⑭ requestResultLabel 冻结', () => {
  it('既有六码 label 逐字冻结', () => {
    expect(requestResultLabel('IDEMPOTENCY_KEY_MISMATCH')).toBe('idempotency-key-mismatch');
    expect(requestResultLabel('IN_FLIGHT_EXECUTIONS')).toBe('in-flight');
    expect(requestResultLabel('PROJECT_NOT_FOUND')).toBe('project_not_found');
    expect(requestResultLabel('CANVAS_DOC_MISSING')).toBe('canvas_doc_missing');
    expect(requestResultLabel('MAINTENANCE_ACTIVE')).toBe('maintenance_active');
    expect(requestResultLabel('FAILED_RESUME_REQUIRED')).toBe('failed_resume_required');
  });
  it('本批新码统一连字符', () => {
    expect(requestResultLabel('IDEMPOTENCY_PAYLOAD_MISMATCH')).toBe('idempotency-payload-mismatch');
    expect(requestResultLabel('RESTORE_POINT_INVALID')).toBe('restore-point-invalid');
    expect(requestResultLabel('RESTORE_GENERATION_STALE')).toBe('restore-generation-stale');
    expect(requestResultLabel('RESTORE_POINT_FUTURE')).toBe('restore-point-future');
    expect(requestResultLabel('RESTORE_POINT_UNAVAILABLE')).toBe('restore-point-unavailable');
    expect(requestResultLabel('RESTORE_SNAPSHOT_CORRUPT')).toBe('restore-snapshot-corrupt');
    expect(requestResultLabel('RESTORE_SCHEMA_MISMATCH')).toBe('restore-schema-mismatch');
  });
});

maybe('Y6 T6 恢复请求面：六项校验抛错回滚 + 幂等四项 + 六列写入（真 PG）', () => {
  const prisma = new PrismaClient();          // 夹具面（绕写门——既有 int 惯例）
  const prismaService = new PrismaService();  // service 面（测试态写门生效）
  const service = new CollabMaintenanceService(prismaService as never, new CanvasDocUpdateRepository(prismaService as never));

  const restoreReq = (over: Partial<{ generation: number; snapshotRev: bigint; confirmGeneration: number }> = {}) => ({
    generation: CURRENT_GEN, snapshotRev: SNAP_REV, confirmGeneration: CURRENT_GEN, ...over,
  });
  const gateOf = () => prisma.canvasDoc.findUnique({ where: { projectId: PID }, select: { maintenanceId: true, generation: true } });
  const opCount = () => prisma.maintenanceOperation.count({ where: { projectId: PID } });

  beforeAll(async () => {
    await ensureProjectFixture(prisma, PID);
  });

  beforeEach(async () => {
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });   // FK 锚=CanvasProject（doc 删不级联）
    await prisma.canvasDoc.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDoc.create({
      data: {
        projectId: PID, generation: CURRENT_GEN, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
        pgSeq: 0n, walCheckpointSeq: 0n, currentSnapshotRev: SNAP_REV,
      },
    });
    await prisma.canvasDocSnapshot.create({
      data: {
        projectId: PID, generation: CURRENT_GEN, snapshotRev: SNAP_REV, stateSeq: SNAP_STATE_SEQ,
        state: SNAP_STATE, stateHash: sha256hex(SNAP_STATE), vacuumEpoch: 0,
        schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
      },
    });
  });

  afterAll(async () => {
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await cleanupProjectFixture(prisma, PID);
    await prisma.$disconnect();
    await prismaService.$disconnect();
  });

  // ═══ ①⑫ 入口语法校验：进事务前拒，闸 NULL、零新行 ═══
  it('①⑫ 语法非法（snapshotRev 非非负整数 / generation 负数或非安全整数）→ RESTORE_POINT_INVALID、闸 NULL、代数不变、MaintenanceOperation 零新行', async () => {
    const invalidRestores: Array<{ generation: number; snapshotRev: bigint; confirmGeneration: number }> = [
      restoreReq({ snapshotRev: '-1' as unknown as bigint }),     // API 层字符串形态透传
      restoreReq({ snapshotRev: 'abc' as unknown as bigint }),
      restoreReq({ snapshotRev: '1.5' as unknown as bigint }),
      restoreReq({ snapshotRev: -1n }),                            // 真 bigint 负数
      restoreReq({ generation: -1 }),
      restoreReq({ generation: 1.5 }),
      restoreReq({ generation: 2 ** 53 }),                         // 非安全整数
      restoreReq({ confirmGeneration: -1 }),
      restoreReq({ confirmGeneration: 1.5 }),
    ];
    for (const restore of invalidRestores) {
      const res = await service.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest', restore });
      expect(res, `非法 restore=${JSON.stringify({ ...restore, snapshotRev: String(restore.snapshotRev) })} 应拒 RESTORE_POINT_INVALID`).toEqual({ ok: false, code: 'RESTORE_POINT_INVALID' });
      const head = await gateOf();
      expect(head?.maintenanceId, '语法校验失败=不开闸（闸 NULL）').toBeNull();
      expect(head?.generation, '语法校验失败=代数不变（用例 34）').toBe(CURRENT_GEN);
      expect(await opCount(), '语法校验失败=零新行').toBe(0);
    }
  });

  // ═══ ②⑫ generation > 当前 → RESTORE_POINT_FUTURE ═══
  it('②⑫ generation>当前 → RESTORE_POINT_FUTURE、闸 NULL、代数不变、零新行', async () => {
    const res = await service.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest', restore: restoreReq({ generation: CURRENT_GEN + 1 }) });
    expect(res).toEqual({ ok: false, code: 'RESTORE_POINT_FUTURE' });
    const head = await gateOf();
    expect(head?.maintenanceId, '校验失败=闸回滚（禁孤儿闸）').toBeNull();
    expect(head?.generation, '代数不变（用例 16）').toBe(CURRENT_GEN);
    expect(await opCount()).toBe(0);
  });

  // ═══ ③⑫ confirmGeneration ≠ 当前 → RESTORE_GENERATION_STALE ═══
  it('③⑫ confirmGeneration≠当前 → RESTORE_GENERATION_STALE、闸 NULL、代数不变、零新行', async () => {
    const res = await service.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest', restore: restoreReq({ confirmGeneration: CURRENT_GEN - 1 }) });
    expect(res).toEqual({ ok: false, code: 'RESTORE_GENERATION_STALE' });
    const head = await gateOf();
    expect(head?.maintenanceId, '校验失败=闸回滚（禁孤儿闸）').toBeNull();
    expect(head?.generation, '代数不变（用例 16）').toBe(CURRENT_GEN);
    expect(await opCount()).toBe(0);
  });

  // ═══ ④⑫ stateHash 被篡改 → RESTORE_SNAPSHOT_CORRUPT ═══
  it('④⑫ 快照 stateHash 不符 → RESTORE_SNAPSHOT_CORRUPT、闸 NULL、代数不变、零新行', async () => {
    await prisma.canvasDocSnapshot.create({
      data: {
        projectId: PID, generation: CURRENT_GEN, snapshotRev: 5n, stateSeq: SNAP_STATE_SEQ,
        state: SNAP_STATE, stateHash: '0'.repeat(64), vacuumEpoch: 0,     // 行 hash 与字节不符
        schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
      },
    });
    const res = await service.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest', restore: restoreReq({ snapshotRev: 5n }) });
    expect(res).toEqual({ ok: false, code: 'RESTORE_SNAPSHOT_CORRUPT' });
    const head = await gateOf();
    expect(head?.maintenanceId, '校验失败=闸回滚（禁孤儿闸）').toBeNull();
    expect(head?.generation, '代数不变（用例 34）').toBe(CURRENT_GEN);
    expect(await opCount()).toBe(0);
  });

  // ═══ ⑤⑫ schemaVersion 不符 → RESTORE_SCHEMA_MISMATCH ═══
  it('⑤⑫ 快照 schemaVersion 不符 → RESTORE_SCHEMA_MISMATCH、闸 NULL、代数不变、零新行', async () => {
    await prisma.canvasDocSnapshot.create({
      data: {
        projectId: PID, generation: CURRENT_GEN, snapshotRev: 6n, stateSeq: SNAP_STATE_SEQ,
        state: SNAP_STATE, stateHash: sha256hex(SNAP_STATE), vacuumEpoch: 0,
        schemaVersion: CANVAS_DOC_SCHEMA_VERSION + 1,                      // 快照行自己的列=判据
      },
    });
    const res = await service.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest', restore: restoreReq({ snapshotRev: 6n }) });
    expect(res).toEqual({ ok: false, code: 'RESTORE_SCHEMA_MISMATCH' });
    const head = await gateOf();
    expect(head?.maintenanceId, '校验失败=闸回滚（禁孤儿闸）').toBeNull();
    expect(head?.generation, '代数不变（用例 34）').toBe(CURRENT_GEN);
    expect(await opCount()).toBe(0);
  });

  // ═══ ⑥⑫ 快照缺行 → RESTORE_POINT_UNAVAILABLE ═══
  it('⑥⑫ 快照缺行 → RESTORE_POINT_UNAVAILABLE、闸 NULL、代数不变、零新行', async () => {
    const res = await service.request({ projectId: PID, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest', restore: restoreReq({ snapshotRev: 999n }) });
    expect(res).toEqual({ ok: false, code: 'RESTORE_POINT_UNAVAILABLE' });
    const head = await gateOf();
    expect(head?.maintenanceId, '校验失败=闸回滚（禁孤儿闸）').toBeNull();
    expect(head?.generation, '代数不变（用例 15）').toBe(CURRENT_GEN);
    expect(await opCount()).toBe(0);
  });

  // ═══ ⑦ 正向：ok + op 行六列齐 ═══
  it('⑦ 正向：ok、op 行六列齐（kind=restore/四坐标/restoreStateSeq=快照行 stateSeq 列/restoreTargetHash=null）', async () => {
    const key = `k-${randomUUID()}`;
    const res = await service.request({ projectId: PID, idempotencyKey: key, requestedBy: 'int', source: 'rest', restore: restoreReq() });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.stage).toBe('REQUESTED');
    // 闸=同事务写入（REQUESTED 行级关闸）
    expect((await gateOf())?.maintenanceId).toBe(res.maintenanceId);
    const op = await prisma.maintenanceOperation.findUnique({ where: { idempotencyKey: key } });
    expect(op).not.toBeNull();
    expect(op!.kind).toBe('restore');
    expect(op!.restoreGeneration).toBe(CURRENT_GEN);
    expect(op!.restoreSnapshotRev).toBe(SNAP_REV);
    // ★ 锁内点读抄列（非请求体——请求体只有三坐标）
    expect(op!.restoreStateSeq).toBe(SNAP_STATE_SEQ);
    expect(op!.restoreConfirmGeneration).toBe(CURRENT_GEN);
    expect(op!.restoreTargetHash).toBeNull();   // REBUILDING 末才写
    // 与现有维护同口径
    expect(op!.stage).toBe('REQUESTED');
    expect(op!.status).toBe('ACTIVE');
    expect(op!.sourceGeneration).toBe(CURRENT_GEN);
    expect(op!.targetGeneration).toBe(CURRENT_GEN + 1);
    expect(op!.cutoffPgSeq).toBe(0n);
  });

  // ═══ ⑧ 快路径（已提交重放）═══
  it('⑧ 快路径：同键同四项第二次 request → 事务外 findUnique → 同一 maintenanceId、代数不变（不第二次换代）', async () => {
    const key = `k-${randomUUID()}`;
    const first = await service.request({ projectId: PID, idempotencyKey: key, requestedBy: 'int', source: 'rest', restore: restoreReq() });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = await service.request({ projectId: PID, idempotencyKey: key, requestedBy: 'int', source: 'rest', restore: restoreReq() });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.maintenanceId).toBe(first.maintenanceId);   // 同一 op（不新建）
    expect(second.stage).toBe('REQUESTED');
    // 代数不变（op 停在 REQUESTED——本任务不跑 run()）；op 行仅一条且 target=source+1
    const head = await gateOf();
    expect(head?.generation).toBe(CURRENT_GEN);
    expect(await opCount(), '重放不新建 op 行').toBe(1);
    const op = await prisma.maintenanceOperation.findUniqueOrThrow({ where: { idempotencyKey: key } });
    expect(op.kind).toBe('restore');   // 首次请求已落 restore 身份（重放不覆盖）
    expect(op.restoreStateSeq).toBe(SNAP_STATE_SEQ);
    expect(op.sourceGeneration).toBe(CURRENT_GEN);
    expect(op.targetGeneration).toBe(CURRENT_GEN + 1);
  });

  // ═══ ⑨ 同键但 restoreGeneration 不同 → IDEMPOTENCY_PAYLOAD_MISMATCH（现码只比 projectId 必红）═══
  it('⑨ 同键但 restoreGeneration 不同（快路径）→ IDEMPOTENCY_PAYLOAD_MISMATCH，不新建行', async () => {
    const key = `k-${randomUUID()}`;
    const first = await service.request({ projectId: PID, idempotencyKey: key, requestedBy: 'int', source: 'rest', restore: restoreReq() });
    expect(first.ok).toBe(true);
    const second = await service.request({
      projectId: PID, idempotencyKey: key, requestedBy: 'int', source: 'rest',
      restore: restoreReq({ generation: CURRENT_GEN - 1 }),   // 同键不同载荷
    });
    expect(second).toEqual({ ok: false, code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' });
    expect(await opCount(), '载荷不符=不新建 op 行').toBe(1);
  });

  // ═══ ⑩ 同键但 restoreConfirmGeneration 不同 → IDEMPOTENCY_PAYLOAD_MISMATCH ═══
  it('⑩ 同键同坐标但 restoreConfirmGeneration 不同（快路径）→ IDEMPOTENCY_PAYLOAD_MISMATCH，不新建行', async () => {
    const key = `k-${randomUUID()}`;
    const first = await service.request({ projectId: PID, idempotencyKey: key, requestedBy: 'int', source: 'rest', restore: restoreReq() });
    expect(first.ok).toBe(true);
    const second = await service.request({
      projectId: PID, idempotencyKey: key, requestedBy: 'int', source: 'rest',
      restore: restoreReq({ confirmGeneration: CURRENT_GEN - 1 }),
    });
    // 必须是 fast-path 的 payload 比对（若 findUnique 被绕过、请求进到闸事务，会先落 UPDATE 0 行分支——
    // 那里键相同同样走 reconcileIdempotency，故答案仍是 PAYLOAD_MISMATCH；本断言真正的区分力在于
    // 「返回码必须是 PAYLOAD_MISMATCH 而非 RESTORE_GENERATION_STALE / MAINTENANCE_ACTIVE」）
    expect(second).toEqual({ ok: false, code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' });
    expect(await opCount()).toBe(1);
  });

  // ═══ ⑪ 同键但 kind 不同（先 maintenance 后 restore，快路径）→ IDEMPOTENCY_PAYLOAD_MISMATCH ═══
  it('⑪ 同键但 kind 不同（先 maintenance 后同键 restore，快路径）→ IDEMPOTENCY_PAYLOAD_MISMATCH（findUnique 先于闸检查）', async () => {
    const key = `k-${randomUUID()}`;
    const first = await service.request({ projectId: PID, idempotencyKey: key, requestedBy: 'int', source: 'rest' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // 闸已被 X 占用——但事务外 findUnique 在闸检查之前命中，打到 payload 比对
    const second = await service.request({ projectId: PID, idempotencyKey: key, requestedBy: 'int', source: 'rest', restore: restoreReq() });
    expect(second).toEqual({ ok: false, code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' });
    expect(await opCount()).toBe(1);
    const op = await prisma.maintenanceOperation.findUniqueOrThrow({ where: { idempotencyKey: key } });
    expect(op.kind).toBe('maintenance');
    expect(op.restoreGeneration).toBeNull();
  });

  // ═══ ⑬ 幂等对账：maintenance 档必须比全部三个可空坐标列（spec §0.4-3 四坐标）═══
  it('⑬ kind=maintenance 行带残留 restore 坐标（T2 CHECK 允许的损坏形态）→ 不得当作同载荷回放', async () => {
    const key = `k-${randomUUID()}`;
    const first = await service.request({ projectId: PID, idempotencyKey: key, requestedBy: 'int', source: 'rest' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    // 造损坏行：kind='maintenance' 但残留 restoreSnapshotRev / restoreConfirmGeneration
    // （T2 的 coords CHECK 只强制 restore⇒四全非空，不拦 maintenance 带残坐标）
    await prisma.$executeRaw`
      UPDATE "MaintenanceOperation"
      SET "restoreSnapshotRev" = 9::bigint, "restoreConfirmGeneration" = 3::int
      WHERE "maintenanceId" = ${first.maintenanceId}::text`;
    // 同键同 kind 重放：只比 restoreGeneration 会误判为回放（ok:true）——四坐标全比必须 409
    const second = await service.request({ projectId: PID, idempotencyKey: key, requestedBy: 'int', source: 'rest' });
    expect(second).toEqual({ ok: false, code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' });
    expect(await opCount(), '损坏行不被当成回放=不新建也不回放成功').toBe(1);
  });
});
