import type { Sample } from '@batteryflow/contract';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ENERGY_STEP_MS, MemoryStore, type Store } from '../src/store.ts';
import { VictoriaStore } from '../src/victoria.ts';

// The same expectations for both stores. The database runs only when VICTORIA_URL points at one, as it does in CI.
const { VICTORIA_URL } = process.env;
const MIN = 60_000;
const END = Math.floor(Date.now() / ENERGY_STEP_MS) * ENERGY_STEP_MS - 60 * MIN;

const pack = (id: string) => ({ id, soc: 51, capacityAh: 280, voltage: 53.1, current: -2.5, tempC: 14.5, cellMinV: 3.31, cellMaxV: 3.32 });
const sample = (ts: number, more: Partial<Sample> = {}): Sample =>
  ({ ts, soc: 50, pvW: 6000, loadW: 2400, batteryW: 2400, gridW: -1200, packs: [], ...more });
/** One hour of samples, one a minute, ending at `END`. */
const hour = (more: Partial<Sample> = {}) => Array.from({ length: 60 }, (_, i) => sample(END - (59 - i) * MIN, more));

/** New samples become searchable within about ten seconds. This makes it happen now. */
const flush = async () => {
  if (!VICTORIA_URL) return;
  const res = await fetch(new URL('/internal/force_flush', VICTORIA_URL), { method: 'POST' });
  if (!res.ok) throw new Error(`flush returned ${res.status}`);
};

const stores: [string, () => Store][] = [['memory', () => new MemoryStore(400 * 24 * 60 * MIN)]];
if (VICTORIA_URL) stores.push(['database', () => new VictoriaStore(VICTORIA_URL)]);

describe.each(stores)('%s store', (_name, open) => {
  const site = () => `t${randomBytes(6).toString('hex')}`;

  it('knows nothing about a site that never reported', async () => {
    const store = open();
    const id = site();
    expect(await store.latest('a', id)).toBeNull();
    expect(await store.oldest('a', id)).toBeNull();
    expect(await store.history('a', id, END - 60 * MIN, END, 5 * MIN)).toEqual([]);
    const energy = await store.energy('a', id, END - 60 * MIN, END);
    expect(energy.since).toBeNull();
    expect(energy.kwh.used).toBe(0);
  });

  it('adds up energy by meter and by route', async () => {
    const store = open();
    const id = site();
    await store.append('a', id, hour({ evW: 600 }));
    await flush();
    const { since, kwh } = await store.energy('a', id, END - 60 * MIN, END);
    expect(since).toBe(END - 59 * MIN);
    expect(await store.oldest('a', id)).toBe(END - 59 * MIN);
    expect(kwh).toMatchObject({
      produced: expect.closeTo(6), used: expect.closeTo(2.4), exported: expect.closeTo(1.2), imported: 0,
      charged: expect.closeTo(2.4), discharged: 0, car: expect.closeTo(0.6),
      'solar-house': expect.closeTo(2.4), 'solar-battery': expect.closeTo(2.4), 'solar-grid': expect.closeTo(1.2), 'grid-house': 0,
    });
  });

  it('counts import and export separately, also when they take turns within a step', async () => {
    const store = open();
    const id = site();
    await store.append('a', id, hour().map((s, i) => ({ ...s, gridW: i % 2 ? 1000 : -1000 })));
    await flush();
    const { kwh } = await store.energy('a', id, END - 60 * MIN, END);
    expect(kwh.imported).toBeCloseTo(0.5, 1);
    expect(kwh.exported).toBeCloseTo(0.5, 1);
  });

  it('changes nothing when the same samples arrive twice', async () => {
    const store = open();
    const id = site();
    await store.append('a', id, hour());
    await store.append('a', id, hour());
    await flush();
    expect((await store.energy('a', id, END - 60 * MIN, END)).kwh.produced).toBeCloseTo(6);
  });

  it('does not count a stretch without samples', async () => {
    const store = open();
    const id = site();
    await store.append('a', id, hour().filter((s) => s.ts <= END - 45 * MIN || s.ts > END - 15 * MIN));
    await flush();
    expect((await store.energy('a', id, END - 60 * MIN, END)).kwh.produced).toBeCloseTo(3);
  });

  it('totals a whole year, counting each sample once', async () => {
    const store = open();
    const id = site();
    const day = 24 * 60 * MIN;
    // Across the joins between the pieces it is added up in, and at both ends.
    for (const back of [365, 60, 30, 0]) await store.append('a', id, hour().map((s) => ({ ...s, ts: s.ts - back * day + (back % 365 ? 30 * MIN : 0) })));
    await flush();
    expect((await store.energy('a', id, END - 366 * day, END)).kwh.produced).toBeCloseTo(24);
  });

  it('gives each step with a reading, and only the flows asked for', async () => {
    const store = open();
    const id = site();
    await store.append('a', id, hour().filter((s) => s.ts <= END - 45 * MIN || s.ts > END - 15 * MIN));
    await flush();
    const read = async (tenant: string) => {
      const steps: { flow: string; ts: number; w: number }[] = [];
      await store.steps(tenant, id, END - 60 * MIN, END, ['exported', 'grid-battery'], (flow, ts, w) => steps.push({ flow, ts, w }));
      return steps;
    };
    const steps = await read('a');
    expect(steps).toHaveLength(12);
    expect(new Set(steps.map((s) => (END - s.ts) / MIN))).toEqual(new Set([55, 50, 45, 10, 5, 0]));
    for (const s of steps) expect(s.w).toBeCloseTo(s.flow === 'exported' ? 1200 : 0);
    expect(await read('b')).toEqual([]);
  });

  it('averages history, and leaves the car out where there is none', async () => {
    const store = open();
    const id = site();
    await store.append('a', id, hour().map((s, i) => ({ ...s, soc: i < 30 ? 40 : 60, ...(i >= 30 && { evW: 1000 }) })));
    await flush();
    const points = await store.history('a', id, END - 60 * MIN, END, 30 * MIN);
    expect(points).toHaveLength(2);
    expect(points[0]).toMatchObject({ ts: END - 30 * MIN, soc: 40, gridW: -1200 });
    expect(points[0]).not.toHaveProperty('evW');
    expect(points[1]).toMatchObject({ ts: END, soc: 60, evW: 1000 });
  });

  it('keeps tenants with the same site id apart', async () => {
    const store = open();
    const id = site();
    await store.append('a', id, hour({ soc: 11 }));
    await store.append('b', id, hour({ soc: 99 }));
    await flush();
    expect((await store.history('a', id, END - 60 * MIN, END, 60 * MIN))[0]?.soc).toBe(11);
    expect((await store.energy('c', id, END - 60 * MIN, END)).since).toBeNull();
  });
});

it.runIf(VICTORIA_URL)('puts the newest sample back together after a restart', async () => {
  const id = `t${randomBytes(6).toString('hex')}`;
  const last = sample(END + 10_000, { evW: 0, packs: [pack('pack-1'), { ...pack('pack-2'), cellMinV: undefined, cellMaxV: undefined }, pack('pack-10')] });
  await new VictoriaStore(VICTORIA_URL!).append('a', id, [sample(END, { packs: [pack('old')] }), last]);
  await flush();
  expect(await new VictoriaStore(VICTORIA_URL!).latest('a', id)).toEqual(last);
});
