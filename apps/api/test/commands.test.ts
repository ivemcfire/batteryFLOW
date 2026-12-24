import type { Command, CommandResult } from '@batteryflow/contract';
import { randomBytes, randomUUID } from 'node:crypto';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { MemoryCommandStore, type CommandStore, type NewCommand } from '../src/commands.ts';
import { databaseConfig, PostgresCommandStore } from '../src/postgres.ts';

// The same expectations for both stores. The database runs only when TEST_DATABASE_URL points at one, as it does in CI.
const { TEST_DATABASE_URL } = process.env;
const NOW = 1_800_000_000_000;
const MIN = 60_000;
const TARGET: Command = { control: 'night-target', value: 75 };
const DONE: CommandResult = { outcome: 'done', before: 70, after: 75 };

const opened: CommandStore[] = [];
const postgres = (url = TEST_DATABASE_URL!) => {
  const store = new PostgresCommandStore({ connectionString: url });
  opened.push(store);
  return store;
};
// Each test brings its own connections, and a small database has only so many.
afterEach(async () => { for (const store of opened.splice(0)) await store.close(); });

const newSite = () => `t${randomBytes(6).toString('hex')}`;
const command = (site: string, more: Partial<NewCommand> = {}): NewCommand => ({
  id: randomUUID(), tenant: 'a', site, command: TARGET, by: { id: 'u-1', name: 'Alice' }, sentAt: NOW, expiresAt: NOW + 2 * MIN, ...more,
});

const stores: [string, () => CommandStore][] = [['memory', () => new MemoryCommandStore()]];
if (TEST_DATABASE_URL) stores.push(['database', () => postgres()]);

describe.each(stores)('%s command store', (_name, open) => {
  it('hands out what is pending, once', async () => {
    const [store, site] = [open(), newSite()];
    const [first, second] = [command(site), command(site, { command: { control: 'charge-full', value: true }, sentAt: NOW + 1 })];
    expect(await store.send(second)).toBe(true);
    expect(await store.send(first)).toBe(true);
    expect(await store.collect('b', site, NOW)).toEqual([]);
    expect(await store.collect('a', newSite(), NOW)).toEqual([]);
    const got = await Promise.all([store.collect('a', site, NOW + 2), store.collect('a', site, NOW + 2)]);
    expect(got.flat().map((c) => c.id).toSorted()).toEqual([first.id, second.id].toSorted());
    expect(got.flat().find((c) => c.id === first.id)).toEqual({ id: first.id, expiresAt: first.expiresAt, command: TARGET });
    expect(await store.collect('a', site, NOW + 3)).toEqual([]);
  });

  it('takes one open command per site and control, also when two arrive at once', async () => {
    const [store, site, other] = [open(), newSite(), newSite()];
    const both = await Promise.all([store.send(command(site)), store.send(command(site))]);
    expect(both.toSorted()).toEqual([false, true]);
    expect(await store.send(command(other))).toBe(true);
    await store.collect('a', site, NOW);
    expect(await store.send(command(site))).toBe(false);
    // Given up on 2 minutes after it expired.
    expect(await store.send(command(site, { sentAt: NOW + 4 * MIN - 1, expiresAt: NOW + 6 * MIN }))).toBe(false);
    expect(await store.send(command(site, { sentAt: NOW + 4 * MIN, expiresAt: NOW + 6 * MIN }))).toBe(true);
  });

  it('never hands out an expired one, and records that once, with when it happened', async () => {
    const [store, site] = [open(), newSite()];
    const c = command(site);
    await store.send(c);
    expect(await store.collect('a', site, c.expiresAt)).toEqual([]);
    await store.recent('a', site, NOW + 60 * MIN);
    expect(await store.record('a', site, c.id, DONE, NOW + 60 * MIN)).toBe('conflict');
    expect((await store.audit('a', site)).map((r) => [r.event, r.at, r.commandId])).toEqual([['sent', NOW, c.id], ['expired', c.expiresAt, c.id]]);
  });

  it('records a result only for a collected command of that site', async () => {
    const [store, site] = [open(), newSite()];
    const c = command(site);
    await store.send(c);
    expect(await store.record('a', site, c.id, DONE, NOW)).toBe('conflict');
    await store.collect('a', site, NOW);
    expect(await store.record('a', newSite(), c.id, DONE, NOW)).toBe('unknown');
    expect(await store.record('b', site, c.id, DONE, NOW)).toBe('unknown');
    expect(await store.record('a', site, randomUUID(), DONE, NOW)).toBe('unknown');
    expect(await store.record('a', site, c.id, DONE, NOW + 1)).toBe('recorded');
    expect(await store.record('a', site, c.id, DONE, NOW + 2)).toBe('again');
    for (const other of [{ after: 80 }, { before: null }, { outcome: 'failed' as const }, { reason: 'late' }]) {
      expect(await store.record('a', site, c.id, { ...DONE, ...other }, NOW + 3), JSON.stringify(other)).toBe('conflict');
    }
    expect((await store.audit('a', site)).map((r) => r.event)).toEqual(['sent', 'done']);
  });

  it.each([
    ['numbers', DONE],
    ['booleans', { outcome: 'done', before: false, after: true }],
    ['text and a reason', { outcome: 'failed', reason: "it's gone", before: '09:00', after: 'null' }],
    ['nothing read', { outcome: 'refused', before: null, after: null }],
  ] as [string, CommandResult][])('keeps a result with %s as it came', async (_what, result) => {
    const [store, site] = [open(), newSite()];
    const c = command(site);
    await store.send(c);
    await store.collect('a', site, NOW);
    expect(await store.record('a', site, c.id, result, NOW)).toBe('recorded');
    expect(await store.record('a', site, c.id, result, NOW)).toBe('again');
    const { outcome, ...rest } = result;
    expect(await store.recent('a', site, NOW)).toEqual([{ id: c.id, command: TARGET, by: 'Alice', sentAt: NOW, status: outcome, ...rest }]);
    expect((await store.audit('a', site)).at(-1)).toEqual(
      { at: NOW, tenant: 'a', site, userId: 'u-1', userName: 'Alice', event: outcome, what: expect.any(String), commandId: c.id, ...rest });
  });

  it('takes a late result, after saying it had no answer', async () => {
    const [store, site] = [open(), newSite()];
    const c = command(site);
    await store.send(c);
    await store.collect('a', site, NOW);
    expect((await store.recent('a', site, c.expiresAt + 2 * MIN - 1))[0]!.status).toBe('collected');
    expect((await store.recent('a', site, c.expiresAt + 2 * MIN))[0]!.status).toBe('unanswered');
    expect(await store.record('a', site, c.id, DONE, NOW + 60 * MIN)).toBe('recorded');
    expect((await store.audit('a', site)).map((r) => r.event)).toEqual(['sent', 'unanswered', 'done']);
  });

  it('lists the newest 20, newest first', async () => {
    const [store, site] = [open(), newSite()];
    for (let i = 0; i < 22; i++) {
      expect(await store.send(command(site, { sentAt: NOW + i * 3 * MIN, expiresAt: NOW + i * 3 * MIN + 2 * MIN }))).toBe(true);
    }
    const recent = await store.recent('a', site, NOW + 21 * 3 * MIN);
    expect(recent.map((r) => r.sentAt)).toEqual(Array.from({ length: 20 }, (_, i) => NOW + (21 - i) * 3 * MIN));
    expect(recent.map((r) => r.status)).toEqual(['pending', ...Array(19).fill('expired')]);
  });

  it('keeps refused attempts', async () => {
    const [store, site] = [open(), newSite()];
    const row = { at: NOW, tenant: 'a', site, userId: 'u-1', userName: 'Alice', what: '{"x":"\'; drop table audit;--"}', reason: 'not allowed' };
    await store.reject(row);
    expect(await store.audit('a', site)).toEqual([{ ...row, event: 'rejected' }]);
    expect(await store.recent('a', site, NOW)).toEqual([]);
  });
});

