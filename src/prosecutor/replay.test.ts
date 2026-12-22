import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Case, Charge } from "../contracts/types.ts";
import { REPLAY_NOTE, loadReplayCharges, withReplay } from "./replay.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const charge = { chargeId: "a4ef652f7d78", caseId: "target:abc", claim: "c", testPath: "test/night-court/a.test.ts", testCode: "x" } as Charge;

function file(content: unknown): string {
  const d = mkdtempSync(path.join(tmpdir(), "nc-replay-"));
  dirs.push(d);
  const f = path.join(d, "c.json");
  writeFileSync(f, JSON.stringify(content));
  return f;
}

describe("loadReplayCharges", () => {
  it("loads one charge or a list and labels it as replayed", () => {
    expect(loadReplayCharges(file(charge))[0]).toMatchObject({ chargeId: "a4ef652f7d78", replayedFrom: REPLAY_NOTE });
    expect(loadReplayCharges(file([charge, charge]))).toHaveLength(2);
  });
  it("rejects malformed or unsafe charges", () => {
    expect(() => loadReplayCharges(file(null))).toThrow(/not an object/);
    expect(() => loadReplayCharges(file({ ...charge, chargeId: "--x" }))).toThrow(/hex id/);
    expect(() => loadReplayCharges(file({ ...charge, testCode: undefined }))).toThrow(/missing/);
    expect(() => loadReplayCharges(file({ ...charge, testPath: "../../x.test.ts" }))).toThrow(/unsafe test path/);
  });
});

describe("withReplay", () => {
  it("skips the Prosecutor for a case with a saved charge and keeps it for others", async () => {
    let real = 0;
    const base = Object.assign(async (_c: Case, _o: never) => (real++, [] as Charge[]), { retry: "kept" });
    const logs: string[] = [];
    const p = withReplay(base, [{ ...charge, replayedFrom: REPLAY_NOTE }], (m) => logs.push(m));
    const out = await p({ caseId: "target:abc" } as Case, {} as never);
    expect(out).toHaveLength(1);
    expect(real).toBe(0);
    expect(logs[0]).toContain("replayed charge");
    expect(await p({ caseId: "target:other" } as Case, {} as never)).toEqual([]);
    expect(real).toBe(1);
    expect((p as unknown as { retry: string }).retry).toBe("kept");
  });
});
