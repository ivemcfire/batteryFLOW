import type { Sample } from '@batteryflow/contract';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { hashKey, parseSites, type Site } from '../src/sites.ts';
import { MemoryStore } from '../src/store.ts';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const site = (tenant: string, id: string, key: string): Site => ({ tenant, id, name: id, simulated: false, keySha256: hashKey(key) });
const sample = (ts: number, soc = 50): Sample => ({ ts, soc, pvW: 1000, loadW: 400, batteryW: 600, gridW: 0, packs: [] });

function setup(publicTenants = ['demo']) {
  const store = new MemoryStore(48 * 60 * MIN);
  const { app, registry } = buildApp({
    sites: [site('demo', 'house', 'demo-key'), site('acme', 'factory', 'acme-key')],
    store,
    publicTenants,
    now: () => NOW,
  });
  const sendAll = (key: string, payload: object) =>
    app.inject({ method: 'POST', url: '/api/v1/ingest', headers: { authorization: `Bearer ${key}` }, payload });
  const send = (key: string, samples: unknown[], forecast?: unknown[]) => sendAll(key, { samples, forecast });
  const newest = (key: string) =>
    app.inject({ method: 'GET', url: '/api/v1/ingest/newest', headers: { authorization: `Bearer ${key}` } });
  const oldest = (key: string) =>
    app.inject({ method: 'GET', url: '/api/v1/ingest/oldest', headers: { authorization: `Bearer ${key}` } });
  const get = (url: string) => app.inject({ method: 'GET', url });
  return { registry, store, sendAll, oldest, send, newest, get };
}

describe('ingest', () => {
  it('refuses an unknown key', async () => {
    const { send } = setup();
    expect((await send('wrong', [sample(NOW)])).statusCode).toBe(401);
  });

  it('refuses out-of-range and future samples', async () => {
    const { send } = setup();
    expect((await send('demo-key', [sample(NOW, 140)])).statusCode).toBe(400);
    expect((await send('demo-key', [sample(NOW + 10 * MIN)])).statusCode).toBe(400);
  });

  it('tells a site its own newest sample, and nobody else', async () => {
    const { newest, send } = setup();
    expect((await newest('demo-key')).json()).toEqual({ ts: null });
    await send('demo-key', [sample(NOW - MIN)]);
    expect((await newest('demo-key')).json()).toEqual({ ts: NOW - MIN });
    expect((await newest('acme-key')).json()).toEqual({ ts: null });
    expect((await newest('wrong')).statusCode).toBe(401);
  });

  it('refuses samples older than what is kept, and tells a site its own oldest', async () => {
    const { oldest, send } = setup();
    expect((await oldest('demo-key')).json()).toEqual({ ts: null });
    expect((await send('demo-key', [sample(NOW - 401 * 24 * 60 * MIN)])).statusCode).toBe(400);
    await send('demo-key', [sample(NOW)]);
    await send('demo-key', [sample(NOW - 60 * MIN)]);
    expect((await oldest('demo-key')).json()).toEqual({ ts: NOW - 60 * MIN });
    expect((await oldest('acme-key')).json()).toEqual({ ts: null });
    expect((await oldest('wrong')).statusCode).toBe(401);
  });

  it('accepts older samples without moving latest backwards', async () => {
    const { send, get } = setup();
    await send('demo-key', [sample(NOW, 70)]);
    await send('demo-key', [sample(NOW - 60 * MIN, 40), sample(NOW - 30 * MIN, 55)]);
    expect((await get('/api/v1/sites/house/latest')).json().soc).toBe(70);
    expect((await get('/api/v1/sites/house/history')).json().map((p: { soc: number }) => p.soc)).toEqual([40, 55, 70]);
  });
});

describe('car charger', () => {
  it('averages charging power, and leaves it out for a site without a charger', async () => {
    const { send, get } = setup();
    await send('demo-key', [
      sample(NOW - 60 * MIN),
      { ...sample(NOW - 60_000), evW: 3000 },
      { ...sample(NOW - 50_000), evW: 1000 },
    ]);
    const points = (await get('/api/v1/sites/house/history')).json();
    expect(points[0]).not.toHaveProperty('evW');
    expect(points.at(-1).evW).toBe(2000);
  });
});

