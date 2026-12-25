# TICKET-P9-016 Findings — A Failed Sign-Out Must Not Delete Unsent Ratings

**Role: reviewer.** Independent review of work written by the coordinator session, not by me.
Branch `agent/P9-016`, worktree `/home/claude/bread-sheet-signout`, reviewed commit **`0d9d2c6`**
(`fix(auth): keep unsent ratings when signing out fails (P9-016)`), base `origin/main` (`76c467a`).

## Verdict — **PASS**

The fix is correct against the auth library actually installed here, the decision it makes is the
right one (ask what session is left rather than trust `error`), and the auth-module logic is
genuinely covered — every mutation I made to it was caught. Two gaps are worth closing but neither
breaks the flow: the screen that shows the message has no test at all (so acceptance criterion 4 is
unproven by anything automated), and `CLAUDE.md` still states the old unconditional rule.

No PR opened: the coordinator's instruction for this review was explicitly "no push", and
`gh pr create` needs the branch pushed. The branch and this doc are left in place.

## Current state before the change

`features/auth#signOut()` called `supabase.auth.signOut()` and then `await clearAllCaches()`
unconditionally, returning Supabase's result untouched. `clearAllCaches()`
(`lib/offline/store.ts:273`) deletes the **whole** `offline/` root — every user's documents,
including the rating outbox — so a sign-out that Supabase refused destroyed unsent ratings while
leaving the user signed in.

I confirmed the premise in the installed `@supabase/auth-js@2.121.0` rather than taking it on
trust. With the default `scope: 'global'`, `_signOut` (`dist/main/GoTrueClient.js:3452`):

- removes the local session **only** at the end (`if (scope === 'global') await removeCurrentSession()`),
  after the revoke request has succeeded or been judged already-signed-out;
- returns early, session intact, when `admin.signOut()` reports anything that is not an
  `AuthApiError` with status 401/403/404 and not `AuthSessionMissingError` (line 3509);
- returns early, session intact, when the pre-flight `_useSession` yields a non-session-missing
  error (line 3459 — the `scope === 'local'` removal branch is unreachable for this app).

And `admin.signOut()` (`GoTrueAdminApi.js:67`) *returns* `{ error }` for every `AuthError` rather
than throwing, so an offline or 5xx sign-out resolves with an error and a live session. That is
exactly the bug.

## What was implemented

`signOut()` now asks `supabase.auth.getSession()` whenever Supabase reports an error, and clears the
caches only when that comes back with no session **and** no error. Otherwise it keeps everything and
returns one of two messages, chosen by whether the failure was a connection failure
(`AuthRetryableFetchError` with a falsy `status`) or anything else. `app/(tabs)/profile.tsx` shows
the message, via `window.alert` on web and `Alert.alert('Not signed out', …)` on native.

## Verification

### Test matrix (run from `bread-sheet-app/` at `0d9d2c6`)

| Command | Exit | Observed |
|---|---|---|
| `npm run typecheck` (`tsconfig.json` **and** `tsconfig.test.json`) | 0 | clean |
| `npx eslint .` | 0 | 1 pre-existing warning (`lib/api.test.ts:113`, untouched by this ticket) |
| `npm test` | 0 | 51 suites, 603 tests passed, 0 failed |
| `server/` typecheck + tests | not_run | the diff touches no file under `server/` |
| `npm run test:e2e` | not_run | needs a local Supabase stack that is not provisioned in this container — environment gap, not a result |
| `npm run test:maestro` | not_run | no Android SDK/AVD/Maestro CLI here; the diff also touches no camera/scan code, so the suite is not required for this ticket |

### The error shapes, checked against the installed library

The whole discrimination rests on two assumptions about `@supabase/auth-js@2.121.0`, both of which
I verified in `dist/main/lib/fetch.js#handleError`:

