// Spike: WORK steps re-run on resume; EFFECT steps are journaled with reconcile.
// Usage: node spikes/omega-resume.ts run|resume
// Env: SPIKE_KILL_AFTER_EFFECT3=1 makes the process SIGKILL itself right after step 3's side effect.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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

const STATE = join(dirname(fileURLToPath(import.meta.url)), ".state");
const CKPT = join(STATE, "ckpt.json");
const SIDE_EFFECTS = join(STATE, "side-effects.txt");
mkdirSync(STATE, { recursive: true });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const appliedLines = (key: string): string[] =>
  existsSync(SIDE_EFFECTS)
    ? readFileSync(SIDE_EFFECTS, "utf8").split("\n").filter((l) => l.includes(`[${key}]`))
    : [];

// WORK step: not journaled (the runner has journal:false), re-runs on resume.
function workStep(n: number) {
  return tool({
    name: `step_${n}`,
    description: `Work step ${n}`,
    inputSchema: { note: "string" },
    execute: async () => {
      console.log(`STEP ${n} START`);
      await sleep(3000);
      appendFileSync(SIDE_EFFECTS, `step ${n} work [work:${n}] pid=${process.pid}\n`);
      console.log(`STEP ${n} END`);
      return { step: n };
    },
  });
}

// EFFECT step: journaled by key through Omega's own journal store, with reconcile.
const store = new FileOmegaDurableTaskJournalStore(join(STATE, "journal", "journal.json"));
const KEY = "effect:3";
const record = (status: "started" | "succeeded", result?: { step: number }) => ({
  taskId: "spike-resume-run",
  epochId: "effects",
  stepId: KEY,
  idempotencyKey: KEY,
  stepKind: "activity" as const,
  status,
  input: { note: "c" },
  ...(result ? { result } : {}),
});

async function runEffect3(): Promise<{ step: number }> {
  console.log("STEP 3 START");
  await sleep(3000);
  appendFileSync(SIDE_EFFECTS, `step 3 effect [${KEY}] pid=${process.pid}\n`);
  if (process.env["SPIKE_KILL_AFTER_EFFECT3"] === "1") process.kill(process.pid, "SIGKILL");
  console.log("STEP 3 END");
  return { step: 3 };
}

const effect3 = tool({
  name: "step_3",
  description: "Effect step 3 (journaled, reconciled)",
  inputSchema: { note: "string" },
  execute: async () => {
    const existing = await store.get(KEY);
    if (existing?.status === "succeeded") {
      console.log(`SKIPPED ${KEY} (journal says succeeded)`);
      return (existing.result ?? { step: 3 }) as { step: number };
    }
    if (existing?.status === "started") {
      // Indeterminate: ask the real world.
      if (appliedLines(KEY).length > 0) {
        await store.save(record("succeeded", { step: 3 }));
        console.log(`RECONCILED ${KEY} (already applied)`);
        console.log("STEP 3 END (reconciled)");
        return { step: 3 };
      }
      console.log(`RECONCILE ${KEY}: not applied, retrying once`);
    } else {
      await store.save(record("started"));
    }
    const result = await runEffect3();
    await store.save(record("succeeded", result));
    return result;
  },
});

const tools = new ToolRegistry();
for (const t of [workStep(1), workStep(2), effect3]) tools.register(t);

const workflow = defineWorkflow({
  id: "spike-resume",
  name: "Spike resume",
  steps: [
    inputStep(),
    toolStep("step_1", "step_1", { arguments: { note: "a" } }),
    toolStep("step_2", "step_2", { arguments: { note: "b" } }),
    toolStep("step_3", "step_3", { arguments: { note: "c" } }),
    outputStep("final", { inputFrom: "nodes.step_3.content" }),
  ],
}).workflow;

const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry() });
const runner = new AgentWorkflowRunner({
  runtime,
  agents: [],
  durability: "sync",
  journal: false,
  onCheckpoint: (checkpoint, ctx) => {
    writeFileSync(`${CKPT}.tmp`, JSON.stringify({ workflowRunId: ctx.workflowRunId, checkpoint }));
    renameSync(`${CKPT}.tmp`, CKPT);
    console.log(`CHECKPOINT ${checkpoint.phase} superstep=${checkpoint.superstep} next=[${checkpoint.nextNodeIds.join(",")}]`);
  },
});

const mode = process.argv[2];
const input = { input: { go: true } };
const out =
  mode === "resume"
    ? await runner.resume(workflow, input, {
        checkpoint: (JSON.parse(readFileSync(CKPT, "utf8")) as { checkpoint: never }).checkpoint,
      })
    : await runner.run(workflow, input);
console.log(`DONE status=${out.status}`);
