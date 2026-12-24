# TICKET-P9-014 Findings — Fix Unreliable Product Lookups

**Role: implementer.** This is the backend/implementer's notes, not a reviewer verdict — no
`PASS`/`BLOCKED` is claimed here. Branch `agent/P9-014` (cut from `origin/main`), worktree
`/home/claude/bread-sheet-agent-P9-014`.

## Current state (what was on `main` before this branch)

- `server/src/services/productService.ts#fetchFromOpenFoodFacts` made exactly one `fetch` call per
  lookup, with a 5 s `AbortSignal.timeout`, no custom `User-Agent`, and no retry of any kind.
- A non-`ok`, non-`404` response became a plain `new Error('Open Food Facts API error: ...')`.
  `errorHandler` has no special case for a bare `Error` with no `status`, so it fell to `status =
  appErr.status ?? 500` → a generic `500` with no `code`, collapsed client-side to "Something went
  wrong on our end. Please try again." — indistinguishable from any other bug.
- Nothing was logged about the failed attempt beyond the generic `errorHandler` log line (which does
  capture the message, but not as a structured, greppable field set).
- `app/(app)/product/gtin/[gtin].tsx`'s `error` branch showed one generic fallback string
  ("Could not look up this product. Please try again.") for every non-400/404/offline failure, and the
  route's title stayed `_layout.tsx`'s static `"Looking up…"` even once on that error state.
- Evidence motivating the ticket (reported by the user, not reproduced by me in this run): 5 of 11
  real lookups of uncached GTINs against the deployed dev server failed; the same code failed, then
  later succeeded; failures returned in ≲2.5 s. **The exact upstream (Open Food Facts) status behind
  those failures was never confirmed** — this doc does not claim to know it either.

## What was implemented

### Backend (`server/src/services/productService.ts`)

- `OFF_USER_AGENT` — built once at module load from `package.json`'s own `version` (read via
  `fs.readFileSync` relative to `import.meta.url`, so it resolves identically whether the module runs
  from `src/` under `tsx`/`vitest` or from compiled `dist/`): `BreadSheet/<version>
  (https://github.com/fabelhaft-io/bread-sheet)`. A fixed repo URL, never an email address, sent as the
  `User-Agent` header on every OFF request.
- Retry loop: at most `OFF_MAX_ATTEMPTS = 2` attempts, inside an `OFF_TOTAL_BUDGET_MS = 8_000`
  wall-clock budget (well under the 30 s API Gateway integration timeout). Each attempt's own
  `AbortSignal.timeout` is `min(OFF_ATTEMPT_TIMEOUT_MS = 4_000, <remaining budget>)`.
  - `404` → `null` immediately, never retried (unchanged "not in OFF's catalogue" behaviour).
  - `403` → never retried (OFF actively refusing the request; a byte-identical retry would just repeat
    it).
  - `429` → `Retry-After` honoured only if it parses as a small (`≤ OFF_MAX_RETRY_AFTER_MS = 2_000` ms)
    delta-seconds value **and** still fits the remaining budget; otherwise the lookup fails without a
    second attempt (never hammered).
  - Any other 5xx, or a network error/timeout (caught exception) → one retry after a fixed
    `OFF_RETRY_DELAY_MS = 300` ms backoff, budget permitting.
  - Exhausting the budget or the retry throws `OpenFoodFactsUnavailableError` — `status = 503`,
    `code = 'upstream_unavailable'`, implementing the existing `AppError` interface exactly like
    `services/geminiDeadline.ts`'s `GeminiTimeoutError`/`GeminiUpstreamError`. The controller's existing
    `catch (error) { logger.error(error); next(error); }` needed **no change** — `errorHandler` already
    reads `err.status`/`err.code` off any `AppError`, so this falls straight through to the client as
    `503 { code: 'upstream_unavailable', message: 'Something went wrong on our end. Please try again.'
    }` (5xx still collapses to generic copy, per the existing two-channel design).
  - Every failed attempt logs `logger.warn('off:lookup failed', { gtin, attempt, upstreamStatus?,
    durationMs, errorName?, errorMessage? })` — no User-Agent value, no secrets, so the sequence of
    attempts for a given `gtin` is reconstructable from CloudWatch.
- `fetchFromOpenFoodFacts`'s existing 404/200 fast paths, including the pre-existing `'Unknown
  Product'` fallback for an empty `product_name`, are **unchanged** (see Open question below).