| Failure | What auth-js produces | What `signOut()` does |
|---|---|---|
| `fetch` rejects (offline, DNS, CORS) | `AuthRetryableFetchError(msg, **0**)` (line 38) | `!0` → `SIGN_OUT_OFFLINE_MESSAGE`, data kept ✔ |
| 500/501/502/503/504, 520–530 | `AuthRetryableFetchError(msg, **error.status**)` (lines 47, 53) | `!503` is false → `SIGN_OUT_FAILED_MESSAGE`, data kept ✔ |
| 408, 429, other 4xx | `AuthApiError` | `SIGN_OUT_FAILED_MESSAGE`, data kept ✔ |
| 401 / 403 / 404 from the logout endpoint | treated as already-signed-out inside `_signOut`, session removed, `error: null` | caches cleared, no message ✔ |
| `AuthSessionMissingError` (no session at all) | `_signOut` skips the request and removes the session, `error: null` | caches cleared, no message — sign-out stays idempotent ✔ |

So `error.name === 'AuthRetryableFetchError' && !error.status` is precisely "the request never
reached Supabase" in this version. It duplicates the library's own exported
`isAuthRetryableFetchError` guard, which is itself nothing more than
`isAuthError(error) && error.name === 'AuthRetryableFetchError'` (`lib/errors.js:244`) — so the
string compare is equivalent, and in fact *necessary* for the current tests to pass, since they
pass plain object literals rather than real `AuthError` instances (the official guard would reject
those). Fine as it stands; see F3.

### `getSession()`'s own behaviour and side effects

This is the load-bearing part of the fix, so I traced `__loadSession` (`GoTrueClient.js:2513`)
rather than assuming:

- **No stored session** → `{ data: { session: null }, error: null }` *before* any refresh is
  attempted. So "session gone" is reported cleanly and the caches are cleared. There is no path
  where `getSession()` hands back an `AuthSessionMissingError` that this code would misread as
  "still signed in".
- **Valid session** → returned as-is → data kept, "you're still signed in" ✔.
- **Expired session, offline** → the refresh fails, storage is re-read, and if the stored session is
  still inside its real expiry window it is returned with `error: null` (data kept, correct);
  otherwise `{ session: null, error: AuthRetryableFetchError }` → `sessionError` is truthy → data
  kept, which is right, because nothing removed the session from storage either.
- **Refresh rejected non-retryably** (revoked refresh token): `_callRefreshToken` has already removed
  the session and fired `SIGNED_OUT`, so the re-read finds nothing → `{ null, null }` → the caches
  *are* cleared. This is the "error reported after the session is already gone" case the doc comment
  claims to handle, and it does.
- **Side effect:** on the error path `getSession()` may attempt one token refresh. Offline that costs
  nothing server-side (the request never arrives); online it is one extra request on a path the user
  explicitly triggered. Acceptable.

I looked specifically for the leak the coordinator asked about — a session cleared without the cache
being wiped, given per-user namespacing — and **found no such path**: every way auth-js can end the
session leaves storage empty, and empty storage makes `getSession()` return `{ null, null }`, which
is exactly the branch that wipes. The inverse residue (caches kept for a user who is still signed in)
is the intended behaviour, and even in the worst case the documents are namespaced per user id with
`setActiveCacheUser(null)` on sign-out, so no later account can read them.

`clearAllCaches()` not depending on `activeUserId` also matters here: `SIGNED_OUT` is emitted from
inside `supabase.auth.signOut()`, i.e. `SessionProvider` has already called `setActiveCacheUser(null)`
by the time `clearAllCaches()` is awaited. Because it deletes the whole root rather than the active
user's documents, criterion 3 holds despite that ordering.

### Mutation testing (throwaway copy, `/home/claude/scratch-p9016/app-copy`)

