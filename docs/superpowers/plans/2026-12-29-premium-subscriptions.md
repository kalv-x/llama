# Premium Subscriptions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let signed-in people buy, use and manage Llama Premium, monthly or yearly, without leaving Llama.

**Architecture:** Llama creates Checkout Sessions and shows Stripe's form in a pop-up, changes subscriptions through Stripe's API from its own Account page, and keeps one `billing` row per person. One sync function reads the person's subscriptions from Stripe and saves the result; the welcome page, the webhook and an hourly job all use it. `hasPremium` reads only that row.

**Tech Stack:** Cloudflare Workers, D1, Hono 5 JSX, TypeScript, `stripe` 23.4.0, Resend over `fetch`, Vitest 5 with `@cloudflare/vitest-plugin`.

**Spec:** `docs/superpowers/specs/2026-12-29-premium-subscriptions-design.md`. Read both. Section names in quotes below refer to it.

## Global Constraints

- Prices in minor units: AU `aud` 1200 / 5900, NZ `nzd` 1500 / 7500, SG `sgd` 1000 / 5000 (monthly / yearly). Trial: 7 days, card required, once per account.
- Stripe API version `2026-12-16.endive`, the one `stripe` 23.4.0 uses. Pin the package exactly (no `^`).
- Lookup keys `premium_monthly`, `premium_yearly`. Tax code `txcd_10103000`. Prices tax-inclusive, `aud` as default currency.
- Every subscription Checkout Session sets `subscription_data.billing_mode.type` to `flexible`, and `customer_update` to save the name and address to the Stripe customer.
- Every form works without JavaScript; paying and changing card then use Stripe's own page. No inline scripts or styles (the content security policy blocks them).
- Members' changes act only on the customer and subscription stored for the signed-in person. Anything that costs money or ends Premium is confirmed on its own page first.
- Database times are milliseconds since 1970. Stripe's are seconds: convert at the edge, in `billing.ts` only.
- Payment status, amounts and dates come from Stripe, never from an event's contents or `src/config.ts`.
- Without both Stripe secrets, the site behaves exactly as it does today.
- Page wording: plain, sentence case, Australian spelling, like the existing pages.
- Never print, log or commit a secret. The owner enters keys. Use sandbox keys (`sk_test_`) only.

## Changed at Stop 2

The owner tried Tasks 1 to 8 and asked for one sales page, payment inside the page and billing managed inside Llama. Tasks 9 to 13 do that, and the old Tasks 9 to 13 are now 14 to 18. Tasks 7 and 8 stay as a record of what was built first: where they differ from Tasks 9 to 13, the later tasks win. `src/billing.ts`, the webhook, and the order of checks in `startCheckout` keep their behaviour.

## Review Focus

1. **A change made before the webhook arrives.** The Account page should already show it, such as "Premium ends 5 January". (Tasks 11, 12)
2. **Paying in an older Checkout tab while starting a new one.** They must end with one subscription, not two. (Task 6)
3. **Cancelling while a payment is failing.** The card must not be tried again. (Task 11)
4. **A trip that was deleted, or belongs to someone else, in the return link.** They should see the welcome page, not an error. (Task 6)
5. **A trial ending late in the evening UTC.** The date shown must be the customer's local date, not the UTC one. (Task 2)

## Files

| File | Responsibility |
|---|---|
| `src/config.ts` | Adds secrets to `Env`, the `COUNTRIES` list and new caps |
| `src/countries.ts` | Country lookup and price wording |
| `src/stripe.ts` | Stripe client, whether sales are on, price lookup |
| `src/billing.ts` | The `billing` table, sync, who has Premium |
| `src/checkout.ts` | Starting and finishing Checkout |
| `src/membership.ts` | Changing a membership: cancel, undo, switch, change card, receipts |
| `src/account-pages.tsx` | `/account` and its confirmation pages |
| `public/pay.js` | The payment pop-up |
| `src/webhook.ts` | Signature check and which events trigger a sync |
| `src/emails.ts` | Sending through Resend, the three emails, the hourly job |
| `src/premium-pages.tsx` | `/premium`, welcome, legal and development pages |
| `src/legal.ts` | Text for terms, privacy and refunds |
| `scripts/stripe-setup.ts` | Creates the product and prices |
| `scripts/check-test-clock.ts` | One-off check that Checkout accepts a test-clock customer |
| `test/fake-stripe.ts`, `test/helpers.ts`, `test/setup.ts` | Test support |

---

## Review stops and owner steps

The owner asked to check progress along the way. Building pauses at each stop until they say to go on. Between stops, it continues without asking.

| Stop | After | What the owner can check | What only the owner can do |
|---|---|---|---|
| **1. Foundations** | Task 3 | Prices per country, the setup script, the test results | Create a Stripe account and a sandbox. Put the sandbox secret key in `.dev.vars`. Run the two scripts and pay with a test card. |
| **2. Buying works** | Task 8 | Buy, manage and cancel Premium on their own computer | Install the Stripe CLI and sign in to it. Put the webhook secret in `.dev.vars`. |
| **3. Paying and managing in Llama** | Task 13 | Buy in the pop-up, then switch, cancel and change card on the Account page | Put the sandbox publishable key (`pk_test_`) in `.dev.vars` before Task 10. |
| **4. Everything built** | Task 17 | Emails, AI plan limits, legal pages, README | Create a Resend account with the same address as the Stripe account. Put its key in `.dev.vars`. |
| **5. Ready to merge** | Task 18 and the final review | The full sandbox walk-through and the review findings | Approve merging into `main`. Decide whether the GitHub repository is public or private. |

The owner enters every key themselves, in `.dev.vars`, never in chat. Going live needs more from them: see "Before charging real customers" in the spec.

---

### Task 1: Version control and tests

**Files:**
- Create: `vitest.config.ts`, `tsconfig.test.json`, `test/setup.ts`, `test/helpers.ts`, `test/site.test.ts`
- Modify: `package.json`

**Interfaces:**
- Produces: `npm test`; from `test/helpers.ts`:
  - `resetDb(): Promise<void>` empties every table except `d1_migrations`
  - `signIn(email?: string): Promise<{ user: User; cookie: string }>` (inserts the user and a session directly)
  - `get(path: string, o?: { cookie?: string; headers?: Record<string, string> }): Promise<Response>`
  - `post(path: string, form: Record<string, string>, o?): Promise<Response>` (sends a matching `Origin` header)
  - `ORIGIN = "https://llama.test"`; neither request helper follows redirects

- [x] **Step 1: Start version control.** Done: `main` holds Llama as it was, and this work is on the branch `premium-subscriptions`.

- [x] **Step 2: Install.** `npm install -E stripe@23.4.0` and `npm install -D vitest@^5.1.2 @cloudflare/vitest-plugin@^1.13.2`.

- [x] **Step 3: Configure.** This setup was tried in a scratch copy and works. `vitest.config.ts`:

```ts
import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [cloudflareTest(async () => ({
    wrangler: { configPath: "./wrangler.jsonc" },
    // Fixed values, so nobody's .dev.vars can change a test or reach a real service.
    miniflare: { bindings: {
      TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
      STRIPE_SECRET_KEY: "sk_test_fake", STRIPE_WEBHOOK_SECRET: "whsec_fake", SITE_URL: "https://llama.test",
      RESEND_API_KEY: "re_fake", ANTHROPIC_API_KEY: "", SHOW_CODES: "false", DEV_MODE: "",
    } },
  }))],
  test: { setupFiles: ["./test/setup.ts"] },
});
```

`test/setup.ts` calls `applyD1Migrations(env.DB, env.TEST_MIGRATIONS)` from `cloudflare:test`, with `env` from `cloudflare:workers`. `tsconfig.test.json` extends `tsconfig.json`, sets `types` to `["@cloudflare/workers-types", "@cloudflare/vitest-plugin/types"]` and includes `src` and `test`. Scripts: `"test": "vitest run"`, `"check": "tsc --noEmit && tsc -p tsconfig.test.json"`.

- [x] **Step 4: Write tests of today's behaviour** in `test/site.test.ts`, calling `exports.default.fetch` from `cloudflare:workers`:

```ts
it("shows the Australian prices", async () => expect(await (await get("/pricing")).text()).toContain("A$12"));
it("rejects forms from other sites", async () =>
  expect((await post("/logout", {}, { headers: { origin: "https://evil.test" } })).status).toBe(403));
it("sends signed-out people to sign in", async () => expect((await get("/trips")).headers.get("location")).toBe("/login?next=%2Ftrips"));
it("keeps someone signed in", async () => { const { cookie } = await signIn(); expect((await get("/trips", { cookie })).status).toBe(200); });
```

- [x] **Step 5: Run** `npm test && npm run check`. Expected: 4 passed, no type errors. Harmless "Sourcemap for…" lines from the Stripe package can be ignored.

- [x] **Step 6: Commit** as `test: add Vitest on the Workers runtime`.

---

### Task 2: Countries, prices and local dates

**Files:**
- Modify: `src/config.ts`, `src/dates.ts`
- Create: `src/countries.ts`
- Test: `test/countries.test.ts`

