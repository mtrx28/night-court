# Night Court v2: every merge stands trial overnight

Dec 20, 2026 · @Dennis

> **One line:** while the team sleeps, Night Court re-checks every change merged that day. It writes tests that try to prove each change broke something, and a bug counts only if there is an executable regression test as proof. Tirion writes the fix, SonarQube passes it, and a docket is waiting in the morning. You read only *proven* bugs and a few yes/no questions, never AI opinions.

## 0. What changed from v1, and why

Two agents reviewed v1. A judge agent simulated the Sonar, Future AGI and WeMakeDevs panel and scored it **68/100**: a finalist, but mid-pack. A research agent read the papers and the official rules. v2 fixes every major gap they found:

| Gap found in v1 | Fix in v2 |
| --- | --- |
| **The oracle problem:** a test failing on main only shows the LLM *expected* something different, not that the code is wrong | **Differential conviction:** the test must **pass on the parent commit and fail on the merge commit**, so the old behaviour is the oracle. Every other charge must cite where its expected behaviour comes from (an issue, a doc, a type, an existing test). With no source, the charge is thrown out |
| v1 auto-“fixed” behaviour that may have been intended | A behaviour change with no proof of intent becomes a **yes/no morning question**, never an automatic fix |
| SonarQube was only a gate at the end | **SonarQube steers the case:** new-code issues and uncovered new lines become *leads* for the Prosecutor. A proven lead upgrades the issue to “proven reachable”. SonarQube is still the gate on every fix |
| Meta already published this approach (JiTTests, FSE 2026) | We **cite it openly** and differ in five concrete ways (section 2). Some judges are Meta engineers |
| Risk of a staged demo (rule 9: staged demos mean disqualification) | The live shift runs **only on real commits**: our own repo’s merges plus an active open-source fork synced from upstream. Planted or replayed bugs live only in a clearly labelled evaluation mode |
| Maybe not enough work for 6 hours | Docket ordered by risk, determinism reruns, and a 7-day backfill when a night is thin |
| Too much scope for 3 days | Hard split between **core**, **stretch** and **cut** (section 9) |
| Weak pull-the-plug demo | Kill it **mid-Tirion-fix** and **right after the PR is created**, then show it resumes and there is still exactly one PR |
| Generated tests piling up unreviewed | Hardening tests go into **one batched opt-in PR**, gated by SonarQube, never straight to main |
| Humans could be flooded | A rule-based false-positive filter, then a third-model assessor, then **at most 3 “needs you” items per night** |

The judge agent projects **\~87/100** with these fixes. That makes it a contender for **Best use of both tools**, with a strong tie-break position, and it raises the odds for the Morning Report bonus.

## 1. The problem, in stakeholders’ own numbers

- AI now writes or heavily assists **\~65%** of committed code, but **76%** of developers can’t verify it as fast as it is generated, **94%** don’t fully trust it, and only **39%** always check it before committing. Code reviewers spend more time reviewing than writing (53%, against 18% before AI). *(Sonar State of Code, 2027 survey, Nov 2026)*
- AI test generators make things worse in a subtle way. In a 2026 study of 145 PRs in SciPy, Qiskit and pandas, **8–17% of LLM-written regression tests asserted the buggy behaviour** and so locked the bug in, while only 2.4–4.8% revealed a fault. *(Charoosaei, Richter & Papadakis, arXiv 2610.11835)*
- Sonar’s own background loop has two agents. **Remediation** fixes *known* SonarQube issues and **Hunter** hunts *security and logic-abuse* bugs. **Neither one produces executable proof of functional regressions in merged code.** Night Court fills that gap, inside Sonar’s own “verify” framing.

**The chore:** writing regression tests for yesterday’s merges and chasing the bugs they expose. Every team agrees it should happen. Almost none does it, because there is never time. That is exactly the kind of job you hand to a night shift.

## 2. How we differ from Meta’s JiTTests (say this on screen)

Meta’s “Just-in-Time Catching Tests” generates tests meant to *fail* on a new diff, using “dodgy diff” and “intent-aware” workflows, and cut human review load by about 70% with assessors. In H1 2026 Meta reported 74 serious privacy bugs caught at diff time. **We build on that published method and say so.** Night Court differs in five ways:

1. **Open source, for teams without Meta’s infrastructure.** It runs overnight after merge, so it never slows CI or blocks a developer.
2. **It catches *and* fixes.** Meta stops at the catch. Night Court’s Defense writes the fix through Tirion, and nothing reaches a PR until the SonarQube gate passes.
3. **Static and dynamic together.** SonarQube findings become leads, and executable tests become proof. Each makes the other more useful.
4. **A different model per role, enforced.** Prosecutor, Defense and Assessor run on different models, and the Judge has no LLM at all. Research shows LLMs favour their own outputs (Panickssery et al., NeurIPS 2024) and can’t reliably correct themselves without outside feedback (Huang et al., ICLR 2024).
5. **Precedents.** Each morning’s human rulings become memory and repo rules, so the court gets more precise every night.

