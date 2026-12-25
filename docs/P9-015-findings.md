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
