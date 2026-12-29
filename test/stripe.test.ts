import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { keyProblem, setUpStripe, testClockCheckout } from "../scripts/stripe-catalog";
import { COUNTRIES, type Currency, type PlanName } from "../src/config";
import { LEGAL } from "../src/legal";
import { findPrice, membersOn, portalConfig, salesOn, salesProblem, siteUrl, stripeFor } from "../src/stripe";
import { fakeStripe } from "./fake-stripe";

const live = { ...env, STRIPE_SECRET_KEY: "sk_live_x", STRIPE_PUBLISHABLE_KEY: "pk_live_x" };

describe("whether sales are on", () => {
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
  it("refuses a live key while the legal pages are empty", () => {
    expect(salesProblem(live)).toContain("terms");
    expect(Object.values(LEGAL).map((page) => page.text)).toEqual([null, null, null]);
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
    expect(siteUrl({ ...env, SITE_URL: undefined, DEV_MODE: "true" })).toBe("http://localhost:8787");
    expect(() => siteUrl({ ...env, SITE_URL: undefined })).toThrow("SITE_URL");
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
  it("finds each portal configuration, and says when one is missing", async () => {
    const stripe = fakeStripe();
    expect(await portalConfig(stripeFor(env), "manage")).toBe("bpc_manage");
    expect(await portalConfig(stripeFor(env), "cancel_now")).toBe("bpc_cancel_now");
    stripe.configurations.length = 0;
    await expect(portalConfig(stripeFor(env), "manage")).rejects.toThrow("stripe-setup");
  });
});

describe("setting up Stripe", () => {
  const emptyAccount = () => {
    const stripe = fakeStripe();
    stripe.products.length = stripe.prices.length = stripe.configurations.length = 0;
    return stripe;
  };
  const posts = (stripe: ReturnType<typeof fakeStripe>) => stripe.calls.filter((c) => c.method === "POST");
  const run = () => setUpStripe(stripeFor(env), () => {});

  it("creates the product, both prices and both portal configurations", async () => {
    const stripe = emptyAccount();
    await run();
    expect(posts(stripe).map((c) => c.path)).toEqual([
      "/v1/products", "/v1/prices", "/v1/prices",
      "/v1/billing_portal/configurations", "/v1/billing_portal/configurations",
    ]);
    const [product, monthly, yearly, manage, cancelNow] = posts(stripe).map((c) => Object.fromEntries(c.params));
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
    expect(manage).toEqual({
      "metadata[llama_portal]": "manage",
      "features[payment_method_update][enabled]": "true",
      "features[invoice_history][enabled]": "true",
      "features[subscription_cancel][enabled]": "true",
      "features[subscription_cancel][mode]": "at_period_end",
      "features[subscription_update][enabled]": "true",
      "features[subscription_update][default_allowed_updates][0]": "price",
      "features[subscription_update][products][0][product]": productId,
      "features[subscription_update][products][0][prices][0]": stripe.prices[0].id,
      "features[subscription_update][products][0][prices][1]": stripe.prices[1].id,
      "features[subscription_update][proration_behavior]": "always_invoice",
      "features[subscription_update][schedule_at_period_end][conditions][0][type]": "shortening_interval",
      "features[subscription_update][trial_update_behavior]": "continue_trial",
      // Flexible billing keeps the old billing date, so a switch to yearly has to ask for a new one.
      "features[subscription_update][billing_cycle_anchor]": "now",
    });
    expect(cancelNow).toEqual({
      "metadata[llama_portal]": "cancel_now",
      "features[subscription_cancel][enabled]": "true",
      "features[subscription_cancel][mode]": "immediately",
      "features[subscription_cancel][proration_behavior]": "none",
    });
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
    stripe.prices.length = stripe.configurations.length = 0; // as if it stopped after the product
    await run();
    expect([stripe.products.length, stripe.prices.length, stripe.configurations.length]).toEqual([1, 2, 2]);
  });

  it.each(["aud", "nzd", "sgd"])("changes nothing when a price's %s amount differs from COUNTRIES", async (currency) => {
    const stripe = fakeStripe();
    stripe.configurations.length = 0;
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

  const portalPrices = async () => {
    const { data } = await stripeFor(env).billingPortal.configurations.list(
      { expand: ["data.features.subscription_update.products"] });
    return data.find((c) => c.metadata?.llama_portal === "manage")!.features.subscription_update.products![0].prices;
  };

  it("points the portal at the new price after a price is replaced", async () => {
    const stripe = emptyAccount();
    await run();
    const [monthly, yearly] = stripe.prices.map((p) => p.id);
    stripe.prices[1].active = false;
    stripe.calls.length = 0;
    await run();
    const replacement = stripe.prices[2];
    expect(replacement).toMatchObject({ lookup_key: "premium_yearly", active: true });
    expect(stripe.prices[1].lookup_key).toBeNull();
    expect(await portalPrices()).toEqual([monthly, replacement.id]);
    expect(await portalPrices()).not.toContain(yearly);
    expect(posts(stripe).map((c) => c.path)).toEqual([
      "/v1/prices", `/v1/billing_portal/configurations/${stripe.configurations[0].id}`,
    ]);
    expect([...posts(stripe)[1].params.keys()]).toEqual([
      "features[subscription_update][products][0][product]",
      "features[subscription_update][products][0][prices][0]",
      "features[subscription_update][products][0][prices][1]",
    ]);
  });

  it("repairs a portal left on an old price by a run that stopped", async () => {
    const stripe = fakeStripe();
    stripe.configurations[0].features.subscription_update.products[0].prices = ["price_monthly", "price_old"];
    await run();
    expect(await portalPrices()).toEqual(["price_monthly", "price_yearly"]);
    expect(posts(stripe)).toHaveLength(1);
  });

  it.each([undefined, null, "unchanged"])("repairs a portal whose billing date is %s", async (anchor) => {
    const stripe = fakeStripe();
    stripe.configurations[0].features.subscription_update.billing_cycle_anchor = anchor;
    const lines: string[] = [];
    await setUpStripe(stripeFor(env), (line) => lines.push(line));
    expect(posts(stripe).map((c) => [c.path, Object.fromEntries(c.params)])).toEqual([[
      "/v1/billing_portal/configurations/bpc_manage",
      { "features[subscription_update][billing_cycle_anchor]": "now" },
    ]]);
    expect(stripe.configurations[0].features.subscription_update).toMatchObject({
      billing_cycle_anchor: "now", products: [{ prices: ["price_monthly", "price_yearly"] }],
    });
    expect(lines).toContain("Portal configuration: manage (bpc_manage), brought up to date");
  });

  it("repairs both in one update", async () => {
    const stripe = fakeStripe();
    const update = stripe.configurations[0].features.subscription_update;
    update.products[0].prices = ["price_monthly", "price_old"];
    delete update.billing_cycle_anchor;
    await run();
    expect(posts(stripe)).toHaveLength(1);
    expect([...posts(stripe)[0].params.keys()]).toHaveLength(4);
  });

  it("writes nothing when everything already matches, in any order", async () => {
    const stripe = fakeStripe();
    stripe.configurations[0].features.subscription_update.products[0].prices.reverse();
    await run();
    expect(posts(stripe)).toEqual([]);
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

  it("only uses a live key when told to", () => {
    for (const key of ["sk_live_x", "rk_live_x"]) {
      expect(keyProblem(key, false)).toContain("live");
      expect(keyProblem(key, true)).toBeNull();
    }
    for (const key of ["sk_test_x", "rk_test_x"]) {
      expect(keyProblem(key, false)).toBeNull();
      expect(keyProblem(key, true)).toBeNull();
    }
    for (const key of ["pk_test_x", "whsec_x", "sk_x", " sk_test_x", "something"]) {
      for (const allowLive of [false, true]) {
        expect(keyProblem(key, allowLive)).toContain("nothing was done");
        expect(keyProblem(key, allowLive)).not.toContain(key);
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
  it("leaves the portal's products out unless asked", async () => {
    fakeStripe();
    const { data } = await stripeFor(env).billingPortal.configurations.list();
    expect(data.map((c) => c.features?.subscription_update?.products)).toEqual([undefined, undefined]);
  });
  it("won't expire a session that isn't open", async () => {
    fakeStripe();
    const stripe = stripeFor(env, 0);
    const session = await stripe.checkout.sessions.create({ mode: "subscription", customer: "cus_x" });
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
