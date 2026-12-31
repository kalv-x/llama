import { onTestFinished, vi } from "vitest";
import { COUNTRIES, type Currency, LOOKUP_KEYS, type PlanName, TRIAL_DAYS } from "../src/config";

// A small in-memory Stripe (and Resend), reached the same way the real ones are: through fetch.

type Obj = Record<string, any>;
export type FakePrice = Obj & {
  id: string; active: boolean; currency: string; unit_amount: number; lookup_key: string | null;
  recurring: { interval: string; interval_count: number };
  currency_options: Record<string, { unit_amount: number; tax_behavior: string }>;
};
type NewSubscription = Obj & {
  customer: string; plan?: PlanName; currency?: Currency; status?: string; periodEnd?: number;
};

export type FakeStripe = {
  calls: { method: string; path: string; params: URLSearchParams; idempotencyKey: string | null }[];
  emails: { to: string; subject: string; text: string; html?: string }[];
  /** What Resend calls the reason when it refuses an email. */
  emailProblem: string;
  customers: Obj[];
  products: Obj[];
  prices: FakePrice[];
  sessions: Obj[];
  subscriptions: Obj[];
  schedules: Obj[];
  invoices: Obj[];
  paymentMethods: Obj[];
  setupIntents: Obj[];
  testClocks: Obj[];
  webhookEndpoints: Obj[];
  /** The addresses that may show Apple Pay, Google Pay and Link. */
  paymentMethodDomains: Obj[];
  /** How many times a test clock says that it's still moving, each time it's moved, before it's ready. */
  clockPolls: number;
  /** Whether a list of sessions includes the secret that opens each one in a page. */
  listsSecrets: boolean;
  /** Seconds are used for times, as Stripe does. */
  addSubscription(o: NewSubscription): Obj;
  /** An invoice, as if just paid unless told otherwise. With a `subscription`, it's that one's latest. */
  addInvoice(o: Obj & { customer: string }): Obj;
  /** The new bill of a trial that has just ended or a plan that has just renewed. Stripe waits about an hour to charge it. */
  addDraft(subscription: Obj, amount: number): Obj;
  /** That hour passes. */
  chargeDrafts(): void;
  /**
   * What Stripe does when someone enters a card on the page of a session that only collects one. It marks it as one to
   * offer again, without anyone having agreed to that. The same digits are the same card.
   */
  enterCard(session: Obj, last4?: string): Obj;
  /** A card that a customer has, as Stripe marks one whose owner ticked the box to save it while buying. */
  addCard(o: Obj & { customer: string; last4?: string }): Obj;
  /** How charging a card goes wrong, as Stripe's error says it. Null while cards work. */
  cardProblem: { code: string; decline_code?: string; param?: string; status?: number } | null;
  /** Matching requests are carried out, but Stripe's answer never arrives, `times` times or for the rest of the test. */
  loseAnswer(route: string, times?: number): void;
  /** Makes matching requests fail, `times` times or for the rest of the test. Either kind of path can have a method in front. */
  fail(path: string | RegExp, status: number, times?: number): void;
  /**
   * Stripe answers the next request for this route straight away, but the answer only arrives when told to.
   * `route` is a path, or a method and a path such as "GET /v1/checkout/sessions".
   */
  holdNextAnswer(route: string): { answered: Promise<void>; arrive(): void };
  /**
   * The same, except that Stripe only works out the answer once it's told to, from how things are by then. `arrive` does
   * that too, if it hasn't been.
   */
  holdNextRequest(route: string): { sent: Promise<void>; workOut(): Promise<void>; arrive(): void };
};

class StripeFailure extends Error {
  constructor(readonly status: number, message: string, readonly code?: string, readonly decline_code?: string, readonly param?: string) {
    super(message);
  }
}

/** Turns `items[0][price]=x` back into nested objects and arrays. */
function nest(params: URLSearchParams): Obj {
  const out: Obj = {};
  for (const [name, value] of params) {
    const keys = name.replaceAll("]", "").split("[");
    let at: any = out;
    keys.forEach((key, i) => {
      if (i === keys.length - 1) at[key] = value;
      else at = at[key] ??= /^\d+$/.test(keys[i + 1]) ? [] : {};
    });
  }
  return out;
}

const now = () => Math.floor(Date.now() / 1000);

/** When a monthly or yearly period that starts then ends, or several of them. A month without that day ends on its last one. */
function periodAfter(start: number, interval: string, count = 1): number {
  const end = new Date(start * 1000), day = end.getUTCDate();
  end.setUTCMonth(end.getUTCMonth() + count * (interval === "year" ? 12 : 1));
  if (end.getUTCDate() !== day) end.setUTCDate(0);
  return end.getTime() / 1000;
}

/** Less than this isn't charged, but added to the next bill. The same number in each currency Llama uses. */
const MINIMUM = 50;

function catalogue() {
  const products: Obj[] = [{
    id: "prod_llama", object: "product", active: true, name: "Llama Premium", tax_code: "txcd_10103000",
  }];
  const prices: FakePrice[] = (["monthly", "yearly"] as const).map((plan) => ({
    id: `price_${plan}`, object: "price", active: true, product: "prod_llama", type: "recurring",
    currency: COUNTRIES.AU.currency, unit_amount: COUNTRIES.AU[plan], tax_behavior: "inclusive",
    lookup_key: LOOKUP_KEYS[plan],
    recurring: { interval: plan === "monthly" ? "month" : "year", interval_count: 1 },
    currency_options: Object.fromEntries(Object.values(COUNTRIES).map(
      (c) => [c.currency, { unit_amount: c[plan], tax_behavior: "inclusive" }])),
  }));
  return { products, prices };
}

