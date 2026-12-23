import type { Sample } from '@batteryflow/contract';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InjectOptions } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { loginConfig, type LoginConfig } from '../src/login-config.ts';
import { hashKey, type Site } from '../src/sites.ts';
import { MemoryStore } from '../src/store.ts';
import { CLIENT, startProvider } from './fake-provider.ts';

const PUBLIC_URL = 'https://batteryflow.example.com';
const CALLBACK = `${PUBLIC_URL}/api/v1/auth/callback`;
const HOUR = 3_600_000;
const site = (tenant: string, id: string): Site => ({ tenant, id, name: id, simulated: false, keySha256: hashKey(id) });
const SITES = [site('demo', 'show-house'), site('a', 'house-a'), site('b', 'house-b')];
const ALICE = { sub: 'u-1', name: 'Alice', groups: ['batteryflow:a', 'family'] };
const BOB = { sub: 'u-2', name: 'Bob', groups: ['batteryflow:b'] };

const dir = mkdtempSync(join(tmpdir(), 'batteryflow-'));
const file = (name: string, content: string) => {
  writeFileSync(join(dir, name), content);
  return join(dir, name);
};
const SECRET_FILES = { OIDC_CLIENT_SECRET_FILE: file('secret', `${CLIENT.secret}\n`), SESSION_KEY_FILE: file('session', 'k'.repeat(40)) };
let provider: Awaited<ReturnType<typeof startProvider>>;
const env = (issuer = provider.issuer) => ({ OIDC_ISSUER: issuer, OIDC_CLIENT_ID: CLIENT.id, PUBLIC_URL, ...SECRET_FILES });

beforeAll(async () => { provider = await startProvider(CALLBACK); });
beforeEach(() => { Object.assign(provider, { issuer: provider.url, forwardedHosts: [], person: ALICE, override: {}, forge: false }); });
afterAll(async () => {
  await provider.close();
  rmSync(dir, { recursive: true });
});

async function setup(login: LoginConfig | 'off' = loginConfig(env())!) {
  let ahead = 0;
  const now = () => Date.now() + ahead;
  const store = new MemoryStore(48 * HOUR);
  const { app, routes } = buildApp({ sites: SITES, store, publicTenants: ['demo'], now, ...(login !== 'off' && { login }) });
  await app.ready();
  for (const s of SITES) {
    const samples: Sample[] = [{ ts: now() - 1000, soc: 50, pvW: 0, loadW: 0, batteryW: 0, gridW: 0, packs: [] }];
    const sent = await app.inject({ method: 'POST', url: '/api/v1/ingest', headers: { authorization: `Bearer ${s.id}` }, payload: { samples } });
    expect(sent.statusCode).toBe(200);
  }

  /** One browser: keeps its cookies the way a real one does. */
  const browser = () => {
    const cookies = new Map<string, string>();
    const send = async (options: InjectOptions) => {
      const cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
      const res = await app.inject({ ...options, headers: { ...options.headers, ...(cookie && { cookie }) } });
      for (const c of res.cookies) if (c.value) cookies.set(c.name, encodeURIComponent(c.value)); else cookies.delete(c.name);
      return res;
    };
    const get = (url: string, headers = {}) => send({ method: 'GET', url, headers });
    /** Goes to the provider and comes back with the address of the callback, not opened yet. */
    const authorize = async () => {
      const start = await get('/api/v1/auth/login');
      expect(start.statusCode).toBe(302);
      const back = await fetch((start.headers.location as string).replace(provider.issuer, provider.url), { redirect: 'manual' });
      expect(back.status).toBe(302);
      return new URL(back.headers.get('location')!);
    };
    const open = (url: URL) => get(url.pathname + url.search);
    const signIn = async () => open(await authorize());
    const sites = async () => (await get('/api/v1/sites')).json().map((s: Site) => s.id);
    const me = async () => (await get('/api/v1/me')).json().user;
    return { cookies, send, get, authorize, open, signIn, sites, me };
  };
  return { app, store, routes, browser, later: (ms: number) => { ahead += ms; } };
}

type Browser = ReturnType<Awaited<ReturnType<typeof setup>>['browser']>;
const refused = async (b: Browser, res: Awaited<ReturnType<Browser['open']>>) => {
  expect(res.statusCode).toBe(401);
  expect(b.cookies.has('__Host-session')).toBe(false);
  expect(await b.me()).toBeNull();
  expect(await b.sites()).toEqual(['show-house']);
};

