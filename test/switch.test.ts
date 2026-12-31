import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "../src/auth";
import { getBilling } from "../src/billing";
import { type CountryCode, HOUR, type PlanName } from "../src/config";
import { stripeFor } from "../src/stripe";
import { keepPlan, quoteSwitch, switchPlan } from "../src/switching";
import { type FakePrice, type FakeStripe, fakeStripe } from "./fake-stripe";
import {
  brokenDb, catchLogs, ensureCustomer, get, IN_A_WEEK, NEXT_YEAR, NOW, post, readPage, resetDb, signIn, stopClock, subscribe, switching,
} from "./helpers";

const LIST = "/v1/subscriptions", PREVIEW = "/v1/invoices/create_preview";
const IN_A_MONTH = Date.UTC(2027, 0, 29) / 1000;
const DUE = "You can switch plan once your latest payment goes through.";
const OWING = "You can switch plan once you've paid what you owe.";
const SEVERAL = "You have more than one subscription, so you can't switch plan. Cancel Premium first, then choose a plan.";
const DECLINED = "Your card was declined, so nothing has changed. Use another card, then switch again.";
const NO_CARD = "There's no card on your account, so nothing has changed. Add a card, then switch again.";
const APPROVE = "Nothing has changed. Your bank needs to approve this payment, which you can't do here yet.";
const FAILED = "That didn't work. Nothing has changed.";
const UNKNOWN = "We couldn't check if that went through. Check again in a minute.";
const SET_TO_END = "You've cancelled Premium, so you can't switch plan. Choose Keep Premium first.";
const UNCHANGED = "There was nothing to change.";
const SHOWN_AGAIN = "The details below have changed, so we didn't switch your plan. Check them, then try again.";
const NO_STATE = "We can't show your membership right now";
const MOVING = "Yearly plan You'll move to the monthly plan on 5 January 2028. Your next payment is NZ$15 that day. Keep yearly";
/** What is said once a switch has happened at once, and what is said if it happens later or the page can't show it. */
const now = (plan: PlanName) => `You're on the ${plan} plan.`;
const saved = (plan: PlanName) => `Your switch to the ${plan} plan is saved.`;
/** A row on the page that says what is paid. */
const line = (name: string, amount: string) => `<dt>${name}</dt><dd>${amount}</dd>`;
const link = (to: PlanName) => `<a class="button ink" href="/account/switch?to=${to}">Switch to ${to}</a>`;
const KEEP_YEARLY = '<form class="membership-actions" method="post" action="/account/keep-yearly"><button class="button ink">Keep yearly</button></form>';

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

/** They pay with a Visa ending in 4242, unless told otherwise. */
const subscriber = async (o?: Record<string, unknown>, country?: CountryCode) => {
  const customer = await ensureCustomer(env, user, country ?? "AU");
  const card = stripe.addCard({ customer, last4: "4242", card: { brand: "visa" } });
  return subscribe(stripe, user, { default_payment_method: card.id, ...o }, country);
};
/** Someone in New Zealand who has just paid NZ$15 for a month. */
const monthly = (o?: Record<string, unknown>) => subscriber({ plan: "monthly", currency: "nzd", periodEnd: IN_A_MONTH, ...o }, "NZ");
const yearly = (o?: Record<string, unknown>) => subscriber({ currency: "nzd", ...o }, "NZ");
const visit = (path: string) => readPage(path, { cookie });
const row = async () => (await getBilling(env, user.id))!;
const planOf = (subscription: Record<string, any>) => subscription.items.data[0].price.id;
/** What has been charged since the test began. */
const charges = () => stripe.invoices.filter((i) => i.amount_paid > 0).map((i) => i.amount_paid);

/** What Stripe was asked to change. A preview changes nothing. */
const sent = () => stripe.calls.filter((c) => c.method !== "GET" && c.path !== PREVIEW);
const changes = () => sent().map((c) => `${c.method} ${c.path.replace("/v1/", "")} ${decodeURIComponent(String(c.params))}`.trim());

async function press(path: string, form: Record<string, string> = {}) {
  const response = await post(path, form, { cookie });
  expect(response.status).toBe(303);
  return response.headers.get("location")!;
}
/** What the confirmation page's form would send. */
const formFor = async (to: PlanName) => (await visit(`/account/switch?to=${to}`)).hidden("<form");
/** Opens the confirmation page and presses its button. */
const confirm = async (to: PlanName) => press("/account/switch", await formFor(to));

/** Presses the button with every sync after the first one failing. */
async function confirmThenLoseStripe(form: Record<string, string>) {
  const first = stripe.holdNextAnswer(`GET ${LIST}`);
  const pressed = press("/account/switch", form);
  await first.answered;
  stripe.fail(LIST, 500);
  first.arrive();
  return pressed;
}

function expectLogged(...parts: string[]) {
  for (const part of parts) expect(logs.text()).toContain(part);
  for (const personal of ["@", user.id, "told to fail", "sk_test"]) expect(logs.text()).not.toContain(personal);
}

/** A price that is no longer sold, which some people still pay. */
function oldPrice(plan: PlanName, amount: number): FakePrice {
  const today = stripe.prices.find((p) => p.id === `price_${plan}`)!;
  const price = { ...today, id: `price_old_${plan}`, active: false, lookup_key: null, unit_amount: amount,
    currency_options: Object.fromEntries(Object.keys(today.currency_options).map((c) => [c, { unit_amount: amount, tax_behavior: "inclusive" }])) };
  stripe.prices.push(price);
  return price;
}

