// apps/api/src/modules/collab/collab-maintenance-drift-count.int.spec.ts
// Y6 T17（spec §3.3.6 漂移口径/裁定 10 / §0.3-6 / 用例 30——真 PG int 池）：drift 行数口径改 `repo.count(pid)`。
// 病灶：`vacuumReplace` 的漂移守卫比较「锁内实读行数」与 `payload.updateRowCount`，而 rebuildCanonical /
//   shrink 报的是 `hydrate.updates.length`——那是**装载尾**长度（`seq > 指针快照 stateSeq`），只在「尾起点
//   =0 且一行一帧」时等于全项目行数。指针快照覆盖了部分区间（已发布未清档的行仍在库）或行有合并帧时，
//   尾长 < count(*) ⇒ `vacuumRowsDrifted` 误抛。§0.3-6：唯一合法栅栏=锁外 `repo.count(pid)`（全项目、
//   跨代，与守卫的 `findMany({projectId})` 同一集合）。
// 三档（无 skip）：
//  ① canonical 重建：`rebuildCanonical(pid, hydrate)` 返回 `updateRowCount === repo.count(pid)`（5≠尾长 3），
//     全链 `run()` 走到 COMPLETED（`vacuumReplace` 第三参=5——修复前=3 ⇒ 守卫抛 drift ⇒ aborted rows-drifted）。
//  ② shrink/vacuum 委托：`buildRebuildPayload` 同口径（`docRepo.count(pid)`）——`svc.vacuum()` 返回 ok，
//     `vacuumReplace` 第三参=5（修复前 3 ⇒ generation-drift）。
//  ③ 直调守卫负控：同布景下旧口径（尾长 3）直调 `vacuumReplace` 必抛 `vacuumRowsDrifted`（零写回滚）；
//     新口径（count=5）放行并换代——钉死「守卫逻辑零改动，只改口径」。
// 布景：gen0 头 + 指针快照 (0, rev1, stateSeq=2) + 五行增量 seq 1..5（seq2/seq5 frameCount>1=合并帧，
//   seq1..2 落在 stateSeq 之下=已发布未清档）⇒ count=5、hydrate.updates.length=3。
// 运行：DATABASE_URL="postgresql://flowweb:flowweb_dev@localhost:5432/flowweb" pnpm exec vitest run -c vitest.int.config.ts src/modules/collab/collab-maintenance-drift-count.int.spec.ts
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import * as Y from 'yjs';
import { CANVAS_DOC_SCHEMA_VERSION } from '@flowweb/shared';
import type { Logger } from '@nestjs/common';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { CollabMaintenanceService, type CollabMaintenanceHost } from './collab-maintenance.service';
import { CollabDocRegistryService } from './collab-doc-registry.service';
import { CollabShrinkService } from './collab-shrink.service';
import { PrismaService } from '../../prisma/prisma.service';
import { ensureProjectFixture, cleanupProjectFixture } from '../../test-utils/db-fixtures';
import { createCanvasDoc } from './canvas-doc.factory';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;
const PID = 'y6-t17-drift-count-int';

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const noopLogger = { log: () => {}, warn: () => {}, error: () => {}, debug: () => {}, verbose: () => {}, fatal: () => {} } as unknown as Logger;
const uid = (suffix: string) => `y6-t17-${suffix}-${randomUUID().slice(0, 8)}`;

