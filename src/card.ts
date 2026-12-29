import type Stripe from "stripe";
import type { User } from "./auth";
import { type Billing, getBilling, idOf, isLive, isOwed, syncCustomer } from "./billing";
import { expireAll, findSession, isTheirs, openSessions, SESSION_ID, waysToPay } from "./checkout";
import type { Env } from "./config";
import { billsShown, isStripeLink, logFor, syncAfter } from "./membership";
import { cardFrom, cardsOf, describeCard, isSameCard, isSaved, keepToTheirChoice, SAVE, tagOf, WITH_CARD } from "./saved-cards";
import { askTogether, errorForLog, isUnclear, RETRIES, stripeFor } from "./stripe";
import { refusalOf } from "./switching";

/**
 * - changed: they owe something else than the page showed, so they must be asked again.
 * - failed: anything else.
 */
type Started = { url: string } | { clientSecret: string } | { problem: "changed" | "failed" };

/**
 * Makes a page that collects a card and charges nothing. Gives its secret, to open it in the pop-up, or its address at
 * Stripe. Nothing changes until they come back from it. `owed` is what the page said the card would pay, as billsShown
 * writes it. Those bills are kept with the session, because they're all that may be paid when it's finished. `later` is
 * given what can be done after they've been answered.
 */
export async function startCardChange(
  env: Env, user: User, o: { origin: string; inPage: boolean; owed: string; later: (work: Promise<void>) => void },
): Promise<Started> {
  // Stripe fills in the braces, so they must stay as they are.
  const done = `${o.origin}/account/card/done?session_id={CHECKOUT_SESSION_ID}`;
  let customer: string | undefined;
  try {
    const stored = await getBilling(env, user.id);
    if (!stored) return { problem: "failed" };
    customer = stored.stripeCustomerId;
    const stripe = stripeFor(env, RETRIES);
    // A page that couldn't tell what they owe said that nothing would be charged, so then no bill goes with it.
    const unread = o.owed === billsShown(null);
    const now = await whatTheyOwe(env, stripe, stored, !unread);
    if (!now) return { problem: "failed" };
    const { bills, currency } = now;
    if (!unread && o.owed !== billsShown(bills)) return { problem: "changed" };

    const session = await stripe.checkout.sessions.create({
      mode: "setup", customer, client_reference_id: user.id, currency: currency ?? undefined,
      ...(bills.length > 0 && { metadata: amountsOf(bills) }),
      // The same choices as when they subscribed.
      billing_address_collection: "auto", customer_update: { address: "auto", name: "auto" },
      ...waysToPay(o.inPage),
      ...(o.inPage ? { ui_mode: "elements", return_url: done }
        : { ui_mode: "hosted_page", success_url: done, cancel_url: `${o.origin}/account` }),
    });
    // This page works whether or not that does, so nobody waits for it.
    o.later(closeOlder(stripe, customer, session));
    const { url, client_secret: clientSecret } = session;
    if (o.inPage && clientSecret) return { clientSecret };
    if (!o.inPage && url) return { url };
    console.error(`Checkout ${session.id} for customer ${customer} has no page to send them to`);
  } catch (error) {
    logFor(customer, "The card form couldn't be opened", error);
  }
  return { problem: "failed" };
}

type OpenBill = { id: string; amount: number };
const amountsOf = (bills: OpenBill[]) => Object.fromEntries(bills.map((b) => [b.id, String(b.amount)]));

/**
 * Their live subscription as Stripe has it now, with its open bills unless those aren't to be read. Null without one,
 * because then there's nothing for a card to pay for.
 */
