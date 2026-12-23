import { MAX_BATCH, type ForecastDay, type Newest, type Oldest, type PackDetails, type Sample } from '@batteryflow/contract';

const MINUTE = 60_000;

/** What a site needs from the platform. */
export interface Platform {
  newest(): Promise<number | null>;
  oldest(): Promise<number | null>;
  send(samples: Sample[], forecast?: ForecastDay[], packs?: PackDetails[]): Promise<void>;
}

export interface Source {
  /** The state now, or null when the site cannot tell. */
  live(): Promise<Sample | null>;
  /** Recorded samples after `from` and before `to`, oldest first. */
  past(from: number, to: number): AsyncIterable<Sample[]> | Iterable<Sample[]>;
  forecast?(): ForecastDay[] | undefined;
  /** Details of the packs, as of the last `live`. */
  packs?(): PackDetails[] | undefined;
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
      if (live) await this.#send([live], this.#source.packs?.());
      // Nothing to send is not a gap to look for again on every round.
      else if (gap) this.#newest = gap.to;
      return filled;
    } catch (error) {
      this.#newest = undefined;
      throw error;
    }
  }

  async #send(samples: Sample[], packs?: PackDetails[]) {
    await this.#platform.send(samples, this.#source.forecast?.(), packs);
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
    return res.json();
  };
  return {
    newest: async () => ((await call('/api/v1/ingest/newest')) as Newest).ts,
    oldest: async () => ((await call('/api/v1/ingest/oldest')) as Oldest).ts,
    send: async (samples, forecast, packs) => {
      await call('/api/v1/ingest', { method: 'POST', body: JSON.stringify({ samples, forecast, packs }) });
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
