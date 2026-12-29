import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { User } from "../src/auth";
import { stripeFor } from "../src/stripe";
import { ensureCustomer, getBilling, syncCustomer } from "../src/billing";
import { blankPlan } from "../src/planner";
import { addTrip } from "../src/trips";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import { catchLogs, get, ORIGIN, post, resetDb, signIn } from "./helpers";

const PORTAL = "/v1/billing_portal/sessions";
const PROBLEM = "/premium?problem=portal";
const RETURN = `${ORIGIN}/premium?updated=1`;

let stripe: FakeStripe;
let user: User;
let cookie: string;
let logs: ReturnType<typeof catchLogs>;

beforeEach(async () => {
  await resetDb();
  stripe = fakeStripe();
  ({ user, cookie } = await signIn());
  logs = catchLogs();
});

/** Presses a button that leads to the billing page, and gives where it leads. */
async function manage(form: Record<string, string> = {}, o: Parameters<typeof post>[2] = {}) {
  const response = await post("/premium/manage", form, { cookie, ...o });
  expect(response.status).toBe(303);
  return response.headers.get("location")!;
}
const cancel = () => manage({ cancel: "1" });

const row = async () => (await getBilling(env, user.id))!;
const sent = () => stripe.calls.filter((c) => c.method === "POST" && c.path === PORTAL).map((c) => Object.fromEntries(c.params));

/** Someone with a subscription that the database has heard about. */
async function subscriber(o: Record<string, unknown> = {}) {
  const customer = await ensureCustomer(env, user, "AU");
  const subscription = stripe.addSubscription({ customer, ...o });
  await syncCustomer(env, customer);
  stripe.calls.length = 0;
  return { customer, subscription };
}

/** The portal's own front page, where nothing is being cancelled yet. */
const plain = (customer: string) => ({ customer, configuration: "bpc_manage", return_url: RETURN });
/** The portal opened at the step that cancels this subscription. */
const cancelling = (customer: string, subscription: string, configuration: "bpc_manage" | "bpc_cancel_now") => ({
  customer, configuration, return_url: RETURN,
  "flow_data[type]": "subscription_cancel", "flow_data[subscription_cancel][subscription]": subscription,
});

function expectLogged(...parts: string[]) {
  expect(logs.error).toHaveBeenCalled();
  for (const part of parts) expect(logs.text()).toContain(part);
  for (const personal of ["@", user.id, "told to fail", "sk_test"]) expect(logs.text()).not.toContain(personal);
}

describe("managing Premium", () => {
  it.each<Record<string, string>>([{}, { cancel: "" }, { cancel: "0" }])("opens the portal for %o", async (form) => {
    const { customer } = await subscriber();
    const location = await manage(form);
    expect(location).toBe(stripe.portalSessions[0].url);
    expect(sent()).toEqual([plain(customer)]);
    expect(logs.text()).toBe("");
  });

  it("takes the customer and subscription from the database, not the form", async () => {
    const { customer, subscription } = await subscriber();
    await manage({ cancel: "1", customer: "cus_other", subscription: "sub_other" });
    expect(sent()).toEqual([cancelling(customer, subscription.id, "bpc_manage")]);
  });
});

