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

---

# Reviewer verdict — **BLOCKED**

**Reviewed commit:** `a662e86` (`test(P9-013): pass the fetch error as NetworkError's cause`, on top of
`a4c9c7f`), branch `agent/P9-013`, base `origin/main` (`76c467a`). Reviewed independently of the
implementer; everything below was executed, not inferred, and every mutation was run against a
throwaway copy of the app (`/home/claude/scratch-p9013/app-copy`, `node_modules` symlinked) so the
worktree stayed clean apart from this file and `FEATURES.md`.

## Verdict

`BLOCKED` on **F1** below: the ticket's headline self-healing criterion does not hold for the Home
tab in the most common offline case — nothing queued. Everything else in the ticket holds up well;
three of the four bugs are convincingly fixed and well covered.

## Test matrix (all run from `bread-sheet-app/` at `a662e86`)

| Command | Exit | Observed |
|---|---|---|
| `npm run typecheck` (`tsc -p tsconfig.json` **and** `tsconfig.test.json`) | 0 | clean |
| `npx tsc --noEmit` | 0 | clean |
| `npx eslint .` | 0 | 1 pre-existing warning (`lib/api.test.ts:113` `require()` import, untouched by this ticket) |
| `npm test` | 0 | 55 suites, 660 tests passed, 0 failed |
| `server/` typecheck + tests | not_run | the diff touches no file under `server/` |
| `npm run test:e2e` (Playwright) | not_run | needs a local Supabase stack (`supabase start`) that is not provisioned here; the ports this run was given (8099 only) do not cover it. Recorded as an environment gap, not a code result |
| `npm run test:maestro` | not_run | `MAESTRO_PREREQS_ONLY=1` was not reached: no Android SDK/AVD/Maestro CLI in this container. Incidental to the ticket's own deliverable, which the coordinator exercised on a real emulator instead (below) |

## Findings by severity

### F1 — BLOCKER: the Home tab never self-heals when the outbox is empty

The probe exists precisely because "a screen with nothing queued but stale cached data would
otherwise never be told connectivity came back" (module doc comment, `hooks/use-outbox.tsx`). But the
Home tab registers its reporter **without** an `onReconnect`:

```tsx
reportOffline('home-ratings', isOffline);   // app/(tabs)/index.tsx
```

and relies on `ratingsVersion` bumping instead. `ratingsVersion` only bumps in `flush()` when
`result.synced.length || result.dropped.length`, and both require a non-empty queue
(`lib/offline/outbox.ts#runFlush` returns early on `queue.length === 0`). So with nothing queued:
the probe succeeds, rewrites the ratings cache — and nothing tells the screen to re-read it.

Reproduced end to end (real `OutboxProvider` + real `lib/offline/outbox` + real `useCachedResource`,
only `@/lib/api` and the file system mocked; `HomeScreen` rendered inside `OutboxProvider`, fake
timers installed before the render):

- offline → `offline-indicator` painted, reporter registered;
- `api.get` switched to resolving (connectivity back), **empty outbox**;
- advance 35 s → the probe fires and succeeds (`api.get` call count 1 → 2);
- `offline-indicator` is **still mounted**;
- advance 5 more minutes → still mounted, and `api.get` has been called **12** times — one probe
  every 30 s, forever, while the device is online and nothing is queued.

That is both halves of acceptance criterion 2 failing at once: the indicator does not clear within
~30 s, *and* the app keeps making requests when nothing is queued or (genuinely) offline — ~30
`GET /api/users/me/ratings` per 15 minutes against a 100-request/15-minute per-IP budget, indefinitely.

One line fixes it, and I verified the fix in the same harness (indicator cleared on the first tick,
polling stopped, total `api.get` calls 2 instead of 12):

```tsx
reportOffline('home-ratings', isOffline, reseed);
// deps: [isOffline, reportOffline, reseed]
```

