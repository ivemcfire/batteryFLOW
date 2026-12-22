import { ForecastDay, Sample } from '@batteryflow/contract';
import { describe, expect, it } from 'vitest';
import { dayOf, House } from '../src/house.ts';
import { BACKFILL_MS, gapBefore, report } from '../src/reporter.ts';
import { forecast } from '../src/weather.ts';

const START = 1_800_000_000_000;

describe('house', () => {
  const house = new House(START);
  const day = Array.from({ length: 1440 }, (_, i) => house.sample(START + i * 60_000));

  it('always produces samples the contract accepts', () => {
    for (const s of day) expect(Sample.safeParse(s).success).toBe(true);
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

describe('reporter', () => {
  it('sees no gap when the previous sample is recent', () => {
    expect(gapBefore(START, START - 10_000)).toBeNull();
  });

  it('fills a whole day for an empty API, in batches', async () => {
    const batches: number[] = [];
    const live = new House(START).sample(START);
    const past = (from: number, to: number) => {
      expect(to - from).toBe(BACKFILL_MS);
      return Array.from({ length: 1200 }, () => live);
    };
    const filled = await report(START, live, past, async (samples) => {
      batches.push(samples.length);
      return { accepted: samples.length, previousTs: null };
    });
    expect(filled).toBe(1200);
    expect(batches).toEqual([1, 500, 500, 200]);
  });
});
