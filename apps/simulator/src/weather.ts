import type { ForecastDay } from '@batteryflow/contract';
import { DAY_MS, summerness } from './clock.ts';
import { noise, smooth } from './noise.ts';

const FORECAST_DAYS = 7;

/** How much of the clear-sky solar each kind of day leaves. Rain is a passing shower here. */
const LIGHT = { sunny: 1, 'partly-cloudy': 0.88, cloudy: 0.76, rain: 0.7 } as const;

/** Mostly sunny, and in summer a little more. */
export function skyOf(day: number): keyof typeof LIGHT {
  const n = noise(day + 9_001);
  const sunny = 0.5 + 0.2 * summerness(day);
  if (n <= sunny) return 'sunny';
  if (n <= sunny + 0.2) return 'partly-cloudy';
  return n <= 0.94 ? 'cloudy' : 'rain';
}

/** Share of clear-sky solar on a day, counted in whole days since 1970 in the house's own time. */
export const daylight = (day: number) => LIGHT[skyOf(day)];

/** Average outdoor temperature: mild all year. The coldest weeks come a month after the shortest day. */
export const outdoorC = (day: number) => 14 + 9 * summerness(day - 28) + 5 * (smooth(day, 4, 77) - 0.5);

/** The invented weather for a week from `day`. The same day always gets the same weather. */
export function forecast(day: number): ForecastDay[] {
  return Array.from({ length: FORECAST_DAYS }, (_, i) => {
    const d = day + i;
    const sky = skyOf(d);
    const mean = outdoorC(d);
    return {
      date: new Date(d * DAY_MS).toISOString().slice(0, 10),
      condition: sky,
      highC: Math.round(mean + 2 + 3 * LIGHT[sky]),
      lowC: Math.round(mean - 3 - 2 * LIGHT[sky]),
      rainMm: sky === 'rain' ? Math.round(10 + 50 * noise(d + 5)) / 10 : 0,
    };
  });
}
