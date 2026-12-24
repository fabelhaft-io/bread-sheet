# TICKET-P9-011 — Review Findings: **BLOCKED**

**Reviewed:** 2026-12-24 · **Branch:** `agent/P9-011` · **Base:** `origin/main` (`65e01e3`)
**Reviewed HEAD:** `5ddd42027e7a881856e03cda7d7b25ac8176ef18`
**Verdict: BLOCKED.** The feature works and is genuinely well tested — every acceptance criterion
was *executed* and proved sensitive to real regressions (see § Mutation testing). It is blocked on
one defect in the ticket's own safety mechanism: **`globalSetup.ts#teardown()` runs
`DROP SCHEMA public CASCADE` without the disposability guard**, and will wipe a database the guard
has just refused — including a non-loopback host and a production-named database. Reproduced
deterministically against canary tables; both canaries were destroyed (§ F1).

No `FEATURES.md` boxes have been ticked. No PR was opened or modified.

---

## Current state

`server/src/__tests__/integration/` is new: five suites (33 tests) that run against a real
Postgres 18, behind `npm run test:db` (`server/scripts/run-db-tests.mjs`), plus a
`services: postgres:18-alpine` block and a `Run real-database tests` step on the `server` job in
`.github/workflows/test.yml` (added by the coordinator with the owner's permission; reviewed here,
not edited). `docs/architecture/backend.md` gains a 94-line "Real-database integration tests"
section. No application source changed — the diff is tests, config, CI and docs only
(`git diff --stat origin/main...HEAD`: 14 files, +1074/−0).

The destructive surface is `globalSetup.ts`: `DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA
public;` followed by `prisma migrate deploy`, against whatever `TEST_DATABASE_URL` names. Two env
vars gate it (`TEST_DATABASE_URL` + `INTEGRATION_DB_ACTIVE`) and
`dbTestEnv.ts#assertLooksDisposable` validates the URL (no query string, loopback host only,
database name's last `_`/`-`-separated word must be `ci`/`test`/`disposable`/`throwaway`/
`ephemeral`/`scratch`).

## What was implemented

- `search.integration.test.ts` — `pg_trgm` typo tolerance through the real
  `searchProductsHandler`; `REJECTED` excluded / `PENDING_REVIEW` flagged `unverified`; keyset
  paging over 25 identically-named rows; `EXPLAIN` (with `enable_seqscan = off`) shows
  `Product_name_idx`.
- `productEdit.integration.test.ts` — two concurrent `createEdit()` calls; exactly one PENDING row
  survives.
- `customProduct.integration.test.ts` — three concurrent creates of `Negroni` / `negroni` /
  `Négroni ` ⇒ one row + two `409 duplicate_name` carrying the winner's id; a `REJECTED` row does
  not block the name; an apply-time rename collision auto-`REJECTS` the edit.
- `migrationDrift.integration.test.ts` — `prisma migrate diff` reports no drift, **plus** direct
  `pg_indexes` assertions on both hand-written partial indexes.
- `dbTestEnv.test.ts` — 20 DB-free unit tests for the guard (runs under plain `npm test`).

---

## Test results

Environment: Node 22.24.0, vitest 5.0.5, throwaway `postgres:18-alpine` on
`localhost:5433` (container `bs-p9011`), plus a second throwaway container (`bs-rev-canary`,
`localhost:5445`) and a second database on 5433, both holding a `canary` table, used to prove
what the guard does and does not protect. Database names/ports only below — no credentials.

