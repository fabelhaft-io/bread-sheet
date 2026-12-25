# TICKET-P6-002 Slice C (sharing, server) — Implementation Notes

**Status:** implementer pass complete, not yet reviewed. Branch `agent/P6-002-c`, cut from `main`.
Server-only — this slice's scope is `RatingShare`, `autoShare`, bulk share/unshare, activity, and
`GET /api/products/:productId/ratings/summary`. No app code touched (Slice D).

---

## What was built

- **Schema** (`prisma/migrations/20261225182706_rating_sharing_groups`, additive only — pure
  `CREATE TYPE`/`ALTER TABLE ADD COLUMN`/`CREATE TABLE`/`CREATE INDEX`/`ADD CONSTRAINT`, no drops):
  `GroupAutoShare` enum (`NONE | ALL | CATEGORIES`), `GroupMember.autoShare`/`.autoShareCategories`,
  new `RatingShare` model.
- `services/shareService.ts` — `evaluateAutoShareOnCreate` (called from `ratingController.ts`'s
  `createRating`, see judgment call 1 below), `updateShareSettings`, `bulkShare`, `unshareRating`,
  `getGroupActivity` (keyset cursor), `dropCategoryFromAutoShare`/`replaceCategoryInAutoShare`.
- `validators/shareValidator.ts`, `services/autoShareValidation.ts` (the latter is a dependency-free
  module shared by `groupService.ts` and `shareService.ts`, specifically to avoid a two-way import
  cycle between them).
- `controllers/shareController.ts`, `services/ratingsSummaryService.ts` +
  `controllers/ratingsSummaryController.ts`.
- `routes/groupRoutes.ts` — five new routes (`PATCH .../share-settings`, `PUT .../shares`,
  `DELETE .../shares/:ratingId`, `GET .../activity`), all member-guarded (`requireGroupMember`, not
  admin — sharing your own ratings needs no special privilege).
- `routes/productRoutes.ts` — `GET /:productId/ratings/summary` (`requireAuth` + `requireRegistered`,
  unlike every other product-reading route — see judgment call 6).
- `groupService.ts` changes: `createGroup` takes an optional third `shareSettings` argument
  (defaulted, so every pre-existing 2-arg call site still compiles), `getGroupDetail` now takes the
  whole caller membership row (not just a role string) so it can echo back `autoShare`/
  `autoShareCategories`, `leaveGroup`/`kickMember` each delete the affected member's `RatingShare`
  rows for that group, and the new exported `assertActingMember`/`lockGroupMembership` (the latter
  promoted from private to exported) are reused by every sharing write.
- `categoryService.ts`'s `deleteCategory`/`mergeCategory` call the new
  `dropCategoryFromAutoShare`/`replaceCategoryInAutoShare` hooks.
- `ratingController.ts`'s `createRating` now wraps its existing pre-check + upsert in one
  `prisma.$transaction`, calling `evaluateAutoShareOnCreate` inside it on the true-create branch only.

## Judgment calls (per the brief's explicit ask to document these, not guess silently)

1. **"Evaluated when a rating is created or updated" — resolved as "created only, never on
   update."** The ticket text is ambiguous about what an UPDATE to an existing rating does, but is
   explicit that changing `autoShare` must never retroactively add/remove shares, and that a manual
   unshare must never be resurrected. `RatingShare`'s presence/absence is the only durable signal
   this schema has (no "once shared, now revoked" tombstone), so "re-run the policy on update but
   skip groups the member already unshared" can't be built without adding exactly that tombstone —
   out of scope here. Evaluating only at creation is the one reading that can't resurrect a manual
   unshare by construction, and makes "updating a shared rating keeps it shared" trivially true
   rather than true by coincidence. Documented at length in `shareService.ts`'s docstring and in
   `docs/architecture/backend.md`'s new Sharing section. Proved by
   `shareService.integration.test.ts`'s "a manual unshare survives a later rating UPDATE" test.
