import { MAX_BATCH, type Sample } from '@batteryflow/contract';
import type { Platform } from '@batteryflow/reporter';
import { DAY_MS } from './clock.ts';
import type { House } from './house.ts';

/** Coarse samples lie as far apart as the steps the platform adds energy up in, so they total the same. */
const COARSE_MS = 300_000;

/** The house between two moments, in batches: every minute, or every five for more than two days. */
export function* past(house: House, from: number, to: number): Generator<Sample[]> {
  const step = to - from > 2 * DAY_MS ? COARSE_MS : 60_000;
  let batch: Sample[] = [];
  for (let ts = (Math.floor(from / step) + 1) * step; ts < to; ts += step) {
    batch.push(house.sample(ts));
    if (batch.length === MAX_BATCH) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length > 0) yield batch;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Invents what came before the first sample the platform holds, back to `from`. It goes backwards, one batch at
 * a time with a pause after each, so the first sample held always marks how far it got: a restart carries on
 * there, and once it is done finds nothing to do. Live samples are sent separately and never wait for it.
 */
export async function fillBefore(platform: Pick<Platform, 'oldest' | 'send'>, house: House, from: number, pauseMs = 2000, retryMs = 30_000) {
  let sent = 0;
  for (;;) {
    try {
      const oldest = await platform.oldest();
      if (oldest !== null) {
        const batch: Sample[] = [];
        for (let ts = (Math.ceil(oldest / COARSE_MS) - 1) * COARSE_MS; ts > from; ts -= COARSE_MS) {
          batch.push(house.sample(ts));
          if (batch.length < MAX_BATCH && ts - COARSE_MS > from) continue;
          await platform.send(batch.splice(0).reverse());
          sent += 1;
          await sleep(pauseMs);
        }
        return sent;
      }
    } catch (error) {
      console.error('filling in the past failed, will retry:', error instanceof Error ? error.message : error);
    }
    await sleep(retryMs); // also while there is nothing yet, as the live samples come first
  }
}