**Interfaces:**
- Produces, in `config.ts`: `type PlanName = "monthly" | "yearly"`, `type CountryCode = "AU" | "NZ" | "SG"`, `type Currency = "aud" | "nzd" | "sgd"`, `TRIAL_DAYS = 7`, and `COUNTRIES: Record<CountryCode, { name: string; currency: Currency; symbol: string; monthly: number; yearly: number; timeZone: string }>` with symbols `A$`, `NZ$`, `S$` and time zones `Australia/Sydney`, `Pacific/Auckland`, `Asia/Singapore`. Keep `PRICE` until Task 8.
- Produces, in `countries.ts`: `isCountry(v: string | undefined): v is CountryCode`; `isPlan(v: string | undefined): v is PlanName`; `money(amount: number, currency: string): string`; `perMonth(c: CountryCode): string`; `saving(c: CountryCode): number`; `visitorCountry(chosen: string | undefined, header: string | undefined): CountryCode | null` (null means a known country where Premium isn't sold)
- Produces, in `dates.ts`: `localDate(ms: number, timeZone: string, now?: number): string`

- [x] **Step 1: Write the failing tests**

```ts
it("formats money", () => {
  expect(money(5900, "aud")).toBe("A$59"); expect(money(7500, "nzd")).toBe("NZ$75"); expect(money(1250, "sgd")).toBe("S$12.50");
});
it("works out each country's own saving", () => {
  expect([saving("AU"), saving("NZ"), saving("SG")]).toEqual([59, 58, 58]);
  expect([perMonth("AU"), perMonth("NZ"), perMonth("SG")]).toEqual(["A$5", "NZ$6", "S$4"]);
});
it("picks the country", () => {
  expect(visitorCountry("NZ", "SG")).toBe("NZ");      // their choice wins over their location
  expect(visitorCountry(undefined, "SG")).toBe("SG");
  expect(visitorCountry("FR", "SG")).toBe("SG");      // not a choice we offer
  expect(visitorCountry(undefined, "FR")).toBeNull();
  for (const unknown of [undefined, "", "XX", "T1"]) expect(visitorCountry(undefined, unknown)).toBe("AU");
});
it("uses the customer's own date", () => {
  const late = Date.UTC(2027, 0, 4, 20), now = Date.UTC(2026, 11, 29);
  expect(localDate(late, "Australia/Sydney", now)).toBe("5 January");
  expect(localDate(late, "UTC", now)).toBe("4 January");
  expect(localDate(Date.UTC(2028, 0, 5), "UTC", now)).toBe("5 January 2028"); // the year appears past 180 days
});
```

- [x] **Step 2: Run** `npm test -- countries`. Expected: FAIL, `src/countries.ts` not found.
- [x] **Step 3: Implement.** `money` drops `.00`, keeps two decimals otherwise, and falls back to the upper-case currency code for a currency not in `COUNTRIES`.
- [x] **Step 4: Run** `npm test -- countries && npm run check`. Expected: PASS.
- [x] **Step 5: Commit** as `feat: add launch countries and prices`.

---

### Task 3: Stripe client, setup script and the test-clock check

**Files:**
- Create: `src/stripe.ts`, `src/legal.ts`, `scripts/stripe-setup.ts`, `scripts/check-test-clock.ts`, `test/fake-stripe.ts`
- Modify: `src/config.ts` (`Env` gains optional `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `SITE_URL`), `.dev.vars.example`
- Test: `test/stripe.test.ts`

**Interfaces:**
- Produces, in `stripe.ts`:
  - `stripeFor(env: Env): Stripe` (a new client per request, `httpClient: Stripe.createFetchHttpClient()`)
  - `salesProblem(env: Env): string | null` and `salesOn(env: Env): boolean`
  - `findPrice(stripe: Stripe, plan: PlanName, currency: Currency): Promise<{ id: string; amount: number } | null>`
  - `portalConfig(stripe: Stripe, use: "manage" | "cancel_now"): Promise<string>` (matches `metadata.llama_portal`; throws if missing)
- Produces, in `legal.ts`: `LEGAL: Record<"terms" | "privacy" | "refunds", { title: string; text: string | null }>`, every `text` null for now
- Produces, in `test/fake-stripe.ts`: `fakeStripe(): FakeStripe`. It replaces `globalThis.fetch` with `vi.stubGlobal`, answers the `api.stripe.com` calls this plan names from in-memory lists, captures Resend emails, and throws on any other address. Members: `calls: { method: string; path: string; params: URLSearchParams; idempotencyKey: string | null }[]`, `emails: { to: string; subject: string; text: string }[]`, `customers`, `prices`, `sessions`, `subscriptions`, `schedules`, `addSubscription(o)`, `fail(path: string | RegExp, status: number, times?: number)`

- [x] **Step 1: Write the failing tests**

```ts
it("is off until both secrets are set", () => {
  expect(salesOn({ ...env, STRIPE_SECRET_KEY: undefined })).toBe(false);
  expect(salesOn({ ...env, STRIPE_WEBHOOK_SECRET: undefined })).toBe(false);
  expect(salesOn(env)).toBe(true);
});
it.each(["sk_live_x", "rk_live_x"])("refuses live key %s where anyone can sign in as anyone", (key) => {
  expect(salesProblem({ ...env, STRIPE_SECRET_KEY: key, SHOW_CODES: "true" })).toContain("SHOW_CODES");
  expect(salesProblem({ ...env, STRIPE_SECRET_KEY: key, DEV_MODE: "true" })).toContain("your own computer");
});
it("refuses a live key while the legal pages are empty", () =>
  expect(salesProblem({ ...env, STRIPE_SECRET_KEY: "sk_live_x" })).toContain("terms"));
it("needs the site's address, for links in emails", () => expect(salesProblem({ ...env, SITE_URL: undefined })).toContain("SITE_URL"));
it("finds the amount in the customer's currency", async () => {
  fakeStripe();
  expect(await findPrice(stripeFor(env), "yearly", "nzd")).toMatchObject({ amount: 7500 });
});
```

- [x] **Step 2: Run** `npm test -- stripe`. Expected: FAIL, `src/stripe.ts` not found.

- [x] **Step 3: Implement `src/stripe.ts` and the fake.** `findPrice` lists prices with `lookup_keys`, `active: true` and `expand: ["data.currency_options"]`, then reads `currency_options[currency].unit_amount`. It returns null if the price is missing, isn't tax-inclusive, or has the wrong billing interval. `salesProblem` returns null when a secret is simply missing (sales are off, which isn't an error). In `npm run dev`, `SITE_URL` defaults to `http://localhost:8787`.

- [x] **Step 4: Run** `npm test -- stripe && npm run check`. Expected: PASS.

- [x] **Step 5: Write `scripts/stripe-setup.ts`,** run with `node --env-file=.dev.vars scripts/stripe-setup.ts` (Node 22.18 or newer runs TypeScript directly). It imports `COUNTRIES`, so Stripe and the site start with the same amounts. Running it twice must create nothing new. It creates:
  - product "Llama Premium" with the tax code, and two recurring prices with the lookup keys and `currency_options` for `nzd` and `sgd`
  - portal configuration `llama_portal=manage`: payment method update, invoice history, cancel `at_period_end`, and switching between the two prices with `proration_behavior: "always_invoice"`, `billing_cycle_anchor: "now"`, `schedule_at_period_end.conditions: [{ type: "shortening_interval" }]` and `trial_update_behavior: "continue_trial"`
  - portal configuration `llama_portal=cancel_now`: cancel with `mode: "immediately"`, `proration_behavior: "none"`

- [x] **Step 6: Write `scripts/check-test-clock.ts`.** It creates a test clock and a customer on it, then prints a Checkout URL for a yearly plan with a 7-day trial.

- [x] **Step 7: Owner check, needs a Stripe sandbox.** Result, 29 December 2026: both scripts worked, and Checkout accepted the test-clock customer. The subscription is `trialing`, on the clock, with flexible billing. Task 18 can use test clocks with Checkout. The owner puts the sandbox key in `.dev.vars`, runs both scripts, and pays with card 4242 4242 4242 4242. Record in this file whether Checkout accepted the test-clock customer. If it didn't, Task 18 creates those subscriptions in the Stripe Dashboard instead. Tasks 4 to 17 don't wait for this.

- [x] **Step 8: Commit** as `feat: add Stripe client and setup script`.

---

### Task 4: Billing table, sync and who has Premium

**Files:**
- Create: `migrations/0003_billing.sql`, `src/billing.ts`
- Modify: `src/premium.ts`
- Test: `test/billing.test.ts`

**Interfaces:**
- Consumes: `stripeFor`, `fakeStripe`
- Produces:
  - `type Billing`: the columns below in camelCase, such as `currentPeriodEnd: number | null`
  - `getBilling(env: Env, userId: string): Promise<Billing | null>`
  - `isLive(status: string | null): boolean` (`trialing`, `active`, `past_due`, `unpaid`, `paused`)
  - `givesPremium(status: string | null): boolean` (`trialing`, `active`, `past_due`)
  - `ensureCustomer(env: Env, user: User, country: CountryCode): Promise<string>`
  - `type Synced = { billing: Billing; startedAt: number | null }` (`startedAt` is when the subscription was created)
  - `syncCustomer(env: Env, customerId: string): Promise<Synced | null>` (null: no such customer here; throws if Stripe fails)

- [x] **Step 1: Write the migration**

```sql
-- One row per person, made before their first Checkout. Stripe is the source of everything about the subscription.
CREATE TABLE billing (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  stripe_customer_id TEXT NOT NULL UNIQUE,
  stripe_subscription_id TEXT,
  status TEXT,
  plan TEXT,
  amount INTEGER,
  currency TEXT,
  current_period_end INTEGER,
  cancel_at INTEGER,
  next_plan TEXT,
  next_amount INTEGER,
  next_change_at INTEGER,
  country TEXT NOT NULL,
  started_email_for TEXT,
  trial_email_for TEXT,
  renewal_email_for TEXT,
  trial_used_at INTEGER,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX billing_by_period ON billing (status, current_period_end);
```

- [x] **Step 2: Write the failing tests**
  - `it.each` over `trialing`, `active`, `past_due` expects `hasPremium` true; over `incomplete`, `incomplete_expired`, `unpaid`, `paused`, `canceled` and no row expects false.
  - "saves what Stripe reports": an NZ yearly subscription gives `plan: "yearly"`, `amount: 7500`, `currency: "nzd"`, and `currentPeriodEnd` in milliseconds. The fake's `price.unit_amount` is 5900, so this fails if the default currency is used.
  - "syncing twice changes nothing" and "an older sync can't overwrite a newer one": with `updated_at` later than the start of the sync, the row stays as it was.
  - "keeps the current subscription when an ended one also exists", in either list order.
  - "keeps the stored one of two live subscriptions, and logs an error".
  - "remembers the trial for good": `trialUsedAt` stays set after the subscription ends.
  - "reads both ways of cancelling at period end": `cancel_at` set, and `cancel_at_period_end: true` with `cancel_at` null. Both give the same `cancelAt`.
  - "records a waiting switch": a schedule whose next phase is monthly gives `nextPlan: "monthly"`, `nextAmount: 1200` and `nextChangeAt`; once the schedule is released all three are null.
  - "makes one Stripe customer for two clicks at once": `Promise.all` of two `ensureCustomer` calls returns the same ID, and both requests carry the same idempotency key.

- [x] **Step 3: Run** `npm test -- billing`. Expected: FAIL, `src/billing.ts` not found.

- [x] **Step 4: Implement.** Decisions the tests don't show:
  - List subscriptions with `customer`, `status: "all"`, `limit: 100`, `expand: ["data.schedule"]`.
  - Choose, in this order: the stored subscription if it gives Premium; the newest that gives Premium; the stored one if it's live; the newest live one; the newest by `created`. Ignore `incomplete_expired`.
  - The period end is on `items.data[0]`. The subscription's price shows its default currency, and Stripe limits `expand` to four levels, so fetch the price separately with `expand: ["currency_options"]` and read `currency_options[subscription.currency]`.
  - Note the time before calling Stripe. Write only `WHERE updated_at <= ?` that time, and set `updated_at` to it.
  - `ensureCustomer` uses idempotency key `llama-customer-<user id>-<UTC hour>` (Stripe replays even an error for a repeated key, so a fixed one could block someone for a day), sends the email and `metadata.user_id`, keeps any customer already stored, and updates `country`.
  - `hasPremium(env, user)` becomes `givesPremium((await getBilling(env, user.id))?.status ?? null)`.

- [x] **Step 5: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 6: Commit** as `feat: keep each person's subscription in sync with Stripe`.

---

### Task 5: Webhook

**Files:**
- Create: `src/webhook.ts`
- Modify: `src/index.tsx` (route, and the form-origin check)
- Test: `test/webhook.test.ts`

**Interfaces:**
- Consumes: `syncCustomer`, `salesOn`
- Produces: `handleWebhook(env: Env, body: string, signature: string | undefined): Promise<Response>`; `WEBHOOK_EVENTS: string[]`

- [x] **Step 1: Write the failing tests.** Sign bodies with `stripe.webhooks.generateTestHeaderStringAsync`.
  - A signed `customer.subscription.updated` with no `Origin` header returns 200 and updates the row.
  - `it.each(WEBHOOK_EVENTS)`: each one triggers a sync.
  - The event says `canceled` but Stripe's API says `active`: the row says `active`.
  - A wrong signature, a missing one, or a body changed after signing returns 400 and makes no Stripe call.
  - An unknown customer returns 200 and logs. An event type not in the list returns 200 with no Stripe call.
  - Stripe's API failing returns 500, so Stripe retries. Sales off returns 503.
  - `checkout.session.completed` with `customer_details.address.country` of `FR` returns 200, syncs, and logs a line for the owner.
  - `POST /stripe/webhook/extra` and `POST /logout` without an `Origin` still return 403.

- [x] **Step 2: Run** `npm test -- webhook`. Expected: FAIL.

- [x] **Step 3: Implement.** `WEBHOOK_EVENTS` is `checkout.session.completed`; `customer.subscription.created`, `.updated`, `.deleted`, `.paused`, `.resumed`; `invoice.paid`; `invoice.payment_failed`; and `subscription_schedule.created`, `.updated`, `.released`, `.canceled`, `.completed`, `.aborted`. Use `constructEventAsync` with `Stripe.createSubtleCryptoProvider()` on `await c.req.text()`. Take only the customer ID from the event. Match the exact path and method when skipping the origin check, and skip the session lookup too. The fake client's retries slow down failure tests, so let `stripeFor` accept a retry count.

- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Commit** as `feat: update Premium from Stripe webhooks`.

---

### Task 6: Checkout and the welcome page

**Files:**
- Create: `src/checkout.ts`, `src/premium-pages.tsx` (welcome page)
- Modify: `src/index.tsx` (routes, `formAction`), `src/pages.tsx` (export `Layout`)
- Test: `test/checkout.test.ts`

**Interfaces:**
- Consumes: `findPrice`, `ensureCustomer`, `syncCustomer`, `getBilling`, `isLive`
- Produces:
  - `startCheckout(env: Env, user: User, o: { plan: PlanName; country: CountryCode; origin: string; tripId?: string }): Promise<{ url: string } | { problem: "subscribed" | "checking" | "failed" }>`
  - `finishCheckout(env: Env, user: User, sessionId: string): Promise<"done" | "later" | "open" | "unknown">`
  - Routes `POST /premium/checkout` (fields `plan`, `country`, `trip`) and `GET /premium/welcome?session_id=&trip=`, both needing sign-in

- [x] **Step 1: Write the failing tests**

```ts
it("asks Stripe for exactly what the page showed", async () => {
  const stripe = fakeStripe(), { user, cookie } = await signIn();
  const response = await post("/premium/checkout", { plan: "yearly", country: "AU" }, { cookie, headers: { "cf-ipcountry": "SG" } });
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toMatch(/^https:\/\/checkout\.stripe\.com\//);
  const sent = stripe.calls.find((c) => c.method === "POST" && c.path === "/v1/checkout/sessions")!.params;
  expect(Object.fromEntries(sent)).toMatchObject({
    mode: "subscription", currency: "aud", billing_address_collection: "required", payment_method_collection: "always",
    "allowed_payment_method_types[0]": "card", "allowed_payment_method_types[1]": "link",
    "adaptive_pricing[enabled]": "false", "subscription_data[trial_period_days]": "7",
    "subscription_data[billing_mode][type]": "flexible", "subscription_data[metadata][user_id]": user.id,
  });
});
```

  Also:
  - `it.each` over the three countries: the right `currency` is sent.
  - A person with `trialUsedAt` set gets no `trial_period_days`.
  - Each live status redirects to `/premium` with no session created. So does a live subscription the database doesn't know about yet.
  - If Stripe's amount differs from `COUNTRIES`, in each currency: no session, an error logged, and a redirect to `/premium?problem=checkout`. The same redirect if Stripe can't be reached.
  - An unknown plan or country redirects to `/premium` with no Stripe call.
  - Two clicks at once leave one open session, and both requests redirect to it.
  - An open session from another tab is expired first. If it was paid in the meantime (expiring fails and a sync finds a subscription), no new session is created. *(Review Focus 2)*
  - Welcome: a finished session syncs, then redirects to the trip. With no trip, a deleted trip or someone else's trip, it shows the welcome page with status 200. *(Review Focus 4)*
  - Welcome: another person's session, or an invalid ID, gives 404 and syncs nothing. An unfinished session redirects to `/premium`.
  - The webhook arriving before the person returns, and the welcome page loaded twice, both give the same single row and the same page.
  - `POST /premium/checkout` repeated after the purchase has finished redirects to `/premium` with no new session.
  - Welcome: if the sync fails, status 200 with "Premium will appear shortly".
  - The content security policy's `form-action` lists `https://checkout.stripe.com` and `https://billing.stripe.com`.

- [x] **Step 2: Run** `npm test -- checkout`. Expected: FAIL.

- [x] **Step 3: Implement `startCheckout` in this order.** The order prevents double payment:
  1. `ensureCustomer`, then `syncCustomer`. Live subscription: return `subscribed`.
  2. `findPrice`. Null or a different amount: log and return `failed`.
  3. Expire the customer's open sessions. If one can't be expired, sync again: live returns `subscribed`, otherwise `checking`, because it may have just been paid.
  4. Create the session, with `client_reference_id` set to the user ID.
  5. List open sessions again. Keep the newest (`created`, then `id`), expire the rest, and return the kept one's URL. Two simultaneous requests then agree on the same session. If the kept one is for another plan or currency, return `failed`, so nobody lands on a price they didn't choose.

  `success_url` is `<origin>/premium/welcome?session_id={CHECKOUT_SESSION_ID}` plus `&trip=` when there is one; keep the braces unencoded. `cancel_url` is `<origin>/premium` (Task 8 adds the chosen country, plan and trip). `finishCheckout` checks both `client_reference_id` and the stored customer.

- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Commit** as `feat: sell Premium through Stripe Checkout`.

---

### Task 7: Manage and cancel

*Built, then replaced by Tasks 11 to 13.*

**Files:**
- Modify: `src/checkout.ts`, `src/index.tsx`
- Test: `test/portal.test.ts`

**Interfaces:**
- Consumes: `portalConfig`, `getBilling`, `syncCustomer`
- Produces: `openPortal(env: Env, user: User, o: { origin: string; cancel: boolean }): Promise<string | null>` (null: no customer); route `POST /premium/manage` (field `cancel`, `"1"` to cancel)

- [x] **Step 1: Write the failing tests**
  - Manage opens a portal session with the `manage` configuration and `return_url` of `<origin>/premium?updated=1`, then redirects with 303.
  - `cancel: "1"` with status `past_due`, `unpaid` or `paused` sends `flow_data[type]=subscription_cancel`, the stored subscription ID, and the `cancel_now` configuration. *(Review Focus 3)*
  - `cancel: "1"` with status `active` or `trialing` uses the `manage` configuration, so cancelling waits for the period to end.
  - No customer redirects to `/premium`. Stripe failing redirects to `/premium?problem=portal`. Signed out redirects to sign in.
  - `GET /premium?updated=1` syncs first: with the row saying active and Stripe saying it's cancelling, the row now has `cancelAt`. If that sync fails, the page still loads. `GET /premium` alone makes no Stripe call. *(Review Focus 1)*

- [x] **Step 2: Run** `npm test -- portal`. Expected: FAIL.
- [x] **Step 3: Implement.** Cancelling must be immediate when a payment has failed, because Stripe stops collecting unpaid invoices only once the subscription has ended.
- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Commit** as `feat: manage and cancel Premium`.

---

### Task 8: Pages

*Built, then reshaped by Task 9.*

**Files:**
- Modify: `src/premium-pages.tsx`, `src/pages.tsx`, `src/index.tsx`, `src/config.ts` (remove `PRICE`), `public/styles.css`
- Test: `test/premium-page.test.ts`

**Interfaces:**
- Consumes: everything above
- Produces: `premiumState(billing: Billing | null): { kind: "offer"; trial: boolean } | { kind: "trial" | "active" | "ending" | "switching" | "failed" }`; `Site` gains `selling: boolean`

- [x] **Step 1: Write the failing tests.** One per row of the table in "What people see", checking its quoted text, button and forms with local dates. Fix the date with `vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 29) })`. Then:
  - `premiumState` checks `failed` first (`past_due`, `unpaid`, `paused`), then `ending` (any `cancelAt`, including during a trial), `switching`, `trial`, `active`. Anything else is an offer, with the trial only if `trialUsedAt` is null.
  - Only `failed` shows **Cancel Premium**.
  - A subscriber paying an old price (`amount: 4900`) sees A$49, not A$59.
  - Each plan's terms appear beside its own option: "Free until 5 January, then A$59 a year" and "…then A$12 a month". Without a trial: "A$59 today, then every year".
  - `cf-ipcountry: NZ` shows NZ$75 on both `/premium` and `/pricing`. `?country=SG` overrides it.
  - `cf-ipcountry: FR` shows "Premium is available in Australia, New Zealand and Singapore for now" with a link for each, and no checkout form.
  - Signed out: the button leads to sign-in and returns to `/premium` with the country, feature and trip kept.
  - From a locked feature: the explanation still shows, and the checkout form carries the trip.
  - `?problem=checkout` shows "We couldn't open the payment page. Try again in a minute." It doesn't say they haven't been charged, because an earlier payment may have gone through. `?problem=checking` syncs first, like `?updated=1`. If they now have Premium the page shows that; otherwise the offer still shows, with "We're still checking an earlier payment. Wait a minute, then try again." `?problem=portal` shows "We couldn't open the billing page. Try again in a minute."
  - Leaving Checkout, or a `?problem=` redirect, comes back with the chosen country, plan and trip: a traveller in Singapore who chose Australia yearly sees A$59 again, with yearly selected.
  - The checkout form posts the terms it showed (trial, and both amounts). If they no longer apply, no session is created, and `/premium?problem=changed` shows "The price or free trial has changed since you opened this page. Check it below, then try again."
  - Signed-in people see a "Premium" link in the header when sales are on.
  - **Sales off:** `/premium` and `/pricing` still say "coming soon", there's no header link, and the checkout, welcome and manage routes return 404.

- [x] **Step 2: Run** `npm test -- premium-page`. Expected: FAIL.
- [x] **Step 3: Implement.** The country form is `method="get"` with a select and a "Change" button. `/pricing` uses the visitor's country, or Australia where Premium isn't sold. The home page drops "It's coming soon." when sales are on. Keep every feature on the lists, as decided.
- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Look at it.** With `npm run dev`, check `/premium` and `/pricing` at phone and desktop widths, with JavaScript off, and using only the keyboard.
- [x] **Step 6: Commit** as `feat: show, sell and manage Premium on the site`.

---

### Task 9: One "Get Llama Premium" page and the Account menu

**Files:**
- Create: `src/account-pages.tsx`
- Modify: `src/pages.tsx`, `src/premium-pages.tsx`, `src/index.tsx`, `src/premium.ts`, `public/styles.css`
- Test: `test/premium-page.test.ts`, `test/account.test.ts`, `test/sales-off.test.ts`

**Interfaces:**
- Consumes: `premiumState`, `premiumPath`, `offerTerms`, `visitorCountry`
- Produces: `GET /premium` as the only sales page; `GET /pricing` redirecting to it with its query kept; `GET /account`; `GET /premium/start?plan=&country=&trip=&feature=`; `AccountPage` with slots later tasks fill for the card, receipts and actions

- [x] **Step 1: Write the failing tests**
  - `/premium` has the title and heading "Get Llama Premium", both feature lists, both plans with their terms, the country form and one button. Every price and terms test from Task 8 still passes on this page.
  - `/pricing?country=NZ` redirects to `/premium?country=NZ`. With sales off, `/`, `/pricing` and `/premium` still match the sales-off snapshots exactly, and `/account` returns 404.
  - Signed out, the plans are radio buttons in a `method="get"` form to `/premium/start`. That redirects to `/login?next=` the same page with the plan, country, trip and feature, plus `pay=1`. An unknown plan or country is dropped.
  - Someone with a live subscription sees "You're on Premium" and a link to `/account`, with no plan choices, checkout form or price from `COUNTRIES`.
  - The header shows "Premium" and, when signed in, an Account menu containing "Account" and "Sign out". It opens without JavaScript and works by keyboard. "Pricing" is gone.
  - `/account` signed out goes to sign-in and back. Signed in, it shows the email and one row per membership state in the design's Account table, using the quoted text. **Manage billing** and **Cancel Premium** keep working as built until Tasks 11 to 13 replace them.
  - `?updated=1` and the `portal` problem move to `/account`; `checking`, `changed` and `checkout` stay on `/premium`.
- [x] **Step 2: Run** `npm test -- premium-page account sales-off`. Expected: FAIL.
- [x] **Step 3: Implement.** Use `<details>` for the menu. Reuse Task 8's components rather than rewriting their logic, and delete what nothing uses.
- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Look at it** at phone and desktop widths, with JavaScript off, and by keyboard.
- [x] **Step 6: Commit** as `feat: one page to get Premium, and an Account page`.

---

### Task 10: The payment pop-up

**Files:**
- Create: `public/pay.js`
- Modify: `src/checkout.ts`, `src/stripe.ts`, `src/config.ts` (`STRIPE_PUBLISHABLE_KEY`), `src/index.tsx`, `src/premium-pages.tsx`, `public/styles.css`, `.dev.vars.example`, `vitest.config.ts`
- Test: `test/checkout.test.ts`, `test/pay-page.test.ts`

**Interfaces:**
- Produces:
  - `startCheckout(env, user, o & { inPage: boolean })`, returning `{ url } | { clientSecret } | { problem }`
  - `POST /premium/checkout` answers `{ clientSecret }` or `{ redirect }` as JSON when the request's `Accept` is `application/json`, and redirects as today otherwise
  - `public/pay.js` handles any `form[data-pay]`, so Task 13 reuses it

- [x] **Step 1: Write the failing tests**
  - In the page: the session is the same as today's except `ui_mode: "form"` and `return_url` in place of `success_url` and `cancel_url`. Without it: `ui_mode: "hosted_page"`, unchanged.
  - Every double-payment, wrong-plan and changed-terms test from Tasks 6 and 8 runs for both kinds. A kept session of the other kind counts as not matching.
  - Each problem gives a `redirect` to the same address the browser would have been sent to. The origin check, sign-in and sales-off rules apply to the JSON request too.
  - `salesProblem` reports a publishable key that isn't `pk_`, and a sandbox key paired with a live one. When it's missing, sales stay on, the button uses Stripe's full page, and one line is logged.
  - Only `/premium` and `/account` allow Stripe's addresses in the security policy: `script-src` and `frame-src` for `https://js.stripe.com` and `https://*.js.stripe.com`, `frame-src` for `https://hooks.stripe.com`, `connect-src` for `https://api.stripe.com`. Other pages' policies are unchanged.
  - The page has the pop-up's markup, hidden, with a label, a close button, the plan, what is due today and the first charge date.
- [x] **Step 2: Run** `npm test -- checkout pay-page stripe`. Expected: FAIL.
- [x] **Step 3: Implement.** Decisions the tests don't show:
  - Load `https://js.stripe.com/endive/stripe.js` from Stripe, never a copy. Use `stripe.initCheckoutFormSdk({ clientSecret })`, then `createForm` and `mount`. Take exact names from Stripe's embedded form quickstart.
  - **Don't use `<dialog>` with `showModal()`.** It covers everything else on the page, including the bank approval step Stripe opens. Use a fixed panel with `role="dialog"` and `aria-modal="true"`, move focus in and back, and close on Escape.
  - If Stripe's script, the request or the form fails, submit the form normally, so the browser goes to Stripe's page.
  - The button is disabled while the form loads. Closing the pop-up unmounts the form.
  - `pay=1` opens the pop-up once after sign-in, then is removed from the address.
  - Match Llama's colours, corners and font size through Stripe's appearance settings, with no inline styles of our own.
- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Try it in the sandbox,** at desktop and phone size: a normal card, `4000 0025 0000 3155` (needs approval), a declined card, closing half way, a double click, and Stripe's script blocked. Result, 29 December 2026: passed with `ui_mode: form`, including a failed and a completed bank approval. Still to check online: Google Pay, Apple Pay and Link windows.
- [x] **Step 6: Commit** as `feat: pay for Premium without leaving the page`.

---

### Task 11: Cancel, keep and receipts

**Files:**
- Create: `src/membership.ts`
- Modify: `src/account-pages.tsx`, `src/index.tsx`, `test/fake-stripe.ts`
- Test: `test/membership.test.ts`

**Interfaces:**
- Consumes: `latestBilling`, `syncCustomer`, `stripeFor`, `isLive`
- Produces:
  - `type Changed = "done" | "nothing" | "failed"` (`nothing`: no longer applies, such as an ended subscription)
  - `cancelMembership(env: Env, user: User): Promise<Changed>`, `keepMembership(env: Env, user: User): Promise<Changed>`
  - `membershipDetails(env: Env, billing: Billing): Promise<{ card: string | null; receipts: { date: number; amount: number; currency: string; url: string }[] } | null>` (null: Stripe can't be reached)
  - Routes `GET` and `POST /account/cancel`, `POST /account/keep`

- [x] **Step 1: Write the failing tests**
  - Cancelling while active or trialing sends `cancel_at_period_end: true`. Then `/account` shows "Premium ends…" without waiting for a webhook. *(Review Focus 1)*
  - Cancelling while `past_due`, `unpaid` or `paused` ends the subscription straight away. *(Review Focus 3)*
  - With a switch waiting, the schedule is released first. If the release works and the cancel fails, the person is told it failed and the page shows what they now have.
  - The confirmation page gives the exact end date, or says it ends today after a failed payment. Opening it changes nothing.
  - "Keep Premium" sends `cancel_at_period_end: false`, or clears `cancel_at`. It does nothing once the subscription has ended.
  - A stale row acts on the current subscription. A second click does nothing more. IDs in the form are ignored. A failure at Stripe shows "We couldn't make that change. Nothing has changed.", unless a sync shows otherwise.
  - Receipts: the last 12 paid invoices above zero, newest first, in their own currency and the person's time zone, linking to `invoice_pdf`. The card reads "Visa ending 4242", or "Link". If Stripe fails, the page still loads and says these can't be shown right now.
- [x] **Step 2: Run** `npm test -- membership`. Expected: FAIL.
- [x] **Step 3: Implement.** The fake must refuse a cancel while a schedule is attached, as Stripe does.
- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Commit** as `feat: cancel and see receipts on the Account page`.

---

### Task 12: Switch plan

**Files:**
- Modify: `src/membership.ts`, `src/account-pages.tsx`, `src/index.tsx`, `test/fake-stripe.ts`
- Test: `test/switch.test.ts`

**Interfaces:**
- Consumes: `findPrice`, `latestBilling`, `Changed`
- Produces:
  - `type SwitchQuote = { to: PlanName; amount: number; currency: Currency; when: "now" | "trial" | "period_end"; dueNow: number; credit: number; at: number; startsAt: number }` (`at`: the moment the calculation used; both times in milliseconds)
  - `quoteSwitch(env: Env, user: User, to: PlanName, at?: number): Promise<SwitchQuote | null>`
  - `switchPlan(env: Env, user: User, shown: { to: PlanName; at: number; dueNow: number; amount: number }): Promise<Changed | "changed" | "declined" | { approve: string }>`
  - Routes `GET` and `POST /account/switch`, `POST /account/keep-yearly`

- [x] **Step 1: Write the failing tests**
  - Monthly to yearly: the page says "You'll pay NZ$60 today: NZ$75 for a year from today, less NZ$15 for the rest of this month." The change sends the yearly price, `proration_behavior: "always_invoice"`, `billing_cycle_anchor: { type: "now" }`, and `payment_behavior: "error_if_incomplete"`. It sends no `proration_date`: Stripe refuses one with a new billing date.
  - During a trial, either way: the page says nothing is charged today and gives the first charge and its date. The change sends only the new price and `proration_behavior: "none"`, with no billing date.
  - Yearly to monthly: the page gives the date and the monthly price. The change creates a schedule from the subscription, with the current phase kept, then monthly, ending with `release`. "Keep yearly" releases it.
  - The amount is worked out again when the button is pressed. The same or less goes ahead. More, even by a cent, or a page over an hour old, or a time in the future, gives `changed`, shows the new amount and charges nothing.
  - A declined card gives "Your card was declined, so nothing has changed." and the plan stays the same. A payment needing approval sends them to that bill's page at Stripe.
  - Not offered, and refused if posted: to the plan they already have, while cancelling, with a switch waiting, after a failed payment, while any bill for the subscription is still due (such as the hour after a renewal), or without a membership.
  - An old-price subscriber is quoted today's price for the other plan, in their own currency. If Stripe's price differs from `COUNTRIES`, the switch is refused and logged.
  - Two clicks at once charge once: both carry the idempotency key `llama-switch-<subscription>-<plan>-<at>`.
- [x] **Step 2: Run** `npm test -- switch`. Expected: FAIL.
- [x] **Step 3: Implement.** `quoteSwitch` uses `invoices.createPreview` for a paid switch, and no Stripe preview for the other two. The fake must refuse a new billing date during a trial, as Stripe does. If creating the schedule works but adding the monthly phase fails, release it, so nobody is left half switched.
- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Compare with real Stripe.** In the sandbox, switch each way, paid and during a trial, and check each quoted amount against Stripe's invoice.
- [x] **Step 6: Commit** as `feat: switch between monthly and yearly`.

---

### Task 12b: Close new sales without locking out members

**Files:**
- Modify: `src/config.ts`, `src/stripe.ts`, `src/webhook.ts`, `src/index.tsx`, `src/pages.tsx`, `src/premium-pages.tsx`, `wrangler.jsonc`, `.dev.vars.example`
- Test: `test/sales.test.ts`, `test/stripe.test.ts`

**Interfaces:**
- Consumes: `salesProblem`, `salesOn`, `premiumState`
- Produces:
  - `Env.PREMIUM_SALES?: string`
  - `membersOn(env: Env): boolean`: both Stripe secrets are set, and it isn't a live key with `SHOW_CODES` or `DEV_MODE`
  - `salesOn(env: Env): boolean`: `membersOn`, no `salesProblem`, and sales not closed
  - `Site.selling` is renamed `Site.members` and follows `membersOn`

- [x] **Step 1: Write the failing tests**
  - `PREMIUM_SALES`: unset, `""`, `"open"`, `" Open "` are open. `"closed"`, `"close"`, `"off"`, `"false"` are closed. An unknown value logs a warning that names the setting.
  - Closed, signed out and signed in without a membership: `/premium` says "Premium isn't open to new members right now.", with no form, price, country picker or `js.stripe.com` in the page or its security policy. `/pricing` still leads to `/premium`. `/premium/start` leads to `/premium`. `POST /premium/checkout` leads to `/premium` by redirect, or by JSON for the script, and asks Stripe for nothing.
  - Closed, as a member: `/premium` is as it is while open. `/account`, cancel, keep, switch, keep yearly, `/premium/manage` and `/premium/welcome` work, and Premium features stay on. Someone who paid on a page opened before closing gets Premium.
  - Closed: a signed webhook is processed and gives 200.
  - The same three groups pass with `PREMIUM_SALES` open and `SITE_URL` missing, with a wrong publishable key, and with a live key and no legal text. `/premium` logs the reason.
  - A live key with `SHOW_CODES` or `DEV_MODE`: "coming soon", `/account` and changes to it give 404, the webhook gives 503, and `/dev/end-subscription` asks Stripe for nothing.
  - No secrets: today's "coming soon" pages, and `/account` gives 404.
- [x] **Step 2: Run** `npm test -- sales stripe`. Expected: FAIL.
- [x] **Step 3: Implement.** Only `/premium/start`, `POST /premium/checkout` and the offer on `/premium` ask `salesOn`. Everything else that asks it today asks `membersOn`. While closed, no page says Premium is "coming soon", and the link on the front page reads "About Premium". Add `"PREMIUM_SALES": "open"` to `wrangler.jsonc` with a comment saying what `"closed"` does.
- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Commit** as `feat: close new sales without locking out members`.

---

### Task 13: Change card, pay a failed bill, and remove the portal

**Files:**
- Create: `src/card.ts`
- Modify: `src/membership.ts`, `src/switching.ts`, `src/account-pages.tsx`, `src/index.tsx`, `src/checkout.ts`, `src/stripe.ts`, `public/pay.js`, `scripts/stripe-catalog.ts`, `scripts/stripe-setup.ts`, `test/fake-stripe.ts`
- Delete: `test/portal.test.ts`
- Test: `test/card.test.ts`, `test/stripe.test.ts`

**Interfaces:**
- Consumes: `public/pay.js` (`form[data-pay]`)
- Produces:
  - `startCardChange(env: Env, user: User, o: { origin: string; inPage: boolean }): Promise<{ url: string } | { clientSecret: string } | { problem: "failed" }>`
  - `finishCardChange(env: Env, user: User, sessionId: string): Promise<"done" | "paid" | "declined" | "open" | "unknown" | "later" | { approve: string }>`
  - Routes `POST /account/card`, `GET /account/card/done?session_id=`

- [x] **Step 1: Write the failing tests**
  - Starting creates a session with `mode: "setup"`, the stored customer, the subscription's currency, and cards and Link only, for both kinds of page.
  - Finishing checks the session is theirs, finished and in `setup` mode. It makes the card the default for the subscription and the customer. Another person's session, or a payment session, gives 404.
  - With an open bill after a failed payment, it's paid with the new card, and `/account` shows Premium as active. A decline says so and keeps the new card. A payment needing approval goes to that bill's page.
  - With no open bill, nothing is charged. Loading the finish page twice, or in two tabs at once, charges once. Stripe answers a bill that's already paid with a 400 and no code, so the bill is read again to tell.
  - Reopening an old finish link never brings back an old card: if the customer has a newer completed Checkout Session, nothing is changed and it leads to `/account`.
  - If Stripe's answer is lost, or is a 409, 429 or 5xx, read again. Say it's done only if Stripe shows it, and never say nothing was charged unless that's certain.
  - A membership that has ended, or ends before they finish, is never charged. Changing card isn't offered without a live membership.
  - With a plan switch waiting, the schedule stays as it is and the new card is used at the switch.
  - Works while new sales are closed. With no valid publishable key, it uses Stripe's own page and the key never reaches the browser.
  - After a failed payment, the Account page also has "Approve or pay this bill", leading to the open invoice's page.
  - The portal is gone: no `/premium/manage`, `portalConfig`, `openPortal`, **Manage billing** or `billing.stripe.com` in the code. The setup script creates only the product and prices, and leaves existing portal configurations alone.
- [x] **Step 2: Run** `npm test -- card stripe`. Expected: FAIL.
- [x] **Step 3: Implement.** Pay only invoices of the stored subscription, never another open bill. Every message that points to **Manage billing** now points to **Change card**. In `src/switching.ts`, a 400 `resource_missing` counts as a declined card only when the error has no `param`: Stripe's no-card error has none.

Seen in the sandbox: setup sessions accept `ui_mode: "form"` with `return_url`, and `hosted_page` with `success_url` and `cancel_url`, with `currency`, `allowed_payment_method_types: ["card", "link"]` and `customer_update`. Updating the subscription's card also updates the waiting schedule's. `invoices.pay` with the new card makes a `past_due` subscription `active`. A decline is a 402 `card_declined`; a card needing approval is a 402 `invoice_payment_intent_requires_action`, and the bill stays open with a `hosted_invoice_url`.
- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Try it in the sandbox:** change card while active, and recover from a failed renewal on a test clock.
- [x] **Step 6: Commit** as `feat: change card in Llama, and drop Stripe's portal`.

**Stop 3:** the owner tries the whole journey before Task 14.

---

### Task 13b: Llama's own payment form, and a faster pop-up

From the owner's notes at Stop 3.

**Files:**
- Modify: `public/pay.js`, `public/styles.css`, `src/checkout.ts`, `src/card.ts`, `src/premium-pages.tsx`, `src/account-pages.tsx`, `src/index.tsx`, `test/fake-stripe.ts`
- Test: `test/pay-script.test.ts`, `test/pay-page.test.ts`, `test/checkout.test.ts`, `test/card.test.ts`

**Interfaces:**
- Consumes: `startCheckout`, `startCardChange`, `PayPopup`
- Produces: sessions with `ui_mode: "elements"` in the page and `hosted_page` without it. `PayPopup` takes `button: string` (the words on Llama's button) and no longer takes `below`

- [x] **Step 1: Write the failing tests**
  - Both kinds of session use `ui_mode: "elements"` with `return_url`, and `allowed_payment_method_types: ["card", "link"]`. The fallback is still `hosted_page`.
  - `pay.js` calls `stripe.initCheckoutElementsSdk({ clientSecret, elementsOptions: { appearance } })` as soon as the pop-up opens, with a promise for the secret. If Llama's answer is a redirect or a failure, or they close first, nothing of Stripe's is left on the page or can pay.
  - It makes a Payment Element with `wallets: { link: "never", applePay: "never", googlePay: "never" }`. Below Llama's button is an Express Checkout Element with only Link, Apple Pay and Google Pay. The "or" line and that element show only if one of them is available. If it can't load, paying by card still works.
  - Llama's button calls `actions.confirm()`. The express buttons call `actions.confirm({ expressCheckoutConfirmEvent: event })`. While one is being answered, both are disabled and the pop-up can't be closed. An error is shown in Stripe's words, the details stay, and they can try again.
  - An outline of the form shows from the first moment until the card fields are ready. It's hidden from screen readers, which hear "Loading". It doesn't move for people who prefer reduced motion.
  - Every rule from Task 10 still holds: 15 seconds before Stripe's own page is used, late answers ignored, focus, Escape (also from inside Stripe's frames), keyboard, and the bank's step on top.
  - `startCheckout` asks for the subscriptions, the price and the open pages at the same time, and asks again for the pages and subscriptions at the same time after making the session. If other pages turn up then, they're closed and the subscriptions are asked for once more. Every existing test about paying twice still passes unchanged.
  - `startCardChange` asks for the subscriptions and the open bills at the same time. Older card pages are closed after the answer has gone (`waitUntil`), and a failure there is logged.
- [x] **Step 2: Run** `npm test -- pay checkout card`. Expected: FAIL.
- [x] **Step 3: Implement.** Remove what was only there for Stripe's pre-built form, including the line below it about the amount.
- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Try it in the sandbox:** buy with a card, buy with bank approval, change card, pay a failed bill, and measure the time from the press to the fields being ready. Before: 2.3 seconds for a card change, nearly 3 for buying.
- [x] **Step 6: Commit** as `feat: Llama's own payment form, with Link as a choice`.

---

### Task 13c: The Account, welcome and switch pages, and shorter wording

**Files:**
- Modify: `src/account-pages.tsx`, `src/premium-pages.tsx`, `src/pages.tsx`, `src/membership.ts`, `src/index.tsx`, `src/art.tsx`, `public/styles.css`
- Create: `src/icons.tsx`
- Test: `test/account.test.ts`, `test/premium-page.test.ts`, `test/switch.test.ts`, `test/card.test.ts`, `test/membership.test.ts`

**Interfaces:**
- Produces: `MembershipDetails.card` becomes `{ brand: string; name: string; last4: string | null; expires: string | null } | null`, and each receipt gains `what: string` ("Yearly plan", "Monthly plan" or "Premium")

- [x] **Step 1: Write the failing tests** for every row of the spec's "Wording" table, word for word, and:
  - The Account page has the three panels, in every state in the spec's "Account" table, with the tag for each.
  - Known card brands show their logo with the name as its text for screen readers. An unknown brand shows a plain card. Link shows "Link" and no digits.
  - The welcome page has the four tiles. "Coming soon" ones have no link. Free limits come from the same constants the site enforces.
  - The switch page's rows add up to what is charged today, with account credit as its own row when there is any.
  - No page says the same amount twice, except the switch page's total and its button.
- [x] **Step 2: Run** `npm test`. Expected: FAIL.
- [x] **Step 3: Implement** the screens in `docs/design/premium-screens.html`, with the site's own colours and fonts and no new packages. No inline styles or scripts. They must work at 320px wide, by keyboard, and without JavaScript. The llama and icons are decoration, hidden from screen readers.
- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Look at every state** in a browser at 320px and 1080px beside the drawn screens.
- [x] **Step 6: Commit** as `feat: fuller Account and welcome pages, in fewer words`.

**Stop 3 again:** the owner looks at both.

---

### Task 13d: Calmer Account page, clearer welcome page

From the owner's notes at the second Stop 3, and drawn in `docs/design/account-welcome-emails.html`.

**Files:**
- Modify: `src/account-pages.tsx`, `src/premium-pages.tsx`, `src/index.tsx`, `src/icons.tsx`, `public/styles.css`
- Test: `test/account.test.ts`, `test/premium-page.test.ts`, `test/membership.test.ts`, `test/card.test.ts`, `test/switch.test.ts`

**Interfaces:**
- Produces: `GET /premium/soon/route` and `GET /premium/soon/offline`, for signed-in members

- [x] **Step 1: Write the failing tests** for each Account and welcome row of the spec's "Wording" table, word for word, in every membership state, and:
  - The next payment's amount is always there when it's known, and is what will really be charged, credit included. When it isn't known, the date alone is given.
  - One main button at most in the highlighted area. The change card form, its `owed` field and what it may charge work as before.
  - The two dummy buttons open a page with the feature's name, what it will do, and "This feature isn't built yet.", with a way back to their trips. Signed out leads to sign-in. Without Premium leads to `/premium`.
- [x] **Step 2: Run** `npm test`. Expected: FAIL.
- [x] **Step 3: Implement** the drawing. Remove styles and markup that nothing uses any more. Receipts stay a table for screen readers, with quiet column names.
- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Look at every state** at 320px, 768px and 1080px beside the drawing.
- [x] **Step 6: Commit** as `feat: a calmer Account page and a clearer welcome`.

---

### Task 14: Emails and the hourly job

**Files:**
- Create: `src/emails.ts`
- Modify: `src/auth.ts` (use the shared sender), `src/webhook.ts` and `src/checkout.ts` (send the started email after a sync), `src/index.tsx` (export `scheduled`), `wrangler.jsonc` (`"triggers": { "crons": ["*/10 * * * *"] }`)
- Test: `test/emails.test.ts`

**Interfaces:**
- Consumes: `syncCustomer`, `Synced`, `localDate`, `money`
- Produces:
  - `sendEmail(env: Env, email: { to: string; subject: string; text: string; html?: string; key?: string }): Promise<boolean>` (`key` becomes Resend's `Idempotency-Key`; without a Resend key in development it prints the email and returns true)
  - `syncAndWelcome(env: Env, customerId: string): Promise<Billing | null>` replaces direct `syncCustomer` calls in the webhook and welcome page
  - `runEmailJob(env: Env, now: number): Promise<void>`
  - Default export of `index.tsx` becomes `{ fetch: app.fetch, scheduled }`

- [x] **Step 1: Write the failing tests**
  - **Started:** the webhook and the welcome page both syncing sends one email. It has the plan, price, first charge date, how often they're charged, and a link to `<SITE_URL>/login?next=/account`. A returning subscriber's says they were charged today and doesn't mention a trial.
  - If Resend fails, the webhook still returns 200 and the next hourly job sends it. If the subscription is over 3 days old, it's marked as sent and logged, not emailed.
  - **Trial ending:** sent with 23 hours left, not with 25. Says "tomorrow", or "today" if a retry lands on the local day the trial ends. Amount and date use the customer's currency and time zone.
  - **Yearly renewal:** sent 14 days before, not 15, and never for monthly plans or during a trial. If a switch to monthly is waiting, it gives the monthly amount.
  - Running the job twice, or twice at once, sends one of each. The next year's renewal sends again.
  - The database says active but Stripe says cancelled or cancelling: nothing is sent.
  - One customer's Stripe error doesn't stop the others.
  - Sign-in codes are still emailed as before.
  - The words in the spec's "Wording" table for emails, for monthly and yearly, each country's currency, and a trial or paying today. The HTML and plain text say the same things, and everything put into the HTML is escaped.
  - They're sent while `PREMIUM_SALES` is closed. With `SITE_URL` missing, nothing is sent, it's logged once per job or webhook, and the webhook still gives 200.
  - If account credit changes the next charge and Stripe says so, the timed emails give the real amount.

- [x] **Step 2: Run** `npm test -- emails`. Expected: FAIL.
- [x] **Step 3: Implement.** Claim before sending: `UPDATE billing SET trial_email_for = ? WHERE user_id = ? AND trial_email_for IS NOT ?`, and send only if a row changed. If sending fails, put the old value back. The values are the subscription ID for the started email, and `<subscription ID>:<date in ms>` for the other two; use the same value in the idempotency key. The job selects candidates from the database, then syncs each before deciding. It does nothing when `membersOn` is false.
- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Commit** as `feat: email people about their trial and renewals`.

---

### Task 15: AI plan limits

**Needed before launch, not started.** Put aside on 29 December 2026. Don't start it until the owner says so.

**Files:**
- Create: `migrations/0005_premium_plans.sql`
- Modify: `src/config.ts`, `src/trips.ts`
- Test: `test/plans.test.ts`

**Interfaces:**
- Produces: `FREE_PLANS_PER_DAY = 200`, `PREMIUM_PLANS_PER_DAY = 500` (replacing `PLANS_PER_DAY`). `claimPlan` and `plansLeft` keep their signatures.

- [ ] **Step 1: Write the failing tests**
  - 200 free plans today: a free person gets `"daily"`, a Premium person gets a claim.
  - 500 Premium plans today: a Premium person gets `"daily"`, a free person gets a claim.
  - 8 plans made on Premium this month, then Premium ends: `plansLeft` is 5.
  - The tenth plan in a day works and the eleventh gives `"daily"`, counting free and Premium plans together.
- [ ] **Step 2: Run** `npm test -- plans`. Expected: FAIL.
- [ ] **Step 3: Implement.** Migration: `ALTER TABLE plan_requests ADD COLUMN premium INTEGER NOT NULL DEFAULT 0;`. Keep the check and the claim in one SQL statement.
- [ ] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat: separate AI plan caps for free and Premium`.

---

### Task 16: Terms, privacy and refund pages

**Files:**
- Modify: `src/premium-pages.tsx`, `src/pages.tsx` (footer), `src/index.tsx`
- Test: `test/legal.test.ts`

**Interfaces:**
- Consumes: `LEGAL`, `salesProblem` (Task 3 already refuses live keys while any text is null)

- [x] **Step 1: Write the failing tests.** `/terms`, `/privacy` and `/refunds` return 200 with their title and headings, for anyone. Each starts with "This is placeholder text, not legal advice. It will be replaced before Llama takes real payments." The footer links to all three on every page. **A live key is still refused while any page is a placeholder**, however long its text is, and once all three are marked as final it isn't.
- [x] **Step 2: Run** `npm test -- legal stripe`. Expected: FAIL.
- [x] **Step 3: Implement.** `LEGAL` entries become `{ title: string; placeholder: boolean; sections: { heading: string; text: string }[] }`. The owner asked for placeholder text: short, plain sections that describe only what Llama really does today (accounts by email code, trips stored, Stripe for payments, Resend for emails, Claude for writing plans, cancelling, trials), with "[To be decided]" wherever a real decision, name, address or law is needed. Don't promise refunds, name a company or cite laws.
- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Commit** as `feat: add terms, privacy and refund pages`.

---

### Task 17: The setup guide

For the owner, who isn't a developer and has said they get lost in long processes. Rewritten on 29 December 2026: the test clock page in the first version is dropped, because the sandbox scripts already cover it.

**Files:**
- Create: `docs/setup-guide.md`
- Modify: `README.md`, `package.json`, `wrangler.jsonc`, `.dev.vars.example`, `src/index.tsx`, `src/pages.tsx` (testing bar)
- Test: `test/dev.test.ts`

**Interfaces:**
- Produces: `GET /dev/emails`, only on a computer: all the emails as they'd look for the signed-in member, or with sample details for someone without a membership. It sends nothing

- [x] **Step 1: Write the failing tests.** `/dev/emails` gives 404 without `DEV_MODE`, even with a sandbox key, and with a live key. With it, it shows each email's subject and body using the real code, and never calls Resend or marks anything as sent. The testing bar links to it as "See the emails".
- [x] **Step 2: Run** `npm test -- dev`. Expected: FAIL. Then implement it.
- [x] **Step 3: Fix the release order.** `deploy` updates the database, then publishes. `deploy:first` publishes, then updates the database, for the very first release only. `stripe:listen` forwards exactly `WEBHOOK_EVENTS` to `localhost:8787/stripe/webhook`: a test compares the two lists. Add `SITE_URL` to `wrangler.jsonc`, empty, with a comment.
- [x] **Step 4: Write the guide.** It starts with a table: what each part is for, whether they need it now, and what they'll have at the end. Each part is short, numbered, says what they should see after each step, and what to do if they don't. Parts:
  1. Try Llama on your computer.
  2. Connect your Stripe sandbox: keys, `scripts/stripe-setup.ts`, updates, and each Dashboard setting in the spec's "Stripe setup", with why it matters in a few words.
  3. Send real emails with Resend.
  4. Put Llama online, as a test site or a real one.
  5. Take real payments: a checklist from "Before charging real customers", the live setup (new keys, script, webhook address, the site's address for Apple Pay, Google Pay and Link), and one real payment and refund by the owner.
  6. Day to day: find a customer, refund, cancel for someone, read the logs.
  7. In a hurry: close new sales, and why not to remove the Stripe keys instead. `npm run deploy` puts back the value in `wrangler.jsonc`.
  8. What Llama doesn't do yet: the open decisions, placeholder features, one shared cap on AI plans, and what a refund doesn't do.
- [x] **Step 5: Shorten the README** to what Llama is, what works, how to run it, a link to the guide, and how the code is organised. Correct everything that's out of date, such as "There are no payments yet."
- [x] **Step 6: Check every command and setting.** Run each local command that is safe to run. Check each Dashboard name against Stripe's, Cloudflare's or Resend's current documentation, and mark any that couldn't be checked.
- [x] **Step 7: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 8: Commit** as `docs: a setup guide, step by step`.

**Stop 4:** the owner tries the new pages, sees the emails, reads the legal pages and follows the guide's Resend part.

---

### Task 18: Try it in the sandbox

Needs the owner's Stripe sandbox. Follow the new README from the start, so this tests the instructions too. Record each result here.

- [x] **Through Checkout:** the first list in the spec's "Testing". Include the traveller check with `test+location_SG@example.com`, and confirm bank debits aren't offered. Google Pay, Apple Pay and Link need a secure, registered address, so check them once a test site is online. Confirm the Stripe customer has the name and address entered.
  - Done, in the pop-up and on Stripe's own page. The Singapore traveller paid in A$. Only cards and Link are offered. Not tried: Google Pay and Apple Pay, which need a secure address.
- [x] **With test clocks:** the second list, running the email job from `/dev` at matching times.
  - Done: trial to paid, renewals, a failing card until Stripe gives up, and a bank approval. Each email arrived once.
- [x] **Switch monthly to yearly** part way through a month: a full year starts that day at the full yearly price, less credit for the unused month. Repeat during a trial and confirm the trial continues and nothing is charged.
  - Done, also during a trial and back to monthly.
- [x] **Cancel while a payment is failing:** move the clock forward another 3 weeks and confirm no further charge was attempted.
  - Done. The bill is now voided as well, and Stripe refuses payment of it.
- [ ] **One-subscription limit:** confirm whether Stripe's own setting blocks a second subscription during a trial.
  - Not tried. Llama doesn't rely on it.
- [ ] **Stripe's trial reminder:** check whether it arrives from the sandbox. If not, describe it in the demo.
  - Not tried. Llama sends its own.
- [x] **Close sales:** set `PREMIUM_SALES` to `"closed"`. Confirm a new person can't buy, a member can still cancel and switch, and a renewal still reaches Llama.
  - Done.
- [x] **Sales off:** remove the secrets and confirm today's "coming soon" pages return.
  - Done.
- [x] **Commit** any fixes, each with a test that failed first.
  - Done, and the final review's fixes too.

### Task 19: More testing shortcuts

Asked for by the owner on 30 December 2026. Only on a computer, like the others in the dark bar.

**Files:**
- Create: `src/dev.ts`
- Modify: `src/index.tsx`, `src/pages.tsx`, `src/membership.ts` (move `endForTesting` out), `public/app.js`, `public/styles.css`, `docs/setup-guide.md`, `test/fake-stripe.ts`
- Test: `test/dev.test.ts`

**Interfaces:**
- Produces: `POST /dev/past-member`, `POST /dev/paying-member`, `POST /dev/next-payment`

- [x] **Step 1: Write the failing tests**
  - **Past member:** signs in as someone new whose free trial has been used and has ended. `/premium` offers "Subscribe", without a trial, and buying charges today.
  - **Paying member:** signs in as someone new on the monthly plan whose trial is over and whose first payment has been made. They're on a Stripe test clock, with a working test card. `/account` shows the plan, next payment and one receipt.
  - **Next payment:** moves that member's clock to just after their next payment is taken, waits until Stripe is ready, syncs, and leads to `/account`. Pressing it again and again gives one more receipt each time. It works after switching plan, cancelling (the plan ends) and changing to a card that can't be charged (`4000 0000 0000 0341`: the payment fails, and Account says what is owed).
  - The next payment button shows only for a member on a test clock. Everyone else sees the other shortcuts.
  - All three give 404 without `DEV_MODE`, and do nothing without sandbox keys. A live key never reaches Stripe. A form from another site is refused.
  - If Stripe is slow or refuses, the page says what happened and what to try, and never shows an error page.
- [x] **Step 2: Run** `npm test -- dev`. Expected: FAIL.
- [x] **Step 3: Implement.** Moving a clock takes 11 to 15 seconds, so the button says so and can't be pressed twice. The dark bar groups them: "Become" (new customer, past member, paying member), then "Now" (skip to the next payment, end this subscription), then "See the emails".
- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Commit** as `feat: shortcuts for testing past and paying members`.

---

### Task 20: Saved cards

Approved by the owner on 30 December 2026, as drawn in `docs/design/saved-cards.html`. Start it once Task 19 and the final review's fixes are in.

**Files:**
- Create: `src/saved-cards.ts`
- Modify: `src/card.ts`, `src/checkout.ts`, `src/membership.ts`, `src/webhook.ts`, `src/index.tsx`, `src/account-pages.tsx`, `src/premium-pages.tsx`, `src/legal-pages.tsx`, `public/pay.js`, `public/styles.css`, `test/fake-stripe.ts`, the spec, `docs/premium-flow.md`
- Test: `test/saved-cards.test.ts`, and the existing card, checkout, webhook and page tests

**Interfaces:**
- Produces: `savedCards(stripe, customer): Promise<SavedCard[]>`, where `SavedCard = Card & { id: string; expired: boolean }`; `POST /account/card/use`, `POST /account/card/remove`, `POST /account/card/agree`

**Rules**
- A card is offered again only if its owner ticked "Save this card to my account, so I can use it again". The box is never ticked for them. It's under the card fields when buying and when adding a card. It says nothing about Link, Apple Pay or Google Pay.
- Stripe keeps the answer, as the card's `allow_redisplay`: `always` if they ticked it, `limited` if not. Llama has no table of its own.
- `savedCards` lists cards of type `card` with `always`, newest first. The same card entered twice (one `fingerprint`) is shown once. If one of them is in use, that's the one shown.
- The card in use is always shown, ticked or not, and can't be removed. An unticked card leaves the list once another is used.
- An expired card says "Expired". It can be removed, but not used.

- [x] **Step 1: Write the failing tests**
  - **Buying in the pop-up:** the session has `saved_payment_method_options: { payment_method_save: "enabled", allow_redisplay_filters: ["always"] }`. The answer that gives `clientSecret` also gives `cards`, the usable saved ones. If they can't be read, `cards` is empty and buying still works. Reading them is asked for alongside what's asked already, so the pop-up isn't slower.
  - **With saved cards** the pop-up lists them, the newest chosen, then "Use a new card". Choosing that shows the card fields and the box. Without any, it looks as it does today, plus the box.
  - **Confirming:** a saved card is `confirm({ paymentMethod })`. A new one is `confirm({ savePaymentMethod: ticked })`. Link and wallets send neither. A declined saved card is explained in Llama's own problem line, because there's no card field to show it.
  - **Adding a card:** `savePaymentMethod` can't be used on a `setup` session. If the box is ticked, the page first sends `/account/card/agree` the session's ID, which puts `save: "1"` in its metadata. If that fails, nothing is confirmed, and it says so. That session then only takes the same choice, because the first could still arrive late (changed after review). If they untick it after it was noted, it's taken out. The session must be theirs, for a card, and open.
  - **After adding a card:** Stripe marks every card from a `setup` page `always`, so Llama sets it to `limited` unless `save` is `"1"`. That's done when they return and again by the webhook for `checkout.session.completed`, because they may never return. It works on Stripe's own page too. A failure is logged, and makes the webhook be sent again.
  - The bills in the session's metadata are still read right with `save` beside them. With no bills, nothing is paid.
  - **Use this card:** `/account/card/use` takes the card's ID and `owed`, as the page showed it. It checks that the card is theirs, saved, and not expired, and that they owe what was shown. Then it does what adding a card does today, with the same messages. If something is owed, the button says so: "Use this card and pay A$12".
  - An old `/account/card/done` address, opened after they've chosen another card, doesn't bring its card back.
  - **Remove:** `/account/card/remove` checks with Stripe, then and there, that the card is theirs, saved, and not used by any live subscription. Stripe doesn't refuse to remove the card in use, so Llama must. It removes every copy of the same card. "Visa ending in 4242 removed." Pressing it twice says the same.
  - **Without a membership**, Account still lists saved cards with Remove, and nothing else to do with them.
  - If Stripe can't be read in time, Account says so as it does today, and offers no Use or Remove.
  - Someone else's card, or an ID that isn't a card's, changes nothing. Forms from another site are refused. All of it works without JavaScript.
  - The privacy page says that saved cards are kept by Stripe, not Llama, until they're removed.
- [x] **Step 2: Run** `npm test -- saved-cards`. Expected: FAIL.
- [x] **Step 3: Implement.** Seen in the real sandbox: `confirm({ paymentMethod })` works while the card fields aren't on the page; `getSession().savedPaymentMethods` was empty, so the list has to come from Llama; `elementsOptions: { savedPaymentMethod: { enableSave: "never", enableRedisplay: "never" } }` hides Stripe's own box and list.
- [x] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [x] **Step 5: Commit** as `feat: saved cards`.

---

## Needed before launch, not started

Recorded on 30 December 2026, from a separate pre-launch review. Don't start any of these until the owner says so.

1. **Notice when Stripe's updates are lost.** Who has Premium depends only on the saved status, and the scheduled job only syncs people who are due an email. If Stripe's messages never arrive, an ended subscription keeps Premium for good. Two reviews found this separately, using the fake Stripe. Direction: re-sync saved live rows daily, within Cloudflare's request limits.
2. **Handle refunds and disputes.** `WEBHOOK_EVENTS` has no events for them. In the pre-launch review's sandbox test, a full refund left Premium on and the next month was charged. Events to consider: `charge.refunded`, `charge.dispute.created` and `radar.early_fraud_warning.created`. **Ask the owner first** what each one does to Premium.
3. **Stop free use from blocking paying members' AI plans.** `PLANS_PER_DAY` (200) is shared by everyone, while Premium sells 10 a day each. This is Task 15.
4. **Optimised routes and offline trips are sold but not built.** Build them, or label them "coming soon" wherever Premium is sold. **Ask the owner first** which.

**Also check once Llama has a secure address:** Apple Pay, Google Pay and Link in the pop-up. Pay with each one, then open Account: a card from Apple Pay or Google Pay must not be listed as saved, because nobody agreed to that.

---

## Not in this plan

Everything under "Later: more countries" stays out.
