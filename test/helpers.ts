import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, onTestFinished, vi } from "vitest";
import type { User } from "../src/auth";
import { findCustomer, syncCustomer } from "../src/billing";
import { type CountryCode, type Env, SESSION_LIFETIME } from "../src/config";
import worker from "../src/index";
import { LEGAL, LEGAL_NAMES, type LegalName } from "../src/legal";
import { SANDBOX_ONLINE } from "../src/stripe";
import type { FakeStripe } from "./fake-stripe";

export const ORIGIN = "https://llama.test";

/** When the page tests take place, and times in seconds, as Stripe gives them. */
export const NOW = Date.UTC(2026, 11, 29);
export const IN_A_WEEK = Date.UTC(2027, 0, 5) / 1000, NEXT_YEAR = Date.UTC(2028, 0, 5) / 1000;

/** Empties every table, including any added by later migrations. */
export async function resetDb(): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table'
     AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name != 'd1_migrations'`,
  ).all<{ name: string }>();
  // A batch is one transaction, so foreign keys are only checked once everything is gone.
  await env.DB.batch([
    env.DB.prepare("PRAGMA defer_foreign_keys = true"),
    ...results.map(({ name }) => env.DB.prepare(`DELETE FROM "${name}"`)),
  ]);
}

/** Adds the person and a session straight to the database, skipping the emailed code. */
export async function signIn(email = "mia@example.com"): Promise<{ user: User; cookie: string }> {
  // The no-op update makes RETURNING give the existing id when someone signs in twice.
  const user = (await env.DB.prepare(
    `INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)
     ON CONFLICT (email) DO UPDATE SET email = email RETURNING id, email`,
  ).bind(crypto.randomUUID(), email, Date.now()).first<User>())!;
  const token = crypto.randomUUID();
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const tokenHash = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(tokenHash, user.id, Date.now() + SESSION_LIFETIME).run();
  return { user, cookie: `llama_session=${token}` };
}

type Options = { cookie?: string; headers?: Record<string, string>; env?: Partial<Env> };

type Init = { method?: string; body?: BodyInit; headers?: Record<string, string> };

/** Sends a request straight to the worker, so redirects come back unfollowed. */
export async function send(path: string, init: Init, o: Options): Promise<Response> {
  const headers = new Headers(init.headers);
  if (o.cookie) headers.set("cookie", o.cookie);
  for (const [name, value] of Object.entries(o.headers ?? {})) headers.set(name, value);
  const request = new Request<unknown, IncomingRequestCfProperties>(new URL(path, ORIGIN), { ...init, headers });
  const ctx = createExecutionContext();
  // The "!" is for when the worker is typed as ExportedHandler, where fetch is optional.
  const response = await worker.fetch!(request, { ...env, ...o.env }, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

export const get = (path: string, o: Options = {}) => send(path, {}, o);

export const post = (path: string, form: Record<string, string>, o: Options = {}) =>
  send(path, { method: "POST", body: new URLSearchParams(form), headers: { origin: ORIGIN } }, o);

/** Options for a request sent from this country. */
export const from = (country: string) => ({ headers: { "cf-ipcountry": country } });

/** The person's customer in Stripe, made the first time. */
export const ensureCustomer = async (env: Env, user: User, country: CountryCode): Promise<string> =>
  (await findCustomer(env, user, country)).id;

/** Gives someone a subscription that the database has heard about. */
export async function subscribe(stripe: FakeStripe, user: User, o: Record<string, unknown> = {}, country: CountryCode = "AU") {
  const customer = await ensureCustomer(env, user, country);
  const subscription = stripe.addSubscription({ customer, periodEnd: NEXT_YEAR, ...o });
  await syncCustomer(env, customer);
  stripe.calls.length = 0;
  return subscription;
}

/** Adds a bill that was never paid, then a newer one that was, which is all that the subscription itself tells of. Gives the older. */
export function owesOlder(stripe: FakeStripe, { id: subscription, customer, currency }: Record<string, any>, amount_due = 5900) {
  const older = stripe.addInvoice({ customer, subscription, currency, status: "open", amount_due, auto_advance: true });
  stripe.addInvoice({ customer, subscription, currency, amount_paid: 100 });
  return older;
}

/** Sets a subscription to change plan later, with a schedule attached to it. */
export function switching(stripe: FakeStripe, subscription: Record<string, any>, plan: "monthly" | "yearly", at: number) {
  const schedule = {
    id: `sub_sched_${stripe.schedules.length + 1}`, object: "subscription_schedule", status: "active", subscription: subscription.id,
    current_phase: { start_date: subscription.created, end_date: at },
    phases: [
      { start_date: subscription.created, end_date: at, items: [{ price: subscription.items.data[0].price.id }] },
      { start_date: at, end_date: at + 30 * 86_400, items: [{ price: `price_${plan}` }] },
    ],
  };
  stripe.schedules.push(schedule);
  subscription.schedule = schedule.id;
  return schedule;
}

/** Changes the billing row by hand, for what a sync only saves when something is wrong in Stripe. */
export const editBilling = (changes: Partial<Record<string, string | number | null>>) =>
  env.DB.prepare(`UPDATE billing SET ${Object.keys(changes).map((k) => `${k} = ?`).join(", ")}`)
    .bind(...Object.values(changes)).run();

/** A page that loads, as HTML, as the words on it, and as the tags that matter for a form. */
export async function readPage(path: string, o: Options = {}) {
  const response = await get(path, o);
  expect(response.status).toBe(200);
  const html = (await response.text()).replaceAll("&#39;", "'").replaceAll("&amp;", "&");
  const main = html.match(/<main.*<\/main>/s)![0];
  const words = (part: string) => part.replace(/<svg.*?<\/svg>/gs, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/ ([,.])/g, "$1");
  return {
    html, main, header: html.match(/<header.*<\/header>/s)![0], text: words(main),
    /** On the Account page, each part's words by its class: "membership" is the highlighted area. Undefined if it isn't there. */
    part: (name: "membership" | "account-card" | "account-receipts" | "account-cancel") =>
      main.match(new RegExp(`<section class="${name}[ "].*?</section>`, "s"))?.map(words)[0].trim(),
    /** The hidden fields of the form that starts with this. */
    hidden: (form: string) => Object.fromEntries([...main.slice(main.indexOf(form)).split("</form>")[0]
      .matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]])),
    /** The plan that is selected to begin with. */
    selected: main.match(/<input type="radio" name="plan" value="(\w+)" checked=""/g)?.map((m) => m.match(/value="(\w+)"/)![1]),
  };
}
export type Page = Awaited<ReturnType<typeof readPage>>;

/** Sets the clock by hand, so that times are known. Timers still run. */
export function stopClock(at: number) {
  vi.useFakeTimers({ toFake: ["Date"], now: at });
  onTestFinished(() => void vi.useRealTimers());
}

/** Keeps what is logged out of the test output, to be read by the test. Leaves out what every request here warns of. */
export function catchLogs() {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const warn = vi.fn<typeof console.warn>();
  const spy = vi.spyOn(console, "warn").mockImplementation((...args) => void (args[0] === SANDBOX_ONLINE || warn(...args)));
  onTestFinished(() => (error.mockRestore(), spy.mockRestore()));
  return { error, warn, text: () => [...error.mock.calls, ...warn.mock.calls].map((call) => call.join(" ")).join("\n") };
}

/** The database, except that SQL containing `text` fails when it is run, as D1 does. */
export function brokenDb(text: string): Partial<Env> {
  const fails = async () => { throw new Error("D1 is down"); };
  const broken = { bind: () => broken, first: fails, run: fails, all: fails };
  return {
    DB: { prepare: (sql: string) => (sql.includes(text) ? broken : env.DB.prepare(sql)) } as unknown as D1Database,
  };
}

const REAL_LEGAL = { ...LEGAL };

/** Changes the legal pages, or only the ones named, until the test ends. */
export function changeLegal(changes: object, names: readonly LegalName[] = LEGAL_NAMES) {
  for (const name of names) LEGAL[name] = { ...LEGAL[name], ...changes };
  onTestFinished(() => void Object.assign(LEGAL, REAL_LEGAL));
}
