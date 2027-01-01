import type { Child } from "hono/jsx";
import { Mark } from "./art";
import type { User } from "./auth";
import type { Billing } from "./billing";
import { offerTerms } from "./checkout";
import {
  COUNTRIES, type CountryCode, DAY, FREE_PLANS_PER_MONTH, type PlanName, PLANS_PER_USER_PER_DAY, TRIAL_DAYS,
} from "./config";
import { money, PLAN_NAMES, priceOf, saving, yearlyByMonth } from "./countries";
import { localDate } from "./dates";
import { CardLogos, MapPin, NewPlan, Phone, Route } from "./icons";
import { FeaturePitch, Layout, Pitch, Problem, SignOut, type Site, TEST_CARD } from "./pages";
import { type Feature, PREMIUM_FEATURES, premiumPath, premiumState } from "./premium";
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
    <Layout site={site} title={`${title} | Llama`} wide popup={popupKey && state.kind === "offer" && country && (
      <PayPopup
        stripeKey={popupKey} title={state.trial ? "Start your free trial" : "Subscribe"}
        button={state.trial ? "Start free trial" : payNow(choices.plan ?? "yearly", country)} busy={state.trial ? "Saving…" : "Paying…"}
        problem="Something went wrong with your payment, so try again, or close this and start over." buying demo={site.demo}
        country={country}
      >
        {PLANS.map((plan) => <PaySummary plan={plan} country={country} trial={state.trial} />)}
        <p>You're paying from {COUNTRIES[country].name}. To change country, close this and choose another on the page.</p>
      </PayPopup>
    )}>
      <Pitch
        title={offering ? undefined : title}
        intro={<>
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
        </>}
        after={<>
          {/* With nothing to buy, this is all there is to do here. */}
          {state.kind === "offer" && !selling && <p><a href="/new">Plan a trip on Free</a></p>}
          {trip && <p><a href={`/trips/${trip.id}`}>Back to {trip.place}</a></p>}
        </>}
      >
        {state.kind !== "offer" ? <Member failed={state.kind === "failed"} paused={billing?.status === "paused"} />
          : closed ? <p class="lead">Premium isn't open to new members right now.</p>
          : country ? (
            <>
              <ChangeCountry country={country} choices={choices} />
              <Offer signedIn={site.user !== null} trial={state.trial} country={country} choices={choices} popup={Boolean(popupKey)} />
            </>
          ) : <NotSoldHere choices={choices} />}
      </Pitch>
    </Layout>
  );
};

/** Applies as soon as a country is chosen, by public/app.js. The button is only for when JavaScript is off. */
const ChangeCountry = ({ country, choices }: { country: CountryCode; choices: Choices }) => (
  <form class="country" method="get" action="/premium" data-country-form>
    <Hidden fields={choices} />
    {/* Otherwise some browsers bring back an earlier choice, beside the prices of another country. */}
    <label>Paying from <select name="country" autocomplete="off">
      {Object.entries(COUNTRIES).map(([code, { name }]) => <option value={code} selected={code === country}>{name}</option>)}
    </select></label>
    <noscript><button class="button quiet">Change</button></noscript>
  </form>
);

/** What takes the place of the offer for someone who has a subscription. */
const Member = ({ failed, paused }: { failed: boolean; paused: boolean }) => (
  <>
    <p class="lead">{paused ? "Premium is paused." : failed ? "There's a problem with your payment." : "You're on Premium."}</p>
    <a class="button" href="/account">{failed && !paused ? "Fix it in your account" : "Go to your account"}</a>
  </>
);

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

const PLANS: PlanName[] = ["yearly", "monthly"];

/** What new subscribers pay, such as "A$59 a year". */
const newPrice = (plan: PlanName, country: CountryCode) => priceOf(plan, COUNTRIES[country][plan], COUNTRIES[country].currency);

/** When a trial that starts now would end. */
const freeUntil = (country: CountryCode) => `Free until ${localDate(Date.now() + TRIAL_DAYS * DAY, COUNTRIES[country].timeZone)}`;

