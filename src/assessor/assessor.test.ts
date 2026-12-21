import { describe, expect, it } from "vitest";
import type { Case, Charge } from "../contracts/types.ts";
import { assess, assessRules, hasOracle, stripComments, testPathOk } from "./assessor.ts";

describe("stripComments", () => {
  it("removes block and line comments but keeps URLs and code", () => {
    expect(stripComments("a /* x\ny */ b")).toBe("a  b");
    expect(stripComments("code(); // note\nnext")).toBe("code(); \nnext");
    expect(stripComments('fetch("http://x") // gone')).toBe('fetch("http://x") ');
    expect(stripComments("/* a */x/* b */y")).toBe("xy");
  });
  it("leaves an unterminated block comment alone and stays fast on pathological input", () => {
    expect(stripComments("a /* never closed")).toBe("a /* never closed");
    const t = Date.now();
    stripComments("/".repeat(50_000) + "x".repeat(50_000));
    expect(Date.now() - t).toBeLessThan(1000);
  });
});

const GOOD_CODE = `
import { describe, expect, it } from "vitest";
import { H3 } from "../../src/index.ts";
describe("x", () => {
  it("returns 200", async () => {
    const res = await new H3().request("/");
    expect(res.status).toBe(404);
  });
});
`;

const charge = (over: Partial<Charge> = {}): Charge => ({
  chargeId: "abc123abc123",
  caseId: "target:s",
  kind: "regression",
  claim: "c",
  oracle: { source: "parent", ref: "p1" },
  testPath: "test/night-court/a.test.ts",
  testCode: GOOD_CODE,
  model: "m",
  costUsd: 0,
  ...over,
});

const changed = ["src/utils/body.ts", "docs/x.md"];

const table: [string, Partial<Charge>, string[]][] = [
  ["good test", {}, []],
  ["new Date(fixed) is fine", { testCode: GOOD_CODE + 'const d = new Date("2020-01-01");' }, []],
  ["third-party mock is fine", { testCode: GOOD_CODE + 'vi.mock("node:fs");' }, []],
  ["comments are ignored", { testCode: GOOD_CODE + "// Date.now() and vi.mock('../src/x')\n" }, []],
  ["h3-style in-memory request is fine", { testCode: GOOD_CODE + 'await app.request("/x");' }, []],
  ["R1 mocks src module", { testCode: GOOD_CODE + 'vi.mock("../../src/utils/body.ts");' }, ["R1-mocks-unit-under-test"]],
  ["R1 mocks changed module by name", { testCode: GOOD_CODE + "vi.doMock('./body');" }, ["R1-mocks-unit-under-test"]],
  ["R2 Date.now", { testCode: GOOD_CODE + "const t = Date.now();" }, ["R2-time-or-network-without-fakes"]],
  ["R2 new Date()", { testCode: GOOD_CODE + "const t = new Date();" }, ["R2-time-or-network-without-fakes"]],
  ["R2 setTimeout", { testCode: GOOD_CODE + "setTimeout(() => {}, 5);" }, ["R2-time-or-network-without-fakes"]],
  ["R2 fetch", { testCode: GOOD_CODE + 'await fetch("http://x");' }, ["R2-time-or-network-without-fakes"]],
  ["R2 http import", { testCode: GOOD_CODE + 'import http from "node:http";' }, ["R2-time-or-network-without-fakes"]],
  ["R2 allowed with fake timers", { testCode: GOOD_CODE + "vi.useFakeTimers(); const t = Date.now();" }, []],
  ["R3 toThrow string", { testCode: GOOD_CODE + 'expect(() => f()).toThrow("boom");' }, ["R3-exact-error-message"]],
  ["R3 toThrowError new Error", { testCode: GOOD_CODE + 'expect(f).toThrowError(new Error("x"));' }, ["R3-exact-error-message"]],
  ["R3 message toBe", { testCode: GOOD_CODE + 'expect(e.message).toBe("boom");' }, ["R3-exact-error-message"]],
  ["R3 toThrow regex is fine", { testCode: GOOD_CODE + "expect(f).toThrow(/bo/);" }, []],
  ["R3 bare toThrow is fine", { testCode: GOOD_CODE + "expect(f).toThrow();" }, []],
  ["R4 path outside dir", { testPath: "test/other.test.ts" }, ["R4-no-oracle-or-bad-path", "R5-unsafe-test-path"]],
  ["R4 path traversal", { testPath: "test/night-court/../../x.test.ts" }, ["R4-no-oracle-or-bad-path", "R5-unsafe-test-path"]],
  ["R4 absolute path", { testPath: "/etc/x.test.ts" }, ["R4-no-oracle-or-bad-path", "R5-unsafe-test-path"]],
  ["R5 only: not a .test.ts file", { testPath: "test/night-court/a.mjs" }, ["R5-unsafe-test-path"]],
  ["R5 only: control character", { testPath: "test/night-court/a\u0001.test.ts" }, ["R5-unsafe-test-path"]],
  ["R4 missing oracle ref", { oracle: { source: "parent", ref: "" } }, ["R4-no-oracle-or-bad-path"]],
  ["R4 missing oracle", { oracle: undefined as never }, ["R4-no-oracle-or-bad-path"]],
  [
    "all reasons are listed",
    { testPath: "x.test.ts", testCode: GOOD_CODE + 'vi.mock("../src/a"); Date.now(); expect(f).toThrow("m");' },
    [
      "R1-mocks-unit-under-test",
      "R2-time-or-network-without-fakes",
      "R3-exact-error-message",
      "R4-no-oracle-or-bad-path",
      "R5-unsafe-test-path",
    ],
  ],
];

describe("assessRules", () => {
  it.each(table)("%s", (_name, over, expected) => {
    expect(assessRules(charge(over), changed)).toEqual(expected);
  });
});

describe("helpers", () => {
  it("testPathOk", () => {
    expect(testPathOk("test/night-court/a.test.ts")).toBe(true);
    expect(testPathOk("test/night-court/sub/a.test.ts")).toBe(true);
    for (const bad of ["", "test/night-court/", "src/a.test.ts", "C:/x/test/night-court/a.ts", "test\\night-court\\a.ts"]) {
      expect(testPathOk(bad)).toBe(false);
    }
  });
  it("hasOracle", () => {
    expect(hasOracle({ source: "parent", ref: "x" })).toBe(true);
    expect(hasOracle({ source: " " as never, ref: "x" })).toBe(false);
    expect(hasOracle(undefined)).toBe(false);
  });
});

describe("assess", () => {
  const c = { caseId: "target:s", commit: { filesChanged: changed } } as unknown as Case;
  it("accepts a clean charge at zero cost", async () => {
    expect(await assess(charge(), c)).toEqual({ chargeId: "abc123abc123", accepted: true, reasons: [], costUsd: 0 });
  });
  it("rejects with rule ids", async () => {
    const r = await assess(charge({ testPath: "nope.ts" }), c);
    expect(r).toMatchObject({ accepted: false, reasons: ["R4-no-oracle-or-bad-path", "R5-unsafe-test-path"], costUsd: 0 });
  });
});
