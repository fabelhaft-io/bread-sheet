# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

BreadSheet is a food rating/social app. Users scan barcodes, discover products, rate them by taste (0–10), and share within groups. The monorepo has three main pillars:

- `bread-sheet-app/` — React Native/Expo mobile frontend
- `server/` — Node.js/Express REST API backend
- `terraform/` — AWS infrastructure (ECS Fargate, RDS, S3, Lambda) + LocalStack for local dev

## Commands

### Frontend (`bread-sheet-app/`)

```sh
npm start           # Expo dev server
npm run ios         # iOS emulator
npm run android     # Android emulator
npm run web         # Web browser
npm run lint        # ESLint
npm test            # Jest unit tests
npm run test:e2e    # Playwright E2E against Expo web. Specs sign in as a guest against a
                    # *local* Supabase (`supabase start` from the repo root, config in
                    # supabase/config.toml — anonymous sign-ins on); CI starts the same stack
                    # inside the job, no hosted project or repo variables. See README.md.
npm run test:maestro  # Native E2E (Maestro on an Android emulator) — camera/scan flows.
                      # Needs a JDK 17-21, an Android SDK and the Maestro CLI; see README.md.
                      # MAESTRO_PREREQS_ONLY=1 checks the machine in ~1s without building.
```

### Backend (`server/`)

```sh
npm run dev                # Dev server with nodemon hot-reload
npm run build              # Compile TypeScript to dist/
npm start                  # Run compiled server
npm run lint               # ESLint
npm run prisma:generate    # Regenerate Prisma client (after schema changes)
npm run prisma:migrate     # Create and apply new migration (dev)
npm run db:deploy          # Deploy migrations + generate client (prod/CI)
```

### Local Infrastructure

```sh
# Start DB + LocalStack (default)
docker compose up -d

# Start DB + LocalStack + server (app-dev profile)
docker compose --profile app-dev up -d

# Inspect the database
cd server && npx prisma studio
```

## Architecture

### Frontend

**Routing:** Expo Router (file-based, like Next.js). Route groups:
- `(auth)/` — unauthenticated screens (login, signup, guest)
- `(tabs)/` — main app tab navigation (authenticated)
- `(app)/` — additional authenticated screens (product detail, add-product flow, reviewer screen)
- `(account)/` — account management screens (change email/password, upgrade, verify email)

Authenticated `(app)` routes: `product/gtin/[gtin]` (TICKET-P6-009 — the GTIN resolver; see below), `product/[id]`, `add-product`, `review-product/[id]`, `edit-product/[id]`, `review-edit/[editId]` (param `productId`, not `barcode`). New routes must be registered in `app/(app)/_layout.tsx`.

**Auth gate:** `app/_layout.tsx` wraps the app in `<SessionProvider>`. The session hook (`hooks/use-session.tsx`) listens to `supabase.auth.onAuthStateChange()` and drives redirects — no session → `/(auth)/login`, session → `/(tabs)`. Before issuing the default post-signin redirect, the layout also checks `pendingReturnTo` (see below) and honours any stored deep-link destination.

**Supabase client** is initialized in `lib/supabase.ts` using `EXPO_PUBLIC_SUPABASE_URL` and `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY`. It passes an explicit `storage: AsyncStorage` adapter (P8-001) — without it auth-js falls back to in-memory storage on React Native (there is no `localStorage`), so the session died with the process: registered users saw the login screen after every cold start and anonymous users got a fresh user id that orphaned their earlier ratings. `autoRefreshToken` is driven off `AppState` (paused while backgrounded, resumed on foreground).

