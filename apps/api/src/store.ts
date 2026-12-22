import type { ForecastDay, Point, Sample } from '@batteryflow/contract';

/** What the API needs from storage. Every call names the tenant. */
export interface Store {
  append(tenant: string, site: string, samples: Sample[]): { accepted: number; previousTs: number | null };
  latest(tenant: string, site: string): Sample | null;
  history(tenant: string, site: string, from: number, to: number, bucketMs: number): Point[];
  setForecast(tenant: string, site: string, days: ForecastDay[]): void;
  forecast(tenant: string, site: string): ForecastDay[];
}

interface Series {
  points: Point[]; // ascending by ts, no duplicates
  latest: Sample;
}

/** Holds a limited window in memory. A restart empties it, and sites refill it. */
export class MemoryStore implements Store {
  #series = new Map<string, Series>();
  #forecasts = new Map<string, ForecastDay[]>();
  #retentionMs: number;

  constructor(retentionMs: number) {
    this.#retentionMs = retentionMs;
  }

  append(tenant: string, site: string, samples: Sample[]) {
    const key = `${tenant}/${site}`;
    const series = this.#series.get(key);
    const previousTs = series?.latest.ts ?? null;

    const points = series?.points ?? [];
    const seen = new Set(points.map((p) => p.ts));
    let latest = series?.latest;
    let accepted = 0;
    let ordered = true;
    for (const sample of samples) {
      if (seen.has(sample.ts)) continue;
      seen.add(sample.ts);
      const { packs: _packs, ...point } = sample;
      if (points.length > 0 && sample.ts < points[points.length - 1]!.ts) ordered = false;
      points.push(point);
      accepted++;
      if (!latest || sample.ts > latest.ts) latest = sample;
    }
    if (!latest) return { accepted, previousTs };
    if (!ordered) points.sort((a, b) => a.ts - b.ts);

    const cutoff = latest.ts - this.#retentionMs;
    const keepFrom = points.findIndex((p) => p.ts >= cutoff);
    if (keepFrom > 0) points.splice(0, keepFrom);
    this.#series.set(key, { points, latest });
    return { accepted, previousTs };
  }

  setForecast(tenant: string, site: string, days: ForecastDay[]) {
    this.#forecasts.set(`${tenant}/${site}`, days);
  }

  forecast(tenant: string, site: string) {
    return this.#forecasts.get(`${tenant}/${site}`) ?? [];
  }

  latest(tenant: string, site: string) {
    return this.#series.get(`${tenant}/${site}`)?.latest ?? null;
  }

  history(tenant: string, site: string, from: number, to: number, bucketMs: number) {
    const buckets = new Map<number, Point[]>();
    for (const p of this.#series.get(`${tenant}/${site}`)?.points ?? []) {
      if (p.ts < from || p.ts > to) continue;
      const start = Math.floor(p.ts / bucketMs) * bucketMs;
      const bucket = buckets.get(start);
      if (bucket) bucket.push(p);
      else buckets.set(start, [p]);
    }
    return [...buckets].map(([ts, points]) => {
      const mean = (f: Exclude<keyof Point, 'ts' | 'evW'>) => points.reduce((sum, p) => sum + p[f], 0) / points.length;
      const ev = points.flatMap((p) => p.evW ?? []);
      return {
        ts, soc: mean('soc'), pvW: mean('pvW'), loadW: mean('loadW'), batteryW: mean('batteryW'), gridW: mean('gridW'),
        ...(ev.length > 0 && { evW: ev.reduce((sum, w) => sum + w, 0) / ev.length }),
      };
    });
  }
}
