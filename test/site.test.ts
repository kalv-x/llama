import { beforeEach, expect, it } from "vitest";
import { get, post, resetDb, signIn } from "./helpers";

beforeEach(resetDb);

it("shows the Australian prices", async () => expect(await (await get("/premium")).text()).toContain("A$12"));

it("rejects forms from other sites", async () =>
  expect((await post("/logout", {}, { headers: { origin: "https://evil.test" } })).status).toBe(403));

it("sends signed-out people to sign in", async () =>
  expect((await get("/trips")).headers.get("location")).toBe("/login?next=%2Ftrips"));

it("keeps someone signed in", async () => {
  const { cookie } = await signIn();
  expect((await get("/trips", { cookie })).status).toBe(200);
});
