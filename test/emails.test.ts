import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sendCode, type User } from "../src/auth";
import { getBilling, syncCustomer } from "../src/billing";
import { type CountryCode, DAY, type Env, HOUR } from "../src/config";
import { localDaysUntil } from "../src/dates";
import { runEmailJob, sendEmail, syncAndWelcome } from "../src/emails";
import worker from "../src/index";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import { brokenDb, catchLogs, editBilling, ensureCustomer, get, IN_A_WEEK, NOW, resetDb, send, signIn, stopClock, switching } from "./helpers";

const RESEND = "/emails";
const TRIAL_END = IN_A_WEEK * 1000;
/** A year after NOW, in seconds. */
const RENEWS = Date.UTC(2027, 11, 29) / 1000;

let stripe: FakeStripe;
let user: User;
let cookie: string;
let logs: ReturnType<typeof catchLogs>;

beforeEach(async () => {
  await resetDb();
  stopClock(NOW);
  stripe = fakeStripe();
  ({ user, cookie } = await signIn());
  logs = catchLogs();
});

const at = (time: number) => void vi.setSystemTime(time);
const row = async (who = user) => (await getBilling(env, who.id))!;
const setBalance = (customer: string, balance: number) => void (stripe.customers.find((c) => c.id === customer)!.balance = balance);

/** A subscription in Stripe that the database hasn't heard of. Unless it's a trial, its first bill is paid. */
async function buys(o: Record<string, unknown> = {}, country: CountryCode = "AU", who = user) {
  const customer = await ensureCustomer(env, who, country);
  const currency = ({ AU: "aud", NZ: "nzd", SG: "sgd" } as const)[country];
  const subscription = stripe.addSubscription({ customer, currency, ...o });
  const price = stripe.prices.find((p) => p.id === subscription.items.data[0].price.id)!;
  stripe.addInvoice({
    customer, currency, subscription: subscription.id,
    amount_paid: subscription.status === "trialing" ? 0 : price.currency_options[currency].unit_amount,
  });
  return subscription;
}

/** The same, once its started email is out of the way. */
async function member(o: Record<string, unknown> = {}, country: CountryCode = "AU", who = user) {
  const subscription = await buys(o, country, who);
  await syncCustomer(env, subscription.customer);
  await env.DB.prepare("UPDATE billing SET started_email_for = stripe_subscription_id WHERE user_id = ?").bind(who.id).run();
  stripe.calls.length = 0;
  return subscription;
}

const trial = (o: Record<string, unknown> = {}) => ({ status: "trialing", periodEnd: IN_A_WEEK, ...o });

/** What Stripe does when a trial ends: a year begins. */
function ended(subscription: Record<string, any>) {
  subscription.status = "active";
  Object.assign(subscription.items.data[0], { current_period_start: IN_A_WEEK, current_period_end: IN_A_WEEK + 365 * 86_400 });
}

async function webhook(customer: string, o: { env?: Partial<Env> } = {}) {
  const body = JSON.stringify({ id: "evt_1", object: "event", type: "invoice.paid", data: { object: { id: "in_1", customer } } });
  const signature = await new Stripe("sk_test_fake").webhooks
    .generateTestHeaderStringAsync({ payload: body, secret: env.STRIPE_WEBHOOK_SECRET! });
  return send("/stripe/webhook", { method: "POST", body, headers: { "stripe-signature": signature } }, o);
}

/** Comes back from a payment page that was for this subscription. */
function welcomePage(subscription: Record<string, any>, o: { env?: Partial<Env> } = {}) {
  const id = `cs_test_${subscription.id}`;
  if (!stripe.sessions.some((s) => s.id === id)) {
    stripe.sessions.push({
      id, object: "checkout.session", status: "complete", mode: "subscription", customer: subscription.customer,
      client_reference_id: user.id, subscription: subscription.id, created: subscription.created,
    });
  }
  return get(`/premium/welcome?session_id=${id}`, { cookie, ...o });
}

const LINK = "https://llama.test/login?next=/account";
const asText = (heading: string, paragraphs: string[], button: string) => [heading, ...paragraphs, `${button}: ${LINK}`].join("\n\n");
const FEATURES = "You can now open your trips in Google Maps and make 10 AI plans a day.";
const NOTHING_TO_DO = "To keep Premium, you don't need to do anything.";
/** The middle of an email, without its heading and button. */
const said = (index = 0) => stripe.emails[index].text.split("\n\n").slice(1, -1);

