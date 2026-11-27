import { Module } from '@nestjs/common';
import { CollabGateway, resolveCollabDebounce } from './collab.gateway';
import { CollabPgBreakerService } from './collab-pg-breaker.service';
import { CollabPersistenceService } from './collab-persistence.service';
import { CollabDocRegistryService } from './collab-doc-registry.service';
import { CollabSessionGuardService } from './collab-session-guard.service';
import { CollabProjectActorService } from './collab-project-actor.service';
import { CollabLifecycleObserverService } from './collab-lifecycle-observer.service';   // Y1c T26：生命周期义务观察器
import { RuntimeFeedService } from './runtime-feed.service';   // Y1c T22（G5）：RuntimeEvent feed 写面+游标读面（C1-1：保留期清理已迁 worker RuntimeFeedRetentionService——api 零 timer）
import { RuntimeFeedController } from './runtime-feed.controller';   // Y1c T22：feed HTTP 游标端点（唯一交付通道）
import { CollabRecoveryImportService } from './collab-recovery-import.service';   // Y1c T25：recovery import 服务面（DraftEnvelope 唯一接受路径）
import { CollabRecoveryImportController } from './collab-recovery-import.controller';   // Y1c T25：POST :projectId/recovery-import（OWNER/EDITOR+8MiB+幂等）
import { LifecycleObligationSweeper } from './lifecycle-obligation.sweeper';   // Y1c T22：义务消费面（FEED_TOMBSTONE/NODE_DELETED——SKIP LOCKED 租约）
import { CollabFrameGateService } from './collab-frame-gate.service';
import { CollabDocumentService } from './collab-document.service';
import { CollabResidencyService } from './collab-residency.service';
import { CollabWritePort, DirectCollabWritePort } from './collab-write.port';
import { AuthorSlotService } from './author-slot.service';   // Y2 B2a：两封闭操作逻辑宿主
import { CanvasDocUpdateRepository } from './canvas-doc-update.repository';
import { CollabSpoolService } from './collab-spool.service';
import { CollabErasureRegistryService } from './collab-erasure-registry.service';
import { CollabLeaseService } from './collab-lease.service';
import { CollabReadyController } from './collab-ready.controller';
import { CollabReadyService } from './collab-ready.service';
import { CollabDocController } from './collab-doc.controller';
import { CollabReadController } from './collab-read.controller';
import { CollabWriteController } from './collab-write.controller';
import { CollabMediaController } from './collab-media.controller';   // Y1a T11：replaceMedia/clearMedia 命令（用户写 fileId 必经命令——PG NodeArtifact CAS）
import { CollabBindingController } from './collab-binding.controller';   // T25b 四读径③：BindMedia typed 命令（C3a-7：CloneBinding 删+零 MediaBinding 读写——校验+NodeArtifact/Projection 面）
import { DirectCollabSlotWriteAdapter, COLLAB_SLOT_WRITE_PORT } from './slot-write.port';   // Y2 D3t：BindMedia 槽条件写窄端口（裁决 10 防 DI 环——controller 注入端口）
import { CollabMediaRefsReadAdapter, MEDIA_REFS_READ_PORT } from './media-refs-read.port';   // C3a-7：BindMedia doc 源节点兜底窄端口（CollabDocumentService 适配——controller 注入端口防 DI 环）
import { CollabRecoveryAcceptController } from './collab-recovery-accept.controller';
import { CollabCanvasReadController } from './collab-canvas-read.controller';   // T25b 微批 C-1：用户面画布读（assertEditor 门+标准 envelope）   // T25b B5：server-restored 管理员裁定接受（OWNER/ADMIN 门）
import { CollabMaintenanceService } from './collab-maintenance.service';   // Y1c T27：维护窗口+世代切换状态机（单换代入口——freeze 4413/行级关闸/SWITCHING 事务后 close）
import { BindingRebuildService } from './binding-rebuild.service';   // C3a-6：MediaBinding 全量 rebuild（唯一清 dirty+推 mediaBindingSeq——C3a-8 经 BackfillRunner 队列消费）
import { ProjectionBackfillRunner } from './projection-backfill.runner';   // C3a-8：恢复四路统一入队+全表分页回填（boot/replay/import/vacuum/drift→rebuild；持久 ProjectionBackfillState 行）
import { MediaReferenceService } from './media-reference.service';   // C3b-3：decision snapshot+isMediaReferenced（本卡接线注册——barrier 编排 ④ 消费）
import { DeletionBarrierService } from './deletion-barrier.service';   // C3b-4a：持久 fence+admission 编排（seal registry/六步序）
import { DeletionBarrierPort, DirectDeletionBarrierPort } from './deletion-barrier.port';   // C3b-4a：跨进程端口面（Direct=api 进程 GC 形态；Http=worker erasure 形态——消费接线归 C3b-5）
import { CollabMaintenanceController } from './collab-maintenance.controller';   // Y1c T27：REST 控制面（admin guard+幂等键）
import { CollabRestoreController } from './collab-restore.controller';   // Y6 T12：用户面恢复五端点（perm.resolve OWNER/ADMIN——不挂 admin guard）
import { CollabShrinkService } from './collab-shrink.service';
import { CollabCompactPoller } from './collab-compact.poller';   // Y1c T12：dev role=all compact 轮询面装配（硬输入 #4）
import { CollabReplayCanaryPoller, CANARY_SERVING_PROBE, CANARY_MAINTENANCE_PROBE } from './collab-replay-canary.poller';   // C2-2a：canary 捕获 poller（api 进程——withFrozenPrefix 活 doc 载体）
import { TelemetryController } from './telemetry.controller';
import { TelemetryService } from './telemetry.service';
import { AuditService } from '../../common/audit/audit.service';
import { REDIS_CLIENT, createManagedRedis } from '../../common/redis/managed-redis';
import { normalizeCollabRole } from '../../config/env';   // C2-2b（Minor#2+Important#1）：canary poller 装配门 role 归一单源（空串/非法回落 api）
import { resolveCollabPort } from '../../config/collab-port';   // TD-32/C2 T16：端口解析单源
import { SessionService } from '../../auth/session.service';
import { TeamModule } from '../team/team.module';
import { CanvasModule } from '../canvas/canvas.module';   // Y0b-4 T9：CanvasService（export-fresh 副本创建）——单向依赖无环
import { WorkerPresenceModule } from '../worker-presence/worker-presence.module';   // Y0c T29-II（Z130②）：CollabReadyService workers 维度供数
import { ArtifactCoreModule } from '../artifact-core/artifact-core.module';   // Y1a T11：CollabMediaController 消费 NodeArtifactService（CAS——C3a-7：bindInTx 退役，MediaRegistrationService 不再入命令面）

