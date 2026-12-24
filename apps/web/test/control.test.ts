import type { CommandRecord, ControlState } from '@batteryflow/contract';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  chargeStart, controlsShown, demoApply, demoControls, lockOf, needsSignIn, NO_DEMO, send, statusOf, whenAt,
} from '../src/control.ts';

const state: ControlState = {
  enabled: true, chargeFull: false, chargeFullUntil: null, finishBy: '09:00', nightTarget: 70,
  timeZone: 'Europe/Sofia', nightWindow: { from: '22:00', to: '06:00' },
};
/** A moment in Sofia, two hours ahead of UTC in winter. */
const winter = (day: number, clock: string) => Date.parse(`2027-01-${String(day).padStart(2, '0')}T${clock}:00+02:00`);

describe('when a charge to 100% starts', () => {
  // A browser far from the house.
  beforeAll(() => { vi.stubEnv('TZ', 'America/Los_Angeles'); });
  afterAll(() => { vi.unstubAllEnvs(); });

  it.each([
    ['21:59', false, 11],
    ['22:00', true, 11], // the window opens
    ['23:59', true, 11],
    ['00:00', true, 10],
    ['05:59', true, 10],
    ['06:00', true, 10], // the window ends, and there is still time
    ['08:59', true, 10],
    ['09:00', false, 11], // the finish time
    ['13:00', false, 11],
  ])('on the 10th at %s', (clock, now, day) => {
    const start = chargeStart(state, winter(10, clock));
    expect(start.now).toBe(now);
    expect(start.until).toBe(winter(day, '09:00'));
  });

  it('goes by the finish time that is set', () => {
    expect(chargeStart({ ...state, finishBy: '12:59' }, winter(10, '12:58')).now).toBe(true);
    expect(chargeStart({ ...state, finishBy: '07:00' }, winter(10, '07:00')).now).toBe(false);
  });

  it('handles a window that does not cross midnight', () => {
    const night = { ...state, nightWindow: { from: '00:00', to: '06:00' } };
    expect(chargeStart(night, winter(10, '23:00')).now).toBe(false);
    expect(chargeStart(night, winter(10, '00:00')).now).toBe(true);
  });

  it('keeps the finish time when the clocks go forward', () => {
    const start = chargeStart(state, Date.parse('2027-03-27T23:00:00+02:00'));
    expect(start).toMatchObject({ now: true, until: Date.parse('2027-03-28T09:00:00+03:00') });
  });

  it('keeps the finish time when the clocks go back', () => {
    const start = chargeStart(state, Date.parse('2027-10-30T21:00:00+03:00'));
    expect(start).toMatchObject({ now: false, until: Date.parse('2027-10-31T09:00:00+02:00') });
  });

  it('reads moments on the site\'s clock', () => {
    const now = winter(10, '23:30');
    expect(whenAt(winter(10, '22:05'), now, 'Europe/Sofia')).toBe('22:05 today');
    expect(whenAt(winter(11, '09:00'), now, 'Europe/Sofia')).toBe('09:00 tomorrow');
    expect(whenAt(winter(9, '09:00'), now, 'Europe/Sofia')).toBe('09:00 yesterday');
    expect(whenAt(winter(2, '09:00'), now, 'Europe/Sofia')).toBe('09:00 Jan 2');
  });
});

it('shows the tab to who may press something, and in the demo', () => {
  const controls = { ts: 1, state, allowed: true, freshUntil: null, recent: [] };
  expect(controlsShown(controls, false)).toBe(true);
  expect(controlsShown({ ...controls, allowed: false }, false)).toBe(false);
  expect(controlsShown({ ...controls, state: null }, false)).toBe(false);
  expect(controlsShown(null, false)).toBe(false);
  expect(controlsShown(null, true)).toBe(true);
});

it('locks when the house is quiet or switched off, and asks for a fresh sign-in', () => {
  expect(lockOf({ ts: 0, state }, 120_000)).toBeNull();
  expect(lockOf({ ts: 0, state }, 120_001)).toBe('House offline');
  expect(lockOf({ ts: null, state }, 0)).toBe('House offline');
  expect(lockOf({ ts: 0, state: { ...state, enabled: false } }, 0)).toBe('Remote control is switched off at the house');
  expect(needsSignIn({ freshUntil: null }, 5)).toBe(true);
  expect(needsSignIn({ freshUntil: 5 }, 5)).toBe(true);
  expect(needsSignIn({ freshUntil: 6 }, 5)).toBe(false);
});