async function whatTheyOwe(
  env: Env, stripe: Stripe, stored: Billing, readBills = true,
): Promise<{ subscription: string; currency: string | null; bills: OpenBill[]; /** The ID of its own card, if it has one. */ cardId: string | null } | null> {
  const billsOf = async (id: string | null) => (readBills && id ? openBills(stripe, id) : []);
  const [syncing, listing] = await askTogether(syncCustomer(env, stored.stripeCustomerId, RETRIES), billsOf(stored.stripeSubscriptionId));
  const synced = await syncing, subscription = synced?.billing.stripeSubscriptionId;
  if (!subscription || !isLive(synced.billing.status)) return null;
  // Stripe may have just named another subscription than the one that was saved.
  const open = await (subscription === stored.stripeSubscriptionId ? listing : billsOf(subscription));
  return {
    subscription, currency: synced.billing.currency, bills: open.map((b) => ({ id: b.id, amount: b.amount_due })),
    cardId: synced.subscriptions.find((s) => s.id === subscription)?.cardId ?? null,
  };
}

/** What can be paid now for a subscription, newest first. */
async function openBills(stripe: Stripe, subscription: string): Promise<Stripe.Invoice[]> {
  return (await stripe.invoices.list({ subscription, status: "open", limit: 100 })).data.filter(isOwed);
}

/**
 * Stops a card from being entered on a page opened earlier, where it would be ignored if this one is finished first.
 * If that fails, this page still works, so it's only logged.
 */
async function closeOlder(stripe: Stripe, customer: string, { id, created }: Stripe.Checkout.Session): Promise<void> {
  try {
    // Of two made in the same second, both clicks must agree on which is older.
    await expireAll(stripe, (await openSessions(stripe, customer)).filter(
      (s) => s.mode === "setup" && (s.created < created || (s.created === created && s.id < id))));
  } catch (error) {
    logFor(customer, "Earlier card forms couldn't be closed", error);
  }
}

/** How long Stripe gets for each of the two questions below. Together, well under the 15 seconds that public/pay.js waits. */
const NOTE_PATIENCE = 4_000;

/**
 * Notes with the session whether they ticked the box to save the card they are about to enter on it. Stripe only takes this
 * answer itself when someone buys.
 * - noted: the card can be sent.
 * - closed: the page can't be used any more, so nor can the card.
 * - unsure: it may not have been noted, so the card mustn't be sent, nor another answer: this one could still arrive after
 *   it. So it's tried only once.
 */
export async function agreeToSave(env: Env, user: User, sessionId: string, save: boolean): Promise<"noted" | "closed" | "unsure"> {
  if (!SESSION_ID.test(sessionId)) return "unsure";
  try {
    const stripe = stripeFor(env, 0, NOTE_PATIENCE);
    const [finding, reading] = await askTogether(findSession(stripe, sessionId), getBilling(env, user.id));
    const session = await finding, stored = await reading;
    if (!session || !stored || !isTheirs(session, user, stored) || session.mode !== "setup") return "unsure";
    if (session.status !== "open") return "closed";
    // Stripe takes out anything that is set to nothing.
    await stripe.checkout.sessions.update(sessionId, { metadata: { [SAVE]: save ? "1" : "" } });
    return "noted";
  } catch (error) {
    console.error(`Whether to save the card of ${sessionId} couldn't be noted:`, errorForLog(error));
    return "unsure";
  }
}

/**
 * - done: the card is in use, and nothing was charged. Something may be owed that the page didn't show.
 * - paid: the card is in use, and all that is owed has been paid with it.
 * - partly: the card is in use and has paid something, but not all that is owed.
 * - declined: the card is in use, but couldn't be charged for what is owed.
 * - approve: the same, but their bank wants them to approve the payment, at this address at Stripe.
 * - replaced: they've changed to another card since, so nothing was done.
 * - open: there was nothing to do. No card was entered, or the membership has ended.
 * - unknown: it isn't a card page of theirs.
 * - later: something failed, so we can't tell how far it got.
 */
type CardChanged = "done" | "paid" | "partly" | "declined" | "replaced" | "open" | "unknown" | "later" | { approve: string };
type PutToUse = Exclude<CardChanged, "replaced" | "unknown">;