@Module({
  imports: [TeamModule, CanvasModule, WorkerPresenceModule, ArtifactCoreModule],
  controllers: [CollabReadyController, CollabDocController, CollabReadController, CollabWriteController, TelemetryController, CollabMediaController, RuntimeFeedController, CollabRecoveryImportController, CollabBindingController, CollabRecoveryAcceptController, CollabCanvasReadController, CollabMaintenanceController, CollabRestoreController],   // Y6 T12：恢复控制器五端点（用户面 perm.resolve——类级不挂 CollabAdminAuthGuard〔dev fail-open+生产 OWNER 无停机令牌〕）   // Y1c T27：维护控制面（admin guard+幂等键）   // T25b 微批 C-1：用户面画布读端点（B 场景裁定 current 侧真值——worker 通道不动）   // T25b B5：server-restored 管理员接受面   // T25b 四读径③：复制/粘贴 typed BindMedia 命令端点（C3a-7：CloneBinding 删）   // Y1c T25：recovery import 端点   // Y1c T22：runtime-feed 游标端点（GET snapshot/events——HTTP 唯一交付）   // Y0a-3 T7（Z14）：providers 不注册路由——HTTP 面必须 controllers；Y0b-4 T8：shrink 端点；Y0b-5 T1：遥测端点；Y0c T26：worker 读端点（偏离 29）/T27：worker 写端点；Y1a T11：媒体命令端点
  providers: [
    // T34（Z45③）：三 token useValue→useFactory——useValue 实参在模块加载期求值（dotenv→validateEnv
    // 写回之前=Z79 违规面），useFactory 在 DI 解析期（NestFactory.create，恒在 main.ts validateEnv 后）
    // 求值⇒写回等价成立（resolveCollabDebounce 的 NODE_ENV/COLLAB_DEBOUNCE 读随之自然惰性化；
    // 同文件 REDIS_CLIENT useFactory :48 先例同款形态）
    { provide: 'COLLAB_PORT', useFactory: () => resolveCollabPort(process.env.COLLAB_PORT, 3001) },   // TD-32/C2 T16：解析单源（'0'=ephemeral 保留；blank 回退；非法 fail-fast）
    { provide: 'COLLAB_DEBOUNCE', useFactory: () => resolveCollabDebounce() },   // 批3-4：dev 1000/prod 2000（env COLLAB_DEBOUNCE 可调；原 5000）
    { provide: 'COLLAB_TIMEOUT', useFactory: () => Number(process.env.COLLAB_TIMEOUT) || 30_000 },   // 批3-4：握手超时+检查周期双语义
    SessionService,   // 批3-3：gateway authenticate 走 touchWithReason（PrismaModule 全局可见）
    CollabGateway,
    CollabDocumentService,
    CollabResidencyService,   // Y0c T15（A2）：常驻会话单例——会话表/withSession 读写二分/releaseSessionFor 原语（Z59/Z109/Z111/Z113）
    AuthorSlotService,   // Y2 B2a：两封闭操作逻辑宿主（read/release-author-slot 端点+Direct 端口委托）
    DirectCollabWritePort,   // Y0c T13b：写端口 Direct 形态（api 进程内直调 CollabDocumentService）
    { provide: CollabWritePort, useExisting: DirectCollabWritePort },   // Y0c T13b：端口令牌→Direct 形态（T24 补 Http 形态）
    CanvasDocUpdateRepository,
    CollabErasureRegistryService,   // TD-33/C1b T9：擦除意识 DB 权威（blocked/purgeable 两集合；gateway/spool 共用单例）
    {
      // TD-33/C1b T10：spool 擦除写屏障单点接线（缺失守卫=ERASURE_GUARD_MISSING 拒写——防 DI 漏接 fail-open）
      provide: CollabSpoolService,
      useFactory: (registry: CollabErasureRegistryService) => {
        const spool = new CollabSpoolService();
        spool.setErasureSource(registry);   // guard 同对象自动接（写屏障+boot 链/定时器共用端口）
        return spool;
      },
      inject: [CollabErasureRegistryService],
    },
    CollabLeaseService,   // Y0a-3 T5：PG 租约（gateway 构造参数 4——必填）
    CollabPgBreakerService,   // Y0b-5 T16：PG 熔断器（准入+store 短路——单例供 gateway/ready 同读）
    CollabPersistenceService,   // Y0c T40（B1）：Persistence 域 service（store/spool/drain/pending 单一所有者——gateway 尾参 @Optional 注入+bindHost 后置绑定；单例=与 gateway 自建路径同一 pgBreaker/repo/spool 实例面）
    CollabDocRegistryService,   // Y0c T41（W3a/B2）：DocRegistry 域 service（doc 生命周期账目单一所有者——truth/冻结族/真空代际/doc-status/stuck 账目/residency 释放入口〔RC1=B 组合持有〕；gateway 尾参 @Optional 注入+bindHost 后置绑定，B1 同款；单例=与 gateway 自建路径同一 repo/persistence/pgBreaker 实例面，quota 四值构造期 env 解析单点在 DR）
    CollabSessionGuardService,
    CollabProjectActorService,   // Y1c T9（偏离 38③）：spool-first 写管线核心（gateway 尾参 @Optional 注入+bindHost 后置绑定；单例=与 gateway 自建路径同一 spool/repo 实例面）
    CollabLifecycleObserverService,   // Y1c T26：生命周期义务观察器（帧↔义务同事务+genesis 播种+DeliveryFence 权威——actor 尾参注入）
    RuntimeFeedService,   // Y1c T22（G5）：RuntimeEvent 写入（feedSeq upsert 行锁）+游标/快照读面（C1-1：保留期 worker 已迁出——CollabDocumentService writeExecStatus/deliverArtifact 消费）
    CollabRecoveryImportService,   // Y1c T25：DraftEnvelope 恢复导入（候选 doc 全量校验+origin=import——唯一 clone 场所）
    LifecycleObligationSweeper,   // Y1c T22：义务队列消费（FEED_TOMBSTONE→node.deleted 事件投递+NODE_DELETED 三清扫——#11 SKIP LOCKED 租约）
    CollabFrameGateService,   // Y1c T9（偏离 38①③）：guardSyncFrame 收编重写（DI 注入=gateway 尾参同款；gate 消费 DR/actor 直引）   // Y0c T41（W3b/B2）：SessionGuard 域 service（连接鉴权/限流/awareness 判定单一所有者——限流四桶/认证防线三层/连接寿命标识台账/awareness 归属双索引/writeFreeze 冻结层单源/heap 采样闸〔RC3〕/sweep 复验；gateway 尾参 @Optional 注入+bindHost 后置绑定，B1/W3a 同款；SG→DR 构造直引〔RC4 connected/RC2 老化清理〕，DR→SG 能力经 DR host 缝 gateway 侧转发 sg.*〔DR 文件两波零改动〕；单例=与 gateway 自建路径同一 sessionSvc/perm/pgBreaker/persistence/docRegistry 实例面）
    CollabReadyService,   // Y0a-3 T7：/api/ready 组装（G-4 九档+1s 单飞）
    CollabShrinkService,   // Y0b-4 T8：REST shrink（Q-G 影子预演/TOCTOU 同步段/信号量/thaw）
    CollabMaintenanceService,   // Y1c T27：维护状态机（vacuum 委托单换代入口+REST 控制面载体——gateway 尾参/shrink @Optional 双消费）
    BindingRebuildService,   // C3a-6：binding 全量 rebuild（gateway 尾参注入——单例与 gateway 同 prisma/repo 实例面）
    ProjectionBackfillRunner,   // C3a-8：backfill runner（恢复四路入队+首次启动全表分页枚举；媒体域 reconcile 注入触发 rebuild）
    MediaReferenceService,   // C3b-3：decision snapshot+isMediaReferenced 并集读面（C3b-4a barrier 编排 ④+controller 端点消费）
    DeletionBarrierService,   // C3b-4a：barrier 编排（prisma/repo/actor 直注——单例与 gateway 同实例面）
    DirectDeletionBarrierPort,   // C3b-4a：端口 Direct 形态（api 进程）
    { provide: DeletionBarrierPort, useExisting: DirectDeletionBarrierPort },   // C3b-4a：端口令牌→Direct（CollabWritePort 同款；Http 形态=worker.module 装配，消费接线归 C3b-5）
    CollabMediaRefsReadAdapter,   // C3a-7：BindMedia doc 源节点兜底端口适配（读活 doc——命令面即时校验允许）
    DirectCollabSlotWriteAdapter,   // Y2 D3t：BindMedia 槽条件写端口适配（withSession(write) 同步回调——SERVER_TRANSACT_ORIGIN 档）
    { provide: COLLAB_SLOT_WRITE_PORT, useExisting: DirectCollabSlotWriteAdapter },   // Y2 D3t：端口令牌→适配器（测试 useValue 注入 mock）
    { provide: MEDIA_REFS_READ_PORT, useExisting: CollabMediaRefsReadAdapter },   // C3a-7：端口令牌→适配器（测试 useValue 注入 mock）
    TelemetryService,   // Y0b-5 T1：sendBeacon 遥测批次 ingest（一律 204——计数族在 store.metrics）
    AuditService,   // T5 递延至此——drain 审计消费（team/subscription module 直注册同款先例）
    { provide: REDIS_CLIENT, useFactory: () => createManagedRedis(process.env.REDIS_URL, {
      lazyConnect: true, connectTimeout: 500, maxRetriesPerRequest: 1,
      retryStrategy: () => null, enableOfflineQueue: false,   // B11/Z10③：探针参数收紧
    }) },
    // Y1c T12（T11 硬输入 #4）：dev 单进程 role=all 补装配 compact 轮询面——worker 进程挂
    // worker.module（自有装配），role=api 不装配（生产双进程形态），role=all（本地开发单进程）
    // 原缺失=启动续跑 resumePurges/周期扫描在该形态无人执行（ExecutionDaemonModule.register 的
    // api|all 装配/worker 空同款门控；Z48 安全方向：漏设/异常值永不静默装配）。
    ...(process.env.COLLAB_ROLE === 'all' ? [CollabCompactPoller] : []),
    // C2-2a（plan Task C2-2 捕获侧）：canary 捕获 poller——**api 进程**装配（role api|all；worker
    // 无活 doc/withFrozenPrefix 面不装配——compact poller 的 worker 装配镜像形态）。probe 两 token
    // useExisting 转发既有 provider（gateway serving 判定+maintenance freeze 面——结构满足接口）。
    // C2-2b（C2-2a 评审 Minor#2）：负向排除（!=='worker'）改正向白名单（role==='api'||role==='all'
    // ——execution-daemon.module register 家族形态）。**归一走 normalizeCollabRole 单源**（C2-2b
    // 质量评审 Important#1：裸 ?? 默认对空串不回落——显式空键过 zod 校验后静默丢装配=fail-closed on
    // guard 方向性错误；normalizeCollabRole 空串/非法值均回落 api 装配不静默丢守护）。
    { provide: CANARY_SERVING_PROBE, useExisting: CollabGateway },
    { provide: CANARY_MAINTENANCE_PROBE, useExisting: CollabMaintenanceService },
    ...(['api', 'all'].includes(normalizeCollabRole(process.env.COLLAB_ROLE))
      ? [CollabReplayCanaryPoller]
      : []),
  ],
  // Y0c T13b：exports += CollabWritePort（写端口面）。CollabDocumentService 既有 exports 原样保留——
  // Y0c T25 实况（偏离 21 处置）：跨模块 4 直注文件仍在（video-work.service〔readCanvasSnapshotCached
  // 快照域〕+execution/ai-image-edit/lighting 三 controller〔assertSyncAdmitted 的 readServerSV 读域〕）
  // ——断 exports 即解析红，维持 exports+本登记；收口归片 B 读端口化（读域 4 文件改道读端口/快照域服务
  // 后移除本行），shrink 模块内直注不受 exports 影响。
  // T15：exports += CollabLeaseService（投影 poller claim 时捕获 epoch 的单源读——CollabLeaseService
  // .currentEpoch；模块外消费面唯一=ProjectionOutboxPoller）。
  // T25b 四读径①：exports += RuntimeFeedService（video-work 公开快照 projection join 读面——
  // snapshotEnvelope 已提交态折叠；偏离 21 直注登记族追加同款）。
  exports: [CollabDocumentService, CollabWritePort, AuthorSlotService, CollabResidencyService, CollabLeaseService, CanvasDocUpdateRepository, RuntimeFeedService, ProjectionBackfillRunner, DeletionBarrierPort],   // C3b-5：+DeletionBarrierPort（api 进程 Direct 形态——media-delivery GC 删除窗消费）   // C3a-8：ProjectionBackfillRunner 导出（media-delivery reconcile 漂移→入队 rebuild；DI 环检查=CollabModule 不 import MediaDeliveryModule）   // Y1c T32：CollabDocWriterService 导出随 writeBatch 门面退役删除（维护域走纯函数 applyWriteOpsToDoc 直调）   // Y0c T8：消费面逐步扩（T12 收编 shrink/intent-reconcile）；Y0c T15：residency 面导出（T16/T17 reaper/释放入口消费）；Y1c T21：+CanvasDocUpdateRepository（ExecutionRequestService PG 前缀重建档——受理冻结读面）   // Y2 B2d：+AuthorSlotService（两链 controller !created 回放臂补释放注入面——B2a 落地时仅端口内直注未导出）
})
export class CollabModule {}