**Feature modules** live in `features/`:
- `auth/` — Supabase auth wrappers + validation helpers, plus `isEmailAlreadyRegistered` / `EMAIL_ALREADY_REGISTERED_MESSAGE` for the anonymous-upgrade conflict (P8-003). `signOut()` also calls `clearAllCaches()` — the persisted session and the on-disk caches must go together.
- `products/` — Add Product flow business logic (API helpers, on-device OCR wrapper, image picker + processing, shared constants/types) plus the P5-006 edit-form logic (`edit-form.ts`: pre-population, changed-fields diff, correction payload — `kind`-aware since P6-007, see below), the P6-006 barcode validation (`barcode.ts`), and the P6-007 custom-product logic (`custom.ts`: name validation, the client-side "Did you mean…?" similarity gate, the `409 duplicate_name` type guard). `api.ts` adds `lookupProductByGtin(gtin)` and `getProduct(id)` (TICKET-P6-009) plus `createCustomProduct` (TICKET-P6-007, `POST /api/custom-products`); every other helper (`approveProduct`, `correctProduct`, `proposeProductEdit`, `getPendingEdit`, …) now takes `Product.id`, not a barcode. `uploadProductImage`'s `kind` grew a third value, `item`, for custom-product photos. Screens import from here; see `docs/architecture/frontend.md#product-submission-ticket-p5-002`.
- `ratings/` — rating wire types (`RatingEntry`, `UserRating`) shared by the Home tab, the product screen and the offline caches.
- `search/` — TICKET-P6-008. `match.ts` is Slice A's pure matcher (`normalizeSearchText`, `matchesNameOrBrand`, `filterRatingsByQuery`) over the already-cached ratings list — plain `String.includes`, never a regex over user input. `api.ts` is Slice B's `searchProducts(query, cursor, signal)` wire helper against `GET /api/products/search`, plus `isSearchableQuery` (client-side mirror of the server's ≥2-trimmed/≤100-raw-chars validation).

Keep business logic in these modules — route files stay UI-only.

**Native-optional dependencies** (`@react-native-ml-kit/text-recognition`, `expo-image-picker`, `expo-image-manipulator`) used by `features/products/` are loaded via guarded `require()`. Tests (jest-expo) pass without them; the runtime must install them for the full flow to work end-to-end.

**HTTP client:** `lib/api.ts` exposes a thin typed wrapper around `fetch`. Errors surface as an `ApiError` class carrying the HTTP `status` and parsed `body`, so route files can branch on status codes (e.g. `instanceof ApiError && err.status === 404`) without re-parsing messages. The wrapper extracts an error message from either `body.message` or `body.error` (the two shapes the backend uses). A request that never reaches the server throws **`NetworkError`** (carrying the original `fetch` rejection as `cause`) instead of a bare `TypeError` — "you're offline" and "the server said no" must stay structurally distinguishable, or an offline user gets shown "Product not found — add it?". `api.get(path, { signal })` (TICKET-P6-008) passes an `AbortSignal` straight to `fetch`; a caught `AbortError` is rethrown as-is rather than wrapped in `NetworkError` — a caller-cancelled request (a superseded debounced search) is not "you're offline".

**User-facing error copy:** `lib/format-error.ts` exposes `formatApiError(err, fallback?)`. Screens that surface caught errors to the user must run them through this helper rather than displaying `err.message` directly. `NetworkError` is checked **first** and always yields `OFFLINE_MESSAGE`, ignoring `fallback` (which describes what the *server* failed to do) — this is also what makes the online-only contribution flows report being offline for free. Otherwise the helper maps each HTTP status class to safe copy — 401 → "Your session has expired…", 403 → server message (validators write safe copy here), 404 → "We could not find what you were looking for.", 429 → rate-limit copy, **5xx → fallback copy only (never the raw server message)**. This is the single chokepoint preventing internal errors (Prisma stack traces, FK constraint names) from being rendered on screen.

**Offline cache (Phase 8):** `lib/offline/store.ts` is a typed, versioned, **user-namespaced** JSON store over `expo-file-system` at `offline/v{VERSION}/{userId}/{name}.json` (AsyncStorage fallback when there is no document directory, i.e. web/tests). Namespacing is not optional — the anon→registered upgrade and account switching must never leak one user's data into another's view. A schema-version mismatch **wipes rather than migrates**; old version directories are pruned once per process. `setActiveCacheUser()` is called from `SessionProvider` before the session lands in state; with no active user reads return `null` and writes are no-ops. `peekCache` is a synchronous memory mirror — that is what lets a screen paint in its first frame. `CACHE_SCHEMA_VERSION` is `2` (TICKET-P6-009 re-key from `barcode` to `Product.id` — see below — simply wiped every v1 document, outbox included; there were no users to lose anything).

`lib/offline/caches.ts` layers three typed `ResourceCache<T>` descriptors on top: `products` — `Product.id` → product, LRU-capped at 200, **plus a `gtin → id` reverse index in the same document** (TICKET-P6-009) so an offline scan of a cached product resolves to its id with no network request; `peekProductIdByGtin` / `readProductIdByGtin` read that index, and LRU eviction drops an evicted id's index entry with it. `ratings` (the `/api/users/me/ratings` payload), `recents` (now `{ id, name, brand, image }` — `barcode` dropped). `hooks/use-cached-resource.ts` is the stale-while-revalidate hook: seed from memory → disk → revalidate; a `NetworkError` keeps the cached value and raises `isOffline`, an `ApiError` surfaces as `error` so callers can branch (404 → not found). **The product screen reads "my rating" out of the cached ratings list**, keyed by `Product.id` (`hooks/use-my-rating.ts`), instead of calling `GET /api/ratings/me/:barcode` — that endpoint is deleted; it was already unused by the app. Product images use `expo-image` with `cachePolicy="memory-disk"`.

**Rating outbox:** `lib/offline/outbox.ts` is a persisted queue flushed on mount, on app foreground, and on pull-to-refresh (`hooks/use-outbox.tsx` provides it app-wide). **Only ratings are queued** — `POST /api/ratings` takes `{ productId, taste, comment? }` and upserts on `(userId, productId)`, so replay is idempotent and last-write-wins is correct. Product submissions, edits and peer votes depend on server state that is invisible offline (plausibility gate, one-pending-edit `409`, self-vote `403`) and stay online-only. Repeated ratings of the same product collapse to the latest value; transient failures (`NetworkError`, 5xx, 401, 408, 429) retry with back-off from 30 s capped at 30 min; any other 4xx drops the item and surfaces the server's message on the Home tab. See `docs/architecture/frontend.md#offline--performance-phase-8`.

**Marginal scroll compaction:** every screen-level `ScrollView` uses `hooks/use-fit-to-screen.ts`. `useFitToScreen()` returns `{ compact, scrollProps }` — spread `scrollProps` onto the `ScrollView` (it supplies `onLayout`/`onContentSizeChange` plus `alwaysBounceVertical={false}` and `overScrollMode="never"`), and use `compact` to swap in the screen's `compactStyles` sheet. `compact` is true only when the content overflows the viewport by ≤ `COMPACT_MAX_OVERFLOW` (32 px); more overflow than that scrolls normally. The hook **latches** — it decides from the last *uncompacted* content height, never from a compacted measurement, otherwise compacting removes the overflow and the screen oscillates. Compaction is skipped entirely above `COMPACT_MAX_FONT_SCALE` (1.3). Spacing tokens live in `constants/spacing.ts` as a `SPACING` / `SPACING_COMPACT` pair; base stylesheets stay untouched so an uncompacted screen is pixel-identical. **Only margins/padding/gaps are compacted — never font sizes, and never the padding inside a pressable** (that is what would push a touch target below 44×44). See `docs/architecture/frontend.md#marginal-scroll-compaction-ticket-p5-006-fe-fixes`.

**Manual barcode entry (P6-006, destination updated P6-009):** `components/manual-barcode-sheet.tsx` is a modal numeric-entry sheet that navigates to `/(app)/product/gtin/<code>` — the GTIN resolver, the same destination a scan produces, so every downstream state (found, pending, the 404 add-product screen, the anonymous sign-up gate) is reached identically and **no backend surface was added**. It is mounted from three places: the scan tab (below the viewfinder, rendered in *every* camera-permission state — the camera-free path must not require the camera), the Home tab header "＋" (behind the P6-007 choice sheet, below), and the resolver's own `400` branch (pre-filled, submitting via `router.replace`). Validation lives in `features/products/barcode.ts` and mirrors the server's `^\d{8,13}$` exactly, with typed reasons (`empty` / `non-digit` / `too-short` / `too-long`) so length and non-digit mistakes read as different errors. Separators are stripped as the user types; letters are kept so they can be *reported* rather than silently deleted. The scanner also recognises `code128` and `itf14` now; a code that reads but fails the pattern opens the sheet pre-filled with its digits.

**Custom products — rate things with no barcode (TICKET-P6-007 / ADR 0006):** the Home tab's "＋" opens `components/add-choice-sheet.tsx` first — "Scan or enter a barcode" (the P6-006 sheet above) vs. "Something with no barcode" (`router.push('/(app)/add-custom-product')`). That screen opens as a search box (`useProductSearch`, the same TICKET-P6-008 Slice B hook Home's "All products" scope uses — results carry both `PACKAGED` and `CUSTOM` kinds, so "Coca-Cola" still finds the barcoded product). "Create '\<query\>'" appears only once the query is ≥ 2 trimmed characters and `useProductSearch`'s `hasSettled` is true for that exact query — **not** `!isLoading`, which is also true for the whole 300 ms debounce window before the request for the new query has even been sent (review finding F1: gating on `!isLoading` let "Create" render, and the "Did you mean…?" soft gate below be walked straight past, against stale or empty `results`). `hasSettled` tracks which query a successful first page actually came back for, un-sets itself the instant the query changes, and never becomes true for a failed or offline search. `handleCreatePress` re-checks the same gate itself, defence in depth. If the best-matching result's similarity is ≥ `DUPLICATE_SIMILARITY_THRESHOLD` (0.6), a "Did you mean…?" confirmation stands between the user and creating — a soft, client-side gate (`features/products/custom.ts#findLikelyDuplicate`) layered in front of the server's hard one (a unique normalised `Product.nameKey`). The create form is just a name (1–80 raw chars, `validateCustomProductName`) and an optional photo, uploaded via the existing `uploadProductImage` helper with a new `kind: 'item'` (the plausibility gate's "real thing someone could have consumed" prompt instead of "packaged product"). `POST /api/custom-products` success routes straight to `/(app)/product/<id>?focusRating=1` — `product/[id].tsx`'s `focusRating` param (consumed once, result **latched into state** rather than re-derived from the param on every render, since the product loads asynchronously and the param can finish clearing before the comment field's first mount) auto-focuses the comment field so the reason someone added a cocktail — rating it — needs no extra navigation. A `409 { code: 'duplicate_name', productId }` (the hard gate firing even when the soft one didn't) replaces straight into the existing product instead of erroring; the same type guard (`isDuplicateNameConflict`) is reused by the edit screen's rename case. Creation is `requireRegistered` server-side and **online-only**; search, browsing and rating a custom product are open to anonymous users exactly like packaged ones — only the create action shows the P5-001 sign-up gate, as a screen *mode*, not a route guard. Editing is name-and-photo only: `features/products/edit-form.ts` threads an optional `kind` parameter (defaulted to `PACKAGED`, so every pre-P6-007 call site is unchanged) through `editableFieldsForKind`/`validateFormValues`/`buildEditChanges`/`buildCorrectionPayload`/`formHasChanges`, and `edit-product/[id].tsx` hides every packaged-only field for a `CUSTOM` product; `review-product/[id].tsx` collapses its review rows to `Name` alone for the same reason (showing nutrition fields as "Not provided" would read as missing data, not data that structurally cannot exist); `review-edit/[editId].tsx` needed no change, since it already only renders whatever fields the server's diff carries. The offline `products` cache and the rating outbox needed no change either — a `CUSTOM` product simply has no `gtin` to index, and the outbox has never known about `kind`. See `docs/architecture/frontend.md#custom-products-ticket-p6-007`.

**The GTIN resolver (TICKET-P6-009):** `app/(app)/product/gtin/[gtin].tsx` is where every code-shaped entry point (scan, manual entry, a deep link, the add-product 404 path) lands first, because `Product.id` — not a GTIN — is the only key the rest of the app understands. On mount it checks the `products` cache's `gtin → id` index (sync, then disk) and, on a hit, `router.replace`s straight into `/(app)/product/<id>` with no network call — this is what lets an **offline scan of a known product still paint**. On a miss it calls `lookupProductByGtin`, writes the result into the id-keyed cache (populating the index), and replaces into the product screen. The code-shaped states that used to live on the product screen when it was keyed by barcode — invalid code (`400`, pre-filled manual sheet), not-found (`404`, add-product/sign-up CTA), offline-with-nothing-cached — all render here now, with their `testID`s moved verbatim so the Maestro flows keep matching. `product/[id].tsx` only ever renders found / a plain id-`404` (no add-product action — an id has no GTIN to add) / a generic error / the rating success card. **Lookup reliability (TICKET-P9-014):** `GET /api/products/gtin/:gtin`'s Open Food Facts fallback (`productService.ts#fetchFromOpenFoodFacts`) was failing intermittently against the real dev server (5 of 11 uncached lookups); it now sends OFF's required `User-Agent` and retries once, short and bounded (≤ 8 s total, never on `404`/`403`, a `429`'s `Retry-After` honoured only if small), surfacing `503 { code: 'upstream_unavailable' }` on exhaustion — logged server-side as a structured warn, never leaked to the client past `errorHandler`'s generic 5xx copy. The resolver's generic `error` state shows copy specific to that (*"The product database isn't answering right now…"*) and swaps the route's static `"Looking up…"` title back to `"Product"` via its own `<Stack.Screen options={{ title }} />` once it lands on any non-resolving state.

