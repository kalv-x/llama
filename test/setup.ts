import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Env as AppEnv } from "../src/config";
import { SANDBOX_ONLINE } from "../src/stripe";

// What `env` holds in tests: the site's own settings, plus the migrations to apply.
declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}

// The tests use sandbox keys as an online site would, which it warns of on every request.
const { warn } = console;
console.warn = (...args) => void (args[0] === SANDBOX_ONLINE || warn(...args));

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
