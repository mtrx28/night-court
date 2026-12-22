import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, describe, expect, it } from "vitest";
import type { Case, Charge, FixResult, GateStatus, Judgement } from "../contracts/types.ts";
import type { ExecFn } from "../sandbox/exec.ts";
import { ALLOWED_REPO, assertAllowedRepo, buildPrBody, createBailiff, prNumberFromUrl, remoteMatchesRepo } from "./bailiff.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const fix: FixResult = {
  chargeId: "abc1234",
  status: "fixed",
  branch: "night-court/abc1234",
  diffStat: " src/a.ts | 2 +-",
  suitePasses: true,
  newTestPasses: true,
  gate: "PENDING",
  model: "m",
  costUsd: 0.5,
};
const ch = { chargeId: "abc1234", claim: "parse('') throws", testPath: "test/night-court/a.test.ts" } as Charge;
const c = { caseId: "target:s1", commit: { sha: "s1234567", parentSha: "p1234567", message: "refactor: tidy\n\nbody" } } as Case;
const j: Judgement = {
  chargeId: "abc1234",
  verdict: "convicted",
  onParent: [{ sha: "p", variant: "default", runs: 5, passes: 5, fails: 0, errors: 0, durationMs: 1 }],
  onMerge: [{ sha: "s", variant: "default", runs: 5, passes: 0, fails: 5, errors: 0, durationMs: 1 }],
  notes: ["passes on parent, fails on merge"],
};

describe("repo guards and helpers", () => {
  it("allows only mtrx28/h3", () => {
    expect(() => assertAllowedRepo(ALLOWED_REPO)).not.toThrow();
    expect(() => assertAllowedRepo("unjs/h3")).toThrow(/refusing/);
  });
  it("matches ssh and https remotes", () => {
    for (const u of ["git@github.com:mtrx28/h3.git", "https://github.com/mtrx28/h3", "https://github.com/MTRX28/h3.git\n"]) {
      expect(remoteMatchesRepo(u, ALLOWED_REPO)).toBe(true);
    }
    expect(remoteMatchesRepo("https://github.com/unjs/h3.git", ALLOWED_REPO)).toBe(false);
    expect(remoteMatchesRepo("https://github.com/evil/mtrx28/h3x", ALLOWED_REPO)).toBe(false);
  });
  it("reads the PR number from a URL", () => {
    expect(prNumberFromUrl("https://github.com/mtrx28/h3/pull/42\n")).toBe(42);
    expect(prNumberFromUrl("nope")).toBeUndefined();
  });
  it("puts the claim, the failing-then-passing evidence and the Judge numbers in the body", () => {
    const body = buildPrBody(fix, ch, c, j);
    for (const s of ["parse('') throws", "p123456", "default: 5/5 pass", "default: 0/5 pass, 5 fail", "passes 3/3", "convicted", "src/a.ts"]) {
      expect(body).toContain(s);
    }
    expect(buildPrBody({ ...fix, newTestPasses: false, suitePasses: false }, ch, c)).toContain("NOT 3/3");
  });
});

interface World {
  remoteUrl?: string;
  existing?: Record<string, string>;
  prs?: Record<string, { number: number; url: string; isDraft: boolean }>;
  gates?: GateStatus[];
}

