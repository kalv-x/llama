import type { Child } from "hono/jsx";
import { Mark } from "./art";
import type { User } from "./auth";
import { type Billing, givesPremium, isLive } from "./billing";
import { COUNTRIES, DAY, type PlanName } from "./config";
import { money, PLAN_NAMES, priceOf, yearlySaving } from "./countries";
import { localDate, localFullDate, yearAfter } from "./dates";
import { CardLogo, Tick } from "./icons";
import { billsShown, type Cancelling, cancellingShown, type Ending, type MembershipDetails, type Said, type SwitchPayment } from "./membership";
import { Layout, Problem, SignOut, type Site } from "./pages";
import { type PremiumState, premiumState } from "./premium";
import { PayPopup } from "./premium-pages";
import { type SavedCard, titleOf } from "./saved-cards";
import type { SwitchQuote } from "./switching";

const UNKNOWN = "We couldn't check if that went through. Check again in a minute.";
const FAILED = "That didn't work. Nothing has changed.";
const BILL_DUE = "You can switch plan once your latest payment goes through.", OWING = "You can switch plan once you've paid what you owe.";

const dayOf = ({ country }: Billing) => (ms: number) => localDate(ms, COUNTRIES[country].timeZone);

/** What a switch has done, if their row shows that it has happened. If it's still to come, the day is said with the plan. */
const switched = (to: PlanName, billing: Billing | null): string =>
  // An ended subscription can keep its plan.
  (billing && isLive(billing.status) && billing.plan === to && billing.nextPlan === null
    ? `You're on the ${to} plan.` : `Your switch to the ${to} plan is saved.`);

/** Whether a switch to yearly took any money, and what from. Null if there's nothing certain to say. */
const whatWasPaid = (payment: SwitchPayment | null | undefined, billing: Billing | null): Child => {
  if (billing?.status === "trialing") return "You haven't been charged. You'll pay when your trial ends.";
  if (!payment) return null;
  if (!payment.receipt) return "Your credit covered it, so you weren't charged.";
  return (
    <>
      You paid {money(payment.amount, payment.currency)}{payment.card && ` with ${yours(payment.card)}`}.{" "}
      <a href={payment.receipt}>Download receipt</a>
    </>
  );
};

/** What a card is called in a sentence. Link isn't a card, so it isn't "your Link". */
const yours = (card: SavedCard): string =>
  (card.last4 === null ? card.name : `your ${titleOf({ ...card, name: card.name === "Card" ? "card" : card.name })}`);

/** Nobody on a trial has been charged before. */
const notCharged = (billing: Billing | null) => `You won't be charged${billing?.status === "trialing" ? "" : " again"}.`;

