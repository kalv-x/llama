import type Stripe from "stripe";
import type { User } from "./auth";
import { type Billing, getBilling, givesPremium, isEnding, isLive, isOwed, type LiveSubscription, ms, subscriptionOf, type Synced, syncCustomer } from "./billing";
import { DAY, type Env, type PlanName } from "./config";
import { PLAN_NAMES } from "./countries";
import { type PremiumState, premiumState } from "./premium";
import { cardsOf, describeCard, savedAmong, type SavedCard, tagOf } from "./saved-cards";
import { errorForLog, isUnclear, RETRIES, stripeFor } from "./stripe";

/** How long the Account page waits for Stripe, in milliseconds. */
const PATIENCE = 5_000;

/** Waits for an answer from Stripe, but no longer than is left. */
export type Limit = <T>(ask: () => Promise<T>) => Promise<T>;

/**
 * Starts the clock. Everything that's given the same limit shares its time, so a page can't add up several waits. An
 * answer that comes too late is ignored, even if it's an error.
 */
export function startLimit(patience = PATIENCE): Limit {
  const ends = Date.now() + patience;
  return async (ask) => {
    const tooLong = () => new Error(`Stripe took over ${patience / 1000} second${patience === 1000 ? "" : "s"}`), left = ends - Date.now();
    if (left <= 0) throw tooLong();
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([ask(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(tooLong()), left);
      })]);
    } finally {
      clearTimeout(timer!);
    }
  };
}

/** Someone's row, and their live subscriptions if Stripe has just been asked. `live` is null if it couldn't be. */
export type Latest = { billing: Billing | null; live: LiveSubscription[] | null };

/**
 * Their row, brought up to date if Stripe can be asked and as it is saved if not. Null if they have no customer. Without
 * a limit, it waits for as long as Stripe takes.
 */
export async function refreshBilling(env: Env, user: User, limit: Limit = (ask) => ask()): Promise<Latest> {
  const stored = await getBilling(env, user.id);
  if (!stored) return { billing: null, live: [] };
  try {
    const synced = await limit(() => syncCustomer(env, stored.stripeCustomerId, RETRIES));
    return { billing: synced?.billing ?? stored, live: synced?.subscriptions ?? [] };
  } catch (error) {
    console.error(`Customer ${stored.stripeCustomerId} couldn't be synced:`, errorForLog(error));
    // A webhook may have saved something newer in the meantime.
    const now = await getBilling(env, user.id).catch((e) => logFor(stored.stripeCustomerId, "The saved membership couldn't be read again", e));
    return { billing: now ?? stored, live: null };
  }
}

export const latestBilling = async (env: Env, user: User): Promise<Billing | null> => (await refreshBilling(env, user)).billing;

/** Every invoice of a customer, newest first. It's one question to Stripe for each hundred, so nearly always one. */
const invoicesOf = (stripe: Stripe, customer: string): Promise<Stripe.Invoice[]> =>
  stripe.invoices.list({ customer, limit: 100 }).autoPagingToArray({ limit: 10_000 });

/** A bill to be paid. `soon` is for one that Stripe is about to charge, which nobody can pay until then. */
type OwedBill = { id: string; amount: number; soon: boolean };

/** The bills to be paid of each subscription that has any, by its ID. A subscription itself only tells of its latest. */
export type Owing = ReadonlyMap<string, OwedBill[]>;
function owingIn(invoices: Stripe.Invoice[]): Owing {
  const owing = new Map<string, OwedBill[]>();
  for (const invoice of invoices.filter(isOwed)) {
    const whose = subscriptionOf(invoice);
    if (whose) owing.set(whose, [...owing.get(whose) ?? [], { id: invoice.id, amount: invoice.amount_due, soon: invoice.status === "draft" }]);
  }
  return owing;
}

/** Throws if Stripe can't say. */
export const readOwing = async (stripe: Stripe, customer: string): Promise<Owing> => owingIn(await invoicesOf(stripe, customer));

