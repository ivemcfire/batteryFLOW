import type { Command, CommandRecord, CommandResult, PendingCommand } from '@batteryflow/contract';
import pg from 'pg';
import { RECENT, UNANSWERED_AFTER_MS, type AuditRow, type CommandStore, type NewCommand, type Recorded } from './commands.ts';
import { readSecret } from './login-config.ts';

const NAMES = ['DATABASE_HOST', 'DATABASE_NAME', 'DATABASE_USER', 'DATABASE_PASSWORD_FILE'] as const;

/** Nothing set means no remote control. Half a configuration is a mistake, so it stops the start. */
export function databaseConfig(env: Record<string, string | undefined>): pg.PoolConfig | undefined {
  if (NAMES.every((name) => !env[name])) return undefined;
  const missing = NAMES.filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`the database is only partly configured, missing: ${missing.join(', ')}`);
  return {
    host: env.DATABASE_HOST,
    port: Number(env.DATABASE_PORT ?? 5432),
    database: env.DATABASE_NAME,
    user: env.DATABASE_USER,
    password: readSecret('DATABASE_PASSWORD_FILE', env.DATABASE_PASSWORD_FILE!),
  };
}

// Run at every start, so each statement has to be harmless the second time. Times are Unix milliseconds.
const MIGRATIONS = [
  `create table if not exists commands (
    id uuid primary key,
    tenant text not null,
    site text not null,
    control text not null,
    command jsonb not null,
    user_id text not null,
    user_name text not null,
    sent_at bigint not null,
    expires_at bigint not null,
    status text not null check (status in ('pending', 'collected', 'expired', 'unanswered', 'done', 'refused', 'failed')),
    reason text,
    before jsonb,
    after jsonb
  )`,
  // One open command per site and control, whatever the code above it does.
  `create unique index if not exists commands_one_open on commands (tenant, site, control) where status in ('pending', 'collected')`,
  `create index if not exists commands_newest on commands (tenant, site, sent_at desc)`,
  `create table if not exists audit (
    id bigint generated always as identity primary key,
    at bigint not null,
    tenant text not null,
    site text not null,
    user_id text not null,
    user_name text not null,
    event text not null,
    what text not null,
    command_id uuid,
    reason text,
    before jsonb,
    after jsonb
  )`,
  `create index if not exists audit_of_site on audit (tenant, site, at)`,
];

const AUDIT = 'insert into audit (at, tenant, site, user_id, user_name, event, what, command_id, reason, before, after)';
const json = (value: unknown) => (value === undefined ? null : JSON.stringify(value));

export class PostgresCommandStore implements CommandStore {
  #pool: pg.Pool;
  #migrated: Promise<void> | undefined;

  constructor(config: pg.PoolConfig, warn: (message: string) => void = () => {}) {
    // Short limits: a database that hangs must turn into a 503, not into requests that pile up.
    this.#pool = new pg.Pool({ max: 5, connectionTimeoutMillis: 2000, statement_timeout: 4000, query_timeout: 5000, ...config });
    // An idle connection that breaks would otherwise end the process. The pool opens a new one when asked.
    this.#pool.on('error', (err) => warn(`database connection lost: ${err.message}`));
  }

