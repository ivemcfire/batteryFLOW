import { FLOWS } from '@batteryflow/contract/flow';
import type { Energy } from '@batteryflow/contract';
import { describe, expect, it } from 'vitest';
import { solarShare, startOf } from '../src/energy.ts';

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
