import type { Child } from "hono/jsx";
import { Band } from "./art";
import { type Billing, givesPremium, isLive } from "./billing";
import { offerTerms } from "./checkout";
import { COUNTRIES, type CountryCode, DAY, type PlanName, TRIAL_DAYS } from "./config";
import { aMonth, money, perMonth, saving } from "./countries";
import { localDate } from "./dates";
import { FeaturePitch, Layout, Problem, type Site } from "./pages";
import { type Feature, premiumPath } from "./premium";
import type { Trip } from "./trips";

const PERIOD: Record<PlanName, string> = { monthly: "month", yearly: "year" };

/** A price such as "A$59 a year". Null unless all of it is known, so that a wrong one is never shown. */
const priceOf = (plan: PlanName | null, amount: number | null, currency: string | null): string | null =>
  (plan && amount !== null && currency ? `${money(amount, currency)} a ${PERIOD[plan]}` : null);

/** What comes after a date, to go after "then": the price if it's known, else the plan. */
const startsNext = (plan: PlanName | null, amount: number | null, currency: string | null): string | null =>
  priceOf(plan, amount, currency) ?? (plan && `the ${plan} plan starts`);

export type PremiumState =
  | { kind: "offer"; trial: boolean }
  | { kind: "trial" | "active" | "ending" | "switching" | "failed" };

/** Which version of the Premium page someone sees. */
export function premiumState(billing: Billing | null): PremiumState {
  // Asked first, because a subscription that has ended can still have dates.
  if (!billing || !isLive(billing.status)) return { kind: "offer", trial: billing?.trialUsedAt == null };
  if (billing.status !== "active" && billing.status !== "trialing") return { kind: "failed" };
  if (billing.cancelAt !== null) return { kind: "ending" };
  if (billing.nextPlan !== null || billing.nextChangeAt !== null) return { kind: "switching" };
  return { kind: billing.status === "trialing" ? "trial" : "active" };
}

/** What someone has chosen, apart from the country. */
type Choices = { plan?: PlanName; feature?: Feature; trip?: string };

const Hidden = ({ fields }: { fields: Record<string, string | undefined> }) => (
  <>{Object.entries(fields).map(([name, value]) => value && <input type="hidden" name={name} value={value} />)}</>
);

