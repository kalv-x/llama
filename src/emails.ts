import { html } from "hono/html";
import type Stripe from "stripe";
import { type Billing, isEnding, type LiveSubscription, ms, type Synced, syncCustomer } from "./billing";
import { COUNTRIES, DAY, type Env, isDev, type PlanName, PLANS_PER_USER_PER_DAY } from "./config";
import { money, PERIOD } from "./countries";
import { localDate, localDaysUntil } from "./dates";
import { errorForLog, membersOn, RETRIES, siteUrl, stripeFor } from "./stripe";

/** How long Resend, and Stripe when it's asked for the next bill, get to answer, in milliseconds. */
const PATIENCE = 10_000;
/** After this long, a welcome would only confuse. */
const WELCOME_FOR = 3 * DAY;
const TRIAL_NOTICE = DAY, RENEWAL_NOTICE = 14 * DAY;
/** With less time than this left, a renewal's email can't wait any more than a trial's. */
const SOON = 2 * DAY;
/**
 * How many people each run of the job sees to. Cloudflare's free plan stops a run at 50 requests, database calls
 * included, and one that is stopped can't undo anything. Each person takes 10 at most: 6 to sync, then the next bill,
 * the claim, the sending and undoing the claim. With 2 to choose them, that's 42.
 */
export const BATCH = 4;

const print = ({ subject, text }: { subject: string; text: string }) =>
  console.log(`An email that would be sent:\n\n${subject}\n\n${text}\n`);

type Email = { to: string; subject: string; text: string; html?: string; key?: string };

/** Sends an email and says whether it went. */
export const sendEmail = async (env: Env, email: Email): Promise<boolean> => (await tryEmail(env, email)) === "sent";

/**
 * Sends an email. "limited" means that Resend takes no more for now, whoever it's to. `key` stops Resend from sending the same one twice within a day. Never logs
 * the address, or Resend's message, which can repeat it.
 */
export async function tryEmail(env: Env, { to, subject, text, html, key }: Email): Promise<"sent" | "limited" | "failed"> {
  if (!env.RESEND_API_KEY) {
    if (isDev(env)) print({ subject, text });
    else console.error("An email wasn't sent, because RESEND_API_KEY isn't set.");
    return isDev(env) ? "sent" : "failed";
  }
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json", ...(key && { "Idempotency-Key": key }),
      },
      body: JSON.stringify({ from: env.EMAIL_FROM, to: [to], subject, text, html }),
      signal: AbortSignal.timeout(PATIENCE),
    });
    if (response.ok) return "sent";
    const problem = await response.json<{ name?: unknown } | null>().then((answer) => answer?.name, () => null);
    // It took this one before, but its answer was lost and the words have changed since.
    if (response.status === 409 && problem === "invalid_idempotent_request") return "sent";
    const known = typeof problem === "string" && /^[a-z_]{1,60}$/.test(problem) ? [problem] : [];
    console.error("Resend refused an email:", response.status, ...known);
    // Too many a second, a day or a month. The free plan sends 100 a day.
    return response.status === 429 ? "limited" : "failed";
  } catch (error) {
    console.error("Resend couldn't be reached:", errorForLog(error));
    return "failed";
  }
}

/** Whether anyone can sign in with any address here, so that no email about Premium may go to one. */
const isOpenSite = (env: Env): boolean => env.SHOW_CODES === "true";

/** Whether an email about Premium is only printed. While developing, people have made-up addresses. */
const isPrinted = (env: Env, address: string): boolean =>
  isOpenSite(env) || (isDev(env) && /@example\.(com|net|org)$|\.test$/i.test(address));

/** Why no email about Premium can be sent. Null if they can. */
function setupProblem(env: Env): string | null {
  if (isDev(env)) return null;
  const needed = isOpenSite(env) ? ["SITE_URL"] as const : ["SITE_URL", "RESEND_API_KEY"] as const;
  const missing = needed.filter((name) => !env[name]);
  return missing.length ? `Emails about Premium can't be sent without ${missing.join(" and ")}.` : null;
}

