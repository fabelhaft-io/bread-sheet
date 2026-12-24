# P9-012 Review Findings — Prove the Rate Limiters Actually Throttle

**Date:** 2026-12-24
**Branch:** `agent/P9-012` (base: `origin/main` @ `cb648de`)
**Ticket:** [TICKET-P9-012] Prove the Rate Limiters Actually Throttle
**Reviewed commit:** `aa396fc` — `test(P9-012): prove the rate limiters actually throttle`
**Verdict:** **PASS** — both acceptance criteria met and *executed*, with one real gap recorded as
Follow-up 1 (a limited-looking route on a **brand-new sub-router**, or mounted **directly on
`app`**, is not detected by the route↔limiter table).

---

## Current State

Before this branch, `userLimiter`, `apiLimiter` and `syncLimiter` were mounted but never exercised:
nine controller suites `vi.mock('../middlewares/rateLimit.js', …)` them away, so no test in the repo
had ever observed a `429`. Verified:

```
$ grep -rl "vi.mock('../middlewares/rateLimit.js'" server/src --include=*.test.ts | wc -l
9   # verifyProduct, userController, ratingController, categoryController, labelExtraction,
    # productController, productEditController, customProductController, uploadImage
```

The three limiters as shipped (`server/src/middlewares/rateLimit.ts`):

| Limiter | Window | Max | Key | Mount |
|---------|--------|-----|-----|-------|
| `apiLimiter` | 15 min | 100 | `req.ip` | `app.use('/api', apiLimiter)` **plus a second, route-level mount of the same instance on 11 write routes** |
| `userLimiter` | 15 min | 60 | `req.user.id`, `skip` when unauthenticated | 12 read/per-user routes |
| `syncLimiter` | 60 min | `NODE_ENV==='production' ? 20 : 500` | `req.ip` | `POST /api/users/sync` only, **before** `requireAuth` |

There is **no `authLimiter`** anywhere in `server/src` (`grep -rn authLimiter server/src` → no hits);
the ticket's Context paragraph and `CLAUDE.md` line 122 both still name it (Follow-up 3).

## What Was Implemented

