# TICKET-P9-017 Findings — Layouts for Foldables and Tablets

**Verdict: BLOCKED** (reviewer, branch `agent/P9-017`, base `main`). Frontend-only; `server/` untouched.
The layout work is sound and well-evidenced. The blocker is `components/taste-slider.tsx`, rewritten by this
ticket: its measured width is unreachable (F1), its test asserts states the code can't produce (F2), and as
shipped it overflows the product screen's rating column across the whole medium class (F3).

## What was done
`useWindowClass()` (`hooks/use-window-class.ts:23-24,76-89`) is the single breakpoint source; three style-only
primitives (`CenteredColumn`, `ResponsiveGrid`, `useSheetDialogStyle`); side rail via `tabBarPosition:'left'`
+ `tabBarVariant:'material'`; product two-column; group-detail split at expanded; scan viewfinder by shorter
side with controls beside it in landscape; `plugins/withFoldSafeConfigChanges.js` (`density`);
taste-slider track measurement.

## Test results — what I actually ran
| command (in `bread-sheet-app/`) | exit | observed |
|---|---|---|
| `npm run typecheck` | 0 | app + test tsc projects clean |
| `npm run lint` | 0 | expo lint (incl. `plugins/**`) + `eslint scripts` clean |
| `npm test` | 0 | 65 suites / 808 tests pass, incl. `plugins/withFoldSafeConfigChanges.test.js` |
| `npx expo config --type introspect --json` | 0 | MainActivity `android:configChanges=…\|smallestScreenSize\|density`, `screenOrientation="portrait"`; Info.plist iPhone portrait+upside-down, `~ipad` all four |
| `test:e2e`, `test:maestro`, server checks | — | `not_run` (coordinator instruction; no local Supabase; Android SDK/Maestro absent per known env; no server change) |

The plugin is proven end-to-end, not just unit-tested: introspect runs the real `withAndroidManifest` mod
chain and shows `density` appended with every other category intact.

## Blocking findings
- **F1 — `components/taste-slider.tsx:287-290` (`containerStretch`) cannot do what its comment claims.** The
  slider's own `container` (`:276-280`) has `alignItems: 'center'`; `containerStretch` only sets
  `alignSelf`/`width`, so `stepperRow` (`:182-185`, style `:312-316`, no width) still shrink-wraps. Its
  `onLayout` reports `40+12+trackWidth+12+40 = 92 + trackWidth`, and `onStepperRowLayout` (`:66-72`) computes
  `available = rowWidth - STEPPER_CHROME_WIDTH = trackWidth` — a fixed point. `trackWidth` is 280 at **every**
  window size, so the medium/expanded measurement path is dead code.
- **F2 — `components/taste-slider.test.tsx:73,81` fabricates layout widths** (500 → 396, 300 → 220) this
  component's flex tree cannot produce, so both assertions enshrine states the code can never reach and pass
  regardless of the code. The 220 case also encodes F3: a 300dp row with a 220dp track needs 92+220 = 312dp.
