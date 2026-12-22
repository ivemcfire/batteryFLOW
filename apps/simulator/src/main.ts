import { readFileSync } from 'node:fs';
import type { IngestResponse, Sample } from '@batteryflow/contract';
import { dayOf, House } from './house.ts';
import { BACKFILL_STEP_MS, INTERVAL_MS, report } from './reporter.ts';
import { forecast } from './weather.ts';

const { API_URL, SITE_KEY_FILE } = process.env;
if (!API_URL || !SITE_KEY_FILE) throw new Error('API_URL and SITE_KEY_FILE are required');
const key = readFileSync(SITE_KEY_FILE, 'utf8').trim();

async function send(samples: Sample[]): Promise<IngestResponse> {
  const res = await fetch(new URL('/api/v1/ingest', API_URL), {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ samples, forecast: forecast(dayOf(Date.now())) }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`ingest returned ${res.status}: ${await res.text()}`);
  return (await res.json()) as IngestResponse;
}

function past(from: number, to: number) {
  const house = new House(from);
  const samples: Sample[] = [];
  for (let ts = from + BACKFILL_STEP_MS; ts < to; ts += BACKFILL_STEP_MS) samples.push(house.sample(ts));
  return samples;
}

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { stopping = true; process.exit(0); });

const house = new House(Date.now());
while (!stopping) {
  const ts = Math.floor(Date.now() / INTERVAL_MS) * INTERVAL_MS;
  try {
    const filled = await report(ts, house.sample(ts), past, send);
    if (filled > 0) console.log(`filled a gap with ${filled} samples`);
  } catch (error) {
    console.error('report failed, will retry:', error instanceof Error ? error.message : error);
  }
  await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS - (Date.now() % INTERVAL_MS)));
}
