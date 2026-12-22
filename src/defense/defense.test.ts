import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Case, Charge, EvidenceRun, Judgement } from "../contracts/types.ts";
import type { ExecFn } from "../sandbox/exec.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import type { SuiteResult } from "../sandbox/vitest-report.ts";
import type { TirionRequest, TirionResult } from "../tirion/tirion.ts";
import { buildDefensePrompt, createDefense, fixCommitMessage, parsePorcelain, scopeViolations } from "./defense.ts";

const ch = {
  chargeId: "abc123def456",
  claim: "parse('') throws",
  testPath: "test/night-court/a.test.ts",
  testCode: "TEST",
} as Charge;
const c = {} as Case;
const j = {} as Judgement;

describe("pure helpers", () => {
  it("parses porcelain output including renames and untracked files", () => {
    expect(parsePorcelain(" M src/a.ts\n?? test/night-court/a.test.ts\nR  old.ts -> src/new.ts\n")).toEqual([
      "src/a.ts",
      "test/night-court/a.test.ts",
      "src/new.ts",
    ]);
  });
  it("allows src/ and the charge's test only", () => {
    expect(scopeViolations(["src/a.ts", "test/night-court/a.test.ts", ".tirion/x"], ch.testPath)).toEqual([]);
    expect(scopeViolations(["package.json", "pnpm-lock.yaml", "test/other.test.ts", "src/ok.ts"], ch.testPath)).toEqual([
      "package.json",
      "pnpm-lock.yaml",
      "test/other.test.ts",
    ]);
  });
  it("builds the prompt and commit message from the contract wording", () => {
    expect(buildDefensePrompt(ch)).toContain("Make this failing test pass with a minimal fix in src/.");
    expect(buildDefensePrompt(ch)).toContain("don't run git");
    expect(fixCommitMessage("x", "id")).toBe("fix: x (Night Court id)");
  });
});

interface Scenario {
  mainPasses?: boolean;
  mainErrors?: boolean;
  newTestPasses?: number;
  baseline?: SuiteResult;
  after?: SuiteResult;
  status?: string;
  tamper?: boolean;
  tirionOk?: boolean;
  evalFixes?: Record<string, string>;
}

function setup(s: Scenario = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "nc-def-"));
  const calls: string[] = [];
  const suites = [s.baseline ?? { completed: true, total: 5, failed: ["f/x.test.ts :: old failure"] }, s.after ?? { completed: true, total: 6, failed: ["f/x.test.ts :: old failure"] }];
  const sandbox: Sandbox = {
    ensureClone: async () => undefined,
    checkout: async (sha) => void calls.push(`checkout ${sha}`),
    writeTestFile: (p, code) => {
      const full = path.join(dir, p);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, code);
    },
    runTest: async (sha, _f, o): Promise<EvidenceRun> => {
      calls.push(`runTest x${o.runs}`);
      const passes = o.runs === 1 ? (s.mainPasses ? 1 : 0) : (s.newTestPasses ?? 3);
      return { sha, variant: "default", runs: o.runs, passes, fails: o.runs - passes - (s.mainErrors && o.runs === 1 ? 1 : 0), errors: s.mainErrors && o.runs === 1 ? 1 : 0, durationMs: 1 };
    },
    runSuite: async () => {
      calls.push("runSuite");
      return suites.shift()!;
    },
  };
  const exec: ExecFn = async (cmd, args) => {
    const line = args.filter((a) => !a.startsWith("user.") && a !== "-c").join(" ");
    calls.push(`${cmd} ${line}`);
    let stdout = "";
    let code = 0;
    if (line.startsWith("remote get-url")) code = 1;
    if (line.startsWith("rev-parse")) stdout = "HEAD1\n";
    if (line.startsWith("status")) stdout = s.status ?? " M src/a.ts\n?? test/night-court/a.test.ts\n";
    if (line.startsWith("show --stat")) stdout = " src/a.ts | 2 +-\n";
    return { code, stdout, stderr: "", timedOut: false };
  };
  const reqs: TirionRequest[] = [];
  const tirion = async (req: TirionRequest): Promise<TirionResult> => {
    reqs.push(req);
    if (s.tamper) writeFileSync(path.join(dir, ch.testPath), "CHANGED");
    return { ok: s.tirionOk ?? true, text: "", json: {}, costUsd: 0.5, sessionId: "sess", exitCode: 0 };
  };
  const defend = createDefense({ sandbox, dir, forkUrl: "git@github.com:mtrx28/h3.git", exec, tirion, ...(s.evalFixes ? { evalFixes: s.evalFixes } : {}) });
  return { defend, calls, reqs };
}

const opts = { model: "m", budgetUsd: 1 };

