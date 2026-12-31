import type Stripe from "stripe";
import type { User } from "./auth";
import { type Billing, byCustomer, findCustomer, getBilling, idOf, isLive, replaceDeleted, type Synced, syncCustomer } from "./billing";
import { COUNTRIES, type CountryCode, type Env, LOOKUP_KEYS, type PlanName, TRIAL_DAYS } from "./config";
import { syncAndWelcome } from "./emails";
import { startLimit } from "./membership";
import { premiumPath } from "./premium";
import { type Card, savedCards, titleOf } from "./saved-cards";
import { askTogether, errorForLog, findPrice, RETRIES, stripeFor } from "./stripe";

/**
 * - subscribed: they already have a subscription.
 * - changed: the page they came from showed a price or free trial that no longer applies.
 * - checking: another payment page couldn't be closed, or was paid but its subscription hasn't started yet.
 * - failed: anything else.
 */
type Started = { url: string } | { clientSecret: string; cards: PayCard[] } | { problem: "subscribed" | "changed" | "checking" | "failed" };

/** A saved card to pay with, as public/pay.js shows it. */
export type PayCard = { id: string; title: string } & Pick<Card, "brand" | "expires">;

/** Those that can be used, newest first. */
const cardsToPayWith = async (stripe: Stripe, customer: string): Promise<PayCard[]> =>
  (await savedCards(stripe, customer)).filter((card) => !card.expired)
    .map((card) => ({ id: card.id, title: titleOf(card), brand: card.brand, expires: card.expires }));

/** How much longer the pop-up waits for those once it could open, in milliseconds. */
const CARDS_PATIENCE = 1_000;

/** Those, or none if Stripe can't say in time, because a new card will do. */
async function orNone(cards: Promise<PayCard[]>, customer: string): Promise<PayCard[]> {
  try {
    return await startLimit(CARDS_PATIENCE)(() => cards);
  } catch (error) {
    console.error(`The saved cards of customer ${customer} couldn't be read, so they weren't offered:`, errorForLog(error));
    return [];
  }
}

/**
 * What the Premium page offers in a country, as one word: the days of trial, then both prices. The page's form sends
 * it back, to be compared with what applies by then. Nothing is ever charged or given because of what was sent.
 */
export const offerTerms = (country: CountryCode, trial: boolean): string =>
  [trial ? TRIAL_DAYS : 0, COUNTRIES[country].monthly, COUNTRIES[country].yearly].join("-");

/**
 * Makes a payment page for the plan at the price that was shown. Gives its secret, to open it in the pop-up with their
 * saved cards, or its address at Stripe. The order of the steps is there to stop someone paying twice, whatever other
 * clicks do meanwhile: a page is only given out once every other payment page Stripe has listed is closed, or was for a
 * subscription that is over. A page made after that list was read is found by the click that made it, which lists them
 * after making its own.
 */
export async function startCheckout(env: Env, user: User, o: Wanted): Promise<Started> {
  const started = await tryCheckout(env, user, o);
  if (!("missing" in started)) return started;
  // Everything is checked again with the new customer. If that one is missing too, something else is wrong.
  const replaced = await replaceDeleted(env, user, started.missing, RETRIES).catch((error) => {
    console.error(`Customer ${started.missing} couldn't be replaced:`, errorForLog(error));
    return false;
  });
  const again = replaced ? await tryCheckout(env, user, o) : started;
  if (!("missing" in again)) return again;
  console.error(`Checkout failed for customer ${again.missing}: Stripe has no such customer`);
  return { problem: "failed" };
}

type Wanted = { plan: PlanName; country: CountryCode; terms: string; origin: string; tripId?: string; inPage: boolean };

