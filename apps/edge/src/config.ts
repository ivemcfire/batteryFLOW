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

/** An entity of one kind only, so that a slip in the config never points a command at a switch or the inverter. */
const entity = (domain: string) => z.string().regex(new RegExp(`^${domain}\\.[a-z0-9_]+$`), `must be an ${domain} entity`);
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

// The widest a site goes, whatever the platform thinks is valid. A config can only narrow these.
const FINISH_BY = { min: '07:00', max: '12:59' };
const NIGHT_TARGET = { min: 50, max: 90, step: 5 };
const PER_HOUR = 10;

const finishBy = clock.refine((t) => t >= FINISH_BY.min && t <= FINISH_BY.max, `must be from ${FINISH_BY.min} to ${FINISH_BY.max}`);
const percent = z.number().int().min(NIGHT_TARGET.min).max(NIGHT_TARGET.max);

const Limits = z.strictObject({
  finishBy: z.strictObject({ min: finishBy, max: finishBy }).default(FINISH_BY),
  nightTarget: z.strictObject({ min: percent, max: percent, step: z.number().int().positive().multipleOf(NIGHT_TARGET.step) })
    .default(NIGHT_TARGET),
  commandsPerHour: z.number().int().min(0).max(PER_HOUR).default(PER_HOUR),
});

/** Remote control. Without this block the agent only reads. */
const ControlsConfig = z.strictObject({
  enabled: entity('input_boolean'), // the house's own switch, never written
  chargeFull: entity('input_boolean'),
  chargeFullUntil: entity('input_datetime'), // never written
  finishBy: entity('input_datetime'), // a time without a date
  nightTarget: entity('input_number'),
  reason: entity('input_text'), // where the house says why it refused, never written
  timeZone: z.string().max(64).refine((timeZone) => {
    try {
      return Boolean(new Intl.DateTimeFormat('en', { timeZone }));
    } catch {
      return false;
    }
  }, 'is not a time zone'),
  nightWindow: z.strictObject({ from: clock, to: clock }),
  limits: Limits.prefault({}),
}).refine((c) => {
  const entities = [c.enabled, c.chargeFull, c.chargeFullUntil, c.finishBy, c.nightTarget, c.reason];
  return new Set(entities).size === entities.length;
}, 'each entity of the controls must be a different one');
export type ControlsConfig = z.infer<typeof ControlsConfig>;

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
  controls: ControlsConfig.optional(),
});
export type Config = z.infer<typeof Config>;

/** Everything a sample is made of. The details of the packs are not part of it. */
export function entitiesOf({ site, packs }: Config) {
  const readings = [...Object.values(site), ...packs.flatMap(({ id: _id, details: _details, ...fields }) => Object.values(fields))];
  return [...new Set(readings.flatMap((r) => (r ? r.entity : [])))];
}
