# Premium Subscriptions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let signed-in people buy, use and manage Llama Premium, monthly or yearly, through Stripe's hosted Checkout.

**Architecture:** Llama creates Checkout and customer portal sessions, and keeps one `billing` row per person. One sync function reads the person's subscriptions from Stripe and saves the result; the welcome page, the webhook and an hourly job all use it. `hasPremium` reads only that row.

**Tech Stack:** Cloudflare Workers, D1, Hono 5 JSX, TypeScript, `stripe` 23.4.0, Resend over `fetch`, Vitest 5 with `@cloudflare/vitest-plugin`.

**Spec:** `docs/superpowers/specs/2026-12-29-premium-subscriptions-design.md`. Read both. Section names in quotes below refer to it.

## Global Constraints

- Prices in minor units: AU `aud` 1200 / 5900, NZ `nzd` 1500 / 7500, SG `sgd` 1000 / 5000 (monthly / yearly). Trial: 7 days, card required, once per account.
- Stripe API version `2026-12-16.endive`, the one `stripe` 23.4.0 uses. Pin the package exactly (no `^`).
- Lookup keys `premium_monthly`, `premium_yearly`. Tax code `txcd_10103000`. Prices tax-inclusive, `aud` as default currency.
- Every Checkout Session sets `subscription_data.billing_mode.type` to `flexible`.
- Every form works without JavaScript. No inline scripts or styles (the content security policy blocks them).
- Database times are milliseconds since 1970. Stripe's are seconds: convert at the edge, in `billing.ts` only.
- Payment status, amounts and dates come from Stripe, never from an event's contents or `src/config.ts`.
- Without both Stripe secrets, the site behaves exactly as it does today.
- Page wording: plain, sentence case, Australian spelling, like the existing pages.
- Never print, log or commit a secret. The owner enters keys. Use sandbox keys (`sk_test_`) only.

## Review Focus

1. **Coming back from the portal before the webhook arrives.** `/premium` should already show the change, such as "Premium ends 5 January". (Task 7)
2. **Paying in an older Checkout tab while starting a new one.** They must end with one subscription, not two. (Task 6)
3. **Cancelling while a payment is failing.** The card must not be tried again. (Task 7)
4. **A trip that was deleted, or belongs to someone else, in the return link.** They should see the welcome page, not an error. (Task 6)
5. **A trial ending late in the evening UTC.** The date shown must be the customer's local date, not the UTC one. (Task 2)

## Files

| File | Responsibility |
|---|---|
| `src/config.ts` | Adds secrets to `Env`, the `COUNTRIES` list and new caps |
| `src/countries.ts` | Country lookup and price wording |
| `src/stripe.ts` | Stripe client, whether sales are on, price lookup |
| `src/billing.ts` | The `billing` table, sync, who has Premium |
| `src/checkout.ts` | Starting and finishing Checkout, opening the portal |
| `src/webhook.ts` | Signature check and which events trigger a sync |
| `src/emails.ts` | Sending through Resend, the three emails, the hourly job |
| `src/premium-pages.tsx` | `/premium`, welcome, legal and development pages |
| `src/legal.ts` | Text for terms, privacy and refunds |
| `scripts/stripe-setup.ts` | Creates the product, prices and portal configurations |
| `scripts/check-test-clock.ts` | One-off check that Checkout accepts a test-clock customer |
| `test/fake-stripe.ts`, `test/helpers.ts`, `test/setup.ts` | Test support |

---

## Review stops and owner steps

The owner asked to check progress along the way. Building pauses at each stop until they say to go on. Between stops, it continues without asking.

| Stop | After | What the owner can check | What only the owner can do |
|---|---|---|---|
| **1. Foundations** | Task 3 | Prices per country, the setup script, the test results | Create a Stripe account and a sandbox. Put the sandbox secret key in `.dev.vars`. Run the two scripts and pay with a test card. |
| **2. Buying works** | Task 8 | Buy, manage and cancel Premium on their own computer | Install the Stripe CLI and sign in to it. Put the webhook secret in `.dev.vars`. Choose the sandbox's Dashboard settings. |
| **3. Everything built** | Task 12 | Emails, AI plan limits, legal pages, README | Create a Resend account with the same address as the Stripe account. Put its key in `.dev.vars`. |
| **4. Ready to merge** | Task 13 and the final review | The full sandbox walk-through and the review findings | Approve merging into `main`. Decide whether the GitHub repository is public or private. |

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

