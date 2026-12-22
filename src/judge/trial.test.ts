import { describe, expect, it } from "vitest";
import type { Case, Charge, Judgement, Verdict } from "../contracts/types.ts";
import { ORACLE_FEEDBACK, RETRY_FEEDBACK, createTrial, retryFeedback, type TrialDeps } from "./trial.ts";

const c = { caseId: "c" } as Case;
const ch = { chargeId: "id", testCode: "old", costUsd: 0 } as Charge;
const j = (verdict: Verdict): Judgement => ({ chargeId: "id", verdict, onParent: [], onMerge: [], notes: [verdict] });

function setup(verdicts: Verdict[], extra: Partial<TrialDeps> = {}) {
  const queue = [...verdicts];
  const judged: string[] = [];
  const logs: string[] = [];
  const trial = createTrial({
    judge: async (x) => {
      judged.push(x.testCode);
      return j(queue.shift()!);
    },
    log: (_l, m) => logs.push(m),
    ...extra,
  });
  return { trial, judged, logs };
}

const revised = { ...ch, chargeId: "other", testCode: "new", costUsd: 0.1 } as Charge;

describe("createTrial", () => {
  it("re-prompts once after an acquittal and re-judges, keeping the chargeId", async () => {
    const feedback: string[] = [];
    const { trial, judged, logs } = setup(["acquitted", "mistrial-flaky"], {
      reprosecute: async (_ch, _c, f) => {
        feedback.push(f);
        return revised;
      },
    });
    const out = await trial(ch, c);
    expect(feedback).toEqual([RETRY_FEEDBACK]);
    expect(judged).toEqual(["old", "new"]);
    expect(out.verdict).toBe("mistrial-flaky");
    expect(out.revisedCharge).toMatchObject({ chargeId: "id", testCode: "new" });
    expect(out.costUsd).toBeCloseTo(0.1);
    expect(out.notes).toContain("prosecutor retry (1 of 1) after acquittal");
    expect(logs[0]).toContain("re-prompting");
  });

  it("retries once after dismissed-oracle, passing the parent's failure output", async () => {
    const feedback: string[] = [];
    const dismissed = { ...j("dismissed-oracle"), onParent: [{ sha: "p", variant: "default" as const, runs: 5, passes: 0, fails: 5, errors: 0, durationMs: 1, detail: "AssertionError: expected 200" }] };
    const queue = [dismissed, j("convicted")];
    const trial = createTrial({
      judge: async () => queue.shift()!,
      reprosecute: async (_ch, _c, f) => (feedback.push(f), revised),
    });
    const out = await trial(ch, c);
    expect(out.verdict).toBe("convicted");
    expect(feedback[0]).toContain("must PASS on the parent and FAIL on the merge");
    expect(feedback[0]).toContain("AssertionError: expected 200");
    expect(out.notes).toContain("prosecutor retry (1 of 1) after dismissed-oracle");
    expect(retryFeedback(j("mistrial-env"))).toBeUndefined();
    expect(retryFeedback(j("dismissed-oracle"))).toBe(ORACLE_FEEDBACK);
  });

  it("never retries twice: a second acquittal stays acquitted", async () => {
    let calls = 0;
    const { trial } = setup(["acquitted", "acquitted"], {
      reprosecute: async () => {
        calls++;
        return revised;
      },
    });
    expect((await trial(ch, c)).verdict).toBe("acquitted");
    expect(calls).toBe(1);
  });

  it("keeps the acquittal when the retry gives nothing or the assessor rejects it", async () => {
    const none = setup(["acquitted"], { reprosecute: async () => undefined });
    expect((await none.trial(ch, c)).notes.at(-1)).toContain("no usable test");
    const rej = setup(["acquitted"], {
      reprosecute: async () => revised,
      assess: async () => ({ chargeId: "id", accepted: false, reasons: ["R1"], costUsd: 0 }),
    });
    const out = await rej.trial(ch, c);
    expect(out.verdict).toBe("acquitted");
    expect(rej.judged).toEqual(["old"]);
    expect(out.notes.at(-1)).toContain("R1");
  });

  it("runs the intent gate on convictions only, including after a retry", async () => {
    const seen: string[] = [];
    const intent = async (x: Judgement, used: Charge) => {
      seen.push(used.testCode);
      return { ...x, verdict: "intent-unclear" as const };
    };
    const direct = setup(["convicted"], { intent });
    expect((await direct.trial(ch, c)).verdict).toBe("intent-unclear");
    const retried = setup(["acquitted", "convicted"], { reprosecute: async () => revised, intent });
    const out = await retried.trial(ch, c);
    expect(out.verdict).toBe("intent-unclear");
    expect(out.revisedCharge?.testCode).toBe("new");
    expect(seen).toEqual(["old", "new"]);
    const withOracle = setup(["convicted"], { intent: async (x, used) => ({ ...x, revisedCharge: { ...used, oracle: { source: "commit-message", ref: "F" } } }) });
    expect((await withOracle.trial(ch, c)).revisedCharge?.oracle).toEqual({ source: "commit-message", ref: "F" });
    const other = setup(["mistrial-env"], { intent });
    await other.trial(ch, c);
    expect(seen).toHaveLength(2);
  });
});
