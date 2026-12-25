# Frontend Architecture

React Native / Expo mobile app using **Expo Router** for file-based navigation and **Supabase** for authentication.

---

## Directory Structure

```
bread-sheet-app/
├── app/                         # Expo Router file-based routes (screens only — no business logic)
│   ├── (auth)/                  # Unauthenticated route group (login, signup, post-signup flows)
│   ├── (tabs)/                  # Primary authenticated tab navigation
│   ├── (app)/                   # Authenticated screens without the tab bar (product detail, add/edit product, review screens)
│   └── (account)/               # Account management screens (change email/password, upgrade, verify)
├── features/                    # Business logic grouped by domain
│   ├── auth/                    # Auth actions and validation (no UI)
│   ├── products/                # Product submission flow — API helpers, OCR, image processing, types (no UI)
│   └── ratings/                 # Rating wire types shared by the Home tab, product screen and offline caches
├── hooks/                       # React context and custom hooks
├── lib/                         # Third-party client singletons + small utilities (Supabase, API, pending-return-to)
│   └── offline/                 # On-disk cache: versioned store, typed caches, rating outbox
├── components/                  # Shared UI components and design primitives
│   └── ui/                      # Platform-bridging components (icons, etc.)
└── constants/                   # Design tokens (colours, theme, vertical spacing)
```

---

## Routing

Expo Router maps the file system to routes. Route groups (folders wrapped in parentheses) are invisible in the URL — they exist only to apply a shared layout.

| Group | Auth required | Layout |
|-------|--------------|--------|
| `(auth)/` | No | Stack navigator, no header |
| `(tabs)/` | Yes | Bottom tab bar |
| `(app)/` | Yes | Stack navigator, no tab bar |
| `(account)/` | Yes | Stack navigator, no tab bar |

New authenticated route groups must be added to the `AUTHENTICATED_GROUPS` constant in `app/_layout.tsx` or the navigation guard will redirect them back to `/(tabs)`.

---

## Auth Architecture

### Layer diagram

```
lib/supabase.ts                  ← Supabase client (singleton)
       ↓
features/auth/                   ← All auth actions + validation helpers
       ↓
hooks/use-session.tsx            ← Session state + real-time subscription
       ↓
app/_layout.tsx                  ← Navigation guard (redirects based on session)
       ↓
app/(auth)/ + app/(account)/     ← Screens — call features/auth, handle UI only
```

### 1. Supabase Client — `lib/supabase.ts`

Single `supabase` client created from env vars at startup:

```
EXPO_PUBLIC_SUPABASE_URL
EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY
```

Throws at startup if either var is missing. Only `features/auth/` and `hooks/use-session.tsx` import the client directly — screens never reach for it.

**Session persistence (TICKET-P8-001).** The client is constructed with an explicit `storage: AsyncStorage` adapter. `persistSession` defaults to `true`, but auth-js resolves storage in the order explicit `storage` → `globalThis.localStorage` → in-memory fallback; React Native has no `localStorage`, so without the adapter the session died with the process. Two user-visible consequences of fixing this: registered users are no longer bounced to the login screen after a cold start, and anonymous users keep the same user id across restarts instead of being handed a new one that orphans their previous ratings. `autoRefreshToken` is driven off `AppState` — paused while backgrounded, resumed (and refreshed if expired) on the next foreground.

### 2. Auth Feature — `features/auth/`

All Supabase auth calls and shared validation live here. Screens import named functions instead of calling Supabase directly. This keeps route files free of SDK details.

Responsibilities:
- Wrapping every Supabase auth operation (sign in, sign up, guest sign-in, account upgrade, sign out)
- Shared input validation (email format, password rules)

### 3. Session Context — `hooks/use-session.tsx`

`SessionProvider` wraps the app and exposes `{ session, isLoading, isAnonymous }` via React context.

| Field | Type | Description |
|-------|------|-------------|
| `session` | `Session \| null` | Full Supabase session (includes `session.user`) |
| `isLoading` | `boolean` | `true` until the initial session restore completes |
| `isAnonymous` | `boolean` | `true` when the signed-in user is a guest (no email) |

On mount it:
1. Calls `supabase.auth.getSession()` to restore any persisted session (handles app re-opens)
2. Subscribes to `supabase.auth.onAuthStateChange()` to react to all future auth events

`isLoading` stays `true` until the initial `getSession()` resolves, preventing premature redirects.

### 4. Navigation Guard — `app/_layout.tsx`

`RootLayoutNav` runs a `useEffect` whenever `session`, `isLoading`, or `segments` changes:

```
isLoading = true                      → render null (splash state)
session + not in authenticated group  → router.replace('/(tabs)')
no session                            → router.replace('/(auth)/login')
```

Post-signup deep-link return: before any auth call that triggers email verification, the calling screen persists the intended destination to disk under `pendingReturnTo` (`lib/pending-return-to.ts`, backed by `expo-file-system/legacy` — not AsyncStorage). On `SIGNED_IN`, the guard reads and clears this key and navigates there instead of `/(tabs)`.

---

## Auth Flows

### Guest

```
features/auth → signInAsGuest()
  → onAuthStateChange fires (SIGNED_IN, is_anonymous = true)
  → guard redirects to /(tabs)
```

### Email / Password Sign In

```
features/auth → signIn(email, password)
  → onAuthStateChange fires
  → guard redirects to /(tabs)
```

### Sign Up

```
features/auth → signUp(email, password)
  → persist pendingReturnTo via lib/pending-return-to (if returnTo param is set)
  → email verification required before session is active
  → screen navigates to post-signup confirmation screen in (auth)/
  → user clicks magic link → app cold-launches
  → onAuthStateChange fires (SIGNED_IN)
  → guard reads pendingReturnTo, clears it, navigates there (or /(tabs) if absent)
```

### Upgrade (guest → registered)

Anonymous users can link an email and password from the Profile tab. The Supabase user ID stays the same — all ratings, submissions, and group memberships are preserved.

```
features/auth → upgradeAccount(email, password)
  → verification email sent
  → on verification: isAnonymous becomes false, profile screen updates
```

### Sign Out

```
features/auth → signOut()
  → supabase clears the persisted session from AsyncStorage
  → clearAllCaches() wipes every user-namespaced offline document (P8-001)
  → onAuthStateChange fires, session becomes null
  → guard redirects to /(auth)/login
```

The cache wipe is part of `signOut()` itself, not of the calling screen: the persisted session and the on-disk caches must go together, or the next account to sign in on the device inherits the previous one's ratings, recents and pending outbox.

It runs only once the session has really ended (P9-016). Supabase keeps the session when its request fails (offline, 5xx), so wiping regardless left the user signed in with their unsent ratings destroyed. On an error `signOut()` checks which session is left: still signed in, or impossible to tell, keeps the data and returns copy that says so.

---

## State Management

React Context is used for lightweight global state. All context providers are composed in `app/_layout.tsx`:

| Provider | Hook | State |
|----------|------|-------|
| `SessionProvider` | `useSession()` | Auth session, loading state, anonymous flag |
| `OutboxProvider` | `useOutbox()` | Queued offline ratings, permanent-failure notices, flush trigger, a `ratingsVersion` counter bumped once per flush that synced or dropped something |
| `RecentProductsProvider` | `useRecentProducts()` | Recently viewed products, mirrored to disk per user |

Server data is read through the offline cache described below (`hooks/use-cached-resource.ts`) rather than fetched directly in each screen. Pull-to-refresh remains the manual re-fetch mechanism, and additionally drains the rating outbox **before** refreshing, not concurrently with it (see "Keeping the ratings list in sync with the outbox" below) — refresh still runs even if the flush itself rejects outright.

---

## Profile & Account Management

The **Profile tab** adapts to the user's account state:

**Guest users** see:
- Avatar with "?" and "Guest account" label
- "Create Account" row → upgrade flow in `(account)/`
- Sign Out (warns about data loss for anonymous accounts)

**Registered users** see:
- Avatar with email initial and email address
- "Change Email" and "Change Password" rows → `(account)/`
- Sign Out

On web, confirmation dialogs use `window.confirm` (Alert.alert buttons are unsupported). On native, `Alert.alert` is used.

---

## Icons

`components/ui/` contains a platform-bridging icon component that maps SF Symbols (iOS) to Material Icons (Android/web). New icons require a mapping entry in that component.

---

## Theme

`useColorScheme` detects system light/dark preference. Colour tokens are in `constants/`. The root layout wraps the app in React Navigation's `ThemeProvider`.

---

## Key Patterns

