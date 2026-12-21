# DECISIONS.md

## Target repo: unjs/h3 (fork: mtrx28/h3)
- MIT licence, 15 commits in the last 7 days.
- Windows measurements: install 60s, full suite 88s, 3 failures that also fail on the parent commit
  (a `%5E` decoding case in `event.test.ts` and `route-normalize.test.ts`, and an iron-crypto timeout).
- A single test file with `TZ=Asia/Kolkata`, shuffle and seed 42 runs in 2.8s.
- Rejected: hono (9 build-test failures, slower).

## Tooling on this machine
- h3 pins pnpm 12.30.1 (`devEngines.packageManager`). Installed in night-court as an exact devDependency;
  the runner uses `node_modules/.bin/pnpm.cmd`.
- Corepack's pnpm is broken here. The pnpm store must live in `workspace/.pnpm-store` and installs need
  `--package-import-method=copy`, otherwise they fail with "Access is denied".
- Node 22.18.0 is at `C:\Users\Davis\AppData\Local\Author Software\nvm\installs\v22.18.0`; prepend it to PATH and use `npm.cmd`.
- Target cloned to `workspace/target` (`--depth 200`), remotes: `origin` = fork, `upstream` = https://github.com/unjs/h3.

## Fixtures
`fixtures/commits.json` holds two real upstream commits: `bb28104` (fix(response): close iterators when
serialization fails) and `6ba6005` (fix(validate): preserve custom validation error details).

## Headless Tirion (verified 2026-12-21)
Command (run from `workspace/target`):
`tirion --prompt "say hi" --format result-json --prompt-permission-mode fail-on-ask --timeout 60`
- Flags `--prompt`, `--format result-json`, `--prompt-permission-mode`, `--timeout` all accepted per `tirion --help`.
- Exit code 0, finished in 7s, about $0.09 (22k input tokens, mostly cache write).
- stdout is a single JSON object; stderr carries human lines (`tirion: session ...`, `tirion: completed in ...`), so keep them separate.
- Top-level keys: `schema_version` (1), `session_id`, `outcome.status` ("completed"), `exit_code`,
  `exit_classification` ("success"), `turn_ids`, `final_text`, `stop_reason`, `tools{calls,successes,errors,denials}`,
  `permissions{mode,auto_approved,denied}`, `usage{turn,session}` (each has `estimated_usd_micros`, token counts),
  `provider`, `configured_model`, `effective_model`, `model_steps`, `sandbox_degraded`, `approval_bypass`.
- Cost = `usage.session.estimated_usd_micros / 1e6`; session id = `session_id`.