/** `missing` is the ID of their customer, if Stripe says it has no such customer. Then nothing has been made for it. */
async function tryCheckout(env: Env, user: User, o: Wanted): Promise<Started | { missing: string }> {
  const { currency, [o.plan]: shown } = COUNTRIES[o.country];
  let customer: string | undefined, made: Stripe.Checkout.Session | undefined;
  const stripe = stripeFor(env, RETRIES);
  try {
    const pricing = findPrice(stripe, o.plan, currency);
    pricing.catch(() => {}); // Only matters once it's read, and it isn't if something else stops them first.
    const { id, isNew } = await findCustomer(env, user, o.country, RETRIES);
    customer = id;
    const sync = () => syncCustomer(env, id, RETRIES);

    // Each answer takes a while, so all are asked for now. They're read in the order that decides what happens, and no page
    // is made before that. Earlier pages are closed once the price is known to be right, or if the first can't be told.
    // A customer that this very request has just saved had nothing until then, so only the price is waited for. If another
    // click finds the same customer from then on, it's like any two clicks at once, which the check after making a page is for.
    // On its own page, Stripe shows them itself.
    const cards = isNew || !o.inPage ? Promise.resolve([]) : cardsToPayWith(stripe, id);
    cards.catch(() => {}); // Only matters once a page is ready, like the price above.
    const [syncing, listing] = await askTogether(
      isNew ? Promise.resolve(null) : sync(), isNew ? Promise.resolve([]) : openSessions(stripe, id), pricing,
    );
    const before = await syncing.catch(async (error) => {
      console.error(`Customer ${id} couldn't be synced before checkout:`, errorForLog(error));
      // Earlier pages are closed here too. One that can't be may have just been paid, so then it's being checked, not a
      // failure.
      return (await expireAll(stripe, await listing)) ? "failed" as const : "checking" as const;
    });
    if (typeof before === "string") return { problem: before };
    if (subscribed(before)) return { problem: "subscribed" };
    const trial = before?.billing.trialUsedAt == null;
    if (o.terms !== offerTerms(o.country, trial)) return { problem: "changed" };

    const price = await pricing;
    if (price?.amount !== shown) {
      console.error(price
        ? `Checkout refused: ${price.id} is ${price.amount} ${currency} in Stripe, but the site shows ${shown}`
        : `Checkout refused: Stripe has no price ${LOOKUP_KEYS[o.plan]} in ${currency} that can be sold`);
      return { problem: "failed" };
    }

    // If Stripe can't say whether they've paid, that's still being checked, not a failure.
    const syncAfterDoubt = () => sync().catch((error) => {
      console.error(`Customer ${id} couldn't be synced to see whether another session was paid:`, errorForLog(error));
      return null;
    });
    if (!(await expireAll(stripe, await listing))) {
      return { problem: subscribed(await syncAfterDoubt()) ? "subscribed" : "checking" };
    }

    const mode = o.inPage ? "elements" : "hosted_page";
    // Stripe fills in the braces, so they must stay as they are.
    const welcome = `${o.origin}/premium/welcome?session_id={CHECKOUT_SESSION_ID}${o.tripId ? `&trip=${o.tripId}` : ""}`;
    const session = made = await stripe.checkout.sessions.create({
      mode: "subscription", customer: id, client_reference_id: user.id, currency,
      // Read below, to tell which plan a session is for.
      metadata: { plan: o.plan },
      line_items: [{ price: price.id, quantity: 1 }],
      // Asks only for a country with the card. That's enough for tax where Premium is sold.
      billing_address_collection: "auto", payment_method_collection: "always",
      // Otherwise Stripe keeps what they enter with this session only. Bills and watching tax thresholds need it.
      customer_update: { address: "auto", name: "auto" },
      ...waysToPay(o.inPage), adaptive_pricing: { enabled: false },
      // Asks whether to save the card, and only offers those whose owner said yes. In the pop-up, Llama shows both itself.
      saved_payment_method_options: { payment_method_save: "enabled", allow_redisplay_filters: ["always"] },
      subscription_data: {
        billing_mode: { type: "flexible" }, metadata: { user_id: user.id },
        ...(trial && { trial_period_days: TRIAL_DAYS }),
      },
      ui_mode: mode,
      ...(o.inPage ? { return_url: welcome } : {
        success_url: welcome,
        cancel_url: o.origin + premiumPath({ country: o.country, plan: o.plan, trip: o.tripId }),
      }),
    });

    const [listingAgain, syncingAgain] = await askTogether(newestSessions(stripe, id), sync());
    const newest = await listingAgain;
    // Another click may have made one too. Both keep the newest, so they agree.
    const [kept, ...others] = newest.filter((s) => s.status === "open");
    const expired = await expireAll(stripe, others);
    // The pages that are complete, but whose subscription isn't there yet, or hadn't started. The two questions were
    // answered separately, so another click's payment may have gone through in between. Old pages don't count, because
    // what became of their subscriptions is known.
    const unmatched = (synced: Synced | null) => newest.filter(({ mode, status, subscription }) =>
      mode === "subscription" && status === "complete" && !(subscription && synced?.settled.includes(idOf(subscription))));
    // Usually nothing else was open or has just been paid, and then nobody waits for another answer. Otherwise it's asked
    // again, now that the list has been read and the others are closed.
    const doubt = !expired || unmatched(await syncingAgain.catch(() => null)).length > 0;
    const after = await (doubt ? syncAfterDoubt() : others.length > 0 ? sync() : syncingAgain);
    if (subscribed(after)) {
      if (kept) await expireAll(stripe, [kept]);
      return { problem: "subscribed" };
    }
    const stillUnmatched = unmatched(after);
    if (stillUnmatched.length > 0) {
      // If they couldn't be looked up, that has been logged.
      if (after) {
        console.error(`Customer ${id} has completed ${stillUnmatched.map((s) => s.id).join(", ")}, but Stripe shows no subscription `
          + "that has started from it. They can't buy until it starts, or Stripe gives up on it");
      }
      if (kept) await expireAll(stripe, [kept]);
      return { problem: "checking" };
    }
    if (!expired) {
      // If the kept one is another click's, that click deals with it.
      if (kept.id === session.id) await expireAll(stripe, [kept]);
      return { problem: "checking" };
    }
    // The other click was for a different price, or for paying the other way. Its page is left open for it.
    if (kept && (kept.metadata?.plan !== o.plan || kept.currency !== currency || (kept.ui_mode ?? "hosted_page") !== mode)) {
      console.error(`Checkout ${session.id} for customer ${id} gave way to ${kept.id}, which is for another plan, currency or way to pay`);
      return { problem: "failed" };
    }
    if (!o.inPage && kept?.url) return { url: kept.url };
    if (o.inPage && kept) {
      // Stripe's list may leave the secret out. The answer to making this one had it.
      const known = kept.client_secret ? kept : kept.id === session.id ? session : null;
      const { client_secret: clientSecret } = known ?? await stripe.checkout.sessions.retrieve(kept.id);
      if (clientSecret) return { clientSecret, cards: await orNone(cards, id) };
    }
    console.error(`Checkout ${session.id} for customer ${id} has no page to send them to`);
    return { problem: "failed" };
  } catch (error) {
    if (customer && !made && isMissing(error)) return { missing: customer };
    console.error(`Checkout failed for ${customer ? `customer ${customer}` : "someone with no customer yet"}:`, errorForLog(error));
    // Whether they have paid couldn't be checked, so it mustn't stay open. If another click has given it to them, they have
    // to open the form again. This can fail too, if Stripe can't be reached. Then only another
    // click still in progress could give it out, after its own checks, and the next click closes it.
    if (made) await expireAll(stripe, [made]);
    return { problem: "failed" };
  }
}

