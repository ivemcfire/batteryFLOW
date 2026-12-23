import { z } from 'zod';

// Which Home Assistant entity holds what. `scale` turns another unit or the opposite sign into the contract's.
const Reading = z.union([
  z.string().transform((entity) => ({ entity, scale: 1 })),
  z.object({ entity: z.string(), scale: z.number() }),
]);
export type Reading = z.infer<typeof Reading>;

/** What a pack shows on its own page. Read live only, so never from the history. */
const Details = z.object({
  temps: z.array(z.object({ name: z.string().min(1).max(16).optional(), reading: Reading })).default([]),
  /** One for each cell, in the pack's own order. */
  cells: z.array(Reading).max(32).default([]),
  remainingAh: Reading.optional(),
  cycles: Reading.optional(),
  /** An entity whose state says what the balancer does, such as `Idle` or `Charge balancing`, or is on or off. */
  balancing: z.string().optional(),
  balancingA: Reading.optional(),
  balancingPercent: Reading.optional(),
  /** An entity that is on or off. */
  heating: z.string().optional(),
});

/** The entity of a car charger, or 0 for a charger that has none yet: it is reported, and as not charging. */
const Charger = z.union([z.literal(0), Reading]);

export const Config = z.object({
  homeAssistantUrl: z.url(),
  site: z.object({ soc: Reading, pvW: Reading, loadW: Reading, batteryW: Reading, gridW: Reading, evW: Charger.optional() }),
  packs: z
    .array(z.object({
      id: z.string(),
      soc: Reading, capacityAh: Reading, voltage: Reading, current: Reading, tempC: Reading,
      cellMinV: Reading.optional(), cellMaxV: Reading.optional(),
      details: Details.optional(),
    }))
    .default([]),
  /** An entity with a daily `forecast` attribute. */
  forecast: z.string().optional(),
});
export type Config = z.infer<typeof Config>;

/** Everything a sample is made of. The details of the packs are not part of it. */
export function entitiesOf({ site, packs }: Config) {
  const readings = [...Object.values(site), ...packs.flatMap(({ id: _id, details: _details, ...fields }) => Object.values(fields))];
  return [...new Set(readings.flatMap((r) => (r ? r.entity : [])))];
}
