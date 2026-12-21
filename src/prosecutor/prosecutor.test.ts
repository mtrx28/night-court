import { describe, expect, it } from "vitest";
import type { Case, Charge } from "../contracts/types.ts";
import type { ExecFn } from "../sandbox/exec.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import type { TirionRequest, TirionResult } from "../tirion/tirion.ts";
import {
  buildPrompt,
  computeChargeId,
  createProsecutor,
  excerpt,
  fencedBlock,
  parseCharges,
  truncateDiff,
} from "./prosecutor.ts";

describe("fencedBlock", () => {
  it("extracts fenced content with or without a json tag", () => {
    expect(fencedBlock('x ```json\n{"a":1}\n``` y')).toBe('{"a":1}');
    expect(fencedBlock("```\n{}\n```")).toBe("{}");
  });
  it("is undefined without a complete fence", () => {
    expect(fencedBlock("no fence")).toBeUndefined();
    expect(fencedBlock("``` open only")).toBeUndefined();
  });
});

const PARENT = "a".repeat(40);
const good = {
  claim: "parse('') now throws",
  oracle: { source: "parent", ref: "ignored" },
  testPath: "test/night-court/a.test.ts",
  testCode: "import { it } from 'vitest'; it('x', () => {});",
};

describe("computeChargeId", () => {
  it("is 12 hex chars and depends on every input", () => {
    const id = computeChargeId("c", "regression", "t", "claim");
    expect(id).toMatch(/^[0-9a-f]{12}$/);
    expect(computeChargeId("c", "regression", "t", "other")).not.toBe(id);
    expect(computeChargeId("d", "regression", "t", "claim")).not.toBe(id);
  });
});

describe("truncateDiff and excerpt", () => {
  it("leaves small input alone", () => {
    expect(truncateDiff("abc", 10)).toBe("abc");
    expect(excerpt("a\nb", 5)).toBe("a\nb");
  });
  it("cuts at a file boundary and says so", () => {
    const diff = `diff --git a/x b/x\n${"+x\n".repeat(10)}\ndiff --git a/y b/y\n${"+y\n".repeat(50)}`;
    const out = truncateDiff(diff, 60);
    expect(out).toContain("diff --git a/x");
    expect(out).not.toContain("diff --git a/y");
    expect(out).toContain("diff truncated");
  });
  it("cuts mid-file when there is no boundary", () => {
    expect(truncateDiff("z".repeat(100), 10)).toContain("diff truncated");
  });
  it("limits excerpt lines", () => {
    const out = excerpt("1\n2\n3\n4", 2);
    expect(out).toContain("1\n2");
    expect(out).toContain("2 more lines");
  });
});

describe("buildPrompt", () => {
  it("contains the rule, diff, tests and the JSON shape", () => {
    const p = buildPrompt({
      message: "fix: thing",
      diff: "DIFFTEXT",
      maxCharges: 2,
      parentSha: PARENT,
      testExcerpts: [{ path: "test/a.test.ts", text: "EXCERPT" }],
    });
    for (const s of ["PASS on the parent", "DIFFTEXT", "EXCERPT", "fix: thing", PARENT, "test/night-court/", "up to 2"]) {
      expect(p).toContain(s);
    }
    expect(buildPrompt({ message: "m", diff: "d", maxCharges: 1, parentSha: PARENT, testExcerpts: [] })).toContain(
      "no existing test file",
    );
  });
});

