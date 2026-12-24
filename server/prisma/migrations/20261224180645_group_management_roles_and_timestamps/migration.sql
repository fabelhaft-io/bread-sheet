-- `GroupMember.role` was a plain TEXT column, never validated by the DB, and
-- is promoted here to a real enum via a hand-written ALTER COLUMN ... TYPE
-- ... USING (not Prisma's default DROP + ADD COLUMN, which loses data): the
-- existing values are already exactly 'ADMIN' or 'MEMBER', so the cast is
-- lossless.
--
-- The FK constraints are dropped and recreated only to add ON DELETE CASCADE
-- (previously RESTRICT, which would have blocked deleting a group or a user
-- outright). `Rating` has no FK to `Group`/`GroupMember`, so deleting a group
-- never touches ratings.

-- CreateEnum
CREATE TYPE "GroupRole" AS ENUM ('ADMIN', 'MEMBER');

-- DropForeignKey (recreated below with ON DELETE CASCADE)
ALTER TABLE "GroupMember" DROP CONSTRAINT "GroupMember_groupId_fkey";
ALTER TABLE "GroupMember" DROP CONSTRAINT "GroupMember_userId_fkey";

-- AlterTable: Group — creator + creation timestamp
ALTER TABLE "Group" ADD COLUMN     "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "createdByUserId" TEXT;

-- AlterTable: GroupMember — join timestamp (simple additive column, safe)
ALTER TABLE "GroupMember" ADD COLUMN     "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable: GroupMember.role TEXT -> "GroupRole", in place, preserving rows.
ALTER TABLE "GroupMember" ALTER COLUMN "role" DROP DEFAULT;
ALTER TABLE "GroupMember" ALTER COLUMN "role" TYPE "GroupRole" USING ("role"::"GroupRole");
ALTER TABLE "GroupMember" ALTER COLUMN "role" SET DEFAULT 'MEMBER';

-- AddForeignKey
ALTER TABLE "GroupMember" ADD CONSTRAINT "GroupMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "GroupMember" ADD CONSTRAINT "GroupMember_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "Group"("id") ON DELETE CASCADE ON UPDATE CASCADE;
