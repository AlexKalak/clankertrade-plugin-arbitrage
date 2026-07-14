import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    setupFiles: ["./vitest.setup.ts"],
    // Repository/integration tests hit real Postgres and in-process gRPC; give
    // schema create/sync and reconnect backoff room.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
