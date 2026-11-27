// apps/api/src/modules/collab/collab-restore.controller.int.spec.ts
// Y6 T12（spec §3.3.9 / §3.3.7 / §3.3.1——用例 23/36/46 + T6 移交的 snapshotRev 字符串校验）：
// 恢复控制器五端点（POST restore / GET restore-points / GET restore/status / POST restore/abort /
// POST restore/resume）。红形态=控制器文件不存在（import 级红）。
//
// 档位（八档+映射补档，全无 skip）：
//  ① 目录（用例 23）：返回剪枝后仍在的坐标集（不含未造/已 prune 的）、generation DESC/rev DESC、
//     BigInt 转字符串、bytes=octet_length(state)。
//  ② 所有者可用（用例 36）：个人创建者 + 团队 OWNER 两档在未设 COLLAB_ADMIN_TOKEN 下五端点全通
//    （POST 用非法坐标证明过了鉴权门=400 而非 403）；非 OWNER 编辑者五端点全 403；平台 ADMIN 兜底放行。
//  ③ status 只返 restore（用例 36 后半）：并存更新的 kind='maintenance' op 时仍只返回 kind='restore'
//     最新一条；无恢复操作 → { active: false, operation: null }；restoreSnapshotRev 字符串。
//  ④ resume（用例 46）：已换代 FAILED → 拨回 VERIFYING 并跑到终态——Ruling 12：run() 是 void 异步，
//     必须轮询库里 stage 进 COMPLETED/FAILED（禁只看 200）；hash 不符档落 FAILED 且闸持留；
//     代数未前进 → 409 NEW_OPERATION_REQUIRED，换新键再请求走 FAILED 接管（SUPERSEDED 旧行+新 op）；
//     同键重放（op 已 COMPLETED/ABORTED）→ 同 maintenanceId 不换代。
//  ⑤ abort：无恢复操作（即便并存 maintenance op）→ 404；SWITCHING 前 → 解冻+清闸+ABORTED；
//     SWITCHING 起 → 409 NOT_ABORTABLE（闸/阶段原样）。
//  ⑥⑦⑧ T6 移交的字符串校验归属：snapshotRev 形态非法六档（'-1'/'abc'/'1.5'/'01'/'+1'/''）→ 400
//     RESTORE_POINT_INVALID 且闸 NULL、零新 op；2^63 超 int8 上界 → 400（不是 500）；
//     2^63-1 合法上界 → 走业务校验（快照缺行 → 404 RESTORE_POINT_UNAVAILABLE、闸回滚）。
//  ⑨ outcome→HTTP 映射补档：FUTURE 400 / STALE 409 / PAYLOAD_MISMATCH 409 / MAINTENANCE_ACTIVE 409 /
//     CANVAS_DOC_MISSING 404 / FAILED_RESUME_REQUIRED 409（status 语义表钉死）。
// 形态：直接实例化控制器（collab-media.int.spec 先例）+ 真 ProjectPermissionService + 真 PG + 真
// CollabMaintenanceService——不跑真 HTTP server；控制器成功路径的 void run() 背景驱动不倚赖（本套件
// 只对 resume 的成功路径轮询终态；请求档一律走拒绝分支，零后台驱动）。
// 写门布景：service 注入真 PrismaService（测试态 writeGateProxy 生效）；夹具行走裸 PrismaClient（既有 int
// 惯例）。COLLAB_ADMIN_TOKEN 在 beforeAll 清除（用例 36 前提——挂了 admin guard 则本套件红）。
// 运行：DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" pnpm exec vitest run -c vitest.int.config.ts src/modules/collab/collab-restore.controller.int.spec.ts
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import { ForbiddenException } from '@nestjs/common';
import type { Logger } from '@nestjs/common';
import type { Request } from 'express';
import { CANVAS_DOC_SCHEMA_VERSION, toReadModel } from '@flowweb/shared';
import { CollabRestoreController } from './collab-restore.controller';
import { CollabMaintenanceService, type CollabMaintenanceHost } from './collab-maintenance.service';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { CollabDocRegistryService } from './collab-doc-registry.service';
import { ProjectPermissionService } from '../team/project-permission.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ensureProjectFixture, cleanupProjectFixture, FIXTURE_TEAM } from '../../test-utils/db-fixtures';
import { createCanvasDoc } from './canvas-doc.factory';
import { stableStringify, exportTimelineView, exportThreadsView } from './collab-canary-semantic';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;

const PID_PERSONAL = 'y6-t12-restore-personal';   // 个人创建者档（CanvasProject.userId=UID_PERSONAL）
const PID_TEAM = 'y6-t12-restore-team';           // 团队 OWNER 档（CanvasProject.userId=NULL→团队回退）
const GEN = 3;                                     // 快照所在代（sourceGeneration）
const TARGET = GEN + 1;                            // 换代目标（targetGeneration）

const UID_PERSONAL = 'u-t12-personal';
const UID_TEAM_OWNER = 'u-t12-team-owner';
const UID_EDITOR = 'u-t12-editor';
const UID_ADMIN = 'u-t12-admin';

const sha256hex = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const uid = (tag: string) => `y6-t12-${tag}-${randomUUID().slice(0, 8)}`;
const noopLogger = { log: () => {}, warn: () => {}, error: () => {}, debug: () => {}, verbose: () => {}, fatal: () => {} } as unknown as Logger;

