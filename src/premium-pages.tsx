import type { Billing } from "./billing";
import { COUNTRIES } from "./config";
import { money } from "./countries";
import { localDate } from "./dates";
import { Layout, type Site } from "./pages";

/** The plan and price, or as much of them as is known. */
function terms({ plan, amount, currency }: Billing): string | null {
  if (!plan) return null;
  const price = amount !== null && currency ? `, at ${money(amount, currency)} a ${plan === "monthly" ? "month" : "year"}` : "";
  return `You have the ${plan} plan${price}.`;
}

/** What has been or will be charged. Null if they have since cancelled or a payment has failed. */
function firstCharge({ status, cancelAt, currentPeriodEnd, country }: Billing): string | null {
  if (cancelAt !== null) return null;
  if (status === "active") return "Your first payment has been made.";
  if (status !== "trialing" || currentPeriodEnd === null) return null;
  return `Your free trial is on. You'll first be charged on ${localDate(currentPeriodEnd, COUNTRIES[country].timeZone)}.`;
}

export const WelcomePage = ({ site, billing }: { site: Site; billing: Billing }) => {
  const plan = terms(billing), charge = firstCharge(billing);
  return (
    <Layout site={site} title="Premium is on | Llama">
      <h1>Premium is on</h1>
      {plan && <p class="lead">{plan}</p>}
      {charge && <p>{charge}</p>}
      <p><a class="button" href="/trips">My trips</a></p>
    </Layout>
  );
};