/**
 * What cancelling does to a subscription: whether it ends today or with its period. Today is for one that would still be
 * charged otherwise, and its status and bills say why.
 */
export type Ending = Pick<LiveSubscription, "id" | "status" | "plan" | "until" | "ending" | "periodStart"> & {
  ends: "period" | "today"; bills: OwedBill[];
  /** Whether it's the one Llama goes by, whose bills are on the Account page. */
  main: boolean;
};

/**
 * What cancelling would end, starting with the subscription Llama goes by. All of them, so that nothing is charged
 * afterwards. Empty if nothing is left to cancel.
 */
function endingsOf(live: LiveSubscription[], billing: Billing, owing: Owing): (Ending & { scheduleId: string | null })[] {
  const isMain = (s: LiveSubscription) => s.id === billing.stripeSubscriptionId;
  return [...live].sort((a, b) => Number(isMain(b)) - Number(isMain(a))).flatMap((s) => {
    const { id, status, plan, until, ending, periodStart, scheduleId } = s, bills = owing.get(id) ?? [];
    // Stripe still collects a bill it has already made from one that ends with its period. It makes one as soon as a
    // trial ends or a plan renews, and charges it about an hour later. Only ending the subscription stops that.
    const today = (status !== "active" && status !== "trialing") || bills.length > 0;
    return ending && !today ? []
      : { id, status, plan, until, ending, periodStart, scheduleId, bills, main: isMain(s), ends: today ? "today" : "period" };
  });
}

/** All that the page to confirm cancelling tells them. */
export type Cancelling = {
  endings: Ending[];
  /** How many live subscriptions they have. Some may be set to end already, and then they aren't in the list. */
  count: number;
  /** When Premium ends then. Null if that's today, or if they don't have it. */
  premiumUntil: number | null;
  /** The plan they won't move to after all. */
  nextPlan: PlanName | null;
};

/** What cancelling would do, having asked Stripe what is still to be paid. Null if it can't say. */
async function readCancelling(env: Env, live: LiveSubscription[], billing: Billing) {
  const { stripeCustomerId: customer } = billing;
  try {
    const endings = live.length ? endingsOf(live, billing, await readOwing(stripeFor(env, RETRIES), customer)) : [];
    const today = new Set(endings.filter((e) => e.ends === "today").map((e) => e.id));
    const lasting = live.filter((s) => givesPremium(s.status) && !today.has(s.id)).map((s) => s.until);
    return {
      endings, count: live.length, premiumUntil: lasting.length ? Math.max(...lasting) : null,
      nextPlan: endings.some((e) => e.main) ? billing.nextPlan : null,
    };
  } catch (error) {
    logFor(customer, "Stripe didn't say what is still to be paid", error);
    return null;
  }
}

/**
 * All that the page tells them, or goes by, in one line that its form sends back. Only ever compared with what applies by
 * then. Whatever the page starts to say must be in here too, so that nobody loses anything because of an old page.
 */
export const cancellingShown = ({ endings, count, premiumUntil, nextPlan }: Cancelling): string => [
  ...endings.map((e) => [
    e.id, e.main ? "main" : "other", e.ends, e.status, e.plan, e.until, e.ending ? "ending" : "renewing", e.periodStart,
    ...e.bills.map((bill) => `${bill.id}.${bill.amount}.${bill.soon ? "soon" : "open"}`).sort(),
  ].join(":")),
  count, premiumUntil, nextPlan,
].join(",");

/** What the confirmation page needs, or why there is nothing for it to show. Changes nothing. */
export async function previewCancel(env: Env, user: User): Promise<{ billing: Billing; cancelling: Cancelling } | "nothing" | "failed"> {
  const { billing, live } = await refreshBilling(env, user);
  if (!billing) return "nothing";
  const cancelling = live && await readCancelling(env, live, billing);
  // Without knowing what is still to be paid, the page couldn't say what cancelling does.
  if (!cancelling) return isLive(billing.status) ? "failed" : "nothing";
  return cancelling.endings.length ? { billing, cancelling } : "nothing";
}

