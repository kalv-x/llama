import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { keyProblem, setUpStripe, testClockCheckout } from "../scripts/stripe-catalog";
import { COUNTRIES, type Currency, type PlanName } from "../src/config";
import { findPrice, membersOn, publishableKey, SANDBOX_ONLINE, salesOn, salesProblem, siteUrl, stripeFor } from "../src/stripe";
import { fakeStripe } from "./fake-stripe";
import { changeLegal, get } from "./helpers";

const live = { ...env, STRIPE_SECRET_KEY: "sk_live_x", STRIPE_PUBLISHABLE_KEY: "pk_live_x" };

describe("whether sales are on", () => {
  // So that a live key stays one that can't sell, even once the real pages are final.
  beforeEach(() => changeLegal({ placeholder: true }));

  it("is off until both secrets are set", () => {
    expect(salesOn({ ...env, STRIPE_SECRET_KEY: undefined })).toBe(false);
    expect(salesOn({ ...env, STRIPE_WEBHOOK_SECRET: undefined })).toBe(false);
    expect(salesOn(env)).toBe(true);
  });
  it("doesn't call a missing secret a problem", () => {
    expect(salesProblem({ ...env, STRIPE_SECRET_KEY: undefined, SITE_URL: undefined })).toBeNull();
    expect(salesProblem({ ...live, STRIPE_WEBHOOK_SECRET: undefined, SHOW_CODES: "true" })).toBeNull();
  });
  it.each(["sk_live_x", "rk_live_x"])("refuses live key %s where anyone can sign in as anyone", (key) => {
    expect(salesProblem({ ...live, STRIPE_SECRET_KEY: key, SHOW_CODES: "true" })).toContain("SHOW_CODES");
    expect(salesProblem({ ...live, STRIPE_SECRET_KEY: key, DEV_MODE: "true" })).toContain("your own computer");
    expect(salesOn({ ...live, STRIPE_SECRET_KEY: key, SHOW_CODES: "true" })).toBe(false);
  });
  // A key pasted with a space in front must not get past the checks for live ones, nor one of a kind Llama doesn't know.
  it.each([" sk_live_HUSH", "\tsk_live_HUSH", "\nrk_live_HUSH", "sk_live_HUSH ", "rk_live_HUSH\t", "sk_HUSH", "SK_LIVE_HUSH",
    "sk_org_live_HUSH", " sk_test_HUSH", "\trk_test_HUSH", "nonsense_HUSH", " "])("treats %j as a live key, and doesn't repeat it", (key) => {
    const settings = { ...live, STRIPE_SECRET_KEY: key };
    const problems = [
      salesProblem(settings), salesProblem({ ...settings, SHOW_CODES: "true" }), salesProblem({ ...settings, DEV_MODE: "true" }),
      salesProblem({ ...settings, STRIPE_PUBLISHABLE_KEY: "pk_test_HUSH" }),
    ];
    for (const [i, part] of ["terms", "SHOW_CODES", "your own computer", "STRIPE_PUBLISHABLE_KEY"].entries()) expect(problems[i]).toContain(part);
    expect(problems.join()).not.toContain("HUSH");
    expect([membersOn(settings), salesOn(settings)]).toEqual([true, false]);
    for (const unsafe of [{ SHOW_CODES: "true" }, { DEV_MODE: "true" }]) expect(membersOn({ ...settings, ...unsafe })).toBe(false);
  });
  it.each(["sk_test_x", "rk_test_x", "sk_test_x ", "rk_test_x\t"])("still sells with sandbox key %j", (key) => {
    for (const more of [{}, { SHOW_CODES: "true" }, { DEV_MODE: "true" }]) {
      expect(salesOn({ ...env, STRIPE_SECRET_KEY: key, ...more })).toBe(true);
    }
  });
  it.each(["pk_x_HUSH", "pk_HUSH", " pk_live_HUSH", "\tpk_live_HUSH", " pk_test_HUSH", "PK_LIVE_HUSH"])(
    "refuses publishable key %j with either kind of secret key", (key) => {
      for (const settings of [env, live]) {
        expect(publishableKey({ ...settings, STRIPE_PUBLISHABLE_KEY: key })).toBeUndefined();
        const problem = salesProblem({ ...settings, STRIPE_PUBLISHABLE_KEY: key });
        expect(problem).toContain("STRIPE_PUBLISHABLE_KEY");
        expect(problem).not.toContain(key.trim());
      }
    });
  it("refuses a live key while the legal pages are placeholders", () => {
    expect(salesProblem(live)).toContain("terms");
  });
  it("needs the site's address, for links in emails", () => {
    expect(salesProblem({ ...env, SITE_URL: undefined })).toContain("SITE_URL");
    expect(salesProblem({ ...env, SITE_URL: undefined, DEV_MODE: "true" })).toBeNull();
  });
  it.each(["sk_test_x", "sk_live_x", "whsec_x", "nonsense", " pk_test_x"])(
    "refuses %s as the publishable key, and doesn't repeat it", (key) => {
      const problem = salesProblem({ ...env, STRIPE_PUBLISHABLE_KEY: key });
      expect(problem).toContain("STRIPE_PUBLISHABLE_KEY");
      expect(problem).not.toContain(key);
    });
  it.each([["sk_test_x", "pk_live_x"], ["rk_test_x", "pk_live_x"], ["sk_live_x", "pk_test_x"], ["rk_live_x", "pk_test_x"]])(
    "refuses %s with %s", (secret, publishable) => {
      expect(salesProblem({ ...env, STRIPE_SECRET_KEY: secret, STRIPE_PUBLISHABLE_KEY: publishable })).toContain("STRIPE_PUBLISHABLE_KEY");
    });
  it("gives browsers a publishable key only if it's the right one", () => {
    expect(publishableKey(env)).toBe("pk_test_fake");
    // Closing new sales, for any reason, changes nothing about it.
    expect(publishableKey({ ...env, PREMIUM_SALES: "closed", SITE_URL: undefined })).toBe("pk_test_fake");
    expect(publishableKey(live)).toBe("pk_live_x");
    for (const key of [undefined, "", "sk_test_x", "sk_live_x", "whsec_x", "pk_live_x", " pk_test_x"]) {
      expect(publishableKey({ ...env, STRIPE_PUBLISHABLE_KEY: key })).toBeUndefined();
    }
    expect(publishableKey({ ...live, STRIPE_PUBLISHABLE_KEY: "pk_test_x" })).toBeUndefined();
  });
  it("doesn't need a publishable key", () => {
    for (const key of [undefined, ""]) expect(salesOn({ ...env, STRIPE_PUBLISHABLE_KEY: key })).toBe(true);
    expect(salesProblem(live)).toContain("terms");
  });
  it("keeps members on where only new sales have a problem", () => {
    const closed = [
      { ...env, PREMIUM_SALES: "closed" }, { ...env, SITE_URL: undefined },
      { ...env, STRIPE_PUBLISHABLE_KEY: "sk_test_x" }, live,
    ];
    for (const settings of closed) expect([membersOn(settings), salesOn(settings)]).toEqual([true, false]);
  });
  it("turns members off without both secrets, or with a live key that isn't safe", () => {
    expect(membersOn({ ...env, STRIPE_SECRET_KEY: undefined })).toBe(false);
    expect(membersOn({ ...env, STRIPE_WEBHOOK_SECRET: undefined })).toBe(false);
    for (const key of ["sk_live_x", "rk_live_x"]) {
      expect(membersOn({ ...live, STRIPE_SECRET_KEY: key, SHOW_CODES: "true" })).toBe(false);
      expect(membersOn({ ...live, STRIPE_SECRET_KEY: key, DEV_MODE: "true" })).toBe(false);
    }
    expect(membersOn({ ...env, SHOW_CODES: "true", DEV_MODE: "true" })).toBe(true);
  });
  it("gives the reason members are off ahead of any other", () => {
    expect(salesProblem({ ...live, SHOW_CODES: "true", STRIPE_PUBLISHABLE_KEY: "pk_test_x" })).toContain("SHOW_CODES");
  });
  it("knows the site's address", () => {
    expect(siteUrl(env)).toBe("https://llama.test");
    expect(siteUrl({ ...env, SITE_URL: "https://llama.test/" })).toBe("https://llama.test");
    // Whatever wrangler.jsonc says, so that an email from your own computer never leads to the live site.
    for (const SITE_URL of [undefined, "", "https://llama.test"]) {
      expect(siteUrl({ ...env, SITE_URL, DEV_MODE: "true" })).toBe("http://localhost:8787");
    }
    expect(() => siteUrl({ ...env, SITE_URL: undefined })).toThrow("SITE_URL");
  });
});

