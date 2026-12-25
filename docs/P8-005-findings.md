# TICKET-P8-005 Findings — Close the Remaining Offline-Queue Timing Gaps

**Verdict: BLOCKED** (reviewer, branch `agent/P8-005`, worktree `/home/claude/bread-sheet-agent-P8-005`).
Both open questions from the previous round are fixed. AC 1 and AC 3 are met and executed; **AC 2 is
still not met by one check**: the `expectedUserId` guard `useMyRating` passes to its ratings GET can
be deleted with all 797 tests green.

## What changed since the last review

- `hooks/use-outbox.tsx` `enqueue` guard: now covered by "keeps B's hydrated badges when A's enqueue
  finishes after the switch"; the callback takes `[userId]` as a dep. Mutation-killed.
- `hooks/use-my-rating.ts:57` write guard: now covered by "does not cache a GET response if the
  account changes during outbox reconciliation", which parks a `getInfoAsync` inside
  `readRatingsWithOutbox(fresh)`, flips the active cache user, and asserts B's ratings document and
  an unchanged `files` map. Mutation-killed.

## Acceptance criteria

- [x] **User switch at any await during a flush.** `outbox.test.ts` "isolates both accounts during
  %s" pauses each of the 8 awaits (initial queue read, synced-rating cache read, latest queue read,
  queue write, revalidation GET / cache read / product read / disk write), switches to B, and
  asserts both namespaces and `aborted: true`. `use-outbox.test.tsx` covers the badge side.
- [ ] **Removing any single active-user check fails a test.** 21 mutations, 20 killed, **1
  survived** — see below.
- [x] **Disk-only product survives a cold start.** `home-screen.test.tsx` "recovers a queued rating
  from the disk-only product cache on an offline cold start". Killing the
  `await readCache<ProductsDoc>(PRODUCTS_DOC)` fallback fails it.

## Test results

| Command | Exit | Result |
| --- | --- | --- |
| `npm --prefix bread-sheet-app run typecheck` | 0 | clean |
| `npm --prefix bread-sheet-app run lint` | 0 | clean |
| `npm --prefix bread-sheet-app test` | 0 | 62 suites, 797 tests passed |
| `npm --prefix bread-sheet-app run test:e2e` | — | not_run: `bread-sheet-app/.env` absent and no `EXPO_PUBLIC_*` vars set, so the Supabase guest sign-in every spec needs cannot run. Environment gap. |
| `server` typecheck/tests | — | not_run: `server/` untouched |
| `test:maestro` | — | not_run: no camera/scan code in the diff |

## Mutation check (evidence for AC2)

Run over a throwaway copy of `bread-sheet-app` inside the worktree (source never edited, copy
removed), one check mutated at a time, jest over the offline/api/hook/home-screen suites.

**KILLED (20):** `flushOutbox` entry guard; loop guard; post-loop guard; after latest `readOutbox`;
after the outbox write; after revalidation; `fetchAndReconcileRatings`' after-GET / after-cache-read
/ after-reconcile guards; `api.post` and `api.get` `expectedUserId` in `outbox.ts`; both
`upsertCachedRating` guards; `authHeaders`' `expectedUserId` check; `useOutbox` `aborted`, the
`userIdRef` flush-result check, the `enqueue` guard and the badge scoping; `useMyRating`'s write
guard.

**SURVIVED (1):** `hooks/use-my-rating.ts:48` —
`api.get<RatingEntry[]>('/api/users/me/ratings', { expectedUserId: userId })` with the options
object deleted: 130/130 relevant tests pass, and the **full 62-suite, 797-test run still passes**
(the single failure in that scratch run is `scripts/test-maestro-wiring.test.js`'s repo-root
`.gitignore` check, which fails identically on the unmutated copy — a scratch-directory artifact,
not coverage). It is a real guard, not a duplicate: the line-57 check only protects the cache
*write*; this one is what stops the hook accepting another account's ratings list and setting it as
`rating` for the screen it was rendered for.

## Simplicity & maintainability

- `readRatingsWithOutbox`'s `return base || merged.length ? merged : null` (outbox.ts:326) is still
  a precedence puzzle; an explicit two-line form says the same thing. Taste, not a blocker.
- `visibleRatingsCache` sits in the outbox module rather than beside the other cache descriptors in
  `caches.ts`. Taste.
- No new duplication found: the `expectedUserId` plumbing is one option on the shared `request()`.
- `docs/architecture/frontend.md` matches the shipped behaviour (including the disk products read).
- No endpoint change, so no `docs/bruno/*.bru` update; no ADR warranted.

## Design & usability

No new screen, control or copy. Badges stay hidden while the incoming account's queue hydrates, and
an aborted flush no longer clears them. Not screenshotted (Expo web needs the same missing Supabase
config, and this harness shows no images); judged from the code, nothing to flag.

## Scope check

`docs/P8-005-findings.md` is this review's own findings doc — in scope.

## Open questions (blocking)

1. **Cover `hooks/use-my-rating.ts:48`'s `{ expectedUserId: userId }`, or remove it.** Either add an
   assertion to `use-my-rating.test.tsx` that the cold GET is issued with `{ expectedUserId: 'u1' }`
   (the same shape `outbox.test.ts:344` already uses), or delete the option and say in
   `frontend.md` that the cache write is the only guard for this hook. Deleting it reopens the
   display path above, so the test is the preferred fix.
