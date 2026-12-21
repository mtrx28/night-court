import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  ts: string;
  level: LogLevel;
  role: string;
  caseId?: string;
  chargeId?: string;
  step: string;
  msg: string;
  data?: unknown;
}

export interface LogExtras {
  caseId?: string;
  chargeId?: string;
  data?: unknown;
}

export interface Logger {
  /** Absolute or relative path of runs/<nightId>/shift.log. */
  readonly file: string;
  log(level: LogLevel, role: string, step: string, msg: string, extras?: LogExtras): LogEntry;
}

export interface LoggerOptions {
  nightId: string;
  runsDir?: string;
  now?: () => Date;
}

/** Build one log entry; optional fields are omitted rather than set to undefined. */
export function makeEntry(
  now: Date,
  level: LogLevel,
  role: string,
  step: string,
  msg: string,
  extras: LogExtras = {},
): LogEntry {
  const entry: LogEntry = { ts: now.toISOString(), level, role, step, msg };
  if (extras.caseId !== undefined) entry.caseId = extras.caseId;
  if (extras.chargeId !== undefined) entry.chargeId = extras.chargeId;
  if (extras.data !== undefined) entry.data = extras.data;
  return entry;
}

export function formatEntry(entry: LogEntry): string {
  return `${JSON.stringify(entry)}\n`;
}

/** Parse JSON lines; blank and non-JSON lines are skipped. */
export function parseLog(text: string): LogEntry[] {
  const out: LogEntry[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as LogEntry);
    } catch {
      // A torn last line after SIGKILL is expected; ignore it.
    }
  }
  return out;
}

export function readLog(file: string): LogEntry[] {
  return existsSync(file) ? parseLog(readFileSync(file, "utf8")) : [];
}

/** Appends JSON lines synchronously so a SIGKILL never loses an already-returned log call. */
export function createLogger(opts: LoggerOptions): Logger {
  const dir = join(opts.runsDir ?? "runs", opts.nightId);
  const file = join(dir, "shift.log");
  const now = opts.now ?? (() => new Date());
  mkdirSync(dir, { recursive: true });
  return {
    file,
    log(level, role, step, msg, extras) {
      const entry = makeEntry(now(), level, role, step, msg, extras);
      appendFileSync(file, formatEntry(entry));
      return entry;
    },
  };
}
