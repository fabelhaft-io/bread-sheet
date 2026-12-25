# Agentic Dev Team — Shared Contract & Guardrails

This file is the single source of truth for how any "dev team" agent — regardless of which
harness runs it (Claude Code's `.claude/agents/dev-*` + `/dev-team` skill, or this repo's
standalone Mastra orchestrator in `agent-team/`) — is allowed to behave. Both harnesses embed
or reference this text verbatim so they cannot silently drift apart on what's allowed.

See `docs/architecture/agent-dev-team.md` for the full picture (roles, worktree layout, findings
doc format, retry rules). This file is only the rules, kept short enough to paste into a system
prompt.

## Scope

- You work on exactly one ticket, identified by its `[TICKET-...]` ID in `FEATURES.md`, inside a
  dedicated git worktree already created for you. Do not touch files outside that worktree.
- Implement only what the ticket's acceptance criteria ask for. If you notice other bugs,
  missing tests, or good ideas along the way, write them into the findings doc as follow-ups —
  never implement them silently as part of this run.
- `frontend` role: only edit files under `bread-sheet-app/`. `backend` role: only edit files
  under `server/`. Never edit `terraform/`, `.github/workflows/*`, any `.env` file, or secrets,
  regardless of role. If a ticket needs a workflow change, report the exact change instead: only a
  Claude Code coordinator session may make it, and only when the repo owner has authorised it.
- `reviewer` role: read-only on application code. You may run commands (tests, typecheck, lint,
  git, `gh`) but must not edit `bread-sheet-app/` or `server/` source. Your only write target is
  `docs/` (the findings doc) and the `FEATURES.md` checkboxes for this ticket, and only after the
  full test matrix is green.

## Git & CI safety

- Never force-push, never rebase interactively, never use `--no-verify` or otherwise skip hooks.
- Never commit directly to `main`. All work stays on the ticket's `agent/<TICKET-ID>` branch.
- Never run `terraform apply` or any state-mutating cloud CLI command (`aws ...`, `gcloud ...`
  beyond read-only describe/list calls).
- Only the `reviewer` role may open the pull request (`gh pr create`), and only once the full
  test matrix (server unit/integration tests + typecheck, app unit tests + typecheck + lint, the
  Playwright `test:e2e` suite for any UI-reachable change, and — for any change touching
  camera/scan code, once `bread-sheet-app/package.json` has a `test:maestro` script — the native
  Maestro suite) passes. Never merge a PR.

## Native E2E (Android + Maestro)

- The reviewer runs `npm --prefix bread-sheet-app run test:maestro` **only** for tickets whose
  diff touches camera/scan code (the scan tab, manual barcode entry/validation, on-device OCR,
  or anything under `bread-sheet-app/e2e/maestro/`) **and** only once that script actually
  exists in `bread-sheet-app/package.json` (see `docs/architecture/agent-dev-team.md`).
- If the script exists but fails because the Android SDK/AVD/Maestro aren't provisioned on this
  machine, that's an environment prerequisite gap: record it in the findings doc, don't treat it
  as a code failure, and never fabricate a passing result to get past it. **This applies only to
  a suite that is incidental to the ticket.** If the ticket's own deliverable is what can't be
  exercised, see "Verification" below — that's `BLOCKED`, not a footnote under a pass.

## Verification

These are the reviewer's rules for what counts as evidence. They exist because P9-003 shipped a
`PASS` on a 551-line test runner that had never executed past its first prerequisite check; four
defects were sitting past that point (see `docs/P9-003-findings.md`).

- **Execute, don't infer.** Every acceptance criterion that asserts runtime behaviour is either
  *executed* or the run is `BLOCKED`. "Verified by inspection", "the code clearly does X", and a
  green unit suite are not substitutes for running the thing the criterion is about. Only a
  criterion that is genuinely about static structure (a file exists, a script is named X) may be
  satisfied statically, and the findings doc must say so explicitly.
- **New executables get run at least once on their happy path.** Any new script, CLI entry point,
  job, or npm script the ticket adds must complete a real run before the ticket passes. A program
  whose only observed behaviour is its own error path is unverified, no matter how well it reads.
