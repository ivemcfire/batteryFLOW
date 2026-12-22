import { IngestRequest, type Energy, type ForecastDay, type Newest, type SiteSummary } from '@batteryflow/contract';
import Fastify, { type FastifyRequest } from 'fastify';
import { Gauge, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client';
import { z } from 'zod';
import { addLogin } from './login.ts';
import type { LoginConfig } from './login-config.ts';
import { hashKey, type Site } from './sites.ts';
import { ENERGY_STEP_MS, type Store } from './store.ts';

const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const HistoryQuery = z.object({ hours: z.coerce.number().min(1).max(48).default(24) });
const MAX_ENERGY_MS = 367 * 86_400_000;
const EnergyQuery = z.object({ from: z.coerce.number().int().positive() });

export interface AppOptions {
  sites: Site[];
  store: Store;
  /**
   * Tenants anyone who reaches this server may read, signed in or not. Never taken from the request.
   * On a public address this must be the demo only.
   */
  publicTenants: string[];
  /** Left out: nobody can sign in, and only the public tenants are readable. */
  login?: LoginConfig;
  now?: () => number;
  logger?: boolean;
}

export function buildApp({ sites, store, publicTenants, login, now = Date.now, logger = false }: AppOptions) {
  const app = Fastify({ logger, bodyLimit: 2 * 1024 * 1024 });
  // Kept so that a test can walk every route there is, also ones added later.
  const routes: { method: string; url: string }[] = [];
  app.addHook('onRoute', ({ method, url }) => {
    for (const m of [method].flat()) routes.push({ method: m, url });
  });
  const siteByKey = new Map(sites.map((s) => [s.keySha256, s]));

  const registry = new Registry();
  collectDefaultMetrics({ register: registry });
  const duration = new Histogram({
    name: 'batteryflow_http_request_duration_seconds',
    help: 'HTTP request duration by route and status',
    labelNames: ['method', 'route', 'status'],
    registers: [registry],
  });
  new Gauge({
    name: 'batteryflow_telemetry_age_seconds',
    help: 'Age of the newest sample per site; absent until a site has reported',
    labelNames: ['tenant', 'site'],
    registers: [registry],
    async collect() {
      this.reset();
      for (const s of sites) {
        const latest = await store.latest(s.tenant, s.id);
        if (latest) this.set({ tenant: s.tenant, site: s.id }, Math.max(0, (now() - latest.ts) / 1000));
      }
    },
  });
  app.addHook('onResponse', async (req, reply) => {
    duration.observe(
      { method: req.method, route: req.routeOptions.url ?? 'unmatched', status: reply.statusCode },
      reply.elapsedTime / 1000,
    );
  });

  const userOf = addLogin(app, login, now);

  // The one place that decides whose data a reader sees.
  const mayRead = (req: FastifyRequest, site: Site) =>
    publicTenants.includes(site.tenant) || (userOf(req)?.tenants.includes(site.tenant) ?? false);
  const readableSite = (req: FastifyRequest<{ Params: { site: string } }>) => {
    return sites.find((s) => s.id === req.params.site && mayRead(req, s));
  };

  app.get('/healthz', async () => ({ ok: true }));

  const sendingSite = (req: FastifyRequest) => {
    const key = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    return key ? siteByKey.get(hashKey(key)) : undefined;
  };
  const forecasts = new Map<Site, ForecastDay[]>(); // sent along with every batch, so memory is enough

  app.get('/api/v1/ingest/newest', async (req, reply): Promise<Newest | { error: string }> => {
    const site = sendingSite(req);
    if (!site) return reply.code(401).send({ error: 'unknown site key' });
    return { ts: (await store.latest(site.tenant, site.id))?.ts ?? null };
  });

  app.post('/api/v1/ingest', async (req, reply) => {
    const site = sendingSite(req);
    if (!site) return reply.code(401).send({ error: 'unknown site key' });

    const body = IngestRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: z.prettifyError(body.error) });
    if (body.data.samples.some((s) => s.ts > now() + MAX_CLOCK_SKEW_MS)) {
      return reply.code(400).send({ error: 'sample timestamp is in the future' });
    }
    if (body.data.forecast) forecasts.set(site, body.data.forecast);
    const samples = body.data.samples.toSorted((a, b) => a.ts - b.ts);
    await store.append(site.tenant, site.id, samples);
    return { accepted: samples.length };
  });

  app.get('/api/v1/sites', async (req): Promise<SiteSummary[]> => {
    return sites.filter((s) => mayRead(req, s)).map(({ id, name, simulated }) => ({ id, name, simulated }));
  });

  // Unknown and not-yours look the same, so ids cannot be probed.
  app.get<{ Params: { site: string } }>('/api/v1/sites/:site/latest', async (req, reply) => {
    const site = readableSite(req);
    const latest = site && (await store.latest(site.tenant, site.id));
    return latest ?? reply.code(404).send({ error: 'not found' });
  });

  app.get<{ Params: { site: string } }>('/api/v1/sites/:site/history', async (req, reply) => {
    const site = readableSite(req);
    if (!site) return reply.code(404).send({ error: 'not found' });
    const query = HistoryQuery.safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'hours must be between 1 and 48' });
    const span = query.data.hours * 3_600_000;
    return store.history(site.tenant, site.id, now() - span, now(), span / 288);
  });

  // Totals only change when a step completes, and a year takes the database a while to add up.
  const energies = new Map<string, { step: number; energy: Promise<Energy> }>();
  const energySince = (site: Site, from: number) => {
    const key = `${site.tenant}/${site.id}/${from}`;
    const step = Math.floor(now() / ENERGY_STEP_MS);
    const known = energies.get(key);
    if (known?.step === step) return known.energy;
    for (const [k, e] of energies) if (e.step !== step) energies.delete(k);
    if (energies.size > 1000) energies.clear();
    const energy = store.energy(site.tenant, site.id, from, now());
    energies.set(key, { step, energy });
    energy.catch(() => energies.delete(key));
    return energy;
  };

  app.get<{ Params: { site: string } }>('/api/v1/sites/:site/energy', async (req, reply) => {
    const site = readableSite(req);
    if (!site) return reply.code(404).send({ error: 'not found' });
    const query = EnergyQuery.safeParse(req.query);
    if (!query.success || query.data.from > now() || query.data.from < now() - MAX_ENERGY_MS) {
      return reply.code(400).send({ error: 'from must be a time in the last year' });
    }
    return energySince(site, query.data.from);
  });

  app.get<{ Params: { site: string } }>('/api/v1/sites/:site/forecast', async (req, reply) => {
    const site = readableSite(req);
    return site ? (forecasts.get(site) ?? []) : reply.code(404).send({ error: 'not found' });
  });

  return { app, registry, routes };
}
