export type Env = {
  DB: D1Database;
  PLAN_MODEL: string;
  EMAIL_FROM: string;
  SHOW_CODES?: string;
  DEV_MODE?: string; // set by `npm run dev`, never on the live site
  DEMO?: string; // "true" only in wrangler.demo.jsonc: a site online where all the money is pretend
  ANTHROPIC_API_KEY?: string;
  RESEND_API_KEY?: string;
  ANTHROPIC_BASE_URL?: string; // only for testing against a stand-in
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PUBLISHABLE_KEY?: string; // sent to browsers, for the payment form in the page
  SITE_URL?: string; // the site's address, for links in emails
  PREMIUM_SALES?: unknown; // "closed" stops new people buying. Typed without quotes, it arrives as a boolean or number.
};

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** How many AI plans a free user gets each calendar month. Trips themselves are unlimited. */
export const FREE_PLANS_PER_MONTH = 5;

/** Longest trip Llama will plan, in days. */
export const MAX_TRIP_DAYS = 14;

/** Every AI plan costs money, so there are daily caps too. The per-person one is what Premium offers. */
export const PLANS_PER_USER_PER_DAY = 10;
export const PLANS_PER_DAY = 200;

export const CODE_LIFETIME = 10 * MINUTE;
export const CODE_ATTEMPTS = 5;
export const CODES_PER_EMAIL_PER_HOUR = 5;
export const CODES_PER_IP_PER_HOUR = 30;
export const SESSION_LIFETIME = 30 * DAY;

export type PlanName = "monthly" | "yearly";
export type CountryCode = "AU" | "NZ" | "SG";
export type Currency = "aud" | "nzd" | "sgd";

export const TRIAL_DAYS = 7;

/** The version the stripe package is built for. The webhook must use the same one. */
export const STRIPE_API_VERSION = "2026-12-16.endive";

/** What the webhook in Stripe must send. */
export const WEBHOOK_EVENTS: string[] = [
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "invoice.paid",
  "invoice.payment_failed",
  "subscription_schedule.created",
  "subscription_schedule.updated",
  "subscription_schedule.released",
  "subscription_schedule.canceled",
  "subscription_schedule.completed",
  "subscription_schedule.aborted",
];

/** How the site finds each price in Stripe, so no price IDs are written down here. */
export const LOOKUP_KEYS: Record<PlanName, string> = { monthly: "premium_monthly", yearly: "premium_yearly" };

/**
 * Where Premium is sold. Prices are in cents and include tax.
 *
 * Never remove a country that has members, or change its currency. Their Account page and emails look up its time zone and
 * currency symbol here, so they'd stop working while Stripe kept charging. To stop selling in one, keep it here, and add a
 * list of the countries that are still on sale. Use that list in isCountry and visitorCountry (src/countries.ts), for the
 * choices on the Premium page (src/premium-pages.tsx), and for the names in the terms (src/legal.ts).
 */
export const COUNTRIES: Record<CountryCode, {
  name: string; currency: Currency; symbol: string; monthly: number; yearly: number; timeZone: string;
}> = {
  AU: { name: "Australia", currency: "aud", symbol: "A$", monthly: 1200, yearly: 5900, timeZone: "Australia/Sydney" },
  NZ: { name: "New Zealand", currency: "nzd", symbol: "NZ$", monthly: 1500, yearly: 7500, timeZone: "Pacific/Auckland" },
  SG: { name: "Singapore", currency: "sgd", symbol: "S$", monthly: 1000, yearly: 5000, timeZone: "Asia/Singapore" },
};

export const isDev = (env: Env) => env.DEV_MODE === "true";
/** An online copy for showing people around, with Stripe's sandbox and a database of its own. */
export const isDemo = (env: Env) => env.DEMO === "true";
export const showsCodes = (env: Env) => env.SHOW_CODES === "true" || (isDev(env) && !env.RESEND_API_KEY);
