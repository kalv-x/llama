# Premium subscriptions for Llama

Status: **approved by the owner**, 29 December 2026, and built on the branch `premium-subscriptions`. Still to come: the AI plan limits, and what's under "Before charging real customers". [The flow map](../../premium-flow.md) shows how it works. An earlier draft was checked by a separate reviewer. This version was then checked against Stripe's [SaaS subscriptions guide](https://docs.stripe.com/get-started/use-cases/saas-subscriptions), and against Stripe's implementation planner.

Decided by the owner: one "Get Llama Premium" page; paying in a pop-up on that page; managing a membership inside Llama, not in Stripe's portal; keep every feature on the sales pages; keep A$59 a year; launch in Australia, New Zealand and Singapore, at NZ$15 or NZ$75 and S$10 or S$50; only cards, Apple Pay, Google Pay and Link at launch; Adaptive Pricing off for launch; a reminder 1 day before a trial ends; both Stripe's and Llama's sign-up emails on for the demo.

**Revised after the owner tried the first version (Stop 2):** two pages became one, and Stripe's full payment page and its customer portal were replaced. The rules about prices, double payment and who has Premium didn't change.

Still open: what a refund or dispute does to Premium, needed before real customers (see "Before charging real customers").

"My call" marks a choice made while writing this. The owner confirmed them all when approving the design. Cancelling straight away after a failed payment was added later, and the owner went ahead with it.

## Intent

Let people buy Llama Premium by the month, or by the year at a discount, using Stripe. Llama expects more customers and more countries within 6 to 12 months, so launch choices shouldn't make that harder.

**Assumption:** the first version is a demo in a Stripe sandbox, built so it can take real customers later. Going live means repeating the Stripe setup with live keys, not changing code (see "Test and live stay separate").

## Goals

- A signed-in person can start Premium, monthly or yearly, and has it as soon as they return from Stripe.
- They can cancel, switch plan, use, add and remove cards, and get receipts on Llama's own Account page, without contacting anyone.
- Paying and managing a membership feel like part of Llama, not another company's site.
- Premium turns off by itself when a subscription ends.
- Managed Payments and more countries can be added later without rebuilding.

## Not included

- Selling outside Australia, New Zealand and Singapore, Stripe Tax and Managed Payments (see "Later").
- Coupons, gift or team plans, or more than one paid tier.
- Building the placeholder features, such as optimised routes and offline trips. This work is the subscription integration only.
- Refund or dispute screens. The owner handles these in the Stripe Dashboard. Llama isn't told about them, so neither one ends Premium by itself.

**It has failed if** someone is charged and doesn't get Premium, pays twice, can't easily cancel, or is charged a different price from the one shown.

## Approaches

**Paying**

| Approach | Trade-off |
|---|---|
| Stripe's full payment page (first version) | Least code, but a jump to a different site, which the owner disliked. |
| **Stripe's form in a pop-up on Llama's page (chosen)** | Llama's page stays behind it, and its colours and corners can match. Needs JavaScript and a slightly looser security policy. |
| Custom form (Elements) | Full control, for the most code to build and keep working. |
| Payment Links or pricing table | Less setup, but a looser link to the account. |

**Managing a membership**

| Approach | Trade-off |
|---|---|
| Stripe's customer portal (first version) | Almost no code, and Stripe's default advice. It can't be embedded, and it looks like a separate billing site. |
| The portal with Llama's branding and direct links | Quick, but still a separate site. |
| **Llama's own Account page (chosen)** | Feels like one product. Llama takes on switching, cancelling and card changes, so these need careful testing. |

Card details still go only to Stripe. The same Checkout Sessions are used as before, so the checks on price, trial and double payment carry over.

## What Premium includes and costs

- **Price:** A$12 a month or A$59 a year in Australia, as already set in `src/config.ts` and confirmed by the owner. Yearly is 59% cheaper than 12 monthly payments. New Zealand and Singapore prices are under "Currency".
- **Trial:** 7 days, card required, once per Llama account. A returning subscriber pays straight away. Someone could get another trial with a new email address; that is accepted.
- **Features:** all current Premium and Free features stay on the sales pages (decided by the owner). Placeholder pages stay as they are. See "Before charging real customers" for what this means at launch.

## What people see

### Get Llama Premium

One page at `/premium`. `/pricing` leads there, and the header link says "Premium".

The screens are drawn in [docs/design/premium-screens.html](../../design/premium-screens.html), which the owner approved at Stop 3. Exact wording is under "Wording" below.

| Who is looking | What they see |
|---|---|
| Signed out | The same page. The button signs them in, then brings them back to the plan they chose with the pop-up open |
| Never subscribed | The offer above |
| Subscribed before | The same offer without the trial: "Subscribe", charged today |
| Has a membership | "You're on Premium", with a link to their account, and no way to buy again |

- Each option shows its price once. One line under the button says when they first pay.
- If someone arrives from a locked feature on a trip, explain that feature and return them to that trip after paying.
- Changing country reloads the page with that country's prices.

### The payment pop-up

- It opens over the page and shows the price, when they first pay, and the card fields. On a phone it fills the screen.
- **Stripe provides the card fields; Llama provides everything else,** including the button and every word around it (`ui_mode: elements`). Llama first used Stripe's pre-built form, which showed "Total due 0.00" when saving a card and pre-ticked saving it to Link.
- **Card comes first. Link, Apple Pay and Google Pay are separate buttons below it,** shown only where they work. Nobody's card is saved to Link unless they choose Link.
- **Someone who has saved cards pays with one of them,** the newest unless they choose another, or uses a new card. A saved card can be used before Stripe's card fields have loaded, or if they never do. See "Saved cards".
- **It never opens blank.** An outline of the form shows straight away. Llama asks Stripe its questions at the same time where the order doesn't matter, and Stripe's fields start loading before the answers are back.
- **Nothing moves when Link and the wallets arrive late.** The pop-up is placed by its top, and they're the last thing in it.
- Closing it changes nothing. The country and plan stay selected.
- After paying, they go to the trip they came from or a short welcome.
- Without JavaScript, or if the form can't load, the same button uses Stripe's full payment page. Nobody is left unable to pay. That page asks for the name on the card. Link is off there, because Stripe would pre-tick saving the card to it.
- **It must not cover a bank's approval step.** Stripe opens that over the whole page. The browser's built-in `<dialog>` would hide it, so the pop-up is built another way.

### Account

The header's "Sign out" becomes an **Account** menu with "Account" and "Sign out". `/account` shows their email and their membership. Drawn in [docs/design/account-welcome-emails.html](../../design/account-welcome-emails.html), approved by the owner on 29 December 2026. It answers, in this order: what plan am I on and when do I pay next, which card is used, where are my receipts, how do I cancel.

- One soft highlighted area for the plan, with no outlines anywhere. The rest is plain text on white in one column, separated by thin lines, with what someone can do at the right.
- The highlight turns red only when a payment has failed. Then it leads with the problem, what is owed and how to fix it.
- One main button at most. Cancelling is a quiet link at the bottom.

| Membership | What they see | What they can do |
|---|---|---|
| None | "You're on the free plan" | Get Premium |
| On trial | "Your trial ends 5 January, then A$59 a year" | Switch, cancel, change cards |
| Active | Plan, price and renewal date | Switch, cancel, change cards |
| Cancelled but still paid up | "Premium ends 5 January" | Keep Premium, change cards |
| Switching to monthly at year end | "Yearly until 5 January, then A$12 a month" | Keep yearly, cancel, change cards |
| Payment failed | "We couldn't take your payment. Add a new card or use a saved one to keep Premium" | Add or use another card, approve or pay the bill, cancel |
| Ended | "Premium ended", any receipts and saved cards | Get Premium, remove cards |

- **Nothing that costs money or ends Premium happens on the first click.** Switching and cancelling each show a short confirmation page with the exact result. These pages work without JavaScript.
- Members always see the price Stripe will charge them, not the price in `src/config.ts`. The two will differ if prices change later.
- The cards and receipts are read from Stripe when the page opens, and aren't stored. If Stripe can't be reached, the rest of the page still works.
- Receipts are the last 12 payments, as Stripe's PDF files. Free trials don't produce one.

### Saved cards

Drawn in [docs/design/saved-cards.html](../../design/saved-cards.html), approved by the owner on 30 December 2026.

- **A card is only offered again if its owner ticked "Save this card to my account, so I can use it again".** The box is under the card fields, when buying and when adding a card. It's never ticked for them. It says nothing about Link, Apple Pay or Google Pay, so those are never saved by it.
- **Stripe keeps the cards and the answer,** as the card's `allow_redisplay`: `always` if they agreed, `limited` if not. Llama has no table of its own.
- Account lists the card in use first, saved or not, then the saved ones, newest first. The same card entered twice is listed once. A card that wasn't saved leaves the list once another is used.
- The card in use can't be removed. An expired card can be removed, but not used.
- Someone without a membership still sees the cards they saved, and can only remove them.
- "Use this card" and "Remove" are plain forms, so they work without JavaScript. On Stripe's own page, buying has Stripe's own box and list. Adding a card there has no box, so that card is never offered again.

### After subscribing

Drawn in the same file. "You're on Premium", when the next payment is and how much. Then "What you've unlocked", a line saying what the list is, and four features. Each says what it does in a full sentence and has a button that names what happens. The buttons line up.

Optimised routes and offline trips aren't built. For now their buttons open a page that says so (decided by the owner). They must be real, or labelled, before charging real customers.

### Wording

Say each thing once, in plain words. Short, but never so short that someone has to guess: use full sentences to explain, and buttons that say what will happen.

| Where | Wording |
|---|---|
| Plan options | "Yearly" with "Save 59%" and "A$59 a year". "Monthly" and "A$12 a month" |
| Under the button, first time | "Free until 5 January. Cancel any time." |
| Under the button, subscribed before | "Cancel any time." The button says "Subscribe" |
| Signed out | "Sign in to start. The free trial is for new members. Cancel any time." |
| Premium list | Everything in Free. 10 AI plans a day. Directions in Google Maps. Optimised routes. Offline trips. (No fair use note: the limit is in the list) |
| Pop-up, trial | "Start your free trial". "Free until 5 January, then A$59 a year." Button: "Start free trial" |
| Pop-up, paying today | "Subscribe". "Yearly plan, A$59 a year." Button: "Pay A$59" |
| Pop-up, saved cards | "Visa ending in 4242" and "12/27" for each, then "Use a new card" |
| Pop-up, box under the card fields | "Save this card to my account, so I can use it again" |
| Pop-up, add a card | "Add a new card", and no sentence. Button: "Add and use this card" |
| Pop-up, add a card with a bill | Button: "Add this card and pay A$12" |
| Pop-up, the box couldn't be noted | "We couldn't check if your choice about saving this card went through. Try again, or close this and start over." If they then change the box: "We can't change your choice about saving this card now. Close this and start over." If the page is closed by then: "This form has expired. Close it and start again." |
| Account, active | "Monthly plan". "Your next payment is A$12 on 29 January." Button: "Switch to yearly", beside "Save A$85 a year". The amount is what will really be charged |
| Account, trial | "Yearly plan, free trial". "Your first payment is A$59 on 5 January." |
| Account, about to be charged | "Your next payment of A$59 is due now." |
| Account, switching | "Yearly plan". "You'll move to the monthly plan on 29 December 2027. Your next payment is A$12 that day." Button: "Keep yearly" |
| Account, ending | "Premium ends on 29 December 2027". "You won't be charged again." Button: "Keep Premium" |
| Account, failed payment | "We couldn't take your payment". "You owe A$12 for your monthly plan. Add a new card or use a saved one to pay it and keep Premium. The card you add will be the one in use." A saved one is only mentioned if there is one. Button: "Add a new card". Link: "Approve or pay this bill" |
| Account, no membership | "You're on the free plan". Button: "Get Premium" |
| Account, cards | "Payment cards". "Visa ending in 4242", "Expires 12/27" or "Expired 12/25". The one in use says "In use". The others have "Remove" and "Use this card", or "Use this card and pay A$12". Button: "Add a new card". Beside it, "The card you add will be the one in use." With a bill, "You owe A$12. Add a new card or use a saved one to pay it." comes first |
| Account, cancelling | "Your trips stay in your account if you cancel." Link: "Cancel Premium" |
| Welcome, features | "What you've unlocked". "Four things you can now do that aren't on the free plan." |
| Google Maps | "Directions in Google Maps". "Open any day of a trip in Google Maps, with that day's stops already added." Button: "Choose a trip to open" |
| AI plans | "10 AI plans a day". "Ask Llama to plan a new trip whenever you like. The free plan stops at 5 a month." Button: "Plan a new trip" |
| Routes | "Optimised routes". "Reorder a day's stops so you spend less time getting between them." Button: "Optimise a trip" |
| Offline | "Offline trips". "Save a trip to your phone and open it without internet, like on a plane." Button: "Save a trip offline" |
| Welcome, last line | "To switch plan or cancel, go to your account." |
| Switch to yearly | Rows: Yearly plan A$59. Unused days on your monthly plan −A$12. Pay today A$47. Then "Your next payment is A$59 on 29 December 2027." Buttons: "Pay A$47", "Keep monthly" |
| Switch during a trial | "You'll pay A$12 a month when your trial ends on 5 January." Button: "Switch to monthly" |
| Switch to monthly | "Your yearly plan runs until 29 December 2027. After that, you'll pay A$12 a month." Button: "Switch to monthly" |
| Cancel | "You'll keep Premium until 29 December 2027. You won't be charged again." Then "Your trips stay in your account." |
| After switching | "You're on the yearly plan." or "Your switch to the monthly plan is saved.", with the date in the highlight below |
| After keeping | "You're keeping Premium." or "You're staying on the yearly plan." |
| After a card change | "Card changed." or "Card changed and payment made." |
| After removing a card | "Visa ending in 4242 removed." |

Messages about something unclear or unpaid keep saying exactly what is and isn't known. They get shorter, not vaguer.

## How it works

1. `POST /premium/checkout` receives the plan, the country and the terms shown. It creates a Stripe customer if needed, checks for an existing subscription, then creates a Checkout Session in that country's currency. The pop-up receives what it needs to show Stripe's form (`ui_mode: elements`); without JavaScript the browser goes to Stripe's page (`hosted_page`). The subscription carries the person's Llama user ID.
2. Stripe returns them to `/premium/welcome` with the session ID. Llama checks that the session is theirs, syncs, then shows the trip they came from or a short welcome.
3. `POST /stripe/webhook` hears about later changes and runs the same sync.
4. The Account page changes a membership by asking Stripe directly, then syncs before showing the result.

**Sync** is one function used throughout. It fetches the current subscription from Stripe and saves that, rather than trusting the contents of an event. Stripe can send events twice or out of order, and this makes both harmless.

### Changing a membership

Each of these was tried in the owner's sandbox on 29 December 2026.

| Change | What Llama asks Stripe to do |
|---|---|
| Monthly to yearly | Switch now and start a full year today, with credit for the unused month. NZ$75 less NZ$15 was charged as NZ$60, the same as Stripe's preview |
| Either switch, during a trial | Change the plan only. Nothing is charged and the trial's end stays the same. Asking for a new billing date here is refused |
| Yearly to monthly | Schedule it for the end of the year. "Keep yearly" removes the schedule |
| Cancel | End it at the end of the paid period or trial. "Keep Premium" undoes it |
| Cancel while a switch is waiting | Remove the schedule first, because Stripe refuses otherwise |
| Cancel when a payment has failed | End it straight away, so the card isn't tried again |
| Cancel just after a trial ends or a plan renews | Stripe waits about an hour before charging. Until the new bill is paid, end it straight away, because ending with the period would still charge them |
| Cancel with any older bill unpaid | End it straight away. In the sandbox, ending with the period still let Stripe charge the old bill afterwards |
| Cancel with more than one subscription | End all of them, so "You won't be charged again" is true |
| A subscription has ended, however that happened | Void its open bills. Stripe stops collecting them, but its emailed link would still take the money, for nothing |
| The owner sets a later end date in the Dashboard | It isn't a cancellation until its last period, so Account shows the next payment and the end date, and Cancel works. Switching isn't offered |
| Add a card | Collect the card in the pop-up without charging, then use it for this subscription. If the page showed a payment that's owed, pay that bill with the new card, and never more than was shown |
| Use a saved card | The same, with a card they already have. Llama first checks that it's theirs, saved and not expired, and that they owe what the button said |
| Remove a card | Detach every copy of it. Stripe would also detach the card in use, so Llama checks just before that no live subscription is paid with it |

- **Stripe marks every card from a page that only collects one as a card to offer again,** though nobody agreed. So Llama changes it to `limited` unless they ticked the box. That's done when they come back, and by the webhook in case they never do.
- **Stripe only takes the box's answer itself when someone buys.** When adding a card, the pop-up first has Llama note the answer with the session, as `save` beside the bills. If that can't be confirmed, the card isn't sent, and that session only takes the same answer from then on, because the first could still arrive late and undo another.
- **An old link can't bring back an old card.** Choosing a saved card first closes any open card page. Then it notes on the Stripe customer, as `card_chosen_after`, when the newest one was made, finished or not, with the IDs of any finished in that same second. Cards from those and earlier ones are then ignored. A returning card page checks this last, just before its card is used.

- **Nobody pays more than the amount they confirmed.** Stripe works out the credit at the moment of the switch and won't take a fixed moment. So Llama checks the amount again when they press the button. If it's the same or less, it goes ahead. If it's more, even by a cent, or the page is over an hour old, Llama shows the new amount and asks again. The credit falls by about a cent every half hour, so this is rare.
- **What the cancel page promises is what happens.** The button sends back everything the page said: when each membership ends, why, and which bills are due. If any of it has changed, such as a payment going through, nothing is cancelled and the page is shown again. If Stripe can't confirm a change, Llama says so rather than "Nothing has changed".
- **A declined card changes nothing.** The person keeps their current plan and is told to try another card.
- **If their bank must approve a payment:** a switch isn't made, nothing is charged, and Llama says why. For a failed renewal, Stripe's page for that one bill opens. This is the only time a member leaves Llama.
- Switching uses today's price in the currency they already pay in. Nobody can change currency while they have a membership.

### Database

A new `billing` table has one row per person, created before their first Checkout:

| Column | Purpose |
|---|---|
| `user_id` | Primary key, references `users` |
| `stripe_customer_id` | Unique; how a webhook finds the person |
| `stripe_subscription_id`, `status`, `plan` | Current subscription, as Stripe reports it |
| `amount`, `currency` | What this person is actually charged |
| `current_period_end` | When the next payment is due, or a trial ends |
| `cancel_at` | When it's set to end, or when it ended |
| `next_plan`, `next_amount`, `next_change_at` | A plan switch waiting to happen, if any |
| `country` | Launch country chosen at checkout; used for dates in emails |
| `started_email_for`, `trial_email_for`, `renewal_email_for` | Which subscription or renewal date each email was last sent for |
| `email_tried_at` | When the email job last tried this person, so that those who keep failing don't hold up the rest |
| `trial_used_at` | Set the first time a trial starts and never cleared |
| `updated_at` | Last sync |

No full card details reach Llama, and nothing about a card is stored. The AI plan limits, which come later, will add a `premium` column to `plan_requests`.

### Who has Premium

`hasPremium` reads this table. It is already the only place that decides, so its callers don't change.

- **Yes:** `trialing`, `active`, `past_due`. Premium continues while Stripe retries a failed payment.
- **No:** every other status, or no row.

This is only safe with payment methods that confirm straight away. With bank debits, Stripe can report `active` [before the money arrives](https://docs.stripe.com/billing/subscriptions/overview.md#delayed-payment-confirmation), then `past_due` if the debit fails, and both count as Premium. So launch accepts only cards, Apple Pay, Google Pay and Link (decided by the owner). Before adding a bank debit, change this rule to wait for `invoice.paid`.

Stripe's guide suggests its [Entitlements](https://docs.stripe.com/billing/entitlements) feature for deciding access. With one paid tier, the subscription status is enough. Reconsider if Llama adds a second tier.

Someone who cancels keeps Premium until the period they paid for ends, because Stripe keeps the status `active` until then.

### Preventing double payment

- If the person already has a subscription that counts as Premium, or one that is `unpaid` or `paused`, `POST /premium/checkout` sends them to their account.
- Before creating a session, expire that customer's open Checkout Sessions, so two tabs can't both be paid.
- Two clicks at once must not create two Stripe customers.
- A sync never replaces a current subscription with an older or ended one. If a customer ever has two live subscriptions, keep the stored one and log an error for the owner, unless only the other one gives Premium, or only the other one is still renewing. Someone must always be able to see and cancel what is charging them.

### Prices

Stripe holds the prices, found by the lookup keys `premium_monthly` and `premium_yearly`, so the same code works in the sandbox and live. `src/config.ts` holds the amounts to display. If the two disagree for the customer's currency, Llama refuses to start Checkout and logs an error, so nobody pays a price they weren't shown.

### Security

- The check in `src/index.tsx` that rejects forms from other sites must skip `POST /stripe/webhook` and nothing else. That address relies on Stripe's signature, checked against the raw request body. Invalid signatures get a 400.
- The content security policy allows Stripe only on the two pages that use its form: scripts and frames from `https://js.stripe.com`, `https://*.js.stripe.com` and `https://hooks.stripe.com`, and connections to `https://api.stripe.com`, plus the addresses Stripe lists for Link. Those pages also let Google Pay and Link open their own windows (`Cross-Origin-Opener-Policy: same-origin-allow-popups`). Every other page stays as strict as today, apart from `https://checkout.stripe.com` in `formAction`, for paying without JavaScript.
- `STRIPE_PUBLISHABLE_KEY` is sent to browsers and isn't secret. It must be the same kind, sandbox or live, as the secret key, or sales stay off.
- Every change on the Account page uses the customer and subscription stored for the signed-in person, never an ID from the form.
- `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are Cloudflare secrets, and go in `.dev.vars` locally. The owner enters them.
- Refuse live Stripe keys when `SHOW_CODES` is on. That mode lets anyone sign in as anyone, including into their billing.

### When something fails

- **Stripe can't be reached at checkout:** return to `/premium` with "We couldn't open the payment page. Try again in a minute." It doesn't promise they haven't been charged, because an earlier payment may have gone through.
- **A change to a membership fails:** say so, show what they still have, and change nothing.
- **The welcome page can't sync:** say the payment went through and Premium will appear shortly. The webhook finishes the job.
- **The webhook can't sync:** return an error so Stripe retries, which it does for up to three days.
- **A webhook is for an unknown customer:** log it and return success.
- **An old bill can't be voided:** log it, carry on, and try again at the next sync of that customer. If a bill is paid after its subscription ended, log an error naming the customer and the bill, so the owner can refund it.
- **Someone comes back from paying while signed in as somebody else:** say that the payment belongs to another account, with a way to sign out, and nothing about whose it is.
- **Stripe takes over 20 seconds to answer a try:** treat the answer as lost, not as a refusal.
- **Resend won't send any more for now:** sign-in says "We can't send codes right now. Try again later."

### Turning it on

If the Stripe secrets aren't set, Llama keeps today's "coming soon" pages. Adding the secrets starts sales, so local development still needs no setup.

### Closing new sales

An escape hatch for when something goes wrong after opening (approved by the owner). `PREMIUM_SALES` in `wrangler.jsonc` is `"open"` or `"closed"`. Unset or empty means open. Any other value closes sales and logs a warning, so a typo made in a hurry fails safe.

- **While closed, nobody new can start paying.** `/premium` says "Premium isn't open to new members right now." and still lists what's in it, with no prices to buy at and no button. Starting a checkout, or pressing a button on a page opened earlier, leads to that same page.
- **Members notice nothing.** Premium features, `/account` and everything on it, the welcome page and Stripe's updates all carry on. These need only the two Stripe secrets.
- **Setup problems close new sales only:** `SITE_URL` missing, a wrong publishable key, or a live key without the legal text. The reason is logged. None of them may lock out a member or drop Stripe's updates.
- **A live key with `SHOW_CODES` or on a computer still turns everything off,** members included, because anyone could sign in as them.
- **It isn't instant for a payment page that's already open.** Stripe lets that one be paid until it expires, within a day. Whoever pays gets Premium as normal. To stop those too, expire them in Stripe.
- Removing the secrets is not the way to stop sales once there are members. They'd lose their Account page and any way to cancel, while Stripe kept charging them.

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

- **They look like Llama:** the name and colours at the top, a heading, short paragraphs and one button. Each also has a plain text version, for mail apps that don't show the other. No pictures from the internet, no tracking.
- **Wording** (examples for a yearly plan in Australia):

| Email | Subject | Body | Button |
|---|---|---|---|
| Started, on trial | Your free trial of Llama Premium has started | "You're on Premium". Your trial is free until 5 January. We'll then charge you A$59 a year until you cancel. If you cancel before 5 January, you won't be charged. You can now open your trips in Google Maps and make 10 AI plans a day. | Go to your account |
| Started, paid today | Your Llama Premium plan has started | "You're on Premium". You've paid A$59 for the year. Your next payment is A$59 on 29 December 2027, then the same each year. You can cancel at any time in your account. You can now open your trips in Google Maps and make 10 AI plans a day. | Go to your account |
| Trial ending | Your free trial ends tomorrow | Same words as the subject. On 5 January, we'll charge you A$59 for a year of Llama Premium. To keep Premium, you don't need to do anything. If you don't want Premium, cancel before the trial ends and you won't be charged. | Keep or cancel Premium |
| Yearly renewal | Your Llama Premium plan renews on 5 January | "Your plan renews on 5 January". We'll charge you A$59 for another year of Llama Premium. To keep Premium, you don't need to do anything. If you don't want another year, cancel before 5 January and you won't be charged. | Go to your account |

- **Members get these while new sales are closed.** A setup problem that stops emails, such as a missing site address, is logged and never stops a webhook, a page or Premium.
- **Why the first email is needed:** [Visa](https://usa.visa.com/dam/VCOM/global/support-legal/documents/visa-new-subscription-rules-flier.pdf) requires the subscription terms to be sent at sign-up, and notice at least 7 days before a trial turns into a charge. With a 7-day trial, only a sign-up email can do that. [Stripe says](https://support.stripe.com/questions/2020-visa-trial-subscription-requirement-changes-faq) the trial's end can be covered in that first email. Visa's documents date from 2019 and 2020, so confirm this with Stripe before launch.
- **Mastercard:** its separate trial reminder rule [doesn't cover trials of 7 days or less](https://support.stripe.com/questions/guidance-for-mastercard-recurring-billing-compliance-updates). It does expect a reminder before yearly renewals, which is what the third email is for.
- **Why Stripe's versions aren't enough:** its trial reminder can only go out 7 days before, and its renewal reminder might also be sent during a trial. The renewal one stays off.
- A Cloudflare scheduled job runs every 10 minutes and sends the two timed emails, in small batches so that it stays under the free plan's limit of 50 requests a run. Before each one, it syncs the subscription, and sends nothing if the person has cancelled.
- The next charge comes from Stripe's own preview of the bill, so credit, money owed and a waiting switch are always right.
- A site with `SHOW_CODES` on never sends these, because anyone there can sign in as anyone.
- Each email is sent once per trial or renewal, even if the job or a webhook runs twice. The `billing` table records what was sent. If sending fails, the job tries again while the email is still useful.
- Dates use the local time of the customer's launch country.
- Without a Resend key, local development prints the email to the console.

## Launch countries: Australia, New Zealand and Singapore

Decided by the owner. `src/config.ts` holds the list of countries, so adding one later is a small change once its tax and prices are settled.

- Set the country from Cloudflare's visitor country, and let people change it. Choosing another applies straight away and keeps the chosen plan (a button is there only without JavaScript). Llama's customers travel, so location alone would get it wrong. If it is unknown, use Australia.
- For a visitor anywhere else, say "Premium is available in Australia, New Zealand and Singapore for now", with a way to choose one of them if they live there.
- Checkout asks only for a card. The country is asked once, as "Paying from" on the Premium page: it sets the price, and Llama gives it to Stripe. Stripe's form used to ask again, starting from where the person was, and a different answer there couldn't change the price. Adding a card on the Account page still asks for a country, starting from theirs, and so does Stripe's own page. A name and street address aren't needed in these countries, and leaving them out makes a small purchase quicker. If a wallet, Link or Stripe's own page gives a country outside the three, honour the sale and log it for the owner. Selling somewhere that taxes by address, such as the US, would need more.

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

**Put aside for later (decided by the owner, 29 December 2026).** Until then, one cap of 200 AI plans a day covers everyone, so do this before free use gets busy.

Today one cap of 200 AI plans a day covers the whole site, so free use could block paying customers.

- Record whether each plan was made on Premium, and give free and Premium separate daily site caps: 200 free and 500 Premium (my call). The owner should compare these with the spending limit in the Claude Console.
- Plans made on Premium don't count towards the 5 free plans a month, so someone whose Premium ends isn't locked out.
- The limit of 10 a day per person stays.

## Stripe setup

[The setup guide](../../setup-guide.md) has step-by-step instructions, for the sandbox and then live:

- **Product:** one "Llama Premium" product, with a software-as-a-service tax code for personal use (`txcd_10103000`), which Managed Payments accepts. Two prices, monthly and yearly, each with A$, NZ$ and S$ amounts and A$ as the default currency, tax-inclusive, with the lookup keys above.
- **Webhook:** `checkout.session.completed`; `customer.subscription.created`, `.updated` and `.deleted`; `invoice.paid` and `invoice.payment_failed`, which Stripe's guide lists as the minimum along with `checkout.session.completed`; and the `subscription_schedule` events, which report plan switches waiting to happen. All of them run the same sync.
- **API version:** fix one version in the code and on the webhook. Since `2025-03-31.basil`, `current_period_end` is on the [subscription item](https://docs.stripe.com/changelog/basil/2025-03-31/deprecate-subscription-current-period-start-and-end), not the subscription.
- **Billing mode:** `flexible`, set explicitly on each Checkout Session, so a change in Stripe's default can't change how people are charged.
- **Customer portal:** not used. Stripe's own emails link to `/account` instead.
- **Payment form:** colours, corners and spacing set to match Llama. For the live site, register its address with Stripe so Apple Pay, Google Pay and Link can appear in the form.
- **Failed payments:** use Smart Retries, with up to 8 tries in 2 weeks (Stripe's default for new accounts), then cancel.
- **Emails from Stripe:** receipts, failed payments and [payments that need the customer's approval](https://docs.stripe.com/billing/revenue-recovery/customer-emails) on. Trial reminders on for the demo only. Upcoming renewals off (see "Emails").
- **Name on card statements:** 10 characters or fewer, such as LLAMA, so Stripe can add its "trial over" wording to the first charge.
- **Branding:** Llama's logo and colours, for the backup payment page, bills and Stripe's emails.
- **Payment methods:** turn on only cards, Apple Pay, Google Pay and Link. Leave bank debits off (see "Who has Premium").
- **Country:** saved to the Stripe customer at Checkout, for tax threshold monitoring, along with a name or address if a wallet supplies one. Llama doesn't store them.
- **Link:** on in the payment method settings, for the sandbox and live (decided by the owner). Stripe can't transfer cards saved with Link to another provider. If Llama ever moves, Link subscribers can stay on Stripe while new customers join the new provider, or be asked to enter a card again.
- **Adaptive Pricing:** off for launch (decided by the owner). It converts prices at the current exchange rate and adds 2–4% for the customer. Llama's set prices already take priority over it in A$, NZ$ and S$, so it would only affect other currencies, which Llama doesn't show or sell in at launch.

## Test and live stay separate

Sandbox customers don't exist in live mode, so test records must never reach the live database. They would break billing for those people and could leave them with free Premium.

- **Sandbox testing** happens on a computer with `npm run dev`, which has its own database. The Stripe CLI forwards webhooks to it.
- **Showing the emails in a demo:** a Stripe sandbox only emails confirmed members of the Stripe team, and Resend without a verified domain only emails the address that signed up for it. Use one address for the Stripe team, the Resend account and the Llama test customer, and add a Resend key to `.dev.vars`. **Check Stripe's email early:** its [email page](https://docs.stripe.com/billing/revenue-recovery/customer-emails) says trial reminders can be sent from a sandbox this way, but its [trial page](https://docs.stripe.com/billing/subscriptions/trials/manage-trial-compliance) says they can't. If it doesn't arrive, describe it in the demo instead.
- **Moving time forward:** Stripe's test clocks don't move Llama's own clock. Local development needs a way to put a test customer on a test clock, and to run the email job as if it were a chosen time. Neither may exist on the live site.
- **Test clocks and Checkout:** a customer can only be put on a test clock when they are created, and Stripe's guide says test clocks don't run the Checkout page. **Check early** whether a test-clock customer can pay through Checkout. If not, create their subscription directly in Stripe for the tests that move time forward.
- **The live site** only ever gets live keys and starts with an empty `billing` table.
- **The online demo** (`wrangler.demo.jsonc`, 30 December 2026) is a Worker of its own with its own database, connected to the sandbox. Codes are shown on screen, live keys are refused, and Apple Pay and Google Pay are on, which the owner chose because one or two people will see it. A private rehearsal with real sign-in emails would be another copy, not this one with a setting changed: people who signed in while codes were on screen stay signed in. It isn't built.

## Releasing

`npm run deploy` updates the database, then publishes the code. The very first release is the exception, because publishing creates the database: that one is `npm run deploy:first`.

## Testing

Automated tests cover the Premium rule for each status, sync (repeated, out of order, second subscription), webhook signatures, one trial per account, each email (sent once, right time, not after cancelling), the price mismatch check in each currency, the currency set on each Checkout Session, the launch country rules and double-checkout protection.

By hand in the sandbox, in two groups:

- **On the site, in real time:** buy each plan in the pop-up from each country, resubscribe without a trial, close Checkout without paying, try to subscribe twice (including during a trial), and buy once with Link. Also buy from Australia as a customer Stripe places in Singapore, using an email like `test+location_SG@example.com`, and check that the form still shows A$. Pay once with a card that needs bank approval, once on a phone-sized screen, once by keyboard alone, and once with JavaScript off. Switch, cancel, undo, and add, use and remove cards from the Account page, comparing each amount with Stripe.
- **With test clocks, to move time forward:** let a trial convert, renew, fail a payment and recover, fail until cancelled, cancel while a payment is failing, cancel normally, switch both ways (monthly to yearly part way through a month must start a full year that day), switch during a trial without ending it, and have a renewal that needs the customer's approval. Stripe doesn't send approval emails from a sandbox, so approve that one on the invoice's Stripe page.

## Before charging real customers (owner)

- **Recommended:** finish optimised routes and offline trips, or label them "coming soon" on the sales pages. The same goes for "Invite friends" and the day map in the Free list. Charging for features that don't exist yet risks refunds, disputes and misleading-advertising complaints. This doesn't hold up building or sandbox testing.
- A verified Stripe account with two-step authentication, and a bank account for payouts.
- In Stripe: tax threshold monitoring on, which needs the head office address, and automatic card updates on.
- **Decide what a refund or dispute does to Premium.** Until then, someone who is refunded or disputes a charge keeps Premium unless the owner also cancels their subscription. Ending it automatically means also listening for `charge.refunded` and `charge.dispute.created`.
- An accountant's advice on GST in all three countries.
- The text for terms, a privacy policy and a refund policy. Llama has none of these today. The build adds the pages and footer links, and Checkout must not go live with them empty, or with the placeholder text they start with.
- **Updates that never arrive.** If every webhook about a change is lost, Llama's copy goes out of date, and Premium could stay on after it should have ended. Decided by the owner: build a regular check with Stripe before launch, not now.
- Paid plans for Resend and Cloudflare. Resend's free plan sends 100 emails a day, sign-in codes included, and Cloudflare's stops a page that needs over 10 milliseconds of processing.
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
