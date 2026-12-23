import type { Sample } from '@batteryflow/contract';
import { FLOWS, flowPowers, type Flow } from '@batteryflow/contract/flow';
import { describe, expect, it } from 'vitest';
import { costsOf, efficiencyOf } from '../../api/src/costs.ts';
import { nightOf, Tariff } from '../../api/src/tariff.ts';
import { DAY_MS, hourOf } from '../src/clock.ts';
import { House } from '../src/house.ts';

const STEP = 5 * 60_000;
const START = Date.UTC(2026, 0, 1);
const DAYS = 367;
const PER_DAY = DAY_MS / STEP;

const tariff = Tariff.parse({ currency: 'EUR', timeZone: 'Europe/Athens', day: 0.29, night: 0.17, export: 0.07, nightHours: [{ from: '23:00', to: '07:00' }] });
const isNight = nightOf(tariff);

/** Two sums per flow, at the day price and at the night price, up to each step. */
type Kwh = Record<Flow, { day: number; night: number }>;
const house = new House();
const samples: Sample[] = [];
const upTo: Kwh[] = [Object.fromEntries(FLOWS.map((f) => [f, { day: 0, night: 0 }])) as Kwh];
for (let i = 0; i < DAYS * PER_DAY; i++) {
  const s = house.sample(START + (i + 1) * STEP);
  const night = isNight(s.ts - STEP);
  const powers = flowPowers(s);
  const before = upTo[i]!;
  samples.push(s);
  upTo.push(Object.fromEntries(FLOWS.map((f) => {
    const kwh = powers[f] / 12_000;
    return [f, { day: before[f].day + (night ? 0 : kwh), night: before[f].night + (night ? kwh : 0) }];
  })) as Kwh);
}
const between = (from: number, to: number) => Object.fromEntries(FLOWS.map((f) => [f, {
  day: upTo[to]![f].day - upTo[from]![f].day, night: upTo[to]![f].night - upTo[from]![f].night,
}])) as Kwh;
const year = between(0, samples.length);
const efficiency = efficiencyOf(year, DAYS);

// Every figure on the page, and the least it may be in 24 hours: kWh, then euros.
const LEAST = {
  produced: 15, used: 15, imported: 6, exported: 2, charged: 8, discharged: 7, car: 5,
  'solar-house': 4, 'solar-battery': 3, 'solar-grid': 2, 'battery-house': 7, 'grid-house': 2, 'grid-battery': 3,
  cost: 1, income: 0.14, solar: 1.5, stored: 0.1,
};

describe('any 24 hours of a year', () => {
  it('have some of everything in them', () => {
    const least = Object.fromEntries(Object.keys(LEAST).map((k) => [k, { v: Infinity, at: '' }])) as Record<keyof typeof LEAST, { v: number; at: string }>;
    // 145 minutes at a time, so that every time of day has its turn.
    for (let to = PER_DAY; to <= samples.length; to += 29) {
      const kwh = between(to - PER_DAY, to);
      const into = kwh.charged.day + kwh.charged.night;
      const { money } = costsOf(kwh, tariff, into >= kwh.discharged.day + kwh.discharged.night ? kwh : year, efficiency);
      for (const k of Object.keys(LEAST) as (keyof typeof LEAST)[]) {
        const v = k in kwh ? kwh[k as Flow].day + kwh[k as Flow].night : money![k as 'cost'];
        if (v < least[k].v) least[k] = { v, at: new Date(START + to * STEP).toISOString() };
      }
    }
    for (const [k, min] of Object.entries(LEAST)) expect(least[k as keyof typeof LEAST].v, `${k} until ${least[k as keyof typeof LEAST].at}`).toBeGreaterThan(min);
  });

  it('take the battery up to where it balances, and never near empty', () => {
    for (let to = PER_DAY; to <= samples.length; to += PER_DAY) {
      const soc = samples.slice(to - PER_DAY, to).map((s) => s.soc);
      expect(Math.max(...soc)).toBeGreaterThan(97);
      expect(Math.min(...soc)).toBeGreaterThan(25);
      expect(Math.min(...soc)).toBeLessThan(75);
    }
  });
});

it('loses something in the battery', () => {
  expect(efficiency).toBeGreaterThan(0.85);
  expect(efficiency).toBeLessThan(0.95);
});

it('balances power in every sample', () => {
  expect(samples.filter((s) => s.pvW + s.gridW !== s.loadW + s.batteryW)).toEqual([]);
});

it('feeds the house from the battery all evening and night, but for the hours it charges in', () => {
  for (const s of samples) {
    const hour = hourOf(s.ts);
    if (hour >= 20 || hour < 2.5 || (hour >= 5 && hour < 6)) expect(s.batteryW, new Date(s.ts).toISOString()).toBeLessThan(0);
  }
});