**Search — personal scope, then global (TICKET-P6-008):** one search bar in the Home tab header, with a `home-search-scope-mine` / `home-search-scope-all` toggle defaulting to **Mine**. Mine filters the already-cached `/api/users/me/ratings` list in memory via `features/search/match.ts` (`filterRatingsByQuery`) — no request, works offline, and distinguishes "haven't rated anything yet" (`home-search-nothing-rated`) from "no match for this query" (`home-search-no-match`, offers "Search all products →"). The query is plain component state and does not survive a restart. All products (`home-search-scope-all`) calls `GET /api/products/search` via `hooks/use-product-search.ts` — 300 ms debounced, `AbortController`-cancelled on every keystroke (not merely superseded by whichever response lands first), cursor-paginated, offline-aware (`home-search-offline` + "Switch to Mine →"). Zero requests are made while scoped to Mine. The scan tab's manual-entry dock grew a `scan-search-by-name` button that routes to `/(tabs)` with `params: { focusSearch: 'all' }`; the Home screen consumes that param once (same consumed-once pattern as the P9-003 scan-injection seam) and clears it via `router.setParams`. See `docs/architecture/frontend.md#search--personal-scope-then-global-ticket-p6-008`. TICKET-P6-003's category chips (below) are now built and compose with Mine-scope search via `filterRatingsByQuery`'s optional `categoryPredicate` parameter — the chip and the query AND together. TICKET-P6-007 (custom products, above) is built, and its barcode-less `brand: null` items are already findable by name in Mine for free, since matching never depended on `brand` being present.

**Categories — frontend (TICKET-P6-003):** a category is the user's own label for a rating, kept deliberately separate from `Product.suggestedCategory` (a machine guess, never shown as fact) — see `features/categories/` for the shared module (`types.ts`, `api.ts`, `seeds.ts` mirroring `server/src/constants/categorySeeds.ts`, `validation.ts` (1–24 raw chars), `match.ts` (plain-string Levenshtein similarity for the "Did you mean…?" nudge — no regex, both inputs already capped), `picker.ts` (suggestion-mapping + wire-field logic) and `filter.ts` (the Home-tab chip/predicate logic)). On `product/[id].tsx`, a category row sits beneath the taste control: `product.suggestedCategory` is mapped (`mapSuggestion`) onto the caller's own categories (`hooks/use-my-categories.ts`, the same stale-while-revalidate `useCachedResource` pattern as the ratings list) — a match to an *existing* own category pre-selects and is sent even with no further tap (the AC: pre-selected means applied, not merely visible); a match to an unmaterialised *seed* is offered as a one-tap create (`+ Wine`) that is NOT auto-applied, since nothing should be selected before the user acts. Tapping it (or any "unused seed" row in the full picker, `components/category-picker-sheet.tsx`) tries `createCategory({ seedSlug })` immediately; on a `NetworkError` it falls back to carrying the bare seed slug as the selection instead of erroring — the rating write (`POST /api/ratings`) accepts `seedSlug` directly and find-or-creates it server-side, so this still works with no network at all. The picker's own-categories section is most-used-first (`sortOwnCategories`); "+ New category" runs the near-match nudge (`findNearMatch`, threshold 0.7) against the caller's own list and the seed list before creating — rejecting the suggestion still creates. Submitting a rating sends `categoryId`/`seedSlug` only when the user actually made a decision this session (`buildRatingCategoryFields`); otherwise the field is omitted entirely, which is what leaves an existing rating's category untouched per the backend contract — explicitly removing a category sends `categoryId: null`. The offline rating outbox (`lib/offline/outbox.ts`) carries both fields through `OutboxRating` unchanged, so an offline rate-and-categorise (existing category or seed) replays correctly; a brand-new custom name is online-only by design (creating one requires the near-match check against a live list) and is not queued. The Home tab (`app/(tabs)/index.tsx`) shows a horizontal chip row (`category-chip-row`) above "My Ratings" — "All", one chip per category actually present in the cached ratings list with its count (`features/categories/filter.ts#buildCategoryChips`, most-used first), "Uncategorised" last when applicable — computed purely from the already-cached list, so it costs no request and works offline; the selected chip persists across restarts in a new `categoryFilterCache` document (`lib/offline/caches.ts`) and falls back to "All" if the selection's chip disappears (`isSelectionVisible`). **Manage Categories** (`app/(app)/manage-categories.tsx`, reachable from the profile tab's new "Organise" section, registered in `app/(app)/_layout.tsx`) lists the caller's categories with rating counts and supports inline rename, merge (pick a target from the remaining list) and delete — the delete confirmation copy explicitly says ratings are kept and become uncategorised. `lib/api.ts`'s generic `request()` gained a `204 No Content` special case (no endpoint had ever returned an empty body before `DELETE /api/users/me/categories/:id`) — calling `res.json()` on an empty body throws, which would have turned a successful delete into a client-side error. **Cache version bumped to 3**: `RatingEntry.category` became a required field and `OutboxRating` grew `categoryId`/`seedSlug`; per the project's no-users-yet policy this ships as a clean wipe (`lib/offline/store.ts#CACHE_SCHEMA_VERSION`), not a migration. `suggestedCategory` is deliberately absent from `features/products/edit-form.ts` and the P5-006 diff screens — it is never peer-reviewed. The Add Product flow (`app/(app)/add-product.tsx`) echoes the plausibility check's `category` guess (a new field on `ProductImageUploadResult`, `kind: 'product'` only) back as `ProductSubmission.suggestedCategory` on `POST /api/products`, which is how a brand-new product ever gets one outside the OFF-tag path; it is excluded from `ProductCorrectionPayload` to match the server's `ProductCorrectionInput`. See `docs/architecture/frontend.md#categories--user-owned-labels-ticket-p6-003`.

**Leaving the rating flow (scan → rate → out):** the "Rating Submitted!" card is a *state* of `product/[id].tsx`, not a route, and the product screen sits on the root stack **above** the tabs. `router.back()` therefore drops the user wherever they entered from — after a scan, the camera still pointed at the barcode they just rated (now via the GTIN resolver). The card's primary action is `router.navigate('/(tabs)')` (Home, where the new rating is listed) with a secondary "Back to product"; the card is also cleared by the focus-effect cleanup so a later visit never opens on a stale success screen. The other half of that loop lives in `app/(tabs)/scan.tsx`: a code already acted on is **suppressed while it keeps being seen** (`RESCAN_GAP_MS`, refreshed by every sighting *and* by re-focusing the tab or closing the manual sheet), so returning to the scanner cannot instantly re-open what the user was leaving. Checked before the 2 s burst lock; the `__DEV__` inject seam passes `deliberate` and is exempt.

**Pending return-to:** `lib/pending-return-to.ts` persists a single deep-link destination on disk via `expo-file-system/legacy`. This survives the cold app restart triggered by email magic links. The signup screen writes it before kicking off auth; `app/_layout.tsx` reads + clears it on the post-signin redirect.

**Anonymous ratings (P8-003):** anonymous ratings have always been stored server-side (`POST /api/ratings` is guarded by `requireAuth` only) and `upgradeAccount` keeps the same Supabase user id, so **no migration code exists or should be written**. The Home tab and the product screen show a guest their own ratings; the sign-up prompt sits above the list rather than replacing it. Every contribution gate is unchanged.

**Test mocks:** `lib/__mocks__/api.ts` is the manual mock behind a bare `jest.mock('@/lib/api')` — it keeps `ApiError` and `NetworkError` as real classes because screens branch on `instanceof`. `jest.config.js` maps `@react-native-async-storage/async-storage` to the package's own in-memory jest mock (it throws at import time without its native module). `jest.setup.js` (a `setupFiles` entry) no-ops reanimated's `setCSSEventHandler` — reanimated 4.7's `initializers.native.ts` calls it unguarded at import time and the JS module Jest gets throws, which broke every suite importing reanimated; delete it once upstream guards the call. Tests use **RNTL 14** (on `test-renderer`, not `react-test-renderer`): `render`, `renderHook`, `fireEvent` and `act` return Promises and must be awaited, and a `fireEvent` whose handler is parked on a promise the test holds open must be started un-awaited or it deadlocks. gesture-handler 3's `GestureDetector` throws without a `GestureHandlerRootView` ancestor, so screens using it (`product/[id].tsx`) render with `{ wrapper: GestureHandlerRootView }` — the app gets one from `app/_layout.tsx`.

### Backend

**Pattern:** Routes → Controllers → Services → Database (MVC)

**Middleware stack** (in order in `app.ts`):
1. `cors` — mounted **first, ahead of every gate below it**, and that order is load-bearing. `cors` only adds response headers, so it grants no access on its own; but a rejection that carries no `Access-Control-Allow-Origin` is unreadable to a browser — `fetch` rejects with a bare `TypeError`, which `lib/api.ts` maps to `NetworkError` and the app renders as "you appear to be offline". With `requireOriginSecret` mounted above `cors`, the Phase 2 header mismatch therefore showed up in the web client as *offline* on every screen while native correctly reported `403`. Origins come from `ALLOWED_ORIGINS` (comma-separated).
2. `requireOriginSecret` on `/api/*` (ADR 0005 Phase 2) — 403s any request lacking the `X-Origin-Verify` header **the CloudFront distribution sends as a `custom_header` on every request it forwards** (`terraform/dev-geo-restriction.tf`). It is deliberately *not* inserted by the WAF: AWS WAF prefixes every header it inserts with `x-amzn-waf-`, so a WAF-inserted `x-origin-verify` arrives as `x-amzn-waf-x-origin-verify` and never matches. A no-op when `ORIGIN_VERIFY_SECRET` is unset (local dev, tests, any stage with no CloudFront in front) — deliberately not fail-fast, unlike this file's other config vars.
3. `requestLogger` — emits one structured `request:start` (debug) and one `request:finish` (info/warn/error depending on status) line per request with `method`, `path`, `status`, `durationMs`, `userId`, `isAnonymous`, `ip`, and `x-request-id` (when supplied). Mounted before rate-limiting so even throttled requests are recorded.
4. Rate limiting: `apiLimiter` (100 req/15min) on `/api/*`, `authLimiter` (10 req/hr) on auth endpoints
5. `requireAuth` — verifies Supabase Bearer token, injects `user` into `req` (including `isAnonymous` flag derived from the JWT `is_anonymous` claim)
6. `requireRegistered` — composable second-layer guard for contribution routes; rejects anonymous sessions with `403 { error: 'Registration required' }`. Applied after `requireAuth` on `POST /api/products`, `POST /api/products/upload-image` (ADR 0005 L-1 — the plausibility gate runs a paid Gemini call before anything is persisted, so anonymous sessions never reach it), `POST /api/products/extract-label`, both `POST`/`DELETE /api/products/:productId/verify`, and all P5-006 edit write paths (`PATCH /api/products/:productId`, `POST /api/products/:productId/edits`, `POST`/`DELETE /api/products/edits/:editId/votes`, `POST /api/products/edits/:editId/dismissals`). `:productId` is a UUID — a non-UUID value 400s via `router.param` before reaching any of these (TICKET-P6-009).
7. `requestDeadline()` — 25 s handler deadline, mounted on the two synchronous Gemini routes (`POST /api/products/upload-image`, `POST /api/products/extract-label`). Answers `503 { code: 'request_timeout' }` if nothing has responded by then. It cannot *cancel* the handler — Express has no mechanism for that — so the handler may finish later and try to write to an already-sent response; `errorHandler` returns early on `res.headersSent` for exactly that reason. Paired with `withGeminiDeadline()` (`services/geminiDeadline.ts`), which bounds the model call itself at 20 s via `AbortSignal` and raises `503 { code: 'upstream_timeout' }`. Every *other* failure of that call is wrapped as `502 { code: 'upstream_error' }` — necessary because `@google/genai` throws an `ApiError` carrying Google's own HTTP status and `errorHandler` trusts `err.status`, so an unwrapped Vertex `404` ("model not published in this region") reached clients as our `404`, which in this API means "product not found". A dependency failing is never a 4xx. The budgets are nested — 20 s call < 25 s handler < the 30 s API Gateway integration timeout that ADR 0003's ingress would impose — so the innermost always fires first and a slow Gemini response is a clean, retryable 503 rather than an opaque 504 with the upload lost. Both 5xx bodies collapse to generic copy, so `code` is the only part a client can branch on.
8. Controllers handle request/response
9. `errorHandler` — centralized error middleware with a two-channel design. **Server side:** logs full detail (stack, Prisma `code`, `meta`, original message, path, method, userId) via winston. **Client side:** sanitized JSON body of shape `{ message, code? }`. 5xx errors and unknown Prisma errors collapse to a generic message (`"Something went wrong on our end. Please try again."`); the original `err.message` is only forwarded when the status is 4xx and the error does not set `expose: false`. Known Prisma codes are mapped to safe copy: `P2002` → 409 `unique_violation`, `P2003` → 409 `foreign_key_violation`, `P2025` → 404 `not_found`. The `AppError` interface exposes `status`, `code?`, and `expose?` for controllers that want stricter sanitisation.

**Prisma client** is generated to a custom location: `src/generated/prisma_client`. Always import from there, not from `@prisma/client` directly.

**Image processing:** `services/imageService.ts` converts uploads to JPEG (format normalisation) and stores the raw file in S3 at `raw/{kind}/{uuid}.jpg` (`kind`: `product` | `label` | `item` — `item` added TICKET-P6-007 for custom-product photos), returning the predicted `processed/{uuid}.jpg` object **key** immediately (`{ imageKey }`; the client echoes it back as `productImageKey` in the submission). The S3 client's addressing style is selected by `S3_MODE` (`localstack` forces path-style, which LocalStack requires; `aws` uses the SDK default). A Lambda function (triggered by S3 `ObjectCreated` events on the `raw/` prefix) handles the definitive resize (1200 px for `product` and `item` photos, 1600 px for `label` images — `item` deliberately shares `product`'s cap) and writes to `processed/`. The S3 bucket and Lambda are provisioned in `terraform/` for AWS; locally, `scripts/localstack-init.sh` provisions all three (bucket, Lambda, S3 trigger) on LocalStack startup — build the Lambda first (`cd server/lambda/imageResizer && npm run build`), no local Terraform needed.