Why the coordinator's emulator run looked fine: that pass had a rating queued ("Not synced yet"
cleared alongside the banner), which is exactly the path `ratingsVersion` covers. The broken case is
a user who was simply browsing offline and rated nothing.

There is no test for "Home clears its offline banner after reconnect" anywhere — `home-screen.test.tsx`
mocks `reportOffline` as a bare `jest.fn()`, so the wiring it adds is never exercised against the real
provider. A regression test in the shape above should ship with the fix.

### F2 — HIGH (latent): `mountedRef` is never re-armed, so any effect remount kills polling permanently

`mountedRef.current` is set to `false` in the provider's unmount cleanup and **never set back to
`true`**, because the effect that owns it has an empty body:

```tsx
useEffect(() => () => { mountedRef.current = false; clearPollTimer(); }, [clearPollTimer]);
```

React preserves refs across a mount→cleanup→mount cycle of the *same* component instance, which is
exactly what `<StrictMode>` does in development, and what React's `<Activity>`/offscreen trees do in
production. Executed: rendering `<StrictMode><OutboxProvider><offline screen/></OutboxProvider></StrictMode>`
and advancing 120 s produced **0** probes (expected ≥ 2). `shouldPoll()` is permanently false, so
bug 2's entire mechanism is silently dead. Re-arming the flag in the effect body makes the same test
produce 4 probes, and the full suite still passes:

```tsx
useEffect(() => {
  mountedRef.current = true;
  return () => { mountedRef.current = false; clearPollTimer(); };
}, [clearPollTimer]);
```

This app does not use `StrictMode` today (`grep -rn StrictMode bread-sheet-app` → no matches), so it
is latent rather than live — but it is a one-line fix for a trap that turns the feature off with no
error, and it is the kind of thing a future `StrictMode` or `<Activity>` adoption would surface as
"the offline fix regressed for no reason".

### F3 — MEDIUM: a screen can stay registered as "offline" forever once the server answers with an error

`useCachedResource`'s catch sets `isOffline` only on `NetworkError` and never clears it on any other
outcome:

```ts
if (err instanceof NetworkError) { setIsOffline(true); setIsStale(true); } else { setError(err); }
```

Executed: a fetcher that rejects with `NetworkError` and then, on `refresh()`, with
`ApiError(404)` leaves `isOffline === true` **and** `error.status === 404`. Pre-existing, but P9-013
gives it teeth: `product/[id].tsx` registers its reporter off exactly that flag, so a product opened
offline that later turns out to be 404 (deleted/rejected) or 5xx keeps the reporter registered for
the whole session. Each tick then costs a probe *plus* the `onReconnect` product re-fetch — ~2
requests/30 s ≈ 60 per 15 min, online, with nothing queued. The screen also renders
`product-offline` ("you're offline") rather than not-found, because `!product && isOffline` is
checked before `notFound` (`app/(app)/product/[id].tsx:734` vs `:758`).

