import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import styles from "../public/styles.css?raw";
import type { User } from "../src/auth";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import { catchLogs, ensureCustomer, from, get, NOW, readPage, resetDb, signIn, stopClock, subscribe } from "./helpers";

// The page that the pop-up opens on, as the server sends it. What public/pay.js does with it is in pay-script.test.ts.

const POPUP = "data-pay-popup", FORM = '<form class="stack edit" method="post" action="/premium/checkout" data-pay="true">';

let stripe: FakeStripe;
let user: User;
let cookie: string;
let logs: ReturnType<typeof catchLogs>;

beforeEach(async () => {
  await resetDb();
  stopClock(NOW);
  stripe = fakeStripe();
  ({ user, cookie } = await signIn());
  logs = catchLogs();
});

const policyOf = (response: Response) => Object.fromEntries(response.headers.get("content-security-policy")!
  .split("; ").map((directive) => [directive.split(" ")[0], directive.split(" ").slice(1)]));

/** The pop-up's HTML, and for each plan, what it says and the words on Llama's button. */
async function readPopup(path = "/premium") {
  const { html, main } = await readPage(path, { cookie });
  const popup = html.slice(html.indexOf("</footer>")).split("</body>")[0];
  const usual = popup.match(/data-pay-confirm="true"[^>]*>([^<]*)<\/button>/)![1];
  const says = (plan: string) => {
    const [, own, text] = popup.match(new RegExp(`<p data-pay-plan="${plan}"(?: data-pay-button="([^"]*)")? hidden="">([^<]*)</p>`))!;
    return [text, own ?? usual];
  };
  return { html, main, popup, says };
}

describe("the pop-up", () => {
  it("is on the page, hidden, labelled and with a way to close it", async () => {
    const { popup, main, html } = await readPopup();
    expect(popup).toMatch(/^<\/footer><div class="pay" data-pay-popup="true" [^>]*hidden=""/);
    expect(popup).toMatch(/<div class="pay-panel" role="dialog" aria-modal="true" aria-labelledby="pay-title" tabindex="-1">/);
    expect(popup).toContain('<h2 id="pay-title">Start your free trial</h2>');
    expect(popup).toContain('data-pay-expired="This form has expired. Close it and start again."');
    expect(popup).toMatch(/<button type="button" [^>]*data-pay-close="true">Close<\/button>/);
    expect(popup).toMatch(/<p class="problem" role="alert" data-pay-problem="true" hidden="">[^<]+<\/p>/);
    // <dialog> would cover the bank's approval step.
    expect(popup).not.toContain("<dialog");
    // Beside the page's own parts, so that they can be shut off while it's open.
    expect(main).not.toContain(POPUP);
    expect(html).not.toMatch(/ style="| on\w+="/);
  });

  it("tells the script what it needs, and nothing secret", async () => {
    const { html, main, popup } = await readPopup();
    expect(main).toContain(FORM);
    expect(html).toContain('<script src="/pay.js" defer=""></script>');
    expect(popup).toContain('data-key="pk_test_fake"');
    expect(html).not.toMatch(/sk_test|whsec/);
  });

  it("has the card fields first, then Llama's button, then the other ways to pay", async () => {
    const { popup } = await readPopup();
    const order = ["data-pay-card", "data-pay-problem", "data-pay-confirm", "data-pay-others", '<p class="pay-or">or</p>', "data-pay-express"];
    const places = order.map((part) => popup.indexOf(part));
    expect(places).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
    // Neither can be seen until pay.js says that it's ready.
    expect(popup).toContain('<div class="pay-form pay-waiting" data-pay-form="true">');
    expect(popup).toContain('<div class="pay-others pay-waiting" data-pay-others="true">');
  });

  it("grows downwards only, so that nothing moves when the other ways to pay arrive at the end", async () => {
    const { popup } = await readPopup();
    // They're the last part of the last part.
    expect(popup).toMatch(/<div data-pay-express="true"><\/div>(<\/div>)+$/);
    // Placed by its top. In the middle, it would move up by half of whatever is added.
    expect(styles).toMatch(/\n\.pay \{[^}]*place-items: start center;/);
    expect(styles).toMatch(/\n\.pay-panel \{[^}]*scrollbar-gutter: stable;/);
  });

  it("links to the terms and refund policy under Llama's button, in a new tab so that the form isn't lost", async () => {
    const link = (path: string, words: string) =>
      `<a href="${path}" target="_blank" rel="noopener">${words}<span class="unseen"> (opens in a new tab)</span></a>`;
    const links = `</button><p>Read our ${link("/terms", "terms")} and ${link("/refunds", "refund policy")}.</p><div class="pay-others`;
    expect((await readPopup()).popup).toContain(links);
    await subscribe(stripe, user, { status: "canceled", trial_start: 1_790_000_000 });
    expect((await readPopup()).popup).toContain(links);
  });

  it("shows an outline while it loads, which screen readers hear as Loading", async () => {
    const { popup } = await readPopup();
    expect(popup).toContain('<p class="unseen" role="status" data-pay-loading="true">Loading</p>');
    expect(popup).toMatch(/<div class="pay-outline" data-pay-outline="true" aria-hidden="true">/);
  });

  it("says once when a trial ends and what it costs then", async () => {
    const { says, popup } = await readPopup();
    expect(says("yearly")).toEqual(["Free until 5 January, then A$59 a year.", "Start free trial"]);
    expect(says("monthly")).toEqual(["Free until 5 January, then A$12 a month.", "Start free trial"]);
    expect(popup).not.toMatch(/due today|first charge|cancel any time/i);
    expect(popup).toContain('data-pay-busy="Saving…"');
    expect(popup).toContain('<p class="unseen" role="status" data-pay-status="true"></p>');
  });

  it("has the price on the button for someone who has subscribed before", async () => {
    await subscribe(stripe, user, { status: "canceled", trial_start: 1_790_000_000 });
    const { says, popup } = await readPopup();
    expect(says("yearly")).toEqual(["Yearly plan, A$59 a year.", "Pay A$59"]);
    expect(says("monthly")).toEqual(["Monthly plan, A$12 a month.", "Pay A$12"]);
    expect(popup).toContain('<h2 id="pay-title">Subscribe</h2>');
    expect(popup).toContain('data-pay-busy="Paying…"');
    expect(popup).not.toMatch(/trial/);
  });

  it("uses the currency and date of the country chosen", async () => {
    stopClock(Date.UTC(2026, 11, 29, 14));
    expect((await readPopup("/premium?country=NZ")).says("monthly")[0]).toBe("Free until 6 January, then NZ$15 a month.");
    expect((await readPopup("/premium?country=SG")).says("yearly")[0]).toBe("Free until 5 January, then S$50 a year.");
    await subscribe(stripe, user, { status: "canceled", trial_start: 1_790_000_000 });
    expect((await readPopup("/premium?country=NZ")).says("monthly")).toEqual(["Monthly plan, NZ$15 a month.", "Pay NZ$15"]);
  });

  it.each([["AU", "Australia"], ["NZ", "New Zealand"], ["SG", "Singapore"]])("says which country the price is for, and gives it to Stripe (%s)", async (code, name) => {
    // Wherever they are now.
    const { popup } = await readPopup(`/premium?country=${code}`);
    expect(popup).toContain(`<p>You're paying from ${name}. To change country, close this and choose another on the page.</p>`);
    expect(popup).toContain(`data-pay-country="${code}"`);
  });
});

