import { DAY } from "./config";

/** Reads YYYY-MM-DD as a UTC day, or returns null if it is not a real date. */
export function parseDate(value: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00Z`);
  if (Number.isNaN(time)) return null;
  return new Date(time).toISOString().slice(0, 10) === value ? time : null;
}

export const isoDate = (time: number) => new Date(time).toISOString().slice(0, 10);

/** Every date from start to end, both included. */
export function eachDay(start: string, end: string): string[] {
  const first = parseDate(start)!;
  const count = Math.round((parseDate(end)! - first) / DAY) + 1;
  return Array.from({ length: count }, (_, i) => isoDate(first + i * DAY));
}

const format = (options: Intl.DateTimeFormatOptions) => {
  const formatter = new Intl.DateTimeFormat("en-AU", { ...options, timeZone: "UTC" });
  return (date: string) => formatter.format(parseDate(date)!);
};
export const weekday = format({ weekday: "long" });
export const dayMonth = format({ day: "numeric", month: "long" });
export const fullDate = format({ day: "numeric", month: "long", year: "numeric" });

export function dateRange(start: string, end: string): string {
  if (start === end) return fullDate(start);
  if (start.slice(0, 7) === end.slice(0, 7)) return `${Number(start.slice(8))} to ${fullDate(end)}`;
  return start.slice(0, 4) === end.slice(0, 4)
    ? `${dayMonth(start)} to ${fullDate(end)}`
    : `${fullDate(start)} to ${fullDate(end)}`;
}

/** A moment as the date where the customer is. The year only shows when it is far enough off, either way, to be unclear. */
export function localDate(ms: number, timeZone: string, now = Date.now()): string {
  const year = Math.abs(ms - now) > 180 * DAY ? "numeric" : undefined;
  return new Intl.DateTimeFormat("en-AU", { day: "numeric", month: "long", year, timeZone }).format(ms);
}

/** The same with the year always there, for something to keep. */
export const localFullDate = (ms: number, timeZone: string): string =>
  new Intl.DateTimeFormat("en-AU", { day: "numeric", month: "long", year: "numeric", timeZone }).format(ms);

/** The same moment a year later, which Stripe counts in UTC. A year after 29 February is 28 February. */
export function yearAfter(ms: number): number {
  const date = new Date(ms), month = date.getUTCMonth();
  date.setUTCFullYear(date.getUTCFullYear() + 1);
  if (date.getUTCMonth() !== month) date.setUTCDate(0);
  return date.getTime();
}

export const daysLabel = (n: number) => (n === 1 ? "1 day" : `${n} days`);
