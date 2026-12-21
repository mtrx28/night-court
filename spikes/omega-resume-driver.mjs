// Driver: two crash scenarios against spikes/omega-resume.ts.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const state = join(here, ".state");
const spike = join(here, "omega-resume.ts");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function start(label, mode, env = {}) {
  const child = spawn(process.execPath, [spike, mode], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  let out = "";
  const log = (d) => {
    out += d;
    process.stdout.write(`[${label}] ${d}`);
  };
  child.stdout.on("data", log);
  child.stderr.on("data", log);
  const exited = new Promise((r) => child.once("exit", (code, signal) => r({ code, signal })));
  return {
    child,
    exited,
    get out() {
      return out;
    },
  };
}

const count = (text, s) => text.split("\n").filter((l) => l.trim() === s).length;
const has = (text, s) => text.includes(s);

async function scenario(name, firstEnv, killByDriver) {
  console.log(`\n=== Scenario ${name}`);
  rmSync(state, { recursive: true, force: true });
  const first = start("run", "run", firstEnv);
  if (killByDriver) {
    while (!first.out.includes("STEP 2 START")) await sleep(20);
    await sleep(1500);
    first.child.kill("SIGKILL");
  }
  console.log("--- first process", JSON.stringify(await first.exited));
  const second = start("resume", "resume");
  const res = await second.exited;
  console.log("--- resume exit", JSON.stringify(res));
  const all = first.out + second.out;
  const sideFile = join(state, "side-effects.txt");
  const lines = existsSync(sideFile) ? readFileSync(sideFile, "utf8").trim().split("\n") : [];
  console.log(lines.join("\n"));
  return { all, lines, res, second: second.out };
}

const results = [];

// A: kill mid step 2 -> step 2 re-runs, step 3 runs once, step 1 not repeated.
{
  const r = await scenario("A (SIGKILL mid step 2)", {}, true);
  const ok =
    r.res.code === 0 &&
    has(r.second, "DONE status=succeeded") &&
    r.lines.length === 3 &&
    count(r.all, "STEP 1 START") === 1 &&
    count(r.all, "STEP 2 START") === 2 &&
    count(r.all, "STEP 2 END") === 1 &&
    count(r.all, "STEP 3 END") === 1;
  console.log(`A: ${ok ? "PASS" : "FAIL"} (side-effect lines=${r.lines.length})`);
  results.push(ok);
}

// B: kill inside step 3 right after its side-effect line -> reconcile marks it done.
{
  const r = await scenario("B (SIGKILL after effect:3 applied)", { SPIKE_KILL_AFTER_EFFECT3: "1" }, false);
  const ok =
    r.res.code === 0 &&
    has(r.second, "DONE status=succeeded") &&
    r.lines.length === 3 &&
    has(r.all, "RECONCILED effect:3 (already applied)") &&
    count(r.all, "STEP 1 START") === 1 &&
    count(r.all, "STEP 2 START") === 1;
  if (ok) console.log("reconciled effect:3 (already applied)");
  console.log(`B: ${ok ? "PASS" : "FAIL"} (side-effect lines=${r.lines.length})`);
  results.push(ok);
}

process.exit(results.every(Boolean) ? 0 : 1);
