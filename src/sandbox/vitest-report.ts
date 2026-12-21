import type { EvidenceRun } from "../contracts/types.ts";

export type Variant = EvidenceRun["variant"];
export type RunOutcome = "pass" | "fail" | "error";

export const SHUFFLE_SEED = 42;

/** Arguments after the vitest entry script for one single-file run. */
export function buildVitestArgs(testFile: string, variant: Variant, outputFile: string): string[] {
  const args = ["run", testFile, "--reporter=json", `--outputFile=${outputFile}`, "--coverage.enabled=false"];
  if (variant === "shuffled") {
    args.push("--sequence.shuffle", `--sequence.seed=${SHUFFLE_SEED}`);
  }
  return args;
}

export function buildTestEnv(variant: Variant, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...base, TZ: variant === "tz" ? "Asia/Kolkata" : "UTC", CI: "1", FORCE_COLOR: "0" };
}

interface AssertionResult {
  status?: string;
}
interface FileResult {
  status?: string;
  message?: string;
  assertionResults?: AssertionResult[];
}
interface VitestJson {
  numTotalTests?: number;
  numFailedTests?: number;
  numPassedTests?: number;
  testResults?: FileResult[];
}

export function parseReport(text: string): VitestJson | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && "numTotalTests" in parsed) return parsed as VitestJson;
  } catch {
    // fall through
  }
  return undefined;
}

/**
 * pass: at least one test ran and none failed.
 * fail: an assertion failed (the test file loaded and ran).
 * error: timeout, no report, no tests, or the file failed to load (crash / env failure).
 */
export function classifyRun(input: { timedOut: boolean; report: string | undefined }): RunOutcome {
  if (input.timedOut || input.report === undefined) return "error";
  const json = parseReport(input.report);
  if (!json) return "error";
  const total = json.numTotalTests ?? 0;
  const failed = json.numFailedTests ?? 0;
  const passed = json.numPassedTests ?? 0;
  if (total === 0) return "error";
  const loadFailure = (json.testResults ?? []).some(
    (f) => f.status === "failed" && (f.assertionResults ?? []).length === 0,
  );
  if (loadFailure) return "error";
  if (failed > 0) return "fail";
  return passed > 0 ? "pass" : "error";
}

export function summarize(
  sha: string,
  variant: Variant,
  outcomes: RunOutcome[],
  durationMs: number,
): EvidenceRun {
  return {
    sha,
    variant,
    runs: outcomes.length,
    passes: outcomes.filter((o) => o === "pass").length,
    fails: outcomes.filter((o) => o === "fail").length,
    errors: outcomes.filter((o) => o === "error").length,
    durationMs,
  };
}
