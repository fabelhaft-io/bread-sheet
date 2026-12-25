# TICKET-P6-002 Slice C (sharing, server) — review (2nd pass)

**Status: PASS** · branch `agent/P6-002-c` vs `main` · slice C boxes ticked in `FEATURES.md`.

## Current state

Additive `RatingShare` / `GroupAutoShare` / `GroupMember.autoShare*` schema (no drops), share
settings on create/join/list/detail, `PATCH /:id/share-settings`, `PUT /:id/shares`,
`DELETE /:id/shares/:ratingId`, `GET /:id/activity`, `GET /api/products/:productId/ratings/summary`
and auto-share inside `POST /api/ratings`. Server only; slice D untouched. Auto-share is evaluated
only when a rating is **first created** (`ratingController.ts:152-154`): the one reading of
"created or updated" under which neither a replay nor a policy edit can resurrect a hand-unshared
rating. `top` is omitted (not `null`) and a group with no shares for the product is left out, as
decided.

## Both blocking findings from the first review are fixed

1. **Lost rating on concurrent group deletion.** The `P2003` catch and its reuse of an
   already-aborted transaction are gone; `shareService.ts:24-45` now takes `FOR KEY SHARE` on the
   eligible `Group` rows (ID order, the same order `deleteGroup` → `group.delete` cascade needs),
   then `FOR KEY SHARE` on the matching `GroupMember` rows, then inserts. Re-run of the first
   review's repro against real Postgres: group row held `FOR UPDATE` + deleted + committed while
   `POST /api/ratings` was in flight → request blocked on the group lock, then `201`, rating
   persisted (1 row), the only share went to the surviving group.
2. **Kick/leave racing auto-share.** The membership read and the insert are now one statement
   (`shareService.ts:34-45`) with the membership row locked, so a removal either finishes first
   (the CTE re-checks and skips it) or waits (the rater's tx commits, then the kick's
   `ratingShare.deleteMany` removes the row). Repro: `FOR UPDATE` on the `GroupMember` row,
   `POST /api/ratings` in flight, row deleted + committed → `201`, rating persisted, 0 shares.
   `leaveGroup`/`kickMember` now delete the membership *before* cleaning shares
   (`groupService.ts:524-527`, `:552-553`), which is what makes the kick wait on that lock.
   Stress: 36 concurrent rounds (rating vs kick / leave / delete group, real Postgres) → every
   rating persisted `201`, no share survived for a non-member or a deleted group, no deadlock.
   Verified the lock order cannot cycle: auto-share takes `Group` → `GroupMember`, `deleteGroup`
   takes `Group` first, kick/leave take only `GroupMember` and never need `Group`.
   Also re-checked `renameGroup`/`changeMemberRole`/`join`/bulk-share: none conflicts with
   `FOR KEY SHARE` on `Group` (non-key updates and FK checks stay compatible).

Privacy, probing, replay and simplicity were walked again on the final diff: foreign and unknown
rating ids give one identical `404 rating_not_found`; names only inside a group the caller is in;
no emails; REJECTED products excluded via `INVISIBLE_PRODUCT_STATUS`; `global.count` omitted below
3; no per-rating write loop; `POST /api/ratings` response shape and `201`/`200` codes unchanged.

## Simplicity & maintainability

The fix-cycle commit removed ~800 lines: the dead retry layer, the duplicated read-map-write
category helpers, the mocked `shareService.test.ts` that contradicted real Prisma, and most of the
long docstrings. `shareValidator` / guard route conventions are the established ones. Duplication
checked across `server/src`: `assertOwnCategoryIds`, `lockGroupMembership` and the category
array SQL each exist once; no dead exports. One copy of the auto-share-on-create rationale would
be enough (it is repeated in `schema.prisma:343-353` and `backend.md`'s Sharing section) — taste,
not blocking. No new technical debt found. **Design & usability:** no screen changed; nothing found.

## Test results

| Command | Exit | Observed |
|---|---:|---|
| `npm --prefix server run typecheck` | 0 | clean |
| `npm --prefix server run lint` | 0 | clean |
| `npm --prefix server test` | 0 | 55 files, 771 passed; 11 integration files skipped |
| `TEST_DATABASE_URL=…breadsheet_p6002c_test npm --prefix server run test:db` | 0 | 12 files, 91 passed |
| reviewer repro A (delete group during POST /api/ratings) | 0 | blocked, `201`, rating persisted, share only with surviving group |
| reviewer repro B (membership removed during auto-share) | 0 | blocked, `201`, rating persisted, 0 shares |
| reviewer stress (36 × rating vs kick/leave/delete group) | 0 | 0 failures, 0 deadlocks |
| app typecheck/lint/tests, e2e, maestro | — | not run: server-only diff |

## Open questions

None. (Known, non-blocking follow-up accepted by the coordinator: a share-settings request can keep the
id of a category deleted at the same moment — harmless, it matches nothing.)
