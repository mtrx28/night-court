import { describe, expect, it } from "vitest";
import type { Case, Charge, Judgement } from "../contracts/types.ts";
import type { TirionRequest, TirionResult } from "../tirion/tirion.ts";
import {
  buildIntentPrompt,
  createIntentGate,
  decideIntent,
  evalFixFor,
  describesBehaviour,
  deterministicIntent,
  intentQuestion,
  parseIntentAnswer,
} from "./intent.ts";

const unknown = { candidate: "unknown" as const, reason: "r" };
const intended = { candidate: "intended" as const, reason: "commit type fix" };

describe("deterministicIntent", () => {
  it("treats fix, feat and revert as candidate intended", () => {
    for (const t of ["fix", "feat(x)", "revert"]) {
      expect(deterministicIntent("c", `${t}: something`).candidate).toBe("intended");
    }
  });
  it("treats refactor-like types as unknown", () => {
    for (const t of ["refactor", "perf", "chore", "build"]) {
      expect(deterministicIntent("parse empty input throws", `${t}: tidy`).candidate).toBe("unknown");
    }
  });
  it("lets a message that describes the behaviour override the type", () => {
    const d = deterministicIntent("parse('') now throws on empty input", "refactor: parse throws on empty input");
    expect(d.candidate).toBe("intended");
  });
  it("uses the PR body too", () => {
    expect(describesBehaviour("header casing lowercased", "chore: x", "Headers are now lowercased, casing normalised")).toBe(true);
    expect(describesBehaviour("header casing lowercased", "chore: x")).toBe(false);
  });
});

describe("parseIntentAnswer", () => {
  it("accepts true, false and unclear, even inside prose", () => {
    expect(parseIntentAnswer('{"intended": true, "reason": "stated"}')).toEqual({ intended: true, reason: "stated" });
    expect(parseIntentAnswer('ok {"intended": false, "reason": "x"} done')?.intended).toBe(false);
    expect(parseIntentAnswer('{"intended": "unclear"}')).toEqual({ intended: "unclear", reason: "no reason given" });
  });
  it("rejects anything else", () => {
    expect(parseIntentAnswer("nope")).toBeUndefined();
    expect(parseIntentAnswer('{"intended": "yes"}')).toBeUndefined();
    expect(parseIntentAnswer("{bad json}")).toBeUndefined();
  });
});

describe("decideIntent", () => {
  it("only an uncontradicted intended:false stays convicted", () => {
    expect(decideIntent(unknown, { intended: false, reason: "r" }).outcome).toBe("unintended");
    expect(decideIntent(intended, { intended: false, reason: "r" }).outcome).toBe("unclear");
  });
  it("intended and unclear answers become questions", () => {
    expect(decideIntent(unknown, { intended: true, reason: "r" }).outcome).toBe("intended");
    expect(decideIntent(unknown, { intended: "unclear", reason: "r" }).outcome).toBe("unclear");
  });
  it("falls back to the deterministic candidate when the model failed", () => {
    expect(decideIntent(intended, undefined).outcome).toBe("intended");
    expect(decideIntent(unknown, undefined).outcome).toBe("unclear");
  });
});

describe("intentQuestion", () => {
  it("uses the two morning wordings and none for unintended", () => {
    expect(intentQuestion("unclear", "abcdef1234", "claim", "r")).toBe(
      "abcdef1: claim. The commit message doesn't clearly say so. Intended?",
    );
    expect(intentQuestion("intended", "abcdef1234", "claim", "why")).toBe("abcdef1: claim. Looks intended (why); confirm?");
    expect(intentQuestion("unintended", "abcdef1234", "claim", "why")).toBeUndefined();
  });
});

describe("buildIntentPrompt", () => {
  it("carries claim, message, diff and the strict JSON shape", () => {
    const p = buildIntentPrompt({ claim: "CLAIM", message: "MSG", diff: "DIFF", hint: unknown });
    for (const s of ["CLAIM", "MSG", "DIFF", "(none)", '"intended"']) expect(p).toContain(s);
  });
});

