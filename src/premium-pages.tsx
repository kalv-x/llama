import type { Child } from "hono/jsx";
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
export const PremiumPage = ({ site, billing, trip, problem, country, choices, popupKey, closed }: {
  site: Site; billing: Billing | null; trip?: Trip; problem?: string;
  /** Null where Premium isn't sold. */
  country: CountryCode | null; choices: Choices;
  /** Stripe's publishable key, if they can pay in a pop-up on this page. */
  popupKey?: string;
  /** New sales are closed, so there's no offer to make. */
  closed?: boolean;
}) => {
  const state = premiumState(billing);
  const offering = state.kind === "offer" && !closed;
  const selling = offering && country;
  const title = offering ? "Get Llama Premium" : "Llama Premium";
  return (
    <Layout site={site} title={`${title} | Llama`} popup={popupKey && state.kind === "offer" && country && (
      <PayPopup
        stripeKey={popupKey} title={state.trial ? "Start your free trial" : "Subscribe"}
        button={state.trial ? "Start free trial" : payNow(choices.plan ?? "yearly", country)} busy={state.trial ? "Saving…" : "Paying…"}
        problem="Something went wrong with your payment, so try again, or close this and start over."
      >
        {PLANS.map((plan) => <PaySummary plan={plan} country={country} trial={state.trial} />)}
      </PayPopup>
    )}>
      <div class="heading-row">
        <h1>{title}</h1>
        {selling && <ChangeCountry country={selling} choices={choices} />}
      </div>
      {/* Only with the offer: someone who has a subscription now has nothing to try again. */}
      {offering && (
        <>
          {problem === "checkout" && <Problem>We couldn't open the payment page. Try again in a minute.</Problem>}
          {problem === "changed" && <Problem>The price or free trial has changed since you opened this page. Check it below, then try again.</Problem>}
          {problem === "checking" && <Problem>We're still checking an earlier payment. Wait a minute, then try again.</Problem>}
        </>
      )}
      {/* They may have paid just before sales closed. */}
      {closed && problem === "checking" && state.kind === "offer" && (
        <Problem>We're still checking an earlier payment. If it went through, Premium will appear shortly.</Problem>
      )}
      {choices.feature && <FeaturePitch feature={choices.feature} />}
      {/* Premium comes first because it's what the page is for. Beside each other, the free plan is on the left. */}
      <div class="plans premium-first">
        <section class="plan-premium">
          <h2>Premium</h2>
          {state.kind !== "offer" ? <Member failed={state.kind === "failed"} />
            : closed ? <Closed />
            : country ? <Offer signedIn={site.user !== null} trial={state.trial} country={country} choices={choices} popup={Boolean(popupKey)} />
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

const Closed = () => (
  <>
    <p class="lead">Premium isn't open to new members right now.</p>
    <PremiumList />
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

const PLANS: PlanName[] = ["yearly", "monthly"];

/** What a plan costs and when it's charged, in words. */
function planTerms(plan: PlanName, country: CountryCode, trial: boolean) {
  const { currency, timeZone, [plan]: amount } = COUNTRIES[country];
  const price = priceOf(plan, amount, currency);
  if (!trial) return { price, terms: `${money(amount, currency)} today, then every ${PERIOD[plan]}` };
  return { price, terms: `Free until ${localDate(Date.now() + TRIAL_DAYS * DAY, timeZone)}, then ${price}` };
}

const NAMES: Record<PlanName, string> = { yearly: "Yearly", monthly: "Monthly" };

/** The words on the button for someone who is charged today. */
const payNow = (plan: PlanName, country: CountryCode) => `Pay ${money(COUNTRIES[country][plan], COUNTRIES[country].currency)}`;

/**
 * What someone is about to agree to. Hidden until public/pay.js shows the one for the plan they chose, and puts its words
 * on the button.
 */
const PaySummary = ({ plan, country, trial }: { plan: PlanName; country: CountryCode; trial: boolean }) => {
  const { price, terms } = planTerms(plan, country, trial);
  return (
    <p data-pay-plan={plan} data-pay-button={trial ? undefined : payNow(plan, country)} hidden>
      {trial ? `${terms}.` : `${NAMES[plan]} plan, ${price}.`}
    </p>
  );
};

/** The shape of the card fields and the button, while they load. */
const PayOutline = () => (
  <div class="pay-outline" data-pay-outline aria-hidden="true">
    {["wide", "", "", "wide"].map((width) => <div class={width || undefined}><i></i><b></b></div>)}
    <div class="wide"><b></b></div>
  </div>
);

/**
 * Llama's payment form, around the card fields and other buttons that Stripe puts in it. It stays hidden without
 * public/pay.js, which opens it for any form that has data-pay.
 */
export const PayPopup = ({ stripeKey, title, button, busy, or = "or", problem, children }: {
  stripeKey: string; title: string;
  /** The words on Llama's button. What is said about a plan can have its own, in data-pay-button. */
  button: string;
  /** What it says while a payment or card is on its way. */
  busy: string;
  /** The line above Link and wallets. */
  or?: string;
  /** For when Stripe doesn't say what went wrong. */
  problem: string; children?: Child;
}) => (
  <div
    class="pay" data-pay-popup data-key={stripeKey} hidden
    data-pay-expired="This form was closed because you opened another one. Close it and start over."
  >
    <div class="pay-panel" role="dialog" aria-modal="true" aria-labelledby="pay-title" tabindex={-1}>
      <div class="pay-top">
        <h2 id="pay-title">{title}</h2>
        <button type="button" class="link" data-pay-close>Close</button>
      </div>
      {children}
      <p class="unseen" role="status" data-pay-loading>Loading</p>
      <p class="unseen" role="status" data-pay-status></p>
      <div class="pay-body">
        <PayOutline />
        <div class="pay-form pay-waiting" data-pay-form>
          <div data-pay-card></div>
          <p class="problem" role="alert" data-pay-problem hidden>{problem}</p>
          <button type="button" class="button" data-pay-confirm data-pay-busy={busy}>{button}</button>
          <div class="pay-others pay-waiting" data-pay-others>
            <p class="pay-or">{or}</p>
            <div data-pay-express></div>
          </div>
        </div>
      </div>
    </div>
  </div>
);

/** Both plans at the prices new subscribers pay, with a way to start. */
const Offer = ({ signedIn, trial, country, choices, popup }: {
  signedIn: boolean; trial: boolean; country: CountryCode; choices: Choices; /** Whether the pop-up is on the page. */ popup: boolean;
}) => {
  /** A plan, its price, and when it would be charged. */
  const details = (plan: PlanName) => {
    const { price, terms } = planTerms(plan, country, trial);
    return (
      <span>
        <strong>{NAMES[plan]}</strong>
        {" "}{price}{plan === "yearly" && <>, about {perMonth(country)} a month <span class="tag">Save {saving(country)}%</span></>}
        {" "}<span class="terms">{terms}</span>
      </span>
    );
  };
  const selected = choices.plan ?? "yearly";
  const choose = (
    <>
      <fieldset>
        <legend>Choose a plan</legend>
        {PLANS.map((plan) => (
          <label class="option"><input type="radio" name="plan" value={plan} checked={plan === selected} />{details(plan)}</label>
        ))}
      </fieldset>
      <button class="button">{trial ? `Start ${TRIAL_DAYS}-day free trial` : "Subscribe"}</button>
    </>
  );
  return signedIn ? (
    <form class="stack edit" method="post" action="/premium/checkout" data-pay={popup || undefined}>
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
