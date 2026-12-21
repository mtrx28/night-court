# Night Court: solo implementation plan

Dec 21, 2026 · @Dennis

> **The situation:** one person. It’s Mon Dec 21, about 12:00 IST. Submissions close Wed Dec 23, 23:59 IST. That leaves about **10 hours of building before tonight’s run**, one more day, and a final morning. The plan only works if you **build the risky, required parts first** (Omega durability and the SonarQube gate) and **save the clever parts for Tuesday**.

## 1. Strategy in four lines

1. **Tonight’s run (Mon → Tue) is the safety net:** the smallest real Night Court that runs 6+ hours unattended and survives `kill -9`. It is a valid entry on its own.
2. **Tuesday’s run (Tue → Wed) is the showcase:** add Sonar-lead charges, yes/no intent questions and precedent memory. This run’s log and docket go in the demo video.
3. **Wednesday is for the story only:** video, README, posts, submit by 18:00. No new features.
4. **Let Tirion work in parallel.** Use its Orchestrate mode or subagents for unit tests and boilerplate while you review the core logic. You’re one person, but Tirion doesn’t have to be.

## 2. Scope: what goes into each run

| Module | Run 1 (tonight) | Run 2 (Tue) | Cut |
| --- | --- | --- | --- |
| Omega workflow: checkpoint after every step, shared budget, schedule | ✅ | ✅ |  |
| Tool journal (no repeated side effects after a restart) | ✅ | ✅ |  |
| Clerk: sync fork from upstream, the day’s commits plus a 7-day backfill | ✅ | ✅ |  |
| Risk Ranker | simple: churn and files touched | + new Sonar issues per file |  |
| Prosecutor: **regression charges** (the parent commit is the oracle) | ✅ | ✅ |  |
| Prosecutor: **Sonar-lead charges** |  | ✅ |  |
| Prosecutor: **intent charges**, which become yes/no questions |  | ✅ |  |
| Assessor: rule-based filter | ✅ (3–4 core rules) | all rules |  |
| Assessor: model-C check |  | if time |  |
| Judge: parent vs merge, 5× each | ✅ | + shuffled order and TZ variants |  |
| Defense: Tirion fix in a worktree, then the SonarQube gate | ✅ | ✅ |  |
| Bailiff: draft PR on the fork only, marked ready once the gate is OK | ✅ | ✅ |  |
| Court Reporter: docket and precision funnel | v1 | polished, with cost per conviction |  |
| Archivist: precedent memory and Tirion guideline export |  | ✅ |  |
| Retro-trial (5 real past bugs, evaluation mode) |  | if time |  |
| Phantom Deps, Stryker mutation testing, multi-agent debate |  |  | ❌ |

## 3. Today’s timeline (Mon Dec 21, IST)

| Time | Block | Done when |
| --- | --- | --- |
| **12:00–13:00** | **Setup and three checks** | (1) The repo is public with a LICENSE. Tirion uses Claude as its model and is connected to SonarQube Cloud. CI uploads coverage. (2) The **target repo** is forked: active, open-source licensed, tests under 2 minutes, 5+ commits a day, and its tests run locally. (3) `tirion --prompt "say hi" --format result-json --prompt-permission-mode fail-on-ask --timeout 60` works. (4) **A gate verdict on a fork PR is possible**: open a throwaway PR on the fork and confirm SonarQube Cloud analyses it and that you can read `qualitygates/project_status?pullRequest=N` from the API. Fallback: a GitHub Action on the fork |
| **13:00–15:00** | **Omega durability (the most unknown part, so it goes first)** | Read Omega’s types and cookbook recipes 39, 41 and 52. A spike shows a 3-step workflow resuming after `kill -9`. Then the real skeleton: crew steps on stubs, a checkpoint after every step, the journal, the JSON-lines logger, `scripts/pull-the-plug.sh` |
| **15:00–17:30** | **Evidence engine** | Sandbox: git worktrees plus a test runner (`runTest(sha, testFile, n)`). The **Judge** as a pure verdict function with unit tests. The Tirion wrapper (model per role, cost, session ID). The **Prosecutor** writing regression charges for one real commit |
| **17:30–19:30** | **Fix and ship** | **Defense** fixes in a worktree. Push the branch, open a **draft PR** on the fork through the idempotent **Bailiff**, poll the gate, and mark the PR ready only when it is OK. The **Clerk** with backfill, a simple **Ranker**, **Reporter v1** |
| **19:30–21:00** | **Wire it up and prove it** | Switch stubs to real modules. End to end on 2 real commits. Kill mid-Defense and right after PR creation: it resumes, and there is still exactly 1 PR. Unit tests for the pure logic keep our own SonarQube gate green |
| **21:00–22:00** | **Dry run** | A 45-minute run with `fail-on-ask`. Fix any stray prompts, slow tests or budget problems. Set `NC_NIGHT_BUDGET_USD` and the charge cap per commit |
| **22:00–22:30** | **Launch run 1** | Turn off sleep on the machine. Start the run and go to sleep. **Don’t touch it until 06:00 or later** |

