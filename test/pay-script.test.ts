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
  classList = { add: (c: string) => void this.classes.add(c), remove: (c: string) => void this.classes.delete(c) };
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

function makePage(mode: string, address: string) {
  const parts = Object.fromEntries(["close", "loading", "problem", "form"].map((name) => [name, new El()]));
  const popup = new El(), panel = new El(), button = new El(), header = new El(), main = new El();
  const summaries = ["yearly", "monthly"].map((plan) => Object.assign(new El(), { dataset: { payPlan: plan }, hidden: true }));
  popup.hidden = true;
  popup.dataset = { key: "pk_test_fake", mode };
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
  const documentElement = new El();
  const document = {
    documentElement, body: new El(), head: { append: (script: any) => void scripts.push(script) },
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
    closing: () => void parts.close.dispatchEvent(new Event("click")),
    state: () => ({ opened: !popup.hidden, canPay: page.canPay() }),
    document,
  };
  return page;
}

/** Stripe's side, holding each step until the test lets it go. */
function makeStripe() {
  const forms: any[] = [];
  const element = () => {
    const handlers: Record<string, (event?: any) => any> = {};
    const made = {
      mounted: false, destroyed: false, on: (name: string, handler: any) => void (handlers[name] = handler),
      mount: () => void (made.mounted = true), destroy: () => void (made.destroyed = true),
      emit: (name: string, event?: any) => handlers[name]?.(event), handlers,
    };
    forms.push(made);
    return made;
  };
  const fake = {
    forms, secrets: [] as string[], options: [] as any[], confirm: vi.fn(),
    live: () => forms.filter((f) => f.mounted && !f.destroyed),
    loadActions: vi.fn(async (): Promise<any> => ({ type: "success", actions: { confirm: fake.confirm } })),
    framed: vi.fn(async (): Promise<any> => element()),
    make: vi.fn((_key: string) => ({
      initCheckoutFormSdk: (o: any) => {
        fake.secrets.push(o.clientSecret);
        fake.options.push(o);
        return { loadActions: fake.loadActions, createForm: element };
      },
      createEmbeddedCheckoutPage: (o: any) => {
        fake.secrets.push(o.clientSecret);
        return fake.framed();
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
async function load({ mode = "form", address = "https://llama.test/premium", script = "loads" } = {}) {
  page = makePage(mode, address);
  for (const name of ["document", "location", "history"] as const) vi.stubGlobal(name, page[name]);
  vi.resetModules();
  const file = "../public/pay.js";
  await import(/* @vite-ignore */ file);
  if (script === "loads") page.scripts[0].onload();
  if (script === "fails") page.scripts[0].onerror();
  await settle();
}

/** Presses the button and waits until Stripe's form can be used. */
async function openForm() {
  page.press();
  await settle();
  stripe.forms.at(-1).emit("ready");
  await settle();
}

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
  for (const form of stripe.forms) form.emit("ready");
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
    expect(page.panel.focus).toHaveBeenCalled();
    expect(page.behind.map((part) => part.inert)).toEqual([true, true]);
    await settle();
    const [url, init] = answer.mock.calls[0];
    expect([url, init.method, String(init.body)]).toEqual([page.form.action, "POST", "plan=yearly"]);
    expect(init.headers).toEqual({ Accept: "application/json" });
    stripe.forms[0].emit("ready");
    await settle();
    expect(page.parts.loading.hidden).toBe(true);
    expect(stripe.secrets).toEqual(["cs_1_secret"]);
    expect(stripe.make).toHaveBeenCalledWith("pk_test_fake");
    expect(page.canPay()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.form.submit).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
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
    expect(stripe.forms).toHaveLength(1);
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
    expect(stripe.forms).toEqual([]);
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
  it.each(["the button", "Escape", "Escape in Stripe's form"])("with %s takes the form away and gives the button back", async (how) => {
    await load();
    await openForm();
    if (how === "the button") page.closing();
    else if (how === "Escape") escape();
    else stripe.forms[0].emit("escape");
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
    expect(stripe.live()).toEqual([stripe.forms[1]]);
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
    expect(stripe.live()).toHaveLength(1);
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
    stripe.forms[0].emit("loaderror", { error: { message: "No" } });
    await settle();
    await expectStripesPage();
  });

  it("even if Stripe's form can't be taken away tidily", async () => {
    await load();
    page.press();
    await settle();
    page.parts.form.append("Stripe's frame");
    stripe.forms[0].destroy = () => { throw new Error("Already gone"); };
    stripe.forms[0].emit("loaderror", { error: { message: "No" } });
    await settle();
    expect(page.form.submit).toHaveBeenCalledTimes(1);
    expect(page.parts.form.children).toEqual([]);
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

describe("paying", () => {
  const event = { source: "checkout-form-pay-button" };
  /** Presses Pay in Stripe's form. Gives a way to finish it. */
  async function pressPay() {
    let finish = (_: unknown) => {}, fail = (_: Error) => {};
    stripe.confirm.mockReturnValueOnce(new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    void stripe.forms[0].emit("confirm", event);
    await settle();
    return { finish: async (result: unknown) => (finish(result), settle()), fail: async () => (fail(new Error("Oh no")), settle()) };
  }

  it("confirms what Stripe's form asks for, and can't be closed half way", async () => {
    await load();
    await openForm();
    const { finish } = await pressPay();
    expect(stripe.confirm.mock.calls).toEqual([[{ formConfirmEvent: event }]]);
    expect(page.parts.close.disabled).toBe(true);
    // So that screen readers can reach the bank's step, which Stripe opens outside the pop-up.
    expect(page.panel.attributes).not.toHaveProperty("aria-modal");
    page.closing();
    escape();
    expect(page.state()).toEqual({ opened: true, canPay: true });
    // Stripe then goes to the welcome page by itself.
    await finish({ type: "success" });
    escape();
    expect(page.state().opened).toBe(true);
    expect(page.form.submit).not.toHaveBeenCalled();
    expect(page.location.assign).not.toHaveBeenCalled();
  });

  it("leaves a declined card to Stripe's form, and can then be tried again or closed", async () => {
    await load();
    await openForm();
    await (await pressPay()).finish({ type: "error", error: { message: "Declined" } });
    expect(page.parts.problem.hidden).toBe(true);
    expect(page.panel.attributes["aria-modal"]).toBe("true");
    await (await pressPay()).finish({ type: "error", error: { message: "Declined" } });
    expect(stripe.confirm).toHaveBeenCalledTimes(2);
    page.closing();
    expect(page.state()).toEqual(CLOSED);
    expect(page.form.submit).not.toHaveBeenCalled();
  });

  it("says so if confirming throws, and lets them try again", async () => {
    await load();
    await openForm();
    await (await pressPay()).fail();
    expect(page.parts.problem.hidden).toBe(false);
    expect(page.parts.close.disabled).toBe(false);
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
    stripe.forms[0].emit("loaderror", { error: { message: "No" } });
    await settle();
    expect(page.form.submit).not.toHaveBeenCalled();
    expect(page.canPay()).toBe(true);
    await finish({ type: "error", error: { message: "Declined" } });
    page.closing();
    expect(page.state()).toEqual(CLOSED);
  });

  /** Something late from Stripe's first form, such as a wallet's window that was still open. */
  async function lateFromFirst(name: string) {
    void stripe.forms[0].emit(name, event);
    await settle();
  }

  it("takes nothing once the pop-up is closed", async () => {
    await load();
    await openForm();
    page.closing();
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
    await lateFromFirst("confirm");
    expect(stripe.confirm).not.toHaveBeenCalled();
    await expectStripesPage();
  });

  it("isn't affected by an earlier try, after opening again for another plan", async () => {
    stripe.confirm.mockRejectedValue(new Error("Oh no"));
    await load();
    await openForm();
    page.closing();
    page.form.elements.plan.value = "monthly";
    await openForm();
    for (const name of ["confirm", "escape"]) await lateFromFirst(name);
    expect(stripe.confirm).not.toHaveBeenCalled();
    expect(page.state()).toEqual({ opened: true, canPay: true });
    expect(page.parts.close.disabled).toBe(false);
    expect(page.panel.attributes["aria-modal"]).toBe("true");
    expect(page.parts.problem.hidden).toBe(true);
    // The new one still works.
    await stripe.forms[1].emit("confirm", event);
    expect(stripe.confirm).toHaveBeenCalledTimes(1);
    stripe.forms[1].emit("escape");
    expect(page.state()).toEqual(CLOSED);
  });

  it("isn't affected by how an earlier try ends, if Stripe had asked twice", async () => {
    await load();
    await openForm();
    const [first, second] = [await pressPay(), await pressPay()];
    await first.finish({ type: "error", error: { message: "Declined" } });
    page.closing();
    await openForm();
    stripe.confirm.mockReturnValueOnce(new Promise(() => {}));
    void stripe.forms[1].emit("confirm", event);
    await second.fail();
    // The new try is still paying.
    expect(page.parts.close.disabled).toBe(true);
    expect(page.parts.problem.hidden).toBe(true);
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

it("looks like Llama", async () => {
  await load();
  await openForm();
  expect(stripe.options[0].appearance).toMatchObject({
    variables: { colorPrimary: "--red", colorText: "--ink", colorDanger: "--red-dark", borderRadius: "3px", fontSizeBase: "17px" },
  });
  // Not supported by this form.
  expect(stripe.options[0].appearance).not.toHaveProperty("rules");
});

describe("with Stripe's whole page in the pop-up instead", () => {
  it("shows it, and closes it", async () => {
    await load({ mode: "embedded_page" });
    page.press();
    await settle();
    expect(stripe.secrets).toEqual(["cs_1_secret"]);
    expect(page.canPay()).toBe(true);
    expect(page.parts.loading.hidden).toBe(true);
    page.closing();
    expect(page.state()).toEqual(CLOSED);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(page.form.submit).not.toHaveBeenCalled();
  });

  it("never shows it if it arrives after closing, or after going to Stripe's page", async () => {
    for (const leave of [() => page.closing(), () => vi.advanceTimersByTimeAsync(15_000)]) {
      await load({ mode: "embedded_page" });
      const late = await stripe.framed();
      let arrive = () => {};
      stripe.framed.mockReturnValueOnce(new Promise((resolve) => void (arrive = () => resolve(late))));
      page.press();
      await settle();
      await leave();
      arrive();
      await settle();
      expect(late).toMatchObject({ mounted: false, destroyed: true });
    }
  });

  it("uses Stripe's page if it can't be made", async () => {
    stripe.framed.mockRejectedValue(new Error("No"));
    await load({ mode: "embedded_page" });
    page.press();
    await settle();
    await expectStripesPage();
  });
});
