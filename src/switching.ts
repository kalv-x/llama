import type Stripe from "stripe";
import type { User } from "./auth";
import { type Bill, billOf, type Billing, idOf, isEnding, laterChange, type LiveSubscription, ms, type Synced } from "./billing";
import { type Currency, type Env, HOUR, LOOKUP_KEYS, MINUTE, type PlanName } from "./config";
import { countryOf } from "./countries";
import { cardInUse, type Changed, logFor, readOwing, release, syncAfter, syncBefore } from "./membership";
import { premiumState } from "./premium";
import type { SavedCard } from "./saved-cards";
import { findPrice, isUnclear, RETRIES, stripeFor } from "./stripe";

/**
 * What switching would do if it were done now. Times are in milliseconds and amounts in cents.
 * - now: they pay today, and a new year starts.
 * - trial: the plan changes now, and nothing is charged until the trial ends.
 * - period_end: they stay as they are until the year they've paid for ends.
 */
export type SwitchQuote = {
  to: PlanName; when: "now" | "trial" | "period_end";
  /** What the new plan costs each time. */
  amount: number; currency: Currency;
  /** What is charged today. It's the amount, less both kinds of credit, plus what is left of them. */
  dueNow: number;
  /** Credit for time not used, and what they already have on their account. */
  credit: number; accountCredit: number;
  /** Credit they'd still have after that, which comes off the next charge. */
  creditLeft: number;
  /** When it was worked out. */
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

type Ready = {
  quote: SwitchQuote; priceId: string; main: LiveSubscription;
  /** What would be charged today. Null if there's no card, and undefined if there's nothing to pay or it can't be told. */
  card?: SavedCard | null;
};

/** What the confirmation page needs, or why there is no switch. Changes nothing. */
export async function quoteSwitch(env: Env, user: User, to: PlanName): Promise<{ billing: Billing } & Pick<Ready, "quote" | "card"> | NoSwitch> {
  const synced = await syncBefore(env, user);
  if (typeof synced === "string") return synced;
  const ready = await workOut(stripeFor(env, RETRIES), synced, to);
  return typeof ready === "string" ? ready : { billing: synced.billing, quote: ready.quote, card: ready.card };
}

/** Works out a switch from what Stripe has just said. */
async function workOut(stripe: Stripe, { billing, subscriptions }: Synced, to: PlanName): Promise<Ready | NoSwitch> {
  const { stripeCustomerId: customer, status, plan, currency, currentPeriodEnd: periodEnd } = billing;
  const { kind } = premiumState(billing);
  if (kind === "offer" || kind === "ending" || kind === "switching" || !plan || plan === to) return "nothing";
  // Set to end after the next payment, on a date the owner chose. Stripe would charge for part of a period then, which the
  // page to confirm a switch couldn't explain.
  if (billing.cancelAt !== null) return "nothing";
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
    // However old the bill is.
    if ((await readOwing(stripe, customer)).has(main.id)) return "due";
    const price = await findPrice(stripe, to, country.currency);
    if (price?.amount !== country[to]) {
      return refuse(price ? `${price.id} is ${price.amount} ${currency} in Stripe, but the site shows ${country[to]}`
        : `Stripe has no price ${LOOKUP_KEYS[to]} in ${currency} that can be sold`);
    }
    // Stripe's clock can be ahead for someone who has only just subscribed. A time from before their period began would
    // make the page out of date at once.
    const at = Math.max(Math.floor(Date.now() / 1000) * 1000, main.periodStart);
    const quote = { to, amount: price.amount, currency: country.currency, at };
    if (status === "trialing" || to === "monthly") {
      const when = status === "trialing" ? "trial" : "period_end";
      return { main, priceId: price.id, quote: { ...quote, when, dueNow: 0, credit: 0, accountCredit: 0, creditLeft: 0, startsAt: periodEnd } };
    }

    const [{ amount_due: dueNow, lines, total, starting_balance: balance }, card] = await Promise.all([
      stripe.invoices.createPreview({ subscription: main.id, subscription_details: paidSwitch(main.itemId, price.id) }),
      cardInUse(stripe, billing, main.id),
    ]);
    const credit = lines.data.reduce((sum, { amount }) => sum - Math.min(amount, 0), 0);
    // Stripe counts credit as a balance below zero.
    const accountCredit = Math.max(-balance, 0), creditLeft = Math.max(-(balance + total), 0);
    const shown = price.amount - credit - accountCredit + creditLeft;
    // Such as money they owe from before, or a few cents that Stripe leaves for the next bill. The page couldn't explain it.
    if (dueNow !== shown) return refuse(`Stripe would charge ${dueNow} ${currency}, but what the page shows would add up to ${shown}`);
    return {
      main, priceId: price.id, card: dueNow > 0 ? card : undefined,
      quote: { ...quote, when: "now", dueNow, credit, accountCredit, creditLeft, startsAt: at },
    };
  } catch (error) {
    logFor(customer, `A switch to ${to} couldn't be worked out`, error);
    return "failed";
  }
}

