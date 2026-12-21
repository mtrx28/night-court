import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExecFn } from "./exec.ts";
import { createSandbox, hashLockfile, safeJoin } from "./sandbox.ts";

let root: string;
let calls: { cmd: string; args: string[] }[];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nc-sbx-"));
  calls = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const ok = { code: 0, stdout: "", stderr: "", timedOut: false };

function make(exec: ExecFn) {
  return createSandbox({
    dir: path.join(root, "sandbox"),
    sourceDir: path.join(root, "target"),
    storeDir: path.join(root, "store"),
    pnpmBin: "pnpm.cmd",
    exec,
  });
}

function recording(): ExecFn {
  return (cmd, args) => {
    calls.push({ cmd, args });
    return Promise.resolve(ok);
  };
}

describe("safeJoin / hashLockfile", () => {
  it("keeps paths inside the root", () => {
    expect(safeJoin(root, "a/b.ts")).toBe(path.join(root, "a", "b.ts"));
    expect(() => safeJoin(root, "../x")).toThrow();
    expect(() => safeJoin(root, ".")).toThrow();
  });
  it("hashes deterministically", () => {
    expect(hashLockfile("a")).toBe(hashLockfile("a"));
    expect(hashLockfile("a")).not.toBe(hashLockfile("b"));
  });
});

describe("checkout", () => {
  it("clones once, forces checkout, cleans except node_modules", async () => {
    const sb = make(recording());
    await sb.checkout("abc");
    const git = calls.filter((c) => c.cmd === "git").map((c) => c.args.join(" "));
    expect(git[0]).toMatch(/^clone /);
    expect(git).toContain("checkout --force --detach abc");
    expect(git).toContain("clean -fdx -e node_modules");
  });

  it("reinstalls only when the lockfile hash changes", async () => {
    const dir = path.join(root, "sandbox");
    mkdirSync(path.join(dir, ".git"), { recursive: true });
    writeFileSync(path.join(dir, "pnpm-lock.yaml"), "v1");
    const sb = make(recording());
    const installs = () => calls.filter((c) => c.args[0] === "install").length;
    await sb.checkout("a");
    expect(installs()).toBe(1);
    await sb.checkout("b");
    expect(installs()).toBe(1);
    writeFileSync(path.join(dir, "pnpm-lock.yaml"), "v2");
    await sb.checkout("c");
    expect(installs()).toBe(2);
  });

  it("throws when git fails", async () => {
    const sb = make(() => Promise.resolve({ ...ok, code: 1, stderr: "boom" }));
    await expect(sb.checkout("x")).rejects.toThrow(/boom/);
  });

  it("throws when install fails", async () => {
    const dir = path.join(root, "sandbox");
    mkdirSync(path.join(dir, ".git"), { recursive: true });
    writeFileSync(path.join(dir, "pnpm-lock.yaml"), "v1");
    const sb = make((cmd, args) =>
      Promise.resolve(args[0] === "install" ? { ...ok, code: 1, stderr: "nope" } : ok),
    );
    await expect(sb.checkout("x")).rejects.toThrow(/pnpm install failed/);
  });
});

describe("writeTestFile / runTest", () => {
  it("writes inside the checkout and refuses escapes", () => {
    const sb = make(recording());
    sb.writeTestFile("test/new.test.ts", "hello");
    expect(readFileSync(path.join(root, "sandbox", "test", "new.test.ts"), "utf8")).toBe("hello");
    expect(() => sb.writeTestFile("../evil.ts", "x")).toThrow();
  });

  it("runs N times and classifies each report", async () => {
    let n = 0;
    const exec: ExecFn = (_cmd, args) => {
      const out = args.find((a) => a.startsWith("--outputFile="))?.slice("--outputFile=".length);
      n++;
      const failing = n % 2 === 0;
      if (out) {
        writeFileSync(
          out,
          JSON.stringify({
            numTotalTests: 1,
            numPassedTests: failing ? 0 : 1,
            numFailedTests: failing ? 1 : 0,
            testResults: [{ status: failing ? "failed" : "passed", assertionResults: [{}] }],
          }),
        );
      }
      return Promise.resolve(ok);
    };
    const run = await make(exec).runTest("sha", "test/x.test.ts", { runs: 4, variant: "shuffled" });
    expect(run).toMatchObject({ sha: "sha", variant: "shuffled", runs: 4, passes: 2, fails: 2, errors: 0 });
  });

  it("counts a run without a report as an error", async () => {
    const run = await make(recording()).runTest("sha", "t.ts", { runs: 2, variant: "default" });
    expect(run.errors).toBe(2);
  });
});