describe("monthly to yearly", () => {
  it("shows what is charged today and why, then charges exactly that", async () => {
    const { id, items } = await monthly();
    const page = await visit("/account/switch?to=yearly");
    expect(page.html).toContain("<title>Switch to yearly | Llama</title>");
    expect(page.main).toContain("<h1>Switch to yearly</h1>");
    expect(page.text).toContain("Yearly plan NZ$75 Unused days on your monthly plan −NZ$15 Pay today NZ$60 Your next payment is NZ$75 on 29 December 2027. We'll charge your Visa ending in 4242. Use another card Pay NZ$60 Keep monthly");
    expect(page.main).toContain('<button class="button">Pay NZ$60</button>');
    expect(page.hidden("<form")).toEqual({ to: "yearly", at: String(NOW), dueNow: "6000", amount: "7500" });
    expect(sent()).toEqual([]);

    const back = await press("/account/switch", page.hidden("<form"));
    expect(changes()).toEqual([`POST subscriptions/${id} items[0][id]=${items.data[0].id}&items[0][price]=price_yearly`
      + "&proration_behavior=always_invoice&billing_cycle_anchor[type]=now&payment_behavior=error_if_incomplete&expand[0]=latest_invoice"]);
    expect(sent()[0].idempotencyKey).toBe(`llama-switch-${id}-yearly-${NOW}`);
    expect(charges()).toEqual([6000]);
    const after = await visit(back);
    expect(after.text).toContain(`${now("yearly")} You paid NZ$60 with your Visa ending in 4242. Download receipt`);
    expect(after.main).toContain(`<a href="${stripe.invoices[0].invoice_pdf}">Download receipt</a>`);
    expect(after.text).toContain("Yearly plan Your next payment is NZ$75 on 29 December 2027. Switch to monthly");
    expect(after.text).toContain("29 December 2026 Yearly plan NZ$60 Download");
    expect(logs.text()).toBe("");
  });

  describe("part-way through the month, as the credit falls", () => {
    /** Half of it is left, so the credit is NZ$7.50 and falls by a cent every half hour. */
    async function halfway() {
      await monthly({ created: NOW / 1000 - 15.5 * 86_400, periodEnd: NOW / 1000 + 15.5 * 86_400 });
      const page = await visit("/account/switch?to=yearly");
      expect(page.text).toContain("Yearly plan NZ$75 Unused days on your monthly plan −NZ$7.50 Pay today NZ$67.50");
      return page.hidden("<form");
    }

    it("goes ahead while the amount is the same", async () => {
      const form = await halfway();
      vi.setSystemTime(NOW + 10 * 60_000);
      expect(await press("/account/switch", form)).toBe("/account?change=switched-yearly");
      expect(charges()).toEqual([6750]);
    });

    it("asks again if it's more, even by a cent", async () => {
      const form = await halfway();
      vi.setSystemTime(NOW + 20 * 60_000);
      const back = await press("/account/switch", form);
      expect(sent()).toEqual([]);
      const page = await visit(back);
      expect(page.text).toContain(SHOWN_AGAIN);
      expect(page.text).toContain("Pay today NZ$67.51");
      expect(await press("/account/switch", page.hidden("<form"))).toBe("/account?change=switched-yearly");
      expect(charges()).toEqual([6751]);
    });

    it("goes ahead if it's less, and charges only that", async () => {
      const form = await halfway();
      stripe.customers.at(-1)!.balance = -1000;
      expect(await press("/account/switch", form)).toBe("/account?change=switched-yearly");
      expect(charges()).toEqual([5750]);
      expect(logs.text()).toBe("");
    });
  });

  it.each([[1500, 0], [1500, -1000], [1500, -9000], [1500, -20_000], [8000, 0], [8000, -1000], [7500, 0]])(
    "has rows that add up to what is charged (paid %s, balance %s)", async (paid, balance) => {
      const subscription = await monthly();
      subscription.items.data[0].price = oldPrice("monthly", paid);
      stripe.customers.at(-1)!.balance = balance;
      const page = await visit("/account/switch?to=yearly");
      const rows = [...page.main.matchAll(/<dd>(−?)NZ\$([\d.]+)<\/dd>/g)].map(([, minus, amount]) => Number(amount) * (minus ? -100 : 100));
      const total = rows.pop();
      expect(rows.reduce((sum, amount) => sum + amount, 0)).toBe(total);
      expect(String(total)).toBe(page.hidden("<form").dueNow);
      expect(page.main).toContain(line("Yearly plan", "NZ$75"));
      expect(page.main).toContain(`<button class="button">${total ? `Pay NZ$${total / 100}` : "Switch to yearly"}</button>`);
      // Stripe's own figure, whatever is used of it.
      expect(page.main.includes(line("Account credit", `−NZ$${-balance / 100}`))).toBe(balance < 0);
    });

  it("previews with the same details as the change", async () => {
    await monthly();
    await confirm("yearly");
    const [preview] = stripe.calls.filter((c) => c.path === PREVIEW);
    const previewed = [...preview.params].flatMap(([name, value]) =>
      (name.startsWith("subscription_details") ? [[name.replace(/^subscription_details\[(\w+)\]/, "$1"), value]] : []));
    const { payment_behavior: _, "expand[0]": __, ...change } = Object.fromEntries(sent()[0].params);
    expect(Object.fromEntries(previewed)).toEqual(change);
  });

  it("uses whole seconds", async () => {
    await monthly();
    vi.setSystemTime(NOW + 1_999);
    expect((await formFor("yearly")).at).toBe(String(NOW + 1_000));
  });

  it("gives the date where they live", async () => {
    // Already 5 January in Auckland.
    vi.setSystemTime(Date.UTC(2027, 0, 4, 14));
    await monthly({ created: NOW / 1000 });
    expect((await visit("/account/switch?to=yearly")).text).toContain("NZ$75 on 5 January 2028.");
  });

  it("gives the date that Stripe does after 29 February", async () => {
    const leapDay = Date.UTC(2028, 1, 29);
    vi.setSystemTime(leapDay);
    ({ user, cookie } = await signIn());
    await monthly({ created: leapDay / 1000, periodEnd: Date.UTC(2028, 2, 29) / 1000 });
    expect((await visit("/account/switch?to=yearly")).text).toContain("NZ$75 on 28 February 2029.");
  });

  it("works in the month after a switch to monthly, while that schedule is still attached", async () => {
    const subscription = await monthly();
    const schedule = switching(stripe, subscription, "monthly", IN_A_MONTH);
    schedule.phases.pop();
    expect((await visit(await confirm("yearly"))).text).toContain(now("yearly"));
    expect(changes()[0]).toBe(`POST subscription_schedules/${schedule.id}/release`);
    expect(charges()).toEqual([6000]);
  });

  describe("with credit on their account", () => {
    const customer = () => stripe.customers.at(-1)!;

    it("says what is left to pay", async () => {
      await monthly();
      customer().balance = -1000;
      const page = await visit("/account/switch?to=yearly");
      expect(page.text).toContain("Yearly plan NZ$75 Unused days on your monthly plan −NZ$15 Account credit −NZ$10 Pay today NZ$50 Your next payment is NZ$75");
      await press("/account/switch", page.hidden("<form"));
      expect(charges()).toEqual([5000]);
    });

    it("says that nothing is charged if it covers everything", async () => {
      await monthly();
      customer().balance = -9000;
      const page = await visit("/account/switch?to=yearly");
      expect(page.text).toContain("Yearly plan NZ$75 Unused days on your monthly plan −NZ$15 Account credit −NZ$90 Kept as account credit NZ$30 Pay today NZ$0");
      // NZ$90 less the NZ$60 used today.
      expect(page.text).toContain("Your next payment is NZ$45 on 29 December 2027, after that credit.");
      expect(page.main).toContain('<button class="button">Switch to yearly</button>');
      expect((await visit(await press("/account/switch", page.hidden("<form")))).text).toContain(now("yearly"));
      expect(charges()).toEqual([]);
      expect(logs.text()).toBe("");
    });

    it("says so if there's enough left for the next year too", async () => {
      await monthly();
      customer().balance = -20_000;
      const page = await visit("/account/switch?to=yearly");
      expect(page.text).toContain("Account credit −NZ$200 Kept as account credit NZ$140 Pay today NZ$0 That credit covers the next year too.");
      expect(page.text).not.toContain("next payment");
    });

    it("never shows a negative charge", async () => {
      const subscription = await monthly();
      subscription.items.data[0].price = oldPrice("monthly", 8000);
      const page = await visit("/account/switch?to=yearly");
      // What is left over is a row too, so that they still add up.
      expect(page.text).toContain("Yearly plan NZ$75 Unused days on your monthly plan −NZ$80 Kept as account credit NZ$5 Pay today NZ$0");
      expect(page.text).toContain("Your next payment is NZ$70 on 29 December 2027, after that credit.");
      expect(page.hidden("<form").dueNow).toBe("0");
    });

    it.each([[7470, 0], [1500, -5970], [8000, 470], [8000, 500]])(
      "refuses if the rows wouldn't add up, such as when a few cents are left for the next bill (paid %s, balance %s)", async (paid, balance) => {
        const subscription = await monthly();
        subscription.items.data[0].price = oldPrice("monthly", paid);
        customer().balance = balance;
        expect((await get("/account/switch?to=yearly", { cookie })).headers.get("location")).toBe("/account?change=not-switched-yearly");
        expect(await switchPlan(env, user, { to: "yearly", at: NOW, dueNow: 0, amount: 7500 })).toBe("failed");
        expect(sent()).toEqual([]);
        expectLogged("Switch refused", subscription.customer, "add up");
      });

    it("refuses if something else would be charged too, because it couldn't say what", async () => {
      const { customer: id } = await monthly();
      customer().balance = 500;
      expect(await quoteSwitch(env, user, "yearly")).toBe("failed");
      expectLogged(id, "6500", "6000");
    });
  });
});

