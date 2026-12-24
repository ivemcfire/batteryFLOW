import { IngestRequest, type ControlState, type Costs, type ForecastDay, type Newest, type Oldest, type Packs, type SiteSummary } from '@batteryflow/contract';
import Fastify, { type FastifyError, type FastifyReply, type FastifyRequest } from 'fastify';
import { promisify } from 'node:util';
import { constants, gzip } from 'node:zlib';
import { Gauge, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client';
import { z } from 'zod';
import type { CommandStore } from './commands.ts';
import { addControls } from './controls.ts';
import { firstDay, Ledger } from './costs.ts';
import { addLogin } from './login.ts';
import type { LoginConfig } from './login-config.ts';
import { clientOf, rateLimit } from './rate-limit.ts';
import { Busy, sharedReads } from './reads.ts';
import { hashKey, type Site } from './sites.ts';
import { ENERGY_STEP_MS, RETENTION_MS, type Store } from './store.ts';

const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const HistoryQuery = z.object({ hours: z.coerce.number().int().min(1).max(48).default(24) });
const MAX_ENERGY_MS = 367 * 86_400_000;
// Every time zone is a multiple of this away from UTC, so the start of a day is never moved.
const ENERGY_FROM_MS = 15 * 60_000;
const EnergyQuery = z.object({ from: z.coerce.number().int().positive() });
const CostsQuery = z.object({
  from: z.string().transform((s) => s.split(',')).pipe(z.array(z.coerce.number<string>().int().positive()).min(1).max(4)),
});

// Per client and minute. An open page asks up to 16 times and a page load 7, and a whole office can share one address.
const MAX_REQUESTS = 300;
const MAX_LOGIN_REQUESTS = 20; // signing in takes 2
const MAX_COMMANDS = 20; // every attempt leaves a row in the database

const HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'strict-transport-security': 'max-age=31536000',
};
const compress = promisify(gzip);

