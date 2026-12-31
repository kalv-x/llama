import type Stripe from "stripe";
import type { User } from "./auth";
import type { CountryCode, Env, PlanName } from "./config";
import { errorForLog, stripeFor } from "./stripe";

/** A person's row in the billing table. Times are in milliseconds and amounts in cents. */
export type Billing = {
  userId: string;
  stripeCustomerId: string;
  stripeSubscriptionId: string | null;
  status: string | null;
  plan: PlanName | null;
  amount: number | null;
  currency: string | null;
  currentPeriodEnd: number | null;
  /** When it is set to end, or when it ended. It can be after the next payment: see isEnding. */
  cancelAt: number | null;
  /** A plan switch waiting to happen, if any. */
  nextPlan: PlanName | null;
  nextAmount: number | null;
  nextChangeAt: number | null;
  country: CountryCode;
  startedEmailFor: string | null;
  trialEmailFor: string | null;
  renewalEmailFor: string | null;
  trialUsedAt: number | null;
  updatedAt: number;
};

const COLUMNS = `user_id AS userId, stripe_customer_id AS stripeCustomerId, stripe_subscription_id AS stripeSubscriptionId,
  status, plan, amount, currency, current_period_end AS currentPeriodEnd, cancel_at AS cancelAt,
  next_plan AS nextPlan, next_amount AS nextAmount, next_change_at AS nextChangeAt, country,
  started_email_for AS startedEmailFor, trial_email_for AS trialEmailFor, renewal_email_for AS renewalEmailFor,
  trial_used_at AS trialUsedAt, updated_at AS updatedAt`;

export const getBilling = (env: Env, userId: string): Promise<Billing | null> =>
  env.DB.prepare(`SELECT ${COLUMNS} FROM billing WHERE user_id = ?`).bind(userId).first<Billing>();

export const byCustomer = (env: Env, customerId: string): Promise<Billing | null> =>
  env.DB.prepare(`SELECT ${COLUMNS} FROM billing WHERE stripe_customer_id = ?`).bind(customerId).first<Billing>();

/** Whether the subscription still exists, so the person must not be sold another. */
export const isLive = (status: string | null): boolean =>
  status !== null && ["trialing", "active", "past_due", "unpaid", "paused"].includes(status);

/** Whether the person has Premium. While a payment is being retried (past_due), they keep it. */
export const givesPremium = (status: string | null): boolean =>
  status !== null && ["trialing", "active", "past_due"].includes(status);

/**
 * Whether it ends without being charged for again. The owner can also choose a later date in Stripe's Dashboard, and until
 * then it renews as usual.
 */
export const isEnding = ({ cancelAt, currentPeriodEnd }: Pick<Billing, "cancelAt" | "currentPeriodEnd">): boolean =>
  cancelAt !== null && (currentPeriodEnd === null || cancelAt <= currentPeriodEnd);

/**
 * The person's customer in Stripe, made the first time. Also saves the country they chose. `isNew` is whether this very
 * call saved it, so that nothing can have been sold to it before.
 */
export async function findCustomer(
  env: Env, user: User, country: CountryCode, maxRetries?: number,
): Promise<{ id: string; isNew: boolean }> {
  const findStored = () => env.DB.prepare("UPDATE billing SET country = ? WHERE user_id = ? RETURNING stripe_customer_id AS id")
    .bind(country, user.id).first<{ id: string }>();
  const stored = await findStored();
  if (stored) return { id: stored.id, isNew: false };

  const customer = await makeCustomer(stripeFor(env, maxRetries), user);
  // If another request stored one first, that one is kept and returned.
  const saved = await env.DB.prepare(
    `INSERT INTO billing (user_id, stripe_customer_id, country) VALUES (?, ?, ?)
     ON CONFLICT (user_id) DO NOTHING RETURNING stripe_customer_id AS id`,
  ).bind(user.id, customer.id, country).first<{ id: string }>();
  return saved ? { id: saved.id, isNew: true } : { id: (await findStored())!.id, isNew: false };
}

