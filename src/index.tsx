import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { secureHeaders } from "hono/secure-headers";
import { AccountPage, CancelPage, NoSwitchPage, SwitchPage } from "./account-pages";
import { checkCode, cleanEmail, endSession, sendCode, startSession, type User, userFromToken } from "./auth";
import { getBilling, givesPremium } from "./billing";
import { agreeToSave, finishCardChange, removeCard, startCardChange, useCard } from "./card";
import { finishCheckout, startCheckout } from "./checkout";
import { DAY, type Env, isDemo, isDev, MAX_TRIP_DAYS, MINUTE, SESSION_LIFETIME, showsCodes } from "./config";
import { isCountry, isPlan, visitorCountry } from "./countries";
import { eachDay, isoDate, parseDate } from "./dates";
import { endForTesting, isProblem, type Made, makeDemoMember, makePastMember, makePayingMember, type Problem, PROBLEMS, skipTime, skipToNextPayment } from "./dev";
import { EmailsPage, forFrame, previewEmails } from "./dev-emails";
import { runEmailJob } from "./emails";
import { EXAMPLE_PLACE, examplePlan } from "./example";
import { LEGAL, type LegalName } from "./legal";
import { LegalTextPage } from "./legal-pages";
import {
  cancelMembership, type ChangeResult, chargesAreOver, isChangeResult, keepMembership, latestBilling, membershipDetails,
  previewCancel, refreshBilling, sayChange, switchPayment, startLimit,
} from "./membership";
import {
  CodePage, ComingSoonPage, EditDayPage, LandingPage, LoginPage, MessagePage, NewTripPage, PlaceholderPage, PricingPage,
  type Site, type TripInput, TripPage, TripsPage,
} from "./pages";
import { blankPlan, makePlan } from "./planner";
import { hasPremium, isFeature, PREMIUM_FEATURES, premiumPath, premiumState } from "./premium";
import { OtherAccountPage, PremiumPage, SoonPage, WelcomePage } from "./premium-pages";
import { titleFromTag } from "./saved-cards";
import { errorForLog, isLive, membersOn, publishableKey, SANDBOX_ONLINE, sandboxOnline, salesOn, salesProblem } from "./stripe";
import { keepPlan, quoteSwitch, switchPlan } from "./switching";
import { addTrip, claimPlan, deleteTrip, getTrip, isTripId, listTrips, plansLeft, plansReset, refundPlan, saveDay, type Trip } from "./trips";
import { handleWebhook } from "./webhook";

type App = {
  Bindings: Env;
  Variables: {
    user: User | null;
    /** What the answer is, if it needs other headers than usual. */
    shows?: "stripe-form" | "email";
    /** Only on your own computer: about how many seconds the skip to their next payment takes. Null if they can't skip. */
    skipTime?: number | null;
  };
};
type Ctx = Context<App>;

const app = new Hono<App>();
const COOKIE = "llama_session";
/** Filled in for you when signing in on a test site. */
const TEST_EMAIL = "mia@example.com";

type StripeSources = Record<"scriptSrc" | "frameSrc" | "connectSrc" | "imgSrc", string[]>;
const headers = (stripe?: StripeSources) => secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"], objectSrc: ["'none'"], baseUri: ["'none'"], frameAncestors: ["'none'"],
    // Some browsers also check where a form's answer redirects to.
    formAction: ["'self'", "https://checkout.stripe.com", "https://invoice.stripe.com"],
    ...stripe,
  },
  referrerPolicy: "strict-origin-when-cross-origin",
  // Google Pay and Link open windows that need to reach the page they came from.
  crossOriginOpenerPolicy: stripe ? "same-origin-allow-popups" : "same-origin",
});
const usualHeaders = headers();

// Everything Stripe's security guide lists for its form and for Link: https://docs.stripe.com/security/guide
const STRIPE_JS = ["https://js.stripe.com", "https://*.js.stripe.com"], LINK = ["https://link.com", "https://*.link.com"];
const headersWithStripe = headers({
  scriptSrc: ["'self'", ...STRIPE_JS],
  frameSrc: [...STRIPE_JS, "https://hooks.stripe.com", ...LINK],
  connectSrc: ["'self'", "https://api.stripe.com", ...LINK],
  imgSrc: ["'self'", "https://*.link.com"],
});

