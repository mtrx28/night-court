# RUNBOOK: the qualifying run

All commands are PowerShell, run from your own terminal in `C:\programming\night-court-project`.
`.env` is loaded by the program itself; do not paste its contents anywhere.

## 0. Before you start
- Turn off sleep and hibernate (Settings > System > Power), plug in the charger.
- Make sure all commits are pushed and `git status --short` shows nothing unexpected.
- Close other Tirion sessions so the run has the account to itself.

## 1. Start (fresh nightId)
```powershell
cd C:\programming\night-court-project
$env:PATH = "C:\Users\Davis\AppData\Local\Author Software\nvm\installs\v22.18.0;" + $env:PATH
$env:NC_STUBS = "0"
$env:NC_NIGHT_ID = (Get-Date -Format "yyyy-MM-dd")      # fresh id: runs/<nightId>/ must not exist yet
$env:NC_SHIFT_HOURS = "7"                               # at least 6 h unattended; 7 gives margin
$env:NC_BACKLOG_DAYS = "21"
$env:NC_QUIET_SLEEP_MS = "1800000"                      # 30 min between upstream syncs when the queue is empty
Remove-Item Env:NC_EVAL_SHAS -ErrorAction SilentlyContinue   # eval replay must be off
if (Test-Path "runs\$env:NC_NIGHT_ID") { throw "runs\$env:NC_NIGHT_ID already exists: pick another NC_NIGHT_ID or use the resume command" }
node src/orchestrator/night.ts
```
`NC_MODEL_*`, `NC_NIGHT_BUDGET_USD`, `NC_MAX_CHARGES_PER_COMMIT`, the Sonar token and the fork remote come from `.env`.
A missing required variable stops the start with a message that lists what is missing.

## 2. Check it is alive (without touching it)
Use a second terminal. Read only.
```powershell
$n = (Get-ChildItem runs | Sort-Object LastWriteTime | Select-Object -Last 1).Name
Get-Content "runs\$n\shift.log" -Tail 15 -Wait          # live tail; Ctrl+C stops the tail, not the run
(Get-Content "runs\$n\shift.log" -Tail 1)               # last line should be recent
node -e "const s=JSON.parse(require('fs').readFileSync('runs/$n/state.json','utf8'));console.log(Object.keys(s.done).length+' steps done, spent $'+s.spentUsd.toFixed(2)+', resumes '+s.resumes.length)"
```
Quiet stretches are normal: when the queue is empty it sleeps 30 min and logs `quiet cycle: no new commits`.

## 3. If the machine restarts or the process dies
Run the same night again with the SAME `NC_NIGHT_ID`. It resumes from `state.json`, the Omega checkpoint and the tool journal, and never repeats a finished side effect.
```powershell
cd C:\programming\night-court-project
$env:PATH = "C:\Users\Davis\AppData\Local\Author Software\nvm\installs\v22.18.0;" + $env:PATH
$env:NC_STUBS = "0"
$env:NC_NIGHT_ID = "<the id you started with>"
$env:NC_SHIFT_HOURS = "7"; $env:NC_BACKLOG_DAYS = "21"; $env:NC_QUIET_SLEEP_MS = "1800000"
node src/orchestrator/night.ts
```
The log then shows `resumed at case N, step X`. The shift clock counts from the original start time stored in state, so the shift does not restart.
Do not delete anything under `runs\`, `.pullplug\` is unrelated.

## 4. When it finishes
The last log line is `night finished`; `runs\<nightId>\docket.md` and `summary.json` exist.

## 5. What to commit
```powershell
git status --short                       # expect only runs/<nightId>/ (and nothing from .env)
git add runs/<nightId>
git commit -m "chore(runs): night <nightId> (unedited)"
git push origin main
```
- Commit `runs/<nightId>/` exactly as written. Never edit files in it (AGENTS.md rule 4).
- Never `git add .env`. Do not commit `.e2e/`, `.pullplug/`, `workspace/`.
- Eval replays live in `eval/runs/` and are labelled EVAL MODE; they never go into `runs/`.
- Morning: answer the docket's questions, then review any PRs on mtrx28/h3.