/**
 * Starts a year now, less credit for the rest of the month. The same for the preview and the change. Stripe works out
 * the credit at the moment of each, and won't take a fixed one, so it can fall by a cent in between.
 */
const paidSwitch = (itemId: string, priceId: string) => ({
  items: [{ id: itemId, price: priceId }], proration_behavior: "always_invoice" as const,
  billing_cycle_anchor: { type: "now" as const },
});

/**
 * - changed: what they were shown is out of date, so they must be asked again.
 * - declined: their card couldn't be charged, so nothing has changed.
 * - no-card: there was no card to charge, so nothing has changed.
 * - approve: their bank wants them to approve the payment. Stripe refuses instead of leaving it half done.
 * - ending: they have just cancelled, and that stands.
 */
export type Switched = Changed | Exclude<NoSwitch, Changed> | "changed" | "declined" | "no-card" | "approve" | "ending";

/** How far ahead the clock that made the page may have been. */
const CLOCK_DIFFERENCE = 10_000;

/**
 * Switches plan as the confirmation page said it would. `shown` is only compared with what applies by now. If they would
 * pay more than that, or it's out of date in another way, nothing is changed.
 */
export async function switchPlan(
  env: Env, user: User, shown: { to: PlanName; at: number; dueNow: number; amount: number },
): Promise<Switched> {
  const { to, at } = shown;
  // Written so that it also catches a time that isn't a number.
  if (!(Date.now() - at <= HOUR && at % 1000 === 0)) return "changed";
  const before = await syncBefore(env, user);
  if (typeof before === "string") return before;
  const began = before.subscriptions.find((s) => s.id === before.billing.stripeSubscriptionId)?.periodStart ?? 0;
  // A new period has started since, so the dates have changed even if the amounts haven't.
  if (at < began) return "changed";
  // Or it's from the future. The page goes by when their period began if that's later than now, as workOut says.
  if (at > Math.max(Date.now(), began) + CLOCK_DIFFERENCE) return "changed";
  const stripe = stripeFor(env, RETRIES), customer = before.billing.stripeCustomerId;
  const ready = await workOut(stripe, before, to);
  if (typeof ready === "string") return ready;
  const { quote, priceId, main } = ready;
  if (!(quote.dueNow <= shown.dueNow) || quote.amount !== shown.amount) return "changed";

  // Two clicks on one page send the same key, so Stripe does it once and gives both the same answer.
  const idempotencyKey = `llama-switch-${main.id}-${to}-${at}`;
  let bill: Bill | null = null, failure: { error: unknown } | null = null;
  try {
    if (quote.when === "period_end") {
      const refused = await scheduleSwitch(stripe, { main, priceId, quote, customer, idempotencyKey });
      if (refused) {
        await syncAfter(env, customer);
        return refused;
      }
    } else {
      // One can still be attached in the month after an earlier switch, and Stripe refuses some changes until it's gone.
      if (main.scheduleId) await release(stripe, main.id, main.scheduleId);
      const paid = quote.when === "now";
      const { latest_invoice } = await stripe.subscriptions.update(main.id, paid
        ? { ...paidSwitch(main.itemId, priceId), payment_behavior: "error_if_incomplete", expand: ["latest_invoice"] }
        : { items: [{ id: main.itemId, price: priceId }], proration_behavior: "none" }, { idempotencyKey });
      if (paid) bill = billOf(latest_invoice);
    }
  } catch (error) {
    logFor(customer, `Subscription ${main.id} couldn't be switched to ${to}`, error);
    failure = { error };
  }

  const after = await syncAfter(env, customer), now = after?.subscriptions.find((s) => s.id === main.id);
  // After an error, another click may have done it first, or only Stripe's answer was lost. After a success, Stripe may
  // have repeated its answer to an old tab whose switch has been undone since. Undefined if Stripe can't be asked.
  const switched = after ? (now?.nextPriceId ?? now?.priceId) === priceId : undefined;
  if (quote.when === "now" && (!failure || switched)) {
    checkBill(bill ?? now?.latestBill ?? null, shown.dueNow, quote.currency, `subscription ${main.id} of customer ${customer}`);
  }
  if (switched ?? !failure) return "done";
  const refusal = failure && refusalOf(failure.error);
  if (!refusal) return "unknown";
  if (quote.when === "now" && refusal === "declined" && isMissingCard(failure!.error)) return "no-card";
  if (quote.when === "now" && refusal !== "refused") return refusal;
  return after && isEnding(after.billing) ? "ending" : "failed";
}

