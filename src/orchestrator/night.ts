// Night Court shift: Omega workflow over deterministic steps, durable via checkpoints plus a state file.
// WORK steps are re-runnable (no journal). EFFECT steps (bailiff, docket) go through runEffect.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AgentWorkflowRunner,
  FileOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
} from "@future-agi/omega-core";
import type { JsonValue } from "@future-agi/omega-core";
import { backlogSince, DEFAULT_BACKLOG_DAYS } from "../clerk/clerk.ts";
import type { AssessorResult, CommitRef, FixResult, Judgement, PrRecord } from "../contracts/types.ts";
import { writeDocketFiles } from "../reporter/reporter.ts";
import { createWiring } from "../wiring.ts";
import type { Wiring } from "../wiring.ts";
import { runEffect } from "./effects.ts";
import type { EffectHow } from "./effects.ts";
import { createLogger } from "./logger.ts";
import {
  SETUP_STEPS,
  budgetExhausted,
  buildSummary,
  describeResume,
  emptyCaseResult,
  freezeDocket,
  newState,
  parseStepId,
  REPORTER_STEP,
  resumePosition,
  stepList,
  CASE_STAGES,
  caseStepId,
} from "./plan.ts";
import type { CaseResult, NightState } from "./plan.ts";

export interface NightOptions {
  /** Test hook: replaces the real wait in quiet cycles. */
  sleep?: (ms: number) => Promise<void>;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  wiring?: Wiring;
}

