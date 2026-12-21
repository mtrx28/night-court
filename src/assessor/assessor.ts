import path from "node:path";
import type { AssessorResult, Case, Charge } from "../contracts/types.ts";
import { safeTestPath } from "../safety/sanitize.ts";

export const TEST_DIR = "test/night-court/";

export type RuleId =
  | "R1-mocks-unit-under-test"
  | "R2-time-or-network-without-fakes"
  | "R3-exact-error-message"
  | "R4-no-oracle-or-bad-path"
  | "R5-unsafe-test-path";

/** Remove block comments (linear scan, no backtracking). An unterminated block is left alone. */
function stripBlockComments(code: string): string {
  let out = "";
  let pos = 0;
  for (;;) {
    const open = code.indexOf("/*", pos);
    const close = open < 0 ? -1 : code.indexOf("*/", open + 2);
    if (close < 0) return out + code.slice(pos);
    out += code.slice(pos, open);
    pos = close + 2;
  }
}

/** Cut a line at its first `//` that is not part of a URL scheme (`://`) or escaped. */
function stripLineComment(line: string): string {
  for (let i = line.indexOf("//"); i >= 0; i = line.indexOf("//", i + 1)) {
    const prev = i > 0 ? line[i - 1] : "";
    if (prev !== ":" && prev !== "\\") return line.slice(0, i);
  }
  return line;
}

export function stripComments(code: string): string {
  return stripBlockComments(code).split("\n").map(stripLineComment).join("\n");
}

const baseNoExt = (p: string): string => path.posix.basename(p).replace(/\.[^.]+$/, "");

/** R1: vi.mock / vi.doMock of a module the commit changed, or of anything under src/. */
export function mocksUnitUnderTest(code: string, changedFiles: readonly string[]): boolean {
  const changed = new Set(changedFiles.filter((f) => !/\.test\.|(^|\/)test\//.test(f)).map(baseNoExt));
  const re = /\bvi\.(?:doMock|mock)\(\s*(["'`])([^"'`]+)\1/g;
  for (const m of code.matchAll(re)) {
    const spec = m[2]!;
    if (!spec.startsWith(".")) continue; // third-party modules are not the unit under test
    if (/(^|\/)src\//.test(spec)) return true;
    if (changed.has(baseNoExt(spec))) return true;
  }
  return false;
}

/** R2: wall-clock, timers or network, unless the test installs fake timers / a fixed system time. */
export function usesTimeOrNetwork(code: string): boolean {
  if (/\bvi\.(?:useFakeTimers|setSystemTime)\(/.test(code)) return false;
  return [
    /\bDate\.now\(\)/,
    /\bnew Date\(\s*\)/,
    /\bperformance\.now\(\)/,
    /\bsetTimeout\(/,
    /\bsetInterval\(/,
    /(^|[^.\w])fetch\(/,
    /\bXMLHttpRequest\b/,
    /\bnew WebSocket\(/,
    /from\s+["'](?:node:)?(?:https?|net|dgram|dns)["']/,
  ].some((re) => re.test(code));
}

/** R3: asserting an error message or a thrown error by exact string. */
export function assertsExactErrorMessage(code: string): boolean {
  return [
    /\.toThrow(?:Error)?\(\s*(?:["'`]|new\s+\w*Error\()/,
    /\.message\s*\)\s*\.(?:toBe|toEqual|toStrictEqual)\(\s*["'`]/,
    /\.toThrowErrorMatching(?:Inline)?Snapshot\(/,
  ].some((re) => re.test(code));
}

export function testPathOk(testPath: string): boolean {
  if (!testPath || path.posix.isAbsolute(testPath) || /^[a-zA-Z]:/.test(testPath) || testPath.includes("\\")) {
    return false;
  }
  const norm = path.posix.normalize(testPath);
  return norm.startsWith(TEST_DIR) && norm.length > TEST_DIR.length && !norm.split("/").includes("..");
}

export function hasOracle(oracle: Charge["oracle"] | undefined): boolean {
  return (
    !!oracle &&
    typeof oracle.source === "string" &&
    !!oracle.source.trim() &&
    typeof oracle.ref === "string" &&
    !!oracle.ref.trim()
  );
}

/** Pure rule check. Every rule that fires is listed, so the docket shows all the reasons. */
export function assessRules(ch: Charge, changedFiles: readonly string[]): RuleId[] {
  const code = stripComments(ch.testCode ?? "");
  const reasons: RuleId[] = [];
  if (mocksUnitUnderTest(code, changedFiles)) reasons.push("R1-mocks-unit-under-test");
  if (usesTimeOrNetwork(code)) reasons.push("R2-time-or-network-without-fakes");
  if (assertsExactErrorMessage(code)) reasons.push("R3-exact-error-message");
  if (!hasOracle(ch.oracle) || !testPathOk(ch.testPath)) reasons.push("R4-no-oracle-or-bad-path");
  if (!safeTestPath(ch.testPath)) reasons.push("R5-unsafe-test-path");
  return reasons;
}

/** Rules only, no model: costs nothing. */
export function assess(ch: Charge, c: Case): Promise<AssessorResult> {
  const reasons = assessRules(ch, c.commit.filesChanged);
  return Promise.resolve({ chargeId: ch.chargeId, accepted: reasons.length === 0, reasons, costUsd: 0 });
}
