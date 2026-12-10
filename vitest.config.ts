import { defineConfig } from "vitest/config"

export default defineConfig({
  // Tests run beside other work on the same machine, which can make a scan of
  // 12 MB or a test of many git commands take several times as long. A test
  // that hangs still fails.
  test: { testTimeout: 60_000 },
})
