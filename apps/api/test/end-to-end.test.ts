import type { Command } from '@batteryflow/contract';
import { connect, Reporter } from '@batteryflow/reporter';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { Config } from '../../edge/src/config.ts';
import { commandRunner } from '../../edge/src/executor.ts';
import { HomeAssistant } from '../../edge/src/home-assistant.ts';
import { Site } from '../../edge/src/site.ts';
import { buildApp } from '../src/app.ts';
import { MemoryCommandStore } from '../src/commands.ts';
import { loginConfig } from '../src/login-config.ts';
import { PostgresCommandStore } from '../src/postgres.ts';
import { hashKey } from '../src/sites.ts';
import { MemoryStore } from '../src/store.ts';
import { newBrowser } from './browser.ts';
import { CLIENT, startProvider } from './fake-provider.ts';

// The real API and the real agent, talking to each other over HTTP. Only the house and the provider are made up.
const PUBLIC_URL = 'https://batteryflow.example.com';
const DATABASE = process.env.TEST_DATABASE_URL;
const id = `house-${process.pid}`; // the database may hold rows of an earlier run
const dir = mkdtempSync(join(tmpdir(), 'batteryflow-'));
const file = (name: string, content: string) => {
  writeFileSync(join(dir, name), content);
  return join(dir, name);
};

const house: Record<string, { state: string; attributes: object }> = {
  'input_boolean.remote': { state: 'off', attributes: {} },
  'input_boolean.full': { state: 'off', attributes: {} },
  'input_datetime.until': { state: '2026-01-01 00:00:00', attributes: { has_date: true, has_time: true, timestamp: 1767218400 } },
  'input_datetime.finish': { state: '12:59:00', attributes: { has_date: false, has_time: true } },
  'input_number.target': { state: '70.0', attributes: {} },
  'input_text.reason': { state: 'nothing', attributes: {} },
  ...Object.fromEntries(['soc', 'pv', 'load', 'battery', 'grid'].map((s) => [`sensor.${s}`, { state: '50', attributes: {} }])),
};
let smartCharge = true;
const writes: string[] = [];
const homeAssistant = createServer(async (req, res) => {
  if (req.method === 'GET') return void res.end(JSON.stringify(Object.entries(house).map(([entity_id, e]) => ({ entity_id, ...e }))));
  let body = '';
  for await (const chunk of req) body += chunk;
  writes.push(`${req.url} ${body}`);
  const { entity_id, time, value } = JSON.parse(body);
  house[entity_id]!.state = time ?? value?.toFixed(1) ?? (req.url!.endsWith('turn_on') ? 'on' : 'off');
  // Its own rule: no charge to 100% without smart charge.
  if (req.url!.endsWith('turn_on') && !smartCharge) {
    house[entity_id]!.state = 'off';
    house['input_text.reason']!.state = 'smart charge is off';
  }
  res.end('[]');
});

const commands = DATABASE ? new PostgresCommandStore({ connectionString: DATABASE }) : new MemoryCommandStore();
let provider: Awaited<ReturnType<typeof startProvider>>;
let app: ReturnType<typeof buildApp>['app'];
let browser: ReturnType<typeof newBrowser>;
let round: () => Promise<void>;
let report: () => Promise<unknown>;

beforeAll(async () => {
  provider = await startProvider(`${PUBLIC_URL}/api/v1/auth/callback`);
  provider.person = { sub: 'u-1', name: 'Alice', groups: ['batteryflow:a', 'batteryflow:a:control'] };
  app = buildApp({
    sites: [{ tenant: 'a', id, name: 'House', simulated: false, keySha256: hashKey('site-key') }],
    store: new MemoryStore(48 * 3_600_000), commands, publicTenants: [],
    login: loginConfig({
      OIDC_ISSUER: provider.issuer, OIDC_CLIENT_ID: CLIENT.id, PUBLIC_URL,
      OIDC_CLIENT_SECRET_FILE: file('secret', CLIENT.secret), SESSION_KEY_FILE: file('session', 'k'.repeat(40)),
    })!,
  }).app;
  const apiUrl = await app.listen({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((done) => homeAssistant.listen(0, '127.0.0.1', done));

  const config = Config.parse({
    homeAssistantUrl: `http://127.0.0.1:${(homeAssistant.address() as AddressInfo).port}`,
    site: { soc: 'sensor.soc', pvW: 'sensor.pv', loadW: 'sensor.load', batteryW: 'sensor.battery', gridW: 'sensor.grid' },
    controls: {
      enabled: 'input_boolean.remote', chargeFull: 'input_boolean.full', chargeFullUntil: 'input_datetime.until',
      finishBy: 'input_datetime.finish', nightTarget: 'input_number.target', reason: 'input_text.reason',
      timeZone: 'Europe/Sofia', nightWindow: { from: '22:00', to: '06:00' },
    },
  });
  const ha = new HomeAssistant(config.homeAssistantUrl, 'token');
  const platform = connect(apiUrl, 'site-key');
  let waited = 0; // settling takes no real time
  const time = { now: () => Date.now() + waited, delay: async (ms: number) => { waited += ms; } };
  round = () => {
    waited = 0;
    return commandRunner(config, ha, 'token', platform, time)!.round();
  };
  report = () => new Reporter(platform, new Site(config, ha, Date.now), 0).report(Date.now());

  browser = newBrowser(app, provider);
  provider.override = { auth_time: Math.floor(Date.now() / 1000) };
  await browser.signIn('?fresh=1');
});
afterAll(async () => {
  await app.close();
  await provider.close();
  homeAssistant.close();
  if (commands instanceof PostgresCommandStore) await commands.close();
  rmSync(dir, { recursive: true });
});

const controls = async () => (await browser.get(`/api/v1/sites/${id}/controls`)).json();
const press = async (command: Command) => {
  const res = await browser.send({
    method: 'POST', url: `/api/v1/sites/${id}/commands`, headers: { 'sec-fetch-site': 'same-origin' }, payload: command,
  });
  expect(res.statusCode).toBe(202);
  await round();
  return (await controls()).recent[0];
};

it('carries a command from the browser to the house, and the answer back', async () => {
  await report();
  expect(await controls()).toMatchObject({ allowed: true, state: { enabled: false, nightTarget: 70, finishBy: '12:59' } });
  expect(await press({ control: 'night-target', value: 75 }))
    .toMatchObject({ status: 'refused', reason: 'remote control is switched off at the site' });
  expect(writes).toEqual([]);

  house['input_boolean.remote']!.state = 'on';
  expect(await press({ control: 'night-target', value: 75 })).toMatchObject({ status: 'done', before: 70, after: 75, by: 'Alice' });
  expect(await press({ control: 'finish-by', value: '11:30' })).toMatchObject({ status: 'done', before: '12:59', after: '11:30' });

  smartCharge = false;
  expect(await press({ control: 'charge-full', value: true })).toMatchObject({ status: 'refused', reason: 'smart charge is off', after: false });
  smartCharge = true;
  expect(await press({ control: 'charge-full', value: true })).toMatchObject({ status: 'done', before: false, after: true });
  expect(await press({ control: 'finish-by', value: '10:00' })).toMatchObject({ status: 'refused', before: '11:30' });
  expect(await press({ control: 'charge-full', value: false })).toMatchObject({ status: 'done', after: false });

  expect(writes).toHaveLength(5);
  await round(); // nothing is handed out twice
  expect(writes).toHaveLength(5);
  await report();
  expect(await controls()).toMatchObject({ state: { enabled: true, chargeFull: false, nightTarget: 75, finishBy: '11:30' } });
});
