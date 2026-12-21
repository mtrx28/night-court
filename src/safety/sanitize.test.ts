import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertHexId, isHexId, safeBranchPart, safeTestPath, safeTestPathIn, safeText } from "./sanitize.ts";

const ESC = String.fromCharCode(27);
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("safeText", () => {
  it("never starts with a dash, even after spaces", () => {
    expect(safeText("--force", 50)).toBe("force");
    expect(safeText("  - -x --y", 50)).toBe("x --y");
    expect(safeText("---", 50)).toBe("");
  });
  it("strips ANSI and control characters and collapses newlines", () => {
    expect(safeText(`${ESC}[31mred${ESC}[0m\nline2\r\n\tline3${String.fromCharCode(0)}`, 100)).toBe("red line2 line3");
  });
  it("keeps newlines in multiline mode but still strips controls", () => {
    expect(safeText(`a\r\nb${ESC}[1mC${String.fromCharCode(7)}\n\n`, 100, { multiline: true })).toBe("a\nbC");
  });
  it("caps a 50k-char claim", () => {
    const out = safeText("x".repeat(50_000), 200);
    expect(out).toHaveLength(200);
  });
  it("copes with non-positive caps", () => {
    expect(safeText("abc", 0)).toBe("");
  });
});

describe("safeBranchPart", () => {
  it("allows only [a-z0-9._-] and never starts with - or .", () => {
    expect(safeBranchPart("--force; rm -rf /")).toBe("force-rm-rf");
    expect(safeBranchPart("../../x")).toBe("x");
    expect(safeBranchPart("a..b")).toBe("a.b");
    expect(safeBranchPart("")).toBe("x");
    expect(safeBranchPart("!!!")).toBe("x");
    expect(safeBranchPart("a".repeat(100), 10)).toHaveLength(10);
  });
});

describe("hex ids", () => {
  it("accepts 7-40 lowercase hex and rejects everything else", () => {
    expect(isHexId("abc1234")).toBe(true);
    expect(isHexId("a".repeat(40))).toBe(true);
    for (const bad of ["abc123", "a".repeat(41), "ABC1234", "abc123g", "--force", "abc1234\n", 5, undefined]) {
      expect(isHexId(bad)).toBe(false);
    }
    expect(assertHexId("abc1234")).toBe("abc1234");
    expect(() => assertHexId("--upload-pack=x", "sha")).toThrow(/sha is not a hex id/);
  });
});

describe("safeTestPath", () => {
  it("accepts files under test/night-court/ ending in .test.ts", () => {
    expect(safeTestPath("test/night-court/a.test.ts")).toBe(true);
    expect(safeTestPath("test/night-court/sub/b.test.ts")).toBe(true);
  });
  it("rejects hostile and malformed paths", () => {
    for (const bad of [
      "../../x",
      "test/night-court/../../x.test.ts",
      "/etc/passwd",
      "C:\\x",
      "C:/x/test/night-court/a.test.ts",
      "test\\night-court\\a.test.ts",
      "test/night-court/a.ts",
      "test/night-court/.test.ts",
      "test/night-court/",
      "test/other/a.test.ts",
      "test/night-court//a.test.ts",
      "test/night-court/./a.test.ts",
      `test/night-court/a${String.fromCharCode(0)}.test.ts`,
      "test/night-court/--x.test.ts:evil",
      "",
      undefined,
      42,
      `test/night-court/${"a".repeat(300)}.test.ts`,
    ]) {
      expect(safeTestPath(bad)).toBe(false);
    }
  });
});

describe("safeTestPathIn", () => {
  it("accepts a normal path and a not-yet-existing directory", () => {
    const root = mkdtempSync(path.join(tmpdir(), "nc-san-"));
    dirs.push(root);
    mkdirSync(path.join(root, "test", "night-court"), { recursive: true });
    expect(safeTestPathIn(root, "test/night-court/a.test.ts")).toBe(true);
    expect(safeTestPathIn(root, "test/night-court/new/b.test.ts")).toBe(true);
    expect(safeTestPathIn(root, "../x")).toBe(false);
  });
  it("works when test/night-court does not exist yet", () => {
    const root = mkdtempSync(path.join(tmpdir(), "nc-san-"));
    dirs.push(root);
    expect(safeTestPathIn(root, "test/night-court/a.test.ts")).toBe(true);
  });
  it("rejects a symlinked directory that escapes the root", () => {
    const root = mkdtempSync(path.join(tmpdir(), "nc-san-"));
    const outside = mkdtempSync(path.join(tmpdir(), "nc-out-"));
    dirs.push(root, outside);
    mkdirSync(path.join(root, "test", "night-court"), { recursive: true });
    try {
      symlinkSync(outside, path.join(root, "test", "night-court", "link"), "junction");
    } catch {
      return; // cannot create links on this host
    }
    expect(safeTestPathIn(root, "test/night-court/link/a.test.ts")).toBe(false);
  });
});
