import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { User } from "../src/auth";
import { findCustomer, getBilling, givesPremium, isLive, syncCustomer } from "../src/billing";
import type { CountryCode, Env } from "../src/config";
import { hasPremium } from "../src/premium";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import { ensureCustomer, resetDb, signIn, stopClock } from "./helpers";

const DAY = 86_400;
/** A time in seconds, as Stripe gives them. */
const T = Date.UTC(2026, 11, 1) / 1000;

let stripe: FakeStripe;
let user: User;
beforeEach(async () => {
  await resetDb();
  stripe = fakeStripe();
  ({ user } = await signIn());
});

const customerIn = (country: CountryCode = "AU") => ensureCustomer(env, user, country);
const setRow = (column: string, value: string | number | null) =>
  env.DB.prepare(`UPDATE billing SET ${column} = ? WHERE user_id = ?`).bind(value, user.id).run();
const row = async () => (await getBilling(env, user.id))!;

/** Catches errors logged during the test, and checks that none holds an email address. */
function loggedErrors() {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => {
    expect(JSON.stringify(spy.mock.calls)).not.toContain("@");
    spy.mockRestore();
  });
  return spy;
}

/** As if Stripe ignored the request to expand things in the list of subscriptions. */
function dontExpand() {
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", (...args: Parameters<typeof fetch>) => {
    const request = new Request(...args);
    const url = new URL(request.url);
    if (url.pathname !== "/v1/subscriptions") return real(request);
    url.searchParams.delete("expand[0]");
    return real(new Request(url, request));
  });
}

/** Adds a schedule to a subscription. The current phase ends a year after T, and the next one runs for 30 days. */
function schedule(subscription: Record<string, any>, nextPrice: unknown, overrides = {}) {
  const end = T + 365 * DAY;
  const phase = (price: unknown, start_date: number, end_date: number) =>
    ({ start_date, end_date, currency: subscription.currency, items: [{ price, quantity: 1 }] });
  subscription.schedule = "sub_sched_1";
  stripe.schedules.push({
    id: "sub_sched_1", object: "subscription_schedule", status: "active", subscription: subscription.id,
    current_phase: { start_date: T, end_date: end },
    phases: [phase("price_yearly", T, end), phase(nextPrice, end, end + 30 * DAY)],
    ...overrides,
  });
  return end * 1000;
}

const NO_SUBSCRIPTION = {
  stripeSubscriptionId: null, status: null, plan: null, amount: null, currency: null, currentPeriodEnd: null,
  cancelAt: null, nextPlan: null, nextAmount: null, nextChangeAt: null,
};

describe("who has Premium", () => {
  it.each(["trialing", "active", "past_due"])("%s does", async (status) => {
    await customerIn();
    await setRow("status", status);
    expect(await hasPremium(env, user)).toBe(true);
  });
  it.each(["incomplete", "incomplete_expired", "unpaid", "paused", "canceled", null])("%s doesn't", async (status) => {
    await customerIn();
    await setRow("status", status);
    expect(await hasPremium(env, user)).toBe(false);
  });
  it("isn't someone without a row, or someone else", async () => {
    expect(await hasPremium(env, user)).toBe(false);
    await customerIn();
    await setRow("status", "active");
    expect(await hasPremium(env, (await signIn("ana@example.com")).user)).toBe(false);
  });
  it("counts unpaid and paused as live, though they don't give Premium", () => {
    const all = ["trialing", "active", "past_due", "unpaid", "paused", "incomplete", "incomplete_expired", "canceled", null];
    expect(all.filter(isLive)).toEqual(["trialing", "active", "past_due", "unpaid", "paused"]);
    expect(all.filter(givesPremium)).toEqual(["trialing", "active", "past_due"]);
  });
});

