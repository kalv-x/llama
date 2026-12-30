# Decisions made while building Premium

Choices the plan didn't settle, in the order they were made. Each says what it costs if it turns out to be wrong. The letters match the build log.

## Setting up

| | Decision | If it's wrong |
|---|---|---|
| A | Tests can change settings, such as turning sales off | Some test code to redo |
| B | The number of retries when Stripe is slow can be set for each request | Trivial |
| C | Tests can never reach the internet | A few lines of test setup |
| D | The Stripe setup script is split in two, so it can be tested | One extra small file |
| E | The setup script refuses a live key unless told otherwise, and reports a different price instead of changing it | One extra option to type |
| F | Three small fixes to the scripts were made early, because you were about to run them | None left |

## Who has Premium

| | Decision | If it's wrong |
|---|---|---|
| G | A waiting change only counts as a plan switch if the price is different | Small |
| H | If someone has two subscriptions, Llama goes by the one that gives Premium | One rule to change |
| I | If Stripe fails while making a customer, that can be tried again within the hour | A stray empty customer in Stripe |
| J | Paused and resumed subscriptions are noticed too | A few lines |
| K | Three early fixes to the messages in the log | A few lines |
| DD | With two subscriptions that both give Premium, Llama goes by the one still renewing, so it can be cancelled | One rule to change |
| PP | Unpaid bills are looked up on the membership pages, not at every check with Stripe, to keep buying fast | An older bill is noticed later |

## Buying

| | Decision | If it's wrong |
|---|---|---|
| L | Two different plans pressed at once: neither goes ahead by mistake, and they're asked to try again. This reversed an earlier choice | One more press |
| M | "We're checking your payment" is its own message, because "You haven't been charged" could be untrue | One extra message |
| N | The message when payment can't open doesn't promise that nothing was charged | One sentence |
| O | That checking message clears by itself on a reload | Trivial |
| P | Coming back from Stripe keeps the chosen country, plan and trip | A longer web address |
| Q | The look of the pages was checked separately, so that nobody else needed your keys | None left |
| R | People without Premium are told how "to get Premium back", not "to keep" it | One phrase |
| S | If a price or trial changed since the page opened, they see it before paying | One message |
| X | If the public Stripe key is missing, buying uses Stripe's own page | One rule to change |
| Y | Two kinds of Stripe form were tried, then one kept. Llama's own form replaced it later | None left |
| Z | Two quick presses on Pay count as one | Trivial |
| II | Pressing Pay on an old page while sales are closed leads to the plain Premium page | A confusing minute |
| LL | Link, Apple Pay and Google Pay sit below the card | The order can be swapped |

## Account, cancelling and switching

| | Decision | If it's wrong |
|---|---|---|
| T, U | Some links and code moved to the new Account page earlier than planned | None left |
| V | Cancelling and billing are only on Account, not on the Premium page | One link to add |
| W | The trial button sits right under the plans | Trivial |
| AA | Cancelling while a bill is unpaid ends Premium that day, and the page says so | One rule and one sentence |
| BB | Cancelling ends every subscription someone has, so "You won't be charged again" is true | One rule |
| CC | Three fixes to what the cancel page promises were made at once. A far-off end date set by hand was left, and has been fixed since | None left |
| EE | Any unpaid bill blocks a switch, not only the latest | One rule |
| FF | Switching charges the amount shown or less. If it would be more, even by a cent, they're asked again | An extra page now and then |
| GG | Being charged less than shown isn't logged | One line |
| HH | A typing mistake in the setting that closes sales closes them | Sales closed by a typo, with a note in the log |
| JJ | An old "card changed" link is spotted by looking for a newer one | An old card could return |
| KK | A card isn't used if someone closes the page before Stripe sends them back | They add it again |

## Emails, legal pages and guide

| | Decision | If it's wrong |
|---|---|---|
| MM | Emails have a designed version and a plain one | A little more code |
| NN | Live keys can't sell while the legal text is a placeholder | One more thing to switch on at launch |
| OO | No page for moving time, only scripts. You asked for buttons since, and they're in the testing bar | None left |

## The final review, testing shortcuts and saved cards

| Decision | If it's wrong |
|---|---|
| The largest file wasn't split up | Harder to read |
| Stripe's own "one subscription per customer" setting isn't in the guide, because Llama checks this itself and it was never tried | One safety net fewer |
| All points the reviewer said to leave were left | Listed in the review |
| Noticing lost updates from Stripe was held back, because you put it off | A known gap until launch |
| Switching plan after a skip was fixed in the switch itself, not with testing code | An out-of-date page accepted within the same period |
| Stripe remembers who agreed to save a card, and Llama keeps no list | If a correction failed twice, someone could see their own card listed without ticking the box |
| After a skip, repeating a declined switch in the same period needs another skip first. The guide says so | Confusing while testing |
| The last four small fixes from the final review were made together with saved cards | None left |
| A card that wasn't saved stays at Stripe after it's replaced, and the privacy page says so | They'd have to ask for it to be removed |

## The online demo

| Decision | If it's wrong |
|---|---|
| The demo has its own settings file, address and database. A private rehearsal would be another copy, because people who signed in to the demo stay signed in | One more file to keep the same, which a test checks |
| The demo's pop-up leaves out Apple Pay and Google Pay, because they'd use a visitor's real card and could pass on their name and address. Stripe's own page, which few people reach, may still offer them | They still need trying somewhere private before launch. To be certain, turn both off in the sandbox while the demo is up |
| Trip plans on the demo are samples, so strangers can't spend your Anthropic money | The demo shows less of what Llama can do |
| The demo uses the same sandbox and the same secret key as your computer, because a second set is more for you to set up | Replacing that key means running `npm run demo:connect` again |
