import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { User } from "../src/auth";
import { type Billing, ensureCustomer, getBilling, syncCustomer } from "../src/billing";
import { offerTerms } from "../src/checkout";
import type { CountryCode } from "../src/config";
import { blankPlan } from "../src/planner";
import { premiumState } from "../src/premium-pages";
import { addTrip } from "../src/trips";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import { brokenDb, catchLogs, get, post, resetDb, signIn, stopClock } from "./helpers";

const NOW = Date.UTC(2026, 11, 29);
const IN_A_WEEK = Date.UTC(2027, 0, 5) / 1000, NEXT_YEAR = Date.UTC(2028, 0, 5) / 1000;
const OFFER = 'action="/premium/checkout"', MANAGE = 'action="/premium/manage"';
const CANCEL = '<button class="button quiet" name="cancel" value="1">Cancel Premium</button>';
const NOT_SOLD = "Premium is available in Australia, New Zealand and Singapore for now";
const FAILED = "We couldn't take your payment. Update your card or approve the payment to keep Premium.";
const LOST = "We couldn't take your payment. Update your card or approve the payment to get Premium back.";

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

/** A page as HTML, as the words on it, and as the tags that matter for a form. */
async function visit(path: string, o: Parameters<typeof get>[1] = {}) {
  const response = await get(path, { cookie, ...o });
  expect(response.status).toBe(200);
  const html = (await response.text()).replaceAll("&#39;", "'").replaceAll("&amp;", "&");
  const main = html.match(/<main.*<\/main>/s)![0];
  return {
    html, main, header: html.match(/<header.*<\/header>/s)![0],
    text: main.replace(/<svg.*?<\/svg>/gs, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/ ([,.])/g, "$1"),
    /** The hidden fields of the form that starts with this. */
    hidden: (form: string) => Object.fromEntries([...main.slice(main.indexOf(form)).split("</form>")[0]
      .matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]])),
    /** The plan that is selected to begin with. */
    selected: main.match(/<input type="radio" name="plan" value="(\w+)" checked=""/g)?.map((m) => m.match(/value="(\w+)"/)![1]),
  };
}
type Page = Awaited<ReturnType<typeof visit>>;

const from = (country: string) => ({ headers: { "cf-ipcountry": country } });
const newTrip = (owner = user) => addTrip(env, owner.id, "Kyoto", "2027-04-02", "2027-04-03", blankPlan(2));
const row = async () => (await getBilling(env, user.id))!;

/** Someone with a subscription that the database has heard about. */
async function subscriber(o: Record<string, unknown> = {}, country: CountryCode = "AU") {
  const customer = await ensureCustomer(env, user, country);
  const subscription = stripe.addSubscription({ customer, periodEnd: NEXT_YEAR, ...o });
  await syncCustomer(env, customer);
  stripe.calls.length = 0;
  return subscription;
}

/** Changes the row by hand, for what a sync only saves when something is wrong in Stripe. */
const edit = (changes: Partial<Record<string, string | number | null>>) =>
  env.DB.prepare(`UPDATE billing SET ${Object.keys(changes).map((k) => `${k} = ?`).join(", ")}`)
    .bind(...Object.values(changes)).run();

/** Sets the subscription to change plan later, as the portal does. */
function switching(subscription: Record<string, any>, plan: "monthly" | "yearly", at: number) {
  stripe.schedules.push({
    id: "sub_sched_1", object: "subscription_schedule", current_phase: { start_date: subscription.created, end_date: at },
    phases: [
      { start_date: subscription.created, end_date: at, items: [{ price: subscription.items.data[0].price.id }] },
      { start_date: at, end_date: at + 30 * 86_400, items: [{ price: `price_${plan}` }] },
    ],
  });
  subscription.schedule = "sub_sched_1";
}

function expectOffer({ main, text }: Page) {
  expect(main).toContain(OFFER);
  expect(main).not.toContain(MANAGE);
  expect(text).toContain("Optimised routes, Google Maps export, offline trips and unlimited AI plans.");
}

