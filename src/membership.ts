import type Stripe from "stripe";
import type { User } from "./auth";
import { type Billing, getBilling, idOf, isDue, isLive, type LiveSubscription, ms, type Synced, syncCustomer } from "./billing";
import type { Env, PlanName } from "./config";
import { premiumState } from "./premium";
import { errorForLog, RETRIES, stripeFor } from "./stripe";

/** Someone's row, and their live subscriptions if Stripe has just been asked. `live` is null if it couldn't be. */
export type Latest = { billing: Billing | null; live: LiveSubscription[] | null };

/** Their row, brought up to date if Stripe can be asked and as it was saved if not. Null if they have no customer. */
export async function refreshBilling(env: Env, user: User): Promise<Latest> {
  const stored = await getBilling(env, user.id);
  if (!stored) return { billing: null, live: [] };
  try {
    const synced = await syncCustomer(env, stored.stripeCustomerId, RETRIES);
    return { billing: synced?.billing ?? stored, live: synced?.subscriptions ?? [] };
  } catch (error) {
    console.error(`Customer ${stored.stripeCustomerId} couldn't be synced:`, errorForLog(error));
    return { billing: stored, live: null };
  }
}

export const latestBilling = async (env: Env, user: User): Promise<Billing | null> => (await refreshBilling(env, user)).billing;

/** When cancelling ends a subscription, and why. `failed` is a payment that failed, and `due` is one not taken yet. */
export type Ending = { id: string; status: string; ends: "period" } | { id: string; status: string; ends: "today"; why: "failed" | "due" };

/**
 * What cancelling would end, starting with the subscription Llama goes by. All of them, so that nothing is charged
 * afterwards. Empty if nothing is left to cancel. Null if Stripe didn't say what is still to be paid.
 */
function endingsOf(live: LiveSubscription[], billing: Billing): (Ending & { scheduleId: string | null })[] | null {
  if (live.some((s) => s.billDue === null)) return null;
  const mainFirst = [...live].sort((a, b) => Number(b.id === billing.stripeSubscriptionId) - Number(a.id === billing.stripeSubscriptionId));
  return mainFirst.flatMap(({ id, status, scheduleId, ending, billDue }) => {
    const failed = status !== "active" && status !== "trialing";
    // Stripe still collects a bill it has already made from one that ends with its period. It makes one as soon as a
    // trial ends or a plan renews, and charges it about an hour later. Only ending the subscription stops that.
    if (failed || billDue) return { id, status, scheduleId, ends: "today", why: failed ? "failed" : "due" };
    return ending ? [] : { id, status, scheduleId, ends: "period" };
  });
}

/** The endings the confirmation page showed, as its form sends them back. Only ever compared with what applies by then. */
export const endingsShown = (endings: Ending[]): string => endings.map((e) => e.ends).join("-");

/** What the confirmation page needs, or why there is nothing for it to show. Changes nothing. */
export async function previewCancel(env: Env, user: User): Promise<{ billing: Billing; endings: Ending[] } | "nothing" | "failed"> {
  const { billing, live } = await refreshBilling(env, user);
  if (!billing) return "nothing";
  const endings = live && endingsOf(live, billing);
  // Without knowing what is still to be paid, the page couldn't say what cancelling does.
  if (!endings) return isLive(billing.status) ? "failed" : "nothing";
  return endings.length ? { billing, endings } : "nothing";
}

/**
 * - done: it's as they asked.
 * - nothing: it no longer applies, such as when the subscription has ended.
 * - failed: nothing has changed.
 * - unknown: something failed, and Stripe couldn't then be asked what they have.
 */
export type Changed = "done" | "nothing" | "failed" | "unknown";

/**
 * - different: what cancelling does isn't what they were shown, so they must be asked again.
 * - partly: some of their subscriptions are cancelled, but not all.
 * - switch-removed: it failed, but a waiting change of plan was called off.
 */
export type Cancelled = Changed | "different" | "partly" | "switch-removed";

export const logFor = (customer: string | undefined, what: string, error: unknown) =>
  console.error(`${what} for ${customer ? `customer ${customer}` : "someone"}:`, errorForLog(error));

/** What Stripe says they have now, to decide by. Never a stale row: "failed" if Stripe can't be asked. */
export async function syncBefore(env: Env, user: User): Promise<Synced | "nothing" | "failed"> {
  let customer: string | undefined;
  try {
    customer = (await getBilling(env, user.id))?.stripeCustomerId;
    return (customer && await syncCustomer(env, customer, RETRIES)) || "nothing";
  } catch (error) {
    logFor(customer, "Nothing was changed, because the sync before it failed", error);
    return "failed";
  }
}

