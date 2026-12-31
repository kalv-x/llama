import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What public/pay.js decides: which form someone can pay on, and when. It runs here on a stand-in for the page that has
// only the parts it touches. Focus, layout, real frames and Stripe itself need a real browser and aren't tested here.

class El extends EventTarget {
  hidden = false;
  disabled = false;
  inert = false;
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = { "aria-modal": "true" };
  classes = new Set<string>();
  classList = {
    add: (c: string) => void this.classes.add(c), remove: (c: string) => void this.classes.delete(c),
    toggle: (c: string, on: boolean) => void (on ? this.classes.add(c) : this.classes.delete(c)),
  };
  textContent = "";
  children: unknown[] = [];
  /** What the browser says about it having been reached by keyboard. */
  focusVisible = false;
  matches(selector: string) { return selector === ":focus-visible" && this.focusVisible; }
  focus = vi.fn();
  scrollIntoView = vi.fn();
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  removeAttribute(name: string) { delete this.attributes[name]; }
  checked = false;
  /** Presses a radio button or a box, as the browser tells of it. */
  press(checked = true) {
    if (this.disabled) return;
    this.checked = checked;
    this.dispatchEvent(new Event("change"));
  }
  replaceChildren(...children: unknown[]) { this.children = children; }
  append(...children: unknown[]) { this.children.push(...children); }
}

/** Lets everything that is ready to happen happen. */
const settle = () => vi.advanceTimersByTimeAsync(0);
const CLOSED = { opened: false, canPay: false };
/** What the page says if Stripe doesn't say what went wrong. */
const USUAL_PROBLEM = "Something went wrong.";
const EXPIRED_WORDS = "This form has expired.", UNSURE = "Not sure, so try again.", FIXED = "Too late, so start over.";
const WAITING = "pay-waiting";

/** Browsers ignore a press on a button that is disabled. */
/** A saved card in the list, with the parts that public/pay.js fills in. */
class Row extends El {
  parts = { input: new El(), ".pay-name": new El(), ".pay-expires": new El() };
  logo: unknown = null;
  constructor(readonly rows: Row[]) {
    super();
    Object.assign(this.parts[".pay-name"], { before: (logo: unknown) => void (this.logo = logo) });
  }
  querySelector(selector: keyof Row["parts"]) { return this.parts[selector]; }
  remove() { this.rows.splice(this.rows.indexOf(this), 1); }
  /** What it says, and whether it's chosen. */
  says = () => [this.logo, this.parts[".pay-name"].textContent, this.parts[".pay-expires"].textContent, this.parts.input.checked];
}

const click = (button: El) => void (button.disabled || button.dispatchEvent(new Event("click")));

function makePage(address: string) {
  const parts = Object.fromEntries(["close", "loading", "outline", "form", "card", "problem", "confirm", "status", "others", "express", "fields", "save", "pick", "new", "last", "saved"]
    .map((name) => [name, new El()]));
  parts.problem.textContent = USUAL_PROBLEM;
  Object.assign(parts.confirm, { textContent: "Start free trial", dataset: { payBusy: "Saving…" } });
  for (const part of [parts.form, parts.others]) part.classes.add(WAITING);
  const popup = new El(), panel = new El(), button = new El(), header = new El(), main = new El();
  const summaries = ["yearly", "monthly"].map((plan) => Object.assign(new El(), { dataset: { payPlan: plan }, hidden: true }));
  const rows: Row[] = [], logos = ["", "visa"].map((brand) => Object.assign(new El(), { dataset: { payLogo: brand }, content: { cloneNode: () => `logo ${brand}` } }));
  Object.assign(parts.saved, { content: { firstElementChild: { cloneNode: () => new Row(rows) } } });
  Object.assign(parts.last, { before: (row: Row) => void rows.push(row) });
  Object.assign(parts.pick, { hidden: true, querySelectorAll: (selector: string) => (selector === "[data-pay-row]" ? [...rows] : logos) });
  popup.hidden = true;
  popup.dataset = { key: "pk_test_fake", payExpired: EXPIRED_WORDS, payCountry: "NZ" };
  const form = Object.assign(new El(), {
    action: "https://llama.test/premium/checkout", elements: { plan: { value: "yearly" } },
    querySelector: () => button,
    submit: vi.fn(() => { page.sentWith = page.canPay(); }),
  });
  Object.assign(popup, {
    querySelector: (selector: string) => (selector === "[role=dialog]" ? panel : parts[selector.match(/^\[data-pay-(\w+)\]$/)![1]] ?? null),
    querySelectorAll: () => summaries,
  });
  const scripts: (El & { src: string; onload(): void; onerror(): void })[] = [];
  const documentElement = new El(), body = new El();
  const document = {
    documentElement, body, activeElement: body, head: { append: (script: any) => void scripts.push(script) },
    createElement: () => new El(),
    querySelector: () => popup,
    querySelectorAll: (selector: string) => (selector === "form[data-pay]" ? [form] : [header, main]),
  };
  const page = {
    popup, panel, button, form, parts, rows, summaries, behind: [header, main], documentElement, scripts,
    /** Whether the pop-up could take a payment when the browser was sent to Stripe's page. */
    sentWith: undefined as boolean | undefined,
    canPay: () => stripe.live().length > 0,
    location: { href: address, assign: vi.fn() },
    history: { state: null, replaceState: vi.fn() },
    press() {
      const event = new Event("submit", { cancelable: true });
      form.dispatchEvent(event);
      return event;
    },
    closing: () => click(parts.close),
    /** Shows that they may be about to press the button that opens the pop-up. */
    hover: () => void button.dispatchEvent(new Event("pointerenter")),
    /** Presses Llama's own button. */
    confirming: () => click(parts.confirm),
    /** What is there to be used: the outline or the form, and the other ways to pay below it. */
    shows: () => ({
      outline: !parts.outline.hidden, form: !parts.form.classes.has(WAITING), others: !parts.others.classes.has(WAITING),
    }),
    state: () => ({ opened: !popup.hidden, canPay: page.canPay() }),
    document,
  };
  return page;
}

/** Stripe's side, holding each step until the test lets it go. */
function makeStripe() {
  const made: any[] = [];
  const maker = (kind: string) => (options: any) => {
    const handlers: Record<string, (event?: any) => any> = {};
    const element = {
      kind, options, place: null as unknown, destroyed: false,
      on: (name: string, handler: any) => void (handlers[name] = handler),
      mount: (place: unknown) => void (element.place = place), destroy: () => void (element.destroyed = true),
      emit: (name: string, event?: any) => handlers[name]?.(event),
    };
    made.push(element);
    return element;
  };
  const fake = {
    /** The sessions it was given the secret of, once each arrived. */
    secrets: [] as string[], options: [] as any[],
    /** Stripe refuses to confirm unless the page has read the total: https://docs.stripe.com/js/custom_checkout/confirm */
    readTotal: false,
    status: "open",
    confirm: vi.fn(async (_?: unknown): Promise<any> => ({ type: "success" })),
    /** The card fields, and the buttons for Link and wallets, of each try. */
    get cards() { return made.filter((e) => e.kind === "card"); },
    get express() { return made.filter((e) => e.kind === "express"); },
    /** All that someone could pay with. */
    live: () => made.filter((e) => e.place && !e.destroyed),
    actions: {
      confirm: async (...how: []) => {
        if (!fake.readTotal) throw new Error("The total wasn't read");
        return fake.confirm(...how);
      },
      getSession: () => ({ id: fake.secrets.at(-1)!.replace("_secret", ""), total: { total: { get amount() { fake.readTotal = true; return "A$0.00"; } } }, status: { type: fake.status } }),
    },
    loadActions: vi.fn(async (): Promise<any> => ({ type: "success", actions: fake.actions })),
    makeExpress: vi.fn(maker("express")),
    make: vi.fn((_key: string) => ({
      initCheckoutElementsSdk: (o: any) => {
        fake.options.push(o);
        const secret = o.clientSecret.then((value: string) => void fake.secrets.push(value));
        secret.catch(() => {});
        return {
          loadActions: async () => (await secret, fake.loadActions()),
          createPaymentElement: maker("card"), createExpressCheckoutElement: fake.makeExpress,
        };
      },
    })),
  };
  return fake;
}

