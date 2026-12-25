# TICKET-P9-014 Findings — Fix Unreliable Product Lookups

## Reviewer verdict: **PASS** (with findings, none blocking)

Reviewed independently at commit `214289b` on `agent/P9-014` (base `origin/main`), worktree
`/home/claude/bread-sheet-agent-P9-014`. Every acceptance criterion was **executed**, not inferred:
the retry/budget/`Retry-After`/404/403 behaviour against a real local HTTP server with real timers
and real `undici`, the new user-facing copy and the title swap in a real browser (Playwright against
Expo web), and every new test checked by mutating the production code to see it fail. Details,
commands and raw output are in **§ Independent review (reviewer)** at the bottom of this file; the
implementer's own notes below are unedited.

Headline findings (full severity-ranked list in the review section):

- **R1 (Medium, non-blocking, behaviour regression):** the per-attempt timeout dropped from 5 s to
  4 s, so an Open Food Facts response that merely takes 4–5 s now **fails** (503 after 8 s) where
  `origin/main` **succeeded** (measured: 4 516 ms success on `main` vs. `THREW
  OpenFoodFactsUnavailableError after 8 002 ms` on this branch, same 4.5 s upstream).
- **R2 (Medium-low, test gap):** nothing tests the title change — the screen's `expo-router` mock is
  `Stack: { Screen: () => null }`, which discards the options the component passes, so deleting the
  dynamic title (or every `<Stack.Screen>`) leaves the suite **9/9 green**. The criterion itself is
  met: I verified it in a browser instead.
- **R3/R4 (Low-medium, vacuous assertions):** the "respects the overall time budget" test still
  passes with the budget check deleted, and the "does not hammer a 429" test still passes with the
  2 s `Retry-After` cap raised to 10 minutes. Both behaviours are nonetheless correct — I verified
  them against a real server.

---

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

---

# Independent review (reviewer)

Commit `214289b`, branch `agent/P9-014`, base `origin/main`. I did not write any of the code under
review and made no change to `server/` or `bread-sheet-app/` — all probing was done against
throwaway copies under `/home/claude/bread-sheet-qa/p9014/` (a `tar`-copy of `server/` and of
`bread-sheet-app/`, each with `node_modules` symlinked back). The worktree is clean apart from this
document and the `FEATURES.md` checkboxes.

## 1. Current state before the branch

As described in the implementer's section above, and confirmed from
`git diff origin/main...HEAD`: one `fetch` with a 5 s `AbortSignal.timeout`, no `User-Agent`, no
retry, a bare `Error` for any non-ok/non-404 status (→ generic `500`, no `code`), and one generic
copy string for every non-400/404/offline failure on the resolver screen.

## 2. Test matrix actually run

| # | Command (cwd) | Exit | Observed |
|---|---|---|---|
| T1 | `npm run typecheck` (`server/`) | 0 | clean |
| T2 | `npm run lint` (`server/`) | 0 | clean |
| T3 | `npm test` (`server/`) | 0 | `Test Files 47 passed | 5 skipped (52)`, `Tests 630 passed | 16 skipped (646)` |
| T4 | `npx vitest run src/services/productService.test.ts` (`server/`) | 0 | `Tests 26 passed (26)` |
| T5 | `npx vitest run src/controllers/productController.test.ts` (`server/`) | 0 | `Tests 32 passed (32)` |
| T6 | `npx tsc --noEmit` (`bread-sheet-app/`) | 0 | clean |
| T7 | `npx eslint .` (`bread-sheet-app/`) | 0 | 1 pre-existing warning in `lib/api.test.ts` (untouched file). `npm run lint` (`expo lint`) cannot run here: it calls `cdp.expo.dev`, which the sandbox proxy refuses with HTTP 403 — same gap the implementer recorded |
| T8 | `npx jest` (`bread-sheet-app/`) | 0 | `Test Suites: 51 passed`, `Tests: 598 passed` |
| T9 | `npx playwright test` against Expo web on **:8099** + a stub API on **:3999** (spec and config under `/home/claude/bread-sheet-qa/p9014/`, nothing written into the worktree) | 0 | 7 scenarios, all passing — see § 4 |
| T10 | `MAESTRO_PREREQS_ONLY=1 node scripts/test-maestro.js` (`bread-sheet-app/`) | 2 | **Environment gap, not a code failure.** `ERROR: Android SDK not found.` Proved rather than inferred: `which maestro` → no output, `which adb` → no output, `ls /root/.maestro` → `No such file or directory`, `ANDROID_HOME` unset (only `/usr/bin/java` exists). The suite is *incidental* here — the diff touches the resolver screen the scan lands on, not camera code, and I exercised that landing in a browser instead (T9), including the `product-not-found` / `product-error` / `product-offline` `testID`s the Maestro flows assert on |

The implementer's own table matches what I measured (26/26, 32/32, 630+16, 598, the single
pre-existing eslint warning).

## 3. Behaviour executed against a real HTTP server (real timers, real `undici`)

`fetchFromOpenFoodFacts` hard-codes `https://world.openfoodfacts.org`, so the harness rewrites only
the origin inside a `globalThis.fetch` wrapper around the real `fetch` — headers, `AbortSignal`,
body streaming and socket pooling are all genuine. I deliberately did **not** call the real Open
Food Facts API: the `User-Agent` under test names the project, and sending it to a third party is
not mine to decide.

