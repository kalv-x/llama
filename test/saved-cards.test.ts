import { env } from "cloudflare:workers";
import Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "../src/auth";
import { getBilling } from "../src/billing";
import type { Env } from "../src/config";
import { runEmailJob } from "../src/emails";
import { savedCards } from "../src/saved-cards";
import { stripeFor } from "../src/stripe";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import {
  brokenDb, catchLogs, ensureCustomer, get, IN_A_WEEK, NOW, ORIGIN, post, readPage, resetDb, send, signIn, stopClock, subscribe,
} from "./helpers";

type Obj = Record<string, any>;
const SESSIONS = "/v1/checkout/sessions", METHODS = "/v1/payment_methods", LIST = "/v1/subscriptions";
const USE = "/account/card/use", REMOVE = "/account/card/remove", AGREE = "/account/card/agree";
const ADD_FORM = '<form method="post" action="/account/card"';
const says = (how: string) => `/account?change=card-${how}`;
/** What is said beside the button to add a card, for people who never see the pop-up. */
const WILL_USE = "The card you add will be the one in use.";
const ADD_UNREAD = "You can still add a card. It will be the one in use, and you won't be charged when you add it.";
const UNCHANGED = "/account?change=unchanged";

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
const visit = (path = "/account") => readPage(path, { cookie });
const cardPart = async (path?: string) => (await visit(path)).part("account-card");
const writes = () => stripe.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path.replace("/v1/", "")} ${decodeURIComponent(String(c.params))}`.trim());
const payments = () => writes().filter((w) => w.includes("/pay "));
const visa = (o: Obj = {}) => stripe.addCard({ customer: customer().id, last4: "4242", ...o, card: { brand: "visa", exp_year: 2027, ...o.card } });
const mastercard = (o: Obj = {}) => stripe.addCard({ customer: customer().id, ...o });

/** A member who pays with a Visa that they haven't saved. */
async function member(o: Obj = {}) {
  const subscription = await subscribe(stripe, user, o);
  const inUse = visa({ allow_redisplay: "unspecified" });
  subscription.default_payment_method = customer().invoice_settings.default_payment_method = inUse.id;
  stripe.calls.length = 0;
  return { subscription, inUse };
}
const openBill = (subscription: Obj, amount_due = 1200) => stripe.addInvoice({
  customer: subscription.customer, subscription: subscription.id, status: "open", amount_due, status_transitions: { paid_at: null },
});
/** Someone who has a customer in Stripe, and no membership. */
const visitor = () => ensureCustomer(env, user, "AU");

/** Presses a button that is a plain form, and gives where it leads. */
async function press(path: string, form: Record<string, string>, o: Parameters<typeof post>[2] = {}) {
  stripe.calls.length = 0;
  const response = await post(path, form, { cookie, ...o });
  expect(response.status).toBe(303);
  return response.headers.get("location")!;
}
const use = (card: Obj | string, owed = "", o = {}) => press(USE, { card: typeof card === "string" ? card : card.id, owed }, o);
const remove = (card: Obj | string, o = {}) => press(REMOVE, { card: typeof card === "string" ? card : card.id }, o);

/** Opens the pop-up that adds a card, and gives its session. */
async function startAdding(): Promise<Obj> {
  const owed = (await visit()).hidden(ADD_FORM).owed;
  await post("/account/card", { owed }, { cookie, headers: { accept: "application/json" } });
  return stripe.sessions.at(-1)!;
}
const comeBack = async (session: Obj) => (await get(`/account/card/done?session_id=${session.id}`, { cookie })).headers.get("location");
const agree = (session: Obj | string, save = "1", o: Parameters<typeof post>[2] = {}) =>
  post(AGREE, { session: typeof session === "string" ? session : session.id, save }, { cookie, ...o });

/** Stripe tells of a finished session. */
async function webhook(session: Obj) {
  const body = JSON.stringify({ id: "evt_1", object: "event", type: "checkout.session.completed", data: { object: session } });
  const signature = await new Stripe("sk_test_fake").webhooks
    .generateTestHeaderStringAsync({ payload: body, secret: env.STRIPE_WEBHOOK_SECRET! });
  return (await send("/stripe/webhook", { method: "POST", body, headers: { "stripe-signature": signature } }, {})).status;
}

function expectLogged(...parts: string[]) {
  for (const part of parts) expect(logs.text()).toContain(part);
  for (const personal of ["@", user.id, "told to fail", "sk_test"]) expect(logs.text()).not.toContain(personal);
}

describe("the cards someone has saved", () => {
  const list = async () => savedCards(stripeFor(env), customer().id);

  it("are those whose owner agreed, newest first", async () => {
    await visitor();
    const first = visa(), second = mastercard();
    for (const allow_redisplay of ["limited", "unspecified"]) mastercard({ allow_redisplay, last4: "1111" });
    stripe.addCard({ customer: "cus_other", last4: "2222" });
    stripe.paymentMethods.push({ id: "pm_link", type: "link", customer: customer().id, allow_redisplay: "always", link: {} });
    expect(await list()).toEqual([
      { id: second.id, brand: "mastercard", name: "Mastercard", last4: "4444", expires: "12/30", expired: false },
      { id: first.id, brand: "visa", name: "Visa", last4: "4242", expires: "12/27", expired: false },
    ]);
  });

  it("has a card that was entered twice once, as it was last entered", async () => {
    await visitor();
    visa();
    const again = visa();
    expect((await list()).map((c) => c.id)).toEqual([again.id]);
    // Without a fingerprint, nothing says that they're the same.
    for (const card of stripe.paymentMethods) card.card.fingerprint = null;
    expect(await list()).toHaveLength(2);
  });

  it("a card works until the end of the month it expires in", async () => {
    await visitor();
    visa({ card: { exp_month: 12, exp_year: 2026 } });
    expect((await list())[0].expired).toBe(false);
    vi.setSystemTime(Date.UTC(2027, 0, 1) - 1);
    expect((await list())[0].expired).toBe(false);
    vi.setSystemTime(Date.UTC(2027, 0, 1));
    expect((await list())[0].expired).toBe(true);
  });
});

describe("the Account page", () => {
  it("lists the card in use, then the saved ones, with what can be done with each", async () => {
    await member();
    const saved = mastercard();
    const page = await visit();
    expect(page.part("account-card")).toBe("Payment cards Visa ending in 4242 Expires 12/27 In use"
      + " Mastercard ending in 4444 Expires 12/30 Remove Mastercard ending in 4444 Use this card, Mastercard ending in 4444 Add a new card " + WILL_USE);
    // Plain forms, which work without JavaScript.
    expect(page.main).toContain(`<form method="post" action="${REMOVE}"><input type="hidden" name="card" value="${saved.id}"/>`);
    expect(page.hidden(`<form method="post" action="${USE}"`)).toEqual({ card: saved.id, owed: "" });
    expect(page.main).toContain('<ul role="list" class="account-cards">');
  });

  it("shows the same card once, as the one in use, though a copy of it is saved", async () => {
    const { subscription } = await member();
    visa();
    const newest = visa();
    expect(await cardPart()).toBe("Payment cards Visa ending in 4242 Expires 12/27 In use Add a new card " + WILL_USE);
    subscription.default_payment_method = newest.id;
    expect(await cardPart()).toBe("Payment cards Visa ending in 4242 Expires 12/27 In use Add a new card " + WILL_USE);
  });

  it("no longer lists a card that wasn't saved, once another is used", async () => {
    const { inUse } = await member(), saved = mastercard();
    expect(await cardPart(await use(saved))).toBe("Payment cards Mastercard ending in 4444 Expires 12/30 In use Add a new card " + WILL_USE);
    inUse.allow_redisplay = "always";
    expect(await cardPart()).toContain("Visa ending in 4242 Expires 12/27 Remove");
  });

  it("says that a card has expired, and only offers to remove it", async () => {
    const { subscription } = await member();
    const old = mastercard({ card: { exp_month: 11, exp_year: 2026 } });
    expect(await cardPart()).toContain("Mastercard ending in 4444 Expired 11/26 Remove Mastercard ending in 4444 Add a new card");
    subscription.default_payment_method = old.id;
    expect(await cardPart()).toContain("Mastercard ending in 4444 Expired 11/26 In use");
  });

  it.each(["active", "past_due", "unpaid"])("says on the button what using a card will pay (%s)", async (status) => {
    const { subscription } = await member({ status }), bill = openBill(subscription);
    mastercard();
    const page = await visit();
    expect(page.part("account-card")).toContain("Use this card and pay A$12, Mastercard ending in 4444");
    expect(page.hidden(`<form method="post" action="${USE}"`).owed).toBe(`${bill.id}.1200`);
    // Beside the button to add one too, because without JavaScript nothing else says it.
    const plan = status === "active" ? "" : " for your yearly plan";
    expect(page.text).toContain(`You owe A$12${plan}${status === "unpaid" ? ", so Premium is off" : ""}. Add a new card or use a saved one to pay it`);
    expect(page.text).toContain(WILL_USE);
    openBill(subscription, 5900);
    expect(await cardPart()).toContain("Use this card and pay A$71, ");
  });

  it("only speaks of using a saved card if there's one that can be", async () => {
    const { subscription } = await member();
    openBill(subscription);
    mastercard({ card: { exp_month: 11, exp_year: 2026 } });
    expect(await cardPart()).toContain(`You owe A$12. Add a new card to pay it. ${WILL_USE}`);
    visa({ last4: "1881" });
    expect(await cardPart()).toContain(`You owe A$12. Add a new card or use a saved one to pay it. ${WILL_USE}`);
  });

  it.each([{ status: "canceled" }, null])("still lists saved cards without a membership, only to remove them (%o)", async (o) => {
    if (o) await member(o);
    else await visitor();
    expect(await cardPart()).toBeUndefined();
    mastercard();
    const page = await visit();
    expect(page.part("account-card")).toBe("Payment cards Mastercard ending in 4444 Expires 12/30 Remove Mastercard ending in 4444");
    expect(page.html).not.toMatch(/Use this card|Add a new card|In use|pay\.js/);
  });

  it.each([METHODS, "/v1/invoices", `${LIST}/sub`])("offers no Use or Remove if Stripe can't be read (%s)", async (path) => {
    const { subscription } = await member();
    mastercard();
    stripe.fail(path === `${LIST}/sub` ? `${LIST}/${subscription.id}` : path, 500);
    const page = await visit();
    expect(page.part("account-card")).toBe("Payment cards We can't show your cards right now."
      + ` Add a new card ${ADD_UNREAD}`);
    expect(page.main).not.toMatch(/card\/(use|remove)/);
    expectLogged(customer().id, "StripeAPIError 500");
  });

  it("asks for the cards beside what it asks for already, once, and within the same 5 seconds", async () => {
    const { subscription } = await member();
    const routes = [METHODS, "/v1/invoices", `${LIST}/${subscription.id}`].map((path) => `GET ${path}`);
    const held = routes.map((route) => stripe.holdNextAnswer(route));
    const visiting = visit();
    await Promise.all(held.map((h) => h.answered));
    for (const h of held) h.arrive();
    await visiting;
    expect(stripe.calls.map((c) => `${c.method} ${c.path}`).sort()).toEqual([...routes].sort());

    const slow = stripe.holdNextAnswer(routes[0]);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: NOW });
    let page: string | undefined;
    const waiting = cardPart().then((part) => void (page = part));
    await slow.answered;
    await vi.advanceTimersByTimeAsync(4_999);
    expect(page).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(page).toContain("We can't show your cards right now.");
    slow.arrive();
  });

  it("isn't why the email job would ask Stripe for anything more", async () => {
    await member({ status: "trialing", periodEnd: IN_A_WEEK });
    await runEmailJob(env, NOW);
    expect(stripe.emails).toHaveLength(1);
    expect(stripe.calls.filter((c) => c.path.startsWith(METHODS))).toEqual([]);
  });
});

describe("Use this card", () => {
  it("does what adding a card does, and charges nothing if nothing is owed", async () => {
    const { subscription } = await member(), saved = mastercard();
    const back = await use(saved);
    expect(back).toBe(says("changed"));
    expect(writes()).toEqual([
      `POST subscriptions/${subscription.id} default_payment_method=${saved.id}`,
      `POST customers/${customer().id} invoice_settings[default_payment_method]=${saved.id}`,
    ]);
    const page = await visit(back);
    expect(page.main).toContain('<p class="notice" role="status">Card changed.</p>');
    expect(page.part("account-card")).toContain("Mastercard ending in 4444 Expires 12/30 In use");
    expect(logs.text()).toBe("");
  });

  it("pays what the button said, and Premium is active again", async () => {
    const { subscription } = await member({ status: "past_due" }), saved = mastercard(), bill = openBill(subscription);
    const form = (await visit()).hidden(`<form method="post" action="${USE}"`);
    const back = await press(USE, form);
    expect(back).toBe(says("paid"));
    expect(payments()).toEqual([`POST invoices/${bill.id}/pay payment_method=${saved.id}`]);
    expect((await getBilling(env, user.id))!.status).toBe("active");
    expect((await visit(back)).text).toContain("Card changed and payment made.");
  });

  it.each<[string, Obj, string]>([
    ["is declined", { code: "card_declined" }, says("declined")],
    ["fails", { code: "api_error", status: 500 }, says("unknown")],
  ])("says so if the payment %s", async (_, problem, expected) => {
    const { subscription } = await member({ status: "past_due" }), saved = mastercard(), bill = openBill(subscription);
    stripe.cardProblem = problem as FakeStripe["cardProblem"];
    expect(await use(saved, `${bill.id}.1200`)).toBe(expected);
    expect([subscription.default_payment_method, bill.status]).toEqual([saved.id, "open"]);
  });

  it("goes to the bill's page if the bank must approve it, which the page lets a form lead to", async () => {
    const { subscription } = await member({ status: "past_due" }), saved = mastercard(), bill = openBill(subscription);
    stripe.cardProblem = { code: "invoice_payment_intent_requires_action" };
    expect(await use(saved, `${bill.id}.1200`)).toBe(bill.hosted_invoice_url);
    const policy = (await get("/account", { cookie })).headers.get("content-security-policy")!;
    expect(policy.match(/form-action [^;]*/)![0]).toContain(new URL(bill.hosted_invoice_url).origin);
  });

  it.each<[string, (subscription: Obj, bill: Obj) => void]>([
    ["another bill has come", (s) => void openBill(s)], ["the bill is for more", (_, b) => void (b.amount_due = 1201)],
    ["the bill is for less", (_, b) => void (b.amount_due = 100)], ["it's paid", (_, b) => void (b.status = "paid")],
  ])("changes nothing if %s since the page was shown", async (_, change) => {
    const { subscription, inUse } = await member({ status: "past_due" }), saved = mastercard(), bill = openBill(subscription);
    change(subscription, bill);
    expect(await use(saved, `${bill.id}.1200`)).toBe(says("amount-changed"));
    expect(writes()).toEqual([]);
    expect(subscription.default_payment_method).toBe(inUse.id);
  });

  it.each(["", "unknown", "nonsense"])("changes nothing if the form doesn't say what is owed (%j)", async (owed) => {
    const { subscription } = await member({ status: "past_due" }), saved = mastercard();
    openBill(subscription);
    expect(await use(saved, owed)).toBe(says("amount-changed"));
    expect(writes()).toEqual([]);
  });

  it("charges once if it's pressed twice, and never says that the card wasn't changed", async () => {
    const { subscription } = await member({ status: "past_due" }), saved = mastercard(), bill = openBill(subscription);
    const owed = `${bill.id}.1200`;
    expect(await use(saved, owed)).toBe(says("paid"));
    const back = await use(saved, owed);
    expect(back).toBe(says("changed"));
    expect(writes()).toEqual([]);
    expect(bill.amount_paid).toBe(1200);
    expect((await visit(back)).text).toContain("Card changed.");
  });

  it("charges once if it's pressed twice at the same moment, and both say it's paid", async () => {
    const { subscription } = await member({ status: "past_due" }), saved = mastercard(), bill = openBill(subscription);
    const owed = `${bill.id}.1200`, paying = stripe.holdNextRequest(`POST /v1/invoices/${bill.id}/pay`);
    const first = post(USE, { card: saved.id, owed }, { cookie });
    await paying.sent;
    const second = await use(saved, owed);
    paying.arrive();
    expect([(await first).headers.get("location"), second]).toEqual([says("paid"), says("paid")]);
    expect(bill.amount_paid).toBe(1200);
  });

  const refused = "You can't use that card, so nothing has changed.";
  it.each<[string, () => string]>([
    ["has expired", () => mastercard({ card: { exp_month: 11, exp_year: 2026 } }).id],
    ["wasn't saved", () => mastercard({ allow_redisplay: "limited" }).id],
    ["has been removed", () => mastercard({ customer: null }).id],
    ["is someone else's", () => stripe.addCard({ customer: "cus_other" }).id],
    ["doesn't exist", () => "pm_nothing"], ["is a customer", () => customer().id], ["is a path", () => "pm_1/../../customers"], ["is nothing", () => ""],
  ])("changes nothing if the card %s", async (_, make) => {
    const { subscription, inUse } = await member(), back = await use(make());
    expect(back).toBe(says("unusable"));
    expect(writes()).toEqual([]);
    expect(subscription.default_payment_method).toBe(inUse.id);
    expect((await visit(back)).main).toContain(`<p class="problem" role="alert">${refused}</p>`);
  });

  it("does nothing without a membership", async () => {
    const { subscription } = await member(), saved = mastercard();
    Object.assign(subscription, { status: "canceled", ended_at: NOW / 1000 });
    expect(await use(saved)).toBe("/account");
    expect(writes()).toEqual([]);
    const ana = await signIn("ana@example.com");
    expect(await use(saved, "", { cookie: ana.cookie })).toBe(says("unusable"));
    expect(writes()).toEqual([]);
  });

  it.each([LIST, METHODS, "/v1/invoices", `GET ${SESSIONS}`])("changes nothing, and says so, if %s can't be read", async (path) => {
    await member();
    const saved = mastercard();
    stripe.fail(path, 500, 2);
    const back = await use(saved);
    expect(back).toBe(says("not-changed"));
    expect(writes()).toEqual([]);
    expect((await visit(back)).text).toContain("Your card wasn't changed. Try again in a minute.");
    expectLogged(customer().id, "StripeAPIError 500");
  });

  it("says that it couldn't check if Stripe's answer isn't clear", async () => {
    const { subscription } = await member(), saved = mastercard();
    stripe.fail(`POST ${LIST}/${subscription.id}`, 500);
    expect(await use(saved)).toBe(says("unknown"));
  });

  it("closes card pages that were opened before, because a card entered there would be ignored", async () => {
    await member();
    const saved = mastercard(), left = await startAdding();
    vi.setSystemTime(NOW + 60_000);
    const closing = stripe.holdNextRequest(`POST ${SESSIONS}/${left.id}/expire`), pressed = use(saved);
    await closing.sent;
    // Nothing has changed yet, or says that its card would be ignored.
    expect(writes()).toEqual([]);
    closing.arrive();
    expect(await pressed).toBe(says("changed"));
    expect(left.status).toBe("expired");
  });

  it.each(["can't be closed", "is finished at that moment"])("changes nothing if one %s, so that its card can still be used", async (how) => {
    const { subscription, inUse } = await member(), saved = mastercard(), left = await startAdding();
    const route = `POST ${SESSIONS}/${left.id}/expire`;
    if (how === "can't be closed") stripe.fail(route, 500, 2);
    const closing = stripe.holdNextRequest(route), pressed = use(saved);
    await closing.sent;
    const card = how === "can't be closed" ? null : stripe.enterCard(left, "5555");
    closing.arrive();
    expect(await pressed).toBe(says("not-changed"));
    expect(subscription.default_payment_method).toBe(inUse.id);
    expect(customer().metadata).toEqual({ user_id: user.id });
    if (!card) stripe.enterCard(left, "5555");
    expect(await comeBack(left)).toBe(says("changed"));
    expect(subscription.default_payment_method).not.toBe(inUse.id);
  });
});

describe("an old address of a finished card page", () => {
  it.each([true, false])("doesn't bring its card back once a saved one has been chosen (it was opened before: %s)", async (opened) => {
    const { subscription } = await member({ status: "past_due" }), saved = mastercard(), bill = openBill(subscription);
    const session = await startAdding();
    stripe.enterCard(session, "5555");
    vi.setSystemTime(NOW + 60_000);
    if (opened) {
      stripe.cardProblem = { code: "card_declined" };
      expect(await comeBack(session)).toBe(says("declined"));
      stripe.cardProblem = null;
    }
    expect(await use(saved, `${bill.id}.1200`)).toBe(says("paid"));
    subscription.status = "past_due";
    const later = openBill(subscription);
    stripe.calls.length = 0;
    const back = await comeBack(session);
    expect(back).toBe(says("replaced"));
    expect(payments()).toEqual([]);
    expect([subscription.default_payment_method, later.status]).toEqual([saved.id, "open"]);
    expect((await visit(back!)).text).toContain("You've changed your card since then, so we left it as it is.");
  });

  it.each([60_000, 0])("is told apart from one of a card added afterwards (%s ms later)", async (later) => {
    const { subscription } = await member(), saved = mastercard(), first = await startAdding();
    stripe.enterCard(first, "5555");
    await comeBack(first);
    expect(await use(saved)).toBe(says("changed"));
    vi.setSystemTime(NOW + later);
    const next = await startAdding();
    // Until that card is entered, the old one is still the only one to keep out.
    expect(await comeBack(first)).toBe(says("replaced"));
    const card = stripe.enterCard(next, "6666");
    expect(await comeBack(next)).toBe(says("changed"));
    expect(subscription.default_payment_method).toBe(card.id);
  });

  it("doesn't bring its card back even if a hundred pages were left unfinished since", async () => {
    const { subscription } = await member(), saved = mastercard(), old = await startAdding();
    stripe.enterCard(old, "5555");
    for (let i = 1; i <= 100; i++) {
      stripe.sessions.push({ id: `cs_test_left${i}`, mode: "setup", status: "expired", customer: customer().id, created: NOW / 1000 + i });
    }
    vi.setSystemTime(NOW + 200_000);
    expect(await use(saved)).toBe(says("changed"));
    expect(await comeBack(old)).toBe(says("replaced"));
    expect(subscription.default_payment_method).toBe(saved.id);
    const next = await startAdding(), card = stripe.enterCard(next, "6666");
    expect(await comeBack(next)).toBe(says("changed"));
    expect(subscription.default_payment_method).toBe(card.id);
  });

  it("doesn't bring its card back if a saved one is chosen while it's being finished", async () => {
    const { subscription } = await member({ status: "past_due" }), saved = mastercard(), bill = openBill(subscription), session = await startAdding();
    stripe.enterCard(session, "5555");
    const synced = stripe.holdNextAnswer(`GET ${LIST}`), finishing = comeBack(session);
    await synced.answered;
    expect((await post(USE, { card: saved.id, owed: `${bill.id}.1200` }, { cookie })).headers.get("location")).toBe(says("paid"));
    synced.arrive();
    expect(await finishing).toBe(says("replaced"));
    expect([subscription.default_payment_method, customer().invoice_settings.default_payment_method]).toEqual([saved.id, saved.id]);
  });

  it("changes nothing if it can't be told, or if that couldn't be noted beforehand", async () => {
    const { subscription, inUse } = await member(), saved = mastercard(), session = await startAdding();
    stripe.enterCard(session, "5555");
    stripe.fail(`/v1/customers/${customer().id}`, 500, 4);
    expect(await comeBack(session)).toBe(says("unknown"));
    expect(await use(saved)).toBe(says("not-changed"));
    expect(subscription.default_payment_method).toBe(inUse.id);
  });
});

describe("Remove", () => {
  it("removes the card, and says which", async () => {
    await member();
    const saved = visa({ last4: "1881" }), back = await remove(saved);
    expect(back).toBe("/account?change=card-removed&card=visa-1881");
    expect(writes()).toEqual([`POST payment_methods/${saved.id}/detach`]);
    const page = await visit(back);
    expect(page.main).toContain('<p class="notice" role="status">Visa ending in 1881 removed.</p>');
    expect(page.part("account-card")).not.toContain("1881");
    expect(logs.text()).toBe("");
  });

  it("removes every copy of it, saved or not", async () => {
    await member();
    const copies = [mastercard(), mastercard({ allow_redisplay: "limited" }), mastercard()], other = mastercard({ last4: "5555" });
    await remove(copies[2]);
    expect(copies.map((c) => c.customer)).toEqual([null, null, null]);
    expect(other.customer).toBe(customer().id);
  });

  it("says the same if it's pressed twice, one after the other or at once", async () => {
    await member();
    const saved = mastercard(), done = "/account?change=card-removed&card=mastercard-4444";
    const first = stripe.holdNextRequest(`POST ${METHODS}/${saved.id}/detach`);
    const slow = post(REMOVE, { card: saved.id }, { cookie });
    await first.sent;
    expect(await remove(saved)).toBe(done);
    first.arrive();
    expect((await slow).headers.get("location")).toBe(done);
    expect(await remove(saved)).toBe(done);
    expect(writes()).toEqual([]);
  });

  it.each(["trialing", "active", "past_due", "unpaid", "paused"])("refuses the one that a subscription is paid with, which Stripe wouldn't (%s)", async (status) => {
    const { inUse } = await member({ status });
    for (const allow_redisplay of ["always", "limited"]) {
      inUse.allow_redisplay = allow_redisplay;
      const back = await remove(inUse);
      expect(back).toBe(says("in-use"));
      expect(writes()).toEqual([]);
      expect((await visit(back)).text).toContain("You can't remove the card that pays for Premium. Use another card first.");
    }
  });

  it("refuses it whichever subscription that is, or if it's the customer's, or a copy of it", async () => {
    const { subscription, inUse } = await member(), saved = mastercard(), copy = visa();
    expect(await remove(copy)).toBe(says("in-use"));
    subscription.default_payment_method = null;
    expect(await remove(copy)).toBe(says("in-use"));
    const other = stripe.addSubscription({ customer: customer().id, default_payment_method: saved.id });
    expect(await remove(saved)).toBe(says("in-use"));
    expect([inUse, copy, saved].map((c) => c.customer)).toEqual(Array(3).fill(customer().id));
    // One that has ended doesn't count.
    Object.assign(other, { status: "canceled", ended_at: NOW / 1000 });
    expect(await remove(saved)).toContain("card-removed");
  });

  it("asks Stripe then and there, not the page or the database", async () => {
    const { subscription } = await member(), saved = mastercard();
    await visit();
    subscription.default_payment_method = saved.id;
    expect(await remove(saved)).toBe(says("in-use"));
  });

  it("asks just before it removes one, in case it's being put to use meanwhile", async () => {
    const { subscription } = await member(), saved = mastercard();
    const listed = stripe.holdNextAnswer(`GET ${METHODS}`), removing = remove(saved);
    await listed.answered;
    await new Promise((resolve) => setTimeout(resolve, 20));
    subscription.default_payment_method = saved.id;
    listed.arrive();
    expect(await removing).toBe(says("in-use"));
    expect(saved.customer).toBe(customer().id);
  });

  it("works without a membership", async () => {
    await visitor();
    const saved = mastercard(), back = await remove(saved);
    expect(saved.customer).toBeNull();
    const page = await visit(back);
    expect(page.text).toContain("Mastercard ending in 4444 removed.");
    expect(page.part("account-card")).toBeUndefined();
  });

  it.each<[string, () => string]>([
    ["someone else's", () => stripe.addCard({ customer: "cus_other" }).id], ["one that wasn't saved", () => mastercard({ allow_redisplay: "limited" }).id],
    ["unknown to Stripe", () => "pm_nothing"], ["a customer", () => customer().id], ["a path", () => "pm_1/../../customers"], ["nothing", () => ""],
  ])("changes nothing if it's %s", async (_, make) => {
    await member();
    const id = make();
    expect(await remove(id)).toBe(UNCHANGED);
    expect(writes()).toEqual([]);
  });

  it.each([LIST, METHODS, "customer"])("removes nothing if %s can't be read", async (path) => {
    await member();
    const saved = mastercard();
    stripe.fail(path === "customer" ? `/v1/customers/${customer().id}` : path, 500, 2);
    const back = await remove(saved);
    expect(back).toBe(says("not-removed"));
    expect(writes()).toEqual([]);
    expect((await visit(back)).text).toContain("That didn't work. Nothing has changed.");
  });

  it("goes by what became of it if Stripe's answer isn't clear", async () => {
    await member();
    const lost = mastercard(), route = `POST ${METHODS}/${lost.id}/detach`;
    stripe.loseAnswer(route);
    expect(await remove(lost)).toContain("card-removed");

    const stuck = visa({ last4: "1881" });
    stripe.fail(`POST ${METHODS}/${stuck.id}/detach`, 500, 2);
    const back = await remove(stuck);
    expect(back).toBe(says("removal-unknown"));
    expect((await visit(back)).text).toContain("We couldn't check if that went through. Check again in a minute.");
    stripe.fail(`POST ${METHODS}/${stuck.id}/detach`, 400, 1);
    expect(await remove(stuck)).toBe(says("not-removed"));
    expectLogged(customer().id, stuck.id);
  });

  it.each(["", "visa", "visa-12345", "VISA-4242", "<b>-4242", "visa-4242"])("says nothing for an old address, or one that was made up (%j)", async (card) => {
    await member();
    const page = await visit(`${says("removed")}&card=${encodeURIComponent(card)}`);
    expect(page.main).not.toMatch(/role="(status|alert)"/);
  });
});

describe("who can use and remove cards", () => {
  it.each([USE, REMOVE, AGREE])("%s is only for someone signed in, on this site, where there are members", async (path) => {
    await member();
    const saved = mastercard(), form = { card: saved.id, owed: "" };
    stripe.calls.length = 0;
    expect((await post(path, form, { cookie, headers: { origin: "https://evil.test" } })).status).toBe(403);
    expect((await post(path, form)).headers.get("location")).toBe("/login?next=%2Faccount");
    expect((await post(path, form, { cookie, env: { STRIPE_SECRET_KEY: "" } })).status).toBe(404);
    expect(stripe.calls).toEqual([]);
  });
});

describe("agreeing to save a card that is being added", () => {
  it("is noted with the session beside the bills, and taken out again", async () => {
    const { subscription } = await member({ status: "past_due" }), bill = openBill(subscription), session = await startAdding();
    expect(await (await agree(session)).json()).toEqual({ save: true });
    expect(session.metadata).toEqual({ [bill.id]: "1200", save: "1" });
    expect(await (await agree(session, "")).json()).toEqual({ save: false });
    expect(session.metadata).toEqual({ [bill.id]: "1200" });
  });

  it.each<[string, (session: Obj) => void]>([
    ["another person's customer", (s) => void (s.customer = "cus_other")], ["another person's reference", (s) => void (s.client_reference_id = "x")],
    ["a payment", (s) => void (s.mode = "subscription")], ["another person's finished page", (s) => void Object.assign(s, { status: "complete", client_reference_id: "x" })],
  ])("isn't for %s", async (_, change) => {
    await member();
    const session = await startAdding();
    change(session);
    stripe.calls.length = 0;
    const response = await agree(session);
    expect([response.status, await response.json()]).toEqual([409, {}]);
    expect(writes()).toEqual([]);
  });

  it.each(["complete", "expired"])("has its own answer once the page is %s, because trying again can't help", async (status) => {
    await member();
    const session = await startAdding();
    session.status = status;
    stripe.calls.length = 0;
    const response = await agree(session);
    expect([response.status, await response.json()]).toEqual([410, {}]);
    expect(writes()).toEqual([]);
  });

  it.each(["", "sub_1", "cs_test_1/../../customers", "cs_test_unknown"])("isn't for %j", async (id) => {
    await member();
    stripe.calls.length = 0;
    expect((await agree(id)).status).toBe(409);
    expect(writes()).toEqual([]);
  });

  it.each<[string, () => Partial<Env> | undefined]>([
    ["Stripe can't be asked", () => void stripe.fail(new RegExp(`${SESSIONS}/`), 500)], ["the database can't be read", () => brokenDb("FROM billing")],
  ])("never says that it's noted if %s", async (_, breakIt) => {
    await member();
    const session = await startAdding();
    expect((await agree(session, "1", { env: breakIt() })).status).toBe(409);
    expectLogged(session.id);
  });
});

describe("an answer about saving that Stripe is slow to take", () => {
  it("is given up on after one try, long before the pop-up gives up on Llama", async () => {
    await member();
    const session = await startAdding(), route = `${SESSIONS}/${session.id}`;
    stripe.calls.length = 0;
    stripe.fail(`POST ${route}`, 500);
    expect((await agree(session)).status).toBe(409);
    expect(writes()).toHaveLength(1);

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: NOW });
    for (const method of ["GET", "POST"]) {
      const held = stripe.holdNextRequest(`${method} ${route}`);
      let status: number | undefined;
      const asking = agree(session).then((response) => void (status = response.status));
      await held.sent;
      await vi.advanceTimersByTimeAsync(4_000);
      await asking;
      expect(status).toBe(409);
    }
  });
});

describe("after adding a card", () => {
  /** Adds a card, having ticked the box or not. */
  async function add(save: boolean) {
    const { subscription } = await member(), session = await startAdding();
    if (save) await agree(session);
    const card = stripe.enterCard(session);
    // Stripe says this of every card from such a page.
    expect(card.allow_redisplay).toBe("always");
    stripe.calls.length = 0;
    return { subscription, session, card };
  }

  it.each([[true, "always"], [false, "limited"]])("it's only offered again if they agreed, whether or not they come back (%s)", async (save, expected) => {
    for (const finish of [comeBack, webhook]) {
      await resetDb();
      stripe.customers.length = stripe.subscriptions.length = 0;
      ({ user, cookie } = await signIn());
      const { session, card } = await add(save);
      await finish(session);
      expect(card.allow_redisplay).toBe(expected);
      expect(writes().filter((w) => w.includes("allow_redisplay"))).toHaveLength(save ? 0 : 1);
      // Whichever comes second has nothing to do.
      stripe.calls.length = 0;
      await (finish === comeBack ? webhook : comeBack)(session);
      expect(writes().filter((w) => w.includes("allow_redisplay"))).toEqual([]);
      expect(card.allow_redisplay).toBe(expected);
    }
  });

  it("the answer isn't taken for a bill, and with no bills nothing is paid", async () => {
    const { session, card, subscription } = await add(true);
    subscription.status = "past_due";
    const bill = openBill(subscription);
    expect(await comeBack(session)).toBe(says("changed"));
    // Nor are the bills even asked for.
    expect(stripe.calls.filter((c) => c.path.startsWith("/v1/invoices"))).toEqual([]);
    expect([subscription.default_payment_method, bill.status]).toEqual([card.id, "open"]);
  });

  it("the bills beside the answer are still paid", async () => {
    const { subscription } = await member({ status: "past_due" }), bill = openBill(subscription), session = await startAdding();
    await agree(session);
    const card = stripe.enterCard(session);
    stripe.calls.length = 0;
    expect(await comeBack(session)).toBe(says("paid"));
    expect(payments()).toEqual([`POST invoices/${bill.id}/pay payment_method=${card.id}`]);
  });

  it("on Stripe's own page, which has no box, it's never offered again", async () => {
    await member();
    await post("/account/card", { owed: "" }, { cookie });
    const [session] = stripe.sessions, card = stripe.enterCard(session);
    expect(session.ui_mode).toBe("hosted_page");
    await comeBack(session);
    expect(card.allow_redisplay).toBe("limited");
  });

  it("a wallet's card isn't saved by a box that was ticked before, because the box says nothing about wallets", async () => {
    const { session, card } = await add(true);
    card.card.wallet = { type: "apple_pay" };
    await comeBack(session);
    expect(card.allow_redisplay).toBe("limited");
  });

  it("a card is offered again if they agreed, even if Stripe hadn't marked it", async () => {
    const { session, card } = await add(true);
    card.allow_redisplay = "unspecified";
    await comeBack(session);
    expect(card.allow_redisplay).toBe("always");
  });

  it("the card is still used if that can't be put right then, and Stripe sends its message again until it is", async () => {
    const { session, card, subscription } = await add(false), route = `POST ${METHODS}/${card.id}`;
    stripe.fail(route, 500, 2);
    expect(await comeBack(session)).toBe(says("changed"));
    expect(subscription.default_payment_method).toBe(card.id);
    expectLogged(customer().id, session.id, "StripeAPIError 500");
    stripe.fail(route, 500, 2);
    expect(await webhook(session)).toBe(500);
    expect(card.allow_redisplay).toBe("always");
    expect(await webhook(session)).toBe(200);
    expect(card.allow_redisplay).toBe("limited");
  });

  it("the message is sent again if the session can't be read", async () => {
    const { session } = await add(false);
    stripe.fail(`${SESSIONS}/${session.id}`, 500, 2);
    expect(await webhook(session)).toBe(500);
  });

  it("goes by what Stripe says of the session, not by the message", async () => {
    const { session, card } = await add(false);
    expect(await webhook({ ...session, metadata: { save: "1" } })).toBe(200);
    expect(card.allow_redisplay).toBe("limited");
  });

  it("a card that has been removed since is left alone, and so is one from a page that isn't Llama's", async () => {
    const { session, card } = await add(false);
    card.customer = null;
    expect(await webhook(session)).toBe(200);
    Object.assign(card, { customer: session.customer });
    session.client_reference_id = null;
    expect(await webhook(session)).toBe(200);
    expect(writes().filter((w) => w.includes("payment_methods"))).toEqual([]);
  });

  it("the membership having ended meanwhile doesn't matter", async () => {
    const { session, card, subscription } = await add(false);
    Object.assign(subscription, { status: "canceled", ended_at: NOW / 1000 });
    expect(await comeBack(session)).toBe("/account");
    expect(card.allow_redisplay).toBe("limited");
  });
});

describe("buying", () => {
  const IN_PAGE = { accept: "application/json" };
  const buy = (o: Parameters<typeof post>[2] = {}) => post("/premium/checkout",
    { plan: "yearly", country: "AU", terms: "7-1200-5900" }, { cookie, ...o, headers: { ...IN_PAGE, ...o.headers } });
  const cards = async () => ((await (await buy()).json()) as Obj).cards;

  it("gives the saved cards that can be used with the session, newest first", async () => {
    await visitor();
    const first = visa(), second = mastercard();
    mastercard({ last4: "1111", card: { exp_month: 11, exp_year: 2026 } });
    mastercard({ last4: "2222", allow_redisplay: "limited" });
    expect(await (await buy()).json()).toEqual({ clientSecret: stripe.sessions[0].client_secret, cards: [
      { id: second.id, title: "Mastercard ending in 4444", brand: "mastercard", expires: "12/30" },
      { id: first.id, title: "Visa ending in 4242", brand: "visa", expires: "12/27" },
    ] });
  });

  it("asks for them beside what it asks for already, before a page is made", async () => {
    await visitor();
    visa();
    const routes = [METHODS, LIST, SESSIONS, "/v1/prices"].map((path) => stripe.holdNextAnswer(`GET ${path}`));
    const buying = cards();
    await Promise.all(routes.map((r) => r.answered));
    expect(stripe.sessions).toEqual([]);
    for (const r of routes) r.arrive();
    expect(await buying).toHaveLength(1);
  });

  it("still works without them if they can't be read", async () => {
    await visitor();
    visa();
    stripe.fail(METHODS, 500);
    expect(await cards()).toEqual([]);
    expect(stripe.sessions).toHaveLength(1);
    expectLogged(customer().id, "StripeAPIError 500");
  });

  it.each([[500, 1], [1_100, 0]])("waits a second at most for them once the page is ready (they take %s ms more)", async (wait, count) => {
    await visitor();
    visa();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: NOW });
    const slow = stripe.holdNextAnswer(`GET ${METHODS}`);
    let answer: Obj[] | undefined;
    const buying = cards().then((found) => void (answer = found));
    await slow.answered;
    await vi.waitFor(() => expect(stripe.calls.filter((c) => c.path === LIST)).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(300);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(wait - 300);
    if (count) slow.arrive();
    await buying;
    expect(answer).toHaveLength(count);
    slow.arrive();
    if (!count) expectLogged(customer().id);
  });

  it("asks for none on Stripe's own page, which shows them itself, or for someone who has never bought", async () => {
    await buy();
    await post("/premium/checkout", { plan: "yearly", country: "AU", terms: "7-1200-5900" }, { cookie });
    expect(stripe.calls.filter((c) => c.path === METHODS)).toEqual([]);
    for (const { params } of stripe.calls.filter((c) => c.method === "POST" && c.path === SESSIONS)) {
      expect(params.get("saved_payment_method_options[payment_method_save]")).toBe("enabled");
      expect(params.getAll("saved_payment_method_options[allow_redisplay_filters][0]")).toEqual(["always"]);
    }
  });
});

describe("the pop-ups", () => {
  const BOX = /<label class="pay-save"><input type="checkbox" autocomplete="off" data-pay-save="true"\/>\s*Save this card to my account, so I can use it again\s*<\/label>/;
  const popupOf = (html: string) => html.slice(html.indexOf("</footer>")).split("</body>")[0];

  it("have the box under the card fields, never ticked, both to buy and to add a card", async () => {
    for (const path of ["/premium", "/account"]) {
      if (path === "/account") await member();
      const popup = popupOf((await visit(path)).html);
      expect(popup).toMatch(BOX);
      const order = ["data-pay-card", "data-pay-save", "data-pay-problem", "data-pay-confirm"].map((part) => popup.indexOf(`${part}="true"`));
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(order[0]).toBeGreaterThan(0);
      expect(popup).not.toMatch(/ style="|<script/);
    }
  });

  it("has a list to choose from, hidden until there's something in it, only to buy", async () => {
    const popup = popupOf((await visit("/premium")).html);
    expect(popup).toContain('<fieldset class="pay-pick" data-pay-pick="true" hidden=""><legend class="unseen">Choose a card</legend>');
    expect(popup).toMatch(/<label data-pay-last="true"><input type="radio" name="pay-card" autocomplete="off" data-pay-new="true"\/>Use a new card<\/label>/);
    // Every logo that Llama has, and one for any other card.
    const logos = [...popup.matchAll(/<template data-pay-logo="(\w*)"><svg class="card-logo"/g)].map((m) => m[1]);
    expect(logos).toEqual(expect.arrayContaining(["", "visa", "mastercard", "amex", "eftpos_au"]));
    expect(popup).not.toContain("data-pay-agree");
    await member();
    const account = popupOf((await visit()).html);
    expect(account).not.toMatch(/data-pay-(pick|new|logo)/);
    expect(account).toContain('data-pay-agree="/account/card/agree"');
    expect(account).toContain('data-pay-unsure="We couldn\'t check if your choice about saving this card went through. Try again, or close this and start over."');
    expect(account).toContain('data-pay-fixed="We can\'t change your choice about saving this card now. Close this and start over."');
  });
});

it("the privacy page says who keeps saved cards, and for how long", async () => {
  expect((await visit("/privacy")).text).toContain("If you save a card, Stripe keeps it, not Llama, until you remove it on your Account page.");
  expect((await visit("/privacy")).text).toContain("A card you don't save stays with Stripe as part of your payment records, but Llama doesn't offer it again.");
});

describe("the fake Stripe", () => {
  it("answers as the real one did in the sandbox", async () => {
    const { inUse } = await member(), real = stripeFor(env, 0);
    const refused = { statusCode: 400 };
    // It doesn't mind removing the card in use, but it refuses to do it twice, or to use one that was removed.
    await real.paymentMethods.detach(inUse.id);
    await expect(real.paymentMethods.detach(inUse.id)).rejects.toMatchObject(refused);
    await expect(real.subscriptions.update(stripe.subscriptions[0].id, { default_payment_method: inUse.id })).rejects.toMatchObject(refused);
    await expect(real.checkout.sessions.create({
      mode: "setup", customer: customer().id, saved_payment_method_options: { payment_method_save: "enabled" },
    })).rejects.toMatchObject(refused);
    const session = await real.checkout.sessions.create({ mode: "setup", ui_mode: "elements", return_url: ORIGIN, customer: customer().id });
    await real.checkout.sessions.update(session.id, { metadata: { a: "1", b: "2" } });
    expect((await real.checkout.sessions.update(session.id, { metadata: { a: "" } })).metadata).toEqual({ b: "2" });
  });
});
