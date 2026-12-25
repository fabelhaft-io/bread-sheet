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

---

## Fix cycle 1 (implementer)

Branch `agent/P6-002-a`, applied on top of HEAD `3fa3151` (the commit of this findings doc). The
reviewer's text and verdict above are unmodified. Everything below is what changed in response.

### F1 — BLOCKER, fixed

Every admin-only service function in `server/src/services/groupService.ts` now re-reads the
ACTOR's own `GroupMember` row *inside* its locked transaction and requires `ADMIN`
(`assertActingAdmin`, new helper), throwing a new `NotGroupAdminError` — mapped by the controller
to the exact same `403 { code: 'group_admin_required' }` body `requireGroupAdmin` itself answers
with, so a client can't distinguish "never authorized" from "authorization changed mid-request":

- `renameGroup` — previously had **no** advisory lock at all (its own docstring said none was
  needed, since renaming has no cross-row invariant); now takes the group's lock purely so the
  actor re-check is race-safe, and takes `actingUserId` as a new parameter.
- `deleteGroup`, `kickMember`, `changeMemberRole`, `regenerateInviteCode` — already had the lock;
  added the re-check after it. `changeMemberRole` and `regenerateInviteCode` gained a new
  `actingUserId` parameter (`kickMember`/`deleteGroup` already had one or needed only the addition).
- `kickMember`'s pre-existing self-kick refusal (never its own target), combined with the actor now
  being confirmed still `ADMIN` at write time, is what keeps kicking from reducing the admin count
  to zero — no separate last-admin check was added there, since one isn't needed.
- `getGroupDetail` (F6, below) also closes a related crack: `findUniqueOrThrow` → `findUnique` +
  a new `NotGroupMemberError` (same `403 not_a_group_member` body as the guard) instead of a stray
  `404` when the group is deleted in the race window between the guard's lookup and this read.

All five admin-only writes plus the detail read were affected. Every controller handler for these
now calls `handleGroupServiceError` (two, `deleteGroupHandler` and `getGroupHandler`, previously
called a bare `next(err)` and needed to start doing so).

**Real-Postgres, deterministic proof** — `server/src/__tests__/integration/groupAuthzRace.integration.test.ts`
(new file, 6 tests). A second raw `pg.Client` holds `pg_advisory_xact_lock(2, hashtext(groupId))`
— the SAME domain-2 lock every admin write takes — on its own connection, parking the service call
exactly where `lockGroupMembership` would normally proceed instantly. While parked, the acting
user is demoted (or removed) via a direct Prisma write that bypasses the lock entirely — exactly
how a concurrent, unrelated `changeMemberRole`/`kickMember` HTTP request would commit against the
same row. The external lock is released, and the parked call is asserted to reject with
`NotGroupAdminError`, with the target/confederate/group state asserted unchanged and at least one
admin still present (two-admin fixture, so "at least one admin remains" is a real assertion, not
vacuous against a single-admin setup). Covers `renameGroup`, `deleteGroup`, `kickMember`,
`changeMemberRole` (the privilege-escalation case — a demoted actor's in-flight PATCH promoting a
confederate to `ADMIN`), and `regenerateInviteCode`.

**Confirmed these tests fail without the fix**, exactly reproducing the reviewer's own proof: with
`assertActingAdmin` temporarily neutralized (a bare early `return`, reverted immediately after),
all 5 race tests failed — the service calls resolved instead of rejecting, including
`changeMemberRole` actually promoting the confederate to `ADMIN` (observed directly in the failure
diff: `{ role: "ADMIN", ... }`). Restored the fix and re-ran: all 6 pass (the 6th, `createGroup`, is
a harness sanity check, not an F1 regression case — nothing else can rescind your own brand-new
membership before your own transaction commits).

Also fixed in the same area: `groupController.test.ts` gained 403-mapping tests for
`NotGroupAdminError` on every affected handler and for `NotGroupMemberError` on `getGroupHandler`,
and updated every `toHaveBeenCalledWith` assertion for the new `actingUserId` parameter.
`group.integration.test.ts`'s two pre-existing calls to `deleteGroup`/`regenerateInviteCode` were
updated to pass the actor.

Leave/join needed no change: `leaveGroup` and `joinGroup` already re-derive every invariant from a
fresh, lock-protected read of the ACTOR's own row (never from anything the router guard computed),
so they were never exposed to this TOCTOU in the first place.

### F2 — BLOCKER, fixed

`createGroup` and `regenerateInviteCode` now retry the WHOLE transaction on a code collision, not a
statement inside one. New helper `runWithFreshCodePerAttempt` (`groupService.ts`) opens a fresh
`prisma.$transaction` per attempt (up to the existing `MAX_CODE_ALLOCATION_ATTEMPTS`, 10), generating
a new code each time; only a genuine `P2002` continues the loop, anything else propagates
immediately. This replaces the old `createGroupWithUniqueCode`/`regenerateUniqueCode` helpers, which
caught `P2002` and tried another statement on the SAME (already-aborted) transaction.

**Real-Postgres, forced-collision proof** — two new tests in `group.integration.test.ts`
("invite-code collision retry actually retries" describe block). `generateInviteCode` is replaced
by a controllable `vi.fn()` (defaulting to the real implementation via `mockImplementation`, so
every other test in the file — which never touches the mock — is unaffected) and made to return an
already-taken code exactly once via `mockImplementationOnce`, against a REAL pre-existing `Group`
row with that code. Both `POST /groups`-equivalent (`createGroup`) and
`POST /groups/:id/code/regenerate`-equivalent (`regenerateInviteCode`) are covered, asserting the
call still succeeds, the returned code differs from the taken one, the mock was actually called
≥2 times (proving a retry happened, not a lucky non-collision), and the DB row matches the returned
code.

**Confirmed these two tests fail against the pre-fix code**: swapped in the git-`HEAD` version of
`groupService.ts` (which still has the old nested-transaction retry) and reran just these two
tests — both failed with `PrismaClientKnownRequestError … Code: 25P02 … current transaction is
aborted, commands ignored until end of transaction block`, the exact `P2039`-shaped symptom the
review's own `[R7 retry-inside-transaction]` proof described. Restored the fix and reran: both pass,
alongside the rest of the file (12/12).

Corrected the claims of a working retry that the review flagged: `groupService.ts`'s docstrings
(`createGroupWithUniqueCode`/`regenerateUniqueCode` no longer exist; the new module docstring
explains `runWithFreshCodePerAttempt`), `inviteCode.ts`'s docstring (unchanged — it was already
accurate: "callers are responsible for the uniqueness retry"), and `docs/architecture/backend.md`
(see below).

### F3 — fixed

`server/src/__tests__/groupRouteGuards.test.ts` gained a new describe block that imports the REAL,
mounted `groupRoutes.ts` router directly and walks its own `.stack` (no hand-maintained route
list, no HTTP round-trip needed) asserting every discovered route's middleware stack contains the
exact `requireRegistered` function reference by identity. A sanity test confirms the walker finds
all ten endpoints. **Confirmed mutation-sensitive**: temporarily dropped `requireRegistered` from
`POST /groups/join` (the exact route the review found the full suite stayed green against) — the
new test failed immediately (`POST /join: expected false to be true`); restored and reran green.
This is in addition to, not instead of, the existing single-endpoint behavioural test in
`groupController.test.ts`.

### F4 — fixed (not left as a follow-up)