describe("createDefense", () => {
  it("fixes: branch from fork main, test fails first, build mode, 3x + suite, local commit, gate PENDING", async () => {
    const { defend, calls, reqs } = setup();
    const r = await defend(ch, c, j, opts);
    expect(r).toMatchObject({ status: "fixed", gate: "PENDING", newTestPasses: true, suitePasses: true, branch: `night-court/${ch.chargeId}`, costUsd: 0.5, tirionSessionId: "sess" });
    expect(r.diffStat).toContain("src/a.ts");
    expect(reqs[0]).toMatchObject({ role: "defense", mode: "build", model: "m" });
    expect(reqs[0]!.prompt).toContain("Don't edit the test");
    const order = calls.join("\n");
    expect(order.indexOf("fetch fork main")).toBeLessThan(order.indexOf("checkout fork/main"));
    expect(order.indexOf("checkout -B night-court/abc123def456")).toBeGreaterThan(order.indexOf("checkout fork/main"));
    expect(order).toContain("runTest x3");
    expect(order).toContain("commit --message=fix: parse('') throws (Night Court abc123def456)");
    expect(order).not.toContain("push");
  });

  it("rejects a non-hex chargeId or an unsafe test path before touching git", async () => {
    const s = setup();
    await expect(s.defend({ ...ch, chargeId: "--force" } as Charge, c, j, opts)).rejects.toThrow(/hex id/);
    await expect(s.defend({ ...ch, testPath: "../../x.test.ts" } as Charge, c, j, opts)).rejects.toThrow(/unsafe test path/);
    expect(s.calls).toHaveLength(0);
  });

  it("commit message from a hostile claim is a single sanitised --message= argument", async () => {
    const s = setup();
    await s.defend({ ...ch, claim: "--amend\n\u001b[0m evil" } as Charge, c, j, opts);
    const line = s.calls.find((l) => l.includes("commit --message="))!;
    expect(line).toContain("--message=fix: amend evil (Night Court abc123def456)");
  });

  it("eval mode: branches from F^ (no fork main fetch) and reports the base branch and sha", async () => {
    const F = "f176b3595c45";
    const s = setup({ evalFixes: { abc1234: F } });
    const evalCase = { commit: { sha: "abc1234def" } } as Case;
    const r = await s.defend(ch, evalCase, j, opts);
    expect(r).toMatchObject({ status: "fixed", base: "night-court/eval-base-f176b35", baseSha: "HEAD1" });
    const order = s.calls.join("\n");
    expect(order).toContain(`checkout ${F}^`);
    expect(order).not.toContain("fetch fork main");
    expect(order).not.toContain("checkout fork/main");
  });

  it("non-eval cases still branch from fork main and carry no base", async () => {
    const s = setup({ evalFixes: { abc1234: "f176b3595c45" } });
    const r = await s.defend(ch, { commit: { sha: "9999999" } } as Case, j, opts);
    expect(r.base).toBeUndefined();
    expect(s.calls.join("\n")).toContain("checkout fork/main");
  });

  it("reports 'already fixed on main' when the test passes there, without calling Tirion", async () => {
    const { defend, reqs } = setup({ mainPasses: true });
    const r = await defend(ch, c, j, opts);
    expect(r).toMatchObject({ status: "no-gated-fix", note: "already fixed on main", gate: "NONE" });
    expect(reqs).toHaveLength(0);
  });

  it("refuses an erroring test on main, an edited test, and out-of-scope changes", async () => {
    expect((await setup({ mainErrors: true }).defend(ch, c, j, opts)).note).toContain("errors on current main");
    expect((await setup({ tamper: true }).defend(ch, c, j, opts)).note).toBe("the Defense edited the test");
    const scope = await setup({ status: " M package.json\n M src/a.ts\n" }).defend(ch, c, j, opts);
    expect(scope.note).toContain("package.json");
    expect((await setup({ status: "?? test/night-court/a.test.ts\n" }).defend(ch, c, j, opts)).note).toBe("no change under src/");
  });

  it("does not commit when Tirion fails, the test still fails, or the fix breaks another test", async () => {
    const failed = await setup({ tirionOk: false }).defend(ch, c, j, opts);
    expect(failed.note).toContain("tirion did not complete");
    expect(failed.costUsd).toBe(0.5);
    const still = await setup({ newTestPasses: 1 }).defend(ch, c, j, opts);
    expect(still).toMatchObject({ status: "no-gated-fix", newTestPasses: false });
    const broke = setup({ after: { completed: true, total: 6, failed: ["f/x.test.ts :: old failure", "f/y.test.ts :: new failure"] } });
    const r = await broke.defend(ch, c, j, opts);
    expect(r).toMatchObject({ status: "no-gated-fix", suitePasses: false, newTestPasses: true });
    expect(r.note).toContain("new failure");
    expect(broke.calls.join("\n")).not.toContain("commit");
  });

  it("does not blame the fix for failures that already existed on main, and rejects an incomplete suite", async () => {
    expect((await setup().defend(ch, c, j, opts)).suitePasses).toBe(true);
    const r = await setup({ after: { completed: false, total: 0, failed: [] } }).defend(ch, c, j, opts);
    expect(r.note).toBe("the full suite did not complete");
  });
});