**Pitch line:** *“Meta proved catching tests work at scale. Night Court brings them to everyone, adds the fix, and has SonarQube check it.”*

## 3. The crew (Omega roles and handoffs)

| # | Role | Runs as | What it does | Hands off to |
| --- | --- | --- | --- | --- |
| 1 | **Clerk** | Omega tool steps, deterministic | Syncs the fork from upstream, collects the day’s merged commits (ours and upstream), and pulls SonarQube new-code issues, uncovered new lines and hotspots through the Web API or MCP | Risk Ranker |
| 2 | **Risk Ranker** | Deterministic | Scores each commit with simple defect-prediction features (churn, files touched, change entropy, files with past bug fixes, new Sonar issues) and orders the docket. Budget is spent on the riskiest commits first. *Evidence: Kamei et al., TSE 2013: 20% of the review effort found 35% of bug-introducing changes* | Prosecutor |
| 3 | **Prosecutor** | Omega agent → headless **Tirion**, **model A** | For each commit, files up to *k* charges of three kinds (below). Each charge is a test plus a one-line claim plus an **oracle source** | Assessor |
| 4 | **Assessor** | Rules first, then Tirion with **model C** | Throws out bad tests: ones that mock the unit under test, depend on time or network, match exact error strings, reach into private internals, or have no oracle source. The model-C check then catches anything left that looks fake. *Modelled on Meta’s rule-based assessors* | Judge |
| 5 | **Judge** | **Deterministic, no LLM** | Runs the evidence tests (section 4) and gives a verdict | Defense or Reporter |
| 6 | **Defense** | **Tirion** in Build mode, **model B**, in its own git worktree | Fixes proven regressions only. Tirion’s guide → verify → solve loop and package checks run automatically. The Judge re-runs everything, *including the SonarQube quality gate* | Bailiff |
| 7 | **Bailiff** | Omega tool step | Opens a PR **on our fork only** (the remote is hard-coded, and any upstream target is refused). PR key = commit SHA + charge hash, written in a tool journal, so a restart never creates a duplicate. Approvals are **queued, never blocking** (the 6-hour rule) | Reporter |
| 8 | **Court Reporter** | Omega agent | Writes the morning docket and the precision ledger | Human (morning) |
| 9 | **Archivist** (“the crew dreams”) | Omega Memory, run in the morning after human rulings | Turns each ruling into a **precedent** (a behaviour signature stored in Omega Memory) and, for confirmed bug patterns, a line in the repo’s Tirion guideline file, so Tirion’s *guide* phase uses it next night | Next night’s Prosecutor |

### The three kinds of charge

- **Regression charge** (the main one): “This merge changed behaviour X.” The oracle is the **parent commit**, and the test has to pass there.
- **Sonar-lead charge:** “SonarQube flagged S2259 (possible null dereference) at L42. Here is an input that reaches it.” If a test proves it, the issue is **upgraded to proven reachable**. If not, it is reported as *acquitted, likely unreachable*, which tells the team something useful too.
- **Intent charge:** the Prosecutor infers the merge’s *stated* intent from the commit message, PR text, linked issue or docs, and checks the code against it. The oracle is that cited text. A behaviour change that the stated intent doesn’t explain becomes a **yes/no question**, never an automatic fix.

*(Stretch charge type: **Phantom Deps.** A new import or `package.json` entry that doesn’t exist on npm, or is a few days old with almost no downloads, gets charged automatically. About 20% of packages LLMs suggest are hallucinated (Spracklen et al., USENIX Security 2025). This complements Tirion’s own package checks.)*

## 4. Rules of evidence (why a real team can trust it)

A charge becomes a **conviction** only when the deterministic Judge confirms all of these:

1. **Differential:** the test passes 5 of 5 times on the parent commit and fails 5 of 5 on the merge commit (for regression charges).
2. **Determinism:** the result holds with shuffled test order and a different timezone and seed. Anything else is a *mistrial (flaky)*.
3. **Oracle cited:** the expected behaviour comes from the parent, an issue, docs, a type or an existing test. “The model thinks so” doesn’t count.
4. **Survives the Assessor:** passes the rule-based filter and the model-C check.
5. **Fix is proven:** after the Defense fix, the new test passes, the full suite passes, and the **SonarQube quality gate is green** on the branch.
6. *(Stretch)* **Evidence strength:** StrykerJS mutation testing limited to the changed lines shows the test really detects broken behaviour. *(Check that line-range mutation works in your Stryker version first.)*

