import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { User } from "../src/auth";
import { type Billing, getBilling } from "../src/billing";
import { offerTerms } from "../src/checkout";
import { type CountryCode, FREE_PLANS_PER_MONTH, PLANS_PER_USER_PER_DAY } from "../src/config";
import { blankPlan } from "../src/planner";
import { premiumState } from "../src/premium";
import { addTrip } from "../src/trips";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import {
  brokenDb, catchLogs, ensureCustomer, editBilling, from, get, IN_A_WEEK, NEXT_YEAR, NOW, type Page, post, readPage, resetDb, signIn, stopClock,
  subscribe,
} from "./helpers";

const OFFER = 'action="/premium/checkout"', START = '<form class="buy-form" method="get" action="/premium/start">';
const NOT_SOLD = "Premium is available in Australia, New Zealand and Singapore for now";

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

const visit = (path: string, o: Parameters<typeof readPage>[1] = {}) => readPage(path, { cookie, ...o });
const newTrip = (owner = user) => addTrip(env, owner.id, "Kyoto", "2027-04-02", "2027-04-03", blankPlan(2));
const row = async () => (await getBilling(env, user.id))!;

/** Someone with a subscription that the database has heard about. */
const subscriber = (o?: Record<string, unknown>, country?: CountryCode) => subscribe(stripe, user, o, country);

const FREE = "Free includes unlimited trips with friends and 5 AI plans a month.";
const PREMIUM = "Premium gives you everything in Free, plus 10 AI plans a day Directions in Google Maps Optimised routes Offline trips";
/** What is said between choosing a country and the button, for Australia. The styles hide what goes with the other choice. */
const CHOICE = "How often to pay Yearly Monthly A$59 a year That's A$4.92 a month A$12 a month Or save 59% by paying yearly";

/** What each plan has, which everyone sees, and one way to pay. */
function expectOffer({ main, text }: Page) {
  expect(main).toContain(OFFER);
  expect(main).not.toContain("/account");
  for (const list of [FREE, PREMIUM]) expect(text).toContain(list);
}

/** Someone with a subscription sees what is in each plan and a way to their account, but nothing for sale and no price. */
function expectMember({ html, main, text }: Page) {
  expect(html).toContain("<title>Llama Premium | Llama</title>");
  expect(main).toContain("<h1>Llama Premium</h1>");
  expect(main).toContain('href="/account"');
  for (const offer of ["/premium/checkout", "/premium/start", "/account/card", 'type="radio"', "<select"]) expect(main).not.toContain(offer);
  expect(text).not.toMatch(/Paying from|free trial|Subscribe|Save \d|\$\d|null|undefined|NaN/);
  for (const list of [FREE, PREMIUM]) expect(text).toContain(list);
}