export const PremiumPage = ({ site, billing, trip, problem, country, choices }: {
  site: Site; billing: Billing | null; trip?: Trip; problem?: string;
  /** Null where Premium isn't sold. */
  country: CountryCode | null; choices: Choices;
}) => {
  const state = premiumState(billing);
  return (
    <Layout site={site} title="Premium | Llama">
      <h1>Llama Premium</h1>
      {problem === "portal" && <Problem>We couldn't open the billing page. Try again in a minute.</Problem>}
      {choices.feature && <FeaturePitch feature={choices.feature} />}
      {state.kind !== "offer" ? <Subscription billing={billing!} kind={state.kind} tripId={trip?.id} /> : (
        <>
          {/* Only with the offer: someone who has Premium now has nothing to try again. */}
          {problem === "checkout" && <Problem>We couldn't open the payment page. Try again in a minute.</Problem>}
          {problem === "changed" && <Problem>The price or free trial has changed since you opened this page. Check it below, then try again.</Problem>}
          {problem === "checking" && <Problem>We're still checking an earlier payment. Wait a minute, then try again.</Problem>}
          <p>Optimised routes, Google Maps export, offline trips and unlimited AI plans.</p>
          {country
            ? <Offer signedIn={site.user !== null} trial={state.trial} country={country} choices={choices} />
            : <NotSoldHere choices={choices} />}
        </>
      )}
      <p class="actions">
        {trip && <a href={`/trips/${trip.id}`}>Back to {trip.place}</a>}
        <a href="/pricing">Compare Free and Premium</a>
      </p>
      <Band id="premium-band" />
    </Layout>
  );
};

const NotSoldHere = ({ choices }: { choices: Choices }) => {
  const names = new Intl.ListFormat("en-AU").format(Object.values(COUNTRIES).map((c) => c.name));
  return (
    <>
      <p>Premium is available in {names} for now. If you live in one of them, choose it to see the price.</p>
      <ul class="actions">
        {(Object.keys(COUNTRIES) as CountryCode[]).map((code) => (
          <li><a href={premiumPath({ country: code, ...choices })}>{COUNTRIES[code].name}</a></li>
        ))}
      </ul>
    </>
  );
};

/** Both plans at the prices new subscribers pay, with a way to start. */
const Offer = ({ signedIn, trial, country, choices }: {
  signedIn: boolean; trial: boolean; country: CountryCode; choices: Choices;
}) => {
  const { currency, timeZone, ...prices } = COUNTRIES[country];
  const trialEnds = localDate(Date.now() + TRIAL_DAYS * DAY, timeZone);
  /** A plan, its price, and when it would be charged. */
  const details = (plan: PlanName) => {
    const price = priceOf(plan, prices[plan], currency);
    return (
      <span>
        <strong>{plan === "yearly" ? "Yearly" : "Monthly"}</strong>
        {" "}{price}{plan === "yearly" && <>, about {perMonth(country)} a month <span class="tag">Save {saving(country)}%</span></>}
        {" "}<span class="terms">
          {trial ? `Free until ${trialEnds}, then ${price}` : `${money(prices[plan], currency)} today, then every ${PERIOD[plan]}`}
        </span>
      </span>
    );
  };
  const plans: PlanName[] = ["yearly", "monthly"], selected = choices.plan ?? "yearly";
  return (
    <>
      <form class="actions" method="get" action="/premium">
        <Hidden fields={choices} />
        <label>Paying from <select name="country">
          {Object.entries(COUNTRIES).map(([code, { name }]) => <option value={code} selected={code === country}>{name}</option>)}
        </select></label>
        <button class="button quiet">Change</button>
      </form>
      {signedIn ? (
        <form class="stack edit" method="post" action="/premium/checkout">
          <Hidden fields={{ country, trip: choices.trip, terms: offerTerms(country, trial) }} />
          <fieldset>
            <legend>Choose a plan</legend>
            {plans.map((plan) => (
              <label class="option"><input type="radio" name="plan" value={plan} checked={plan === selected} />{details(plan)}</label>
            ))}
          </fieldset>
          <button class="button">{trial ? `Start ${TRIAL_DAYS}-day free trial` : "Subscribe"}</button>
          <p>Cancel any time.</p>
        </form>
      ) : (
        <>
          <ul class="stack edit">{plans.map((plan) => <li class="option">{details(plan)}</li>)}</ul>
          <p><a class="button" href={`/login?next=${encodeURIComponent(premiumPath({ country, ...choices }))}`}>Sign in to start</a></p>
          {/* Whether they have had one isn't known until they sign in. */}
          <p>The free trial is for your first time on Premium. Cancel any time.</p>
        </>
      )}
    </>
  );
};

/** What a subscriber has and what happens next, all as Stripe reported it, or as much of it as is known. */
const Subscription = ({ billing, kind, tripId }: {
  billing: Billing; kind: Exclude<PremiumState["kind"], "offer">; tripId?: string;
}) => {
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
        <Hidden fields={{ trip: tripId }} />
        <button class="button">Manage billing</button>
        {/* Stripe hides its own cancel button while a failed payment can still be paid. */}
        {kind === "failed" && <button class="button quiet" name="cancel" value="1">Cancel Premium</button>}
      </form>
      {kind === "failed" && <p>Cancelling here ends your subscription straight away.</p>}
      {(kind === "trial" || kind === "active") && <p>You can switch plan, update your card, see invoices or cancel there.</p>}
    </>
  );
};

/** The plan and price, or as much of them as is known. */
function terms({ plan, amount, currency }: Billing): string | null {
  if (!plan) return null;
  const price = priceOf(plan, amount, currency);
  return `You have the ${plan} plan${price ? `, at ${price}` : ""}.`;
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
