import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStubEngine, createStubPlatform } from "../contracts/stubs.ts";
import { readLog } from "./logger.ts";
import { runNight } from "./night.ts";
import { stepList } from "./plan.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const d = mkdtempSync(join(tmpdir(), "nc-night-"));
  dirs.push(d);
  return { NC_STUBS: "1", NC_RUNS_DIR: d, NC_NIGHT_ID: "test-night", ...extra };
}

describe("eval mode", () => {
  it("refuses to write into runs/", async () => {
    await expect(runNight({ env: { NC_STUBS: "1", NC_EVAL_SHAS: "abc1234", NC_NIGHT_ID: "x" } })).rejects.toThrow(/never runs\//);
  });
  it("marks the docket and summary as EVAL MODE", async () => {
    const e = env({ NC_EVAL_SHAS: "abc1234" });
    const state = await runNight({ env: e });
    expect(readFileSync(state.docketPath!, "utf8")).toContain("EVAL MODE (historical replay)");
    expect(JSON.parse(readFileSync(join(state.docketPath!, "..", "summary.json"), "utf8")).evalMode).toBe(true);
  });
});

describe("shift loop timing", () => {
  it("sleeps min(NC_QUIET_SLEEP_MS, time left) and ends right after the shift", async () => {
    let t = Date.parse("2026-12-22T00:00:00Z");
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    };
    // shift = 0.25 h = 900 000 ms; quiet sleep 600 000: first wait 600 000, second only the 300 000 left
    const e = env({ NC_SHIFT_HOURS: "0.25", NC_QUIET_SLEEP_MS: "600000" });
    const state = await runNight({ env: e, now: () => new Date(t), sleep });
    expect(sleeps).toEqual([600_000, 300_000]);
    expect(state.finished).toBe(true);
  });
  it("never sleeps negative or past the shift when it is already over", async () => {
    let t = Date.parse("2026-12-22T00:00:00Z");
    const sleeps: number[] = [];
    const e = env({ NC_SHIFT_HOURS: "0.01", NC_QUIET_SLEEP_MS: "99999999" });
    await runNight({ env: e, now: () => new Date(t), sleep: async (ms) => void (sleeps.push(ms), (t += ms)) });
    expect(sleeps).toEqual([36_000]);
  });
});

describe("shift loop", () => {
  it("stays on shift, appends new upstream commits as new cases and logs quiet cycles", async () => {
    let t = Date.parse("2026-12-22T00:00:00Z");
    let calls = 0;
    const base = createStubPlatform();
    const engine = createStubEngine();
    const platform = {
      ...base,
      collectCommits: async (since: string) => {
        const commits = await base.collectCommits(since);
        calls++;
        if (calls > 1) t += 3600_000; // each quiet cycle takes an hour of shift
        return calls === 2 ? [...commits, { ...commits[0]!, sha: "newsha0000", parentSha: "newparent", mergedAt: "2026-12-22T00:30:00Z" }] : commits;
      },
    };
    const e = env({ NC_SHIFT_HOURS: "2", NC_QUIET_SLEEP_MS: "1" });
    const state = await runNight({ env: e, now: () => new Date(t), wiring: { engine, platform } });
    expect(state.cases).toHaveLength(3);
    expect(state.cases![2]!.caseId).toBe("target:newsha0000");
    expect(Object.keys(state.done).sort()).toEqual([...stepList(3)].sort());
    expect(state.finished).toBe(true);
    expect(calls).toBe(3);
    const log = readLog(join(e["NC_RUNS_DIR"]!, "test-night", "shift.log"));
    expect(log.some((l) => l.msg === "new commits appended as cases")).toBe(true);
    expect(log.some((l) => l.msg === "quiet cycle: no new commits")).toBe(true);
    expect(log.filter((l) => l.msg === "step finished" && l.step === "reporter")).toHaveLength(1);
  });

  it("survives an upstream sync failure in a quiet cycle", async () => {
    let t = Date.parse("2026-12-22T00:00:00Z");
    let calls = 0;
    const base = createStubPlatform();
    const platform = {
      ...base,
      collectCommits: async (since: string) => {
        calls++;
        if (calls > 1) {
          t += 3600_000;
          throw new Error("network down");
        }
        return base.collectCommits(since);
      },
    };
    const e = env({ NC_SHIFT_HOURS: "1", NC_QUIET_SLEEP_MS: "1" });
    const state = await runNight({ env: e, now: () => new Date(t), wiring: { engine: createStubEngine(), platform } });
    expect(state.finished).toBe(true);
    const log = readLog(join(e["NC_RUNS_DIR"]!, "test-night", "shift.log"));
    expect(log.some((l) => l.level === "error" && l.msg.includes("network down"))).toBe(true);
  });
});

