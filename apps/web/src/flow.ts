import type { Sample } from '@batteryflow/contract';

/** Power at or below this is sensor noise, so nothing is shown as moving. */
export const IDLE_W = 30;

/** Which way power moves between a source and the inverter. */
export type Direction = 'toInverter' | 'fromInverter' | 'idle';

export type Flows = Record<'solar' | 'grid' | 'battery' | 'house', Direction>;

export function flows({ pvW, gridW, batteryW, loadW }: Pick<Sample, 'pvW' | 'gridW' | 'batteryW' | 'loadW'>): Flows {
  const direction = (inward: number): Direction =>
    inward > IDLE_W ? 'toInverter' : inward < -IDLE_W ? 'fromInverter' : 'idle';
  return { solar: direction(pvW), grid: direction(gridW), battery: direction(-batteryW), house: direction(-loadW) };
}

type Source = 'solar' | 'grid' | 'battery';

export interface Route {
  from: Source;
  to: 'house' | 'battery' | 'grid';
  w: number;
}

/**
 * Splits the live figures into who supplies whom. The meters only give a total for each part, so this uses the
 * usual order: solar feeds the house first, then the battery, then the grid.
 */
export function split({ pvW, gridW, batteryW, loadW }: Pick<Sample, 'pvW' | 'gridW' | 'batteryW' | 'loadW'>): Route[] {
  const left = { solar: Math.max(0, pvW), battery: Math.max(0, -batteryW), grid: Math.max(0, gridW) };
  const need = { house: Math.max(0, loadW), battery: Math.max(0, batteryW), grid: Math.max(0, -gridW) };
  const take = (from: Source, to: Route['to']): Route => {
    const w = Math.min(left[from], need[to]);
    left[from] -= w;
    need[to] -= w;
    return { from, to, w };
  };
  return [
    take('solar', 'house'), take('solar', 'battery'), take('solar', 'grid'),
    take('battery', 'house'), take('battery', 'grid'),
    take('grid', 'house'), take('grid', 'battery'),
  ];
}

/** The routes in use right now. */
export const routes = (sample: Parameters<typeof split>[0]) => split(sample).filter((r) => r.w > IDLE_W);
