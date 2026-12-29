// What the two scripts do. It is kept apart from them so tests can run it against a fake Stripe.
import type Stripe from "stripe";
import { COUNTRIES, LOOKUP_KEYS, type PlanName, TRIAL_DAYS } from "../src/config.ts";

const PRODUCT_NAME = "Llama Premium";
const TAX_CODE = "txcd_10103000"; // software as a service, for personal use
const PLANS: PlanName[] = ["monthly", "yearly"];
const INTERVALS = { monthly: "month", yearly: "year" } as const;

/** Why a script must not run with this key, or null. The message never includes the key. */
export function keyProblem(key: string | undefined, allowLive: boolean): string | null {
  if (!key) return "STRIPE_SECRET_KEY is missing. Put it in .dev.vars and run with --env-file=.dev.vars.";
  if (allowLive) {
    return /^(sk|rk)_(test|live)_/.test(key) ? null
      : "STRIPE_SECRET_KEY isn't a Stripe secret or restricted key, so nothing was done.";
  }
  if (/^(sk|rk)_test_/.test(key)) return null;
  if (isLiveKey(key)) return "STRIPE_SECRET_KEY is a live key, so nothing was done.";
  return "STRIPE_SECRET_KEY isn't a sandbox key (sk_test_ or rk_test_), so nothing was done.";
}

export const isLiveKey = (key: string | undefined) => /^(sk|rk)_live_/.test(key ?? "");

