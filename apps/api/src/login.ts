import { FRESH_LOGIN_MS, type Me } from '@batteryflow/contract';
import secureSession, { type Session } from '@fastify/secure-session';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as oidc from 'openid-client';
import { z } from 'zod';
import { isLoopback, type LoginConfig } from './login-config.ts';
import { slug } from './sites.ts';

const SESSION_S = 12 * 3600;
const ATTEMPT_S = 10 * 60;
const CALLBACK = '/api/v1/auth/callback';
const CLOCK_SKEW_MS = 60_000; // between the provider's clock and ours
const GROUP = /^batteryflow:(.+)$/;
// Lets its members send commands. The colon keeps it from ever being read as a tenant.
const CONTROL_GROUP = /^batteryflow:([^:]+):control$/;

// `control` and `authAt` came later: a cookie from before has neither and still reads.
const User = z.object({
  id: z.string(), name: z.string(), tenants: z.array(z.string()), expiresAt: z.number(),
  control: z.array(z.string()).default([]),
  authAt: z.number().optional(), // when the password was last given, if the provider said so
});
export type User = z.infer<typeof User>;
const Attempt = z.object({
  verifier: z.string(), state: z.string(), nonce: z.string(), expiresAt: z.number(), fresh: z.boolean().default(false),
});

declare module 'fastify' {
  interface FastifyRequest {
    /** What the callback needs to finish the login that this browser started. */
    attempt: Session;
  }
}
declare module '@fastify/secure-session' {
  interface SessionData {
    user: User;
    login: z.infer<typeof Attempt>;
  }
}

