import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { buildApp } from './app.ts';
import { loginConfig } from './login-config.ts';
import { databaseConfig, PostgresCommandStore } from './postgres.ts';
import { parseSites } from './sites.ts';
import { MemoryStore } from './store.ts';
import { VictoriaStore } from './victoria.ts';

const sitesFile = process.env.SITES_FILE;
if (!sitesFile) throw new Error('SITES_FILE is required');

const { VICTORIA_URL } = process.env;
if (!VICTORIA_URL) console.warn('VICTORIA_URL is not set: telemetry is kept in memory only');

const database = databaseConfig(process.env);
if (!database) console.warn('DATABASE_HOST is not set: no commands are taken');
const commands = database && new PostgresCommandStore(database, (message) => console.warn(message));
// Not waited for: everything else works without it, and the next command tries again.
commands?.migrate().catch((err) => console.warn(`database not ready: ${err.message}`));

const { app, registry } = buildApp({
  sites: parseSites(readFileSync(sitesFile, 'utf8')),
  store: VICTORIA_URL ? new VictoriaStore(VICTORIA_URL) : new MemoryStore(48 * 3_600_000),
  commands,
  publicTenants: (process.env.PUBLIC_TENANTS ?? 'demo').split(','),
  login: loginConfig(process.env),
  logger: true,
});

// Separate port, so metrics are never reachable through the ingress.
const metrics = createServer(async (_req, res) => {
  res.setHeader('content-type', registry.contentType);
  res.end(await registry.metrics());
});

await app.listen({ host: process.env.HOST ?? '0.0.0.0', port: Number(process.env.PORT ?? 8080) });
metrics.listen(Number(process.env.METRICS_PORT ?? 9090));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    metrics.close();
    await app.close();
    await commands?.close();
    process.exit(0);
  });
}
