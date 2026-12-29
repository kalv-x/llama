// Decides whether a test site may be emptied. It is kept apart from the script so tests can run it without a real database.

/** What has to be typed before anything is deleted. */
export const WORDS = "delete everything";

/** Runs a command in Wrangler. It always means the live database, whichever folder the script is called from. */
export const wranglerArgs = (folder: string, sql: string): string[] =>
  ["d1", "execute", "llama-db", "--remote", "--json", "--config", `${folder}/wrangler.jsonc`, "--command", sql];

const COUNT = `SELECT (SELECT COUNT(*) FROM billing) AS customers, (SELECT COUNT(*) FROM users) AS accounts,
  (SELECT COUNT(*) FROM trips) AS trips`;

// People go last, because the other tables point to them. Everyone in billing has a Stripe customer, so that table has to be
// empty already. Each part checks again, in case someone starts buying while the question waits for an answer.
const EMPTY = ["sessions", "trips", "plan_requests", "login_codes", "login_sends", "users"]
  .map((table) => `DELETE FROM ${table} WHERE NOT EXISTS (SELECT 1 FROM billing);`).join(" ");

type Count = { customers: number; accounts: number; trips: number };

/** Reads the counts out of Wrangler's answer. Throws unless every one is there. */
function readCount(answer: unknown): Count {
  const [first] = Array.isArray(answer) ? answer : [];
  const row = first?.success === true ? first.results?.[0] : undefined;
  const { customers, accounts, trips } = row ?? {};
  if (![customers, accounts, trips].every((n) => Number.isInteger(n) && n >= 0)) {
    throw new Error("Cloudflare's answer didn't have the numbers that were asked for.");
  }
  return { customers, accounts, trips };
}

const many = (n: number, one: string, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Empties the site if it's safe to and the person means it. Gives whether it's empty now. */
export async function emptySite({ query, ask, log }: {
  /** Runs SQL on the live database, and gives Wrangler's answer. */
  query: (sql: string) => Promise<unknown>;
  ask: (question: string) => Promise<string>; log: (line: string) => void;
}): Promise<boolean> {
  let before: Count;
  try {
    before = readCount(await query(COUNT));
  } catch (error) {
    log(`The live site's database couldn't be read, so it isn't known whether this is safe.\n${reason(error)}\nNothing was deleted. If you aren't signed in to Cloudflare, run npx wrangler login, then try again.`);
    return false;
  }
  if (before.customers > 0) {
    log(`${many(before.customers, "person", "people")} on the live site already ${before.customers === 1 ? "has" : "have"} a customer record in Stripe, `
      + "so this doesn't look like a test site.\nNothing was deleted.");
    return false;
  }
  if (before.accounts === 0 && before.trips === 0) {
    log("The live site is already empty.");
    return true;
  }

  const what = `${many(before.accounts, "account")} and ${many(before.trips, "trip")}`;
  log(`This deletes everything people have saved on the LIVE site: ${what}.`);
  const typed = await ask(`To go ahead, type ${WORDS} and press Return. To stop, just press Return: `);
  if (typed.trim() !== WORDS) {
    log("Nothing was deleted.");
    return false;
  }

  try {
    await query(EMPTY);
    const after = readCount(await query(COUNT));
    if (after.accounts === 0 && after.trips === 0) {
      log(`Done. ${what} deleted.`);
      return true;
    }
    log(after.customers > 0 ? "Someone started to buy Premium in the meantime, so it stopped. Nothing was deleted."
      : `The site now has ${many(after.accounts, "account")} and ${many(after.trips, "trip")}. Someone may have just signed in. Run this again.`);
  } catch (error) {
    log(`Something went wrong, so some or all of it may have been deleted.\n${reason(error)}\nRun this again to see what's left.`);
  }
  return false;
}