### Frontend (`bread-sheet-app/app/(app)/product/gtin/[gtin].tsx`)

- The generic `error` branch's `formatApiError` fallback string changed to "The product database
  isn't answering right now. Please try again in a moment." This is a screen-scoped fallback, the same
  mechanism other screens already use (e.g. "Could not submit your rating."); `lib/format-error.ts`
  itself was **not changed** — the 5xx-never-shows-raw-message rule is the existing chokepoint and
  still applies to every status in the 5xx class on this screen, not just `upstream_unavailable`
  specifically. I considered branching on `err.code === 'upstream_unavailable'` to scope the new copy
  more tightly, but the existing per-screen-fallback pattern already does the right thing for every
  5xx this endpoint can produce, and adding a code-specific branch here would be new, un-asked-for
  surface area.
- The route's title (`_layout.tsx` registers `"Looking up…"` statically) now changes once the screen
  renders any non-`resolving` state. Implemented as a computed `title` variable and a
  `<Stack.Screen options={{ title }} />` rendered by the screen itself (an established
  expo-router/react-navigation pattern — dynamic per-render `Stack.Screen` options merge like
  `navigation.setOptions`), swapping to `"Product"`, the same title `product/[id].tsx` already uses.
  There was no existing precedent for a dynamic `Stack.Screen` anywhere else in this codebase, so the
  `expo-router` jest mock in the screen's test file needed a `Stack: { Screen: () => null }` addition.

## Deliberately out of scope

- The "empty OFF `product_name` → persisted as a `VERIFIED` product named `'Unknown Product'`"
  behaviour. Untouched, per the ticket's explicit instruction. See **Open questions** below.
- No change to `lib/format-error.ts` itself, the `errorHandler` module, or any other endpoint.
- No change to the 400/404/offline states on the resolver screen — only the generic `error` state's
  copy and the screen's title changed.
- Another agent (per the task brief) is working on keyboard handling elsewhere in the frontend; I
  touched only `app/(app)/product/gtin/[gtin].tsx` and its test file.

## Uncertainties

- **The actual upstream HTTP status behind the original failures is still unknown.** I could not
  reproduce the failure against the real Open Food Facts API in this environment (no attempt was made
  to hammer the real third-party API from here); the fix is written to cover the plausible failure
  shapes (network error/timeout, 5xx, 429) rather than one confirmed cause. If the real cause turns out
  to be something this retry doesn't cover (e.g. a consistently-returned 400 with a malformed GTIN
  encoding, or a CDN-level block that returns 403 content with a 200 status), this ticket would not
  fix it, and that would only be discoverable from the new structured `off:lookup failed` logs in
  CloudWatch once deployed.
- The 8 s total budget and the 300 ms fixed retry delay are reasonable defaults consistent with the
  ticket's "~8 s total" guidance, not independently tuned against production latency data.
- I did not attempt to exercise this against LocalStack or a real network call in this environment —
  all new tests mock `fetch` directly (see below), consistent with the existing test style in
  `productService.test.ts`.

## Does the codebase mock `fetch` globally?

No. `productService.test.ts` (and the rest of the server suite) use `vi.stubGlobal('fetch', vi.fn()...)`
per-test, restored via `vi.restoreAllMocks()` in a `beforeEach`. There is no global fetch mock/setup
file. The new tests follow the same per-test `vi.stubGlobal` pattern, plus `vi.useFakeTimers()` /
`vi.runAllTimersAsync()` scoped to a nested `describe('retry on transient failures', ...)` block so the
budget/backoff delays resolve instantly rather than requiring real wall-clock waits in the suite.

## Test results

All commands run from a fresh `npm ci` in both packages (prisma client generated via `npm run
prisma:generate` after copying `server/.env.example` to `server/.env` — required for Prisma's config
loader to resolve `DATABASE_URL`, even though the test suite itself mocks `../db.js` and never opens a
real connection).

