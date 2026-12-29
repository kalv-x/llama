import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "../src/auth";
import { getBilling } from "../src/billing";
import type { CountryCode } from "../src/config";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import {
  brokenDb, catchLogs, ensureCustomer, editBilling, from, get, IN_A_WEEK, NEXT_YEAR, NOW, owesOlder, type Page, readPage, resetDb, signIn, stopClock, subscribe, switching,
} from "./helpers";
import { chargesAreOver, type MembershipDetails } from "../src/membership";

const ADD_CARD = 'action="/account/card"';
const CANCEL = '<a href="/account/cancel">Cancel Premium</a>';
const STAY = "Your trips stay in your account if you cancel. Cancel Premium";
const FREE = "You're on the free plan Get Premium";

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

const headings = ({ main }: Page) => [...main.matchAll(/<h2>([^<]*)<\/h2>/g)].map((m) => m[1]);
/** The buttons that stand out in the highlighted area. */
const mainButtons = ({ main }: Page) =>
  main.match(/<section class="membership.*?<\/section>/s)![0].match(/<(a|button) class="button[^>]*>[^<]*/g) ?? [];
/** Whether the highlighted area is red. */
const isRed = ({ main }: Page) => main.includes('<section class="membership owing">');

/** They can look after what they have, and nothing is for sale. */
function expectSubscriber(page: Page) {
  const { main, text } = page;
  // The first is about their membership.
  const [first, ...others] = headings(page);
  expect(page.part("membership")).toContain(`Premium ${first}`);
  expect(others).toEqual(["Payment cards", "Receipts"]);
  expect(main.split(ADD_CARD)).toHaveLength(2);
  expect(main).toContain("Add a new card</button>");
  expect(mainButtons(page).length).toBeLessThanOrEqual(1);
  for (const offer of ["/premium/checkout", 'href="/premium', 'type="radio"', "<select"]) expect(main).not.toContain(offer);
  expect(text).not.toMatch(/free plan|Subscribe|Save \d|null|undefined|NaN/);
}

/** They have nothing to manage, and one way to get Premium. */
function expectNone(page: Page) {
  const { main, text } = page;
  expect(page.part("account-card")).toBeUndefined();
  expect(page.part("account-cancel")).toBeUndefined();
  expect(main).not.toContain(ADD_CARD);
  expect(mainButtons(page)).toEqual(['<a class="button ink" href="/premium">Get Premium']);
  expect(isRed(page)).toBe(false);
  expect(text).not.toMatch(/\$\d|null|undefined|NaN/);
}

describe("the Account page", () => {
  it("shows who is signed in", async () => {
    const page = await visit("/account");
    expect(page.html).toContain("<title>Account | Llama</title>");
    expect(page.main).toContain("<h1>Account</h1>");
    expect(page.text).toContain("Account mia@example.com Sign out");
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
    expect(page.part("membership")).toContain("Yearly plan");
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
    expect(page.text).toBe(` Account mia@example.com Sign out ${FREE} `);
  });

  it.each([null, "incomplete"])("is on the free plan if one never began (%s)", async (status) => {
    await ensureCustomer(env, user, "AU");
    await editBilling({ status });
    const page = await visit("/account");
    expectNone(page);
    expect(page.text).toBe(` Account mia@example.com Sign out ${FREE} `);
  });

  it("is told when Premium ended, where they live", async () => {
    // Already the next day in Auckland. It was once set to end later than it did.
    const ended_at = Date.UTC(2026, 11, 27, 14) / 1000;
    await subscriber({ status: "canceled", cancel_at: IN_A_WEEK, ended_at }, "NZ");
    const page = await visit("/account");
    expectNone(page);
    expect(page.part("membership"))
      .toBe("Premium ended on 28 December You're now on the free plan. Your trips are still in your account. Get Premium");
    expect(page.part("account-receipts")).toBeUndefined();
  });

  it("is told the year too if that was long ago", async () => {
    await subscriber({ status: "canceled", ended_at: Date.UTC(2025, 0, 5) / 1000 });
    expect((await visit("/account")).text).toContain("Premium ended on 5 January 2025");
  });

  it.each([null, IN_A_WEEK * 1000])("is told that Premium ended without a date if it isn't known (%s)", async (cancel_at) => {
    await subscriber({ status: "canceled" });
    // A date still to come was a plan that something else overtook.
    await editBilling({ cancel_at });
    const page = await visit("/account");
    expectNone(page);
    expect(page.part("membership"))
      .toBe("Premium has ended You're now on the free plan. Your trips are still in your account. Get Premium");
  });

  it("keeps their receipts", async () => {
    const { customer } = await subscriber({ status: "canceled", ended_at: NOW / 1000 });
    stripe.addInvoice({ customer, amount_paid: 5900 });
    const page = await visit("/account");
    expect(headings(page)).toEqual(["Premium ended on 29 December", "Receipts"]);
    expect(page.part("account-receipts")).toContain("29 December 2026 Premium A$59 Download");
  });
});

