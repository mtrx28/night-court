import type { Case, Charge, EvidenceRun, Judgement } from "../contracts/types.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import { decideVerdict, MIN_RUNS } from "./verdict.ts";

export interface JudgeOptions {
  runs?: number;
  /** Total wall-clock cap for one judgement. Exceeding it gives mistrial-budget. */
  totalTimeMs?: number;
  /** Extra variants after default and shuffled, e.g. ["tz"] (Run 2). */
  extraVariants?: EvidenceRun["variant"][];
  now?: () => number;
}

export function createJudge(sandbox: Sandbox, options: JudgeOptions = {}) {
  const runs = options.runs ?? MIN_RUNS;
  const cap = options.totalTimeMs ?? 15 * 60_000;
  const now = options.now ?? Date.now;

  return async function judge(ch: Charge, c: Case): Promise<Judgement> {
    const deadline = now() + cap;
    const overBudget = () => now() > deadline;
    const variants: EvidenceRun["variant"][] = ["default", "shuffled", ...(options.extraVariants ?? [])];

    async function side(sha: string, stop: (acc: EvidenceRun[]) => boolean): Promise<EvidenceRun[] | undefined> {
      await sandbox.checkout(sha);
      sandbox.writeTestFile(ch.testPath, ch.testCode);
      const acc: EvidenceRun[] = [];
      for (const variant of variants) {
        if (overBudget()) return undefined;
        acc.push(await sandbox.runTest(sha, ch.testPath, { runs, variant }));
        if (stop(acc)) break;
      }
      return acc;
    }

    const budget = (onParent: EvidenceRun[], onMerge: EvidenceRun[]): Judgement => ({
      chargeId: ch.chargeId,
      verdict: "mistrial-budget",
      onParent,
      onMerge,
      notes: [`judgement exceeded ${cap} ms`],
    });

    // Parent first. If the test is not a clean pass by default there is nothing to compare.
    const onParent = await side(c.commit.parentSha, (acc) => acc[0]?.passes !== runs && acc.length >= 1);
    if (!onParent) return budget([], []);

    const parentClean = onParent[0]?.passes === runs;
    if (!parentClean) {
      const r = decideVerdict(onParent, []);
      return { chargeId: ch.chargeId, ...r, onParent, onMerge: [] };
    }

    // Merge: if it passes by default the answer is already acquitted.
    const onMerge = await side(c.commit.sha, (acc) => acc[0]?.fails !== runs);
    if (!onMerge) return budget(onParent, []);

    const r = decideVerdict(onParent, onMerge);
    return { chargeId: ch.chargeId, ...r, onParent, onMerge };
  };
}