/** 节点构造（toReadModel 读面形态——与 T9/T10 夹具同款）。 */
function nodeMap(tag: string): Y.Map<unknown> {
  const node = new Y.Map();
  const data = new Y.Map();
  data.set('model', tag);
  node.set('type', 'textInput');
  node.set('data', data);
  return node;
}

/** 单节点快照字节（extraNodes 使各状态字节长度不同——bytes 断言面）。 */
function makeState(tag: string, extraNodes = 0): Buffer {
  const doc = createCanvasDoc();
  try {
    doc.getMap('nodes').set('n0', nodeMap(tag));
    for (let i = 1; i <= extraNodes; i += 1) doc.getMap('nodes').set(`n${i}`, nodeMap(`${tag}-${i}`));
    return Buffer.from(Y.encodeStateAsUpdate(doc));
  } finally { doc.destroy(); }
}

/** recordsOfHydration({state, updates: []}) 的 sha256（restoreTargetHash 独立复算——spec §3.3.4）。 */
function hashOfState(state: Buffer): string {
  const doc = createCanvasDoc();
  try {
    Y.applyUpdate(doc, new Uint8Array(state));
    const records = toReadModel(doc);
    return createHash('sha256').update(JSON.stringify({
      nodes: records.nodes as unknown[],
      edges: records.edges as unknown[],
      timelines: stableStringify(exportTimelineView(doc.getMap('timelines'))),
      threads: stableStringify(exportThreadsView(doc.getMap('threads'))),
    })).digest('hex');
  } finally { doc.destroy(); }
}