/**
 * - done: it's as they asked.
 * - nothing: it no longer applies, such as when the subscription has ended.
 * - failed: nothing has changed.
 * - unknown: something failed, and it can't be told what that did. Stripe's answer wasn't clear, or it couldn't then be asked.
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
 * paid for. `shown` is all that the confirmation page said, as cancellingShown writes it: if any of that is no longer so,
 * nothing is changed.
 */
export async function cancelMembership(env: Env, user: User, shown: string): Promise<Cancelled> {
  const before = await syncBefore(env, user);
  if (typeof before === "string") return before;
  const customer = before.billing.stripeCustomerId;
  const cancelling = await readCancelling(env, before.subscriptions, before.billing);
  if (!cancelling) return "failed";
  const { endings } = cancelling;
  if (!endings.length) return "nothing";
  if (shown !== cancellingShown(cancelling)) return "different";

  const stripe = stripeFor(env, RETRIES);
  let failures = 0, unclear = false;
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
      unclear ||= isUnclear(error);
    }
  }

  // This also voids the open bills of any that ended just now.
  const after = await syncAfter(env, customer);
  const left = after && (await readCancelling(env, after.subscriptions, after.billing))?.endings;
  if (!after || !left) return failures ? "unknown" : "done";
  if (!left.length) return "done";
  // A new bill was made in between, so what was just done doesn't stop it.
  if (!failures) return "different";
  if (left.length < endings.length) return "partly";
  const released = endings.some(({ id, scheduleId }) =>
    scheduleId && after.subscriptions.some((s) => s.id === id && s.scheduleId === null));
  return released ? "switch-removed" : unclear ? "unknown" : "failed";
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
  const { stripeCustomerId: customer, stripeSubscriptionId: id, status } = before.billing;
  if (!id || !isLive(status) || !isEnding(before.billing)) return "nothing";

  let failure: { error: unknown } | null = null;
  try {
    const stripe = stripeFor(env, RETRIES);
    // Stripe has two ways to say when one ends, and refuses to be sent both.
    const { cancel_at_period_end: withPeriod, cancel_at: at } = await stripe.subscriptions.retrieve(id);
    if (withPeriod) await stripe.subscriptions.update(id, { cancel_at_period_end: false });
    else if (at !== null) await stripe.subscriptions.update(id, { cancel_at: "" });
  } catch (error) {
    logFor(customer, `Subscription ${id} couldn't be kept`, error);
    failure = { error };
  }
  const after = await syncAfter(env, customer);
  if (!failure) return "done";
  if (!after) return "unknown";
  if (!isLive(after.billing.status)) return "nothing";
  if (!isEnding(after.billing)) return "done";
  return isUnclear(failure.error) ? "unknown" : "failed";
}

/** Whether they are on this plan, or will be once a switch that is waiting happens. */
const hasChosen = ({ status, plan, nextPlan }: Billing, to: PlanName): boolean => isLive(status) && (nextPlan ?? plan) === to;

/** How a change went, as the address of the Account page says it. */
const CHANGE_RESULTS = [
  "cancelled", "kept", "unchanged", "not-cancelled", "not-kept", "switch-removed", "partly-cancelled", "cancel-unknown", "keep-unknown",
  "switched-monthly", "switched-yearly", "switch-unknown-monthly", "switch-unknown-yearly", "not-switched-monthly", "not-switched-yearly",
  "declined", "no-card", "approve", "set-to-end",
  "kept-plan", "not-kept-plan", "keep-plan-unknown",
  "card-changed", "card-paid", "card-partly-paid", "card-declined", "card-unknown", "card-not-opened", "card-replaced", "card-amount-changed",
  "card-not-changed", "card-unusable", "card-removed", "card-in-use", "card-not-removed", "card-removal-unknown",
] as const;
export type ChangeResult = (typeof CHANGE_RESULTS)[number];
export const isChangeResult = (value: string | undefined): value is ChangeResult =>
  (CHANGE_RESULTS as readonly (string | undefined)[]).includes(value);

