# How Llama Premium works, end to end

A map of what's built, as of 30 December 2026, on the branch `premium-subscriptions`. For the reasons behind it, see the [design](superpowers/specs/2026-12-29-premium-subscriptions-design.md). For the build steps, see the [plan](superpowers/plans/2026-12-29-premium-subscriptions.md).

**Colours in the diagrams**

| Colour | Meaning |
|---|---|
| Green | Built and reviewed. The main paths were tried in the Stripe sandbox; rarer ones are covered by automated tests |
| Red | Something is refused or goes wrong, and what Llama does about it |

## 1. The whole journey

```mermaid
flowchart TD
    V["Visitor"] --> P["/premium<br/>Get Llama Premium"]
    P --> S{"Signed in?"}
    S -- No --> L["Sign in with an email code"] --> P2["Back to the same plan,<br/>payment pop-up opens"]
    S -- Yes --> C["Press Start 7-day free trial<br/>or Subscribe"]
    P2 --> C
    C --> K["Safety checks<br/>(diagram 2)"]
    K --> F["Payment form in a pop-up<br/>(diagram 3)"]
    F --> W["Welcome page,<br/>or back to their trip"]
    W --> M["Member: Premium features on"]
    M --> A["/account"]
    A --> X["Cancel or keep<br/>(diagram 6)"]
    A --> Y["Switch plan<br/>(diagram 7)"]
    A --> Z["Add, use or remove a card<br/>(diagrams 8 and 9)"]
    A --> R["Cards and receipts"]
    ST["Stripe: renewals, failed payments,<br/>changes"] -- "webhook (diagram 4)" --> M

    classDef built fill:#d6f0dd,stroke:#1f7a3d,color:#111
    class V,P,S,L,P2,C,K,F,W,M,A,X,Y,Z,R,ST built
```

## 2. Pressing the button: checks before anyone can pay

The order matters. It's what stops someone paying twice, or paying a price they weren't shown. In code: `startCheckout` in `src/checkout.ts`.

```mermaid
flowchart TD
    B["Button pressed<br/>plan, country, terms shown"] --> C1["Find or create their Stripe customer<br/>(two clicks give one customer)"]
    C1 --> C2["Ask Stripe what they have now"]
    C2 --> Q1{"Already subscribed?"}
    Q1 -- Yes --> R1["Go to /account, no payment"]
    Q1 -- No --> Q2{"Price and trial still<br/>what the page showed?"}
    Q2 -- No --> R2["Show the new terms,<br/>ask them to try again"]
    Q2 -- Yes --> Q3{"Stripe's price matches<br/>the site's price?"}
    Q3 -- No --> R3["Refuse, log it for the owner"]
    Q3 -- Yes --> C3["Close any payment page<br/>left open in another tab"]
    C3 --> Q4{"All closed?"}
    Q4 -- "No, one may have<br/>just been paid" --> R4["We're still checking<br/>an earlier payment"]
    Q4 -- Yes --> C4["Create one payment session<br/>in the chosen country's currency"]
    C4 --> C5["Look again: keep the newest,<br/>close the rest, ask Stripe once more"]
    C5 --> Q5{"Is the kept one for the<br/>same plan and currency?"}
    Q5 -- No --> R5["Say it couldn't open,<br/>the other tab keeps its page"]
    Q5 -- Yes --> OK["Open the pop-up"]

    classDef built fill:#d6f0dd,stroke:#1f7a3d,color:#111
    classDef stop fill:#fbd9d9,stroke:#a11,color:#111
    class B,C1,C2,C3,C4,C5,Q1,Q2,Q3,Q4,Q5,OK built
    class R1,R2,R3,R4,R5 stop
```

**Trial rule:** 7 days, card needed, once per Llama account. Coming back later means paying from day one.

## 3. The payment pop-up

In code: `public/pay.js`. Stripe provides the card fields, and Llama provides the button and all the wording.

