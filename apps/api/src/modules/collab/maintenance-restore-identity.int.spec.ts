// apps/api/src/modules/collab/maintenance-restore-identity.int.spec.ts
// Y6 T2（spec §3.3.3「恢复身份落维护行」/plan Task 2）：唯一迁移面
// ——MaintenanceOperation 六列（kind + 四坐标 + restoreTargetHash）+ 四条 raw CHECK 的真 PG 行为钉。
// 七档：
//  ① kind='maintenance' 全坐标 null → 成功（默认档不提恢复坐标）
//  ② kind='restore' 三坐标齐、restoreConfirmGeneration 缺 → CHECK 拒（coords 约束「四者同真」）
//  ③ kind='restore' 四坐标齐 → 成功（restoreSnapshotRev/restoreStateSeq 走 BigInt 读写）
//  ④ kind='maintenance' 但 restoreTargetHash 非空 → CHECK 拒（target_hash 约束）
//  ⑤ kind='bogus' → CHECK 拒（kind 域）
//  ⑥ kind='restore' 四坐标齐但 restoreConfirmGeneration=-1 → CHECK 拒（confirm 非负）
//  ⑦ kind 未写 → DB 默认 'maintenance'
// 红态=迁移前 Prisma client 无六字段（create data 编译级红——c3a-schema.int.spec C2-1 先例）；
// 无 DATABASE_URL（CI 未起库）自动 skip。MaintenanceOperation 无 FK（schema 模型注释「无 FK 无
// @@unique」+ DocAuditEvent 纯列先例）——不建 project fixture，按 projectId 前缀自行清理。
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';

const hasDb = !!process.env.DATABASE_URL;
const maybe = hasDb ? describe : describe.skip;

const PID = 'y6-t2-restore-identity';
const prisma = new PrismaClient();

const uid = (suffix: string) => `y6-t2-${suffix}-${randomUUID().slice(0, 8)}`;

/** 必填基线（stage 取终态——不占 maintenance_operation_one_active_idx 的活跃档）。 */
const base = (maintenanceId: string) => ({
  maintenanceId,
  projectId: PID,
  stage: 'COMPLETED' as const,
  status: 'DONE',
  sourceGeneration: 0,
  targetGeneration: 1,
  schemaVersion: 1,
  cutoffPgSeq: 0n,
  idempotencyKey: `idem-${maintenanceId}`,
});

/** CHECK 违例断言：Prisma 对 raw CHECK 冲突的抛出形态不一（P2010/Unknown/……），按错误文本
 *  含 check 或 PG SQLSTATE 23514 判拒（collab-media.int.spec B4 同款口径——不写脆弱错误码断言）。
 *  额外钉约束名（PG 消息 `…违反了检查约束 "<conname>"` 逐字内嵌）——确保拒的是**预期那条** CHECK，
 *  而不是任何别的约束/形态的错。 */
const expectCheckRejected = async (p: Promise<unknown>, conname: string) => {
  const err = await p.then(() => null, (e: unknown) => e as Error);
  expect(err, `应被 ${conname} 拒（实际未抛错）`).not.toBeNull();
  expect(String(err!.message)).toMatch(/check|23514/i);
  expect(String(err!.message)).toContain(conname);
};

