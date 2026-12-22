import { z } from 'zod';

// The one definition of what a site sends and what a client reads.
// Signs: batteryW > 0 is charging, gridW > 0 is importing.

export const Pack = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,32}$/),
  soc: z.number().min(0).max(100),
  capacityAh: z.number().positive(),
  voltage: z.number().min(0).max(100),
  current: z.number(),
  tempC: z.number().min(-50).max(120),
  cellMinV: z.number().min(0).max(5),
  cellMaxV: z.number().min(0).max(5),
});
export type Pack = z.infer<typeof Pack>;

export const Sample = z.object({
  ts: z.number().int().positive(), // Unix milliseconds
  soc: z.number().min(0).max(100),
  pvW: z.number().min(0),
  loadW: z.number().min(0),
  batteryW: z.number(),
  gridW: z.number(),
  packs: z.array(Pack).max(32),
});
export type Sample = z.infer<typeof Sample>;

export const MAX_BATCH = 500;
export const IngestRequest = z.object({ samples: z.array(Sample).min(1).max(MAX_BATCH) });
export type IngestRequest = z.infer<typeof IngestRequest>;

/** `previousTs` is the newest sample held before this request. The sender uses it to find and fill gaps. */
export interface IngestResponse {
  accepted: number;
  previousTs: number | null;
}

export interface Point {
  ts: number;
  soc: number;
  pvW: number;
  loadW: number;
  batteryW: number;
  gridW: number;
}

export interface SiteSummary {
  id: string;
  name: string;
  simulated: boolean;
}
