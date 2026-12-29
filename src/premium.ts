import type { User } from "./auth";
import type { Env } from "./config";

/** Whether this person has Premium. Nobody can buy it yet, so the answer is always no. */
export async function hasPremium(_env: Env, _user: User): Promise<boolean> {
  return false;
}

/** The Premium features a free user can run into, and what each one does. */
export const PREMIUM_FEATURES = {
  maps: { name: "Open in Google Maps", pitch: "Send each day's stops to Google Maps, ready for directions." },
  route: { name: "Optimise route", pitch: "Put each day's stops in the order that means the least travelling." },
  offline: { name: "Save offline", pitch: "Keep your whole trip on your phone for when there's no signal." },
  plans: { name: "More AI plans", pitch: "Get a new AI plan whenever you need one, not just a few a month." },
} as const;
export type Feature = keyof typeof PREMIUM_FEATURES;
export const isFeature = (value: string | undefined): value is Feature => !!value && Object.hasOwn(PREMIUM_FEATURES, value);