describe("during a trial", () => {
  it.each<[PlanName, PlanName, string, number]>([
    ["monthly", "yearly", "NZ$75 a year", 7500], ["yearly", "monthly", "NZ$15 a month", 1500],
  ])("%s to %s changes at once, charges nothing and keeps the trial", async (plan, to, price, amount) => {
    const subscription = await yearly({ plan, status: "trialing", periodEnd: IN_A_WEEK });
    const page = await visit(`/account/switch?to=${to}`);
    expect(page.text).toContain(`Switch to ${to} You'll pay ${price} when your trial ends on 5 January. Switch to ${to} Keep ${plan}`);
    expect(page.main).toContain(`<button class="button">Switch to ${to}</button>`);
    expect(page.hidden("<form")).toEqual({ to, at: String(NOW), dueNow: "0", amount: String(amount) });
    const back = await press("/account/switch", page.hidden("<form"));
    expect(changes()).toEqual([`POST subscriptions/${subscription.id} items[0][id]=${subscription.items.data[0].id}`
      + `&items[0][price]=price_${to}&proration_behavior=none`]);
    expect(stripe.calls.some((c) => c.path === PREVIEW)).toBe(false);
    expect(subscription).toMatchObject({ status: "trialing", trial_end: IN_A_WEEK });
    const after = await visit(back);
    expect(after.text).toContain(now(to));
    expect(after.text).toContain(`${to === "yearly" ? "Yearly" : "Monthly"} plan, free trial Your first payment is ${price.split(" ")[0]} on 5 January. Switch to ${plan}`);
    expect(charges()).toEqual([]);
  });

  it("isn't done in the trial's last minute, because it could be charged for by the time Stripe hears", async () => {
    await monthly({ status: "trialing", periodEnd: IN_A_WEEK });
    const form = await formFor("yearly");
    vi.setSystemTime(IN_A_WEEK * 1000 - 59_000);
    form.at = String(Date.now());
    expect(await press("/account/switch", form)).toBe("/account/switch?to=yearly");
    expect((await visit("/account/switch?to=yearly")).text).toContain(DUE);
    expect(sent()).toEqual([]);
  });
});

describe("yearly to monthly", () => {
  it("waits for the end of the year", async () => {
    const subscription = await yearly();
    const page = await visit("/account/switch?to=monthly");
    expect(page.text).toContain("Your yearly plan runs until 5 January 2028. After that, you'll pay NZ$15 a month. Switch to monthly Keep yearly");
    expect(page.main).toContain('<button class="button">Switch to monthly</button>');
    const back = await press("/account/switch", page.hidden("<form"));
    const [schedule] = stripe.schedules;
    expect(changes()).toEqual([
      `POST subscription_schedules from_subscription=${subscription.id}`,
      `POST subscription_schedules/${schedule.id} end_behavior=release&phases[0][items][0][price]=price_yearly`
        + `&phases[0][currency]=nzd&phases[0][start_date]=${NOW / 1000}&phases[0][end_date]=${NEXT_YEAR}`
        + "&phases[1][items][0][price]=price_monthly&phases[1][currency]=nzd"
        + "&phases[1][duration][interval]=month&phases[1][duration][interval_count]=1",
    ]);
    const after = await visit(back);
    expect(after.main).toContain(`<p class="notice" role="status">${saved("monthly")}</p>`);
    // The day is only said once, with the plan.
    expect(after.text.split("on 5 January 2028")).toHaveLength(2);
    expect(after.text).toContain(MOVING);
    expect(after.main).toContain(KEEP_YEARLY);
    expect(after.main).not.toContain("/account/switch");
    expect(charges()).toEqual([]);
    expect(logs.text()).toBe("");
  });

  it("releases the schedule if the monthly phase can't be added", async () => {
    const subscription = await yearly();
    const form = await formFor("monthly");
    stripe.fail(/^POST \/v1\/subscription_schedules\/[^/]+$/, 400);
    const page = await visit(await press("/account/switch", form));
    expect(page.text).toContain(FAILED);
    expect(stripe.schedules.map((s) => s.status)).toEqual(["released"]);
    expect(subscription.schedule).toBeNull();
    expect(page.main).toContain(link("monthly"));
  });

  it("still works if an earlier try left its schedule behind", async () => {
    const subscription = await yearly();
    const form = await formFor("monthly");
    stripe.fail(/^POST \/v1\/subscription_schedules\/.+$/, 400, 2);
    expect(await press("/account/switch", form)).toBe("/account?change=not-switched-monthly");
    expect(subscription.schedule).not.toBeNull();
    vi.setSystemTime(NOW + 60_000);
    expect((await visit(await confirm("monthly"))).text).toContain(saved("monthly"));
    expect(stripe.schedules).toHaveLength(1);
  });

  it("says it's done if only Stripe's answer was lost", async () => {
    await yearly();
    const form = await formFor("monthly");
    stripe.loseAnswer("POST /v1/subscription_schedules", 1);
    expect((await visit(await press("/account/switch", form))).text).toContain(saved("monthly"));
    expect(stripe.schedules).toHaveLength(1);
  });

  it("makes one schedule from two clicks at once", async () => {
    await yearly();
    const form = await formFor("monthly");
    const making = stripe.holdNextAnswer("POST /v1/subscription_schedules");
    const first = press("/account/switch", form);
    await making.answered;
    // By now the schedule is there, but has no monthly phase yet.
    const second = await press("/account/switch", form);
    making.arrive();
    for (const back of [second, await first]) expect(back).toBe("/account?change=switched-monthly");
    expect(stripe.schedules).toHaveLength(1);
    expect(await row()).toMatchObject({ nextPlan: "monthly", nextAmount: 1500, nextChangeAt: NEXT_YEAR * 1000 });
  });

  it.each([400, 500])("leaves a switch that another tab has just made, if this one then fails (%s)", async (status) => {
    const subscription = await yearly();
    // Left from an earlier try, so both tabs use it.
    const { id } = await stripeFor(env, 0).subscriptionSchedules.create({ from_subscription: subscription.id });
    const early = await formFor("monthly");
    vi.setSystemTime(NOW + 10_000);
    const late = await formFor("monthly");
    const read = stripe.holdNextAnswer(`GET /v1/subscription_schedules/${id}`);
    const second = press("/account/switch", late);
    await read.answered;
    expect(await press("/account/switch", early)).toBe("/account?change=switched-monthly");
    stripe.fail(`POST /v1/subscription_schedules/${id}`, status);
    read.arrive();
    expect(await second).toBe("/account?change=switched-monthly");
    expect(subscription.schedule).toBe(id);
    expect((await visit("/account?updated=1")).text).toContain(MOVING);
  });

  it("doesn't undo a cancellation pressed at the same moment", async () => {
    const subscription = await yearly();
    const form = await formFor("monthly");
    // After this one has checked that they aren't cancelling, and before it asks for the schedule.
    const checked = stripe.holdNextAnswer("GET /v1/prices");
    const pressed = press("/account/switch", form);
    await checked.answered;
    subscription.cancel_at = NEXT_YEAR;
    checked.arrive();
    const back = await pressed;
    expect(back).toBe("/account?change=set-to-end");
    const [schedule] = stripe.schedules;
    expect(changes()).toEqual([
      `POST subscription_schedules from_subscription=${subscription.id}`, `POST subscription_schedules/${schedule.id}/release`,
    ]);
    expect(subscription).toMatchObject({ cancel_at: NEXT_YEAR, schedule: null });
    const page = await visit(back);
    expect(page.text).toContain(SET_TO_END);
    expect(page.text).toContain("Premium ends on 5 January 2028 You won't be charged again. Keep Premium");
  });

  it("isn't switched if the schedule would end on another day than the one shown", async () => {
    const subscription = await yearly();
    const form = await formFor("monthly");
    const making = stripe.holdNextAnswer(`GET ${LIST}`);
    const pressed = press("/account/switch", form);
    await making.answered;
    subscription.items.data[0].current_period_end = NEXT_YEAR + 86_400;
    making.arrive();
    expect(await pressed).toBe("/account?change=not-switched-monthly");
    expect(subscription.schedule).toBeNull();
  });
});