/** What to say after someone has tried to change their membership or their cards. `removed` is what a card that's gone was called. */
const CHANGES: Record<Said, { worked: boolean; text: Child | ((billing: Billing | null, chargesOver: boolean, removed?: string | null) => string) }> = {
  // While Premium runs on, what is below says that they won't be charged. Either way, only if that's certain.
  cancelled: {
    worked: true,
    text: (billing, chargesOver) =>
      (premiumState(billing).kind === "ending" || !chargesOver ? "Premium cancelled." : `Premium cancelled. ${notCharged(billing)}`),
  },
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
  declined: { worked: false, text: "Your card was declined, so nothing has changed. Use another card, then switch again." },
  "no-card": { worked: false, text: "There's no card on your account, so nothing has changed. Add a card, then switch again." },
  approve: { worked: false, text: "Nothing has changed. Your bank needs to approve this payment, which you can't do here yet." },
  "kept-plan": { worked: true, text: (billing) => `You're staying on ${billing?.plan ? `the ${billing.plan}` : "your"} plan.` },
  "not-kept-plan": { worked: false, text: FAILED },
  "keep-plan-unknown": { worked: false, text: UNKNOWN },
  "card-changed": { worked: true, text: "Card changed." },
  "card-paid": { worked: true, text: "Card changed and payment made." },
  "card-partly-paid": { worked: false, text: "Card changed and a payment made, but another is still due." },
  "card-owing": { worked: true, text: "Card changed, but a payment is still due." },
  "card-replaced": { worked: true, text: "You've changed your card since then, so we left it as it is." },
  "card-amount-changed": { worked: false, text: "What you owe has changed. Check it below, then choose your card again." },
  "card-nothing-owed": { worked: true, text: "You don't owe anything now, so your card wasn't changed." },
  "card-not-changed": { worked: false, text: "Your card wasn't changed. Try again in a minute." },
  "card-declined": {
    worked: false, text: "Card changed, but we couldn't charge it, so your payment is still due. Try another card.",
  },
  // It may be the card or the payment that isn't known. Both are read again for the page.
  "card-unknown": {
    worked: false, text: "We couldn't check if that went through. Check your card and plan in a minute, and try again if they're wrong.",
  },
  "card-unusable": { worked: false, text: "You can't use that card, so nothing has changed." },
  "card-removed": { worked: true, text: (_billing, _chargesOver, removed) => `${removed} removed.` },
  "card-in-use": { worked: false, text: "You can't remove the card that pays for Premium. Use another card first." },
  "card-not-removed": { worked: false, text: FAILED },
  "card-removal-unknown": { worked: false, text: UNKNOWN },
  "card-not-opened": { worked: false, text: "We couldn't open the card form. Try again in a minute." },
  "still-on": { worked: false, text: "We couldn't cancel Premium. Try again in a minute." },
};

const Changed = ({ result, billing, chargesOver, removed, payment }: {
  result: Said; billing: Billing | null; chargesOver: boolean; removed?: string | null; payment?: SwitchPayment | null;
}) => {
  const { worked, text } = CHANGES[result], said = typeof text === "function" ? text(billing, chargesOver, removed) : text;
  const paid = result === "switched-yearly" && whatWasPaid(payment, billing);
  if (paid) return <div class="notice done" role="status"><Tick /><div><p class="done-title">{said}</p><p>{paid}</p></div></div>;
  return worked ? <p class="notice" role="status">{said}</p> : <Problem>{said}</Problem>;
};

/** What someone can press on the page to pay with another card. */
const anotherCard = (details: MembershipDetails | null | undefined): string =>
  (details?.saved.some((card) => !card.expired) ? "Add a new card or use a saved one" : "Add a new card");

/** Said beside the button that adds a card. The pop-up says it too, but not everyone sees that. */
const WILL_USE = "The card you add will be the one in use.";

/** Whether a new card has anything to do after a failed payment. It hasn't if Premium is off and there's nothing left to pay. */
const hasUse = ({ status }: Billing, details: MembershipDetails | null | undefined): boolean =>
  givesPremium(status) || !details || details.owed !== null || details.dueNow !== null;

/** How to put a failed payment right, and what it means for their Premium. Only what is said on the page is ever charged. */
function howToFix({ status, plan }: Billing, details: MembershipDetails | null | undefined): string {
  const hasPremium = givesPremium(status), owed = details?.owed;
  if (!owed) {
    if (!hasPremium) {
      // Without a bill to pay, a new card doesn't bring Premium back.
      return !details ? "Premium is off. We can't check what you owe right now. Try again in a minute. You won't be charged when you add a card."
        : details.dueNow ? `Premium is off. ${anotherCard(details)} before your next payment is taken.`
        : "Premium is off, and there's no bill to pay. To get it back, cancel Premium below, then subscribe again.";
    }
    return [
      `${anotherCard(details)} to keep Premium.`,
      !details ? "We can't check what you owe right now, so you won't be charged when you do."
        // The new card may be charged within the hour.
        : details.dueNow ? "" : "You won't be charged when you do.",
    ].filter(Boolean).join(" ");
  }
  const { length: count } = owed.bills;
  const what = count === 1 ? `your ${plan ? `${plan} plan` : "plan"}` : `${count} payments`;
  return `You owe ${money(owed.amount, owed.currency)} for ${what}${hasPremium ? "" : ", so Premium is off"}.`
    + ` ${anotherCard(details)} to pay ${count === 1 ? "it" : "them"} and ${hasPremium ? "keep Premium" : "get Premium back"}.`;
}

