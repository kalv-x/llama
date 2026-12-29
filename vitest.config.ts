import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [cloudflareTest(async () => ({
    wrangler: { configPath: "./wrangler.jsonc" },
    // Fixed values, so nobody's .dev.vars can change a test or reach a real service.
    miniflare: {
      // Anything a test doesn't fake ends here instead of on the internet.
      outboundService: (request: { url: string }) =>
        new Response(JSON.stringify({ error: { message: `Blocked in tests: ${request.url}` } }), { status: 599 }),
      bindings: {
      TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
      STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: "whsec_fake",
      STRIPE_PUBLISHABLE_KEY: "pk_test_fake", SITE_URL: "https://llama.test",
      RESEND_API_KEY: "re_fake", ANTHROPIC_API_KEY: "", SHOW_CODES: "false", DEV_MODE: "", PREMIUM_SALES: "open",
      ANTHROPIC_BASE_URL: "https://anthropic.invalid", PLAN_MODEL: "test-model", EMAIL_FROM: "Llama <hello@llama.test>",
      },
    },
  }))],
  // Without `css`, the stylesheet would be empty for the test that reads it.
  test: { setupFiles: ["./test/setup.ts"], css: true },
});
