# Llama

A trip planner. People sign in with their email, say where they're going and when, and get a day-by-day plan they can edit. There are no payments yet.

## What's free, what's Premium, what's a placeholder

| Feature | Plan | Works? |
|---|---|---|
| Unlimited trips, editing, blank trips | Free | Yes |
| 5 AI plans a month | Free | Yes |
| Unlimited AI plans (up to 10 a day) | Premium | Yes |
| Open a day in Google Maps | Premium | Yes |
| Map of each day, inviting friends | Free | Placeholder |
| Optimised routes, offline trips | Premium | Placeholder |

Nobody can buy Premium yet. `hasPremium` in `src/premium.ts` decides who has it, and always says no.

## Try it on your computer

You need [Node.js](https://nodejs.org) 22 or newer. In this folder, run:

```
npm install
npm run dev
```

Then open http://localhost:8787. Nothing else is needed: signing in is two clicks, with the email and code filled in, and plans are filler text. Change the email to be a different customer. For real plans, copy `.dev.vars.example` to `.dev.vars` and add your Anthropic API key.

## Put it online

Llama runs on Cloudflare, which hosts both the site and its database. The free plan is enough to start.

1. **Connect your Cloudflare account.** This opens your browser. You can create an account there.

   ```
   npx wrangler login
   ```

2. **Publish the site.** The first time, this also creates the database and asks you to pick a web address. Say yes when it asks to set up or change the database tables.

   ```
   npm run deploy
   ```

   It prints your link, which ends in `workers.dev`.

3. **Turn on trip planning.** Create an API key in the [Claude Console](https://platform.claude.com), and set a monthly spend limit there too. Then run this and paste the key when asked:

   ```
   npx wrangler secret put ANTHROPIC_API_KEY
   ```

4. **Turn on sign-in.** Pick one:

   - **Test site, no email needed.** In `wrangler.jsonc`, change `SHOW_CODES` to `"true"`, then run `npm run deploy`. The email and code are filled in for you, so anyone can sign in as anyone. A banner says so on every page. Don't use this with real customers.
   - **Real emails.** You need a domain you own. Add it in [Resend](https://resend.com) and wait until it's verified. In `wrangler.jsonc`, change `EMAIL_FROM` to an address on that domain and keep `SHOW_CODES` as `"false"`. Run `npm run deploy`, then `npx wrangler secret put RESEND_API_KEY`. Without your own domain, Resend only delivers to the address you signed up with.

To publish a change later, run `npm run deploy` again.

## Things you might change

| What | Where |
|---|---|
| Free AI plan limit, prices shown, longest trip, daily plan caps | `src/config.ts` |
| Which Claude model writes plans | `PLAN_MODEL` in `wrangler.jsonc` |
| What the plans are like | `instructions` in `src/planner.ts` |
| Page wording | `src/pages.tsx` |
| Colours and layout | `public/styles.css` |

If something breaks on the live site, `npx wrangler tail` shows errors as they happen.

## How it's organised

- `src/index.tsx`: every page address and form
- `src/auth.ts`: email codes and sessions
- `src/planner.ts`: asks Claude for a plan and checks the answer
- `src/trips.ts`: trips, the monthly AI limit and the daily caps
- `src/premium.ts`: who has Premium, and the features it unlocks
- `src/map.tsx`: the placeholder map and the Google Maps link
- `src/art.tsx`: the woven llamas
- `migrations/`: the database tables
