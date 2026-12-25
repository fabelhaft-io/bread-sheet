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
--
-- fix-cycle-1 F10: wrapped in an explicit BEGIN/COMMIT. Without it, a row
-- whose `role` isn't exactly 'ADMIN'/'MEMBER' (there are none on this repo —
-- `git grep GroupMember` outside tests is empty, so this can't fire against
-- real data) made `migrate deploy` fail loudly AND leave the two
-- DROP CONSTRAINT statements above applied — silently removing referential
-- integrity from `GroupMember` until someone ran `prisma migrate resolve`
-- and repaired it by hand. Confirmed empirically (prisma 7.10.1, `migrate
-- deploy`) against a disposable database: wrapped, a forced cast failure
-- (seeded with `role = 'admin'`) now rolls back EVERY statement in this
-- file — `GroupMember` is left with its original FKs, its original `role`
-- type, and no new columns — while a clean apply (seeded with 'ADMIN'/
-- 'MEMBER') still succeeds identically to the unwrapped version, rows and
-- all. Postgres supports fully transactional DDL, so this is safe here; it
-- would NOT be safe for a migration using `CREATE INDEX CONCURRENTLY` (which
-- cannot run inside a transaction block at all) — this file uses no such
-- statement.
BEGIN;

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

COMMIT;