| Mutation | Result |
|---|---|
| N1 — clear the caches unconditionally (restore the original bug) | **caught** (3 failed) |
| N2 — trust `error` alone, never ask what session is left | **caught** (1 failed) |
| N3 — always blame the connection | **caught** (1 failed) |
| N4 — drop `|| sessionError` (ignore an unreadable session) | **caught** (1 failed) |
| N5 — delete the web `window.alert` branch | **not caught** — suite green |
| N6 — never show the error at all (`if (error) return`) | **not caught** — suite green |

The four new tests are honest: each fails for a real production reason, and none of them is a mock
freezing state the code under test mutates (`clearAllCaches` is a spy whose *call* is the assertion,
and the `getSession` stub is what the code is deciding on).

## Findings

### F1 — MEDIUM: nothing tests that the user is ever told

`app/(tabs)/profile.test.tsx` mocks `signOut` as `jest.fn().mockResolvedValue({ error: null })` and
never exercises the failure branch. Deleting the web `window.alert` line, or swallowing the error
entirely, leaves the whole suite green (N5/N6 above). So **acceptance criterion 4 ("the message is
visible on web as well as on native") has no automated coverage at all**, and the "told why" half of
criterion 1 is equally unproven. The implementation is right — I verified that
`react-native-web`'s `Alert` really is `static alert() {}`
(`node_modules/react-native-web/dist/exports/Alert/index.js`), so the extra web branch is genuinely
needed — but a one-screen test (mock `signOut` to resolve with an error, drive
`Platform.OS = 'web'` and `'ios'`, assert `window.alert` / `Alert.alert` got the message) would turn
the only criterion with zero coverage into the cheapest one to keep.

### F2 — LOW: `CLAUDE.md` still states the rule this ticket qualified

`CLAUDE.md:75` reads "`signOut()` also calls `clearAllCaches()` — the persisted session and the
on-disk caches must go together." That sentence is now exactly the thing that is no longer
unconditional. `docs/architecture/frontend.md` was updated correctly; `CLAUDE.md` was not, which the
repo's own "Mandatory Post-Implementation Steps" asks for. Suggested: "…calls `clearAllCaches()`
**once the session has actually ended** (P9-016 — Supabase keeps the session when its request fails,
and wiping anyway destroyed unsent ratings)".

### F3 — LOW: the error-shape assumption is only verified by reading the dependency

The tests pass plain object literals (`{ name: 'AuthRetryableFetchError', status: 0 }`), so nothing
would notice if a future auth-js stopped setting `status = 0` on a fetch failure. The blast radius is
small — only *which* of the two messages is shown; the data decision does not depend on it — but
constructing real `AuthRetryableFetchError` instances in the test (and switching the production check
to the library's `isAuthRetryableFetchError`, which `@supabase/supabase-js` re-exports) would make
the assumption self-checking instead of something a reviewer has to go and read.

### F4 — LOW: `signOut()` has no `try`/`catch`, so a throw reaches nobody

`supabase.auth.signOut()` and `getSession()` both resolve with `{ error }` for every realistic
failure, but not for all of them: a storage adapter that throws (`getItemAsync` on a corrupt
AsyncStorage read) propagates out of `__loadSession`, and `_signOut`'s `finish()` rethrows a
throwing `SIGNED_OUT` subscriber. In that case `doSignOut`'s `await signOut()` rejects, the rejection
is unhandled, and the user sees nothing at all. The failure direction is safe (no cache wipe), and
this predates the ticket, but the screen now has an error channel that would be the natural place to
land it. Pre-existing; flagged, not asked for.

## Design & usability

Screenshots: not possible here (no emulator, and no Expo-web/Playwright stack in this container), so
this is a judgement from the code and copy, as the guardrails allow.

- **The copy is good.** Both messages lead with the fact that matters — "You're still signed in" —
  before explaining anything, and neither uses a word a user would have to decode. The split between
  "needs an internet connection" and "didn't work. Please try again in a moment" is a real
  distinction to a user, not just to a developer.
- **One thing it does not say, and probably should.** A *guest* reaches this message straight after
  confirming "You will lose all your guest data. This cannot be undone." Being told only that the
  sign-out failed leaves open the question the user is most likely to have: *was my data already
  deleted?* A clause — "Nothing was deleted." — would close it in four words, and it is the exact
  fact this ticket exists to guarantee. Proposal for the owner, not a change I would make here.
- **Native title vs web.** `Alert.alert('Not signed out', …)` plus a message that also opens with
  "You're still signed in" is mildly redundant on native, but the repetition is what makes the web
  `window.alert` (which has no title) readable. Right trade.
- **The flow itself cannot strand anyone.** The sign-out button stays where it was, the session is
  untouched, and a retry is one tap away. Nothing to simplify.

## Acceptance criteria

Ticked only where executed:

1. *Offline sign-out with a queued rating: still signed in, told why, and the rating is sent after
   reconnecting* — **not ticked.** "Still signed in" and "data kept" are proven; "told why" has no
   automated coverage (F1) and I have no device here. Note also that on this branch alone the queued
   rating is sent on the next foreground or pull-to-refresh; the ~30 s self-healing flush is
   P9-013's, which is not on this branch.
2. *A server failure keeps the data too, without blaming the connection* — **ticked** (unit test,
   mutation-checked, and the 5xx → `AuthRetryableFetchError(status)` shape confirmed in the installed
   library).
3. *A successful sign-out still clears every cache and the outbox* — **ticked** (pre-existing test
   still green, plus the error-but-session-gone case; `clearAllCaches()` deletes the whole `offline/`
   root, outbox document included, independently of the active user).
4. *The message is visible on web as well as on native* — **not ticked.** The implementation is
   correct and the reason for it is confirmed in `react-native-web`, but nothing tests it and nobody
   has seen it on a device or in a browser since the fix (F1).

## Open questions

1. F1: add the profile-screen failure test before merging, or accept criteria 1 and 4 on a browser
   run? Either is defensible; what is not is leaving them ticked with neither.
2. F3: switch to the library's `isAuthRetryableFetchError` and real error instances in the test, or
   deliberately keep the structural string check (and say so in a comment) because it also works for
   a plain object thrown by a future version?
3. Should the copy say "Nothing was deleted." (design note above)? It is the one thing the user asked
   about when this bug was found.

---

## Reviewer re-check — fix cycle 1 — **PASS** (2026-12-25)

**Re-reviewed:** `e0fafa5..6a739b0` (one commit, `test(P9-016): cover the failed sign-out message; say
nothing was deleted`). Deltas only.

**Matrix at `6a739b0`:** `npm run typecheck` 0 · `npx eslint .` 0 (same pre-existing warning) ·
`npm test` 0 — **51 suites / 605 tests** (was 603).

- **F1 fixed.** `profile.test.tsx` now drives the failure branch on both platforms, and all three ways
  of breaking it are caught: deleting the web branch (1 failed), never showing the error at all
  (2 failed), and using `Alert` instead of `window.alert` on web (1 failed). That last one is the
  valuable case — it is the mistake the comment exists to prevent, and the test distinguishes it.
  `Platform.OS` is restored in `afterEach`.
- **F2 fixed.** `CLAUDE.md:75` now states the conditional rule and says why.
- **Wording.** Both constants now read "You're still signed in **and nothing was deleted**", which is
  the one fact a guest who just confirmed "you will lose all your guest data" needs. Note the new
  screen test asserts a stand-in message rather than the constants, and `index.test.ts` compares them
  by identity, so a future wording change is not pinned either way — fine, and not worth a test.

**Criteria:** 4 is now **ticked** (executed on both platforms). 1 stays unticked: "still signed in",
"nothing deleted" and "told why" are all proven, but "the rating is sent after reconnecting" has been
verified only as a separate mechanism (the pre-existing outbox flush), never executed as one scenario
on this branch, which carries no P9-013 poll.