Suggested fix (one line, in the same place as F1's): clear `isOffline`/`isStale` in `run()`'s
non-network branch too — the request *did* reach the server, which is the definition of not-offline.

### F4 — MEDIUM: the "coverage" test cannot catch a new `TextInput` screen

`components/keyboard-avoiding-coverage.test.ts` iterates a **hard-coded 12-entry array**, so the
findings-doc claim that it "walks every screen/sheet source file with a `TextInput` … so a new screen
that forgets it fails CI" is not what the code does. Executed: added
`app/(app)/new-note.tsx` (a `TextInput`, no wrapper) to a scratch copy → the suite still passed
(25/25). It is a genuine *regression* guard for the 12 listed files (each mutation of those is
caught), but not a coverage guard. Also inconsistent with itself: its own doc comment names "the Home
tab" among the `headerShown: false` screens, while `app/(tabs)/index.tsx` — which does contain a
`TextInput` (the P6-008 search box) — is absent from the list and has no wrapper. That is defensible
on the merits (the search field sits at the top of the screen, so the keyboard cannot cover it), but
it should be an explicit, commented exclusion rather than an omission, and the doc claim should be
corrected either way. A `readdirSync` walk filtered on `/\bTextInput\b/` with an explicit
exclusion list would make the claim true.

### F5 — LOW: `reseed()`'s new `isOffline`/`isStale`/`error` clearing has no test

Deleting the three new lines in `hooks/use-cached-resource.ts#reseed` leaves
`use-cached-resource.test.tsx` and `home-screen.test.tsx` fully green (10/10). The one new test that
mentions them (`home-screen.test.tsx`, "does not clear the offline indicator from a purely local
cache write") asserts the *absence* of a change, so it cannot pin the behaviour itself. Worth one
positive test — more so because F1's fix makes `reseed` the mechanism the Home tab's recovery depends
on.

### F6 — LOW: the sign-out-mid-poll "bug" is a test-harness artefact, confirmed

Resolved the implementer's open question 2 and the coordinator's original observation. The provider
is not re-rendered by `renderHook`'s `rerender()` in this RNTL version — instrumented
`mockUseSession` call counts across a `rerender({})` after a poll had started: **2 before, 2 after**,
i.e. `OutboxProvider`'s body was never invoked again, so `userIdRef` kept the old id and the loop
kept probing `'A'` (21 probes in 10 minutes). Driving the same sign-out through a *genuine* provider
re-render (a parent `useState` flip, which is how a real `useSession()` context change arrives) gives
the correct result: **1 probe before the sign-out, 0 in the following 10 minutes**. The guard works.
This matches the coordinator's live browser check (0 requests in 40 s after sign-out; a new guest saw
none of the old data).

Cross-user leakage is also properly blocked on the real paths: `probeConnectivity` →
`fetchAndReconcileRatings` bails on `getActiveCacheUser() !== flushUserId`, and `SessionProvider`
calls `setActiveCacheUser()` *before* the session lands in state, so the cache namespace leads the
token rather than lagging it. The only residual is a sub-millisecond window where `userIdRef` is
updated in an effect rather than during render; a timer firing inside it still cannot write, for the
reason above.

### F7 — LOW / INFORMATIONAL: `autoFocus` on the barcode sheet — not caused by this change

Asked by the coordinator after the emulator run. **The wrapper cannot be the cause of the keyboard
not opening at mount.** Per the installed `react-native@0.88.1`
`Libraries/Components/Keyboard/KeyboardAvoidingView.js`, the `'height'` branch applies its
`heightStyle` only `if (this._frame != null && this.state.bottom > 0)` (lines 246–257) — i.e. only
*after* a keyboard event has been processed. Before any keyboard is shown, `behavior='height'`
renders byte-identically to the old `behavior={undefined}` `default:` branch (`<View style={style}
onLayout={...}>`), and the component tree depth is unchanged (`KeyboardAvoidingScreen` renders
exactly one `KeyboardAvoidingView`). Nothing in the wrapper blurs or dismisses. So at the moment
`autoFocus` acts, the tree is what it was before this ticket. This is the long-standing
`Modal` + `autoFocus` Android timing behaviour (focus requested before the modal window takes input
focus), most likely made visible by the SDK 58 / edge-to-edge modal insets change. Rating: **low**
— one extra tap, the field is reachable and correctly placed once focused. Suggested follow-up
ticket (not this one): focus from the `Modal`'s `onShow` via a ref instead of `autoFocus`.

Residual risk worth knowing about for the same reason: `_initialFrameHeight` is captured at the
*first* `onLayout` and only if it is still falsy. A sheet whose first layout happens while a keyboard
is already up (navigating from a screen with the keyboard open, or if `autoFocus` ever starts
working) would subtract the keyboard twice. Not observed; noted.

### Checked and found sound (no action)

- **Poll-loop mechanics.** No overlap (single `pollTimerRef` slot + `pollRunningRef`, proven by the
  phase-5 slow-flush assertions and by mutation), no timer leak on background (`clearPollTimer` on any
  non-`active` state), stops rescheduling the instant `shouldPoll()` goes false.
- **Request budget while genuinely offline.** Both the per-item `POST` and the probe fail as
  `NetworkError`, i.e. never reach the server, so they consume none of the 100/15 min. With several
  screens reporting offline there is still exactly **one** poll loop and **one** probe per tick — the
  registration map only decides *whether* to probe, not how many times.
- **`clearOutboxBackoff` cannot turn a struggling server into hammering.** It runs only after a probe
  has *confirmed* the server is answering, resets `nextAttemptAt` but deliberately not `attempts` (so
  the next genuine failure resumes the curve where it was — mutation M11, which also reset `attempts`,
  is caught by `lib/offline/outbox.test.ts`), and a permanently-failing item is still dropped by
  `isPermanent()` on its 4xx rather than retried forever.
- **AC3's two cadences.** `NetworkError` keeps the base 30 s (mutating that away is caught);
  `429`/`5xx` grow `backoffFor` (30 s → 60 s → … → 30 min cap) and a recovery resets to base. Executed
  tick-by-tick in `hooks/use-outbox.test.tsx`.
- **`onReconnect` wiring for the product screen and the resolver.** Both tests capture the *real*
  callback the screen registered and prove the real screen state clears (product re-fetches; the
  resolver re-runs the lookup rather than just hiding a banner). Dropping the invocation loop from
  the provider, or either screen's registration, fails those suites (mutations M6/M6b/M13/M14). No
  stale-closure or unmounted-screen path: the callback map is read *after* the tick's awaits, and
  React runs the unregister cleanup before unmount.
- **Camera permission recovery.** `useCameraPermissions()`'s third return value is
  `getPermission` → `getCameraPermissionsAsync` — status-only, no prompt
  (`expo-modules-core/src/PermissionsHook.ts`), and its identity is stable across renders because
  `createPermissionHook` closes over a module-level `methods` object, so the `useFocusEffect([recheckPermission])`
  dependency cannot spin. Mutating away the `AppState` listener, the `isFocusedRef` gate, the
  `canAskAgain` branch or the copy each fails `scan-screen.test.tsx`.
- **Torch/dock layout.** One flow-laid-out `bottomControls` parent, torch no longer absolutely
  positioned; re-adding `position:'absolute'; bottom:60` to `torchButton` fails the structural tests.
- **`use-fit-to-screen`'s keyboard guard.** Mutating it away fails the suite. The hide-ordering edge
  case is benign either way: an `onLayout` that lands before `keyboardDidHide` is ignored, but it
  carries the height the hook already has, so nothing is lost.
- **`behavior`/offset maths.** `undefined` really is a no-op on Android in the installed RN (the
  `default:` branch applies no style) — the premise of bug 1 is correct. Adding the header height is
  the right compensation: with `behavior='height'`, `bottom` works out to
  `contentHeight + headerHeight − keyboardScreenY`, which is the true keyboard height only when the
  header height is supplied; without it the view under-shrinks by exactly one header. There is no
  after-hide leftover — RN only applies the height style while `state.bottom > 0`, with a comment
  saying why. iOS is unchanged (`'padding'`, offset 0 where no header).

## Device / emulator evidence (coordinator, 2026-12-25)

Recorded here because this environment can render neither Android nor Expo web (no emulator, no
Playwright stack). Release APK of `0be19b3`, API 37, 1080×2400, plus a second pass on an APK of
`a53be7a` (= P9-013 at `a4c9c7f` + P9-016 + P9-015):

- Keyboard: barcode sheet, comment field, "New category" sheet, add-custom-product search and the
  create-account screen are fully visible above the keyboard (both fields and the button on
  create-account); the layout returns with no leftover gap after the keyboard closes.
- Offline recovery: Home cleared its banner and "Not synced yet" by itself in 21 s **with a rating
  queued**; the product screen's offline indicator cleared by itself 26 s after reconnecting. The
  gtin resolver was only checked in a browser (28 s / 30 s).
- Camera: a permanently-denied camera shows "Open settings" and opens the app's settings page;
  allowing it there and returning showed the viewfinder with no restart and no tab switch.
- Torch/manual/search do not overlap at font scale 1.0 or 2.0.
- Live sign-out in a browser against the real API: 0 requests in the following 40 s, and a new guest
  saw none of the previous user's data.
- **Not** covered on a device: login, signup, change-email, change-password, edit-product; the
  resolver's self-healing; and — necessarily, since it was found after those runs — F1's
  empty-outbox Home case.

## Acceptance criteria

Ticked only where executed. Unticked, with the reason:

1. *Keyboard above the keyboard on every `TextInput` screen* — **not ticked.** Five of the twelve
   wrapped screens (login, signup, change-email, change-password, edit-product) have never been seen
   on a device, and `app/(tabs)/index.tsx`'s search field is outside the wrapper and the audit list
   (F4). The mechanism is right; the "every screen" claim is not yet evidence.
2. *Offline indicators clear within ~30 s, no extra requests when nothing is queued or offline* —
   **not ticked, F1.** False for the Home tab with an empty outbox, in both halves.
3. *429/5xx still back off; a plain signal loss never grows past ~30 s* — **ticked** (executed).
4. *Permanently-denied camera → settings copy + system settings; granting there works with no
   restart* — **ticked** (unit-tested here, end-to-end on the emulator by the coordinator).
5. *Neither recheck re-triggers a scan or a prompt* — **ticked** (status-only API confirmed in the
   installed dependency; tests assert no `requestPermission`/no navigation).
6. *Torch and dock never overlap, verified structurally* — **ticked** (structural tests + mutations +
   font-scale 1.0/2.0 on the emulator).
7. *`npm run lint`, `npx tsc --noEmit`, `npm test` pass* — **ticked** (plus `npm run typecheck`, which
   also covers `tsconfig.test.json`).
8. *Visual result confirmed on a real device/emulator* — **not ticked.** Substantially covered (see
   above) but five screens, the resolver and F1's case are still open.

## Open questions for the implementer

1. **F1:** is `reportOffline('home-ratings', isOffline, reseed)` the fix you want, or should a
   successful probe bump `ratingsVersion` itself (it did rewrite the ratings cache, after all) so
   *every* ratings consumer — Home and `useMyRating` — hears about it through one mechanism? The
   second is arguably more honest about what happened; the first is one line. Either way the
   regression test should be the real-provider shape used above, not a mocked `reportOffline`.
2. **F3:** should `useCachedResource` clear `isOffline` whenever a request reaches the server, and
   should `product/[id].tsx` check `notFound` before `!product && isOffline`? Both look like plain
   bugs to me, but they are pre-existing, so they may belong in a follow-up ticket rather than this
   one — your call, with the caveat that F1/F3 together are what make the poll loop capable of
   running forever on an online device.
3. **F2:** re-arm `mountedRef` in the effect body? It is one line and it also removes the need to
   explain why a remount silently disables the feature.
4. **F4:** make the audit a real directory walk with an explicit exclusion list, and either wrap
   `app/(tabs)/index.tsx` or document why it is excluded?

## Fix cycle 1 (coordinator, 2026-12-25)

- **F1:** Home passes `reseed` as its `onReconnect`, so the banner and the polling stop with an empty outbox too. Covered end to end in `home-outbox-sync.test.tsx` (real provider, outbox and cache).
- **F2:** `mountedRef` is re-armed on every effect setup, and polling restarts; covered by a StrictMode run of the same test.
- **F3:** any answer from the server, errors included, ends `isOffline` in `useCachedResource`.
- **F4:** the coverage test now collects every file that renders a `TextInput` and compares it with the list; Home's search box is an explicit exemption.
- **F5:** `reseed()` clearing the offline state has its own test.
- **F7 (follow-up, not done here):** the barcode sheet's `autoFocus` does not open the keyboard on Android.

Each new test was run with its fix removed and failed.

---

## Reviewer re-check — fix cycle 1 — **PASS** (2026-12-25)

**Re-reviewed:** `f7e5f22..9130aa3` (one commit, `fix(P9-013): Home recovers from offline with an
empty outbox; review findings F1-F5`). Deltas only, as asked.

**Matrix at `9130aa3`:** `npm run typecheck` 0 · `npx eslint .` 0 (same single pre-existing warning)
· `npm test` 0 — **55 suites / 665 tests** (was 660).

| Was | Now |
|---|---|
| **F1** blocker | **Fixed.** Re-ran my own end-to-end harness (real `OutboxProvider` + real `lib/offline/outbox` + real `useCachedResource`, `HomeScreen` inside the provider, **empty outbox**, fake timers before the render): offline → `offline-indicator`; connectivity back; +35 s → **banner gone**; +5 more minutes → **0 further `api.get` calls** (2 in total, vs 12 before). Banner clears *and* polling stops. Re-breaking it (`reportOffline('home-ratings', isOffline)` without `reseed`) fails 2 tests, so it is now pinned. |
| **F2** `mountedRef` never re-armed | **Fixed.** Under `<StrictMode>` the loop now probes (4 in 120 s, was 0). Dropping the re-arm fails a committed test. |
| **F3** stuck `isOffline` after a server answer | **Fixed.** Executed on the real product screen: offline → reconnect refresh returns 404 → it now shows `product-id-not-found` (not `product-offline`) **and** calls `reportOffline('product-p1', false)`, so the reporter unregisters and the polling stops. Re-breaking it fails `use-cached-resource.test.tsx`. |
| **F4** audit was a hard-coded list | **Fixed.** Added `app/(app)/new-note.tsx` (a `TextInput`, no wrapper) → the audit now **fails** (was green). `app/(tabs)/index.tsx` is an explicit, commented `EXEMPT` entry. |
| **F5** `reseed`'s flag clearing untested | **Fixed** (`use-cached-resource.test.tsx`, +24 lines). |

**Specifically re-checked, as asked:**

- **The re-arm cannot start early.** `maybeSchedulePoll()` still goes through `shouldPoll()`. Mounted
  with a user but nothing queued and nothing reporting → `jest.getTimerCount()` is **0**, and 10
  minutes produce no flush and no probe. Mounted **signed out** with a screen reporting offline → **0**
  timers, **0** probes. So the new call adds no request before a user and an offline state both exist.
- **It cannot leak.** The effect's deps (`clearPollTimer`, `maybeSchedulePoll`) are both stable, so it
  runs once per mount. After `unmount()`, advancing **30 minutes** produces 0 probes and 0 flushes.
  (`jest.getTimerCount()` is 4 after unmount, but a control render where the poll never started shows
  the same 4 — they are the test environment's, not the provider's.)
- **Clearing `isOffline` on an `ApiError` has no bad effect.** Product screen: correct state and
  unregistration (above). Resolver: does not use `useCachedResource` at all, so it is untouched. Home:
  unaffected in the failure case too — its error card is gated on `ratingsError && !ratings`
  (`index.tsx:840`), so a 5xx with a cached list simply shows the list.
- One **observation, not a defect**: with a *cached* value, a 5xx revalidation now drops the offline
  strip and nothing takes its place (`isStale` is true but no screen renders it). That is better than
  the old false "you're offline", but "showing older data" is still unsignalled. Worth a follow-up
  ticket if you want a stale hint; it is outside this ticket.
- Only surviving mutation: removing `maybeSchedulePoll()` from the re-arm effect is not caught by any
  committed test (no committed test renders under `StrictMode`). The call is load-bearing for exactly
  that case — I verified it by hand — so this is a coverage note, not a defect.

**Criteria:** acceptance criterion 2 is now **ticked** (executed above). 1 and 8 stay unticked: the
audit now guarantees no screen is *forgotten*, but login, signup, change-email, change-password and
edit-product have still never been seen on a device.