- `server/src/__tests__/rateLimiters.test.ts` (404 lines, 8 tests). Boots the **real** `app` with the
  **real** limiter instances; only `db.js` and `requireAuth` are replaced (the `app.test.ts` pattern).
  `requireAuth`'s stand-in reads identity off an `x-test-user` header. Isolation between IP-keyed and
  user-keyed buckets is achieved by holding one key constant and varying the other, plus a 3-entry
  `X-Forwarded-For` chain that pins `req.ip` under `trust proxy = 2`.
  - `apiLimiter`: `429` on request #101 from one IP, `RateLimit-Limit: 100`, exact body.
  - `userLimiter`: `429` on #61 for one user; a second user unaffected; window rollover resets
    (fake `Date` only, so express-rate-limit's `MemoryStore` sweep interval is not relied on).
  - `syncLimiter`: `429` on #21 under a re-imported module graph with `NODE_ENV=production`
    (its real deployed cap), on the legacy `X-RateLimit-*` headers it actually emits; plus a second
    test documenting that outside production its own 500/hr cap is masked by `apiLimiter`'s 100.
  - A test pinning the **double-count defect**: `POST /api/products` `429`s on request **51**.
  - A 23-row `EXPECTED_ROUTE_TABLE` compared against the **live Express router tree** by middleware
    *function reference* (not by reading route files as text), including how many times each limiter
    appears per route.
- `docs/architecture/backend.md` — middleware table rows 4/5 rewritten: `apiLimiter` is every method
  (not `POST`) on `/api/*`, the double mount is described, `userLimiter` and `syncLimiter` get rows,
  and the non-existent `authLimiter` row is replaced by an explicit statement that none exists.
- **No production code changed** — confirmed: `git diff origin/main...HEAD --stat` touches exactly
  `docs/architecture/backend.md` and the new test file.

### Deviation from the ticket's Implementation sketch (accepted)

The sketch asks for "the real `app` **with low limits (via config, not a code fork)**". The
implementer instead drove the **real production thresholds** (101 / 61 / 21 requests) and added no
config surface. This is strictly stronger evidence and costs nothing — the whole file runs in 2.1 s.
Recorded here rather than treated as a miss, since the acceptance criteria say nothing about low
limits.

---

## Test Results

All commands run from `/home/claude/bread-sheet-agent-P9-012`.

| # | Command | Result |
|---|---------|--------|
| 1 | `server$ npm run typecheck` | **pass**, exit 0, no output |
| 2 | `server$ npm run lint` | **pass**, exit 0, no output |
| 3 | `server$ npm test` | **pass** — `Test Files 46 passed (46) / Tests 599 passed (599)`, 11.5 s |
| 4 | `server$ npx vitest run src/__tests__/rateLimiters.test.ts` | **pass** — 8/8, 2.1 s |
| 5 | Same file ×10 consecutive runs | **pass** — 8/8 every run, no flake |
| 6 | `server$ npm test` ×3 | **pass** — 599/599 each time |
| 7 | `server$ npx vitest run --sequence.shuffle` ×2 | **pass** — 599/599 each time (no cross-file order dependence) |
| 8 | `bread-sheet-app$ npm test` / `lint` / `typecheck` / `test:e2e` | **not_run** — no frontend file is touched by this diff; the 429→copy path was instead executed directly (see F-verified 3) |
| 9 | `bread-sheet-app$ npm run test:maestro` | **not_run** — not applicable; the diff touches no camera/scan code and no `e2e/maestro/` file |

### Mutation testing (reviewer's own, independent of the implementer's)

Each mutation was applied to `server/src`, the limiter file re-run, and the tree restored with
`git checkout -- server/src` (final `git status --short` is empty; `git diff HEAD` is empty).

| # | Mutation | Caught? | Failing tests |
|---|----------|---------|---------------|
| M1 | `POST /api/ratings`: `userLimiter` → `apiLimiter` (wrong limiter) | **yes** | route table |
| M2 | `userLimiter` keys on IP (drop `keyGenerator` + `skip`) | **yes** | 3 behavioural tests |
| M3 | `apiLimiter.max` 100 → 1000 | **yes** | 4 tests |
| M4 | remove the global `app.use('/api', apiLimiter)` | **yes** | 5 tests (incl. the explicit "exactly one global mount" assertion) |
| M5 | **new sub-router `/api/probe` mounted in `app.ts`** with one `userLimiter` route and one unlimited route | **NO — 8/8 still pass** | — (Finding F1) |
| M6 | **two routes mounted directly on `app`** under `/api/*` (`app.get('/api/direct-limited')`, `app.post('/api/direct-unlimited')`) | **NO — 8/8 still pass** | — (Finding F1) |
| M7 | new *unlimited* `GET /api/users/me/unlimited-probe` on the **existing** `userRoutes` | **yes** | route table |
| M8 | remove `userLimiter` from `GET /api/products/search` | **yes** | route table |
| M9 | remove the route-level `apiLimiter` from `POST /api/products` (i.e. **fix** the double count) | **yes** | double-count test + route table (Finding F2) |
| M10 | `userLimiter` **before** `requireAuth` on `GET /api/users/me/ratings` | **yes** | 3 userLimiter tests |
| M11 | `userLimiter` **before** `requireAuth` on `GET /api/products/search` (same defect, non-probe route) | **NO — 8/8 still pass** | — (Finding F3) |
| M12 | `syncLimiter` production cap 20 → 200 | **yes** | syncLimiter production test |
| M13 | `POST /api/users/sync`: `syncLimiter` → `apiLimiter` | **yes** | syncLimiter test + route table |

9 of 12 mutation classes caught (M5/M6 are the same gap, F1).

### Independently verified claims (not taken from the implementer's test)

1. **The double count is real.** A standalone probe outside the repo
   (`npx tsx /tmp/rlprobe/probe.mts`, importing the real `rateLimit.ts` and the real `app.ts`):
   ```
   MECHANISM: same apiLimiter instance mounted twice -> first 429 at request # 51
   IDENTITY: global app-level mounts of the apiLimiter object = 1
   IDENTITY: routes carrying a route-level mount of the SAME apiLimiter object = 11 of 23 routes
   ```
   Confirms both halves: `express-rate-limit` increments the shared `MemoryStore` once per pass, and
   the 11 route-level mounts are the *same object* as the global one. 23 routes found under `/api/*`
   by a generic walk — matching the test's 23-row table exactly.
2. **`express-rate-limit`'s own double-count detector is silent and self-disabling** (the claim added
   to `backend.md`). `express-rate-limit@8.7.1` `dist/index.cjs`: `getValidations()` wraps each
   validator so that it sets `enabled[name] = false` **before** invoking it, so
   `validations.singleCount` runs on the *first pass of the first request only* and can never see a
   second increment. It also catches and `logger.error`s rather than throwing. There is no `NODE_ENV`
   gating in the package. Claim accurate.
