import { ForecastDay, PackDetails, Sample } from '@batteryflow/contract';
import { describe, expect, it, vi } from 'vitest';
import { DAY_MS, dayOf, hourOf } from '../src/clock.ts';
import { House } from '../src/house.ts';
import { fillBefore, past } from '../src/past.ts';
import { forecast } from '../src/weather.ts';

const MIN = 60_000;
const STEP = 5 * MIN;
const JANUARY = Date.UTC(2027, 0, 11);
const JULY = Date.UTC(2026, 6, 6);
const house = new House();
const week = (start: number) => Array.from({ length: 7 * 288 }, (_, i) => house.sample(start + i * STEP));
const seasons = [['January', week(JANUARY)], ['July', week(JULY)]] as const;
const kwh = (samples: Sample[], of: (s: Sample) => number) => samples.reduce((sum, s) => sum + of(s), 0) / 12_000;

it('keeps the clock of the house, summer time included', () => {
  expect(hourOf(Date.UTC(2026, 2, 29, 0, 59))).toBeCloseTo(2.98, 1);
  expect(hourOf(Date.UTC(2026, 2, 29, 1))).toBe(4);
  expect(hourOf(Date.UTC(2026, 9, 25, 0, 59))).toBeCloseTo(3.98, 1);
  expect(hourOf(Date.UTC(2026, 9, 25, 1))).toBe(3);
  expect(dayOf(Date.UTC(2026, 6, 1, 21))).toBe(dayOf(Date.UTC(2026, 6, 2, 3)));
});

describe.each(seasons)('house in %s', (name, samples) => {
  it('always produces samples the contract accepts, and never lets a pack drop out', () => {
    for (const s of samples) {
      expect(Sample.safeParse(s).success).toBe(true);
      expect(s.packs).toHaveLength(5);
    }
  });

  it('balances power: solar + grid = house + battery', () => {
    for (const s of samples) expect(s.pvW + s.gridW).toBe(s.loadW + s.batteryW);
  });

  it('has packs that agree with the battery as a whole', () => {
    for (const s of samples) {
      expect(Math.abs(s.packs.reduce((sum, p) => sum + p.voltage * p.current, 0) - s.batteryW)).toBeLessThan(3);
      expect(s.packs.reduce((sum, p) => sum + p.soc, 0) / 5).toBeCloseTo(s.soc, 0);
    }
  });

  it('moves its level by what goes in and out, less what storing loses', () => {
    const { soc } = samples[0]!;
    const stored = kwh(samples, (s) => Math.max(0, s.batteryW)) * 0.95 + kwh(samples, (s) => Math.min(0, s.batteryW)) / 0.95;
    expect(samples.at(-1)!.soc - soc).toBeCloseTo((stored / 25.6) * 100, -1);
  });

  it('tells details that fit the sample, with nothing missing', () => {
    for (const s of samples.filter((_, i) => i % 7 === 0)) {
      for (const [i, d] of house.details(s.ts).entries()) {
        const p = s.packs[i]!;
        expect(PackDetails.safeParse(d).success).toBe(true);
        const cells = d.cells as number[];
        expect([d.id, cells.length, Math.min(...cells), Math.max(...cells)]).toEqual([p.id, 16, p.cellMinV, p.cellMaxV]);
        expect(Math.abs(cells.reduce((a, b) => a + b) - p.voltage)).toBeLessThan(0.006);
        expect(d.remainingAh).toBeCloseTo((p.soc / 100) * p.capacityAh, 1);
        expect(d.temps[2]!.c).toBeGreaterThan(d.temps[0]!.c);
        expect(d.balancing!.on).toBe(p.soc > 95);
        if (d.balancing!.on) expect(d.balancing).toMatchObject({ currentA: expect.any(Number), percent: expect.any(Number) });
        expect(d.heating).toBe(p.tempC < 5);
        expect(d.cycles).toBeGreaterThan(100);
        const gap = p.cellMaxV! - p.cellMinV!;
        if (p.soc < 90) expect(gap).toBeLessThan(0.015);
        if (p.soc > 99.5) expect(gap).toBeGreaterThan(0.025);
      }
    }
  });

  it('charges the car every day, at midday and at night', () => {
    for (let d = 0; d < 6; d++) {
      const charging = samples.filter((s) => dayOf(s.ts) === dayOf(samples[0]!.ts) + 1 + d && s.evW! > 0);
      expect(kwh(charging, (s) => s.evW!), name).toBeGreaterThan(4);
      expect(kwh(charging, (s) => s.evW!), name).toBeLessThan(15);
      expect(charging.some((s) => hourOf(s.ts) > 12 && hourOf(s.ts) < 13)).toBe(true);
      expect(charging.some((s) => hourOf(s.ts) >= 23 || hourOf(s.ts) < 2)).toBe(true);
    }
  });
});