describe('provider reached from inside', () => {
  it('sends browsers to the public name, and its own requests to the inside address', async () => {
    provider.issuer = 'https://auth.example.com';
    const { browser } = await setup(loginConfig({ ...env(), OIDC_INTERNAL_URL: provider.url })!);
    const b = browser();
    expect((await b.get('/api/v1/auth/login')).headers.location).toMatch(/^https:\/\/auth\.example\.com\/authorize\?/);
    provider.forwardedHosts = [];
    expect((await b.signIn()).headers.location).toBe('/');
    expect(await b.sites()).toEqual(['show-house', 'house-a']);
    expect(provider.forwardedHosts.filter(Boolean)).toEqual(['auth.example.com', 'auth.example.com']); // token, keys
  });

  it('still refuses a token from another issuer', async () => {
    provider.issuer = 'https://auth.example.com';
    const { browser } = await setup(loginConfig({ ...env(), OIDC_INTERNAL_URL: provider.url })!);
    provider.override = { iss: provider.url };
    const b = browser();
    await refused(b, await b.signIn());
  });
});

describe('tenant isolation', () => {
  // Every route that does not name a site. A new one has to be added here on purpose, or named in a path and tested below.
  const NOT_PER_SITE = [
    'GET /healthz', 'GET /api/v1/me', 'GET /api/v1/sites', 'GET /api/v1/ingest/newest', 'GET /api/v1/ingest/oldest', 'POST /api/v1/ingest',
    'GET /api/v1/auth/login', 'GET /api/v1/auth/callback', 'POST /api/v1/auth/logout',
  ].flatMap((r) => (r.startsWith('GET') ? [r, r.replace('GET', 'HEAD')] : [r]));

  it.each([
    [ALICE, 'house-a', 'house-b'],
    [BOB, 'house-b', 'house-a'],
  ])('$name reads their own house, and no route tells the other from one that does not exist', async (person, own, other) => {
    provider.person = person;
    const { routes, browser } = await setup();
    const b = browser();
    expect((await b.signIn()).headers.location).toBe('/');
    expect(await b.me()).toEqual({ name: person.name });
    expect((await b.sites()).toSorted()).toEqual([own, 'show-house']);

    const perSite = routes.filter((r) => !NOT_PER_SITE.includes(`${r.method} ${r.url}`));
    expect(perSite.length).toBeGreaterThanOrEqual(10);
    for (const { method, url } of perSite) {
      const label = `${method} ${url}`;
      expect(url, `${label} is neither per site nor known`).toContain('/:site');
      const ask = (id: string) =>
        b.send({ method: method as 'GET', url: `${url.replace(':site', id)}?from=${Date.now() - HOUR}&hours=1` });
      expect((await ask(own)).statusCode, label).toBe(200);
      const [theirs, unknown] = [await ask(other), await ask('no-such-house')];
      expect(theirs.statusCode, label).toBe(404);
      expect(theirs.body, label).toBe(unknown.body);
      const headers = ({ date, ...rest }: typeof theirs.headers) => rest;
      expect(headers(theirs.headers), label).toEqual(headers(unknown.headers));
      expect(theirs.headers['cache-control'], label).toBe('no-store');
    }
  });

  it('shows only public houses to someone not signed in, or without a matching group', async () => {
    const { browser } = await setup();
    const b = browser();
    expect(await b.sites()).toEqual(['show-house']);
    expect((await b.get('/api/v1/sites/show-house/latest')).statusCode).toBe(200);
    expect((await b.get('/api/v1/sites/house-a/latest')).statusCode).toBe(404);
    for (const groups of [undefined, 'batteryflow:a', ['a', 'batteryflow:', 'batteryflow:A', 'batteryflow:a b', 'xbatteryflow:a', 'batteryflow:a\n', 7]]) {
      provider.person = { sub: 'u-3', groups };
      await b.signIn();
      expect(await b.me()).toEqual({ name: 'u-3' });
      expect(await b.sites()).toEqual(['show-house']);
    }
  });

  it('takes no tenant or group from the request', async () => {
    const { browser } = await setup();
    const b = browser();
    await b.signIn();
    const ask = '?tenant=b&tenants=b&groups=batteryflow:b';
    const headers = { 'x-tenant': 'b', 'x-groups': 'batteryflow:b', 'x-forwarded-groups': 'batteryflow:b', 'x-authentik-groups': 'batteryflow:b' };
    expect((await b.get(`/api/v1/sites/house-b/latest${ask}`, headers)).statusCode).toBe(404);
    const list = await b.send({ method: 'GET', url: `/api/v1/sites${ask}`, headers, payload: { tenant: 'b', groups: ['batteryflow:b'] } });
    expect(list.body).not.toContain('house-b');

    const back = await b.authorize();
    back.searchParams.set('groups', 'batteryflow:b');
    back.searchParams.set('tenant', 'b');
    await b.open(back);
    expect(await b.sites()).toEqual(['show-house', 'house-a']);
  });
});

