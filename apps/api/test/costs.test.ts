import type { Costs, Sample } from '@batteryflow/contract';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { firstDay, USUAL_EFFICIENCY } from '../src/costs.ts';
import { hashKey, parseSites, type Site } from '../src/sites.ts';
import { MemoryStore } from '../src/store.ts';
import { nightOf, Tariff } from '../src/tariff.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(iso);

// Round, invented prices: day 0.30, night 0.10, export 0.05.
const RAW = { currency: 'EUR', timeZone: 'Europe/Berlin', day: 0.3, night: 0.1, export: 0.05, nightHours: [{ from: '22:00', to: '06:00' }] };
const tariff = Tariff.parse(RAW);

const still = { soc: 50, pvW: 0, loadW: 0, batteryW: 0, gridW: 0, packs: [] };
/** One sample a minute, from the first moment up to and including the second. */
const run = (from: string | number, hours: number, more: Partial<Sample>): Sample[] => {
  const start = typeof from === 'number' ? from : at(from);
  return Array.from({ length: hours * 60 }, (_, i) => ({ ts: start + (i + 1) * MIN, ...still, ...more }));
};

function setup(now: string, site: Partial<Site> = { tariff }) {
  const clock = { now: at(now) };
  const store = new MemoryStore(400 * DAY);
  const house: Site = { tenant: 'demo', id: 'house', name: 'House', simulated: false, keySha256: hashKey('k'), ...site };
  const { app } = buildApp({ sites: [house], store, publicTenants: ['demo'], now: () => clock.now });
  const steps = vi.spyOn(store, 'steps');
  const get = (...froms: (string | number)[]) =>
    app.inject({ method: 'GET', url: `/api/v1/sites/house/costs?from=${froms.map((f) => (typeof f === 'string' ? at(f) : f))}` });
  const costs = async (...froms: (string | number)[]) => {
    const res = await get(...froms);
    expect(res.statusCode).toBe(200);
    return res.json() as Costs;
  };
  const send = async (samples: Sample[]) => {
    for (let i = 0; i < samples.length; i += 500) {
      const res = await app.inject({ method: 'POST', url: '/api/v1/ingest', headers: { authorization: 'Bearer k' }, payload: { samples: samples.slice(i, i + 500) } });
      expect(res.statusCode).toBe(200);
    }
  };
  return { clock, store, steps, get, costs, send };
}
const money = (costs: Costs, i = 0) => costs.periods[i]!.money!;

describe('tariff', () => {
  it('changes price on the minute, over midnight, in the time zone of the house', () => {
    const night = nightOf(tariff);
    const winter = (time: string) => night(at(`2026-01-15T${time}+01:00`));
    expect(['21:55', '22:00', '23:59', '00:00', '05:55', '06:00', '12:00'].map(winter))
      .toEqual([false, true, true, true, true, false, false]);
    expect(night(at('2026-07-15T21:55+02:00'))).toBe(false);
    expect(night(at('2026-07-15T22:00+02:00'))).toBe(true);
  });

  it('can have other night hours in other months, and more than one stretch', () => {
    const night = nightOf(Tariff.parse({ ...RAW, nightHours: [
      { from: '22:00', to: '06:00', months: [1, 12] }, { from: '23:00', to: '07:00', months: [7] }, { from: '13:00', to: '15:00', months: [7] },
    ] }));
    expect([night(at('2026-01-15T22:30+01:00')), night(at('2026-01-15T06:30+01:00'))]).toEqual([true, false]);
    expect([night(at('2026-07-15T22:30+02:00')), night(at('2026-07-15T06:30+02:00')), night(at('2026-07-15T14:00+02:00'))]).toEqual([false, true, true]);
    expect(night(at('2026-04-15T01:00+02:00'))).toBe(false);
  });

  it.each([
    ['currency', 'euro'], ['timeZone', 'Mars/Base'], ['day', '0.3'], ['export', undefined], ['nightHours', []],
    ['nightHours', [{ from: '22:00', to: '22:00' }]], ['nightHours', [{ from: '24:00', to: '06:00' }]], ['nightHours', [{ from: '22:01', to: '06:00' }]],
  ])('refuses a wrong %s: %j', (field, value) => {
    const site = { tenant: 'a', id: 'a', name: 'a', keySha256: hashKey('a') };
    expect(parseSites(JSON.stringify([{ ...site, tariff: RAW }]))[0]!.tariff!.nightHours).toEqual([{ from: 1320, to: 360 }]);
    expect(() => parseSites(JSON.stringify([{ ...site, tariff: { ...RAW, [field]: value } }]))).toThrow();
  });
});

