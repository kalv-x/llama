import { describe, expect, it } from "vitest";
import { isCountry, isPlan, money, perMonth, saving, visitorCountry } from "../src/countries";
import { localDate } from "../src/dates";

describe("countries and prices", () => {
  it("formats money", () => {
    expect(money(5900, "aud")).toBe("A$59"); expect(money(7500, "nzd")).toBe("NZ$75"); expect(money(1250, "sgd")).toBe("S$12.50");
    expect(money(1200, "usd")).toBe("USD 12"); // a currency we don't sell in still says which it is
  });
  it("works out each country's own saving", () => {
    expect([saving("AU"), saving("NZ"), saving("SG")]).toEqual([59, 58, 58]);
    expect([perMonth("AU"), perMonth("NZ"), perMonth("SG")]).toEqual(["A$5", "NZ$6", "S$4"]);
  });
  it("only accepts countries and plans we offer", () => {
    expect([isCountry("SG"), isCountry("FR"), isCountry("toString"), isCountry(undefined)]).toEqual([true, false, false, false]);
    expect([isPlan("monthly"), isPlan("yearly"), isPlan("weekly"), isPlan(undefined)]).toEqual([true, true, false, false]);
  });
  it("picks the country", () => {
    expect(visitorCountry("NZ", "SG")).toBe("NZ"); // their choice wins over their location
    expect(visitorCountry(undefined, "SG")).toBe("SG");
    expect(visitorCountry("FR", "SG")).toBe("SG"); // not a choice we offer
    expect(visitorCountry(undefined, "FR")).toBeNull();
    for (const unknown of [undefined, "", "XX", "T1"]) expect(visitorCountry(undefined, unknown)).toBe("AU");
  });
  it("uses the customer's own date", () => {
    const late = Date.UTC(2027, 0, 4, 20), now = Date.UTC(2026, 11, 29);
    expect(localDate(late, "Australia/Sydney", now)).toBe("5 January");
    expect(localDate(late, "UTC", now)).toBe("4 January");
    expect(localDate(Date.UTC(2028, 0, 5), "UTC", now)).toBe("5 January 2028"); // the year appears past 180 days
    expect(localDate(Date.UTC(2026, 11, 5), "UTC", now)).toBe("5 December");
    expect(localDate(Date.UTC(2025, 11, 5), "UTC", now)).toBe("5 December 2025"); // or before them
  });
});
