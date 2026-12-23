import { describe, expect, it } from "vitest";
import { exec, runWithAbort, STDIO_GRACE_MS, taskkillPath, type ExecResult } from "./exec.ts";

describe("taskkillPath", () => {
  it("is an absolute System32 path, never a bare PATH lookup", () => {
    expect(taskkillPath({ SystemRoot: "D:\\Win" })).toBe("D:\\Win\\System32\\taskkill.exe");
    expect(taskkillPath({ windir: "E:\\W" })).toBe("E:\\W\\System32\\taskkill.exe");
    expect(taskkillPath({})).toBe("C:\\Windows\\System32\\taskkill.exe");
  });
});

const node = process.execPath;

describe("exec (real child process)", () => {
  it("captures stdout, stderr and a zero exit", async () => {
    const r = await exec(node, ["-e", "console.log('out'); console.error('err')"], { cwd: ".", timeoutMs: 20000 });
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("out");
    expect(r.stderr.trim()).toBe("err");
    expect(r.timedOut).toBe(false);
  });

  it("reports a non-zero exit without throwing", async () => {
    const r = await exec(node, ["-e", "process.exit(3)"], { cwd: ".", timeoutMs: 20000 });
    expect(r.code).toBe(3);
    expect(r.timedOut).toBe(false);
  });

  it("kills a child that outlives the timeout", async () => {
    const r = await exec(node, ["-e", "setTimeout(() => {}, 60000)"], { cwd: ".", timeoutMs: 500 });
    expect(r.timedOut).toBe(true);
    expect(r.code).not.toBe(0);
  });

  it("returns code null with a spawn error for a missing program", async () => {
    const r = await exec("nc-no-such-program-xyz", [], { cwd: ".", timeoutMs: 5000 });
    expect(r.code).toBeNull();
    expect(r.stderr).toContain("spawn error");
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function stillAlive(pids: number[], ms = 5000): Promise<number[]> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!pids.some(alive)) return [];
    await new Promise((r) => setTimeout(r, 100));
  }
  return pids.filter(alive);
}

// A child that never exits and spawns a grandchild sharing its stdio pipes (the 2026-12-22 hang).
const TREE = [
  "const { spawn } = require('node:child_process');",
  "const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'inherit' });",
  "console.log(JSON.stringify({ child: process.pid, grandchild: g.pid }));",
  "setInterval(()=>{},1000);",
].join(" ");

function pidsOf(r: ExecResult): number[] {
  const p = JSON.parse(r.stdout.trim().split("\n")[0]!) as { child: number; grandchild: number };
  return [p.child, p.grandchild];
}

describe("exec hard timeout (real process tree)", () => {
  it("kills a never-exiting child and its grandchild, and returns despite the inherited pipes", async () => {
    const started = Date.now();
    const r = await exec(node, ["-e", TREE], { cwd: ".", timeoutMs: 3000 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000 + STDIO_GRACE_MS + 5000);
    expect(await stillAlive(pidsOf(r))).toEqual([]);
  }, 30_000);

  it("kills running trees when the scope is aborted and refuses to start new ones", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 3000);
    const r = await runWithAbort(ac.signal, () => exec(node, ["-e", TREE], { cwd: ".", timeoutMs: 120_000 }));
    expect(r.timedOut).toBe(true);
    expect(await stillAlive(pidsOf(r))).toEqual([]);
    const later = await runWithAbort(ac.signal, () => exec(node, ["-e", "1"], { cwd: ".", timeoutMs: 5000 }));
    expect(later).toMatchObject({ code: null, timedOut: true, stderr: "aborted: not started" });
  }, 30_000);
});
