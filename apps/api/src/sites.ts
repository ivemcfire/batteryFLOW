import { createHash } from 'node:crypto';
import { z } from 'zod';

const slug = z.string().regex(/^[a-z0-9-]{1,32}$/);
const Site = z.object({
  tenant: slug,
  id: slug,
  name: z.string().min(1),
  simulated: z.boolean().default(false),
  keySha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type Site = z.infer<typeof Site>;

export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');

export function parseSites(json: string): Site[] {
  const sites = z.array(Site).parse(JSON.parse(json));
  const ids = new Set(sites.map((s) => `${s.tenant}/${s.id}`));
  const keys = new Set(sites.map((s) => s.keySha256));
  if (ids.size !== sites.length) throw new Error('duplicate site');
  if (keys.size !== sites.length) throw new Error('two sites share a key');
  return sites;
}
