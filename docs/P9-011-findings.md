# TICKET-P9-011 — Review Findings: **PASS** (fix cycle 1)

**Reviewed:** 2026-12-24 · **Branch:** `agent/P9-011-real-postgres` · **Base:** `origin/main` (`1d5622d`)
**Reviewed HEAD:** `11c36ef1184fab413677393e932164cd6b2a239e`
**Verdict: PASS.** All four acceptance criteria were *executed* and proved sensitive to real
regressions (§ Mutation testing). The cycle-0 blocker — `teardown()` running
`DROP SCHEMA public CASCADE` without the disposability guard — is fixed structurally, and every
cycle-0 repro was re-run and re-attacked against canary databases that all survived
(§ F1–F7, § Re-verification). Two residual items (G1, G2) are follow-ups, not merge blockers; G1
is a two-line change and is worth doing before or immediately after merge.

History: cycle 0 reviewed `5ddd420` on the now-closed branch `agent/P9-011` / PR #247 and returned
`BLOCKED` on F1, with F2–F7 alongside. This branch is one squashed commit on `origin/main` with all
seven addressed.

---

## Current state

`server/src/__tests__/integration/` holds six suites (36 tests) that run against a real Postgres 18
behind `npm run test:db` (`tsx scripts/run-db-tests.mjs`), plus a `services: postgres:18-alpine`
block and a `Run real-database tests` step on the `server` job in `.github/workflows/test.yml`
(added by the coordinator with the owner's permission; reviewed here, not edited).
`docs/architecture/backend.md` gains a 120-line "Real-database integration tests" section and
`README.md` a short "Server tests" block. No application source changed — the diff is tests,
config, CI and docs only (`git diff --stat 1d5622d..HEAD`: 18 files, +1617/−0).

The destructive surface is one function, `globalSetup.ts#wipePublicSchema`:
`assertLooksDisposable(rawUrl)` → `DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;`.
`setup()` then runs `prisma migrate deploy` and only *afterwards* records the URL in module state
(`validatedUrl`) and hands it to test workers via Vitest's `provide`/`inject`. `teardown()` acts on
`validatedUrl` alone. `globalSetup.ts` is wired up only by `vitest.integration.config.ts`, which
only `scripts/run-db-tests.mjs` passes via `--config`.

## What was implemented

- `search.integration.test.ts` — `pg_trgm` typo tolerance through the real `searchProductsHandler`;
  `REJECTED` excluded / `PENDING_REVIEW` flagged `unverified`; keyset paging over 25
  identically-named rows; `EXPLAIN` (with `enable_seqscan = off`) shows `Product_name_idx`.
- `productEdit.integration.test.ts` — two concurrent `createEdit()` calls leave exactly one PENDING
  row, **plus** a direct-insert test that bypasses `createEdit` and asserts the database itself
  answers `P2002` (new this cycle, closing F4).
- `customProduct.integration.test.ts` — three concurrent `createCustomProductHandler` calls for
  `Negroni` / `negroni` / `Négroni ` ⇒ one row + two `409 duplicate_name` carrying the winner's id;
  a `REJECTED` row does not block the name; an apply-time rename collision auto-`REJECTS` the edit.
- `migrationDrift.integration.test.ts` — `prisma migrate diff` reports no drift, **plus** direct
  `pg_indexes` assertions on both hand-written partial indexes.
- `globalSetupSafety.integration.test.ts` — new: the F1 regression tests (refused name, non-loopback
  host ⇒ `setup()` throws, `teardown()` is a no-op, a canary database survives).
- `dbTestEnv.test.ts` — 24 DB-free unit tests for the guard (runs under plain `npm test`).

---

## Test results

Environment: Node 22.24.0, vitest 5.0.5, throwaway `postgres:18-alpine` on `localhost:5433`
(database `ci`), plus two canary targets used to prove what the guard does and does not protect: a
`breadsheet_prod` database on the same cluster, and a second container reachable only on a
**non-loopback** address (`172.17.0.4:5432`). Database names/ports only below — no credentials.

| # | Command | Exit | Observed |
|---|---------|------|----------|
| 1 | `server: npm run typecheck` | 0 | no diagnostics |
| 2 | `server: npm run lint` | 0 | clean |
| 3 | `server: npm test` (no DB vars) | 1 | `Test Files 1 failed \| 46 passed \| 5 skipped (52)` — the one failure is **pre-existing on the base commit** (§ G3), green in CI. Excluding it: `46 passed \| 5 skipped`, `611 passed \| 16 skipped`; the six integration suites report as **skipped** |
| 4 | `npm test` with only `TEST_DATABASE_URL` exported | (same) | integration suites still skipped — a shell export alone changes nothing |
| 5 | `TEST_DATABASE_URL=…5433/ci npm run test:db` ×5 | 0 ×5 | `Test Files 6 passed (6)`, `Tests 36 passed (36)` every run — no flake; schema left clean, no leftover files, `canary_prod` dropped |
| 6 | `npm run test:db` with `TEST_DATABASE_URL` unset | 1 | named error before vitest starts |
| 7 | CI `Server unit & integration tests` on `11c36ef` | success | step 10 `Run real-database tests` ran after a clean `npm ci` (577 packages): `tsx scripts/run-db-tests.mjs` → `Test Files 6 passed (6)`, with `resetting the public schema` appearing twice (setup **and** teardown) |
| 8 | All 13 CI checks on `11c36ef` | success | incl. **Merge gate**, **GitGuardian Security Checks** (was `failure` in cycle 0), CodeQL, App E2E, App unit, image build |

### Re-verification of the cycle-0 repros (F1/F2/F3), each re-attacked

Canary state checked before and after every row. **No canary was touched in any of them.**

| Attack | Result |
|---|---|
| Leftover `.integration-db-handoff.json` + refused database name, via `npm run test:db` | exit 1, message printed in plain text, **zero** `resetting the public schema` lines, canary intact |
| Same with a **non-loopback host** | exit 1, `must point at a loopback host`, no connection attempted, canary intact |
| Bypass the wrapper: `vitest run --config vitest.integration.config.ts` + both vars + refused name | exit 1, no reset, canary intact |
| …same with a non-loopback host | exit 1, no reset, canary intact |
| …same with a `?host=` redirect query parameter | exit 1, no reset, both canaries intact |
| Both vars exported + plain `npm test` (F2's trigger) | exit 1 with `globalSetup did not provide a migrated database URL`; a marker table in the target database **survived** — the destructive step is unreachable from `vitest.config.ts` |
| Both vars exported + plain `npm test` against a refused name | exit 1, zero reset lines, canary intact |
| Watch mode (`vitest --config vitest.integration.config.ts`) with a refused name | guard refused, zero reset lines, canary intact |
| Watch mode with a valid disposable URL, then `SIGINT` | 36 passed, two reset lines (setup + teardown ran on interrupt), no leftover files |
| `SIGINT` during `setup()` (mid `migrate deploy`), **then** a refused run — cycle 0's exact F1 trigger | partially migrated `ci` database left behind, no leftover handoff; the refused run performed **zero** resets; canary intact; a clean rerun then passed 36/36 |
| `setup()` failing midway through `migrate deploy` (temporary bogus migration) | exit 1; exactly **one** reset line (setup only) ⇒ `teardown()` correctly a no-op on a partially migrated database; canaries intact; next clean run recovered |

### Guard attack matrix (38 URLs, each checked against the guard *and* probed with `pg`)

Re-run unchanged against this head. Every URL the guard **accepted** was then connected to and
`current_database()`, `inet_server_port()` and `search_path` recorded. **No bypass.** Rejected:
every `?host=`/`?dbname=`/`?port=`/`?options=` form, `host1,host2`, `evil,localhost`,
`localhost.evil.com`, `localhost.`, `127.0.0.2`, `127.1`, `0x7f000001`, `%2Fvar%2Frun%2Fpostgresql`,
`postgresql:///ci`, userinfo decoys, `breadsheet_prod`, `breadsheet%5fprod`, `breadsheet_%63i`,
`breadsheet%5fprod%5fci`, `…#_ci`, `//ci`, empty. Accepted and harmless: the loopback literals
(incl. `[::1]` and uppercase host/scheme), `/CI`, `%00`/`%09` names (no such database),
`/breadsheet_prod/../ci` (`pg` takes the last path segment, so the guard — which inspects the whole
path — is the stricter of the two).

Env-var vectors: `PGDATABASE`, `PGHOST`, `PGPORT`, `PGUSER`, `PGSERVICE` are all ignored when a
connection string is present (pg-connection-string always emits those keys); `PGOPTIONS` reaches
the session but cannot redirect a literal `DROP SCHEMA public`. Verified in cycle 0 with a full run
under hostile `PG*` plus a canary `DATABASE_URL` and a canary `server/.env` (dotenv never overrides
an already-set variable) — the guard code is byte-identical this cycle apart from its docstring.

### Mutation testing

Each mutation applied, suite run, then reverted (`git checkout --`; tree verified clean after each).
Seven behavioural mutations from cycle 0 were re-run against the refactored suite, plus two new ones
aimed at the fix itself.

| Mutation | Caught by | Runs |
|---|---|---|
| M1 keyset cursor `m.id >` → `>=` | `keyset paging …` | 1/1 |
| M8 drop the `p.status <> $INVISIBLE_PRODUCT_STATUS` predicate | `REJECTED is excluded …` | 1/1 |
| M9 `p.name % $q` → `p.name ILIKE $q` | `typo tolerance: "nutela" finds "Nutella"` | 1/1 |
| M7 delete `CREATE UNIQUE INDEX "one_pending_edit_per_product"` | now **three** tests, incl. the new deterministic direct-insert one | 1/1 (3 failures) |
| M10 delete `CREATE UNIQUE INDEX "custom_product_name_unique"` | `custom_product_name_unique exists …` + `concurrent creates of "Negroni" …` | 1/1 |
| **M11 revert `teardown()` to the pre-fix behaviour** (re-read `process.env`, ignore `validatedUrl`) | `globalSetupSafety` — both tests | 1/1 |
| **M12 remove `assertLooksDisposable` from `wipePublicSchema`** | `globalSetupSafety` — both tests | 1/1 |

M11/M12 matter most: they prove `globalSetupSafety.integration.test.ts` is a real regression test
for F1 and not vacuous. Cycle 0's M2 (drop the `id` tie-break), M3 (P2002 winner lookup keyed by the
raw name), M4 (remove the apply-time collision check), M5 (schema column with no migration) and M6
(delete the GIN index) were all caught then and none of those tests changed this cycle.

No test in the suite mocks anything the code under test mutates — there is no `vi.mock` anywhere in
it, and `vitest.setup.ts` does not stub `../db.js`.

---

## Cycle-0 findings — disposition

| # | Cycle-0 finding | Status |
|---|---|---|
| F1 | **BLOCKER.** `teardown()` ran `DROP SCHEMA public CASCADE` against `process.env.TEST_DATABASE_URL` with no guard; with a leftover handoff file, a *refused* run still wiped its target — proved against canaries on a refused name **and** on a non-loopback host, both destroyed | **Fixed.** The guard now lives inside `wipePublicSchema`, the only place the statement is issued, so no call site can reach it unchecked; `teardown()` acts solely on module-state `validatedUrl`, set only after guard **and** migration succeed. All eleven re-attacks above are clean, and M11/M12 prove the regression test bites |
| F2 | Exporting `INTEGRATION_DB_ACTIVE` in a shell made plain `npm test` destructive | **Fixed structurally.** `globalSetup` is only in `vitest.integration.config.ts`; `vitest.config.ts` cannot reach it. With both vars exported, `npm test` now fails loudly (`globalSetup did not provide a migrated database URL`) and touches nothing. Note the deliberate trade-off: that combination now **fails** rather than skipping — correct, and documented in `vitest.config.ts` |
| F3 | The guard's refusal reason never reached the operator (vitest's reporter crashed formatting it) | **Fixed where it counts.** `run-db-tests.mjs` imports the same guard (via `tsx`) and validates *before* spawning vitest, printing the reason plainly: verified for both the refused-name and non-loopback cases. Bypassing the wrapper still shows vitest's garbled `code.charCodeAt` error (§ G2) — acceptable, since that path is not the documented entry point |
| F4 | `backend.md` overstated what the pending-edit race test proves | **Fixed, and then some.** The doc now states the measurement (`with the index removed the concurrency test still passed ~1 run in 5` — exactly what I measured), and a new direct-insert test proves the index deterministically |
| F5 | GitGuardian flagged the fake `PASSWORD` literal; the PR had a failing check | **Fixed.** GitGuardian is `success` on `11c36ef`; the branch was re-cut to drop the flagged commit |
| F6 | `CLAUDE.md`/`README.md` not updated for the new command | **Partly fixed.** `README.md` now documents `npm run test:db`; `CLAUDE.md` § Commands › Backend still omits it (§ G4) |
| F7 | The handoff file carried the password to disk | **Fixed.** Replaced by Vitest's `provide`/`inject`; `globalSetup.ts` deletes a legacy leftover unconditionally, and `.gitignore` keeps ignoring the path |