**Verdicts:** ⚖️ *Convicted & fixed* (PR ready) · ❓ *Behaviour changed, intent unclear* (yes/no question) · 🔴 *Convicted, no gated fix* (needs you) · 🟢 *Acquitted* (its tests go into the opt-in hardening PR) · 🟡 *Mistrial* (flaky, over budget, or environment broke).

## 5. End-to-end: one real night

1. **11:30 PM:** an Omega schedule wakes the Clerk. It syncs the fork from upstream and finds 11 upstream commits plus 6 of the team’s own merges. SonarQube reports 9 new-code issues and 140 uncovered new lines.
2. **11:40 PM:** the Risk Ranker puts a 400-line change to the parser first and a docs typo last. Each case gets a USD budget from Omega’s shared budget.
3. **Midnight–5 AM:** the Prosecutor files 38 charges. The Assessor throws out 11, mostly tests that mocked the unit under test. The Judge dismisses 19 because they pass on the merge commit, and those become hardening tests. It marks 3 as mistrials. That leaves **5 proven**: 3 regression charges, 1 Sonar lead upgraded to proven reachable, and 1 behaviour change whose intent is unclear.
4. **The Defense** fixes 3 of the 4 fixable cases, each with the gate green. The fourth fix breaks another test, so it’s marked *needs you*.
5. **2:13 AM:** the laptop sleeps mid-fix. On restart, Omega resumes at case #7, step “Defense”. The journal shows PR #12 already exists, so it skips creating it. Nothing runs twice.
6. **8 AM:** the morning docket lists 3 PRs, each with a failing-then-passing test as proof, 1 yes/no question, 1 “needs you” item, and the cost per conviction.
7. **9 AM:** the developer answers the question with “intended”. The Archivist stores it as **precedent #4**. The next night, a similar charge is shown as *suppressed by precedent #4*.

*(Figures are illustrative. The real run produces the real ones, and we report them as they are.)*

## 6. The morning docket (aiming for the Morning Report prize)

The judges want the report to be clear, useful, honest about what went wrong, and fun. Draft format:

```
⚖️  NIGHT COURT — DOCKET FOR WED 23 DEC        Session: 23:30 → 06:12 (6h42m, untouched)

THE VERDICT IN ONE BREATH
  17 merges tried · 3 bugs proven & fixed · 1 question for you · 1 case needs you

⚖️ CONVICTED & FIXED (PRs waiting, all SonarQube-green)
  #12 parser.ts (commit a1b2c3, upstream)  empty input now throws; parent returned []
       proof: test fails on a1b2c3, passes on parent · Sonar: gate green

❓ ONE QUESTION (yes/no)
  b7e8f9: date formatting moved from local time to UTC. The PR doesn't say so. Intended?

🔴 NEEDS YOU (1, max 3)
  Fix for d4e5 breaks auth.spec.ts — too risky to touch alone. Repro test attached.

🟡 MISTRIALS (honesty section)
  3 charges were flaky (passed 3/5). I didn't convict anyone on a coin flip.

📊 PRECISION LEDGER
  38 filed → 11 thrown out by Assessor → 19 dismissed (pass on merge) → 3 mistrials → 5 proven
  Cost: $2.84 total · $0.57 per conviction · Sonar issues upgraded to proven: 1
  Precedents applied: 2 charges suppressed (precedent #4, #6)
```

The tone is a dry court clerk: fun, never noisy. It always shows the funnel, so the yield is visible and honest.

## 7. Scoring map (how each upgrade earns points)

| Criterion | What judges look for | Night Court v2’s answer | Judge agent: v1 → projected v2 |
| --- | --- | --- | --- |
| **Tirion + SonarQube (25)** | Tirion central to the build; Sonar issues found and fixed visibly; gate on real code | The whole repo is built in Tirion with the SonarQube MCP connected; build PRs where Tirion fixed a red gate are kept; a README table lists “Sonar issues fixed during build”. At night Tirion runs three roles on three models. SonarQube leads drive charges, and the gate decides every fix | 16 → 21 |
| **Omega (25)** | Clear roles with handoffs; checkpoints, nothing repeated after restart; long readable log | 9 roles with typed handoffs; a checkpoint after every step; idempotent side effects through a tool journal (exactly what Omega’s launch post warns about); shared USD budgets; Omega Memory precedents; Studio graph shown in the README | 19 → 22 |
| **Working together (20, tie-break)** | Best = every code change goes through Tirion, and nothing merges until SonarQube passes | Best tier met, plus **Sonar data steers the agents** and proven charges upgrade Sonar issues. The loop runs both ways | 15 → 19 |
| **Real team leaves it running (20)** | Real chore, trustworthy work | Differential proof; cited oracles; fork-only PRs; never touches main; a cap on human items; cost per conviction; precision ledger | 12 → 17 |
| **Demo (10)** | 3 minutes or less | The courtroom story, a visible red → green test, the SonarQube gate, a choreographed pull-the-plug | 6 → 8 |
| **Total** |  |  | **68 → \~87** |