| ID | Scenario | Result |
|---|---|---|
| A1 | Happy path | Server received `User-Agent: BreadSheet/1.0.0 (https://github.com/fabelhaft-io/bread-sheet)`; product returned. **Answers (a)/the UA criterion on the wire, not just in a mock** |
| A2 | **Stalled body** — 200 + headers + `content-length: 200`, body never finished (an OFF/CDN outage shape) | `OpenFoodFactsUnavailableError` (`status 503`) after **8 002 ms**, 2 attempts. The per-attempt `AbortSignal.timeout` **does** cover `res.json()`, and the failure maps to 503, not 500 |
| A3 | **HTML 200** (`<html>…502 Bad Gateway…`), i.e. invalid JSON | 2 attempts, 304 ms, `503 upstream_unavailable`. A JSON-parse failure is retried and ends as 503 — never a generic 500 |
| A4 | 500 then 200 | One real retry, succeeded in 304 ms |
| A5 | Connection accepted, no response ever, both attempts | `OpenFoodFactsUnavailableError` after **8 001 ms** — the ~8 s budget holds with real timers |
| A6 | `429` + `Retry-After: 20` | Exactly **1** upstream request, no hammering |
| A7 | `429` + `Retry-After: 1` then 200 | Honoured, retried, succeeded in 1 004 ms |
| A8 | `403` | Exactly **1** upstream request |
| A9 | `404` | `null`, 1 request (→ the add-product flow) |
| A10 | **Socket leak check (b)** — 40 × 404 and 20 × 5xx lookups (2 attempts each) with 50 KB unread bodies | Server opened **2** connections for ~80 requests; `openConnections` ended at 2, `TCPSocketWrap` handles 3. No leak: `undici` reuses the connection even though the failed responses' bodies are never read or cancelled. Explicitly cancelling would still be tidier — see R7 |
| B1 | 8 concurrent first lookups, each failing once then succeeding | All 8 resolved, 351 ms total — the retry is per-call, nothing is serialised, no module-level state **(h)** |
| B2 | 2 concurrent lookups of the *same* new GTIN | 3 upstream requests. No in-flight dedupe (pre-existing); the controller's `P2002`-re-read still covers the DB race — unchanged by this diff |
| C1 | **Upstream that simply takes 4.5 s** | This branch: `THREW OpenFoodFactsUnavailableError after 8 002 ms`, 2 upstream requests. `origin/main` (same harness, same server): `RESOLVED "Slow but real" after 4 516 ms`. → **R1** |

### Logging (f) — what an operator actually sees

Ran the real `logger` + `errorHandler` from the compiled `dist/` for one retry-exhausted lookup
(`NODE_ENV=production`, the CloudWatch shape):

```
{"attempt":1,"durationMs":1200,"gtin":"4016548067272","level":"warn","message":"off:lookup failed","upstreamStatus":503,…}
{"attempts":2,"code":"upstream_unavailable","elapsedMs":8001,"gtin":"4016548067272","level":"error","name":"OpenFoodFactsUnavailableError","status":503,…}   ← controller's logger.error(error): NO `message` field
{"errorMessage":"Open Food Facts unavailable for GTIN … after 2 attempt(s) in 8001ms","errorName":"OpenFoodFactsUnavailableError","level":"error","message":"unhandled error in request","path":"/api/products/gtin/…","status":503,"stack":…}
CLIENT BODY 503 {"message":"Something went wrong on our end. Please try again.","code":"upstream_unavailable"}
```

- **No secrets anywhere** — no `User-Agent` value, no keys, no tokens, no request body. The `gtin` is
  the only identifier and it is the thing being diagnosed. ✅
- A `403` **is** logged with its status (the `logger.warn` runs before the `403` break). ✅
- Three lines per failed lookup, one of them (`logger.error(error)` in the controller) with **no
  `message`** — in the dev printf format it literally prints `error undefined {…}`. And
  `errorHandler` labels an expected, handled dependency failure `"unhandled error in request"`.
  Both are **pre-existing** (`logger.error(error)` is in every controller; every `AppError` 5xx gets
  the same label) and this ticket actually *improves* the middle line, since the new error class's
  enumerable `gtin`/`attempts`/`elapsedMs`/`code` fields now show up where a plain `Error` showed
  nothing. Recorded as R8, not as a regression.

### Runtime `package.json` read in the Docker image (d)

- `Dockerfile` does `WORKDIR /usr/src/app`, `COPY package*.json ./`, `COPY . .`, `RUN npm run build`
  with `tsconfig.json` `outDir: ./dist`, `rootDir: ./src`. So the compiled module sits at
  `/usr/src/app/dist/services/productService.js` and `join(__dirname, '../../package.json')` is
  `/usr/src/app/package.json`. ✅
- Proved rather than inferred: built the scratch copy with `tsc` and imported the **compiled**
  module — `UA from dist build: BreadSheet/1.0.0 (https://github.com/fabelhaft-io/bread-sheet)`.