let stripe: ReturnType<typeof makeStripe>;
let page: ReturnType<typeof makePage>;
let answer: ReturnType<typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>>;
let errors: ReturnType<typeof vi.spyOn>;
/** What it listens for on the window. */
let listeners: Record<string, (event: any) => void>;

/** Loads the page and its script. Stripe's script arrives too, unless told otherwise. */
async function load({ address = "https://llama.test/premium", script = "loads", box = true, adding = false, country = true } = {}) {
  page = makePage(address);
  if (!country) delete page.popup.dataset.payCountry;
  if (!box) delete page.parts.save;
  if (adding) {
    // That form has only its button. Its pop-up has no plans, and no saved cards to choose from.
    Object.assign(page.form, { action: "https://llama.test/account/card", elements: {} });
    page.summaries.length = 0;
    for (const name of ["pick", "new", "last", "saved"]) delete page.parts[name];
    Object.assign(page.popup.dataset, { payAgree: "/account/card/agree", payUnsure: UNSURE, payFixed: FIXED });
  }
  for (const name of ["document", "location", "history"] as const) vi.stubGlobal(name, page[name]);
  vi.resetModules();
  const file = "../public/pay.js";
  await import(/* @vite-ignore */ file);
  if (script === "loads") page.scripts[0].onload();
  if (script === "fails") page.scripts[0].onerror();
  await settle();
}

/** Presses the button and waits until the form can be used. */
async function openForm() {
  page.press();
  await settle();
  stripe.cards.at(-1).emit("ready");
  await settle();
}

/** What Stripe says works here once its other buttons have loaded. */
const LINK_ONLY = { availablePaymentMethods: { link: true, applePay: false, googlePay: false } };

const escape = () => listeners.keydown({ key: "Escape" });

beforeEach(() => {
  vi.useFakeTimers();
  stripe = makeStripe();
  let made = 0;
  answer = vi.fn(async () => Response.json({ clientSecret: `cs_${++made}_secret` }));
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  listeners = {};
  vi.stubGlobal("fetch", answer);
  vi.stubGlobal("Stripe", stripe.make);
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("FormData", class { *[Symbol.iterator]() { yield ["plan", page.form.elements.plan.value]; } });
  vi.stubGlobal("getComputedStyle", () => ({ fontSize: "17px", getPropertyValue: (name: string) => ` ${name}` }));
  vi.stubGlobal("addEventListener", (name: string, handler: any) => void (listeners[name] = handler));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  errors.mockRestore();
});

/** The browser was sent to Stripe's page once, and by then nobody could pay in the pop-up. */
async function expectStripesPage() {
  expect(page.form.submit).toHaveBeenCalledTimes(1);
  expect(page.sentWith).toBe(false);
  // Whatever arrives late changes nothing.
  for (const form of stripe.cards) form.emit("ready");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(page.form.submit).toHaveBeenCalledTimes(1);
  expect(page.canPay()).toBe(false);
}

/** What Stripe is told of someone who pays from there. */
const FROM_NZ = { billingAddress: { address: { country: "NZ" } } };

describe("opening", () => {
  it("shows the pop-up at once, then the form for the session it was given", async () => {
    await load();
    expect(page.press().defaultPrevented).toBe(true);
    expect(page.state()).toEqual({ opened: true, canPay: false });
    expect(page.button.disabled).toBe(true);
    expect(page.parts.loading.hidden).toBe(false);
    expect(page.shows()).toEqual({ outline: true, form: false, others: false });
    expect(page.panel.focus).toHaveBeenCalled();
    expect(page.behind.map((part) => part.inert)).toEqual([true, true]);
    await settle();
    const [url, init] = answer.mock.calls[0];
    expect([url, init.method, String(init.body)]).toEqual([page.form.action, "POST", "plan=yearly"]);
    expect(init.headers).toEqual({ Accept: "application/json" });
    stripe.cards[0].emit("ready");
    await settle();
    expect(page.parts.loading.hidden).toBe(true);
    expect(page.shows()).toEqual({ outline: false, form: true, others: false });
    expect(stripe.secrets).toEqual(["cs_1_secret"]);
    expect(stripe.make).toHaveBeenCalledWith("pk_test_fake");
    expect(page.canPay()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.form.submit).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });

  it("starts Stripe at once, while Llama is still being asked", async () => {
    let arrive = (_: Response) => {};
    await load();
    answer.mockReturnValueOnce(new Promise((resolve) => void (arrive = resolve)));
    page.press();
    await settle();
    expect(stripe.options).toHaveLength(1);
    expect(Object.keys(stripe.options[0])).toEqual(["clientSecret", "defaultValues", "elementsOptions"]);
    expect(stripe.options[0].clientSecret).toBeInstanceOf(Promise);
    expect([stripe.secrets, stripe.live()]).toEqual([[], []]);
    arrive(Response.json({ clientSecret: "cs_slow_secret" }));
    await settle();
    expect(stripe.secrets).toEqual(["cs_slow_secret"]);
    expect(page.canPay()).toBe(true);
  });

  it("has only a card in the main form", async () => {
    await load();
    await openForm();
    expect(stripe.cards[0].options).toMatchObject({ layout: "tabs", wallets: { link: "never", applePay: "never", googlePay: "never" } });
    expect(stripe.cards[0].place).toBe(page.parts.card);
  });

  it("tells Stripe the country they chose, and doesn't ask for it again, because the price wouldn't follow", async () => {
    await load();
    await openForm();
    expect(stripe.options[0].defaultValues).toEqual(FROM_NZ);
    expect(stripe.cards[0].options.fields).toEqual({ billingDetails: { address: { country: "never" } } });
  });

  it("asks for the country on a page from before Llama gave it", async () => {
    await load({ country: false });
    await openForm();
    expect(stripe.options[0]).not.toHaveProperty("defaultValues");
    expect(stripe.cards[0].options).not.toHaveProperty("fields");
  });

  it("shows the outline again each time", async () => {
    await load();
    await openForm();
    stripe.express[0].emit("ready", LINK_ONLY);
    page.closing();
    page.press();
    expect(page.shows()).toEqual({ outline: true, form: false, others: false });
    expect(page.parts.loading.hidden).toBe(false);
  });

  it("has the words of the plan on Llama's button, if that plan has its own", async () => {
    await load();
    page.press();
    expect(page.parts.confirm.textContent).toBe("Start free trial");
    page.closing();
    Object.assign(page.summaries[0].dataset, { payButton: "Pay A$59" });
    Object.assign(page.summaries[1].dataset, { payButton: "Pay A$12" });
    for (const [plan, words] of [["monthly", "Pay A$12"], ["yearly", "Pay A$59"]]) {
      page.form.elements.plan.value = plan;
      page.press();
      expect(page.parts.confirm.textContent).toBe(words);
      page.closing();
    }
  });

  it("does nothing on a page from before Llama had this form, so its button leads to Stripe's page", async () => {
    await load({ box: false, script: "isn't asked for" });
    expect(page.press().defaultPrevented).toBe(false);
    expect(page.scripts).toEqual([]);
  });

  it("loads Stripe's script from Stripe, once", async () => {
    await load();
    await openForm();
    page.closing();
    await openForm();
    expect(page.scripts.map((s) => s.src)).toEqual(["https://js.stripe.com/endive/stripe.js"]);
    expect(stripe.make).toHaveBeenCalledTimes(1);
  });

  it("asks for one session however often the button is pressed", async () => {
    await load();
    for (let i = 0; i < 3; i++) expect(page.press().defaultPrevented).toBe(true);
    await settle();
    page.press();
    expect(answer).toHaveBeenCalledTimes(1);
    expect(stripe.cards).toHaveLength(1);
  });

  it.each(["yearly", "monthly"])("shows the summary of the plan that is selected (%s)", async (plan) => {
    await load();
    page.form.elements.plan.value = plan;
    page.press();
    expect(page.summaries.filter((s) => !s.hidden).map((s) => s.dataset.payPlan)).toEqual([plan]);
    expect(String(answer.mock.calls[0][1].body)).toBe(`plan=${plan}`);
  });

  it("goes where it's told if there's nothing to pay", async () => {
    await load();
    answer.mockResolvedValue(Response.json({ redirect: "/account" }));
    page.press();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.location.assign.mock.calls).toEqual([["/account"]]);
    expect(page.form.submit).not.toHaveBeenCalled();
    expect([stripe.secrets, stripe.cards, stripe.express]).toEqual([[], [], []]);
    expect(errors).not.toHaveBeenCalled();
  });

  it("goes there without waiting for Stripe's script", async () => {
    await load({ script: "is slow" });
    answer.mockResolvedValue(Response.json({ redirect: "/account" }));
    page.press();
    await settle();
    expect(page.location.assign.mock.calls).toEqual([["/account"]]);
    page.scripts[0].onload();
    await settle();
    expect(stripe.options).toEqual([]);
  });

  it("opens by itself once after signing in, and forgets that it was asked to", async () => {
    await load({ address: "https://llama.test/premium?country=NZ&pay=1&plan=monthly" });
    expect(page.state().opened).toBe(true);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(String(page.history.replaceState.mock.calls[0][2])).toBe("https://llama.test/premium?country=NZ&plan=monthly");
  });

  it.each(["", "?pay=0", "?pay=", "?plan=yearly"])("doesn't open by itself for %j", async (query) => {
    await load({ address: `https://llama.test/premium${query}` });
    expect(page.state().opened).toBe(false);
    expect(page.history.replaceState).not.toHaveBeenCalled();
  });
});

