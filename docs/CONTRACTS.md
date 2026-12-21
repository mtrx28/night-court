# CONTRACTS.md — shared types and interfaces

These are the shared types and function signatures between Member 1 (crew and platform) and Member 2 (evidence engine).
Member 1 copies them into `src/contracts/types.ts` and `src/contracts/interfaces.ts` and adds `src/contracts/stubs.ts`.
To change them: open a small PR labelled `contracts` that both members approve. New fields are added as **optional**.

## Types (`src/contracts/types.ts`)

```ts
export type Sha = string;
export type IsoTime = string;
export type RepoRole = "self" | "target"; // our own repo (dogfooding) or the open-source fork

export interface CommitRef {
  repo: RepoRole;
  sha: Sha;
  parentSha: Sha;
  author: string;
  message: string;
  prBody?: string;          // PR description, if known
  linkedIssue?: string;     // issue text or URL, if known
  filesChanged: string[];
  additions: number;
  deletions: number;
  mergedAt: IsoTime;
}

export interface SonarLead {
  issueKey: string;
  ruleKey: string;          // e.g. "typescript:S2259"
  message: string;
  file: string;
  line?: number;
  severity: "INFO" | "MINOR" | "MAJOR" | "CRITICAL" | "BLOCKER";
  type: "BUG" | "VULNERABILITY" | "CODE_SMELL" | "SECURITY_HOTSPOT";
}

export interface Case {
  caseId: string;           // `${repo}:${sha}`
  commit: CommitRef;
  riskScore: number;        // 0..1, higher = try first
  riskReasons: string[];    // e.g. ["churn 412 lines", "touches parser.ts (3 past fixes)", "2 new Sonar issues"]
  sonarLeads: SonarLead[];
  budgetUsd: number;        // per-case cap from Omega's shared budget
}

export type ChargeKind = "regression" | "sonar-lead" | "intent" | "phantom-dep";
export type OracleSource =
  | "parent" | "issue" | "docs" | "type" | "existing-test" | "commit-message" | "pr-body" | "sonar";

export interface Charge {
  chargeId: string;         // first 12 hex chars of sha256(caseId + kind + testPath + claim)
  caseId: string;
  kind: ChargeKind;
  claim: string;            // one line, e.g. "parse('') throws; parent returned []"
  oracle: { source: OracleSource; ref: string }; // where the expected behaviour comes from
  testPath: string;         // path inside the target worktree
  testCode: string;
  sonarIssueKey?: string;
  model: string;            // model A
  costUsd: number;
  tirionSessionId?: string;
}

export interface AssessorResult {
  chargeId: string;
  accepted: boolean;
  reasons: string[];        // rule IDs, e.g. ["R1-mocks-unit-under-test"]
  model?: string;           // model C, if used
  costUsd: number;
}

export interface EvidenceRun {
  sha: Sha;
  variant: "default" | "shuffled" | "tz";
  runs: number;
  passes: number;
  fails: number;
  errors: number;           // test crashed or environment failure
  durationMs: number;
}

export type Verdict =
  | "convicted"             // proven regression
  | "intent-unclear"        // behaviour changed; no oracle says it was intended → yes/no question
  | "acquitted"             // test passes on the merge → becomes a hardening test
  | "dismissed-assessor"
  | "dismissed-oracle"    // optional: test does not pass cleanly on the parent, so no oracle
  | "mistrial-flaky"
  | "mistrial-env"
  | "mistrial-budget";

export interface Judgement {
  chargeId: string;
  verdict: Verdict;
  onParent: EvidenceRun[];
  onMerge: EvidenceRun[];
  notes: string[];
}

export type GateStatus = "OK" | "ERROR" | "PENDING" | "NONE";

export interface FixResult {
  chargeId: string;
  status: "fixed" | "no-gated-fix";
  branch: string;           // `night-court/${chargeId}`
  diffStat: string;
  suitePasses: boolean;
  newTestPasses: boolean;
  gate: GateStatus;
  model: string;            // model B
  costUsd: number;
  tirionSessionId?: string;
}

export interface PrRecord {
  key: string;              // idempotency key: `${caseId}:${chargeId}`
  number: number;
  url: string;
  draft: boolean;
}

export interface DocketEntry {
  case: Case;
  charge?: Charge;
  assessor?: AssessorResult;
  judgement?: Judgement;
  fix?: FixResult;
  pr?: PrRecord;
  question?: string;        // for intent-unclear verdicts
  suppressedByPrecedent?: string;
}

export interface NightSummary {
  nightId: string;          // e.g. "2026-12-21"
  startedAt: IsoTime;
  endedAt: IsoTime;
  untouched: boolean;
  resumes: { at: IsoTime; caseId: string; step: string }[];
  entries: DocketEntry[];
  funnel: { filed: number; assessorRejected: number; dismissed: number; mistrials: number; proven: number; fixed: number };
  costUsd: number;
}
```

## Interfaces (`src/contracts/interfaces.ts`)

```ts
// Member 2 provides these (stubbed by Member 1 until ready)
export interface EvidenceEngine {
  getSonarLeads(projectKey: string, sinceIso: IsoTime): Promise<SonarLead[]>;
  getQualityGate(projectKey: string, ref: { branch?: string; pullRequest?: number }): Promise<GateStatus>;
  prosecute(c: Case, opts: { maxCharges: number; model: string; budgetUsd: number }): Promise<Charge[]>;
  assess(ch: Charge, c: Case): Promise<AssessorResult>;
  judge(ch: Charge, c: Case): Promise<Judgement>;        // deterministic, no LLM
  defend(ch: Charge, c: Case, j: Judgement, opts: { model: string; budgetUsd: number }): Promise<FixResult>;
}

// Member 1 provides these
export interface Platform {
  collectCommits(sinceIso: IsoTime): Promise<CommitRef[]>;        // syncs the fork first
  rankCases(commits: CommitRef[], leads: SonarLead[], totalBudgetUsd: number): Case[];
  openPr(fix: FixResult, ch: Charge, c: Case): Promise<PrRecord>; // idempotent, fork-only, draft until gate OK
  writeDocket(s: NightSummary): Promise<string>;                  // returns path to docket.md
}
```

## Fixtures (`fixtures/`)
- `commits.json`: 2 real commits from the target repo, as `CommitRef[]`.
- `charge.example.json`, `judgement.convicted.json`, `judgement.acquitted.json`, `fix.example.json`.
- Stubs return these, so Member 1's workflow can run end to end before Member 2's modules exist.

## Wiring
`src/wiring.ts` exports `engine: EvidenceEngine` and `platform: Platform`. With `NC_STUBS=1`, `engine` comes from `src/contracts/stubs.ts`.

## Environment (`.env.example`)
```
NC_STUBS=1
NC_TARGET_REPO_PATH=./workspace/target
NC_FORK_REMOTE=git@github.com:<you>/<fork>.git
NC_UPSTREAM_REMOTE=https://github.com/<owner>/<repo>.git
SONAR_TOKEN=
SONAR_PROJECT_SELF=
SONAR_PROJECT_TARGET=
NC_MODEL_PROSECUTOR=
NC_MODEL_DEFENSE=
NC_MODEL_ASSESSOR=
NC_NIGHT_BUDGET_USD=5
NC_MAX_CHARGES_PER_COMMIT=4
```
