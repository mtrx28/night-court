import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    env: { NC_STUBS: "1" },
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: ["src/**/*.ts", "scripts/**/*.ts"],
      exclude: ["**/*.test.ts", "src/contracts/types.ts", "src/contracts/interfaces.ts"],
    },
  },
});
