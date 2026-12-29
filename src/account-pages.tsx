import type { Child } from "hono/jsx";
import type { User } from "./auth";
import { type Billing, givesPremium } from "./billing";
import { COUNTRIES, type PlanName } from "./config";
import { aMonth, priceOf } from "./countries";
import { localDate } from "./dates";
import { Layout, Problem, type Site } from "./pages";
import { type PremiumState, premiumState } from "./premium";

export const AccountPage = ({ site, user, billing, problem }: {
  site: Site; user: User; billing: Billing | null; problem?: string;
}) => {
  const state = premiumState(billing);
  return (
    <Layout site={site} title="Account | Llama">
      <h1>Account</h1>
      {problem === "portal" && <Problem>We couldn't open the billing page. Try again in a minute.</Problem>}
      <p>You're signed in as {user.email}.</p>
      <section class="membership">
        <h2>Membership</h2>
        {state.kind === "offer" ? <NoSubscription billing={billing} /> : <Subscription billing={billing!} kind={state.kind} />}
      </section>
    </Layout>
  );
};

/** For someone who never had Premium, or no longer does. */
const NoSubscription = ({ billing }: { billing: Billing | null }) => {
  // A date still to come is when it was set to end before something else ended it, so when it did isn't known.
  const ended = billing?.cancelAt && billing.cancelAt <= Date.now()
    ? ` ${localDate(billing.cancelAt, COUNTRIES[billing.country].timeZone)}` : "";
  return (
    <>
      <p class="lead">{billing?.status === "canceled" ? `Premium ended${ended}.` : "You're on the free plan."}</p>
      <p><a class="button" href="/premium">Get Premium</a></p>
    </>
  );
};

/** What comes after a date, to go after "then": the price if it's known, else the plan. */
const startsNext = (plan: PlanName | null, amount: number | null, currency: string | null): string | null =>
  priceOf(plan, amount, currency) ?? (plan && `the ${plan} plan starts`);

/** What a subscriber has and what happens next, all as Stripe reported it, or as much of it as is known. */
const Subscription = ({ billing, kind }: { billing: Billing; kind: Exclude<PremiumState["kind"], "offer"> }) => {
  const { status, plan, amount, currency, currentPeriodEnd, cancelAt, nextPlan, nextAmount, nextChangeAt } = billing;
  const day = (ms: number) => localDate(ms, COUNTRIES[billing.country].timeZone);
  const price = priceOf(plan, amount, currency);
  const then = startsNext(plan, amount, currency);
  const trial = `${currentPeriodEnd === null ? "You're on a free trial" : `Your trial ends ${day(currentPeriodEnd)}`}${then ? `, then ${then}` : ""}.`;

  const about: Record<typeof kind, () => Child> = {
    trial: () => <p class="lead">{trial}</p>,
    active: () => (
      <>
        <p class="lead">
          {plan ? `You're on the ${plan} plan${price ? `, ${price}` : ""}.` : "You have Premium."}
          {currentPeriodEnd !== null && ` It renews on ${day(currentPeriodEnd)}.`}
        </p>
        {plan === "yearly" && price && <p>That works out at about {aMonth(amount!, currency!)} a month.</p>}
      </>
    ),
    ending: () => (
      <>
        <p class="lead">Premium ends {day(cancelAt!)}.</p>
        <p>You'll have everything in Premium until then.</p>
      </>
    ),
    switching: () => (
      <>
        <p class="lead">
          {plan ? (plan === "yearly" ? "Yearly" : "Monthly") : "Your current plan runs"}
          {nextChangeAt === null ? " for now" : ` until ${day(nextChangeAt)}`}
          , then {startsNext(nextPlan, nextAmount, currency) ?? "a new plan starts"}.
        </p>
        {status === "trialing" && currentPeriodEnd !== null && (
          // If the switch comes later than the trial's end, the plan they're on is charged first.
          <p>{nextChangeAt === null || nextChangeAt > currentPeriodEnd ? trial : `Your free trial runs until ${day(currentPeriodEnd)}.`}</p>
        )}
      </>
    ),
    failed: () => (
      <Problem>
        We couldn't take your payment. Update your card or approve the payment to {givesPremium(status) ? "keep Premium" : "get Premium back"}.
      </Problem>
    ),
  };
  return (
    <>
      {about[kind]()}
      <form class="actions" method="post" action="/premium/manage">
        <button class="button">Manage billing</button>
        {/* Stripe hides its own cancel button while a failed payment can still be paid. */}
        {kind === "failed" && <button class="button quiet" name="cancel" value="1">Cancel Premium</button>}
      </form>
      {kind === "failed" && <p>Cancelling here ends your subscription straight away.</p>}
      {(kind === "trial" || kind === "active") && <p>You can switch plan, update your card, see invoices or cancel there.</p>}
    </>
  );
};
