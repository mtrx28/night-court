import { afterEach, describe, expect, it, vi } from "vitest";
import { buildUrl, checkGate, exitCodeFor, main, mapStatus, parseArgs } from "./check-gate.ts";

const resp = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status });

describe("buildUrl", () => {
  it("uses pullRequest", () => {
    expect(buildUrl({ projectKey: "k", pullRequest: 3 })).toBe(
      "https://sonarcloud.io/api/qualitygates/project_status?projectKey=k&pullRequest=3",
    );
  });
  it("uses branch", () => {
    expect(buildUrl({ projectKey: "k", branch: "main" })).toContain("branch=main");
  });
});

describe("mapStatus", () => {
  it.each([
    [200, "OK", "OK"],
    [200, "ERROR", "ERROR"],
    [200, "WARN", "ERROR"],
    [200, "NONE", "PENDING"],
    [404, undefined, "PENDING"],
    [500, undefined, "PENDING"],
  ])("%s %s -> %s", (code, status, expected) => {
    expect(mapStatus(code, { projectStatus: { status } })).toBe(expected);
  });
  it("handles a null body", () => {
    expect(mapStatus(200, null)).toBe("PENDING");
  });
});

describe("exitCodeFor", () => {
  it("maps outcomes", () => {
    expect(exitCodeFor("OK")).toBe(0);
    expect(exitCodeFor("ERROR")).toBe(1);
    expect(exitCodeFor("PENDING")).toBe(2);
  });
});

describe("parseArgs", () => {
  it("parses pr and branch", () => {
    expect(parseArgs(["--project", "k", "--pr", "7"])).toEqual({ projectKey: "k", pullRequest: 7 });
    expect(parseArgs(["--project", "k", "--branch", "main"])).toEqual({
      projectKey: "k",
      branch: "main",
    });
  });
  it("rejects bad input", () => {
    expect(parseArgs([])).toBeNull();
    expect(parseArgs(["--project", "k"])).toBeNull();
    expect(parseArgs(["--project", "k", "--pr", "x"])).toBeNull();
  });
});

describe("main", () => {
  const args = ["--project", "k", "--pr", "1"];
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  it("returns 2 on bad usage", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await main([])).toBe(2);
  });
  it("returns 2 without a token", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubEnv("SONAR_TOKEN", "");
    expect(await main(args)).toBe(2);
  });
  it("returns 0 on OK", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.stubEnv("SONAR_TOKEN", "t");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(resp(200, { projectStatus: { status: "OK" } })));
    expect(await main(args)).toBe(0);
  });
  it("returns 2 when fetch throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubEnv("SONAR_TOKEN", "t");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("net")));
    expect(await main(args)).toBe(2);
  });
});

describe("checkGate", () => {
  it("sends the bearer token and maps OK", async () => {
    const f = vi.fn().mockResolvedValue(resp(200, { projectStatus: { status: "OK" } }));
    await expect(checkGate({ projectKey: "k", pullRequest: 1 }, "tok", f)).resolves.toBe("OK");
    expect(f.mock.calls[0]?.[1]).toEqual({ headers: { Authorization: "Bearer tok" } });
  });
  it("maps 404 to PENDING", async () => {
    const f = vi.fn().mockResolvedValue(resp(404, {}));
    await expect(checkGate({ projectKey: "k", pullRequest: 1 }, "t", f)).resolves.toBe("PENDING");
  });
  it("maps ERROR", async () => {
    const f = vi.fn().mockResolvedValue(resp(200, { projectStatus: { status: "ERROR" } }));
    await expect(checkGate({ projectKey: "k", branch: "b" }, "t", f)).resolves.toBe("ERROR");
  });
});
