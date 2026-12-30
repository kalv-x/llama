// npm run demo:connect https://llama-demo.example.workers.dev
// Connects the online demo to the Stripe sandbox whose keys are in .dev.vars. See docs/setup-guide.md.
import { spawnSync } from "node:child_process";
import path from "node:path";
import Stripe from "stripe";
import { STRIPE_API_VERSION } from "../src/config.ts";
import { connectDemo, demoAddress, demoKeyProblem } from "./demo.ts";
import { safeMessage } from "./stripe-catalog.ts";

const folder = path.dirname(import.meta.dirname);
const { STRIPE_SECRET_KEY: secret, STRIPE_PUBLISHABLE_KEY: publishable } = process.env;

function stop(why: string): never {
  console.error(why);
  process.exit(1);
}

const address = demoAddress(process.argv[2]);
if (!address) stop("Add the demo's address to the end of the command, such as:\nnpm run demo:connect https://llama-demo.example.workers.dev");
const problem = demoKeyProblem({ secret, publishable });
if (problem) stop(problem);

async function page(from: string): Promise<string> {
  const response = await fetch(from, { redirect: "error", signal: AbortSignal.timeout(20_000) });
  return response.text();
}

/** Hands them to Cloudflare without putting them on screen, in a file, or in the list of running programs. */
function upload(secrets: Record<string, string>): void {
  const { status, error } = spawnSync(
    path.join(folder, "node_modules/.bin/wrangler"), ["secret", "bulk", "--config", path.join(folder, "wrangler.demo.jsonc")],
    { cwd: folder, input: JSON.stringify(secrets), stdio: ["pipe", "inherit", "inherit"] },
  );
  if (error) throw error;
  if (status !== 0) throw new Error("Cloudflare didn't take the keys. If you aren't signed in, run npx wrangler login, then try again.");
}

try {
  await connectDemo({
    stripe: new Stripe(secret!, { apiVersion: STRIPE_API_VERSION, httpClient: Stripe.createFetchHttpClient() }),
    address, keys: { secret: secret!, publishable: publishable! }, page, upload, log: (line) => console.log(line),
  });
  console.log(`Done. Try it at ${address}/premium`);
} catch (error) {
  stop(safeMessage(error));
}
