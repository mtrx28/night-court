import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { EvidenceEngine, Platform } from "./interfaces.ts";
import type {
  Case,
  Charge,
  CommitRef,
  FixResult,
  Judgement,
} from "./types.ts";

function fixture<T>(name: string): T {
  const url = new URL(`../../fixtures/${name}`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as T;
}

/** Stub evidence engine: returns fixtures so the crew can run before the real engine exists. */
export function createStubEngine(): EvidenceEngine {
  return {
    getSonarLeads: async () => [],
    getQualityGate: async () => "OK",
    prosecute: async (c, opts) => {
      const base = fixture<Charge>("charge.example.json");
      // chargeId per contract: first 12 hex chars of sha256(caseId + kind + testPath + claim)
      const chargeId = createHash("sha256")
        .update(c.caseId + base.kind + base.testPath + base.claim)
        .digest("hex")
        .slice(0, 12);
      return [{ ...base, chargeId, caseId: c.caseId, model: opts.model }].slice(0, opts.maxCharges);
    },
    assess: async (ch) => ({ chargeId: ch.chargeId, accepted: true, reasons: [], costUsd: 0 }),
    judge: async (ch) => ({
      ...fixture<Judgement>("judgement.convicted.json"),
      chargeId: ch.chargeId,
    }),
    defend: async (ch, _c, _j, opts) => ({
      ...fixture<FixResult>("fix.example.json"),
      chargeId: ch.chargeId,
      branch: `night-court/${ch.chargeId}`,
      model: opts.model,
    }),
  };
}

/** Stub platform: simple churn ranking and fake PR records. No side effects. */
export function createStubPlatform(): Platform {
  return {
    collectCommits: async () => fixture<CommitRef[]>("commits.json"),
    rankCases: (commits, leads, totalBudgetUsd) => {
      const sorted = [...commits].sort(
        (a, b) => b.additions + b.deletions - (a.additions + a.deletions),
      );
      const max = Math.max(1, ...sorted.map((c) => c.additions + c.deletions));
      const perCase = sorted.length === 0 ? 0 : totalBudgetUsd / sorted.length;
      return sorted.map((commit): Case => {
        const churn = commit.additions + commit.deletions;
        return {
          caseId: `${commit.repo}:${commit.sha}`,
          commit,
          riskScore: churn / max,
          riskReasons: [`churn ${churn} lines`],
          sonarLeads: leads.filter((l) => commit.filesChanged.includes(l.file)),
          budgetUsd: perCase,
        };
      });
    },
    openPr: async (fix, ch, c) => ({
      key: `${c.caseId}:${ch.chargeId}`,
      number: 1,
      url: `https://example.invalid/pr/${fix.branch}`,
      draft: true,
    }),
    writeDocket: async (s) => `runs/${s.nightId}/docket.md`,
  };
}
