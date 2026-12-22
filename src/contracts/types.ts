export type Sha = string;
export type IsoTime = string;
export type RepoRole = "self" | "target"; // our own repo (dogfooding) or the open-source fork

export interface CommitRef {
  repo: RepoRole;
  sha: Sha;
  parentSha: Sha;
  author: string;
  message: string;
  prBody?: string; // PR description, if known
  linkedIssue?: string; // issue text or URL, if known
  filesChanged: string[];
  additions: number;
  deletions: number;
  mergedAt: IsoTime;
}

export interface SonarLead {
  issueKey: string;
  ruleKey: string; // e.g. "typescript:S2259"
  message: string;
  file: string;
  line?: number;
  severity: "INFO" | "MINOR" | "MAJOR" | "CRITICAL" | "BLOCKER";
  type: "BUG" | "VULNERABILITY" | "CODE_SMELL" | "SECURITY_HOTSPOT";
}

export interface Case {
  caseId: string; // `${repo}:${sha}`
  commit: CommitRef;
  riskScore: number; // 0..1, higher = try first
  riskReasons: string[]; // e.g. ["churn 412 lines", "touches parser.ts (3 past fixes)", "2 new Sonar issues"]
  sonarLeads: SonarLead[];
  budgetUsd: number; // per-case cap from Omega's shared budget
}

export type ChargeKind = "regression" | "sonar-lead" | "intent" | "phantom-dep";
export type OracleSource =
  | "parent"
  | "issue"
  | "docs"
  | "type"
  | "existing-test"
  | "commit-message"
  | "pr-body"
  | "sonar";

export interface Charge {
  chargeId: string; // first 12 hex chars of sha256(caseId + kind + testPath + claim)
  caseId: string;
  kind: ChargeKind;
  claim: string; // one line, e.g. "parse('') throws; parent returned []"
  oracle: { source: OracleSource; ref: string }; // where the expected behaviour comes from
  testPath: string; // path inside the target worktree
  testCode: string;
  sonarIssueKey?: string;
  model: string; // model A
  costUsd: number;
  tirionSessionId?: string;
  /** Set when an eval run reuses a saved charge instead of calling the Prosecutor. */
  replayedFrom?: string;
}

export interface AssessorResult {
  chargeId: string;
  accepted: boolean;
  reasons: string[]; // rule IDs, e.g. ["R1-mocks-unit-under-test"]
  model?: string; // model C, if used
  costUsd: number;
}

export interface EvidenceRun {
  sha: Sha;
  variant: "default" | "shuffled" | "tz";
  runs: number;
  passes: number;
  fails: number;
  errors: number; // test crashed or environment failure
  durationMs: number;
  /** Truncated failure output of the first non-passing run, when there was one. */
  detail?: string;
}

export type Verdict =
  | "convicted" // proven regression
  | "intent-unclear" // behaviour changed; no oracle says it was intended → yes/no question
  | "acquitted" // test passes on the merge → becomes a hardening test
  | "dismissed-assessor"
  | "dismissed-oracle" // optional: test does not pass cleanly on the parent, so no oracle
  | "mistrial-flaky"
  | "mistrial-env"
  | "mistrial-budget";

export interface Judgement {
  chargeId: string;
  verdict: Verdict;
  onParent: EvidenceRun[];
  onMerge: EvidenceRun[];
  notes: string[];
  /** One-line morning question, set with verdict intent-unclear. */
  question?: string;
  /** Model cost spent while judging (prosecutor retry, intent gate). */
  costUsd?: number;
  /** The charge as re-filed after a prosecutor retry; replaces the original in the case results. */
  revisedCharge?: Charge;
}

/** Why the Prosecutor returned no charges for a reason other than "found nothing". */
export type ProsecuteFailure = "provider-error" | "invalid-json";

export type GateStatus = "OK" | "ERROR" | "PENDING" | "NONE";

export interface FixResult {
  chargeId: string;
  status: "fixed" | "no-gated-fix";
  branch: string; // `night-court/${chargeId}`
  diffStat: string;
  suitePasses: boolean;
  newTestPasses: boolean;
  gate: GateStatus;
  model: string; // model B
  costUsd: number;
  tirionSessionId?: string;
  /** Why no fix, or a remark worth showing in the docket. */
  note?: string;
  /** Eval mode only: fork branch the PR targets instead of main (night-court/eval-base-<shortF>). */
  base?: string;
  /** Eval mode only: the commit (F^) that `base` must point at. */
  baseSha?: string;
}

export interface PrRecord {
  key: string; // idempotency key: `${caseId}:${chargeId}`
  number: number;
  url: string;
  draft: boolean;
  /** SonarQube gate result the Bailiff observed on the PR. */
  gate?: GateStatus;
}

export interface DocketEntry {
  case: Case;
  charge?: Charge;
  assessor?: AssessorResult;
  judgement?: Judgement;
  fix?: FixResult;
  pr?: PrRecord;
  question?: string; // for intent-unclear verdicts
  suppressedByPrecedent?: string;
  /** Set when the case could not be tried (e.g. provider failure while prosecuting). */
  mistrial?: { verdict: Verdict; note: string };
}

export interface NightSummary {
  nightId: string; // e.g. "2026-12-21"
  startedAt: IsoTime;
  endedAt: IsoTime;
  untouched: boolean;
  resumes: { at: IsoTime; caseId: string; step: string }[];
  entries: DocketEntry[];
  funnel: {
    filed: number;
    assessorRejected: number;
    dismissed: number;
    mistrials: number;
    proven: number;
    fixed: number;
  };
  costUsd: number;
  /** True when the cases were replayed historical commits (NC_EVAL_SHAS), not a live shift. */
  evalMode?: boolean;
}
