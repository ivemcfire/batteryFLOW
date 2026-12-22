import type { Point } from '@batteryflow/contract';
import { split, type Route } from './flow.ts';

export function sinceMidnight(points: Point[], now: number) {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  return points.filter((p) => p.ts >= midnight);
}

/** kWh through each meter. Grid and battery are counted by direction, whatever the other end was. */
export function totals(points: Point[], bucketMs: number) {
  const t = { imported: 0, exported: 0, produced: 0, charged: 0, discharged: 0, used: 0, car: 0 };
  const kwh = bucketMs / 3_600_000 / 1000;
  for (const p of points) {
    t.imported += Math.max(0, p.gridW) * kwh;
    t.exported += Math.max(0, -p.gridW) * kwh;
    t.produced += p.pvW * kwh;
    t.charged += Math.max(0, p.batteryW) * kwh;
    t.discharged += Math.max(0, -p.batteryW) * kwh;
    t.used += p.loadW * kwh;
    t.car += (p.evW ?? 0) * kwh;
  }
  return t;
}

export type RouteEnergy = Record<`${Route['from']}-${Route['to']}`, number>;

/** kWh along each route. Each point is the average over `bucketMs`. */
export function routeEnergy(points: Point[], bucketMs: number): RouteEnergy {
  const sum: RouteEnergy = {
    'solar-house': 0, 'solar-battery': 0, 'solar-grid': 0,
    'battery-house': 0, 'battery-battery': 0, 'battery-grid': 0,
    'grid-house': 0, 'grid-battery': 0, 'grid-grid': 0,
  };
  for (const p of points) for (const r of split(p)) sum[`${r.from}-${r.to}`] += (r.w * bucketMs) / 3_600_000 / 1000;
  return sum;
}

/** Share of house use that did not come from the grid, 0 to 1. Null when nothing was used. */
export function selfPowered(e: RouteEnergy) {
  const house = e['solar-house'] + e['battery-house'] + e['grid-house'];
  return house > 0 ? 1 - e['grid-house'] / house : null;
}
