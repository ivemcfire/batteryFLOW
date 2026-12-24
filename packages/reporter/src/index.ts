import {
  MAX_BATCH, PendingCommands, type CommandResult, type ControlState, type ForecastDay, type Newest, type Oldest,
  type PackDetails, type PendingCommand, type Sample,
} from '@batteryflow/contract';

const MINUTE = 60_000;

/** What a site needs from the platform. */
export interface Platform {
  newest(): Promise<number | null>;
  oldest(): Promise<number | null>;
  send(samples: Sample[], forecast?: ForecastDay[], packs?: PackDetails[], controls?: ControlState): Promise<void>;
  /** The commands waiting for this site. Each is handed out once. */
  commands(): Promise<PendingCommand[]>;
  result(id: string, result: CommandResult): Promise<void>;
}

export interface Source {
  /** The state now, or null when the site cannot tell. */
  live(): Promise<Sample | null>;
  /** Recorded samples after `from` and before `to`, oldest first. */
  past(from: number, to: number): AsyncIterable<Sample[]> | Iterable<Sample[]>;
  forecast?(): ForecastDay[] | undefined;
  /** Details of the packs, as of the last `live`. */
  packs?(): PackDetails[] | undefined;
  /** What the controls stand at, as of the last `live`, for a site that can be controlled. */
  controls?(): ControlState | undefined;
}

/** The stretch the platform is missing before `now`, or null when it is up to date. */
export function gapBefore(now: number, newest: number | null, reachMs: number) {
  const from = Math.max(now - reachMs, newest ?? 0);
  return now - from > MINUTE ? { from, to: now } : null;
}

/**
 * Keeps the platform complete. Gaps are filled oldest first and before the live sample, so the newest
 * sample held always marks how far the filling got, and a crash halfway loses nothing.
 */
export class Reporter {
  #platform: Pick<Platform, 'newest' | 'send'>;
  #source: Source;
  #reachMs: number;
  #firstReachMs: number;
  #newest: number | null | undefined; // undefined: not known, so ask

  /** `firstReachMs` is how far to go back when the platform holds nothing yet. */
  constructor(platform: Pick<Platform, 'newest' | 'send'>, source: Source, reachMs: number, firstReachMs = reachMs) {
    this.#platform = platform;
    this.#source = source;
    this.#reachMs = reachMs;
    this.#firstReachMs = firstReachMs;
  }

  /** Returns how many past samples were needed. */
  async report(now: number) {
    let filled = 0;
    try {
      if (this.#newest === undefined) this.#newest = await this.#platform.newest();
      const gap = gapBefore(now, this.#newest, this.#newest === null ? this.#firstReachMs : this.#reachMs);
      if (gap) {
        for await (const samples of this.#source.past(gap.from, gap.to)) {
          for (let i = 0; i < samples.length; i += MAX_BATCH) await this.#send(samples.slice(i, i + MAX_BATCH));
          filled += samples.length;
        }
      }
      const live = await this.#source.live();
      if (live) await this.#send([live], this.#source.packs?.(), this.#source.controls?.());
      // Nothing to send is not a gap to look for again on every round.
      else if (gap) this.#newest = gap.to;
      return filled;
    } catch (error) {
      this.#newest = undefined;
      throw error;
    }
  }

  async #send(samples: Sample[], packs?: PackDetails[], controls?: ControlState) {
    await this.#platform.send(samples, this.#source.forecast?.(), packs, controls);
    this.#newest = samples.at(-1)!.ts;
  }
}

/** Talks to the platform over HTTPS with the site's own key. */
export function connect(apiUrl: string, key: string): Platform {
  const call = async (path: string, init: RequestInit = {}) => {
    const res = await fetch(new URL(path, apiUrl), {
      ...init,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`${path} returned ${res.status}: ${await res.text()}`);
    return res.status === 204 ? undefined : res.json();
  };
  return {
    newest: async () => ((await call('/api/v1/ingest/newest')) as Newest).ts,
    oldest: async () => ((await call('/api/v1/ingest/oldest')) as Oldest).ts,
    send: async (samples, forecast, packs, controls) => {
      await call('/api/v1/ingest', { method: 'POST', body: JSON.stringify({ samples, forecast, packs, controls }) });
    },
    commands: async () => PendingCommands.parse(await call('/api/v1/ingest/commands')).commands,
    result: async (id, result) => {
      await call(`/api/v1/ingest/commands/${encodeURIComponent(id)}/result`, { method: 'POST', body: JSON.stringify(result) });
    },
  };
}

/** Reports on every multiple of `intervalMs`, for ever. A failed round is retried on the next one. */
export async function run(reporter: Reporter, intervalMs: number) {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => process.exit(0));
  for (;;) {
    try {
      const filled = await reporter.report(Math.floor(Date.now() / intervalMs) * intervalMs);
      if (filled > 0) console.log(`filled a gap with ${filled} samples`);
    } catch (error) {
      console.error('report failed, will retry:', error instanceof Error ? error.message : error);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs - (Date.now() % intervalMs)));
  }
}

const COMMAND_INTERVAL_MS = 5_000;
/** How long a result is offered again while the platform does not take it. */
const DELIVER_FOR_MS = 5 * MINUTE;

/** Takes the waiting commands, has each carried out once, one at a time, and tells the platform how it went. */
export class CommandRunner {
  #platform: Pick<Platform, 'commands' | 'result'>;
  #execute: (command: PendingCommand) => Promise<CommandResult>;
  #now: () => number;
  #undelivered: { id: string; result: CommandResult; until: number }[] = [];

  constructor(platform: Pick<Platform, 'commands' | 'result'>, execute: (command: PendingCommand) => Promise<CommandResult>,
    now: () => number = Date.now) {
    this.#platform = platform;
    this.#execute = execute;
    this.#now = now;
  }

  async round() {
    await this.#deliver();
    for (const command of await this.#platform.commands()) {
      // An error here leaves it unknown what happened, so it says so and does not run it again.
      const result = await this.#execute(command)
        .catch((): CommandResult => ({ outcome: 'failed', reason: 'the site ran into an error', before: null, after: null }));
      console.log(`command ${command.id}: ${result.outcome}${result.reason ? ` (${result.reason})` : ''}`);
      this.#undelivered.push({ id: command.id, result, until: this.#now() + DELIVER_FOR_MS });
      await this.#deliver();
    }
  }

  async #deliver() {
    for (const entry of [...this.#undelivered]) {
      try {
        await this.#platform.result(entry.id, entry.result);
      } catch (error) {
        console.error('result not delivered:', error instanceof Error ? error.message : error);
        if (this.#now() < entry.until) continue;
      }
      this.#undelivered.splice(this.#undelivered.indexOf(entry), 1);
    }
  }
}

/** Asks for commands for ever, beside `run`, so that neither waits for or stops the other. */
export async function runCommands(runner: CommandRunner, intervalMs = COMMAND_INTERVAL_MS) {
  for (;;) {
    try {
      await runner.round();
    } catch (error) {
      console.error('asking for commands failed, will retry:', error instanceof Error ? error.message : error);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
