// Usage: node scripts/check-gate.ts --project KEY (--pr N | --branch NAME)
// Exit codes: 0 = OK, 1 = ERROR/WARN, 2 = PENDING or anything else.
import { fileURLToPath } from "node:url";

export type GateOutcome = "OK" | "ERROR" | "PENDING";

export interface GateRef {
  projectKey: string;
  pullRequest?: number;
  branch?: string;
}

export function buildUrl(ref: GateRef): string {
  const q = new URLSearchParams({ projectKey: ref.projectKey });
  if (ref.pullRequest !== undefined) q.set("pullRequest", String(ref.pullRequest));
  else if (ref.branch) q.set("branch", ref.branch);
  return `https://sonarcloud.io/api/qualitygates/project_status?${q.toString()}`;
}

export function mapStatus(httpStatus: number, body: unknown): GateOutcome {
  if (httpStatus === 404) return "PENDING";
  if (httpStatus !== 200) return "PENDING";
  const status = (body as { projectStatus?: { status?: string } } | null)?.projectStatus?.status;
  if (status === "OK") return "OK";
  if (status === "ERROR" || status === "WARN") return "ERROR";
  return "PENDING";
}

export function exitCodeFor(outcome: GateOutcome): number {
  if (outcome === "OK") return 0;
  if (outcome === "ERROR") return 1;
  return 2;
}

export async function checkGate(
  ref: GateRef,
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<GateOutcome> {
  const res = await fetchFn(buildUrl(ref), { headers: { Authorization: `Bearer ${token}` } });
  let body: unknown = null;
  if (res.status === 200) {
    body = await res.json();
  }
  return mapStatus(res.status, body);
}

export function parseArgs(argv: string[]): GateRef | null {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const projectKey = get("--project");
  const pr = get("--pr");
  const branch = get("--branch");
  if (!projectKey || (!pr && !branch)) return null;
  if (pr !== undefined) {
    const n = Number(pr);
    if (!Number.isInteger(n) || n <= 0) return null;
    return { projectKey, pullRequest: n };
  }
  return { projectKey, branch };
}

export async function main(argv: string[]): Promise<number> {
  const ref = parseArgs(argv);
  if (!ref) {
    console.error("usage: check-gate --project KEY (--pr N | --branch NAME)");
    return 2;
  }
  try {
    process.loadEnvFile();
  } catch {
    // .env is optional when the variable is already set
  }
  const token = process.env["SONAR_TOKEN"];
  if (!token) {
    console.error("SONAR_TOKEN is not set");
    return 2;
  }
  try {
    const outcome = await checkGate(ref, token);
    console.log(outcome);
    return exitCodeFor(outcome);
  } catch (err) {
    console.error(`gate check failed: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
