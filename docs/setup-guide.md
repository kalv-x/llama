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

**Commands go in Terminal.** To open it, press Command and Space, type `Terminal`, then press Return. Paste one command at a time, press Return, and wait for it to finish before the next one.

**Terminal has to be in Llama's folder.** Each part starts with this command, which takes you there. Every new Terminal window needs it too:

```
cd path/to/llama
```

Replace `path/to/llama` with where your copy is. The easiest way is to type `cd` and a space, drag the `llama` folder from Finder into Terminal, and press Return. If it worked, nothing is printed and the line you type on now says `llama`.

**A key is a long password that lets Llama use another service.** Only ever paste one in two places: the file `.dev.vars`, or Terminal when `npx wrangler secret put` asks for it. Never put one in a chat, an email or any other file.

**You can ignore** Terminal's yellow warnings about `cf`, a newer Cloudflare tool.

---

## 1. Try Llama on your computer

**Probably done.** To check, do steps 1 and 4. If the page opens, go to part 2.

1. Go to Llama's folder:

   ```
   cd path/to/llama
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
   cd path/to/llama
   ```

3. **Open the file that holds your keys:**

   ```
   open -e .dev.vars
   ```

   It opens in TextEdit. If Terminal says the file doesn't exist, make it with this command, then open it again:

   ```
   cp -n .dev.vars.example .dev.vars
   ```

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

   Two more cards to try: `4000 0025 0000 3155` asks for the bank's approval, and `4000 0000 0000 9995` is declined.

   **Use the shortcuts.** Now that Stripe is connected, a dark bar at the top of Llama lets you become different people, without waiting for a trial or a month to pass. It isn't on the live site.

   | Press | What happens |
   |---|---|
   | **New customer** | You're someone who has never had Premium |
   | **Past member** | You're someone whose free trial is over. Premium has no trial for them, so they pay today |
   | **Paying member (about 20 seconds)** | You're on the monthly plan, and your first payment has been taken |
   | **Skip to the next payment (about 15 seconds)** | Stripe jumps ahead to just after the next payment. Press it again for the one after. Only a paying member made with this bar has it. It takes about 30 seconds if they're about to move from yearly to monthly |
   | **End this subscription** | It ends straight away, so you can come back as the same person |

   **To see one payment after another,** press **Paying member**, then **Skip to the next payment** a few times. Each one adds a receipt to the Account page.

   **To see a failed payment,** press **Paying member**. On the Account page, click **Add a new card** and enter `4000 0000 0000 0341`, any future date and any security code. That card saves, but can't be charged. Then press **Skip to the next payment**. The Account page says what's owed. If you skip again before paying it, Premium ends, because Stripe has given up by then.

   After a skip, if a switch of plan is declined or undone, skip again before you try it again.

   Stripe deletes these paying members after 30 days. Then press **Paying member** for a new one.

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
   | [Customer emails](https://dashboard.stripe.com/settings/emails), under **Settings > Business** | On: **Successful payments** | Receipts. A sandbox never sends them by itself. In your real account, they also need the details in the next row |
   | [Business details](https://dashboard.stripe.com/settings/business), then **Edit** beside **Public details** | Your legal business name, support address, support email and privacy page address | Receipts have to show them. They can wait for your real account |
   | [Card statements](https://dashboard.stripe.com/settings/business-details) | Shortened descriptor: `LLAMA` | It's the name people see on their statement. With 10 letters or fewer, Stripe has room to add that a trial is over |
   | [Branding](https://dashboard.stripe.com/settings/branding) | Colours `#f9be1a` and `#1b2559`. A logo has to be a square PNG or JPG | Stripe's emails, bills and backup payment page look like Llama |

   Stripe also has a customer portal. Leave it alone, because Llama has its own Account page.

   Stripe's own trial reminder may not arrive from a sandbox. Its [emails page](https://docs.stripe.com/billing/revenue-recovery/customer-emails) says it will if you use the address of someone on your Stripe team, and its [trials page](https://docs.stripe.com/billing/subscriptions/trials/manage-trial-compliance) says it won't.

---

## 3. Send real emails

**Probably not done.** To check, open [resend.com/api-keys](https://resend.com/api-keys). If there's no key for Llama, start here.

**To read the emails without sending any,** start Llama and open [localhost:8787/dev/emails](http://localhost:8787/dev/emails). Once Stripe is connected, the dark bar has a link to it: **See the emails**. It uses your own plan and price if you're on Premium. It isn't on the live site.

### Get them in your own inbox

Resend is the service that sends Llama's emails. Until you add a web address you own, it only sends to the address you signed up with. That's enough for trying them.

1. Create an account at [resend.com](https://resend.com), with an email address you can read.

2. On the [API keys page](https://resend.com/api-keys), click **Create API Key**. Name it `Llama on my computer`, choose **Sending access** and create it. Copy the key, which is only shown once.

3. Go to Llama's folder:

   ```
   cd path/to/llama
   ```

   Then open your keys:

   ```
   open -e .dev.vars
   ```

4. Paste the key straight after `RESEND_API_KEY=` and save.

5. In the window running Llama, press Control and C, then start it again with `npm run dev`.

6. In Llama, sign out. Then sign in with the address you used for Resend. A code should arrive by email. If Llama fills in the code for you instead, either the key wasn't saved, or `SHOW_CODES` in `wrangler.jsonc` is `"true"`. That's the setting for a test site (part 4), and it stops emails on your computer too. If Llama says it couldn't send the email, check that it's exactly the same address. If nothing arrives, look in your spam folder.

7. Start a trial on [the Premium page](http://localhost:8787/premium). You should get **Your free trial of Llama Premium has started**.

**While the key is there, no other address can sign in,** because codes go by email. **New customer**, **Past member** and **Paying member** in the dark bar still work. Those people have made-up addresses ending in `@example.com`, so their emails about Premium are printed in Llama's Terminal window. To go back to signing in without email, delete the key from `.dev.vars` and restart Llama.

### Send them to anyone

You only need this for a real site. You need a **domain**, which is a web address you own, such as `example.com`. Any domain seller will do, and Cloudflare is one.

1. On Resend's [Domains page](https://resend.com/domains), click **Add Domain** and enter yours.

2. Open the **Records** tab. It lists a few settings, called DNS records, that prove the domain is yours.

3. Add each one where your domain is managed, copying it exactly. In Cloudflare, that's your domain's **DNS Records** page, then **Add record** and **Save**. If a record's type is CNAME, turn off the orange cloud beside it.

4. Wait until Resend says the domain is verified. It usually takes 15 minutes, but can take 3 days. If it hasn't happened by then, click **Restart verification**.

5. Go to Llama's folder:

   ```
   cd path/to/llama
   ```

   Then open Llama's settings:

   ```
   open -e wrangler.jsonc
   ```

6. In the `EMAIL_FROM` line, change only the address between `<` and `>`, to something like `hello@example.com` on your domain. Save. Replies go to that address, so make sure it's one you can read.

This starts to count when you next publish, in part 4.

---

## 4. Put Llama online

Llama runs on Cloudflare, which hosts the site and its database. The free plan is enough to start.

### Show someone a demo

This is a separate copy of Llama, at its own address and with its own database. It's connected to your Stripe sandbox, so people can try buying Premium with pretend money. The real site has its own address, database and keys, and nothing here changes them.

You need the sandbox's secret and publishable keys from part 2 in `.dev.vars`.

1. Go to Llama's folder:

   ```
   cd path/to/llama
   ```

2. Connect Cloudflare:

   ```
   npx wrangler login
   ```

   Your browser opens. Sign in or create an account, then allow access. Terminal should say `Successfully logged in`.

3. Publish the demo. **From here on, anyone with the address can open it.**

   ```
   npm run demo:first
   ```

   A new Cloudflare account is asked for a `workers.dev` subdomain, which becomes part of your address. Answer `y`, type a short name in small letters, then `y` again if the address looks right. When it says `About to apply … migration(s)`, answer `y` too, because that sets up the database.

   It prints the demo's address, such as `https://llama-demo.yourname.workers.dev`. It also adds a `database_id` line to `wrangler.demo.jsonc`, which has to stay, and may change that file's spacing.

   **Use this command once only.** If you answered `n` to the database question, run `npm run demo:deploy` and answer `y`. If it stopped with an error, copy the last few lines and get help.

4. Connect it to your sandbox. Type this with your own address at the end:

   ```
   npm run demo:connect https://llama-demo.yourname.workers.dev
   ```

   It copies your sandbox keys to Cloudflare without showing them, and tells Stripe where to send updates and which address may show Apple Pay and Google Pay. It should end with `Done`. If it says the demo isn't there, wait a few minutes and run it again. Running it twice does no harm.

5. **Try it before you share it.** Open the address, sign in with the email it suggests, and start a trial with the card `4242 4242 4242 4242`. Then open Stripe's [Webhooks page](https://dashboard.stripe.com/webhooks), make sure you're in your sandbox, choose **Llama demo**, and check that its deliveries say **Delivered**.

**What to tell people:** use a made-up email, and the test card. Every page of the demo says so. If the Premium page asks where they live, they should choose Australia, New Zealand or Singapore, because it isn't sold elsewhere.

- **Become a paying member** at the top of every page signs them in as someone new who has already paid for the monthly plan. It takes a few seconds. Everything else about buying Premium still works the usual way, with the test card.
- **Anyone can sign in as anyone,** because codes are shown on screen. No emails are sent.
- **Trip plans are samples.** Real ones need an Anthropic key, and on an open demo strangers would be spending your money.
- **Apple Pay and Google Pay are on.** They won't charge anyone here, but they fill in details from the visitor's own phone or browser, so a real name and address could be saved in your sandbox. The payment pop-up says so. In a browser that isn't Safari, Apple Pay shows a code to scan with an iPhone. If you ever share the demo widely, turn both off on your sandbox's [Payment methods page](https://dashboard.stripe.com/settings/payment_methods).
- **Take it down before you open the real site,** or move to Cloudflare's paid plan. Both sites would share the free plan's daily limits, so a busy demo could stop the real one.
- **It shares your sandbox,** so its pretend customers appear beside your own. Each copy of Llama ignores the other's, and mentions them in its log.

**To publish a change to the demo,** run this. The real site stays as it is.

```
npm run demo:deploy
```

**To take the demo down,** run these two, and answer `y` to each. They delete the demo and everything people saved on it.

```
npx wrangler delete --config wrangler.demo.jsonc
```

```
npx wrangler d1 delete llama-demo-db --config wrangler.demo.jsonc
```

Then, in your sandbox, delete **Llama demo** on Stripe's [Webhooks page](https://dashboard.stripe.com/webhooks) and turn off its address on the [Payment method domains page](https://dashboard.stripe.com/settings/payment_method_domains). Last, delete the `database_id` line in `wrangler.demo.jsonc`. To put it up again, start from step 3.

### Put up the site itself

The rest of this part is for Llama's own site, not the demo.

**Probably not done.** To check, go to Llama's folder:

```
cd path/to/llama
```

Then look for the live database:

```
grep database_id wrangler.jsonc
```

If that prints a line, Llama has been online before, and you only need [Publish a change](#publish-a-change). If it prints nothing, start here.

### Choose which kind

| | Test site | Real site |
|---|---|---|
| For | Trying Llama online without payments | Real customers |
| Signing in | The code is shown on screen, so **anyone can sign in as anyone** | The code is sent by email |
| You need | Nothing else | Your own domain in Resend (part 3) |
| Premium | Says it's coming soon | On sale after part 5 |

**Never put Stripe keys on a test site,** not even sandbox ones. Pretend customers would end up in the same database as real ones. Test payments on your computer, or on the [demo](#show-someone-a-demo), which has its own database.

### Publish it for the first time

1. In Llama's folder, open its settings:

   ```
   open -e wrangler.jsonc
   ```

2. Find `SHOW_CODES`. For a test site, change `"false"` to `"true"`. For a real site, leave it. Save. Always change only what's between the quote marks.

   While it's `"true"`, Llama on your own computer sends no emails either. Codes are shown on screen, and other emails are printed in its Terminal window.

3. Connect Cloudflare:

   ```
   npx wrangler login
   ```

   Your browser opens. Sign in or create an account, then allow access. Terminal should say `Successfully logged in`.

4. Publish:

   ```
   npm run deploy:first
   ```

   If this is a new Cloudflare account, it asks three questions about your web address:

   | It asks | Answer |
   |---|---|
   | `Would you like to register a workers.dev subdomain now?` | `y` |
   | `What would you like your workers.dev subdomain to be?` | A short name in small letters, such as your own. It can't be one that somebody else has |
   | `Creating a workers.dev subdomain for your account at …. Ok to proceed?` | `y`, if the address looks right |

   Then it says `About to apply … migration(s)` and asks to continue. Answer `y`, which sets up the database.

   It prints your address, which ends in `workers.dev`, and finishes with a list of ticks. It also adds a `database_id` line to `wrangler.jsonc`, which has to stay. If it stops with an error, copy the last few lines and get help before you try again.

   **Use this command once only.** After this, it's always `npm run deploy`.

5. Open `wrangler.jsonc` again, because it has just changed. Put your address between the quote marks of `SITE_URL`, starting with `https://`. The links in emails need it. Save, then publish that:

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

Go to Llama's folder:

```
cd path/to/llama
```

Then publish:

```
npm run deploy
```

It updates the database first, then the site. If it asks about `migration(s)`, answer `y`: with `n`, the new site is published without the database it needs.

**It worked** if you see `Deployed llama triggers`, your address, and `Current Version ID`.

**If it ends with an error instead,** the site that was online before is nearly always still running. Open it to check, then look at the last line you changed. In `wrangler.jsonc`, the usual cause is a missing quote mark, or a missing comma at the end of a line. Fix it and run the command again.

**It publishes everything in the folder,** including changes that aren't finished yet.

**If you've changed a setting in the Cloudflare dashboard,** such as closing sales, the next publish warns that your settings differ from the ones **set via the Cloudflare Dashboard**, and asks `Would you like to continue?` Your files replace what's in the dashboard. Look only at the lines that start with `-`. Those are the dashboard's settings that will be replaced:

- **None, or only ones you mean to replace:** answer `y`.
- **Anything else:** answer `n`. If it then offers to update your local file, answer `n` again, and get help.

Ignore the lines that start with `+`. A few are always there, such as `assets`, `database_name` and `migrations_dir`.

### Use your own address (optional)

This changes the address from `workers.dev` to your own. Do it before part 5, because Stripe has to know the address. Your domain has to be on Cloudflare, which means bought there or moved there.

1. In `wrangler.jsonc`, add this line under the one that starts with `"main"`, with your own address in it:

   ```
   "routes": [{ "pattern": "llama.example.com", "custom_domain": true }],
   ```

2. Change `SITE_URL` to match, such as `https://llama.example.com`, then save.
3. [Publish it](#publish-a-change). The `workers.dev` address stops working, and the new one starts within a few minutes.

If publishing fails because of the address, your domain probably isn't on Cloudflare yet. To go back, delete the line you added, put `SITE_URL` back as it was, and publish again.

### Turn a test site into a real one

People could sign in as each other there, so nothing saved on it can be trusted. You have to empty it.

1. Do the second half of part 3, so that email works.
2. In `wrangler.jsonc`, change `SHOW_CODES` back to `"false"`, save, and [publish it](#publish-a-change). That stops anyone new signing in as someone else. Step 4 signs out those who already have.
3. Turn on email for the live site, as in step 7 of [Publish it for the first time](#publish-it-for-the-first-time), if you haven't.
4. Empty the site. **This deletes every account and trip on the live site.** In Llama's folder, run:

   ```
   npm run empty:test-site
   ```

   It first checks whether anyone on the live site has a customer record in Stripe. If so, or if it can't tell, it stops without deleting anything. Otherwise it says how many accounts and trips there are. **If that's more than you expect, press Return to stop.** To go ahead, type `delete everything` and press Return.

   You should see `Done`. Everyone is signed out, including you.

**If you emptied it by mistake, get help straight away.** On the free plan, Cloudflare can put a database back to how it was at any time in the last 7 days, but not after that.

---

## 5. Take real payments

**Not done.** Llama refuses to sell with real Stripe keys until the terms, privacy and refund pages are final. You need a real site first (part 4), not a test site.

It's in five sections, and each one ends by saying whether you can stop there.

### Decide and prepare

- [ ] **Placeholder features.** Optimised routes and offline trips are sold as part of Premium but don't exist yet. Build them, or label them "coming soon" where Premium is sold. The same goes for the day map and inviting friends on the free plan. Otherwise you risk refunds, disputes and complaints about misleading advertising.
- [ ] **What a refund or dispute does to Premium.** Today, nothing: see [part 8](#8-what-llama-doesnt-do-yet).
- [ ] **Tax.** Ask an accountant about GST in Australia, New Zealand and Singapore. Prices already include any tax.
- [ ] **Card rules.** Ask Stripe whether Llama's sign-up email, and its reminder one day before a trial ends, meet the current Visa and Mastercard rules for a 7-day trial.
- [ ] **Your Stripe account.** [Verify your business](https://dashboard.stripe.com/account/onboarding), turn on two-step sign-in in your [personal settings](https://dashboard.stripe.com/settings/user), and add your bank account in [payout settings](https://dashboard.stripe.com/settings/money-management).
- [ ] **The free plans' limits.** Two services Llama uses have free plans that are fine for a demo, but not for paying customers. **Move both to a paid plan before you open sales.**

  | Service | What the free plan allows | What happens at the limit | Paid plan |
  |---|---|---|---|
  | [Resend](https://resend.com/pricing) | 100 emails a day and 3,000 a month. Sign-in codes and the emails about Premium share it | **Nobody can sign in** until midnight UTC, which is 10 or 11 am in Sydney, so members who are signed out can't reach their account to cancel. Emails about Premium stop too. At the monthly limit, all that lasts until the limit resets, which can be weeks | Pro, from US$20 a month: 50,000 emails a month and no daily limit |
  | [Cloudflare Workers](https://developers.cloudflare.com/workers/platform/limits/) | 10 milliseconds of processing for each page, and for each run of the [email job](#check-the-email-job) | The page fails with "Error 1102", or the run stops. Nobody has measured whether Llama's pages always fit | [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/), from US$5 a month: up to 30 seconds |

  These are the figures on 30 December 2026, so check them again.
- [ ] **The three pages below.** Get legal advice on them.

**You can stop here safely.** Nothing on the site has changed.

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

**To put your words in:** open `src/legal.ts`, or ask Claude to do it with you. Replace every "[To be decided]" and leave no square brackets on the page. Then change that page's `placeholder: true` to `placeholder: false`, and [publish it](#publish-a-change). The note at the top of the page should be gone.

**You can stop here safely.** The pages are online, and Premium still isn't on sale.

### Connect your real Stripe account

Your real account has its own keys, settings and prices. Nothing carries over from the sandbox.

1. **Switch to your real account** in the [Stripe Dashboard](https://dashboard.stripe.com), from the same menu as in part 2. The sandbox banner should be gone.

2. **Go through the settings table** in [part 2, step 7](#2-connect-your-stripe-sandbox) again. Turn the trial reminder **off** this time, and fill in the public details.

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

7. **Give the live site two of its three Stripe keys.** Go to Llama's folder:

   ```
   cd path/to/llama
   ```

   Then run this, and paste the signing secret you just revealed. It starts with `whsec_`.

   ```
   npx wrangler secret put STRIPE_WEBHOOK_SECRET
   ```

   Then run this, and paste the publishable key from the [API keys page](https://dashboard.stripe.com/apikeys). It starts with `pk_live_`.

   ```
   npx wrangler secret put STRIPE_PUBLISHABLE_KEY
   ```

**You can stop here safely.** Nothing is on sale without the third key.

### Open sales

**From step 4, anyone who visits can buy Premium,** and nobody can test buying before that, not even you. So pick a quiet time, with an hour free, and do the next section straight after this one. Read [part 7](#7-in-a-hurry-stop-new-sales) first.

1. **Create the third key.** On your real account's [API keys page](https://dashboard.stripe.com/apikeys), click **Create secret key**. Say it's for building your own integration, and choose **Full access (except sensitive permissions)**, so that it can't send money out of your account. Copy it. Stripe never shows it again, so leave the page open until step 4 is done.

   It should start with `rk_live_`. **If it has `test` in it, stop:** you're in the sandbox.

2. **Put it in `.dev.vars` for a few minutes,** so that you can create your real prices. Stop `npm run dev` first. In Llama's folder, open the file:

   ```
   open -e .dev.vars
   ```

   Change the secret key's line to two lines like these, then save. The `#` tells Llama to skip a line.

   ```
   # STRIPE_SECRET_KEY=(your sandbox key stays here)
   STRIPE_SECRET_KEY=(paste the real key here)
   ```

3. **Create the real product and prices:**

   ```
   node --env-file=.dev.vars scripts/stripe-setup.ts --live
   ```

   You should see `Stripe is set up`. Check that **Llama Premium** is now on your real account's [Product catalogue page](https://dashboard.stripe.com/products). If it says the key is a sandbox key, go back to step 1. If it says the key doesn't have permission, see the end of this section.

4. **Give the live site the same key. This opens sales.**

   ```
   npx wrangler secret put STRIPE_SECRET_KEY
   ```

5. **Take the real key off your computer.** In `.dev.vars`, delete its line, remove the `#` and the space from the sandbox one, and save. Until you do, Premium is off on your computer.

6. **Open your site's Premium page.** You should see prices. If not:

   - "Premium is coming soon": one of the keys is missing, or `SHOW_CODES` is `"true"`. This shows the names of the keys that are there:

     ```
     npx wrangler secret list
     ```

   - "Premium isn't open to new members right now": look in [the logs](#see-what-went-wrong) for a line that starts `New sales are closed`. It says why.

**If a permission is missing:** Stripe doesn't list exactly what the kind of key in step 1 can do. If step 3 says it doesn't have permission, or the logs show `StripePermissionError`, create another key with **Full access**, which starts with `sk_live_`. Use it in steps 2 to 5 instead. It can do anything in your account, so take extra care with it.

**Don't stop here.** Premium is on sale, and nobody has tried it yet.

### Try it with your own card

**If anything doesn't match, do [part 7](#7-in-a-hurry-stop-new-sales) first, then look at [the logs](#see-what-went-wrong).** You get your money back at the end, but Stripe keeps its fee.

1. On the live site, sign in with your own email and start a **monthly** trial with your own card. You should land on **You're on Premium** and get an email.
2. On Stripe's [Webhooks page](https://dashboard.stripe.com/webhooks), open your destination, then **Event deliveries**. They should say **Delivered**.
3. A trial charges nothing, so end it. On the [Subscriptions page](https://dashboard.stripe.com/subscriptions), click the three dots beside yours, then **Cancel subscription**. Choose to end it immediately, with no refund.
4. On the live site, open the Premium page. It should say **Subscribe**, because you've had your trial. Buy the monthly plan. This is a real payment.
5. Check that the payment is on Stripe's [Payments page](https://dashboard.stripe.com/payments), and the receipt is on your Account page.
6. Cancel it in the same way, but this time choose to refund the last payment in full. Your Account page should say that Premium ended. The refund may say it's pending: see [Give a refund](#give-a-refund).
7. Try the pay buttons on an iPhone (Apple Pay) and in Chrome (Google Pay). You can close the form without paying.
8. If you buy with Apple Pay or Google Pay, that card should say **In use** on Account. Once you use another card, it should be gone from the list. If it's still there, it needs fixing before more people join, because nobody agreed to save it.

**You can stop here safely.** Premium is on sale and works. [Check the email job](#check-the-email-job) again a day after your first real member joins.

---

## 6. Day to day

Members can switch plan, cancel, change or remove cards and see receipts by themselves on their Account page. For the rest, use the Stripe Dashboard. Check first that you're in your real account. Llama hears about changes within seconds.

### Find a customer

On the [Customers page](https://dashboard.stripe.com/customers), look for their email address and open their name. You'll see their subscription, payments and card.

**Don't delete a customer in Stripe.** It ends their Premium straight away, without a refund, and they lose their saved cards. They can buy again, but Llama can't show their earlier receipts.

### Give a refund

1. On the [Payments page](https://dashboard.stripe.com/payments), find the payment.
2. Click the three dots beside it, then **Refund payment**.
3. Change the amount if you're only refunding part of it, choose a reason, then click **Refund**.

It takes about 5 to 10 business days to reach them. Refunds come out of your Stripe balance. On a new account that can be too low, and then the refund stays **pending** until enough payments come in. **They keep Premium, and will be charged next time,** unless you also cancel.

### Cancel for someone

1. On the [Subscriptions page](https://dashboard.stripe.com/subscriptions), find theirs.
2. Click the three dots, then **Cancel subscription**.
3. Choose when. At the end of the period, they keep what they've paid for. Immediately, they lose Premium now.

   **Don't choose a custom date.** If it's after their next payment, they're still charged until then, and Stripe charges for part of the last period. Their Account page shows both dates. If they then press **Keep Premium**, Stripe could add a charge for the rest of that period.
4. Choose whether to refund them, then click **Cancel subscription**.

If you chose the end of the period and they change their mind, they can press **Keep Premium** on their Account page.

### See what went wrong

A **log** is the site's diary of what it did and what failed.

- **The past few days:** in the [Cloudflare dashboard](https://dash.cloudflare.com), go to **Workers & Pages**, select **llama**, then **Observability**.
- **Right now:** go to Llama's folder:

  ```
  cd path/to/llama
  ```

  Run this, then do the thing that fails. Press Control and C to stop.

  ```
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

### Close

**Use the Cloudflare dashboard.** It works from any computer, and changes nothing else. Publishing from your own computer would also put any unfinished changes online.

1. In the [Cloudflare dashboard](https://dash.cloudflare.com), go to **Workers & Pages**, select **llama**, then **Settings**.
2. Under **Variables and Secrets**, find `PREMIUM_SALES` and edit it. Change `open` to `closed`.
3. Click **Deploy**.
4. Open your Premium page while signed out. It should say **Premium isn't open to new members right now.** That usually takes less than a minute, so reload it until it does. If it still shows prices after 5 minutes, check that the change was saved.

**When things are calm, change the file too.** Otherwise the next `npm run deploy` opens sales again, because it puts back what's in the file.

1. Go to Llama's folder:

   ```
   cd path/to/llama
   ```

2. Open the file:

   ```
   open -e wrangler.jsonc
   ```

3. Change `PREMIUM_SALES` to `"closed"` and save. You don't need to publish it now.

### Open again

1. In `wrangler.jsonc`, change `PREMIUM_SALES` to `"open"` and save.
2. [Publish it](#publish-a-change).
3. It will probably warn that your settings differ from the ones in the dashboard. The only line that starts with `-` should be `PREMIUM_SALES: "closed"`. Answer `y`. [Publish a change](#publish-a-change) says what to do if you see another.
4. Open your Premium page while signed out, and check that the prices are back.

### Good to know

**Someone with the payment form already open can still pay,** for up to a day. They get Premium as normal, and you can refund them.

**Don't remove the Stripe keys instead.** Members would lose their Account page and any way to cancel, while Stripe kept charging them.

---

## 8. What Llama doesn't do yet

**Placeholders.** These have a page or a drawing, but don't work: optimised routes, offline trips, the map of each day, and inviting friends.

**Refunds and disputes don't end Premium.** A **dispute** is when someone asks their bank to take a payment back. In both cases they keep Premium until you cancel it ([part 6](#cancel-for-someone)). For disputes, Stripe can cancel for you, about an hour later: look for **Manage disputed payments** on its [Subscriptions and emails](https://dashboard.stripe.com/settings/billing/automatic) page. It only does that for card payments, and only if they dispute the whole amount, so still check each one. For refunds, you'd need a change to Llama.

**AI plans share one limit.** Everyone together gets 200 a day, free and Premium. If free users reach it, paying members can't get a plan either. Separate limits are planned. Do that before the free plan gets busy.

**There's no way to delete an account on the site.** Someone who asks has to be deleted from the database by hand, so get help with the first one.

**Stripe's page for a bill has no link back to Llama.** After paying a failed bill there, people have to go back by themselves.

**Decisions still open**

- [ ] Say "coming soon" beside optimised routes and offline trips where Premium is sold?
- [ ] Should a refund or dispute end Premium?
- [ ] Everything marked "[To be decided]" in [part 5](#finish-the-terms-privacy-and-refund-pages)
