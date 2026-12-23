const HOUR = 3_600_000;
export const DAY_MS = 24 * HOUR;

/** 01:00 UTC on the last Sunday of a month, when clocks change in Europe. */
const change = (year: number, month: number) => {
  const last = new Date(Date.UTC(year, month + 1, 0, 1));
  return last.getTime() - last.getUTCDay() * DAY_MS;
};
const changes = new Map<number, [number, number]>();

/** The house's own time, two hours ahead of UTC and three in summer, as milliseconds of a clock without a zone. */
export function local(ts: number) {
  const year = new Date(ts).getUTCFullYear();
  let summer = changes.get(year);
  if (!summer) changes.set(year, (summer = [change(year, 2), change(year, 9)]));
  return ts + (ts >= summer[0] && ts < summer[1] ? 3 : 2) * HOUR;
}

/** Whole days since 1970 in the house's own time. */
export const dayOf = (ts: number) => Math.floor(local(ts) / DAY_MS);
export const hourOf = (ts: number) => (local(ts) % DAY_MS) / HOUR;

/** Where in the year a day is: 0 in the middle of winter, 1 in the middle of summer. */
export const summerness = (day: number) => 0.5 - 0.5 * Math.cos(((day + 10) / 365.25) * 2 * Math.PI);
