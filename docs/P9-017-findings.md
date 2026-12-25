# TICKET-P9-017 Findings — Layouts for Foldables and Tablets (review 2)

**Verdict: BLOCKED.** The first review's three blockers are fixed and the layout work is sound, but one
owner requirement was dropped by the implementer, not by the owner: `density` is gone from
`configChanges`, so on a foldable whose inner/outer density differs Android **recreates the Activity** and
RN restarts — the exact "lose half-typed state on fold" case the ticket exists to prevent. That, and the
second AC the implementer rewrote, are product decisions, not code ones.

## First review — all resolved
- **F1/F2/F3** (taste-slider): reverted — `components/taste-slider.tsx` is byte-identical to `main`,
  `taste-slider.test.tsx` deleted; compact is back to the literal 280 dp track.
- Notes: `maxWidth={GRID_CONTENT_MAX_WIDTH}` (`product/[id].tsx:587`); groups grid back on the 280 dp
  default; `ResponsiveGrid` keeps the children's own keys via `Children.map` (`:23`) with a reorder test;
  docs cut to one architecture section + one CLAUDE.md paragraph.

## Test results — what I actually ran (in `bread-sheet-app/`)
| command | exit | observed |
|---|---|---|
| `npm run typecheck` | 0 | app + test tsc clean |
| `npm run lint` | 0 | expo lint + eslint scripts clean |
| `npm test` | 0 | 64 suites / 819 tests pass |
| `npx expo config --type introspect --json` | 0 | `configChanges="keyboard\|keyboardHidden\|orientation\|screenSize\|screenLayout\|uiMode\|smallestScreenSize"` — **no `density`** |
| `test:e2e`, `test:maestro`, server | — | `not_run` (coordinator; no Supabase; SDK/Maestro absent; `server/` untouched) |

## Blocking — O1: `density` / Activity restart (owner decision)
- Brief: "Prove `configChanges` covers folding (size, smallest size, **density**) so the activity isn't
  restarted: a typed comment, chosen score, open sheet and scroll position survive fold, unfold, rotate."
  Ticket Goal: "never losing in-progress state ... when the window crosses a size boundary mid-session".
- Shipped: no plugin (`plugins/` gone, `app.json:33-60` has none) and introspect confirms `density` is
  absent. `CLAUDE.md:117` / `docs/architecture/frontend.md:946-949` say the restart "must" happen (with
  `density` handled, RN kept the old scale and clipped) — a real finding, but it buys the clip at the
  price of the restart: size changes no longer restart (good), a density change does, and nothing in the
  diff persists a draft (`product/[id].tsx`, `manual-barcode-sheet.tsx` keep it in `useState` only), so
  the screen, the typed comment and the scroll position go with it.
- The implementer rewrote the AC that required this (`FEATURES.md:2027`, formerly "does not restart the
  Activity ... `android:configChanges` carries `density`") and deleted the plugin's unit test; nothing
  covers the behaviour either way now.
- **Ask:** owner decides which half wins. If the restart is accepted, say so in the ticket and have the
  emulator check fold on a device whose inner/outer density differs (Pixel Fold does); if not, keep
  `density` and fix the stale scale another way.

## Blocking — O2: the product AC was narrowed by the implementer
- Brief: "photo + details left, rating form right **from medium**". Stripped: `FEATURES.md:2011` now
  says "From 720dp"; code at `product/[id].tsx:57` (`SIDE_BY_SIDE_MIN_WIDTH`). The reason is sound — the
  rating column needs 372 + 40 dp (`:50-53`) and a 600 dp window minus the ~80 dp rail cannot hold two
  columns — but the coordinator/owner should confirm the deviation, not the implementer.

## Explicitly asked: the group-detail remount — judged safe, no change needed
The two moved blocks (`group/[id].tsx:399-446` invite code, `:437-460` leave/delete) hold no local state;
the rename `TextInput` (`:483-518`) sits in the `FlatList` header and is never moved, and confirmations
are native `Alert`s (`lib/confirm`). `group/[id].test.tsx:420-455` proves a rename draft survives
673→841. No simpler layout-only design exists: those nodes need a different parent and rendering them
twice would duplicate `testID`s.

## Blocking — F1: compact (fit-to-screen) regression in the groups list
`app/(tabs)/groups.tsx:511` passes `gap={SPACING.sectionGap}` (12) regardless of `compact`, while
pre-ticket the gap lived on `styles.section` (`:556-561`) where `compactStyles.section` cut it to
`SPACING_COMPACT.tightGap` = 4 (`:624-625`). The sibling call site does it right —
`add-custom-product.tsx:475` uses `gap={compact ? SPACING_COMPACT.sectionGap : SPACING.sectionGap}`. On a
<600 dp phone in the compaction band every group row gains 8 dp: not pixel-identical (`FEATURES.md:2007`)
and it re-opens the marginal scroll P5-006 closed. One-line fix.

## Notes (not blocking)
- `e2e/responsive-resize.spec.ts:3` still says "the Android plugin separately keeps the Activity alive".
- `sheet-dialog.ts:15` returns `{}` at compact while `CLAUDE.md:117` says "give both states the same
  properties". That rule came from the scan tab's `bottom: undefined` (`scan.tsx:461`); if it is a real RN
  rule, `product/[id].tsx:950-961` and `group/[id].tsx:632-635` add/remove keys the same way. Narrow the
  doc sentence or apply it everywhere.
- `FEATURES.md:2009-2010` ("2-column (3 at ≥840dp) ... never narrower than `minCardWidth`") cannot both
  hold: with the ~80 dp rail and 32 dp page margins, 2 columns need ≈680 dp of window and 3 need ≈960 dp.
  The code follows the brief (card ≥ 280 dp); the sentence doesn't.
- `manage-categories.tsx:145-148`: a 4-line comment pointing at this findings doc, rewritten each review —
  the reason belongs in the architecture doc.

## Simplicity & maintainability
One hook, one grid, one dialog style, one centred column; no duplicated breakpoints in `app/`/`components/`
(grepped 600/840/560/480 — only the hook; `720` sits in `product/[id].tsx:57`, which the CLAUDE.md line
"instead of adding their own breakpoints" doesn't allow for). No dead code found; the ~1k-line app diff is
proportionate, and deleting the plugin + its test (−130 lines) is the right simplification if O1 is agreed.

## Design & usability
No images seen (coordinator checks the emulator). Structurally: scan controls stay in the right-hand dim
strip (`scan.tsx:452-467`), sheets capped at 480 dp, product columns split only at 720 dp so neither is
squeezed. Look on device at: the rail width beside Home, and the 360 dp `adminPanel` cap on an 840 dp window.
