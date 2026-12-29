import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import Stripe from "stripe";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { User } from "../src/auth";
import { ensureCustomer, getBilling } from "../src/billing";
import type { Env } from "../src/config";
import worker from "../src/index";
import { WEBHOOK_EVENTS } from "../src/webhook";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import { ORIGIN, post, resetDb, send, signIn } from "./helpers";

let stripe: FakeStripe;
let user: User;
let cookie: string;
let customer: string;
let logs: ReturnType<typeof catchLogs>;

/** Keeps what is logged out of the test output, to be read by the test. */
function catchLogs() {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => (error.mockRestore(), warn.mockRestore()));
  return { error, warn, text: () => [...error.mock.calls, ...warn.mock.calls].map((call) => call.join(" ")).join("\n") };
}

beforeEach(async () => {
  await resetDb();
  stripe = fakeStripe();
  ({ user, cookie } = await signIn());
  customer = await ensureCustomer(env, user, "AU");
  stripe.calls.length = 0;
  logs = catchLogs();
});

const row = async () => (await getBilling(env, user.id))!;

const eventBody = (type: string, object: Record<string, unknown> = { id: "sub_1", customer }) =>
  JSON.stringify({ id: "evt_1", object: "event", type, data: { object } });

const sign = (payload: string, o: { secret?: string; timestamp?: number } = {}) =>
  new Stripe("sk_test_fake").webhooks.generateTestHeaderStringAsync({ payload, secret: env.STRIPE_WEBHOOK_SECRET!, ...o });

/** Posts as Stripe does: no Origin and no cookie. */
const deliver = (body: string, signature?: string, o: { env?: Partial<Env>; cookie?: string } = {}) => {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signature !== undefined) headers["stripe-signature"] = signature;
  return send("/stripe/webhook", { method: "POST", body, headers }, o);
};

const deliverSigned = async (body: string, o: Parameters<typeof deliver>[2] = {}) => deliver(body, await sign(body), o);

const synced = () => stripe.calls.some((c) => c.path === "/v1/subscriptions" && c.params.get("customer") === customer);

describe("an event from Stripe", () => {
  it("updates the row, with no Origin header", async () => {
    const { id } = stripe.addSubscription({ customer });
    const response = await deliverSigned(eventBody("customer.subscription.updated"));
    expect(response.status).toBe(200);
    expect(await row()).toMatchObject({ stripeSubscriptionId: id, status: "active", plan: "yearly", amount: 5900 });
    expect(logs.text()).toBe("");
  });

  it("is one of these types", () => {
    expect(WEBHOOK_EVENTS).toEqual([
      "checkout.session.completed", "customer.subscription.created", "customer.subscription.updated",
      "customer.subscription.deleted", "customer.subscription.paused", "customer.subscription.resumed",
      "invoice.paid", "invoice.payment_failed", "subscription_schedule.created", "subscription_schedule.updated",
      "subscription_schedule.released", "subscription_schedule.canceled", "subscription_schedule.completed",
      "subscription_schedule.aborted",
    ]);
  });

  it.each(WEBHOOK_EVENTS)("%s syncs the customer", async (type) => {
    stripe.addSubscription({ customer });
    expect((await deliverSigned(eventBody(type))).status).toBe(200);
    expect(synced()).toBe(true);
    expect((await row()).status).toBe("active");
  });

  it("is only a prompt to ask: what Stripe says now is saved, not what the event says", async () => {
    stripe.addSubscription({ customer });
    await deliverSigned(eventBody("customer.subscription.deleted", { id: "sub_1", customer, status: "canceled" }));
    expect((await row()).status).toBe("active");
  });

  it("can have the customer expanded", async () => {
    const response = await deliverSigned(eventBody("invoice.paid", { customer: { id: customer, object: "customer" } }));
    expect(response.status).toBe(200);
    expect(synced()).toBe(true);
  });

  it.each([["null", { id: "in_1", customer: null }], ["missing", { id: "in_1" }]])(
    "is logged and accepted if the customer is %s", async (_, object) => {
      expect((await deliverSigned(eventBody("invoice.paid", object))).status).toBe(200);
      expect(stripe.calls).toEqual([]);
      expect(logs.text()).toContain("evt_1");
    });

  it("is logged and accepted if the customer isn't ours", async () => {
    expect((await deliverSigned(eventBody("invoice.paid", { customer: "cus_stranger" }))).status).toBe(200);
    expect(stripe.calls).toEqual([]);
    expect(logs.text()).toContain("cus_stranger");
  });

  it("is accepted and ignored if its type isn't one we use", async () => {
    expect((await deliverSigned(eventBody("customer.updated"))).status).toBe(200);
    expect(stripe.calls).toEqual([]);
  });

  it("doesn't look anyone up by cookie", async () => {
    const DB = {
      prepare: (sql: string) => {
        if (sql.includes("sessions")) throw new Error("No session should be read");
        return env.DB.prepare(sql);
      },
    } as unknown as D1Database;
    const response = await deliverSigned(eventBody("invoice.paid"), { env: { DB }, cookie });
    expect(response.status).toBe(200);
    expect(synced()).toBe(true);
  });
});