- Failure mode: the read is top-level, synchronous and untried. With `package.json` renamed,
  `import('dist/services/productService.js')` → `Error: ENOENT …`, and so does
  `import('dist/app.js')` — i.e. a hard **startup crash**, not a per-lookup failure. The Dockerfile
  makes that unreachable, so this is R6 (Low), not a blocker.

## 4. Browser render (design pass + the UI criteria)

Expo web started on **:8099** (`:8081` left alone), API pointed at a stub on **:3999**, guest
sign-in against the already-running local Supabase on `:54321`. Reached the resolver the way a user
does — Home "＋" → "Scan or enter a barcode" → type the code — because a hard `page.goto()` to
`/product/gtin/...` bounces off the session layout's post-signin redirect.

| Scenario | Rendered |
|---|---|
| `503 { code: upstream_unavailable }` | Header **"Product"**; body `The product database isn't answering right now. Please try again in a moment.` + `Try again`. No "Looking up…", no server message |
| `503` whose body carries the raw internal message (`Open Food Facts unavailable for GTIN … after 2 attempt(s)`) | Raw message **not** rendered — `formatApiError`'s 5xx rule holds end to end **(i)** |
| `429` from our own API | `You are doing that too often. Please try again in a moment.` — **does not** claim the product database is down ✅ |
| `401` from our own API | `Your session has expired. Please sign in again.` — likewise ✅ |
| `fetch` aborted (offline) | `product-offline`: 📴 "You're offline…" + the barcode. The offline copy still wins; the new 5xx copy never appears **(i)** |
| `404` | `product-not-found`: 🤔 "Product not found", the barcode, "Sign up to help add it." + `Sign up` — the add-product/sign-up path is intact **(g)** |
| in-flight | Header **"Looking up…"** + spinner, then **"Product"** once it lands — the swap works **both ways** in a real render |
| error → `Try again` → success | Second call served a product; resolver replaced into `/product/<id>`, header "Product", product rendered. Title never sticks on "Looking up…" **(i)** |

Screenshots: `/home/claude/bread-sheet-qa/p9014/shots/{resolving,503-error,429-error,404-not-found,offline,found-after-retry}.png`.

**Design & usability** (proposals for the owner — none of these block the ticket):

- **D1.** The `error` state is visually the odd one out. `not-found` and `offline` both get an emoji,
  a bold title, the barcode echoed back and a clear action; the new OFF-outage state is one line of
  small red text above a full-width button. Since this state is now the *designed* landing place for
  an OFF outage, it would read better with the same shape — e.g. 🛰️ / "Can't reach the product
  database", the sentence as the body line, the barcode echoed (so the user knows *which* scan
  failed), then "Try again". It currently looks like an unstyled error rather than one of the three
  deliberate outcomes.
- **D2.** On a full outage the spinner now sits for **8 s** before anything appears (was ~5 s). A
  bare `ActivityIndicator` with no text for 8 s reads as a hang. Consider a "Looking this up…" line
  under the spinner, or showing the error as soon as the first attempt fails and retrying behind the
  "Try again" the user can already see.
- **D3.** The copy is attributed to "the product database", but it is shown for **every** 5xx this
  route can produce, including a `500` from our own API (e.g. a Prisma failure in the create
  transaction). It never blames the user and still advises a retry, so it is safe copy — but it can
  be subtly wrong about whose fault it is. Branching on `err.code === 'upstream_unavailable'` would
  fix it; the implementer explicitly considered and rejected that as extra surface area, which is a
  reasonable call to leave with the owner.

## 5. Are the new tests real? (mutation testing)

Each mutation was applied to the **scratch** copy of `productService.ts` / the resolver screen and
the relevant suites re-run. A mutation that leaves the suite green is a test that cannot fail on
that production bug.

| Mutation | Suite result | Verdict |
|---|---|---|
| Remove the `User-Agent` header | 1 failed | killed ✅ |
| `OFF_MAX_ATTEMPTS = 1` (no retry) | 4 failed | killed ✅ |
| Remove the `403 → break` | **58 passed** | **survived** — but harmless: with that line gone, a 403 still falls through to the catch-all `break` ("any other non-ok, non-404 status"), so the behaviour is identical and A8 confirms 1 request. The explicit break is redundant defence, not dead-wrong code |
| `OFF_MAX_RETRY_AFTER_MS = 600_000` (honour any `Retry-After`) | **58 passed** | **survived → R4** |
| Remove `if (remainingBudgetMs <= 0) break;` | **58 passed** | **survived → R3** |
| `status = 500` instead of 503 | 2 failed (service + controller) | killed ✅ |
| `code = undefined` | 2 failed | killed ✅ |
| Remove the `logger.warn` | 1 failed | killed ✅ |
| Remove the `404 → return null` fast path | 1 failed | killed ✅ |
| App: revert the error copy to the old string | 1 failed | killed ✅ |
| App: pin `title` to `'Looking up…'` | **9 passed** | **survived → R2** |
| App: delete all four `<Stack.Screen options={{ title }} />` | **9 passed** | **survived → R2** |

No new test was found to be of the "mock freezes the state the code mutates" kind on the backend
side; the frontend `Stack: { Screen: () => null }` mock **is** exactly that pattern (R2).

## 6. Findings, severity-ranked