it('buys for the battery at night only, and has a mild winter', () => {
  const [january, july] = seasons.map(([, samples]) => samples) as [Sample[], Sample[]];
  const night = (s: Sample) => hourOf(s.ts) >= 23 || hourOf(s.ts) < 7;
  const intoBattery = (s: Sample) => Math.max(0, Math.min(s.gridW, s.batteryW));
  for (const samples of [january, july]) {
    expect(kwh(samples.filter(night), intoBattery)).toBeGreaterThan(20);
    expect(kwh(samples.filter((s) => !night(s)), intoBattery)).toBeLessThan(0.1);
  }
  const ratio = kwh(july, (s) => s.pvW) / kwh(january, (s) => s.pvW);
  expect(ratio).toBeGreaterThan(1.1);
  expect(ratio).toBeLessThan(2);
});

it('depends on nothing but the time', () => {
  const moments = [JANUARY + 12_345_000, JULY, JANUARY + 10_000, JULY + 86_390_000, JULY - 100 * DAY_MS];
  for (const ts of moments) {
    expect(house.sample(ts)).toEqual(new House().sample(ts));
    expect(house.details(ts)).toEqual(new House().details(ts));
  }
});

describe('weather', () => {
  it('forecasts a week the contract accepts, starting on the given day', () => {
    const days = forecast(dayOf(JANUARY));
    expect(days).toHaveLength(7);
    expect(days[0]!.date).toBe('2027-01-11');
    for (const d of days) {
      expect(ForecastDay.safeParse(d).success).toBe(true);
      expect(d.lowC).toBeLessThan(d.highC);
    }
  });

  it('does not change its mind about a day', () => {
    expect(forecast(dayOf(JANUARY) + 1)[0]).toEqual(forecast(dayOf(JANUARY))[1]);
  });

  it('is a little warmer in summer, and mild all year', () => {
    expect(forecast(dayOf(JULY))[3]!.highC).toBeGreaterThan(forecast(dayOf(JANUARY))[3]!.highC + 3);
    for (let d = 0; d < 366; d += 7) {
      for (const { condition, highC, lowC } of forecast(dayOf(JANUARY) + d)) {
        expect(condition).not.toBe('snow');
        expect(highC).toBeGreaterThan(13);
        expect(highC).toBeLessThan(33);
        expect(lowC).toBeGreaterThan(4);
      }
    }
  });
});

it('recreates the past in even steps, finer when it is short', () => {
  const minutes = (from: number, to: number) => {
    const ts = [...past(house, from, to)].flat().map((s) => s.ts);
    expect(ts[0]).toBeGreaterThan(from);
    expect(ts.at(-1)).toBeLessThan(to);
    return new Set(ts.slice(1).map((t, i) => (t - ts[i]!) / MIN));
  };
  expect(minutes(JULY - 6 * 60 * MIN, JULY)).toEqual(new Set([1]));
  expect(minutes(JULY - 5 * DAY_MS, JULY)).toEqual(new Set([5]));
});

it('has the same energy in coarse samples as in fine ones', () => {
  const day = (step: number) => Array.from({ length: DAY_MS / step }, (_, i) => house.sample(JULY - 3 * 3_600_000 + (i + 1) * step)); // from local midnight
  for (const field of ['pvW', 'loadW', 'evW'] as const) {
    const total = (step: number) => day(step).reduce((sum, s) => sum + s[field]!, 0) * step / 3.6e9;
    expect(Math.abs(total(STEP) - total(10_000)) / total(10_000), field).toBeLessThan(0.05);
  }
});

describe('filling in the past', () => {
  function platform(held: number[], failOn = 0) {
    let sends = 0;
    return {
      held,
      sends: () => sends,
      oldest: async () => (held.length > 0 ? Math.min(...held) : null),
      send: async (samples: Sample[]) => {
        if (++sends === failOn) throw new Error('down');
        expect(samples.map((s) => s.ts)).toEqual(samples.map((s) => s.ts).toSorted((a, b) => a - b));
        held.push(...samples.map((s) => s.ts));
      },
    };
  }
  const from = JULY - 4 * DAY_MS;
  const complete = (held: number[]) => {
    const ts = held.toSorted((a, b) => a - b);
    expect(new Set(ts).size).toBe(ts.length); // nothing twice
    expect(ts[0]).toBe(from + STEP);
    expect(Math.max(...ts.slice(1).map((t, i) => t - ts[i]!))).toBe(STEP);
  };

  it('goes back from the first sample held, and does nothing the next time', async () => {
    const p = platform([JULY + 10_000]);
    expect(await fillBefore(p, house, from, 0, 0)).toBe(3); // 1152 in batches of 500
    complete(p.held);
    expect(await fillBefore(p, house, from, 0, 0)).toBe(0);
    expect(await fillBefore(p, house, from + 5 * DAY_MS, 0, 0)).toBe(0);
  });

  it('carries on after a failure, without a hole', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const p = platform([JULY], 2);
    await fillBefore(p, house, from, 0, 0);
    complete(p.held);
    expect(log).toHaveBeenCalledOnce();
  });

  it('waits for the first live sample', async () => {
    const p = platform([]);
    setTimeout(() => p.held.push(JULY), 20);
    await fillBefore(p, house, from, 0, 5);
    complete(p.held);
  });
});
