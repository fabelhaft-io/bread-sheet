# TICKET-P6-002 Slice A (group membership, server) — Review Findings

**Verdict: `BLOCKED`.**
**Branch:** `agent/P6-002-a` · **HEAD:** `f1c3b862fdcf94390c2d73e32a0ab53baaef824e` ·
**Base:** `origin/main` (`b61396ba799330c24cec8ed65797d3971cf49e99`) ·
**Implementer commit:** `7cc761c2c708268fd42d553bff4b2e9e6915c931` · **Reviewed:** 2026-12-24

The full declared test matrix is green, the authorization matrix is clean against every actor I
could construct, and the documentation is unusually accurate. Two defects block the merge, both
found by executing the real app against real Postgres rather than by reading:

- **F1** — the router guards' authorization decision is never re-validated inside the service's
  transaction, so an admin demoted *while their request is in flight* still deletes the group,
  kicks members, **promotes another member to `ADMIN`**, and regenerates the invite code. Chained,
  this strands a group with members and **zero admins**, unrecoverable through the API — the exact
  state `groupService.ts`'s own docstring says the design exists to prevent.
- **F2** — the invite-code uniqueness retry cannot work. A `P2002` inside a Prisma interactive
  transaction aborts it, so the retry's next `INSERT` raises `P2039` and the caller gets a `500`.
  Proven by forcing a collision; claimed as working in four places.

Neither needs a product decision; both have small, local fixes. No `FEATURES.md` boxes have been
ticked (P6-002 or P7-002), and no PR action was taken.

---

## Current State

Slice A is server-only: `git diff b61396b...HEAD -- bread-sheet-app` is **0 files**. 46 files
changed, +3067/−74, of which the implementer's own commit is 45 files (`FEATURES.md`'s slice
breakdown came from the coordinator's `43237db`).

What is built, and was executed end-to-end:

- `Group` gains `createdByUserId?`/`createdAt`; `GroupMember` gains `joinedAt` and promotes `role`
  from an unvalidated `String` to a real `GroupRole` enum; both FKs become `onDelete: Cascade`.
  One hand-written migration (`20261224180645_group_management_roles_and_timestamps`) with an
  `ALTER COLUMN ... TYPE ... USING` cast rather than Prisma's drop-and-recreate.
- `middlewares/groupAuth.ts` — `requireGroupMember` / `requireGroupAdmin`, composable, mounted in
  the router, attaching the looked-up membership row to the request.
- `routes/groupRoutes.ts` — all ten membership endpoints, `router.param` UUID validation on `:id`
  and `:userId`, `/join` and `/members/me` registered ahead of their parameterised siblings.
- `services/groupService.ts` — advisory-lock-guarded mutations (domain `1` + `hashtext(userId)`
  for the 20-group cap, domain `2` + `hashtext(groupId)` for everything on one group), typed
  domain errors, last-admin invariant.
- `services/inviteCode.ts` — 8 chars from a 30-symbol alphabet, `crypto.randomBytes` with
  rejection sampling; `normalizeInviteCode`.
- `validators/groupValidator.ts`, `validators/userValidator.ts`, `constants/groupConfig.ts`,
  `middlewares/rateLimit.ts#joinLimiter`, `controllers/userController.ts#updateMe`.
- Docs: `backend.md` (middleware table, data model, full endpoint table, race-safety,
  existence-hiding, invite codes, display names), `data.md` (§1.2 username visibility, group
  membership and identity rows, ERD, §GDPR right-of-access correction), 11 new Bruno requests.

---

## Test Results

Every row below was executed in this environment. `TEST_DATABASE_URL=postgresql://ci:ci@localhost:5433/ci`
(Postgres 18.7, throwaway).

| Command | Where | Exit | Observed |
|---|---|---|---|
| `npm run typecheck` | `server/` | 0 | clean |
| `npm run lint` | `server/` | 0 | clean |
| `npm test` | `server/` | 0 | 53 files passed, 7 skipped · 702 tests passed, 27 skipped |
| `npm run test:db` (run 1) | `server/` | 0 | 8 files passed · 47 tests passed |
| `npm run test:db` (run 2) | `server/` | 0 | 8 files passed · 47 tests passed |
| `npm run test:db` (run 3) | `server/` | 0 | 8 files passed · 47 tests passed |
| `npm run typecheck` / `lint` / `test` | `bread-sheet-app/` | `not_run` | **Environment gap, incidental suite.** `ls bread-sheet-app/node_modules` → 0 entries; `expo` and `jest` report `sh: 1: … not found`. The ticket's diff touches **no** frontend file, so this suite is incidental, not the deliverable (guardrails, "Native E2E" / "Verification"). |
| `npm run test:e2e` (Playwright) | `bread-sheet-app/` | `not_run` | Same environment gap; no UI-reachable change in this slice. |
| `npm run test:maestro` | `bread-sheet-app/` | `not_run` | Out of scope — the diff touches no camera/scan code. |