/**
 * Makes a customer in Stripe. `after` is the deleted one that it takes over from, if any.
 *
 * With this key, Stripe gives the same customer to two clicks at once, or if saving it fails. It repeats its own errors for
 * a key too, so the key changes each hour. At worst that leaves an unused customer in Stripe. It also repeats a customer
 * that has been deleted since, so the key names that one. It refuses a key if anything else sent has changed, so the
 * country isn't sent.
 */
function makeCustomer(stripe: Stripe, user: User, after?: string): Promise<Stripe.Customer> {
  const hour = new Date().toISOString().slice(0, "YYYY-MM-DDTHH".length);
  return stripe.customers.create(
    { email: user.email, metadata: { user_id: user.id } },
    { idempotencyKey: ["llama-customer", user.id, ...(after ? [after] : []), hour].join("-") },
  );
}

/**
 * Gives someone a new customer if the owner has deleted theirs in Stripe, because nothing can be sold to that one. Says
 * whether they have another now. Stripe must say itself that it was deleted: one it only can't find could belong to another
 * Stripe account, where they may still be paying. The row is kept, so that they don't get a second free trial.
 */
export async function replaceDeleted(env: Env, user: User, old: string, maxRetries?: number): Promise<boolean> {
  const stripe = stripeFor(env, maxRetries);
  if (!(await stripe.customers.retrieve(old)).deleted) return false;
  // Deleting it ended its subscriptions. This saves that, and any trial they had, while Stripe can still be asked by its ID.
  const last = await syncCustomer(env, old, maxRetries);
  if (last?.live) return false;
  const { id } = await makeCustomer(stripe, user, old);
  // If another click got there first, theirs is kept.
  await env.DB.prepare("UPDATE billing SET stripe_customer_id = ? WHERE user_id = ? AND stripe_customer_id = ?").bind(id, user.id, old).run();
  console.warn(`Customer ${old} was deleted in Stripe, so ${id} has taken its place`);
  return true;
}

/** An invoice, and what was to be paid for it. */
export type Bill = { id: string; status: Stripe.Invoice["status"]; amountDue: number };

/** What it takes to change a live subscription, as Stripe has just listed it. */
export type LiveSubscription = {
  id: string; status: string; scheduleId: string | null;
  /** The one item it has, which holds its price. */
  itemId: string; priceId: string;
  /** The price it changes to later, if a switch is waiting. */
  nextPriceId: string | null;
  /** When the period they're in began. */
  periodStart: number;
  /** Whether it's already set to end with the period they're in, or before. */
  ending: boolean;
  /** Null if it's neither monthly nor yearly. */
  plan: PlanName | null;
  /** When its period ends, or when it's set to end if that's sooner. */
  until: number;
  /** Whether its latest bill is still to be paid. Null if that couldn't be read. */
  billDue: boolean | null;
  latestBill: Bill | null;
  /** Whether the owner has paused its payments in Stripe. It carries on, but nothing is charged. */
  paymentsPaused: boolean;
  /** The ID of its own card. Null if it's paid with the customer's. */
  cardId: string | null;
};

/**
 * `startedAt` is when the subscription was created. `live` is whether Stripe has just listed any live subscription,
 * even if a sync that began later, or on a machine whose clock is ahead, stopped it from being saved. `subscriptions`
 * are those live ones. `settled` is the IDs of all that Stripe listed, ended ones too, except any whose first payment is
 * still on its way and could yet start it.
 */
export type Synced = {
  billing: Billing; startedAt: number | null; live: boolean; subscriptions: LiveSubscription[]; settled: string[];
};

/**
 * Saves what Stripe says now about a customer's subscription, and returns what is saved.
 * Null means the customer isn't in our database. Throws if Stripe can't answer. Unless told not to, it also voids the open
 * bills of subscriptions that have ended.
 */
