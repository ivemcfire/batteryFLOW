import type { Controls, ControlState, Sample } from '@batteryflow/contract';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { MemoryCommandStore, type CommandStore } from '../src/commands.ts';
import { loginConfig } from '../src/login-config.ts';
import { PostgresCommandStore } from '../src/postgres.ts';
import { hashKey, type Site } from '../src/sites.ts';
import { MemoryStore } from '../src/store.ts';
import { newBrowser } from './browser.ts';
import { CLIENT, startProvider } from './fake-provider.ts';

const PUBLIC_URL = 'https://batteryflow.example.com';
const CALLBACK = `${PUBLIC_URL}/api/v1/auth/callback`;
const MIN = 60_000;
const site = (tenant: string, id: string): Site => ({ tenant, id, name: id, simulated: false, keySha256: hashKey(id) });
const SITES = [site('demo', 'show-house'), site('a', 'house-a'), site('b', 'house-b')];
const OWNER = { sub: 'u-1', name: 'Alice', groups: ['batteryflow:a', 'batteryflow:a:control'] };
const STATE: ControlState = {
  enabled: true, chargeFull: false, chargeFullUntil: null, finishBy: '09:00', nightTarget: 70,
  timeZone: 'Europe/Athens', nightWindow: { from: '23:00', to: '07:00' },
};
const TARGET = { control: 'night-target', value: 75 };
const SAME_PAGE = { 'sec-fetch-site': 'same-origin' };

const dir = mkdtempSync(join(tmpdir(), 'batteryflow-'));
const file = (name: string, content: string) => {
  writeFileSync(join(dir, name), content);
  return join(dir, name);
};
let provider: Awaited<ReturnType<typeof startProvider>>;
const login = () => loginConfig({
  OIDC_ISSUER: provider.issuer, OIDC_CLIENT_ID: CLIENT.id, PUBLIC_URL,
  OIDC_CLIENT_SECRET_FILE: file('secret', CLIENT.secret), SESSION_KEY_FILE: file('session', 'k'.repeat(40)),
})!;

beforeAll(async () => { provider = await startProvider(CALLBACK); });
beforeEach(() => { Object.assign(provider, { person: OWNER, override: {} }); });
afterAll(async () => {
  await provider.close();
  rmSync(dir, { recursive: true });
});

async function setup({ commands = new MemoryCommandStore() as CommandStore | null, publicTenants = ['demo'] } = {}) {
  let ahead = 0;
  const now = () => Date.now() + ahead;
  const config = login();
  const { app } = buildApp({
    sites: SITES, store: new MemoryStore(48 * 60 * MIN), publicTenants, login: config, now, ...(commands && { commands }),
  });
  await app.ready();

  const browser = () => {
    const b = newBrowser(app, provider);
    /** Gives the password again, now. */
    const fresh = () => {
      provider.override = { auth_time: Math.floor(now() / 1000) };
      return b.signIn('?fresh=1');
    };
    const command = (body: unknown = TARGET, to = 'house-a', headers: Record<string, string> = SAME_PAGE) => b.send({
      method: 'POST', url: `/api/v1/sites/${to}/commands`,
      headers: { 'content-type': 'application/json', ...headers }, payload: JSON.stringify(body),
    });
    const controls = async (of = 'house-a'): Promise<Controls> => (await b.get(`/api/v1/sites/${of}/controls`)).json();
    return { ...b, fresh, command, controls };
  };
  const agent = (key = 'house-a') => {
    const headers = { authorization: `Bearer ${key}` };
    return {
      report: (ts: number, controls: ControlState) => {
        const sample: Sample = { ts, soc: 50, pvW: 0, loadW: 0, batteryW: 0, gridW: 0, packs: [] };
        return app.inject({ method: 'POST', url: '/api/v1/ingest', headers, payload: { samples: [sample], controls } });
      },
      collect: () => app.inject({ method: 'GET', url: '/api/v1/ingest/commands', headers }),
      result: (id: string, body: object = { outcome: 'done', before: 70, after: 75 }) =>
        app.inject({ method: 'POST', url: `/api/v1/ingest/commands/${id}/result`, headers, payload: body }),
    };
  };
  /** What was recorded about a house. */
  const audit = async (tenant = 'a', id = 'house-a') => (await commands!.audit(tenant, id)).map((r) => [r.event, r.userName, r.reason]);
  return { app, now, browser, agent, audit, later: (ms: number) => { ahead += ms; } };
}

