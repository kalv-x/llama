import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "../src/auth";
import { getBilling } from "../src/billing";
import { startCardChange } from "../src/card";
import type { CountryCode, Env } from "../src/config";
import worker from "../src/index";
import { stripeFor } from "../src/stripe";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import {
  brokenDb, catchLogs, ensureCustomer, get, IN_A_WEEK, NEXT_YEAR, NOW, ORIGIN, post, readPage, resetDb, signIn, stopClock, subscribe, switching,
} from "./helpers";

const SESSIONS = "/v1/checkout/sessions", LIST = "/v1/subscriptions";
const FORM = '<form method="post" action="/account/card"';
const popupOf = (html: string) => html.slice(html.indexOf("</footer>")).split("</body>")[0];
/** The words on Llama's own button in the pop-up. */
const payButton = (html: string) => popupOf(html).match(/<button type="button" class="button" data-pay-confirm="true" data-pay-busy="[^"]*">([^<]*)<\/button>/)?.[1];
/** The line above the other ways to pay, and what Llama's button says once it's pressed. */
const orLine = (html: string) => popupOf(html).match(/<p class="pay-or">([^<]*)<\/p>/)?.[1];
const busy = (html: string) => popupOf(html).match(/data-pay-busy="([^"]*)"/)?.[1];
/** The button, and what its form says was shown. It only stands out when a payment has failed. */
const button = ({ owed = "", quiet = true, popup = true } = {}) => `${FORM}${popup ? ' data-pay="true"' : ""}><input type="hidden" name="owed" value="${owed}"/>`
  + `<button class="${quiet ? "button pale" : "button"}">Add a new card</button></form>`;
const OWING = "Card changed, but a payment is still due.";
const PARTLY = "Card changed and a payment made, but another is still due.";
const REPLACED = "You've changed your card since then, so we left it as it is.";
const AMOUNT_CHANGED = "What you owe has changed. Check it below, then choose your card again.";
const NOTHING_OWED = "You don't owe anything now, so your card wasn't changed.";
const NOT_CHANGED = "Your card wasn't changed. Try again in a minute.";
const CHANGED = "Card changed.";
const PAID = "Card changed and payment made.";
const DECLINED = "Card changed, but we couldn't charge it, so your payment is still due. Try another card.";
const UNKNOWN = "We couldn't check if that went through. Check your card and plan in a minute, and try again if they're wrong.";
const NOT_OPENED = "We couldn't open the card form. Try again in a minute.";
/** What the highlighted area says after a failed payment, up to its buttons. */
const failedFor = (amount: string) => `Premium We couldn't take your payment You owe ${amount} for your yearly plan. Add a new card to pay it and keep Premium.`;
const FAILED = failedFor("A$59");
/** The same if there's no bill to pay, or it can't be read. */
const FAILED_NO_BILL = "Premium We couldn't take your payment Add a new card to keep Premium. You won't be charged when you do.";
const FAILED_UNREAD = "Premium We couldn't take your payment Add a new card to keep Premium."
  + " We can't check what you owe right now, so you won't be charged when you do.";
const CARRIES_ON = "Premium Yearly plan Your next payment is A$59 on 5 January 2028. Switch to monthly";
/** What the page says the new card will be charged, for a member whose plan is paid up. */
const owes = (amount: string) => `You owe ${amount}. Add a new card to pay it.`;
const [CARD_CHANGED, CARD_PAID, CARD_DECLINED, CARD_UNKNOWN, CARD_NOT_OPENED, CARD_PARTLY, CARD_REPLACED, CARD_AMOUNT_CHANGED] =
  ["changed", "paid", "declined", "unknown", "not-opened", "partly-paid", "replaced", "amount-changed"].map((how) => `/account?change=card-${how}`);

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

const customer = () => stripe.customers[0];
const visit = (path: string, o: Partial<Env> = {}) => readPage(path, { cookie, env: o });
const row = async () => (await getBilling(env, user.id))!;

/** A member who pays with a Visa. */
async function member(o: Record<string, unknown> = {}, country?: CountryCode) {
  const subscription = await subscribe(stripe, user, o, country);
  stripe.paymentMethods.push({ id: "pm_old", type: "card", customer: subscription.customer, card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2030 } });
  subscription.default_payment_method = customer().invoice_settings.default_payment_method = "pm_old";
  return subscription;
}

/** A bill for a year. */
const openBill = (subscription: Record<string, any>, o: Record<string, unknown> = {}) => stripe.addInvoice({
  customer: subscription.customer, subscription: subscription.id, status: "open", amount_due: 5900, status_transitions: { paid_at: null },
  lines: { object: "list", has_more: false, data: [{ amount: 5900, period: { start: NOW / 1000, end: NOW / 1000 + 365 * 86_400 } }] }, ...o,
});

/** A member whose last payment failed. */
async function failedMember(o: Record<string, unknown> = {}) {
  const subscription = await member({ status: "past_due", ...o });
  return { subscription, bill: openBill(subscription) };
}

const ask = (o: Parameters<typeof post>[2] = {}, form: Record<string, string> = {}) => post("/account/card", form, { cookie, ...o });
const IN_PAGE = { headers: { accept: "application/json" } };
const askFromPage = (form?: Record<string, string>) => ask(IN_PAGE, form);
/** What the page's form sends. */
const shown = async () => (await visit("/account")).hidden(FORM);

/** Opens the Account page, presses the button, and gives the session it made. */
async function start(form?: Record<string, string>): Promise<Record<string, any>> {
  expect(await (await askFromPage(form ?? await shown())).json()).toHaveProperty("clientSecret");
  return stripe.sessions.at(-1)!;
}
/** Where Stripe sends someone once they have entered a card. */
const finishPath = (session: Record<string, any>) =>
  (session.success_url ?? session.return_url).replace("{CHECKOUT_SESSION_ID}", session.id).replace(ORIGIN, "");
/** Enters a card, without coming back yet. */
async function enter() {
  const session = await start(), card = stripe.enterCard(session);
  stripe.calls.length = 0;
  return { session, card, path: finishPath(session) };
}
/** Comes back from Stripe, and gives where it leads. */
async function finish(path: string, o: Partial<Env> = {}) {
  const response = await get(path, { cookie, env: o });
  expect(response.status).toBe(303);
  return response.headers.get("location")!;
}

const cardsInUse = (subscription: Record<string, any>) =>
  [subscription.default_payment_method, customer().invoice_settings.default_payment_method];
