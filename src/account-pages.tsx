import type { Child } from "hono/jsx";
import type { User } from "./auth";
import { type Billing, givesPremium, isLive } from "./billing";
import { COUNTRIES, type PlanName } from "./config";
import { aMonth, money, priceOf, yearlySaving } from "./countries";
import { localDate, localFullDate, yearAfter } from "./dates";
import { billsShown, type Ending, endingsShown, type MembershipDetails, type Said } from "./membership";
import { Layout, Problem, type Site } from "./pages";
import { type PremiumState, premiumState } from "./premium";
import { PayPopup } from "./premium-pages";
import type { SwitchQuote } from "./switching";

const UNKNOWN = "We couldn't check whether that change went through. Check again in a minute.";
const FAILED = "We couldn't make that change. Nothing has changed.";
const BILL_DUE = "You can switch plan once your latest payment has gone through.";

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
  "switched-monthly": { worked: true, text: "Your change to the monthly plan is saved." },
  "switched-yearly": { worked: true, text: "Your change to the yearly plan is saved." },
  "switch-unknown-monthly": { worked: false, text: UNKNOWN },
  "switch-unknown-yearly": { worked: false, text: UNKNOWN },
  "not-switched-monthly": { worked: false, text: FAILED },
  "not-switched-yearly": { worked: false, text: FAILED },
  "set-to-end": { worked: false, text: "Premium is set to end, so you can't switch plan. Choose Keep Premium first, then switch." },
  declined: {
    worked: false, text: "Your card was declined, so nothing has changed. To try another card, choose Change card, then switch again.",
  },
  approve: { worked: false, text: "Your bank needs to approve this payment, which we can't do here yet. Nothing has changed." },
  "kept-plan": { worked: true, text: "Your change of plan has been called off." },
  "not-kept-plan": { worked: false, text: FAILED },
  "keep-plan-unknown": { worked: false, text: UNKNOWN },
  "card-changed": { worked: true, text: "Your card has been changed." },
  "card-paid": { worked: true, text: "Your card has been changed, and your payment went through." },
  "card-partly-paid": { worked: false, text: "Your card has been changed, and a payment went through with it, but you still owe more." },
  "card-owing": { worked: true, text: "Your card has been changed, but a payment is still due." },
  "card-replaced": { worked: true, text: "You've changed your card since then, so nothing has changed." },
  "card-amount-changed": {
    worked: false, text: "The amount you owe has changed. Check it below, then change your card again.",
  },
  "card-nothing-owed": { worked: true, text: "You don't owe anything now, so your card hasn't been changed." },
  "card-not-changed": { worked: false, text: "Your card hasn't been changed. Try again in a minute." },
  "card-declined": {
    worked: false, text: "Your new card is saved, but it couldn't be charged, so your payment is still due. Try another card.",
  },
  // It may be the card or the payment that isn't known. Both are read again for the page.
  "card-unknown": {
    worked: false, text: "We couldn't check whether that went through. Look at your card and membership below in a minute, and try again if they aren't right.",
  },
  "card-not-opened": { worked: false, text: "We couldn't open the card form. Try again in a minute." },
  "still-on": { worked: false, text: "We couldn't cancel Premium. This is what you have now." },
};

const Changed = ({ result }: { result: Said }) => {
  const { worked, text } = CHANGES[result];
  return worked ? <p class="notice" role="status">{text}</p> : <Problem>{text}</Problem>;
};

/** What a new card will be charged for, said before they enter it. Only what is said here is ever charged. */
const cardUse = (details: MembershipDetails | null | undefined): string => {
  if (!details) return "We can't check whether you owe anything right now. Only your card will change, and nothing is charged when you save it.";
  const { owed } = details;
  return owed ? `We'll use your new card to pay the ${money(owed.amount, owed.currency)} you owe, and for any payments after that.`
    : "You aren't charged for changing your card. We'll use the new one for any payments from now on.";
};

/** public/pay.js opens the pop-up for it, if there is one. If not, it leads to Stripe's own page. */
const ChangeCard = ({ popup, details, loud }: { popup: boolean; details: MembershipDetails | null | undefined; loud?: boolean }) => (
  <form method="post" action="/account/card" data-pay={popup || undefined}>
    <input type="hidden" name="owed" value={billsShown(details ? details.owed?.bills ?? [] : null)} />
    <button class={loud ? "button" : "button quiet"}>Change card</button>
  </form>
);

/** The way to each open bill at Stripe, to approve it or to pay it with another card. */
const BillLinks = ({ billing, details }: { billing: Billing; details: MembershipDetails | null | undefined }) => {
  const bills = details?.owed?.bills ?? [];
  return (
    <>{bills.map(({ url, amount, date }) => url && (
      <a class="button quiet" href={url}>
        {bills.length === 1 ? "Approve or pay this bill"
          : `Approve or pay the ${money(amount, details!.owed!.currency)} bill from ${localDate(date, COUNTRIES[billing.country].timeZone)}`}
      </a>
    ))}</>
  );
};