## New findings this cycle

### G1 — Medium (follow-up): the safety test drops a *sibling database*, widening the blast radius

`globalSetupSafety.integration.test.ts`'s `beforeAll` runs
`DROP DATABASE IF EXISTS "canary_prod"` → `CREATE DATABASE "canary_prod"`, and `afterAll` drops it
again. Verified empirically: a **pre-existing** `canary_prod` database on the cluster, holding a
table of its own, was destroyed by an otherwise normal `npm run test:db` run.

```
before: psql -d canary_prod -c 'SELECT * FROM precious'  →  pre-existing-canary_prod-someone-elses-data
TEST_DATABASE_URL=…5433/ci npm run test:db               →  Tests 36 passed (36)
after : psql -d canary_prod                              →  FATAL: database "canary_prod" does not exist
```

The documented contract is "the `public` schema of the database `TEST_DATABASE_URL` names"; this
quietly extends it to "any database named `canary_prod` on that cluster". The guard validates the
*database name*, not the cluster — `postgresql://…@localhost:5432/breadsheet_test` passes, and that
may well be a developer's main local Postgres. Probability is low (who keeps a `canary_prod`?),
impact is a dropped database, and CI is unaffected (ephemeral container). Not a merge blocker in my
judgement, but a two-line fix: name the canary per run (`canary_prod_<fixtureToken()>`) and drop the
pre-emptive `DROP DATABASE` so a pre-existing database makes `CREATE DATABASE` fail loudly instead of
being destroyed. Worth one sentence in `backend.md` § Safety either way, since the section currently
describes a narrower blast radius than the suite actually has.