| # | Command | Exit | Observed |
|---|---------|------|----------|
| 1 | `server: npm run typecheck` | 0 | no diagnostics |
| 2 | `server: npm run lint` | 0 | clean |
| 3 | `server: npm test` (no DB vars) | 0 | `Test Files 46 passed \| 4 skipped (50)`, `Tests 611 passed \| 13 skipped (624)` — the four integration suites report as **skipped** |
| 4 | `DATABASE_URL=<unreachable:1> npm test` | 0 | same counts — proves the default suite needs no database, rather than merely finding one running |
| 5 | `TEST_DATABASE_URL=…5433/ci npm run test:db` | 0 | `Test Files 5 passed (5)`, `Tests 33 passed (33)` |
| 6 | #5 repeated ×10 | 0 ×10 | `33 passed (33)` every run — no flake, including the two concurrency tests |
| 7 | `npm run test:db` with `TEST_DATABASE_URL` unset | **1** | prints the named error, runs nothing (AC: fails loudly, no hollow "0 tests" pass) |
| 8 | `npx vitest run src/__tests__/integration` with only `TEST_DATABASE_URL` | 0 | `Test Files 1 passed \| 4 skipped (5)`, `Tests 20 passed \| 13 skipped (33)`; a marker table in the target database **survived** — bypassing `npm run test:db` does not arm the suite |
| 9 | CI, `Server unit & integration tests` on `5ddd420` | success | step 10 `Run real-database tests` → success; job log shows the five suites green against the service Postgres, and the earlier `npm test` step skipping them |

### Mutation testing (my own mutations, distinct from the implementer's)

Each mutation was applied, the suite run, then reverted (`git checkout --`; working tree verified
clean after each).

| Mutation | Caught by | Runs |
|---|---|---|
| M1 keyset cursor `m.id >` → `m.id >=` | `keyset paging …` (`expected 25 to be 26`) | 1/1 |
| M2 drop `m.id ASC` tie-break from `ORDER BY` | `keyset paging …` | 3/3 |
| M3 post-`P2002` winner lookup keyed by raw `input.name` instead of `nameKey` | `concurrent creates of "Negroni" …` | 1/1 |
| M4 remove the apply-time rename collision check in `castEditVote` | `apply-time rename collision …` | 1/1 |
| M5 add a `reviewNote` column to `schema.prisma` with no migration | `migrate diff reports no difference` (`[+] Added column reviewNote`) | 1/1 |
| M6 delete `CREATE INDEX "Product_name_idx" … GIN` from its migration | `the GIN trigram index is actually used` (plan was `Seq Scan`) **and** `migrate diff` | 1/1 |
| M7 delete `CREATE UNIQUE INDEX "one_pending_edit_per_product"` | `one_pending_edit_per_product exists …` 5/5; the *concurrency* test 4/5 (see F4) | 5/5 overall |
| M8 delete the `p.status <> $INVISIBLE_PRODUCT_STATUS` predicate from the raw SQL | `REJECTED is excluded …` | 1/1 |
| M9 `p.name % $q` → `p.name ILIKE $q` | `typo tolerance: "nutela" finds "Nutella"` | 1/1 |
| M10 delete `CREATE UNIQUE INDEX "custom_product_name_unique"` | `custom_product_name_unique exists …` **and** `concurrent creates of "Negroni" …` | 3/3 |

No mutation survived. No test in the suite mocks anything the code under test mutates — these are
real-database tests with no `vi.mock` at all, and `vitest.setup.ts` does not stub `../db.js`.

### Guard attack matrix (38 URLs, each checked against the guard *and* probed with `pg`)

Every URL the guard **accepted** was then connected to, and `current_database()`,
`inet_server_port()` and `search_path` recorded, to prove the guard's verdict matches where `pg`
actually lands. No bypass found. Representative rows:

| Input shape | Guard | What `pg` actually connected to |
|---|---|---|
| `…@localhost:5433/ci`, `…@LOCALHOST…`, `POSTGRESQL://…`, `postgres://…` | accept | `db=ci` on the intended port |
| `…/breadsheet_prod`, `…/breadsheet%5fprod`, `…/breadsheet_%63i`, `…/breadsheet%5fprod%5fci`, `…/breadsheet_prod#_ci`, `…//ci`, `…/` (empty) | reject | — |
| `?host=…`, `?dbname=…`, `?port=…`, `?options=-csearch_path%3D…`, `postgresql:///ci?host=/var/run/postgresql` | reject (no query params) | — |
| `host1,host2`, `evil.example.com,localhost`, `localhost.evil.com`, `localhost.` (trailing dot), `127.0.0.2`, `127.1`, `0x7f000001`, `%2Fvar%2Frun%2Fpostgresql`, `postgresql:///ci` (empty authority), `localhost:ci@evil.example.com` (userinfo decoy) | reject | — |
| `[::1]`, `[0:0:0:0:0:0:0:1]` | accept / accept | both resolve to `::1` (no IPv6 in this sandbox, so neither connected); not a bypass — `::1` is intended |
| `…/breadsheet_prod/../ci` | accept | `db=ci` — `pg` takes the *last* path segment, so the guard (which inspects the whole path) is the stricter of the two |
| `…/CI`, `…/breadsheet_prod%09_ci`, `…/breadsheet_prod%00_ci` | accept | connection refused by Postgres (`database "CI" does not exist`, invalid startup packet) — no such database to damage |

