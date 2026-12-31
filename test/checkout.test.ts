import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "../src/auth";
import { getBilling, syncCustomer } from "../src/billing";
import { offerTerms } from "../src/checkout";
import { COUNTRIES, type CountryCode, type Env, FREE_PLANS_PER_MONTH, type PlanName, PLANS_PER_USER_PER_DAY } from "../src/config";
import { isCountry } from "../src/countries";
import { blankPlan } from "../src/planner";
import { addTrip } from "../src/trips";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import { brokenDb, catchLogs, ensureCustomer, get, ORIGIN, post, resetDb, signIn, stopClock, switching } from "./helpers";

const SESSIONS = "/v1/checkout/sessions";
/** Where someone is sent back to when `choose(form)` can't open a payment page, with what they had chosen. */
const back = (problem: string, { country = "AU", plan = "yearly" }: { country?: string; plan?: string } = {}) =>
  `/premium?country=${country}&plan=${plan}&problem=${problem}`;
const PROBLEM = back("checkout");
const CHECKING = back("checking");

let stripe: FakeStripe;
let user: User;
let cookie: string;
let logs: ReturnType<typeof catchLogs>;
/** Whether they pay in the pop-up, or on Stripe's own page as they do without JavaScript. */
let inPage: boolean;

beforeEach(async () => {
  inPage = false;
  await resetDb();
  stripe = fakeStripe();
  ({ user, cookie } = await signIn());
  logs = catchLogs();
});

/**
 * Presses the button on the Premium page, as shown to someone who can have a trial, and gives what it leads to: the
 * address to go to, or the secret that opens a session in the pop-up.
 */
async function choose(form: Record<string, string> = {}, o: Parameters<typeof post>[2] = {}, popup = inPage): Promise<string> {
  const country = isCountry(form.country) ? form.country : "AU";
  const headers = { ...o.headers, ...(popup && { accept: "application/json" }) };
  const response = await post("/premium/checkout",
    { plan: "yearly", country: "AU", terms: offerTerms(country, true), ...form }, { cookie, ...o, headers });
  if (!popup) {
    expect(response.status).toBe(303);
    return response.headers.get("location")!;
  }
  expect(response.status).toBe(200);
  const answer = await response.json() as Record<string, string>;
  expect(Object.keys(answer)).toEqual(answer.redirect ? ["redirect"] : ["clientSecret", "cards"]);
  return answer.clientSecret ?? answer.redirect;
}

