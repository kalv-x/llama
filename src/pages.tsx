import type { Child } from "hono/jsx";
import type { User } from "./auth";
import { Band, Llama, Mark } from "./art";
import { COUNTRIES, FREE_PLANS_PER_MONTH, MAX_TRIP_DAYS, PLANS_PER_USER_PER_DAY, type PlanName, TRIAL_DAYS } from "./config";
import { money } from "./countries";
import { dateRange, dayMonth, daysLabel, eachDay, weekday } from "./dates";
import { EXAMPLE_PLACE, examplePlan } from "./example";
import { Included } from "./icons";
import { DayMap, googleMapsLink, stopsOf } from "./map";
import type { Plan, Stop } from "./planner";
import { type Feature, PREMIUM_FEATURES } from "./premium";
import type { Trip } from "./trips";

export type Site = {
  user: User | null; /** Whether sign-in codes are shown on screen. */ testSite: boolean;
  /** Whether this is the online demo, where all the money is pretend. */
  demo: boolean;
  /** Whether memberships work, so the site shows Premium and accounts. New sales may still be closed. */
  members: boolean;
  /** What the dark bar for testing offers. Null everywhere but on your own computer. */
  testing: { /** About how many seconds the skip to their next payment takes. Null if they aren't on a Stripe test clock. */ skipTime: number | null } | null;
};
export type TripInput = { to: string; start: string; end: string };

const tripName = (trip: Trip) => `${daysLabel(eachDay(trip.start, trip.end).length)} in ${trip.place}`;

export const SignOut = ({ user }: { user: User }) => (
  <form method="post" action="/logout"><button class="link" title={`Signed in as ${user.email}`}>Sign out</button></form>
);

/** Opens and closes by itself in every browser, by mouse or keyboard. With JavaScript there are more ways to close it. */
const AccountMenu = ({ user }: { user: User }) => (
  <details class="menu">
    <summary>Account</summary>
    <div><a href="/account">Account</a><SignOut user={user} /></div>
  </details>
);

/** `busy` is what public/app.js shows on it once it's pressed. */
const Shortcut = ({ to, busy = "One moment…", children }: { to: string; busy?: string; children: Child }) => (
  <button class="link" formaction={`/dev/${to}`} data-busy={busy}>{children}</button>
);

/** Shortcuts for testing, only ever on your own computer. */
const TestingBar = ({ signedIn, skipTime }: { signedIn: boolean; skipTime: number | null }) => (
  <form class="test-site testing" method="post" data-testing>
    <p>Testing on your computer</p>
    <div role="group" aria-labelledby="testing-become">
      <strong id="testing-become">Become</strong>
      <Shortcut to="new-customer">New customer</Shortcut>
      <Shortcut to="past-member">Past member</Shortcut>
      <Shortcut to="paying-member">Paying member (about 20 seconds)</Shortcut>
    </div>
    {signedIn && (
      <div role="group" aria-labelledby="testing-now">
        <strong id="testing-now">Now</strong>
        {skipTime !== null && <Shortcut to="next-payment" busy="Skipping…">Skip to the next payment (about {skipTime} seconds)</Shortcut>}
        <Shortcut to="end-subscription">End this subscription</Shortcut>
      </div>
    )}
    <a href="/dev/emails">See the emails</a>
  </form>
);

/** The card for pretend payments, from https://docs.stripe.com/testing */
export const TEST_CARD = "4242 4242 4242 4242";

const DemoNotice = ({ site }: { site: Site }) => (
  <div class="test-site testing">
    <p>
      <strong>This is a demo.</strong>
      {site.testSite && " Anyone can sign in as anyone here, so use a made-up email and don't save anything private."}
      {site.members && <> No real money moves. To try paying, use the test card <span class="card-number">{TEST_CARD}</span>.</>}
    </p>
    {site.members && (
      <form method="post" action="/demo/paying-member" data-testing>
        <button class="link" data-busy="One moment…">Become a paying member</button>
      </form>
    )}
  </div>
);

