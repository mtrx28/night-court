import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileOmegaDurableTaskJournalStore } from "@future-agi/omega-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runEffect } from "./effects.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function setup() {
  const d = mkdtempSync(join(tmpdir(), "nc-eff-"));
  dirs.push(d);
  const store = new FileOmegaDurableTaskJournalStore(join(d, "journal.json"));
  return { store, opts: { store, taskId: "t" } };
}
const started = (key: string) => ({
  taskId: "t",
  epochId: "effects",
  stepId: key,
  idempotencyKey: key,
  stepKind: "activity" as const,
  status: "started" as const,
  input: { key },
});

describe("runEffect", () => {
  it("applies a fresh effect and journals it as succeeded", async () => {
    const { store, opts } = setup();
    const apply = vi.fn(async () => ({ n: 1 }));
    const reconcile = vi.fn(async () => undefined);
    const out = await runEffect("k", apply, reconcile, opts);
    expect(out).toEqual({ result: { n: 1 }, how: "applied" });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(reconcile).not.toHaveBeenCalled();
    expect(await store.get("k")).toMatchObject({ status: "succeeded", result: { n: 1 } });
  });

  it("skips an effect that already succeeded", async () => {
    const { opts } = setup();
    await runEffect("k", async () => ({ n: 1 }), async () => undefined, opts);
    const apply = vi.fn(async () => ({ n: 2 }));
    const onNote = vi.fn();
    const out = await runEffect("k", apply, async () => undefined, { ...opts, onNote });
    expect(out).toEqual({ result: { n: 1 }, how: "skipped" });
    expect(apply).not.toHaveBeenCalled();
    expect(onNote).toHaveBeenCalledWith("skipped", "k");
  });

  it("started + reconcile finds it applied: marks succeeded without re-applying", async () => {
    const { store, opts } = setup();
    await store.save(started("k"));
    const apply = vi.fn(async () => ({ n: 2 }));
    const out = await runEffect("k", apply, async () => ({ n: 1 }), opts);
    expect(out).toEqual({ result: { n: 1 }, how: "reconciled" });
    expect(apply).not.toHaveBeenCalled();
    expect(await store.get("k")).toMatchObject({ status: "succeeded", result: { n: 1 } });
  });

  it("started + reconcile finds nothing: retries once", async () => {
    const { store, opts } = setup();
    await store.save(started("k"));
    const apply = vi.fn(async () => ({ n: 2 }));
    const out = await runEffect("k", apply, async () => undefined, opts);
    expect(out).toEqual({ result: { n: 2 }, how: "retried" });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(await store.list({ idempotencyKey: "k" })).toHaveLength(1);
    expect(await store.get("k")).toMatchObject({ status: "succeeded", result: { n: 2 } });
  });

  it("leaves the record started when apply throws, so the next run reconciles", async () => {
    const { store, opts } = setup();
    await expect(
      runEffect("k", async () => Promise.reject(new Error("boom")), async () => undefined, opts),
    ).rejects.toThrow("boom");
    expect(await store.get("k")).toMatchObject({ status: "started" });
    const out = await runEffect("k", async () => ({ n: 3 }), async () => undefined, opts);
    expect(out.how).toBe("retried");
  });

  it("refuses a record in an unexpected state", async () => {
    const { store, opts } = setup();
    await store.save(started("k"));
    await store.save({ ...started("k"), status: "failed", error: "x" });
    await expect(runEffect("k", async () => ({}), async () => undefined, opts)).rejects.toThrow(/unexpected state/);
  });
});