/** Saves the result, so that the next page is right without waiting for the webhook. Null if Stripe can't be asked. */
export async function syncAfter(env: Env, customer: string): Promise<Synced | null> {
  try {
    return await syncCustomer(env, customer, RETRIES);
  } catch (error) {
    logFor(customer, "The sync after a change failed", error);
    return null;
  }
}

/**
 * Cancels all they have. Each subscription ends with the period they've paid for, or straight away if that period isn't
 * paid for. `shown` is what the confirmation page said would happen: if that's no longer so, nothing is changed.
 */
export async function cancelMembership(env: Env, user: User, shown: string): Promise<Cancelled> {
  const before = await syncBefore(env, user);
  if (typeof before === "string") return before;
  const customer = before.billing.stripeCustomerId;
  const endings = endingsOf(before.subscriptions, before.billing);
  if (!endings) {
    console.error(`Nothing was cancelled for customer ${customer}, because Stripe didn't say what is still to be paid`);
    return "failed";
  }
  if (!endings.length) return "nothing";
  if (shown !== endingsShown(endings)) return "different";

  const stripe = stripeFor(env, RETRIES);
  let failures = 0;
  for (const { id, ends, scheduleId } of endings) {
    try {
      // Stripe refuses to end one with the period while a schedule is attached.
      if (scheduleId) await release(stripe, id, scheduleId);
      if (ends === "today") await stripe.subscriptions.cancel(id);
      else await stripe.subscriptions.update(id, { cancel_at_period_end: true });
    } catch (error) {
      // Another click may have done it first, or only Stripe's answer was lost. The sync below tells.
      logFor(customer, `Subscription ${id} couldn't be cancelled`, error);
      failures++;
    }
  }

  const after = await syncAfter(env, customer);
  const left = after && endingsOf(after.subscriptions, after.billing);
  if (!after || !left) return failures ? "unknown" : "done";
  if (!left.length) return "done";
  // A new bill was made in between, so what was just done doesn't stop it.
  if (!failures) return "different";
  if (left.length < endings.length) return "partly";
  const released = endings.some(({ id, scheduleId }) =>
    scheduleId && after.subscriptions.some((s) => s.id === id && s.scheduleId === null));
  return released ? "switch-removed" : "failed";
}

/** Ends whatever someone has straight away, with no questions. Only for testing on your own computer. */
export async function endForTesting(env: Env, user: User): Promise<void> {
  const billing = await getBilling(env, user.id);
  if (!billing) return;
  const stripe = stripeFor(env);
  const { data } = await stripe.subscriptions.list({ customer: billing.stripeCustomerId, status: "all", limit: 100 });
  for (const { id, status, schedule } of data) {
    if (!isLive(status)) continue;
    if (schedule) await release(stripe, id, typeof schedule === "string" ? schedule : schedule.id);
    await stripe.subscriptions.cancel(id);
  }
  await syncCustomer(env, billing.stripeCustomerId);
}

/** Takes a schedule off its subscription. It's fine if something else has done so already. */
export async function release(stripe: Stripe, subscription: string, schedule: string): Promise<void> {
  try {
    await stripe.subscriptionSchedules.release(schedule);
  } catch (error) {
    if ((await stripe.subscriptions.retrieve(subscription)).schedule) throw error;
  }
}

/** Undoes a cancellation that hasn't taken effect yet, of the subscription Llama goes by. */
export async function keepMembership(env: Env, user: User): Promise<Changed> {
  const before = await syncBefore(env, user);
  if (typeof before === "string") return before;
  const { stripeCustomerId: customer, stripeSubscriptionId: id, status, cancelAt } = before.billing;
  if (!id || !isLive(status) || cancelAt === null) return "nothing";

  let worked = true;
  try {
    const stripe = stripeFor(env, RETRIES);
    // Stripe has two ways to say when one ends, and refuses to be sent both.
    const { cancel_at_period_end: withPeriod, cancel_at: at } = await stripe.subscriptions.retrieve(id);
    if (withPeriod) await stripe.subscriptions.update(id, { cancel_at_period_end: false });
    else if (at !== null) await stripe.subscriptions.update(id, { cancel_at: "" });
  } catch (error) {
    logFor(customer, `Subscription ${id} couldn't be kept`, error);
    worked = false;
  }
  const after = await syncAfter(env, customer);
  if (worked) return "done";
  if (!after) return "unknown";
  if (!isLive(after.billing.status)) return "nothing";
  return after.billing.cancelAt === null ? "done" : "failed";
}

/** Whether they are on this plan, or will be once a switch that is waiting happens. */
export const hasChosen = ({ status, plan, nextPlan }: Billing, to: PlanName): boolean => isLive(status) && (nextPlan ?? plan) === to;