Env-var vectors, probed directly against `pg` with a `connectionString` in hand:
`PGDATABASE`, `PGHOST`, `PGPORT`, `PGUSER`, `PGSERVICE` are all **ignored** (pg-connection-string
always emits those keys, so they win); `PGOPTIONS` *does* reach the session (it changed
`search_path`), but `DROP SCHEMA IF EXISTS public CASCADE` names the schema literally, so it cannot
be redirected. A full `npm run test:db` run with `PGDATABASE`/`PGPORT`/`PGHOST`/`PGOPTIONS` all
pointed at the canary, **and** a `DATABASE_URL` env var pointed at the canary, left both canaries
intact. Same with a `server/.env` containing a canary `DATABASE_URL` (`dotenv` never overrides an
already-set variable, and `globalSetup`/`testHarness` set `DATABASE_URL` explicitly before any
`import('../../db.js')`); that temporary `.env` was removed afterwards.

---

## Findings

### F1 — BLOCKER: `teardown()` wipes a database the guard refused, with no disposability check

`globalSetup.ts#teardown()`:

```ts
export async function teardown() {
  if (!isActive() || !readHandoff()) return;
  await resetPublicSchema(process.env[DB_TEST_ENV_VAR]!);   // ← no assertLooksDisposable
  clearHandoff();
}
```

Two things are wrong: the guard is not called, and the URL used is `process.env.TEST_DATABASE_URL`
rather than the handoff URL `setup()` actually validated and migrated.

**Trigger (realistic, two steps):**

1. Interrupt a run (`Ctrl-C`) — verified: `.integration-db-handoff.json` is left behind (the new
   `server/.gitignore` entry acknowledges this).
2. Run again with a wrong URL — a typo, or a pasted dev URL. `setup()`'s guard refuses it, so the
   operator believes nothing happened. Vitest then calls `teardown()`, which sees the leftover
   handoff, skips the guard, and drops `public` on the refused target.

Reproduced twice, through the supported entry point (`npm run test:db`):

```
# canary before:  do-not-wipe-5433        (localhost:5433/breadsheet_prod)
TEST_DATABASE_URL="…@localhost:5433/breadsheet_prod" npm run test:db   # guard REJECTS this URL
  → "[integration] resetting the public schema..."   (exit 1)
# canary after:   ERROR: relation "canary" does not exist
```

and, worse, against a **non-loopback** host — i.e. the host check is bypassed too, not just the
database-name check:

```
# canary before: 1 row            (172.17.0.4:5432/breadsheet_prod — the second container)
TEST_DATABASE_URL="…@172.17.0.4:5432/breadsheet_prod" npm run test:db
  → "[integration] resetting the public schema..."   (exit 1)
# canary after:  "Did not find any tables."
```

So the one thing the guard exists to prevent — a destructive run against something that is not an
unmistakable throwaway — is reachable, on a remote host and a production-named database, by a
*rejected* invocation. `docs/architecture/backend.md` states "`assertLooksDisposable` gates every
run"; it gates `setup()` only. CI is not exposed (fresh checkout ⇒ no leftover handoff); a
developer's machine is.

