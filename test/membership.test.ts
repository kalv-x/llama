import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "../src/auth";
import { getBilling } from "../src/billing";
import type { CountryCode } from "../src/config";
import { cancelMembership, keepMembership, membershipDetails } from "../src/membership";
import { stripeFor } from "../src/stripe";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import {
  brokenDb, catchLogs, ensureCustomer, get, IN_A_WEEK, NEXT_YEAR, NOW, owesOlder, post, readPage, resetDb, signIn, stopClock, subscribe, switching,
} from "./helpers";

const LIST = "/v1/subscriptions";
const CANCEL_LINK = '<a href="/account/cancel">Cancel Premium</a>';
const KEEP_FORM = '<form class="membership-actions" method="post" action="/account/keep"><button class="button ink">Keep Premium</button></form>';
/** What is said above the membership, which is all that says it if Premium has already ended. */
const CANCELLED = "Premium cancelled.", CANCELLED_NOW = "Premium cancelled. You won't be charged again.";
/** What the membership says until then. Someone on a trial has never been charged. */
const ends = (date: string, trial = false) => `Premium ends on ${date} You won't be charged${trial ? "" : " again"}. Keep Premium`;
/** What it says while it carries on. */
const NEXT = "Yearly plan Your next payment is A$59 on 5 January 2028. Switch to monthly";
const KEPT = "You're keeping Premium.";
const UNCHANGED = "There was nothing to change.";
const FAILED = "That didn't work. Nothing has changed.";
const SWITCH_REMOVED = "We couldn't cancel Premium, but your plan change was called off. Try again in a minute.";
const UNKNOWN = "We couldn't check if that went through. Check again in a minute.";
const STILL_ON = "We couldn't cancel Premium. Try again in a minute.";
const PARTLY = "Not everything is cancelled, so you could still be charged.";
const SHOWN_AGAIN = "What happens when you cancel has changed. Check it below, then try again.";
const NOT_TAKEN = "Your next payment is about to be taken, so Premium ends today. You won't be charged for it."
  + " To keep Premium until 5 January 2028, come back to cancel once that payment has gone through.";
const NO_STATE = "We can't show your membership right now";
const NO_CARD = "We can't show your cards right now.", NO_RECEIPTS = "We can't show your receipts right now.";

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
/** What the form on the page that confirms cancelling sends back now. */
const shownNow = async () => (await visit("/account/cancel")).hidden("<form").shown;
/** Confirms cancelling, having been shown this, or else what the page shows now. */
const cancel = async (shown?: string) => press("/account/cancel", { shown: shown ?? await shownNow() });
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
    ["active", NEXT_YEAR, ends("5 January 2028")],
    ["trialing", IN_A_WEEK, ends("5 January", true)],
  ])("(%s) ends it with the period, and says so without a webhook", async (status, periodEnd, expected) => {
    const { id } = await subscriber({ status, periodEnd });
    const back = await cancel();
    expect(changes()).toEqual([`POST subscriptions/${id} cancel_at_period_end=true`]);
    const page = await visit(back);
    expect(page.main).toContain(`<p class="notice" role="status">${CANCELLED}</p>`);
    expect(page.text).toContain(expected);
    expect(page.main).toContain(KEEP_FORM);
    expect(page.main).not.toContain("/account/cancel");
    // Still so on a plain visit.
    expect((await visit("/account")).text).toContain(expected);
    expect(logs.text()).toBe("");
  });

  it.each(["past_due", "unpaid", "paused"])("(%s) ends it straight away", async (status) => {
    const { id } = await subscriber({ status });
    const back = await cancel();
    expect(changes()).toEqual([`DELETE subscriptions/${id}`]);
    expect((await row()).status).toBe("canceled");
    const page = await visit(back);
    expect(page.text).toContain(CANCELLED_NOW);
    expect(page.text).toContain("Premium ended on 29 December");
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
    expect(await cancelMembership(env, user, await shownNow())).toBe("done");
    expect(changes()).toEqual([`DELETE subscriptions/${subscription.id}`]);
  });

  it("cancels the subscription they have now, if the stored one has been replaced", async () => {
    const old = await subscriber();
    Object.assign(old, { status: "canceled", ended_at: NOW / 1000 });
    const next = stripe.addSubscription({ customer: old.customer, periodEnd: NEXT_YEAR });
    expect(await cancelMembership(env, user, await shownNow())).toBe("done");
    expect(changes()).toEqual([`POST subscriptions/${next.id} cancel_at_period_end=true`]);
  });

  it("does nothing more on a second click", async () => {
    await subscriber();
    const shown = await shownNow();
    await cancel(shown);
    stripe.calls.length = 0;
    const page = await visit(await cancel(shown));
    expect(changes()).toEqual([]);
    expect(page.text).toContain(UNCHANGED);
    expect(page.text).toContain(ends("5 January 2028"));
  });

  it.each(["active", "past_due"])("works when the button is pressed twice at once (%s)", async (status) => {
    const subscription = await subscriber({ status });
    switching(stripe, subscription, "monthly", NEXT_YEAR);
    const shown = await shownNow();
    const backs = await Promise.all([cancel(shown), cancel(shown)]);
    for (const back of backs) expect((await visit(back)).text).toMatch(new RegExp(`${CANCELLED}|${UNCHANGED}`));
    expect(status === "active" ? subscription.cancel_at_period_end : subscription.status === "canceled").toBe(true);
  });

  it("uses their own subscription, whatever the form says", async () => {
    const other = stripe.addSubscription({ customer: "cus_other" });
    const { id } = await subscriber();
    await press("/account/cancel", { shown: await shownNow(), subscription: other.id, customer: "cus_other", id: other.id });
    expect(changes()).toEqual([`POST subscriptions/${id} cancel_at_period_end=true`]);
  });

  it("has nothing to do for someone who never subscribed, or whose subscription has ended", async () => {
    expect(await cancelMembership(env, user, "")).toBe("nothing");
    expect(stripe.calls).toEqual([]);
    await ensureCustomer(env, user, "AU");
    expect(await cancelMembership(env, user, "")).toBe("nothing");
    const subscription = await subscriber();
    Object.assign(subscription, { status: "canceled", ended_at: NOW / 1000 });
    expect(await cancelMembership(env, user, "")).toBe("nothing");
    expect(changes()).toEqual([]);
  });

  describe("with a change of plan waiting", () => {
    it.each([
      ["active", (id: string) => `POST subscriptions/${id} cancel_at_period_end=true`],
      ["past_due", (id: string) => `DELETE subscriptions/${id}`],
    ])("(%s) removes it first", async (status, expected) => {
      const subscription = await subscriber({ status });
      const { id } = switching(stripe, subscription, "monthly", NEXT_YEAR);
      expect(await cancelMembership(env, user, await shownNow())).toBe("done");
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
      const shown = await shownNow(), asked = stripe.holdNextAnswer(`GET ${LIST}`);
      const pressed = cancelMembership(env, user, shown);
      await asked.answered;
      Object.assign(stripe.schedules[0], { status: "released" });
      subscription.schedule = null;
      asked.arrive();
      expect(await pressed).toBe("done");
      expect(subscription.cancel_at_period_end).toBe(true);
    });

    it.each([[400, FAILED], [500, STILL_ON]])("changes nothing if it can't be removed (%s)", async (status, sentence) => {
      const subscription = await subscriber();
      switching(stripe, subscription, "monthly", NEXT_YEAR);
      stripe.fail(/release$/, status);
      const page = await visit(await cancel());
      expect(page.text).toContain(sentence);
      expect(page.text).toContain("Yearly plan You'll move to the monthly plan on 5 January 2028. Your next payment is A$12 that day. Keep yearly");
      expect(subscription.cancel_at_period_end).toBe(false);
    });

    it("says what did change if only the cancelling fails", async () => {
      const subscription = await subscriber();
      switching(stripe, subscription, "monthly", NEXT_YEAR);
      stripe.fail(`POST ${LIST}/${subscription.id}`, 400);
      const page = await visit(await cancel());
      expect(page.main).toContain(`<p class="problem" role="alert">${SWITCH_REMOVED}</p>`);
      expect(page.text).not.toMatch(/nothing has changed/i);
      expect(page.text).toContain(NEXT);
      expect(page.main).toContain(CANCEL_LINK);
    });
  });
});

