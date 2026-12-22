import { MAX_BATCH, type Sample } from '@batteryflow/contract';
import { House } from './house.ts';

const DAY_MS = 86_400_000;

/** The house between two moments, in batches: every minute, or every five for more than two days. */
export function* past(from: number, to: number): Generator<Sample[]> {
  const step = to - from > 2 * DAY_MS ? 300_000 : 60_000;
  const house = new House(from);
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
