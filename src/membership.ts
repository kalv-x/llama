import type Stripe from "stripe";
import type { User } from "./auth";
import { type Billing, getBilling, idOf, isLive, ms, syncCustomer } from "./billing";
import type { Env } from "./config";
import { premiumState } from "./premium";
import { errorForLog, RETRIES, stripeFor } from "./stripe";

/** Someone's row, and whether Stripe has just been asked about it. */
export type Latest = { billing: Billing | null; fresh: boolean };

/** Their row, brought up to date if Stripe can be asked and as it was saved if not. Null if they have no customer. */
export async function refreshBilling(env: Env, user: User): Promise<Latest> {
  const stored = await getBilling(env, user.id);
  if (!stored) return { billing: null, fresh: true };
  try {
    return { billing: (await syncCustomer(env, stored.stripeCustomerId, RETRIES))?.billing ?? stored, fresh: true };
  } catch (error) {
    console.error(`Customer ${stored.stripeCustomerId} couldn't be synced:`, errorForLog(error));
    return { billing: stored, fresh: false };
  }
}

export const latestBilling = async (env: Env, user: User): Promise<Billing | null> => (await refreshBilling(env, user)).billing;

/**
 * - done: it's as they asked.
 * - nothing: it no longer applies, such as when the subscription has ended.
 * - failed: it isn't as they asked, as far as we can tell.
 */
export type Changed = "done" | "nothing" | "failed";

/** Whether nothing is left to cancel. One set to end still can be if a payment has failed, to stop the card being tried. */
export const isCancelled = (billing: Billing | null): boolean => ["offer", "ending"].includes(premiumState(billing).kind);

/**
 * Asks Stripe to change the subscription they have now. Whether to is decided from what Stripe has just said, never from
 * a stale row, and it's saved again afterwards so that the next page is right without waiting for the webhook.
 */
async function change(
  env: Env, user: User, isDone: (billing: Billing) => boolean,
  act: (stripe: Stripe, subscription: string, billing: Billing) => Promise<void>,
): Promise<Changed> {
  let customer: string | undefined;
  const log = (what: string, error: unknown) =>
    console.error(`${what} for ${customer ? `customer ${customer}` : "someone"}:`, errorForLog(error));

  let before: Billing | undefined;
  try {
    customer = (await getBilling(env, user.id))?.stripeCustomerId;
    if (!customer) return "nothing";
    before = (await syncCustomer(env, customer, RETRIES))?.billing;
  } catch (error) {
    log("Nothing was changed, because the sync before it failed", error);
    return "failed";
  }
  if (!before?.stripeSubscriptionId || !isLive(before.status) || isDone(before)) return "nothing";

  let worked = true;
  try {
    await act(stripeFor(env, RETRIES), before.stripeSubscriptionId, before);
  } catch (error) {
    // Another click may have done it first, or only Stripe's answer was lost. The sync below tells.
    log(`Subscription ${before.stripeSubscriptionId} couldn't be changed`, error);
    worked = false;
  }
  try {
    const after = (await syncCustomer(env, before.stripeCustomerId, RETRIES))?.billing;
    if (worked) return "done";
    if (after && isDone(after)) return "done";
    return after && !isLive(after.status) ? "nothing" : "failed";
  } catch (error) {
    // The webhook saves it once Stripe can be reached.
    log(`The sync after ${worked ? "a change that worked" : "a change that failed"} failed`, error);
    return worked ? "done" : "failed";
  }
}

/**
 * Ends Premium with the period they've paid for, or straight away if a payment has failed, because Stripe only stops
 * trying the card once the subscription has ended. `switch-removed` means that it failed after a waiting change of plan
 * was called off, so something did change.
 */
export async function cancelMembership(env: Env, user: User): Promise<Changed | "switch-removed"> {
  let released = false;
  const result = await change(env, user, isCancelled, async (stripe, id, billing) => {
    // Stripe refuses to end one with the period while a schedule is attached.
    const { schedule } = await stripe.subscriptions.retrieve(id);
    if (schedule) {
      await release(stripe, id, idOf(schedule));
      released = true;
    }
    if (premiumState(billing).kind === "failed") await stripe.subscriptions.cancel(id);
    else await stripe.subscriptions.update(id, { cancel_at_period_end: true });
  });
  return result === "failed" && released ? "switch-removed" : result;
}

/** Takes a schedule off its subscription. It's fine if something else has done so already. */
async function release(stripe: Stripe, subscription: string, schedule: string): Promise<void> {
  try {
    await stripe.subscriptionSchedules.release(schedule);
  } catch (error) {
    if ((await stripe.subscriptions.retrieve(subscription)).schedule) throw error;
  }
}

/** Undoes a cancellation that hasn't taken effect yet. */
export const keepMembership = (env: Env, user: User): Promise<Changed> =>
  change(env, user, (billing) => isLive(billing.status) && billing.cancelAt === null, async (stripe, id) => {
    // Stripe has two ways to say when one ends, and refuses to be sent both.
    const { cancel_at_period_end: withPeriod, cancel_at: at } = await stripe.subscriptions.retrieve(id);
    if (withPeriod) await stripe.subscriptions.update(id, { cancel_at_period_end: false });
    else if (at !== null) await stripe.subscriptions.update(id, { cancel_at: "" });
  });

