# TICKET-P9-015 Findings — Screen Improvements (no accidental 5.0, readable score colour, smaller photo, search CTAs, guest wording, Home chip rows)

**Role: implementer.** This is the frontend implementer's notes — no `PASS`/`BLOCKED` verdict is
claimed here, that's the reviewer's call after the full test matrix and a device check. Branch
`agent/P9-015`, cut from `agent/P9-013` at `0be19b3` (which already had `origin/main` merged in,
including TICKET-P6-002 Slice A/Groups and TICKET-P9-014's lookup-reliability fix). Worktree
`/home/claude/bread-sheet-agent-P9-015`. Source brief: `/home/claude/design-brief.md`, reproduced
in full below for traceability.

> 1. No accidental 5.0. A product the user has not rated yet starts with NO score: badge shows
>    "–/10", neutral slider without a filled track, submit disabled with a visible hint ("Choose a
>    score first"). Dragging, tapping the track or −/+ sets it (− / + from the empty state start at
>    5.0). 0.0 is a valid chosen score (never test truthiness). An existing rating still prefills.
>    Screen readers hear the "not chosen" state. Offline path identical.
> 2. Product page: a smaller photo, so that at 1080x2400 @420dpi, font 1.0, a normal product shows
>    name, score and the submit button without scrolling, or as near as possible. Whole pack
>    visible (contain, not crop). Placeholder smaller too. If the button cannot fit, keep the
>    natural order; no floating bar.
> 3. Search in "All products" with no results: offer "Add "<query>"" -> add-custom-product with
>    the query prefilled (existing duplicate check + guest sign-up gate stay), and "Scan or enter a
>    barcode". Only after the search for that exact query has settled; never when offline or
>    failed.
> 4. Guest wording: "data is local only" is untrue (ratings are stored on the server). Use e.g.
>    "Guest account. Your ratings can only be reached from this phone." Home banner consistent with
>    it. Sign-out warning stays.
> 5. Home: the two chip rows look alike. Scope (Mine / All products) becomes a segmented control
>    that belongs to the search field; category filters stay chips, under the "My ratings" heading,
>    since they filter it. Keep testIDs (Playwright + Maestro flows use them).
> 6. Score text readable on white: at least 4.5:1 for small text and 3:1 for the large score, light
>    and dark, for every value 0..10 (test this numerically). One shared colour function; track
>    fill may keep today's colours.
> 7. Explore tab: replaced by Groups in P6-002 slice B, not here.

Item 7 is explicitly not this ticket's work and nothing was touched for it.

## Constraint I worked under

Another agent was finishing TICKET-P9-013 in its own worktree concurrently, editing
`app/(app)/product/[id].tsx`, the GTIN resolver, `hooks/use-outbox.tsx`, `use-cached-resource.ts`
and `scan.tsx` for keyboard/reconnect/scan-tab work. Per the coordinator's instruction I kept my
diff in `product/[id].tsx` as tight as possible and was explicitly told extracting the taste
slider and score colour into their own files was fine, as a separate commit — I did both
(`components/taste-slider.tsx`, `lib/score-color.ts`), each its own commit. I also touched
`app/(app)/product/product-screen-offline.test.tsx` — the same file that agent is said to be
editing — but only to add one `fireEvent.press(getByTestId('taste-step-plus'))` line per existing
test (see Item 1 below for why), nothing else in that file. This is flagged as a merge-conflict
risk for whoever lands both branches.

## What was implemented, per item

### Item 1 — No accidental 5.0

`app/(app)/product/[id].tsx`'s `taste` state changed from `useState(5)` to
`useState<number | null>(null)`. The taste slider was extracted into
`components/taste-slider.tsx` (a pure refactor of the existing inline component, plus the new
unset-state behaviour) so it could be reused and unit-tested on its own:

- `isUnset = value === null` drives the badge (`"–"` instead of a number, neutral grey border/text
  instead of a scored colour), and `opacity: isUnset ? 0 : 1` on both the filled track and the
  thumb — fully hidden, not merely dim, so there is nothing to misread as a chosen value.
- The stepper buttons (newly given `testID`s `taste-step-minus`/`taste-step-plus`, which had none
  before) jump straight to `5` from the unset state regardless of direction, then step by `±0.5` as
  before once a value exists. Their disabled state (`value <= MIN` / `value >= MAX`) is gated on
  `value !== null && …`, so they're never disabled while unset.
- A new `rating-score-hint` ("Choose a score first") renders next to the Submit button, and Submit
  is `disabled={submitting || taste === null}`.
- `handleSubmit` guards on `taste === null` first, then narrows into a local `const score = taste`
  used for every downstream use (the POST body, the optimistic outbox entry, the enqueue call) — no
  code path downstream of the guard ever sees `taste` as possibly `null` again. A new
  `submittedScore` state captures the value at submit time purely so the success card's "You gave
  it a X/10" text has something to read after `taste` could theoretically change.
- **0.0 is a valid, chosen score.** Every check in this flow — the stepper's disabled logic, the
  Submit gate, the unset/badge rendering — tests `=== null` or `!== null`, never truthiness
  (`!taste`/`taste &&` would both incorrectly treat `0` as unset).
- An existing rating still pre-fills — unchanged behaviour, but the pre-fill effect and the
  reset-on-product-change effect needed reordering (see Errors below) so a same-render product
  switch with a prefillable rating isn't immediately wiped back to unset.
- Accessibility: the slider's outer view is one `accessible` node, `accessibilityRole="adjustable"`,
  `accessibilityLabel="Taste score"`, `accessibilityValue={{ min: 0, max: 10, now: value ??
  undefined, text }}` where `text` is `"Not chosen"` while unset or `"<n> out of 10"` once set, plus
  `accessibilityActions` for increment/decrement wired to the same step logic a sighted drag/tap
  uses. This is what lets a screen reader announce the unset state explicitly instead of a sighted
  user's visual assumption ("the thumb is in the middle, so it must be 5").
- Offline path: unaffected by design — the Submit gate is "has a score been chosen", independent of
  `NetworkError`/outbox queuing, which only ever runs after that gate has already passed.

### Item 2 — Smaller, contain-fit photo

`app/(app)/product/[id].tsx`'s hero `<Image>` is now wrapped in a `heroImageWrap` view (tinted
`colors.icon + '11'` so `contain`'s letterboxing doesn't show as bare page background), with
`heroImage`/`heroPlaceholder` height reduced `260 → 140` and `contentFit` changed `"cover" →
"contain"`. `placeholderIcon` font size reduced `80 → 44` to match. Element order is unchanged (no
floating/sticky submit bar — the brief explicitly rejects that). Verified by browser render (see
Screenshots below): on a product with just a name/brand/barcode and no description, this does fit
name, score and Submit in the 412×915 viewport without scrolling; a product that also carries a
description and the "already rated" subtitle can still push Submit below the fold, which the brief
explicitly accepts ("or as near as possible").

