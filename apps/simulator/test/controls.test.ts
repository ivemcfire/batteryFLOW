import { ControlState, type PendingCommand } from '@batteryflow/contract';
import { describe, expect, it } from 'vitest';
import { SimulatedControls } from '../src/controls.ts';
import { House } from '../src/house.ts';

const NOON = Date.UTC(2026, 11, 24, 10); // 12:00 at the house
const HOUR = 3_600_000;

describe('the controls of the simulated house', () => {
  let now = NOON;
  const house = new House();
  const controls = new SimulatedControls(house, () => now);
  const run = (command: unknown, expiresAt = now + 60_000) =>
    controls.execute({ id: 'x', expiresAt, command } as PendingCommand);

  it('take the same commands, and refuse what a real site would', () => {
    expect(ControlState.parse(controls.state())).toMatchObject({ enabled: true, chargeFull: false, chargeFullUntil: null });
    expect(run({ control: 'night-target', value: 55 })).toEqual({ outcome: 'done', before: 90, after: 55 });
    expect(run({ control: 'finish-by', value: '08:00' })).toMatchObject({ outcome: 'done' });
    expect(run({ control: 'charge-full', value: true })).toMatchObject({ outcome: 'done', after: true });
    expect(controls.state().chargeFullUntil).toBe(Date.UTC(2026, 11, 25, 6));
    expect(run({ control: 'finish-by', value: '09:00' })).toMatchObject({ outcome: 'refused' });
    expect(run({ control: 'mains', value: true })).toMatchObject({ outcome: 'refused' });
    expect(run({ control: 'charge-full', value: false }, now)).toMatchObject({ outcome: 'refused', reason: 'expired' });
    now += 20 * HOUR;
    expect(controls.state().chargeFull).toBe(false);
  });

  it('change what the night charge goes up to, and nothing that came before', () => {
    const untouched = new House();
    const changed = new House();
    changed.chargeUpTo(NOON, 0);
    const night = NOON + 17 * HOUR; // 05:00 the next morning
    expect(changed.sample(NOON - HOUR)).toEqual(untouched.sample(NOON - HOUR));
    expect(changed.sample(night).soc).toBeLessThan(untouched.sample(night).soc);
  });
});
