import type { Energy } from '@batteryflow/contract';

export const PERIODS = ['Today', 'Week', 'Month', 'Year'] as const;
export type Period = (typeof PERIODS)[number];

/** What a period is called: a simulated site's first one is not today, but the last 24 hours. */
export const labelOf = (period: Period, simulated: boolean) => (simulated && period === 'Today' ? 'Day' : period);

const ROLLING_DAYS: Record<Period, number> = { Today: 1, Week: 7, Month: 30, Year: 365 };
/** Everyone who looks within the same quarter of an hour asks for the same totals, so the API adds them up once. */
const ROLLING_STEP_MS = 15 * 60_000;

/**
 * Where a period begins. For a real site that is by the calendar. A simulated one is there to be looked at, also
 * just after midnight or on January 1st, so its periods are the last 24 hours and the last 7, 30 and 365 days.
 */
export function periodStart(period: Period, now: number, simulated: boolean) {
  if (!simulated) return startOf(period, now);
  return Math.floor(now / ROLLING_STEP_MS) * ROLLING_STEP_MS - ROLLING_DAYS[period] * 86_400_000;
}

/** Local midnight at the start of today, this week (Monday), this month or this year. */
export function startOf(period: Period, now: number) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  if (period === 'Week') d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  if (period === 'Month') d.setDate(1);
  if (period === 'Year') d.setMonth(0, 1);
  return d.getTime();
}

/**
 * Share of house use covered by solar, 0 to 1: solar kept at home, used directly or stored, against what the
 * house used. Battery energy charged from the grid does not count. Null when nothing was used.
 */
export function solarShare(kwh: Energy['kwh']) {
  return kwh.used > 0 ? Math.min(1, (kwh['solar-house'] + kwh['solar-battery']) / kwh.used) : null;
}