/** The words in an HTML email's body, one entry for each block. */
const blocks = (html: string) => html.replace(/^.*<body[^>]*>/s, "").replace(/<\/(h1|p|td)>/g, "\n").replace(/<[^>]+>/g, "")
  .replaceAll("&#39;", "'").replaceAll("&amp;", "&").split("\n").map((line) => line.trim()).filter(Boolean);

describe("the email that Premium has started", () => {
  it("is sent once, however many webhooks and pages sync at once", async () => {
    const subscription = await buys(trial());
    const answers = await Promise.all([webhook(subscription.customer), welcomePage(subscription), webhook(subscription.customer)]);
    expect(answers.map((r) => r.status)).toEqual([200, 200, 200]);
    await webhook(subscription.customer);
    await welcomePage(subscription);
    await runEmailJob(env, NOW + HOUR);
    expect(stripe.emails).toHaveLength(1);
    expect(stripe.emails[0]).toMatchObject({ to: "mia@example.com", subject: "Your free trial of Llama Premium has started" });
    expect((await row()).startedEmailFor).toBe(subscription.id);
    expect(stripe.calls.filter((c) => c.path === RESEND).map((c) => c.idempotencyKey)).toEqual([`started/${subscription.id}`]);
    expect(logs.text()).toBe("");
  });

  it("is sent by the welcome page when it's first", async () => {
    await welcomePage(await buys(trial()));
    expect(stripe.emails).toHaveLength(1);
  });

  it.each<[CountryCode, "monthly" | "yearly", string, string]>([
    ["AU", "yearly", "A$59", "year"], ["AU", "monthly", "A$12", "month"], ["NZ", "yearly", "NZ$75", "year"],
    ["NZ", "monthly", "NZ$15", "month"], ["SG", "yearly", "S$50", "year"], ["SG", "monthly", "S$10", "month"],
  ])("on trial in %s, paying %s, has the plan's terms", async (country, plan, price, period) => {
    await webhook((await buys(trial({ plan }), country)).customer);
    expect(stripe.emails[0].text).toBe(asText("You're on Premium", [
      `Your trial is free until 5 January. We'll then charge you ${price} for the ${period}, and ${price} each ${period} after that until you cancel.`,
      "If you cancel before 5 January, you won't be charged.", FEATURES,
    ], "Go to your account"));
  });

  it.each<[CountryCode, "monthly" | "yearly", string, string, string]>([
    ["AU", "yearly", "A$59", "year", "29 December 2027"], ["AU", "monthly", "A$12", "month", "29 January"],
    ["NZ", "yearly", "NZ$75", "year", "29 December 2027"], ["SG", "monthly", "S$10", "month", "29 January"],
  ])("for someone who paid today in %s, %s, says so and nothing about a trial", async (country, plan, price, period, next) => {
    const periodEnd = plan === "yearly" ? RENEWS : Date.UTC(2027, 0, 29) / 1000;
    await webhook((await buys({ plan, periodEnd }, country)).customer);
    expect(stripe.emails[0].subject).toBe("Your Llama Premium plan has started");
    expect(stripe.emails[0].text).toBe(asText("You're on Premium", [
      `You've paid ${price} for the ${period}. We'll charge you ${price} each ${period} until you cancel. Your next payment is on ${next}.`,
      "You can cancel at any time in your account.", FEATURES,
    ], "Go to your account"));
    expect(stripe.emails[0].text + stripe.emails[0].html).not.toMatch(/trial/i);
  });

  it("gives what was really paid, and what will be, when credit comes off them", async () => {
    const subscription = await buys({ periodEnd: RENEWS });
    Object.assign(stripe.invoices.at(-1)!, { amount_due: 4700, amount_paid: 4700 });
    setBalance(subscription.customer, -900);
    await webhook(subscription.customer);
    expect(said()[0]).toBe("You've paid A$47 for the year, after A$12 of credit. We'll charge you A$59 each year until you cancel. "
      + "Your next payment is A$50 on 29 December 2027, after A$9 of credit.");
  });

  it("doesn't say they've paid if credit covered it", async () => {
    const subscription = await buys({ periodEnd: RENEWS });
    Object.assign(stripe.invoices.at(-1)!, { amount_due: 0, amount_paid: 0 });
    setBalance(subscription.customer, -6000);
    await webhook(subscription.customer);
    expect(said()[0]).toBe("Your credit covered the year, so you haven't been charged. We'll charge you A$59 each year until you cancel. "
      + "Your credit will cover the payment due on 29 December 2027.");
  });

  it.each([
    [-1200, "We'll then charge you A$47 for the year, after A$12 of credit, and A$59 each year after that until you cancel."],
    [500, "We'll then charge you A$64 for the year, including A$5 you owe, and A$59 each year after that until you cancel."],
    [-9000, "Your credit will then cover the year, and we'll charge you A$59 each year after that until you cancel."],
  ])("on trial, with a balance of %i, gives the real first charge", async (balance, words) => {
    const subscription = await buys(trial());
    setBalance(subscription.customer, balance);
    await webhook(subscription.customer);
    expect(said()[0]).toBe(`Your trial is free until 5 January. ${words}`);
  });

  it("mentions a move to monthly that is already waiting", async () => {
    const subscription = await buys({ periodEnd: RENEWS });
    switching(stripe, subscription, "monthly", RENEWS);
    await webhook(subscription.customer);
    expect(said()[0]).toBe("You've paid A$59 for the year. On 29 December 2027, you'll move to the monthly plan. "
      + "We'll then charge you A$12 each month until you cancel. Your next payment is on 29 December 2027.");
  });

  it.each([
    ["incomplete", { status: "incomplete" }], ["past_due", { status: "past_due" }], ["cancelled", { status: "canceled" }],
    ["set to end", trial({ cancel_at_period_end: true })], ["set to end on a day", trial({ cancel_at: IN_A_WEEK })],
  ])("isn't sent while the subscription is %s", async (_, o) => {
    const { customer } = await buys(o);
    expect((await webhook(customer)).status).toBe(200);
    await runEmailJob(env, NOW + HOUR);
    expect(stripe.emails).toEqual([]);
    expect((await row()).startedEmailFor).toBeNull();
  });

  it("waits while a bill hasn't been charged", async () => {
    const subscription = await buys();
    stripe.addDraft(subscription, 5900);
    await webhook(subscription.customer);
    expect(stripe.emails).toEqual([]);
    stripe.chargeDrafts();
    await runEmailJob(env, NOW + HOUR);
    expect(said()[0]).toContain("You've paid A$59");
  });

  it("goes by the subscription that Llama goes by, if there are two", async () => {
    const first = await buys(trial());
    await webhook(first.customer);
    await buys({ plan: "monthly", created: NOW / 1000 + 60 });
    await webhook(first.customer);
    await runEmailJob(env, NOW + HOUR);
    expect(stripe.emails).toHaveLength(1);
  });

  it("is sent again for a new subscription", async () => {
    const first = await buys(trial());
    await webhook(first.customer);
    Object.assign(first, { status: "canceled", ended_at: NOW / 1000 });
    await buys({ periodEnd: RENEWS, created: NOW / 1000 + 60 });
    await webhook(first.customer);
    expect(stripe.emails.map((e) => e.subject)).toEqual(["Your free trial of Llama Premium has started", "Your Llama Premium plan has started"]);
  });

  it.each([
    ["Resend refuses it", () => stripe.fail(RESEND, 422, 1)], ["Resend can't be reached", () => stripe.loseAnswer(`POST ${RESEND}`, 1)],
    ["Stripe can't give the balance", () => stripe.fail(/^GET \/v1\/subscriptions\/sub_/, 500, 2)],
  ])("is sent by the next hourly job if %s, and the webhook and page don't mind", async (_, breaks) => {
    const subscription = await buys(trial());
    breaks();
    expect((await webhook(subscription.customer)).status).toBe(200);
    expect(await row()).toMatchObject({ status: "trialing", startedEmailFor: null });
    expect(logs.error).toHaveBeenCalled();
    await runEmailJob(env, NOW + HOUR);
    expect(stripe.emails).toHaveLength(1);
    expect((await row()).startedEmailFor).toBe(subscription.id);
    for (const secret of ["@", "re_fake", "sk_test"]) expect(logs.text()).not.toContain(secret);
  });

  it("doesn't stop the welcome page if the database fails while claiming it", async () => {
    const subscription = await buys(trial());
    expect((await welcomePage(subscription, { env: brokenDb("started_email_for = ") })).status).toBe(200);
    expect(stripe.emails).toEqual([]);
    expect(logs.text()).toContain("D1 is down");
  });

  it("doesn't keep the webhook or page waiting", async () => {
    const subscription = await buys(trial());
    const held = stripe.holdNextRequest(`POST ${RESEND}`);
    const later: Promise<unknown>[] = [];
    const billing = await syncAndWelcome(env, subscription.customer, (work) => void later.push(work));
    expect(billing).toMatchObject({ stripeSubscriptionId: subscription.id, status: "trialing" });
    expect(stripe.emails).toEqual([]);
    held.arrive();
    await Promise.all(later);
    expect(stripe.emails).toHaveLength(1);
  });

  it("is given up on after 3 days, which is logged once", async () => {
    const subscription = await buys(trial());
    stripe.fail(RESEND, 500, 2);
    await webhook(subscription.customer);
    await runEmailJob(env, NOW + 3 * DAY);
    expect((await row()).startedEmailFor).toBeNull();
    logs.error.mockClear();
    for (const hour of [1, 2]) await runEmailJob(env, NOW + 3 * DAY + hour * HOUR);
    at(NOW + 3 * DAY + 3 * HOUR);
    await webhook(subscription.customer);
    expect(stripe.emails).toEqual([]);
    expect((await row()).startedEmailFor).toBe(subscription.id);
    expect(logs.text().match(new RegExp(subscription.id, "g"))).toHaveLength(1);
  });

  it("isn't sent for a customer who isn't ours", async () => {
    expect(await syncAndWelcome(env, "cus_stranger")).toBeNull();
    expect(stripe.emails).toEqual([]);
  });
});

