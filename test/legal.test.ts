import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { sendCode } from "../src/auth";
import { COUNTRIES, HOUR, MINUTE } from "../src/config";
import { LEGAL, LEGAL_NAMES, type LegalName, legalProblem } from "../src/legal";
import { membersOn, salesOn, salesProblem } from "../src/stripe";
import { fakeStripe } from "./fake-stripe";
import { catchLogs, changeLegal, get, NOW, readPage, resetDb, signIn, stopClock } from "./helpers";

const NOTE = "This is placeholder text, not legal advice. It will be replaced before Llama takes real payments.";
const LIVE = { STRIPE_SECRET_KEY: "sk_live_x", STRIPE_PUBLISHABLE_KEY: "pk_live_x" };
const live = { ...env, ...LIVE };
/** What the owner might write in the end, with a contact and a law's name. */
const WRITTEN = {
  title: "A finished page", placeholder: false,
  sections: [
    { heading: "Contact", text: "Write to help@example.com. When we answer is still to be decided by our team." },
    { heading: "Your rights", text: "The Example Consumer Act 2010 applies." },
  ],
};

const words = (text: string) => text.replace(/\s+/g, " ").trim();
const decoded = (html: string) => html.replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">");

beforeEach(async () => {
  await resetDb();
  fakeStripe();
});

// These go by what the pages say, so they hold for placeholder text and for the owner's final text.
describe.each([...LEGAL_NAMES])("/%s", (name) => {
  it("shows its title and every section to anyone, and the note only while it's a placeholder", async () => {
    const { cookie } = await signIn();
    const { title, sections, placeholder } = LEGAL[name];
    for (const who of [undefined, cookie]) {
      const { html, main } = await readPage(`/${name}`, { cookie: who });
      expect(decoded(html)).toContain(`<title>${title} | Llama</title>`);
      expect(decoded(main)).toContain(`<h1>${title}</h1>`);
      expect(main.includes(NOTE)).toBe(placeholder);
      const shown = [...main.matchAll(/<h2>(.*?)<\/h2><p>(.*?)<\/p>/gs)].map((m) => [decoded(m[1]), words(decoded(m[2]))]);
      expect(shown).toEqual(sections.map((s) => [s.heading, words(s.text)]));
    }
  });
  it("starts with the note while it's a placeholder, and has none once it's final", async () => {
    changeLegal({ placeholder: true });
    expect((await readPage(`/${name}`)).main).toMatch(new RegExp(`</h1><p class="notice">${NOTE}</p>`));
    changeLegal(WRITTEN);
    const { text } = await readPage(`/${name}`);
    expect(text).toContain("help@example.com");
    expect(text).not.toContain("placeholder");
  });
  it("is there whether or not Premium is sold", async () => {
    catchLogs();
    for (const settings of [{ STRIPE_SECRET_KEY: "" }, { PREMIUM_SALES: "closed" }, LIVE]) {
      expect((await get(`/${name}`, { env: settings })).status).toBe(200);
    }
  });
});

it("links to all three at the bottom of every page", async () => {
  catchLogs();
  const { cookie } = await signIn();
  const paths = ["/", "/premium", "/login", "/terms", "/privacy", "/refunds", "/new", "/trips", "/account", "/nowhere"];
  for (const path of paths) {
    const html = await (await get(path, { cookie: path === "/login" ? undefined : cookie })).text();
    const footer = html.match(/<footer.*<\/footer>/s)![0];
    expect(footer).toContain("Plans are written by AI.");
    expect([...footer.matchAll(/<a href="(.*?)">(.*?)<\/a>/g)].map((m) => [m[1], m[2]]))
      .toEqual([["/terms", "Terms"], ["/privacy", "Privacy"], ["/refunds", "Refunds"]]);
  }
});

