import { describe, expect, it } from "vitest";
import { createStubEngine, createStubPlatform } from "./stubs.ts";
import { createWiring } from "../wiring.ts";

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
  it("throws when real modules are requested", () => {
    expect(() => createWiring({})).toThrow(/not built yet/);
  });
});
