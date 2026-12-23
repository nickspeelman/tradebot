import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      verbose: true,
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: { cache: true, compatibilityDate: "2026-12-22" },
    }),
  ],
  test: {
    include: ["tests/worker/**/*.test.ts"],
    testTimeout: 15_000,
  },
});
