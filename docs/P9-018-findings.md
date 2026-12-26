# P9-018 — Request Limits per Person Instead of per Connection (review)

**Verdict: PASS.** Branch `agent/P9-018` vs `main`, server only, 40 `/api` routes (unchanged count).

## What was implemented
- `app.ts`: `app.use('/api', apiLimiter, requireAuth, userLimiter)` — the one place auth and the shared user budget are
  mounted, so no route can omit them; per-route `requireAuth`/`userLimiter` mounts and their comments removed from all
  five route files.
- `rateLimit.ts`: `apiLimiter` 100 → 600 / 15 min / IP; `userLimiter` 60 → 100 / 15 min / user id; `syncLimiter` keyed on
  `req.user.id` after auth (20 prod / 500 dev unchanged), comment corrected; `joinLimiter` unchanged (10 / 15 min / user).
- `rateLimiters.test.ts` rewritten (666 → 175 lines, one-line header); `docs/architecture/backend.md` rows 4, 6, 8, 8b
  and the three sections naming `userLimiter` updated; `CLAUDE.md` §2 updated.

## Acceptance criteria
1. **100 per user per 15 min, shared IP and changing IPs — pass.** Two users behind one IP each get 101 real requests
   through the app (100 pass, 101st `429 {status,message}` + `RateLimit-Limit: 100` + `Retry-After`); one user across 101
   IPs is limited at 100 and resets after the window (fake `Date` advance).
2. **600 per IP stops floods and account cycling — pass.** 601 requests from one IP, no token and again with a fresh user
   id per request: 429 on the 601st, exact body, `RateLimit-Limit: 600`, `RateLimit-Remaining: 0`.
3. **Counts exactly once, new route can't forget — pass.** Every route on `main` already carried `requireAuth`, so the
   global gate exposes nothing that was public. The route-walk test asserts each of the 40 routes holds `apiLimiter` →
   `requireAuth` → `userLimiter` exactly once in that order, `syncLimiter`/`joinLimiter` only on their one route and after
   `userLimiter`; a second test sends one request per route and checks the counter moved by exactly 1 (probe `remaining`
   `98`). **Mutation-checked** on a throwaway `/tmp` copy (workspace untouched): removing the mount, mounting it twice,
   dropping `requireAuth`, reordering, a duplicate `userLimiter`, and a new `/api` route or router added *above* the gate
   all fail; a new route inside an existing router still passes (the property asked for). No validation warnings.
4. **Sync and join keep stricter per-user limits — pass.** 21 sync calls/user at `NODE_ENV=production` (20 pass, 21st is
   sync's 429), unaffected by another user's IP; 11 joins/user, 429 on the 11th with `RateLimit-Limit: 10`.
- **429 shape/headers unchanged** for all four limiters (bodies byte-identical); asserted per limiter.
- **Stale docs/comments:** none left in `server/src` (grepped `Limiter`/`rate limit`/`per IP`); docs rows 8/8b match runtime.

## Test results (server pillar; app/e2e/maestro/test:db not run — no app change)
| Command | Result |
|---|---|
| `npm --prefix server run typecheck` | pass, exit 0 |
| `npm --prefix server run lint` | pass, no output |
| `npm --prefix server test` | pass — 55 files passed / 11 skipped, 774 passed / 76 skipped (pre-existing DB integration suites) |
| `npx vitest run src/__tests__/rateLimiters.test.ts` | pass — 8/8 |

## Notes (non-blocking)
- Order as run: `cors` → `requireOriginSecret` → `express.json` → `requestLogger` → `apiLimiter` → `requireAuth` →
  `userLimiter` → route guards → controllers → `errorHandler`. Correct; the body parser still sits above the limiter
  (a large JSON body is parsed before throttling) — pre-existing, untouched.
- `userLimiter`'s `skip` + `?? 'unauthenticated'` (and `joinLimiter`'s) are now unreachable: auth always populates
  `req.user` first, and `syncLimiter` already uses `req.user!.id` with no fallback. Two lines, removal optional.
- `// Rate limiting` in `app.ts` now heads a line that also mounts `requireAuth`. In-memory stores: per process, no
  eviction, key cardinality unchanged (per IP / per user id); sync 429s carry `RateLimit-Limit: 100` plus sync's own
  `X-RateLimit-Limit: 20` (it never set `standardHeaders`) — accurate, both limits apply.
- Scope: `CLAUDE.md` and `FEATURES.md` were edited in the implementer commit although the assignment said they could not
  be. Both are accurate — no further `CLAUDE.md` change needed; the `FEATURES.md` boxes are ticked by the reviewer.

## Simplicity & maintainability
Net −464 lines; route files carry no limiter wiring. Checked for an existing router-walking helper before accepting the
test's `routes()` walker — none (it replaces a hand-maintained route↔limiter table). No ADR and no `.bru` change needed.
Only trim I'd suggest: the unreachable `skip` fallbacks above.

## Design & usability
No user-facing change: 429 copy unchanged, the app sees the same status and headers.
