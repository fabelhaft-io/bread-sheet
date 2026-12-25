# TICKET-P6-002 Slice C (sharing, server) — review

**Status: BLOCKED** · branch `agent/P6-002-c` vs `main` · no `FEATURES.md` boxes ticked.

## Current state

Adds the additive `RatingShare` / `GroupAutoShare` / `GroupMember.autoShare*` schema, own share
settings on create/join/list/detail, `PATCH /:id/share-settings`, `PUT /:id/shares`,
`DELETE /:id/shares/:ratingId`, `GET /:id/activity`, `GET /api/products/:productId/ratings/summary`
and auto-share inside `POST /api/ratings`. Server only; slice D untouched. Auto-share is evaluated
**only on a rating's first creation** (`shareService.ts:33-65`) — the one reading of "created or
updated" that lets neither a replay nor a policy edit resurrect a hand-unshared rating or retract
one deliberately shared; I agree with it. Category rule uses the rating's final category; foreign
category ids 400; foreign and unknown rating ids give one identical 404; bulk share is one
`createMany`; `top`, count-suppression and the REJECTED filter match the ticket; no read leaks a
userId, email or name outside a group the caller belongs to.

## Findings (blocking)

1. **`POST /api/ratings` is lost when a group it would auto-share into is deleted concurrently.**
   `server/src/services/shareService.ts:104-133`: the `P2003` catch runs `tx.group.findMany` at
   line 113 on the same **already-aborted** Prisma interactive transaction. Reproduced against the
   real Postgres (`ra*` script): connection B holds `SELECT 1 FROM "Group" WHERE id=… FOR UPDATE`,
   `createRating` (`ratingController.ts:135-168`) starts and its `ratingShare.createMany` queues on
   the FK check, B `DELETE`s the group and commits. Result via `next(err)`:
   `PrismaClientKnownRequestError P2039` — "Invalid `tx.group.findMany()` invocation …
   shareService.ts:113" — HTTP 500, **rating not persisted** (count 0). Same bug class as the F2
   note in `groupService.ts:51-58`: a Postgres error poisons the whole transaction. This is brief
   point 8 verbatim.
   Neither test covers it: `shareRace.integration.test.ts:185-209` deletes the group *before* the
   POST, and `shareService.test.ts:124-177` asserts the retry against a mocked `tx` that stays
   usable after a failed statement — a fixture contradicting real Prisma, so it passes regardless.
2. **Auto-share is not serialised with kick/leave; a kicked member's rating is shared anyway.**
   `shareService.ts:71-108` reads `GroupMember` unlocked then inserts into `RatingShare`;
   `groupService.ts:566` / `:619` only delete shares that exist when the kick/leave commits. I ran
   `createRating`'s read for a member of an `ALL` group, then the kick's exact statements on a
   second connection (`DELETE FROM "RatingShare" …; DELETE FROM "GroupMember" …; COMMIT`), then the
   insert: it succeeded, and the group keeps the share (and the rater's name in activity/summary)
   for a **non-member** — nothing in the schema forbids it. Brief point 3's recheck-inside-the-lock
   holds for share-settings/bulk/unshare but not for the rating-time write.

## Findings (non-blocking notes)

3. `shareService.ts:392-428` (called after the delete/merge commits, `categoryService.ts:240-246,
   263-277`) is read-modify-write outside any lock: a concurrent `PATCH share-settings` can be
   overwritten by a merge, and a crash leaves a dangling category id (harmless — `Rating.categoryId`
   is `SetNull`).
4. `ratingsSummaryService.ts:135` returns `top: null`; `FEATURES.md:639-641` says `top` is
   *omitted*. The assertions at `ratingsSummaryService.integration.test.ts:174,197` pin the current
   shape, so slice D will code against it — decide before the app lands.
5. `CLAUDE.md:163` still says sharing "exists nowhere in this code" (`:115` says Slice C/D); and
   `shareService.ts:357` hard-codes `p.status <> 'REJECTED'` though `INVISIBLE_PRODUCT_STATUS`
   exists for this.

## Simplicity & maintainability

Drop the P2003 retry layer (30 lines that cannot work) rather than patch it;
`dropCategoryFromAutoShare` and `replaceCategoryInAutoShare` are the same read-map-write twice and
should be one helper; the auto-share-on-create rationale is repeated in the service docstring, the
schema and backend.md — one copy is enough. Elsewhere the diff reuses the existing guarded-router,
advisory-lock, error-mapping and validator conventions well.

**Design & usability:** no screen changed, no screenshots; nothing beyond note 4.

## Test results

| Command | Exit | Observed |
|---|---:|---|
| `npm --prefix server run typecheck` / `lint` / `build` | 0 | clean |
| `npm --prefix server test` | 0 | 56 files / 782 passed; 11 integration files skipped |
| `TEST_DATABASE_URL=…breadsheet_p6002c_test npm --prefix server run test:db` | 0 | 12 files, 92 passed |
| repro 1 (delete group during POST /api/ratings) | — | `P2039` at `shareService.ts:113`; rating not persisted |
| repro 2 (kick between auto-share read and insert) | — | share row survives for a non-member |
| app typecheck/lint/tests, e2e, maestro | — | not run: server-only diff |

## Open questions

1. `shareService.ts:104-133` — make the auto-share write survive a vanished group without reusing a
   poisoned transaction (e.g. take the group locks in id order before the read, or insert only rows
   whose group/membership still exists) and add a real-DB regression that fails on today's code;
   replace the mock-only coverage.
2. `shareService.ts:67-108` — close the kick/leave race so a non-member's rating cannot become a
   `RatingShare` (same lock order as 1), with a real-DB test.
3. (Minor, may follow) `top` shape; stale `CLAUDE.md:115,163`; category policy read-modify-write.
