// node --env-file=.dev.vars scripts/stripe-setup.ts [--live]
import Stripe from "stripe";
import { STRIPE_API_VERSION } from "../src/config.ts";
import { isLiveKey, keyProblem, safeMessage, setUpStripe } from "./stripe-catalog.ts";

const key = process.env.STRIPE_SECRET_KEY;
const problem = keyProblem(key, process.argv.includes("--live"));
if (problem) {
  console.error(isLiveKey(key) ? `${problem} Add --live if you mean to set up the live account.` : problem);
  process.exit(1);
}

const stripe = new Stripe(key!, { apiVersion: STRIPE_API_VERSION, httpClient: Stripe.createFetchHttpClient() });
const lines: string[] = [];
const indented = () => lines.map((line) => `  ${line}`);
try {
  await setUpStripe(stripe, (line) => lines.push(line));
  console.log(["Stripe is set up. It now has:", ...indented()].join("\n"));
} catch (error) {
  console.error(safeMessage(error));
  if (lines.length) {
    console.error(["Setup stopped part way. Stripe already has:", ...indented(), "It's safe to run this again."].join("\n"));
  }
  process.exit(1);
}