/** Adds the login routes, and returns who is asking. Without a configuration that is always nobody. */
export function addLogin(app: FastifyInstance, login: LoginConfig | undefined, now: () => number) {
  const userOf = (req: FastifyRequest): User | null => (login ? unexpired(User, req.session.get('user')) : null);
  const unexpired = <T extends { expiresAt: number }>(schema: z.ZodType<T>, value: unknown) => {
    const held = schema.safeParse(value).data;
    return held && held.expiresAt > now() ? held : null;
  };

  app.get('/api/v1/me', async (req): Promise<Me> => {
    const user = userOf(req);
    return { loginEnabled: login !== undefined, user: user && { name: user.name } };
  });
  if (!login) return userOf;

  const cookie = (maxAge: number) => ({ path: '/', httpOnly: true, secure: true, sameSite: 'lax', maxAge }) as const;
  app.register(secureSession, [
    { sessionName: 'session', cookieName: '__Host-session', key: login.sessionKey, expiry: SESSION_S, cookie: cookie(SESSION_S) },
    { sessionName: 'attempt', cookieName: '__Host-login', key: login.attemptKey, expiry: ATTEMPT_S, cookie: cookie(ATTEMPT_S) },
  ]);

  // What a reader gets depends on the cookie, so nothing in between may keep a copy.
  app.addHook('onSend', async (req, reply) => {
    if (req.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
  });

  // Kept once found. A provider that is down must not stop the API, so a failure is retried at the next login.
  let found: Promise<oidc.Configuration> | undefined;
  const provider = () => {
    found ??= oidc.discovery(login.issuer, login.clientId, login.clientSecret, undefined, {
      timeout: 5,
      ...(login.internalUrl && { [oidc.customFetch]: inside(login.issuer, login.internalUrl) }),
      // The library checks ID token signatures only when asked to.
      execute: [oidc.enableNonRepudiationChecks, ...(isLoopback(login.issuer) ? [oidc.allowInsecureRequests] : [])],
    }).catch((err) => {
      found = undefined;
      throw err;
    });
    return found;
  };
  provider().catch((err) => app.log.warn(reason(err), 'identity provider not reachable, will retry at the next login'));

  app.get<{ Querystring: { fresh?: unknown } }>('/api/v1/auth/login', async (req, reply) => {
    let config: oidc.Configuration;
    try {
      config = await provider();
    } catch (err) {
      req.log.warn(reason(err), 'identity provider not reachable');
      return page(reply, 503, 'Signing in is not possible right now. Please try again in a minute.');
    }
    const attempt = { verifier: oidc.randomPKCECodeVerifier(), state: oidc.randomState(), nonce: oidc.randomNonce() };
    // Asks for the password again, for commands. Where it leads afterwards is fixed below, never taken from here.
    const fresh = req.query.fresh === '1';
    req.attempt.set('login', { ...attempt, fresh, expiresAt: now() + ATTEMPT_S * 1000 });
    return reply.redirect(oidc.buildAuthorizationUrl(config, {
      redirect_uri: new URL(CALLBACK, login.publicUrl).href,
      scope: 'openid profile',
      code_challenge: await oidc.calculatePKCECodeChallenge(attempt.verifier),
      code_challenge_method: 'S256',
      state: attempt.state,
      nonce: attempt.nonce,
      // Not 0: Authentik then asks only the first time in a session, and later ones never become fresh.
      ...(fresh && { prompt: 'login', max_age: '60' }),
    }).href);
  });

  // Not logged as a request: the address holds the authorization code.
  app.get(CALLBACK, { logLevel: 'warn' }, async (req, reply) => {
    const attempt = unexpired(Attempt, req.attempt.get('login'));
    req.attempt.delete(); // one try each
    try {
      if (!attempt) throw new Error('no login was started in this browser, or it took too long');
      const url = new URL(CALLBACK, login.publicUrl);
      url.search = new URL(req.url, login.publicUrl).search;
      const tokens = await oidc.authorizationCodeGrant(await provider(), url, {
        pkceCodeVerifier: attempt.verifier,
        expectedState: attempt.state,
        expectedNonce: attempt.nonce,
      });
      const claims = tokens.claims()!;
      const authAt = signedInAt(claims, now());
      // Signed in all the same, to read. Commands stay closed.
      if (attempt.fresh && !(authAt !== undefined && authAt + FRESH_LOGIN_MS > now())) {
        req.log.warn({ authTime: claims.auth_time }, 'the provider did not show that the password was given again');
      }
      req.session.set('user', { ...userFrom(claims), authAt, expiresAt: now() + SESSION_S * 1000 });
    } catch (err) {
      req.log.warn(reason(err), 'sign-in refused');
      return page(reply, 401, 'Signing in did not work.');
    }
    return reply.redirect(attempt!.fresh ? '/#controls' : '/');
  });

  app.post('/api/v1/auth/logout', async (req, reply) => {
    if (!fromOurPage(req, login)) return reply.code(403).send({ error: 'cross-site request' });
    req.session.delete();
    return reply.code(204).send();
  });

  return userOf;
}

/** Whether our own page sent this. Browsers set these headers themselves, so another site cannot fake them. */
export function fromOurPage(req: FastifyRequest, login: LoginConfig) {
  const from = req.headers['sec-fetch-site'];
  return from !== undefined ? from === 'same-origin' : req.headers.origin === login.publicUrl.origin;
}

/** The `auth_time` claim in milliseconds. One that is missing or in the future proves nothing. */
function signedInAt(claims: oidc.IDToken, now: number) {
  const at = typeof claims.auth_time === 'number' ? claims.auth_time * 1000 : NaN;
  return at <= now + CLOCK_SKEW_MS ? Math.min(at, now) : undefined;
}

/**
 * Sends requests for the issuer to its address inside the cluster, so they need not go out and back in through
 * whatever guards the public one. The provider still hears its public name, and answers as that issuer.
 */
const inside = (issuer: URL, internal: URL): oidc.CustomFetch => (address, options) => {
  const url = new URL(address);
  if (url.origin !== issuer.origin) throw new Error(`the provider named an address elsewhere: ${url.origin}`);
  const headers = { ...options.headers, 'x-forwarded-host': issuer.host, 'x-forwarded-proto': issuer.protocol.slice(0, -1) };
  return fetch(new URL(url.pathname + url.search, internal), { ...options, headers } as RequestInit);
};

/** The only place where rights come from: groups in an ID token that has been verified. */
function userFrom(claims: oidc.IDToken): Omit<User, 'expiresAt' | 'authAt'> {
  const groups = Array.isArray(claims.groups) ? claims.groups : [];
  const named = (pattern: RegExp) =>
    [...new Set(groups.flatMap((g) => slug.safeParse(typeof g === 'string' && pattern.exec(g)?.[1]).data ?? []))];
  const name = [claims.name, claims.preferred_username].find((n) => typeof n === 'string' && n !== '') as string | undefined;
  return { id: claims.sub, name: (name ?? claims.sub).slice(0, 100), tenants: named(GROUP), control: named(CONTROL_GROUP) };
}

// Not the whole error: it can carry the token.
const reason = (err: unknown) => {
  const { message, code, cause } = err as { message?: string; code?: string; cause?: { code?: string } };
  return { reason: message, code: code ?? cause?.code };
};

/** For the two addresses that a person opens rather than the page's own code. */
const page = (reply: FastifyReply, status: number, text: string) =>
  reply.code(status).type('text/html; charset=utf-8')
    .send(`<!doctype html><meta name="viewport" content="width=device-width"><title>batteryFLOW</title><p>${text} <a href="/">Back to batteryFLOW</a></p>`);
