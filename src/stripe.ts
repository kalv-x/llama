import Stripe from "stripe";
import { type Currency, type Env, isDemo, isDev, LOOKUP_KEYS, type PlanName, STRIPE_API_VERSION } from "./config";
import { legalProblem } from "./legal";

/** For when someone is waiting for the page, so Stripe gets one quick retry. */
export const RETRIES = 1;

/**
 * Waits for things asked at the same time, so that nothing is left running, and gives them back to be read one by one.
 * One that failed only throws when it's read.
 */
export async function askTogether<T extends Promise<unknown>[]>(...asked: T): Promise<T> {
  await Promise.allSettled(asked);
  return asked;
}

/**
 * How long Stripe gets to answer each try, in milliseconds. It may still do what it was asked after that, so a try that
 * runs out counts as a lost answer, not as a refusal: see isUnclear.
 */
const PATIENCE = 20_000;

/** A new client for each request. Workers have no Node sockets, so it uses fetch. */
export const stripeFor = (env: Env, maxRetries = 2, timeout = PATIENCE) =>
  new Stripe(env.STRIPE_SECRET_KEY!, {
    apiVersion: STRIPE_API_VERSION, httpClient: Stripe.createFetchHttpClient(), maxNetworkRetries: maxRetries,
    timeout,
  });

/**
 * Whether what Stripe was asked for may still have happened, or still might: it never answered, it failed, it was too busy
 * (429), or it's still working on another click or on an earlier try of the same request (409). Anything else is a refusal.
 */
export function isUnclear(error: unknown): boolean {
  const { statusCode: status } = error as Partial<Stripe.errors.StripeError>;
  return !status || status < 400 || status >= 500 || status === 409 || status === 429;
}

/** What went wrong, for the log. Stripe's own words are left out, because they can repeat an email address or part of a key. */
export function errorForLog(error: unknown): string {
  if (!(error instanceof Stripe.errors.StripeError)) return error instanceof Error ? error.message : String(error);
  return [error.type, error.statusCode, error.code, error.param, error.requestId].filter(Boolean).join(" ");
}

const hasSecrets = (env: Env) => Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET);
/** Any key that isn't plainly a sandbox one counts, so that a typo such as a space in front can't get past what is checked for live keys. */
export const isLive = ({ STRIPE_SECRET_KEY: key }: Env) => Boolean(key) && !/^(sk|rk)_test_/.test(key!);

/** For the log, because a sandbox key with a typo is treated as live. */
const SANDBOX_HINT = "A sandbox key must start with sk_test_ or rk_test_, with nothing before it.";

/** Why the Stripe key mustn't be used here at all, even for members. Null if it may. */
function unsafeKey(env: Env): string | null {
  if (!isLive(env)) return null;
  if (env.SHOW_CODES === "true") return `A live Stripe key can't be used while SHOW_CODES is "true": anyone can sign in as anyone. ${SANDBOX_HINT}`;
  if (isDev(env)) return `A live Stripe key can't be used on your own computer. ${SANDBOX_HINT}`;
  if (isDemo(env)) return `A live Stripe key can't be used on the demo, which tells people that no money is real. ${SANDBOX_HINT}`;
  return null;
}

/** Why the publishable key mustn't be sent to browsers. Null if it may, or if there isn't one. */
function badPublishableKey({ STRIPE_PUBLISHABLE_KEY: key, ...env }: Env): string | null {
  if (!key) return null;
  if (!key.startsWith("pk_")) return "STRIPE_PUBLISHABLE_KEY isn't a publishable key. Those start with pk_.";
  return key.startsWith(isLive(env) ? "pk_live_" : "pk_test_") ? null
    : "STRIPE_PUBLISHABLE_KEY and STRIPE_SECRET_KEY must both be sandbox keys or both be live keys.";
}

/** The key that shows Stripe's form in a page. Without a right one, people use Stripe's own page instead. */
export const publishableKey = (env: Env): string | undefined =>
  (badPublishableKey(env) ? undefined : env.STRIPE_PUBLISHABLE_KEY || undefined);

/** Why Premium must not be sold although Stripe is set up. Null if nothing is wrong, or it isn't set up. */
export function salesProblem(env: Env): string | null {
  if (!hasSecrets(env)) return null;
  const unsafe = unsafeKey(env);
  if (unsafe) return unsafe;
  const badKey = badPublishableKey(env);
  if (badKey) return badKey;
  const unfinished = isLive(env) ? legalProblem() : null;
  if (unfinished) return `A live Stripe key can't be used until the pages in src/legal.ts are final: ${unfinished}. ${SANDBOX_HINT}`;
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

export const SANDBOX_ONLINE = "This site uses Stripe's sandbox keys, so a test card gives anyone's account Premium. Only use them on your own computer.";

/** Whether to warn of that. An online site can work with sandbox keys, but nobody pays. The demo is meant to be like that. */
export const sandboxOnline = (env: Env): boolean => membersOn(env) && !isLive(env) && !isDev(env) && !isDemo(env);

/** Whether memberships work: looking after them, and hearing from Stripe about them. */
export const membersOn = (env: Env): boolean => hasSecrets(env) && unsafeKey(env) === null;

/** Whether someone new may pay. */
export const salesOn = (env: Env): boolean => membersOn(env) && salesProblem(env) === null && !salesClosed(env);

/** The site's address without a trailing slash, for links in emails. On your own computer it's never the live site's. */
export function siteUrl(env: Env): string {
  const url = isDev(env) ? "http://localhost:8787" : env.SITE_URL;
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