describe('strangers', () => {
  it('cannot keep a signed-in reader from their house', async () => {
    const { app, store, browser } = await setup();
    const owner = browser();
    await owner.signIn();
    const energy = vi.spyOn(store, 'energy');
    energy.mockImplementation(() => new Promise(() => {}));
    const ask = (i: number) => `/api/v1/sites/show-house/energy?from=${Date.now() - i * 24 * HOUR}`;
    const flood = Array.from({ length: 30 }, (_, i) => app.inject({ method: 'GET', url: ask(i + 1) }).then((r) => r)); // `then` sends it
    expect((await flood.at(-1)!).statusCode).toBe(503);
    expect(energy).toHaveBeenCalledTimes(1);
    energy.mockRestore();
    for (const url of ['energy?from=' + (Date.now() - HOUR), 'history', 'latest']) {
      expect((await owner.get(`/api/v1/sites/house-a/${url}`)).statusCode, url).toBe(200);
    }
    expect((await owner.get(ask(1))).statusCode).toBe(200);
  });

  it('get fewer tries at signing in than at reading', async () => {
    const { browser } = await setup();
    const b = browser();
    const codes = [];
    for (let i = 0; i < 21; i++) codes.push((await b.get(i % 2 ? '/api/v1/auth/callback' : '/api/v1/auth/login')).statusCode);
    expect(codes.indexOf(429)).toBe(20);
    expect((await b.get('/api/v1/sites')).statusCode).toBe(200);
  });
});

describe('session', () => {
  it('sets a locked-down cookie that shows nothing', async () => {
    const { browser } = await setup();
    const res = await browser().signIn();
    const cookie = res.cookies.find((c) => c.name === '__Host-session')!;
    expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: 12 * 3600 });
    expect(cookie).not.toHaveProperty('domain');
    expect(Buffer.from(cookie.value, 'base64').toString()).not.toContain('Alice');
  });

  it('refuses a changed cookie, one from another key, and a login cookie in its place', async () => {
    const { browser } = await setup();
    const b = browser();
    await b.signIn();
    const good = b.cookies.get('__Host-session')!;
    for (const at of [0, 40, good.length - 10]) {
      b.cookies.set('__Host-session', good.slice(0, at) + (good[at] === 'x' ? 'y' : 'x') + good.slice(at + 1));
      expect(await b.sites()).toEqual(['show-house']);
    }
    b.cookies.set('__Host-session', good);
    expect(await b.sites()).toEqual(['show-house', 'house-a']);

    await b.get('/api/v1/auth/login');
    b.cookies.set('__Host-session', b.cookies.get('__Host-login')!);
    expect(await b.me()).toBeNull();

    const elsewhere = await setup({ ...loginConfig(env())!, sessionKey: Buffer.alloc(32, 1) });
    const c = elsewhere.browser();
    c.cookies.set('__Host-session', good);
    expect(await c.sites()).toEqual(['show-house']);
  });

  it('ends after 12 hours, also when the browser keeps the cookie', async () => {
    const { browser, later } = await setup();
    const b = browser();
    await b.signIn();
    later(12 * HOUR - 60_000);
    expect(await b.sites()).toEqual(['show-house', 'house-a']); // using it does not extend it
    later(2 * 60_000);
    expect(b.cookies.has('__Host-session')).toBe(true);
    expect(await b.me()).toBeNull();
    expect(await b.sites()).toEqual(['show-house']);
    expect((await b.get('/api/v1/sites/house-a/latest')).statusCode).toBe(404);
  });

  it('signs out, but not for another site', async () => {
    const { browser } = await setup();
    const b = browser();
    await b.signIn();
    const out = (headers: Record<string, string>) => b.send({ method: 'POST', url: '/api/v1/auth/logout', headers });
    const EVIL = 'https://evil.example.com';
    for (const headers of [{}, { origin: EVIL }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site', origin: PUBLIC_URL }]) {
      const res = await out(headers as Record<string, string>);
      expect(res.statusCode).toBe(403);
      expect(res.cookies).toEqual([]);
    }
    expect((await b.get('/api/v1/auth/logout')).statusCode).toBe(404);
    expect(await b.me()).toEqual({ name: 'Alice' });
    expect((await out({ origin: PUBLIC_URL })).statusCode).toBe(204);
    expect(await b.sites()).toEqual(['show-house']);
    await b.signIn();
    expect((await out({ 'sec-fetch-site': 'same-origin' })).statusCode).toBe(204);
    expect(await b.me()).toBeNull();
  });
});