describe("a request that can't be trusted", () => {
  const body = () => eventBody("customer.subscription.updated");
  it.each<[string, () => Promise<[string, string?]>]>([
    ["no signature", async () => [body()]],
    ["an empty signature", async () => [body(), ""]],
    ["nonsense for a signature", async () => [body(), "nonsense"]],
    ["the wrong secret", async () => [body(), await sign(body(), { secret: "whsec_other" })]],
    ["a body changed after signing", async () => [body().replace("evt_1", "evt_2"), await sign(body())]],
    ["a signature 10 minutes old", async () => [body(), await sign(body(), { timestamp: Math.floor(Date.now() / 1000) - 600 })]],
  ])("with %s gets a 400 that says nothing, and no call to Stripe", async (_, make) => {
    stripe.addSubscription({ customer });
    const [sent, signature] = await make();
    const response = await deliver(sent, signature);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Bad request");
    expect(stripe.calls).toEqual([]);
    expect((await row()).status).toBeNull();
    expect(logs.error).toHaveBeenCalledOnce();
    for (const secret of [customer, "evt_", "whsec", "v1="]) expect(logs.text()).not.toContain(secret);
    expect(logs.text()).not.toContain("snapshot");
  });

  it.each([
    ["a thin event", JSON.stringify({ id: "evt_1", object: "v2.core.event", type: "v1.invoice.paid" })],
    ["something that isn't JSON", "evt_1"],
  ])("because it's %s, though signed, gets a 400 and tells the owner what to choose in Stripe", async (_, body) => {
    const signature = await sign(body);
    const response = await deliver(body, signature);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Bad request");
    expect(stripe.calls).toEqual([]);
    expect(logs.error).toHaveBeenCalledOnce();
    expect(logs.text()).toContain("Choose snapshot events");
    for (const secret of ["evt_1", "whsec", signature]) expect(logs.text()).not.toContain(secret);
  });
});