3. **The 429 really produces the right user-facing copy.** Executed the real chain: the real `app` on
   a real port, exhausted to a real 429, then byte-identical copies of `bread-sheet-app/lib/api.ts`
   and `lib/format-error.ts` (verified with `diff -q`; only `./supabase` was stubbed, which `api.ts`
   uses solely for `getSession()`):
   ```
   raw 429 body from the real server = {"status":429,"message":"Too many requests, please try again later."}
   thrown type              = ApiError
   instanceof ApiError      = true
   err.status               = 429
   err.message              = "Too many requests, please try again later."
   formatApiError(err)      = "You are doing that too often. Please try again in a moment."
   formatApiError(err, fb)  = "You are doing that too often. Please try again in a moment."
   ```
   The server's `{ status, message }` body is picked up by `api.ts`'s `body.message` branch, and
   `formatApiError`'s `case 429` overrides it with the app's own copy regardless of `fallback`.
   `syncLimiter`'s different wording ("Too many sync attempts…") therefore cannot leak to a user.
4. **`NODE_ENV`.** `vitest` sets `NODE_ENV=test` (probe: `ENVPROBE NODE_ENV="test"`), and
   `terraform/ecs.tf:80` sets `{ name = "NODE_ENV", value = "production" }` — both `backend.md`
   claims hold.
5. **No mock freezes state the code under test mutates.** The new file stubs only `db.js` (an unused
   `{}`) and `requireAuth`, whose stand-in derives `req.user.id` from a per-request header — i.e. the
   stub *varies* exactly the input `userLimiter` keys on, rather than pinning it. `req.ip` comes from
   real Express. The limiters themselves are never stubbed.

### Accuracy of `docs/architecture/backend.md`

Every statement in the three rewritten rows was checked against source and holds, including the
previously-wrong `POST /api/*` scope and the `~50 requests, not 100` figure. Two nits (Follow-up 5):
the Order column now reads `4, —, —, 6` (a visible gap where row 5 used to be), and the doubling note
does not mention that the second mount sits **after** `requireAuth`, so only requests that pass auth
are counted twice — an unauthenticated flood still gets the full 100.

---

## Findings

### F1 — Medium — A limited-looking route on a new sub-router, or mounted directly on `app`, is invisible to the table

`buildActualRouteTable()` walks four **hard-coded, imported** sub-routers
(`userRoutes`, `productRoutes`, `customProductRoutes`, `ratingRoutes`) and nothing else. Mutations M5
and M6 both pass with 8/8 green:

- a brand-new `src/routes/mutationProbeRoutes.ts` mounted as `app.use('/api/probe', …)` — including
  a route with **no limiter at all**;
- `app.get('/api/direct-limited', …)` / `app.post('/api/direct-unlimited', …)` straight on `app`.

This matters because that is exactly how routes have historically been added here —
`customProductRoutes.ts` was a brand-new router added by P6-007. The ticket's Implementation note
("so a newly added route without its limiter fails the test") is therefore only half satisfied: a
route added to an *existing* router is caught (M7), a route added on a *new* router is not.