**R1 — Medium (behaviour regression, non-blocking).** `OFF_ATTEMPT_TIMEOUT_MS = 4_000` makes every
single attempt *shorter* than the 5 s single attempt it replaced, and the 8 s budget leaves the
retry only `8000 − 4000 − 300 = 3700 ms`. So for upstream latency in roughly **(4 s, 5 s]** the
change converts a success into a failure, and takes 8 s to do it. Measured, same 4.5 s server:
`origin/main` → resolved in 4 516 ms; this branch → `503` after 8 002 ms with 2 upstream requests.
The observed production failures came back in ≲2.5 s, so "slow" is not the diagnosed shape and this
is unlikely to be a net loss — but it is a real new failure mode, and "consistently slow rather than
consistently erroring" is one of the implementer's own listed uncertainties. *Suggested fix (one
line each):* keep the **first** attempt at the previous 5 s and give the retry whatever of the 8 s
budget remains (`≈2.7 s`), so the branch is strictly no worse than `main` on every latency band
while still honouring the ~8 s cap.

**R2 — Medium-low (test gap).** No test covers the title criterion. The screen's `expo-router` mock
(`Stack: { Screen: () => null }`) throws away the `options` the component passes, which is the only
observable effect the component has on the title; pinning `title` to `'Looking up…'` or deleting all
four `<Stack.Screen>` elements leaves the suite 9/9 green. The criterion itself **is** met — I
verified both directions in a real browser — but it is unprotected against regression. *Suggested
fix:* make the mock a `jest.fn()` that records its props and assert `title === 'Product'` on an
error render and `'Looking up…'` while resolving.

**R3 — Low-medium (vacuous assertion).** `respects the overall time budget — abandons the retry
rather than sleeping past it` still passes with `if (remainingBudgetMs <= 0) break;` deleted. The
reason is subtle: without the guard, attempt 2 computes a *negative* `attemptTimeoutMs`, and
`AbortSignal.timeout(-200)` throws `RangeError: The value of "delay" is out of range` **inside the
try**, so `fetch` is still never called and `toHaveBeenCalledTimes(1)` still holds. The real budget
enforcement is the `Math.min(OFF_ATTEMPT_TIMEOUT_MS, remainingBudgetMs)` clamp, which this test does
not exercise at all; I verified the 8 s cap with real timers instead (A2/A5). *Suggested fix:* assert
on observed elapsed time, or on the `AbortSignal.timeout` delay passed per attempt.

**R4 — Low (vacuous assertion).** `does not hammer a 429 whose Retry-After exceeds the small cap`
still passes with `OFF_MAX_RETRY_AFTER_MS` raised to 10 minutes, because `Retry-After: 20` is also
rejected by the *budget* check (`20 000 > 8 000 − elapsed`). Nothing covers the band the cap actually
governs (a `Retry-After` of 3–7 s, which fits the budget but is not "small"). Behaviour is correct;
the assertion just isn't testing the thing it names. *Suggested fix:* add a `Retry-After: 3` case
asserting a single attempt.

**R5 — Low (log/message accuracy).** `attempt += 1` happens *before* the budget check, so when the
loop exits on `remainingBudgetMs <= 0` the thrown error reports one more attempt than the number of
requests actually made (`"after 2 attempt(s)"` for a single request — visible in the budget unit
test). Also, the skipped attempt is never logged, so the warn lines and the final message can
disagree. Move the increment below the budget check.

**R6 — Low (startup fragility).** `readFileSync(join(__dirname, '../../package.json'))` runs at
module load with no `try`/`catch`, and the import chain is static (`server.ts → app.ts → routes →
productController → productService`), so an unreadable `package.json` is a hard startup crash rather
than a degraded `User-Agent`. Verified: renaming the file makes `import('dist/app.js')` throw
`ENOENT`. The Dockerfile copies it to exactly the path that is resolved, so this is theoretical
today — but the `?? '0.0.0'` fallback suggests the intent was tolerance, and a `try`/`catch` around
the read would deliver it.

**R7 — Low (hygiene).** The bodies of failed responses (404, 403, 429, 5xx, and the catch-all) are
never read or cancelled. Measured: no socket leak — `undici` served ~80 such requests over 2
connections (A10) — so this is not a defect, but `void res.body?.cancel()` on the non-ok paths would
make the intent explicit and remove the dependency on `undici`'s current behaviour.

**R8 — Low (pre-existing noise, now more visible).** One failed lookup emits three log lines: a
`warn` per attempt, the controller's `logger.error(error)` (which produces a record with **no
`message`** — `error undefined {…}` in dev), and `errorHandler`'s `"unhandled error in request"` for
what is an expected, handled dependency failure. Both the message-less line and the misleading label
predate this ticket and affect every controller; worth a separate clean-up ticket rather than this
one.

**R9 — Low (documentation).** `docs/architecture/backend.md` says "Every failed attempt **(and the
final exhaustion)** logs a structured `logger.warn('off:lookup failed', …)`". There is no separate
log line for the exhaustion — the final throw is only recorded by the controller/`errorHandler`.
Every other documented claim I checked holds: the ≤ 8 s budget, "never on 404/403", the small
`Retry-After` rule, `503 { code: 'upstream_unavailable' }`, "no secrets, no User-Agent value", the
unchanged `null`-on-404 contract, the Bruno error list, and both `CLAUDE.md` and
`docs/architecture/frontend.md`'s description of the title swap (verified in a browser).