describe("waiting for Stripe", () => {
  it("stops after 20 seconds a try, as a lost answer and not a refusal", async () => {
    const stripe = fakeStripe(), held = stripe.holdNextRequest("GET /v1/prices");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    let error: unknown;
    const asked = findPrice(stripeFor(env, 0), "yearly", "aud").catch((e) => (error = e));
    await held.sent;
    await vi.advanceTimersByTimeAsync(19_900);
    expect(error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    await asked;
    expect(error).toMatchObject({ type: "StripeConnectionError", statusCode: undefined });
  });
});

describe("sandbox keys on a site that is online", () => {
  const warnings = async (path: string, changes: Partial<typeof env>) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fakeStripe();
    await get(path, { env: changes });
    const { calls } = warn.mock;
    warn.mockRestore();
    return calls.filter(([text]) => text === SANDBOX_ONLINE).length;
  };

  it.each(["/", "/premium", "/account"])("are warned of once for %s", async (path) => {
    expect(await warnings(path, {})).toBe(1);
    expect(await warnings(path, { STRIPE_SECRET_KEY: "rk_test_x", SHOW_CODES: "true" })).toBe(1);
  });

  it.each<[string, Partial<typeof env>]>([
    ["on your own computer", { DEV_MODE: "true" }], ["with live keys", { STRIPE_SECRET_KEY: "sk_live_x" }], ["without keys", { STRIPE_SECRET_KEY: "" }],
  ])("aren't %s", async (_, changes) => {
    expect(await warnings("/premium", changes)).toBe(0);
  });
});

