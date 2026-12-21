import { describe, expect, it } from "vitest";
import { exec, taskkillPath } from "./exec.ts";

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
