import type {
  AssessorResult,
  Case,
  Charge,
  CommitRef,
  DocketEntry,
  FixResult,
  IsoTime,
  Judgement,
  NightSummary,
  PrRecord,
  ProsecuteFailure,
} from "../contracts/types.ts";

export const SETUP_STEPS = ["clerk", "ranker"] as const;
export const CASE_STAGES = ["prosecutor", "assessor", "judge", "defense", "bailiff"] as const;
export type CaseStage = (typeof CASE_STAGES)[number];
export const REPORTER_STEP = "reporter";
/** Note on a charge or case cut off by the shift deadline (mistrial-env). */
export const SHIFT_ENDED = "shift ended";

/** The docket as the Clerk froze it: fixed window and exact SHAs. */
export interface FrozenDocket {
  since: IsoTime;
  until: IsoTime;
  /** Full commit records, so later steps never re-fetch. */
  commits: CommitRef[];
}

export interface CaseResult {
  charges: Charge[];
  assessments: AssessorResult[];
  judgements: Judgement[];
  fixes: FixResult[];
  prs: PrRecord[];
  /** Why prosecution produced no charges, when it failed rather than found nothing. */
  prosecutionFailure?: ProsecuteFailure;
  /** The prosecutor step threw; the case is a mistrial-env and the shift goes on. */
  caseError?: string;
}

/** Outer driver state, checkpointed to disk after every step. */
export interface NightState {
  nightId: string;
  startedAt: IsoTime;
  budgetUsd: number;
  spentUsd: number;
  frozen?: FrozenDocket;
  cases?: Case[];
  /** stepId -> ISO time it finished. A step in here is never run or logged as finished again. */
  done: Record<string, IsoTime>;
  /** caseId -> results so far. */
  results: Record<string, CaseResult>;
  resumes: NightSummary["resumes"];
  finished?: boolean;
  docketPath?: string;
}

export function caseStepId(caseNumber: number, stage: CaseStage): string {
  return `case:${caseNumber}:${stage}`;
}

/** Deterministic step IDs. The case steps exist only once the Ranker has stored the case list. */
export function stepList(caseCount: number | undefined): string[] {
  const steps: string[] = [...SETUP_STEPS];
  if (caseCount === undefined) return steps;
  for (let n = 1; n <= caseCount; n++) {
    for (const stage of CASE_STAGES) steps.push(caseStepId(n, stage));
  }
  steps.push(REPORTER_STEP);
  return steps;
}

export function parseStepId(stepId: string): { caseNumber?: number; stage: string } {
  const m = /^case:(\d+):(\w+)$/.exec(stepId);
  if (!m) return { stage: stepId };
  return { caseNumber: Number(m[1]), stage: m[2]! };
}

export interface ResumePosition {
  stepId: string;
  caseNumber?: number;
}

/** First step not yet done, or undefined when everything is done. */
export function resumePosition(steps: readonly string[], done: Record<string, unknown>): ResumePosition | undefined {
  const stepId = steps.find((s) => !(s in done));
  if (stepId === undefined) return undefined;
  const { caseNumber } = parseStepId(stepId);
  return caseNumber === undefined ? { stepId } : { stepId, caseNumber };
}

export function describeResume(pos: ResumePosition): string {
  return pos.caseNumber === undefined
    ? `resumed at step ${pos.stepId}`
    : `resumed at case ${pos.caseNumber}, step ${pos.stepId}`;
}

/** Freeze the docket: only commits merged by `until`, with exact SHAs, in the order given. */
export function freezeDocket(commits: readonly CommitRef[], since: IsoTime, until: IsoTime): FrozenDocket {
  const cutoff = Date.parse(until);
  return {
    since,
    until,
    commits: commits.filter((c) => Date.parse(c.mergedAt) <= cutoff).map((c) => structuredClone(c)),
  };
}

export function budgetExhausted(spentUsd: number, budgetUsd: number): boolean {
  return spentUsd >= budgetUsd;
}

export function emptyCaseResult(): CaseResult {
  return { charges: [], assessments: [], judgements: [], fixes: [], prs: [] };
}

export function newState(nightId: string, startedAt: IsoTime, budgetUsd: number): NightState {
  return { nightId, startedAt, budgetUsd, spentUsd: 0, done: {}, results: {}, resumes: [] };
}

export function buildSummary(state: NightState, endedAt: IsoTime): NightSummary {
  const entries: DocketEntry[] = [];
  const funnel = { filed: 0, assessorRejected: 0, dismissed: 0, mistrials: 0, proven: 0, fixed: 0 };
  for (const c of state.cases ?? []) {
    const r = state.results[c.caseId] ?? emptyCaseResult();
    if (r.charges.length === 0) {
      const entry: DocketEntry = { case: c };
      if (r.caseError) {
        const note = r.caseError === SHIFT_ENDED ? SHIFT_ENDED : `prosecutor crashed: ${r.caseError}`;
        entry.mistrial = { verdict: "mistrial-env", note };
        funnel.mistrials++;
      } else if (r.prosecutionFailure === "provider-error") {
        entry.mistrial = { verdict: "mistrial-env", note: "provider error while prosecuting (retries exhausted)" };
        funnel.mistrials++;
      }
      entries.push(entry);
    }
    for (const charge of r.charges) {
      const entry: DocketEntry = { case: c, charge };
      const assessor = r.assessments.find((a) => a.chargeId === charge.chargeId);
      const judgement = r.judgements.find((j) => j.chargeId === charge.chargeId);
      const fix = r.fixes.find((f) => f.chargeId === charge.chargeId);
      const pr = r.prs.find((p) => p.key === `${c.caseId}:${charge.chargeId}`);
      if (assessor) entry.assessor = assessor;
      if (judgement) entry.judgement = judgement;
      if (judgement?.question) entry.question = judgement.question;
      if (fix) entry.fix = fix;
      if (pr) entry.pr = pr;
      entries.push(entry);
      funnel.filed++;
      if (assessor && !assessor.accepted) funnel.assessorRejected++;
      if (judgement) {
        if (judgement.verdict === "acquitted" || judgement.verdict === "dismissed-assessor" || judgement.verdict === "dismissed-oracle") funnel.dismissed++;
        else if (judgement.verdict.startsWith("mistrial")) funnel.mistrials++;
        else if (judgement.verdict === "convicted" || judgement.verdict === "intent-unclear") funnel.proven++;
      }
      if (fix?.status === "fixed") funnel.fixed++;
    }
  }
  return {
    nightId: state.nightId,
    startedAt: state.startedAt,
    endedAt,
    untouched: state.resumes.length === 0,
    resumes: state.resumes,
    entries,
    funnel,
    costUsd: state.spentUsd,
  };
}
