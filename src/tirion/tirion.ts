import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { exec as realExec, type ExecFn } from "../sandbox/exec.ts";

export type TirionRole = "prosecutor" | "defense" | "assessor";

export interface TirionResult {
  ok: boolean;
  text: string;
  json: unknown;
  costUsd: number;
  sessionId: string | undefined;
  exitCode: number | null;
  /** Set when ok is false: "provider-error" (retries exhausted; caller logs mistrial-env) or "timeout". */
  reason?: "provider-error" | "timeout";
  attempts?: number;
}

export interface TirionRequest {
  prompt: string;
  cwd: string;
  model?: string;
  timeoutSec: number;
  role: TirionRole;
  /** Tirion session mode; defaults by role: build for the Defense, read-only ask for the Prosecutor and Assessor. */
  mode?: "ask" | "plan" | "build";
  /** What the call is for when it is not the role's main job; the intent gate runs as role prosecutor. */
  purpose?: "intent";
}

/** Hard wall-clock limit per call, enforced by our own timer killing the whole process tree. */
export const HARD_TIMEOUT_SEC: Record<TirionRole | "intent", number> = {
  prosecutor: 240,
  assessor: 240,
  intent: 240,
  defense: 900,
};

/** Tirion's own --timeout stays this far under the hard limit, so it can still write its result JSON. */
export const TIRION_TIMEOUT_MARGIN_SEC = 15;

export function hardTimeoutSec(req: Pick<TirionRequest, "role" | "purpose">): number {
  return HARD_TIMEOUT_SEC[req.purpose ?? req.role];
}

/** Tirion's own --timeout: the requested one, capped under the hard limit. */
export function tirionTimeoutSec(req: Pick<TirionRequest, "role" | "purpose" | "timeoutSec">): number {
  return Math.max(1, Math.min(req.timeoutSec, hardTimeoutSec(req) - TIRION_TIMEOUT_MARGIN_SEC));
}

const ROLE_ENV: Record<TirionRole, string> = {
  prosecutor: "NC_MODEL_PROSECUTOR",
  defense: "NC_MODEL_DEFENSE",
  assessor: "NC_MODEL_ASSESSOR",
};

export function modelForRole(role: TirionRole, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env[ROLE_ENV[role]]?.trim();
  return v ? v : undefined;
}

export function defaultModeForRole(role: TirionRole): "ask" | "build" {
  return role === "defense" ? "build" : "ask";
}

/** Always headless, JSON result, never prompting, always time-bounded. */
export function buildTirionArgs(req: TirionRequest, model: string | undefined): string[] {
  const args = [
    "--prompt",
    req.prompt,
    "--format",
    "result-json",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--timeout",
    String(req.timeoutSec),
    "--cd",
    req.cwd,
    "--mode",
    req.mode ?? defaultModeForRole(req.role),
  ];
  if (model) args.push("--build-base-model", model);
  return args;
}

interface RawResult {
  session_id?: unknown;
  outcome?: { status?: unknown };
  exit_code?: unknown;
  final_text?: unknown;
  usage?: { session?: { estimated_usd_micros?: unknown } };
}

/** Parse stdout of `tirion --format result-json`. Missing or malformed output is ok:false. */
export function parseTirionOutput(stdout: string, exitCode: number | null): TirionResult {
  const failed = (text = ""): TirionResult => ({
    ok: false,
    text,
    json: undefined,
    costUsd: 0,
    sessionId: undefined,
    exitCode,
  });
  let raw: RawResult;
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (!parsed || typeof parsed !== "object") return failed();
    raw = parsed as RawResult;
  } catch {
    return failed();
  }
  const micros = raw.usage?.session?.estimated_usd_micros;
  const sessionId = typeof raw.session_id === "string" ? raw.session_id : undefined;
  const text = typeof raw.final_text === "string" ? raw.final_text : "";
  const completed = raw.outcome?.status === "completed";
  return {
    ok: exitCode === 0 && completed,
    text,
    json: raw,
    costUsd: typeof micros === "number" ? micros / 1e6 : 0,
    sessionId,
    exitCode,
  };
}

/** Wait before retry 1, 2, 3 after a provider or stream failure. */
export const RETRY_BACKOFF_MS = [15_000, 45_000, 120_000];

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A provider/stream failure: non-zero exit (e.g. 75 connection lost) with no result JSON, or a spawn failure. */
function isProviderFailure(r: { code: number | null; stdout: string }): boolean {
  if (r.code === 0) return false;
  if (r.code === null) return true;
  return parseTirionOutput(r.stdout, r.code).json === undefined;
}

export async function runTirion(
  req: TirionRequest,
  deps: {
    exec?: ExecFn;
    env?: NodeJS.ProcessEnv;
    bin?: string;
    sleep?: (ms: number) => Promise<void>;
    backoffMs?: number[];
    promptDir?: string;
    /** Test hook: overrides the per-role hard limit (HARD_TIMEOUT_SEC) for every attempt. */
    hardTimeoutMs?: number;
  } = {},
): Promise<TirionResult> {
  const run = deps.exec ?? realExec;
  const sleep = deps.sleep ?? realSleep;
  const backoff = deps.backoffMs ?? RETRY_BACKOFF_MS;
  const model = req.model ?? modelForRole(req.role, deps.env);
  const hardMs = deps.hardTimeoutMs ?? hardTimeoutSec(req) * 1000;
  // The prompt never rides on the command line (Windows ENAMETOOLONG): tirion expands `--prompt @<file>`.
  const promptDir = deps.promptDir ?? path.resolve("workspace", ".prompts");
  mkdirSync(promptDir, { recursive: true });
  const promptFile = path.join(promptDir, `p-${process.pid}-${randomUUID()}.md`);
  writeFileSync(promptFile, req.prompt, "utf8");
  try {
    return await runWithArgs(buildTirionArgs({ ...req, prompt: `@${promptFile}`, timeoutSec: tirionTimeoutSec(req) }, model));
  } finally {
    rmSync(promptFile, { force: true });
  }

  async function runWithArgs(args: string[]): Promise<TirionResult> {
  for (let attempt = 1; ; attempt++) {
    // Every attempt, retries included, is bounded by the hard limit; exec kills the whole tree on expiry.
    const r = await run(deps.bin ?? "tirion", args, { cwd: req.cwd, timeoutMs: hardMs });
    if (r.timedOut) {
      return { ok: false, text: "", json: undefined, costUsd: 0, sessionId: undefined, exitCode: r.code, reason: "timeout", attempts: attempt };
    }
    if (!isProviderFailure(r)) return { ...parseTirionOutput(r.stdout, r.code), attempts: attempt };
    if (attempt > backoff.length) {
      return { ok: false, text: "", json: undefined, costUsd: 0, sessionId: undefined, exitCode: r.code, reason: "provider-error", attempts: attempt };
    }
    await sleep(backoff[attempt - 1] as number);
  }
  }
}
