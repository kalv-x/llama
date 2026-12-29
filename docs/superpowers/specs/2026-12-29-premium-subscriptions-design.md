# Premium subscriptions for Llama

Status: **approved by the owner**, 29 December 2026. Not built yet. An earlier draft was checked by a separate reviewer. This version was then checked against Stripe's [SaaS subscriptions guide](https://docs.stripe.com/get-started/use-cases/saas-subscriptions), and against Stripe's implementation planner.

Decided by the owner: hosted Checkout; keep every feature on the sales pages; keep A$59 a year; launch in Australia, New Zealand and Singapore, at NZ$15 or NZ$75 and S$10 or S$50; only cards, Apple Pay, Google Pay and Link at launch; Adaptive Pricing off for launch; a reminder 1 day before a trial ends; both Stripe's and Llama's sign-up emails on for the demo.

Still open: what a refund or dispute does to Premium, needed before real customers (see "Before charging real customers").

"My call" marks a choice made while writing this. The owner confirmed them all when approving the design. Cancelling straight away after a failed payment was added later, and the owner went ahead with it.

## Intent

Let people buy Llama Premium by the month, or by the year at a discount, using Stripe. Llama expects more customers and more countries within 6 to 12 months, so launch choices shouldn't make that harder.

**Assumption:** the first version is a demo in a Stripe sandbox, built so it can take real customers later. Going live means repeating the Stripe setup with live keys, not changing code (see "Test and live stay separate").

## Goals

- A signed-in person can start Premium, monthly or yearly, and has it as soon as they return from Stripe.
- They can cancel, switch plan, update their card and see invoices without contacting anyone.
- Premium turns off by itself when a subscription ends.
- Managed Payments and more countries can be added later without rebuilding.

## Not included

- Selling outside Australia, New Zealand and Singapore, Stripe Tax and Managed Payments (see "Later").
- Coupons, gift or team plans, or more than one paid tier.
- Building the placeholder features, such as optimised routes and offline trips. This work is the subscription integration only.
- Refund or dispute screens. The owner handles these in the Stripe Dashboard. Llama isn't told about them, so neither one ends Premium by itself.

**It has failed if** someone is charged and doesn't get Premium, pays twice, can't easily cancel, or is charged a different price from the one shown.

## Approaches

| Approach | Trade-off |
|---|---|
| **Hosted Checkout (chosen)** | Least code that still ties payment to a Llama account. Customers leave the site to pay. |
| Payment Links or pricing table | Less setup, but a looser link to the account, and unlocking Premium still needs code. |
| Embedded Checkout or Elements | Customers stay on the site, for more code and looser security settings. |

The owner chose hosted Checkout on 29 December 2026. Embedded Checkout uses the same Checkout Sessions, so moving to it later leaves the billing code in place.

## What Premium includes and costs

- **Price:** A$12 a month or A$59 a year in Australia, as already set in `src/config.ts` and confirmed by the owner. Yearly is 59% cheaper than 12 monthly payments. New Zealand and Singapore prices are under "Currency".
- **Trial:** 7 days, card required, once per Llama account. A returning subscriber pays straight away. Someone could get another trial with a new email address; that is accepted.
- **Features:** all current Premium and Free features stay on the sales pages (decided by the owner). Placeholder pages stay as they are. See "Before charging real customers" for what this means at launch.

## What people see

`/pricing` keeps the comparison. Its Premium button goes to `/premium`, which is where people buy and manage:

```
Llama Premium
Optimised routes, Google Maps export, offline trips and unlimited AI plans.

Paying from: Australia  (change)

(•) Yearly   A$59 a year, about A$5 a month    Save 59%
( ) Monthly  A$12 a month

[ Start 7-day free trial ]
Free until 5 January, then A$59 a year. Cancel any time.
```

The line under the button must match the selected plan, and must work without JavaScript, like every other form in Llama. For example, show each plan's terms beside its option.

