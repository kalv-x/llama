import type Stripe from "stripe";
import type { User } from "./auth";
import {
  type Bill, billOf, type Billing, getBilling, idOf, inSeconds, isDue, isLive, type LiveSubscription, ms, type Synced, syncCustomer,
} from "./billing";
import { type Currency, type Env, HOUR, LOOKUP_KEYS, MINUTE, type PlanName } from "./config";
import { countryOf } from "./countries";
import { premiumState } from "./premium";
import { errorForLog, findPrice, RETRIES, stripeFor } from "./stripe";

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

const logFor = (customer: string | undefined, what: string, error: unknown) =>
  console.error(`${what} for ${customer ? `customer ${customer}` : "someone"}:`, errorForLog(error));

/** What Stripe says they have now, to decide by. Never a stale row: "failed" if Stripe can't be asked. */
async function syncBefore(env: Env, user: User): Promise<Synced | "nothing" | "failed"> {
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
async function syncAfter(env: Env, customer: string): Promise<Synced | null> {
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

/** Takes a schedule off its subscription. It's fine if something else has done so already. */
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

async function release(stripe: Stripe, subscription: string, schedule: string): Promise<void> {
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

/**
 * What switching would do, worked out for one moment. Times are in milliseconds and amounts in cents.
 * - now: they pay today, and a new year starts.
 * - trial: the plan changes now, and nothing is charged until the trial ends.
 * - period_end: they stay as they are until the year they've paid for ends.
 */
export type SwitchQuote = {
  to: PlanName; when: "now" | "trial" | "period_end";
  /** What the new plan costs each time. */
  amount: number; currency: Currency;
  /** What is charged today, and the credit for time not used that has been taken off. */
  dueNow: number; credit: number;
  /** The moment it was worked out for. */
  at: number;
  /** When they first pay for the new plan. */
  startsAt: number;
};

/**
 * - nothing: there's no switch to make, such as to the plan they have, or while cancelling.
 * - due: a payment hasn't gone through yet.
 * - several: they have more than one subscription.
 * - failed: it couldn't be worked out.
 */
export type NoSwitch = "nothing" | "due" | "several" | "failed";

type Ready = { quote: SwitchQuote; priceId: string; main: LiveSubscription };

/** What the confirmation page needs, or why there is no switch. Changes nothing. */
export async function quoteSwitch(env: Env, user: User, to: PlanName): Promise<{ billing: Billing; quote: SwitchQuote } | NoSwitch> {
  const synced = await syncBefore(env, user);
  if (typeof synced === "string") return synced;
  const ready = await workOut(stripeFor(env, RETRIES), synced, to);
  return typeof ready === "string" ? ready : { billing: synced.billing, quote: ready.quote };
}

/** Works out a switch from what Stripe has just said, for now or for the moment that a page showed. */
async function workOut(stripe: Stripe, { billing, subscriptions }: Synced, to: PlanName, shownAt?: number): Promise<Ready | NoSwitch> {
  const { stripeCustomerId: customer, status, plan, currency, currentPeriodEnd: periodEnd } = billing;
  const { kind } = premiumState(billing);
  if (kind === "offer" || kind === "ending" || kind === "switching" || !plan || plan === to) return "nothing";
  const refuse = (why: string) => {
    console.error(`Switch refused for customer ${customer}: ${why}`);
    return "failed" as const;
  };
  if (subscriptions.length > 1) {
    refuse(`they have ${subscriptions.length} live subscriptions`);
    return "several";
  }
  if (kind === "failed") return "due";
  const main = subscriptions.find((s) => s.id === billing.stripeSubscriptionId), country = countryOf(currency);
  if (!main || periodEnd === null || !country) return refuse("their subscription isn't one that Llama can switch");
  // About to be charged for. If a trial ended on the way to Stripe, a change that should be free would be charged.
  if (periodEnd - Date.now() < MINUTE) return "due";

  try {
    if (await hasBillDue(stripe, main.id)) return "due";
    const price = await findPrice(stripe, to, country.currency);
    if (price?.amount !== country[to]) {
      return refuse(price ? `${price.id} is ${price.amount} ${currency} in Stripe, but the site shows ${country[to]}`
        : `Stripe has no price ${LOOKUP_KEYS[to]} in ${currency} that can be sold`);
    }
    // Whole seconds, as Stripe counts. Its clock can be ahead for someone who has only just subscribed.
    const at = shownAt ?? Math.max(Math.floor(Date.now() / 1000) * 1000, main.periodStart);
    const quote = { to, amount: price.amount, currency: country.currency, at };
    if (status === "trialing" || to === "monthly") {
      const when = status === "trialing" ? "trial" : "period_end";
      return { main, priceId: price.id, quote: { ...quote, when, dueNow: 0, credit: 0, startsAt: periodEnd } };
    }

    const { amount_due: due, lines } = await stripe.invoices.createPreview({
      subscription: main.id, subscription_details: paidSwitch(main.itemId, price.id, at),
    });
    const credit = lines.data.reduce((sum, { amount }) => sum - Math.min(amount, 0), 0), dueNow = Math.max(due, 0);
    const most = Math.max(price.amount - credit, 0);
    // Such as money they owe from before. The page couldn't say what it's for.
    if (dueNow > most) return refuse(`Stripe would charge ${dueNow} ${currency} instead of ${most}`);
    return { main, priceId: price.id, quote: { ...quote, when: "now", dueNow, credit, startsAt: at } };
  } catch (error) {
    logFor(customer, `A switch to ${to} couldn't be worked out`, error);
    return "failed";
  }
}

/** Whether anything is still to be paid for a subscription, however old the bill is. */
async function hasBillDue(stripe: Stripe, subscription: string): Promise<boolean> {
  const lists = await Promise.all((["draft", "open"] as const).map(
    (status) => stripe.invoices.list({ subscription, status, limit: 100 })));
  return lists.some(({ data }) => data.some(isDue));
}

/** Starts a year now, less credit for the rest of the month as it was at `at`. The same for the preview and the change. */
const paidSwitch = (itemId: string, priceId: string, at: number) => ({
  items: [{ id: itemId, price: priceId }], proration_behavior: "always_invoice" as const,
  billing_cycle_anchor: { type: "now" as const }, proration_date: inSeconds(at),
});

/**
 * - changed: what they were shown is out of date, so they must be asked again.
 * - declined: their card couldn't be charged, so nothing has changed.
 * - approve: their bank wants them to approve the payment. Stripe refuses instead of leaving it half done.
 */
export type Switched = Changed | Exclude<NoSwitch, Changed> | "changed" | "declined" | "approve";

/** How far ahead of this clock the one that made the page may have been. */
const CLOCK_DIFFERENCE = 10_000;

/**
 * Switches plan as the confirmation page said it would. `shown` is only compared with what applies by then, worked out
 * for the same moment: if anything differs, nothing is changed.
 */
export async function switchPlan(
  env: Env, user: User, shown: { to: PlanName; at: number; dueNow: number; amount: number },
): Promise<Switched> {
  const { to, at } = shown, age = Date.now() - at;
  // Written so that it also catches a time that isn't a number.
  if (!(age <= HOUR && age >= -CLOCK_DIFFERENCE && at % 1000 === 0)) return "changed";
  const before = await syncBefore(env, user);
  if (typeof before === "string") return before;
  // A new period has started since, so the dates have changed even if the amounts haven't.
  if (before.subscriptions.some((s) => s.id === before.billing.stripeSubscriptionId && at < s.periodStart)) return "changed";
  const stripe = stripeFor(env, RETRIES), customer = before.billing.stripeCustomerId;
  const ready = await workOut(stripe, before, to, at);
  if (typeof ready === "string") return ready;
  const { quote, priceId, main } = ready;
  if (quote.dueNow !== shown.dueNow || quote.amount !== shown.amount) return "changed";

  // Two clicks on one page send the same key, so Stripe does it once and gives both the same answer.
  const idempotencyKey = `llama-switch-${main.id}-${to}-${at}`;
  let bill: Bill | null = null, failure: { error: unknown } | null = null;
  try {
    if (quote.when === "period_end") {
      await scheduleSwitch(stripe, { main, priceId, quote, customer, idempotencyKey });
    } else {
      // One can still be attached in the month after an earlier switch, and Stripe refuses some changes until it's gone.
      if (main.scheduleId) await release(stripe, main.id, main.scheduleId);
      const paid = quote.when === "now";
      const { latest_invoice } = await stripe.subscriptions.update(main.id, paid
        ? { ...paidSwitch(main.itemId, priceId, at), payment_behavior: "error_if_incomplete", expand: ["latest_invoice"] }
        : { items: [{ id: main.itemId, price: priceId }], proration_behavior: "none" }, { idempotencyKey });
      if (paid) bill = billOf(latest_invoice);
    }
  } catch (error) {
    logFor(customer, `Subscription ${main.id} couldn't be switched to ${to}`, error);
    failure = { error };
  }

  const after = await syncAfter(env, customer);
  // After an error, another click may have done it first, or only Stripe's answer was lost.
  if (!failure || (after && hasChosen(after.billing, to))) {
    if (quote.when === "now") {
      bill ??= after?.subscriptions.find((s) => s.id === main.id)?.latestBill ?? null;
      checkBill(bill, quote, `subscription ${main.id} of customer ${customer}`);
    }
    return "done";
  }
  if (quote.when !== "now") return after ? "failed" : "unknown";
  const refusal = refusalOf(failure.error);
  // Only a clear answer from Stripe means that nothing was charged.
  return refusal === "refused" ? (after ? "failed" : "unknown") : refusal ?? "unknown";
}

/** Whether they are on this plan, or will be once a switch that is waiting happens. */
const hasChosen = ({ status, plan, nextPlan }: Billing, to: PlanName): boolean => isLive(status) && (nextPlan ?? plan) === to;

/** What Stripe's refusal of a paid switch means. Null if it may still go through, or already has. */
function refusalOf(error: unknown): "declined" | "approve" | "refused" | null {
  const { statusCode, code, decline_code: reason, param } = error as Partial<Stripe.errors.StripeError>;
  if (/requires_action|action_required|authentication_required/.test(`${code} ${reason}`)) return "approve";
  // Everything the request names was found just before, so what is missing is a card.
  if (statusCode === 402 || (code === "resource_missing" && !param)) return "declined";
  // 409 is for a second click while the first is still being answered.
  return statusCode && statusCode >= 400 && statusCode < 500 && statusCode !== 409 ? "refused" : null;
}

/** Tells the owner if someone was charged anything but what they were shown. It isn't undone. */
function checkBill(bill: Bill | null, { dueNow, currency }: SwitchQuote, whose: string): void {
  if (!bill) console.error(`The bill for switching ${whose} couldn't be read. They were shown ${dueNow} ${currency}`);
  else if (bill.amountDue !== dueNow) {
    console.error(`Invoice ${bill.id} for switching ${whose} is ${bill.amountDue} ${currency}, but they were shown ${dueNow}`);
  }
}

/** Has the new plan start when the period they've paid for ends. */
async function scheduleSwitch(
  stripe: Stripe,
  { main, priceId, quote, customer, idempotencyKey }: Ready & { customer: string; idempotencyKey: string },
): Promise<void> {
  // One without a change waiting is left from a try that failed halfway, or was made by another click just now.
  const schedule = await (main.scheduleId ? stripe.subscriptionSchedules.retrieve(main.scheduleId)
    : stripe.subscriptionSchedules.create({ from_subscription: main.id }, { idempotencyKey }));
  try {
    const now = schedule.phases.find((phase) => phase.start_date === schedule.current_phase?.start_date);
    if (!now || ms(now.end_date) !== quote.startsAt) throw new Error(`Schedule ${schedule.id} doesn't end with the period`);
    const { currency } = now;
    await stripe.subscriptionSchedules.update(schedule.id, {
      end_behavior: "release",
      phases: [
        { items: [{ price: idOf(now.items[0].price) }], currency, start_date: now.start_date, end_date: now.end_date },
        { items: [{ price: priceId }], currency, duration: { interval: "month", interval_count: 1 } },
      ],
    }, { idempotencyKey: `${idempotencyKey}-phases` });
  } catch (error) {
    // Nobody is left half switched. If another click is still being answered, it does this itself.
    if ((error as Partial<Stripe.errors.StripeError>).statusCode !== 409) {
      await release(stripe, main.id, schedule.id).catch((e) => logFor(customer, `Schedule ${schedule.id} couldn't be released`, e));
    }
    throw error;
  }
}

/** Calls off a switch that is waiting, so that they stay on the plan they have. */
export async function keepPlan(env: Env, user: User): Promise<Changed> {
  const before = await syncBefore(env, user);
  if (typeof before === "string") return before;
  const { billing, subscriptions } = before, { stripeCustomerId: customer, stripeSubscriptionId: id } = billing;
  const schedule = subscriptions.find((s) => s.id === id)?.scheduleId;
  if (!id || !schedule || (billing.nextPlan === null && billing.nextChangeAt === null)) return "nothing";

  let worked = true;
  try {
    await release(stripeFor(env, RETRIES), id, schedule);
  } catch (error) {
    logFor(customer, `Schedule ${schedule} couldn't be released`, error);
    worked = false;
  }
  const after = await syncAfter(env, customer);
  if (worked) return "done";
  if (!after) return "unknown";
  return after.subscriptions.some((s) => s.scheduleId === schedule) ? "failed" : "done";
}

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
