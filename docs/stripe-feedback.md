# Feedback for Stripe

A log of friction found while building Llama Premium. **Nothing here has been sent to Stripe:** the owner chose to keep it as a log. Add new items at the top.

| # | Found | Area | Status |
|---|---|---|---|
| 4 | 30 December 2026 | Test clocks: how far one can jump | Not sent |
| 3 | 30 December 2026 | Saved cards: agreement in setup mode | Not sent |
| 2 | 29 December 2026 | Checkout: Link in the embedded form | Not sent |
| 1 | 29 December 2026 | Checkout: "Total due" when only saving a card | Not sent |

## 4. A yearly member can't be skipped a year once a monthly phase is waiting

**Feeling:** neutral

- **What we were doing:** a testing button that moves a member's test clock to just after their next payment.
- **What happened:** a yearly subscription moves a whole year in one go. Once a schedule has a monthly phase waiting, the same jump is refused, because the limit then counts from the monthly plan.
- **What we expected:** the guide to say that a waiting phase counts towards the limit.
- **What went well:** the error gives the latest date allowed. Moving in steps of 59 days reached the end of the year in about 30 seconds.

## 3. A card added in setup mode counts as agreed to, though nobody was asked

**Feeling:** negative

- **What we were doing:** letting a member add a card, and offering it again later only if they agree to that.
- **To reproduce:** create a Checkout Session with `mode: setup` and `ui_mode: elements`, for an existing customer. Enter a card and call `confirm()` with no options. Then read the payment method.
- **What happened:** its `allow_redisplay` is `always`. In subscription mode, with saving switched on, it depends on `savePaymentMethod`: `always` if true, `limited` if false. In setup mode, `savePaymentMethod` throws an error, and `saved_payment_method_options` is refused when the session is created.
- **What we expected:** `savePaymentMethod` to work in setup mode too, or the card to be `unspecified` or `limited` until someone agrees.
- **What we did instead:** noted the answer in the session's metadata, and corrected the card afterwards.

## 2. A card can be saved to Link without the person realising

**Feeling:** negative

- **What we were doing:** letting a subscriber pay, and later change their card, in Stripe's embedded form (`ui_mode: form`).
- **What happened:** the form pre-ticks "Save my information for faster checkout". Our tester's card was saved to Link without them realising. When they later changed card, they were shown Link first and had to find "pay without Link" to enter a card.
- **What we expected:** an unticked box, or wording that makes it clear the card is being saved to Link.
- **What helped:** setting `wallet_options.link.display` to `never` removes it, but also removes Link for people who want it.

## 1. "Total due 0.00" beside a button that leads to a charge

**Feeling:** negative

- **What we were doing:** a member whose renewal failed enters a new card, and the site then pays the overdue invoice with it.
- **To reproduce:** create a Checkout Session with `mode: setup`, `ui_mode: form` and `currency: nzd`, then mount it with `createForm()`.
- **What happened:** "Total due NZ$0.00" appears directly above the Save button, which contradicts the site's own message that an amount will be charged. `custom_text` is refused with `ui_mode: form`, `submit_type` is refused in setup mode, and leaving out `currency` shows "A$0.00" instead.
- **What we expected:** no total in setup mode, or a way to hide it or add text beside the button.
- **What went well:** the new card saved smoothly and paid the overdue invoice first time.
