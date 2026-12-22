import { readFileSync } from 'node:fs';
import { connect, Reporter, run } from '@batteryflow/reporter';
import { dayOf, House } from './house.ts';
import { past } from './past.ts';
import { forecast } from './weather.ts';

const { API_URL, SITE_KEY_FILE, HISTORY_DAYS = '1' } = process.env;
if (!API_URL || !SITE_KEY_FILE) throw new Error('API_URL and SITE_KEY_FILE are required');
const INTERVAL_MS = 10_000;

const house = new House(Date.now());
const source = {
  live: async () => house.sample(Math.floor(Date.now() / INTERVAL_MS) * INTERVAL_MS),
  past,
  forecast: () => forecast(dayOf(Date.now())),
};
const platform = connect(API_URL, readFileSync(SITE_KEY_FILE, 'utf8').trim());
await run(new Reporter(platform, source, Number(HISTORY_DAYS) * 86_400_000), INTERVAL_MS);
