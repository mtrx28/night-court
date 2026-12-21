# AGENTS.md — Night Court (project rules for every Tirion session)

## What this project is
Night Court is an overnight crew of AI agents. Every night it puts the code merged that day "on trial":
- a Prosecutor writes tests that try to prove a merge broke something;
- a deterministic Judge accepts a charge only with executable proof (passes on the parent commit, fails on the merge commit, 5/5, stable under shuffled order and a different TZ);
- the Defense (Tirion) fixes proven regressions;
- nothing reaches a ready PR until the SonarQube quality gate passes;
- a Court Reporter writes the morning docket.

Built for the WeMakeDevs **Night Shift** hackathon (Dec 17–23, 2026). Sponsors: Sonar (Tirion, SonarQube) and Future AGI (Omega).
Full idea: `docs/IDEA.md`. Plan and ownership: `docs/PLAN.md`. Shared types and interfaces: `docs/CONTRACTS.md` → `src/contracts/`.

## Hard rules (the hackathon disqualifies or loses points otherwise)
1. **Tirion is the main build tool.** All code in this repo is written through Tirion sessions. Other AI tools go in README → "Other AI tools used".
2. **Agents run on Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`). All orchestration, checkpoints, schedules, budgets and memory use Omega.
3. **The SonarQube quality gate must pass on `main`, on real code.** Never weaken or bypass the gate. Write real tests; CI uploads coverage (lcov) to SonarQube Cloud.
4. **No faked logs or staged demos.** The live shift runs only on real commits. Seeded or replayed bugs live only in `eval/`, are clearly labelled, and never appear in `runs/`. Never edit files in `runs/`.
5. **The 6-hour run must be unattended.** Nothing at runtime may wait for a human. Tirion is always called with `--prompt-permission-mode fail-on-ask` and a `--timeout`. Approvals are queued, never blocking.
6. **No secrets in git.** Keys go in `.env` (gitignored); keep `.env.example` up to date.
7. **Never touch upstream.** PRs, pushes and issues go only to our fork (`NC_FORK_REMOTE`). Any other target must throw.
8. No employer code, data or secrets.

## Engineering rules
- TypeScript, Node ≥ 22.18, ESM. Tests: vitest with coverage. Lint before committing.
- **Do not invent APIs.** Omega and Tirion are new (Dec 2026). Before using any Omega or Tirion API, read the installed package's types and README in `node_modules/`, or the Omega repo's docs and cookbook (recipes 39, 41, 52). If unsure, write a tiny spike in `spikes/`, run it, then build.
- Every side effect (git push, `gh pr create`, writing the docket) goes through the **tool journal**: record "started" before and "finished" after, keyed by an idempotency key. On resume, skip any step whose side effect already finished.
- Save an Omega checkpoint after **every** step.
- Pure logic (ranking, keys, verdict rules, assessor rules, report rendering) lives in plain functions with unit tests. Omega wiring stays thin.
- Logs are JSON lines: `{ts, level, role, caseId?, chargeId?, step, msg, data?}`.

## Module map (solo project; the boundaries keep the code testable)
- **Crew and platform:** `src/orchestrator/` (Omega workflow, journal, logger), `src/clerk/`, `src/ranker/`, `src/bailiff/`, `src/reporter/`, `src/archivist/`, `scripts/`, `tools/` (live harnesses), `runs/`, CI.
- **Evidence engine:** `src/sandbox/` (worktrees, test runner), `src/tirion/` (headless wrapper), `src/sonar/`, `src/prosecutor/`, `src/assessor/`, `src/judge/`, `src/defense/`, `eval/`.
- **Contracts:** `src/contracts/` (types, interfaces, stubs) and `fixtures/`. Modules talk only through these interfaces; `NC_STUBS=1` swaps in stubs so the crew can run before the engine is finished.
- One small PR per module, merged only when the SonarQube gate passes. Commit messages use conventional commits (`feat(judge): …`).
- Build order and scope for each run: `docs/PLAN.md`. Run 1 (tonight) is the minimal core; don't build Run 2 features early.

## Working style for Tirion
- For any non-trivial task, start in Plan mode, show the plan, wait for approval, then build.
- After each change: run the tests, read the SonarQube findings for the change, and fix them before finishing.
- Keep changes small and committable. Tell the user what to commit next.
