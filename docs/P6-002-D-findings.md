# TICKET-P6-002 Findings — Slice D (sharing in the app + three server additions)

**Verdict: BLOCKED.** One blocker: the committed Playwright spec `e2e/groups.spec.ts` cannot pass
against this branch — CI runs it (`.github/workflows/test.yml:280`). Everything else checks out.

## What was implemented (reviewed `git diff agent/P9-017...HEAD`)
- **Server.** `sharedGroupIds` on `GET /api/users/me/ratings` and the `POST /api/ratings` response via
  `RATING_INCLUDE.shares` (one query, no per-rating read; POST re-reads after auto-share). Optional
  `shareGroupIds` on create reuses `evaluateAutoShareOnCreate`'s locking statements (`shareService.ts:26-55`)
  — `[]` shares with nobody, unknown/left ids dropped silently, ignored on update and for guests.
  Activity `product.image` goes through `resolveImageUrl`. Backend doc + both Bruno files updated.
- **App.** Group page split into Activity / Members / My sharing (`group/[id].tsx` 638 → 146 lines);
  Members is a pure extraction (only page-level states and the `CenteredColumn` wrapper moved). Product
  screen gets the sharing line + sheet and the summary card; outbox carries `shareGroupIds`;
  `rating-card.tsx` extracted from Home. `docs/architecture/frontend.md` updated.

## Privacy walk — "a group sees a rating only if you share it there"
- New rating untouched → `shareGroupIds` omitted → the server's policy decides; the preview recomputes
  with the chosen category, and a `CATEGORIES` rule can never match a category the user does not have
  yet (new/seed), so preview and the server's `finalCategoryId` agree. Changing category updates the
  preview; an explicit choice then overrides the preview, and the same list is what is sent.
- Touched → the explicit list is sent, `[]` included (`shareFields` keeps `[]`); a group left/deleted in
  between is dropped server-side, never a 400 or a leak.
- Queued: `[]` survives (`??`, not `||`, `outbox.ts:135`), an earlier unsent choice survives a later edit
  that omits it (same line + `outbox.test.ts`), the preview reads the queued choice back, replay sends it
  unchanged, and `sameIntent` includes it so a reshuffle re-queues.
- Existing rating: switches act online only via PUT/DELETE; failure clears the pending flip and shows the
  error (tested), nothing queued. Group-tab settings, per-rating and bulk shares revert the same way.
- Notes (not blocking): omit-by-default means an offline-queued rating replays against the policy *at
  replay time*, so a stale or elsewhere-changed cache can disagree with the outcome; and after an
  upgrade cached ratings lack `sharedGroupIds`, so an existing shared rating reads "Not shared with a
  group" (`use-product-sharing.ts:23`) until the ratings list revalidates.

## Membership, errors, caches
- Members behaviour unchanged (side-by-side panel intact); the old tests now open the Members tab and
  pass. `403 not_a_group_member` behaves as before on the group page and now also drops the group's
  Activity cache (`dropGroupFromCaches`); on the product sheet it reverts the switch, drops the group and
  refreshes. Leave/delete remove Activity; share/unshare rewrites the ratings cache and drops the
  affected products' summary caches; account switches are guarded by `getActiveCacheUser()`.

## Simplicity & maintainability
- Good reuse: `SharingButton`/`SharingSwitch`, `features/groups/sharing.ts`, `useSheetDialogStyle`,
  `useCachedResource`, `confirmAction`, the extracted rating card. No new dependency.
- Minor, non-blocking: "share → rewrite ratings cache → refresh summary → 403 cleanup" exists twice
  (`hooks/use-product-sharing.ts:34-50`, `components/groups/group-sharing.tsx:85-100`);
  `saveSettings` hand-writes two caches (`group-sharing.tsx:71-77`); `GroupActivity`'s
  `more?.first === data` identity trick (`group-activity.tsx:31`) has no comment saying a refresh is
  what resets paging.

## Design & usability
- "Chosen categories" with zero categories says "Choose at least one category." and offers no chips —
  a dead end (`group-sharing.tsx:118-129`).
- Queued ratings show in "Your ratings" with the switch off and disabled even when the queued
  `shareGroupIds` would share them (`overlayQueuedIntent` doesn't carry the field) — the one place the
  list disagrees with what will be sent.
- "Share all" is a confirm away from sharing everything, and there is no bulk unshare.

## Test results (real runs, this workspace)
| command | exit | observed |
|---|---|---|
| `npm --prefix server run typecheck` | 0 | clean |
| `npm --prefix server test` | 0 | 55 files / 777 passed, 76 DB tests skipped |
| `TEST_DATABASE_URL=… npm --prefix server run test:db` | 0 | 12 files / 96 passed, real Postgres |
| `npm --prefix bread-sheet-app run typecheck` | 0 | app + test tsc clean |
| `npm --prefix bread-sheet-app run lint` | 0 | expo lint + eslint scripts clean |
| `npm --prefix bread-sheet-app test` | 0 | 64 suites / 830 tests passed |
| `test:e2e` / `test:maestro` | — | not_run (scope: skip e2e/maestro; no camera/scan diff) |

## Blocking — B1: `bread-sheet-app/e2e/groups.spec.ts` no longer passes
- After creating (or joining) a group the app opens the detail on **My sharing**
  (`app/(tabs)/groups.tsx:173`, `app/(app)/group/[id].tsx:29`). Every testID the spec then waits on or
  clicks — `group-detail-screen` (`:146`), `group-detail-name` (`:147`), `group-detail-code`
  (`:148`, `:157`), `group-detail-share-code` (`:151`), `group-detail-regenerate` (`:157`),
  `group-detail-leave` (`:161`) — is rendered only by `components/groups/group-members.tsx`
  (lines 350, 404, 287, 293, 300, 323), which is mounted only on the Members section. The spec never
  taps `group-tab-members` (`app/(app)/group/[id].tsx:22`), so it times out at line 146.
- Repro: `npm --prefix bread-sheet-app run test:e2e -- groups.spec.ts` (needs the local Supabase stack
  CI starts at `test.yml:215-276`); the failure is static — the selector does not exist on that tab.
- Fix: click `group-tab-members` after the detail opens, before line 146; stub
  `GET /api/users/me/categories` so the My sharing tab seen first doesn't fire a real request.
