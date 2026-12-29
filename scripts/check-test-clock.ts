// node --env-file=.dev.vars scripts/check-test-clock.ts
// Finds out whether Checkout accepts a customer on a test clock. Stripe's guide suggests it may not.
import Stripe from "stripe";
import { STRIPE_API_VERSION } from "../src/config.ts";
import { keyProblem, safeMessage, testClockCheckout } from "./stripe-catalog.ts";

const key = process.env.STRIPE_SECRET_KEY;
const problem = keyProblem(key, false); // test clocks only exist in a sandbox
if (problem) {
  console.error(problem);
  process.exit(1);
}

const stripe = new Stripe(key!, { apiVersion: STRIPE_API_VERSION, httpClient: Stripe.createFetchHttpClient() });
try {
  const url = await testClockCheckout(stripe);
  console.log(`Open this Checkout page:
  ${url}

Pay with card 4242 4242 4242 4242, any future expiry date and any security code.

What to look for:
  It worked if you land on example.com, and the Dashboard shows test-clock@example.com
  with a yearly subscription in its trial, on a test clock.
  It didn't if the page shows an error or won't take the payment.`);
} catch (error) {
  console.error(`Stripe wouldn't create the test-clock Checkout: ${safeMessage(error)}`);
  process.exit(1);
}
