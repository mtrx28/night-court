import { existsSync, realpathSync } from "node:fs";
import path from "node:path";

/** Where charge tests may live. */
export const TEST_DIR = "test/night-court/";

// Control characters (incl. ESC, NUL, DEL). Built from code points so the source has no raw control bytes.
const CONTROL = new RegExp(`[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(11)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`, "g");
const CONTROL_ONE = new RegExp(CONTROL.source);
// ANSI escape sequences: ESC [ params final-byte
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

export interface SafeTextOptions {
  /** Keep newlines (bodies); otherwise they collapse to single spaces (titles, branch parts). */
  multiline?: boolean;
}

/**
 * Make AI-derived text safe to pass to a CLI or write to a log: strip ANSI and control characters,
 * collapse newlines unless multiline, cap the length, and never start with "-" (option injection).
 */
export function safeText(input: string, max: number, opts: SafeTextOptions = {}): string {
  let s = String(input).replace(ANSI, "").replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  s = opts.multiline ? s.replaceAll("\t", " ") : s.replaceAll("\n", " ").replaceAll("\t", " ");
  s = s.replace(CONTROL, "");
  s = opts.multiline ? s.trim() : s.split(" ").filter(Boolean).join(" ");
  s = s.slice(0, Math.max(0, max)).trim();
  let i = 0;
  while (i < s.length && (s[i] === "-" || s[i] === " ")) i++;
  return s.slice(i);
}

/** A branch-name fragment: [a-z0-9._-] only, no leading dash or dot, never empty. */
export function safeBranchPart(input: string, max = 60): string {
  const cleaned = safeText(input, 500)
    .toLowerCase()
    .replace(/[^a-z0-9._]+/g, "-")
    .replace(/^[-.]+/, "")
    .replace(/\.\.+/g, ".")
    .slice(0, max)
    .replace(/[-.]+$/, "");
  return cleaned || "x";
}

const HEX = /^[0-9a-f]{7,40}$/;

export function isHexId(s: unknown): s is string {
  return typeof s === "string" && HEX.test(s);
}

/** Throws unless `s` is a 7-40 char lowercase hex id (a git sha or a chargeId). */
export function assertHexId(s: unknown, what = "id"): string {
  if (!isHexId(s)) throw new Error(`${what} is not a hex id: ${safeText(String(s), 40)}`);
  return s;
}

/**
 * True for a relative path under test/night-court/ ending in .test.ts, with no "..", no absolute path,
 * no drive letter, no backslash or control characters. Purely lexical; see safeTestPathIn for symlinks.
 */
export function safeTestPath(p: unknown): p is string {
  if (typeof p !== "string" || p.length === 0 || p.length > 200) return false;
  if (CONTROL_ONE.test(p)) return false;
  if (p.includes("\\") || p.startsWith("/") || /^[a-zA-Z]:/.test(p) || p.includes(":")) return false;
  const segments = p.split("/");
  if (segments.some((s) => s === ".." || s === "." || s === "")) return false;
  if (!p.startsWith(TEST_DIR) || !p.endsWith(".test.ts")) return false;
  return path.posix.normalize(p) === p && p.length > TEST_DIR.length + ".test.ts".length;
}

/** Deepest existing ancestor of `p`, resolved through symlinks, with the missing tail appended. */
function realpathLoose(p: string): string {
  let cur = path.resolve(p);
  const tail: string[] = [];
  while (!existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  return path.join(realpathSync(cur), ...tail);
}

/** safeTestPath plus: after resolving symlinks under `root`, the file is still inside root/test/night-court. */
export function safeTestPathIn(root: string, p: unknown): boolean {
  if (!safeTestPath(p)) return false;
  const base = realpathLoose(path.join(root, TEST_DIR));
  const full = realpathLoose(path.join(root, p));
  const rel = path.relative(base, full);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}