/** public/pay.js opens the pop-up for it, if there is one. If not, it leads to Stripe's own page. */
const AddCard = ({ popup, details, urgent }: { popup: boolean; details: MembershipDetails | null | undefined; urgent?: boolean }) => (
  <form method="post" action="/account/card" data-pay={popup || undefined}>
    <input type="hidden" name="owed" value={billsShown(details ? details.owed?.bills ?? [] : null)} />
    <button class={urgent ? "button" : "button pale"}>Add a new card</button>
  </form>
);

/** Their cards, the one they pay with first. */
const Cards = ({ details: { card, saved, owed }, canUse, canRemove }: {
  details: MembershipDetails; /** Whether there's a membership to pay for. */ canUse: boolean; canRemove: boolean;
}) => (
  // Safari forgets that it's a list without its bullets, unless it's told.
  <ul role="list" class="account-cards">
    {card && <CardRow card={card}><span class="in-use">In use</span></CardRow>}
    {saved.map((other) => (
      <CardRow card={other}>
        {canRemove && (
          <form method="post" action="/account/card/remove">
            <input type="hidden" name="card" value={other.id} />
            <button class="link">Remove<span class="unseen"> {titleOf(other)}</span></button>
          </form>
        )}
        {canUse && !other.expired && (
          <form method="post" action="/account/card/use">
            <input type="hidden" name="card" value={other.id} />
            <input type="hidden" name="owed" value={billsShown(owed?.bills ?? [])} />
            {/* The total of those bills, because they're all that may be charged. */}
            <button class="button pale">
              Use this card{owed && ` and pay ${money(owed.amount, owed.currency)}`}<span class="unseen">, {titleOf(other)}</span>
            </button>
          </form>
        )}
      </CardRow>
    ))}
  </ul>
);

const CardRow = ({ card, children }: { card: SavedCard; children?: Child }) => (
  <li>
    <CardLogo brand={card.brand} />
    <p>{titleOf(card)}{card.expires && <>{" "}<span>{card.expired ? "Expired" : "Expires"} {card.expires}</span></>}</p>
    <div>{children}</div>
  </li>
);

/** The way to each open bill at Stripe, to approve it or to pay it with another card. */
const BillLinks = ({ billing, details }: { billing: Billing; details: MembershipDetails | null | undefined }) => {
  const bills = details?.owed?.bills ?? [];
  return (
    <>{bills.map(({ url, amount, date }) => url && (
      <a href={url}>
        {bills.length === 1 ? "Approve or pay this bill"
          : `Approve or pay the ${money(amount, details!.owed!.currency)} bill from ${dayOf(billing)(date)}`}
      </a>
    ))}</>
  );
};

/** Whether a payment has failed. One that is paused isn't waiting for a payment, so nothing blames one. */
const hasFailed = (billing: Billing): boolean => premiumState(billing).kind === "failed" && billing.status !== "paused";

