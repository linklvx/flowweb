// apps/api/src/modules/collab/collab-pg-backup-restore.int.spec.ts
// Y6 T20（spec §3.7-A / 用例 28；plan Task 20）：PG 逻辑备份/恢复演练——dump→scratch→restore→断言→
// C9→drop 全链。真 PG、真 pg_dump/pg_restore、**零 skip**（缺工具/缺库即红，不跳过）。
//
// ═══ 实跑发现：六表族不能单独恢复（本用例的装置结论，非绕行）═══
// `pg_dump -Fc -t <六表>` 的 TOC 不含 -t 之外的依赖对象，实测（PG 16.13）独立恢复报四类错：
//   ① `类型 "public.MaintenanceStage" 不存在`——MaintenanceOperation.stage 的 enum 类型不被 -t 选中；
//   ② `函数 public.set_updated_at() 不存在`——CanvasDoc/MaintenanceOperation/SystemHistory 的
//      updated-at 触发器函数不随表导出；
//   ③ `关系 "public.CanvasProject" 不存在`——三表 FK（CanvasDoc/CanvasDocSnapshot/CanvasDocUpdate
//      →CanvasProject）的父表缺失（FK 链再往上=Team→User，见 schema CanvasProject/Team/User）；
//   ④ 六表之外 C9 换代事务还依赖 CollabOpsGate 两行（checkOpsGateCompactForShare 行数==2 闭集）与
//      DocAuditEvent/CanaryPin/NodeLifecycle/DeliveryFence/GenerationIntent 等表存在性。
// ⇒ 本演练的最小正确集（不是放宽断言面，是让 drill 真跑通）：
//   · schema 面=`pg_dump --schema-only` 全库——enum/触发器函数/FK/全部表结构；DDL 与 data 分离是
//     pg_dump 常规恢复形态；
//   · data 面=`--data-only` 六表族 + FK 祖先 User/Team/CanvasProject + C9 闸行 CollabOpsGate。
//   行数/纪律断言仍按六表族逐表与源库对拍；负控证明 data dump 面**有界**（DocAuditEvent 源侧有行、
//   scratch 侧 0 行；dump 后新写的增量行不在 scratch）。
//
// 世代纪律（断言面——读 schema 与 repo/服务真值）：
//   ① 水位不越界：任意快照行 stateSeq ≤ 同项目 CanvasDoc.pgSeq（§4.5 快照只从 PG 前缀生成且只到 pgSeq）；
//   ② 无未来代：不存在 snapshot.generation > CanvasDoc.generation（validateRestorePointInTx #2
//      RESTORE_POINT_FUTURE 的结构前提）；
//   ③ 指针可解（本 fixture 行）：CanvasDoc.currentSnapshotRev 在同代有快照行——readConsistent 的装载
//      权威；懒建档头行（appendBatch 首帧）指针不可解=防御折空态，故该条只对**本演练 fixture**断言。
//
// C9 真跑：scratch 库上构造 PrismaService/Repo/Registry/Maintenance/Permission/Controller 全链，POST
// 恢复请求（x-idempotency-key），轮询库内 MaintenanceOperation.stage 到终态（Ruling 12：禁只看
// HTTP 200），断言 COMPLETED+代数+1+指针复位+新代 rev0 快照+旧增量清空。
//
// 工具链探测：PG_BIN_DIR 优先、PATH 兜底；两者皆无 ⇒ 本用例抛错（消息点名 PG_BIN_DIR）——不 skip。
import { describe, it, expect } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { applyReadPathFilter } from '../../prisma/read-path.filter';
import { fillWriteGateRegistry } from '../collab/scope-column.registry';
import { writeGateActive, writeGateProxy } from './project-lock';
import { CollabRestoreController } from './collab-restore.controller';
import { CollabMaintenanceService, type CollabMaintenanceHost } from './collab-maintenance.service';
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { CollabDocRegistryService } from './collab-doc-registry.service';
import { ProjectPermissionService } from '../team/project-permission.service';
import { ensureProjectFixture, cleanupProjectFixture, FIXTURE_USER } from '../../test-utils/db-fixtures';
import { createCanvasDoc } from './canvas-doc.factory';
import { CANVAS_DOC_SCHEMA_VERSION } from '@flowweb/shared';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import * as Y from 'yjs';
import type { Logger } from '@nestjs/common';
import type { Request } from 'express';