// An email has its styles written on it, so it's kept apart from Llama's pages: it can't run or fetch anything, and has no
// access to the site it came from. Its button may open a new tab.
const headersForEmail = secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'none'"], styleSrc: ["'unsafe-inline'"], baseUri: ["'none'"], formAction: ["'none'"], frameAncestors: ["'self'"],
    sandbox: ["allow-popups", "allow-popups-to-escape-sandbox"],
  },
});

app.use(async (c, next) => {
  if (sandboxOnline(c.env)) console.warn(SANDBOX_ONLINE);
  await next();
  // A search result would lead strangers to it, without whoever is showing it.
  if (isDemo(c.env)) c.header("X-Robots-Tag", "noindex");
  // Chosen now, because only the page itself knows what it shows.
  const shows = c.get("shows");
  await (shows === "stripe-form" ? headersWithStripe : shows === "email" ? headersForEmail : usualHeaders)(c, async () => {});
});

app.use(async (c, next) => {
  // Stripe sends this from its own servers with no session, and its signature is checked instead.
  if (c.req.method === "POST" && c.req.path === "/stripe/webhook") return next();
  // Forms may only be sent from this site's own pages.
  if (c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.header("origin") !== new URL(c.req.url).origin) {
    return c.text("This form was sent from another site.", 403);
  }
  const user = await userFromToken(c.env, getCookie(c, COOKIE));
  c.set("user", user);
  if (user && isDev(c.env)) c.set("skipTime", await skipTime(c.env, user));
  c.header("Cache-Control", "private, no-store");
  await next();
});

const site = (c: Ctx): Site => ({
  user: c.get("user") ?? null, testSite: showsCodes(c.env), demo: isDemo(c.env), members: membersOn(c.env),
  testing: isDev(c.env) && membersOn(c.env) ? { skipTime: c.get("skipTime") ?? null } : null,
});
// Yesterday in UTC, so that "today" is accepted in every time zone.
const earliest = () => isoDate(Date.now() - DAY);