describe("premiumState", () => {
  const billing = (o: Partial<Billing>) => ({
    status: "active", currentPeriodEnd: 5, cancelAt: null, nextPlan: null, nextChangeAt: null, trialUsedAt: 1, ...o,
  }) as Billing;
  const ending = { cancelAt: 5 }, change = { nextPlan: "monthly", nextChangeAt: 5 } as const;

  it.each<[string, Partial<Billing>, string]>([
    ...["past_due", "unpaid", "paused"].map((status): [string, Partial<Billing>, string] =>
      ["failed before anything else", { status, ...ending, ...change }, "failed"]),
    ["ending before switching", { ...ending, ...change }, "ending"],
    ["ending during a trial", { status: "trialing", ...ending }, "ending"],
    ["ending before the period does", { cancelAt: 4 }, "ending"], ["ending, with no period known", { cancelAt: 6, currentPeriodEnd: null }, "ending"],
    ["set to end after the next payment", { cancelAt: 6 }, "active"], ["the same during a trial", { status: "trialing", cancelAt: 6 }, "trial"],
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
  it("is on one page, called Get Llama Premium", async () => {
    for (const who of [cookie, undefined]) {
      const page = await visit("/premium", { cookie: who });
      expect(page.html).toContain("<title>Get Llama Premium | Llama</title>");
      expect(page.main).toContain("<h1>Plan more. <span>Take it all with you.</span></h1>");
      // A large zero makes the free plan look like the better deal.
      expect(page.text).not.toMatch(/\$0/);
      // It starts with Premium, because that's what the page is for.
      expect(page.text).toContain(`Take it all with you. ${PREMIUM} ${FREE}`);
      expect(page.main).toMatch(/<label>Paying from <select name="country" autocomplete="off">/);
      expect(page.main.match(/Start 7-day free trial<\/button>/g)).toHaveLength(1);
      expect(page.text).not.toMatch(/fair use|unlimited AI/i);
    }
  });

  it("shows both plans, each with its price once, and starts with yearly", async () => {
    const page = await visit("/premium");
    expectOffer(page);
    expect(page.text).toContain(`${CHOICE} Start 7-day free trial Cancel any time. Read our terms and refund policy.`);
    for (const price of ["A$59", "A$12"]) expect(page.text.split(price)).toHaveLength(2);
    expect(page.selected).toEqual(["yearly"]);
    expect(page.main).toMatch(/<legend class="unseen">[^<]+<\/legend>/);
    expect(page.main.match(/<input type="radio"/g)).toHaveLength(2);
    expect(page.main).toContain("Start 7-day free trial</button>");
    expect(page.hidden(OFFER)).toEqual({ country: "AU", terms: offerTerms("AU", true) });
    expect(stripe.calls).toEqual([]);
  });

  it("says what Premium adds before the price, with the country, the price and the button together", async () => {
    for (const who of [cookie, undefined]) {
      const { text } = await visit("/premium", { cookie: who });
      expect(text).toContain(`${PREMIUM} ${FREE} Paying from Australia New Zealand Singapore Change ${CHOICE} Start 7-day free trial`);
    }
  });

  it("links to the terms and refund policy, and only where it's sold", async () => {
    const LINKS = 'Cancel any time. <span>Read our <a href="/terms">terms</a> and <a href="/refunds">refund policy</a>.</span></p>';
    for (const who of [cookie, undefined]) expect((await visit("/premium", { cookie: who })).main.split(LINKS)).toHaveLength(2);
    await subscriber();
    expect((await visit("/premium")).main).not.toMatch(/\/terms|\/refunds/);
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
    expect(page.text).toContain("NZ$15 a month Or save 58% by paying yearly Subscribe Cancel any time.");
    expect(page.text).not.toContain("Free until");
    expect(page.selected).toEqual(["monthly"]);
    // Trying again works.
    const again = await post("/premium/checkout", { ...page.hidden(OFFER), plan: "monthly" }, { cookie });
    expect(again.headers.get("location")).toMatch(/^https:\/\/checkout\.stripe\.com\//);
  });

  it.each(["/premium", "/premium?problem=checking"])(
    "isn't shown at %s if it can't be told whether they have Premium", async (path) => {
      await subscriber();
      const response = await get(path, { cookie, env: brokenDb("FROM billing") });
      expect(response.status).toBe(500);
      const html = await response.text();
      expect(html).toContain("Something went wrong");
      expect(html).not.toMatch(/premium\/checkout|free trial|Subscribe|A\$/);
      expect(logs.text()).toContain("D1 is down");
    });

  it("has no trial for someone who has subscribed before", async () => {
    await subscriber({ status: "canceled", trial_start: 1_790_000_000, cancel_at: 1_795_000_000 });
    const page = await visit("/premium");
    expectOffer(page);
    expect(page.text).toContain(`${CHOICE} Subscribe Cancel any time. Read our terms and refund policy.`);
    expect(page.text).not.toMatch(/Free until|trial/);
    expect(page.main).toContain("Subscribe</button>");
  });

  it("leaves the day the trial ends to the payment form, so the page has fewer numbers on it", async () => {
    const page = await visit("/premium");
    expect(page.text).not.toContain("Free until");
    expect(page.html).toContain("Free until 5 January, then A$59 a year.");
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
    expect(page.text).toContain("Optimised routes are part of Premium. Put each day's stops in the order that means the least travelling.");
    expect(page.hidden(OFFER)).toEqual({ country: "AU", trip, terms: offerTerms("AU", true) });
    expect(page.main).toContain(`href="/trips/${trip}">Back to Kyoto</a>`);
  });

  it("explains AI plans with the limits that the site keeps to", async () => {
    expect((await visit("/premium?feature=plans")).text)
      .toContain(`Plan more. Take it all with you. Premium includes ${PLANS_PER_USER_PER_DAY} AI plans a day, instead of ${FREE_PLANS_PER_MONTH} a month. ${PREMIUM}`);
  });

  it("carries nobody else's trip", async () => {
    const theirs = await newTrip((await signIn("ana@example.com")).user);
    const page = await visit(`/premium?trip=${theirs}`);
    expect(page.main).not.toContain(theirs);
    expect(page.text).not.toContain("Kyoto");
  });
});

describe("countries", () => {
  it("sets the prices shown, unless the visitor chooses another", async () => {
    const here = (await visit("/premium", from("NZ"))).text;
    expect(here).toContain("NZ$75 a year");
    expect(here).toContain("That's NZ$6.25 a month");
    const chosen = (await visit("/premium?country=SG", from("NZ"))).text;
    expect(chosen).toContain("S$50 a year");
    // Rounded up from S$4.166.
    expect(chosen).toContain("That's S$4.17 a month");
    expect(chosen).toContain("S$10 a month");
    expect(chosen).not.toMatch(/NZ\$|A\$/);
  });

  it("can be changed without losing anything", async () => {
    const trip = await newTrip();
    const page = await visit(`/premium?feature=route&trip=${trip}&plan=monthly`, from("NZ"));
    const form = '<form class="country" method="get" action="/premium" data-country-form="true">';
    expect(page.main).toContain(form);
    expect(page.hidden(form)).toEqual({ feature: "route", trip, plan: "monthly" });
    expect(page.main).toMatch(/<label>Paying from <select name="country" autocomplete="off">/);
    expect(page.main).toContain('<option value="NZ" selected="">New Zealand</option>');
    expect(page.main.match(/selected=""/g)).toHaveLength(1);
    // It applies by itself, so the button is only there without JavaScript.
    expect(page.main).toMatch(/<\/label><noscript><button class="button quiet">Change<\/button><\/noscript><\/form>/);
    expect((await visit("/premium")).hidden(form)).toEqual({});
  });

  it("where Premium isn't sold are told so, with a way to choose one where it is", async () => {
    const trip = await newTrip();
    for (const who of [cookie, undefined]) {
      const page = await visit(`/premium?feature=route&trip=${trip}&plan=monthly`, { ...from("FR"), cookie: who });
      expect(page.text).toContain(NOT_SOLD);
      expect(page.text).toContain("Optimised routes are part of Premium.");
      expect(page.main).not.toMatch(/<form|type="radio"|\$\d/);
      for (const list of [FREE, PREMIUM]) expect(page.text).toContain(list);
      for (const [code, name] of [["AU", "Australia"], ["NZ", "New Zealand"], ["SG", "Singapore"]]) {
        expect(page.main).toContain(`<a href="/premium?country=${code}&plan=monthly&feature=route&trip=${trip}">${name}</a>`);
      }
    }
  });
});

describe("signed out", () => {
  /** Where the button leads with a plan chosen, as the browser would send it. */
  async function start(page: Page, plan: string) {
    const response = await get(`/premium/start?${new URLSearchParams({ ...page.hidden(START), plan })}`);
    expect(response.status).toBe(302);
    return response.headers.get("location")!;
  }
  const next = (path: string) => `/login?next=${encodeURIComponent(path)}`;

  it("shows the same offer, and says they'll sign in first", async () => {
    const page = await visit("/premium", { cookie: undefined });
    expect(page.text).toContain(`${CHOICE} Start 7-day free trial`);
    expect(page.main).toContain(START);
    expect(page.main).not.toContain(OFFER);
    expect(page.selected).toEqual(["yearly"]);
    expect(page.main.match(/<input type="radio"/g)).toHaveLength(2);
    // Whether they have had a trial isn't known yet, so no date is promised.
    expect(page.text).toContain("Free trial for new members. Cancel any time. Read our terms and refund policy.");
    expect(page.text).not.toContain("Free until");
    expect(await start(page, "yearly")).toBe(next("/premium?country=AU&plan=yearly&pay=1"));
  });

  it("comes back to the same offer after signing in", async () => {
    const trip = await newTrip();
    const page = await visit(`/premium?feature=route&trip=${trip}`, { ...from("NZ"), cookie: undefined });
    expect(page.hidden(START)).toEqual({ country: "NZ", feature: "route", trip });
    const login = await start(page, "monthly");
    expect(login).toBe(next(`/premium?country=NZ&plan=monthly&feature=route&trip=${trip}&pay=1`));
    // Signing in keeps the whole address, and they may be somewhere else by then.
    const after = await visit((await get(login, { cookie })).headers.get("location")!, from("SG"));
    expect(after.text).toContain("NZ$15 a month");
    expect(after.text).toContain("Optimised routes are part of Premium.");
    expect(after.selected).toEqual(["monthly"]);
    expect(after.hidden(OFFER)).toEqual({ country: "NZ", trip, terms: offerTerms("NZ", true) });
  });

  it("carries the address through the sign-in form", async () => {
    const path = "/premium?country=NZ&plan=monthly&pay=1";
    const page = await visit(next(path), { cookie: undefined });
    expect(page.hidden("<form")).toEqual({ next: path });
  });

  it("drops anything it doesn't know", async () => {
    const trip = crypto.randomUUID();
    const from = async (query: string) => (await get(`/premium/start?${query}`)).headers.get("location");
    expect(await from("plan=weekly&country=SG")).toBe(next("/premium?country=SG&pay=1"));
    expect(await from("plan=monthly&country=FR")).toBe(next("/premium?plan=monthly&pay=1"));
    expect(await from(`feature=toString&trip=${trip}&other=1&problem=checkout`)).toBe(next(`/premium?trip=${trip}&pay=1`));
    for (const bad of ["", "abc", `${trip}x`, `x${trip}`, "../trips", "https://evil.test"]) {
      expect(await from(`trip=${encodeURIComponent(bad)}`)).toBe(next("/premium?pay=1"));
    }
    expect(await from("")).toBe(next("/premium?pay=1"));
  });

  it("doesn't carry a trip of someone else's past signing in", async () => {
    const theirs = await newTrip((await signIn("ana@example.com")).user);
    const login = (await get(`/premium/start?trip=${theirs}`)).headers.get("location")!;
    const page = await visit((await get(login, { cookie })).headers.get("location")!);
    expect(page.main).not.toContain(theirs);
  });

  it("can't break the page by what's in the address", async () => {
    const page = await visit(`/premium?trip=${encodeURIComponent('"><b>\\ //evil.test&next=/x')}`, { cookie: undefined });
    expect(page.main).not.toMatch(/<b>|evil/);
    expect(page.hidden(START)).toEqual({ country: "AU" });
  });

  it("isn't asked to sign in again if they already have", async () => {
    const login = (await get("/premium/start?plan=monthly", { cookie })).headers.get("location")!;
    expect((await get(login, { cookie })).headers.get("location")).toBe("/premium?plan=monthly&pay=1");
  });
});

describe("someone who already has a subscription", () => {
  it.each<[string, Record<string, unknown>]>([
    ["on trial", { status: "trialing", periodEnd: IN_A_WEEK }],
    ["active", {}],
    ["cancelled but still paid up", { cancel_at: NEXT_YEAR }],
  ])("(%s) is told they're on Premium and where to manage it", async (_, o) => {
    await subscriber(o);
    const page = await visit("/premium");
    expectMember(page);
    expect(page.text).toContain("You're on Premium");
    expect(page.main).not.toContain('role="alert"');
  });

  it("(waiting to switch plan) is told the same", async () => {
    await subscriber();
    await editBilling({ next_plan: "monthly", next_change_at: NEXT_YEAR * 1000 });
    const page = await visit("/premium");
    expectMember(page);
    expect(page.text).toContain("You're on Premium");
  });

  it("(paused) is told so, without blaming a payment", async () => {
    await subscriber({ status: "paused" });
    const page = await visit("/premium");
    expectMember(page);
    expect(page.text).toContain("Premium is paused.");
    expect(page.text).not.toMatch(/payment|You're on Premium/);
  });

  it.each(["past_due", "unpaid"])("(%s) is told about the payment instead", async (status) => {
    await subscriber({ status });
    const page = await visit("/premium");
    expectMember(page);
    expect(page.text).toContain("There's a problem with your payment");
    expect(page.text).not.toContain("You're on Premium");
  });

  it("is offered nothing, whatever the address says", async () => {
    await subscriber();
    const trip = await newTrip();
    const query = `country=SG&plan=monthly&feature=route&trip=${trip}&pay=1`;
    for (const problem of ["", "checkout", "changed", "checking", "nonsense"]) {
      const page = await visit(`/premium?${query}&problem=${problem}`, from("FR"));
      expectMember(page);
      expect(page.text).not.toMatch(/payment page|earlier payment|has changed|available in/);
      expect(page.main).toContain(`href="/trips/${trip}">Back to Kyoto</a>`);
    }
  });
});

describe("messages", () => {
  const MESSAGES = {
    checkout: "We couldn't open the payment page. Try again in a minute.",
    changed: "The price or free trial has changed since you opened this page. Check it below, then try again.",
    checking: "We're still checking an earlier payment. Wait a minute, then try again.",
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

  it("?problem=checking asks Stripe first, and says so if they have Premium now", async () => {
    stripe.addSubscription({ customer: await ensureCustomer(env, user, "AU"), periodEnd: NEXT_YEAR });
    expect((await row()).status).toBeNull();
    const page = await visit("/premium?problem=checking");
    expectMember(page);
    expect(page.text).toContain("You're on Premium");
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

  it("nothing else asks Stripe", async () => {
    await ensureCustomer(env, user, "AU");
    stripe.calls.length = 0;
    await visit("/premium?problem=checkout");
    await visit("/premium?updated=1");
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

describe("the features that aren't built yet", () => {
  const PAGES: [string, string, string][] = [
    ["route", "Optimised routes", "This will reorder a day's stops so you spend less time getting between them."],
    ["offline", "Offline trips", "This will save a trip to your phone so you can open it without internet, like on a plane."],
  ];

  it.each(PAGES)("say so to a member (%s), with a way back to their trips", async (feature, name, what) => {
    await subscriber({ status: "trialing" });
    const page = await visit(`/premium/soon/${feature}`);
    expect(page.html).toContain(`<title>${name} | Llama</title>`);
    expect(page.text).toBe(` ${name} ${what} This feature isn't built yet. Go to My trips `);
    expect(page.main).toContain('<a class="button" href="/trips">Go to My trips</a>');
  });

  it.each(PAGES)("lead someone signed out to sign in, then back (%s)", async (feature) => {
    const path = `/premium/soon/${feature}`, response = await get(path);
    expect(response.status).toBe(303);
    const login = response.headers.get("location")!;
    expect(login).toBe(`/login?next=${encodeURIComponent(path)}`);
    expect((await get(login, { cookie })).headers.get("location")).toBe(path);
  });

  it.each(PAGES)("lead someone without Premium to what it costs (%s)", async (feature) => {
    const leadsToPremium = async () => {
      const response = await get(`/premium/soon/${feature}`, { cookie });
      expect([response.status, response.headers.get("location")]).toEqual([303, "/premium"]);
    };
    await leadsToPremium();
    await subscriber({ status: "unpaid" });
    await leadsToPremium();
  });

  it("are only for the features there are, and only where there are members", async () => {
    await subscriber();
    for (const path of ["/premium/soon", "/premium/soon/maps", "/premium/soon/route/x"]) expect((await get(path, { cookie })).status).toBe(404);
    for (const who of [cookie, undefined]) {
      expect((await get("/premium/soon/route", { cookie: who, env: { STRIPE_SECRET_KEY: "" } })).status).toBe(404);
    }
  });
});

describe("a trip's Premium features", () => {
  it.each([["route", "Optimised routes"], ["offline", "Offline trips"]])("have the same names as elsewhere, and say if they aren't built yet (%s)", async (feature, name) => {
    const trip = await newTrip();
    expect((await visit(`/trips/${trip}`)).main).toContain(`<span class="name">${name}</span>`);
    await subscriber();
    expect((await visit(`/trips/${trip}`)).main).toContain(`<a href="/trips/${trip}/${feature}">${name}</a>`);
    const page = await visit(`/trips/${trip}/${feature}`);
    expect(page.main).toContain(`<h1>${name}</h1>`);
    expect(page.text).toContain("This feature isn't built yet. Back to Kyoto");
    expect(page.text).not.toMatch(/placeholder|prototype/);
  });
});

describe("the rest of the site", () => {
  it("links to Premium in the header, signed in or not", async () => {
    for (const who of [cookie, undefined]) {
      const { header } = await visit("/", { cookie: who });
      expect(header).toContain('<a href="/premium">Premium</a>');
      expect(header).not.toMatch(/pricing/i);
    }
  });

  it("has an Account menu for signed-in people, which needs no JavaScript", async () => {
    const { header } = await visit("/trips");
    const menu = header.match(/<details.*<\/details>/s)![0];
    expect(menu).toContain("<summary>Account</summary>");
    expect(menu).toContain('<a href="/account">Account</a>');
    expect(menu).toMatch(/<form method="post" action="\/logout"><button[^>]*>Sign out<\/button><\/form>/);
    expect(header.match(/Sign out/g)).toHaveLength(1);
    const signedOut = (await visit("/", { cookie: undefined })).header;
    expect(signedOut).not.toMatch(/<details|Account|Sign out/);
    expect(signedOut).toContain('<a href="/login">Sign in</a>');
  });

  it("no longer says that Premium is coming soon, or links to /pricing", async () => {
    for (const path of ["/", "/premium"]) {
      const page = await visit(path);
      expect(page.text).not.toMatch(/coming soon|can't sign up/i);
      expect(page.html).not.toContain("/pricing");
    }
    const home = await visit("/");
    expect(home.text).toContain("Premium gives you 10 AI plans a day, better routes, directions in Google Maps and your trip offline.");
    expect(home.main).toContain('<a class="button" href="/premium">Get Llama Premium</a>');
  });

  it.each(["", "?country=NZ", "?country=SG&plan=monthly&x=1"])("leads from /pricing%s to the same on /premium", async (query) => {
    for (const who of [cookie, undefined]) {
      const response = await get(`/pricing${query}`, { cookie: who });
      expect(response.status).toBe(302);
      expect(response.headers.get("location")).toBe(`/premium${query}`);
    }
  });

  it("uses no inline styles or scripts", async () => {
    const pages = [await visit("/premium"), await visit("/premium", { cookie: undefined })];
    await subscriber({ status: "past_due" });
    pages.push(await visit("/premium"));
    for (const { header, main } of pages) expect(header + main).not.toMatch(/ style="|<script| on\w+="/);
  });
});
