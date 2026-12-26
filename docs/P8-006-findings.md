# TICKET-P8-006 — review findings

**Status:** BLOCKED — one defect (Open question 1); everything else in both assignments passes.
Branch `agent/P8-006`, app-only (`2aa3fde`, `27f43d9`). `git diff main...HEAD` also carries main's P9-018 server commit `88c7ac1`; not part of this ticket. FEATURES.md has no P8-006 entry — none proposed.

## What was implemented

- `hooks/use-session.tsx` — paints from `lib/supabase.ts#readStoredSession` (same AsyncStorage key, SDK default `storageKey` made explicit) before auth-js settles; `INITIAL_SESSION` with `null` no longer clears it, the other events still apply; one cache namespace, set in `applySession`.
- `lib/api.ts` — one `AbortController` + timer per request (8 s default, `timeoutMs` override) covering `authHeaders`; caller abort → `AbortError`; timeout or retryable refresh failure → `NetworkError`, which also flips `lib/network-status.ts` (last observed reachability, 18 lines).
- `features/products/api.ts` — 30 s upload/label, 10 s gtin lookup; four call sites stopped fetching their own `getSession`.
- `app/(app)/product/[id].tsx` — submit writes the outbox first, races the flush against 1.5 s, then shows "Saved on this device"; `sending` ref + outbox single-flight stop double sends; the server's answer flips the screen on its own.
- `lib/offline/outbox.ts` — synced results publish before the follow-up list GET.

## Acceptance criteria

1. Stored login opens the app; only a real end of the login logs out — **PASS**.
2. Fast `NetworkError`, outbox queued, recovers when the connection returns — **PASS** for a connection that *errors* (abort/refused); **FAILS** when the token refresh request hangs (Open question 1).
3. Account safety — **PASS**: namespace set before consumers render, a delayed disk read cannot overwrite a later `SIGNED_OUT`/`SIGNED_IN`, switch and guest upgrade unchanged, a revoked refresh token ends in `SIGNED_OUT` → login.
4. First offline start with no stored login → login screen — **PASS**.
5. Assignment-2 points 1–5 (Home never awaits the network, per-endpoint timeouts, shared offline notice, 1.5 s local confirm with one POST, cached barcode skips lookup, "Looking up…" + way back) — **PASS**, except point 2 when the refresh hangs. New tests checked for frozen mocks; none found.

## Test results

| command | result |
| --- | --- |
| `npm --prefix bread-sheet-app run typecheck` | exit 0 |
| `npm --prefix bread-sheet-app run lint` | exit 0 |
| `npm --prefix bread-sheet-app test` | 66 suites / 844 tests pass, exit 0 |
| `test:e2e` | not run here (coordinator reported 17 green) |
| `test:maestro` | not run (skipped; no SDK/AVD/Maestro provisioned) |
| server typecheck/tests | not run — server diff is main's P9-018 merge |

## Blocking defect — a hung refresh wedges auth-js for the life of the process

`_callRefreshToken` hands every later caller `this.refreshingDeferred.promise` and clears it only in its own `finally` (GoTrueClient.js:4260, 4399); `_refreshAccessToken` retries a fetch with no timeout, and React Native's OkHttp defaults are `connectTimeout(0)` / `readTimeout(0)` (OkHttpClientProvider.kt:52-54). So once `/token` hangs — the weak-reception model this ticket is about — the deferred never settles: every `authHeaders` waits and times out at 8 s forever, `_autoRefreshTokenTick` skips while a refresh is in flight (4751), and `signOut()` hangs through `_useSession` (3453) too. Only force-quitting recovers.
Repro against the installed auth-js (three `getSession()` calls, never-resolving `/token`): `first: gave-up second: gave-up third: gave-up tokenCalls 1`.

## Simplicity & maintainability

One timeout mechanism, one reachability flag, one session source — no second session store, no connectivity library. Notes only: `api.ts` clears the reachability flag in two places (`send` on an HTTP error, `request` on success); `useCachedResource` carries a local and a shared `isOffline` and a subtle `reseed(preserveStatus)` flag; a flush that both syncs and drops waits on the follow-up GET before publishing. Follow-up: `signOut()`'s own calls are unbounded, so a hang there leaves the Profile screen silently doing nothing.

## Design & usability

"Saved on this device" now reads "We'll sync your rating when the server can be reached" — right for weak reception, and it no longer claims you are offline. Gtin resolver's "Looking up…" and "Back to Scan" read well; the unknown-barcode dead-connection wait is the full 10 s, as asked. No screenshots taken (no browser here).

## Open question

1. Bound the token refresh itself, not just the wait for it. A hung `/token` fetch means the app never comes back online, the outbox never drains, the offline notice never clears and even sign-out hangs. Suggested: give the auth client a bounded fetch in `lib/supabase.ts` (`createClient(url, key, { global: { fetch } })` aborting auth requests after ~10 s) so auth-js's single-flight clears and the next attempt can succeed. Add a test (real auth client, `/token` hangs then answers) asserting the outbox drains and `isOffline` clears, plus an e2e step in `offline-start.spec.ts` that releases the hanging routes and asserts the notice clears and the queued rating syncs.
