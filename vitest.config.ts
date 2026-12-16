import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // The pg legs (TEST_DATABASE_URL) share the mailbridge_test database; run files
    // one at a time so one file's schema migration/truncate can never race another
    // file's in-flight queries (recon P3).
    fileParallelism: false,
  },
});
