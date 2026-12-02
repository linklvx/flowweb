-- 注：prisma migrate dev --create-only 产物附带的 DROP INDEX "pricing_rule_natural_key" 已人工裁剪
-- （deployment-db-baseline.md「migrate dev --create-only 人工合并纪律」）。

-- AlterTable
ALTER TABLE "RefundObligation" ADD COLUMN "deleteWalSeq" BIGINT NOT NULL;

-- DropIndex
DROP INDEX "RefundObligation_intentRowId_execSeq_key";

-- CreateIndex
CREATE UNIQUE INDEX "RefundObligation_intentRowId_execSeq_deleteWalSeq_key" ON "RefundObligation"("intentRowId", "execSeq", "deleteWalSeq");
