# TICKET-P6-004 + TICKET-P6-016 Findings — Overview Before Editor, Group Ratings Offline

**Status: `PASS`** — third look, 2026-12-30. Branch `agent/P6-004`; first review passed
`git diff agent/P8-006...HEAD` (P8-006 reviewed separately, excluded). The second look passed
`c426a0b` + `56b7234` and blocked on two items; this look reviewed only `897073d` ("fix(app): no
endless loading of group ratings, retry at once"), which resolves both — see **Third look** at the
end. Everything above it is the earlier reviews' record.

Before this work, group figures were only readable per product and ratings carried no barcode, so an
offline scan on a device that had never opened a product found nothing; the product screen rendered
the editor first; Home had Mine / All products only, no sort, its list inline in `index.tsx` (992 lines).

## What was implemented (first review)

- **Server:** `services/ratingsSummaryService.ts` owns the one SQL aggregate (`getGroupAggregates`)
  and mapping (`toGroupSummary`) shared by the per-product summary and `listGroupProducts`;
  `GET /api/groups/products` (registered only, ahead of `/:id`) returns up to 1000 visible products
  by latest share, `gtin` riding on the embedded product.
- **Device:** `groupProducts` doc + `lib/offline/group-products.ts` refresh (≤ once a minute, forced
  after any membership/share change, never throws); one `resolveProductId` over opened products →
  own ratings → group products; leaving marks the group excluded, which masks stale summaries too.
- **P6-004:** `components/groups/product-ratings-summary.tsx` overview (own rating, group rows,
  quieter Everyone row, "Update my rating" / "Rate this product" opening the editor inline);
  `product/[id].tsx` 1225 → 1135 lines.
- **Home:** `components/home/rated-list.tsx` renders Mine and Groups from one matcher/sorter
  (`features/home/rated-products.ts`), 30-card pages; `index.tsx` 992 → 756 lines.

## Test results (commands run this review)

| Command | Result |
|---|---|
| server `typecheck` / `lint` / `test` | exit 0 / 0 / 0, all suites passed |
| `TEST_DATABASE_URL=…breadsheet_p6002c_test npm --prefix server run test:db` | exit 0, 12 files / 98 tests (1001-product cap test 343 ms) |
| bread-sheet-app `typecheck` / `lint` / `test` | exit 0 / 0 / 0, 68 suites / 861 tests |
| `test:e2e` / `test:maestro` | not run — e2e skipped for this review; no camera/scan code, Maestro not provisioned |

No fresh `EXPLAIN` (the test DB is wiped after `test:db`); the 1001-product db test at 343 ms shows
no index is needed — the only access path is `GroupMember(userId)` → `RatingShare(groupId)` → `Rating(id)`.

## Acceptance criteria (first review)

Verified by jest against the rendered screen: P6-004's overview in every state (own, group-only,
editor-first, inline expand, Everyone row, empty group, offline "Not synced yet", 8.26 → 8.5,
two-column, `focusRating=1`, 1 s summary cap) [`product-screen*.test.tsx`], and P6-016's offline
barcode resolution [`product-gtin-resolver.test.tsx`], cold-cache Groups / Best / chips / prefix
search, sort persistence across a restart, `suggestedCategory`-only selection and instant offline
leave [`home-screen.test.tsx`].

## Privacy (what stays on the device)

Documents are namespaced per Supabase user (`lib/offline/store.ts`), write/refresh paths re-check the
active user after each await, and `writeCache` updates the memory mirror synchronously so the
exclusion cannot be raced back in. The SQL emits `topUserId` only where `top` is returned.

## Simplicity & maintainability

- No duplicated matcher, sorter, chip row or card: one `filterRatingsByQuery` (extended in place),
  one `selectRatedRows`, one `RatedList` for both scopes, `RatingCard` reused via a `detail` slot;
  both large screens shrank. New hooks: `useGroupProducts` / `useGroupProduct` / `useHasGroups`.
