import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandResult, ControlState, PendingCommand } from '@batteryflow/contract';
import { connect, Reporter, type CommandRunner } from '@batteryflow/reporter';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Config } from '../src/config.ts';
import { toControls } from '../src/control-state.ts';
import { commandRunner } from '../src/executor.ts';
import { HomeAssistant } from '../src/home-assistant.ts';
import { Site } from '../src/site.ts';

const T = 1_800_000_000_000;
const SECOND = 1000;

const controls = {
  enabled: 'input_boolean.batteryflow_control',
  chargeFull: 'input_boolean.full',
  chargeFullUntil: 'input_datetime.full_until',
  finishBy: 'input_datetime.finish_by',
  nightTarget: 'input_number.target',
  reason: 'input_text.reason',
  timeZone: 'Europe/Sofia',
  nightWindow: { from: '22:00', to: '06:00' },
};
const site = { soc: 'sensor.soc', pvW: 'sensor.pv', loadW: 'sensor.load', batteryW: 'sensor.battery', gridW: 'sensor.grid' };
const configWith = (more: object = {}, url = 'http://ha.test') =>
  Config.parse({ homeAssistantUrl: url, site, controls: { ...controls, ...more } });

/** Every write any case may make, as the fake sees it. */
const ALLOWED = [
  `POST /api/services/input_boolean/turn_on {"entity_id":"${controls.chargeFull}"}`,
  `POST /api/services/input_boolean/turn_off {"entity_id":"${controls.chargeFull}"}`,
  `POST /api/services/input_datetime/set_datetime {"entity_id":"${controls.finishBy}","time":"HH:MM:00"}`,
  `POST /api/services/input_number/set_value {"entity_id":"${controls.nightTarget}","value":N}`,
];
const shape = (write: string) => write.replace(/"time":"\d\d:\d\d:00"/, '"time":"HH:MM:00"').replace(/"value":\d+/, '"value":N');

interface Entity {
  state: string;
  attributes: Record<string, unknown>;
}

/** A Home Assistant that records what it is asked, on a clock the test moves. */
class FakeHa {
  now = T;
  entities: Record<string, Entity> = {};
  seen: string[] = [];
  /** How it takes writes. */
  mode: 'ok' | 'hang' | 'fail' | 'ignore' = 'ok';
  refuseFullAfterMs: number | null = null;
  down = false;
  #later: { at: number; act: () => void }[] = [];
  server: Server;
  url = '';

  constructor() {
    this.reset();
    this.server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => this.#answer(`${req.method} ${req.url}`, body, res));
    });
  }

  reset() {
    const plain = (state: string, attributes = {}) => ({ state, attributes });
    const time = { has_date: false, has_time: true };
    this.entities = {
      [controls.enabled]: plain('on'),
      [controls.chargeFull]: plain('off'),
      [controls.chargeFullUntil]: plain('2027-01-15 11:59:00', { has_date: true, has_time: true, timestamp: T / 1000 + 3600 }),
      [controls.finishBy]: plain('11:59:00', time),
      [controls.nightTarget]: plain('70.0'),
      [controls.reason]: plain('nothing yet'),
      'sensor.soc': plain('50'), 'sensor.pv': plain('0'), 'sensor.load': plain('300'), 'sensor.battery': plain('0'), 'sensor.grid': plain('300'),
    };
  }

  set(entity: string, state: string) {
    this.entities[entity]!.state = state;
  }

  get writes() {
    return this.seen.filter((r) => !r.startsWith('GET '));
  }

  time = {
    now: () => this.now,
    delay: async (ms: number) => {
      this.now += ms;
      for (const due of this.#later.filter((l) => l.at <= this.now)) due.act();
      this.#later = this.#later.filter((l) => l.at > this.now);
    },
  };

  #answer(request: string, body: string, res: ServerResponse) {
    this.seen.push(body ? `${request} ${body}` : request);
    if (this.down) return void res.writeHead(502).end();
    if (request === 'GET /api/states') {
      return void res.end(JSON.stringify(Object.entries(this.entities).map(([entity_id, e]) => ({ entity_id, ...e }))));
    }
    if (this.mode === 'fail') return void res.writeHead(500).end();
    if (this.mode !== 'ignore') this.#apply(request.split('/').at(-1)!, JSON.parse(body));
    if (this.mode !== 'hang') res.end('[]');
  }

  #apply(service: string, data: { entity_id: string; time?: string; value?: number }) {
    if (service === 'set_datetime') this.set(data.entity_id, data.time!);
    else if (service === 'set_value') this.set(data.entity_id, data.value!.toFixed(1));
    else this.set(data.entity_id, service === 'turn_on' ? 'on' : 'off');
    // The house's own rule puts the switch back and then says why.
    if (service === 'turn_on' && this.refuseFullAfterMs !== null) {
      this.#later.push({ at: this.now + this.refuseFullAfterMs, act: () => {
        this.set(data.entity_id, 'off');
        this.set(controls.reason, '2027-01-15 08:00: 100% override refused (smart charge is off)');
      } });
    }
  }
}