## 8. Rules compliance

The official rules page has **9 numbered rules. There is no rule #10.** Below are rules 2, 3, 6 and 9 as you asked, plus the other rules that affect this idea.

| Rule | What it requires (paraphrased) | How v2 complies |
| --- | --- | --- |
| **#2** | Code, agents and the SonarQube project must all be created during the hackathon (planning beforehand is fine) | A new repo, Omega workflow and SonarQube Cloud project, all created after Dec 17. No earlier prototype code copied in. The open-source fork is the *subject* we work on, kept as a separate repo |
| **#3** | Built with Tirion, agents run on Omega | All project code is written in Tirion, and the commit history shows it. Every night-time code change goes through headless `tirion --prompt --format result-json --prompt-permission-mode fail-on-ask --timeout`. The orchestration is all Omega. **Every other AI tool used (Claude, ChatGPT and so on) is listed in the README**, as the FAQ requires |
| **#6** | Agents run unattended for 6+ hours (the FAQ says in a row), with a log | Tirion’s `fail-on-ask` means it can never stop to ask. Approvals are queued and collected only after the run. Aim for 7–8 hours for margin. The raw `runs/` log is committed unedited |
| **#9** | Faked logs, staged demos or recycled projects mean disqualification | The live shift runs **only on real commits** (ours plus upstream). No planted bugs in the live run. The retro-trial is labelled *evaluation mode*, kept separate, and disclosed. The pull-the-plug test can be repeated with one command and works with a cheap or local model, because judges may try it themselves |
| #4 | Public repo, open-source licence, README, no secrets | Apache-2.0 licence, `.env.example`, keys kept in secrets |
| #5 | Main must pass the event’s quality gate, which can’t be weakened | Set up CI-based SonarQube analysis **with coverage upload (lcov) on day 1**, because automatic analysis doesn’t import coverage. Write real tests for Night Court itself |
| #7 | Demo video of 3 minutes or less showing Tirion, the agents running and the pull-the-plug test | Covered by the demo script in section 11 |
| #8 | No employer code, data or secrets | Use only our own repo and a properly licensed open-source fork |

**Good-citizen rule we add ourselves:** Night Court never opens issues or PRs on real maintainers’ repos. Spamming upstream overnight would turn judges against us.

## 9. Scope: core, stretch, cut

- **Core (must be in the 6-hour run):** Clerk with upstream sync, Risk Ranker, Prosecutor (regression and Sonar-lead charges), rule-based Assessor, deterministic Judge with differential and determinism checks, Defense with the SonarQube gate, idempotent Bailiff, Reporter with the precision ledger.
- **Stretch (only after a clean 6-hour log exists):** intent charges with yes/no questions; model-C assessor; precedent memory with a night-2 comparison; a 5–8 bug retro-trial; Phantom Deps.
- **Cut:** full BugsJS (old Node versions, days of setup), Stryker on the whole repo, multi-agent debate.

**Target repo choice:** an active JS/TS open-source project with an open-source licence, a test suite that runs in under 2 minutes, and 5+ commits a day. Fork it, and let the Clerk sync it every night. Night Court also runs on its own repo (dogfooding). **Retro-trial (stretch):** pick 5–8 real past bug fixes from the same fork, check out the commit that introduced each bug, give the Prosecutor only that diff (never the fix or the issue text), and report the catch rate and false-charge rate honestly.

## 10. Three-day plan (team of up to 4)

**Roles:**

- **A (Omega):** workflow, checkpoints, journal, budgets, memory.
- **B (Tirion):** Prosecutor and Defense prompts, headless runs, model routing.
- **C (Sonar and evidence):** SonarQube API and MCP, CI coverage, Judge, Assessor rules.
- **D (story):** Reporter, README, retro-trial, video, posts.

Solo or smaller teams: do the core list in order.