**R10 — Informational.** Anything thrown inside the `try` is retried, including a `SyntaxError` from
`res.json()` on a non-JSON body. That is a sensible reading of "network error" (an HTML error page
from a CDN *is* an outage) and it is bounded, but it is wider than the ticket's wording, and the log
line for that case carries no `upstreamStatus` — only `errorName`/`errorMessage`. Worth one sentence
in `backend.md` so the CloudWatch reader knows what an HTML-200 outage looks like.

**R11 — Informational.** The retry delay is a fixed 300 ms with no jitter, and there is no in-flight
dedupe, so a popular new barcode scanned concurrently now sends up to 2× the OFF requests (B2: 3
upstream requests for 2 concurrent lookups). Fine at this traffic level; relevant if OFF ever
rate-limits us.

## 7. Acceptance criteria — how each was verified

| Criterion | Verified by | Result |
|---|---|---|
| `User-Agent` on every request | A1 (header observed on the wire) + unit test (mutation-killed) | ✅ |
| Network error/timeout or 5xx → exactly one retry, then succeeds | A4 (real), network-error + 5xx unit tests with fake timers (mutation-killed by `OFF_MAX_ATTEMPTS = 1`) | ✅ |
| `404`/`403` never retried | A8, A9 (real, 1 request each) + unit tests | ✅ |
| `429` `Retry-After` honoured only when small and in budget; ≤ ~8 s end to end | A6, A7, A2, A5 (8 002 / 8 001 ms with real timers) | ✅ (caveat R4 on the unit test) |
| Retry exhausted → `503 { code: 'upstream_unavailable' }`, never a 500, never the raw message | Controller test + the real `errorHandler` run (`CLIENT BODY 503 …`) + browser (raw message never rendered) | ✅ |
| Structured warning per failed attempt (status, attempt, duration, gtin, no secrets) | Real log output above; mutation-killed | ✅ |
| Resolver error copy via `formatApiError`'s 5xx rule; title no longer "Looking up…" | Browser render, both directions, plus 429/401/offline/404 controls | ✅ (untested in the suite — R2) |
| `npm run typecheck`, `npm test` in both packages | T1–T8 | ✅ |

## 8. Open questions for the owner

1. **R1's trade-off.** Is a 4 s per-attempt ceiling the intended behaviour, given it is below the 5 s
   that shipped? If OFF's slow tail matters more than its error rate, the first attempt should keep
   5 s and the retry take the remainder of the 8 s budget.
2. **Root cause is still unconfirmed** (as the ticket itself says). The new `off:lookup failed` lines
   are what will settle it — worth a deliberate CloudWatch check after the next `dev` deploy, since
   if the real cause is an HTML-200 or a 403 content block, this change mitigates but does not fix
   it.
3. **"Unknown Product"** on an empty OFF `product_name` is still persisted as a `VERIFIED` product
   (explicitly out of scope here). Agreed it deserves its own ticket.
4. **D1/D2/D3** above — the error state's visual shape, the 8 s silent spinner, and whether the
   "product database" wording should be scoped to `code === 'upstream_unavailable'`.

---

## Fix-ups (fix cycle 1, implementer)

Applied the reviewer's R1–R7/R9 fixes against this worktree (still `agent/P9-014`), after merging
`origin/main` (`87d0edc`, groups membership Slice A — merged clean, no conflicts in `CLAUDE.md`,
`FEATURES.md`, `backend.md` or this findings doc; verified with a grep for conflict markers across
those files post-merge). Left R8, R10, R11 and D1–D3 exactly as the reviewer found them — none were
in scope for this cycle.

**R1 — first-attempt timeout regression (fixed).** `OFF_ATTEMPT_TIMEOUT_MS = 4_000` applied
uniformly is now `OFF_FIRST_ATTEMPT_TIMEOUT_MS = 5_000` for attempt 1 only; the retry (if any) is
simply handed whatever remains of the 8 s total budget rather than a second fixed cap. The
8 s ceiling is unchanged. Proof: a new test asserts the exact `ms` passed to `AbortSignal.timeout`
on each attempt (5000, then exactly the remaining budget), and a second test asserts the first
attempt's timeout is `>= 4500` — i.e. a 4.5 s upstream response can no longer be turned into a
failure by this branch. Mutated `OFF_FIRST_ATTEMPT_TIMEOUT_MS` back to `4_000` and reran: both new
tests failed (`expected 4000 to be 5000`, `expected 4000 to be greater than or equal to 4500`);
restored and reran clean (33/33).

