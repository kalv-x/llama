import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import guide from "../docs/setup-guide.md?raw";
import packageJson from "../package.json";
import type { User } from "../src/auth";
import { getBilling, syncCustomer } from "../src/billing";
import { DAY, STRIPE_API_VERSION } from "../src/config";
import * as shortcuts from "../src/dev";
import { syncAndWelcome } from "../src/emails";
import { stripeFor } from "../src/stripe";
import { WEBHOOK_EVENTS } from "../src/webhook";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import {
  catchLogs, editBilling, ensureCustomer, from, get, IN_A_WEEK, NOW, post, readPage, resetDb, signIn, stopClock, subscribe, switching,
} from "./helpers";

const DEV = { DEV_MODE: "true" };
const NAMES = ["code", "trial-started", "paid", "trial-ending", "renewal"];

let stripe: FakeStripe;
let user: User;
let cookie: string;

beforeEach(async () => {
  await resetDb();
  stopClock(NOW);
  stripe = fakeStripe();
  ({ user, cookie } = await signIn());
});

/** The page, and each email as its frame shows it. */
async function emails(who?: string, settings: Record<string, string> = {}) {
  const o = { cookie: who, env: { ...DEV, ...settings } };
  const page = await readPage("/dev/emails", o);
  const frames = [...page.main.matchAll(/<iframe[^>]* src="([^"]+)"/g)].map((m) => m[1]);
  const shown = await Promise.all(frames.map(async (address) => {
    const response = await get(address, o);
    expect(response.status).toBe(200);
    return { address, response, html: (await response.text()).replaceAll("&#39;", "'") };
  }));
  return { page, shown, words: Object.fromEntries(shown.map((e) => [e.address.split("/").at(-1), e.html])) };
}