/** Whether Stripe said that it has no such customer. */
const isMissing = (error: unknown): boolean => {
  const { code, param } = error as Partial<Stripe.errors.StripeError>;
  return code === "resource_missing" && param === "customer";
};

/** Whether Stripe has just listed a live subscription, or another sync has saved one since. Either could be the newer. */
const subscribed = (synced: Synced | null): boolean =>
  synced !== null && (synced.live || isLive(synced.billing.status));

const byNewest = (a: Stripe.Checkout.Session, b: Stripe.Checkout.Session) => b.created - a.created || (a.id < b.id ? 1 : -1);

/** The customer's pages at Stripe that could still be paid, or take a card, newest first. */
export async function openSessions(stripe: Stripe, customer: string): Promise<Stripe.Checkout.Session[]> {
  return (await stripe.checkout.sessions.list({ customer, status: "open", limit: 100 })).data.sort(byNewest);
}

/**
 * The customer's latest pages, whether open, paid or closed, newest first. One list, so that a page paid meanwhile can't be
 * missing from both of two. Stripe gives the newest 100, which is plenty for those made since the open ones were closed.
 */
const newestSessions = async (stripe: Stripe, customer: string): Promise<Stripe.Checkout.Session[]> =>
  (await stripe.checkout.sessions.list({ customer, limit: 100 })).data.sort(byNewest);

