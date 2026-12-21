import type {
  AssessorResult,
  Case,
  Charge,
  CommitRef,
  FixResult,
  GateStatus,
  IsoTime,
  Judgement,
  NightSummary,
  PrRecord,
  ProsecuteFailure,
  SonarLead,
} from "./types.ts";

// Member 2 provides these (stubbed by Member 1 until ready)
export interface EvidenceEngine {
  getSonarLeads(projectKey: string, sinceIso: IsoTime): Promise<SonarLead[]>;
  getQualityGate(
    projectKey: string,
    ref: { branch?: string; pullRequest?: number },
  ): Promise<GateStatus>;
  prosecute(
    c: Case,
    opts: {
      maxCharges: number;
      model: string;
      budgetUsd: number;
      /** Called when no charges came back because of a failure; provider-error becomes mistrial-env. */
      onFailure?: (f: ProsecuteFailure) => void;
    },
  ): Promise<Charge[]>;
  assess(ch: Charge, c: Case): Promise<AssessorResult>;
  judge(ch: Charge, c: Case): Promise<Judgement>; // deterministic, no LLM
  defend(
    ch: Charge,
    c: Case,
    j: Judgement,
    opts: { model: string; budgetUsd: number },
  ): Promise<FixResult>;
}

// Member 1 provides these
export interface Platform {
  collectCommits(sinceIso: IsoTime): Promise<CommitRef[]>; // syncs the fork first
  rankCases(commits: CommitRef[], leads: SonarLead[], totalBudgetUsd: number): Case[];
  openPr(fix: FixResult, ch: Charge, c: Case, j?: Judgement): Promise<PrRecord>; // idempotent, fork-only, draft until gate OK
  writeDocket(s: NightSummary): Promise<string>; // returns path to docket.md
}