/** Puts the card that someone has just entered to use, and pays the bills they were shown with it. Safe to run again. */
export async function finishCardChange(env: Env, user: User, sessionId: string): Promise<CardChanged> {
  if (!SESSION_ID.test(sessionId)) return "unknown";
  try {
    const stripe = stripeFor(env, RETRIES);
    const session = await findSession(stripe, sessionId, WITH_CARD);
    const stored = await getBilling(env, user.id);
    if (!session || !stored || !isTheirs(session, user, stored) || session.mode !== "setup") return "unknown";
    if (session.status !== "complete") return "open";
    const customer = stored.stripeCustomerId;
    const [correcting, syncing] = await askTogether(keepToTheirChoice(stripe, session), syncCustomer(env, customer, RETRIES));
    // The webhook does this too, and is sent again until it works.
    await correcting.catch((error) => logFor(customer, `Whether to offer the card of ${sessionId} again couldn't be corrected`, error));
    const synced = await syncing;
    const subscription = synced?.billing.stripeSubscriptionId;
    if (!subscription || !isLive(synced.billing.status)) return "open";
    const card = cardFrom(session);
    if (!card) throw new Error("it's complete, but has no card");

    // Last, because they may be choosing a saved card in another tab right now.
    if (await hasChosenSince(stripe, customer, session)) return "replaced";
    // The answer about saving the card is beside the bills, and isn't one.
    const { [SAVE]: _, ...shown } = session.metadata ?? {};
    const result = await putToUse(stripe, { customer, subscription, card: card.id, shown });
    await syncAfter(env, customer);
    return result;
  } catch (error) {
    console.error(`Card change ${sessionId} couldn't be finished:`, errorForLog(error));
    return "later";
  }
}

/**
 * Where a customer in Stripe says which card pages are from before they last chose a saved card: when the newest of them was
 * made, then the IDs of any finished ones made in that same second, because another can still be made in it. In Stripe's
 * time, so that no two clocks are compared.
 */
const CHOSEN_AFTER = "card_chosen_after";

/** That, for the newest card pages, finished or not. The rest are older. None of them may be open any more. */
function chosenAfter(pages: Stripe.Checkout.Session[]): string {
  const newest = Math.max(...pages.map((s) => s.created));
  return [newest, ...pages.filter((s) => s.status === "complete" && s.created === newest).map((s) => s.id)].join(" ");
}

function isFromBefore({ id, created }: Stripe.Checkout.Session, chosen: string | undefined): boolean {
  const [newest, ...ids] = (chosen ?? "").split(" ");
  return created < Number(newest) || ids.includes(id);
}

/**
 * Whether they have entered a card on a later page, or chosen a saved one since. Then this page is from an old link, and its
 * card mustn't come back.
 */
async function hasChosenSince(stripe: Stripe, customer: string, session: Stripe.Checkout.Session): Promise<boolean> {
  const [{ data }, owner] = await Promise.all([
    stripe.checkout.sessions.list({ customer, status: "complete", limit: 100 }), stripe.customers.retrieve(customer),
  ]);
  return data.some((other) => other.created > session.created) || (!owner.deleted && isFromBefore(session, owner.metadata[CHOSEN_AFTER]));
}

const CARD_ID = /^pm_\w{1,250}$/;

/**
 * Puts a saved card to use, and pays the bills that its button said it would. `owed` is those, as billsShown writes them.
 * The rest of the results are the same as for a new card:
 * - changed: they owe something else than the page showed, so they must be asked again.
 * - unusable: it isn't a card that they've saved, or it has expired.
 * - failed: nothing was changed.
 */