2. **`CATEGORIES` matches the rating's FINAL category** (after `categoryId`/`seedSlug` resolution in
   the same `POST /api/ratings` request) — `ratingController.ts` computes `finalCategoryId` from the
   same `categoryResolution` the upsert itself uses, and passes it into
   `evaluateAutoShareOnCreate`. `autoShareCategories` is validated as the caller's OWN category ids
   (`assertOwnCategoryIds`, 400 `category_forbidden` on a foreign id) everywhere it's written
   (`POST /groups`, `PATCH .../share-settings`). Deleting a category drops it from the policy
   (`dropCategoryFromAutoShare`); merging moves the policy to the target
   (`replaceCategoryInAutoShare`, deduplicating).
3. **Every sharing write is `requireAuth` + `requireRegistered` + `requireGroupMember`** (not admin),
   and re-checks membership a SECOND time inside the group's advisory lock (`assertActingMember`) —
   the same two-layer pattern fix-cycle-1 established for admin-only writes. Lock domain/order is
   unchanged from Slice A (documented in `groupService.ts`'s module docstring); sharing writes simply
   reuse the same domain-2 lock via the now-exported `lockGroupMembership`, never a new lock domain.
   Anonymous ratings never create shares (`createRating` skips the whole lookup for
   `req.user.isAnonymous`) — not load-bearing today (an anonymous session can never join a group,
   every `/api/groups` write being `requireRegistered`), but defence in depth.
4. **A foreign/unknown rating id answers identically** (`404 rating_not_found`, same message) from
   both `bulkShare`'s `SELECTED` mode and `unshareRating` — proved directly in
   `shareService.integration.test.ts`. Bulk input is capped (40 categories / 500 rating ids),
   validated as UUIDs, and deduplicated at the validator; every bulk mode resolves to one
   `createMany`, never a per-rating loop.
5. **Privacy:** `getGroupActivity`'s raw SQL selects only `username` (never an email or raw
   `userId`) per item; `ratingsSummaryService.ts`'s `groups` join is scoped to the caller's own
   `GroupMember` rows (`gm."userId" = userId` in the join condition itself, not a post-filter), so a
   caller never sees a group they don't belong to even if ratings are shared there — proved in
   `ratingsSummaryService.integration.test.ts`. `REJECTED` products are excluded via the existing
   `productVisibility`/`assertProductVisible` helper. `global.count` is omitted entirely (never
   `null`) below 3 ratings; `top` is omitted below 2 group ratings or when the top score equals the
   average (epsilon `1e-9`, justified in-code: taste scores are multiples of 0.5, so the sum/divide
   is IEEE-754-exact for every group size this app permits).
6. **`GET /api/products/:productId/ratings/summary` is `requireAuth` + `requireRegistered`** per the
   brief — an anonymous session has no `mine`/`groups` to speak of. Aggregates for every one of the
   caller's groups come from one raw-SQL query (never a per-group round trip); a group the caller
   belongs to with zero shares for this product is simply absent (inner joins) rather than
   client-filtered — noted here as a design choice made without an explicit go-ahead in the brief
   (the brief only says "the caller's own rating counts toward a group's aggregate only if they
   shared it there", which this satisfies; omitting the group entirely, vs. returning it with
   `count: 0`, is the implementer's reading of "aggregate counts only shared ratings" taken to its
   natural conclusion — flag for the reviewer if a `count: 0` row was actually wanted for UI reasons).
