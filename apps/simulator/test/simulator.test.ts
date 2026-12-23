import { ForecastDay, PackDetails, Sample } from '@batteryflow/contract';
import { describe, expect, it } from 'vitest';
import { dayOf, details, House } from '../src/house.ts';
import { past } from '../src/past.ts';
import { forecast } from '../src/weather.ts';

const START = 1_800_000_000_000;

describe('house', () => {
  const house = new House(START);
  const day = Array.from({ length: 1440 }, (_, i) => house.sample(START + i * 60_000));

  it('always produces samples the contract accepts', () => {
    for (const s of day) expect(Sample.safeParse(s).success).toBe(true);
  });

  it('tells details that fit the sample', () => {
    const { packs } = day[720]!;
    for (const [i, d] of details(day[720]!).entries()) {
      expect(PackDetails.safeParse(d).success).toBe(true);
      expect([d.id, Math.min(...d.cells as number[]), Math.max(...d.cells as number[])]).toEqual([packs[i]!.id, packs[i]!.cellMinV, packs[i]!.cellMaxV]);
    }
  });

  it('balances power: solar + grid = house + battery', () => {
    for (const s of day) expect(s.pvW + s.gridW).toBe(s.loadW + s.batteryW);
  });

  it('charges and discharges over a day', () => {
    const socs = day.map((s) => s.soc);
    expect(Math.max(...socs) - Math.min(...socs)).toBeGreaterThan(15);
  });

  it('charges the car only from a well-charged battery, on most days but never all day', () => {
    const week = new House(START);
    const samples = Array.from({ length: 7 * 288 }, (_, i) => week.sample(START + i * 300_000));
    const charging = samples.filter((s) => s.evW! > 0);
    expect(charging.length / samples.length).toBeGreaterThan(0.08);
    expect(charging.length / samples.length).toBeLessThan(0.4);
    for (const s of charging) {
      expect(s.soc).toBeGreaterThanOrEqual(64);
      expect(s.loadW).toBeGreaterThan(s.evW!);
    }
  });

  it('agrees with a house started later, so a restart leaves no visible step', () => {
    const later = new House(START + 12 * 3_600_000).sample(START + 12 * 3_600_000);
    expect(Math.abs(later.soc - day[720]!.soc)).toBeLessThan(5);
  });
});

describe('weather', () => {
  it('forecasts a week the contract accepts, starting on the given day', () => {
    const week = forecast(dayOf(START));
    expect(week).toHaveLength(7);
    expect(week[0]!.date).toBe('2027-01-15');
    for (const d of week) {
      expect(ForecastDay.safeParse(d).success).toBe(true);
      expect(d.lowC).toBeLessThan(d.highC);
    }
  });

  it('does not change its mind about a day', () => {
    expect(forecast(dayOf(START) + 1)[0]).toEqual(forecast(dayOf(START))[1]);
  });
});

it('recreates the past in even steps, finer when it is short', () => {
  const minutes = (from: number, to: number) => {
    const ts = [...past(from, to)].flat().map((s) => s.ts);
    expect(ts[0]).toBeGreaterThan(from);
    expect(ts.at(-1)).toBeLessThan(to);
    return new Set(ts.slice(1).map((t, i) => (t - ts[i]!) / 60_000));
  };
  expect(minutes(START - 6 * 3_600_000, START)).toEqual(new Set([1]));
  expect(minutes(START - 5 * 86_400_000, START)).toEqual(new Set([5]));
});
