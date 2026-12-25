-- CreateEnum
CREATE TYPE "GroupAutoShare" AS ENUM ('NONE', 'ALL', 'CATEGORIES');

-- AlterTable
ALTER TABLE "GroupMember" ADD COLUMN     "autoShare" "GroupAutoShare" NOT NULL DEFAULT 'NONE',
ADD COLUMN     "autoShareCategories" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateTable
CREATE TABLE "RatingShare" (
    "id" TEXT NOT NULL,
    "ratingId" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RatingShare_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RatingShare_groupId_idx" ON "RatingShare"("groupId");

-- CreateIndex
CREATE UNIQUE INDEX "RatingShare_ratingId_groupId_key" ON "RatingShare"("ratingId", "groupId");

-- AddForeignKey
ALTER TABLE "RatingShare" ADD CONSTRAINT "RatingShare_ratingId_fkey" FOREIGN KEY ("ratingId") REFERENCES "Rating"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RatingShare" ADD CONSTRAINT "RatingShare_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "Group"("id") ON DELETE CASCADE ON UPDATE CASCADE;