describe('costs', () => {
  it('prices import on each side of the night boundary', async () => {
    const { costs, send } = setup('2026-01-15T12:00+01:00');
    await send(run('2026-01-15T05:00+01:00', 2, { loadW: 1000, gridW: 1000 }));
    const result = await costs('2026-01-15T00:00+01:00');
    expect(result).toEqual({
      currency: 'EUR', since: at('2026-01-15T05:05+01:00'),
      periods: [{ importedKwh: 2, exportedKwh: 0, money: { cost: 0.4, income: 0, solar: 0, stored: 0, saved: 0 } }],
    });
  });

  // Local 22:00 to 06:00 is 7 hours long when the clock goes forward and 9 when it goes back.
  it.each([
    ['forward', '2026-03-28T20:00+01:00', '2026-03-29T08:00+02:00', 11, 7],
    ['back', '2026-10-24T20:00+02:00', '2026-10-25T08:00+01:00', 13, 9],
  ])('follows the local clock when it goes %s', async (_way, from, to, hours, nightHours) => {
    expect(at(to) - at(from)).toBe(hours * HOUR);
    const { costs, send } = setup(to);
    await send(run(from, hours, { loadW: 1000, gridW: 1000 }));
    const m = money(await costs(from));
    expect(m.cost).toBeCloseTo(nightHours * 0.1 + (hours - nightHours) * 0.3, 3);
    expect(m.saved).toBe(0);
  });

  it('counts solar at the price it replaced, and export at the export price', async () => {
    const { costs, send } = setup('2026-01-15T18:00+01:00');
    await send(run('2026-01-15T10:00+01:00', 1, { pvW: 5000, loadW: 1000, gridW: -4000 }));
    const { periods: [p] } = await costs('2026-01-15T00:00+01:00');
    expect(p).toEqual({ importedKwh: 0, exportedKwh: 4, money: { cost: 0, income: 0.2, solar: 0.5, stored: 0, saved: 0.5 } });
  });

  it('counts night energy when it is used by day, with what storing it lost', async () => {
    const { costs, send } = setup('2026-01-15T20:00+01:00');
    await send(run('2026-01-15T01:00+01:00', 1, { batteryW: 5000, gridW: 5000 }));
    await send(run('2026-01-15T10:00+01:00', 4, { batteryW: -1000, loadW: 1000 }));
    const m = money(await costs('2026-01-15T00:00+01:00'));
    expect(m).toMatchObject({ cost: 0.5, solar: 0, saved: m.stored });
    expect(m.stored).toBeCloseTo(4 * (0.3 - 0.1 / USUAL_EFFICIENCY), 3);
  });

  it('is not negative on the morning after a night charge of which little is used yet', async () => {
    const { costs, send } = setup('2026-01-15T07:30+01:00');
    await send(run('2026-01-15T01:00+01:00', 4, { batteryW: 5000, loadW: 300, gridW: 5300 }));
    await send(run('2026-01-15T06:00+01:00', 1, { batteryW: -500, loadW: 500 }));
    const m = money(await costs('2026-01-15T00:00+01:00'));
    expect(m.cost).toBeCloseTo(21.2 * 0.1, 3);
    expect(m.saved).toBeCloseTo(0.5 * (0.3 - 0.1 / USUAL_EFFICIENCY), 3);
  });

  it('is negative when dear energy was stored and used at the low price', async () => {
    const { costs, send } = setup('2026-01-16T07:00+01:00');
    await send(run('2026-01-15T12:00+01:00', 1, { batteryW: 5000, gridW: 5000 }));
    await send(run('2026-01-16T00:00+01:00', 2, { batteryW: -1000, loadW: 1000 }));
    expect(money(await costs('2026-01-15T00:00+01:00')).stored).toBeCloseTo(2 * (0.1 - 0.3 / USUAL_EFFICIENCY), 3);
  });

  it('shares what the battery gives by what went in, and the parts add up', async () => {
    const { costs, send } = setup('2026-01-15T22:00+01:00');
    await send(run('2026-01-15T01:00+01:00', 1, { batteryW: 3000, gridW: 3000 }));
    await send(run('2026-01-15T11:00+01:00', 1, { pvW: 2500, loadW: 500, batteryW: 1000, gridW: -1000 }));
    await send(run('2026-01-15T17:00+01:00', 1, { batteryW: -2000, loadW: 1700, gridW: -300 }));
    const m = money(await costs('2026-01-15T00:00+01:00'));
    // Three quarters came from the grid at 0.10. Out: 1.7 kWh used by day and 0.3 exported, after 1 kWh of solar export.
    expect(m.stored).toBeCloseTo(0.75 * (1.7 * 0.3 + 0.3 * 0.05 - 2 * (0.1 / USUAL_EFFICIENCY)), 3);
    expect(m.solar).toBeCloseTo(0.5 * 0.3 + 1 * 0.05 + 0.25 * (1.7 * 0.3 + 0.3 * 0.05), 3);
    expect(m.solar + m.stored).toBeCloseTo(m.saved, 6);
  });

  it('prices a day that gives out more than it took in by a longer period', async () => {
    const { costs, send } = setup('2026-01-15T12:00+01:00');
    await send(run('2026-01-10T22:00+01:00', 1, { batteryW: 9000, gridW: 9000 }));
    await send(run('2026-01-15T08:00+01:00', 1, { pvW: 1000, batteryW: 1000 })); // on its own: all solar
    await send(run('2026-01-15T09:00+01:00', 2, { batteryW: -2000, loadW: 2000 }));
    const { periods } = await costs('2026-01-15T00:00+01:00', '2026-01-12T00:00+01:00', '2026-01-01T00:00+01:00');
    const stored = 0.9 * 4 * (0.3 - 0.1 / USUAL_EFFICIENCY);
    for (const p of periods) {
      expect(p.money!.stored).toBeCloseTo(stored, 3);
      expect(p.money!.solar).toBeCloseTo(0.1 * 4 * 0.3, 3);
    }
    // The same when no period asked for explains it.
    expect(money(await costs('2026-01-15T00:00+01:00')).stored).toBeCloseTo(stored, 3);
  });

  it('measures what storing loses once there is a month of it', async () => {
    const cycles = async (days: number, out: number) => {
      const { costs, send } = setup('2026-03-10T00:00+01:00');
      for (let d = 0; d < days; d++) {
        const start = at('2026-03-10T00:00+01:00') - (d + 1) * DAY;
        await send(run(start + HOUR, 1, { batteryW: 1000, gridW: 1000 }));
        await send(run(start + 12 * HOUR, 1, { batteryW: -out, loadW: out }));
      }
      return money(await costs('2026-01-01T00:00+01:00')).stored / days / (out / 1000);
    };
    expect(await cycles(31, 800)).toBeCloseTo(0.3 - 0.1 / 0.8, 3);
    expect(await cycles(31, 300)).toBeCloseTo(0.3 - 0.1 / 0.75, 3); // nothing sane loses that much
    expect(await cycles(20, 800)).toBeCloseTo(0.3 - 0.1 / USUAL_EFFICIENCY, 3);
  });

  it('shows energy and no money without a tariff', async () => {
    const { costs, send } = setup('2026-01-15T12:00+01:00', {});
    await send(run('2026-01-15T05:00+01:00', 1, { loadW: 1000, gridW: 1000 }));
    expect(await costs('2026-01-15T00:00+01:00')).toMatchObject({ currency: null, periods: [{ importedKwh: 1, exportedKwh: 0, money: null }] });
  });

  it('agrees with the energy totals of the page, for a start in any time zone', async () => {
    const { costs, send, store, clock } = setup('2026-01-15T12:00+01:00');
    await send(run('2026-01-12T00:00Z', 80, { loadW: 1000, gridW: 1300, batteryW: 300 }));
    const froms = ['2026-01-15T00:00+01:00', '2026-01-14T00:00+05:45', '2026-01-13T00:00-08:00', '2026-01-12T00:00Z'];
    const { periods } = await costs(...froms);
    for (const [i, from] of froms.entries()) {
      const { kwh } = await store.energy('demo', 'house', at(from), clock.now);
      expect(periods[i]!.importedKwh).toBeCloseTo(kwh.imported, 2);
    }
  });

  it('refuses a start that is no time, in the future or before this year', async () => {
    const { get } = setup('2026-06-15T12:00Z');
    expect((await get('2026-01-01T00:00+14:00')).statusCode).toBe(200);
    for (const from of [NaN, at('2026-06-16T00:00Z'), at('2025-12-01T00:00Z'), -1]) expect((await get(from)).statusCode).toBe(400);
    const one = at('2026-06-15T00:00Z');
    expect((await get(one, one, one, one, one)).statusCode).toBe(400);
  });

  it('reaches back to January while it is still last year somewhere', () => {
    expect(firstDay(at('2026-01-01T05:00Z'))).toBeLessThan(at('2025-01-01T00:00-08:00'));
    expect(firstDay(at('2025-12-31T11:00Z'))).toBeLessThan(at('2025-12-29T00:00+14:00'));
    expect(firstDay(at('2026-01-03T00:00Z'))).toBe(at('2025-11-24T00:00Z'));
  });
});