/** The words on the button for someone who is charged today. */
const payNow = (plan: PlanName, country: CountryCode) => `Pay ${money(COUNTRIES[country][plan], COUNTRIES[country].currency)}`;

/**
 * What someone is about to agree to. Hidden until public/pay.js shows the one for the plan they chose, and puts its words
 * on the button.
 */
const PaySummary = ({ plan, country, trial }: { plan: PlanName; country: CountryCode; trial: boolean }) => (
  <p data-pay-plan={plan} data-pay-button={trial ? undefined : payNow(plan, country)} hidden>
    {trial ? freeUntil(country) : `${PLAN_NAMES[plan]} plan`}, {trial && "then "}{newPrice(plan, country)}.
  </p>
);

/** What someone agrees to by paying. In the pop-up, a link that left the page would lose what they've typed. */
const TermsLinks = ({ newTab }: { newTab?: boolean }) => {
  const link = (path: string, words: string) => (newTab
    ? <a href={path} target="_blank" rel="noopener">{words}<span class="unseen"> (opens in a new tab)</span></a>
    : <a href={path}>{words}</a>);
  return <>Read our {link("/terms", "terms")} and {link("/refunds", "refund policy")}.</>;
};

/** The shape of the card fields and the button, while they load. Only the form for adding a card asks for a country. */
const PayOutline = ({ country }: { country: boolean }) => (
  <div class="pay-outline" data-pay-outline aria-hidden="true">
    {["wide", "", "", ...(country ? ["wide"] : [])].map((width) => <div class={width || undefined}><i></i><b></b></div>)}
    <div class="wide"><b></b></div>
  </div>
);

/**
 * The saved cards to choose from, which public/pay.js adds before "Use a new card". Hidden unless there are any. Whatever is
 * in a template isn't on the page until it's copied.
 */
const CardChoice = () => (
  <fieldset class="pay-pick" data-pay-pick hidden>
    <legend class="unseen">Choose a card</legend>
    <label data-pay-last><input type="radio" name="pay-card" autocomplete="off" data-pay-new />Use a new card</label>
    <template data-pay-saved>
      <label>
        <input type="radio" name="pay-card" autocomplete="off" />
        <span class="pay-name"></span>
        <small><span class="unseen">Expires </span><span class="pay-expires"></span></small>
      </label>
    </template>
    <CardLogos />
  </fieldset>
);

/**
 * Llama's payment form, around the card fields and other buttons that Stripe puts in it. It stays hidden without
 * public/pay.js, which opens it for any form that has data-pay.
 */