describe("keeping yearly", () => {
  it("calls off the switch", async () => {
    const subscription = await yearly();
    await confirm("monthly");
    stripe.calls.length = 0;
    const page = await visit(await press("/account/keep-yearly"));
    expect(changes()).toEqual([`POST subscription_schedules/${stripe.schedules[0].id}/release`]);
    expect(subscription.schedule).toBeNull();
    expect(page.main).toContain('<p class="notice" role="status">You\'re staying on the yearly plan.</p>');
    expect(page.text).toContain("Yearly plan Your next payment is NZ$75 on 5 January 2028. Switch to monthly");
    expect(page.main).toContain(link("monthly"));
  });

  it("has nothing to do if no switch is waiting", async () => {
    expect(await keepPlan(env, user)).toBe("nothing");
    await yearly();
    expect((await visit(await press("/account/keep-yearly"))).text).toContain(UNCHANGED);
    expect(sent()).toEqual([]);
  });

  it.each([429, 500])("can't tell without a clear answer (%s)", async (status) => {
    await yearly();
    await confirm("monthly");
    stripe.fail(/release$/, status);
    expect(await press("/account/keep-yearly")).toBe("/account?change=keep-plan-unknown");
  });

  it("says so if Stripe refuses", async () => {
    await yearly();
    await confirm("monthly");
    stripe.fail(/release$/, 400);
    const page = await visit(await press("/account/keep-yearly"));
    expect(page.text).toContain(FAILED);
    expect(page.main).toContain(KEEP_YEARLY);
  });

  it("doesn't show the row if Stripe can't be asked either", async () => {
    await yearly();
    await confirm("monthly");
    const first = stripe.holdNextAnswer(`GET ${LIST}`);
    const pressed = press("/account/keep-yearly");
    await first.answered;
    stripe.fail(LIST, 500);
    stripe.fail(/release$/, 500);
    first.arrive();
    const page = await visit(await pressed);
    expect(page.text).toContain(UNKNOWN);
    expect(page.text).toContain(NO_STATE);
  });
});

describe("if what they were shown is no longer so", () => {
  it.each<[string, (form: Record<string, string>) => void]>([
    ["a page over an hour old", () => void vi.setSystemTime(NOW + HOUR + 1_000)],
    ["a time still to come", (form) => void (form.at = String(NOW + 60_000))],
    ["a time just further ahead than clocks differ", (form) => void (form.at = String(NOW + 11_000))],
    ["a time far ahead", (form) => void (form.at = String(NOW + 40 * 24 * HOUR))],
    ["a time without end", (form) => void (form.at = "9".repeat(400))],
    ["a time that isn't a whole second", (form) => void (form.at = String(NOW - 500))],
    ["no time", (form) => void delete form.at],
    ["a smaller charge", (form) => void (form.dueNow = "5999")],
    ["a lower price", (form) => void (form.amount = "7499")],
    ["a higher price", (form) => void (form.amount = "7501")],
    ["no charge given", (form) => void (form.dueNow = "")],
    ["nonsense", (form) => void (form.dueNow = "6e3")],
  ])("charges nothing and shows the page again: %s", async (_, change) => {
    await monthly();
    const form = await formFor("yearly");
    change(form);
    const back = await press("/account/switch", form);
    expect(back).toBe("/account/switch?to=yearly&changed=1");
    expect(sent()).toEqual([]);
    const page = await visit(back);
    expect(page.main).toContain(`<p class="problem" role="alert">${SHOWN_AGAIN}</p>`);
    expect(page.text).toContain("Pay today NZ$");
    expect((await visit(await press("/account/switch", page.hidden("<form")))).text).toContain(now("yearly"));
    expect(charges()).toHaveLength(1);
  });

  it("needs the charge to be given even when it's nothing", async () => {
    await yearly({ status: "trialing", periodEnd: IN_A_WEEK });
    const form = await formFor("monthly");
    expect(await press("/account/switch", { ...form, dueNow: "" })).toContain("changed=1");
    expect(sent()).toEqual([]);
  });

  it("allows for a clock that is a few seconds behind", async () => {
    await monthly();
    const form = await formFor("yearly");
    vi.setSystemTime(NOW - 5_000);
    expect(await press("/account/switch", form)).toBe("/account?change=switched-yearly");
  });

  it.each(["monthly", "yearly"] as const)("changes nothing for a time ahead of both now and their %s period", async (plan) => {
    await (plan === "monthly" ? monthly() : yearly());
    const to = plan === "monthly" ? "yearly" : "monthly", form = await formFor(to);
    expect(await press("/account/switch", { ...form, at: String(NOW + 11_000) })).toBe(`/account/switch?to=${to}&changed=1`);
    expect(sent()).toEqual([]);
    expect(await press("/account/switch", { ...form, at: String(NOW + 10_000) })).toBe(`/account?change=switched-${to}`);
  });

  describe.each(["monthly", "yearly"] as const)("when Stripe's time is ahead of this clock, on the %s plan", (plan) => {
    const to = plan === "monthly" ? "yearly" : "monthly", began = IN_A_MONTH * 1000;
    beforeEach(async () => {
      const subscription = await (plan === "monthly" ? monthly() : yearly());
      Object.assign(subscription.items.data[0], { current_period_start: IN_A_MONTH, current_period_end: NEXT_YEAR });
    });

    it("switches, going by when their period began", async () => {
      const form = await formFor(to);
      expect(form.at).toBe(String(began));
      expect(await press("/account/switch", form)).toBe(`/account?change=switched-${to}`);
    });

    it.each([["before it began", -1_000], ["further after it than clocks differ", 11_000]])("changes nothing for a time %s", async (_, by) => {
      const form = await formFor(to);
      expect(await press("/account/switch", { ...form, at: String(began + by) })).toBe(`/account/switch?to=${to}&changed=1`);
      expect(sent()).toEqual([]);
    });
  });

  it("asks again after a renewal, though the numbers are the same", async () => {
    const subscription = await yearly({ status: "trialing", periodEnd: IN_A_WEEK });
    vi.setSystemTime(IN_A_WEEK * 1000 - 2 * 60_000);
    const form = await formFor("monthly");
    vi.setSystemTime(IN_A_WEEK * 1000 + 50 * 60_000);
    Object.assign(subscription, { status: "active" });
    Object.assign(subscription.items.data[0], { current_period_start: IN_A_WEEK, current_period_end: NEXT_YEAR });
    expect(await press("/account/switch", form)).toBe("/account/switch?to=monthly&changed=1");
    expect(sent()).toEqual([]);
  });

  it("shows today's amount if they have less credit than before", async () => {
    await monthly();
    stripe.customers.at(-1)!.balance = -2000;
    const form = await formFor("yearly");
    stripe.customers.at(-1)!.balance = -1000;
    const page = await visit(await press("/account/switch", form));
    expect(page.text).toContain(SHOWN_AGAIN);
    expect(page.text).toContain("Pay today NZ$50");
    expect(charges()).toEqual([]);
  });
});

