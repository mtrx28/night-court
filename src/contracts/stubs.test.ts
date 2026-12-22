import { describe, expect, it } from "vitest";
import { createStubEngine, createStubPlatform } from "./stubs.ts";
import path from "node:path";
import { createWiring, missingEnv } from "../wiring.ts";

describe("stub platform", () => {
  it("ranks by churn and splits the budget", async () => {
    const p = createStubPlatform();
    const commits = await p.collectCommits("2026-12-21T00:00:00Z");
    const cases = p.rankCases(commits, [], 4);
    expect(cases).toHaveLength(2);
    expect(cases[0]!.riskScore).toBe(1);
    expect(cases[0]!.riskScore).toBeGreaterThan(cases[1]!.riskScore);
    expect(cases[0]!.budgetUsd).toBe(2);
  });

  it("fakes a PR keyed by case and charge", async () => {
    const p = createStubPlatform();
    const e = createStubEngine();
    const [c] = p.rankCases(await p.collectCommits("x"), [], 1);
    const [ch] = await e.prosecute(c!, { maxCharges: 1, model: "m", budgetUsd: 1 });
    const fix = await e.defend(ch!, c!, await e.judge(ch!, c!), { model: "m", budgetUsd: 1 });
    const pr = await p.openPr(fix, ch!, c!);
    expect(pr.key).toBe(`${c!.caseId}:${ch!.chargeId}`);
    expect(pr.draft).toBe(true);
    expect(await p.writeDocket({ nightId: "n" } as never)).toBe("runs/n/docket.md");
  });
});

describe("stub engine", () => {
  it("returns fixture-backed results", async () => {
    const e = createStubEngine();
    const p = createStubPlatform();
    const [c] = p.rankCases(await p.collectCommits("x"), [], 1);
    expect(await e.getSonarLeads("k", "x")).toEqual([]);
    expect(await e.getQualityGate("k", { branch: "b" })).toBe("OK");
    const charges = await e.prosecute(c!, { maxCharges: 4, model: "mA", budgetUsd: 1 });
    expect(charges[0]!.model).toBe("mA");
    expect((await e.assess(charges[0]!, c!)).accepted).toBe(true);
    const j = await e.judge(charges[0]!, c!);
    expect(j.verdict).toBe("convicted");
    const fix = await e.defend(charges[0]!, c!, j, { model: "mB", budgetUsd: 1 });
    expect(fix.branch).toBe(`night-court/${charges[0]!.chargeId}`);
  });
});

describe("wiring", () => {
  it("uses stubs when NC_STUBS=1", () => {
    const w = createWiring({ NC_STUBS: "1" });
    expect(w.engine).toBeDefined();
    expect(w.platform).toBeDefined();
  });
  it("real mode lists every missing required variable", () => {
    expect(() => createWiring({ NC_STUBS: "0" })).toThrow(
      /NC_TARGET_REPO_PATH, NC_FORK_REMOTE, SONAR_TOKEN, NC_MODEL_PROSECUTOR, NC_MODEL_DEFENSE/,
    );
    expect(() => createWiring({})).toThrow(/Missing required env/);
  });
  it("reports only what is missing and ignores blanks", () => {
    const env = { NC_TARGET_REPO_PATH: "x", NC_FORK_REMOTE: " ", SONAR_TOKEN: "t", NC_MODEL_PROSECUTOR: "a", NC_MODEL_DEFENSE: "b" };
    expect(missingEnv(env)).toEqual(["NC_FORK_REMOTE"]);
    expect(missingEnv({ ...env, NC_FORK_REMOTE: "f" })).toEqual([]);
  });
  it("real mode: the docket path follows NC_RUNS_DIR (default runs); NC_SANDBOX_DIR is accepted", async () => {
    const base = { NC_TARGET_REPO_PATH: "workspace/target", NC_FORK_REMOTE: "git@github.com:mtrx28/h3.git", SONAR_TOKEN: "t", NC_MODEL_PROSECUTOR: "a", NC_MODEL_DEFENSE: "b" };
    const ctx = { effects: { store: {} as never, taskId: "t" } };
    const dflt = createWiring(base, ctx);
    expect(await dflt.platform.writeDocket({ nightId: "n1" } as never)).toBe("runs\\n1\\docket.md".replaceAll("\\", path.sep));
    const custom = createWiring({ ...base, NC_RUNS_DIR: "eval/runs", NC_SANDBOX_DIR: "workspace/sandbox-eval" }, ctx);
    expect(await custom.platform.writeDocket({ nightId: "n1" } as never)).toBe(path.join("eval/runs", "n1", "docket.md"));
  });
  it("real mode needs journal options, and builds with them", () => {
    const env = { NC_TARGET_REPO_PATH: "workspace/target", NC_FORK_REMOTE: "git@github.com:mtrx28/h3.git", SONAR_TOKEN: "t", NC_MODEL_PROSECUTOR: "a", NC_MODEL_DEFENSE: "b" };
    expect(() => createWiring(env)).toThrow(/journal options/);
    const w = createWiring(env, { effects: { store: {} as never, taskId: "t" } });
    expect(typeof w.engine.prosecute).toBe("function");
    expect(typeof w.platform.openPr).toBe("function");
  });
});
