// Live smoke test: prosecute -> assess -> judge on ONE real upstream commit that changed src/.
// Usage: node tools/smoke-prosecute.mjs [sha]   (needs workspace/target, Node 22.18 on PATH, live Tirion access)
// Reads NC_MODEL_PROSECUTOR from .env inside this process; never prints secrets.
import { exec } from "../src/sandbox/exec.ts";
import { existsSync } from "node:fs";
import path from "node:path";
import { createSandbox } from "../src/sandbox/sandbox.ts";
import { createProsecutor } from "../src/prosecutor/prosecutor.ts";
import { assess } from "../src/assessor/assessor.ts";
import { createJudge } from "../src/judge/judge.ts";

if (existsSync(".env")) process.loadEnvFile(".env");

const SHA = process.argv[2] ?? "c31bf44547afc48d9857d51736af3d78d5729b61";
const ws = path.resolve("workspace");
const target = path.join(ws, "target");
if (!/^[0-9a-f]{7,40}$/.test(SHA)) throw new Error(`not a commit sha: ${SHA}`);
// spawn through the shared exec helper: no shell, fixed argument vector
const git = async (...args) => {
  const r = await exec("git", ["-C", target, ...args], { cwd: ws, timeoutMs: 60_000 });
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim()}`);
  return r.stdout.trim();
};

const [sha, parentSha, author, mergedAt] = (await git("show", "-s", "--format=%H%n%P%n%an%n%aI", SHA)).split("\n");
const message = await git("show", "-s", "--format=%B", SHA);
const filesChanged = (await git("show", "--name-only", "--format=", SHA)).split("\n").filter(Boolean);
const [additions, deletions] = (await git("show", "--numstat", "--format=", SHA))
  .split("\n")
  .filter(Boolean)
  .reduce(([a, d], l) => [a + (Number(l.split("\t")[0]) || 0), d + (Number(l.split("\t")[1]) || 0)], [0, 0]);

const c = {
  caseId: `target:${sha}`,
  commit: { repo: "target", sha, parentSha, author, message, filesChanged, additions, deletions, mergedAt },
  riskScore: 1,
  riskReasons: ["smoke"],
  sonarLeads: [],
  budgetUsd: 1,
};

const sandbox = createSandbox({
  dir: path.join(ws, "sandbox"),
  sourceDir: target,
  storeDir: path.join(ws, ".pnpm-store"),
  pnpmBin: path.resolve("node_modules/.bin/pnpm.cmd"),
});

const model = process.env.NC_MODEL_PROSECUTOR?.trim() || "claude-haiku-4-5";
const t0 = Date.now();
console.log(`commit ${sha.slice(0, 7)} ${message.split("\n")[0]}`);
console.log(`files: ${filesChanged.join(", ")}`);

await sandbox.ensureClone();
const failures = [];
const prosecute = createProsecutor({
  sandbox,
  dir: path.join(ws, "sandbox"),
  log: (level, msg, data) => console.log(`[prosecutor ${level}] ${msg}`, data ?? ""),
});
const tP = Date.now();
const charges = await prosecute(c, { maxCharges: 2, model, budgetUsd: 1, onFailure: (f) => failures.push(f) });
console.log(`\nprosecutor: ${charges.length} charge(s) in ${Date.now() - tP} ms, model ${model}, failures: ${failures.join(",") || "none"}`);
for (const ch of charges) console.log(`  ${ch.chargeId} claim: ${ch.claim}  (${ch.testPath})`);

const judge = createJudge(sandbox);
let cost = charges.reduce((s, x) => s + x.costUsd, 0);
for (const ch of charges) {
  const a = await assess(ch, c);
  cost += a.costUsd;
  console.log(`\nassessor ${ch.chargeId}: ${a.accepted ? "ACCEPTED" : "REJECTED " + a.reasons.join(",")}`);
  if (!a.accepted) continue;
  const tJ = Date.now();
  const j = await judge(ch, c);
  console.log(`judge ${ch.chargeId}: ${j.verdict} (${j.notes.join("; ")}) in ${Date.now() - tJ} ms`);
}
console.log(`\ncost $${cost.toFixed(4)}, total ${Date.now() - t0} ms`);