export const AccountPage = ({ site, user, billing, details, change, showRow = true, selling, popupKey }: {
  site: Site; user: User; billing: Billing | null;
  /** Null if they can't be shown, and undefined if there are none to ask for. */
  details?: MembershipDetails | null;
  /** How something they have just changed went. */
  change?: Said | null;
  /** False if the row may be from before that change. */
  showRow?: boolean;
  /** Whether someone new can buy Premium. */
  selling: boolean;
  /** Stripe's publishable key, if they can change their card in a pop-up on this page. */
  popupKey?: string;
}) => {
  const state = premiumState(billing), popup = Boolean(popupKey);
  const owed = details?.owed;
  // After a failed payment, these are beside what they're for instead of beside the card.
  const changeCard = showRow && state.kind !== "offer" && state.kind !== "failed" ? (
    <>
      {(owed || !details) && <p>{cardUse(details)}</p>}
      <div class="actions"><ChangeCard popup={popup} details={details} /><BillLinks billing={billing!} details={details} /></div>
    </>
  ) : null;
  return (
    <Layout site={site} title="Account | Llama" popup={popupKey && (
      <PayPopup
        stripeKey={popupKey} title="Change card"
        // The total of the bills that the form sends, because those are all that may be charged.
        button={owed ? `Save card and pay ${money(owed.amount, owed.currency)}` : "Save card"}
        busy={owed ? "Paying…" : "Saving…"} or={owed ? `or pay ${money(owed.amount, owed.currency)} another way` : undefined}
        problem="Something went wrong while saving your card, so try again, or close this and start over."
      >
        {!details && <p>We can't check what you owe right now, so only your card will change.</p>}
      </PayPopup>
    )}>
      <h1>Account</h1>
      {change && <Changed result={change} />}
      <p>You're signed in as {user.email}.</p>
      <section class="membership">
        <h2>Membership</h2>
        {!showRow ? <p>We can't show your membership right now. Check again in a minute.</p>
          : state.kind === "offer" ? <NoSubscription billing={billing} selling={selling} /> : (
            <Subscription billing={billing!} kind={state.kind} details={details} popup={popup} />
          )}
      </section>
      {billing && details !== undefined && <CardAndReceipts billing={billing} details={details} changeCard={changeCard} />}
    </Layout>
  );
};

const CardAndReceipts = ({ billing, details, changeCard }: {
  billing: Billing; details: MembershipDetails | null;
  /** The way to change the card, if that belongs here. */
  changeCard: Child;
}) => {
  if (!details) {
    return (
      <section class="membership">
        <h2>Card and receipts</h2>
        <p>We can't show your card and receipts right now. Try again in a minute.</p>
        {changeCard}
      </section>
    );
  }
  const { card, receipts } = details;
  const { timeZone } = COUNTRIES[billing.country];
  return (
    <>
      {(card || changeCard) && <section class="membership"><h2>Card</h2>{card && <p>{card}</p>}{changeCard}</section>}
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

/** Says what switching will do and what it costs. Nothing changes until they press the button. */
export const SwitchPage = ({ site, billing, quote, changed }: {
  site: Site; billing: Billing; quote: SwitchQuote;
  /** Whether they pressed the button on a page that was out of date. */
  changed: boolean;
}) => {
  const { to, at, dueNow, amount } = quote;
  const { lead, more, button } = whatSwitches(quote, (ms) => localDate(ms, COUNTRIES[billing.country].timeZone));
  return (
    <Layout site={site} title={`Switch to ${to} | Llama`}>
      <h1>Switch to {to}?</h1>
      {changed && (
        <Problem>The details have been updated since you opened this page, so nothing was changed. Check them below, then try again.</Problem>
      )}
      <p class="lead">{lead}</p>
      {more.map((text) => <p>{text}</p>)}
      <form class="actions" method="post" action="/account/switch">
        {Object.entries({ to, at, dueNow, amount }).map(([name, value]) => <input type="hidden" name={name} value={String(value)} />)}
        <button class="button">{button}</button>
        <a class="button quiet" href="/account">Keep {billing.plan}</a>
      </form>
    </Layout>
  );
};

/** What a switch does, when, and what is charged. */
function whatSwitches(
  { to, when, amount, currency, dueNow, credit, creditLeft, startsAt }: SwitchQuote, day: (ms: number) => string,
): { lead: string; more: string[]; button: string } {
  const price = money(amount, currency), starts = day(startsAt);
  if (when === "trial") {
    return {
      lead: `Nothing is charged today. Your first charge is ${price} on ${starts}, when your trial ends.`,
      more: [`You'll change to the ${to} plan now, and keep the rest of your trial.`], button: `Switch to ${to}`,
    };
  }
  if (when === "period_end") {
    return {
      lead: `You'll stay on the yearly plan until ${starts}, then pay ${priceOf(to, amount, currency)}.`,
      more: [`Nothing is charged today. Your first monthly charge is ${price} on ${starts}.`], button: `Switch on ${starts}`,
    };
  }
  const other = Math.max(amount - credit, 0) - dueNow, left = money(creditLeft, currency);
  const less = [
    ...(credit > 0 ? [`${money(credit, currency)} for the rest of this month`] : []),
    ...(other > 0 ? [`${money(other, currency)} of other credit`] : []),
  ].join(" and ");
  const today = dueNow > 0 ? `You'll pay ${money(dueNow, currency)} today` : "Nothing is charged today";
  return {
    lead: `${today}: ${price} for a year from today${less && `, less ${less}`}.`,
    more: [
      // "If you switch today" keeps the date true for someone who presses the button after midnight.
      `Your yearly plan starts straight away. ${creditLeft >= amount ? `You'll have ${left} of credit left, which covers the next year too.`
        : `If you switch today, your next charge is ${money(amount - creditLeft, currency)} on ${day(yearAfter(startsAt))}${
          creditLeft > 0 ? `: ${price} less ${left} of credit left over` : ""}.`}`,
    ],
    button: dueNow > 0 ? `Pay ${money(dueNow, currency)} and switch` : "Switch to yearly",
  };
}

/** Why someone can't switch plan for now. */
export const NoSwitchPage = ({ site, why }: { site: Site; why: "due" | "several" }) => (
  <Layout site={site} title="Switch plan | Llama">
    <h1>Switch plan</h1>
    <p>{why === "due" ? BILL_DUE
      : "You have more than one subscription, so you can't switch plan. Cancel Premium first, then choose the plan you want."}</p>
    <div class="actions">
      <a class="button" href="/account">Back to Account</a>
      {why === "several" && <a class="button quiet" href="/account/cancel">Cancel Premium</a>}
    </div>
  </Layout>
);

/** For someone who never had Premium, or no longer does. */
const NoSubscription = ({ billing, selling }: { billing: Billing | null; selling: boolean }) => {
  // A date still to come is when it was set to end before something else ended it, so when it did isn't known.
  const ended = billing?.cancelAt && billing.cancelAt <= Date.now()
    ? ` ${localDate(billing.cancelAt, COUNTRIES[billing.country].timeZone)}` : "";
  return (
    <>
      <p class="lead">{billing?.status === "canceled" ? `Premium ended${ended}.` : "You're on the free plan."}</p>
      <p><a class="button" href="/premium">{selling ? "Get Premium" : "About Premium"}</a></p>
    </>
  );
};

/** What comes after a date, to go after "then": the price if it's known, else the plan. */
const startsNext = (plan: PlanName | null, amount: number | null, currency: string | null): string | null =>
  priceOf(plan, amount, currency) ?? (plan && `the ${plan} plan starts`);

/** What a subscriber has and what happens next, all as Stripe reported it, or as much of it as is known. */
const Subscription = ({ billing, kind, details, popup }: {
  billing: Billing; kind: Exclude<PremiumState["kind"], "offer">; details?: MembershipDetails | null;
  /** Whether the pop-up that changes their card is on the page. */
  popup: boolean;
}) => {
  const billDue = details?.billDue ?? false;
  const { status, plan, amount, currency, currentPeriodEnd, cancelAt, nextPlan, nextAmount, nextChangeAt } = billing;
  const day = (ms: number) => localDate(ms, COUNTRIES[billing.country].timeZone);
  const price = priceOf(plan, amount, currency);
  const then = startsNext(plan, amount, currency);
  const settled = kind === "trial" || kind === "active";
  const other = settled && plan ? (plan === "monthly" ? "yearly" : "monthly") : null;
  const saving = other === "yearly" && !billDue ? yearlySaving(amount, currency) : null;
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
      <>
        <Problem>We couldn't take your payment. Change your card to {givesPremium(status) ? "keep Premium" : "get Premium back"}.</Problem>
        <p>{cardUse(details)}</p>
      </>
    ),
  };
  return (
    <>
      {about[kind]()}
      <div class="actions">
        {kind === "ending" && <form method="post" action="/account/keep"><button class="button">Keep Premium</button></form>}
        {kind === "failed" && <><ChangeCard popup={popup} details={details} loud /><BillLinks billing={billing} details={details} /></>}
        {other && !billDue && <a class="button quiet" href={`/account/switch?to=${other}`}>Switch to {other}</a>}
        {kind === "switching" && (
          <form method="post" action="/account/keep-yearly"><button class="button quiet">Keep {plan ?? "my plan"}</button></form>
        )}
        {kind !== "ending" && <a class="button quiet" href="/account/cancel">Cancel Premium</a>}
      </div>
      {other && billDue && <p>{BILL_DUE}</p>}
      {saving !== null && <p>Switching to yearly saves you {money(saving, currency!)} a year.</p>}
    </>
  );
};
