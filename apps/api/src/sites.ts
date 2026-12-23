import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Tariff } from './tariff.ts';

export const slug = z.string().regex(/^[a-z0-9-]{1,32}$/);
const Site = z.object({
  tenant: slug,
  id: slug,
  name: z.string().min(1),
  simulated: z.boolean().default(false),
  keySha256: z.string().regex(/^[0-9a-f]{64}$/),
  tariff: Tariff.optional(), // without one the page shows energy and no money
});
export type Site = z.infer<typeof Site>;

export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');

export function parseSites(json: string): Site[] {
  const sites = z.array(Site).parse(JSON.parse(json));
  const keys = new Set(sites.map((s) => s.keySha256));
  if (new Set(sites.map((s) => s.id)).size !== sites.length) throw new Error('two sites share an id');
  if (keys.size !== sites.length) throw new Error('two sites share a key');
  return sites;
}
