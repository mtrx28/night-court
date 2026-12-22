import { readFileSync } from "node:fs";
import path from "node:path";
import type { Case, Charge, FixResult, Judgement } from "../contracts/types.ts";
import { exec as realExec, type ExecFn } from "../sandbox/exec.ts";
import { evalFixFor } from "../judge/intent.ts";
import { assertHexId, safeTestPathIn } from "../safety/sanitize.ts";
import { safeText } from "../safety/sanitize.ts";
import { safeJoin, type Sandbox } from "../sandbox/sandbox.ts";
import { newFailures } from "../sandbox/vitest-report.ts";
import { runTirion as realRunTirion, type TirionRequest, type TirionResult } from "../tirion/tirion.ts";

export const DEFENSE_PROMPT =
  "Make this failing test pass with a minimal fix in src/. Don't edit the test, don't add dependencies, don't run git.";

const IGNORED_PREFIXES = [".tirion/", ".agents/"];

export function buildDefensePrompt(ch: Charge): string {
  return [
    DEFENSE_PROMPT,
    "",
    `Failing test: ${ch.testPath}`,
    `Behaviour it pins down: ${ch.claim}`,
    "The test passed before the regression was merged; restore that behaviour with the smallest change.",
  ].join("\n");
}

/** Paths from `git status --porcelain`; for renames the new path. */
export function parsePorcelain(out: string): string[] {
  return out
    .split(/\r?\n/)
    .filter((l) => l.length > 3)
    .map((l) => {
      const p = l.slice(3);
      return (p.includes(" -> ") ? p.split(" -> ").pop()! : p).replaceAll('"', "").trim();
    });
}

/** Why a change set is out of bounds for the Defense: source edits under src/ only, plus the charge's test. */
export function scopeViolations(changed: readonly string[], testPath: string): string[] {
  const test = testPath.replaceAll("\\", "/");
  return changed.filter((p) => {
    const f = p.replaceAll("\\", "/");
    if (f === test || IGNORED_PREFIXES.some((x) => f.startsWith(x))) return false;
    return !f.startsWith("src/");
  });
}

export function fixCommitMessage(claim: string, chargeId: string): string {
  return `fix: ${safeText(claim, 150)} (Night Court ${safeText(chargeId, 40)})`;
}

export interface DefenseDeps {
  sandbox: Sandbox;
  /** The sandbox checkout directory. */
  dir: string;
  /** URL of the fork, used as the "fork" remote of the sandbox. Never the upstream. */
  forkUrl: string;
  /** Eval mode only: B sha -> F sha. The Defense then branches from F^ (the bug still exists) instead of fork main. */
  evalFixes?: Record<string, string>;
  exec?: ExecFn;
  tirion?: (req: TirionRequest) => Promise<TirionResult>;
  timeoutSec?: number;
  log?: (level: "info" | "warn" | "error", msg: string, data?: unknown) => void;
}

export const FORK_REMOTE = "fork";

