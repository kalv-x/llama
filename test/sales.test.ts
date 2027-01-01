import { env } from "cloudflare:workers";
import Stripe from "stripe";
import { beforeEach, describe, expect, it } from "vitest";
import type { User } from "../src/auth";
import { getBilling, syncCustomer } from "../src/billing";
import { offerTerms } from "../src/checkout";
import type { Env } from "../src/config";
import { blankPlan } from "../src/planner";
import { addTrip } from "../src/trips";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import {
  catchLogs, changeLegal, ensureCustomer, get, NOW, ORIGIN, post, readPage, resetDb, send, signIn, stopClock, subscribe,
} from "./helpers";

const CLOSED_TEXT = "Premium isn't open to new members right now.";
const CHECKING_TEXT = "We're still checking an earlier payment. If it went through, Premium will appear shortly.";
const POLICY = "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; "
  + "form-action 'self' https://checkout.stripe.com https://invoice.stripe.com";
const LIVE = { STRIPE_SECRET_KEY: "sk_live_x", STRIPE_PUBLISHABLE_KEY: "pk_live_x" };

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
  // So that a live key stays one that can't sell, even once the real pages are final.
  changeLegal({ placeholder: true });
});

/** Posts an event as Stripe does, signed. */
async function deliver(customer: string, o: Partial<Env> = {}) {
  const body = JSON.stringify({ id: "evt_1", object: "event", type: "invoice.paid", data: { object: { id: "in_1", customer } } });
  const signature = await new Stripe("sk_test_fake").webhooks
    .generateTestHeaderStringAsync({ payload: body, secret: env.STRIPE_WEBHOOK_SECRET! });
  return send("/stripe/webhook", { method: "POST", body, headers: { "stripe-signature": signature } }, { env: o });
}

/** Each way new sales can be closed while members carry on, and what the log says about it. */
const CLOSURES: [string, Partial<Env>, string | null][] = [
  ["PREMIUM_SALES is closed", { PREMIUM_SALES: "closed" }, null],
  ["SITE_URL is missing", { PREMIUM_SALES: "open", SITE_URL: undefined }, "SITE_URL"],
  ["the publishable key is a secret key", { PREMIUM_SALES: "open", STRIPE_PUBLISHABLE_KEY: "sk_test_oops" }, "STRIPE_PUBLISHABLE_KEY"],
  ["a live key has only placeholder legal pages", { PREMIUM_SALES: "open", ...LIVE }, "terms"],
  ["a live key was pasted with a space in front", { PREMIUM_SALES: "open", ...LIVE, STRIPE_SECRET_KEY: " sk_live_x" }, "terms"],
];

