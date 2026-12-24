import type { FastifyInstance, InjectOptions } from 'fastify';
import { expect } from 'vitest';
import type { Site } from '../src/sites.ts';
import type { startProvider } from './fake-provider.ts';

/** One browser: keeps its cookies the way a real one does. */
export function newBrowser(app: FastifyInstance, provider: Awaited<ReturnType<typeof startProvider>>) {
  const cookies = new Map<string, string>();
  const send = async (options: InjectOptions) => {
    const cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await app.inject({ ...options, headers: { ...options.headers, ...(cookie && { cookie }) } });
    for (const c of res.cookies) if (c.value) cookies.set(c.name, encodeURIComponent(c.value)); else cookies.delete(c.name);
    return res;
  };
  const get = (url: string, headers = {}) => send({ method: 'GET', url, headers });
  /** Goes to the provider and comes back with the address of the callback, not opened yet. */
  const authorize = async (query = '') => {
    const start = await get(`/api/v1/auth/login${query}`);
    expect(start.statusCode).toBe(302);
    const back = await fetch((start.headers.location as string).replace(provider.issuer, provider.url), { redirect: 'manual' });
    expect(back.status).toBe(302);
    return new URL(back.headers.get('location')!);
  };
  const open = (url: URL) => get(url.pathname + url.search);
  const signIn = async (query = '') => open(await authorize(query));
  const sites = async () => (await get('/api/v1/sites')).json().map((s: Site) => s.id);
  const me = async () => (await get('/api/v1/me')).json().user;
  return { cookies, send, get, authorize, open, signIn, sites, me };
}
