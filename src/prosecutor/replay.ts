import { readFileSync } from "node:fs";
import type { Case, Charge } from "../contracts/types.ts";
import { assertHexId, safeTestPath } from "../safety/sanitize.ts";

export const REPLAY_NOTE = "replayed charge, originally filed by the Prosecutor in eval-1";

/** Load a saved charge file (one charge object or an array). Validates the fields the crew relies on. */
export function loadReplayCharges(file: string): Charge[] {
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((item) => {
    const c = item as Partial<Charge> | null;
    if (!c || typeof c !== "object") throw new Error(`replay charge file ${file}: not an object`);
    assertHexId(c.chargeId, "replay chargeId");
    if (typeof c.caseId !== "string" || typeof c.claim !== "string" || typeof c.testCode !== "string") {
      throw new Error(`replay charge ${c.chargeId}: missing caseId, claim or testCode`);
    }
    if (!safeTestPath(c.testPath)) throw new Error(`replay charge ${c.chargeId}: unsafe test path`);
    return { ...(c as Charge), replayedFrom: REPLAY_NOTE };
  });
}

type Prosecute = (c: Case, opts: never) => Promise<Charge[]>;

/** In eval mode: a case that has a saved charge skips the Prosecutor and uses it. Other cases go to the real one. */
export function withReplay<F extends (c: Case, opts: never) => Promise<Charge[]>>(
  prosecute: F,
  saved: readonly Charge[],
  log: (msg: string, data?: unknown) => void = () => undefined,
): F {
  const wrapped = (async (c: Case, opts: never) => {
    const mine = saved.filter((ch) => ch.caseId === c.caseId);
    if (mine.length === 0) return (prosecute as Prosecute)(c, opts);
    log("prosecutor skipped: using replayed charge", { caseId: c.caseId, chargeIds: mine.map((m) => m.chargeId) });
    return mine;
  }) as F;
  // keep helpers such as .retry attached to the wrapper
  return Object.assign(wrapped, prosecute);
}
