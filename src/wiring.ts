import path from "node:path";
import { checkGate } from "../scripts/check-gate.ts";
import { assess } from "./assessor/assessor.ts";
import { createBailiff } from "./bailiff/bailiff.ts";
import { createClerk, parseEvalPairs } from "./clerk/clerk.ts";
import type { EvidenceEngine, Platform } from "./contracts/interfaces.ts";
import { createStubEngine, createStubPlatform } from "./contracts/stubs.ts";
import { createDefense } from "./defense/defense.ts";
import { createIntentGate } from "./judge/intent.ts";
import { createJudge } from "./judge/judge.ts";
import { createTrial } from "./judge/trial.ts";
import type { EffectOptions } from "./orchestrator/effects.ts";
import { createProsecutor } from "./prosecutor/prosecutor.ts";
import { loadReplayCharges, withReplay } from "./prosecutor/replay.ts";
import { rankCases } from "./ranker/ranker.ts";
import { exec } from "./sandbox/exec.ts";
import { createSandbox } from "./sandbox/sandbox.ts";
import { runTirion } from "./tirion/tirion.ts";

export interface Wiring {
  engine: EvidenceEngine;
  platform: Platform;
}

export type LogFn = (level: "info" | "warn" | "error", msg: string, data?: unknown) => void;

export interface WiringContext {
  /** Journal options for side effects (push, PR, fork sync). Required for real mode. */
  effects?: EffectOptions;
  /** Per-role logger; defaults to silent. */
  log?: (role: string) => LogFn;
}

/** Variables the real crew cannot start without. */
export const REQUIRED_ENV = [
  "NC_TARGET_REPO_PATH",
  "NC_FORK_REMOTE",
  "SONAR_TOKEN",
  "NC_MODEL_PROSECUTOR",
  "NC_MODEL_DEFENSE",
] as const;

/** Names of required variables that are unset or blank. */
export function missingEnv(env: NodeJS.ProcessEnv): string[] {
  return REQUIRED_ENV.filter((k) => !env[k]?.trim());
}

export function assertRealEnv(env: NodeJS.ProcessEnv): void {
  const missing = missingEnv(env);
  if (missing.length > 0) {
    throw new Error(`Cannot start the real crew (NC_STUBS is not 1). Missing required env: ${missing.join(", ")}. See .env.example.`);
  }
}

export function createWiring(env: NodeJS.ProcessEnv = process.env, ctx: WiringContext = {}): Wiring {
  if (env["NC_STUBS"] === "1") {
    return { engine: createStubEngine(), platform: createStubPlatform() };
  }
  assertRealEnv(env);
  if (!ctx.effects) throw new Error("createWiring: real mode needs journal options (ctx.effects)");
  const log = ctx.log ?? (() => () => undefined);
  const target = path.resolve(env["NC_TARGET_REPO_PATH"]!);
  const ws = path.dirname(target);
  const sandboxDir = path.resolve(env["NC_SANDBOX_DIR"]?.trim() || path.join(ws, "sandbox"));
  const runsDir = env["NC_RUNS_DIR"]?.trim() || "runs";
  const modelA = env["NC_MODEL_PROSECUTOR"]!.trim();

  const sandbox = createSandbox({
    dir: sandboxDir,
    sourceDir: target,
    storeDir: path.join(ws, ".pnpm-store"),
    pnpmBin: path.resolve("node_modules", ".bin", "pnpm.cmd"),
  });

  const prosecute = createProsecutor({ sandbox, dir: sandboxDir, log: log("prosecutor") });
  const judge = createJudge(sandbox);
  const evalPairs = parseEvalPairs(env["NC_EVAL_SHAS"]);
  const evalFixes = Object.fromEntries(evalPairs.flatMap((p) => (p.fixSha ? [[p.sha, p.fixSha]] : [])));
  const intent = createIntentGate({
    evalFixes,
    tirion: (req) => runTirion(req),
    diff: async (c) => (await exec("git", ["show", "--patch", "--format=", c.commit.sha, "--"], { cwd: sandboxDir, timeoutMs: 60_000 })).stdout.slice(0, 30_000),
    cwd: sandboxDir,
    model: modelA,
  });
  const trial = createTrial({
    judge,
    reprosecute: (ch, c, feedback) => prosecute.retry(ch, c, feedback, { model: modelA }),
    assess,
    intent,
    log: log("judge"),
  });
  const defend = createDefense({ sandbox, dir: sandboxDir, forkUrl: env["NC_FORK_REMOTE"]!.trim(), evalFixes, log: log("defense") });
  const clerk = createClerk({ dir: target, evalShas: evalPairs.map((p) => p.sha), effects: ctx.effects, log: log("clerk") });
  const bailiff = createBailiff({ dir: sandboxDir, effects: ctx.effects, log: log("bailiff") });
  const token = env["SONAR_TOKEN"]!;
  // Eval mode only: saved charges replace the Prosecutor for their case.
  const replayFile = evalPairs.length > 0 ? env["NC_EVAL_CHARGES"]?.trim() : undefined;

  const engine: EvidenceEngine = {
    getSonarLeads: async () => [], // Run 2
    getQualityGate: async (projectKey, ref) => {
      try {
        return await checkGate({ projectKey, ...ref }, token);
      } catch {
        return "PENDING";
      }
    },
    prosecute: replayFile
      ? withReplay(prosecute, loadReplayCharges(replayFile), (msg, data) => log("prosecutor")("info", msg, data))
      : prosecute,
    assess,
    judge: (ch, c) => trial(ch, c),
    defend,
  };
  const platform: Platform = {
    collectCommits: (since) => clerk.collectCommits(since),
    rankCases,
    openPr: bailiff,
    writeDocket: async (s) => path.join(runsDir, s.nightId, "docket.md"),
  };
  return { engine, platform };
}
