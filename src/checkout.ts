import type Stripe from "stripe";
import type { User } from "./auth";
import { type Billing, ensureCustomer, getBilling, isLive, type Synced, syncCustomer } from "./billing";
import { COUNTRIES, type CountryCode, type Env, LOOKUP_KEYS, type PlanName, TRIAL_DAYS } from "./config";
import { premiumPath } from "./premium";
import { errorForLog, findPrice, portalConfig, stripeFor } from "./stripe";

/** Someone is waiting for the page, so Stripe gets one quick retry. */
const RETRIES = 1;

/**
 * How Stripe's form is shown in the pop-up. "form" is made for this, but Stripe's own sources disagree on whether it
 * needs beta access. "embedded_page" is Stripe's whole payment page in a frame. public/pay.js can show either.
 */
export const POPUP_MODE = "form" as "form" | "embedded_page";

/**
 * - subscribed: they already have a subscription.
 * - changed: the page they came from showed a price or free trial that no longer applies.
 * - checking: an earlier payment page couldn't be closed, so it may have just been paid.
 * - failed: anything else.
 */
type Started = { url: string } | { clientSecret: string } | { problem: "subscribed" | "changed" | "checking" | "failed" };

/**
 * What the Premium page offers in a country, as one word: the days of trial, then both prices. The page's form sends
 * it back, to be compared with what applies by then. Nothing is ever charged or given because of what was sent.
 */
export const offerTerms = (country: CountryCode, trial: boolean): string =>
  [trial ? TRIAL_DAYS : 0, COUNTRIES[country].monthly, COUNTRIES[country].yearly].join("-");

/**
 * Makes a payment page for the plan at the price that was shown. Gives its secret, to open it in the pop-up, or its
 * address at Stripe. The order of the steps is what stops someone paying twice: once every click has been answered, one
 * page at most can be paid, and none if they have already paid.
 */
export async function startCheckout(
  env: Env, user: User,
  o: { plan: PlanName; country: CountryCode; terms: string; origin: string; tripId?: string; inPage: boolean },
): Promise<Started> {
  const { currency, [o.plan]: shown } = COUNTRIES[o.country];
  let customer: string | undefined;
  try {
    const stripe = stripeFor(env, RETRIES);
    const id = customer = await ensureCustomer(env, user, o.country, RETRIES);
    const sync = () => syncCustomer(env, id, RETRIES);

    const before = await sync();
    if (subscribed(before)) return { problem: "subscribed" };
    const trial = before?.billing.trialUsedAt == null;
    if (o.terms !== offerTerms(o.country, trial)) return { problem: "changed" };

    const price = await findPrice(stripe, o.plan, currency);
    if (price?.amount !== shown) {
      console.error(price
        ? `Checkout refused: ${price.id} is ${price.amount} ${currency} in Stripe, but the site shows ${shown}`
        : `Checkout refused: Stripe has no price ${LOOKUP_KEYS[o.plan]} in ${currency} that can be sold`);
      return { problem: "failed" };
    }

    // If Stripe can't say whether they've paid, that's still being checked, not a failure.
    const syncAfterDoubt = () => sync().catch((error) => {
      console.error(`Customer ${id} couldn't be synced after a session couldn't be expired:`, errorForLog(error));
      return null;
    });
    if (!(await expireAll(stripe, await openSessions(stripe, id)))) {
      return { problem: subscribed(await syncAfterDoubt()) ? "subscribed" : "checking" };
    }

    const mode = o.inPage ? POPUP_MODE : "hosted_page";
    // Stripe fills in the braces, so they must stay as they are.
    const welcome = `${o.origin}/premium/welcome?session_id={CHECKOUT_SESSION_ID}${o.tripId ? `&trip=${o.tripId}` : ""}`;
    const session = await stripe.checkout.sessions.create({
      mode: "subscription", customer: id, client_reference_id: user.id, currency,
      // Read below, to tell which plan a session is for.
      metadata: { plan: o.plan },
      line_items: [{ price: price.id, quantity: 1 }],
      billing_address_collection: "required", payment_method_collection: "always",
      // Otherwise Stripe keeps what they enter with this session only. Bills and watching tax thresholds need it.
      customer_update: { address: "auto", name: "auto" },
      allowed_payment_method_types: ["card", "link"], adaptive_pricing: { enabled: false },
      subscription_data: {
        billing_mode: { type: "flexible" }, metadata: { user_id: user.id },
        ...(trial && { trial_period_days: TRIAL_DAYS }),
      },
      ui_mode: mode,
      ...(o.inPage ? { return_url: welcome } : {
        success_url: welcome,
        cancel_url: o.origin + premiumPath({ country: o.country, plan: o.plan, trip: o.tripId }),
      }),
    });

    // Another click may have made one too. Both keep the newest, so they agree.
    const [kept, ...others] = await openSessions(stripe, id);
    const expired = await expireAll(stripe, others);
    // Asked last, because any page but the kept one could have been paid until now.
    const after = await (expired ? sync() : syncAfterDoubt());
    if (subscribed(after)) {
      if (kept) await expireAll(stripe, [kept]);
      return { problem: "subscribed" };
    }
    if (!expired) {
      // If the kept one is another click's, that click deals with it.
      if (kept.id === session.id) await expireAll(stripe, [kept]);
      return { problem: "checking" };
    }
    // The other click was for a different price, or for paying the other way. Its page is left open for it.
    if (kept && (kept.metadata?.plan !== o.plan || kept.currency !== currency || (kept.ui_mode ?? "hosted_page") !== mode)) {
      console.error(`Checkout ${session.id} for customer ${id} gave way to ${kept.id}, which is for another plan, currency or way to pay`);
      return { problem: "failed" };
    }
    if (!o.inPage && kept?.url) return { url: kept.url };
    if (o.inPage && kept) {
      const { client_secret: clientSecret } = kept.client_secret ? kept : await stripe.checkout.sessions.retrieve(kept.id);
      if (clientSecret) return { clientSecret };
    }
    console.error(`Checkout ${session.id} for customer ${id} has no page to send them to`);
    return { problem: "failed" };
  } catch (error) {
    console.error(`Checkout failed for ${customer ? `customer ${customer}` : "someone with no customer yet"}:`, errorForLog(error));
    return { problem: "failed" };
  }
}

