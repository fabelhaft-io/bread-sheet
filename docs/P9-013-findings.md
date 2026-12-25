# TICKET-P9-013 Findings — Four Bugs Found in Hands-On Testing of the Real Release APK

**Role: implementer.** These are the frontend implementer's notes, not a reviewer verdict — no
`PASS`/`BLOCKED` is claimed here. Branch `agent/P9-013` (cut from `origin/main`, later merged forward
once to pick up concurrent `main` work — see **Merge** below), worktree
`/home/claude/bread-sheet-agent-P9-013`.

All four bugs were found by hand against the real release APK (Android, API 37 emulator, Expo SDK
58, edge-to-edge) in the same testing pass, and are tracked together under one ticket because none of
them share a root cause or touched code.

## Bug 1 — keyboard covers input

**Current state before this branch:** several screens' `KeyboardAvoidingView` used
`behavior={Platform.OS === 'ios' ? 'padding' : undefined}`. Per
`KeyboardAvoidingView.js`'s own `render()`, an `undefined` `behavior` falls through to the
`default:` branch, which applies no adjustment at all — those screens did nothing whatsoever on
Android. Two screens (`product/[id].tsx`, `manage-categories.tsx`) had no `KeyboardAvoidingView` at
all. This app's Android build draws edge-to-edge, so the window no longer resizes around the
keyboard the way `windowSoftInputMode="adjustResize"` used to — `KeyboardAvoidingView` is the only
thing left raising the content.

**What was implemented:**
- A new shared `components/keyboard-avoiding-screen.tsx`: `KeyboardAvoidingScreen` (the component),
  `computeKeyboardAvoidingBehavior` (never `undefined` — `'padding'` on iOS, `'height'` on Android,
  matching every already-working screen in this codebase) and `computeKeyboardVerticalOffset` (pure
  core of the header-offset math, split out so it's unit-testable without rendering — this installed
  RNTL version has no `getByType`/`UNSAFE_getByType` to pull a `KeyboardAvoidingView` back out of a
  render tree).
- `keyboardVerticalOffset` compensates for a visible stack header: `KeyboardAvoidingView` compares
  its own *local* layout frame against the keyboard's *absolute* window coordinate, so a screen under
  a header under-shrinks by exactly the header's height unless told about it. `useHeaderHeight()`
  can't supply that number here — it reads `HeaderHeightContext`, which this app's `Stack`
  (`expo-router`'s fork of native-stack) never provides, so it throws on every screen in this app.
  `getDefaultHeaderHeight` (same library, exported from `expo-router/react-navigation`) is the
  context-free estimate of the same value — close enough that any remaining error is scrollable, not
  a whole header's worth.
- Applied across every screen/sheet with a `TextInput`, including the two that previously had no
  `KeyboardAvoidingView` at all.
- `hooks/use-fit-to-screen.ts` updated to ignore keyboard-driven viewport shrinkage when deciding
  whether to compact — the compaction decision latches on the last *uncompacted* content height, and
  a keyboard opening shrinks the available viewport the same way genuine overflow does; without this
  change a keyboard appearing could have been read as "content now fits, compact it", which is wrong
  for an unrelated reason to shrink.

**Tests:** `components/keyboard-avoiding-screen.test.tsx` (the component + both pure helpers),
`components/keyboard-avoiding-coverage.test.ts` (a structural audit — walks every screen/sheet source
file with a `TextInput` and asserts it imports and renders `KeyboardAvoidingScreen`, so a new screen
that forgets it fails CI rather than silently reintroducing the bug), `hooks/use-fit-to-screen.test.tsx`
(+3 tests for the keyboard-ignoring behaviour).

**This session's follow-up:** the coordinator flagged that the long "why Android needs this" doc
comment sat above `useTopInsetOrZero` (an unrelated small helper) rather than above
`KeyboardAvoidingScreen`, with a second, genuinely-floating doc comment stacked on top of it. Moved
onto the component it actually describes and cut down substantially (dropped `node_modules` file-path
citations and restated material already covered by the two helper functions' own doc comments).

## Bug 2 — offline recovery doesn't self-heal

**Required:** after connectivity returns while the app stays open, the rating outbox drains and
every offline indicator clears within ~30 s, with no user action; must not reintroduce the bugs PR
#249 fixed; must stay within the 100 req/15 min per-IP budget; must distinguish `NetworkError` (never
grow past the base ~30 s cadence) from 5xx/429 (must still back off per `backoffFor`).

**What was implemented (`hooks/use-outbox.tsx`, `lib/offline/outbox.ts`):**
- A self-rescheduling `setTimeout` poll loop (never a bare `setInterval`, which could overlap a slow
  request with the next tick — `pollRunningRef` is a second line of defence against that), gated by
  `shouldPoll()`: the app must be active, a user signed in, and either something queued or a screen
  reporting offline.
- `reportOffline(id, isOffline, onReconnect?)` — a screen registers its own "I'm currently showing
  offline" state under a stable id; while any id is registered the poll also calls
  `probeConnectivity()`, not just `flushOutbox()` (a screen with nothing queued but stale cached data
  would otherwise never be told connectivity came back).
- `isProbeBackoffError` distinguishes why a probe failed: a plain `NetworkError` keeps the fixed
  `BASE_BACKOFF_MS` (30 s) cadence; a `429`/`5xx` grows the same `backoffFor` curve the per-item
  outbox retry already uses.
- A successful probe calls `clearOutboxBackoff()` (resets every queued item's `nextAttemptAt` to 0,
  leaving `attempts` untouched) before an extra `flush()` in the same tick — a rating that grew a
  backoff from an earlier 5xx/429 must not sit out the rest of that now-stale delay just because
  reconnection happened to land mid-backoff.
- `mountedRef` — fixes a real timer-leak bug found while testing this (see **A real bug found while
  testing**, below).

**This session's follow-up (coordinator-identified gap):** `ratingsVersion`/`reseed()` only ever
covers the Home tab's ratings list. Two other screens show an offline state and never called
`reportOffline` at all:
- `app/(app)/product/[id].tsx` (its own `useCachedResource<Product>` call) — registers under
  `product-<id>` with an `onReconnect` that re-runs `refreshProduct()` (the hook's `refresh`, a real
  network re-fetch) — a ratings reseed does nothing for this screen's own cached product.
- `app/(app)/product/gtin/[gtin].tsx` (the resolver) — registers under `gtin-<gtin>` with its
  existing `retry()`. There is no stale value to reveal here at all (the offline state means the
  lookup never ran), so a banner-clear alone would have been wrong; reconnection must re-run the
  lookup for real.

`reportOffline`'s signature grew the optional third `onReconnect` parameter for this — the Home tab
didn't need to change (it's still covered by `ratingsVersion`), but the mechanism stays singular:
one poll loop, one registration map, now carrying an optional callback alongside each id.

