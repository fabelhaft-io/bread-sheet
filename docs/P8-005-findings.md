# TICKET-P8-005 Findings — Close the Remaining Offline-Queue Timing Gaps

**Verdict: PASS** (reviewer, branch `agent/P8-005`, worktree `/home/claude/bread-sheet-agent-P8-005`).
Third review cycle. The one blocking item from the previous round — the surviving mutation on
`hooks/use-my-rating.ts`'s `expectedUserId` guard — is fixed and its mutation killed. All three
acceptance criteria are met and executed.

## What changed since the last review

`git diff afc85d8...HEAD` is a single added line in `hooks/use-my-rating.test.tsx`:
`overlays a queued change onto a cold GET response` now asserts
`expect(mockApiGet).toHaveBeenCalledWith('/api/users/me/ratings', { expectedUserId: 'u1' })`.
No production code changed, so the previous cycle's evidence for the rest of the diff still stands.

## Acceptance criteria

- [x] **A user switch at any await during a flush leaves both users' caches, queues and badges
  correct, covered by tests.** `outbox.test.ts` "isolates both accounts during %s" pauses each of
  the 8 awaits in a flush, switches to B, and asserts both namespaces plus `aborted: true`;
  `use-outbox.test.tsx` covers the badge side (aborted pass ignored, badge scoping, enqueue guard).
- [x] **Removing any single active-user check fails a test.** 21 checks, 21 killed — this cycle
  re-ran the one that previously survived (below); the other 20 were mutation-killed in the previous
  cycle against byte-identical production code.
- [x] **A queued rating whose product is only cached on disk still shows after a cold start.**
  `home-screen.test.tsx` "recovers a queued rating from the disk-only product cache on an offline
  cold start"; killing the `await readCache<ProductsDoc>(PRODUCTS_DOC)` fallback fails it.

## Test results (this cycle)

| Command | Exit | Observed |
| --- | --- | --- |
| `npm --prefix bread-sheet-app run typecheck` | 0 | clean (`tsc` app + test configs) |
| `npm --prefix bread-sheet-app run lint` | 0 | clean (`expo lint && eslint scripts`) |
| `npm --prefix bread-sheet-app test` | 0 | 62 suites / 797 tests passed |
| `npm --prefix bread-sheet-app run test:e2e` | — | not_run: `bread-sheet-app/.env` absent and no `EXPO_PUBLIC_*` vars set (`ls` → ENOENT, `env | grep -c EXPO_PUBLIC` → 0), so the Supabase guest sign-in every spec needs cannot run. Incidental to this ticket's deliverable (pure offline logic, covered by jest); environment gap, not a code failure. |
| `server` typecheck/tests | — | not_run: `server/` untouched by the diff |
| `npm --prefix bread-sheet-app run test:maestro` | — | not_run: script exists, but no camera/scan file is in the diff (`git diff --name-only` has no scan/camera/barcode/maestro path) |

### Mutation re-check (the previously surviving guard)

Throwaway copy of `bread-sheet-app` under the worktree with `hooks/use-my-rating.ts:48` changed to
`api.get<RatingEntry[]>('/api/users/me/ratings')` (options object deleted), jest over
`hooks/use-my-rating.test.tsx lib/offline app/(tabs)/home-screen.test.tsx hooks/use-outbox.test.tsx`:
**1 failed / 97 passed**, failure at `use-my-rating.test.tsx:95` —
`Expected: "/api/users/me/ratings", {"expectedUserId": "u1"} / Received: "/api/users/me/ratings"`.
The copy was removed; `git status --short` is clean.

## Simplicity & maintainability

- The fix is one assertion reusing the pattern `outbox.test.ts:344` already uses — no new helper,
  no new fixture.
- Carried over from the previous cycle, non-blocking taste notes: `readRatingsWithOutbox`'s
  `return base || merged.length ? merged : null` reads as a precedence puzzle; `visibleRatingsCache`
  lives in `outbox.ts` rather than beside the other cache descriptors in `caches.ts`.
- No endpoint change (no `docs/bruno/*.bru` update), no ADR warranted; `docs/architecture/frontend.md`
  matches the shipped behaviour including the on-disk products fallback and the per-user `inFlight` map.

## Design & usability

No new screen, control or copy on this ticket. Badges stay hidden while the incoming account's
queue hydrates and an aborted flush no longer clears them. Not screenshotted (Expo web needs the
same missing Supabase config, and this harness shows no images); judged from the code, nothing to flag.

## Scope check

`docs/P8-005-findings.md` is this review's own findings doc — in scope. Every other changed file is
under `bread-sheet-app/` or `docs/architecture/`; `server/`, `terraform/`, workflows and `.env`
untouched.

## Open questions

None.