describe("closing", () => {
  it.each(["the button", "Escape", "Escape in the card fields", "Escape in Stripe's buttons"])("with %s takes the form away and gives the button back", async (how) => {
    await load();
    await openForm();
    if (how === "the button") page.closing();
    else if (how === "Escape") escape();
    else (how.includes("card") ? stripe.cards : stripe.express)[0].emit("escape");
    expect(page.state()).toEqual(CLOSED);
    expect(page.behind.map((part) => part.inert)).toEqual([false, false]);
    expect(page.button.disabled).toBe(false);
    expect(page.button.focus).toHaveBeenCalled();
    expect(page.documentElement.classes.size).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.form.submit).not.toHaveBeenCalled();
  });

  it("while it's still loading leaves nothing behind, at any step", async () => {
    const steps: (() => void)[] = [
      () => {},
      () => void answer.mockImplementationOnce((_, init) => new Promise((_, reject) =>
        init.signal!.addEventListener("abort", () => reject(new Error("aborted"))))),
      () => void stripe.loadActions.mockReturnValueOnce(new Promise((resolve) =>
        setTimeout(() => resolve({ type: "success", actions: {} }), 5000))),
    ];
    for (const hold of steps) {
      await load();
      hold();
      page.press();
      await settle();
      page.closing();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(page.state()).toEqual(CLOSED);
      expect(page.form.submit).not.toHaveBeenCalled();
    }
    expect(errors).not.toHaveBeenCalled();
  });

  it("then opening again asks for a new session, and only that one can be paid", async () => {
    await load();
    await openForm();
    page.closing();
    page.form.elements.plan.value = "monthly";
    await openForm();
    expect(stripe.secrets).toEqual(["cs_1_secret", "cs_2_secret"]);
    expect(stripe.live()).toEqual([stripe.cards[1], stripe.express[1]]);
    expect(page.summaries.filter((s) => !s.hidden).map((s) => s.dataset.payPlan)).toEqual(["monthly"]);
  });

  it("isn't undone by the answer to an earlier try", async () => {
    let late = (_: Response) => {};
    await load();
    answer.mockReturnValueOnce(new Promise((resolve) => void (late = resolve)));
    page.press();
    page.closing();
    await openForm();
    late(Response.json({ clientSecret: "cs_late_secret" }));
    await settle();
    expect(stripe.secrets).toEqual(["cs_1_secret"]);
    expect(stripe.live()).toEqual([stripe.cards[0], stripe.express[0]]);
  });
});

describe("when the form can't be shown, uses Stripe's page once", () => {
  it.each<[string, () => unknown]>([
    ["the request fails", () => answer.mockRejectedValue(new TypeError("Network down"))],
    ["the request is refused", () => answer.mockResolvedValue(new Response("No", { status: 403 }))],
    ["the answer is an error with a secret", () => answer.mockResolvedValue(Response.json({ clientSecret: "x" }, { status: 500 }))],
    ["the answer is a page", () => answer.mockResolvedValue(new Response("<!DOCTYPE html>"))],
    ["the answer is something else", () => answer.mockResolvedValue(Response.json({ url: "https://evil.test" }))],
    ["the answer is null", () => answer.mockResolvedValue(Response.json(null))],
    ["the request never ends", () => answer.mockReturnValue(new Promise(() => {}))],
    ["Stripe can't be set up", () => stripe.make.mockImplementation(() => { throw new Error("Bad key"); })],
    ["the session can't be loaded", () => stripe.loadActions.mockResolvedValue({ type: "error", error: { message: "Expired" } })],
    ["Stripe throws", () => stripe.loadActions.mockRejectedValue(new Error("Unexpected"))],
    ["the form is never ready", () => {}],
  ])("because %s", async (_, breakIt) => {
    breakIt();
    await load();
    page.press();
    await vi.advanceTimersByTimeAsync(15_000);
    await expectStripesPage();
    expect(errors).toHaveBeenCalled();
  });

  it("because Stripe's script is blocked, without waiting", async () => {
    await load({ script: "fails" });
    expect(page.form.submit).not.toHaveBeenCalled();
    page.press();
    await settle();
    await expectStripesPage();
  });

  it("because Stripe's script takes too long, and ignores it when it arrives", async () => {
    await load({ script: "is slow" });
    page.press();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(page.form.submit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    page.scripts[0].onload();
    await settle();
    await expectStripesPage();
    expect(stripe.secrets).toEqual([]);
  });

  it("because the form says it failed, having taken it away first", async () => {
    await load();
    page.press();
    await settle();
    expect(page.canPay()).toBe(true);
    stripe.cards[0].emit("loaderror", { error: { message: "No" } });
    await settle();
    await expectStripesPage();
  });

  it("even if Stripe's form can't be taken away tidily", async () => {
    await load();
    page.press();
    await settle();
    for (const place of [page.parts.card, page.parts.express]) place.append("Stripe's frame");
    stripe.cards[0].destroy = () => { throw new Error("Already gone"); };
    stripe.cards[0].emit("loaderror", { error: { message: "No" } });
    await settle();
    expect(page.form.submit).toHaveBeenCalledTimes(1);
    // One that fails to go doesn't keep the other.
    expect(stripe.express[0].destroyed).toBe(true);
    expect([page.parts.card.children, page.parts.express.children]).toEqual([[], []]);
  });

  it("and can't be stopped or started again while the browser is on its way", async () => {
    await load({ script: "fails" });
    page.press();
    await settle();
    page.closing();
    escape();
    expect(page.press().defaultPrevented).toBe(true);
    await settle();
    expect(page.state().opened).toBe(true);
    expect(answer).toHaveBeenCalledTimes(1);
    await expectStripesPage();
  });
});

describe("Link, Apple Pay and Google Pay", () => {
  it("are the only other ways, below Llama's button", async () => {
    await load();
    await openForm();
    expect(stripe.express[0].options).toEqual({
      // "always" is what shows them in browsers such as Firefox, and Apple Pay in Chrome.
      paymentMethods: { link: "auto", applePay: "always", googlePay: "always", amazonPay: "never", klarna: "never", paypal: "never" },
      layout: { maxColumns: 1, overflow: "never" },
    });
    expect(stripe.express[0].place).toBe(page.parts.express);
  });

  it.each([
    [{ link: true, applePay: false, googlePay: false }, true], [{ link: false, applePay: true }, true],
    [{ link: false, applePay: false, googlePay: false }, false], [undefined, false],
  ])("show only if one works here (%o)", async (availablePaymentMethods, others) => {
    await load();
    await openForm();
    expect(page.shows().others).toBe(false);
    stripe.express[0].emit("ready", { availablePaymentMethods });
    expect(page.shows()).toEqual({ outline: false, form: true, others });
  });

  it("don't keep the card fields waiting, nor show before them", async () => {
    await load();
    page.press();
    await settle();
    stripe.express[0].emit("ready", LINK_ONLY);
    // They're inside the form, which is what is hidden.
    expect(page.shows()).toMatchObject({ outline: true, form: false });
  });

  it.each<[string, () => void]>([
    ["can't be made", () => void stripe.makeExpress.mockImplementation(() => { throw new Error("Not here"); })],
    ["say they failed", () => {}],
  ])("leave paying by card as it was if they %s", async (how, breakIt) => {
    breakIt();
    await load();
    await openForm();
    if (how.startsWith("say")) {
      stripe.express[0].emit("ready", LINK_ONLY);
      stripe.express[0].emit("loaderror", { error: { message: "No" } });
    }
    expect(page.shows()).toEqual({ outline: false, form: true, others: false });
    expect(errors).toHaveBeenCalledTimes(1);
    page.confirming();
    await settle();
    expect(stripe.confirm).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.form.submit).not.toHaveBeenCalled();
  });

  it("change nothing if they're ready, or fail, once it has been closed and opened again", async () => {
    await load();
    await openForm();
    page.closing();
    await openForm();
    stripe.express[0].emit("ready", LINK_ONLY);
    expect(page.shows().others).toBe(false);
    stripe.express[1].emit("ready", LINK_ONLY);
    stripe.express[0].emit("loaderror", { error: { message: "No" } });
    expect(page.shows().others).toBe(true);
  });
});