**Image URLs — keys in DB, resolved at read time:** `Product.image` stores S3 object keys (`processed/{uuid}.jpg`) for user uploads, or absolute external URLs for Open Food Facts products. `imageService.resolveImageUrl()` converts stored values to client-usable URLs at serialization time: `http(s)://` values pass through, keys get prefixed with `ASSET_BASE_URL`. Every endpoint serializing a product must apply it (currently `GET /products/gtin/:gtin`, `GET /products/:productId` and `PATCH /products/:productId` via `services/productSerializer.ts`, plus rating responses that embed a product). Never persist absolute URLs for our own uploads — the asset base (LocalStack host, S3 region, future CDN) must stay a config-only concern.

**Image plausibility / abuse gate (P5-005, `kind=item` added P6-007, `category` suggestion added P6-003):** `services/imagePlausibilityService.ts` runs an AI check (Gemini multimodal, gated by `PLAUSIBILITY_MODE=mock|gemini`) inside `uploadImage` **before** the S3 write — so a rejected image is never persisted (no orphans). `kind=product`, `kind=label` and `kind=item` uploads are all gated, each with its own prompt. It returns one of four verdicts: `ok` (proceeds; for `product` also returns front-of-pack `name`/`brand`/`genericName` suggestions **plus a `category` guess** — one of `constants/categorySeeds.ts`'s slugs or `null`, re-validated against that list regardless of mode so a model hallucination can't persist an arbitrary string — used to pre-fill the Add Product form and `Product.suggestedCategory`; for `item` returns only a `name` suggestion — no brand/category, since a custom product has neither — and the prompt asks "is this a real thing a person could have consumed, photographed in good faith" rather than "is this packaging", so a cocktail in a glass passes `item` but would fail `product`), `not_a_product`/`unusable` (`422` with actionable copy, no record), or `abuse` (`422` with generic copy + a `UserAbuseFlag` row recording the model's free-text reason server-side). The specific abuse reason is never returned to the client.

**Gemini daily call cap (ADR 0005 L2):** `services/geminiQuota.ts` (`reserveGeminiCall`) sits in front of both Gemini call sites (`imagePlausibilityService.ts`, `labelExtractionLlmService.ts`) and reserves one slot against `GEMINI_DAILY_CALL_CAP` — a single Postgres row per day (`GeminiDailyUsage`), incremented atomically via `INSERT ... ON CONFLICT DO UPDATE ... WHERE calls < cap` — **before** the model call, not after. Past the cap the call never happens: `503 { code: 'daily_quota_exhausted' }`. Reservation happens even for calls that go on to time out or fail (Google bills processed input regardless), and a reservation the counter itself can't complete fails closed to the same 503 rather than letting the call through.

### Data Model (Prisma schema at `server/prisma/schema.prisma`)

Core models: `User`, `Product` (TICKET-P6-009 / ADR 0006: the slim, rateable thing — `id` UUID, `kind ProductKind` `PACKAGED|CUSTOM` (`CUSTOM` ships with TICKET-P6-007 — barcode-less items, identity is the name alone), `name`, `brand`, `image`, `description`, status `VERIFIED|PENDING_REVIEW|REJECTED`, `submittedByUserId?` — original author, never changes after creation; `lastModifiedByUserId?` — set when a `ProductEdit` is APPLIED; `nameKey String?` — P6-007, normalised name (Unicode NFKD, diacritics stripped, lowercased, whitespace collapsed+trimmed; `services/nameNormalization.ts`), set for `CUSTOM` rows only, backing the hand-written partial unique index `custom_product_name_unique ON "Product"("nameKey") WHERE kind = 'CUSTOM' AND status <> 'REJECTED'`; `suggestedCategory String?` — P6-003, a machine-derived seed slug or `null`, never user-authored and deliberately outside `PRODUCT_EDIT_FIELDS`/`CUSTOM_EDITABLE_FIELDS`; no GTIN, nutrition or ingredient columns — see `PackagedProduct`), `PackagedProduct` (`productId` 1:1 FK → `Product.id`, `onDelete: Cascade`; `gtin` unique, `^\d{8,13}$`; `genericName`, nutrition fields `energyKcal`/`carbohydrates`/`sugars`/`fat`/`saturatedFat`/`protein`/`salt`, `servingSize`, `ingredients`; a `CUSTOM` product has no row here, so it structurally can't hold nutrition/ingredient data), `Rating` (taste score 0–10 in 0.5 steps + optional comment; `categoryId String?` — P6-003, FK → `UserCategory`, `onDelete: SetNull`, `@@index([categoryId])`; `@@unique([userId, productId])` — one rating per user per product; resubmissions upsert the existing row), `UserCategory` (P6-003 — a private, user-owned organisational label: `userId` FK → `User` `onDelete: Cascade`, `name`, `slug`, `isSeed` default `false`, `createdAt`; `@@unique([userId, slug])` is the fragmentation guard, scoped per user; a seed and a custom category are the same row shape, distinguished only by `isSeed`), `Group`, `GroupMember` (roles: ADMIN/MEMBER), `ProductVerification` (`productId`, `userId`, `vote`; `@@unique([productId, userId])`; 2 net-approvals → VERIFIED, 2 net-rejections → REJECTED), `UserAbuseFlag` (`userId`, `reason?`, `createdAt`; moderation record raised when an uploaded image is judged abusive — see the image plausibility gate. Count + free-text reason only, no category), plus the P5-006 edit family: `ProductEdit` (`productId` — renamed from `barcode` in P6-009, FK → `Product.id`, `onDelete: Cascade`; `authorUserId`, `originalValues`/`proposedChanges` JSON kept flat regardless of which table a field lives on, status `PENDING|APPLIED|REJECTED|EXPIRED`, `expiresAt` = createdAt + 2 years; a partial unique index `one_pending_edit_per_product` — hand-written SQL in the migration, Prisma's DSL can't express it — enforces one PENDING edit per product at the DB layer), `ProductEditVote` (`@@unique([editId, userId])`; duplicate votes are 409s, not upserts), `ProductEditDismissal` (`@@unique([editId, userId])`; persists review-banner dismissals server-side), `GeminiDailyUsage` (`day` DATE primary key, `calls` int; the ADR 0005 L2 daily cap counter — see the Gemini daily call cap section above).

**Categories — backend (TICKET-P6-003):** `GET`/`POST /api/users/me/categories` and `PATCH`/`DELETE /api/users/me/categories/:id` + `POST /api/users/me/categories/:id/merge` (`services/categoryService.ts`, `controllers/categoryController.ts`, mounted in `routes/userRoutes.ts`) are **`requireAuth` only — not `requireRegistered`** (confirmed by the ticket): a category is private by construction, touching only the caller's own `Rating` rows and never shown to anyone else, so `requireRegistered`'s accountability reasoning doesn't apply. `POST` takes `{ name }` (1–24 raw chars, slugified + case-folded by `services/categorySlug.ts#slugifyCategoryName`) or `{ seedSlug }` (one of `constants/categorySeeds.ts`'s 23 curated slugs — `wine`, `beer`, `spirits`, `cocktails`, `cigars`, `coffee`, `tea`, `soft-drinks`, `water`, `bread-bakery`, `dairy`, `cheese`, `chocolate`, `sweets`, `snacks`, `cereals`, `meat`, `fish-seafood`, `fruit-vegetables`, `ready-meals`, `sauces-condiments`, `supplements`, `baby-food` — deliberately no `other`), find-or-create on `(userId, slug)` so nothing is written per user until they pick one; `409 too_many_categories` past 40. Merge reassigns the source's ratings to the target then deletes the source, in one transaction; delete leaves ratings uncategorised (`onDelete: SetNull`). Ownership is checked before every mutation (`404` unknown id, `403` another user's). The near-match "Did you mean …?" nudge is **client-side only**, same as P6-007's duplicate-product nudge — there is no server-side gate blocking a near-duplicate category from being created. `POST /api/ratings` gained optional `categoryId` (caller's own, or `null` to clear) / `seedSlug` (find-or-create in the same request) fields; **both omitted leaves the rating's existing category untouched** — this is what keeps the offline rating outbox's last-write-wins replay from silently wiping a category someone assigned after the original request was queued. `GET /api/users/me/ratings` embeds `category: { id, name } | null` per entry. A category is only ever returned with the caller's own ratings; no endpoint lists other users' ratings (`GET /api/ratings/product/:productId`, which did, was removed ahead of P6-002). `Product.suggestedCategory` is filled from (1) Open Food Facts' `categories_tags` via an ordered rule list (`services/categorySuggestion.ts#suggestCategoryFromOffTags`, applied when `GET /products/gtin/:gtin` creates a row from OFF) and (2) the `kind=product` image-plausibility response's own `category` guess (`imagePlausibilityService.ts`, validated against the seed list regardless of mode) — never from the product name, never peer-reviewed, exposed by `serializeProduct` as a top-level field and never rendered as fact. See `docs/architecture/backend.md#categories-apiusersmecategories-ticket-p6-003`.

