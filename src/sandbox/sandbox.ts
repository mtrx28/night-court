import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { EvidenceRun } from "../contracts/types.ts";
import { exec as realExec, type ExecFn } from "./exec.ts";
import {
  buildTestEnv,
  buildVitestArgs,
  classifyRun,
  summarize,
  buildSuiteArgs,
  failureDetail,
  classifySuite,
  type SuiteResult,
  type RunOutcome,
  type Variant,
} from "./vitest-report.ts";

export interface SandboxOptions {
  /** The clone Night Court owns, e.g. workspace/sandbox. */
  dir: string;
  /** Where the sandbox is cloned from, e.g. workspace/target. */
  sourceDir: string;
  /** pnpm store, e.g. workspace/.pnpm-store. */
  storeDir: string;
  /** Path to the pnpm shim, e.g. node_modules/.bin/pnpm.cmd. */
  pnpmBin: string;
  perRunTimeoutMs?: number;
  installTimeoutMs?: number;
  exec?: ExecFn;
}

export interface RunTestOptions {
  runs: number;
  variant: Variant;
}

export interface Sandbox {
  ensureClone(): Promise<void>;
  checkout(sha: string): Promise<void>;
  writeTestFile(relPath: string, code: string): void;
  runTest(sha: string, testFile: string, opts: RunTestOptions): Promise<EvidenceRun>;
  /** The whole test suite once, on whatever is checked out. */
  runSuite(timeoutMs?: number): Promise<SuiteResult>;
}

export function hashLockfile(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Reject paths that would escape the checkout. */
export function safeJoin(root: string, rel: string): string {
  const full = path.resolve(root, rel);
  const relative = path.relative(path.resolve(root), full);
  if (relative.startsWith("..") || path.isAbsolute(relative) || relative === "") {
    throw new Error(`path escapes sandbox: ${rel}`);
  }
  return full;
}

export function createSandbox(options: SandboxOptions): Sandbox {
  const run = options.exec ?? realExec;
  const dir = path.resolve(options.dir);
  const perRunTimeoutMs = options.perRunTimeoutMs ?? 120_000;
  const installTimeoutMs = options.installTimeoutMs ?? 600_000;
  const lockMarker = path.join(dir, "node_modules", ".nc-lock-hash");
  const lockFile = path.join(dir, "pnpm-lock.yaml");

  async function git(args: string[], cwd = dir): Promise<void> {
    const r = await run("git", args, { cwd, timeoutMs: 120_000 });
    if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim() || r.stdout.trim()}`);
  }

  async function ensureClone(): Promise<void> {
    if (existsSync(path.join(dir, ".git"))) return;
    mkdirSync(path.dirname(dir), { recursive: true });
    await git(["clone", path.resolve(options.sourceDir), dir], path.dirname(dir));
  }

  async function installIfNeeded(): Promise<void> {
    if (!existsSync(lockFile)) return;
    const current = hashLockfile(readFileSync(lockFile, "utf8"));
    const last = existsSync(lockMarker) ? readFileSync(lockMarker, "utf8").trim() : "";
    if (current === last) return;
    const r = await run(
      path.resolve(options.pnpmBin),
      [
        "install",
        "--frozen-lockfile",
        "--package-import-method=copy",
        `--store-dir=${path.resolve(options.storeDir)}`,
      ],
      { cwd: dir, timeoutMs: installTimeoutMs, shell: true },
    );
    if (r.code !== 0) throw new Error(`pnpm install failed: ${r.stderr.trim().slice(-500)}`);
    mkdirSync(path.dirname(lockMarker), { recursive: true });
    writeFileSync(lockMarker, current);
  }

  async function checkout(sha: string): Promise<void> {
    await ensureClone();
    const have = await run("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: dir, timeoutMs: 30_000 });
    if (have.code !== 0) await git(["fetch", "origin"]); // new commits arrive after the Clerk syncs the target
    await git(["checkout", "--force", "--detach", sha]);
    await git(["clean", "-fdx", "-e", "node_modules"]);
    await installIfNeeded();
  }

  function writeTestFile(relPath: string, code: string): void {
    const full = safeJoin(dir, relPath);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, code);
  }

  async function runTest(sha: string, testFile: string, opts: RunTestOptions): Promise<EvidenceRun> {
    const entry = path.join(dir, "node_modules", "vitest", "vitest.mjs");
    const tmp = mkdtempSync(path.join(tmpdir(), "nc-vitest-"));
    const outcomes: RunOutcome[] = [];
    let detail: string | undefined;
    const started = Date.now();
    try {
      for (let i = 0; i < opts.runs; i++) {
        const outFile = path.join(tmp, `report-${i}.json`);
        const r = await run(
          process.execPath,
          [entry, ...buildVitestArgs(testFile, opts.variant, outFile)],
          { cwd: dir, env: buildTestEnv(opts.variant, process.env), timeoutMs: perRunTimeoutMs },
        );
        const report = existsSync(outFile) ? readFileSync(outFile, "utf8") : undefined;
        const outcome = classifyRun({ timedOut: r.timedOut, report });
        outcomes.push(outcome);
        if (outcome !== "pass" && detail === undefined) detail = failureDetail(report);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    const summary = summarize(sha, opts.variant, outcomes, Date.now() - started);
    return detail ? { ...summary, detail } : summary;
  }

  async function runSuite(timeoutMs = 600_000): Promise<SuiteResult> {
    const entry = path.join(dir, "node_modules", "vitest", "vitest.mjs");
    const tmp = mkdtempSync(path.join(tmpdir(), "nc-suite-"));
    try {
      const outFile = path.join(tmp, "suite.json");
      const r = await run(process.execPath, [entry, ...buildSuiteArgs(outFile)], {
        cwd: dir,
        env: buildTestEnv("default", process.env),
        timeoutMs,
      });
      const report = existsSync(outFile) ? readFileSync(outFile, "utf8") : undefined;
      return classifySuite({ timedOut: r.timedOut, report });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  return { ensureClone, checkout, writeTestFile, runTest, runSuite };
}
