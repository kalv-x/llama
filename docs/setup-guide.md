# Setting up Llama, step by step

You don't need to do all of this now. Find where you are in the table, and stop at the end of any part.

| Part | What it's for | Do you need it now? | What you'll have at the end |
|---|---|---|---|
| [1. Try Llama on your computer](#1-try-llama-on-your-computer) | Looking around | **Probably done** | Llama running at localhost:8787 |
| [2. Connect your Stripe sandbox](#2-connect-your-stripe-sandbox) | Buying Premium with pretend money | **Mostly done.** Step 7 is probably left | Test purchases that work from start to finish |
| [3. Send real emails](#3-send-real-emails) | Getting Llama's emails in your inbox | **Next, if you'd like to see them.** The first half is enough | Emails that arrive |
| [4. Put Llama online](#4-put-llama-online) | Showing other people | When you want to share it | A web address anyone can open |
| [5. Take real payments](#5-take-real-payments) | Real customers | Not yet. It starts with decisions only you can make | Premium on sale |
| [6. Day to day](#6-day-to-day) | Refunds, cancelling, checking for problems | Once you have customers | |
| [7. In a hurry: stop new sales](#7-in-a-hurry-stop-new-sales) | Something has gone wrong | Read it once before part 5 | |
| [8. What Llama doesn't do yet](#8-what-llama-doesnt-do-yet) | Knowing the gaps | Before part 5 | |

## Before you type any command

**Commands go in Terminal.** To open it, press Command and Space, type `Terminal`, then press Return. Paste one command at a time and press Return after each.

**Terminal has to be in Llama's folder.** Each part starts with this command, which takes you there. Every new Terminal window needs it too:

```
cd ~/Career/*/llama
```

Keep the quote marks, because the folder's name has spaces. If it worked, nothing is printed and the line you type on now says `llama`. If you see `no such file or directory`, part of the command is missing, so copy the whole line again.

**A key is a long password that lets Llama use another service.** Only ever paste one in two places: the file `.dev.vars`, or Terminal when `npx wrangler secret put` asks for it. Never put one in a chat, an email or any other file.

**You can ignore** Terminal's yellow warnings about `cf`, a newer Cloudflare tool.

---

## 1. Try Llama on your computer

**Probably done.** To check, do steps 1 and 4. If the page opens, go to part 2.

1. Go to Llama's folder:

   ```
   cd ~/Career/*/llama
   ```

2. Check that Node.js is installed. It's the program that runs Llama.

   ```
   node --version
   ```

   You should see `v22.19` or a higher number. If not, install the version marked LTS from [nodejs.org](https://nodejs.org), open a new Terminal window and start again from step 1.

3. Download the pieces Llama is built from. You only do this once.

   ```
   npm install
   ```

   After a while you should see `added … packages`, or `up to date`.

4. Start Llama:

   ```
   npm run dev
   ```

   If it says `About to apply … migration(s)` and asks to continue, type `y` and press Return. That updates the database on your computer, and nothing online.

   After a few seconds you should see `Ready on http://localhost:8787`. If the address ends in another number, Llama is already running in another window. Close one of them.

5. Open [localhost:8787](http://localhost:8787) in your browser. This address only works on your computer, while that Terminal window stays open.

6. Click **Sign in**, then **Continue**, then **Sign in**. The email and code are filled in for you. Use a different email to be a different person.

To stop Llama, click its Terminal window and press Control and C.

**AI plans are filler text for now.** For real ones:

1. In the [Claude Console](https://platform.claude.com), set a monthly limit on the [spend limits page](https://platform.claude.com/settings/spend-limits). Each plan costs a little.
2. On the [API keys page](https://platform.claude.com/keys/api-keys), click **Create key** and give it a name. Note when it expires, because plans stop working that day. Copy the key, which is only shown once.
3. Add it to `.dev.vars` after `ANTHROPIC_API_KEY=`, as in step 3 of the next part. Then stop Llama and start it again.

---

## 2. Connect your Stripe sandbox

A **sandbox** is a practice copy of Stripe. Cards are pretend and no money moves.

**Mostly done.** To check, start Llama and open [localhost:8787/premium](http://localhost:8787/premium). If you see a price and a button to start a trial or subscribe, or that you're on Premium, go to step 6.

1. **Open your sandbox.** Go to the [Stripe Dashboard](https://dashboard.stripe.com), click your account's name, usually at the top left, then **Switch to sandbox**, and choose yours. A banner across the top says you're in a sandbox. If you don't see it, stop: you're in your real account.

2. **Go to Llama's folder,** in a new Terminal window:

   ```
   cd ~/Career/*/llama
   ```

3. **Open the file that holds your keys:**

   ```
   cp -n .dev.vars.example .dev.vars
   open -e .dev.vars
   ```

   The first line makes the file if you don't have one, and never replaces yours. The second opens it in TextEdit.

4. **Paste in two keys.** They're on Stripe's [API keys page](https://dashboard.stripe.com/apikeys). Paste each one straight after its `=`, with no spaces or quote marks, then save.

   | Key in Stripe | Starts with | Goes after |
   |---|---|---|
   | Publishable key | `pk_test_` | `STRIPE_PUBLISHABLE_KEY=` |
   | Secret key | `sk_test_` | `STRIPE_SECRET_KEY=` |

   If one has `live` in it, you're not in the sandbox. Go back to step 1.

5. **Create the product and prices:**

   ```
   node --env-file=.dev.vars scripts/stripe-setup.ts
   ```

   You should see `Stripe is set up. It now has:`, then one product and two prices. It's safe to run again. If it says a key is missing or isn't a sandbox key, check step 4 and that you saved the file.

6. **Pass on Stripe's updates.** Stripe tells Llama when something changes, such as a payment or a cancellation. Each message is called a **webhook**. Stripe can't reach your computer by itself, so its command line tool passes them on.

   1. Check that you have the tool:

      ```
      stripe --version
      ```

      If it says `command not found`, install it from [Stripe's page](https://docs.stripe.com/cli/install), then open a new Terminal window and go to Llama's folder again.

   2. Connect it to your account:

      ```
      stripe login
      ```

      Your browser opens. Check that the code there matches the one in Terminal, choose your sandbox and allow access. If Stripe says this kind of access is off, turn it on in **Settings > Team and security > MCP and CLI access**.

   3. Start passing on updates:

      ```
      npm run stripe:listen
      ```

      You should see `Ready!` and a **signing secret** that starts with `whsec_`. Llama uses it to check that a message really came from Stripe. If this is your first time, paste it into `.dev.vars` after `STRIPE_WEBHOOK_SECRET=` and save. It stays the same next time.

   4. Leave that window open. In another one, go to Llama's folder and start Llama with `npm run dev`. If it was already running, stop it and start it again, so that it reads your keys.

   **From now on, testing takes two windows:** one with `npm run dev` and one with `npm run stripe:listen`. Without the second, buying still works, but Llama won't hear about later changes, such as a renewal.

   **Try it:** open [localhost:8787/premium](http://localhost:8787/premium) and start a trial with card `4242 4242 4242 4242`, any future date and any security code. You should land on **You're on Premium**, and see lines with `[200]` in the second window. If they say `[400]`, the signing secret in `.dev.vars` isn't the one that window shows.

   The dark bar at the top of Llama has two shortcuts: **Switch to a new customer** and **End this subscription**. Two more cards to try: `4000 0025 0000 3155` asks for the bank's approval, and `4000 0000 0000 9995` is declined.

7. **Choose Stripe's settings.** Do these in the sandbox now. Your real account has its own copy, and part 5 brings you back here. Save on each page that has a save button.

   | Open | Set it to | Why |
   |---|---|---|
   | [Payment methods](https://dashboard.stripe.com/settings/payment_methods) | On: cards, Apple Pay, Google Pay and Link. Off: everything else. Google Pay is usually off to begin with | Llama is only built for these |
   | [Adaptive Pricing](https://dashboard.stripe.com/settings/adaptive-pricing) | Off | Stripe could otherwise convert the price and add 2 to 4%. Llama turns this off for its own payments too, so it's only a backstop |
   | [Retries](https://dashboard.stripe.com/revenue_recovery/retries), under **Billing > Revenue recovery** | Smart Retries, up to 8 tries in 2 weeks. If they all fail: **Cancel the subscription** | People keep Premium while Stripe tries again, and lose it if nobody pays |
   | [Emails about failed payments](https://dashboard.stripe.com/revenue_recovery/emails) | On: **Send emails when card payments fail** | They can fix it before Premium ends |
   | [Subscriptions and emails](https://dashboard.stripe.com/settings/billing/automatic) | On: **Send a Stripe-hosted link for customers to confirm their payments when required** | Some banks ask the customer to approve a renewal |
   | The same page | **Send a reminder email 7 days before a free trial ends**: on in the sandbox if you'd like to compare it with Llama's, off in your real account | Your trial is 7 days, so it would say the trial is ending on the day it starts |
   | The same page | Off: **Send emails about upcoming renewals** | Llama sends its own |
   | [Customer emails](https://dashboard.stripe.com/settings/emails), under **Settings > Business** | On: **Successful payments** | Receipts. A sandbox never sends them by itself |
   | [Business details](https://dashboard.stripe.com/settings/business-details) | Shortened descriptor: `LLAMA` | It's the name on card statements. With 10 letters or fewer, Stripe has room to add that a trial is over |
   | [Branding](https://dashboard.stripe.com/settings/branding) | Colours `#f9be1a` and `#1b2559`. A logo has to be a square PNG or JPG | Stripe's emails, bills and backup payment page look like Llama |

   Stripe also has a customer portal. Leave it alone, because Llama has its own Account page.

   Stripe's own trial reminder may not arrive from a sandbox. Its [emails page](https://docs.stripe.com/billing/revenue-recovery/customer-emails) says it will if you use the address of someone on your Stripe team, and its [trials page](https://docs.stripe.com/billing/subscriptions/trials/manage-trial-compliance) says it won't.

---

## 3. Send real emails

**Probably not done.** To check, open [resend.com/api-keys](https://resend.com/api-keys). If there's no key for Llama, start here.

**To read the emails without sending any,** start Llama and open [localhost:8787/dev/emails](http://localhost:8787/dev/emails), or click **See the emails** in the dark bar. It uses your own plan and price if you're on Premium. It isn't on the live site.

### Get them in your own inbox

Resend is the service that sends Llama's emails. Until you add a web address you own, it only sends to the address you signed up with. That's enough for trying them.

1. Create an account at [resend.com](https://resend.com), with an email address you can read.

2. On the [API keys page](https://resend.com/api-keys), click **Create API Key**. Name it `Llama on my computer`, choose **Sending access** and create it. Copy the key, which is only shown once.

3. Go to Llama's folder and open your keys:

   ```
   cd ~/Career/*/llama
   open -e .dev.vars
   ```

4. Paste the key straight after `RESEND_API_KEY=` and save.

5. In the window running Llama, press Control and C, then start it again with `npm run dev`.

6. In Llama, sign out. Then sign in with the address you used for Resend. A code should arrive by email. If Llama says it couldn't send the email, check that it's exactly the same address. If nothing arrives, look in your spam folder.

7. Start a trial on [the Premium page](http://localhost:8787/premium). You should get **Your free trial of Llama Premium has started**.

**While the key is there, no other address can sign in,** because codes go by email. **Switch to a new customer** still works. Those customers have made-up addresses ending in `@example.com`, so their emails about Premium are printed in Llama's Terminal window. To go back to signing in without email, delete the key from `.dev.vars` and restart Llama.

### Send them to anyone

You only need this for a real site. You need a **domain**, which is a web address you own, such as `example.com`. Any domain seller will do, and Cloudflare is one.

1. On Resend's [Domains page](https://resend.com/domains), click **Add Domain** and enter yours.

2. Open the **Records** tab. It lists a few settings, called DNS records, that prove the domain is yours.

3. Add each one where your domain is managed, copying it exactly. In Cloudflare, that's your domain's **DNS Records** page, then **Add record** and **Save**. If a record's type is CNAME, turn off the orange cloud beside it.

4. Wait until Resend says the domain is verified. It usually takes 15 minutes, but can take 3 days. If it hasn't happened by then, click **Restart verification**.

5. Open Llama's settings:

   ```
   cd ~/Career/*/llama
   open -e wrangler.jsonc
   ```

6. In the `EMAIL_FROM` line, change only the address between `<` and `>`, to something like `hello@example.com` on your domain. Save. Replies go to that address, so make sure it's one you can read.

This starts to count when you next publish, in part 4.

---

## 4. Put Llama online

**Probably not done.** To check, run these two lines. If the second prints a line with `database_id`, Llama has been online before, and to publish a change you only need [Publish a change](#publish-a-change).

```
cd ~/Career/*/llama
grep database_id wrangler.jsonc
```

Llama runs on Cloudflare, which hosts the site and its database. The free plan is enough to start.

### Choose which kind

| | Test site | Real site |
|---|---|---|
| For | Showing people around | Real customers |
| Signing in | The code is shown on screen, so **anyone can sign in as anyone** | The code is sent by email |
| You need | Nothing else | Your own domain in Resend (part 3) |
| Premium | Says it's coming soon | On sale after part 5 |

**Never put Stripe keys on a test site,** not even sandbox ones. Pretend customers would end up in the same database as real ones. Test payments on your computer.

### Publish it for the first time

1. Go to Llama's folder and open its settings:

   ```
   cd ~/Career/*/llama
   open -e wrangler.jsonc
   ```

2. Find `SHOW_CODES`. For a test site, change `"false"` to `"true"`. For a real site, leave it. Save. Always change only what's between the quote marks.

3. Connect Cloudflare:

   ```
   npx wrangler login
   ```

   Your browser opens. Sign in or create an account, then allow access. Terminal should say `Successfully logged in`.

4. Publish:

   ```
   npm run deploy:first
   ```

   - If it asks for a `workers.dev` subdomain, choose a short name. It becomes part of your web address.
   - If it asks to continue with `migration(s)`, type `y` and press Return. That sets up the database.

   It prints your address, which ends in `workers.dev`, and finishes with a list of ticks. It also adds a `database_id` line to `wrangler.jsonc`, which has to stay. If it stops with an error, copy the last few lines and get help before you try again.

   **Use this command once only.** After this, it's always `npm run deploy`.

5. In `wrangler.jsonc`, put your address between the quote marks of `SITE_URL`, starting with `https://`. The links in emails need it. Save, close the file, then run:

   ```
   npm run deploy
   ```

6. Turn on AI plans. Make a second key for the live site, as in part 1. Then run this, paste the key when it says `Enter a secret value`, and press Return:

   ```
   npx wrangler secret put ANTHROPIC_API_KEY
   ```

   You should see `Success! Uploaded secret`. A **secret** is a key that Cloudflare keeps for Llama and never shows again.

7. **Real site only:** turn on email. Make a second Resend key, with **Sending access**, and paste it when asked:

   ```
   npx wrangler secret put RESEND_API_KEY
   ```

8. Open your address, sign in and plan a trip. If the page doesn't load, wait a few minutes, because a new address can take that long. If something fails, look at [the logs](#see-what-went-wrong).

9. After half an hour, [check the email job](#check-the-email-job).

### Publish a change

```
cd ~/Career/*/llama
npm run deploy
```

It updates the database first, then the site. If it asks about `migration(s)`, answer `y`: with `n`, the new site is published without the database it needs.

### Use your own address (optional)

This changes the address from `workers.dev` to your own. Do it before part 5, because Stripe has to know the address. Your domain has to be on Cloudflare, which means bought there or moved there.

1. In `wrangler.jsonc`, add this line under the one that starts with `"main"`, with your own address in it:

   ```
   "routes": [{ "pattern": "llama.example.com", "custom_domain": true }],
   ```

2. Change `SITE_URL` to match, such as `https://llama.example.com`, then save.
3. Run `npm run deploy`. The `workers.dev` address stops working, and the new one starts within a few minutes.

### Turn a test site into a real one

People could sign in as each other there, so nothing on it can be trusted. You have to empty it.

1. Do the second half of part 3, so that email works.
2. In `wrangler.jsonc`, change `SHOW_CODES` back to `"false"`, save, and run `npm run deploy`.
3. Do step 7 above, if you haven't.
4. **This deletes every account and trip on the live site, and can't be undone. Never run it once you have real customers.** If it asks to proceed, type `y`.

   ```
   npx wrangler d1 execute DB --remote --command "DELETE FROM sessions; DELETE FROM trips; DELETE FROM billing; DELETE FROM plan_requests; DELETE FROM login_codes; DELETE FROM login_sends; DELETE FROM users;"
   ```

---

## 5. Take real payments

**Not done.** Llama refuses to sell with real Stripe keys until the terms, privacy and refund pages are final. You need a real site first (part 4), not a test site.

### Decide and prepare

- [ ] **Placeholder features.** Optimised routes and offline trips are sold as part of Premium but don't exist yet. Build them, or label them "coming soon" where Premium is sold. The same goes for the day map and inviting friends on the free plan. Otherwise you risk refunds, disputes and complaints about misleading advertising.
- [ ] **What a refund or dispute does to Premium.** Today, nothing: see [part 8](#8-what-llama-doesnt-do-yet).
- [ ] **Tax.** Ask an accountant about GST in Australia, New Zealand and Singapore. Prices already include any tax.
- [ ] **Card rules.** Ask Stripe whether Llama's sign-up email, and its reminder one day before a trial ends, meet the current Visa and Mastercard rules for a 7-day trial.
- [ ] **Your Stripe account.** [Verify your business](https://dashboard.stripe.com/account/onboarding), turn on two-step sign-in in your [personal settings](https://dashboard.stripe.com/settings/user), and add your bank account in [payout settings](https://dashboard.stripe.com/settings/money-management).
- [ ] **The three pages below.** Get legal advice on them.

### Finish the terms, privacy and refund pages

Each of these says "[To be decided]" on the site today.

**Terms**

- [ ] Who runs Llama: the business's name and address
- [ ] How old someone must be to have an account
- [ ] Who owns the plans, and what people add to them
- [ ] Whether a member's price can change, and how they'd be told
- [ ] What isn't allowed, and when you can close an account
- [ ] What Llama is responsible for if something goes wrong, and any limits
- [ ] Which country's law applies
- [ ] When changes to the terms start, and how people hear about them
- [ ] How to get in touch

**Privacy**

- [ ] Which business is responsible, and who to contact about privacy
- [ ] Which cookies Stripe sets, and how long they last
- [ ] How to ask for an account to be deleted, and how long backups and logs last
- [ ] Which countries the information is kept in
- [ ] People's rights: seeing and correcting information, complaints, and which laws apply
- [ ] When changes to the policy start, and how people hear about them

**Refunds**

- [ ] When you give a refund, and how long people have to ask
- [ ] How to ask, and how long an answer takes
- [ ] Whether someone keeps Premium after a refund
- [ ] What the law gives people as well as this page

**Check that these are still true**

- [ ] Premium ends if a payment never goes through. That depends on your **Retries** setting in part 2.
- [ ] The privacy page says Stripe collects information to stop fraud. Stripe can also use another company, hCaptcha, which the page doesn't mention.
- [ ] The privacy page covers what Cloudflare's logs hold: page addresses, and possibly people's internet addresses.
- [ ] The privacy page only mentions emails sent through Resend. Add Stripe's receipts and payment emails if they're on.
- [ ] The terms say optimised routes and offline trips aren't built yet.

**To put your words in:** open `src/legal.ts`, or ask Claude to do it with you. Replace every "[To be decided]" and leave no square brackets on the page. Then change that page's `placeholder: true` to `placeholder: false`, and run `npm run deploy`. The note at the top of the page should be gone.

### Connect your real Stripe account

Your real account has its own keys, settings and prices. Nothing carries over from the sandbox.

1. **Switch to your real account** in the [Stripe Dashboard](https://dashboard.stripe.com), from the same menu as in part 2. The sandbox banner should be gone.

2. **Go through the settings table** in [part 2, step 7](#2-connect-your-stripe-sandbox) again. Turn the trial reminder **off** this time.

3. **On the same [Subscriptions and emails](https://dashboard.stripe.com/settings/billing/automatic) page,** find where Stripe's emails send people to manage their subscription or card. Choose your own page instead of the one Stripe hosts, and enter your site's address followed by `/account`.

4. **Turn on tax monitoring.** On the [Tax settings page](https://dashboard.stripe.com/settings/tax), check your head office address. On the [thresholds page](https://dashboard.stripe.com/settings/tax/thresholds), leave notifications on. Stripe then warns you as sales in New Zealand or Singapore near the point where you must register. It doesn't watch your home country, and it doesn't always email, so check now and then. Don't turn on collecting tax unless your accountant says to.

5. **Tell Stripe your site's address.** Apple Pay, Google Pay and Link need this. On [Payment method domains](https://dashboard.stripe.com/settings/payment_method_domains), click **Add a new domain**, enter your address without `https://`, then click **Save and continue**.

6. **Tell Stripe where to send updates.** On your computer, `stripe:listen` passed them on. The live site gets them directly.

   1. On the [Webhooks page](https://dashboard.stripe.com/webhooks), click **Create an event destination** and select **Your account**.
   2. For the payload format, choose **Snapshot**. Stripe recommends **Thin**, but Llama can't read those.
   3. For the API version, choose `2026-12-16.endive`. If it isn't there, choose the closest one after it.
   4. Select these 14 events, then **Continue**:

      ```
      checkout.session.completed
      customer.subscription.created
      customer.subscription.updated
      customer.subscription.deleted
      customer.subscription.paused
      customer.subscription.resumed
      invoice.paid
      invoice.payment_failed
      subscription_schedule.created
      subscription_schedule.updated
      subscription_schedule.released
      subscription_schedule.canceled
      subscription_schedule.completed
      subscription_schedule.aborted
      ```

   5. Choose **Webhook endpoint**, then **Continue**. For the **Endpoint URL**, enter your site's address followed by `/stripe/webhook`, such as `https://llama.example.com/stripe/webhook`. Finish creating it.
   6. Click **Reveal secret** and keep that page open for the next step.

7. **Give the live site two of its three Stripe keys.** Paste each one when asked:

   ```
   cd ~/Career/*/llama
   npx wrangler secret put STRIPE_WEBHOOK_SECRET
   ```

   That's the one you just revealed, starting with `whsec_`.

   ```
   npx wrangler secret put STRIPE_PUBLISHABLE_KEY
   ```

   That's on the [API keys page](https://dashboard.stripe.com/apikeys), starting with `pk_live_`.

8. **Create the third key.** On the API keys page, click **Create secret key**. Say it's for building your own integration, and choose **Full access (except sensitive permissions)**, so that it can't send money out of your account. Copy it. Stripe never shows it again, so leave the page open until step 11 is done.

9. **Put it in `.dev.vars` for a few minutes,** so that you can create your real prices. Stop `npm run dev` first. Open the file with `open -e .dev.vars` and change the secret key's line to two lines like these, then save:

   ```
   # STRIPE_SECRET_KEY=(your sandbox key stays here)
   STRIPE_SECRET_KEY=(paste the real key here)
   ```

   The `#` tells Llama to skip that line.

10. **Create the real product and prices:**

    ```
    node --env-file=.dev.vars scripts/stripe-setup.ts --live
    ```

    You should see `Stripe is set up`. Check that **Llama Premium** is now on your real account's [Product catalogue page](https://dashboard.stripe.com/products).

11. **Give the live site the same key. This opens sales.**

    ```
    npx wrangler secret put STRIPE_SECRET_KEY
    ```

12. **Take the real key off your computer.** In `.dev.vars`, delete its line, remove the `#` and the space from the sandbox one, and save. Until you do, Premium is off on your computer.

13. **Open your site's Premium page.** You should see prices. If not:

    - "Premium is coming soon": one of the keys is missing, or `SHOW_CODES` is `"true"`. `npx wrangler secret list` shows the names of the keys that are there.
    - "Premium isn't open to new members right now": look in [the logs](#see-what-went-wrong) for a line that starts `New sales are closed`. It says why.

### Try it with your own card

You get your money back, but Stripe keeps its fee.

1. On the live site, sign in with your own email and start a **monthly** trial with your own card. You should land on **You're on Premium** and get an email.
2. On Stripe's [Webhooks page](https://dashboard.stripe.com/webhooks), open your destination, then **Event deliveries**. They should say **Delivered**.
3. A trial charges nothing, so end it. On the [Subscriptions page](https://dashboard.stripe.com/subscriptions), click the three dots beside yours, then **Cancel subscription**. Choose to end it immediately, with no refund.
4. On the live site, open the Premium page. It should say **Subscribe**, because you've had your trial. Buy the monthly plan. This is a real payment.
5. Check that the payment is on Stripe's [Payments page](https://dashboard.stripe.com/payments), and the receipt is on your Account page.
6. Cancel it in the same way, but this time choose to refund the last payment in full. Your Account page should say that Premium ended.
7. Try the pay buttons on an iPhone (Apple Pay) and in Chrome (Google Pay). You can close the form without paying.

[Check the email job](#check-the-email-job) again a day after your first real member joins.

---

## 6. Day to day

Members can switch plan, cancel, change card and see receipts by themselves on their Account page. For the rest, use the Stripe Dashboard. Check first that you're in your real account. Llama hears about changes within seconds.

### Find a customer

On the [Customers page](https://dashboard.stripe.com/customers), look for their email address and open their name. You'll see their subscription, payments and card.

**Don't delete a customer in Stripe.** That person couldn't buy Premium with the same Llama account again.

### Give a refund

1. On the [Payments page](https://dashboard.stripe.com/payments), find the payment.
2. Click the three dots beside it, then **Refund payment**.
3. Change the amount if you're only refunding part of it, choose a reason, then click **Refund**.

It takes about 5 to 10 business days to reach them. **They keep Premium, and will be charged next time,** unless you also cancel.

### Cancel for someone

1. On the [Subscriptions page](https://dashboard.stripe.com/subscriptions), find theirs.
2. Click the three dots, then **Cancel subscription**.
3. Choose when. At the end of the period, they keep what they've paid for. Immediately, they lose Premium now.
4. Choose whether to refund them, then click **Cancel subscription**.

If you chose the end of the period and they change their mind, they can press **Keep Premium** on their Account page.

### See what went wrong

A **log** is the site's diary of what it did and what failed.

- **The past few days:** in the [Cloudflare dashboard](https://dash.cloudflare.com), go to **Workers & Pages**, select **llama**, then **Observability**.
- **Right now:** run this, then do the thing that fails. Press Control and C to stop.

  ```
  cd ~/Career/*/llama
  npx wrangler tail
  ```

- **Updates from Stripe that didn't arrive:** on Stripe's [Webhooks page](https://dashboard.stripe.com/webhooks), open your destination, then **Event deliveries**. Stripe retries failed ones for up to 3 days. You can also open one and click **Resend**.

### Check the email job

Every 10 minutes, Llama looks for people whose trial or yearly plan is about to renew, and emails a few of them. Cloudflare's free plan stops a run that needs more than 10 milliseconds of processing. Nobody has measured whether Llama's always fits, so check.

1. In the [Cloudflare dashboard](https://dash.cloudflare.com), go to **Workers & Pages**, select **llama**, then **Settings**. Under **Trigger Events**, select **View events**. There should be a run every 10 minutes. The first can take half an hour to show.
2. Open the **Metrics** tab and find **Errors by outcome**. You don't want to see **Exceeded CPU limit**.

Until Premium is on sale, the job has nothing to do, so passing then doesn't prove much.

If you do see that error, some emails may not be sent. Moving to Cloudflare's Workers Paid plan fixes it. It costs from US$5 a month and allows 30 seconds. Look for the Workers plans page in the dashboard.

---

## 7. In a hurry: stop new sales

This stops new people buying. Members keep Premium, and everything on their Account page still works.

**The quickest way, from any computer:**

1. In the [Cloudflare dashboard](https://dash.cloudflare.com), go to **Workers & Pages**, select **llama**, then **Settings**.
2. Under **Variables and Secrets**, find `PREMIUM_SALES` and edit it. Change `open` to `closed`.
3. Click **Deploy**.
4. Open your Premium page. It should say **Premium isn't open to new members right now.** If you're a member, sign out first.

**Then do this, or the next `npm run deploy` opens sales again,** because it puts back what's in the file:

1. Open the file:

   ```
   cd ~/Career/*/llama
   open -e wrangler.jsonc
   ```

2. Change `PREMIUM_SALES` to `"closed"` and save.

If you're at your own computer, you can do only this second half, then run `npm run deploy`.

**To open again,** change it to `"open"` in the file, save, and run `npm run deploy`.

**Someone with the payment form already open can still pay,** for up to a day. They get Premium as normal, and you can refund them.

**Don't remove the Stripe keys instead.** Members would lose Premium and their Account page, while Stripe kept charging them.

---

## 8. What Llama doesn't do yet

**Placeholders.** These have a page or a drawing, but don't work: optimised routes, offline trips, the map of each day, and inviting friends.

**Refunds and disputes don't end Premium.** A **dispute** is when someone asks their bank to take a payment back. In both cases they keep Premium until you cancel it ([part 6](#cancel-for-someone)). For disputes, Stripe can cancel for you: look for **Manage disputed payments** on its [Subscriptions and emails](https://dashboard.stripe.com/settings/billing/automatic) page. For refunds, you'd need a change to Llama.

**AI plans share one limit.** Everyone together gets 200 a day, free and Premium. If free users reach it, paying members can't get a plan either. Separate limits are planned. Do that before the free plan gets busy.

**There's no way to delete an account on the site.** Someone who asks has to be deleted from the database by hand, so get help with the first one.

**Someone whose customer was deleted in Stripe can't buy again** with the same Llama account.

**Stripe's page for a bill has no link back to Llama.** After paying a failed bill there, people have to go back by themselves.

**Decisions still open**

- [ ] Say "coming soon" beside optimised routes and offline trips where Premium is sold?
- [ ] Should a refund or dispute end Premium?
- [ ] Everything marked "[To be decided]" in [part 5](#finish-the-terms-privacy-and-refund-pages)