/** A platform that hands each command out once, like the real one. */
class FakePlatform {
  waiting: PendingCommand[] = [];
  results: [string, CommandResult][] = [];
  asked = 0;
  down = false;

  async commands() {
    this.asked++;
    return this.waiting.splice(0);
  }

  async result(id: string, result: CommandResult) {
    if (this.down) throw new Error('API down');
    this.results.push([id, result]);
  }
}

const ha = new FakeHa();
let platform: FakePlatform;
let runner: CommandRunner;
let count = 0;
const allWrites: string[] = [];

beforeEach(async () => {
  Object.assign(ha, { now: T, seen: [], mode: 'ok', refuseFullAfterMs: null, down: false });
  ha.reset();
  ha.server.listen(0, '127.0.0.1');
  await once(ha.server, 'listening');
  ha.url = `http://127.0.0.1:${(ha.server.address() as AddressInfo).port}`;
  platform = new FakePlatform();
  start();
});
afterEach(async () => {
  allWrites.push(...ha.writes);
  for (const write of ha.writes) expect(ALLOWED).toContain(shape(write));
  ha.server.closeAllConnections();
  await new Promise((done) => ha.server.close(done));
});

function start(more: object = {}) {
  const config = configWith(more, ha.url);
  // A short write timeout, so that the case of a write that never answers takes no time.
  runner = commandRunner(config, new HomeAssistant(ha.url, 'token'), 'token', platform, ha.time, 200)!;
}

const pending = (command: unknown, expiresAt = ha.now + 120 * SECOND): PendingCommand => ({ id: `id-${++count}`, expiresAt, command });

async function send(command: unknown, expiresAt?: number) {
  platform.waiting.push(pending(command, expiresAt));
  await runner.round();
  return platform.results.at(-1)![1];
}

const full = (value = true) => ({ control: 'charge-full', value });
const target = (value: unknown = 80) => ({ control: 'night-target', value });
const finish = (value = '08:30') => ({ control: 'finish-by', value });

describe('a command the site takes', () => {
  it.each([
    [full(), controls.chargeFull, 'on', false, true],
    [target(75), controls.nightTarget, '75.0', 70, 75],
    [finish('08:30'), controls.finishBy, '08:30:00', '11:59', '08:30'],
  ])('is written once, read back and reported: %j', async (command, entity, state, before, after) => {
    expect(await send(command)).toEqual({ outcome: 'done', before, after });
    expect(ha.entities[entity]!.state).toBe(state);
    expect(ha.writes).toHaveLength(1);
    expect(ha.now - T).toBeGreaterThanOrEqual(5 * SECOND); // it had to last
  });

  it('switches a charge to 100% off again', async () => {
    ha.set(controls.chargeFull, 'on');
    expect(await send(full(false))).toEqual({ outcome: 'done', before: true, after: false });
    expect(ha.writes).toEqual([`POST /api/services/input_boolean/turn_off {"entity_id":"${controls.chargeFull}"}`]);
  });

  it('writes nothing when the house already is that way', async () => {
    expect(await send(target(70))).toEqual({ outcome: 'done', before: 70, after: 70 });
    expect(await send(full(false))).toMatchObject({ outcome: 'done' });
    expect(ha.writes).toEqual([]);
  });
});

