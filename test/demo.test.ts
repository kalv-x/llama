import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import packageJson from "../package.json";
import { connectDemo, demoAddress, demoKeyProblem, uploadArgs } from "../scripts/demo";
import { type Env, STRIPE_API_VERSION, WEBHOOK_EVENTS } from "../src/config";
import { makePlan } from "../src/planner";
import { membersOn, SANDBOX_ONLINE, salesOn, salesProblem, stripeFor } from "../src/stripe";
import demoSettings from "../wrangler.demo.jsonc?raw";
import realSettings from "../wrangler.jsonc?raw";
import { type FakeStripe, fakeStripe } from "./fake-stripe";
import { catchLogs, get, resetDb, signIn, subscribe } from "./helpers";

const DEMO = { DEMO: "true", SHOW_CODES: "true" } satisfies Partial<Env>;
const CARD = "4242 4242 4242 4242";
const text = async (path: string, o: Parameters<typeof get>[1] = {}) => (await get(path, o)).text();
/** The part of the page that opens to pay. */
const popupOf = (html: string) => html.slice(html.indexOf("data-pay-popup"));

beforeEach(resetDb);

describe("the demo", () => {
  it("says so on every page, and which card to use", async () => {
    for (const path of ["/", "/premium", "/login", "/terms", "/nowhere"]) {
      const html = await text(path, { env: DEMO });
      expect(html).toContain("This is a demo.");
      expect(html).toContain("made-up email");
      expect(html).toContain(CARD);
      expect(html).not.toContain("This is a test site.");
    }
  });

  it("only mentions paying once it's connected to Stripe, and made-up emails while any works", async () => {
    const alone = await text("/", { env: { ...DEMO, STRIPE_SECRET_KEY: "" } });
    expect(alone).toContain("made-up email");
    expect(alone).not.toContain(CARD);
    const emailed = await text("/", { env: { DEMO: "true" } });
    expect(emailed).toContain(CARD);
    expect(emailed).not.toContain("made-up email");
  });

  it("repeats the card in the pop-ups, which cover the notice", async () => {
    fakeStripe();
    const { cookie } = await signIn();
    const from = { cookie, headers: { "cf-ipcountry": "AU" } };
    expect(popupOf(await text("/premium", { ...from, env: DEMO }))).toContain(CARD);
    expect(popupOf(await text("/premium", from))).toContain("data-pay-card");
    expect(await text("/premium", from)).not.toContain(CARD);
  });

  it("repeats it where a member adds a card, too", async () => {
    const stripe = fakeStripe();
    const { user, cookie } = await signIn();
    await subscribe(stripe, user);
    const account = await text("/account", { cookie, env: DEMO });
    expect(popupOf(account)).toContain(CARD);
    // They fill in details from the visitor's own phone or browser.
    expect(popupOf(account)).toContain("may share your real name and address");
    expect(await text("/account", { cookie })).not.toContain(CARD);
  });

  it("suggests a different made-up email to each visitor", async () => {
    const suggested = async (settings: Partial<Env>) =>
      (await text("/login", { env: settings })).match(/type="email"[^>]* value="([^"]*)"/)?.[1];
    const [one, two] = [await suggested(DEMO), await suggested(DEMO)];
    for (const email of [one, two]) expect(email).toMatch(/^visitor-[0-9a-f]{8}@example\.com$/);
    expect(one).not.toBe(two);
    expect(await suggested({ SHOW_CODES: "true" })).toBe("mia@example.com");
    expect(await suggested({ DEMO: "true" })).toBeFalsy();
  });

  it("stays out of search results, unlike the real site", async () => {
    expect((await get("/", { env: DEMO })).headers.get("x-robots-tag")).toBe("noindex");
    expect((await get("/")).headers.get("x-robots-tag")).toBeNull();
  });

  it("gives sample plans without an Anthropic key, unlike the real site", async () => {
    const logs = catchLogs();
    const made = await makePlan({ ...env, ...DEMO }, "Kyoto", "2027-01-05", "2027-01-06");
    expect(made).toMatchObject({ ok: true, place: "Kyoto", plan: { sample: true } });
    expect(JSON.stringify(made)).toContain("sample plan");
    // That's for whoever runs it.
    expect(JSON.stringify(made)).not.toContain("API");
    expect(logs.text()).toBe("");
    expect(await makePlan(env, "Kyoto", "2027-01-05", "2027-01-06")).toMatchObject({ ok: false });
  });

  it("sells with sandbox keys without warning about them, and never uses real ones", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await get("/", { env: DEMO });
    expect(warn).not.toHaveBeenCalled();
    await get("/");
    expect(warn).toHaveBeenCalledWith(SANDBOX_ONLINE);
    warn.mockRestore();
    expect(salesOn({ ...env, ...DEMO })).toBe(true);
    // Even once codes are emailed.
    const real = { ...env, DEMO: "true", STRIPE_SECRET_KEY: "sk_live_x", STRIPE_PUBLISHABLE_KEY: "pk_live_x" };
    expect(salesProblem(real)).toContain("demo");
    expect([membersOn(real), salesOn(real)]).toEqual([false, false]);
  });

  it("has none of the shortcuts for testing", async () => {
    const { cookie } = await signIn();
    expect(await text("/", { cookie, env: DEMO })).not.toContain("data-testing");
    expect((await get("/dev/emails", { cookie, env: DEMO })).status).toBe(404);
  });
});