describe("what a subscriber sees", () => {
  /** What the highlighted area says, after checking the rest of the page. */
  async function membership(path = "/account") {
    const page = await visit(path);
    expectSubscriber(page);
    expect(isRed(page)).toBe(false);
    return page.part("membership");
  }

  it("the whole page, in order", async () => {
    const subscription = await subscriber({ plan: "monthly", periodEnd: Date.UTC(2027, 0, 29) / 1000 });
    stripe.paymentMethods.push({ id: "pm_1", type: "card", customer: subscription.customer, card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2027 } });
    subscription.default_payment_method = "pm_1";
    const page = await visit("/account");
    expect(page.text).toBe(" Account mia@example.com Sign out"
      + " Premium Monthly plan Your next payment is A$12 on 29 January. Switch to yearly Save A$85 a year"
      + " Payment cards Visa ending in 4242 Expires 12/27 In use Add a new card The card you add will be the one in use."
      + " Receipts No receipts yet."
      + ` ${STAY} `);
    expect(page.main).toContain('<h2>Monthly plan</h2>');
    expect(page.main).toContain('<a class="button ink" href="/account/switch?to=yearly">Switch to yearly</a>');
    expect(page.main).toContain('<button class="button pale">Add a new card</button>');
  });

  it("on trial", async () => {
    await subscriber({ status: "trialing", periodEnd: IN_A_WEEK });
    expect(await membership()).toBe("Premium Yearly plan, free trial Your first payment is A$59 on 5 January. Switch to monthly");
    expect((await visit("/account")).part("account-cancel")).toBe(STAY);
  });

  it("on a monthly trial", async () => {
    await subscriber({ status: "trialing", plan: "monthly", periodEnd: IN_A_WEEK });
    expect(await membership())
      .toBe("Premium Monthly plan, free trial Your first payment is A$12 on 5 January. Switch to yearly Save A$85 a year");
  });

  it("active, yearly", async () => {
    await subscriber();
    expect(await membership()).toBe("Premium Yearly plan Your next payment is A$59 on 5 January 2028. Switch to monthly");
    expect((await visit("/account")).main).toContain(CANCEL);
  });

  it("active, monthly", async () => {
    await subscriber({ plan: "monthly", currency: "nzd", periodEnd: IN_A_WEEK }, "NZ");
    expect(await membership()).toBe("Premium Monthly plan Your next payment is NZ$15 on 5 January. Switch to yearly Save NZ$105 a year");
  });

  it.each([["active", NEXT_YEAR, "You won't be charged again."], ["trialing", IN_A_WEEK, "You won't be charged."]])(
    "cancelled but still running (%s)", async (status, periodEnd, charged) => {
      await subscriber({ status, periodEnd, cancel_at: IN_A_WEEK });
      expect(await membership()).toBe(`Premium Premium ends on 5 January ${charged} Keep Premium`);
      const page = await visit("/account");
      expect(page.main).toContain('<form class="membership-actions" method="post" action="/account/keep"><button class="button ink">Keep Premium</button></form>');
      expect(page.part("account-cancel")).toBeUndefined();
      expect(page.text).not.toMatch(/Cancel|A\$/);
    });

  it("cancelled, without a promise about charges if a bill might be waiting", async () => {
    await subscriber({ cancel_at: IN_A_WEEK });
    stripe.fail("/v1/invoices", 500);
    expect(await membership()).toBe("Premium Premium ends on 5 January Keep Premium");
    // Straight after cancelling, Stripe has just said that nothing is left to charge.
    const back = `/account?change=cancelled&at=${NOW - 59_000}`;
    expect(await membership(back)).toBe("Premium Premium ends on 5 January You won't be charged again. Keep Premium");
    // So nothing on the page may wonder whether they owe something.
    expect((await visit(back)).part("account-card")).toBe("Payment cards We can't show your cards right now."
      + " Add a new card You can still add a card. It will be the one in use, and you won't be charged when you add it.");
  });

  it.each(["/account", "/account?change=cancelled"])("cancelled, with an older bill that they still owe (%s)", async (path) => {
    owesOlder(stripe, await subscriber({ cancel_at: IN_A_WEEK }));
    expect(await membership(path)).toBe("Premium Premium ends on 5 January Keep Premium");
    const page = await visit(path);
    expect(page.part("account-card")).toContain("You owe A$59. Add a new card to pay it.");
    expect(page.text).not.toContain("won't be charged");
  });

  describe("while the owner has paused their payments in Stripe", () => {
    const pause_collection = { behavior: "void", resumes_at: null }, PAUSED = "Your payments are paused for now.";

    it.each<[string, Record<string, unknown>, string]>([
      ["active", {}, `Yearly plan ${PAUSED} Switch to monthly`],
      ["on trial", { status: "trialing", periodEnd: IN_A_WEEK }, `Yearly plan, free trial Your trial ends on 5 January. ${PAUSED} Switch to monthly`],
      ["set to end later", { cancel_at: NEXT_YEAR + 9 * 86_400 }, `Yearly plan ${PAUSED} Premium ends on 14 January 2028.`],
    ])("isn't promised a next payment (%s)", async (_, o, expected) => {
      await subscriber({ ...o, pause_collection });
      expect(await membership()).toBe(`Premium ${expected}`);
    });

    it("is still told of a switch that is waiting, and its price", async () => {
      switching(stripe, await subscriber({ pause_collection }), "monthly", NEXT_YEAR);
      expect(await membership("/account?updated=1")).toBe(`Premium Yearly plan You'll move to the monthly plan on 5 January 2028, for A$12 a month. ${PAUSED} Keep yearly`);
    });

    it("is still told of a bill from before that is about to be charged", async () => {
      stripe.addDraft(await subscriber({ pause_collection }), 5900);
      expect(await membership()).toContain("Your next payment of A$59 is due now.");
    });
  });

  const ENDING = { cancel_at_period_end: true };
  it.each<[string, Record<string, unknown>, "a bill" | "a paid bill" | "an older bill" | "no bill", boolean]>([
    ["unpaid", {}, "no bill", false], ["paused", {}, "no bill", false], ["paused", ENDING, "no bill", true], ["canceled", {}, "no bill", true],
    // Stripe still collects a bill it has made from one that is set to end.
    ...["active", "trialing", "past_due", "unpaid", "paused"].flatMap((status): [string, Record<string, unknown>, "a bill" | "a paid bill" | "an older bill", boolean][] =>
      [[status, ENDING, "a bill", false], [status, ENDING, "a paid bill", true], [status, ENDING, "an older bill", false]]),
  ])("cancelled, with another subscription that is %s (%o) and has %s", async (status, o, bill, promised) => {
    const { customer } = await subscriber({ cancel_at: IN_A_WEEK });
    const second = stripe.addSubscription({ customer, status, periodEnd: NEXT_YEAR, ...o }), subscription = second.id;
    if (bill === "an older bill") owesOlder(stripe, second);
    if (bill === "a bill") stripe.addInvoice({ customer, subscription, status: "open", amount_due: 5900 });
    if (bill === "a paid bill") stripe.addInvoice({ customer, subscription, amount_paid: 5900 });
    expect(await membership()).toBe(`Premium Premium ends on 5 January ${promised ? "You won't be charged again. " : ""}Keep Premium`);
  });

  it("cancelled, with a bill behind over a hundred newer ones", async () => {
    const subscription = await subscriber({ cancel_at: IN_A_WEEK });
    owesOlder(stripe, subscription);
    for (let i = 0; i < 120; i++) stripe.addInvoice({ customer: subscription.customer, subscription: subscription.id, amount_paid: 1200 });
    expect(await membership()).toBe("Premium Premium ends on 5 January Keep Premium");
  });

  it("cancelled, with a draft that Stripe will never charge", async () => {
    stripe.addDraft(await subscriber({ cancel_at: IN_A_WEEK }), 5900).auto_advance = false;
    expect(await membership()).toBe("Premium Premium ends on 5 January You won't be charged again. Keep Premium");
  });

  it.each([
    ["active", "Your next payment is A$59 on"], ["trialing", "Your first payment is A$59 on"], ["past_due", "We couldn't take your payment"],
  ])("another subscription instead of the cancelled one, while it's %s and carries on", async (status, expected) => {
    const { customer } = await subscriber({ cancel_at: IN_A_WEEK });
    stripe.addSubscription({ customer, status, periodEnd: NEXT_YEAR });
    const page = await visit("/account");
    expect(page.part("membership")).toContain(expected);
    expect(page.text).not.toMatch(/Premium ends|charged again/);
  });

  it("asks Stripe again once it's cancelled, and shows it as it was saved if that fails", async () => {
    await subscriber({ cancel_at: IN_A_WEEK });
    stripe.fail("/v1/subscriptions", 500);
    // Whether anything else could charge them isn't known then.
    expect(await membership()).toBe("Premium Premium ends on 5 January Keep Premium");
    expect(logs.text()).toContain("StripeAPIError 500");
    await resetDb();
    ({ user, cookie } = await signIn());
    stripe = fakeStripe();
    Object.assign(await subscriber({ cancel_at: IN_A_WEEK }), { cancel_at: null });
    expect(await membership()).toBe("Premium Yearly plan Your next payment is A$59 on 5 January 2028. Switch to monthly");
  });

  it.each(["fails", "is too slow"])("shows what a webhook has saved by the time asking Stripe %s", async (how) => {
    await subscriber({ cancel_at: IN_A_WEEK });
    const held = stripe.holdNextAnswer("GET /v1/subscriptions");
    if (how === "fails") stripe.fail("/v1/subscriptions", 400);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: NOW });
    const loading = visit("/account");
    await held.answered;
    await editBilling({ cancel_at: null, plan: "monthly", amount: 1200 });
    if (how === "fails") held.arrive();
    else await vi.advanceTimersByTimeAsync(5_000);
    expect((await loading).part("membership")).toContain("Premium Monthly plan");
    held.arrive();
  });

  it("shows what it read first if the saved membership can't be read again", async () => {
    await subscriber({ cancel_at: IN_A_WEEK });
    stripe.fail("/v1/subscriptions", 400);
    let reads = 0;
    // One for who they are, two for the page, and then the one after Stripe has failed.
    const prepare = env.DB.prepare.bind(env.DB), broken = brokenDb("FROM billing").DB!;
    const DB = { prepare: (sql: string) => (sql.includes("FROM billing WHERE user_id") && ++reads > 2 ? broken.prepare(sql) : prepare(sql)) } as unknown as D1Database;
    const page = await visit("/account", { env: { DB } });
    expect(reads).toBe(3);
    expect(page.part("membership")).toContain("Premium ends on 5 January");
    expect(logs.text()).toContain("D1 is down");
  });

  describe("when Stripe doesn't answer", () => {
    /** Opens the page with the question about their subscriptions held up, and a clock that only moves when told to. */
    async function openSlowly(path: string) {
      const held = stripe.holdNextAnswer("GET /v1/subscriptions");
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: NOW });
      const opened: { page?: Page } = {};
      const loading = visit(path).then((page) => void (opened.page = page));
      await held.answered;
      return { ...held, opened, loading };
    }

    it.each<[string, Record<string, unknown>, string]>([
      ["cancelled", { cancel_at: IN_A_WEEK }, "Premium Premium ends on 5 January Keep Premium"],
      ["with a failed payment", { status: "past_due" }, "Premium We couldn't take your payment Add a new card to keep Premium."],
    ])("shows someone %s what was saved, after 5 seconds in all", async (_, o, expected) => {
      const { id } = await subscriber(o);
      const { opened, loading, arrive } = await openSlowly("/account");
      await vi.advanceTimersByTimeAsync(4_999);
      expect(opened.page).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      // Without another 5 seconds for the card and receipts.
      await loading;
      expect(opened.page!.part("membership")).toContain(expected);
      expect(opened.page!.part("account-receipts")).toBe("Receipts We can't show your receipts right now.");
      expect(logs.text()).toContain("5 seconds");
      expect(stripe.calls.filter((c) => c.path === "/v1/invoices" || c.path.includes(id))).toEqual([]);
      arrive();
    });

    it("has nothing left to go wrong if the answer is an error by then", async () => {
      await subscriber({ cancel_at: IN_A_WEEK });
      stripe.fail("/v1/subscriptions", 500);
      const { loading, arrive } = await openSlowly("/account");
      await vi.advanceTimersByTimeAsync(5_000);
      await loading;
      arrive();
      // Long enough for its retry to fail too. An error that nobody handles fails the tests.
      await vi.advanceTimersByTimeAsync(60_000);
    });

    it("keeps waiting after a change, because only Stripe can say how it went", async () => {
      await subscriber({ cancel_at: IN_A_WEEK });
      const { opened, loading, arrive } = await openSlowly("/account?change=cancelled");
      // Each try at asking Stripe has 20.
      await vi.advanceTimersByTimeAsync(19_000);
      expect(opened.page).toBeUndefined();
      arrive();
      await loading;
      expect(opened.page!.text).toContain("Premium cancelled.");
      // The card and receipts then have their own 5 seconds.
      expect(opened.page!.part("account-receipts")).toBe("Receipts No receipts yet.");
    });
  });

  it("switching to monthly", async () => {
    switching(stripe, await subscriber({ periodEnd: IN_A_WEEK }), "monthly", IN_A_WEEK);
    expect(await membership("/account?updated=1"))
      .toBe("Premium Yearly plan You'll move to the monthly plan on 5 January. Your next payment is A$12 that day. Keep yearly");
    const page = await visit("/account");
    expect(page.main).toContain('<form class="membership-actions" method="post" action="/account/keep-yearly"><button class="button ink">Keep yearly</button></form>');
    expect(page.part("account-cancel")).toBe(STAY);
  });

  it("switching when the trial ends", async () => {
    switching(stripe, await subscriber({ status: "trialing", periodEnd: IN_A_WEEK }), "monthly", IN_A_WEEK);
    expect(await membership("/account?updated=1"))
      .toBe("Premium Yearly plan, free trial You'll move to the monthly plan on 5 January. Your first payment is A$12 that day. Keep yearly");
  });

  it("switching after the trial has turned into a paid period", async () => {
    switching(stripe, await subscriber({ status: "trialing", periodEnd: IN_A_WEEK }), "monthly", NEXT_YEAR);
    expect(await membership("/account?updated=1")).toBe("Premium Yearly plan, free trial Your first payment is A$59 on 5 January."
      + " You'll move to the monthly plan on 5 January 2028, for A$12 a month. Keep yearly");
  });

  it("switching before the trial ends", async () => {
    switching(stripe, await subscriber({ status: "trialing", periodEnd: IN_A_WEEK }), "monthly", IN_A_WEEK - 86_400);
    expect(await membership("/account?updated=1")).toBe("Premium Yearly plan, free trial You'll move to the monthly plan on 4 January."
      + " Your first payment is A$12 on 5 January. Keep yearly");
  });

  describe("after a failed payment", () => {
    const bill = (subscription: Record<string, any>, amount_due = 5900) =>
      stripe.addInvoice({ customer: subscription.customer, subscription: subscription.id, status: "open", amount_due });

    /** The same, in red, with the way to change the card there instead of beside the card. */
    async function failed() {
      const page = await visit("/account");
      expectSubscriber(page);
      expect(isRed(page)).toBe(true);
      expect(mainButtons(page)).toEqual(['<button class="button">Add a new card']);
      expect(page.part("account-card")).not.toContain("Add a new card");
      expect(page.part("account-cancel")).toBe(STAY);
      return page.part("membership");
    }

    it.each([
      ["past_due", "You owe A$59 for your yearly plan. Add a new card to pay it and keep Premium."],
      ["unpaid", "You owe A$59 for your yearly plan, so Premium is off. Add a new card to pay it and get Premium back."],
    ])("with one bill (%s)", async (status, expected) => {
      bill(await subscriber({ status }));
      expect(await failed()).toBe(`Premium We couldn't take your payment ${expected} The card you add will be the one in use. Add a new card Approve or pay this bill`);
    });

    it.each([
      ["past_due", "You owe A$71.50 for 2 payments. Add a new card to pay them and keep Premium."],
      ["unpaid", "You owe A$71.50 for 2 payments, so Premium is off. Add a new card to pay them and get Premium back."],
    ])("with several (%s)", async (status, expected) => {
      const subscription = await subscriber({ status });
      bill(subscription);
      bill(subscription, 1250);
      expect(await failed()).toMatch(new RegExp(`^Premium We couldn't take your payments ${expected.replaceAll("$", "\\$")} The card you add will be the one in use\\. Add a new card`
        + "( Approve or pay the A\\$(59|12\\.50) bill from 29 December){2}$"));
    });

    it("on a plan that isn't known", async () => {
      bill(await subscriber({ status: "past_due" }));
      await editBilling({ plan: null });
      stripe.fail("/v1/subscriptions", 500);
      expect(await failed()).toContain("You owe A$59 for your plan. Add a new card to pay it and keep Premium.");
    });

    it.each([
      ["past_due", "Add a new card to keep Premium. You won't be charged when you do."],
      ["unpaid", "Premium is off, and there's no bill to pay. To get it back, cancel Premium below, then subscribe again."],
    ])("with no bill to pay (%s)", async (status, expected) => {
      for (const cancel_at of [null, IN_A_WEEK]) {
        await resetDb();
        ({ user, cookie } = await signIn());
        await subscriber({ status, cancel_at });
        // A new card has nothing to do for someone who has to subscribe again.
        const use = status === "past_due" ? " The card you add will be the one in use." : "";
        expect(await failed()).toBe(`Premium We couldn't take your payment ${expected}${use} Add a new card`);
      }
    });

    it.each([
      ["past_due", "Add a new card to keep Premium. We can't check what you owe right now, so you won't be charged when you do."],
      // Nothing about a new card, because one that isn't charged doesn't bring it back.
      ["unpaid", "Premium is off. We can't check what you owe right now. Try again in a minute. You won't be charged when you add a card."],
    ])("when what they owe can't be read (%s)", async (status, expected) => {
      bill(await subscriber({ status }));
      stripe.fail("/v1/invoices", 500);
      expect(await failed()).toBe(`Premium We couldn't take your payment ${expected} The card you add will be the one in use. Add a new card`);
    });
  });

  it("the price they pay, not today's", async () => {
    await subscriber();
    await editBilling({ amount: 4900 });
    const { text } = await visit("/account");
    expect(text).toContain("Your next payment is A$49 on");
    expect(text).not.toContain("A$59");
  });

  it("dates where they live and the currency they pay, wherever they are", async () => {
    const late = Date.UTC(2027, 0, 4, 14) / 1000;
    await subscriber({ status: "trialing", currency: "sgd", periodEnd: late }, "SG");
    expect((await visit("/account", from("AU"))).text).toContain("Your first payment is S$50 on 4 January.");
    await editBilling({ country: "AU" });
    expect((await visit("/account", from("SG"))).text).toContain("Your first payment is S$50 on 5 January.");
  });

  it("nothing for sale, whatever the address says", async () => {
    await subscriber();
    await editBilling({ amount: 4900 });
    const plain = await visit("/account");
    expect((await visit("/account?country=SG&plan=monthly&feature=route&problem=checkout", from("FR"))).main).toBe(plain.main);
  });

  describe("when something isn't known", () => {
    const nothing = { plan: null, amount: null, currency: null, current_period_end: null };
    const dateOnly = "Your next payment is on 5 January 2028.";

    it.each<[string, Record<string, string | number | null>, string]>([
      ["trialing", nothing, "You're on a free trial We can't show your first payment right now."],
      ["trialing", { current_period_end: null }, "Yearly plan, free trial Your first payment is A$59. We can't show the date right now. Switch to monthly"],
      ["trialing", { plan: null }, "You're on a free trial Your first payment is on 5 January 2028."],
      ["trialing", { amount: null }, "Yearly plan, free trial Your first payment is on 5 January 2028. Switch to monthly"],
      ["trialing", { currency: null }, "Yearly plan, free trial Your first payment is on 5 January 2028. Switch to monthly"],
      ["active", nothing, "You're on Premium We can't show your next payment right now."],
      ["active", { plan: null }, `You're on Premium ${dateOnly}`],
      ["active", { amount: null }, `Yearly plan ${dateOnly} Switch to monthly`],
      ["active", { currency: null }, `Yearly plan ${dateOnly} Switch to monthly`],
      ["active", { current_period_end: null }, "Yearly plan Your next payment is A$59. We can't show the date right now. Switch to monthly"],
      ["active", { ...nothing, next_change_at: NEXT_YEAR * 1000 },
        "You're on Premium Your plan will change on 5 January 2028. We can't show your next payment right now. Keep my plan"],
      ["active", { next_change_at: NEXT_YEAR * 1000 }, "Yearly plan Your plan will change on 5 January 2028. Your next payment is that day. Keep yearly"],
      ["active", { next_change_at: NEXT_YEAR * 1000, next_plan: "monthly" },
        "Yearly plan You'll move to the monthly plan on 5 January 2028. Your next payment is that day. Keep yearly"],
      ["active", { next_plan: "monthly", next_amount: 1200 },
        `Yearly plan You're set to move to the monthly plan, for A$12 a month. ${dateOnly} Keep yearly`],
      ["active", { ...nothing, next_change_at: NEXT_YEAR * 1000, next_plan: "monthly", next_amount: 1200 },
        "You're on Premium You'll move to the monthly plan on 5 January 2028. We can't show your next payment right now. Keep my plan"],
    ])("(%s, %o) says what is", async (status, changes, expected) => {
      await subscriber({ status });
      await editBilling(changes);
      expect(await membership()).toBe(`Premium ${expected}`);
      if (changes.amount === null || changes.plan === null || changes.currency === null) {
        expect((await visit("/account")).text).not.toMatch(/\$\d/);
      }
    });
  });

  it("when Premium ends, even if the plan isn't known", async () => {
    await subscriber({ cancel_at: IN_A_WEEK });
    stripe.prices.length = 0;
    expect(await membership()).toBe("Premium Premium ends on 5 January You won't be charged again. Keep Premium");
    expect((await getBilling(env, user.id))!.plan).toBeNull();
  });

  describe("the next payment's amount", () => {
    const withBalance = async (balance: number | null, o: Record<string, unknown> = {}) => {
      const subscription = await subscriber(o);
      Object.assign(stripe.customers[0], { balance });
      return subscription;
    };

    it.each<[string, number, Record<string, unknown>, string]>([
      ["credit", -1000, {}, "Your next payment is A$49 on 5 January 2028. That's A$59 for the yearly plan, less your A$10 credit. Switch"],
      ["credit during a trial", -1000, { status: "trialing", periodEnd: IN_A_WEEK },
        "Your first payment is A$49 on 5 January. That's A$59 for the yearly plan, less your A$10 credit. Switch"],
      ["credit that covers all of it", -8000, {}, "Yearly plan You won't pay anything on 5 January 2028, because your A$80 credit covers it. Switch"],
      ["credit for exactly that", -5900, {}, "Yearly plan You won't pay anything on 5 January 2028, because your A$59 credit covers it. Switch"],
      ["credit that covers the first payment", -8000, { status: "trialing", periodEnd: IN_A_WEEK },
        "free trial You won't pay anything on 5 January, because your A$80 credit covers it. Switch"],
      ["something they owe from before", 500, {},
        "Your next payment is A$64 on 5 January 2028. That's A$59 for the yearly plan, plus A$5 you owe from before. Switch"],
    ])("is what will really be charged: %s", async (_, balance, o, expected) => {
      await withBalance(balance, o);
      expect(await membership()).toContain(expected);
    });

    it("isn't there if it can't be known, and then the date is by itself", async () => {
      const subscription = await withBalance(0);
      const plain = "Premium Yearly plan Your next payment is on 5 January 2028. Switch to monthly";
      // Credit in a currency they no longer pay in.
      Object.assign(stripe.customers[0], { balance: -1000, currency: "nzd" });
      expect(await membership()).toBe(plain);
      // A bill that is about to be charged takes the credit first.
      Object.assign(stripe.customers[0], { currency: "aud" });
      const bill = stripe.addDraft(subscription, 4900);
      expect(await membership())
        .toBe("Premium Yearly plan Your next payment of A$49 is due now. You can switch plan once it goes through.");
      // The same if the credit covers all of it, though then nothing is due.
      Object.assign(bill, { amount_due: 0 });
      expect(await membership()).toBe(plain);
      stripe.fail("/v1/invoices", 500);
      expect(await membership()).toBe(plain);
    });

    it("isn't there if an open bill could use their credit first", async () => {
      const { id, customer } = await withBalance(-1000);
      stripe.addInvoice({ customer, subscription: id, status: "open", amount_due: 5900 });
      const later = "You can switch plan once you've paid what you owe.";
      expect(await membership()).toBe(`Premium Yearly plan Your next payment is on 5 January 2028. ${later}`);
      Object.assign(stripe.customers[0], { balance: 0 });
      expect(await membership()).toBe(`Premium Yearly plan Your next payment is A$59 on 5 January 2028. ${later}`);
    });

    it.each<[string, number, string]>([
      ["when the trial ends", IN_A_WEEK, "You'll move to the monthly plan on 5 January. Your first payment is A$2 that day."
        + " That's A$12 for the monthly plan, less your A$10 credit. Keep"],
      ["later", NEXT_YEAR, "Your first payment is A$49 on 5 January. That's A$59 for the yearly plan, less your A$10 credit."
        + " You'll move to the monthly plan on 5 January 2028, for A$12 a month. Keep"],
    ])("is there during a trial with a switch waiting: %s", async (_, at, expected) => {
      switching(stripe, await withBalance(-1000, { status: "trialing", periodEnd: IN_A_WEEK }), "monthly", at);
      expect(await membership("/account?updated=1")).toContain(expected);
    });

    it("is there with a switch waiting at the end of the year", async () => {
      switching(stripe, await withBalance(-1000), "monthly", NEXT_YEAR);
      expect(await membership("/account?updated=1")).toBe("Premium Yearly plan You'll move to the monthly plan on 5 January 2028."
        + " Your next payment is A$2 that day. That's A$12 for the monthly plan, less your A$10 credit. Keep yearly");
    });

    it("still gives the next plan's price if credit covers the first of it", async () => {
      switching(stripe, await withBalance(-8000), "monthly", NEXT_YEAR);
      expect(await membership("/account?updated=1")).toBe("Premium Yearly plan You'll move to the monthly plan on 5 January 2028,"
        + " for A$12 a month. You won't pay anything that day, because your A$80 credit covers it. Keep yearly");
    });

    it("says that credit covers it even if the date isn't known", async () => {
      await withBalance(-8000);
      await editBilling({ current_period_end: null });
      expect(await membership())
        .toBe("Premium Yearly plan Your A$80 credit covers your next payment. We can't show the date right now. Switch to monthly");
    });

    it("gives the next plan's price instead, if the payment isn't known", async () => {
      switching(stripe, await subscriber(), "monthly", NEXT_YEAR);
      stripe.fail("/v1/invoices", 500);
      expect(await membership("/account?updated=1")).toBe("Premium Yearly plan You'll move to the monthly plan on 5 January 2028,"
        + " for A$12 a month. Your next payment is that day. Keep yearly");
    });
  });

  describe("in the hour before a new bill is charged", () => {
    const due = "Your next payment of A$59 is due now.";

    it.each<[string, Record<string, unknown>, string]>([
      ["a trial has just ended", {}, `Yearly plan ${due} You can switch plan once it goes through.`],
      ["Stripe still calls it a trial", { status: "trialing" }, `Yearly plan ${due} You can switch plan once it goes through.`],
      ["it's cancelled since", { cancel_at_period_end: true }, `Premium ends on 5 January 2028 ${due} Keep Premium`],
      ["an earlier payment failed too", { status: "past_due" },
        `We couldn't take your payment Add a new card to keep Premium. ${due} The card you add will be the one in use. Add a new card`],
    ])("says that it's due now: %s", async (_, o, expected) => {
      stripe.addDraft(await subscriber(o), 5900);
      const page = await visit("/account");
      expectSubscriber(page);
      expect(page.part("membership")).toBe(`Premium ${expected}`);
    });

    it("doesn't say that paying it is enough to switch plan if an older bill is unpaid too", async () => {
      const subscription = await subscriber();
      stripe.addInvoice({ customer: subscription.customer, subscription: subscription.id, status: "open", amount_due: 1200 });
      stripe.addDraft(subscription, 5900);
      expect(await membership()).toBe(`Premium Yearly plan ${due} You can switch plan once you've paid what you owe.`);
    });

    it("says so with a switch waiting", async () => {
      const subscription = await subscriber();
      switching(stripe, subscription, "monthly", NEXT_YEAR);
      stripe.addDraft(subscription, 5900);
      expect(await membership("/account?updated=1"))
        .toBe(`Premium Yearly plan ${due} You'll move to the monthly plan on 5 January 2028, for A$12 a month. Keep yearly`);
    });

    it("doesn't for a bill that Stripe won't charge by itself, or one for nothing", async () => {
      const subscription = await subscriber(), bill = stripe.addDraft(subscription, 5900);
      bill.auto_advance = false;
      expect(await membership()).toContain("Your next payment is on 5 January 2028.");
      Object.assign(bill, { auto_advance: true, amount_due: 0 });
      expect(await membership()).toContain("Your next payment is on 5 January 2028.");
    });
  });

  it("paused, without blaming a payment or a card", async () => {
    await subscriber({ status: "paused" });
    expect(await membership()).toBe("Premium Premium is paused Your yearly plan is on hold, so you can't use Premium features.");
    const page = await visit("/account");
    expect(page.part("account-card")).toBe("Payment cards There's no card on your account. Add a new card The card you add will be the one in use.");
    expect(page.part("account-cancel")).toBe(STAY);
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

describe("whether charges are over, when Stripe can't list the subscriptions", () => {
  const latest = { billing: null, live: null } as unknown as Parameters<typeof chargesAreOver>[0];
  const details = (owing: MembershipDetails["owing"]) => ({ owing }) as MembershipDetails;
  const bill = new Map([["sub_1", [{ id: "in_1", amount: 5900, soon: false }]]]) as MembershipDetails["owing"];

  it("goes by a cancellation that has just worked", () => {
    expect(chargesAreOver(latest, null, true)).toBe(true);
    expect(chargesAreOver(latest, details(new Map()), true)).toBe(true);
    expect(chargesAreOver(latest, null, false)).toBe(false);
  });

  it("promises nothing beside a bill that is owed", () => expect(chargesAreOver(latest, details(bill), true)).toBe(false));
});