  /** Kept once it worked, and tried again at the next call when it did not. */
  migrate() {
    this.#migrated ??= this.#migrate().catch((err) => {
      this.#migrated = undefined;
      throw err;
    });
    return this.#migrated;
  }

  async #migrate() {
    const client = await this.#pool.connect();
    const ignore = () => {}; // the query that is running reports it
    client.on('error', ignore);
    let failed = true;
    try {
      await client.query('begin');
      await client.query(`select pg_advisory_xact_lock(hashtext('batteryflow migrations'))`); // two starting at once
      for (const sql of MIGRATIONS) await client.query(sql);
      await client.query('commit');
      failed = false;
    } finally {
      client.off('error', ignore);
      client.release(failed); // a connection left inside a transaction is thrown away
    }
  }

  async #query(sql: string, values: unknown[]) {
    await this.migrate();
    try {
      return await this.#pool.query(sql, values);
    } catch (err) {
      // The tables are gone: a new, empty database behind the same address.
      if ((err as { code?: string }).code === '42P01') this.#migrated = undefined;
      throw err;
    }
  }

  async #settle(tenant: string, site: string, now: number) {
    await this.#query(
      `with gone as (
        update commands set status = case status when 'pending' then 'expired' else 'unanswered' end
        where tenant = $1 and site = $2
          and ((status = 'pending' and expires_at <= $3::bigint) or (status = 'collected' and expires_at + $4::bigint <= $3::bigint))
        returning *
      )
      ${AUDIT}
      select case status when 'expired' then expires_at else expires_at + $4::bigint end,
        tenant, site, user_id, user_name, status, command::text, id, null, null::jsonb, null::jsonb from gone`,
      [tenant, site, now, UNANSWERED_AFTER_MS],
    );
  }

  async send({ id, tenant, site, command, by, sentAt, expiresAt }: NewCommand) {
    await this.#settle(tenant, site, sentAt);
    const { rowCount } = await this.#query(
      `with new as (
        insert into commands (id, tenant, site, control, command, user_id, user_name, sent_at, expires_at, status)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending')
        on conflict (tenant, site, control) where status in ('pending', 'collected') do nothing
        returning *
      )
      ${AUDIT}
      select sent_at, tenant, site, user_id, user_name, 'sent', $10::text, id, null, null::jsonb, null::jsonb from new`,
      [id, tenant, site, command.control, json(command), by.id, by.name, sentAt, expiresAt, json(command)],
    );
    return rowCount === 1;
  }

  async collect(tenant: string, site: string, now: number) {
    await this.#settle(tenant, site, now);
    const { rows } = await this.#query(
      // The lock makes a second request at the same moment pass these rows by.
      `with next as (
        select id from commands where tenant = $1 and site = $2 and status = 'pending' and expires_at > $3
        order by sent_at limit 10 for update skip locked
      ), taken as (
        update commands set status = 'collected' from next where commands.id = next.id
        returning commands.id, expires_at, command, sent_at
      )
      select id, expires_at, command from taken order by sent_at`,
      [tenant, site, now],
    );
    return rows.map((r): PendingCommand => ({ id: r.id, expiresAt: Number(r.expires_at), command: r.command }));
  }

  async record(tenant: string, site: string, id: string, result: CommandResult, now: number): Promise<Recorded> {
    await this.#settle(tenant, site, now);
    const values = [id, tenant, site, result.outcome, result.reason ?? null, json(result.before), json(result.after)];
    const { rowCount } = await this.#query(
      `with ended as (
        update commands set status = $4, reason = $5, before = $6, after = $7
        where id = $1 and tenant = $2 and site = $3 and status in ('collected', 'unanswered')
        returning *
      )
      ${AUDIT}
      select $8::bigint, tenant, site, user_id, user_name, status, command::text, id, reason, before, after from ended`,
      [...values, now],
    );
    if (rowCount === 1) return 'recorded';
    const { rows } = await this.#query(
      `select status = $4 and reason is not distinct from $5 and before = $6::jsonb and after = $7::jsonb as same
      from commands where id = $1 and tenant = $2 and site = $3`,
      values,
    );
    if (!rows[0]) return 'unknown';
    return rows[0].same ? 'again' : 'conflict'; // null, so a conflict, for one without a result
  }

  async recent(tenant: string, site: string, now: number) {
    await this.#settle(tenant, site, now);
    const { rows } = await this.#query(
      // `before` as JSON null means "could not be read", as SQL null that there is no result.
      `select id, command, user_name, sent_at, status, reason, before, after, before is not null as ended
      from commands where tenant = $1 and site = $2 order by sent_at desc limit ${RECENT}`,
      [tenant, site],
    );
    return rows.map((r): CommandRecord => ({
      id: r.id, command: r.command as Command, by: r.user_name, sentAt: Number(r.sent_at), status: r.status,
      ...(r.reason !== null && { reason: r.reason }),
      ...(r.ended && { before: r.before, after: r.after }),
    }));
  }

  async reject(r: Omit<AuditRow, 'event'>) {
    await this.#query(`${AUDIT} values ($1, $2, $3, $4, $5, 'rejected', $6, $7, $8, $9, $10)`,
      [r.at, r.tenant, r.site, r.userId, r.userName, r.what, r.commandId ?? null, r.reason ?? null, json(r.before), json(r.after)]);
  }

  async audit(tenant: string, site: string) {
    const { rows } = await this.#query(
      `select *, before is not null as ended from audit where tenant = $1 and site = $2 order by at, id`, [tenant, site]);
    return rows.map((r): AuditRow => ({
      at: Number(r.at), tenant: r.tenant, site: r.site, userId: r.user_id, userName: r.user_name, event: r.event, what: r.what,
      ...(r.command_id !== null && { commandId: r.command_id }),
      ...(r.reason !== null && { reason: r.reason }),
      ...(r.ended && { before: r.before, after: r.after }),
    }));
  }

  async close() {
    await this.#pool.end();
  }
}