## Fork PR gate (verified 2026-12-21)
Fork gate works via a GitHub Action on mtrx28/h3 (`.github/workflows/night-court-sonar.yml`, commit b5a7ae4), project `mtrx28_h3`, Automatic Analysis OFF.
- Upstream workflows disabled on the fork: autofix, ci, publish.
- Workflow: Node 22, pnpm 12.30.1, `vitest --run --coverage --coverage.reporter=lcov --coverage.reportOnFailure` (continue-on-error), then sonarqube-scan-action@v9.
- Automatic Analysis never analysed the fork (PENDING for 10 min on PR #1, no checks).
- Timings: main analysis OK after about 94s (run 1m34s). PR #2 (rebased throwaway) passed its check and `check-gate --pr 2` returned OK.
- Throwaway PRs #1 and #2 closed, branches deleted.

Rules:
- (a) The Clerk syncs the fork with `git merge upstream/main`, never a reset, so our CI commit survives.
- (b) Defense fix branches are created from the CURRENT fork main and the fix is applied there, so PRs never conflict.
- Pushes of rebased branches need a force; prefer new branch names to avoid force-pushes.

## Sonar issues fixed during build
| Date | Rule | File | What changed |
| --- | --- | --- | --- |
| 2026-12-22 | typescript:S4036 ("PATH" must only contain fixed, unwriteable directories; new-code vulnerability, Security Rating B) | src/sandbox/exec.ts:23 | `killTree` ran `spawnSync("taskkill")` via PATH lookup. It now uses the absolute `%SystemRoot%\System32\taskkill.exe` (`taskkillPath`, unit-tested). No suppression or exclusion. |
| 2026-12-22 | typescript:S5850 (regex operator precedence) | src/clerk/clerk.ts:18 | Grouped the alternation in `DOC_FILE`/`CI_FILE` explicitly; same matches, covered by `isDocsOrCiOnly` tests. |
| 2026-12-22 | typescript:S2871 (sort without compare function) | src/sandbox/vitest-report.ts:94 | `failed.sort((a, b) => a.localeCompare(b))`; covered by `classifySuite` test. |
| 2026-12-22 | typescript:S8786 (super-linear regex) | src/assessor/assessor.ts:13 | `stripComments` rewritten as a linear scan (`indexOf`), exported, with unit and pathological-input tests. |
| 2026-12-22 | typescript:S8786 (super-linear regex) | src/prosecutor/prosecutor.ts:77 | Fence extraction is now `fencedBlock` (`indexOf`), unit-tested. |
| 2026-12-22 | javascript:S4036 + jssecurity:S8705 (PATH lookup, argument injection) | tools/smoke-prosecute.mjs:17 | Dropped `execFileSync("git")`; uses the shared no-shell `exec` helper and validates the sha argument as hex. |

## tools/ vs scripts/
`tools/` = live harnesses (pull-the-plug, smoke-*), analysed by Sonar but excluded from coverage (`sonar.coverage.exclusions`). `scripts/` holds unit-tested CLIs.

## Tirion model and mode flags (verified 2026-12-22)
Live call: `tirion --prompt "say hi" --format result-json --prompt-permission-mode fail-on-ask --timeout 60 --mode ask --build-base-model claude-haiku-4-5`.
- Exit 0, `outcome.status` completed; result JSON `configured_model` = `claude-haiku-4-5`, `effective_model` = `claude-haiku-4-5-20251001`, about $0.03.
- `--build-base-model <MODEL>` selects the model (overrides TIRION_BUILD_BASE_MODEL); `--mode ask|plan|build|orchestrate|freehand` sets the session mode.
- `runTirion` mode defaults by role: Prosecutor and Assessor use `ask` (read-only), Defense uses `build`; `req.mode` overrides.
- Headless runs write Tirion's own state under the user profile, so they fail inside the shell sandbox ("Access is denied"); run them unsandboxed.

## Session 3 decisions (2026-12-22)
- Intent gate (`src/judge/intent.ts`): deterministic candidate first (fix/feat/revert, or message/PR text sharing 2+ distinctive words with the claim), then one ASK call (model A). Only `intended:false` that does not contradict a deterministic "intended" candidate stays convicted; a conflict, a failed call or an unparsable answer becomes `intent-unclear` (safe default). The decision is in the Judgement notes; `Judgement.question` carries the morning question.
- Prosecutor retry: one re-prompt per charge after an acquittal (`createTrial`); the retried test is re-checked by the rule-based assessor, keeps the chargeId, and is logged. `Judgement.revisedCharge` replaces the charge in the case results.
- Ranker (`src/ranker`): 0.4 churn + 0.2 files + 0.4 type boost (refactor/perf/chore/deps/build = 1, no type = 0.5, docs/test/ci = 0.25, fix/feat/revert = 0).
- Defense uses a sandbox remote named `fork` (the fork URL), not `origin` (origin there is the local target clone, from which the sandbox fetches Clerk-synced commits). It runs a baseline suite on fork main first, so the known failing tests are not blamed on the fix; `suitePasses` means no NEW failures. Changes outside `src/` (plus the charge's test) are rejected.
- Bailiff pushes `night-court/<id>:refs/heads/<name>` to `fork` (never force; `-2`, `-3` ... when the name holds another commit), refuses any repo but mtrx28/h3, polls the gate every 30 s for up to 10 min. A non-OK gate or a timeout leaves the PR draft and downgrades the fix to `no-gated-fix`.
- Clerk lists commits from `upstream/main` first-parent (merging upstream into fork main hides them from the fork's own first-parent chain). Shift loop env: `NC_SHIFT_HOURS` (default 7; 0 when `NC_STUBS=1`), `NC_QUIET_SLEEP_MS` (default 30 min), `NC_BACKLOG_DAYS` (default 21).
- Not done yet: `createWiring` still supports only `NC_STUBS=1`; the real modules are unit-tested with injected deps but not wired. `.env.example` does not yet list the new NC_SHIFT_HOURS, NC_BACKLOG_DAYS, NC_QUIET_SLEEP_MS.

## Eval cases
Eval cases are historical replays, never live shifts. `NC_EVAL_SHAS=<sha,...>` makes the Clerk use exactly those commits; the docket is marked "EVAL MODE (historical replay)" and the run must use `NC_RUNS_DIR=eval/runs` (the orchestrator refuses `runs/`).

**Eval 1 (unjs/h3, `onError` hook silently skipped)**
- B (introduced the bug): `2d6a10a` "fix(response): normalize values thrown from the onError hook" (2026-08-19). It replaced `.then(() => onError(error, event)).catch((error) => error)` with `.catch(toError)` and so dropped the `onError(...)` call itself. Its own new test only covered values thrown from the hook, so the missing call went unnoticed.
- F (fixed it): `f176b35` "fix(response): call the `onError` hook again" (same day, +1 line restoring `.then(() => onError(error, event))`).
- How found: `git log --grep` for "again|restore|regress" on upstream/main, then `git log -S"onError(error, event)" -- src/response.ts` showed the call vanishing in B and returning in F.
- Caveat: B has a `fix:` type, so the deterministic intent candidate is "intended". The intent gate will most likely return `intent-unclear` (a morning question) rather than send it to the Defense, unless the model says `intended:false` AND that does not contradict the candidate (it does, so: unclear). The run still exercises Prosecutor, Assessor, Judge and the gate. Expect no Defense/PR from this case unless the gate rules otherwise.
- Rejected: `e3eed7e` (lazy handler load). Its bug (a cached pending promise) already existed before the refactor `153f268d`, which preserved it; `fb2a994` (proxy content-length) is an old stripping behaviour, not a regression.