- [x] **Step 7: Owner check, needs a Stripe sandbox.** Result, 29 December 2026: both scripts worked, and Checkout accepted the test-clock customer. The subscription is `trialing`, on the clock, with flexible billing. Task 13 can use test clocks with Checkout. The owner puts the sandbox key in `.dev.vars`, runs both scripts, and pays with card 4242 4242 4242 4242. Record in this file whether Checkout accepted the test-clock customer. If it didn't, Task 13 creates those subscriptions in the Stripe Dashboard instead. Tasks 4 to 12 don't wait for this.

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

### Task 9: Emails and the hourly job

**Files:**
- Create: `src/emails.ts`
- Modify: `src/auth.ts` (use the shared sender), `src/webhook.ts` and `src/checkout.ts` (send the started email after a sync), `src/index.tsx` (export `scheduled`), `wrangler.jsonc` (`"triggers": { "crons": ["0 * * * *"] }`)
- Test: `test/emails.test.ts`

**Interfaces:**
- Consumes: `syncCustomer`, `Synced`, `localDate`, `money`
- Produces:
  - `sendEmail(env: Env, email: { to: string; subject: string; text: string; key?: string }): Promise<boolean>` (`key` becomes Resend's `Idempotency-Key`; without a Resend key in development it prints the email and returns true)
  - `syncAndWelcome(env: Env, customerId: string): Promise<Billing | null>` replaces direct `syncCustomer` calls in the webhook and welcome page
  - `runEmailJob(env: Env, now: number): Promise<void>`
  - Default export of `index.tsx` becomes `{ fetch: app.fetch, scheduled }`

- [ ] **Step 1: Write the failing tests**
  - **Started:** the webhook and the welcome page both syncing sends one email. It has the plan, price, first charge date, how often they're charged, and a link to `<SITE_URL>/login?next=/premium`. A returning subscriber's says they were charged today and doesn't mention a trial.
  - If Resend fails, the webhook still returns 200 and the next hourly job sends it. If the subscription is over 3 days old, it's marked as sent and logged, not emailed.
  - **Trial ending:** sent with 23 hours left, not with 25. Says "tomorrow", or "today" if a retry lands on the local day the trial ends. Amount and date use the customer's currency and time zone.
  - **Yearly renewal:** sent 14 days before, not 15, and never for monthly plans or during a trial. If a switch to monthly is waiting, it gives the monthly amount.
  - Running the job twice, or twice at once, sends one of each. The next year's renewal sends again.
  - The database says active but Stripe says cancelled or cancelling: nothing is sent.
  - One customer's Stripe error doesn't stop the others.
  - Sign-in codes are still emailed as before.

- [ ] **Step 2: Run** `npm test -- emails`. Expected: FAIL.
- [ ] **Step 3: Implement.** Claim before sending: `UPDATE billing SET trial_email_for = ? WHERE user_id = ? AND trial_email_for IS NOT ?`, and send only if a row changed. If sending fails, put the old value back. The values are the subscription ID for the started email, and `<subscription ID>:<date in ms>` for the other two; use the same value in the idempotency key. The job selects candidates from the database, then syncs each before deciding. It does nothing when sales are off.
- [ ] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat: email people about their trial and renewals`.

---

### Task 10: AI plan limits

**Files:**
- Create: `migrations/0004_premium_plans.sql`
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

### Task 11: Terms, privacy and refund pages

**Files:**
- Modify: `src/premium-pages.tsx`, `src/pages.tsx` (footer), `src/index.tsx`
- Test: `test/legal.test.ts`

**Interfaces:**
- Consumes: `LEGAL`, `salesProblem` (Task 3 already refuses live keys while any text is null)

- [ ] **Step 1: Write the failing tests.** `/terms`, `/privacy` and `/refunds` return 200 with their title, and "This page hasn't been written yet." while the text is null. The footer links to all three when sales are on.
- [ ] **Step 2: Run** `npm test -- legal`. Expected: FAIL.
- [ ] **Step 3: Implement.** Don't draft legal wording: the owner supplies it. Blank lines in `text` separate paragraphs.
- [ ] **Step 4: Run** `npm test && npm run check`. Expected: PASS.
- [ ] **Step 5: Commit** as `feat: add terms, privacy and refund pages`.

---

### Task 12: Development tools, release order and README

**Files:**
- Modify: `src/index.tsx`, `src/premium-pages.tsx`, `src/billing.ts`, `package.json`, `wrangler.jsonc`, `.dev.vars.example`, `README.md`
- Test: `test/dev.test.ts`

**Interfaces:**
- Produces: `GET /dev`, `POST /dev/clock` (field `time`) and `POST /dev/emails` (field `time`); `ensureCustomer` gains an optional `testClock?: string`

- [ ] **Step 1: Write the failing tests.** Without `DEV_MODE`, all three routes return 404, even with a sandbox key. With it, `/dev/clock` puts the signed-in person's new Stripe customer on a test clock (and refuses if they already have a customer), and `/dev/emails` runs `runEmailJob` at the given time.
- [ ] **Step 2: Run** `npm test -- dev`. Expected: FAIL.
- [ ] **Step 3: Implement** the routes and one plain page with both forms.
- [ ] **Step 4: Fix the release order.** `deploy` updates the database, then publishes. `deploy:first` publishes, then updates the database, for the very first release only. Add `stripe:listen`, which forwards exactly `WEBHOOK_EVENTS` to `localhost:8787/stripe/webhook`. Add `SITE_URL` to `wrangler.jsonc`.
- [ ] **Step 5: Update the README:** the features table, `deploy:first`, the new files, and "Sell Premium" steps for the sandbox and then live. Cover the setup script, webhook address, events and API version, then each Dashboard-only setting in "Stripe setup": payment methods, retries, emails (linking to `/premium`), card statement name, branding, Adaptive Pricing off, and the one-subscription limit redirecting to `/premium`. For live, add tax threshold monitoring (head office address and product tax category; it doesn't cover Australia, the home country) and automatic card updates. Add the owner's launch checklist from "Before charging real customers". Note that deleting a test clock deletes its customer, so use a new email address afterwards.
- [ ] **Step 6: Run** `npm test && npm run check`. Expected: PASS.
- [ ] **Step 7: Commit** as `docs: explain Stripe setup and releases`.

---

### Task 13: Try it in the sandbox

Needs the owner's Stripe sandbox. Follow the new README from the start, so this tests the instructions too. Record each result here.

- [ ] **Through Checkout:** the first list in the spec's "Testing". Include the traveller check with `test+location_SG@example.com`, and confirm bank debits aren't offered.
- [ ] **With test clocks:** the second list, running the email job from `/dev` at matching times.
- [ ] **Switch monthly to yearly** part way through a month: a full year starts that day at the full yearly price, less credit for the unused month. Repeat during a trial and confirm the trial continues and nothing is charged. If `billing_cycle_anchor: "now"` ends the trial, stop and tell the owner.
- [ ] **Cancel while a payment is failing:** move the clock forward another 3 weeks and confirm no further charge was attempted.
- [ ] **One-subscription limit:** confirm whether Stripe's own setting blocks a second subscription during a trial.
- [ ] **Stripe's trial reminder:** check whether it arrives from the sandbox. If not, describe it in the demo.
- [ ] **Sales off:** remove the secrets and confirm today's "coming soon" pages return.
- [ ] **Commit** any fixes, each with a test that failed first.

## Not in this plan

Whether a refund or dispute ends Premium is still the owner's decision, needed before real customers. Everything under "Later: more countries" also stays out.