export function fakeStripe(): FakeStripe {
  const failures: { path: string | RegExp; status: number; times: number }[] = [];
  const losses: { route: string; times: number }[] = [];
  const holds: { route: string; sent(): void; start: Promise<void>; answer(): void; arrival: Promise<void> }[] = [];
  const replies = new Map<string, { body: string; result: Obj | StripeFailure }>();
  const failedKeys = new Map<string, number>();
  const emailKeys = new Set<string>();
  let made = 0;
  const newId = (prefix: string) => `${prefix}_${String(++made).padStart(4, "0")}`;

  const fake: FakeStripe = {
    calls: [], emails: [], emailProblem: "validation_error", customers: [], sessions: [], subscriptions: [], schedules: [], invoices: [],
    paymentMethods: [], setupIntents: [], testClocks: [], webhookEndpoints: [], paymentMethodDomains: [], clockPolls: 0, listsSecrets: true, cardProblem: null, ...catalogue(),
    addSubscription({ customer, plan = "yearly", currency = "aud", status = "active", periodEnd, ...rest }) {
      const price = fake.prices.find((p) => p.lookup_key === LOOKUP_KEYS[plan])!;
      const created = rest.created ?? now();
      const id = rest.id ?? newId("sub");
      const trialEnd = status === "trialing" ? periodEnd ?? created + TRIAL_DAYS * 86_400 : null;
      // Stripe gives a customer the currency of the first thing they buy, and keeps it.
      const buyer = fake.customers.find((c) => c.id === customer);
      if (buyer) buyer.currency ??= currency;
      const subscription: Obj = {
        id, object: "subscription", customer, status, currency, created, metadata: {},
        cancel_at: null, cancel_at_period_end: false, ended_at: null, schedule: null, default_payment_method: null, latest_invoice: null, pause_collection: null, billing_mode: { type: "flexible" },
        trial_start: trialEnd && created, trial_end: trialEnd,
        items: { object: "list", has_more: false, data: [{
          id: `si_${id}`, object: "subscription_item", quantity: 1,
          // During a trial, the period is the trial.
          current_period_start: created,
          current_period_end: trialEnd ?? periodEnd ?? created + (plan === "monthly" ? 30 : 365) * 86_400,
          price: withoutOptions(price),
        }] },
        ...rest,
      };
      fake.subscriptions.push(subscription);
      return subscription;
    },
    addInvoice({ paid_at = now(), subscription, ...rest }) {
      const id = rest.id ?? newId("in");
      const whose = subscription && byId(fake.subscriptions, subscription, "subscription");
      if (whose) whose.latest_invoice = id;
      const amount = rest.amount_due ?? rest.amount_paid ?? 0;
      return add(fake.invoices, {
        id, object: "invoice", status: "paid", currency: "aud", created: paid_at, status_transitions: { paid_at },
        amount_due: rest.amount_paid ?? 0, total: amount, amount_paid: 0, auto_advance: false,
        lines: { object: "list", has_more: false, data: whose ? [lineOf(whose, amount)] : [] },
        parent: subscription ? { type: "subscription_details", subscription_details: { subscription } } : null,
        invoice_pdf: `https://pay.stripe.com/invoice/acct_fake/${id}/pdf`,
        hosted_invoice_url: `https://invoice.stripe.com/i/acct_fake/${id}`, ...rest,
      });
    },
    addDraft: ({ id, customer }, amount) => fake.addInvoice({
      customer, subscription: id, status: "draft", amount_due: amount, auto_advance: true, status_transitions: { paid_at: null },
    }),
    chargeDrafts() {
      for (const invoice of fake.invoices) {
        if (invoice.status !== "draft" || !invoice.auto_advance) continue;
        Object.assign(invoice, { status: "paid", amount_paid: invoice.amount_due, status_transitions: { paid_at: now() } });
      }
    },
    enterCard(session, last4 = "4444") {
      if (session.mode !== "setup" || session.status !== "open") throw new Error("Only an open session in setup mode takes a card");
      const card = fake.addCard({ customer: session.customer, last4 });
      const intent = add(fake.setupIntents, {
        id: newId("seti"), object: "setup_intent", status: "succeeded", customer: session.customer, payment_method: card.id,
      });
      Object.assign(session, { status: "complete", url: null, client_secret: null, setup_intent: intent.id });
      return card;
    },
    addCard: ({ last4 = "4444", card, ...rest }) => add(fake.paymentMethods, {
      id: newId("pm"), object: "payment_method", type: "card", created: now(), allow_redisplay: "always",
      card: { brand: "mastercard", last4, exp_month: 12, exp_year: 2030, fingerprint: `fp_${last4}`, wallet: null, ...card }, ...rest,
    }),
    loseAnswer: (route, times = Infinity) => void losses.push({ route, times }),
    fail: (path, status, times = Infinity) => void failures.push({ path, status, times }),
    holdNextAnswer(route) {
      const { workOut, arrive } = fake.holdNextRequest(route);
      return { answered: workOut(), arrive };
    },
    holdNextRequest(route) {
      const [sent, start, answered, arrival] = Array.from({ length: 4 }, () => {
        let resolve = () => {};
        const promise = new Promise<void>((done) => void (resolve = done));
        return { promise, resolve };
      });
      holds.push({ route, sent: sent.resolve, start: start.promise, answer: answered.resolve, arrival: arrival.promise });
      return {
        sent: sent.promise, workOut: () => (start.resolve(), answered.promise),
        arrive: () => (start.resolve(), arrival.resolve()),
      };
    },
  };

  /** What an invoice says it's for: the time that this amount pays for. */
  function lineOf({ items: { data: [item] } }: Obj, amount: number): Obj {
    return { object: "line_item", amount, period: { start: item.current_period_start, end: item.current_period_end } };
  }

  /** Stripe leaves currency_options out unless it is asked to expand it. */
  function withoutOptions({ currency_options: _, ...price }: FakePrice): Obj {
    return price;
  }

  const byId = (list: Obj[], id: string, what: string) => {
    const found = list.find((o) => o.id === id);
    if (!found) throw new StripeFailure(404, `No such ${what}: '${id}'`, "resource_missing");
    return found;
  };

  /** What Stripe says about the sessions of a customer that it doesn't have, or that has been deleted. It still lists their subscriptions. */
  const checkBuyer = (id?: string) => {
    if (id && !fake.customers.some((c) => c.id === id && !c.deleted)) {
      throw new StripeFailure(400, `No such customer: '${id}'`, "resource_missing", undefined, "customer");
    }
  };

  /** Newest first, as Stripe lists things. */
  const listOf = (items: Obj[], path: string, limit = "10") => ({
    object: "list", url: path, has_more: items.length > Number(limit), data: [...items].reverse().slice(0, Number(limit)),
  });

  /** The time where a customer is: their test clock's if they're on one, and the real time if not. */
  const timeFor = (customer: string): number => {
    const clock = byId(fake.customers, customer, "customer").test_clock;
    return clock ? byId(fake.testClocks, clock, "test clock").frozen_time : now();
  };

  /** All that Stripe does on the way to the time a clock was moved to: periods end, and what is due by then is charged. */
  function finishMoving(clock: Obj): void {
    const until: number = clock.status_details.advancing.target_frozen_time;
    const customers = fake.customers.filter((c) => c.test_clock === clock.id).map((c) => c.id);
    for (const subscription of fake.subscriptions.filter((s) => customers.includes(s.customer))) {
      const [item] = subscription.items.data;
      while (subscription.status !== "canceled" && item.current_period_end <= until) {
        const end = item.current_period_end;
        if (subscription.cancel_at_period_end || (subscription.cancel_at !== null && subscription.cancel_at <= end)) {
          Object.assign(subscription, { status: "canceled", ended_at: end });
          break;
        }
        const schedule = fake.schedules.find((s) => s.id === subscription.schedule);
        const phase = schedule?.phases.find((p: Obj) => p.start_date === end);
        if (phase) {
          item.price = withoutOptions(byId(fake.prices, phase.items[0].price, "price") as FakePrice);
          schedule!.current_phase = { start_date: phase.start_date, end_date: phase.end_date };
        } else if (schedule) {
          Object.assign(schedule, { status: "released", current_phase: null });
          subscription.schedule = null;
        }
        Object.assign(item, { current_period_start: end, current_period_end: periodAfter(end, item.price.recurring.interval) });
        if (subscription.status === "trialing") subscription.status = "active";
        billPeriod(subscription, end, until);
      }
    }
    Object.assign(clock, { status: "ready", status_details: {}, frozen_time: until });
  }

  /** Bills a period that has just begun, and charges for it an hour later if that has come. */
  function billPeriod(subscription: Obj, start: number, until: number): void {
    const customer = byId(fake.customers, subscription.customer, "customer");
    const total = amountOf(subscription.items.data[0].price.id, subscription.currency), owed = total + (customer.balance ?? 0);
    const amount = Math.max(owed, 0);
    customer.balance = Math.min(owed, 0);
    const bill = { customer: customer.id, subscription: subscription.id, currency: subscription.currency, created: start, total };
    if (start + 3600 > until) {
      fake.addInvoice({ ...bill, status: "draft", amount_due: amount, auto_advance: true, status_transitions: { paid_at: null } });
      return;
    }
    const card = fake.paymentMethods.find((m) => m.id === subscription.default_payment_method);
    if (amount > 0 && (!card || card.card.last4 === "0341" || fake.cardProblem)) {
      fake.addInvoice({ ...bill, status: "open", amount_due: amount, auto_advance: true, status_transitions: { paid_at: null } });
      subscription.status = "past_due";
      return;
    }
    fake.addInvoice({ ...bill, amount_due: amount, amount_paid: amount, paid_at: start + 3600 });
    subscription.status = "active";
  }

  /** Stripe gives only the ID of a payment method or customer unless it is asked to expand it. */
  const showSubscription = (subscription: Obj, expand: string[]): Obj => {
    const method = (id: string | null) => id && byId(fake.paymentMethods, id, "payment_method");
    const shown = { ...subscription };
    if (expand.includes("default_payment_method")) shown.default_payment_method = method(shown.default_payment_method);
    if (expand.includes("customer.invoice_settings.default_payment_method")) {
      const customer = byId(fake.customers, subscription.customer, "customer");
      shown.customer = { ...customer, invoice_settings: {
        default_payment_method: method(customer.invoice_settings.default_payment_method),
      } };
    }
    return shown;
  };

  /** Stripe adds to what is there, and an empty value takes one away. */
  const mergeMetadata = (now: Obj, changes: Obj): Obj =>
    Object.fromEntries(Object.entries({ ...now, ...changes }).filter(([, value]) => value !== ""));

  const refuse = (message: string, code?: string) => { throw new StripeFailure(400, message, code); };

  /** The customer's own payment method. Stripe refuses anyone else's. */
  const cardFor = (customer: string, id: string): string => {
    if (byId(fake.paymentMethods, id, "payment_method").customer !== customer) refuse("The customer doesn't have a payment method with that ID.");
    return id;
  };

  const amountOf = (id: string, currency: string): number =>
    (byId(fake.prices, id, "price") as FakePrice).currency_options[currency]?.unit_amount
      ?? refuse(`The price ${id} doesn't support ${currency}`);

  /** Refuses a change of price that the real Stripe refuses. Says what the new one costs, and whether it's charged for now. */
  function checkPriceChange(subscription: Obj, details: Obj): { price: FakePrice; amount: number; charged: boolean; prorated: boolean } {
    const { items, proration_behavior: prorate, billing_cycle_anchor: anchor, proration_date: date, ...others } = details;
    if (Object.keys(others).length) throw new Error(`The fake Stripe can't change ${Object.keys(others)} of a subscription`);
    const [current] = subscription.items.data;
    if (items?.length !== 1 || items[0].id !== current.id) throw new Error("The fake Stripe only replaces the price of the one item");
    if (Object.keys(items[0]).some((name) => name !== "id" && name !== "price")) throw new Error("The fake Stripe only changes an item's price");
    if (subscription.status === "canceled") refuse("A canceled subscription can't be changed.");
    if (anchor !== undefined && typeof anchor !== "object") refuse("Invalid object: billing_cycle_anchor");
    const trial = subscription.status === "trialing";
    if (trial && anchor) refuse("The billing cycle anchor can't be changed during a trial.");
    if (anchor && date !== undefined) refuse("You cannot specify `proration_date` when `billing_cycle_anchor=now`.");
    if (date !== undefined) throw new Error("The fake Stripe only works out prorations for now");
    const price = byId(fake.prices, items[0].price, "price") as FakePrice;
    const newInterval = price.recurring.interval !== byId(fake.prices, current.price.id, "price").recurring.interval;
    // A new interval starts a new period and is charged for at once, even without prorations.
    return {
      price, amount: amountOf(price.id, subscription.currency), charged: !trial && (Boolean(anchor) || newInterval), prorated: prorate !== "none",
    };
  }

  /** What would be charged now. Worked out apart from what is really charged, so that a test can tell them apart. */
  function previewBill(subscription: Obj, details: Obj): Obj {
    const { amount, charged, prorated } = checkPriceChange(subscription, details);
    if (!charged) throw new Error("The fake Stripe only previews a change that is charged for");
    const [{ price: old, current_period_start: start, current_period_end: end }] = subscription.items.data;
    const left = Math.min((end - timeFor(subscription.customer)) / (end - start), 1);
    const credit = prorated ? Math.round(amountOf(old.id, subscription.currency) * left) : 0;
    const starting_balance = byId(fake.customers, subscription.customer, "customer").balance ?? 0;
    const due = amount - credit + starting_balance;
    return {
      id: newId("upcoming_in"), object: "invoice", status: "draft", customer: subscription.customer, currency: subscription.currency,
      total: amount - credit, starting_balance, amount_due: due < MINIMUM ? 0 : due,
      lines: { object: "list", has_more: false, data: [...(credit ? [{ amount: -credit }] : []), { amount }] },
    };
  }

  /** The bill that Stripe will make when this period ends, for the plan it will be on by then. */
  function upcomingBill(subscription: Obj): Obj {
    const [{ price, current_period_end: end }] = subscription.items.data, { cancel_at: stops } = subscription;
    if (subscription.status === "canceled" || subscription.cancel_at_period_end || (stops !== null && stops <= end)) {
      refuse("No upcoming invoices for customer", "invoice_upcoming_none");
    }
    const phase = fake.schedules.find((s) => s.id === subscription.schedule)?.phases.find((p: Obj) => p.start_date === end);
    const next = byId(fake.prices, phase?.items[0].price ?? price.id, "price"), whole = amountOf(next.id, subscription.currency);
    // A period that is cut short is charged for in part, whether or not that was asked for.
    const length = (next.recurring.interval === "year" ? 365 : 30) * 86_400;
    const total = stops !== null && stops < end + length ? Math.round(whole * (stops - end) / length) : whole;
    const starting_balance = byId(fake.customers, subscription.customer, "customer").balance ?? 0;
    return {
      id: newId("upcoming_in"), object: "invoice", status: "draft", customer: subscription.customer, currency: subscription.currency,
      total, starting_balance, amount_due: Math.max(total + starting_balance, 0), period_end: end, next_payment_attempt: end + 3600,
    };
  }

  function refuseCard({ status = 402, code, decline_code, param }: NonNullable<FakeStripe["cardProblem"]>): never {
    throw new StripeFailure(status, "The card couldn't be charged.", code, decline_code, param);
  }

  /** Changes the price, and charges for it at the moment it's done. */
  function applyPrice(subscription: Obj, { payment_behavior: behaviour, ...details }: Obj): void {
    // Not all direct changes are refused with one attached, but the site mustn't rely on any.
    if (subscription.schedule) refuse("This subscription is managed by a schedule, so its items can't be changed.");
    const { price, amount, charged, prorated } = checkPriceChange(subscription, details);
    const [item] = subscription.items.data;
    if (charged) {
      if (behaviour !== "error_if_incomplete") throw new Error("The fake Stripe only charges for a change with error_if_incomplete");
      const { current_period_start: start, current_period_end: end } = item, paid = amountOf(item.price.id, subscription.currency);
      const today = timeFor(subscription.customer), used = Math.round(paid * Math.max(today - start, 0) / (end - start));
      const customer = byId(fake.customers, subscription.customer, "customer");
      const total = prorated ? amount - paid + used : amount, owed = total + (customer.balance ?? 0);
      const { cardProblem: problem } = fake;
      if (owed > 0 && problem) refuseCard(problem);
      customer.balance = owed < MINIMUM ? owed : 0;
      Object.assign(item, { current_period_start: today, current_period_end: periodAfter(today, price.recurring.interval) });
      const amount_due = owed < MINIMUM ? 0 : owed;
      fake.addInvoice({
        customer: customer.id, subscription: subscription.id, currency: subscription.currency, total, amount_due, amount_paid: amount_due, paid_at: today,
        paid_with: subscription.default_payment_method ?? customer.invoice_settings.default_payment_method,
        lines: { object: "list", has_more: false, data: [
          // The credit for the rest of the old period, then the new one.
          ...(prorated ? [{ ...lineOf(subscription, used - paid), period: { start: today, end } }] : []), lineOf(subscription, amount),
        ] },
      });
    }
    item.price = withoutOptions(price);
  }

  const add = (list: Obj[], object: Obj) => {
    list.push(object);
    return object;
  };

  function answer(method: string, path: string, p: Obj): Obj {
    const route = `${method} ${path.replace(/^\/v1\//, "")}`;
    const expand: string[] = p.expand ?? [];
    const showPrice = (price: FakePrice, asked: boolean) => (asked ? price : withoutOptions(price));
    let match: RegExpMatchArray | null;

    if (route === "POST customers") {
      return add(fake.customers, {
        id: newId("cus"), object: "customer", created: p.test_clock ? byId(fake.testClocks, p.test_clock, "test clock").frozen_time : now(), email: p.email ?? null,
        name: p.name ?? null, metadata: p.metadata ?? {}, test_clock: p.test_clock ?? null, balance: 0, currency: null,
        invoice_settings: { default_payment_method: null },
      });
    }
    if ((match = route.match(/^GET customers\/([^/]+)$/))) {
      const customer = byId(fake.customers, match[1], "customer");
      if (customer.deleted) return { id: customer.id, object: "customer", deleted: true };
      return customer.test_clock && expand.includes("test_clock")
        ? { ...customer, test_clock: byId(fake.testClocks, customer.test_clock, "test clock") } : customer;
    }
    if ((match = route.match(/^POST customers\/([^/]+)$/))) {
      const customer = byId(fake.customers, match[1], "customer"), { invoice_settings: settings, metadata, ...others } = p;
      if (Object.keys(others).length) throw new Error(`The fake Stripe can't change ${Object.keys(others)} of a customer`);
      if (settings) customer.invoice_settings.default_payment_method = cardFor(customer.id, settings.default_payment_method);
      if (metadata) customer.metadata = mergeMetadata(customer.metadata, metadata);
      return customer;
    }

    if (route === "GET prices") {
      const keys: string[] | undefined = p.lookup_keys;
      const found = fake.prices.filter((price) => (!keys || keys.includes(price.lookup_key!))
        && (p.active === undefined || String(price.active) === p.active));
      return listOf(found.map((price) => showPrice(price, expand.includes("data.currency_options"))), path, p.limit);
    }
    if ((match = route.match(/^GET prices\/([^/]+)$/))) {
      return showPrice(byId(fake.prices, match[1], "price") as FakePrice, expand.includes("currency_options"));
    }
    if (route === "POST prices") {
      // An archived price keeps its lookup key until another price takes it.
      const holder = p.lookup_key ? fake.prices.find((price) => price.lookup_key === p.lookup_key) : undefined;
      if (holder && p.transfer_lookup_key !== "true") {
        throw new StripeFailure(400, `A price already uses the lookup key ${p.lookup_key}`);
      }
      if (holder) holder.lookup_key = null;
      const option = (o: Obj) => ({ unit_amount: Number(o.unit_amount), tax_behavior: o.tax_behavior ?? "unspecified" });
      const price: FakePrice = {
        id: newId("price"), object: "price", active: true, product: p.product, type: "recurring",
        currency: p.currency, unit_amount: Number(p.unit_amount), tax_behavior: p.tax_behavior ?? "unspecified",
        lookup_key: p.lookup_key ?? null,
        recurring: { interval: p.recurring.interval, interval_count: Number(p.recurring.interval_count ?? 1) },
        currency_options: Object.fromEntries([[p.currency, option(p)],
          ...Object.entries<Obj>(p.currency_options ?? {}).map(([currency, o]) => [currency, option(o)])]),
      };
      fake.prices.push(price);
      return withoutOptions(price);
    }

    if (route === "GET products") {
      return listOf(fake.products.filter((o) => p.active === undefined || String(o.active) === p.active), path, p.limit);
    }
    if (route === "POST products") {
      return add(fake.products, {
        id: newId("prod"), object: "product", active: true, name: p.name, tax_code: p.tax_code ?? null,
      });
    }

    if (route === "GET webhook_endpoints") return listOf(fake.webhookEndpoints, path, p.limit);
    if (route === "POST webhook_endpoints") {
      const id = newId("we"), made = { id, object: "webhook_endpoint", url: p.url, api_version: p.api_version, enabled_events: Object.values(p.enabled_events) };
      fake.webhookEndpoints.push(made);
      // The only time Stripe shows it.
      return { ...made, secret: `whsec_of_${id}` };
    }
    if ((match = route.match(/^DELETE webhook_endpoints\/([^/]+)$/))) {
      const { id } = byId(fake.webhookEndpoints, match[1], "webhook endpoint");
      fake.webhookEndpoints = fake.webhookEndpoints.filter((o) => o.id !== id);
      return { id, object: "webhook_endpoint", deleted: true };
    }
    if (route === "GET payment_method_domains") {
      return listOf(fake.paymentMethodDomains.filter((o) => !p.domain_name || o.domain_name === p.domain_name), path, p.limit);
    }
    if (route === "POST payment_method_domains") {
      return add(fake.paymentMethodDomains, { id: newId("pmd"), object: "payment_method_domain", domain_name: p.domain_name, enabled: true });
    }
    if ((match = route.match(/^POST payment_method_domains\/([^/]+)$/))) {
      return Object.assign(byId(fake.paymentMethodDomains, match[1], "payment method domain"), { enabled: p.enabled === "true" });
    }

    if (route === "POST checkout/sessions") {
      checkBuyer(p.customer);
      const id = newId("cs_test"), uiMode = p.ui_mode ?? "hosted_page", hosted = uiMode === "hosted_page";
      if (!["hosted_page", "embedded_page", "form", "elements"].includes(uiMode)) refuse(`Invalid ui_mode: ${uiMode}`);
      for (const name of hosted ? ["return_url"] : ["success_url", "cancel_url"]) {
        if (p[name]) throw new StripeFailure(400, `${name} can't be used with ui_mode ${uiMode}`);
      }
      if (p.mode === "setup") {
        // Those tried in the sandbox. Anything about paying is refused.
        // So is saved_payment_method_options.
        const known = ["mode", "customer", "client_reference_id", "currency", "metadata", "ui_mode", "return_url", "success_url", "cancel_url",
          "allowed_payment_method_types", "billing_address_collection", "customer_update", "wallet_options"];
        const unknown = Object.keys(p).filter((name) => !known.includes(name));
        if (unknown.length) refuse(`You can't use ${unknown} in setup mode.`);
      }
      const saving = p.saved_payment_method_options;
      if (saving && (saving.payment_method_save !== "enabled" || saving.allow_redisplay_filters?.join() !== "always")) {
        throw new Error("The fake Stripe only knows the saved_payment_method_options that were tried in the sandbox");
      }
      return add(fake.sessions, {
        id, object: "checkout.session", status: "open", created: now(), ui_mode: uiMode,
        url: hosted ? `https://checkout.stripe.com/c/pay/${id}` : null,
        client_secret: hosted ? null : `${id}_secret_fake`, return_url: p.return_url,
        mode: p.mode, customer: p.customer ?? null, client_reference_id: p.client_reference_id ?? null,
        currency: p.currency ?? null, metadata: p.metadata ?? {}, success_url: p.success_url ?? null,
        cancel_url: p.cancel_url ?? null, subscription: null, customer_details: null, setup_intent: null,
      });
    }
    if (route === "GET checkout/sessions") {
      checkBuyer(p.customer);
      return listOf(fake.sessions.filter((s) => (!p.customer || s.customer === p.customer)
        && (!p.status || s.status === p.status))
        .map((s) => (fake.listsSecrets ? s : { ...s, client_secret: null })), path, p.limit);
    }
    if ((match = route.match(/^GET checkout\/sessions\/([^/]+)$/))) {
      const session = byId(fake.sessions, match[1], "checkout.session"), withCard = expand.includes("setup_intent.payment_method");
      if (!session.setup_intent || !(withCard || expand.includes("setup_intent"))) return session;
      const intent = byId(fake.setupIntents, session.setup_intent, "setup_intent");
      return { ...session, setup_intent: withCard
        ? { ...intent, payment_method: byId(fake.paymentMethods, intent.payment_method, "payment_method") } : intent };
    }
    if ((match = route.match(/^POST checkout\/sessions\/([^/]+)$/))) {
      const session = byId(fake.sessions, match[1], "checkout.session"), { metadata, ...others } = p;
      if (Object.keys(others).length || !metadata) throw new Error("The fake Stripe only changes the metadata of a session");
      // What the real one does then wasn't tried.
      if (session.status !== "open") throw new Error("The fake Stripe only changes a session that is open");
      session.metadata = mergeMetadata(session.metadata, metadata);
      return session;
    }
    if ((match = route.match(/^POST checkout\/sessions\/([^/]+)\/expire$/))) {
      const session = byId(fake.sessions, match[1], "checkout.session");
      if (session.status !== "open") throw new StripeFailure(400, "Only open sessions can be expired.");
      session.status = "expired";
      // A payment that was on its way can't go through any more.
      const paying = fake.subscriptions.find((s) => s.id === session.paying && s.status === "incomplete");
      if (paying) paying.status = "incomplete_expired";
      return session;
    }

    if ((match = route.match(/^POST payment_methods\/([^/]+)\/attach$/))) {
      // One of Stripe's cards for testing, which becomes a new one for each customer.
      if (match[1] !== "pm_card_visa") throw new Error("The fake Stripe only attaches pm_card_visa");
      return fake.addCard({ customer: byId(fake.customers, p.customer, "customer").id, allow_redisplay: "unspecified", last4: "4242", card: { brand: "visa" } });
    }
    if (route === "GET payment_methods") {
      return listOf(fake.paymentMethods.filter((m) => m.customer === p.customer && (!p.type || m.type === p.type)), path, p.limit);
    }
    if ((match = route.match(/^GET payment_methods\/([^/]+)$/))) return byId(fake.paymentMethods, match[1], "payment_method");
    if ((match = route.match(/^POST payment_methods\/([^/]+)$/))) {
      const method = byId(fake.paymentMethods, match[1], "payment_method"), { allow_redisplay: again, ...others } = p;
      if (Object.keys(others).length) throw new Error(`The fake Stripe can't change ${Object.keys(others)} of a card`);
      if (!["always", "limited"].includes(again)) refuse(`Invalid allow_redisplay: ${again}`);
      if (!method.customer) refuse("This payment method isn't attached to a customer.");
      return Object.assign(method, { allow_redisplay: again });
    }
    if ((match = route.match(/^POST payment_methods\/([^/]+)\/detach$/))) {
      const method = byId(fake.paymentMethods, match[1], "payment_method");
      if (!method.customer) refuse("This payment method isn't attached to a customer.");
      // It doesn't mind if a subscription is using it.
      return Object.assign(method, { customer: null });
    }

    if (route === "POST subscriptions") {
      const { customer, currency, items, trial_period_days: days, billing_mode: mode, metadata, default_payment_method: card, payment_behavior: behaviour, ...others } = p;
      // Without a trial it's paid for at once, so it needs a card, and an order to fail if that can't be charged.
      const startsWell = days ? !behaviour : card && behaviour === "error_if_incomplete";
      if (Object.keys(others).length || items?.length !== 1 || Object.keys(items[0]).join() !== "price" || !startsWell || mode?.type !== "flexible") {
        throw new Error("The fake Stripe only makes a subscription with one price, flexible billing, and a trial or a card to charge");
      }
      const price = byId(fake.prices, items[0].price, "price"), created = timeFor(customer);
      const amount = amountOf(price.id, currency);
      const subscription = fake.addSubscription({
        customer, currency, plan: price.recurring.interval === "month" ? "monthly" : "yearly", status: days ? "trialing" : "active", created,
        periodEnd: days && created + Number(days) * 86_400, metadata: metadata ?? {}, default_payment_method: card ? cardFor(customer, card) : null,
      });
      // A trial has a bill too, for nothing.
      fake.addInvoice({ customer, subscription: subscription.id, currency, paid_at: created, ...(!days && { amount_paid: amount }) });
      return subscription;
    }
    if (route === "GET subscriptions") {
      if (p.customer && !fake.customers.some((c) => c.id === p.customer)) {
        throw new StripeFailure(400, `No such customer: '${p.customer}'`, "resource_missing");
      }
      const found = fake.subscriptions.filter((s) => (!p.customer || s.customer === p.customer)
        && (p.status === "all" || (p.status ? s.status === p.status : s.status !== "canceled")));
      const full = (list: Obj[], id: string | null, name: string) =>
        (id && expand.includes(`data.${name}`) ? byId(list, id, name) : id);
      return listOf(found.map((s) => ({
        ...s, schedule: full(fake.schedules, s.schedule, "schedule"), latest_invoice: full(fake.invoices, s.latest_invoice, "latest_invoice"),
      })), path, p.limit);
    }

    if ((match = route.match(/^GET subscriptions\/([^/]+)$/))) {
      return showSubscription(byId(fake.subscriptions, match[1], "subscription"), expand);
    }
    if ((match = route.match(/^POST subscriptions\/([^/]+)$/))) {
      const subscription = byId(fake.subscriptions, match[1], "subscription");
      if (p.default_payment_method !== undefined) {
        if (Object.keys(p).length > 1) throw new Error("The fake Stripe only changes a subscription's card by itself");
        if (subscription.status === "canceled") refuse("A canceled subscription can't be changed.");
        subscription.default_payment_method = cardFor(subscription.customer, p.default_payment_method);
        // One that is waiting to change the plan keeps up.
        const schedule = fake.schedules.find((s) => s.id === subscription.schedule);
        if (schedule) schedule.default_settings = { ...schedule.default_settings, default_payment_method: p.default_payment_method };
        return subscription;
      }
      const { cancel_at_period_end: atPeriodEnd, cancel_at: at, expand: _, ...others } = p;
      if (Object.keys(others).length) {
        applyPrice(subscription, others);
        return expand.includes("latest_invoice")
          ? { ...subscription, latest_invoice: subscription.latest_invoice && byId(fake.invoices, subscription.latest_invoice, "invoice") }
          : subscription;
      }
      if (atPeriodEnd !== undefined && at !== undefined) {
        throw new StripeFailure(400, "Only one of cancel_at and cancel_at_period_end can be used.");
      }
      if (subscription.status === "canceled") throw new StripeFailure(400, "A canceled subscription can't be changed.");
      if (subscription.schedule && atPeriodEnd === "true") {
        throw new StripeFailure(400, "This subscription is managed by a schedule, so cancel_at_period_end can't be set.");
      }
      if (atPeriodEnd !== undefined) subscription.cancel_at_period_end = atPeriodEnd === "true";
      if (at !== undefined) subscription.cancel_at = at === "" ? null : Number(at);
      return subscription;
    }
    if ((match = route.match(/^DELETE subscriptions\/([^/]+)$/))) {
      const subscription = byId(fake.subscriptions.filter((s) => s.status !== "canceled"), match[1], "subscription");
      // Stripe stops collecting its bills, which it doesn't do for one that is only set to end.
      for (const invoice of fake.invoices) {
        if (invoice.parent?.subscription_details.subscription === subscription.id) invoice.auto_advance = false;
      }
      return Object.assign(subscription, { status: "canceled", ended_at: timeFor(subscription.customer) });
    }

    if (route === "POST subscription_schedules") {
      const { from_subscription: from, ...others } = p;
      if (!from || Object.keys(others).length) refuse("from_subscription can't be used with other parameters.");
      const subscription = byId(fake.subscriptions, from, "subscription");
      if (subscription.schedule) refuse("This subscription already has a schedule.");
      if (subscription.status === "canceled") refuse("This subscription has ended.");
      const ending = subscription.cancel_at !== null || subscription.cancel_at_period_end;
      const [{ price, current_period_start: start_date, current_period_end: end_date }] = subscription.items.data;
      const schedule = add(fake.schedules, {
        id: newId("sub_sched"), object: "subscription_schedule", status: "active", subscription: from,
        end_behavior: ending ? "cancel" : "release",
        default_settings: { default_payment_method: subscription.default_payment_method },
        current_phase: { start_date, end_date },
        phases: [{ start_date, end_date, currency: subscription.currency, items: [{ price: price.id, quantity: 1 }] }],
      });
      subscription.schedule = schedule.id;
      return schedule;
    }
    if ((match = route.match(/^GET subscription_schedules\/([^/]+)$/))) {
      return byId(fake.schedules, match[1], "subscription_schedule");
    }
    if ((match = route.match(/^POST subscription_schedules\/([^/]+)$/))) {
      const schedule = byId(fake.schedules, match[1], "subscription_schedule");
      const { phases, end_behavior, ...others } = p;
      if (Object.keys(others).length) throw new Error(`The fake Stripe can't change ${Object.keys(others)} of a schedule`);
      if (schedule.status !== "active") refuse("Only a schedule that is running can be changed.");
      if (Number(phases[0].start_date) !== schedule.current_phase.start_date) refuse("The current phase can't start at another time.");
      let next = Number(phases[0].start_date);
      const made = phases.map((phase: Obj) => {
        if ((phase.end_date === undefined) === (phase.duration === undefined)) refuse("Each phase needs an end_date or a duration.");
        for (const item of phase.items) amountOf(item.price, phase.currency);
        const start_date = next, end = new Date(start_date * 1000);
        if (phase.duration?.interval === "month") end.setUTCMonth(end.getUTCMonth() + Number(phase.duration.interval_count));
        else if (phase.duration) throw new Error("The fake Stripe only has phases that last months");
        next = phase.duration ? end.getTime() / 1000 : Number(phase.end_date);
        return { ...phase, start_date, end_date: next };
      });
      // The person's cancellation is undone.
      if (end_behavior === "release" && schedule.end_behavior === "cancel") {
        Object.assign(byId(fake.subscriptions, schedule.subscription, "subscription"), { cancel_at: null, cancel_at_period_end: false });
      }
      return Object.assign(schedule, {
        end_behavior, phases: made, current_phase: { start_date: made[0].start_date, end_date: made[0].end_date },
      });
    }
    if ((match = route.match(/^POST subscription_schedules\/([^/]+)\/release$/))) {
      const schedule = byId(fake.schedules, match[1], "subscription_schedule");
      if (schedule.status !== "active") throw new StripeFailure(400, "Only a schedule that is running can be released.");
      for (const s of fake.subscriptions) if (s.schedule === schedule.id) s.schedule = null;
      return Object.assign(schedule, { status: "released", current_phase: null, released_subscription: schedule.subscription, subscription: null });
    }

    if (route === "GET invoices") {
      const found = fake.invoices.filter((i) => (!p.customer || i.customer === p.customer)
        && (!p.subscription || i.parent?.subscription_details.subscription === p.subscription)
        && (!p.status || i.status === p.status));
      // The next page starts after the last one of the page before, and the newest are first.
      return listOf(p.starting_after ? found.slice(0, found.findIndex((i) => i.id === p.starting_after)) : found, path, p.limit);
    }
    if ((match = route.match(/^GET invoices\/([^/]+)$/))) {
      const invoice = byId(fake.invoices, match[1], "invoice"), whose = invoice.parent?.subscription_details.subscription;
      return whose && expand.includes("parent.subscription_details.subscription")
        ? { ...invoice, parent: { ...invoice.parent, subscription_details: { subscription: byId(fake.subscriptions, whose, "subscription") } } } : invoice;
    }
    if ((match = route.match(/^POST invoices\/([^/]+)\/void$/))) {
      const invoice = byId(fake.invoices, match[1], "invoice");
      if (invoice.status !== "open" && invoice.status !== "uncollectible") refuse(`You can't void an invoice that is ${invoice.status}.`);
      return Object.assign(invoice, { status: "void" });
    }
    if ((match = route.match(/^POST invoices\/([^/]+)\/pay$/))) {
      const invoice = byId(fake.invoices, match[1], "invoice"), { payment_method: card, ...others } = p;
      if (Object.keys(others).length || !card) throw new Error("The fake Stripe only pays a bill with a card that is named");
      cardFor(invoice.customer, card);
      if (invoice.status === "paid") refuse("Invoice is already paid");
      if (invoice.status !== "open") refuse("Only an open invoice can be paid.");
      if (fake.cardProblem) refuseCard(fake.cardProblem);
      Object.assign(invoice, { status: "paid", amount_paid: invoice.amount_due, status_transitions: { paid_at: now() } });
      // Paying the latest bill puts right a subscription whose payment had failed, but doesn't bring back one that has ended.
      for (const s of fake.subscriptions) {
        if (s.latest_invoice === invoice.id && ["past_due", "unpaid"].includes(s.status)) s.status = "active";
      }
      return invoice;
    }
    if (route === "GET invoice_payments") {
      const { id, amount_paid, paid_with: card } = byId(fake.invoices, p.invoice, "invoice");
      const payment_method = expand.includes("data.payment.payment_intent.payment_method") && card ? byId(fake.paymentMethods, card, "payment_method") : card ?? null;
      return listOf(amount_paid > 0 ? [{
        id: `inpay_${id}`, object: "invoice_payment", invoice: id, status: "paid", amount_paid,
        payment: { type: "payment_intent", payment_intent: { id: `pi_${id}`, object: "payment_intent", payment_method } },
      }] : [], path, p.limit);
    }
    if (route === "POST invoices/create_preview") {
      const { subscription: id, subscription_details: details, ...others } = p;
      if (Object.keys(others).length) throw new Error(`The fake Stripe can't preview with ${Object.keys(others)}`);
      const subscription = byId(fake.subscriptions, id, "subscription");
      return details ? previewBill(subscription, details) : upcomingBill(subscription);
    }

    if (route === "POST test_helpers/test_clocks") {
      return add(fake.testClocks, {
        id: newId("clock"), object: "test_helpers.test_clock", status: "ready",
        frozen_time: Number(p.frozen_time), name: p.name ?? null, status_details: {},
      });
    }
    if ((match = route.match(/^GET test_helpers\/test_clocks\/([^/]+)$/))) {
      const clock = byId(fake.testClocks, match[1], "test clock");
      if (clock.status === "advancing" && ++clock.asked > fake.clockPolls) finishMoving(clock);
      return clock;
    }
    if ((match = route.match(/^POST test_helpers\/test_clocks\/([^/]+)\/advance$/))) {
      const clock = byId(fake.testClocks, match[1], "test clock"), to = Number(p.frozen_time);
      if (clock.status !== "ready") refuse("This test clock is still advancing.");
      if (to <= clock.frozen_time) refuse("A test clock can only move forward.");
      // Two of the shortest period, counting the one of a change of plan that is still waiting.
      const prices = fake.subscriptions
        .filter((s) => s.status !== "canceled" && fake.customers.some((c) => c.id === s.customer && c.test_clock === clock.id))
        .flatMap((s) => [s.items.data[0].price.id, ...(fake.schedules.find((o) => o.id === s.schedule)?.phases ?? [])
          .filter((phase: Obj) => phase.start_date > clock.frozen_time).map((phase: Obj) => phase.items[0].price)]);
      const furthest = Math.min(...prices.map((id) =>
        periodAfter(clock.frozen_time, (byId(fake.prices, id, "price") as FakePrice).recurring.interval, 2)));
      if (to > furthest) refuse(`You can only advance it up to ${new Date(furthest * 1000).toISOString().slice(0, 10)}.`);
      return Object.assign(clock, { status: "advancing", asked: 0, status_details: { advancing: { target_frozen_time: to } } });
    }
    throw new Error(`The fake Stripe doesn't answer ${method} ${path}`);
  }

  async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const isStripe = url.host === "api.stripe.com";
    if (!isStripe && request.url !== "https://api.resend.com/emails") {
      throw new Error(`Unexpected request in a test: ${request.url}`);
    }
    const body = await request.text();
    const params = isStripe ? new URLSearchParams(request.method === "GET" ? url.search : body) : new URLSearchParams();
    const key = request.headers.get("idempotency-key");
    fake.calls.push({ method: request.method, path: url.pathname, params, idempotencyKey: key });

    const failure = failures.find((f) => f.times > 0
      && (typeof f.path === "string" ? [url.pathname, `${request.method} ${url.pathname}`].includes(f.path) : f.path.test(url.pathname) || f.path.test(`${request.method} ${url.pathname}`)));
    // Stripe also repeats its own errors for a key it has seen.
    const failed = (isStripe && key && failedKeys.get(key)) || failure?.status;
    if (failed) {
      if (failure) failure.times--;
      if (isStripe && key && failed >= 500) failedKeys.set(key, failed);
      // Resend can repeat the address in its answer.
      if (!isStripe) {
        const { to } = JSON.parse(body) as { to: string | string[] };
        return Response.json({ statusCode: failed, name: fake.emailProblem, message: `No email for ${to}` }, { status: failed });
      }
      return Response.json({ error: { type: "api_error", message: "The fake was told to fail" } }, { status: failed });
    }

    if (!isStripe) {
      if (!key || !emailKeys.has(key)) {
        const { to, subject, text, html } = JSON.parse(body) as { to: string | string[]; subject: string; text: string; html?: string };
        fake.emails.push({ to: [to].flat().join(", "), subject, text, html });
        if (key) emailKeys.add(key);
      }
      return Response.json({ id: newId("email") });
    }

    try {
      const earlier = key ? replies.get(key) : undefined;
      if (earlier && earlier.body !== body) {
        throw new StripeFailure(400, "This idempotency key was used with different parameters.");
      }
      if (earlier?.result instanceof StripeFailure) throw earlier.result;
      // A copy, as an answer is: later changes don't reach it, even when it's repeated for its key.
      const result = earlier?.result ?? structuredClone(answer(request.method, url.pathname, nest(params)));
      if (key && request.method === "POST") replies.set(key, { body, result });
      return Response.json(result);
    } catch (error) {
      if (!(error instanceof StripeFailure)) throw error;
      const { status, message, code, decline_code, param } = error;
      // A card that was refused is repeated for its key too, unlike a request that wasn't valid.
      if (key && status === 402) replies.set(key, { body, result: error });
      return Response.json({ error: { type: status === 402 ? "card_error" : "invalid_request_error", message, code, decline_code, param } }, { status });
    }
  }

  async function fetchOrHold(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url), { method } = request;
    // Taken off the list first, so only one request is held.
    const at = holds.findIndex((h) => h.route === pathname || h.route === `${method} ${pathname}`);
    const [held] = at < 0 ? [] : holds.splice(at, 1);
    held?.sent();
    const gaveUp = new Promise<never>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    gaveUp.catch(() => {});
    await Promise.race([held?.start, gaveUp]);
    const response = await fakeFetch(request);
    held?.answer();
    await Promise.race([held?.arrival, gaveUp]);
    const loss = losses.find((l) => l.times > 0 && l.route === `${method} ${pathname}`);
    if (loss) {
      loss.times--;
      throw new TypeError("The connection was lost");
    }
    return response;
  }

  vi.stubGlobal("fetch", fetchOrHold);
  onTestFinished(() => void vi.unstubAllGlobals());
  return fake;
}