/**
 * What the page can say about it. "still-on" is a cancellation that turned out not to have worked, and "card-owing" is a
 * new card while something is still owed. "card-nothing-owed" is for when a card wasn't changed because what they owe had,
 * and now it's nothing. If it can't be read, that's "card-not-changed".
 */
export type Said = ChangeResult | "still-on" | "card-owing" | "card-nothing-owed";

/**
 * What the Account page should say about a change, if anything, and whether the row can be shown beside it. The address
 * may be old, so what Stripe has just said always wins. If Stripe couldn't be asked, the row may be from before the
 * change, and then it's hidden rather than saying the opposite.
 */
export function sayChange(
  result: ChangeResult, { billing, live }: Latest, details?: MembershipDetails | null, /** The card it was about, as tagOf writes it. */ card?: string,
): { say: Said | null; showRow: boolean } {
  const { kind } = premiumState(billing);
  if (isRemoval(result)) return { say: sayRemoval(result, kind, details, card), showRow: true };
  if (result.startsWith("card-")) return sayCard(result, kind, live !== null, details);
  const rowCancelled = kind === "ending" || billing?.status === "canceled";
  const rowKept = kind !== "offer" && !isEnding(billing!);

  // The plan that a switch was to. Only a switch to yearly is paid for.
  const refused = result === "declined" || result === "no-card" || result === "approve";
  const to = refused ? "yearly" : (["monthly", "yearly"] as const).find((plan) => result.endsWith(`-${plan}`));
  // If the row shows the change, it was made after all, and nothing here may say otherwise.
  if (to && rowKept && hasChosen(billing!, to)) return { say: refused ? null : `switched-${to}`, showRow: true };
  // They've added one since.
  if (result === "no-card" && details?.card) return { say: null, showRow: true };
  const aboutKeepingPlan = result === "kept-plan" || result === "not-kept-plan" || result === "keep-plan-unknown";
  if (aboutKeepingPlan && kind !== "switching") return { say: rowKept ? "kept-plan" : null, showRow: true };

  if (!live) {
    const unsure = result.includes("unknown") || result.startsWith("switched") || ((result === "cancelled" || result === "set-to-end") && !rowCancelled)
      || (result === "kept" && !rowKept) || ((result === "switch-removed" || result === "kept-plan") && kind === "switching");
    return { say: result, showRow: !unsure };
  }

  const say = (): Said | null => {
    if (result === "unchanged") return result;
    if (result === "kept") return rowKept ? "kept" : null;
    if (to) return kind === "offer" || result.startsWith("switched") ? null : result;
    if (aboutKeepingPlan) return result === "kept-plan" ? null : result;
    if (result === "set-to-end") return kind === "ending" ? result : null;
    // One that still looks set to end may yet be kept, if Stripe hadn't finished.
    if (result === "not-kept" || result === "keep-unknown") return rowKept ? "kept" : kind === "offer" ? null : result;
    // The rest are about cancelling. The row is about one subscription, and there may be another.
    if (rowCancelled) {
      // A cancellation that has just worked was checked against all their bills. If those can't be read again, the latest
      // of each subscription will do.
      const owing = details?.owing ?? (result === "cancelled" ? new Map(live.filter((s) => s.billDue !== false).map((s) => [s.id, [{ id: "", amount: 0, soon: false }]])) : null);
      if (live.length && !owing) return "cancel-unknown";
      return owing && endingsOf(live, billing!, owing).length ? "partly-cancelled" : "cancelled";
    }
    if (result === "cancelled") return null;
    if (result === "cancel-unknown") return "still-on";
    return result === "switch-removed" && kind === "switching" ? null : result;
  };
  return { say: say(), showRow: true };
}