/** What was changed, apart from whether a card may be offered again. That's in saved-cards.test.ts. */
const writes = () => stripe.calls.filter((c) => c.method !== "GET" && !/^\/v1\/payment_methods\/\w+$/.test(c.path));
const changes = () => writes().map((c) => `${c.path.replace("/v1/", "")} ${decodeURIComponent(String(c.params))}`);
const payments = () => writes().filter((c) => c.path.endsWith("/pay"));

function expectLogged(...parts: string[]) {
  for (const part of parts) expect(logs.text()).toContain(part);
  for (const personal of ["@", user.id, "told to fail", "sk_test"]) expect(logs.text()).not.toContain(personal);
}

describe("starting", () => {
  it.each([true, false])("asks Stripe only to collect a card, in the currency they pay in (in the page: %s)", async (inPage) => {
    await member({ currency: "nzd" }, "NZ");
    const response = await (inPage ? askFromPage() : ask());
    const [session] = stripe.sessions;
    if (inPage) expect(await response.json()).toEqual({ clientSecret: session.client_secret });
    else expect([response.status, response.headers.get("location")]).toEqual([303, session.url]);
    const [created] = writes();
    expect(writes()).toHaveLength(1);
    expect(created.path).toBe(SESSIONS);
    const done = `${ORIGIN}/account/card/done?session_id={CHECKOUT_SESSION_ID}`;
    expect(Object.fromEntries(created.params)).toEqual({
      mode: "setup", customer: customer().id, client_reference_id: user.id, currency: "nzd",
      billing_address_collection: "auto", "customer_update[address]": "auto", "customer_update[name]": "auto",
      "allowed_payment_method_types[0]": "card",
      ...(inPage ? { "allowed_payment_method_types[1]": "link", ui_mode: "elements", return_url: done }
        : { "wallet_options[link][display]": "never", ui_mode: "hosted_page", success_url: done, cancel_url: `${ORIGIN}/account` }),
    });
    expect(logs.text()).toBe("");
  });

  it.each(["trialing", "active", "past_due", "unpaid", "paused"])("works while %s", async (status) => {
    await member({ status });
    expect(await startCardChange(env, user, { origin: ORIGIN, inPage: true, owed: "", later: () => {} })).toHaveProperty("clientSecret");
  });

  it("makes no session without a live membership", async () => {
    expect((await ask()).headers.get("location")).toBe(CARD_NOT_OPENED);
    // The row hasn't heard yet that it ended.
    const subscription = await member();
    Object.assign(subscription, { status: "canceled", ended_at: NOW / 1000 });
    const back = (await ask()).headers.get("location")!;
    expect(stripe.sessions).toEqual([]);
    const page = await visit(back);
    expect(page.text).toContain("Premium ended on 29 December");
    expect(page.main).not.toMatch(/role="(status|alert)"|Add a new card/);
  });

  it.each([LIST, SESSIONS])("says so if %s fails", async (path) => {
    const { customer: id } = await member();
    stripe.fail(path, 500);
    expect(await (await askFromPage()).json()).toEqual({ redirect: CARD_NOT_OPENED });
    const back = (await ask()).headers.get("location")!;
    expect(back).toBe(CARD_NOT_OPENED);
    expect((await visit(back)).main).toContain(`<p class="problem" role="alert">${NOT_OPENED}</p>`);
    expectLogged(id, "StripeAPIError 500");
  });

  it("asks for the membership and the bills at the same time", async () => {
    await failedMember();
    const form = await shown();
    const held = [`GET ${LIST}`, "GET /v1/invoices"].map((route) => stripe.holdNextAnswer(route));
    const asking = askFromPage(form);
    await Promise.all(held.map((h) => h.answered));
    expect(stripe.sessions).toEqual([]);
    for (const h of held) h.arrive();
    expect(await (await asking).json()).toHaveProperty("clientSecret");
  });

  it("goes by the bills of the subscription they have now, if that isn't the one that was saved", async () => {
    const old = await member();
    openBill(old, { amount_due: 1200 });
    Object.assign(old, { status: "canceled", ended_at: NOW / 1000 });
    const now = stripe.addSubscription({ customer: old.customer, status: "past_due" }), bill = openBill(now);
    expect((await row()).stripeSubscriptionId).toBe(old.id);
    await start({ owed: `${bill.id}.5900` });
    expect(stripe.sessions[0].metadata).toEqual({ [bill.id]: "5900" });
  });

  it("closes earlier card pages once it has answered, not before", async () => {
    await member();
    const first = await start(), form = await shown();
    vi.setSystemTime(NOW + 60_000);
    const list = stripe.holdNextAnswer(`GET ${SESSIONS}`), ctx = createExecutionContext();
    const request = new Request<unknown, IncomingRequestCfProperties>(`${ORIGIN}/account/card`, {
      method: "POST", body: new URLSearchParams(form), headers: { origin: ORIGIN, cookie, ...IN_PAGE.headers },
    });
    // Stripe hasn't said yet which pages are open, but the answer is here.
    const response = await worker.fetch!(request, env as Env, ctx);
    expect(await response.json()).toEqual({ clientSecret: stripe.sessions[1].client_secret });
    expect(first.status).toBe("open");
    list.arrive();
    await waitOnExecutionContext(ctx);
    expect(stripe.sessions.map((s) => s.status)).toEqual(["expired", "open"]);
  });

  it("can still be finished, or closed, on a page from before Llama had its own form", async () => {
    const subscription = await member(), old = Object.assign(await start(), { ui_mode: "form" });
    const { card, path } = { card: stripe.enterCard(old), path: finishPath(old) };
    expect(await finish(path)).toBe(CARD_CHANGED);
    expect(cardsInUse(subscription)).toEqual([card.id, card.id]);
    const left = Object.assign(await start(), { ui_mode: "form" });
    vi.setSystemTime(NOW + 60_000);
    await start();
    expect(left.status).toBe("expired");
  });

  it("ignores what the form says about whose it is", async () => {
    await member();
    await post("/account/card", { customer: "cus_other", subscription: "sub_other", currency: "sgd" }, { cookie });
    expect(stripe.sessions[0]).toMatchObject({ customer: customer().id, currency: "aud" });
  });
});

