import { describe, expect, it } from "vitest";
import type { CommitRef } from "../contracts/types.ts";
import { conventionalType } from "./commit-type.ts";
import { rankCases, scoreCommit, typeBoost } from "./ranker.ts";

function commit(sha: string, message: string, over: Partial<CommitRef> = {}): CommitRef {
  return {
    repo: "target",
    sha,
    parentSha: `${sha}p`,
    author: "a",
    message,
    filesChanged: ["src/a.ts"],
    additions: 10,
    deletions: 10,
    mergedAt: "2026-12-20T10:00:00Z",
    ...over,
  };
}

describe("conventionalType", () => {
  it("parses type, scope and breaking marker", () => {
    expect(conventionalType("fix(response): x")).toBe("fix");
    expect(conventionalType("Refactor!: x")).toBe("refactor");
    expect(conventionalType("just words")).toBeUndefined();
    expect(conventionalType("fix:no space")).toBeUndefined();
  });
});

describe("typeBoost", () => {
  it("boosts behaviour-preserving types above fix/feat/docs", () => {
    for (const t of ["refactor", "perf", "chore", "deps", "build"]) {
      expect(typeBoost(`${t}: x`).boost).toBe(1);
    }
    expect(typeBoost("fix: x").boost).toBe(0);
    expect(typeBoost("feat: x").boost).toBe(0);
    expect(typeBoost("docs: x").boost).toBeGreaterThan(0);
    expect(typeBoost("docs: x").boost).toBeLessThan(1);
    expect(typeBoost("no type").boost).toBe(0.5);
  });
});

describe("rankCases", () => {
  it("puts a small refactor above a same-sized fix and feat", () => {
    const cases = rankCases(
      [commit("f1", "fix: a"), commit("r1", "refactor: a"), commit("n1", "feat: a")],
      [],
      3,
    );
    expect(cases[0]!.commit.sha).toBe("r1");
    expect(cases[0]!.riskReasons.join(" ")).toContain("refactor");
  });

  it("still lets a huge fix beat a trivial chore", () => {
    const big = commit("big", "fix: a", { additions: 900, deletions: 100, filesChanged: Array.from({ length: 12 }, (_, i) => `f${i}`) });
    const tiny = commit("tiny", "chore: a", { additions: 1, deletions: 0 });
    expect(scoreCommit(big).score).toBeLessThanOrEqual(1);
    expect(rankCases([tiny, big], [], 2)[0]!.commit.sha).toBe("big");
  });

  it("breaks ties by newer commit then sha, splits the budget and attaches leads", () => {
    const a = commit("aaa", "fix: a", { mergedAt: "2026-12-19T00:00:00Z" });
    const b = commit("bbb", "fix: a", { mergedAt: "2026-12-20T00:00:00Z" });
    const lead = {
      issueKey: "k",
      ruleKey: "r",
      message: "m",
      file: "src/a.ts",
      severity: "MAJOR" as const,
      type: "BUG" as const,
    };
    const cases = rankCases([a, b], [lead], 4);
    expect(cases.map((c) => c.commit.sha)).toEqual(["bbb", "aaa"]);
    expect(cases[0]!.budgetUsd).toBe(2);
    expect(cases[0]!.caseId).toBe("target:bbb");
    expect(cases[0]!.sonarLeads).toHaveLength(1);
    expect(rankCases([], [], 5)).toEqual([]);
  });
});
