import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { emptySite, wranglerArgs, WORDS } from "../scripts/empty-site";
import packageJson from "../package.json";
import { ensureCustomer, post, resetDb, signIn } from "./helpers";
import { fakeStripe } from "./fake-stripe";

const tables = async () => (await env.DB.prepare(
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name != 'd1_migrations'",
).all<{ name: string }>()).results.map((t) => t.name);

/** How many rows each table has. */
const rows = async () => Object.fromEntries(await Promise.all((await tables()).map(async (name) =>
  [name, await env.DB.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).first<number>("n")])));

/** Answers as Wrangler does with --json, from the test database. */
const runSql = async (sql: string): Promise<unknown> =>
  env.DB.batch(sql.split(";").filter((part) => part.trim()).map((part) => env.DB.prepare(part)));

/** Runs it with someone who types `typed`, and gives what they saw. */
async function run(typed: string, o: { query?: (sql: string) => Promise<unknown>; whileAsking?: () => Promise<unknown> } = {}) {
  const lines: string[] = [], sent: string[] = [];
  let asked = 0;
  const done = await emptySite({
    query: (sql) => (sent.push(sql), (o.query ?? runSql)(sql)),
    ask: async (question) => {
      asked++;
      lines.push(question);
      await o.whileAsking?.();
      return typed;
    },
    log: (line) => void lines.push(line),
  });
  return { done, asked, text: lines.join("\n"), deletes: sent.filter((sql) => /delete/i.test(sql)) };
}

beforeEach(async () => {
  await resetDb();
  fakeStripe();
  // Two people, each with a session, one with a trip, and something in the tables that only count requests.
  const { cookie } = await signIn();
  await signIn("ana@example.com");
  await post("/trips/example", {}, { cookie });
  await env.DB.batch([
    env.DB.prepare("INSERT INTO plan_requests (id, user_id, created_at) VALUES ('1', 'x', 1)"),
    env.DB.prepare("INSERT INTO login_sends (email, ip, created_at) VALUES ('a', 'b', 1)"),
    env.DB.prepare("INSERT INTO login_codes (email, salt, code_hash, expires_at) VALUES ('a', 'b', 'c', 1)"),
  ]);
});

const someoneBuys = async () => ensureCustomer(env, (await signIn("bo@example.com")).user, "AU");

describe("emptying a test site", () => {
  it("shows what would go, and empties every table once the words are typed", async () => {
    const before = await rows();
    expect(Object.entries(before).filter(([, n]) => n === 0)).toEqual([["billing", 0]]);
    const { done, text } = await run(` ${WORDS} `);
    expect(done).toBe(true);
    expect(text).toContain("2 accounts and 1 trip");
    expect(text).toContain("Done");
    expect(Object.values(await rows()).every((n) => n === 0)).toBe(true);
  });

  it.each(["", "y", "yes", "delete", "delete everything!", "Delete Everything"])("deletes nothing if they type %j", async (typed) => {
    const before = await rows();
    const { done, text, deletes } = await run(typed);
    expect([done, deletes]).toEqual([false, []]);
    expect(text).toContain("Nothing was deleted");
    expect(await rows()).toEqual(before);
  });

  it("refuses without asking if anyone has a Stripe customer", async () => {
    await someoneBuys();
    const before = await rows();
    const { done, asked, text, deletes } = await run(WORDS);
    expect([done, asked, deletes]).toEqual([false, 0, []]);
    expect(text).toMatch(/1 person .*Stripe.*Nothing was deleted/s);
    expect(await rows()).toEqual(before);
  });

  it("deletes nothing if someone becomes a customer while it's asking", async () => {
    let before = {};
    const { done, text } = await run(WORDS, { whileAsking: async () => (await someoneBuys(), before = await rows()) });
    expect(done).toBe(false);
    expect(text).not.toContain("Done");
    expect(await rows()).toEqual(before);
  });

  const count = (o: object) => [{ success: true, results: [{ customers: 0, accounts: 2, trips: 1, ...o }] }];
  it.each<[string, unknown]>([
    ["nothing", undefined], ["an error", { error: { text: "no such table: billing" } }], ["an empty list", []], ["no rows", [{ success: true, results: [] }]],
    ["a failure", [{ success: false, results: count({})[0].results }]], ["no count of customers", count({ customers: undefined })],
    ["a count that's text", count({ customers: "0" })], ["null", count({ customers: null })], ["no count of accounts", count({ accounts: undefined })],
  ])("refuses without asking if the count comes back as %s", async (_, answer) => {
    const { done, asked, text, deletes } = await run(WORDS, { query: async () => answer });
    expect([done, asked, deletes]).toEqual([false, 0, []]);
    expect(text).toMatch(/couldn't.*Nothing was deleted/s);
  });

  it("refuses without asking if the database can't be reached", async () => {
    const { done, asked, text } = await run(WORDS, { query: async () => { throw new Error("Not logged in"); } });
    expect([done, asked]).toEqual([false, 0]);
    expect(text).toMatch(/Not logged in.*Nothing was deleted/s);
  });

  it("doesn't claim to know if deleting fails part way", async () => {
    const { done, text } = await run(WORDS, {
      query: async (sql) => { if (/delete/i.test(sql)) throw new Error("Timed out"); return runSql(sql); },
    });
    expect(done).toBe(false);
    expect(text).toMatch(/Timed out/);
    expect(text).toMatch(/may have been deleted/);
    expect(text).not.toMatch(/Nothing was deleted|Done/);
  });

  it("says so if there was nothing to delete", async () => {
    await resetDb();
    const { done, asked, text } = await run(WORDS);
    expect([done, asked]).toEqual([true, 0]);
    expect(text).toContain("already empty");
  });

  it("always means the live llama-db, with the settings in Llama's own folder", () => {
    expect(wranglerArgs("/somewhere/llama", "SELECT 1")).toEqual([
      "d1", "execute", "llama-db", "--remote", "--json", "--config", "/somewhere/llama/wrangler.jsonc", "--command", "SELECT 1",
    ]);
    expect(packageJson.scripts["empty:test-site"]).toBe("node scripts/empty-test-site.ts");
  });
});