function setup(w: World = {}) {
  const d = mkdtempSync(path.join(tmpdir(), "nc-bail-"));
  dirs.push(d);
  const store = new FileOmegaDurableTaskJournalStore(path.join(d, "journal.json"));
  const calls: string[] = [];
  const prs = { ...(w.prs ?? {}) };
  let draft = true;
  const exec: ExecFn = async (cmd, args) => {
    const line = `${cmd} ${args.join(" ")}`;
    calls.push(line);
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "", timedOut: false });
    if (line.startsWith("git remote get-url")) return ok(w.remoteUrl ?? "git@github.com:mtrx28/h3.git\n");
    if (line.startsWith("git rev-parse")) return ok("LOCAL\n");
    if (line.startsWith("git ls-remote")) {
      const name = args[args.length - 1]!;
      return ok(w.existing?.[name] ? `${w.existing[name]}\trefs/heads/${name}\n` : "");
    }
    if (line.startsWith("git push")) return ok();
    if (line.startsWith("gh pr list")) {
      const head = args[args.indexOf("--head") + 1]!;
      return ok(JSON.stringify(prs[head] ? [prs[head]] : []));
    }
    if (line.startsWith("gh pr create")) {
      const head = args[args.indexOf("--head") + 1]!;
      prs[head] = { number: 7, url: "https://github.com/mtrx28/h3/pull/7", isDraft: true };
      return ok("https://github.com/mtrx28/h3/pull/7\n");
    }
    if (line.startsWith("gh pr ready")) {
      draft = false;
      return ok();
    }
    if (line.startsWith("gh pr view")) return ok(JSON.stringify({ isDraft: draft }));
    return { code: 1, stdout: "", stderr: "unexpected", timedOut: false };
  };
  const gates = [...(w.gates ?? ["OK"])];
  const sleeps: number[] = [];
  const open = createBailiff({
    dir: d,
    effects: { store, taskId: "t" },
    exec,
    gate: async () => gates.shift() ?? "PENDING",
    sleep: async (ms) => void sleeps.push(ms),
  });
  return { open, calls, sleeps, store };
}

