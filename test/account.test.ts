import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { User } from "../src/auth";
import { ensureCustomer, getBilling, syncCustomer } from "../src/billing";
import type { CountryCode } from "../src/config";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import { brokenDb, catchLogs, get, type Page, readPage, resetDb, signIn, stopClock } from "./helpers";

const NOW = Date.UTC(2026, 11, 29);
const IN_A_WEEK = Date.UTC(2027, 0, 5) / 1000, NEXT_YEAR = Date.UTC(2028, 0, 5) / 1000;
const MANAGE = 'action="/premium/manage"';
const CANCEL = '<button class="button quiet" name="cancel" value="1">Cancel Premium</button>';
const FAILED = "We couldn't take your payment. Update your card or approve the payment to keep Premium.";
const LOST = "We couldn't take your payment. Update your card or approve the payment to get Premium back.";
const PORTAL_PROBLEM = "We couldn't open the billing page. Try again in a minute.";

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

const visit = (path: string, o: Parameters<typeof readPage>[1] = {}) => readPage(path, { cookie, ...o });
const from = (country: string) => ({ headers: { "cf-ipcountry": country } });

/** Someone with a subscription that the database has heard about. */
async function subscriber(o: Record<string, unknown> = {}, country: CountryCode = "AU") {
  const customer = await ensureCustomer(env, user, country);
  const subscription = stripe.addSubscription({ customer, periodEnd: NEXT_YEAR, ...o });
  await syncCustomer(env, customer);
  stripe.calls.length = 0;
  return subscription;
}

/** Changes the row by hand, for what a sync only saves when something is wrong in Stripe. */
const edit = (changes: Partial<Record<string, string | number | null>>) =>
  env.DB.prepare(`UPDATE billing SET ${Object.keys(changes).map((k) => `${k} = ?`).join(", ")}`)
    .bind(...Object.values(changes)).run();

/** Sets the subscription to change plan later, as the portal does. */
function switching(subscription: Record<string, any>, plan: "monthly" | "yearly", at: number) {
  stripe.schedules.push({
    id: "sub_sched_1", object: "subscription_schedule", current_phase: { start_date: subscription.created, end_date: at },
    phases: [
      { start_date: subscription.created, end_date: at, items: [{ price: subscription.items.data[0].price.id }] },
      { start_date: at, end_date: at + 30 * 86_400, items: [{ price: `price_${plan}` }] },
    ],
  });
  subscription.schedule = "sub_sched_1";
}

/** They can manage what they have, and nothing is for sale. */
function expectSubscriber({ main, text }: Page) {
  expect(main).toContain(MANAGE);
  expect(main).toContain("Manage billing</button>");
  for (const offer of ["/premium/checkout", 'href="/premium', 'type="radio"', "<select"]) expect(main).not.toContain(offer);
  expect(text).not.toMatch(/free plan|Subscribe|Save \d|null|undefined|NaN/);
}

/** They have nothing to manage, and one way to get Premium. */
function expectNone({ main, text }: Page) {
  expect(main).not.toContain("/premium/manage");
  expect(main).toContain('<a class="button" href="/premium">Get Premium</a>');
  expect(text).not.toMatch(/\$\d|null|undefined|NaN/);
}

describe("the Account page", () => {
  it("shows who is signed in", async () => {
    const page = await visit("/account");
    expect(page.html).toContain("<title>Account | Llama</title>");
    expect(page.main).toContain("<h1>Account</h1>");
    expect(page.text).toContain("mia@example.com");
  });

  it("signs people in first, then brings them back", async () => {
    for (const path of ["/account", "/account?updated=1"]) {
      const response = await get(path);
      expect(response.status).toBe(303);
      const login = response.headers.get("location")!;
      expect(login).toBe(`/login?next=${encodeURIComponent(path)}`);
      expect((await get(login, { cookie })).headers.get("location")).toBe(path);
    }
    expect(stripe.calls).toEqual([]);
  });

  it("shows only their own membership", async () => {
    await subscriber();
    const ana = await signIn("ana@example.com");
    const page = await visit("/account", { cookie: ana.cookie });
    expectNone(page);
    expect(page.text).toContain("ana@example.com");
  });

  it.each(["/account", "/account?updated=1"])("%s fails if it can't be told what they have", async (path) => {
    await subscriber();
    const response = await get(path, { cookie, env: brokenDb("FROM billing") });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toMatch(/free plan|Premium ended/);
    expect(logs.text()).toContain("D1 is down");
  });

  it("says that the billing page didn't open, and nothing for other problems", async () => {
    await subscriber();
    const page = await visit("/account?problem=portal");
    expectSubscriber(page);
    expect(page.main).toContain(`<p class="problem" role="alert">${PORTAL_PROBLEM}</p>`);
    for (const problem of ["", "checkout", "checking", "toString", "<b>"]) {
      expect((await visit(`/account?problem=${encodeURIComponent(problem)}`)).main).not.toContain('role="alert"');
    }
  });

  it("asks Stripe first after a change, and only then", async () => {
    stripe.addSubscription({ customer: await ensureCustomer(env, user, "AU"), periodEnd: NEXT_YEAR });
    stripe.calls.length = 0;
    expectNone(await visit("/account"));
    expect(stripe.calls).toEqual([]);
    const page = await visit("/account?updated=1");
    expectSubscriber(page);
    expect(page.text).toContain("You're on the yearly plan");
    expect((await getBilling(env, user.id))!.status).toBe("active");
  });

  it("uses no inline styles or scripts", async () => {
    const pages = [await visit("/account")];
    await subscriber({ status: "past_due" });
    pages.push(await visit("/account"));
    for (const { main } of pages) expect(main).not.toMatch(/ style="|<script| on\w+="/);
  });
});

