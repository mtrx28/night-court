import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DocketEntry, EvidenceRun, NightSummary } from "../contracts/types.ts";

export const MAX_SHOWN = 3;
export const EVAL_LABEL = "EVAL MODE (historical replay)";

const DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

export function formatDay(iso: string): string {
  const d = new Date(iso);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

const hhmm = (iso: string) => new Date(iso).toISOString().slice(11, 16);

export function formatDuration(startIso: string, endIso: string): string {
  const mins = Math.max(0, Math.round((Date.parse(endIso) - Date.parse(startIso)) / 60_000));
  return `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, "0")}m`;
}

const short = (sha: string) => sha.slice(0, 7);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function money(n: number): string {
  return `$${n.toFixed(2)}`;
}

/** "default 5/5 pass" style summary of runs, for the honest sections. */
export function evidenceLine(label: string, runs: readonly EvidenceRun[]): string {
  if (runs.length === 0) return `${label}: not run`;
  return `${label}: ${runs.map((r) => `${r.variant} ${r.passes}/${r.runs} pass${r.errors ? `, ${r.errors} error` : ""}`).join("; ")}`;
}

export interface Classified {
  fixed: DocketEntry[];
  questions: DocketEntry[];
  needsYou: DocketEntry[];
  mistrials: DocketEntry[];
  acquitted: number;
  assessorRejected: number;
  noCharge: number;
}

export function classify(entries: readonly DocketEntry[]): Classified {
  const out: Classified = { fixed: [], questions: [], needsYou: [], mistrials: [], acquitted: 0, assessorRejected: 0, noCharge: 0 };
  for (const e of entries) {
    const v = e.judgement?.verdict;
    if (e.mistrial || v?.startsWith("mistrial")) out.mistrials.push(e);
    else if (v === "intent-unclear") out.questions.push(e);
    else if (v === "convicted") (e.fix?.status === "fixed" ? out.fixed : out.needsYou).push(e);
    else if (v === "acquitted" || v === "dismissed-oracle" || v === "dismissed-assessor") out.acquitted++;
    else if (e.assessor && !e.assessor.accepted) out.assessorRejected++;
    else if (!e.charge) out.noCharge++;
  }
  return out;
}

function fixedLines(e: DocketEntry): string[] {
  const c = e.case.commit;
  const file = c.filesChanged[0] ?? e.charge?.testPath ?? "?";
  const pr = e.pr ? `#${e.pr.number}` : "no PR";
  return [
    `  ${pr} ${file} (commit ${short(c.sha)}, ${c.repo === "target" ? "upstream" : "ours"})  ${e.charge?.claim ?? ""}`,
    `       proof: test fails on ${short(c.sha)}, passes on parent ${short(c.parentSha)} · Sonar: gate ${e.fix?.gate === "OK" ? "green" : (e.fix?.gate ?? "?")}${e.pr?.url ? ` · ${e.pr.url}` : ""}`,
  ];
}

function needsLines(e: DocketEntry): string[] {
  const why = e.fix?.note ?? (e.fix ? "fix not gated" : "no fix attempted");
  return [
    `  ${short(e.case.commit.sha)}: ${e.charge?.claim ?? "?"}`,
    `       ${why}. Repro test: ${e.charge?.testPath ?? "?"}${e.fix ? ` · branch ${e.fix.branch}` : ""}`,
  ];
}

function mistrialLines(e: DocketEntry): string[] {
  const sha = short(e.case.commit.sha);
  if (!e.judgement) return [`  ${sha}: ${e.mistrial?.verdict ?? "mistrial"}: ${e.mistrial?.note ?? "no detail"}`];
  const j = e.judgement;
  return [
    `  ${sha}: ${j.verdict}${e.charge ? ` (${e.charge.claim})` : ""}: ${j.notes[0] ?? "no detail"}`,
    `       ${evidenceLine("parent", j.onParent)} | ${evidenceLine("merge", j.onMerge)}`,
  ];
}

function section(title: string, lines: string[][], total: number, empty?: string): string[] {
  if (total === 0) return empty ? [title, `  ${empty}`, ""] : [];
  const out = [title, ...lines.slice(0, MAX_SHOWN).flat()];
  if (total > MAX_SHOWN) out.push(`  (+${total - MAX_SHOWN} more not shown; see summary.json)`);
  out.push("");
  return out;
}

/** Banner lines for eval convictions whose oracle is a later upstream fix. */
export function evalOracleLines(entries: readonly DocketEntry[]): string[] {
  return entries.flatMap((e) => [
    ...(e.judgement?.notes ?? [])
      .filter((n) => n.includes("later restored upstream by"))
      .map((n) => `*** eval oracle ${short(e.case.commit.sha)}: ${n.replace(/^.*?: /, "")} ***`),
    ...(e.charge?.replayedFrom ? [`*** ${short(e.case.commit.sha)}: ${e.charge.replayedFrom} ***`] : []),
  ]);
}

export function renderDocket(s: NightSummary): string {
  const k = classify(s.entries);
  const f = s.funnel;
  const merges = new Set(s.entries.map((e) => e.case.caseId)).size;
  const session = `${hhmm(s.startedAt)} → ${hhmm(s.endedAt)} UTC (${formatDuration(s.startedAt, s.endedAt)}, ${
    s.untouched ? "untouched" : plural(s.resumes.length, "resume")
  })`;
  const tag = s.evalMode ? `[${EVAL_LABEL}] ` : "";
  const tagged = (items: string[][]): string[][] => items.map((it) => (tag && it[0] !== undefined ? [it[0].replace(/^ {2}/, `  ${tag}`), ...it.slice(1)] : it));
  const lines: string[] = [
    ...(s.evalMode ? [`*** ${EVAL_LABEL}: replayed past commits, not a live shift ***`, ...evalOracleLines(s.entries), ""] : []),
    `⚖️  NIGHT COURT — DOCKET FOR ${formatDay(s.endedAt)}        Session: ${session}`,
    "",
    "THE VERDICT IN ONE BREATH",
    `  ${plural(merges, "merge")} tried · ${plural(k.fixed.length, "bug")} proven & fixed · ${plural(k.questions.length, "question")} for you · ${plural(k.needsYou.length, "case")} needs you`,
    "",
  ];
  lines.push(...section("⚖️ CONVICTED & FIXED (PRs waiting, all SonarQube-green)", tagged(k.fixed.map(fixedLines)), k.fixed.length, "None tonight."));
  lines.push(
    ...section(
      "❓ QUESTIONS FOR YOU (yes/no)",
      tagged(k.questions.map((e) => [`  ${e.question ?? e.judgement?.question ?? `${short(e.case.commit.sha)}: ${e.charge?.claim ?? "?"}. Intended?`}`])),
      k.questions.length,
      "None tonight.",
    ),
  );
  lines.push(...section("🔴 NEEDS YOU (max 3 shown)", tagged(k.needsYou.map(needsLines)), k.needsYou.length));
  lines.push(
    ...section(
      "🟡 MISTRIALS (honesty section)",
      tagged(k.mistrials.map(mistrialLines)),
      k.mistrials.length,
      "No mistrials. (That is not the same as no flaky tests; only those that reached the Judge are counted.)",
    ),
  );
  if (k.acquitted > 0) lines.push(`🟢 ACQUITTED: ${plural(k.acquitted, "charge")} passed on the merge or had no oracle; nothing to do.`, "");
  const perConviction = f.proven > 0 ? `${money(s.costUsd / f.proven)} per conviction` : "n/a per conviction (no convictions)";
  lines.push(
    "📊 PRECISION LEDGER",
    `  ${f.filed} filed → ${f.assessorRejected} thrown out by Assessor → ${f.dismissed} dismissed (pass on merge or no oracle) → ${f.mistrials} mistrials → ${f.proven} proven → ${f.fixed} fixed`,
    `  Cost: ${money(s.costUsd)} total · ${perConviction}`,
  );
  if (k.noCharge > 0) lines.push(`  ${plural(k.noCharge, "case")} produced no charge.`);
  lines.push("");
  return lines.join("\n");
}

/** Write docket.md and summary.json atomically into `dir`. Returns the docket path. */
export function writeDocketFiles(s: NightSummary, dir: string): string {
  mkdirSync(dir, { recursive: true });
  const put = (name: string, text: string) => {
    const file = path.join(dir, name);
    writeFileSync(`${file}.tmp`, text);
    renameSync(`${file}.tmp`, file);
    return file;
  };
  put("summary.json", JSON.stringify(s, null, 2));
  return put("docket.md", renderDocket(s));
}