describe("the email before a trial ends", () => {
  const send = (hoursLeft: number) => runEmailJob(env, TRIAL_END - hoursLeft * HOUR);

  it("is sent with 23 hours left, not with 25, and once", async () => {
    const { id } = await member(trial());
    await send(25);
    expect(stripe.calls).toEqual([]);
    await send(23);
    await send(22);
    await Promise.all([send(21), send(21)]);
    expect(stripe.emails).toHaveLength(1);
    // Once it's sent, nobody is asked about again.
    expect(stripe.calls.filter((c) => c.path === "/v1/subscriptions")).toHaveLength(1);
    expect(stripe.emails[0]).toMatchObject({ to: "mia@example.com", subject: "Your free trial ends tomorrow" });
    expect(stripe.emails[0].text).toBe(asText("Your free trial ends tomorrow", [
      "On 5 January, we'll charge you A$59 for a year of Llama Premium.", NOTHING_TO_DO,
      "If you don't want it, cancel before it ends and you won't be charged.",
    ], "Keep or cancel Premium"));
    expect((await row()).trialEmailFor).toBe(`${id}:${TRIAL_END}`);
    expect(stripe.calls.find((c) => c.path === RESEND)!.idempotencyKey).toBe(`trial/${id}:${TRIAL_END}`);
  });

  it("is sent once by two jobs at the same moment", async () => {
    await member(trial());
    await Promise.all([send(23), send(23), send(23)]);
    expect(stripe.emails).toHaveLength(1);
  });

  // The trial ends at 11:00 on 5 January in Sydney.
  it("says today if a retry is on the day it ends, there", async () => {
    await member(trial());
    stripe.fail(RESEND, 500, 1);
    await send(23);
    expect((await row()).trialEmailFor).toBeNull();
    await send(10);
    expect(stripe.emails[0].subject).toBe("Your free trial ends today");
    expect(stripe.emails[0].text).toContain("Your free trial ends today\n\nOn 5 January, we'll charge you A$59");
  });

  it.each<[CountryCode, "monthly" | "yearly", string]>([
    ["NZ", "monthly", "On 6 January, we'll charge you NZ$15 for a month of Llama Premium."],
    ["SG", "yearly", "On 5 January, we'll charge you S$50 for a year of Llama Premium."],
  ])("uses the customer's currency and time zone in %s", async (country, plan, words) => {
    // Already 6 January in Auckland, but still the 5th in Singapore.
    const end = Date.UTC(2027, 0, 5, 12);
    await member(trial({ plan, periodEnd: end / 1000 }), country);
    await runEmailJob(env, end - 23 * HOUR);
    expect(stripe.emails[0].subject).toBe("Your free trial ends tomorrow");
    expect(said()[0]).toBe(words);
  });

  it("waits for the day before when the clocks change", async () => {
    // Sydney's 3 October 2027 has 23 hours, so 24 hours before 00:30 on the 4th is 23:30 on the 2nd.
    const end = Date.UTC(2027, 9, 3, 13, 30);
    await member(trial({ periodEnd: end / 1000 }));
    await runEmailJob(env, end - DAY);
    expect(stripe.emails).toEqual([]);
    await runEmailJob(env, end - 23 * HOUR);
    expect(stripe.emails[0].subject).toBe("Your free trial ends tomorrow");
  });

  it.each([
    [-1200, ["On 5 January, we'll charge you A$47 for a year of Llama Premium, after A$12 of credit.", NOTHING_TO_DO,
      "If you don't want it, cancel before it ends and you won't be charged."]],
    [500, ["On 5 January, we'll charge you A$64 for a year of Llama Premium, including A$5 you owe.", NOTHING_TO_DO,
      "If you don't want it, cancel before it ends and you won't be charged."]],
    [-5900, ["On 5 January, your credit will cover a year of Llama Premium, so you won't be charged.", NOTHING_TO_DO,
      "If you don't want it, cancel before it ends."]],
  ])("gives the real amount with a balance of %i", async (balance, words) => {
    setBalance((await member(trial())).customer, balance);
    await send(23);
    expect(said()).toEqual(words);
  });

  it("gives the price of the plan they've moved to", async () => {
    const subscription = await member(trial());
    switching(stripe, subscription, "monthly", IN_A_WEEK);
    await send(23);
    expect(said()[0]).toBe("On 5 January, we'll charge you A$12 for a month of Llama Premium.");
  });

  it.each<[string, (s: Record<string, any>) => unknown]>([
    ["cancelled", (s) => Object.assign(s, { status: "canceled", ended_at: NOW / 1000 })],
    ["cancelling", (s) => (s.cancel_at_period_end = true)], ["set to end on a day", (s) => (s.cancel_at = IN_A_WEEK)],
    ["already charged", (s) => (ended(s), stripe.addInvoice({ customer: s.customer, subscription: s.id, amount_paid: 5900 }))],
    ["about to be charged for a bill already made", (s) => (ended(s), stripe.addDraft(s, 5900))],
    ["gone", () => (stripe.subscriptions.length = 0)],
  ])("isn't sent if Stripe says it's %s", async (_, change) => {
    change(await member(trial()));
    await send(2);
    expect(stripe.emails).toEqual([]);
    expect((await row()).trialEmailFor).toBeNull();
  });

  it("isn't sent once the trial's time is up, whatever its status", async () => {
    await member(trial());
    await runEmailJob(env, TRIAL_END);
    await runEmailJob(env, TRIAL_END + HOUR);
    expect(stripe.emails).toEqual([]);
  });

  it("waits if what will be charged can't be told", async () => {
    const { customer } = await member(trial());
    setBalance(customer, -1200);
    stripe.fail(/^GET \/v1\/subscriptions\/sub_/, 500, 2);
    await send(23);
    expect(stripe.emails).toEqual([]);
    await send(22);
    expect(said()[0]).toContain("A$47");
  });

  it("is sent again if the trial is made longer", async () => {
    const subscription = await member(trial());
    await send(23);
    subscription.items.data[0].current_period_end += 7 * 86_400;
    await syncCustomer(env, subscription.customer);
    await runEmailJob(env, TRIAL_END + 7 * DAY - 23 * HOUR);
    expect(stripe.emails).toHaveLength(2);
    expect(said(1)[0]).toContain("On 12 January");
  });
});

