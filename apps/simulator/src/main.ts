import { readFileSync } from 'node:fs';
import type { PackDetails } from '@batteryflow/contract';
import { connect, Reporter, run } from '@batteryflow/reporter';
import { dayOf, details, House } from './house.ts';
import { past } from './past.ts';
import { forecast } from './weather.ts';

const { API_URL, SITE_KEY_FILE, HISTORY_DAYS = '1' } = process.env;
if (!API_URL || !SITE_KEY_FILE) throw new Error('API_URL and SITE_KEY_FILE are required');
const INTERVAL_MS = 10_000;

const house = new House(Date.now());
let packs: PackDetails[] | undefined;
const source = {
  live: async () => {
    const sample = house.sample(Math.floor(Date.now() / INTERVAL_MS) * INTERVAL_MS);
    packs = details(sample);
    return sample;
  },
  packs: () => packs,
  past,
  forecast: () => forecast(dayOf(Date.now())),
};
const platform = connect(API_URL, readFileSync(SITE_KEY_FILE, 'utf8').trim());
await run(new Reporter(platform, source, Number(HISTORY_DAYS) * 86_400_000), INTERVAL_MS);
