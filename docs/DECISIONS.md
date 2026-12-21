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

## tools/ vs scripts/
`tools/` = live harnesses (pull-the-plug, smoke-*), analysed by Sonar but excluded from coverage (`sonar.coverage.exclusions`). `scripts/` holds unit-tested CLIs.

## Tirion model and mode flags (verified 2026-12-22)
Live call: `tirion --prompt "say hi" --format result-json --prompt-permission-mode fail-on-ask --timeout 60 --mode ask --build-base-model claude-haiku-4-5`.
- Exit 0, `outcome.status` completed; result JSON `configured_model` = `claude-haiku-4-5`, `effective_model` = `claude-haiku-4-5-20251001`, about $0.03.
- `--build-base-model <MODEL>` selects the model (overrides TIRION_BUILD_BASE_MODEL); `--mode ask|plan|build|orchestrate|freehand` sets the session mode.
- `runTirion` mode defaults by role: Prosecutor and Assessor use `ask` (read-only), Defense uses `build`; `req.mode` overrides.
- Headless runs write Tirion's own state under the user profile, so they fail inside the shell sandbox ("Access is denied"); run them unsandboxed.
