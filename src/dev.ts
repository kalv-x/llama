// ONLY FOR TESTING. The shortcuts in the dark bar on your own computer, which make up people and move Stripe's time, and
// the one that the demo has.
//
// Nothing here can run on the real site, or with a live key: everything that is exported asks `sandbox` first, whatever the
// route that called it has checked. The site itself must never use anything in this file.
import type Stripe from "stripe";
import { endSession, startSession, type User, userFromToken } from "./auth";
import { findCustomer, getBilling, isLive as isRunning, syncCustomer } from "./billing";
import { COUNTRIES, DAY, type Env, isDemo, isDev, TRIAL_DAYS } from "./config";
import { logFor, release, syncAfter } from "./membership";
import { findPrice, isLive as isLiveKey, membersOn, RETRIES, stripeFor } from "./stripe";

/** A way to ask Stripe that can only ever reach a sandbox, from your own computer or `where` it says. Null anywhere else. */
const sandbox = (env: Env, where = isDev): Stripe | null =>
  (where(env) && membersOn(env) && !isLiveKey(env) ? stripeFor(env, RETRIES) : null);

/** What to say when a shortcut didn't work. */
export const PROBLEMS = {
  refused: {
    title: "That didn't work",
    text: "Stripe couldn't be reached, or refused. Try again in a minute. If it keeps happening, become someone new with the dark bar. The reason is in the Terminal window that runs Llama.",
  },
  notMade: {
    title: "That didn't work",
    text: "Stripe couldn't be reached, or refused, so you're still who you were. Try again in a minute. The reason is in the Terminal window that runs Llama.",
  },
  prices: {
    title: "Llama's prices aren't in Stripe",
    text: "Your sandbox doesn't have the prices that Llama shows. The setup guide says how to add them, in part 2, step 5. Then try again.",
  },
  slow: {
    title: "We couldn't tell if Stripe has finished",
    text: "Wait a minute, then open your account to see.",
  },
  gone: {
    title: "This person is no longer in Stripe",
    text: "Stripe deletes these test people after 30 days. Press Paying member in the dark bar to become a new one.",
  },
} as const;
export type Problem = keyof typeof PROBLEMS;
export const isProblem = (value: string | undefined): value is Problem => !!value && Object.hasOwn(PROBLEMS, value);

const COUNTRY = "AU", { currency: CURRENCY, monthly: AMOUNT } = COUNTRIES[COUNTRY];

/** People on a test clock have their own kind of address, so that no page has to ask Stripe who they are. */
const ON_CLOCK = "test-clock";
const isOnClock = ({ email }: User): boolean => email.startsWith(`${ON_CLOCK}-`) && email.endsWith("@example.com");

/** About how many seconds it takes to skip to someone's next payment. Null if they can't. */
export async function skipTime(env: Env, user: User): Promise<number | null> {
  const billing = sandbox(env) && isOnClock(user) ? await getBilling(env, user.id) : null;
  return !billing || !isRunning(billing.status) ? null : billing.nextPlan ? 30 : 15;
}

/** `token` signs in as them. Null if there's nobody to become, and then `problem` says why, if anything went wrong. */
export type Made = { token: string | null; problem: Problem | null };

/** Makes someone new. If anything fails on the way, nobody is signed in as them. */
async function makePerson(
  env: Env, name: string, setUp: (stripe: Stripe, user: User, price: string) => Promise<Problem | null>, where = isDev,
): Promise<Made> {
  const stripe = sandbox(env, where);
  if (!stripe) return { token: null, problem: null };
  let token: string | null = null;
  try {
    const price = await findPrice(stripe, "monthly", CURRENCY);
    if (price?.amount !== AMOUNT) return { token: null, problem: "prices" };
    // Emails to example.com are only printed, never sent.
    token = await startSession(env, `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`);
    const user = (await userFromToken(env, token))!;
    return { token, problem: await setUp(stripe, user, price.id) };
  } catch (error) {
    logFor(undefined, "A person for testing couldn't be made", error);
    if (token) await endSession(env, token);
    return { token: null, problem: "notMade" };
  }
}

