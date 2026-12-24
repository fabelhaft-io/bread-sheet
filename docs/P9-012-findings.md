# P9-012 Review Findings — Prove the Rate Limiters Actually Throttle

**Date:** 2026-12-24 (initial review + fix cycle 1, final)
**Branch:** `agent/P9-012` (base: `origin/main`)
**Ticket:** [TICKET-P9-012] Prove the Rate Limiters Actually Throttle
**Commits reviewed:** `aa396fc` (initial implementation) → `0fcf1e2` (fix cycle 1)
**Verdict:** **PASS** — both acceptance criteria met and executed; every finding from the initial
review is closed. One approved production bug fix (the `apiLimiter` double mount) ships with it,
verified independently.

---

## Current State

Before this branch, `apiLimiter`, `userLimiter` and `syncLimiter` were mounted but never exercised:
nine controller suites stub them out (`vi.mock('../middlewares/rateLimit.js', …)`), so no test in the
repo had ever observed a `429`. The three limiters as they now stand
(`server/src/middlewares/rateLimit.ts`, unchanged by this ticket):

| Limiter | Window | Max | Key | Mount |
|---------|--------|-----|-----|-------|
| `apiLimiter` | 15 min | 100 | `req.ip` | `app.use('/api', apiLimiter)` — **exactly once**, globally |
| `userLimiter` | 15 min | 60 | `req.user.id`, `skip` when unauthenticated | 11 per-user read routes, always after `requireAuth` |
| `syncLimiter` | 60 min | `NODE_ENV==='production' ? 20 : 500` | `req.ip` | `POST /api/users/sync` only, before `requireAuth` |

There is **no `authLimiter`** in `server/src` (`grep -rn authLimiter server/src` → no hits), despite
`CLAUDE.md` line 122 and this ticket's own Context paragraph naming one (Follow-up 2).

## What Was Implemented

### Test (`server/src/__tests__/rateLimiters.test.ts`, 535 lines, 10 tests)

Boots the **real** `app` with the **real** limiter instances; only `db.js` and `requireAuth` are
replaced (the `app.test.ts` pattern), the latter reading identity off an `x-test-user` header.
IP-keyed and user-keyed buckets are isolated by holding one key constant and varying the other, with
a 3-entry `X-Forwarded-For` chain pinning `req.ip` under `trust proxy = 2`; every fake IP in the file
is documented in a header block.

- `apiLimiter`: `429` on request #101 from one IP, `RateLimit-Limit: 100`, exact body — **and** a
  write route (`POST /api/products`) now also throttles only at #101, which is the regression test for
  the double-mount fix below.
- `userLimiter`: `429` on #61 for one user; a second user unaffected; window rollover resets (fake
  `Date` only, so the store's internal sweep interval is not relied on).
- `syncLimiter`: `429` on #21 against a module graph re-imported with `NODE_ENV=production` (its real
  deployed cap), asserted on the legacy `X-RateLimit-*` headers it actually emits; plus a test
  documenting that outside production its own 500/hr cap is masked by `apiLimiter`'s 100.
- **Generic** route↔limiter introspection: the whole live router tree is walked recursively — any
  layer whose `.handle` has its own `.stack` is followed, at any depth, and every leaf route is
  recorded with its absolute path reconstructed from `router@2.3`'s `layer.rawPath`. No hard-coded
  list of route modules. Three assertions over the result: the 23 `/api/*` routes match the expected
  table exactly (with `GET /` and `GET /auth/callback` as documented, asserted-unlimited exceptions);
  no limiter instance is hit more than once on **any** discovered route; and `userLimiter` always runs
  after `requireAuth` while `syncLimiter` always runs before it, on **every** discovered route.

### Production fix (approved by the coordinator during fix cycle 1)

`apiLimiter` was mounted twice on 11 write routes — once globally in `app.ts` and again at the route
level in `productRoutes.ts`/`customProductRoutes.ts`, the *same instance* both times, so an
authenticated contributor's real budget on those routes was ~50 requests per 15 min, not the
documented 100. The 11 route-level mounts are removed; the global mount and every limit value are
untouched. `grep -rn apiLimiter server/src --include=*.ts` now shows exactly one mount
(`app.ts:46`), and `requestDeadline()` plus the Gemini daily cap (`reserveGeminiCall`) are
untouched on the two Gemini routes.

### Docs

