import { z } from 'zod';
import { ControlState } from './control.ts';
import type { Flow } from './flow.ts';

export * from './control.ts';

// The one definition of what a site sends and what a client reads.
// Signs: batteryW > 0 is charging, gridW > 0 is importing.
// loadW is everything the house uses, so it already contains evW.

export const Pack = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,32}$/),
  soc: z.number().min(0).max(100),
  capacityAh: z.number().positive(),
  voltage: z.number().min(0).max(100),
  current: z.number(),
  tempC: z.number().min(-50).max(120),
  // Left out by a pack that does not tell its cells apart.
  cellMinV: z.number().min(0).max(5).optional(),
  cellMaxV: z.number().min(0).max(5).optional(),
});
export type Pack = z.infer<typeof Pack>;

export const Sample = z.object({
  ts: z.number().int().positive(), // Unix milliseconds
  soc: z.number().min(0).max(100),
  pvW: z.number().min(0),
  loadW: z.number().min(0),
  batteryW: z.number(),
  gridW: z.number(),
  evW: z.number().min(0).optional(), // left out by a site without a car charger, 0 when it is not charging
  packs: z.array(Pack).max(32),
});
export type Sample = z.infer<typeof Sample>;

export const ForecastDay = z.object({
  date: z.iso.date(), // in the site's own time zone
  condition: z.enum(['sunny', 'partly-cloudy', 'cloudy', 'rain', 'snow']),
  highC: z.number().min(-60).max(60),
  lowC: z.number().min(-60).max(60),
  rainMm: z.number().min(0).max(1000),
});
export type ForecastDay = z.infer<typeof ForecastDay>;

/** What a pack can tell beyond its `Pack`. Only the newest is held, and whatever is missing is left out. */
export const PackDetails = z.object({
  id: Pack.shape.id,
  temps: z.array(z.object({ name: z.string().min(1).max(16).optional(), c: Pack.shape.tempC })).max(16),
  cells: z.array(z.number().min(0).max(5).nullable()).max(32), // in the pack's own order, null for one that is not known
  remainingAh: z.number().min(0).optional(),
  cycles: z.number().min(0).optional(),
  balancing: z.object({
    on: z.boolean(),
    currentA: z.number().optional(),
    percent: z.number().min(0).max(100).optional(),
  }).optional(),
  heating: z.boolean().optional(),
});
export type PackDetails = z.infer<typeof PackDetails>;

export const MAX_BATCH = 500;
export const IngestRequest = z.object({
  samples: z.array(Sample).min(1).max(MAX_BATCH),
  forecast: z.array(ForecastDay).max(14).optional(), // replaces the one held before
  packs: z.array(PackDetails).max(32).optional(), // as of the newest sample sent along
  controls: ControlState.optional(), // the same
});
export type IngestRequest = z.infer<typeof IngestRequest>;

/** The newest sample held for the asking site. The sender fills everything after it, oldest first. */
export interface Newest {
  ts: number | null;
}

/** The first sample held for the asking site, for a sender that fills in what came before it. */
export interface Oldest {
  ts: number | null;
}

export interface Point {
  ts: number;
  soc: number;
  pvW: number;
  loadW: number;
  batteryW: number;
  gridW: number;
  evW?: number;
}

/** kWh per flow since a moment. `since` is the first reading counted, null when there are none. */
export interface Energy {
  since: number | null;
  kwh: Record<Flow, number>;
}

/** Energy to and from the grid in one period, and what it was worth in the currency of the site. */
export interface PeriodCosts {
  importedKwh: number;
  exportedKwh: number;
  /** Null for a site without a tariff. `solar` and `stored` (grid energy kept in the battery) add up to `saved`. */
  money: { cost: number; income: number; solar: number; stored: number; saved: number } | null;
}

export interface Costs {
  currency: string | null;
  /** The first reading there is, null when there are none. */
  since: number | null;
  /** In the order they were asked for. */
  periods: PeriodCosts[];
}

/** The newest details of every pack. `ts` is null while there are none. */
export interface Packs {
  ts: number | null;
  packs: PackDetails[];
}

/** Who the page is talking for. */
export interface Me {
  loginEnabled: boolean;
  user: { name: string } | null;
}

export interface SiteSummary {
  id: string;
  name: string;
  simulated: boolean;
}
