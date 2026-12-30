// What demo-connect.ts does. It is kept apart from it so tests can run it against a fake Stripe.
import type Stripe from "stripe";
import { STRIPE_API_VERSION, WEBHOOK_EVENTS } from "../src/config.ts";
import { keyProblem, safeMessage, setUpStripe } from "./stripe-catalog.ts";

type Keys = { secret: string | undefined; publishable: string | undefined };

/** The demo's address without anything after it, or null if it isn't one that Stripe could reach. */
export function demoAddress(typed: string | undefined): string | null {
  const url = URL.parse(typed?.trim() ?? "");
  if (!url || url.protocol !== "https:" || !url.hostname.includes(".") || url.port || url.username || url.password) return null;
  return url.pathname === "/" && !url.search && !url.hash ? url.origin : null;
}

/** Why the demo can't be connected with these keys, or null. Never includes a key. */
export function demoKeyProblem({ secret, publishable }: Keys): string | null {
  const problem = keyProblem(secret, false);
  if (problem) return problem;
  return publishable?.startsWith("pk_test_") ? null
    : "STRIPE_PUBLISHABLE_KEY in .dev.vars is missing or isn't a sandbox key (pk_test_), so nothing was done.";
}

/**
 * Connects the demo to the Stripe sandbox. Safe to run again. The address isn't registered for Apple Pay and Google Pay,
 * because those would use a visitor's real card, and could give Stripe their real name and address.
 */
export async function connectDemo({ stripe, address, keys, page, upload, log }: {
  stripe: Stripe; address: string; keys: { secret: string; publishable: string };
  /** Gives the demo's front page. */
  page: (address: string) => Promise<string>;
  /** Gives the demo its secrets. Throws unless it has them all. */
  upload: (secrets: Record<string, string>) => void;
  log: (line: string) => void;
}): Promise<void> {
  // Otherwise a wrong address would send the sandbox's updates to somebody else's site.
  const html = await page(address).catch(() => "");
  if (!html.includes("This is a demo.")) {
    throw new Error(`Llama's demo isn't at ${address}, so nothing was done. Check the address. If you've only just published it, wait a few minutes and try again.`);
  }
  await setUpStripe(stripe, () => {});
  log("The sandbox has Premium and its prices.");

  const url = `${address}/stripe/webhook`;
  const earlier: string[] = [];
  for await (const endpoint of stripe.webhookEndpoints.list({ limit: 100 })) if (endpoint.url === url) earlier.push(endpoint.id);
  // Stripe only shows an endpoint's secret when it's made, so each run needs a new one.
  const endpoint = await stripe.webhookEndpoints.create({
    url, api_version: STRIPE_API_VERSION, description: "Llama demo",
    enabled_events: WEBHOOK_EVENTS as Stripe.WebhookEndpointCreateParams.EnabledEvent[],
  });
  try {
    upload({
      STRIPE_SECRET_KEY: keys.secret, STRIPE_PUBLISHABLE_KEY: keys.publishable, STRIPE_WEBHOOK_SECRET: endpoint.secret!, SITE_URL: address,
    });
  } catch (error) {
    // The demo still has the secret of an earlier one, if any, so that one stays.
    await stripe.webhookEndpoints.del(endpoint.id).catch(() => {});
    throw error;
  }
  log("The demo has its Stripe keys, and Stripe sends it updates.");
  for (const id of earlier) {
    await stripe.webhookEndpoints.del(id).catch(() => log(`An older webhook for the demo couldn't be removed. Delete ${id} on Stripe's Webhooks page.`));
  }
}