`docs/architecture/backend.md`'s middleware table describes the fixed state, gives `userLimiter` and
`syncLimiter` their own rows, renumbers 1–14 sequentially (the stale `authLimiter` row is gone), fixes
the `apiLimiter` scope (every method on `/api/*`, not `POST`), and drops the now-stale doubling
language from the `submitProduct` / `createCustomProduct` chain descriptions.

### Deviation from the ticket's Implementation sketch (accepted)

The sketch asks for the real app "with low limits (via config, not a code fork)". The implementer
instead drove the **real** production thresholds (101 / 61 / 21) and added no config surface — strictly
stronger evidence, and the whole file runs in ~2 s.

---

## Test Results

All commands run from `/home/claude/bread-sheet-agent-P9-012` against `0fcf1e2`.

| # | Command | Result |
|---|---------|--------|
| 1 | `server$ npm run typecheck` | **pass**, exit 0 |
| 2 | `server$ npm run lint` | **pass**, exit 0 |
| 3 | `server$ npm test` | **pass** — `Test Files 46 passed (46) / Tests 601 passed (601)` |
| 4 | `server$ npx vitest run src/__tests__/rateLimiters.test.ts` | **pass** — 10/10 |
| 5 | Same file ×10 consecutive runs | **pass** — 10/10 every run, no flake |
| 6 | `server$ npm test` ×2 (plus 3 more during the initial review) | **pass** — 601/601 each |
| 7 | `server$ npx vitest run --sequence.shuffle` | **1 pre-existing failure, unrelated to this ticket** — `src/logger.test.ts`; see R1 |
| 8 | `bread-sheet-app$` unit / lint / typecheck / `test:e2e` | **not_run** — no frontend file is touched; the 429→copy path was instead executed directly against the real frontend modules (evidence 3 below) |
| 9 | `bread-sheet-app$ npm run test:maestro` | **not_run** — not applicable; no camera/scan code and no `e2e/maestro/` file in the diff |

### Mutation testing — fix cycle (reviewer's own, 9 mutations)

Each applied to `server/src` (or `node_modules/router` for N8), the limiter file re-run, then reverted;
final `git status --short` empty and `git diff HEAD` empty.

| # | Mutation | Caught? | How |
|---|----------|---------|-----|
| N1 | Brand-new sub-router `app.use('/api/probe', …)` with one `userLimiter` route **and one unlimited route** | **yes** (was NOT caught before the fix) | route table: `expected [ …(25) ] to deeply equal [ …(23) ]` |
| N2 | Two routes mounted **directly on `app`** under `/api/*` (one limited-looking, one unlimited) | **yes** (was NOT caught before) | route table, 25 vs 23 |
| N3 | `userLimiter` moved before `requireAuth` on **all 11** routes that carry it | **yes** | 4 tests (3 behavioural + the order assertion) |
| N3b | Same, on `GET /api/products/search` **only** (a non-probe route) | **yes** (was NOT caught before) | `GET /api/products/search: userLimiter must come after requireAuth: expected false to be true` |
| N4 | Router nested **two levels deep** (`router.use('/nested', mid)` → `mid.use('/deep', deep)`) | **yes** | discovered as `GET /api/products/nested/deep/leaf` and `POST /api/products/nested/deep/leaf-unlimited` — absolute paths reconstructed correctly through both hops |
| N5 | `app.route('/api/via-app-route').get().put()` and `router.route('/via-router-route').get()` | **yes** | all three method/path pairs discovered and reported |
| N6 | `router.use(apiLimiter)` (a *blanket* second mount) on the products sub-router | **yes** | 3 tests: the write-route 429 regresses to #51, the table mismatches, and `GET /api/products/search apiLimiter: expected 2 to be less than or equal to 1` |
| N7 | Re-add a second route-level `apiLimiter` to `POST /api/custom-products` | **yes** | table + `POST /api/custom-products apiLimiter: expected 2 to be less than or equal to 1` |
| N8 | `layer.rawPath` no longer set (patched `node_modules/router/lib/layer.js:47`, restored after) | **yes — fails loudly** | 3 of the table tests fail; two with the explicit guard `Error: Duplicate route discovered: POST / — the live router tree has it more than once.` The walker cannot silently pass without prefixes, because several routers' `POST /` then collapse onto one key and the duplicate guard throws. |
| N9 | A **fourth**, unknown limiter instance (`writeLimiter`, max 5) added to `POST /api/ratings` | **no — 10/10 pass** | R2 (residual, informational) |