describe("cancelling", () => {
  it.each(["past_due", "unpaid", "paused"])("(%s) ends the subscription straight away", async (status) => {
    const { customer, subscription } = await subscriber({ status });
    expect(await cancel()).toBe(stripe.portalSessions[0].url);
    expect(sent()).toEqual([cancelling(customer, subscription.id, "bpc_cancel_now")]);
  });

  it.each(["active", "trialing"])("(%s) waits for the period to end", async (status) => {
    const { customer, subscription } = await subscriber({ status });
    expect(await cancel()).toBe(stripe.portalSessions[0].url);
    expect(sent()).toEqual([cancelling(customer, subscription.id, "bpc_manage")]);
    expect(logs.text()).toBe("");
  });

  it("goes by what Stripe says now, not by a stale row", async () => {
    const { customer, subscription } = await subscriber();
    subscription.status = "past_due";
    await cancel();
    expect(sent()).toEqual([cancelling(customer, subscription.id, "bpc_cancel_now")]);
    expect((await row()).status).toBe("past_due");
  });

  it("cancels the subscription they have now, if the stored one has been replaced", async () => {
    const { customer, subscription } = await subscriber();
    subscription.status = "canceled";
    const next = stripe.addSubscription({ customer });
    await cancel();
    expect(sent()).toEqual([cancelling(customer, next.id, "bpc_manage")]);
  });

  it("still works from the stored row if Stripe can't be asked what's current", async () => {
    const { customer, subscription } = await subscriber({ status: "past_due" });
    stripe.fail("/v1/subscriptions", 500);
    expect(await cancel()).toBe(stripe.portalSessions[0].url);
    expect(sent()).toEqual([cancelling(customer, subscription.id, "bpc_cancel_now")]);
    expectLogged(customer);
  });

  it("shows the portal, for invoices, once the subscription has ended", async () => {
    const { customer, subscription } = await subscriber();
    subscription.status = "canceled";
    expect(await cancel()).toBe(stripe.portalSessions[0].url);
    expect(sent()).toEqual([plain(customer)]);
  });

  it("shows the portal to someone who never subscribed", async () => {
    const customer = await ensureCustomer(env, user, "AU");
    await cancel();
    expect(sent()).toEqual([plain(customer)]);
  });

  it.each(["active", "trialing"])("(%s) shows the portal if it's already set to end", async (status) => {
    const { customer } = await subscriber({ status, cancel_at_period_end: true });
    expect(await cancel()).toBe(stripe.portalSessions[0].url);
    expect(sent()).toEqual([plain(customer)]);
  });

  it("still ends it straight away if a payment has failed, though it's already set to end", async () => {
    const { customer, subscription } = await subscriber({ status: "past_due", cancel_at_period_end: true });
    await cancel();
    expect(sent()).toEqual([cancelling(customer, subscription.id, "bpc_cancel_now")]);
  });
});

describe("if Stripe refuses the cancel step", () => {
  const stale: [string, (subscription: Record<string, any>, customer: string) => void][] = [
    ["already ending", (s) => void (s.cancel_at_period_end = true)],
    ["already ended", (s) => void (s.status = "canceled")],
    ["replaced", (s, customer) => void (s.status = "canceled", stripe.addSubscription({ customer }))],
  ];

  it.each(stale)("opens the plain portal when the row is stale: %s", async (_, change) => {
    const { customer, subscription } = await subscriber();
    change(subscription, customer);
    stripe.fail("/v1/subscriptions", 500);
    expect(await cancel()).toBe(stripe.portalSessions[0].url);
    expect(sent()).toEqual([cancelling(customer, subscription.id, "bpc_manage"), plain(customer)]);
    expectLogged(customer, "400");
  });

  it("doesn't try the plain portal for any other failure", async () => {
    const { customer, subscription } = await subscriber();
    stripe.fail(PORTAL, 500);
    expect(await cancel()).toBe(PROBLEM);
    for (const call of sent()) expect(call).toEqual(cancelling(customer, subscription.id, "bpc_manage"));
    expectLogged(customer, "StripeAPIError 500");
  });

  it("says so if the plain portal is refused too", async () => {
    const { customer, subscription } = await subscriber();
    stripe.fail(PORTAL, 400);
    expect(await cancel()).toBe(PROBLEM);
    expect(sent()).toEqual([cancelling(customer, subscription.id, "bpc_manage"), plain(customer)]);
    expectLogged(customer, "400");
  });
});