/** They can manage what they have, and nothing is for sale. */
function expectSubscriber({ main, text }: Page) {
  expect(main).toContain(MANAGE);
  expect(main).toContain("Manage billing</button>");
  for (const offer of [OFFER, 'type="radio"', "<select"]) expect(main).not.toContain(offer);
  expect(text).not.toMatch(/Paying from|free trial for|Subscribe|Save \d|null|undefined|NaN/);
}

describe("premiumState", () => {
  const billing = (o: Partial<Billing>) => ({
    status: "active", cancelAt: null, nextPlan: null, nextChangeAt: null, trialUsedAt: 1, ...o,
  }) as Billing;
  const ending = { cancelAt: 5 }, change = { nextPlan: "monthly", nextChangeAt: 5 } as const;

  it.each<[string, Partial<Billing>, string]>([
    ...["past_due", "unpaid", "paused"].map((status): [string, Partial<Billing>, string] =>
      ["failed before anything else", { status, ...ending, ...change }, "failed"]),
    ["ending before switching", { ...ending, ...change }, "ending"],
    ["ending during a trial", { status: "trialing", ...ending }, "ending"],
    ["switching", change, "switching"],
    ["switching during a trial", { status: "trialing", ...change }, "switching"],
    ["a switch to a plan it doesn't know", { nextChangeAt: 5 }, "switching"],
    ["on trial", { status: "trialing" }, "trial"],
    ["active", {}, "active"],
  ])("%s: %o", (_, o, kind) => expect(premiumState(billing(o))).toEqual({ kind }));

  it.each([null, "canceled", "incomplete", "incomplete_expired", "something_new"])("is an offer when the status is %s", (status) => {
    // An ended subscription can keep an old date.
    for (const o of [{}, ending, change]) {
      expect(premiumState(billing({ status, ...o }))).toEqual({ kind: "offer", trial: false });
      expect(premiumState(billing({ status, ...o, trialUsedAt: null }))).toEqual({ kind: "offer", trial: true });
    }
  });

  it("is an offer with a trial for someone new", () => expect(premiumState(null)).toEqual({ kind: "offer", trial: true }));
});