maybe('Y6 T17 drift 行数口径（用例 30——真 PG）', () => {
  const prisma = new PrismaClient();          // 夹具面（绕写门——既有 int 惯例）
  const prismaService = new PrismaService();  // service 面（测试态 writeGateProxy 生效）
  const repo = new CanvasDocUpdateRepository(prismaService as never);
  const registry = new CollabDocRegistryService(repo as never, {} as never);

  /** 布景：count=5（seq 1..5）而装载尾=3（指针快照 stateSeq=2；seq>2 才进尾）。 */
  async function seedDivergedRows(): Promise<{ snapState: Buffer; tailLength: number; rowCount: number }> {
    const doc = createCanvasDoc();
    const n1 = new Y.Map(); const d1 = new Y.Map();
    d1.set('model', 'm1'); n1.set('type', 'textInput'); n1.set('data', d1);
    doc.getMap('nodes').set('n1', n1);
    const snapState = Buffer.from(Y.encodeStateAsUpdate(doc));
    const tails: Buffer[] = [];
    for (const id of ['n2', 'n3', 'n4']) {
      const node = new Y.Map(); const data = new Y.Map();
      data.set('model', `m-${id}`); node.set('type', 'textInput'); node.set('data', data);
      doc.getMap('nodes').set(id, node);   // 逐个追加——每步编码=该步全量（顺序 apply 幂等收敛）
      tails.push(Buffer.from(Y.encodeStateAsUpdate(doc)));
    }
    doc.destroy();
    // 指针快照 rev1 覆盖 seq≤2（已发布未清档形态——seq1/2 行仍在库，但不进装载尾）
    await prisma.canvasDocSnapshot.create({ data: {
      projectId: PID, generation: 0, snapshotRev: 1n, stateSeq: 2n, state: snapState,
      stateHash: sha256(snapState), vacuumEpoch: 0, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
    } });
    await prisma.canvasDoc.create({ data: {
      projectId: PID, generation: 0, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
      currentSnapshotRev: 1n, pgSeq: 5n, walCheckpointSeq: 5n,
    } });
    const empty = Buffer.from(Y.encodeStateAsUpdate(createCanvasDoc()));
    const rows: Array<{ seq: bigint; frameCount: number; update: Buffer }> = [
      { seq: 1n, frameCount: 1, update: empty },          // 已发布未清档（≤stateSeq）
      { seq: 2n, frameCount: 2, update: empty },          // 合并帧（≤stateSeq）
      { seq: 3n, frameCount: 1, update: tails[0]! },
      { seq: 4n, frameCount: 1, update: tails[1]! },
      { seq: 5n, frameCount: 3, update: tails[2]! },      // 合并帧（尾内多帧一行）
    ];
    for (const r of rows) {
      await prisma.$executeRaw`INSERT INTO "CanvasDocUpdate" ("projectId", generation, seq, "firstWalSeq", "frameCount", "updateHash", update, "createdAt")
        VALUES (${PID}::text, 0::int, ${r.seq}::bigint, ${r.seq}::bigint, ${r.frameCount}::int, ${('h' + String(r.seq)).padEnd(64, '0')}::char(64), ${r.update}, now())
        ON CONFLICT DO NOTHING`;
    }
    return { snapState, tailLength: 3, rowCount: 5 };
  }

  /** service 工厂：host 缝走真 DR（rebuildDocFaithful/vacuumEquivalent 真实语义）。 */
  function makeService(): CollabMaintenanceService {
    const svc = new CollabMaintenanceService(prismaService as never, repo);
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
    svc.bindHost(host);
    return svc;
  }

  /** 维护闸落位（CanvasDoc.maintenanceId 非空——维护窗内行集不变）+ op 行。 */
  async function placeMaintenanceOp(stage: 'REQUESTED' | 'REBUILDING'): Promise<string> {
    const mid = uid('mt');
    await prisma.maintenanceOperation.create({ data: {
      maintenanceId: mid, projectId: PID, stage, status: 'ACTIVE', attempt: 0,
      sourceGeneration: 0, targetGeneration: 1, schemaVersion: CANVAS_DOC_SCHEMA_VERSION, cutoffPgSeq: 5n,
      idempotencyKey: `idem-${mid}`, kind: 'maintenance',
    } });
    await prisma.canvasDoc.update({ where: { projectId: PID }, data: { maintenanceId: mid } });
    return mid;
  }

  beforeAll(async () => { await ensureProjectFixture(prisma, PID); });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await prisma.docAuditEvent.deleteMany({ where: { projectId: PID } });
    await prisma.canaryPin.deleteMany({ where: { projectId: PID } });
    await prisma.generationIntent.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDocSnapshot.deleteMany({ where: { projectId: PID } });   // FK 锚=CanvasProject（doc 删不级联）
    await prisma.canvasDocUpdate.deleteMany({ where: { projectId: PID } });
    await prisma.canvasDoc.deleteMany({ where: { projectId: PID } });
  });
  afterEach(() => { vi.restoreAllMocks(); });

  afterAll(async () => {
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await prisma.docAuditEvent.deleteMany({ where: { projectId: PID } });
    await cleanupProjectFixture(prisma, PID);
    await prisma.$disconnect();
    await prismaService.$disconnect();
  });

  // ═══ ① canonical 重建口径（rebuildCanonical=async+count）═══
  it('① run() canonical 内置重建：updateRowCount=repo.count(pid)（5≠装载尾 3）⇒ 换代 COMPLETED、vacuumReplace 第三参=5', async () => {
    const { tailLength, rowCount } = await seedDivergedRows();
    const mid = await placeMaintenanceOp('REQUESTED');
    const svc = makeService();
    await svc.freezeForStage(mid);   // 闸+冻结在档（维护窗内行集不变）

    const hydrate = await repo.loadForHydration(PID);
    expect(hydrate.updates.length, '布景自证：装载尾=3（seq>stateSeq=2）').toBe(tailLength);
    expect(await repo.count(PID), '布景自证：全项目行数=5（含已发布未清档）').toBe(rowCount);

    const vacuumSpy = vi.spyOn(repo, 'vacuumReplace');
    const run = await svc.run(mid, { drainBudgetMs: 3_000 });
    expect(run, `run() 应 COMPLETED（口径=装载尾 3 时守卫 drift ⇒ aborted generation-drift；got ${JSON.stringify(run)}）`)
      .toEqual({ result: 'completed', generation: 1 });
    expect(vacuumSpy, '换代事务真跑一次').toHaveBeenCalledTimes(1);
    expect(vacuumSpy.mock.calls[0]![2], 'expectedRowCount=锁外 count（5）——修复前=3⇒守卫抛 vacuumRowsDrifted')
      .toBe(rowCount);
    expect(await repo.count(PID), '换代整删旧代行').toBe(0);
    expect((await prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID }, select: { generation: true } })).generation).toBe(1);
  }, 40_000);

  // ═══ ② shrink/vacuum 委托口径（buildRebuildPayload=docRepo.count）═══
  it('② shrink buildRebuildPayload 同口径：svc.vacuum() 返回 ok，vacuumReplace 第三参=repo.count(pid)（5）', async () => {
    const { rowCount } = await seedDivergedRows();
    const svc = makeService();
    const gatewayStub = {
      setVacuumRunner: () => {},
      rebuildVacuumDoc: (source: Y.Doc): Y.Doc | null => {
        const fresh = createCanvasDoc();
        try { Y.applyUpdate(fresh, Y.encodeStateAsUpdate(source)); return fresh; }
        catch (e) { fresh.destroy(); throw e; }
      },
      vacuumEquivalent: () => true,
    };
    const docsStub = { invalidateSnapshotCache: () => {} };
    const permStub = { assertEditorWithTeam: vi.fn().mockResolvedValue({ role: 'PROJECT_EDITOR', teamId: 't1' }) };
    const shrink = new CollabShrinkService(
      permStub as never, docsStub as never, gatewayStub as never, {} as never, {} as never, repo, svc,
    );
    const vacuumSpy = vi.spyOn(repo, 'vacuumReplace');

    const r = await shrink.vacuum(PID, 'u-1');

    expect(r.result, `vacuum 应 ok（修复前口径=3⇒guard drift⇒generation-drift；got ${JSON.stringify(r)}）`).toBe('ok');
    expect(r.generation).toBe(1);
    expect(vacuumSpy).toHaveBeenCalledTimes(1);
    expect(vacuumSpy.mock.calls[0]![2], 'expectedRowCount=repo.count(pid)（5）——修复前=装载尾 3').toBe(rowCount);
    expect(await repo.count(PID)).toBe(0);
  }, 40_000);

  // ═══ ③ 守卫逻辑零改动负控（旧口径必 drift，新口径放行）═══
  it('③ 直调 vacuumReplace：旧口径（尾长 3）必抛 vacuumRowsDrifted 且零写回滚；新口径（repo.count=5）放行换代', async () => {
    const { rowCount } = await seedDivergedRows();
    const hydrate = await repo.loadForHydration(PID);
    const state = Buffer.from(Y.encodeStateAsUpdate(createCanvasDoc()));   // 内容非本档断言面（守卫只比行数）

    // 负控：尾长（3）≠ 锁内实读行数（5）⇒ 既有守卫原样抛（守卫逻辑未被改动）
    await expect(repo.vacuumReplace(PID, state, hydrate.updates.length, 0))
      .rejects.toMatchObject({ vacuumRowsDrifted: true });
    const headAfterDrift = await prisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID }, select: { generation: true } });
    expect(headAfterDrift.generation, 'drift 抛错=事务回滚零换代').toBe(0);
    expect(await repo.count(PID), 'drift 抛错=行集不变').toBe(rowCount);

    // 新口径：count 与锁内实读同一集合 ⇒ 放行并换代
    const replaced = await repo.vacuumReplace(PID, state, await repo.count(PID), 0);
    if ('aborted' in replaced) throw new Error(`vacuumReplace 意外 aborted: ${JSON.stringify(replaced)}`);
    expect(replaced.generation).toBe(1);
    expect(await repo.count(PID)).toBe(0);
  }, 40_000);
});