export const AccountPage = ({ site, user, billing, details, change, removed, payment, showRow = true, chargesOver = false, selling, popupKey }: {
  site: Site; user: User; billing: Billing | null;
  /** Null if they can't be shown, and undefined if there are none to ask for. */
  details?: MembershipDetails | null;
  /** How something they have just changed went. */
  change?: Said | null;
  /** What a card that has just been removed was called. */
  removed?: string | null;
  /** What they paid if they have just switched to yearly. Null if that isn't known. */
  payment?: SwitchPayment | null;
  /** False if the row may be from before that change. */
  showRow?: boolean;
  /** Whether it's known that nothing can charge them any more. */
  chargesOver?: boolean;
  /** Whether someone new can buy Premium. */
  selling: boolean;
  /** Stripe's publishable key, if they can change their card in a pop-up on this page. */
  popupKey?: string;
}) => {
  const { kind } = premiumState(billing), popup = Boolean(popupKey), owed = details?.owed;
  const member = kind !== "offer", failed = member && hasFailed(billing!);
  const current = member && showRow, cards = details && (details.card || details.saved.length > 0);
  // After a failed payment, the way to add a card is beside what it's for instead of below the others.
  const canAdd = current && !failed;
  return (
    <Layout site={site} title="Account | Llama" wide popup={popupKey && (
      <PayPopup
        stripeKey={popupKey} title="Add a new card"
        // The total of the bills that the form sends, because those are all that may be charged.
        button={owed ? `Add this card and pay ${money(owed.amount, owed.currency)}` : "Add and use this card"}
        busy={owed ? "Paying…" : "Saving…"} or={owed ? `or pay ${money(owed.amount, owed.currency)} another way` : undefined}
        problem="Something went wrong while saving your card, so try again, or close this and start over." demo={site.demo}
        country={billing!.country}
      >
        {!details && <p>This only changes your card. It doesn't take a payment.</p>}
      </PayPopup>
    )}>
      <div class="account">
        <div class="account-top"><div><h1>Account</h1><p>{user.email}</p></div><SignOut user={user} /></div>
        {change && <Changed result={change} billing={billing} chargesOver={chargesOver} removed={removed} payment={payment} />}
        {!showRow ? (
            // If they've just been told that a change can't be checked, that says when to look again.
            <Highlight title="We can't show your membership right now">{!change?.includes("unknown") && <p>Check again in a minute.</p>}</Highlight>
          )
          : !member ? <NoSubscription billing={billing} selling={selling} />
          : failed ? <FailedPayment billing={billing!} details={details} popup={popup} />
          : <Subscription billing={billing!} kind={kind} details={details} chargesOver={chargesOver} />}
        {/* Someone who has left can still remove the cards they saved. */}
        {(member || details === null || cards) && (
          <section class="account-card" id="cards">
            <h2>Payment cards</h2>
            {cards ? <Cards details={details} canUse={current} canRemove={showRow} />
              : <p>{details ? "There's no card on your account." : "We can't show your cards right now."}</p>}
            {canAdd && <AddCard popup={popup} details={details} />}
            {canAdd && (
              <p>
                {!details ? "You can still add a card. It will be the one in use, and you won't be charged when you add it."
                  : `${owed ? `You owe ${money(owed.amount, owed.currency)}. ${anotherCard(details)} to pay it. ` : ""}${WILL_USE}`}
              </p>
            )}
            {canAdd && owed && <div class="account-bills"><BillLinks billing={billing!} details={details} /></div>}
          </section>
        )}
        {/* Someone who has left keeps their receipts, but has no use for being told that there are none. */}
        {(member || details === null || Boolean(details?.receipts.length)) && (
          <section class="account-receipts">
            <h2>Receipts</h2>
            {details?.receipts.length ? <Receipts receipts={details.receipts} timeZone={COUNTRIES[billing!.country].timeZone} />
              : <p>{details === null ? "We can't show your receipts right now." : "No receipts yet."}</p>}
          </section>
        )}
        {showRow && member && kind !== "ending" && (
          <section class="account-cancel">
            <p>Your trips stay in your account if you cancel.</p><a href="/account/cancel">Cancel Premium</a>
          </section>
        )}
      </div>
    </Layout>
  );
};

/** The one part of the page that stands out: where they stand with Premium, and what to do about it. */
const Highlight = ({ title, owing, children }: { title: string; /** Whether a payment has failed. */ owing?: boolean; children?: Child }) => (
  <section class={owing ? "membership owing" : "membership"}>
    <p class="membership-name"><Mark />Premium</p>
    <h2>{title}</h2>
    {children}
  </section>
);

const Receipts = ({ receipts, timeZone }: { receipts: MembershipDetails["receipts"]; timeZone: string }) => (
  // Each row is laid out by itself, and then some browsers forget that it's a table unless they're told. What the columns
  // are is plain to see, so their names are only for screen readers.
  <table role="table">
    <thead class="unseen" role="rowgroup">
      <tr role="row">{["Date", "For", "Amount", "Receipt"].map((name) => <th role="columnheader">{name}</th>)}</tr>
    </thead>
    <tbody role="rowgroup">
      {receipts.map(({ date, what, amount, currency, url }) => {
        const day = localFullDate(date, timeZone);
        return (
          <tr role="row">
            <td role="cell">{day}</td><td role="cell">{what}</td><td role="cell">{money(amount, currency)}</td>
            <td role="cell"><a href={url}>Download <span class="unseen">{what} receipt for {day}</span></a></td>
          </tr>
        );
      })}
    </tbody>
  </table>
);

/** Says exactly what cancelling will do. Nothing changes until they press the button. */
export const CancelPage = ({ site, billing, cancelling, changed }: {
  site: Site; billing: Billing;
  /** Whatever this page says or goes by must be in cancellingShown too. */
  cancelling: Cancelling;
  /** Whether what it does changed after they opened this page and before they pressed the button. */
  changed: boolean;
}) => {
  const { endings, count, nextPlan } = cancelling;
  return (
    <Layout site={site} title="Cancel Premium | Llama">
      <h1>Cancel Premium?</h1>
      {changed && <Problem>What happens when you cancel has changed. Check it below, then try again.</Problem>}
      {count === 1 ? <p class="lead">{whatEnds(endings[0], dayOf(billing))}</p> : <SeveralEnd cancelling={cancelling} day={dayOf(billing)} />}
      {nextPlan && <p>You won't move to the {nextPlan} plan.</p>}
      <p>Your trips stay in your account.</p>
      <form class="actions" method="post" action="/account/cancel">
        <input type="hidden" name="shown" value={cancellingShown(cancelling)} />
        <button class="button">Cancel Premium</button>
        <a class="button quiet" href="/account">Keep Premium</a>
      </form>
    </Layout>
  );
};

type Day = (ms: number) => string;

/** What happens to someone's only subscription. */
function whatEnds(ending: Ending, day: Day): string {
  const { status, ends, until } = ending;
  if (ends === "period") return `You'll keep Premium until ${day(until)}. You won't be charged${status === "trialing" ? "" : " again"}.`;
  if (status === "paused") return "Your subscription ends today. You won't be charged again.";
  // Someone who is unpaid has already lost Premium.
  if (hasNotPaid(status)) return `We couldn't take your last payment, so ${givesPremium(status) ? "Premium" : "your subscription"} ends today. We won't try your card again.`;
  const { why, promise } = billsDue(ending, "your");
  return [`${why[0].toUpperCase()}${why.slice(1)}, so Premium ends today. ${promise}`, howToKeep(ending, "Premium", day)].filter(Boolean).join(" ");
}

/** What happens to each subscription of someone who has more than one, and to Premium. */
const SeveralEnd = ({ cancelling: { endings, count, premiumUntil }, day }: { cancelling: Cancelling; day: Day }) => (
  <>
    <p class="lead">
      {premiumUntil !== null ? `You'll keep Premium until ${day(premiumUntil)}. ` : endings.some((e) => givesPremium(e.status)) && "Premium ends today. "}
      You won't be charged again.
    </p>
    <p>This cancels {endings.length === count ? count : `${endings.length} of your ${count}`} subscriptions.</p>
    {endings.map((ending) => (
      <p>
        <strong>{ending.plan ? `${PLAN_NAMES[ending.plan]} plan` : "Subscription"}, {ending.ending ? "set to end" : "due to renew"} on {day(ending.until)}.</strong>{" "}
        {whichEnds(ending, day)}
      </p>
    ))}
  </>
);

/** What happens to one of several subscriptions. */
function whichEnds(ending: Ending, day: Day): string {
  const { status, ends } = ending;
  if (ends === "period") return "It won't renew, and you won't be charged for it again.";
  if (status === "paused") return "It ends today, and you won't be charged for it.";
  if (hasNotPaid(status)) return "It ends today, because we couldn't take its last payment. We won't try your card again.";
  const { why, promise } = billsDue(ending, "its");
  return [`It ends today, because ${why}. ${promise}`, howToKeep(ending, "this plan", day)].filter(Boolean).join(" ");
}

const hasNotPaid = (status: string) => status === "past_due" || status === "unpaid";

/** Which bills end a subscription today, though it's active or on trial, and what happens to them. */
function billsDue({ bills }: Ending, whose: "your" | "its"): { why: string; promise: string } {
  const open = bills.filter((bill) => !bill.soon).length, next = `${whose} next payment is about to be taken`;
  const unpaid = (one: string, many: string) => (open === 1 ? `${one} hasn't gone through` : `${open} ${many} haven't gone through`);
  if (open === bills.length) return { why: unpaid("a payment", "payments"), promise: "We won't try your card again." };
  if (open === 0) return { why: next, promise: "You won't be charged for it." };
  return { why: `${next} and ${unpaid("an earlier one", "earlier ones")}`, promise: `You won't be charged for ${open === 1 ? "either" : "any of them"}.` };
}

/**
 * How someone can keep what they've paid for, instead of losing it today. Null if there's no way to tell them: only the
 * bills of the subscription that Llama goes by are on their Account page, and Stripe has to finish a bill before it can be paid.
 */
function howToKeep({ bills, main, ending, until }: Ending, what: string, day: Day): string | null {
  const open = bills.filter((bill) => !bill.soon).length, soon = open < bills.length;
  if (until <= Date.now() || (open > 0 && !main)) return null;
  const pay = `pay ${open === 1 ? "that bill" : "those bills"} in your account`;
  // Someone whose subscription is already set to end has nothing to come back for.
  const how = !soon ? `${pay} ${ending ? "instead" : "first"}`
    : open === 0 ? (ending ? "wait for that payment to go through instead" : "come back to cancel once that payment has gone through")
    : `${pay} and ${ending ? "wait for your next payment to go through" : "come back to cancel once your next payment has gone through"}`;
  return `To keep ${what} until ${day(until)}, ${how}.`;
}

/** Says what switching will do and what it costs. Nothing changes until they press the button. */
export const SwitchPage = ({ site, billing, quote, card, changed }: {
  site: Site; billing: Billing; quote: SwitchQuote;
  /** What will be charged today. Null if they have no card, and undefined if there's nothing to pay or it can't be told. */
  card?: SavedCard | null;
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
      {card && <p>We'll charge {yours(card)}. <a href="/account#cards">Use another card</a></p>}
      {card === null ? (
        <>
          <p>There's no card on your account to pay with. Add one first, then come back to switch.</p>
          <div class="actions">
            <a class="button" href="/account#cards">Add a card</a>
            <a class="button quiet" href="/account">Keep {billing.plan}</a>
          </div>
        </>
      ) : (
        <form class="actions" method="post" action="/account/switch">
          {Object.entries({ to, at, dueNow, amount }).map(([name, value]) => <input type="hidden" name={name} value={String(value)} />)}
          <button class="button">{dueNow > 0 ? `Pay ${money(dueNow, currency)}` : `Switch to ${to}`}</button>
          <a class="button quiet" href="/account">Keep {billing.plan}</a>
        </form>
      )}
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
export const NoSwitchPage = ({ site, why }: { site: Site; why: "due" | "owing" | "several" }) => (
  <Layout site={site} title="Switch plan | Llama">
    <h1>Switch plan</h1>
    <p>{why === "due" ? BILL_DUE : why === "owing" ? OWING
      : "You have more than one subscription, so you can't switch plan. Cancel Premium first, then choose a plan."}</p>
    <div class="actions">
      <a class="button" href="/account">Back to Account</a>
      {why === "several" && <a class="button quiet" href="/account/cancel">Cancel Premium</a>}
    </div>
  </Layout>
);

/** For someone who never had Premium, or no longer does. */
const NoSubscription = ({ billing, selling }: { billing: Billing | null; selling: boolean }) => {
  const over = billing?.status === "canceled";
  // A date still to come is when it was set to end before something else ended it, so when it did isn't known.
  const ended = over && billing.cancelAt !== null && billing.cancelAt <= Date.now() ? billing.cancelAt : null;
  return (
    <section class="membership">
      <h2>{!over ? "You're on the free plan" : ended === null ? "Premium has ended" : `Premium ended on ${dayOf(billing)(ended)}`}</h2>
      {over && <p>You're now on the free plan. Your trips are still in your account.</p>}
      <div class="membership-actions"><a class="button ink" href="/premium">{selling ? "Get Premium" : "About Premium"}</a></div>
    </section>
  );
};

const FailedPayment = ({ billing, details, popup }: {
  billing: Billing; details: MembershipDetails | null | undefined; /** Whether the pop-up that adds a card is on the page. */ popup: boolean;
}) => (
  <Highlight owing title={`We couldn't take your payment${details?.owed && details.owed.bills.length > 1 ? "s" : ""}`}>
    <p>{[howToFix(billing, details), dueNow(details), hasUse(billing, details) && WILL_USE].filter(Boolean).join(" ")}</p>
    <div class="membership-actions"><AddCard urgent popup={popup} details={details} /><BillLinks billing={billing} details={details} /></div>
  </Highlight>
);

/** Said in the hour before Stripe charges a bill it has made. The period has already moved on by then, so its end is a later payment's date. */
const dueNow = (details: MembershipDetails | null | undefined): string | null =>
  (details?.dueNow ? `Your next payment of ${money(details.dueNow.amount, details.dueNow.currency)} is due now.` : null);

/** What a payment will come to, with why if that isn't the price of the plan it's for. Or the credit that covers all of it. */
type ToPay = { amount: string; why: string } | { credit: string };

/** What the next payment will really come to. Null if it isn't known, such as when Stripe can't say whether they have credit. */
function toPay(
  plan: PlanName | null, price: number | null, currency: string | null, details: MembershipDetails | null | undefined,
): ToPay | null {
  if (!plan || price === null || !currency || !details || details.balance === null) return null;
  const { balance, billDue } = details;
  if (balance === 0) return { amount: money(price, currency), why: "" };
  // A bill that is still to be paid can use the balance first.
  if (billDue) return null;
  if (price + balance <= 0) return { credit: money(-balance, currency) };
  const rest = balance < 0 ? `less your ${money(-balance, currency)} credit` : `plus ${money(balance, currency)} you owe from before`;
  return { amount: money(price + balance, currency), why: ` That's ${money(price, currency)} for the ${plan} plan, ${rest}.` };
}

/** When the next payment is and what it comes to, or as much of that as is known. `when` is like "on 5 January". */
function nextPayment(first: boolean, pay: ToPay | null, when: string | null): string {
  const which = first ? "first" : "next";
  if (pay && "credit" in pay) {
    return when ? `You won't pay anything ${when}, because your ${pay.credit} credit covers it.`
      : `Your ${pay.credit} credit covers your ${which} payment. We can't show the date right now.`;
  }
  if (when) return `Your ${which} payment is ${pay ? `${pay.amount} ` : ""}${when}.${pay?.why ?? ""}`;
  return pay ? `Your ${which} payment is ${pay.amount}.${pay.why} We can't show the date right now.` : `We can't show your ${which} payment right now.`;
}

/** Whether Stripe will only charge for part of the next period, or might. The owner can set one to end part way through it. */
function maybePart({ cancelAt, currentPeriodEnd, plan, nextPlan }: Billing): boolean {
  const days = plan === "monthly" && nextPlan !== "yearly" ? 31 : 366;
  return cancelAt !== null && currentPeriodEnd !== null && cancelAt < currentPeriodEnd + days * DAY;
}

/** What happens next to a membership that carries on, and when it ends if that's known. */
const whatIsNext = (billing: Billing, details: MembershipDetails | null | undefined): string =>
  [nextUp(billing, details), billing.cancelAt !== null && `Premium ends on ${dayOf(billing)(billing.cancelAt)}.`].filter(Boolean).join(" ");

function nextUp(billing: Billing, details: MembershipDetails | null | undefined): string {
  const { status, plan, amount, currency, currentPeriodEnd, nextPlan, nextAmount, nextChangeAt } = billing;
  const first = status === "trialing", due = dueNow(details), on = (ms: number | null) => (ms === null ? null : `on ${dayOf(billing)(ms)}`);
  const part = maybePart(billing), forPlan = part ? null : toPay(plan, amount, currency, details), when = on(currentPeriodEnd);
  // Nothing new is charged until the owner starts them again in Stripe, and when that will be isn't known.
  const paused = !details?.paymentsPaused ? null
    : [first && when && `Your trial ends ${when}.`, "Your payments are paused for now."].filter(Boolean).join(" ");
  if (premiumState(billing).kind !== "switching") {
    // An older bill that hasn't been paid holds up a switch too.
    const holdUp = details?.owed ? OWING : due && "You can switch plan once it goes through.";
    return [due ?? paused ?? nextPayment(first, forPlan, when), plan && billing.cancelAt === null && holdUp].filter(Boolean).join(" ");
  }

  // The switch usually comes with the next payment, which is then for the new plan. If it comes later, it's for this one.
  const order = nextChangeAt === null || currentPeriodEnd === null ? null : nextChangeAt - currentPeriodEnd;
  const pay = order === null || part || paused ? null : order > 0 ? forPlan : toPay(nextPlan, nextAmount, currency, details);
  // The new price is left out where the payment has it, so that nothing is said twice.
  const price = !due && pay && "amount" in pay && order !== null && order <= 0 ? null : priceOf(nextPlan, nextAmount, currency);
  const what = !nextPlan ? "Your plan will change"
    : nextChangeAt === null ? `You're set to move to the ${nextPlan} plan` : `You'll move to the ${nextPlan} plan`;
  const move = `${[what, on(nextChangeAt)].filter(Boolean).join(" ")}${price ? `, for ${price}` : ""}.`;
  const payment = due ?? paused ?? nextPayment(first, pay, order === 0 ? "that day" : when);
  return due || (order !== null && order > 0) ? `${payment} ${move}` : `${move} ${payment}`;
}

/** What a subscriber has and what happens next, all as Stripe reported it, or as much of it as is known. */
const Subscription = ({ billing, kind, details, chargesOver }: {
  billing: Billing; kind: Exclude<PremiumState["kind"], "offer">; details: MembershipDetails | null | undefined;
  /** Whether it's known that nothing can charge them any more. */
  chargesOver: boolean;
}) => {
  const { status, plan, amount, currency, cancelAt } = billing;
  if (status === "paused") {
    return <Highlight title="Premium is paused"><p>Your {plan ? `${plan} plan` : "plan"} is on hold, so you can't use Premium features.</p></Highlight>;
  }
  if (kind === "ending") {
    const next = dueNow(details) ?? (chargesOver ? notCharged(billing) : null);
    return (
      <Highlight title={`Premium ends on ${dayOf(billing)(cancelAt!)}`}>
        {next && <p>{next}</p>}
        <form class="membership-actions" method="post" action="/account/keep"><button class="button ink">Keep Premium</button></form>
      </Highlight>
    );
  }
  // Once the first payment is due, the trial is over, whatever Stripe still calls it.
  const trial = status === "trialing" && !details?.dueNow;
  // There's no switch for one that is set to end, even if that's after the next payment.
  const other = kind !== "switching" && plan && cancelAt === null && !details?.billDue ? (plan === "monthly" ? "yearly" : "monthly") : null;
  const saving = other === "yearly" ? yearlySaving(amount, currency) : null;
  return (
    <Highlight title={plan ? `${PLAN_NAMES[plan]} plan${trial ? ", free trial" : ""}` : trial ? "You're on a free trial" : "You're on Premium"}>
      <p>{whatIsNext(billing, details)}</p>
      {kind === "switching" && (
        <form class="membership-actions" method="post" action="/account/keep-yearly"><button class="button ink">Keep {plan ?? "my plan"}</button></form>
      )}
      {other && (
        <div class="membership-actions">
          <a class="button ink" href={`/account/switch?to=${other}`}>Switch to {other}</a>
          {saving !== null && <span>Save {money(saving, currency!)} a year</span>}
        </div>
      )}
    </Highlight>
  );
};
