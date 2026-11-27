// apps/api/src/modules/collab/collab-restore.controller.ts
// Y6 T12（spec §3.3.9 / §3.3.7 / §3.3.1——用例 23/36/46）：用户面恢复端点五枚（收口 3 + A6）。
//   POST /api/collab/doc/:projectId/restore          请求（x-idempotency-key 必填 8-128）→ REQUESTED+后台 run
//   GET  /api/collab/doc/:projectId/restore-points   只读目录（§3.3.7——剪枝后仍在的坐标，不分页）
//   GET  /api/collab/doc/:projectId/restore/status   最新一次 kind='restore' 操作
//   POST /api/collab/doc/:projectId/restore/abort    取消（SWITCHING 前——解冻+清闸）
//   POST /api/collab/doc/:projectId/restore/resume   已换代 FAILED 重跑 VERIFYING（A6）
//
// **类级不挂 CollabAdminAuthGuard**（spec §3.3.9 明说）：该守卫在 dev 无 token 时 fail-open，而生产
// 项目所有者拿不到 COLLAB_ADMIN_TOKEN——恢复入口会把自己项目的所有者锁死。鉴权=项目维
// `perm.resolve` OWNER/ADMIN（与 collab-recovery-accept.controller.ts:25-31 逐字同套；个人创建者与
// 团队 OWNER 均归一为 PROJECT_OWNER——不分个人/团队两套入口）。
//
// 语义边界：控制器=薄路由（不写状态机）。代际/快照/冻结全部经 CollabMaintenanceService 单点入口；
// `restore-points` 只读 CanvasDocSnapshot 目录（事务外预读不作判据——真值一律取 request 事务内
// PK 点读，spec §3.3.1）。
//
// snapshotRev 字符串校验归属（T6 移交）：API 层 `snapshotRev: string` 在**进 service 前**做三档校验——
// 形态（`^(0|[1-9]\d*)$`，禁 `+1`/`01`/`1.5`/`-1`/空串）、int8 上界（`<= 2n**63n - 1n`；超界会让 PG
// 抛 out-of-range → 500 而非 400）、`generation`/`confirmGeneration` 非负安全整数。不合规统一
// `400 { code: 'RESTORE_POINT_INVALID' }`（service 入口同码兜底——单一词表）。
import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpException, Inject, Param, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { PrismaService } from '../../prisma/prisma.service';
import { ProjectPermissionService } from '../team/project-permission.service';
import { CollabMaintenanceService } from './collab-maintenance.service';

/** snapshotRev 形态（纯十进制非负整数——禁符号位/前导零/小数点/空串）。 */
const SNAPSHOT_REV_PATTERN = /^(0|[1-9]\d*)$/;
/** int8 上界（`2^63 - 1`）——再大的 BigInt 合法但 PG 列 out-of-range（22003 → 500）。 */
const INT8_MAX = 2n ** 63n - 1n;

/** request() outcome 的 HTTP 状态（语义分档——spec §3.3.1 表 + 现行维护控制器 404/409 分档）。 */
const REQUEST_CODE_STATUS: Readonly<Record<string, number>> = {
  RESTORE_POINT_INVALID: 400,
  RESTORE_POINT_FUTURE: 400,
  RESTORE_GENERATION_STALE: 409,
  RESTORE_SNAPSHOT_CORRUPT: 409,
  RESTORE_SCHEMA_MISMATCH: 409,
  IDEMPOTENCY_PAYLOAD_MISMATCH: 409,
  IDEMPOTENCY_KEY_MISMATCH: 409,
  MAINTENANCE_ACTIVE: 409,
  IN_FLIGHT_EXECUTIONS: 409,
  FAILED_RESUME_REQUIRED: 409,
  RESTORE_POINT_UNAVAILABLE: 404,
  CANVAS_DOC_MISSING: 404,
  PROJECT_NOT_FOUND: 404,
};

/** request body（wire 形态：`snapshotRev` 是**字符串**——BigInt 纪律；pgSeqAt 不进 API）。
 *  R0d② 棘轮：`@Body() body: unknown` 收参+运行时形状校验（collab-recovery-import T25 同惯例——
 *  禁 inline/DTO-无-pipe；`unknown` 收参不落棘轮基线）。 */
type RestoreBody = { generation?: unknown; snapshotRev?: unknown; confirmGeneration?: unknown };