### G2 — Low: the safety test's admin connection comes from `process.env`, not the injected URL

`beforeAll` calls `getIntegrationDbUrl()` (good — it proves `globalSetup` ran) but then builds its
`Client` from `process.env[DB_TEST_ENV_VAR]`. In a real run those are the same string, and workers
inherit a fixed environment, so I could not make them diverge; still, the server it creates and drops
a database on is only validated *indirectly*. Using `getIntegrationDbUrl()` for the connection too
would make "only ever the validated disposable server" true by construction rather than by argument.
Pairs naturally with G1.

### G3 — Information: one pre-existing test failure in this sandbox, not from this ticket

`src/__tests__/rateLimiters.test.ts` fails 3 of its 10 tests locally with
`Error: Duplicate route discovered: POST / — the live router tree has it more than once`. Confirmed
**pre-existing on the base commit** (checked out `1d5622d` and reproduced it there) and green in CI
on both heads, so it is a local `node_modules`/router-introspection artefact of this sandbox, from
TICKET-P9-012 (`6b54c49`), not a P9-011 regression. Flagged only so nobody attributes it here.

### G4 — Low: `CLAUDE.md` § Commands › Backend still omits `test:db`

Every other `server` npm script is listed there, and `CLAUDE.md`'s own Mandatory Post-Implementation
Steps require an update when commands change. `README.md` and `backend.md` cover it well; the file
agents read first does not. Outside the reviewer's write scope.

