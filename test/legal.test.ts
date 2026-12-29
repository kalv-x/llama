import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { COUNTRIES } from "../src/config";
import { LEGAL, type LegalName, unfinishedPages } from "../src/legal";
import { salesOn, salesProblem } from "../src/stripe";
import { fakeStripe } from "./fake-stripe";
import { catchLogs, changeLegal, get, readPage, resetDb, signIn } from "./helpers";

const NOTE = "This is placeholder text, not legal advice. It will be replaced before Llama takes real payments.";
const LIVE = { STRIPE_SECRET_KEY: "sk_live_x", STRIPE_PUBLISHABLE_KEY: "pk_live_x" };
const live = { ...env, ...LIVE };
const WRITTEN = { placeholder: false, sections: [{ heading: "Your account", text: "You sign in with a code." }] };
const NAMES = Object.keys(LEGAL) as LegalName[];

beforeEach(async () => {
  await resetDb();
  fakeStripe();
});

describe.each([["terms", "Terms of service"], ["privacy", "Privacy policy"], ["refunds", "Refunds and cancellation"]] as const)(
  "/%s", (name, title) => {
    it("shows its title, the note and every section to anyone", async () => {
      const { cookie } = await signIn();
      for (const who of [undefined, cookie]) {
        const { html, main, text } = await readPage(`/${name}`, { cookie: who });
        expect(html).toContain(`<title>${title} | Llama</title>`);
        expect(text.trim().startsWith(`${title} ${NOTE}`)).toBe(true);
        const headings = [...main.matchAll(/<h2>(.*?)<\/h2>/g)].map((m) => m[1]);
        expect(headings).toEqual(LEGAL[name].sections.map((s) => s.heading));
        expect(headings.length).toBeGreaterThan(2);
        for (const section of LEGAL[name].sections) expect(main).toContain(section.text);
      }
    });
    it("is there whether or not Premium is sold", async () => {
      catchLogs();
      for (const settings of [{ STRIPE_SECRET_KEY: "" }, { PREMIUM_SALES: "closed" }, LIVE]) {
        expect((await get(`/${name}`, { env: settings })).status).toBe(200);
      }
    });
    it("has no note once it's final", async () => {
      changeLegal(WRITTEN);
      const { text } = await readPage(`/${name}`);
      expect(text).toContain("You sign in with a code.");
      expect(text).not.toContain("placeholder");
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
  it("is refused with the pages as they are today", () => {
    expect(unfinishedPages()).toEqual(["terms", "privacy", "refunds"]);
    expect(salesProblem(live)).toContain("terms, privacy, refunds");
    expect(salesOn(live)).toBe(false);
  });
  it("is allowed once all three are final", () => {
    changeLegal(WRITTEN);
    expect(salesProblem(live)).toBeNull();
    expect(salesOn(live)).toBe(true);
  });
  it.each(NAMES)("is refused while only %s is a placeholder, however much it says", (name) => {
    changeLegal(WRITTEN);
    changeLegal({ placeholder: true, sections: [{ heading: "Long", text: "All of this is written. ".repeat(500) }] }, [name]);
    expect(unfinishedPages()).toEqual([name]);
    expect(salesProblem(live)).toContain(name);
    expect(salesOn(live)).toBe(false);
  });
  it.each<[string, object]>([
    ["has no sections", { sections: [] }],
    ["has a section with no text", { sections: [...WRITTEN.sections, { heading: "Contact", text: " \n" }] }],
    ["has a section with no heading", { sections: [{ heading: " ", text: "Something." }, ...WRITTEN.sections] }],
    ["has something to be decided", { sections: [...WRITTEN.sections, { heading: "Contact", text: "Write to [To be decided]." }] }],
    ["has something to be decided, typed differently", { sections: [{ heading: "Contact", text: "Write to [to be  decided ]." }] }],
    ["has a heading to be decided", { sections: [{ heading: "[To be decided]", text: "Something." }] }],
    ["has no word on whether it's final", { placeholder: undefined }],
  ])("is refused if a page marked final %s", (_, change) => {
    for (const name of NAMES) {
      changeLegal(WRITTEN);
      changeLegal(change, [name]);
      expect(unfinishedPages()).toEqual([name]);
      expect(salesOn(live)).toBe(false);
    }
  });
  it("is the only kind the pages matter to", () => {
    expect(salesProblem(env)).toBeNull();
    expect(salesOn(env)).toBe(true);
  });
});

describe("what the pages say today", () => {
  const all = NAMES.flatMap((name) => LEGAL[name].sections.map((s) => `${s.heading}. ${s.text}`)).join("\n");

  it("names no law, address or way to get in touch", () => {
    expect(all).not.toMatch(/@|https?:|\bABN\b|\bAct\b|Pty|GDPR|Consumer Law/);
  });
  it("gives the countries Premium is sold in", () => {
    for (const { name } of Object.values(COUNTRIES)) expect(all).toContain(name);
  });
  it("leaves no other kind of gap", () => {
    expect(all).not.toMatch(/undefined|TODO|TBC|TBD|lorem/i);
    // Every one is written the way the check for a live key looks for.
    expect(all.match(/to be decided/gi)).toEqual(all.match(/\[To be decided\]/g)!.map(() => "To be decided"));
  });
});