const c = {
  caseId: "target:abc1234567",
  commit: { sha: "abc1234567", message: "refactor: tidy", filesChanged: [] },
} as unknown as Case;
const ch = { chargeId: "id", claim: "parse('') throws" } as Charge;
const convicted: Judgement = { chargeId: "id", verdict: "convicted", onParent: [], onMerge: [], notes: ["n"] };

function gate(text: string, ok = true) {
  const seen: TirionRequest[] = [];
  const g = createIntentGate({
    tirion: async (req) => {
      seen.push(req);
      return { ok, text, json: {}, costUsd: 0.02, sessionId: "s", exitCode: 0 } satisfies TirionResult;
    },
    diff: async () => "DIFF",
    cwd: ".",
    model: "m",
  });
  return { g, seen };
}

describe("eval oracle (B:F)", () => {
  const B = "abc1234567";
  const F = "f176b3595c45";
  it("keeps a fix-typed conviction on B convicted as UNINTENDED, with oracle F, without calling the model", async () => {
    const seen: TirionRequest[] = [];
    const g = createIntentGate({
      tirion: async (req) => (seen.push(req), { ok: true, text: '{"intended": true, "reason":"x"}', json: {}, costUsd: 1, sessionId: "s", exitCode: 0 }),
      diff: async () => "D",
      cwd: ".",
      model: "m",
      evalFixes: { [B]: F },
    });
    const fixTyped = { ...c, commit: { ...c.commit, message: "fix: normalize" } } as Case;
    const j = await g(convicted, ch, fixTyped);
    expect(j.verdict).toBe("convicted");
    expect(j.question).toBeUndefined();
    expect(j.notes.at(-1)).toContain("behaviour later restored upstream by f176b35");
    expect(j.revisedCharge?.oracle).toEqual({ source: "commit-message", ref: F });
    expect(seen).toHaveLength(0);
  });
  it("does not affect other commits", async () => {
    const { g } = gate('{"intended": true, "reason": "r"}');
    expect((await g(convicted, ch, c)).verdict).toBe("intent-unclear");
  });
  it("evalFixFor matches by sha prefix either way", () => {
    expect(evalFixFor({ [B]: F }, `${B}ffff`)).toBe(F);
    expect(evalFixFor({ [B]: F }, "abc12")).toBe(F);
    expect(evalFixFor({ [B]: F }, "zzz")).toBeUndefined();
    expect(evalFixFor(undefined, B)).toBeUndefined();
  });
});

describe("createIntentGate", () => {
  it("keeps a refactor convicted when the model says unintended, and records the decision", async () => {
    const { g, seen } = gate('{"intended": false, "reason": "pure refactor"}');
    const j = await g(convicted, ch, c);
    expect(j.verdict).toBe("convicted");
    expect(j.notes.at(-1)).toContain("intent gate: unintended");
    expect(j.costUsd).toBeCloseTo(0.02);
    expect(seen[0]).toMatchObject({ mode: "ask", model: "m" });
  });
  it("turns an intended answer into a question", async () => {
    const j = await gate('{"intended": true, "reason": "message says so"}').g(convicted, ch, c);
    expect(j.verdict).toBe("intent-unclear");
    expect(j.question).toBe("abc1234: parse('') throws. Looks intended (message says so); confirm?");
  });
  it("turns a failed call into the unclear question (safe default)", async () => {
    const j = await gate("garbage", false).g(convicted, ch, c);
    expect(j.verdict).toBe("intent-unclear");
    expect(j.question).toContain("Intended?");
  });
  it("passes other verdicts through untouched", async () => {
    const { g, seen } = gate("");
    const acquitted = { ...convicted, verdict: "acquitted" as const };
    expect(await g(acquitted, ch, c)).toBe(acquitted);
    expect(seen).toHaveLength(0);
  });
});