/** An address nobody else has, and that no email can reach. */
const madeUpEmail = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}@example.com`;

/**
 * What to suggest where any address works. Visitors to the demo each get their own, because with the same one they'd all
 * share an account.
 */
const suggestedEmail = (env: Env) => (!showsCodes(env) ? "" : isDemo(env) ? madeUpEmail("visitor") : TEST_EMAIL);

/** Only ever send people to a page on this site after they sign in. */
const safeNext = (value: string | undefined) => (value && /^\/(?![/\\])[^\\\s]*$/.test(value) ? value : "/trips");

/**
 * Whether it was sent by a script on the page, which needs an answer it can read. Forms list other types too, so
 * nobody else is shown JSON.
 */
const fromScript = (c: Ctx) => c.req.method === "POST" && c.req.header("accept") === "application/json";

/** Sends someone to a page: by a redirect, or by telling the script that asked. */
const goTo = (c: Ctx, path: string) => (fromScript(c) ? c.json({ redirect: path }) : c.redirect(path, 303));

/** Keeps something going after the answer has been sent. */
const afterwards = (c: Ctx) => (work: Promise<void>) => c.executionCtx.waitUntil(work);

async function field(c: Ctx, name: string): Promise<string> {
  const value = (await c.req.parseBody())[name];
  return typeof value === "string" ? value : "";
}

const page = (c: Ctx, content: unknown, status: 200 | 400 | 403 | 404 | 422 | 429 | 500 | 503 = 200) =>
  c.html(`<!DOCTYPE html>${content}`, status);

app.get("/", (c) => page(c, <LandingPage site={site(c)} today={earliest()} selling={salesOn(c.env)} />));

app.get("/:name{terms|privacy|refunds}", (c) =>
  page(c, <LegalTextPage site={site(c)} page={LEGAL[c.req.param("name") as LegalName]} />));

/** The country to show prices for, or null where Premium isn't sold. */
const countryFor = (c: Ctx) => visitorCountry(c.req.query("country"), c.req.header("cf-ipcountry"));

// Once Premium is sold, one page is about it, with the prices while it can be bought.
app.get("/pricing", (c) => (membersOn(c.env)
  ? c.redirect(`/premium${new URL(c.req.url).search}`)
  : page(c, <PricingPage site={site(c)} />)));

/** What someone has chosen, as far as the address says so. Anything unknown is left out. */
function chosen(c: Ctx) {
  const { plan, feature, trip } = c.req.query();
  return {
    plan: isPlan(plan) ? plan : undefined, feature: isFeature(feature) ? feature : undefined,
    // Whose trip it is can only be checked once they have signed in, so until then it's just carried along.
    trip: isTripId(trip) ? trip : undefined,
  };
}

/** The key for a page about to show Stripe's form, which it lets onto the page. Without one, Stripe's own page is used. */
function keyForPopup(c: Ctx): string | undefined {
  const key = publishableKey(c.env);
  if (key) c.set("shows", "stripe-form");
  else console.warn("STRIPE_PUBLISHABLE_KEY isn't set or isn't the right one, so people use Stripe's page instead of a pop-up.");
  return key;
}

app.get("/premium", async (c) => {
  const user = c.get("user"), choices = chosen(c);
  const trip = (user && choices.trip ? await getTrip(c.env, user.id, choices.trip) : null) ?? undefined;
  if (!membersOn(c.env)) return page(c, <ComingSoonPage site={site(c)} trip={trip} feature={choices.feature} />);

  const problem = c.req.query("problem");
  // If this can't be read the page fails, because a subscriber mustn't be shown an offer. An earlier payment that was
  // still being checked may have gone through by now, so then Stripe is asked.
  const billing = user && await (problem === "checking" ? latestBilling(c.env, user) : getBilling(c.env, user.id));
  const country = countryFor(c);
  // Members see their usual page whether or not anyone new can buy.
  const offer = premiumState(billing).kind === "offer";
  const closed = offer && !salesOn(c.env);
  if (closed) {
    const why = salesProblem(c.env);
    if (why) console.error(`New sales are closed: ${why}`);
  }
  // Only someone who can pay here is shown the pop-up, and only then may Stripe's form be on the page.
  const canPay = user && country && offer && !closed;
  const popupKey = canPay ? keyForPopup(c) : undefined;
  return page(c, (
    <PremiumPage
      site={site(c)} billing={billing} trip={trip} problem={problem} country={country} popupKey={popupKey} closed={closed}
      choices={user ? { ...choices, trip: trip?.id } : choices}
    />
  ));
});

app.post("/stripe/webhook", async (c) => handleWebhook(c.env, await c.req.text(), c.req.header("stripe-signature"), afterwards(c)));

app.get("/login", (c) => {
  const next = safeNext(c.req.query("next"));
  return c.get("user") ? c.redirect(next) : page(c, <LoginPage site={site(c)} next={next} email={suggestedEmail(c.env)} />);
});

app.post("/login", async (c) => {
  const next = safeNext(await field(c, "next"));
  const typed = await field(c, "email");
  const email = cleanEmail(typed);
  if (!email) {
    return page(c, <LoginPage site={site(c)} next={next} email={typed} problem="Enter a full email address, like mia@example.com." />, 400);
  }
  const result = await sendCode(c.env, email, c.req.header("cf-connecting-ip") ?? "unknown");
  return result.ok
    ? page(c, <CodePage site={site(c)} next={next} email={email} code={result.code} />)
    : page(c, <LoginPage site={site(c)} next={next} email={email} problem={result.message} />, 400);
});

const keepSession = (c: Ctx, token: string) => setCookie(c, COOKIE, token, {
  httpOnly: true, sameSite: "Lax", path: "/", maxAge: SESSION_LIFETIME / 1000,
  secure: new URL(c.req.url).protocol === "https:",
});

app.post("/login/code", async (c) => {
  const next = safeNext(await field(c, "next"));
  const email = cleanEmail(await field(c, "email"));
  if (!email) return c.redirect("/login", 303);
  const token = await checkCode(c.env, email, (await field(c, "code")).replace(/\s/g, ""));
  if (!token) {
    return page(c, <CodePage site={site(c)} next={next} email={email} problem="That code is wrong or has expired. Check it, or get a new one." />, 400);
  }
  keepSession(c, token);
  return c.redirect(next, 303);
});

// Only on your own computer: becomes someone who has never subscribed, to try buying Premium again.
app.post("/dev/new-customer", async (c) => {
  if (!isDev(c.env)) return c.notFound();
  await endSession(c.env, getCookie(c, COOKIE));
  keepSession(c, await startSession(c.env, madeUpEmail("test")));
  return c.redirect("/premium", 303);
});

/** Where a shortcut leads: to a page, or to what went wrong. */
const afterShortcut = (c: Ctx, problem: Problem | null, path: string) => c.redirect(problem ? `/dev/problem?why=${problem}` : path, 303);

/** Signs in as someone a shortcut has made. If it made nobody, whoever is here stays signed in. */
async function becomeThem(c: Ctx, { token, problem }: Made, path: string) {
  if (token) {
    await endSession(c.env, getCookie(c, COOKIE));
    keepSession(c, token);
  }
  return afterShortcut(c, problem, token ? path : "/premium");
}

// Only on your own computer: becomes someone whose free trial is over, to try paying straight away.
app.post("/dev/past-member", async (c) => (isDev(c.env) ? becomeThem(c, await makePastMember(c.env), "/premium") : c.notFound()));

// Only on your own computer: becomes someone who has paid once, on a clock that can be moved.
app.post("/dev/paying-member", async (c) => (isDev(c.env) ? becomeThem(c, await makePayingMember(c.env), "/account") : c.notFound()));

// Only on your own computer: moves that person's clock on, to see one payment after another.
app.post("/dev/next-payment", async (c) => {
  if (!isDev(c.env)) return c.notFound();
  const user = c.get("user");
  return afterShortcut(c, user && await skipToNextPayment(c.env, user), membersOn(c.env) ? "/account" : "/premium");
});

// Only on your own computer: ends the current subscription, to try coming back as the same person.
app.post("/dev/end-subscription", async (c) => {
  if (!isDev(c.env)) return c.notFound();
  const user = c.get("user");
  return afterShortcut(c, user && await endForTesting(c.env, user), "/premium");
});

// Only on the demo: becomes someone who has already paid, to look around Premium without buying it.
app.post("/demo/paying-member", async (c) => {
  if (!isDemo(c.env)) return c.notFound();
  const { token, problem } = await makeDemoMember(c.env);
  // The Account page asks Stripe again, in case it couldn't say just now.
  if (token) return becomeThem(c, { token, problem: null }, problem ? "/account?updated=1" : "/account");
  return page(c, (
    <MessagePage site={site(c)} title="That didn't work">Stripe couldn't be reached, so nothing has changed. Try again in a minute.</MessagePage>
  ), 503);
});

app.get("/dev/problem", (c) => {
  const why = c.req.query("why");
  if (!isDev(c.env) || !isProblem(why)) return c.notFound();
  const { title, text } = PROBLEMS[why];
  return page(c, (
    <MessagePage site={site(c)} title={title}>
      {text}{why === "slow" && <> <a href="/account?updated=1">Open your account</a></>}
    </MessagePage>
  ));
});

/** Only on your own computer, and never beside a live key: every email Llama sends, without sending any. */
const emailsToSee = async (c: Ctx) => {
  if (!isDev(c.env) || isLive(c.env)) return null;
  const user = c.get("user");
  return previewEmails(c.env, user && await getBilling(c.env, user.id), Date.now());
};

app.get("/dev/emails", async (c) => {
  const found = await emailsToSee(c);
  return found ? page(c, <EmailsPage site={site(c)} {...found} />) : c.notFound();
});

/** One email on its own, for its frame on the page above. */
app.get("/dev/emails/:name", async (c) => {
  const email = (await emailsToSee(c))?.emails.find((e) => e.name === c.req.param("name"));
  if (!email) return c.notFound();
  c.set("shows", "email");
  return email.html ? c.html(forFrame(email.html)) : c.text(email.text);
});

app.post("/logout", async (c) => {
  await endSession(c.env, getCookie(c, COOKIE));
  deleteCookie(c, COOKIE, { path: "/" });
  return c.redirect("/", 303);
});

// Everything below needs an account.
const signedIn = async (c: Ctx, next: () => Promise<void>) => {
  if (c.get("user")) return next();
  const url = new URL(c.req.url);
  const back = c.req.method === "GET" ? url.pathname + url.search
    : url.pathname === "/account/cancel" ? url.pathname
    : url.pathname.startsWith("/account/") ? "/account"
    : url.pathname.startsWith("/premium/") ? "/premium" : "/trips";
  return goTo(c, `/login?next=${encodeURIComponent(back)}`);
};
app.use("/new", signedIn);
app.use("/trips", signedIn);
app.use("/trips/*", signedIn);

/** Hides the pages about memberships where there can't be any. */
const whenMembers = async (c: Ctx, next: () => Promise<void>) => (membersOn(c.env) ? next() : c.notFound());

/** For the ways to start paying. While new sales are closed, they lead to the page that says so. */
const whenSelling = async (c: Ctx, next: () => Promise<void>) => {
  if (!membersOn(c.env)) return c.notFound();
  return salesOn(c.env) ? next() : goTo(c, "/premium");
};

/** The button for someone signed out: they sign in, then come back to what they chose. */
app.get("/premium/start", whenSelling, (c) => {
  const country = c.req.query("country");
  const next = premiumPath({ country: isCountry(country) ? country : undefined, ...chosen(c), pay: "1" });
  return c.redirect(`/login?next=${encodeURIComponent(next)}`);
});

app.get("/account", whenMembers, signedIn, async (c) => {
  const user = c.get("user")!, { change, at, updated, card } = c.req.query();
  // If this can't be read the page fails, because a subscriber mustn't be told that they have nothing.
  const stored = await getBilling(c.env, user.id);
  // They may have just changed something here, or paid a failed bill on its page at Stripe, before the webhook arrives.
  // And someone who has cancelled is only told that they won't be charged if Stripe says that nothing else is running.
  const changed = isChangeResult(change), refresh = changed || updated === "1" || ["failed", "ending"].includes(premiumState(stored).kind);
  // After a change there's no limit to how long Stripe is waited for, because only it can say how that went. The card and
  // receipts have their own limit then. Otherwise the whole page has one, and shows what was saved once that's over.
  const limit = changed ? undefined : startLimit();
  const latest = refresh ? await refreshBilling(c.env, user, limit) : { billing: stored, live: null };
  const { billing } = latest, reading = billing ? membershipDetails(c.env, billing, limit) : undefined;
  // Asked for at the same time. Any result about yearly can turn out to be a switch that worked.
  const [details, payment] = await Promise.all([
    reading, reading && change?.endsWith("-yearly") ? switchPayment(c.env, latest, reading, limit) : null,
  ]);
  const { say, showRow } = isChangeResult(change) ? sayChange(change, latest, details, card) : { say: null, showRow: true };
  const removed = titleFromTag(card);
  // Not from an old address, such as a page opened again. It's compared this way so that no time at all counts as old.
  const justCancelled = say === "cancelled" && Math.abs(Date.now() - Number(at ?? NaN)) < MINUTE;
  // Only someone with a membership can change their card, whether or not anyone new can buy.
  const popupKey = showRow && premiumState(billing).kind !== "offer" ? keyForPopup(c) : undefined;
  return page(c, (
    <AccountPage
      site={site(c)} user={user} billing={billing} change={say === "card-removed" && !removed ? null : say} showRow={showRow} selling={salesOn(c.env)} popupKey={popupKey}
      removed={removed} payment={payment} details={details} chargesOver={chargesAreOver(latest, details, justCancelled)}
    />
  ));
});

const afterChange = (c: Ctx, result: ChangeResult) => c.redirect(`/account?change=${result}`, 303);

app.get("/account/cancel", whenMembers, signedIn, async (c) => {
  const preview = await previewCancel(c.env, c.get("user")!);
  if (preview === "failed") return afterChange(c, "not-cancelled");
  if (preview === "nothing") return c.redirect("/account", 303);
  return page(c, <CancelPage site={site(c)} {...preview} changed={c.req.query("changed") === "1"} />);
});

app.post("/account/cancel", whenMembers, signedIn, async (c) => {
  const result = await cancelMembership(c.env, c.get("user")!, await field(c, "shown"));
  if (result === "different") return c.redirect("/account/cancel?changed=1", 303);
  if (result === "done") return c.redirect(`/account?change=cancelled&at=${Date.now()}`, 303);
  return afterChange(c, ({
    nothing: "unchanged", failed: "not-cancelled", unknown: "cancel-unknown", partly: "partly-cancelled",
    "switch-removed": "switch-removed",
  } as const)[result]);
});

app.post("/account/keep", whenMembers, signedIn, async (c) => {
  const result = await keepMembership(c.env, c.get("user")!);
  return afterChange(c, ({ done: "kept", nothing: "unchanged", failed: "not-kept", unknown: "keep-unknown" } as const)[result]);
});

app.get("/account/switch", whenMembers, signedIn, async (c) => {
  const to = c.req.query("to");
  if (!isPlan(to)) return c.redirect("/account", 303);
  const found = await quoteSwitch(c.env, c.get("user")!, to);
  if (found === "failed") return afterChange(c, `not-switched-${to}`);
  if (found === "nothing") return c.redirect("/account", 303);
  if (found === "due") {
    // Read in the same way as for the Account page, so that both say the same.
    const billing = await ifReadable(getBilling(c.env, c.get("user")!.id));
    const owes = billing && (await membershipDetails(c.env, billing))?.owed;
    return page(c, <NoSwitchPage site={site(c)} why={owes ? "owing" : "due"} />);
  }
  if (typeof found === "string") return page(c, <NoSwitchPage site={site(c)} why={found} />);
  return page(c, <SwitchPage site={site(c)} {...found} changed={c.req.query("changed") === "1"} />);
});

app.post("/account/switch", whenMembers, signedIn, async (c) => {
  const to = await field(c, "to");
  if (!isPlan(to)) return c.redirect("/account", 303);
  // Nothing at all must not count as 0, which is a real amount here.
  const number = async (name: string) => Number((await field(c, name)).match(/^\d+$/)?.[0] ?? NaN);
  const result = await switchPlan(c.env, c.get("user")!, {
    to, at: await number("at"), dueNow: await number("dueNow"), amount: await number("amount"),
  });
  // The page itself says why, or shows what applies now.
  if (result === "changed") return c.redirect(`/account/switch?to=${to}&changed=1`, 303);
  if (result === "due" || result === "several") return c.redirect(`/account/switch?to=${to}`, 303);
  return afterChange(c, ({
    done: `switched-${to}`, nothing: "unchanged", failed: `not-switched-${to}`, unknown: `switch-unknown-${to}`,
    declined: "declined", "no-card": "no-card", approve: "approve", ending: "set-to-end",
  } as const)[result]);
});

app.post("/account/keep-yearly", whenMembers, signedIn, async (c) => {
  const result = await keepPlan(c.env, c.get("user")!);
  return afterChange(c, ({ done: "kept-plan", nothing: "unchanged", failed: "not-kept-plan", unknown: "keep-plan-unknown" } as const)[result]);
});

app.post("/account/card", whenMembers, signedIn, async (c) => {
  const started = await startCardChange(c.env, c.get("user")!, {
    origin: new URL(c.req.url).origin, inPage: fromScript(c), owed: await field(c, "owed"),
    later: afterwards(c),
  });
  if ("clientSecret" in started) return c.json(started);
  if ("url" in started) return c.redirect(started.url, 303);
  return goTo(c, `/account?change=${started.problem === "changed" ? "card-amount-changed" : "card-not-opened"}`);
});

/** What is shown once a card has been put to use, or couldn't be. */
function afterCard(c: Ctx, result: Exclude<Awaited<ReturnType<typeof finishCardChange | typeof useCard>>, "unknown">) {
  if (result === "open") return c.redirect("/account", 303);
  if (typeof result === "object") return c.redirect(result.approve, 303);
  return afterChange(c, ({
    done: "card-changed", paid: "card-paid", partly: "card-partly-paid", declined: "card-declined", replaced: "card-replaced",
    later: "card-unknown", changed: "card-amount-changed", unusable: "card-unusable", failed: "card-not-changed",
  } as const)[result]);
}

/** Where Stripe sends someone who has entered a new card. */
app.get("/account/card/done", whenMembers, signedIn, async (c) => {
  const result = await finishCardChange(c.env, c.get("user")!, c.req.query("session_id") ?? "");
  return result === "unknown" ? c.notFound() : afterCard(c, result);
});

/** Only sent by public/pay.js, just before it sends Stripe the card. It goes by what this says was noted. */
app.post("/account/card/agree", whenMembers, signedIn, async (c) => {
  const save = await field(c, "save") === "1";
  const result = await agreeToSave(c.env, c.get("user")!, await field(c, "session"), save);
  return result === "noted" ? c.json({ save }) : c.json({}, result === "closed" ? 410 : 409);
});

app.post("/account/card/use", whenMembers, signedIn, async (c) => {
  const result = await useCard(c.env, c.get("user")!, { card: await field(c, "card"), owed: await field(c, "owed") });
  return afterCard(c, result);
});

app.post("/account/card/remove", whenMembers, signedIn, async (c) => {
  const result = await removeCard(c.env, c.get("user")!, await field(c, "card"));
  if (typeof result === "object") return c.redirect(`/account?change=card-removed&card=${result.removed}`, 303);
  return afterChange(c, ({
    nothing: "unchanged", "in-use": "card-in-use", failed: "card-not-removed", unknown: "card-removal-unknown",
  } as const)[result]);
});

/** Something a payment shouldn't fail for, so if it can't be read it's as if it weren't there. */
const ifReadable = <T,>(lookup: Promise<T | null>): Promise<T | null> => lookup.catch((error) => {
  console.error("Carrying on without something that couldn't be read:", errorForLog(error));
  return null;
});

/** The trip someone was on when they went to pay, if it's theirs. */
const cameFrom = async (c: Ctx, id: string | undefined): Promise<Trip | null> =>
  (id ? ifReadable(getTrip(c.env, c.get("user")!.id, id)) : null);

app.post("/premium/checkout", whenSelling, signedIn, async (c) => {
  // The country is the one they chose on the page, wherever they are now.
  const plan = await field(c, "plan"), country = await field(c, "country");
  if (!isPlan(plan) || !isCountry(country)) return goTo(c, "/premium");
  const trip = await cameFrom(c, await field(c, "trip"));
  const started = await startCheckout(c.env, c.get("user")!, {
    plan, country, terms: await field(c, "terms"), origin: new URL(c.req.url).origin, tripId: trip?.id,
    inPage: fromScript(c),
  });
  if ("clientSecret" in started) return c.json(started);
  if ("url" in started) return c.redirect(started.url, 303);
  if (started.problem === "subscribed") return goTo(c, "/account");
  const problem = started.problem === "failed" ? "checkout" : started.problem;
  return goTo(c, premiumPath({ country, plan, trip: trip?.id, problem }));
});

app.get("/premium/welcome", whenMembers, signedIn, async (c) => {
  const user = c.get("user")!;
  const result = await finishCheckout(c.env, user, c.req.query("session_id") ?? "", afterwards(c));
  if (result === "unknown") return c.notFound();
  if (result === "other") return page(c, <OtherAccountPage site={site(c)} user={user} />, 403);
  if (result === "open") return c.redirect("/premium", 303);
  const billing = result === "done" ? await ifReadable(getBilling(c.env, user.id)) : null;
  if (!billing) {
    return page(c, (
      <MessagePage site={site(c)} title="We're checking your payment">
        If you finished paying, Premium will appear shortly. You won't need to pay again.
      </MessagePage>
    ));
  }
  // An old link, opened after Premium has ended.
  if (!givesPremium(billing.status)) return c.redirect("/account", 303);
  const trip = await cameFrom(c, c.req.query("trip"));
  return trip ? c.redirect(`/trips/${trip.id}`, 303) : page(c, <WelcomePage site={site(c)} billing={billing} />);
});

/** What the welcome page's buttons lead to for the features that aren't built yet. */
app.get("/premium/soon/:feature{route|offline}", whenMembers, signedIn, async (c) => {
  if (!(await hasPremium(c.env, c.get("user")!))) return c.redirect("/premium", 303);
  return page(c, <SoonPage site={site(c)} feature={c.req.param("feature") as "route" | "offline"} />);
});

function problemWith({ to, start, end }: TripInput): string | null {
  if (!to) return "Enter where you're going.";
  if (to.length > 100) return "That's too long. Enter just the name of the place.";
  const first = parseDate(start), last = parseDate(end);
  if (first === null || last === null) return "Pick a first and last day.";
  if (first < parseDate(earliest())!) return "The first day has already passed. Pick a later one.";
  if (last < first) return "The last day is before the first day.";
  if (last - first >= MAX_TRIP_DAYS * DAY) return `Llama can plan up to ${MAX_TRIP_DAYS} days at a time. Pick closer dates.`;
  return null;
}

async function newTripPage(c: Ctx, input: TripInput, problem?: string, status: 200 | 400 | 422 | 429 = 200) {
  const user = c.get("user")!;
  const left = (await hasPremium(c.env, user)) ? null : await plansLeft(c.env, user.id);
  return page(c, (
    <NewTripPage site={site(c)} input={input} problem={problem} today={earliest()} left={left} resets={plansReset()} />
  ), status);
}

app.get("/new", (c) =>
  newTripPage(c, { to: c.req.query("to") ?? "", start: c.req.query("start") ?? "", end: c.req.query("end") ?? "" }));

app.post("/new", async (c) => {
  const user = c.get("user")!;
  const input = { to: (await field(c, "to")).trim(), start: await field(c, "start"), end: await field(c, "end") };
  const problem = problemWith(input);
  if (problem) return newTripPage(c, input, problem, 400);

  if (await field(c, "blank")) {
    const plan = blankPlan(eachDay(input.start, input.end).length);
    return c.redirect(`/trips/${await addTrip(c.env, user.id, input.to, input.start, input.end, plan)}`, 303);
  }

  const claim = await claimPlan(c.env, user.id, await hasPremium(c.env, user));
  if (claim === "monthly") return c.redirect("/premium?feature=plans", 303);
  if (claim === "daily") return newTripPage(c, input, "We can't make another AI plan for you right now. Try again in a few hours, or start with a blank trip.", 429);

  const result = await makePlan(c.env, input.to, input.start, input.end);
  if (!result.ok) {
    await refundPlan(c.env, claim);
    return newTripPage(c, input, result.message, 422);
  }
  return c.redirect(`/trips/${await addTrip(c.env, user.id, result.place, input.start, input.end, result.plan)}`, 303);
});

app.get("/trips", async (c) =>
  page(c, <TripsPage site={site(c)} all={await listTrips(c.env, c.get("user")!.id)} />));

app.post("/trips/example", async (c) => {
  const start = Date.now() + 42 * DAY;
  const last = start + (examplePlan.days.length - 1) * DAY;
  const id = await addTrip(c.env, c.get("user")!.id, EXAMPLE_PLACE, isoDate(start), isoDate(last), examplePlan);
  return c.redirect(`/trips/${id}`, 303);
});

const ownTrip = (c: Ctx) => getTrip(c.env, c.get("user")!.id, c.req.param("id")!);

app.get("/trips/:id", async (c) => {
  const trip = await ownTrip(c);
  if (!trip) return c.notFound();
  return page(c, <TripPage site={site(c)} trip={trip} premium={await hasPremium(c.env, c.get("user")!)} />);
});

app.on(["GET", "POST"], "/trips/:id/days/:day", async (c) => {
  const trip = await ownTrip(c);
  const index = Number(c.req.param("day")) - 1;
  if (!trip || !Object.hasOwn(trip.plan.days, index)) return c.notFound();
  if (c.req.method === "GET") return page(c, <EditDayPage site={site(c)} trip={trip} index={index} />);

  const text = async (name: string, max: number) => (await field(c, name)).trim().slice(0, max);
  const stop = async (part: string) => ({ title: await text(`${part}_title`, 80), detail: await text(`${part}_detail`, 300) });
  await saveDay(c.env, c.get("user")!.id, trip.id, index, {
    title: await text("title", 80),
    morning: await stop("morning"), afternoon: await stop("afternoon"), evening: await stop("evening"),
  });
  return c.redirect(`/trips/${trip.id}`, 303);
});

app.get("/trips/:id/invite", async (c) => {
  const trip = await ownTrip(c);
  if (!trip) return c.notFound();
  return page(c, (
    <PlaceholderPage site={site(c)} trip={trip} title="Invite friends">
      Send a link so friends can see and edit your {trip.place} trip with you.
    </PlaceholderPage>
  ));
});

app.get("/trips/:id/:feature{route|offline}", async (c) => {
  const trip = await ownTrip(c);
  if (!trip) return c.notFound();
  const feature = c.req.param("feature") as "route" | "offline";
  if (!(await hasPremium(c.env, c.get("user")!))) return c.redirect(`/premium?feature=${feature}&trip=${trip.id}`, 303);
  const { name, pitch } = PREMIUM_FEATURES[feature];
  return page(c, <PlaceholderPage site={site(c)} trip={trip} title={name}>{pitch}</PlaceholderPage>);
});

app.post("/trips/:id/delete", async (c) => {
  await deleteTrip(c.env, c.get("user")!.id, c.req.param("id"));
  return c.redirect("/trips", 303);
});

app.notFound((c) => page(c, (
  <MessagePage site={site(c)} title="Page not found">
    The link may be wrong, or it was a trip that has been deleted.
  </MessagePage>
), 404));

app.onError((error, c) => {
  console.error(error);
  return page(c, <MessagePage site={site(c)} title="Something went wrong">Go back and try again.</MessagePage>, 500);
});

const worker: ExportedHandler<Env> = {
  fetch: app.fetch,
  // Every 10 minutes, as wrangler.jsonc says.
  scheduled: (_, env) => runEmailJob(env, Date.now()),
};
export default worker;
