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

/** Arguments for the full suite (no file filter). */
export function buildSuiteArgs(outputFile: string): string[] {
  return ["run", "--reporter=json", `--outputFile=${outputFile}`, "--coverage.enabled=false"];
}

export function buildTestEnv(variant: Variant, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...base, TZ: variant === "tz" ? "Asia/Kolkata" : "UTC", CI: "1", FORCE_COLOR: "0" };
}

interface AssertionResult {
  status?: string;
  fullName?: string;
  failureMessages?: string[];
}
interface FileResult {
  name?: string;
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

export interface SuiteResult {
  /** The suite ran to the end (a report was produced and tests ran). */
  completed: boolean;
  total: number;
  /** "file :: full test name" of every failed test, plus files that failed to load. */
  failed: string[];
}

export function classifySuite(input: { timedOut: boolean; report: string | undefined }): SuiteResult {
  const none: SuiteResult = { completed: false, total: 0, failed: [] };
  if (input.timedOut || input.report === undefined) return none;
  const json = parseReport(input.report);
  if (!json) return none;
  const failed: string[] = [];
  for (const f of json.testResults ?? []) {
    const file = f.name ?? "?";
    const cases = f.assertionResults ?? [];
    if (f.status === "failed" && cases.length === 0) failed.push(`${file} :: <failed to load>`);
    for (const a of cases) if (a.status === "failed") failed.push(`${file} :: ${a.fullName ?? "?"}`);
  }
  return { completed: (json.numTotalTests ?? 0) > 0, total: json.numTotalTests ?? 0, failed: failed.sort((a, b) => a.localeCompare(b)) };
}

/** Failures present after the change but not before it. Paths are normalised so Windows and POSIX agree. */
export function newFailures(before: readonly string[], after: readonly string[]): string[] {
  const norm = (s: string) => s.replaceAll("\\", "/").replace(/^.*?\/(?=test\/|src\/)/, "");
  const known = new Set(before.map(norm));
  return after.filter((f) => !known.has(norm(f)));
}

/** Short failure text from a vitest JSON report (assertion messages, or the load error), truncated. */
export function failureDetail(report: string | undefined, max = 1500): string | undefined {
  const json = report === undefined ? undefined : parseReport(report);
  if (!json) return undefined;
  const parts: string[] = [];
  for (const f of json.testResults ?? []) {
    if (f.message) parts.push(f.message);
    for (const a of f.assertionResults ?? []) {
      if (a.status === "failed") parts.push(`${a.fullName ?? "test"}: ${(a.failureMessages ?? []).join(" ")}`);
    }
  }
  const text = parts.join("\n").trim();
  return text ? text.slice(0, max) : undefined;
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