/**
 * Syncs a customer and, the first time their subscription is seen running, emails them its terms. Returns what is saved,
 * or null if they aren't in our database. Only the sync can make it throw. `later` is given the sending, so that nobody
 * waits for it. Without it, this waits.
 */
export async function syncAndWelcome(env: Env, customerId: string, later?: (work: Promise<void>) => void): Promise<Billing | null> {
  const synced = await syncCustomer(env, customerId, RETRIES);
  if (!synced) return null;
  const work = sendStarted(env, synced, Date.now()).catch((error) => logFailure(customerId, error));
  if (later) later(work);
  else await work;
  return synced.billing;
}

const logFailure = (customer: string, error: unknown) =>
  console.error(`Emails for customer ${customer} couldn't be dealt with:`, errorForLog(error));

/** What each kind of email is due for, in the order they're sent. `?1` is now. */
const DUE = [
  `status IN ('trialing', 'active') AND started_email_for IS NOT stripe_subscription_id`,
  `status = 'trialing' AND current_period_end > ?1 AND current_period_end <= ?1 + ${TRIAL_NOTICE}
    AND trial_email_for IS NOT stripe_subscription_id || ':' || current_period_end`,
  `status = 'active' AND plan = 'yearly' AND current_period_end > ?1 AND current_period_end <= ?1 + ${RENEWAL_NOTICE}
    AND renewal_email_for IS NOT stripe_subscription_id || ':' || current_period_end`,
];

/**
 * Sends the next few emails that are due. One that can't be sent is tried again by a later run, while it's still of use.
 * All places but one go by how urgent it is:
 * 0. started emails, trials and renewals that are soon, unless they were tried in the last day.
 * 1. trials and renewals that are soon, and were.
 * 2. everything else.
 * The last place is for whoever hasn't been tried for longest, so that those who keep failing can't take them all.
 */
export async function runEmailJob(env: Env, now: number): Promise<void> {
  if (!membersOn(env)) return;
  const problem = setupProblem(env);
  if (problem) return console.error(problem);
  const { results } = await env.DB.prepare(
    `WITH due AS (
       SELECT stripe_customer_id AS customer, current_period_end AS ends,
         CASE WHEN email_tried_at > ?1 - ${DAY} THEN email_tried_at ELSE 0 END AS tried,
         CASE ${DUE.map((due, i) => `WHEN ${due} THEN ${i}`).join(" ")} END AS kind
       FROM billing WHERE (cancel_at IS NULL OR cancel_at > current_period_end) AND kind IS NOT NULL
     ), placed AS (
       SELECT customer, ROW_NUMBER() OVER (ORDER BY tried, kind, ends) AS turn, ROW_NUMBER() OVER (ORDER BY CASE
         WHEN kind = 2 AND ends > ?1 + ${SOON} THEN 2 WHEN tried = 0 THEN 0 WHEN kind = 0 THEN 2 ELSE 1 END, tried, kind, ends) AS place
       FROM due
     )
     SELECT customer FROM placed ORDER BY CASE WHEN place < ${BATCH} THEN place ELSE ${BATCH} + turn END LIMIT ${BATCH}`,
  ).bind(now).all<{ customer: string }>();
  if (!results.length) return;
  const customers = results.map((r) => r.customer);
  // Written first, so that it counts however the run ends.
  await env.DB.prepare(`UPDATE billing SET email_tried_at = ? WHERE stripe_customer_id IN (${customers.map(() => "?")})`)
    .bind(now, ...customers).run();
  for (const customer of customers) {
    try {
      // The row may be old, so what is sent goes by what Stripe says now. The next run is the retry.
      // Old bills are left to other syncs, because voiding them would take more requests than there's room for.
      const synced = await syncCustomer(env, customer, 0, { voidOldBills: false });
      if (!synced) continue;
      // One email each at most, to keep to the number of requests.
      if (synced.billing.startedEmailFor !== synced.billing.stripeSubscriptionId) await sendStarted(env, synced, now);
      else await sendReminder(env, synced, now);
    } catch (error) {
      logFailure(customer, error);
    }
  }
}