describe('a simulated site', () => {
  const simulated = { tariff, simulated: true };

  it('adds up the last 24 hours to 365 days across January 1st, from the middle of a day', async () => {
    const now = '2027-01-01T00:20+01:00';
    const { costs, send } = setup(now, simulated);
    const start = at('2027-01-01T00:15+01:00');
    const hour = (from: number) => run(from, 1, { loadW: 1000, gridW: 1000 });
    await send(hour(start - 365 * DAY - 30 * MIN)); // half of it before the year
    await send(hour(start - 30 * DAY));
    await send(hour(start - 7 * DAY - HOUR));
    await send(hour(at('2026-12-31T21:30+01:00'))); // on both sides of the night price
    const froms = [1, 7, 30, 365].map((d) => start - d * DAY);
    const { periods } = await costs(...froms);
    expect(periods.map((p) => p.importedKwh)).toEqual([1, 1, 3, 3.5]);
    expect(periods[0]!.money!.cost).toBeCloseTo(0.5 * 0.3 + 0.5 * 0.1, 3);
    expect(periods[3]!.money!.cost).toBeCloseTo(0.2 + 3 * 0.1 - 0.05, 3);
  });

  it('reaches back 365 days at any moment, and a real one does not', async () => {
    for (const now of ['2026-06-15T00:00Z', '2026-06-15T12:07Z', '2027-01-01T00:01Z', '2026-12-31T23:59Z']) {
      const year = at(now) - 365 * DAY - 15 * MIN;
      expect((await setup(now, simulated).get(year)).statusCode).toBe(200);
      expect((await setup(now, simulated).get(year - 3 * DAY)).statusCode).toBe(400);
    }
    expect((await setup('2026-06-15T12:07Z').get(at('2025-06-15T12:00Z'))).statusCode).toBe(400);
  });

  it('takes one query per refresh once its year is read, also as days pass', async () => {
    const { clock, costs, send, steps } = setup('2027-01-01T12:00Z', simulated);
    await send(run('2027-01-01T00:00Z', 1, { loadW: 1000 }));
    clock.now += 61_000;
    const ask = () => costs(...[1, 7, 30, 365].map((d) => Math.floor(clock.now / (15 * MIN)) * 15 * MIN - d * DAY));
    await ask();
    for (let i = 0; i < 30; i++) {
      steps.mockClear();
      clock.now += i % 2 ? 5 * MIN : HOUR;
      await Promise.all([ask(), ask(), ask()]);
      expect(steps).toHaveBeenCalledTimes(1);
    }
  });
});

