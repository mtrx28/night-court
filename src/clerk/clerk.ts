import type { JsonValue } from "@future-agi/omega-core";
import { ALLOWED_REPO, remoteMatchesRepo } from "../bailiff/bailiff.ts";
import type { CommitRef, IsoTime } from "../contracts/types.ts";
import { runEffect, type EffectOptions } from "../orchestrator/effects.ts";
import { exec as realExec, type ExecFn } from "../sandbox/exec.ts";
import { assertHexId, safeText } from "../safety/sanitize.ts";

export const DEFAULT_BACKLOG_DAYS = 21;

const RS = "\x1e";
const US = "\x1f";
export const LOG_FORMAT = `--format=${RS}%H${US}%P${US}%an${US}%cI${US}%B${US}`;

/** ISO time `days` before `now`. */
export function backlogSince(now: Date, days: number): IsoTime {
  return new Date(now.getTime() - days * 24 * 3600 * 1000).toISOString();
}

const DOC_FILE = /(?:(?:^|\/)(?:docs?\/|LICENSE|CHANGELOG)|\.(?:md|mdx|txt|rst)$)/i;
const CI_FILE = /^(?:\.github\/|\.gitlab-ci|\.circleci\/|azure-pipelines|\.travis|Jenkinsfile)/i;

/** True when every changed file is documentation or CI configuration. An empty change set counts too. */
export function isDocsOrCiOnly(files: readonly string[]): boolean {
  return files.every((f) => DOC_FILE.test(f) || CI_FILE.test(f));
}

/** Parse `git log --first-parent --no-merges --numstat` with LOG_FORMAT into commits (merge and root commits dropped). */
export function parseLog(out: string): CommitRef[] {
  const commits: CommitRef[] = [];
  for (const rec of out.split(RS)) {
    if (!rec.trim()) continue;
    const [sha, parents, author, date, body, stat = ""] = rec.split(US);
    if (!sha || parents === undefined || !author || !date || body === undefined) continue;
    const parentList = parents.trim().split(/\s+/).filter(Boolean);
    if (parentList.length !== 1) continue; // merge or root commit
    let additions = 0;
    let deletions = 0;
    const filesChanged: string[] = [];
    for (const line of stat.split(/\r?\n/)) {
      const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
      if (!m) continue;
      additions += m[1] === "-" ? 0 : Number(m[1]);
      deletions += m[2] === "-" ? 0 : Number(m[2]);
      filesChanged.push(m[3]!);
    }
    commits.push({
      repo: "target",
      sha: sha.trim(),
      parentSha: parentList[0]!,
      author,
      message: body.trim(),
      filesChanged,
      additions,
      deletions,
      mergedAt: new Date(date).toISOString(),
    });
  }
  return commits;
}

/** Parse NC_EVAL_SHAS (comma or space separated). Every entry must be a hex sha. */
export function parseEvalShas(raw: string | undefined): string[] {
  return parseEvalPairs(raw).map((p) => p.sha);
}

export interface EvalPair {
  /** The bug-introducing commit that becomes the case. */
  sha: string;
  /** The later upstream commit that restored the behaviour (the oracle), if given as "B:F". */
  fixSha?: string;
}

/** NC_EVAL_SHAS entries are "B" or "B:F", separated by commas or spaces. All shas must be hex. */
export function parseEvalPairs(raw: string | undefined): EvalPair[] {
  const pairs: EvalPair[] = [];
  for (const item of (raw ?? "").split(/[\s,]+/).filter(Boolean)) {
    const parts = item.split(":");
    if (parts.length > 2) throw new Error(`NC_EVAL_SHAS entry is not B or B:F: ${safeText(item, 60)}`);
    const sha = assertHexId(parts[0], "NC_EVAL_SHAS entry");
    pairs.push(parts[1] === undefined ? { sha } : { sha, fixSha: assertHexId(parts[1], "NC_EVAL_SHAS fix sha") });
  }
  return pairs;
}