/** The subscription Llama goes by, if it's running, will be charged for again, and has no bill still to be paid. Not while its payments are paused. */
function renewing({ billing, subscriptions }: Synced): LiveSubscription | null {
  const main = subscriptions.find((s) => s.id === billing.stripeSubscriptionId);
  // If they differ, another sync has just saved something newer, and what follows from that is for it to do.
  if (!main || main.status !== billing.status || (main.status !== "trialing" && main.status !== "active")) return null;
  return main.ending || isEnding(billing) || main.billDue !== false || main.paymentsPaused ? null : main;
}

async function sendStarted(env: Env, synced: Synced, now: number): Promise<void> {
  const { billing, startedAt } = synced, { stripeSubscriptionId: id, status } = billing;
  if (!id || startedAt === null || billing.startedEmailFor === id || (status !== "trialing" && status !== "active")) return;
  if (now - startedAt > WELCOME_FOR) {
    if (await claim(env, billing, "started", id)) {
      console.error(`Subscription ${id} is over 3 days old, so its welcome email won't be sent`);
    }
    return;
  }
  const main = renewing(synced);
  if (main) await sendAbout(env, billing, main, now, "started", id, (next) => startedEmail(billing, main, next));
}

/** The email before a trial ends or a yearly plan renews, if it's time for one. */
async function sendReminder(env: Env, synced: Synced, now: number): Promise<void> {
  const { billing } = synced, { status, plan, currentPeriodEnd: end } = billing;
  const main = renewing(synced), kind = status === "trialing" ? "trial" : "renewal";
  if (!main || end === null || end <= now || end > now + (kind === "trial" ? TRIAL_NOTICE : RENEWAL_NOTICE)) return;
  if (kind === "renewal" && plan !== "yearly") return;
  const days = localDaysUntil(end, COUNTRIES[billing.country].timeZone, now);
  // When the clocks go forward, the day after tomorrow can be less than 24 hours away.
  if (kind === "trial" && days > 1) return;
  await sendAbout(env, billing, main, now, kind, `${main.id}:${end}`, (next) =>
    (kind === "trial" ? trialEmail(next, days === 0 ? "today" : "tomorrow") : renewalEmail(next)));
}

/** Where the row says which subscription, or which of its dates, each email was last sent for. */
const SENT = {
  started: { column: "started_email_for", field: "startedEmailFor" }, trial: { column: "trial_email_for", field: "trialEmailFor" },
  renewal: { column: "renewal_email_for", field: "renewalEmailFor" },
} as const;
type Kind = keyof typeof SENT;

/** Writes down that an email is being sent, and gives who to. Null if something else has done so, and then it's not for us to send. */
function claim(env: Env, { userId }: Billing, kind: Kind, value: string): Promise<{ to: string } | null> {
  const { column } = SENT[kind];
  return env.DB.prepare(
    `UPDATE billing SET ${column} = ? WHERE user_id = ? AND ${column} IS NOT ?
     RETURNING (SELECT email FROM users WHERE users.id = billing.user_id) AS "to"`,
  ).bind(value, userId, value).first<{ to: string }>();
}

/** Sends an email that depends on the next payment, once for each `value`. */
async function sendAbout(
  env: Env, billing: Billing, main: LiveSubscription, now: number, kind: Kind, value: string, write: (next: Payment) => Message,
): Promise<void> {
  const { column, field } = SENT[kind];
  if (billing[field] === value) return;
  const problem = setupProblem(env);
  if (problem) return console.error(problem);
  const next = await nextPayment(env, billing, main, now);
  if (!next) return;

  const email = { ...await compose(env, write(next)), key: `${kind}/${value}` };
  const claimed = await claim(env, billing, kind, value);
  if (!claimed) return;
  if (isPrinted(env, claimed.to)) return print(email);
  if (await sendEmail(env, { ...email, to: claimed.to })) return;
  await env.DB.prepare(`UPDATE billing SET ${column} = ? WHERE user_id = ? AND ${column} = ?`)
    .bind(billing[field], billing.userId, value).run();
}