describe.skipIf(!TEST_DATABASE_URL)('the database', () => {
  it('migrates again and again, also from two at once', async () => {
    await Promise.all([postgres().migrate(), postgres().migrate(), postgres().migrate()]);
    await postgres().migrate();
  });

  it('hands a command out once between two connections', async () => {
    const [one, two, site] = [postgres(), postgres(), newSite()];
    for (let i = 0; i < 10; i++) {
      const at = NOW + i * 4 * MIN; // the one before is given up on by then
      expect(await one.send(command(site, { sentAt: at, expiresAt: at + 2 * MIN }))).toBe(true);
      const got = await Promise.all([one.collect('a', site, at), two.collect('a', site, at)]);
      expect(got.flat()).toHaveLength(1);
    }
  });

  it('itself refuses a second open command', async () => {
    const [store, site] = [postgres(), newSite()];
    await store.send(command(site));
    const client = new pg.Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    await expect(client.query(
      `insert into commands (id, tenant, site, control, command, user_id, user_name, sent_at, expires_at, status)
      values ($1, 'a', $2, 'night-target', '{}', 'x', 'x', 1, 2, 'collected')`, [randomUUID(), site],
    )).rejects.toThrow('commands_one_open');
    await client.end();
  });

  it('is found again after it was away', async () => {
    // Stands between the store and the database, so that the connection can be cut.
    const real = new URL(TEST_DATABASE_URL!);
    const sockets: Socket[] = [];
    let up = false;
    const proxy = createServer((from) => {
      if (!up) return void from.destroy();
      const to = connect(Number(real.port || 5432), real.hostname);
      sockets.push(from, to);
      from.on('error', () => {}).pipe(to).on('error', () => {}).pipe(from);
    });
    await new Promise<void>((done) => proxy.listen(0, '127.0.0.1', done));
    const through = new URL(TEST_DATABASE_URL!);
    through.host = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const [store, site] = [postgres(through.href), newSite()];

    await expect(store.send(command(site))).rejects.toThrow(); // away at the start
    up = true;
    expect(await store.send(command(site))).toBe(true);
    up = false;
    for (const socket of sockets.splice(0)) socket.destroy();
    await expect(store.recent('a', site, NOW)).rejects.toThrow();
    up = true;
    expect(await store.recent('a', site, NOW)).toHaveLength(1);
    proxy.close();
    for (const socket of sockets) socket.destroy();
  });
});

describe('database configuration', () => {
  it('is all or nothing, with the password from a file', () => {
    expect(databaseConfig({})).toBeUndefined();
    const env = { DATABASE_HOST: 'postgres', DATABASE_NAME: 'n', DATABASE_USER: 'u', DATABASE_PASSWORD_FILE: '/nowhere' };
    for (const name of Object.keys(env)) expect(() => databaseConfig({ ...env, [name]: '' }), name).toThrow(`missing: ${name}`);
    expect(() => databaseConfig(env)).toThrow('ENOENT');
    expect(databaseConfig({ ...env, DATABASE_PASSWORD_FILE: import.meta.filename })).toMatchObject({ host: 'postgres', port: 5432 });
  });
});
