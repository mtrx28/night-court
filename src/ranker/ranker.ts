import type { Case, CommitRef, SonarLead } from "../contracts/types.ts";
import { CHANGE_TYPES, UNINTENDED_PRONE, conventionalType } from "./commit-type.ts";

const CHURN_CAP = 500;
const FILES_CAP = 10;
const W_CHURN = 0.4;
const W_FILES = 0.2;
const W_TYPE = 0.4;

/** 0..1 type boost: unintended regressions live in refactor/perf/chore/deps/build, not in fix/feat/docs. */
export function typeBoost(message: string): { boost: number; reason?: string } {
  const type = conventionalType(message);
  if (type && UNINTENDED_PRONE.has(type)) return { boost: 1, reason: `${type} commit (should not change behaviour)` };
  if (!type) return { boost: 0.5 };
  if (CHANGE_TYPES.has(type)) return { boost: 0 };
  return { boost: 0.25 }; // docs, test, style, ci, ...
}

export function scoreCommit(c: CommitRef): { score: number; reasons: string[] } {
  const churn = c.additions + c.deletions;
  const files = c.filesChanged.length;
  const t = typeBoost(c.message);
  const score =
    W_CHURN * Math.min(1, churn / CHURN_CAP) + W_FILES * Math.min(1, files / FILES_CAP) + W_TYPE * t.boost;
  const reasons = [`churn ${churn} lines`, `${files} files touched`];
  if (t.reason) reasons.push(t.reason);
  return { score: Math.round(score * 1000) / 1000, reasons };
}

/** Highest risk first; ties go to the newer commit, then to the sha, so the order is deterministic. */
export function rankCases(commits: CommitRef[], leads: SonarLead[], totalBudgetUsd: number): Case[] {
  const perCase = commits.length === 0 ? 0 : totalBudgetUsd / commits.length;
  return commits
    .map((commit): Case => {
      const { score, reasons } = scoreCommit(commit);
      return {
        caseId: `${commit.repo}:${commit.sha}`,
        commit,
        riskScore: score,
        riskReasons: reasons,
        sonarLeads: leads.filter((l) => commit.filesChanged.includes(l.file)),
        budgetUsd: perCase,
      };
    })
    .sort(
      (a, b) =>
        b.riskScore - a.riskScore ||
        Date.parse(b.commit.mergedAt) - Date.parse(a.commit.mergedAt) ||
        a.commit.sha.localeCompare(b.commit.sha),
    );
}
