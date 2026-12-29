import { Band } from "./art";
import type { Billing } from "./billing";
import { offerTerms } from "./checkout";
import { COUNTRIES, type CountryCode, DAY, type PlanName, TRIAL_DAYS } from "./config";
import { money, PERIOD, perMonth, priceOf, saving } from "./countries";
import { localDate } from "./dates";
import { FairUse, FeaturePitch, FreePlan, Layout, PremiumList, Problem, type Site } from "./pages";
import { type Feature, premiumPath, premiumState } from "./premium";
import type { Trip } from "./trips";

/** What someone has chosen, apart from the country. */
type Choices = { plan?: PlanName; feature?: Feature; trip?: string };

const Hidden = ({ fields }: { fields: Record<string, string | undefined> }) => (
  <>{Object.entries(fields).map(([name, value]) => value && <input type="hidden" name={name} value={value} />)}</>
);

/** The one page that sells Premium. Someone who has a subscription is shown the way to their account instead. */
export const PremiumPage = ({ site, billing, trip, problem, country, choices }: {
  site: Site; billing: Billing | null; trip?: Trip; problem?: string;
  /** Null where Premium isn't sold. */
  country: CountryCode | null; choices: Choices;
}) => {
  const state = premiumState(billing);
  const selling = state.kind === "offer" && country;
  const title = state.kind === "offer" ? "Get Llama Premium" : "Llama Premium";
  return (
    <Layout site={site} title={`${title} | Llama`}>
      <div class="heading-row">
        <h1>{title}</h1>
        {selling && <ChangeCountry country={selling} choices={choices} />}
      </div>
      {/* Only with the offer: someone who has a subscription now has nothing to try again. */}
      {state.kind === "offer" && (
        <>
          {problem === "checkout" && <Problem>We couldn't open the payment page. Try again in a minute.</Problem>}
          {problem === "changed" && <Problem>The price or free trial has changed since you opened this page. Check it below, then try again.</Problem>}
          {problem === "checking" && <Problem>We're still checking an earlier payment. Wait a minute, then try again.</Problem>}
        </>
      )}
      {choices.feature && <FeaturePitch feature={choices.feature} />}
      {/* Premium comes first because it's what the page is for. Beside each other, the free plan is on the left. */}
      <div class="plans premium-first">
        <section class="plan-premium">
          <h2>Premium</h2>
          {state.kind !== "offer" ? <Member failed={state.kind === "failed"} />
            : country ? <Offer signedIn={site.user !== null} trial={state.trial} country={country} choices={choices} />
            : <NotSoldHere choices={choices} />}
        </section>
        <FreePlan currency={selling ? COUNTRIES[selling].currency : undefined} />
      </div>
      <FairUse />
      {trip && <p><a href={`/trips/${trip.id}`}>Back to {trip.place}</a></p>}
      <Band id="premium-band" />
    </Layout>
  );
};

const ChangeCountry = ({ country, choices }: { country: CountryCode; choices: Choices }) => (
  <form class="actions" method="get" action="/premium">
    <Hidden fields={choices} />
    <label>Paying from <select name="country">
      {Object.entries(COUNTRIES).map(([code, { name }]) => <option value={code} selected={code === country}>{name}</option>)}
    </select></label>
    <button class="button quiet">Change</button>
  </form>
);

/** What takes the place of the offer for someone who has a subscription. */
const Member = ({ failed }: { failed: boolean }) => (
  <>
    <p class="lead">{failed ? "There's a problem with your payment." : "You're on Premium."}</p>
    <PremiumList />
    <a class="button" href="/account">{failed ? "Fix it in your account" : "Go to your account"}</a>
  </>
);

const NotSoldHere = ({ choices }: { choices: Choices }) => {
  const names = new Intl.ListFormat("en-AU").format(Object.values(COUNTRIES).map((c) => c.name));
  return (
    <>
      <p class="lead">Premium is available in {names} for now. If you live in one of them, choose it to see the price.</p>
      <ul class="actions">
        {(Object.keys(COUNTRIES) as CountryCode[]).map((code) => (
          <li><a href={premiumPath({ country: code, ...choices })}>{COUNTRIES[code].name}</a></li>
        ))}
      </ul>
      <PremiumList />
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
  const choose = (
    <>
      <fieldset>
        <legend>Choose a plan</legend>
        {plans.map((plan) => (
          <label class="option"><input type="radio" name="plan" value={plan} checked={plan === selected} />{details(plan)}</label>
        ))}
      </fieldset>
      <button class="button">{trial ? `Start ${TRIAL_DAYS}-day free trial` : "Subscribe"}</button>
    </>
  );
  return signedIn ? (
    <form class="stack edit" method="post" action="/premium/checkout">
      <Hidden fields={{ country, trip: choices.trip, terms: offerTerms(country, trial) }} />
      {choose}
      <p>Cancel any time.</p>
      <PremiumList />
    </form>
  ) : (
    <form class="stack edit" method="get" action="/premium/start">
      <Hidden fields={{ country, feature: choices.feature, trip: choices.trip }} />
      {choose}
      {/* Whether they have had one isn't known until then. */}
      <p>You'll sign in first. The free trial is for your first time on Premium. Cancel any time.</p>
      <PremiumList />
    </form>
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