/** The subscription that a real purchase makes, starting with the free trial. */
const startTrial = (stripe: Stripe, user: User, customer: string, price: string, card?: string): Promise<Stripe.Subscription> =>
  stripe.subscriptions.create({
    customer, currency: CURRENCY, items: [{ price }], trial_period_days: TRIAL_DAYS,
    billing_mode: { type: "flexible" }, metadata: { user_id: user.id }, ...(card && { default_payment_method: card }),
  });

/** Someone whose free trial has been used and has ended. They aren't on a test clock, so that they can buy as usual. */
export const makePastMember = (env: Env): Promise<Made> => makePerson(env, "test", async (stripe, user, price) => {
  const { id: customer } = await findCustomer(env, user, COUNTRY, RETRIES);
  const { id } = await startTrial(stripe, user, customer, price);
  await stripe.subscriptions.cancel(id);
  await syncCustomer(env, customer, RETRIES);
  return null;
});

/**
 * For visitors to the demo: someone on the monthly plan who has just paid for it, with their free trial already used. They
 * aren't on a test clock, so it takes a few seconds, and Stripe doesn't delete them after 30 days.
 */
export const makeDemoMember = (env: Env): Promise<Made> => makePerson(env, "member", async (stripe, user, price) => {
  const { id: customer } = await findCustomer(env, user, COUNTRY, RETRIES);
  await env.DB.prepare("UPDATE billing SET trial_used_at = ? WHERE user_id = ?").bind(Date.now() - TRIAL_DAYS * DAY, user.id).run();
  const card = await stripe.paymentMethods.attach("pm_card_visa", { customer });
  await stripe.subscriptions.create({
    customer, currency: CURRENCY, items: [{ price }], default_payment_method: card.id, payment_behavior: "error_if_incomplete",
    billing_mode: { type: "flexible" }, metadata: { user_id: user.id },
  });
  return (await syncAfter(env, customer)) ? null : "slow";
}, isDemo);

/** Stripe charges a new bill about an hour after it's made. In seconds, like all of Stripe's times. */
const CHARGED_AFTER = 3700;

/** Someone on the monthly plan, on a test clock, whose trial is over and whose first payment has just been taken. */
export const makePayingMember = (env: Env): Promise<Made> => makePerson(env, ON_CLOCK, async (stripe, user, price) => {
  // Their trial starts in the past, so that by the time they've paid, their clock is at the real time. Until the first
  // skip, all their dates are then as they'd be for a real member, and they can switch plan.
  const start = Math.floor(Date.now() / 1000) - TRIAL_DAYS * DAY / 1000 - CHARGED_AFTER;
  const clock = await stripe.testHelpers.testClocks.create({ frozen_time: start, name: user.email });
  // Only a new customer can be put on a clock, so findCustomer can't be used.
  const { id: customer } = await stripe.customers.create({ email: user.email, metadata: { user_id: user.id }, test_clock: clock.id });
  await env.DB.prepare("INSERT INTO billing (user_id, stripe_customer_id, country) VALUES (?, ?, ?)").bind(user.id, customer, COUNTRY).run();
  const card = await stripe.paymentMethods.attach("pm_card_visa", { customer });
  const { items } = await startTrial(stripe, user, customer, price, card.id);
  const problem = await moveClock(stripe, clock.id, {
    from: start, to: items.data[0].current_period_end + CHARGED_AFTER, ends: Date.now() + PATIENCE,
  });
  if (problem === "refused") throw new Error("their test clock didn't move");
  return (await syncAfter(env, customer)) ? problem : "slow";
});

/**
 * Moves someone on a test clock to just after their next payment is taken, or their plan ends. Null if it's done, or if
 * there is nothing to skip to.
 */
