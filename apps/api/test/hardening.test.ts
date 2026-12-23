import type { Energy, Sample } from '@batteryflow/contract';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { sharedReads } from '../src/reads.ts';
import { hashKey, type Site } from '../src/sites.ts';
import { MemoryStore, noEnergy } from '../src/store.ts';

const NOW = 1_800_000_000_000;
const QUARTER = 15 * 60_000;
const DAY = 86_400_000;
const site = (id: string): Site => ({ tenant: id, id, name: id, simulated: false, keySha256: hashKey(id) });
const sample = (ts: number): Sample => ({ ts, soc: 100 / 3, pvW: 1000, loadW: 400, batteryW: 600, gridW: 0, packs: [] });
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A database that answers only when told to, and counts. */
class SlowStore extends MemoryStore {
  running: (() => void)[] = [];
  asked: number[] = [];
  constructor() { super(2 * DAY); }
  override energy(_tenant: string, _site: string, from: number): Promise<Energy> {
    this.asked.push(from);
    return new Promise((resolve) => this.running.push(() => resolve({ since: null, kwh: noEnergy() })));
  }
}

const apps: ReturnType<typeof buildApp>['app'][] = [];
afterEach(async () => { for (const app of apps.splice(0)) await app.close(); });

function setup<S extends MemoryStore>(store: S) {
  const clock = { now: NOW };
  const { app } = buildApp({ sites: [site('demo')], store, publicTenants: ['demo'], now: () => clock.now });
  apps.push(app);
  const get = (url: string, headers = {}) => app.inject({ method: 'GET', url, headers });
  const energy = (from: number) => get(`/api/v1/sites/demo/energy?from=${from}`);
  return { app, clock, store, get, energy };
}

describe('shared reads', () => {
  it('asks the database once, however `from` varies within a quarter of an hour', async () => {
    const { store, energy, clock } = setup(new SlowStore());
    const midnight = NOW - 40 * QUARTER;
    const all = Array.from({ length: 200 }, (_, i) => energy(midnight + i).then((r) => r));
    await vi.waitFor(() => expect(store.running).toHaveLength(1));
    store.running[0]!();
    expect((await Promise.all(all)).every((r) => r.statusCode === 200)).toBe(true);
    await energy(midnight + 500);
    expect(store.asked).toEqual([midnight]); // and that one is not moved

    clock.now += 5 * 60_000;
    const later = energy(midnight);
    await vi.waitFor(() => expect(store.running).toHaveLength(2));
    store.running[1]!();
    await later;
  });

  it('gives strangers one query at a time, and a 503 once enough are waiting', async () => {
    const { store, energy } = setup(new SlowStore());
    const all = Array.from({ length: 50 }, (_, i) => energy(NOW - i * DAY).then((r) => r)); // `then` sends it
    const refused = await Promise.race(all.slice(-1));
    expect(refused.statusCode).toBe(503);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    for (let i = 0; i < 9; i++) {
      await vi.waitFor(() => expect(store.running).toHaveLength(i + 1));
      await settle();
      expect(store.running).toHaveLength(i + 1);
      store.running[i]!();
    }
    const codes = (await Promise.all(all)).map((r) => r.statusCode);
    expect(codes.filter((c) => c === 200)).toHaveLength(9);
    expect(codes.filter((c) => c === 503)).toHaveLength(41);
  });

  it('never makes a signed-in reader wait for a stranger, also not for the same thing', async () => {
    const read = sharedReads(() => NOW);
    const [demo, home] = [site('demo'), site('home')];
    const never = () => new Promise<string>(() => {});
    for (let i = 0; i < 9; i++) void read(demo, `k${i}`, NOW + 1, true, never);
    expect(() => read(demo, 'k9', NOW + 1, true, never)).toThrow();
    expect(await read(home, 'k0', NOW + 1, false, async () => 'home')).toBe('home');
    expect(await read(demo, 'k0', NOW + 1, false, async () => 'demo')).toBe('demo');
  });

  it('drops the oldest answers of that site only, and forgets failures', async () => {
    const read = sharedReads(() => NOW);
    const [demo, home] = [site('demo'), site('home')];
    const load = vi.fn(async () => 1);
    await read(home, 'x', NOW + 1, false, load);
    for (let i = 0; i < 33; i++) await read(demo, `k${i}`, NOW + 1, true, load);
    expect(load).toHaveBeenCalledTimes(34);
    await read(home, 'x', NOW + 1, false, load);
    await read(demo, 'k1', NOW + 1, true, load);
    expect(load).toHaveBeenCalledTimes(34);
    await read(demo, 'k0', NOW + 1, true, load);
    expect(load).toHaveBeenCalledTimes(35);

    await expect(read(demo, 'bad', NOW + 1, true, async () => { throw new Error('down'); })).rejects.toThrow('down');
    expect(await read(demo, 'bad', NOW + 1, true, async () => 2)).toBe(2);
  });

  it('serves history from one query until the next step', async () => {
    const { store, get, clock } = setup(new MemoryStore(2 * DAY));
    const history = vi.spyOn(store, 'history');
    for (let i = 0; i < 5; i++) await get('/api/v1/sites/demo/history?hours=24');
    expect(history).toHaveBeenCalledTimes(1);
    clock.now += 5 * 60_000;
    await get('/api/v1/sites/demo/history?hours=24');
    expect(history).toHaveBeenCalledTimes(2);
    expect((await get('/api/v1/sites/demo/history?hours=1.5')).statusCode).toBe(400);
  });
});