| When (IST) | Milestone |
| --- | --- |
| **Sun Dec 20, night** | Everyone registered, Omega starred. Repo created, Tirion connected to SonarQube Cloud (`/config vortex` and MCP), CI with coverage upload, gate green on a first real module. Target fork chosen; tests run in Docker |
| **Mon Dec 21, by 6 PM** | Core loop works end to end on 2 commits. Pull-the-plug tested 3 times at random points (mid-Defense, right after PR creation). A 1-hour dry run with `fail-on-ask` checks for any stray prompts |
| **Mon Dec 21, \~10 PM → Tue 6 AM** | **First qualifying run (7–8 hours). Don’t touch it.** Commit the raw log |
| **Tue Dec 22** | Answer the morning questions. Precedent memory, intent charges, model-C assessor, retro-trial. README with architecture diagram, the JiTTest comparison, the “Sonar issues fixed during build” table, and limitations |
| **Tue Dec 22, night** | **Second run.** Shows night-2 precision with precedents applied, and is a backup log if run 1 had problems |
| **Wed Dec 23** | Record the video, post on X and LinkedIn tagging Sonar, Future AGI and WeMakeDevs, fill in the feedback form. **Submit by 6 PM IST**, not 11:59 |

## 11. Three-minute demo script

1. **0:00–0:20 Hook:** “76% of developers can’t verify AI code as fast as it’s written. So tonight, every merge stands trial.” Show the courtroom title card and the docket filling up.
2. **0:20–1:15 One case, start to finish:** a real upstream commit. The Prosecutor’s test is red on the merge and green on the parent. The Assessor accepts it. Tirion’s Defense writes the fix, the SonarQube gate turns green, and the PR opens on the fork.
3. **1:15–1:45 Pull the plug:** `kill -9` during Tirion’s fix, then restart. The log shows “resumed at case 7, step Defense”. Kill again right after the PR is created: the journal says “PR #12 exists, skipped”, and `gh pr list` shows exactly one PR.
4. **1:45–2:20 Morning:** the docket, the precision funnel, cost per conviction, and the honest mistrials section.
5. **2:20–2:45 It learns:** a human answers “intended”; the next night the same kind of charge is *suppressed by precedent #4*.
6. **2:45–3:00 Close:** architecture slide (Omega runs the crew, Tirion writes the code, SonarQube decides) and the line “Meta proved it at scale; Night Court brings it to everyone.”

## 12. Risks and what we do about them

| Risk | What we do |
| --- | --- |
| Two beta tools break during the run | Smallest core first; a 1-hour dry run; a second run on Dec 22 as backup |
| Prosecutor finds nothing on a quiet night | A 7-day backfill queue; Sonar-lead charges always produce work; acquittals are still useful output |
| Model cost blows up | Omega shared USD budget per night and per case; a cheaper model for the Prosecutor; at most *k* charges per commit |
| A judge asks “isn’t this just Meta’s JiTTest?” | We say it first and cite it: open source, after merge, adds a gated fix, Sonar leads, precedents |
| Gate fails on our own repo | CI coverage from day 1; write tests for the Judge and Assessor (they are deterministic, so easy to test) |

## 13. Key sources

- Rules: https://www.wemakedevs.org/hackathons/nightshift/rules · Overview and judging: https://www.wemakedevs.org/hackathons/nightshift
- Meta, *Just-in-Time Catching Test Generation at Meta* (FSE Companion 2026): https://arxiv.org/abs/2601.22832 · *Harden and Catch* (FSE 2025): https://arxiv.org/abs/2504.16472 · Meta engineering blog, Oct 2026: https://engineering.fb.com/2026/10/29/security/catching-bugs-before-they-land-jittestings-human-on-the-loop-approach-at-full-scale/
- LLM regression tests that lock bugs in (2026): https://arxiv.org/abs/2610.11835 · LLM oracles capture actual, not expected, behaviour: https://arxiv.org/abs/2410.21136
- LLM evaluators favour their own outputs (NeurIPS 2024): https://arxiv.org/abs/2404.13076
- TestGen-LLM (FSE 2024): https://arxiv.org/abs/2402.09171 · Mutation-guided ACH (2025): https://arxiv.org/abs/2501.12862
- Just-in-time defect prediction (Kamei et al., TSE 2013): https://sail.cs.queensu.ca/data/pdfs/TSE\_ALarge-ScaleEmpiricalStudyOfJust-in-TimeQualityAssurance.pdf
- Package hallucinations (USENIX Security 2025): https://www.usenix.org/conference/usenixsecurity25/presentation/spracklen
- Sonar 2027 developer survey: https://www.sonarsource.com/company/press-releases/sonar-releases-2027-developer-survey-report/ · Sonar’s three loops (Hunter, Remediation): https://dev.to/sonar/introducing-sonar-239h
