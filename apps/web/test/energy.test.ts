import { FLOWS } from '@batteryflow/contract/flow';
import type { Energy } from '@batteryflow/contract';
import { describe, expect, it } from 'vitest';
import { selfPowered, startOf } from '../src/energy.ts';

describe('periods', () => {
  const at = (...date: [number, number, number, number?]) => new Date(...date).getTime();
  const thursday = at(2026, 5, 11, 15);

  it('start at local midnight, and weeks on Monday', () => {
    expect(startOf('Today', thursday)).toBe(at(2026, 5, 11));
    expect(startOf('Week', thursday)).toBe(at(2026, 5, 8));
    expect(startOf('Month', thursday)).toBe(at(2026, 5, 1));
    expect(startOf('Year', thursday)).toBe(at(2026, 0, 1));
  });

  it('keep a Sunday in the week that began six days earlier', () => {
    expect(startOf('Week', at(2026, 5, 14, 23))).toBe(at(2026, 5, 8));
  });
});

describe('self-powered', () => {
  const kwh = (some: Partial<Energy['kwh']>) => ({ ...Object.fromEntries(FLOWS.map((f) => [f, 0])), ...some }) as Energy['kwh'];
  it('is the share that did not come from the grid', () => {
    expect(selfPowered(kwh({ 'solar-house': 2, 'battery-house': 1, 'grid-house': 1 }))).toBe(0.75);
  });
  it('is unknown when nothing was used', () => expect(selfPowered(kwh({}))).toBeNull());
});
