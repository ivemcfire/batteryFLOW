import { FLOWS } from '@batteryflow/contract/flow';
import type { Energy } from '@batteryflow/contract';
import { describe, expect, it } from 'vitest';
import { labelOf, PERIODS, periodStart, solarShare, startOf } from '../src/energy.ts';

describe('periods', () => {
  const at = (...date: [number, number, number, number?]) => new Date(...date).getTime();
  const thursday = at(2026, 5, 11, 15);

  it('start at local midnight, and 3 days with the day before yesterday', () => {
    expect(startOf('Today', thursday)).toBe(at(2026, 5, 11));
    expect(startOf('3 days', thursday)).toBe(at(2026, 5, 9));
    expect(startOf('Month', thursday)).toBe(at(2026, 5, 1));
    expect(startOf('Year', thursday)).toBe(at(2026, 0, 1));
  });

  it('take 3 days across January 1st', () => {
    expect(startOf('3 days', at(2027, 0, 1, 23))).toBe(at(2026, 11, 30));
  });
});

describe('periods of a simulated site', () => {
  const DAY = 86_400_000;
  const newYear = new Date(2027, 0, 1, 0, 7).getTime();

  it('are the last 24 hours, 3, 30 and 365 days', () => {
    const quarter = new Date(2027, 0, 1).getTime();
    expect(PERIODS.map((p) => quarter - periodStart(p, newYear, true))).toEqual([DAY, 3 * DAY, 30 * DAY, 365 * DAY]);
  });

  it('are the same for everyone within a quarter of an hour', () => {
    const starts = Array.from({ length: 60 }, (_, i) => periodStart('Today', newYear + i * 60_000, true));
    expect(new Set(starts).size).toBe(5);
    for (const s of starts) expect(s % (15 * 60_000)).toBe(0);
  });

  it('leave those of a real site by the calendar, with their names', () => {
    for (const p of PERIODS) {
      expect(periodStart(p, newYear, false)).toBe(startOf(p, newYear));
      expect(labelOf(p, false)).toBe(p);
    }
    expect(PERIODS.map((p) => labelOf(p, true))).toEqual(['Day', '3 days', 'Month', 'Year']);
  });
});

describe('solar share', () => {
  const kwh = (some: Partial<Energy['kwh']>) => ({ ...Object.fromEntries(FLOWS.map((f) => [f, 0])), ...some }) as Energy['kwh'];
  it('counts solar used directly and stored', () => {
    expect(solarShare(kwh({ used: 10, 'solar-house': 2, 'solar-battery': 3, 'solar-grid': 4 }))).toBe(0.5);
  });
  it('does not count a battery charged from the grid', () => {
    expect(solarShare(kwh({ used: 10, 'battery-house': 10, 'grid-battery': 10 }))).toBe(0);
  });
  it('stops at everything', () => expect(solarShare(kwh({ used: 5, 'solar-battery': 9 }))).toBe(1));
  it('is unknown when nothing was used', () => expect(solarShare(kwh({}))).toBeNull());
});
