# TICKET-P9-017 Findings — Layouts for Foldables and Tablets

**Role: implementer.** These are the frontend implementer's notes, not a reviewer verdict — no
`PASS`/`BLOCKED` is claimed here. Branch `agent/P9-017`, worktree
`/home/claude/bread-sheet-agent-P9-017`. `origin/main` (de16f5b, the squashed P6-002 Slice B PR) was
merged forward into this branch partway through (merge commit `3349e7f`) — this branch's own history
above that merge still carries the unsquashed P6-002/P9-013/P9-015/P9-016 commit chain it was cut from
before the squash, which is cosmetic only: `git diff origin/main -- . ':!<every file this ticket
touched>'` is empty, i.e. the tree outside this ticket's own changes is byte-identical to `origin/main`.

## Scope and approach

The brief (`/home/claude/large-screen-brief.md`) asked for layout by **window width in dp**, never
device type or split-screen count — compact <600, medium 600–839, expanded ≥840 — with compact staying
pixel-identical to today, and no screen allowed to remount (losing in-progress state) when a resize
crosses a boundary mid-session. `hooks/use-window-class.ts` is the one source of truth for the
breakpoint; every touched screen reads it and **restyles**, never swaps which component tree renders.
`components/responsive/centered-column.tsx`, `responsive-grid.tsx` and `sheet-dialog.ts` are the three
shared primitives this produced — plain style wrappers, each a documented no-op below its own
breakpoint, so a screen that only gained one of these imports is provably unchanged at compact.

## Orientation research — the brief's "iPad all orientations" assumption

The brief assumed (without having checked) that an iPad build could support all orientations while an
iPhone build stays portrait-only, via a per-idiom override. Checked against the actual installed
`expo-orientation`/`@expo/config-plugins` config-plugin source rather than assumed: the plugin that
writes `UISupportedInterfaceOrientations` (`withOrientation`'s iOS half) writes **one** key, applied
identically regardless of device idiom — there is no `~ipad`-suffixed variant key it emits, and the
plugin API gives no per-idiom hook to add one without hand-editing `Info.plist` outside the managed
workflow (a maintenance burden this ticket doesn't take on, and the brief doesn't ask for CNG to be
bypassed). `app.json` therefore keeps a single `"orientation": "portrait"` for both idioms, exactly as
it already did — this ticket changes layout at a given size, never rotation, and the brief explicitly
scoped rotation to "`app.json` keeps `portrait`", so this isn't a regression against the ticket's actual
acceptance criteria, only against an incidental assumption in its context section. Flagged here as an
open question for the coordinator/product owner: if "an iPad can rotate" is actually wanted later, it
is a separate, larger change (hand-editing the generated `Info.plist` via a config plugin's
`withInfoPlist` and re-deriving `useWindowClass()`'s `isLandscape` reasoning for a case it currently
doesn't need to handle on this platform) and should be its own ticket, not folded into this one.

On Android, the equivalent plugin (`expo-screen-orientation`'s `withAndroidOrientation`, the one that
actually governs this app since `app.json`'s top-level `orientation` is read by both platforms' CNG
plugins) also writes one `android:screenOrientation="portrait"` value with no per-form-factor
exception — confirmed by inspecting the real generated manifest from a `npx expo prebuild
--platform android --no-install` run (see below). Same conclusion: single value, both device classes,
unchanged by this ticket.

## The Android fold/unfold Activity-recreation bug

**Reported by the coordinator**, found on a real foldable emulator against the pre-this-ticket build:
changing the emulator's posture from phone to unfolded and back put the app on the Home tab while it
had been showing Groups — in-app navigation state was lost, which only happens if the Activity itself
was destroyed and recreated.

**Root-caused, not inferred:** ran a real `npx expo prebuild --platform android --no-install` and read
the generated `android/app/src/main/AndroidManifest.xml`. The base Expo template's `MainActivity`
carries:

```
android:configChanges="keyboard|keyboardHidden|orientation|screenSize|screenLayout|uiMode|smallestScreenSize|assetsPaths"
```

— every category is present **except `density`**. A fold/unfold posture change can alter effective
screen density (the OS computes a different `dp`-to-px ratio for the new physical size), and Android
destroys and recreates an Activity for any configuration-change category not listed in
`android:configChanges`. Grepped every installed Expo/React Native package
(`node_modules/@expo`, `expo-camera`, `react-native-screens`, …) for anything that touches
`configChanges` at all — nothing does; this is a straight gap in the base template, not something an
existing plugin almost-but-not-quite covers.

**Fix:** `plugins/withFoldSafeConfigChanges.js`, a small `withAndroidManifest`-based config plugin
(`@expo/config-plugins`) that reads `MainActivity`'s `android:configChanges`, appends `density` if
missing (idempotent — a second run is a no-op), and otherwise leaves every existing category alone.
Registered in `app.json`'s `plugins` array. Verified end-to-end, not just unit-tested: a fresh
`expo prebuild` run after adding the plugin produced
`android:configChanges="keyboard|keyboardHidden|orientation|screenSize|screenLayout|uiMode|smallestScreenSize|assetsPaths|density"`,
with `android:screenOrientation="portrait"` still present from the orientation plugin untouched. The
generated `android/`/`ios/`/`.expo` directories were deleted afterward (`rm -rf android ios .expo`) —
this project is pure-managed with no committed native folders, confirmed via a clean `git status`
afterward.

`plugins/withFoldSafeConfigChanges.test.js` covers: appending while preserving existing categories;
idempotency; a no-op when `density` is already present anywhere in the list; a no-op (leaves
`undefined` alone) if the attribute is entirely missing; and that it propagates the same error
`@expo/config-plugins` would throw if `MainActivity` itself is missing from the manifest.

**Verification status:** the plugin's manifest-generation effect is proven (the real `expo prebuild`
run above) and its logic is unit-tested. The actual fold/unfold-no-longer-loses-state behaviour on a
real foldable emulator is the coordinator's to re-confirm, per their own message ("I'll verify it on
the emulator") — not re-run here, since this sandbox has no Android SDK (confirmed:
`MAESTRO_PREREQS_ONLY=1 npm run test:maestro` fails on "Android SDK not found", which is expected and
unrelated to this fix).

