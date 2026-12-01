import { Module } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { PrismaService } from '../../prisma/prisma.service';
import { blankToDefault, settleExecFile } from './ops/exec-file';
import { OpsController } from './ops/ops.controller';
import { readTail, OpsService } from './ops/ops.service';
import { NodeTypeService } from './node-type/node-type.service';
import { NodeTypeController } from './node-type/node-type.controller';
import { ModelService } from './model/model.service';
import { ModelController } from './model/model.controller';
import { PricingService } from './pricing/pricing.service';
import { PricingController } from './pricing/pricing.controller';
import { PricingCoverageController } from './pricing/pricing-coverage.controller';
import { PublicService } from './public/public.service';
import { PublicController } from './public/public.controller';
import { SettingsService } from './settings/settings.service';
import { SettingsController } from './settings/settings.controller';
import { ExecutionCoreModule } from '../execution/execution-core.module';   // Y0c T25：模块拆分改道（Core 导出面）
import { TeamModule } from '../team/team.module';
import { AdminIntentService } from './intent/intent.service';
import { AdminIntentController } from './intent/intent.controller';
import { CollabOpsUnfreezeController } from './collab/collab-ops-unfreeze.controller';   // C2-3：canary freeze 解冻 ack 端点（AuditLog 在 collab-ops-gate.service 同事务）
import { AdminErasureController } from './erasure/erasure.controller';   // C4-c1：erasure 运维读面（admin 可见 DELETING/FAILED——includeDeleted 接线）+FAILED re-drive 端点
import { AuditService } from '../../common/audit/audit.service';

// Y0b-1：PricingResolverService 定价单源经 ExecutionModule（T25 拆分后=ExecutionCoreModule）exports
// 注入（PricingService/PublicService——传递闭包=Collab/Team/MediaProcess，无反向依赖 AdminModule，无环）
// Y0b-1 force-void：GenerationIntentService 经同 exports 注入；TeamCreditService 经
// TeamModule 注入（TeamModule 传递闭包=Recharge，无反向依赖 AdminModule，无环）；AuditService 直注册（team/subscription 同款先例）
@Module({
  imports: [ExecutionCoreModule, TeamModule],
  controllers: [NodeTypeController, ModelController, PricingController, PricingCoverageController, PublicController, SettingsController, AdminIntentController, CollabOpsUnfreezeController, AdminErasureController, OpsController],
  providers: [
    NodeTypeService, ModelService, PricingService, PublicService, SettingsService, AdminIntentService, AuditService,
    // admin 运维控制台：PrismaService 由 @Global PrismaModule 提供（AppModule 已导入），无需在 imports 再加。
    {
      provide: OpsService,
      inject: [PrismaService],
      useFactory: (prisma: PrismaService) => new OpsService({
        prisma,
        root: blankToDefault(process.env.FLOWWEB_ROOT, path.resolve(__dirname, '../../../../..')),   // admin.module.ts 自身：五层到仓根（src/modules/admin）
        backupDir: blankToDefault(process.env.COLLAB_HEALTH_BACKUP_DIR, '/home/ubuntu/backups'),
        now: () => Date.now(),
        execFileFn: (cmd, args) => new Promise((resolve, reject) => {
          execFile(cmd, args, {
            encoding: 'utf8',
            timeout: 5_000,
            maxBuffer: 1_048_576,
            env: {
              ...process.env,   // HOME 等必须保留：psql 读 ~/.pgpass 依赖 HOME
              PGHOST: blankToDefault(process.env.PGHOST, '127.0.0.1'),
              PGPORT: blankToDefault(process.env.PGPORT, '5432'),
              PGDATABASE: blankToDefault(process.env.PGDATABASE, 'flowweb'),
              PGUSER: blankToDefault(process.env.PGUSER, 'flowweb_backup'),
            },
          }, (err, stdout) => {
            settleExecFile(err, stdout ?? '').then(resolve, reject);   // 非零退出也走 err：settle 按 status 交回
          });
        }),
        readFileFn: readTail,   // 带 tailBytes=尾读；不带=整读（1 MiB 上限）
        readdirFn: (p) => readdirSync(p, { withFileTypes: true }).map((d) => ({ name: d.name, isDirectory: () => d.isDirectory(), mtimeMs: statSync(path.join(p, d.name)).mtimeMs })),
        realpathFn: (p) => realpathSync(p),
        statFn: (p) => { const s = statSync(p); return { mtimeMs: s.mtimeMs, size: s.size }; },
      }),
    },
  ],
})
export class AdminModule {}
