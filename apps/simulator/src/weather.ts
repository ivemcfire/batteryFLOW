import type { ForecastDay } from '@batteryflow/contract';
import { noise } from './noise.ts';

const DAY_MS = 86_400_000;
const FORECAST_DAYS = 7;

// How often each kind of day comes up, and how much of the clear-sky solar it leaves.
const KINDS = [
  { condition: 'sunny', upTo: 0.35, light: 1 },
  { condition: 'partly-cloudy', upTo: 0.6, light: 0.85 },
  { condition: 'cloudy', upTo: 0.72, light: 0.6 },
  { condition: 'rain', upTo: 1, light: 0.4 },
] as const;

const kindOf = (day: number) => {
  const n = noise(day + 9_001);
  return KINDS.find((k) => n <= k.upTo)!;
};

/** Share of clear-sky solar on a day, counted in whole days since 1970 in the house's own time. */
export const daylight = (day: number) => kindOf(day).light;

/** The invented weather for a week from `day`. The same day always gets the same weather. */
export function forecast(day: number): ForecastDay[] {
  return Array.from({ length: FORECAST_DAYS }, (_, i) => {
    const d = day + i;
    const { condition, light } = kindOf(d);
    const highC = Math.round(11 + 8 * light + 4 * noise(d + 77));
    return {
      date: new Date(d * DAY_MS).toISOString().slice(0, 10),
      condition,
      highC,
      lowC: highC - Math.round(5 + 4 * noise(d + 991)),
      rainMm: condition === 'rain' ? Math.round(20 + 160 * noise(d + 5)) / 10 : 0,
    };
  });
}