- **Card comes first.** Link, Apple Pay and Google Pay are separate buttons below it, shown wherever they work, even for someone who hasn't set them up. Nobody's card is saved to Link unless they choose Link.
- **Saved cards are listed first,** with the newest chosen, then "Use a new card". A saved card can be used before the card fields have loaded, or if they never do. Only choosing "Use a new card" then leads to Stripe's own page.
- **A new card is only saved if they tick the box.** It's never ticked for them, and says nothing about Link, Apple Pay or Google Pay.
- **It opens in about 2 seconds** when buying and 1.3 when adding a card (it was nearly 3, and 2.3). Llama starts as soon as someone reaches the button.
- **If the form has expired,** it says "This form has expired. Close it and start again." This happens if another tab opened a newer one, or it was left for a day.

```mermaid
flowchart TD
    O["Pop-up opens with the price<br/>and an outline of the form"] --> T{"Card fields loaded within 15 seconds,<br/>or a saved card chosen?"}
    T -- No --> H["Close it for good, then use<br/>Stripe's own payment page"]
    T -- Yes --> D["They enter a card, or keep<br/>a saved one chosen"]
    D --> CL{"Closed first?"}
    CL -- Yes --> N["Nothing happens, choices kept.<br/>A late payment signal is ignored"]
    CL -- No --> PAY["Start trial or pay"]
    PAY --> BK{"Bank approval needed?"}
    BK -- Yes --> AP["The bank's step opens<br/>on top of the pop-up"]
    AP -- "Failed" --> D2["Clear message,<br/>details kept, try again"]
    AP -- "Approved" --> RET
    BK -- No --> RES{"Card accepted?"}
    RES -- No --> D2
    D2 --> D
    RES -- Yes --> RET["/premium/welcome"]
    RET --> CK{"Is this session theirs,<br/>and finished?"}
    CK -- "Someone else's here" --> NF["This payment belongs to<br/>another account. Sign out"]
    CK -- "Not one of Llama's" --> N4["Page not found"]
    CK -- "Not finished" --> BP["Back to /premium"]
    CK -- "Can't tell yet" --> LT["If you finished paying, Premium<br/>will appear shortly"]
    CK -- Yes --> ON["You're on Premium"]
    H --> RET

    classDef built fill:#d6f0dd,stroke:#1f7a3d,color:#111
    classDef stop fill:#fbd9d9,stroke:#a11,color:#111
    class O,T,D,CL,PAY,BK,AP,RES,RET,CK,ON built
    class H,N,D2,NF,N4,BP,LT stop
```

With JavaScript off, the button goes straight to Stripe's own page. Link isn't offered there, because Stripe would pre-tick saving the card to it. Google Pay, Apple Pay and Link's own windows still need checking once a site is online.

## 4. Staying in step with Stripe

Stripe's messages are only a prompt. Llama always asks Stripe for the current facts and saves those, so late, repeated or out-of-order messages do no harm. In code: `src/webhook.ts`, and `syncCustomer` in `src/billing.ts`.

```mermaid
flowchart TD
    E["Stripe sends an update"] --> G1{"Is Stripe set up<br/>and safe to use?"}
    G1 -- No --> E503["503: Stripe tries again later"]
    G1 -- Yes --> G2{"Signature right,<br/>and under 5 minutes old?"}
    G2 -- No --> E400["400: ignored"]
    G2 -- Yes --> G3{"A type we use,<br/>for a customer we know?"}
    G3 -- No --> E200["200: nothing to do"]
    G3 -- Yes --> SY["Sync: ask Stripe for all<br/>their subscriptions"]
    SY --> G4{"Did Stripe answer?"}
    G4 -- No --> E500["500: Stripe tries again,<br/>for up to 3 days when live"]
    G4 -- Yes --> CH["Choose which one counts"]
    CH --> G5{"Did a newer sync<br/>finish first?"}
    G5 -- Yes --> KP["Keep the newer answer"]
    G5 -- No --> SV["Save status, plan, price and dates"]
    CH --> OB["Void any open bill of a<br/>subscription that has ended"]
    G4 -- "Yes, and a card<br/>was added" --> LC["Don't offer that card again,<br/>unless they ticked the box"]

    U["Welcome, Account and<br/>membership changes"] --> SY

    classDef built fill:#d6f0dd,stroke:#1f7a3d,color:#111
    classDef stop fill:#fbd9d9,stroke:#a11,color:#111
    class E,G1,G2,G3,SY,G4,CH,G5,KP,SV,U,OB,LC built
    class E503,E400,E200,E500 stop
```

