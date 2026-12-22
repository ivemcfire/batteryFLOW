import type { Me } from '@batteryflow/contract';
import secureSession, { type Session } from '@fastify/secure-session';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as oidc from 'openid-client';
import { z } from 'zod';
import { isLoopback, type LoginConfig } from './login-config.ts';
import { slug } from './sites.ts';

const SESSION_S = 12 * 3600;
const ATTEMPT_S = 10 * 60;
const CALLBACK = '/api/v1/auth/callback';
const GROUP = /^batteryflow:(.+)$/;

const User = z.object({ id: z.string(), name: z.string(), tenants: z.array(z.string()), expiresAt: z.number() });
type User = z.infer<typeof User>;
const Attempt = z.object({ verifier: z.string(), state: z.string(), nonce: z.string(), expiresAt: z.number() });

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

  app.get('/api/v1/auth/login', async (req, reply) => {
    let config: oidc.Configuration;
    try {
      config = await provider();
    } catch (err) {
      req.log.warn(reason(err), 'identity provider not reachable');
      return page(reply, 503, 'Signing in is not possible right now. Please try again in a minute.');
    }
    const attempt = { verifier: oidc.randomPKCECodeVerifier(), state: oidc.randomState(), nonce: oidc.randomNonce() };
    req.attempt.set('login', { ...attempt, expiresAt: now() + ATTEMPT_S * 1000 });
    return reply.redirect(oidc.buildAuthorizationUrl(config, {
      redirect_uri: new URL(CALLBACK, login.publicUrl).href,
      scope: 'openid profile',
      code_challenge: await oidc.calculatePKCECodeChallenge(attempt.verifier),
      code_challenge_method: 'S256',
      state: attempt.state,
      nonce: attempt.nonce,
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
      req.session.set('user', { ...userFrom(tokens.claims()!), expiresAt: now() + SESSION_S * 1000 });
    } catch (err) {
      req.log.warn(reason(err), 'sign-in refused');
      return page(reply, 401, 'Signing in did not work.');
    }
    return reply.redirect('/');
  });

  app.post('/api/v1/auth/logout', async (req, reply) => {
    // Browsers set these themselves, so another site cannot fake them to sign someone out.
    const from = req.headers['sec-fetch-site'];
    const ours = from !== undefined ? from === 'same-origin' : req.headers.origin === login.publicUrl.origin;
    if (!ours) return reply.code(403).send({ error: 'cross-site request' });
    req.session.delete();
    return reply.code(204).send();
  });

  return userOf;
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

/** The only place where tenants come from: groups in an ID token that has been verified. */
function userFrom(claims: oidc.IDToken): Omit<User, 'expiresAt'> {
  const groups = Array.isArray(claims.groups) ? claims.groups : [];
  const tenants = groups.flatMap((g) => slug.safeParse(typeof g === 'string' && GROUP.exec(g)?.[1]).data ?? []);
  const name = [claims.name, claims.preferred_username].find((n) => typeof n === 'string' && n !== '') as string | undefined;
  return { id: claims.sub, name: (name ?? claims.sub).slice(0, 100), tenants: [...new Set(tenants)] };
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
