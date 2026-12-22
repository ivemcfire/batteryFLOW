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

/** Share of house use that did not come from the grid, 0 to 1. Null when nothing was used. */
export function selfPowered(kwh: Energy['kwh']) {
  const house = kwh['solar-house'] + kwh['battery-house'] + kwh['grid-house'];
  return house > 0 ? 1 - kwh['grid-house'] / house : null;
}