maybe('Y6 T2：MaintenanceOperation 恢复身份六列 + 四条 CHECK（真 PG）', () => {
  beforeAll(async () => {
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
  });

  afterAll(async () => {
    await prisma.maintenanceOperation.deleteMany({ where: { projectId: PID } });
    await prisma.$disconnect();
  });

  it('① kind=maintenance 且全坐标 null → 成功；读回六列形态（坐标全 null）', async () => {
    const maintenanceId = uid('m');
    const row = await prisma.maintenanceOperation.create({ data: { ...base(maintenanceId), kind: 'maintenance' } });
    expect(row.kind).toBe('maintenance');
    expect(row.restoreGeneration).toBeNull();
    expect(row.restoreSnapshotRev).toBeNull();
    expect(row.restoreStateSeq).toBeNull();
    expect(row.restoreConfirmGeneration).toBeNull();
    expect(row.restoreTargetHash).toBeNull();
  });

  it('② kind=restore 三坐标齐、restoreConfirmGeneration 缺 → CHECK 拒（coords 约束）', async () => {
    const maintenanceId = uid('r-missing-confirm');
    await expectCheckRejected(prisma.maintenanceOperation.create({
      data: {
        ...base(maintenanceId),
        kind: 'restore',
        restoreGeneration: 3,
        restoreSnapshotRev: 100n,
        restoreStateSeq: 42n,
      },
    }), 'maintenance_operation_restore_coords_check');
    expect(await prisma.maintenanceOperation.findUnique({ where: { maintenanceId } })).toBeNull();
  });

  it('③ kind=restore 四坐标齐 → 成功（BigInt 列 toBe(n) 直比）', async () => {
    const maintenanceId = uid('r-ok');
    const row = await prisma.maintenanceOperation.create({
      data: {
        ...base(maintenanceId),
        kind: 'restore',
        restoreGeneration: 3,
        restoreSnapshotRev: 100n,
        restoreStateSeq: 42n,
        restoreConfirmGeneration: 5,
      },
    });
    expect(row.kind).toBe('restore');
    expect(row.restoreGeneration).toBe(3);
    expect(row.restoreSnapshotRev).toBe(100n);
    expect(row.restoreStateSeq).toBe(42n);
    expect(row.restoreConfirmGeneration).toBe(5);
    expect(row.restoreTargetHash).toBeNull(); // REBUILDING 末才写——create 两处都不写
  });

  it('④ kind=maintenance 但 restoreTargetHash 非空 → CHECK 拒（target_hash 约束）', async () => {
    const maintenanceId = uid('m-hash');
    await expectCheckRejected(prisma.maintenanceOperation.create({
      data: { ...base(maintenanceId), kind: 'maintenance', restoreTargetHash: 'a'.repeat(64) },
    }), 'maintenance_operation_restore_target_hash_check');
    expect(await prisma.maintenanceOperation.findUnique({ where: { maintenanceId } })).toBeNull();
  });

  it('⑤ kind=bogus → CHECK 拒（kind 域只认 maintenance|restore）', async () => {
    const maintenanceId = uid('bogus');
    await expectCheckRejected(prisma.maintenanceOperation.create({
      data: { ...base(maintenanceId), kind: 'bogus' },
    }), 'maintenance_operation_kind_check');
    expect(await prisma.maintenanceOperation.findUnique({ where: { maintenanceId } })).toBeNull();
  });

  it('⑥ kind=restore 四坐标齐但 restoreConfirmGeneration=-1 → CHECK 拒（非负域）', async () => {
    const maintenanceId = uid('r-negative');
    await expectCheckRejected(prisma.maintenanceOperation.create({
      data: {
        ...base(maintenanceId),
        kind: 'restore',
        restoreGeneration: 3,
        restoreSnapshotRev: 100n,
        restoreStateSeq: 42n,
        restoreConfirmGeneration: -1,
      },
    }), 'maintenance_operation_restore_confirm_positive_check');
    expect(await prisma.maintenanceOperation.findUnique({ where: { maintenanceId } })).toBeNull();
  });

  it('⑦ kind 未写 → DB 默认 maintenance（raw INSERT 省 kind + information_schema 默认值双证）', async () => {
    // Prisma create 会回显 schema 默认值到 INSERT（客户端行为），**证不了 DB 默认**。故：
    // ① raw INSERT 显式省掉 kind 列（绕过 client 缺省补齐——走 DB DEFAULT）；
    // ② 另查 information_schema 钉默认表达式本身。两者合取才是 DB 默认的实证。
    const maintenanceId = uid('default');
    await prisma.$executeRaw`
      INSERT INTO "MaintenanceOperation"
        ("maintenanceId", "projectId", "stage", "status", "sourceGeneration", "targetGeneration",
         "schemaVersion", "cutoffPgSeq", "idempotencyKey", "updatedAt")
      VALUES (${maintenanceId}::text, ${PID}::text, 'COMPLETED'::"MaintenanceStage", 'DONE'::text,
              0::int, 1::int, 1::int, 0::bigint, ${`idem-${maintenanceId}`}::text, now())`;
    const row = await prisma.maintenanceOperation.findUniqueOrThrow({ where: { maintenanceId } });
    expect(row.kind).toBe('maintenance'); // raw 省列 → 只可能是 DB DEFAULT 填的

    const def = await prisma.$queryRaw<{ column_default: string | null }[]>`
      SELECT column_default FROM information_schema.columns
      WHERE table_name = 'MaintenanceOperation' AND column_name = 'kind'`;
    expect(def).toEqual([{ column_default: "'maintenance'::text" }]);
  });
});
