# P6-014 Review Findings — Close P6-007's Test-Coverage Gaps

**Verdict: PASS.** All three acceptance criteria are ticked, and each was verified by an
independent mutation run the reviewer performed itself (not by taking the implementer's word
for it): a source mutation that trips each new test, and — for F10 — a probe showing the
cascade happens without the fix and does not happen with it. The full test matrix is green;
e2e/maestro are `not_run` because this diff touches **no production code at all**, so nothing
it changes is reachable through the UI or a device.

**Date:** 2026-12-25
**Branch:** `agent/P6-014` (base `main` @ `de16f5b`)
**Ticket:** [TICKET-P6-014] Close P6-007's Test-Coverage Gaps
**Implementer commits:** `e57b094` (one commit — all three gaps)
**Reviewer:** independent QA gate — read-only on `bread-sheet-app/` and `server/`

---

## Current State

`main` @ `de16f5b` carries three test-coverage holes left by the P6-007 review
(`docs/P6-007-findings.md`: F9, F10, follow-up 7):

- F9 — `server/src/controllers/uploadImage.test.ts`'s `kind=item` abuse case staged
  `mockAbuseFlagCreate` but never asserted the write, unlike its `product` and `label` twins.
- F10 — `bread-sheet-app/app/(app)/add-custom-product.test.tsx`'s `beforeEach` used only
  `jest.clearAllMocks()`, which does not drain a `mockResolvedValueOnce` queue, so a test that
  failed before consuming its queued value leaked it into the next test.
- Follow-up 7 — nothing rendered `edit-product/[id].tsx` with a `CUSTOM` product; the
  "no packaged-only fields" half of P6-007's AC was proved only by the reviewer's browser probe.

---

## What Was Implemented (`e57b094`)

Three test files, +78 / −0 lines. **No production file under `server/` or `bread-sheet-app/`
is modified** — verified with `git diff main...HEAD --stat`:

```
 bread-sheet-app/app/(app)/add-custom-product.test.tsx          |  7 +++
 bread-sheet-app/app/(app)/edit-product/edit-product.test.tsx  | 65 ++++++++++++++++++++++
 server/src/controllers/uploadImage.test.ts                     |  6 ++
 3 files changed, 78 insertions(+)
```

1. **F9** — `uploadImage.test.ts`'s *"rejects abusive content on the item slot too, without
   leaking the reason"* now asserts
   `expect(mockAbuseFlagCreate).toHaveBeenCalledWith({ data: { userId: 'user-1', reason: 'explicit content' } })`,
   identical in shape to the `product` and `label` cases.
2. **F10** — `add-custom-product.test.tsx`'s `beforeEach` calls `mockSearch.mockReset()`
   immediately before re-establishing the default `mockResolvedValue({ results: [], nextCursor: null })`,
   with a comment explaining why `jest.clearAllMocks()` was not enough.
3. **Follow-up 7** — `edit-product.test.tsx` gains a `CUSTOM_PRODUCT` fixture (`kind: 'CUSTOM'`,
   `packaged: null`), a shared `PACKAGED_ONLY_FIELD_TEST_IDS` list of all 12 packaged-only
   `testID`s (barcode, brand, genericName, the seven nutrition fields, servingSize, ingredients),
   and a new describe with:
   - the `CUSTOM` case — waits for `field-name` to render (so absence is not asserted while the
     screen is still loading) and asserts every id in the list is `null`;
   - a `PACKAGED` control — asserts every id in the list *does* render against the existing
     `VERIFIED_PRODUCT` fixture, which is what stops the absence assertions from passing on a
     typo'd or stale `testID`.

---

## Acceptance criteria — walked and independently re-verified

The reviewer is read-only on `server/` and `bread-sheet-app/`, so each mutation below was run
in a throwaway copy of the tree under `/tmp` (top-level entries symlinked, `src/` and the app
sources copied), never in the worktree. Commands and real output are quoted.

### AC 1 — "Removing the `UserAbuseFlag` write for `kind=item` fails a server test." ✅

Mutation in the copy: `server/src/controllers/productController.ts`,
`if (result.verdict === 'abuse') {` → `if (result.verdict === 'abuse' && kind !== 'item') {`.

```
$ npx vitest run src/controllers/uploadImage.test.ts     # unmutated copy
 Test Files  1 passed (1)
      Tests  18 passed (18)

$ npx vitest run src/controllers/uploadImage.test.ts     # after the mutation
 FAIL  src/controllers/uploadImage.test.ts > POST /api/products/upload-image >
       rejects abusive content on the item slot too, without leaking the reason
AssertionError: expected "vi.fn()" to be called with arguments: [ Array(1) ]
Number of calls: 0
 ❯ src/controllers/uploadImage.test.ts:451:33
 Test Files  1 failed (1)
      Tests  1 failed | 17 passed (18)
```

Exactly the one new assertion fails — no collateral, no false pass.

### AC 2 — "Deliberately failing one `add-custom-product` test leaves the others green." ✅

Probe injected into the copy of `add-custom-product.test.tsx`, declared immediately before
*"renders search results including both kinds, and opens one on tap"* (so the leftover value has
a next test that depends on its own search answer):

```ts
it('F10 PROBE: queues a once-value then throws before consuming it', async () => {
  mockSearch.mockResolvedValueOnce({
    results: [result('leak1', { name: 'Negroni', similarity: 0.95 })],
    nextCursor: null,
  });
  throw new Error('deliberate probe failure');
});
```