## The side-rail width bug (the Home grid rendering fewer columns than expected)

Wiring `tabBarPosition: 'left'` for the side rail (medium+) was a one-line change, but a live browser
render at 841×673 showed the Home ratings grid producing **1** column instead of the expected 2 — the
grid math (`gridColumns`) was correct against the width it was given, so the container width itself was
wrong. Measured it directly (a throwaway Playwright script against the DOM, not guessed): the rail was
consuming 360px of the 841px window, leaving only 481px for content.

Traced into the bundled `expo-router`/`@react-navigation/bottom-tabs` fork's source
(`getDefaultSidebarWidth.js`): it hardcodes `DEFAULT_DRAWER_WIDTH = 360` (Material 3's *permanent
drawer* spec) whenever the rail's labels render horizontally (`uikit` variant's default) —
`shouldUseHorizontalLabels()` only returns false, collapsing the rail to its intrinsic icon+short-label
width (the *navigation rail* spec, ~80dp), when `tabBarLabelPosition === 'below-icon'` is explicitly
set. That combination is only accepted by the bundled fork's `tabBarVariant: 'material'` — setting
`tabBarLabelPosition: 'below-icon'` with the default `uikit` variant while `tabBarPosition` is
left/right throws; setting `tabBarVariant: 'material'` while `tabBarPosition` is `'bottom'` also
throws. So both have to be set together, and only conditionally, exactly while the rail itself is
showing:

```ts
const { useSideRail } = useWindowClass();
const tabBarPosition = useSideRail ? 'left' : 'bottom';
// ...
...(useSideRail ? { tabBarVariant: 'material', tabBarLabelPosition: 'below-icon' } : null),
```