/** How a change went, as the address of the Account page says it. */
const CHANGE_RESULTS = [
  "cancelled", "kept", "unchanged", "not-cancelled", "not-kept", "switch-removed", "partly-cancelled", "cancel-unknown", "keep-unknown",
  "switched-monthly", "switched-yearly", "switch-unknown-monthly", "switch-unknown-yearly", "not-switched", "declined", "approve",
  "kept-plan", "not-kept-plan", "keep-plan-unknown",
] as const;
export type ChangeResult = (typeof CHANGE_RESULTS)[number];
export const isChangeResult = (value: string | undefined): value is ChangeResult =>
  (CHANGE_RESULTS as readonly (string | undefined)[]).includes(value);

/** What the page can say about it. "still-on" is a cancellation that turned out not to have worked. */
export type Said = ChangeResult | "still-on";

/**
 * What the Account page should say about a change, if anything, and whether the row can be shown beside it. The address
 * may be old, so what Stripe has just said always wins. If Stripe couldn't be asked, the row may be from before the
 * change, and then it's hidden rather than saying the opposite.
 */
export function sayChange(result: ChangeResult, { billing, live }: Latest): { say: Said | null; showRow: boolean } {
  const { kind } = premiumState(billing);
  const rowCancelled = kind === "ending" || billing?.status === "canceled";
  const rowKept = kind !== "offer" && billing?.cancelAt === null;
  // The plan that a switch was to.
  const to = result.startsWith("switch") ? (["monthly", "yearly"] as const).find((plan) => result.endsWith(`-${plan}`)) : undefined;
  const rowSwitched = to !== undefined && rowKept && hasChosen(billing!, to);

  if (!live) {
    const unsure = result.includes("unknown") || (to && !rowSwitched) || (result === "cancelled" && !rowCancelled)
      || (result === "kept" && !rowKept) || ((result === "switch-removed" || result === "kept-plan") && kind === "switching");
    return { say: result, showRow: !unsure };
  }

  const say = (): Said | null => {
    if (result === "unchanged") return result;
    if (result === "kept") return rowKept ? "kept" : null;
    if (to) {
      if (rowSwitched) return `switched-${to}`;
      if (kind === "offer" || result.startsWith("switched")) return null;
      // Only a switch to yearly can be paid for, and that may still be on its way.
      return to === "yearly" ? result : "not-switched";
    }
    if (result === "not-switched") return result;
    // No longer worth saying once they have switched after all.
    if (result === "declined" || result === "approve") return kind !== "offer" && billing?.plan === "monthly" ? result : null;
    if (result === "kept-plan" || result === "not-kept-plan" || result === "keep-plan-unknown") {
      if (kind === "offer" || kind === "ending") return null;
      if (kind !== "switching") return "kept-plan";
      return result === "kept-plan" ? null : "not-kept-plan";
    }
    if (result === "not-kept" || result === "keep-unknown") return rowKept ? "kept" : kind === "offer" ? null : "not-kept";
    // The rest are about cancelling. The row is about one subscription, and there may be another.
    const left = billing && endingsOf(live, billing);
    if (billing && !left) return "cancel-unknown";
    if (rowCancelled) return left?.length ? "partly-cancelled" : "cancelled";
    if (result === "cancelled") return null;
    if (result === "cancel-unknown") return "still-on";
    return result === "switch-removed" && kind === "switching" ? null : result;
  };
  return { say: say(), showRow: true };
}

/** How long the Account page waits for the card and receipts, in milliseconds. */
const PATIENCE = 5_000;
const MOST_RECEIPTS = 12;

/** `card` is a name such as "Visa ending 4242", or null if there is none to show. */
export type MembershipDetails = {
  card: string | null; receipts: { date: number; amount: number; currency: string; url: string }[];
  /** Whether a payment for their subscription hasn't gone through yet. */
  billDue: boolean;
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
    stripe.invoices.list({ customer, limit: 100 }),
  ]);
  const billDue = invoices.some((invoice) => {
    const whose = invoice.parent?.subscription_details?.subscription;
    return isDue(invoice) && whose && idOf(whose) === subscription;
  });
  const receipts = invoices.filter((invoice) => invoice.status === "paid" && invoice.amount_paid > 0).flatMap((invoice) => {
    if (!isStripeLink(invoice.invoice_pdf)) {
      console.error(`Invoice ${invoice.id} has no PDF at Stripe to link to`);
      return [];
    }
    return {
      date: ms(invoice.status_transitions.paid_at ?? invoice.created),
      amount: invoice.amount_paid, currency: invoice.currency, url: invoice.invoice_pdf,
    };
  });
  return { card, billDue, receipts: receipts.sort((a, b) => b.date - a.date).slice(0, MOST_RECEIPTS) };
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