| Variant | Result |
|---|---|
| probe + **the P6-014 fix** (`mockSearch.mockReset()` kept) | `Tests: 1 failed, 20 passed, 21 total` — only the probe fails |
| probe + **`mockReset()` line deleted** (i.e. `main`'s `beforeEach`) | `Tests: 2 failed, 19 passed, 21 total` — *"renders search results including both kinds…"* fails alongside the probe |

So the leak is real on `main`, the fix removes the cascade, and the cascade is the *only*
difference between the two runs. Supporting check of the mechanism itself, on this repo's Jest
(30.5.2), in the copy:

```
$ npx jest qp.test.js
  ✓ A
  ✕ B: clearAllMocks then mockResolvedValue
    Expected: "default"   Received: "leaked"
```

i.e. `jest.clearAllMocks()` genuinely does not drain the once-queue, and `mockResolvedValue`
does not either — `mockReset()` is the right tool.

*Note on reproducing it:* the cascade only shows up if the *next* test's search answer matters.
Placed right after the file's `afterEach`, the same probe produced no visible cascade — the
leaked value is swallowed harmlessly by *"does not offer Create below 2 trimmed characters"*,
which asserts only that no Create button appears. That is a property of where the probe is
placed, not a gap in the fix.

### AC 3 — "Rendering a packaged-only field for a `CUSTOM` product fails `edit-product.test.tsx`." ✅

Mutation in the copy: `bread-sheet-app/app/(app)/edit-product/[id].tsx`,
`{!isCustom ? (` → `{true ? (` (the only such gate in the file; the barcode field is separately
gated on `product.packaged`).

```
$ npx jest edit-product.test.tsx      # unmutated copy
 Tests:  11 passed, 11 total

$ npx jest edit-product.test.tsx      # after the mutation
    ✕ renders no packaged-only field for a CUSTOM product (7 ms)
    ✓ control: renders every packaged-only field for a PACKAGED product (6 ms)
 Tests:  1 failed, 10 passed, 11 total
```

One failure, and it is the CUSTOM case. The `PACKAGED` control is green in both runs, which is
what proves the 12 `testID`s in the list are the real ones and the absence assertions are not
vacuous.

### Mock-freeze check (guardrail) on the new tests

- The `CUSTOM` test reads state the screen fetches through `mockGetProduct`, which is set to
  `CUSTOM_PRODUCT` in the test body — and the assertion is made only after `field-name` renders,
  so a failed fetch would not produce a vacuous pass.
- The `kind=item` assertion reads `mockAbuseFlagCreate`, a spy on no state the controller
  mutates; the mutation run above shows it tracks real behaviour.
- The F10 probe is a demonstration, not a committed test; the committed change is the
  `beforeEach` reset, whose effect is shown by the two-variant table above.

---

## Test results (what was actually run)

| # | Command | Exit | Observed |
|---|---|---|---|
| 1 | `npm --prefix server run typecheck` | 0 | `tsc --noEmit` clean |
| 2 | `npm --prefix server test` | 0 | **54 files / 741 tests passed**, 8 integration files / 35 tests skipped (DB-gated, `globalSetup` not wired for plain `npm test` — by design, see `vitest.config.ts`) |
| 3 | `npm --prefix bread-sheet-app run typecheck` | 0 | `tsc -p tsconfig.json` + `tsconfig.test.json` clean |
| 4 | `npm --prefix bread-sheet-app run lint` | 0 | `expo lint && eslint scripts` clean |
| 5 | `npm --prefix bread-sheet-app test` | 0 | **62 suites / 782 tests passed** |
| 6 | `npx playwright test` (from `bread-sheet-app`, `EXPO_PUBLIC_SUPABASE_URL=http://localhost:54321` + local anon key exported) | 1 | **13 failed — environment gap**, not a code failure: every spec aborts with *"Executable doesn't exist … npx playwright install"*. The Chromium binary is not installed on this machine. |
| 7 | `test:maestro` | — | **not run** — deliberate: the diff touches no camera/scan code and nothing under `e2e/maestro/`. (For the record: the Maestro CLI, Android SDK and AVDs are also absent here.) |
| 8 | Mutation runs for AC 1–3 (in `/tmp` copies, §above) | — | all three bite, exactly as the criteria require |

Rows 6 and 7 are honest `not_run`s: **the diff contains zero production lines**, so no app
screen, bundle or endpoint changes and there is nothing for a browser or device suite to
exercise. They are recorded as environment gaps rather than passes.

---

## Mandatory post-implementation steps

- No endpoint, middleware stack, data model or production code changed → no `docs/bruno/*.bru`,
  no `docs/architecture/*.md`, no ADR required. Confirmed: the diff is three `*.test.ts(x)` files.
- `FEATURES.md` — the three P6-014 boxes are ticked by the reviewer (see below).

## Design & usability

Nothing user-facing changed: the branch adds assertions and a `beforeEach` reset only. There is
no screen, flow or wording to screenshot or judge, so there is nothing to report here.

## Non-blocking notes (no ticket needed unless the owner disagrees)

- `PACKAGED_ONLY_FIELD_TEST_IDS` is a hand-maintained list. If a new packaged-only field is
  added to `edit-product/[id].tsx` and the list is not updated, the `CUSTOM` case will keep
  passing (the `PACKAGED` control cannot detect an omission, only a wrong id). That is the same
  trade-off the ticket asked for and is cheap to keep in mind at the next edit-screen change.
- The barcode field is gated on `product.packaged`, not on `kind` — correct today (a `CUSTOM`
  product has no `PackagedProduct` row, so the two agree), and the `CUSTOM` fixture exercises
  exactly the `packaged: null` shape the API returns.

## Open questions

None.
