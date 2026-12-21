import type { EvidenceRun, Verdict } from "../contracts/types.ts";

export const MIN_RUNS = 5;

export interface VerdictResult {
  verdict: Verdict;
  notes: string[];
}

type Side = "pass" | "fail" | "mixed" | "error" | "short" | "none";

/** Collapse all runs of one variant on one commit into a single state. */
function sideState(runs: EvidenceRun[], variant: EvidenceRun["variant"]): Side {
  const rs = runs.filter((r) => r.variant === variant);
  if (rs.length === 0) return "none";
  const total = rs.reduce((n, r) => n + r.runs, 0);
  const passes = rs.reduce((n, r) => n + r.passes, 0);
  const fails = rs.reduce((n, r) => n + r.fails, 0);
  const errors = rs.reduce((n, r) => n + r.errors, 0);
  if (errors > 0) return "error";
  if (total < MIN_RUNS) return "short";
  if (passes === total) return "pass";
  if (fails === total) return "fail";
  return "mixed";
}

const VARIANTS: EvidenceRun["variant"][] = ["default", "shuffled", "tz"];

/**
 * Pure verdict for a regression charge (the parent commit is the oracle).
 * Order of checks: env errors, incomplete evidence, flakiness, bad oracle, then pass/fail on merge.
 */
export function decideVerdict(onParent: EvidenceRun[], onMerge: EvidenceRun[]): VerdictResult {
  const parent = Object.fromEntries(VARIANTS.map((v) => [v, sideState(onParent, v)])) as Record<
    EvidenceRun["variant"],
    Side
  >;
  const merge = Object.fromEntries(VARIANTS.map((v) => [v, sideState(onMerge, v)])) as Record<
    EvidenceRun["variant"],
    Side
  >;
  const all = [...Object.values(parent), ...Object.values(merge)];

  if (all.includes("error")) {
    return { verdict: "mistrial-env", notes: ["test crashed, timed out or failed to load"] };
  }
  if (all.includes("short")) {
    return { verdict: "mistrial-env", notes: [`fewer than ${MIN_RUNS} runs in a variant`] };
  }
  if (parent.default === "none") {
    return { verdict: "mistrial-env", notes: ["no default-variant runs on the parent"] };
  }
  if (all.includes("mixed")) {
    return { verdict: "mistrial-flaky", notes: ["mixed pass/fail results within a variant"] };
  }
  if (parent.default === "fail") {
    return { verdict: "dismissed-assessor", notes: ["test fails on the parent: no oracle"] };
  }
  // Any later parent variant that disagrees with the default parent is order/TZ dependence.
  for (const v of ["shuffled", "tz"] as const) {
    if (parent[v] === "fail") {
      return { verdict: "mistrial-flaky", notes: [`passes on parent by default but fails with ${v}`] };
    }
  }
  if (merge.default === "none") {
    return { verdict: "mistrial-env", notes: ["no default-variant runs on the merge"] };
  }
  if (merge.default === "pass") {
    if (merge.shuffled === "fail" || merge.tz === "fail") {
      return { verdict: "mistrial-flaky", notes: ["merge result depends on order or timezone"] };
    }
    return { verdict: "acquitted", notes: ["test passes on the merge"] };
  }
  // merge.default === "fail"
  if (merge.shuffled === "none") {
    return { verdict: "mistrial-env", notes: ["no shuffled-variant runs on the merge"] };
  }
  if (merge.shuffled === "pass" || merge.tz === "pass") {
    return { verdict: "mistrial-flaky", notes: ["merge failure not stable under shuffle or timezone"] };
  }
  return { verdict: "convicted", notes: ["passes on parent, fails on merge, stable under variants"] };
}