export async function skipToNextPayment(env: Env, user: User): Promise<Problem | null> {
  const stripe = sandbox(env), stored = stripe && await getBilling(env, user.id);
  if (!stripe || !stored) return null;
  const { stripeCustomerId: customer } = stored, ends = Date.now() + PATIENCE;
  let problem: Problem | null = null, joined = false;
  try {
    const found = await stripe.customers.retrieve(customer, { expand: ["test_clock"] });
    if (found.deleted) return "gone";
    const { test_clock: clock } = found;
    if (!clock || typeof clock === "string") return null;
    // An earlier press is still going, so this one waits for it instead of skipping twice.
    joined = clock.status === "advancing";
    if (joined) problem = await waitForClock(stripe, clock.id, ends);
    if (!problem) {
      const billing = (await syncCustomer(env, customer, RETRIES))?.billing;
      if (!billing || !isRunning(billing.status) || billing.currentPeriodEnd === null) return null;
      // A change of plan comes with the next payment, so while it's waiting, an earlier press only got part of the way.
      const changes = billing.nextPlan !== null;
      if (joined && !changes) return null;
      problem = await moveClock(stripe, clock.id, {
        from: clock.status_details.advancing?.target_frozen_time ?? clock.frozen_time,
        to: billing.currentPeriodEnd / 1000 + CHARGED_AFTER, step: changes ? SHORT_STEP : undefined, ends,
      });
    }
  } catch (error) {
    logFor(customer, "The skip to the next payment failed", error);
    return joined ? "slow" : "refused";
  }
  if (problem === "refused") return problem;
  return (await syncAfter(env, customer)) ? problem : "slow";
}

/** How long one press has to move a clock, in milliseconds. It usually takes 11 to 20 seconds, or 30 in short steps. */
const PATIENCE = 60_000;

/**
 * Stripe moves a clock by at most two of the shortest billing period at a time, and counts the months of a monthly plan
 * that is only waiting. The shortest two months are 59 days. In seconds.
 */
const SHORT_STEP = 59 * DAY / 1000;

/** How long Stripe has to answer, out of what is left. Always long enough for it to be able to. */
const answerWithin = (most: number, ends: number) => ({ timeout: Math.max(Math.min(ends - Date.now(), most), 1_000) });

/**
 * Moves a test clock, in steps if it has to be, and waits after each until Stripe has done all that happens on the way.
 * If time runs out, it stays where it got to. Throws if Stripe can't say whether a step has begun.
 */
async function moveClock(
  stripe: Stripe, id: string, { from, to, step = Infinity, ends }: { from: number; to: number; step?: number; ends: number },
): Promise<"refused" | "slow" | null> {
  for (let next = from; next < to;) {
    if (Date.now() >= ends) return "slow";
    next = Math.min(next + step, to);
    try {
      // Stripe answers this at once, before it starts.
      await stripe.testHelpers.testClocks.advance(id, { frozen_time: next }, answerWithin(10_000, ends));
    } catch (error) {
      logFor(undefined, `Test clock ${id} couldn't be moved`, error);
      // Another press may have moved it first, or only Stripe's answer was lost.
      const { status, frozen_time: time } = await stripe.testHelpers.testClocks.retrieve(id, undefined, answerWithin(5_000, ends));
      if (status !== "advancing" && time < next) return "refused";
    }
    const problem = await waitForClock(stripe, id, ends);
    if (problem) return problem;
  }
  return null;
}

async function waitForClock(stripe: Stripe, id: string, ends: number): Promise<"refused" | "slow" | null> {
  let failure: { error: unknown } | null = null;
  while (Date.now() < ends) {
    try {
      const { status } = await stripe.testHelpers.testClocks.retrieve(id, undefined, { ...answerWithin(5_000, ends), maxNetworkRetries: 0 });
      if (status === "ready") return null;
      if (status !== "advancing") {
        console.error(`Test clock ${id} stopped with the status ${status}`);
        return "refused";
      }
      failure = null;
    } catch (error) {
      // It's still moving, whether or not Stripe can be asked, so it's asked again.
      failure = { error };
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (failure) logFor(undefined, `Test clock ${id} couldn't be read`, failure.error);
  return "slow";
}

/** Ends whatever someone has straight away, with no questions. */
export async function endForTesting(env: Env, user: User): Promise<Problem | null> {
  const stripe = sandbox(env), billing = stripe && await getBilling(env, user.id);
  if (!stripe || !billing) return null;
  const { stripeCustomerId: customer } = billing;
  try {
    const { data } = await stripe.subscriptions.list({ customer, status: "all", limit: 100 });
    for (const { id, status, schedule } of data) {
      if (!isRunning(status)) continue;
      if (schedule) await release(stripe, id, typeof schedule === "string" ? schedule : schedule.id);
      await stripe.subscriptions.cancel(id);
    }
    await syncCustomer(env, customer);
    return null;
  } catch (error) {
    logFor(customer, "The subscription couldn't be ended for testing", error);
    return "refused";
  }
}
