// Pull-the-plug on the REAL crew (live Tirion). Usage: node tools/pull-the-plug.mjs --real [sha] [stage=judge]
// Replays one historical commit in eval mode (state in .pullplug/real, never runs/), SIGKILLs the process inside
// a WORK step, restarts, and asserts: one "resumed at case N, step X" line, no step finished twice,
// and no extra PR appeared on mtrx28/h3 (gh pr list). Defense/Bailiff kills need a conviction that survives the
// intent gate; the replay only reaches those stages when the gate keeps the charge convicted.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { exec } from "../src/sandbox/exec.ts";
import { parseLog } from "../src/orchestrator/logger.ts";
import { describeResume, resumePosition, stepList } from "../src/orchestrator/plan.ts";

const sha = process.argv.find((a, i) => i > 2 && /^[0-9a-f]{7,40}$/.test(a)) ?? "2d6a10ac7f79870f89e2afb57135e23d829a694b";
const stage = process.argv.find((a) => ["prosecutor", "judge", "defense", "bailiff"].includes(a)) ?? "judge";
const target = `case:1:${stage}`;
const runsDir = join(".pullplug", "real");
const NIGHT = "pullplug-real";
const logFile = join(runsDir, NIGHT, "shift.log");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const env = { ...process.env, NC_STUBS: "0", NC_RUNS_DIR: runsDir, NC_NIGHT_ID: NIGHT, NC_EVAL_SHAS: sha, NC_SHIFT_HOURS: "0.01" };
const readLog = () => (existsSync(logFile) ? parseLog(readFileSync(logFile, "utf8")) : []);

async function prCount() {
  const r = await exec("gh", ["pr", "list", "--repo", "mtrx28/h3", "--state", "all", "--search", "head:night-court/", "--json", "number"], { cwd: ".", timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(`gh pr list failed: ${r.stderr.trim()}`);
  return JSON.parse(r.stdout).length;
}

function launch() {
  const err = openSync(join(".pullplug", "real-stderr.log"), "a");
  const child = spawn(process.execPath, ["src/orchestrator/night.ts"], { env, stdio: ["ignore", "ignore", err] });
  return { child, exited: new Promise((r) => child.once("exit", (code, signal) => r({ code, signal }))) };
}

rmSync(runsDir, { recursive: true, force: true });
mkdirSync(".pullplug", { recursive: true });
const problems = [];
const prsBefore = await prCount();
const first = launch();
while (!readLog().some((l) => l.step === target && l.msg === "step started")) {
  await sleep(100);
  if (first.child.exitCode !== null) throw new Error(`night exited before ${target} started`);
}
await sleep(Number(process.env.PULLPLUG_KILL_DELAY_MS ?? 8000)); // let the step get properly under way
first.child.kill("SIGKILL");
await first.exited;
const afterKill = JSON.parse(readFileSync(join(runsDir, NIGHT, "state.json"), "utf8"));
if (afterKill.finished) problems.push("night finished before the kill");

const second = launch();
const res = await second.exited;
if (res.code !== 0) problems.push(`resumed run exited with ${JSON.stringify(res)}`);

const steps = stepList(1);
const expected = describeResume(resumePosition(steps, Object.fromEntries(steps.slice(0, steps.indexOf(target)).map((s) => [s, true]))));
const log = readLog();
const resumed = log.filter((l) => l.msg.startsWith("resumed")).map((l) => l.msg);
if (resumed.length !== 1 || resumed[0] !== expected) problems.push(`expected "${expected}", got ${JSON.stringify(resumed)}`);
const finished = new Map();
for (const l of log.filter((x) => x.msg === "step finished")) finished.set(l.step, (finished.get(l.step) ?? 0) + 1);
for (const s of steps) if (finished.get(s) !== 1) problems.push(`step ${s} finished ${finished.get(s) ?? 0} times`);
const prsAfter = await prCount();
const keys = log.filter((l) => /^pr (applied|retried|reconciled)/.test(l.msg)).length;
if (prsAfter - prsBefore !== keys) problems.push(`PRs on mtrx28/h3 grew by ${prsAfter - prsBefore}, bailiff opened ${keys}`);
console.log(`real pullplug @ ${target}: ${problems.length === 0 ? "PASS" : "FAIL"} resumed=${JSON.stringify(resumed)} prs ${prsBefore}->${prsAfter}`);
for (const p of problems) console.log(`  - ${p}`);
process.exit(problems.length === 0 ? 0 : 1);
