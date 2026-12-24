import { readFileSync } from 'node:fs';
import type { PackDetails } from '@batteryflow/contract';
import { CommandRunner, connect, Reporter, run, runCommands } from '@batteryflow/reporter';
import { DAY_MS, dayOf } from './clock.ts';
import { SimulatedControls } from './controls.ts';
import { House } from './house.ts';
import { fillBefore, past } from './past.ts';
import { forecast } from './weather.ts';

const { API_URL, SITE_KEY_FILE, HISTORY_DAYS = '1', CONTROLS } = process.env;
if (!API_URL || !SITE_KEY_FILE) throw new Error('API_URL and SITE_KEY_FILE are required');
const INTERVAL_MS = 10_000;
const reachMs = Number(HISTORY_DAYS) * DAY_MS;

const house = new House();
const controls = CONTROLS === 'on' ? new SimulatedControls(house) : undefined;
let packs: PackDetails[] | undefined;
const source = {
  live: async () => {
    const ts = Math.floor(Date.now() / INTERVAL_MS) * INTERVAL_MS;
    packs = house.details(ts);
    return house.sample(ts);
  },
  packs: () => packs,
  controls: () => controls?.state(),
  past: (from: number, to: number) => past(house, from, to),
  forecast: () => forecast(dayOf(Date.now())),
};
const platform = connect(API_URL, readFileSync(SITE_KEY_FILE, 'utf8').trim());
void fillBefore(platform, house, Date.now() - reachMs).then((batches) => {
  if (batches > 0) console.log(`filled in the past with ${batches} batches`);
});
if (controls) void runCommands(new CommandRunner(platform, async (command) => controls.execute(command)));
// An empty platform gets its last day before anything else, and the rest from `fillBefore`.
await run(new Reporter(platform, source, reachMs, Math.min(DAY_MS, reachMs)), INTERVAL_MS);
