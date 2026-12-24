import { readFileSync } from 'node:fs';
import { connect, Reporter, run, runCommands } from '@batteryflow/reporter';
import { Config } from './config.ts';
import { commandRunner } from './executor.ts';
import { HomeAssistant } from './home-assistant.ts';
import { Site } from './site.ts';

const { API_URL, SITE_KEY_FILE, HA_TOKEN_FILE, CONFIG_FILE, HISTORY_DAYS = '9' } = process.env;
if (!API_URL || !SITE_KEY_FILE || !HA_TOKEN_FILE || !CONFIG_FILE) {
  throw new Error('API_URL, SITE_KEY_FILE, HA_TOKEN_FILE and CONFIG_FILE are required');
}
const INTERVAL_MS = 10_000;
const secret = (file: string) => readFileSync(file, 'utf8').trim();

const config = Config.parse(JSON.parse(readFileSync(CONFIG_FILE, 'utf8')));
const token = secret(HA_TOKEN_FILE);
const ha = new HomeAssistant(config.homeAssistantUrl, token);
const site = new Site(config, ha, () => Math.floor(Date.now() / INTERVAL_MS) * INTERVAL_MS);
const platform = connect(API_URL, secret(SITE_KEY_FILE));
// A loop of its own: reporting can be busy for minutes, and a command does not wait that long.
const commands = commandRunner(config, ha, token, platform);
if (commands) void runCommands(commands);
await run(new Reporter(platform, site, Number(HISTORY_DAYS) * 86_400_000), INTERVAL_MS);