| Command | Exit | Result |
|---|---|---|
| `cd server && npx vitest run src/services/productService.test.ts` | 0 | 26/26 passed (8 new: User-Agent, 403 no-retry, network-error retry+success, 5xx retry+success, retry-exhausted → `OpenFoodFactsUnavailableError`, 429 no-hammer, 429 small-Retry-After retry+success, budget-respected, structured-log fields) |
| `cd server && npx vitest run src/controllers/productController.test.ts` | 0 | 32/32 passed (1 new: `GET /products/gtin/:gtin` → `503 { code: 'upstream_unavailable' }`, raw message not leaked) |
| `cd server && npm test` (full suite) | 0 | 630 passed, 16 skipped (pre-existing skips, unrelated to this ticket) |
| `cd server && npm run typecheck` | 0 | clean |
| `cd server && npm run lint` | 0 | clean |
| `cd bread-sheet-app && npx jest "app/(app)/product/gtin/product-gtin-resolver.test.tsx"` | 0 | 9/9 passed (2 new: 503 copy shown + raw message absent; existing 7 updated only to add the `Stack` mock) |
| `cd bread-sheet-app && npx jest` (full suite) | 0 | 598 passed |
| `cd bread-sheet-app && npx tsc --noEmit` | 0 | clean |
| `cd bread-sheet-app && EXPO_NO_TELEMETRY=1 npx eslint .` | 0 | clean (1 pre-existing warning in `lib/api.test.ts`, a file this ticket did not touch) |

`npm run lint` (the `expo lint` wrapper) could not run as scripted — it calls out to
`cdp.expo.dev`, which this sandbox's network policy blocks (`agent-proxy` 403). Ran the underlying
`eslint .` directly instead (same engine `expo lint` wraps), which is what actually matters for this
diff; recorded here rather than silently substituted.

## Design & usability (one new user-visible string + one new title transition)

- The new error copy ("The product database isn't answering right now. Please try again in a moment.")
  reads clearly and doesn't imply the user did anything wrong. "Try again" stays the only action, which
  is correct here (both reproducing the original failure and self-resolving on a retry are equally
  likely outcomes of a transient upstream issue).
- I did not capture a screenshot — I don't have a way to render React Native/Expo screens visually in
  this environment; the copy change was verified via the updated jest test (`getByText(...)`) rather
  than visual inspection. Flagging this per the guardrails rather than asserting I looked at a render I
  didn't.
- The title change (`"Looking up…"` → `"Product"`) is a minor, easy-to-miss improvement; I didn't find
  anything else worth flagging on this screen for this ticket's narrow scope.

## Files touched

- `server/src/services/productService.ts` — User-Agent, retry/backoff, `OpenFoodFactsUnavailableError`.
- `server/src/services/productService.test.ts` — expanded `fetchFromOpenFoodFacts` suite.
- `server/src/controllers/productController.test.ts` — one new 503-propagation test.
- `bread-sheet-app/app/(app)/product/gtin/[gtin].tsx` — new error copy, dynamic title.
- `bread-sheet-app/app/(app)/product/gtin/product-gtin-resolver.test.tsx` — `Stack` mock, one new test.
- `FEATURES.md` — this ticket, acceptance criteria unticked.
- `CLAUDE.md`, `docs/architecture/backend.md`, `docs/architecture/frontend.md`,
  `docs/bruno/Products/lookup-by-gtin.bru` — documentation.
- `docs/P9-014-findings.md` — this file.

## Open questions (for the reviewer / repo owner, not resolved here)

1. **"Unknown Product" on an empty OFF name.** `fetchFromOpenFoodFacts` still falls back to the literal
   string `'Unknown Product'` and persists a `VERIFIED` `Product` row when OFF returns `product_name:
   ''` (or omits it). This is pre-existing behaviour, unchanged by this ticket per the task brief's
   explicit instruction, but it is a real data-quality gap worth a follow-up ticket: a scanned product
   with no usable OFF name becomes a permanently-named "Unknown Product" in the catalogue rather than,
   say, falling through to the "not found, add it yourself" flow the way a true OFF miss does.
2. **Retry budget tuning.** The 8 s total / 4 s per-attempt / 300 ms backoff / 2 s `Retry-After` cap are
   reasonable choices consistent with the ticket's guidance, not measured against real OFF latency
   percentiles. If the real failure mode turns out to need a different shape (e.g. consistently slow
   rather than consistently erroring), these constants are the first thing to revisit.
3. **Root cause still unconfirmed.** As stated above and in the ticket itself: nothing in this change
   set confirms what Open Food Facts was actually doing during the original 5/11 failures. The new
   structured logging is what would let a future investigation (or a post-deploy CloudWatch check)
   confirm it.