**If every message about a change is lost,** nothing checks again until that person next does something with their membership. A regular check is planned for before launch.

**If someone ever has two subscriptions,** the one that counts is the first of these: one that gives Premium and is still renewing, one that gives Premium, any that's still live, then the newest. The owner gets a log line, because they may be paying twice.

## 5. Who has Premium

```mermaid
stateDiagram-v2
    [*] --> Free
    Free --> Trial: starts a 7-day trial
    Free --> Active: comes back and pays today
    Trial --> Active: first payment works
    Trial --> Failed: first payment fails
    Active --> Active: renews
    Active --> Switching: chooses monthly for year end
    Switching --> Active: year ends, or keeps yearly
    Trial --> Ending: cancels
    Active --> Ending: cancels
    Switching --> Ending: cancels
    Ending --> Trial: keeps Premium during a trial
    Ending --> Active: keeps Premium
    Ending --> Free: the paid time runs out
    Active --> Failed: a renewal fails
    Failed --> Active: a retry or new card works
    Failed --> Free: cancels, or retries run out
```

| State | Stripe calls it | Has Premium? |
|---|---|---|
| Trial, Active, Switching, Ending | `trialing`, `active` | Yes |
| Failed, while Stripe retries for about 2 weeks | `past_due` | Yes |
| Failed for good, or paused | `unpaid`, `paused` | No, and can't buy a second subscription |
| Free | `canceled`, or nothing | No |

The 2 weeks and the cancelling afterwards are a Stripe Dashboard setting. It's set in the sandbox, and the [setup guide](setup-guide.md) says how to set it for real payments.

If the owner chooses an end date in Stripe that's after the next payment, the person isn't "Ending" yet. Account shows the next payment and the end date.

## 6. Cancelling, and changing your mind

The rule: if Llama says "You won't be charged", they won't be. In code: `src/membership.ts`.

```mermaid
flowchart TD
    A["/account/cancel"] --> S1{"Can Stripe tell us<br/>what's still to be paid?"}
    S1 -- No --> X1["Change nothing, and say so"]
    S1 -- Yes --> Q1{"Is any bill unpaid?<br/>A failed payment, an older bill, or<br/>the hour after a trial or renewal"}
    Q1 -- Yes --> T["Page says: Premium ends today,<br/>and you won't be charged"]
    Q1 -- No --> U["Page says: you keep Premium<br/>until the date you've paid for"]
    T --> C["They confirm"]
    U --> C
    C --> Q2{"Is everything still as<br/>the page said?"}
    Q2 -- No --> A
    Q2 -- Yes --> W["Remove any waiting plan switch"]
    W --> D["End every subscription they have,<br/>now or at the end of its period"]
    D --> Q3{"Did Stripe confirm it?"}
    Q3 -- Yes --> OK["Premium is cancelled.<br/>You won't be charged again."]
    Q3 -- "Only some" --> PT["Say so, and link to<br/>cancel the rest"]
    Q3 -- "Can't tell" --> UK["We couldn't check whether that<br/>went through. Check again."]
    OK --> KEEP["Keep Premium: undoes it,<br/>while it hasn't ended yet"]

    classDef built fill:#d6f0dd,stroke:#1f7a3d,color:#111
    classDef stop fill:#fbd9d9,stroke:#a11,color:#111
    class A,S1,Q1,T,U,C,Q2,W,D,Q3,OK,KEEP built
    class X1,PT,UK stop
```

**Why the hour matters:** Stripe waits about an hour after a trial or renewal before charging. Ending "with the period" during that hour still charged A$59 in a sandbox test. Ending straight away didn't.

## 7. Switching between monthly and yearly

In code: `src/switching.ts`.

