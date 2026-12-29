import type { User } from "./auth";
import { type Billing, getBilling, givesPremium, isEnding, isLive } from "./billing";
import { type CountryCode, type Env, FREE_PLANS_PER_MONTH, type PlanName, PLANS_PER_USER_PER_DAY } from "./config";

/** Whether this person has Premium, going by what Stripe last said about their subscription. */
export async function hasPremium(env: Env, user: User): Promise<boolean> {
  return givesPremium((await getBilling(env, user.id))?.status ?? null);
}

export type PremiumState =
  | { kind: "offer"; trial: boolean }
  | { kind: "trial" | "active" | "ending" | "switching" | "failed" };

/** Where someone stands with Premium, which decides what the Premium and Account pages show. */
export function premiumState(billing: Billing | null): PremiumState {
  // Asked first, because a subscription that has ended can still have dates.
  if (!billing || !isLive(billing.status)) return { kind: "offer", trial: billing?.trialUsedAt == null };
  if (billing.status !== "active" && billing.status !== "trialing") return { kind: "failed" };
  if (isEnding(billing)) return { kind: "ending" };
  if (billing.nextPlan !== null || billing.nextChangeAt !== null) return { kind: "switching" };
  return { kind: billing.status === "trialing" ? "trial" : "active" };
}

/** The Premium features a free user can run into, and what each one does. The names are the ones used everywhere, all plural. */
export const PREMIUM_FEATURES = {
  maps: { name: "Directions in Google Maps", pitch: "Send each day's stops to Google Maps, ready for directions." },
  route: { name: "Optimised routes", pitch: "Put each day's stops in the order that means the least travelling." },
  offline: { name: "Offline trips", pitch: "Keep your whole trip on your phone for when there's no signal." },
  // Has no button of its own on a trip, so no name.
  plans: { pitch: `Premium includes ${PLANS_PER_USER_PER_DAY} AI plans a day, instead of ${FREE_PLANS_PER_MONTH} a month.` },
} as const;
export type Feature = keyof typeof PREMIUM_FEATURES;
export const isFeature = (value: string | undefined): value is Feature => !!value && Object.hasOwn(PREMIUM_FEATURES, value);

/** The Premium page's address, with whatever someone has chosen so far, so that nothing is lost on the way back. */
export function premiumPath(choices: {
  country?: CountryCode; plan?: PlanName; feature?: Feature; trip?: string; problem?: "checkout" | "changed" | "checking";
  /** Set when they pressed the button to pay but had to sign in first. */
  pay?: "1";
}): string {
  const query = new URLSearchParams(Object.entries(choices).filter(([, value]) => value)).toString();
  return query ? `/premium?${query}` : "/premium";
}