**R2 — title not covered by any test (fixed).** `product-gtin-resolver.test.tsx`'s `expo-router`
mock now has `Stack.Screen` call a `jest.fn()` with its `options` instead of discarding them
(`mockStackScreen`, with a `latestScreenTitle()` helper). Added assertions for the title on the
not-found, offline and generic-error states (all must read `"Product"`, i.e. not still "Looking
up…") plus a new dedicated test for the `resolving` state (title `"Looking up…"` while the lookup
promise is still pending). Proof: mutated the screen's `title` computation to the constant
`'Looking up…'` and reran — 3 of the 4 title-asserting tests failed with `Expected: "Product",
Received: "Looking up…"` (the 4th, the dedicated resolving-state test, still passed, correctly,
since that mutation didn't change the resolving-state title); restored and reran clean (10/10).

**R3 — "respects the budget" mutation survived (fixed).** The `retry on transient failures` describe
block now stubs `AbortSignal.timeout` (`vi.spyOn(AbortSignal, 'timeout').mockImplementation(() =>
new AbortController().signal)`) for the whole block, so its native `RangeError` on a negative delay
can no longer incidentally mask a mutation in the application's own budget/cap checks — the
root cause of both R3 and R4 surviving mutation testing. With the stub in place: deleted the
`if (remainingBudgetMs <= 0) break;` line and reran — the existing "respects the overall time
budget" test now correctly fails (`expected "vi.fn()" to be called 1 times, but got 2 times`,
where previously it passed regardless); restored and reran clean. Also added a complementary
"3–7 s band" test (first attempt fails at the ~3 s mark, ~4.7 s of budget left) asserting the
retry *does* happen — proving the check isn't simply inverted to "always break" — and an isolated
"in-cap-but-doesn't-fit-budget" 429 test (1.8 s Retry-After, cap 2 s, but only ~1.2 s of budget
left) that exercises the budget-fit clause specifically, independent of the cap.

**R4 — "429 cap" mutation survived (fixed).** Same root cause as R3; now covered by the same
`AbortSignal.timeout` stub, plus a rewritten test using a Retry-After of **5 s** — comfortably
inside the ~8 s total budget, so it can only be rejected by the explicit `OFF_MAX_RETRY_AFTER_MS`
cap, unlike the previous version's 20 s value (which also exceeded the *budget*, masking a cap-only
mutation). Proof: raised `OFF_MAX_RETRY_AFTER_MS` to `600_000` and reran — the test now correctly
fails (`expected "vi.fn()" to be called 1 times, but got 2 times`); restored and reran clean.

**R5 — inflated attempt count (fixed).** `attempt += 1` moved to after the remaining-budget check
(renamed `attemptsMade`), so a budget-exhausted exit never counts an attempt that produced no
`fetch` call. Proof: reverted to incrementing before the check and reran — the "respects the
overall time budget" test's new `attempts === 1` assertion failed (`expected 2 to be 1`) while the
pre-existing `fetchMock.toHaveBeenCalledTimes(1)` assertion in the same test did *not* catch it
(the actual `fetch` call count is unaffected by this particular bug — only the *reported* count
was wrong) — confirming the new assertion, not the old one, is what proves this fix. Also added
the same assertion to the "retry exhausted after 2 attempts" test (`attempts === 2`, matching the 2
real `fetch` calls made there). Restored and reran clean.

**R6 — startup crash on an unreadable `package.json` (fixed).** Extracted `resolveOffUserAgent(readFile
= (path) => readFileSync(path, 'utf-8'))` as an exported, dependency-injected function wrapped in a
`try`/`catch`; a throw or a JSON parse failure now falls back to the version-less
`BreadSheet (https://github.com/fabelhaft-io/bread-sheet)` instead of propagating. Chose
dependency injection over `vi.resetModules()` + mocking `node:fs` — simpler, and the function is
directly unit-testable with a throwing/malformed stub with no module-cache gymnastics. Proof:
removed the `try`/`catch` and reran — both new tests (throwing read, invalid JSON) failed with the
underlying `Error`/`SyntaxError` escaping uncaught, exactly the startup-crash shape the reviewer
demonstrated; restored and reran clean. A third test pins the happy path (version included when the
read succeeds).

**R7 — unread failure bodies (fixed).** Added `discardBody(res)`, calling `res.body?.cancel()`
best-effort (swallowing its own rejection) on the `404` branch and every non-ok, non-404 branch
(`403`/`429`/5xx/other) — never on the `res.ok` path, where `res.json()` already consumes the body.
`makeResponse()`'s test helper now attaches a `body: { cancel: vi.fn() }` so this is assertable.
Proof: replaced `discardBody`'s body with a no-op and reran — 3 tests (404, 403, "retries once on a
5xx") failed with `expected "vi.fn()" to be called at least once`; restored and reran clean.

**R9 — `backend.md` doc inaccuracy (fixed).** Corrected the "Logging" bullet in
`docs/architecture/backend.md`'s P9-014 section: there is no separate log line for "the final
exhaustion" — only the per-attempt `off:lookup failed` warns, plus the pre-existing
controller/`errorHandler` logging of the thrown `OpenFoodFactsUnavailableError` once it propagates
(unchanged by this ticket). Also updated the User-Agent and retry bullets to describe the R1 split
(5 s first attempt / remainder-of-budget retry), the R6 fallback behaviour, and the R7 body-drain,
and the "Failure shape" bullet to note the R5 `attempts`-accuracy guarantee.

**Left untouched, as instructed:** R8 (pre-existing `logger.error(error)` with no `message` field —
cross-cutting, not specific to this service), R10 (retrying on a `SyntaxError` from a non-JSON
body — informational, current behaviour is reasonable), R11 (no jitter/in-flight dedupe —
informational, fine at current traffic), D1–D3 (design/usability proposals, not implementation).