describe('forecast', () => {
  const day = { date: '2027-01-15', condition: 'rain', highC: 8, lowC: 2, rainMm: 4.5 };

  it('keeps the newest forecast, also when a later request has none', async () => {
    const { send, get } = setup();
    expect((await get('/api/v1/sites/house/forecast')).json()).toEqual([]);
    await send('demo-key', [sample(NOW - MIN)], [{ ...day, highC: 5 }]);
    await send('demo-key', [sample(NOW)], [day]);
    await send('demo-key', [sample(NOW + 1)]);
    expect((await get('/api/v1/sites/house/forecast')).json()).toEqual([day]);
  });

  it('refuses a condition or date it does not know', async () => {
    const { send } = setup();
    expect((await send('demo-key', [sample(NOW)], [{ ...day, condition: 'frogs' }])).statusCode).toBe(400);
    expect((await send('demo-key', [sample(NOW)], [{ ...day, date: 'Friday' }])).statusCode).toBe(400);
  });
});

describe('pack details', () => {
  const packs = [{ id: 'pack-1', temps: [{ c: 14 }], cells: [3.301, null], cycles: 12 }];

  it('are the newest a site sent, for those who may read it, and never stored', async () => {
    const { store, sendAll, get } = setup();
    const append = vi.spyOn(store, 'append');
    expect((await get('/api/v1/sites/house/packs')).json()).toEqual({ ts: null, packs: [] });
    await sendAll('demo-key', { samples: [sample(NOW)], packs });
    await sendAll('demo-key', { samples: [sample(NOW - MIN)], packs: [] }); // older
    await sendAll('demo-key', { samples: [sample(NOW)] });
    expect((await get('/api/v1/sites/house/packs')).json()).toEqual({ ts: NOW, packs });
    expect(JSON.stringify(append.mock.calls)).not.toContain('3.301');
    await sendAll('acme-key', { samples: [sample(NOW)], packs });
    expect((await get('/api/v1/sites/factory/packs')).statusCode).toBe(404);
  });

  it('are refused out of range', async () => {
    const { sendAll } = setup();
    expect((await sendAll('demo-key', { samples: [sample(NOW)], packs: [{ ...packs[0], cells: [3301] }] })).statusCode).toBe(400);
  });
});

describe('tenancy', () => {
  it('never shows one tenant the data of another', async () => {
    const { send, get } = setup();
    await send('acme-key', [sample(NOW)]);
    expect((await get('/api/v1/sites')).json().map((s: { id: string }) => s.id)).toEqual(['house']);
    expect((await get('/api/v1/sites/factory/latest')).statusCode).toBe(404);
    expect((await get('/api/v1/sites/factory/history')).statusCode).toBe(404);
    expect((await get('/api/v1/sites/factory/forecast')).statusCode).toBe(404);
    expect((await get(`/api/v1/sites/factory/energy?from=${NOW - MIN}`)).statusCode).toBe(404);
  });

  it('shows several tenants only when the server is told to', async () => {
    const { get } = setup(['acme', 'demo']);
    expect((await get('/api/v1/sites')).json().map((s: { id: string }) => s.id)).toEqual(['house', 'factory']);
  });

  it('ignores a tenant named by the client', async () => {
    const { send, get } = setup();
    await send('acme-key', [sample(NOW)]);
    expect((await get('/api/v1/sites/factory/latest?tenant=acme')).statusCode).toBe(404);
  });

  it('does not leak key hashes', async () => {
    const { get } = setup();
    expect((await get('/api/v1/sites')).body).not.toContain('keySha256');
  });
});

describe('energy', () => {
  it('adds up from a moment, and refuses one in the future or too long ago', async () => {
    const { send, get } = setup();
    await send('demo-key', Array.from({ length: 60 }, (_, i) => sample(NOW - (60 - i) * MIN)));
    const energy = (await get(`/api/v1/sites/house/energy?from=${NOW - 60 * MIN - 1}`)).json();
    expect(energy.since).toBe(NOW - 60 * MIN);
    expect(energy.kwh.produced).toBeGreaterThan(0.9);
    for (const from of [NOW + 1, NOW - 400 * 86_400_000, 'soon']) {
      expect((await get(`/api/v1/sites/house/energy?from=${from}`)).statusCode).toBe(400);
    }
  });
});

describe('site file', () => {
  it('refuses two sites sharing a key', () => {
    expect(() => parseSites(JSON.stringify([site('a', 'x', 'k'), site('b', 'y', 'k')]))).toThrow('share a key');
  });
});

it('exposes telemetry age per site', async () => {
  const { registry, send } = setup();
  await send('demo-key', [sample(NOW - 2 * MIN)]);
  expect(await registry.metrics()).toContain('batteryflow_telemetry_age_seconds{tenant="demo",site="house"} 120');
});