describe("seeing the emails", () => {
  it.each([
    ["the live site", {}], ["the live site with a sandbox key", { STRIPE_SECRET_KEY: "sk_test_x" }],
    ["a test site online", { SHOW_CODES: "true" }], ["a computer with a live key", { ...DEV, STRIPE_SECRET_KEY: "sk_live_x" }],
  ])("doesn't exist on %s", async (_, settings) => {
    catchLogs();
    for (const path of ["/dev/emails", ...NAMES.map((name) => `/dev/emails/${name}`)]) {
      expect((await get(path, { cookie, env: settings })).status).toBe(404);
    }
  });

  it("works without any keys, signed in or not", async () => {
    for (const who of [undefined, cookie]) {
      const { page } = await emails(who, { STRIPE_SECRET_KEY: "", STRIPE_WEBHOOK_SECRET: "", RESEND_API_KEY: "" });
      expect(page.text).toContain("sample details");
    }
  });

  it("shows every email, with its subject, to someone without Premium", async () => {
    const { page, shown, words } = await emails(cookie);
    expect(shown.map((e) => e.address)).toEqual(NAMES.map((name) => `/dev/emails/${name}`));
    for (const subject of [
      "123456 is your Llama sign-in code", "Your free trial of Llama Premium has started", "Your Llama Premium plan has started",
      "Your free trial ends tomorrow", "Your Llama Premium plan renews on 29 December",
    ]) expect(page.text).toContain(subject);
    expect(words.code).toContain("Your Llama sign-in code is 123456");
    expect(words["trial-started"]).toContain("Your trial is free until 5 January. We'll then charge you A$59 a year until you cancel.");
    expect(words.paid).toContain("You've paid A$59 for the year. Your next payment is A$59 on 29 December 2027, then the same each year.");
    expect(words["trial-ending"]).toContain("On 5 January, we'll charge you A$59 for a year of Llama Premium.");
    expect(words.renewal).toContain("We'll charge you A$59 for another year of Llama Premium.");
  });

  it("uses a member's own plan, price and dates", async () => {
    await subscribe(stripe, user, { status: "trialing", plan: "monthly", currency: "nzd", periodEnd: IN_A_WEEK - 2 * 86_400 }, "NZ");
    const { page, words } = await emails(cookie);
    expect(page.text).not.toContain("sample details");
    expect(words["trial-started"]).toContain("Your trial is free until 3 January. We'll then charge you NZ$15 a month until you cancel.");
    expect(words["trial-ending"]).toContain("On 3 January, we'll charge you NZ$15 for a month of Llama Premium.");
    expect(words.paid).toContain("You've paid NZ$15 for the month.");
    // Only yearly plans get this one.
    expect(words.renewal).toContain("We'll charge you NZ$75 for another year of Llama Premium.");
  });

  it("mentions a move to monthly that is waiting", async () => {
    const renews = Date.UTC(2027, 11, 29) / 1000;
    const subscription = await subscribe(stripe, user, { periodEnd: renews });
    switching(stripe, subscription, "monthly", renews);
    await syncCustomer(env, subscription.customer);
    const { page, words } = await emails(cookie);
    expect(page.text).toContain("Your Llama Premium plan changes to monthly on 29 December");
    expect(words.paid).toContain("you'll move to the monthly plan. We'll charge you A$12 then, and each month until you cancel.");
    expect(words["trial-ending"]).toContain("A$59 for a year");
  });

  it.each([
    ["has ended", { status: "canceled" }], ["has no price that is known", { status: "active", amount: null }],
  ])("uses sample details if their subscription %s", async (_, changes) => {
    await subscribe(stripe, user);
    await editBilling(changes);
    expect((await emails(cookie)).page.text).toContain("sample details");
  });

  it("shows the very email that is sent", async () => {
    const subscription = await subscribe(stripe, user, { status: "trialing", periodEnd: IN_A_WEEK });
    await syncAndWelcome({ ...env, SITE_URL: "http://localhost:8787" }, subscription.customer);
    const [sent] = stripe.emails, { page, words } = await emails(cookie);
    expect(page.text).toContain(sent.subject);
    expect(words["trial-started"].replace('\n<base target="_blank">', "")).toBe(sent.html!.replaceAll("&#39;", "'"));
  });

  it("sends nothing, asks Stripe nothing and marks nothing as sent", async () => {
    await subscribe(stripe, user, { status: "trialing", periodEnd: IN_A_WEEK });
    const before = await getBilling(env, user.id);
    await emails(cookie);
    expect(stripe.emails).toEqual([]);
    expect(stripe.calls).toEqual([]);
    expect(await getBilling(env, user.id)).toEqual(before);
    expect(before).toMatchObject({ startedEmailFor: null, trialEmailFor: null, renewalEmailFor: null });
  });

  it("keeps Llama's own page strict, and each email shut in", async () => {
    const page = await get("/dev/emails", { env: DEV });
    expect(page.headers.get("content-security-policy")).toBe((await get("/", { env: DEV })).headers.get("content-security-policy"));
    expect(await page.text()).not.toMatch(/ style="|<style/);
    for (const { response } of (await emails()).shown) {
      const policy = response.headers.get("content-security-policy")!.split("; ");
      expect(policy).toEqual(expect.arrayContaining([
        "default-src 'none'", "style-src 'unsafe-inline'", "frame-ancestors 'self'", "base-uri 'none'", "form-action 'none'",
      ]));
      expect(policy.join()).not.toMatch(/script|allow-same-origin/);
      expect(policy.some((rule) => rule.startsWith("sandbox"))).toBe(true);
      expect(response.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    }
  });

  it("is linked from the bar for testing, and has no page for other names", async () => {
    expect((await readPage("/", { env: DEV })).html).toContain('<a href="/dev/emails">See the emails</a>');
    expect(await (await get("/")).text()).not.toContain("/dev/emails");
    expect((await get("/dev/emails/other", { env: DEV })).status).toBe(404);
  });
});

const SKIP = "/dev/next-payment", SKIP_WORDS = "Skip to the next payment (about 15 seconds)";
const people = async () => (await env.DB.prepare("SELECT email FROM users").all<{ email: string }>()).results.map((u) => u.email);

/** Presses a button on the dark bar. */
const press = (path: string, who: string | undefined = undefined, settings: Record<string, string> = {}) =>
  post(path, {}, { cookie: who, env: { ...DEV, ...settings } });

/** Becomes someone new, and gives their cookie. */
async function become(path: string): Promise<string> {
  const response = await press(path, cookie);
  expect(response.status).toBe(303);
  return response.headers.get("set-cookie")!.split(";")[0];
}

const see = (path: string, who: string) => readPage(path, { cookie: who, env: DEV, ...from("AU") });
const receipts = async (who: string) => [...(await see("/account", who)).main.matchAll(/>Download </g)].length;
/** What the bar offers on a page. */
const bar = async (who?: string) => (await (await get("/", { cookie: who, env: DEV })).text()).match(/<form class="test-site.*?<\/form>/s)![0];

/** Skips to the next payment, and checks that it leads to the Account page. */
async function skip(who: string) {
  expect((await press(SKIP, who)).headers.get("location")).toBe("/account");
}

/** Follows a shortcut that didn't work to the page that says why. */
async function whatWentWrong(response: Response, who: string) {
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toMatch(/^\/dev\/problem\?why=/);
  return see(response.headers.get("location")!, who);
}

/**
 * The second between questions about a test clock goes by at once, as `pause` on this clock, and so does the longest that
 * Stripe has to start moving it. Gives every wait and time limit that was set.
 */
function hurry(pause = 1000): number[] {
  const { setTimeout: real } = globalThis, waits: number[] = [];
  vi.stubGlobal("setTimeout", (work: (...given: unknown[]) => void, wait?: number, ...given: unknown[]) => (waits.push(wait ?? 0), real(() => {
    if (wait === 1000) vi.setSystemTime(Date.now() + pause);
    work(...given);
  }, wait === 1000 ? 0 : wait === 10_000 ? 50 : wait)));
  onTestFinished(() => void vi.stubGlobal("setTimeout", real));
  return waits;
}

describe("becoming a past member", () => {
  it("signs in as someone new, whose free trial is used and has ended", async () => {
    const past = await become("/dev/past-member");
    expect((await people()).filter((email) => /^test-[0-9a-f]{8}@example\.com$/.test(email))).toHaveLength(1);
    expect(stripe.subscriptions).toMatchObject([{ status: "canceled", currency: "aud", trial_start: NOW / 1000 }]);
    expect((await see("/account", past)).text).toContain("Premium ended on 29 December");
    // Whoever was signed in here before isn't any more.
    expect((await get("/account", { cookie, env: DEV })).headers.get("location")).toContain("/login");
  });

  it("offers them Premium without a trial, and charges them today", async () => {
    const past = await become("/dev/past-member"), premium = await see("/premium", past);
    expect(premium.text).toContain("Subscribe");
    expect(premium.text).not.toContain("free trial");
    await post("/premium/checkout", { ...premium.hidden("<form class=\"stack edit\""), plan: "monthly" }, { cookie: past, env: DEV });
    expect(stripe.sessions).toMatchObject([{ mode: "subscription", customer: stripe.customers[0].id }]);
    const { params } = stripe.calls.find((c) => c.method === "POST" && c.path === "/v1/checkout/sessions")!;
    expect(params.has("subscription_data[trial_period_days]")).toBe(false);
  });

  it("doesn't put them on a test clock, because they pay on Stripe's form", async () => {
    const past = await become("/dev/past-member");
    expect(stripe.testClocks).toEqual([]);
    expect(await bar(past)).not.toContain(SKIP);
  });
});

describe("becoming a paying member", () => {
  it("signs in as someone new whose trial is over and who has paid once", async () => {
    const member = await become("/dev/paying-member");
    expect((await people()).filter((email) => /^test-clock-[0-9a-f]{8}@example\.com$/.test(email))).toHaveLength(1);
    const account = await see("/account", member);
    expect(account.text).toContain("Monthly plan");
    expect(account.text).not.toContain("free trial");
    expect(account.text).toContain("Your next payment is A$12 on 29 January.");
    expect(account.text).toContain("Visa ending in 4242");
    expect(await receipts(member)).toBe(1);
    expect(account.part("account-receipts")).toContain("29 December 2026 Monthly plan A$12");
  });

  it("buys the way a real person does, at the same price", async () => {
    await become("/dev/paying-member");
    const { params } = stripe.calls.find((c) => c.method === "POST" && c.path === "/v1/subscriptions")!;
    expect(Object.fromEntries(params)).toMatchObject({
      "items[0][price]": "price_monthly", currency: "aud", trial_period_days: "7", "billing_mode[type]": "flexible",
    });
    expect(stripe.customers[0].metadata.user_id).toBe(stripe.subscriptions[0].metadata.user_id);
  });

  it("leaves Stripe's time for them where the real time is, so that their dates look right", async () => {
    await become("/dev/paying-member");
    expect(stripe.testClocks).toMatchObject([{ status: "ready", frozen_time: NOW / 1000 }]);
  });

  it("is still signed in as them if Stripe takes too long, and told where to look", async () => {
    hurry();
    stripe.clockPolls = Infinity;
    const response = await press("/dev/paying-member", cookie), member = response.headers.get("set-cookie")!.split(";")[0];
    const { text, main } = await whatWentWrong(response, member);
    expect(text).toContain("We couldn't tell if Stripe has finished");
    expect(main).toContain('href="/account?updated=1"');
    expect(text).toContain("Wait a minute, then open your account");
    expect(Date.now()).toBe(NOW + 60_000);
    stripe.clockPolls = 0;
    await skip(member);
    expect(await receipts(member)).toBe(1);
  });
});

describe("skipping to the next payment", () => {
  it("takes one more payment each time", async () => {
    const member = await become("/dev/paying-member");
    for (const [count, next] of [[2, "1 March"], [3, "29 March"], [4, "29 April"]] as const) {
      await skip(member);
      expect(await receipts(member)).toBe(count);
      expect((await see("/account", member)).text).toContain(`Your next payment is A$12 on ${next}.`);
    }
  });

  it("waits until Stripe has finished", async () => {
    hurry();
    const member = await become("/dev/paying-member");
    stripe.clockPolls = 5;
    await skip(member);
    expect(stripe.testClocks[0].status).toBe("ready");
    expect(await receipts(member)).toBe(2);
  });

  it("goes a whole year after they switch to yearly, and then to monthly if they've switched back", async () => {
    const member = await become("/dev/paying-member");
    for (const plan of ["yearly", "monthly"]) {
      const { hidden } = await see(`/account/switch?to=${plan}`, member);
      const switched = await post("/account/switch", hidden('<form class="actions"'), { cookie: member, env: DEV });
      expect(switched.headers.get("location")).toBe(`/account?change=switched-${plan}`);
    }
    await skip(member);
    const account = await see("/account", member);
    expect(account.text).toContain("Your next payment is A$12 on 29 January 2028.");
    expect(account.part("account-receipts")).toMatch(/29 December 2027 Monthly plan A\$12.*29 December 2026 Yearly plan.*29 December 2026 Monthly plan/);
  });

  it("lets them switch plan both ways after a skip, and skip again after each", async () => {
    const member = await become("/dev/paying-member");
    await skip(member);
    for (const [plan, count, next] of [["yearly", 4, "A$59 on 29 January 2029"], ["monthly", 5, "A$12 on 28 February 2029"]] as const) {
      const { hidden } = await see(`/account/switch?to=${plan}`, member);
      const switched = await post("/account/switch", hidden('<form class="actions"'), { cookie: member, env: DEV });
      expect(switched.headers.get("location")).toBe(`/account?change=switched-${plan}`);
      await skip(member);
      expect(await receipts(member)).toBe(count);
      expect((await see("/account", member)).text).toContain(`Your next payment is ${next}.`);
    }
  });

  it("ends the plan after they cancel, and then has nothing more to skip to", async () => {
    const member = await become("/dev/paying-member");
    const { hidden } = await see("/account/cancel", member);
    await post("/account/cancel", hidden('<form class="actions"'), { cookie: member, env: DEV });
    expect(await bar(member)).toContain(SKIP);
    await skip(member);
    expect((await see("/account", member)).text).toContain("Premium has ended");
    expect(await receipts(member)).toBe(1);
    expect(await bar(member)).not.toContain(SKIP);
    const { frozen_time } = stripe.testClocks[0];
    await skip(member);
    expect(stripe.testClocks[0].frozen_time).toBe(frozen_time);
  });

  it("shows a failed payment after they change to a card that can't be charged", async () => {
    const member = await become("/dev/paying-member");
    const { hidden } = await see("/account", member);
    await post("/account/card", hidden('<form method="post" action="/account/card"'), { cookie: member, env: DEV });
    stripe.enterCard(stripe.sessions[0], "0341");
    const changed = await get(`/account/card/done?session_id=${stripe.sessions[0].id}`, { cookie: member, env: DEV });
    expect(changed.headers.get("location")).toBe("/account?change=card-changed");
    await skip(member);
    const { text } = await see("/account", member);
    expect(text).toContain("We couldn't take your payment");
    expect(text).toContain("You owe A$12 for your monthly plan.");
  });

  it("skips once for two presses at the same time", async () => {
    const member = await become("/dev/paying-member"), logs = catchLogs();
    const presses = await Promise.all([press(SKIP, member), press(SKIP, member)]);
    expect(presses.map((p) => p.headers.get("location"))).toEqual(["/account", "/account"]);
    expect(await receipts(member)).toBe(2);
    expect(logs.text()).not.toContain("sk_test");
  });

  it("joins a skip that is still going instead of starting another", async () => {
    const member = await become("/dev/paying-member"), [clock] = stripe.testClocks;
    hurry();
    stripe.clockPolls = Infinity;
    expect((await whatWentWrong(await press(SKIP, member), member)).text).toContain("We couldn't tell if Stripe has finished");
    stripe.clockPolls = 2;
    await skip(member);
    expect(await receipts(member)).toBe(2);
    expect(clock.status).toBe("ready");
  });

  it("works if only Stripe's answer was lost", async () => {
    const member = await become("/dev/paying-member"), logs = catchLogs();
    stripe.loseAnswer(`POST /v1/test_helpers/test_clocks/${stripe.testClocks[0].id}/advance`);
    await skip(member);
    expect(await receipts(member)).toBe(2);
    expect(logs.error).toHaveBeenCalled();
  });

  it("doesn't wait forever for Stripe to start", async () => {
    const member = await become("/dev/paying-member");
    catchLogs();
    hurry();
    stripe.holdNextRequest(`POST /v1/test_helpers/test_clocks/${stripe.testClocks[0].id}/advance`);
    await skip(member);
    expect(await receipts(member)).toBe(2);
  });

  it("keeps waiting if Stripe can't be asked for a moment", async () => {
    const member = await become("/dev/paying-member"), route = new RegExp(`^GET .*/${stripe.testClocks[0].id}$`);
    hurry();
    stripe.fail(route, 500, 3);
    await skip(member);
    expect(await receipts(member)).toBe(2);
  });

  it("gives Stripe at least a second to answer, even at the end of the minute", async () => {
    const member = await become("/dev/paying-member"), waits = hurry(59_990);
    stripe.clockPolls = 1;
    await skip(member);
    expect(await receipts(member)).toBe(2);
    expect(Date.now()).toBe(NOW + 59_990);
    expect(Math.min(...waits)).toBe(1000);
  });

  it("gives up after a minute if Stripe can't be asked, and logs why", async () => {
    const member = await become("/dev/paying-member"), logs = catchLogs();
    hurry();
    stripe.fail(new RegExp(`^GET .*/${stripe.testClocks[0].id}$`), 500);
    expect((await whatWentWrong(await press(SKIP, member), member)).text).toContain("We couldn't tell if Stripe has finished");
    expect(Date.now()).toBe(NOW + 60_000);
    expect(logs.text()).toContain("StripeAPIError 500");
  });

  it("says so if Stripe refuses, and nothing has changed", async () => {
    const member = await become("/dev/paying-member");
    catchLogs();
    stripe.fail(/\/advance$/, 400, 1);
    const { text } = await whatWentWrong(await press(SKIP, member), member);
    expect(text).toContain("That didn't work");
    expect(text).toContain("Try again in a minute");
    expect(text).toContain("become someone new");
    expect(await receipts(member)).toBe(1);
    await skip(member);
    expect(await receipts(member)).toBe(2);
  });

  it("says so if Stripe has deleted them", async () => {
    const member = await become("/dev/paying-member");
    stripe.customers[0].deleted = true;
    expect((await whatWentWrong(await press(SKIP, member), member)).text).toContain("Stripe deletes these test people after 30 days");
  });

  it("does nothing for someone who isn't on a test clock", async () => {
    await subscribe(stripe, user);
    await skip(cookie);
    expect(stripe.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  it("does nothing for someone signed out", async () => {
    await press(SKIP);
    expect(stripe.calls).toEqual([]);
  });
});

describe("skipping a year with a switch to monthly waiting", () => {
  let member: string;
  const moves = () => stripe.calls.filter((c) => c.path.endsWith("/advance")).map((c) => Number(c.params.get("frozen_time")));

  /** Presses the switch's button, as someone paying for a year who then goes back to monthly. */
  async function switchTo(plan: string) {
    const { hidden } = await see(`/account/switch?to=${plan}`, member);
    const switched = await post("/account/switch", hidden('<form class="actions"'), { cookie: member, env: DEV });
    expect(switched.headers.get("location")).toBe(`/account?change=switched-${plan}`);
  }

  /** The payment for the first month of the new plan is there, and only that. */
  async function expectMonthly() {
    const { text } = await see("/account", member);
    expect(text).toContain("Monthly plan Your next payment is A$12 on 29 January 2028.");
    expect(await receipts(member)).toBe(3);
  }

  beforeEach(async () => {
    member = await become("/dev/paying-member");
    await switchTo("yearly");
    await switchTo("monthly");
    stripe.calls.length = 0;
  });

  it("goes in steps that Stripe allows, waiting for each", async () => {
    hurry();
    stripe.clockPolls = 3;
    const from = stripe.testClocks[0].frozen_time;
    await skip(member);
    await expectMonthly();
    const times = moves(), steps = times.map((time, i) => time - (times[i - 1] ?? from));
    expect(times).toHaveLength(7);
    expect(Math.max(...steps)).toBe(59 * DAY / 1000);
  });

  it.each(["is still moving", "is ready by then"])("carries on with another press if time runs out and the clock %s", async (then) => {
    hurry();
    stripe.clockPolls = 15;
    expect((await whatWentWrong(await press(SKIP, member), member)).text).toContain("We couldn't tell if Stripe has finished");
    expect(Date.now()).toBe(NOW + 60_000);
    expect(moves()).toHaveLength(4);
    stripe.clockPolls = 0;
    const [{ id }] = stripe.testClocks;
    if (then === "is ready by then") await stripeFor(env).testHelpers.testClocks.retrieve(id);
    await skip(member);
    await expectMonthly();
    expect(moves()).toHaveLength(7);
  });

  it("skips once for two presses at the same time", async () => {
    catchLogs();
    hurry();
    const presses = await Promise.all([press(SKIP, member), press(SKIP, member)]);
    expect(presses.map((p) => p.headers.get("location"))).toEqual(["/account", "/account"]);
    await expectMonthly();
  });

  it("says on the button that it takes longer, until the switch has happened", async () => {
    expect(await bar(member)).toContain("Skip to the next payment (about 30 seconds)");
    await skip(member);
    expect(await bar(member)).toContain(SKIP_WORDS);
  });

  it("goes in one step without a switch waiting", async () => {
    await post("/account/keep-yearly", {}, { cookie: member, env: DEV });
    expect(await bar(member)).toContain(SKIP_WORDS);
    await skip(member);
    expect(moves()).toHaveLength(1);
    expect((await see("/account", member)).text).toContain("Your next payment is A$59 on 29 December 2028.");
  });
});

describe("the bar for testing", () => {
  it("groups what it offers, and only offers a skip to a paying member on a test clock", async () => {
    const words = async (who?: string) => (await bar(who)).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    expect(await words()).toBe("Testing on your computer Become New customer Past member Paying member (about 20 seconds) See the emails");
    // A real subscription, on no clock.
    await subscribe(stripe, user);
    expect(await words(cookie)).toBe("Testing on your computer Become New customer Past member Paying member (about 20 seconds) Now End this subscription See the emails");
    const member = await become("/dev/paying-member");
    expect(await words(member)).toBe(
      `Testing on your computer Become New customer Past member Paying member (about 20 seconds) Now ${SKIP_WORDS} End this subscription See the emails`);
  });

  it("only says that it's skipping on the button that skips", async () => {
    const buttons = [...(await bar(await become("/dev/paying-member"))).matchAll(/<button[^>]*formaction="([^"]+)"[^>]*data-busy="([^"]+)"/g)];
    expect(Object.fromEntries(buttons.map(([, path, words]) => [path, words]))).toEqual({
      "/dev/new-customer": "One moment…", "/dev/past-member": "One moment…", "/dev/paying-member": "One moment…",
      [SKIP]: "Skipping…", "/dev/end-subscription": "One moment…",
    });
  });

  it("asks Stripe nothing to show it", async () => {
    const member = await become("/dev/paying-member");
    stripe.calls.length = 0;
    await bar(member);
    expect(stripe.calls).toEqual([]);
  });

  it("says so if a subscription can't be ended", async () => {
    await subscribe(stripe, user);
    catchLogs();
    stripe.fail(/subscriptions/, 500);
    expect((await whatWentWrong(await press("/dev/end-subscription", cookie), cookie)).text).toContain("That didn't work");
  });

  it("ends the subscription of someone on a test clock too", async () => {
    const member = await become("/dev/paying-member");
    await press("/dev/end-subscription", member);
    expect(await bar(member)).not.toContain(SKIP);
    expect((await see("/premium", member)).text).not.toContain("free trial");
  });
});

describe.each(["/dev/past-member", "/dev/paying-member", SKIP])("%s", (path) => {
  it.each([["the live site", {}], ["a test site online", { SHOW_CODES: "true" }]])("doesn't exist on %s", async (_, settings) => {
    expect((await post(path, {}, { cookie, env: settings })).status).toBe(404);
    expect(stripe.calls).toEqual([]);
    expect(await people()).toEqual(["mia@example.com"]);
  });

  it.each([
    ["no key", { STRIPE_SECRET_KEY: "" }], ["no signing secret", { STRIPE_WEBHOOK_SECRET: "" }],
    ["a live key", { STRIPE_SECRET_KEY: "sk_live_x" }], ["a live restricted key", { STRIPE_SECRET_KEY: "rk_live_x" }],
    ["a key with a typo", { STRIPE_SECRET_KEY: " sk_test_x" }],
  ])("does nothing with %s", async (_, settings) => {
    await ensureCustomer(env, user, "AU");
    stripe.calls.length = 0;
    const response = await press(path, cookie, settings);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/premium");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(stripe.calls).toEqual([]);
    expect(await people()).toEqual(["mia@example.com"]);
  });

  it("can't be set off by another site", async () => {
    const response = await post(path, {}, { cookie, env: DEV, headers: { origin: "https://evil.test" } });
    expect(response.status).toBe(403);
    expect(stripe.calls).toEqual([]);
  });

  it("never shows an error page when Stripe is down", async () => {
    const who = path === SKIP ? await become("/dev/paying-member") : cookie;
    const logs = catchLogs();
    stripe.fail(/^/, 500);
    const response = await press(path, who);
    expect(response.headers.get("set-cookie")).toBeNull();
    const { text } = await whatWentWrong(response, who);
    expect(text).toContain("That didn't work");
    // It would be odd to suggest what has just failed.
    if (path !== SKIP) expect(text).not.toContain("someone new");
    expect(logs.text()).toContain("StripeAPIError 500");
  });
});

describe.each(["/dev/past-member", "/dev/paying-member"])("%s", (path) => {
  it("says so if the prices aren't in Stripe, and stays signed in as before", async () => {
    stripe.prices.length = 0;
    const response = await press(path, cookie);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect((await whatWentWrong(response, cookie)).text).toContain("part 2, step 5");
    expect(stripe.customers).toEqual([]);
  });
});

describe("src/dev.ts", () => {
  it("never asks Stripe anything except on your own computer with a sandbox key", async () => {
    await ensureCustomer(env, user, "AU");
    stripe.calls.length = 0;
    const { endForTesting, makePastMember, makePayingMember, skipToNextPayment } = shortcuts;
    for (const settings of [{}, { SHOW_CODES: "true" }, { ...DEV, STRIPE_SECRET_KEY: "sk_live_x" }, { STRIPE_SECRET_KEY: "sk_live_x" }]) {
      const place = { ...env, ...settings };
      await Promise.all([endForTesting(place, user), skipToNextPayment(place, user), makePastMember(place), makePayingMember(place)]);
    }
    expect(stripe.calls).toEqual([]);
    expect(await people()).toEqual(["mia@example.com"]);
  });

  it("has its page about problems only on your own computer", async () => {
    expect((await get("/dev/problem?why=slow")).status).toBe(404);
    expect((await get("/dev/problem?why=slow", { env: DEV })).status).toBe(200);
    expect((await get("/dev/problem?why=toString", { env: DEV })).status).toBe(404);
  });
});

describe("the commands in package.json", () => {
  const { scripts } = packageJson;

  it("forwards just the updates that Llama uses", () => {
    const [, events, address] = scripts["stripe:listen"].match(/^stripe listen --events (\S+) --forward-to (\S+)$/)!;
    expect(events.split(",")).toEqual(WEBHOOK_EVENTS);
    expect(address).toBe("localhost:8787/stripe/webhook");
  });

  it("runs on this computer as localhost, even once the site has its own address", () => {
    // With routes in wrangler.jsonc, the code would otherwise be told it's on the live site, and send people back there from Stripe.
    expect(scripts.dev).toMatch(/&& wrangler dev .*--host localhost:8787( |$)/);
  });

  it("updates the database before the site, except the first time", () => {
    const publish = "wrangler deploy", update = "wrangler d1 migrations apply DB --remote";
    expect(scripts.deploy).toBe(`${update} && ${publish}`);
    expect(scripts["deploy:first"]).toBe(`${publish} && ${update}`);
  });
});

describe("the setup guide", () => {
  it("has the events and version that Llama uses", () => {
    expect(guide.match(/Select these \d+ events.*?```\n(.*?)```/s)![1].trim().split(/\s+/)).toEqual(WEBHOOK_EVENTS);
    expect(guide).toContain(`Select these ${WEBHOOK_EVENTS.length} events`);
    expect(guide).toContain(`\`${STRIPE_API_VERSION}\``);
  });

  it("has one command to a box, to paste one at a time", () => {
    const boxes = [...guide.matchAll(/^ *```\n(.*?)^ *```$/gms)].map((m) => m[1].trim());
    const commands = boxes.filter((box) => /^(cd|npm|npx|node|open|cp|grep|stripe) /m.test(box));
    expect(commands.length).toBeGreaterThan(20);
    expect(commands.filter((box) => box.includes("\n"))).toEqual([]);
  });

  it("names the dark bar's shortcuts as the bar does", async () => {
    const buttons = [...(await bar(await become("/dev/paying-member"))).matchAll(/<button[^>]*>([^<]+)</g)].map((m) => m[1]);
    expect(buttons).toHaveLength(5);
    for (const words of buttons) expect(guide).toContain(`| **${words}** |`);
  });

  it("only names commands that exist", () => {
    const named = [...guide.matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1]);
    expect(named.filter((name) => !Object.hasOwn(packageJson.scripts, name))).toEqual([]);
    expect(named).toContain("empty:test-site");
    expect(guide).not.toMatch(/DELETE FROM/);
  });
});
