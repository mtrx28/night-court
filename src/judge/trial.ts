import type { AssessorResult, Case, Charge, Judgement } from "../contracts/types.ts";

export const RETRY_FEEDBACK =
  "your test passed on the merge commit; it must fail there and pass on the parent";

export const ORACLE_FEEDBACK =
  "your test failed on the parent commit; it must PASS on the parent and FAIL on the merge";

/** Feedback text for a retry, or undefined when the verdict is not retryable. */
export function retryFeedback(j: Judgement): string | undefined {
  if (j.verdict === "acquitted") return RETRY_FEEDBACK;
  if (j.verdict !== "dismissed-oracle") return undefined;
  const detail = j.onParent.find((r) => r.detail)?.detail;
  return detail ? `${ORACLE_FEEDBACK}. Failure output on the parent:\n${detail.slice(0, 1500)}` : ORACLE_FEEDBACK;
}

export interface TrialDeps {
  judge: (ch: Charge, c: Case) => Promise<Judgement>;
  /** Re-prompt the Prosecutor once with feedback. Undefined means no usable replacement. */
  reprosecute?: (ch: Charge, c: Case, feedback: string) => Promise<Charge | undefined>;
  /** Rule-based re-check of the replacement test. */
  assess?: (ch: Charge, c: Case) => Promise<AssessorResult>;
  /** Intent gate; runs on convicted verdicts. */
  intent?: (j: Judgement, ch: Charge, c: Case) => Promise<Judgement>;
  log?: (level: "info" | "warn", msg: string, data?: unknown) => void;
}

/**
 * One charge's trial: judge, retry the Prosecutor once if the test passed on the merge,
 * then run the intent gate on a conviction. At most one retry per charge.
 */
export function createTrial(deps: TrialDeps) {
  const log = deps.log ?? (() => undefined);

  return async function trial(ch: Charge, c: Case): Promise<Judgement> {
    let charge = ch;
    let j = await deps.judge(charge, c);

    const feedback = deps.reprosecute ? retryFeedback(j) : undefined;
    if (feedback && deps.reprosecute) {
      log("info", `judge ${j.verdict}: re-prompting the prosecutor once`, { chargeId: ch.chargeId });
      const revised = await deps.reprosecute(charge, c, feedback);
      if (!revised) {
        j = { ...j, notes: [...j.notes, "prosecutor retry produced no usable test"] };
      } else {
        const cand: Charge = { ...revised, chargeId: ch.chargeId };
        const a = deps.assess ? await deps.assess(cand, c) : undefined;
        const retryCost = revised.costUsd + (a?.costUsd ?? 0);
        if (a && !a.accepted) {
          log("warn", "retried test rejected by assessor", { chargeId: ch.chargeId, reasons: a.reasons });
          j = { ...j, notes: [...j.notes, `prosecutor retry rejected by assessor: ${a.reasons.join(", ")}`], costUsd: (j.costUsd ?? 0) + retryCost };
        } else {
          const first = j;
          charge = cand;
          j = await deps.judge(charge, c);
          j = {
            ...j,
            notes: [...first.notes, `prosecutor retry (1 of 1) after ${first.verdict === "acquitted" ? "acquittal" : first.verdict}`, ...j.notes],
            costUsd: (first.costUsd ?? 0) + retryCost + (j.costUsd ?? 0),
            revisedCharge: charge,
          };
          log("info", `retry re-judged: ${j.verdict}`, { chargeId: ch.chargeId });
        }
      }
    }

    if (j.verdict === "convicted" && deps.intent) {
      const gated = await deps.intent(j, charge, c);
      const revisedCharge = gated.revisedCharge ?? j.revisedCharge;
      j = { ...gated, ...(revisedCharge ? { revisedCharge } : {}) };
    }
    return j;
  };
}
