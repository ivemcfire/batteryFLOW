import type { FastifyRequest } from 'fastify';
import { isIP } from 'node:net';

const WINDOW_MS = 60_000;
const MAX_CLIENTS = 10_000;

/** Counts requests per client and minute. Returns the seconds to wait, or 0 when the request may pass. */
export function rateLimit(max: number, now: () => number) {
  const clients = new Map<string, { count: number; ends: number }>();
  return (client: string) => {
    let seen = clients.get(client);
    if (!seen || seen.ends <= now()) {
      seen = { count: 0, ends: now() + WINDOW_MS };
      clients.delete(client); // so that the map stays in order of age
      clients.set(client, seen);
      if (clients.size > MAX_CLIENTS) clients.delete(clients.keys().next().value!);
    }
    return ++seen.count > max ? Math.ceil((seen.ends - now()) / 1000) : 0;
  };
}

/**
 * The address a request came from. Someone on the local network can invent the first header and so dodge the
 * limit. That is accepted: it opens no data, and the database has its own guard.
 */
export function clientOf(req: FastifyRequest) {
  const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)!.trim(); // added by the nearest proxy
  const address = [String(req.headers['cf-connecting-ip']), forwarded].find((a) => isIP(a)) ?? req.ip;
  if (isIP(address) !== 6 || address.includes('.')) return address;
  // One IPv6 customer holds at least a /64, so that counts as one client.
  const [head, tail] = address.split('::').map((part) => part.split(':').filter(Boolean));
  const zeros = Array<string>(8 - head!.length - (tail?.length ?? 0)).fill('0');
  return [...head!, ...zeros, ...(tail ?? [])].slice(0, 4).join(':');
}