describe("the fake Stripe's cancel step", () => {
  const open = (customer: string, subscription: string, configuration: string) =>
    stripeFor(env, 0).billingPortal.sessions.create({
      customer, configuration,
      flow_data: { type: "subscription_cancel", subscription_cancel: { subscription } },
    });

  it.each([{ cancel_at_period_end: true }, { cancel_at: 1_900_000_000 }])(
    "is refused for one already ending (%o), unless it ends it straight away", async (ending) => {
      const { customer, subscription } = await subscriber(ending);
      await expect(open(customer, subscription.id, "bpc_manage")).rejects.toMatchObject({ statusCode: 400 });
      await expect(open(customer, subscription.id, "bpc_cancel_now")).resolves.toHaveProperty("url");
    });

  it.each(["bpc_manage", "bpc_cancel_now"])("is refused for one that has ended (%s)", async (configuration) => {
    const { customer, subscription } = await subscriber({ status: "canceled" });
    await expect(open(customer, subscription.id, configuration)).rejects.toMatchObject({ statusCode: 400 });
  });

  it("is refused for another customer's subscription", async () => {
    const { customer } = await subscriber();
    const other = stripe.addSubscription({ customer: "cus_other" });
    await expect(open(customer, other.id, "bpc_manage")).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe("when the portal can't be opened", () => {
  it("goes back to Premium without asking Stripe if they have no customer", async () => {
    expect(await manage()).toBe("/premium");
    expect(await cancel()).toBe("/premium");
    expect(stripe.calls).toEqual([]);
  });

  it.each([PORTAL, "/v1/billing_portal/configurations"])("says so if %s fails", async (path) => {
    const { customer } = await subscriber();
    stripe.fail(path, 500);
    expect(await manage()).toBe(PROBLEM);
    expectLogged(customer, "StripeAPIError 500");
  });

  it("keeps a trip of theirs, and no other", async () => {
    await subscriber();
    stripe.fail(PORTAL, 500);
    const newTrip = (owner: User) => addTrip(env, owner.id, "Kyoto", "2027-04-02", "2027-04-03", blankPlan(2));
    const mine = await newTrip(user), theirs = await newTrip((await signIn("ana@example.com")).user);
    expect(await manage({ trip: mine })).toBe(`/premium?trip=${mine}&problem=portal`);
    for (const trip of [theirs, "nonsense&x=1", ""]) expect(await manage({ trip })).toBe(PROBLEM);
  });

  it("says so if the setup script hasn't been run", async () => {
    const { customer } = await subscriber();
    stripe.configurations.length = 0;
    expect(await manage()).toBe(PROBLEM);
    expectLogged(customer, "stripe-setup");
  });

  it("sends signed-out people to sign in", async () => {
    expect(await manage({ cancel: "1" }, { cookie: undefined })).toBe("/login?next=%2Fpremium");
    expect(stripe.calls).toEqual([]);
  });

  it.each([
    ["without a webhook secret", { STRIPE_WEBHOOK_SECRET: "" }],
    ["without a Stripe key", { STRIPE_SECRET_KEY: "" }],
    ["with a problem", { SITE_URL: "" }],
  ])("isn't there while sales are off (%s), signed in or not", async (_, off) => {
    for (const who of [cookie, undefined]) {
      const response = await post("/premium/manage", { cancel: "1" }, { cookie: who, env: off });
      expect(response.status).toBe(404);
      expect(await response.text()).toContain("Page not found");
    }
    expect(stripe.calls).toEqual([]);
  });
});

describe("coming back from the portal", () => {
  const back = async (o: Parameters<typeof get>[1] = {}) => {
    const response = await get("/premium?updated=1", { cookie, ...o });
    expect(response.status).toBe(200);
    return response.text();
  };

  it("saves what was changed there", async () => {
    const { subscription } = await subscriber();
    subscription.cancel_at_period_end = true;
    expect((await row()).cancelAt).toBeNull();
    await back();
    expect((await row()).cancelAt).toBe(subscription.items.data[0].current_period_end * 1000);
    expect(logs.text()).toBe("");
  });

  it("still loads if Stripe can't be asked", async () => {
    const { customer } = await subscriber();
    stripe.fail("/v1/subscriptions", 500);
    expect(await back()).toContain("Premium");
    expectLogged(customer, "StripeAPIError 500");
  });

  it("isn't asked about on a plain visit", async () => {
    await subscriber();
    expect((await get("/premium", { cookie })).status).toBe(200);
    expect(stripe.calls).toEqual([]);
  });

  it("asks Stripe nothing for someone signed out or with no customer, or while sales are off", async () => {
    await back();
    await back({ cookie: undefined });
    await subscriber();
    await back({ cookie: undefined });
    await back({ env: { STRIPE_SECRET_KEY: "" } });
    await back({ env: { SITE_URL: "" } });
    expect(stripe.calls).toEqual([]);
    expect((await get("/premium", { cookie, env: { STRIPE_SECRET_KEY: "" } })).status).toBe(200);
  });
});
