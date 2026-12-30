# Test Llama on the demo before launch

The demo is your rehearsal. It runs online like the real site will, but all the money is pretend. Tick each box when what you see matches. If something doesn't match, stop and note what you did and what it said.

**Before you start**

- Use a new made-up email for each part, and write it down. Codes show on screen, so you can sign back in with it later.
- For every card, use any future expiry date and any 3-digit code.
- When you open Stripe, make sure you're in your **sandbox**.

## Today (about 45 minutes)

### 1. Buy with a test card

- [ ] Start a **monthly** trial with `4242 4242 4242 4242`. You land on **You're on Premium**.
- [ ] Open **Account**. It shows the trial, the date it ends, and A$12 a month if you chose Australia.
- [ ] In Stripe, open [Webhooks](https://dashboard.stripe.com/webhooks), then **Llama demo**. Its deliveries say **Delivered**.

**Leave this one alone for 7 days.** You'll come back to it.

### 2. Cards that go wrong

- [ ] New email. Try `4000 0000 0000 9995`. It's declined in plain words, and you aren't on Premium.
- [ ] In the same form, try `4000 0025 0000 3155`. It asks for the bank's approval. Approve it, and you're on Premium.

### 3. Change your mind

Use the account from part 2.

- [ ] Choose **Switch to yearly**. The page says what you'll pay and when, before you confirm. Afterwards, Account matches.
- [ ] Choose **Cancel Premium**. Account says when it ends, and that you won't be charged.
- [ ] Choose **Keep Premium**. Account goes back to how it was.

### 4. Pay straight away, then refund

- [ ] In Stripe, open [Subscriptions](https://dashboard.stripe.com/subscriptions), find the account from part 2, and cancel it **immediately**. On the demo, Premium is now off.
- [ ] Buy the monthly plan with that account and `4242 4242 4242 4242`. There's no second free trial, it charges you now, and Account has a receipt.
- [ ] In Stripe, open [Payments](https://dashboard.stripe.com/payments) and refund it in full. **Premium stays on. That's a known gap,** and one of the four things to fix before launch.

### 5. Apple Pay and Google Pay

You won't be charged, but your real name and address may be saved in your sandbox.

- [ ] On your iPhone, in Safari, with a new email: start a trial with **Apple Pay**. You land on **You're on Premium**.
- [ ] On Account, that card says **In use**. Choose **Add a new card** and enter `4242 4242 4242 4242`. The Apple Pay card is now **gone from the list**. If it's still there, it needs fixing before launch, because you never agreed to save it.
- [ ] In Chrome, with another new email, do both steps again with **Google Pay**.

### 6. Set up a payment that will fail

- [ ] New email. Start a monthly trial with `4242 4242 4242 4242`. On Account, choose **Add a new card** and enter `4000 0000 0000 0341`. It saves without a problem, because it only fails when it's charged.

**Leave this one alone for 7 days too.**

## In 7 days (about 10 minutes)

Stripe charges about an hour after a trial ends, so check the day after.

- [ ] **Account from part 1:** the trial became a paid plan by itself. There's one receipt, for the right amount, and a new date for the next payment.
- [ ] **Account from part 6:** Account says what you owe, and Premium is still on. Choose **Add a new card** and enter `4242 4242 4242 4242`. The bill is paid once, and the message about owing money is gone.
- [ ] In the [Cloudflare dashboard](https://dash.cloudflare.com), open **Workers & Pages**, then **llama-demo**, then **Metrics**. **Errors by outcome** doesn't show **Exceeded CPU limit**. If it does, the real site needs Cloudflare's paid plan.

## What the demo can't show you

- [ ] **Emails, on your computer:** follow "Get them in your own inbox" in [part 3 of the setup guide](setup-guide.md#3-send-real-emails). The sign-in code and the trial email both arrive, and read well.
- [ ] **Emails and AI plans, on the real site, before sales open:** sign in with a code sent by email, then plan a trip. The plan is a real one, not a sample.

## After the four fixes are built

Put the new version on the demo before the real site, then check:

- [ ] **Refunds and disputes** do what you decided they should. Repeat part 4 for the refund.
- [ ] **Optimised routes and offline trips** either work, or say "coming soon" wherever Premium is sold.
- [ ] Repeat parts 1 to 3, in case something else changed.

The other two fixes, lost Stripe updates and separate AI plan limits, can't be checked by clicking around. Ask Claude to show you the test results for those.
