import { describe, expect, it } from "vitest";
import type { Case, CommitRef } from "../contracts/types.ts";
import {
  budgetExhausted,
  buildSummary,
  caseStepId,
  describeResume,
  emptyCaseResult,
  freezeDocket,
  newState,
  parseStepId,
  resumePosition,
  stepList,
} from "./plan.ts";

const commit = (sha: string, mergedAt: string): CommitRef => ({
  repo: "target",
  sha,
  parentSha: `${sha}-parent`,
  author: "a",
  message: "m",
  filesChanged: ["f.ts"],
  additions: 1,
  deletions: 1,
  mergedAt,
});

describe("stepList", () => {
  it("has only setup steps before the case list exists", () => {
    expect(stepList(undefined)).toEqual(["clerk", "ranker"]);
  });

  it("lists deterministic case steps in order, then the reporter", () => {
    const steps = stepList(2);
    expect(steps).toHaveLength(2 + 2 * 5 + 1);
    expect(steps.slice(2, 7)).toEqual([
      "case:1:prosecutor",
      "case:1:assessor",
      "case:1:judge",
      "case:1:defense",
      "case:1:bailiff",
    ]);
    expect(steps.at(-1)).toBe("reporter");
    expect(stepList(2)).toEqual(steps);
  });

  it("builds and parses step ids", () => {
    expect(caseStepId(3, "defense")).toBe("case:3:defense");
    expect(parseStepId("case:3:defense")).toEqual({ caseNumber: 3, stage: "defense" });
    expect(parseStepId("clerk")).toEqual({ stage: "clerk" });
  });
});

describe("resumePosition", () => {
  const steps = stepList(2);

  it("starts at the first step with nothing done", () => {
    expect(resumePosition(steps, {})).toEqual({ stepId: "clerk" });
  });

  it("continues at the same case and step", () => {
    const done = Object.fromEntries(steps.slice(0, 5).map((s) => [s, "t"]));
    const pos = resumePosition(steps, done)!;
    expect(pos).toEqual({ stepId: "case:1:defense", caseNumber: 1 });
    expect(describeResume(pos)).toBe("resumed at case 1, step case:1:defense");
  });

  it("describes a non-case step and a finished night", () => {
    expect(describeResume({ stepId: "ranker" })).toBe("resumed at step ranker");
    expect(resumePosition(steps, Object.fromEntries(steps.map((s) => [s, "t"])))).toBeUndefined();
  });
});

describe("freezeDocket", () => {
  it("keeps exact SHAs and drops commits merged after until", () => {
    const commits = [
      commit("a", "2026-12-21T10:00:00Z"),
      commit("b", "2026-12-21T23:00:00Z"),
      commit("c", "2026-12-21T09:00:00Z"),
    ];
    const frozen = freezeDocket(commits, "2026-12-21T00:00:00Z", "2026-12-21T12:00:00Z");
    expect(frozen.commits.map((c) => c.sha)).toEqual(["a", "c"]);
    expect(frozen.commits[0]).toEqual(commits[0]);
    expect(frozen.until).toBe("2026-12-21T12:00:00Z");
  });

  it("is not affected by later changes to the input", () => {
    const commits = [commit("a", "2026-12-21T10:00:00Z")];
    const frozen = freezeDocket(commits, "s", "2026-12-21T12:00:00Z");
    commits[0]!.sha = "changed";
    expect(frozen.commits[0]!.sha).toBe("a");
  });
});

describe("budgetExhausted", () => {
  it("is true once spend reaches the budget", () => {
    expect(budgetExhausted(4.99, 5)).toBe(false);
    expect(budgetExhausted(5, 5)).toBe(true);
    expect(budgetExhausted(0, 0)).toBe(true);
  });
});

describe("buildSummary", () => {
  it("builds the funnel and marks resumed nights as touched", () => {
    const c = { caseId: "target:a", commit: commit("a", "2026-12-21T10:00:00Z") } as Case;
    const c2 = { caseId: "target:b", commit: commit("b", "2026-12-21T10:00:00Z") } as Case;
    const state = newState("n", "2026-12-21T00:00:00Z", 5);
    state.cases = [c, c2];
    state.spentUsd = 0.5;
    state.results[c.caseId] = {
      charges: [{ chargeId: "x1" } as never],
      assessments: [{ chargeId: "x1", accepted: true, reasons: [], costUsd: 0 }],
      judgements: [{ chargeId: "x1", verdict: "convicted", onParent: [], onMerge: [], notes: [] }],
      fixes: [{ chargeId: "x1", status: "fixed" } as never],
      prs: [{ key: "target:a:x1", number: 1, url: "u", draft: true }],
    };
    const s = buildSummary(state, "2026-12-21T06:00:00Z");
    expect(s.entries).toHaveLength(2);
    expect(s.entries[0]!.pr?.number).toBe(1);
    expect(s.entries[1]!.charge).toBeUndefined();
    expect(s.funnel).toEqual({ filed: 1, assessorRejected: 0, dismissed: 0, mistrials: 0, proven: 1, fixed: 1 });
    expect(s.untouched).toBe(true);
    expect(s.costUsd).toBe(0.5);
    state.resumes.push({ at: "t", caseId: "target:a", step: "case:1:judge" });
    expect(buildSummary(state, "e").untouched).toBe(false);
  });

  it("counts rejected, dismissed and mistrial charges", () => {
    const c = { caseId: "target:a" } as Case;
    const state = newState("n", "t", 5);
    state.cases = [c];
    state.results[c.caseId] = {
      charges: [{ chargeId: "r" } as never, { chargeId: "d" } as never, { chargeId: "m" } as never],
      assessments: [{ chargeId: "r", accepted: false, reasons: ["R1"], costUsd: 0 }],
      judgements: [
        { chargeId: "d", verdict: "acquitted", onParent: [], onMerge: [], notes: [] },
        { chargeId: "m", verdict: "mistrial-budget", onParent: [], onMerge: [], notes: [] },
      ],
      fixes: [],
      prs: [],
    };
    expect(buildSummary(state, "e").funnel).toEqual({
      filed: 3,
      assessorRejected: 1,
      dismissed: 1,
      mistrials: 1,
      proven: 0,
      fixed: 0,
    });
  });

  it("shows a provider failure while prosecuting as mistrial-env, not as silence", () => {
    const a = { caseId: "target:a" } as Case;
    const b = { caseId: "target:b" } as Case;
    const state = newState("n", "t", 5);
    state.cases = [a, b];
    state.results[a.caseId] = { ...emptyCaseResult(), prosecutionFailure: "provider-error" };
    state.results[b.caseId] = { ...emptyCaseResult(), prosecutionFailure: "invalid-json" };
    const s = buildSummary(state, "e");
    expect(s.entries[0]!.mistrial?.verdict).toBe("mistrial-env");
    expect(s.entries[1]!.mistrial).toBeUndefined();
    expect(s.funnel.mistrials).toBe(1);
  });
});
