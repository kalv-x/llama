import { COUNTRIES, type CountryCode, type PlanName } from "./config";

export const isCountry = (v: string | undefined): v is CountryCode => v !== undefined && Object.hasOwn(COUNTRIES, v);

export const isPlan = (v: string | undefined): v is PlanName => v === "monthly" || v === "yearly";

/** The country whose prices are in this currency, if Premium is sold in it. */
export const countryOf = (currency: string | null) => Object.values(COUNTRIES).find((c) => c.currency === currency);

/** An amount in cents as people write it, such as A$59 or S$12.50. */
export function money(amount: number, currency: string): string {
  const symbol = countryOf(currency)?.symbol ?? `${currency.toUpperCase()} `;
  return symbol + (amount / 100).toFixed(2).replace(/\.00$/, "");
}

export const PLAN_NAMES: Record<PlanName, string> = { yearly: "Yearly", monthly: "Monthly" };

/** How often each plan is charged. */
export const PERIOD: Record<PlanName, string> = { monthly: "month", yearly: "year" };

/** A price such as "A$59 a year". Null unless all of it is known, so that a wrong one is never shown. */
export const priceOf = (plan: PlanName | null, amount: number | null, currency: string | null): string | null =>
  (plan && amount !== null && currency ? `${money(amount, currency)} a ${PERIOD[plan]}` : null);

/** What the yearly plan comes to for each month, such as A$4.92. Rounded up, so it never sounds cheaper than it is. */
export const yearlyByMonth = (c: CountryCode) => money(Math.ceil(COUNTRIES[c].yearly / 12), COUNTRIES[c].currency);

/** The percentage saved by paying yearly instead of twelve months. */
export const saving = (c: CountryCode) => Math.round((1 - COUNTRIES[c].yearly / (COUNTRIES[c].monthly * 12)) * 100);

/** What someone paying this much each month would save in a year on the yearly plan. Null if that's nothing, or not known. */
export function yearlySaving(monthly: number | null, currency: string | null): number | null {
  const country = countryOf(currency);
  const saved = country && monthly !== null ? monthly * 12 - country.yearly : 0;
  return saved > 0 ? saved : null;
}

/** The country to show prices for: their choice, else their location. Null means Premium isn't sold there. */
export function visitorCountry(chosen: string | undefined, header: string | undefined): CountryCode | null {
  if (isCountry(chosen)) return chosen;
  if (isCountry(header)) return header;
  // Cloudflare sends XX when it can't tell and T1 for Tor.
  return !header || header === "XX" || header === "T1" ? "AU" : null;
}