**Verification run after all of the above:**
- `server`: `npm run typecheck` — clean. `npm run lint` — clean. `npm test` — 741 passed, 35
  skipped (54 files, 8 skipped), up from the pre-fix-cycle baseline of 734 passed (merge-of-`main`
  baseline) + 7 net new tests in `productService.test.ts`.
- `bread-sheet-app`: `npx tsc --noEmit` — clean. `EXPO_NO_TELEMETRY=1 npx eslint .` — 0 errors, 2
  pre-existing warnings unrelated to this change (`.expo/types/router.d.ts` unused-disable,
  `lib/api.test.ts` a `require()` import). `npx jest` — 599 passed, 51 suites, including the 10 in
  `product-gtin-resolver.test.tsx` (3 new/changed).
- Every changed or added test in this fix cycle was independently mutation-killed (see above,
  per-finding) before being counted as done, per the explicit instruction for this cycle.

---

# Re-check after fix cycle 1 (reviewer) — 2026-12-25

## Verdict: **PASS**

Delta reviewed: `32e32dd..9aafb15` — i.e. the merge `f1ee195` (`origin/main`, which brought in
TICKET-P6-002 Slice A) plus the fix-up commit `9aafb15` (R1, R2, R5, R6, R7, R9). Scope was the
delta only, as asked; the first review above stands for everything else.

### Did the merge keep both sides?

Yes, and `f1ee195` is a clean merge in the sense that matters here:

