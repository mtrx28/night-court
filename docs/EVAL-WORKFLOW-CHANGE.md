# Fork workflow change needed for eval PRs (NOT pushed to the fork)

`.github/workflows/night-court-sonar.yml` on mtrx28/h3 currently has:

```yaml
on:
  push: { branches: [main] }
  pull_request: { branches: [main] }
```

Eval PRs target `night-court/eval-base-<shortF>`, so the workflow would not run and the gate would stay PENDING.
Change the pull_request trigger to any base branch (leave `push` on main only):

```yaml
on:
  push: { branches: [main] }
  pull_request: {}
```

Apply it on the fork's `main` after the qualifying run ends. The base branch must also contain the workflow file
for the PR run to use it: the PR workflow is read from the merge ref, so a base at F^ that predates the file would
need the file added to it. If the base lacks the workflow, add it on the base branch (a commit on top of F^) before the PR.
