import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { User } from "../src/auth";
import { getBilling } from "../src/billing";
import type { CountryCode } from "../src/config";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import {
  brokenDb, catchLogs, ensureCustomer, editBilling, from, get, IN_A_WEEK, NEXT_YEAR, NOW, type Page, readPage, resetDb, signIn, stopClock, subscribe, switching,
} from "./helpers";

const CHANGE_CARD = 'action="/account/card"';
const CANCEL = '<a href="/account/cancel">Cancel Premium</a>';
const FAILED = "We couldn't take your payment. Change your card to keep Premium.";
const LOST = "We couldn't take your payment, so Premium is off. Change your card to get it back.";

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

/** Someone with a subscription that the database has heard about. */
const subscriber = (o?: Record<string, unknown>, country?: CountryCode) => subscribe(stripe, user, o, country);

/** The names of the panels, and the tag on the first one. */
const panels = ({ main }: Page) => [...main.matchAll(/<h2>([^<]*)<\/h2>/g)].map((m) => m[1]);
const tag = ({ main }: Page) => main.match(/<span class="status[^"]*">([^<]*)<\/span>/)?.[1];

/** They can look after what they have, and nothing is for sale. */
function expectSubscriber(page: Page) {
  const { main, text } = page;
  expect(panels(page)).toEqual(["Premium", "Card", "Receipts"]);
  expect(main).toContain(CHANGE_CARD);
  expect(main).toContain("Change card</button>");
  for (const offer of ["/premium/checkout", 'href="/premium', 'type="radio"', "<select"]) expect(main).not.toContain(offer);
  expect(text).not.toMatch(/free plan|Subscribe|Save \d|null|undefined|NaN/);
}

/** They have nothing to manage, and one way to get Premium. */
function expectNone(page: Page) {
  const { main, text } = page;
  expect(panels(page)).toEqual(["Premium", "Card", "Receipts"]);
  expect(text).toContain("Card No card in use.");
  expect(main).not.toContain(CHANGE_CARD);
  expect(main).toContain('<a class="button" href="/premium">Get Premium</a>');
  expect(text).not.toMatch(/\$\d|null|undefined|NaN/);
}

