import { describe, expect, it } from 'vitest';
import { flows, routes } from '../src/flow.ts';

describe('flows', () => {
  it('shows solar charging the battery and exporting', () => {
    expect(flows({ pvW: 5000, loadW: 800, batteryW: 3000, gridW: -1200 })).toEqual({
      solar: 'toInverter', grid: 'fromInverter', battery: 'fromInverter', house: 'fromInverter',
    });
  });

  it('shows the battery supplying the house in the evening', () => {
    expect(flows({ pvW: 0, loadW: 900, batteryW: -900, gridW: 0 })).toEqual({
      solar: 'idle', grid: 'idle', battery: 'toInverter', house: 'fromInverter',
    });
  });

  it('shows an import from the grid', () => {
    expect(flows({ pvW: 0, loadW: 1500, batteryW: 0, gridW: 1500 })).toEqual({
      solar: 'idle', grid: 'toInverter', battery: 'idle', house: 'fromInverter',
    });
  });

  it('moves nothing when everything is idle, ignoring sensor noise', () => {
    expect(flows({ pvW: 12, loadW: 30, batteryW: -25, gridW: 16 })).toEqual({
      solar: 'idle', grid: 'idle', battery: 'idle', house: 'idle',
    });
  });
});

describe('routes', () => {
  it('splits solar between house, battery and grid', () => {
    expect(routes({ pvW: 5000, loadW: 800, batteryW: 3000, gridW: -1200 })).toEqual([
      { from: 'solar', to: 'house', w: 800 },
      { from: 'solar', to: 'battery', w: 3000 },
      { from: 'solar', to: 'grid', w: 1200 },
    ]);
  });

  it('shares the evening load between battery and grid', () => {
    expect(routes({ pvW: 0, loadW: 4000, batteryW: -3000, gridW: 1000 })).toEqual([
      { from: 'battery', to: 'house', w: 3000 },
      { from: 'grid', to: 'house', w: 1000 },
    ]);
  });

  it('charges the battery from the grid at night', () => {
    expect(routes({ pvW: 0, loadW: 500, batteryW: 2000, gridW: 2500 })).toEqual([
      { from: 'grid', to: 'house', w: 500 },
      { from: 'grid', to: 'battery', w: 2000 },
    ]);
  });

  it('sends spare battery power to the grid', () => {
    expect(routes({ pvW: 0, loadW: 500, batteryW: -2000, gridW: -1500 })).toEqual([
      { from: 'battery', to: 'house', w: 500 },
      { from: 'battery', to: 'grid', w: 1500 },
    ]);
  });

  it('shows no route for sensor noise', () => {
    expect(routes({ pvW: 12, loadW: 30, batteryW: -25, gridW: 16 })).toEqual([]);
  });
});