/**
 * Whether it's known that nothing can charge them any more. One that is set to end can still have a bill to collect. What
 * Stripe can't tell now is only taken as known if everything has just been cancelled, and no bill that can be read is due.
 */
export const chargesAreOver = ({ live }: Latest, details: MembershipDetails | null | undefined, justCancelled: boolean): boolean =>
  (live?.length === 0 || (live && details ? live.every((s) => s.ending && !details.owing.has(s.id))
    : justCancelled && !details?.owing.size));

const REMOVALS = ["card-removed", "card-in-use", "card-not-removed", "card-removal-unknown"] as const;
type Removal = (typeof REMOVALS)[number];
const isRemoval = (result: ChangeResult): result is Removal => (REMOVALS as readonly string[]).includes(result);

/** The same, about removing a saved card, which people without a membership can do too. */
function sayRemoval(result: Removal, kind: PremiumState["kind"], details: MembershipDetails | null | undefined, card?: string): Removal | null {
  // They may have added it again since.
  if (result === "card-removed" && [details?.card, ...details?.saved ?? []].some((c) => c && tagOf(c) === card)) return null;
  return result === "card-in-use" && kind === "offer" ? null : result;
}

/**
 * The same, about a change of card. Whether anything is still owed goes by all the open bills. The state doesn't tell:
 * Stripe calls a subscription active once its latest bill is paid, even if an older one isn't.
 */
function sayCard(
  result: ChangeResult, kind: PremiumState["kind"], synced: boolean, details: MembershipDetails | null | undefined,
): { say: Said | null; showRow: boolean } {
  if (kind === "offer") return { say: null, showRow: true };
  const paid = result === "card-paid" || result === "card-partly-paid";
  // The row may be from before the payment.
  const showRow = synced || !(result === "card-unknown" || (paid && kind === "failed"));
  if (result === "card-amount-changed" && !details?.owed) {
    // A bill that is about to be charged isn't open yet, but it is owed.
    return { say: details && !details.billDue ? "card-nothing-owed" : "card-not-changed", showRow };
  }
  // Never beside a row that says a payment failed. Stripe can be slow to update it, or another may have failed since.
  const allPaid = showRow && kind === "failed" ? "card-changed" : "card-paid";
  if (!details) return { say: result === "card-paid" ? allPaid : result, showRow };
  const owes = details.owed !== null;
  if (paid && !owes) return { say: allPaid, showRow };
  if (paid) return { say: "card-partly-paid", showRow };
  if (result === "card-changed" && owes) return { say: "card-owing", showRow };
  return { say: result === "card-declined" && !owes ? null : result, showRow };
}

const MOST_RECEIPTS = 12;

export type MembershipDetails = {
  /** The one they pay with, saved or not. Null if there is none to show. */
  card: SavedCard | null;
  /** The others that they've saved, newest first. */
  saved: SavedCard[];
  receipts: { /** The invoice. */ id: string; date: number; /** Such as "Yearly plan". */ what: string; amount: number; currency: string; url: string }[];
  /** What Stripe will add to the next bill it makes. Below zero, it's credit that comes off it. Null if that isn't known. */
  balance: number | null;
  /** A bill for their subscription that Stripe has made and will charge within the hour. Null if there is none. */
  dueNow: { amount: number; currency: string } | null;
  /** Whether a payment for their subscription hasn't gone through yet. */
  billDue: boolean;
  /** Whether the owner has paused its payments in Stripe. It carries on, but nothing new is charged. */
  paymentsPaused: boolean;
  /** Which of all their subscriptions that's so for. */
  owing: Owing;
  /** What they owe for it on bills that can be paid now, newest first. Null if nothing. */
  owed: { amount: number; currency: string; bills: OpenBill[] } | null;
};
/** `url` is where to pay it at Stripe, if that's known. */
type OpenBill = { id: string; amount: number; date: number; url: string | null };

/**
 * The bills that a page said a new card would pay, as its form sends them back. Null is when they couldn't be read. Only
 * ever compared with what applies by then.
 */
