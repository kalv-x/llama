import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "../src/auth";
import { ensureCustomer, getBilling } from "../src/billing";
import type { CountryCode } from "../src/config";
import { cancelMembership, keepMembership, membershipDetails } from "../src/membership";
import { stripeFor } from "../src/stripe";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import {
  brokenDb, catchLogs, get, IN_A_WEEK, NEXT_YEAR, NOW, post, readPage, resetDb, signIn, stopClock, subscribe, switching,
} from "./helpers";

const LIST = "/v1/subscriptions";
const CANCEL_LINK = '<a class="button quiet" href="/account/cancel">Cancel Premium</a>';
const KEEP_FORM = '<form method="post" action="/account/keep"><button class="button">Keep Premium</button></form>';
const CANCELLED = "Premium is cancelled. You won't be charged again.";
const KEPT = "Your cancellation has been undone.";
const UNCHANGED = "There was nothing to change.";
const FAILED = "We couldn't make that change. Nothing has changed.";
const SWITCH_REMOVED = "We couldn't cancel Premium, but your change of plan has been called off. Try again in a minute.";
const NO_STATE = "We can't show your membership right now. Check again in a minute.";
const NO_DETAILS = "We can't show your card and receipts right now. Try again in a minute.";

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

const subscriber = (o?: Record<string, unknown>, country?: CountryCode) => subscribe(stripe, user, o, country);
const visit = (path: string) => readPage(path, { cookie });
const row = async () => (await getBilling(env, user.id))!;

/** What Stripe was asked to change, such as `POST subscriptions/sub_1 cancel_at_period_end=true`. */
const changes = () => stripe.calls.filter((c) => c.method !== "GET")
  .map((c) => `${c.method} ${c.path.replace("/v1/", "")} ${c.params}`.trim());

/** Presses a button on a page, and gives where it leads. */
async function press(path: string, form: Record<string, string> = {}) {
  const response = await post(path, form, { cookie });
  expect(response.status).toBe(303);
  return response.headers.get("location")!;
}
const cancel = () => press("/account/cancel");
const keep = () => press("/account/keep");

/** Lets the next list of subscriptions through, then fails the rest: the first sync works and later ones don't. */
function failAfterFirstSync() {
  const first = stripe.holdNextAnswer(`GET ${LIST}`);
  return first.answered.then(() => {
    stripe.fail(LIST, 500);
    first.arrive();
  });
}

function expectLogged(...parts: string[]) {
  for (const part of parts) expect(logs.text()).toContain(part);
  for (const personal of ["@", user.id, "told to fail", "sk_test"]) expect(logs.text()).not.toContain(personal);
}

