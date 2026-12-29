import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "../src/auth";
import { ensureCustomer, getBilling } from "../src/billing";
import { startCardChange } from "../src/card";
import type { CountryCode, Env } from "../src/config";
import { stripeFor } from "../src/stripe";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import {
  brokenDb, catchLogs, get, IN_A_WEEK, NEXT_YEAR, NOW, ORIGIN, post, readPage, resetDb, signIn, stopClock, subscribe, switching,
} from "./helpers";

const SESSIONS = "/v1/checkout/sessions", LIST = "/v1/subscriptions";
const BUTTON = '<form method="post" action="/account/card" data-pay="true"><button class="button">Change card</button></form>';
const BUTTON_ALONE = '<form method="post" action="/account/card"><button class="button">Change card</button></form>';
const CHANGED = "Your card has been changed.";
const PAID = "Your card has been changed, and your payment went through.";
const DECLINED = "Your new card is saved, but it couldn't be charged, so your payment is still due.";
const UNKNOWN = "We couldn't check whether that went through.";
const NOT_OPENED = "We couldn't open the card form. Try again in a minute.";
const FAILED = "We couldn't take your payment. Change your card to keep Premium.";
const [CARD_CHANGED, CARD_PAID, CARD_DECLINED, CARD_UNKNOWN, CARD_NOT_OPENED] =
  ["changed", "paid", "declined", "unknown", "not-opened"].map((how) => `/account?change=card-${how}`);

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
  stripe.paymentMethods.push({ id: "pm_old", type: "card", customer: subscription.customer, card: { brand: "visa", last4: "4242" } });
  subscription.default_payment_method = customer().invoice_settings.default_payment_method = "pm_old";
  return subscription;
}

const openBill = (subscription: Record<string, any>, o: Record<string, unknown> = {}) => stripe.addInvoice({
  customer: subscription.customer, subscription: subscription.id, status: "open", amount_due: 5900, status_transitions: { paid_at: null }, ...o,
});

/** A member whose last payment failed. */
async function failedMember(o: Record<string, unknown> = {}) {
  const subscription = await member({ status: "past_due", ...o });
  return { subscription, bill: openBill(subscription) };
}

const ask = (o: Parameters<typeof post>[2] = {}) => post("/account/card", {}, { cookie, ...o });
const askFromPage = (o: Partial<Env> = {}) => ask({ env: o, headers: { accept: "application/json" } });

