// Pull-the-plug test: kill `npm run night` (stubs) at a chosen step, restart, assert it resumes correctly.
// Usage: node tools/pull-the-plug.mjs [rounds=3]
// Round 1 kills inside a work step, round 2 kills inside the bailiff effect (started, not applied),
// round 3 kills the process right after the bailiff effect applied (before it was marked succeeded).
// Later rounds kill at a random step. State lives in .pullplug/, never in runs/.
import { spawn } from "node:child_process";
if (process.argv.includes("--real")) await import("./pull-the-plug-real.mjs");
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { FileOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { parseLog } from "../src/orchestrator/logger.ts";
import { caseStepId, describeResume, parseStepId, resumePosition, stepList } from "../src/orchestrator/plan.ts";

const rounds = Number(process.argv[2] ?? process.env.PULLPLUG_ROUNDS ?? 3);
const cases = JSON.parse(readFileSync(new URL("../fixtures/commits.json", import.meta.url), "utf8")).length;
const allSteps = stepList(cases);
const NIGHT = "pullplug";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const randomCase = () => 1 + Math.floor(Math.random() * cases);

function planRound(i) {
  if (i === 0) return { kind: "work-kill", target: caseStepId(randomCase(), pick(["prosecutor", "assessor", "judge", "defense"])) };
  if (i === 1) return { kind: "effect-kill", target: caseStepId(randomCase(), "bailiff") };
  if (i === 2) return { kind: "after-apply", target: caseStepId(randomCase(), "bailiff") };
  const target = pick(allSteps);
  return { kind: "random-kill", target };
}

function launch(env) {
  // Same command `npm run night` runs, but spawned directly so SIGKILL hits the real process.
  const child = spawn(process.execPath, ["src/orchestrator/night.ts"], {
    env: { ...process.env, ...env },
    stdio: "ignore",
  });
  const exited = new Promise((r) => child.once("exit", (code, signal) => r({ code, signal })));
  return { child, exited };
}

function killTree(child) {
  child.kill("SIGKILL");
}

const withTimeout = (p, ms, what) =>
  Promise.race([p, sleep(ms).then(() => Promise.reject(new Error(`timeout waiting for ${what}`)))]);

async function runRound(i) {
  const { kind, target } = planRound(i);
  const runsDir = join(".pullplug", `round-${i + 1}`);
  rmSync(runsDir, { recursive: true, force: true });
  // NC_SHIFT_HOURS=0: .env now sets a 7 h shift, which would keep a stub night in quiet cycles forever.
  const base = { NC_STUBS: "1", NC_RUNS_DIR: runsDir, NC_NIGHT_ID: NIGHT, NC_STEP_DELAY_MS: "400", NC_SHIFT_HOURS: "0" };
  const dir = join(runsDir, NIGHT);
  const logFile = join(dir, "shift.log");
  const readLog = () => (existsSync(logFile) ? parseLog(readFileSync(logFile, "utf8")) : []);
  const problems = [];

  // First process: die at the chosen step.
  const first = launch(kind === "after-apply" ? { ...base, NC_CRASH_AFTER_APPLY: target } : base);
  if (kind === "after-apply") {
    await withTimeout(first.exited, 60000, "self-kill");
  } else {
    while (!readLog().some((l) => l.step === target && l.msg === "step started")) {
      await sleep(15);
      if (first.child.exitCode !== null) throw new Error(`night exited before ${target} started`);
    }
    // Inside an effect step, give the journal time to record "started" before dying.
    if (["bailiff", "reporter"].includes(parseStepId(target).stage)) await sleep(150);
    killTree(first.child);
    await first.exited;
  }
  const afterKill = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  if (afterKill.finished) problems.push("night finished before the kill");

  // Second process: resume to completion.
  const second = launch(base);
  const res = await withTimeout(second.exited, 120000, "resumed run");
  if (res.code !== 0) problems.push(`resumed run exited with ${JSON.stringify(res)}`);

  const log = readLog();
  const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  const expectResume = describeResume(resumePosition(allSteps, Object.fromEntries(
    allSteps.slice(0, allSteps.indexOf(target)).map((s) => [s, true])))) ;
  const resumed = log.filter((l) => l.msg.startsWith("resumed"));
  if (resumed.length !== 1 || resumed[0].msg !== expectResume) {
    problems.push(`expected log "${expectResume}", got ${JSON.stringify(resumed.map((l) => l.msg))}`);
  }
  const finished = new Map();
  for (const l of log.filter((x) => x.msg === "step finished")) finished.set(l.step, (finished.get(l.step) ?? 0) + 1);
  for (const s of allSteps) if (finished.get(s) !== 1) problems.push(`step ${s} finished ${finished.get(s) ?? 0} times`);
  if (!state.finished || state.resumes.length !== 1) problems.push(`state.finished=${state.finished} resumes=${state.resumes.length}`);

  const store = new FileOmegaDurableTaskJournalStore(join(dir, "journal", "journal.json"));
  const records = await store.list();
  const keys = new Map();
  for (const r of records) keys.set(r.idempotencyKey, (keys.get(r.idempotencyKey) ?? 0) + 1);
  const expectedKeys = cases + 1; // one bailiff effect per case plus the docket
  if (keys.size !== expectedKeys) problems.push(`expected ${expectedKeys} effect keys, got ${keys.size}`);
  for (const [k, n] of keys) if (n !== 1) problems.push(`effect ${k} has ${n} records`);
  for (const r of records) if (r.status !== "succeeded") problems.push(`effect ${r.idempotencyKey} is ${r.status}`);

  const effectNotes = log.filter((l) => l.step.startsWith("bailiff:") || l.step.startsWith("docket:")).map((l) => l.msg);
  if (kind === "effect-kill" && !effectNotes.includes("effect retried")) problems.push("expected 'effect retried'");
  if (kind === "after-apply" && !effectNotes.includes("effect reconciled")) problems.push("expected 'effect reconciled'");

  return {
    round: i + 1,
    kind,
    target,
    resumed: resumed[0]?.msg ?? "(none)",
    effects: [...new Set(effectNotes.filter((m) => m !== "effect applied"))].join(",") || "-",
    effectKeys: keys.size,
    result: problems.length === 0 ? "PASS" : "FAIL",
    problems,
  };
}

const results = [];
for (let i = 0; i < rounds; i++) {
  try {
    results.push(await runRound(i));
  } catch (err) {
    results.push({ round: i + 1, kind: "?", target: "?", result: "FAIL", problems: [String(err)] });
  }
  const r = results.at(-1);
  console.log(`round ${r.round} ${r.result}: ${r.kind} @ ${r.target} -> ${r.resumed ?? ""} effects=${r.effects ?? ""} keys=${r.effectKeys ?? ""}`);
  for (const p of r.problems) console.log(`  - ${p}`);
}
const failed = results.filter((r) => r.result !== "PASS").length;
console.log(`\npullplug summary: ${results.length - failed}/${results.length} rounds passed`);
process.exit(failed === 0 ? 0 : 1);
