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
  focus = vi.fn();
  scrollIntoView = vi.fn();
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  removeAttribute(name: string) { delete this.attributes[name]; }
  replaceChildren(...children: unknown[]) { this.children = children; }
  append(...children: unknown[]) { this.children.push(...children); }
}

/** Lets everything that is ready to happen happen. */
const settle = () => vi.advanceTimersByTimeAsync(0);
const CLOSED = { opened: false, canPay: false };
/** What the page says if Stripe doesn't say what went wrong. */
const USUAL_PROBLEM = "Something went wrong.";
const WAITING = "pay-waiting";

/** Browsers ignore a press on a button that is disabled. */
const click = (button: El) => void (button.disabled || button.dispatchEvent(new Event("click")));

function makePage(address: string) {
  const parts = Object.fromEntries(["close", "loading", "outline", "form", "card", "problem", "confirm", "others", "express"]
    .map((name) => [name, new El()]));
  parts.problem.textContent = USUAL_PROBLEM;
  parts.confirm.textContent = "Start free trial";
  for (const part of [parts.form, parts.others]) part.classes.add(WAITING);
  const popup = new El(), panel = new El(), button = new El(), header = new El(), main = new El();
  const summaries = ["yearly", "monthly"].map((plan) => Object.assign(new El(), { dataset: { payPlan: plan }, hidden: true }));
  popup.hidden = true;
  popup.dataset = { key: "pk_test_fake" };
  const form = Object.assign(new El(), {
    action: "https://llama.test/premium/checkout", elements: { plan: { value: "yearly" } },
    querySelector: () => button,
    submit: vi.fn(() => { page.sentWith = page.canPay(); }),
  });
  Object.assign(popup, {
    querySelector: (selector: string) => (selector === "[role=dialog]" ? panel : parts[selector.match(/^\[data-pay-(\w+)\]$/)![1]]),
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
    popup, panel, button, form, parts, summaries, behind: [header, main], documentElement, scripts,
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
      getSession: () => ({ total: { total: { get amount() { fake.readTotal = true; return "A$0.00"; } } } }),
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
async function load({ address = "https://llama.test/premium", script = "loads", button = true } = {}) {
  page = makePage(address);
  if (!button) delete page.parts.confirm;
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
    expect(Object.keys(stripe.options[0])).toEqual(["clientSecret", "elementsOptions"]);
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
    expect(stripe.cards[0].options).toEqual({ layout: "tabs", wallets: { link: "never", applePay: "never", googlePay: "never" } });
    expect(stripe.cards[0].place).toBe(page.parts.card);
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

  it("does nothing on a page from before Llama had its own button, so its form leads to Stripe's page", async () => {
    await load({ button: false, script: "isn't asked for" });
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
      paymentMethods: { link: "auto", applePay: "auto", googlePay: "auto", amazonPay: "never", klarna: "never", paypal: "never" },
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

const event = { expressPaymentType: "link" };

describe.each<[string, () => unknown, unknown[]]>([
  ["Llama's button", () => page.confirming(), []],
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
  const declined = (message = "Your card was declined.") => ({ type: "error", error: { message } });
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
    expect(page.parts.problem).toMatchObject({ hidden: false, textContent: "Your card was declined." });
    expect(page.parts.problem.scrollIntoView).toHaveBeenCalled();
    expect(page.panel.attributes["aria-modal"]).toBe("true");
    expect(waiting()).toEqual([false, false, false]);
    expect(stripe.live()).toEqual(before);
    const again = await pressPay();
    expect(page.parts.problem.hidden).toBe(true);
    await again.finish(declined("Your card number is incomplete."));
    expect(page.parts.problem).toMatchObject({ hidden: false, textContent: "Your card number is incomplete." });
    expect(stripe.confirm).toHaveBeenCalledTimes(2);
    page.closing();
    expect(page.state()).toEqual(CLOSED);
    expect(page.form.submit).not.toHaveBeenCalled();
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

describe("changing a card", () => {
  beforeEach(async () => {
    answer.mockImplementation(async () => Response.json({ clientSecret: "cs_card_secret" }));
    vi.stubGlobal("FormData", class { *[Symbol.iterator]() {} });
    await load({ address: "https://llama.test/account" });
    // That form has only its button, and its pop-up has no plans.
    Object.assign(page.form, { action: "https://llama.test/account/card", elements: {} });
    page.summaries.length = 0;
  });

  it("opens the same way, and confirms with Stripe", async () => {
    await openForm();
    expect(answer.mock.calls[0][0]).toBe("https://llama.test/account/card");
    expect(String(answer.mock.calls[0][1].body)).toBe("");
    expect(stripe.secrets).toEqual(["cs_card_secret"]);
    expect(page.state()).toEqual({ opened: true, canPay: true });
    page.confirming();
    await settle();
    expect(stripe.confirm.mock.calls).toEqual([[]]);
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
