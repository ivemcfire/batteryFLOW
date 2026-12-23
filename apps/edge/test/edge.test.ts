import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Config, entitiesOf } from '../src/config.ts';
import { HomeAssistant } from '../src/home-assistant.ts';
import { replay, Site, toDetails, toForecast, toSample } from '../src/site.ts';

const T = 1_800_000_000_000;
const MIN = 60_000;
const pack = (n: number) => ({
  id: `pack-${n}`, soc: `s.p${n}_soc`, capacityAh: `s.p${n}_ah`, voltage: `s.p${n}_v`, current: `s.p${n}_a`,
  tempC: `s.p${n}_t`, cellMinV: `s.p${n}_min`, cellMaxV: `s.p${n}_max`,
});
const config = Config.parse({
  homeAssistantUrl: 'http://ha.test',
  site: { soc: 's.soc', pvW: 's.pv', loadW: 's.load', batteryW: { entity: 's.battery', scale: -1 }, gridW: 's.grid' },
  packs: [pack(1), pack(2)],
  forecast: 's.weather',
});
const packStates = (n: number) => ({
  [`s.p${n}_soc`]: '80', [`s.p${n}_ah`]: '287', [`s.p${n}_v`]: '53.1', [`s.p${n}_a`]: '-2', [`s.p${n}_t`]: '14',
  [`s.p${n}_min`]: '3.31', [`s.p${n}_max`]: '3.32',
});
const states: Record<string, string> = {
  's.soc': '76.4', 's.pv': '363', 's.load': '990.0', 's.battery': '806', 's.grid': '0.0', ...packStates(1), ...packStates(2),
};
const sampleOf = (s: Record<string, string>) => toSample(config, T, (e) => s[e]);

describe('sample', () => {
  it('turns states into the contract, with the battery sign the right way round', () => {
    expect(sampleOf(states)).toMatchObject({ ts: T, soc: 76.4, pvW: 363, loadW: 990, batteryW: -806, gridW: 0 });
    expect(sampleOf(states)?.packs.map((p) => p.id)).toEqual(['pack-1', 'pack-2']);
    expect(sampleOf(states)).not.toHaveProperty('evW');
  });

  it.each(['unavailable', 'unknown', ''])('sends nothing rather than a made-up figure when one is "%s"', (state) => {
    expect(sampleOf({ ...states, 's.soc': state })).toBeNull();
  });

  it('leaves out only the pack that is unreachable', () => {
    expect(sampleOf({ ...states, 's.p1_v': 'unavailable' })?.packs.map((p) => p.id)).toEqual(['pack-2']);
  });

  it('keeps a pack that does not report its cells, without inventing them', () => {
    const packs = sampleOf({ ...states, 's.p1_min': 'unavailable' })!.packs;
    expect(packs).toHaveLength(2);
    expect(packs[0]).not.toHaveProperty('cellMinV');
    const { cellMinV, cellMaxV, ...noCells } = pack(1);
    const bare = Config.parse({ ...config, packs: [noCells] });
    expect(toSample(bare, T, (e) => states[e])!.packs[0]).toEqual({ id: 'pack-1', soc: 80, capacityAh: 287, voltage: 53.1, current: -2, tempC: 14 });
  });

  it('takes a few watts below zero as zero', () => expect(sampleOf({ ...states, 's.pv': '-4' })?.pvW).toBe(0));
});

describe('pack details', () => {
  const detailed = Config.parse({
    homeAssistantUrl: 'http://ha.test',
    site: { soc: 's.soc', pvW: 's.pv', loadW: 's.load', batteryW: 's.battery', gridW: 's.grid' },
    packs: [{
      ...pack(1),
      details: {
        temps: [{ reading: 's.t1' }, { name: 'MOS', reading: 's.mos' }], cells: ['s.c1', 's.c2', 's.c3'], remainingAh: 's.left',
        cycles: 's.cycles', balancing: 's.balancer', balancingA: 's.balance_a', heating: 's.heating',
      },
    }, pack(2)],
  });
  const full: Record<string, string> = {
    's.t1': '14.5', 's.mos': '18', 's.c1': '3.301', 's.c2': '3.302', 's.c3': '3.303', 's.left': '170.5', 's.cycles': '12',
    's.balancer': 'Discharge balancing', 's.balance_a': '-1.28', 's.heating': 'off',
  };
  const read = (more: Record<string, string> = {}) => toDetails(detailed, (e) => ({ ...full, ...more })[e]);

  it('are read for the packs that have any', () => {
    expect(read()).toEqual([{
      id: 'pack-1', temps: [{ c: 14.5 }, { name: 'MOS', c: 18 }], cells: [3.301, 3.302, 3.303], remainingAh: 170.5, cycles: 12,
      balancing: { on: true, currentA: -1.28 }, heating: false,
    }]);
    expect(read({ 's.balancer': 'Idle' })[0]!.balancing!.on).toBe(false);
  });

  it('leave out what cannot be read, and keep the place of a cell', () => {
    const gone = 'unavailable';
    expect(read({ 's.t1': gone, 's.c2': gone, 's.left': gone, 's.cycles': gone, 's.balancer': gone, 's.heating': gone }))
      .toEqual([{ id: 'pack-1', temps: [{ name: 'MOS', c: 18 }], cells: [3.301, null, 3.303] }]);
    expect(read({ 's.c1': gone, 's.c2': gone, 's.c3': gone })[0]!.cells).toEqual([]);
  });

  it('never hold up the sample, and are never looked up in the past', () => {
    expect(read({ 's.c1': '3301' })).toEqual([]);
    expect(entitiesOf(detailed)).not.toContain('s.c1');
    expect(toSample(detailed, T, (e) => states[e])!.packs[0]).not.toHaveProperty('details');
  });
});