describe("someone without a subscription", () => {
  it("is on the free plan", async () => {
    const page = await visit("/account");
    expectNone(page);
    expect(page.text).toContain("You're on the free plan.");
  });

  it.each([null, "incomplete"])("is on the free plan if one never began (%s)", async (status) => {
    await ensureCustomer(env, user, "AU");
    await edit({ status });
    const page = await visit("/account");
    expectNone(page);
    expect(page.text).toContain("You're on the free plan.");
  });

  it("is told when Premium ended, where they live", async () => {
    // Already the next day in Auckland. It was once set to end later than it did.
    const ended_at = Date.UTC(2026, 11, 27, 14) / 1000;
    await subscriber({ status: "canceled", cancel_at: IN_A_WEEK, ended_at }, "NZ");
    const page = await visit("/account");
    expectNone(page);
    expect(page.text).toContain("Premium ended 28 December.");
    expect(page.text).not.toContain("free plan");
  });

  it("is told the year too if that was long ago", async () => {
    await subscriber({ status: "canceled", ended_at: Date.UTC(2025, 0, 5) / 1000 });
    expect((await visit("/account")).text).toContain("Premium ended 5 January 2025.");
  });

  it.each([null, IN_A_WEEK * 1000])("is told that Premium ended without a date if it isn't known (%s)", async (cancel_at) => {
    await subscriber({ status: "canceled" });
    // A date still to come was a plan that something else overtook.
    await edit({ cancel_at });
    const page = await visit("/account");
    expectNone(page);
    expect(page.text).toContain("Premium ended.");
  });
});