| Who is looking at `/premium` | What they see |
|---|---|
| Signed out | The offer, with a button to sign in and come back |
| Never subscribed | The offer above |
| Subscribed before | The same offer without the trial: "Subscribe", charged today |
| On trial | "Your trial ends 5 January, then A$59 a year" and **Manage billing** |
| Active | Plan, next renewal date and **Manage billing** |
| Cancelled but still paid up | "Premium ends 5 January" and **Manage billing** |
| Switching to monthly at year end | "Yearly until 5 January, then A$12 a month" and **Manage billing** |
| Payment failed | "We couldn't take your payment. Update your card or approve the payment to keep Premium", **Manage billing** and **Cancel Premium** |

- If someone arrives from a locked feature on a trip, keep the existing explanation of that feature and return them to that trip after paying.
- Signed-in people get a "Premium" link in the header (my call). There is no account page today.
- **Cancel Premium** appears when a payment has failed because Stripe's portal hides its own cancel button while an unpaid invoice can be paid. It opens the portal's direct cancellation page, which still works. There it cancels straight away, not at the end of the period: otherwise Stripe would keep retrying the card, and someone could be charged after cancelling. (Added while planning.)
- Subscribers always see the price Stripe will charge them, not the price in `src/config.ts`. The two will differ if prices change later, because existing subscribers keep their old price.
- If they leave Checkout without paying, they return to `/premium` with nothing changed.

The example shows Australia. Changing country reloads the page with that country's prices.

## How it works

1. `POST /premium/checkout` receives the plan and the country, creates a Stripe customer if this person has none, creates a Checkout Session in that country's currency and redirects to it. The subscription carries the person's Llama user ID, so it can be traced if records ever disagree.
2. Stripe returns them to `/premium/welcome` with the session ID. Llama checks that the session belongs to the signed-in person, syncs the subscription, then shows the trip they came from or a short welcome.
3. `POST /stripe/webhook` hears about later changes and runs the same sync.
4. `POST /premium/manage` opens the Stripe customer portal, or its cancellation page, and returns to `/premium`.

**Sync** is one function used by steps 2 and 3. It fetches the current subscription from Stripe and saves that, rather than trusting the contents of an event. Stripe can send events twice or out of order, and this makes both harmless.

### Database

A new `billing` table has one row per person, created before their first Checkout:

| Column | Purpose |
|---|---|
| `user_id` | Primary key, references `users` |
| `stripe_customer_id` | Unique; how a webhook finds the person |
| `stripe_subscription_id`, `status`, `plan` | Current subscription, as Stripe reports it |
| `amount`, `currency` | What this person is actually charged |
| `current_period_end`, `cancel_at` | Dates shown on `/premium` |
| `next_plan`, `next_amount`, `next_change_at` | A plan switch waiting to happen, if any |
| `country` | Launch country chosen at checkout; used for dates in emails |
| `started_email_for`, `trial_email_for`, `renewal_email_for` | Which subscription or renewal date each email was last sent for |
| `trial_used_at` | Set the first time a trial starts and never cleared |
| `updated_at` | Last sync |

`plan_requests` gains a `premium` column, defaulting to 0. No card details reach Llama.

### Who has Premium

`hasPremium` reads this table. It is already the only place that decides, so its callers don't change.

- **Yes:** `trialing`, `active`, `past_due`. Premium continues while Stripe retries a failed payment.
- **No:** every other status, or no row.

