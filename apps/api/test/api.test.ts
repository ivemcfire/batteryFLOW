import type { Sample } from '@batteryflow/contract';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { hashKey, parseSites, type Site } from '../src/sites.ts';
import { MemoryStore } from '../src/store.ts';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const site = (tenant: string, id: string, key: string): Site => ({ tenant, id, name: id, simulated: false, keySha256: hashKey(key) });
const sample = (ts: number, soc = 50): Sample => ({ ts, soc, pvW: 1000, loadW: 400, batteryW: 600, gridW: 0, packs: [] });

function setup() {
  const { app, registry } = buildApp({
    sites: [site('demo', 'house', 'demo-key'), site('acme', 'factory', 'acme-key')],
    store: new MemoryStore(48 * 60 * MIN),
    publicTenant: 'demo',
    now: () => NOW,
  });
  const send = (key: string, samples: unknown[]) =>
    app.inject({ method: 'POST', url: '/api/v1/ingest', headers: { authorization: `Bearer ${key}` }, payload: { samples } });
  const get = (url: string) => app.inject({ method: 'GET', url });
  return { registry, send, get };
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

  it('ignores duplicates and reports what it held before', async () => {
    const { send } = setup();
    expect((await send('demo-key', [sample(NOW - MIN)])).json()).toEqual({ accepted: 1, previousTs: null });
    expect((await send('demo-key', [sample(NOW - MIN), sample(NOW)])).json()).toEqual({ accepted: 1, previousTs: NOW - MIN });
  });

  it('accepts older samples without moving latest backwards', async () => {
    const { send, get } = setup();
    await send('demo-key', [sample(NOW, 70)]);
    await send('demo-key', [sample(NOW - 60 * MIN, 40), sample(NOW - 30 * MIN, 55)]);
    expect((await get('/api/v1/sites/house/latest')).json().soc).toBe(70);
    expect((await get('/api/v1/sites/house/history')).json().map((p: { soc: number }) => p.soc)).toEqual([40, 55, 70]);
  });
});

describe('tenancy', () => {
  it('never shows one tenant the data of another', async () => {
    const { send, get } = setup();
    await send('acme-key', [sample(NOW)]);
    expect((await get('/api/v1/sites')).json().map((s: { id: string }) => s.id)).toEqual(['house']);
    expect((await get('/api/v1/sites/factory/latest')).statusCode).toBe(404);
    expect((await get('/api/v1/sites/factory/history')).statusCode).toBe(404);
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