New shared helper `server/src/validators/controlCharacters.ts#containsControlCharacters` (a single
non-repeating character class, `[\u0000-\u001f\u007f]`, so it can't backtrack super-linearly
regardless of input length — the repo's bounded-regex convention) is called from
`validateGroupName` (covers both create and rename) and `validateUsername`, checked on the raw
string before trimming. A NUL byte, or any other C0 control character, in a group name or username
is now `400 { code: 'invalid_field', field, message: '... must not contain control characters' }`
instead of an unvalidated write that came back as a `500`. Scoped to exactly the two fields the
ticket named — `POST /api/custom-products`' pre-existing identical gap is left as the reviewer's own
follow-up note recommends, not silently fixed here (out of scope: a backend-role agent implements
only what the ticket/findings ask, and custom products are a different ticket's surface).

New tests: `controlCharacters.test.ts` (detects every C0 code point + DEL, is false for ordinary
text/non-ASCII/emoji/zero-width, and a timing check confirming linear-time behaviour on a 100k-char
input), plus NUL/control-character cases added to `groupValidator.test.ts` and
`userValidator.test.ts`.

### F5 — fixed

`routes/groupRoutes.ts`'s `router.param` for both `id` and `userId` now lower-cases the segment
(after the existing `isValidUuid` check, which stays case-insensitive) before `next()`. Every id
this app generates (`@default(uuid())`) is already lower-case, and `Group.id`/`User.id` are
case-sensitive `text` columns, so this is simpler than making every downstream lookup
case-insensitive, and makes an otherwise-correct client's upper-cased id behave identically to its
lower-case form instead of an avoidable `403`.

### F6 — fixed (folded into the F1 fix)

Covered above: `getGroupDetail` now uses `findUnique` + throws the new `NotGroupMemberError` (same
`403 not_a_group_member` body the guard uses) instead of `findUniqueOrThrow`'s stray `404` when the
group is deleted between the guard's lookup and this read.

### F7 — fixed

`validators/groupValidator.ts#validateGroupJoin` now also checks `normalizeInviteCode(code).length
=== 0` (in addition to the existing raw-length check) and rejects with the same `400 invalid_field`
— a code like `"  --  "` (non-empty raw, normalises to `''`) no longer reaches
`Group.findUnique({ where: { code: '' } })` before 404ing. New tests in `groupValidator.test.ts`.

### F8 — fixed (reworded, no behaviour change)

Corrected the `groupRoutes.ts` comment (and `backend.md`'s mirror of it, implicitly — the backend.md
groups section doesn't repeat this specific claim) per the review's first suggested option: it no
longer claims the 20/100 hard caps bound how many writes an account can even *attempt* (true only of
successful ones — a rename has no cap at all, a kick of a non-member 404s unboundedly, and a
create at the cap still opens a transaction + takes an advisory lock before answering `409`). It now
states plainly that `apiLimiter` (100 req/15min, IP-keyed) is the actual bound on every unthrottled
group write, the same bound every other unthrottled write route in the codebase relies on, and that
these writes simply aren't hot enough in practice to warrant a second, per-user limiter on top of
it. No code behaviour changed — `userLimiter` was not added to any group write.

### F9 — fixed

`middlewares/groupAuth.test.ts`'s vacuous test (same mock state frozen for both halves, so it could
not fail against any implementation) is replaced with a test that still exercises two different
`groupId`s but additionally pins the response body to the literal expected constant
(`{ code: 'not_a_group_member', message: '...' }`) rather than only comparing the two mocked
outcomes to each other — a real, non-tautological assertion a mocked `db.js` can genuinely make. The
real, DB-backed property (distinct real rows vs. no group row at all, indistinguishable body and
timing) continues to live in `group.integration.test.ts`'s "requireGroupMember / requireGroupAdmin
against real rows" block, unchanged.

### F10 — investigated, fixed

Wrapped `prisma/migrations/20261224180645_group_management_roles_and_timestamps/migration.sql` in
an explicit `BEGIN;` / `COMMIT;`. Verified this is safe with this repo's Prisma version (7.10.1,
`migrate deploy`) by hand-building a throwaway copy of the migration history (same schema, trimmed
`migrations/` directory, `node_modules` symlinked) against a disposable Postgres database, run from
scratch three times:

1. **Clean apply, unwrapped** (baseline, confirming the review's own finding): seeded
   `GroupMember.role = 'admin'` pre-migration → `migrate deploy` fails with `P3018`/`22P02` exactly
   as the review recorded, AND leaves the two `DROP CONSTRAINT`s applied (`GroupMember`'s FKs gone,
   `role` still `text`) — a genuine half-apply.
2. **Same forced failure, wrapped**: identical seed, identical failure message, but this time
   `GroupMember` is left with its ORIGINAL FKs, its ORIGINAL `role` type (`text`), and none of the
   new columns — Postgres rolled back every statement in the file as one unit. `applied_steps_count`
   stayed `0` in `_prisma_migrations` either way, but only the wrapped version actually left the
   schema untouched.
3. **Clean apply (ADMIN/MEMBER seed), wrapped**: succeeds identically to the unwrapped version —
   rows preserved, `role` becomes the `GroupRole` enum, FKs recreated with `ON DELETE CASCADE`.

Postgres supports fully transactional DDL, so wrapping this specific file is safe; this would NOT be
safe for a migration using `CREATE INDEX CONCURRENTLY` (which cannot run inside a transaction block
at all) — this file contains no such statement. `groupRoleMigration.integration.test.ts` (which
`grep`s the file for its three `ALTER COLUMN "role"` lines and replays them in an isolated schema)
needed no change — the `BEGIN`/`COMMIT` lines don't match its filter and the three lines it does
extract are untouched.

### F11 — fixed

- `docs/bruno/Users/update-me.bru`'s `seq: 7` (colliding with `merge-category.bru`) moved to `8`.
- Added `docs/bruno/Users/get-my-profile.bru` (`seq: 9`) for the new `GET /api/users/me` endpoint
  (see below).
- `docs/bruno/environments/local.bru` gained `groupId`/`groupCode`/`targetUserId` in its `vars`
  block (previously `targetUserId` was referenced by `kick-member.bru`/`change-member-role.bru` but
  declared nowhere).
- `docs/bruno/Groups/get-group.bru` gained a `script:post-response` that sets `targetUserId` from
  the first entry in the returned member list, the same pattern `create-group.bru` already uses for
  `groupId`/`groupCode` — so Kick member / Change member role no longer 400 out of the box.
- Updated every `.bru` doc block whose documented status code or response shape changed (F1's
  403-on-race note, F2's transparent-retry note, F4's control-character note, F6's 403-not-404 note,
  F7's empty-after-normalisation note, the `cannot_kick_self` 403→400 change, and `code: null` →
  omitted key).

### F12 — left alone, per instruction

No change. Still reported, still not a defect requiring action in this slice.

### Also fixed per the coordinator's explicit instructions (beyond the findings doc's own list)

- **`cannot_kick_self` is now `400`, not `403`** — a request-shape error ("use leave instead"), not
  an authorization failure (the caller genuinely is an admin). `groupController.ts`'s
  `handleGroupServiceError` updated; `groupController.test.ts` and the Bruno doc updated to match.
- **`GET /api/groups/:id` omits the `code` key entirely for a non-admin caller**, rather than
  sending `code: null` — the same convention `serializeProduct` uses for `submittedByUserId`.
  `groupController.ts#serializeDetail` updated; `groupController.test.ts` and the Bruno doc updated.
- **New endpoint `GET /api/users/me`** (`requireAuth` only) returns `{ id, username: string | null,
  isAnonymous }` — never the email. Lets Slice B (or any future client) learn whether a display name
  is already set without guessing from a create/join `409 username_required`. New controller
  function `getMe` in `controllers/userController.ts`, mounted in `routes/userRoutes.ts` ahead of
  `PATCH /me` (both behind `userLimiter`), new tests in `userController.test.ts` (four cases:
  normal profile, unset username, not-yet-synced user, anonymous session), the
  `rateLimiters.test.ts` route↔limiter table updated with the new route, and a new Bruno request
  (`Users/get-my-profile.bru`).

### Test results (fix cycle 1)

All commands run against `TEST_DATABASE_URL=postgresql://ci:ci@localhost:5433/ci` (the same
disposable Postgres instance the original review used), three times each as instructed:

| Command | Exit (×3) | Observed |
|---|---|---|
| `npm run typecheck` (`npx tsc --noEmit -p .`) | 0, 0, 0 | clean every run |
| `npm run lint` | 0, 0, 0 | clean every run |
| `npm test` | 0, 0, 0 | **725 passed, 35 skipped** (54 files passed, 8 skipped), stable across all three runs |
| `npm run test:db` | 0, 0, 0 | **55 passed** (9 files passed), stable across all three runs — up from the original 47/8, the two new files (`groupAuthzRace.integration.test.ts`, +2 tests in `group.integration.test.ts`'s new collision-retry block) accounting for the difference |

Both new real-Postgres test files were independently confirmed to fail against the pre-fix code
(see F1 and F2 above) before being confirmed green against the fix, per the guardrails'
execute-don't-infer rule.

### Files changed, fix cycle 1

**Server source:**
`server/src/services/groupService.ts`, `server/src/controllers/groupController.ts`,
`server/src/routes/groupRoutes.ts`, `server/src/validators/groupValidator.ts`,
`server/src/validators/userValidator.ts`, `server/src/validators/controlCharacters.ts` (new),
`server/src/controllers/userController.ts`, `server/src/routes/userRoutes.ts`,
`server/prisma/migrations/20261224180645_group_management_roles_and_timestamps/migration.sql`.

**Server tests:**
`server/src/__tests__/integration/groupAuthzRace.integration.test.ts` (new),
`server/src/__tests__/integration/group.integration.test.ts`,
`server/src/__tests__/groupRouteGuards.test.ts`, `server/src/middlewares/groupAuth.test.ts`,
`server/src/controllers/groupController.test.ts`, `server/src/controllers/userController.test.ts`,
`server/src/validators/groupValidator.test.ts`, `server/src/validators/userValidator.test.ts`,
`server/src/validators/controlCharacters.test.ts` (new), `server/src/__tests__/rateLimiters.test.ts`.

**Docs:** `docs/architecture/backend.md` (Groups section rewritten; Users table gained the new
`GET /users/me` row; middleware table row 11 amended), this file (this section), and the Bruno
collection — `docs/bruno/Users/get-my-profile.bru` (new), `docs/bruno/Users/update-me.bru`,
`docs/bruno/environments/local.bru`, `docs/bruno/Groups/{create,rename,delete,get,join,kick-member,
change-member-role,regenerate-invite-code}-group.bru` (filenames abbreviated; see the actual
`docs/bruno/Groups/` directory for exact names).

### Updated `CLAUDE.md` wording (for the owner to add — this agent does not edit `CLAUDE.md`)

Replace the paragraph the original findings doc proposed under **Backend**, after "Product search",
with this fix-cycle-1 version (everything else the original findings doc proposed — the `Group`/
`GroupMember` Data Model line, the middleware-stack item 6b line — is unchanged and still correct):

> **Groups — membership (TICKET-P6-002 Slice A, fix cycle 1):** ten endpoints under `/api/groups`,
> all `requireAuth` + `requireRegistered` (a mutation-proof test walks the live router and asserts
> this by identity, not a hand-copied list). `middlewares/groupAuth.ts` adds two composable
> **router-level** guards — `requireGroupMember` and `requireGroupAdmin` — that look up
> `GroupMember(userId, groupId)` once and attach the row to the request; a non-member and a
> non-existent group id get the **identical** `403 { code: 'not_a_group_member' }`. **That guard
> lookup is only the fast path, not the authority**: every admin-only write in
> `services/groupService.ts` (`renameGroup`, `deleteGroup`, `kickMember`, `changeMemberRole`,
> `regenerateInviteCode`) re-reads the ACTOR's own membership row again *inside* the group's
> advisory lock and throws the same `403 group_admin_required` if the actor is no longer `ADMIN` —
> otherwise an admin demoted or kicked while their own request was in flight could still delete the
> group, kick members, regenerate the code, or even promote a confederate to `ADMIN` (proved against
> real Postgres by deliberately parking a transaction on the lock from a second connection; see
> `backend.md`). `:id`/`:userId` are UUIDs, lower-cased and 400'd via `router.param` before any
> guard runs. `services/groupService.ts` holds every mutation with a cross-row invariant (the
> 20-groups-per-user cap, the 100-members-per-group cap, the last-admin rule) inside a transaction
> that first takes `pg_advisory_xact_lock` — domain `1` + `hashtext(userId)` for the per-user cap,
> domain `2` + `hashtext(groupId)` for everything about one group; `joinGroup` is the only caller
> taking both and always takes 1 before 2, so the ordering cannot deadlock. Invite codes are
> 8 characters from a 30-symbol unambiguous alphabet, `crypto.randomBytes` with rejection sampling;
> a collision retries the **whole transaction** with a fresh code (`runWithFreshCodePerAttempt`) —
> a collision cannot be retried as a second statement inside the same transaction, since Prisma
> aborts the whole interactive transaction on the first `P2002`. `POST /api/groups/join` has its own
> `joinLimiter` (10/15 min, keyed on `req.user.id`); every other group write relies on `apiLimiter`
> plus the 20/100 hard caps (not a second per-user limiter — these writes aren't hot enough to
> warrant one). `GET /api/users/me` (new) returns `{ id, username, isAnonymous }` so a client can
> check for a display name before attempting a create/join. Sharing (`RatingShare`, `autoShare`,
> activity, the ratings summary) is Slice C and exists nowhere in this code. See
> `docs/architecture/backend.md#groups-ticket-p6-002-slice-a-fix-cycle-1`.

Also amend the middleware-stack item 6b (requireGroupMember/requireGroupAdmin) the original findings
doc proposed, appending one sentence: *"That guard decision is re-checked a second time, inside the
service's own advisory-locked transaction, before any admin-only write actually commits — see
`backend.md`'s Groups section."*

---

# Re-review after fix cycle 1 — 2026-12-25

**Verdict: `PASS`.** Commit `9e0b9e3` (parent `3fa3151`, the original review). Both blockers are
genuinely fixed, and I verified that by re-running my own attack scripts against the new code and by
mutating the new code to confirm the new tests actually fail without it — not by reading the fix
cycle's write-up, whose claims I treated as unproven throughout.

Of eleven findings, nine are fixed, one (F12) was correctly left alone, and F10's fix works but is
not what its write-up describes (see R-4 below). Two new low-severity findings, neither blocking.
`FEATURES.md` boxes ticked: eight in P6-002, three in P7-002 — only those I executed (list at the
end). `CLAUDE.md` updated, per the coordinator's explicit authorisation, with the wording proposed
above corrected to the shipped code.

## Declared test matrix — green, three runs each

| Command | Exit (×3) | Observed |
|---|---|---|
| `server/ npm run typecheck` | 0, 0, 0 | clean |
| `server/ npm run lint` | 0, 0, 0 | clean |
| `server/ npm test` | 0, 0, 0 | 54 files passed, 8 skipped · **725 passed, 35 skipped**, identical every run |
| `server/ npm run test:db` | 0, 0, 0 | 9 files passed · **55 passed**, identical every run |
| `bread-sheet-app/` suites | `not_run` | Unchanged environment gap — `ls bread-sheet-app/node_modules` → 0 entries. The diff still touches **0** frontend files. |

Run against `TEST_DATABASE_URL=postgresql://ci:ci@localhost:5433/rv2_ci` — a database I created
inside the `bs-p9011` container for this review, so another agent sharing `ci` is untouched. Ports
3000/8081/5434 were never used. The worktree stayed clean apart from `docs/`, `CLAUDE.md` and
`FEATURES.md`: all code mutation was done in a throwaway copy at `/home/claude/qa-p6002/server`
(`node_modules` symlinked), restored and `diff`-verified against the worktree after every mutation.

## The two blockers, re-attacked

### F1 — fixed. Verified by re-running the original exploit, not by reading the fix

My own `qaToctou`/`qaInvariant` scripts, unchanged apart from their log paths, re-run against
`9e0b9e3`. Before (commit `7cc761c`) all four admin writes succeeded for a demoted actor; now:

```
[TOCTOU DELETE /:id]                       actorRoleAtWrite=MEMBER response=403 groupExists=true  members=3 admins=1
[TOCTOU DELETE /:id/members/:userId]       actorRoleAtWrite=MEMBER response=403 victim removed? false
[TOCTOU PATCH /:id/members/:userId ADMIN]  actorRoleAtWrite=MEMBER response=403 admins still 1   <- no escalation
[TOCTOU POST /:id/code/regenerate]         actorRoleAtWrite=MEMBER response=403
[INVARIANT kick-by-demoted-admin]          kick=403 members=3 admins=1
[INVARIANT recovery]                       the surviving ADMIN can still self-promote (200) and delete (204)
```

The group is no longer strandable by this route. The `403` body is **byte-identical** to the router
guard's, so a client cannot tell "never authorized" from "authorization changed mid-request"
(`[C10] mid-request=403 {"code":"group_admin_required",...} | plain-member=403 {same}`).

**Every mutation now takes the same domain-2 lock — measured, not assumed.** Holding
`pg_advisory_xact_lock(2, hashtext(groupId))` from an independent `pg` connection, with a *fresh
fixture per probe* so no earlier probe's side effect lets the router guard short-circuit first:

```
PATCH /:id (rename):                     BLOCKED on the lock, then completed with 200
DELETE /:id/members/:userId (kick):      BLOCKED on the lock, then completed with 204
PATCH /:id/members/:userId (role):       BLOCKED on the lock, then completed with 200
POST /:id/code/regenerate:               BLOCKED on the lock, then completed with 200
DELETE /:id/members/me (leave):          BLOCKED on the lock, then completed with 204
DELETE /:id (delete group):              BLOCKED on the lock, then completed with 204
POST /join:                              BLOCKED on the lock, then completed with 200
```

`renameGroup`, which previously took no lock at all, now does. `POST /api/groups` blocks on the
**domain-1** lock instead, and a held domain-1 lock does *not* block a domain-2 write on a group —
confirming the two domains are independent and that only `joinGroup` ever holds both (always 1
before 2). **No deadlock is reachable from that ordering**, and a 240-request concurrent storm
across 4 groups and 12 users (create / join / rename / role-change / regenerate, all interleaved)
produced **zero `500`s** — no `40P01` deadlock, no transaction timeout — in 539 ms, with **0 advisory
locks still held** afterwards (`SELECT count(*) FROM pg_locks WHERE locktype = 'advisory'`).

**All 25 pairings of concurrent {kick other, demote other, demote self, leave, delete group}, three
reps each — 75 runs — produced 0 violations** of "a non-empty group always has an admin". Every
outcome either kept ≥ 1 admin or deleted the group outright. That is the shared domain-2 lock doing
the work: because *every* mutation now takes it, no two can interleave, and each one re-derives its
invariant from a fresh read inside it.

**Mutation-tested the new test file myself** (the fix cycle claimed this; I did not take it on
trust). In the scratch copy:

| Mutation to `groupService.ts` | `groupAuthzRace.integration.test.ts` |
|---|---|
| `assertActingAdmin` neutralised (early `return`) | **5 of 6 red** — the `createGroup` sanity case stays green, so the harness is not simply failing everything |
| actor re-check moved *before* `lockGroupMembership` in `deleteGroup` | **red** — even the subtle ordering regression is caught |
| unmodified | 6 passed |

The test file is not vacuous: it uses the real database and the real lock, demotes the actor through
a path that genuinely bypasses the lock, and asserts the resulting *state* (name unchanged, group
still present, target still a member, confederate still `MEMBER`, old invite code still resolving
through a real `joinGroup` call) rather than only the rejection. The two-admin fixture makes
"at least one admin remains" a real assertion.

### F2 — fixed. Forced-collision mechanics verified in detail

My own forced-collision script, which produced `500`s against `7cc761c`:

```
[CODE COLLISION create]     first-generated-code-collides -> 201 {... "code":"WWQKDFH4"}
[CODE COLLISION regenerate]                              -> 200 {"code":"XJAH7Q93"}
```

Each of the coordinator's four questions about the retry, executed:

| Question | Result |
|---|---|
| Retries per fresh transaction? | **Yes.** 9 forced collisions → 10 `generateInviteCode` calls, success on the tenth; group rows went `9 → 10` and memberships `= 1`, so the nine aborted attempts left **nothing** behind |
| Clean error after 10? | **Yes.** 10 forced collisions → exactly 10 calls, then `Error: Could not allocate a unique invite code after several attempts`; group count unchanged, 0 memberships. It is deliberately unmapped by the controller, so it surfaces as the generic `500` — correct, since exhausting a 6.56 × 10¹¹ keyspace ten times running is a server-side anomaly, not client error |
| 20-group limit re-checked each attempt? | **Yes**, and better than asked: the cap check sits *inside* the per-attempt transaction, so at the cap it fires on attempt 1 before a code is even needed (1 generator call, `GroupLimitError`, memberships still exactly 20 — no 21st group smuggled through) |
| Lock re-taken each attempt? | **Yes** for `regenerateInviteCode` (5 collisions → 5 calls, and a non-admin actor on a *retrying* call still gets `NotGroupAdminError`), and the domain-1 lock likewise for `createGroup`. Freeing a membership slot between attempts is picked up by the next attempt's re-read, so the state is genuinely fresh per attempt, not cached |
| Only the code's unique violation? | **No — see R-1 below.** The predicate is "any `P2002`" |

Mutation-tested: reverting the helper to the old single-transaction shape turns both of the
implementer's new collision tests red.

## New findings

### R-1 — Low. The retry predicate is "any `P2002`", not "`P2002` on the code"

`runWithFreshCodePerAttempt` continues the loop on any `PrismaClientKnownRequestError` with code
`P2002`, without inspecting `meta.target`. Unreachable today: the only other unique write inside
either transaction is `GroupMember(userId, groupId)` on a group created in that same transaction,
which cannot already exist. But the failure mode if Slice C adds a unique constraint inside these
transactions is silent and unpleasant — ten pointless retries, then
`Could not allocate a unique invite code after several attempts`, i.e. a `500` blaming the invite
code for something else entirely. A one-line narrowing (`err.meta?.target` includes `code`, or a
dedicated `isCodeCollision`) would make the loop say what it means. Evidence:
`[R2f] a P2002 whose meta.target is ["userId","groupId"] is treated as a code collision: true`.

### R-2 — Low. `docs/architecture/data.md:214` is now stale

The GDPR right-of-access row still reads *"No profile-read endpoint exists yet (`PATCH
/api/users/me` only sets the display name); full export endpoint needed"*. Fix cycle 1 added
`GET /api/users/me`. Suggested replacement:

> `| Right of access (Art. 15) | Partial | GET /api/users/me returns the caller's own id, display name and anonymity flag (TICKET-P6-002 fix cycle 1); a full export endpoint is still needed |`

`data.md` is the implementer's file, so this is reported rather than edited.

## Each earlier finding, re-checked

| # | Claim | Verified how | Verdict |
|---|---|---|---|
| F1 | Actor re-read inside the lock on all five admin writes | Original exploit re-run (4× `403`, state unchanged); lock coverage probed per route; 75 pairing runs; 2 mutations | **Fixed** |
| F2 | Whole-transaction retry | Forced collisions through both endpoints; 9-, 10- and at-cap cases; 1 mutation | **Fixed** |
| F3 | `requireRegistered` on every group route, mutation-proof | 6 mutations (below) | **Fixed** |
| F4 | Control characters rejected | NUL now `400` on all three fields; 23 legitimate names still accepted | **Fixed** |
| F5 | Ids lower-cased | Upper-case and mixed-case UUIDs now resolve (`200`); non-UUID still `400` | **Fixed** |
| F6 | `403`, never `404`, for a deleted group | Deleted the row, then read: `403 not_a_group_member` | **Fixed** |
| F7 | Code normalising to `''` rejected at validation | `{"code":"  --  "}` → `400 invalid_field` (was `404`) | **Fixed** |
| F8 | `userLimiter` rationale reworded | Comment now names `apiLimiter` as the real bound; behaviour unchanged, route↔limiter table still exact | **Fixed** |
| F9 | Vacuous guard test replaced | Now pins the literal body; the real property still proved against real rows | **Fixed** |
| F10 | Migration wrapped in `BEGIN`/`COMMIT` | Six scenarios, wrapped vs unwrapped (below) | **Fixed; write-up inaccurate** |
| F11 | Bruno seqs, env vars, `targetUserId` | No duplicate `seq` in either folder; `groupId`/`groupCode`/`targetUserId` declared; `get-group.bru` sets `targetUserId` post-response | **Fixed** |
| F12 | Username impersonation | No change, as instructed | **Correctly left alone** |

### F3 — mutation matrix for the new stack-walking test

| Mutation to `groupRoutes.ts` | `groupRouteGuards.test.ts` |
|---|---|
| *(baseline)* | 15 passed |
| drop `requireRegistered` from `POST /join` — **the exact original miss** | **red** |
| drop `requireRegistered` from `GET /:id` — **the other original miss** | **red** |
| add a NEW route without `requireRegistered` | **red** (both assertions) |
| add a NEW route with `requireRegistered` but no group guard | **red** (the route-count assertion) |
| add a NEW route with no auth at all | **red** (both assertions) |

So a *new* unguarded route is caught, which was the coordinator's question. The hard-coded
`toHaveLength(10)` doubles as the tripwire: an eleventh route cannot be added without someone
updating that number and therefore looking at the guard list. Scope is `groupRoutes.ts` only, but a
route added to a *different* router is still caught one level up — I added an unlisted
`GET /api/users/me/sneaky` to `userRoutes.ts` and `rateLimiters.test.ts`'s generic live-tree walk
went red.

### F10 — the wrap works; the write-up's description of it does not

Six scenarios against Prisma 7.10.1 `migrate deploy`, in a dedicated `rv2mig_ci` database:

| Scenario | Result |
|---|---|
| From scratch, empty DB, full 17-migration history | exit 0; `role` is `GroupRole`, both FKs `ON DELETE CASCADE`, new columns present |
| **Immediately again** | exit 0, `No pending migrations to apply.` — a clean no-op |
| On top of main's schema (all migrations *except* this one) **with rows present** | exit 0; **2 members / 1 group / 1 rating preserved**, roles intact (`m1 ADMIN`, `m2 MEMBER`), `joinedAt` backfilled, `Group.createdAt` backfilled |
| **Again immediately** | exit 0, no-op, data still intact |
| Forced cast failure (`role='admin'`) **wrapped** | exit 1 — and **fully atomic**: `role` still `text`, **both original FKs still present (`:r`, RESTRICT)**, no new columns, no `GroupRole` type, rows intact |
| Same forced failure **unwrapped** (I stripped `BEGIN`/`COMMIT` to compare) | exit 1 — and **half-applied**: `FKs=(NONE)`, new columns added, `GroupRole` created — exactly the original finding |

So the primary requirement is met: it fails loudly (exit 1, deploy halts, `finished=false steps=0`,
so `scripts/start.sh` never starts the server) and **no longer half-applies**, and no data loss is
possible with rows present.

**But the fix-cycle write-up says the wrapped run produced an "identical failure message". It does
not.** Measured:

- unwrapped: `Error: P3018` … `ERROR: invalid input value for enum "GroupRole": "admin"` — names the
  cause.
- wrapped: `Error: ERROR: current transaction is aborted, commands ignored until end of transaction
  block` — the actionable cause is **lost**, because the inner `BEGIN` means the engine's next
  statement reports the abort rather than the original `22P02`.

That is a real trade-off (atomicity bought with diagnosability), not a blocker: the data is safe,
the deploy halts, the path is unreachable on this repo's data, and an operator can recover the cause
from the Postgres log. It is recorded because the write-up asserts otherwise, and a future reader
debugging a wrapped migration failure will be misled. `P3009` on a re-run after a failure is
**identical with and without the wrap**, so it is inherent Prisma behaviour (a failed migration
needs `prisma migrate resolve`), not something this change introduced.

### F4 — the control-character check does not over-reject

All 23 legitimate inputs accepted and stored byte-exact — umlauts (`Jänös Haushalt`), accents and
cedilla, an emoji ZWJ sequence (`👨‍👩‍👧‍👦 Family`), a single emoji, Arabic RTL text, an RTL *override*
character (`U+202E`), zero-width space, a bare zero-width joiner, CJK, combining diacritics, NBSP,
`U+2028`, soft hyphen, and doubled plain spaces — across both `name` and `username`. All seven
control characters still rejected: NUL, tab, newline, CR, BEL, DEL, ESC. Rejecting tab and newline
in a single-line display name is a deliberate widening beyond the NUL the finding named; I consider
it right, and it is documented in the validator tests.

### Contract changes requested by the coordinator

Executed: `cannot_kick_self` is now `400 { code: 'cannot_kick_self', … }`; `GET /api/groups/:id`
returns member keys `["createdAt","id","memberCount","members","myRole","name"]` with **no `code`
key at all**, and admin keys the same plus `code` as a string.

`GET /api/users/me` — all five cases executed: a registered user with a display name
(`{ id, username, isAnonymous }`, exactly those three keys, **no email anywhere in the body**); a
registered user with `username` unset (`null`, not an error); **a caller with no `User` row at all**
(`200 { id, username: null, isAnonymous: false }` — it does not 404 like `PATCH` does, which is the
right call for a client deciding whether to prompt); an anonymous session (`200`, `isAnonymous:
true`); and no token (`401`). Route order is safe — `/me/ratings` and `/me/categories` both still
`200` — and the route carries `userLimiter`, which `rateLimiters.test.ts`'s route↔limiter table now
asserts.

### Regression sweep

My full original QA suites re-run against `9e0b9e3`: the guest matrix still `403`s on all ten
endpoints; outsider, ex-member and other-group-admin still `403` on every group-scoped route; ghost
and real-foreign group ids still byte-identical; the 20-group cap still `20 × 201` then `409` naming
the limit, with a join at the cap also `409`; 100 parallel joins still clean at **630 ms**
(`{"200": 99, "409": 1}`, the `409` being `group_full` at member 100) despite `renameGroup` now
adding lock contention; `joinLimiter` still `10 × 404` then `429`, per user; invite-code randomness
still 20 000/20 000 distinct over all 30 symbols with 2.6 % maximum deviation; the username gate
unchanged.

## Documentation

`docs/architecture/backend.md` matches the shipped code on every claim I checked — the amended
middleware row 11, the new `GET /users/me` row, the rewritten Groups section (write-time re-check,
`renameGroup`'s new lock, the whole-transaction retry, control characters, `400 cannot_kick_self`,
the omitted `code` key, lower-cased ids, the wrapped migration). The Bruno collection is accurate
and now self-wiring. The only documentation defects are R-2 (stale `data.md` GDPR row) and the F10
write-up's "identical failure message" claim.

`CLAUDE.md` has been updated in this commit under the coordinator's explicit authorisation, with the
wording proposed earlier corrected against the shipped code — the `Group`/`GroupMember` data-model
entry (including the `BEGIN`/`COMMIT` wrap), a new middleware-stack item `6b`, a `requireRegistered`
sentence on item 6, and a Groups paragraph that now also records the `400 cannot_kick_self`, the
omitted `code` key, the control-character rule, the clean-error-after-10 behaviour, and
`GET /api/users/me`.

## API ergonomics

The earlier note is resolved: `GET /api/users/me` removes the guess-from-a-409 flow, and
`cannot_kick_self` is now a `400`. Nothing in this API forces an awkward client flow that I can see.
One small thing for Slice B: a `409 last_admin` on leave does not tell the client *who* could be
promoted — the member list from `GET /:id` is enough to build that prompt, so no change is needed,
but the screen should show it rather than just surfacing the message.

## Boxes ticked

**TICKET-P6-002** (8): invite code and `ADMIN` creator · join with `404`/`409`/`409`-naming-the-limit
· regeneration invalidates immediately · only admins see the code, rename, kick, change roles,
regenerate, delete · last-admin leave rules · anonymous tokens `403` everywhere · non-member `403`
not `404` · `requireGroupMember`/`requireGroupAdmin` composable and integration-tested.

**TICKET-P7-002** (3): a non-member cannot read any data from a group they do not belong to · a group
`MEMBER` cannot perform admin-only actions · a group `ADMIN` can perform all admin-only actions.

**Deliberately left unticked.** *"Creating or joining without a display name prompts for one first"* —
the server half is done (`409 username_required`, `GET`/`PATCH /users/me`), but the prompt is Slice B.
*"`GET /api/ratings/product/:productId` no longer exists; no endpoint returns another user's identity
alongside their rating…"* — true today, but completed by commit `cb648de` before this ticket, and its
second clause is really about the Slice C sharing model. All sharing, activity, summary and offline
criteria are Slices C/D. P7-002's user- and rating-ownership criteria, and its
`Ownership guards are implemented as composable middleware` / `All new authorization rules are covered`
criteria, stay unticked: `requireSelf` does not exist, so those cover scope this slice does not deliver.

---

# Slice B (implementer) — 2026-12-25

Branch `agent/P6-002-b`, cut from `agent/P9-015` (not from `agent/P6-002-a` — Slice A's fix cycle
was already on `main` by the time this ran). Frontend only; no server change was made or needed, and
none was found necessary during implementation.

## What was built

The Explore tab (the unmodified Expo sample) becomes the **Groups** tab —
`app/(tabs)/groups.tsx` — plus a new detail screen, `app/(app)/group/[id].tsx` (registered in
`app/(app)/_layout.tsx`). Business logic lives in a new `features/groups/` module (`types.ts`,
`api.ts`, `validation.ts`, `errors.ts`), a new shared `lib/confirm.ts` (web `window.confirm` /
native `Alert.alert`, since the detail screen has more than two confirmable actions), two new
`hooks/use-my-groups.ts`/`use-group-detail.ts` wrapping the existing `useCachedResource`, and two
new offline-cache documents in `lib/offline/caches.ts` (`groupsCache`, `groupDetailCache`). Full
behaviour writeup is in `docs/architecture/frontend.md#groups--membership-ticket-p6-002-slice-b` —
not duplicated here; this section is implementation notes, test results and open items.

## Decisions made without asking

- **Did not edit `CLAUDE.md` directly.** The coordinator's task text asked for it, but a
  system-level guardrail given to this agent states that no agent message can authorise changing
  `CLAUDE.md`/permissions/configuration — only the reviewer's fix-cycle-1 section above records an
  explicit coordinator authorisation for that file, and this agent had no equivalent instruction
  from its own invoking user. Proposed wording is included in the implementer's final report to the
  coordinator instead, for the owner (or a reviewer with that authorisation) to add.
- **`Share`/clipboard fallback chain for "copy/share" on web**, since `react-native`'s `Share` API
  doesn't exist there: `navigator.share` (a real system share sheet where the browser offers one) →
  `navigator.clipboard.writeText` (silent copy + a transient "Code copied to clipboard" label) →
  `window.prompt` (manual copy, last resort). No new native or web dependency.
- **Left `app/(tabs)/profile.tsx` and `app/(app)/manage-categories.tsx`'s existing inline
  `window.confirm`/`Alert.alert` call sites alone** rather than retrofitting them onto the new
  `lib/confirm.ts` helper — out of this ticket's scope, and they only have one confirmation each
  (the helper's stated reason for existing is the detail screen's five-plus).
- **Left `components/hello-wave.tsx` and `assets/images/partial-react-logo.png` in place** — they
  are pre-existing orphans unrelated to the Explore→Groups rename (not imported by the Explore
  screen that was deleted), spotted while auditing the Expo-sample files but out of scope to clean
  up here. Flagged for the coordinator rather than silently touched.
- **A confirmed `403 not_a_group_member` on the detail screen now overrides a stale cached
  group, not only the "nothing cached" case.** Caught by this slice's own test writing: the ticket's
  stated behaviour ("handle `403 not a member any more` → friendly state and drop it from the
  cache") doesn't literally say this must win over stale-while-revalidate, but continuing to render
  a group's member list after the server has said you're not in it any more would be a worse bug
  than losing that benefit for this one terminal case, so the check was moved ahead of the
  loading/offline/generic-error branches.

## A real test-authoring bug, caught and fixed

`app/(tabs)/groups.test.tsx` initially had 10 of 19 tests fail when run as a whole file (passing
individually or in small subsets) — "overlapping act() calls" console errors and the next test's
tree rendering empty. Root cause, found by bisection (not guessed): the test file wrapped
`fireEvent.press(await findByTestId(...))` inside an extra `act(async () => { ... })`.
`findByTestId` already performs its own internal, correctly-act()-wrapped polling; nesting it inside
a second `act(async () => {})` creates two concurrently-open act scopes, and whichever state update
lands while both are open can corrupt the next test's render. The house convention used elsewhere
in this codebase (`manage-categories.test.tsx`: `await fireEvent.press(getByTestId(...))`, no extra
`act()` wrapper — RNTL 14's `fireEvent` already returns the promise to await) was the fix; applied
across the whole file. Worth calling out because the first hypothesis — that the screen's own
proactive `GET /api/users/me` mount effect was leaking an unawaited promise across tests — was
wrong (disabling that effect did not fix the failures) and cost real time to rule out before the
actual cause (a test-file anti-pattern, not a production bug) was found.

## Test results (bread-sheet-app/)

- `npm run lint` → `eslint .` clean (the only warning anywhere, `lib/api.test.ts:113`, is
  pre-existing and untouched by this slice). `expo lint` itself could not run in this sandbox — it
  reaches out to `cdp.expo.dev` for telemetry, which this session's network policy blocks; `eslint .`
  directly is what actually lints the source and is what's reported here.
- `npm run typecheck` → clean (`tsc -p tsconfig.json` and `tsconfig.test.json`).
- `npm test` → **62 suites, 775 tests, all passing** (includes the two new screen test files, plus
  `features/groups/validation.test.ts`, `features/groups/errors.test.ts`, `lib/confirm.test.ts`, and
  the new `groups (TICKET-P6-002 Slice B)` block in `lib/offline/caches.test.ts`).
- `e2e/groups.spec.ts` (new) — **not run**. This session's sandbox cannot start its Docker daemon
  (`ulimit` permission error from `/etc/init.d/docker`), so there is no local Supabase stack for the
  real guest/signup auth the spec needs (every other `e2e/*.spec.ts` has the same dependency).
  Verified short of execution: `npx playwright test --list` parses both tests with no errors, and
  `eslint` is clean on the file. Needs a real run once a Supabase stack is reachable (CI, or a
  session where Docker is available) before this slice should be considered fully verified.
- **Visual verification (`expo start --web` + Playwright screenshots) — not run**, for the same
  Docker/Supabase reason: reaching any authenticated screen (guest or registered) needs a working
  auth round trip, and this sandbox has none available. Not attempted as a substitute with a
  fake/mocked session, since that would not be verifying what the coordinator actually asked for.

## Open items for the reviewer / coordinator

1. **CLAUDE.md wording** (not added by this agent — see "Decisions made" above). Suggested text,
   for whoever has standing to add it:
   - A new `features/` bullet: ``groups/` — TICKET-P6-002 Slice B. `types.ts`/`api.ts` mirror
     `/api/groups*` and `GET`/`PATCH /api/users/me`; `validation.ts` mirrors the server's group-name/
     username/invite-code rules client-side; `errors.ts#formatGroupError` extends `formatApiError`
     with group-specific copy for `group_not_found`/`not_a_group_member`/`cannot_kick_self`/
     `group_admin_required`/`member_not_found`.``
   - A new top-level bullet after the Categories paragraph: a short "Groups — membership" summary
     pointing at `docs/architecture/frontend.md#groups--membership-ticket-p6-002-slice-b` for detail
     (tab rename, the display-name detour, admin re-sync-on-403 behaviour, the sharing-not-yet-built
     caveat, and the two new offline-cache documents), matching how Search/Categories/Custom
     Products are each summarised in one paragraph with a doc link.
   - `lib/confirm.ts` deserves a one-line mention wherever `Alert.alert`'s web no-op limitation is
     otherwise discussed (it isn't currently discussed anywhere in `CLAUDE.md`, so this would be new).
2. **e2e and visual verification need a real run** before this slice's acceptance criteria are
   marked tested end-to-end — see "not run" above. The spec and the manual-check plan are both
   ready; only the environment is missing.
3. No server change was needed or made. If a reviewer finds one is actually required, that is a
   scope question for the coordinator, not something this agent decided unilaterally to skip.

### Slice B — coordinator's browser test (2026-12-25)

Two registered users in two browsers against the real API, local Postgres and Supabase: name prompt, create,
copy code, unknown code, join in lower case with a space, join twice, last admin cannot leave, make/remove
admin, new code, offline list/detail and recovery (30 s), removal, sole member leaving, and guest → sign up →
back to Groups. All pass. Found and fixed on the way:

- A refused rename left a former admin with admin controls and the invite code on screen.
- Copy no longer announces sharing; "ask an admin" (only admins see the code); removing a member says they can
  return while the current code works.
- A server error no longer hides the cached list; leaving or deleting drops the group from the caches and goes
  to the list, also when the screen was opened from a link.
- `router.navigate` to the tabs pushed a second copy of them, after leaving a group and, long before this
  ticket, after every rating ("Done"). Back then led to the finished rating or the group just left. Both use
  `router.dismissTo` now; checked with three ratings in a row (one Home mounted) and `e2e/groups.spec.ts`.

---

# Slice B (membership, app) — Review Findings — 2026-12-25

**Verdict: `PASS`.**
**Branch:** `agent/P6-002-b` · **HEAD reviewed:** `a8d494d94649547ec6e8e3b91ab64eb87d52c7d6` ·
**Base:** `origin/main` · **Reviewer:** independent review pass, read-only on app/server source.

The full declared matrix is green at this HEAD (`typecheck`, `eslint .`, 776 jest tests, all 13
Playwright specs). Every Slice B acceptance criterion that asserts runtime behaviour was
*executed* in a browser against a real local Supabase, not inferred from the unit suite. Sixteen
guard-removal mutations were applied in a scratch copy; twelve went red.

One blocker-class defect existed at the previous HEAD (`6092755`) and is **fixed in the HEAD
reviewed here**: `e2e/groups.spec.ts` failed deterministically, and the root cause was a real
product bug (`router.navigate('/(tabs)…')` pushing a *second* tab navigator). Both are verified
fixed by execution below. The remaining findings are Medium and below, and none of them blocks.

## Current state

Frontend only — `git diff origin/main...HEAD -- server/` is empty, and no server change was
needed. 32 files, roughly +3.4k/−265: the Groups tab (`app/(tabs)/groups.tsx`) replacing the Expo
sample Explore screen, the detail screen (`app/(app)/group/[id].tsx`), `features/groups/`
(`types`/`api`/`validation`/`errors`), `lib/confirm.ts`, `hooks/use-my-groups.ts` +
`hooks/use-group-detail.ts`, two new offline-cache documents, four new test files,
`e2e/groups.spec.ts`, and the `frontend.md` + `data.md` doc updates. Full behaviour writeup:
`docs/architecture/frontend.md#groups--membership-ticket-p6-002-slice-b`.

## Test results

Everything below was run in this environment against the HEAD named above: local Supabase on
`:54321`, the API on `:3000`, and the reviewer's **own** Expo web build on `:8098` (the `:8081`
server was an older commit of this branch and was left alone). Playwright's Chromium 1248 was not
downloadable through the network policy; `/opt/pw-browsers/chromium*-1243` was present and was
symlinked as 1248 — an environment fix, not a code change.

| Command | Where | Exit | Observed |
|---|---|---|---|
| `npm run typecheck` | `bread-sheet-app/` | 0 | clean (both `tsconfig.json` and `tsconfig.test.json`) |
| `npx eslint .` | `bread-sheet-app/` | 0 | 0 errors, 1 pre-existing warning (`lib/api.test.ts:113`). A second warning on `.expo/types/router.d.ts` is from the reviewer's own `expo start`; that file is git-ignored |
| `npm test` | `bread-sheet-app/` | 0 | **62 suites, 776 tests, all passing** |
| `npm run test:e2e` (`E2E_BASE_URL=http://localhost:8098`) | `bread-sheet-app/` | 0 | **13 passed, 0 failed** — including both `e2e/groups.spec.ts` tests |
| `npm run typecheck` / `npm test` | `server/` | `not_run` | **Correctly skipped, not an environment gap:** the diff touches zero server files (`git diff origin/main...HEAD -- server/` is empty), and Slice A's own review already executed that matrix |
| `npm run test:maestro` | `bread-sheet-app/` | `not_run` | Out of scope — the diff touches no camera/scan code and nothing under `e2e/maestro/` |

### Reviewer QA executed on top of the declared matrix

Scratch Playwright specs outside the worktree (`/tmp/p6002b/tests`), each signing up a real
registered user against local Supabase and stubbing `/api/groups*` / `/api/users/me` at the
network layer, same technique the repo's own specs use.

| Probe | Result |
|---|---|
| Guest opens the Groups tab | **0** `/api/groups` and **0** `GET /api/users/me` requests; only the pre-existing `GET /api/users/me/ratings` from Home. Sign-up gate renders |
| Display-name detour, end to end | `GET /api/users/me` (`username: null`) → prompt → 1-char rejected locally ("Name must be at least 2 characters.", no request) → 31-char rejected ("Name must be 30 characters or fewer.", no request) → `PATCH /api/users/me` → create form **pre-filled with the already-typed name** → `POST /api/groups` → detail screen. Exact call order captured |
| Group writes while offline | Create: "You appear to be offline. Check your connection and try again."; join: same. Nothing queued — **0** replayed `POST`s after connectivity returned |
| Offline reads | List: cached rows + `groups-offline-indicator`; detail: cached group + `group-detail-offline-indicator`; nothing-cached: distinct `groups-offline` / `group-detail-offline` states |
| Cross-user isolation | User A's `SECRET-A-GROUP` cached, sign out, sign up as user B with the list request dead at the network layer → B sees the empty-offline state and **no trace of A's group** |
| Demoted admin's invite code | Admin read caches `SECRETCODE`; next read as `MEMBER` (no `code` key) → gone from screen; then **fully offline reload** → the detail paints from disk with **no code**. Gone from disk, not just from state |
| Hostile payload: `myRole: 'MEMBER'` **with** `code: 'LEAKED99'` | Client renders no code, no Rename, no Delete, no member actions. The client-side admin gate holds independently of the server (see F-M1 — this path is *not* covered by the unit suite) |
| `403 not_a_group_member` | Friendly state overrides stale cached data; `dropGroupFromCaches` empties both documents (verified by then taking the list request offline) |
| Double-tap create (3 rapid clicks, 900 ms server) | **1** `POST /api/groups` |
| `dismissTo` from a deep link with **no tabs in history** | `page.goto('/group/<id>')` then Leave → lands on the Groups tab, exactly **1** `groups-screen`, 1 tab bar. `page.goto('/product/<id>')` then rate → Done → Home, exactly 1 `home-screen`, 1 tab bar |
| Scan → manual entry → gtin resolver → product → rate → Done | No stacking: 1 `home-screen`, 1 tab bar afterwards |
| Scan tab's `scan-search-by-name` (`router.push('/(tabs)')`) | Does **not** stack: 1 tab bar after 4 round-trips. The only remaining `push` at a navigator root, and it is safe |
| Tab-switch request budget | 10 Home↔Groups round-trips = **10** `GET /api/groups`, 0 `GET /api/users/me` (see F-M2) |
| Mutation testing, 16 mutations | **12 caught, 4 not** (F-M1, F-L1, F-L2, F-L3) |

## Findings by severity

### Fixed before this review landed — recorded because they were real

**F0-a — `e2e/groups.spec.ts` failed deterministically as committed at `6092755`.** Both tests
died on `expect(getByTestId('home-screen')).toBeVisible()` with *"strict mode violation: resolved
to 2 elements"*. The spec had never been run (the implementer recorded it `not_run`). Executed
proof at `6092755`: 12 of 13 Playwright tests passed and the only failure was this ticket's own
new spec. Fixed in `a8d494d` by signing up through the login screen instead of deep-linking to
`/(auth)/signup`; re-run at `a8d494d`: **13/13 green**.

**F0-b — `router.navigate('/(tabs)…')` pushed a second tab navigator.** The duplicate
`home-screen`/`groups-screen` elements F0-a tripped over were not a test artefact: leaving a group
(and, since long before this ticket, every "Done" on the rating success card) stacked another copy
of the tabs, so Back walked into the group just left or the rating just finished. Fixed in
`a8d494d` with `router.dismissTo`, in `group/[id].tsx` *and* `product/[id].tsx`. Verified by
execution, including the two cases that could have regressed: a deep link straight to a
group/product with **no tabs in the history at all** (`dismissTo` degrades gracefully — lands on
the tabs with exactly one copy), and the scan → gtin → product → rate → Done path. `git grep
'router\.navigate('` over `bread-sheet-app` now returns nothing; the only other navigation to a
navigator root is `scan.tsx`'s `router.push('/(tabs)', { focusSearch: 'all' })`, which I measured
and which does not stack.

### F-M1 — Medium. "Only admins see the invite code" has a test that cannot fail

`app/(app)/group/[id].test.tsx:191` — *"hides the invite code and every member action for a plain
member"* — builds its fixture as `detail({ myRole: 'MEMBER', code: undefined })`. With `code`
already absent, `{isAdmin && group.code ? …}` renders nothing **whatever the `isAdmin` half
does**. Mutation M4 (delete `isAdmin &&`) left the whole suite green:

```
NOT CAUGHT| M4 code shown to member | Tests: 24 passed, 24 total
```

This is the guardrails' "a mock that freezes the state the code under test mutates" shape, on the
one AC with a confidentiality consequence. **The shipped behaviour is correct** — I drove the
hostile case in a browser (a `MEMBER` payload still carrying `code: 'LEAKED99'`) and the client
renders nothing — so this is a coverage defect, not a live defect. Fix is one character of
fixture: keep `code: 'ABCD2345'` alongside `myRole: 'MEMBER'` and assert `group-detail-code` is
absent. The same test's member-action assertions *are* real (mutation M3 was caught).

### F-M2 — Medium. The Groups tab refetches on **every** re-focus, against a shared 60/15 min budget

`groups.tsx:102` refreshes unconditionally on every focus after the first. Measured: 10
Home↔Groups round-trips cost 10 `GET /api/groups`. That route (and `GET /api/groups/:id`) carries
`userLimiter`, which is **one 60-requests-per-15-minutes budget per user shared across
`GET /api/users/me/ratings`, every product read, `POST /api/ratings`, every category call and now
both group reads**. Opening a group and backing out costs 2. Thirty such cycles exhausts the
budget and the user starts getting `429`s **on rating submission and product opens**, not just on
Groups. No other tab refetches on focus (Home does not). On the list the 429 is also near-silent:
`groups-error` only renders when the cached list is empty, so an existing list just silently stops
updating. Suggestion: gate the focus refresh on elapsed time (or on actually returning from the
detail screen, which is the case the comment names), the way `scan.tsx` gates its re-scan.

### F-L1 — Low. Leaving or deleting a group has no test for the cache drop

Mutation M10 (delete `await dropGroupFromCaches(groupId)` from `closeGoneGroup`) left 49 tests
green. That line is the coordinator's own browser-test fix ("leaving or deleting drops the group
from the caches"); only the `403` path is covered. One assertion on the existing delete/leave
tests would close it.

### F-L2 — Low. The validation boundaries are tested against the client's own constants

`features/groups/validation.test.ts` writes `'A'.repeat(GROUP_NAME_MAX_RAW_CHARS)`, so mutation M9
(40 → 400) stayed green. The point of this module is **parity with
`server/src/constants/groupConfig.ts`**, and nothing enforces it. A literal `40`/`2`/`30` in at
least one assertion per bound, with a comment naming the server constant, would.

### F-L3 — Low. The create double-submit guard is untested

M13 (remove `if (creating) return;`) stayed green. Harmless today — `disabled={creating}` catches
real taps, and I measured 1 `POST` for 3 rapid clicks — but the belt-and-braces guard can be
deleted silently.

### F-L4 — Low. `dropGroupFromCaches` and `groupDetailCache.write` are read-modify-write, outside the write chain

`lib/offline/store.ts` serialises `writeCache` per document (`writeChains`), but the
`readCache → mutate → writeCache` sequences in `caches.ts` are not inside that chain, so two
concurrent mutations of the `group-detail` document are last-writer-wins: a revalidation that
started before a drop can write the group back. Narrow (the drop only runs after a request has
already failed, and the next refresh self-heals), and **pre-existing in shape** — `productCache`'s
LRU write has the same structure. Recorded, not asked for.

### F-L5 — Low. Server validator copy reaches the user verbatim for `invalid_field`

`formatGroupError` falls through to `formatApiError`, which forwards the server message for a
generic 4xx. The reachable case is a control character in a group name or display name (the client
mirrors length but not `containsControlCharacters`), which renders as *"name must not contain
control characters"* — lowercase, developer-voiced. Either mirror the rule client-side or give the
validator user-facing copy.

### F-L6 — Low. `groups-offline` copy is wrong after a group is dropped

After `dropGroupFromCaches` empties the list, an offline Groups tab reads *"You're offline and
haven't opened Groups on this device yet."* — the user has. Observed in the `403` probe. The state
is "offline, and you're in no groups", which deserves its own sentence.

### F-L7 — Nit. Expo-sample leftovers remain

`components/hello-wave.tsx` and `assets/images/partial-react-logo.png` are unreferenced
(`grep` over `.ts`/`.tsx`/`.json`/`.md` finds no importer). The implementer flagged them as
out-of-scope rather than deleting them silently — correct call; recording so they are not
forgotten. Everything the Explore screen itself used (`explore.tsx`, `collapsible.tsx`,
`external-link.tsx`, `parallax-scroll-view.tsx`, the `react-logo` assets) is gone and nothing
references it.

### F-I1 — Informational. A pre-existing cross-user cache window, not introduced here

`SessionProvider` calls `setActiveCacheUser(B)` before React re-renders with B's session, so an
in-flight request for A that resolves inside that gap writes A's payload into B's namespace
(`useCachedResource`'s generation counter only bumps once the key changes). This affects every
cached resource (ratings, categories, products), not just groups, and I could not provoke it
through the UI — signing out and in as a second user never leaked A's group. Recorded as a
pattern-level observation for whoever owns `use-cached-resource.ts`.

### F-I2 — Informational. Deep-linking to `/(auth)/signup` mounts the tabs underneath

This is what F0-a tripped over and it still happens — opening `/(auth)/signup` directly leaves a
hidden second `home-screen` in the tree after sign-up. Pre-existing, unrelated to groups, no user
impact found (one visible copy), and the spec now avoids it by going through the login screen.
Worth a look when someone next touches `app/_layout.tsx`'s redirect.

## Design & usability

Screenshots taken at 412×915 and 320×568, light and dark, of: the guest gate, the empty list, the
populated list, the create/join/display-name forms, the create-form error, the detail screen as
admin and as plain member, the rename state, a 100-member group with long names, and the
"no longer in this group" state (48 images under `/tmp/p6002b/shots/`). Dark mode is clean
throughout, touch targets are 44 px, and nothing is clipped at 320 px except as noted. These are
proposals, not blockers.

1. **Member rows break words at 320 px.** With two action links on the row, the name column is
   squeezed hard enough to hyphenate mid-word ("Bartholome / w Maximilian"). On a narrow screen the
   actions want to wrap to their own line under the name, or collapse into one "…" menu.
2. **"Remove admin" and "Remove" sit side by side, 14 px apart, and one is destructive.** Removing
   someone's admin rights and removing them from the group read almost identically and are one
   mis-tap apart. An overflow menu, or putting "Remove" behind the row rather than beside the
   other link, would make the dangerous one harder to hit by accident.
3. **Nothing says what a group currently *does*.** The copy is scrupulously honest — no screen
   claims members can see each other's ratings (asserted by a test, and I re-read every string) —
   but the flip side is that a user who creates a group and invites someone is never told that
   sharing isn't built yet. One line on the detail screen ("Sharing ratings with a group is coming
   soon — for now this is just who's in it.") would stop that being a silent disappointment.
4. **The display-name step appears with no explanation of why.** It replaces the whole tab the
   instant "Create group" is tapped. A clause tying it to the action ("Before you create a group,
   pick a name the others will see") would make it feel like a step rather than an interruption.
5. **"Delete group for everyone" is unstyled red text under a bordered "Leave group" button.** The
   more destructive action is the less prominent one — defensible, but it currently reads as a
   caption rather than a control.
6. **A plain member has no way to invite anyone and no explanation.** The "ask an admin for the
   code" line lives on the join form, where someone already in the group will never see it.
7. **Android hardware back is not handled while a form is open.** `mode` is component state with
   no `BackHandler`, so back exits the tab (and, on web, loses what was typed) rather than closing
   the form. The same shape as `add-custom-product.tsx`, so this is a convention question rather
   than a regression.
8. **Accessibility: the member-row actions have no per-member label.** Three identical "Remove"
   buttons; a screen reader hears "Remove" with no idea whose membership. `accessibilityLabel=
   {`Remove ${member.username}`}` (and the same for Make/Remove admin) is a one-line fix.
   `Rename` is the only control in the diff that sets an `accessibilityRole`/`accessibilityLabel`.
9. Font scaling at 2.0 could **not** be exercised — RN-web renders fixed px and ignores the
   browser's font-size setting, so this needs a native/Maestro pass. Judged from the code instead:
   no fixed heights on text containers, `minHeight: 44` rather than `height`, and the compaction
   hook is skipped above 1.3×, so nothing looks structurally at risk.

## Acceptance criteria

Ticked in `FEATURES.md` by this review (Slice B scope only):

- **Creating or joining without a display name prompts for one first and stores it on
  `User.username`** — executed end to end in a browser (proactive `GET /api/users/me` → prompt →
  `PATCH` → the original action resumes with the typed value intact), plus the defensive
  `409 username_required` path in `groups.test.tsx`.
- **Group reads render from cache offline with the offline indicator; group writes report being
  offline and are not queued** — executed: both offline indicators, both nothing-cached states,
  offline copy on create and join, and zero replayed `POST`s after reconnecting.

Deliberately left unticked: every `autoShare`/`RatingShare`/activity/summary criterion (Slice C/D,
no code exists), and *"`GET /api/ratings/product/:productId` no longer exists; no endpoint returns
another user's identity alongside their rating outside a shared group context"* — the endpoint is
gone, but the second clause only becomes meaningful once Slice C exists, so the slice that
completes it should tick it.

## Documentation

`CLAUDE.md`'s `(app)` route list, `features/` bullet list and a new "Groups — frontend
(TICKET-P6-002 Slice B)" paragraph were added by this review, corrected to the shipped code
(`dismissTo`, no cache-schema bump, the two hooks and two cache documents).
`docs/architecture/frontend.md#groups--membership-ticket-p6-002-slice-b` is accurate against the
code as shipped — I checked every claim in it, including the `code?`-optional-key reasoning, the
`isAdmin && group.code` gate, the `runAction`-refreshes-on-failure behaviour and the cache
replace-not-merge property. One cosmetic slip: it writes the navigation as
`router.push('/(app)/group/[id]', { id })` where the code uses the object form. `data.md`'s
right-of-access row is correctly updated for Slice A's `GET /api/users/me`. **No ADR and no Bruno
change is needed** — Slice B adds no endpoint and makes no architectural choice Slice A and
ADR 0006 did not already make.

## Open questions

1. **F-M2** — should the focus refresh be throttled, or should `GET /api/groups` get its own
   limiter instead of sharing `userLimiter`'s 60? This is a product/ops call, not a bug.
2. **Design items 3 and 6** — does the owner want an explicit "sharing isn't built yet" line now,
   or is silence preferable until Slice C/D lands?

## Slice B — follow-up to the review (coordinator, 2026-12-25)

- **F-M1:** the member fixture keeps `code`, so removing the `isAdmin` guard turns the test red.
- **F-M2:** coming back to the tab reloads only when the list is older than a minute or a group was changed
  (`invalidateMyGroups`). No server change.
- Per-member accessibility labels; member actions wrap below the name on narrow screens and sit further apart;
  Android's back button closes an open form.
- Left as they are: F-L1 to F-L7 and the other design notes. Sharing arrives with slices C and D.

## Slice B — reviewer re-check of the follow-up — 2026-12-25

**Verdict: `PASS`.** Range re-checked: `b77723c..d28be07` (one commit). Matrix at `d28be07`:
`typecheck` 0 · `npx eslint .` 0 errors (same single pre-existing warning) · `npm test`
**62 suites / 780 tests, all pass** · `npm run test:e2e` against a reviewer-built web server on
`:8098` **13/13 pass**.

- **F-M1 — fixed, and the fix is load-bearing.** The fixture now keeps `code` on the `MEMBER`
  payload, and re-running the original mutation (delete `isAdmin &&`) turns the suite red:
  `CAUGHT | M4 invite code shown to a member | 1 failed, 23 passed`. It was green before.
- **F-M2 — fixed; measured in a browser, not just unit-tested.** 8 idle Home↔Groups round-trips
  now cost **0** extra `GET /api/groups` (was 8). A kick invalidates and the next visit to the tab
  reloads (`1 → 2`). Leaving drops the group and the stale "4 members" row does not come back.
  Switching users still loads the new user's list and never shows the previous one — the
  module-level `loadedAt` is not a leak, because a changed `userId` re-keys `useCachedResource`
  and refetches on mount regardless of freshness. A failed fetch does not mark the list fresh.
  Both directions of the gate are covered by new tests (mutations N1 "always refetch" and N2
  "never stale" both caught).
- **Android back — fixed for native, correctly inert elsewhere.** The listener is registered only
  while a form is open (asserted: not called in list mode) and only while the tab is focused, and
  it is removed on cleanup; both mutations caught (N5 remove the handler, N6 return `false`
  instead of swallowing). Native could not be exercised here — on web `BackHandler` is a no-op, so
  browser back still leaves the tab, and no console error surfaced when a form opened.
- **Member rows at 320 and 412 px — fixed.** `flexWrap` + `flexBasis: 150` puts the actions on
  their own line at 320 px, so "Bartholomew Maximilian" no longer hyphenates mid-word; at 412 px
  names wrap at word boundaries with the actions still inline. The gap between "Remove admin" and
  "Remove" is 24 px (was 14). Screenshots: `f3-members-320x568.png`, `f3-members-412x915.png`.
- **Per-member accessibility labels — present** on make-admin, remove-admin and kick, each naming
  the member and falling back to "this member" for a null username.

Residual, all Low and none blocking (no fix requested):

- The `invalidateMyGroups()` **call sites** are untested — removing it from `runAction` (N3) or
  from `closeGoneGroup` (N4) leaves 47 tests green. Both were verified behaviourally in a browser.
  Same family as F-L1.
- The new accessibility labels have no assertion (N7 — flattening the kick label back to "Remove"
  stays green).
- An offline user whose list was fetched less than a minute ago no longer re-attempts on a tab
  return, so the stale list shows with no offline indicator for up to 60 s. That is the intended
  trade and the 30 s reconnect poll still covers the case once a revalidation has failed.

F-L1 to F-L7 and the other design notes are untouched by this commit, as the follow-up says.