/** Makes sure none of these can be used. False if one was used first, or might still be. */
export async function expireAll(stripe: Stripe, sessions: Stripe.Checkout.Session[]): Promise<boolean> {
  const expired = await Promise.all(sessions.map(async ({ id }) => {
    try {
      await stripe.checkout.sessions.expire(id);
      return true;
    } catch (error) {
      // Another click may have expired it, or its time ran out.
      const status = await stripe.checkout.sessions.retrieve(id).then((s) => s.status, () => "unknown");
      if (status === "expired") return true;
      console.error(`Checkout ${id} couldn't be expired and its status is ${status}:`, errorForLog(error));
      return false;
    }
  }));
  return expired.every(Boolean);
}

/** Null if Stripe doesn't know it. */
export async function findSession(stripe: Stripe, id: string, expand?: string[]): Promise<Stripe.Checkout.Session | null> {
  try {
    return await stripe.checkout.sessions.retrieve(id, { expand });
  } catch (error) {
    const { statusCode, code } = error as Stripe.errors.StripeError;
    if (statusCode === 404 && code === "resource_missing") return null;
    throw error;
  }
}

/**
 * What a page at Stripe takes. In the pop-up, Link is a button of its own. Stripe's whole page would also offer to save a
 * card with Link, already ticked, so there it's left out. Cards include Apple Pay and Google Pay.
 */
export const waysToPay = (inPage: boolean) => (inPage ? { allowed_payment_method_types: ["card" as const, "link" as const] }
  : { allowed_payment_method_types: ["card" as const], wallet_options: { link: { display: "never" as const } } });

/** Whether a session was made for this person and their own customer. */
export const isTheirs = (session: Stripe.Checkout.Session, user: User, stored: Billing): boolean =>
  session.client_reference_id === user.id && session.customer !== null && idOf(session.customer) === stored.stripeCustomerId;

/** Whether another person here has paid on this page, such as when someone has since signed in with another address. */
async function isSomeoneElses(env: Env, user: User, { mode, status, customer, client_reference_id: whose }: Stripe.Checkout.Session): Promise<boolean> {
  if (mode !== "subscription" || status !== "complete" || !customer || !whose || whose === user.id) return false;
  return (await byCustomer(env, idOf(customer)))?.userId === whose;
}

export const SESSION_ID = /^cs_\w{1,250}$/;

/**
 * Saves the subscription of someone coming back from a payment page. `later` is given what can be done after they've been
 * answered.
 * - done: they paid, and it's saved.
 * - later: something failed, so we can't tell yet. The webhook will save it if they paid.
 * - open: the page wasn't paid.
 * - other: someone else here paid on it.
 * - unknown: it isn't a payment page that anyone here has used.
 */
export async function finishCheckout(
  env: Env, user: User, sessionId: string, later?: (work: Promise<void>) => void,
): Promise<"done" | "later" | "open" | "other" | "unknown"> {
  if (!SESSION_ID.test(sessionId)) return "unknown";
  try {
    const session = await findSession(stripeFor(env, RETRIES), sessionId);
    if (!session) return "unknown";
    const stored = await getBilling(env, user.id);
    if (!stored || !isTheirs(session, user, stored)) return (await isSomeoneElses(env, user, session)) ? "other" : "unknown";
    if (session.status !== "complete") return "open";

    const billing = await syncAndWelcome(env, stored.stripeCustomerId, later);
    const status = billing?.status ?? null;
    if (status !== null && status !== "incomplete") return "done";
    console.error(`Checkout ${sessionId} is complete, but customer ${stored.stripeCustomerId} has no subscription running yet`);
    return "later";
  } catch (error) {
    console.error(`Checkout ${sessionId} couldn't be finished:`, errorForLog(error));
    return "later";
  }
}