export async function syncCustomer(
  env: Env, customerId: string, maxRetries?: number, { voidOldBills = true } = {},
): Promise<Synced | null> {
  // Noted before asking Stripe, so that of two overlapping syncs, the one that began last is the one kept.
  const began = Date.now();
  const stored = await byCustomer(env, customerId);
  if (!stored) return null;

  const stripe = stripeFor(env, maxRetries);
  const { data: subscriptions } = await stripe.subscriptions.list({
    customer: customerId, status: "all", limit: 100, expand: ["data.schedule", "data.latest_invoice"],
  });
  const chosen = choose(subscriptions, stored);
  const ended = new Set(subscriptions.filter((s) => s.status === "canceled").map((s) => s.id));
  // Every time, so that one that couldn't be voided is tried again. Saving who has Premium doesn't wait for it, but this does,
  // so that nothing is left running.
  const voiding = voidOldBills && ended.size > 0 ? voidBillsOf(stripe, customerId, ended) : null;
  try {
    return await saveBilling(env, stored, subscriptions, chosen, chosen ? await describe(stripe, chosen) : null, began);
  } finally {
    await voiding;
  }
}

/** Writes down what Stripe said about a customer's subscriptions when it was asked at `began`, and gives what is saved then. */
async function saveBilling(
  env: Env, { stripeCustomerId: customerId }: Billing, subscriptions: Stripe.Subscription[], chosen: Stripe.Subscription | undefined,
  now: Awaited<ReturnType<typeof describe>> | null, began: number,
): Promise<Synced | null> {
  const trials = subscriptions.flatMap((s) => s.trial_start ?? []);

  const saved = await env.DB.prepare(
    `UPDATE billing SET stripe_subscription_id = ?, status = ?, plan = ?, amount = ?, currency = ?,
       current_period_end = ?, cancel_at = ?, next_plan = ?, next_amount = ?, next_change_at = ?,
       trial_used_at = COALESCE(trial_used_at, ?), updated_at = ?
     WHERE stripe_customer_id = ? AND updated_at <= ? RETURNING ${COLUMNS}`,
  ).bind(
    chosen?.id ?? null, chosen?.status ?? null, now?.plan ?? null, now?.amount ?? null, chosen?.currency ?? null,
    now?.currentPeriodEnd ?? null, now?.cancelAt ?? null,
    now?.next?.plan ?? null, now?.next?.amount ?? null, now?.next?.at ?? null,
    trials.length ? ms(Math.min(...trials)) : null, began, customerId, began,
  ).first<Billing>();

  // Nothing is saved if a sync that began later got there first. Its answer is the newer one.
  const billing = saved ?? await byCustomer(env, customerId);
  if (!billing) return null;
  const current = subscriptions.find((s) => s.id === billing.stripeSubscriptionId);
  const live = subscriptions.filter((s) => isLive(s.status));
  return {
    billing, startedAt: current ? ms(current.created) : null, live: live.length > 0, subscriptions: live.map(forChanging),
    settled: subscriptions.filter((s) => s.status !== "incomplete").map((s) => s.id),
  };
}

/**
 * Voids the open bills of these subscriptions, which must have ended. Stripe stops collecting them by itself, but the link
 * in its emails would still take the money, for nothing. Never throws, because nothing else may fail over it.
 */
async function voidBillsOf(stripe: Stripe, customer: string, ended: ReadonlySet<string>): Promise<void> {
  try {
    const { data } = await stripe.invoices.list({ customer, status: "open", limit: 100 });
    await Promise.all(data.filter((bill) => ended.has(subscriptionOf(bill) ?? "")).map((bill) => voidBill(stripe, customer, bill.id)));
  } catch (error) {
    console.error(`The old bills of customer ${customer} couldn't be read, so any that are open can still be paid:`, errorForLog(error));
  }
}