- `components/rating-category-field.tsx:124` keeps a pointless `const styles = categoryFieldStyles;`.
- **Follow-up (fails closed, not a leak):** the local group exclusion is cleared only by a join made
  on *this* device (`app/(tabs)/groups.tsx:200`). Leave a group on device A, rejoin it on device B,
  and device A hides that group forever (`lib/offline/caches.ts:485` filters on every write). Repro:
  leave → rejoin elsewhere → pull to refresh → products and overview row stay absent.
  → **Resolved** by `c426a0b` (see Second look).

## Design & usability

- Home shows a group's raw average to one decimal (`components/home/rated-list.tsx:173-175`, 8.3)
  where the overview rounds it to 0.5 (8.5, P6-004) — same figure, two readings.
  → **Resolved:** one `roundAverage` (`features/ratings/round-average.ts`) for both.
- The Groups scope has no loading branch (`rated-list.tsx:136`), so a cold open paints "Nothing
  shared yet…" until the disk read lands. `product/[id].tsx:745` says "Details load when you're
  online." while the first online response is still pending; `product/[id].tsx:140` starts the 1 s
  timer with no cleanup.
  → **Resolved** for the cold open and the "Details load…" line; the timer at `product/[id].tsx:140`
  already returned `clearTimeout` before this commit (it is there at `03411d3`), so that half was
  stale in this doc. The new loading branch has no failure exit — see Second look.
- Looked at: overview hierarchy (group rows, then Everyone at 0.75 opacity), sort control beside the
  heading (wraps, ≥44 dp segments, text wraps at large fonts), Groups card accessible name.

TICKET-P6-016's text was added to `FEATURES.md` on this branch (it was not on `main`); this review
ticked both tickets' boxes; Bruno requests and `docs/architecture/*.md` were updated.

## Second look — `c426a0b` and `56b7234`

| Command | Result |
|---|---|
| `npm --prefix bread-sheet-app run typecheck` | exit 0 |
| `npm --prefix bread-sheet-app test` | exit 0, 69 suites / 862 tests (was 68 / 861) |
| `test:e2e` / `test:maestro` | not run — e2e needs a local Supabase stack, and this look was scoped to typecheck + jest; no camera/scan change |

**Follow-ups resolved**

- Group averages on Home now go through `roundAverage` (`features/ratings/round-average.ts`), shared
  with `product-ratings-summary.tsx:25`; the raw `entry.score.toFixed(1)` is gone.
- "Details load when you're online." is hidden while the first product request is pending
  (`product/[id].tsx:745`).
- A group left here and rejoined elsewhere is listed again: `hooks/use-my-groups.ts:21-29` clears the
  exclusion for every id the server returns. **Order is right** — `excluded` is read *before*
  `listMyGroups`, so a leave that happens while the request is in flight is not cleared (it fails
  closed). **Account switch is safe**: `userId` is captured up front and `setGroupExcluded`
  (`lib/offline/caches.ts:494-497`) re-checks the active user before and after its awaits.
  `hooks/use-my-groups.test.tsx` covers the clear and would fail without it.
- `56b7234` adds one accurate, tight paragraph to `CLAUDE.md`; nothing to trim.

**Open (blocking) — both resolved by `897073d`, see Third look**

1. `components/home/rated-list.tsx:131` — the new Groups spinner has no exit when the download never
   succeeded. It is `groups ? !rows && !offline : …`, and `offline` is the *ratings* resource's flag
   (`app/(tabs)/index.tsx:450`), while `rows` only ever appears after a successful
   `groupProductsCache.write`. `refreshGroupProducts` swallows every failure
   (`lib/offline/group-products.ts:28`) and keeps `latest` set on failure (`:12,14`), so a failed
   attempt blocks retries for 60 s. Repro: Home opened offline → `isOffline` true; reception returns
   and the user pulls to refresh inside that minute → ratings succeed (`offline` false),
   `refreshGroupProducts` is throttled → switch to Groups → `ActivityIndicator` forever, no message,
   no timer. `hooks/use-group-product.ts:4-11` exposes no settled/error state, so the list cannot tell
   "still loading" from "failed". Fix: expose `isLoading`/`error` (or a settled flag) from
   `useGroupProducts` and let `rated-list.tsx:131` fall through to the empty/error state once the
   download has settled without data; no test covers this branch.
