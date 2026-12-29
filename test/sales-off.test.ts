import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { User } from "../src/auth";
import { blankPlan } from "../src/planner";
import { addTrip } from "../src/trips";
import { fakeStripe } from "./fake-stripe";
import { get, resetDb, signIn, stopClock } from "./helpers";

let user: User;
let cookie: string;

beforeEach(async () => {
  await resetDb();
  stopClock(Date.UTC(2026, 11, 29));
  ({ user, cookie } = await signIn());
});

/** One tag to a line, without the insides of the drawings, which are long and drawn elsewhere. */
const outline = (html: string) => html.replace(/(<svg[^>]*>).*?<\/svg>/gs, "$1</svg>").replaceAll("><", ">\n<");

const newTrip = () => addTrip(env, user.id, "Kyoto", "2027-04-02", "2027-04-03", blankPlan(2));

/**
 * The snapshots were taken before Premium could be sold, so they show that nothing has changed for a site without
 * Stripe. Update them only for a change that is meant to reach that site too.
 */
describe("pages while Premium isn't sold", () => {
  it.each(["/", "/pricing", "/premium", "/premium?feature=route"])("%s is as it was, signed in or not", async (path) => {
    for (const who of [undefined, cookie]) {
      // Nothing about where they are or what the address asks for matters while sales are off.
      const extra = `${path.includes("?") ? "&" : "?"}country=SG&plan=monthly&problem=checkout&updated=1`;
      const html = await Promise.all([path, path + extra].map(async (address) => {
        const response = await get(address, { cookie: who, headers: { "cf-ipcountry": "NZ" }, env: { STRIPE_SECRET_KEY: "" } });
        expect(response.status).toBe(200);
        return response.text();
      }));
      expect(html[1]).toBe(html[0]);
      expect(outline(html[0])).toMatchSnapshot(who ? "signed in" : "signed out");
    }
  });

  it("the Premium page from a trip is as it was", async () => {
    const stripe = fakeStripe(), trip = await newTrip();
    const response = await get(`/premium?feature=maps&trip=${trip}`, { cookie, env: { STRIPE_WEBHOOK_SECRET: "" } });
    expect(outline(await response.text()).replaceAll(trip, "TRIP_ID")).toMatchSnapshot();
    expect(stripe.calls).toEqual([]);
  });

  it("there's no Account page or menu", async () => {
    for (const who of [undefined, cookie]) {
      const response = await get("/account", { cookie: who, env: { STRIPE_SECRET_KEY: "" } });
      expect(response.status).toBe(404);
      const html = await response.text();
      expect(html).toContain("Page not found");
      expect(html).not.toMatch(/<details|\/account/);
    }
  });
});