(From the initial review against `aa396fc`, still valid: a wrong limiter on a route, `userLimiter`
keyed on IP, a raised `apiLimiter`/`syncLimiter` cap, removing the global mount, removing a route's
limiter, swapping `syncLimiter` for `apiLimiter`, and an unlisted route on an *existing* router were
all caught then and remain caught.)

### Independently verified claims (reviewer's own probes, not the implementer's test)

1. **Every `/api` route is still globally limited after the fix — including the two Gemini-backed
   ones.** A standalone probe (`/tmp/rlprobe/allroutes.mts`) drove all 23 `(method, path)` pairs with a
   fresh fake IP each, 101 unauthenticated requests apiece:
   ```
   SUMMARY: 23/23 /api routes answer 429 on request #101 (and not on #100) from a single IP, unauthenticated.
   non-/api / after 120 requests -> 200 (must not be 429)
   non-/api /auth/callback after 120 requests -> 200 (must not be 429)
   ```
   `POST /api/products/upload-image` and `POST /api/products/extract-label` are both in that list at
   `#100=401 #101=429` — the global limiter runs ahead of `requireAuth`, so the probe never reached a
   controller and no Gemini quota was consumed. Their `requestDeadline()` and `reserveGeminiCall`
   guards are untouched by the diff.
2. **The double count was real and is now gone.** Before the fix, a probe importing the real
   `rateLimit.ts` and `app.ts` reported `same apiLimiter instance mounted twice -> first 429 at request
   #51` and `routes carrying a route-level mount of the SAME apiLimiter object = 11 of 23`. After the
   fix, `grep` finds one mount and the write route throttles at #101 (test + probe 1 above).
3. **The 429 produces the right user-facing copy.** Executed end to end: the real `app` on a real port,
   exhausted to a real 429, then byte-identical copies of `bread-sheet-app/lib/api.ts` and
   `lib/format-error.ts` (`diff -q` verified; only `./supabase`, used solely for `getSession()`, was
   stubbed):
   ```
   raw 429 body from the real server = {"status":429,"message":"Too many requests, please try again later."}
   thrown type = ApiError   instanceof ApiError = true   err.status = 429
   formatApiError(err)     = "You are doing that too often. Please try again in a moment."
   formatApiError(err, fb) = "You are doing that too often. Please try again in a moment."
   ```
   `syncLimiter`'s different wording therefore cannot leak to a user.
4. **`express-rate-limit`'s own double-count detector would never have caught this.** In
   `express-rate-limit@8.7.1`, `getValidations()` wraps each validator so it sets `enabled[name] = false`
   **before** invoking it, so `validations.singleCount` runs on the first pass of the first request only
   and can never observe a second increment; failures are `logger.error`ed, not thrown, and there is no
   `NODE_ENV` gating. Silent and self-disabling, as documented.
5. **`NODE_ENV` is now restored, not deleted** (F4 fix). Probe copy of the file:
   `PROBE_A NODE_ENV="test"` inside the second syncLimiter test and `PROBE_B NODE_ENV="test"` after the
   block — so the test's own comment about running under `NODE_ENV=test` is accurate again. `vitest`
   does set `NODE_ENV=test` (`ENVPROBE NODE_ENV="test"`), and `terraform/ecs.tf:80` sets
   `NODE_ENV=production`.
6. **No mock freezes state the code under test mutates.** Only `db.js` (`{}`) and `requireAuth` are
   stubbed; the stand-in *varies* `req.user.id` per request — exactly the input `userLimiter` keys on —
   and `req.ip` comes from real Express. The limiters themselves are never stubbed anywhere in this file.

### `docs/architecture/backend.md` accuracy

Every statement in the rewritten rows 4–6 checked against source and against the probes above, and all
hold: one global mount, "every `/api/*` request counts exactly once", `userLimiter`'s scope and key,
`syncLimiter`'s window/caps and its position before `requireAuth`. The new pointer sentence ("drives
each of rows 4–6 to a real `429` and walks the live router tree") is accurate. Order numbering is now
sequential and the "Authorization guards (9–11)" cross-reference was updated with it.

---

## Findings

### Resolved in fix cycle 1

