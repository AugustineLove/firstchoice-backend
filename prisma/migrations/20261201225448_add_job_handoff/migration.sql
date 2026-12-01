-- CreateEnum
CREATE TYPE "HandoffStatus" AS ENUM ('OPEN', 'ACCEPTED', 'CANCELLED', 'EXPIRED');

-- CreateTable
CREATE TABLE "JobHandoff" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "fromRiderId" TEXT NOT NULL,
    "toRiderId" TEXT,
    "reason" TEXT,
    "status" "HandoffStatus" NOT NULL DEFAULT 'OPEN',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "JobHandoff_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "JobHandoff_kind_jobId_status_idx" ON "JobHandoff"("kind", "jobId", "status");

-- CreateIndex
CREATE INDEX "JobHandoff_status_expiresAt_idx" ON "JobHandoff"("status", "expiresAt");

-- AddForeignKey
ALTER TABLE "JobHandoff" ADD CONSTRAINT "JobHandoff_fromRiderId_fkey" FOREIGN KEY ("fromRiderId") REFERENCES "Rider"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "JobHandoff" ADD CONSTRAINT "JobHandoff_toRiderId_fkey" FOREIGN KEY ("toRiderId") REFERENCES "Rider"("id") ON DELETE SET NULL ON UPDATE CASCADE;
