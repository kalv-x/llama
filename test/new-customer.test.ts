import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { fakeStripe } from "./fake-stripe";
import { ensureCustomer, syncCustomer } from "../src/billing";
import { get, post, resetDb, signIn } from "./helpers";

const DEV = { DEV_MODE: "true" };
const BUTTON = 'action="/dev/new-customer"';
const users = async () => (await env.DB.prepare("SELECT email FROM users").all<{ email: string }>()).results.map((u) => u.email);

beforeEach(resetDb);

describe("testing as a new customer", () => {
  it("signs in as someone who has never subscribed, and shows them the offer", async () => {
    fakeStripe();
    const mia = await signIn();
    const response = await post("/dev/new-customer", {}, { cookie: mia.cookie, env: DEV });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/premium");

    const cookie = response.headers.get("set-cookie")!.split(";")[0];
    const premium = await (await get("/premium", { cookie, env: DEV })).text();
    expect(premium).toContain("Start 7-day free trial");
    expect((await users()).filter((email) => /^test-[0-9a-f]{8}@example\.com$/.test(email))).toHaveLength(1);
    // Whoever was signed in here before isn't any more.
    expect((await get("/account", { cookie: mia.cookie, env: DEV })).headers.get("location")).toContain("/login");
  });

  it("makes a different person each time", async () => {
    await post("/dev/new-customer", {}, { env: DEV });
    await post("/dev/new-customer", {}, { env: DEV });
    expect(new Set(await users()).size).toBe(2);
  });

  it("is offered on every page during development", async () => {
    for (const path of ["/", "/premium"]) expect(await (await get(path, { env: DEV })).text()).toContain(BUTTON);
  });

  it.each([["the live site", {}], ["a test site online", { SHOW_CODES: "true" }]])("doesn't exist on %s", async (_, settings) => {
    expect((await post("/dev/new-customer", {}, { env: settings })).status).toBe(404);
    expect(await users()).toEqual([]);
    expect(await (await get("/premium", { env: settings })).text()).not.toContain(BUTTON);
  });

  it("isn't offered while Premium isn't sold", async () => {
    expect(await (await get("/premium", { env: { ...DEV, STRIPE_SECRET_KEY: "" } })).text()).not.toContain(BUTTON);
  });

  it("can't be set off by another site", async () => {
    expect((await post("/dev/new-customer", {}, { env: DEV, headers: { origin: "https://evil.test" } })).status).toBe(403);
  });
});

describe("ending the subscription while testing", () => {
  const END = 'action="/dev/end-subscription"';

  it("ends it at once, so the same person can buy again without a trial", async () => {
    const stripe = fakeStripe();
    const { user, cookie } = await signIn();
    const customer = await ensureCustomer(env, user, "AU");
    stripe.addSubscription({ customer, status: "trialing", trial_start: 1_798_500_000 });
    await syncCustomer(env, customer);

    const response = await post("/dev/end-subscription", {}, { cookie, env: DEV });
    expect(response.headers.get("location")).toBe("/premium");
    expect(stripe.subscriptions.map((s) => s.status)).toEqual(["canceled"]);
    const premium = await (await get("/premium", { cookie, env: DEV })).text();
    expect(premium).toContain("Subscribe");
    expect(premium).not.toContain("Start 7-day free trial");
  });

  it("does nothing for someone who has never subscribed", async () => {
    const stripe = fakeStripe();
    const { cookie } = await signIn();
    expect((await post("/dev/end-subscription", {}, { cookie, env: DEV })).headers.get("location")).toBe("/premium");
    expect(stripe.calls).toEqual([]);
  });

  it("is only offered to someone signed in", async () => {
    const { cookie } = await signIn();
    expect(await (await get("/premium", { cookie, env: DEV })).text()).toContain(END);
    expect(await (await get("/premium", { env: DEV })).text()).not.toContain(END);
  });

  it.each([["the live site", {}], ["a test site online", { SHOW_CODES: "true" }]])("doesn't exist on %s", async (_, settings) => {
    const stripe = fakeStripe();
    const { user, cookie } = await signIn();
    stripe.addSubscription({ customer: await ensureCustomer(env, user, "AU"), status: "active" });
    expect((await post("/dev/end-subscription", {}, { cookie, env: settings })).status).toBe(404);
    expect(stripe.subscriptions[0].status).toBe("active");
    expect(await (await get("/premium", { cookie, env: settings })).text()).not.toContain(END);
  });

  it("never touches a live account", async () => {
    const stripe = fakeStripe();
    const { user, cookie } = await signIn();
    stripe.addSubscription({ customer: await ensureCustomer(env, user, "AU"), status: "active" });
    await post("/dev/end-subscription", {}, { cookie, env: { ...DEV, STRIPE_SECRET_KEY: "sk_live_x" } });
    expect(stripe.subscriptions[0].status).toBe("active");
  });
});
