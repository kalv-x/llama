import type { Child } from "hono/jsx";
import type { User } from "./auth";
import { type Billing, givesPremium, isLive } from "./billing";
import { COUNTRIES, type PlanName } from "./config";
import { aMonth, money, priceOf } from "./countries";
import { localDate, localFullDate } from "./dates";
import type { ChangeResult, MembershipDetails } from "./membership";
import { Layout, Problem, type Site } from "./pages";
import { type PremiumState, premiumState } from "./premium";

/** What to say after someone has tried to change their membership. */
const CHANGES: Record<ChangeResult, { worked: boolean; text: string }> = {
  cancelled: { worked: true, text: "Premium is cancelled. You won't be charged again." },
  kept: { worked: true, text: "Your cancellation has been undone." },
  unchanged: { worked: true, text: "There was nothing to change." },
  "not-cancelled": { worked: false, text: "We couldn't make that change. Nothing has changed." },
  "not-kept": { worked: false, text: "We couldn't make that change. Nothing has changed." },
  "switch-removed": {
    worked: false, text: "We couldn't cancel Premium, but your change of plan has been called off. Try again in a minute.",
  },
};

const Changed = ({ result }: { result: ChangeResult }) => {
  const { worked, text } = CHANGES[result];
  return worked ? <p class="notice" role="status">{text}</p> : <Problem>{text}</Problem>;
};

export const AccountPage = ({ site, user, billing, details, problem, change, showRow = true }: {
  site: Site; user: User; billing: Billing | null; problem?: string;
  /** Null if they can't be shown, and undefined if there are none to ask for. */
  details?: MembershipDetails | null;
  /** How something they have just changed went. */
  change?: ChangeResult | null;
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
export const CancelPage = ({ site, billing }: { site: Site; billing: Billing }) => {
  const { status, plan, amount, currency, currentPeriodEnd, nextPlan } = billing;
  const price = priceOf(plan, amount, currency);
  const until = currentPeriodEnd === null ? null : localDate(currentPeriodEnd, COUNTRIES[billing.country].timeZone);
  return (
    <Layout site={site} title="Cancel Premium | Llama">
      <h1>Cancel Premium?</h1>
      {premiumState(billing).kind === "failed" ? (
        <p class="lead">We couldn't take your last payment, so Premium ends today. We won't try your card again.</p>
      ) : status === "trialing" ? (
        <p class="lead">You'll keep Premium until your trial ends{until && ` on ${until}`}. You won't be charged.</p>
      ) : (
        <p class="lead">
          {plan ? `Your ${plan} plan${price ? `, ${price},` : ""}` : "Your plan"} won't renew. You'll keep
          Premium until {until ?? "the end of the time you've paid for"}, and you won't be charged again.
        </p>
      )}
      {nextPlan && <p>Your change to the {nextPlan} plan won't happen either.</p>}
      <p>Your trips stay in your account.</p>
      <form class="actions" method="post" action="/account/cancel">
        <button class="button">Cancel Premium</button>
        <a class="button quiet" href="/account">Keep Premium</a>
      </form>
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
      <div class="actions">
        {kind === "ending" && <form method="post" action="/account/keep"><button class="button">Keep Premium</button></form>}
        <form method="post" action="/premium/manage"><button class={kind === "ending" ? "button quiet" : "button"}>Manage billing</button></form>
        {kind !== "ending" && <a class="button quiet" href="/account/cancel">Cancel Premium</a>}
      </div>
      {(kind === "trial" || kind === "active") && <p>Manage billing is where you switch plan or change your card.</p>}
    </>
  );
};