const execFileP = promisify(execFile);

/** pg_restore 容错：client 大版本高于服务端时，pg_dump 会写服务端不认识的 GUC（实例：pg18 的
 *  `SET transaction_timeout`，PG16 服务端 → `unrecognized configuration parameter`）。pg_restore
 *  默认 continue-on-error（`-e` 才是 fail-fast），该档已把 object 恢复完、尾段 exit 非零。
 *  本演练验的是「数据可恢复性」而非「跨版本 GUC 兼容」，故仅当 stderr 只含该类 GUC 错误时放行；
 *  其它任何 pg_restore 失败仍抛。**不掩盖真错误**：错误消息里不含 `errors ignored on restore`
 *  或含其它 error 行时照常失败。 */
const PG_RESTORE_VERSION_GUC_RE = /unrecognized configuration parameter "[a-z_]+"/;
async function pgRestoreTolerant(bin: string, args: string[]): Promise<void> {
  try {
    await execFileP(bin, args);
  } catch (e) {
    const err = e as { stderr?: string; stdout?: string; message?: string };
    const text = `${err.stderr ?? ''}\n${err.stdout ?? ''}\n${err.message ?? ''}`;
    const errorLines = text.split(/\r?\n/).filter((l) => l.includes('error:'));
    const onlyVersionGuc = errorLines.length > 0 && errorLines.every((l) => PG_RESTORE_VERSION_GUC_RE.test(l));
    if (!onlyVersionGuc) throw e;
    // 版本 GUC 单类错误：恢复对象集已落（continue-on-error 语义），放行并留痕
    console.warn(`[T20] pg_restore 忽略跨版本 GUC 错误（client ${bin}）：${errorLines.join(' | ')}`);
  }
}

const PID = 'y6-t20-pg-drill';
const GEN = 2;                       // fixture 头行代（C9 恢复坐标 generation / confirmGeneration）
const REV = 1n;                      // 恢复点快照 rev（快照内容=该行 state）
const PG_SEQ = 3n;                   // fixture pgSeq（= 增量行最大 seq）
const SIX_TABLES = ['CanvasDoc', 'CanvasDocSnapshot', 'CanvasDocUpdate', 'CanvasDocCoalesced', 'MaintenanceOperation', 'SystemHistory'] as const;
/** data dump 面（六表族 + FK 祖先 + C9 闸行）——见头注「实跑发现」的最小集。 */
const DATA_TABLES = ['"User"', '"Team"', '"CanvasProject"', '"CollabOpsGate"', '"CanvasDoc"', '"CanvasDocSnapshot"', '"CanvasDocUpdate"', '"CanvasDocCoalesced"', '"MaintenanceOperation"', '"SystemHistory"'] as const;

const EXE = process.platform === 'win32' ? '.exe' : '';

/** pg 工具探测：PG_BIN_DIR 显式优先 → PATH 逐目录；缺失=抛（消息点名 PG_BIN_DIR——不 skip）。 */
function resolvePgBinary(name: string): string {
  const file = `${name}${EXE}`;
  const candidates: string[] = [];
  if (process.env.PG_BIN_DIR) candidates.push(join(process.env.PG_BIN_DIR, file));
  for (const dir of (process.env.PATH ?? '').split(delimiter)) if (dir) candidates.push(join(dir, file));
  const hit = candidates.find((p) => existsSync(p));
  if (!hit) {
    throw new Error(
      `pg 恢复演练前置不满足：找不到 ${file}（已查 PG_BIN_DIR=${process.env.PG_BIN_DIR ?? '<未设>'} 与 PATH）——`
      + `请设 PG_BIN_DIR 指向 PostgreSQL 16 bin（例 D:/programfiles/PostgreSQL/16/bin）后重跑。`
      + `本用例缺失即红（check-int-coverage 零 skip 硬门，禁 skip 降级）。`,
    );
  }
  return hit;
}