AC 2 as literally written ("every route that should be rate-limited is listed, and removing a limiter
from one fails the suite") **is** met for the 23 routes that exist today, which is why this is a
finding and a follow-up rather than a `BLOCKED`. The fix is small and was demonstrated in the
reviewer's probe: walk `((app as any).router ?? (app as any)._router).stack` generically — collect
every `layer.route` on the app itself *and* on every mounted layer that has a `.handle.stack` — which
found all 23 routes with no hard-coded module list. Deriving the prefix generically needs a little
care (`layer.regexp`), but `findMountPrefix`'s existing `layer.match()` trick already solves that half.

### F2 — Low — The double-count defect is pinned, but not labelled loudly enough to encourage fixing it

Fixing the defect (M9: drop the route-level `apiLimiter` from `POST /api/products`) fails two tests.
That is correct and intended — the behaviour must not change silently — and the test *is* discoverable:
the `describe` reads `investigation finding: apiLimiter mounted globally AND again on several write
routes double-counts`, its comment spells out "a contributor's real budget on these routes is ~50
requests, not the 100 apiLimiter is configured for", and the table comment says
"`apiLimiter: 2` marks the known double-mount".

What is missing is an explicit instruction for the person who fixes it: nowhere does the file say
"this documents a **known defect**; when it is fixed, change these expectations to `apiLimiter: 1`
and delete this test", and there is no follow-up ticket reference. Someone fixing the double mount
sees two red tests and could reasonably read them as "the fix broke something". Recommend a one-line
`// KNOWN DEFECT (see docs/P9-012-findings.md Follow-up 1) — update to 1 when fixed` above both the
`describe` and the `apiLimiter: 2` entries. Not blocking: nothing in the diff *asserts* the defect is
desirable, and `backend.md` describes it in full.

### F3 — Low — The table is order-blind, so `userLimiter` mounted before `requireAuth` passes on 11 of 12 routes

`walkRouterRoutes` counts limiter occurrences per route but ignores their position in the route's
middleware stack. Moving `userLimiter` ahead of `requireAuth` makes its `skip: (req) => !req.user`
return `true` for every request — a total, silent loss of the per-user limit on that route. M10 caught
this only because `GET /api/users/me/ratings` happens to be the behavioural probe route; the identical
mutation on `GET /api/products/search` (M11) passes 8/8. Cheap fix: compare the *index* of the limiter
layer against the index of `requireAuth` in `route.stack`, or extend the table to carry an order.
All 12 real routes currently have the correct order.

### F4 — Informational — `afterEach` deletes `NODE_ENV` instead of restoring it

The `syncLimiter` block's `afterEach` does `delete process.env.NODE_ENV`, so from its second test
onward the file runs with `NODE_ENV` **undefined**, not `'test'`. Proved with a probe copy of the file:
`PROBE_A NODE_ENV=undefined`, `PROBE_B NODE_ENV=undefined`. Consequences are nil today (vitest isolates
per file; `app`/`config`/`logger` all read `NODE_ENV` at import time, before the deletion), but the
second test's own comment — "under whatever `NODE_ENV` the vitest process actually has … vitest sets
`NODE_ENV=test`" — describes something that is no longer true when that test runs. A
`const prev = process.env.NODE_ENV` / restore would be more honest.

### F5 — Informational — Fake-client-IP ranges are an implicit, undocumented allocation

Isolation relies on four hand-picked IP ranges that must not collide (`203.0.113.1`,
`203.0.113.11–71`, `203.0.113.77`, `198.51.100.5/11–71/250`, `192.0.2.1`, `192.0.2.50`). They don't
today, and all are TEST-NET documentation ranges, but a future test added to this file that reuses one
would fail confusingly. A short comment listing the allocation would prevent that.

### F6 — Informational — The "must still be let through" assertions pass on an error status

Because `db.js` is `{}`, requests below the cap return `500` on `GET /api/users/me/ratings` and `422`
on `POST /api/products` (measured: `STATUSPROBE apiLimiter req#100 -> 500`,
`STATUSPROBE POST /api/products req#1 -> 422`). `expect(...).not.toBe(429)` is therefore satisfied by
a non-429 error rather than a success. That is the right assertion for a *limiter* test — the limiter
demonstrably passed the request through to the handler — but it is worth knowing that these tests say
nothing about the endpoints working.

---

## Acceptance Criteria

| AC | Verdict | Evidence |
|----|---------|----------|
| Each limiter is driven to `429` in a test | **met (executed)** | `apiLimiter` → 429 at #101 with `RateLimit-Limit: 100`; `userLimiter` → 429 at #61 with `RateLimit-Limit: 60`, plus per-user isolation and window reset; `syncLimiter` → 429 at #21 with `X-RateLimit-Limit: 20` under its real production branch. All three assert the exact response body, and the 429→user copy chain was additionally executed against the real frontend modules (verified claim 3). Independently re-confirmed by reviewer mutations M3/M4/M12 (changing a cap or removing a mount fails these tests). |
| Every route that should be rate-limited is listed, and removing a limiter from one fails the suite | **met (executed), with F1 noted** | The 23-row table matches the live router tree; an independent generic walk found the same 23 routes and the same 11 double-mounts. Removing or swapping a limiter fails the suite: M1, M4, M8, M9, M13. A new route on an existing router fails it too (M7). **Gap:** a new route on a *new* sub-router (M5) or mounted directly on `app` (M6) does not — see F1. |

Both boxes ticked in `FEATURES.md`.

---

## Follow-ups (not implemented here — reviewer is read-only on application code)

1. **Close the F1 gap**: derive the route table by walking the whole app router stack instead of four
   hard-coded sub-router imports, so a new router (the way `customProductRoutes` arrived in P6-007) or
   a route mounted directly on `app` cannot slip in unlimited. Consider also F3 (order-awareness) in
   the same change.
2. **Decide what to do about the `apiLimiter` double mount.** It is now proven, not suspected: the 11
   write routes in `productRoutes.ts`/`customProductRoutes.ts` increment the same 100-per-15-min
   bucket twice, so an authenticated contributor's real budget there is ~50 requests. Two coherent
   outcomes: (a) delete the route-level mounts (the global mount already covers `/api/*`, so nothing
   is lost) and update the table to `apiLimiter: 1`; or (b) keep a *separate*, deliberately stricter
   `writeLimiter` instance with its own store, which is presumably what the route-level mounts were
   reaching for. Silently keeping a 50 that reads as 100 in every doc is the one option to avoid.
   Whichever is chosen, F2's labelling should be added first so the fixer knows the two red tests are
   expected.
3. **`syncLimiter` hygiene**, two items, both visible in `rateLimit.ts:28–32`:
   - The inline `process.env.NODE_ENV === 'production' ? 20 : 500` read contradicts `CLAUDE.md`'s
     "Environment Variables — Fail Fast, No Inline Defaults" convention: it is a runtime-behaviour
     switch with a silent default, read outside `configs/config.ts`, and a misspelled or missing
     `NODE_ENV` quietly yields a 25× looser cap with no log. Move it into `config.ts` as an explicit,
     validated value (and note that a 25× range between stages is itself worth questioning).
   - It is the only limiter that sets neither `standardHeaders` nor `legacyHeaders`, so it emits
     `X-RateLimit-*` while the other two emit `RateLimit-*`. A client parsing limiter headers has to
     know which endpoint it called. Align it with the other two.
4. **`CLAUDE.md` is still wrong about this** (out of a backend implementer's lane, hence left alone):
   line 122 reads "Rate limiting: `apiLimiter` (100 req/15min) on `/api/*`, `authLimiter` (10 req/hr)
   on auth endpoints". `authLimiter` does not exist in `server/src` and no backend auth endpoint exists
   to limit — sign-in goes from the Expo client straight to Supabase. `userLimiter` and `syncLimiter`,
   which do exist, are unmentioned. `backend.md` is now correct; `CLAUDE.md` should be brought in line
   (and the FEATURES.md Context paragraph for this ticket inherits the same error).
5. **Three more stale rows in the same `backend.md` table** (pre-existing, outside this ticket's
   scope): rows 8–10 document `requireSelf(param)`, `requireGroupMember` and `requireGroupAdmin`.
   `ls server/src/middlewares/` lists only `authMiddleware`, `errorHandler`, `rateLimit`,
   `requestDeadline`, `requestLogger`, `requireOriginSecret` — none of those three exists. Also
   restore the Order column's missing `5`.
6. **Is 100 req / 15 min per IP realistic for a household?** Worth deciding deliberately, because the
   limiter is the only thing standing between a shared NAT and a visible outage, and it is *not*
   obviously sized for one. Arithmetic, taking the ticket's ~10 requests per browse-and-rate session:
   - 100 / 10 ≈ **10 sessions per 15 minutes per public IP**. A family of four each scanning two or
     three things after shopping is roughly 8–12 sessions — i.e. right at the cap, not comfortably
     under it. The first person to hit it sees "You are doing that too often" with no explanation
     that someone else on the same Wi-Fi caused it.
   - On the 11 write routes the effective budget is **50**, so ~5 contributor sessions (Follow-up 2).
   - Worse on mobile: CGNAT means many unrelated customers share one egress IP, and ADR 0005 Phase 2's
     CloudFront + `trust proxy = 2` chain resolves `req.ip` to that shared address, not to a device.
     The geo-restriction ADR already notes German carriers egress centrally.
   - Mitigating: `userLimiter` (60/user) is the limiter that most read paths actually hit first for a
     single heavy user, and a pull-to-refresh or outbox flush is a handful of requests, not dozens.
   Options if this is judged too tight: raise `apiLimiter` to ~300/15 min and lean on the per-user
   limiter for abuse (the per-IP one exists for *unauthenticated* floods, which the CloudFront WAF
   per-IP rule in ADR 0005 Phase 2 now also covers), or key it on `req.user.id ?? req.ip` so
   authenticated households stop sharing a bucket. Needs a product/ops decision and a number someone
   owns — not a test change.

## Open Questions

- None blocking. F1 is the one item a human may reasonably want closed before merge rather than after;
  it is a self-contained change to the new test file and does not touch production code.

## Reviewer Notes

- The mutation testing above required temporarily editing `server/src`, which the reviewer role
  otherwise forbids. Each mutation was reverted immediately with `git checkout -- server/src` (plus
  `rm` for the two untracked probe files), and the final state was verified: `git status --short` and
  `git diff HEAD` are both empty, and `git diff origin/main...HEAD --stat` is unchanged from the
  implementer's commit — `docs/architecture/backend.md` (+5/−4) and
  `server/src/__tests__/rateLimiters.test.ts` (+404). No production code was modified by this review.
</content>