describe("finishing", () => {
  it("uses the card for the subscription, then the customer, and charges nothing", async () => {
    const subscription = await member(), { card, path } = await enter();
    const back = await finish(path);
    expect(back).toBe(CARD_CHANGED);
    expect(changes()).toEqual([
      `subscriptions/${subscription.id} default_payment_method=${card.id}`,
      `customers/${subscription.customer} invoice_settings[default_payment_method]=${card.id}`,
    ]);
    const page = await visit(back);
    expect(page.main).toContain(`<p class="notice" role="status">${CHANGED}</p>`);
    expect(page.text).toContain("Mastercard ending in 4444 Expires 12/30");
    expect(logs.text()).toBe("");
  });

  it.each(["trialing", "active"])("leaves a new bill to Stripe, which charges the new card within the hour (%s)", async (status) => {
    const subscription = await member({ status });
    const bill = stripe.addDraft(subscription, 5900);
    expect(await finish((await enter()).path)).toBe(CARD_CHANGED);
    expect(bill.status).toBe("draft");
    expect(payments()).toEqual([]);
  });

  it("does the same from Stripe's own page", async () => {
    const subscription = await member();
    await ask();
    const card = stripe.enterCard(stripe.sessions[0]);
    expect(await finish(finishPath(stripe.sessions[0]))).toBe(CARD_CHANGED);
    expect(cardsInUse(subscription)).toEqual([card.id, card.id]);
  });

  it.each(["open", "expired"])("changes nothing if the session is %s", async (status) => {
    const subscription = await member(), session = await start();
    session.status = status;
    stripe.calls.length = 0;
    expect(await finish(finishPath(session))).toBe("/account");
    expect(writes()).toEqual([]);
    expect(cardsInUse(subscription)).toEqual(["pm_old", "pm_old"]);
  });

  it.each<[string, (session: Record<string, any>) => void]>([
    ["another person's customer", (s) => void (s.customer = "cus_other")],
    ["another person's reference", (s) => void (s.client_reference_id = "someone-else")],
    ["a payment", (s) => void (s.mode = "subscription")],
  ])("gives 404 for a session with %s", async (_, change) => {
    const { bill } = await failedMember(), { session, path } = await enter();
    change(session);
    expect((await get(path, { cookie })).status).toBe(404);
    expect(writes()).toEqual([]);
    expect(bill.status).toBe("open");
  });

  it("gives 404 to someone else, whoever they are", async () => {
    await failedMember();
    const { path } = await enter(), ana = await signIn("ana@example.com");
    for (const hasRow of [false, true]) {
      if (hasRow) await ensureCustomer(env, ana.user, "AU");
      stripe.calls.length = 0;
      expect((await get(path, { cookie: ana.cookie })).status).toBe(404);
      expect(writes()).toEqual([]);
    }
  });

  it.each(["", "?session_id=", "?session_id=sub_1", "?session_id=cs_test_1/../../customers", `?session_id=cs_${"a".repeat(300)}`])(
    "gives 404 for %j without asking Stripe", async (query) => {
      await member();
      expect((await get(`/account/card/done${query}`, { cookie })).status).toBe(404);
      expect(stripe.calls).toEqual([]);
    });

  it("gives 404 for one Stripe doesn't know", async () => {
    await member();
    expect((await get("/account/card/done?session_id=cs_test_unknown", { cookie })).status).toBe(404);
  });
});

describe("with a payment that failed", () => {
  it("pays it with the new card, and Premium is active again", async () => {
    const { subscription, bill } = await failedMember(), { card, path } = await enter();
    const back = await finish(path);
    expect(back).toBe(CARD_PAID);
    expect(changes()).toEqual([
      `subscriptions/${subscription.id} default_payment_method=${card.id}`,
      `customers/${subscription.customer} invoice_settings[default_payment_method]=${card.id}`,
      `invoices/${bill.id}/pay payment_method=${card.id}`,
    ]);
    // Saved before the page is shown.
    expect((await row()).status).toBe("active");
    const page = await visit(back);
    expect(page.main).toContain(`<p class="notice" role="status">${PAID}</p>`);
    expect(page.part("membership")).toBe(CARRIES_ON);
    expect(page.text).toContain("29 December 2026 Yearly plan A$59 Download");
    expect(logs.text()).toBe("");
  });

  it("chooses no idempotency key, because Stripe would repeat an earlier decline for it", async () => {
    const { bill } = await failedMember();
    stripe.cardProblem = { code: "card_declined" };
    expect(await finish((await enter()).path)).toBe(CARD_DECLINED);
    const [first] = payments();
    stripe.cardProblem = null;
    vi.setSystemTime(NOW + 60_000);
    expect(await finish((await enter()).path)).toBe(CARD_PAID);
    expect(bill.status).toBe("paid");
    // The stripe package makes one up for each payment, so that its own retry is safe.
    expect(payments()[0].idempotencyKey).not.toBe(first.idempotencyKey);
  });

  it.each([{ code: "card_declined", decline_code: "insufficient_funds" }, { code: "expired_card" }])(
    "says so if the card is refused, and keeps the new card (%o)", async (problem) => {
      const { subscription, bill } = await failedMember(), { card, path } = await enter();
      stripe.cardProblem = problem;
      const back = await finish(path);
      expect(back).toBe(CARD_DECLINED);
      expect(bill.status).toBe("open");
      expect(cardsInUse(subscription)).toEqual([card.id, card.id]);
      const page = await visit(back);
      expect(page.main).toContain('<p class="problem" role="alert">');
      expect(page.text).toContain(DECLINED);
      expect(page.text).toContain("Mastercard ending in 4444 Expires 12/30");
      expect(page.text).toContain(FAILED);
      expectLogged(bill.id, problem.code);
    });

  it.each([
    { code: "invoice_payment_intent_requires_action" }, { code: "card_declined", decline_code: "authentication_required" },
  ])("goes to that bill's page if the bank must approve it (%o)", async (problem) => {
    const { subscription, bill } = await failedMember(), { card, path } = await enter();
    stripe.cardProblem = problem;
    expect(await finish(path)).toBe(bill.hosted_invoice_url);
    expect(cardsInUse(subscription)).toEqual([card.id, card.id]);
    expect(bill.status).toBe("open");
  });

  it("never leads anywhere but Stripe to approve it", async () => {
    const { bill } = await failedMember(), { path } = await enter();
    stripe.cardProblem = { code: "invoice_payment_intent_requires_action" };
    for (const url of [null, "https://evil.test/", "javascript:alert(1)"]) {
      bill.hosted_invoice_url = url;
      expect(await finish(path)).toBe(CARD_DECLINED);
    }
    expectLogged(bill.id);
  });

  it("pays only this subscription's bills", async () => {
    const { subscription, bill } = await failedMember();
    const old = stripe.addSubscription({ customer: subscription.customer, status: "canceled", created: NOW / 1000 - 9999 });
    const others = [openBill(old), openBill(subscription, { subscription: undefined }), openBill({ customer: "cus_other", id: old.id })];
    expect(await finish((await enter()).path)).toBe(CARD_PAID);
    expect(payments().map((c) => c.path)).toEqual([`/v1/invoices/${bill.id}/pay`]);
    // The first is for one that has ended, so nobody may pay it any more.
    expect(others.map((b) => b.status)).toEqual(["void", "open", "open"]);
  });

  it("pays all that the page showed, the newest first, and stops if one is refused", async () => {
    const { subscription, bill: older } = await failedMember(), newer = openBill(subscription);
    const { path } = await enter();
    stripe.cardProblem = { code: "card_declined" };
    expect(await finish(path)).toBe(CARD_DECLINED);
    expect(payments().map((c) => c.path)).toEqual([`/v1/invoices/${newer.id}/pay`]);
    stripe.cardProblem = null;
    expect(await finish(path)).toBe(CARD_PAID);
    expect([older.status, newer.status]).toEqual(["paid", "paid"]);
  });

  it.each([
    ["is refused", { code: "card_declined" }], ["needs the bank's approval", { code: "invoice_payment_intent_requires_action" }],
    ["fails", { code: "api_error", status: 500 }],
  ])("says that one was paid if the next %s, and leads to that one", async (_, problem) => {
    const { subscription, bill: older } = await failedMember();
    openBill(subscription, { amount_due: 1200 });
    const { path } = await enter();
    const second = stripe.holdNextAnswer(`POST /v1/invoices/${stripe.invoices[1].id}/pay`);
    const finishing = finish(path);
    await second.answered;
    stripe.cardProblem = problem;
    second.arrive();
    const back = await finishing;
    expect(back).toBe(CARD_PARTLY);
    const page = await visit(back);
    // Paying the latest one makes Stripe call the subscription active, but the other is still owed.
    expect(subscription.status).toBe("active");
    expect(page.main).toContain(`<p class="problem" role="alert">${PARTLY}</p>`);
    expect(page.text).toContain(owes("A$59"));
    expect(page.main).toContain(`href="${older.hosted_invoice_url}">Approve or pay this bill</a>`);
  });
});

