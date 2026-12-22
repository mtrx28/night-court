import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecFn } from "../sandbox/exec.ts";
import { backlogSince, createClerk, isDocsOrCiOnly, parseEvalPairs, parseEvalShas, parseLog } from "./clerk.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const RS = "\x1e";
const US = "\x1f";
const rec = (sha: string, parents: string, msg: string, date: string, stat: string) =>
  `${RS}${sha}${US}${parents}${US}Ann${US}${date}${US}${msg}${US}\n\n${stat}`;

const LOG =
  rec("a1", "p1", "fix: one\n\nbody", "2026-12-20T10:00:00+05:30", "3\t1\tsrc/a.ts\n2\t0\ttest/a.test.ts\n") +
  rec("m1", "p1 p2", "Merge x", "2026-12-20T11:00:00Z", "") +
  rec("d1", "p3", "docs: words", "2026-12-20T12:00:00Z", "5\t0\tdocs/guide.md\n1\t1\tREADME.md\n") +
  rec("c1", "p4", "ci: workflow", "2026-12-20T13:00:00Z", "9\t0\t.github/workflows/ci.yml\n") +
  rec("r0", "", "root", "2026-12-01T00:00:00Z", "1\t0\tsrc/z.ts\n") +
  rec("b1", "p5", "perf: bin", "2026-12-21T09:00:00Z", "-\t-\tassets/x.png\n4\t4\tsrc/b.ts\n");

describe("pure helpers", () => {
  it("backlogSince subtracts days", () => {
    expect(backlogSince(new Date("2026-12-22T00:00:00Z"), 21)).toBe("2026-12-01T00:00:00.000Z");
  });
  it("detects docs-only and CI-only changes", () => {
    expect(isDocsOrCiOnly(["docs/a.md", "README.md", "LICENSE"])).toBe(true);
    expect(isDocsOrCiOnly([".github/workflows/x.yml"])).toBe(true);
    expect(isDocsOrCiOnly(["README.md", ".github/x.yml"])).toBe(true);
    expect(isDocsOrCiOnly(["README.md", "src/a.ts"])).toBe(false);
  });
  it("parses log records, dropping merge and root commits, summing numstat", () => {
    const commits = parseLog(LOG);
    expect(commits.map((c) => c.sha)).toEqual(["a1", "d1", "c1", "b1"]);
    expect(commits[0]).toMatchObject({
      repo: "target",
      parentSha: "p1",
      message: "fix: one\n\nbody",
      additions: 5,
      deletions: 1,
      filesChanged: ["src/a.ts", "test/a.test.ts"],
      mergedAt: "2026-12-20T04:30:00.000Z",
    });
    expect(commits[3]).toMatchObject({ additions: 4, deletions: 4, filesChanged: ["assets/x.png", "src/b.ts"] });
  });
});

interface World {
  fetchFails?: boolean;
  mergeFails?: boolean;
  remoteHead?: string;
  origin?: string;
  log?: string;
  evalShas?: string[];
}

function setup(w: World = {}) {
  const d = mkdtempSync(path.join(tmpdir(), "nc-clerk-"));
  dirs.push(d);
  const store = new FileOmegaDurableTaskJournalStore(path.join(d, "journal.json"));
  const calls: string[] = [];
  const logs: string[] = [];
  const exec: ExecFn = async (_cmd, args) => {
    const line = args.filter((a) => a !== "-c" && !a.startsWith("user.")).join(" ").replace(/--format=\S+/, "--format=F");
    calls.push(line);
    const r = (stdout = "", code = 0) => ({ code, stdout, stderr: "", timedOut: false });
    if (line.startsWith("fetch")) return r("", w.fetchFails ? 1 : 0);
    if (line.startsWith("merge upstream/main")) return r("", w.mergeFails ? 1 : 0);
    if (line.startsWith("rev-parse")) return r("HEAD1\n");
    if (line.startsWith("ls-remote")) return r(`${w.remoteHead ?? "OLD"}\trefs/heads/main\n`);
    if (line.startsWith("remote get-url")) return r(w.origin ?? "git@github.com:mtrx28/h3.git\n");
    if (line.startsWith("log")) return r(w.log ?? LOG);
    return r();
  };
  const clerk = createClerk({ dir: d, effects: { store, taskId: "t" }, exec, log: (_l, m) => logs.push(m), ...(w.evalShas ? { evalShas: w.evalShas } : {}) });
  return { clerk, calls, logs };
}

