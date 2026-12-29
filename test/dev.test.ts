import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import guide from "../docs/setup-guide.md?raw";
import packageJson from "../package.json";
import type { User } from "../src/auth";
import { getBilling, syncCustomer } from "../src/billing";
import { STRIPE_API_VERSION } from "../src/config";
import { syncAndWelcome } from "../src/emails";
import { WEBHOOK_EVENTS } from "../src/webhook";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import { catchLogs, editBilling, get, IN_A_WEEK, NOW, readPage, resetDb, signIn, stopClock, subscribe, switching } from "./helpers";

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

  it("only names commands that exist", () => {
    const named = [...guide.matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1]);
    expect(named.filter((name) => !Object.hasOwn(packageJson.scripts, name))).toEqual([]);
    expect(named).toContain("empty:test-site");
    expect(guide).not.toMatch(/DELETE FROM/);
  });
});