describe("the email before a yearly renewal", () => {
  const send = (days: number) => runEmailJob(env, RENEWS * 1000 - days * DAY);

  it("is sent 14 days before, not 15, and once each year", async () => {
    const subscription = await member({ periodEnd: RENEWS });
    await send(15);
    expect(stripe.calls).toEqual([]);
    await send(14);
    await send(13);
    expect(stripe.emails).toHaveLength(1);
    expect(stripe.emails[0].subject).toBe("Your Llama Premium plan renews on 29 December");
    expect(stripe.emails[0].text).toBe(asText("Your plan renews on 29 December", [
      "We'll charge you A$59 for another year of Llama Premium.", NOTHING_TO_DO,
      "If you don't want another year, cancel before 29 December and you won't be charged.",
    ], "Go to your account"));
    expect((await row()).renewalEmailFor).toBe(`${subscription.id}:${RENEWS * 1000}`);

    const next = Date.UTC(2028, 11, 29);
    Object.assign(subscription.items.data[0], { current_period_start: RENEWS, current_period_end: next / 1000 });
    await syncCustomer(env, subscription.customer);
    await runEmailJob(env, next - 15 * DAY);
    expect(stripe.emails).toHaveLength(1);
    await runEmailJob(env, next - 14 * DAY);
    expect(stripe.emails).toHaveLength(2);
  });

  it.each([["monthly plans", { plan: "monthly", periodEnd: RENEWS }], ["a trial", trial({ periodEnd: RENEWS })]])(
    "is never sent for %s", async (_, o) => {
      await member(o);
      await send(10);
      expect(stripe.emails).toEqual([]);
    });

  it("gives the monthly amount if a switch to monthly is waiting", async () => {
    switching(stripe, await member({ periodEnd: RENEWS }, "SG"), "monthly", RENEWS);
    await send(14);
    expect(said()).toEqual([
      "You'll move to the monthly plan that day. We'll charge you S$10 for the first month.", NOTHING_TO_DO,
      "If you don't want to stay on Premium, cancel before 29 December and you won't be charged.",
    ]);
  });

  it("isn't sent if the price of a waiting switch isn't known", async () => {
    switching(stripe, await member({ periodEnd: RENEWS }), "monthly", RENEWS);
    stripe.prices.splice(stripe.prices.findIndex((p) => p.id === "price_monthly"), 1);
    await send(14);
    expect(stripe.emails).toEqual([]);
    expect(logs.text()).toContain("isn't known");
  });

  it.each([
    [-1000, "We'll charge you A$49 for another year of Llama Premium, after A$10 of credit."],
    [-5900, "Your credit will cover another year of Llama Premium, so you won't be charged."],
  ])("gives the real amount with a balance of %i", async (balance, words) => {
    setBalance((await member({ periodEnd: RENEWS })).customer, balance);
    await send(14);
    expect(said()[0]).toBe(words);
  });

  it("isn't sent if Stripe says they're cancelling", async () => {
    (await member({ periodEnd: RENEWS })).cancel_at_period_end = true;
    await send(14);
    expect(stripe.emails).toEqual([]);
    expect((await row()).cancelAt).toBe(RENEWS * 1000);
    // Now that it's known here too, Stripe isn't asked again.
    stripe.calls.length = 0;
    await send(13);
    expect(stripe.calls).toEqual([]);
  });

  it.each([
    ["the latest bill", (s: Record<string, any>) => stripe.addInvoice({ customer: s.customer, subscription: s.id, status: "open", amount_due: 5900 })],
    ["an older bill, which could use up their credit,", (s: Record<string, any>) => {
      setBalance(s.customer, -1000);
      stripe.addInvoice({ customer: s.customer, subscription: s.id, status: "open", amount_due: 1200 });
      stripe.addInvoice({ customer: s.customer, subscription: s.id, amount_paid: 5900 });
    }],
  ])("waits until %s is paid", async (_, bill) => {
    bill(await member({ periodEnd: RENEWS }));
    await send(14);
    expect(stripe.emails).toEqual([]);
    for (const invoice of stripe.invoices) invoice.status = "paid";
    await send(13);
    expect(stripe.emails).toHaveLength(1);
  });

  it("isn't sent again after it has renewed", async () => {
    const subscription = await member({ periodEnd: RENEWS });
    Object.assign(subscription.items.data[0], { current_period_end: Date.UTC(2028, 11, 29) / 1000 });
    await send(1);
    expect(stripe.emails).toEqual([]);
  });
});