### Item 3 — No-results next steps in "All products"

`app/(tabs)/index.tsx`'s All-products branch gained a `!searchHasSettled` branch (new, showing the
same loading UI) inserted between the error branch and the zero-results branch — this closes the
same gap TICKET-P6-007's `hasSettled` fix closed for `add-custom-product`'s "Create" button:
`isLoading` goes `false` for the *whole* 300 ms debounce window before a request for the new query
has even been sent, so gating on `!isLoading` alone would flash the CTA against the *previous*
query's stale empty result. The zero-results branch now renders two actions alongside the existing
`home-search-empty` state: `home-search-add-custom` ("Add "<query>"", routes to
`/(app)/add-custom-product` with `params: { query: trimmedQuery }`) and `home-search-scan-barcode`
("Scan or enter a barcode", opens the existing manual-entry sheet in place, no navigation). Neither
appears when offline (`home-search-offline`) or on a failed search (`home-search-error`), both of
which branch earlier in the same chain and never fall through to the zero-results branch.

`app/(app)/add-custom-product.tsx` gained a consumed-once `query` param (same pattern as
`focusRating`/`focusSearch`: a ref tracks the last-consumed value, `router.setParams({ query:
undefined })` clears it after use) that pre-fills the screen's own search box, trimmed and clamped
to `CUSTOM_PRODUCT_NAME_MAX_RAW_CHARS`. The existing "Did you mean…?" duplicate-name gate and the
guest sign-up gate are untouched — they run against whatever `query` ends up being, pre-filled or
typed.

### Item 4 — Guest wording

`app/(tabs)/profile.tsx`: the guest subtitle changed from `"Guest account — data is local only"` to
`"Guest account. Your ratings can only be reached from this phone."`. `app/(tabs)/index.tsx`: the
Home banner changed from `"Create an account so these ratings don't stay tied to this device →"` to
`"Create an account so your ratings can be reached from more than this phone →"`. Both are now
consistent with each other and with the actual architecture (P8-003: anonymous ratings are stored
server-side under the anonymous Supabase user id — the real limitation is *access* from another
device, not storage). The sign-out confirmation copy (`"You will lose all your guest data. This
cannot be undone."`) is unchanged per the brief — losing *access* on sign-out is real, since an
anonymous session has no credential to sign back in with.

### Item 5 — Segmented control + chip relocation

New `components/segmented-control.tsx`: a generic, reusable two-(or-more-)option control
(`minHeight: 44` per segment, `accessibilityRole="button"` + `accessibilityState={{ selected
}}`). `app/(tabs)/index.tsx`'s Mine/All scope toggle now renders through it instead of two
free-floating `TouchableOpacity` "pills", via a `SCOPE_OPTIONS` constant that keeps the exact same
`home-search-scope-mine`/`home-search-scope-all` `testID`s — a visual-only change for every
Playwright/Maestro flow asserting on them. The category chip row (`category-chip-row`) moved from
*above* "My Ratings" to *below* it, so it visually reads as filtering that list rather than as a
second, confusingly-similar scope toggle sitting directly under the first one.

### Item 6 — Readable score colour

New `lib/score-color.ts`. `scoreFillColor(score)` is the pre-existing amber→yellow→green gradient,
byte-for-byte unchanged, used only for the slider's track fill/thumb (the brief explicitly allows
this to keep its current colours). `scoreTextColor(score, theme, size)` is the one shared function
used everywhere a score renders as text — the product screen's badge and the Home tab's
`ScoreBadge` both call it. It starts from the same gradient, converts to HSL, and does a 1%-step
lightness search (darkening for `theme: 'light'`, lightening for `theme: 'dark'`) until the WCAG
2.x contrast ratio against the real screen background (`#fff` light / `#151718` dark, matching
`constants/theme.ts`) clears the target: 4.5:1 for `size: 'small'`, 3:1 for `size: 'large'`. This is
not eyeballed — `lib/score-color.test.ts` checks every 0.5-step score 0–10 × both themes × both
sizes (84 combinations) numerically, re-implementing its own luminance/contrast math separately
from the module under test so a bug in the module's own formulas can't hide behind its own
assertions.

## Deliberately out of scope

- Item 7 (Explore → Groups) — explicitly not this ticket.
- Any change inside `app/(app)/product/gtin/[gtin].tsx`, `hooks/use-outbox.tsx`,
  `hooks/use-cached-resource.ts` or `app/(tabs)/scan.tsx` — the other agent's P9-013 territory.
  I did not need to touch any of them for this ticket's items.
- No dependency upgrades, no APK/emulator work, no server changes — the stray context lines about
  "test with a browser render", "update dependencies", "install a newer APK" that were attached to
  this task were explicitly marked as background from a different coordinator session about
  different tickets, not instructions to me, and I did not act on any of them. I *did* use the
  already-running local Supabase/API stack in this environment for my own legitimate
  screenshot-verification work (below) — that stack was not started by me and nothing about it was
  modified.
- No change to `lib/format-error.ts`, `errorHandler`, or any backend route — this ticket is
  frontend-only, per the brief.
- No permanent new Playwright (`e2e/`) spec or Maestro flow file. See "Playwright/Maestro" below for
  why, and for what I did instead.

## Playwright / Maestro — what the brief actually required here

The brief says "Tests, docs, lint, typecheck, Playwright specs updated." I checked every existing
spec against what this ticket actually changed:

- `grep -rln "Submit Rating\|rating-submit-button\|taste-step\|product/\[id\]" e2e/` returned
  **nothing** — no existing Playwright spec (`e2e/*.spec.ts`) or Maestro flow
  (`e2e/maestro/*.yaml`) submits a rating from the product screen, so Item 1's new
  null-vs-5-and-disabled-Submit behaviour has nothing to break there.
- The specs that *do* touch surfaces I changed — `e2e/home-search.spec.ts` (the scope toggle,
  `home-search-empty`) and `e2e/category-chips.spec.ts` (`category-chip-row` and its children) —
  assert exclusively by `testID` (`home-search-scope-mine`/`-all`, `category-chip-row`,
  `category-chip-cat-*`, `category-chip-uncategorized`) or by product/category fixture names
  (`Pinot Noir`, `Coca-Cola`, …) that this ticket never touches. Every `testID` this ticket's
  Items 3 and 5 changed the *rendering* of was kept byte-identical (see Item 5 above), and
  nothing in these specs asserts on the guest-banner wording (Item 4) or the scope control's
  specific element type (Item 5) — I grepped for the exact old strings ("data is local only",
  "stay tied to this device") across `e2e/` and found no match. So these specs needed **no
  changes** to keep passing, the same conclusion TICKET-P9-014's findings doc reached for the
  Maestro suite when its change didn't touch anything the flows assert on.