7. **Keyset activity pagination**, newest-share-first, stable under a forced tie (tiebreaker
   `RatingShare.id DESC`), cursor bound to the requesting group id (base64url JSON, same style as
   `productSearchService.ts`'s cursor) — an invalid or foreign-group cursor is `400 invalid_cursor`.
   Proved in `shareService.integration.test.ts` (pagination over 25 items, the forced-tie test, and
   the cross-group-cursor-rejection test).
8. **`POST /api/ratings` keeps its existing contract for callers who send nothing new** — body shape,
   status codes (`201`/`200`), idempotent replay for the offline outbox are all unchanged; the only
   new effect is the one-time auto-share evaluation on a true create. **A concurrent group deletion
   can never fail the rating write**: `evaluateAutoShareOnCreate`'s multi-row `createMany` catches a
   `P2003` (one target group vanished between its own membership read and the insert), re-queries
   survivors, and retries with only those; a second, near-impossible `P2003` on the retry is
   swallowed rather than ever propagating. This exact race (a few microseconds inside one
   transaction, no advisory lock or other natural point to park a concurrent call against) is **not**
   reproducible deterministically against a real Postgres without a production-code test seam this
   ticket doesn't add one of — `shareService.test.ts` proves the retry/fallback/swallow mechanics
   against a mocked `tx` instead, and `shareRace.integration.test.ts` proves the resulting
   *observable* contract against a real database (a rating can still be created, simply unshared
   into whichever group is already gone). Documented in both files and in `backend.md`.
9. **Migration is additive only** — confirmed by reading the generated SQL (no `DROP` statements) and
   by running the full migration history from scratch three times against a disposable database with
   no errors.

## Test results

All commands run from `server/` against a dedicated, disposable local Postgres container (`bs-p6002c`,
port 5435, database `breadsheet_p6002c_test` — never the shared dev stack on 5432/3000/8081).

| Command | Exit | Observed |
|---|---|---|
| `npm run typecheck` | 0 | clean |
| `npm run lint` | 0 | clean |
| `npm run build` | 0 | clean |
| `npx vitest run` (full unit suite) | 0 | 56 files passed, 11 skipped · 782 tests passed, 72 skipped (skips are the real-DB integration suite, gated by env vars absent in this run) |
| `TEST_DATABASE_URL=postgresql://admin:password@localhost:5435/breadsheet_p6002c_test npm run test:db` (full real-DB integration suite, migrated from scratch) | 0 | 12 files passed · 92 tests passed |

New test files added this slice:
- `src/validators/shareValidator.test.ts` (22 tests, unit) — strict allowlists, CATEGORIES/
  autoShareCategories pairing, UUID cap/dedup for both share-settings and bulk-share bodies.
- `src/services/shareService.test.ts` (9 tests, unit, mocked `tx`) — `evaluateAutoShareOnCreate`'s
  group-selection logic and its P2003 retry/fallback/swallow path (see judgment call 8).
- `src/__tests__/integration/shareService.integration.test.ts` (20 tests, real Postgres) — every
  sharing acceptance criterion: ALL/NONE/CATEGORIES on create, policy changes never touching
  existing shares, manual unshare surviving a later update, bulk share modes, id-probing resistance,
  leave/kick/rejoin, category delete/merge sync, activity pagination + tie-break + cursor validation,
  activity privacy shape.
- `src/__tests__/integration/ratingsSummaryService.integration.test.ts` (11 tests, real Postgres) —
  visibility 404s, `mine`/`global`/`groups` aggregates, the `global.count` suppression threshold,
  group scoping (shared ratings only, caller's own membership only), the `top` presence rule.
- `src/__tests__/integration/shareRace.integration.test.ts` (6 tests, real Postgres) — kick-during-
  share-write for all three sharing writes (the real, deterministic race, reusing
  `groupAuthzRace.integration.test.ts`'s advisory-lock-parking technique), the observable
  delete-group-during-rating-creation contract, and group-delete cascading `RatingShare`.

Six pre-existing test files broke as a direct, mechanical consequence of this slice's changes and
were fixed (new fields/call-signature changes, not new behaviour): `groupRouteGuards.test.ts`
(route table extended to 14 routes), `rateLimiters.test.ts` (route table extended), `groupAuth.test.ts`,
`categoryService.test.ts` (2 new tests for the delete/merge sync), `groupValidator.test.ts`,
`groupController.test.ts`, `ratingController.test.ts` (needed a `$transaction` mock added to its
`db.js` stub). All verified individually and as part of the full suite above.

## Documentation updated

`docs/architecture/backend.md` (new Sharing subsection, Groups endpoint table, data model table,
Ratings section), `docs/architecture/data.md` (data inventory rows, ERD, Slice C schema paragraph),
`docs/bruno/` (four new Groups requests — share-settings, bulk-share, unshare, activity — one new
Products request — ratings summary — plus updates to `create-group.bru`/`get-group.bru`'s now-stale
"not built yet" language and `create-or-update-rating.bru`'s auto-share note).

**`CLAUDE.md` and `FEATURES.md` checkboxes are deliberately NOT touched by this pass** — per
`agent-team/src/prompts/guardrails.md` (the backend role's write scope) and the precedent set by
Slice A/B's own findings docs (`docs/P6-002-findings.md`'s "Lines for CLAUDE.md … the reviewer does
not edit this file" note, and `git log` showing both CLAUDE.md edits and FEATURES.md checkbox ticks
were made in the reviewer's own commits, e.g. `b77723c`). Proposed `CLAUDE.md` lines for the owner/
reviewer to add are below.

### Proposed lines for `CLAUDE.md`

Under **Backend → Data Model**, amending the `Group`/`GroupMember` entries and adding `RatingShare`:

> `Group` (TICKET-P6-002 Slice A — `id` UUID, `name` 1–40 chars, `code` `@unique`, `createdByUserId?`,
> `createdAt`), `GroupMember` (`userId`, `groupId`, `role GroupRole ADMIN|MEMBER`, `joinedAt`,
> `autoShare GroupAutoShare NONE|ALL|CATEGORIES @default(NONE)` — TICKET-P6-002 Slice C, a member's
> own standing policy for their own future ratings in this group — `autoShareCategories String[]
> @default([])` — the member's own `UserCategory` ids, synced on category delete/merge;
> `@@unique([userId, groupId])`; both FKs `onDelete: Cascade`), `RatingShare` (TICKET-P6-002 Slice C —
> `id`, `ratingId` FK → `Rating.id` `onDelete: Cascade`, `groupId` FK → `Group.id` `onDelete: Cascade`,
> `createdAt`; `@@unique([ratingId, groupId])`, `@@index([groupId])` — the ONE source of truth for
> "can this group see this rating")

A new paragraph under **Backend**, after the Groups Slice A paragraph:

> **Sharing (TICKET-P6-002 Slice C):** a group sees a rating iff a `RatingShare` row exists.
> `GroupMember.autoShare`/`.autoShareCategories` is evaluated exactly once, inside `POST /api/ratings`'s
> own transaction, on the true-CREATE branch only — never on a later update, and never retroactively
> when the policy itself changes — so a manual unshare (`DELETE /groups/:id/shares/:ratingId`) can
> never be resurrected by a later re-rate. `PATCH /groups/:id/share-settings` (the caller's own
> policy), `PUT /groups/:id/shares` (bulk, additive, set-based — `ALL`/`CATEGORIES`/`SELECTED`) and
> the single-rating unshare are all `requireGroupMember` (not admin) and re-check membership a second
> time inside the group's advisory lock, same pattern as the admin re-check fix-cycle-1 added.
> `GET /groups/:id/activity` is newest-first, keyset-paginated, group-bound cursor.
> `GET /api/products/:productId/ratings/summary` (`requireRegistered`) returns `mine`/`global`/
> per-group aggregates in one query each; `global.count` is suppressed below 3, `top` only shown at
> ≥ 2 group ratings when it differs from the average. See
> `docs/architecture/backend.md#sharing-ticket-p6-002-slice-c`.

## Known gaps / left for the reviewer

- No frontend work — Slice D is a separate ticket slice.
- `FEATURES.md`'s unticked Slice C boxes are left for the reviewer to tick once they've run their own
  independent verification, per the project's guardrails.
- The "zero-share groups omitted vs. returned with `count: 0`" reading (judgment call 6) is worth a
  second look if P6-004's frontend card needs to distinguish "never looked" from "looked, found
  nothing" for a group.