describe("crash isolation", () => {
  it("a throwing defense becomes mistrial-env and the shift continues", async () => {
    const base = createStubEngine();
    let calls = 0;
    const engine = { ...base, defend: async () => { calls++; throw new Error("defense boom"); } };
    const state = await runNight({ env: env(), wiring: { engine, platform: createStubPlatform() } });
    expect(state.finished).toBe(true);
    expect(calls).toBe(2); // both cases were tried
    const js = Object.values(state.results).flatMap((r) => r.judgements);
    expect(js.every((j) => j.verdict === "mistrial-env" && j.notes[0]!.includes("defense boom"))).toBe(true);
  });
  it("a throwing bailiff becomes mistrial-env and is checkpointed as finished", async () => {
    const stub = createStubPlatform();
    const platform = { ...stub, openPr: async () => { throw new Error("push refused"); } };
    const state = await runNight({ env: env(), wiring: { engine: createStubEngine(), platform } });
    expect(state.finished).toBe(true);
    expect(Object.keys(state.done)).toContain("case:2:bailiff");
    const rs = Object.values(state.results);
    expect(rs.flatMap((r) => r.judgements).every((j) => j.verdict === "mistrial-env" && j.notes[0]!.includes("push refused"))).toBe(true);
    expect(rs.flatMap((r) => r.fixes).every((f) => f.status === "no-gated-fix")).toBe(true);
  });
  it("throwing prosecutor, assessor and judge are isolated per case or charge", async () => {
    const base = createStubEngine();
    const mk = (over: Partial<typeof base>) => runNight({ env: env(), wiring: { engine: { ...base, ...over }, platform: createStubPlatform() } });
    const p = await mk({ prosecute: async () => { throw new Error("p boom"); } });
    expect(p.finished).toBe(true);
    expect(Object.values(p.results).every((r) => r.caseError === "p boom")).toBe(true);
    const a = await mk({ assess: async () => { throw new Error("a boom"); } });
    expect(Object.values(a.results).flatMap((r) => r.judgements).every((j) => j.verdict === "mistrial-env")).toBe(true);
    const j = await mk({ judge: async () => { throw new Error("j boom"); } });
    expect(Object.values(j.results).flatMap((r) => r.judgements).every((x) => x.notes[0]!.includes("j boom"))).toBe(true);
  });
});

describe("long queues", () => {
  it("completes a workflow with far more than Omega's default 64 supersteps", async () => {
    const base = createStubPlatform();
    const platform = {
      ...base,
      collectCommits: async () =>
        (await base.collectCommits("")).slice(0, 1).flatMap((first) =>
          Array.from({ length: 20 }, (_, i) => ({ ...first, sha: `abc${String(i).padStart(4, "0")}`, parentSha: `def${String(i).padStart(4, "0")}` })),
        ),
    };
    const state = await runNight({ env: env(), wiring: { engine: createStubEngine(), platform } });
    expect(state.cases).toHaveLength(20);
    expect(state.finished).toBe(true);
    expect(Object.keys(state.done)).toHaveLength(stepList(20).length); // 102 steps
  }, 120_000);
});

describe("bailiff gate handling", () => {
  it("opens PRs for PENDING fixes and downgrades a fix whose gate came back ERROR", async () => {
    const base = createStubEngine();
    const engine = { ...base, defend: async (...a: Parameters<typeof base.defend>) => ({ ...(await base.defend(...a)), gate: "PENDING" as const }) };
    const stub = createStubPlatform();
    const platform = { ...stub, openPr: async (...a: Parameters<typeof stub.openPr>) => ({ ...(await stub.openPr(...a)), gate: "ERROR" as const }) };
    const state = await runNight({ env: env(), wiring: { engine, platform } });
    const fixes = Object.values(state.results).flatMap((r) => r.fixes);
    expect(fixes).toHaveLength(2);
    expect(fixes.every((f) => f.status === "no-gated-fix" && f.gate === "ERROR" && f.note?.includes("left as draft"))).toBe(true);
    expect(Object.values(state.results).every((r) => r.prs.length === 1)).toBe(true);
  });
});