describe('sending', () => {
  const command = { control: 'night-target', value: 75 } as const;
  const answer = (status: number, body: object = {}) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));

  it('sends nothing for the demo', async () => {
    const request = answer(202);
    const global = vi.spyOn(globalThis, 'fetch');
    expect(await send('demo', command, true, request)).toEqual({ phase: 'demo' });
    expect(await send('demo', command, true)).toEqual({ phase: 'demo' });
    expect(request).not.toHaveBeenCalled();
    expect(global).not.toHaveBeenCalled();
    global.mockRestore();
  });

  it('posts the command once', async () => {
    const request = answer(202, { id: 'a' });
    expect(await send('home', command, false, request)).toEqual({ phase: 'sent', id: 'a' });
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/v1/sites/home/commands', expect.objectContaining({ method: 'POST', body: JSON.stringify(command) }));
  });

  it('asks to sign in again on a 401', async () => {
    expect(await send('home', command, false, answer(401, { error: 'sign in again' }))).toEqual({ phase: 'signin' });
  });

  it.each([400, 403, 404, 409, 503])('says it was not sent on a %i', async (status) => {
    expect(await send('home', command, false, answer(status))).toMatchObject({ phase: 'error', text: expect.stringMatching(/^Not sent/) });
  });

  it('does not claim that nothing was sent when the answer is lost', async () => {
    const lost = vi.fn<typeof fetch>(async () => { throw new TypeError('offline'); });
    expect(await send('home', command, false, lost)).toMatchObject({ text: expect.stringMatching(/^No answer/) });
    expect(await send('home', command, false, answer(502))).toMatchObject({ text: expect.stringMatching(/^No answer/) });
  });
});

describe('status under a control', () => {
  const record = (status: CommandRecord['status'], reason?: string): CommandRecord =>
    ({ id: 'a', command: { control: 'night-target', value: 75 }, by: 'Ana', sentAt: 0, status, reason });
  const mine = { phase: 'sent', id: 'a' } as const;
  const of = (status: CommandRecord['status'], reason?: string) => statusOf('night-target', mine, [record(status, reason)]);

  it('goes from sending to waiting', () => {
    expect(statusOf('night-target', { phase: 'sending' }, [])).toMatchObject({ label: 'Sending', open: true });
    expect(statusOf('night-target', mine, [])).toMatchObject({ label: 'Waiting for the house', open: true });
    expect(of('pending')).toMatchObject({ label: 'Waiting for the house', open: true });
    expect(of('collected')).toMatchObject({ label: 'Waiting for the house', open: true });
  });

  it('ends in words of their own', () => {
    expect(of('done')).toMatchObject({ label: 'Done', open: false });
    expect(of('refused', 'A charge is running')).toMatchObject({ label: 'Refused', detail: 'A charge is running', open: false });
    expect(of('expired')).toMatchObject({ label: 'Expired', detail: 'Nothing was changed', open: false });
    expect(of('unanswered')).toMatchObject({ label: 'No answer', detail: expect.stringContaining('may or may not have worked') });
    expect(of('failed', 'Timed out')).toMatchObject({ label: 'Failed', detail: 'Timed out. Check the values shown' });
  });

  it('waits for a command of someone else, and leaves old results to the list', () => {
    expect(statusOf('night-target', undefined, [record('pending')])).toMatchObject({ open: true });
    expect(statusOf('night-target', undefined, [record('done')])).toBeNull();
    expect(statusOf('finish-by', undefined, [record('pending')])).toBeNull();
  });
});

describe('demo', () => {
  const now = winter(10, '23:00');
  it('starts from made-up values when the API gives none', () => {
    const shown = demoControls(null, NO_DEMO, now);
    expect(shown.state).toMatchObject({ enabled: true, chargeFull: false, finishBy: '09:00', nightTarget: 70 });
    expect(shown).toMatchObject({ allowed: true, ts: now });
  });

  it('keeps its changes on top of what is reported', () => {
    const demo = demoApply(NO_DEMO, state, { control: 'charge-full', value: true }, now);
    const shown = demoControls({ ts: 1, state, allowed: false, freshUntil: null, recent: [] }, demo, now);
    expect(shown.state).toMatchObject({ chargeFull: true, chargeFullUntil: winter(11, '09:00') });
    expect(shown.recent).toMatchObject([{ by: 'You', status: 'done' }]);
  });
});