describe("eval mode", () => {
  it("uses exactly the given shas: no sync, no push, hex-validated", async () => {
    const { clerk, calls } = setup({ evalShas: ["abc1234", "def5678"] });
    const commits = await clerk.collectCommits("2026-12-01T00:00:00Z");
    expect(commits.map((c) => c.sha)).toEqual(["a1", "d1", "c1", "b1"]); // whatever git log returned; no date or docs filter
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("log --no-walk=unsorted");
    expect(calls[0]).toContain("abc1234 def5678 --");
    expect(calls.join()).not.toMatch(/merge|push|fetch/);
  });
  it("parses B:F pairs", () => {
    expect(parseEvalPairs("abc1234:def5678, 0123456")).toEqual([{ sha: "abc1234", fixSha: "def5678" }, { sha: "0123456" }]);
    expect(parseEvalShas("abc1234:def5678")).toEqual(["abc1234"]);
    expect(() => parseEvalPairs("abc1234:def5678:0123456")).toThrow(/not B or B:F/);
    expect(() => parseEvalPairs("abc1234:--x")).toThrow(/hex id/);
  });
  it("parses NC_EVAL_SHAS and rejects non-hex entries", () => {
    expect(parseEvalShas(undefined)).toEqual([]);
    expect(parseEvalShas("abc1234, def5678 0123456789abcdef")).toEqual(["abc1234", "def5678", "0123456789abcdef"]);
    expect(() => parseEvalShas("--upload-pack=x")).toThrow(/hex id/);
  });
});

describe("syncFork", () => {
  it("merges upstream (never resets) and pushes the merge to the fork through the journal", async () => {
    const { clerk, calls } = setup();
    expect(await clerk.syncFork()).toEqual({ synced: true, head: "HEAD1" });
    const text = calls.join("\n");
    expect(text).toContain("merge upstream/main --no-edit");
    expect(text).toContain("push origin main");
    expect(text).not.toMatch(/reset|--force|push -f/);
  });
  it("does not push when the fork already has the merge", async () => {
    const { clerk, calls } = setup({ remoteHead: "HEAD1" });
    await clerk.syncFork();
    expect(calls.join("\n")).not.toContain("push");
  });
  it("aborts a conflicting merge and reports not synced", async () => {
    const { clerk, calls, logs } = setup({ mergeFails: true });
    expect(await clerk.syncFork()).toEqual({ synced: false });
    expect(calls).toContain("merge --abort");
    expect(logs.join()).toContain("merge of upstream/main failed");
  });
  it("continues offline when fetch fails", async () => {
    const { clerk, calls } = setup({ fetchFails: true });
    expect(await clerk.syncFork()).toEqual({ synced: false });
    expect(calls.join("\n")).not.toContain("merge upstream");
  });
  it("refuses to push when origin is not the allowed fork", async () => {
    const { clerk } = setup({ origin: "https://github.com/unjs/h3.git" });
    await expect(clerk.syncFork()).rejects.toThrow(/refusing to push/);
  });
});

describe("collectCommits", () => {
  it("syncs first, then returns first-parent non-merge commits without docs-only or CI-only changes", async () => {
    const { clerk, calls } = setup();
    const commits = await clerk.collectCommits("2026-12-01T00:00:00Z");
    expect(commits.map((c) => c.sha)).toEqual(["a1", "b1"]);
    expect(calls.findIndex((l) => l.startsWith("merge upstream"))).toBeLessThan(calls.findIndex((l) => l.startsWith("log")));
    const log = calls.find((l) => l.startsWith("log"))!;
    expect(log).toContain("upstream/main --first-parent --no-merges");
    expect(log).toContain("--since=2026-12-01T00:00:00Z");
  });
  it("drops commits older than the backlog start", async () => {
    const { clerk } = setup();
    expect((await clerk.collectCommits("2026-12-21T00:00:00Z")).map((c) => c.sha)).toEqual(["b1"]);
  });
});