describe("heartbeat and shift deadline", () => {
  const logOf = (e: NodeJS.ProcessEnv) => readLog(join(e["NC_RUNS_DIR"]!, "test-night", "shift.log"));

  it("logs a heartbeat at info while a step is in progress", async () => {
    const base = createStubEngine();
    const engine = {
      ...base,
      prosecute: async (...a: Parameters<typeof base.prosecute>) => {
        await new Promise((r) => setTimeout(r, 250));
        return base.prosecute(...a);
      },
    };
    const e = env({ NC_HEARTBEAT_MS: "40" });
    await runNight({ env: e, wiring: { engine, platform: createStubPlatform() } });
    const beats = logOf(e).filter((l) => l.msg === "heartbeat" && l.step === "case:1:prosecutor");
    expect(beats.length).toBeGreaterThan(0);
    expect(beats[0]).toMatchObject({ level: "info", data: { step: "case:1:prosecutor", waitingFor: "Tirion (prosecutor)" } });
    expect(typeof (beats[0]!.data as { elapsedSec: unknown }).elapsedSec).toBe("number");
  });

  it("aborts a step still running after shift end + grace, skips the rest and reports", async () => {
    const engine = { ...createStubEngine(), prosecute: () => new Promise<never>(() => {}) };
    const e = env({ NC_SHIFT_HOURS: String(1.5 / 3600), NC_SHIFT_GRACE_MS: "300", NC_QUIET_SLEEP_MS: "1" });
    const started = Date.now();
    const state = await runNight({ env: e, wiring: { engine, platform: createStubPlatform() } });
    expect(state.finished).toBe(true);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(Object.values(state.results).every((r) => r.caseError === "shift ended" && r.charges.length === 0)).toBe(true);
    const log = logOf(e);
    expect(log.some((l) => l.msg.startsWith("step aborted: shift ended"))).toBe(true);
    expect(log.some((l) => l.msg === "step skipped (shift ended)")).toBe(true);
    expect(readFileSync(state.docketPath!, "utf8")).toContain("shift ended");
  }, 30_000);

  it("turns a convicted charge whose defense never returns into mistrial-env 'shift ended'", async () => {
    const engine = { ...createStubEngine(), defend: () => new Promise<never>(() => {}) };
    const e = env({ NC_SHIFT_HOURS: String(1.5 / 3600), NC_SHIFT_GRACE_MS: "300", NC_QUIET_SLEEP_MS: "1" });
    const state = await runNight({ env: e, wiring: { engine, platform: createStubPlatform() } });
    expect(state.finished).toBe(true);
    const js = Object.values(state.results).flatMap((r) => r.judgements);
    expect(js.length).toBeGreaterThan(0);
    expect(js.every((j) => j.verdict === "mistrial-env" && j.notes[0] === "shift ended")).toBe(true);
    expect(Object.values(state.results).every((r) => r.fixes.length === 0 && r.prs.length === 0)).toBe(true);
  }, 30_000);
});

describe("runNight on stubs", () => {
  it("runs every step once, writes the docket and logs JSON lines", async () => {
    const e = env();
    const state = await runNight({ env: e });
    const steps = stepList(state.cases!.length);
    expect(Object.keys(state.done).sort()).toEqual([...steps].sort());
    expect(state.finished).toBe(true);
    expect(state.frozen!.commits).toHaveLength(2);
    expect(Object.values(state.results).every((r) => r.prs.length === 1)).toBe(true);
    expect(existsSync(state.docketPath!)).toBe(true);

    const log = readLog(join(e["NC_RUNS_DIR"]!, "test-night", "shift.log"));
    const finished = log.filter((l) => l.msg === "step finished").map((l) => l.step);
    expect(finished).toEqual(steps);
    expect(log.some((l) => l.msg.startsWith("resumed"))).toBe(false);

    const summary = JSON.parse(readFileSync(join(state.docketPath!, "..", "summary.json"), "utf8"));
    expect(summary.untouched).toBe(true);
    expect(summary.funnel.fixed).toBe(2);
  });

  it("does nothing when the night already finished", async () => {
    const e = env();
    await runNight({ env: e });
    const again = await runNight({ env: e });
    expect(again.finished).toBe(true);
    const log = readLog(join(e["NC_RUNS_DIR"]!, "test-night", "shift.log"));
    expect(log.filter((l) => l.msg === "step finished")).toHaveLength(stepList(2).length);
    expect(log.at(-1)!.msg).toBe("night already finished");
  });

  it("gives remaining charges mistrial-budget once the budget is spent", async () => {
    const state = await runNight({ env: env({ NC_NIGHT_BUDGET_USD: "0.005" }) });
    const verdicts = Object.values(state.results).flatMap((r) => r.judgements.map((j) => j.verdict));
    expect(verdicts).toEqual(["mistrial-budget", "mistrial-budget"]);
    expect(Object.values(state.results).every((r) => r.fixes.length === 0 && r.prs.length === 0)).toBe(true);
  });
});
