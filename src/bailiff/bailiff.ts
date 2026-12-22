import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonValue } from "@future-agi/omega-core";
import { checkGate } from "../../scripts/check-gate.ts";
import type { Case, Charge, EvidenceRun, FixResult, GateStatus, Judgement, PrRecord } from "../contracts/types.ts";
import { runEffect, type EffectOptions } from "../orchestrator/effects.ts";
import { exec as realExec, type ExecFn } from "../sandbox/exec.ts";
import { assertHexId, isHexId, safeText } from "../safety/sanitize.ts";

/** The only repository Night Court may push to or open PRs on. */
export const ALLOWED_REPO = "mtrx28/h3";
export const GATE_PROJECT = "mtrx28_h3";
export const GATE_POLL_MS = 30_000;
export const GATE_MAX_WAIT_MS = 10 * 60_000;
const MAX_BRANCH_SUFFIX = 9;
const EVAL_BASE = /^night-court\/eval-base-[0-9a-f]{7}$/;

export function assertAllowedRepo(repo: string): void {
  if (repo !== ALLOWED_REPO) throw new Error(`refusing to touch ${repo}: only ${ALLOWED_REPO} is allowed`);
}

/** True when a git remote URL points at `repo` (ssh or https, with or without .git). */
export function remoteMatchesRepo(url: string, repo: string): boolean {
  const m = /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m?.[1]?.toLowerCase() === repo.toLowerCase();
}

export function prNumberFromUrl(text: string): number | undefined {
  const m = /\/pull\/(\d+)/.exec(text);
  return m ? Number(m[1]) : undefined;
}

export function prTitle(fix: FixResult, ch: Charge): string {
  return `fix: ${safeText(ch.claim, 150)} (Night Court ${safeText(fix.chargeId, 40)})`;
}

function runLine(r: EvidenceRun): string {
  return `${r.variant}: ${r.passes}/${r.runs} pass, ${r.fails} fail, ${r.errors} error`;
}

export function buildPrBody(fix: FixResult, ch: Charge, c: Case, j?: Judgement): string {
  const t = (s: string, n = 200) => safeText(s, n);
  const lines = [
    `## Night Court: ${t(ch.chargeId, 40)}`,
    "",
    `**Claim:** ${t(ch.claim, 300)}`,
    `**Case:** \`${t(c.caseId, 80)}\` (${t(c.commit.message.split(/\r?\n/)[0] ?? "")})`,
    "",
    "### Evidence: failing, then passing",
    `- Parent \`${c.commit.parentSha.slice(0, 7)}\`: ${j?.onParent.length ? j.onParent.map(runLine).join("; ") : "n/a"}`,
    `- Merge \`${c.commit.sha.slice(0, 7)}\`: ${j?.onMerge.length ? j.onMerge.map(runLine).join("; ") : "n/a"}`,
    `- Current fork main: the test fails before the fix (checked by the Defense)`,
    `- After the fix: new test passes ${fix.newTestPasses ? "3/3" : "NOT 3/3"}; full suite ${fix.suitePasses ? "has no new failures" : "HAS new failures"}`,
    "",
    "### Judge",
    `Verdict: **${j?.verdict ?? "convicted"}**. ${(j?.notes ?? []).map((n) => `\n- ${t(n, 300)}`).join("")}`,
    "",
    `Test: \`${t(ch.testPath, 200)}\``,
    `Model: ${fix.model} · cost $${fix.costUsd.toFixed(2)}`,
    "",
    "```",
    fix.diffStat || "(no diff stat)",
    "```",
    "",
    "_Opened as a draft by Night Court. It is marked ready only after the SonarQube quality gate passes._",
  ];
  return safeText(lines.join("\n"), 20_000, { multiline: true });
}

export interface BailiffDeps {
  /** The sandbox checkout that holds the local fix branch. */
  dir: string;
  effects: EffectOptions;
  exec?: ExecFn;
  repo?: string;
  /** Git remote in `dir` that points at the fork. */
  remote?: string;
  gate?: (pr: number) => Promise<GateStatus>;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  maxWaitMs?: number;
  ghBin?: string;
  log?: (level: "info" | "warn" | "error", msg: string, data?: unknown) => void;
}