- **F3 — the slider overflows the product screen's rating column across medium.** At 673×841 (a brief check
  size): ~593dp after the ~80dp rail, two `flex:1` columns (`product/[id].tsx:962-978`) ≈286dp each, minus
  `ratingSection`'s `padding: 20` (`:1028-1032`) ≈246dp. The stepper row needs 92+280 = 372dp as shipped, and
  still 312dp if only F1 were fixed, because `MIN_TRACK_WIDTH = 220` is clamped *up* (`:47`, `:70`) instead of
  against the space available; `labelsRow` is pinned to `{width: trackWidth}` (`:263`). ~126dp of spill, ±
  buttons and 0/5/10 labels outside the card, for every window from 600dp to ~800dp. **Simplest fix: revert
  the taste-slider change** — the brief never asked for a wider slider (the product criterion is side-by-side
  plus a visible form), reverting drops the F2 test too and makes compact identity automatic. If kept: give
  `stepperRow` `width:'100%'` (or drop the container's `alignItems:'center'`) and floor the track at ~120dp.

## Notes — not blocking, cheap to fold into the same fix cycle
- **The group-detail "remount exception" is not a real risk; the docs overstate it.** The two moved blocks
  (`group/[id].tsx:407-443` invite code, `:445-469` leave/delete) hold no local state — all they render is
  parent state (`:96-105`). The rename `TextInput` lives in the `FlatList` header (`:491-526`) at every width,
  is controlled by `renameValue` (`:97`), and is never one of the moved blocks, so crossing 840dp cannot lose
  a half-typed rename; the screen's dialogs are native `Alert`s (`lib/confirm`), not tied to the tree, so an
  open confirm survives too. No layout restructuring needed — just correct `FEATURES.md:2029-2032`,
  `CLAUDE.md` and `docs/architecture/frontend.md`.
- `product/[id].tsx:580` hardcodes `maxWidth={900}` — a second copy of `GRID_CONTENT_MAX_WIDTH`
  (`hooks/use-window-class.ts:31`) used by the other three grids; import the constant.
- `app/(tabs)/groups.tsx:511` passes `minCardWidth={260}` where the brief says 280 and the other grids use the
  default; use the default or say why.
- `components/responsive/responsive-grid.tsx:46` keys the item wrapper by index, discarding the caller's
  `key={entry.id}`; a refresh/reorder then remounts cards. Pass the child's own key through.
- Empty style objects kept only to hold a comment: `group/[id].tsx:642`, `product/[id].tsx:962-978`,
  `scan.tsx` `viewfinder: {}`.
- Docs tell the same story four times (`CLAUDE.md`, `docs/architecture/frontend.md` +158 lines,
  `FEATURES.md:2005-2053`, this doc) — keep the architecture section, cut the rest to pointers.
- `FEATURES.md:2057-2058` can't have both "2-column at ≥600dp" and "never narrower than minCardWidth": with
  the rail, `gridColumns(520, 280, 3) === 1` at a 600–639dp window. The code follows the min-width rule
  correctly; the AC should say "from ~640dp".

## Simplicity & maintainability
One hook, one grid, one dialog style, one centred column; no duplicated breakpoints (grepped literal
600/840/560/480 across `app`/`components`/`hooks` — none outside the hook and the `900` above). ~1.1k lines
of app code is proportionate for a cross-cutting layout ticket; the taste-slider rewrite (~93 lines + test)
is both out of brief scope and broken, so removing it is the simplest design. Comments and the plugin header
are long but each records a non-obvious cause (360dp drawer, missing `density`).

## Design & usability
No images seen — pixels left to the coordinator's emulator pass. Structurally fine: ~80dp rail (not the 360dp
drawer), 480dp centred dialogs, scan controls in the existing right-hand dim strip (`scan.tsx:477-488`;
`bottom: undefined` genuinely clears the compact anchor, asserted in `scan-screen.test.tsx`). Look on device
at: the product screen at 673dp once F3 is fixed (two ~286dp columns may feel cramped), and the group-detail
admin panel's `paddingBottom: 40` inside a 16dp-padded panel (`group/[id].tsx:645-646,659`). Compact
pixel-identity is structural only (maxWidth never binds; `ResponsiveGrid` adds a 100%-wide box around cards
that bring their own margins) — not executed, needs the screenshots.

Emulator/screenshot-only criteria, **left unticked**: compact pixel-identity; grid columns per class; product
form visible without scrolling; group detail side by side at ≥840dp; forms centred; sheets as dialogs; rail
share of the window; scan frame sizing and landscape controls; a real fold/unfold not restarting the Activity;
`rotate 1` not turning a slab phone.

## Open questions for the next fix cycle
1. Taste slider (F1/F2/F3): revert it, or fix the stretch and drop the clamp-up floor? (Recommend revert.)
2. Correct the group-detail remount wording in `FEATURES.md` / `CLAUDE.md` / `frontend.md`?
3. `minCardWidth={260}` on the groups list: keep with a justification, or back to the brief's 280?
4. Fold the notes above (`900` literal, index keys, empty style objects, doc trim) into the same pass?