export function Layout({ site, title, children, wide, popup }: {
  site: Site; title: string; children?: Child; wide?: boolean;
  /** Something to pay with, which public/pay.js opens over the page. */
  popup?: Child;
}) {
  return (
    <html lang="en-AU">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title}</title>
        <meta name="description" content="Say where you're going and when. Llama writes a day-by-day trip plan you can edit." />
        <meta name="theme-color" content="#f9be1a" />
        <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
        <link rel="preload" href="/fonts/gabarito-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin="" />
        <link rel="stylesheet" href="/styles.css" />
        <script src="/app.js" defer></script>
        {popup && <script src="/pay.js" defer></script>}
      </head>
      <body>
        <a class="skip" href="#main">Skip to content</a>
        {site.demo ? <DemoNotice site={site} /> : site.testSite && (
          <p class="test-site">This is a test site. Anyone can sign in as anyone, so don't save anything private.</p>
        )}
        {site.testing && <TestingBar signedIn={site.user !== null} {...site.testing} />}
        <header class="top">
          <a class="logo" href="/"><Mark />Llama</a>
          <nav aria-label="Main">
            {site.members ? <a href="/premium">Premium</a> : <a href="/pricing">Pricing</a>}
            {site.user ? (
              <>
                <a href="/trips">My trips</a>
                {site.members ? <AccountMenu user={site.user} /> : <SignOut user={site.user} />}
              </>
            ) : <a href="/login">Sign in</a>}
          </nav>
        </header>
        <main id="main" class={wide ? "" : "page"}>{children}</main>
        <footer class="foot">
          <p>Plans are written by AI. Check opening hours and bookings before you go.</p>
          <nav aria-label="Legal"><a href="/terms">Terms</a><a href="/privacy">Privacy</a><a href="/refunds">Refunds</a></nav>
        </footer>
        {/* Not inside anything above, because those are all shut off while it's open. */}
        {popup}
      </body>
    </html>
  );
}

export const Problem = ({ children }: { children?: Child }) => <p class="problem" role="alert">{children}</p>;

function TripForm({ input, method, action, today, children }: {
  input: TripInput; method: "get" | "post"; action: string; today: string; children?: Child;
}) {
  return (
    <form class="trip-form" method={method} action={action} data-trip-form data-max-days={MAX_TRIP_DAYS}>
      <label class="where">Where are you going?
        <input name="to" value={input.to} required maxlength={100} placeholder="Kyoto" autocomplete="off" />
      </label>
      <label>First day
        <input type="date" name="start" value={input.start} min={today} required />
      </label>
      <label>Last day
        <input type="date" name="end" value={input.end} min={today} required />
      </label>
      {children ?? <button class="button">Plan my trip</button>}
    </form>
  );
}

function Days({ dates, plan, place, trip, premium }: {
  dates: string[]; plan: Plan; place: string; trip?: Trip; premium?: boolean;
}) {
  const part = (name: string, stop: Stop) => (
    <div class="part">
      <dt>{name}</dt>
      <dd>{stop.title || stop.detail ? <><strong>{stop.title}</strong> {stop.detail}</> : <span class="empty">Nothing planned</span>}</dd>
    </div>
  );
  return (
    <ol class="days">
      {plan.days.map((day, i) => (
        <li class="day">
          <div class="when"><span>{weekday(dates[i])}</span> <span class="date">{dayMonth(dates[i])}</span></div>
          <div class="what">
            <h3>{day.title || `Day ${i + 1}`}</h3>
            <dl>{part("Morning", day.morning)}{part("Afternoon", day.afternoon)}{part("Evening", day.evening)}</dl>
            {trip && (
              <p class="day-actions">
                <a href={`/trips/${trip.id}/days/${i + 1}`}>Edit day</a>
                {stopsOf(day).length > 0 && (premium
                  ? <a href={googleMapsLink(day, place)} target="_blank" rel="noreferrer">{PREMIUM_FEATURES.maps.name}</a>
                  : <Locked feature="maps" trip={trip} />)}
              </p>
            )}
          </div>
          <DayMap day={day} />
        </li>
      ))}
    </ol>
  );
}

/** A Premium feature as a free user sees it: visible, marked, and explained when clicked. */
const Locked = ({ feature, trip }: { feature: Exclude<Feature, "plans">; trip: Trip }) => (
  <a class="locked" href={`/premium?feature=${feature}&trip=${trip.id}`}>
    <span class="name">{PREMIUM_FEATURES[feature].name}</span> <span class="tag">Premium</span>
  </a>
);