describe('a command the site refuses, without writing anything', () => {
  const refusedWith = async (reason: RegExp, command: unknown, expiresAt?: number) => {
    const result = await send(command, expiresAt);
    expect(result.outcome).toBe('refused');
    expect(result.reason).toMatch(reason);
    expect(ha.writes).toEqual([]);
  };

  it.each([
    { control: 'grid-charge', value: true },
    { control: 'night-target', value: 100 },
    { control: 'night-target', value: 45 },
    { control: 'night-target', value: 72 },
    { control: 'night-target', value: '80' },
    { control: 'finish-by', value: '13:00' },
    { control: 'finish-by', value: '06:59' },
    { control: 'charge-full', value: 'on' },
    { ...full(), entity_id: 'switch.mains' },
    { ...target(), entity: 'number.inverter' },
    null,
  ])('unknown, out of range or with something extra: %j', (command) => refusedWith(/not a command/, command));

  it('outside the narrower limits of the site', async () => {
    start({ limits: { nightTarget: { min: 60, max: 80, step: 10 }, finishBy: { min: '08:00', max: '10:00' } } });
    await refusedWith(/60 to 80 % in steps of 10/, target(55));
    await refusedWith(/steps of 10/, target(75));
    await refusedWith(/steps of 10/, target(90));
    await refusedWith(/from 08:00 to 10:00/, finish('07:30'));
    await refusedWith(/from 08:00 to 10:00/, finish('10:05'));
  });

  it('expired', () => refusedWith(/^expired$/, full(), T));
  it('claiming to live longer than a command does', () => refusedWith(/too far ahead/, full(), T + 3_600_000));

  it('expired while waiting for the one before', async () => {
    platform.waiting.push(pending(target(75)), pending(full(), T + 3 * SECOND));
    await runner.round();
    expect(platform.results[1]![1]).toMatchObject({ outcome: 'refused', reason: 'expired' });
    expect(ha.writes).toHaveLength(1);
  });

  it('expired while Home Assistant was slow to answer', async () => {
    const reader = new HomeAssistant(ha.url, 'token');
    const slow = { states: async () => { ha.now += 200 * SECOND; return reader.states(); } };
    runner = commandRunner(configWith({}, ha.url), slow, 'token', platform, ha.time)!;
    await refusedWith(/^expired$/, full());
  });

  it('seen before, even when it was refused then', async () => {
    const command = pending(target(75));
    platform.waiting.push(command);
    await runner.round();
    ha.set(controls.nightTarget, '70.0');
    ha.seen = [];
    platform.waiting.push(command);
    await runner.round();
    expect(platform.results[1]![1]).toMatchObject({ outcome: 'refused', reason: 'already run' });
    expect(ha.writes).toEqual([]);
  });

  it('the 11th within an hour', async () => {
    for (let i = 0; i < 10; i++) expect(await send(target(70))).toMatchObject({ outcome: 'done' });
    await refusedWith(/too many/, target(75));
    ha.now += 3_600_000;
    expect(await send(target(75))).toMatchObject({ outcome: 'done' });
  });

  it.each(['off', 'unavailable', 'unknown'])('the switch of the site is %s', async (state) => {
    ha.set(controls.enabled, state);
    await refusedWith(/switched off/, full());
  });

  it('the switch of the site is missing', async () => {
    delete ha.entities[controls.enabled];
    await refusedWith(/switched off/, full());
  });

  it('the switch of the site was on a moment ago, and is read again', async () => {
    await send(target(75));
    ha.set(controls.enabled, 'off');
    ha.seen = [];
    await refusedWith(/switched off/, target(80));
  });

  it('Home Assistant cannot be read', async () => {
    ha.down = true;
    await refusedWith(/cannot be read/, full());
  });

  it.each(['on', 'unavailable'])('a finish time while charging to 100%% is %s', async (state) => {
    ha.set(controls.chargeFull, state);
    await refusedWith(/100%/, finish());
  });

  it.each([
    [controls.chargeFull, full()],
    [controls.nightTarget, target()],
    [controls.finishBy, finish()],
  ])('%s is unavailable', async (entity, command) => {
    ha.set(entity, 'unavailable');
    await refusedWith(/not available/, command);
  });

  it('the finish time would go into a helper that has a date', async () => {
    ha.entities[controls.finishBy]!.attributes.has_date = true;
    await refusedWith(/not available/, finish());
  });
});

