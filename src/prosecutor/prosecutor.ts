import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Case, Charge, ProsecuteFailure } from "../contracts/types.ts";
import { assertHexId } from "../safety/sanitize.ts";
import { exec as realExec, type ExecFn } from "../sandbox/exec.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import { runTirion as realRunTirion, type TirionRequest, type TirionResult } from "../tirion/tirion.ts";

export const TEST_DIR = "test/night-court/";
export const DEFAULT_MAX_CHARGES = 2;
const MAX_DIFF_CHARS = 30_000;
const MAX_EXCERPT_LINES = 60;
const MAX_EXCERPT_FILES = 3;

export interface RawCharge {
  claim: string;
  oracle: { source: string; ref: string };
  testPath: string;
  testCode: string;
}

export type ParseResult = { ok: true; charges: RawCharge[] } | { ok: false; error: string };

/** chargeId per CONTRACTS.md: first 12 hex chars of sha256(caseId + kind + testPath + claim). */
export function computeChargeId(caseId: string, kind: string, testPath: string, claim: string): string {
  return createHash("sha256").update(caseId + kind + testPath + claim).digest("hex").slice(0, 12);
}

/** Keep whole file diffs where possible; say so when anything was cut. */
export function truncateDiff(diff: string, max = MAX_DIFF_CHARS): string {
  if (diff.length <= max) return diff;
  const boundary = diff.lastIndexOf("\ndiff --git", max);
  const cut = boundary > 0 ? boundary : max;
  return `${diff.slice(0, cut)}\n\n[diff truncated: ${diff.length - cut} more characters not shown]\n`;
}

export function excerpt(text: string, maxLines = MAX_EXCERPT_LINES): string {
  const lines = text.split(/\r?\n/);
  if (lines.length <= maxLines) return lines.join("\n");
  return `${lines.slice(0, maxLines).join("\n")}\n[... ${lines.length - maxLines} more lines]`;
}

export interface PromptInput {
  message: string;
  diff: string;
  maxCharges: number;
  parentSha: string;
  testExcerpts: { path: string; text: string }[];
}

export function buildPrompt(i: PromptInput): string {
  const tests = i.testExcerpts.length
    ? i.testExcerpts.map((t) => `--- ${t.path} ---\n${t.text}`).join("\n\n")
    : "(no existing test file imports the changed modules)";
  return [
    "You are the Prosecutor in Night Court. A commit was just merged. Write regression tests that pin down behaviour this commit CHANGED.",
    "",
    "RULE OF EVIDENCE: each test must PASS on the parent commit and FAIL on the merge commit (the checked-out tree).",
    "The parent commit is the oracle: assert what the parent did, not what you think is right.",
    "Do not mock or stub the module under test. Do not use real time, timers or network. Do not assert exact error message strings.",
    `Each test file must be new, under ${TEST_DIR}, import vitest, and import from the source the way the existing tests below do.`,
    `Your test file lives in ${TEST_DIR}, two directories below the repo root. The existing tests below sit in test/, so adjust every relative import by one extra "../" (for example "../../src/index.ts" and "../_setup.ts").`,
    "Focus on behaviour the diff REMOVED or altered (its '-' lines), e.g. a dropped call, a changed condition or default.",
    "You may only read files here; do not try to run anything or edit files.",
    "",
    `Commit message:\n${i.message}`,
    "",
    `Diff:\n${i.diff}`,
    "",
    `Existing tests that import the changed modules:\n${tests}`,
    "",
    `Answer with strict JSON only, no prose and no code fences, up to ${i.maxCharges} charges. If you cannot find a behaviour change you can pin down, answer {"charges": []}.`,
    "Shape:",
    `{"charges":[{"claim":"one line: what changed","oracle":{"source":"parent","ref":"${i.parentSha}"},"testPath":"${TEST_DIR}<name>.test.ts","testCode":"<full vitest file>"}]}`,
  ].join("\n");
}

