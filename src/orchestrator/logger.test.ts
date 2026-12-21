import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger, formatEntry, makeEntry, parseLog, readLog } from "./logger.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "nc-log-"));
  dirs.push(d);
  return d;
};

describe("makeEntry", () => {
  it("omits unset optional fields", () => {
    const e = makeEntry(new Date("2026-12-21T10:00:00Z"), "info", "clerk", "clerk", "hi");
    expect(e).toEqual({ ts: "2026-12-21T10:00:00.000Z", level: "info", role: "clerk", step: "clerk", msg: "hi" });
  });

  it("keeps caseId, chargeId and data", () => {
    const e = makeEntry(new Date(0), "warn", "judge", "s", "m", { caseId: "c", chargeId: "x", data: { a: 1 } });
    expect(e).toMatchObject({ caseId: "c", chargeId: "x", data: { a: 1 } });
  });
});

describe("createLogger", () => {
  it("appends JSON lines to runs/<nightId>/shift.log", () => {
    const runsDir = tmp();
    const logger = createLogger({ nightId: "2026-12-21", runsDir, now: () => new Date("2026-12-21T01:02:03Z") });
    logger.log("info", "clerk", "clerk", "one");
    logger.log("error", "judge", "case:1:judge", "two", { caseId: "c1", data: { n: 2 } });
    expect(logger.file).toBe(join(runsDir, "2026-12-21", "shift.log"));
    const lines = readFileSync(logger.file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1]!)).toMatchObject({ level: "error", role: "judge", caseId: "c1", msg: "two" });
    expect(readLog(logger.file).map((e) => e.msg)).toEqual(["one", "two"]);
  });
});

describe("parseLog", () => {
  it("skips blank and torn lines", () => {
    const good = formatEntry(makeEntry(new Date(0), "info", "r", "s", "ok"));
    expect(parseLog(`${good}\n{"ts":"tor`)).toHaveLength(1);
  });

  it("returns nothing for a missing file", () => {
    expect(readLog(join(tmp(), "nope.log"))).toEqual([]);
  });
});