export interface AppOptions {
  sites: Site[];
  store: Store;
  /** Left out: no commands are taken. */
  commands?: CommandStore;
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

export function buildApp({ sites, store, commands, publicTenants, login, now = Date.now, logger = false }: AppOptions) {
  const app = Fastify({
    logger,
    bodyLimit: 1024, // only ingest takes more
    // Time to send a request, against clients that trickle one in. Not a limit on the answer: adding up a year
    // is several queries of up to 35 s each, which is also why there is no connectionTimeout.
    requestTimeout: 30_000,
    http: { headersTimeout: 10_000 },
    keepAliveTimeout: 95_000, // longer than Traefik's 90 s, so it never reuses a connection just closed here
  });
  // Kept so that a test can walk every route there is, also ones added later.
  const routes: { method: string; url: string }[] = [];
  app.addHook('onRoute', ({ method, url }) => {
    for (const m of [method].flat()) routes.push({ method: m, url });
  });

  const limited = rateLimit(MAX_REQUESTS, now);
  const loginLimited = rateLimit(MAX_LOGIN_REQUESTS, now);
  const commandLimited = rateLimit(MAX_COMMANDS, now);
  app.addHook('onRequest', async (req, reply) => {
    reply.headers(HEADERS);
    const route = req.routeOptions.url;
    if (route === '/healthz' || route?.startsWith('/api/v1/ingest')) return;
    const login = route === '/api/v1/auth/login' || route === '/api/v1/auth/callback';
    const command = route === '/api/v1/sites/:site/commands';
    const wait = (login ? loginLimited : command ? commandLimited : limited)(clientOf(req));
    if (wait > 0) return reply.code(429).header('retry-after', wait).send({ error: 'too many requests' });
  });
  app.addHook('onSend', async (req, reply, payload) => {
    if (typeof payload !== 'string' || payload.length < 1024) return payload;
    reply.header('vary', 'accept-encoding');
    if (!/\bgzip\b/.test(String(req.headers['accept-encoding']))) return payload;
    reply.header('content-encoding', 'gzip').removeHeader('content-length');
    return compress(payload, { level: constants.Z_BEST_SPEED });
  });
  app.setErrorHandler((err: FastifyError, req, reply) => {
    if (err instanceof Busy) {
      return reply.code(503).header('retry-after', 10).send({ error: 'busy, please try again shortly' });
    }
    if (err.statusCode && err.statusCode < 500) throw err;
    // The text can name the database and its queries: for the log, not for visitors.
    req.log.error({ err }, 'request failed');
    return reply.code(500).send({ error: 'something went wrong here' });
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
  // Before the body is read. The connection is closed, or the rest of the body would still be taken in.
  const onlySites = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!sendingSite(req)) return reply.code(401).header('connection', 'close').send({ error: 'unknown site key' });
  };
  const ledgers = new Map(sites.map((s) => [s, new Ledger(s, store, now)]));
  const forecasts = new Map<Site, ForecastDay[]>(); // sent along with every batch, so memory is enough

  const packs = new Map<Site, Packs>(); // the same: only the newest is ever shown
  const controls = new Map<Site, { ts: number; state: ControlState }>(); // and here

  app.get('/api/v1/ingest/newest', { onRequest: onlySites }, async (req): Promise<Newest> => {
    const site = sendingSite(req)!;
    return { ts: (await store.latest(site.tenant, site.id))?.ts ?? null };
  });

  app.get('/api/v1/ingest/oldest', { onRequest: onlySites }, async (req): Promise<Oldest> => {
    const site = sendingSite(req)!;
    return { ts: await store.oldest(site.tenant, site.id) };
  });

  app.post('/api/v1/ingest', { onRequest: onlySites, bodyLimit: 2 * 1024 * 1024 }, async (req, reply) => {
    const site = sendingSite(req)!;
    const body = IngestRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: z.prettifyError(body.error) });
    if (body.data.samples.some((s) => s.ts > now() + MAX_CLOCK_SKEW_MS)) {
      return reply.code(400).send({ error: 'sample timestamp is in the future' });
    }
    if (body.data.samples.some((s) => s.ts < now() - RETENTION_MS)) {
      return reply.code(400).send({ error: 'sample is older than what is kept' });
    }
    if (body.data.forecast) forecasts.set(site, body.data.forecast);
    const samples = body.data.samples.toSorted((a, b) => a.ts - b.ts);
    await store.append(site.tenant, site.id, samples);
    const { ts } = samples.at(-1)!;
    if (body.data.packs && ts >= (packs.get(site)?.ts ?? 0)) packs.set(site, { ts, packs: body.data.packs });
    if (body.data.controls && ts >= (controls.get(site)?.ts ?? 0)) controls.set(site, { ts, state: body.data.controls });
    ledgers.get(site)!.stored(samples[0]!.ts, ts);
    return { accepted: samples.length };
  });

  app.get('/api/v1/sites', async (req): Promise<SiteSummary[]> => {
    return sites.filter((s) => mayRead(req, s)).map(({ id, name, simulated }) => ({ id, name, simulated }));
  });

  const read = sharedReads(now);
  const anonymous = (req: FastifyRequest) => userOf(req) === null;
  // Totals only change when a step completes, and the points of a day are as far apart.
  const stepEnds = () => (Math.floor(now() / ENERGY_STEP_MS) + 1) * ENERGY_STEP_MS;

  // Unknown and not-yours look the same, so ids cannot be probed.
  app.get<{ Params: { site: string } }>('/api/v1/sites/:site/latest', async (req, reply) => {
    const site = readableSite(req);
    const latest = site && (store.known(site.tenant, site.id)
      ?? (await read(site, 'latest', now() + 10_000, anonymous(req), () => store.latest(site.tenant, site.id))));
    return latest ?? reply.code(404).send({ error: 'not found' });
  });

  app.get<{ Params: { site: string } }>('/api/v1/sites/:site/history', async (req, reply) => {
    const site = readableSite(req);
    if (!site) return reply.code(404).send({ error: 'not found' });
    const query = HistoryQuery.safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'hours must be a whole number between 1 and 48' });
    const span = query.data.hours * 3_600_000;
    return read(site, `history/${span}`, stepEnds(), anonymous(req), () =>
      store.history(site.tenant, site.id, now() - span, now(), span / 288));
  });

  app.get<{ Params: { site: string } }>('/api/v1/sites/:site/energy', async (req, reply) => {
    const site = readableSite(req);
    if (!site) return reply.code(404).send({ error: 'not found' });
    const query = EnergyQuery.safeParse(req.query);
    if (!query.success || query.data.from > now() || query.data.from < now() - MAX_ENERGY_MS) {
      return reply.code(400).send({ error: 'from must be a time in the last year' });
    }
    const from = Math.floor(query.data.from / ENERGY_FROM_MS) * ENERGY_FROM_MS;
    return read(site, `energy/${from}`, stepEnds(), anonymous(req), () => store.energy(site.tenant, site.id, from, now()));
  });

  // One database read serves every reader, whatever their time zone: only the adding up differs.
  app.get<{ Params: { site: string } }>('/api/v1/sites/:site/costs', async (req, reply): Promise<Costs> => {
    const site = readableSite(req);
    if (!site) return reply.code(404).send({ error: 'not found' });
    const query = CostsQuery.safeParse(req.query);
    if (!query.success || query.data.from.some((from) => from > now() || from < firstDay(now(), site.simulated))) {
      return reply.code(400).send({ error: `from must be one to four times in ${site.simulated ? 'the last year' : 'this year'}, with commas between them` });
    }
    const ledger = ledgers.get(site)!;
    const days = await read(site, 'costs', stepEnds(), anonymous(req), () => ledger.days());
    return ledger.sum(days, query.data.from);
  });

  app.get<{ Params: { site: string } }>('/api/v1/sites/:site/forecast', async (req, reply) => {
    const site = readableSite(req);
    return site ? (forecasts.get(site) ?? []) : reply.code(404).send({ error: 'not found' });
  });

  app.get<{ Params: { site: string } }>('/api/v1/sites/:site/packs', async (req, reply): Promise<Packs> => {
    const site = readableSite(req);
    return site ? (packs.get(site) ?? { ts: null, packs: [] }) : reply.code(404).send({ error: 'not found' });
  });

  addControls(app, {
    sites, commands, states: controls, login, userOf, mayRead, sendingSite, onlySites, maxCommands: MAX_COMMANDS, now,
  });

  return { app, registry, routes };
}