export function createDefense(deps: DefenseDeps) {
  const run = deps.exec ?? realExec;
  const tirion = deps.tirion ?? ((req: TirionRequest) => realRunTirion(req));
  const log = deps.log ?? (() => undefined);

  async function git(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return run("git", args, { cwd: deps.dir, timeoutMs: 120_000 });
  }

  async function ensureForkRemote(): Promise<void> {
    const have = await git(["remote", "get-url", FORK_REMOTE]);
    if (have.code !== 0) await git(["remote", "add", FORK_REMOTE, deps.forkUrl]);
    else if (have.stdout.trim() !== deps.forkUrl) await git(["remote", "set-url", FORK_REMOTE, deps.forkUrl]);
  }

  return async function defend(
    ch: Charge,
    c: Case,
    _j: Judgement,
    opts: { model: string; budgetUsd: number },
  ): Promise<FixResult> {
    assertHexId(ch.chargeId, "chargeId");
    const branch = `night-court/${ch.chargeId}`;
    if (!safeTestPathIn(deps.dir, ch.testPath)) throw new Error(`unsafe test path: ${safeText(String(ch.testPath), 80)}`);
    let cost = 0;
    const meta: { sessionId?: string; base?: string; baseSha?: string } = {};
    const done = (status: FixResult["status"], note: string, extra: Partial<FixResult> = {}): FixResult => {
      log(status === "fixed" ? "info" : "warn", `defense ${status}: ${note}`, { chargeId: ch.chargeId });
      const r: FixResult = {
        chargeId: ch.chargeId,
        status,
        branch,
        diffStat: "",
        suitePasses: false,
        newTestPasses: false,
        gate: status === "fixed" ? "PENDING" : "NONE",
        model: opts.model,
        costUsd: cost,
        note,
        ...extra,
      };
      if (meta.sessionId) r.tirionSessionId = meta.sessionId;
      if (meta.base && meta.baseSha) {
        r.base = meta.base;
        r.baseSha = meta.baseSha;
      }
      return r;
    };

    // 1. Branch from the CURRENT fork main.
    await ensureForkRemote();
    const fixSha = deps.evalFixes ? evalFixFor(deps.evalFixes, c.commit.sha) : undefined;
    let startRef = `${FORK_REMOTE}/main`;
    if (fixSha) {
      // Eval: start where the bug still exists, just before the upstream fix.
      assertHexId(fixSha, "eval fix sha");
      startRef = `${fixSha}^`;
      meta.base = `night-court/eval-base-${fixSha.slice(0, 7)}`;
    } else {
      const fetched = await git(["fetch", FORK_REMOTE, "main"]);
      if (fetched.code !== 0) return done("no-gated-fix", `could not fetch fork main: ${fetched.stderr.trim().slice(0, 200)}`);
    }
    await deps.sandbox.checkout(startRef);
    const created = await git(["checkout", "-B", branch, "--"]);
    if (created.code !== 0) return done("no-gated-fix", `could not create ${branch}: ${created.stderr.trim().slice(0, 200)}`);
    const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
    if (meta.base) meta.baseSha = head;

    // 2. The test must fail on current main, otherwise someone already fixed it.
    deps.sandbox.writeTestFile(ch.testPath, ch.testCode);
    const onMain = await deps.sandbox.runTest(head, ch.testPath, { runs: 1, variant: "default" });
    if (onMain.passes === onMain.runs) return done("no-gated-fix", "already fixed on main");
    if (onMain.errors > 0) return done("no-gated-fix", "the test errors on current main (not a clean failure)");

    // 3. Baseline suite on main, so pre-existing failures are not blamed on the fix.
    const baseline = await deps.sandbox.runSuite();
    if (!baseline.completed) log("warn", "baseline suite did not complete", { chargeId: ch.chargeId });

    // 4. Tirion BUILD mode.
    const t = await tirion({
      prompt: buildDefensePrompt(ch),
      cwd: deps.dir,
      model: opts.model,
      timeoutSec: deps.timeoutSec ?? 900,
      role: "defense",
      mode: "build",
    });
    cost += t.costUsd;
    meta.sessionId = t.sessionId;
    if (!t.ok) return done("no-gated-fix", `tirion did not complete (${t.reason ?? `exit ${String(t.exitCode)}`})`);

    // 5. Guard rails: the test is untouched, and the change stays in src/.
    const onDisk = readFileSync(safeJoin(deps.dir, ch.testPath), "utf8");
    if (onDisk !== ch.testCode) return done("no-gated-fix", "the Defense edited the test");
    const changed = parsePorcelain((await git(["status", "--porcelain", "-uall"])).stdout);
    const bad = scopeViolations(changed, ch.testPath);
    if (bad.length > 0) return done("no-gated-fix", `changes outside src/: ${bad.slice(0, 5).join(", ")}`);
    if (!changed.some((p) => p.replaceAll("\\", "/").startsWith("src/"))) return done("no-gated-fix", "no change under src/");

    // 6. Evidence: the new test 3x, the full suite once.
    const again = await deps.sandbox.runTest(head, ch.testPath, { runs: 3, variant: "default" });
    const newTestPasses = again.passes === 3;
    const suite = await deps.sandbox.runSuite();
    const testRel = ch.testPath.replaceAll("\\", "/");
    const fresh = newFailures(baseline.failed, suite.failed).filter((f) => !f.replaceAll("\\", "/").includes(testRel));
    const suitePasses = suite.completed && fresh.length === 0;
    const flags = { newTestPasses, suitePasses };
    if (!newTestPasses) return done("no-gated-fix", `the new test passed ${again.passes}/3 after the fix`, flags);
    if (!suitePasses) {
      const why = suite.completed ? `fix breaks ${fresh.length} test(s), e.g. ${fresh[0]}` : "the full suite did not complete";
      return done("no-gated-fix", why, flags);
    }

    // 7. Commit locally. No push here: the Bailiff owns that side effect.
    const files = [...changed.filter((p) => p.replaceAll("\\", "/").startsWith("src/")), testRel];
    await git(["add", "--", ...files.map((f) => path.posix.normalize(f.replaceAll("\\", "/")))]);
    const committed = await git([
      "-c", "user.name=Night Court",
      "-c", "user.email=night-court@users.noreply.github.com",
      "commit", `--message=${fixCommitMessage(ch.claim, ch.chargeId)}`,
    ]);
    if (committed.code !== 0) return done("no-gated-fix", `commit failed: ${committed.stderr.trim().slice(0, 200)}`, flags);
    const diffStat = (await git(["show", "--stat", "--format=", "HEAD"])).stdout.trim();
    return done("fixed", "fix committed locally; gate pending", { ...flags, diffStat });
  };
}