export const billsShown = (bills: Pick<OpenBill, "id" | "amount">[] | null): string =>
  (bills ? bills.map(({ id, amount }) => `${id}.${amount}`).sort().join() : "unknown");

/** The card they pay with, the others they've saved and their latest payments, as Stripe has them now. Null if Stripe can't say, or is too slow. */
export async function membershipDetails(env: Env, billing: Billing, limit: Limit = startLimit()): Promise<MembershipDetails | null> {
  try {
    return await limit(() => readDetails(stripeFor(env, RETRIES), billing));
  } catch (error) {
    console.error(`The card and receipts of customer ${billing.stripeCustomerId} couldn't be read:`, errorForLog(error));
    return null;
  }
}

async function readDetails(
  stripe: Stripe, { stripeCustomerId: customer, stripeSubscriptionId: subscription, status, currency }: Billing,
): Promise<MembershipDetails> {
  const [{ method, balance, paymentsPaused }, cards, invoices] = await Promise.all([
    // Without a subscription, no card is going to be charged.
    subscription && isLive(status) ? readPayment(stripe, subscription, currency) : { method: null, balance: null, paymentsPaused: false },
    // People who have left can still remove theirs.
    cardsOf(stripe, customer),
    // By customer, so that people who have left keep theirs. All of them, because any could still be unpaid.
    invoicesOf(stripe, customer),
  ]);
  const own = invoices.filter((invoice) => subscription !== null && subscriptionOf(invoice) === subscription);
  const due = own.filter(isOwed);
  const drafts = own.filter((invoice) => invoice.status === "draft"), soon = drafts.filter(isOwed);
  const dueNow = soon.length === 0 ? null : { amount: soon.reduce((sum, invoice) => sum + invoice.amount_due, 0), currency: soon[0].currency };
  // Newest first, as Stripe lists them. A draft can't be paid until Stripe has finished it.
  const open = due.filter((invoice) => invoice.status === "open");
  const owed = open.length === 0 ? null : {
    amount: open.reduce((sum, invoice) => sum + invoice.amount_due, 0), currency: open[0].currency,
    bills: open.map(({ id, amount_due: amount, created, hosted_invoice_url: url }) =>
      ({ id, amount, date: ms(created), url: isStripeLink(url) ? url : null })),
  };
  const receipts = invoices.filter((invoice) => invoice.status === "paid" && invoice.amount_paid > 0).flatMap((invoice) => {
    if (!isStripeLink(invoice.invoice_pdf)) {
      console.error(`Invoice ${invoice.id} has no PDF at Stripe to link to`);
      return [];
    }
    return {
      id: invoice.id, date: ms(invoice.status_transitions.paid_at ?? invoice.created), what: paidFor(invoice),
      amount: invoice.amount_paid, currency: invoice.currency, url: invoice.invoice_pdf,
    };
  });
  return {
    card: method && describeCard(method), saved: savedAmong(cards, method),
    paymentsPaused, billDue: due.length > 0, owing: owingIn(invoices), dueNow, owed,
    receipts: receipts.sort((a, b) => b.date - a.date).slice(0, MOST_RECEIPTS),
    // Stripe only takes it off a draft once that is finished, so what will be left for the next bill isn't known yet.
    balance: drafts.some((invoice) => invoice.total > 0) ? null : balance,
  };
}

/** What someone paid for the plan they've just switched to. */
export type SwitchPayment = {
  /** In cents. 0 if their credit covered it. */
  amount: number; currency: string;
  /** What it was charged to. Null if Stripe didn't say. */
  card: SavedCard | null;
  /** Null when there was nothing to pay. */
  receipt: string | null;
};

/**
 * The payment that began the year they're in, as Stripe has it now. Null if they haven't paid for one, or if that can't be
 * read, so the page never says that someone was charged without knowing it.
 */