describe("the Stripe customer", () => {
  it("is made with the person's email and ID", async () => {
    const id = await customerIn("NZ");
    expect(stripe.customers).toMatchObject([{ id, email: user.email, metadata: { user_id: user.id } }]);
    expect(await row()).toEqual({
      ...NO_SUBSCRIPTION, userId: user.id, stripeCustomerId: id, country: "NZ",
      startedEmailFor: null, trialEmailFor: null, renewalEmailFor: null, trialUsedAt: null, updatedAt: 0,
    });
  });

  it("is only one for two clicks at once", async () => {
    stopClock(Date.UTC(2026, 11, 29, 9, 30));
    const [first, second] = await Promise.all([findCustomer(env, user, "AU"), findCustomer(env, user, "SG")]);
    expect(first.id).toBe(second.id);
    // Only the one that saved it can know that nothing else has used it yet.
    expect([first.isNew, second.isNew].sort()).toEqual([false, true]);
    expect(await row()).toMatchObject({ stripeCustomerId: first.id });
    const keys = stripe.calls.filter((c) => c.path === "/v1/customers").map((c) => c.idempotencyKey);
    expect(keys).toEqual(Array(2).fill(`llama-customer-${user.id}-2026-12-29T09`));
  });

  it("is kept when they come back, and only the country changes", async () => {
    const id = await customerIn("AU");
    stripe.addSubscription({ customer: id });
    await syncCustomer(env, id);
    const before = await row();
    stripe.calls.length = 0;
    expect(await findCustomer(env, user, "SG")).toEqual({ id, isNew: false });
    expect(await row()).toEqual({ ...before, country: "SG" });
    expect(stripe.calls).toEqual([]);
  });

  it("stays the first one stored if two were made", async () => {
    // Either side of the hour, two clicks send different keys.
    stopClock(Date.UTC(2026, 11, 29, 9, 59, 59));
    const slow = stripe.holdNextAnswer("/v1/customers");
    const slowClick = findCustomer(env, user, "NZ");
    await slow.answered;
    vi.setSystemTime(Date.UTC(2026, 11, 29, 10));
    const first = await customerIn("AU");
    slow.arrive();
    expect(await slowClick).toEqual({ id: first, isNew: false });
    expect(stripe.customers).toHaveLength(2);
    expect(await row()).toMatchObject({ stripeCustomerId: first, country: "NZ" });
  });

  it("can be made an hour after Stripe failed, though Stripe repeats the failure until then", async () => {
    stopClock(Date.UTC(2026, 11, 29, 9, 30));
    stripe.fail("/v1/customers", 500, 1);
    await expect(customerIn()).rejects.toThrow("told to fail");
    vi.setSystemTime(Date.UTC(2026, 11, 29, 10, 30));
    expect(await customerIn()).toBe(stripe.customers[0].id);
    const keys = new Set(stripe.calls.map((c) => c.idempotencyKey));
    expect([...keys]).toEqual([`llama-customer-${user.id}-2026-12-29T09`, `llama-customer-${user.id}-2026-12-29T10`]);
  });

  it("is the same one next time if saving it failed", async () => {
    stopClock(Date.UTC(2026, 11, 29, 9, 30));
    const DB = {
      prepare: (sql: string) => {
        if (sql.includes("INSERT")) throw new Error("D1 is down");
        return env.DB.prepare(sql);
      },
    } as unknown as D1Database;
    await expect(ensureCustomer({ ...env, DB } as Env, user, "AU")).rejects.toThrow("D1 is down");
    expect(await getBilling(env, user.id)).toBeNull();
    // They may have picked another country before trying again.
    expect(await customerIn("SG")).toBe(stripe.customers[0].id);
    expect(stripe.customers).toHaveLength(1);
  });
});