describe("the Account page", () => {
  it("shows who is signed in", async () => {
    const page = await visit("/account");
    expect(page.html).toContain("<title>Account | Llama</title>");
    expect(page.main).toContain("<h1>Account</h1>");
    expect(page.text).toContain("M Account mia@example.com");
    expect(page.main).toContain('<span class="avatar" aria-hidden="true">M</span>');
    expect(page.main).toMatch(/<form method="post" action="\/logout"><button[^>]*>Sign out<\/button><\/form>/);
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

  it("asks Stripe first after a change, and only then", async () => {
    stripe.addSubscription({ customer: await ensureCustomer(env, user, "AU"), periodEnd: NEXT_YEAR });
    stripe.calls.length = 0;
    expectNone(await visit("/account"));
    expect(stripe.calls.filter((c) => c.path === "/v1/subscriptions")).toEqual([]);
    const page = await visit("/account?updated=1");
    expectSubscriber(page);
    expect(page.text).toContain("Plan Yearly");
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
    expect(page.text).toContain("Receipts No receipts yet.");
    expect(tag(page)).toBe("Not active");
  });

  it.each([null, "incomplete"])("is on the free plan if one never began (%s)", async (status) => {
    await ensureCustomer(env, user, "AU");
    await editBilling({ status });
    const page = await visit("/account");
    expectNone(page);
    expect(page.text).toContain("You're on the free plan.");
    expect(page.text).toContain("Receipts No receipts yet.");
    expect(tag(page)).toBe("Not active");
  });

  it("is told when Premium ended, where they live", async () => {
    // Already the next day in Auckland. It was once set to end later than it did.
    const ended_at = Date.UTC(2026, 11, 27, 14) / 1000;
    await subscriber({ status: "canceled", cancel_at: IN_A_WEEK, ended_at }, "NZ");
    const page = await visit("/account");
    expectNone(page);
    expect(page.text).toContain("Premium ended 28 December");
    expect(tag(page)).toBe("Ended");
    expect(page.text).not.toContain("free plan");
  });

  it("is told the year too if that was long ago", async () => {
    await subscriber({ status: "canceled", ended_at: Date.UTC(2025, 0, 5) / 1000 });
    expect((await visit("/account")).text).toContain("Premium ended 5 January 2025");
  });

  it.each([null, IN_A_WEEK * 1000])("is told that Premium ended without a date if it isn't known (%s)", async (cancel_at) => {
    await subscriber({ status: "canceled" });
    // A date still to come was a plan that something else overtook.
    await editBilling({ cancel_at });
    const page = await visit("/account");
    expectNone(page);
    expect(tag(page)).toBe("Ended");
    expect(page.text).toContain("You're on the free plan.");
    expect(page.text).not.toContain("5 January");
  });
});

describe("what a subscriber sees", () => {
  it("on trial", async () => {
    await subscriber({ status: "trialing", periodEnd: IN_A_WEEK });
    const page = await visit("/account");
    expectSubscriber(page);
    expect(tag(page)).toBe("Free trial");
    expect(page.text).toContain("Plan Yearly A$59 a year First payment 5 January Switch to monthly");
    expect(page.main).toContain(CANCEL);
  });

  it("active, yearly", async () => {
    await subscriber();
    const page = await visit("/account");
    expectSubscriber(page);
    expect(tag(page)).toBe("Active");
    expect(page.text).toContain("Plan Yearly A$59 a year Next payment 5 January 2028 Switch to monthly");
    expect(page.text).not.toContain("a month");
    expect(page.main).toContain(CANCEL);
  });

  it("active, monthly", async () => {
    await subscriber({ plan: "monthly", currency: "nzd", periodEnd: IN_A_WEEK }, "NZ");
    const page = await visit("/account");
    expect(page.text).toContain("Plan Monthly NZ$15 a month Next payment 5 January Yearly saves you NZ$105 a year.");
  });

  it.each([["active", NEXT_YEAR], ["trialing", IN_A_WEEK]])("cancelled but still running (%s)", async (status, periodEnd) => {
    await subscriber({ status, periodEnd, cancel_at: IN_A_WEEK });
    const page = await visit("/account");
    expectSubscriber(page);
    expect(tag(page)).toBe("Cancelled");
    expect(page.text).toContain("Plan Yearly Premium ends 5 January Keep Premium");
    expect(page.text).not.toMatch(/payment|A\$/);
    expect(page.main).not.toContain("Cancel Premium");
  });

  it("switching to monthly", async () => {
    const subscription = await subscriber({ periodEnd: IN_A_WEEK });
    switching(stripe, subscription, "monthly", IN_A_WEEK);
    const page = await visit("/account?updated=1");
    expectSubscriber(page);
    expect(tag(page)).toBe("Active");
    expect(page.text).toContain("Plan Yearly Next plan Monthly A$12 a month from 5 January Keep yearly");
    expect(page.text).not.toMatch(/payment|trial|A\$59/);
    expect(page.main).toContain(CANCEL);
  });

  it("switching when the trial ends", async () => {
    const subscription = await subscriber({ status: "trialing", periodEnd: IN_A_WEEK });
    switching(stripe, subscription, "monthly", IN_A_WEEK);
    const page = await visit("/account?updated=1");
    expect(tag(page)).toBe("Free trial");
    expect(page.text).toContain("Plan Yearly Next plan Monthly A$12 a month from 5 January Keep yearly");
    expect(page.text).not.toContain("A$59");
  });

  it("switching after the trial has turned into a paid period", async () => {
    const subscription = await subscriber({ status: "trialing", periodEnd: IN_A_WEEK });
    switching(stripe, subscription, "monthly", NEXT_YEAR);
    const page = await visit("/account?updated=1");
    expect(tag(page)).toBe("Free trial");
    expect(page.text).toContain("Plan Yearly A$59 a year First payment 5 January Next plan Monthly A$12 a month from 5 January 2028");
  });

  it("switching before the trial ends", async () => {
    const subscription = await subscriber({ status: "trialing", periodEnd: IN_A_WEEK });
    switching(stripe, subscription, "monthly", IN_A_WEEK - 86_400);
    const page = await visit("/account?updated=1");
    expect(page.text).toContain("Plan Yearly First payment 5 January Next plan Monthly A$12 a month from 4 January");
    expect(page.text).not.toContain("A$59");
  });

  it.each(["past_due", "unpaid"])("a payment has failed (%s)", async (status) => {
    for (const cancel_at of [null, IN_A_WEEK]) {
      await resetDb();
      ({ user, cookie } = await signIn());
      await subscriber({ status, cancel_at });
      const page = await visit("/account");
      expectSubscriber(page);
      // Only someone whose payment is being retried still has Premium to keep.
      expect(page.main).toContain(`<p class="problem" role="alert">${status === "past_due" ? FAILED : LOST}</p>`);
      expect(page.text).toContain("You won't be charged when you change your card.");
      expect(tag(page)).toBe("Payment failed");
      expect(page.main).toContain(CANCEL);
    }
  });

  it("the price they pay, not today's", async () => {
    await subscriber();
    await editBilling({ amount: 4900 });
    const { text } = await visit("/account");
    expect(text).toContain("A$49 a year");
    expect(text).not.toContain("A$59");
  });

  it("dates where they live and the currency they pay, wherever they are", async () => {
    const late = Date.UTC(2027, 0, 4, 14) / 1000;
    await subscriber({ status: "trialing", currency: "sgd", periodEnd: late }, "SG");
    expect((await visit("/account", from("AU"))).text).toContain("S$50 a year First payment 4 January");
    await editBilling({ country: "AU" });
    expect((await visit("/account", from("SG"))).text).toContain("S$50 a year First payment 5 January");
  });

  it("nothing for sale, whatever the address says", async () => {
    await subscriber();
    await editBilling({ amount: 4900 });
    const plain = await visit("/account");
    expect((await visit("/account?country=SG&plan=monthly&feature=route&problem=checkout", from("FR"))).main).toBe(plain.main);
  });

  describe("when something isn't known", () => {
    const nothing = { plan: null, amount: null, currency: null, current_period_end: null };

    it.each<[string, Record<string, string | number | null>, string]>([
      ["trialing", nothing, "Plan Not known Price not known First payment Not known"],
      ["trialing", { current_period_end: null }, "Plan Yearly A$59 a year First payment Not known"],
      ["trialing", { plan: null }, "Plan Not known Price not known First payment 5 January 2028"],
      ["trialing", { amount: null }, "Plan Yearly Price not known First payment 5 January 2028"],
      ["trialing", { currency: null }, "Plan Yearly Price not known First payment 5 January 2028"],
      ["active", nothing, "Plan Not known Price not known Next payment Not known"],
      ["active", { plan: null }, "Plan Not known Price not known Next payment 5 January 2028"],
      ["active", { amount: null }, "Plan Yearly Price not known Next payment 5 January 2028"],
      ["active", { currency: null }, "Plan Yearly Price not known Next payment 5 January 2028"],
      ["active", { current_period_end: null }, "Plan Yearly A$59 a year Next payment Not known"],
      ["active", { ...nothing, cancel_at: NEXT_YEAR * 1000 }, "Plan Not known Premium ends 5 January 2028"],
      ["active", { ...nothing, next_change_at: NEXT_YEAR * 1000 }, "Plan Not known Next plan Not known From 5 January 2028 Keep my plan"],
      ["active", { next_change_at: NEXT_YEAR * 1000 }, "Plan Yearly Next plan Not known From 5 January 2028"],
      ["active", { next_change_at: NEXT_YEAR * 1000, next_plan: "monthly" }, "Plan Yearly Next plan Monthly From 5 January 2028"],
      ["active", { next_plan: "monthly", next_amount: 1200 }, "Plan Yearly Next plan Monthly A$12 a month Keep yearly"],
      ["active", { ...nothing, next_change_at: NEXT_YEAR * 1000, next_plan: "monthly", next_amount: 1200 },
        "Plan Not known Next plan Monthly From 5 January 2028"],
      ["past_due", nothing, FAILED],
    ])("(%s, %o) says what is", async (status, changes, expected) => {
      await subscriber({ status });
      await editBilling(changes);
      const page = await visit("/account");
      expectSubscriber(page);
      expect(page.text).toContain(expected);
      if (changes.amount === null || changes.plan === null || changes.currency === null) expect(page.text).not.toMatch(/\$\d/);
    });
  });

  describe("the next payment's amount", () => {
    const withBalance = async (balance: number | null, o: Record<string, unknown> = {}) => {
      const subscription = await subscriber(o);
      Object.assign(stripe.customers[0], { balance });
      return subscription;
    };

    it.each<[string, number, Record<string, unknown>, string]>([
      ["credit", -1000, {}, "Next payment 5 January 2028 A$49 after credit"],
      ["credit during a trial", -1000, { status: "trialing", periodEnd: IN_A_WEEK }, "First payment 5 January A$49 after credit"],
      ["credit that covers all of it", -8000, {}, "Next payment 5 January 2028 A$0 after credit"],
      ["something they owe from before", 500, {}, "Next payment 5 January 2028 A$64, including A$5 you owe"],
    ])("is there if it isn't the plan's price: %s", async (_, balance, o, expected) => {
      await withBalance(balance, o);
      expect((await visit("/account")).text).toContain(expected);
    });

    it("isn't there if it's the same, or can't be known", async () => {
      const subscription = await withBalance(0);
      const plain = "Next payment 5 January 2028 Switch to monthly";
      expect((await visit("/account")).text).toContain(plain);
      // Credit in a currency they no longer pay in.
      Object.assign(stripe.customers[0], { balance: -1000, currency: "nzd" });
      expect((await visit("/account")).text).toContain(plain);
      // A bill that is about to be charged takes the credit first.
      Object.assign(stripe.customers[0], { currency: "aud" });
      const bill = stripe.addDraft(subscription, 4900);
      expect((await visit("/account")).text).toContain("Next payment Due now A$49 You can switch plan once your latest payment goes through.");
      // The same if the credit covers all of it, though then nothing is due.
      Object.assign(bill, { amount_due: 0 });
      expect((await visit("/account")).text).toContain(plain);
      stripe.fail("/v1/invoices", 500);
      expect((await visit("/account")).text).toContain(plain);
    });

    it.each<[string, number, string]>([
      ["when the trial ends", IN_A_WEEK, "Plan Yearly First payment 5 January A$2 after credit Next plan Monthly A$12 a month from 5 January Keep"],
      ["later", NEXT_YEAR, "Plan Yearly A$59 a year First payment 5 January A$49 after credit Next plan Monthly A$12 a month from 5 January 2028 Keep"],
    ])("is there during a trial with a switch waiting: %s", async (_, at, expected) => {
      const subscription = await withBalance(-1000, { status: "trialing", periodEnd: IN_A_WEEK });
      switching(stripe, subscription, "monthly", at);
      expect((await visit("/account?updated=1")).text).toContain(expected);
    });

    it("is there with a switch waiting at the end of the year", async () => {
      switching(stripe, await withBalance(-1000), "monthly", NEXT_YEAR);
      expect((await visit("/account?updated=1")).text)
        .toContain("Plan Yearly Next payment 5 January 2028 A$2 after credit Next plan Monthly A$12 a month from 5 January 2028 Keep");
    });
  });

  describe("in the hour before a new bill is charged", () => {
    it.each<[string, Record<string, unknown>, string]>([
      ["a trial has just ended", {}, "Plan Yearly A$59 a year Next payment Due now A$59 You can switch"],
      ["Stripe still calls it a trial", { status: "trialing" }, "Plan Yearly A$59 a year Next payment Due now A$59 You can switch"],
      ["it's cancelled since", { cancel_at_period_end: true }, "Plan Yearly Next payment Due now A$59 Premium ends 5 January 2028 Keep"],
      ["an earlier payment failed too", { status: "past_due" }, "Plan Yearly Next payment Due now A$59 Change card"],
    ])("says that it's due now: %s", async (_, o, expected) => {
      stripe.addDraft(await subscriber(o), 5900);
      const { text } = await visit("/account");
      expect(text).toContain(expected);
      expect(text).not.toMatch(/(First|Next) payment \d/);
    });

    it("says so with a switch waiting", async () => {
      const subscription = await subscriber();
      switching(stripe, subscription, "monthly", NEXT_YEAR);
      stripe.addDraft(subscription, 5900);
      expect((await visit("/account?updated=1")).text)
        .toContain("Plan Yearly Next payment Due now A$59 Next plan Monthly A$12 a month from 5 January 2028 Keep");
    });

    it("doesn't for a bill that Stripe won't charge by itself, or one for nothing", async () => {
      const subscription = await subscriber(), bill = stripe.addDraft(subscription, 5900);
      bill.auto_advance = false;
      expect((await visit("/account")).text).toContain("Next payment 5 January 2028");
      Object.assign(bill, { auto_advance: true, amount_due: 0 });
      expect((await visit("/account")).text).toContain("Next payment 5 January 2028");
    });
  });

  it("paused, without blaming a payment or a card", async () => {
    await subscriber({ status: "paused" });
    const page = await visit("/account");
    expectSubscriber(page);
    expect(tag(page)).toBe("Paused");
    expect(page.text).toContain("Premium is paused. Plan Yearly Cancel Premium Card No card found. Change card");
    expect(page.main).toContain(CANCEL);
    expect(page.text).not.toMatch(/payment|charge|get it back|keep Premium/);
  });

  it.each<[string, Record<string, unknown>]>([
    ["trialing", { periodEnd: IN_A_WEEK }], ["active", {}], ["active", { plan: "monthly" }], ["active", { cancel_at: IN_A_WEEK }], ["past_due", {}],
  ])("says no amount twice (%s, %o)", async (status, o) => {
    const subscription = await subscriber({ status, ...o });
    if (status === "past_due") stripe.addInvoice({ customer: subscription.customer, subscription: subscription.id, status: "open", amount_due: 5900 });
    const amounts = (await visit("/account")).text.match(/A\$[\d.]+/g) ?? [];
    expect(amounts).toEqual([...new Set(amounts)]);
  });
});