export const LandingPage = ({ site, today, selling }: {
  site: Site; today: string;
  /** Whether someone new can buy Premium. */
  selling: boolean;
}) => (
  <Layout site={site} title="Llama: day-by-day trip plans" wide>
    <section class="hero">
      <div class="wrap">
        <h1>Say where and when. Llama plans the days.</h1>
        <p class="lead">Get a plan for every morning, afternoon and evening, then change anything you like.</p>
        <TripForm input={{ to: "", start: "", end: "" }} method="get" action="/new" today={today} />
      </div>
      <Band id="hero-band" />
    </section>
    <section class="wrap example">
      <h2>Sample itinerary: three days in Kyoto</h2>
      <Days dates={["2027-04-02", "2027-04-03", "2027-04-04"]} plan={examplePlan} place={EXAMPLE_PLACE} />
    </section>
    <section class="closing">
      <div class="wrap">
        <div>
          <h2>Plan more. <span>Take it all with you.</span></h2>
          <p class="lead">Premium gives you {PLANS_PER_USER_PER_DAY} AI plans a day, better routes, directions in Google Maps and your trip offline.{!site.members && " It's coming soon."}</p>
          {site.members
            ? <a class="button" href="/premium">{selling ? "Get Llama Premium" : "About Premium"}</a>
            : <a class="button" href="/pricing">See pricing</a>}
        </div>
        <Llama class="closing-llama" white />
      </div>
    </section>
  </Layout>
);

/** The one list on the page: what Premium adds to Free. What Free has is a note under it, so that the page starts with Premium. */
const WhatYouGet = () => (
  <div class="adds">
    <h2>Premium gives you everything in Free, plus</h2>
    <ul>
      {[`${PLANS_PER_USER_PER_DAY} AI plans a day`, PREMIUM_FEATURES.maps.name, PREMIUM_FEATURES.route.name, PREMIUM_FEATURES.offline.name]
        .map((name) => <li><Included />{name}</li>)}
    </ul>
    <p>Free includes unlimited trips with friends and {FREE_PLANS_PER_MONTH} AI plans a month.</p>
  </div>
);

/** A day of the sample trip on a phone, to show what Premium is like to use. Only for looks, so screen readers skip it. */
const PhonePicture = () => {
  const day = examplePlan.days[0];
  return (
    <div class="phone" aria-hidden="true">
      <div class="phone-screen">
        <p class="phone-day">Friday 2 April<strong>{day.title}</strong></p>
        <DayMap day={day} />
        <ol>
          {([["Morning", day.morning], ["Afternoon", day.afternoon], ["Evening", day.evening]] as const).map(([when, stop], i) => (
            <li><i>{i + 1}</i><span><strong>{stop.title}</strong>{when}</span></li>
          ))}
        </ol>
        <p class="phone-button">{PREMIUM_FEATURES.maps.name}</p>
        <p class="phone-saved">Saved on this phone</p>
      </div>
    </div>
  );
};

/** What Premium is, its price or whatever takes the place of that, and a picture of it in use. */
export const Pitch = ({ title, intro, after, children }: {
  /** Only where it isn't to sell Premium. */
  title?: string;
  /** What goes under the heading, and at the end. */
  intro?: Child; after?: Child; children: Child;
}) => (
  <div class="pitch">
    <div class="pitch-words">
      <h1>{title ?? <>Plan more. <span>Take it all with you.</span></>}</h1>
      {intro}
      <WhatYouGet />
      <div class="buy">{children}</div>
      {after}
    </div>
    <div class="pitch-picture"><PhonePicture /></div>
  </div>
);

/** The price of a plan in Australia, such as A$59, for the pages that say Premium is coming soon. */
const price = (plan: PlanName) => money(COUNTRIES.AU[plan], COUNTRIES.AU.currency);

/** What /pricing shows while Premium isn't sold. Once it is, /premium has the prices. */
export const PricingPage = ({ site }: { site: Site }) => (
  <Layout site={site} title="Pricing | Llama" wide>
    <Pitch after={<p><a href="/new">Plan a trip on Free</a></p>}>
      <div class="cost"><p><strong>{price("yearly")}</strong> a year</p><p>Or {price("monthly")} a month</p></div>
      <p>Premium is coming soon, with a {TRIAL_DAYS}-day free trial.</p>
    </Pitch>
  </Layout>
);

/** Explains the locked feature that someone came from. */
export const FeaturePitch = ({ feature }: { feature: Feature }) => (
  <p class="lead">
    {feature !== "plans" && <><strong>{PREMIUM_FEATURES[feature].name}</strong> are part of Premium. </>}{PREMIUM_FEATURES[feature].pitch}
  </p>
);