async function voidBill(stripe: Stripe, customer: string, id: string): Promise<void> {
  try {
    await stripe.invoices.voidInvoice(id);
  } catch (error) {
    // Something else may have voided it first, or only Stripe's answer was lost.
    const status = await stripe.invoices.retrieve(id).then((bill) => bill.status, () => "unknown");
    if (status === "paid") sayPaidTooLate(customer, id);
    else if (status !== "void") {
      console.error(`Invoice ${id} of customer ${customer} couldn't be voided and is ${status}, so it can still be paid:`, errorForLog(error));
    }
  }
}

/** Tells the owner that someone has paid for a subscription that was already over. */
export const sayPaidTooLate = (customer: string, bill: string) =>
  console.error(`Customer ${customer} paid invoice ${bill} after its subscription had ended, so they got nothing for it. Give them a refund in Stripe`);

function forChanging(subscription: Stripe.Subscription): LiveSubscription {
  const { id, status, schedule, latest_invoice: bill, items: { data: [item] } } = subscription;
  const priceId = idOf(item.price);
  return {
    id, status, scheduleId: schedule && idOf(schedule), itemId: item.id, priceId,
    nextPriceId: schedule && typeof schedule !== "string" ? laterChange(schedule, priceId)?.priceId ?? null : null,
    periodStart: ms(item.current_period_start),
    ending: isSetToEnd(subscription),
    plan: planOf(item.price),
    until: ms(Math.min(item.current_period_end, subscription.cancel_at ?? Infinity)),
    // The list was asked to expand it, so only an ID means something is wrong. A trial's own bill is for nothing.
    billDue: typeof bill === "string" ? null : bill !== null && isOwed(bill),
    latestBill: billOf(bill),
    paymentsPaused: subscription.pause_collection !== null,
    cardId: subscription.default_payment_method && idOf(subscription.default_payment_method),
  };
}

/**
 * Whether an invoice is still to be paid. Every page and email goes by this. One that has just been made is a draft for about
 * an hour, and then it's charged. Stripe leaves some drafts alone, such as those it makes while a subscription is unpaid, so
 * those are never charged.
 */
export const isOwed = ({ status, amount_due: amount, auto_advance: charges }: Stripe.Invoice): boolean =>
  (status === "open" || (status === "draft" && charges === true)) && amount > 0;

/** Null if there is none, or if Stripe wasn't asked for all of it. */
export const billOf = (invoice: string | Stripe.Invoice | null): Bill | null =>
  (invoice && typeof invoice !== "string" ? { id: invoice.id, status: invoice.status, amountDue: invoice.amount_due } : null);

/** The subscription that an invoice is for, if any. */
export const subscriptionOf = ({ parent }: Stripe.Invoice): string | null => {
  const whose = parent?.subscription_details?.subscription;
  return whose ? idOf(whose) : null;
};

/** Stripe's times are in seconds. */
export const ms = (seconds: number) => seconds * 1000;

export const idOf = (value: string | { id: string }) => (typeof value === "string" ? value : value.id);

/** Goes by how often it's charged, not by the lookup key, which moves to the new price when a price is replaced. */
const planOf = ({ recurring }: Stripe.Price): PlanName | null =>
  (recurring?.interval === "month" ? "monthly" : recurring?.interval === "year" ? "yearly" : null);

/** Whether it won't be charged for again. Stripe has two ways to say it. Its date can also be a later one, as for isEnding. */
const isSetToEnd = (s: Stripe.Subscription): boolean =>
  s.cancel_at_period_end || (s.cancel_at !== null && s.cancel_at <= s.items.data[0].current_period_end);

/**
 * The subscription to go by: one that gives Premium and will renew, so that people always see what is still charging
 * them, else one that gives Premium, else one that is live. Each time, the stored one if it's among them and the newest
 * if not. If none is live, the newest.
 */