- `git diff 32e32dd f1ee195 -- server/src/services/productService.ts "bread-sheet-app/app/(app)/product/gtin/[gtin].tsx" docs/bruno/Products/lookup-by-gtin.bru` → **0 lines**: the merge changed none of P9-014's files relative to the P9-014 parent.
- `git diff 87d0edc f1ee195 --stat` → exactly the P9-014 set (11 files: the service, its tests, the controller test, the resolver screen + test, `CLAUDE.md`, `FEATURES.md`, `backend.md`, `frontend.md`, the Bruno file, the findings doc) and nothing else: `main`'s own content survived untouched.
- Spot-checks: `server/src/services/groupService.ts` and `routes/groupRoutes.ts` (main's P6-002) are present; the `P9-014` / `upstream_unavailable` markers are still present in all six P9-014 files.

### Re-run evidence (real timers, real `undici`, real local HTTP server)

| ID | Scenario | Result |
|---|---|---|
| RC1 | **The 4.5 s upstream (R1's measurement)** | **`resolved "Slow but real" after 4 513 ms`, 1 upstream request.** Before the fix this same case threw `OpenFoodFactsUnavailableError` after 8 002 ms with 2 requests; `origin/main` resolved it in 4 516 ms. The branch is now level with `main` on this band. ✅ |
| RC2 | A 5.5 s upstream (past even the 5 s first attempt) | Attempt 1 aborts, retry runs inside the remaining budget: `THREW … after 8 002 ms`, 2 requests — still inside the ~8 s ceiling |
| RC3 | **Total stall, both attempts (budget)** | `OpenFoodFactsUnavailableError` after **8 001 ms**, `status 503`, `code upstream_unavailable`, 2 fetches, and `err.attempts === 2 === fetches` — the ~8 s budget still holds after R1 reshaped the per-attempt timeouts, and **R5** is fixed |
| RC4 | Stalled **body** (headers sent, body never finished) | Still bounded and still mapped to 503: `OpenFoodFactsUnavailableError` after 8 001 ms, 2 fetches |
| RC5 | 5xx → 200 | Retry succeeds; `User-Agent: BreadSheet/1.0.0 (https://github.com/fabelhaft-io/bread-sheet)` still on the wire |
| RC6 | `403`, `404`, `429` + `Retry-After: 20` | Exactly **1** upstream request each |
| RC7 | `429` + **`Retry-After: 3`** (fits the budget, over the 2 s cap) | **1 request, 3 ms** — the cap, not the budget, is what rejects it. This is the band R4 said nothing covered |
| RC8 | 60 failed lookups with 50 KB bodies, now explicitly drained | `openConnections` 2 at the end, 80 requests — no socket growth, same as before, now without relying on `undici`'s incidental cleanup (**R7**) |

### Compiled-`dist` import, with and without `package.json` (R6)

```
WITH package.json:              import OK -> UA: "BreadSheet/1.0.0 (https://github.com/fabelhaft-io/bread-sheet)"
WITHOUT package.json:           import OK -> UA: "BreadSheet (https://github.com/fabelhaft-io/bread-sheet)"
WITHOUT package.json, app.js:   app imported OK (no startup crash)
```

Before the fix, both of those imports threw `ENOENT`. **R6 is fixed.** Two honest caveats, neither a
defect in the fix:

- A *malformed* `package.json` still fails the import — but not from this code: Node's own ESM
  loader rejects the package config first (`Error: Invalid package config …/package.json`) before
  `resolveOffUserAgent` ever runs. `node dist/server.js` cannot start with a malformed
  `package.json` regardless of this module, so the `try`/`catch`'s malformed-JSON branch is
  unit-level protection only (and is unit-tested).
- The degraded User-Agent `BreadSheet (…)` no longer matches OFF's documented `AppName/Version
  (contact)` shape. It is strictly better than crashing, and only reachable on a broken image —
  worth knowing, not worth changing. (New, informational: **R12**.)

### Mutation testing of the fix-ups

Every mutation below was applied to a scratch copy of `server/src/services/productService.ts` (or
the resolver screen) and the relevant suites re-run. All eight server mutations and all three
frontend mutations are now **killed** — including the three that survived the first review.

| Mutation | Before | Now |
|---|---|---|
| Delete `if (remainingBudgetMs <= 0) break;` (**R3**) | survived (65 green) | **killed** — 1 failed (`respects the overall time budget … reporting exactly 1 attempt`) |
| `OFF_MAX_RETRY_AFTER_MS = 600_000` (**R4**) | survived | **killed** — 1 failed (`…even though it comfortably fits the total budget`) |
| `OFF_FIRST_ATTEMPT_TIMEOUT_MS = 4_000` (re-introduce **R1**) | n/a | **killed** — 2 failed, incl. the explicit `R1 regression guard` |
| Re-cap the retry at 4 s instead of the remaining budget | n/a | **killed** — 1 failed (asserts `AbortSignal.timeout` got 5 000 then 7 400) |
| Count the attempt before the budget check (re-introduce **R5**) | n/a | **killed** — 1 failed |
| Remove the `try`/`catch` in `resolveOffUserAgent` (**R6**) | n/a | **killed** — 2 failed |
| Remove both `discardBody(res)` calls (**R7**) | n/a | **killed** — 3 failed |
| Remove the `User-Agent` header | killed | killed |
| Pin the screen's `title` to `'Looking up…'` (**R2**) | survived (9 green) | **killed** — 3 failed |
| Delete all four `<Stack.Screen options={{ title }} />` (**R2**) | survived | **killed** — 3 failed |
| Invert: `'Product'` even while resolving | n/a | **killed** — 1 failed (the new in-flight test) |

The new `Stack.Screen` mock records `options` instead of discarding them, which is exactly what R2
asked for; the retry suite now stubs `AbortSignal.timeout` so the platform's own argument validation
can no longer mask a deleted budget/cap check — that was the precise mechanism behind R3/R4's
survival, and it is correctly identified in the test comments.

### Test matrix on the merged branch

| Command | Exit | Observed |
|---|---|---|
| `server/ npm run typecheck` | 0 | clean |
| `server/ npm run lint` | 0 | clean |
| `server/ npm test` | 0 | `Test Files 54 passed \| 8 skipped (62)`, **`Tests 741 passed \| 35 skipped (776)`** (up from 630/16 — P6-002 arrived with the merge) |
| `server/ vitest productService.test.ts + productController.test.ts` | 0 | 65 passed (was 58) |
| `bread-sheet-app/ npx tsc --noEmit` | 0 | clean |
| `bread-sheet-app/ npx eslint .` | 0 | 2 warnings, neither from this branch: the pre-existing `lib/api.test.ts` `require()` one, plus `Unused eslint-disable directive` in **`.expo/types/router.d.ts`** — a gitignored file regenerated by *my own* Expo web run during the first review, not something the branch added |
| `bread-sheet-app/ npx jest` | 0 | `51 suites`, **`599 passed`** (was 598; +1 title test) |
| `bread-sheet-app/ npx jest product-gtin-resolver` | 0 | 10 passed (was 9) |

No browser re-run was needed: `git diff 214289b..9aafb15 -- "bread-sheet-app/app/(app)/product/gtin/[gtin].tsx"` is **empty**, so the screen I rendered and screenshotted in the first review is byte-identical to the one shipping now; only its test file changed.

### Findings status after fix cycle 1

| ID | Status |
|---|---|
| R1 first-attempt timeout regression | **Fixed and verified** (RC1: 4 513 ms success, 1 request) |
| R2 title untested | **Fixed and verified** (3 mutations now killed) |
| R3 vacuous budget test | **Fixed and verified** (mutation killed; band coverage added) |
| R4 vacuous 429-cap test | **Fixed and verified** (mutation killed; RC7 covers the 3 s band for real) |
| R5 attempt over-count | **Fixed and verified** (RC3: `err.attempts === fetches`) |
| R6 startup crash on unreadable `package.json` | **Fixed and verified** (degrades, no crash) |
| R7 unread bodies | **Fixed and verified** (drained; still no socket growth) |
| R9 doc claim about a final-exhaustion log line | **Fixed** — `backend.md` now says there is none and names what does log it. Re-read the whole section: every claim in it now matches the code |
| R8 (triple log / message-less controller line), R10 (any throw retried), R11 (no jitter / no dedupe), D1–D3 (design) | **Deliberately left** as out of scope for this cycle, as stated in the fix-up commit. Still worth separate tickets; none of them blocks |
| R12 *(new, informational)* | The degraded User-Agent drops the `AppName/Version` form OFF documents, and a *malformed* `package.json` still cannot be survived (Node's loader rejects it first, before this code runs). No action recommended |

Nothing new and blocking was found. The branch is in better shape than it was at `214289b` on every
axis I measured, and the two acceptance criteria that were previously only verified by my own
out-of-repo execution (the ~8 s budget and the title swap) are now also guarded by tests inside the
repo.
