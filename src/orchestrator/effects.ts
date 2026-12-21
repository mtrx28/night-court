import type { JsonValue, OmegaDurableTaskJournalStore } from "@future-agi/omega-core";

export type EffectHow = "applied" | "skipped" | "reconciled" | "retried";

export interface EffectOutcome<T> {
  result: T;
  how: EffectHow;
}

export interface EffectOptions {
  store: OmegaDurableTaskJournalStore;
  taskId: string;
  /** Called on each non-trivial transition (skip, reconcile, retry). */
  onNote?: (how: EffectHow, key: string) => void;
}

/**
 * Run a side effect exactly once across crashes.
 * - no record: save `started`, apply, save `succeeded`;
 * - `succeeded`: skip and return the journaled result;
 * - `started` (we crashed mid-effect): ask `reconcile` about the real world. A defined result means
 *   it was applied, so mark it succeeded; undefined means it was not, so apply once more.
 * If `apply` throws, the record stays `started` so the next run reconciles again.
 */
export async function runEffect<T extends JsonValue>(
  key: string,
  apply: () => Promise<T>,
  reconcile: () => Promise<T | undefined>,
  opts: EffectOptions,
): Promise<EffectOutcome<T>> {
  const record = (status: "started" | "succeeded", result?: T) => ({
    taskId: opts.taskId,
    epochId: "effects",
    stepId: key,
    idempotencyKey: key,
    stepKind: "activity" as const,
    status,
    input: { key },
    ...(result === undefined ? {} : { result }),
  });

  const existing = await opts.store.get(key);
  if (existing?.status === "succeeded") {
    opts.onNote?.("skipped", key);
    return { result: existing.result as T, how: "skipped" };
  }
  if (existing && existing.status !== "started") {
    throw new Error(`effect ${key} is in unexpected state ${existing.status}`);
  }

  if (existing) {
    const found = await reconcile();
    if (found !== undefined) {
      await opts.store.save(record("succeeded", found));
      opts.onNote?.("reconciled", key);
      return { result: found, how: "reconciled" };
    }
    opts.onNote?.("retried", key);
    const result = await apply();
    await opts.store.save(record("succeeded", result));
    return { result, how: "retried" };
  }

  await opts.store.save(record("started"));
  const result = await apply();
  await opts.store.save(record("succeeded", result));
  return { result, how: "applied" };
}