function choose(subscriptions: Stripe.Subscription[], stored: Billing): Stripe.Subscription | undefined {
  const newestFirst = subscriptions
    // Its first payment never went through, so it never began.
    .filter((s) => s.status !== "incomplete_expired")
    .sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
  const live = newestFirst.filter((s) => isLive(s.status));
  if (live.length > 1) {
    console.error(`Customer ${stored.stripeCustomerId} has ${live.length} live subscriptions and may be paying twice:`,
      live.map((s) => s.id).join(", "));
  }
  const storedOrNewest = (from: Stripe.Subscription[]) => from.find((s) => s.id === stored.stripeSubscriptionId) ?? from[0];
  const premium = live.filter((s) => givesPremium(s.status));
  return storedOrNewest(premium.filter((s) => !isSetToEnd(s))) ?? storedOrNewest(premium) ?? storedOrNewest(live) ?? newestFirst[0];
}

/** The plan, price and dates of a subscription. */
async function describe(stripe: Stripe, subscription: Stripe.Subscription) {
  const item = subscription.items.data[0];
  const priceId = idOf(item.price);
  const change = nextChange(subscription, priceId);
  const [price, nextPrice] = await Promise.all([
    readPrice(stripe, priceId, subscription),
    change && readPrice(stripe, change.priceId, subscription),
  ]);
  // Once it has ended, the day it did, which can be before the day it was set to. Until then, Stripe has two ways to
  // say that it ends with the period.
  const cancelAt = subscription.ended_at ?? (subscription.cancel_at_period_end
    ? Math.min(item.current_period_end, subscription.cancel_at ?? Infinity) : subscription.cancel_at);
  return {
    plan: price?.plan ?? null,
    amount: price?.amount ?? null,
    currentPeriodEnd: ms(item.current_period_end),
    cancelAt: cancelAt === null ? null : ms(cancelAt),
    next: change && nextPrice && { ...nextPrice, at: ms(change.start) },
  };
}

/** The first later phase of the subscription's schedule that changes its price. */
function nextChange(subscription: Stripe.Subscription, priceId: string): { priceId: string; start: number } | null {
  const { schedule } = subscription;
  // The list was asked to expand schedules, so only an ID means something is wrong.
  if (typeof schedule === "string") {
    console.error(`Schedule ${schedule} of subscription ${subscription.id} wasn't expanded, so any switch is unknown`);
    return null;
  }
  return schedule && laterChange(schedule, priceId);
}

/** The first later phase of a schedule that changes from this price. Null if no switch is waiting. */
export function laterChange(schedule: Stripe.SubscriptionSchedule, priceId: string): { priceId: string; start: number } | null {
  // One that isn't running has no current phase.
  if (!schedule.current_phase) return null;
  const { end_date: end } = schedule.current_phase;
  return schedule.phases
    .filter((phase) => phase.start_date >= end && phase.items.length > 0)
    .map((phase) => ({ priceId: idOf(phase.items[0].price), start: phase.start_date }))
    .sort((a, b) => a.start - b.start)
    .find((phase) => phase.priceId !== priceId) ?? null;
}

/**
 * What a price means for this subscription, or null if Stripe no longer has it. Its own currency has to be asked for:
 * a price shows only its default one.
 */
async function readPrice(
  stripe: Stripe, id: string, { id: subscriptionId, currency }: Stripe.Subscription,
): Promise<{ plan: PlanName | null; amount: number | null } | null> {
  let price: Stripe.Price;
  try {
    price = await stripe.prices.retrieve(id, { expand: ["currency_options"] });
  } catch (error) {
    // A missing price mustn't stop the status and dates being saved. Anything else might work next time.
    const { statusCode, code } = error as Stripe.errors.StripeError;
    if (statusCode !== 404 || code !== "resource_missing") throw error;
    console.error(`Price ${id} of subscription ${subscriptionId} is no longer in Stripe`);
    return null;
  }
  const interval = price.recurring?.interval;
  const plan = planOf(price);
  const amount = price.currency_options?.[currency]?.unit_amount ?? null;
  if (!plan) console.error(`Price ${id} of subscription ${subscriptionId} has an unknown billing interval: ${interval}`);
  if (amount === null) console.error(`Price ${id} of subscription ${subscriptionId} has no amount in ${currency}`);
  return { plan, amount };
}
