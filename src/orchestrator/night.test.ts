import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