@Controller('api/collab/doc/:projectId')
export class CollabRestoreController {
  constructor(
    @Inject(ProjectPermissionService) private readonly perm: ProjectPermissionService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CollabMaintenanceService) private readonly maintenance: CollabMaintenanceService,
  ) {}

  /** 请求恢复（REQUESTED+后台驱动到终态——run 幂等续跑由 stage CAS 承载）。 */
  @Post('restore')
  async restore(
    @Param('projectId') projectId: string,
    @Req() req: Request,
    // R0d② 棘轮：@Body 禁 inline/DTO-无-pipe——unknown 收参+下方运行时形状校验（recovery-import T25 同款）
    @Body() body: unknown,
  ): Promise<{ ok: true; maintenanceId: string; stage: string }> {
    const user = (req as Request & { user?: { id?: string; role?: string } }).user;
    const role = await this.perm.resolve(projectId, user?.id as string);
    if (role !== 'PROJECT_OWNER' && user?.role !== 'ADMIN') throw new ForbiddenException('恢复操作需项目 OWNER 或平台管理员');
    const idempotencyKey = String(req.headers['x-idempotency-key'] ?? '');
    if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
      throw new BadRequestException({ code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'x-idempotency-key 头必填（8-128 字符——恢复 REQUESTED 幂等键）' });
    }
    // ── 请求体三坐标语法校验（T6 移交归属：控制器=字符串→bigint 的唯一解析面）──
    const b = (body ?? {}) as RestoreBody;
    const g = b.generation;
    const revRaw = b.snapshotRev;
    const cg = b.confirmGeneration;
    // 形态+int8 上界（超界若放行会让 PG 抛 out-of-range → 500 而非 400）；BigInt(revRaw) 只在形态过门后求值
    if (
      typeof g !== 'number' || !Number.isSafeInteger(g) || g < 0 ||
      typeof cg !== 'number' || !Number.isSafeInteger(cg) || cg < 0 ||
      typeof revRaw !== 'string' || !SNAPSHOT_REV_PATTERN.test(revRaw) || BigInt(revRaw) > INT8_MAX
    ) {
      throw new BadRequestException({ code: 'RESTORE_POINT_INVALID', message: '恢复坐标非法：{ generation: 非负安全整数, snapshotRev: 十进制非负整数字符串 ≤ int8 上界, confirmGeneration: 非负安全整数 }' });
    }
    const r = await this.maintenance.request({
      projectId, idempotencyKey, requestedBy: user?.id ?? 'restore', source: 'rest', leaseOwner: 'rest',
      restore: { generation: g, snapshotRev: BigInt(revRaw), confirmGeneration: cg },
    });
    if (!r.ok) {
      throw new HttpException({ code: r.code, maintenanceId: r.maintenanceId ?? undefined }, REQUEST_CODE_STATUS[r.code] ?? 409);
    }
    // 后台驱动（同幂等键重放=已在档 op 不二次换代——run 幂等续跑由 stage CAS 承载）
    void this.maintenance.run(r.maintenanceId).catch(() => { /* run 失败=FAILED 持久化（GET status 可观测） */ });
    return { ok: true, maintenanceId: r.maintenanceId, stage: r.stage };
  }

  /** 只读目录（spec §3.3.7 原文 SQL——上限 ≈ ≤20 行，不分页；BigInt 转字符串）。 */
  @Get('restore-points')
  async restorePoints(
    @Param('projectId') projectId: string,
    @Req() req: Request,
  ): Promise<{ points: Array<{ generation: number; snapshotRev: string; stateSeq: string; createdAt: Date; bytes: number }> }> {
    const user = (req as Request & { user?: { id?: string; role?: string } }).user;
    const role = await this.perm.resolve(projectId, user?.id as string);
    if (role !== 'PROJECT_OWNER' && user?.role !== 'ADMIN') throw new ForbiddenException('恢复操作需项目 OWNER 或平台管理员');
    // octet_length(state)=恢复盘占用真值（spec §3.3.7 返回值原文；state 字节本身不出服务端）
    const rows = await this.prisma.$queryRaw<Array<{ generation: number; snapshotRev: bigint; stateSeq: bigint; createdAt: Date; bytes: number }>>`
      SELECT generation, "snapshotRev", "stateSeq", "createdAt", octet_length(state) AS bytes
      FROM "CanvasDocSnapshot" WHERE "projectId" = ${projectId}::text
      ORDER BY generation DESC, "snapshotRev" DESC`;
    return { points: rows.map((r) => ({ generation: r.generation, snapshotRev: String(r.snapshotRev), stateSeq: String(r.stateSeq), createdAt: r.createdAt, bytes: r.bytes })) };
  }

  /** 最新一次恢复操作（**只认 kind='restore'**——并存 maintenance op 不干扰，用例 36 后半）。 */
  @Get('restore/status')
  async restoreStatus(
    @Param('projectId') projectId: string,
    @Req() req: Request,
  ): Promise<{ active: boolean; operation: null | { maintenanceId: string; stage: string; error: string | null; sourceGeneration: number; targetGeneration: number; restoreGeneration: number | null; restoreSnapshotRev: string | null; createdAt: Date; updatedAt: Date } }> {
    const user = (req as Request & { user?: { id?: string; role?: string } }).user;
    const role = await this.perm.resolve(projectId, user?.id as string);
    if (role !== 'PROJECT_OWNER' && user?.role !== 'ADMIN') throw new ForbiddenException('恢复操作需项目 OWNER 或平台管理员');
    const op = await this.prisma.maintenanceOperation.findFirst({ where: { projectId, kind: 'restore' }, orderBy: { createdAt: 'desc' } });
    if (!op) return { active: false, operation: null };
    return {
      active: !['COMPLETED', 'FAILED', 'ABORTED'].includes(op.stage),
      operation: {
        maintenanceId: op.maintenanceId, stage: op.stage, error: op.error,
        sourceGeneration: op.sourceGeneration, targetGeneration: op.targetGeneration,
        restoreGeneration: op.restoreGeneration, restoreSnapshotRev: op.restoreSnapshotRev == null ? null : String(op.restoreSnapshotRev),
        createdAt: op.createdAt, updatedAt: op.updatedAt,
      },
    };
  }

  /** 取消（SWITCHING 前——现有 abort() 已做解冻+清闸；SWITCHING 起=NOT_ABORTABLE 409）。 */
  @Post('restore/abort')
  async restoreAbort(@Param('projectId') projectId: string, @Req() req: Request): Promise<{ ok: true }> {
    const user = (req as Request & { user?: { id?: string; role?: string } }).user;
    const role = await this.perm.resolve(projectId, user?.id as string);
    if (role !== 'PROJECT_OWNER' && user?.role !== 'ADMIN') throw new ForbiddenException('恢复操作需项目 OWNER 或平台管理员');
    const op = await this.prisma.maintenanceOperation.findFirst({ where: { projectId, kind: 'restore' }, orderBy: { createdAt: 'desc' } });
    if (!op) throw new HttpException({ code: 'NOT_FOUND' }, 404);
    const r = await this.maintenance.abort(op.maintenanceId);
    if (!r.ok) throw new HttpException({ code: r.code }, 409);   // NOT_ABORTABLE=SWITCHING 起只许 roll-forward
    return r;
  }

  /** 已换代 FAILED → 拨回 VERIFYING 并 roll-forward（A6）；代数未前进→409 NEW_OPERATION_REQUIRED。 */
  @Post('restore/resume')
  async restoreResume(@Param('projectId') projectId: string, @Req() req: Request): Promise<{ ok: true; maintenanceId: string }> {
    const user = (req as Request & { user?: { id?: string; role?: string } }).user;
    const role = await this.perm.resolve(projectId, user?.id as string);
    if (role !== 'PROJECT_OWNER' && user?.role !== 'ADMIN') throw new ForbiddenException('恢复操作需项目 OWNER 或平台管理员');
    const op = await this.prisma.maintenanceOperation.findFirst({ where: { projectId, kind: 'restore' }, orderBy: { createdAt: 'desc' } });
    if (!op) throw new HttpException({ code: 'NOT_FOUND' }, 404);
    const r = await this.maintenance.resume(op.maintenanceId);
    // resume() 内部判：stage !== 'FAILED'（含「代数未前进」）→ NEW_OPERATION_REQUIRED——非 FAILED 走不到 run()
    if (!r.ok) throw new HttpException({ code: r.code }, r.code === 'NOT_FOUND' ? 404 : 409);
    void this.maintenance.run(op.maintenanceId).catch(() => { /* FAILED 持久化承载失败面 */ });
    return { ok: true, maintenanceId: op.maintenanceId };
  }
}