export async function useCard(
  env: Env, user: User, o: { card: string; owed: string },
): Promise<PutToUse | "changed" | "unusable" | "failed"> {
  if (!CARD_ID.test(o.card)) return "unusable";
  const stripe = stripeFor(env, RETRIES);
  let customer: string | undefined, subscription: string, bills: OpenBill[];
  try {
    const stored = await getBilling(env, user.id);
    if (!stored) return "unusable";
    customer = stored.stripeCustomerId;
    const [asking, reading, listing] = await askTogether(
      whatTheyOwe(env, stripe, stored), cardsOf(stripe, customer), stripe.checkout.sessions.list({ customer, limit: 100 }),
    );
    const now = await asking;
    if (!now) return "open";
    ({ subscription, bills } = now);
    const card = (await reading).find(({ id }) => id === o.card);
    if (!card || !isSaved(card) || describeCard(card)?.expired !== false) return "unusable";
    if (o.owed !== billsShown(bills)) {
      // An earlier press of the same button has done it all.
      return bills.length === 0 && now.cardId === card.id ? "done" : "changed";
    }

    // Both first, because afterwards it could be too late to stop an old link from undoing this. A page that can still be
    // used mustn't be left behind, because its card would be ignored. One that was used just now is the later choice.
    const pages = (await listing).data.filter((s) => s.mode === "setup");
    if (!(await expireAll(stripe, pages.filter((s) => s.status === "open")))) return "failed";
    if (pages.length > 0) await stripe.customers.update(customer, { metadata: { [CHOSEN_AFTER]: chosenAfter(pages) } });
  } catch (error) {
    logFor(customer, "The card wasn't changed, because what it depends on couldn't be read or saved", error);
    return "failed";
  }
  try {
    const result = await putToUse(stripe, { customer, subscription, card: o.card, shown: amountsOf(bills) });
    await syncAfter(env, customer);
    return result;
  } catch (error) {
    logFor(customer, `Card ${o.card} couldn't be put to use`, error);
    return "later";
  }
}

/**
 * - removed: it's no longer theirs, and this is what it was called, as tagOf writes it.
 * - nothing: it isn't a card that they've saved.
 * - in-use: a subscription is paid with it.
 * - failed: nothing has changed.
 * - unknown: something failed, and it can't be told what that did.
 */
type CardRemoved = { removed: string } | "nothing" | "in-use" | "failed" | "unknown";

/** Removes a saved card, however often it was entered. Stripe would also remove one that a subscription is paid with. */
export async function removeCard(env: Env, user: User, id: string): Promise<CardRemoved> {
  if (!CARD_ID.test(id)) return "nothing";
  const stripe = stripeFor(env, RETRIES);
  let customer: string | undefined, card: Stripe.PaymentMethod | undefined, copies: Stripe.PaymentMethod[];
  try {
    customer = (await getBilling(env, user.id))?.stripeCustomerId;
    if (!customer) return "nothing";
    const cards = await cardsOf(stripe, customer);
    card = cards.find((c) => c.id === id);
    if (!card) return await wasRemoved(stripe, id);
    copies = cards.filter((c) => isSameCard(c, card!));
    // Last, because they may be putting it to use in another tab right now.
    const used = await cardsInUse(stripe, customer);
    if (copies.some((c) => used.includes(c.id))) return "in-use";
    if (!isSaved(card)) return "nothing";
  } catch (error) {
    logFor(customer, `Card ${id} wasn't removed, because what it depends on couldn't be read`, error);
    return "failed";
  }
  const results = await Promise.all(copies.map((c) => detach(stripe, customer!, c.id)));
  if (results.every((result) => result === "gone")) return { removed: tagFor(card) };
  return results.every((result) => result === "refused") ? "failed" : "unknown";
}

/** The IDs of the cards that live subscriptions are paid with: each its own, or else the customer's. */
async function cardsInUse(stripe: Stripe, customer: string): Promise<string[]> {
  const [{ data }, owner] = await Promise.all([
    stripe.subscriptions.list({ customer, status: "all", limit: 100 }), stripe.customers.retrieve(customer),
  ]);
  const usual = owner.deleted ? null : owner.invoice_settings.default_payment_method;
  return data.filter((s) => isLive(s.status)).flatMap((s) => {
    const card = s.default_payment_method ?? usual;
    return card ? idOf(card) : [];
  });
}

const tagFor = (card: Stripe.PaymentMethod): string => tagOf(describeCard(card)!);

/** For a card that isn't theirs: whether that's because it has been removed, such as by an earlier press. */
async function wasRemoved(stripe: Stripe, id: string): Promise<CardRemoved> {
  try {
    const card = await stripe.paymentMethods.retrieve(id);
    return card.card && !card.customer ? { removed: tagFor(card) } : "nothing";
  } catch (error) {
    if ((error as Partial<Stripe.errors.StripeError>).statusCode === 404) return "nothing";
    throw error;
  }
}