**Product visibility (P5-007, helper added P6-009):** `services/productVisibility.ts` (`visibleProductWhere(user)` / `assertProductVisible(user, id)`) is the one place the rule lives, for both `PACKAGED` and `CUSTOM` kinds — every product-reading route goes through it instead of re-typing a `where` clause. `GET /api/products/:productId` returns `PENDING_REVIEW` products to **every** caller — anonymous included — with `unverified: true` and the `submission` block; the anonymous copy omits `submittedByUserId` (it links a user UUID to content and only the registered client uses it, to suppress the banner on your own submission). `REJECTED` products are `404` for everyone, on every product-reading endpoint (`GET /:productId`, `POST /ratings`, `/verify`, `/edits`, `/edits/pending`). The visibility change is UX only: every write path keeps `requireRegistered`, so an anonymous token still gets `403` from the verify routes. Client side, the "Needs review" banner renders for guests as a non-interactive `View` with an extra "Log in to review this product." line instead of a `TouchableOpacity` into the reviewer screen. Known and accepted side effect: pending products are now also ratable by anonymous users, since `POST /api/ratings` is `requireAuth`-only.

**Product serialisation (P6-009):** `services/productSerializer.ts#serializeProduct(product, user)` is an explicit allowlist (not a field spread) emitting `{ id, kind, name, brand, image, description, status, unverified, submittedByUserId?, packaged: {...} | null, submission? }`. Nutrition/ingredients sit under `packaged`, never at the top level. A GTIN resolves to a product only via `GET /api/products/gtin/:gtin` (OFF fetch + `Product`+`PackagedProduct` creation in one transaction on a miss); every other product route is keyed by `Product.id` and 400s on a non-UUID `:productId`.

**Product search (P6-008 — the backend half, Slice B; Slice A, the client-side "Mine" scope, is also part of this ticket and is covered in `docs/architecture/frontend.md#search--personal-scope-then-global-ticket-p6-008`):** `GET /api/products/search?q=&cursor=` (`requireAuth`, `userLimiter`) ranks name/brand matches by `pg_trgm` `similarity()` (GIN trigram indexes on `Product.name`/`brand`, migration `product_search_trgm`), tie-broken by `Rating` count, cursor-paginated at 20 (opaque, keyset — never `OFFSET`, since the ranking is unstable under concurrent writes). Matching uses the `%` operator (governed by `pg_trgm.similarity_threshold`, default `0.3`), which is why "nutela" finds "Nutella" with no app-level fuzzy matching. Visibility is the same `productVisibility` rule as every other product read — `REJECTED` excluded, `PENDING_REVIEW` included and flagged `unverified` for every caller incl. anonymous — enforced via the module's exported `INVISIBLE_PRODUCT_STATUS` constant bound as a raw-SQL parameter, since a `pg_trgm`-ranked `$queryRaw` query can't take a Prisma `where` object. Both `ProductKind`s are searched. Registered ahead of `/gtin/:gtin` and `/:productId` in `productRoutes.ts` — required, since `/:productId`'s `router.param` 400s any non-UUID segment including `"search"`. See `services/productSearchService.ts` and `docs/architecture/backend.md#product-search-get-apiproductssearch-ticket-p6-008-slice-b`.

**Product editing & peer review (P5-006, re-keyed P6-009, CUSTOM-aware P6-007):** `PATCH /api/products/:productId` corrects a `PENDING_REVIEW` product in place (verifications reset, corrector becomes submitter — the only shortcut), writing `Product` and (for a `PACKAGED` product) `PackagedProduct` in one transaction. Every change to a `VERIFIED` product goes through `POST /api/products/:productId/edits` and peer voting; 2 approvals apply the changes to whichever table(s) the changed fields live on (same `Product.id`, so ratings stay attached; `lastModifiedByUserId` set to the edit author), 2 rejections discard them, 1–1 waits for a third voter. Logic lives in `services/productEditService.ts` (`PRODUCT_EDIT_FIELDS` / `PACKAGED_EDIT_FIELDS` partition the editable fields across the two tables; `CUSTOM_EDITABLE_FIELDS = ['name', 'image']` is the P6-007 subset). A daily in-process job (`src/jobs/editExpiryJob.ts`, plain `setInterval` started in `server.ts`) expires voteless PENDING edits after 2 years. In-app notifications and OFF sync enqueueing are deferred (`TODO(P5-006-followup)` / `TODO(P6-005)` markers in the service, the latter explicitly gated on `kind === PACKAGED`).

