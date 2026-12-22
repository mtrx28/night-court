import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Case, Charge, DocketEntry, EvidenceRun, Judgement, NightSummary, Verdict } from "../contracts/types.ts";
import { classify, evidenceLine, formatDay, formatDuration, renderDocket, writeDocketFiles } from "./reporter.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const kase = (n: number): Case =>
  ({
    caseId: `target:sha${n}000000`,
    commit: { sha: `sha${n}000000`, parentSha: `par${n}000000`, repo: "target", filesChanged: [`src/f${n}.ts`], message: "x" },
  }) as Case;
const charge = (n: number): Charge => ({ chargeId: `ch${n}`, claim: `claim ${n}`, testPath: `test/night-court/${n}.test.ts` }) as Charge;
const run = (variant: EvidenceRun["variant"], passes: number): EvidenceRun => ({ sha: "s", variant, runs: 5, passes, fails: 5 - passes, errors: 0, durationMs: 1 });
const judged = (n: number, verdict: Verdict, extra: Partial<Judgement> = {}): Judgement => ({
  chargeId: `ch${n}`,
  verdict,
  onParent: [run("default", 5)],
  onMerge: [run("default", 0)],
  notes: [`note ${verdict}`],
  ...extra,
});
const entry = (n: number, verdict: Verdict, extra: Partial<DocketEntry> = {}): DocketEntry => ({
  case: kase(n),
  charge: charge(n),
  judgement: judged(n, verdict),
  ...extra,
});

const fixedEntry = entry(1, "convicted", {
  fix: { chargeId: "ch1", status: "fixed", branch: "night-court/ch1", diffStat: "", suitePasses: true, newTestPasses: true, gate: "OK", model: "m", costUsd: 1 },
  pr: { key: "k", number: 12, url: "https://github.com/mtrx28/h3/pull/12", draft: false },
});

function summary(entries: DocketEntry[], extra: Partial<NightSummary> = {}): NightSummary {
  return {
    nightId: "2026-12-22",
    startedAt: "2026-12-22T17:00:00Z",
    endedAt: "2026-12-23T00:12:00Z",
    untouched: true,
    resumes: [],
    entries,
    funnel: { filed: 8, assessorRejected: 2, dismissed: 3, mistrials: 1, proven: 2, fixed: 1 },
    costUsd: 3,
    ...extra,
  };
}

describe("formatting", () => {
  it("formats day and duration", () => {
    expect(formatDay("2026-12-23T00:12:00Z")).toBe("WED 23 DEC");
    expect(formatDuration("2026-12-22T17:00:00Z", "2026-12-23T00:12:00Z")).toBe("7h12m");
  });
  it("summarises evidence runs", () => {
    expect(evidenceLine("merge", [])).toBe("merge: not run");
    expect(evidenceLine("merge", [run("default", 3), { ...run("shuffled", 0), errors: 1 }])).toBe("merge: default 3/5 pass; shuffled 0/5 pass, 1 error");
  });
});

describe("classify", () => {
  it("puts each entry in exactly one bucket", () => {
    const k = classify([
      fixedEntry,
      entry(2, "convicted", { fix: { ...fixedEntry.fix!, status: "no-gated-fix" } }),
      entry(3, "convicted"),
      entry(4, "intent-unclear"),
      entry(5, "mistrial-flaky"),
      entry(6, "acquitted"),
      { case: kase(7), mistrial: { verdict: "mistrial-env", note: "provider" } },
      { case: kase(8) },
      { case: kase(9), charge: charge(9), assessor: { chargeId: "ch9", accepted: false, reasons: ["R1"], costUsd: 0 } },
    ]);
    expect([k.fixed.length, k.needsYou.length, k.questions.length, k.mistrials.length, k.acquitted, k.noCharge, k.assessorRejected]).toEqual([1, 2, 1, 2, 1, 1, 1]);
  });
});

