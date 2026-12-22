import { MAX_BATCH, type IngestResponse, type Sample } from '@batteryflow/contract';

export const INTERVAL_MS = 10_000;
export const BACKFILL_MS = 24 * 3_600_000;
export const BACKFILL_STEP_MS = 60_000;

export type Send = (samples: Sample[]) => Promise<IngestResponse>;

/** The stretch the API is missing before `ts`, or null when it is up to date. */
export function gapBefore(ts: number, previousTs: number | null) {
  const oldest = ts - BACKFILL_MS;
  const from = Math.max(oldest, previousTs ?? oldest);
  return ts - from > BACKFILL_STEP_MS ? { from, to: ts } : null;
}

/** Sends one live sample, then fills whatever gap the API reports. */
export async function report(ts: number, live: Sample, past: (from: number, to: number) => Sample[], send: Send) {
  const { previousTs } = await send([live]);
  const gap = gapBefore(ts, previousTs);
  if (!gap) return 0;
  const samples = past(gap.from, gap.to);
  for (let i = 0; i < samples.length; i += MAX_BATCH) await send(samples.slice(i, i + MAX_BATCH));
  return samples.length;
}