### Reviewer QA executed on top of the declared matrix

Written as throwaway suites in a scratch copy of `server/` (`/home/claude/qa-p6002/server`,
`node_modules` symlinked) so the worktree stayed pristine — `git status --porcelain` was clean
throughout. Each boots the **real** `app.ts`, the real routers, guards, controllers, services,
Prisma and database; only `requireAuth` is replaced (no Supabase here) and, where noted, the rate
limiters.

| QA suite | Result |
|---|---|
| Authorization matrix: 10 endpoints × 7 actors | 12 checks, all as specified except where noted below |
| Guard-removal mutation testing: 7 routes × remove, 5 × downgrade, 3 × drop `requireRegistered` | 12 of 15 mutations caught; **3 not caught** (F3) |
| Role races over HTTP (kick↔demote, leave↔demote, delete/regenerate/kick ↔ join), 8–18 iterations each | no invariant violation found without an artificially widened window |
| Deterministic TOCTOU (service parked on its own advisory lock from an independent `pg` connection) | **4 of 4 admin writes performed by a demoted actor** (F1) |
| Limits at the boundary + 100 parallel joins | correct; no pool exhaustion, no transaction timeout |
| Invite-code randomness (20 000 draws), normalisation, ReDoS, collision retry | randomness excellent; **retry broken** (F2) |
| Input fuzzing: 25 create cases, 14 `users/me` cases, 12 join cases | one `500` (F4); no prototype pollution |
| Migration on a database with data (clean / lowercase / unknown / empty role values) | fails loudly, **half-applies** (F10) |
| Rolling deploy (old client writing `role` as an untyped string parameter) | compatible |

---

## Findings by severity

### F1 — BLOCKER. The guard's decision is never re-checked at write time, so a demoted admin's in-flight request still executes — and can leave a group with zero admins

`requireGroupAdmin` reads `GroupMember` once, in the router. Every service function then takes its
advisory lock and writes **without re-reading the actor's role** — `renameGroup`, `deleteGroup` and
`regenerateInviteCode` never look at the actor at all, and `kickMember` / `changeMemberRole` read
only the *target*. Anything that commits in the gap between the guard's `SELECT` and the service's
write is invisible to the write.

Executed proof (`qaToctou.integration.test.ts`): a second `pg` connection holds
`pg_advisory_xact_lock(2, hashtext(groupId))`, so the service parks inside its own transaction
after the guard has already passed; the actor is then demoted; the lock is released.

```
[TOCTOU DELETE /:id]                       actorRoleAtWrite=MEMBER response=204 groupExists=false
[TOCTOU DELETE /:id/members/:userId]       actorRoleAtWrite=MEMBER response=204 members=2
[TOCTOU PATCH /:id/members/:userId ADMIN]  actorRoleAtWrite=MEMBER response=200 admins=2   <- escalation
[TOCTOU POST /:id/code/regenerate]         actorRoleAtWrite=MEMBER response=200
```

The third line is a privilege escalation that outlives the request: a demoted admin's in-flight
`PATCH` promotes a confederate to `ADMIN`, and that row stays.

