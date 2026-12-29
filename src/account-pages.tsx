import type { Child } from "hono/jsx";
import { Mark } from "./art";
import type { User } from "./auth";
import { type Billing, givesPremium, isLive } from "./billing";
import { COUNTRIES, type PlanName } from "./config";
import { money, PLAN_NAMES, priceOf, yearlySaving } from "./countries";
import { localDate, localFullDate, yearAfter } from "./dates";
import { CardLogo, Download } from "./icons";
import { billsShown, type Card, type Ending, endingsShown, type MembershipDetails, type Said } from "./membership";
import { Layout, Problem, SignOut, type Site } from "./pages";
import { type PremiumState, premiumState } from "./premium";
import { PayPopup } from "./premium-pages";
import type { SwitchQuote } from "./switching";

const UNKNOWN = "We couldn't check if that went through. Check again in a minute.";
const FAILED = "That didn't work. Nothing has changed.";
const BILL_DUE = "You can switch plan once your latest payment goes through.";

const dayOf = ({ country }: Billing) => (ms: number) => localDate(ms, COUNTRIES[country].timeZone);

/** What a switch has done, if their row shows it. If it doesn't, only that it was accepted is known. */
function switched(to: PlanName, billing: Billing | null): string {
  // An ended subscription can keep its plan and dates.
  if (billing && isLive(billing.status)) {
    const { plan, nextPlan, nextChangeAt } = billing;
    if (nextPlan === to && nextChangeAt !== null) return `You'll move to the ${to} plan on ${dayOf(billing)(nextChangeAt)}.`;
    if (plan === to && nextPlan === null) return `You're on the ${to} plan.`;
  }
  return `Your switch to the ${to} plan is saved.`;
}

/** What to say after someone has tried to change their membership. */
const CHANGES: Record<Said, { worked: boolean; text: Child | ((billing: Billing | null) => string) }> = {
  // Nobody on a trial has been charged before.
  cancelled: { worked: true, text: (billing) => `Premium cancelled. You won't be charged${billing?.status === "trialing" ? "" : " again"}.` },
  kept: { worked: true, text: "You're keeping Premium." },
  unchanged: { worked: true, text: "There was nothing to change." },
  "not-cancelled": { worked: false, text: FAILED },
  "not-kept": { worked: false, text: FAILED },
  "switch-removed": { worked: false, text: "We couldn't cancel Premium, but your plan change was called off. Try again in a minute." },
  // The membership below can look cancelled then, if the other one doesn't give Premium. So the way to try again is here.
  "partly-cancelled": {
    worked: false, text: <>Not everything is cancelled, so you could still be charged. <a href="/account/cancel">Cancel the rest</a></>,
  },
  "cancel-unknown": { worked: false, text: UNKNOWN },
  "keep-unknown": { worked: false, text: UNKNOWN },
  "switched-monthly": { worked: true, text: (billing) => switched("monthly", billing) },
  "switched-yearly": { worked: true, text: (billing) => switched("yearly", billing) },
  "switch-unknown-monthly": { worked: false, text: UNKNOWN },
  "switch-unknown-yearly": { worked: false, text: UNKNOWN },
  "not-switched-monthly": { worked: false, text: FAILED },
  "not-switched-yearly": { worked: false, text: FAILED },
  "set-to-end": { worked: false, text: "You've cancelled Premium, so you can't switch plan. Choose Keep Premium first." },
  declined: { worked: false, text: "Your card was declined, so nothing has changed. Change your card, then switch again." },
  approve: { worked: false, text: "Nothing has changed. Your bank needs to approve this payment, which you can't do here yet." },
  "kept-plan": { worked: true, text: (billing) => `You're staying on ${billing?.plan ? `the ${billing.plan}` : "your"} plan.` },
  "not-kept-plan": { worked: false, text: FAILED },
  "keep-plan-unknown": { worked: false, text: UNKNOWN },
  "card-changed": { worked: true, text: "Card changed." },
  "card-paid": { worked: true, text: "Card changed and payment made." },
  "card-partly-paid": { worked: false, text: "Card changed and a payment made, but another is still due." },
  "card-owing": { worked: true, text: "Card changed, but a payment is still due." },
  "card-replaced": { worked: true, text: "You've added a newer card since then, so nothing has changed." },
  "card-amount-changed": { worked: false, text: "What you owe has changed. Check it below, then change your card." },
  "card-nothing-owed": { worked: true, text: "You don't owe anything now, so your card wasn't changed." },
  "card-not-changed": { worked: false, text: "Your card wasn't changed. Try again in a minute." },
  "card-declined": {
    worked: false, text: "Card changed, but we couldn't charge it, so your payment is still due. Try another card.",
  },
  // It may be the card or the payment that isn't known. Both are read again for the page.
  "card-unknown": {
    worked: false, text: "We couldn't check if that went through. Check your card and plan in a minute, and try again if they're wrong.",
  },
  "card-not-opened": { worked: false, text: "We couldn't open the card form. Try again in a minute." },
  "still-on": { worked: false, text: "We couldn't cancel Premium. Try again in a minute." },
};