describe("what a subscriber sees", () => {
  it("on trial", async () => {
    await subscriber({ status: "trialing", periodEnd: IN_A_WEEK });
    const page = await visit("/account");
    expectSubscriber(page);
    expect(page.text).toContain("Your trial ends 5 January, then A$59 a year.");
    expect(page.main).not.toContain("Cancel Premium");
  });

  it("active, yearly", async () => {
    await subscriber();
    const page = await visit("/account");
    expectSubscriber(page);
    expect(page.text).toContain("You're on the yearly plan, A$59 a year. It renews on 5 January 2028.");
    expect(page.text).toContain("about A$5 a month");
    expect(page.main).not.toContain("Cancel Premium");
  });

  it("active, monthly", async () => {
    await subscriber({ plan: "monthly", currency: "nzd", periodEnd: IN_A_WEEK }, "NZ");
    const page = await visit("/account");
    expect(page.text).toContain("You're on the monthly plan, NZ$15 a month. It renews on 5 January.");
    expect(page.text).not.toContain("about");
  });

  it.each([["active", NEXT_YEAR], ["trialing", IN_A_WEEK]])("cancelled but still running (%s)", async (status, periodEnd) => {
    await subscriber({ status, periodEnd, cancel_at: IN_A_WEEK });
    const page = await visit("/account");
    expectSubscriber(page);
    expect(page.text).toContain("Premium ends 5 January.");
    expect(page.text).not.toMatch(/renews|A\$/);
    expect(page.main).not.toContain("Cancel Premium");
  });

  it("switching to monthly", async () => {
    const subscription = await subscriber({ periodEnd: IN_A_WEEK });
    switching(subscription, "monthly", IN_A_WEEK);
    const page = await visit("/account?updated=1");
    expectSubscriber(page);
    expect(page.text).toContain("Yearly until 5 January, then A$12 a month.");
    expect(page.text).not.toMatch(/renews|trial/);
    expect(page.main).not.toContain("Cancel Premium");
  });

  it("switching when the trial ends", async () => {
    const subscription = await subscriber({ status: "trialing", periodEnd: IN_A_WEEK });
    switching(subscription, "monthly", IN_A_WEEK);
    const page = await visit("/account?updated=1");
    expect(page.text).toContain("Yearly until 5 January, then A$12 a month. Your free trial runs until 5 January.");
    expect(page.text).not.toContain("A$59");
  });

  it("switching after the trial has turned into a paid period", async () => {
    const subscription = await subscriber({ status: "trialing", periodEnd: IN_A_WEEK });
    switching(subscription, "monthly", NEXT_YEAR);
    const page = await visit("/account?updated=1");
    expect(page.text).toContain("Yearly until 5 January 2028, then A$12 a month. Your trial ends 5 January, then A$59 a year.");
  });

  it.each(["past_due", "unpaid", "paused"])("a payment has failed (%s)", async (status) => {
    for (const cancel_at of [null, IN_A_WEEK]) {
      await resetDb();
      ({ user, cookie } = await signIn());
      await subscriber({ status, cancel_at });
      const page = await visit("/account");
      expectSubscriber(page);
      // Only someone whose payment is being retried still has Premium to keep.
      expect(page.text).toContain(status === "past_due" ? FAILED : LOST);
      expect(page.main).toContain(CANCEL);
      // Both buttons are in the form that opens Stripe.
      expect(page.main.slice(page.main.indexOf(MANAGE)).split("</form>")[0]).toContain(CANCEL);
    }
  });

  it("the price they pay, not today's", async () => {
    await subscriber();
    await edit({ amount: 4900 });
    const { text } = await visit("/account");
    expect(text).toContain("A$49 a year");
    expect(text).toContain("about A$4 a month");
    expect(text).not.toContain("A$59");
  });

  it("dates where they live and the currency they pay, wherever they are", async () => {
    const late = Date.UTC(2027, 0, 4, 14) / 1000;
    await subscriber({ status: "trialing", currency: "sgd", periodEnd: late }, "SG");
    expect((await visit("/account", from("AU"))).text).toContain("Your trial ends 4 January, then S$50 a year.");
    await edit({ country: "AU" });
    expect((await visit("/account", from("SG"))).text).toContain("Your trial ends 5 January, then S$50 a year.");
  });

  it("nothing for sale, whatever the address says", async () => {
    await subscriber();
    await edit({ amount: 4900 });
    const plain = await visit("/account");
    expect((await visit("/account?country=SG&plan=monthly&feature=route&problem=checkout", from("FR"))).main).toBe(plain.main);
  });

  describe("when something isn't known", () => {
    const nothing = { plan: null, amount: null, currency: null, current_period_end: null };

    it.each<[string, Record<string, string | number | null>, string]>([
      ["trialing", nothing, "You're on a free trial."],
      ["trialing", { current_period_end: null }, "You're on a free trial, then A$59 a year."],
      ["trialing", { plan: null }, "Your trial ends 5 January 2028."],
      ["trialing", { amount: null }, "Your trial ends 5 January 2028, then the yearly plan starts."],
      ["trialing", { currency: null }, "Your trial ends 5 January 2028, then the yearly plan starts."],
      ["active", nothing, "You have Premium."],
      ["active", { plan: null }, "You have Premium. It renews on 5 January 2028."],
      ["active", { amount: null }, "You're on the yearly plan. It renews on 5 January 2028."],
      ["active", { currency: null }, "You're on the yearly plan. It renews on 5 January 2028."],
      ["active", { current_period_end: null }, "You're on the yearly plan, A$59 a year."],
      ["active", { ...nothing, cancel_at: NEXT_YEAR * 1000 }, "Premium ends 5 January 2028."],
      ["active", { ...nothing, next_change_at: NEXT_YEAR * 1000 }, "Your current plan runs until 5 January 2028, then a new plan starts."],
      ["active", { next_change_at: NEXT_YEAR * 1000 }, "Yearly until 5 January 2028, then a new plan starts."],
      ["active", { next_change_at: NEXT_YEAR * 1000, next_plan: "monthly" }, "Yearly until 5 January 2028, then the monthly plan starts."],
      ["active", { ...nothing, next_change_at: NEXT_YEAR * 1000, next_plan: "monthly", next_amount: 1200 },
        "Your current plan runs until 5 January 2028, then the monthly plan starts."],
      ["past_due", nothing, FAILED],
    ])("(%s, %o) says what is", async (status, changes, expected) => {
      await subscriber({ status });
      await edit(changes);
      const page = await visit("/account");
      expectSubscriber(page);
      expect(page.text).toContain(expected);
      if (changes.amount === null || changes.plan === null || changes.currency === null) expect(page.text).not.toMatch(/\$\d/);
    });
  });
});