/** .env 的 DATABASE_URL 可能带 Surrounding 引号——剥引号后 new URL 解析，禁字符串拼接。 */
function sourceDatabaseUrl(): string {
  const raw = (process.env.DATABASE_URL ?? '').replace(/^"|"$/g, '');
  if (!raw) throw new Error('DATABASE_URL 未设——PG 恢复演练必须真库（int 池前置；禁 skip 假绿）');
  return raw;
}

/** scratch URL 派生：只改 pathname（密码特殊字符由 URL 编解码承载，禁字符串拼接）。 */
function deriveScratchUrl(sourceUrl: string, dbName: string): string {
  const u = new URL(sourceUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
}

/** scratch 库客户端：**显式 datasources 覆盖**（禁 env 改道——Prisma 5 的 env 解析发生在首次连接，
 *  构造后立刻还原 env 会让客户端懒解析回源库，本用例实测踩中：scratch 读到了源库 dump 后新写的行）。
 *  PrismaService 构造器只做两件事：writeGateProxy（测试态写锁门禁）+applyReadPathFilter——此处逐字
 *  复刻同链（fixtures 走裸 PrismaClient，被测服务面必须与生产/测试同门禁）。 */
function scratchClientOf(url: string): PrismaService {
  fillWriteGateRegistry();
  const client = new PrismaClient({ datasources: { db: { url } } });
  const gated = writeGateActive() ? writeGateProxy(client) : client;
  return applyReadPathFilter(gated) as unknown as PrismaService;
}

const sha256hex = (b: Buffer) => createHash('sha256').update(b).digest('hex');
/** 服务日志收集器（noop 语义 + error 留痕——C9 落 ABORTED 时把服务侧原始 message 带进断言）。 */
function makeRecordingLogger(): { logger: Logger; errors: string[] } {
  const errors: string[] = [];
  const logger = {
    log: () => {}, warn: () => {}, debug: () => {}, verbose: () => {}, fatal: () => {},
    error: (m: unknown) => { errors.push(String(m)); },
  } as unknown as Logger;
  return { logger, errors };
}

/** 节点构造（toReadModel 读面形态——与 T12 夹具同款）。 */
function nodeMap(tag: string): Y.Map<unknown> {
  const node = new Y.Map();
  const data = new Y.Map();
  data.set('model', tag);
  node.set('type', 'textInput');
  node.set('data', data);
  return node;
}

function makeState(tag: string): Buffer {
  const doc = createCanvasDoc();
  try {
    doc.getMap('nodes').set('n0', nodeMap(tag));
    return Buffer.from(Y.encodeStateAsUpdate(doc));
  } finally { doc.destroy(); }
}

/** 一帧增量（在给定基态上追加一个节点——合法 Y update 字节）。 */
function makeUpdate(base: Buffer, nodeId: string, tag: string): Buffer {
  const doc = createCanvasDoc();
  try {
    Y.applyUpdate(doc, new Uint8Array(base));
    doc.getMap('nodes').set(nodeId, nodeMap(tag));
    return Buffer.from(Y.encodeStateAsUpdate(doc));
  } finally { doc.destroy(); }
}

describe('Y6 T20 PG 备份恢复演练（用例 28——dump→scratch→restore→C9→drop；真 PG，零 skip）', () => {
  it('六表族+FK 祖先+闸行的 dump 恢复到 scratch：表集/行数/世代纪律/SystemHistory 单行 + 负控 + scratch 上 C9 跑到 COMPLETED + DROP', async () => {
    const pgDump = resolvePgBinary('pg_dump');       // 缺工具=此处抛（点名 PG_BIN_DIR）
    const pgRestore = resolvePgBinary('pg_restore');
    const sourceUrl = sourceDatabaseUrl();

    const prisma = new PrismaClient();
    const admin = new Client({ connectionString: sourceUrl });   // 源库维护连接（CREATE/DROP DATABASE + 源侧对拍）
    let scratchClient: Client | null = null;
    let scratchPrisma: PrismaService | null = null;
    const workDir = join(tmpdir(), `y6-t20-${randomUUID()}`);
    const schemaDump = join(workDir, 'schema.dump');
    const dataDump = join(workDir, 'data.dump');
    const scratchName = `flowweb_y6_drill_${Date.now()}_${randomUUID().slice(0, 8)}`;
    const scratchUrl = deriveScratchUrl(sourceUrl, scratchName);
    let sentinelHash: string | null = null;
    let scratchCreated = false;

    try {
      // ── fixture：真项目 + 头行 + 两代快照 + 增量行 + 侧表 + 历史维护行（dump 非平凡）──
      await cleanupProjectFixture(prisma, PID).catch(() => {});
      await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
      await prisma.docAuditEvent.deleteMany({ where: { projectId: PID } });
      await ensureProjectFixture(prisma, PID, 'y6-t20-drill');
      // 个人创建者归一 PROJECT_OWNER（CanvasProject.userId——无需 TeamMember 行）
      await prisma.canvasProject.update({ where: { id: PID }, data: { userId: FIXTURE_USER } });

      const s1 = makeState('g1-rev0');
      const s2a = makeState('g2-rev0');
      const s2b = makeState('g2-rev1');
      const seedSnapshot = async (generation: number, rev: bigint, stateSeq: bigint, state: Buffer): Promise<void> => {
        await prisma.canvasDocSnapshot.create({ data: {
          projectId: PID, generation, snapshotRev: rev, stateSeq, state,
          stateHash: sha256hex(state), vacuumEpoch: 0, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
        } });
      };
      await seedSnapshot(GEN - 1, 0n, 0n, s1);        // 旧代行（剪枝保留面）
      await seedSnapshot(GEN, 0n, 0n, s2a);
      await seedSnapshot(GEN, REV, 2n, s2b);          // 恢复点
      await prisma.canvasDoc.create({ data: {
        projectId: PID, generation: GEN, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
        vacuumEpoch: 1, currentSnapshotRev: REV, walCheckpointSeq: PG_SEQ, pgSeq: PG_SEQ,
      } });
      const u1 = makeUpdate(s2a, 'u1', 'u1');
      const u2 = makeUpdate(s2a, 'u2', 'u2');
      const u3 = makeUpdate(s2b, 'u3', 'u3');
      for (const [seq, update] of [[1n, u1], [2n, u2], [3n, u3]] as const) {
        await prisma.canvasDocUpdate.create({ data: {
          projectId: PID, generation: GEN, seq, firstWalSeq: seq, frameCount: 1,
          updateHash: sha256hex(update), update,
        } });
      }
      await prisma.canvasDocCoalesced.create({ data: {
        projectId: PID, generation: GEN, seq: 2n, updateHash: sha256hex(u2), sourceSeq: 1n, reason: 't30b-coalesced',
      } });
      await prisma.maintenanceOperation.create({ data: {
        maintenanceId: `mt-t20-${randomUUID()}`, projectId: PID, stage: 'COMPLETED', status: 'COMPLETED',
        attempt: 1, sourceGeneration: GEN - 1, targetGeneration: GEN, schemaVersion: CANVAS_DOC_SCHEMA_VERSION,
        cutoffPgSeq: 0n, idempotencyKey: `t20-${randomUUID()}`,
      } });
      // 负控标记：DocAuditEvent 不在 data dump 面（源侧有行、scratch 侧须 0 行）
      const markerAuditId = `t20-audit-${randomUUID()}`;
      await prisma.docAuditEvent.create({ data: {
        id: markerAuditId, projectId: PID, kind: 'maintenance', userId: FIXTURE_USER, requestId: 't20-not-in-dump', payload: {},
      } });

      // ── ① 源侧行数快照（dump 前真值——scratch 对拍基准）──
      await admin.connect();
      const countOf = async (client: Client, table: string): Promise<number> => {
        const r = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${table}"`);
        return r.rows[0]!.n;
      };
      const sourceCounts: Record<string, number> = {};
      for (const t of SIX_TABLES) sourceCounts[t] = await countOf(admin, t);
      expect(sourceCounts.CanvasDoc, '布景：源侧有头行（dump 非空）').toBeGreaterThan(0);
      expect(sourceCounts.CanvasDocSnapshot, '布景：源侧有快照行').toBeGreaterThanOrEqual(3);
      expect(sourceCounts.CanvasDocUpdate, '布景：源侧有增量行').toBeGreaterThanOrEqual(3);
      expect(sourceCounts.SystemHistory, '布景：SystemHistory 引导行恰 1').toBe(1);

      // ── ② dump：schema-only 全库 + data-only 最小集（六表族+FK 祖先+C9 闸行）──
      await mkdir(workDir, { recursive: true });
      await execFileP(pgDump, ['-Fc', '--schema-only', '--no-owner', '--no-privileges', '-d', sourceUrl, '-f', schemaDump]);
      const tableArgs = DATA_TABLES.flatMap((t) => ['-t', t]);
      await execFileP(pgDump, ['-Fc', '--data-only', '--no-owner', '--no-privileges', ...tableArgs, '-d', sourceUrl, '-f', dataDump]);

      // 负控（时间点语义）：dump 之后源库新写一行增量——scratch 里必须查不到
      sentinelHash = sha256hex(Buffer.from(`t20-post-dump-${randomUUID()}`));
      await admin.query(
        'INSERT INTO "CanvasDocUpdate" ("projectId", generation, seq, "firstWalSeq", "frameCount", "updateHash", update, "createdAt") '
        + 'VALUES ($1, $2::int, $3::bigint, $4::bigint, 1, $5::char(64), $6, now())',
        [PID, GEN, '99', '99', sentinelHash, Buffer.from([1, 2, 3])],
      );

      // ── ③ scratch 库 + restore（schema→data；跨版本 GUC 单类错误容错，见 pgRestoreTolerant）──
      await admin.query(`CREATE DATABASE "${scratchName}"`);
      scratchCreated = true;
      await pgRestoreTolerant(pgRestore, ['--no-owner', '--no-privileges', '-d', scratchUrl, schemaDump]);
      await pgRestoreTolerant(pgRestore, ['--no-owner', '--no-privileges', '--data-only', '-d', scratchUrl, dataDump]);

      // scratch URL 派生自 new URL（非字符串拼接）——结构自检
      const parsed = new URL(scratchUrl);
      expect(parsed.pathname, 'scratch URL 只改 pathname').toBe(`/${scratchName}`);
      expect(parsed.host).toBe(new URL(sourceUrl).host);
      expect(parsed.username).toBe(new URL(sourceUrl).username);

      scratchClient = new Client({ connectionString: scratchUrl });
      await scratchClient.connect();

      // ── ④ 断言：六表存在 + 行数=源库快照 ──
      const present = await scratchClient.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1::text[])`,
        [SIX_TABLES as unknown as string[]],
      );
      expect(present.rows.map((r) => r.tablename).sort(), '六表族齐').toEqual([...SIX_TABLES].sort());
      for (const t of SIX_TABLES) {
        expect(await countOf(scratchClient, t), `${t} 行数=源库 dump 前真值`).toBe(sourceCounts[t]);
      }
      expect(await countOf(scratchClient, 'SystemHistory'), 'SystemHistory 恰 1 行（全局单行权威）').toBe(1);

      // ── ⑤ 世代纪律（结构不变量；口径见头注）──
      const one = async (sql: string, params: unknown[] = []): Promise<number> => {
        const r = await scratchClient!.query<{ n: number }>(sql, params);
        return r.rows[0]!.n;
      };
      expect(await one(`
        SELECT count(*)::int AS n FROM "CanvasDocSnapshot" s
        JOIN "CanvasDoc" d ON d."projectId" = s."projectId"
        WHERE s."stateSeq" > d."pgSeq"`), '纪律①：快照 stateSeq 不越过 pgSeq（§4.5）').toBe(0);
      expect(await one(`
        SELECT count(*)::int AS n FROM "CanvasDocSnapshot" s
        JOIN "CanvasDoc" d ON d."projectId" = s."projectId"
        WHERE s.generation > d.generation`), '纪律②：不存在未来代快照（RESTORE_POINT_FUTURE 前提）').toBe(0);
      expect(await one(`
        SELECT count(*)::int AS n FROM "CanvasDoc" d
        WHERE d."projectId" = $1 AND NOT EXISTS (
          SELECT 1 FROM "CanvasDocSnapshot" s
          WHERE s."projectId" = d."projectId" AND s.generation = d.generation AND s."snapshotRev" = d."currentSnapshotRev")`,
      [PID]), '纪律③：fixture 指针可解（currentSnapshotRev 在同代有快照行）').toBe(0);
      const fixturePointer = await scratchClient.query<{ generation: number; snapshotRev: string; stateSeq: string; pgSeq: string }>(`
        SELECT d.generation, s."snapshotRev", s."stateSeq", d."pgSeq"
        FROM "CanvasDoc" d JOIN "CanvasDocSnapshot" s
          ON s."projectId" = d."projectId" AND s.generation = d.generation AND s."snapshotRev" = d."currentSnapshotRev"
        WHERE d."projectId" = $1`, [PID]);
      expect(fixturePointer.rows).toEqual([{ generation: GEN, snapshotRev: String(REV), stateSeq: '2', pgSeq: String(PG_SEQ) }]);

      // ── ⑥ 负控：证明上述断言非空转 + data dump 面有界 ──
      // ⑥a 错误指针谓词必须能命中（把指针 +999——若有行命中才说明正控 SQL 有判别力）
      expect(await one(`
        SELECT count(*)::int AS n FROM "CanvasDoc" d
        WHERE d."projectId" = $1 AND NOT EXISTS (
          SELECT 1 FROM "CanvasDocSnapshot" s
          WHERE s."projectId" = d."projectId" AND s.generation = d.generation AND s."snapshotRev" = d."currentSnapshotRev" + 999)`,
      [PID]), '负控⑥a：错位指针谓词必须命中（正控非空转）').toBeGreaterThan(0);
      // ⑥b DocAuditEvent 源侧有行、scratch 侧 0 行（data dump 未含该表——面有界）
      expect(await one(`SELECT count(*)::int AS n FROM "DocAuditEvent"`), '负控⑥b：未入 dump 的表数据不得出现在 scratch').toBe(0);
      const markerInSource = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM "DocAuditEvent" WHERE id = $1`, [markerAuditId]);
      expect(markerInSource.rows[0]!.n, '负控⑥b 前提：源侧确有该未入 dump 的审计行').toBe(1);
      // ⑥c dump 后新写的增量行（sentinel）不在 scratch（时间点语义）
      expect(await one(`SELECT count(*)::int AS n FROM "CanvasDocUpdate" WHERE "updateHash" = $1`, [sentinelHash]), '负控⑥c：dump 后新写行不在备份').toBe(0);

      // ── ⑦ scratch 库上真跑一次 C9（恢复控制器+维护状态机+真 DR 缝）──
      scratchPrisma = scratchClientOf(scratchUrl);
      const repo = new CanvasDocUpdateRepository(scratchPrisma);
      const registry = new CollabDocRegistryService(repo as never, {} as never);
      const { logger: drillLogger, errors: drillErrors } = makeRecordingLogger();
      const service = new CollabMaintenanceService(scratchPrisma, repo);
      const host: CollabMaintenanceHost = {
        logger: drillLogger,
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
      const perm = new ProjectPermissionService(scratchPrisma);
      const ctl = new CollabRestoreController(perm, scratchPrisma, service);

      const req = {
        user: { id: FIXTURE_USER },
        headers: { 'x-idempotency-key': `t20-restore-${randomUUID()}` },
      } as unknown as Request;
      const posted = await ctl.restore(PID, req, { generation: GEN, snapshotRev: String(REV), confirmGeneration: GEN });
      expect(posted).toEqual({ ok: true, maintenanceId: expect.any(String), stage: 'REQUESTED' });

      const deadline = Date.now() + 60_000;
      let stage = 'REQUESTED';
      let opError: string | null = null;
      for (;;) {
        const row = await scratchPrisma.maintenanceOperation.findUnique({
          where: { maintenanceId: posted.maintenanceId }, select: { stage: true, error: true },
        });
        stage = row?.stage ?? 'MISSING';
        opError = row?.error ?? null;
        if (['COMPLETED', 'ABORTED', 'FAILED'].includes(stage)) break;
        if (Date.now() > deadline) throw new Error(`C9 未达终态（last=${stage} error=${String(opError)}）`);
        await new Promise((r) => setTimeout(r, 50));
      }
      // ABORTED 档的 reason 落在审计 payload（run() 外层 catch 只写 stage/status，原始 message 只进
      // logger.error——drillErrors 收集它）——失败面带上供分诊
      let abortDetail = '';
      if (stage !== 'COMPLETED') {
        const audits = await scratchPrisma.docAuditEvent.findMany({
          where: { requestId: posted.maintenanceId },
          orderBy: { createdAt: 'desc' }, take: 3, select: { payload: true },
        });
        abortDetail = ` audits=${JSON.stringify(audits.map((a) => a.payload))} serviceErrors=${JSON.stringify(drillErrors)}`;
      }
      expect(stage, `C9 终态（error=${String(opError)}${abortDetail}）`).toBe('COMPLETED');

      const head = await scratchPrisma.canvasDoc.findUniqueOrThrow({ where: { projectId: PID } });
      expect(head.generation, '换代：generation=GEN+1').toBe(GEN + 1);
      expect(head.maintenanceId, 'COMPLETED 清闸').toBeNull();
      expect(head.currentSnapshotRev, '指针复位到新代 rev0').toBe(0n);
      expect(await scratchPrisma.canvasDocUpdate.count({ where: { projectId: PID } }), '旧增量行清空').toBe(0);
      const newSnap = await scratchPrisma.canvasDocSnapshot.findUnique({
        where: { projectId_generation_snapshotRev: { projectId: PID, generation: GEN + 1, snapshotRev: 0n } },
      });
      expect(newSnap, '新代 rev0 快照落盘').not.toBeNull();
      expect(newSnap!.stateSeq, '新快照基线=旧代最大 seq（跨代连续 seq 纪律）').toBe(PG_SEQ);
      const op = await scratchPrisma.maintenanceOperation.findUniqueOrThrow({ where: { maintenanceId: posted.maintenanceId } });
      expect(op.stage).toBe('COMPLETED');
      expect(op.restoreGeneration).toBe(GEN);
      expect(op.restoreSnapshotRev).toBe(REV);
      expect(String(op.restoreTargetHash ?? '').trim(), 'VERIFYING 基准非空').toMatch(/^[0-9a-f]{64}$/);
      const restoredDoc = createCanvasDoc();
      try {
        Y.applyUpdate(restoredDoc, new Uint8Array(newSnap!.state));
        expect(restoredDoc.getMap('nodes').get('n0'), '恢复内容=rev1 快照可见态').toBeTruthy();
      } finally { restoredDoc.destroy(); }
    } finally {
      // ── ⑧ 无论成败：先断 scratch 连接，再 DROP DATABASE；清理源侧 fixture/负控行与临时文件 ──
      await scratchClient?.end().catch(() => {});
      await scratchPrisma?.$disconnect().catch(() => {});
      if (admin && scratchCreated) {
        await admin.query(`DROP DATABASE IF EXISTS "${scratchName}" WITH (FORCE)`).catch(() => {});
      }
      await admin.end().catch(() => {});
      if (sentinelHash) {
        await prisma.$executeRawUnsafe(
          'DELETE FROM "CanvasDocUpdate" WHERE "projectId" = $1 AND "updateHash" = $2::char(64)', PID, sentinelHash,
        ).catch(() => {});
      }
      await prisma.docAuditEvent.deleteMany({ where: { projectId: PID } }).catch(() => {});
      await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } }).catch(() => {});
      await cleanupProjectFixture(prisma, PID).catch(() => {});
      await prisma.$disconnect().catch(() => {});
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 180_000);
});