/** What `choose` gives for a session that can be paid. */
const wayInto = (session: Record<string, any>): string => (session.ui_mode === "hosted_page" ? session.url : session.client_secret);
/** What it gives for any such session of the kind being tested. */
const opened = () => expect.stringMatching(inPage ? /^cs_test_\d+_secret_fake$/ : /^https:\/\/checkout\.stripe\.com\//);

/** Runs the same tests for both ways to pay. */
const bothWays = (name: string, tests: () => void) =>
  describe.each([["in the pop-up", true], ["on Stripe's page", false]])(`${name}, paying %s`, (_, popup) => {
    beforeEach(() => void (inPage = popup));
    tests();
  });

const row = async () => (await getBilling(env, user.id))!;
const requests = (method: string, path: string) => stripe.calls.filter((c) => c.method === method && c.path === path);
const created = () => requests("POST", SESSIONS);
const open = () => stripe.sessions.filter((s) => s.status === "open");
/** Another machine saved the row, and its clock is 5 seconds ahead. */
const runAhead = () => env.DB.prepare("UPDATE billing SET updated_at = ?").bind(Date.now() + 5000).run();
/**
 * Presses the button, and stops just before a session is made. By then, someone who has been here before has been looked
 * up, and someone new has a customer and is only waiting for the price.
 */
async function stopBeforeMaking(isNew: boolean, form: Record<string, string> = {}, popup = inPage) {
  const slow = stripe.holdNextAnswer(isNew ? "GET /v1/prices" : `GET ${SESSIONS}`);
  const click = choose(form, {}, popup);
  await slow.answered;
  if (isNew) await vi.waitFor(async () => expect(await getBilling(env, user.id)).not.toBeNull());
  return { click, arrive: slow.arrive };
}
const newTrip = (owner = user) => addTrip(env, owner.id, "Kyoto", "2027-04-02", "2027-04-03", blankPlan(2));

/** What Stripe does when someone pays on a session's page. */
function pay(session: Record<string, any>, { plan = "yearly", status = "trialing" }: { plan?: PlanName; status?: string } = {}) {
  expect(session.status).toBe("open");
  const steps = stepsOfPaying(session, plan, status);
  for (const step of [steps.made, steps.through, steps.complete]) step();
}

/** The same, one step at a time. A page that has been closed goes no further. */
function stepsOfPaying(session: Record<string, any>, plan: PlanName = "yearly", status = "active") {
  let subscription: Record<string, any> | undefined;
  const whileOpen = (step: () => void) => () => void (session.status === "expired" || step());
  return {
    /** The subscription is there, but its first payment hasn't gone through. */
    made: whileOpen(() => {
      const trial = status === "trialing";
      subscription = stripe.addSubscription({ customer: session.customer, currency: session.currency, plan, status });
      if (!trial) subscription.status = "incomplete";
      session.paying = subscription.id;
    }),
    through: whileOpen(() => void (subscription!.status = status)),
    complete: whileOpen(() => void Object.assign(session, {
      status: "complete", url: null, client_secret: null, subscription: subscription!.id,
    })),
  };
}

/** Where Stripe sends someone after paying. */
const returnPath = (session: Record<string, any>) =>
  (session.success_url ?? session.return_url).replace("{CHECKOUT_SESSION_ID}", session.id).replace(ORIGIN, "");

/** Logs hold Stripe IDs only: nothing about the person, and nothing that Stripe wrote. */
function expectLogged(...parts: string[]) {
  expect(logs.error).toHaveBeenCalled();
  for (const part of parts) expect(logs.text()).toContain(part);
  for (const personal of ["@", user.id, "told to fail", "sk_test"]) expect(logs.text()).not.toContain(personal);
}

bothWays("starting checkout", () => {
  it("asks Stripe for exactly what the page showed", async () => {
    // Their location is Singapore, but they chose Australia.
    const location = await choose({}, { headers: { "cf-ipcountry": "SG" } });
    expect(location).toEqual(opened());
    expect(Object.fromEntries(created()[0].params)).toEqual({
      mode: "subscription", customer: stripe.customers[0].id, client_reference_id: user.id, currency: "aud",
      "metadata[plan]": "yearly",
      "line_items[0][price]": "price_yearly", "line_items[0][quantity]": "1",
      billing_address_collection: "auto", payment_method_collection: "always",
      "allowed_payment_method_types[0]": "card",
      "adaptive_pricing[enabled]": "false", "subscription_data[trial_period_days]": "7",
      "subscription_data[billing_mode][type]": "flexible", "subscription_data[metadata][user_id]": user.id,
      "customer_update[address]": "auto", "customer_update[name]": "auto",
      "saved_payment_method_options[payment_method_save]": "enabled", "saved_payment_method_options[allow_redisplay_filters][0]": "always",
      ...(inPage ? {
        "allowed_payment_method_types[1]": "link", ui_mode: "elements", return_url: `${ORIGIN}/premium/welcome?session_id={CHECKOUT_SESSION_ID}`,
      } : {
        // Stripe's own page would offer to save the card with Link, already ticked.
        "wallet_options[link][display]": "never", ui_mode: "hosted_page", success_url: `${ORIGIN}/premium/welcome?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${ORIGIN}/premium?country=AU&plan=yearly`,
      }),
    });
    expect(await row()).toMatchObject({ country: "AU", stripeCustomerId: stripe.customers[0].id });
    expect(logs.text()).toBe("");
  });

  it.each(Object.keys(COUNTRIES) as CountryCode[])("charges in the currency of %s", async (country) => {
    for (const plan of ["monthly", "yearly"]) await choose({ country, plan });
    expect(created().map((c) => [c.params.get("currency"), c.params.get("line_items[0][price]")])).toEqual([
      [COUNTRIES[country].currency, "price_monthly"], [COUNTRIES[country].currency, "price_yearly"],
    ]);
  });

  it("gives no second trial", async () => {
    const customer = await ensureCustomer(env, user, "AU");
    stripe.addSubscription({ customer, status: "canceled", trial_start: 1_790_000_000 });
    expect(await choose({ terms: offerTerms("AU", false) })).toEqual(opened());
    expect((await row()).trialUsedAt).toBe(1_790_000_000_000);
    expect(created()[0].params.has("subscription_data[trial_period_days]")).toBe(false);
  });

  it("carries a trip of theirs, and no other", async () => {
    const mine = await newTrip(), theirs = await newTrip((await signIn("ana@example.com")).user);
    for (const trip of [mine, theirs, "nonsense&x=1", ""]) await choose({ trip });
    const plain = `${ORIGIN}/premium/welcome?session_id={CHECKOUT_SESSION_ID}`;
    expect(created().map((c) => c.params.get(inPage ? "return_url" : "success_url")))
      .toEqual([`${plain}&trip=${mine}`, plain, plain, plain]);
    if (inPage) return;
    const unpaid = `${ORIGIN}/premium?country=AU&plan=yearly`;
    expect(created().map((c) => c.params.get("cancel_url"))).toEqual([`${unpaid}&trip=${mine}`, unpaid, unpaid, unpaid]);
  });

  it("still works if the trip can't be looked up", async () => {
    expect(await choose({ trip: await newTrip() }, { env: brokenDb("FROM trips") })).toEqual(opened());
    expectLogged("D1 is down");
  });

  it.each<Record<string, string>>([{ plan: "weekly" }, { plan: "" }, { country: "FR" }, { country: "" }, { country: "toString" }])(
    "goes back without asking Stripe for %o", async (form) => {
      expect(await choose(form)).toBe("/premium");
      expect(stripe.calls).toEqual([]);
    });
});

bothWays("someone who already has a subscription", () => {
  it.each(["trialing", "active", "past_due", "unpaid", "paused"])("(%s) isn't sold another", async (status) => {
    const customer = await ensureCustomer(env, user, "AU");
    stripe.addSubscription({ customer, status });
    await syncCustomer(env, customer);
    expect(await choose()).toBe("/account");
    expect(created()).toEqual([]);
  });

  it("isn't sold another if the database hasn't heard about it", async () => {
    stripe.addSubscription({ customer: await ensureCustomer(env, user, "AU") });
    expect((await row()).status).toBeNull();
    expect(await choose()).toBe("/account");
    expect(created()).toEqual([]);
    expect((await row()).status).toBe("active");
  });

  it("isn't sold another if the saved row is from a clock that runs ahead, so the sync can't be saved", async () => {
    stripe.addSubscription({ customer: await ensureCustomer(env, user, "AU") });
    await runAhead();
    expect(await choose()).toBe("/account");
    expect(created()).toEqual([]);
    expect((await row()).status).toBeNull();
  });

  it("isn't sold another if the webhook saves it while an older answer from Stripe is on its way", async () => {
    const customer = await ensureCustomer(env, user, "AU");
    const slow = stripe.holdNextAnswer("/v1/subscriptions");
    const click = choose();
    await slow.answered;
    stripe.addSubscription({ customer });
    // The clock only has to tick, so that this sync is the later one.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await syncCustomer(env, customer);
    slow.arrive();
    expect(await click).toBe("/account");
    expect(created()).toEqual([]);
  });

  it("isn't sent to a second page if they pay on another click's page and the saved row is from a clock that runs ahead", async () => {
    await ensureCustomer(env, user, "AU");
    // Listed before that page was made, so this click can only learn of it from the subscriptions, after making its own.
    const slow = stripe.holdNextAnswer(`GET ${SESSIONS}`);
    const click = choose();
    await slow.answered;
    await choose();
    await runAhead();
    pay(stripe.sessions[0]);
    slow.arrive();
    expect(await click).toBe("/account");
    expect(created()).toHaveLength(2);
    expect(open()).toEqual([]);
    expect((await row()).status).toBeNull();
  });

  it("isn't sold another by going back and pressing the button again", async () => {
    await choose();
    pay(stripe.sessions[0]);
    expect(await choose()).toBe("/account");
    expect(created()).toHaveLength(1);
  });
});

bothWays("when their customer was deleted in Stripe", () => {
  const TRIAL = 1_790_000_000;
  const SUBSCRIBE = { terms: offerTerms("AU", false) };
  /** Someone who had Premium until the owner deleted their customer, which ended it. */
  async function deleted() {
    const customer = await ensureCustomer(env, user, "AU");
    stripe.addSubscription({ customer, status: "canceled", trial_start: TRIAL });
    stripe.customers[0].deleted = true;
    return customer;
  }

  it("makes them another and carries on, without a second free trial", async () => {
    const old = await deleted();
    // Their trial is only known from the customer that was deleted.
    expect(await choose()).toBe(back("changed"));
    expect(await choose(SUBSCRIBE)).toEqual(opened());
    const [, fresh] = stripe.customers;
    expect(stripe.customers).toHaveLength(2);
    expect(fresh).toMatchObject({ email: user.email, metadata: { user_id: user.id } });
    expect(stripe.sessions).toHaveLength(1);
    expect(stripe.sessions[0].customer).toBe(fresh.id);
    expect(created().at(-1)!.params.get("subscription_data[trial_period_days]")).toBeNull();
    expect(await row()).toMatchObject({ stripeCustomerId: fresh.id, trialUsedAt: TRIAL * 1000, status: null });
    expect(logs.error).not.toHaveBeenCalled();
    expect(logs.text()).toContain(`Customer ${old} was deleted in Stripe, so ${fresh.id} has taken its place`);
    // Then it's like any other customer.
    pay(stripe.sessions[0]);
    expect(await choose(SUBSCRIBE)).toBe("/account");
  });

  it("works within the hour that the first one was made in, when Stripe would repeat it", async () => {
    await choose();
    stripe.customers[0].deleted = true;
    expect(await choose()).toEqual(opened());
    expect((await row()).stripeCustomerId).toBe(stripe.customers[1].id);
  });

  it("gives two clicks at once the same one", async () => {
    await deleted();
    await choose();
    await Promise.all([choose(SUBSCRIBE), choose(SUBSCRIBE)]);
    expect(stripe.customers).toHaveLength(2);
    expect(open()).toHaveLength(1);
  });

  it("doesn't replace one that Stripe only can't find, because it could be in another account", async () => {
    const old = await ensureCustomer(env, user, "AU");
    stripe.customers.length = 0;
    expect(await choose()).toBe(PROBLEM);
    expect(stripe.customers).toEqual([]);
    expect((await row()).stripeCustomerId).toBe(old);
    expectLogged(old, "resource_missing");
  });

  it("says so if another can't be made", async () => {
    const old = await deleted();
    await syncCustomer(env, old);
    stripe.fail("POST /v1/customers", 400);
    expect(await choose(SUBSCRIBE)).toBe(PROBLEM);
    expect((await row()).stripeCustomerId).toBe(old);
    expectLogged(old, "couldn't be replaced");
  });
});

bothWays("when the page showed something that no longer applies", () => {
  const CHANGED = back("changed");
  /** Sent back to look again, and no page was made or closed. */
  const expectNothingSold = () =>
    expect(stripe.calls.filter((c) => c.method === "POST" && c.path.startsWith(SESSIONS))).toEqual([]);

  it("sells nothing if the trial has been used since, even if only Stripe knows", async () => {
    const customer = await ensureCustomer(env, user, "AU");
    stripe.addSubscription({ customer, status: "canceled", trial_start: 1_790_000_000 });
    expect(await choose()).toBe(CHANGED);
    expectNothingSold();
  });

  it("sells nothing if it said there was no trial but there is", async () => {
    expect(await choose({ terms: offerTerms("AU", false) })).toBe(CHANGED);
    expectNothingSold();
  });

  it.each(["monthly", "yearly"] as const)("sells nothing if the %s price was different", async (plan) => {
    const terms = offerTerms("AU", true).replace(String(COUNTRIES.AU[plan]), String(COUNTRIES.AU[plan] - 100));
    expect(terms).not.toBe(offerTerms("AU", true));
    expect(await choose({ terms })).toBe(CHANGED);
    expectNothingSold();
  });

  it.each(["", "nonsense", "null", "7-1200", " ", `${offerTerms("AU", true)}-0`, offerTerms("NZ", true)])(
    "sells nothing for %j", async (terms) => {
      expect(await choose({ terms })).toBe(CHANGED);
      expectNothingSold();
    });

  it("sells nothing if the page didn't say", async () => {
    const response = await post("/premium/checkout", { plan: "yearly", country: "AU" }, { cookie });
    expect(response.headers.get("location")).toBe(CHANGED);
    expectNothingSold();
  });

  it("keeps their choices for the way back", async () => {
    const trip = await newTrip();
    expect(await choose({ country: "SG", plan: "monthly", trip, terms: "" }))
      .toBe(`/premium?country=SG&plan=monthly&trip=${trip}&problem=changed`);
  });

  it("says they already have Premium first, if they do", async () => {
    stripe.addSubscription({ customer: await ensureCustomer(env, user, "AU"), status: "trialing" });
    expect(await choose({ terms: "" })).toBe("/account");
  });
});

bothWays("when checkout can't start", () => {
  it.each(Object.keys(COUNTRIES) as CountryCode[])("because Stripe's price in %s isn't the one shown", async (country) => {
    const { currency } = COUNTRIES[country];
    stripe.prices.find((p) => p.id === "price_yearly")!.currency_options[currency].unit_amount += 100;
    expect(await choose({ country })).toBe(back("checkout", { country }));
    expect(created()).toEqual([]);
    expectLogged("price_yearly", currency);
  });

  it("keeps a trip of theirs, and no other, for the way back", async () => {
    stripe.fail("/v1/prices", 500);
    const mine = await newTrip(), theirs = await newTrip((await signIn("ana@example.com")).user);
    expect(await choose({ trip: mine })).toBe(`/premium?country=AU&plan=yearly&trip=${mine}&problem=checkout`);
    for (const trip of [theirs, "nonsense&x=1"]) expect(await choose({ trip })).toBe(PROBLEM);
  });

  it("because Stripe has no such price", async () => {
    stripe.prices.length = 0;
    expect(await choose()).toBe(PROBLEM);
    expect(created()).toEqual([]);
    expectLogged("premium_yearly");
  });

  it.each(["/v1/customers", "/v1/subscriptions", "/v1/prices", SESSIONS])("because Stripe fails at %s", async (path) => {
    stripe.fail(path, 500);
    expect(await choose()).toBe(PROBLEM);
    expect(open()).toEqual([]);
    expectLogged();
  });

  it("because Stripe can't be reached", async () => {
    vi.stubGlobal("fetch", async () => { throw new TypeError("Network down"); });
    expect(await choose()).toBe(PROBLEM);
    expectLogged("StripeConnectionError");
  });

  it("because the database fails", async () => {
    expect(await choose({}, { env: brokenDb("INSERT INTO billing") })).toBe(PROBLEM);
    expect(created()).toEqual([]);
    expectLogged("D1 is down");
  });

  it("because the new session has no way in", async () => {
    const { sessions } = stripe, add = sessions.push;
    sessions.push = (session) => add.call(sessions, Object.assign(session, { url: null, client_secret: null }));
    expect(await choose()).toBe(PROBLEM);
    expectLogged(sessions[0].id);
  });
});

bothWays("asking Stripe several things at once", () => {
  // Someone who has been here before. For the first time, see "the first time someone buys".
  beforeEach(async () => void await ensureCustomer(env, user, "AU"));

  const ASKED = ["GET /v1/subscriptions", "GET /v1/prices", `GET ${SESSIONS}`];
  const subscriptionChecks = () => requests("GET", "/v1/subscriptions").length;
  /** Holds the next answer to each, and gives a way to wait until Stripe has been asked all of them. */
  function holdAll(routes: string[]) {
    const held = routes.map((route) => stripe.holdNextAnswer(route));
    return { allAnswered: Promise.all(held.map((h) => h.answered)), arrive: () => held.forEach((h) => h.arrive()) };
  }

  it("needs none of the answers to ask for the others, before making the session and after", async () => {
    const before = holdAll(ASKED), making = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    const click = choose();
    await before.allAnswered;
    expect(created()).toEqual([]);
    before.arrive();
    await making.answered;
    const after = holdAll([ASKED[0], ASKED[2]]);
    making.arrive();
    await after.allAnswered;
    after.arrive();
    expect(await click).toBe(wayInto(open()[0]));
    expect(subscriptionChecks()).toBe(2);
    expect(stripe.calls.map((c) => `${c.method} ${c.path}`).sort())
      // In the pop-up, their saved cards are asked for beside the first of these. saved-cards.test.ts has the details.
      .toEqual(["POST /v1/customers", `POST ${SESSIONS}`, ...ASKED, ASKED[0], ASKED[2], ...(inPage ? ["GET /v1/payment_methods"] : [])].sort());
  });

  it("asks once more about subscriptions if another page turned up, after closing it", async () => {
    const making = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    const click = choose();
    await making.answered;
    const [own] = stripe.sessions, other: Record<string, any> = { ...own, id: "cs_test_other", created: own.created - 10 };
    stripe.sessions.push(other);
    stripe.calls.length = 0;
    making.arrive();
    expect(await click).toBe(wayInto(own));
    expect(other.status).toBe("expired");
    expect(subscriptionChecks()).toBe(2);
    const last = stripe.calls.at(-1)!;
    expect([last.method, last.path]).toEqual(["GET", "/v1/subscriptions"]);
  });

  it("makes and closes nothing for someone subscribed, even if the price and pages can't be read", async () => {
    const customer = await ensureCustomer(env, user, "AU");
    stripe.addSubscription({ customer });
    const page: Record<string, any> = { id: "cs_test_open", status: "open", customer, created: 1, mode: "subscription", ui_mode: "elements" };
    stripe.sessions.push(page);
    for (const fails of [false, true]) {
      if (fails) for (const path of ["/v1/prices", SESSIONS]) stripe.fail(path, 500);
      expect(await choose()).toBe("/account");
    }
    expect(created()).toEqual([]);
    expect(page.status).toBe("open");
  });

  it.each([[true, PROBLEM], [false, CHECKING]])(
    "says what applies if it can't be told whether they've subscribed, and an earlier page can be closed (%s)", async (closes, expected) => {
      await choose();
      stripe.fail("/v1/subscriptions", 500);
      if (!closes) stripe.fail(/\/expire$/, 500);
      expect(await choose()).toBe(expected);
      expect(created()).toHaveLength(1);
      expect(stripe.sessions[0].status).toBe(closes ? "expired" : "open");
      // Why it began comes first, before anything about closing the page.
      expect(logs.error.mock.calls[0].join(" ")).toMatch(new RegExp(`^Customer ${stripe.customers[0].id} couldn't be synced`));
      expectLogged();
    });

  it("leaves an earlier page as it is if the price is wrong", async () => {
    await choose();
    stripe.prices.length = 0;
    expect(await choose()).toBe(PROBLEM);
    expect(stripe.sessions.map((s) => s.status)).toEqual(["open"]);
  });
});

describe("a page from before Llama had its own payment form", () => {
  /** What that page had opened: Stripe's pre-built form. */
  async function oldForm() {
    await choose({}, {}, true);
    return Object.assign(stripe.sessions[0], { ui_mode: "form" });
  }

  it.each([true, false])("gives way to a new one (in the pop-up: %s)", async (popup) => {
    const old = await oldForm();
    expect(await choose({}, {}, popup)).toBe(wayInto(open()[0]));
    expect(old.status).toBe("expired");
    expect(open()).toHaveLength(1);
  });

  it("can still be paid and come back from", async () => {
    const old = await oldForm();
    pay(old);
    const response = await get(returnPath(old), { cookie });
    expect(response.status).toBe(200);
    expect((await row()).status).toBe("trialing");
  });
});

bothWays("the first time someone buys", () => {
  const asked = () => stripe.calls.map((c) => `${c.method} ${c.path}`);
  const FIRST = ["POST /v1/customers", "GET /v1/prices"], AFTER = [`GET ${SESSIONS}`, "GET /v1/subscriptions"];

  it("asks for the price while their customer is made, and what they have only after making the page", async () => {
    const held = FIRST.map((route) => stripe.holdNextAnswer(route)), making = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    const click = choose();
    await Promise.all(held.map((h) => h.answered));
    for (const h of held) h.arrive();
    await making.answered;
    expect(asked().sort()).toEqual([...FIRST, `POST ${SESSIONS}`].sort());
    making.arrive();
    expect(await click).toBe(wayInto(open()[0]));
    expect(asked()).toHaveLength(5);
    expect(asked().slice(3).sort()).toEqual([...AFTER].sort());
    expect(created()[0].params.get("subscription_data[trial_period_days]")).toBe("7");
    expect(logs.text()).toBe("");
  });

  it("asks everything before making a page the next time", async () => {
    await choose();
    stripe.calls.length = 0;
    await choose();
    const making = asked().indexOf(`POST ${SESSIONS}`);
    expect(asked().slice(0, making)).toEqual(expect.arrayContaining([...AFTER, "GET /v1/prices"]));
  });

  it("still finds out if they have subscribed by the time the page is made", async () => {
    const making = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    const click = choose();
    await making.answered;
    stripe.addSubscription({ customer: stripe.customers[0].id });
    making.arrive();
    expect(await click).toBe("/account");
    expect(open()).toEqual([]);
  });

  it("leaves no page open if that can't be checked", async () => {
    stripe.fail("/v1/subscriptions", 500);
    expect(await choose()).toBe(PROBLEM);
    expect(stripe.sessions.map((s) => s.status)).toEqual(["expired"]);
  });

  it("makes no page if the price is wrong", async () => {
    stripe.prices.find((p) => p.id === "price_yearly")!.currency_options.aud.unit_amount += 100;
    expect(await choose()).toBe(PROBLEM);
    expect(created()).toEqual([]);
  });

  it.each([[["/v1/customers"]], [["/v1/customers", "/v1/prices"]]])("makes nothing if %j fails", async (paths) => {
    for (const path of paths) stripe.fail(path, 500);
    expect(await choose()).toBe(PROBLEM);
    expect(created()).toEqual([]);
    expect(await getBilling(env, user.id)).toBeNull();
    expectLogged();
  });

  /** Two first clicks, both given the same customer by Stripe. The first saves it, so only the second asks what exists. */
  async function bothFirst() {
    const slowFirst = stripe.holdNextAnswer("/v1/customers"), slowPrice = stripe.holdNextAnswer("/v1/prices");
    const first = choose();
    await Promise.all([slowFirst.answered, slowPrice.answered]);
    const slowSecond = stripe.holdNextAnswer("/v1/customers");
    const second = choose();
    await slowSecond.answered;
    slowFirst.arrive();
    await vi.waitFor(async () => expect(await getBilling(env, user.id)).not.toBeNull());
    return { first, second, makeFirst: slowPrice.arrive, startSecond: slowSecond.arrive };
  }

  it("leaves one page if the second click asks before the first has made its own", async () => {
    const { first, second, makeFirst, startSecond } = await bothFirst();
    const looked = stripe.holdNextAnswer(`GET ${SESSIONS}`), madeSecond = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    startSecond();
    await looked.answered;
    looked.arrive();
    await madeSecond.answered;
    const madeFirst = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    makeFirst();
    await madeFirst.answered;
    stripe.sessions[1].created += 10;
    madeFirst.arrive();
    madeSecond.arrive();
    const kept = stripe.sessions[1];
    expect(await Promise.all([first, second])).toEqual([wayInto(kept), wayInto(kept)]);
    expect(open()).toEqual([kept]);
    expect(stripe.customers).toHaveLength(1);
  });

  it("leaves one page if the second click asks once the first has made its own", async () => {
    const { first, second, makeFirst, startSecond } = await bothFirst();
    const madeFirst = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    makeFirst();
    await madeFirst.answered;
    startSecond();
    const kept = await second;
    // It asked before making a page, and closed the one it found.
    expect(stripe.sessions[0].status).toBe("expired");
    madeFirst.arrive();
    expect([await first, open().map(wayInto)]).toEqual([kept, [kept]]);
  });

  it("stops the first click if the second one's page was paid meanwhile", async () => {
    const { first, second, makeFirst, startSecond } = await bothFirst();
    startSecond();
    await second;
    pay(stripe.sessions[0]);
    makeFirst();
    expect(await first).toBe("/account");
    expect(open()).toEqual([]);
  });

  it("leaves one page that can be paid when nothing holds the clicks apart", async () => {
    const locations = await Promise.all([choose(), choose(), choose()]);
    expect(stripe.customers).toHaveLength(1);
    expect(open()).toHaveLength(1);
    expect(locations).toContain(wayInto(open()[0]));
  });
});

const PEOPLE = [["someone who has been here before", false], ["someone new", true]] as const;

for (const [who, isNew] of PEOPLE) bothWays(`another click's page, paid around the time ${who} is given one`, () => {
  beforeEach(async () => void (isNew || await ensureCustomer(env, user, "AU")));

  /** When it's paid, by which of Stripe's answers has been worked out: about subscriptions, and about pages. */
  const MOMENTS = {
    "before this click's page is made": [], "before either answer": [], "between the subscriptions and the pages": ["subscriptions"],
    "between the pages and the subscriptions": ["pages"], "after both answers": ["subscriptions", "pages"],
  };
  const cases = Object.keys(MOMENTS).flatMap((moment) => [true, false].map((newest) => [moment as keyof typeof MOMENTS, newest] as const));

  it.each(cases)("leaves none that can be paid: %s (the paid page is the newest: %s)", async (moment, newest) => {
    const { click, arrive } = await stopBeforeMaking(isNew);
    await choose();
    const [theirs] = stripe.sessions;
    if (newest) theirs.created += 10;
    if (moment === "before this click's page is made") pay(theirs);
    const making = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    arrive();
    await making.answered;
    if (moment === "before either answer") pay(theirs);
    const held = ([["subscriptions", "GET /v1/subscriptions"], ["pages", `GET ${SESSIONS}`]] as const).map(([name, route]) => {
      if ((MOMENTS[moment] as string[]).includes(name)) {
        const { answered, arrive } = stripe.holdNextAnswer(route);
        return { reached: answered, arrive };
      }
      const { sent, arrive } = stripe.holdNextRequest(route);
      return { reached: sent, arrive };
    });
    making.arrive();
    await Promise.all(held.map((h) => h.reached));
    if (theirs.status === "open") pay(theirs);
    for (const h of held) h.arrive();
    expect(await click).toBe("/account");
    expect(theirs.status).toBe("complete");
    expect(open()).toEqual([]);
    expect(stripe.subscriptions).toHaveLength(1);
    expect((await row()).status).toBe("trialing");
  });

  /** Another click's page is paid between the two answers, after `change` has been made to what Stripe then says. */
  async function paidBetween(change: (theirs: Record<string, any>) => void = () => {}) {
    const { click, arrive } = await stopBeforeMaking(isNew);
    await choose();
    const [theirs] = stripe.sessions, making = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    arrive();
    await making.answered;
    const checked = stripe.holdNextAnswer("GET /v1/subscriptions"), listing = stripe.holdNextRequest(`GET ${SESSIONS}`);
    making.arrive();
    await Promise.all([checked.answered, listing.sent]);
    pay(theirs);
    change(theirs);
    checked.arrive();
    listing.arrive();
    return click;
  }

  it("knows if it's their own page that was paid, because the other click gave it to them", async () => {
    const { click, arrive } = await stopBeforeMaking(isNew);
    const theirs = stripe.holdNextAnswer(`POST ${SESSIONS}`), other = choose();
    await theirs.answered;
    const making = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    arrive();
    await making.answered;
    const own = stripe.sessions[1];
    own.created += 10;
    theirs.arrive();
    expect(await other).toBe(wayInto(own));
    const checked = stripe.holdNextAnswer("GET /v1/subscriptions"), listing = stripe.holdNextRequest(`GET ${SESSIONS}`);
    making.arrive();
    await Promise.all([checked.answered, listing.sent]);
    pay(own);
    checked.arrive();
    listing.arrive();
    expect(await click).toBe("/account");
    expect(stripe.sessions.map((s) => s.status)).toEqual(["expired", "complete"]);
  });

  it("says it's being checked, and closes the new page, if there's no subscription for the paid one yet", async () => {
    expect(await paidBetween((theirs) => {
      theirs.subscription = null;
      stripe.subscriptions.length = 0;
    })).toBe(CHECKING);
    expect(open()).toEqual([]);
    // Someone could be stuck here, so the owner is told.
    expectLogged(stripe.customers[0].id, stripe.sessions[0].id);
  });

  it("says the same if other pages were open too and Stripe can't be asked again", async () => {
    expect(await paidBetween((theirs) => {
      stripe.sessions.push({ ...stripe.sessions[1], id: "cs_test_third", created: 1 });
      stripe.fail("/v1/subscriptions", 500);
      expect(theirs.status).toBe("complete");
    })).toBe(CHECKING);
    expect(open()).toEqual([]);
  });

  it("says the same if Stripe can't be asked again", async () => {
    expect(await paidBetween(() => stripe.fail("/v1/subscriptions", 500))).toBe(CHECKING);
    expect(open()).toEqual([]);
    expectLogged();
  });
});

bothWays("another click's page, paid step by step by someone who is charged at once", () => {
  const TERMS = { terms: offerTerms("AU", false) };
  /**
   * When each step can come, once this click's page is made: before either of Stripe's two answers, between them, after
   * both, and after this click has been answered. Coming before the page is made is the same to it as the first of these.
   */
  const MOMENTS = [1, 2, 3, 4], BETWEEN = 2, AFTER = 4;
  const placings = MOMENTS.flatMap((made) => MOMENTS.flatMap((through) => MOMENTS.map((complete) => ({ made, through, complete }))))
    .filter(({ made, through, complete }) => through >= made && complete >= made);
  const cases = placings.flatMap((when) => ["subscriptions", "pages"].flatMap((first) => [true, false].map((newest) => ({ ...when, first, newest }))))
    // Which answer comes first only matters if something happens between them.
    .filter(({ made, through, complete, first }) => first === "subscriptions" || [made, through, complete].includes(BETWEEN));

  beforeEach(async () => {
    stripe.addSubscription({ customer: await ensureCustomer(env, user, "AU"), status: "canceled", trial_start: 1_790_000_000 });
  });

  async function payDuring({ made, through, complete, first, newest }: (typeof cases)[number], refuses = false) {
    const { click, arrive } = await stopBeforeMaking(false, TERMS);
    const theirWay = await choose(TERMS);
    const [theirs] = stripe.sessions, steps = stepsOfPaying(theirs);
    if (newest) theirs.created += 10;
    if (refuses) stripe.fail(`${SESSIONS}/${theirs.id}/expire`, 400);
    const reach = (moment: number) => {
      if (made === moment) steps.made();
      if (through === moment) steps.through();
      if (complete === moment) steps.complete();
    };
    const making = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    arrive();
    await making.answered;
    reach(1);
    const routes = ["GET /v1/subscriptions", `GET ${SESSIONS}`];
    if (first === "pages") routes.reverse();
    const early = stripe.holdNextAnswer(routes[0]), late = stripe.holdNextRequest(routes[1]);
    making.arrive();
    await Promise.all([early.answered, late.sent]);
    reach(BETWEEN);
    await late.workOut();
    reach(3);
    early.arrive();
    late.arrive();
    const answer = await click;
    reach(AFTER);
    return { answer, theirWay, theirs, own: stripe.sessions[1] };
  }
  const running = () => stripe.subscriptions.filter((s) => s.status === "active");

  it.each(cases)("leaves one way to pay at most (%o)", async (when) => {
    const { answer, theirWay, theirs, own } = await payDuring(when);
    if (running().length === 0) {
      // Their page was closed in time, so this click's page is the one way.
      expect([theirs.status, answer]).toEqual(["expired", wayInto(own)]);
      expect(open()).toEqual([own]);
    } else {
      expect(["/account", CHECKING, theirWay]).toContain(answer);
      expect(open()).toEqual([]);
      expect(running()).toHaveLength(1);
    }
  });

  it.each(cases.filter((c) => c.complete === AFTER && c.made < AFTER))(
    "says it's being checked, or that they have Premium, if Stripe won't close a page that is being paid (%o)", async (when) => {
      const { answer, theirWay } = await payDuring(when, true);
      expect(["/account", CHECKING, theirWay]).toContain(answer);
      expect(open()).toEqual([]);
      expect(running()).toHaveLength(1);
    });

  it("says it's being checked, and tells the owner, if the page is complete but its payment still hasn't gone through", async () => {
    const { answer, theirs, own } = await payDuring({ made: 1, through: AFTER, complete: BETWEEN, first: "subscriptions", newest: false });
    expect(answer).toBe(CHECKING);
    expect(own.status).toBe("expired");
    expectLogged(theirs.id, theirs.customer);
  });
});

bothWays("someone coming back with old pages", () => {
  /** They have subscribed and left before. */
  async function boughtBefore(times: number, status = "canceled") {
    const customer = await ensureCustomer(env, user, "AU");
    for (let i = 0; i < times; i++) {
      const { id } = stripe.addSubscription({ customer, status, trial_start: 1_790_000_000, created: 1_790_000_000 + i });
      stripe.sessions.push({ id: `cs_test_old${i}`, mode: "subscription", status: "complete", customer, subscription: id, created: 1_790_000_000 + i });
    }
    // Entering a card doesn't make a subscription.
    stripe.sessions.push({ id: "cs_test_card", mode: "setup", status: "complete", customer, subscription: null, created: 1_790_000_099 });
    return customer;
  }
  const again = () => choose({ terms: offerTerms("AU", false) });

  it.each(["canceled", "incomplete_expired"])("waits no longer than anyone else (%s)", async (status) => {
    await boughtBefore(3, status);
    stripe.calls.length = 0;
    expect(await again()).toEqual(opened());
    expect(requests("GET", "/v1/subscriptions")).toHaveLength(2);
    expect(requests("GET", SESSIONS)).toHaveLength(2);
  });

  it("finds a page that was just paid among more than Stripe lists at once", async () => {
    const customer = await boughtBefore(1);
    for (let i = 0; i < 150; i++) stripe.sessions.push({ id: `cs_test_e${i}`, mode: "subscription", status: "expired", customer, created: 1_790_000_100 + i });
    const { click, arrive } = await stopBeforeMaking(false, { terms: offerTerms("AU", false) });
    await again();
    const theirs = stripe.sessions.at(-1)!, making = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    arrive();
    await making.answered;
    const checked = stripe.holdNextAnswer("GET /v1/subscriptions"), listing = stripe.holdNextRequest(`GET ${SESSIONS}`);
    making.arrive();
    await Promise.all([checked.answered, listing.sent]);
    pay(theirs, { status: "active" });
    checked.arrive();
    listing.arrive();
    expect(await click).toBe("/account");
    expect(open()).toEqual([]);
  });
});

for (const [who, isNew] of PEOPLE) bothWays(`two clicks at once by ${who}`, () => {
  beforeEach(async () => void (isNew || await ensureCustomer(env, user, "AU")));

  /**
   * Two clicks that each make a session before either looks for the other's, then both see both. `newest` is the one
   * whose session is kept: Stripe counts in whole seconds, so in real life either could be.
   */
  async function atOnce(
    firstForm: Record<string, string>, secondForm: Record<string, string>, newest: "first" | "second",
    [firstPopup, secondPopup] = [inPage, inPage],
  ) {
    // Hold the first click just before it makes a session, so that neither sees the other's to begin with.
    const { click: first, arrive } = await stopBeforeMaking(isNew, firstForm, firstPopup);
    const slowSecond = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    const second = choose(secondForm, {}, secondPopup);
    await slowSecond.answered;
    const slowFirst = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    arrive();
    await slowFirst.answered;
    const [ofSecond, ofFirst] = open();
    (newest === "first" ? ofFirst : ofSecond).created += 10;

    const firstSees = stripe.holdNextAnswer(`GET ${SESSIONS}`);
    slowFirst.arrive();
    await firstSees.answered;
    const secondSees = stripe.holdNextAnswer(`GET ${SESSIONS}`);
    slowSecond.arrive();
    await secondSees.answered;
    firstSees.arrive();
    secondSees.arrive();
    return { locations: await Promise.all([first, second]), kept: newest === "first" ? ofFirst : ofSecond };
  }

  it.each(["first", "second"] as const)("agree on one session, the newest, when it's the %s one's", async (newest) => {
    const { locations, kept } = await atOnce({}, {}, newest);
    expect(open()).toEqual([kept]);
    expect(locations).toEqual([wayInto(kept), wayInto(kept)]);
    // Both tried to expire the older one.
    expect(stripe.calls.filter((c) => c.path.endsWith("/expire"))).toHaveLength(2);
    expect(logs.text()).toBe("");
  });

  it.each([
    ["plans", { plan: "monthly" }, { plan: "yearly" }, "first"], ["plans", { plan: "monthly" }, { plan: "yearly" }, "second"],
    ["countries", { country: "AU" }, { country: "SG" }, "first"], ["countries", { country: "AU" }, { country: "SG" }, "second"],
  ] as const)("for different %s (%o, %o) only open the page that was asked for: the %s one's", async (_, a, b, newest) => {
    const { locations, kept } = await atOnce(a, b, newest);
    expect(open()).toEqual([kept]);
    expect(locations).toEqual(newest === "first" ? [wayInto(kept), back("checkout", b)] : [back("checkout", a), wayInto(kept)]);
    const asked = { plan: "yearly", country: "AU" as CountryCode, ...(newest === "first" ? a : b) };
    expect(kept).toMatchObject({ currency: COUNTRIES[asked.country].currency, metadata: { plan: asked.plan } });
    expectLogged(kept.id);
  });

  it.each(["first", "second"] as const)("only give the %s one's session, the newest, to that click if the other pays the other way", async (newest) => {
    const { locations, kept } = await atOnce({}, {}, newest, [inPage, !inPage]);
    expect(open()).toEqual([kept]);
    expect(locations).toEqual(newest === "first" ? [wayInto(kept), PROBLEM] : [PROBLEM, wayInto(kept)]);
    expect(kept.ui_mode).toBe((newest === "first") === inPage ? "elements" : "hosted_page");
    expectLogged(kept.id);
  });

  it("don't send the first to another plan's page that replaced its own", async () => {
    const slow = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    const first = choose({ plan: "monthly" });
    await slow.answered;
    const second = await choose({ plan: "yearly" });
    slow.arrive();
    expect(await first).toBe(back("checkout", { plan: "monthly" }));
    expect(open().map(wayInto)).toEqual([second]);
  });

  it("leave one page that can be paid, and send someone there, when nothing holds them apart", async () => {
    // Each click may expire the page an earlier one was just given. A browser shows only the last answer.
    const locations = await Promise.all([choose(), choose(), choose()]);
    expect(stripe.customers).toHaveLength(1);
    expect(open()).toHaveLength(1);
    expect(locations).toContain(wayInto(open()[0]));
  });

  it("agree if the second expired the first one's session and made its own", async () => {
    const slow = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    const first = choose();
    await slow.answered;
    const second = await choose();
    slow.arrive();
    expect(await first).toBe(second);
    expect(open().map(wayInto)).toEqual([second]);
  });

  it("never lead to an expired page, if the first looks before the second has made its session", async () => {
    const slowFirst = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    const first = choose();
    await slowFirst.answered;
    const slowSecond = stripe.holdNextAnswer(`${SESSIONS}/${stripe.sessions[0].id}/expire`);
    const second = choose();
    await slowSecond.answered;
    slowFirst.arrive();
    expect(await first).toBe(PROBLEM);
    slowSecond.arrive();
    expect(await second).toBe(wayInto(open()[0]));
    expect(open()).toHaveLength(1);
  });

  it("stop at Premium if the losing session is paid just before it's expired", async () => {
    // An older session is made while the first click is about to make its own.
    const { click: first, arrive } = await stopBeforeMaking(isNew);
    await choose();
    const [older] = stripe.sessions;
    const slowMake = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    arrive();
    await slowMake.answered;
    const sees = stripe.holdNextAnswer(`GET ${SESSIONS}`);
    slowMake.arrive();
    await sees.answered;
    pay(older);
    sees.arrive();
    expect(await first).toBe("/account");
    // Nothing is left that could be paid a second time.
    expect(open()).toEqual([]);
    expect(stripe.subscriptions).toHaveLength(1);
    expect((await row()).status).toBe("trialing");
  });

  /** The first click finds an older session once it has made its own, and is stopped before trying to expire it. */
  async function findLoser() {
    const { click: first, arrive } = await stopBeforeMaking(isNew);
    await choose();
    const sees = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    arrive();
    await sees.answered;
    const [loser, own] = stripe.sessions;
    return { loser, own, finish: () => (sees.arrive(), first) };
  }

  it("say it's being checked if the losing session can't be expired, and leave the new one closed", async () => {
    const { loser, own, finish } = await findLoser();
    stripe.fail(`${SESSIONS}/${loser.id}/expire`, 500);
    expect(await finish()).toBe(CHECKING);
    expect(own.status).toBe("expired");
    expectLogged(loser.id);
  });

  it("say it's being checked if the losing session was paid but Stripe can't say more", async () => {
    const { loser, own, finish } = await findLoser();
    stripe.fail(`${SESSIONS}/${loser.id}/expire`, 500);
    stripe.fail("/v1/subscriptions", 500);
    expect(await finish()).toBe(CHECKING);
    expect(own.status).toBe("expired");
  });

  it("leave another click's page alone if their own can't be expired", async () => {
    const { loser: other, own, finish } = await findLoser();
    // The other click's session is the newest after all, so it's the one kept.
    other.created += 10;
    stripe.fail(`${SESSIONS}/${own.id}/expire`, 500);
    expect(await finish()).toBe(CHECKING);
    expect(other.status).toBe("open");
  });
});

bothWays("a session still open in another tab", () => {
  // Someone who has been here before. For the first time, see "the first time someone buys".
  beforeEach(async () => void await ensureCustomer(env, user, "AU"));

  /** Leaves a session open, then clicks again and stops once Stripe has listed it as open. */
  async function clickAgain() {
    await choose();
    const slow = stripe.holdNextAnswer(`GET ${SESSIONS}`);
    const click = choose({ plan: "monthly" });
    await slow.answered;
    return { older: stripe.sessions[0], finish: () => (slow.arrive(), click) };
  }

  it("is expired before a new one is made", async () => {
    const { older, finish } = await clickAgain();
    const location = await finish();
    expect(older.status).toBe("expired");
    expect(open().map(wayInto)).toEqual([location]);
    const order = stripe.calls.filter((c) => c.method === "POST" && c.path.startsWith(SESSIONS)).map((c) => c.path);
    expect(order).toEqual([SESSIONS, `${SESSIONS}/${older.id}/expire`, SESSIONS]);
  });

  it("is expired even if it's for paying the other way", async () => {
    await choose({}, {}, !inPage);
    expect(await choose()).toEqual(opened());
    expect(stripe.sessions.map((s) => s.status)).toEqual(["expired", "open"]);
  });

  it("stops a second sale if it's paid just before it's expired", async () => {
    const { older, finish } = await clickAgain();
    pay(older);
    expect(await finish()).toBe("/account");
    expect(created()).toHaveLength(1);
    expect((await row()).status).toBe("trialing");
  });

  it("stops a second sale if it's paid before the open sessions are listed", async () => {
    await choose();
    const checked = stripe.holdNextAnswer("/v1/subscriptions"), listing = stripe.holdNextRequest(`GET ${SESSIONS}`);
    const click = choose();
    // By now the person has been checked for a subscription, and had none.
    await Promise.all([checked.answered, listing.sent]);
    pay(stripe.sessions[0]);
    checked.arrive();
    listing.arrive();
    expect(await click).toBe("/account");
    // Nothing was open to be closed, so only the check after making another page could tell.
    expect(created()).toHaveLength(2);
    expect(stripe.sessions.map((s) => s.status)).toEqual(["complete", "expired"]);
  });

  it("stops a second sale if one made after the open sessions were listed is paid", async () => {
    const slow = stripe.holdNextAnswer(`GET ${SESSIONS}`);
    const click = choose();
    await slow.answered;
    await choose();
    pay(stripe.sessions[0]);
    slow.arrive();
    expect(await click).toBe("/account");
    expect(open()).toEqual([]);
  });

  it("doesn't matter if it expired by itself in the meantime", async () => {
    const { older, finish } = await clickAgain();
    older.status = "expired";
    expect(await finish()).toBe(wayInto(open()[0]));
  });

  it.each(["says there's none", "can't say"])("stops the sale if it can't be expired and Stripe, asked for a subscription, %s", async (says) => {
    const { older, finish } = await clickAgain();
    stripe.fail(/\/expire$/, 500);
    if (says === "can't say") stripe.fail("/v1/subscriptions", 500);
    expect(await finish()).toBe(back("checking", { plan: "monthly" }));
    expect(created()).toHaveLength(1);
    expectLogged(older.id);
  });

  it("stops the sale if it was completed but there's no subscription yet", async () => {
    const { older, finish } = await clickAgain();
    older.status = "complete";
    expect(await finish()).toBe(back("checking", { plan: "monthly" }));
    expect(created()).toHaveLength(1);
  });
});

bothWays("coming back from Stripe", () => {
  /** Buys Premium, and gives the address Stripe sends them back to. */
  async function buy(form: Record<string, string> = {}, status = "trialing") {
    await choose(form);
    const session = stripe.sessions.at(-1)!;
    pay(session, { status, plan: form.plan as PlanName });
    stripe.calls.length = 0;
    return returnPath(session);
  }
  const synced = () => requests("GET", "/v1/subscriptions").length > 0;

  it("turns Premium on, then shows the trip they came from", async () => {
    const trip = await newTrip();
    const response = await get(await buy({ trip }), { cookie });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/trips/${trip}`);
    expect(await row()).toMatchObject({ status: "trialing", plan: "yearly", amount: 5900 });
  });

  it("shows the welcome page if there was no trip", async () => {
    const response = await get(await buy(), { cookie });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("<h1>You&#39;re on Premium</h1>");
    expect(text).toContain('<a class="button ink" href="/trips">Choose a trip to open</a>');
  });

  it("shows the welcome page if the trip has been deleted", async () => {
    const trip = await newTrip(), path = await buy({ trip });
    await post(`/trips/${trip}/delete`, {}, { cookie });
    const response = await get(path, { cookie });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("<h1>You&#39;re on Premium</h1>");
  });

  it("shows the welcome page if the address names someone else's trip", async () => {
    const trip = await newTrip((await signIn("ana@example.com")).user);
    const response = await get(`${await buy()}&trip=${trip}`, { cookie });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("<h1>You&#39;re on Premium</h1>");
  });

  it("shows the welcome page if the trip can't be looked up", async () => {
    const path = await buy({ trip: await newTrip() });
    const response = await get(path, { cookie, env: brokenDb("FROM trips") });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("<h1>You&#39;re on Premium</h1>");
    expectLogged("D1 is down");
  });

  it("gives the same row and page when loaded twice, or after the webhook", async () => {
    const path = await buy();
    await syncCustomer(env, (await row()).stripeCustomerId);
    const before = await row();
    const pages = [await get(path, { cookie }), await get(path, { cookie })];
    const [first, second] = await Promise.all(pages.map((p) => p.text()));
    expect(first).toContain("<h1>You&#39;re on Premium</h1>");
    expect(second).toBe(first);
    expect(await row()).toEqual({ ...before, updatedAt: expect.any(Number), startedEmailFor: before.stripeSubscriptionId });
    expect(stripe.emails).toHaveLength(1);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM billing").first()).toEqual({ n: 1 });
  });

  it.each(["another person's customer", "another person's reference"])("gives 404 for a session with %s", async (what) => {
    const path = await buy();
    if (what.endsWith("customer")) stripe.sessions[0].customer = "cus_other";
    else stripe.sessions[0].client_reference_id = "someone-else";
    expect((await get(path, { cookie })).status).toBe(404);
    expect(synced()).toBe(false);
    expect((await row()).status).toBeNull();
  });

  it.each([true, false])("says that another person's payment isn't theirs, but not whose it is (has their own row: %s)", async (hasRow) => {
    const path = await buy(), paidFor = stripe.sessions[0];
    const ana = await signIn("ana@example.com");
    if (hasRow) await ensureCustomer(env, ana.user, "AU");
    const response = await get(path, { cookie: ana.cookie }), html = await response.text();
    expect(response.status).toBe(403);
    expect(html).toContain("<h1>This payment belongs to another account</h1>");
    expect(html).toContain("ana@example.com");
    expect(html.match(/<main.*<\/main>/s)![0]).toMatch(/<form method="post" action="\/logout"><button[^>]*>Sign out<\/button><\/form>/);
    for (const theirs of [user.email, user.id, paidFor.customer, paidFor.id]) expect(html).not.toContain(theirs);
    expect(synced()).toBe(false);
    expect(await getBilling(env, ana.user.id)).toEqual(hasRow ? expect.objectContaining({ status: null }) : null);
  });

  it.each<[string, Record<string, unknown>]>([
    ["isn't paid", { status: "open" }], ["is only for a card", { mode: "setup" }], ["is for nobody here", { client_reference_id: null }],
    ["has no customer", { customer: null }], ["is for a customer who isn't here", { customer: "cus_other" }],
  ])("gives 404 for another person's session that %s", async (_, o) => {
    const path = await buy();
    Object.assign(stripe.sessions[0], o);
    expect((await get(path, { cookie: (await signIn("ana@example.com")).cookie })).status).toBe(404);
  });

  it("gives 404 for an ID Stripe doesn't know", async () => {
    await buy();
    expect((await get("/premium/welcome?session_id=cs_test_unknown", { cookie })).status).toBe(404);
    expect(synced()).toBe(false);
  });

  it.each(["", "?session_id=", "?session_id=sub_1", "?session_id=cs_", "?session_id=cs_test_1/../../customers",
    "?session_id={CHECKOUT_SESSION_ID}", `?session_id=cs_${"a".repeat(300)}`])(
    "gives 404 for %j without asking Stripe", async (query) => {
      await buy();
      expect((await get(`/premium/welcome${query}`, { cookie })).status).toBe(404);
      expect(stripe.calls).toEqual([]);
    });

  it.each(["open", "expired"])("goes back to Premium if the session is %s", async (status) => {
    await choose();
    stripe.sessions[0].status = status;
    const response = await get(returnPath(stripe.sessions[0]), { cookie });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/premium");
  });

  it.each<[string, () => Partial<Env> | undefined]>([
    ["Stripe fails to find the session", () => void stripe.fail(/^\/v1\/checkout\/sessions\//, 500)],
    ["Stripe refuses to say", () => void stripe.fail(/^\/v1\/checkout\/sessions\//, 401)],
    ["Stripe fails to list subscriptions", () => void stripe.fail("/v1/subscriptions", 500)],
    ["there's no subscription yet", () => void (stripe.subscriptions.length = 0)],
    ["the subscription isn't running yet", () => void (stripe.subscriptions[0].status = "incomplete")],
    ["the database can't save", () => brokenDb("UPDATE billing")],
    ["the database can't be read", () => brokenDb("FROM billing")],
  ])("says Premium will appear shortly if %s", async (_, breakIt) => {
    const path = await buy({ trip: await newTrip() });
    const response = await get(path, { cookie, env: breakIt() });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("If you finished paying, Premium will appear shortly. You won&#39;t need to pay again.");
    expect(text).not.toContain("told to fail");
    expectLogged("cs_test_");
  });

  it("doesn't call their own session unknown because something else is missing from Stripe", async () => {
    const path = await buy();
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", (...args: Parameters<typeof fetch>) => {
      const request = new Request(...args);
      if (new URL(request.url).pathname !== "/v1/subscriptions") return real(request);
      return Response.json({ error: { type: "invalid_request_error", code: "resource_missing" } }, { status: 404 });
    });
    const response = await get(path, { cookie });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Premium will appear shortly");
    expectLogged("cs_test_", "resource_missing");
  });

  it.each(["canceled", "unpaid", "paused"])("goes to their account, not a welcome, from an old link once it's %s", async (status) => {
    const path = await buy({ trip: await newTrip() });
    stripe.subscriptions[0].status = status;
    const response = await get(path, { cookie });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/account");
  });
});

describe("asking from the page", () => {
  const JSON_ONLY = { accept: "application/json" };
  const ask = (o: Parameters<typeof post>[2] = {}) => post("/premium/checkout",
    { plan: "yearly", country: "AU", terms: offerTerms("AU", true) }, { cookie, ...o, headers: { ...JSON_ONLY, ...o.headers } });

  it("asks for the secret by itself if the list leaves it out", async () => {
    stripe.listsSecrets = false;
    expect(await choose({}, {}, true)).toBe(stripe.sessions[0].client_secret);
    // Also when the session kept is another click's.
    const slow = stripe.holdNextAnswer(`POST ${SESSIONS}`);
    const first = choose({}, {}, true);
    await slow.answered;
    const second = await choose({}, {}, true);
    slow.arrive();
    expect(await first).toBe(second);
    expect(second).toBe(open()[0].client_secret);
  });

  it("is answered as JSON, which nothing may keep", async () => {
    const response = await ask();
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ clientSecret: stripe.sessions[0].client_secret, cards: [] });
  });

  it.each(["*/*", "text/html,application/json", "application/json, text/html", "application/json;q=0.9", "text/html"])(
    "gets a redirect to Stripe's page if it accepts %s", async (accept) => {
      const response = await ask({ headers: { accept } });
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(stripe.sessions[0].url);
    });

  it("is told to sign in, and isn't given a page as JSON", async () => {
    const response = await ask({ cookie: undefined });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ redirect: "/login?next=%2Fpremium" });
    expect(stripe.calls).toEqual([]);
  });

  it("is refused from another site", async () => {
    const response = await ask({ headers: { origin: "https://evil.test" } });
    expect(response.status).toBe(403);
    expect(stripe.calls).toEqual([]);
  });

  it("is refused while sales are off", async () => {
    for (const off of [{ STRIPE_SECRET_KEY: "" }, { STRIPE_SECRET_KEY: "sk_live_x", SHOW_CODES: "true" }]) {
      expect((await ask({ env: off })).status).toBe(404);
    }
    expect(stripe.calls).toEqual([]);
  });
});

describe("the welcome page", () => {
  // Already the next day in Sydney and Auckland, but not in Singapore.
  const EVENING = Date.UTC(2026, 11, 29, 14);

  /** Pays, lets the test change what Stripe says, and gives the words on the page. */
  async function welcome(
    form: { country?: CountryCode; plan?: PlanName } = {}, status = "trialing", change: (s: Record<string, any>) => void = () => {},
  ) {
    stopClock(EVENING);
    await choose(form);
    pay(stripe.sessions[0], { status, plan: form.plan });
    change(stripe.subscriptions[0]);
    const response = await get(returnPath(stripe.sessions[0]), { cookie });
    expect(response.status).toBe(200);
    return (await response.text()).match(/<main.*<\/main>/s)![0].replace(/<[^>]+>/g, " ").replaceAll("&#39;", "'").replace(/\s+/g, " ");
  }

  it.each<[CountryCode, PlanName, string]>([
    ["AU", "yearly", "Free until 6 January, then A$59 a year."],
    ["NZ", "monthly", "Free until 6 January, then NZ$15 a month."],
    ["SG", "yearly", "Free until 5 January, then S$50 a year."],
  ])("says when a trial in %s ends and what it costs then (%s)", async (country, plan, expected) => {
    const text = await welcome({ country, plan });
    expect(text).toContain(`You're on Premium ${expected} What you've unlocked`);
    expect(text.match(/\$/g)).toHaveLength(1);
  });

  it("says when the next payment is if there was no trial", async () => {
    const text = await welcome({}, "active");
    expect(text).toContain("You're on Premium A$59 a year. Your next payment is on 30 December 2027. What you've unlocked");
    expect(text).not.toMatch(/trial|Free until/);
  });

  it("explains each thing they've unlocked, with a button that says what it does", async () => {
    await choose();
    pay(stripe.sessions[0]);
    const main = (await (await get(returnPath(stripe.sessions[0]), { cookie })).text()).match(/<main.*<\/main>/s)![0];
    const words = (part: string) => part.replace(/<svg.*?<\/svg>/gs, "").replace(/<[^>]+>/g, " ").replaceAll("&#39;", "'").replace(/\s+/g, " ").trim();
    expect(words(main)).toContain("What you've unlocked Four things you can now do that aren't on the free plan. Directions in Google Maps");
    const features = main.match(/<article.*?<\/article>/gs)!;
    expect(features.map(words)).toEqual([
      "Directions in Google Maps Open any day of a trip in Google Maps, with that day's stops already added. Choose a trip to open",
      `${PLANS_PER_USER_PER_DAY} AI plans a day Ask Llama to plan a new trip whenever you like. The free plan stops at ${FREE_PLANS_PER_MONTH} a month. Plan a new trip`,
      "Optimised routes Reorder a day's stops so you spend less time getting between them. Optimise a trip",
      "Offline trips Save a trip to your phone and open it without internet, like on a plane. Save a trip offline",
    ]);
    expect(features.map((feature) => feature.match(/<a class="button ink" href="([^"]*)"/)?.[1]))
      .toEqual(["/trips", "/new", "/premium/soon/route", "/premium/soon/offline"]);
    expect(main).toContain('To switch plan or cancel, go to <a href="/account">your account</a>.');
    // Every drawing is only decoration.
    for (const [svg] of main.matchAll(/<svg[^>]*>/g)) expect(svg).toContain('aria-hidden="true"');
    expect(main).not.toMatch(/ style="|<script| on\w+="/);
  });

  it.each<[string, string, Record<string, unknown>, string]>([
    ["cancelled", "active", { cancel_at_period_end: true }, "To keep Premium, go to your account."],
    ["had a payment fail", "past_due", {}, "There's a problem with your payment. To fix it, go to your account."],
  ])("ends with what someone who has since %s can do", async (_, status, change, expected) => {
    expect(await welcome({}, status, (s) => void Object.assign(s, change))).toContain(expected.replace("account.", "account ."));
  });

  it.each<[string, string, Record<string, unknown>, string]>([
    ["cancelled during the trial", "trialing", { cancel_at_period_end: true }, "Premium ends on 6 January."],
    ["cancelled after paying", "active", { cancel_at_period_end: true }, "Premium ends on 30 December 2027."],
    ["had a payment fail", "past_due", {}, "You're on Premium What you've unlocked"],
  ])("promises nothing about charges to someone who has since %s", async (_, status, change, expected) => {
    const text = await welcome({}, status, (s) => void Object.assign(s, change));
    expect(text).toContain(expected);
    expect(text).not.toMatch(/charged|next payment|Free until|A\$|switch plan/);
  });

  it.each([["trialing", "Free until 6 January."], ["active", "Your next payment is on 30 December 2027."]])(
    "names no price if another plan comes next (%s)", async (status, expected) => {
      const text = await welcome({}, status, (s) => void switching(stripe, s, "monthly", s.items.data[0].current_period_end));
      expect(text).toContain(`You're on Premium ${expected} What you've unlocked`);
    });

  it.each<[string, () => void]>([
    ["price", () => void delete stripe.prices.find((p) => p.id === "price_yearly")!.currency_options.aud],
    ["plan", () => void (stripe.prices.find((p) => p.id === "price_yearly")!.recurring.interval = "week")],
  ])("leaves out a %s it doesn't know", async (_, forget) => {
    const text = await welcome({}, "trialing", forget);
    expect(text).toContain("You're on Premium Free until 6 January. What you've unlocked");
    expect(text).not.toMatch(/null|undefined|NaN|A\$/);
  });
});

describe("who can use these pages", () => {
  const signedOut = { cookie: undefined };

  it("sends signed-out people to sign in, then back to Premium", async () => {
    expect(await choose({}, signedOut)).toBe("/login?next=%2Fpremium");
    expect(stripe.calls).toEqual([]);
  });

  it("sends signed-out people back to the welcome page they were on", async () => {
    const path = "/premium/welcome?session_id=cs_test_1&trip=abc";
    const response = await get(path);
    expect(response.status).toBe(303);
    const login = response.headers.get("location")!;
    expect(login).toBe(`/login?next=${encodeURIComponent(path)}`);
    // Signing in keeps the whole address.
    expect((await get(login, { cookie })).headers.get("location")).toBe(path);
  });

  it.each([
    ["without a webhook secret", { STRIPE_WEBHOOK_SECRET: "" }],
    ["without a Stripe key", { STRIPE_SECRET_KEY: "" }],
    ["with a live key where anyone can sign in", { STRIPE_SECRET_KEY: "sk_live_x", SHOW_CODES: "true" }],
  ])("shows none of them while sales are off (%s), signed in or not", async (_, off) => {
    for (const who of [cookie, undefined]) {
      const o = { cookie: who, env: off };
      for (const response of [
        await post("/premium/checkout", { plan: "yearly", country: "AU" }, o),
        await get("/premium/welcome?session_id=cs_test_1", o),
        await get("/premium/start?plan=yearly&country=AU", o),
      ]) {
        expect(response.status).toBe(404);
        expect(await response.text()).toContain("Page not found");
      }
    }
    expect(stripe.calls).toEqual([]);
  });

  it("lets forms lead to Stripe's pages, and nowhere else", async () => {
    const policy = (await get("/")).headers.get("content-security-policy")!;
    expect(policy.split(/;\s*/)).toContain("form-action 'self' https://checkout.stripe.com https://invoice.stripe.com");
  });
});