```mermaid
flowchart TD
    A["/account/switch"] --> Q0{"Allowed right now?"}
    Q0 -- "No: a bill is due, set to end,<br/>a switch is waiting, payment failed,<br/>or two subscriptions" --> X0["Not offered, and says why"]
    Q0 -- Yes --> K{"Which switch?"}
    K -- "Either way,<br/>during a trial" --> T["Nothing charged.<br/>The trial's end doesn't move"]
    K -- "Yearly to monthly" --> M["Nothing charged.<br/>Changes when the paid year ends"]
    K -- "Monthly to yearly" --> Y["Shows today's price: a full year,<br/>less credit for the unused month"]
    T --> C["They confirm"]
    M --> C
    Y --> C
    C --> Q1{"Page under an hour old,<br/>and the price the same or less?"}
    Q1 -- No --> N["Show the new amount,<br/>charge nothing"] --> A
    Q1 -- Yes --> GO["Ask Stripe to switch"]
    GO --> R{"Result"}
    R -- Worked --> OK["New plan shown on /account,<br/>with what was paid, the card and a receipt"]
    R -- "Card declined, or no card" --> D["Nothing charged,<br/>plan unchanged"]
    R -- "Bank must approve" --> B["Can't be done here yet,<br/>nothing changed"]
    R -- "No clear answer" --> U["We couldn't check whether<br/>that went through"]
    OK --> KY["Keep yearly: undoes a<br/>switch that's waiting"]

    classDef built fill:#d6f0dd,stroke:#1f7a3d,color:#111
    classDef stop fill:#fbd9d9,stroke:#a11,color:#111
    class A,Q0,K,T,M,Y,C,Q1,GO,R,OK,KY built
    class X0,N,D,B,U stop
```

Two tabs switching at the same moment can't charge twice: in the sandbox, the second bill was zero.

## 8. A failed payment, and changing to another card

```mermaid
flowchart TD
    F["A renewal fails"] --> P["Premium stays on while<br/>Stripe retries for about 2 weeks"]
    P --> A["/account: we couldn't take your payment,<br/>and the amount owed"]
    P -- "Retries run out" --> E["Subscription ends, back to Free.<br/>The bill can't be paid any more"]
    A --> C1["Cancel: ends today,<br/>the card isn't tried again"]
    A --> C2["Approve or pay this bill:<br/>Stripe's page for that one bill"]
    A --> C3["Add a new card,<br/>or Use this card"]
    N["Any member"] --> C3
    C3 --> Q0{"Is the amount owed still<br/>what the page showed?"}
    Q0 -- No --> X["Show the new amount,<br/>charge nothing"]
    Q0 -- "Yes, a new card" --> FM["Card form in a pop-up. Older open<br/>card pages are closed"]
    Q0 -- "Yes, a saved card" --> QS{"Is it theirs, saved,<br/>and not expired?"}
    QS -- No --> OLD
    QS -- Yes --> SV
    FM --> Q1{"Is it theirs, finished, and<br/>the last card they chose?"}
    Q1 -- No --> OLD["Nothing changes. An old link<br/>can't bring back an old card"]
    Q1 -- Yes --> SV["That card is used for the membership<br/>and any switch that's waiting"]
    SV --> Q{"Was a bill shown?"}
    Q -- No --> S1["Nothing charged"]
    Q -- Yes --> PAY["Pay only that bill,<br/>never more than was shown"]
    PAY -- Works --> OK["Premium carries on"]
    PAY -- Declined --> D["Say so. The bill stays<br/>open to try again"]
    PAY -- "Bank must approve" --> C2
    PAY -- "Only some paid" --> PT["Say what was paid<br/>and what's still owed"]
    C2 --> OK

    classDef built fill:#d6f0dd,stroke:#1f7a3d,color:#111
    classDef stop fill:#fbd9d9,stroke:#a11,color:#111
    class F,P,A,N,C1,C2,C3,Q0,QS,FM,Q1,SV,Q,S1,PAY,OK,E built
    class X,OLD,D,PT stop
```

In code: `src/card.ts`. The button names the amount: "Add this card and pay A$12", or "Use this card and pay A$12". Stripe's page for one bill is the only time a member leaves Llama. It has no link back, so they return by themselves.

## 9. Saved cards

In code: `src/saved-cards.ts` reads them, and `src/card.ts` changes them. Stripe keeps the cards, and whether each may be offered again. Llama stores neither.

