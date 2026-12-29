import type Stripe from "stripe";
import type { User } from "./auth";
import { getBilling, idOf, isDue, isLive, syncCustomer } from "./billing";
import { expireAll, findSession, isTheirs, openSessions, SESSION_ID } from "./checkout";
import type { Env } from "./config";
import { billsShown, isStripeLink, logFor, syncAfter } from "./membership";
import { askTogether, errorForLog, RETRIES, stripeFor } from "./stripe";
import { refusalOf } from "./switching";

/**
 * - changed: they owe something else than the page showed, so they must be asked again.
 * - failed: anything else.
 */
type Started = { url: string } | { clientSecret: string } | { problem: "changed" | "failed" };

/**
 * Makes a page that collects a card and charges nothing. Gives its secret, to open it in the pop-up, or its address at
 * Stripe. Nothing changes until they come back from it. `owed` is what the page said the card would pay, as billsShown
 * writes it. Those bills are kept with the session, because they're all that may be paid when it's finished. `later` is
 * given what can be done after they've been answered.
 */
export async function startCardChange(
  env: Env, user: User, o: { origin: string; inPage: boolean; owed: string; later: (work: Promise<void>) => void },
): Promise<Started> {
  // Stripe fills in the braces, so they must stay as they are.
  const done = `${o.origin}/account/card/done?session_id={CHECKOUT_SESSION_ID}`;
  let customer: string | undefined;
  try {
    const stored = await getBilling(env, user.id);
    if (!stored) return { problem: "failed" };
    customer = stored.stripeCustomerId;
    const stripe = stripeFor(env, RETRIES);
    // A page that couldn't tell what they owe said that nothing would be charged, so then no bill goes with it.
    const unread = o.owed === billsShown(null);
    const billsOf = async (subscription: string | null) => (unread || !subscription ? [] : openBills(stripe, subscription));
    const [syncing, listing] = await askTogether(syncCustomer(env, customer, RETRIES), billsOf(stored.stripeSubscriptionId));
    const synced = await syncing;
    // Without a membership, there's nothing for a card to pay for.
    if (!synced || !isLive(synced.billing.status)) return { problem: "failed" };
    const { stripeSubscriptionId: subscription, currency } = synced.billing;
    // Stripe may have just named another subscription than the one that was saved.
    const open = await (subscription === stored.stripeSubscriptionId ? listing : billsOf(subscription));
    const bills = open.map((b) => ({ id: b.id, amount: b.amount_due }));
    if (!unread && o.owed !== billsShown(bills)) return { problem: "changed" };

    const session = await stripe.checkout.sessions.create({
      mode: "setup", customer, client_reference_id: user.id, currency: currency ?? undefined,
      ...(bills.length > 0 && { metadata: Object.fromEntries(bills.map((b) => [b.id, b.amount])) }),
      // The same choices as when they subscribed.
      billing_address_collection: "auto", customer_update: { address: "auto", name: "auto" },
      allowed_payment_method_types: ["card", "link"],
      ...(o.inPage ? { ui_mode: "elements", return_url: done }
        : { ui_mode: "hosted_page", success_url: done, cancel_url: `${o.origin}/account` }),
    });
    // This page works whether or not that does, so nobody waits for it.
    o.later(closeOlder(stripe, customer, session));
    const { url, client_secret: clientSecret } = session;
    if (o.inPage && clientSecret) return { clientSecret };
    if (!o.inPage && url) return { url };
    console.error(`Checkout ${session.id} for customer ${customer} has no page to send them to`);
  } catch (error) {
    logFor(customer, "The card form couldn't be opened", error);
  }
  return { problem: "failed" };
}

/** What can be paid now for a subscription, newest first. */
async function openBills(stripe: Stripe, subscription: string): Promise<Stripe.Invoice[]> {
  return (await stripe.invoices.list({ subscription, status: "open", limit: 100 })).data.filter(isDue);
}

/**
 * Stops a card from being entered on a page opened earlier, where it would be ignored if this one is finished first.
 * If that fails, this page still works, so it's only logged.
 */
async function closeOlder(stripe: Stripe, customer: string, { id, created }: Stripe.Checkout.Session): Promise<void> {
  try {
    // Of two made in the same second, both clicks must agree on which is older.
    await expireAll(stripe, (await openSessions(stripe, customer)).filter(
      (s) => s.mode === "setup" && (s.created < created || (s.created === created && s.id < id))));
  } catch (error) {
    logFor(customer, "Earlier card forms couldn't be closed", error);
  }
}

/**
 * - done: the card is in use, and nothing was charged. Something may be owed that the page didn't show.
 * - paid: the card is in use, and all that is owed has been paid with it.
 * - partly: the card is in use and has paid something, but not all that is owed.
 * - declined: the card is in use, but couldn't be charged for what is owed.
 * - approve: the same, but their bank wants them to approve the payment, at this address at Stripe.
 * - replaced: they've entered a newer card since, so nothing was done.
 * - open: there was nothing to do. No card was entered, or the membership has ended.
 * - unknown: it isn't a card page of theirs.
 * - later: something failed, so we can't tell how far it got.
 */
type CardChanged = "done" | "paid" | "partly" | "declined" | "replaced" | "open" | "unknown" | "later" | { approve: string };

/** Puts the card that someone has just entered to use, and pays the bills they were shown with it. Safe to run again. */
export async function finishCardChange(env: Env, user: User, sessionId: string): Promise<CardChanged> {
  if (!SESSION_ID.test(sessionId)) return "unknown";
  try {
    const stripe = stripeFor(env, RETRIES);
    const session = await findSession(stripe, sessionId, ["setup_intent"]);
    const stored = await getBilling(env, user.id);
    if (!session || !stored || !isTheirs(session, user, stored) || session.mode !== "setup") return "unknown";
    if (session.status !== "complete") return "open";
    const customer = stored.stripeCustomerId;
    if (await hasNewer(stripe, customer, session)) return "replaced";

    const synced = await syncCustomer(env, customer, RETRIES);
    const subscription = synced?.billing.stripeSubscriptionId;
    if (!subscription || !isLive(synced.billing.status)) return "open";
    const intent = session.setup_intent;
    const card = intent && typeof intent !== "string" ? intent.payment_method : null;
    if (!card) throw new Error("it's complete, but has no card");

    const result = await putToUse(stripe, { customer, subscription, card: idOf(card), shown: session.metadata ?? {} });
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
  stripe: Stripe,
  { customer, subscription, card, shown }: {
    customer: string; subscription: string; card: string; /** The amounts of the bills they were shown, by ID. */ shown: Stripe.Metadata;
  },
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
  if (Object.keys(shown).length === 0) return "done";

  const [{ status }, bills] = await Promise.all([
    // Asked again, because they may have cancelled in another tab, and then nothing may be charged.
    stripe.subscriptions.retrieve(subscription), openBills(stripe, subscription),
  ]);
  if (!isLive(status)) return "open";
  // Nothing that they weren't shown, and nothing that now costs more. Written so that no amount at all also fails.
  const agreed = bills.filter((bill) => bill.amount_due <= Number(shown[bill.id] ?? NaN));
  let paid = false, stopped: CardChanged | null = null;
  // Newest first, because that's the one that puts the subscription right.
  for (const bill of agreed) {
    const result = await payBill(stripe, customer, bill, card);
    if (result === "paid") paid = true;
    else if (result !== "gone") {
      stopped = result;
      break;
    }
  }
  if (paid) return stopped || agreed.length < bills.length ? "partly" : "paid";
  return stopped ?? "done";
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