/** Presses the button, and gives the session it made. */
async function start(): Promise<Record<string, any>> {
  expect((await askFromPage()).status).toBe(200);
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
const writes = () => stripe.calls.filter((c) => c.method !== "GET");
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
      "allowed_payment_method_types[0]": "card", "allowed_payment_method_types[1]": "link",
      ...(inPage ? { ui_mode: "form", return_url: done } : { ui_mode: "hosted_page", success_url: done, cancel_url: `${ORIGIN}/account` }),
    });
    expect(logs.text()).toBe("");
  });

  it.each(["trialing", "active", "past_due", "unpaid", "paused"])("works while %s", async (status) => {
    await member({ status });
    expect(await startCardChange(env, user, { origin: ORIGIN, inPage: true })).toHaveProperty("clientSecret");
  });

  it("makes no session without a live membership", async () => {
    expect((await ask()).headers.get("location")).toBe(CARD_NOT_OPENED);
    // The row hasn't heard yet that it ended.
    const subscription = await member();
    Object.assign(subscription, { status: "canceled", ended_at: NOW / 1000 });
    const back = (await ask()).headers.get("location")!;
    expect(stripe.sessions).toEqual([]);
    const page = await visit(back);
    expect(page.text).toContain("Premium ended 29 December.");
    expect(page.main).not.toMatch(/role="(status|alert)"|Change card/);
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
    expect(page.text).toContain("Mastercard ending 4444");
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
    expect(page.text).toContain("You're on the yearly plan, A$59 a year.");
    expect(page.text).toContain("Download receipt for 29 December 2026 A$59");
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
      expect(page.text).toContain("Mastercard ending 4444");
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
    expect(others.map((b) => b.status)).toEqual(["open", "open", "open"]);
  });

  it("pays all that the subscription owes, the newest first, and stops if one is refused", async () => {
    const { subscription, bill: older } = await failedMember(), newer = openBill(subscription);
    const { path } = await enter();
    stripe.cardProblem = { code: "card_declined" };
    expect(await finish(path)).toBe(CARD_DECLINED);
    expect(payments().map((c) => c.path)).toEqual([`/v1/invoices/${newer.id}/pay`]);
    stripe.cardProblem = null;
    expect(await finish(path)).toBe(CARD_PAID);
    expect([older.status, newer.status]).toEqual(["paid", "paid"]);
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
    expect(await finish(old.path)).toBe("/account");
    expect(writes()).toEqual([]);
    expect(cardsInUse(subscription)).toEqual([card.id, card.id]);
    expect(bill.status).toBe("open");
  });

  it("nor after buying Premium again", async () => {
    const first = await member(), { path } = await enter();
    Object.assign(first, { status: "canceled", ended_at: NOW / 1000 });
    stripe.sessions.push({ id: "cs_test_again", mode: "subscription", status: "complete", customer: customer().id, created: NOW / 1000 + 60 });
    const second = stripe.addSubscription({ customer: customer().id, default_payment_method: "pm_new" });
    expect(await finish(path)).toBe("/account");
    expect(writes()).toEqual([]);
    expect(second.default_payment_method).toBe("pm_new");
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
    expect(page.text).toContain("Visa ending 4242");
    expect(page.text).not.toMatch(/has been changed|nothing/i);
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
    expect(page.text).not.toMatch(/nothing|wasn't charged/i);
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
    expect(page.text).not.toContain(FAILED);
    expect(page.text).toContain("We can't show your membership right now.");
  });
});