describe('what really happened', () => {
  it.each([0, 3 * SECOND])('refused, when the house switches it back after %i ms', async (after) => {
    ha.refuseFullAfterMs = after;
    expect(await send(full())).toEqual({
      outcome: 'refused', reason: '2027-01-15 08:00: 100% override refused (smart charge is off)', before: false, after: false,
    });
    expect(ha.writes).toHaveLength(1);
  });

  it('done, when the write never answered but had worked', async () => {
    ha.mode = 'hang';
    expect(await send(target(75))).toEqual({ outcome: 'done', before: 70, after: 75 });
    expect(ha.writes).toHaveLength(1);
  });

  it('failed, when the write failed and nothing changed, and it is not tried again', async () => {
    ha.mode = 'fail';
    const result = await send(target(75));
    expect(result).toMatchObject({ outcome: 'failed', before: 70, after: 70 });
    expect(result.reason).toMatch(/returned 500/);
    expect(ha.writes).toHaveLength(1);
  });

  it('refused, when the write was taken and nothing changed', async () => {
    ha.mode = 'ignore';
    expect(await send(target(75))).toEqual({ outcome: 'refused', reason: 'the site did not keep it', before: 70, after: 70 });
  });

  it('failed, when it cannot be read back', async () => {
    const reader = new HomeAssistant(ha.url, 'token');
    let reads = 0;
    const onlyOnce = { states: async () => { if (reads++) throw new Error('gone'); return reader.states(); } };
    runner = commandRunner(configWith({}, ha.url), onlyOnce, 'token', platform, ha.time)!;
    expect(await send(target(75))).toMatchObject({ outcome: 'failed', before: 70, after: null });
    expect(ha.writes).toHaveLength(1);
  });
});

describe('the platform', () => {
  it('gets the result later when it does not take it at once, and the command does not run again', async () => {
    platform.down = true;
    platform.waiting.push(pending(target(75)));
    await runner.round();
    await runner.round();
    platform.down = false;
    await runner.round();
    await runner.round();
    expect(platform.results.map(([, r]) => r.outcome)).toEqual(['done']);
    expect(ha.writes).toHaveLength(1);
  });

  it('is not offered a result for ever', async () => {
    platform.down = true;
    platform.waiting.push(pending(target(75)));
    await runner.round();
    ha.now += 6 * 60 * SECOND;
    await runner.round();
    platform.down = false;
    await runner.round();
    expect(platform.results).toEqual([]);
  });

  it('can send commands while reporting is stuck', async () => {
    let unblock = () => {};
    const stuck = new Promise<void>((ok) => (unblock = ok));
    const reporter = new Reporter({ newest: async () => T - 3_600_000, send: async () => {} }, {
      live: async () => null,
      past: async function* () { await stuck; },
    }, 3_600_000);
    let reported = false;
    const reporting = reporter.report(T).then(() => (reported = true));
    expect(await send(target(75))).toMatchObject({ outcome: 'done' });
    expect(reported).toBe(false);
    unblock();
    await reporting;
  });

  it('is asked and answered over HTTP with the key of the site', async () => {
    const seen: string[] = [];
    const id = '7f0c2c1e-8f0b-4a52-9d3e-1f6d5b0a9c11';
    const api = createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
      if (req.method === 'POST') return void res.writeHead(204).end();
      res.end(JSON.stringify({ commands: [{ id, expiresAt: T, command: full() }] }));
    });
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    const real = connect(`http://127.0.0.1:${(api.address() as AddressInfo).port}`, 'key');
    expect(await real.commands()).toEqual([{ id, expiresAt: T, command: full() }]);
    await real.result(id, { outcome: 'done', before: false, after: true });
    api.close();
    expect(seen).toEqual(['GET /api/v1/ingest/commands Bearer key', `POST /api/v1/ingest/commands/${id}/result Bearer key`]);
  });
});

describe('what the controls stand at', () => {
  const read = async (change: () => void = () => {}) => {
    change();
    const live = new Site(configWith({}, ha.url), new HomeAssistant(ha.url, 'token'), () => ha.now);
    expect(await live.live()).not.toBeNull();
    return live.controls();
  };

  it('is what the helpers say', async () => {
    expect(await read(() => ha.set(controls.chargeFull, 'on'))).toEqual({
      enabled: true, chargeFull: true, chargeFullUntil: T + 3_600_000, finishBy: '11:59', nightTarget: 70,
      timeZone: 'Europe/Sofia', nightWindow: { from: '22:00', to: '06:00' },
    } satisfies ControlState);
  });

  it('has no end of a charge to 100% that is off or past', async () => {
    expect((await read())!.chargeFullUntil).toBeNull();
    ha.set(controls.chargeFull, 'on');
    ha.now = T + 3_600_000;
    expect((await read())!.chargeFullUntil).toBeNull();
  });

  it.each(Object.values(controls).filter((v): v is string => typeof v === 'string' && v.startsWith('input_')))(
    'is left out, and the sample is not, when %s cannot be read', async (entity) => {
      expect(await read(() => ha.set(entity, 'unavailable'))).toBeUndefined();
    });

  it('goes along with the live sample only', async () => {
    const sent: [number, ControlState | undefined][] = [];
    const state = toControls(configWith().controls!, new Map(Object.entries(ha.entities).map(([id, e]) => [id, { entity_id: id, ...e }])), T);
    const sample = { ts: T, soc: 1, pvW: 0, loadW: 0, batteryW: 0, gridW: 0, packs: [] };
    await new Reporter(
      { newest: async () => T - 120_000, send: async (samples, _f, _p, c) => { sent.push([samples.length, c]); } },
      { live: async () => sample, past: () => [[sample]], controls: () => state },
      3_600_000,
    ).report(T);
    expect(sent).toEqual([[1, undefined], [1, state]]);
  });
});

