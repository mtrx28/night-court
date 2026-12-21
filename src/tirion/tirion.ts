import { exec as realExec, type ExecFn } from "../sandbox/exec.ts";

export type TirionRole = "prosecutor" | "defense" | "assessor";

export interface TirionResult {
  ok: boolean;
  text: string;
  json: unknown;
  costUsd: number;
  sessionId: string | undefined;
  exitCode: number | null;
}

export interface TirionRequest {
  prompt: string;
  cwd: string;
  model?: string;
  timeoutSec: number;
  role: TirionRole;
  /** Tirion session mode; defaults by role: build for the Defense, read-only ask for the Prosecutor and Assessor. */
  mode?: "ask" | "plan" | "build";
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

export async function runTirion(
  req: TirionRequest,
  deps: { exec?: ExecFn; env?: NodeJS.ProcessEnv; bin?: string } = {},
): Promise<TirionResult> {
  const run = deps.exec ?? realExec;
  const model = req.model ?? modelForRole(req.role, deps.env);
  const r = await run(deps.bin ?? "tirion", buildTirionArgs(req, model), {
    cwd: req.cwd,
    timeoutMs: (req.timeoutSec + 30) * 1000,
  });
  if (r.timedOut || r.code === null) {
    return { ok: false, text: "", json: undefined, costUsd: 0, sessionId: undefined, exitCode: r.code };
  }
  return parseTirionOutput(r.stdout, r.code);
}