export interface ClerkDeps {
  /** Evaluation mode: use exactly these commits as the cases; no sync, no backlog. */
  evalShas?: string[];
  /** The target clone (workspace/target): remotes `origin` = fork, `upstream` = the real project. */
  dir: string;
  effects: EffectOptions;
  exec?: ExecFn;
  log?: (level: "info" | "warn" | "error", msg: string, data?: unknown) => void;
}

export function createClerk(deps: ClerkDeps) {
  const run = deps.exec ?? realExec;
  const log = deps.log ?? (() => undefined);
  const git = (args: string[], timeoutMs = 180_000) => run("git", args, { cwd: deps.dir, timeoutMs });

  /** Merge upstream into the fork's main (never a reset) and push the merge to the fork. */
  async function syncFork(): Promise<{ synced: boolean; head?: string }> {
    for (const remote of ["upstream", "origin"]) {
      const f = await git(["fetch", remote]);
      if (f.code !== 0) {
        log("warn", `fetch ${remote} failed; continuing with what we have`, { stderr: f.stderr.slice(0, 200) });
        return { synced: false };
      }
    }
    if ((await git(["checkout", "main"])).code !== 0) {
      log("error", "cannot check out main in the target clone");
      return { synced: false };
    }
    await git(["merge", "--ff-only", "origin/main"]); // pick up fork-only commits made elsewhere; best effort
    const merged = await git(["-c", "user.name=Night Court", "-c", "user.email=night-court@users.noreply.github.com", "merge", "upstream/main", "--no-edit"]);
    if (merged.code !== 0) {
      await git(["merge", "--abort"]);
      log("error", "merge of upstream/main failed; fork left as it was", { stderr: (merged.stderr || merged.stdout).slice(0, 300) });
      return { synced: false };
    }
    const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
    const remoteHead = async () => (await git(["ls-remote", "origin", "refs/heads/main"])).stdout.trim().split(/\s+/)[0];
    if ((await remoteHead()) === head) return { synced: true, head };

    const url = (await git(["remote", "get-url", "origin"])).stdout.trim();
    if (!remoteMatchesRepo(url, ALLOWED_REPO)) throw new Error(`origin (${url}) is not ${ALLOWED_REPO}; refusing to push`);
    const out = await runEffect<JsonValue>(
      `clerk-sync:${head}`,
      async () => {
        const p = await git(["push", "origin", "main"]);
        if (p.code !== 0) throw new Error(`push of merged main failed: ${p.stderr.trim().slice(0, 300)}`);
        return { head };
      },
      async () => ((await remoteHead()) === head ? { head } : undefined),
      deps.effects,
    );
    log("info", `fork sync ${out.how}`, { head });
    return { synced: true, head };
  }

  /** Sync the fork, then list upstream commits since `sinceIso` (first-parent, no merges, no docs-only or CI-only). */
  async function collectCommits(sinceIso: IsoTime): Promise<CommitRef[]> {
    if (deps.evalShas?.length) {
      const shas = deps.evalShas.map((s) => assertHexId(s, "eval sha"));
      const r = await git(["log", "--no-walk=unsorted", LOG_FORMAT, "--numstat", ...shas, "--"]);
      if (r.code !== 0) throw new Error(`git log for eval shas failed: ${r.stderr.trim().slice(0, 300)}`);
      return parseLog(r.stdout);
    }
    await syncFork();
    const r = await git(["log", "upstream/main", "--first-parent", "--no-merges", "--reverse", `--since=${sinceIso}`, LOG_FORMAT, "--numstat"]);
    if (r.code !== 0) throw new Error(`git log failed: ${r.stderr.trim().slice(0, 300)}`);
    const since = Date.parse(sinceIso);
    return parseLog(r.stdout).filter((c) => Date.parse(c.mergedAt) >= since && !isDocsOrCiOnly(c.filesChanged));
  }

  return { syncFork, collectCommits };
}