const event = { expressPaymentType: "link", paymentFailed: vi.fn() };
const FAIL = [[{ reason: "fail" }]];
/** What confirm() gives when the bank says no. */
const refused = (declineCode: string | null = "generic_decline") =>
  ({ type: "error", error: { message: "Your card has been declined.", code: "paymentFailed", paymentFailed: { declineCode } } });

describe.each<[string, () => unknown, unknown[]]>([
  ["Llama's button", () => page.confirming(), [{ savePaymentMethod: false }]],
  ["Link or a wallet", () => void stripe.express.at(-1).emit("confirm", event), [{ expressCheckoutConfirmEvent: event }]],
])("paying with %s", (_, press, how) => {
  /** Presses it, and gives a way to finish it. */
  async function pressPay() {
    let finish = (_: unknown) => {}, fail = (_: Error) => {};
    stripe.confirm.mockReturnValueOnce(new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    press();
    await settle();
    return { finish: async (result: unknown) => (finish(result), settle()), fail: async () => (fail(new Error("Oh no")), settle()) };
  }
  const declined = (message = "We couldn't verify your card.") => ({ type: "error", error: { message, code: null } });
  const waiting = () => [page.parts.close.disabled, page.parts.confirm.disabled, page.parts.others.inert];

  it("confirms with Stripe, and can't be closed or paid another way until it's answered", async () => {
    await load();
    await openForm();
    expect(waiting()).toEqual([false, false, false]);
    const { finish } = await pressPay();
    expect(stripe.confirm.mock.calls).toEqual([how]);
    expect(waiting()).toEqual([true, true, true]);
    // So that screen readers can reach the bank's step, which Stripe opens outside the pop-up.
    expect(page.panel.attributes).not.toHaveProperty("aria-modal");
    page.closing();
    escape();
    for (const element of stripe.live()) element.emit("escape");
    expect(page.state()).toEqual({ opened: true, canPay: true });
    // Stripe then goes to the welcome page by itself.
    await finish({ type: "success" });
    escape();
    expect(page.state().opened).toBe(true);
    expect(waiting()).toEqual([true, true, true]);
    expect(page.form.submit).not.toHaveBeenCalled();
    expect(page.location.assign).not.toHaveBeenCalled();
  });

  it("says what went wrong in Stripe's words, keeps the details, and can be tried again or closed", async () => {
    await load();
    await openForm();
    const before = stripe.live();
    await (await pressPay()).finish(declined());
    expect(page.parts.problem).toMatchObject({ hidden: false, textContent: "We couldn't verify your card." });
    expect(page.parts.problem.scrollIntoView).toHaveBeenCalled();
    expect(page.panel.attributes["aria-modal"]).toBe("true");
    expect(waiting()).toEqual([false, false, false]);
    expect(stripe.live()).toEqual(before);
    const again = await pressPay();
    expect(page.parts.problem.hidden).toBe(true);
    await again.finish(declined("Try again later."));
    expect(page.parts.problem).toMatchObject({ hidden: false, textContent: "Try again later." });
    expect(stripe.confirm).toHaveBeenCalledTimes(2);
    page.closing();
    expect(page.state()).toEqual(CLOSED);
    expect(page.form.submit).not.toHaveBeenCalled();
  });

  it("changes the words on Llama's button meanwhile, tells screen readers, and puts them back after an error", async () => {
    await load();
    Object.assign(page.summaries[0].dataset, { payButton: "Pay A$59" });
    await openForm();
    const says = () => [page.parts.confirm.textContent, page.parts.status.textContent];
    expect(says()).toEqual(["Pay A$59", ""]);
    const first = await pressPay();
    expect(says()).toEqual(["Saving…", "Saving…"]);
    await first.finish(declined());
    expect(says()).toEqual(["Pay A$59", ""]);
    await (await pressPay()).fail();
    expect(says()).toEqual(["Pay A$59", ""]);
    const last = await pressPay();
    await last.finish({ type: "success" });
    expect(says()).toEqual(["Saving…", "Saving…"]);
  });

  it("takes the message away as soon as the card changes", async () => {
    await load();
    await openForm();
    await (await pressPay()).finish(declined());
    stripe.cards[0].emit("change", { complete: false });
    expect(page.parts.problem.hidden).toBe(true);
  });

  // The first is what the real Stripe says once another tab has closed its page. It doesn't change the status.
  it.each([
    ["open", { message: "The checkout session is no longer active, please try again.", code: null }],
    ["expired", { message: "Something.", code: null }],
  ])("says that the form has expired if Stripe has closed it, and works once opened again (status %s, %o)", async (status, error) => {
    await load();
    await openForm();
    stripe.cards[0].emit("change", { complete: false });
    const paying = await pressPay();
    stripe.status = status;
    await paying.finish({ type: "error", error });
    expect(page.parts.problem).toMatchObject({ hidden: false, textContent: EXPIRED_WORDS });
    stripe.status = "open";
    page.closing();
    await openForm();
    expect(stripe.secrets).toEqual(["cs_1_secret", "cs_2_secret"]);
    expect(page.parts.problem.hidden).toBe(true);
    await (await pressPay()).finish({ type: "success" });
    expect(stripe.confirm).toHaveBeenCalledTimes(2);
  });

  it("gives the focus back to Llama's button only if disabling it lost it", async () => {
    await load();
    await openForm();
    await (await pressPay()).finish(declined());
    expect(page.parts.confirm.focus).toHaveBeenCalledTimes(1);
    // Such as the field that Stripe says is wrong.
    page.document.activeElement = new El();
    await (await pressPay()).finish(declined());
    expect(page.parts.confirm.focus).toHaveBeenCalledTimes(1);
  });

  it("says so in the page's words if confirming throws, and lets them try again", async () => {
    await load();
    await openForm();
    await (await pressPay()).finish(declined());
    await (await pressPay()).fail();
    expect(page.parts.problem).toMatchObject({ hidden: false, textContent: USUAL_PROBLEM });
    expect(waiting()).toEqual([false, false, false]);
    expect(page.state()).toEqual({ opened: true, canPay: true });
    await pressPay();
    expect(page.parts.problem.hidden).toBe(true);
    expect(page.form.submit).not.toHaveBeenCalled();
  });

  it("isn't cut off if it began before the form said it was ready", async () => {
    await load();
    page.press();
    await settle();
    const { finish } = await pressPay();
    await vi.advanceTimersByTimeAsync(60_000);
    stripe.cards[0].emit("loaderror", { error: { message: "No" } });
    await settle();
    expect(page.form.submit).not.toHaveBeenCalled();
    expect(page.canPay()).toBe(true);
    await finish(declined());
    page.closing();
    expect(page.state()).toEqual(CLOSED);
  });

  it("takes one payment at a time, however it's asked", async () => {
    await load();
    await openForm();
    const { finish } = await pressPay();
    page.confirming();
    stripe.express[0].emit("confirm", event);
    await settle();
    expect(stripe.confirm).toHaveBeenCalledTimes(1);
    expect(waiting()).toEqual([true, true, true]);
    await finish(declined());
    expect(waiting()).toEqual([false, false, false]);
    // Once it has been declined, they can try again.
    await pressPay();
    expect(stripe.confirm).toHaveBeenCalledTimes(2);
  });

  it("starts without the last try's message", async () => {
    await load();
    await openForm();
    await (await pressPay()).fail();
    page.closing();
    page.press();
    expect(page.parts.problem.hidden).toBe(true);
  });
});

describe("what went wrong is said once", () => {
  const unfinished = { type: "error", error: { message: "Your card number is incomplete.", code: null } };
  /** Pays with the card, or with Link, after Stripe has said this about its fields. */
  async function tryToPay(result: unknown, complete?: boolean, express = false) {
    await load();
    await openForm();
    if (complete !== undefined) stripe.cards.at(-1).emit("change", { complete });
    stripe.confirm.mockResolvedValueOnce(result);
    if (express) stripe.express.at(-1).emit("confirm", event);
    else page.confirming();
    await settle();
    return !page.parts.problem.hidden && page.parts.problem.textContent;
  }

  it("by Stripe, beside the field, for a refused card or fields that aren't finished", async () => {
    expect(await tryToPay(refused(), true)).toBe(false);
    expect(await tryToPay(unfinished, false)).toBe(false);
    expect([page.parts.confirm.disabled, page.parts.confirm.textContent]).toEqual([false, "Start free trial"]);
  });

  it.each<[string, unknown, boolean | undefined]>([
    ["the bank's step failed", { type: "error", error: { message: "Not verified", code: null } }, true],
    ["it failed with no reason given", refused(null), true],
    ["Stripe hasn't said whether the fields are finished", unfinished, undefined],
  ])("by Llama if %s", async (_, result, complete) => {
    expect(await tryToPay(result, complete)).toBe((result as typeof unfinished).error.message);
  });

  it("by Llama for Link and wallets, whatever the card fields hold", async () => {
    expect(await tryToPay(refused(), false, true)).toBe("Your card has been declined.");
    expect(await tryToPay(unfinished, false, true)).toBe("Your card number is incomplete.");
  });

  it("by Llama if confirming throws", async () => {
    await load();
    await openForm();
    stripe.cards[0].emit("change", { complete: false });
    stripe.confirm.mockRejectedValueOnce(new Error("Oh no"));
    page.confirming();
    await settle();
    expect(page.parts.problem).toMatchObject({ hidden: false, textContent: USUAL_PROBLEM });
  });
});

describe("a wallet's window", () => {
  const confirmLate = async (o: object = event) => {
    stripe.express[0].emit("confirm", o);
    await settle();
  };
  beforeEach(async () => {
    event.paymentFailed.mockReset();
    await load();
    await openForm();
  });

  it("is told to stop if nothing will be taken, or confirming throws", async () => {
    stripe.confirm.mockRejectedValueOnce(new Error("Oh no"));
    await confirmLate();
    expect(event.paymentFailed.mock.calls).toEqual(FAIL);
    stripe.confirm.mockReturnValueOnce(new Promise(() => {}));
    page.confirming();
    await confirmLate();
    expect(event.paymentFailed).toHaveBeenCalledTimes(2);
  });

  it("is told so once the pop-up is closed", async () => {
    page.closing();
    await confirmLate();
    expect(event.paymentFailed.mock.calls).toEqual(FAIL);
  });

  it("is left to Stripe if it answered", async () => {
    for (const result of [refused(), { type: "success" }]) {
      stripe.confirm.mockResolvedValueOnce(result);
      await confirmLate();
    }
    expect(event.paymentFailed).not.toHaveBeenCalled();
  });

  it("changes nothing if it can't be told", async () => {
    stripe.confirm.mockRejectedValue(new Error("Oh no"));
    await confirmLate({ paymentFailed: () => { throw new Error("Too late"); } });
    expect(page.parts.close.disabled).toBe(false);
    await confirmLate({});
    expect(page.parts.close.disabled).toBe(false);
    expect(page.parts.problem.textContent).toBe(USUAL_PROBLEM);
  });
});

describe("something late from an earlier try, such as a wallet's window that was still open", () => {
  /** Also Llama's button, which can't be seen then. */
  async function lateFromFirst(name: string) {
    for (const element of [stripe.cards[0], stripe.express[0]]) element.emit(name, { ...event, error: { message: "No" } });
    await settle();
  }

  it("takes nothing once the pop-up is closed", async () => {
    await load();
    await openForm();
    page.closing();
    page.confirming();
    await lateFromFirst("confirm");
    expect(stripe.confirm).not.toHaveBeenCalled();
    expect(page.state()).toEqual(CLOSED);
    expect(page.parts.close.disabled).toBe(false);
    expect(page.panel.attributes["aria-modal"]).toBe("true");
    expect(page.parts.problem.hidden).toBe(true);
  });

  it("takes nothing once the browser is on its way to Stripe's page", async () => {
    await load();
    page.press();
    await vi.advanceTimersByTimeAsync(15_000);
    page.confirming();
    await lateFromFirst("confirm");
    expect(stripe.confirm).not.toHaveBeenCalled();
    await expectStripesPage();
  });

  it("takes nothing before Stripe has answered", async () => {
    await load();
    page.press();
    page.confirming();
    await settle();
    expect(stripe.confirm).not.toHaveBeenCalled();
  });

  it("changes nothing after opening again for another plan", async () => {
    stripe.confirm.mockRejectedValue(new Error("Oh no"));
    await load();
    await openForm();
    page.closing();
    page.form.elements.plan.value = "monthly";
    await openForm();
    for (const name of ["confirm", "escape", "ready", "loaderror"]) await lateFromFirst(name);
    expect(stripe.confirm).not.toHaveBeenCalled();
    expect(page.state()).toEqual({ opened: true, canPay: true });
    expect(page.parts.close.disabled).toBe(false);
    expect(page.panel.attributes["aria-modal"]).toBe("true");
    expect(page.parts.problem.hidden).toBe(true);
    // The new one still works.
    page.confirming();
    await settle();
    expect(stripe.confirm).toHaveBeenCalledTimes(1);
    stripe.cards[1].emit("escape");
    expect(page.state()).toEqual(CLOSED);
  });
});

describe("asking Llama before the button is pressed", () => {
  const bodies = () => answer.mock.calls.map(([, init]) => String(init.body));
  const choosePlan = (plan: string) => void (page.form.elements.plan.value = plan);
  const redirectTo = (redirect: string) => async () => Response.json({ redirect });

  it("begins when a mouse or touch reaches it, and uses that answer", async () => {
    await load();
    page.hover();
    expect(bodies()).toEqual(["plan=yearly"]);
    const [url, init] = answer.mock.calls[0];
    expect([url, init.method, init.headers]).toEqual([page.form.action, "POST", { Accept: "application/json" }]);
    await settle();
    // Nothing shows, and nothing of Stripe's is started.
    expect(page.state()).toEqual(CLOSED);
    expect(stripe.options).toEqual([]);
    await openForm();
    expect(answer).toHaveBeenCalledTimes(1);
    expect(stripe.secrets).toEqual(["cs_1_secret"]);
    expect(page.canPay()).toBe(true);
  });

  it.each([[true, 1], [false, 0]])("begins when it gets the focus by keyboard (%s), but not by a press", async (focusVisible, times) => {
    await load();
    page.button.focusVisible = focusVisible;
    page.button.dispatchEvent(new Event("focus"));
    expect(answer).toHaveBeenCalledTimes(times);
  });

  it("uses one that is still on its way", async () => {
    let arrive = (_: Response) => {};
    await load();
    answer.mockReturnValueOnce(new Promise((resolve) => void (arrive = resolve)));
    page.hover();
    page.press();
    await settle();
    expect(stripe.secrets).toEqual([]);
    arrive(Response.json({ clientSecret: "cs_slow_secret" }));
    await settle();
    expect(stripe.secrets).toEqual(["cs_slow_secret"]);
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it("asks once for the same contents, however often it's reached", async () => {
    await load();
    for (let i = 0; i < 3; i++) page.hover();
    choosePlan("monthly");
    page.hover();
    choosePlan("yearly");
    page.hover();
    await settle();
    expect(bodies()).toEqual(["plan=yearly", "plan=monthly"]);
  });

  it("asks again if the contents aren't what they were", async () => {
    await load();
    page.hover();
    await settle();
    choosePlan("monthly");
    await openForm();
    expect(bodies()).toEqual(["plan=yearly", "plan=monthly"]);
    expect(stripe.secrets).toEqual(["cs_2_secret"]);
  });

  it("waits for an earlier one to be answered before asking for something else, so that neither closes the other's page", async () => {
    let arrive = (_: Response) => {};
    await load();
    answer.mockReturnValueOnce(new Promise((resolve) => void (arrive = resolve)));
    page.hover();
    choosePlan("monthly");
    page.press();
    await settle();
    expect(bodies()).toEqual(["plan=yearly"]);
    arrive(Response.json({ clientSecret: "cs_yearly_secret" }));
    await settle();
    expect(bodies()).toEqual(["plan=yearly", "plan=monthly"]);
    expect(stripe.secrets).toEqual(["cs_1_secret"]);
  });

  it("still waits for it after they press, close and press again", async () => {
    let arrive = (_: Response) => {};
    await load();
    answer.mockReturnValueOnce(new Promise((resolve) => void (arrive = resolve)));
    page.hover();
    choosePlan("monthly");
    for (let i = 0; i < 2; i++) {
      page.press();
      await settle();
      page.closing();
    }
    page.press();
    await settle();
    expect(bodies()).toEqual(["plan=yearly"]);
    arrive(Response.json({ clientSecret: "cs_yearly_secret" }));
    await settle();
    // Only the press that is still open asks.
    expect(bodies()).toEqual(["plan=yearly", "plan=monthly"]);
    expect(stripe.secrets).toEqual(["cs_1_secret"]);
    expect(errors).not.toHaveBeenCalled();
    // Once it has been answered, nothing waits for it.
    page.closing();
    page.press();
    expect(bodies()).toHaveLength(3);
  });

  it.each([[59_999, 1], [60_000, 2]])("uses it for less than a minute (%s ms)", async (age, times) => {
    await load();
    page.hover();
    await vi.advanceTimersByTimeAsync(age);
    await openForm();
    expect(answer).toHaveBeenCalledTimes(times);
    expect(stripe.secrets).toEqual([`cs_${times}_secret`]);
  });

  it("never uses it twice", async () => {
    await load();
    page.hover();
    await openForm();
    page.closing();
    page.hover();
    await openForm();
    expect(answer).toHaveBeenCalledTimes(2);
    expect(stripe.secrets).toEqual(["cs_1_secret", "cs_2_secret"]);
  });

  it("doesn't ask when closing gives the focus back, or while the pop-up is open", async () => {
    await load();
    page.button.focusVisible = true;
    page.button.focus.mockImplementation(() => void page.button.dispatchEvent(new Event("focus")));
    await openForm();
    page.hover();
    page.closing();
    expect(page.button.focus).toHaveBeenCalled();
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it.each<[string, () => unknown]>([
    ["it failed", () => answer.mockRejectedValueOnce(new TypeError("Network down"))],
    ["it was refused", () => answer.mockResolvedValueOnce(new Response("No", { status: 500 }))],
    ["Llama couldn't open a page", () => answer.mockImplementationOnce(redirectTo("/premium?country=AU&plan=yearly&problem=checkout"))],
    ["Llama couldn't open a card page", () => answer.mockImplementationOnce(redirectTo("/account?change=card-not-opened"))],
  ])("says nothing if %s, and asks again when it's pressed", async (_, fails) => {
    await load();
    fails();
    page.hover();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(page.state()).toEqual(CLOSED);
    expect(errors).not.toHaveBeenCalled();
    expect(page.location.assign).not.toHaveBeenCalled();
    await openForm();
    expect(answer).toHaveBeenCalledTimes(2);
    expect(page.canPay()).toBe(true);
    expect(page.form.submit).not.toHaveBeenCalled();
  });

  it("goes where it's told only once it's pressed", async () => {
    await load();
    answer.mockImplementationOnce(redirectTo("/account"));
    page.hover();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(page.location.assign).not.toHaveBeenCalled();
    page.press();
    await settle();
    expect(page.location.assign.mock.calls).toEqual([["/account"]]);
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it("gives everything its 15 seconds from the press", async () => {
    await load();
    answer.mockReturnValue(new Promise(() => {}));
    page.hover();
    await vi.advanceTimersByTimeAsync(20_000);
    page.press();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(page.form.submit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expectStripesPage();
  });

  it("isn't lost if they press and close before it's answered, so the next press waits for it", async () => {
    let arrive = (_: Response) => {};
    await load();
    answer.mockReturnValueOnce(new Promise((resolve) => void (arrive = resolve)));
    page.hover();
    page.press();
    page.closing();
    page.press();
    await settle();
    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer.mock.calls[0][1].signal).toBeUndefined();
    arrive(Response.json({ clientSecret: "cs_first_secret" }));
    await settle();
    expect(answer).toHaveBeenCalledTimes(2);
    expect(stripe.secrets).toEqual(["cs_1_secret"]);
  });

  it("isn't done for people saving data", async () => {
    vi.stubGlobal("navigator", { connection: { saveData: true } });
    await load();
    page.hover();
    expect(answer).not.toHaveBeenCalled();
    await openForm();
    expect(page.canPay()).toBe(true);
  });
});

const VISA = { id: "pm_visa", title: "Visa ending in 4242", brand: "visa", expires: "12/27" };
const OTHER = { id: "pm_other", title: "Card ending in 4444", brand: "nobody_knows", expires: "01/30" };
/** Chooses the saved card in this place. */
const useSaved = (place: number) => page.rows[place].parts.input.press();
const useNew = () => page.parts.new.press();
/** Whether the card fields and their box can be seen, besides whatever else of the form can. */
const showsFields = () => page.shows().form && !page.parts.fields.classes.has(WAITING);
const says = () => !page.parts.problem.hidden && page.parts.problem.textContent;
const declines = (message = "Your card has been declined.") => void stripe.confirm.mockResolvedValueOnce(
  { type: "error", error: { message, code: "paymentFailed", paymentFailed: { declineCode: "generic_decline" } } });
async function confirm() {
  page.confirming();
  await settle();
}

describe("saved cards", () => {
  beforeEach(async () => {
    answer.mockImplementation(async () => Response.json({ clientSecret: "cs_1_secret", cards: [VISA, OTHER] }));
    await load();
  });
  /** Presses the button. Stripe's card fields have begun to load, and aren't ready. */
  async function openList() {
    page.press();
    await settle();
  }

  it("are listed with the first chosen, and can be used before Stripe's card fields are ready", async () => {
    page.press();
    expect(page.parts.pick.hidden).toBe(true);
    await settle();
    expect(page.parts.pick.hidden).toBe(false);
    expect(page.rows.map((row) => row.says())).toEqual([
      ["logo visa", VISA.title, "12/27", true], ["logo ", OTHER.title, "01/30", false],
    ]);
    expect(page.parts.new.checked).toBe(false);
    expect(page.shows()).toMatchObject({ outline: false, form: true });
    expect(showsFields()).toBe(false);
    // They load meanwhile, so that they're there at once if they're wanted.
    expect(stripe.cards[0].place).toBe(page.parts.card);
    await confirm();
    expect(stripe.confirm.mock.calls).toEqual([[{ paymentMethod: "pm_visa" }]]);
  });

  it("hides Stripe's own list and box, because Llama has them", async () => {
    await openList();
    expect(stripe.options[0].elementsOptions.savedPaymentMethod).toEqual({ enableSave: "never", enableRedisplay: "never" });
  });

  it("sends the one that is chosen, and never the box", async () => {
    await openForm();
    page.parts.save.press();
    useSaved(1);
    await confirm();
    expect(stripe.confirm.mock.calls).toEqual([[{ paymentMethod: "pm_other" }]]);
  });

  it("gives way to a new card at once, with its fields and box", async () => {
    await openForm();
    expect(showsFields()).toBe(false);
    useNew();
    expect([showsFields(), page.shows().outline]).toEqual([true, false]);
    page.parts.save.press();
    await confirm();
    expect(stripe.confirm.mock.calls).toEqual([[{ savePaymentMethod: true }]]);
  });

  it("shows the outline for a new card until its fields are ready, and goes back to a saved one meanwhile", async () => {
    await openList();
    useNew();
    expect(page.shows()).toMatchObject({ outline: true, form: false });
    useSaved(0);
    expect([page.shows().outline, page.shows().form, showsFields()]).toEqual([false, true, false]);
    useNew();
    stripe.cards[0].emit("ready");
    await settle();
    expect([page.shows().outline, showsFields()]).toEqual([false, true]);
  });

  it("aren't disturbed by the fields becoming ready, or by what Stripe says of them", async () => {
    await openList();
    declines();
    await confirm();
    stripe.cards[0].emit("change", { complete: false });
    stripe.cards[0].emit("ready");
    await settle();
    expect([showsFields(), says()]).toEqual([false, "Your card has been declined."]);
  });

  it.each([undefined, true, false])("always has words for a refusal, because there's no field to show it beside (fields complete: %s)", async (complete) => {
    await openForm();
    if (complete !== undefined) stripe.cards[0].emit("change", { complete });
    declines();
    await confirm();
    expect(says()).toBe("Your card has been declined.");
    declines("");
    await confirm();
    expect(says()).toBe(USUAL_PROBLEM);
  });

  it("takes the last problem away when another is chosen", async () => {
    await openForm();
    for (const choose of [() => useSaved(1), useNew]) {
      useSaved(0);
      declines();
      await confirm();
      expect(says()).toBe("Your card has been declined.");
      choose();
      expect(says()).toBe(false);
    }
  });

  it("can't be changed while paying, nor can the box", async () => {
    await openForm();
    const locked = () => [page.parts.pick.disabled, page.parts.save.disabled];
    let finish = (_: unknown) => {};
    stripe.confirm.mockReturnValueOnce(new Promise((resolve) => void (finish = resolve)));
    await confirm();
    expect(locked()).toEqual([true, true]);
    // Even if a press was already on its way.
    useSaved(1);
    useNew();
    expect(showsFields()).toBe(false);
    finish({ type: "error", error: { message: "No", code: null } });
    await settle();
    expect(locked()).toEqual([false, false]);
    await confirm();
    expect(stripe.confirm.mock.calls.map(([how]) => how)).toEqual([{ paymentMethod: "pm_visa" }, { paymentMethod: "pm_visa" }]);
  });

  it("aren't sent with Link or a wallet, and nor is the box", async () => {
    await openForm();
    page.parts.save.press();
    stripe.express[0].emit("confirm", event);
    await settle();
    expect(stripe.confirm.mock.calls).toEqual([[{ expressCheckoutConfirmEvent: event }]]);
  });

  it.each([["say that they failed", 0], ["take too long", 15_000]])("stay if the card fields %s, and only a new card leads to Stripe's page", async (how, wait) => {
    const fail = async () => {
      if (how.startsWith("say")) stripe.cards.at(-1).emit("loaderror", { error: { message: "No" } });
      await vi.advanceTimersByTimeAsync(wait);
    };
    await openList();
    await fail();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.form.submit).not.toHaveBeenCalled();
    expect(page.shows()).toMatchObject({ outline: false, form: true });
    declines();
    await confirm();
    expect(says()).toBe("Your card has been declined.");
    useSaved(1);
    await confirm();
    expect(stripe.confirm.mock.calls).toEqual([[{ paymentMethod: "pm_visa" }], [{ paymentMethod: "pm_other" }]]);
  });

  it.each([["say that they failed", 0], ["take too long", 15_000]])("don't matter if a new card is chosen and the card fields %s, before or after that", async (how, wait) => {
    for (const early of [true, false]) {
      await load();
      await openList();
      if (early) useNew();
      if (how.startsWith("say")) stripe.cards.at(-1).emit("loaderror", { error: { message: "No" } });
      await vi.advanceTimersByTimeAsync(wait);
      if (!early) useNew();
      await expectStripesPage();
    }
  });

  it("aren't cut off by that while paying, and lead there afterwards only if a new card is wanted", async () => {
    await openList();
    let finish = (_: unknown) => {};
    stripe.confirm.mockReturnValueOnce(new Promise((resolve) => void (finish = resolve)));
    await confirm();
    stripe.cards[0].emit("loaderror", { error: { message: "No" } });
    await settle();
    finish({ type: "error", error: { message: "Your card has been declined.", code: null } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(says()).toBe("Your card has been declined.");
    useSaved(1);
    expect(page.form.submit).not.toHaveBeenCalled();
    expect(page.canPay()).toBe(true);
    useNew();
    await expectStripesPage();
  });

  it("can still give way to a new card if its fields were only slow, during a payment", async () => {
    await openList();
    let finish = (_: unknown) => {};
    stripe.confirm.mockReturnValueOnce(new Promise((resolve) => void (finish = resolve)));
    await confirm();
    await vi.advanceTimersByTimeAsync(15_000);
    stripe.cards[0].emit("ready");
    finish({ type: "error", error: { message: "No", code: null } });
    await settle();
    useNew();
    expect(showsFields()).toBe(true);
    expect(page.form.submit).not.toHaveBeenCalled();
  });

  it("start afresh each time it's opened, with the box empty", async () => {
    await openForm();
    useNew();
    page.parts.save.press();
    page.closing();
    answer.mockImplementation(async () => Response.json({ clientSecret: "cs_2_secret", cards: [OTHER] }));
    page.press();
    expect([page.parts.pick.hidden, page.rows, page.parts.save.checked]).toEqual([true, [], false]);
    await settle();
    expect(page.rows.map((row) => row.says())).toEqual([["logo ", OTHER.title, "01/30", true]]);
    expect(showsFields()).toBe(false);
    await confirm();
    expect(stripe.confirm.mock.calls).toEqual([[{ paymentMethod: "pm_other" }]]);
  });

  it("come with an answer asked for before the press too", async () => {
    page.hover();
    await openForm();
    expect(answer).toHaveBeenCalledTimes(1);
    expect(page.rows).toHaveLength(2);
  });

  it.each([[[]], [undefined]])("show nothing to choose from without any (%o)", async (cards) => {
    answer.mockImplementation(async () => Response.json({ clientSecret: "cs_1_secret", cards }));
    page.press();
    await settle();
    expect(page.shows()).toMatchObject({ outline: true, form: false });
    stripe.cards[0].emit("ready");
    await settle();
    expect([page.parts.pick.hidden, page.rows, showsFields()]).toEqual([true, [], true]);
    await confirm();
    expect(stripe.confirm.mock.calls).toEqual([[{ savePaymentMethod: false }]]);
  });
});

describe("adding a card", () => {
  const AGREE = "/account/card/agree";
  /** What Llama was asked to note about saving the card. */
  const noted = () => answer.mock.calls.filter(([url]) => url === AGREE).map(([, init]) => String(init.body));
  /** What Llama says to that, in turn. After those, it notes it. */
  let replies: (() => Promise<Response>)[];
  const fails = async () => new Response("No", { status: 500 }), lost = async () => { throw new TypeError("Network down"); };

  beforeEach(async () => {
    replies = [];
    answer.mockImplementation(async (url, init) => {
      if (url !== AGREE) return Response.json({ clientSecret: "cs_card_secret" });
      return (replies.shift() ?? (async () => Response.json({ save: new URLSearchParams(String(init.body)).get("save") === "1" })))();
    });
    vi.stubGlobal("FormData", class { *[Symbol.iterator]() {} });
    await load({ address: "https://llama.test/account", adding: true });
  });

  it("starts on the country they pay from, but lets them change it", async () => {
    await openForm();
    expect(stripe.options[0].defaultValues).toEqual(FROM_NZ);
    expect(stripe.cards[0].options).not.toHaveProperty("fields");
  });

  it("opens the same way, and confirms with Stripe", async () => {
    await openForm();
    expect(answer.mock.calls[0][0]).toBe("https://llama.test/account/card");
    expect(String(answer.mock.calls[0][1].body)).toBe("");
    expect(stripe.secrets).toEqual(["cs_card_secret"]);
    expect(page.state()).toEqual({ opened: true, canPay: true });
    expect(showsFields()).toBe(true);
    // Only the options that were tried with such a session.
    expect(stripe.options[0].elementsOptions).not.toHaveProperty("savedPaymentMethod");
    await confirm();
    expect(stripe.confirm.mock.calls).toEqual([[]]);
    expect(noted()).toEqual([]);
  });

  it("has Llama note that the box is ticked, and only then confirms", async () => {
    let arrive = () => {};
    replies = [() => new Promise((resolve) => void (arrive = () => resolve(Response.json({ save: true }))))];
    await openForm();
    page.parts.save.press();
    await confirm();
    expect(noted()).toEqual(["session=cs_card&save=1"]);
    expect(stripe.confirm).not.toHaveBeenCalled();
    // Nor can anything be changed meanwhile.
    expect([page.parts.confirm, page.parts.close, page.parts.save].map((part) => part.disabled)).toEqual([true, true, true]);
    arrive();
    await settle();
    expect(stripe.confirm.mock.calls).toEqual([[]]);
  });

  it("notes it once however often it's tried, and takes it out if they untick the box", async () => {
    await openForm();
    page.parts.save.press();
    for (let i = 0; i < 2; i++) {
      declines();
      await confirm();
    }
    expect(noted()).toHaveLength(1);
    page.parts.save.press(false);
    await confirm();
    expect(noted()).toEqual(["session=cs_card&save=1", "session=cs_card&save="]);
    expect(stripe.confirm).toHaveBeenCalledTimes(3);
  });

  it.each<[string, () => Promise<Response>]>([
    ["fails", fails], ["is lost", lost], ["is refused", async () => Response.json({}, { status: 409 })],
    ["leads somewhere else", async () => Response.json({ redirect: "/login" })], ["says the opposite", async () => Response.json({ save: false })],
  ])("confirms nothing if that %s, and then only takes the same answer, because a late one could still undo another", async (_, reply) => {
    replies = [reply];
    await openForm();
    page.parts.save.press();
    await confirm();
    expect(stripe.confirm).not.toHaveBeenCalled();
    expect(says()).toBe(UNSURE);
    expect(page.parts.confirm.disabled).toBe(false);
    page.parts.save.press(false);
    expect(says()).toBe(false);
    await confirm();
    expect(says()).toBe(FIXED);
    expect(stripe.confirm).not.toHaveBeenCalled();
    page.parts.save.press();
    declines();
    await confirm();
    expect(noted()).toEqual(["session=cs_card&save=1", "session=cs_card&save=1"]);
    expect(stripe.confirm).toHaveBeenCalledTimes(1);
    // Being sure now doesn't stop the first from arriving late.
    page.parts.save.press(false);
    await confirm();
    expect(says()).toBe(FIXED);
    expect([noted().length, stripe.confirm.mock.calls.length]).toEqual([2, 1]);
    // A new session has nothing on its way.
    page.closing();
    await openForm();
    await confirm();
    expect(stripe.confirm).toHaveBeenCalledTimes(2);
  });

  it("does the same if it can't be sure that it was taken out", async () => {
    await openForm();
    page.parts.save.press();
    declines();
    await confirm();
    replies = [lost];
    page.parts.save.press(false);
    await confirm();
    expect(says()).toBe(UNSURE);
    page.parts.save.press();
    await confirm();
    expect(says()).toBe(FIXED);
    page.parts.save.press(false);
    await confirm();
    expect(stripe.confirm).toHaveBeenCalledTimes(2);
    expect(noted()).toEqual(["session=cs_card&save=1", "session=cs_card&save=", "session=cs_card&save="]);
  });

  it("says that the form has expired if Llama says that its page is closed, whatever they choose, until it's opened again", async () => {
    const closed = async () => Response.json({}, { status: 410 });
    replies = [closed, closed];
    await openForm();
    page.parts.save.press();
    for (let i = 0; i < 2; i++) {
      await confirm();
      expect(says()).toBe(EXPIRED_WORDS);
    }
    expect(stripe.confirm).not.toHaveBeenCalled();
    page.closing();
    await openForm();
    page.parts.save.press();
    await confirm();
    expect(stripe.confirm).toHaveBeenCalledTimes(1);
  });

  it("gives up on an answer that never comes", async () => {
    vi.stubGlobal("AbortSignal", { timeout: (ms: number) => ms });
    await openForm();
    page.parts.save.press();
    await confirm();
    expect(answer.mock.calls.at(-1)![1].signal).toBe(15_000);
  });

  it("starts without the box or what was noted for the last session", async () => {
    await openForm();
    page.parts.save.press();
    declines();
    await confirm();
    page.closing();
    await openForm();
    expect(page.parts.save.checked).toBe(false);
    page.parts.save.press();
    await confirm();
    expect(noted()).toHaveLength(2);
  });

  it("notes nothing for Link or a wallet", async () => {
    await openForm();
    page.parts.save.press();
    stripe.express[0].emit("confirm", event);
    await settle();
    expect(noted()).toEqual([]);
    expect(stripe.confirm.mock.calls).toEqual([[{ expressCheckoutConfirmEvent: event }]]);
  });

  it("asks before the press too", async () => {
    page.hover();
    await openForm();
    expect(answer).toHaveBeenCalledTimes(1);
    expect(stripe.secrets).toEqual(["cs_card_secret"]);
  });

  it("uses Stripe's page if the form can't be shown", async () => {
    page.press();
    await vi.advanceTimersByTimeAsync(15_000);
    await expectStripesPage();
  });
});

it("looks like Llama", async () => {
  await load();
  await openForm();
  expect(stripe.options[0].elementsOptions.appearance).toMatchObject({
    variables: { colorPrimary: "--red", colorText: "--ink", colorDanger: "--red-dark", borderRadius: "3px", fontSizeBase: "17px" },
  });
});
