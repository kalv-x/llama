# Llama

A trip planner. People sign in with their email, say where they're going and when, and get a day-by-day plan they can edit. Premium is a subscription, paid through Stripe, with a 7-day free trial.

**Setting something up?** Follow the [setup guide](docs/setup-guide.md), step by step: your computer, Stripe, emails, putting Llama online and taking real payments.

## What works

| Feature | Plan | Works? |
|---|---|---|
| Unlimited trips, editing, blank trips | Free | Yes |
| 5 AI plans a month | Free | Yes |
| Map of each day, inviting friends | Free | Placeholder |
| 10 AI plans a day | Premium | Yes |
| Directions in Google Maps | Premium | Yes |
| Optimised routes, offline trips | Premium | Placeholder |
| Buying Premium in Australia, New Zealand or Singapore, by the month or year | | Yes |
| Account page: switch plan, cancel, cards, receipts | | Yes |
| Emails when Premium starts, before a trial ends and before a yearly renewal | | Yes |
| Terms, privacy and refund pages | | Placeholder text |

Without Stripe keys, the site says Premium is coming soon. It can't take real payments until the terms, privacy and refund pages are final.

## Run it

You need [Node.js](https://nodejs.org) 22.19 or newer. In this folder, run:

```
npm install
npm run dev
```

Answer yes if it asks to update the local database, then open http://localhost:8787. No keys are needed: signing in is two clicks, and AI plans are filler text.

| Command | What it does |
|---|---|
| `npm run dev` | Runs Llama on this computer |
| `npm run stripe:listen` | Passes updates from your Stripe sandbox to it |
| `npm test` and `npm run check` | Run the tests, and check the types |
| `npm run deploy:first` | Puts Llama online for the very first time |
| `npm run deploy` | Publishes changes after that |
| `npm run demo:first`, `demo:connect` and `demo:deploy` | Put up a separate demo with pretend payments: see the [setup guide](docs/setup-guide.md#show-someone-a-demo) |

## How it's organised

- `src/index.tsx`: every page address and form
- `src/pages.tsx`, `src/premium-pages.tsx`, `src/account-pages.tsx`: the pages and their wording
- `src/config.ts`: limits, prices and countries
- `src/auth.ts`: sign-in codes and sessions
- `src/planner.ts`, `src/trips.ts`: writing plans with Claude, saving trips, and the limits on AI plans
- `src/premium.ts`: who has Premium, and what it unlocks
- `src/checkout.ts`, `public/pay.js`: buying Premium, and the payment pop-up
- `src/billing.ts`, `src/webhook.ts`: staying in step with Stripe
- `src/membership.ts`, `src/switching.ts`, `src/card.ts`, `src/saved-cards.ts`: cancelling, switching plan, and adding, using and removing cards
- `src/stripe.ts`: which Stripe keys may be used, and when Premium is on sale
- `src/emails.ts`: the emails, and the job that sends them. `src/dev-emails.tsx` shows them all on your own computer
- `src/legal.ts`: the terms, privacy policy and refund policy
- `migrations/`: the database tables
- `scripts/`: set up Stripe's product and prices, connect the demo, or empty a test site
- `wrangler.jsonc`: settings for the live site. `wrangler.demo.jsonc` has the demo's

[How Premium works](docs/premium-flow.md) has diagrams of the whole journey.
