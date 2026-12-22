import type { Energy } from '@batteryflow/contract';

export const PERIODS = ['Today', 'Week', 'Month', 'Year'] as const;
export type Period = (typeof PERIODS)[number];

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