describe("createBailiff.openPr", () => {
  it("pushes without force, opens a draft on mtrx28/h3, then marks ready when the gate is OK", async () => {
    const { open, calls } = setup({ gates: ["PENDING", "PENDING", "OK"] });
    const pr = await open(fix, ch, c, j);
    expect(pr).toMatchObject({ key: "target:s1:abc1234", number: 7, draft: false, gate: "OK" });
    const text = calls.join("\n");
    expect(text).toContain("git push -- fork night-court/abc1234:refs/heads/night-court/abc1234");
    expect(text).not.toMatch(/--force|\s-f\s/);
    expect(text).toContain("gh pr create --draft --repo mtrx28/h3 --base main --head night-court/abc1234");
    expect(text).toContain("gh pr ready 7 --repo mtrx28/h3");
  });

  it("polls every 30 s and leaves the PR a draft when the gate says ERROR", async () => {
    const { open, calls, sleeps } = setup({ gates: ["PENDING", "ERROR"] });
    const pr = await open(fix, ch, c, j);
    expect(pr).toMatchObject({ draft: true, gate: "ERROR" });
    expect(sleeps).toEqual([30_000]);
    expect(calls.join("\n")).not.toContain("gh pr ready");
  });

  it("gives up after 10 minutes of PENDING and stays a draft", async () => {
    const { open, sleeps } = setup({ gates: [] });
    const pr = await open(fix, ch, c, j);
    expect(pr).toMatchObject({ draft: true, gate: "PENDING" });
    expect(sleeps).toHaveLength(20);
  });

  it("appends -2 when the branch name is taken by another commit, and reuses it when it is ours", async () => {
    const taken = setup({ existing: { "night-court/abc1234": "OTHER" } });
    await taken.open(fix, ch, c, j);
    expect(taken.calls.join("\n")).toContain("night-court/abc1234:refs/heads/night-court/abc1234-2");
    const ours = setup({ existing: { "night-court/abc1234": "LOCAL" } });
    await ours.open(fix, ch, c, j);
    expect(ours.calls.join("\n")).toContain("night-court/abc1234:refs/heads/night-court/abc1234\n");
  });

  it("is idempotent: a second call skips push and PR creation", async () => {
    const { open, calls } = setup();
    await open(fix, ch, c, j);
    const before = calls.filter((l) => l.startsWith("git push") || l.startsWith("gh pr create")).length;
    const again = await open(fix, ch, c, j);
    expect(again.number).toBe(7);
    expect(calls.filter((l) => l.startsWith("git push") || l.startsWith("gh pr create")).length).toBe(before);
  });

  it("reconciles with gh pr list after a crash between create and the journal write", async () => {
    const { open, calls, store } = setup({ prs: { "night-court/abc1234": { number: 9, url: "https://github.com/mtrx28/h3/pull/9", isDraft: true } } });
    await store.save({ taskId: "t", epochId: "effects", stepId: "target:s1:abc1234", idempotencyKey: "target:s1:abc1234", stepKind: "activity", status: "started", input: { key: "target:s1:abc1234" } });
    const pr = await open(fix, ch, c, j);
    expect(pr.number).toBe(9);
    expect(calls.join("\n")).not.toContain("git push");
  });

  it("passes hostile text only as --title=, a body file, and after -- for git", async () => {
    const { open, calls } = setup();
    const evil = { ...ch, claim: "--force\n\u001b[31m" + "x".repeat(50_000) } as Charge;
    await open(fix, evil, c, j);
    const create = calls.find((l) => l.startsWith("gh pr create"))!;
    expect(create).toMatch(/--title=fix: force x+ \(Night Court abc1234\)/);
    expect(create).toContain("--body-file=");
    expect(create).not.toContain("--body ");
    expect(create.length).toBeLessThan(1000);
    expect(create).not.toContain("\u001b");
  });

  it("rejects a non-hex chargeId or a branch that does not match it", async () => {
    const { open, calls } = setup();
    await expect(open({ ...fix, chargeId: "--force" }, { ...ch, chargeId: "--force" } as Charge, c, j)).rejects.toThrow(/hex id/);
    await expect(open({ ...fix, branch: "night-court/other" }, ch, c, j)).rejects.toThrow(/unexpected branch/);
    expect(calls.some((l) => l.startsWith("git push"))).toBe(false);
  });

  it("body text is sanitised and capped", () => {
    const body = buildPrBody(fix, { ...ch, claim: "a\u001b[1m" + "b".repeat(60_000) } as Charge, c, j);
    expect(body).not.toContain("\u001b");
    expect(body.length).toBeLessThanOrEqual(20_000);
  });

  it("eval: creates the base branch at F^ once (never forced) and opens the PR against it", async () => {
    const evalFix = { ...fix, base: "night-court/eval-base-f176b35", baseSha: "f176b3595c45" };
    const { open, calls } = setup();
    await open(evalFix, ch, c, j);
    const text = calls.join("\n");
    expect(text).toContain("git push -- fork f176b3595c45:refs/heads/night-court/eval-base-f176b35");
    expect(text).toContain("--base night-court/eval-base-f176b35 --head");
    expect(text).not.toMatch(/--force|\s-f\s/);
    expect(text.indexOf("refs/heads/night-court/eval-base")).toBeLessThan(text.indexOf("gh pr create"));
    await open(evalFix, ch, c, j);
    expect(calls.filter((l) => l.includes("refs/heads/night-court/eval-base")).length).toBe(1);
  });

  it("eval: an existing base at the right commit is reused; at another commit it throws", async () => {
    const evalFix = { ...fix, base: "night-court/eval-base-f176b35", baseSha: "f176b3595c45" };
    const same = setup({ existing: { "night-court/eval-base-f176b35": "f176b3595c45" } });
    await same.open(evalFix, ch, c, j);
    expect(same.calls.some((l) => l.includes("refs/heads/night-court/eval-base"))).toBe(false);
    const other = setup({ existing: { "night-court/eval-base-f176b35": "deadbeef" } });
    await expect(other.open(evalFix, ch, c, j)).rejects.toThrow(/not forcing/);
    expect(other.calls.some((l) => l.startsWith("gh pr create"))).toBe(false);
  });

  it("eval: rejects a malformed base name or sha", async () => {
    const { open } = setup();
    await expect(open({ ...fix, base: "main", baseSha: "f176b3595c45" }, ch, c, j)).rejects.toThrow(/invalid eval base/);
    await expect(open({ ...fix, base: "night-court/eval-base-f176b35", baseSha: "--x" }, ch, c, j)).rejects.toThrow(/invalid eval base/);
  });

  it("refuses a remote that is not mtrx28/h3 before doing anything", async () => {
    const { open, calls } = setup({ remoteUrl: "https://github.com/unjs/h3.git\n" });
    await expect(open(fix, ch, c, j)).rejects.toThrow(/not mtrx28\/h3/);
    expect(calls.some((l) => l.startsWith("git push") || l.startsWith("gh "))).toBe(false);
  });
});