describe("prices", () => {
  it("finds the amount in the customer's currency", async () => {
    const stripe = fakeStripe();
    expect(await findPrice(stripeFor(env), "yearly", "nzd")).toMatchObject({ amount: 7500 });
    const [call] = stripe.calls;
    expect([call.method, call.path]).toEqual(["GET", "/v1/prices"]);
    expect(Object.fromEntries(call.params)).toMatchObject({
      "lookup_keys[0]": "premium_yearly", active: "true", "expand[0]": "data.currency_options",
    });
  });
  it("matches COUNTRIES in every currency", async () => {
    fakeStripe();
    for (const country of Object.values(COUNTRIES)) {
      for (const plan of ["monthly", "yearly"] as PlanName[]) {
        expect(await findPrice(stripeFor(env), plan, country.currency)).toEqual({ id: `price_${plan}`, amount: country[plan] });
      }
    }
  });
  it.each<[string, (s: ReturnType<typeof fakeStripe>) => void]>([
    ["is missing", (s) => void (s.prices.length = 0)],
    ["is archived", (s) => void (s.prices[0].active = false)],
    ["adds tax on top", (s) => void (s.prices[0].currency_options.aud.tax_behavior = "exclusive")],
    ["bills at the wrong interval", (s) => void (s.prices[0].recurring.interval = "week")],
    ["bills every few months", (s) => void (s.prices[0].recurring.interval_count = 3)],
    ["lacks the currency", (s) => void delete s.prices[0].currency_options.aud],
  ])("gives nothing when the price %s", async (_, spoil) => {
    spoil(fakeStripe());
    expect(await findPrice(stripeFor(env), "monthly", "aud" as Currency)).toBeNull();
  });
});

