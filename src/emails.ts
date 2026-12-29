import { html } from "hono/html";
import { type Billing, type LiveSubscription, type Synced, syncCustomer } from "./billing";
import { COUNTRIES, DAY, type Env, isDev, type PlanName, PLANS_PER_USER_PER_DAY } from "./config";
import { money, PERIOD } from "./countries";
import { localDate, localDaysUntil } from "./dates";
import { type MembershipDetails, membershipDetails } from "./membership";
import { errorForLog, membersOn, RETRIES, siteUrl } from "./stripe";

/** How long Resend gets to answer, in milliseconds. */
const PATIENCE = 10_000;
/** After this long, a welcome would only confuse. */
const WELCOME_FOR = 3 * DAY;
const TRIAL_NOTICE = DAY, RENEWAL_NOTICE = 14 * DAY;

/**
 * Sends an email and says whether it went. `key` stops Resend from sending the same one twice within a day. Never logs
 * the address, or Resend's answer, which can repeat it.
 */
export async function sendEmail(
  env: Env, { to, subject, text, html, key }: { to: string; subject: string; text: string; html?: string; key?: string },
): Promise<boolean> {
  if (!env.RESEND_API_KEY) {
    if (isDev(env)) console.log(`An email that would be sent:\n\n${subject}\n\n${text}\n`);
    else console.error("An email wasn't sent, because RESEND_API_KEY isn't set.");
    return isDev(env);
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
    if (!response.ok) console.error("Resend refused an email:", response.status);
    return response.ok;
  } catch (error) {
    console.error("Resend couldn't be reached:", errorForLog(error));
    return false;
  }
}

