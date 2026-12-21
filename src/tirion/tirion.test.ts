import { describe, expect, it } from "vitest";
import type { ExecFn } from "../sandbox/exec.ts";
import { buildTirionArgs, modelForRole, parseTirionOutput, runTirion } from "./tirion.ts";

// Recorded shape from docs/DECISIONS.md (headless Tirion, 2026-12-21).
const recorded = JSON.stringify({
  schema_version: 1,
  session_id: "sess-123",
  outcome: { status: "completed" },
  exit_code: 0,
  exit_classification: "success",
  final_text: "hi",
  usage: { session: { estimated_usd_micros: 90000 } },
});

describe("parseTirionOutput", () => {
  it("parses the recorded result", () => {
    const r = parseTirionOutput(recorded, 0);
    expect(r).toMatchObject({ ok: true, text: "hi", sessionId: "sess-123", costUsd: 0.09, exitCode: 0 });
  });
  it("is not ok on a non-zero exit", () => {
    expect(parseTirionOutput(recorded, 1).ok).toBe(false);
  });
  it("is not ok when the outcome is not completed", () => {
    const j = JSON.stringify({ session_id: "s", outcome: { status: "timeout" } });
    const r = parseTirionOutput(j, 0);
    expect(r.ok).toBe(false);
    expect(r.sessionId).toBe("s");
    expect(r.costUsd).toBe(0);
  });
  it("is not ok on missing or malformed output", () => {
    expect(parseTirionOutput("", 0).ok).toBe(false);
    expect(parseTirionOutput("oops", 0).ok).toBe(false);
    expect(parseTirionOutput("null", 0).ok).toBe(false);
  });
});

describe("args and models", () => {
  it("always includes headless safety flags", () => {
    const args = buildTirionArgs({ prompt: "p", cwd: "/w", timeoutSec: 60, role: "defense" }, "m1");
    expect(args).toEqual(expect.arrayContaining(["--format", "result-json", "fail-on-ask", "--timeout", "60"]));
    expect(args).toContain("--build-base-model");
    expect(buildTirionArgs({ prompt: "p", cwd: "/w", timeoutSec: 60, role: "defense" }, undefined)).not.toContain(
      "--build-base-model",
    );
  });
  it("defaults mode by role and honours an explicit mode", () => {
    const modeOf = (role: "prosecutor" | "defense" | "assessor", mode?: "ask" | "plan" | "build") => {
      const a = buildTirionArgs({ prompt: "p", cwd: "/w", timeoutSec: 60, role, mode }, undefined);
      return a[a.indexOf("--mode") + 1];
    };
    expect(modeOf("prosecutor")).toBe("ask");
    expect(modeOf("assessor")).toBe("ask");
    expect(modeOf("defense")).toBe("build");
    expect(modeOf("defense", "plan")).toBe("plan");
  });
  it("reads the model per role from env", () => {
    const env = { NC_MODEL_PROSECUTOR: "a", NC_MODEL_DEFENSE: " b ", NC_MODEL_ASSESSOR: "" };
    expect(modelForRole("prosecutor", env)).toBe("a");
    expect(modelForRole("defense", env)).toBe("b");
    expect(modelForRole("assessor", env)).toBeUndefined();
  });
});

describe("runTirion", () => {
  const req = { prompt: "p", cwd: ".", timeoutSec: 5, role: "prosecutor" as const };
  it("runs and parses", async () => {
    let seen: string[] = [];
    const exec: ExecFn = (_c, args) => {
      seen = args;
      return Promise.resolve({ code: 0, stdout: recorded, stderr: "", timedOut: false });
    };
    const r = await runTirion(req, { exec, env: { NC_MODEL_PROSECUTOR: "mx" } });
    expect(r.ok).toBe(true);
    expect(seen).toContain("mx");
  });
  it("is not ok on timeout", async () => {
    const exec: ExecFn = () => Promise.resolve({ code: null, stdout: "", stderr: "", timedOut: true });
    expect((await runTirion(req, { exec, env: {} })).ok).toBe(false);
  });
});