This is only safe with payment methods that confirm straight away. With bank debits, Stripe can report `active` [before the money arrives](https://docs.stripe.com/billing/subscriptions/overview.md#delayed-payment-confirmation), then `past_due` if the debit fails, and both count as Premium. So launch accepts only cards, Apple Pay, Google Pay and Link (decided by the owner). Before adding a bank debit, change this rule to wait for `invoice.paid`.

Stripe's guide suggests its [Entitlements](https://docs.stripe.com/billing/entitlements) feature for deciding access. With one paid tier, the subscription status is enough. Reconsider if Llama adds a second tier.

Someone who cancels keeps Premium until the period they paid for ends, because Stripe keeps the status `active` until then.

### Preventing double payment

- If the person already has a subscription that counts as Premium, or one that is `unpaid` or `paused`, `POST /premium/checkout` sends them to the portal.
- Before creating a session, expire that customer's open Checkout Sessions, so two tabs can't both be paid.
- Two clicks at once must not create two Stripe customers.
- A sync never replaces a current subscription with an older or ended one. If a customer ever has two live subscriptions, keep the stored one and log an error for the owner, unless only the other one gives Premium.
- As a backstop, turn on Stripe's own [limit of one subscription per customer](https://docs.stripe.com/payments/checkout/limit-subscriptions), sending people to `/premium`. Stripe's list of statuses it checks doesn't include trials, so test that case and don't rely on this alone.

### Prices

Stripe holds the prices, found by the lookup keys `premium_monthly` and `premium_yearly`, so the same code works in the sandbox and live. `src/config.ts` holds the amounts to display. If the two disagree for the customer's currency, Llama refuses to start Checkout and logs an error, so nobody pays a price they weren't shown.

### Security

- The check in `src/index.tsx` that rejects forms from other sites must skip `POST /stripe/webhook` and nothing else. That address relies on Stripe's signature, checked against the raw request body. Invalid signatures get a 400.
- Add `https://checkout.stripe.com` and `https://billing.stripe.com` to `formAction` in the content security policy. Without them, some browsers block the redirect.
- `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are Cloudflare secrets, and go in `.dev.vars` locally. The owner enters them.
- Refuse live Stripe keys when `SHOW_CODES` is on. That mode lets anyone sign in as anyone, including into their billing.

### When something fails

- **Stripe can't be reached at checkout:** return to `/premium` with "We couldn't open the payment page. Try again in a minute." It doesn't promise they haven't been charged, because an earlier payment may have gone through.
- **The welcome page can't sync:** say the payment went through and Premium will appear shortly. The webhook finishes the job.
- **The webhook can't sync:** return an error so Stripe retries, which it does for up to three days.
- **A webhook is for an unknown customer:** log it and return success.

### Turning it on

If the Stripe secrets aren't set, Llama keeps today's "coming soon" pages. Adding the secrets starts sales, so local development still needs no setup.

## Emails

The demo shows two versions of the sign-up email side by side (decided by the owner):

| | Stripe's trial reminder | Llama's welcome |
|---|---|---|
| Message | Your trial is ending | Your trial has started, and what happens next |
| Control | Logo, colours and link | Everything, including wording and timing |
| Turned on in | Stripe Dashboard | Llama's code |

A trial customer in the demo gets both at about sign-up. **Before real customers, turn Stripe's off (recommended)**, so nobody gets a "trial ending" message on their first day.

Llama sends these through Resend, which it already uses for sign-in codes:

| Email | When | What it says |
|---|---|---|
| **Premium has started** (my call) | Straight after signing up | A welcome, not a reminder: the plan, the price, the date of the first charge, how often they'll be charged, and a link to cancel |
| **Your trial ends tomorrow** (decided by the owner) | 1 day before the trial ends | The amount, the date and a link to cancel |
| **Your yearly plan renews soon** (my call) | 14 days before a yearly renewal | The amount, the date and a link to cancel |

- **Why the first email is needed:** [Visa](https://usa.visa.com/dam/VCOM/global/support-legal/documents/visa-new-subscription-rules-flier.pdf) requires the subscription terms to be sent at sign-up, and notice at least 7 days before a trial turns into a charge. With a 7-day trial, only a sign-up email can do that. [Stripe says](https://support.stripe.com/questions/2020-visa-trial-subscription-requirement-changes-faq) the trial's end can be covered in that first email. Visa's documents date from 2019 and 2020, so confirm this with Stripe before launch.
- **Mastercard:** its separate trial reminder rule [doesn't cover trials of 7 days or less](https://support.stripe.com/questions/guidance-for-mastercard-recurring-billing-compliance-updates). It does expect a reminder before yearly renewals, which is what the third email is for.
- **Why Stripe's versions aren't enough:** its trial reminder can only go out 7 days before, and its renewal reminder might also be sent during a trial. The renewal one stays off.
- An hourly Cloudflare scheduled job sends the two timed emails. Before each one, it syncs the subscription, and sends nothing if the person has cancelled.
- Each email is sent once per trial or renewal, even if the job or a webhook runs twice. The `billing` table records what was sent. If sending fails, the job tries again the next hour while the email is still useful.
- Dates use the local time of the customer's launch country.
- Without a Resend key, local development prints the email to the console.

## Launch countries: Australia, New Zealand and Singapore

Decided by the owner. `src/config.ts` holds the list of countries, so adding one later is a small change once its tax and prices are settled.

- Set the country from Cloudflare's visitor country, and let people change it. Llama's customers travel, so location alone would get it wrong. If it is unknown, use Australia.
- For a visitor anywhere else, say "Premium is available in Australia, New Zealand and Singapore for now", with a way to choose one of them if they live there.
- Checkout requires a billing address. If it is outside the three countries anyway, honour the sale and log it for the owner.

This depends on people answering honestly. It limits other sales rather than guaranteeing none.

### Currency

Decided by the owner: people see and pay a set price in their own currency. A subscriber can't change currency later without cancelling and resubscribing.

| Country | Monthly | Yearly | Yearly saving |
|---|---|---|---|
| Australia | A$12 | A$59 | 59% |
| New Zealand | NZ$15 | NZ$75 | 58% |
| Singapore | S$10 | S$50 | 58% |

Decided by the owner. The New Zealand and Singapore prices are close to the Australian prices at the rates on 29 December 2026 (A$1 = NZ$1.21 or S$0.85), rounded.

- The page shows each country's own yearly price per month and saving, not Australia's.
- Stripe converts these payments to Australian dollars and keeps 2%. Customers always pay the set price, and exchange rate changes affect what Llama receives.
- Review the amounts about once a year. New amounts apply to new subscribers only.
- Stripe allows several currencies on one price, so there are still only two prices to manage.
- **Always set `currency` on the Checkout Session** from the chosen country. Otherwise Stripe [picks it from the customer's location](https://docs.stripe.com/payments/checkout/localize-prices/manual-currency-prices), so an Australian travelling in Singapore could be shown A$59 by Llama and S$50 by Checkout. The price mismatch check wouldn't catch that, because both amounts are valid.

### Tax

For the owner's accountant to confirm. Unlike the UK and EU, all three countries have a sales threshold before registration:

| Country | Registration threshold, over 12 months |
|---|---|
| Australia | A$75,000 turnover, which [includes exports](https://www.ato.gov.au/businesses-and-organisations/international-tax-for-business/australians-doing-business-overseas/exports-and-gst) |
| New Zealand | [NZ$60,000](https://www.ird.govt.nz/gst/gst-for-overseas-businesses/supplying-remote-services-into-new-zealand) of sales to customers there |
| Singapore | [S$1 million worldwide and S$100,000](https://www.iras.gov.sg/taxes/goods-services-tax-(gst)/gst-and-digital-economy/overseas-businesses) to consumers there |

So launch uses standard Checkout, without Managed Payments. Track sales by country, and review tax well before reaching any threshold. Stripe's free [threshold monitoring](https://docs.stripe.com/tax/monitoring) emails the owner as sales near a limit, but doesn't cover the home country, so track Australia's separately. New Zealand is likely to matter first of the two overseas countries.

## AI plan limits

Today one cap of 200 AI plans a day covers the whole site, so free use could block paying customers.

- Record whether each plan was made on Premium, and give free and Premium separate daily site caps: 200 free and 500 Premium (my call). The owner should compare these with the spending limit in the Claude Console.
- Plans made on Premium don't count towards the 5 free plans a month, so someone whose Premium ends isn't locked out.
- The limit of 10 a day per person stays.

## Stripe setup

The README gets step-by-step instructions, for the sandbox and then live:

- **Product:** one "Llama Premium" product, with a software-as-a-service tax code for personal use (`txcd_10103000`), which Managed Payments accepts. Two prices, monthly and yearly, each with A$, NZ$ and S$ amounts and A$ as the default currency, tax-inclusive, with the lookup keys above.
- **Webhook:** `checkout.session.completed`; `customer.subscription.created`, `.updated` and `.deleted`; `invoice.paid` and `invoice.payment_failed`, which Stripe's guide lists as the minimum along with `checkout.session.completed`; and the `subscription_schedule` events, which report plan switches waiting to happen. All of them run the same sync.
- **API version:** fix one version in the code and on the webhook. Since `2025-03-31.basil`, `current_period_end` is on the [subscription item](https://docs.stripe.com/changelog/basil/2025-03-31/deprecate-subscription-current-period-start-and-end), not the subscription.
- **Billing mode:** `flexible`, set explicitly on each Checkout Session, so a change in Stripe's default can't change how people are charged.
- **Portal:** update card, see invoices, cancel at the end of the period (straight away if a payment has failed, which needs a second portal configuration), and switch plan. Monthly to yearly applies now: a full new year starts that day, with credit for unused time. This needs `billing_cycle_anchor` set to `now`, because Stripe's flexible billing otherwise [keeps the old billing date](https://docs.stripe.com/billing/subscriptions/billing-mode/compare); yearly to monthly applies at the end of the year. By default, switching during a trial ends the trial and charges straight away. Set `trial_update_behavior` to `continue_trial` so it doesn't.
- **Failed payments:** use Smart Retries, with up to 8 tries in 2 weeks (Stripe's default for new accounts), then cancel.
- **Emails from Stripe:** receipts, failed payments and [payments that need the customer's approval](https://docs.stripe.com/billing/revenue-recovery/customer-emails) on. Trial reminders on for the demo only. Upcoming renewals off (see "Emails").
- **Name on card statements:** 10 characters or fewer, such as LLAMA, so Stripe can add its "trial over" wording to the first charge.
- **Checkout branding:** Llama's logo and colours, so the payment page looks like the site.
- **Payment methods:** turn on only cards, Apple Pay, Google Pay and Link. Leave bank debits off (see "Who has Premium").
- **Link:** on in the payment method settings, for the sandbox and live (decided by the owner). Stripe can't transfer cards saved with Link to another provider. If Llama ever moves, Link subscribers can stay on Stripe while new customers join the new provider, or be asked to enter a card again.
- **Adaptive Pricing:** off for launch (decided by the owner). It converts prices at the current exchange rate and adds 2–4% for the customer. Llama's set prices already take priority over it in A$, NZ$ and S$, so it would only affect other currencies, which Llama doesn't show or sell in at launch.

## Test and live stay separate

Sandbox customers don't exist in live mode, so test records must never reach the live database. They would break billing for those people and could leave them with free Premium.

- **Sandbox testing** happens on a computer with `npm run dev`, which has its own database. The Stripe CLI forwards webhooks to it.
- **Showing the emails in a demo:** a Stripe sandbox only emails confirmed members of the Stripe team, and Resend without a verified domain only emails the address that signed up for it. Use one address for the Stripe team, the Resend account and the Llama test customer, and add a Resend key to `.dev.vars`. **Check Stripe's email early:** its [email page](https://docs.stripe.com/billing/revenue-recovery/customer-emails) says trial reminders can be sent from a sandbox this way, but its [trial page](https://docs.stripe.com/billing/subscriptions/trials/manage-trial-compliance) says they can't. If it doesn't arrive, describe it in the demo instead.
- **Moving time forward:** Stripe's test clocks don't move Llama's own clock. Local development needs a way to put a test customer on a test clock, and to run the email job as if it were a chosen time. Neither may exist on the live site.
- **Test clocks and Checkout:** a customer can only be put on a test clock when they are created, and Stripe's guide says test clocks don't run the Checkout page. **Check early** whether a test-clock customer can pay through Checkout. If not, create their subscription directly in Stripe for the tests that move time forward.
- **The live site** only ever gets live keys and starts with an empty `billing` table.
- **An online test site,** if wanted, needs its own Cloudflare environment, database and secrets. It isn't part of this work.

## Releasing

`npm run deploy` publishes new code before updating the database, so Premium checks would briefly fail. Update the database first. The very first deploy is the exception, because it creates the database, so it needs its own documented step. This copy has no database ID in `wrangler.jsonc`, so it appears not to have been deployed yet.

## Testing

Automated tests cover the Premium rule for each status, sync (repeated, out of order, second subscription), webhook signatures, one trial per account, each email (sent once, right time, not after cancelling), the price mismatch check in each currency, the currency set on each Checkout Session, the launch country rules, double-checkout protection and the AI plan limits.

By hand in the sandbox, in two groups:

- **Through Checkout, in real time:** buy each plan from each country, resubscribe without a trial, close Checkout without paying, try to subscribe twice (including during a trial), and buy once with Link. Also buy from Australia as a customer Stripe places in Singapore, using an email like `test+location_SG@example.com`, and check that Checkout still shows A$.
- **With test clocks, to move time forward:** let a trial convert, renew, fail a payment and recover, fail until cancelled, cancel while a payment is failing, cancel normally, switch both ways (monthly to yearly part way through a month must start a full year that day), switch during a trial without ending it, and have a renewal that needs the customer's approval. Stripe doesn't send approval emails from a sandbox, so approve that one on the invoice's Stripe page.

## Before charging real customers (owner)

- **Recommended:** finish optimised routes and offline trips, or label them "coming soon" on the sales pages. The same goes for "Invite friends" and the day map in the Free list. Charging for features that don't exist yet risks refunds, disputes and misleading-advertising complaints. This doesn't hold up building or sandbox testing.
- A verified Stripe account with two-step authentication, and a bank account for payouts.
- In Stripe: tax threshold monitoring on, which needs the head office address, and automatic card updates on.
- **Decide what a refund or dispute does to Premium.** Until then, someone who is refunded or disputes a charge keeps Premium unless the owner also cancels their subscription. Ending it automatically means also listening for `charge.refunded` and `charge.dispute.created`.
- An accountant's advice on GST in all three countries.
- The text for terms, a privacy policy and a refund policy. Llama has none of these today. The build adds the pages and footer links, and Checkout must not go live with them empty.
- Working emails from a verified domain, with `SHOW_CODES` off. Sign-in codes and all three Premium emails depend on this.
- Stripe's trial reminder turned off in live mode, if Llama's welcome is the one you keep.
- Confirmation from Stripe that the sign-up email and 1-day reminder meet the current card rules for a 7-day trial.

## Later: more countries

1. Choose who handles tax before the first sale in each new market. The UK and EU can require registration from the first consumer sale. The current lean is Managed Payments, at an extra 3.5%.
2. Turn it on before selling there, because it can't be added to existing subscriptions. Launch subscribers would stay on standard billing.
3. Confirm with Stripe that it can be used for some countries only. It is set per Checkout Session, so this looks possible.
4. Set local prices for each market before opening it.
5. Weigh the lock-in: Managed Payments relies on Link, and customers only authorise charges made through it, so those subscribers would be harder to move to another provider.

To keep this open, all Checkout settings live in one function, and the design avoids things Managed Payments doesn't support, such as a custom payment domain or custom text by the pay button.

## Left to the builder

File layout, function names, page wording beyond the examples, visual details within the existing style, the test tool, and whether to use Stripe's library or call its API directly. The library must be checked on Cloudflare Workers, where webhook signatures need its async method.