describe("when it can't be handled", () => {
  it("gets a 500 if Stripe fails, so Stripe sends it again", async () => {
    stripe.addSubscription({ customer });
    stripe.fail("/v1/subscriptions", 500);
    const body = eventBody("invoice.payment_failed", { customer, customer_email: "mia@example.com" });
    const signature = await sign(body);
    const response = await deliver(body, signature);
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Something went wrong");
    expect((await row()).status).toBeNull();
    // One quick retry only: Stripe does the rest.
    expect(stripe.calls).toHaveLength(2);
    expect(logs.text()).toContain("evt_1");
    for (const secret of ["@", "whsec", signature, body]) expect(logs.text()).not.toContain(secret);
  });

  it.each([
    ["without a webhook secret", { STRIPE_WEBHOOK_SECRET: "" }, null],
    ["without a Stripe key", { STRIPE_SECRET_KEY: "" }, null],
    ["with a problem, which is logged", { SITE_URL: "" }, "SITE_URL isn't set, so emails couldn't link back to the site."],
  ])("gets a 503 while sales are off (%s), whatever its signature", async (_, off, problem) => {
    const body = eventBody("invoice.paid");
    for (const signature of [await sign(body), undefined]) {
      logs.error.mockClear();
      const response = await deliver(body, signature, { env: off });
      expect(response.status).toBe(503);
      expect(await response.text()).toBe("Not available");
      if (problem) expect(logs.text()).toContain(problem);
      else expect(logs.text()).toBe("");
    }
    expect(stripe.calls).toEqual([]);
  });
});

describe("a checkout from outside the launch countries", () => {
  const checkout = (customer_details: unknown) =>
    eventBody("checkout.session.completed", { id: "cs_test_1", customer, customer_details });
  const details = (country: string | null) =>
    ({ name: "Mia Chen", email: "mia@example.com", address: { country, line1: "1 Rue Cler", postal_code: "75007" } });

  it("is synced, and logged for the owner with nothing personal", async () => {
    stripe.addSubscription({ customer });
    expect((await deliverSigned(checkout(details("FR")))).status).toBe(200);
    expect((await row()).status).toBe("active");
    expect(logs.warn).toHaveBeenCalledOnce();
    for (const part of ["FR", "cs_test_1", customer]) expect(logs.text()).toContain(part);
    for (const personal of ["Mia", "@", "Rue", "75007"]) expect(logs.text()).not.toContain(personal);
  });

  it.each([
    ["a launch country", details("AU")], ["another launch country", details("SG")], ["no country", details(null)],
    ["no address", { address: null }], ["no details", null],
  ])("isn't what one with %s is", async (_, customer_details) => {
    expect((await deliverSigned(checkout(customer_details))).status).toBe(200);
    expect(logs.text()).toBe("");
  });
});

/** Posts to a full address with no Origin. Gives the address the worker saw and the status it answered. */
async function reachedAs(address: string, override?: string) {
  const request = new Request<unknown, IncomingRequestCfProperties>(address, { method: "POST" });
  if (override) Object.defineProperty(request, "url", { value: override });
  const ctx = createExecutionContext();
  const { status } = await worker.fetch!(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return { url: request.url, status };
}

describe("the origin check", () => {
  it.each(["/stripe/webhook/extra", "/stripe/webhook/", "/Stripe/Webhook", "/stripe", "/logout"])(
    "still covers POST %s", async (path) => {
      expect((await send(path, { method: "POST" }, {})).status).toBe(403);
    });

  // Written with the origin, because on their own "//stripe" would be read as another site.
  it.each(["/stripe%2Fwebhook", "//stripe/webhook"])("still covers POST %s, which arrives as written", async (path) => {
    const reached = await reachedAs(ORIGIN + path);
    expect(reached).toMatchObject({ url: ORIGIN + path, status: 403 });
  });

  it("still covers POST /stripe/webhook/../../logout, tidied to /logout or not", async () => {
    const url = `${ORIGIN}/stripe/webhook/../../logout`;
    expect(await reachedAs(url)).toMatchObject({ url: `${ORIGIN}/logout`, status: 403 });
    // Request always tidies ".." away, so the address is put back by hand.
    expect(await reachedAs(url, url)).toMatchObject({ url, status: 403 });
  });

  it.each(["PUT", "PATCH", "DELETE"])("still covers %s /stripe/webhook", async (method) => {
    expect((await send("/stripe/webhook", { method }, {})).status).toBe(403);
  });

  it("still lets this site's forms through", async () => {
    expect((await post("/logout", {}, { cookie })).status).toBe(303);
  });
});