describe("the demo's settings", () => {
  // Taking the demo down leaves a comma after the last line, which Wrangler allows.
  const read = (file: string) => JSON.parse(file.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1"));
  const demo = read(demoSettings), real = read(realSettings);

  it("make a separate site with its own database", () => {
    expect(demo.name).toBe("llama-demo");
    expect(demo.name).not.toBe(real.name);
    const [[ours], [theirs]] = [demo.d1_databases, real.d1_databases];
    expect(ours.database_name).toBe("llama-demo-db");
    expect(ours.database_name).not.toBe(theirs.database_name);
    if (ours.database_id) expect(ours.database_id).not.toBe(theirs.database_id);
    expect(real.vars.DEMO).toBeUndefined();
    expect(demo.vars.DEMO).toBe("true");
  });

  it("are otherwise the same", () => {
    for (const same of ["main", "compatibility_date", "assets", "observability", "triggers"]) expect(demo[same]).toEqual(real[same]);
    // demo:connect gives this to Cloudflare as a secret, which can't share a name with a setting.
    expect(demo.vars.SITE_URL).toBeUndefined();
    expect(Object.keys(demo.vars).sort()).toEqual([...Object.keys(real.vars).filter((name) => name !== "SITE_URL"), "DEMO"].sort());
  });

  it("are used by every command for the demo, and by no other", () => {
    for (const [name, command] of Object.entries(packageJson.scripts)) {
      for (const part of command.split("&&").filter((one) => one.includes("wrangler "))) {
        expect(part.includes("--config wrangler.demo.jsonc")).toBe(name.startsWith("demo:"));
      }
    }
  });
});

describe("connecting the demo to Stripe", () => {
  const ADDRESS = "https://llama-demo.mia.workers.dev", HOOK = `${ADDRESS}/stripe/webhook`;
  let stripe: FakeStripe, given: Record<string, string>[], lines: string[];
  beforeEach(() => ((stripe = fakeStripe()), (given = []), (lines = [])));

  const connect = (o: Partial<Parameters<typeof connectDemo>[0]> = {}) => connectDemo({
    stripe: stripeFor(env, 0), address: ADDRESS, keys: { secret: "sk_test_HUSH", publishable: "pk_test_x" },
    page: async () => "<strong>This is a demo.</strong>", upload: (secrets) => void given.push(secrets), log: (line) => void lines.push(line), ...o,
  });
  const hooks = () => stripe.webhookEndpoints.map(({ id, url }) => ({ id, url }));

  it("sends the demo exactly the updates it uses, and gives it what it needs", async () => {
    await connect();
    expect(stripe.webhookEndpoints).toMatchObject([{ url: HOOK, api_version: STRIPE_API_VERSION, enabled_events: WEBHOOK_EVENTS }]);
    expect(given).toEqual([{
      STRIPE_SECRET_KEY: "sk_test_HUSH", STRIPE_PUBLISHABLE_KEY: "pk_test_x",
      STRIPE_WEBHOOK_SECRET: `whsec_of_${stripe.webhookEndpoints[0].id}`, SITE_URL: ADDRESS,
    }]);
    expect(stripe.paymentMethodDomains).toMatchObject([{ domain_name: "llama-demo.mia.workers.dev", enabled: true }]);
    expect(lines.join()).not.toMatch(/HUSH|whsec/);
  });

  it("can be run again, leaving one webhook and nobody else's touched", async () => {
    stripe.webhookEndpoints.push({ id: "we_other", object: "webhook_endpoint", url: "https://other.example.com/stripe/webhook" });
    await connect();
    stripe.paymentMethodDomains[0].enabled = false;
    await connect();
    expect(stripe.paymentMethodDomains).toMatchObject([{ enabled: true }]);
    expect(hooks().map(({ url }) => url)).toEqual(["https://other.example.com/stripe/webhook", HOOK]);
    expect(given[1].STRIPE_WEBHOOK_SECRET).toBe(`whsec_of_${hooks()[1].id}`);
  });

  it("does nothing if the demo isn't there", async () => {
    for (const page of [async () => "<h1>Llama</h1>", async () => { throw new Error("no such site"); }]) {
      await expect(connect({ page })).rejects.toThrow("nothing was done");
    }
    expect(stripe.calls).toEqual([]);
    expect(given).toEqual([]);
  });

  it("keeps the webhook the demo already uses if Cloudflare doesn't take the new keys", async () => {
    await connect();
    const before = hooks();
    await expect(connect({ upload: () => { throw new Error("Cloudflare said no"); } })).rejects.toThrow("Cloudflare said no");
    expect(hooks()).toEqual(before);
  });

  it("still finishes if Stripe doesn't accept the address for wallets", async () => {
    stripe.fail("POST /v1/payment_method_domains", 400);
    await connect();
    expect(given).toHaveLength(1);
    expect(lines.at(-1)).toContain("except Apple Pay, Google Pay and Link");
  });

  it("says which webhook to delete by hand if Stripe won't", async () => {
    await connect();
    const [{ id }] = hooks();
    stripe.fail(/^DELETE .*webhook_endpoints/, 400);
    await connect();
    expect(lines.join()).toContain(id);
    expect(given).toHaveLength(2);
  });

  it("gives nothing to Cloudflare if Stripe refuses the webhook", async () => {
    stripe.fail("POST /v1/webhook_endpoints", 400);
    await expect(connect()).rejects.toThrow();
    expect(given).toEqual([]);
  });

  it("gives the secrets to the demo, never to the real site", () => {
    expect(uploadArgs("/llama")).toEqual(["secret", "bulk", "--config", "/llama/wrangler.demo.jsonc"]);
  });

  it("only takes a web address that Stripe can reach", () => {
    for (const typed of [ADDRESS, `${ADDRESS}/`, ` ${ADDRESS} `]) expect(demoAddress(typed)).toBe(ADDRESS);
    for (const typed of [undefined, "", "llama-demo.mia.workers.dev", "http://llama-demo.mia.workers.dev", "https://localhost",
      "https://localhost:8787", `${ADDRESS}/premium`, `${ADDRESS}?a=1`, "https://me:pw@llama.example.com"]) expect(demoAddress(typed)).toBeNull();
  });

  it("only takes sandbox keys, and doesn't repeat one", () => {
    const ok = { secret: "sk_test_x", publishable: "pk_test_x" };
    expect(demoKeyProblem(ok)).toBeNull();
    for (const wrong of [{ secret: "sk_live_HUSH" }, { secret: undefined }, { publishable: "pk_live_HUSH" }, { publishable: "" }, { publishable: "sk_test_HUSH" }]) {
      const problem = demoKeyProblem({ ...ok, ...wrong });
      expect(problem).toContain("STRIPE_");
      expect(problem).not.toContain("HUSH");
    }
  });
});
