# TICKET-P6-002 Findings — Slice D (sharing in the app + three server additions)

**Verdict: PASS** (second review). The single blocker from the first review is fixed and the fix
cycle introduced no new problems. Reviewed `git diff agent/P9-017...HEAD`; P9-017 is in `main`.

## Previous blocker — fixed
- `e2e/groups.spec.ts:149` now taps `group-tab-members` before waiting on the Members-only testIDs,
  and stubs `GET /api/users/me/categories` (`:127`) and `GET /api/groups/e2e-group-1/activity` (`:128`)
  so the My-sharing / Activity tabs seen on the way don't fire real requests. Coordinator reports the
  full 15-spec suite green on this commit; e2e was not re-run here (out of scope for this role's run).

## Privacy walk — "a group sees a rating only if you share it there"
- **New rating, groups loaded (fresh or cached):** `shareGroupIds` is always sent and is exactly the
  rendered set (`use-product-sharing.ts:21-22`, `product/[id].tsx:422`). A stale `autoShare` setting,
  a category swap or an offline queue therefore cannot share more than the screen showed. `[]` is
  preserved (`shareFields` keeps an empty array; `outbox.ts` uses `??`); ids of groups left/kicked
  in between are dropped server-side. Tests: `product-screen-offline.test.tsx:391-407` (cached
  policies / cached empty list / unknown groups), `product-screen-categories.test.tsx` (category
  chosen → the list for that category).
- **Existing rating:** unchanged — `shareGroupIds` is `undefined` (`use-product-sharing.ts:22`), the
  server ignores it on update, and the switches still act online-only through PUT/DELETE, reverting
  and reporting the error.
- **Residual (non-blocking, accepted by the fix assignment):** when the caller's groups were *never*
  loaded (`groupsKnown` false) the field is omitted and the server's policy decides while the screen
  shows no sharing line. Only reachable before the first groups read resolves, or when no read has
  ever succeeded; the outcome still follows the user's own settings.
- **Queued:** the outbox still carries `shareGroupIds` verbatim, a later queued edit keeps the earlier
  choice, and My sharing now shows the queued choice (`caches.ts:255`, `group-sharing.tsx:160`,
  `group/[id].test.tsx` "shows the queued sharing choice").

## Fix-cycle items 2–10
- Averages one decimal (`product-ratings-summary.tsx:17`), Everyone row hidden when
  `global.average == null` (`:32`), card hidden when nothing is left (`:14`). Tests:
  `product-screen-offline.test.tsx:409-421`.
- Summary card moved below the submit button, in the rating column, same padding as the form
  (`product/[id].tsx:952`); heading "Ratings".
- Sharing line: "SHARING" label in the category label style, left-aligned, 14/600 text style, chevron,
  44 dp target (`product-sharing.tsx:26-33, 56-57`).
- Group page: `GroupTitle` (name + Rename) sits above the tabs in every section
  (`group/[id].tsx:133-137`); "You're an admin · N members" stays in Members
  (`group-members.tsx:322`). Test covers all three sections.
- My sharing: `SegmentedControl` for the policy, `CategoryChipButton` chips (new shared component,
  also used by Home — net −50 lines there), 24 dp between sections (`group-sharing.tsx:169`), one row
  per rating with name + `ScoreBadge` + switch, outlined "Share all", "Share all <category>" only for
  categories present in the ratings (`:121,153`). "Chosen categories" with no categories explains
  itself instead of dead-ending (`:142`).
- `SharingSwitch`: 44 dp row, tap anywhere toggles, no size props on the Switch (`sharing-controls.tsx:24-38`).
- Done is primary, empty-Activity button outlined with the new wording (`product-sharing.tsx:47`,
  `group-activity.tsx:66-67`); activity cards now carry background + border (`group-activity.tsx:72`).
- Caches, 403 handling, Members behaviour, outbox, and the three server additions (`sharedGroupIds`,
  `shareGroupIds`, `resolveImageUrl` on activity) are untouched by the fix cycle and still covered.

## Simplicity & maintainability
- Fix cycle net-shrunk the code: chip row extracted to one component, `group-members.tsx` shed the
  title/rename block it shared with the route, `use-product-sharing` lost the `peekOutbox` special
  case (the queued choice now arrives through the rating overlay).
- Checked for duplication: share→cache→summary exists once per screen with different follow-ups
  (`use-product-sharing.ts:32-39` vs `group-sharing.tsx:95-105`) — similar shape, neither copies the
  other's error/403 handling. `saveSettings` writes two caches by hand (`group-sharing.tsx:81-87`).
  Both are small notes, not debt.

## Design & usability (read from the code, no screenshots this run)
- Card order puts the user's own score first — a first rating isn't anchored by other people's numbers.
- Sharing chips are ~29 dp tall (the established Home chip size); small for a primary decision, worth
  revisiting as a global chip change rather than here.

## Test results (real runs on this commit)
| command | exit | observed |
|---|---|---|
| `npm --prefix server run typecheck` | 0 | clean |
| `npm --prefix server test` | 0 | 55 files / 777 passed, 76 DB tests skipped |
| `TEST_DATABASE_URL=… npm --prefix server run test:db` | 0 | 12 files / 96 passed, real Postgres |
| `npm --prefix bread-sheet-app run typecheck` | 0 | clean |
| `npm --prefix bread-sheet-app run lint` | 0 | expo lint + eslint scripts clean |
| `npm --prefix bread-sheet-app test` | 0 | 64 suites / 837 passed |
| `test:e2e` / `test:maestro` | — | not_run here (coordinator ran 15 specs green; no camera/scan diff) |

## FEATURES.md
Every P6-002 box is already ticked on `main`; slice D had none left to tick, so no edit was made.

## Open questions
None.