describe('login', () => {
  it.each([
    ['nonce', { override: { nonce: 'another' } }],
    ['audience', { override: { aud: 'another-client' } }],
    ['issuer', { override: { iss: 'https://idp.example.com' } }],
    ['expiry', { override: { exp: 1 } }],
    ['signature', { forge: true }],
  ])('refuses a token with the wrong %s', async (_what, wrong) => {
    const { browser } = await setup();
    const b = browser();
    Object.assign(provider, wrong);
    await refused(b, await b.signIn());
  });

  it('refuses a wrong state, a missing login cookie, a late answer, and the same answer twice', async () => {
    const { browser, later } = await setup();
    const b = browser();
    const forged = await b.authorize();
    forged.searchParams.set('state', 'another');
    await refused(b, await b.open(forged));

    const stolen = await b.authorize();
    const victim = browser();
    await refused(victim, await victim.open(stolen));

    const slow = await b.authorize();
    later(11 * 60_000);
    await refused(b, await b.open(slow));

    const once = await b.authorize();
    const kept = b.cookies.get('__Host-login')!;
    expect((await b.open(once)).statusCode).toBe(302);
    b.cookies.clear();
    b.cookies.set('__Host-login', kept);
    await refused(b, await b.open(once));
  });

  it('always builds the redirect from its own address, and always ends at the start page', async () => {
    const { browser } = await setup();
    const b = browser();
    const evil = { host: 'evil.example.com', 'x-forwarded-host': 'evil.example.com' };
    const start = await b.get('/api/v1/auth/login?returnTo=https://evil.example.com&redirect_uri=https://evil.example.com', evil);
    const asked = new URL(start.headers.location as string);
    expect(asked.origin).toBe(provider.issuer);
    expect(asked.searchParams.get('redirect_uri')).toBe(CALLBACK);
    const back = new URL((await fetch(asked, { redirect: 'manual' })).headers.get('location')!);
    back.searchParams.set('returnTo', 'https://evil.example.com');
    expect((await b.get(back.pathname + back.search, evil)).headers.location).toBe('/');
  });

  it('starts and serves while the provider is down, and signs in once it is back', async () => {
    const gone = await startProvider(CALLBACK);
    await gone.close();
    const { browser } = await setup(loginConfig(env(gone.issuer))!);
    const b = browser();
    expect(await b.sites()).toEqual(['show-house']);
    expect((await b.get('/api/v1/me')).json()).toEqual({ loginEnabled: true, user: null });
    expect((await b.get('/api/v1/auth/login')).statusCode).toBe(503);

    const again = await startProvider(CALLBACK, Number(new URL(gone.issuer).port));
    again.person = ALICE;
    await b.signIn();
    expect(await b.sites()).toEqual(['show-house', 'house-a']);
    await again.close();
  });
});

describe('without login', () => {
  it('has no login routes, sets nothing and shows public houses', async () => {
    const { browser, routes } = await setup('off');
    const b = browser();
    expect((await b.get('/api/v1/me')).json()).toEqual({ loginEnabled: false, user: null });
    expect(routes.filter((r) => r.url.includes('/auth/'))).toEqual([]);
    const list = await b.get('/api/v1/sites', { cookie: '__Host-session=x' });
    expect(list.json().map((s: Site) => s.id)).toEqual(['show-house']);
    expect(list.headers).not.toHaveProperty('cache-control');
    expect(list.headers).not.toHaveProperty('set-cookie');
  });
});

describe('configuration', () => {
  it('is all or nothing', () => {
    expect(loginConfig({})).toBeUndefined();
    expect(loginConfig({ PUBLIC_URL })).toBeUndefined();
    for (const name of Object.keys(env())) expect(() => loginConfig({ ...env(), [name]: '' }), name).toThrow(`missing: ${name}`);
  });

  it('refuses plain http, a path in the public address, and a weak session key', () => {
    expect(() => loginConfig(env('http://idp.example.com'))).toThrow('OIDC_ISSUER must use https');
    expect(() => loginConfig({ ...env(), PUBLIC_URL: 'http://batteryflow.example.com' })).toThrow('PUBLIC_URL must use https');
    expect(() => loginConfig({ ...env(), PUBLIC_URL: `${PUBLIC_URL}/app` })).toThrow('without a path');
    expect(() => loginConfig({ ...env(), SESSION_KEY_FILE: file('short', 'short') })).toThrow('at least 32');
  });
});