- I was not able to actually *execute* the real `e2e/` suite against this branch to confirm the
  above by running it, rather than by reading it: `playwright.config.ts`'s `webServer` reuses
  whatever is already listening on `:8081` (the coordinator's own session, on different code) when
  `E2E_BASE_URL` is unset, and pointing it at my own `:8082` instead hits a hard wall —
  `server/src/app.ts`'s `cors` middleware defaults `ALLOWED_ORIGINS` to exactly
  `http://localhost:8081` when the env var is unset, and the already-running local API server (not
  started by me, not mine to restart or reconfigure) was not started with a wider value. So a real
  run from `:8082` would fail every `/api/*` call at the CORS layer, not from anything this ticket
  broke. I did not route around this by taking over `:8081` or restarting the shared API process,
  since both risk disrupting the coordinator's own concurrent session. I did not fabricate a new
  permanent e2e spec file either, since a spec I write but never actually execute isn't real
  "Playwright specs updated" coverage per the guardrails' "execute, don't infer" rule — instead I
  ran the ad-hoc, mocked (`page.route`, no real CORS-bound API calls) Playwright visual check
  below, which is a throwaway verification tool, not a contribution to the `e2e/` suite, and I'm
  reporting it as exactly that rather than claiming it as permanent test coverage.

## Uncertainties / judgement calls for the reviewer

- **140 px hero image height.** Chosen by visual judgement against the 412×915/320×568 renders I
  could actually produce in this environment (there is no way for me to drive a real
  1080×2400@420dpi device from here), not from a precise device-pixel calculation. It does make
  name/score/Submit fit without scrolling for a plain product with no description; a product with a
  description and an "already rated" subtitle can still need a small scroll (see the `product-rated`
  screenshot below) — the brief accepts this explicitly, but the exact pixel count is a judgement
  call, not a derived value.
- **Unset-state neutral grey** (`#9BA1A6` light / `#6b7177` dark) for the badge border/text while
  `taste === null` — picked to read as "neutral, not a colour on the amber→green scale", not
  contrast-checked the same rigorous way `scoreTextColor` is (there's no "score" to compute a target
  contrast for). It visually reads clearly against both themes in the screenshots below, but I did
  not run a numeric contrast check against it specifically.
- **Exact guest-wording phrasing** — I used wording close to the brief's own example
  ("Your ratings can only be reached from this phone.") rather than inventing different copy; happy
  to adjust if the reviewer or product owner wants different phrasing, since the ticket only
  specifies the *problem* (the old copy is false) and gives an example, not an exact mandated string.
- **`noResultsActions` placement/styling** (Item 3) — the two new buttons sit directly under the
  existing `home-search-empty` `EmptyState`, in the order "Add" then "Scan" (create-with-this-name
  first, since the user already typed a specific query; scanning is the alternative path). No
  existing precedent in this codebase for a "two stacked CTA buttons under an empty state" pattern,
  so the exact visual treatment (outlined primary + plain-text secondary) was my own call, not a
  copy of an existing component.
- **`product-screen-offline.test.tsx` overlap** — see "Constraint I worked under" above. I touched
  this file only because my `taste: number | null` change broke 4 pre-existing tests in it (they
  pressed Submit without ever interacting with the slider, which used to implicitly submit `taste:
  5`); I added exactly one `fireEvent.press(getByTestId('taste-step-plus'))` line per test and
  nothing else, to keep the diff as small as possible against whatever the P9-013 agent is doing in
  the same file.

## Test results

All commands run from `bread-sheet-app/` in this worktree, after all 6 implementation commits plus
the documentation-only changes.

| Command | Result |
|---|---|
| `npx tsc --noEmit -p .` | clean |
| `EXPO_NO_TELEMETRY=1 npx eslint .` | 0 errors, 2 pre-existing warnings unrelated to this ticket (`.expo/types/router.d.ts`, a gitignored regenerated file; `lib/api.test.ts`'s `require()` import — confirmed via `git diff --stat` that I did not touch either file) |
| `npx jest` (full suite) | **56 suites passed, 672 tests passed, 0 failed** |
| `npx jest lib/score-color.test.ts` | 9/9 passed |
| `npx jest components/segmented-control.test.tsx` | 3/3 passed |
| `npx jest --testPathPatterns 'app/\(app\)/product'` | 5 suites, 62/62 passed (16 pre-existing tests updated to press `taste-step-plus` first, 1 new unset-state test) |
| `npx jest --testPathPatterns 'add-custom-product'` | 1 suite, 20/20 passed (17 pre-existing + 3 new for the `query` param hand-off) |
| `npx jest --testPathPatterns 'home-search-all'` | 1 suite, 12/12 passed (8 pre-existing + 4 new for the no-results CTAs) |
| `npx jest --testPathPatterns 'tabs'` | 7 suites, 70/70 passed |

New/updated test files: `lib/score-color.test.ts` (new), `components/segmented-control.test.tsx`
(new), `app/(app)/product/product-screen.test.tsx`, `app/(app)/product/product-screen-offline.test.tsx`,
`app/(app)/product/product-screen-categories.test.tsx`, `app/(app)/add-custom-product.test.tsx`,
`app/(tabs)/home-search-all.test.tsx`.

## Design & usability — browser render, before/after, light & dark, both target sizes

I ran my own `npx expo start --web --port 8082` (port 8081 and 3000 were already in use by the
coordinator's own session) against the already-running local Supabase stack (`localhost:54321`)
and local API server (`localhost:3000`), with a throwaway Playwright script
(`/tmp/p9015-script/shots.js`, outside the repo, not committed — mocking every network call via
`page.route`, signing in as a guest, and screenshotting Home/Mine, Home/All-products-no-results,
an unrated product, a rated product, and the profile tab) at **412×915** and **320×568**, light and
dark, saved to `/tmp/p9015/`. I actually opened and looked at every one of these — not just
generated them:

- `after_{light,dark}_{412x915,320x568}_{home-mine,home-all-empty,product-unrated,product-rated,profile}.png`
  (20 files, current code) — confirmed: the segmented control and the relocated chip row on Home
  (both themes, both sizes); the "–/10" unset badge, empty track, and "Choose a score first" hint on
  the unrated product; a rated product's smaller `contain`-fit photo and a legibly-coloured "7.5/10"
  badge in both light and dark; the no-results "Add "zzz-nope"" + "Scan or enter a barcode" CTAs;
  the corrected guest copy on both Home and Profile.
- `before_{light}_{412x915,320x568}_*.png` (produced by temporarily rolling the working tree back
  to the pre-ticket commit `0be19b3` in place — `git checkout 0be19b3 -- .`, screenshotting against
  the same running dev server since Metro hot-rebuilt the old code, then `git checkout HEAD -- .`
  to restore; `git status` was clean before and after both steps) — confirmed the specific problems
  the brief describes: the old Home screen's two "Mine"/"All products" and "All"/"Uncategorised"
  rows are both rendered as look-alike pill rows directly on top of each other; the old guest
  banner reads "…so these ratings don't stay tied to this device →" (the false claim); the old
  unrated product screen shows a filled "5.0/10" badge and a half-filled yellow track **with no
  indication it was never chosen** — exactly the "accidental 5.0" bug; the old rated-product hero
  photo is the full 260 px `cover`-fit image (visibly more cropped/zoomed than the new `contain`
  fit); the old all-products no-results state is a dead end with no CTA.

One observed limitation, visible in `after_*_product-rated.png`: a product that has a description
and an "already rated" subtitle (two extra lines the unrated state doesn't have) can still push the
Submit button below the fold at 412×915. The brief explicitly accepts this ("or as near as
possible", "keep the natural order; no floating bar") — flagging it here as something I saw and
decided not to chase further, rather than something I missed.

Console output during every screenshot pass showed two recurring `net::ERR_INVALID_URL` errors per
page load alongside `accounts.google.com:443 — connect_rejected, HTTP 403` lines from this
sandbox's own agent-proxy — consistent with a Google Sign-In button attempting to load an external
script that this environment's network policy blocks, not an application bug. No other console
errors or `pageerror` crashes appeared in any of the 24 screenshotted page loads (20 "after" + 4
"before").

I did not devices-check this on a real 1080×2400@420dpi Android device — the coordinator said that
check happens separately, on a new APK, after this work lands.

## Files touched

- `bread-sheet-app/lib/score-color.ts`, `lib/score-color.test.ts` — new (Item 6).
- `bread-sheet-app/components/taste-slider.tsx` — new, extracted from `product/[id].tsx` (Item 1).
- `bread-sheet-app/components/segmented-control.tsx`, `components/segmented-control.test.tsx` — new
  (Item 5).
- `bread-sheet-app/app/(app)/product/[id].tsx` — Items 1 and 2.
- `bread-sheet-app/app/(app)/product/product-screen.test.tsx`,
  `product-screen-offline.test.tsx`, `product-screen-categories.test.tsx` — updated for Item 1.
- `bread-sheet-app/app/(tabs)/index.tsx` — Items 3, 4, 5, 6.
- `bread-sheet-app/app/(tabs)/home-search-all.test.tsx` — updated for Item 3.
- `bread-sheet-app/app/(tabs)/profile.tsx` — Item 4.
- `bread-sheet-app/app/(app)/add-custom-product.tsx`, `add-custom-product.test.tsx` — Item 3 (the
  `query` param hand-off).
- `FEATURES.md` — this ticket, acceptance criteria unticked.
- `CLAUDE.md`, `docs/architecture/frontend.md` — documentation.
- `docs/P9-015-findings.md` — this file.

No file outside `bread-sheet-app/` plus the explicitly-assigned doc set above was touched. No
`workflows/`, `terraform/`, or `.claude/` file was touched. Nothing was pushed; no PR was opened.

---

# Reviewer review — **BLOCKED** (fix cycle 1)

**Reviewer role.** Independent review of TICKET-P9-015 only. Branch `agent/P9-015`, reviewed at
HEAD **`3362e0b`** (`a53be7a` plus the merge of `agent/P9-013`'s `a662e86`, a one-line type fix in
`lib/offline/outbox.test.ts`). P9-015's own commits are `a7c2f96 15efa5e 69d14ac caaf211 2488241
ebde02f c734d1e a53be7a`; the diff reviewed is `0be19b3..HEAD` restricted to those paths. The
merged-in P9-013 and P9-016 work is another reviewer's scope — only its *interaction* with P9-015
was checked (offline submit path, `KeyboardAvoidingScreen` wrapper on the product screen, the
sign-out change in `profile.tsx`): no conflict, `profile.tsx` merged cleanly into two separate
hunks, `npm run typecheck` and the full Jest suite are green across the merge.

## Verdict

**BLOCKED** on one deterministic, CI-visible regression (B1) with a verified one-line fix, plus one
cheap test-coverage gap the ticket's own acceptance criterion asks for (B2). Everything else this
ticket set out to do works and was verified by execution, not inspection — including the parts the
implementer could not run (the Playwright suite, the slider's drag/tap gestures, 0.0, the
screen-reader value, and the contrast numbers re-derived independently of both the module and its
own test).

## Test matrix (all commands run in this worktree at `3362e0b`)

| Command | Exit | Observed |
|---|---|---|
| `npm run typecheck` (`bread-sheet-app/`) | 0 | clean — both `tsconfig.json` and `tsconfig.test.json` |
| `npm run lint` (`bread-sheet-app/`) | 0 | no errors, no warnings printed |
| `npx jest --ci` (`bread-sheet-app/`) | 0 | **57 suites, 684 tests, 0 failed** (9.5 s) |
| Playwright `e2e/` at `3362e0b` | **1** | **10 passed, 1 failed** — `home-search.spec.ts:82` (see **B1**) |
| Playwright `e2e/` at base `0be19b3` | 0 | **11 passed** — same runner, same stub, same browser |
| Playwright `e2e/` at `3362e0b` with B1's one-line fix | 0 | **11 passed** |
| `MAESTRO_PREREQS_ONLY=1 npm run test:maestro` | 0 | `ERROR: Android SDK not found` — environment gap, see below |
| `server/` suite | not_run | no server file is touched by this ticket |

**How the Playwright suite was run.** `npm run test:e2e` as written cannot run here: the local
Supabase stack is down (`curl http://localhost:54321/auth/v1/health` → `000`, `docker ps` →
`Cannot connect to the Docker daemon`) and the browser build this repo's Playwright version wants
is not installed (`/opt/pw-browsers/chromium_headless_shell-1248/...` missing; 1243 is present).
Rather than record that as "couldn't run", the suite was executed for real against: this branch's
own Expo web server on **:8098**, a 40-line stand-in for Supabase's anonymous-sign-in endpoints on
:54321 (`/auth/v1/signup|token|user|logout`), and `/usr/bin/google-chrome`, driven by a reviewer-side
config outside the repo. Nothing in the repo was modified. The specs stub `/api/*` themselves, so
no API server is involved — the same shape CI uses. The base-branch comparison run used a second
Expo server on :8097 from `git archive 0be19b3`.

**Maestro.** Not required for this ticket: P9-015's own diff touches no camera/scan code (nothing
under `app/(tabs)/scan.tsx`, `features/products/barcode.ts`, the OCR wrapper or `e2e/maestro/`).
The absence of the SDK was proved, not inferred: `ANDROID_HOME` unset, `ls ~/Android/Sdk` and
`ls /usr/local/lib/android/sdk` → "No such file or directory", `command -v maestro adb` → nothing
(only `/usr/bin/java`). Both Maestro flows assert on `product-(screen|not-found|offline|error)`
testIDs, all of which this ticket preserves (see the testID audit below).

**Device evidence (coordinator, recorded here as theirs, not mine).** Release APK of `a53be7a`,
Android API 37, 1080×2400, 2026-12-25: unrated product shows `–/10` with the hint; tapping the
disabled Submit sends nothing; `+` gives 5.0; the Home scope control and chips are fine in light,
dark and at font scale 2.0; the no-results "Add" opens the add screen with the query filled in;
scores are readable in both themes. Submit is **not** visible without scrolling for a real product
(Nutella: the comment field is the last thing visible, the button just below).

## Blocking

### B1 — this branch breaks an existing Playwright spec, deterministically

`e2e/home-search.spec.ts:82 "the scope toggle switches to All products and renders a global
result"` fails **3 runs out of 3** on `3362e0b` and passes **3 out of 3** on `0be19b3`, same
runner, same stub, same browser:

```
Error: strict mode violation: getByText('Pepsi') resolved to 2 elements:
    1) <div …>Pepsi</div>      2) <div …>PepsiCo</div>
  at e2e/home-search.spec.ts:106
```

**Root cause, and it is interesting.** The final DOM is byte-identical before and after (both
render the result card's name *and* brand, so `getByText('Pepsi')` — a case-insensitive substring
locator — always resolves to 2 nodes once the results paint). The spec passed before only because
it was **satisfied earlier, by the wrong element**: during the 300 ms debounce the old code fell
straight through to the stale zero-result branch and rendered *"No products found for “pepsi”."*,
a single node containing "pepsi", which `toBeVisible()` accepted — the assertion never waited for
the real search result at all. P9-015's `!searchHasSettled` gate correctly removes that stale
state, so the assertion now has to wait for the genuine result list, and hits the locator's
pre-existing ambiguity. **The ticket fixed a real bug and, in doing so, removed the crutch an
existing spec was leaning on.** That is exactly the case the brief's "Playwright specs updated"
line is for.

**Fix (verified, one line).** `e2e/home-search.spec.ts:106`:

```ts
await expect(page.getByText('Pepsi', { exact: true })).toBeVisible({ timeout: 10_000 });
```

the same `{ exact: true }` the spec already applies to `'Coca-Cola'` on line 48, for the same
reason, with the comment above it explaining it. With that single change the whole suite is
**11 passed** against this branch (run and confirmed). Worth adding a sentence to the spec's
comment noting that the assertion now genuinely waits for the result list.

Why this blocks rather than being a note: the `e2e` job in `.github/workflows/test.yml` runs this
suite on every PR, so opening the PR as-is produces a red required check.

### B2 — AC 1 asks for a test that does not exist; the three behaviours it names are unguarded

AC 1 says `0.0` must be "reachable and distinguishable from the unset state (**verified via a test
that does not rely on truthiness**)" and that the slider's `accessibilityValue.text` must read
`"Not chosen"` while unset. The shipped **code is correct** — I verified all of it by executing it
(below) — but **no test covers it**, and `grep` finds no test in the repo touching `taste-step-minus`,
a 0 score, or `"Not chosen"`. Mutation testing in a scratch copy confirms the gap: with the full
684-test suite as the oracle,

| Mutation (scratch copy) | Suite result |
|---|---|
| `taste === null` → `!taste` in `handleSubmit`, the Submit gate, the hint gate **and** `isUnset = !value` in `taste-slider.tsx` (i.e. "0 means unset" reintroduced) | **survives — suite still green** |
| `accessibilityValue.text`: `'Not chosen'` → `'5 out of 10'` | **survives — suite still green** |
| guest copy on Home and Profile reverted to the old, untrue strings | **survives — suite still green** |
| stepper no longer jumps to 5.0 from unset | killed (11 tests) |
| Submit not disabled while unset | killed (`product-screen.test.tsx`) |
| `!searchHasSettled` branch deleted | killed (`home-search-all.test.tsx`) |
| `router.setParams({ query: undefined })` deleted | killed (`add-custom-product.test.tsx`) |
| `scoreTextColor` returns the un-adjusted base colour | killed (`score-color.test.ts`, 2 cases) |

So the new tests are real tests (six of eight mutations killed), but the single most load-bearing
invariant of this ticket — *0 is a score, not "no score"* — is the one nothing holds down. Please
add, in `components/taste-slider.test.tsx` (new) or `product-screen.test.tsx`:

1. a product screen test that steps down to `0.0`, asserts the badge reads `0.0` (not `–`), that
   `rating-score-hint` is gone and Submit is enabled, and that submitting posts `taste: 0`;
2. an assertion that the slider's `accessibilityValue` is `{ min: 0, max: 10, now: undefined,
   text: 'Not chosen' }` while unset and `{ …, now: 5, text: '5.0 out of 10' }` after one `+`.

Both pass against the current code — I wrote and ran exactly these as throwaway probes (output
below), so this is adding a guard, not chasing a defect.

## What I executed, criterion by criterion

Everything below was **run**, not read. Probe files lived outside the repo / in a scratch copy and
are not part of the branch.

**AC 1 — no accidental 5.0.**
- Unset state rendered and photographed in light and dark, 412×915 and 320×568: grey `–/10` badge,
  **no** filled track, `rating-score-hint` "Choose a score first", Submit visibly dimmed.
- Track fill and thumb are genuinely `opacity: 0` while unset, `1` once set (dumped from the
  rendered tree: `UNSET: [{opacity:1,bg:'#f0ece4'},{opacity:0,bg:'#9BA1A6'},{opacity:0,bg:'#9BA1A6'},…]`
  → `SET 5.0: […,{opacity:1,bg:'rgb(240,208,96)'},…]`).
- Submit's disabled state **is** exposed to assistive tech: `accessibilityState.disabled === true`
  in RNTL, `aria-disabled="true"` in the DOM, and a forced click on it changed nothing (still on
  the form, no POST).
- `+` and `−` **both** jump from unset to `5.0` (not 4.5, not 5.5), and neither stepper is disabled
  while unset.
- **Drag and tap were executed**, not inferred — the gesture path is the one part unit tests can't
  reach. Driving the real `GestureDetector` in the browser from the unset state: tap at 80 % of the
  track → `8.0`; drag to 20 % → `2.0`; drag past the right edge → clamps to `10.0`; past the left
  edge → clamps to `0.0`.
- **0.0**: reached via `+` then ten `−`, renders as `0.0` with a coloured (not neutral) badge, hint
  gone, Submit enabled, `−` correctly disabled at the floor, and `POST /api/ratings` carried
  `{ productId: 'p1', taste: 0, comment: undefined }` with the success card reading "You gave it a
  0.0/10". No truthiness anywhere on that path.
- `accessibilityRole="adjustable"`, `accessibilityValue.text` `"Not chosen"` → `"5.0 out of 10"`,
  and the `increment`/`decrement` accessibility actions both move the score (unset → 5.0 → 5.5 → 5.0).
- **Switching products** on the same mounted screen (id `p1` → `p2`) resets to unset — the new
  product does not inherit the previous one's chosen score.
- **Offline path identical**: the four offline submit tests pass, and the gate is upstream of every
  network branch. Nothing else in the app writes a rating — `enqueue(` and `POST /api/ratings` have
  exactly one call site each, both downstream of the `taste === null` guard.
- Success card → "Back to product" returns the form with the submitted score intact; the
  focus-effect cleanup still retires the card (existing tests, green).
- `focusRating=1` only focuses the comment field; it cannot set a score.

**AC 2 — smaller photo, no scroll.** Measured, not eyeballed, at 412×915 web (deviceScaleFactor 1):

| Product | Submit while **unset** | Submit after a score is chosen |
|---|---|---|
| plain, no description, no photo | top 882, bottom 934 → **19 px below the fold** | bottom 898 → **fully visible** |
| plain, no description, with photo | top 882, bottom 934 → **19 px below the fold** | bottom 898 → **fully visible** |
| with a description | bottom 1016 → 101 px below | bottom 980 → 65 px below |

So the criterion as literally written ("a plain packaged product … shows name, score and the
Submit button with no scroll required") is **not met in the state the user arrives in** — and the
thing that costs exactly those ~36 px is this ticket's own new "Choose a score first" hint, which
sits between the comment box and the button. It is met the moment a score is chosen. The *brief*
says "or as near as possible", and the coordinator accepted the same result on the device, so this
is not treated as blocking — but the box is left unticked rather than ticked with a footnote.
See **D1** for a change that would make it strictly true and read better at the same time.
`contentFit="contain"` (whole pack visible), 140 px height and the 44 px placeholder icon are all
confirmed in the renders; no floating/sticky bar was added.

**AC 3 — no-results next steps.** Executed in the browser against a stubbed search:
`Add "<query>"` and `Scan or enter a barcode` appear only after the query settles; the Scan button
opens the manual sheet **in place** (URL unchanged); the Add button pushes
`/(app)/add-custom-product?query=…` and the create screen's search box is pre-filled. Edge cases
driven through the real UI: trailing/leading whitespace (trimmed), `a"b”c 🍹 <script>` (rendered as
text, round-tripped intact, no injection), RTL (`שלום עולם`), and a 95-character query. Offline and
error branches never reach the CTA (unit tests, and they branch earlier in the same chain). For an
anonymous user, pressing Create on the add screen lands on `add-custom-product-signup-gate` — the
guest gate still fires; the duplicate-name nudge is unchanged and its tests pass.

**AC 4 — guest wording.** Both strings confirmed on screen (Home banner and Profile subtitle, light
and dark). The sign-out confirmation is byte-identical to before (`git diff` on `profile.tsx` shows
only the subtitle hunk from this ticket and P9-016's separate `signOut` hunk).

**AC 5 — segmented control and chip placement.** Confirmed visually in all four
theme × size combinations: the scope control now reads as part of the search field and the category
chips sit under "MY RATINGS", filtering the list beneath them. Simulated font scale 2.0 at 320 px
wide: "All products" wraps to two lines and the control grows — nothing clips or drops below 44 px.
**testID audit** (`git show 0be19b3:… | grep -o 'testID=…'` vs HEAD, per file): nothing removed or
renamed anywhere — `home-search-scope-mine`/`-all` simply moved into the `SCOPE_OPTIONS` constant,
`category-chip-row`/`-all`/`-<id>`/`-uncategorized` unchanged, every product-screen testID the
Maestro flows match on unchanged; three testIDs added (`home-search-add-custom`,
`home-search-scan-barcode`, `rating-score-hint`, plus `rating-submit-button`,
`taste-step-minus`/`-plus`). The *flows* clause of this criterion is what **B1** fails.

**AC 6 — score colour.** Re-derived the WCAG ratios myself, with my own luminance/contrast code,
independent of both `lib/score-color.ts` and `lib/score-color.test.ts`, for all 21 half-step scores:

```
worst-case contrast on the declared backgrounds:
  light small 4.50   light large 3.00   dark small 6.47   dark large 6.47
```

Clears 4.5:1 / 3:1 everywhere — criterion met, and `scoreFillColor` is byte-identical to the old
gradient (`rgb(245,166,35)` / `rgb(240,208,96)` / `rgb(76,175,80)`). **Against the real
backgrounds, not just the declared ones:** both call sites are correct — the Home `ScoreBadge` sits
inside a `RatingCard` whose background is `colors.background` (`#fff` / `#151718`), not the page
colour (`#F2F2F7` / `#1C1C1E`), and the product badge sits on the screen background. Worth knowing
for the future: on the Home *page* colour the same palette would drop to **4.03:1** (light, score
9), so the headroom is zero by construction — the search tab's own `grep` shows no other score text
in the app today (`scoreTextColor`/`scoreFillColor` have exactly two call sites), but any new
surface that is not `colors.background` needs a third background in `BACKGROUND_RGB`. See **F3**.

## Findings

### F1 — a late-arriving prefill silently replaces a score the user already chose (medium, pre-existing code, newly meaningful)

`product/[id].tsx`'s prefill effect fires whenever `existingRating` arrives, with no regard for
whether the user has already touched the control. Executed probe:

```
PROBE late-prefill → user 5.0 kept: false | server 8.0 applied: true
```

(product paints, ratings list still in flight, user presses `+` → badge shows 5.0, ratings list
resolves with a stored 8 → badge becomes 8.0 and the typed comment is replaced). Submitting then
sends a score the user did not choose, which is precisely what this ticket exists to prevent. The
window is narrow — it needs a cold ratings cache (fresh install, post-`v3` wipe, sign-out, account
switch) *and* an existing rating for that product *and* a tap inside a few hundred ms — and the
code is unchanged from before the ticket, so this is not a regression. It is only now *expressible*:
before, "5" on screen meant nothing, so overwriting it was free; now a value on screen is a promise
that the user chose it. Suggested fix (small): gate the prefill on a `userTouchedRef` that
`setTaste`/`setComment` set, i.e. prefill only while the user has not interacted.

### F2 — the unset badge's "–" fails the brief's own 3:1 target on white (medium)

`#9BA1A6` on `#fff` is **2.61:1** against a 3:1 large-text target (dark is fine: `#6b7177` on
`#151718` = 3.64:1). The implementer flagged this as unchecked; it is now checked and it does not
clear. The dash is the single most important glyph of the new unset state. `#8A9096` would give
3.0:1, `#7d8287` ≈ 3.4:1 with room to spare, and both still read as "neutral, not on the
amber→green scale".

### F3 — other fixed colours in and around the score badge (low, pre-existing)

Same measurement pass, same method:

| Element | Colour / bg | Ratio | Target |
|---|---|---|---|
| `"/10"` next to the big score, 18 px / 500 (light) | `#999` on `#fff` | **2.85:1** | 4.5:1 |
| `"/10"` in Home's `ScoreBadge`, 10 px (light) | `#aaa` on card `#fff` | **2.32:1** | 4.5:1 |
| slider scale labels `0 / 5 / 10`, 12 px (light) | `#aaa` on `#fff` | **2.32:1** | 4.5:1 |
| unfilled slider track (the only cue the control exists while unset) | `#e0ddd8` on `#fff` | **1.35:1** | 3:1 (WCAG 1.4.11) |
| segmented control label, unselected (light) | `#687076` on `#e7e8ed` | **4.11:1** | 4.5:1 |
| segmented control label, selected (light) | `#0a7ea4` on `#d3e3ec` | **3.51:1** | 4.5:1 |
| `Add "<query>"` label (light) | `#0a7ea4` on `#F2F2F7` | **4.15:1** | 4.5:1 |

All dark-theme equivalents pass. None of these is inside AC 6's wording (which scopes the
requirement to `scoreTextColor`), and all but the last two predate the ticket — but the segmented
control and the Add button are new surfaces introduced *by* an accessibility-motivated ticket, so
they are worth a pass with the same ruler. A single darker tint for light mode (e.g. `#0b6e8f`,
5.0:1 on `#F2F2F7`) would fix both new ones.

### F4 — the `Add "<query>"` label can promise more than the create screen will accept (low)

`isSearchableQuery` allows up to 100 raw characters, but `add-custom-product` clamps the handed-over
query to `CUSTOM_PRODUCT_NAME_MAX_RAW_CHARS` (80). Executed: a 95-character query renders a
101-character button label and silently arrives as 80 characters in the create box. Either ellipsise
the label (`Add "qqqq…"`) or carry the clamp into the label so the button does not promise a name
the next screen will quietly shorten.

### F5 — `compactStyles.searchContainer` on the chip row is now the wrong override (low)

`CategoryChipRow` still applies `compact && compactStyles.searchContainer` (`marginTop:
SPACING_COMPACT.tightGap`) although `a53be7a` changed the row's base style from `marginTop: 12` to
`marginBottom: 12`. In compact mode the row therefore *gains* a top margin it does not have
uncompacted, and its new `marginBottom` is never compacted — compaction nudging spacing up instead
of down. One line: give the row its own `compactStyles` entry with `marginBottom:
SPACING_COMPACT.tightGap`.

### F6 — `test-results/` is not git-ignored (low, pre-existing)

Running the Playwright suite leaves `bread-sheet-app/test-results/` as untracked files in the
worktree (removed again here, worktree verified clean). A `.gitignore` line would stop the next
agent or contributor from committing trace zips.

## Design & usability (proposals for the owner — nothing was changed)

**D1 — move "Choose a score first" to the slider it is about.** It currently sits between the
comment box and the button, roughly a screen away from the control it refers to, and it is what
pushes Submit 19 px below the fold in the as-arrived state (AC 2 above). Putting it directly under
the badge (or using it as the disabled button's own label, "Choose a score first" instead of
"Submit Rating") puts the instruction next to the thing to act on *and* makes AC 2 strictly true
for a plain product. This is my main recommendation on these screens.

**D2 — the unset slider is barely discoverable.** With the fill and thumb at `opacity: 0`, the only
evidence a slider exists is an 8 px `#e0ddd8` bar at 1.35:1 against white, plus tick marks at even
lower contrast. The copy ("Drag the slider or use − / + to set your score.") carries the whole
affordance. A hollow/outlined thumb parked at the middle — clearly unfilled, clearly grabbable —
would keep "no score chosen" honest while giving the user something to grab. (The `−`/`+` buttons
are a perfectly good fallback, so this is a polish item, not a dead end.)

**D3 — the hero backdrop should be white in light mode.** Agreed with the coordinator's device
observation, and reproduced here: `heroImageWrap` uses `colors.icon + '11'`, a pale grey, and most
product photos (Open Food Facts, and anything shot on a light surface) have a white background, so
the pack renders as a white rectangle sitting on a grey mat with a visible seam — see the tall-image
render. White in light mode (and keeping the tint in dark, where a white photo on `#151718` is the
harsher case) removes the seam. Also note `contain` in a full-width 140 px box makes a portrait pack
very small — a 3:8 image occupies ~52 px of the 412 px width. If that proves too small on device,
constraining the wrap's width rather than its height is the lever.

**D4 — the dash glyph.** `–` at 52 px / weight 800 renders as a short thick bar that reads a little
like a redaction mark. `?` is wrong (it implies a question), but a lighter weight for the unset
glyph only, or `—/10` in the same weight as `/10`, would read more like "nothing here yet".

**D5 — the sign-out warning is now the last untrue bit of guest copy.** "You will lose all your
guest data. This cannot be undone." The brief says to keep it, and losing *access* is real, but it
sits oddly next to the newly-corrected "your ratings can only be reached from this phone". "You
will not be able to reach these ratings again." would be both true and more frightening in the
right way. Owner's call — explicitly out of scope for this ticket.

**D6 — dark-mode selected segment.** With `tint === '#fff'` in dark mode the selected segment's
background is `#ffffff22`, so selection is carried almost entirely by the label colour. It is
legible (11.31:1) but the "which one is on" signal is weaker than in light mode. A brighter selected
fill in dark would help.

**Nothing found** on: the chip row's behaviour in the empty / no-match / All-products / compact
states (chips are correctly absent when there is nothing rated, correctly present above the
no-match state, and never rendered in All-products scope); wording truthfulness of the two new guest
strings; the no-results CTA ordering; the segmented control at 320 px and font scale 2.0.

## Documentation check

`CLAUDE.md` and `docs/architecture/frontend.md` both describe the code as shipped and were read
against it line by line — the slider contract, the `null` state, the two colour functions and their
call sites, the `hasSettled` gate, the consumed-once `query` param, the chip relocation and the
testID preservation all match. `grep` confirms `scoreTextColor`/`scoreFillColor` really do have only
two call sites, so "one shared function" is accurate. No endpoint changed, so no `docs/bruno/*.bru`
update was due; no architecturally significant choice was made, so no ADR is due; `README.md` needs
nothing. One nuance worth adding when B1/B2 are fixed: the docs say the contrast target is "against
the real screen background" — true today only because the Home rating card's background happens to
equal `colors.background`; saying so explicitly would keep the next person from putting a score on
the `#F2F2F7` page surface (F3).

## What a fix cycle needs to do

1. `e2e/home-search.spec.ts:106` → `getByText('Pepsi', { exact: true })` (**B1**, verified).
2. Two or three assertions locking `0.0` and `accessibilityValue.text === 'Not chosen'` (**B2**).
3. Optional in the same pass, each one line: F5, and F2 if the owner wants the unset dash to meet
   the brief's own contrast bar.

F1, F3, F4, F6 and every **D** item are follow-ups, not fix-cycle work, unless the owner says
otherwise.

## Fix cycle 1 (coordinator, 2026-12-25)

- **B1:** `e2e/home-search.spec.ts` matches "Pepsi" exactly.
- **B2:** tests now pin 0.0 as a chosen score, "Not chosen" for screen readers, and the guest wording on the profile. Truthiness checks in either file turn the suite red.
- **F1:** a late pre-fill no longer replaces a score or comment the user already entered; tested.
- **F2:** the unset dash is `#8A9096` in light mode.
- **F5:** compact mode shrinks the chip row's bottom gap instead of adding a top one.
- **D1:** "Choose a score first" is now the disabled button's label, so Submit moves up by the height of the old hint.
- **D3:** the photo backdrop is white in light mode.
- **Open, not changed:** F3 (light tint contrast), F4, F6, D2, D4–D6.

---

# Reviewer re-check after fix cycle 1 — **PASS** (2026-12-25)

Delta only: commit **`13feee2`**, reviewed at HEAD **`9ca117f`** (which also merges the already-reviewed
P9-013/P9-016 fixes — out of scope here). Both blocking items are closed and F1, F2, F5, D1 and D3
are fixed. One new, non-blocking contrast finding falls out of D1's implementation (**F7**).

| Command | Exit | Result |
|---|---|---|
| `npm run typecheck` | 0 | clean (both tsconfigs) |
| `npm run lint` | 0 | no errors, no warnings |
| `npx jest --ci` | 0 | **57 suites / 694 tests, 0 failed** (was 684) |
| `npx playwright test` over `e2e/`, against the **real** local Supabase (`/auth/v1/health` → GoTrue v2.197.0) and this branch's Expo web build | 0 | **11 passed** |

## B1 — closed

`e2e/home-search.spec.ts:106` now uses `getByText('Pepsi', { exact: true })`. Whole suite green
against the real local stack, 11/11, no longer the stub-based run from the first review.

## B2 — closed

Two tests added, and both mutations that previously survived the whole suite are now killed:

| Mutation re-run | Before | Now |
|---|---|---|
| every `taste === null` / `isUnset` → truthiness ("0 means unset") | survived | **killed** — `product-screen.test.tsx › treats 0 as a chosen score, not as "not chosen"` |
| `accessibilityValue.text` `'Not chosen'` → `'5 out of 10'` | survived | **killed** — same test |
| guest subtitle reverted to "data is local only" | survived | **killed** — `profile.test.tsx › guest wording (P9-015)` |

The new 0-test is a good one: it asserts the spoken value *and* the badge *and* that the POST
carries `taste: 0`, so it fails on any of the three regressions independently. (The Home guest
*banner* string is still unguarded — only the profile subtitle is. One line if anyone cares; not
worth a cycle.)

## F1 — fixed, and the subtle case is right

`setTaste((current) => current ?? existingRating.taste)` / `setComment((current) => current || …)`.
`??`, not `||`, on the score is the detail that matters — a deliberately chosen `0.0` would have
been wiped by `||`. Executed probes against a deferred ratings response:

| Scenario | Result |
|---|---|
| `+` pressed, comment typed, then rating(8, "Solid loaf") arrives | keeps **5.0** and **"My new note"** (also the implementer's own new test) |
| comment typed, **no score yet**, then rating(8, "server note") arrives | comment **kept**; score prefills to **8.0** — correct, that is the user's own earlier rating, which AC 1 requires to pre-fill |
| score chosen, **no comment**, then rating(8, "server note") arrives | score **kept** at 5.0; comment filled from the server |
| **0.0** chosen, then rating(8) arrives | stays **0.0**, does not become 8.0 |
| product switched (`p1` → `p2`) on the same mounted screen | resets to unset, no stale 5.0 |

Residual edge, not worth acting on: because the comment uses `||`, a user who *clears* the field to
empty before the prefill lands gets the server's comment written back in.

## F2 — fixed

Unset dash `#9BA1A6` → `#8A9096`: **3.23:1** on `#fff` (target 3:1 for the large glyph), dark
unchanged at **3.64:1**. Measured with my own WCAG code, as before.

## F5 — fixed

`CategoryChipRow` now applies its own `compactStyles.chipRow` (`marginBottom:
SPACING_COMPACT.tightGap`) instead of the leftover `searchContainer` `marginTop`; compaction tightens
the row's real gap instead of adding a new one.

## D1 — adopted, and AC 2 is now met

The separate hint line is gone; the disabled button's own label reads **"Choose a score first"** and
flips to "Submit Rating" / "Update Rating" once a score exists, with `testID="rating-score-hint"`
moved onto that label so nothing that matched it before stops matching. Measured at 412×915, Expo
web, plain packaged product, **unset**:

```
light/noimage   unset: label="Choose a score first" aria-disabled=true  submit bottom 898/915  fullyVisible=true
light/whitepack unset: label="Choose a score first" aria-disabled=true  submit bottom 898/915  fullyVisible=true
dark/noimage    unset: …                                               submit bottom 898/915  fullyVisible=true
```

898 of 915 — exactly the coordinator's number, and the 19 px shortfall from the first review is
gone. Both sighted users and screen readers now get the reason in the same place: the accessible
name of the button *is* "Choose a score first", and `accessibilityState.disabled` / `aria-disabled`
is still set.

## D3 — fixed

`heroImageWrap` is `#fff` in light mode and keeps `colors.icon + '11'` in dark. Confirmed in renders
with a white-background portrait pack: in light the letterboxing is invisible (no grey mat, no
seam); in dark the pack sits in the subtle tint as intended.

## F7 — new, low: the disabled button's label is now the thing with poor contrast

Folding the hint into the button means the instruction inherits `styles.buttonDisabled`'s
`opacity: 0.6`. White on the 60 %-composited tint is **2.38:1** in light mode — below the 3:1
large-text bar (16 px / 700 ≈ 21 px, so "large"). Dark mode is fine at 7.05:1. Before this change
the instruction lived in its own `ThemedText` at 4.69:1 and the button's dimness carried no
information, so this is a small step back in exactly the dimension this ticket is about. Measured
alternatives: `buttonDisabled.opacity` `0.7` → 2.80, **`0.8` → 3.31** (passes, still clearly
disabled), `0.9` → 3.92. Recommend `0.8`. Not blocking.

## Still open from the first review (unchanged, none blocking)

F3 (other fixed colours: `"/10"` 2.85:1, Home badge `/10` and slider labels 2.32:1, unfilled track
1.35:1, segmented-control labels 4.11/3.51:1, `Add "<query>"` 4.15:1 — all light mode), F4 (the
`Add "<query>"` label can show up to 100 chars where the create screen clamps to 80), F6
(`test-results/` not git-ignored), and design items D2, D4, D5, D6.

## Checkboxes

All seven acceptance criteria are now ticked: AC 1 (behaviour executed end to end *and* now guarded
by tests whose mutations die), AC 2 (898/915, measured), AC 5 (segmented control, chip placement,
testIDs intact, and the full Playwright suite green). AC 3, 4, 6 and 7 were already ticked in the
first review and were re-run green here.
