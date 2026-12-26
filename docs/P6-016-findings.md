# TICKET-P6-004 + TICKET-P6-016 Findings — Overview Before Editor, Group Ratings Offline

**Status: `PASS`** — reviewer verdict, 2026-12-30. Branch `agent/P6-004`; reviewed
`git diff agent/P8-006...HEAD` (P8-006 was reviewed separately and is excluded). E2E and Maestro
were not run for this review (see the matrix).

Before this work, group figures were only readable per product and ratings carried no barcode, so an
offline scan on a device that had never opened a product found nothing; the product screen rendered
the editor first; Home had Mine / All products only, no sort, its list inline in `index.tsx` (992 lines).

## What was implemented

- **Server:** `services/ratingsSummaryService.ts` owns one SQL aggregate (`getGroupAggregates`, one
  statement, CTE + window partition) and one mapping (`toGroupSummary`), shared by the per-product
  summary and the new `listGroupProducts`, so the figures cannot diverge. `GET /api/groups/products`
  (registered only, ahead of `/:id`) returns up to 1000 visible (`status <> REJECTED`) products by
  latest share in the caller's *current* groups; `gtin: string | null` rides on the product embedded
  in own ratings through the same `select`.
- **Device:** `groupProducts` cache doc + `lib/offline/group-products.ts` refresh (≤ once a minute,
  forced after join/share/unshare/leave/kick/delete, never throws into its caller); optional
  `product.gtin`; one `resolveProductId` over opened products → own ratings → group products.
  Leaving writes the doc without that group, marks it excluded, and that exclusion masks stale
  per-product summaries (including `top` names) too.
- **P6-004:** `components/groups/product-ratings-summary.tsx` is the overview card — own rating,
  group rows by name, quieter Everyone row, "Update my rating" / "Rate this product" opening the
  editor inline below; `product/[id].tsx` 1225 → 1135 lines, category row moved to
  `components/rating-category-field.tsx`.
- **Home:** `components/home/rated-list.tsx` renders Mine and Groups from one matcher/sorter
  (`features/home/rated-products.ts`), 30-card pages with Show more; `index.tsx` 992 → 756 lines.

## Test results (commands run this review)

| Command | Result |
|---|---|
| server `typecheck` / `lint` / `test` | exit 0 / 0 / 0, all suites passed |
| `TEST_DATABASE_URL=…breadsheet_p6002c_test npm --prefix server run test:db` | exit 0, 12 files / 98 tests (1001-product cap test 343 ms) |
| bread-sheet-app `typecheck` / `lint` / `test` | exit 0 / 0 / 0, 68 suites / 861 tests |
| `test:e2e` / `test:maestro` | not run — e2e skipped for this review; no camera/scan code, Maestro not provisioned |

No fresh `EXPLAIN` (the test DB is wiped after `test:db`); the 1001-product db test at 343 ms shows
no index is needed — the only access path is `GroupMember(userId)` → `RatingShare(groupId)` → `Rating(id)`.

## Acceptance criteria

**P6-004** — each line verified by jest against the rendered screen: overview with own
score/comment/last update and no editor [`product-screen.test.tsx`]; group-only overview with "Rate
this product" [`product-screen-offline.test.tsx`]; editor-first when nothing is rated; inline
expand, no navigation, overview still visible; average/count and P6-002-gated `top` (db test);
anonymous Everyone row; empty group omitted; offline overview with "Not synced yet" in the card;
`Math.round(average * 2) / 2` (8.26 → 8.5). Two-column layout, `focusRating=1` bypass and the 1 s
cap on the summary wait are in place.

**P6-016** — never-opened device resolves a barcode from own-rating and group data offline, and not
after that group is left [`product-gtin-resolver.test.tsx`]; Groups scope, Best, seed categories and
barcode prefix on a cold offline cache [`home-screen.test.tsx`, plus the e2e spec added]; prefix ≥ 4
digits, digits only, `startsWith` (no regex over input), shared by both lists; sort persisted per
user across a cold restart, newest first on ties; member categories never leave the server
(`listGroupProducts` selects only `suggestedCategory`); leaving removes the group at once offline.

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

## Design & usability

- Home shows a group's raw average to one decimal (`components/home/rated-list.tsx:173-175`, 8.3)
  where the overview rounds it to 0.5 (8.5, P6-004) — same figure, two readings.
- The Groups scope has no loading branch (`rated-list.tsx:136`), so a cold open paints "Nothing
  shared yet…" until the disk read lands. `product/[id].tsx:745` says "Details load when you're
  online." while the first online response is still pending; `product/[id].tsx:140` starts the 1 s
  timer with no cleanup.
- Looked at: overview hierarchy (group rows, then Everyone at 0.75 opacity), sort control beside the
  heading (wraps, ≥44 dp segments, text wraps at large fonts), Groups card accessible name.

TICKET-P6-016's text was added to `FEATURES.md` on this branch (it was not on `main`); this review
ticked both tickets' boxes; Bruno requests and `docs/architecture/*.md` were updated.