/** The next payment, as Stripe will take it. */
export type Payment = {
  amount: number; currency: string; plan: PlanName;
  /** What the plan costs each time, and what this bill comes to before the balance. */
  price: number; total: number;
  /** What they owe from before or, below zero, their account credit. */
  balance: number;
  /**
   * The day the period ends. Stripe charges about an hour later, which can be the next day, but cancelling is too late by
   * then. So this is the only date that is given.
   */
  day: string;
  /** Whether it's the first for a plan they're moving to. */
  switches: boolean;
  /** The day Premium is set to end, if that's after this payment. */
  ends: string | null;
};

/** Null if there won't be one, or not all of it is known, which is logged. */
async function nextPayment(env: Env, billing: Billing, main: LiveSubscription, now: number): Promise<Payment | null> {
  const unknown = (why: string) => {
    console.error(`No email was sent about subscription ${main.id}, because its next payment isn't known: ${why}`);
    return null;
  };
  const saved = savedPayment(billing, now);
  // With the second, a switch is waiting to a price that Stripe no longer has.
  if (!saved || (main.nextPriceId !== null && billing.nextChangeAt === null)) return unknown("its plan or price is missing");
  let bill: Stripe.Invoice;
  try {
    bill = await stripeFor(env, 0).invoices.createPreview({ subscription: main.id }, { timeout: PATIENCE });
  } catch (error) {
    // They have only just cancelled.
    if ((error as Stripe.errors.StripeError).code === "invoice_upcoming_none") return null;
    return unknown(errorForLog(error));
  }
  // The period has only just ended, so this is the bill after the one that the email would be about.
  if (Math.abs(ms(bill.next_payment_attempt ?? bill.period_end) - billing.currentPeriodEnd!) > DAY) return unknown("Stripe has moved on to a later one");
  return { ...saved, amount: bill.amount_due, total: bill.total, balance: bill.starting_balance };
}

/** The next payment going by what is saved, so without any credit or money owed. Null if not all of it is known. */
export function savedPayment(billing: Billing, now: number): Payment | null {
  const { currentPeriodEnd: end, nextChangeAt, currency, country, cancelAt } = billing;
  const switches = end !== null && nextChangeAt !== null && nextChangeAt <= end;
  const plan = switches ? billing.nextPlan : billing.plan, price = switches ? billing.nextAmount : billing.amount;
  if (end === null || !plan || price === null || !currency) return null;
  const day = (ms: number) => localDate(ms, COUNTRIES[country].timeZone, now);
  const ends = cancelAt === null || isEnding(billing) ? null : day(cancelAt);
  return { amount: price, currency, plan, price, total: price, balance: 0, switches, day: day(end), ends };
}

/** Whether Premium ends before the time that this would usually pay for is up, so that Stripe only charges for part of it. */
const isPart = ({ ends, total, price }: Payment): boolean => ends !== null && total < price;

/** What this pays for: `what`, unless it's only part of that. */
const paidFor = (next: Payment, what: string): string => (isPart(next) ? `Llama Premium until ${next.ends}` : what);

/** Whether they pay the price, and the same each time after. */
const isUsual = (next: Payment): boolean => next.amount === next.price && !isPart(next);

/** How long they go on being charged. */
const howLong = ({ ends }: Payment): string => (ends ? `until Premium ends on ${ends}` : "until you cancel");
const ENDS_THEN = "It ends that day.";

/** Why the amount isn't the price of what it's for, to go straight after it. Empty if it is. */
function because({ balance, total, currency }: Payment, what: string): string {
  if (balance > 0) return `: ${money(total, currency)} for ${what}, plus ${money(balance, currency)} you owe from an earlier bill`;
  return balance < 0 ? `, because you have ${money(-balance, currency)} of account credit` : "";
}

/** Such as "A$59 for a year of Llama Premium", with why if what they pay isn't its price. */
const amountFor = (next: Payment, what: string): string =>
  money(next.amount, next.currency) + (next.balance > 0 ? "" : ` for ${what}`) + because(next, what);