/** Contents of the first ``` fence (an optional `json` tag is dropped), or undefined. Linear scan. */
export function fencedBlock(text: string): string | undefined {
  const open = text.indexOf("```");
  if (open < 0) return undefined;
  const close = text.indexOf("```", open + 3);
  if (close < 0) return undefined;
  let inner = text.slice(open + 3, close);
  if (inner.startsWith("json")) inner = inner.slice(4);
  return inner.trim();
}

function extractJson(text: string): unknown {
  const fenced = fencedBlock(text);
  const candidates = [text.trim()];
  if (fenced) candidates.push(fenced);
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {
      // try the next candidate
    }
  }
  throw new Error("no valid JSON found");
}

const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/** Validate the model's answer. An empty list is valid; a list with no usable item is not. */
export function parseCharges(text: string, parentSha: string, maxCharges: number): ParseResult {
  let data: unknown;
  try {
    data = extractJson(text);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  const list = Array.isArray(data) ? data : (data as { charges?: unknown } | null)?.charges;
  if (!Array.isArray(list)) return { ok: false, error: 'expected {"charges": [...]}' };
  const charges: RawCharge[] = [];
  for (const item of list) {
    const o = item as Partial<RawCharge> | null;
    if (!o || typeof o !== "object") continue;
    if (!isNonEmptyString(o.claim) || !isNonEmptyString(o.testPath) || !isNonEmptyString(o.testCode)) continue;
    // The parent commit is the only oracle for a regression charge, whatever the model wrote.
    charges.push({
      claim: o.claim.trim().split(/\r?\n/)[0]!,
      oracle: { source: "parent", ref: parentSha },
      testPath: o.testPath.trim(),
      testCode: o.testCode,
    });
    if (charges.length >= maxCharges) break;
  }
  if (list.length > 0 && charges.length === 0) return { ok: false, error: "no charge had claim, testPath and testCode" };
  return { ok: true, charges };
}

export interface ProsecutorDeps {
  sandbox: Sandbox;
  /** The sandbox checkout directory (where the merge sha is checked out). */
  dir: string;
  exec?: ExecFn;
  tirion?: (req: TirionRequest) => Promise<TirionResult>;
  timeoutSec?: number;
  log?: (level: "info" | "warn" | "error", msg: string, data?: unknown) => void;
}

export interface ProsecuteOptions {
  maxCharges?: number;
  model: string;
  budgetUsd: number;
  onFailure?: (f: ProsecuteFailure) => void;
}

export function createProsecutor(deps: ProsecutorDeps) {
  const run = deps.exec ?? realExec;
  const tirion = deps.tirion ?? ((req: TirionRequest) => realRunTirion(req));
  const log = deps.log ?? (() => undefined);

  async function git(args: string[]): Promise<string> {
    const r = await run("git", args, { cwd: deps.dir, timeoutMs: 60_000 });
    return r.code === 0 ? r.stdout : "";
  }

  async function gatherTests(files: string[]): Promise<{ path: string; text: string }[]> {
    const found = new Set<string>();
    for (const f of files) {
      if (!/\.(ts|js|mts|mjs|tsx)$/.test(f) || /(^|\/)test\//.test(f) || /\.test\./.test(f)) continue;
      const base = path.posix.basename(f).replace(/\.[^.]+$/, "");
      const out = await git(["grep", "-l", "-F", `/${base}`, "--", "test/**/*.test.ts", "test/*.test.ts"]);
      for (const line of out.split(/\r?\n/)) if (line.trim()) found.add(line.trim());
      if (found.size >= MAX_EXCERPT_FILES) break;
    }
    const result: { path: string; text: string }[] = [];
    for (const p of [...found].slice(0, MAX_EXCERPT_FILES)) {
      try {
        result.push({ path: p, text: excerpt(readFileSync(path.join(deps.dir, p), "utf8")) });
      } catch {
        // unreadable file: skip it
      }
    }
    return result;
  }

  async function prepare(c: Case, maxCharges: number): Promise<string> {
    assertHexId(c.commit.sha, "commit sha");
    assertHexId(c.commit.parentSha, "parent sha");
    await deps.sandbox.checkout(c.commit.sha);
    const diff = truncateDiff(await git(["show", "--patch", "--stat", "--format=", c.commit.sha, "--"]));
    return buildPrompt({
      message: c.commit.message,
      diff,
      maxCharges,
      parentSha: c.commit.parentSha,
      testExcerpts: await gatherTests(c.commit.filesChanged),
    });
  }

  /** Re-file one charge after the Judge acquitted it, once, with the Judge's feedback. Keeps the chargeId. */
  async function retry(prev: Charge, c: Case, feedback: string, opts: { model: string }): Promise<Charge | undefined> {
    const prompt = await prepare(c, 1);
    const r = await tirion({
      prompt: `${prompt}\n\nYour previous test (${prev.testPath}):\n${prev.testCode}\n\nJudge feedback: ${feedback}\nWrite one replacement test that fixes this. Answer with the strict JSON object only.`,
      cwd: deps.dir,
      model: opts.model,
      timeoutSec: deps.timeoutSec ?? 300,
      role: "prosecutor",
      mode: "ask",
    });
    if (!r.ok) {
      log("warn", "prosecutor retry failed", { chargeId: prev.chargeId, reason: r.reason });
      return undefined;
    }
    const parsed = parseCharges(r.text, c.commit.parentSha, 1);
    const raw = parsed.ok ? parsed.charges[0] : undefined;
    if (!raw) {
      log("warn", "prosecutor retry gave no usable charge", { chargeId: prev.chargeId });
      return undefined;
    }
    const revised: Charge = { ...prev, claim: raw.claim, testPath: raw.testPath, testCode: raw.testCode, costUsd: r.costUsd };
    if (r.sessionId) revised.tirionSessionId = r.sessionId;
    return revised;
  }

  async function prosecute(c: Case, opts: ProsecuteOptions): Promise<Charge[]> {
    const maxCharges = opts.maxCharges ?? DEFAULT_MAX_CHARGES;
    const fail = (f: ProsecuteFailure, msg: string, data?: unknown): Charge[] => {
      log(f === "provider-error" ? "error" : "warn", msg, data);
      opts.onFailure?.(f);
      return [];
    };
    const prompt = await prepare(c, maxCharges);

    let spent = 0;
    let sessionId: string | undefined;
    let parsed: ParseResult = { ok: false, error: "not run" };
    for (let attempt = 1; attempt <= 2; attempt++) {
      const retryNote =
        attempt === 1
          ? ""
          : `\n\nYour previous answer was not valid (${parsed.ok ? "" : parsed.error}). Answer with the strict JSON object only.`;
      const r = await tirion({
        prompt: prompt + retryNote,
        cwd: deps.dir,
        model: opts.model,
        timeoutSec: deps.timeoutSec ?? 300,
        role: "prosecutor",
        mode: "ask",
      });
      spent += r.costUsd;
      sessionId = r.sessionId ?? sessionId;
      if (r.reason === "provider-error") {
        return fail("provider-error", "provider failure while prosecuting", { attempts: r.attempts, caseId: c.caseId });
      }
      if (!r.ok) {
        parsed = { ok: false, error: `tirion not ok (${r.reason ?? `exit ${String(r.exitCode)}`})` };
      } else {
        parsed = parseCharges(r.text, c.commit.parentSha, maxCharges);
      }
      if (parsed.ok) break;
      log("warn", `invalid prosecutor answer (attempt ${attempt})`, { error: parsed.error });
      if (spent >= opts.budgetUsd) break;
    }
    if (!parsed.ok) return fail("invalid-json", "prosecutor answer invalid after retry", { error: parsed.error });

    const each = parsed.charges.length ? spent / parsed.charges.length : 0;
    return parsed.charges.map((raw): Charge => {
      const charge: Charge = {
        chargeId: computeChargeId(c.caseId, "regression", raw.testPath, raw.claim),
        caseId: c.caseId,
        kind: "regression",
        claim: raw.claim,
        oracle: { source: "parent", ref: raw.oracle.ref },
        testPath: raw.testPath,
        testCode: raw.testCode,
        model: opts.model,
        costUsd: each,
      };
      if (sessionId) charge.tirionSessionId = sessionId;
      return charge;
    });
  }

  return Object.assign(prosecute, { retry });
}