describe("when the payment doesn't work", () => {
  it.each<[string, NonNullable<FakeStripe["cardProblem"]>, string, string]>([
    ["declined", { code: "card_declined", decline_code: "generic_decline" }, "declined", DECLINED],
    ["expired", { code: "expired_card" }, "declined", DECLINED],
    ["the bank must approve", { code: "subscription_payment_intent_requires_action" }, "approve", APPROVE],
    ["the bank must approve (invoice)", { code: "invoice_payment_intent_requires_action" }, "approve", APPROVE],
    ["the bank must approve (card)", { code: "card_declined", decline_code: "authentication_required" }, "approve", APPROVE],
    ["approval was tried and failed", { code: "payment_intent_authentication_failure" }, "declined", DECLINED],
  ])("changes nothing and says so: %s", async (_, problem, code, sentence) => {
    const subscription = await monthly();
    const before = await row();
    stripe.cardProblem = problem;
    const back = await confirm("yearly");
    expect(back).toBe(`/account?change=${code}`);
    const page = await visit(back);
    expect(page.main).toContain('<p class="problem" role="alert">');
    expect(page.text).toContain(sentence);
    expect(page.text).toContain("Monthly plan Your next payment is NZ$15 on 29 January. Switch to yearly");
    expect(planOf(subscription)).toBe("price_monthly");
    expect(await row()).toMatchObject({ plan: "monthly", currentPeriodEnd: before.currentPeriodEnd });
    expect(stripe.invoices).toEqual([]);
    expectLogged(subscription.id);
  });

  // Stripe names what it couldn't find, except when it's a card.
  it("doesn't blame the card if something else is missing", async () => {
    await monthly();
    stripe.cardProblem = { code: "resource_missing", param: "items[0][price]", status: 400 };
    const page = await visit(await confirm("yearly"));
    expect(page.text).toContain(FAILED);
    expect(page.text).not.toContain("declined");
  });

  it("works with another card, from a page opened again", async () => {
    await monthly();
    stripe.cardProblem = { code: "card_declined" };
    await confirm("yearly");
    stripe.cardProblem = null;
    vi.setSystemTime(NOW + 60_000);
    expect(await confirm("yearly")).toBe("/account?change=switched-yearly");
    expect(charges()).toHaveLength(1);
  });

  it("still says declined if the sync after it fails, since Stripe's answer was clear", async () => {
    await monthly();
    stripe.cardProblem = { code: "card_declined" };
    expect(await confirmThenLoseStripe(await formFor("yearly"))).toBe("/account?change=declined");
  });
});

describe("two clicks at once", () => {
  it("charge once, with the same key", async () => {
    const { id } = await monthly();
    const form = await formFor("yearly");
    // The first is ready to pay, and waits while the second does all of it.
    const quoted = stripe.holdNextAnswer(`POST ${PREVIEW}`);
    const first = press("/account/switch", form);
    await quoted.answered;
    const second = await press("/account/switch", form);
    quoted.arrive();
    for (const back of [await first, second]) expect(back).toBe("/account?change=switched-yearly");
    expect(sent().map((c) => c.idempotencyKey)).toEqual(Array(2).fill(`llama-switch-${id}-yearly-${NOW}`));
    expect(charges()).toEqual([6000]);
  });

  it("charge once from two pages opened at different times", async () => {
    await monthly();
    const early = await formFor("yearly");
    vi.setSystemTime(NOW + 10_000);
    const late = await formFor("yearly");
    vi.setSystemTime(NOW + 20_000);
    const quoted = stripe.holdNextAnswer(`POST ${PREVIEW}`);
    const first = press("/account/switch", late);
    await quoted.answered;
    await press("/account/switch", early);
    quoted.arrive();
    expect(await first).toBe("/account?change=switched-yearly");
    // Stripe accepts the second one too, with a bill for nothing.
    expect(stripe.invoices.map((i) => i.amount_paid)).toEqual([6000, 0]);
    expect(logs.text()).toBe("");
  });

  it("does nothing more once it's done", async () => {
    await monthly();
    const form = await formFor("yearly");
    await press("/account/switch", form);
    expect((await visit(await press("/account/switch", form))).text).toContain(UNCHANGED);
    expect(charges()).toEqual([6000]);
  });
});

describe("an old tab, whose switch has been undone since", () => {
  it.each<[string, Record<string, unknown>, PlanName, () => Promise<string>]>([
    ["during a trial", { status: "trialing", periodEnd: IN_A_WEEK, plan: "monthly" }, "yearly", () => confirm("monthly")],
    ["at the end of the year", {}, "monthly", () => press("/account/keep-yearly")],
  ])("doesn't say it's done when Stripe only repeats its earlier answer (%s)", async (_, o, to, undo) => {
    await yearly(o);
    const form = await formFor(to);
    expect(await press("/account/switch", form)).toBe(`/account?change=switched-${to}`);
    vi.setSystemTime(NOW + 60_000);
    await undo();
    const back = await press("/account/switch", form);
    expect(back).toBe(`/account?change=switch-unknown-${to}`);
    const page = await visit(back);
    expect(page.text).toContain(UNKNOWN);
    expect(page.main).toContain(link(to));
    // A page opened now works.
    expect((await visit(await confirm(to))).text).toContain(to === "yearly" ? now(to) : saved(to));
  });
});

describe("when it can't be offered", () => {
  const cases: [string, PlanName, Record<string, unknown>, (s: Record<string, any>) => void, string][] = [
    ["they have that plan already", "yearly", {}, () => {}, "/account"],
    ["it's set to end", "monthly", { cancel_at_period_end: true }, () => {}, "/account"],
    ["a switch is waiting", "monthly", {}, (s) => void switching(stripe, s, "monthly", NEXT_YEAR), "/account"],
    ["it has ended", "monthly", {}, (s) => void Object.assign(s, { status: "canceled", ended_at: NOW / 1000 }), "/account"],
    ...["past_due", "unpaid", "paused"].map((status) =>
      [`a payment has failed (${status})`, "monthly", { status }, () => {}, DUE] as (typeof cases)[number]),
    ["a new bill hasn't been charged yet", "monthly", {}, (s) => void stripe.addDraft(s, 7500), DUE],
    ["a bill is open", "monthly", {}, (s) => void (stripe.addDraft(s, 7500).status = "open"), OWING],
    ["an older bill is due, behind a paid one", "monthly", {}, (s) => {
      stripe.addDraft(s, 7500);
      stripe.addInvoice({ customer: s.customer, subscription: s.id, amount_paid: 100 });
    }, DUE],
    ["an older bill is unpaid, behind a paid one", "monthly", {}, (s) => {
      stripe.addInvoice({ customer: s.customer, subscription: s.id, status: "open", amount_due: 7500 });
      stripe.addInvoice({ customer: s.customer, subscription: s.id, amount_paid: 100 });
    }, OWING],
    ["a payment has failed, with its bill", "monthly", { status: "past_due" }, (s) =>
      void stripe.addInvoice({ customer: s.customer, subscription: s.id, status: "open", amount_due: 7500 }), OWING],
    ["there are two subscriptions", "monthly", {}, (s) =>
      void stripe.addSubscription({ customer: s.customer, currency: "nzd", periodEnd: NEXT_YEAR }), SEVERAL],
  ];

  it.each(cases)("does nothing if %s", async (_, to, o, change, expected) => {
    const subscription = await yearly(o);
    change(subscription);
    const count = stripe.invoices.length;
    const amount = to === "monthly" ? "1500" : "7500";
    const back = await press("/account/switch", { to, at: String(NOW), dueNow: "0", amount });
    expect(sent()).toEqual([]);
    expect(stripe.invoices).toHaveLength(count);
    if (expected === "/account") {
      expect(back).toBe("/account?change=unchanged");
      expect((await get(`/account/switch?to=${to}`, { cookie })).headers.get("location")).toBe("/account");
    } else {
      expect(back).toBe(`/account/switch?to=${to}`);
      const page = await visit(back);
      expect(page.text).toContain(expected);
      expect(page.main).not.toContain("<form");
    }
  });

  it("logs that someone has two subscriptions, and leads to cancelling", async () => {
    const { customer } = await yearly();
    stripe.addSubscription({ customer, currency: "nzd", periodEnd: NEXT_YEAR });
    expect((await visit("/account/switch?to=monthly")).main).toContain('href="/account/cancel"');
    expectLogged("Switch refused", customer);
  });

  it("isn't stopped by a trial's bill for nothing", async () => {
    const subscription = await yearly({ status: "trialing", periodEnd: IN_A_WEEK });
    stripe.addDraft(subscription, 0);
    expect(await confirm("monthly")).toBe("/account?change=switched-monthly");
  });

  it("isn't offered to someone without a membership", async () => {
    expect(await quoteSwitch(env, user, "yearly")).toBe("nothing");
    await ensureCustomer(env, user, "NZ");
    stripe.calls.length = 0;
    expect(await quoteSwitch(env, user, "yearly")).toBe("nothing");
    expect(await switchPlan(env, user, { to: "yearly", at: NOW, dueNow: 6000, amount: 7500 })).toBe("nothing");
    expect(sent()).toEqual([]);
  });

  it.each(["", "?to=weekly", "?to=toString"])("goes to the account for an unknown plan (%s)", async (query) => {
    await monthly();
    expect((await get(`/account/switch${query}`, { cookie })).headers.get("location")).toBe("/account");
    expect(await press("/account/switch", { to: query.slice(4) })).toBe("/account");
    expect(sent()).toEqual([]);
  });
});