describe("a membership that has ended", () => {
  const end = (subscription: Record<string, any>) => void Object.assign(subscription, { status: "canceled", ended_at: NOW / 1000 });

  it("is never charged, and has no card changed", async () => {
    const { subscription, bill } = await failedMember(), { path } = await enter();
    end(subscription);
    expect(await finish(path)).toBe("/account");
    expect(writes()).toEqual([]);
    expect(bill.status).toBe("open");
    expect((await visit("/account")).text).toContain("Premium ended 29 December.");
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
    expect(bill.status).toBe("open");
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
    expect(page.text).toContain("Yearly until 5 January 2028, then A$12 a month.");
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
    expect(main.split("Change card</button>")).toHaveLength(2);
    expect(main).toContain(BUTTON);
    expect(html).toContain('<script src="/pay.js" defer=""></script>');
    const [security, opener] = await policy();
    expect(security).toContain("script-src 'self' https://js.stripe.com");
    expect(opener).toBe("same-origin-allow-popups");
  });

  it("has a pop-up that is about a card, not buying", async () => {
    await member();
    const { html } = await visit("/account");
    const popup = html.slice(html.indexOf("</footer>")).split("</body>")[0];
    expect(popup).toMatch(/^<\/footer><div class="pay" data-pay-popup="true" data-key="pk_test_fake" hidden="">/);
    expect(popup).toContain('<h2 id="pay-title">Change card</h2>');
    expect(popup).toContain("You aren't charged for changing your card.");
    expect(popup).toContain("Loading the card form…");
    expect(popup).toMatch(/data-pay-problem="true" hidden="">Something went wrong while saving your card/);
    expect(popup).not.toMatch(/trial|Subscribe|data-pay-plan|Due today|with your payment/);
    expect(html).not.toMatch(/ style="|sk_test|whsec/);
  });

  it("says beforehand what will be paid, on the page and in the pop-up", async () => {
    const { subscription } = await failedMember();
    const { main, html } = await visit("/account");
    const says = "We'll use your new card to pay the A$59 you owe";
    for (const part of [main, html.slice(html.indexOf("</footer>"))]) expect(part).toContain(says);
    openBill(subscription, { amount_due: 1250 });
    expect((await visit("/account")).main).toContain("to pay the A$71.50 you owe");
  });

  it("promises nothing about a payment if it can't tell what is owed", async () => {
    await failedMember();
    stripe.fail("/v1/invoices", 500);
    const { main, html, text } = await visit("/account");
    expect(main).toContain(BUTTON);
    expect(html).toContain("If a payment is due, we'll take it from your new card.");
    expect(text).not.toContain("Approve or pay");
  });

  it("leads to the bill after a failed payment, to approve or pay it", async () => {
    const { bill } = await failedMember();
    const page = await visit("/account");
    expect(page.text).toContain(FAILED);
    expect(page.main).toContain(`<a class="button quiet" href="${bill.hosted_invoice_url}">Approve or pay this bill</a>`);
    for (const url of [null, "https://evil.test/i/1", "javascript:alert(1)"]) {
      bill.hosted_invoice_url = url;
      expect((await visit("/account")).main).not.toContain("Approve or pay");
    }
  });

  it("has no bill to lead to otherwise", async () => {
    const subscription = await member();
    stripe.addDraft(subscription, 5900);
    expect((await visit("/account")).main).not.toContain("Approve or pay");
    subscription.status = "past_due";
    openBill({ ...subscription, id: undefined });
    expect((await visit("/account?updated=1")).main).not.toContain("Approve or pay");
  });

  it("still offers it if there's no card on file, or it can't be shown", async () => {
    const subscription = await member();
    subscription.default_payment_method = customer().invoice_settings.default_payment_method = null;
    expect((await visit("/account")).main).toContain(BUTTON);
    stripe.fail(new RegExp(`^${LIST}/.`), 500);
    expect((await visit("/account")).main).toContain(BUTTON);
  });

  it("doesn't offer it without a live membership, and stays as strict as other pages", async () => {
    const usual = (await get("/trips", { cookie })).headers.get("content-security-policy");
    for (const arrange of [() => {}, () => member({ status: "canceled" })]) {
      await arrange();
      const { html } = await visit("/account");
      expect(html).not.toMatch(/Change card|pay\.js|data-pay|pk_test|js\.stripe\.com/);
      expect(await policy()).toEqual([usual, "same-origin"]);
    }
  });

  it.each([undefined, "", "sk_test_oops", "pk_live_x", "nonsense"])("uses Stripe's own page with %j as the publishable key", async (key) => {
    const settings = { STRIPE_PUBLISHABLE_KEY: key };
    await member();
    const { main, html } = await visit("/account", settings);
    expect(main).toContain(BUTTON_ALONE);
    expect(html).not.toMatch(/data-pay|pay\.js|js\.stripe\.com|data-key/);
    if (key) expect(html + logs.text()).not.toContain(key);
    expect((await policy(settings))[1]).toBe("same-origin");
    expect(logs.text()).toContain("STRIPE_PUBLISHABLE_KEY");
    expect((await ask({ env: settings })).headers.get("location")).toBe(stripe.sessions[0].url);
  });

  it("says nothing that is no longer so, such as from an old address", async () => {
    const subscription = await member();
    expect((await visit(CARD_DECLINED)).main).not.toMatch(/role="(status|alert)"/);
    subscription.status = "past_due";
    expect((await visit(CARD_PAID)).text).not.toContain("went through");
    Object.assign(subscription, { status: "canceled" });
    for (const back of [CARD_CHANGED, CARD_PAID, CARD_DECLINED, CARD_UNKNOWN, CARD_NOT_OPENED]) {
      expect((await visit(back)).main).not.toMatch(/role="(status|alert)"/);
    }
  });

  it("shows neither the row nor the button if it couldn't check and still can't", async () => {
    await member();
    stripe.fail(LIST, 500);
    const { main, text } = await visit(CARD_UNKNOWN);
    expect(text).toContain(UNKNOWN);
    expect(text).toContain("We can't show your membership right now.");
    expect(main).not.toContain("Change card");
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