**Custom products — backend (TICKET-P6-007 / ADR 0006):** `POST /api/custom-products` (`requireAuth` + `requireRegistered`; body `{ name, imageKey? }`) creates a `kind: CUSTOM` `Product` — `PENDING_REVIEW`, `brand: null`, no `PackagedProduct` row — via `services/customProductService.ts`. `name` is 1–80 chars after trim, the 80-char cap measured on the raw string; any other body key (every packaged-only field, or `brand`) is `400` via `PackagedFieldNotAllowedError`, not silently dropped. Identity is the normalised name (`nameKey`, see Data Model above): two concurrent creates of "Negroni" race-safely produce one row and one `409 { code: 'duplicate_name', productId }` (the loser's `P2002` on `custom_product_name_unique` is caught and re-queried to find the winner); a `REJECTED` custom product's name is free to reuse (the index excludes it). `PATCH /api/products/:productId` and `POST /api/products/:productId/edits` are kind-aware: for a `CUSTOM` product only `name`/the photo are editable (any other field → `400`), and a rename is collision-checked the same way at submit time (`409 duplicate_name`); if a collision only appears later, at vote-triggered apply time, the edit is auto-`REJECTED` (not applied) with a server-side `logger.warn`, rather than surfacing an error to the resolving voter. Peer verification (`castVote`), visibility, serialization (`packaged: null`), search, and rating are **all unmodified** — none of those read `Product.kind`. See `docs/architecture/backend.md#custom-products-post-apicustom-products-ticket-p6-007`.

### Auth Flow

1. Guest: `supabase.auth.signInAnonymously()` — immediate access, email is optional
2. Registered: `signInWithPassword()` / `signUp()`
3. Backend: `authMiddleware.ts` validates the Bearer JWT via Supabase and populates `req.user`

### Infrastructure

Local dev uses Docker Compose:
- PostgreSQL 18-Alpine on port 5432 (`admin:password@localhost:5432/breadsheet`)
- LocalStack on port 4566 (emulates S3, Lambda, IAM, STS)

The dev cloud environment runs on **ECS Fargate** (Terraform-provisioned: VPC + API Gateway HTTP API + ECS + RDS + S3 + image-resizer Lambda; **no load balancer** since ADR 0003 — TLS terminates at API Gateway outside the VPC and traffic reaches the task through a VPC Link v2 + Cloud Map SRV registration), deployed by push-based CD from GitHub Actions — no ArgoCD, no pull-reconcile loop. Database migrations run as a container-command step (`scripts/start.sh` → `npm run db:deploy`) before the server process starts. The server **container image** is published to **GitHub Container Registry** (`ghcr.io/fabelhaft-io/bread-sheet-server`, free public package) by `.github/workflows/build-image.yml` — not ECR. The earlier EKS design was never applied to this account and its Terraform (`eks.tf`, `irsa.tf`, `terraform/k8s/`) has been deleted from the repo (recoverable from git history) — see `docs/architecture/fargate-handbuild.md` for the migration record.

**Terraform layout (`terraform/`):** one root, one environment today (`environments/dev.tfvars` + `dev.s3.tfbackend`) — VPC/ECS/RDS in `network.tf`/`ecs.tf`/`rds.tf`, ingress in `api-gateway.tf` (HTTP API + VPC link + integration + `$default` route/stage + custom domain + access logs) and `service-discovery.tf` (Cloud Map private DNS namespace + **SRV** service), DNS + ACM in `dns.tf`, IAM (execution/task/deployer/teardown roles + GitHub OIDC) in `iam.tf`, GCP WIF in `gcp-wif.tf`, the images bucket's CloudFront distribution + OAC + WAF ACL (ADR 0005 L5) in `cloudfront.tf`, the RDS-stop budget action + GCP billing-detach Cloud Function (ADR 0005 L4) in `backstops-budget.tf` + `functions/billing-killswitch/`. The task and VPC-link security groups use **standalone `aws_vpc_security_group_*_rule` resources, never inline blocks** — inline rules cycle (each group references the other) and deadlock when a referenced group changes identity; see `infrastructure.md` § Security groups. State is an S3 remote backend with per-env keys (`backend.tf` + `environments/<env>.s3.tfbackend`). The ECS task role accesses S3 via IAM, and Google Cloud (Vision/Vertex) via **Workload Identity Federation** — both keyless (no static keys). Local dev does **not** use Terraform at all — `scripts/localstack-init.sh` provisions the S3 bucket + Lambda directly against LocalStack on `docker compose up`. See `docs/architecture/infrastructure.md` for the bootstrap + apply runbook.

**Dev is paused by default (TICKET-P9-009).** `.github/workflows/dev-auto-teardown.yml` runs Tier 3 (snapshot RDS, then destroy it and its cascade) every night at 02:17 UTC whenever the stack is running (no minimum uptime; `DEV_KEEP_ALIVE_UNTIL` keeps it up overnight). It assumes a dedicated **`breadsheet-dev-teardown`** OIDC role, scoped to the cascade, the state key and `breadsheet-dev-auto-*` snapshots; the deployer role never gets delete rights. Switches are repo variables: `DEV_AUTO_TEARDOWN=off|dry-run|on` (**unset or unknown fails the run**) and `DEV_KEEP_ALIVE_UNTIL=YYYY-MM-DD`. Before snapshotting, the saved destroy plan is asserted to be exactly five deletes (`scripts/ops/dev-teardown.mjs` `EXPECTED_DESTROY_SET`: `aws_db_instance.main`, `aws_ecs_service.server`, `aws_ecs_task_definition.server`, `aws_iam_role_policy.ecs_task_rds_iam`, `aws_budgets_budget_action.stop_rds`). A new resource that interpolates `aws_db_instance.main` therefore needs that list and the runbook's cascade table changed in the same PR, or the teardown fails. Snapshots are tagged with the live `image`, and automatic ones are pruned to the newest two. The image is **`var.server_image`, required on every plan/apply, with no default** (it replaced the hardcoded pin in `ecs.tf`, which drifted). Don't type it; use `scripts/dev-stack.sh status|resume|plan|apply`, which reads it from the snapshot tag (resume) or the live service. Resume stays a local, human action. While dev is paused, `deploy-dev` skips (rather than failing) and the Maestro job fails its "dev stack is paused" preflight. See `infrastructure.md` § Pausing / Resuming the Dev Stack.

## Coding Conventions

### Environment Variables — Fail Fast, No Inline Defaults

Never use inline fallback values for environment variables that configure runtime behaviour (e.g. `process.env.VISION_MODE ?? 'mock'`). If a required variable is absent or invalid the process must throw at startup, not silently assume a local-dev default.

**Why:** Silent defaults mask misconfiguration. A server that boots quietly in `mock` mode when `VISION_MODE` is unset will return stale fixture data in production without any log or error — the bug is invisible until someone notices wrong results. Failing fast surfaces the missing config immediately, at the place where it is owned.

**How to apply:**
- Read and validate all env vars in `server/src/configs/config.ts` at startup.
- Throw a descriptive error if a required var is absent or has an unexpected value.
- Mode-style vars (e.g. `VISION_MODE`) must be in an explicit allowlist; anything outside it is an error, not a fallback.
- Local dev values belong in `.env` files (which are git-ignored), never hardcoded in source.

### Regexes Over User Input — No Ambiguous Quantifiers, Always Bounded

Any regex applied to client-supplied text must be unable to backtrack super-linearly, and the text it runs on must have a length cap.

**Why:** Node is single-threaded, so a quadratic regex is a full-API outage, not a slow request. This is not hypothetical here — four patterns in `labelExtractionService.ts` wrote an optional dash as `[ \t]*[-]?[ \t]*`, where both `[ \t]*` runs match a space. One legal 97.7 KB `POST /api/products/extract-label` blocked the event loop for **~27 seconds** for every user of the service (CodeQL `js/polynomial-redos`). The rewrite to `[ \t]*(?:-[ \t]*)?` accepts identical input and runs in ~8 ms.

**How to apply:**
- Two adjacent quantifiers must not accept the same character. Put an optional separator *inside* one group (`(?:-[ \t]*)?`) instead of between two runs of the same class.
- A `[^…]*` run must be disjoint from whatever follows it (`[^\d\n]*` before `\d+`).
- Cap the input length at the controller before parsing, and measure the **raw** string — `.trim().length` reports 0 for a body that is almost entirely whitespace, which is the attack shape.
- Add a timing regression test where the pre-fix and post-fix costs differ by orders of magnitude, so the budget can't flake (see the `ReDoS resistance` block in `labelExtractionService.test.ts`).

## Key Environment Variables

**Server (`server/.env`):**
```
PORT=3000
NODE_ENV=development
DATABASE_URL="postgresql://admin:password@localhost:5432/breadsheet"

# TLS for the runtime pg connection pool (the `@prisma/adapter-pg` driver adapter in
# src/db.ts — a different TLS stack from the Prisma migration engine). No default —
# must be explicit: disabled | verify-full.
#   - disabled    : local Postgres (docker-compose) speaks no TLS.
#   - verify-full : RDS. Verifies the server cert against the RDS CA bundle shipped
#                   in the Docker image (configs/databaseConfig.ts strips `sslmode`
#                   from the URL and sets ssl:{ ca, rejectUnauthorized:true }).
# Note: pg >= 8.22 treats URL `sslmode=require` as verify-full against the *default*
# trust store, which the RDS CA is NOT in — so relying on the URL alone aborts the
# handshake at query time ("could not accept SSL connection: EOF"). Hence this var.
DB_SSL=disabled

# DB authentication method.
#   - password : static password in DATABASE_URL (local, legacy prod).
#   - iam      : RDS IAM auth — mints a 15-min token per connection via @aws-sdk/rds-signer.
#                Requires DB_SSL=verify-full, AWS_REGION, and the DB user to have rds_iam grant.
#                The ECS startup script (scripts/start.sh) also mints a token for the Prisma
#                migration engine (which reads DATABASE_URL directly). It shells out to
#                `node scripts/rds-token.mjs --database-url` rather than assembling the URL in
#                sh: an RDS auth token contains `/`, `?`, `&` and `=`, so it has to be
#                percent-encoded before it can sit in the password slot of a URL. That URL is
#                scoped to the db:deploy command and NOT exported — see below.
#                In `iam` mode DATABASE_URL must carry no query params (startup error if it does)
#                and buildDatabaseConfig returns discrete host/port/user/database fields with NO
#                connectionString. Mutually exclusive on purpose: `pg` merges them as
#                Object.assign({}, config, parse(connectionString)) and pg-connection-string
#                always emits a `password` key, so passing both silently discards the async
#                signer callback and RDS answers P1010 `PAM authentication failed`.
DB_AUTH=password                              # password | iam  (defaults to password if unset)

# When DB_AUTH=iam, these are used by scripts/start.sh to assemble a token-bearing
# DATABASE_URL for the migration engine:
# DB_HOST=breadsheet-dev-database-1.cna48wy46m01.eu-west-1.rds.amazonaws.com
# DB_PORT=5432
# DB_USER=breadsheet_iam
# DB_NAME=breadsheet

# Supabase project every Bearer token is verified against (authMiddleware). Both required,
# no default — config.ts refuses to start without them; SUPABASE_URL must be http(s)://.
# Dev reads them from SSM; which project that is and how to restore/rotate it:
# infrastructure.md § Hosted Supabase project.
SUPABASE_URL=...
SUPABASE_PUBLISHABLE_DEFAULT_KEY=...

# S3 image storage
AWS_ENDPOINT_URL=http://localhost:4566    # SDK endpoint only — LocalStack locally (docker-compose overrides to
                                          # http://localstack:4566); unset/real endpoint in prod.
S3_BUCKET_NAME=breadsheet-images-local
S3_MODE=localstack                        # localstack | aws  (no default — must be explicit). localstack forces
                                          # path-style addressing, which LocalStack requires (its virtual-hosted
                                          # bucket hostnames don't resolve inside the Docker network).
# Public base URL where stored image KEYS resolve (includes the bucket part).
# Must be reachable from the DEVICE running the app — locally use the same LAN
# host as EXPO_PUBLIC_API_URL. AWS: https://<bucket>.s3.<region>.amazonaws.com
# (or a CDN domain). No default — must be explicit.
ASSET_BASE_URL=http://192.168.x.x:4566/breadsheet-images-local

# Logging
# LOG_LEVEL overrides the default (debug in dev, info in prod, warn in test).
# Useful values: error | warn | info | http | verbose | debug | silly
LOG_LEVEL=debug

# Vision / OCR / structured extraction
VISION_MODE=mock                          # mock | live | llm  (no default — must be explicit)
# For `live` (Google Cloud Vision OCR) locally: run `gcloud auth application-default login` on the
# HOST machine (not inside Docker). docker-compose mounts the resulting ADC file into the container
# at /root/.config/gcloud/application_default_credentials.json automatically.
# In prod (Fargate): keyless via Workload Identity Federation — see the GCP_WORKLOAD_IDENTITY_* vars
# below; both the Vision and Gemini/Vertex clients use it. No credential file is mounted.
# For `llm` (Gemini multimodal — image → ExtractedLabel JSON in one call):

# Image plausibility / abuse gate on uploads (P5-005). Independent of VISION_MODE.
PLAUSIBILITY_MODE=mock                     # mock | gemini  (no default — must be explicit)

# Daily cap on Gemini calls (ADR 0005 L2 — cost blast radius). Required, positive integer,
# no default, whenever VISION_MODE=llm or PLAUSIBILITY_MODE=gemini; unused (and unread) in
# mock modes. Enforced by services/geminiQuota.ts via a Postgres row (GeminiDailyUsage),
# reserved BEFORE the Gemini call — past the cap the call never happens and the endpoint
# answers 503 { code: 'daily_quota_exhausted' }. dev: 100 at launch, raised to 300 once
# thinking-disabled cost was confirmed (ADR 0005 § implementation steps 2 and 8, both done
# 2026-09-09) — 300/day × ~$0.0036/call blended ≈ $32/mo.
GEMINI_DAILY_CALL_CAP=300

# Gemini credentials (shared by VISION_MODE=llm and PLAUSIBILITY_MODE=gemini via
# services/geminiClient.ts). Auth method is chosen by env — the calling code is identical:
#   - Local default: GEMINI_API_KEY (Google AI Studio Developer API).
GEMINI_API_KEY=...                        # required unless GOOGLE_GENAI_USE_VERTEXAI=true
#   - Prod (keyless): Vertex AI via Workload Identity Federation — set the vars below INSTEAD of
#     GEMINI_API_KEY. SA needs roles/aiplatform.user.
# GOOGLE_GENAI_USE_VERTEXAI=true
# GOOGLE_CLOUD_PROJECT=...
# GOOGLE_CLOUD_LOCATION=europe-west1
#
# GCP Workload Identity Federation (Fargate, keyless). When BOTH are set, services/gcpWorkloadIdentity.ts
# builds a google-auth AwsClient that federates the ECS *task role* into GCP and impersonates the SA;
# the Gemini (Vertex) and Cloud Vision clients use it. Unset (local) → default ADC. AWS creds come from
# the ECS container endpoint via the AWS SDK default provider chain (NOT IMDS — IMDS doesn't serve
# task-role creds on Fargate). Set BOTH or neither.
# GCP_WORKLOAD_IDENTITY_AUDIENCE=//iam.googleapis.com/projects/<num>/locations/global/workloadIdentityPools/<pool>/providers/<provider>
# GCP_SERVICE_ACCOUNT_EMAIL=<sa>@<project>.iam.gserviceaccount.com

# Deep link scheme used by GET /auth/callback to bounce users back into the app after email
# verification. exp+breadsheet for Expo Go; breadsheet for a production build.
APP_DEEP_LINK_SCHEME=exp+breadsheet
```

**Frontend (`bread-sheet-app/.env`):**
```
EXPO_PUBLIC_SUPABASE_URL=...
EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY=...

# URL of the server's /auth/callback endpoint. Supabase redirects here after email
# verification; the server bounces the user into the app via the deep link scheme.
EXPO_PUBLIC_AUTH_REDIRECT_URL=http://localhost:3000/auth/callback
```

## Documentation

Architecture and data documentation lives in `docs/architecture/`:

| File | Scope |
|------|-------|
| `overview.md` | System-wide component map, data flow, external services |
| `frontend.md` | Expo/React Native app — routing, auth layers, state management, key patterns |
| `backend.md` | Express API — middleware stack, endpoints, data model, image pipeline, background jobs |
| `infrastructure.md` | Terraform/AWS resources, Docker Compose local dev, push-CD deployment pipeline |
| `fargate-handbuild.md` | Living runbook: build the Fargate stack by hand (learn-by-doing) then import to Terraform, including the EKS→Fargate migration record; tracks per-step status |
| `data.md` | Data inventory, third-party flows, user content rights, GDPR obligations |
| `agent-dev-team.md` | The agentic dev team that works `FEATURES.md` tickets: shared contract, the Claude Code (`/dev-team`) and standalone Mastra (`agent-team/`) harnesses, E2E testing setup |

`agent-team/README.md` is the standalone Mastra harness's own setup/run instructions (`.env`
setup, `npm run dev-team -- <TICKET-ID>`, running in the background + tailing the log,
model/provider swapping) — `agent-dev-team.md` above covers its architecture, not how to run it.