describe('who may command', () => {
  it('sends for an owner who has just given the password', async () => {
    const { browser, audit, now } = await setup();
    const b = browser();
    await b.fresh();
    const res = await b.command();
    expect(res.statusCode).toBe(202);
    const { allowed, freshUntil, recent } = await b.controls();
    expect(allowed).toBe(true);
    expect(freshUntil).toBeGreaterThan(now() + 14 * MIN);
    expect(recent).toEqual([{ id: res.json().id, command: TARGET, by: 'Alice', sentAt: expect.any(Number), status: 'pending' }]);
    expect(await audit()).toEqual([['sent', 'Alice', undefined]]);
  });

  it('refuses someone not signed in, and records no row', async () => {
    const { browser, audit } = await setup();
    const b = browser();
    expect((await b.command()).statusCode).toBe(404); // a private house
    expect((await b.command(TARGET, 'show-house')).statusCode).toBe(403);
    expect(await audit()).toEqual([]);
    expect(await audit('demo', 'show-house')).toEqual([]);
  });

  it.each([
    ['no control group', ['batteryflow:a']],
    ['the control group of another tenant', ['batteryflow:a', 'batteryflow:b:control']],
    ['names that only look like it', ['batteryflow:a', 'batteryflow:a:control:x', 'xbatteryflow:a:control', 'batteryflow:a:Control']],
  ])('refuses a reader with %s', async (_what, groups) => {
    provider.person = { sub: 'u-3', name: 'Carol', groups };
    const { browser, audit } = await setup();
    const b = browser();
    await b.fresh();
    const res = await b.command();
    expect([res.statusCode, res.json()]).toEqual([403, { error: 'not allowed' }]);
    expect(await b.controls()).toMatchObject({ allowed: false, freshUntil: null, recent: [] });
    expect(await audit()).toEqual([['rejected', 'Carol', 'not allowed']]);
  });

  it('gives nothing to read for the control group alone, and makes no tenant of it', async () => {
    provider.person = { sub: 'u-3', name: 'Carol', groups: ['batteryflow:a:control'] };
    const { browser } = await setup();
    const b = browser();
    await b.fresh();
    expect(await b.sites()).toEqual(['show-house']);
    expect((await b.command()).statusCode).toBe(404);
    expect((await b.get('/api/v1/sites/house-a/controls')).statusCode).toBe(404);
  });

  it('does not count a public tenant as a right to command', async () => {
    const { browser } = await setup({ publicTenants: ['a'] });
    for (const groups of [['batteryflow:b'], ['batteryflow:a:control'], ['batteryflow:a']]) {
      provider.person = { sub: 'u-3', groups };
      const b = browser();
      await b.fresh();
      expect((await b.command()).statusCode, groups[0]).toBe(403);
      expect((await b.controls()).allowed, groups[0]).toBe(false);
    }
    expect((await browser().command()).statusCode).toBe(403);
    provider.person = OWNER;
    const owner = browser();
    await owner.fresh();
    expect((await owner.command()).statusCode).toBe(202);
  });

  it('answers 404 for the house of another tenant', async () => {
    const { browser, audit } = await setup();
    const b = browser();
    await b.fresh();
    const theirs = await b.command(TARGET, 'house-b');
    expect([theirs.statusCode, theirs.body]).toEqual([404, (await b.command(TARGET, 'no-such-house')).body]);
    expect(await audit('b', 'house-b')).toEqual([['rejected', 'Alice', 'not found']]);
    expect(await audit('', 'no-such-house')).toHaveLength(1);
  });

  it('refuses another page, also one next door', async () => {
    const { browser, audit } = await setup();
    const b = browser();
    await b.fresh();
    for (const headers of [{}, { origin: 'https://evil.example.com' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site', origin: PUBLIC_URL }]) {
      const res = await b.command(TARGET, 'house-a', headers as Record<string, string>);
      expect([res.statusCode, res.json()]).toEqual([403, { error: 'cross-site request' }]);
    }
    expect((await b.controls()).recent).toEqual([]);
    expect(await audit()).toHaveLength(4);
    expect((await b.command(TARGET, 'house-a', { origin: PUBLIC_URL })).statusCode).toBe(202);
  });
});

describe('a recent sign-in', () => {
  const tooOld = { error: 'sign in again' };

  it('is asked of the provider, and leads back to the controls', async () => {
    const { browser } = await setup();
    const b = browser();
    await b.signIn();
    expect(provider.asked.has('prompt') || provider.asked.has('max_age')).toBe(false);
    const res = await b.fresh();
    expect([provider.asked.get('prompt'), provider.asked.get('max_age')]).toEqual(['login', '60']);
    expect(res.headers.location).toBe('/#controls');
  });

  it('never leads where the request says', async () => {
    const { browser } = await setup();
    const res = await browser().signIn('?fresh=1&returnTo=https://evil.example.com');
    expect(res.headers.location).toBe('/#controls');
  });

  it('lasts 15 minutes', async () => {
    const { browser, later, audit } = await setup();
    const b = browser();
    await b.fresh();
    later(14 * MIN);
    expect((await b.command()).statusCode).toBe(202);
    later(2 * MIN);
    const res = await b.command();
    expect([res.statusCode, res.json()]).toEqual([401, tooOld]);
    expect((await b.controls()).freshUntil).toBeNull();
    expect((await b.sites())).toContain('house-a'); // reading goes on
    expect(await audit()).toContainEqual(['rejected', 'Alice', 'sign in again']);
  });

  it.each([
    ['no auth_time', () => ({})],
    ['an old one', () => ({ auth_time: Math.floor(Date.now() / 1000) - 16 * 60 })],
    ['one in the future', () => ({ auth_time: Math.floor(Date.now() / 1000) + 3600 })],
  ])('is not proven by %s', async (_what, claims) => {
    const { browser } = await setup();
    const b = browser();
    provider.override = claims();
    await b.signIn('?fresh=1');
    expect((await b.command()).json()).toEqual(tooOld);
    expect(await b.controls()).toMatchObject({ allowed: true, freshUntil: null });
  });

  it('counts from when the password was given, not from this visit', async () => {
    const { browser, now } = await setup();
    const b = browser();
    const at = Math.floor(now() / 1000) - 10 * 60;
    provider.override = { auth_time: at };
    await b.signIn();
    expect((await b.controls()).freshUntil).toBe((at + 15 * 60) * 1000);
  });

  it('is missing from a cookie of before, which still reads', async () => {
    const { app, browser } = await setup();
    const b = browser();
    const old = { id: 'u-1', name: 'Alice', tenants: ['a'], expiresAt: Date.now() + 60 * MIN };
    const session = app.createSecureSession({ user: old as never });
    b.cookies.set('__Host-session', encodeURIComponent(app.encodeSecureSession(session, 'session')));
    expect(await b.me()).toEqual({ name: 'Alice' });
    expect(await b.sites()).toEqual(['show-house', 'house-a']);
    expect(await b.controls()).toMatchObject({ allowed: false, recent: [] });
    expect((await b.command()).statusCode).toBe(403);
  });
});

describe('what is taken', () => {
  it.each([
    ['unknown control', { control: 'mains', value: true }],
    ['a change instead of a state', { control: 'night-target', value: '+5' }],
    ['below the range', { control: 'night-target', value: 45 }],
    ['above it', { control: 'night-target', value: 95 }],
    ['between the steps', { control: 'night-target', value: 72 }],
    ['a time too early', { control: 'finish-by', value: '06:59' }],
    ['a time too late', { control: 'finish-by', value: '13:00' }],
    ['no time', { control: 'finish-by', value: '7:30' }],
    ['a word for yes', { control: 'charge-full', value: 'on' }],
    ['one field too many', { control: 'charge-full', value: true, entity: 'switch.mains' }],
    ['nothing', null],
  ])('refuses %s', async (_what, body) => {
    const { browser, agent, audit } = await setup();
    const b = browser();
    await b.fresh();
    expect((await b.command(body)).statusCode).toBe(400);
    expect((await agent().collect()).json()).toEqual({ commands: [] });
    expect((await audit()).map((r) => r[0])).toEqual(['rejected']);
  });

  it('records a body that cannot be read at all', async () => {
    const { browser, audit } = await setup();
    const b = browser();
    await b.fresh();
    const send = (type: string, payload: string) => b.send({
      method: 'POST', url: '/api/v1/sites/house-a/commands', headers: { ...SAME_PAGE, 'content-type': type }, payload,
    });
    expect((await send('application/json', '{')).statusCode).toBe(400);
    expect((await send('application/json', JSON.stringify('x'.repeat(2000)))).statusCode).toBe(413);
    expect((await send('application/xml', '<on/>')).statusCode).toBe(415);
    expect((await audit()).map((r) => r[0])).toEqual(['rejected', 'rejected', 'rejected']);
  });

  it('keeps one open command per control', async () => {
    const { browser, agent, audit } = await setup();
    const b = browser();
    await b.fresh();
    const { id } = (await b.command()).json();
    expect((await b.command({ control: 'night-target', value: 80 })).statusCode).toBe(409);
    expect((await b.command({ control: 'charge-full', value: true })).statusCode).toBe(202);
    await agent().collect();
    expect((await b.command()).statusCode).toBe(409); // collected is open too
    await agent().result(id);
    expect((await b.command()).statusCode).toBe(202);
    expect((await audit()).map((r) => r[0])).toEqual(['sent', 'rejected', 'sent', 'rejected', 'done', 'sent']);
  });

  it('allows 20 tries a minute', async () => {
    const { browser, audit } = await setup();
    const b = browser();
    await b.fresh();
    const codes = [];
    for (let i = 0; i < 25; i++) codes.push((await b.command(TARGET, 'house-a', { ...SAME_PAGE, 'x-forwarded-for': '192.0.2.1' })).statusCode);
    expect(codes.indexOf(429)).toBe(20);
    expect(await audit()).toHaveLength(20);
    // Claiming another address does not help a signed-in user.
    expect((await b.command(TARGET, 'house-a', { ...SAME_PAGE, 'x-forwarded-for': '192.0.2.2' })).statusCode).toBe(429);
    expect((await b.get('/api/v1/sites')).statusCode).toBe(200);
  });
});

describe('the agent of a site', () => {
  async function sent() {
    const s = await setup();
    const b = s.browser();
    await b.fresh();
    const { id } = (await b.command()).json();
    const status = async () => (await b.controls()).recent[0]!;
    return { ...s, b, id: id as string, status };
  }

  it('needs its key', async () => {
    const { agent, id } = await sent();
    expect((await agent('wrong').collect()).statusCode).toBe(401);
    expect((await agent('wrong').result(id)).statusCode).toBe(401);
  });

  it('gets a command once, and only its own', async () => {
    const { agent, id, status, now } = await sent();
    expect((await agent('house-b').collect()).json()).toEqual({ commands: [] });
    const [first, again] = await Promise.all([agent().collect(), agent().collect()]);
    const all = [...first.json().commands, ...again.json().commands];
    expect(all).toEqual([{ id, command: TARGET, expiresAt: expect.any(Number) }]);
    expect(all[0].expiresAt).toBeGreaterThan(now() + MIN);
    expect((await status()).status).toBe('collected');
  });

  it('loses nothing to a HEAD request', async () => {
    const { app, agent } = await sent();
    await app.inject({ method: 'HEAD', url: '/api/v1/ingest/commands', headers: { authorization: 'Bearer house-a' } });
    expect((await agent().collect()).json().commands).toHaveLength(1);
  });

  it('is never handed an expired one', async () => {
    const { agent, later, id, status, audit } = await sent();
    later(2 * MIN);
    expect((await agent().collect()).json()).toEqual({ commands: [] });
    expect((await status()).status).toBe('expired');
    expect((await agent().result(id)).statusCode).toBe(409);
    expect((await audit()).map((r) => r[0])).toEqual(['sent', 'expired']);
  });

  it('reports how it ended, and may say so twice', async () => {
    const { agent, id, status, audit } = await sent();
    expect((await agent().result(id)).statusCode).toBe(409); // never collected
    await agent().collect();
    const refused = { outcome: 'refused', reason: 'the house switch is off', before: 70, after: null };
    expect((await agent().result(id, refused)).statusCode).toBe(204);
    expect((await agent().result(id, refused)).statusCode).toBe(204);
    expect((await agent().result(id)).statusCode).toBe(409);
    expect(await status()).toMatchObject({ status: 'refused', reason: 'the house switch is off', before: 70, after: null });
    expect((await audit()).map((r) => r[0])).toEqual(['sent', 'refused']);
  });

  it('cannot report on a command of another site, or one there is none of', async () => {
    const { agent, id, status } = await sent();
    await agent().collect();
    expect((await agent('house-b').result(id)).statusCode).toBe(404);
    expect((await agent().result('00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
    expect((await agent().result('not-an-id')).statusCode).toBe(404);
    expect((await agent().result(id, { outcome: 'expired', before: 1, after: 2 })).statusCode).toBe(400);
    expect((await status()).status).toBe('collected');
  });

  it('is believed also when late', async () => {
    const { agent, id, later, status, audit } = await sent();
    await agent().collect();
    later(4 * MIN - 1000);
    expect((await status()).status).toBe('collected');
    later(2000);
    expect((await status()).status).toBe('unanswered');
    expect((await agent().result(id)).statusCode).toBe(204);
    expect((await status()).status).toBe('done');
    expect((await audit()).map((r) => r[0])).toEqual(['sent', 'unanswered', 'done']);
  });

  it('reports the controls with its samples, the newest ones counting', async () => {
    const { agent, b, now } = await sent();
    expect(await b.controls()).toMatchObject({ ts: null, state: null });
    const ts = now();
    await agent().report(ts, STATE);
    await agent().report(ts - MIN, { ...STATE, nightTarget: 60 });
    expect(await b.controls()).toMatchObject({ ts, state: STATE });
  });

  it('has its routes outside the rate limit', async () => {
    const { agent } = await sent();
    const codes = new Set<number>();
    for (let i = 0; i < 320; i++) codes.add((await agent().collect()).statusCode);
    expect([...codes]).toEqual([200]);
  });
});

describe('without a database', () => {
  const unreachable = () => new PostgresCommandStore({ host: '127.0.0.1', port: 1, user: 'x', password: 'x', database: 'x' });

  it.each([['none configured', () => null], ['one that is down', unreachable]])('serves everything else: %s', async (_what, open) => {
    const commands = open();
    const { browser, agent, now } = await setup({ commands });
    const b = browser();
    await b.fresh();
    expect((await agent().report(now(), STATE)).statusCode).toBe(200);
    expect((await b.get('/api/v1/sites/house-a/latest')).statusCode).toBe(200);
    expect(await b.controls()).toEqual({ ts: expect.any(Number), state: STATE, allowed: true, freshUntil: expect.any(Number), recent: [] });
    expect((await b.command()).statusCode).toBe(503);
    expect((await agent().collect()).statusCode).toBe(503);
    expect((await agent().result('00000000-0000-4000-8000-000000000000')).statusCode).toBe(503);
    // Refusals do not depend on it.
    expect((await b.command(TARGET, 'house-b')).statusCode).toBe(404);
    expect((await b.command(TARGET, 'house-a', {})).statusCode).toBe(403);
    await commands?.close();
  });

  it('does not let a failing record change the answer', async () => {
    const commands = new MemoryCommandStore();
    vi.spyOn(commands, 'reject').mockRejectedValue(new Error('gone'));
    const { browser } = await setup({ commands });
    const b = browser();
    await b.signIn();
    expect((await b.command()).statusCode).toBe(401);
  });
});