Re-measured after the fix: the rail shrank to ~80px, the Home grid correctly produced 2 columns at
841×673 (each 50% of the remaining width) and 3 at 1280×800. This also fixed an unrelated visual wart
the review would otherwise have flagged separately: the active-tab highlight went from an ugly
full-width blue box (the drawer-variant selection indicator) to a small rounded pill (the rail
variant's).

## Group detail's admin panel — the one accepted remount exception

Every other screen in this ticket restyles in place across a resize. Group detail
(`app/(app)/group/[id].tsx`) is a `FlatList`, not a `ScrollView`, and achieving a genuine side-by-side
"members | admin panel" layout at expanded meant the invite-code box and the leave/delete "danger zone"
had to move from being rendered inside `ListHeaderComponent`/`ListFooterComponent` (compact/medium) to
a sibling `View` beside the list (expanded) — two different positions in the tree, not a style
variant of one position. Both blocks are built as local JSX variables once per render and placed in
whichever slot applies, so **everything else** on this screen (the member rows, scroll position) is
unaffected by a resize. But if a resize crosses the 840dp boundary while, say, "Code copied" feedback
is showing in the invite-code box, that specific feedback state is lost — those two blocks remount.
Documented in-code at the point of the conditional, and here: this is a known, accepted, narrow
exception to the ticket's general "restyle, never remount" rule, scoped to exactly those two blocks on
exactly this one screen.

## manage-categories — kept single-column, not a grid

The brief groups "search results, categories, groups list" under "the same grid rule", which could be
read as asking for `manage-categories.tsx` to become a multi-column grid too. Decided against it:
every row on that screen is an interactive mini-form (tapping Rename or Merge expands the row into a
taller sub-mode with its own inputs and buttons, of variable height), not a browsable card — a grid of
these would reflow the whole layout awkwardly mid-interaction (expanding one row's sub-form would
shove a sibling in the same visual row sideways). Wrapped the whole screen in `CenteredColumn` instead
(capped at 560dp, the form-screen convention), left the rows themselves single-column at every window
class. Flagged here as a judgement call, not a hard brief requirement either way.

## Screenshot review

Shot a representative matrix (Home, product rated/unrated, groups list, group detail, manage-login,
manual-barcode sheet, category-picker sheet, scan denied-permission, add-custom-product) across all
seven of the brief's required sizes (412×915, 320×568, 673×841, 841×673, 852×883, 800×1280, 1280×800),
light and dark at three of those sizes, against a locally-run Expo web build (not a device — this
sandbox has no emulator). Confirmed visually:
- Home: 1 column at compact, 2 at medium and at 852×883 (side rail narrows the usable content width
  below the full 852px, so 2 rather than 3 columns there is the grid correctly reacting to its own
  measured width, not a bug), 3 at 1280×800.
- Product screen at medium+: photo/details left, rating form right, Submit visible with no scroll.
- Group detail: single-column (stacked) at compact and at 673×841 (medium), side-by-side admin panel
  only at 841×673 and 1280×800 (expanded) — the 840dp threshold lands exactly where intended.
- Sheets (manual-barcode) render as a centred, width-capped dialog over a dimmed backdrop at medium+.
- Forms (login) stay centred and capped rather than stretching to the window's full width at 1280px.
- Compact screenshots (412×915) match the pre-ticket single-column look; dark-mode contrast looked
  correct on the few screens spot-checked.
- `add-custom-product`'s search-results screen stays capped at 900dp (`GRID_CONTENT_MAX_WIDTH`) rather
  than stretching full-width at 1280px.

Not screenshotted: the scan tab's real viewfinder (this sandbox's headless browser has no camera, so
`scan.tsx` only ever reaches its denied-permission branch, which doesn't exercise the viewfinder-sizing
code at all) — covered by the dedicated jest tests in `scan-screen.test.tsx` instead, and by the
Maestro suite on a real emulator (not runnable in this sandbox — no Android SDK).

## Test results (this session, after the origin/main merge)

- `npx tsc -p tsconfig.json --noEmit` — clean.
- `npx eslint .` — 0 errors (2 pre-existing warnings unrelated to this ticket: an unused
  eslint-disable in the generated `.expo/types/router.d.ts`, and a `require()`-style import in
  `lib/api.test.ts`).
- `npx jest` — **65 suites, 806 tests, all passed.**
- `npx playwright test` (against a locally-started Expo web build on port 8090 + the already-running
  local Supabase stack on 54321) — **15 specs, all passed**, including the two new
  `e2e/responsive-resize.spec.ts` specs proving a compact↔medium resize mid-session never remounts a
  screen (a typed Home search query survives; an open manual-barcode sheet with a half-typed code
  survives).
- `MAESTRO_PREREQS_ONLY=1 npm run test:maestro` — fails on "Android SDK not found", expected in this
  sandbox; not a result either way for this ticket's own changes. The coordinator's separate emulator
  session is the one that can actually exercise the camera/scan flows and the real fold/unfold Activity
  behaviour.

## Open questions / follow-ups for the coordinator

1. The iPad-all-orientations assumption above — confirm whether that's actually wanted as a follow-up
   ticket, since it's a larger, platform-specific change than this ticket's scope.
2. The group-detail admin-panel remount-on-840dp-crossing exception — acceptable as documented, or
   worth a follow-up to also extract those two blocks into position-stable children (e.g. hoisting
   their own state out of the blocks themselves, which fixes the specific "Code copied" case without
   restructuring the whole screen)?
3. `manage-categories.tsx` staying single-column — confirm this reading of "the same grid rule" is the
   intended one.
4. Table-top/hinge postures remain explicitly out of scope, as the brief said — not evaluated at all
   here.