**Investigated, not fixed (no live bug found):** the coordinator asked me to confirm `reseed()`'s
`isOffline`-clearing can't fire from a purely local cache write (e.g. an offline rating's optimistic
upsert) while still genuinely offline. Traced the only path that clears it:
`app/(tabs)/index.tsx`'s `reseed()` call is gated on `ratingsVersion` changing, and `ratingsVersion`
only bumps in `hooks/use-outbox.tsx#flush()` when a flush's `result.synced.length ||
result.dropped.length` — both of which require `lib/offline/outbox.ts#runFlush` to have actually
reached the server (`synced` = the `POST` succeeded; `dropped` = a definite 4xx response, which also
required reaching the server). The product screen's own optimistic write
(`upsertCachedRating(optimistic)` in `handleSubmit`'s `NetworkError` catch — exactly the write a
still-offline device makes) goes straight to the on-disk cache with **no** call anywhere near
`ratingsVersion`. So this specific concern does not reproduce today; added a regression test
(`app/(tabs)/home-screen.test.tsx`) pinning the invariant rather than leaving it as an unverified
claim.

**A real bug found while testing:** a consumer's `reportOffline(id, false)` unmount-cleanup effect is
not guaranteed to run before `OutboxProvider`'s own unmount cleanup — empirically observed (via
stack-traced debug logging) to run *after* it when a screen and the provider unmount together. That
late call's `maybeSchedulePoll()` would schedule a fresh real `setTimeout` with nothing left mounted
to ever clear it — confirmed this reliably hung the entire `npm test` process via
`home-outbox-sync.test.tsx` (reverting the fix reliably reproduces the hang; re-applying resolves it
in ~1 s). Fixed with a `mountedRef`, folded into `shouldPoll()`'s guard, set `false` in the provider's
own unmount cleanup. I could not reduce this to a clean minimal reproduction in a dedicated test file
— two attempts at a trivial two-component (`OutboxProvider` + a trivial offline-reporting consumer)
repro, with both fake and real timers, passed regardless of whether the fix was present or reverted.
Concluded this ordering quirk is specific to the real, larger `HomeScreen` tree, not a generic
React/RNTL behaviour, and deleted the misleading synthetic test rather than keep false-confidence
coverage — the regression signal relied on is `home-outbox-sync.test.tsx` passing quickly (not
hanging), not a dedicated assertion-based unit test for the exact mechanism. Flagged as an open
uncertainty below.