describe("the page that confirms cancelling", () => {
  const form = (shown: RegExp) => new RegExp(`<form class="actions" method="post" action="/account/cancel"><input type="hidden" name="shown" value="${shown.source}"/>`
    + '<button class="button">Cancel Premium</button><a class="button quiet" href="/account">Keep Premium</a></form>');

  it.each<[string, Record<string, unknown>, CountryCode, string[]]>([
    ["a trial", { status: "trialing", periodEnd: IN_A_WEEK }, "AU",
      ["You'll keep Premium until 5 January. You won't be charged. Your trips"]],
    ["a paid period, in their currency", { currency: "nzd", plan: "monthly", periodEnd: IN_A_WEEK }, "NZ",
      ["Cancel Premium? You'll keep Premium until 5 January. You won't be charged again. Your trips stay in your account. Cancel Premium Keep Premium"]],
    // Already 5 January in Auckland, but not in Singapore.
    ["where they live (NZ)", { periodEnd: Date.UTC(2027, 0, 4, 14) / 1000 }, "NZ", ["until 5 January."]],
    ["where they live (SG)", { periodEnd: Date.UTC(2027, 0, 4, 14) / 1000 }, "SG", ["until 4 January."]],
    ["a failed payment", { status: "past_due" }, "AU",
      ["We couldn't take your last payment, so Premium ends today. We won't try your card again."]],
    ["someone who has already lost Premium", { status: "unpaid" }, "AU",
      ["We couldn't take your last payment, so your subscription ends today. We won't try your card again."]],
    ["someone who is paused", { status: "paused" }, "AU", ["Cancel Premium? Your subscription ends today. You won't be charged again. Your trips"]],
  ])("says what happens for %s", async (_, o, country, expected) => {
    await subscriber(o, country);
    const page = await visit("/account/cancel");
    expect(page.html).toContain("<title>Cancel Premium | Llama</title>");
    for (const text of expected) expect(page.text).toContain(text);
    expect(page.main).toMatch(form(o.status === "past_due" || o.status === "unpaid" || o.status === "paused" ? /[^"]*:today:[^"]*/ : /[^"]*:period:[^"]*/));
    expect(page.main).not.toMatch(/ style="|<script/);
    expect(page.text).not.toContain(SHOWN_AGAIN);
    expect(changes()).toEqual([]);
  });

  it("says that a waiting change of plan won't happen", async () => {
    switching(stripe, await subscriber(), "monthly", NEXT_YEAR);
    expect((await visit("/account/cancel")).text).toContain("You won't move to the monthly plan.");
  });

  it("goes by what Stripe says now", async () => {
    const subscription = await subscriber();
    subscription.status = "past_due";
    expect((await visit("/account/cancel")).text).toContain("Premium ends today");
  });

  it("doesn't open if Stripe can't be asked, because it couldn't say what is still to be paid", async () => {
    await subscriber();
    stripe.fail(LIST, 500);
    const response = await get("/account/cancel", { cookie });
    expect(response.headers.get("location")).toBe("/account?change=not-cancelled");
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

describe("just after a new bill is made, before it's charged", () => {
  // Stripe makes the bill at once and charges it about an hour later.
  const cases: [string, Record<string, unknown>][] = [
    ["a trial has just ended", { trial_start: NOW / 1000 - 7 * 86_400, trial_end: NOW / 1000 }],
    ["the plan has just renewed", { created: NOW / 1000 - 365 * 86_400 }],
  ];

  it.each(cases)("cancelling when %s ends it at once, and nothing is charged", async (_, o) => {
    const subscription = await subscriber(o);
    stripe.addDraft(subscription, 5900);
    const page = await visit("/account/cancel");
    expect(page.text).toContain(NOT_TAKEN);
    expect(page.text).not.toMatch(/You'll keep|won't renew/);
    const back = await cancel(page.hidden("<form").shown);
    expect(changes()).toEqual([`DELETE subscriptions/${subscription.id}`]);
    stripe.chargeDrafts();
    const after = await visit(back);
    expect(after.text).toContain(CANCELLED_NOW);
    expect(after.text).toContain("Premium ended on 29 December");
    expect(after.text).not.toContain("Download");
  });

  it("says that an open bill hasn't gone through, and that they can pay it", async () => {
    const subscription = await subscriber();
    stripe.addDraft(subscription, 5900).status = "open";
    expect((await visit("/account/cancel")).text).toContain("A payment hasn't gone through, so Premium ends today. We won't try your card again."
      + " To keep Premium until 5 January 2028, pay that bill in your account first. Your trips");
  });

  it("ends one at once that was already set to end, since it would still be charged", async () => {
    const subscription = await subscriber({ cancel_at_period_end: true });
    stripe.addDraft(subscription, 5900);
    // They have cancelled already, so there's nothing to come back for.
    expect((await visit("/account/cancel")).text).toContain("To keep Premium until 5 January 2028, wait for that payment to go through instead.");
    expect(await cancelMembership(env, user, await shownNow())).toBe("done");
    expect(subscription.status).toBe("canceled");
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ["during a trial, after its bill for nothing", { status: "trialing", periodEnd: IN_A_WEEK }, { amount_paid: 0 }],
    ["during a trial, while that bill is a draft", { status: "trialing", periodEnd: IN_A_WEEK }, { status: "draft", amount_due: 0 }],
    ["mid-period, once it's paid", {}, { amount_paid: 5900 }],
    ["after a bill that was called off", {}, { status: "void", amount_due: 5900 }],
  ])("waits for the period to end %s", async (_, o, invoice) => {
    const subscription = await subscriber(o);
    stripe.addInvoice({ customer: subscription.customer, subscription: subscription.id, ...invoice });
    expect((await visit("/account/cancel")).text).toContain("You'll keep Premium until");
    expect(await cancelMembership(env, user, await shownNow())).toBe("done");
    expect(changes()).toEqual([`POST subscriptions/${subscription.id} cancel_at_period_end=true`]);
  });

  it("changes nothing if the bills can't be read", async () => {
    const subscription = await subscriber(), shown = await shownNow();
    stripe.fail("GET /v1/invoices", 500);
    expect(await cancelMembership(env, user, shown)).toBe("failed");
    const back = (await get("/account/cancel", { cookie })).headers.get("location")!;
    expect(back).toBe("/account?change=not-cancelled");
    expect((await visit(back)).main).toContain(`<p class="problem" role="alert">${FAILED}</p>`);
    expect(changes()).toEqual([]);
    expectLogged(subscription.customer, "still to be paid", "StripeAPIError 500");
  });

  it("still says it's cancelled if the bills can't be read any more after it", async () => {
    const subscription = await subscriber();
    const shown = await shownNow(), changing = stripe.holdNextAnswer(`POST ${LIST}/${subscription.id}`);
    const pressed = cancel(shown);
    await changing.answered;
    stripe.fail("GET /v1/invoices", 500);
    changing.arrive();
    const back = await pressed;
    expect(back).toBe(`/account?change=cancelled&at=${NOW}`);
    const promise = "You won't be charged again.";
    expect((await visit(back)).part("membership")).toContain(promise);
    // Opened again later, nobody has just checked that any more.
    vi.setSystemTime(NOW + 60_000);
    for (const old of [back, "/account?change=cancelled", "/account?change=cancelled&at=x"]) {
      const page = await visit(old);
      expect(page.text).toContain(`${CANCELLED} Premium Premium ends on 5 January 2028 Keep Premium`);
      expect(page.text).not.toContain(promise);
    }
  });

  it("asks again if the bill is made while they're cancelling", async () => {
    const subscription = await subscriber();
    const shown = await shownNow(), changing = stripe.holdNextAnswer(`POST ${LIST}/${subscription.id}`);
    const pressed = cancel(shown);
    await changing.answered;
    stripe.addDraft(subscription, 5900);
    changing.arrive();
    const page = await visit(await pressed);
    expect(page.text).toContain(SHOWN_AGAIN);
    // By now it's set to end, so there's nothing to come back for.
    expect(page.text).toContain(NOT_TAKEN.replace("come back to cancel once that payment has gone through", "wait for that payment to go through instead"));
  });
});

describe("with an older bill that was never paid, behind one that was", () => {
  const older = (until: string, when: "first" | "instead") => "A payment hasn't gone through, so Premium ends today. We won't try your card again."
    + ` To keep Premium until ${until}, pay that bill in your account ${when}.`;

  it.each<[Record<string, unknown>, string]>([
    [{}, older("5 January 2028", "first")], [{ cancel_at_period_end: true }, older("5 January 2028", "instead")],
    // Already set to end sooner than the time they've paid for.
    [{ cancel_at: IN_A_WEEK }, older("5 January", "instead")],
  ])("cancelling ends it at once, and the bill can't be paid any more (%o)", async (o, expected) => {
    const subscription = await subscriber(o), bill = owesOlder(stripe, subscription);
    const page = await visit("/account/cancel");
    expect(page.text).toContain(`Cancel Premium? ${expected} Your trips`);
    expect(page.text).not.toMatch(/You'll keep|next payment/);
    const back = await cancel(page.hidden("<form").shown);
    expect(changes()).toEqual([`DELETE subscriptions/${subscription.id}`, `POST invoices/${bill.id}/void`]);
    expect(bill.status).toBe("void");
    const after = await visit(back);
    expect(after.text).toContain(CANCELLED_NOW);
    expect(after.text).toContain("Premium ended on 29 December");
  });

  it("asks again if the page was opened before that was known", async () => {
    const subscription = await subscriber(), shown = await shownNow(), bill = owesOlder(stripe, subscription);
    const page = await visit(await cancel(shown));
    expect(changes()).toEqual([]);
    expect(page.text).toContain(SHOWN_AGAIN);
    expect(page.text).toContain(older("5 January 2028", "first"));
    // Once it's paid, they keep the time they've paid for.
    Object.assign(bill, { status: "paid", amount_paid: 5900 });
    expect((await visit("/account/cancel")).text).toContain("You'll keep Premium until 5 January 2028. You won't be charged again.");
  });

  it("does the same for a second subscription", async () => {
    const first = await subscriber({ created: NOW / 1000 - 100 });
    const second = stripe.addSubscription({ customer: first.customer, periodEnd: IN_A_WEEK, cancel_at_period_end: true });
    const bill = owesOlder(stripe, second);
    const page = await visit("/account/cancel");
    expect(page.text).toContain("Cancel Premium? You'll keep Premium until 5 January 2028. You won't be charged again. This cancels 2 subscriptions."
      + " Yearly plan, due to renew on 5 January 2028. It won't renew, and you won't be charged for it again."
      // Its bill isn't on their Account page, so they aren't told to pay it there.
      + " Yearly plan, set to end on 5 January. It ends today, because a payment hasn't gone through. We won't try your card again. Your trips");
    const back = await cancel(page.hidden("<form").shown);
    expect(changes()).toEqual([
      `POST subscriptions/${first.id} cancel_at_period_end=true`, `DELETE subscriptions/${second.id}`, `POST invoices/${bill.id}/void`,
    ]);
    const after = await visit(back);
    expect(after.text).toContain(CANCELLED);
    expect(after.text).toContain(ends("5 January 2028"));
  });

  it("offers to cancel the rest if the second one is only set to end", async () => {
    const first = await subscriber({ cancel_at_period_end: true });
    owesOlder(stripe, stripe.addSubscription({ customer: first.customer, periodEnd: IN_A_WEEK, cancel_at_period_end: true }));
    const page = await visit("/account?change=cancelled");
    expect(page.text).toContain(PARTLY);
    expect(page.part("membership")).toBe("Premium Premium ends on 5 January 2028 Keep Premium");
  });

  it("still waits for the period to end if the other bill is a draft that Stripe won't charge", async () => {
    stripe.addDraft(await subscriber(), 5900).auto_advance = false;
    expect((await visit("/account/cancel")).text).toContain("You'll keep Premium until 5 January 2028.");
    expect(await cancelMembership(env, user, await shownNow())).toBe("done");
  });

  const open = (subscription: Record<string, any>, amount_due: number) => stripe.addInvoice({
    customer: subscription.customer, subscription: subscription.id, status: "open", amount_due, auto_advance: true,
  });
  it.each<[string, (s: Record<string, any>) => void, string]>([
    ["several", (s) => void [open(s, 5900), open(s, 1200)], "2 payments haven't gone through, so Premium ends today. We won't try your card again."
      + " To keep Premium until 5 January 2028, pay those bills in your account first."],
    ["one, with a newer draft that Stripe won't charge", (s) => void [open(s, 5900), stripe.addDraft(s, 1200).auto_advance = false],
      older("5 January 2028", "first")],
    ["one, with the next one about to be charged", (s) => void [open(s, 1200), stripe.addDraft(s, 5900)],
      "Your next payment is about to be taken and an earlier one hasn't gone through, so Premium ends today. You won't be charged for either."
      + " To keep Premium until 5 January 2028, pay that bill in your account and come back to cancel once your next payment has gone through."],
    ["several, with the next one about to be charged", (s) => void [open(s, 1200), open(s, 1300), stripe.addDraft(s, 5900)],
      "Your next payment is about to be taken and 2 earlier ones haven't gone through, so Premium ends today. You won't be charged for any of them."
      + " To keep Premium until 5 January 2028, pay those bills in your account and come back to cancel once your next payment has gone through."],
  ])("gives a reason and advice that fit: %s", async (_, make, expected) => {
    make(await subscriber());
    expect((await visit("/account/cancel")).text).toContain(`Cancel Premium? ${expected} Your trips`);
  });
});

describe("a page that no longer matches what they have", () => {
  const pay = (bill: Record<string, any>) => Object.assign(bill, { status: "paid", amount_paid: bill.amount_due });
  /** Stripe moves on to the next period, and its bill has been paid. */
  const renew = (s: Record<string, any>) => {
    Object.assign(s.items.data[0], { current_period_start: NEXT_YEAR, current_period_end: NEXT_YEAR + 366 * 86_400 });
    stripe.addInvoice({ customer: s.customer, subscription: s.id, amount_paid: 5900 });
  };
  type Sub = Record<string, any>;

  it.each<[string, Record<string, unknown>, (s: Sub) => Sub | null, (s: Sub, bill: Sub) => void, "canceled" | "unchanged"]>([
    ["the bill about to be taken is paid", {}, (s) => stripe.addDraft(s, 5900), (_, bill) => void pay(bill), "unchanged"],
    ["an older bill is paid, and another is still due", {}, (s) => (stripe.addDraft(s, 1200), owesOlder(stripe, s)), (_, bill) => void pay(bill), "unchanged"],
    ["a failed payment goes through", { status: "past_due" }, (s) => owesOlder(stripe, s), (s, bill) => (pay(bill), void (s.status = "active")), "unchanged"],
    ["a failed payment goes through, and a new bill is made", { status: "past_due" }, (s) => owesOlder(stripe, s),
      (s, bill) => (pay(bill), stripe.addDraft(s, 5900), void (s.status = "active")), "unchanged"],
    ["a renewal is paid", {}, () => null, (s) => renew(s), "unchanged"],
    ["a new period starts while an older bill is due", {}, (s) => owesOlder(stripe, s), (s) => renew(s), "unchanged"],
    ["a bill appears", {}, () => null, (s) => void stripe.addDraft(s, 5900), "unchanged"],
    ["another bill appears", {}, (s) => owesOlder(stripe, s), (s) => void owesOlder(stripe, s, 1200), "unchanged"],
    ["a bill's amount changes", {}, (s) => owesOlder(stripe, s), (_, bill) => void (bill.amount_due = 1200), "unchanged"],
    ["a draft is finished, so it can be paid", {}, (s) => stripe.addDraft(s, 5900), (_, bill) => void (bill.status = "open"), "unchanged"],
    ["one bill takes the place of another", {}, (s) => owesOlder(stripe, s), (s, bill) => (pay(bill), void owesOlder(stripe, s)), "unchanged"],
    ["they set it to end in another tab", {}, (s) => owesOlder(stripe, s), (s) => void (s.cancel_at_period_end = true), "unchanged"],
    ["a switch is made in another tab", {}, () => null, (s) => void switching(stripe, s, "monthly", NEXT_YEAR), "unchanged"],
    ["a second subscription appears", {}, () => null, (s) => void stripe.addSubscription({ customer: s.customer, periodEnd: IN_A_WEEK }), "unchanged"],
    ["nothing changes", {}, () => null, () => {}, "canceled"],
    ["nothing changes, with a bill about to be taken", {}, (s) => stripe.addDraft(s, 5900), () => {}, "canceled"],
    ["nothing changes, with an older bill", {}, (s) => owesOlder(stripe, s), () => {}, "canceled"],
    ["nothing changes after a failed payment", { status: "past_due" }, (s) => owesOlder(stripe, s), () => {}, "canceled"],
    ["only time passes", {}, (s) => owesOlder(stripe, s), () => void vi.setSystemTime(NOW + 30 * 60_000), "canceled"],
  ])("%s", async (_, o, arrange, change, expected) => {
    const subscription = await subscriber(o), bill = arrange(subscription), shown = await shownNow();
    change(subscription, bill ?? {});
    const back = await cancel(shown);
    if (expected === "canceled") {
      expect(back).toContain("/account?change=cancelled");
      expect(changes().filter((c) => !c.endsWith("/void"))).toHaveLength(1);
      return;
    }
    expect(back).toBe("/account/cancel?changed=1");
    expect(changes()).toEqual([]);
    expect(subscription.status).not.toBe("canceled");
    const page = await visit(back);
    expect(page.main).toContain(`<p class="problem" role="alert">${SHOWN_AGAIN}</p>`);
    // Pressing it again, having seen that, works.
    expect(await cancel(page.hidden("<form").shown)).toContain("/account?change=cancelled");
  });
});

describe("if what they were shown is no longer so", () => {
  it.each<[string, string, (s: Record<string, any>) => void, string]>([
    ["a payment has failed since", "an old page", (s) => void (s.status = "past_due"), "so Premium ends today."],
    ["a new bill has been made since", "an old page", (s) => void stripe.addDraft(s, 5900), NOT_TAKEN],
    ["the form doesn't say", "", () => {}, "You'll keep Premium until 5 January 2028"],
  ])("changes nothing and shows the page again: %s", async (_, shown, change, expected) => {
    const subscription = await subscriber();
    change(subscription);
    const page = await visit(await cancel(shown));
    expect(changes()).toEqual([]);
    expect(page.main).toContain(`<p class="problem" role="alert">${SHOWN_AGAIN}</p>`);
    expect(page.text).toContain(expected);
    // Pressing it again works.
    expect((await visit(await cancel(page.hidden("<form").shown))).text).toContain(CANCELLED);
  });
});

describe("with two live subscriptions", () => {
  /** The first is the one Llama goes by. */
  async function two(first: Record<string, unknown> = {}, second: Record<string, unknown> = {}) {
    const a = await subscriber({ created: NOW / 1000 - 100, ...first });
    return [a, stripe.addSubscription({ customer: a.customer, periodEnd: IN_A_WEEK, ...second })] as const;
  }

  it("cancels both, each in its own way, after saying so", async () => {
    const [a, b] = await two({}, { status: "past_due" });
    const page = await visit("/account/cancel");
    expect(page.text).toContain("Cancel Premium? You'll keep Premium until 5 January 2028. You won't be charged again. This cancels 2 subscriptions."
      + " Yearly plan, due to renew on 5 January 2028. It won't renew, and you won't be charged for it again."
      + " Yearly plan, due to renew on 5 January. It ends today, because we couldn't take its last payment. We won't try your card again. Your trips");
    const back = await cancel(page.hidden("<form").shown);
    expect(changes()).toEqual([`POST subscriptions/${a.id} cancel_at_period_end=true`, `DELETE subscriptions/${b.id}`]);
    const after = await visit(back);
    expect(after.text).toContain(CANCELLED);
    expect(after.text).toContain(ends("5 January 2028"));
  });

  it.each([0, 1])("doesn't promise anything if one fails, and offers the rest (%s)", async (failing) => {
    const both = await two();
    const path = `POST ${LIST}/${both[failing].id}`;
    // Refused, so it isn't tried again by itself.
    stripe.fail(path, 400, 1);
    const page = await visit(await cancel());
    expect(page.text).toContain(PARTLY);
    expect(page.text).not.toContain("won't be charged again");
    expect(page.main).toContain('<a href="/account/cancel">Cancel the rest</a>');
    expect(both.map((s) => s.cancel_at_period_end)).toEqual([failing !== 0, failing !== 1]);

    // A later plain visit shows the one that is still charging, not the one that was cancelled.
    const later = await visit("/account");
    expect(later.text).toContain(`Your next payment is A$59 on 5 January${failing === 0 ? " 2028" : ""}. Switch`);
    expect(later.text).not.toContain("Premium ends");
    expect(later.main).toContain(CANCEL_LINK);

    const rest = await visit("/account/cancel");
    // Whichever ends last, though only the other is still to be cancelled.
    expect(rest.text).toContain("You'll keep Premium until 5 January 2028. You won't be charged again. This cancels 1 of your 2 subscriptions."
      + ` Yearly plan, due to renew on 5 January${failing === 0 ? " 2028" : ""}. It won't renew`);
    expect((await visit(await cancel(rest.hidden("<form").shown))).text).toContain(CANCELLED);
    expect(both.every((s) => s.cancel_at_period_end)).toBe(true);
  });

  it("never says cancelled while the other is still running, whatever the address says", async () => {
    await two({ cancel_at_period_end: true });
    for (const change of ["cancelled", "not-cancelled", "cancel-unknown"]) {
      const page = await visit(`/account?change=${change}`);
      expect(page.text).not.toContain(CANCELLED);
      expect(page.text).toContain("Your next payment is A$59 on 5 January. Switch");
      expect(page.main).toContain(CANCEL_LINK);
    }
  });

  it("offers to cancel the rest if the other one doesn't give Premium, so isn't the one shown", async () => {
    const [, unpaid] = await two({ cancel_at_period_end: true }, { status: "unpaid" });
    const page = await visit("/account?change=cancelled");
    // Nothing about not being charged, because they still could be.
    expect(page.part("membership")).toBe("Premium Premium ends on 5 January 2028 Keep Premium");
    expect(page.text).toContain(PARTLY);
    expect(page.text).not.toContain(CANCELLED);
    const rest = await visit("/account/cancel");
    expect(rest.text).toContain("You'll keep Premium until 5 January 2028. You won't be charged again. This cancels 1 of your 2 subscriptions."
      + " Yearly plan, due to renew on 5 January. It ends today, because we couldn't take its last payment.");
    await cancel(rest.hidden("<form").shown);
    expect(changes()).toEqual([`DELETE subscriptions/${unpaid.id}`]);
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>, (a: Record<string, any>, b: Record<string, any>) => void, string]>([
    ["the first ends today, and the second keeps Premium going", {}, { plan: "monthly" }, (a) => void owesOlder(stripe, a),
      "You'll keep Premium until 5 January. You won't be charged again. This cancels 2 subscriptions."
      + " Yearly plan, due to renew on 5 January 2028. It ends today, because a payment hasn't gone through. We won't try your card again."
      + " To keep this plan until 5 January 2028, pay that bill in your account first."
      + " Monthly plan, due to renew on 5 January. It won't renew, and you won't be charged for it again."],
    ["the first ends today, and the second is already set to end", {}, { plan: "monthly", cancel_at_period_end: true }, (a) => void stripe.addDraft(a, 5900),
      "You'll keep Premium until 5 January. You won't be charged again. This cancels 1 of your 2 subscriptions."
      + " Yearly plan, due to renew on 5 January 2028. It ends today, because its next payment is about to be taken. You won't be charged for it."
      + " To keep this plan until 5 January 2028, come back to cancel once that payment has gone through."],
    ["both end today", {}, { plan: "monthly", status: "paused" }, (a) => void owesOlder(stripe, a),
      "Premium ends today. You won't be charged again. This cancels 2 subscriptions."
      + " Yearly plan, due to renew on 5 January 2028. It ends today, because a payment hasn't gone through. We won't try your card again."
      + " To keep this plan until 5 January 2028, pay that bill in your account first."
      + " Monthly plan, due to renew on 5 January. It ends today, and you won't be charged for it."],
    ["both end today, and neither gives Premium", { status: "unpaid" }, { plan: "monthly", status: "paused" }, () => {},
      "You won't be charged again. This cancels 2 subscriptions."
      + " Yearly plan, due to renew on 5 January 2028. It ends today, because we couldn't take its last payment. We won't try your card again."
      + " Monthly plan, due to renew on 5 January. It ends today, and you won't be charged for it."],
  ])("says which one ends when, and why: %s", async (_, first, second, arrange, expected) => {
    arrange(...await two(first, second));
    const page = await visit("/account/cancel");
    expect(page.text).toContain(`Cancel Premium? ${expected} Your trips`);
    expect(await cancel()).toContain("/account?change=cancelled");
  });

  it("keeps only the one Llama goes by", async () => {
    const [a, b] = await two({ cancel_at_period_end: true }, { cancel_at_period_end: true });
    await keep();
    expect(changes()).toEqual([`POST subscriptions/${a.id} cancel_at_period_end=false`]);
    expect(b.cancel_at_period_end).toBe(true);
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
    expect(page.text).toContain(NEXT);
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
    expect(page.text).toContain("Premium ended on 29 December");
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
  type Button = (shown?: string) => Promise<string>;
  const both: [string, Button, Record<string, unknown>][] = [["cancel", cancel, {}], ["keep", keep, { cancel_at_period_end: true }]];
  /** What the page showed before anything went wrong. Keeping Premium has no page. */
  const shownFor = async (button: Button) => (button === cancel ? shownNow() : undefined);

  it.each(both)("%s doesn't act on a stale row", async (_, button, o) => {
    const { customer } = await subscriber(o), shown = await shownFor(button);
    stripe.fail(LIST, 500);
    const page = await visit(await button(shown));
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

  it.each(both)("%s doesn't say that nothing has changed if Stripe never answered, because it still might", async (name, button, o) => {
    const { id } = await subscriber(o), shown = await shownFor(button), faked = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
      if (init?.method === "POST" && String(input).endsWith(id)) throw new TypeError("The connection was lost");
      return faked(input, init);
    });
    expect(await button(shown)).toBe(`/account?change=${name}-unknown`);
  });

  // Stripe says 409 to the retry while it's still working on the first try.
  it.each(both.flatMap(([name, button, o]) => [409, 429, 500].map((status) => [name, status, button, o] as const)))(
    "%s doesn't say so either if the retry after a timeout gets a %s", async (name, status, button, o) => {
      const { id, customer } = await subscriber(o), shown = await shownFor(button), faked = globalThis.fetch;
      let tries = 0;
      vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
        if (init?.method === "POST" && String(input).endsWith(id) && ++tries === 1) throw new TypeError("The connection was lost");
        return faked(input, init);
      });
      stripe.fail(`POST ${LIST}/${id}`, status);
      const back = await button(shown);
      expect([tries, back]).toEqual([2, `/account?change=${name}-unknown`]);
      expectLogged(customer, String(status));
      expect((await visit(back)).text).not.toMatch(/nothing has changed/i);
    });

  it("believes a sync over an error, since the change may have gone through", async () => {
    const subscription = await subscriber();
    const shown = await shownNow(), asked = stripe.holdNextAnswer(`GET ${LIST}`);
    const pressed = cancel(shown);
    await asked.answered;
    subscription.cancel_at_period_end = true;
    stripe.fail(`POST ${LIST}/${subscription.id}`, 500);
    asked.arrive();
    const page = await visit(await pressed);
    expect(page.text).toContain(CANCELLED);
    expect(page.text).not.toContain(FAILED);
  });

  /** Presses it, with the change refused and every sync after the first one failing. */
  async function failBoth(button: Button, id: string) {
    const shown = await shownFor(button);
    stripe.fail(`POST ${LIST}/${id}`, 400);
    return (await Promise.all([button(shown), failAfterFirstSync()]))[0];
  }

  it.each(both)("%s says it can't tell if the sync after a failure fails too", async (name, button, o) => {
    const { id } = await subscriber(o);
    const back = await failBoth(button, id);
    expect(back).toBe(`/account?change=${name}-unknown`);
    const page = await visit(back);
    expect(page.main).toContain(`<p class="problem" role="alert">${UNKNOWN}</p>`);
    expect(page.text).toContain(NO_STATE);
    // When to look again is only said once.
    expect(page.text.split("Check again in a minute.")).toHaveLength(2);
    expect(page.text).not.toMatch(/nothing has changed|next payment|Premium ends/i);
  });

  it.each<[string, Record<string, unknown>, string, string]>([
    ["cancel-unknown", { cancel_at_period_end: true }, CANCELLED, ends("5 January 2028")],
    ["cancel-unknown", {}, STILL_ON, NEXT],
    ["keep-unknown", {}, KEPT, NEXT],
  ])("a later sync settles it (%s, %o)", async (change, o, sentence, state) => {
    await subscriber(o);
    const page = await visit(`/account?change=${change}`);
    expect(page.text).toContain(sentence);
    expect(page.text).toContain(state);
  });

  it("still can't tell whether Premium will be kept while it looks set to end, because Stripe may not have finished", async () => {
    await subscriber({ cancel_at_period_end: true });
    const page = await visit("/account?change=keep-unknown");
    expect(page.text).toContain(UNKNOWN);
    expect(page.text).not.toMatch(/nothing has changed/i);
    expect(page.text).toContain(ends("5 January 2028"));
  });

  it("notices that a change of plan was called off, though Stripe's answer was lost", async () => {
    const subscription = await subscriber();
    const schedule = switching(stripe, subscription, "monthly", NEXT_YEAR);
    const shown = await shownNow(), asked = stripe.holdNextAnswer(`GET ${LIST}`);
    const pressed = cancel(shown);
    await asked.answered;
    // It was released, but neither that answer nor the next question got through.
    Object.assign(schedule, { status: "released" });
    subscription.schedule = null;
    stripe.fail(/release$/, 500);
    stripe.fail(`GET ${LIST}/${subscription.id}`, 500);
    asked.arrive();
    const page = await visit(await pressed);
    expect(page.text).toContain(SWITCH_REMOVED);
    expect(page.text).not.toMatch(/nothing has changed/i);
  });

  it.each<[string, Button, Record<string, unknown>, string]>([["cancel", cancel, {}, CANCELLED_NOW], ["keep", keep, { cancel_at_period_end: true }, KEPT]])(
    "%s still counts if only saving it fails, and the page doesn't say otherwise", async (_, button, o, sentence) => {
      const { customer } = await subscriber(o), shown = await shownFor(button);
      const [back] = await Promise.all([button(shown), failAfterFirstSync()]);
      expectLogged(customer, "StripeAPIError 500");
      const page = await visit(back);
      expect(page.text).toContain(sentence);
      expect(page.text).toContain(NO_STATE);
      expect(page.text).not.toMatch(/next payment|Premium ends/);
      expect(page.main).not.toMatch(/\/account\/(cancel|keep)/);
    });

  it("answers failed if the database can't be read", async () => {
    await subscriber();
    expect(await cancelMembership({ ...env, ...brokenDb("FROM billing") }, user, "")).toBe("failed");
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
    expect((await visit("/account?change=cancelled")).text).not.toMatch(/cancelled/i);
    expect((await visit("/account?change=kept")).text).toContain("Yearly plan");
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
    expect(page.text).not.toContain("A$12");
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
  const AMEX = { id: "pm_amex", type: "card", card: { brand: "amex", last4: "0005", exp_month: 3, exp_year: 2028 } };
  const LINK = { id: "pm_link", type: "link", link: { email: "mia@example.com" } };
  const seconds = (...date: [number, number, number, number?]) => Date.UTC(...date) / 1000;
  const customer = () => stripe.customers.at(-1)!;

  beforeEach(() => void stripe.paymentMethods.push(VISA, AMEX, LINK));

  /** The part of the page about the card. */
  const cardPart = (main: string) => main.match(/<section class="account-card"[^>]*>(.*?)<\/section>/s)![1];
  const VISA_CARD = { brand: "visa", name: "Visa", last4: "4242", expires: "12/30", expired: false };
  const AMEX_CARD = { brand: "amex", name: "American Express", last4: "0005", expires: "03/28", expired: false };
  const LINK_CARD = { brand: "link", name: "Link", last4: null, expires: null, expired: false };

  it.each([
    ["the subscription's own", "pm_visa", "pm_amex", VISA_CARD],
    ["else the customer's", null, "pm_amex", AMEX_CARD],
    ["Link", "pm_link", "pm_visa", LINK_CARD],
    ["none", null, null, null],
  ])("shows the card: %s", async (_, own, theirs, expected) => {
    const subscription = await subscriber({ default_payment_method: own });
    customer().invoice_settings.default_payment_method = theirs;
    expect((await membershipDetails(env, await row()))!.card).toEqual(expected && expect.objectContaining(expected));
    const { main, part } = await visit("/account");
    expect(part("account-card")).toBe(expected?.last4
      ? `Payment cards ${expected.name} ending in ${expected.last4} Expires ${expected.expires} In use Add a new card The card you add will be the one in use.`
      : expected ? "Payment cards Link In use Add a new card The card you add will be the one in use." : "Payment cards There's no card on your account. Add a new card The card you add will be the one in use.");
    // The words beside the logo say which it is, so it isn't read out as well.
    expect(cardPart(main).match(/<svg class="card-logo"[^>]*>/)?.[0] ?? null).toEqual(expected && expect.stringContaining('aria-hidden="true"'));
    expect(main).not.toContain("pm_");
    expect(subscription.default_payment_method).toBe(own);
  });

  it("shows a plain card for an unknown brand, and Link for Link's own cards", async () => {
    await subscriber({ default_payment_method: "pm_new" });
    const method = { id: "pm_new", type: "card", card: { brand: "unknown", last4: "1111", exp_month: 1, exp_year: 2031 } };
    stripe.paymentMethods.push(method);
    expect((await membershipDetails(env, await row()))!.card).toMatchObject({ brand: "unknown", name: "Card", last4: "1111", expires: "01/31" });
    expect((await visit("/account")).part("account-card")).toBe("Payment cards Card ending in 1111 Expires 01/31 In use Add a new card The card you add will be the one in use.");
    method.card.brand = "link";
    expect((await membershipDetails(env, await row()))!.card).toMatchObject(LINK_CARD);
    expect((await visit("/account")).part("account-card")).toBe("Payment cards Link In use Add a new card The card you add will be the one in use.");
  });

  it("has a logo of its own for every brand it knows", async () => {
    await subscriber({ default_payment_method: "pm_new" });
    const method = { id: "pm_new", type: "card", card: { brand: "", last4: "1111", exp_month: 1, exp_year: 2031 } };
    stripe.paymentMethods.push(method);
    const logos: string[] = [];
    for (const brand of ["amex", "cartes_bancaires", "diners", "discover", "eftpos_au", "jcb", "mastercard", "unionpay", "visa", "toString"]) {
      method.card.brand = brand;
      const { main } = await visit("/account");
      logos.push(cardPart(main).match(/<svg.*?<\/svg>/s)![0]);
    }
    expect(new Set(logos).size).toBe(logos.length);
  });

  it("lists payments in the currency paid and by the day paid where they live", async () => {
    await subscriber({ currency: "nzd" }, "NZ");
    // Made the day before it was paid, and already the 5th in Auckland by then.
    stripe.addInvoice({
      id: "in_1", customer: customer().id, amount_paid: 1250, currency: "sgd",
      created: seconds(2026, 0, 3), paid_at: seconds(2026, 0, 4, 14),
    });
    const { main, text } = await visit("/account");
    expect(text).toContain("Receipts Date For Amount Receipt 5 January 2026 Premium S$12.50 Download Premium receipt for 5 January 2026");
    expect(main).toMatch(/<a href="https:\/\/pay\.stripe\.com\/invoice\/acct_fake\/in_1\/pdf">Download <span class="unseen">/);
  });

  const lasting = (amount: number, start: number, end: number) => ({ amount, period: { start, end } });
  const JAN = seconds(2027, 0, 1), FEB = seconds(2027, 1, 1), MAR = seconds(2027, 2, 1), NEXT_JAN = seconds(2028, 0, 1);
  it.each<[string, ReturnType<typeof lasting>[], string]>([
    ["a year", [lasting(5900, JAN, NEXT_JAN)], "Yearly plan"],
    ["a leap year", [lasting(5900, NEXT_JAN, seconds(2029, 0, 1))], "Yearly plan"],
    ["a month", [lasting(1200, JAN, FEB)], "Monthly plan"],
    ["the shortest month", [lasting(1200, FEB, MAR)], "Monthly plan"],
    ["a year, less the rest of a month", [lasting(-1100, JAN, FEB), lasting(5900, JAN, NEXT_JAN)], "Yearly plan"],
    ["both", [lasting(1200, JAN, FEB), lasting(5900, JAN, NEXT_JAN)], "Premium"],
    ["something else", [lasting(1200, JAN, JAN)], "Premium"],
    ["another length", [lasting(300, JAN, JAN + 7 * 86_400)], "Premium"],
    ["nothing it lists", [], "Premium"],
  ])("says what a payment was for: %s", async (_, data, expected) => {
    await subscriber();
    stripe.addInvoice({ customer: customer().id, amount_paid: 1200, lines: { object: "list", has_more: false, data } });
    expect((await membershipDetails(env, await row()))!.receipts.map((r) => r.what)).toEqual([expected]);
    expect((await visit("/account")).text).toContain(`29 December 2026 ${expected} A$12 Download ${expected} receipt for 29 December 2026`);
  });

  it("shows the year however recent the payment was", async () => {
    await subscriber();
    stripe.addInvoice({ customer: customer().id, amount_paid: 5900 });
    expect((await visit("/account")).text).toContain("29 December 2026 Premium A$59 Download Premium receipt for 29 December 2026");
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

  it("keeps the receipts a table for screen readers, however it's laid out", async () => {
    await subscriber();
    stripe.addInvoice({ customer: customer().id, amount_paid: 5900 });
    const table = (await visit("/account")).main.match(/<table.*<\/table>/s)![0];
    const roles = (name: string) => table.match(new RegExp(` role="${name}"`, "g"))?.length;
    expect(["table", "row", "columnheader", "cell"].map(roles)).toEqual([1, 2, 4, 4]);
  });

  it("says there are none yet during a trial", async () => {
    await subscriber({ status: "trialing", periodEnd: IN_A_WEEK });
    stripe.addInvoice({ customer: customer().id, amount_paid: 0 });
    const page = await visit("/account");
    expect(page.text).toContain("Receipts No receipts yet.");
    expect(page.text).not.toContain("Download");
  });

  it("keeps receipts, but no card, for someone who has left", async () => {
    await subscriber({ status: "canceled", default_payment_method: "pm_visa" });
    customer().invoice_settings.default_payment_method = "pm_visa";
    stripe.addInvoice({ customer: customer().id, amount_paid: 5900 });
    const page = await visit("/account");
    expect(page.text).toContain("Download Premium receipt for 29 December 2026");
    expect(page.part("account-card")).toBeUndefined();
    expect(page.main).not.toMatch(/Visa|4242/);
  });

  it("asks Stripe nothing for someone who has never been to pay", async () => {
    const page = await visit("/account");
    expect(stripe.calls).toEqual([]);
    expect(page.text).toContain("You're on the free plan");
    expect(page.text).not.toContain("right now");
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
    expect(page.text).toContain("Yearly plan Your next payment is on 5 January 2028. Switch to monthly");
    expect(page.main).toContain(CANCEL_LINK);
    expect(page.part("account-card"))
      .toBe(`Payment cards ${NO_CARD} Add a new card You can still add a card. It will be the one in use, and you won't be charged when you add it.`);
    expect(page.part("account-receipts")).toBe(`Receipts ${NO_RECEIPTS}`);
    expectLogged(customer().id, "StripeAPIError 500");
    // One quick retry.
    expect(stripe.calls.filter((c) => (typeof path === "string" ? c.path === path : path.test(c.path)))).toHaveLength(2);
  });

  it("says that their cards and receipts can't be shown if Stripe can't be asked about someone who has left", async () => {
    await subscriber({ status: "canceled" });
    stripe.fail("/v1/invoices", 500);
    const page = await visit("/account");
    expect(page.part("account-receipts")).toBe(`Receipts ${NO_RECEIPTS}`);
    expect(page.part("account-card")).toBe(`Payment cards ${NO_CARD}`);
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
