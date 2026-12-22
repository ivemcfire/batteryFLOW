import type { ForecastDay } from '@batteryflow/contract';
import { expect, it } from 'vitest';
import { upcoming } from '../src/Weather.tsx';

it('drops days that have passed and keeps today', () => {
  const day = (date: string): ForecastDay => ({ date, condition: 'sunny', highC: 10, lowC: 5, rainMm: 0 });
  const now = new Date(2026, 5, 10, 12).getTime();
  expect(upcoming(['2026-06-09', '2026-06-10', '2026-06-11'].map(day), now).map((d) => d.date)).toEqual(['2026-06-10', '2026-06-11']);
});