**If you’re behind schedule:** cut in this order: Ranker (use commit order instead), Reporter polish, backfill. **Never cut** checkpoints, the journal, the Judge’s comparison check or the SonarQube gate.

## 4. Tuesday and Wednesday

**Tue Dec 22**

- **Morning:** commit run 1’s `runs/` folder unedited. Read the docket and answer its questions, which become the first precedents. Screen-record a pull-the-plug demo while it’s fresh.
- **10:00–14:00:** Sonar-lead charges (pull new-code issues and uncovered lines through the Web API or MCP; a proven lead upgrades the issue), intent charges with yes/no questions, and the rest of the Assessor rules.
- **14:00–17:00:** Archivist: precedents in Omega Memory, keyed by a behaviour signature, plus a Tirion guideline export. Shuffled-order and TZ variants in the Judge. Reporter polish with cost per conviction.
- **17:00–20:00:** README: problem, architecture diagram, how to run, the comparison with Meta’s JiTTest, a “Sonar issues fixed during build” table, “Other AI tools used”, and limitations. If time allows, run the retro-trial on 5 real past bugs.
- **21:00:** a 30-minute dry run, then **launch run 2 at about 22:00**.

**Wed Dec 23**

- **Morning:** commit run 2. Capture the night-2 numbers (charges suppressed by precedent, the funnel).
- **10:00–15:00:** record and edit the video using the demo script in the v2 idea doc (3 minutes or less, showing Tirion, the agents running and the pull-the-plug test).
- **15:00–18:00:** final README check, rules checklist, posts on X and LinkedIn (tag Sonar, Future AGI and WeMakeDevs), feedback form. **Submit by 18:00.**

## 5. Tirion sessions, one per block

Start each block in a fresh Tirion session in **Plan mode**, with `AGENTS.md`, `docs/IDEA.md`, `docs/PLAN.md` and `docs/CONTRACTS.md` attached. The first prompt is in the chat. For the rest, start with “Read AGENTS.md and docs/PLAN.md”, then:

1. **Setup + Omega durability** (the starting prompt in chat).
2. **Evidence engine:** “Build src/sandbox (worktrees + runTest), src/judge (pure verdict function + differential runner) and src/tirion (headless wrapper) per CONTRACTS.md, then src/prosecutor for regression charges only. Unit-test every pure function. Demo it on one real commit from the target fork.”
3. **Fix and ship:** “Build src/defense (Tirion fix in a worktree, then suite + new test + SonarQube gate), src/bailiff (draft PR on the fork only, idempotent via the journal, ready only when the gate is OK), src/clerk (sync upstream + 7-day backfill), src/ranker (simple) and src/reporter v1.”
4. **Wire + prove:** “Switch NC\_STUBS off, run end to end on 2 real commits, add the kill tests to scripts/pull-the-plug.sh, and raise unit-test coverage so our gate stays green.”
5. **Tuesday features:** Sonar leads → intent questions → Archivist precedents → Reporter polish, one session each.

## 6. Ways a solo build goes wrong, and what to do

| Risk | What to do |
| --- | --- |
| Stuck on the Omega API | Spike first and read the types and cookbook. Ask in the Omega help channel on the WeMakeDevs Discord, or open an issue on the Omega repo, early rather than late |
| Can’t get a SonarQube gate verdict on fork PRs | Decide in the first hour. Fallback: a GitHub Action on the fork that runs the SonarQube scan, then poll the API |
| The target repo’s tests are slow or flaky | Pick a different repo in the first hour. Run only the new test 5× and the full suite once |
| Run 1 crashes overnight | It resumes by design. If the 6 hours in a row are broken, run 2 becomes the qualifying run. That’s why there are two |
| Burnout | Sleep during both runs. The runs are also your rest |

## 7. Files

- `AGENTS.md` (updated for solo; repo root): the rules Tirion follows in every session.
- `docs/CONTRACTS.md`: types and module interfaces, still useful as boundaries between modules even when one person owns them all.
- `docs/IDEA.md`: the Night Court v2 doc exported as Markdown.
- `docs/PLAN.md`: this doc exported as Markdown.