describe("cancelling", () => {
  it.each([
    ["active", NEXT_YEAR, "Premium ends 5 January 2028."],
    ["trialing", IN_A_WEEK, "Premium ends 5 January."],
  ])("(%s) ends it with the period, and says so without a webhook", async (status, periodEnd, ends) => {
    const { id } = await subscriber({ status, periodEnd });
    const back = await cancel();
    expect(changes()).toEqual([`POST subscriptions/${id} cancel_at_period_end=true`]);
    const page = await visit(back);
    expect(page.main).toContain(`<p class="notice" role="status">${CANCELLED}</p>`);
    expect(page.text).toContain(ends);
    expect(page.main).toContain(KEEP_FORM);
    expect(page.main).not.toContain("/account/cancel");
    // Still so on a plain visit, which asks Stripe nothing about it.
    expect((await visit("/account")).text).toContain(ends);
    expect(logs.text()).toBe("");
  });

  it.each(["past_due", "unpaid", "paused"])("(%s) ends it straight away", async (status) => {
    const { id } = await subscriber({ status });
    const back = await cancel();
    expect(changes()).toEqual([`DELETE subscriptions/${id}`]);
    expect((await row()).status).toBe("canceled");
    const page = await visit(back);
    expect(page.text).toContain(CANCELLED);
    expect(page.text).toContain("Premium ended 29 December.");
    expect(page.main).toContain("Get Premium</a>");
  });

  it("ends it straight away after a failed payment, though it was already set to end", async () => {
    const { id } = await subscriber({ status: "past_due", cancel_at_period_end: true });
    await cancel();
    expect(changes()).toEqual([`DELETE subscriptions/${id}`]);
  });

  it("goes by what Stripe says now, not by a stale row", async () => {
    const subscription = await subscriber();
    subscription.status = "past_due";
    expect(await cancelMembership(env, user)).toBe("done");
    expect(changes()).toEqual([`DELETE subscriptions/${subscription.id}`]);
  });

  it("cancels the subscription they have now, if the stored one has been replaced", async () => {
    const old = await subscriber();
    Object.assign(old, { status: "canceled", ended_at: NOW / 1000 });
    const next = stripe.addSubscription({ customer: old.customer, periodEnd: NEXT_YEAR });
    expect(await cancelMembership(env, user)).toBe("done");
    expect(changes()).toEqual([`POST subscriptions/${next.id} cancel_at_period_end=true`]);
  });

  it("does nothing more on a second click", async () => {
    await subscriber();
    await cancel();
    stripe.calls.length = 0;
    const page = await visit(await cancel());
    expect(changes()).toEqual([]);
    expect(page.text).toContain(UNCHANGED);
    expect(page.text).toContain("Premium ends 5 January 2028.");
  });

  it.each(["active", "past_due"])("works when the button is pressed twice at once (%s)", async (status) => {
    const subscription = await subscriber({ status });
    switching(stripe, subscription, "monthly", NEXT_YEAR);
    const backs = await Promise.all([cancel(), cancel()]);
    for (const back of backs) expect((await visit(back)).text).toMatch(new RegExp(`${CANCELLED}|${UNCHANGED}`));
    expect(status === "active" ? subscription.cancel_at_period_end : subscription.status === "canceled").toBe(true);
  });

  it("uses their own subscription, whatever the form says", async () => {
    const other = stripe.addSubscription({ customer: "cus_other" });
    const { id } = await subscriber();
    await press("/account/cancel", { subscription: other.id, customer: "cus_other", id: other.id });
    expect(changes()).toEqual([`POST subscriptions/${id} cancel_at_period_end=true`]);
  });

  it("has nothing to do for someone who never subscribed, or whose subscription has ended", async () => {
    expect(await cancelMembership(env, user)).toBe("nothing");
    expect(stripe.calls).toEqual([]);
    await ensureCustomer(env, user, "AU");
    expect(await cancelMembership(env, user)).toBe("nothing");
    const subscription = await subscriber();
    Object.assign(subscription, { status: "canceled", ended_at: NOW / 1000 });
    expect(await cancelMembership(env, user)).toBe("nothing");
    expect(changes()).toEqual([]);
  });

  describe("with a change of plan waiting", () => {
    it.each([
      ["active", (id: string) => `POST subscriptions/${id} cancel_at_period_end=true`],
      ["past_due", (id: string) => `DELETE subscriptions/${id}`],
    ])("(%s) removes it first", async (status, expected) => {
      const subscription = await subscriber({ status });
      const { id } = switching(stripe, subscription, "monthly", NEXT_YEAR);
      expect(await cancelMembership(env, user)).toBe("done");
      expect(changes()).toEqual([`POST subscription_schedules/${id}/release`, expected(subscription.id)]);
      expect(await row()).toMatchObject({ nextPlan: null, nextChangeAt: null });
    });

    it("removes only the schedule on that subscription now", async () => {
      const subscription = await subscriber();
      switching(stripe, subscription, "monthly", NEXT_YEAR);
      const other = switching(stripe, stripe.addSubscription({ customer: "cus_other" }), "monthly", NEXT_YEAR);
      await cancel();
      expect(other.status).toBe("active");
    });

    it("carries on if it turns out to be gone already", async () => {
      const subscription = await subscriber();
      switching(stripe, subscription, "monthly", NEXT_YEAR);
      const asked = stripe.holdNextAnswer(`GET ${LIST}/${subscription.id}`);
      const pressed = cancelMembership(env, user);
      await asked.answered;
      Object.assign(stripe.schedules[0], { status: "released" });
      subscription.schedule = null;
      asked.arrive();
      expect(await pressed).toBe("done");
      expect(subscription.cancel_at_period_end).toBe(true);
    });

    it("changes nothing if it can't be removed", async () => {
      const subscription = await subscriber();
      switching(stripe, subscription, "monthly", NEXT_YEAR);
      stripe.fail(/release$/, 500);
      const page = await visit(await cancel());
      expect(page.text).toContain(FAILED);
      expect(page.text).toContain("Yearly until 5 January 2028, then A$12 a month.");
      expect(subscription.cancel_at_period_end).toBe(false);
    });

    it("says what did change if only the cancelling fails", async () => {
      const subscription = await subscriber();
      switching(stripe, subscription, "monthly", NEXT_YEAR);
      stripe.fail(`POST ${LIST}/${subscription.id}`, 400);
      const page = await visit(await cancel());
      expect(page.main).toContain(`<p class="problem" role="alert">${SWITCH_REMOVED}</p>`);
      expect(page.text).not.toContain("Nothing has changed");
      expect(page.text).toContain("You're on the yearly plan, A$59 a year. It renews on 5 January 2028.");
      expect(page.main).toContain(CANCEL_LINK);
    });
  });
});