describe('car charger', () => {
  const withCharger = (evW: unknown) => Config.parse({
    homeAssistantUrl: 'http://ha.test',
    site: { soc: 's.soc', pvW: 's.pv', loadW: 's.load', batteryW: { entity: 's.battery', scale: -1 }, gridW: 's.grid', evW },
  });
  const sample = (evW: unknown, extra = {}) => toSample(withCharger(evW), T, (e) => ({ ...states, ...extra })[e]);

  it('is reported as 0 while it has no entity, and changes no other figure', () => {
    const { evW, ...rest } = sample(0)!;
    expect(evW).toBe(0);
    expect(rest).toEqual(sample(undefined));
    expect(entitiesOf(withCharger(0))).toEqual(entitiesOf(withCharger(undefined)));
  });

  it('is reported for the past too', () => {
    const history = new Map(Object.entries(states).map(([e, state]) => [e, [{ ts: T, state }]]));
    expect(replay(withCharger(0), history, T, T + 3 * MIN).map((s) => s.evW)).toEqual([0, 0]);
  });

  it('is read from its entity once there is one', () => {
    expect(sample('s.car', { 's.car': '3600' })?.evW).toBe(3600);
    expect(entitiesOf(withCharger('s.car'))).toContain('s.car');
  });

  it('takes no other fixed figure', () => expect(() => withCharger(500)).toThrow());
});

describe('replay', () => {
  it('carries each state forward, and leaves a gap where the inverter was unreachable', () => {
    const history = new Map(Object.entries(states).map(([e, state]) => [e, [{ ts: T, state }]]));
    history.set('s.pv', [
      { ts: T, state: '100' }, { ts: T + 2.5 * MIN, state: '200' },
      { ts: T + 4.5 * MIN, state: 'unavailable' }, { ts: T + 6.5 * MIN, state: '300' },
    ]);
    const samples = replay(config, history, T, T + 9 * MIN);
    expect(samples.map((s) => [(s.ts - T) / MIN, s.pvW])).toEqual([[1, 100], [2, 100], [3, 200], [4, 200], [7, 300], [8, 300]]);
  });
});

describe('forecast', () => {
  const day = { datetime: '2026-12-22T00:00:00+0200', condition: 'rainy', temperature: 12, templow: 5, precipitation: 1.19 };
  const weather = (forecast: unknown) => toForecast({ entity_id: 's.weather', state: 'ok', attributes: { forecast } });
  it('is translated, without the days that miss something', () => {
    expect(weather([day, { ...day, templow: null }, { ...day, condition: 'new' }]))
      .toEqual([{ date: '2026-12-22', condition: 'rain', highC: 12, lowC: 5, rainMm: 1.19 }]);
  });
  it('is empty when there is none', () => {
    expect(weather(undefined)).toEqual([]);
    expect(toForecast(undefined)).toEqual([]);
  });
});

describe('Home Assistant', () => {
  const server = createServer();
  afterEach(() => { server.close(); });

  it('is only ever asked with GET', async () => {
    const seen: string[] = [];
    server.on('request', (req, res) => {
      seen.push(`${req.method} ${new URL(req.url!, 'http://x').pathname.split('/').slice(0, 4).join('/')}`);
      const rows = Object.entries(states).map(([entity_id, state]) => ({ entity_id, state, attributes: {}, last_changed: new Date(T).toISOString() }));
      res.end(JSON.stringify(req.url!.startsWith('/api/states') ? rows : rows.map((r) => [r])));
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const ha = new HomeAssistant(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'token');
    const site = new Site(config, ha, () => T);
    expect((await site.live())?.soc).toBe(76.4);
    const past = [];
    for await (const samples of site.past(T, T + 7 * 60 * MIN)) past.push(...samples);
    expect(past).toHaveLength(419);
    expect(seen).toEqual(['GET /api/states', 'GET /api/history/period', 'GET /api/history/period']);
  });

  it('is asked for each entity once', () => expect(entitiesOf(config)).toHaveLength(5 + 14));
});
