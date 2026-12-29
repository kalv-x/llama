import { env } from "cloudflare:workers";
import Stripe from "stripe";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "../src/auth";
import { getBilling, syncCustomer } from "../src/billing";
import { runEmailJob } from "../src/emails";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import { catchLogs, IN_A_WEEK, NEXT_YEAR, NOW, owesOlder, post, readPage, resetDb, send, signIn, stopClock, subscribe } from "./helpers";

// Stripe stops collecting the bills of a subscription that has ended, but its page for each one still takes a payment.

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

type Obj = Record<string, any>;
const subscriber = (o?: Record<string, unknown>) => subscribe(stripe, user, o);
const owes = ({ id: subscription, customer }: Obj, o: Obj = {}) =>
  stripe.addInvoice({ customer, subscription, status: "open", amount_due: 5900, auto_advance: true, ...o });
const end = (subscription: Obj) => Object.assign(subscription, { status: "canceled", ended_at: NOW / 1000 });
const voided = () => stripe.calls.filter((c) => c.path.endsWith("/void")).map((c) => c.path.split("/")[3]);
const pay = (bill: Obj, paid_at: number) => Object.assign(bill, { status: "paid", amount_paid: bill.amount_due, status_transitions: { paid_at } });

async function webhook(type: string, object: Obj) {
  const body = JSON.stringify({ id: "evt_1", object: "event", type, data: { object } });
  const signature = await new Stripe("sk_test_fake").webhooks
    .generateTestHeaderStringAsync({ payload: body, secret: env.STRIPE_WEBHOOK_SECRET! });
  return (await send("/stripe/webhook", { method: "POST", body, headers: { "stripe-signature": signature } }, {})).status;
}
const ended = (subscription: Obj) => webhook("customer.subscription.deleted", { id: subscription.id, customer: subscription.customer });

async function cancel(): Promise<string> {
  const { shown } = (await readPage("/account/cancel", { cookie })).hidden("<form");
  return (await post("/account/cancel", { shown }, { cookie })).headers.get("location")!;
}