describe("which price", () => {
  it("is today's for the other plan, in their own currency, with credit for what they paid", async () => {
    const subscription = await subscriber({ plan: "monthly", currency: "sgd", periodEnd: IN_A_MONTH }, "SG");
    subscription.items.data[0].price = oldPrice("monthly", 800);
    const page = await visit("/account/switch?to=yearly");
    expect(page.text).toContain("Yearly plan S$50 Unused days on your monthly plan −S$8 Pay today S$42");
    await press("/account/switch", page.hidden("<form"));
    expect(charges()).toEqual([4200]);
  });

  it("isn't changed by where they are now", async () => {
    await monthly();
    const page = await readPage("/account/switch?to=yearly", { cookie, headers: { "cf-ipcountry": "SG" } });
    expect(page.text).toContain("Pay today NZ$60");
  });

  it.each<[PlanName, PlanName]>([["monthly", "yearly"], ["yearly", "monthly"]])(
    "is refused and logged if Stripe's differs from the site's (%s to %s)", async (plan, to) => {
      const { customer } = await yearly({ plan });
      stripe.prices.find((p) => p.id === `price_${to}`)!.currency_options.nzd.unit_amount = 9900;
      const response = await get(`/account/switch?to=${to}`, { cookie });
      expect(response.headers.get("location")).toBe(`/account?change=not-switched-${to}`);
      expect((await visit(`/account?change=not-switched-${to}`)).text).toContain(FAILED);
      expect(await switchPlan(env, user, { to, at: NOW, dueNow: 0, amount: 9900 })).toBe("failed");
      expect(sent()).toEqual([]);
      expectLogged("Switch refused", customer, `price_${to}`, "9900");
    });

  it("is refused and logged if Stripe has none to sell", async () => {
    await monthly();
    stripe.prices.find((p) => p.id === "price_yearly")!.active = false;
    expect(await quoteSwitch(env, user, "yearly")).toBe("failed");
    expectLogged("Switch refused", "premium_yearly");
  });
});

describe("when Stripe fails", () => {
  it.each([LIST, "/v1/invoices", PREVIEW, "/v1/prices"])("nothing is changed if it can't be worked out (%s)", async (path) => {
    await monthly();
    const form = await formFor("yearly");
    stripe.fail(path, 500);
    expect((await get("/account/switch?to=yearly", { cookie })).headers.get("location")).toBe("/account?change=not-switched-yearly");
    expect(await press("/account/switch", form)).toBe("/account?change=not-switched-yearly");
    expect(sent()).toEqual([]);
    expectLogged("StripeAPIError 500");
  });

  it("is done if only the answer to the payment was lost, and it's charged once", async () => {
    await monthly();
    const form = await formFor("yearly");
    const [{ id }] = stripe.subscriptions;
    stripe.loseAnswer(`POST ${LIST}/${id}`);
    const page = await visit(await press("/account/switch", form));
    expect(page.text).toContain(now("yearly"));
    expect(charges()).toEqual([6000]);
  });

  const kinds: [string, Record<string, unknown>, PlanName, RegExp][] = [
    ["paid", { plan: "monthly", periodEnd: IN_A_MONTH }, "yearly", /^POST \/v1\/subscriptions\/[^/]+$/],
    ["trial", { status: "trialing", periodEnd: IN_A_WEEK }, "monthly", /^POST \/v1\/subscriptions\/[^/]+$/],
    ["scheduled", {}, "monthly", /^POST \/v1\/subscription_schedules$/],
    ["scheduled, second step", {}, "monthly", /^POST \/v1\/subscription_schedules\/[^/]+$/],
  ];
  describe.each(kinds)("while switching (%s)", (_, o, to, path) => {
    it.each([409, 429, 500])("never says that nothing has changed if it can't tell (%s)", async (status) => {
      await yearly(o);
      const form = await formFor(to);
      stripe.fail(path, status);
      const back = await press("/account/switch", form);
      expect(back).toBe(`/account?change=switch-unknown-${to}`);
      const page = await visit(back);
      expect(page.main).toContain(`<p class="problem" role="alert">${UNKNOWN}</p>`);
      expect(page.text).not.toMatch(/nothing has changed/i);
    });

    it("says nothing has changed if Stripe clearly refused, even if it can't be asked after", async () => {
      await yearly(o);
      const form = await formFor(to);
      stripe.fail(path, 400);
      expect(await press("/account/switch", form)).toBe(`/account?change=not-switched-${to}`);
      vi.setSystemTime(NOW + 60_000);
      const later = await formFor(to);
      expect(await confirmThenLoseStripe(later)).toBe(`/account?change=not-switched-${to}`);
      expect((await visit(`/account?change=not-switched-${to}`)).text).toContain(FAILED);
    });
  });

  it("can't tell if the answer and the sync after it are both lost", async () => {
    const { id } = await monthly();
    const form = await formFor("yearly");
    stripe.loseAnswer(`POST ${LIST}/${id}`);
    const back = await confirmThenLoseStripe(form);
    expect(back).toBe("/account?change=switch-unknown-yearly");
    const page = await visit(back);
    expect(page.text).toContain(UNKNOWN);
    expect(page.text).toContain(NO_STATE);
    expect(page.text).not.toMatch(/Monthly plan|nothing has changed/i);
  });

  it("still counts if only saving it fails, and the row isn't shown", async () => {
    await monthly();
    const back = await confirmThenLoseStripe(await formFor("yearly"));
    expect(back).toBe("/account?change=switched-yearly");
    const page = await visit(back);
    expect(page.text).toContain(saved("yearly"));
    expect(page.text).toContain(NO_STATE);
  });

  it("answers failed if the database can't be read", async () => {
    await monthly();
    const o = { to: "yearly", at: NOW, dueNow: 6000, amount: 7500 } as const;
    expect(await switchPlan({ ...env, ...brokenDb("FROM billing") }, user, o)).toBe("failed");
    expect(sent()).toEqual([]);
  });
});

