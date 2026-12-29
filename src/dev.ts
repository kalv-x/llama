// ONLY FOR TESTING, ON YOUR OWN COMPUTER. The shortcuts in the dark bar, which make up people and move Stripe's time.
//
// Nothing here can run anywhere else, or with a live key: everything that is exported asks `sandbox` first, whatever the
// route that called it has checked. The site itself must never use anything in this file.
import type Stripe from "stripe";
import { endSession, startSession, type User, userFromToken } from "./auth";
import { findCustomer, getBilling, isLive as isRunning, syncCustomer } from "./billing";
import { COUNTRIES, DAY, type Env, isDev, TRIAL_DAYS } from "./config";
import { logFor, release, syncAfter } from "./membership";
import { findPrice, isLive as isLiveKey, membersOn, RETRIES, stripeFor } from "./stripe";

/** A way to ask Stripe that can only ever reach a sandbox, from your own computer. Null anywhere else. */
const sandbox = (env: Env): Stripe | null =>
  (isDev(env) && membersOn(env) && !isLiveKey(env) ? stripeFor(env, RETRIES) : null);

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

/** Whether to offer someone the skip to their next payment. */
export const canSkip = async (env: Env, user: User): Promise<boolean> =>
  sandbox(env) !== null && isOnClock(user) && isRunning((await getBilling(env, user.id))?.status ?? null);

/** `token` signs in as them. Null if there's nobody to become, and then `problem` says why, if anything went wrong. */
export type Made = { token: string | null; problem: Problem | null };

/** Makes someone new. If anything fails on the way, nobody is signed in as them. */
async function makePerson(
  env: Env, name: string, setUp: (stripe: Stripe, user: User, price: string) => Promise<Problem | null>,
): Promise<Made> {
  const stripe = sandbox(env);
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
  const problem = await moveClock(stripe, clock.id, items.data[0].current_period_end + CHARGED_AFTER);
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
  const { stripeCustomerId: customer } = stored;
  let problem: Problem | null;
  try {
    const found = await stripe.customers.retrieve(customer, { expand: ["test_clock"] });
    if (found.deleted) return "gone";
    const { test_clock: clock } = found;
    if (!clock || typeof clock === "string") return null;
    if (clock.status === "advancing") {
      // An earlier press is still going, so this one waits for it instead of skipping twice.
      problem = await waitForClock(stripe, clock.id, Date.now() + PATIENCE);
    } else {
      const billing = (await syncCustomer(env, customer, RETRIES))?.billing;
      if (!billing || !isRunning(billing.status) || billing.currentPeriodEnd === null) return null;
      problem = await moveClock(stripe, clock.id, billing.currentPeriodEnd / 1000 + CHARGED_AFTER);
    }
  } catch (error) {
    logFor(customer, "The skip to the next payment failed", error);
    return "refused";
  }
  if (problem === "refused") return problem;
  return (await syncAfter(env, customer)) ? problem : "slow";
}

/** How long a clock has to be moved, in milliseconds. It usually takes 11 to 20 seconds. */
const PATIENCE = 60_000;

/** Moves a test clock and waits until Stripe has done all that happens on the way. Only throws if it hasn't moved. */
async function moveClock(stripe: Stripe, id: string, to: number): Promise<"refused" | "slow" | null> {
  const ends = Date.now() + PATIENCE;
  try {
    // Stripe answers this at once, before it starts.
    await stripe.testHelpers.testClocks.advance(id, { frozen_time: to }, { timeout: 10_000 });
  } catch (error) {
    logFor(undefined, `Test clock ${id} couldn't be moved`, error);
    // Another press may have moved it first, or only Stripe's answer was lost.
    const { status, frozen_time: time } = await stripe.testHelpers.testClocks.retrieve(id, undefined, { timeout: 5_000 });
    if (status !== "advancing" && time < to) return "refused";
  }
  return waitForClock(stripe, id, ends);
}

async function waitForClock(stripe: Stripe, id: string, ends: number): Promise<"refused" | "slow" | null> {
  let failure: { error: unknown } | null = null;
  for (let left = ends - Date.now(); left > 0; left = ends - Date.now()) {
    try {
      const { status } = await stripe.testHelpers.testClocks.retrieve(id, undefined, { timeout: Math.min(left, 5_000), maxNetworkRetries: 0 });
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