describe("parseCharges", () => {
  const wrap = (o: unknown) => JSON.stringify({ charges: o });
  it("accepts strict JSON, forces the parent oracle and keeps one claim line", () => {
    const r = parseCharges(wrap([{ ...good, claim: "line one\nline two" }]), PARENT, 2);
    expect(r).toMatchObject({ ok: true });
    if (r.ok) {
      expect(r.charges[0]!.claim).toBe("line one");
      expect(r.charges[0]!.oracle).toEqual({ source: "parent", ref: PARENT });
    }
  });
  it("accepts fenced JSON, prose around it and a bare array", () => {
    expect(parseCharges("```json\n" + wrap([good]) + "\n```", PARENT, 2).ok).toBe(true);
    expect(parseCharges("Here you go: " + wrap([good]) + " done", PARENT, 2).ok).toBe(true);
    expect(parseCharges(JSON.stringify([good]), PARENT, 2).ok).toBe(true);
  });
  it("respects maxCharges", () => {
    const r = parseCharges(wrap([good, good, good]), PARENT, 2);
    expect(r.ok && r.charges.length).toBe(2);
  });
  it("treats an empty list as valid", () => {
    expect(parseCharges(wrap([]), PARENT, 2)).toEqual({ ok: true, charges: [] });
  });
  it("skips bad items but fails when none is usable", () => {
    const mixed = parseCharges(wrap([null, 5, { claim: "x" }, good]), PARENT, 3);
    expect(mixed.ok && mixed.charges.length).toBe(1);
    expect(parseCharges(wrap([{ claim: "x" }]), PARENT, 2).ok).toBe(false);
  });
  it("rejects non-JSON and the wrong shape", () => {
    expect(parseCharges("sorry", PARENT, 2).ok).toBe(false);
    expect(parseCharges('{"foo":1}', PARENT, 2).ok).toBe(false);
    expect(parseCharges("null", PARENT, 2).ok).toBe(false);
  });
});

