import { describe, expect, it } from "vitest";
import type { Case, Charge, EvidenceRun } from "../contracts/types.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import { createJudge } from "./judge.ts";

const charge = { chargeId: "c1", testPath: "test/x.test.ts", testCode: "code" } as Charge;
const kase = { commit: { sha: "MERGE", parentSha: "PARENT" } } as Case;

/** Fake sandbox: results[sha][variant] = number of passing runs out of 5. */
function fake(results: Record<string, Partial<Record<EvidenceRun["variant"], number>>>) {
  const log: string[] = [];
  const sandbox: Sandbox = {
    ensureClone: () => Promise.resolve(),
    checkout: (sha) => {
      log.push(`checkout ${sha}`);
      return Promise.resolve();
    },
    writeTestFile: (p) => void log.push(`write ${p}`),
    runTest: (sha, _f, o) => {
      log.push(`run ${sha} ${o.variant}`);
      const passes = results[sha]?.[o.variant] ?? 0;
      return Promise.resolve({
        sha,
        variant: o.variant,
        runs: o.runs,
        passes,
        fails: o.runs - passes,
        errors: 0,
        durationMs: 1,
      });
    },
    runSuite: () => Promise.resolve({ completed: true, total: 0, failed: [] }),
  };
  return { sandbox, log };
}

describe("createJudge", () => {
  it("convicts, running parent before merge", async () => {
    const { sandbox, log } = fake({ PARENT: { default: 5, shuffled: 5 }, MERGE: { default: 0, shuffled: 0 } });
    const j = await createJudge(sandbox)(charge, kase);
    expect(j.verdict).toBe("convicted");
    expect(j.chargeId).toBe("c1");
    expect(log.indexOf("run PARENT default")).toBeLessThan(log.indexOf("run MERGE default"));
  });

  it("acquits without a shuffled run on the merge", async () => {
    const { sandbox, log } = fake({ PARENT: { default: 5, shuffled: 5 }, MERGE: { default: 5 } });
    const j = await createJudge(sandbox)(charge, kase);
    expect(j.verdict).toBe("acquitted");
    expect(log).not.toContain("run MERGE shuffled");
  });

  it("skips the merge when the parent is not clean", async () => {
    const { sandbox, log } = fake({ PARENT: { default: 2 } });
    const j = await createJudge(sandbox)(charge, kase);
    expect(j.verdict).toBe("mistrial-flaky");
    expect(j.onMerge).toEqual([]);
    expect(log.some((l) => l.includes("MERGE"))).toBe(false);
  });

  it("includes extra variants", async () => {
    const { sandbox, log } = fake({
      PARENT: { default: 5, shuffled: 5, tz: 5 },
      MERGE: { default: 0, shuffled: 0, tz: 0 },
    });
    const j = await createJudge(sandbox, { extraVariants: ["tz"] })(charge, kase);
    expect(j.verdict).toBe("convicted");
    expect(log).toContain("run MERGE tz");
  });

  it("returns mistrial-budget when the time cap is exceeded", async () => {
    const { sandbox } = fake({ PARENT: { default: 5 } });
    let t = 0;
    const j = await createJudge(sandbox, { totalTimeMs: 10, now: () => (t += 100) })(charge, kase);
    expect(j.verdict).toBe("mistrial-budget");
  });

  it("returns mistrial-budget when the cap hits during the merge", async () => {
    const { sandbox } = fake({ PARENT: { default: 5, shuffled: 5 }, MERGE: { default: 0, shuffled: 0 } });
    const times = [0, 1, 2, 1000];
    let i = 0;
    const j = await createJudge(sandbox, { totalTimeMs: 100, now: () => times[Math.min(i++, times.length - 1)] ?? 0 })(
      charge,
      kase,
    );
    expect(j.verdict).toBe("mistrial-budget");
    expect(j.onParent.length).toBeGreaterThan(0);
  });
});
