import type { Child } from "hono/jsx";
import type { User } from "./auth";
import { type Billing, givesPremium, isLive } from "./billing";
import { COUNTRIES, type PlanName } from "./config";
import { aMonth, money, priceOf } from "./countries";
import { localDate, localFullDate } from "./dates";
import { type Ending, endingsShown, type MembershipDetails, type Said } from "./membership";
import { Layout, Problem, type Site } from "./pages";
import { type PremiumState, premiumState } from "./premium";

const UNKNOWN = "We couldn't check whether that change went through. Check again in a minute.";
const FAILED = "We couldn't make that change. Nothing has changed.";

/** What to say after someone has tried to change their membership. */
const CHANGES: Record<Said, { worked: boolean; text: Child }> = {
  cancelled: { worked: true, text: "Premium is cancelled. You won't be charged again." },
  kept: { worked: true, text: "Your cancellation has been undone." },
  unchanged: { worked: true, text: "There was nothing to change." },
  "not-cancelled": { worked: false, text: FAILED },
  "not-kept": { worked: false, text: FAILED },
  "switch-removed": {
    worked: false, text: "We couldn't cancel Premium, but your change of plan has been called off. Try again in a minute.",
  },
  // The membership below can look cancelled then, if the other one doesn't give Premium. So the way to try again is here.
  "partly-cancelled": {
    worked: false, text: <>Not everything is cancelled yet, so you could still be charged. <a href="/account/cancel">Cancel the rest</a></>,
  },
  "cancel-unknown": { worked: false, text: UNKNOWN },
  "keep-unknown": { worked: false, text: UNKNOWN },
  "still-on": { worked: false, text: "We couldn't cancel Premium. This is what you have now." },
};

const Changed = ({ result }: { result: Said }) => {
  const { worked, text } = CHANGES[result];
  return worked ? <p class="notice" role="status">{text}</p> : <Problem>{text}</Problem>;
};

export const AccountPage = ({ site, user, billing, details, problem, change, showRow = true }: {
  site: Site; user: User; billing: Billing | null; problem?: string;
  /** Null if they can't be shown, and undefined if there are none to ask for. */
  details?: MembershipDetails | null;
  /** How something they have just changed went. */
  change?: Said | null;
  /** False if the row may be from before that change. */
  showRow?: boolean;
}) => {
  const state = premiumState(billing);
  return (
    <Layout site={site} title="Account | Llama">
      <h1>Account</h1>
      {problem === "portal" && <Problem>We couldn't open the billing page. Try again in a minute.</Problem>}
      {change && <Changed result={change} />}
      <p>You're signed in as {user.email}.</p>
      <section class="membership">
        <h2>Membership</h2>
        {!showRow ? <p>We can't show your membership right now. Check again in a minute.</p>
          : state.kind === "offer" ? <NoSubscription billing={billing} /> : <Subscription billing={billing!} kind={state.kind} />}
      </section>
      {billing && details !== undefined && <CardAndReceipts billing={billing} details={details} />}
    </Layout>
  );
};

const CardAndReceipts = ({ billing, details }: { billing: Billing; details: MembershipDetails | null }) => {
  if (!details) return <p>We can't show your card and receipts right now. Try again in a minute.</p>;
  const { card, receipts } = details;
  const { timeZone } = COUNTRIES[billing.country];
  return (
    <>
      {card && <section class="membership"><h2>Card</h2><p>{card}</p></section>}
      {(receipts.length > 0 || isLive(billing.status)) && (
        <section class="membership">
          <h2>Receipts</h2>
          {receipts.length === 0 ? <p>You'll find a receipt here after each payment.</p> : (
            <ul class="receipts">
              {receipts.map(({ date, amount, currency, url }) => (
                <li><a href={url}>Download receipt for {localFullDate(date, timeZone)}</a><span>{money(amount, currency)}</span></li>
              ))}
            </ul>
          )}
        </section>
      )}
    </>
  );
};

/** Says exactly what cancelling will do. Nothing changes until they press the button. */
export const CancelPage = ({ site, billing, endings, changed }: {
  site: Site; billing: Billing; endings: Ending[];
  /** Whether what it does changed after they opened this page and before they pressed the button. */
  changed: boolean;
}) => {
  const main = endings.find((e) => e.id === billing.stripeSubscriptionId);
  const others = endings.filter((e) => e !== main);
  return (
    <Layout site={site} title="Cancel Premium | Llama">
      <h1>Cancel Premium?</h1>
      {changed && <Problem>What cancelling does has changed since you opened this page. Check it below, then try again.</Problem>}
      {main && <p class="lead">{whatEnds(main, billing)}</p>}
      {others.map(({ ends }) => (
        <p>
          You {main ? "also have" : "have"} another subscription. It {ends === "today" ? "ends today" : "won't renew"}, and
          you won't be charged for it again.
        </p>
      ))}
      {main && billing.nextPlan && <p>Your change to the {billing.nextPlan} plan won't happen either.</p>}
      <p>Your trips stay in your account.</p>
      <form class="actions" method="post" action="/account/cancel">
        <input type="hidden" name="shown" value={endingsShown(endings)} />
        <button class="button">Cancel Premium</button>
        <a class="button quiet" href="/account">Keep Premium</a>
      </form>
    </Layout>
  );
};

/** What happens to the subscription that Llama goes by. */
function whatEnds(ending: Ending, billing: Billing): string {
  const { plan, amount, currency, currentPeriodEnd } = billing;
  if (ending.ends === "today") {
    if (ending.why === "due") return "Your next payment hasn't been taken yet, so Premium ends today and you won't be charged.";
    // Someone who is unpaid or paused has already lost Premium.
    return `We couldn't take your last payment, so ${givesPremium(ending.status) ? "Premium" : "your subscription"} ends today. We won't try your card again.`;
  }
  const until = currentPeriodEnd === null ? null : localDate(currentPeriodEnd, COUNTRIES[billing.country].timeZone);
  if (ending.status === "trialing") return `You'll keep Premium until your trial ends${until ? ` on ${until}` : ""}. You won't be charged.`;
  const price = priceOf(plan, amount, currency);
  return `${plan ? `Your ${plan} plan${price ? `, ${price},` : ""}` : "Your plan"} won't renew. You'll keep Premium until ${
    until ?? "the end of the time you've paid for"}, and you won't be charged again.`;
}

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
      <div class="actions">
        {kind === "ending" && <form method="post" action="/account/keep"><button class="button">Keep Premium</button></form>}
        <form method="post" action="/premium/manage"><button class={kind === "ending" ? "button quiet" : "button"}>Manage billing</button></form>
        {kind !== "ending" && <a class="button quiet" href="/account/cancel">Cancel Premium</a>}
      </div>
      {(kind === "trial" || kind === "active") && <p>Manage billing is where you switch plan or change your card.</p>}
    </>
  );
};
