import { describe, expect, it } from "vitest";
import type { EvidenceRun, Verdict } from "../contracts/types.ts";
import { decideVerdict } from "./verdict.ts";

type S = "P" | "F" | "M" | "E" | "S" | "-";

function run(variant: EvidenceRun["variant"], s: S): EvidenceRun[] {
  switch (s) {
    case "-":
      return [];
    case "P":
      return [{ sha: "x", variant, runs: 5, passes: 5, fails: 0, errors: 0, durationMs: 1 }];
    case "F":
      return [{ sha: "x", variant, runs: 5, passes: 0, fails: 5, errors: 0, durationMs: 1 }];
    case "M":
      return [{ sha: "x", variant, runs: 5, passes: 3, fails: 2, errors: 0, durationMs: 1 }];
    case "E":
      return [{ sha: "x", variant, runs: 5, passes: 4, fails: 0, errors: 1, durationMs: 1 }];
    case "S":
      return [{ sha: "x", variant, runs: 3, passes: 3, fails: 0, errors: 0, durationMs: 1 }];
  }
}

const side = (d: S, s: S, t: S = "-") => [...run("default", d), ...run("shuffled", s), ...run("tz", t)];

// [name, parent(default, shuffled, tz), merge(default, shuffled, tz), expected]
const table: [string, [S, S, S], [S, S, S], Verdict][] = [
  ["clean regression", ["P", "P", "-"], ["F", "F", "-"], "convicted"],
  ["regression with tz", ["P", "P", "P"], ["F", "F", "F"], "convicted"],
  ["passes on merge", ["P", "-", "-"], ["P", "-", "-"], "acquitted"],
  ["passes on merge, shuffled too", ["P", "P", "-"], ["P", "P", "-"], "acquitted"],
  ["merge default pass but shuffled fails", ["P", "P", "-"], ["P", "F", "-"], "mistrial-flaky"],
  ["merge mixed", ["P", "P", "-"], ["M", "-", "-"], "mistrial-flaky"],
  ["parent mixed", ["M", "-", "-"], ["F", "F", "-"], "mistrial-flaky"],
  ["merge fails default but passes shuffled", ["P", "P", "-"], ["F", "P", "-"], "mistrial-flaky"],
  ["merge fails default but passes tz", ["P", "P", "P"], ["F", "F", "P"], "mistrial-flaky"],
  ["parent shuffled fails", ["P", "F", "-"], ["F", "F", "-"], "mistrial-flaky"],
  ["parent tz fails", ["P", "P", "F"], ["F", "F", "F"], "mistrial-flaky"],
  ["error on parent", ["E", "-", "-"], ["-", "-", "-"], "mistrial-env"],
  ["error on merge", ["P", "P", "-"], ["E", "-", "-"], "mistrial-env"],
  ["too few runs", ["S", "-", "-"], ["F", "F", "-"], "mistrial-env"],
  ["no parent runs", ["-", "-", "-"], ["F", "F", "-"], "mistrial-env"],
  ["no merge runs", ["P", "P", "-"], ["-", "-", "-"], "mistrial-env"],
  ["merge default fail, no shuffled", ["P", "P", "-"], ["F", "-", "-"], "mistrial-env"],
  ["fails on parent", ["F", "-", "-"], ["F", "-", "-"], "dismissed-assessor"],
];

describe("decideVerdict", () => {
  it.each(table)("%s", (_name, p, m, expected) => {
    const result = decideVerdict(side(...p), side(...m));
    expect(result.verdict).toBe(expected);
    expect(result.notes.length).toBeGreaterThan(0);
  });

  it("sums several runs of the same variant", () => {
    const parent = [...run("default", "P"), ...run("default", "P"), ...run("shuffled", "P")];
    const merge = [...run("default", "F"), ...run("shuffled", "F")];
    expect(decideVerdict(parent, merge).verdict).toBe("convicted");
  });
});