describe("where there's nothing to pay here", () => {
  /** The page works as it did before there was a pop-up. */
  async function expectNoPopup(path: string, o: Parameters<typeof get>[1] = {}) {
    const response = await get(path, o);
    const html = await response.text();
    for (const part of [POPUP, "data-pay", "pay.js", "js.stripe.com", "pk_test"]) expect(html).not.toContain(part);
    expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin");
    expect(response.headers.get("content-security-policy")).toBe(
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; "
      + "form-action 'self' https://checkout.stripe.com https://invoice.stripe.com");
    return html;
  }

  it("has no pop-up for someone signed out, subscribed, or somewhere it isn't sold", async () => {
    await expectNoPopup("/premium");
    await expectNoPopup("/premium", { cookie, ...from("FR") });
    await subscribe(stripe, user);
    await expectNoPopup("/premium?pay=1", { cookie });
    expect(logs.text()).toBe("");
  });

  it("has none on other pages", async () => {
    for (const path of ["/", "/trips", "/new", "/account", "/login", "/nowhere"]) await expectNoPopup(path, { cookie });
  });

  it("uses Stripe's page if there's no publishable key, and logs one line", async () => {
    for (const key of [undefined, ""]) {
      logs.warn.mockClear();
      const html = await expectNoPopup("/premium", { cookie, env: { STRIPE_PUBLISHABLE_KEY: key } });
      expect(html).toContain('<form class="stack edit" method="post" action="/premium/checkout">');
      expect(html).toContain("Start 7-day free trial</button>");
      expect(logs.warn).toHaveBeenCalledTimes(1);
      expect(logs.text()).toContain("STRIPE_PUBLISHABLE_KEY");
    }
  });

  it("sells nothing if the key is wrong", async () => {
    for (const key of ["sk_test_fake", "pk_live_x"]) {
      const html = await expectNoPopup("/premium", { cookie, env: { STRIPE_PUBLISHABLE_KEY: key } });
      expect(html).toContain("Premium isn&#39;t open to new members right now.");
      expect(html).not.toContain(key);
    }
  });
});

describe("the security policy with the pop-up", () => {
  it("allows Stripe's form and nothing else", async () => {
    await ensureCustomer(env, user, "AU");
    const policy = policyOf(await get("/premium", { cookie }));
    expect(policy).toEqual({
      "default-src": ["'self'"], "object-src": ["'none'"], "base-uri": ["'none'"], "frame-ancestors": ["'none'"],
      "form-action": ["'self'", "https://checkout.stripe.com", "https://invoice.stripe.com"],
      "script-src": ["'self'", "https://js.stripe.com", "https://*.js.stripe.com"],
      "frame-src": ["https://js.stripe.com", "https://*.js.stripe.com", "https://hooks.stripe.com", "https://link.com", "https://*.link.com"],
      "connect-src": ["'self'", "https://api.stripe.com", "https://link.com", "https://*.link.com"],
      "img-src": ["'self'", "https://*.link.com"],
    });
  });

  it("lets a wallet's window reach the page, and leaves the other security headers as they are", async () => {
    const [here, elsewhere] = [await get("/premium", { cookie }), await get("/trips", { cookie })];
    const others = (r: Response) => Object.fromEntries([...r.headers].filter(([name]) => name !== "content-security-policy"));
    expect(others(elsewhere)["cross-origin-opener-policy"]).toBe("same-origin");
    expect(others(here)).toEqual({ ...others(elsewhere), "cross-origin-opener-policy": "same-origin-allow-popups" });
  });
});