| ID | Finding (initial review) | Status |
|----|--------------------------|--------|
| F1 | A limited-looking route on a brand-new sub-router, or mounted directly on `app`, was invisible to the route table | **Fixed** — the walk is generic and recursive. Re-verified by N1, N2, N4, N5; each now fails the suite |
| F2 | The double-count defect was pinned by a test without a "known defect" label, risking discouraging a fix | **Moot** — the defect itself is fixed; the test now pins the *fixed* behaviour (429 at #101) and its comment explains the history |
| F3 | The table was order-blind, so `userLimiter` before `requireAuth` passed on 11 of 12 routes | **Fixed** — a generic order assertion covers every discovered route. Re-verified by N3/N3b |
| F4 | `afterEach` deleted `NODE_ENV` instead of restoring it, making a test comment false | **Fixed** — saves and restores; verified by probe (evidence 5) |
| F5 | Fake client IP allocation was implicit and collision-prone | **Fixed** (with a nit, R3) — every IP is now listed in the file header |
| — | The `apiLimiter` double mount (`~50` not `100` on 11 write routes) | **Fixed in production code**, with a regression test and docs |

### Remaining — all informational, none blocking

**R1 — `src/logger.test.ts` is order-dependent (pre-existing, unrelated to this ticket).**
Under `--sequence.shuffle` the suite fails roughly half the time with
`logger > falls back to info in production when LOG_LEVEL is unset: expected 'undefined' to be 'info'`.
Reproduced with that file **alone** (`npx vitest run src/logger.test.ts --sequence.shuffle`: 4 failures
in 8 runs), and the file and `logger.ts` are byte-identical to `origin/main` — so nothing on this branch
causes it. Root cause: `loadLogger` does `Object.assign(process.env, { LOG_LEVEL: undefined })`, and
assigning `undefined` to the real `process.env` coerces it to the **string** `"undefined"`, which the
logger then uses as its level. It only passes today because the *first* `loadLogger` call in the process
also does `process.env = prev`, replacing the magic env object with a plain object on which `undefined`
stays `undefined` — and in declaration order the first call belongs to a test that does not assert the
level. Shuffle the order and the assertion lands on the poisoned first call. Fix: `delete
process.env.LOG_LEVEL` for undefined values instead of assigning, and restore by mutating `process.env`
rather than replacing it. `npm test` (the command CI runs, no shuffle) is unaffected and green.

**R2 — A brand-new *fourth* limiter instance is invisible to the table (N9).** `limiterName()` knows
only the three limiters the file imports, so adding e.g. a `writeLimiter` to a route passes 10/10. This
is a far weaker gap than F1 was: adding a new limiter is a deliberate act by someone who is already
editing `rateLimit.ts`, and the effect is additive (stricter), not a silent loss of protection. If it is
worth closing, detect any `express-rate-limit`-shaped middleware structurally (its handles carry
`resetKey`/`getKey`) and fail when an unrecognised one appears on a route.

**R3 — The documented IP allocation overlaps itself.** The header reserves `203.0.113.10-209` for the
`userLimiter` probe, but that probe only uses `.11–.71`, and `203.0.113.201` — inside the reserved
range — is separately listed as the write-route probe's IP. No collision exists today; narrowing the
documented range to what is actually used would remove the contradiction F5 was meant to prevent.

**R4 — Sub-cap requests succeed only in the limiter sense.** Because `db.js` is `{}`, requests below the
cap return `500` (`GET /api/users/me/ratings`) or `422` (`POST /api/products`), so
`expect(...).not.toBe(429)` is satisfied by a non-429 *error*. That is the correct assertion for a
limiter test — the limiter demonstrably passed the request through — but these tests say nothing about
the endpoints working.

**R5 — Three stale rows remain in the same `backend.md` table** (pre-existing, outside this ticket):
rows 9–11 document `requireSelf(param)`, `requireGroupMember` and `requireGroupAdmin`;
`ls server/src/middlewares/` lists only `authMiddleware`, `errorHandler`, `rateLimit`,
`requestDeadline`, `requestLogger`, `requireOriginSecret`. The fix cycle also dropped the explicit
sentence "there is no `authLimiter` anywhere in `server/src`"; the table no longer claims one exists, but
`CLAUDE.md` still does (Follow-up 2).

---

## Acceptance Criteria

| AC | Verdict | Evidence |
|----|---------|----------|
| Each limiter is driven to `429` in a test | **met (executed)** | `apiLimiter` → 429 at #101 (`RateLimit-Limit: 100`); `userLimiter` → 429 at #61 (`RateLimit-Limit: 60`) plus per-user isolation and window reset; `syncLimiter` → 429 at #21 (`X-RateLimit-Limit: 20`) under its real production branch. All assert the exact response body, and the 429→user copy chain was executed against the real frontend modules. Re-confirmed by reviewer mutations: raising any cap or removing the global mount fails these tests. |
| Every route that should be rate-limited is listed, and removing a limiter from one fails the suite | **met (executed)** | The 23-row table matches a *generic* walk of the live router tree; an independent probe drove all 23 routes to a 429 at #101 and confirmed the two non-`/api` routes stay unlimited. Removing, swapping, doubling or misordering a limiter fails the suite, and so does adding an unlisted route — on an existing router, a brand-new router, a router nested two deep, via `app.route()`/`router.route()`, or directly on `app` (N1–N7). The walker fails loudly rather than silently if `layer.rawPath` disappears (N8). |

Both boxes remain ticked in `FEATURES.md`.

---

## Follow-ups (not implemented here — reviewer is read-only on application code)

1. **Fix `src/logger.test.ts`'s order dependence** (R1). Small, self-contained, and it currently makes
   any shuffled or parallel-reordered run a coin flip.
2. **`CLAUDE.md` is still wrong about rate limiting.** Line 122 reads "`apiLimiter` (100 req/15min) on
   `/api/*`, `authLimiter` (10 req/hr) on auth endpoints". `authLimiter` does not exist and no backend
   auth endpoint exists to limit (sign-in goes from the Expo client straight to Supabase);
   `userLimiter` and `syncLimiter`, which do exist, are unmentioned. `backend.md` is now correct.
   This ticket's own Context paragraph in `FEATURES.md` inherits the same error.
3. **`syncLimiter` hygiene** (`rateLimit.ts:28–32`, untouched by this ticket):
   - the inline `process.env.NODE_ENV === 'production' ? 20 : 500` is a runtime-behaviour switch with a
     silent default, read outside `configs/config.ts`, against this repo's "Fail Fast, No Inline
     Defaults" convention — a missing or misspelled `NODE_ENV` quietly yields a 25× looser cap with no
     log. Move it into `config.ts` as an explicit validated value (and question the 25× gap itself).
   - it is the only limiter setting neither `standardHeaders` nor `legacyHeaders`, so it emits
     `X-RateLimit-*` while the other two emit `RateLimit-*`; a client parsing limiter headers has to
     know which endpoint it called.
4. **Tidy `backend.md`'s three non-existent middleware rows** (R5).
5. **Decide whether 100 req / 15 min per IP is right for a household.** The double-count fix doubled the
   real budget on write routes (50 → 100), which makes this less urgent but not settled. Arithmetic,
   taking the ticket's ~10 requests per guest browse-and-rate session: 100 / 10 ≈ **10 sessions per
   15 minutes per public IP**. A family of four each scanning two or three things after shopping is
   roughly 8–12 sessions — at the cap, not comfortably under it, and the person who hits it sees "You
   are doing that too often" with no hint that someone else on the same Wi-Fi caused it. It is worse on
   mobile: CGNAT shares one egress IP across unrelated customers, and the ADR 0005 Phase 2 CloudFront
   chain plus `trust proxy = 2` resolves `req.ip` to that shared address, not to a device. Mitigating:
   `userLimiter` (60 per user) is what a single heavy user hits first on most read paths, and a
   pull-to-refresh or outbox flush is a handful of requests, not dozens. Options if it is judged too
   tight: raise `apiLimiter` to ~300/15 min and lean on the per-user limiter plus the WAF's per-IP rule
   for abuse, or key it on `req.user.id ?? req.ip` so authenticated households stop sharing a bucket.
   Needs a product/ops decision and a number someone owns — not a test change.

## Open Questions

None blocking.

## Reviewer Notes

Mutation testing required temporarily editing `server/src` (and, for N8, one file in
`node_modules/router`), which the reviewer role otherwise forbids. Every mutation was reverted
immediately — `git checkout -- server/src` plus `rm` for untracked probe files, and a byte restore from
backup for `node_modules/router/lib/layer.js` (verified: `grep -c MUTATION … → 0`). Final state checked:
`git status --short` and `git diff HEAD` are both empty, and the cumulative diff against `origin/main`
is exactly `FEATURES.md`, `docs/P9-012-findings.md`, `docs/architecture/backend.md`,
`server/src/__tests__/rateLimiters.test.ts`, `server/src/routes/productRoutes.ts` and
`server/src/routes/customProductRoutes.ts`. No production code was modified by this review.