async function detach(stripe: Stripe, customer: string, id: string): Promise<"gone" | "refused" | "unclear"> {
  try {
    await stripe.paymentMethods.detach(id);
    return "gone";
  } catch (error) {
    // Another click may have done it first, or only Stripe's answer was lost.
    logFor(customer, `Card ${id} couldn't be removed`, error);
    const now = await stripe.paymentMethods.retrieve(id).catch(() => null);
    if (now && !now.customer) return "gone";
    return now && !isUnclear(error) ? "refused" : "unclear";
  }
}

async function putToUse(
  stripe: Stripe,
  { customer, subscription, card, shown }: {
    customer: string; subscription: string; card: string; /** The amounts of the bills they were shown, by ID. */ shown: Stripe.Metadata;
  },
): Promise<PutToUse> {
  try {
    await stripe.subscriptions.update(subscription, { default_payment_method: card });
  } catch (error) {
    // Only Stripe's answer may have been lost.
    logFor(customer, `The card of subscription ${subscription} couldn't be changed`, error);
    const { status, default_payment_method: now } = await stripe.subscriptions.retrieve(subscription);
    if (!isLive(status)) return "open";
    if (!now || idOf(now) !== card) return "later";
  }
  try {
    await stripe.customers.update(customer, { invoice_settings: { default_payment_method: card } });
  } catch (error) {
    // The subscription's own card is the one that gets charged, so this doesn't undo the change.
    logFor(customer, "The customer's own card couldn't be changed", error);
  }
  if (Object.keys(shown).length === 0) return "done";

  const [{ status }, bills] = await Promise.all([
    // Asked again, because they may have cancelled in another tab, and then nothing may be charged.
    stripe.subscriptions.retrieve(subscription), openBills(stripe, subscription),
  ]);
  if (!isLive(status)) return "open";
  // Nothing that they weren't shown, and nothing that now costs more. Written so that no amount at all also fails.
  const agreed = bills.filter((bill) => bill.amount_due <= Number(shown[bill.id] ?? NaN));
  let paid = false, stopped: PutToUse | null = null;
  // Newest first, because that's the one that puts the subscription right.
  for (const bill of agreed) {
    const result = await payBill(stripe, customer, bill, card);
    if (result === "paid") paid = true;
    else if (result !== "gone") {
      stopped = result;
      break;
    }
  }
  if (paid) return stopped || agreed.length < bills.length ? "partly" : "paid";
  return stopped ?? "done";
}

/** Pays a bill. "gone" means that it no longer needs paying. */
async function payBill(
  stripe: Stripe, customer: string, bill: Stripe.Invoice, card: string,
): Promise<"paid" | "gone" | "declined" | "later" | { approve: string }> {
  let refusal: ReturnType<typeof refusalOf> = null;
  try {
    // No idempotency key of our own: Stripe would repeat an earlier decline for it. A bill can only be paid once anyway.
    if ((await stripe.invoices.pay(bill.id, { payment_method: card })).status === "paid") return "paid";
  } catch (error) {
    logFor(customer, `Invoice ${bill.id} couldn't be paid with the new card`, error);
    refusal = refusalOf(error);
  }

  // Another tab may have paid it first, or only Stripe's answer was lost.
  const now = await stripe.invoices.retrieve(bill.id).catch((error) => {
    logFor(customer, `Invoice ${bill.id} couldn't be read again`, error);
    return null;
  });
  if (now?.status === "paid") return "paid";
  if (now && !isOwed(now)) return "gone";
  if (refusal === "approve") {
    const url = (now ?? bill).hosted_invoice_url;
    if (isStripeLink(url)) return { approve: url };
    console.error(`Invoice ${bill.id} has no page at Stripe to approve it on`);
  }
  return refusal === "approve" || refusal === "declined" ? "declined" : "later";
}