export async function switchPayment(
  env: Env, { billing, live }: Latest, details: Promise<MembershipDetails | null>, limit: Limit = startLimit(),
): Promise<SwitchPayment | null> {
  const bill = live?.find((s) => s.id === billing?.stripeSubscriptionId)?.latestBill;
  // The bill of someone on a trial is for the trial.
  if (!billing?.currency || billing.status !== "active" || billing.plan !== "yearly" || bill?.status !== "paid") return null;
  if (bill.amountDue === 0) return { amount: 0, currency: billing.currency, card: null, receipt: null };
  const [card, read] = await Promise.all([
    limit(() => cardThatPaid(stripeFor(env, RETRIES), bill.id)).catch((error) => {
      logFor(billing.stripeCustomerId, `The card that paid invoice ${bill.id} couldn't be read`, error);
      return null;
    }),
    details,
  ]);
  const receipt = read?.receipts.find(({ id }) => id === bill.id);
  return receipt ? { amount: receipt.amount, currency: receipt.currency, card, receipt: receipt.url } : null;
}

/** Asked of the payment itself, because the card in use may have changed since. Null if it wasn't one card. */
async function cardThatPaid(stripe: Stripe, invoice: string): Promise<SavedCard | null> {
  const { data } = await stripe.invoicePayments.list({
    invoice, status: "paid", expand: ["data.payment.payment_intent.payment_method"],
  });
  const intent = data.length === 1 ? data[0].payment.payment_intent : null;
  const method = intent && typeof intent !== "string" ? intent.payment_method : null;
  return method && typeof method !== "string" ? describeCard(method) : null;
}

/** Which plan a payment was for, going by how long the time it paid for lasts. Only "Premium" if that doesn't tell. */
function paidFor({ lines }: Stripe.Invoice): string {
  // Below zero is credit, such as for the rest of the plan they switched from.
  const plans = new Set(lines.data.filter(({ amount }) => amount > 0).map(({ period: { start, end } }): PlanName | null => {
    const days = Math.round((ms(end) - ms(start)) / DAY);
    return days >= 365 && days <= 366 ? "yearly" : days >= 28 && days <= 31 ? "monthly" : null;
  }));
  const [plan] = plans;
  return plans.size === 1 && plan ? `${PLAN_NAMES[plan]} plan` : "Premium";
}

export function isStripeLink(link: string | null | undefined): link is string {
  if (!link || !URL.canParse(link)) return false;
  const { protocol, hostname } = new URL(link);
  return protocol === "https:" && (hostname === "stripe.com" || hostname.endsWith(".stripe.com"));
}

/**
 * What a subscription would be charged to. Null if there's nothing, and undefined if that can't be told, such as when it's
 * paid in a way that Llama has no words for.
 */
export async function cardInUse(stripe: Stripe, { stripeCustomerId: customer, currency }: Billing, id: string): Promise<SavedCard | null | undefined> {
  try {
    const { method } = await readPayment(stripe, id, currency);
    return method ? describeCard(method) ?? undefined : null;
  } catch (error) {
    logFor(customer, `What subscription ${id} is paid with couldn't be read`, error);
    return undefined;
  }
}

/** What a subscription is paid with, which is its own card or else the customer's, the customer's balance in its currency, and whether it's paused. */
async function readPayment(
  stripe: Stripe, id: string, currency: string | null,
): Promise<Pick<MembershipDetails, "balance" | "paymentsPaused"> & { method: Stripe.PaymentMethod | null }> {
  const { default_payment_method: own, customer, pause_collection: paused } = await stripe.subscriptions.retrieve(id, {
    expand: ["default_payment_method", "customer.invoice_settings.default_payment_method"],
  });
  const known = typeof customer === "string" || customer.deleted ? null : customer;
  const method = own ?? known?.invoice_settings.default_payment_method ?? null;
  return {
    // Both were asked for in full, so an ID alone would mean that something is wrong.
    method: typeof method === "string" ? null : method,
    balance: known && known.currency === currency ? known.balance : null,
    paymentsPaused: paused !== null,
  };
}