/** Whether Stripe has just listed a live subscription, or another sync has saved one since. Either could be the newer. */
const subscribed = (synced: Synced | null): boolean =>
  synced !== null && (synced.live || isLive(synced.billing.status));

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

/**
 * Their row, brought up to date if Stripe can be asked and as it was saved if not. Null if they have no customer.
 */
export async function latestBilling(env: Env, user: User): Promise<Billing | null> {
  const stored = await getBilling(env, user.id);
  if (!stored) return null;
  try {
    return (await syncCustomer(env, stored.stripeCustomerId, RETRIES))?.billing ?? stored;
  } catch (error) {
    console.error(`Customer ${stored.stripeCustomerId} couldn't be synced:`, errorForLog(error));
    return stored;
  }
}

/**
 * A visit to Stripe's customer portal, opened at the step that cancels if that's what they asked for. Null if they
 * have no customer. Throws if Stripe can't open it.
 */
export async function openPortal(
  env: Env, user: User, o: { origin: string; cancel: boolean },
): Promise<string | null> {
  let customer: string | undefined;
  try {
    // A stale row could cancel the wrong subscription, or wait for the period to end when a payment has failed. But
    // someone must still be able to cancel if it can't be refreshed.
    const billing = await latestBilling(env, user);
    if (!billing) return null;
    const id = customer = billing.stripeCustomerId;
    const { stripeSubscriptionId: subscription, status, cancelAt } = billing;
    // Stripe only stops collecting once the subscription has ended, so then it has to end straight away.
    const failed = status === "past_due" || status === "unpaid" || status === "paused";
    // Nothing is left to cancel once it has ended or is set to end, unless an unpaid one should be ended now instead.
    const cancelling = o.cancel && subscription && isLive(status) && (failed || cancelAt === null) ? subscription : null;

    const stripe = stripeFor(env, RETRIES);
    const visit = async (use: "manage" | "cancel_now", flow?: Stripe.BillingPortal.SessionCreateParams.FlowData) =>
      (await stripe.billingPortal.sessions.create({
        customer: id, configuration: await portalConfig(stripe, use),
        return_url: `${o.origin}/account?updated=1`, ...(flow && { flow_data: flow }),
      })).url;

    if (cancelling) {
      try {
        return await visit(failed ? "cancel_now" : "manage",
          { type: "subscription_cancel", subscription_cancel: { subscription: cancelling } });
      } catch (error) {
        // The row may be out of date, and the subscription already ending or gone. The front page still opens then.
        if ((error as Stripe.errors.StripeError).statusCode !== 400) throw error;
        console.error(`Stripe refused to open the cancel step for customer ${id}:`, errorForLog(error));
      }
    }
    return await visit("manage");
  } catch (error) {
    console.error(`The portal couldn't be opened for ${customer ? `customer ${customer}` : "someone"}:`, errorForLog(error));
    throw error;
  }
}