**Suggested fix (implementer's call):** reset the URL the handoff recorded, not the environment's,
and run it through the guard anyway — e.g. `const { url } = readHandoff() ?? {}; if (!url) return;
assertLooksDisposable(url); await resetPublicSchema(url);`. Add a regression test that calls
`teardown()` with a handoff present and a guard-rejected `TEST_DATABASE_URL` and asserts it throws
without connecting.

### F2 — Medium: `INTEGRATION_DB_ACTIVE` exported in a shell makes plain `npm test` destructive

`dbTestEnv.ts` says the var is "set only by `scripts/run-db-tests.mjs` … never by a developer's
shell", and `backend.md` says "only `npm run test:db` can set `INTEGRATION_DB_ACTIVE`". Nothing
enforces that. Verified: with both vars exported, plain `npm test` ran `setup()`, dropped the
schema (a marker table in the target was gone afterwards) and ran all 33 integration tests. The
blast radius is still limited by `assertLooksDisposable`, so this is a documentation-overclaim +
defence-in-depth gap rather than F1's hole — but the two combine badly (an exported
`INTEGRATION_DB_ACTIVE` plus a leftover handoff makes *any* `npm test` able to trigger F1).
Either soften the wording, or key the hand-off on something the script passes that a shell is
unlikely to reproduce (e.g. a nonce written by `run-db-tests.mjs` and matched in `globalSetup`).

### F3 — Medium: the guard's refusal reason never reaches the operator

When `assertLooksDisposable` throws inside `globalSetup`, vitest's own error reporter crashes while
formatting it (`TypeError: code.charCodeAt is not a function`, inside
`vite/dist/node/module-runner.js#extractInlineSourceMap`). `grep -c "disposable-looking"` over the
full `npm run test:db` output: **0**. The operator sees `No test files found, exiting with code 1`,
a `[integration] resetting the public schema...` line (F1 firing), and an unrelated vite stack
trace. Exit status is correctly `1`, so CI still fails — but a human cannot tell *why*, which is
exactly when they are most likely to retry against another URL. Consider validating in
`scripts/run-db-tests.mjs` (before vitest starts) in addition to `globalSetup`, so the message is
printed by code that owns the terminal.

### F4 — Low: `backend.md` overstates what the pending-edit concurrency test proves

The doc says the loser is turned into `PendingEditExistsError` "by the database's own `P2002` …,
not merely by `createEdit`'s app-level pre-check". The test cannot distinguish the two: both paths
produce the same error. Measured — with `one_pending_edit_per_product` removed from its migration,
`a second concurrent PENDING edit …` still **passed 1 of 5 runs** (the app-level `findFirst` won
the race), while the `pg_indexes` assertion in `migrationDrift` caught it 5/5. AC 2 is therefore
met, but by the index-existence assertion plus a ~80 %-sensitive race test — not by the race test
alone. (The custom-product equivalent has no such caveat: `createCustomProduct` has no app-level
pre-check, so M10 proved the index is the only mechanism, caught 3/3.)

### F5 — Medium (process): the PR now fails the GitGuardian check

`GitGuardian Security Checks` on `5ddd420` is `failure`: "1 secret … Generic Password",
`server/src/__tests__/integration/dbTestEnv.test.ts` line 16 —
`const PASSWORD = 'sUp3rSecretPassw0rd';`, the fake literal used to assert the guard never leaks a
password. A false positive, but it needs either a dashboard dismissal or a literal the detector
ignores. Every other check on this head is green, including `Merge gate` and
`Server unit & integration tests`.

### F6 — Low: `CLAUDE.md` and `README.md` were not updated for the new command