describe("what the page showed is all that is paid", () => {
  const CHANGE = "Card changed";

  it("puts the bills it showed with the session, and nothing else about them", async () => {
    const { subscription, bill } = await failedMember(), other = openBill(subscription, { amount_due: 1200 });
    const form = await shown();
    expect(form).toEqual({ owed: `${bill.id}.5900,${other.id}.1200` });
    const { metadata } = await start(form);
    expect(metadata).toEqual({ [bill.id]: "5900", [other.id]: "1200" });
  });

  it("charges nothing for a bill that failed while they entered their card", async () => {
    const subscription = await member(), page = await visit("/account");
    expect(page.hidden(FORM)).toEqual({ owed: "" });
    expect(payButton(page.html)).toBe("Add and use this card");
    const { card, path } = await enter();
    subscription.status = "past_due";
    const bill = openBill(subscription);
    const back = await finish(path);
    expect(back).toBe(CARD_CHANGED);
    expect(payments()).toEqual([]);
    expect(bill.status).toBe("open");
    expect(cardsInUse(subscription)).toEqual([card.id, card.id]);
    const after = await visit(back);
    expect(after.text).toContain(OWING);
    expect(after.text).toContain(FAILED);
  });

  it("pays the bill it showed, not one that came since, and says there is more", async () => {
    const subscription = await member({ status: "past_due" }), first = openBill(subscription, { amount_due: 1200 });
    const { path } = await enter();
    const second = openBill(subscription, { amount_due: 1200 });
    const back = await finish(path);
    expect(back).toBe(CARD_PARTLY);
    expect([first.status, second.status]).toEqual(["paid", "open"]);
    const page = await visit(back);
    expect(page.text).toContain(PARTLY);
    expect(page.text).toContain(failedFor("A$12"));
  });

  it.each([[5901, "open", CARD_CHANGED], [5900, "paid", CARD_PAID], [100, "paid", CARD_PAID]])(
    "pays a bill of 5900 only if it's no more by then (%s)", async (amount_due, status, expected) => {
      const { bill } = await failedMember(), { path } = await enter();
      bill.amount_due = amount_due;
      expect(await finish(path)).toBe(expected);
      expect(bill.status).toBe(status);
    });

  it("charges nothing for a later bill when an old link is opened", async () => {
    const { subscription } = await failedMember(), { path } = await enter();
    await finish(path);
    subscription.status = "past_due";
    const later = openBill(subscription);
    stripe.calls.length = 0;
    await finish(path);
    expect(payments()).toEqual([]);
    expect(later.status).toBe("open");
  });

  it.each<[string, (subscription: Record<string, any>, bill: Record<string, any>) => void]>([
    ["another bill has come", (s) => void openBill(s, { amount_due: 1200 })],
    ["the bill is for more", (_, b) => void (b.amount_due = 6000)],
    ["the bill is for less", (_, b) => void (b.amount_due = 100)],
  ])("opens no card page if %s since, and shows what is owed now", async (_, change) => {
    const { subscription, bill } = await failedMember(), form = await shown();
    change(subscription, bill);
    expect(await (await askFromPage(form)).json()).toEqual({ redirect: CARD_AMOUNT_CHANGED });
    const back = (await ask({}, form)).headers.get("location")!;
    expect(back).toBe(CARD_AMOUNT_CHANGED);
    expect(stripe.sessions).toEqual([]);
    expect((await visit(back)).main).toContain(`<p class="problem" role="alert">${AMOUNT_CHANGED}</p>`);
    expect((await ask({}, await shown())).headers.get("location")).toMatch(/^https:\/\/checkout\.stripe\.com\//);
  });

  // Which of these happened isn't known when the page is shown, so it doesn't say that it was paid.
  it.each(["paid", "void", "uncollectible"])("says that nothing is owed any more if the bill is %s since", async (status) => {
    const { subscription, bill } = await failedMember(), form = await shown();
    Object.assign(bill, { status });
    subscription.status = "active";
    const back = (await ask({}, form)).headers.get("location")!;
    expect(back).toBe(CARD_AMOUNT_CHANGED);
    expect(stripe.sessions).toEqual([]);
    const page = await visit(back);
    expect(page.main).toContain(`<p class="notice" role="status">${NOTHING_OWED}</p>`);
    expect(page.part("membership")).toBe(CARRIES_ON);
    expect(page.text).not.toMatch(/has changed|below|goes through/);
  });

  it("doesn't point to an amount that the page can't show", async () => {
    await failedMember();
    stripe.fail("GET /v1/invoices", 500);
    const page = await visit(CARD_AMOUNT_CHANGED);
    expect(page.main).toContain(`<p class="problem" role="alert">${NOT_CHANGED}</p>`);
    expect(page.text).not.toMatch(/has changed|below/);
  });

  it("doesn't say that nothing is owed while a new bill is about to be charged", async () => {
    stripe.addDraft(await member(), 5900);
    expect((await visit(CARD_AMOUNT_CHANGED)).text).toContain(NOT_CHANGED);
  });

  it.each<Record<string, string>>([{}, { owed: "" }, { owed: "nonsense" }])("opens none for a form that doesn't say what is owed (%o)", async (form) => {
    await failedMember();
    expect((await ask({}, form)).headers.get("location")).toBe(CARD_AMOUNT_CHANGED);
  });

  it("promises no charge if the bills can't be read, and makes none", async () => {
    const { subscription, bill } = await failedMember();
    stripe.fail("GET /v1/invoices", 500, 2);
    const page = await visit("/account");
    expect(page.text).toContain(FAILED_UNREAD);
    expect(popupOf(page.html)).toContain("<p>This only changes your card. It doesn't take a payment.</p>");
    expect([payButton(page.html), orLine(page.html)]).toEqual(["Add and use this card", "or"]);
    expect(page.hidden(FORM)).toEqual({ owed: "unknown" });
    const session = await start(page.hidden(FORM));
    expect(session.metadata).toEqual({});
    const card = stripe.enterCard(session);
    expect(await finish(finishPath(session))).toBe(CARD_CHANGED);
    expect(payments()).toEqual([]);
    expect(bill.status).toBe("open");
    expect(cardsInUse(subscription)).toEqual([card.id, card.id]);
  });

  it("says only that the card changed if what is owed can't be read afterwards", async () => {
    await member();
    const back = await finish((await enter()).path);
    stripe.fail("GET /v1/invoices", 500);
    expect((await visit(back)).text).toContain(`${CHANGE}.`);
  });
});

describe("the finish page loaded again", () => {
  it("charges nothing more", async () => {
    const { bill } = await failedMember(), { path } = await enter();
    await finish(path);
    expect(await finish(path)).toBe(CARD_CHANGED);
    expect(payments().map((c) => c.path)).toEqual([`/v1/invoices/${bill.id}/pay`]);
  });

  it("charges once in two tabs at once, and both say it's paid", async () => {
    const { bill } = await failedMember(), { path } = await enter();
    // The first has seen the open bill, and waits while the second does all of it.
    const listed = stripe.holdNextAnswer("GET /v1/invoices");
    const first = finish(path);
    await listed.answered;
    const second = await finish(path);
    listed.arrive();
    expect([await first, second]).toEqual([CARD_PAID, CARD_PAID]);
    expect(payments()).toHaveLength(2);
    expect(bill.amount_paid).toBe(5900);
    expect(stripe.invoices).toHaveLength(1);
  });

  it("never brings back an old card", async () => {
    const { subscription } = await failedMember(), old = await enter();
    await finish(old.path);
    vi.setSystemTime(NOW + 60_000);
    const { card, path } = await enter();
    await finish(path);
    const bill = openBill(subscription);
    subscription.status = "past_due";
    stripe.calls.length = 0;
    const back = await finish(old.path);
    expect(back).toBe(CARD_REPLACED);
    expect(writes()).toEqual([]);
    expect(cardsInUse(subscription)).toEqual([card.id, card.id]);
    expect(bill.status).toBe("open");
    expect((await visit(back)).main).toContain(`<p class="notice" role="status">${REPLACED}</p>`);
  });

  it("nor after buying Premium again", async () => {
    const first = await member(), { path } = await enter();
    Object.assign(first, { status: "canceled", ended_at: NOW / 1000 });
    stripe.sessions.push({ id: "cs_test_again", mode: "subscription", status: "complete", customer: customer().id, created: NOW / 1000 + 60 });
    const second = stripe.addSubscription({ customer: customer().id, default_payment_method: "pm_new" });
    expect(await finish(path)).toBe(CARD_REPLACED);
    expect(writes()).toEqual([]);
    expect(second.default_payment_method).toBe("pm_new");
  });

  it("stops an earlier card page from being used once another is opened", async () => {
    await member();
    const first = await start();
    // Someone subscribing isn't affected.
    stripe.sessions.push({ id: "cs_test_buy", mode: "subscription", status: "open", customer: customer().id, created: NOW / 1000 - 60 });
    stripe.sessions.push({ id: "cs_test_other", mode: "setup", status: "open", customer: "cus_other", created: NOW / 1000 - 60 });
    vi.setSystemTime(NOW + 60_000);
    const second = await start();
    expect(first.status).toBe("expired");
    expect(stripe.sessions.filter((s) => s.status === "open").map((s) => s.id)).toEqual(["cs_test_buy", "cs_test_other", second.id]);
  });

  it("leaves one page that works from two clicks at once", async () => {
    await member();
    const form = await shown(), made = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    const first = askFromPage(form);
    await made.answered;
    await askFromPage(form);
    made.arrive();
    await first;
    expect(stripe.sessions.map((s) => s.status)).toEqual(["expired", "open"]);
  });

  it.each([`GET ${SESSIONS}`, /\/expire$/])("still opens the new page if the earlier one can't be closed (%s)", async (route) => {
    await member();
    await start();
    vi.setSystemTime(NOW + 60_000);
    stripe.fail(route, 500);
    await start();
    expect(stripe.sessions.map((s) => s.status)).toEqual(["open", "open"]);
    expectLogged("StripeAPIError 500");
  });

  it("still works if a newer page was opened but no card was entered", async () => {
    const subscription = await member(), { card, path } = await enter();
    vi.setSystemTime(NOW + 60_000);
    await start();
    expect(await finish(path)).toBe(CARD_CHANGED);
    expect(cardsInUse(subscription)).toEqual([card.id, card.id]);
  });
});

describe("when Stripe's answer isn't clear", () => {
  const routes: [string, (id: { subscription: string; bill: string }) => string][] = [
    ["the subscription's card", ({ subscription }) => `POST ${LIST}/${subscription}`],
    ["the customer's card", () => `POST /v1/customers/${customer().id}`],
    ["the payment", ({ bill }) => `POST /v1/invoices/${bill}/pay`],
  ];

  it.each(routes)("reads again, and says it's paid if it was, when the answer is lost: %s", async (_, route) => {
    const { subscription, bill } = await failedMember(), { card, path } = await enter();
    stripe.loseAnswer(route({ subscription: subscription.id, bill: bill.id }));
    expect(await finish(path)).toBe(CARD_PAID);
    expect(cardsInUse(subscription)).toEqual([card.id, card.id]);
    expect(bill.amount_paid).toBe(5900);
  });

  it.each([409, 429, 500])("says it couldn't check if the subscription's card wasn't changed (%s), and charges nothing", async (status) => {
    const { subscription, bill } = await failedMember(), { path } = await enter();
    stripe.fail(`POST ${LIST}/${subscription.id}`, status);
    const back = await finish(path);
    expect(back).toBe(CARD_UNKNOWN);
    expect(cardsInUse(subscription)).toEqual(["pm_old", "pm_old"]);
    expect(bill.status).toBe("open");
    const page = await visit(back);
    expect(page.text).toContain(UNKNOWN);
    expect(page.text).toContain("Visa ending in 4242 Expires 12/30");
    expect(page.text).not.toMatch(/card changed|nothing/i);
    expectLogged(subscription.id, String(status));
  });

  it("still pays if only the customer's card couldn't be changed, and logs it", async () => {
    const { subscription, bill } = await failedMember(), { card, path } = await enter();
    stripe.fail(`POST /v1/customers/${subscription.customer}`, 500);
    expect(await finish(path)).toBe(CARD_PAID);
    expect(cardsInUse(subscription)).toEqual([card.id, "pm_old"]);
    expect(bill.status).toBe("paid");
    expectLogged(subscription.customer, "StripeAPIError 500");
  });

  it.each([400, 409, 429, 500])("says it couldn't check if the bill still looks unpaid after a %s", async (status) => {
    const { subscription, bill } = await failedMember(), { card, path } = await enter();
    stripe.fail(`POST /v1/invoices/${bill.id}/pay`, status);
    const back = await finish(path);
    expect(back).toBe(CARD_UNKNOWN);
    expect(cardsInUse(subscription)).toEqual([card.id, card.id]);
    const page = await visit(back);
    expect(page.text).toContain(UNKNOWN);
    expect(page.text).not.toMatch(/nothing|wasn't changed|won't be charged/i);
    expectLogged(bill.id, String(status));
  });

  it("goes by Stripe's refusal if the bill can't be read again", async () => {
    const { bill } = await failedMember(), { path } = await enter();
    stripe.fail(`GET /v1/invoices/${bill.id}`, 500);
    stripe.cardProblem = { code: "card_declined" };
    expect(await finish(path)).toBe(CARD_DECLINED);
    stripe.cardProblem = { code: "invoice_payment_intent_requires_action" };
    expect(await finish(path)).toBe(bill.hosted_invoice_url);
    stripe.fail(`POST /v1/invoices/${bill.id}/pay`, 500);
    expect(await finish(path)).toBe(CARD_UNKNOWN);
  });

  it("asks for nothing more if the bill was cancelled meanwhile", async () => {
    const { bill } = await failedMember(), { path } = await enter();
    const listed = stripe.holdNextAnswer("GET /v1/invoices");
    const finishing = finish(path);
    await listed.answered;
    bill.status = "void";
    listed.arrive();
    expect(await finishing).toBe(CARD_CHANGED);
  });

  it.each<[string, () => Partial<Env> | undefined]>([
    ["the session", () => void stripe.fail(new RegExp(`^${SESSIONS}/`), 500)],
    ["the list of sessions", () => void stripe.fail(SESSIONS, 500)],
    ["the subscriptions", () => void stripe.fail(LIST, 500)],
    ["the database", () => brokenDb("FROM billing")],
  ])("changes nothing and says it couldn't check if %s can't be read", async (_, breakIt) => {
    const { subscription, bill } = await failedMember(), { session, path } = await enter();
    expect(await finish(path, breakIt())).toBe(CARD_UNKNOWN);
    expect(writes()).toEqual([]);
    expect(cardsInUse(subscription)).toEqual(["pm_old", "pm_old"]);
    expect(bill.status).toBe("open");
    expectLogged(session.id);
  });

  it("charges nothing if it can't tell what is owed", async () => {
    const { subscription, bill } = await failedMember(), { path } = await enter();
    stripe.fail("GET /v1/invoices", 500);
    expect(await finish(path)).toBe(CARD_UNKNOWN);
    expect(payments()).toEqual([]);
    expect(bill.status).toBe("open");
    expect(subscription.status).toBe("past_due");
  });

  it("still says it's paid if only saving that fails", async () => {
    await failedMember();
    const { path } = await enter();
    const listed = stripe.holdNextAnswer("GET /v1/invoices");
    const finishing = finish(path);
    await listed.answered;
    stripe.fail(LIST, 500);
    listed.arrive();
    const back = await finishing;
    expect(back).toBe(CARD_PAID);
    // The row may be from before, so it isn't shown beside that.
    const page = await visit(back);
    expect(page.text).toContain(PAID);
    expect(page.text).not.toContain("couldn't take");
    expect(page.text).toContain("We can't show your membership right now");
  });
});

describe("a membership that has ended", () => {
  const end = (subscription: Record<string, any>) => void Object.assign(subscription, { status: "canceled", ended_at: NOW / 1000 });

  it("is never charged, and has no card changed", async () => {
    const { subscription, bill } = await failedMember(), { path } = await enter();
    end(subscription);
    expect(await finish(path)).toBe("/account");
    // The bill can't be paid any more either.
    expect(writes().map((c) => c.path)).toEqual([`/v1/invoices/${bill.id}/void`]);
    expect((await visit("/account")).text).toContain("Premium ended on 29 December");
  });

  it.each<[string, (id: string) => string]>([
    ["before the card is changed", () => `GET ${LIST}`],
    ["once the subscription's card is changed", (id) => `POST ${LIST}/${id}`],
    ["once the customer's card is changed", () => `POST /v1/customers/${customer().id}`],
  ])("isn't charged if it ends %s", async (_, route) => {
    const { subscription, bill } = await failedMember(), { path } = await enter();
    const asked = stripe.holdNextAnswer(route(subscription.id));
    const finishing = finish(path);
    await asked.answered;
    end(subscription);
    asked.arrive();
    expect(await finishing).toBe("/account");
    expect(payments()).toEqual([]);
    expect(bill.status).toBe("void");
    // Known at once, without waiting for the webhook.
    expect((await row()).status).toBe("canceled");
  });
});

describe("with a change of plan waiting", () => {
  it("leaves it as it is, and uses the new card then", async () => {
    const subscription = await member(), schedule: Record<string, any> = switching(stripe, subscription, "monthly", NEXT_YEAR);
    const { phases, ...before } = structuredClone(schedule);
    const { card, path } = await enter();
    const page = await visit(await finish(path));
    expect(schedule).toEqual({ ...before, phases, default_settings: { default_payment_method: card.id } });
    expect(subscription.schedule).toBe(schedule.id);
    expect(changes().join()).not.toContain("schedule");
    expect(page.text).toContain("Yearly plan You'll move to the monthly plan on 5 January 2028. Your next payment is A$12 that day.");
    expect(page.text).toContain(CHANGED);
  });
});

describe("the Account page", () => {
  const policy = async (o: Partial<Env> = {}) => {
    const response = await get("/account", { cookie, env: o });
    return [response.headers.get("content-security-policy"), response.headers.get("cross-origin-opener-policy")];
  };

  it.each<[string, Record<string, unknown>]>([
    ["trialing", { periodEnd: IN_A_WEEK }], ["active", {}], ["active", { cancel_at_period_end: true }], ["past_due", {}], ["unpaid", {}], ["paused", {}],
  ])("offers it once, in a pop-up (%s, %o)", async (status, o) => {
    await member({ status, ...o });
    const { main, html } = await visit("/account");
    expect(main.split("Add a new card</button>")).toHaveLength(2);
    expect(main).toContain(button({ quiet: !["past_due", "unpaid"].includes(status) }));
    expect(html).toContain('<script src="/pay.js" defer=""></script>');
    const [security, opener] = await policy();
    expect(security).toContain("script-src 'self' https://js.stripe.com");
    expect(opener).toBe("same-origin-allow-popups");
  });

  it("has a pop-up that is about a card, not buying", async () => {
    await member();
    const { html } = await visit("/account");
    const popup = popupOf(html);
    expect(popup).toMatch(/^<\/footer><div class="pay" data-pay-popup="true" data-key="pk_test_fake" data-pay-country="AU" hidden=""/);
    expect(popup).toContain('<h2 id="pay-title">Add a new card</h2>');
    expect(payButton(html)).toBe("Add and use this card");
    expect([orLine(html), busy(html)]).toEqual(["or", "Saving…"]);
    // The title and the button say it all.
    expect(popup.split('<p class="unseen"')[0]).not.toContain("<p");
    expect(popup).not.toMatch(/owe|charge/);
    // Nothing is being bought.
    expect(popup).not.toMatch(/terms|refund/);
    expect(popup).toMatch(/data-pay-problem="true" hidden="">Something went wrong while saving your card/);
    expect(popup).not.toMatch(/trial|Subscribe|data-pay-plan|with your payment/);
    expect(html).not.toMatch(/ style="|sk_test|whsec/);
  });

  it.each(["active", "trialing", "past_due", "unpaid"])("says beforehand what will be paid, on the page and on Llama's button (%s)", async (status) => {
    const subscription = await member({ status }), bill = openBill(subscription);
    const { main, html, text } = await visit("/account");
    // On the page too, for people without JavaScript.
    const failed = status === "past_due" || status === "unpaid";
    const says = (what: string, amount: string, pay: string) => (!failed ? owes(amount) : `You owe ${amount} for ${what}`
      + `${status === "unpaid" ? `, so Premium is off. Add a new card to pay ${pay} and get Premium back.` : `. Add a new card to pay ${pay} and keep Premium.`}`);
    expect(text).toContain(says("your yearly plan", "A$59", "it"));
    expect(payButton(html)).toBe("Add this card and pay A$59");
    // Link pays it too.
    expect([orLine(html), busy(html)]).toEqual(["or pay A$59 another way", "Paying…"]);
    expect(popupOf(html)).not.toMatch(/owe/);
    expect(main).toContain(button({ owed: `${bill.id}.5900`, quiet: status !== "past_due" && status !== "unpaid" }));
    openBill(subscription, { amount_due: 1250 });
    const page = await visit("/account");
    expect(page.text).toContain(says("2 payments", "A$71.50", "them"));
    // The words above, not only the pop-up, which some people never see.
    expect(page.text.split("A$71.50")).toHaveLength(2);
    // The same as the bills that the form sends, which are all that may be charged.
    const sent = page.hidden(FORM).owed.split(",").reduce((sum, each) => sum + Number(each.split(".")[1]), 0);
    expect([payButton(page.html), orLine(page.html), sent]).toEqual(["Add this card and pay A$71.50", "or pay A$71.50 another way", 7150]);
  });

  it.each(["active", "past_due"])("leads to every bill that is due, to approve or pay it (%s)", async (status) => {
    const subscription = await member({ status }), bill = openBill(subscription);
    expect((await visit("/account")).main)
      .toContain(`<a href="${bill.hosted_invoice_url}">Approve or pay this bill</a>`);
    const newer = openBill(subscription, { amount_due: 1250, created: IN_A_WEEK });
    const { main } = await visit("/account");
    expect(main).toContain(`href="${newer.hosted_invoice_url}">Approve or pay the A$12.50 bill from 5 January</a>`);
    expect(main).toContain(`href="${bill.hosted_invoice_url}">Approve or pay the A$59 bill from 29 December</a>`);
    for (const url of [null, "https://evil.test/i/1", "javascript:alert(1)"]) {
      newer.hosted_invoice_url = url;
      const links = (await visit("/account")).main.match(/href="[^"]*">Approve or pay/g);
      expect(links).toEqual([`href="${bill.hosted_invoice_url}">Approve or pay`]);
    }
  });

  describe("after paying the bill on Stripe's page, before the webhook", () => {
    /** The row still says that the payment failed. */
    async function paidThere() {
      const { subscription, bill } = await failedMember();
      Object.assign(bill, { status: "paid", amount_paid: 5900, status_transitions: { paid_at: NOW / 1000 } });
      subscription.status = "active";
      stripe.calls.length = 0;
      expect((await row()).status).toBe("past_due");
    }
    const syncs = () => stripe.calls.filter((c) => c.path === LIST);

    it("shows an active membership beside the receipt, and saves it", async () => {
      await paidThere();
      const { text, part } = await visit("/account");
      expect(part("membership")).toBe(CARRIES_ON);
      expect(text).toContain("29 December 2026 Yearly plan A$59 Download");
      expect(text).not.toContain("couldn't take");
      expect((await row()).status).toBe("active");
    });

    it("shows the page as it was saved if Stripe can't be reached", async () => {
      await paidThere();
      stripe.fail(/^\/v1\//, 500);
      const { text, main } = await visit("/account");
      expect(text).toContain(FAILED_UNREAD);
      expect(main).toContain("Add a new card</button>");
      expectLogged("StripeAPIError 500");
    });

    it.each(["active", "trialing", "canceled"])("asks nothing extra for anyone else (%s)", async (status) => {
      await member({ status });
      stripe.calls.length = 0;
      await visit("/account");
      expect(syncs()).toEqual([]);
    });
  });

  it("has no bill to lead to otherwise", async () => {
    const subscription = await member();
    stripe.addDraft(subscription, 5900);
    expect((await visit("/account")).text).not.toMatch(/Approve or pay|you owe/i);
    subscription.status = "past_due";
    openBill({ ...subscription, id: undefined });
    const failed = await visit("/account?updated=1");
    expect(failed.part("membership")).toContain("We couldn't take your payment");
    expect(failed.text).not.toMatch(/Approve or pay|you owe/i);
  });

  it("still offers it if there's no card on file, or it can't be shown", async () => {
    const subscription = await member();
    subscription.default_payment_method = customer().invoice_settings.default_payment_method = null;
    expect((await visit("/account")).main).toContain(button());
    stripe.fail(new RegExp(`^${LIST}/.`), 500);
    expect((await visit("/account")).main).toContain(button({ owed: "unknown" }));
  });

  it("doesn't offer it without a live membership, and stays as strict as other pages", async () => {
    const usual = (await get("/trips", { cookie })).headers.get("content-security-policy");
    for (const arrange of [() => {}, () => member({ status: "canceled" })]) {
      await arrange();
      const { html } = await visit("/account");
      expect(html).not.toMatch(/Add a new card|pay\.js|data-pay|pk_test|js\.stripe\.com/);
      expect(await policy()).toEqual([usual, "same-origin"]);
    }
  });

  it.each([undefined, "", "sk_test_oops", "pk_live_x", "nonsense"])("uses Stripe's own page with %j as the publishable key", async (key) => {
    const settings = { STRIPE_PUBLISHABLE_KEY: key };
    await member();
    const { main, html } = await visit("/account", settings);
    expect(main).toContain(button({ popup: false }));
    expect(html).not.toMatch(/data-pay|pay\.js|js\.stripe\.com|data-key/);
    if (key) expect(html + logs.text()).not.toContain(key);
    expect((await policy(settings))[1]).toBe("same-origin");
    expect(logs.text()).toContain("STRIPE_PUBLISHABLE_KEY");
    expect((await ask({ env: settings })).headers.get("location")).toBe(stripe.sessions[0].url);
  });

  it("goes by what is owed now, whatever an old address says", async () => {
    const subscription = await member();
    const says = async (back: string) => (await visit(back)).main.match(/role="(?:status|alert)">([^<]*)/)?.[1];
    for (const back of [CARD_PAID, CARD_PARTLY]) expect(await says(back)).toBe(PAID);
    expect(await says(CARD_DECLINED)).toBeUndefined();
    expect(await says(CARD_CHANGED)).toBe(CHANGED);
    // The state alone doesn't tell: this one is active, and still owes.
    openBill(subscription);
    for (const back of [CARD_PAID, CARD_PARTLY]) expect(await says(back)).toBe(PARTLY);
    expect(await says(CARD_DECLINED)).toContain(DECLINED);
    expect(await says(CARD_CHANGED)).toBe(OWING);
    Object.assign(subscription, { status: "canceled" });
    for (const how of ["changed", "paid", "partly-paid", "declined", "unknown", "not-opened", "replaced", "amount-changed"]) {
      expect(await says(`/account?change=card-${how}`)).toBeUndefined();
    }
  });

  it.each([true, false])("never says a payment went through beside one that failed (bills can be read: %s)", async (readable) => {
    const { subscription, bill } = await failedMember(), back = await finish((await enter()).path);
    expect([back, bill.status]).toEqual([CARD_PAID, "paid"]);
    // Stripe still calls it failed, or does again.
    subscription.status = "past_due";
    if (!readable) stripe.fail("GET /v1/invoices", 500);
    const page = await visit(back);
    expect(page.text).toContain(readable ? FAILED_NO_BILL : FAILED_UNREAD);
    expect(page.main).toContain(`<p class="notice" role="status">${CHANGED}</p>`);
    expect(page.text).not.toContain("payment made");
    if (readable) expect((await visit(CARD_PARTLY)).text).not.toContain("payment made");
  });

  it("shows neither the row nor the button if it couldn't check and still can't", async () => {
    await member();
    stripe.fail(LIST, 500);
    const { main, text } = await visit(CARD_UNKNOWN);
    expect(text).toContain(UNKNOWN);
    expect(text).toContain("We can't show your membership right now");
    expect(main).not.toContain("Add a new card");
  });
});

describe("who can use it", () => {
  it("sends signed-out people to sign in, then back", async () => {
    const leads = async (response: Promise<Response>) => (await response).headers.get("location");
    expect(await leads(ask({ cookie: undefined }))).toBe("/login?next=%2Faccount");
    expect(await (await ask({ cookie: undefined, headers: { accept: "application/json" } })).json()).toEqual({ redirect: "/login?next=%2Faccount" });
    const path = "/account/card/done?session_id=cs_test_1";
    expect(await leads(get(path))).toBe(`/login?next=${encodeURIComponent(path)}`);
    expect(stripe.calls).toEqual([]);
  });

  it("isn't there while Premium is off, and refuses a form from another site", async () => {
    const off = { cookie, env: { STRIPE_SECRET_KEY: "" } };
    expect((await ask(off)).status).toBe(404);
    expect((await get("/account/card/done?session_id=cs_test_1", off)).status).toBe(404);
    expect((await ask({ headers: { origin: "https://evil.test" } })).status).toBe(403);
    expect(stripe.calls).toEqual([]);
  });
});

describe("the fake Stripe", () => {
  it("answers as the real one did in the sandbox", async () => {
    const real = stripeFor(env, 0), { subscription, bill } = await failedMember();
    const { card } = await enter();
    const pay = () => real.invoices.pay(bill.id, { payment_method: card.id });
    stripe.cardProblem = { code: "card_declined" };
    await expect(pay()).rejects.toMatchObject({ statusCode: 402, code: "card_declined" });
    stripe.cardProblem = null;
    expect(await pay()).toMatchObject({ status: "paid" });
    expect(subscription.status).toBe("active");
    const again = await pay().catch((error) => error);
    expect([again.statusCode, again.code]).toEqual([400, undefined]);
    const { customer: id } = subscription;
    await expect(real.checkout.sessions.create({ mode: "setup", customer: id, payment_method_collection: "always" }))
      .rejects.toMatchObject({ statusCode: 400 });
    stripe.paymentMethods.push({ id: "pm_theirs", customer: "cus_other" });
    await expect(real.subscriptions.update(subscription.id, { default_payment_method: "pm_theirs" })).rejects.toMatchObject({ statusCode: 400 });
  });

  it("never pays the bill of a subscription that has ended back into life", async () => {
    const { subscription, bill } = await failedMember(), { card } = await enter();
    subscription.status = "canceled";
    await stripeFor(env, 0).invoices.pay(bill.id, { payment_method: card.id });
    expect(subscription.status).toBe("canceled");
  });
});