```mermaid
flowchart TD
    B["Buying: a new card is entered"] --> T1{"Box ticked?"}
    T1 -- "The answer goes to Stripe<br/>with the payment" --> K["Stripe keeps the card and the answer"]
    AD["Account: Add a new card"] --> T2{"Box ticked?"}
    T2 -- Yes --> NT["Llama notes it with<br/>the session first"]
    NT -- "Can't confirm it" --> ST["Nothing is sent. Try again with the<br/>same choice, or start over"]
    NT -- Noted --> K2["Stripe marks every card added<br/>here as one to offer again"]
    T2 -- No --> K2
    K2 --> FX["Llama takes that back unless the box was ticked:<br/>when they return, and from the webhook"]
    K --> L["Offered again in the pop-up<br/>and on Account, only if ticked"]
    FX --> L
    L --> RM["Remove"]
    RM --> Q{"Is a live subscription<br/>paid with it?"}
    Q -- Yes --> NO["Refused. Use another card first"]
    Q -- No --> GO["Every copy of it is removed"]

    classDef built fill:#d6f0dd,stroke:#1f7a3d,color:#111
    classDef stop fill:#fbd9d9,stroke:#a11,color:#111
    class B,T1,K,AD,T2,NT,K2,FX,L,RM,Q,GO built
    class ST,NO stop
```

## 10. Emails

Every 10 minutes, Llama looks for people who need one, a few at a time.

| Email | When | Never sent if |
|---|---|---|
| Premium has started | Straight after signing up | They've already cancelled, or it's over 3 days late |
| Your free trial ends tomorrow | 1 day before the first charge | They've cancelled, or nothing will be charged because payments are paused |
| Your yearly plan renews | 14 days before | The same, or they're on the monthly plan |

The amount is Stripe's own figure for the next charge, so credit and a waiting switch are right. Each email goes out once. Test sites only show them. On your computer, **See the emails** in the dark bar shows them all.

## 11. Edge cases at a glance

**Closing new sales:** set `PREMIUM_SALES` to `"closed"` in `wrangler.jsonc` and publish. New people see "Premium isn't open to new members right now." Members keep Premium, their account and Stripe's updates. Never remove the Stripe keys instead: members would lose their Account page and any way to cancel, while Stripe kept charging them.

| What could go wrong | What Llama does | Status |
|---|---|---|
| Double click, or two tabs buying | One payment page survives, and the rest are closed | Built |
| Paid in an old tab, then clicks again | Finds the subscription, or says it's still checking | Built |
| Paid in another tab at the very moment this one opens | Every finished payment must match a subscription. If one doesn't, the new form is closed: "We're still checking an earlier payment" | Built |
| A form is closed while the bank is approving it | Stripe cancels that payment, so nothing is charged | Built |
| A payment is about to be taken after a trial or renewal | Account says "Next payment: Due now" with the amount | Built |
| Two different plans clicked at once | Nobody lands on a plan they didn't choose | Built |
| Travelling, so location and country differ | The country chosen on the page sets the currency, and is the one Stripe records. The payment form doesn't ask again | Built |
| Comes back from another country with a card saved earlier | Charged in the new country's currency, but Stripe keeps the country saved with that card, and refuses a different one | Known limit |
| Price changes while the page is open | Shows the new terms before any payment | Built |
| Price differs between the site and Stripe | Refuses to sell, logs it | Built |
| Trying for a second free trial | Once per account, even after cancelling | Built |
| Pop-up blocked, slow or broken | Stripe's own page instead | Built |
| Fake or old webhook message | Refused | Built |
| Stripe is down | Says so, never claims something it can't confirm | Built |
| Cancelling just after a trial ends | Ends straight away, no charge | Built |
| Cancelling while a switch is waiting | Removes the switch first | Built |
| Two subscriptions by accident | One cancel ends both, owner is alerted | Built |
| Customer deleted in Stripe | Loses Premium correctly. If they buy again, they get a new customer, without a second free trial | Built |
| Switch costs a cent more than shown | Asks again before charging | Built |
| Switching to yearly with no card | Asks for a card instead of offering to pay | Built |
| Cancel and a switch to monthly pressed together | The cancel wins | Built |
| Cancel and a switch to yearly at the same instant | They could pay for a year that's also set to end | Known limit |
| A new bill appears while adding a card | Isn't charged, and the new amount is shown | Built |
| Old link from adding a card reopened | The card they chose since stays, new or saved | Built |
| Card added, then the browser is closed before coming back | The card isn't used, and Stripe's update stops it from being offered again unless they ticked the box | Built |
| Removing the card in use, or a copy of it | Refused, because Stripe wouldn't | Built |
| "Use this card" or "Remove" pressed twice | Charged once at most, and both say it worked | Built |
| Saved cards can't be read when buying | The pop-up waits a second for them at most, then opens without them | Built |
| An old card link is opened while a saved card is being chosen | The saved card stays | Built |
| A slow "save this card" arrives after they change their mind | It can't: once it's unsure, that form only takes the same answer | Built |
| An older bill is still unpaid when they cancel | Premium ends today, so it can't be charged later. The page says so first | Built |
| A bill's emailed link is opened after Premium has ended | The bill was voided, so it can't be paid. If someone paid just before that, the owner is told to refund them | Built |
| The owner sets a later end date in Stripe | Account shows the next payment and the end date, and Cancel still works | Built |
| Payments are paused in Stripe | Account says so, and promises no next payment | Built |
| Paid as one person, came back signed in as another | "This payment belongs to another account", with a way to sign out | Built |
| Sandbox keys on a site that's online | A warning in the log, because a test card would give anyone Premium | Built |
| Resend's daily limit is reached | Sign-in says "We can't send codes right now. Try again later." | Built |
| Every update about a change is lost | Premium could stay on after it should end | Before launch |
| A payment goes through while the cancel page is open | Nothing is cancelled, and the page is shown again | Built |
| Real payments before the legal pages are final | Refused | Built |
| Something goes wrong after opening | Close new sales. Members notice nothing | Built |
| The close-sales setting is mistyped | Sales close, and a warning is logged | Built |
| Bank debits that take days to clear | Not offered: cards, wallets and Link only | Built |
| Live key used on a computer or open test site | Refused | Built |
| Refund or dispute | Premium stays on | Owner to decide |

