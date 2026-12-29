import type Stripe from "stripe";
import type { User } from "./auth";
import { getBilling, idOf, isDue, isLive, syncCustomer } from "./billing";
import { findSession, isTheirs, SESSION_ID } from "./checkout";
import type { Env } from "./config";
import { isStripeLink, logFor, syncAfter, syncBefore } from "./membership";
import { errorForLog, RETRIES, stripeFor } from "./stripe";
import { refusalOf } from "./switching";

/**
 * Makes a page that collects a card and charges nothing. Gives its secret, to open it in the pop-up, or its address at
 * Stripe. Nothing changes until they come back from it.
 */
export async function startCardChange(
  env: Env, user: User, o: { origin: string; inPage: boolean },
): Promise<{ url: string } | { clientSecret: string } | { problem: "failed" }> {
  const synced = await syncBefore(env, user);
  // Without a membership, there's nothing for a card to pay for.
  if (typeof synced === "string" || !isLive(synced.billing.status)) return { problem: "failed" };
  const { stripeCustomerId: customer, currency } = synced.billing;
  // Stripe fills in the braces, so they must stay as they are.
  const done = `${o.origin}/account/card/done?session_id={CHECKOUT_SESSION_ID}`;
  try {
    const { id, url, client_secret: clientSecret } = await stripeFor(env, RETRIES).checkout.sessions.create({
      mode: "setup", customer, client_reference_id: user.id, currency: currency ?? undefined,
      // The same choices as when they subscribed.
      billing_address_collection: "auto", customer_update: { address: "auto", name: "auto" },
      allowed_payment_method_types: ["card", "link"],
      ...(o.inPage ? { ui_mode: "form", return_url: done }
        : { ui_mode: "hosted_page", success_url: done, cancel_url: `${o.origin}/account` }),
    });
    if (o.inPage && clientSecret) return { clientSecret };
    if (!o.inPage && url) return { url };
    console.error(`Checkout ${id} for customer ${customer} has no page to send them to`);
  } catch (error) {
    logFor(customer, "The card form couldn't be opened", error);
  }
  return { problem: "failed" };
}

/**
 * - done: the card is in use, and nothing was owed.
 * - paid: the card is in use, and what was owed has been paid with it.
 * - declined: the card is in use, but couldn't be charged for what is owed.
 * - approve: the same, but their bank wants them to approve the payment, at this address at Stripe.
 * - open: there was nothing to do. No card was entered, a newer one has been since, or the membership has ended.
 * - unknown: it isn't a card page of theirs.
 * - later: something failed, so we can't tell how far it got.
 */
type CardChanged = "done" | "paid" | "declined" | "open" | "unknown" | "later" | { approve: string };

/** Puts the card that someone has just entered to use, and pays what they owe with it. Safe to run again. */
export async function finishCardChange(env: Env, user: User, sessionId: string): Promise<CardChanged> {
  if (!SESSION_ID.test(sessionId)) return "unknown";
  try {
    const stripe = stripeFor(env, RETRIES);
    const session = await findSession(stripe, sessionId, ["setup_intent"]);
    const stored = await getBilling(env, user.id);
    if (!session || !stored || !isTheirs(session, user, stored) || session.mode !== "setup") return "unknown";
    if (session.status !== "complete") return "open";
    const customer = stored.stripeCustomerId;
    if (await hasNewer(stripe, customer, session)) return "open";

    const synced = await syncCustomer(env, customer, RETRIES);
    const subscription = synced?.billing.stripeSubscriptionId;
    if (!subscription || !isLive(synced.billing.status)) return "open";
    const intent = session.setup_intent;
    const card = intent && typeof intent !== "string" ? intent.payment_method : null;
    if (!card) throw new Error("it's complete, but has no card");

    const result = await putToUse(stripe, { customer, subscription, card: idOf(card) });
    await syncAfter(env, customer);
    return result;
  } catch (error) {
    console.error(`Card change ${sessionId} couldn't be finished:`, errorForLog(error));
    return "later";
  }
}

/** Whether they have entered a card on a later page. Then this one is from an old link, and its card mustn't come back. */
async function hasNewer(stripe: Stripe, customer: string, { created }: Stripe.Checkout.Session): Promise<boolean> {
  const { data } = await stripe.checkout.sessions.list({ customer, status: "complete", limit: 100 });
  return data.some((other) => other.created > created);
}

async function putToUse(
  stripe: Stripe, { customer, subscription, card }: { customer: string; subscription: string; card: string },
): Promise<CardChanged> {
  try {
    await stripe.subscriptions.update(subscription, { default_payment_method: card });
  } catch (error) {
    // Only Stripe's answer may have been lost.
    logFor(customer, `The card of subscription ${subscription} couldn't be changed`, error);
    const { status, default_payment_method: now } = await stripe.subscriptions.retrieve(subscription);
    if (!isLive(status)) return "open";
    if (!now || idOf(now) !== card) return "later";
  }
  try {
    await stripe.customers.update(customer, { invoice_settings: { default_payment_method: card } });
  } catch (error) {
    // The subscription's own card is the one that gets charged, so this doesn't undo the change.
    logFor(customer, "The customer's own card couldn't be changed", error);
  }

  const [{ status }, { data: bills }] = await Promise.all([
    // Asked again, because they may have cancelled in another tab, and then nothing may be charged.
    stripe.subscriptions.retrieve(subscription),
    stripe.invoices.list({ subscription, status: "open", limit: 100 }),
  ]);
  if (!isLive(status)) return "open";
  let paid = false;
  // Newest first, because that's the one that puts the subscription right.
  for (const bill of bills.filter(isDue)) {
    const result = await payBill(stripe, customer, bill, card);
    if (result !== "paid" && result !== "gone") return result;
    paid ||= result === "paid";
  }
  return paid ? "paid" : "done";
}

/** Pays a bill. "gone" means that it no longer needs paying. */
async function payBill(
  stripe: Stripe, customer: string, bill: Stripe.Invoice, card: string,
): Promise<"paid" | "gone" | "declined" | "later" | { approve: string }> {
  let refusal: ReturnType<typeof refusalOf> = null;
  try {
    // No idempotency key of our own: Stripe would repeat an earlier decline for it. A bill can only be paid once anyway.
    if ((await stripe.invoices.pay(bill.id, { payment_method: card })).status === "paid") return "paid";
  } catch (error) {
    logFor(customer, `Invoice ${bill.id} couldn't be paid with the new card`, error);
    refusal = refusalOf(error);
  }

  // Another tab may have paid it first, or only Stripe's answer was lost.
  const now = await stripe.invoices.retrieve(bill.id).catch((error) => {
    logFor(customer, `Invoice ${bill.id} couldn't be read again`, error);
    return null;
  });
  if (now?.status === "paid") return "paid";
  if (now && !isDue(now)) return "gone";
  if (refusal === "approve") {
    const url = (now ?? bill).hosted_invoice_url;
    if (isStripeLink(url)) return { approve: url };
    console.error(`Invoice ${bill.id} has no page at Stripe to approve it on`);
  }
  return refusal === "approve" || refusal === "declined" ? "declined" : "later";
}