### G5 — Information

- When `run-db-tests.mjs` refuses early, a legacy `.integration-db-handoff.json` is not deleted
  (only `setup()` does that). Inert — nothing reads it any more — but a password-bearing leftover
  from an older checkout can outlive a refused run.
- No credentials leak into output: the only connection detail printed anywhere in a run is Prisma's
  own `Datasource "db": PostgreSQL database "ci", schema "public" at "localhost:5433"` — no user, no
  password. The guard's own messages never contain the URL (asserted by `dbTestEnv.test.ts`).
- Still true from cycle 0 and worth keeping in mind: the guard accepts **any port** on a loopback
  host, so a database named e.g. `breadsheet_test` on a developer's main Postgres is a legitimate
  target by design.

### Verified-accurate doc claims (checked, not assumed)

- `prisma migrate diff` really is blind to both hand-written partial indexes: with
  `one_pending_edit_per_product` (M7) or `custom_product_name_unique` (M10) removed from their
  migrations, the `migrate diff` test still reported "No difference detected" while the `pg_indexes`
  assertions failed.
- "With the index removed the concurrency test still passed ~1 run in 5" — measured 1/5 in cycle 0.
- `teardown()` leaves a long-lived local container clean — `\dt` shows no tables after a run.
- `tsx` is a `devDependency` (`^4.23.15`), so plain `npm ci` installs it; CI proves the script runs
  from a clean install.