/** What /premium shows while Premium isn't sold. */
export const ComingSoonPage = ({ site, feature, trip }: { site: Site; feature?: Feature; trip?: Trip }) => (
  <Layout site={site} title="Premium is coming soon | Llama">
    <div class="soon-page">
      <h1>Premium is coming soon</h1>
      {feature && <FeaturePitch feature={feature} />}
      <p>
        Premium will be {price("monthly")} a month or {price("yearly")} a year, starting with a {TRIAL_DAYS}-day free
        trial. You'll get {PLANS_PER_USER_PER_DAY} AI plans a day, directions in Google Maps, optimised routes and offline trips.
      </p>
      <p class="actions">
        {trip
          ? <a class="button" href={`/trips/${trip.id}`}>Back to {trip.place}</a>
          : <a class="button" href={site.user ? "/trips" : "/new"}>{site.user ? "My trips" : "Plan a trip"}</a>}
        <a href="/pricing">Compare Free and Premium</a>
      </p>
    </div>
    <Band id="soon-band" />
  </Layout>
);

export const LoginPage = ({ site, next, email = "", problem }: {
  site: Site; next: string; email?: string; problem?: string;
}) => (
  <Layout site={site} title="Sign in | Llama">
    <div class="narrow">
      <h1>Sign in with your email</h1>
      <p>{site.demo && site.testSite ? "Keep this made-up email or invent another. To come back to your account later, sign in with the same one."
        : site.testSite ? "Any email works on this test site. Change it to sign in as someone else."
        : "We'll send you a 6-digit code. If you're new, this creates your account."}</p>
      {problem && <Problem>{problem}</Problem>}
      <form class="stack" method="post" action="/login">
        <input type="hidden" name="next" value={next} />
        <label>Email
          <input type="email" name="email" value={email} required maxlength={254} autocomplete="email" autofocus />
        </label>
        <button class="button">{site.testSite ? "Continue" : "Send code"}</button>
      </form>
    </div>
  </Layout>
);

export const CodePage = ({ site, next, email, code, problem }: {
  site: Site; next: string; email: string; code?: string; problem?: string;
}) => (
  <Layout site={site} title="Enter your code | Llama">
    <div class="narrow">
      <h1>Enter your code</h1>
      {code
        ? <p>This is a test site, so no email was sent and the code is filled in for you.</p>
        : <p>We sent a code to {email}. It works for 10 minutes.</p>}
      {problem && <Problem>{problem}</Problem>}
      <form class="stack" method="post" action="/login/code">
        <input type="hidden" name="next" value={next} />
        <input type="hidden" name="email" value={email} />
        <label>6-digit code
          <input class="code" name="code" value={code} required inputmode="numeric" autocomplete="one-time-code" pattern="\s*(\d\s*){6}" title="6 digits" maxlength={12} autofocus />
        </label>
        <button class="button">Sign in</button>
      </form>
      <p><a href={`/login?next=${encodeURIComponent(next)}`}>Use another email or get a new code</a></p>
    </div>
  </Layout>
);

export const NewTripPage = ({ site, input, problem, today, left, resets }: {
  site: Site; input: TripInput; problem?: string; today: string;
  /** AI plans left this month, or null for no monthly limit. */
  left: number | null; resets: string;
}) => (
  <Layout site={site} title="Plan a trip | Llama">
    <div data-planning-hide>
      <h1>Plan a trip</h1>
      {left === 0
        ? <p>You've used this month's {FREE_PLANS_PER_MONTH} AI plans. You get more on {dayMonth(resets)}. Until then, start with a blank trip, or <a href="/premium?feature=plans">see Premium</a>.</p>
        : <p>Trips can be up to {MAX_TRIP_DAYS} days. An AI plan can take a minute or two to write.</p>}
      {problem && <Problem>{problem}</Problem>}
      <TripForm input={input} method="post" action="/new" today={today}>
        <div class="choices">
          {left !== 0 && <button class="button">Plan it with AI</button>}
          <button class={left === 0 ? "button" : "button quiet"} name="blank" value="1">Start with a blank trip</button>
          {left !== null && left > 0 && <span>{left} of {FREE_PLANS_PER_MONTH} AI plans left this month</span>}
        </div>
      </TripForm>
    </div>
    <div class="planning" data-planning hidden role="status">
      <h1>Planning <span data-planning-place>your trip</span></h1>
      <p>This can take a minute or two. Keep this page open.</p>
      <div class="walk"><Llama /></div>
    </div>
  </Layout>
);

