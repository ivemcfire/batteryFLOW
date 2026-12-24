import type { Command, CommandRecord, CommandResult, PendingCommand } from '@batteryflow/contract';

/** A command that was collected is given up on this long after it expired. A result that still comes is taken. */
export const UNANSWERED_AFTER_MS = 2 * 60_000;
export const RECENT = 20;

export interface Sender {
  id: string;
  name: string;
}

export interface NewCommand {
  id: string;
  tenant: string;
  site: string;
  command: Command;
  by: Sender;
  sentAt: number;
  expiresAt: number;
}

export interface AuditRow {
  at: number;
  tenant: string; // empty for an attempt on a site there is none of
  site: string;
  userId: string;
  userName: string;
  /** `sent` and `rejected` are what the API did with an attempt, the others how a command ended. */
  event: 'sent' | 'rejected' | CommandResult['outcome'] | 'expired' | 'unanswered';
  what: string; // the command as JSON, or as much of a refused body as is worth keeping
  commandId?: string;
  reason?: string;
  before?: CommandResult['before'];
  after?: CommandResult['after'];
}

/** `again`: this very result was there already. `conflict`: never collected, or it ended differently. */
export type Recorded = 'recorded' | 'again' | 'conflict' | 'unknown';

/**
 * Commands and the record of who did what. Every change of a command writes its audit row in the same step.
 * Time comes from the caller. Commands that ran out are marked by whoever looks at the site next, with the
 * time at which they ran out.
 */
export interface CommandStore {
  /** False when one for the same control of this site is still open. */
  send(command: NewCommand): Promise<boolean>;
  /** Hands out what is pending and not expired, each only once. */
  collect(tenant: string, site: string, now: number): Promise<PendingCommand[]>;
  record(tenant: string, site: string, id: string, result: CommandResult, now: number): Promise<Recorded>;
  /** Newest first. */
  recent(tenant: string, site: string, now: number): Promise<CommandRecord[]>;
  /** An attempt that the API refused. */
  reject(row: Omit<AuditRow, 'event'>): Promise<void>;
  /** Oldest first. */
  audit(tenant: string, site: string): Promise<AuditRow[]>;
  close(): Promise<void>;
}

type Held = NewCommand & { status: CommandRecord['status']; result?: CommandResult };

/** For tests. The database store has to behave the same. */
export class MemoryCommandStore implements CommandStore {
  #commands: Held[] = [];
  #audit: AuditRow[] = [];

  #of(tenant: string, site: string) {
    return this.#commands.filter((c) => c.tenant === tenant && c.site === site);
  }

  #log(c: Held, at: number, event: AuditRow['event'], result?: CommandResult) {
    const { id: commandId, tenant, site, by, command } = c;
    this.#audit.push({
      at, tenant, site, userId: by.id, userName: by.name, event, what: JSON.stringify(command), commandId,
      ...(result?.reason !== undefined && { reason: result.reason }),
      ...(result && { before: result.before, after: result.after }),
    });
  }

  #settle(tenant: string, site: string, now: number) {
    for (const c of this.#of(tenant, site)) {
      if (c.status === 'pending' && c.expiresAt <= now) {
        c.status = 'expired';
        this.#log(c, c.expiresAt, 'expired');
      } else if (c.status === 'collected' && c.expiresAt + UNANSWERED_AFTER_MS <= now) {
        c.status = 'unanswered';
        this.#log(c, c.expiresAt + UNANSWERED_AFTER_MS, 'unanswered');
      }
    }
  }

  async send(command: NewCommand) {
    this.#settle(command.tenant, command.site, command.sentAt);
    const open = this.#of(command.tenant, command.site).some((c) =>
      c.command.control === command.command.control && (c.status === 'pending' || c.status === 'collected'));
    if (open) return false;
    const held: Held = { ...command, status: 'pending' };
    this.#commands.push(held);
    this.#log(held, command.sentAt, 'sent');
    return true;
  }

  async collect(tenant: string, site: string, now: number) {
    this.#settle(tenant, site, now);
    return this.#of(tenant, site).filter((c) => c.status === 'pending').map((c): PendingCommand => {
      c.status = 'collected';
      return { id: c.id, expiresAt: c.expiresAt, command: c.command };
    });
  }

  async record(tenant: string, site: string, id: string, result: CommandResult, now: number): Promise<Recorded> {
    this.#settle(tenant, site, now);
    const c = this.#of(tenant, site).find((c) => c.id === id);
    if (!c) return 'unknown';
    if (c.result) {
      const same = (['outcome', 'reason', 'before', 'after'] as const).every((k) => c.result![k] === result[k]);
      return same ? 'again' : 'conflict';
    }
    if (c.status !== 'collected' && c.status !== 'unanswered') return 'conflict';
    c.status = result.outcome;
    c.result = result;
    this.#log(c, now, result.outcome, result);
    return 'recorded';
  }

  async recent(tenant: string, site: string, now: number) {
    this.#settle(tenant, site, now);
    return this.#of(tenant, site).sort((a, b) => b.sentAt - a.sentAt).slice(0, RECENT).map((c): CommandRecord => ({
      id: c.id, command: c.command, by: c.by.name, sentAt: c.sentAt, status: c.status,
      ...(c.result?.reason !== undefined && { reason: c.result.reason }),
      ...(c.result && { before: c.result.before, after: c.result.after }),
    }));
  }

  async reject(row: Omit<AuditRow, 'event'>) {
    this.#audit.push({ ...row, event: 'rejected' });
  }

  async audit(tenant: string, site: string) {
    return this.#audit.filter((r) => r.tenant === tenant && r.site === site).sort((a, b) => a.at - b.at);
  }

  async close() {}
}
