import type { Point } from '@batteryflow/contract';
import { describe, expect, it } from 'vitest';
import { routeEnergy, selfPowered, sinceMidnight, totals } from '../src/energy.ts';

const HOUR = 3_600_000;
const point = (pvW: number, loadW: number, batteryW: number): Point => ({ ts: 0, soc: 50, pvW, loadW, batteryW, gridW: loadW + batteryW - pvW });

describe('energy along each route', () => {
  it('sends solar to the house, then the battery, then the grid', () => {
    const e = routeEnergy([point(5000, 1000, 3000)], HOUR);
    expect(e).toMatchObject({ 'solar-house': 1, 'solar-battery': 3, 'solar-grid': 1, 'grid-house': 0 });
    expect(selfPowered(e)).toBe(1);
  });

  it('splits an evening between battery and grid', () => {
    const e = routeEnergy([point(0, 4000, -3000)], HOUR);
    expect(e).toMatchObject({ 'solar-house': 0, 'battery-house': 3, 'grid-house': 1 });
    expect(selfPowered(e)).toBe(0.75);
  });

  it('does not count charging from the grid as solar', () => {
    expect(routeEnergy([point(0, 1000, 2000)], HOUR)).toMatchObject({ 'solar-battery': 0, 'grid-battery': 2, 'grid-house': 1 });
  });

  it('has no self-powered figure without any use', () => {
    expect(selfPowered(routeEnergy([], HOUR))).toBeNull();
  });
});

it('keeps only points from the current local day', () => {
  const noon = new Date(2026, 5, 10, 12).getTime();
  const points = [noon - 13 * HOUR, noon - 11 * HOUR, noon].map((ts) => ({ ...point(0, 0, 0), ts }));
  expect(sinceMidnight(points, noon)).toHaveLength(2);
});

describe('totals', () => {
  it('counts each direction of the grid and battery separately', () => {
    const t = totals([point(5000, 1000, 3000), point(0, 4000, -3000)], HOUR);
    expect(t).toEqual({ imported: 1, exported: 1, produced: 5, charged: 3, discharged: 3, used: 5, car: 0 });
  });

  it('adds up the car, which is part of what the house used', () => {
    const t = totals([{ ...point(5000, 4000, 0), evW: 3600 }, point(0, 500, -500)], HOUR);
    expect(t).toMatchObject({ used: 4.5, car: 3.6 });
  });

  it('counts charging from the grid as both imported and charged', () => {
    const t = totals([point(0, 1000, 2000)], HOUR);
    expect(t).toMatchObject({ imported: 3, charged: 2, produced: 0 });
  });
});