**Tests:** `lib/offline/outbox.test.ts` (`isProbeBackoffError`, `probeConnectivity`,
`clearOutboxBackoff`), `hooks/use-outbox.test.tsx` (one consolidated test progressing through 5
phases — nothing queued, offline reporting + base cadence, back-off growth/recovery, background/
foreground, the overlap guard — collapsed into one `it()` after a second `renderHook` in the same
file was found to leave the hook's result permanently stuck; see **Uncertainties**),
`hooks/use-outbox-signout-polling.test.tsx` (split into its own file, same reason — tests "never
polls without a signed-in user" via a mount-only render rather than a live sign-out transition),
`hooks/use-outbox-reconnect-callback.test.tsx` (new this session, also split out for the same
reason — the `onReconnect` mechanism itself), `app/(tabs)/home-screen.test.tsx` (Home's existing
wiring + the new local-write regression test), `app/(app)/product/product-screen-offline.test.tsx`
and `app/(app)/product/gtin/product-gtin-resolver.test.tsx` (each screen's own wiring).

## Bug 3 — camera permission dead end

**Current state before this session's work:** `app/(tabs)/scan.tsx`'s denied-permission branch
always offered "Allow Camera" → `requestPermission()`, with no way back in once Android stopped
showing its own dialog (`requestPermission()` just silently re-resolves to the same denied status).

**What was implemented (prior session):** `useCameraPermissions()` returns a 3-tuple
(`[permission, requestPermission, getPermission]`, confirmed from
`expo-modules-core/src/PermissionsHook.ts` — the `get` effect runs once on mount only, never again
automatically). The denied-permission branch checks `permission.canAskAgain` (`undefined` treated as
`true`): while true, unchanged; once false, the copy changes to "Camera access is turned off. You can
allow it in your phone's settings." and the button calls `Linking.openSettings()` instead of
`requestPermission()`. The existing `useFocusEffect` also calls the hook's third return value
(`recheckPermission`) on every focus.

**This session's follow-up (coordinator-identified gap):** returning from the Android Settings app is
an `AppState` foreground transition, not a navigation-focus event — if the scan tab was already the
focused tab when the user backgrounded the app to grant the permission, no blur/focus ever happens
(React Navigation never knew the app left), so the focus effect doesn't re-run and the grant stays
unnoticed until a cold restart. Added an `AppState.addEventListener('change', ...)` listener, scoped
to only act while this tab is genuinely focused (an `isFocusedRef` set by the focus effect's own
body/cleanup), that also calls `recheckPermission()` on `'active'`. `recheckPermission` only reads the
current OS status — it cannot itself open a prompt or feed the camera a frame, so neither recheck
mechanism can re-trigger a scan or a permission dialog.

**Tests:** `app/(tabs)/scan-screen.test.tsx` — 3 pre-existing tests (ask-again path, cannot-ask-again
path, focus-based recheck) plus 2 new this session: the foreground-while-already-focused case (fails
without the `AppState` listener — confirmed by reverting `scan.tsx` and rerunning), and a guard test
confirming the listener is a no-op once the tab has lost focus.

## Bug 4 — torch/manual-entry button overlap

**Current state before this session:** the torch button and the manual-entry dock were two
independently `position: 'absolute'`-ed views, each pinned by a hand-picked `bottom` offset sized
against a guess at the other's height — correct only as long as neither view's real height (which
grows with font scale, and the dock's with how many buttons it holds) exceeded the gap the two
guesses happened to leave.

**What was implemented:** merged both into one `bottomControls` flow container (normal `View`
stacking, `gap: 8`, `position: 'absolute', bottom: 14, alignSelf: 'center'`) so Yoga stacks them by
real measured height — they cannot overlap regardless of font scale or screen size. All existing
`testID`s (`scan-torch`, `scan-manual-entry`, `scan-search-by-name`) preserved; the two
permission-denied states (no torch button there) untouched.

**Tests:** 2 structural tests in `app/(tabs)/scan-screen.test.tsx` — a shared-parent check and "the
torch button is no longer independently `position: 'absolute'`" — unit tests cannot measure real
pixel layout, so these assert the structural guarantee the fix actually relies on. Confirmed to fail
without the fix.

## Merge

Partway through this ticket the coordinator merged `origin/main` into this branch (bringing in a
P9-014 fix-up and dependency/CI updates); the merge was clean (confirmed: no conflict markers, full
suite green immediately after at 652/652, before any of this session's own changes).

## Deliberately out of scope

- No change to PR #249's own fix (the original rating-outbox retry/back-off mechanism) beyond adding
  the new poll loop and `clearOutboxBackoff` alongside it.
- No new backend surface — every fix here is frontend-only, consistent with my role on this ticket.
- No attempt to reproduce the exact device/OS conditions that originally surfaced these bugs (a real
  Android emulator run) — see **Uncertainties**.

## Uncertainties

- **Visual result not device-verified.** Every fix here is proven by unit test (and, for Bugs 1/4,
  structural assertions a unit test *can* make about layout) — I have no way to render this app
  visually or drive a real/emulated Android device in this environment. The actual pixel result (does
  the keyboard really clear the input; do the two buttons really never overlap at a real font scale;
  does the offline banner really clear within 30 s wall-clock on a real device) still needs
  confirmation on a device or emulator before this ships.
- **The `mountedRef` timer-leak fix (Bug 2) has no dedicated minimal regression test** — see the "A
  real bug found while testing" section above. The fix is real (confirmed via revert/reapply against
  the actual hanging suite) but the mechanism itself resisted a clean, isolated reproduction; the
  safety net is `home-outbox-sync.test.tsx` finishing quickly rather than hanging, not an assertion
  naming the exact race.
- **A live sign-out mid-poll transition was not successfully tested directly**
  (`hooks/use-outbox-signout-polling.test.tsx`'s doc comment has the full account): driving a real
  `useSession()` state change mid-test, under fake timers, against the real `OutboxProvider`,
  reliably left the hook's render frozen on the pre-transition user id in every variant tried,
  including in complete isolation in its own file. The test was rewritten to the weaker (but still
  meaningful) "never polls at all without a signed-in user" form, verified at mount time only. The
  guard itself (`!!userIdRef.current` in `shouldPoll()`) is a single ref read at one call site
  regardless of *how* the ref went to `null`, so this is not considered a material coverage gap, but
  it is flagged rather than silently narrowed.
- The RNTL + fake-timers interaction behind both of the above (a second `renderHook({wrapper})`
  against the real `OutboxProvider` in the same test file reliably freezing) was reproduced reliably
  but never root-caused; a from-scratch minimal reproduction with a trivial wrapper and a trivial
  inner hook did not reproduce it even using the identical `act()`/timer-ordering patterns.

## Test results

All commands run from `bread-sheet-app/` against the final commit on this branch.

| Command | Exit | Result |
|---|---|---|
| `npx tsc --noEmit` | 0 | clean |
| `npx eslint .` | 0 | 1 pre-existing warning in `lib/api.test.ts` (a `require()` import, a file this ticket never touched) |
| `npm test` | 0 | 55 suites, 660 tests passed, 0 failed — run twice in a row to check for the known fake-timer flakiness, stable both times |

Every new test added this session was confirmed to fail without its corresponding production change
(via `git stash` of just the production file, rerun, then `git stash pop`), individually recorded
alongside each bug above.

## Files touched

- `components/keyboard-avoiding-screen.tsx` — doc comment moved/trimmed (this session only; the
  component itself was built in an earlier session).
- `app/(tabs)/scan.tsx`, `app/(tabs)/scan-screen.test.tsx` — Bug 3's `AppState` fix + tests.
- `hooks/use-outbox.tsx` — `reportOffline`'s `onReconnect` parameter, the reconnect-callback call site.
- `hooks/use-outbox-reconnect-callback.test.tsx` — new, the `onReconnect` mechanism.
- `app/(app)/product/[id].tsx`, `app/(app)/product/product-screen-offline.test.tsx`,
  `app/(app)/product/product-screen-categories.test.tsx` — the product screen's `reportOffline` wiring
  + tests (the categories suite only needed its `useOutbox` mock extended).
- `app/(app)/product/gtin/[gtin].tsx`, `app/(app)/product/gtin/product-gtin-resolver.test.tsx` — the
  resolver's `reportOffline` wiring (retrying the lookup, not just clearing a banner) + tests.
- `app/(tabs)/home-screen.test.tsx` — the local-write-can't-clear-isOffline regression test.
- `FEATURES.md` — this ticket, written in the style of TICKET-P9-014, acceptance criteria unticked.
- `CLAUDE.md`, `docs/architecture/frontend.md` — documentation (see those diffs for specifics: the
  `CACHE_SCHEMA_VERSION` correction, Bug 1's `KeyboardAvoidingScreen`, Bug 2's `reportOffline`/
  `onReconnect`/`clearOutboxBackoff`/`mountedRef`, Bug 3's `AppState` recheck, Bug 4's layout fix).
- `docs/P9-013-findings.md` — this file.

Earlier-session work (Bug 1's component + its own tests, Bug 2's original poll loop, Bug 3's
`canAskAgain` branch, Bug 4's `bottomControls` layout) is committed separately on this branch; see
`git log agent/P9-013` for the full per-bug commit history.

## Open questions (for the reviewer / repo owner, not resolved here)

1. Should the `mountedRef` timer-leak race (Bug 2) get a dedicated, deliberately-constructed
   regression test before this ships, even though two attempts at one did not reproduce the bug? If a
   reviewer can reproduce it more reliably than I could, that test would be worth having.
2. Is the weaker "never polls without a signed-in user" test (mount-only) sufficient coverage for the
   sign-out-mid-poll guard, given the RNTL/fake-timer issue that blocked a live-transition test?
3. Device/emulator verification of all four fixes' actual visual result is still outstanding.