describe("setting up Stripe", () => {
  const emptyAccount = () => {
    const stripe = fakeStripe();
    stripe.products.length = stripe.prices.length = 0;
    return stripe;
  };
  const posts = (stripe: ReturnType<typeof fakeStripe>) => stripe.calls.filter((c) => c.method === "POST");
  const run = () => setUpStripe(stripeFor(env), () => {});

  it("creates the product and both prices, and nothing else", async () => {
    const stripe = emptyAccount();
    await run();
    expect(posts(stripe).map((c) => c.path)).toEqual(["/v1/products", "/v1/prices", "/v1/prices"]);
    const [product, monthly, yearly] = posts(stripe).map((c) => Object.fromEntries(c.params));
    expect(product).toEqual({ name: "Llama Premium", tax_code: "txcd_10103000" });
    const productId = stripe.products[0].id;
    for (const [price, plan, interval] of [[monthly, "monthly", "month"], [yearly, "yearly", "year"]] as const) {
      expect(price).toEqual({
        product: productId, lookup_key: `premium_${plan}`, transfer_lookup_key: "true", currency: "aud", tax_behavior: "inclusive",
        unit_amount: String(COUNTRIES.AU[plan]), "recurring[interval]": interval,
        "currency_options[nzd][unit_amount]": String(COUNTRIES.NZ[plan]),
        "currency_options[nzd][tax_behavior]": "inclusive",
        "currency_options[sgd][unit_amount]": String(COUNTRIES.SG[plan]),
        "currency_options[sgd][tax_behavior]": "inclusive",
      });
    }
    expect(await findPrice(stripeFor(env), "monthly", "sgd")).toMatchObject({ amount: 1000 });
  });

  it("creates nothing the second time", async () => {
    const stripe = emptyAccount();
    await run();
    stripe.calls.length = 0;
    await run();
    expect(posts(stripe)).toEqual([]);
  });

  it("finishes a run that stopped part way, without a second product", async () => {
    const stripe = emptyAccount();
    await run();
    stripe.prices.length = 0; // as if it stopped after the product
    await run();
    expect([stripe.products.length, stripe.prices.length]).toEqual([1, 2]);
  });

  it.each(["aud", "nzd", "sgd"])("changes nothing when a price's %s amount differs from COUNTRIES", async (currency) => {
    const stripe = fakeStripe();
    stripe.prices[1].currency_options[currency].unit_amount = 4900;
    await expect(run()).rejects.toThrow(new RegExp(`Nothing was changed.*premium_yearly: 4900 ${currency}`));
    expect(posts(stripe)).toEqual([]);
  });

  it("changes nothing when an existing price adds tax on top", async () => {
    const stripe = fakeStripe();
    stripe.prices.splice(0, 1);
    stripe.prices[0].currency_options.nzd.tax_behavior = "exclusive";
    await expect(run()).rejects.toThrow("Nothing was changed");
    expect(posts(stripe)).toEqual([]);
  });

  it("replaces a price that has been archived", async () => {
    const stripe = emptyAccount();
    await run();
    stripe.prices[1].active = false;
    stripe.calls.length = 0;
    await run();
    expect(posts(stripe).map((c) => c.path)).toEqual(["/v1/prices"]);
    expect(stripe.prices[2]).toMatchObject({ lookup_key: "premium_yearly", active: true });
    expect(stripe.prices[1].lookup_key).toBeNull();
  });

  it("leaves portal configurations from earlier versions alone", async () => {
    const lines: string[] = [];
    for (const account of [emptyAccount, fakeStripe]) {
      const stripe = account();
      await setUpStripe(stripeFor(env), (line) => lines.push(line));
      expect(stripe.calls.length).toBeGreaterThan(0);
      expect(stripe.calls.filter((c) => c.path.includes("billing_portal"))).toEqual([]);
    }
    expect(lines.join()).not.toMatch(/portal/i);
  });

  it("sends a test-clock Checkout with the site's choices", async () => {
    const stripe = fakeStripe();
    expect(await testClockCheckout(stripeFor(env))).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    const [clock, customer, session] = posts(stripe).map((c) => Object.fromEntries(c.params));
    expect(Number(clock.frozen_time)).toBeCloseTo(Date.now() / 1000, -2);
    expect(customer).toEqual({ email: "test-clock@example.com", test_clock: stripe.testClocks[0].id });
    expect(session).toEqual({
      mode: "subscription", customer: stripe.customers[0].id, currency: "aud",
      "line_items[0][price]": "price_yearly", "line_items[0][quantity]": "1",
      "allowed_payment_method_types[0]": "card", "allowed_payment_method_types[1]": "link",
      "adaptive_pricing[enabled]": "false", billing_address_collection: "auto",
      payment_method_collection: "always", "subscription_data[trial_period_days]": "7",
      "subscription_data[billing_mode][type]": "flexible", success_url: "https://example.com/",
      "customer_update[address]": "auto", "customer_update[name]": "auto",
    });
  });

  it("only uses a live key when told to, and then no other", () => {
    for (const key of ["sk_live_x", "rk_live_x"]) {
      expect(keyProblem(key, false)).toContain("live");
      expect(keyProblem(key, true)).toBeNull();
    }
    for (const key of ["sk_test_x", "rk_test_x"]) {
      expect(keyProblem(key, false)).toBeNull();
      // Otherwise the owner would think that their real account had been set up.
      expect(keyProblem(key, true)).toMatch(/is a sandbox key, so nothing was done.*real account/);
    }
    for (const key of ["pk_test_x", "whsec_x", "sk_x", " sk_test_x", "something"]) {
      for (const live of [false, true]) {
        expect(keyProblem(key, live)).toContain("nothing was done");
        expect(keyProblem(key, live)).not.toContain(key);
      }
    }
    expect(keyProblem(undefined, true)).toContain("STRIPE_SECRET_KEY");
    expect(keyProblem("sk_live_x", false)).not.toContain("sk_live_x");
  });
});