const DeleteForm = ({ trip }: { trip: Trip }) => (
  <form method="post" action={`/trips/${trip.id}/delete`} data-confirm={`Delete ${tripName(trip)}? You can't undo this.`}>
    <button class="link">Delete</button>
  </form>
);

export const TripsPage = ({ site, all }: { site: Site; all: Trip[] }) => (
  <Layout site={site} title="My trips | Llama">
    <div class="heading-row">
      <h1>My trips</h1>
      <a class="button" href="/new">Plan a trip</a>
    </div>
    {all.length > 0 ? (
      <ul class="trip-list">
        {all.map((trip) => (
          <li>
            <a href={`/trips/${trip.id}`}>{tripName(trip)}</a>
            <span>{dateRange(trip.start, trip.end)}</span>
            <DeleteForm trip={trip} />
          </li>
        ))}
      </ul>
    ) : (
      <>
        <p>No trips yet. Plan your first one, or look around with an example.</p>
        <form method="post" action="/trips/example"><button class="button quiet">Add an example trip</button></form>
      </>
    )}
  </Layout>
);

export const TripPage = ({ site, trip, premium }: { site: Site; trip: Trip; premium: boolean }) => (
  <Layout site={site} title={`${tripName(trip)} | Llama`}>
    <div class="heading-row">
      <div>
        <h1>{tripName(trip)}</h1>
        <p class="dates">{dateRange(trip.start, trip.end)}</p>
      </div>
      <DeleteForm trip={trip} />
    </div>
    {trip.plan.overview && <p class="lead">{trip.plan.overview}</p>}
    <div class="tools">
      <a href={`/trips/${trip.id}/invite`}>Invite friends</a>
      {(["route", "offline"] as const).map((feature) => (premium
        ? <a href={`/trips/${trip.id}/${feature}`}>{PREMIUM_FEATURES[feature].name}</a>
        : <Locked feature={feature} trip={trip} />))}
    </div>
    <Days dates={eachDay(trip.start, trip.end)} plan={trip.plan} place={trip.place} trip={trip} premium={premium} />
    {trip.plan.tips.length > 0 && (
      <section class="tips">
        <h2>Before you go</h2>
        <ul>{trip.plan.tips.map((tip) => <li>{tip}</li>)}</ul>
      </section>
    )}
  </Layout>
);

export const EditDayPage = ({ site, trip, index }: { site: Site; trip: Trip; index: number }) => {
  const day = trip.plan.days[index], date = eachDay(trip.start, trip.end)[index];
  return (
    <Layout site={site} title="Edit day | Llama">
      <h1>{weekday(date)} {dayMonth(date)}</h1>
      <form class="stack edit" method="post">
        <label>Name for the day <input name="title" value={day.title} maxlength={80} /></label>
        {(["morning", "afternoon", "evening"] as const).map((part) => (
          <fieldset>
            <legend>{part[0].toUpperCase() + part.slice(1)}</legend>
            <label>Place <input name={`${part}_title`} value={day[part].title} maxlength={80} /></label>
            <label>Notes <input name={`${part}_detail`} value={day[part].detail} maxlength={300} /></label>
          </fieldset>
        ))}
        <p class="actions"><button class="button">Save day</button><a href={`/trips/${trip.id}`}>Cancel</a></p>
      </form>
    </Layout>
  );
};

/** Stands in for a feature that this prototype doesn't build. */
export const PlaceholderPage = ({ site, trip, title, children }: {
  site: Site; trip: Trip; title: string; children?: Child;
}) => (
  <Layout site={site} title={`${title} | Llama`}>
    <h1>{title}</h1>
    <p class="lead">{children}</p>
    <p class="placeholder">This feature isn't built yet.</p>
    <p><a class="button" href={`/trips/${trip.id}`}>Back to {trip.place}</a></p>
  </Layout>
);

export const MessagePage = ({ site, title, children }: { site: Site; title: string; children?: Child }) => (
  <Layout site={site} title={`${title} | Llama`}>
    <h1>{title}</h1>
    <p>{children}</p>
    <p><a href={site.user ? "/trips" : "/"}>{site.user ? "Go to My trips" : "Go to the home page"}</a></p>
  </Layout>
);
