// Live smoke test: run a hand-written test on the parent and on fix commit 6ba6005.
// Expect fail-on-parent / pass-on-merge (the reverse of a regression); it proves the sandbox on real h3 code.
// Usage: node scripts/smoke-judge.mjs   (needs workspace/target, and PATH with Node 22.18)
import path from "node:path";
import { createSandbox } from "../src/sandbox/sandbox.ts";
import { decideVerdict } from "../src/judge/verdict.ts";

const FIX = "6ba6005f3abd1e9202d11c8e0730e014fe82fb63";
const PARENT = "3d0a43c09327ae8bd3f289b8e23d642c411efefc";
const TEST_PATH = "test/nc-smoke.test.ts";
const TEST_CODE = `
import { describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { H3, readValidatedBody } from "../src/index.ts";

const schema = z.object({ invalid: z.never().optional() });

describe("nc smoke: onError keeps custom data", () => {
  it("returns data from onError", async () => {
    const app = new H3();
    app.post("/x", (event) =>
      readValidatedBody(event, schema, {
        onError: () => ({ status: 422, message: "Invalid", data: { custom: true } }),
      }),
    );
    const res = await app.request("/x", { method: "POST", body: JSON.stringify({ invalid: true }) });
    expect(res.status).toBe(422);
    const json = await res.json();
    expect(json.data).toEqual({ custom: true });
  });
});
`;

const ws = path.resolve("workspace");
const sandbox = createSandbox({
  dir: path.join(ws, "sandbox"),
  sourceDir: path.join(ws, "target"),
  storeDir: path.join(ws, ".pnpm-store"),
  pnpmBin: path.resolve("node_modules/.bin/pnpm.cmd"),
});

const t0 = Date.now();
const results = {};
for (const [label, sha] of [["parent", PARENT], ["merge", FIX]]) {
  const t = Date.now();
  await sandbox.checkout(sha);
  sandbox.writeTestFile(TEST_PATH, TEST_CODE);
  const runs = [];
  for (const variant of ["default", "shuffled"]) {
    runs.push(await sandbox.runTest(sha, TEST_PATH, { runs: 5, variant }));
  }
  results[label] = runs;
  console.log(label, sha.slice(0, 7), JSON.stringify(runs), `${Date.now() - t} ms`);
}
console.log("verdict (regression rules):", JSON.stringify(decideVerdict(results.parent, results.merge)));
console.log(`total ${Date.now() - t0} ms`);
