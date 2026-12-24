import type { Command, Controls, ControlState } from '@batteryflow/contract';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Nav } from '../src/App.tsx';
import { ControlList, Sheet } from '../src/Controls.tsx';

const NOW = Date.parse('2027-01-10T23:00:00+02:00');
const state: ControlState = {
  enabled: true, chargeFull: false, chargeFullUntil: null, finishBy: '09:00', nightTarget: 70,
  timeZone: 'Europe/Sofia', nightWindow: { from: '22:00', to: '06:00' },
};
const controls = (more: Partial<Controls> = {}, at: Partial<ControlState> = {}) =>
  ({ ts: NOW, allowed: true, freshUntil: NOW + 60_000, recent: [], ...more, state: { ...state, ...at } });
const list = (c = controls()) => renderToStaticMarkup(<ControlList controls={c} presses={{}} now={NOW} onAsk={() => {}} />);
/** The buttons of the three controls, in order, and whether each can be pressed. */
const open = (html: string) => [...html.matchAll(/<button[^>]*>/g)].map(([b]) => !b.includes('disabled'));

it('has a tab only for who may use it', () => {
  expect(renderToStaticMarkup(<Nav view="home" controls={false} />)).not.toContain('#controls');
  expect(renderToStaticMarkup(<Nav view="home" controls />)).toContain('href="#controls"');
});

describe('control list', () => {
  it('shows what the house reports', () => {
    const html = list();
    expect(html).toContain('role="switch" aria-checked="false"');
    expect(html).toContain('<b>09:00</b>');
    expect(html).toContain('<b>70%</b>');
    expect(open(html)).toEqual([true, true, true]);
  });

  it('locks the finish time while 100% is on', () => {
    const html = list(controls({}, { chargeFull: true, chargeFullUntil: Date.parse('2027-01-11T09:00:00+02:00') }));
    expect(open(html)).toEqual([true, false, true]);
    expect(html).toContain('Until 09:00 tomorrow');
  });

  it('locks everything when the house has it switched off, or is offline', () => {
    const off = list(controls({}, { enabled: false }));
    expect(open(off)).toEqual([false, false, false]);
    expect(off).toContain('Remote control is switched off at the house');
    const offline = list(controls({ ts: NOW - 180_000 }));
    expect(open(offline)).toEqual([false, false, false]);
    expect(offline).toContain('House offline');
  });

  it('locks a control that is waiting, and lists who asked what', () => {
    const html = list(controls({
      recent: [
        { id: 'a', command: { control: 'night-target', value: 75 }, by: 'Ana', sentAt: NOW - 1000, status: 'pending' },
        { id: 'b', command: { control: 'charge-full', value: true }, by: 'Boris', sentAt: NOW - 90_000_000, status: 'refused', reason: 'The grid is off' },
      ],
    }));
    expect(open(html)).toEqual([true, true, false]);
    for (const text of ['Night target 75%', 'Ana, 22:59 today', 'Charge to 100% on', 'Boris, 22:00 yesterday', 'Refused', 'The grid is off']) {
      expect(html).toContain(text);
    }
  });
});

describe('confirmation', () => {
  const sheet = (command: Command, { signIn = false, now = NOW } = {}) => renderToStaticMarkup(
    <Sheet command={command} state={state} now={now} press={undefined} signIn={signIn} locked={null} onChange={() => {}} onConfirm={() => {}} onClose={() => {}} />,
  );
  const full = { control: 'charge-full', value: true } as const;

  it('says when 100% starts, until when, and what it costs', () => {
    const html = sheet(full);
    for (const text of ['Starts now', 'Until 09:00 tomorrow', 'Hours after 06:00 cost the day rate.']) expect(html).toContain(text);
    expect(sheet(full, { now: Date.parse('2027-01-10T15:00:00+02:00') })).toContain('Starts tonight at 22:00');
  });

  it('offers signing in again in place of confirming', () => {
    const html = sheet(full, { signIn: true });
    expect(html).toContain('href="/api/v1/auth/login?fresh=1">Sign in again</a>');
    expect(html).not.toContain('class="primary" type="button"');
    expect([...html.matchAll(/<button/g)]).toHaveLength(1); // Cancel
  });

  it('does not send what is already so', () => {
    expect(sheet({ control: 'night-target', value: 70 })).toMatch(/disabled="">Set 70%/);
    expect(sheet({ control: 'night-target', value: 75 })).toMatch(/class="primary">Set 75%/);
  });
});