`CLAUDE.md` § Commands › Backend lists every other `server` npm script but not `test:db`, and
`README.md`'s test sections don't mention the suite or its prerequisite (a disposable Postgres).
`CLAUDE.md`'s Mandatory Post-Implementation Steps require an update "if the … commands … change".
`docs/architecture/backend.md` covers it well; the two entry-point docs don't point at it.
(Out of the reviewer's write scope — left for the implementer.)

### F7 — Low / accepted-by-design, worth recording

- The guard accepts **any port** on a loopback host. A developer whose local database happens to be
  named e.g. `breadsheet_test` on `localhost:5432` would have it wiped. That is the documented
  heuristic's accepted cost, not a defect; it is worth one sentence in `backend.md` next to the
  disposable-word list.
- `.integration-db-handoff.json` stores the full connection URL, password included, in the repo
  working directory at mode `644`. Git-ignored and `ci:ci` in CI, but it is a developer's real
  password on a developer's machine.
- No credentials leak into test output: the only connection detail printed anywhere in a run log is
  Prisma's own `Datasource "db": PostgreSQL database "ci", schema "public" at "localhost:5433"` —
  no user, no password.

### Verified-accurate doc claims (checked, not assumed)

- `prisma migrate diff` really is blind to both hand-written partial indexes: with
  `one_pending_edit_per_product` (M7) or `custom_product_name_unique` (M10) removed from their
  migrations, the `migrate diff` test still reported "No difference detected" while the `pg_indexes`
  assertions failed. The doc's "investigated finding" is correct, and the belt-and-braces second
  assertion is the right response.
- "A developer who merely has `TEST_DATABASE_URL` exported … never triggers the suite (it still
  shows as skipped)" — true (rows 3, 8 above).
- The host check's percent-encoding and multi-host reasoning — true (attack matrix above).
- `teardown()` leaves a long-lived local container clean — true (`\dt` → no tables after a run).

---

## Acceptance criteria

All four were **executed**, and none is ticked, because the run is `BLOCKED` on F1.

| AC | Evidence | Status |
|---|---|---|
| CI runs the real-DB suite on every PR touching `server/`, and it fails if `searchProducts` stops excluding `REJECTED` or stops matching "nutela" → "Nutella" | CI step `Run real-database tests` ran green on `5ddd420` (job 159570344792, step 10) with all five suites executing; the `server` job's `paths-filter` is `server/**`; M8 and M9 each failed the suite | met (not ticked) |
| A second `PENDING` edit for one product is refused by the database in that suite | `productEdit.integration.test.ts` green 10/10; M7 fails the suite 5/5 — see F4 for which assertion does the work | met (not ticked) |
| `custom_product_name_unique`: concurrent `Negroni`/`negroni`/`Négroni ` ⇒ one row + `409 duplicate_name` with the winner's id; `REJECTED` does not block the name; plus the apply-time rename collision | all three tests green 10/10; M10 (index removed) fails 3/3 and `createCustomProduct` has no app-level pre-check, so the index is provably the mechanism; M3 fails the winner-id assertion; M4 fails the apply-time case | met (not ticked) |
| Locally, `npm test` without the guard var still needs no database | rows 3 and 4 — 46 passed / 4 skipped, unchanged with `DATABASE_URL` pointed at an unreachable port | met (not ticked) |

## Open questions for the implementer

1. **F1 — the fix.** Should `teardown()` reset the handoff URL (what `setup()` validated) or
   `TEST_DATABASE_URL`? Either way it must call `assertLooksDisposable` itself. Please add the
   regression test described in F1; a guard whose only untested path is the one that wipes things is
   precisely the P9-003 failure mode this role exists to catch.
2. **F2 — how strong is the second gate meant to be?** Either enforce it (a nonce from
   `run-db-tests.mjs`) or correct the three places that claim `npm test` can never trigger the
   destructive step (`dbTestEnv.ts` header, `globalSetup.ts` docstring, `backend.md`).
3. **F3 — surface the refusal.** Validating in `run-db-tests.mjs` as well would print the reason;
   is there a reason to keep validation only inside `globalSetup`?
4. **F5 — GitGuardian.** Rename the fixture literal, or does the owner prefer to dismiss the
   incident in the dashboard? (A reviewer cannot do either.)
5. **F4/F6 — wording and command docs** as described.

## Follow-ups (not this ticket)

- No test drives the `ratingCount` tie-break (no fixture creates `Rating` rows), so a regression in
  `ORDER BY m."ratingCount" DESC` alone would survive the suite. Cheap to add alongside the existing
  paging fixture.
- `brand` matching (`p.brand % $q`) and the `Product_brand_idx` GIN index are unexercised; only
  `name` is covered.
- The suite is wired to `fileParallelism: false` when active. Worth revisiting only if it grows.