describe('rate limit', () => {
  const from = (ip: string) => ({ 'cf-connecting-ip': ip, 'x-forwarded-for': '10.0.0.1' });
  const until429 = async (get: ReturnType<typeof setup>['get'], url: string, headers: (i: number) => object) => {
    for (let i = 0; i < 1000; i++) if ((await get(url, headers(i))).statusCode === 429) return i;
    return Infinity;
  };

  it('counts per client, for a minute', async () => {
    const { get, clock } = setup(new MemoryStore(DAY));
    expect(await until429(get, '/api/v1/sites', () => from('192.0.2.1'))).toBe(300);
    const refused = await get('/api/v1/sites', from('192.0.2.1'));
    expect(refused.headers['retry-after']).toBe('60');
    expect((await get('/api/v1/sites', from('192.0.2.2'))).statusCode).toBe(200);
    expect((await get('/api/v1/sites')).statusCode).toBe(200);
    clock.now += 60_000;
    expect((await get('/api/v1/sites', from('192.0.2.1'))).statusCode).toBe(200);
  });

  it('takes a /64 as one client, and falls back to the proxy when the header is no address', async () => {
    const { get } = setup(new MemoryStore(DAY));
    expect(await until429(get, '/api/v1/sites', (i) => from(`2001:db8::${i.toString(16)}`))).toBe(300);
    expect((await get('/api/v1/sites', from('2001:db8:0:1::1'))).statusCode).toBe(200);
    expect(await until429(get, '/api/v1/sites', (i) => ({ 'cf-connecting-ip': `x${i}`, 'x-forwarded-for': `${i}, 10.0.0.2` }))).toBe(300);
  });

  it('never applies to agents or the health check', async () => {
    const { get } = setup(new MemoryStore(DAY));
    expect(await until429(get, '/api/v1/ingest/newest', () => ({ authorization: 'Bearer demo' }))).toBe(Infinity);
    expect(await until429(get, '/healthz', () => ({}))).toBe(Infinity);
  });
});

describe('over a real connection', () => {
  /** Sends `head`, and everything that came back once the server has closed the connection. */
  const talk = async (app: ReturnType<typeof setup>['app'], head: string) => {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const socket = connect((app.server.address() as AddressInfo).port, '127.0.0.1');
    socket.write(head);
    let answer = '';
    for await (const chunk of socket) answer += chunk;
    return answer;
  };

  it.each(['', 'authorization: Bearer wrong\r\n'])('refuses a bad site key without waiting for the body (%j)', async (key) => {
    const { app } = setup(new MemoryStore(DAY));
    const answer = await talk(app, `POST /api/v1/ingest HTTP/1.1\r\nhost: x\r\n${key}content-type: application/json\r\ncontent-length: 2000000\r\n\r\n{`);
    expect(answer).toMatch(/^HTTP\/1\.1 401 /);
  });

  it('gives a client limited time to send a request, and outlasts the idle time of the proxy', () => {
    const { server } = setup(new MemoryStore(DAY)).app;
    expect([server.headersTimeout, server.requestTimeout, server.keepAliveTimeout, server.timeout]).toEqual([10_000, 30_000, 95_000, 0]);
  });
});

describe('answers', () => {
  it('carry the security headers, also when refused', async () => {
    const { get } = setup(new MemoryStore(DAY));
    for (const url of ['/api/v1/sites', '/api/v1/sites/none/latest', '/api/v1/ingest/newest', '/nothing']) {
      expect((await get(url)).headers, url).toMatchObject({
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
        'strict-transport-security': 'max-age=31536000',
      });
    }
  });

  it('are compressed when large and the client can read it', async () => {
    const { store, get } = setup(new MemoryStore(2 * DAY));
    await store.append('demo', 'demo', Array.from({ length: 288 }, (_, i) => sample(NOW - (287 - i) * 300_000)));
    const url = '/api/v1/sites/demo/history';
    const [plain, small] = [await get(url), await get('/api/v1/sites', { 'accept-encoding': 'gzip' })];
    const packed = await get(url, { 'accept-encoding': 'gzip, br' });
    expect(packed.headers).toMatchObject({ 'content-encoding': 'gzip', vary: 'accept-encoding' });
    expect(gunzipSync(packed.rawPayload).toString()).toBe(plain.body);
    expect(Number(packed.headers['content-length'])).toBe(packed.rawPayload.length);
    expect(plain.headers).toMatchObject({ vary: 'accept-encoding' });
    expect(plain.headers).not.toHaveProperty('content-encoding');
    expect(small.headers).not.toHaveProperty('content-encoding');
  });

  it('do not say what went wrong inside', async () => {
    const store = new MemoryStore(DAY);
    store.energy = () => Promise.reject(new Error('http://database:8428 said no'));
    const failed = await setup(store).energy(NOW - DAY);
    expect(failed.statusCode).toBe(500);
    expect(failed.json()).toEqual({ error: 'something went wrong here' });
  });
});