describe('load', () => {
  const asked = (steps: ReturnType<typeof setup>['steps']) => steps.mock.calls.map(([, , from, to]) => [from, to]);

  it('reads closed days once, then one query for today however many ask', async () => {
    const { clock, costs, send, steps } = setup('2026-03-10T12:00Z');
    await send(run('2026-03-10T00:00Z', 1, { loadW: 1000, gridW: 1000 }));
    clock.now += 61_000; // stored samples have settled
    await costs('2026-01-01T00:00Z');
    expect(steps).toHaveBeenCalledTimes(3); // 78 days, 30 at a time
    steps.mockClear();

    clock.now += 5 * MIN;
    await Promise.all(Array.from({ length: 20 }, (_, i) => costs(at('2026-03-10T00:00Z') - i * HOUR, '2026-01-01T00:00Z')));
    expect(asked(steps)).toEqual([[at('2026-03-10T00:00Z'), at('2026-03-10T12:05Z')]]);
  });

  it('reads a day again when samples for it arrive late', async () => {
    const { clock, costs, send, steps } = setup('2026-03-10T12:00Z');
    expect((await costs('2026-03-01T00:00Z')).since).toBeNull();
    await send(run('2026-03-08T10:00Z', 1, { loadW: 1000, gridW: 1000 }));
    for (let i = 0; i < 3; i++) {
      steps.mockClear();
      clock.now += 5 * MIN;
      expect((await costs('2026-03-01T00:00Z')).periods[0]!.importedKwh).toBe(1);
    }
    expect(asked(steps)).toEqual([[at('2026-03-10T00:00Z'), at('2026-03-10T12:15Z')]]);
  });

  it('reads only the days that got something while the past is filled in backwards', async () => {
    const { clock, costs, send, steps } = setup('2026-03-10T12:00Z');
    await costs('2026-01-01T00:00Z');
    await send(run('2026-03-06T00:00Z', 24, { loadW: 1000, gridW: 1000 }));
    await send(run('2026-03-05T00:00Z', 24, { loadW: 1000, gridW: 1000 }));
    steps.mockClear();
    clock.now += 5 * MIN;
    expect((await costs('2026-01-01T00:00Z')).periods[0]!.importedKwh).toBe(48);
    expect(asked(steps)[0]![0]).toBeGreaterThanOrEqual(at('2026-03-04T00:00Z'));
    expect(steps).toHaveBeenCalledTimes(2); // those days, and today
  });
});