describe("the bill that Stripe made", () => {
  /** Presses the button, with something changing the amount between the last check and the payment. */
  async function chargedAfter(change: () => void, loseAnswer: boolean) {
    const { id } = await monthly();
    const form = await formFor("yearly");
    if (loseAnswer) stripe.loseAnswer(`POST ${LIST}/${id}`);
    const quoted = stripe.holdNextAnswer(`POST ${PREVIEW}`);
    const pressed = press("/account/switch", form);
    await quoted.answered;
    change();
    quoted.arrive();
    expect(await pressed).toBe("/account?change=switched-yearly");
    return id;
  }

  it.each([false, true])("is logged for the owner if it's more than was shown, and isn't undone (answer lost: %s)", async (lost) => {
    const id = await chargedAfter(() => void vi.setSystemTime(NOW + 2 * HOUR), lost);
    expect(charges()).toEqual([6004]);
    expectLogged(id, stripe.invoices[0].id, stripe.customers.at(-1)!.id, "6004", "6000");
  });

  it("isn't logged if it's less", async () => {
    await chargedAfter(() => void (stripe.customers.at(-1)!.balance = -1000), false);
    expect(charges()).toEqual([5000]);
    expect(logs.text()).toBe("");
  });
});

describe("someone with no card", () => {
  const cardless = () => monthly({ default_payment_method: null });

  it("is asked to add one instead of to pay", async () => {
    await cardless();
    const page = await visit("/account/switch?to=yearly");
    expect(page.text).toContain("Pay today NZ$60 Your next payment is NZ$75 on 29 December 2027."
      + " There's no card on your account to pay with. Add one first, then come back to switch. Add a card Keep monthly");
    expect(page.main).not.toContain("<form");
    // Where that leads.
    expect(page.main).toContain('<a class="button" href="/account#cards">Add a card</a>');
    expect((await visit("/account")).main).toContain('id="cards"');
  });

  it("can switch if there's nothing to pay", async () => {
    await cardless();
    stripe.customers.at(-1)!.balance = -9000;
    expect(await confirm("yearly")).toBe("/account?change=switched-yearly");
  });

  it("is told so if it was removed after they opened the page", async () => {
    const subscription = await monthly(), before = await row(), form = await formFor("yearly");
    subscription.default_payment_method = null;
    stripe.cardProblem = { code: "resource_missing", status: 400 };
    const back = await press("/account/switch", form);
    expect(back).toBe("/account?change=no-card");
    const page = await visit(back);
    expect(page.main).toContain('<p class="problem" role="alert">');
    expect(page.text).toContain(NO_CARD);
    expect(planOf(subscription)).toBe("price_monthly");
    expect(await row()).toMatchObject({ plan: "monthly", currentPeriodEnd: before.currentPeriodEnd });
    expect(stripe.invoices).toEqual([]);
  });

  it("isn't told that they have none if they've added one since, or if that can't be told", async () => {
    const { id } = await monthly();
    expect((await visit("/account?change=no-card")).main).not.toMatch(/role="(status|alert)"/);
    stripe.fail(`${LIST}/${id}`, 500);
    const page = await visit("/account/switch?to=yearly");
    expect(page.text).toContain("29 December 2027. Pay NZ$60 Keep monthly");
    expectLogged("is paid with couldn't be read");
  });
});

describe("what the page says was paid", () => {
  it("is the card that was charged, even if another is in use by now", async () => {
    const subscription = await monthly();
    await confirm("yearly");
    subscription.default_payment_method = stripe.addCard({ customer: subscription.customer }).id;
    const { text } = await visit("/account?change=switched-yearly");
    expect(text).toContain("You paid NZ$60 with your Visa ending in 4242.");
    expect(text).toContain("Mastercard ending in 4444 Expires 12/30 In use");
  });

  it("is nothing if credit covered it", async () => {
    await monthly();
    stripe.customers.at(-1)!.balance = -9000;
    expect((await visit(await confirm("yearly"))).text).toContain(`${now("yearly")} Your credit covered it, so you weren't charged.`);
  });

  it("is nothing during a trial", async () => {
    await monthly({ status: "trialing", trial_start: NOW / 1000, periodEnd: IN_A_WEEK });
    expect((await visit(await confirm("yearly"))).text).toContain(`${now("yearly")} You haven't been charged. You'll pay when your trial ends.`);
  });

  it("leaves out the card if that can't be read", async () => {
    await monthly();
    const back = await confirm("yearly");
    stripe.fail("/v1/invoice_payments", 500);
    expect((await visit(back)).text).toContain(`${now("yearly")} You paid NZ$60. Download receipt`);
    expectLogged("The card that paid invoice");
  });

  it("isn't said if the payment can't be read", async () => {
    await monthly();
    const back = await confirm("yearly");
    stripe.fail("/v1/invoices", 500);
    const page = await visit(back);
    expect(page.main).toContain(`<p class="notice" role="status">${now("yearly")}</p>`);
    expect(page.text).not.toContain("You paid");
  });
});

describe("what the page says after a switch", () => {
  it("claims no plan for a membership that has ended, if Stripe can't be asked", async () => {
    await yearly({ status: "canceled", ended_at: NOW / 1000 });
    stripe.fail(LIST, 500);
    const { text } = await visit("/account?change=switched-yearly");
    expect(text).toContain(saved("yearly"));
    expect(text).not.toContain(now("yearly"));
  });

  it("nothing if it's no longer so, such as from an old address", async () => {
    await monthly();
    for (const change of ["switched-yearly", "kept-plan"]) await visit(`/account?change=${change}`);
    expect((await visit("/account?change=switched-yearly")).main).not.toContain('role="status"');
    await confirm("yearly");
    // Never "nothing has changed" beside a row that shows the change.
    expect((await visit("/account?change=not-switched-yearly")).text).toContain(now("yearly"));
    for (const change of ["declined", "approve", "switched-monthly", "set-to-end"]) {
      expect((await visit(`/account?change=${change}`)).main).not.toMatch(/role="(status|alert)"/);
    }
    // A later sync settles what couldn't be told.
    expect((await visit("/account?change=switch-unknown-yearly")).text).toContain(now("yearly"));
  });

  it("still that it can't tell, while Stripe shows no change", async () => {
    await yearly();
    expect((await visit("/account?change=switch-unknown-monthly")).text).toContain(UNKNOWN);
    switching(stripe, stripe.subscriptions[0], "monthly", NEXT_YEAR);
    expect((await visit("/account?change=kept-plan")).main).not.toContain('role="status"');
    expect((await visit("/account?change=keep-plan-unknown")).text).toContain(UNKNOWN);
  });

  it("goes by the row if Stripe can't be asked", async () => {
    await monthly();
    await confirm("yearly");
    stripe.fail(LIST, 500);
    for (const change of ["not-switched-yearly", "switch-unknown-yearly"]) {
      const page = await visit(`/account?change=${change}`);
      expect(page.text).toContain(now("yearly"));
      expect(page.text).toContain("Yearly plan");
    }
    for (const change of ["declined", "approve"]) {
      expect((await visit(`/account?change=${change}`)).text).not.toContain("changed");
    }
  });

  it("nothing to someone without a membership", async () => {
    for (const change of ["switched-yearly", "switch-unknown-yearly", "declined", "approve", "kept-plan", "keep-plan-unknown"]) {
      expect((await visit(`/account?change=${change}`)).main).not.toMatch(/role="(status|alert)"/);
    }
  });
});