Chained, the same window breaks the invariant the service docstring names explicitly
(`changeMemberRole`: *"a group with zero admins could never again reach any admin-only route
(including this one), permanently locking it"*). Admins A and B plus member C; A's kick of B is
parked on the lock while B demotes A (`qaInvariant.integration.test.ts`):

```
[INVARIANT kick-by-demoted-admin] kick=204 members=2 admins=0 roles=["MEMBER","MEMBER"]
[INVARIANT recovery attempts]
user d6925ab8 (MEMBER): self-promote=403 delete-group=403
user 79457162 (MEMBER): self-promote=403 delete-group=403
```

The group is dead: it cannot be renamed, deleted, have its code seen or regenerated, or have
anyone promoted. The only exit is for every member to leave one at a time (which does eventually
delete it), then re-create and re-invite. No data is lost — ratings have no FK to either table —
but the group and its invite code are unrecoverable.

Without the artificial lock the window is just the few milliseconds between the guard's query and
the service's `pg_advisory_xact_lock`; 18 unsynchronised HTTP race iterations never hit it
(`[R1]`/`[R2]` in the race log, 0/8 and 0/8). It is still reachable: the window widens under
connection-pool contention (`pg` defaults to `max: 10` and `db.ts` sets no `max`), and two admins
doing routine housekeeping at the same moment are enough. It is also trivially widened by an
attacker who can slow the server.

**This is the one AC that an executed test contradicts** — *"Only admins see the invite code,
rename, kick, change roles, regenerate, or delete."*

**Suggested fix (small and local):** inside each service transaction, after taking the lock,
re-read the acting user's own `GroupMember` row and re-assert `role === ADMIN` before writing —
pass `actingUserId` to `renameGroup`/`deleteGroup`/`regenerateInviteCode`/`changeMemberRole` the
way `kickMember` already receives it. Additionally, `kickMember` should refuse to remove the last
remaining `ADMIN` while other members remain (today it reasons "the actor remains an admin", which
F1 shows is not guaranteed at write time). `requireGroupAdmin`'s 403 then becomes the fast path,
and the transaction becomes the authority — the same two-layer shape `productEditService` already
uses for its one-pending-edit rule.

**Open question for the implementer:** when the re-check fails mid-transaction, should the response
be `403 group_admin_required` (consistent with the guard) or a new `409`? A `403` is simplest and
is what a client can already handle.

### F2 — BLOCKER. The invite-code uniqueness retry is dead code; a collision is a `500`, not a retry

`createGroupWithUniqueCode` and `regenerateUniqueCode` wrap a 10-attempt loop around
`tx.group.create` / `tx.group.update`, catching `P2002` and continuing. Inside a Prisma
**interactive transaction** there are no per-statement savepoints: the `P2002` aborts the
transaction, and the retry's next statement fails with `P2039`, which `isUniqueViolation` does not
match, so it is rethrown and the caller sees a generic `500`.

Executed proof, first at the DB layer:

```
[R7 retry-inside-transaction] first-insert-threw:P2002; retry-insert-threw:P2039: Invalid `tx.group.create()` invocation …
```

then through the real HTTP endpoints, with `generateInviteCode` mocked to return an
already-taken code exactly once (`qaToctou.integration.test.ts`):

```
[CODE COLLISION create]     first-generated-code-collides -> 500 {"message":"Something went wrong on our end. Please try again."}
[CODE COLLISION regenerate]                              -> 500 {"message":"Something went wrong on our end. Please try again."}
```

No test exercises this path — `grep -rn "collision\|retry\|MAX_CODE_ALLOCATION" src --include=*.test.ts`
returns nothing for invite codes. The behaviour is asserted as working in four places:
`groupService.ts` (`createGroupWithUniqueCode` / `regenerateUniqueCode` docstrings),
`schema.prisma`'s `Group` comment, `inviteCode.ts`'s docstring ("Callers are responsible for the
uniqueness retry"), `backend.md` ("Unique, retried on a collision (`P2002`) up to 10 times"), and
the ticket text itself ("generated with a collision retry").

The real-world probability is tiny — 30⁸ ≈ 6.56 × 10¹¹ codes, so at 10 000 groups a single insert
collides with p ≈ 1.5 × 10⁻⁸ — which is precisely why this will never be noticed until it happens.

**Suggested fix:** generate the candidate code *before* opening the transaction and retry the whole
transaction on `P2002` (the pattern `customProductService` uses for `nameKey`), or run the retry
loop via `tx.$executeRaw` with an explicit `SAVEPOINT`/`ROLLBACK TO SAVEPOINT`. Either way, add a
test that forces one collision — mocking `generateInviteCode` to return a taken code once is
enough, and would have caught this.

### F3 — Medium. `requireRegistered` can be removed from two routes with the whole suite staying green

The implementer's claim that guard removal is caught "by construction" holds for the **group**
guards — I removed each of the seven, and downgraded `requireGroupAdmin` to `requireGroupMember` on
five, and every one of those twelve mutations went red in `groupRouteGuards.test.ts`:

| Mutation | Suite result |
|---|---|
| drop `requireGroupMember` from `GET /:id` | 3 tests fail |
| drop `requireGroupAdmin` from `PATCH /:id` / `DELETE /:id` / `DELETE /:id/members/:userId` / `PATCH /:id/members/:userId` / `POST /:id/code/regenerate` | 2 tests fail each |
| drop `requireGroupMember` from `DELETE /:id/members/me` | 1 test fails |
| downgrade admin→member on `PATCH /:id` / `DELETE /:id` / `POST /:id/code/regenerate` | 1 test fails each |
| drop `requireRegistered` from `POST /api/groups` | 1 test fails (`403s an anonymous caller`) |
| **drop `requireRegistered` from `POST /api/groups/join`** | **full suite green: 702 passed** |
| **drop `requireRegistered` from `GET /api/groups/:id`** | **full suite green: 702 passed** |

The shipped behaviour is correct — I drove all ten endpoints with an anonymous token and got
`403 { error: 'Registration required' }` from every one — but the AC *"Anonymous tokens receive
`403` from every group endpoint"* rests on a single test covering a single endpoint.
`groupController.test.ts`'s `403s an anonymous caller` is parameterisable over the same route list
`groupRouteGuards.test.ts` already maintains.

### F4 — Low. A NUL byte in any string field is a `500`

```
POST /api/groups          name="ab\u0000cd" -> 500
PATCH /api/groups/:id     name="ab\u0000cd" -> 500
PATCH /api/users/me   username="ab\u0000cd" -> 500
POST /api/custom-products name="ab\u0000cd" -> 500   <- pre-existing, same shape
```

Postgres `text` cannot store `U+0000`, and neither validator rejects it, so user input reaches the
error handler as an unexplained server error. Pre-existing across the codebase (custom products
behave identically), so this is a **follow-up, not a blocker** — but the cheapest fix is a shared
`rejectControlCharacters` helper used by all three name/username validators.

### F5 — Low. An upper-case UUID passes `isValidUuid` but never resolves

`GET /api/groups/<ID-IN-UPPERCASE>` as a genuine `ADMIN` returns
`403 not_a_group_member`: `router.param` accepts the upper-case form, but `Group.id` is a
case-sensitive `text` column, so the membership lookup misses. Fails closed (no security impact),
but it is an avoidable 403 for a correct client. Either lower-case the segment in `router.param`
or document that ids are case-sensitive. Every other variant behaves: braced, URN, dashless,
`%20`/`%0a`-suffixed and SQL-injection-shaped values all `400 invalid_group_id`.

### F6 — Low. One route can answer `404` where every other answers `403`

`getGroupDetail` uses `findUniqueOrThrow`; if the group is deleted between the guard's lookup and
that read, the caller gets `404 { code: 'not_found' }` instead of the uniform `403`. Race-only (the
membership row is cascaded, so the next request 403s), and it leaks nothing to an outsider — but
it is the single crack in an otherwise airtight existence-hiding story. `findUnique` + an explicit
403 on `null` closes it.

### F7 — Low. A code that normalises to the empty string reaches the database

`validateGroupJoin` checks `code.length === 0` on the **raw** string, so `{"code":"  --  "}`
normalises to `''` and performs a `Group.findUnique({ where: { code: '' } })` before 404ing. Correct
outcome, pointless query; check the normalised value instead.

### F8 — Low. The stated reason for leaving `userLimiter` off group writes does not hold

`groupRoutes.ts` argues that *"the number of writes one account can even attempt in a window is
bounded by that cap long before `userLimiter`'s 60/15min would matter"*. That is true of
**successful** writes only. `PATCH /api/groups/:id` (rename) is unbounded, `DELETE
/:id/members/:userId` against a non-member returns `404` unboundedly, and `POST /api/groups` at the
cap returns `409` while still opening a transaction and taking an advisory lock each time. The
actual ceiling is `apiLimiter` — 100 req/15 min, **IP-keyed**, not per account. It also sits oddly
beside `PATCH /api/users/me`, a write this same PR *does* put behind `userLimiter`.

The outcome is defensible (100/15 min per IP is a real bound, and `joinLimiter` correctly covers
the one guessable-input route); the **reasoning in the comment and in `backend.md` is not**, and a
future reader will rely on it. Either reword it to "`apiLimiter` is the bound; these writes are not
hot enough to warrant a second one", or add `userLimiter` for consistency with `PATCH /users/me`.

### F9 — Low. One new unit test passes regardless of the behaviour it names

`groupAuth.test.ts:52` — *"answers the SAME 403 body for a group that does not exist at all as for
a real group the caller is not in"* — sets `mockFindUnique.mockResolvedValue(null)` for **both**
halves and then asserts the two responses match. The mock freezes exactly the state that would
distinguish the two cases, so the test cannot fail on any implementation. The property is genuinely
true (`group.integration.test.ts` proves it against real rows, and my own matrix confirmed
byte-identical bodies and indistinguishable timing — ghost median 1.80 ms vs. real-foreign
2.02 ms across 40 samples each), so this is a redundant test, not a false claim. Worth deleting or
replacing with the real-DB version.

### F10 — Informational. The enum migration fails loudly but half-applies

Asked directly, with a pre-migration database seeded with `GroupMember.role = 'admin'`:

```
Error: P3018 … Database error code: 22P02
ERROR: invalid input value for enum "GroupRole": "admin"
_prisma_migrations: finished=f  rolled_back=f  applied_steps_count=0
```

Loud, and `migrate deploy` halts, so `scripts/start.sh` fails and the new ECS task never serves.
But the database is **not** left untouched:

```
AFTER: FKs on GroupMember ->  (0 rows)          <- both foreign keys dropped
AFTER: Group columns      ->  id, name, code, createdAt, createdByUserId
AFTER: GroupMember.role   ->  still text
AFTER: GroupRole type     ->  exists
```

Prisma does not wrap this file in a transaction, so the statements before the failing cast stay
applied — including the two `DROP CONSTRAINT`s, which silently removes referential integrity from
`GroupMember` until someone runs `prisma migrate resolve` and repairs it by hand.

**Not reachable on this repo's data:** `git grep GroupMember b61396b -- server/src` returns nothing
outside tests — no code has ever written these tables, and no `/api/groups` route existed, so both
tables are empty in dev and prod and the cast cannot fail. Recorded because the migration deploys
automatically on merge and the mitigation is two lines (`BEGIN;` / `COMMIT;` around the file, or a
pre-flight `UPDATE "GroupMember" SET role = upper(role)` plus an assertion).

Scenarios run: clean `ADMIN`/`MEMBER` (succeeds, rows preserved, `role` becomes `GroupRole`),
lower-case `admin` (fails as above), `OWNER` (fails as above), empty string (fails as above).

**Rolling deploy is safe.** Against the migrated schema, an old server's writes still work —
`pg` sends parameters untyped and Postgres infers the enum:

```
old-style insert role=ADMIN: OK
old-style insert role=owner: rejected -> invalid input value for enum "GroupRole": "owner"
old-style read: [{"id":"m1","role":"ADMIN"}]
old-style Group insert (no createdAt/createdByUserId columns): OK
```

Since no pre-ticket code touched these tables at all, there is in fact nothing for an old task to
break.

### F11 — Nit. Bruno collection

- `Users/update-me.bru` is `seq: 7`, colliding with `Users/merge-category.bru` (`seq: 7`).
- `{{targetUserId}}` is referenced by `kick-member.bru` and `change-member-role.bru` but is set
  nowhere and is absent from `environments/local.bru`, so both requests `400 invalid_user_id`
  out of the box. (Consistent with the existing `{{categoryId}}` practice, so a convention
  question rather than a regression — but `create-group.bru` already demonstrates the better
  pattern with its `script:post-response`, and `get-group.bru` could set `targetUserId` from the
  member list the same way.)
- Everything else checks out: all ten group endpoints covered, every URL matches a mounted route,
  response/error shapes in the `docs` blocks match what I observed over the wire.

### F12 — Reported, not a defect. Username impersonation inside a group

Two members of the same group can carry byte-identical display names, as well as zero-width-joined
and Cyrillic-homoglyph variants:

```
exactDup=200  zeroWidth=200  cyrillic=200
members=["2ad54241Jano","2ad54241Jаno"]      <- second 'а' is U+0430
```

`User.username` is deliberately not `@unique` (the ticket: *"two households may legitimately contain
a 'Mum'"*), and the member list carries `userId` alongside each name, so a client can disambiguate.
Flagging it as asked, with no change demanded: once Slice C attributes a rating to a name inside a
group, the Slice B/D member list should show something stable next to the name (join date is
already in the payload), and a confusable-script check at `PATCH /users/me` would be a Phase 7
hardening item, not a Slice A one.

---

## What held up under attack

Recorded because these are the claims the ticket actually makes, and they are all true.

**Authorization matrix.** Ten endpoints × seven actors, over the real router:

| Actor | Result |
|---|---|
| No token | `401` on all ten |
| Guest (anonymous JWT) | `403 { error: 'Registration required' }` on all ten |
| Registered outsider | `403` on all seven group-scoped routes; the three unscoped routes (`GET /`, `POST /`, `POST /join`) behave as designed |
| Kicked ex-member | identical to an outsider — the membership row is gone, nothing lingers |
| Admin of a different group | identical to an outsider |
| Plain member | `200` on `GET /:id`, `403 group_admin_required` on all five admin routes |
| Admin | all routes succeed |

**No existence leak.** A ghost group id and a real group the caller is not in return byte-identical
`403 { code: 'not_a_group_member', … }` on all seven scoped routes, with no timing signal (medians
1.80 ms vs 2.02 ms over 40 samples each). `GET /api/groups` returns only the caller's own groups.

**No PII leak.** `GET /api/groups/:id` returns `{ userId, username, role, joinedAt }` per member and
never an email (asserted against the response body). `code` is a string for an `ADMIN` caller and
`null` for a member. `username` appears in exactly two places in non-generated source —
`groupController.serializeMember` and `userController.updateMe` — so the "fellow members only"
rule holds by construction.

**IDOR via `:userId`.** Kicking or role-changing a user who is a member of a *different* group
returns `404 member_not_found` and leaves that other group's row untouched (verified in the DB,
including the role).

**Concurrency and limits.** 100 parallel joins of one group completed in **596 ms** with
`{"200": 99, "409": 1}` — the 409 is `group_full` landing exactly on the 100th member, which is
correct. No pool exhaustion, no `P2028`/`P2034`, no deadlock, no advisory lock held past its
transaction. The 20-group cap over HTTP: 20 × `201` then `409 group_limit_reached` with copy that
names the limit, and a subsequent *join* also `409`s — confirming the cap is one budget for created
and joined groups. Concurrent creates/joins at the boundary neither exceed nor undershoot the cap.
Delete-vs-join, regenerate-vs-join and kick-vs-join all resolve cleanly (18 iterations) with no
orphan rows; a global `LEFT JOIN` scan found **0** `Group` rows without members.

**Invite codes.** 20 000 draws: 20 000 distinct, all 30 alphabet symbols used, maximum relative
deviation from uniform **3.3 %** — rejection sampling is doing its job. Normalisation accepts
lower-case, spaces and dashes in any arrangement. Regeneration kills the old code immediately
(`404` on the old, `200` on the new, same group). `normalizeInviteCode` is linear: 0.006 ms at the
64-char cap, 0.056 ms on a 100 000-char adversarial input — the repo's ReDoS convention is met, and
the input is capped at the validator anyway.

**Brute-force limiter.** `joinLimiter` counts *failed* attempts: ten `404`s then
`[429, 429, 429, 429]`, with `ratelimit-limit: 10` proving it is `joinLimiter` and not `apiLimiter`
firing. Keyed per user — a second account is unaffected (`404`) while the first is locked out.
`rateLimiters.test.ts` was extended properly: the route↔limiter table is generated by walking the
live router tree, so a new group route or a dropped limiter fails that test.

**Input validation.** 25 create cases, 14 `users/me` cases, 12 join cases. Strict allowlists
everywhere: unknown keys (including `autoShare`, `code`, `role`, `id`) `400` rather than being
silently dropped; `__proto__`, `constructor` and `prototype` all `400` and `({}).polluted` stayed
`undefined`. Boundaries exact: group name 1 ✓ / 40 ✓ / 41 ✗, username 1 ✗ / 2 ✓ / 30 ✓ / 31 ✗, join
code 64 ✓ / 65 ✗. Raw-length-before-trim is applied consistently (40 spaces + `A` is rejected as
41 raw chars; 38 spaces + `AB` is accepted and stored as `AB`), matching the
`customProductValidator` convention the comments cite. Emoji, zero-width, RTL-override and
newline-bearing names are accepted and round-trip intact — correct for a user-chosen label.

**Display-name gate.** Creating or joining without a `User.username` is
`409 { code: 'username_required' }`, and a whitespace-only username on the row is treated as unset
(also `409`). After `PATCH /api/users/me`, the same join succeeds.

**Docs.** Unusually accurate for a change this size. `backend.md`'s middleware table, endpoint
table, race-safety, existence-hiding and display-name sections all match what I observed; the
removal of the never-implemented `GET /users/me` / `PATCH /users/me` rows and the correction of the
GDPR right-of-access line are both right. `data.md`'s new §1.2 rows describe the real visibility
rule. The single documented claim I found to be false is the invite-code retry (F2).

**Comments.** Rationale, not history — no "review finding Fn" or changelog prose in the new code
(the one `previously RESTRICT` line in the migration is explaining the FK change, which is apt).
Density is high but matches the house style: `groupService.ts` 18 %, `groupRoutes.ts` 25 %,
`groupAuth.ts` 19 %, `groupController.ts` 7 %. Two places are long enough to belong in
`backend.md` instead, where a version of each already exists: `inviteCode.ts` (54 % — the
rejection-sampling arithmetic is explained twice) and `groupRoutes.ts`'s 20-line `userLimiter`
rationale (which is also the one that is wrong — see F8).

---

## Interpretations the coordinator asked me to judge

**"20 groups counts created plus joined."** Correct, and the right reading. The ticket says "20
groups per user"; the cost a group imposes on a user is membership, not authorship, and `GET
/api/groups` — the list the cap is really protecting — is keyed on membership. Counting only
created groups would let a user sit in 500 groups. Verified over HTTP: 20 creates succeed, the 21st
and 22nd `409`, and a *join* at that point also `409 group_limit_reached`.

**"The sole admin can never be demoted."** Correct, and better than the alternative. The ticket only
mandates the *leave* case (`409` for the last admin with members remaining); the implementer
extended the same reasoning to demotion and wrote down why — a demotion keeps the group alive,
and a zero-admin group can never again reach an admin-only route. I verified that consequence
experimentally rather than taking it on trust: in a group forced to zero admins, every remaining
member gets `403` from both self-promotion and delete (see F1). The sole-admin-sole-member case
still has its escape hatch — leaving deletes the whole group rather than stranding it. Endorse as
built; note only that F1 reaches the same stranded state by another route, which is why F1 blocks.

---

## API ergonomics (no UI in this slice, so this is about the shape Slice B must consume)

- **No way to read your own display name.** There is no `GET /api/users/me`. Slice B's
  "prompt for a display name first" flow therefore cannot know whether one is set without
  attempting a create/join and parsing `409 username_required`, or caching locally what it last
  wrote. That is an awkward flow to build and a worse one offline. Adding `GET /api/users/me`
  returning `{ id, username }` would cost a few lines here and remove a round of guessing from
  Slice B. Worth deciding before Slice B starts.
- **`cannot_kick_self` is a `403`.** It is a request-shape error ("use leave instead"), not an
  authorization failure — the caller *is* an admin. `400` would let the client branch on status
  alone; as built, Slice B has to inspect `code` to tell "you may not do this" apart from "you
  asked for the wrong endpoint".
- **`code: null` vs. omission.** `GET /api/groups/:id` returns `code: null` to a non-admin rather
  than omitting the key. Harmless and arguably clearer, but it does advertise that a code exists
  and is being withheld; `submittedByUserId` in `serializeProduct` takes the opposite approach for
  the same kind of decision. Pick one convention.
- **`POST /api/groups/join` returns `200`, not `201`,** for a call that creates a membership. This
  matches the ticket's own endpoint table, so no change — just noting it so Slice B's client
  doesn't check for `201`.

---

## Lines for `CLAUDE.md` (for the owner to add — the reviewer does not edit this file)

Under **Backend → Data Model**, replacing the current `Group`/`GroupMember` mentions in the "Core
models" paragraph:

> `Group` (TICKET-P6-002 Slice A — `id` UUID, `name` 1–40 chars, `code` `@unique` — the 8-character
> invite code, `createdByUserId?`, `createdAt`), `GroupMember` (`userId`, `groupId`,
> `role GroupRole ADMIN|MEMBER` — promoted from an unvalidated `String` to a real enum in
> `20261224180645_group_management_roles_and_timestamps`, `joinedAt`; `@@unique([userId, groupId])`;
> both FKs `onDelete: Cascade`, and `Rating` has no FK to either, so deleting a group never touches
> ratings)

A new paragraph under **Backend**, after "Product search":

> **Groups — membership (TICKET-P6-002 Slice A):** ten endpoints under `/api/groups`, all
> `requireAuth` + `requireRegistered`. `middlewares/groupAuth.ts` adds two composable **router-level**
> guards — `requireGroupMember` and `requireGroupAdmin` — that look up `GroupMember(userId, groupId)`
> once and attach the row to the request, so controllers never re-derive the decision; a non-member
> and a non-existent group id get the **identical** `403 { code: 'not_a_group_member' }`, so the API
> cannot be used to probe which group ids are real. `:id`/`:userId` are UUIDs and 400 via
> `router.param` before any guard runs. `services/groupService.ts` holds every mutation that has a
> cross-row invariant (the 20-groups-per-user cap, the 100-members-per-group cap, the last-admin
> rule) inside a transaction that first takes `pg_advisory_xact_lock` — domain `1` +
> `hashtext(userId)` for the per-user cap, domain `2` + `hashtext(groupId)` for everything about one
> group; `joinGroup` is the only caller taking both and always takes 1 before 2, so the ordering
> cannot deadlock. Invite codes are 8 characters from a 30-symbol unambiguous alphabet
> (`A`–`Z`/`2`–`9` minus `I`, `L`, `O`, `U`), `crypto.randomBytes` with rejection sampling so there
> is no modulo bias; regeneration overwrites the column, so the old code stops resolving at commit.
> `POST /api/groups/join` has its own `joinLimiter` (10/15 min, keyed on `req.user.id`) because it is
> the one write taking guessable caller-supplied input; the other group writes rely on `apiLimiter`
> plus the 20/100 hard caps. Sharing (`RatingShare`, `autoShare`, activity, the ratings summary) is
> Slice C and exists nowhere in this code. See `docs/architecture/backend.md#groups-ticket-p6-002-slice-a`.

Under **Backend**, in the middleware-stack list, amending item 6 (`requireRegistered`) and adding
after it:

> 6b. `requireGroupMember` / `requireGroupAdmin` (`middlewares/groupAuth.ts`, TICKET-P6-002 Slice A) —
> mounted in `routes/groupRoutes.ts` between `requireRegistered` and the controller on every
> `/api/groups/:id*` route; admin-only routes (rename, delete, kick, role change, regenerate) take
> the second. Both answer `403`, never `404`.

Also worth a line in the **Key Environment Variables** section? No — this slice adds none.

---

## Open questions for the implementer (fix cycle 1)

1. **F1.** Re-assert the actor's role inside each service transaction, after the advisory lock.
   Which status should the in-transaction refusal use — `403 group_admin_required` (my suggestion,
   consistent with the guard) or a new code? And should `kickMember` additionally refuse to remove
   the last remaining `ADMIN` while other members remain?
2. **F2.** Move the invite-code generation outside the interactive transaction and retry the whole
   transaction on `P2002` (the `customProductService` pattern), or use explicit savepoints. Either
   way: a test that forces exactly one collision, for both `createGroup` and `regenerateInviteCode`.
3. **F3.** Parameterise the anonymous-caller assertion over the same route list
   `groupRouteGuards.test.ts` already maintains, so dropping `requireRegistered` from any one route
   goes red.
4. Confirm whether F4 (NUL byte → `500`) should be fixed here with a shared helper or filed as a
   repo-wide follow-up — it is pre-existing on `POST /api/custom-products`, so either answer is
   defensible, but it should be a decision rather than an omission.
5. Decide F8: reword the `userLimiter` rationale in `groupRoutes.ts` and `backend.md`, or add
   `userLimiter` to the group writes for consistency with `PATCH /api/users/me`.
6. F5, F6, F7, F9, F11 are one- or two-line changes; F10 and F12 are informational and need no
   change in this slice. Nothing here needs a product decision.

## Acceptance criteria tracking (no boxes ticked)

Slice A owns the first seven P6-002 criteria plus the middleware criterion, and P7-002's
non-member/member/admin group criteria.

| Criterion | Status |
|---|---|
| Create a group, 8-char code from the unambiguous alphabet, creator is `ADMIN` | **Met** (executed) |
| Join by code; `404` unknown, `409` second join, `409` full naming the limit | **Met** (executed) |
| Create/join without a display name prompts for one and stores it on `User.username` | **Met** server-side (`409 username_required` + `PATCH /users/me`); the prompt itself is Slice B |
| Regenerating invalidates the previous code immediately | **Met** (executed) |
| Only admins see the code, rename, kick, change roles, regenerate, delete | **NOT met — F1.** A demoted admin's in-flight request performs all of these |
| Last admin of a group with others cannot leave (`409`); last member leaving deletes the group | **Met** (executed, incl. concurrently) |
| Anonymous tokens receive `403` from every group endpoint | Behaviour met (all ten executed); **coverage gap — F3** |
| A non-member receives `403` (not `404`) from every endpoint of a group they do not belong to | **Met** (executed; identical body and timing to a non-existent group) |
| `requireGroupMember`/`requireGroupAdmin` are composable router-level middleware with integration tests | **Met** (12/15 guard mutations caught; the three misses are `requireRegistered`, F3) |
| P7-002: a group `MEMBER` cannot perform admin-only actions | Behaviour met for a *current* member; **F1** breaks it for a just-demoted one |
| P7-002: a group `ADMIN` can perform all admin-only actions within their group | **Met** (executed) |
| P7-002: a non-member cannot read any data from a group they do not belong to | **Met** (executed) |
| Everything about sharing, activity, the summary endpoint, and the app | Out of scope — Slices B/C/D |