---

## Acceptance criteria

All four executed, all four met; the boxes are ticked in `FEATURES.md`.

| AC | Evidence |
|---|---|
| CI runs the real-DB suite on every PR touching `server/`, and it fails if `searchProducts` stops excluding `REJECTED` or stops matching "nutela" → "Nutella" | CI step `Run real-database tests` green on `11c36ef` after a clean `npm ci`, all six suites executing; the `server` job's `paths-filter` is `server/**` (so `prisma/` counts); M8 and M9 each fail the suite |
| A second `PENDING` edit for one product is refused by the database in that suite | `productEdit.integration.test.ts` green 5/5 runs; the new direct-insert test asserts `P2002` with `createEdit` bypassed entirely, so the index is provably the mechanism; M7 fails three tests |
| `custom_product_name_unique`: concurrent `Negroni`/`negroni`/`Négroni ` ⇒ one row + `409 duplicate_name` with the winner's id; `REJECTED` does not block the name; plus the apply-time rename collision | all three tests green 5/5; `createCustomProduct` has no app-level pre-check, so M10 (index removed, fails 1/1 here and 3/3 in cycle 0) shows the index is the only gate; cycle-0 M3 and M4 fail the winner-id and apply-time assertions respectively |
| Locally, `npm test` without the guard var still needs no database | rows 3–4; cycle 0 additionally ran it with `DATABASE_URL` pointed at an unreachable port with identical results |

## Open questions / follow-ups

1. **G1** — fix the canary database's name and creation (two lines), and widen `backend.md` §
   Safety to say the suite also creates and drops a `canary_prod` *database* on the target cluster.
   Owner's call whether that lands before the merge or straight after.
2. **G2** — build the safety test's admin client from `getIntegrationDbUrl()`.
3. **G4** — add `test:db` to `CLAUDE.md` § Commands › Backend.
4. Still open from cycle 0, unchanged and out of scope: no test drives the `ratingCount` tie-break
   (no fixture creates `Rating` rows), and `brand` matching / `Product_brand_idx` are unexercised —
   only `name` is covered.
