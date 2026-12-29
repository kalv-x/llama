import type Stripe from "stripe";
import type { User } from "./auth";
import { ensureCustomer, getBilling, isLive, syncCustomer } from "./billing";
import { COUNTRIES, type CountryCode, type Env, LOOKUP_KEYS, type PlanName, TRIAL_DAYS } from "./config";
import { errorForLog, findPrice, stripeFor } from "./stripe";

/** Someone is waiting for the page, so Stripe gets one quick retry. */
const RETRIES = 1;

type Started = { url: string } | { problem: "subscribed" | "failed" };

/**
 * Makes a payment page for the plan at the price that was shown. The order of the steps is what stops someone paying
 * twice: once every click has been answered, one page at most can be paid, and none if they have already paid.
 */
export async function startCheckout(
  env: Env, user: User, o: { plan: PlanName; country: CountryCode; origin: string; tripId?: string },
): Promise<Started> {
  const { currency, [o.plan]: shown } = COUNTRIES[o.country];
  let customer: string | undefined;
  try {
    const stripe = stripeFor(env, RETRIES);
    const id = customer = await ensureCustomer(env, user, o.country, RETRIES);
    const sync = async () => (await syncCustomer(env, id, RETRIES))?.billing;
    const subscribed = async () => isLive((await sync())?.status ?? null);

    const billing = await sync();
    if (isLive(billing?.status ?? null)) return { problem: "subscribed" };

    const price = await findPrice(stripe, o.plan, currency);
    if (price?.amount !== shown) {
      console.error(price
        ? `Checkout refused: ${price.id} is ${price.amount} ${currency} in Stripe, but the site shows ${shown}`
        : `Checkout refused: Stripe has no price ${LOOKUP_KEYS[o.plan]} in ${currency} that can be sold`);
      return { problem: "failed" };
    }

    if (!(await expireAll(stripe, await openSessions(stripe, id)))) {
      return { problem: (await subscribed()) ? "subscribed" : "failed" };
    }

    const session = await stripe.checkout.sessions.create({
      mode: "subscription", customer: id, client_reference_id: user.id, currency,
      line_items: [{ price: price.id, quantity: 1 }],
      billing_address_collection: "required", payment_method_collection: "always",
      allowed_payment_method_types: ["card", "link"], adaptive_pricing: { enabled: false },
      subscription_data: {
        billing_mode: { type: "flexible" }, metadata: { user_id: user.id },
        ...(billing?.trialUsedAt == null && { trial_period_days: TRIAL_DAYS }),
      },
      // Stripe fills in the braces, so they must stay as they are.
      success_url: `${o.origin}/premium/welcome?session_id={CHECKOUT_SESSION_ID}${o.tripId ? `&trip=${o.tripId}` : ""}`,
      cancel_url: `${o.origin}/premium`,
    });

    // Another click may have made one too. Both keep the newest, so they agree.
    const [kept, ...others] = await openSessions(stripe, id);
    const expired = await expireAll(stripe, others);
    // Asked last, because any page but the kept one could have been paid until now.
    if (await subscribed()) {
      if (kept) await expireAll(stripe, [kept]);
      return { problem: "subscribed" };
    }
    if (!expired || !kept?.url) {
      console.error(`Checkout ${session.id} for customer ${id} has no page to send them to`);
      return { problem: "failed" };
    }
    return { url: kept.url };
  } catch (error) {
    console.error(`Checkout failed for ${customer ? `customer ${customer}` : "someone with no customer yet"}:`, errorForLog(error));
    return { problem: "failed" };
  }
}

/** The customer's payment pages that could still be paid, newest first. */
async function openSessions(stripe: Stripe, customer: string): Promise<Stripe.Checkout.Session[]> {
  const { data } = await stripe.checkout.sessions.list({ customer, status: "open", limit: 100 });
  return data.sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
}

/** Makes sure none of these can be paid. False if one was paid first, or might still be. */
async function expireAll(stripe: Stripe, sessions: Stripe.Checkout.Session[]): Promise<boolean> {
  const expired = await Promise.all(sessions.map(async ({ id }) => {
    try {
      await stripe.checkout.sessions.expire(id);
      return true;
    } catch (error) {
      // Another click may have expired it, or its time ran out.
      const status = await stripe.checkout.sessions.retrieve(id).then((s) => s.status, () => "unknown");
      if (status === "expired") return true;
      console.error(`Checkout ${id} couldn't be expired and its status is ${status}:`, errorForLog(error));
      return false;
    }
  }));
  return expired.every(Boolean);
}

/** Null if Stripe doesn't know it. */
async function findSession(stripe: Stripe, id: string): Promise<Stripe.Checkout.Session | null> {
  try {
    return await stripe.checkout.sessions.retrieve(id);
  } catch (error) {
    const { statusCode, code } = error as Stripe.errors.StripeError;
    if (statusCode === 404 && code === "resource_missing") return null;
    throw error;
  }
}

const SESSION_ID = /^cs_\w{1,250}$/;

/**
 * Saves the subscription of someone coming back from a payment page.
 * - done: they paid, and it's saved.
 * - later: something failed, so we can't tell yet. The webhook will save it if they paid.
 * - open: the page wasn't paid.
 * - unknown: it isn't a payment page of theirs.
 */
export async function finishCheckout(
  env: Env, user: User, sessionId: string,
): Promise<"done" | "later" | "open" | "unknown"> {
  if (!SESSION_ID.test(sessionId)) return "unknown";
  try {
    const session = await findSession(stripeFor(env, RETRIES), sessionId);
    if (!session) return "unknown";
    const customer = typeof session.customer === "string" ? session.customer : session.customer?.id;
    const stored = await getBilling(env, user.id);
    if (!stored || session.client_reference_id !== user.id || customer !== stored.stripeCustomerId) return "unknown";
    if (session.status !== "complete") return "open";

    const synced = await syncCustomer(env, stored.stripeCustomerId, RETRIES);
    const status = synced?.billing.status ?? null;
    if (status !== null && status !== "incomplete") return "done";
    console.error(`Checkout ${sessionId} is complete, but customer ${customer} has no subscription running yet`);
    return "later";
  } catch (error) {
    console.error(`Checkout ${sessionId} couldn't be finished:`, errorForLog(error));
    return "later";
  }
}