const EFFECT_STAGES = new Set(["bailiff", "reporter"]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

function readJson<T>(file: string): T | undefined {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : undefined;
}

export async function runNight(opts: NightOptions = {}): Promise<NightState> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? (() => new Date());

  const nightId = env["NC_NIGHT_ID"] ?? now().toISOString().slice(0, 10);
  const runsDir = env["NC_RUNS_DIR"] ?? "runs";
  // Replayed historical commits must never land in runs/ (AGENTS.md rule 4).
  const evalMode = Boolean(env["NC_EVAL_SHAS"]?.trim());
  if (evalMode && resolve(runsDir) === resolve("runs")) {
    throw new Error("NC_EVAL_SHAS is set: set NC_RUNS_DIR to eval/runs (never runs/)");
  }
  const dir = join(runsDir, nightId);
  const stateFile = join(dir, "state.json");
  const stepDelayMs = Number(env["NC_STEP_DELAY_MS"] ?? 0);
  const budgetUsd = Number(env["NC_NIGHT_BUDGET_USD"] ?? 5);
  const maxCharges = Number(env["NC_MAX_CHARGES_PER_COMMIT"] ?? 4);
  const backlogDays = Number(env["NC_BACKLOG_DAYS"] ?? DEFAULT_BACKLOG_DAYS);
  // Stub runs are single-pass; real runs stay on shift for NC_SHIFT_HOURS (default 7).
  const shiftMs = Number(env["NC_SHIFT_HOURS"] ?? (env["NC_STUBS"] === "1" ? 0 : 7)) * 3600_000;
  const quietSleepMs = Number(env["NC_QUIET_SLEEP_MS"] ?? 30 * 60_000);
  const models = {
    prosecutor: env["NC_MODEL_PROSECUTOR"] || "stub-model-a",
    defense: env["NC_MODEL_DEFENSE"] || "stub-model-b",
  };

  mkdirSync(dir, { recursive: true });
  const logger = createLogger({ nightId, runsDir, now });
  const store = new FileOmegaDurableTaskJournalStore(join(dir, "journal", "journal.json"));
  const effectOpts = {
    store,
    taskId: `night-${nightId}`,
    onNote: (how: EffectHow, key: string) =>
      logger.log("info", "effects", key, `effect ${how}`, { data: { key, how } }),
  };

  const { engine, platform } =
    opts.wiring ??
    createWiring(env, {
      effects: effectOpts,
      log: (role) => (level, msg, data) => void logger.log(level, role, role, msg, data === undefined ? {} : { data }),
    });

  let state = readJson<NightState>(stateFile);
  const persist = () => writeAtomic(stateFile, JSON.stringify(state));
  const isoNow = () => now().toISOString();

  if (!state) {
    state = newState(nightId, isoNow(), budgetUsd);
    persist();
    logger.log("info", "orchestrator", "start", "night started", { data: { nightId, budgetUsd } });
  } else if (state.finished) {
    logger.log("info", "orchestrator", "start", "night already finished", { data: { nightId } });
    return state;
  } else {
    const pos = resumePosition(stepList(state.cases?.length), state.done);
    if (pos) {
      const caseId = pos.caseNumber === undefined ? "-" : (state.cases?.[pos.caseNumber - 1]?.caseId ?? "-");
      state.resumes.push({ at: isoNow(), caseId, step: pos.stepId });
      persist();
      logger.log("info", "orchestrator", pos.stepId, describeResume(pos), {
        caseId: caseId === "-" ? undefined : caseId,
        data: { resumes: state.resumes.length },
      });
    }
  }
  const st: NightState = state;

  const crashAfterApply = (stepId: string) => {
    if (env["NC_CRASH_AFTER_APPLY"] === stepId) process.kill(process.pid, "SIGKILL");
  };

  // ---- step handlers: mutate `st` in memory; persisted by executeStep after they return ----
  const resultFor = (caseId: string): CaseResult => (st.results[caseId] ??= emptyCaseResult());

  async function clerk(): Promise<void> {
    const until = env["NC_UNTIL"] ?? isoNow();
    const since = env["NC_SINCE"] ?? backlogSince(now(), backlogDays);
    const commits = await platform.collectCommits(since);
    st.frozen = freezeDocket(commits, since, until);
    logger.log("info", "clerk", "clerk", "docket frozen", {
      data: { since, until, shas: st.frozen.commits.map((c) => c.sha) },
    });
  }

  async function ranker(): Promise<void> {
    if (!st.frozen) throw new Error("ranker ran before the clerk froze the docket");
    const leads = await engine.getSonarLeads(env["SONAR_PROJECT_TARGET"] ?? "stub", st.frozen.since);
    st.cases = platform.rankCases(st.frozen.commits, leads, st.budgetUsd);
    for (const c of st.cases) st.results[c.caseId] = emptyCaseResult();
    logger.log("info", "ranker", "ranker", "cases ranked", { data: { cases: st.cases.map((c) => c.caseId) } });
  }

  async function caseStage(stepId: string, caseNumber: number, stage: string): Promise<void> {
    const c = st.cases?.[caseNumber - 1];
    if (!c) throw new Error(`no case ${caseNumber} for step ${stepId}`);
    const r = resultFor(c.caseId);
    const ids = { caseId: c.caseId };
    switch (stage) {
      case "prosecutor": {
        delete r.prosecutionFailure;
        delete r.caseError;
        try {
          r.charges = await engine.prosecute(c, {
            maxCharges,
            model: models.prosecutor,
            budgetUsd: c.budgetUsd,
            onFailure: (f) => {
              r.prosecutionFailure = f;
            },
          });
        } catch (err) {
          r.charges = [];
          r.caseError = errText(err);
          logger.log("error", stage, stepId, `prosecutor crashed: ${r.caseError}`, ids);
        }
        if (r.prosecutionFailure) {
          logger.log("error", stage, stepId, `prosecution failed: ${r.prosecutionFailure}`, ids);
        }
        st.spentUsd += r.charges.reduce((sum, ch) => sum + ch.costUsd, 0);
        logger.log("info", stage, stepId, "charges filed", { ...ids, data: { n: r.charges.length } });
        return;
      }
      case "assessor": {
        r.assessments = [];
        for (const ch of r.charges) {
          let a: AssessorResult;
          try {
            a = await engine.assess(ch, c);
          } catch (err) {
            a = { chargeId: ch.chargeId, accepted: false, reasons: [`${ASSESSOR_ERROR}: ${errText(err)}`], costUsd: 0 };
            logger.log("error", stage, stepId, `assessor crashed: ${errText(err)}`, { ...ids, chargeId: ch.chargeId });
          }
          r.assessments.push(a);
          st.spentUsd += a.costUsd;
          logger.log("info", stage, stepId, a.accepted ? "accepted" : "rejected", { ...ids, chargeId: ch.chargeId });
        }
        return;
      }
      case "judge": {
        r.judgements = [];
        for (const ch of r.charges) {
          const assessed = r.assessments.find((a) => a.chargeId === ch.chargeId);
          if (!assessed?.accepted) {
            const crash = assessed?.reasons.find((x) => x.startsWith(ASSESSOR_ERROR));
            if (crash) r.judgements.push(errorMistrial(ch.chargeId, crash));
            continue;
          }
          let j: Judgement;
          try {
            j = budgetExhausted(st.spentUsd, st.budgetUsd) ? budgetMistrial(ch.chargeId) : await engine.judge(ch, c);
          } catch (err) {
            j = errorMistrial(ch.chargeId, `judge crashed: ${errText(err)}`);
            logger.log("error", stage, stepId, j.notes[0]!, { ...ids, chargeId: ch.chargeId });
          }
          r.judgements.push(j);
          if (j.revisedCharge) r.charges[r.charges.indexOf(ch)] = j.revisedCharge;
          st.spentUsd += j.costUsd ?? 0;
          logger.log("info", stage, stepId, `verdict ${j.verdict}`, { ...ids, chargeId: ch.chargeId });
        }
        return;
      }
      case "defense": {
        r.fixes = [];
        for (const ch of r.charges) {
          const j = r.judgements.find((x) => x.chargeId === ch.chargeId);
          if (j?.verdict !== "convicted") continue;
          if (budgetExhausted(st.spentUsd, st.budgetUsd)) {
            r.judgements[r.judgements.indexOf(j)] = budgetMistrial(ch.chargeId);
            logger.log("warn", stage, stepId, "budget exhausted: verdict mistrial-budget", { ...ids, chargeId: ch.chargeId });
            continue;
          }
          let fix: FixResult;
          try {
            fix = await engine.defend(ch, c, j, { model: models.defense, budgetUsd: c.budgetUsd });
          } catch (err) {
            r.judgements[r.judgements.indexOf(j)] = errorMistrial(ch.chargeId, `defense crashed: ${errText(err)}`);
            logger.log("error", stage, stepId, `defense crashed: ${errText(err)}`, { ...ids, chargeId: ch.chargeId });
            continue;
          }
          r.fixes.push(fix);
          st.spentUsd += fix.costUsd;
          logger.log("info", stage, stepId, `fix ${fix.status}`, { ...ids, chargeId: ch.chargeId });
        }
        return;
      }
      case "bailiff": {
        r.prs = [];
        for (const fix of r.fixes) {
          // The real Defense returns gate PENDING; the Bailiff polls the gate and reports it back.
          if (fix.status !== "fixed" || (fix.gate !== "OK" && fix.gate !== "PENDING")) continue;
          const ch = r.charges.find((x) => x.chargeId === fix.chargeId);
          if (!ch) continue;
          const judgement = r.judgements.find((x) => x.chargeId === fix.chargeId);
          const key = `bailiff:${c.caseId}:${ch.chargeId}`;
          // Stub stand-in for "look for an existing PR on branch night-court/<chargeId>".
          const prFile = join(dir, "prs", `${fix.branch.replaceAll("/", "_")}.json`);
          let out: Awaited<ReturnType<typeof runEffect<JsonValue>>>;
          try {
            out = await runEffect<JsonValue>(
              key,
              async () => {
                await sleep(stepDelayMs);
                const pr = await platform.openPr(fix, ch, c, judgement);
                writeAtomic(prFile, JSON.stringify(pr));
                crashAfterApply(stepId);
                return pr as unknown as JsonValue;
              },
              async () => readJson<JsonValue>(prFile),
              effectOpts,
            );
          } catch (err) {
            const msg = `bailiff crashed: ${errText(err)}`;
            const ji = r.judgements.findIndex((x) => x.chargeId === ch.chargeId);
            if (ji >= 0) r.judgements[ji] = errorMistrial(ch.chargeId, msg);
            fix.status = "no-gated-fix";
            fix.note = msg;
            logger.log("error", stage, stepId, msg, { ...ids, chargeId: ch.chargeId });
            continue;
          }
          const pr = out.result as unknown as PrRecord;
          r.prs.push(pr);
          if (pr.gate) {
            fix.gate = pr.gate;
            if (pr.gate !== "OK") {
              fix.status = "no-gated-fix";
              fix.note = `SonarQube gate ${pr.gate} on PR #${pr.number}; left as draft`;
            }
          }
          logger.log("info", stage, stepId, `pr ${out.how}`, { ...ids, chargeId: ch.chargeId, data: { key } });
        }
        return;
      }
      default:
        throw new Error(`unknown stage ${stage}`);
    }
  }

  async function reporter(stepId: string): Promise<void> {
    const summary = { ...buildSummary(st, isoNow()), ...(evalMode ? { evalMode: true } : {}) };
    const docketFile = join(dir, "docket.md");
    const out = await runEffect<string>(
      `docket:${nightId}`,
      async () => {
        await sleep(stepDelayMs);
        await platform.writeDocket(summary);
        writeDocketFiles(summary, dir);
        crashAfterApply(stepId);
        return docketFile;
      },
      async () => (existsSync(docketFile) ? docketFile : undefined),
      effectOpts,
    );
    st.docketPath = out.result;
    st.finished = true;
    logger.log("info", "reporter", stepId, `docket ${out.how}`, { data: { path: out.result } });
  }

  async function executeStep(stepId: string): Promise<void> {
    if (st.done[stepId]) {
      logger.log("debug", "orchestrator", stepId, "step skipped (already done)");
      return;
    }
    const { caseNumber, stage } = parseStepId(stepId);
    const ids = caseNumber === undefined ? {} : { caseId: st.cases?.[caseNumber - 1]?.caseId };
    logger.log("info", stage, stepId, "step started", ids);
    // WORK steps are re-runnable: nothing was persisted for this step yet, so a crash loses only
    // in-memory work. (Once the Defense edits a real worktree, reset it here.)
    if (!EFFECT_STAGES.has(stage)) await sleep(stepDelayMs);
    if (stepId === "clerk") await clerk();
    else if (stepId === "ranker") await ranker();
    else if (stepId === "reporter") await reporter(stepId);
    else await caseStage(stepId, caseNumber ?? 0, stage);
    st.done[stepId] = isoNow();
    persist();
    logger.log("info", stage, stepId, "step finished", { ...ids, data: { spentUsd: st.spentUsd } });
  }

  // ---- Omega workflow: one tool node per step id, checkpoint after each superstep ----
  async function runPhase(name: string, steps: readonly string[]): Promise<void> {
    if (steps.every((s) => s in st.done)) return;
    const tools = new ToolRegistry();
    tools.register(
      tool({
        name: "night_step",
        description: "Run one Night Court step by id",
        inputSchema: { stepId: "string" },
        execute: async (args: unknown) => {
          const { stepId } = args as { stepId: string };
          await executeStep(stepId);
          return { stepId };
        },
      }),
    );
    const nodeId = (s: string) => s.replace(/[^A-Za-z0-9_]/g, "_");
    const last = nodeId(steps.at(-1)!);
    const workflow = defineWorkflow({
      id: `night-${name}`,
      name: `Night ${name}`,
      steps: [
        inputStep(),
        ...steps.map((s) => toolStep(nodeId(s), "night_step", { arguments: { stepId: s } })),
        outputStep("final", { inputFrom: `nodes.${last}.content` }),
      ],
    }).workflow;
    const ckptFile = join(dir, `ckpt-${name}.json`);
    const runner = new AgentWorkflowRunner({
      runtime: new OmegaRuntime({ tools, providers: new ProviderRegistry() }),
      agents: [],
      durability: "sync",
      journal: false,
      onCheckpoint: (checkpoint, ctx) => {
        writeAtomic(ckptFile, JSON.stringify({ workflowRunId: ctx.workflowRunId, checkpoint }));
      },
    });
    const input = { input: { go: true } };
    const saved = readJson<{ checkpoint: never }>(ckptFile);
    try {
      const out = saved ? await runner.resume(workflow, input, { checkpoint: saved.checkpoint }) : await runner.run(workflow, input);
      if (out.status !== "succeeded") {
        const detail = (out as { error?: unknown }).error;
        throw new Error(`workflow night-${name} ended with status ${out.status}${detail ? `: ${errText(detail)}` : ""}`);
      }
    } catch (err) {
      logger.log("error", "orchestrator", name, `workflow ${name} failed: ${errText(err)}`);
      throw err;
    }
  }

  /** One Omega workflow per case (own checkpoint file), so no workflow grows with the shift. A failed case never stops the shift. */
  async function runCase(n: number): Promise<void> {
    const steps = CASE_STAGES.map((s) => caseStepId(n, s));
    if (steps.every((s) => s in st.done)) return;
    const c = st.cases?.[n - 1];
    try {
      await runPhase(`case-${n}`, steps);
    } catch (err) {
      if (!c) throw err;
      const r = resultFor(c.caseId);
      const msg = `case workflow failed: ${errText(err)}`;
      if (!Array.isArray(r.charges)) r.charges = [];
      if (r.charges.length === 0) r.caseError = msg;
      for (const ch of r.charges) {
        const ji = r.judgements.findIndex((j) => j.chargeId === ch.chargeId);
        const mt = errorMistrial(ch.chargeId, msg);
        if (ji >= 0) r.judgements[ji] = mt;
        else r.judgements.push(mt);
      }
      for (const s of steps) st.done[s] ??= isoNow();
      persist();
      logger.log("error", "orchestrator", `case:${n}`, msg, { caseId: c.caseId });
    }
  }

  const shiftOver = () => now().getTime() - Date.parse(st.startedAt) >= shiftMs;

  /** Queue empty: wait, sync upstream, and append commits not seen before as new cases. Returns how many. */
  async function quietCycle(): Promise<number> {
    const left = shiftMs - (now().getTime() - Date.parse(st.startedAt));
    await (opts.sleep ?? sleep)(Math.max(0, Math.min(quietSleepMs, left)));
    if (shiftOver() || !st.frozen || !st.cases) return 0;
    let fresh: CommitRef[];
    try {
      const known = new Set(st.frozen.commits.map((x) => x.sha));
      fresh = (await platform.collectCommits(st.frozen.since)).filter((x) => !known.has(x.sha));
    } catch (err) {
      logger.log("error", "clerk", "quiet-cycle", `upstream sync failed: ${err instanceof Error ? err.message : String(err)}`);
      return 0;
    }
    if (fresh.length === 0) {
      logger.log("info", "clerk", "quiet-cycle", "quiet cycle: no new commits");
      return 0;
    }
    const leads = await engine.getSonarLeads(env["SONAR_PROJECT_TARGET"] ?? "stub", st.frozen.since);
    const added = platform.rankCases(fresh, leads, Math.max(0, st.budgetUsd - st.spentUsd));
    st.frozen.commits.push(...fresh);
    st.cases.push(...added);
    for (const c of added) st.results[c.caseId] = emptyCaseResult();
    persist();
    logger.log("info", "clerk", "quiet-cycle", "new commits appended as cases", {
      data: { shas: fresh.map((x) => x.sha), cases: st.cases.length },
    });
    return added.length;
  }

  await runPhase("setup", SETUP_STEPS);
  if (!st.cases) throw new Error("setup finished without a case list");
  for (;;) {
    for (let n = 1; n <= st.cases.length; n++) await runCase(n);
    if (shiftOver()) break;
    await quietCycle();
  }
  await runPhase("report", [REPORTER_STEP]);
  logger.log("info", "orchestrator", "end", "night finished", { data: { spentUsd: st.spentUsd } });
  return st;
}

const ASSESSOR_ERROR = "assessor-error";

function errText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").slice(0, 300);
}

/** A crash inside one charge's step: mistrial-env with the message, so the shift goes on. */
function errorMistrial(chargeId: string, message: string): Judgement {
  return { chargeId, verdict: "mistrial-env", onParent: [], onMerge: [], notes: [message] };
}

function budgetMistrial(chargeId: string): Judgement {
  return { chargeId, verdict: "mistrial-budget", onParent: [], onMerge: [], notes: ["night budget exhausted"] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.loadEnvFile();
  } catch {
    // no .env: fine
  }
  runNight().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
