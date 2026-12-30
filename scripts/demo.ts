// What demo-connect.ts does. It is kept apart from it so tests can run it against a fake Stripe.
import type Stripe from "stripe";
import { STRIPE_API_VERSION, WEBHOOK_EVENTS } from "../src/config.ts";
import { keyProblem, safeMessage, setUpStripe } from "./stripe-catalog.ts";

/** What Wrangler is told, to give the demo its secrets. Without its own settings file, they'd go to the real site. */
export const uploadArgs = (folder: string): string[] => ["secret", "bulk", "--config", `${folder}/wrangler.demo.jsonc`];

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

/** Lets Apple Pay, Google Pay and Link show at the demo's address. Safe to run again. */
export async function registerAddress(stripe: Stripe, address: string, log: (line: string) => void): Promise<void> {
  try {
    const domain_name = new URL(address).hostname;
    const { data: [known] } = await stripe.paymentMethodDomains.list({ domain_name });
    if (!known) await stripe.paymentMethodDomains.create({ domain_name });
    else if (!known.enabled) await stripe.paymentMethodDomains.update(known.id, { enabled: true });
    log("Stripe knows the address, which Apple Pay, Google Pay and Link need.");
  } catch (error) {
    log(`Everything works except Apple Pay, Google Pay and Link, because Stripe didn't accept the address: ${safeMessage(error)}`);
  }
}

/** Connects the demo to the Stripe sandbox. Safe to run again. */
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
  const remove = (id: string) => stripe.webhookEndpoints.del(id)
    .catch(() => log(`A webhook that the demo doesn't use couldn't be removed. Delete ${id} on Stripe's Webhooks page.`));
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
    // The demo most likely still has the secret of an earlier one, if any, so that one stays. If Cloudflare took the new
    // secret but its answer got lost, Stripe's updates are refused until this is run again.
    await remove(endpoint.id);
    throw error;
  }
  log("The demo has its Stripe keys, and Stripe sends it updates.");
  for (const id of earlier) await remove(id);
  await registerAddress(stripe, address, log);
}