Ad-hoc API testing: open `docs/bruno/` as a collection in [Bruno](https://www.usebruno.com/). Copy `docs/bruno/environments/.env.example` to `docs/bruno/environments/.env` and fill in your Supabase credentials. Run **Auth › Sign in with password** (or **Sign in anonymously**) once — the post-response script stores the JWT in `accessToken` automatically. All other requests use it via their bearer auth.

## ADRs

Architecture decisions are tracked in `docs/architecture-decision-records/`. Current ADRs:
- `0001-auth-provider.md` — Why Supabase Auth was chosen over alternatives
- `0002-rds-database-credentials.md` — RDS auth: SSM password now, keyless IAM auth (Prisma driver adapter + `pg` password callback) deferred as a post-build adaptation
- `0003-always-on-production-cost-architecture.md` — *Accepted, being implemented.* Always-on ingress: the ALB is dropped for API Gateway HTTP API → VPC Link v2 → Cloud Map (keeps Fargate warm; Lambda rejected on cold starts, App Runner on GHCR support). **Both stages run the same ingress** — `dev` is rebuilt onto it first as the rehearsal, then `prod` is stamped from the same Terraform root via a second `.tfvars`, so there are no conditional ingress resources. Step 0's blocking gate is **cleared**: the nested timeout budget (20 s Gemini call / 25 s handler, `services/geminiDeadline.ts` + `middlewares/requestDeadline.ts`) makes API Gateway's non-increasable 30 s ceiling structurally unreachable, so a slow model call is a retryable `503` rather than an opaque `504` with the upload lost. `dev` staying permanent rather than ephemeral is a deliberate departure from the ADR's option S-B
- `0004-agentic-dev-workflow.md` — Why the `FEATURES.md` backlog is worked by an agentic dev team behind one shared contract, implemented by two swappable harnesses (Claude Code, standalone Mastra)
- `0005-cost-blast-radius-and-emergency-stop.md` — *Accepted, Phase 1 and Phase 2 implemented (2026-09-09, same day; Phase 2's app-code piece is on a feature branch pending a `dev` image rebuild).* What actually stops the bill when the API is flooded. HTTP APIs support no API keys, usage plans, per-client throttling, WAF or resource policies (ADR 0003's price for dropping the ALB), and API Gateway bills throttled 429s — so the only native gateway control is stage/route throttling. **The two fears are independent:** ADR 0003 added exactly one per-request AWS cost, bounded by ten lines of HCL; the frightening tail is unbounded Gemini spend from a public upload endpoint, which predates ADR 0003 and which the ALB never protected. **L1 bounds the AWS bill; only L2 bounds the Google one** — Vertex quotas are per-minute, and a 1 rps upload route still permits 86,400 `gemini-3.5-flash` calls/day (~\$311–1,089 at \$1.50/\$9.00 per M; no `thinkingConfig` is set anywhere in `server/src`, and setting it moves the affordable cap by 3.5×). **Sizing rule:** caps and `budget_limit_usd = 45` are chosen together against two bounds — a 2-day *detected* worst case under budget, and a 30-day *undetected* worst case under 2× budget — which is why a **detection layer D** (AWS Cost Anomaly Detection + CloudWatch alarms on API Gateway `Count` and a log-metric-filter `GeminiCalls` + a GCP budget alert, all into `aws_sns_topic.billing_alerts`) is in scope: it is what lets the caps be loose enough to develop against. **Phase 1 scope:** L-1 (`requireRegistered` on `POST /api/products/upload-image` — one line; guests are already turned away client-side and an anonymous upload can never become a product), L1 (stage throttle **5 rps / burst 25** — burst sized for the Maestro CI job, which runs against `dev` on every PR — plus an explicit upload route at 1 rps that exists only to be throttled), L2 (Postgres-backed daily Gemini counter, `GEMINI_DAILY_CALL_CAP` env var with no default, **300/day** on `dev` — started at the 100/day interim value, raised once thinking-disabled cost was measured; reserve-before-call, failures count, fail closed; `503 daily_quota_exhausted`), D, L5 and L4 (GCP billing detach at \$40) — about a day and a half, taking the sustained-attack worst case from ≥\$47,733/mo to **\$37.34/mo detected, \$84.18/mo undetected**, baseline included. **L5** solves what was an accepted residual: S3 image egress (`s3.tf:29`, `Principal: "*"`, unbounded at \$0.09/GB) goes behind a CloudFront distribution with OAC on a **flat-rate Free plan** — \$0/mo, 1M req + 100 GB, **no overage charges ever** (over the allowance AWS degrades delivery, it does not bill); a WAF web ACL is mandatory for the plan; the hosted zone is deliberately *not* attached (DNS overage can move an attached zone back to pay-as-you-go). Plain pay-as-you-go CloudFront is *not* a control (1.8% cheaper under attack — its requests cost 3× an S3 GET). **Phase 2, decided and sequenced after Phase 1:** a second Free-plan distribution in front of the API (quota is 3 Free plans per account, 1 apex domain per plan — the "two plans" question is closed) for **per-IP rate limiting** (the control the HTTP API lost, restored at the edge for \$0 and exempt from the allowance) and WAF geo-restriction at country level `DE` (never `DE-BW`: German mobile carriers egress centrally and subdivision lookups would lock out the real team), with `disable_execute_api_endpoint`, a header-insertion shared secret, a `us-east-1` cert and a CI allow path. On a flat-rate plan geo-restriction *is* a cost control because blocked requests never become API Gateway calls; on pay-as-you-go it was not (\$1.20/M vs \$1.00/M). The panic Lambda (L3) stays documented, not built
- `0006-product-model-split.md` — *Accepted — implemented (TICKET-P6-009).* `Product` becomes the slim, server-identified thing that gets rated (`kind PACKAGED | CUSTOM`, keyed everywhere by `Product.id`). The GTIN, nutrition, ingredients, allergens (P6-001) and OFF-sync state (P6-005) move to a 1:1 `PackagedProduct`, and a GTIN is resolved only via `GET /api/products/gtin/:gtin`. Custom products (P6-007: cocktails, dishes) have no `PackagedProduct`, so they **can't** hold nutrition or allergen data, and the product screen renders neither section for them. Supersedes P6-007's synthetic-`x-`-id-in-`barcode` decision. *Amended the same day:* custom products are **public**, with the same peer-review/edit lifecycle as packaged ones, and duplicates are handled by search-before-create plus a unique normalised `nameKey`. So there is no owner column and no private-visibility rule; every product read still goes through one `productVisibility` helper (today: `REJECTED` is invisible). Chosen over one wide table (label columns writable on a cocktail, a `barcode` column holding non-barcodes) and over two independent models (polymorphic rating FKs, review/edit/search built twice)

## Agentic Dev Team

`FEATURES.md` tickets are implemented by a small team of coding agents (frontend / backend /
reviewer roles) rather than by hand. Trigger a ticket with `/dev-team <TICKET-ID>` in a Claude
Code session, or `npm run dev-team -- <TICKET-ID>` from `agent-team/` for the standalone
Mastra-based harness — both implement the same contract (git-worktree isolation, a
`docs/<TICKET-ID>-findings.md` doc, a PR against `main`) and the same guardrails. Model/provider
choice (Claude, and structurally GPT/DeepSeek) is a single env-var switch on the Mastra harness.
See `agent-team/README.md` for the Mastra harness's setup/running instructions and
`docs/architecture/agent-dev-team.md` for the full contract and architecture.

## Mandatory Post-Implementation Steps

These steps are **required** after every implementation or code change, without exception:

### 1. Tests
- After implementing or modifying any feature, add or update tests to cover the new behaviour.
- Backend: integration tests live in `server/src/__tests__/`. Run `npm test` in `server/` to verify the full suite passes before considering work done.
- Frontend: component and hook tests live alongside their source files. Run `npm test` in `bread-sheet-app/` to verify.
- Never leave a test suite in a failing state. If pre-existing tests break due to your change, fix them — do not skip or comment them out.

### 2. Documentation
After any implementation, update all affected documentation files before finishing:
- **`CLAUDE.md`** (this file) — update if the architecture, middleware stack, data model, commands, or environment variables change.
- **`README.md`** — update if setup steps, running instructions, or project structure change.
- **`docs/architecture/`** — update the relevant file (`overview.md`, `frontend.md`, `backend.md`, `infrastructure.md`, or `data.md`) if the implementation changes anything in that file's scope.
- **`docs/architecture-decision-records/`** — add a new ADR if the implementation introduces a significant architectural choice (new library, infrastructure pattern, auth approach, etc.).
- **`docs/bruno/`** — add or update `.bru` request files for any new or changed endpoints; update `script:post-response` blocks if response shapes change.
- Any inline code comments or JSDoc on public interfaces that are now outdated.

The documentation must reflect the code as shipped, not the code as it was before your change.