const Changed = ({ result, billing }: { result: Said; billing: Billing | null }) => {
  const { worked, text } = CHANGES[result], said = typeof text === "function" ? text(billing) : text;
  return worked ? <p class="notice" role="status">{said}</p> : <Problem>{said}</Problem>;
};

/** What a new card will be charged, said before they enter it. Only what is said on the page is ever charged. */
function cardUse(details: MembershipDetails | null | undefined): string {
  if (!details) return "We can't check what you owe right now. You won't be charged when you change your card.";
  const { owed } = details;
  return owed ? `You owe ${money(owed.amount, owed.currency)}. Change your card to pay it.`
    : "You won't be charged when you change your card.";
}

/** The same after a failed payment, with what it means for their Premium. */
function paymentFailed(status: string | null, owed: MembershipDetails["owed"] | undefined): string {
  const hasPremium = givesPremium(status), off = hasPremium ? "" : ", so Premium is off";
  if (!owed) return `We couldn't take your payment${off}. Change your card to ${hasPremium ? "keep Premium" : "get it back"}.`;
  const amount = money(owed.amount, owed.currency), { length: count } = owed.bills;
  return `We couldn't take your ${count === 1 ? `${amount} payment` : `${count} payments, ${amount} in total`}${off}. Change your card and we'll try again.`;
}

/** public/pay.js opens the pop-up for it, if there is one. If not, it leads to Stripe's own page. */
const ChangeCard = ({ popup, details, loud }: { popup: boolean; details: MembershipDetails | null | undefined; loud?: boolean }) => (
  <form method="post" action="/account/card" data-pay={popup || undefined}>
    <input type="hidden" name="owed" value={billsShown(details ? details.owed?.bills ?? [] : null)} />
    <button class={loud ? "button small" : "button quiet small"}>Change card</button>
  </form>
);

/** The way to each open bill at Stripe, to approve it or to pay it with another card. */
const BillLinks = ({ billing, details }: { billing: Billing; details: MembershipDetails | null | undefined }) => {
  const bills = details?.owed?.bills ?? [];
  return (
    <>{bills.map(({ url, amount, date }) => url && (
      <a class="button quiet small" href={url}>
        {bills.length === 1 ? "Approve or pay this bill"
          : `Approve or pay the ${money(amount, details!.owed!.currency)} bill from ${dayOf(billing)(date)}`}
      </a>
    ))}</>
  );
};

/** Whether a payment has failed. One that is paused isn't waiting for a payment, so nothing blames one. */
const hasFailed = (billing: Billing): boolean => premiumState(billing).kind === "failed" && billing.status !== "paused";