export const PayPopup = ({ stripeKey, title, button, busy, or = "or", problem, buying, country, demo, children }: {
  stripeKey: string; title: string;
  /** The words on Llama's button. What is said about a plan can have its own, in data-pay-button. */
  button: string;
  /** What it says while a payment or card is on its way. */
  busy: string;
  /** The line above Link and wallets. */
  or?: string;
  /** For when Stripe doesn't say what went wrong. */
  problem: string; children?: Child;
  /** Whether this is to buy something, which has terms and can be paid with a saved card. If not, it adds a card. */
  buying?: boolean;
  /** Where they pay from. Stripe's form only asks for it when adding a card, and then starts on this. */
  country: CountryCode;
  /** Whether to say what to pay with, because this covers the notice at the top of the demo. */
  demo: boolean;
}) => (
  <div
    class="pay" data-pay-popup data-key={stripeKey} data-pay-country={country} hidden
    data-pay-expired="This form has expired. Close it and start again."
    // Stripe only takes the answer about saving a card itself when someone buys. Otherwise it's sent to Llama first.
    data-pay-agree={buying ? undefined : "/account/card/agree"}
    data-pay-unsure={buying ? undefined : "We couldn't check if your choice about saving this card went through. Try again, or close this and start over."}
    // Once that has happened, only the same choice can be sent.
    data-pay-fixed={buying ? undefined : "We can't change your choice about saving this card now. Close this and start over."}
  >
    <div class="pay-panel" role="dialog" aria-modal="true" aria-labelledby="pay-title" tabindex={-1}>
      <div class="pay-top">
        <h2 id="pay-title">{title}</h2>
        <button type="button" class="link" data-pay-close>Close</button>
      </div>
      {children}
      {demo && <p>This is a demo. Use card <strong class="card-number">{TEST_CARD}</strong> with any future expiry date and any 3-digit code. Apple Pay and Google Pay won't charge you, but may share your real name and address.</p>}
      <p class="unseen" role="status" data-pay-loading>Loading</p>
      <p class="unseen" role="status" data-pay-status></p>
      {buying && <CardChoice />}
      <div class="pay-body">
        <PayOutline country={!buying} />
        <div class="pay-form pay-waiting" data-pay-form>
          <div class="pay-fields" data-pay-fields>
            <div data-pay-card></div>
            <label class="pay-save">
              <input type="checkbox" autocomplete="off" data-pay-save />
              Save this card to my account, so I can use it again
            </label>
          </div>
          <p class="problem" role="alert" data-pay-problem hidden>{problem}</p>
          <button type="button" class="button" data-pay-confirm data-pay-busy={busy}>{button}</button>
          {buying && <p><TermsLinks newTab /></p>}
          <div class="pay-others pay-waiting" data-pay-others>
            <p class="pay-or">{or}</p>
            <div data-pay-express></div>
          </div>
        </div>
      </div>
    </div>
  </div>
);

/**
 * Yearly or monthly, and a way to start. Only what goes with the chosen one is shown, by the "if-" rules in
 * public/styles.css, so it works without JavaScript. The day a trial ends is left to the next step, where they agree to it.
 */
const Offer = ({ signedIn, trial, country, choices, popup }: {
  signedIn: boolean; trial: boolean; country: CountryCode; choices: Choices; /** Whether the pop-up is on the page. */ popup: boolean;
}) => {
  const selected = choices.plan ?? "yearly", { currency, yearly, monthly } = COUNTRIES[country];
  const choose = (
    <>
      <fieldset class="switch">
        <legend class="unseen">How often to pay</legend>
        {PLANS.map((plan) => (
          <label><input type="radio" name="plan" value={plan} checked={plan === selected} />{PLAN_NAMES[plan]}</label>
        ))}
      </fieldset>
      <div class="cost" aria-live="polite">
        <p class="if-yearly"><strong>{money(yearly, currency)}</strong> a year</p>
        <p class="if-yearly">That's {yearlyByMonth(country)} a month</p>
        <p class="if-monthly"><strong>{money(monthly, currency)}</strong> a month</p>
        <p class="if-monthly">Or save {saving(country)}% by paying yearly</p>
      </div>
      <button class="button">{trial ? `Start ${TRIAL_DAYS}-day free trial` : "Subscribe"}</button>
    </>
  );
  return signedIn ? (
    <form class="buy-form" method="post" action="/premium/checkout" data-pay={popup || undefined}>
      <Hidden fields={{ country, trip: choices.trip, terms: offerTerms(country, trial) }} />
      {choose}
      <p>Cancel any time. <span><TermsLinks /></span></p>
    </form>
  ) : (
    <form class="buy-form" method="get" action="/premium/start">
      <Hidden fields={{ country, feature: choices.feature, trip: choices.trip }} />
      {choose}
      {/* Whether they have had one isn't known until then. */}
      <p>Free trial for new members. Cancel any time. <span><TermsLinks /></span></p>
    </form>
  );
};

/** What happens next with their membership, or as much of it as is known. Nothing if a payment has failed. */
function whatIsNext(billing: Billing): string | null {
  const { plan, amount, currency, currentPeriodEnd, cancelAt, status } = billing, { kind } = premiumState(billing);
  if (kind === "offer" || kind === "failed") return null;
  const day = (ms: number) => localDate(ms, COUNTRIES[billing.country].timeZone);
  if (kind === "ending") return `Premium ends on ${day(cancelAt!)}.`;
  // It can be set to end after its next payment.
  const ends = cancelAt !== null && `Premium ends on ${day(cancelAt)}.`;
  // Before the next payment they may be on another plan, which has another price.
  const price = kind === "switching" ? null : priceOf(plan, amount, currency);
  const free = currentPeriodEnd !== null && `Free until ${day(currentPeriodEnd)}${price ? `, then ${price}` : ""}.`;
  if (status === "trialing") return [free, ends].filter(Boolean).join(" ") || null;
  // The price isn't called the next payment, because credit on their account can make that less.
  return [price && `${price}.`, currentPeriodEnd !== null && `Your next payment is on ${day(currentPeriodEnd)}.`, ends].filter(Boolean).join(" ");
}

/** Something they can now do, with a button that says what it leads to. */
const Unlocked = ({ icon, name, href, button, children }: { icon: Child; name: string; href: string; button: string; children: Child }) => (
  <article>
    <h3>{icon}{name}</h3>
    <p>{children}</p>
    <a class="button ink" href={href}>{button}</a>
  </article>
);

export const WelcomePage = ({ site, billing }: { site: Site; billing: Billing }) => {
  const next = whatIsNext(billing), { kind } = premiumState(billing);
  return (
    <Layout site={site} title="You're on Premium | Llama" wide>
      <section class="welcome">
        <div class="wrap">
          <div><h1>You're on Premium</h1>{next && <p class="lead">{next}</p>}</div>
          <Mark class="welcome-llama" />
        </div>
      </section>
      <section class="wrap unlocked">
        <h2>What you've unlocked</h2>
        <p>Four things you can now do that aren't on the free plan.</p>
        <div class="unlocked-list">
          <Unlocked icon={<MapPin />} name={PREMIUM_FEATURES.maps.name} href="/trips" button="Choose a trip to open">
            Open any day of a trip in Google Maps, with that day's stops already added.
          </Unlocked>
          <Unlocked icon={<NewPlan />} name={`${PLANS_PER_USER_PER_DAY} AI plans a day`} href="/new" button="Plan a new trip">
            Ask Llama to plan a new trip whenever you like. The free plan stops at {FREE_PLANS_PER_MONTH} a month.
          </Unlocked>
          <Unlocked icon={<Route />} name={PREMIUM_FEATURES.route.name} href="/premium/soon/route" button="Optimise a trip">
            Reorder a day's stops so you spend less time getting between them.
          </Unlocked>
          <Unlocked icon={<Phone />} name={PREMIUM_FEATURES.offline.name} href="/premium/soon/offline" button="Save a trip offline">
            Save a trip to your phone and open it without internet, like on a plane.
          </Unlocked>
        </div>
        <p>
          {kind === "failed" ? "There's a problem with your payment. To fix it" : kind === "ending" ? "To keep Premium" : "To switch plan or cancel"},
          go to <a href="/account">your account</a>.
        </p>
      </section>
    </Layout>
  );
};

/** For someone who comes back from paying while signed in as somebody else. It doesn't say whose payment it is. */
export const OtherAccountPage = ({ site, user }: { site: Site; user: User }) => (
  <Layout site={site} title="Another account's payment | Llama">
    <h1>This payment belongs to another account</h1>
    <p>You're signed in as {user.email}. If you made this payment, sign out, then sign in with the email address you used for it. You won't need to pay again.</p>
    <SignOut user={user} />
  </Layout>
);

/** The features that aren't built yet, and what each will do. */
const SOON = {
  route: "This will reorder a day's stops so you spend less time getting between them.",
  offline: "This will save a trip to your phone so you can open it without internet, like on a plane.",
};

/** Where the welcome page's buttons lead for a feature that isn't built yet. */
export const SoonPage = ({ site, feature }: { site: Site; feature: keyof typeof SOON }) => (
  <Layout site={site} title={`${PREMIUM_FEATURES[feature].name} | Llama`}>
    <h1>{PREMIUM_FEATURES[feature].name}</h1>
    <p class="lead">{SOON[feature]}</p>
    <p class="placeholder">This feature isn't built yet.</p>
    <p><a class="button" href="/trips">Go to My trips</a></p>
  </Layout>
);