2. `hooks/use-my-groups.ts:27` — clearing the exclusion does not ask for a re-download, and an
   un-exclude deliberately does not rewrite the products doc (`caches.ts:502`), so a rejoined group's
   products are still absent until some later, un-throttled refresh (up to 60 s + a pull-to-refresh).
   One line: `if (cleared) void refreshGroupProducts(userId, 'changed')`.

**Not blocking:** `hooks/use-my-groups.test.tsx` does not cover the ordering property above (an
exclusion set *while* `listMyGroups` is in flight must survive) — the one test that would catch a
future reordering; `e2e/offline-start.spec.ts:91,112` switched from a `testID` to
`getByText('Update my rating')` where `home-search.spec.ts:128` already uses
`getByRole('button', { name: … })` — the role query is the stricter one; the clear loop issues one
`setGroupExcluded` round-trip per rejoined group (fine for a handful, `caches.ts:494` reads + writes
each time).

## Third look — `897073d`

| Command | Result |
|---|---|
| `npm --prefix bread-sheet-app run typecheck` | exit 0 |
| `npm --prefix bread-sheet-app test` | exit 0, 69 suites / 864 tests (was 862) |
| `test:e2e` / `test:maestro` | not run — e2e needs a local Supabase stack; this look was scoped to typecheck + jest |

**Item 1 (endless Groups spinner) — resolved.** `components/home/rated-list.tsx:131-139`: the Groups
spinner is gone; `!rows && groups` falls to a static "Loading group ratings… / Pull down to try
again." state, so nothing can spin forever. The retry is real: `lib/offline/group-products.ts:30`
clears `latest` when *this* request failed, so the next `refreshGroupProducts` (pull-to-refresh →
`index.tsx:240`) runs at once instead of waiting 60 s, and its write is what makes `rows` appear.
The account guard is untouched (`current()` re-checks the user before the write) and a concurrent
refresh for another user keeps its throttle (`latest === request`). New tests would fail on the old
code: `home-screen.test.tsx` expects `home-groups-loading` (was `ActivityIndicator`);
`group-products.test.ts` expects the immediate second attempt (was throttled).

**Item 2 (rejoined group's products stayed absent) — resolved.** `hooks/use-my-groups.ts:28-30`
clears the exclusions and then fires one `refreshGroupProducts(userId, 'joined')` — 'joined' is
right (membership is proven by the server's list, so it skips the groups round-trip) and bypasses
the throttle. Order and account switch still hold: `excluded` is read at `:24` *before*
`listMyGroups()` at `:25`, `userId` at `:23`, and `setGroupExcluded` (`caches.ts:495,497`) and
`refreshGroupProducts` (`group-products.ts:10,15`) re-check the active user around every await.
`use-my-groups.test.tsx` now sets `just-left` inside the in-flight `listMyGroups` mock and asserts
it survives — the ordering test the second look asked for, and it fails if `:24`/`:25` swap or the
re-download goes missing.

**Simplicity:** the fix is +3 lines in `use-my-groups.ts`, +1 in `group-products.ts` and a flattened
branch chain in `rated-list.tsx:131-140` (old nested ternary gone, no new helper or duplicate copy).

**Non-blocking:** `CLAUDE.md:123` still says "at most once a minute" — a *failed* download now
retries on the next call; and the new text says "Pull down to try again." even while a download is
in flight.

**Status: `PASS`** — both open items resolved and test-covered; `FEATURES.md` boxes were already
ticked.