describe("the Account page", () => {
  it("offers yearly with what it saves, in their currency", async () => {
    await monthly();
    const page = await visit("/account");
    expect(page.main).toContain(link("yearly"));
    expect(page.text).toContain("Switch to yearly Save NZ$105 a year");
  });

  it("offers monthly without a saving, and either during a trial", async () => {
    await yearly();
    const page = await visit("/account");
    expect(page.main).toContain(link("monthly"));
    expect(page.text).not.toMatch(/Save [A-Z]*\$/);
    await resetDb();
    ({ user, cookie } = await signIn());
    await monthly({ status: "trialing", periodEnd: IN_A_WEEK });
    expect((await visit("/account")).main).toContain(link("yearly"));
  });

  it("doesn't claim a saving that isn't one", async () => {
    const subscription = await monthly();
    subscription.items.data[0].price = oldPrice("monthly", 600);
    const page = await visit("/account?updated=1");
    expect(page.main).toContain(link("yearly"));
    expect(page.text).not.toMatch(/Save [A-Z]*\$/);
  });

  it("says why it isn't offered while a bill is due", async () => {
    const subscription = await monthly();
    const bill = stripe.addDraft(subscription, 1500);
    bill.currency = "nzd";
    expect((await visit("/account")).text).toContain("Monthly plan Your next payment of NZ$15 is due now. You can switch plan once it goes through.");
    const page = await visit("/account");
    expect(page.main).not.toContain("/account/switch");
    expect(page.text).not.toMatch(/Save [A-Z]*\$/);
    // One that Stripe will never charge doesn't hold anything up.
    bill.auto_advance = false;
    expect((await visit("/account")).main).toContain(link("yearly"));
    expect(await quoteSwitch(env, user, "yearly")).toMatchObject({ quote: { dueNow: 6000 } });
    bill.auto_advance = true;
    stripe.chargeDrafts();
    expect((await visit("/account")).main).toContain(link("yearly"));
  });

  it("isn't confused by a bill that an earlier subscription left behind", async () => {
    const old = await monthly({ status: "canceled", ended_at: NOW / 1000 });
    stripe.addDraft(old, 1500);
    await monthly();
    expect((await visit("/account")).main).toContain(link("yearly"));
  });

  it.each<[string, Record<string, unknown>]>([
    ["cancelling", { cancel_at_period_end: true }], ["failed", { status: "past_due" }], ["ended", { status: "canceled" }],
  ])("doesn't offer it (%s)", async (_, o) => {
    await yearly(o);
    expect((await visit("/account")).main).not.toMatch(/\/account\/(switch|keep-yearly)/);
  });
});

describe("the pages", () => {
  it("use no inline scripts or styles, and lead back", async () => {
    await monthly();
    const { main } = await visit("/account/switch?to=yearly");
    expect(main).not.toMatch(/ style="|<script| on\w+="/);
    expect(main).toContain('<a class="button quiet" href="/account">Keep monthly</a>');
  });

  it("send signed-out people to sign in, then back", async () => {
    const leads = async (response: Promise<Response>) => (await response).headers.get("location");
    expect(await leads(get("/account/switch?to=yearly"))).toBe(`/login?next=${encodeURIComponent("/account/switch?to=yearly")}`);
    expect(await leads(post("/account/switch", {}))).toBe("/login?next=%2Faccount");
    expect(await leads(post("/account/keep-yearly", {}))).toBe("/login?next=%2Faccount");
  });

  it("aren't there while sales are off, and refuse a form from another site", async () => {
    await monthly();
    const off = { cookie, env: { STRIPE_SECRET_KEY: "" } };
    for (const response of [get("/account/switch?to=yearly", off), post("/account/switch", {}, off), post("/account/keep-yearly", {}, off)]) {
      expect((await response).status).toBe(404);
    }
    for (const path of ["/account/switch", "/account/keep-yearly"]) {
      expect((await post(path, {}, { cookie, headers: { origin: "https://evil.test" } })).status).toBe(403);
    }
    expect(stripe.calls).toEqual([]);
  });

  it("use only their own subscription, whatever the form says", async () => {
    const other = stripe.addSubscription({ customer: "cus_other", plan: "monthly" });
    const mine = await monthly();
    await press("/account/switch", { ...await formFor("yearly"), subscription: other.id, customer: "cus_other" });
    expect([planOf(mine), planOf(other)]).toEqual(["price_yearly", "price_monthly"]);
  });
});

describe("the fake Stripe", () => {
  it("refuses what the real one does", async () => {
    const real = stripeFor(env, 0), refused = { statusCode: 400 };
    const subscription = await monthly({ status: "trialing", periodEnd: IN_A_WEEK });
    const items = [{ id: subscription.items.data[0].id, price: "price_yearly" }];
    const now = { type: "now" } as const;
    const update = (o: object) => real.subscriptions.update(subscription.id, { items, payment_behavior: "error_if_incomplete", ...o });
    const preview = (o: object) => real.invoices.createPreview({ subscription: subscription.id, subscription_details: { items, ...o } });
    for (const ask of [update, preview]) {
      await expect(ask({ billing_cycle_anchor: now, proration_behavior: "always_invoice" })).rejects.toMatchObject(refused);
    }
    Object.assign(subscription, { status: "active" });
    for (const ask of [update, preview]) {
      await expect(ask({ billing_cycle_anchor: "now", proration_behavior: "always_invoice" })).rejects.toMatchObject(refused);
      await expect(ask({ billing_cycle_anchor: now, proration_date: NOW / 1000 })).rejects.toMatchObject(refused);
    }
    stripe.cardProblem = { code: "card_declined" };
    await expect(update({ billing_cycle_anchor: now })).rejects.toMatchObject({ statusCode: 402, code: "card_declined" });
    expect(planOf(subscription)).toBe("price_monthly");
    await real.subscriptionSchedules.create({ from_subscription: subscription.id });
    await expect(real.subscriptionSchedules.create({ from_subscription: subscription.id })).rejects.toMatchObject(refused);
    await expect(update({ proration_behavior: "none" })).rejects.toMatchObject(refused);
  });

  it("charges what applies at that moment, whatever it previewed", async () => {
    const real = stripeFor(env, 0);
    const subscription = await monthly();
    const details = {
      items: [{ id: subscription.items.data[0].id, price: "price_yearly" }], proration_behavior: "always_invoice" as const,
      billing_cycle_anchor: { type: "now" as const },
    };
    const switchNow = () => real.subscriptions.update(subscription.id, { ...details, payment_behavior: "error_if_incomplete" });
    const preview = await real.invoices.createPreview({ subscription: subscription.id, subscription_details: details });
    expect(preview.amount_due).toBe(6000);
    expect(preview.lines.data.map((line) => line.amount)).toEqual([-1500, 7500]);
    vi.setSystemTime(NOW + 2 * HOUR);
    await switchNow();
    await switchNow();
    expect(stripe.invoices.map((i) => i.amount_paid)).toEqual([6004, 0]);
  });

  it("gives one that is set to end a schedule that ends it", async () => {
    const real = stripeFor(env, 0);
    const subscription = await yearly({ cancel_at: NEXT_YEAR });
    const { id, end_behavior: end, phases: [phase] } = await real.subscriptionSchedules.create({ from_subscription: subscription.id });
    expect(end).toBe("cancel");
    await real.subscriptionSchedules.update(id, { end_behavior: "release", phases: [{
      items: [{ price: "price_yearly" }], currency: "nzd", start_date: phase.start_date, end_date: phase.end_date,
    }] });
    expect(subscription.cancel_at).toBeNull();
  });
});
