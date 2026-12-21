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
