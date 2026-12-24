import {
  Command, COMMAND_TTL_MS, CommandResult, FRESH_LOGIN_MS, type ControlState, type Controls, type PendingCommands,
} from '@batteryflow/contract';
import type { FastifyInstance, FastifyReply, FastifyRequest, onRequestAsyncHookHandler } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AuditRow, CommandStore } from './commands.ts';
import { fromOurPage, type User } from './login.ts';
import type { LoginConfig } from './login-config.ts';
import { rateLimit } from './rate-limit.ts';
import type { Site } from './sites.ts';

export interface ControlOptions {
  sites: Site[];
  /** Left out: there is nowhere to keep commands, so none are taken. */
  commands?: CommandStore;
  /** What each site reported last. */
  states: ReadonlyMap<Site, { ts: number; state: ControlState }>;
  login?: LoginConfig;
  userOf: (req: FastifyRequest) => User | null;
  mayRead: (req: FastifyRequest, site: Site) => boolean;
  sendingSite: (req: FastifyRequest) => Site | undefined;
  onlySites: onRequestAsyncHookHandler;
  maxCommands: number; // per user and minute
  now: () => number;
}

const UNAVAILABLE = 'commands are not available';
// PostgreSQL takes no zero byte in text.
const clean = (text: string) => text.replaceAll('\0', '');

export function addControls(app: FastifyInstance, options: ControlOptions) {
  const { sites, commands, states, login, userOf, mayRead, sendingSite, onlySites, now } = options;
  const limited = rateLimit(options.maxCommands, now);

  // Reading is not enough, and neither is a house that is public: it takes a signed-in user with both groups.
  const mayCommand = (user: User | null, site: Site) =>
    user !== null && user.tenants.includes(site.tenant) && user.control.includes(site.tenant);
  const freshUntil = (user: User) => {
    const until = user.authAt === undefined ? 0 : user.authAt + FRESH_LOGIN_MS;
    return until > now() ? until : null;
  };

  /** Answers a refused attempt, and keeps a record of it if we know who it was. */
  const refuse = async (req: FastifyRequest<{ Params: { site: string } }>, reply: FastifyReply, status: number, why: string) => {
    const user = userOf(req);
    const id = req.params.site;
    req.log.warn({ site: id, user: user?.id, status, why }, 'command refused');
    if (user && commands) {
      const row: Omit<AuditRow, 'event'> = {
        at: now(), tenant: sites.find((s) => s.id === id)?.tenant ?? '', site: clean(id).slice(0, 64),
        userId: clean(user.id), userName: clean(user.name),
        what: clean(JSON.stringify(req.body ?? null)).slice(0, 200), reason: clean(why).slice(0, 300),
      };
      await commands.reject(row).catch((err) => req.log.error({ err, row }, 'refused command not recorded'));
    }
    return reply.code(status).send({ error: why });
  };

  app.get<{ Params: { site: string } }>('/api/v1/sites/:site/controls', async (req, reply) => {
    const site = sites.find((s) => s.id === req.params.site && mayRead(req, s));
    if (!site) return reply.code(404).send({ error: 'not found' });
    const user = userOf(req);
    const allowed = mayCommand(user, site);
    const held = states.get(site);
    let recent: Controls['recent'] = [];
    if (allowed && commands) {
      recent = await commands.recent(site.tenant, site.id, now()).catch((err) => {
        req.log.warn({ err }, 'commands could not be read');
        return [];
      });
    }
    return { ts: held?.ts ?? null, state: held?.state ?? null, allowed, freshUntil: allowed ? freshUntil(user!) : null, recent } satisfies Controls;
  });

  app.post<{ Params: { site: string } }>('/api/v1/sites/:site/commands', {
    // Who is asking is settled before the body is looked at.
    onRequest: async (req, reply) => {
      const user = userOf(req);
      // By user as well as by client: the address a request claims to come from can be made up.
      if (user && limited(user.id) > 0) return reply.code(429).header('retry-after', 60).send({ error: 'too many requests' });
      const site = sites.find((s) => s.id === req.params.site && mayRead(req, s));
      if (!site) return refuse(req, reply, 404, 'not found');
      if (login && !fromOurPage(req, login)) return refuse(req, reply, 403, 'cross-site request');
      if (!mayCommand(user, site)) return refuse(req, reply, 403, 'not allowed');
      if (freshUntil(user!) === null) return refuse(req, reply, 401, 'sign in again');
    },
    // A body that could not even be read is an attempt too.
    errorHandler: async (err, req: FastifyRequest<{ Params: { site: string } }>, reply) => {
      const { statusCode = 500, message } = err as { statusCode?: number; message: string };
      if (statusCode < 500) return refuse(req, reply, statusCode, message);
      throw err;
    },
  }, async (req, reply) => {
    const user = userOf(req)!;
    const site = sites.find((s) => s.id === req.params.site)!;
    const command = Command.safeParse(req.body);
    if (!command.success) return refuse(req, reply, 400, z.prettifyError(command.error));
    if (!commands) return refuse(req, reply, 503, UNAVAILABLE);
    const id = randomUUID();
    const sentAt = now();
    let sent: boolean;
    try {
      sent = await commands.send({
        id, tenant: site.tenant, site: site.id, command: command.data,
        by: { id: clean(user.id), name: clean(user.name) }, sentAt, expiresAt: sentAt + COMMAND_TTL_MS,
      });
    } catch (err) {
      req.log.error({ err }, 'command not stored');
      return refuse(req, reply, 503, UNAVAILABLE);
    }
    if (!sent) return refuse(req, reply, 409, 'one for this control is still open');
    req.log.info({ site: site.id, user: user.id, command: command.data, id }, 'command sent');
    return reply.code(202).send({ id });
  });

  /** For the two routes of a site's agent: 503 while there is no database to ask. */
  const stored = async <T>(req: FastifyRequest, reply: FastifyReply, use: (store: CommandStore) => Promise<T>) => {
    try {
      if (commands) return { value: await use(commands) };
    } catch (err) {
      req.log.warn({ err }, 'the command database failed');
    }
    reply.code(503).send({ error: UNAVAILABLE });
    return undefined;
  };

  // Asked every few seconds, so not logged. No HEAD: it would take the commands and throw them away.
  app.get('/api/v1/ingest/commands', { onRequest: onlySites, logLevel: 'warn', exposeHeadRoute: false }, async (req, reply) => {
    const site = sendingSite(req)!;
    const found = await stored(req, reply, (store) => store.collect(site.tenant, site.id, now()));
    return found ? ({ commands: found.value } satisfies PendingCommands) : reply;
  });

  app.post<{ Params: { id: string } }>('/api/v1/ingest/commands/:id/result', { onRequest: onlySites, bodyLimit: 4096 }, async (req, reply) => {
    const site = sendingSite(req)!;
    const body = CommandResult.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: z.prettifyError(body.error) });
    const id = z.uuid().safeParse(req.params.id).data;
    if (!id) return reply.code(404).send({ error: 'not found' });
    const { reason, before, after, outcome } = body.data;
    const result: CommandResult = {
      outcome, ...(reason !== undefined && { reason: clean(reason) }),
      before: typeof before === 'string' ? clean(before) : before, after: typeof after === 'string' ? clean(after) : after,
    };
    const found = await stored(req, reply, (store) => store.record(site.tenant, site.id, id, result, now()));
    if (!found) return reply;
    if (found.value === 'unknown') return reply.code(404).send({ error: 'not found' });
    if (found.value === 'conflict') return reply.code(409).send({ error: 'this command takes no such result' });
    return reply.code(204).send();
  });
}
