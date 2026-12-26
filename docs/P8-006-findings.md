# TICKET-P8-006 — review findings (second review)

**Status:** PASS — both fix-cycle defects are fixed and verified by execution; no blockers.
Branch `agent/P8-006`, app only. Fix-cycle commits `aac313c`, `aa682e4` on the reviewed work (`2aa3fde`,
`27f43d9`); `git diff main...HEAD` also carries main's P9-018 server commit `88c7ac1` — not this ticket.
FEATURES.md entry (added by the coordinator) ticked here.

## Current state

Both previous defects and the coordinator's stale-score bug are closed:

1. **Hung token refresh (old open question 1) — fixed.** `lib/supabase.ts` gives the auth client a
   `global.fetch` wrapper bounded by `lib/network-request.ts#withRequestTimeout` (10 s, caller's signal
   forwarded). Executed against the real `GoTrueClient` and real outbox (`lib/supabase.test.ts`):
   `/token` hangs → fetch aborted at 10 s → shared refresh settles retryably → `/token` answers →
   `flushOutbox()` sends the rating with `Bearer fresh`, queue empties, `isOffline` clears. A second test
   shows `signOut()` settles during a hang. Both would time out without the bound, so not vacuous.
   Confirmed `supabase-js` passes `global.fetch` into `GoTrueClient`.
2. **Stale list after reconnecting — fixed.** The four duplicated fetch-and-reconcile copies are now
   `lib/offline/outbox.ts#fetchAndReconcileRatings`. A per-account revision bumped on every successful
   send/drop (`runFlush` 189/232) invalidates a GET started earlier; it re-requests (max 3) rather than
   returning or caching the overtaken answer. No other `/api/users/me/ratings` GET is left in app code.
   Home and product tests defer the GET, sync the rating, release the old answer → 3 GETs, `8.0` shown,
   `5.0` never, cache synced; both fail on the old code.
3. **Offline at the first failed refresh.** A connection that errors now fails the first API call at the
   auth fetch, later ones at 1 s until an auth request succeeds. e2e `offline-start.spec.ts` releases the
   hanging routes and asserts, without a reload, that the notice clears and the rating is POSTed.

The prior PASS on both assignments stands: startup/caching and `network-status` are untouched, and
`api.test.ts` was only re-timed.

## Test results

| command | result |
| --- | --- |
| `npm --prefix bread-sheet-app run typecheck` | exit 0 |
| `npm --prefix bread-sheet-app run lint` | exit 0 |
| `npm --prefix bread-sheet-app test` | 67 suites / 849 tests pass, exit 0 |
| `npm --prefix bread-sheet-app run test:e2e` | not run here — coordinator measured 17 green on the previous head; 2 steps changed since |
| `npm --prefix bread-sheet-app run test:maestro` | not run (no Android SDK/AVD/Maestro provisioned; no camera/scan code touched) |
| server typecheck/tests | not run — server diff is main's P9-018 merge |

## Simplicity & maintainability

One timeout helper serves `api.ts` and the auth client; one reconciled ratings function; one session
source. Searched for leftover ratings GETs, a second timeout helper and a second session store: none.
Notes only, none blocking:

- `network-request.ts` carries a second 1-bit flag (`authReachable`) beside `network-status.ts`'s; it
  only decides the 1 s fast-fail. Merging them would be one less thing to reason about.
- `fetchAndReconcileRatings` rechecks the revision after its cache write, so a sync landing *during* the
  write leaves one transient stale write before the retry rewrites it (the returned and displayed value
  is fresh). The 3-attempt cap throws a plain `Error` to a screen — vanishingly rare.
- The auth wrapper bounds the fetch, not the response body of `/token`: headers sent then stalled would
  still hold the shared refresh. Narrower than the bug fixed (the API path races `res.json()` inside the
  timeout); follow-up, not this cycle.
- `ratingsRevision` is never pruned per account.
- Offline `signOut()` still takes auth-js's retry window (up to ~30 s) before Profile says "you're still
  signed in"; pre-existing, now bounded instead of infinite.

## Design & usability

No new user-facing copy in the fix cycle. Tests cover the two things a user would notice: the offline
notice clearing on its own once the connection answers, and the synced score staying on screen. No
screenshots (no browser here); judged from tests and code.

## Open questions

None.