/** An error message with anything that looks like a key taken out. */
export const safeMessage = (error: unknown) =>
  String(error instanceof Error ? error.message : error).replace(/\b(sk|rk)_(test|live)_[^\s'"]+/g, "$1_$2_…");

async function findPrices(stripe: Stripe): Promise<Partial<Record<PlanName, Stripe.Price>>> {
  const { data } = await stripe.prices.list({
    lookup_keys: PLANS.map((plan) => LOOKUP_KEYS[plan]), active: true, expand: ["data.currency_options"],
  });
  return Object.fromEntries(PLANS.map((plan) => [plan, data.find((p) => p.lookup_key === LOOKUP_KEYS[plan])]));
}

/** What is wrong with a price that already exists, compared with COUNTRIES. */
function differences(price: Stripe.Price, plan: PlanName): string[] {
  const found: string[] = [];
  if (price.currency !== COUNTRIES.AU.currency) found.push(`default currency is ${price.currency}`);
  if (price.recurring?.interval !== INTERVALS[plan] || price.recurring.interval_count !== 1) {
    found.push(`it doesn't bill every ${INTERVALS[plan]}`);
  }
  for (const country of Object.values(COUNTRIES)) {
    const option = price.currency_options?.[country.currency];
    if (option?.unit_amount !== country[plan]) {
      found.push(`${option?.unit_amount ?? "no amount in"} ${country.currency}, not ${country[plan]}`);
    } else if (option.tax_behavior !== "inclusive") {
      found.push(`${country.currency} doesn't include tax`);
    }
  }
  return found.map((what) => `${LOOKUP_KEYS[plan]}: ${what}`);
}

/** Creates whatever Llama needs in Stripe and doesn't have yet. Safe to run again. */
export async function setUpStripe(stripe: Stripe, log: (line: string) => void): Promise<void> {
  // Check everything that exists before creating anything.
  const prices = await findPrices(stripe);
  const wrong = PLANS.flatMap((plan) => (prices[plan] ? differences(prices[plan], plan) : []));
  const owners = new Set(PLANS.flatMap((plan) => (prices[plan] ? [prices[plan].product as string] : [])));
  if (owners.size > 1) wrong.push("the two prices belong to different products");
  if (wrong.length) {
    throw new Error(`Stripe doesn't match src/config.ts. Nothing was changed. ${wrong.join("; ")}. `
      + "A price's amount can't be edited: archive the old price in the Dashboard, then run this again.");
  }

  let [productId] = owners;
  if (!productId) {
    // An earlier run may have stopped after making the product.
    const { data } = await stripe.products.list({ active: true, limit: 100 });
    productId = data.find((p) => p.name === PRODUCT_NAME)?.id
      ?? (await stripe.products.create({ name: PRODUCT_NAME, tax_code: TAX_CODE })).id;
  }
  log(`Product: ${PRODUCT_NAME} (${productId})`);

  const priceIds: string[] = [];
  for (const plan of PLANS) {
    const price = prices[plan] ?? await stripe.prices.create({
      product: productId,
      lookup_key: LOOKUP_KEYS[plan],
      transfer_lookup_key: true, // an archived price would otherwise keep the key
      currency: COUNTRIES.AU.currency,
      unit_amount: COUNTRIES.AU[plan],
      tax_behavior: "inclusive",
      recurring: { interval: INTERVALS[plan] },
      currency_options: Object.fromEntries(Object.values(COUNTRIES)
        .filter((c) => c.currency !== COUNTRIES.AU.currency)
        .map((c) => [c.currency, { unit_amount: c[plan], tax_behavior: "inclusive" as const }])),
    });
    priceIds.push(price.id);
    log(`Price: ${LOOKUP_KEYS[plan]} (${price.id})`);
  }

  const portals: Record<"manage" | "cancel_now", Stripe.BillingPortal.ConfigurationCreateParams.Features> = {
    manage: {
      payment_method_update: { enabled: true },
      invoice_history: { enabled: true },
      subscription_cancel: { enabled: true, mode: "at_period_end" },
      subscription_update: {
        enabled: true,
        default_allowed_updates: ["price"],
        products: [{ product: productId, prices: priceIds }],
        // Monthly to yearly applies now; yearly to monthly waits for the year to end.
        proration_behavior: "always_invoice",
        schedule_at_period_end: { conditions: [{ type: "shortening_interval" }] },
        trial_update_behavior: "continue_trial",
        // Flexible billing keeps the old billing date, so ask for a full year from the day of the switch.
        billing_cycle_anchor: "now",
      },
    },
    // For a failed payment: Stripe only stops collecting once the subscription has ended.
    cancel_now: { subscription_cancel: { enabled: true, mode: "immediately", proration_behavior: "none" } },
  };
  const { data: existing } = await stripe.billingPortal.configurations.list({
    active: true, limit: 100, expand: ["data.features.subscription_update.products"],
  });
  for (const use of ["manage", "cancel_now"] as const) {
    const found = existing.find((c) => c.metadata?.llama_portal === use);
    const { id } = found
      ?? await stripe.billingPortal.configurations.create({ features: portals[use], metadata: { llama_portal: use } });
    let note = "";
    if (found && use === "manage") {
      const wanted = portals.manage.subscription_update!;
      const current = found.features.subscription_update;
      const listed = current.products?.flatMap((p) => p.prices) ?? [];
      const changes: Partial<typeof wanted> = {};
      // A replaced price would leave the plan switch listing the old one.
      if (listed.sort().join() !== [...priceIds].sort().join()) changes.products = wanted.products;
      if (current.billing_cycle_anchor !== wanted.billing_cycle_anchor) {
        changes.billing_cycle_anchor = wanted.billing_cycle_anchor;
      }
      if (Object.keys(changes).length) {
        await stripe.billingPortal.configurations.update(id, { features: { subscription_update: changes } });
        note = ", brought up to date";
      }
    }
    log(`Portal configuration: ${use} (${id})${note}`);
  }
}

/** A yearly Checkout with a trial, for a customer whose clock can be moved forward. */
export async function testClockCheckout(stripe: Stripe): Promise<string> {
  const price = (await findPrices(stripe)).yearly;
  if (!price) throw new Error("There is no yearly price yet. Run scripts/stripe-setup.ts first.");
  const clock = await stripe.testHelpers.testClocks.create({
    frozen_time: Math.floor(Date.now() / 1000), name: "Llama Checkout check",
  });
  const customer = await stripe.customers.create({ email: "test-clock@example.com", test_clock: clock.id });
  // The same choices the site will make, so this shows what a real customer would get.
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer: customer.id,
    currency: COUNTRIES.AU.currency,
    line_items: [{ price: price.id, quantity: 1 }],
    allowed_payment_method_types: ["card", "link"],
    adaptive_pricing: { enabled: false },
    billing_address_collection: "required",
    payment_method_collection: "always",
    customer_update: { address: "auto", name: "auto" },
    subscription_data: { trial_period_days: TRIAL_DAYS, billing_mode: { type: "flexible" } },
    success_url: "https://example.com/",
  });
  return session.url!;
}
