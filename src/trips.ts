import { DAY, type Env, FREE_PLANS_PER_MONTH, PLANS_PER_DAY, PLANS_PER_USER_PER_DAY } from "./config";
import type { Plan, PlanDay } from "./planner";

type Row = { id: string; place: string; start_date: string; end_date: string; plan: string };
export type Trip = { id: string; place: string; start: string; end: string; plan: Plan };

const toTrip = (row: Row): Trip => ({
  id: row.id, place: row.place, start: row.start_date, end: row.end_date, plan: JSON.parse(row.plan),
});

/** Whether this could be a trip's ID. Whose trip it is can only be told by looking it up. */
export const isTripId = (value: string | undefined): value is string =>
  value !== undefined && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);

export async function listTrips(env: Env, userId: string): Promise<Trip[]> {
  const { results } = await env.DB.prepare("SELECT * FROM trips WHERE user_id = ? ORDER BY start_date, created_at")
    .bind(userId).all<Row>();
  return results.map(toTrip);
}

export async function getTrip(env: Env, userId: string, id: string): Promise<Trip | null> {
  const row = await env.DB.prepare("SELECT * FROM trips WHERE user_id = ? AND id = ?").bind(userId, id).first<Row>();
  return row && toTrip(row);
}

export async function addTrip(
  env: Env, userId: string, place: string, start: string, end: string, plan: Plan,
): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO trips (id, user_id, place, start_date, end_date, plan, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).bind(id, userId, place, start, end, JSON.stringify(plan), Date.now()).run();
  return id;
}

/** Replaces one day of a trip and leaves the rest alone. */
export async function saveDay(env: Env, userId: string, id: string, index: number, day: PlanDay): Promise<void> {
  await env.DB.prepare("UPDATE trips SET plan = json_replace(plan, ?, json(?)) WHERE id = ? AND user_id = ?")
    .bind(`$.days[${index}]`, JSON.stringify(day), id, userId).run();
}

export async function deleteTrip(env: Env, userId: string, id: string): Promise<void> {
  await env.DB.prepare("DELETE FROM trips WHERE id = ? AND user_id = ?").bind(id, userId).run();
}

/** Midnight UTC on the 1st, for this month (0) or a later one. */
const monthStart = (ahead = 0) => {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + ahead, 1);
};
export const plansReset = () => new Date(monthStart(1)).toISOString().slice(0, 10);

export async function plansLeft(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS used FROM plan_requests WHERE user_id = ? AND counted = 1 AND created_at >= ?",
  ).bind(userId, monthStart()).first<{ used: number }>();
  return Math.max(0, FREE_PLANS_PER_MONTH - row!.used);
}

/**
 * Claims one AI plan. The check and the claim are one database step, so clicking twice
 * can't get someone past a limit.
 */
export async function claimPlan(env: Env, userId: string, premium: boolean): Promise<string | "monthly" | "daily"> {
  const now = Date.now();
  const id = crypto.randomUUID();
  await env.DB.prepare("DELETE FROM plan_requests WHERE created_at < ?").bind(Math.min(monthStart(), now - DAY)).run();
  const result = await env.DB.prepare(
    `INSERT INTO plan_requests (id, user_id, created_at) SELECT ?1, ?2, ?3
     WHERE (SELECT COUNT(*) FROM plan_requests WHERE user_id = ?2 AND counted = 1 AND created_at >= ?4) < ?5
       AND (SELECT COUNT(*) FROM plan_requests WHERE user_id = ?2 AND created_at > ?6) < ?7
       AND (SELECT COUNT(*) FROM plan_requests WHERE created_at > ?6) < ?8`,
  ).bind(
    id, userId, now, monthStart(), premium ? Number.MAX_SAFE_INTEGER : FREE_PLANS_PER_MONTH,
    now - DAY, PLANS_PER_USER_PER_DAY, PLANS_PER_DAY,
  ).run();
  if (result.meta.changes > 0) return id;
  return !premium && (await plansLeft(env, userId)) === 0 ? "monthly" : "daily";
}

/** Gives a monthly plan back after a failure. It still counts towards the daily caps. */
export async function refundPlan(env: Env, claimId: string): Promise<void> {
  await env.DB.prepare("UPDATE plan_requests SET counted = 0 WHERE id = ?").bind(claimId).run();
}