describe("prosecute", () => {
  const c = {
    caseId: "target:abc",
    commit: {
      repo: "target",
      sha: "abc1234",
      parentSha: PARENT,
      message: "fix: m",
      filesChanged: ["src/utils/body.ts", "docs/readme.md", "test/body.test.ts"],
    },
    budgetUsd: 1,
  } as unknown as Case;

  const checkouts: string[] = [];
  const sandbox = { checkout: async (s: string) => void checkouts.push(s) } as unknown as Sandbox;
  const exec: ExecFn = (_cmd, args) => {
    const out = args[0] === "show" ? "diff --git a/src/utils/body.ts b/src/utils/body.ts\n+x\n" : "";
    return Promise.resolve({ code: 0, stdout: out, stderr: "", timedOut: false });
  };
  const tr = (over: Partial<TirionResult>): TirionResult => ({
    ok: true,
    text: "",
    json: {},
    costUsd: 0.02,
    sessionId: "s1",
    exitCode: 0,
    ...over,
  });
  const okText = JSON.stringify({ charges: [good, { ...good, claim: "second", testPath: "test/night-court/b.test.ts" }] });

  it("files charges from the merge checkout, in ask mode, with cost and session", async () => {
    const reqs: TirionRequest[] = [];
    const prosecute = createProsecutor({
      sandbox,
      dir: ".",
      exec,
      tirion: (req) => (reqs.push(req), Promise.resolve(tr({ text: okText }))),
    });
    const charges = await prosecute(c, { model: "m1", budgetUsd: 1 });
    expect(checkouts).toContain("abc1234");
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({ mode: "ask", role: "prosecutor", model: "m1" });
    expect(reqs[0]!.prompt).toContain("diff --git a/src/utils/body.ts");
    expect(charges).toHaveLength(2);
    expect(charges[0]).toMatchObject({
      kind: "regression",
      caseId: "target:abc",
      model: "m1",
      tirionSessionId: "s1",
      oracle: { source: "parent", ref: PARENT },
    });
    expect(charges[0]!.chargeId).toBe(computeChargeId("target:abc", "regression", good.testPath, good.claim));
    expect(charges.reduce((s, x) => s + x.costUsd, 0)).toBeCloseTo(0.02);
  });

  it("defaults to 2 charges", async () => {
    const many = JSON.stringify({ charges: [good, good, good, good] });
    const prosecute = createProsecutor({ sandbox, dir: ".", exec, tirion: () => Promise.resolve(tr({ text: many })) });
    expect(await prosecute(c, { model: "m", budgetUsd: 1 })).toHaveLength(2);
  });

  it("retries once on invalid JSON, then succeeds", async () => {
    const answers = ["nope", okText];
    const prompts: string[] = [];
    const prosecute = createProsecutor({
      sandbox,
      dir: ".",
      exec,
      tirion: (req) => (prompts.push(req.prompt), Promise.resolve(tr({ text: answers.shift()! }))),
    });
    const charges = await prosecute(c, { model: "m", budgetUsd: 1 });
    expect(charges).toHaveLength(2);
    expect(prompts[1]).toContain("not valid");
    expect(charges.reduce((s, x) => s + x.costUsd, 0)).toBeCloseTo(0.04);
  });

  it("returns [] and reports invalid-json after the retry", async () => {
    const fails: string[] = [];
    const logs: string[] = [];
    let calls = 0;
    const prosecute = createProsecutor({
      sandbox,
      dir: ".",
      exec,
      tirion: () => (calls++, Promise.resolve(tr({ text: "nope" }))),
      log: (level, msg) => logs.push(`${level}:${msg}`),
    });
    expect(await prosecute(c, { model: "m", budgetUsd: 1, onFailure: (f) => fails.push(f) })).toEqual([]);
    expect(calls).toBe(2);
    expect(fails).toEqual(["invalid-json"]);
    expect(logs.at(-1)).toContain("invalid after retry");
  });

  it("treats a not-ok tirion run as invalid and stops retrying when the budget is spent", async () => {
    const fails: string[] = [];
    let calls = 0;
    const prosecute = createProsecutor({
      sandbox,
      dir: ".",
      exec,
      tirion: () => (calls++, Promise.resolve(tr({ ok: false, reason: "timeout", costUsd: 0.5 }))),
    });
    await prosecute(c, { model: "m", budgetUsd: 0.1, onFailure: (f) => fails.push(f) });
    expect(calls).toBe(1);
    expect(fails).toEqual(["invalid-json"]);
  });

  it("reports provider-error without retrying", async () => {
    const fails: string[] = [];
    let calls = 0;
    const logs: string[] = [];
    const prosecute = createProsecutor({
      sandbox,
      dir: ".",
      exec,
      tirion: () => (calls++, Promise.resolve(tr({ ok: false, reason: "provider-error", costUsd: 0 }))),
      log: (level, msg) => logs.push(`${level}:${msg}`),
    });
    expect(await prosecute(c, { model: "m", budgetUsd: 1, onFailure: (f) => fails.push(f) })).toEqual([]);
    expect(calls).toBe(1);
    expect(fails).toEqual(["provider-error"]);
    expect(logs[0]).toContain("error:provider failure");
  });

  it("returns [] quietly when the model finds nothing", async () => {
    const fails: string[] = [];
    const prosecute = createProsecutor({
      sandbox,
      dir: ".",
      exec,
      tirion: () => Promise.resolve(tr({ text: '{"charges":[]}' })),
    });
    expect(await prosecute(c, { model: "m", budgetUsd: 1, onFailure: (f) => fails.push(f) })).toEqual([]);
    expect(fails).toEqual([]);
  });

  it("retry re-files one test with the Judge feedback, keeping the chargeId", async () => {
    const reqs: TirionRequest[] = [];
    const replacement = JSON.stringify({ charges: [{ ...good, claim: "better claim", testCode: "NEW CODE" }, good] });
    const prosecute = createProsecutor({
      sandbox,
      dir: ".",
      exec,
      tirion: (req) => (reqs.push(req), Promise.resolve(tr({ text: replacement, costUsd: 0.07 }))),
    });
    const prev = { chargeId: "keep", claim: "old", testPath: good.testPath, testCode: "OLD CODE" } as Charge;
    const out = await prosecute.retry(prev, c, "your test passed on the merge commit", { model: "m" });
    expect(out).toMatchObject({ chargeId: "keep", claim: "better claim", testCode: "NEW CODE", costUsd: 0.07 });
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.prompt).toContain("OLD CODE");
    expect(reqs[0]!.prompt).toContain("your test passed on the merge commit");
    expect(reqs[0]).toMatchObject({ mode: "ask", role: "prosecutor" });
  });

  it("retry gives undefined when Tirion fails or answers nothing usable", async () => {
    const prev = { chargeId: "keep", testPath: good.testPath, testCode: "x" } as Charge;
    const failing = createProsecutor({ sandbox, dir: ".", exec, tirion: () => Promise.resolve(tr({ ok: false })) });
    expect(await failing.retry(prev, c, "f", { model: "m" })).toBeUndefined();
    const empty = createProsecutor({ sandbox, dir: ".", exec, tirion: () => Promise.resolve(tr({ text: '{"charges":[]}' })) });
    expect(await empty.retry(prev, c, "f", { model: "m" })).toBeUndefined();
  });
});