describe("the fake", () => {
  it("only shows currency_options when asked", async () => {
    fakeStripe();
    const stripe = stripeFor(env);
    expect((await stripe.prices.retrieve("price_yearly")).currency_options).toBeUndefined();
    expect((await stripe.prices.retrieve("price_yearly", { expand: ["currency_options"] })).currency_options)
      .toMatchObject({ aud: { unit_amount: 5900 }, sgd: { unit_amount: 5000 } });
  });
  it("keeps a lookup key on an archived price until it is transferred", async () => {
    const fake = fakeStripe();
    fake.prices[0].active = false;
    const make = (transfer: boolean) => stripeFor(env, 0).prices.create({
      product: "prod_llama", currency: "aud", unit_amount: 1200, lookup_key: "premium_monthly",
      recurring: { interval: "month" }, transfer_lookup_key: transfer,
    });
    await expect(make(false)).rejects.toMatchObject({ statusCode: 400 });
    await make(true);
    expect(fake.prices[0].lookup_key).toBeNull();
  });
  it("won't expire a session that isn't open", async () => {
    fakeStripe();
    const stripe = stripeFor(env, 0);
    const { id: customer } = await stripe.customers.create({});
    const session = await stripe.checkout.sessions.create({ mode: "subscription", customer });
    expect((await stripe.checkout.sessions.expire(session.id)).status).toBe("expired");
    await expect(stripe.checkout.sessions.expire(session.id)).rejects.toMatchObject({ statusCode: 400 });
  });
  it("lists a customer's subscriptions with their schedules", async () => {
    const stripe = fakeStripe();
    stripe.schedules.push({ id: "sub_sched_1", object: "subscription_schedule", status: "active" });
    const [{ id: a }, { id: b }] = [await stripeFor(env).customers.create({}), await stripeFor(env).customers.create({})];
    stripe.addSubscription({ customer: a, currency: "nzd", schedule: "sub_sched_1" });
    stripe.addSubscription({ customer: b });
    const { data } = await stripeFor(env).subscriptions.list({ customer: a, status: "all", expand: ["data.schedule"] });
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ currency: "nzd", status: "active", schedule: { id: "sub_sched_1" } });
    expect(data[0].items.data[0].price.unit_amount).toBe(5900); // the default currency, as Stripe shows it
  });
  it("repeats its answer for a repeated idempotency key", async () => {
    const stripe = fakeStripe();
    const make = () => stripeFor(env).customers.create({ email: "a@example.com" }, { idempotencyKey: "k" });
    const [a, b] = await Promise.all([make(), make()]);
    expect(a.id).toBe(b.id);
    expect(stripe.customers).toHaveLength(1);
    expect(stripe.calls.map((c) => c.idempotencyKey)).toEqual(["k", "k"]);
  });
  it("fails on request, and captures emails", async () => {
    const stripe = fakeStripe();
    stripe.fail(/prices/, 500, 1);
    await expect(findPrice(stripeFor(env, 0), "monthly", "aud")).rejects.toThrow();
    expect(await findPrice(stripeFor(env, 0), "monthly", "aud")).not.toBeNull();
    await fetch("https://api.resend.com/emails", {
      method: "POST", body: JSON.stringify({ to: "a@example.com", subject: "Hi", text: "Hello" }),
    });
    expect(stripe.emails).toEqual([{ to: "a@example.com", subject: "Hi", text: "Hello" }]);
    await expect(fetch("https://example.com/")).rejects.toThrow("example.com");
  });
});

// No fake here: this is what a test that forgets one gets.
it("can't reach a real service", async () => {
  const response = await fetch("https://api.stripe.com/v1/customers");
  expect(response.status).toBe(599);
  expect(await response.text()).toContain("Blocked in tests");
  await expect(stripeFor(env, 0).customers.create({})).rejects.toThrow("Blocked in tests");
});
