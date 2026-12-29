import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { User } from "../src/auth";
import { getBilling, syncCustomer } from "../src/billing";
import { DAY, HOUR } from "../src/config";
import { runEmailJob } from "../src/emails";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import { catchLogs, get, IN_A_WEEK, NEXT_YEAR, NOW, post, readPage, resetDb, signIn, stopClock, subscribe } from "./helpers";

// In Stripe's Dashboard, the owner can choose any date for a subscription to end. Until then it's charged for as usual.

const LATER = Date.UTC(2029, 2, 5) / 1000, SOON_AFTER = Date.UTC(2028, 3, 5) / 1000;

let stripe: FakeStripe;
let user: User;
let cookie: string;

beforeEach(async () => {
  await resetDb();
  stopClock(NOW);
  stripe = fakeStripe();
  ({ user, cookie } = await signIn());
  catchLogs();
});

const subscriber = (o?: Record<string, unknown>) => subscribe(stripe, user, o);
const visit = (path: string) => readPage(path, { cookie });
const changes = () => stripe.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path.replace("/v1/", "")} ${c.params}`.trim());
const press = async (path: string, form: Record<string, string> = {}) => (await post(path, form, { cookie })).headers.get("location")!;

describe("the Account page, for a subscription that ends", () => {
  it.each<[string, Record<string, unknown>, string]>([
    ["years after its next payment", { cancel_at: LATER }, "Yearly plan Your next payment is A$59 on 5 January 2028. Premium ends on 5 March 2029."],
    // Stripe charges for part of the last period, and how much isn't known here.
    ["part way through the next period", { cancel_at: SOON_AFTER }, "Yearly plan Your next payment is on 5 January 2028. Premium ends on 5 April 2028."],
    ["after a trial and a year", { status: "trialing", periodEnd: IN_A_WEEK, cancel_at: LATER },
      "Yearly plan, free trial Your first payment is A$59 on 5 January. Premium ends on 5 March 2029."],
    ["part way through a month", { plan: "monthly", periodEnd: IN_A_WEEK, cancel_at: Date.UTC(2027, 0, 20) / 1000 },
      "Monthly plan Your next payment is on 5 January. Premium ends on 20 January."],
  ])("%s, gives both dates and doesn't offer a switch", async (_, o, expected) => {
    await subscriber(o);
    const page = await visit("/account");
    expect(page.part("membership")).toBe(`Premium ${expected}`);
    expect(page.part("account-cancel")).toContain("Cancel Premium");
    expect(page.text).not.toMatch(/won't be charged|Keep Premium/);
  });

  it.each([["at the end of the period", NEXT_YEAR], ["before that", IN_A_WEEK]])("%s, says that they won't be charged again", async (_, cancel_at) => {
    await subscriber({ cancel_at });
    expect((await visit("/account")).part("membership")).toMatch(/^Premium Premium ends on 5 January( 2028)? You won't be charged again. Keep Premium$/);
  });

  it("has no page to switch plan", async () => {
    await subscriber({ cancel_at: LATER });
    expect((await get("/account/switch?to=monthly", { cookie })).headers.get("location")).toBe("/account");
  });

  it("can be cancelled, and then kept again", async () => {
    const { id } = await subscriber({ cancel_at: LATER });
    const confirm = await visit("/account/cancel");
    expect(confirm.text).toContain("You'll keep Premium until 5 January 2028. You won't be charged again.");
    const back = await press("/account/cancel", { shown: confirm.hidden("<form").shown });
    expect(changes()).toEqual([`POST subscriptions/${id} cancel_at_period_end=true`]);
    const page = await visit(back);
    expect(page.text).toContain("Premium cancelled.");
    expect(page.part("membership")).toBe("Premium Premium ends on 5 January 2028 You won't be charged again. Keep Premium");
    expect((await visit(await press("/account/keep"))).text).toContain("You're keeping Premium.");
    expect(changes()).toContain(`POST subscriptions/${id} cancel_at_period_end=false`);
  });

  it("isn't changed by a press of Keep Premium on an old page", async () => {
    await subscriber({ cancel_at: LATER });
    expect(await press("/account/keep")).toBe("/account?change=unchanged");
    expect(changes()).toEqual([]);
  });

  it("isn't called cancelled by an old address", async () => {
    await subscriber({ cancel_at: LATER });
    const { text } = await visit("/account?change=cancelled");
    expect(text).not.toContain("Premium cancelled");
    expect(text).toContain("Your next payment is A$59");
  });

  it("is the one shown, instead of another that won't be charged for again", async () => {
    const { customer } = await subscriber({ cancel_at_period_end: true, created: NOW / 1000 - 100 });
    const second = stripe.addSubscription({ customer, periodEnd: NEXT_YEAR, cancel_at: LATER });
    await syncCustomer(env, customer);
    expect((await getBilling(env, user.id))!.stripeSubscriptionId).toBe(second.id);
  });
});

describe("the emails about a subscription that ends", () => {
  const paragraphs = () => stripe.emails.at(-1)!.text.split("\n\n").slice(1, -1);
  const settled = async (o: Record<string, unknown>) => {
    const subscription = await subscriber(o);
    await env.DB.prepare("UPDATE billing SET started_email_for = stripe_subscription_id").run();
    return subscription;
  };
  const TRIAL = { status: "trialing", periodEnd: IN_A_WEEK };

  it("a year after the trial, say so when it starts", async () => {
    await subscriber({ ...TRIAL, cancel_at: LATER });
    await runEmailJob(env, NOW + HOUR);
    expect(paragraphs().slice(0, 2)).toEqual([
      "Your trial is free until 5 January. We'll then charge you A$59 a year until Premium ends on 5 March 2029.",
      "If you cancel before 5 January, you won't be charged.",
    ]);
  });

  it("part way through the first year, give what will really be charged", async () => {
    await subscriber({ ...TRIAL, cancel_at: IN_A_WEEK + 73 * 86_400 });
    await runEmailJob(env, NOW + HOUR);
    expect(paragraphs()[0]).toBe("Your trial is free until 5 January. We'll then charge you A$11.80 for Llama Premium until 19 March. It ends that day.");
  });

  it("someone who paid today is told when it ends", async () => {
    await subscriber({ cancel_at: LATER });
    stripe.addInvoice({ customer: stripe.customers[0].id, subscription: stripe.subscriptions[0].id, amount_paid: 5900 });
    await runEmailJob(env, NOW + HOUR);
    expect(paragraphs()[0]).toBe("You've paid A$59 for the year. Your next payment is A$59 on 5 January 2028, then the same each year until Premium ends on 5 March 2029."
      + " You can cancel at any time in your account.");
  });

  it.each<[string, number, string[]]>([
    ["a year or more later", LATER, ["On 5 January, we'll charge you A$59 for a year of Llama Premium.",
      "Premium ends on 5 March 2029. To keep it until then, you don't need to do anything.",
      "If you don't want Premium, cancel before the trial ends and you won't be charged."]],
    ["part way through the year", IN_A_WEEK + 73 * 86_400, ["On 5 January, we'll charge you A$11.80 for Llama Premium until 19 March.",
      "Premium ends on 19 March. To keep it until then, you don't need to do anything.",
      "If you don't want Premium, cancel before the trial ends and you won't be charged."]],
  ])("before a trial ends, %s", async (_, cancel_at, expected) => {
    await settled({ ...TRIAL, cancel_at });
    await runEmailJob(env, IN_A_WEEK * 1000 - 23 * HOUR);
    expect(paragraphs()).toEqual(expected);
  });

  it("before a yearly renewal that is only for part of a year", async () => {
    await settled({ cancel_at: NEXT_YEAR + 73 * 86_400 });
    await runEmailJob(env, NEXT_YEAR * 1000 - 10 * DAY);
    expect(paragraphs()).toEqual([
      "We'll charge you A$11.80 for Llama Premium until 18 March.", "Premium ends on 18 March. To keep it until then, you don't need to do anything.",
      "If you don't want Premium until then, cancel before 5 January and you won't be charged.",
    ]);
  });

  it("with the period, aren't sent", async () => {
    await settled({ ...TRIAL, cancel_at: IN_A_WEEK });
    await runEmailJob(env, IN_A_WEEK * 1000 - 23 * HOUR);
    expect(stripe.emails).toEqual([]);
  });

  it("say how much is owed or credited as well", async () => {
    await settled({ ...TRIAL, cancel_at: IN_A_WEEK + 73 * 86_400 });
    stripe.customers[0].balance = 500;
    await runEmailJob(env, IN_A_WEEK * 1000 - 23 * HOUR);
    expect(paragraphs()[0]).toBe("On 5 January, we'll charge you A$16.80: A$11.80 for Llama Premium until 19 March, plus A$5 you owe from an earlier bill.");
  });
});

it("the welcome page gives both dates too", async () => {
  await subscriber({ status: "trialing", periodEnd: IN_A_WEEK, cancel_at: LATER });
  stripe.sessions.push({
    id: "cs_test_1", object: "checkout.session", status: "complete", mode: "subscription", customer: stripe.customers[0].id,
    client_reference_id: user.id, subscription: stripe.subscriptions[0].id, created: NOW / 1000,
  });
  expect((await visit("/premium/welcome?session_id=cs_test_1")).text).toContain("Free until 5 January, then A$59 a year. Premium ends on 5 March 2029.");
});