/** How a change went, as the address of the Account page says it. */
export const CHANGE_RESULTS = ["cancelled", "kept", "unchanged", "not-cancelled", "not-kept", "switch-removed"] as const;
export type ChangeResult = (typeof CHANGE_RESULTS)[number];
export const isChangeResult = (value: string | undefined): value is ChangeResult =>
  (CHANGE_RESULTS as readonly (string | undefined)[]).includes(value);

/**
 * What the Account page should say about a change, if anything, and whether the row can be shown beside it. The address
 * may be old, so what Stripe has just said always wins. If Stripe couldn't be asked, the row may be from before the
 * change, and then it's hidden rather than saying the opposite.
 */
export function sayChange(result: ChangeResult, { billing, fresh }: Latest): { say: ChangeResult | null; showRow: boolean } {
  const { kind } = premiumState(billing);
  const cancelled = kind === "ending" || billing?.status === "canceled";
  const kept = kind !== "offer" && billing?.cancelAt === null;
  const agrees = result === "cancelled" ? cancelled : result === "kept" ? kept
    : result === "switch-removed" ? kind !== "switching" : true;
  if (!fresh) return { say: result, showRow: agrees };

  // It went through after all.
  if (cancelled && (result === "not-cancelled" || result === "switch-removed")) return { say: "cancelled", showRow: true };
  if (kept && result === "not-kept") return { say: "kept", showRow: true };
  return { say: agrees ? result : null, showRow: true };
}

/** How long the Account page waits for the card and receipts, in milliseconds. */
const PATIENCE = 5_000;
const MOST_RECEIPTS = 12;

/** `card` is a name such as "Visa ending 4242", or null if there is none to show. */
export type MembershipDetails = {
  card: string | null; receipts: { date: number; amount: number; currency: string; url: string }[];
};

/** The card they pay with and their latest payments, as Stripe has them now. Null if Stripe can't say, or is too slow. */
export async function membershipDetails(env: Env, billing: Billing): Promise<MembershipDetails | null> {
  let timer: ReturnType<typeof setTimeout>;
  const tooLong = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Stripe took over ${PATIENCE / 1000} seconds`)), PATIENCE);
  });
  try {
    return await Promise.race([readDetails(stripeFor(env, RETRIES), billing), tooLong]);
  } catch (error) {
    console.error(`The card and receipts of customer ${billing.stripeCustomerId} couldn't be read:`, errorForLog(error));
    return null;
  } finally {
    clearTimeout(timer!);
  }
}

async function readDetails(
  stripe: Stripe, { stripeCustomerId: customer, stripeSubscriptionId: subscription, status }: Billing,
): Promise<MembershipDetails> {
  const [card, { data: invoices }] = await Promise.all([
    // Without a subscription, no card is going to be charged.
    subscription && isLive(status) ? readCard(stripe, subscription) : null,
    // By customer, so that people who have left keep theirs. More than are shown, because free ones are left out.
    stripe.invoices.list({ customer, status: "paid", limit: 100 }),
  ]);
  const receipts = invoices.filter((invoice) => invoice.amount_paid > 0).flatMap((invoice) => {
    if (!isStripeLink(invoice.invoice_pdf)) {
      console.error(`Invoice ${invoice.id} has no PDF at Stripe to link to`);
      return [];
    }
    return {
      date: ms(invoice.status_transitions.paid_at ?? invoice.created),
      amount: invoice.amount_paid, currency: invoice.currency, url: invoice.invoice_pdf,
    };
  });
  return { card, receipts: receipts.sort((a, b) => b.date - a.date).slice(0, MOST_RECEIPTS) };
}

function isStripeLink(link: string | null | undefined): link is string {
  if (!link || !URL.canParse(link)) return false;
  const { protocol, hostname } = new URL(link);
  return protocol === "https:" && (hostname === "stripe.com" || hostname.endsWith(".stripe.com"));
}

const BRANDS: Record<string, string> = {
  amex: "American Express", cartes_bancaires: "Cartes Bancaires", diners: "Diners Club", discover: "Discover",
  eftpos_au: "eftpos", jcb: "JCB", mastercard: "Mastercard", unionpay: "UnionPay", visa: "Visa",
};

/** The name of what a subscription is paid with: its own card, else the customer's. */
async function readCard(stripe: Stripe, id: string): Promise<string | null> {
  const { default_payment_method: own, customer } = await stripe.subscriptions.retrieve(id, {
    expand: ["default_payment_method", "customer.invoice_settings.default_payment_method"],
  });
  const theirs = typeof customer === "string" || customer.deleted ? null : customer.invoice_settings.default_payment_method;
  const method = own ?? theirs;
  // Both were asked for in full, so an ID alone would mean that something is wrong.
  if (!method || typeof method === "string") return null;
  if (method.type === "link" || method.card?.brand === "link") return "Link";
  return method.card ? `${BRANDS[method.card.brand] ?? "Card"} ending ${method.card.last4}` : null;
}