describe("the hourly job", () => {
  it("carries on when Stripe or Resend fails for one person", async () => {
    const others = await Promise.all(["ana@example.com", "bo@example.com"].map((email) => signIn(email)));
    const first = await member(trial({ periodEnd: IN_A_WEEK - 60 }));
    for (const other of others) await member(trial(), "AU", other.user);
    stripe.subscriptions[1].items.data = [];
    stripe.fail(RESEND, 500, 1);
    await runEmailJob(env, TRIAL_END - 23 * HOUR);
    expect(stripe.emails.map((e) => e.to)).toEqual(["bo@example.com"]);
    expect(logs.text()).toContain(stripe.subscriptions[1].customer);
    expect(logs.text()).not.toContain("@");
    expect((await row()).trialEmailFor).toBeNull();
    expect(first.status).toBe("trialing");
  });

  it("is what the hourly trigger runs", async () => {
    await member(trial());
    at(TRIAL_END - 23 * HOUR);
    const ctx = createExecutionContext();
    await worker.scheduled!(createScheduledController({ cron: "0 * * * *" }), env, ctx);
    await waitOnExecutionContext(ctx);
    expect(stripe.emails).toHaveLength(1);
  });

  it("sends while new sales are closed", async () => {
    await member(trial());
    await runEmailJob({ ...env, PREMIUM_SALES: "closed" }, TRIAL_END - 23 * HOUR);
    const other = await signIn("ana@example.com"), { customer } = await buys(trial(), "AU", other.user);
    expect((await webhook(customer, { env: { PREMIUM_SALES: "closed" } })).status).toBe(200);
    expect(stripe.emails.map((e) => e.to)).toEqual(["mia@example.com", "ana@example.com"]);
  });

  it.each([[{ STRIPE_SECRET_KEY: "" }], [{ STRIPE_WEBHOOK_SECRET: "" }], [{ STRIPE_SECRET_KEY: "sk_live_x", SHOW_CODES: "true" }]])(
    "does nothing while memberships are off: %o", async (off) => {
      await member(trial());
      await runEmailJob({ ...env, ...off }, TRIAL_END - 23 * HOUR);
      expect(stripe.calls).toEqual([]);
      expect(logs.text()).toBe("");
    });

  it.each([["SITE_URL"], ["RESEND_API_KEY"]] as const)("without %s, sends nothing and logs it once", async (name) => {
    for (const email of ["ana@example.com", "bo@example.com"]) await member(trial(), "AU", (await signIn(email)).user);
    const { customer } = await buys(trial());
    const without = { [name]: "" };
    expect((await webhook(customer, { env: without })).status).toBe(200);
    expect(logs.error).toHaveBeenCalledOnce();
    expect(logs.text()).toContain(name);
    logs.error.mockClear();
    await runEmailJob({ ...env, ...without }, TRIAL_END - 23 * HOUR);
    expect(logs.error).toHaveBeenCalledOnce();
    expect(logs.text()).toContain(name);
    expect(stripe.emails).toEqual([]);
    expect(await row()).toMatchObject({ status: "trialing", startedEmailFor: null });
  });
});

