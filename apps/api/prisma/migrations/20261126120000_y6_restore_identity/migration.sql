-- Y6 T2（spec §3.3.3「恢复身份落维护行」）：MaintenanceOperation
-- 恢复身份六列 + 四条 raw CHECK（本批唯一迁移，additive）。
--   kind=maintenance|restore；四坐标 restoreGeneration/restoreSnapshotRev/restoreStateSeq/
--   restoreConfirmGeneration 仅 restore 档齐备；restoreTargetHash 由 REBUILDING 末独立事务写入
--   （故「restore 必非空」不能做 CHECK——非空由 VERIFYING 判，空 → FAILED）。
-- 开发测试无存量行，不写回填（用户裁定）：本迁移零 UPDATE、零 DELETE。
-- 第四条 CHECK 只挡负数；restoreGeneration/restoreSnapshotRev/restoreStateSeq 的非负由 Prisma
-- Int/BigInt 类型与请求侧语法校验承担（§3.3.3 原文——不做 BigInt 范围 CHECK）。

-- AlterTable：六列（kind 带默认值——存量行语义即 maintenance）
ALTER TABLE "MaintenanceOperation" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'maintenance';
ALTER TABLE "MaintenanceOperation" ADD COLUMN "restoreGeneration" INTEGER;
ALTER TABLE "MaintenanceOperation" ADD COLUMN "restoreSnapshotRev" BIGINT;
ALTER TABLE "MaintenanceOperation" ADD COLUMN "restoreStateSeq" BIGINT;
ALTER TABLE "MaintenanceOperation" ADD COLUMN "restoreConfirmGeneration" INTEGER;
ALTER TABLE "MaintenanceOperation" ADD COLUMN "restoreTargetHash" CHAR(64);

-- 四条 CHECK（§3.3.3 原文逐字）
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