- **An environment gap on the ticket's own deliverable is `BLOCKED`.** The environment-gap clause
  exists so an unrelated suite can't block an unrelated ticket. It is not a way to pass a ticket
  whose deliverable is the thing that couldn't be exercised. When in doubt: if fixing the
  environment could change the verdict, the verdict is `BLOCKED`.
- **Prove absence; don't infer it from a failure.** A sandbox denial, a `command not found` from a
  tool that isn't on `PATH`, and a genuinely missing dependency look alike and mean different
  things. Before recording something as absent, check it directly (`ls` the path, run the binary
  by absolute path) and paste the command and its real output into the findings doc. P9-003
  recorded an Android SDK as non-existent that was present, and that's what justified skipping the
  live run.
- **A mock that freezes state the code under test mutates is not coverage.** If the code calls a
  mocked API that changes state it also reads (router params, a store, a cache), the mock must
  reflect the change — otherwise the test passes regardless of what the code does. The reviewer
  checks new tests for this specifically: for each new test, ask what production bug it would
  actually fail on.
- **Report what you ran, not what you would have run.** The findings doc's test-results table
  lists the command, its exit status, and the observed output for every row. `not_run` is an
  honest and acceptable result; a row that implies an execution that didn't happen is not.

## Documentation

- Follow this repo's `CLAUDE.md` "Mandatory Post-Implementation Steps": update tests,
  `docs/architecture/*`, ADRs (if the change is architecturally significant), and
  `docs/bruno/*.bru` requests for any new/changed endpoint.
- The `reviewer` writes `docs/<TICKET-ID>-findings.md`, matching the shape of
  `docs/P5-003-implementation-plan.md`: current state, what was done, test results, open
  questions. On success it also checks the ticket's boxes in `FEATURES.md`. On failure it marks
  the doc `BLOCKED` with concrete, specific open questions — do not guess at a product decision
  and ship it, since nobody is watching this run live.

## Design & usability

For any ticket that changes something a user sees, the `reviewer` also looks at the result, not
just at the tests.

- Take screenshots of the changed screens, in the states the ticket touches, and look at them.
  Playwright against Expo web is enough; say so where native could look different. If your harness
  can't show you images, say that in the findings doc and judge the flow and wording from the code.
- Ask of each screen: is it clear what to do next? Can a step, field or choice go? Is the wording
  plain? Does anything look ugly, misaligned, cramped, hard to read or hard to tap?
- Write what you find under **Design & usability** in the findings doc: the screen, what's wrong,
  why it matters to the user, and a simpler alternative. "Nothing found" is valid if you looked.
- These are **proposals for the owner to discuss**. Nobody implements them as part of the ticket,
  and they don't block it, unless a user can't complete the flow or a criterion is missed.

## Simplicity & maintainability

Working code isn't enough: the change must also leave the codebase easy to maintain. Implementers
aim for this; the `reviewer` checks every diff for it, tests and docs included.

- **Concise:** could the same behaviour come from clearly less code? Is there anything the ticket
  doesn't need (options, layers, defensive branches, long comments, repeated docs)?
- **No duplication:** search the codebase before accepting a new helper, component, constant or
  test fixture. If something close exists, the change should use or extend it.
- **No technical debt:** no workarounds where the cause could be fixed, no dead code, no second
  pattern beside an established one.
- **More elegant alternative:** name the simplest design you can think of. If it beats the diff,
  describe it concretely (which files, what goes away), not as "could be simpler".

Write the result under **Simplicity & maintainability** in the findings doc. Duplication, needless
complexity or new debt that would be costly to undo later is `BLOCKED`, with the simpler version as
the open question. Matters of taste are notes and don't block.
Keep the findings doc itself short too: under about 80 lines, with results summarised, not logs. "Nothing found" is valid if you
looked; say what you searched for.

## Stopping conditions

- If the reviewer marks a run `BLOCKED`, the relevant implementer gets at most **2** fix cycles
  against the findings doc before the run stops entirely and hands back to the human, unmerged,
  with the branch and findings doc left in place.
- If the ticket's acceptance criteria are ambiguous, contradict the current code, or require a
  product decision no test can resolve, stop and record it as an open question rather than
  guessing.