describe("the open bills of a subscription that has ended", () => {
  it("are voided when cancelling ends it at once, and the Account page shows nothing owed", async () => {
    const subscription = await subscriber(), older = owesOlder(stripe, subscription), newer = owes(subscription);
    const page = await readPage(await cancel(), { cookie });
    expect(subscription.status).toBe("canceled");
    expect([older.status, newer.status]).toEqual(["void", "void"]);
    expect(page.text).toContain("Premium cancelled. You won't be charged again.");
    expect(page.text).not.toMatch(/owe|Approve|pay this/);
    expect(logs.text()).toBe("");
  });

  it("are voided when Stripe says that it has ended, such as after every retry failed", async () => {
    const subscription = await subscriber({ status: "past_due" }), older = owesOlder(stripe, subscription), latest = owes(subscription);
    expect(await ended(end(subscription))).toBe(200);
    expect([older.status, latest.status]).toEqual(["void", "void"]);
    await ended(subscription);
    expect(voided()).toHaveLength(2);
  });

  it("are voided for one that ends while another carries on, whose bills are left alone", async () => {
    const live = await subscriber(), theirs = owes(live);
    const over = end(stripe.addSubscription({ customer: live.customer, periodEnd: IN_A_WEEK })), bill = owes(over);
    await ended(over);
    expect([bill.status, theirs.status]).toEqual(["void", "open"]);
    expect((await getBilling(env, user.id))!.stripeSubscriptionId).toBe(live.id);
  });

  it.each<[string, Obj]>([
    ["paid", { status: "paid", amount_paid: 5900 }], ["a draft, which nobody can pay", { status: "draft", auto_advance: false }],
    ["written off by the owner", { status: "uncollectible" }], ["not for a subscription", { parent: null }],
  ])("aren't touched if one is %s", async (_, o) => {
    const subscription = await subscriber();
    owes(subscription, o);
    await ended(end(subscription));
    expect(voided()).toEqual([]);
  });

  it.each(["trialing", "active", "past_due", "unpaid", "paused"])("aren't touched while it's %s", async (status) => {
    const subscription = await subscriber({ status, cancel_at_period_end: true });
    const bill = owes(subscription);
    await syncCustomer(env, subscription.customer);
    expect(bill.status).toBe("open");
    // Nor is Stripe asked about them.
    expect(stripe.calls.filter((c) => c.path.startsWith("/v1/invoices"))).toEqual([]);
  });

  it("are never someone else's", async () => {
    const other = await signIn("ana@example.com"), theirs = owes(end(await subscribe(stripe, other.user)));
    await ended(end(await subscriber()));
    expect(theirs.status).toBe("open");
  });

  it("don't stop the cancellation if they can't be voided, and are tried again by the page after it", async () => {
    const subscription = await subscriber(), bill = owes(subscription);
    stripe.fail(/\/void$/, 500, 2);
    const back = await cancel();
    expect(back).toContain("/account?change=cancelled");
    expect(bill.status).toBe("open");
    for (const part of [subscription.customer, bill.id]) expect(logs.text()).toContain(part);
    const page = await readPage(back, { cookie });
    expect(page.text).toContain("Premium cancelled. You won't be charged again.");
    expect(bill.status).toBe("void");
  });

  it.each([["voided", /\/void$/], ["listed", "GET /v1/invoices"]])("don't fail the webhook if they can't be %s, and are tried again by the next sync", async (_, path) => {
    const subscription = await subscriber({ status: "past_due" }), bill = owes(subscription);
    stripe.fail(path, 500, 2);
    expect(await ended(end(subscription))).toBe(200);
    expect((await getBilling(env, user.id))!.status).toBe("canceled");
    expect(bill.status).toBe("open");
    expect(logs.text()).toContain(subscription.customer);
    expect(logs.text()).not.toMatch(/@|told to fail/);
    await ended(subscription);
    expect(bill.status).toBe("void");
  });

  it("don't hold up saving that it has ended, but are dealt with before the sync is over", async () => {
    const subscription = await subscriber({ status: "past_due" }), bill = owes(end(subscription));
    const held = stripe.holdNextRequest(`POST /v1/invoices/${bill.id}/void`);
    let over = false;
    const syncing = syncCustomer(env, subscription.customer).then(() => void (over = true));
    await held.sent;
    await vi.waitFor(async () => expect((await getBilling(env, user.id))!.status).toBe("canceled"));
    expect([bill.status, over]).toEqual(["open", false]);
    held.arrive();
    await syncing;
    expect(bill.status).toBe("void");
  });

  it("are dealt with before a sync that fails is over, so that nothing is left running", async () => {
    const subscription = await subscriber(), bill = owes(end(subscription));
    stripe.fail(/^GET \/v1\/prices\//, 500);
    await expect(syncCustomer(env, subscription.customer, 0)).rejects.toThrow();
    expect(bill.status).toBe("void");
  });

  it("count as voided if only Stripe's answer was lost, or something else voided one first", async () => {
    const subscription = await subscriber(), bill = owes(end(subscription));
    stripe.loseAnswer(`POST /v1/invoices/${bill.id}/void`);
    await ended(subscription);
    expect(bill.status).toBe("void");
    expect(logs.text()).toBe("");
  });

  it("aren't dealt with by the email job, which has few requests to spare", async () => {
    const live = await subscriber({ status: "trialing", periodEnd: IN_A_WEEK });
    const bill = owes(end(stripe.addSubscription({ customer: live.customer })));
    await runEmailJob(env, NOW);
    expect(stripe.emails).toHaveLength(1);
    expect(bill.status).toBe("open");
    expect(stripe.calls.some((c) => c.method === "GET" && c.path === "/v1/invoices")).toBe(false);
  });
});

describe("a bill paid after its subscription ended", () => {
  const paid = (bill: Obj, subscription: Obj) => webhook("invoice.paid", {
    id: bill.id, customer: subscription.customer, parent: { type: "subscription_details", subscription_details: { subscription: subscription.id } },
  });

  it("is logged for the owner, naming the customer and the bill", async () => {
    const subscription = end(await subscriber()), bill = pay(owes(subscription), NOW / 1000 + 60);
    expect(await paid(bill, subscription)).toBe(200);
    expect(logs.error).toHaveBeenCalledOnce();
    for (const part of [subscription.customer, bill.id, "refund"]) expect(logs.text()).toContain(part);
    expect(logs.text()).not.toContain("@");
  });

  it("is logged if it's paid just before it would have been voided", async () => {
    const subscription = await subscriber(), bill = owes(end(subscription));
    const held = stripe.holdNextRequest(`POST /v1/invoices/${bill.id}/void`), delivered = ended(subscription);
    await held.sent;
    pay(bill, NOW / 1000 + 60);
    held.arrive();
    expect(await delivered).toBe(200);
    expect(bill.status).toBe("paid");
    for (const part of [subscription.customer, bill.id, "refund"]) expect(logs.text()).toContain(part);
  });

  it.each<[string, (s: Obj) => Obj]>([
    ["while it was running", (s) => { const bill = pay(owes(s), NOW / 1000 - 60); end(s); return bill; }],
    ["for a subscription that carries on", (s) => pay(owes(s), NOW / 1000)],
    ["for nothing", (s) => pay(owes(end(s), { amount_due: 0 }), NOW / 1000 + 60)],
  ])("isn't what one paid %s is", async (_, make) => {
    const subscription = await subscriber();
    expect(await paid(make(subscription), subscription)).toBe(200);
    expect(logs.text()).toBe("");
  });

  it("is checked again if Stripe can't be asked, because Stripe sends the event again", async () => {
    const subscription = end(await subscriber()), bill = pay(owes(subscription), NOW / 1000 + 60);
    await syncCustomer(env, subscription.customer);
    stripe.fail(`GET /v1/invoices/${bill.id}`, 500, 2);
    expect(await paid(bill, subscription)).toBe(500);
    expect(await paid(bill, subscription)).toBe(200);
    expect(logs.text()).toContain("refund");
  });
});

it("someone who comes back isn't kept from subscribing by an old bill", async () => {
  const bill = owes(end(await subscriber({ periodEnd: NEXT_YEAR })));
  const response = await post("/premium/checkout", { plan: "yearly", country: "AU", terms: "7-1200-5900" }, { cookie });
  expect(response.headers.get("location")).toContain("checkout.stripe.com");
  expect(bill.status).toBe("void");
});