/** What they pay each time, after a first payment that is different. */
const usually = (next: Payment): string =>
  (isPart(next) ? ENDS_THEN : `After that, it's ${money(next.price, next.currency)} each ${PERIOD[next.plan]} ${howLong(next)}.`);

/** The same when account credit pays for it all. Some may be left for later payments too, so no date is given for those. */
const credited = (next: Payment, what: string): string =>
  `Your account credit will pay for ${paidFor(next, what)}. ${isPart(next) ? ENDS_THEN
    : `Premium is then ${money(next.price, next.currency)} a ${PERIOD[next.plan]} ${howLong(next)}, and we'll use any credit you have left first.`}`;

/** What they pay on the day they move to another plan, and from then on. */
function newPlanPayment(next: Payment): string {
  const { amount, price, plan, currency } = next, first = paidFor(next, `the first ${PERIOD[plan]}`);
  if (amount === 0) return credited(next, first);
  if (isUsual(next)) return `We'll charge you ${money(price, currency)} then, and each ${PERIOD[plan]} ${howLong(next)}.`;
  return `We'll charge you ${money(amount, currency)} then${because(next, first)}. ${usually(next)}`;
}

export type Message = { subject: string; heading: string; paragraphs: string[]; button: string };

const FEATURES = `You can now open your trips in Google Maps and make ${PLANS_PER_USER_PER_DAY} AI plans a day.`;
const nothingToDo = ({ ends }: Payment): string =>
  (ends ? `Premium ends on ${ends}. To keep it until then, you don't need to do anything.` : "To keep Premium, you don't need to do anything.");

export function startedEmail(billing: Billing, { latestBill }: Pick<LiveSubscription, "latestBill">, next: Payment): Message {
  const { amount, price, plan, currency, day, switches } = next, period = PERIOD[plan];
  const heading = "You're on Premium", button = "Go to your account";
  if (billing.status === "trialing") {
    const first = paidFor(next, `the first ${period}`);
    const then = amount === 0 ? credited(next, first)
      : isUsual(next) ? `We'll then charge you ${money(price, currency)} a ${period} ${howLong(next)}.`
      : `We'll then charge you ${amountFor(next, first)}. ${usually(next)}`;
    return {
      subject: "Your free trial of Llama Premium has started", heading, button,
      paragraphs: [`Your trial is free until ${day}. ${then}`, `If you cancel before ${day}, you won't be charged.`, FEATURES],
    };
  }
  const then = switches ? `On ${day}, you'll move to the ${plan} plan. ${newPlanPayment(next)}`
    : amount === 0 ? credited(next, `the next ${period}, starting ${day}`)
    : `Your next payment is ${money(amount, currency)} on ${day}${
      isUsual(next) ? `, then the same each ${period}${next.ends ? ` ${howLong(next)}` : ""}.`
        : `${isPart(next) && next.balance <= 0 ? `, for ${paidFor(next, "")}` : ""}${because(next, paidFor(next, `the next ${period}`))}. ${usually(next)}`}`;
  return {
    subject: "Your Llama Premium plan has started", heading, button,
    paragraphs: [[...paidToday(billing, latestBill), then, "You can cancel at any time in your account."].join(" "), FEATURES],
  };
}

/** What they paid for the plan they have now. Nothing if that isn't known, or the bill wasn't paid after all. */
function paidToday({ plan, amount: price, currency }: Billing, bill: LiveSubscription["latestBill"]): string[] {
  if (bill?.status !== "paid" || !plan || price === null || !currency) return [];
  const period = PERIOD[plan], { amountDue: paid } = bill;
  if (paid === 0) return [`Your account credit paid for this ${period}, so you haven't been charged.`];
  if (paid > price) {
    return [`You've paid ${money(paid, currency)}: ${money(price, currency)} for the ${period}, plus ${money(paid - price, currency)} you owed from an earlier bill.`];
  }
  // Credit can also be for the rest of a plan they switched from, so it isn't called account credit.
  return [`You've paid ${money(paid, currency)} for the ${period}${paid < price ? `, after ${money(price - paid, currency)} of credit` : ""}.`];
}