/** Gate lookup through the SonarCloud API; a network error counts as PENDING. */
export function sonarGate(projectKey = GATE_PROJECT, env: NodeJS.ProcessEnv = process.env, fetchFn: typeof fetch = fetch) {
  return async (pr: number): Promise<GateStatus> => {
    const token = env["SONAR_TOKEN"];
    if (!token) throw new Error("SONAR_TOKEN is not set");
    try {
      return await checkGate({ projectKey, pullRequest: pr }, token, fetchFn);
    } catch {
      return "PENDING";
    }
  };
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function createBailiff(deps: BailiffDeps) {
  const run = deps.exec ?? realExec;
  const repo = deps.repo ?? ALLOWED_REPO;
  const remote = deps.remote ?? "fork";
  const gh = deps.ghBin ?? "gh";
  const sleep = deps.sleep ?? realSleep;
  const log = deps.log ?? (() => undefined);
  const gate = deps.gate ?? sonarGate();

  const git = (args: string[]) => run("git", args, { cwd: deps.dir, timeoutMs: 120_000 });
  const ghRun = (args: string[]) => run(gh, args, { cwd: deps.dir, timeoutMs: 120_000 });

  async function lookup(branch: string): Promise<{ number: number; url: string; draft: boolean } | undefined> {
    const r = await ghRun(["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--json", "number,url,isDraft"]);
    if (r.code !== 0) return undefined;
    try {
      const list = JSON.parse(r.stdout) as { number: number; url: string; isDraft?: boolean }[];
      const first = list[0];
      return first ? { number: first.number, url: first.url, draft: first.isDraft ?? true } : undefined;
    } catch {
      return undefined;
    }
  }

  const candidates = (base: string): string[] => [base, ...Array.from({ length: MAX_BRANCH_SUFFIX - 1 }, (_, i) => `${base}-${i + 2}`)];

  /** The remote branch name to use: ours if it already points at our commit, else the next free "-N". Never force. */
  async function chooseRemoteBranch(base: string): Promise<string> {
    const local = (await git(["rev-parse", base])).stdout.trim();
    for (const name of candidates(base)) {
      const r = await git(["ls-remote", "--heads", remote, name]);
      const remoteSha = r.stdout.trim().split(/\s+/)[0];
      if (!remoteSha || remoteSha === local) return name;
    }
    throw new Error(`no free remote branch name for ${base}`);
  }

  return async function openPr(fix: FixResult, ch: Charge, c: Case, j?: Judgement): Promise<PrRecord> {
    assertAllowedRepo(repo);
    assertHexId(ch.chargeId, "chargeId");
    if (fix.branch !== `night-court/${ch.chargeId}`) throw new Error(`unexpected branch name ${safeText(fix.branch, 80)}`);
    const url = (await git(["remote", "get-url", remote])).stdout.trim();
    if (!remoteMatchesRepo(url, repo)) throw new Error(`remote ${remote} (${url}) is not ${repo}`);
    const key = `${c.caseId}:${ch.chargeId}`;

    // Eval mode: the PR targets a base branch at F^ on the fork, created once and never forced.
    let baseBranch = "main";
    if (fix.base) {
      const baseSha = fix.baseSha;
      if (!EVAL_BASE.test(fix.base) || !isHexId(baseSha)) throw new Error(`invalid eval base ${safeText(fix.base, 80)}`);
      const remoteSha = async () => (await git(["ls-remote", "--heads", remote, fix.base!])).stdout.trim().split(/\s+/)[0];
      await runEffect<JsonValue>(
        `evalbase:${fix.base}`,
        async () => {
          const have = await remoteSha();
          if (have && have !== baseSha) throw new Error(`${fix.base} exists on ${remote} at a different commit; not forcing`);
          if (!have) {
            const p = await git(["push", "--", remote, `${baseSha}:refs/heads/${fix.base}`]);
            if (p.code !== 0) throw new Error(`git push of base failed: ${p.stderr.trim().slice(0, 300)}`);
          }
          return { base: fix.base!, sha: baseSha };
        },
        async () => ((await remoteSha()) === baseSha ? { base: fix.base!, sha: baseSha } : undefined),
        deps.effects,
      );
      baseBranch = fix.base;
    }

    const created = await runEffect<JsonValue>(
      key,
      async () => {
        const branch = await chooseRemoteBranch(fix.branch);
        const pushed = await git(["push", "--", remote, `${fix.branch}:refs/heads/${branch}`]);
        if (pushed.code !== 0) throw new Error(`git push failed: ${pushed.stderr.trim().slice(0, 300)}`);
        // Model-derived text goes in as --title=<value> and a body FILE, never as a bare argument.
        const tmp = mkdtempSync(path.join(tmpdir(), "nc-pr-"));
        let r: Awaited<ReturnType<ExecFn>>;
        try {
          const bodyFile = path.join(tmp, "body.md");
          writeFileSync(bodyFile, buildPrBody(fix, ch, c, j));
          r = await ghRun([
            "pr", "create", "--draft", "--repo", repo, "--base", baseBranch, "--head", branch,
            `--title=${prTitle(fix, ch)}`, `--body-file=${bodyFile}`,
          ]);
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
        const number = prNumberFromUrl(r.stdout);
        if (r.code !== 0 || number === undefined) throw new Error(`gh pr create failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
        return { key, number, url: r.stdout.trim().split(/\s+/).pop()!, draft: true } as unknown as JsonValue;
      },
      async () => {
        for (const name of candidates(fix.branch)) {
          const found = await lookup(name);
          if (found) return { key, number: found.number, url: found.url, draft: found.draft } as unknown as JsonValue;
        }
        return undefined;
      },
      deps.effects,
    );
    const record = created.result as unknown as PrRecord;
    log("info", `pr ${created.how}: #${record.number}`, { key });

    // Poll the SonarQube gate on the PR: every 30 s, at most 10 min.
    let status: GateStatus = "PENDING";
    const pollMs = deps.pollMs ?? GATE_POLL_MS;
    const maxWait = deps.maxWaitMs ?? GATE_MAX_WAIT_MS;
    for (let waited = 0; ; waited += pollMs) {
      status = await gate(record.number);
      if (status === "OK" || status === "ERROR" || waited + pollMs > maxWait) break;
      await sleep(pollMs);
    }
    log(status === "OK" ? "info" : "warn", `gate ${status} on PR #${record.number}`, { key });

    if (status !== "OK") return { ...record, draft: true, gate: status };

    await runEffect<JsonValue>(
      `ready:${key}`,
      async () => {
        const r = await ghRun(["pr", "ready", String(record.number), "--repo", repo]);
        if (r.code !== 0) throw new Error(`gh pr ready failed: ${r.stderr.trim().slice(0, 300)}`);
        return { ready: true };
      },
      async () => {
        const r = await ghRun(["pr", "view", String(record.number), "--repo", repo, "--json", "isDraft"]);
        try {
          return r.code === 0 && (JSON.parse(r.stdout) as { isDraft?: boolean }).isDraft === false ? { ready: true } : undefined;
        } catch {
          return undefined;
        }
      },
      deps.effects,
    );
    return { ...record, draft: false, gate: "OK" };
  };
}
