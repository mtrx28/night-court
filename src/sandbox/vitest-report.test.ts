import { describe, expect, it } from "vitest";
import {
  buildTestEnv,
  buildVitestArgs,
  classifyRun,
  parseReport,
  summarize,
} from "./vitest-report.ts";

const report = (o: object) => JSON.stringify(o);

describe("classifyRun", () => {
  it("passes when tests ran and none failed", () => {
    const r = report({ numTotalTests: 2, numPassedTests: 2, numFailedTests: 0, testResults: [] });
    expect(classifyRun({ timedOut: false, report: r })).toBe("pass");
  });
  it("fails on an assertion failure", () => {
    const r = report({
      numTotalTests: 1,
      numPassedTests: 0,
      numFailedTests: 1,
      testResults: [{ status: "failed", assertionResults: [{ status: "failed" }] }],
    });
    expect(classifyRun({ timedOut: false, report: r })).toBe("fail");
  });
  it("errors when the file failed to load", () => {
    const r = report({
      numTotalTests: 1,
      numPassedTests: 0,
      numFailedTests: 1,
      testResults: [{ status: "failed", assertionResults: [] }],
    });
    expect(classifyRun({ timedOut: false, report: r })).toBe("error");
  });
  it("errors on timeout, missing, invalid or empty reports", () => {
    expect(classifyRun({ timedOut: true, report: "{}" })).toBe("error");
    expect(classifyRun({ timedOut: false, report: undefined })).toBe("error");
    expect(classifyRun({ timedOut: false, report: "not json" })).toBe("error");
    expect(classifyRun({ timedOut: false, report: "[]" })).toBe("error");
    expect(classifyRun({ timedOut: false, report: report({ numTotalTests: 0 }) })).toBe("error");
    expect(
      classifyRun({ timedOut: false, report: report({ numTotalTests: 1, numPassedTests: 0, numFailedTests: 0 }) }),
    ).toBe("error");
  });
});

describe("parseReport", () => {
  it("rejects JSON without a test count", () => {
    expect(parseReport("{}")).toBeUndefined();
    expect(parseReport("null")).toBeUndefined();
  });
});

describe("args and env", () => {
  it("adds shuffle and seed only for the shuffled variant", () => {
    expect(buildVitestArgs("a.test.ts", "default", "o.json")).not.toContain("--sequence.shuffle");
    const args = buildVitestArgs("a.test.ts", "shuffled", "o.json");
    expect(args).toContain("--sequence.shuffle");
    expect(args).toContain("--sequence.seed=42");
    expect(args).toContain("--outputFile=o.json");
  });
  it("sets TZ per variant", () => {
    expect(buildTestEnv("default", {}).TZ).toBe("UTC");
    expect(buildTestEnv("shuffled", {}).TZ).toBe("UTC");
    expect(buildTestEnv("tz", { A: "1" })).toMatchObject({ TZ: "Asia/Kolkata", A: "1" });
  });
});

describe("summarize", () => {
  it("counts outcomes", () => {
    expect(summarize("s", "default", ["pass", "fail", "error", "pass"], 9)).toEqual({
      sha: "s",
      variant: "default",
      runs: 4,
      passes: 2,
      fails: 1,
      errors: 1,
      durationMs: 9,
    });
  });
});