describe("how the emails look", () => {
  const all = async () => {
    await webhook((await buys(trial())).customer);
    await runEmailJob(env, TRIAL_END - 23 * HOUR);
    const other = await signIn("ana@example.com");
    await webhook((await buys({ periodEnd: RENEWS }, "AU", other.user)).customer);
    await runEmailJob(env, RENEWS * 1000 - 14 * DAY);
    expect(stripe.emails).toHaveLength(4);
    return stripe.emails.map((e) => ({ ...e, html: e.html! }));
  };

  it("says the same in HTML as in plain text", async () => {
    for (const { html, text } of await all()) {
      const plain = text.split("\n\n");
      expect(blocks(html)).toEqual(["Llama", ...plain.slice(0, -1), plain.at(-1)!.split(": ")[0]]);
      expect(html).toContain(`href="${LINK}"`);
    }
  });

  it("uses only what mail apps show: tables and inline styles, with nothing fetched", async () => {
    for (const { html } of await all()) {
      expect(html).toMatch(/^<!DOCTYPE html>/);
      expect(html).not.toMatch(/<(img|svg|script|link|style)|url\(|class=/i);
      expect(html.match(/https?:/g)).toHaveLength(1);
      expect(html).toContain("max-width:560px");
    }
  });

  it("escapes what is put into the HTML", async () => {
    await webhook((await buys(trial())).customer, { env: { SITE_URL: 'https://llama.test/"><b>&' } });
    expect(stripe.emails[0].html).not.toContain("<b>");
    expect(stripe.emails[0].html).toContain("https://llama.test/&quot;&gt;&lt;b&gt;&amp;/login");
  });

  it("links to a page that leads to Account, signed in or not", async () => {
    expect((await get("/login?next=/account", { cookie })).headers.get("location")).toBe("/account");
    expect(await (await get("/login?next=/account")).text()).toContain('name="next" value="/account"');
  });
});

describe("sending an email", () => {
  const email = { to: "mia@example.com", subject: "Hi", text: "Hello" };

  it("goes to Resend with its key, if it has one", async () => {
    expect(await sendEmail(env, { ...email, html: "<p>Hello</p>", key: "k" })).toBe(true);
    expect(await sendEmail(env, email)).toBe(true);
    expect(stripe.emails).toEqual([{ ...email, html: "<p>Hello</p>" }, email]);
    expect(stripe.calls.map((c) => c.idempotencyKey)).toEqual(["k", null]);
  });

  it("logs only the status if Resend refuses it", async () => {
    stripe.fail(RESEND, 422);
    expect(await sendEmail(env, email)).toBe(false);
    expect(logs.text()).toContain("422");
    for (const secret of ["mia", "Hi", "Hello", "re_fake"]) expect(logs.text()).not.toContain(secret);
  });

  it("prints the plain text in development without a Resend key, but not the address", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const dev = { ...env, RESEND_API_KEY: "", DEV_MODE: "true" };
    expect(await sendEmail(dev, { ...email, html: "<p>Hello</p>" })).toBe(true);
    expect(await sendEmail({ ...dev, DEV_MODE: "" }, email)).toBe(false);
    const printed = log.mock.calls.join();
    log.mockRestore();
    expect(printed).toContain("Hi\n\nHello");
    expect(printed).not.toMatch(/<p>|mia@/);
    expect(stripe.calls).toEqual([]);
  });

  it("links to your own computer in development, without SITE_URL", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await webhook((await buys(trial())).customer, { env: { DEV_MODE: "true", RESEND_API_KEY: "", SITE_URL: "" } });
    const printed = log.mock.calls.join();
    log.mockRestore();
    expect(printed).toContain("http://localhost:8787/login?next=/account");
    expect((await row()).startedEmailFor).not.toBeNull();
  });
});

