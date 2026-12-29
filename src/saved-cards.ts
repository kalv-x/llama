import type Stripe from "stripe";

// The cards that someone has saved. Stripe keeps them, and also whether their owner agreed to be offered each one again:
// that is the card's allow_redisplay, "always" if they did. Llama has no record of its own.

/**
 * What a subscription is paid with. `brand` is Stripe's word for it and `name` is what people call it, or "Card" if Llama
 * doesn't know it. `expires` is like "12/30". Link has no digits or date.
 */
export type Card = { brand: string; name: string; last4: string | null; expires: string | null };
export type SavedCard = Card & { id: string; expired: boolean };

/** All of someone's cards at Stripe, saved or not, newest first. */
export const cardsOf = async (stripe: Stripe, customer: string): Promise<Stripe.PaymentMethod[]> =>
  (await stripe.paymentMethods.list({ customer, type: "card", limit: 100 })).data.filter(({ type }) => type === "card");

export const isSaved = ({ allow_redisplay: again }: Stripe.PaymentMethod): boolean => again === "always";

/** Whether both are the same card, though it was entered twice. */
export const isSameCard = (a: Stripe.PaymentMethod, b: Stripe.PaymentMethod): boolean =>
  a.id === b.id || Boolean(a.card?.fingerprint && a.card.fingerprint === b.card?.fingerprint);

/** The saved ones of these, each once. One that is in use is left out, however often it was entered. So is Link, which has no digits. */
export function savedAmong(cards: Stripe.PaymentMethod[], inUse: Stripe.PaymentMethod | null = null): SavedCard[] {
  return cards.filter(isSaved)
    .filter((card, i, saved) => !(inUse && isSameCard(card, inUse)) && saved.findIndex((other) => isSameCard(card, other)) === i)
    .flatMap((card) => describeCard(card) ?? []).filter(({ last4 }) => last4 !== null);
}

/** The cards that someone agreed to be offered again, newest first. Throws if Stripe can't say. */
export const savedCards = async (stripe: Stripe, customer: string): Promise<SavedCard[]> => savedAmong(await cardsOf(stripe, customer));

const BRANDS: Record<string, string> = {
  amex: "American Express", cartes_bancaires: "Cartes Bancaires", diners: "Diners Club", discover: "Discover",
  eftpos_au: "eftpos", jcb: "JCB", mastercard: "Mastercard", unionpay: "UnionPay", visa: "Visa",
};
const nameOf = (brand: string): string => (Object.hasOwn(BRANDS, brand) ? BRANDS[brand] : "Card");

/** Null if it's neither a card nor Link. */
export function describeCard({ id, type, card }: Stripe.PaymentMethod): SavedCard | null {
  if (type === "link" || card?.brand === "link") return { id, brand: "link", name: "Link", last4: null, expires: null, expired: false };
  if (!card) return null;
  const { brand, last4, exp_month: month, exp_year: year } = card;
  return {
    id, brand, name: nameOf(brand), last4, expires: `${String(month).padStart(2, "0")}/${String(year).slice(-2)}`,
    // It works until that month is over. Stripe counts months from 1, so this is the first day of the next.
    expired: Date.UTC(year, month, 1) <= Date.now(),
  };
}

/** What people call it, such as "Visa ending in 4242". */
export const titleOf = ({ name, last4 }: Pick<Card, "name" | "last4">): string => (last4 === null ? name : `${name} ending in ${last4}`);

/** What the address of the Account page says about a card, which is no more than the page itself shows. */
export const tagOf = ({ brand, last4 }: Pick<Card, "brand" | "last4">): string => `${brand}-${last4}`;

/** What a card in the address is called. Null if it isn't one that tagOf wrote. */
export function titleFromTag(tag: string | undefined): string | null {
  const [, brand, last4] = tag?.match(/^([a-z_]{1,30})-(\d{4})$/) ?? [];
  return brand ? titleOf({ name: nameOf(brand), last4 }) : null;
}

/** Where a session that collects a card says that its owner ticked the box to save it. The rest of its metadata is bills. */
export const SAVE = "save";
/** What a session must be asked for with, so that its card can be read. */
export const WITH_CARD = ["setup_intent.payment_method"];

export function cardFrom({ setup_intent: intent }: Stripe.Checkout.Session): Stripe.PaymentMethod | null {
  const method = intent && typeof intent !== "string" ? intent.payment_method : null;
  return method && typeof method !== "string" ? method : null;
}

/**
 * Stripe marks every card from a page that only collects one as a card to offer again, whether or not anyone agreed. This
 * puts it right, unless they ticked the box. The box says nothing about wallets, which are cards to Stripe. Safe to run
 * again. Throws if Stripe can't do it.
 */
export async function keepToTheirChoice(stripe: Stripe, session: Stripe.Checkout.Session): Promise<void> {
  const method = cardFrom(session);
  // One that has been removed since can't be changed, and is never offered.
  if (!method?.card || !method.customer) return;
  const agreed = session.metadata?.[SAVE] === "1" && !method.card.wallet;
  if (agreed !== isSaved(method)) await stripe.paymentMethods.update(method.id, { allow_redisplay: agreed ? "always" : "limited" });
}