/** The end of how to avoid the next charge, which isn't said if there is none. */
const uncharged = ({ amount }: Payment): string => (amount === 0 ? "." : " and you won't be charged.");

export function trialEmail(next: Payment, when: "today" | "tomorrow"): Message {
  const { day, plan, amount } = next, heading = `Your free trial ends ${when}`, what = paidFor(next, `a ${PERIOD[plan]} of Llama Premium`);
  return {
    subject: heading, heading, button: "Keep or cancel Premium",
    paragraphs: [
      amount === 0 ? `On ${day}, your account credit will pay for ${what}, so you won't be charged.`
        : `On ${day}, we'll charge you ${amountFor(next, what)}.`,
      nothingToDo(next), `If you don't want Premium, cancel before the trial ends${uncharged(next)}`,
    ],
  };
}

export function renewalEmail(next: Payment): Message {
  const { day, plan, amount, switches } = next, what = paidFor(next, `another ${PERIOD[plan]} of Llama Premium`);
  const happens = switches ? `plan changes to ${plan} on ${day}` : `plan renews on ${day}`;
  return {
    subject: `Your Llama Premium ${happens}`, heading: `Your ${happens}`, button: "Go to your account",
    paragraphs: [
      switches ? `You'll move to the ${plan} plan that day. ${newPlanPayment(next)}`
        : amount === 0 ? `Your account credit will pay for ${what}, so you won't be charged.`
        : `We'll charge you ${amountFor(next, what)}.`,
      nothingToDo(next), `If you don't want ${switches ? "Premium" : isPart(next) ? "Premium until then" : `another ${PERIOD[plan]}`}, cancel before ${day}${uncharged(next)}`,
    ],
  };
}

/** The email itself. Its button leads to the Account page, by way of signing in. */
export async function compose(env: Env, message: Message): Promise<{ subject: string; text: string; html: string }> {
  const url = `${siteUrl(env)}/login?next=/account`;
  return { subject: message.subject, text: asText(message, url), html: await asHtml(message, url) };
}

const asText = ({ heading, paragraphs, button }: Message, url: string): string =>
  [heading, ...paragraphs, `${button}: ${url}`].join("\n\n");

const INK = "#1b2559", FONT = "font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif";

/**
 * Mail apps have no stylesheet, web fonts or drawings, so it's a table with its styles written on it. Each background has
 * its text colour beside it, so that an app that changes colours for dark mode changes both.
 */
async function asHtml({ subject, heading, paragraphs, button }: Message, url: string): Promise<string> {
  const table = html`role="presentation" cellpadding="0" cellspacing="0" border="0"`;
  return String(await html`<!DOCTYPE html>
<html lang="en-AU">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${subject}</title>
</head>
<body style="margin:0;padding:0;background-color:#ffffff;color:${INK}">
<table ${table} width="100%" bgcolor="#ffffff" style="background-color:#ffffff;color:${INK}"><tr><td align="center" style="padding:16px">
<table ${table} width="100%" style="max-width:560px;border:1px solid #c3cbe0;text-align:left">
<tr><td bgcolor="#f9be1a" style="padding:16px 24px;background-color:#f9be1a;color:${INK};${FONT};font-size:24px;line-height:28px;font-weight:bold">Llama</td></tr>
<tr><td bgcolor="#ffffff" style="padding:28px 24px;background-color:#ffffff;color:${INK};${FONT};font-size:17px;line-height:26px">
<h1 style="margin:0 0 16px;font-size:26px;line-height:32px">${heading}</h1>
${paragraphs.map((words) => html`<p style="margin:0 0 16px">${words}</p>
`)}<table ${table}><tr><td bgcolor="#c2143f" style="background-color:#c2143f;border-radius:3px"><a href="${url}" style="display:inline-block;padding:13px 22px;color:#ffffff;font-weight:bold;text-decoration:none">${button}</a></td></tr></table>
</td></tr>
</table>
</td></tr></table>
</body>
</html>
`);
}