/** The word that sums up where they stand, and its colour. */
function tagFor(billing: Billing | null, { kind }: PremiumState): { text: string; colour: "good" | "bad" | "off" } {
  if (billing?.status === "paused") return { text: "Paused", colour: "off" };
  switch (kind) {
    case "offer": return { text: billing?.status === "canceled" ? "Ended" : "Not active", colour: "off" };
    case "failed": return { text: "Payment failed", colour: "bad" };
    case "ending": return { text: "Cancelled", colour: "off" };
    default: return { text: billing!.status === "trialing" ? "Free trial" : "Active", colour: "good" };
  }
}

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
  const owed = details?.owed, tag = tagFor(billing, state);
  // After a failed payment, the way to change the card is beside what it's for instead of beside the card.
  const cardHere = showRow && state.kind !== "offer" && !hasFailed(billing!);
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
      <div class="who">
        <span class="avatar" aria-hidden="true">{[...user.email][0].toUpperCase()}</span>
        <div><h1>Account</h1><p>{user.email}</p></div>
        <SignOut user={user} />
      </div>
      {change && <Changed result={change} billing={billing} />}
      <div class="panels">
        <section class="panel panel-premium">
          <div class="panel-top"><Mark /><h2>Premium</h2>{showRow && <span class={`status ${tag.colour}`}>{tag.text}</span>}</div>
          {!showRow ? <div class="panel-body"><p>We can't show your membership right now. Check again in a minute.</p></div>
            : state.kind === "offer" ? <NoSubscription billing={billing} selling={selling} /> : (
              <Subscription billing={billing!} kind={state.kind} details={details} popup={popup} />
            )}
        </section>
        <section class="panel">
          <div class="panel-top"><h2>Card</h2></div>
          <div class="panel-body">
            {state.kind === "offer" ? <p>No card in use.</p>
              : !details ? <p>We can't show your card right now.</p>
              : details.card ? <CardInUse card={details.card} /> : <p>No card found.</p>}
            {cardHere && (owed || !details) && <p>{cardUse(details)}</p>}
          </div>
          {cardHere && (
            <div class="panel-actions"><ChangeCard popup={popup} details={details} /><BillLinks billing={billing!} details={details} /></div>
          )}
        </section>
        <section class="panel panel-wide">
          <div class="panel-top"><h2>Receipts</h2></div>
          {details?.receipts.length ? <Receipts receipts={details.receipts} timeZone={COUNTRIES[billing!.country].timeZone} />
            : <div class="panel-body"><p>{details === null ? "We can't show your receipts right now." : "No receipts yet."}</p></div>}
        </section>
      </div>
    </Layout>
  );
};

const CardInUse = ({ card: { brand, name, last4, expires } }: { card: Card }) => (
  <div class="card-in-use">
    <CardLogo brand={brand} name={last4 === null ? undefined : name} />
    <div>
      <strong>{last4 === null ? name : <><span aria-hidden="true">••••</span> <span class="unseen">ending in</span> {last4}</>}</strong>
      {expires && <>{" "}<span>Expires {expires}</span></>}
    </div>
  </div>
);

const Receipts = ({ receipts, timeZone }: { receipts: MembershipDetails["receipts"]; timeZone: string }) => (
  // On a phone each row is laid out as two lines, and then some browsers forget that it's a table unless they're told.
  <table class="receipts" role="table">
    <thead role="rowgroup">
      <tr role="row">
        {["Date", "For", "Amount"].map((name) => <th role="columnheader">{name}</th>)}
        <th role="columnheader"><span class="unseen">Receipt</span></th>
      </tr>
    </thead>
    <tbody role="rowgroup">
      {receipts.map(({ date, what, amount, currency, url }) => {
        const day = localFullDate(date, timeZone);
        return (
          <tr role="row">
            <td role="cell">{day}</td><td role="cell">{what}</td><td role="cell">{money(amount, currency)}</td>
            <td role="cell"><a href={url}><Download />Download <span class="unseen">{what} receipt for {day}</span></a></td>
          </tr>
        );
      })}
    </tbody>
  </table>
);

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
      {changed && <Problem>What happens when you cancel has changed. Check it below, then try again.</Problem>}
      {main && <p class="lead">{whatEnds(main, billing)}</p>}
      {others.map(({ ends }) => (
        <p>
          You {main ? "also have" : "have"} another subscription. It {ends === "today" ? "ends today" : "won't renew"}, and
          you won't be charged for it again.
        </p>
      ))}
      {main && billing.nextPlan && <p>You won't move to the {billing.nextPlan} plan.</p>}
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
  if (ending.ends === "today") {
    if (ending.why === "due") return "Your next payment hasn't been taken yet, so Premium ends today and you won't be charged.";
    if (ending.status === "paused") return "Your subscription ends today. You won't be charged again.";
    // Someone who is unpaid has already lost Premium.
    return `We couldn't take your last payment, so ${givesPremium(ending.status) ? "Premium" : "your subscription"} ends today. We won't try your card again.`;
  }
  const { currentPeriodEnd } = billing, trial = ending.status === "trialing";
  const until = currentPeriodEnd !== null ? dayOf(billing)(currentPeriodEnd) : trial ? "your trial ends" : "the end of the time you've paid for";
  return `You'll keep Premium until ${until}. You won't be charged${trial ? "" : " again"}.`;
}