describe("sign-in codes", () => {
  it("are emailed as before", async () => {
    expect(await sendCode(env, "ana@example.com", "1.2.3.4")).toEqual({ ok: true });
    const [{ to, subject, text, html }] = stripe.emails, code = subject.slice(0, 6);
    expect(code).toMatch(/^\d{6}$/);
    expect({ to, subject, text, html }).toEqual({
      to: "ana@example.com", subject: `${code} is your Llama sign-in code`, html: undefined,
      text: `Your Llama sign-in code is ${code}\n\nIt works for 10 minutes. If you didn't ask for it, you can ignore this email.`,
    });
  });

  it("say so if they can't be sent, and log no address or code", async () => {
    stripe.fail(RESEND, 422);
    expect(await sendCode(env, "ana@example.com", "1.2.3.4"))
      .toEqual({ ok: false, message: "We couldn't send the email. Check the address, then try again." });
    expect(logs.text()).toContain("422");
    expect(logs.text()).not.toMatch(/ana|\d{6}/);
  });
});

it("counts days by the customer's calendar", () => {
  const zone = "Australia/Sydney", end = Date.UTC(2027, 0, 5);
  expect([0, 10, 12, 24, 36].map((hours) => localDaysUntil(end, zone, end - hours * HOUR))).toEqual([0, 0, 1, 1, 2]);
});

it("leaves other people's rows alone", async () => {
  await member(trial());
  const other = await signIn("ana@example.com");
  await member(trial({ periodEnd: RENEWS }), "NZ", other.user);
  await runEmailJob(env, TRIAL_END - 23 * HOUR);
  expect((await row(other.user)).trialEmailFor).toBeNull();
  await editBilling({ status: "canceled" });
  await runEmailJob(env, TRIAL_END - 22 * HOUR);
  expect(stripe.emails).toHaveLength(1);
});
