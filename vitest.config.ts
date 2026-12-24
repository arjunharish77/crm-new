import { defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

export default defineConfig({
  plugins: [tsconfigPaths()],
  test: {
    environment: "node",
    globals: false,
    setupFiles: ["./tests/setup.ts"],
    include: ["tests/**/*.test.ts"],
    // The first test of a file also loads the code it tests, which takes over the usual 5 seconds
    // for the biggest modules on a busy machine.
    testTimeout: 20_000,
  },
});
