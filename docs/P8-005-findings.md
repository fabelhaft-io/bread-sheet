# TICKET-P8-005 Findings — Close the Remaining Offline-Queue Timing Gaps

**Verdict: BLOCKED** (reviewer, branch `agent/P8-005`, worktree `/home/claude/bread-sheet-agent-P8-005`).
AC 1 and AC 3 are met and executed; **AC 2 is not** — two active-user checks in the diff can be
deleted with all 795 tests still green, one of them a real cross-account write.

## What was implemented

- `FlushResult.aborted`: every mid-pass user change returns `abortedFlush` instead of
  `remaining: []`; `useOutbox()` ignores `aborted` results and scopes pending badges to the account
  whose queue hydrated (`queueSnapshot.userId === userId`).
- `inFlight` is per-user (`Map<user, Promise>`); `flushOutbox(userId)` refuses to start for an
  account that is no longer active; `api.get/post` take `expectedUserId`, 401-ing in `authHeaders`
  if `getSession()` resolves to another account; `upsertCachedRating(entry, userId)` takes the
  flushing user instead of re-reading the active one.
- `reconcileRatingsWithOutbox` is async and reads the `products` document from **disk** when a
  queued rating has no other base; `readRatingsWithOutbox` / `visibleRatingsCache` replace the
  in-memory-only `peekOutbox()`/`ratingsCache.peek()` reads on Home and `useMyRating`.
- `store.readCache` deletes a bad document for the account it read, not whichever is active by then;
  `docs/architecture/frontend.md` updated to match.

## Acceptance criteria

- [x] **User switch at any await during a flush.** `outbox.test.ts` pauses each of the 8 awaits in a
  pass (initial queue read, synced-rating cache read, latest queue read, queue write, revalidation
  GET / cache read / product read / disk write), switches to B, and asserts both namespaces
  afterwards; `use-outbox.test.tsx` covers the badge side.
- [ ] **Removing any single active-user check fails a test.** Not met — see below.
- [x] **Disk-only product survives a cold start.** `home-screen.test.tsx` "recovers a queued rating
  from the disk-only product cache on an offline cold start" resets the memory mirror, asserts both
  `peek()`s are `null`, and asserts the row renders. Verified to fail if `reconcileRatingsWithOutbox`
  stops reading `PRODUCTS_DOC`.

## Test results

| Command | Exit | Result |
| --- | --- | --- |
| `npm --prefix bread-sheet-app run typecheck` | 0 | clean |
| `npm --prefix bread-sheet-app run lint` | 0 | clean |
| `npm --prefix bread-sheet-app test` | 0 | 62 suites, 795 tests passed |
| `npm --prefix bread-sheet-app run test:e2e` | — | not_run: needs a local Supabase stack and `bread-sheet-app/.env` (absent, and no `EXPO_PUBLIC_*` vars set, so the guest sign-in every spec needs cannot run). Environment gap. |
| `server` typecheck/tests | — | not_run: `server/` untouched |
| `test:maestro` | — | not_run: no camera/scan code in the diff |

## Mutation check (evidence for AC2)

Run on a throwaway copy of `bread-sheet-app` in a scratch directory (worktree source never edited,
scratch removed); 16 active-user checks mutated one at a time over the offline/api/hook suites.

**KILLED (14):** `flushOutbox` entry guard; flush loop guard; post-loop guard; after latest
`readOutbox`; after the outbox write; after revalidation; after the revalidation GET / cache read /
reconcile; both `upsertCachedRating` guards; `authHeaders`' `expectedUserId` check; `useOutbox`
flush-result check; `useOutbox` badge scoping.

**SURVIVED (2):**

1. `hooks/use-my-rating.ts:57` — `if (getActiveCacheUser() === userId) await ratingsCache.write(merged)`
   deleted → 6/6 `use-my-rating.test.tsx` and the whole suite still pass. A **real** guard: the new
   `await readRatingsWithOutbox(fresh)` sits between the GET and the write, so a switch there lands
   A's ratings in B's cache.
2. `hooks/use-outbox.tsx` `enqueue` — `if (userIdRef.current === userId)` before `setQueueSnapshot`
   deleted → nothing fails. On inspection it is unobservable: the `queueSnapshot.userId === userId`
   scoping already hides a stale snapshot, so it is a second mechanism for one outcome.

## Simplicity & maintainability

- Survivor 2 is dead weight — delete the branch, behaviour is unchanged.
- `readRatingsWithOutbox`'s `return base || merged.length ? merged : null` is a precedence puzzle;
  an explicit two-line form says the same thing.
- `visibleRatingsCache` lives in the outbox module rather than beside the other cache descriptors in
  `caches.ts`. Taste, not a blocker.
- Follow-up, not this ticket: `readRatingsWithOutbox` reads ratings, outbox and the products
  document across awaits with no active-user check, so a switch mid-read can render a mixed snapshot
  for a frame. Read-only path, no write.

## Design & usability

No new screen or copy. Badges are now hidden while the incoming account's queue hydrates instead of
flashing the previous account's "Not synced yet" markers, and an abandoned flush no longer clears
them. I could not screenshot: the Expo web build needs the same missing Supabase config, and this
harness shows no images. Judged from the code, the behaviour is right; nothing to simplify.

## Open questions (blocking)

1. **Add the missing test for `use-my-rating.ts:57`**: resolve the ratings GET, switch the active
   cache user during the `readRatingsWithOutbox(fresh)` await, assert the new account's ratings
   cache is unchanged (and nothing was written for the old one).
2. **Decide the `enqueue` guard in `hooks/use-outbox.tsx`**: remove it (badge scoping already covers
   it) or add a test that fails without it — AC 2 requires every remaining active-user check to be
   load-bearing.
