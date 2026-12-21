import type { EvidenceEngine, Platform } from "./contracts/interfaces.ts";
import { createStubEngine, createStubPlatform } from "./contracts/stubs.ts";

export interface Wiring {
  engine: EvidenceEngine;
  platform: Platform;
}

export function createWiring(env: NodeJS.ProcessEnv = process.env): Wiring {
  if (env.NC_STUBS === "1") {
    return { engine: createStubEngine(), platform: createStubPlatform() };
  }
  throw new Error("Real modules are not built yet; set NC_STUBS=1");
}

export const { engine, platform } = createWiring();