## 12. Testing tools, on your computer only

- **New customer:** signs in as someone new who has never subscribed.
- **Past member:** signs in as someone new whose free trial is used and has ended, so they pay straight away.
- **Paying member:** signs in as someone new on the monthly plan who has paid once. They're on a Stripe test clock.
- **Skip to the next payment:** moves that clock to just after their next payment, or to the end of a cancelled plan. Only for that paying member.
- **End this subscription:** ends it straight away, to test coming back with the same email.
- **Test cards:** `4242 4242 4242 4242` works, `4000 0025 0000 3155` needs bank approval, `4000 0000 0000 0002` is declined, `4000 0000 0000 0341` saves but can't be charged.

None of these buttons exist on a site online.

## 13. What's left

1. **Stop 5, for the owner:** merge into `main`, and put it on GitHub. Everything built so far has been reviewed and tried in the sandbox. The choices made on the way are in `docs/decisions.md`.
2. **Before launch, for the owner to start:** a regular check for lost updates from Stripe, what refunds and disputes do to Premium, separate AI plan limits for free and Premium, and the features that aren't built yet. Apple Pay and Google Pay also need trying on a secure address.

## 14. Where things are in the code

| File | What it does |
|---|---|
| `src/config.ts`, `src/countries.ts` | Prices, countries and wording for money |
| `src/stripe.ts` | Connection to Stripe, and whether selling is safe |
| `src/billing.ts` | The saved record, sync, and who has Premium |
| `src/checkout.ts`, `public/pay.js` | Buying, and the pop-up |
| `src/icons.tsx`, `docs/design/premium-screens.html` | Icons and card logos, and the approved designs |
| `src/webhook.ts` | Updates from Stripe |
| `src/emails.ts` | The emails, and the job that sends them |
| `src/legal.ts` | Terms, privacy and refunds |
| `docs/setup-guide.md` | How to set everything up |
| `src/membership.ts` | Cancel, keep, and what Account shows |
| `src/switching.ts` | Switching plan |
| `src/saved-cards.ts` | Which cards are saved, and what each is called |
| `src/card.ts` | Adding, using and removing cards, and paying a bill with one |
| `src/premium-pages.tsx`, `src/account-pages.tsx` | The pages people see |
| `scripts/stripe-setup.ts` | Creates the product and prices in Stripe |
| `.superpowers/sdd/2026-12-29-premium-subscriptions/progress.md` | Build log: every decision, sandbox fact and leftover (not in git) |