- **Route files are UI-only.** Business logic belongs in `features/` modules. Screens import from feature modules, handle loading/error state, and navigate — nothing more.
- **Supabase is the single source of truth** for auth state — never manage session tokens manually in app code.
- **`isAnonymous`** from `useSession()` is the canonical way to branch UI between guest and registered users — do not inspect `session.user` directly in screens.
- **Email validation** is centralised in `features/auth/` — do not duplicate in screens.
- **HTTP errors must go through `formatApiError`.** `lib/api.ts` throws an `ApiError` (carrying `status` and `body`); `lib/format-error.ts` exposes `formatApiError(err, fallback?)` which maps the error to safe, user-facing copy. Screens that surface caught errors **must not** display `err.message` directly — that is the path that previously leaked Prisma constraint dumps into the iOS UI. The helper produces stable copy per status class (401, 403, 404, 409, 415, 422, 429, 5xx) and for 5xx always returns the caller-supplied `fallback` so internal server text never reaches the screen.
- **Developer logging goes through `lib/log.ts`, not raw `console`.** `log.debug`/`log.info` are developer traces gated on `__DEV__` — they are stripped from release builds, so verbose diagnostics (e.g. the raw on-device OCR text) never reach production device logs. `log.warn`/`log.error` emit in all builds for real failures. This is the developer-facing channel and is strictly separate from user-facing copy (`formatApiError`); logs are never shown to users. Prefix each message with a `[tag]` (`[extract]`, `[image]`, `[add-product]`) for grep-ability in the Metro/device console.
- **Native-optional modules** used by the product-submission flow (`@react-native-ml-kit/text-recognition`, `expo-image-picker`, `expo-image-manipulator`, `expo-file-system` and `expo-file-system/legacy`) are loaded via guarded `require()` inside `features/products/`. This keeps jest-expo tests free of native shims and lets the UI gracefully fall back to manual entry if the runtime bundle doesn't ship the module. Multipart image uploads (`api.ts`) wrap the local URI in an `expo-file-system` `File` (a `Blob`), **not** the legacy React Native `{ uri, name, type }` part — Expo SDK 54+'s WinterCG `fetch` rejects the latter with "Unsupported FormDataPart implementation".
- **Colocated `*.test.tsx` files** under `app/` are excluded from the Metro bundle by `metro.config.js` (`resolver.blockList`). Without this, Expo Router's `require.context` would register them as routes and try to bundle `@testing-library/react-native` for the native runtime, which fails because it imports Node's `console`. Jest doesn't go through Metro, so tests still run via `npm test`.
- **Test harness (Expo SDK 58: RN 0.88, React 19.3, Jest 30).** React Native Testing Library 14 runs on `test-renderer` and is async throughout — `await render(...)`, `await renderHook(...)`, `await fireEvent.press(...)`, `await act(...)`. Awaiting flushes every settled promise, so a test that wants to observe a transient state (a loading flag, an in-flight spinner) must hold the underlying promise open itself (see `use-cached-resource.test.tsx`, `add-product.test.tsx`); a `fireEvent` whose handler awaits such a held promise is started un-awaited and awaited after release. Test-renderer also enforces "text strings must be rendered within `<Text>`", so a mock component may not return bare string children. gesture-handler 3's `GestureDetector` throws outside a `GestureHandlerRootView`, which the app provides in `app/_layout.tsx` and the product-screen tests pass as the render `wrapper`. `jest.setup.js` works around a reanimated 4.7 regression (`setCSSEventHandler` called unguarded at import time against the JS module Jest uses); remove it once upstream fixes it.
- **Dependency versions follow the installed `expo` package.** Every Expo and native package must satisfy `node_modules/expo/bundledNativeModules.json` (that is why `expo-web-browser` is `~58.1.0` while the rest are `~58.0.x`). The Expo tooling in the lockfile (`@expo/cli`, `@expo/metro-config`) is held at the releases that belong to that `expo` version: a plain `npm update` pulls newer ones that add a second Metro (0.88 beside React Native's 0.87).
- **Security `overrides` in `package.json`** patch build and test tooling whose parents have no fixed release. All of them cross a major the parent doesn't declare, so re-check them when jest, jsdom or Expo moves, and drop each one its parent no longer needs:
  - `glob` 14 for `@jest/reporters`, `jest-config`, `jest-runtime` and `test-exclude` 7 (also `minimatch` 11). Check with `npx jest --coverage`.
  - `minimatch` 11 for `@expo/fingerprint`. Check that the fingerprint hash is unchanged.
  - `parse5` 8 (ESM only) for `jsdom` and `@types/jsdom`, which only `jest-environment-jsdom` uses. Check with a jsdom-environment test.

---

## Product Submission (TICKET-P5-002)

The multi-step Add Product flow is rooted at `app/(app)/add-product.tsx` with all business logic under `features/products/`:

| File | Responsibility |
|------|---------------|
| `constants.ts` | `MIN_OCR_LENGTH`, image size caps, JPEG quality targets — must match the backend contract defined in P5-003 |
| `barcode.ts` | P6-006 manual-entry validation: `BARCODE_RE` (mirrors the server), `validateBarcode` (typed `reason`: `empty` / `non-digit` / `too-short` / `too-long`), `sanitizeBarcodeInput` (digits-only, for seeding from a scan), `stripBarcodeSeparators` (typing normalisation) |
| `types.ts` | `ProductSubmission` (now `gtin`, not `barcode`), `ExtractedLabel`, `ProductDetail` (TICKET-P6-009: `id`, `kind`, `packaged: PackagedDetails \| null` — no top-level nutrition), `PendingEdit` (`productId`, not `barcode`) — shared wire types |
| `api.ts` | `lookupProductByGtin(gtin)`, `getProduct(id)` (TICKET-P6-009), `submitProduct` (returns `{ id, gtin, status }`), `uploadProductImage`, `extractLabelFromText`, `extractLabelFromImage`, `approveProduct`, `rejectProduct`, plus the P5-006 edit calls: `correctProduct`, `proposeProductEdit`, `getPendingEdit`, `voteOnProductEdit`, `retractProductEditVote`, `dismissProductEdit` — all keyed by `Product.id` since P6-009 |
| `edit-form.ts` | P5-006 edit-form logic: `productToFormValues` (pre-population), `buildEditChanges` (changed-fields diff for the proposal payload), `buildCorrectionPayload` (full PATCH payload), `formHasChanges` / `validateFormValues`, `FIELD_LABELS` (shared with the diff screen) |
| `ocr.ts` | `recogniseLabelText` — thin wrapper over `@react-native-ml-kit/text-recognition`, returns `{rawText, unavailable}` |
| `image-picker.ts` | `captureImage` — camera or library, returns the raw URI |
| `image-processing.ts` | `processCaptureForUpload` — runs `expo-image-manipulator` to resize/recompress, enforces the 2 MB client cap (`MAX_IMAGE_BYTES`) via `ImageTooLargeError`. Emits one dev-only `log.debug('[image]')` line per capture (kind, whether the resize ran or the module was unavailable, longest-edge cap, quality, processed size) |
| `extract.ts` | `extractFromLabelImage` — orchestrates OCR-then-backend: text path when OCR text ≥ `MIN_OCR_LENGTH`, image fallback otherwise, never throws. Emits one dev-only `log.debug('[extract]')` line per attempt (OCR availability, text length, chosen path, plus the raw OCR text — dev-only so it never ships to prod logs) |

### Capture feedback

`processCaptureForUpload` (the resize + recompress) runs synchronously-awaited inside the screen's `handleCapture`. Because it can take a noticeable beat on Android, the screen tracks a `processingSlot` (`'product' | 'label' | null`) and renders an in-slot indicator — an `ActivityIndicator` plus a "Processing photo…" label (testID `${slot}-photo-slot-processing`) — in place of the empty placeholder while the resize is in flight. The slot's Camera/Library buttons are disabled for the duration. Only the active slot shows the indicator; the other is unaffected. The indicator is indeterminate (a spinner, not a progress bar) because `expo-image-manipulator` does not surface resize progress.

### Reviewer flow

`app/(app)/review-product/[id].tsx` (param renamed from `barcode` in TICKET-P6-009) is the reviewer screen for peer approval. It's surfaced from the product detail screen via a "Needs review" banner that is shown when:
- the product response carries `unverified: true`
- the caller is not the submitter (`submittedByUserId !== session.user.id`)

**Anonymous viewers see the banner too (P5-007), but as a plain note.** Since P5-007 the backend no longer hides `PENDING_REVIEW` products from anonymous callers, so a guest who scans a barcode a neighbour just submitted lands on the product rather than a "not found" dead end. They read the identical title and explanation ("Needs review" / "This product was added by a user — does it look correct?") plus a third line, **"Log in to review this product."**, and the banner renders as a `View`, not a `TouchableOpacity` — no tap, no navigation to the reviewer screen. It is deliberately not a link into signup; the P5-001 `returnTo` pattern is available if that changes. The submitter check still passes for guests because the anonymous copy of the response omits `submittedByUserId` entirely.

None of this is the security boundary: `POST`/`DELETE /api/products/:productId/verify` keep `requireRegistered` and answer an anonymous token with `403`. The reviewer screen also keeps its own `!session || isAnonymous` guard for deep links.

The reviewer screen renders every submitted field — including `null` values, shown as "Not provided" — so the reviewer can judge completeness. "Looks correct" calls `POST /api/products/:productId/verify`; "Something looks wrong" calls `DELETE /api/products/:productId/verify` (reused as the "no" vote channel). The barcode chip shown at the top reads `product.packaged.gtin` and is omitted entirely for a `CUSTOM` product (`packaged: null` — not built until P6-007, but the branch is in place).

---

## Manual Barcode Entry (TICKET-P6-006)

Before P6-006 the only navigation into `app/(app)/add-product.tsx` was the 404 branch of a barcode the
camera had **already read successfully**. A damaged label, an unsupported symbology, bad lighting or a
device with no camera left the user with no way in at all.

`components/manual-barcode-sheet.tsx` is the fix: a modal numeric-entry sheet that navigates to
`/(app)/product/gtin/<code>` (TICKET-P6-009: the GTIN resolver, see below) — deliberately the *same*
destination a scan produces, so every downstream state (found, `PENDING_REVIEW`, the 404 "Add this
product" screen, the P5-001 anonymous sign-up gate) is reached identically and nothing new was added to
the backend.

Three entry points, all rendering the same component:

| Where | Trigger | Notes |
|---|---|---|
| Scan tab (`app/(tabs)/scan.tsx`) | "Enter code manually" below the viewfinder | Rendered in **every** permission state — undetermined, denied, granted. Requiring the camera to reach the camera-free path would defeat the ticket. |
| Home tab (`app/(tabs)/index.tsx`) | "＋" in the header | Adding without going through the camera tab at all. Since TICKET-P6-007, "＋" opens `components/add-choice-sheet.tsx` first — "Scan or enter a barcode" (this sheet) vs. "Something with no barcode" (`/(app)/add-custom-product`, below). |
| GTIN resolver (`app/(app)/product/gtin/[gtin].tsx`) | Automatic, on a `400` from `GET /api/products/gtin/:gtin` | Opens pre-filled with the salvageable digits and submits via `router.replace`, so the corrected code takes the place of the broken resolver screen instead of stacking behind it. |

**Validation is client-side and mirrors the server** (`BARCODE_RE` ≡ `productController.ts`'s
`^\d{8,13}$`). The reasons are typed and the copy is distinguishable — "too short, this has 7" is a
different mistake from "digits only, remove any letters", and a single "invalid barcode" tells the user
which of them they made: neither. Separators (space, dash, slash, dot) are stripped as the user types
because that is how codes are *written*; letters are deliberately **kept**, since silently deleting the
`X` out of a misread `4006381X33931` looks like acceptance and then fails somewhere further away.

The sheet's field state is seeded at mount (`key={initialValue}`, mounted only while open) rather than
re-synced by an effect — a pre-filled bad scan is per-opening state.

**Scanner symbologies** were widened in the same change: `ean13`, `ean8`, `upc_a`, `upc_e` plus
`code128` (much non-grocery stock) and `itf14` (case packs). A code that now reads but fails
`^\d{8,13}$` opens the sheet pre-filled with its digits instead of dead-ending; scanning is suspended
while the sheet is open.

**Re-scan suppression.** A code the screen has already acted on is remembered (`spentScan`) together
with the time it was last seen, and is ignored for as long as it keeps being seen — `RESCAN_GAP_MS`
(1.5 s) since the *last sighting*, not since the navigation. The camera re-reports a visible code every
frame, so each suppressed sighting pushes the window out and a label parked in front of the lens never
re-fires; take the camera off it for longer than the gap and the next read counts as a deliberate
re-scan. Returning to the tab and closing the manual sheet both count as sightings, because both hand
the camera back the very label that left it. Without this, coming back from the product screen
re-opened the product on the first frame and the scan tab could not be left at all — which is what made
"back" from the rating success card look like it returned to the rating screen. The guard is checked
*before* the 2 s burst lock (a swallowed sighting must still refresh the window, or the lock's own
silence would re-arm the code), and it applies only to the camera: the `__DEV__` injection seam passes
`deliberate` and is never suppressed. A *different* code is never delayed.

**Camera permission recovery (TICKET-P9-013).** `useCameraPermissions()` returns a 3-tuple —
`[permission, requestPermission, recheckPermission]` — and the third element only *reads* the OS's
current status, with no prompt; the hook fetches it once on mount and never again on its own. The
denied-permission branch checks `permission.canAskAgain` (`undefined` treated as `true`): while true,
"Allow Camera" still calls `requestPermission()`; once Android has stopped offering its own dialog
(`canAskAgain === false`), the copy changes to "Camera access is turned off. You can allow it in your
phone's settings." and the button calls `Linking.openSettings()` instead — calling
`requestPermission()` again at that point just silently re-resolves to the same denied status with no
dialog, which is what made "Allow Camera" look like a dead button before this fix.
`recheckPermission()` is called from two places: the existing `useFocusEffect` (a grant made from
Settings is noticed the moment the user comes back to this tab via normal navigation), and a new
`AppState.addEventListener('change', ...)` listener, scoped to only fire while this tab is genuinely
focused (an `isFocusedRef` the focus effect itself sets/clears). The second mechanism exists because
returning from the Settings app is an `AppState` foreground transition, **not** a navigation-focus
event — if this tab was already the focused one when the user backgrounded the app to grant the
permission, no blur/focus ever happens (React Navigation never knew the app left), so the focus-only
recheck alone would miss it. Neither mechanism can itself open a permission prompt or feed the camera
a frame — both only ever call the status-read `recheckPermission`.

**Torch / manual-entry layout (TICKET-P9-013).** The torch button and the manual-entry dock used to
be two independently `position: 'absolute'`-ed views, each pinned by a hand-picked `bottom` offset
sized against a guess at the other view's height — correct only as long as neither view's real height
(which grows with font scale, and the dock's with how many buttons it holds) exceeded the gap the two
guesses happened to leave. They now share one flow-laid-out `bottomControls` container (ordinary View
stacking, `gap: 8`, the *container* positioned absolutely at the bottom of the screen, not its
children), so Yoga — not a guessed offset — keeps them apart, at any font scale or screen size.

---

## The GTIN Resolver (`app/(app)/product/gtin/[gtin].tsx`, TICKET-P6-009)

`Product.id` — not a GTIN — is the only key the rest of the app understands (routes, the offline caches, the outbox, `POST /api/ratings`), but a scan, a typed code, or a deep link only ever produces a GTIN. Every code-shaped entry point routes through this resolver first; its only successful outcome is `router.replace`-ing into `/(app)/product/<id>` once it has one.

```
mount
  ├─ gtin → id in the products cache's index (sync, then disk)?
  │    yes → router.replace('/(app)/product/<id>')   — no network call at all
  │    no  ↓
  └─ lookupProductByGtin(gtin)
       ├─ success → write to the id-keyed cache (populates the gtin index) → replace
       ├─ 400     → "that code doesn't look right" + manual-entry sheet, pre-filled (P6-006)
       ├─ 404     → "product not found" + add-product / sign-up CTA (P5-001)
       ├─ NetworkError → "you're offline" + retry — never the add CTA (P8-002)
       └─ other   → generic error + retry
```

The cache-index check is what makes an **offline scan of a previously viewed product still paint**: the `products` document (see *Offline & Performance*) carries a `gtin → id` reverse index alongside the id-keyed map, so a known GTIN resolves without ever reaching the network.

These five states — and their `testID`s (`product-invalid-barcode`, `product-not-found`, `product-offline`, `product-error`) — are exactly the ones the product screen rendered when it was still keyed by `barcode`; they moved here verbatim (JSX included) when the screen was re-keyed, so the Maestro flows' landing assertions keep matching without modification. `app/(app)/product/[id].tsx` never renders any of them.

**Title and error copy (TICKET-P9-014).** `_layout.tsx` registers this route with a static `"Looking up…"` title. The screen itself renders a `<Stack.Screen options={{ title }} />` (react-navigation reads it dynamically, like `navigation.setOptions`) that swaps that back to the plain `"Product"` title — the same one `product/[id].tsx` uses — the moment it lands on any non-`resolving` state; otherwise a failed or not-found lookup sits under a title that still promises progress. The generic `error` branch passes a screen-specific fallback — *"The product database isn't answering right now. Please try again in a moment."* — to `formatApiError`, which only shows it for a 5xx (the backend's `GET /api/products/gtin/:gtin` answers `503 { code: 'upstream_unavailable' }` on a retry-exhausted Open Food Facts failure, see `docs/architecture/backend.md#open-food-facts-lookup-reliability-get-apiproductsgtingtin-ticket-p9-014`); the raw server message is never shown, per `lib/format-error.ts`'s existing 5xx rule.

---

## Product Detail & Rating (`app/(app)/product/[id].tsx`)

The product itself is read through `useCachedResource` (see *Offline & Performance* below): painted from the on-disk cache first, then revalidated with `GET /api/products/:id` in the background. By the time this screen mounts, the GTIN resolver above has already ruled out a bad code or an unknown GTIN — this screen's own terminal states are narrower:

| Outcome | State |
|---------|-------|
| `ApiError` 404 and nothing cached | Plain "Product not found" + "Back to Home" — **no** add-product CTA (an id has no GTIN to add) |
| `NetworkError` and nothing cached | "You're offline" + retry (P8-002) — rare here; the resolver is the usual way to get an id, and it only ever hands one out once the product is cached |
| Any other `ApiError` | Generic "Could not load this product" error, never the raw server message |
| Anything cached | The product renders; an offline strip appears if revalidation failed |

**"My rating" comes from the cached ratings list, not a second request.** `hooks/use-my-rating.ts` reads the cached `/api/users/me/ratings` payload and looks the product up in it **by id**. Only when this device has never cached that list (fresh install, or a deep link straight into a product) does it fetch the list once — still one request, and it primes the Home tab at the same time; that fetch reconciles against the outbox the same way the Home tab's own does (see "Keeping the ratings list in sync with the outbox" below), and the hook resyncs — no network call — whenever `useOutbox()`'s `ratingsVersion` changes while it stays mounted. The old per-product `GET /api/ratings/me/:barcode` call is deleted server-side; it was already unused by the app.

When a rating is found, the slider and comment field are pre-populated, the section title flips from "How does it taste?" to "Your rating", and the submit button reads "Update Rating". This applies to anonymous users too (P8-003) — their ratings are stored server-side under their anonymous user id, which now survives a restart.

**No accidental 5.0 (TICKET-P9-015).** The taste state is `number | null`, never defaulted to a midpoint — a product nobody on this device has rated must never render as if it already has a score of 5. The slider (`components/taste-slider.tsx`) shows the unset state as a grey `"–/10"` badge with no filled track at all (the fill and thumb are `opacity: 0`, not just dim, so there is genuinely nothing to misread as a chosen value), and the Submit button is disabled and reads `"Choose a score first"` (`rating-score-hint`) until a value exists; a separate line above it used to push the button off the screen. A pre-fill that arrives late fills only what the user has not touched yet. Dragging, tapping the track, or the `taste-step-minus`/`taste-step-plus` buttons set a value; the stepper buttons specifically jump straight to `5.0` from the unset state (rather than stepping by 0.5 from an invisible starting point) so − / + still behave predictably on first touch. **`0.0` is a valid, chosen score** — every check in this flow (including the stepper's disabled state and the Submit gate) tests `=== null`, never truthiness, so a rating of zero is indistinguishable from any other chosen value once set. Accessibility: the slider is one `accessibilityRole="adjustable"` element with `accessibilityValue={{ min: 0, max: 10, now, text }}` (`text` is `"Not chosen"` while unset, `"<n> out of 10"` once set) and `accessibilityActions` wired to the same increment/decrement step logic, so a screen reader announces the unset state explicitly rather than a sighted user's assumption that a mid-track thumb means "5". Offline submission is unaffected — the Submit gate is purely "has a score been chosen", independent of network state. The hero photo is also smaller here (140 px tall, was 260) and uses `contentFit="contain"` instead of `"cover"` so the whole pack is visible rather than cropped, at the cost of some letterboxing (masked by a tinted `heroImageWrap` background) — on a 1080×2400 @420dpi device at the default font scale this is usually enough for name, score and Submit to fit without scrolling; on a product that also has a description and an "already rated" subtitle, it can still need a scroll, which the ticket explicitly accepts ("or as near as possible") rather than adding a floating/sticky submit bar that would change the screen's natural reading order.

**Score colour, readable on white (TICKET-P9-015).** `lib/score-color.ts` exports two functions from one source of truth: `scoreFillColor(score)` is the original decorative amber→green gradient, unchanged, used only for the slider's track fill and thumb (the ticket explicitly allows the fill to keep its existing colours). `scoreTextColor(score, theme, size)` is the function used everywhere a score is rendered as **text** — this screen's badge and the Home tab's `ScoreBadge` both call it — and is derived from the same gradient by converting to HSL and searching for the nearest lightness that clears a WCAG contrast ratio against the real screen background (`#fff` light / `#151718` dark, matching `constants/theme.ts`): 4.5:1 for small text, 3:1 for the large badge. This is checked numerically, not by eye, in `lib/score-color.test.ts` for every 0.5-step score from 0 to 10, both themes and both sizes.

Submission always calls `POST /api/ratings` with `{ productId, taste, comment? }`, which the backend upserts on `(userId, productId)` — there is no separate `PUT` endpoint. The screen does not differentiate between the create (`201`) and update (`200`) status codes; the wording switch is driven off whether a rating was found before submitting. A `NetworkError` on submit queues the rating in the outbox and reports success ("Saved on this device") rather than an error.

**The success card is a state of this screen, not a route, and its exit has to be an explicit destination.** It offers **Done** → `router.dismissTo('/(tabs)')`, which pops the root stack back to the tab navigator and lands on Home where the new rating is already listed, plus **Back to product**, which just clears the state and returns the form. `router.back()` was wrong for both: the product screen sits on the root stack above the tabs, so back returns the user wherever they entered from — after a scan that is the camera, still pointed at the barcode they just rated (now via the GTIN resolver), which scanned it again and put them straight back on the rating form. (The scanner's re-scan suppression, above, closes the other half of that loop, including for the header back button.) Leaving the screen also retires the card via the focus-effect cleanup, so a later visit to the same product opens the form rather than a stale "Rating Submitted!".

For registered users on `VERIFIED` products the screen additionally calls `GET /api/products/:id/edits/pending` (failures degrade to "no pending edit") to drive the P5-006 edit entry point and review banner, described below.

**Nutrition / barcode chip and `CUSTOM` products.** The barcode chip reads `product.packaged?.gtin` and is omitted entirely when `packaged` is `null` — not even "no barcode" copy, matching ADR 0006's rule that a `CUSTOM` product makes no statement about data it cannot have. This screen never renders a nutrition or allergen section for *any* product, so a `CUSTOM` product (TICKET-P6-007: cocktails, dishes, loose-leaf tea — see *Custom Products* below) needs no further branching here beyond the chip. The "Needs review" banner, reviewer screen and edit affordances behave identically for both kinds.

**`focusRating` — landing on this screen ready to rate.** Creating a custom product hands off here with `?focusRating=1` (consumed once, same pattern as the scan-injection and `focusSearch` seams: a ref tracks the last-consumed value, `router.setParams({ focusRating: undefined })` clears it). The decision to auto-focus the comment field is latched into state the moment the param is consumed, not re-derived from `focusRating` on every render — the product itself loads asynchronously, and the param can finish clearing before the comment field has mounted for the first time, so a render that just re-read `focusRating` could land on `false` by the time anything is on screen to focus.

---

## Product Editing & Peer Review (TICKET-P5-006)

**Edit entry point (product detail screen).** Registered users see an edit affordance below the product info; it is entirely *absent* for anonymous users (no disabled state). The label and target behaviour depend on product state:

| Product state | Affordance | Submit path |
|---------------|-----------|-------------|
| `PENDING_REVIEW` | "Correct this submission" | `PATCH /api/products/:id` — in-place correction; verifications reset, corrector becomes submitter |
| `VERIFIED`, no pending edit | "Edit product" | `POST /api/products/:id/edits` — peer-reviewed proposal, changed fields only |
| `VERIFIED`, pending edit exists | Hidden; notice "An edit is already under review." | — |

**Edit form** (`app/(app)/edit-product/[id].tsx`): same field layout as Add Product but pre-populated from the current product values (nutrition/ingredient fields read from `product.packaged`); the barcode (`product.packaged.gtin`) is read-only. The submit button stays disabled until something actually changed (`formHasChanges`). The product photo can optionally be replaced — the new photo is uploaded at capture time (plausibility-gated, like Add Product) and its key is included as `productImageKey` only when replaced. All form logic lives in `features/products/edit-form.ts`.

**Review banner + diff screen.** When a registered non-author opens a product with a pending edit they haven't voted on or dismissed, a "Someone suggested a change" banner links to `app/(app)/review-edit/[editId].tsx`. The diff screen renders, per changed field, the `originalValues` snapshot (struck through, muted) against the proposed value (bold, accent) — the baseline comes from the edit record, not the live product. Unchanged fields sit in a collapsed section. Actions: "Looks correct" (`APPROVE`), "Something's wrong" (`REJECT`), and "Dismiss" (`POST /edits/:editId/dismissals`, a server-side record so the banner stays hidden across devices; not a vote). The current tally is shown ("1 of 2 approvals needed") without revealing who voted. Authors and users who already voted see a passive note instead of the action buttons.

---

## Search — Personal Scope, then Global (TICKET-P6-008)

One search bar in the Home tab header (`app/(tabs)/index.tsx`), with a scope toggle
(`home-search-scope-mine` / `home-search-scope-all`) that defaults to **Mine**. The same `query`
state drives both scopes — switching scope re-interprets what's already typed rather than
clearing it, and the query itself is plain component state, so it does **not** survive a cold
start (unlike the P6-003 category-chip selection below, which is persisted).

**Segmented control, not a pill pair (TICKET-P9-015).** The scope toggle is rendered with
`components/segmented-control.tsx`, a small reusable two-option control (44px-tall segments,
`accessibilityRole="button"` + `accessibilityState={{ selected }}` per segment), replacing two
free-floating `TouchableOpacity` "pills" that read as near-identical to the P6-003 category chip
row directly below them. The `home-search-scope-mine`/`home-search-scope-all` testIDs are
unchanged, so this is a visual-only change for every Playwright/Maestro flow. The category chip
row itself also moved — it now sits *under* the "My Ratings" heading rather than above it (see the
Categories section below), so the segmented control reads as belonging to the search field and the
chips read as filtering the list they sit next to.

**Slice A — Mine.** Filters the ratings list already loaded by
`useCachedResource` in memory: no endpoint, no request, works offline for free because it
operates on whatever `useCachedResource` already painted (cache or network). The matcher lives
in `features/search/match.ts`:

- `normalizeSearchText` — `NFKD` normalize, strip combining marks, lowercase. `matchesNameOrBrand`
  is plain `String.includes` over two normalized strings — never a regex built from user input
  (CLAUDE.md's regex convention), and it has no backtracking failure mode to guard against in the
  first place.
- `filterRatingsByQuery(entries, query, categoryPredicate?)` is the AND-composition point
  TICKET-P6-003's category chips (below) plug into: the Home screen passes
  `categoryPredicateFor(categoryFilter)` as `categoryPredicate`, so the selected chip and the
  typed query narrow the list together rather than either one alone.
- Matching never depends on `brand` being present (it's nullable on `RatedProduct`), which is
  what makes a TICKET-P6-007 barcode-less custom product (`brand: null`) findable by name alone —
  see `features/search/match.test.ts` and `app/(tabs)/home-search-mine.test.tsx`'s `CUSTOM`
  fixtures.

**Two distinct empty states**, keyed off whether `ratings` itself is empty vs. filtered empty:
"nothing rated yet" (`home-search-nothing-rated`, same copy/testID as before this ticket, shown
regardless of the query) vs. "no match in your ratings for *…*" (`home-search-no-match`), which
carries a "Search all products →" (`home-search-switch-to-all`) action that flips the scope.

**Slice B — All products.** `features/search/api.ts#searchProducts(query, cursor, signal)` calls
`GET /api/products/search?q=<query>&cursor=<cursor>` (backend contract: `{ results: [{ id, kind,
name, brand, image, unverified, similarity }], nextCursor }`). `isSearchableQuery` mirrors the
server's own validation client-side — caps the **raw** query at 100 characters (measured before
trimming) and requires ≥ 2 trimmed characters — so an unsearchable query never reaches the
network at all.

`hooks/use-product-search.ts` owns debounce + cancellation + pagination, active only while the
scope is "All" (zero requests while scoped to "Mine" — the hook is gated by an `active` flag, not
by the caller remembering not to call it):

```
keystroke → query changes
  ├─ previous debounce effect's cleanup runs FIRST:
  │     clearTimeout(pending timer)
  │     controllerRef.current?.abort()   — cancels whatever the previous keystroke sent
  └─ new effect schedules a fresh 300ms timer
        → fires → AbortController created, tracked in controllerRef, request sent
```

The cleanup-on-every-keystroke shape is deliberate: it is what makes cancellation "on the next
keystroke" rather than "once a newer request happens to resolve first". A controller's `.abort()`
only *requests* cancellation — the promise `searchProducts` returned may still settle — so every
`.then`/`.catch` re-checks `controller.signal.aborted` before touching state, which is what keeps
a stale, late-arriving response from ever being rendered. `lib/api.ts`'s `get()` grew an optional
`{ signal }` passthrough for this (TICKET-P6-008); the `request()` wrapper also now rethrows a
caught `AbortError` as-is instead of wrapping it in `NetworkError` — an aborted request is
deliberate cancellation, not "you're offline", and `formatApiError` must not conflate the two.

Pagination is cursor-based (`nextCursor`, page size 20 — set server-side, the client just forwards
whatever cursor it's given); `loadMore()` is wired to the Home `ScrollView`'s `onScroll`, firing
once the content is within 120px of the bottom. Offline (`NetworkError`) renders `OFFLINE_MESSAGE`
(`home-search-offline`) with a "Switch to Mine →" (`home-search-switch-to-mine`) action — the one
scope that still works without a network. Any other failure goes through `formatApiError`
(`home-search-error`), never the raw server message. An `unverified` result carries the same
"Needs review" badge treatment as the product detail screen's banner (P5-007), just compact —
`search-result-unverified-<id>`.

**`hasSettled` (added for TICKET-P6-007, review finding F1).** `isLoading` is only set once the
debounced request itself starts, so `!isLoading` is also true for the whole `DEBOUNCE_MS` window
right after a keystroke, before any request for the new query has even been sent — a caller that
needs "the results on screen genuinely belong to, and loaded for, this exact query" (P6-007's
add-custom-product screen gates its "Create" action on exactly that) cannot use `!isLoading` for
it. `hasSettled` is `true` only once a non-aborted, successful first-page response has come back
for the **current** `query` value; it goes `false` again the instant `query` changes (compared
against the query a prior success actually settled, not a separate "is it loading" flag), and a
failed or offline request never sets it at all.

**No results in All products → next steps (TICKET-P9-015).** A zero-result All-products search
offers two actions instead of leaving a dead end: `home-search-add-custom` (`Add "<query>"`,
routes to `/(app)/add-custom-product` with `params: { query: trimmedQuery }`) and
`home-search-scan-barcode` (`Scan or enter a barcode`, opens the existing manual-entry sheet
in place — no navigation). Both are gated on `hasSettled` for the **current** query — not
`!isLoading` alone, which is also true for the whole debounce window before the request for a
*new* query has even fired, which would otherwise flash the CTA against the previous query's
stale empty results. A not-yet-settled query renders the same loading state as a search in
flight; offline (`home-search-offline`) and a failed search (`home-search-error`) never show the
CTA regardless of result count. `add-custom-product.tsx` consumes `query` once (same
consumed-once pattern as `focusRating`/`focusSearch`: a ref tracks the last-consumed value,
`router.setParams({ query: undefined })` clears it after pre-filling its own search box) and
re-trims/re-caps it to `CUSTOM_PRODUCT_NAME_MAX_RAW_CHARS` — the screen's own duplicate-name
"Did you mean…?" gate and the P5-001 guest sign-up gate are otherwise untouched, so a guest still
has to sign up before create actually succeeds.

**"Can't scan this?" → search by name.** The scan tab's manual-entry dock (P6-006) gained a
second button, `scan-search-by-name`, alongside `scan-manual-entry`. There is no route for
"Home, All-products scope, focused", so it navigates to `/(tabs)` with a `focusSearch: 'all'`
param — the Home screen consumes it once (mirrors the P9-003 scan-injection seam's
consumed-once-per-arrival pattern: a ref tracks the last-seen value so re-focusing the tab later
doesn't re-trigger it), flips the scope, and clears the param via `router.setParams`. Every
existing scan-tab `testID` is unchanged.

---

## Categories — User-Owned Labels (TICKET-P6-003)

A category is a label the **user** owns, kept deliberately separate from `ProductDetail.suggestedCategory`
(a machine-derived guess, exposed by the backend but never rendered as fact — see the ticket's
"label vs. suggestion" design stance). All of the pure logic lives in `features/categories/`, so
every screen and component below stays UI-only:

| File | Responsibility |
|------|-----------------|
| `types.ts` | `UserCategory`, `RatingCategory` (the narrower shape embedded on a rating), `CreateCategoryPayload` |
| `api.ts` | `listMyCategories`, `createCategory`, `renameCategory`, `deleteCategory`, `mergeCategory` — thin wrappers over `lib/api.ts`, one per backend route |
| `seeds.ts` | `CATEGORY_SEEDS` — mirrors `server/src/constants/categorySeeds.ts` verbatim (23 slugs, no `other`) |
| `validation.ts` | `validateCategoryName` — 1–24 raw chars, mirrors the server's own check |
| `match.ts` | `findNearMatch` / `nameSimilarity` — plain-string Levenshtein distance for the "Did you mean…?" nudge. **No regex**: both inputs are already capped at 24 raw characters by `validation.ts` before this ever runs, and the distance function is ordinary nested-loop arithmetic, not pattern matching |
| `picker.ts` | `mapSuggestion`, `sortOwnCategories`, `unusedSeeds`, `buildRatingCategoryFields` — the rating screen's picker logic |
| `filter.ts` | `buildCategoryChips`, `categoryPredicateFor`, `isSelectionVisible` — the Home tab's chip row |

**Rating screen (`app/(app)/product/[id].tsx`) — the category row.** Sits beneath the taste
control, backed by `hooks/use-my-categories.ts` (the same stale-while-revalidate
`useCachedResource` pattern the ratings list uses, over a new `categoriesCache` document).
`mapSuggestion(product.suggestedCategory, categories)` decides what the row shows by default:

- An **existing** own category with a matching slug → pre-selected *and already applied* — the
  AC is that this is sent on submit with no further tap, not merely shown, so the effect that
  applies it also marks the selection "touched" immediately. Re-opening a rating that is already
  categorised always wins over the suggestion (it isn't second-guessed).
- A **seed** with no existing match → offered as a one-tap chip (`category-chip-suggestion`,
  "+ Wine") that is deliberately *not* pre-applied — nothing is selected until the user acts, so
  nothing is written before they do.
- Neither → a plain "+ Add category" chip (`category-chip-add`).

Tapping the chip (once something is selected) or the "Change"/"Browse" link
(`category-change-link`) opens `components/category-picker-sheet.tsx`: own categories most-used
first (`sortOwnCategories`), then unused seeds (`unusedSeeds`), then "+ New category". The sheet
is pure presentation — every network call is a prop the screen supplies
(`onSelectExisting`/`onSelectSeed`/`onCreate`/`onClear`, each returning `{ ok: true } | { ok:
false, message }` rather than throwing), so it never imports `lib/api` directly. Picking a seed
(the suggestion chip, or a row in the picker) calls `createCategory({ seedSlug })` — find-or-create,
so this is safe to call unconditionally. If that call throws a `NetworkError`, the screen falls
back to carrying the bare seed slug as the selection instead of surfacing an error: `POST
/api/ratings` accepts `seedSlug` directly and resolves it server-side, so rating and categorising
in one request still works **offline**. A brand-new custom name ("+ New category") is online-only
by design — creating one needs the near-match check (`findNearMatch`, threshold 0.7, against the
caller's own categories *and* the seed list) run against a live list, and rejecting the "Did you
mean…?" nudge still creates the typed name.

`buildRatingCategoryFields(selection, touched)` decides what the rating write actually sends:
omitted entirely when the user never touched the control (which is what leaves an *existing*
rating's category untouched per the backend contract — a stale offline retry must not wipe a
category assigned since), `categoryId: null` for an explicit removal (`category-chip-remove`),
`categoryId`/`seedSlug` otherwise. The offline rating outbox (`lib/offline/outbox.ts`)
carries both fields straight through `OutboxRating` — each `enqueueRating` call already carries
the complete current intent (not a partial patch), so collapsing repeated offline edits of the
same product already keeps the latest category decision for free, with no extra merge logic.

**Home tab (`app/(tabs)/index.tsx`) — the chip row.** `CategoryChipRow`, rendered **under** the
"My Ratings" heading whenever there is at least one rating, shows "All", one chip per category
actually present in the already-cached ratings list with its count (`buildCategoryChips`,
most-used first), then "Uncategorised" last when any rating lacks one — purely derived from the
list `useCachedResource` already painted, so this costs **no request** and works offline exactly
like Mine-scope search. **Moved below the heading (TICKET-P9-015):** it used to render above "My
Ratings", directly under the Mine/All scope toggle, where the two rows looked like a matching
pair of tab-like controls even though only one of them (the scope toggle) changes what's being
searched — the chip row has always only ever filtered the Mine-scope list it now visually sits
next to. The selected chip (`categoryFilter` state) is persisted across restarts in a
new `categoryFilterCache` document (`lib/offline/caches.ts`, user-namespaced like every other
offline document) and composes with the search query via `categoryPredicateFor`, passed as
`filterRatingsByQuery`'s `categoryPredicate` (see *Search*, above — the two AND together). If the
persisted selection no longer corresponds to a visible chip — its category was deleted, merged
away, or simply has no ratings left — an effect falls back to "All" (`isSelectionVisible`) rather
than silently filtering the list to nothing.

**Manage Categories (`app/(app)/manage-categories.tsx`).** Reachable from the profile tab's new
"Organise" section (`manage-categories` route, registered in `app/(app)/_layout.tsx`), this lists
the caller's own categories (`sortOwnCategories`, most-used first) with their rating counts and
three inline actions per row: **Rename** (text input, same `validateCategoryName` check as the
picker), **Merge** (pick a target from the remaining categories in the list — reassigns, then
deletes the source server-side), and **Delete**, whose confirmation copy explicitly says ratings
are kept and become uncategorised ("Ratings tagged with "X" will keep their rating but become
uncategorised. This cannot be undone.") — never implying a rating itself is removed. All three
actions are plain network requests (no offline queue; categories are cheap and these actions are
rare enough that the outbox's complexity isn't worth it here) and show a row-scoped error on
failure rather than a screen-wide one.

**`lib/api.ts`'s `204 No Content` case.** `DELETE /api/users/me/categories/:id` is the first
endpoint in this API to ever return an empty body. The generic `request()` wrapper used to call
`res.json()` unconditionally on a 2xx response — which throws on an empty body — so a successful
delete would have surfaced to the caller as a thrown error. `request()` now short-circuits to
`undefined` on a `204` before attempting to parse anything.

**Cache version bumped to 3.** `RatingEntry.category` became a required field (not optional) and
`OutboxRating` grew `categoryId`/`seedSlug`. Per the project's no-install-base policy this ships
as a clean wipe (`lib/offline/store.ts#CACHE_SCHEMA_VERSION`) rather than a migration — there is
nobody's cache to preserve.

**Absent from the edit flow, by design.** `ProductDetail.suggestedCategory` never appears in
`features/products/edit-form.ts` or its `ProductEditChanges` payload — it is machine-derived,
freely recomputable, and never peer-reviewed, so it has no place in the P5-006 edit diff screens
(`edit-product/[id].tsx`, `review-edit/[editId].tsx`).

**Where a brand-new product's suggestion comes from.** A product created via `GET
/api/products/gtin/:gtin` gets `suggestedCategory` from Open Food Facts' own category tags,
server-side — no client involvement. A product created via **Add Product**
(`app/(app)/add-product.tsx`, TICKET-P5-002) has no OFF data to draw on, so the client is the one
that has to carry it: `uploadProductImage(uri, 'product', authHeader)` now also returns a
`category` guess (`ProductImageUploadResult.category`, `kind: 'product'` only — always `null` for
`label`/`item`), captured into its own piece of state (not folded into `PhotoSuggestion`/`FormState`,
since it isn't a user-editable text field) and echoed back verbatim as
`ProductSubmission.suggestedCategory` when the form is submitted. A rejected or re-captured photo
clears it alongside the other photo-derived suggestions.

---

## Custom Products (TICKET-P6-007)

Lets a user rate something with no barcode — a cocktail, a dish, loose-leaf tea — and makes that
same thing findable and ratable by everyone else instead of re-added under a slightly different
name every time. A custom product is a `kind: CUSTOM` `Product` with no `PackagedProduct` row
(ADR 0006): it carries a name and an optional photo, no brand, no nutrition, no allergens, and
the same `PENDING_REVIEW` → peer-review lifecycle as a user-submitted packaged product.

**Entry point.** The Home tab's "＋" (`app/(tabs)/index.tsx`) opens `components/add-choice-sheet.tsx`
— a two-option modal, "Scan or enter a barcode" (the existing P6-006 manual-barcode sheet) vs.
"Something with no barcode" (`router.push('/(app)/add-custom-product')`). Before this ticket "＋"
opened the manual-barcode sheet directly; the P6-006 path and its `testID`s are unchanged, just
one tap further in.

**`app/(app)/add-custom-product.tsx` opens as a search box, not a form** (Decision 3 of the
ticket: search before create). It renders one of four modes, held in local component state:

```
search ──(2+ trimmed chars, current query's search settled, tap "Create")──┐
  │                                                           │
  │  top result similarity ≥ 0.6?                             │
  │     yes → confirm ("Did you mean <name>?")                │
  │             [Open <name>] → router.push the existing id   │
  │             [No, create "<query>"] ──────────────────────→│
  │     no  ────────────────────────────────────────────────→ create
  │
  └─(anonymous)──────────────────────────────────────────→ signup-gate
```

- **search** — backed by `useProductSearch` (the same hook Home's "All products" scope uses,
  TICKET-P6-008 Slice B), always `active` while in this mode. Results carry *both* `PACKAGED` and
  `CUSTOM` kinds, so typing "Coca-Cola" finds the barcoded product and tapping it opens that
  product instead of inviting a duplicate. "Create '\<query\>'" (`custom-product-create`) only
  appears once `features/products/custom.ts#canOfferCreate(query)` is true (≥ 2 trimmed
  characters — mirrors `isSearchableQuery`'s floor) **and** `useProductSearch`'s `hasSettled` is
  true for the *current* `query`. `hasSettled` is deliberately not `!isLoading`: `isLoading` is
  only set once the debounced request itself starts, so for the whole 300 ms debounce window
  after every keystroke `isLoading` is already `false` while `results` is still the previous
  query's (or empty) — gating on `!isLoading` let "Create" render, and the "Did you mean…?" gate
  below be bypassed, before any request for the typed name had even been issued (review finding
  F1). `hasSettled` tracks *which query* a successful first page actually came back for and
  compares that against the live `query`, so a keystroke un-settles it immediately, before the
  new debounce timer is even scheduled, and a failed or offline search never settles at all —
  creation is online-only regardless, and "no duplicate" is not a conclusion a search that didn't
  load is entitled to. Offline renders the same `OFFLINE_MESSAGE` copy as Home's search
  (`custom-product-search-offline`); a non-network failure goes through `formatApiError`; neither
  ever offers "Create". `handleCreatePress` re-checks this gate itself (defence in depth) before
  running the similarity decision against `results`.
- **confirm** — `findLikelyDuplicate(results)` (same module) picks the highest-similarity result
  among whatever is already on screen and offers it only if it clears
  `DUPLICATE_SIMILARITY_THRESHOLD` (0.6, matching the ticket). This is a **soft, client-side**
  gate only — the **hard** gate is server-side (`Product.nameKey`, a partial unique index on
  normalised `CUSTOM` names) and is checked again at submit time regardless of what happened
  here.
- **create** — name (pre-filled from the query, 1–80 raw characters,
  `validateCustomProductName`) and an optional photo. The photo reuses the Add Product flow's
  capture/resize helpers (`features/products/image-picker.ts`, `image-processing.ts`) with the
  `'product'` resize profile (1200px cap) but uploads with **`kind=item`**
  (`uploadProductImage(uri, 'item', authHeader)`) — a new classification, alongside `product` and
  `label`, that the server's plausibility gate uses to prompt "is this a real thing someone could
  have consumed" instead of "is this a packaged product". Submitting calls
  `createCustomProduct({ name, imageKey? })` (`POST /api/custom-products`) and, on success,
  `router.replace`s straight to `/(app)/product/<id>?focusRating=1` (see *Product Detail &
  Rating*'s `focusRating` hand-off) — the point of adding a cocktail is to rate it, so there is no
  reason to make the user navigate again. A `409 { code: 'duplicate_name', productId }` — the hard
  gate firing even though the soft one didn't, e.g. someone else created the same name moments
  earlier — replaces straight into the existing product rather than erroring.
  `features/products/custom.ts#isDuplicateNameConflict` is the shared type guard for this shape,
  reused by the edit screen below for the rename case. Any other failure (including
  `NetworkError`) goes through `formatApiError` — creation is **online-only**, same as every other
  contribution flow, because it needs search, the plausibility gate and a server id.
- **signup-gate** — search and browse stay open to anonymous users exactly like packaged
  products; only pressing "Create" is gated (P5-001's pattern, reused verbatim: "Sign up" carries
  `returnTo: '/add-custom-product'`). The gate is a screen *mode*, not a route guard, so a guest
  can freely search, open and rate existing custom products without ever seeing it.

**Business logic lives in `features/products/custom.ts`**, not the screen: name validation
(`validateCustomProductName`, `CUSTOM_PRODUCT_NAME_MAX_RAW_CHARS = 80`), the "offer create"
threshold (`canOfferCreate`), the similarity-based duplicate decision (`findLikelyDuplicate`,
`DUPLICATE_SIMILARITY_THRESHOLD`), and the `409 duplicate_name` type guard
(`isDuplicateNameConflict`). The screen file is UI-only, per convention.

**Editing a `CUSTOM` product is name-and-photo only** (ADR 0006: no `PackagedProduct` row, so no
label fields exist to edit). `features/products/edit-form.ts` grew a `kind` parameter — defaulted
to `'PACKAGED'` so every pre-P6-007 call site is unaffected — threading through
`editableFieldsForKind`, `validateFormValues`, `buildEditChanges`, `buildCorrectionPayload` and
`formHasChanges`. For `kind: 'CUSTOM'` the diff and the correction payload both touch `name` (and
`productImageKey`, if replaced) only — packaged-only fields are **omitted from the payload
entirely**, never sent as an explicit `null`, since the server treats their mere presence in a
`CUSTOM` payload as a `400`. `app/(app)/edit-product/[id].tsx` hides every packaged-only field
(barcode, brand, generic name, nutrition, serving size, ingredients) when `product.kind ===
'CUSTOM'`, and surfaces a rename's `409 duplicate_name` with an "Open existing product →" link
rather than a dead-end error. `app/(app)/review-product/[id].tsx` mirrors this: a `CUSTOM`
product's review rows collapse to `Name` alone — showing every nutrition field as "Not provided"
would read as missing data rather than data that structurally cannot exist (same reasoning as the
product screen's missing allergen section). `app/(app)/review-edit/[editId].tsx` needed **no**
change: it already renders whatever fields the server's `proposedChanges`/`originalValues` carry,
which for a `CUSTOM` edit is just `name`/the photo.

**Findable afterwards.** A rated custom product shows up in `/api/users/me/ratings` like any
other rating, and TICKET-P6-008 Slice A's in-memory matcher never depended on `brand` being
present — so it is findable by name in the Home tab's **Mine** search with no further client
change (`features/search/match.test.ts`, `app/(tabs)/home-search-mine.test.tsx`).

**Offline cache.** `lib/offline/caches.ts#productCache(id).write()` already treated
`product.packaged?.gtin` as optional, so writing a `CUSTOM` product (no `gtin`) simply leaves the
`gtin → id` reverse index untouched — no code change was needed, just a test confirming it.
Rating an existing custom product offline goes through the outbox (`lib/offline/outbox.ts`)
unchanged: it is keyed by `productId` alone and has never known about `kind`.

---

## Groups — Membership (TICKET-P6-002 Slice B)

The backend half (Slice A — ten `/api/groups*` endpoints, `requireAuth` + `requireRegistered`,
admin/member roles, invite codes) is covered in `docs/architecture/backend.md`. This section is
the client: the Explore tab (the Expo sample screen — `explore.tsx`, `collapsible.tsx`,
`external-link.tsx`, `parallax-scroll-view.tsx`, the `react-logo` assets — all deleted, confirmed
unused elsewhere first) becomes the **Groups** tab, `app/(tabs)/groups.tsx`, icon
`person.3.fill` → MaterialIcons `groups`.

**Sharing does not exist yet.** `RatingShare`, `autoShare`, an Activity feed, "My sharing" — all
Slice C/D. Nothing in this screen or the detail screen claims a group member can see another
member's ratings, and none of the copy announces it: it only says what a group is.

**Business logic lives in `features/groups/`**, mirroring `features/categories/`'s split:
- `types.ts` — wire types (`GroupSummary`, `GroupMemberView`, `GroupDetail`, …) mirroring
  `groupController.ts#serializeSummary`/`serializeMember`/`serializeDetail` and
  `userController.ts#getMe`/`updateMe` exactly, down to `GroupDetail.code` being an **optional**
  key (`code?: string`) rather than `code: string | null` — the server omits the key entirely for
  a non-admin rather than sending `null` (Slice A fix-cycle-1), and that distinction is what lets
  overwriting the whole cached document drop a stale invite code on a demoted admin's next read
  (see the cache section below).
- `api.ts` — one function per endpoint (`listMyGroups`, `createGroup`, `joinGroup`, `getGroup`,
  `renameGroup`, `deleteGroup`, `leaveGroup`, `kickMember`, `changeMemberRole`,
  `regenerateInviteCode`), plus `getMyProfile`/`updateMyUsername` for `GET`/`PATCH /api/users/me`.
- `validation.ts` — client-side mirrors of the server's validators: `validateGroupName` (1–40 raw
  chars), `validateUsername` (2–30), and `normalizeInviteCode`/`validateJoinCode` — the exact same
  `raw.replace(/[\s-]+/g, '').toUpperCase()` the server runs, so a code that normalises to empty
  (all separators) is rejected locally before a request is ever made.
- `errors.ts` — `formatGroupError(err, fallback?)` layers on top of `lib/format-error.ts`'s
  `formatApiError`, overriding only the codes where the generic status-based copy would be less
  helpful than naming the situation: `group_not_found` (a `404` on an unknown invite code),
  `not_a_group_member` (a `403` that fires once the caller is no longer actually in the group),
  `cannot_kick_self`, `group_admin_required`, `member_not_found`. Every other code —
  `already_member`, `group_full`, `group_limit_reached`, `last_admin` — already carries a safe,
  specific, server-written message that `formatApiError` passes through unchanged for a 4xx, so
  there is nothing to override.

**`lib/confirm.ts`** is a small shared helper the detail screen needed once it had more than two
destructive/confirmable actions (make/remove admin, kick, regenerate, delete, leave): `Alert.alert`
is a no-op on web (RN's own limitation, not new to this ticket — `app/(tabs)/profile.tsx` and
`manage-categories.tsx` already worked around it inline with their own `window.confirm` branch, and
are deliberately left as they are rather than retrofitted onto this helper, out of scope for this
ticket). `confirmAction({ title, message, confirmLabel, destructive }, onConfirm)` branches on
`Platform.OS === 'web'` (`window.confirm`) vs. native (`Alert.alert`, with the confirm button styled
`destructive` by default — the three non-destructive confirmations, make-admin/remove-admin/"last
admin, promote someone first", pass `destructive: false` so the button doesn't render red for an
action that isn't actually dangerous).

### The list — `app/(tabs)/groups.tsx`

**Guest.** Exactly the same pattern as TICKET-P6-007's custom-product create gate: a screen *mode*
(`isAnonymous` from `useSession()`), not a route guard, so browsing isn't blocked — except here
there is nothing to browse without an account (a group's membership is private to its members), so
the entire screen is the sign-up prompt, reusing the `returnTo` convention
(`router.push({ pathname: '/(auth)/signup', params: { returnTo: '/groups' } })`). **No `/api/groups`
request is made for a guest** — confirmed in `groups.test.tsx`.

**List.** `hooks/use-my-groups.ts` wraps `useCachedResource` over `GET /api/groups` and the new
`groupsCache` (below) — the standard stale-while-revalidate shape: cached groups paint instantly
with an offline strip (`groups-offline-indicator`) if a revalidation then fails, a distinct
"offline, nothing cached yet" state (`groups-offline`) if there's truly nothing on disk, and a
`formatApiError`-mapped message for any other failure. Each row shows member count and role
(Admin/Member badge) and pushes `/(app)/group/[id]` on tap. An empty list gets a one-or-two-sentence
explainer of what a group is for (see the sharing caveat above) rather than a bare "no groups" — the
same instinct as the categories chip row's "haven't rated anything yet" vs. "no match" distinction.

**Create / join.** Two inline forms (not modals), following `add-custom-product.tsx`'s
mode-switching convention (`'list' | 'create' | 'join' | 'display-name'` screen state rather than a
separate route) — `validateGroupName`/`validateJoinCode` reject locally before any request.
Creating or joining routes straight into the new group's detail screen on success
(`router.push('/(app)/group/[id]', { id })`), after an awaited `refresh()` of the groups list so the
cache is warm by the time the user navigates back.

**The display-name detour.** A group only makes sense with a name members recognise each other by
— the server requires `User.username` to be set before `POST /api/groups`/`POST /api/groups/join`
will succeed (`409 username_required`). `GET /api/users/me` is read proactively (best-effort,
silently swallowed on failure) so the common case — a name already set — never shows an extra step;
`openCreate`/`openJoin` check the result and, if it's `null`, divert straight to a `display-name`
mode instead of the form the user asked for. Either way, **the server's `409` is still caught
defensively** on submit (`isUsernameRequired`) in case the proactive read was stale, failed, or
raced a change on another device — the same ticket requirement either path satisfies: ask for a
name, then **continue with whatever the user had already typed, without making them retype it**
(`pendingIntent` — a ref, not state, since it only needs to survive one round trip and never drives
a render on its own — carries the in-flight `{ kind: 'create' | 'join', value }` across the detour
and is replayed into the original form's state once the name is saved).

### The detail screen — `app/(app)/group/[id].tsx`

Registered in `app/(app)/_layout.tsx`. `hooks/use-group-detail.ts` is the same
`useCachedResource` shape as the list, keyed per group id (`groupDetailCache(id)`, below).

**Members** render in a `FlatList` (not a `ScrollView` + `.map`, unlike the list screen — this one
needs to stay smooth at the ticket's 100-members-per-group ceiling), each row showing name, role,
and `" (You)"` appended to the caller's own row; admin-only member actions (make/remove admin,
remove) are hidden on **your own row even as an admin** — demoting or removing yourself has its own
dedicated flows (role change isn't self-service, kicking yourself is always `400
cannot_kick_self` server-side — "use leave instead").

**The invite code** renders only `isAdmin && group.code` — both conditions matter: a non-admin never
gets the key at all (see `GroupDetail.code` above), and a *demoted* admin's next successful read
simply won't carry it, so nothing client-side has to notice the demotion specially to stop showing
a stale code. **Share / copy** uses React Native's own `Share` API (no new native dependency) on
native; on web, where `Share` doesn't exist, it tries `navigator.share` first (same message text,
so a real system share sheet is offered where the browser supports one), then
`navigator.clipboard.writeText` with a transient "Code copied to clipboard" confirmation
(`group-detail-copy-feedback`, cleared after 3 s), and finally `window.prompt` as a last-resort
manual-copy fallback if neither API is available. **Regenerate** warns explicitly that the old code
stops working *immediately* before sending the request — the ticket's requirement that this
destructive-ish action not be a silent surprise to whoever already shared the old code.

**Rename, make/remove admin, kick, regenerate and delete** are all admin-only and all confirmed via
`confirmAction` with copy that says what actually happens — "their ratings are kept" on kick and
delete (ratings have no FK to `Group`/`GroupMember`, so this is literally true, not just
reassuring), "lose admin permissions" (not membership) on remove-admin, "stops working immediately"
on regenerate. **`runAction`** (the shared wrapper around every admin mutation) calls `refresh()`
after a *failure* too, not only on success — the server re-checks the actor's admin status again at
write time, inside its own advisory lock (Slice A's `assertActingAdmin`), so a `403
group_admin_required` here means the caller's own role changed server-side since this screen last
loaded (demoted or kicked from another device, mid-session), and the fix is to resync the screen's
stale admin controls, not just show an error over them.

**Leave** has three distinct copies, decided client-side from the already-loaded member list (no
extra request): a sole admin of a group with other members is **blocked** with an informational,
non-destructive dialog ("promote another member to admin before you can leave" — the server would
otherwise answer `409 last_admin`, but catching it before the request reads better than showing a
raw server error for something the client already knows); the sole admin who is **also** the sole
member gets "Leave" relabelled "Delete and leave" with copy saying the group is gone for good (this
really does delete the group, since there would be nothing left); everyone else gets a plain "you
will stop seeing this group, your ratings are kept."

**The `403 not_a_group_member` friendly state** (kicked, left on another device, or the group itself
was deleted) takes priority over *everything* else once confirmed by the server — including a
group that's still sitting in the on-disk cache from before. Continuing to render a stale member
list after the server has said "you're not a member any more" would be a worse failure than losing
the stale-while-revalidate benefit for this one terminal case, so the check runs ahead of the
loading/offline/generic-error branches rather than only covering the "nothing cached" path. The
first time this fires, `dropGroupFromCaches(id)` removes the group from both caches (a `useRef`
guard stops it from re-running on every re-render) — a later visit should not resurrect a group
you've confirmed you're no longer in.

### Offline caches — `lib/offline/caches.ts`

Two new `ResourceCache` documents, same LRU-over-one-document pattern as `productCache`:
`groupsCache` (the whole `GET /api/groups` list, one document) and `groupDetailCache(id)` (one
`GroupDetail` per group id, LRU-capped at 20 — a user is capped at 20 groups server-side, so this
never actually evicts anything live, but the cap exists for the same defensive reason
`productCache`'s 200 does). `dropGroupFromCaches(id)` removes an id from both documents in one call
— used by the detail screen's `403` handling above. Writing a `GroupDetail` **replaces the whole
cached entry** rather than merging fields, which is what makes a demoted admin's dropped `code` key
actually disappear from the cache instead of lingering from an earlier, stale write. No cache schema
version bump was needed — these are new documents, not a reshape of an existing one.

**Every write here is online-only.** Unlike ratings, there is no outbox entry for any
`/api/groups*` mutation — the server has no offline-safe path for any of them (the per-user/
per-group caps and the last-admin invariant are all enforced inside an advisory-locked transaction
that has to see live state), so `formatGroupError`/`formatApiError`'s existing `NetworkError` →
"you appear to be offline" handling is the entire offline story for writes: the error surfaces,
nothing is queued, and the user is told to retry once reconnected.

---

## Responsive Layouts — Foldables and Tablets (TICKET-P9-017)

The app uses the extra width it's given — a folding phone unfolded, a tablet, a wide browser window
— instead of stretching the same single-column phone layout edge to edge. Layout is driven by
**window width in dp**, never device type or split-screen count (neither can be queried reliably):

| Class | Width | Navigation | Grids | Forms | Sheets |
|---|---|---|---|---|---|
| compact | < 600dp | bottom tabs | 1 column | full width | full-width bottom sheet |
| medium | 600–839dp | side rail | 2 columns | centred, capped 560dp | centred dialog, capped 480dp |
| expanded | ≥ 840dp | side rail | 3 columns | centred, capped 560dp | centred dialog, capped 480dp |

`app.json` keeps `"orientation": "portrait"` — this ticket is about layout at a given window size,
never rotation, and table-top/hinge postures are explicitly out of scope.

### The hook — `hooks/use-window-class.ts`

`useWindowClass()` derives everything off `useWindowDimensions()` — no device sniffing anywhere.
Exports: `WINDOW_CLASS_MEDIUM_MIN` (600), `WINDOW_CLASS_EXPANDED_MIN` (840), `FORM_MAX_WIDTH` (560),
`DIALOG_MAX_WIDTH` (480), `GRID_CONTENT_MAX_WIDTH` (900), `windowClassForWidth(width)`,
`gridColumns(containerWidth, minCardWidth, maxColumns)` (pure — unit-tested directly, since it's the
one piece of math every grid depends on), and the hook itself returning
`{ windowClass, width, height, isLandscape, useSideRail, useDialogPresentation }`.

### Shared primitives — `components/responsive/`

Three plain style/layout wrappers, each a **documented no-op below its own breakpoint** — the whole
reason a screen that only gained one of these imports is provably pixel-identical at compact:

- **`centered-column.tsx` (`CenteredColumn`)** — `{ width: '100%', alignSelf: 'center' }` plus a
  `maxWidth` prop (default `FORM_MAX_WIDTH`). Wraps every form screen's body: login, signup, both
  verify-email screens, change-email, change-password, upgrade, add-product, edit-product,
  add-custom-product's create mode, manage-categories, and groups' create/join/display-name modes.
  Also used (with `maxWidth={GRID_CONTENT_MAX_WIDTH}`) around every screen that wraps a
  `ResponsiveGrid`, so the grid itself doesn't stretch full-width on a very wide window.
- **`responsive-grid.tsx` (`ResponsiveGrid`)** — wraps a list of cards into a 1/2/3-column
  `flexWrap` row, columns from `gridColumns(width, minCardWidth, maxColumns)`. Measures its **own**
  `onLayout` width, never the raw window — a grid beside a side rail, or one half of a two-column
  screen, is narrower than the window itself. At `columns === 1` (every compact screen) each item is
  a 100%-wide box around the card's own unchanged styles — pixel-identical to the plain `.map()` list
  it replaces, since no extra margin/padding is added here; a card supplies its own gutters
  (`marginHorizontal`/`marginBottom`) exactly as it always did. Used by: Home's ratings/recents/
  search-results grids, the groups list, and `add-custom-product`'s search-results list.
- **`sheet-dialog.ts` (`useSheetDialogStyle()`)** — returns `{ backdrop, sheet }` style overrides that
  render a modal as a centred dialog (max 480dp) over a dimmed backdrop from medium up, instead of a
  full-width bottom sheet. Used by `manual-barcode-sheet.tsx`, `add-choice-sheet.tsx` and
  `category-picker-sheet.tsx`.

None of the three ever swaps which component tree renders — only styles change between renders. That
is what lets a resize mid-session (the fold/unfold case) restyle in place instead of remounting and
losing in-progress state (typed text, a chosen score, an open sheet, a scroll position, a search
query). Proven end-to-end, not just asserted: `e2e/responsive-resize.spec.ts` resizes the browser
window across the 600dp boundary (`page.setViewportSize`) mid-test and asserts a typed Home search
query, and a half-typed, unsubmitted code in an open manual-barcode sheet, both survive a
compact → medium → compact round trip.

### Side rail — `app/(tabs)/_layout.tsx`

Medium+ sets `tabBarPosition: 'left'`. A subtlety found only by measuring a live render, not by
reading the API surface: the bundled `expo-router`/`@react-navigation/bottom-tabs` fork's
`getDefaultSidebarWidth()` hardcodes `DEFAULT_DRAWER_WIDTH = 360` (Material 3's *permanent drawer*
spec) whenever the rail's labels render horizontally — the `uikit` variant's default. That consumed
360px of the window before any content got to lay out, leaving the Home grid much narrower than
intended and producing 1 column where 2 were expected. `shouldUseHorizontalLabels()` only returns
`false` — collapsing the rail to its intrinsic icon+short-label width (~80dp, the Material
*navigation rail* spec) — when `tabBarLabelPosition === 'below-icon'` is explicitly set, and that
value is only accepted by the fork's `tabBarVariant: 'material'` (setting it under the default
`uikit` variant while `tabBarPosition` is left/right throws; setting `tabBarVariant: 'material'`
while `tabBarPosition` is `'bottom'` also throws — so both have to travel together, and only
conditionally):

```ts
const { useSideRail } = useWindowClass();
const tabBarPosition = useSideRail ? 'left' : 'bottom';
// ...
screenOptions={{
  // ...
  tabBarPosition,
  ...(useSideRail ? { tabBarVariant: 'material', tabBarLabelPosition: 'below-icon' } : null),
}}
```

This also incidentally fixed a visual wart the review would otherwise have flagged separately: the
active-tab highlight changed from an ugly full-width blue box (the drawer variant's selection
indicator) to a small rounded pill (the rail variant's).

### Product screen — side-by-side from medium

`product/[id].tsx` wraps its whole body in `<CenteredColumn maxWidth={900}>`, then a
`twoColRow`/`twoColRowWide`-styled row: photo+details on the left, the rating form on the right, once
`windowClass !== 'compact'`. This is what keeps the Submit button visible without scrolling on a
product with a description and an existing rating, the same acceptance criterion P9-015's smaller
photo targeted at compact.

### Group detail — side-by-side only at expanded, and the one accepted remount exception

`group/[id].tsx`'s members list and admin panel (invite code, leave/delete "danger zone") render side
by side only at `windowClass === 'expanded'` (≥840dp) — the screen is a `FlatList`, not a
`ScrollView`, so achieving true side-by-side placement meant the invite-code box and the danger-zone
block had to move from inside `ListHeaderComponent`/`ListFooterComponent` (compact/medium, unchanged)
to a sibling `View` beside the list (expanded). Both blocks are built once per render into local JSX
variables and placed in whichever slot applies. **This is the one accepted exception, in this whole
ticket, to "a resize never remounts a screen"**: crossing the 840dp boundary mid-interaction (e.g.
while "Code copied" feedback is showing in the invite-code box) remounts those two blocks
specifically — nothing else on this screen (the member rows, scroll position) is affected. Documented
in-code at the conditional and in `docs/P9-017-findings.md`.

The same screen's `FlatList` also gained `keyboardShouldPersistTaps="handled"` (unrelated to the
responsive work, found on a real Android emulator during this ticket — every other form already had
it; the first tap on "Save" while renaming only closed the keyboard).

### Scan tab — frame sized by the shorter side, controls beside it in landscape

`app/(tabs)/scan.tsx`: the viewfinder's size is `clamp(round(min(width, height) * 0.6),
VIEWFINDER_MIN, VIEWFINDER_MAX)` once not compact (unchanged literal default at compact). The
torch/manual-entry controls move from below the frame to beside it (`controlsBesideFrame`,
re-anchored via `top`/`right`/`height: '100%'` rather than the compact `bottom`-pinned layout) once
the window is both wider than it is tall and not compact — the `overlayMiddle` row
(`overlaySide | viewfinder | overlaySide`) already existed at every orientation, so this was a pure
style change, no tree restructuring.

### Taste slider — the track measures its own row

`components/taste-slider.tsx`'s track width is a hardcoded `280` only at compact; otherwise it
measures its own `stepperRow`'s `onLayout` width, subtracts the stepper buttons' chrome
(`STEPPER_CHROME_WIDTH`), and clamps to `[MIN_TRACK_WIDTH, MAX_TRACK_WIDTH]` (`220`–`420`) — so a
wider rating-form column (the product screen's two-column layout above) gets a wider, more precise
slider instead of the same 280px track floating in extra whitespace.

### Android fold/unfold — the Activity was being recreated

Reported on a real foldable emulator: changing posture from phone to unfolded and back dropped the
app onto the Home tab from wherever it had actually been (e.g. Groups), losing navigation state —
only possible if the Activity itself was destroyed and recreated. Root-caused via a real
`npx expo prebuild --platform android --no-install` run (not inferred): the base template's generated
`MainActivity` carries `android:configChanges="keyboard|keyboardHidden|orientation|screenSize|
screenLayout|uiMode|smallestScreenSize|assetsPaths"` — every category except `density`. A fold/unfold
posture change can alter effective screen density, and Android destroys/recreates an Activity for any
configuration-change category not listed there. `plugins/withFoldSafeConfigChanges.js` (a small
`@expo/config-plugins` `withAndroidManifest` plugin, registered in `app.json`'s `plugins` array)
appends `density` to the existing list if missing, idempotently, disturbing nothing else — verified
both by a unit test (`plugins/withFoldSafeConfigChanges.test.js`) and by re-running `expo prebuild`
after adding it and diffing the generated manifest.

### What needed no change at all

`hooks/use-fit-to-screen.ts` and `components/keyboard-avoiding-screen.tsx` both already derive
everything from a live measurement (`onLayout`/`onContentSizeChange` for the former,
`useWindowDimensions()` for the latter) rather than a one-time value, so both already react correctly
to a resize — confirmed by reading their implementations, not assumed. Neither needed a line changed
for this ticket.

See `docs/P9-017-findings.md` for the full write-up, including the iOS/Android orientation
config-plugin research (the brief's "iPad could rotate" assumption doesn't hold against the actual
installed plugin source — flagged as an open question, not fixed here) and the screenshot review.

---

## Marginal Scroll Compaction (TICKET-P5-006 FE Fixes)

A screen that overflows the viewport by only a handful of pixels reads as broken: the scroll indicator flashes, the content rubber-bands, and there is nothing meaningful below the fold. Every screen-level `ScrollView` host therefore measures itself and tightens its vertical spacing when — and only when — that closes the gap.

**The hook — `hooks/use-fit-to-screen.ts`.** `useFitToScreen()` returns `{ compact, scrollProps }`. Spread `scrollProps` onto the `ScrollView`; it supplies `onLayout` (viewport height), `onContentSizeChange` (content height), and the bounce suppressors `alwaysBounceVertical={false}` / `overScrollMode="never"`.

| Constant | Default | Meaning |
|----------|---------|---------|
| `COMPACT_MAX_OVERFLOW` | 32 px | Compact only when `0 < content − viewport ≤ this`. More overflow than this is a screen that genuinely needs to scroll. |
| `COMPACT_RELEASE_SLACK` | 8 px | Compaction is released only when the *relaxed* content fits with at least this much room to spare. |
| `COMPACT_MAX_FONT_SCALE` | 1.3 | Above this OS font scale compaction is skipped entirely — a user who asked for large text is better served by scrolling. |

**The latch (why this is not a one-liner).** Compacting removes the overflow, so re-deciding from the new measurement reports "it fits", un-compacts, re-introduces the overflow, and flickers forever. The hook never decides from a compacted measurement: it tracks the content height as it measures *uncompacted* and compares that against the viewport in both directions. While compacted the relaxed height cannot be observed, so changes to the compacted height (a section appears, text rewraps, the device rotates) are carried over to the baseline as a delta — spacing savings are constant, so the two heights move together.

**The spacing tokens — `constants/spacing.ts`.** `SPACING` documents the relaxed baseline; `SPACING_COMPACT` is its tightened counterpart. Screens keep their existing (relaxed) `StyleSheet` untouched and add a single `compactStyles` sheet built from `SPACING_COMPACT`, applied as `[styles.x, compact && compactStyles.x]`. Keeping the two sheets separate means an uncompacted screen renders exactly as it did before this feature existed, and the compaction stays one reviewable block per file.

**Accessibility guardrails (non-negotiable).**
- Only margins, padding and gaps are compacted — never font sizes.
- Never the padding *inside* a pressable. Tightening a container is free; tightening a button's own padding is what drives a touch target below 44×44. Compact overrides adjust the margin around controls, not the padding within them.
- Above `COMPACT_MAX_FONT_SCALE` the screen scrolls normally.

**Screens wired up:** `product/[id]`, `add-product`, `edit-product/[id]`, `review-product/[id]`, `review-edit/[editId]`, `(tabs)/index`, `(tabs)/profile`. The parallax header in `components/parallax-scroll-view.tsx` is deliberately excluded — its scroll is the point.

> Testing note: `PixelRatio.getFontScale()` falls back to the pixel *density* when the window carries no `fontScale`. That never happens on a device, but jest-expo's default window reports `fontScale: 2`, so any test that exercises the compaction path must stub `PixelRatio.getFontScale`.

---

## Keyboard Avoidance (TICKET-P9-013)

This app's Android build draws edge-to-edge, so the window no longer resizes around the keyboard the
way `android:windowSoftInputMode="adjustResize"` used to — `KeyboardAvoidingView` is the only thing
left raising a screen's content above the keyboard. Before this ticket several screens had
`behavior={Platform.OS === 'ios' ? 'padding' : undefined}`, and an `undefined` `behavior` falls
through to `KeyboardAvoidingView`'s own `default:` render branch, which applies no adjustment at
all — those screens' keyboard did nothing whatsoever on Android. Two screens
(`product/[id].tsx`, `manage-categories.tsx`) had no `KeyboardAvoidingView` at all.

`components/keyboard-avoiding-screen.tsx`'s `KeyboardAvoidingScreen` is now the one wrapper for every
screen/sheet with a `TextInput`:

- `computeKeyboardAvoidingBehavior(platformOS)` is never `undefined` — `'padding'` on iOS, `'height'`
  on Android (the behaviour every already-working screen in this codebase used).
- `computeKeyboardVerticalOffset(headerShown, layout, topInset)` compensates for a visible stack
  header. `KeyboardAvoidingView`'s own math compares its *local* layout frame against the keyboard's
  *absolute* window coordinate, so a screen under a header under-shrinks by exactly the header's
  height unless told about it — the last field (reliably the submit button, since it's always last)
  stays behind the keyboard otherwise. `useHeaderHeight()` (the obvious fix) can't be used here: it
  reads `HeaderHeightContext`, which this app's `Stack` (expo-router's native-stack fork) never
  provides, so it throws on every screen. `getDefaultHeaderHeight` (same library, exported from
  `expo-router/react-navigation`) is the same estimate with no context dependency — close enough that
  any remaining error is scrollable, not a whole header's worth.
- Both are split out as pure functions specifically so they're unit-testable without rendering — the
  installed `@testing-library/react-native` version here has no `getByType`/`UNSAFE_getByType` to pull
  a `KeyboardAvoidingView` back out of a render tree.

Callers pass `headerShown: false` for a screen whose `Stack.Screen` sets `headerShown: false` (the
`(auth)` screens, the Home tab) and for anything rendered inside a `Modal` (the manual-barcode and
category-picker sheets) — neither has anything drawn above the content, so the offset is 0.

**Interaction with scroll compaction.** `hooks/use-fit-to-screen.ts`'s compaction decision (above)
ignores keyboard-driven viewport shrinkage — a keyboard opening shrinks the available viewport the
same way genuine content overflow does, and reading that as "content now fits, compact it" would be
wrong for an unrelated reason to shrink.

A structural audit, `components/keyboard-avoiding-coverage.test.ts`, walks every screen/sheet source
file containing a `TextInput` and asserts it imports and renders `KeyboardAvoidingScreen` — a new
screen that forgets it fails CI rather than silently reintroducing the bug.

---

## Offline & Performance (Phase 8)

Before this phase the app had no cache layer at all: every screen called `api.get` inside a focus effect, so re-focusing refetched and being offline meant a spinner followed by error text. "Recently Opened" lived in plain `useState` and was empty on every cold start — the single biggest contributor to the app feeling unresponsive at launch.

**Substrate: JSON files via `expo-file-system`, not SQLite.** The data is small (~200 products, at most one rating per product) and this avoids another native module, keeping jest-expo green without shims. SQLite only earns its place if offline product *search by name* is added.

### The store — `lib/offline/store.ts`

A typed, versioned, **user-namespaced** document store laid out as `<documentDirectory>offline/v<VERSION>/<userId>/<name>.json`.

| Property | Why |
|----------|-----|
| Namespaced by Supabase user id | The anonymous→registered upgrade and account switching must never leak one user's data into another's view. |
| Schema mismatch **wipes**, never migrates | These are caches; the server is the source of truth, so re-fetching always beats migration code for throwaway data. Directories from older versions are pruned once per process. `CACHE_SCHEMA_VERSION` went `1 → 2` for TICKET-P6-009's `barcode` → `Product.id` re-key — the bump alone wipes every v1 document, outbox included; there were no users to lose anything. |
| Failures are non-fatal | A cache that cannot be read or written degrades to "no cache", never to a broken screen. |
| Synchronous memory mirror (`peekCache`) | Lets a screen paint in its *first frame* rather than after a disk round trip. |

`setActiveCacheUser(userId)` is called from `SessionProvider` before the session lands in state, so a consumer's first render already peeks into the right namespace. With no active user every read returns `null` and every write is a no-op. When there is no document directory (web, tests) the store falls back to AsyncStorage, which is `localStorage` on web.

### The caches — `lib/offline/caches.ts`

Three documents, exposed as `ResourceCache<T>` descriptors (`peek` / `read` / `write`):

| Document | Contents | Notes |
|----------|----------|-------|
| `products` | `{ byId: { [Product.id]: { data, touchedAt } }, gtinIndex: { [gtin]: Product.id } }` (TICKET-P6-009) | LRU-capped at `PRODUCT_CACHE_LIMIT` (200) on `byId`. One map document rather than a file per id: eviction becomes a sort instead of a directory walk. `gtinIndex` is what lets the GTIN resolver skip the network on an offline scan; eviction drops an evicted id's index entry with it, so the index never points at a product no longer on disk. `peekProductIdByGtin` / `readProductIdByGtin` read it. |
| `ratings` | The `/api/users/me/ratings` payload verbatim | Also serves as the "my rating for this product id" lookup table. |
| `recents` | The "Recently Opened" list, now `{ id, name, brand, image, viewedAt }` (`barcode` dropped) | `viewedAt` is stored as an ISO string and revived on read. |

### Stale-while-revalidate — `hooks/use-cached-resource.ts`

```
seed synchronously from memory  → paint (no spinner on a warm hit)
  ↓ miss
read from disk                  → paint
  ↓
revalidate over the network
  ├─ success        → swap in, write through to the cache, clear isOffline
  ├─ NetworkError   → keep the cached value, raise isOffline / isStale
  └─ ApiError       → surface as `error` so the caller can branch (404 → not found)
```

The `error` / `isOffline` split is the contract: `error` means the server gave an answer, `isOffline` means it never got the question.

The hook also returns a `reseed()` — re-read the cache synchronously into state, with no fetch of its own. It exists for exactly one case: something else already wrote a fresher value straight to the cache (the rating outbox's own post-flush revalidation, see below) and a currently-mounted consumer just needs to notice, without paying for a second request. **TICKET-P9-013:** `reseed()` also clears `isOffline`/`isStale`/`error` whenever it finds a non-null seeded value — the reasoning is that `reseed()` is only ever called after something performed a request that actually reached the server (today: the outbox's post-flush revalidation, or the self-healing poll's connectivity probe below), never from a purely local write. That invariant was traced and confirmed rather than assumed: `ratingsVersion` (the signal that drives the Home tab's own `reseed()` call) only bumps from a flush's `synced`/`dropped` outcome, both of which require a real round trip; a purely local write such as the product screen's optimistic `upsertCachedRating` on a failed (`NetworkError`) submission never touches it. A regression test (`app/(tabs)/home-screen.test.tsx`) pins this.

### `NetworkError` — `lib/api.ts`

`fetch` rejects with a bare `TypeError` when a request never leaves the device, which is indistinguishable from a programming mistake and, worse, from an HTTP failure at the call site. `lib/api.ts` now wraps that into a `NetworkError` carrying the original rejection as `cause`. `formatApiError` checks it **before** `ApiError` and returns `OFFLINE_MESSAGE` regardless of the caller's `fallback` — the fallback describes what the *server* failed to do. That single check is also what makes the online-only contribution flows (add product, edits, verification votes) report "you're offline" for free.

### Images

Product images use `expo-image` with `cachePolicy="memory-disk"`. React Native's own `Image` keeps nothing across restarts, so without this the text would render offline and the pictures would not.

### The rating outbox — `lib/offline/outbox.ts` (TICKET-P8-004)

A persisted queue of `{ productId, taste, comment, queuedAt, attempts, nextAttemptAt }` (TICKET-P6-009: `barcode` → `productId`, no legacy shape), flushed on mount, on every app foreground, and on pull-to-refresh. A flush attempt is not the same thing as the ratings list getting revalidated — an empty queue or a transient-only back-off sends no request at all (see below).

**Only ratings are queued, and that is deliberate.** A rating is owned by exactly one user and `POST /api/ratings` upserts on `(userId, productId)`, so replay is idempotent and last-write-wins is *correct* — the queued value is the user's latest intent and there is no server state that could disagree. Product submissions, edits and peer votes hinge on state that is invisible offline (the image plausibility gate, the one-pending-edit `409`, the self-vote `403`); those stay online-only.

| Behaviour | Rule |
|-----------|------|
| Collapse | Re-rating the same product replaces the queued item (original `queuedAt` preserved), so five slider fiddles cost one request. |
| Transient failure | `NetworkError`, 5xx, 401, 408, 429 → retry with exponential back-off from 30 s, capped at 30 min. A `NetworkError` stops the pass early — the rest of the queue would fail too. |
| Permanent failure | Any other 4xx → dropped, and the server's message is surfaced on the Home tab. Retrying a malformed request forever only hides it. |
| Optimistic UI | The queued rating is folded into the cached ratings list immediately and marked "not yet synced" on the Home tab and product screen; on success the server's version replaces it. |

**Connectivity detection.** No `@react-native-community/netinfo`. `AppState` foreground plus failure-driven retry covers the cases that matter without another native dependency; add it only if the UX proves sloppy in practice.

#### Keeping the ratings list in sync with the outbox

`GET /api/users/me/ratings` and a queued `POST /api/ratings` can resolve in either order, and the queued item is not necessarily a *new* rating — it can be a change to one the server already has. Whichever one of the two is still queued is the newer value, full stop; a `GET` landing concurrently is never a reason to prefer the server's answer over it.

- **`lib/offline/caches.ts#reconcileRatingsWithOutbox(serverRatings, queuedItems, previousCached)`** takes the outbox items themselves (`QueuedRatingIntent`, a structural subset of `OutboxRating`), not just their product ids. For every product still queued, its taste/comment/category decision is overlaid onto a base entry — the server's entry if it has one, else the previously-cached one, else — a cold start, or a cache that was lost or overwritten — a minimal entry built from the `products` cache (id/name/brand/image; `fallbackRatingBase`), which is enough to render. Only a product this device has never cached *anywhere* (server, ratings cache, or products cache) is dropped. Fields the queued item never decided this session (`categoryId`/`seedSlug` both omitted) pass through from the base untouched; an explicit `categoryId: null` clears it; a `seedSlug` not yet materialised shows as uncategorised; an existing-category id neither the cached entry nor the base can put a name to also shows as uncategorised rather than keeping whichever (wrong) category the base happens to have. Once a product is no longer queued, the server's entry passes through unchanged. Both `app/(tabs)/index.tsx`'s `fetchRatings` and `useMyRating`'s own cold-cache `GET` apply it, reading `peekOutbox()` and the previous list synchronously at the instant the response lands (not a value captured earlier) — this is what keeps a queued rating, new or changed, from ever being clobbered by a concurrent `GET`, regardless of which order the two settle in, and regardless of whether the queued item's own `POST` is still pending, retrying after a 5xx, or hasn't been sent yet.
- **`lib/offline/outbox.ts`'s `runFlush`** performs one more step whenever a flush synced or permanently dropped at least one item (never on a transient-only back-off, never on an empty queue — no extra request either way): it re-fetches `/api/users/me/ratings` once, reconciles it the same way — reading the previous list from **disk**, not the in-memory mirror, since this can run before any screen has read the ratings cache this process (a flush on mount or app foreground, ahead of the screen that would normally warm it) — and rewrites the ratings cache with the result. This lives in the outbox module itself — not in any particular screen's revalidation — so a synced rating's made-up local id/timestamp gets replaced with the real one, and a *dropped* rating reverts to the server's actual state (no longer queued, so the reconcile step above won't re-inject it), regardless of which screen, if any, is mounted when the flush happens. Per-item outcomes (synced / dropped / retry-with-backoff) are computed against the queue snapshot `runFlush` started with, but applied onto a **fresh re-read of the queue** afterwards, matched by intent (`sameIntent`) rather than by product id alone — a newer edit enqueued for the same product while its predecessor's request is still in flight is a different intent from the one that was attempted, so it passes through untouched instead of being overwritten by that stale request's outcome. The active user is captured once at the start of the pass and re-checked before every write and before each item is attempted; a session switch mid-flush stops the pass from sending further items and discards (rather than persists) that pass's own bookkeeping, so a synced rating or a rewritten queue can never land in the wrong user's namespace — the original user's on-disk queue is simply left as it was, to be retried (harmlessly, since `POST /api/ratings` upserts) next time they're active.

That revalidation writes straight to disk; a currently-mounted consumer still needs to notice without paying for a second request of its own. `useOutbox()` exposes a monotonic `ratingsVersion`, bumped exactly once per flush that changed anything server-side, and itself guarded against the same mid-flush user switch (captured in a ref, checked before the resulting `setQueued`/`setFailures`/`setRatingsVersion`). The Home tab watches it to call `useCachedResource`'s own `reseed()` — re-read the cache synchronously, no fetch. `useMyRating` does not use `useCachedResource` for the ratings list at all; it keeps its own state and reacts to `ratingsVersion` with the equivalent no-network re-peek, skipping only the exact value already current at the moment it mounted (a *later* bump, even starting from an already-nonzero baseline, still resyncs). No polling, no new pub/sub layer: one write, one version bump, one synchronous re-read.

Pull-to-refresh: `handleRefresh` drains the outbox **before** refreshing rather than racing the two (`Promise.all`), and always runs the refresh afterwards even if the flush itself rejects outright.

#### Self-healing while the app stays open (TICKET-P9-013)

None of the above notices a device that regains connectivity while simply sitting on a screen — no
background/foreground cycle, no pull-to-refresh. A queued rating stayed "not synced" and a "you're
offline" banner stayed up for however long the app remained in the foreground, with nothing watching
for the moment that stopped being true.

`hooks/use-outbox.tsx`'s `reportOffline(id, isOffline, onReconnect?)` is how a screen registers its own
"I'm currently showing offline" state under a stable id (and unregisters, by calling it again with
`isOffline: false`, on cleanup or the moment it stops being offline). While the app is active and
either something is queued or at least one screen is registered, a self-rescheduling `setTimeout` loop
(never a bare `setInterval`, which could let a slow request overlap the next tick — `pollRunningRef` is
belt-and-braces against that too) calls `flush()` every tick and, only while some screen is registered,
also `probeConnectivity(userId)` — `flushOutbox()` alone is a no-op against an empty queue, so a screen
with nothing queued but stale cached data would otherwise never be told connectivity came back. The
loop stops rescheduling the instant neither condition holds any more, so a fully-synced, fully-online
app makes zero requests here.

`isProbeBackoffError` is why the cadence isn't uniform: a plain `NetworkError` (still offline, or a
`fetch` that never reached the server) keeps the fixed `BASE_BACKOFF_MS` (30 s) cadence — growing a
half-hour-capped backoff on top of "no signal" would make the exact moment connectivity returns
(coming out of a tunnel) invisible for up to 30 minutes, the opposite of the goal. A `429`/`5xx` (the
server itself is struggling, not the user's connection) grows the same `backoffFor` curve the per-item
outbox retry already uses, so a struggling backend is not hammered every 30 s.

A successful probe additionally calls `clearOutboxBackoff()` — resets every queued item's
`nextAttemptAt` to 0, leaving `attempts` untouched — before an extra `flush()` in the same tick. A
rating that grew a backoff from an earlier `5xx`/`429` retry must not sit out the rest of that now-stale
delay just because reconnection happened to land mid-backoff; confirmed connectivity means "retry
everything now".

**Per-screen resources beyond the ratings list.** `ratingsVersion` only ever means "the ratings cache
was rewritten" — exactly right for the Home tab (which was already watching it for the outbox's own
post-flush revalidation, see above), but useless to a screen whose own resource is something else
entirely. A successful probe therefore also invokes every currently-registered id's `onReconnect`
callback, in the same tick as the extra flush:

| Screen | Registers as | `onReconnect` does |
|---|---|---|
| Home tab (`app/(tabs)/index.tsx`) | `home-ratings` | `reseed()` — the probe has already rewritten the ratings cache; `ratingsVersion` alone never moves when nothing was queued |
| Product screen (`app/(app)/product/[id].tsx`) | `product-<id>` | Re-runs its own `useCachedResource`'s `refresh()` — a real network re-fetch, since a ratings reseed does nothing for this screen's own cached product |
| GTIN resolver (`app/(app)/product/gtin/[gtin].tsx`) | `gtin-<gtin>` | Re-runs the lookup itself (the same `retry()` the "Try again" button already uses) — there is no stale value to reveal here at all, since the offline state means the lookup never ran; a banner-clear alone would have been wrong |

One shared mechanism, one registration map, an optional callback per id — not a second parallel
poller. The request budget stays frugal: nothing extra happens while a screen isn't registered, and
the probe itself is one lightweight request per tick, only while something is actually offline.

**A timer-leak race found while building this.** A consumer's `reportOffline(id, false)` unmount
cleanup is not guaranteed to run *before* `OutboxProvider`'s own unmount cleanup — observed, in
practice, to run *after* it when a screen and the provider unmount together (the whole tree tearing
down, e.g. in a test). That late call's `maybeSchedulePoll()` would schedule a fresh real timer with
nothing left mounted to ever clear it, leaking it for the rest of the process. A `mountedRef`, set
`false` in the provider's own unmount cleanup and folded into `shouldPoll()`'s guard, closes it.

### Anonymous ratings (TICKET-P8-003)

Anonymous ratings were never a storage problem — `POST /api/ratings` is guarded by `requireAuth` only, and Supabase anonymous sessions satisfy it, so they have always been stored server-side under the anonymous user id. `upgradeAccount` calls `updateUser` on the *existing* session, which keeps that id, so the ratings are already attached to the right user the moment the upgrade completes. **There is no migration step and none should be written.**

What was broken was durability (fixed by P8-001) and visibility. The gates that hid a guest's own ratings from them are gone: the Home tab lists them, with the sign-up prompt sitting *above* the list rather than replacing it, and the product screen pre-fills a guest's previous score. Every contribution gate is unchanged — `requireRegistered` still guards submissions, edits, verification votes and label extraction.

Upgrading to an email that already has an account fails at `updateUser` and leaves the ratings on the anonymous id; the upgrade screen surfaces `EMAIL_ALREADY_REGISTERED_MESSAGE` inline rather than Supabase's raw copy. Merging two existing accounts is explicitly out of scope.

**Guest wording correction (TICKET-P9-015).** The profile tab's guest subtitle used to read "Guest account — data is local only", and the Home tab's banner read "…so these ratings don't stay tied to this device →" — both false, since (as above) a guest's ratings are stored server-side the whole time. They now read "Guest account. Your ratings can only be reached from this phone." and "…so your ratings can be reached from more than this phone →" respectively: the real limitation is *access* (no credential to sign back in with elsewhere), not storage. The sign-out confirmation ("You will lose all your guest data. This cannot be undone.") is unchanged — that one is accurate, since signing out of an anonymous session with no linked email is unrecoverable from this device.

> Testing note: `lib/__mocks__/api.ts` is the manual mock behind a bare `jest.mock('@/lib/api')`. It keeps `ApiError` and `NetworkError` as real classes, because screens and `formatApiError` branch on `instanceof`. Tests that exercise the caches mock `expo-file-system/legacy` with an in-memory `Map` and call `setActiveCacheUser` / `__resetOfflineStoreForTests` in `beforeEach`.

## Web E2E: Playwright against a local Supabase

`npm run test:e2e` drives Expo web (`npm run web`, started by Playwright's `webServer`)
in headless Chromium. Both specs (`e2e/auth.spec.ts`, `e2e/scan-tab.spec.ts`) click
"Continue as Guest", so they need a real GoTrue that allows `signInAnonymously()`. They do
**not** need the hosted project, the API server, PostgREST or Storage: the app talks to
Supabase only through `supabase.auth`, and the Home tab renders without the API.

So the suite runs against a **local Supabase stack** defined by `supabase/config.toml`.
That file is the stock `supabase init` template (CLI 2.122.0) with one change,
`enable_anonymous_sign_ins = true`, and holds no secrets. CI's `e2e` job
(`.github/workflows/test.yml`):

1. installs the CLI with `supabase/setup-cli` (action pinned by commit, CLI pinned to
   `2.122.0`);
2. runs `supabase start --exclude …` **in the background**, overlapping `npm ci` and the
   Playwright install (it needs neither), and joins it in a "Wait for local Supabase" step
   that prints its output and fails on a non-zero exit or after 300 s. The exclude list keeps
   only Postgres (not excludable), `gotrue` and `kong`; the names come from that version's
   `supabase start --help`. `[realtime]` and `[storage]` are also `enabled = false` in
   `config.toml`, because `--exclude` does not stop the CLI running those services' schema
   migrations (it pulls both images to do so, ~30 s on a runner);
3. reads `API_URL` and `PUBLISHABLE_KEY` from `supabase status -o json`, checks both are
   non-empty and that GoTrue's `/auth/v1/settings` reports `external.anonymous_users: true`,
   and writes them to `$GITHUB_ENV` as `EXPO_PUBLIC_SUPABASE_URL` /
   `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY`. They must land before the test step,
   because Expo inlines `EXPO_PUBLIC_*` when the web server starts. The `sb_publishable_…`
   key is used rather than the legacy `ANON_KEY` JWT because it is the key type the app's
   variable names, and supabase-js accepts it;
4. runs the specs and uploads the Playwright report. There is no `supabase stop`: the
   hosted runner is discarded with the job.

The job runs only when a PR touches `bread-sheet-app/`, `supabase/` or the workflow file. A
`changes` job (`dorny/paths-filter`) gates every job in `test.yml` by area, and a push to
`main` runs all of them.

Each step fails the job with a named error rather than falling back to anything. The job
used to read a hosted project's URL and key from repo variables. When that free-tier
project became unreachable (from 2026-11-06), every branch failed at `home-screen`. Local
reproduction is in README.md § Web E2E.

## Native E2E: Android emulator + Maestro (TICKET-P9-003)

Playwright covers everything reachable through Expo web; the flows it structurally
cannot reach — camera, barcode scan, on-device OCR — are covered by Maestro against a
debug build on a headless Android emulator. `npm run test:maestro` is the single
entry point (`scripts/test-maestro.js`); the reviewer's test matrix runs it
conditionally for tickets whose diff touches camera/scan code.

The runner resolves **every** prerequisite up front — Android SDK (`ANDROID_HOME`,
else common install paths), a JDK in the **17–21** range (`JAVA_HOME`, then `PATH`, then
every `java` under `/usr/lib/jvm`, `/usr/lib64/jvm` and `~/.jdks`, then the Android Studio
JBR — version-checked so an out-of-range JDK is rejected here rather than 10–40 minutes
later inside Gradle), the Maestro CLI, and an AVD — then, and only then, boots and builds:

1. Boot the emulator headless
   (`-no-window -gpu swiftshader_indirect -camera-back virtualscene`) and wait for
   `sys.boot_completed`, pinning the serial of the emulator *it* started so every
   later `adb` call carries `-s` and cannot hit another attached device.
2. `expo prebuild` (when `android/` is absent) + `gradlew :app:installDebug`.
3. `adb pm clear` + `pm grant android.permission.CAMERA` — **after** the install,
   since both need the package to exist, and `pm clear` revokes runtime
   permissions so the grant must follow it.
4. Metro on :8081 with `adb reverse`, then `maestro test e2e/maestro`.
5. Teardown of the emulator and Metro's whole process group, on the failure path
   as well as the success path.

Flows (`e2e/maestro/`):

- `barcode-scan.yaml` — guest sign-in → Scan tab → camera UI live → scan → product
  screen.
- `manual-entry.yaml` — the camera-free manual-entry path (P6-006).

Both `launchApp` with `clearState: true`. The runner's `pm clear` gives a clean
slate *between runs*; `clearState` gives one *between flows*, which matters because
each flow signs in as a guest and the second would otherwise inherit the first's
persisted Supabase session and never see "Continue as Guest".

Both land on an assertion against the product/resolver screens' own testIDs
(`product-screen` / `product-not-found` / `product-offline` / `product-error` —
the latter three now live on the GTIN resolver, TICKET-P6-009), never against the
barcode string — `4006381333931` is also the manual sheet's `placeholder`, so a
text assertion stays satisfied when navigation never happened. A flow that can pass
vacuously is worse than no flow.

**Why the camera flow drives the scan with a deep link.** Maestro cannot control
what the emulator camera sees, so the pixel-decode step (CameraX → ML Kit) is the
one link in the chain an on-device test cannot drive. `scan.tsx` therefore has a
`__DEV__`-only seam: opening `breadsheet://scan?inject=<barcode>` feeds the exact
same `processScan` path the camera's `onBarcodeScanned` callback uses (validation →
navigation → product screen), so everything downstream of the decode is exercised
for real. The seam is dead in release builds. It consumes the param on arrival
(`router.setParams({ inject: undefined })`) and tracks that in a `useRef`, so a
re-focus cannot replay the scan — and, critically, the pending scan is **not** torn
down by the effect cleanup that param change triggers. Clearing it there is a
self-cancelling scan: `setParams` → `inject` changes → cleanup → `clearTimeout` →
the injected scan never navigates. The timer is cleared on unmount only.

**Environment overrides:** `MAESTRO_AVD` (a name that doesn't exist is a hard error
listing the ones that do), `MAESTRO_FLOW`, `MAESTRO_METRO_PORT`,
`MAESTRO_SKIP_ENV_CHECK=1`, `MAESTRO_PREREQS_ONLY=1` (resolve prerequisites and exit
0 — a one-second "can this machine run the suite?" check instead of finding out
mid-build), the `MAESTRO_*_TIMEOUT_MS` budgets, and `MAESTRO_INSTALL=1` to opt **in**
to the runner installing the Maestro CLI via `curl … | bash`. That install is
opt-in, not opt-out: piping a remote script into bash is a supply-chain surface, so
by default the runner fails and prints the command for you to run.

**Reusing the debug APK:** `MAESTRO_APK=<path>` installs a prebuilt debug APK and skips
`expo prebuild` and Gradle. It is resolved with the prerequisites, and a missing file, or
an APK without native libraries for the AVD's ABI, is a hard error rather than a silent
rebuild. `MAESTRO_APK_OUT=<path>` copies the APK there, but only after `assembleDebug` and
its existence check both succeeded, so a failed build can't escape. This works because a
debug build doesn't embed the JS bundle: the app loads it from Metro, so the APK depends
only on the native inputs. CI (`test-native-e2e.yml`) keys an `actions/cache` entry on
`@expo/fingerprint` for Android (autolinked native modules, config plugins, `app.json`,
icons, `package.json` scripts; JS-only dependencies excluded) plus the runner script's hash
and the ABI. A PR that only changes JS restores the APK and skips ~9 of the job's ~13
minutes, including the Gradle cache restore. A miss builds as before and saves the APK even
when a flow fails. No `EXPO_PUBLIC_*` value is in the APK (Metro inlines them into the JS),
so a cache entry holds no secret.

`scripts/test-maestro-wiring.test.js` guards all of this from jest — the npm script
string, the runner's syntax, flow structure (app id, `clearState`, testID-based
landing assertions), plus regression tests on the runner's exported helpers (AVD
discovery works with no cmdline-tools installed; `adb devices` parsing) and
structural guards for the defects that stopped it completing a run (the Gradle step
is awaited, adb state calls follow the install, children are spawned onto a real
file descriptor rather than a not-yet-open `WriteStream`).

**Prerequisites** differ from `npm run test:e2e`, which runs against a local stack (see
above). These flows look up a product, so they need the deployed dev API plus the hosted
Supabase project it trusts, for guest sign-in + product lookup, supplied **either** by exporting
`EXPO_PUBLIC_SUPABASE_URL` and `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY` in the
environment **or** via `bread-sheet-app/.env`, checked in that order. The
environment route is there so a machine running the agentic dev team never has to
park a credentials file inside a worktree agents can read — these two values are
config rather than secrets (`EXPO_PUBLIC_*` is inlined into the client bundle,
which is why CI passes them as repo *variables*), but the same worktree habit
applied to `server/.env` would be handing over `GEMINI_API_KEY`. Metro inherits the
runner's environment, so exported values need no further plumbing. Exporting only
one of the two is a hard error rather than a silent mix with the file. Plus a JDK in the **17–21** range, an
Android SDK with a system image and an AVD, and the Maestro CLI; the first Gradle
run downloads dependencies and can take 10–40 minutes. AVDs are discovered with
`emulator -list-avds`, which every SDK has — *not* `avdmanager list avd`, which
lives in cmdline-tools that plenty of Android Studio installs lack; `avdmanager` is
used only to **create** one. The JDK bound is a *range*, not a minimum, and that
matters on a rolling-release distro: measured against this project (Gradle 9.3.1,
RN 0.86), JDK 26 fails AGP's `JdkImageTransform` on every library module plus both
CMake configure tasks, and JDK 25 still fails the CMake tasks on the JDK 24+
restricted-native-access rule. A floor-only check accepted JDK 26 and spent 10m35s
on a build that could not succeed. `MAESTRO_MAX_JAVA` raises the ceiling if a newer
AGP supports it. On a machine missing a prerequisite the runner names
exactly which one and how to fix it (exit 2).

### Apple Silicon (macOS/arm64) support

The runner follows the host's own architecture rather than assuming the CI/Linux default —
`abiForArch(os.arch())` maps `arm64` → `arm64-v8a`, `x64` → `x86_64`; `defaultSystemImage()` and
`installedSystemImages(sdk, abi)` both key off that result (`HOST_ABI`), so an Apple Silicon
Mac installs/discovers `system-images;android-35;google_apis;arm64-v8a` and never reaches for an
x86_64 image that would only run there under Rosetta. `MAESTRO_SYSTEM_IMAGE` still overrides
either default outright. **JDK discovery** gained macOS-specific sources, tried in addition to
(not instead of) `JAVA_HOME`/`PATH`/the existing Linux `/usr/lib/jvm` scan: every entry under
`/Library/Java/JavaVirtualMachines` (the `.jdk` bundle layout —
`<name>.jdk/Contents/Home/bin/java`, not the flat `<name>/bin/java` of `/usr/lib/jvm`), every
Homebrew `openjdk`/`openjdk@<N>` formula under `/opt/homebrew`, `/usr/local` and
`~/.homebrew` (`libexec/openjdk.jdk/Contents/Home/bin/java`), and `/usr/libexec/java_home -V`'s
own JVM registry (parsed by `parseJavaHomeDashV`, since that's a subprocess call rather than a
filesystem read and so isn't part of the pure candidate list below). The same 17–21 range check
(`isUsableJavaMajor`) applies to every candidate regardless of source — Android Studio's bundled
JBR or a Homebrew `openjdk` default can easily be newer than AGP supports, same as on Linux.
`resolveAndroidSdk()` also tries `~/Library/Android/sdk` (Android Studio's macOS default) ahead
of the Linux `~/Android/Sdk` path. The emulator's `-gpu` boot flag follows platform too
(`gpuModeForPlatform`): `swiftshader_indirect` (pure software rendering — correct for a
GitHub-hosted runner with no GPU) on Linux, `auto` on macOS — expected to let the emulator pick
its own best headless-capable backend on real hardware instead of forcing software rendering onto
a host that has a GPU to offer, though that expectation about the emulator's own `auto` behaviour
has not been confirmed against a real boot; `MAESTRO_EMULATOR_GPU` overrides either regardless.

All of this is structured as pure decision functions taking `platform`/`arch`/`homedir` (and, for
the filesystem-scanning ones, an injectable `fsImpl`) rather than reading `os`/`fs` directly —
`abiForArch`, `defaultSystemImage`, `androidSdkCandidates`, `macJvmCandidates`,
`homebrewJavaCandidates`, `javaCandidateList`, `gpuModeForPlatform` — so macOS-arm64, a Mac with
no JDK installed at all, and Linux x64 are each exercised directly from `jest`
(`scripts/test-maestro-wiring.test.js`) without needing the hardware in question. **Unverified
end-to-end:** this was written and unit-tested on a Linux machine with no Android SDK available
at all, so it has not been exercised against a real Android Studio install, a real
`/usr/libexec/java_home`, or a real arm64-v8a emulator boot. See README.md § Native E2E for the
exact commands to verify on the Mac itself.

### Reusing an already-running emulator

A developer running this on a Mac normally already has an emulator open — started by hand from
Android Studio, since this script cannot assume cmdline-tools or "the right AVD" exist there the
way CI's image guarantees. `listBootedEmulatorSerials(sdk)` (filtered to `emulator-*` serials
only — a physical phone's serial never matches that prefix, so one is never a candidate, with or
without `sys.boot_completed`) finds any already-booted emulator, and `decideEmulatorReuse({
bootedSerials, explicitAvdRequested, explicitSerial })` is the pure decision, returning one of four
shapes: `{ mode: 'boot' }` (nothing running, or `MAESTRO_AVD` was set — naming an AVD is a request
for *that* AVD, which already opts `ensureAvd()`'s own "fall back to whatever AVD exists" out, and
does the same here), `{ mode: 'reuse', serial }` (exactly one candidate — either the sole booted
emulator, or `MAESTRO_SERIAL` matched one of several), `{ mode: 'ambiguous', serials }` (more than
one emulator booted and `MAESTRO_SERIAL` wasn't set to pick among them — the run fails rather than
guessing which one to install onto and clear app data on), and `{ mode: 'serial-not-found', serial
}` (`MAESTRO_SERIAL` named something not currently booted). `main()` additionally short-circuits
an `explicitAvdRequested` case before `ensureAvd()`/`waitForBoot()` would otherwise spend the full
boot timeout on it: `avdNameOfRunningDevice(sdk, serial)` (`adb emu avd name`) is checked against
every already-booted serial, and a name collision with `MAESTRO_AVD` fails immediately with a hint
(use `MAESTRO_SERIAL=<serial>` instead, or stop that emulator first) rather than waiting out
`BOOT_TIMEOUT_MS` only to find the AVD can't be started twice.

On reuse, the target ABI is read straight off the live device (`abiFromRunningDevice` → `adb shell
getprop ro.product.cpu.abi`) rather than an AVD config file on disk, since the AVD that produced it
isn't necessarily one this script knows anything about; `ensureAvd()`/`bootEmulator()` are skipped
entirely, and only the debug APK still gets built (unless `MAESTRO_APK` supplies one) and
installed. This is accepted identically for a Play Store–enabled system image (Android Studio's
default recommendation, and the owner's actual running device in practice) as for a
`google_apis`-only one — reuse never inspects which kind of image produced the device, only that
it answers as a booted `emulator-*` serial. The two only differ in things this script doesn't
touch: a Play Store image's own on-screen keyboard/IME can behave slightly differently from
`google_apis`'s during the flows' text-input steps (the reason `ensureAvd()` deliberately excludes
Play Store images when it has to *create* one itself — a fresh AVD needs predictable IME
behaviour; a reused one is whatever the user already had running).

Installing onto a reused emulator every run also **clears BreadSheet's own app data**
(`installDebugApk` → `adb shell pm clear <package>`, after the install) so each run starts
logged-out — nothing else on that emulator is touched. If the emulator already has an **EAS
preview/production** build of BreadSheet installed, the plain `adb install -r` fails with
`INSTALL_FAILED_UPDATE_INCOMPATIBLE`/"signatures do not match" (a preview/production build is
signed with a different keystore than this debug build, and Android refuses to install over a
differently-signed package); `installDebugApk` recognises that specific failure
(`SIGNATURE_MISMATCH_INSTALL_FAILURE`) and raises a dedicated error naming the exact
`adb -s <serial> uninstall <package>` command to run — the script never issues that command
itself, on a reused emulator or otherwise.

The flip side is `teardown()`'s `startedEmulator` flag: `adb emu kill` only runs when this
script itself booted the emulator (`startedEmulator = true` in every branch that calls
`bootEmulator()`; reuse never sets it). A reused emulator is left running exactly as the user
left it, whether the flows passed, failed, or the run died partway through — this is enforced by
`finishOnce()` (see below) unconditionally calling `teardown()` with that flag, the same path that
already guaranteed Metro's process group always gets killed. When `startedEmulator` is false,
`teardown()` additionally runs `adb reverse --remove tcp:<METRO_PORT>` on the reused serial — the
port-forward Metro needed is this script's to clean up even though the emulator itself isn't.

### qa-output capture

Every run — pass, fail, or interrupted — writes a readable record to
**`qa-output/<timestamp>/`** at the *repo root* (a sibling of `bread-sheet-app/`, `server/` and
`terraform/`, gitignored there, not inside the app package): Maestro's own screenshots + view
hierarchies, its JUnit report, this runner's own `logs/emulator.log` + `logs/metro.log`, and a
`summary.json` built by `collectQaOutput()`. It is written exactly once per invocation, by
`finishOnce()` — a `didFinish`-guarded function reached either from `main`'s normal `finally`
block (the run completed, however it went) or from a `SIGINT`/`SIGTERM` handler (`onSignal`,
registered once near the top of `main`) — so a run that gets interrupted still leaves a record
(`exitCode: 130`/`143`) instead of silently vanishing, and a *second* signal or an error inside the
`finally` block can't write it twice or race `teardown()`. `finishOnce()` probes the API level off
the live device (`probeApiLevel`) **before** calling `teardown()`, since killing the emulator makes
its serial unreadable afterwards — the order is load-bearing, not incidental.

Two guards specifically target stale results — a crashed run reporting *yesterday's* passes.
First, `main` deletes any pre-existing `maestro-report.xml` immediately before invoking Maestro, so
`collectQaOutput()` finding one afterwards always means this run produced it. Second, Maestro's own
screenshots are only copied from its `~/.maestro/tests/<run>/` directories whose **mtime** is at or
after a timestamp (`maestroRunNotBefore`) captured right before Maestro was invoked, and only when
`ranFlows` is true — a run that crashed before Maestro ever started, or before it got far enough to
write anything new, copies nothing rather than a previous run's screenshots. Log files
(`logs/emulator.log`/`logs/metro.log`) are opened in truncate (`'w'`), not append, mode per run, and
`resetArtifactLogs()` additionally blanks both at the very start of `main` — covering the reuse
case, where `bootEmulator()` (and so the first `openLogFd` call) never runs at all, but a stale
`emulator.log` from a previous invocation could otherwise still be sitting there.

`summary.json` carries Node/Maestro/Java versions, host `platform`/`arch`, the AVD label (`reused:
<serial>` on a reused emulator, the created/supplied AVD name otherwise)/ABI/API level/
`reusedExistingEmulator`, `ranFlows`, `exitCode` (always the process's real exit code — `130`/`143`
on a signal, not a generic non-zero), and per-flow pass/fail parsed out of the JUnit XML by a small
hand-rolled `parseJUnitFlowResults` (no XML dependency for one small, fixed shape; a `status`
attribute, where the report carries one, is checked explicitly so a *skipped* flow is never
reported as a pass just because it has no `<failure>`/`<error>` child). The object is built from an
explicit, fixed key set — not a spread of anything — which is what makes `summary.json` the **one**
file in `qa-output/` guaranteed free of env values, tokens, or a raw command line; the copied
`logs/` and `maestro-report.xml` are raw tool output and are not scrubbed. `collectQaOutput()` is
wrapped in its own try/catch, so a problem writing qa-output (a full disk, a permissions issue) can
never mask the run's real exit code or crash a passing run; its filesystem roots
(`outputRoot`/`maestroTestsRoot`/`artifactsDir`/`junitReportPath`) are all injectable parameters
specifically so `scripts/test-maestro-wiring.test.js` can exercise it against temp directories and
never touch the real repo's `qa-output/` or the real `~/.maestro/tests` during `npm test`.
**Unverified:** the `--format junit` flag's effect on Maestro's live console progress output has
not been observed against a real Maestro CLI install; the run's exit code is unaffected either way,
since that always reflects Maestro's own process exit status. Reuse, a fresh own-boot, a mid-run
`SIGINT`, and a simulated-`darwin`/`arm64` process have all been exercised against a fake
SDK/`adb`/Maestro harness (not part of this repo) to confirm the end-to-end wiring above; none of
that substitutes for a real device or a real Mac.