/**
 * What Stripe's refusal of a switch or a payment means. Null if its answer isn't clear, so it may still go through or
 * already has: see isUnclear.
 */
export function refusalOf(error: unknown): "declined" | "approve" | "refused" | null {
  const { statusCode, code, decline_code: reason } = error as Partial<Stripe.errors.StripeError>;
  if (isUnclear(error)) return null;
  // Such as subscription_payment_intent_requires_action. Nothing has been billed.
  if (/requires_action|action_required|authentication_required/.test(`${code} ${reason}`)) return "approve";
  return statusCode === 402 || isMissingCard(error) ? "declined" : "refused";
}

/** Whether Stripe refused because there's no card. It names whatever else it couldn't find. */
function isMissingCard(error: unknown): boolean {
  const { statusCode, code, param } = error as Partial<Stripe.errors.StripeError>;
  return statusCode === 400 && code === "resource_missing" && !param;
}

/** Tells the owner if someone was charged more than they were shown. It isn't undone. */
function checkBill(bill: Bill | null, shown: number, currency: string, whose: string): void {
  if (!bill) console.error(`The bill for switching ${whose} couldn't be read. They were shown ${shown} ${currency}`);
  else if (bill.amountDue > shown) {
    console.error(`Invoice ${bill.id} for switching ${whose} is ${bill.amountDue} ${currency}, but they were shown ${shown}`);
  }
}

/** Has the new plan start when the period they've paid for ends. Says why if it can't, and throws if Stripe fails. */
async function scheduleSwitch(
  stripe: Stripe,
  { main, priceId, quote, customer, idempotencyKey }: Ready & { customer: string; idempotencyKey: string },
): Promise<"ending" | "failed" | null> {
  // One without a change waiting is left from a try that failed halfway, or was made by another click just now.
  const schedule = await (main.scheduleId ? stripe.subscriptionSchedules.retrieve(main.scheduleId)
    : stripe.subscriptionSchedules.create({ from_subscription: main.id }, { idempotencyKey }));
  // They cancelled just now. Any change to this schedule could undo that, and releasing it doesn't.
  if (schedule.end_behavior === "cancel") {
    await release(stripe, main.id, schedule.id);
    return "ending";
  }
  try {
    const now = schedule.phases.find((phase) => phase.start_date === schedule.current_phase?.start_date);
    if (!now || ms(now.end_date) !== quote.startsAt) {
      console.error(`Switch refused for customer ${customer}: schedule ${schedule.id} doesn't end with the period`);
      await releaseUnlessSwitching(stripe, main, schedule.id);
      return "failed";
    }
    const { currency } = now;
    await stripe.subscriptionSchedules.update(schedule.id, {
      end_behavior: "release",
      phases: [
        { items: [{ price: idOf(now.items[0].price) }], currency, start_date: now.start_date, end_date: now.end_date },
        { items: [{ price: priceId }], currency, duration: { interval: "month", interval_count: 1 } },
      ],
    }, { idempotencyKey: `${idempotencyKey}-phases` });
    return null;
  } catch (error) {
    // Nobody is left half switched. If another click is still being answered, it does this itself.
    if ((error as Partial<Stripe.errors.StripeError>).statusCode !== 409) {
      await releaseUnlessSwitching(stripe, main, schedule.id)
        .catch((e) => logFor(customer, `Schedule ${schedule.id} couldn't be released`, e));
    }
    throw error;
  }
}

/** Takes a half-made schedule off, but not one that another tab has finished in the meantime. */
async function releaseUnlessSwitching(stripe: Stripe, { id, priceId }: LiveSubscription, schedule: string): Promise<void> {
  if (!laterChange(await stripe.subscriptionSchedules.retrieve(schedule), priceId)) await release(stripe, id, schedule);
}

/** Calls off a switch that is waiting, so that they stay on the plan they have. */
export async function keepPlan(env: Env, user: User): Promise<Changed> {
  const before = await syncBefore(env, user);
  if (typeof before === "string") return before;
  const { billing, subscriptions } = before, { stripeCustomerId: customer, stripeSubscriptionId: id } = billing;
  const schedule = subscriptions.find((s) => s.id === id)?.scheduleId;
  if (!id || !schedule || (billing.nextPlan === null && billing.nextChangeAt === null)) return "nothing";

  let failure: { error: unknown } | null = null;
  try {
    await release(stripeFor(env, RETRIES), id, schedule);
  } catch (error) {
    logFor(customer, `Schedule ${schedule} couldn't be released`, error);
    failure = { error };
  }
  const after = await syncAfter(env, customer);
  if (!failure || (after && !after.subscriptions.some((s) => s.scheduleId === schedule))) return "done";
  return refusalOf(failure.error) ? "failed" : "unknown";
}