describe('config', () => {
  it.each([
    { chargeFull: 'switch.mains' },
    { nightTarget: 'number.inverter_deye_program_1_soc' },
    { finishBy: 'select.inverter_deye_program_2_charging' },
    { chargeFull: 'input_boolean.full, switch.mains' },
    { chargeFull: controls.enabled },
    { finishBy: controls.chargeFullUntil },
    { limits: { nightTarget: { min: 40, max: 90, step: 5 } } },
    { limits: { nightTarget: { min: 50, max: 100, step: 5 } } },
    { limits: { nightTarget: { min: 50, max: 90, step: 1 } } },
    { limits: { finishBy: { min: '06:00', max: '12:59' } } },
    { limits: { finishBy: { min: '07:00', max: '14:00' } } },
    { limits: { commandsPerHour: 11 } },
    { limits: { commandPerHour: 1 } },
    { timeZone: 'Sofia' },
  ])('does not take %j', (more) => expect(() => configWith(more)).toThrow());

  it('has the widest limits unless narrowed', () => {
    expect(configWith().controls!.limits).toEqual({
      finishBy: { min: '07:00', max: '12:59' }, nightTarget: { min: 50, max: 90, step: 5 }, commandsPerHour: 10,
    });
  });
});

describe('the agent as a whole', () => {
  /** Starts it against the two fakes and returns what it asked of them up to its first report. */
  async function run(config: object) {
    const dir = mkdtempSync(join(tmpdir(), 'edge-'));
    const asked: string[] = [];
    let reported = (_body: string) => {};
    const report = new Promise<string>((ok) => (reported = ok));
    const api = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        asked.push(`${req.method} ${req.url}`);
        res.end(JSON.stringify(req.url === '/api/v1/ingest/commands' ? { commands: [] } : { ts: Date.now() }));
        if (req.url === '/api/v1/ingest') reported(body);
      });
    });
    api.listen(0, '127.0.0.1');
    await once(api, 'listening');
    writeFileSync(join(dir, 'key'), 'key');
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ homeAssistantUrl: ha.url, site, ...config }));
    const agent = spawn(process.execPath, [join(import.meta.dirname, '../src/main.ts')], { env: {
      API_URL: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
      SITE_KEY_FILE: join(dir, 'key'), HA_TOKEN_FILE: join(dir, 'key'), CONFIG_FILE: join(dir, 'config.json'),
    } });
    try {
      const body = JSON.parse(await report);
      return { asked, body };
    } finally {
      agent.kill();
      api.closeAllConnections();
      api.close();
      rmSync(dir, { recursive: true });
    }
  }

  it('neither asks for commands nor writes, nor says anything about controls, without the block', async () => {
    const { asked, body } = await run({});
    expect(asked).not.toContain('GET /api/v1/ingest/commands');
    expect(body).not.toHaveProperty('controls');
    expect(ha.seen.every((r) => r.startsWith('GET '))).toBe(true);
  });

  it('does both with it', async () => {
    const { asked, body } = await run({ controls });
    expect(asked).toContain('GET /api/v1/ingest/commands');
    expect(body.controls).toMatchObject({ enabled: true, nightTarget: 70 });
  });
});

// Kept last: it looks at everything the cases above sent.
describe('all the writes there were', () => {
  it('are the four allowed ones', () => {
    expect([...new Set(allWrites.map(shape))].sort()).toEqual([...ALLOWED].sort());
  });
});