describe("renderDocket", () => {
  const entries = [
    fixedEntry,
    entry(2, "convicted", { fix: { ...fixedEntry.fix!, status: "no-gated-fix", note: "fix breaks 2 test(s)", branch: "night-court/ch2" } }),
    entry(3, "intent-unclear", { question: "sha3000: claim 3. Intended?" }),
    entry(4, "mistrial-flaky", { judgement: judged(4, "mistrial-flaky", { onMerge: [run("default", 3)] }) }),
    entry(5, "acquitted"),
  ];

  it("renders the docket in the IDEA.md format", () => {
    const text = renderDocket(summary(entries));
    expect(text).toContain("NIGHT COURT — DOCKET FOR WED 23 DEC");
    expect(text).toContain("17:00 → 00:12 UTC (7h12m, untouched)");
    expect(text).toContain("5 merges tried · 1 bug proven & fixed · 1 question for you · 1 case needs you");
    expect(text).toContain("#12 src/f1.ts (commit sha1000, upstream)  claim 1");
    expect(text).toContain("proof: test fails on sha1000, passes on parent par1000 · Sonar: gate green");
    expect(text).toContain("sha3000: claim 3. Intended?");
    expect(text).toContain("fix breaks 2 test(s)");
    expect(text).toContain("merge: default 3/5 pass");
    expect(text).toContain("8 filed → 2 thrown out by Assessor → 3 dismissed (pass on merge or no oracle) → 1 mistrials → 2 proven → 1 fixed");
    expect(text).toContain("Cost: $3.00 total · $1.50 per conviction");
    expect(text).toContain("🟢 ACQUITTED: 1 charge");
  });

  it("tags every entry and adds a banner in eval mode only", () => {
    const text = renderDocket(summary(entries, { evalMode: true }));
    expect(text.split("\n")[0]).toContain("EVAL MODE (historical replay)");
    expect(text).toContain("[EVAL MODE (historical replay)] #12 src/f1.ts");
    expect(text).toContain("[EVAL MODE (historical replay)] sha3000: claim 3. Intended?");
    expect(text).toContain("[EVAL MODE (historical replay)] sha2000: claim 2");
    expect(renderDocket(summary(entries))).not.toContain("EVAL MODE");
  });

  it("states the eval oracle in the banner", () => {
    const e = entry(1, "convicted", { judgement: judged(1, "convicted", { notes: ["intent gate: unintended (EVAL oracle): behaviour later restored upstream by f176b35"] }) });
    const text = renderDocket(summary([e], { evalMode: true }));
    expect(text).toContain("*** eval oracle sha1000: unintended (EVAL oracle): behaviour later restored upstream by f176b35 ***");
  });

  it("shows at most 3 questions and counts the rest", () => {
    const qs = [1, 2, 3, 4, 5].map((n) => entry(n, "intent-unclear", { question: `q${n}` }));
    const text = renderDocket(summary(qs));
    expect(text).toContain("5 questions for you");
    expect(text).toContain("q3");
    expect(text).not.toContain("q4");
    expect(text).toContain("(+2 more not shown; see summary.json)");
  });

  it("is honest on an empty night and with resumes", () => {
    const text = renderDocket(summary([], { untouched: false, resumes: [{ at: "t", caseId: "c", step: "s" }], funnel: { filed: 0, assessorRejected: 0, dismissed: 0, mistrials: 0, proven: 0, fixed: 0 }, costUsd: 0 }));
    expect(text).toContain("0 merges tried");
    expect(text).toContain("1 resume)");
    expect(text).toContain("n/a per conviction (no convictions)");
    expect(text).toContain("No mistrials.");
    expect(text).toContain("None tonight.");
  });

  it("reports provider-failure mistrials without a judgement", () => {
    const text = renderDocket(summary([{ case: kase(7), mistrial: { verdict: "mistrial-env", note: "provider error while prosecuting" } }]));
    expect(text).toContain("sha7000: mistrial-env: provider error while prosecuting");
  });
});

describe("writeDocketFiles", () => {
  it("writes docket.md and summary.json", () => {
    const d = mkdtempSync(path.join(tmpdir(), "nc-rep-"));
    dirs.push(d);
    const s = summary([fixedEntry]);
    const file = writeDocketFiles(s, path.join(d, "run"));
    expect(readFileSync(file, "utf8")).toBe(renderDocket(s));
    expect(JSON.parse(readFileSync(path.join(d, "run", "summary.json"), "utf8")).nightId).toBe("2026-12-22");
  });
});
