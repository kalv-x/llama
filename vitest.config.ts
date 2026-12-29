import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [cloudflareTest(async () => ({
    wrangler: { configPath: "./wrangler.jsonc" },
    // Fixed values, so nobody's .dev.vars can change a test or reach a real service.
    miniflare: { bindings: {
      TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
      STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: "whsec_fake", SITE_URL: "https://llama.test",
      RESEND_API_KEY: "re_fake", ANTHROPIC_API_KEY: "", SHOW_CODES: "false", DEV_MODE: "",
    } },
  }))],
  test: { setupFiles: ["./test/setup.ts"] },
});
