import { IngestRequest, type IngestResponse, type SiteSummary } from '@batteryflow/contract';
import Fastify, { type FastifyRequest } from 'fastify';
import { Gauge, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client';
import { z } from 'zod';
import { hashKey, type Site } from './sites.ts';
import type { Store } from './store.ts';

const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const HistoryQuery = z.object({ hours: z.coerce.number().min(1).max(48).default(24) });

export interface AppOptions {
  sites: Site[];
  store: Store;
  /** The only tenant readable until login exists (phase 4). Never taken from the request. */
  publicTenant: string;
  now?: () => number;
  logger?: boolean;
}

export function buildApp({ sites, store, publicTenant, now = Date.now, logger = false }: AppOptions) {
  const app = Fastify({ logger, bodyLimit: 2 * 1024 * 1024 });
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
    collect() {
      this.reset();
      for (const s of sites) {
        const latest = store.latest(s.tenant, s.id);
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

  // The one place that decides whose data a reader sees.
  const tenantOf = (_req: FastifyRequest) => publicTenant;
  const readableSite = (req: FastifyRequest<{ Params: { site: string } }>) => {
    const tenant = tenantOf(req);
    return sites.find((s) => s.tenant === tenant && s.id === req.params.site);
  };

  app.get('/healthz', async () => ({ ok: true }));

  app.post('/api/v1/ingest', async (req, reply): Promise<IngestResponse | { error: string }> => {
    const key = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    const site = key ? siteByKey.get(hashKey(key)) : undefined;
    if (!site) return reply.code(401).send({ error: 'unknown site key' });

    const body = IngestRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: z.prettifyError(body.error) });
    if (body.data.samples.some((s) => s.ts > now() + MAX_CLOCK_SKEW_MS)) {
      return reply.code(400).send({ error: 'sample timestamp is in the future' });
    }
    if (body.data.forecast) store.setForecast(site.tenant, site.id, body.data.forecast);
    return store.append(site.tenant, site.id, body.data.samples);
  });

  app.get('/api/v1/sites', async (req): Promise<SiteSummary[]> => {
    const tenant = tenantOf(req);
    return sites.filter((s) => s.tenant === tenant).map(({ id, name, simulated }) => ({ id, name, simulated }));
  });

  // Unknown and not-yours look the same, so ids cannot be probed.
  app.get<{ Params: { site: string } }>('/api/v1/sites/:site/latest', async (req, reply) => {
    const site = readableSite(req);
    const latest = site && store.latest(site.tenant, site.id);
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

  app.get<{ Params: { site: string } }>('/api/v1/sites/:site/forecast', async (req, reply) => {
    const site = readableSite(req);
    return site ? store.forecast(site.tenant, site.id) : reply.code(404).send({ error: 'not found' });
  });

  return { app, registry };
}