describe("the offer", () => {
  it("shows both plans, each with its own terms, and starts with yearly", async () => {
    const page = await visit("/premium");
    expectOffer(page);
    expect(page.text).toContain("Yearly A$59 a year, about A$5 a month Save 59% Free until 5 January, then A$59 a year");
    expect(page.text).toContain("Monthly A$12 a month Free until 5 January, then A$12 a month");
    expect(page.text).toContain("Cancel any time.");
    expect(page.selected).toEqual(["yearly"]);
    expect(page.main).toMatch(/<legend>[^<]+<\/legend>/);
    expect(page.main.match(/<input type="radio"/g)).toHaveLength(2);
    expect(page.main).toContain("Start 7-day free trial</button>");
    expect(page.hidden(OFFER)).toEqual({ country: "AU", terms: offerTerms("AU", true) });
    expect(stripe.calls).toEqual([]);
  });

  it("is sold as shown", async () => {
    const page = await visit("/premium?plan=monthly", from("SG"));
    const response = await post("/premium/checkout", { ...page.hidden(OFFER), plan: page.selected![0] }, { cookie });
    expect(response.headers.get("location")).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(stripe.sessions[0]).toMatchObject({ currency: "sgd", metadata: { plan: "monthly" } });
  });

  it("is sold as shown to someone who has subscribed before", async () => {
    await subscriber({ status: "canceled", trial_start: 1_790_000_000 });
    const page = await visit("/premium");
    const response = await post("/premium/checkout", { ...page.hidden(OFFER), plan: "yearly" }, { cookie });
    expect(response.headers.get("location")).toMatch(/^https:\/\/checkout\.stripe\.com\//);
  });

  it("opened before the trial was used isn't sold, and the page then says what applies", async () => {
    const old = await visit("/premium?plan=monthly", from("NZ"));
    expect(old.main).toContain("Start 7-day free trial</button>");
    stripe.addSubscription({ customer: await ensureCustomer(env, user, "NZ"), status: "canceled", trial_start: 1_790_000_000 });
    const response = await post("/premium/checkout", { ...old.hidden(OFFER), plan: "monthly" }, { cookie });
    expect(stripe.sessions).toEqual([]);
    const page = await visit(response.headers.get("location")!, from("SG"));
    expect(page.text).toContain("The price or free trial has changed since you opened this page. Check it below, then try again.");
    expect(page.text).toContain("NZ$15 today, then every month");
    expect(page.selected).toEqual(["monthly"]);
    // Trying again works.
    const again = await post("/premium/checkout", { ...page.hidden(OFFER), plan: "monthly" }, { cookie });
    expect(again.headers.get("location")).toMatch(/^https:\/\/checkout\.stripe\.com\//);
  });

  it.each(["/premium", "/premium?updated=1", "/premium?problem=checking"])(
    "isn't shown at %s if it can't be told whether they have Premium", async (path) => {
      await subscriber();
      const response = await get(path, { cookie, env: brokenDb("FROM billing") });
      expect(response.status).toBe(500);
      const html = await response.text();
      expect(html).toContain("Something went wrong");
      expect(html).not.toMatch(/premium\/checkout|free trial|Subscribe|A\$/);
      expect(logs.text()).toContain("D1 is down");
    });

  it("charges someone who has subscribed before today, with no trial", async () => {
    await subscriber({ status: "canceled", trial_start: 1_790_000_000, cancel_at: 1_795_000_000 });
    const page = await visit("/premium");
    expectOffer(page);
    expect(page.text).toContain("A$59 today, then every year");
    expect(page.text).toContain("A$12 today, then every month");
    expect(page.text).not.toMatch(/Free until|trial/);
    expect(page.main).toContain("Subscribe</button>");
  });

  it.each<[string, string]>([["AU", "6 January"], ["NZ", "6 January"], ["SG", "5 January"]])(
    "uses the date in %s", async (country, date) => {
      stopClock(Date.UTC(2026, 11, 29, 14));
      expect((await visit(`/premium?country=${country}`)).text).toContain(`Free until ${date}, then`);
    });

  it.each([["monthly", "monthly"], ["yearly", "yearly"], ["weekly", "yearly"], ["", "yearly"]])(
    "with ?plan=%s selects %s", async (asked, selected) => {
      const page = await visit(`/premium?plan=${asked}`);
      expect(page.selected).toEqual([selected]);
      expect(page.main).not.toContain("weekly");
    });

  it("from a locked feature still explains it, and carries the trip", async () => {
    const trip = await newTrip();
    const page = await visit(`/premium?feature=route&trip=${trip}`);
    expectOffer(page);
    expect(page.text).toContain("Optimise route is part of Premium. Put each day's stops in the order that means the least travelling.");
    expect(page.hidden(OFFER)).toEqual({ country: "AU", trip, terms: offerTerms("AU", true) });
    expect(page.main).toContain(`href="/trips/${trip}">Back to Kyoto</a>`);
  });

  it("carries nobody else's trip", async () => {
    const theirs = await newTrip((await signIn("ana@example.com")).user);
    const page = await visit(`/premium?trip=${theirs}`);
    expect(page.main).not.toContain(theirs);
    expect(page.text).not.toContain("Kyoto");
  });
});

describe("countries", () => {
  it.each(["/premium", "/pricing"])("%s shows the visitor's prices, unless they choose", async (path) => {
    expect((await visit(path, from("NZ"))).text).toContain("NZ$75 a year");
    const chosen = (await visit(`${path}?country=SG`, from("NZ"))).text;
    expect(chosen).toContain("S$50 a year");
    expect(chosen).toContain("about S$4 a month");
    expect(chosen).not.toMatch(/NZ\$|A\$/);
  });

  it("can be changed without losing anything", async () => {
    const trip = await newTrip();
    const page = await visit(`/premium?feature=route&trip=${trip}&plan=monthly`, from("NZ"));
    const form = '<form class="actions" method="get" action="/premium">';
    expect(page.main).toContain(form);
    expect(page.hidden(form)).toEqual({ feature: "route", trip, plan: "monthly" });
    expect(page.main).toMatch(/<label>Paying from <select name="country">/);
    expect(page.main).toContain('<option value="NZ" selected="">New Zealand</option>');
    expect(page.main.match(/selected=""/g)).toHaveLength(1);
    expect(page.main).toContain("Change</button>");
    expect((await visit("/premium")).hidden(form)).toEqual({});
  });

  it("where Premium isn't sold are told so, with a way to choose one where it is", async () => {
    const trip = await newTrip();
    for (const who of [cookie, undefined]) {
      const page = await visit(`/premium?feature=route&trip=${trip}&plan=monthly`, { ...from("FR"), cookie: who });
      expect(page.text).toContain(NOT_SOLD);
      expect(page.text).toContain("Optimise route is part of Premium.");
      expect(page.main).not.toMatch(/<form|type="radio"|A\$/);
      for (const [code, name] of [["AU", "Australia"], ["NZ", "New Zealand"], ["SG", "Singapore"]]) {
        expect(page.main).toContain(`<a href="/premium?country=${code}&plan=monthly&feature=route&trip=${trip}">${name}</a>`);
      }
    }
  });
});

describe("signed out", () => {
  const signIns = (page: Page) => [...page.main.matchAll(/<a class="button" href="(\/login[^"]*)">Sign in to start<\/a>/g)].map((m) => m[1]);

  it("shows the offer as words, with one way in", async () => {
    const page = await visit("/premium", { cookie: undefined });
    expect(page.text).toContain("Yearly A$59 a year, about A$5 a month Save 59% Free until 5 January, then A$59 a year");
    expect(page.text).toContain("Monthly A$12 a month Free until 5 January, then A$12 a month");
    expect(page.main).not.toContain('type="radio"');
    expect(page.main).not.toContain(OFFER);
    expect(signIns(page)).toEqual([`/login?next=${encodeURIComponent("/premium?country=AU")}`]);
  });

  it("comes back to the same offer after signing in", async () => {
    const trip = await newTrip();
    const page = await visit(`/premium?feature=route&trip=${trip}&plan=monthly`, { ...from("NZ"), cookie: undefined });
    const [login] = signIns(page);
    // Signing in keeps the whole address, and they may be somewhere else by then.
    const next = (await get(login, { cookie })).headers.get("location")!;
    const after = await visit(next, from("SG"));
    expect(after.text).toContain("NZ$15 a month");
    expect(after.text).toContain("Optimise route is part of Premium.");
    expect(after.selected).toEqual(["monthly"]);
    expect(after.hidden(OFFER)).toEqual({ country: "NZ", trip, terms: offerTerms("NZ", true) });
  });

  it("can't be sent to another site, or break the page, by what's in the address", async () => {
    const page = await visit(`/premium?trip=${encodeURIComponent('"><b>\\ //evil.test&next=/x')}`, { cookie: undefined });
    expect(page.main).not.toContain("<b>");
    expect((await get(signIns(page)[0], { cookie })).headers.get("location")).toMatch(/^\/premium\?country=AU&trip=/);
  });
});

describe("what a subscriber sees", () => {
  it("on trial", async () => {
    await subscriber({ status: "trialing", periodEnd: IN_A_WEEK });
    const page = await visit("/premium");
    expectSubscriber(page);
    expect(page.text).toContain("Your trial ends 5 January, then A$59 a year.");
    expect(page.main).not.toContain("Cancel Premium");
  });

  it("active, yearly", async () => {
    await subscriber();
    const page = await visit("/premium");
    expectSubscriber(page);
    expect(page.text).toContain("You're on the yearly plan, A$59 a year. It renews on 5 January 2028.");
    expect(page.text).toContain("about A$5 a month");
    expect(page.main).not.toContain("Cancel Premium");
  });

  it("active, monthly", async () => {
    await subscriber({ plan: "monthly", currency: "nzd", periodEnd: IN_A_WEEK }, "NZ");
    const page = await visit("/premium");
    expect(page.text).toContain("You're on the monthly plan, NZ$15 a month. It renews on 5 January.");
    expect(page.text).not.toContain("about");
  });

  it.each([["active", NEXT_YEAR], ["trialing", IN_A_WEEK]])("cancelled but still running (%s)", async (status, periodEnd) => {
    await subscriber({ status, periodEnd, cancel_at: IN_A_WEEK });
    const page = await visit("/premium");
    expectSubscriber(page);
    expect(page.text).toContain("Premium ends 5 January.");
    expect(page.text).not.toMatch(/renews|A\$/);
    expect(page.main).not.toContain("Cancel Premium");
  });

  it("switching to monthly", async () => {
    const subscription = await subscriber({ periodEnd: IN_A_WEEK });
    switching(subscription, "monthly", IN_A_WEEK);
    const page = await visit("/premium?updated=1");
    expectSubscriber(page);
    expect(page.text).toContain("Yearly until 5 January, then A$12 a month.");
    expect(page.text).not.toMatch(/renews|trial/);
    expect(page.main).not.toContain("Cancel Premium");
  });

  it("switching when the trial ends", async () => {
    const subscription = await subscriber({ status: "trialing", periodEnd: IN_A_WEEK });
    switching(subscription, "monthly", IN_A_WEEK);
    const page = await visit("/premium?updated=1");
    expect(page.text).toContain("Yearly until 5 January, then A$12 a month. Your free trial runs until 5 January.");
    expect(page.text).not.toContain("A$59");
  });

  it("switching after the trial has turned into a paid period", async () => {
    const subscription = await subscriber({ status: "trialing", periodEnd: IN_A_WEEK });
    switching(subscription, "monthly", NEXT_YEAR);
    const page = await visit("/premium?updated=1");
    expect(page.text).toContain("Yearly until 5 January 2028, then A$12 a month. Your trial ends 5 January, then A$59 a year.");
  });

  it.each(["past_due", "unpaid", "paused"])("a payment has failed (%s)", async (status) => {
    for (const cancel_at of [null, IN_A_WEEK]) {
      await resetDb();
      ({ user, cookie } = await signIn());
      await subscriber({ status, cancel_at });
      const page = await visit("/premium");
      expectSubscriber(page);
      // Only someone whose payment is being retried still has Premium to keep.
      expect(page.text).toContain(status === "past_due" ? FAILED : LOST);
      expect(page.main).toContain(CANCEL);
      // Both buttons are in the form that opens Stripe.
      expect(page.main.slice(page.main.indexOf(MANAGE)).split("</form>")[0]).toContain(CANCEL);
    }
  });

  it("the price they pay, not today's", async () => {
    await subscriber();
    await edit({ amount: 4900 });
    const { text } = await visit("/premium");
    expect(text).toContain("A$49 a year");
    expect(text).toContain("about A$4 a month");
    expect(text).not.toContain("A$59");
  });

  it("dates where they live and the currency they pay, wherever they are", async () => {
    const late = Date.UTC(2027, 0, 4, 14) / 1000;
    await subscriber({ status: "trialing", currency: "sgd", periodEnd: late }, "SG");
    expect((await visit("/premium", from("AU"))).text).toContain("Your trial ends 4 January, then S$50 a year.");
    await edit({ country: "AU" });
    expect((await visit("/premium", from("SG"))).text).toContain("Your trial ends 5 January, then S$50 a year.");
  });

  it("no offer, whatever the address says", async () => {
    await subscriber();
    await edit({ amount: 4900 });
    const trip = await newTrip();
    const query = `country=SG&plan=monthly&feature=route&trip=${trip}`;
    // The last one asks Stripe, which puts back the price changed by hand above.
    for (const problem of ["", "checkout", "changed", "portal", "nonsense", "checking"]) {
      const page = await visit(`/premium?${query}&problem=${problem}`, from("FR"));
      expectSubscriber(page);
      expect(page.text).not.toMatch(/S\$|A\$12|payment page|earlier payment|has changed|available in/);
      expect(page.main).toContain(`href="/trips/${trip}">Back to Kyoto</a>`);
      expect(page.hidden('<form class="actions" method="post"')).toEqual({ trip });
      expect(page.text).toContain(problem === "checking" ? "A$59 a year" : "A$49 a year");
    }
  });

  describe("when something isn't known", () => {
    const nothing = { plan: null, amount: null, currency: null, current_period_end: null };

    it.each<[string, Record<string, string | number | null>, string]>([
      ["trialing", nothing, "You're on a free trial."],
      ["trialing", { current_period_end: null }, "You're on a free trial, then A$59 a year."],
      ["trialing", { plan: null }, "Your trial ends 5 January 2028."],
      ["trialing", { amount: null }, "Your trial ends 5 January 2028, then the yearly plan starts."],
      ["trialing", { currency: null }, "Your trial ends 5 January 2028, then the yearly plan starts."],
      ["active", nothing, "You have Premium."],
      ["active", { plan: null }, "You have Premium. It renews on 5 January 2028."],
      ["active", { amount: null }, "You're on the yearly plan. It renews on 5 January 2028."],
      ["active", { currency: null }, "You're on the yearly plan. It renews on 5 January 2028."],
      ["active", { current_period_end: null }, "You're on the yearly plan, A$59 a year."],
      ["active", { ...nothing, cancel_at: NEXT_YEAR * 1000 }, "Premium ends 5 January 2028."],
      ["active", { ...nothing, next_change_at: NEXT_YEAR * 1000 }, "Your current plan runs until 5 January 2028, then a new plan starts."],
      ["active", { next_change_at: NEXT_YEAR * 1000 }, "Yearly until 5 January 2028, then a new plan starts."],
      ["active", { next_change_at: NEXT_YEAR * 1000, next_plan: "monthly" }, "Yearly until 5 January 2028, then the monthly plan starts."],
      ["active", { ...nothing, next_change_at: NEXT_YEAR * 1000, next_plan: "monthly", next_amount: 1200 },
        "Your current plan runs until 5 January 2028, then the monthly plan starts."],
      ["past_due", nothing, FAILED],
    ])("(%s, %o) says what is", async (status, changes, expected) => {
      await subscriber({ status });
      await edit(changes);
      const page = await visit("/premium");
      expectSubscriber(page);
      expect(page.text).toContain(expected);
      if (changes.amount === null || changes.plan === null || changes.currency === null) expect(page.text).not.toMatch(/\$\d/);
    });
  });
});

describe("messages", () => {
  const MESSAGES = {
    checkout: "We couldn't open the payment page. Try again in a minute.",
    changed: "The price or free trial has changed since you opened this page. Check it below, then try again.",
    checking: "We're still checking an earlier payment. Wait a minute, then try again.",
    portal: "We couldn't open the billing page. Try again in a minute.",
  };

  it.each(Object.entries(MESSAGES))("?problem=%s", async (problem, message) => {
    const page = await visit(`/premium?problem=${problem}`);
    expectOffer(page);
    expect(page.main).toContain(`<p class="problem" role="alert">${message}</p>`);
    expect(page.text).not.toContain("charged");
  });

  it.each(["", "other", "toString", "constructor", "<b>"])("?problem=%s says nothing", async (problem) => {
    const page = await visit(`/premium?problem=${encodeURIComponent(problem)}`);
    expectOffer(page);
    expect(page.main).not.toContain('role="alert"');
  });

  it("shows a subscriber that the billing page didn't open", async () => {
    await subscriber();
    const page = await visit("/premium?problem=portal");
    expectSubscriber(page);
    expect(page.text).toContain(MESSAGES.portal);
  });

  it.each(["problem=checking", "updated=1"])("?%s asks Stripe first, and shows Premium if they have it now", async (query) => {
    stripe.addSubscription({ customer: await ensureCustomer(env, user, "AU"), periodEnd: NEXT_YEAR });
    expect((await row()).status).toBeNull();
    const page = await visit(`/premium?${query}`);
    expectSubscriber(page);
    expect(page.text).toContain("You're on the yearly plan");
    expect(page.main).not.toContain('role="alert"');
  });

  it("?problem=checking still shows the offer if they don't have Premium, or Stripe can't say", async () => {
    await ensureCustomer(env, user, "AU");
    for (const broken of [false, true]) {
      if (broken) stripe.fail("/v1/subscriptions", 500);
      const page = await visit("/premium?problem=checking");
      expectOffer(page);
      expect(page.text).toContain(MESSAGES.checking);
      expect(logs.error.mock.calls.length > 0).toBe(broken);
    }
  });

  it("?problem=checkout and a plain visit don't ask Stripe", async () => {
    await ensureCustomer(env, user, "AU");
    stripe.calls.length = 0;
    await visit("/premium?problem=checkout");
    await visit("/premium");
    expect(stripe.calls).toEqual([]);
  });
});

describe("coming back without paying", () => {
  /** A traveller in Singapore who chose Australia, and what they see on returning. */
  async function expectSameChoices(path: string, trip: string, plan: string) {
    const page = await visit(path, from("SG"));
    expectOffer(page);
    expect(page.text).toContain("A$59 a year");
    expect(page.text).not.toContain("S$");
    expect(page.selected).toEqual([plan]);
    expect(page.hidden(OFFER)).toEqual({ country: "AU", trip, terms: offerTerms("AU", true) });
  }

  it.each(["yearly", "monthly"])("from Checkout keeps the country, plan (%s) and trip", async (plan) => {
    const trip = await newTrip();
    await post("/premium/checkout", { plan, country: "AU", trip, terms: offerTerms("AU", true) }, { cookie, ...from("SG") });
    await expectSameChoices(stripe.sessions[0].cancel_url.replace("https://llama.test", ""), trip, plan);
  });

  it("because of a problem keeps them too", async () => {
    const trip = await newTrip();
    stripe.fail("/v1/prices", 500);
    const response = await post("/premium/checkout", { plan: "yearly", country: "AU", trip, terms: offerTerms("AU", true) }, { cookie, ...from("SG") });
    expect(response.headers.get("location")).toContain("problem=checkout");
    await expectSameChoices(response.headers.get("location")!, trip, "yearly");
  });
});

describe("the rest of the site", () => {
  it("links to Premium in the header for signed-in people", async () => {
    expect((await visit("/trips")).header).toContain('<a href="/premium">Premium</a>');
    expect((await visit("/", { cookie: undefined })).header).not.toContain("/premium");
    expect((await visit("/trips", { env: { STRIPE_SECRET_KEY: "" } })).header).not.toContain("/premium");
  });

  it("no longer says that Premium is coming soon", async () => {
    for (const path of ["/", "/pricing", "/premium"]) expect((await visit(path)).text).not.toMatch(/coming soon|can't sign up/i);
    expect((await visit("/")).text).toContain("Premium is for when you're on the road: better routes, Google Maps and your trip offline.");
  });

  it("leads from /pricing to /premium, with the country if they chose one", async () => {
    const plain = await visit("/pricing", from("NZ"));
    expect(plain.main).toContain('<a class="button" href="/premium">Get Premium</a>');
    expect(plain.text).toContain("NZ$0");
    expect(plain.text).toContain("NZ$15 a month or NZ$75 a year, which works out at about NZ$6 a month");
    expect((await visit("/pricing?country=SG")).main).toContain('href="/premium?country=SG"');
    expect((await visit("/pricing?country=FR", from("NZ"))).main).toContain('href="/premium"');
  });

  it("shows Australian prices on /pricing where Premium isn't sold", async () =>
    expect((await visit("/pricing", from("FR"))).text).toContain("A$59 a year"));

  it("shows a subscriber the same /pricing", async () => {
    const before = (await visit("/pricing")).main;
    await subscriber();
    expect((await visit("/pricing")).main).toBe(before);
  });

  it("uses no inline styles or scripts", async () => {
    await subscriber({ status: "past_due" });
    const failed = await visit("/premium");
    for (const { main } of [failed, await visit("/premium", { cookie: undefined }), await visit("/pricing")]) {
      expect(main).not.toMatch(/ style="|<script| on\w+="/);
    }
  });
});
