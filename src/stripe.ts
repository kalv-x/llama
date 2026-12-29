import Stripe from "stripe";
import { type Currency, type Env, isDev, LOOKUP_KEYS, type PlanName, STRIPE_API_VERSION } from "./config";
import { LEGAL } from "./legal";

/** For when someone is waiting for the page, so Stripe gets one quick retry. */
export const RETRIES = 1;

/** A new client for each request. Workers have no Node sockets, so it uses fetch. */
export const stripeFor = (env: Env, maxRetries = 2) =>
  new Stripe(env.STRIPE_SECRET_KEY!, {
    apiVersion: STRIPE_API_VERSION, httpClient: Stripe.createFetchHttpClient(), maxNetworkRetries: maxRetries,
  });

/** What went wrong, for the log. Stripe's own words are left out, because they can repeat an email address or part of a key. */
export function errorForLog(error: unknown): string {
  if (!(error instanceof Stripe.errors.StripeError)) return error instanceof Error ? error.message : String(error);
  return [error.type, error.statusCode, error.code, error.param, error.requestId].filter(Boolean).join(" ");
}

const hasSecrets = (env: Env) => Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET);
const isLive = (env: Env) => /^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY ?? "");

/** Why the Stripe key mustn't be used here at all, even for members. Null if it may. */
function unsafeKey(env: Env): string | null {
  if (!isLive(env)) return null;
  if (env.SHOW_CODES === "true") return "A live Stripe key can't be used while SHOW_CODES is \"true\": anyone can sign in as anyone.";
  if (isDev(env)) return "A live Stripe key can't be used on your own computer. Use a sandbox key.";
  return null;
}

/** Why Premium must not be sold although Stripe is set up. Null if nothing is wrong, or it isn't set up. */
export function salesProblem(env: Env): string | null {
  if (!hasSecrets(env)) return null;
  const unsafe = unsafeKey(env);
  if (unsafe) return unsafe;
  const live = isLive(env);
  // Without one, people pay on Stripe's own page instead. This also stops a secret key being sent to browsers by mistake.
  if (env.STRIPE_PUBLISHABLE_KEY) {
    if (!env.STRIPE_PUBLISHABLE_KEY.startsWith("pk_")) return "STRIPE_PUBLISHABLE_KEY isn't a publishable key. Those start with pk_.";
    if (env.STRIPE_PUBLISHABLE_KEY.startsWith("pk_live_") !== live) {
      return "STRIPE_PUBLISHABLE_KEY and STRIPE_SECRET_KEY must both be sandbox keys or both be live keys.";
    }
  }
  if (live && Object.values(LEGAL).some((page) => !page.text?.trim())) {
    return "A live Stripe key can't be used until the terms, privacy and refund pages are written.";
  }
  if (!env.SITE_URL && !isDev(env)) return "SITE_URL isn't set, so emails couldn't link back to the site.";
  return null;
}

/** The owner's switch for new sales. Anything but "open" or nothing closes them, so a typo made in a hurry fails safe. */
function salesClosed(env: Env): boolean {
  const value = env.PREMIUM_SALES ?? "";
  const setting = typeof value === "string" ? value.trim().toLowerCase() : null;
  if (setting === "" || setting === "open") return false;
  // The value isn't repeated, in case something secret was pasted here.
  if (setting !== "closed") console.warn('PREMIUM_SALES should be "open" or "closed", so new sales are closed.');
  return true;
}

/** Whether memberships work: looking after them, and hearing from Stripe about them. */
export const membersOn = (env: Env): boolean => hasSecrets(env) && unsafeKey(env) === null;

/** Whether someone new may pay. */
export const salesOn = (env: Env): boolean => membersOn(env) && salesProblem(env) === null && !salesClosed(env);

/** The site's address without a trailing slash, for links in emails. */
export function siteUrl(env: Env): string {
  const url = env.SITE_URL || (isDev(env) ? "http://localhost:8787" : "");
  if (!url) throw new Error("SITE_URL isn't set");
  return url.replace(/\/+$/, "");
}

/** The plan's price in Stripe, or null if it isn't one we can sell at the amount shown. */
export async function findPrice(
  stripe: Stripe, plan: PlanName, currency: Currency,
): Promise<{ id: string; amount: number } | null> {
  const { data } = await stripe.prices.list({
    lookup_keys: [LOOKUP_KEYS[plan]], active: true, expand: ["data.currency_options"],
  });
  const price = data[0];
  const option = price?.currency_options?.[currency];
  const interval = plan === "monthly" ? "month" : "year";
  if (!price || price.recurring?.interval !== interval || price.recurring.interval_count !== 1) return null;
  // Prices are shown with tax included, so one that adds it at Checkout would charge more than shown.
  if (option?.tax_behavior !== "inclusive" || option.unit_amount == null) return null;
  return { id: price.id, amount: option.unit_amount };
}

/** The customer portal setup made by scripts/stripe-setup.ts for one of its two jobs. */
export async function portalConfig(stripe: Stripe, use: "manage" | "cancel_now"): Promise<string> {
  const { data } = await stripe.billingPortal.configurations.list({ active: true, limit: 100 });
  const found = data.find((c) => c.metadata?.llama_portal === use);
  if (!found) throw new Error(`No "${use}" portal configuration in Stripe. Run scripts/stripe-setup.ts.`);
  return found.id;
}