/** Says what switching will do and what it costs. Nothing changes until they press the button. */
export const SwitchPage = ({ site, billing, quote, changed }: {
  site: Site; billing: Billing; quote: SwitchQuote;
  /** Whether they pressed the button on a page that was out of date. */
  changed: boolean;
}) => {
  const { to, at, when, dueNow, amount, currency, startsAt } = quote, day = dayOf(billing);
  return (
    <Layout site={site} title={`Switch to ${to} | Llama`}>
      <h1>Switch to {to}</h1>
      {changed && <Problem>The details below have changed, so we didn't switch your plan. Check them, then try again.</Problem>}
      {when === "now" ? <PaidSwitch quote={quote} day={day} /> : (
        <p class="lead">
          {when === "trial" ? `You'll pay ${priceOf(to, amount, currency)} when your trial ends on ${day(startsAt)}.`
            : `Your yearly plan runs until ${day(startsAt)}. After that, you'll pay ${priceOf(to, amount, currency)}.`}
        </p>
      )}
      <form class="actions" method="post" action="/account/switch">
        {Object.entries({ to, at, dueNow, amount }).map(([name, value]) => <input type="hidden" name={name} value={String(value)} />)}
        <button class="button">{dueNow > 0 ? `Pay ${money(dueNow, currency)}` : `Switch to ${to}`}</button>
        <a class="button quiet" href="/account">Keep {billing.plan}</a>
      </form>
    </Layout>
  );
};

/** What is paid today for a year that starts now, as rows that add up, and what is paid after it. */
const PaidSwitch = ({ quote, day }: { quote: SwitchQuote; day: (ms: number) => string }) => {
  const { amount, currency, dueNow, credit, accountCredit, creditLeft, startsAt } = quote;
  const Row = ({ name, off, value }: { name: string; off?: boolean; value: number }) => (
    <div><dt>{name}</dt><dd>{off && "−"}{money(value, currency)}</dd></div>
  );
  return (
    <>
      <dl class="sums">
        <Row name="Yearly plan" value={amount} />
        {credit > 0 && <Row name="Unused days on your monthly plan" off value={credit} />}
        {accountCredit > 0 && <Row name="Account credit" off value={accountCredit} />}
        {creditLeft > 0 && <Row name="Kept as account credit" value={creditLeft} />}
        <Row name="Pay today" value={dueNow} />
      </dl>
      <p>{creditLeft >= amount ? "That credit covers the next year too."
        : `Your next payment is ${money(amount - creditLeft, currency)} on ${day(yearAfter(startsAt))}${
          creditLeft > 0 ? ", after that credit" : ""}.`}</p>
    </>
  );
};

/** Why someone can't switch plan for now. */
export const NoSwitchPage = ({ site, why }: { site: Site; why: "due" | "several" }) => (
  <Layout site={site} title="Switch plan | Llama">
    <h1>Switch plan</h1>
    <p>{why === "due" ? BILL_DUE
      : "You have more than one subscription, so you can't switch plan. Cancel Premium first, then choose a plan."}</p>
    <div class="actions">
      <a class="button" href="/account">Back to Account</a>
      {why === "several" && <a class="button quiet" href="/account/cancel">Cancel Premium</a>}
    </div>
  </Layout>
);

/** For someone who never had Premium, or no longer does. */
const NoSubscription = ({ billing, selling }: { billing: Billing | null; selling: boolean }) => {
  // A date still to come is when it was set to end before something else ended it, so when it did isn't known.
  const ended = billing?.status === "canceled" && billing.cancelAt !== null && billing.cancelAt <= Date.now() ? billing.cancelAt : null;
  return (
    <>
      <div class="panel-body">
        {ended === null ? <p class="lead">You're on the free plan.</p>
          : <dl class="facts"><Fact name="Premium ended" value={dayOf(billing!)(ended)} /></dl>}
      </div>
      <div class="panel-actions"><a class="button" href="/premium">{selling ? "Get Premium" : "About Premium"}</a></div>
    </>
  );
};

/** One thing about their membership, with anything to add in smaller words. */
const Fact = ({ name, value, more }: { name: string; value: string | null; more?: string | null }) => (
  <div><dt>{name}</dt><dd>{value ?? "Not known"}{more && <>{" "}<small>{more}</small></>}</dd></div>
);

/** What the next payment comes to, if that's known and isn't the price of the plan it's for. */
function otherAmount(price: number | null, currency: string | null, details: MembershipDetails | null | undefined): string | null {
  // A bill that is still to be paid can use the balance first.
  if (price === null || !currency || !details?.balance || details.billDue) return null;
  const { balance } = details, next = money(Math.max(price + balance, 0), currency);
  return balance < 0 ? `${next} after credit` : `${next}, including ${money(balance, currency)} you owe`;
}

/** What a subscriber has and what happens next, all as Stripe reported it, or as much of it as is known. */
const Subscription = ({ billing, kind, details, popup }: {
  billing: Billing; kind: Exclude<PremiumState["kind"], "offer">; details?: MembershipDetails | null;
  /** Whether the pop-up that changes their card is on the page. */
  popup: boolean;
}) => {
  const billDue = details?.billDue ?? false, dueNow = details?.dueNow, failed = hasFailed(billing);
  const { status, plan, amount, currency, currentPeriodEnd, cancelAt, nextPlan, nextAmount, nextChangeAt } = billing;
  const day = dayOf(billing), dayOr = (ms: number | null) => (ms === null ? null : day(ms));
  const trial = status === "trialing", settled = kind === "trial" || kind === "active";
  const other = settled && plan ? (plan === "monthly" ? "yearly" : "monthly") : null;
  const saving = other === "yearly" && !billDue ? yearlySaving(amount, currency) : null;
  // A switch that is waiting usually comes with the next payment, which is then for the new plan. If not, it's for this one.
  const switching = kind === "switching", paysThisFirst = nextChangeAt === null || currentPeriodEnd === null || nextChangeAt > currentPeriodEnd;
  const nextIs = switching && !paysThisFirst ? nextAmount : amount;
  const payment = otherAmount(nextIs, currency, details);
  const nextPrice = priceOf(nextPlan, nextAmount, currency), from = nextChangeAt === null ? null : `from ${day(nextChangeAt)}`;
  return (
    <>
      <div class="panel-body">
        {status === "paused" && <p class="lead">Premium is paused.</p>}
        {failed && (
          <>
            <Problem>{paymentFailed(status, details?.owed)}</Problem>
            {!details?.owed && <p>{cardUse(details)}</p>}
          </>
        )}
        <dl class="facts">
          {/* Its price is only here if they'll pay it again. After a failed payment, what they owe is above. */}
          <Fact
            name="Plan" value={plan && PLAN_NAMES[plan]}
            more={settled || (switching && trial && paysThisFirst) ? priceOf(plan, amount, currency) ?? "Price not known" : null}
          />
          {/* The period has already moved on by then, so its end is a later payment's date. */}
          {dueNow ? <Fact name="Next payment" value="Due now" more={money(dueNow.amount, dueNow.currency)} />
            // The day of a switch is with the next plan, so it isn't said twice unless there's an amount to go with it.
            : (settled || (switching && (payment || (trial && nextChangeAt !== currentPeriodEnd)))) && (
              <Fact name={trial ? "First payment" : "Next payment"} value={dayOr(currentPeriodEnd)} more={payment} />
            )}
          {kind === "ending" && <Fact name="Premium ends" value={day(cancelAt!)} />}
          {switching && (
            <Fact
              name="Next plan" value={nextPlan && PLAN_NAMES[nextPlan]}
              more={nextPrice ? [nextPrice, from].filter(Boolean).join(" ") : from && `F${from.slice(1)}`}
            />
          )}
        </dl>
        {saving !== null && <p>Yearly saves you {money(saving, currency!)} a year.</p>}
        {other && billDue && <p>{BILL_DUE}</p>}
      </div>
      <div class="panel-actions">
        {kind === "ending" && <form method="post" action="/account/keep"><button class="button small">Keep Premium</button></form>}
        {failed && <><ChangeCard popup={popup} details={details} loud /><BillLinks billing={billing} details={details} /></>}
        {other && !billDue && <a class="button quiet small" href={`/account/switch?to=${other}`}>Switch to {other}</a>}
        {switching && (
          <form method="post" action="/account/keep-yearly"><button class="button quiet small">Keep {plan ?? "my plan"}</button></form>
        )}
        {kind !== "ending" && <a href="/account/cancel">Cancel Premium</a>}
      </div>
    </>
  );
};
