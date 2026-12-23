import type { Case, Charge, Judgement } from "../contracts/types.ts";
import { truncateDiff } from "../prosecutor/prosecutor.ts";
import { CHANGE_TYPES, conventionalType } from "../ranker/commit-type.ts";
import type { TirionRequest, TirionResult } from "../tirion/tirion.ts";

export interface IntentCandidate {
  candidate: "intended" | "unknown";
  reason: string;
}

export type IntentAnswer = { intended: boolean | "unclear"; reason: string };
export type IntentOutcome = "intended" | "unclear" | "unintended";

const STOP = new Set(["that", "this", "with", "from", "when", "which", "returns", "return", "now", "not", "the", "and", "for", "was", "are", "has", "have", "into", "instead", "before", "after"]);

function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .filter((w) => w.length >= 4 && !STOP.has(w)),
  );
}

/** True when the message/PR body shares at least two distinctive words with the claim. */
export function describesBehaviour(claim: string, message: string, prBody?: string): boolean {
  const text = words(`${message}\n${prBody ?? ""}`);
  let shared = 0;
  for (const w of words(claim)) if (text.has(w) && ++shared >= 2) return true;
  return false;
}

/** Deterministic first pass: a fix/feat/revert type or text that clearly describes the change makes it a candidate "intended". */
export function deterministicIntent(claim: string, message: string, prBody?: string): IntentCandidate {
  const type = conventionalType(message);
  if (type && CHANGE_TYPES.has(type)) return { candidate: "intended", reason: `commit type ${type}` };
  if (describesBehaviour(claim, message, prBody)) {
    return { candidate: "intended", reason: "the commit message or PR text describes this behaviour" };
  }
  return { candidate: "unknown", reason: type ? `commit type ${type} does not announce a behaviour change` : "no conventional type and no matching description" };
}

export function buildIntentPrompt(i: { claim: string; message: string; prBody?: string; diff: string; hint: IntentCandidate }): string {
  return [
    "You are the Intent Gate in Night Court. A test passes on the parent commit and fails on the merge commit, so this commit CHANGED behaviour.",
    "Decide whether the author clearly INTENDED that change. You may only read; do not run anything or edit files.",
    "",
    `Claim: ${i.claim}`,
    `Commit message:\n${i.message}`,
    `PR description:\n${i.prBody?.trim() || "(none)"}`,
    `Deterministic hint: ${i.hint.candidate} (${i.hint.reason})`,
    `Diff:\n${i.diff}`,
    "",
    'Answer with strict JSON only, no prose and no code fences: {"intended": true | false | "unclear", "reason": "<one line>"}',
    'true = the message, PR text or code comments clearly describe this change. false = the commit looks behaviour-preserving (refactor, perf, chore, deps, build) and the change looks accidental. "unclear" = you cannot tell.',
  ].join("\n");
}

export function parseIntentAnswer(text: string): IntentAnswer | undefined {
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first < 0 || last <= first) return undefined;
  try {
    const o = JSON.parse(text.slice(first, last + 1)) as { intended?: unknown; reason?: unknown };
    const intended = o.intended;
    if (intended !== true && intended !== false && intended !== "unclear") return undefined;
    const reason = typeof o.reason === "string" && o.reason.trim() ? o.reason.trim().split(/\r?\n/)[0]! : "no reason given";
    return { intended, reason };
  } catch {
    return undefined;
  }
}

/**
 * Pure decision. Only a model answer of intended:false that does not contradict the deterministic
 * candidate keeps the charge convicted; everything else becomes a morning question.
 */
export function decideIntent(det: IntentCandidate, answer: IntentAnswer | undefined): { outcome: IntentOutcome; reason: string } {
  if (!answer) return { outcome: det.candidate === "intended" ? "intended" : "unclear", reason: det.reason };
  if (answer.intended === true) return { outcome: "intended", reason: answer.reason };
  if (answer.intended === "unclear") return { outcome: "unclear", reason: answer.reason };
  // intended:false
  if (det.candidate === "intended") return { outcome: "unclear", reason: `model says unintended (${answer.reason}) but ${det.reason}` };
  return { outcome: "unintended", reason: answer.reason };
}

export function intentQuestion(outcome: IntentOutcome, sha: string, claim: string, reason: string): string | undefined {
  const short = sha.slice(0, 7);
  if (outcome === "unintended") return undefined;
  if (outcome === "intended") return `${short}: ${claim}. Looks intended (${reason}); confirm?`;
  return `${short}: ${claim}. The commit message doesn't clearly say so. Intended?`;
}

/** Eval oracle: the bug-introducing sha maps to the later upstream commit that restored the behaviour. */
export function evalFixFor(map: Record<string, string> | undefined, sha: string): string | undefined {
  if (!map) return undefined;
  for (const [b, f] of Object.entries(map)) if (sha.startsWith(b) || b.startsWith(sha)) return f;
  return undefined;
}

export interface IntentGateDeps {
  /** Eval mode only: B sha -> F sha. A conviction on B is UNINTENDED, no model call. */
  evalFixes?: Record<string, string>;
  tirion: (req: TirionRequest) => Promise<TirionResult>;
  /** Patch text of the merge commit. */
  diff: (c: Case) => Promise<string>;
  cwd: string;
  model: string;
  timeoutSec?: number;
}

/** After a "convicted" verdict: decide whether the change was intended. Other verdicts pass through. */
export function createIntentGate(deps: IntentGateDeps) {
  return async function intentGate(j: Judgement, ch: Charge, c: Case): Promise<Judgement> {
    if (j.verdict !== "convicted") return j;
    const fixSha = evalFixFor(deps.evalFixes, c.commit.sha);
    if (fixSha) {
      const reason = `behaviour later restored upstream by ${fixSha.slice(0, 7)}`;
      const revised: Charge = { ...ch, oracle: { source: "commit-message", ref: fixSha } };
      return {
        ...j,
        notes: [...j.notes, `intent gate: unintended (EVAL oracle): ${reason}`],
        revisedCharge: revised,
      };
    }
    const det = deterministicIntent(ch.claim, c.commit.message, c.commit.prBody);
    const diff = truncateDiff(await deps.diff(c));
    const r = await deps.tirion({
      prompt: buildIntentPrompt({ claim: ch.claim, message: c.commit.message, ...(c.commit.prBody ? { prBody: c.commit.prBody } : {}), diff, hint: det }),
      cwd: deps.cwd,
      model: deps.model,
      timeoutSec: deps.timeoutSec ?? 120,
      role: "prosecutor",
      purpose: "intent",
      mode: "ask",
    });
    const answer = r.ok ? parseIntentAnswer(r.text) : undefined;
    const { outcome, reason } = decideIntent(det, answer);
    const via = answer ? "model" : "deterministic fallback (no usable model answer)";
    const note = `intent gate: ${outcome} via ${via}: ${reason} [deterministic: ${det.candidate}]`;
    const costUsd = (j.costUsd ?? 0) + r.costUsd;
    const question = intentQuestion(outcome, c.commit.sha, ch.claim, reason);
    if (!question) return { ...j, notes: [...j.notes, note], costUsd };
    return { ...j, verdict: "intent-unclear", question, notes: [...j.notes, note], costUsd };
  };
}