// ═══ 控制器形态静态锚（无 DATABASE_URL 也必跑——spec §3.3.9 原文：类级不挂 admin guard）═══
describe('Y6 T12 控制器形态静态锚（spec §3.3.9）', () => {
  const srcOf = (): string => readFileSync(resolve(__dirname, 'collab-restore.controller.ts'), 'utf8');

  it('五个路由面齐 + 类级不挂 admin guard（不 import/不 @UseGuards）', () => {
    const SRC = srcOf();
    expect(SRC).toContain("@Controller('api/collab/doc/:projectId')");
    expect(SRC).toContain("@Post('restore')");
    expect(SRC).toContain("@Get('restore-points')");
    expect(SRC).toContain("@Get('restore/status')");
    expect(SRC).toContain("@Post('restore/abort')");
    expect(SRC).toContain("@Post('restore/resume')");
    expect(SRC, 'admin guard 在 dev 无 token 时 fail-open、生产 OWNER 拿不到停机令牌——恢复入口禁挂').not.toContain('collab-admin-auth.guard');
    expect(SRC).not.toMatch(/@UseGuards\(/);
  });

  it('每个 handler 首段都走 perm.resolve OWNER/ADMIN（五处）+ status/abort/resume 同源 kind=restore 最新查询', () => {
    const SRC = srcOf();
    expect((SRC.match(/this\.perm\.resolve\(/g) ?? []).length, '五端点各一次 perm.resolve').toBe(5);
    expect((SRC.match(/kind: 'restore'/g) ?? []).length, 'status/abort/resume 三处 kind 过滤').toBe(3);
    expect((SRC.match(/orderBy: \{ createdAt: 'desc' \}/g) ?? []).length, '三处同源最新一条').toBe(3);
  });
});

maybe('Y6 T12 恢复控制器五端点（真 PG——用例 23/36/46 + T6 字符串校验归属）', () => {
  let prisma: PrismaClient;
  const prismaService = new PrismaService();   // service 面（测试态 writeGateProxy 生效）
  const repo = new CanvasDocUpdateRepository(prismaService as never);
  const registry = new CollabDocRegistryService(repo as never, {} as never);   // ④′ 全链路档：DR 真身（rebuild/equivalence）
  const service = new CollabMaintenanceService(prismaService as never, repo);
  // fix-round-1 ④′：POST→REBUILDING 恢复重建须 host 缝（rebuildDocFaithful/vacuumEquivalent 真身——
  // T11/T9 int 同款 host 形态）。既有档（resume roll-forward、abort、拒绝映射）不消费 host 面零影响。
  const host: CollabMaintenanceHost = {
    logger: noopLogger,
    docConnections: () => [],
    hardClose: () => {},
    thawQuotaAndWait: async () => {},
    isQuotaFrozen: () => false,
    releaseResidentDoc: async () => {},
    switchWalGeneration: async () => {},
    rebuildDocFaithful: (source) => registry.rebuildDocFaithful(source),
    vacuumEquivalent: (a, b) => registry.vacuumEquivalent(a, b),
  };
  service.bindHost(host);
  const perm = new ProjectPermissionService(prismaService);
  const ctl = new CollabRestoreController(perm, prismaService as never, service);

  const reqOf = (userId: string, opts: { role?: string; key?: string } = {}): Request =>
    ({
      user: { id: userId, ...(opts.role ? { role: opts.role } : {}) },
      headers: opts.key ? { 'x-idempotency-key': opts.key } : {},
    }) as unknown as Request;

  const restoreBody = (over: Record<string, unknown> = {}): Record<string, unknown> =>
    ({ generation: GEN, snapshotRev: '0', confirmGeneration: GEN, ...over });

  const headOf = () => prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID_TEAM } });
  const opCount = () => prisma.maintenanceOperation.count({ where: { projectId: PID_TEAM } });
  const opOf = (mid: string) => prisma.maintenanceOperation.findUnique({ where: { maintenanceId: mid } });

  /** 快照行 fixture（stateHash/vacuumEpoch/schemaVersion 按行真值）。 */
  async function seedSnapshot(generation: number, rev: bigint, stateSeq: bigint, state: Buffer): Promise<void> {
    await prisma.canvasDocSnapshot.create({
      data: {
        projectId: PID_TEAM, generation, snapshotRev: rev, stateSeq, state,
        stateHash: sha256hex(state), vacuumEpoch: 0, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
      },
    });
  }

  /** 头行 + 指针快照 (generation, rev0)（无增量行——装载尾为空）。 */
  async function seedDoc(generation: number, state: Buffer): Promise<void> {
    await seedSnapshot(generation, 0n, 0n, state);
    await prisma.canvasDoc.create({ data: { projectId: PID_TEAM, generation, schemaVersion: CANVAS_DOC_SCHEMA_VERSION } });
  }

  const opBase = (mid: string, key = `idem-${mid}`) => ({
    maintenanceId: mid, projectId: PID_TEAM,
    sourceGeneration: GEN, targetGeneration: TARGET,
    schemaVersion: CANVAS_DOC_SCHEMA_VERSION, cutoffPgSeq: 0n,
    idempotencyKey: key,
  });

  const restoreCoords = {
    kind: 'restore',
    restoreGeneration: GEN, restoreSnapshotRev: 0n, restoreStateSeq: 0n, restoreConfirmGeneration: GEN,
  };

  /** op 行 + CanvasDoc 闸（终态清闸/FAILED 持留由被测代码或本 helper 的 caller 决定）。 */
  async function placeOp(mid: string, data: Record<string, unknown>): Promise<void> {
    await prisma.maintenanceOperation.create({ data: { ...opBase(mid), ...data } as never });
    await prisma.canvasDoc.update({ where: { projectId: PID_TEAM }, data: { maintenanceId: mid } });
  }

  /** 轮询到库内终态（run() 是 void 异步——Ruling 12：禁只看 HTTP 200）。 */
  async function waitTerminal(mid: string, timeoutMs = 15_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const stage = (await opOf(mid))?.stage;
      if (stage != null && ['COMPLETED', 'ABORTED', 'FAILED'].includes(stage)) return stage;
      if (Date.now() > deadline) throw new Error(`timeout waiting terminal stage (last=${String(stage)})`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  let prevAdminToken: string | undefined;

  beforeAll(async () => {
    prevAdminToken = process.env.COLLAB_ADMIN_TOKEN;
    prisma = new PrismaClient();   // 注：PrismaClient 构造期会加载 apps/api/.env——令牌清除放构造之后（用例 36 前提）
    delete process.env.COLLAB_ADMIN_TOKEN;
    await ensureProjectFixture(prisma, PID_PERSONAL, 'y6-t12-personal');
    await ensureProjectFixture(prisma, PID_TEAM, 'y6-t12-team');
    for (const id of [UID_PERSONAL, UID_TEAM_OWNER, UID_EDITOR, UID_ADMIN]) {
      await prisma.user.upsert({
        where: { id },
        update: {},
        create: { id, name: id, email: `${id}@local.test`, emailVerified: true },
      });
    }
    // 个人创建者档：CanvasProject.userId=UID_PERSONAL（resolve 创建者档=PROJECT_OWNER）
    await prisma.canvasProject.update({ where: { id: PID_PERSONAL }, data: { userId: UID_PERSONAL } });
    // 团队 OWNER 档：PID_TEAM.userId=NULL + TeamMember(role=OWNER)→PROJECT_OWNER；编辑者=MEMBER→PROJECT_EDITOR
    await prisma.teamMember.upsert({
      where: { teamId_userId: { teamId: FIXTURE_TEAM, userId: UID_TEAM_OWNER } },
      update: { role: 'OWNER' },
      create: { teamId: FIXTURE_TEAM, userId: UID_TEAM_OWNER, role: 'OWNER' },
    });
    await prisma.teamMember.upsert({
      where: { teamId_userId: { teamId: FIXTURE_TEAM, userId: UID_EDITOR } },
      update: { role: 'MEMBER' },
      create: { teamId: FIXTURE_TEAM, userId: UID_EDITOR, role: 'MEMBER' },
    });
  }, 60_000);

  beforeEach(async () => {
    vi.restoreAllMocks();
    service.clearFrozenForTest();
    for (const projectId of [PID_PERSONAL, PID_TEAM]) {
      await prisma.maintenanceOperation.deleteMany({ where: { projectId } });
      await prisma.docAuditEvent.deleteMany({ where: { projectId } });
      await prisma.canvasDocSnapshot.deleteMany({ where: { projectId } });
      await prisma.canvasDocUpdate.deleteMany({ where: { projectId } });
      await prisma.canvasDoc.deleteMany({ where: { projectId } });
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    service.clearFrozenForTest();
  });

  afterAll(async () => {
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: { in: [PID_PERSONAL, PID_TEAM] } } });
    await prisma.docAuditEvent.deleteMany({ where: { projectId: { in: [PID_PERSONAL, PID_TEAM] } } });
    await cleanupProjectFixture(prisma, PID_PERSONAL);
    await cleanupProjectFixture(prisma, PID_TEAM);
    await prisma.teamMember.deleteMany({ where: { userId: { in: [UID_TEAM_OWNER, UID_EDITOR] } } });
    await prisma.user.deleteMany({ where: { id: { in: [UID_PERSONAL, UID_TEAM_OWNER, UID_EDITOR, UID_ADMIN] } } });
    if (prevAdminToken !== undefined) process.env.COLLAB_ADMIN_TOKEN = prevAdminToken;
    await prisma.$disconnect();
    await prismaService.$disconnect();
  }, 30_000);

  // ═══ ① 目录（用例 23）═══
  it('① 目录：返回现存快照坐标集（generation DESC/rev DESC）、BigInt 转字符串、bytes=octet_length；不含未造/已 prune 的', async () => {
    const s0 = makeState('catalog-0');
    const s1 = makeState('catalog-1', 1);
    const s2 = makeState('catalog-2', 3);
    await seedSnapshot(GEN, 0n, 0n, s0);
    await seedSnapshot(GEN, 1n, 5n, s1);
    await seedSnapshot(GEN, 2n, 9n, s2);
    await seedSnapshot(GEN - 1, 0n, 2n, s0);   // 旧代行同样入目录（不分页、不按代过滤）

    const out = await ctl.restorePoints(PID_TEAM, reqOf(UID_TEAM_OWNER));

    expect(out.points).toEqual([
      { generation: GEN, snapshotRev: '2', stateSeq: '9', createdAt: expect.any(Date), bytes: s2.length },
      { generation: GEN, snapshotRev: '1', stateSeq: '5', createdAt: expect.any(Date), bytes: s1.length },
      { generation: GEN, snapshotRev: '0', stateSeq: '0', createdAt: expect.any(Date), bytes: s0.length },
      { generation: GEN - 1, snapshotRev: '0', stateSeq: '2', createdAt: expect.any(Date), bytes: s0.length },
    ]);
    for (const p of out.points) {
      expect(typeof p.snapshotRev, 'BigInt 纪律：snapshotRev 恒字符串').toBe('string');
      expect(typeof p.stateSeq, 'BigInt 纪律：stateSeq 恒字符串').toBe('string');
    }
    expect(out.points.length, '恰为现存行数（已 prune 的 rev3 不存在=不在目录）').toBe(await prisma.canvasDocSnapshot.count({ where: { projectId: PID_TEAM } }));
  });

  // ═══ ② 所有者可用（用例 36）═══
  it('② 未设 COLLAB_ADMIN_TOKEN：个人创建者五端点全通（POST 用非法坐标=400 证明过了鉴权门）', async () => {
    expect(process.env.COLLAB_ADMIN_TOKEN, '布景前提：停机令牌未设').toBeUndefined();
    await expect(ctl.restore(PID_PERSONAL, reqOf(UID_PERSONAL, { key: 'k-personal-1' }), restoreBody({ snapshotRev: '01' })))
      .rejects.toMatchObject({ status: 400, response: { code: 'RESTORE_POINT_INVALID' } });
    expect(await ctl.restorePoints(PID_PERSONAL, reqOf(UID_PERSONAL))).toEqual({ points: [] });
    expect(await ctl.restoreStatus(PID_PERSONAL, reqOf(UID_PERSONAL))).toEqual({ active: false, operation: null });
    await expect(ctl.restoreAbort(PID_PERSONAL, reqOf(UID_PERSONAL))).rejects.toMatchObject({ status: 404, response: { code: 'NOT_FOUND' } });
    await expect(ctl.restoreResume(PID_PERSONAL, reqOf(UID_PERSONAL))).rejects.toMatchObject({ status: 404, response: { code: 'NOT_FOUND' } });
  });

  it('② 未设 COLLAB_ADMIN_TOKEN：团队 OWNER 五端点全通', async () => {
    await expect(ctl.restore(PID_TEAM, reqOf(UID_TEAM_OWNER, { key: 'k-team-owner-1' }), restoreBody({ snapshotRev: '01' })))
      .rejects.toMatchObject({ status: 400, response: { code: 'RESTORE_POINT_INVALID' } });
    expect(await ctl.restorePoints(PID_TEAM, reqOf(UID_TEAM_OWNER))).toEqual({ points: [] });
    expect(await ctl.restoreStatus(PID_TEAM, reqOf(UID_TEAM_OWNER))).toEqual({ active: false, operation: null });
    await expect(ctl.restoreAbort(PID_TEAM, reqOf(UID_TEAM_OWNER))).rejects.toMatchObject({ status: 404 });
    await expect(ctl.restoreResume(PID_TEAM, reqOf(UID_TEAM_OWNER))).rejects.toMatchObject({ status: 404 });
  });

  it('② 非 OWNER 编辑者（team MEMBER=PROJECT_EDITOR）→ 五端点全 403', async () => {
    const req = () => reqOf(UID_EDITOR, { key: 'k-editor-1' });
    await expect(ctl.restore(PID_TEAM, req(), restoreBody())).rejects.toThrow(ForbiddenException);
    await expect(ctl.restorePoints(PID_TEAM, req())).rejects.toThrow(ForbiddenException);
    await expect(ctl.restoreStatus(PID_TEAM, req())).rejects.toThrow(ForbiddenException);
    await expect(ctl.restoreAbort(PID_TEAM, req())).rejects.toThrow(ForbiddenException);
    await expect(ctl.restoreResume(PID_TEAM, req())).rejects.toThrow(ForbiddenException);
  });

  it('② 平台 ADMIN（resolve null——非项目成员）→ 兜底放行', async () => {
    expect(await ctl.restoreStatus(PID_TEAM, reqOf(UID_ADMIN, { role: 'ADMIN' }))).toEqual({ active: false, operation: null });
  });

  // ═══ ③ status 只返 restore（用例 36 后半）═══
  it("③ 并存更新的 kind='maintenance' op 时仍只返回 kind='restore' 最新一条；restoreSnapshotRev 字符串", async () => {
    const oldRestore = uid('restore-old');
    const newRestore = uid('restore-new');
    const newerMaint = uid('maint-new');
    await prisma.maintenanceOperation.create({ data: {
      ...opBase(oldRestore), ...restoreCoords, stage: 'COMPLETED', status: 'COMPLETED', createdAt: new Date('2026-01-01T00:00:00Z'),
    } as never });
    await prisma.maintenanceOperation.create({ data: {
      ...opBase(newRestore), ...restoreCoords, restoreSnapshotRev: 2n, stage: 'FAILED', status: 'FAILED', error: 'VERIFYING: restore hash mismatch',
      createdAt: new Date('2026-01-03T00:00:00Z'),
    } as never });
    // 更新的 maintenance op（createdAt 最晚）——不得被 status 返回（kind 过滤）
    await prisma.maintenanceOperation.create({ data: {
      ...opBase(newerMaint), kind: 'maintenance', stage: 'COMPLETED', status: 'COMPLETED', createdAt: new Date('2026-01-05T00:00:00Z'),
    } });

    const out = await ctl.restoreStatus(PID_TEAM, reqOf(UID_TEAM_OWNER));

    expect(out.active, 'FAILED=非活跃（终态）').toBe(false);
    expect(out.operation).not.toBeNull();
    if (out.operation == null) return;
    expect(out.operation).toMatchObject({
      maintenanceId: newRestore, stage: 'FAILED', error: 'VERIFYING: restore hash mismatch',
      sourceGeneration: GEN, targetGeneration: TARGET, restoreGeneration: GEN, restoreSnapshotRev: '2',
    });
    expect(out.operation.maintenanceId).not.toBe(newerMaint);
    expect(out.operation.createdAt).toEqual(new Date('2026-01-03T00:00:00Z'));
    expect(out.operation.updatedAt).toBeInstanceOf(Date);
  });

  // ═══ ④ resume（用例 46）═══
  it('④ 已换代 FAILED（hash 相符）→ resume 拨回 VERIFYING 并跑到 COMPLETED（轮询库 stage，Ruling 12）', async () => {
    const state = makeState('resume-ok');
    await seedDoc(TARGET, state);
    const mid = uid('resume-ok');
    await placeOp(mid, {
      ...restoreCoords, stage: 'FAILED', status: 'FAILED', error: 'VERIFYING: transient',
      restoreTargetHash: hashOfState(state),
    });
    const before = await opOf(mid);

    const out = await ctl.restoreResume(PID_TEAM, reqOf(UID_TEAM_OWNER));

    expect(out).toEqual({ ok: true, maintenanceId: mid });
    const stage = await waitTerminal(mid);
    expect(stage, 'VERIFYING 已跑完：轮询到库内终态（禁只看 HTTP 200）').toBe('COMPLETED');
    const after = await opOf(mid);
    expect(after!.attempt, 'resume 重开 attempt（+1）').toBeGreaterThan(before!.attempt);
    expect((await headOf()).maintenanceId, 'COMPLETED 清闸').toBeNull();
  });

  it('④ 已换代 FAILED（restoreTargetHash 对不上）→ resume 重跑 VERIFYING 后落 FAILED、闸持留（用例 46① 原文档）', async () => {
    const state = makeState('resume-mismatch');
    await seedDoc(TARGET, state);
    const mid = uid('resume-mismatch');
    await placeOp(mid, {
      ...restoreCoords, stage: 'FAILED', status: 'FAILED', error: 'VERIFYING: restore hash mismatch',
      restoreTargetHash: 'b'.repeat(64),
    });

    await ctl.restoreResume(PID_TEAM, reqOf(UID_TEAM_OWNER));

    const stage = await waitTerminal(mid);
    expect(stage, 'VERIFYING 重跑并落终态（不是停在 VERIFYING）').toBe('FAILED');
    expect((await opOf(mid))!.error).toContain('restore hash mismatch');
    expect((await headOf()).maintenanceId, 'FAILED 持留闸（只读维持）').toBe(mid);
  });

  it('④ 代数未前进的 FAILED → 409 NEW_OPERATION_REQUIRED；换新键再请求走 FAILED 接管（SUPERSEDED 旧行+新 op、不换代）', async () => {
    await seedDoc(GEN, makeState('takeover'));
    const midOld = uid('failed-pre');
    await placeOp(midOld, { ...restoreCoords, stage: 'FAILED', status: 'FAILED', error: 'drain-timeout' });

    await expect(ctl.restoreResume(PID_TEAM, reqOf(UID_TEAM_OWNER)))
      .rejects.toMatchObject({ status: 409, response: { code: 'NEW_OPERATION_REQUIRED' } });
    expect((await opOf(midOld))!.stage, '409 不动旧行').toBe('FAILED');

    // 换新幂等键再请求——走 FAILED 接管（此档直调 service：控制器成功路径会 void run()，本档只锁接管语义）
    const r = await service.request({
      projectId: PID_TEAM, idempotencyKey: `k-${randomUUID()}`, requestedBy: 'int', source: 'rest', leaseOwner: 'rest',
      restore: { generation: GEN, snapshotRev: 0n, confirmGeneration: GEN },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.maintenanceId).not.toBe(midOld);
    expect(r.stage).toBe('REQUESTED');
    expect((await opOf(midOld))!.status, '旧 FAILED 行被接管标记').toBe('SUPERSEDED');
    const newer = await opOf(r.maintenanceId);
    expect(newer!.kind).toBe('restore');
    expect(newer!.restoreStateSeq, '接管行重做五校验并抄 stateSeq').toBe(0n);
    const head = await headOf();
    expect(head.maintenanceId, '闸换到接管行').toBe(r.maintenanceId);
    expect(head.generation, '接管不换代').toBe(GEN);
    expect(await opCount(), '零第三个 op').toBe(2);
  });

  it('④ 同键重放（op 已 COMPLETED/ABORTED）→ 同 maintenanceId、不换代（用例 46③）', async () => {
    await seedDoc(GEN, makeState('replay'));
    const keyDone = `k-${randomUUID()}`;
    const keyAbort = `k-${randomUUID()}`;
    const midDone = uid('replay-done');
    const midAbort = uid('replay-abort');
    await prisma.maintenanceOperation.create({ data: {
      ...opBase(midDone, keyDone), ...restoreCoords, stage: 'COMPLETED', status: 'COMPLETED',
    } as never });
    await prisma.maintenanceOperation.create({ data: {
      ...opBase(midAbort, keyAbort), ...restoreCoords, stage: 'ABORTED', status: 'ABORTED',
    } as never });

    const r1 = await ctl.restore(PID_TEAM, reqOf(UID_TEAM_OWNER, { key: keyDone }), restoreBody());
    expect(r1).toEqual({ ok: true, maintenanceId: midDone, stage: 'COMPLETED' });
    const r2 = await ctl.restore(PID_TEAM, reqOf(UID_TEAM_OWNER, { key: keyAbort }), restoreBody());
    expect(r2).toEqual({ ok: true, maintenanceId: midAbort, stage: 'ABORTED' });
    const head = await headOf();
    expect(head.generation, '同键重放不换代').toBe(GEN);
    expect(head.maintenanceId, '终态重放不开闸').toBeNull();
    expect(await opCount(), '重放不新建 op 行').toBe(2);
  });

  // ═══ ④′ fresh POST 全链路（fix-round-1 Ruling D——锁死「POST 合法坐标全链路可达 COMPLETED」）═══
  it("④′ POST 合法坐标 → 后台 run() 轮询到 COMPLETED、代数=target、快照恢复生效（入口判据不拦新鲜驱动）", async () => {
    // 夹具形态复用 committed-resume 档：头行 + 指针快照 (GEN, rev0)——restore 坐标=同 GEN/rev0（代数<target）
    const state = makeState('fresh-post');
    await seedDoc(GEN, state);
    const key = `k-${randomUUID()}`;

    const out = await ctl.restore(PID_TEAM, reqOf(UID_TEAM_OWNER, { key }), restoreBody());

    // 修前（判据块无 entry 缝）：POST 后 fire-and-forget run() 入口即杀——op 落 ABORTED/restore-resume-unsupported，
    // 轮询永不达 COMPLETED（超时红）。修后：POST→run 不带 entry=新鲜驱动，全链路跑到终态。
    expect(out).toEqual({ ok: true, maintenanceId: expect.any(String), stage: 'REQUESTED' });
    const mid = out.maintenanceId;
    const stage = await waitTerminal(mid);
    expect(stage, 'POST 合法坐标全链路可达 COMPLETED（§3.3.9/用例 40）').toBe('COMPLETED');
    const head = await headOf();
    expect(head.generation, '代数=targetGeneration').toBe(TARGET);
    expect(head.maintenanceId, 'COMPLETED 清闸').toBeNull();
    expect((await opOf(mid))!.stage).toBe('COMPLETED');
    // 快照恢复生效：新代 rev0 指针快照的字节=restoreTargetHash 输入（=rev1 可见态——seedDoc 同款独立断言面）
    const restored = await prisma.canvasDocSnapshot.findUniqueOrThrow({
      where: { projectId_generation_snapshotRev: { projectId: PID_TEAM, generation: TARGET, snapshotRev: 0n } },
    });
    const doc = createCanvasDoc();
    try {
      Y.applyUpdate(doc, new Uint8Array(restored.state));
      expect(doc.getMap('nodes').get('n0'), '恢复后新代快照含源态节点').toBeTruthy();
    } finally { doc.destroy(); }
    expect(await opCount(), '恰一个 op').toBe(1);
  });

  // ═══ ⑤ abort ═══
  it('⑤ 无恢复操作 → 404（即便并存 maintenance op 也不认）', async () => {
    await prisma.maintenanceOperation.create({ data: {
      ...opBase(uid('maint-only')), kind: 'maintenance', stage: 'COMPLETED', status: 'COMPLETED',
    } });
    await expect(ctl.restoreAbort(PID_TEAM, reqOf(UID_TEAM_OWNER)))
      .rejects.toMatchObject({ status: 404, response: { code: 'NOT_FOUND' } });
    await expect(ctl.restoreResume(PID_TEAM, reqOf(UID_TEAM_OWNER)))
      .rejects.toMatchObject({ status: 404, response: { code: 'NOT_FOUND' } });
  });

  it('⑤ SWITCHING 前 abort → 解冻+清闸+ABORTED', async () => {
    await seedDoc(GEN, makeState('abort-pre'));
    const mid = uid('abort-pre');
    await placeOp(mid, { ...restoreCoords, stage: 'REQUESTED', status: 'ACTIVE' });
    await service.freezeForStage(mid);   // 布景：freeze 在档（REQUESTED 起冻）
    expect(service.isFrozen(PID_TEAM), '布景前提：frozen 在档').toBe(true);

    const out = await ctl.restoreAbort(PID_TEAM, reqOf(UID_TEAM_OWNER));

    expect(out).toEqual({ ok: true });
    expect(service.isFrozen(PID_TEAM), 'ABORTED 解冻').toBe(false);
    expect((await headOf()).maintenanceId, 'ABORTED 清闸').toBeNull();
    expect((await opOf(mid))!.stage).toBe('ABORTED');
  });

  it('⑤ SWITCHING 起 abort → 409 NOT_ABORTABLE、闸/阶段原样', async () => {
    await seedDoc(GEN, makeState('abort-switching'));
    const mid = uid('abort-switching');
    await placeOp(mid, { ...restoreCoords, stage: 'SWITCHING', status: 'ACTIVE' });

    await expect(ctl.restoreAbort(PID_TEAM, reqOf(UID_TEAM_OWNER)))
      .rejects.toMatchObject({ status: 409, response: { code: 'NOT_ABORTABLE' } });
    expect((await headOf()).maintenanceId, '不可回退点：闸原样').toBe(mid);
    expect((await opOf(mid))!.stage, '阶段原样').toBe('SWITCHING');
  });

  // ═══ ⑥ snapshotRev 形态非法（T6 移交——控制器归属）═══
  it("⑥ snapshotRev 形态非法六档（'-1'/'abc'/'1.5'/'01'/'+1'/''）→ 400 RESTORE_POINT_INVALID、闸 NULL、零新 op", async () => {
    await seedDoc(GEN, makeState('invalid-rev'));
    for (const rev of ['-1', 'abc', '1.5', '01', '+1', '']) {
      await expect(
        ctl.restore(PID_TEAM, reqOf(UID_TEAM_OWNER, { key: `k-${randomUUID()}` }), restoreBody({ snapshotRev: rev })),
        `snapshotRev=${JSON.stringify(rev)} 应拒 400`,
      ).rejects.toMatchObject({ status: 400, response: { code: 'RESTORE_POINT_INVALID' } });
      expect((await headOf()).maintenanceId, `snapshotRev=${JSON.stringify(rev)} 禁开闸`).toBeNull();
      expect(await opCount(), `snapshotRev=${JSON.stringify(rev)} 零新 op`).toBe(0);
    }
  });

  it('⑥ generation/confirmGeneration 非非负安全整数 → 同码 400（不触库）；幂等键缺失/过短 → 400 IDEMPOTENCY_KEY_REQUIRED', async () => {
    await seedDoc(GEN, makeState('invalid-gen'));
    const badBodies: Array<Record<string, unknown>> = [
      { generation: -1 }, { generation: 1.5 }, { generation: '3' },
      { confirmGeneration: -1 }, { confirmGeneration: 1.5 },
      { generation: 2 ** 53 },
    ];
    for (const over of badBodies) {
      await expect(
        ctl.restore(PID_TEAM, reqOf(UID_TEAM_OWNER, { key: `k-${randomUUID()}` }), restoreBody(over)),
        `非法坐标 ${JSON.stringify(over)} 应拒 400`,
      ).rejects.toMatchObject({ status: 400, response: { code: 'RESTORE_POINT_INVALID' } });
      expect((await headOf()).maintenanceId).toBeNull();
      expect(await opCount()).toBe(0);
    }
    await expect(ctl.restore(PID_TEAM, reqOf(UID_TEAM_OWNER), restoreBody()))
      .rejects.toMatchObject({ status: 400, response: { code: 'IDEMPOTENCY_KEY_REQUIRED' } });
    await expect(ctl.restore(PID_TEAM, reqOf(UID_TEAM_OWNER, { key: 'short' }), restoreBody()))
      .rejects.toMatchObject({ status: 400, response: { code: 'IDEMPOTENCY_KEY_REQUIRED' } });
    expect((await headOf()).maintenanceId).toBeNull();
  });

  // ═══ ⑦ 2^63 超 int8 上界 → 400（非 500）═══
  it('⑦ snapshotRev=2^63（超 int8 上界）→ 400 RESTORE_POINT_INVALID（不是 500）、闸 NULL、零新 op', async () => {
    await seedDoc(GEN, makeState('int8-over'));
    await expect(
      ctl.restore(PID_TEAM, reqOf(UID_TEAM_OWNER, { key: `k-${randomUUID()}` }), restoreBody({ snapshotRev: '9223372036854775808' })),
    ).rejects.toMatchObject({ status: 400, response: { code: 'RESTORE_POINT_INVALID' } });
    expect((await headOf()).maintenanceId).toBeNull();
    expect(await opCount()).toBe(0);
  });

  // ═══ ⑧ 2^63-1 合法上界 → 走业务校验（快照缺行 404）═══
  it('⑧ snapshotRev=2^63-1（合法上界）→ 非 400：业务校验快照缺行 → 404 RESTORE_POINT_UNAVAILABLE、闸回滚 NULL、零新 op', async () => {
    await seedDoc(GEN, makeState('int8-edge'));
    await expect(
      ctl.restore(PID_TEAM, reqOf(UID_TEAM_OWNER, { key: `k-${randomUUID()}` }), restoreBody({ snapshotRev: '9223372036854775807' })),
    ).rejects.toMatchObject({ status: 404, response: { code: 'RESTORE_POINT_UNAVAILABLE' } });
    expect((await headOf()).maintenanceId, '校验失败=闸回滚（禁孤儿闸）').toBeNull();
    expect((await headOf()).generation, '代数不变').toBe(GEN);
    expect(await opCount()).toBe(0);
  });

  // ═══ ⑨ outcome→HTTP 映射补档 ═══
  it('⑨ FUTURE→400 / STALE→409（语义分档——非错误归档混同）', async () => {
    await seedDoc(GEN, makeState('map-future'));
    await expect(
      ctl.restore(PID_TEAM, reqOf(UID_TEAM_OWNER, { key: `k-${randomUUID()}` }), restoreBody({ generation: GEN + 1, snapshotRev: '0' })),
    ).rejects.toMatchObject({ status: 400, response: { code: 'RESTORE_POINT_FUTURE' } });
    await expect(
      ctl.restore(PID_TEAM, reqOf(UID_TEAM_OWNER, { key: `k-${randomUUID()}` }), restoreBody({ confirmGeneration: GEN - 1 })),
    ).rejects.toMatchObject({ status: 409, response: { code: 'RESTORE_GENERATION_STALE' } });
    expect((await headOf()).maintenanceId).toBeNull();
    expect(await opCount()).toBe(0);
  });

  it('⑨ PAYLOAD_MISMATCH→409（同键不同载荷）；MAINTENANCE_ACTIVE→409（闸在）', async () => {
    await seedDoc(GEN, makeState('map-idem'));
    const key = `k-${randomUUID()}`;
    const mid = uid('map-done');
    await prisma.maintenanceOperation.create({ data: {
      ...opBase(mid, key), ...restoreCoords, stage: 'COMPLETED', status: 'COMPLETED',
    } as never });
    await expect(
      ctl.restore(PID_TEAM, reqOf(UID_TEAM_OWNER, { key }), restoreBody({ generation: GEN - 1 })),
    ).rejects.toMatchObject({ status: 409, response: { code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' } });
    expect(await opCount(), '载荷不符不新建').toBe(1);

    const midActive = uid('map-active');
    await placeOp(midActive, { ...restoreCoords, stage: 'REQUESTED', status: 'ACTIVE' });
    await expect(
      ctl.restore(PID_TEAM, reqOf(UID_TEAM_OWNER, { key: `k-${randomUUID()}` }), restoreBody()),
    ).rejects.toMatchObject({ status: 409, response: { code: 'MAINTENANCE_ACTIVE' } });
    expect(await opCount(), '在档维护不新建').toBe(2);
    expect((await headOf()).maintenanceId, '闸仍是原 op').toBe(midActive);
  });

  it('⑨ CANVAS_DOC_MISSING→404（项目在、头行缺）；FAILED_RESUME_REQUIRED→409（已换代 FAILED 在闸）', async () => {
    // 无 CanvasDoc（beforeEach 已清）——UPDATE 0 行 + 缺头 → CANVAS_DOC_MISSING
    await expect(
      ctl.restore(PID_TEAM, reqOf(UID_TEAM_OWNER, { key: `k-${randomUUID()}` }), restoreBody()),
    ).rejects.toMatchObject({ status: 404, response: { code: 'CANVAS_DOC_MISSING' } });
    expect(await opCount()).toBe(0);

    // 已换代 FAILED 在闸 + 换新键再请求 → 准确指引 resume roll-forward
    const state = makeState('map-resume-required');
    await seedDoc(TARGET, state);
    const mid = uid('map-failed');
    await placeOp(mid, { ...restoreCoords, stage: 'FAILED', status: 'FAILED', error: 'VERIFYING: restore hash mismatch' });
    await expect(
      ctl.restore(PID_TEAM, reqOf(UID_TEAM_OWNER, { key: `k-${randomUUID()}` }), restoreBody()),
    ).rejects.toMatchObject({ status: 409, response: { code: 'FAILED_RESUME_REQUIRED', maintenanceId: mid } });
    expect((await opOf(mid))!.stage, '拒绝不改写旧行').toBe('FAILED');
    expect(await opCount()).toBe(1);
  });
});