describe("a live key", () => {
  it("is refused with the real pages while any is a placeholder, and a page marked final has nothing left to do", () => {
    const problem = legalProblem() ?? "";
    for (const name of LEGAL_NAMES) expect(problem.includes(`${name} `)).toBe(LEGAL[name].placeholder);
    expect(salesOn(live)).toBe(problem === "");
  });
  it("is allowed once all three are final", () => {
    changeLegal(WRITTEN);
    expect(legalProblem()).toBeNull();
    expect(salesProblem(live)).toBeNull();
    expect(salesOn(live)).toBe(true);
  });
  it.each([...LEGAL_NAMES])("is refused while only %s is a placeholder, however much it says", (name) => {
    changeLegal(WRITTEN);
    changeLegal({ placeholder: true, sections: [{ heading: "Long", text: "All of this is written. ".repeat(500) }] }, [name]);
    expect(legalProblem()).toBe(`${name} is still marked as a placeholder`);
    expect(salesProblem(live)).toContain(`${name} is still marked as a placeholder`);
    expect([membersOn(live), salesOn(live)]).toEqual([true, false]);
  });

  const [contact] = WRITTEN.sections, EMPTY = "has a section with an empty heading or no text", BRACKETS = "still has square brackets";
  it.each<[string, object, string]>([
    ["has no sections", { sections: [] }, "has no sections"],
    ["has lost its sections", { sections: undefined }, "has no sections"],
    ["has a section with no text", { sections: [contact, { heading: "Law", text: " \n" }] }, EMPTY],
    ["has a section with no heading", { sections: [{ heading: " ", text: "Something." }, contact] }, EMPTY],
    ["has half a section", { sections: [contact, { heading: "Law" }] }, EMPTY],
    ["has something to be decided", { sections: [contact, { heading: "Law", text: "Under [To be decided]." }] }, BRACKETS],
    ["has another kind of gap", { sections: [{ heading: "Contact", text: "Write to [email address]." }] }, BRACKETS],
    ["has a bracket that isn't closed", { sections: [{ heading: "Contact", text: "Write to [To be decided." }] }, BRACKETS],
    ["has a gap in a heading", { sections: [{ heading: "[Heading]", text: "Something." }] }, BRACKETS],
    ["has a gap in its title", { title: "[To be decided]" }, BRACKETS],
    ["has no title", { title: " " }, "has no title"],
    ["has lost its title", { title: undefined }, "has no title"],
    ["has no word on whether it's final", { placeholder: undefined }, "is still marked as a placeholder"],
  ])("is refused, with the reason, if a page marked final %s", (_, change, why) => {
    for (const name of LEGAL_NAMES) {
      changeLegal(WRITTEN);
      changeLegal(change, [name]);
      expect(legalProblem()).toBe(`${name} ${why}`);
      expect(salesOn(live)).toBe(false);
    }
  });
  it.each([...LEGAL_NAMES])("is refused if %s is missing", (name) => {
    changeLegal(WRITTEN);
    delete (LEGAL as Partial<Record<LegalName, unknown>>)[name];
    expect(legalProblem()).toBe(`${name} is missing`);
    expect(salesOn(live)).toBe(false);
  });
  it("is told about every page at once", () => {
    changeLegal({ placeholder: true });
    expect(legalProblem()!.split(", ")).toEqual(LEGAL_NAMES.map((name) => `${name} is still marked as a placeholder`));
  });
  it("is the only kind the pages matter to", () => {
    changeLegal({ placeholder: true });
    expect(salesProblem(env)).toBeNull();
    expect(salesOn(env)).toBe(true);
  });
});

// A final page may name a business, a contact and a law. Placeholder text mustn't make them up.
describe.runIf(LEGAL_NAMES.some((name) => LEGAL[name].placeholder))("what the placeholder text says", () => {
  const all = LEGAL_NAMES.filter((name) => LEGAL[name].placeholder)
    .flatMap((name) => LEGAL[name].sections.map((s) => `${s.heading}. ${s.text}`)).join("\n");

  it("names no law, address or way to get in touch", () => {
    expect(all).not.toMatch(/@|https?:|\bABN\b|\bAct\b|Pty|GDPR|Consumer Law/);
  });
  it("leaves no other kind of gap", () => {
    expect(all).not.toMatch(/undefined|TODO|TBC|TBD|lorem/i);
    expect(all.replaceAll("[To be decided]", "")).not.toMatch(/[[\]]|to be decided/i);
  });
});
it.runIf(LEGAL.terms.placeholder)("gives the countries Premium is sold in", () => {
  for (const { name } of Object.values(COUNTRIES)) expect(LEGAL.terms.sections.map((s) => s.text).join()).toContain(name);
});

describe("sign-in codes, as the privacy page describes them", () => {
  const kept = async () => (await env.DB.prepare("SELECT email FROM login_codes ORDER BY email").all<{ email: string }>()).results.map((r) => r.email);
  const ask = (email: string) => sendCode(env, email, "203.0.113.1");

  it("deletes one an hour after it expired, when anyone next asks for a code", async () => {
    stopClock(NOW);
    await ask("ana@example.com");
    stopClock(NOW + 10 * MINUTE + HOUR); // exactly an hour after it expired
    await ask("bo@example.com");
    expect(await kept()).toEqual(["ana@example.com", "bo@example.com"]);
    stopClock(NOW + 10 * MINUTE + HOUR + 1);
    await ask("cy@example.com");
    expect(await kept()).toEqual(["bo@example.com", "cy@example.com"]);
  });
});