describe("the page that confirms cancelling", () => {
  const FORM = '<form class="actions" method="post" action="/account/cancel">';

  it.each<[string, Record<string, unknown>, CountryCode, string[]]>([
    ["a trial", { status: "trialing", periodEnd: IN_A_WEEK }, "AU",
      ["You'll keep Premium until your trial ends on 5 January. You won't be charged."]],
    ["a paid period, in their currency", { currency: "nzd", plan: "monthly", periodEnd: IN_A_WEEK }, "NZ",
      ["Your monthly plan, NZ$15 a month, won't renew. You'll keep Premium until 5 January, and you won't be charged again."]],
    // Already 5 January in Auckland, but not in Singapore.
    ["where they live (NZ)", { periodEnd: Date.UTC(2027, 0, 4, 14) / 1000 }, "NZ", ["until 5 January,"]],
    ["where they live (SG)", { periodEnd: Date.UTC(2027, 0, 4, 14) / 1000 }, "SG", ["until 4 January,"]],
    ["a failed payment", { status: "past_due" }, "AU",
      ["We couldn't take your last payment, so Premium ends today. We won't try your card again."]],
  ])("says what happens for %s", async (_, o, country, expected) => {
    await subscriber(o, country);
    const page = await visit("/account/cancel");
    expect(page.html).toContain("<title>Cancel Premium | Llama</title>");
    for (const text of expected) expect(page.text).toContain(text);
    expect(page.main).toContain(`${FORM}<button class="button">Cancel Premium</button><a class="button quiet" href="/account">Keep Premium</a></form>`);
    expect(page.main).not.toMatch(/ style="|<script|type="hidden"/);
    expect(changes()).toEqual([]);
  });

  it("says that a waiting change of plan won't happen", async () => {
    switching(stripe, await subscriber(), "monthly", NEXT_YEAR);
    expect((await visit("/account/cancel")).text).toContain("Your change to the monthly plan won't happen either.");
  });

  it("goes by what Stripe says now", async () => {
    const subscription = await subscriber();
    subscription.status = "past_due";
    expect((await visit("/account/cancel")).text).toContain("Premium ends today");
  });

  it("still opens if Stripe can't be asked", async () => {
    await subscriber();
    stripe.fail(LIST, 500);
    expect((await visit("/account/cancel")).text).toContain("until 5 January 2028");
  });

  it("sends someone with nothing to cancel to their account", async () => {
    const opens = async () => {
      const response = await get("/account/cancel", { cookie });
      return [response.status, response.headers.get("location")];
    };
    expect(await opens()).toEqual([303, "/account"]);
    const subscription = await subscriber({ cancel_at_period_end: true });
    expect(await opens()).toEqual([303, "/account"]);
    Object.assign(subscription, { status: "canceled", ended_at: NOW / 1000 });
    expect(await opens()).toEqual([303, "/account"]);
  });
});

describe("keeping Premium", () => {
  it.each<[Record<string, unknown>, string]>([
    [{ cancel_at_period_end: true }, "cancel_at_period_end=false"],
    [{ cancel_at: NEXT_YEAR }, "cancel_at="],
  ])("undoes a cancellation (%o)", async (ending, sent) => {
    const { id } = await subscriber(ending);
    const back = await keep();
    expect(changes()).toEqual([`POST subscriptions/${id} ${sent}`]);
    const page = await visit(back);
    expect(page.text).toContain(KEPT);
    expect(page.text).toContain("It renews on 5 January 2028.");
    expect(page.main).toContain(CANCEL_LINK);
  });

  it("does nothing once the subscription has ended, or if it isn't set to end", async () => {
    expect(await keepMembership(env, user)).toBe("nothing");
    const subscription = await subscriber();
    expect(await keepMembership(env, user)).toBe("nothing");
    subscription.cancel_at_period_end = true;
    await visit("/account?updated=1");
    Object.assign(subscription, { status: "canceled", ended_at: NOW / 1000 });
    const page = await visit(await keep());
    expect(changes()).toEqual([]);
    expect(page.text).toContain(UNCHANGED);
    expect(page.text).toContain("Premium ended 29 December.");
  });

  it("has nothing to undo if it ends at that very moment", async () => {
    const subscription = await subscriber({ cancel_at_period_end: true });
    const asked = stripe.holdNextAnswer(`GET ${LIST}/${subscription.id}`);
    const pressed = keepMembership(env, user);
    await asked.answered;
    Object.assign(subscription, { status: "canceled", ended_at: NOW / 1000 });
    asked.arrive();
    expect(await pressed).toBe("nothing");
  });
});

describe("when Stripe fails", () => {
  const both = [["cancel", cancel, {}], ["keep", keep, { cancel_at_period_end: true }]] as const;

  it.each(both)("%s doesn't act on a stale row", async (_, button, o) => {
    const { customer } = await subscriber(o);
    stripe.fail(LIST, 500);
    const page = await visit(await button());
    expect(changes()).toEqual([]);
    expect(page.main).toContain(`<p class="problem" role="alert">${FAILED}</p>`);
    expectLogged(customer, "StripeAPIError 500");
  });

  it.each(both)("%s says so if the change is refused", async (_, button, o) => {
    const { id } = await subscriber(o);
    stripe.fail(`POST ${LIST}/${id}`, 400);
    const before = await row();
    expect((await visit(await button())).text).toContain(FAILED);
    expect(await row()).toMatchObject({ status: before.status, cancelAt: before.cancelAt });
  });

  it("believes a sync over an error, since the change may have gone through", async () => {
    const subscription = await subscriber();
    const asked = stripe.holdNextAnswer(`GET ${LIST}/${subscription.id}`);
    const pressed = cancel();
    await asked.answered;
    subscription.cancel_at_period_end = true;
    stripe.fail(`POST ${LIST}/${subscription.id}`, 500);
    asked.arrive();
    const page = await visit(await pressed);
    expect(page.text).toContain(CANCELLED);
    expect(page.text).not.toContain(FAILED);
  });

  it.each([["cancel", cancel, {}, CANCELLED], ["keep", keep, { cancel_at_period_end: true }, KEPT]] as const)(
    "%s still counts if only saving it fails, and the page doesn't say otherwise", async (_, button, o, sentence) => {
      const { customer } = await subscriber(o);
      const [back] = await Promise.all([button(), failAfterFirstSync()]);
      expectLogged(customer, "StripeAPIError 500");
      const page = await visit(back);
      expect(page.text).toContain(sentence);
      expect(page.text).toContain(NO_STATE);
      expect(page.text).not.toMatch(/renews|Premium ends/);
      expect(page.main).not.toMatch(/\/account\/(cancel|keep)/);
    });

  it("answers failed if the database can't be read", async () => {
    await subscriber();
    expect(await cancelMembership({ ...env, ...brokenDb("FROM billing") }, user)).toBe("failed");
    expect(changes()).toEqual([]);
  });
});

describe("what the page says after a change", () => {
  it.each(["", "toString", "__proto__", "<b>", "done", "failed"])("nothing for %j", async (code) => {
    await subscriber();
    const { main } = await visit(`/account?change=${encodeURIComponent(code)}`);
    expect(main).not.toMatch(/role="(status|alert)"/);
  });

  it("nothing if it's no longer so, such as from an old address", async () => {
    await subscriber();
    expect((await visit("/account?change=cancelled")).text).not.toContain("cancelled");
    expect((await visit("/account?change=kept")).text).toContain("You're on the yearly plan");
    const ana = await signIn("ana@example.com");
    for (const change of ["cancelled", "kept"]) {
      expect((await readPage(`/account?change=${change}`, { cookie: ana.cookie })).main).not.toContain('role="status"');
    }
  });
});

describe("the row beside it", () => {
  it("is hidden if it still shows a change of plan that was called off, and Stripe can't be asked", async () => {
    switching(stripe, await subscriber(), "monthly", NEXT_YEAR);
    await visit("/account?updated=1");
    stripe.fail(LIST, 500);
    const page = await visit("/account?change=switch-removed");
    expect(page.text).toContain(SWITCH_REMOVED);
    expect(page.text).toContain(NO_STATE);
    expect(page.text).not.toContain("then A$12");
  });
});

describe("the fake Stripe", () => {
  it("refuses what the real one does", async () => {
    const real = stripeFor(env, 0);
    const subscription = await subscriber();
    const { id } = switching(stripe, subscription, "monthly", NEXT_YEAR);
    const refused = { statusCode: 400 };
    await expect(real.subscriptions.update(subscription.id, { cancel_at_period_end: true })).rejects.toMatchObject(refused);
    await real.subscriptionSchedules.release(id);
    await expect(real.subscriptionSchedules.release(id)).rejects.toMatchObject(refused);
    await real.subscriptions.update(subscription.id, { cancel_at_period_end: true });
    await real.subscriptions.cancel(subscription.id);
    await expect(real.subscriptions.cancel(subscription.id)).rejects.toMatchObject({ statusCode: 404 });
    await expect(real.subscriptions.update(subscription.id, { cancel_at_period_end: false })).rejects.toMatchObject(refused);
  });
});

describe("the buttons on the Account page", () => {
  it.each<[string, Record<string, unknown>]>([
    ["active", {}], ["trialing", { periodEnd: IN_A_WEEK }], ["past_due", {}], ["unpaid", {}], ["paused", {}],
    ["past_due", { cancel_at_period_end: true }],
  ])("(%s, %o) can cancel", async (status, o) => {
    await subscriber({ status, ...o });
    const { main } = await visit("/account");
    expect(main).toContain(CANCEL_LINK);
    expect(main).not.toContain("/account/keep");
  });

  it("can cancel with a change of plan waiting", async () => {
    switching(stripe, await subscriber(), "monthly", NEXT_YEAR);
    expect((await visit("/account?updated=1")).main).toContain(CANCEL_LINK);
  });

  it("offers neither to someone without a subscription", async () => {
    await subscriber({ status: "canceled" });
    expect((await visit("/account")).main).not.toMatch(/\/account\/(cancel|keep)/);
  });
});

describe("who can use these pages", () => {
  it("sends signed-out people to sign in, then back", async () => {
    const leads = async (response: Promise<Response>) => (await response).headers.get("location");
    expect(await leads(get("/account/cancel"))).toBe("/login?next=%2Faccount%2Fcancel");
    expect(await leads(post("/account/cancel", {}))).toBe("/login?next=%2Faccount%2Fcancel");
    expect(await leads(post("/account/keep", {}))).toBe("/login?next=%2Faccount");
  });

  it("isn't there while sales are off", async () => {
    await subscriber();
    const off = { cookie, env: { STRIPE_SECRET_KEY: "" } };
    for (const response of [get("/account/cancel", off), post("/account/cancel", {}, off), post("/account/keep", {}, off)]) {
      expect((await response).status).toBe(404);
    }
    expect(stripe.calls).toEqual([]);
  });

  it("refuses a form from another site", async () => {
    await subscriber();
    for (const path of ["/account/cancel", "/account/keep"]) {
      expect((await post(path, {}, { cookie, headers: { origin: "https://evil.test" } })).status).toBe(403);
    }
    expect(stripe.calls).toEqual([]);
  });
});

describe("the card and receipts", () => {
  const VISA = { id: "pm_visa", type: "card", card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2030 } };
  const AMEX = { id: "pm_amex", type: "card", card: { brand: "amex", last4: "0005" } };
  const LINK = { id: "pm_link", type: "link", link: { email: "mia@example.com" } };
  const seconds = (...date: [number, number, number, number?]) => Date.UTC(...date) / 1000;
  const customer = () => stripe.customers.at(-1)!;

  beforeEach(() => void stripe.paymentMethods.push(VISA, AMEX, LINK));

  it.each<[string, string | null, string | null, string | null]>([
    ["the subscription's own", "pm_visa", "pm_amex", "Visa ending 4242"],
    ["else the customer's", null, "pm_amex", "American Express ending 0005"],
    ["Link", "pm_link", "pm_visa", "Link"],
    ["none", null, null, null],
  ])("shows the card: %s", async (_, own, theirs, expected) => {
    const subscription = await subscriber({ default_payment_method: own });
    customer().invoice_settings.default_payment_method = theirs;
    expect((await membershipDetails(env, await row()))!.card).toBe(expected);
    const page = await visit("/account");
    if (expected) expect(page.main).toContain(`<h2>Card</h2><p>${expected}</p>`);
    else expect(page.main).not.toContain("<h2>Card</h2>");
    expect(page.text).not.toMatch(/2030|pm_/);
    expect(subscription.default_payment_method).toBe(own);
  });

  it("calls an unknown brand just a card, and Link's own cards Link", async () => {
    await subscriber({ default_payment_method: "pm_new" });
    const method = { id: "pm_new", type: "card", card: { brand: "unknown", last4: "1111" } };
    stripe.paymentMethods.push(method);
    expect((await membershipDetails(env, await row()))!.card).toBe("Card ending 1111");
    method.card.brand = "link";
    expect((await membershipDetails(env, await row()))!.card).toBe("Link");
  });

  it("lists payments in the currency paid and by the day paid where they live", async () => {
    await subscriber({ currency: "nzd" }, "NZ");
    // Made the day before it was paid, and already the 5th in Auckland by then.
    stripe.addInvoice({
      id: "in_1", customer: customer().id, amount_paid: 1250, currency: "sgd",
      created: seconds(2026, 0, 3), paid_at: seconds(2026, 0, 4, 14),
    });
    const { main } = await visit("/account");
    expect(main).toContain('<li><a href="https://pay.stripe.com/invoice/acct_fake/in_1/pdf">'
      + "Download receipt for 5 January 2026</a><span>S$12.50</span></li>");
  });

  it("shows the year however recent the payment was", async () => {
    await subscriber();
    stripe.addInvoice({ customer: customer().id, amount_paid: 5900 });
    expect((await visit("/account")).text).toContain("Download receipt for 29 December 2026 A$59");
  });

  it("lists the last 12 that took money, newest first, and nobody else's", async () => {
    await subscriber();
    const mine = { customer: customer().id };
    // Listed by when they were made, so the newest payment isn't at the top.
    for (let month = 0; month < 14; month++) {
      stripe.addInvoice({ ...mine, amount_paid: 1200 + month, created: month, paid_at: seconds(2025, month === 13 ? 0 : month + 1, 5) });
      stripe.addInvoice({ ...mine, amount_paid: 0 });
    }
    stripe.addInvoice({ ...mine, amount_paid: 9999, status: "open" });
    stripe.addInvoice({ customer: "cus_other", amount_paid: 8888 });
    const { receipts } = (await membershipDetails(env, await row()))!;
    expect(receipts.map((r) => r.amount)).toEqual([1212, 1211, 1210, 1209, 1208, 1207, 1206, 1205, 1204, 1203, 1202, 1201]);
    expect(receipts[0]).toMatchObject({ currency: "aud", date: Date.UTC(2026, 1, 5) });
  });

  it("says there are none yet during a trial", async () => {
    await subscriber({ status: "trialing", periodEnd: IN_A_WEEK });
    stripe.addInvoice({ customer: customer().id, amount_paid: 0 });
    const page = await visit("/account");
    expect(page.text).toContain("You'll find a receipt here after each payment.");
    expect(page.text).not.toContain("Download");
  });

  it("keeps receipts, but no card, for someone who has left", async () => {
    await subscriber({ status: "canceled", default_payment_method: "pm_visa" });
    customer().invoice_settings.default_payment_method = "pm_visa";
    stripe.addInvoice({ customer: customer().id, amount_paid: 5900 });
    const page = await visit("/account");
    expect(page.text).toContain("Download receipt for 29 December 2026");
    expect(page.text).not.toContain("Visa");
  });

  it("asks Stripe nothing for someone who has never been to pay", async () => {
    const page = await visit("/account");
    expect(stripe.calls).toEqual([]);
    expect(page.main).not.toMatch(/Receipts|right now/);
  });

  it.each([
    null, "", "nonsense", "javascript:alert(1)", "http://pay.stripe.com/a.pdf", "https://evil.test/a.pdf",
    "https://stripe.com.evil.test/a.pdf", "https://notstripe.com/a.pdf", "https://pay.stripe.com@evil.test/a.pdf",
  ])("never links to %j", async (invoice_pdf) => {
    await subscriber();
    stripe.addInvoice({ id: "in_bad", customer: customer().id, amount_paid: 5900, invoice_pdf });
    stripe.addInvoice({ customer: customer().id, amount_paid: 1200 });
    expect((await membershipDetails(env, await row()))!.receipts.map((r) => r.amount)).toEqual([1200]);
    expectLogged("in_bad");
  });

  it.each(["/v1/invoices", /^\/v1\/subscriptions\/./])("still shows the rest of the page if %s fails", async (path) => {
    await subscriber();
    stripe.fail(path, 500);
    const page = await visit("/account");
    expect(page.text).toContain("You're on the yearly plan, A$59 a year.");
    expect(page.main).toContain(CANCEL_LINK);
    expect(page.text).toContain(NO_DETAILS);
    expectLogged(customer().id, "StripeAPIError 500");
    // One quick retry.
    expect(stripe.calls.filter((c) => (typeof path === "string" ? c.path === path : path.test(c.path)))).toHaveLength(2);
  });

  it("waits no more than 5 seconds", async () => {
    await subscriber();
    const billing = await row();
    const { answered, arrive } = stripe.holdNextAnswer("GET /v1/invoices");
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: NOW });
    let result: unknown = "waiting";
    void membershipDetails(env, billing).then((details) => void (result = details));
    await answered;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(result).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBeNull();
    arrive();
    expectLogged(billing.stripeCustomerId, "5 seconds");
  });
});