describe("syncing", () => {
  it("saves what Stripe reports", async () => {
    const customer = await customerIn("NZ");
    const { id } = stripe.addSubscription({ customer, currency: "nzd", created: T, periodEnd: T + 365 * DAY });
    const synced = await syncCustomer(env, customer);
    expect(synced).toEqual({ billing: await row(), startedAt: T * 1000, live: true, settled: [id],
      subscriptions: [{
        id, status: "active", scheduleId: null, itemId: `si_${id}`, priceId: "price_yearly", nextPriceId: null, periodStart: T * 1000, ending: false, plan: "yearly", until: (T + 365 * DAY) * 1000, billDue: false, latestBill: null, paymentsPaused: false, cardId: null,
      }] });
    expect(synced!.billing).toMatchObject({
      ...NO_SUBSCRIPTION, stripeSubscriptionId: id, status: "active", plan: "yearly", amount: 7500, currency: "nzd",
      currentPeriodEnd: (T + 365 * DAY) * 1000, country: "NZ", trialUsedAt: null,
    });
    const list = stripe.calls.find((c) => c.path === "/v1/subscriptions")!;
    expect(Object.fromEntries(list.params)).toEqual({ customer, status: "all", limit: "100", "expand[0]": "data.schedule", "expand[1]": "data.latest_invoice" });
  });

  it("still knows the plan after its price is replaced", async () => {
    const customer = await customerIn();
    stripe.addSubscription({ customer, plan: "monthly" });
    Object.assign(stripe.prices.find((p) => p.id === "price_monthly")!, { lookup_key: null, active: false });
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({ plan: "monthly", amount: 1200 });
  });

  it("logs a billing interval it doesn't know, and still gives Premium", async () => {
    const errors = loggedErrors();
    const customer = await customerIn();
    stripe.addSubscription({ customer });
    stripe.prices.find((p) => p.id === "price_yearly")!.recurring.interval = "week";
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({ status: "active", plan: null, amount: 5900 });
    expect(errors).toHaveBeenCalledOnce();
    expect(await hasPremium(env, user)).toBe(true);
  });

  it("logs a price without the subscription's currency, rather than showing the wrong amount", async () => {
    const errors = loggedErrors();
    const customer = await customerIn("NZ");
    stripe.addSubscription({ customer, currency: "nzd" });
    delete stripe.prices.find((p) => p.id === "price_yearly")!.currency_options.nzd;
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({ status: "active", plan: "yearly", amount: null });
    expect(errors).toHaveBeenCalledOnce();
  });

  it("changes nothing the second time", async () => {
    const customer = await customerIn();
    stripe.addSubscription({ customer, status: "trialing" });
    const first = await syncCustomer(env, customer);
    const second = await syncCustomer(env, customer);
    expect(second).toEqual({ ...first, billing: { ...first!.billing, updatedAt: expect.any(Number) } });
  });

  it("gives null for a customer that isn't here, without asking Stripe", async () => {
    expect(await syncCustomer(env, "cus_stranger")).toBeNull();
    expect(stripe.calls).toEqual([]);
  });

  it.each(["/v1/subscriptions", /^\/v1\/prices\//])("throws and changes nothing if Stripe fails at %s", async (path) => {
    const customer = await customerIn();
    const subscription = stripe.addSubscription({ customer });
    await syncCustomer(env, customer);
    const before = await row();
    subscription.status = "canceled";
    stripe.fail(path, 400);
    await expect(syncCustomer(env, customer)).rejects.toThrow("told to fail");
    expect(await row()).toEqual(before);
  });

  it("throws and changes nothing for a customer Stripe doesn't have", async () => {
    const customer = await customerIn();
    stripe.addSubscription({ customer });
    await syncCustomer(env, customer);
    const before = await row();
    stripe.customers.length = 0;
    await expect(syncCustomer(env, customer)).rejects.toThrow("No such customer");
    expect(await row()).toEqual(before);
  });

  it("saves the status and dates when the price is gone, and logs an error", async () => {
    const errors = loggedErrors();
    const customer = await customerIn();
    const subscription = stripe.addSubscription({ customer, created: T, periodEnd: T + 365 * DAY });
    await syncCustomer(env, customer);
    subscription.status = "past_due";
    subscription.cancel_at = T + 365 * DAY;
    stripe.prices.splice(stripe.prices.findIndex((p) => p.id === "price_yearly"), 1);
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({
      status: "past_due", plan: null, amount: null, currency: "aud",
      currentPeriodEnd: (T + 365 * DAY) * 1000, cancelAt: (T + 365 * DAY) * 1000,
    });
    expect(errors).toHaveBeenCalledOnce();
    expect(JSON.stringify(errors.mock.calls)).toContain("price_yearly");
  });

  it.each([400, 404])("still throws for a price Stripe answers %i about without saying it's missing", async (status) => {
    const customer = await customerIn();
    stripe.addSubscription({ customer });
    stripe.fail(/^\/v1\/prices\//, status);
    await expect(syncCustomer(env, customer)).rejects.toThrow("told to fail");
    expect((await row()).status).toBeNull();
  });

  it("only touches that customer's row", async () => {
    const customer = await customerIn();
    const { user: ana } = await signIn("ana@example.com");
    await ensureCustomer(env, ana, "SG");
    stripe.addSubscription({ customer });
    await syncCustomer(env, customer);
    expect(await getBilling(env, ana.id)).toMatchObject({ ...NO_SUBSCRIPTION, updatedAt: 0 });
  });

  it.each(["none", "one that expired unpaid"])("clears the subscription when there is %s", async (left) => {
    const customer = await customerIn();
    schedule(stripe.addSubscription({ customer, status: "trialing", created: T, cancel_at: T + DAY }), "price_monthly");
    await syncCustomer(env, customer);
    await setRow("started_email_for", "a");
    await setRow("trial_email_for", "b");
    await setRow("renewal_email_for", "c");
    const before = await row();
    expect(before).toMatchObject({ nextPlan: "monthly", cancelAt: (T + DAY) * 1000 });

    stripe.subscriptions.length = 0;
    if (left !== "none") stripe.addSubscription({ customer, status: "incomplete_expired" });
    expect(await syncCustomer(env, customer)).toEqual({
      billing: { ...before, ...NO_SUBSCRIPTION, updatedAt: expect.any(Number) }, startedAt: null, live: false, subscriptions: [], settled: left === "none" ? [] : [stripe.subscriptions[0].id],
    });
  });
});

describe("overlapping syncs", () => {
  it("reports a live subscription even if a row saved later doesn't have it", async () => {
    const customer = await customerIn();
    await setRow("updated_at", Date.now() + 5000);
    const subscription = stripe.addSubscription({ customer });
    expect(await syncCustomer(env, customer)).toMatchObject({ billing: { status: null }, live: true });
    subscription.status = "canceled";
    expect(await syncCustomer(env, customer)).toMatchObject({ billing: { status: null }, live: false });
  });

  it("counts every subscription as settled except one whose first payment is still on its way", async () => {
    const customer = await customerIn();
    const statuses = ["trialing", "active", "past_due", "unpaid", "paused", "canceled", "incomplete_expired", "incomplete"];
    loggedErrors();
    for (const status of statuses) stripe.addSubscription({ customer, id: `sub_${status}`, status });
    const { settled } = (await syncCustomer(env, customer))!;
    expect(settled.sort()).toEqual(statuses.slice(0, -1).map((status) => `sub_${status}`).sort());
  });

  it("leaves a row saved after this sync began", async () => {
    const customer = await customerIn();
    const { id } = stripe.addSubscription({ customer, created: T });
    await syncCustomer(env, customer);
    await setRow("updated_at", Date.now() + 60_000);
    const before = await row();
    stripe.subscriptions[0].status = "canceled";
    expect(await syncCustomer(env, customer)).toEqual({ billing: before, startedAt: T * 1000, live: false, subscriptions: [], settled: [id] });
    expect(await row()).toEqual(before);
    expect(before).toMatchObject({ stripeSubscriptionId: id, status: "active" });
  });

  it.each([
    ["the subscriptions", "/v1/subscriptions", "active", "canceled"],
    ["the subscriptions", "/v1/subscriptions", "incomplete", "active"],
    ["the price", "/v1/prices/price_yearly", "active", "canceled"],
    ["the price", "/v1/prices/price_yearly", "incomplete", "active"],
  ])("keeps the newer answer when an older sync, slow to get %s (%s), finishes last: %s then %s", async (_, path, was, is) => {
    const customer = await customerIn();
    const subscription = stripe.addSubscription({ customer, status: was });

    const start = Date.now();
    stopClock(start);
    const slow = stripe.holdNextAnswer(path);
    const older = syncCustomer(env, customer);
    await slow.answered;

    vi.setSystemTime(start + 1);
    subscription.status = is;
    const newer = await syncCustomer(env, customer);
    expect(newer!.billing).toMatchObject({ status: is, updatedAt: start + 1 });

    vi.setSystemTime(start + 2);
    slow.arrive();
    // The older sync also reports what is saved, not the old answer it was given. Only the other three are about that answer.
    expect(await older).toEqual({
      ...newer, live: isLive(was), subscriptions: isLive(was) ? [expect.objectContaining({ status: was })] : [],
      settled: was === "incomplete" ? [] : [subscription.id],
    });
    expect(await row()).toEqual(newer!.billing);
  });

  it("isn't blocked by an older sync that finishes after this one began", async () => {
    const customer = await customerIn();
    const subscription = stripe.addSubscription({ customer });
    const start = Date.now();
    stopClock(start);
    const slow = stripe.holdNextAnswer("/v1/subscriptions");
    const older = syncCustomer(env, customer);
    await slow.answered;

    vi.setSystemTime(start + 1);
    subscription.status = "canceled";
    const slower = stripe.holdNextAnswer("/v1/subscriptions");
    const newer = syncCustomer(env, customer);
    await slower.answered;

    vi.setSystemTime(start + 2);
    slow.arrive();
    expect((await older)!.billing.status).toBe("active");
    slower.arrive();
    expect((await newer)!.billing.status).toBe("canceled");
    expect((await row()).status).toBe("canceled");
  });
});

describe("choosing between subscriptions", () => {
  it.each(["first", "last"])("keeps the current one when an ended one is listed %s", async (place) => {
    const customer = await customerIn();
    const add = {
      current: () => stripe.addSubscription({ customer, id: "sub_current", created: T }),
      // Newer than the current one, so picking the newest would take Premium away.
      ended: () => stripe.addSubscription({ customer, id: "sub_ended", status: "canceled", created: T + DAY }),
    };
    if (place === "first") (add.current(), add.ended());
    else (add.ended(), add.current());
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({ stripeSubscriptionId: "sub_current", status: "active" });
  });

  it("keeps the stored one of two that give Premium, and logs an error", async () => {
    const errors = loggedErrors();
    const customer = await customerIn();
    stripe.addSubscription({ customer, id: "sub_stored", created: T });
    await syncCustomer(env, customer);
    expect(errors).not.toHaveBeenCalled();
    stripe.addSubscription({ customer, id: "sub_second", created: T + DAY });
    expect(await syncCustomer(env, customer)).toMatchObject({
      billing: { stripeSubscriptionId: "sub_stored" }, startedAt: T * 1000,
    });
    expect(errors).toHaveBeenCalledOnce();
    expect(JSON.stringify(errors.mock.calls)).toMatch(/sub_stored.*sub_second|sub_second.*sub_stored/);
  });

  it.each([
    ["unpaid", "newer", T + DAY], ["unpaid", "older", T - DAY], ["paused", "newer", T + DAY], ["paused", "older", T - DAY],
  ] as const)("leaves a stored %s one for one that is %s and gives Premium", async (status, _, created) => {
    const errors = loggedErrors();
    const customer = await customerIn();
    stripe.addSubscription({ customer, id: "sub_stored", status, created: T });
    expect((await syncCustomer(env, customer))!.billing.stripeSubscriptionId).toBe("sub_stored");
    stripe.addSubscription({ customer, id: "sub_paid", created });
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({ stripeSubscriptionId: "sub_paid", status: "active" });
    expect(errors).toHaveBeenCalledOnce();
    expect(await hasPremium(env, user)).toBe(true);
  });

  it("keeps the stored one of two live ones that don't give Premium", async () => {
    loggedErrors();
    const customer = await customerIn();
    stripe.addSubscription({ customer, id: "sub_stored", status: "unpaid", created: T });
    await syncCustomer(env, customer);
    stripe.addSubscription({ customer, id: "sub_second", status: "paused", created: T + DAY });
    expect((await syncCustomer(env, customer))!.billing.stripeSubscriptionId).toBe("sub_stored");
  });

  const ENDING = [{ cancel_at_period_end: true }, { cancel_at: T + 30 * DAY }];

  it.each(ENDING.flatMap((ending) => [[ending, "newer", T + DAY], [ending, "older", T - DAY]] as const))(
    "leaves a stored one that is set to end (%o) for a %s one that will renew", async (ending, _, created) => {
      const errors = loggedErrors();
      const customer = await customerIn();
      stripe.addSubscription({ customer, id: "sub_stored", created: T, ...ending });
      expect((await syncCustomer(env, customer))!.billing.stripeSubscriptionId).toBe("sub_stored");
      stripe.addSubscription({ customer, id: "sub_renewing", created });
      expect((await syncCustomer(env, customer))!.billing).toMatchObject({ stripeSubscriptionId: "sub_renewing", cancelAt: null });
      expect(errors).toHaveBeenCalledOnce();
    });

  it("takes the newest of several that will renew, if the stored one is set to end", async () => {
    loggedErrors();
    const customer = await customerIn();
    stripe.addSubscription({ customer, id: "sub_stored", created: T, cancel_at_period_end: true });
    await syncCustomer(env, customer);
    for (const [id, created] of [["sub_a", T + 1], ["sub_c", T + 3], ["sub_b", T + 2]] as const) {
      stripe.addSubscription({ customer, id, created });
    }
    expect((await syncCustomer(env, customer))!.billing.stripeSubscriptionId).toBe("sub_c");
  });

  it.each([
    ["will renew", {}], ["are set to end", { cancel_at_period_end: true }],
  ])("keeps the stored one if both %s", async (_, o) => {
    loggedErrors();
    const customer = await customerIn();
    stripe.addSubscription({ customer, id: "sub_stored", created: T, ...o });
    await syncCustomer(env, customer);
    stripe.addSubscription({ customer, id: "sub_newer", created: T + DAY, ...o });
    expect((await syncCustomer(env, customer))!.billing.stripeSubscriptionId).toBe("sub_stored");
  });

  it.each(["unpaid", "paused"])("prefers one that gives Premium, though it's set to end, to one that would renew but is %s", async (status) => {
    loggedErrors();
    const customer = await customerIn();
    stripe.addSubscription({ customer, id: "sub_stored", status, created: T + DAY });
    await syncCustomer(env, customer);
    stripe.addSubscription({ customer, id: "sub_ending", created: T, cancel_at_period_end: true });
    expect((await syncCustomer(env, customer))!.billing.stripeSubscriptionId).toBe("sub_ending");
    expect(await hasPremium(env, user)).toBe(true);
  });

  it("moves on once the stored one has ended", async () => {
    const customer = await customerIn();
    const old = stripe.addSubscription({ customer, id: "sub_old", created: T });
    await syncCustomer(env, customer);
    old.status = "canceled";
    stripe.addSubscription({ customer, id: "sub_new", status: "trialing", created: T + DAY });
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({ stripeSubscriptionId: "sub_new", status: "trialing" });
  });

  it.each([
    ["live", "active", [["sub_a", T], ["sub_b", T + 1]], "sub_b"],
    ["live", "active", [["sub_b", T + 1], ["sub_a", T]], "sub_b"],
    ["ended", "canceled", [["sub_a", T], ["sub_b", T + 1]], "sub_b"],
    ["ended", "canceled", [["sub_b", T + 1], ["sub_a", T]], "sub_b"],
    ["ended", "canceled", [["sub_a", T], ["sub_b", T]], "sub_b"],
    ["ended", "canceled", [["sub_b", T], ["sub_a", T]], "sub_b"],
  ] as const)("takes the newest %s one, then the highest ID (%s, %j)", async (_, status, listed, expected) => {
    loggedErrors();
    const customer = await customerIn();
    for (const [id, created] of listed) stripe.addSubscription({ customer, id, created, status });
    expect((await syncCustomer(env, customer))!.billing.stripeSubscriptionId).toBe(expected);
  });

  it("ignores one that expired unpaid, even if it's newer", async () => {
    const customer = await customerIn();
    stripe.addSubscription({ customer, id: "sub_ended", status: "canceled", created: T });
    stripe.addSubscription({ customer, id: "sub_expired", status: "incomplete_expired", created: T + DAY });
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({ stripeSubscriptionId: "sub_ended", status: "canceled" });
  });
});

describe("the trial", () => {
  it("is remembered for good", async () => {
    const customer = await customerIn();
    const subscription = stripe.addSubscription({ customer, status: "trialing", created: T });
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({
      trialUsedAt: T * 1000, currentPeriodEnd: (T + 7 * DAY) * 1000,
    });
    subscription.status = "canceled";
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({ status: "canceled", trialUsedAt: T * 1000 });
    stripe.subscriptions.length = 0;
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({ status: null, trialUsedAt: T * 1000 });
  });

  it("is dated from the earliest one, and that date then stays", async () => {
    const customer = await customerIn();
    const trial = (trial_start: number, status = "canceled") => stripe.addSubscription({ customer, status, trial_start });
    trial(T + DAY);
    trial(T, "incomplete_expired");
    trial(T + 2 * DAY, "active");
    expect((await syncCustomer(env, customer))!.billing.trialUsedAt).toBe(T * 1000);
    trial(T - DAY);
    expect((await syncCustomer(env, customer))!.billing.trialUsedAt).toBe(T * 1000);
  });
});

describe("changes waiting to happen", () => {
  it.each([
    ["cancel_at", { cancel_at: T + 365 * DAY }],
    ["cancel_at_period_end", { cancel_at_period_end: true, cancel_at: null }],
  ])("reads cancelling at period end from %s", async (_, cancelling) => {
    const customer = await customerIn();
    const subscription = stripe.addSubscription({ customer, periodEnd: T + 365 * DAY, ...cancelling });
    expect((await syncCustomer(env, customer))!.billing.cancelAt).toBe((T + 365 * DAY) * 1000);
    Object.assign(subscription, { cancel_at: null, cancel_at_period_end: false });
    expect((await syncCustomer(env, customer))!.billing.cancelAt).toBeNull();
  });

  it("keeps the day it really ended, not a later one it was once set to end", async () => {
    const customer = await customerIn();
    stripe.addSubscription({ customer, status: "canceled", cancel_at: T + 365 * DAY, ended_at: T + DAY });
    expect((await syncCustomer(env, customer))!.billing.cancelAt).toBe((T + DAY) * 1000);
  });

  it("records a waiting switch, until its schedule is released", async () => {
    const customer = await customerIn();
    const subscription = stripe.addSubscription({ customer, created: T });
    const nextChangeAt = schedule(subscription, "price_monthly");
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({
      plan: "yearly", amount: 5900, nextPlan: "monthly", nextAmount: 1200, nextChangeAt,
    });
    subscription.schedule = null;
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({
      plan: "yearly", amount: 5900, nextPlan: null, nextAmount: null, nextChangeAt: null,
    });
  });

  it("gives the switch's amount in the person's currency, from a price that came expanded", async () => {
    const customer = await customerIn("SG");
    const subscription = stripe.addSubscription({ customer, currency: "sgd", created: T });
    schedule(subscription, { id: "price_monthly", object: "price" });
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({ nextPlan: "monthly", nextAmount: 1000 });
  });

  it("skips later phases at the same price", async () => {
    const customer = await customerIn();
    const subscription = stripe.addSubscription({ customer, created: T });
    const end = schedule(subscription, "price_yearly") / 1000;
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({ nextPlan: null, nextAmount: null, nextChangeAt: null });
    stripe.schedules[0].phases.push(
      { start_date: end + 30 * DAY, end_date: end + 60 * DAY, currency: "aud", items: [{ price: "price_monthly", quantity: 1 }] });
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({ nextPlan: "monthly", nextChangeAt: (end + 30 * DAY) * 1000 });
  });

  it("doesn't take a phase that is over for a waiting switch", async () => {
    const customer = await customerIn();
    const subscription = stripe.addSubscription({ customer, created: T });
    // Monthly until T, and yearly since then.
    schedule(subscription, "price_yearly");
    stripe.schedules[0].phases.unshift(
      { start_date: T - 30 * DAY, end_date: T, currency: "aud", items: [{ price: "price_monthly", quantity: 1 }] });
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({ nextPlan: null, nextChangeAt: null });
  });

  it("records no switch to a price that is gone, and logs an error", async () => {
    const errors = loggedErrors();
    const customer = await customerIn();
    schedule(stripe.addSubscription({ customer, created: T }), "price_gone");
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({
      status: "active", plan: "yearly", amount: 5900, nextPlan: null, nextAmount: null, nextChangeAt: null,
    });
    expect(errors).toHaveBeenCalledOnce();
    expect(JSON.stringify(errors.mock.calls)).toContain("price_gone");
  });

  it("logs a schedule that arrives as only an ID", async () => {
    const errors = loggedErrors();
    const customer = await customerIn();
    const subscription = stripe.addSubscription({ customer, created: T });
    schedule(subscription, "price_monthly");
    dontExpand();
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({ status: "active", nextPlan: null });
    expect(errors).toHaveBeenCalledOnce();
    expect(JSON.stringify(errors.mock.calls)).toContain("sub_sched_1");
  });

  it("ignores a schedule that isn't running", async () => {
    const customer = await customerIn();
    schedule(stripe.addSubscription({ customer, created: T }), "price_monthly", { status: "released", current_phase: null });
    expect((await syncCustomer(env, customer))!.billing).toMatchObject({ nextPlan: null, nextChangeAt: null });
  });
});
