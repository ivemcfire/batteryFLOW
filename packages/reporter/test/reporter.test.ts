import type { Sample } from '@batteryflow/contract';
import { describe, expect, it, vi } from 'vitest';
import { gapBefore, Reporter } from '../src/index.ts';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const sample = (ts: number): Sample => ({ ts, soc: 50, pvW: 0, loadW: 0, batteryW: 0, gridW: 0, packs: [] });

/** A platform that stores timestamps and can fail on the nth send. */
function setup({ held = [] as number[], failOn = 0, live = true } = {}) {
  let sends = 0;
  let now = NOW;
  const withPacks: boolean[] = [];
  const platform = {
    newest: async () => held.at(-1) ?? null,
    send: async (samples: Sample[], _forecast?: unknown, packs?: unknown) => {
      withPacks.push(packs !== undefined);
      if (++sends === failOn) throw new Error('down');
      held.push(...samples.map((s) => s.ts));
    },
  };
  const source = {
    live: async () => (live ? sample(now) : null),
    packs: () => [],
    *past(from: number, to: number) {
      const all: Sample[] = [];
      for (let ts = from + MIN; ts < to; ts += MIN) all.push(sample(ts));
      yield all;
    },
  };
  const reporter = new Reporter(platform, source, 24 * 60 * MIN);
  return { withPacks, held, sends: () => sends, report: (at = NOW) => { now = at; return reporter.report(at); } };
}

describe('gap', () => {
  it('is none when the newest sample is recent', () => expect(gapBefore(NOW, NOW - 10_000, MIN * 60)).toBeNull());
  it('goes back no further than the reach', () => {
    expect(gapBefore(NOW, null, 60 * MIN)).toEqual({ from: NOW - 60 * MIN, to: NOW });
    expect(gapBefore(NOW, NOW - 90 * MIN, 60 * MIN)).toEqual({ from: NOW - 60 * MIN, to: NOW });
  });
});

describe('reporter', () => {
  it('fills an empty platform oldest first, in batches, and then sends the live sample', async () => {
    const { held, report, sends, withPacks } = setup();
    expect(await report()).toBe(1439);
    expect(sends()).toBe(4); // 500 + 500 + 439 + live
    expect(withPacks).toEqual([false, false, false, true]); // details are never of the past
    expect(held).toEqual(held.toSorted((a, b) => a - b));
    expect(held.at(-1)).toBe(NOW);
  });

  it('goes back less far when told to for an empty platform', async () => {
    const sent: number[] = [];
    const platform = { newest: async () => null, send: async (samples: Sample[]) => { sent.push(...samples.map((s) => s.ts)); } };
    const past = vi.fn(() => []);
    await new Reporter(platform, { live: async () => sample(NOW), past }, 24 * 60 * MIN, 60 * MIN).report(NOW);
    expect(past).toHaveBeenCalledWith(NOW - 60 * MIN, NOW);
    expect(sent).toEqual([NOW]);
  });

  it('sends only the live sample when nothing is missing', async () => {
    const { report, sends } = setup({ held: [NOW - 10_000] });
    expect(await report()).toBe(0);
    expect(sends()).toBe(1);
  });

  it('carries on where a failed filling stopped, leaving no hole', async () => {
    const { held, report } = setup({ failOn: 2 });
    await expect(report()).rejects.toThrow('down');
    expect(held).toHaveLength(500);
    await report(NOW + 10_000);
    const steps = held.slice(1).map((ts, i) => ts - held[i]!);
    expect(Math.max(...steps)).toBeLessThanOrEqual(MIN + 10_000);
    expect(held.at(-1)).toBe(NOW + 10_000);
  });

  it('sends nothing when the site cannot tell its state', async () => {
    const { held, report } = setup({ held: [NOW - 10_000], live: false });
    await report();
    expect(held).toEqual([NOW - 10_000]);
  });
});
