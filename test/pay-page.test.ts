import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { User } from "../src/auth";
import { ensureCustomer } from "../src/billing";
import { POPUP_MODE } from "../src/checkout";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import { catchLogs, from, get, NOW, readPage, resetDb, signIn, stopClock, subscribe } from "./helpers";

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

/** The pop-up's HTML, and the words of its summary for each plan. */
async function readPopup(path = "/premium") {
  const { html, main } = await readPage(path, { cookie });
  const popup = html.slice(html.indexOf("</footer>")).split("</body>")[0];
  const words = (part: string) => part.replace(/<\/d[td]>/g, " ").replace(/<[^>]+>/g, "").trim().replace(/ +/g, " ");
  const summary = (plan: string) => words(popup.match(new RegExp(`<dl[^>]*data-pay-plan="${plan}".*?</dl>`, "s"))![0]);
  return { html, main, popup, summary };
}

describe("the pop-up", () => {
  it("is on the page, hidden, labelled and with a way to close it", async () => {
    const { popup, main, html } = await readPopup();
    expect(popup).toMatch(/^<\/footer><div class="pay" data-pay-popup="true" [^>]*hidden=""/);
    expect(popup).toMatch(/<div class="pay-panel" role="dialog" aria-modal="true" aria-labelledby="pay-title" tabindex="-1">/);
    expect(popup).toContain('<h2 id="pay-title">Start your free trial</h2>');
    expect(popup).toMatch(/<button type="button" [^>]*data-pay-close="true">Close<\/button>/);
    expect(popup).toMatch(/<p class="problem" role="alert" data-pay-problem="true" hidden="">[^<]+<\/p>/);
    expect(popup).toContain('<div data-pay-form="true"></div>');
    expect(popup).toContain("Cancel any time in your account.");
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
    expect(popup).toContain(`data-key="pk_test_fake" data-mode="${POPUP_MODE}"`);
    expect(html).not.toMatch(/sk_test|whsec/);
  });

  it("shows each plan, what is due today and the first charge during a trial", async () => {
    const { summary, popup } = await readPopup();
    expect(summary("yearly")).toBe("Plan Llama Premium, yearly Due today A$0 First charge A$59 on 5 January, then every year");
    expect(summary("monthly")).toBe("Plan Llama Premium, monthly Due today A$0 First charge A$12 on 5 January, then every month");
    expect(popup.match(/<dl[^>]*hidden=""/g)).toHaveLength(2);
  });

  it("shows the price as due today to someone who has subscribed before", async () => {
    await subscribe(stripe, user, { status: "canceled", trial_start: 1_790_000_000 });
    const { summary, popup } = await readPopup();
    expect(summary("yearly")).toBe("Plan Llama Premium, yearly Due today A$59 First charge A$59 today, then every year");
    expect(popup).toContain('<h2 id="pay-title">Subscribe</h2>');
    expect(popup).not.toMatch(/trial/);
  });

  it("uses the currency and date of the country chosen", async () => {
    stopClock(Date.UTC(2026, 11, 29, 14));
    expect((await readPopup("/premium?country=NZ")).summary("monthly"))
      .toBe("Plan Llama Premium, monthly Due today NZ$0 First charge NZ$15 on 6 January, then every month");
    expect((await readPopup("/premium?country=SG")).summary("yearly")).toContain("S$50 on 5 January");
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
      + "form-action 'self' https://checkout.stripe.com https://billing.stripe.com");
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
      expect(html).toContain("Premium is coming soon");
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
      "form-action": ["'self'", "https://checkout.stripe.com", "https://billing.stripe.com"],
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