describe.each(CLOSURES)("while %s", (_, closed, reason) => {
  const o = (who?: string) => ({ cookie: who, env: closed });
  const expectReason = () => {
    if (reason) expect(logs.text()).toContain(reason);
    else expect(logs.text()).toBe("");
    expect(logs.text()).not.toMatch(/[sp]k_(live|test)_\w/); // No part of a key.
  };

  describe("someone without a membership", () => {
    it.each(["/premium", "/premium?feature=route&country=NZ&plan=monthly&pay=1&problem=checkout", "/premium?problem=checking"])(
      "is told at %s that it isn't open, and offered nothing", async (path) => {
        for (const who of [undefined, cookie]) {
          logs.warn.mockClear();
          const response = await get(path, o(who));
          expect(response.status).toBe(200);
          expect(response.headers.get("content-security-policy")).toBe(POLICY);
          expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
          const html = (await response.text()).replaceAll("&#39;", "'");
          const main = html.match(/<main.*<\/main>/s)![0];
          expect(main).toContain(CLOSED_TEXT);
          expect(main).toContain("Directions in Google Maps</li>");
          expect(main).not.toMatch(/<form|<input|<select|<button|\$\d/);
          expect(main.includes('role="alert"')).toBe(path.endsWith("problem=checking"));
          expect(main.includes(CHECKING_TEXT)).toBe(path.endsWith("problem=checking"));
          for (const part of ["js.stripe.com", "pay.js", "data-pay", "pk_", "sk_", "coming soon"]) expect(html).not.toContain(part);
          expectReason();
        }
      });

    it.each<[string, () => void]>([
      ["Stripe shows no subscription yet", () => {}],
      ["Stripe can't be reached", () => stripe.fail("/v1/subscriptions", 500)],
    ])("is told an earlier payment is still being checked if %s", async (_, arrange) => {
      await ensureCustomer(env, user, "AU");
      arrange();
      const { main, text } = await readPage("/premium?problem=checking", o(cookie));
      expect(stripe.calls.some((c) => c.path === "/v1/subscriptions")).toBe(true);
      expect(text).toContain(CHECKING_TEXT);
      expect(text).toContain(CLOSED_TEXT);
      expect(main).not.toMatch(/<form|<input|<select|<button|\$\d/);
    });

    it("is offered only a read about Premium on their account", async () => {
      const { main } = await readPage("/account", o(cookie));
      expect(main).toContain('<a class="button ink" href="/premium">About Premium</a>');
      expect(main).not.toContain("Get Premium");
    });

    it("is still led to /premium from /pricing", async () => {
      const response = await get("/pricing?country=NZ", o());
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe("/premium?country=NZ");
    });

    it("is led from the front page to read about Premium", async () => {
      for (const who of [undefined, cookie]) {
        const { main, header } = await readPage("/", o(who));
        expect(main).toContain('<a class="button" href="/premium">About Premium</a>');
        expect(main).not.toMatch(/coming soon|Get Llama Premium|See pricing/);
        expect(header).toContain('<a href="/premium">Premium</a>');
      }
    });

    it("is led to /premium from the start of signing up", async () => {
      for (const who of [undefined, cookie]) {
        const response = await get("/premium/start?plan=yearly&country=AU", o(who));
        expect(response.headers.get("location")).toBe("/premium");
      }
    });

    it("can't start a checkout from a page opened earlier", async () => {
      const form = { plan: "yearly", country: "AU", terms: offerTerms("AU", true) };
      for (const who of [undefined, cookie]) {
        const response = await post("/premium/checkout", form, o(who));
        expect(response.status).toBe(303);
        expect(response.headers.get("location")).toBe("/premium");
        const asked = await post("/premium/checkout", form, { ...o(who), headers: { accept: "application/json" } });
        expect(asked.status).toBe(200);
        expect(await asked.json()).toEqual({ redirect: "/premium" });
      }
      expect(stripe.calls).toEqual([]);
    });

    it("is shown their membership if a payment being checked has gone through", async () => {
      const customer = await ensureCustomer(env, user, "AU");
      stripe.addSubscription({ customer });
      const { text } = await readPage("/premium?problem=checking", o(cookie));
      expect(text).toContain("You're on Premium.");
      expect(text).not.toContain(CLOSED_TEXT);
    });
  });

  describe("a member", () => {
    const visit = (path: string) => readPage(path, o(cookie));
    /** Presses a button, and gives where it leads. */
    async function press(path: string, form: Record<string, string> = {}) {
      const response = await post(path, form, o(cookie));
      expect(response.status).toBe(303);
      return response.headers.get("location")!;
    }

    it.each(["active", "past_due", "unpaid", "paused"])("sees the Premium page as while open (%s)", async (status) => {
      await subscribe(stripe, user, { status });
      for (const path of ["/premium", "/premium?feature=route&problem=checking"]) {
        const open = await get(path, { cookie, env: { PREMIUM_SALES: "open" } });
        const now = await get(path, o(cookie));
        expect(await now.text()).toBe(await open.text());
        expect(now.headers.get("content-security-policy")).toBe(POLICY);
      }
    });

    it("can use their account, cancel and keep", async () => {
      await subscribe(stripe, user);
      expect((await visit("/account")).main).toContain('href="/account/cancel"');
      const form = (await visit("/account/cancel")).hidden("<form");
      expect(await press("/account/cancel", form)).toMatch(/^\/account\?change=cancelled&/);
      expect(await press("/account/keep")).toBe("/account?change=kept");
    });

    it("can switch plan, and keep yearly", async () => {
      await subscribe(stripe, user);
      const form = (await visit("/account/switch?to=monthly")).hidden("<form");
      expect(await press("/account/switch", form)).toBe("/account?change=switched-monthly");
      expect(await press("/account/keep-yearly")).toBe("/account?change=kept-plan");
    });

    it("can change their card, and pay a failed bill with it", async () => {
      const subscription = await subscribe(stripe, user, { status: "past_due" });
      stripe.addInvoice({ customer: subscription.customer, subscription: subscription.id, status: "open", amount_due: 5900 });
      // With a wrong publishable key, that's on Stripe's own page.
      const { html, hidden } = await visit("/account");
      const form = hidden('<form method="post" action="/account/card"');
      expect(html).not.toMatch(/sk_test_oops/);
      expect(await press("/account/card", form)).toMatch(/^https:\/\/checkout\.stripe\.com\//);
      const [session] = stripe.sessions;
      stripe.enterCard(session);
      const finished = await get(`/account/card/done?session_id=${session.id}`, o(cookie));
      expect(finished.headers.get("location")).toBe("/account?change=card-paid");
      expect(subscription.status).toBe("active");
    });

    it("keeps their Premium features", async () => {
      await subscribe(stripe, user);
      const trip = await addTrip(env, user.id, "Kyoto", "2027-04-02", "2027-04-03", blankPlan(2));
      expect((await visit(`/trips/${trip}/route`)).text).toContain("Optimised routes");
    });

    it("gets Premium after paying on a page opened before", async () => {
      const paid = await post("/premium/checkout", { plan: "yearly", country: "AU", terms: offerTerms("AU", true) },
        { cookie, env: { PREMIUM_SALES: "open" } });
      expect(paid.headers.get("location")).toMatch(/^https:\/\/checkout\.stripe\.com\//);
      const [session] = stripe.sessions;
      const { id } = stripe.addSubscription({ customer: session.customer, status: "trialing" });
      Object.assign(session, { status: "complete", url: null, subscription: id });
      const { text } = await visit(session.success_url.replace("{CHECKOUT_SESSION_ID}", session.id).replace(ORIGIN, ""));
      expect(text).toContain("You're on Premium Free until");
    });
  });

  it("still takes Stripe's updates", async () => {
    const customer = await ensureCustomer(env, user, "AU");
    stripe.addSubscription({ customer });
    expect((await deliver(customer, closed)).status).toBe(200);
    expect((await getBilling(env, user.id))!.status).toBe("active");
  });
});

describe("the PREMIUM_SALES setting", () => {
  const offer = async (value: string | undefined) =>
    (await readPage("/premium", { env: { PREMIUM_SALES: value } })).main.includes('action="/premium/start"');

  it.each([undefined, "", "open", " Open "])("leaves sales open when it's %j", async (value) => {
    expect(await offer(value)).toBe(true);
    expect(logs.text()).toBe("");
  });

  it("closes sales quietly when it's closed", async () => {
    expect(await offer(" Closed ")).toBe(false);
    expect(logs.text()).toBe("");
  });

  it.each(["close", "off", "false", "opne"])("closes sales and warns when it's %j", async (value) => {
    expect(await offer(value)).toBe(false);
    expect(logs.warn).toHaveBeenCalled();
    expect(logs.text()).toContain("PREMIUM_SALES");
  });

  it("leaves the front page and Account offering Premium while open", async () => {
    expect((await readPage("/")).main).toContain('<a class="button" href="/premium">Get Llama Premium</a>');
    expect((await readPage("/account", { cookie })).main).toContain('<a class="button ink" href="/premium">Get Premium</a>');
  });

  // Typed without quotes in wrangler.jsonc, it arrives as it is rather than as text.
  it.each([false, true, 0, 1])("closes sales, and breaks nothing, when it's %j", async (value) => {
    const o = { cookie, env: { PREMIUM_SALES: value } };
    expect((await readPage("/", o)).main).toContain("About Premium");
    expect((await readPage("/premium", o)).text).toContain(CLOSED_TEXT);
    const started = await post("/premium/checkout", { plan: "yearly", country: "AU", terms: offerTerms("AU", true) }, o);
    expect(started.status).toBe(303);
    expect(started.headers.get("location")).toBe("/premium");
    expect(stripe.calls).toEqual([]);
    expect(logs.text()).toContain("PREMIUM_SALES");
    await subscribe(stripe, user);
    expect((await readPage("/account", o)).main).toContain('href="/account/cancel"');
  });

  it("leaves sales open when it's null", async () => {
    expect((await readPage("/premium", { env: { PREMIUM_SALES: null } })).main).toContain('action="/premium/start"');
    expect(logs.text()).toBe("");
  });
});

describe.each<[string, Partial<Env>]>([
  ["SHOW_CODES", { SHOW_CODES: "true" }], ["DEV_MODE", { DEV_MODE: "true" }],
])("a live key with %s", (_, setting) => {
  const o = () => ({ cookie, env: { ...LIVE, ...setting } });

  it("turns everything off, members included", async () => {
    await subscribe(stripe, user);
    expect((await readPage("/premium", o())).text).toContain("Premium is coming soon");
    expect((await get("/account", o())).status).toBe(404);
    for (const path of ["/account/cancel", "/account/keep", "/account/switch", "/account/keep-yearly", "/account/card", "/premium/checkout"]) {
      expect((await post(path, { shown: "period", to: "monthly" }, o())).status).toBe(404);
    }
    expect((await get("/account/card/done?session_id=cs_test_1", o())).status).toBe(404);
    expect(stripe.calls).toEqual([]);
  });

  it("refuses Stripe's updates, and logs why", async () => {
    const customer = await ensureCustomer(env, user, "AU");
    stripe.calls.length = 0;
    expect((await deliver(customer, o().env)).status).toBe(503);
    expect(logs.text()).toContain("A live Stripe key can't be used");
    expect(stripe.calls).toEqual([]);
  });

  it("can't end a subscription with the testing button", async () => {
    const customer = await ensureCustomer(env, user, "AU");
    stripe.addSubscription({ customer });
    await syncCustomer(env, customer);
    stripe.calls.length = 0;
    await post("/dev/end-subscription", {}, o());
    expect(stripe.calls).toEqual([]);
  });
});

describe("testing on your computer while closed", () => {
  const closed = { DEV_MODE: "true", PREMIUM_SALES: "closed" };

  it("still has the testing buttons, which work", async () => {
    await subscribe(stripe, user);
    expect((await readPage("/", { cookie, env: closed })).html).toContain('formaction="/dev/end-subscription"');
    await post("/dev/end-subscription", {}, { cookie, env: closed });
    expect(stripe.subscriptions.map((s) => s.status)).toEqual(["canceled"]);
  });
});

describe("without the Stripe secrets", () => {
  it.each([{ STRIPE_SECRET_KEY: "" }, { STRIPE_WEBHOOK_SECRET: "" }])("it's as before, closed or not (%j)", async (missing) => {
    const o = { cookie, env: { ...missing, PREMIUM_SALES: "closed" } };
    expect((await readPage("/premium", o)).text).toContain("Premium is coming soon");
    expect((await readPage("/", o)).text).toContain("It's coming soon.");
    expect((await get("/account", o)).status).toBe(404);
    expect((await get("/premium/start", o)).status).toBe(404);
    expect((await post("/premium/checkout", {}, o)).status).toBe(404);
  });
});