/** Why no email about Premium can be sent. Null if they can. */
function setupProblem(env: Env): string | null {
  if (isDev(env)) return null;
  const missing = (["SITE_URL", "RESEND_API_KEY"] as const).filter((name) => !env[name]);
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

/** Sends the emails that are due, each hour. One that can't be sent is tried again by the next job, while it's still of use. */
export async function runEmailJob(env: Env, now: number): Promise<void> {
  if (!membersOn(env)) return;
  const problem = setupProblem(env);
  if (problem) return console.error(problem);
  // Whoever's time is nearly up goes first, in case the job is cut short.
  const { results } = await env.DB.prepare(
    `SELECT stripe_customer_id AS customer FROM billing
     WHERE (status IN ('trialing', 'active') AND started_email_for IS NOT stripe_subscription_id)
       OR (current_period_end > ?1 AND cancel_at IS NULL AND (
         (status = 'trialing' AND current_period_end <= ?2
           AND trial_email_for IS NOT stripe_subscription_id || ':' || current_period_end)
         OR (status = 'active' AND plan = 'yearly' AND current_period_end <= ?3
           AND renewal_email_for IS NOT stripe_subscription_id || ':' || current_period_end)))
     ORDER BY current_period_end`,
  ).bind(now, now + TRIAL_NOTICE, now + RENEWAL_NOTICE).all<{ customer: string }>();
  // One at a time, because Resend only takes a few each second.
  for (const { customer } of results) {
    try {
      // The row may be old, so what is sent goes by what Stripe says now.
      const synced = await syncCustomer(env, customer, RETRIES);
      if (!synced) continue;
      await sendStarted(env, synced, now);
      await sendReminder(env, synced, now);
    } catch (error) {
      logFailure(customer, error);
    }
  }
}

/** The subscription Llama goes by, if it's running, will be charged for again, and has no bill still to be paid. */
function renewing({ billing, subscriptions }: Synced): LiveSubscription | null {
  const main = subscriptions.find((s) => s.id === billing.stripeSubscriptionId);
  // If they differ, another sync has just saved something newer, and what follows from that is for it to do.
  if (!main || main.status !== billing.status || (main.status !== "trialing" && main.status !== "active")) return null;
  return main.ending || billing.cancelAt !== null || main.billDue !== false ? null : main;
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

/** Writes down that an email is being sent. False if something else has done so, and then it's not for us to send. */
async function claim(env: Env, { userId }: Billing, kind: Kind, value: string): Promise<boolean> {
  const { column } = SENT[kind];
  const { meta } = await env.DB.prepare(`UPDATE billing SET ${column} = ? WHERE user_id = ? AND ${column} IS NOT ?`)
    .bind(value, userId, value).run();
  return meta.changes > 0;
}

/** Sends an email that depends on the next payment, once for each `value`. */
async function sendAbout(
  env: Env, billing: Billing, main: LiveSubscription, now: number, kind: Kind, value: string, write: (next: Payment) => Message,
): Promise<void> {
  const { column, field } = SENT[kind];
  if (billing[field] === value) return;
  const problem = setupProblem(env);
  if (problem) return console.error(problem);
  const details = await membershipDetails(env, billing);
  // That has been logged.
  if (!details) return;
  const next = nextPayment(billing, main, details, now);
  if (!next) return console.error(`The next payment for subscription ${main.id} isn't known, so its ${kind} email wasn't sent`);

  const person = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(billing.userId).first<{ email: string }>();
  if (!person) return;
  const message = write(next), url = `${siteUrl(env)}/login?next=/account`;
  const email = { to: person.email, subject: message.subject, text: asText(message, url), html: await asHtml(message, url), key: `${kind}/${value}` };
  if (!(await claim(env, billing, kind, value)) || await sendEmail(env, email)) return;
  await env.DB.prepare(`UPDATE billing SET ${column} = ? WHERE user_id = ? AND ${column} = ?`)
    .bind(billing[field], billing.userId, value).run();
}

/** The next payment that Stripe will take. `extra` is what they owe from before or, below zero, the credit that comes off. */
type Payment = { day: string; plan: PlanName; price: number; extra: number; currency: string; switches: boolean };

/** Null unless all of it is known, and the plan they have now too. */
function nextPayment(billing: Billing, main: LiveSubscription, { balance, billDue }: MembershipDetails, now: number): Payment | null {
  const { currentPeriodEnd: end, nextChangeAt, currency, country } = billing;
  // A switch is waiting, but Stripe no longer has its price.
  if (main.nextPriceId !== null && nextChangeAt === null) return null;
  // An older bill that is still to be paid can use the balance first.
  if (billDue && balance !== 0) return null;
  const switches = end !== null && nextChangeAt !== null && nextChangeAt <= end;
  const plan = switches ? billing.nextPlan : billing.plan, price = switches ? billing.nextAmount : billing.amount;
  if (end === null || !plan || price === null || !currency || !billing.plan || billing.amount === null) return null;
  // Here the balance is only unknown if it's in another currency, so it doesn't come off this.
  return { day: localDate(end, COUNTRIES[country].timeZone, now), plan, price, extra: balance ?? 0, currency, switches };
}

const isCovered = ({ price, extra }: Payment): boolean => price + extra <= 0;
const charged = ({ price, extra, currency }: Payment): string => money(price + extra, currency);
/** Why an amount isn't the plan's price, such as ", after A$12 of credit". */
const because = (extra: number, currency: string, owe = "owe"): string =>
  (extra < 0 ? `, after ${money(-extra, currency)} of credit` : extra > 0 ? `, including ${money(extra, currency)} you ${owe}` : "");

type Message = { subject: string; heading: string; paragraphs: string[]; button: string };

const FEATURES = `You can now open your trips in Google Maps and make ${PLANS_PER_USER_PER_DAY} AI plans a day.`;
const NOTHING_TO_DO = "To keep Premium, you don't need to do anything.";

function startedEmail(billing: Billing, { latestBill }: LiveSubscription, next: Payment): Message {
  const { day, plan, price, extra, currency } = next, period = PERIOD[plan];
  const each = `${money(price, currency)} each ${period}`;
  const heading = "You're on Premium", button = "Go to your account";
  if (billing.status === "trialing") {
    const first = isCovered(next) ? `Your credit will then cover the ${period}, and we'll charge you ${each}`
      : `We'll then charge you ${charged(next)} for the ${period}${because(extra, currency)}, and ${each}`;
    return {
      subject: "Your free trial of Llama Premium has started", heading, button,
      paragraphs: [`Your trial is free until ${day}. ${first} after that until you cancel.`,
        `If you cancel before ${day}, you won't be charged.`, FEATURES],
    };
  }
  const then = next.switches ? `On ${day}, you'll move to the ${plan} plan. We'll then charge you ${each} until you cancel.`
    : `We'll charge you ${each} until you cancel.`;
  const payment = isCovered(next) ? `Your credit will cover the payment due on ${day}.`
    : extra === 0 ? `Your next payment is on ${day}.`
    : `Your next payment is ${charged(next)} on ${day}${because(extra, currency)}.`;
  return {
    subject: "Your Llama Premium plan has started", heading, button,
    paragraphs: [`${paidToday(billing, latestBill)} ${then} ${payment}`, "You can cancel at any time in your account.", FEATURES],
  };
}

/** What they paid for the plan they have now, which is less than its price if credit came off. */
function paidToday({ plan, amount, currency }: Billing, bill: LiveSubscription["latestBill"]): string {
  const period = PERIOD[plan!], paid = bill?.amountDue ?? amount!;
  if (paid === 0) return `Your credit covered the ${period}, so you haven't been charged.`;
  return `You've paid ${money(paid, currency!)} for the ${period}${because(paid - amount!, currency!, "owed")}.`;
}

function trialEmail(next: Payment, when: "today" | "tomorrow"): Message {
  const { day, plan, extra, currency } = next, heading = `Your free trial ends ${when}`, covered = isCovered(next);
  const time = `a ${PERIOD[plan]} of Llama Premium`;
  return {
    subject: heading, heading, button: "Keep or cancel Premium",
    paragraphs: [
      covered ? `On ${day}, your credit will cover ${time}, so you won't be charged.`
        : `On ${day}, we'll charge you ${charged(next)} for ${time}${because(extra, currency)}.`,
      NOTHING_TO_DO, `If you don't want it, cancel before it ends${covered ? "" : " and you won't be charged"}.`,
    ],
  };
}

function renewalEmail(next: Payment): Message {
  const { day, plan, extra, currency, switches } = next, covered = isCovered(next);
  const time = switches ? `the first ${PERIOD[plan]}` : `another ${PERIOD[plan]} of Llama Premium`;
  return {
    subject: `Your Llama Premium plan renews on ${day}`, heading: `Your plan renews on ${day}`, button: "Go to your account",
    paragraphs: [
      (switches ? `You'll move to the ${plan} plan that day. ` : "")
        + (covered ? `Your credit will cover ${time}, so you won't be charged.`
          : `We'll charge you ${charged(next)} for ${time}${because(extra, currency)}.`),
      NOTHING_TO_DO,
      `If you don't want ${switches ? "to stay on Premium" : "another year"}, cancel before ${day}${covered ? "" : " and you won't be charged"}.`,
    ],
  };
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
