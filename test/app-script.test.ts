import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What public/app.js does when someone chooses a country on the Premium page. It runs here on a stand-in for that page with
// only the parts it touches.

const ACTION = "https://llama.test/premium";
let country: EventTarget & { focus: ReturnType<typeof vi.fn> };
let fields: Record<string, string>, plan: string | undefined, stored: Map<string, string>;
let replace: ReturnType<typeof vi.fn<(address: string) => void>>;

async function load({ onPage = true } = {}) {
  country = Object.assign(new EventTarget(), { focus: vi.fn() });
  const form = { action: ACTION, elements: { country } };
  vi.stubGlobal("document", {
    querySelectorAll: () => [],
    querySelector: (selector: string) => (selector === "[data-country-form]" ? (onPage ? form : null)
      : selector === "input[name=plan]:checked" ? (plan ? { value: plan } : null) : null),
  });
  vi.resetModules();
  const file = "../public/app.js";
  await import(/* @vite-ignore */ file);
}

/** Chooses it, and gives the choices in the address it leads to. */
function choose(code: string) {
  fields.country = code;
  country.dispatchEvent(new Event("change"));
  expect(replace).toHaveBeenCalledTimes(1);
  const [address, query] = replace.mock.calls[0][0].split("?");
  expect(address).toBe(ACTION);
  return Object.fromEntries(new URLSearchParams(query));
}

beforeEach(() => {
  fields = {}, plan = undefined, stored = new Map(), replace = vi.fn();
  vi.stubGlobal("location", { replace });
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("FormData", class { *[Symbol.iterator]() { yield* Object.entries(fields); } });
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("choosing a country", () => {
  it("shows its prices straight away, with everything else kept", async () => {
    Object.assign(fields, { feature: "route", trip: "t1" });
    await load();
    expect(replace).not.toHaveBeenCalled();
    expect(choose("SG")).toEqual({ feature: "route", trip: "t1", country: "SG" });
  });

  it("keeps the plan they've chosen since the page opened", async () => {
    fields.plan = "yearly";
    plan = "monthly";
    await load();
    expect(choose("NZ")).toEqual({ plan: "monthly", country: "NZ" });
  });

  it("puts the focus back on it afterwards, once", async () => {
    await load();
    expect(country.focus).not.toHaveBeenCalled();
    choose("NZ");
    await load();
    expect(country.focus).toHaveBeenCalledTimes(1);
    await load();
    expect(country.focus).not.toHaveBeenCalled();
  });

  it("works where the browser blocks storage", async () => {
    const blocked = () => { throw new Error("Blocked"); };
    vi.stubGlobal("sessionStorage", { getItem: blocked, setItem: blocked, removeItem: blocked });
    await load();
    expect(choose("SG")).toEqual({ country: "SG" });
  });

  it("isn't on other pages", async () => {
    await expect(load({ onPage: false })).resolves.toBeUndefined();
  });
});
