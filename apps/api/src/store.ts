import type { Energy, Point, Sample } from '@batteryflow/contract';
import { FLOWS, flowPowers, type Flow } from '@batteryflow/contract/flow';

/** Energy is added up from averages over this long. An unfinished one is not counted yet. */
export const ENERGY_STEP_MS = 5 * 60_000;

/** What the API needs from storage. Every call names the tenant. */
export interface Store {
  /** Samples arrive oldest first. Storing one twice changes nothing. */
  append(tenant: string, site: string, samples: Sample[]): Promise<void>;
  latest(tenant: string, site: string): Promise<Sample | null>;
  /** The latest sample, if that takes no query. */
  known(tenant: string, site: string): Sample | undefined;
  /** Averages over `stepMs`, each stamped with the end of its stretch. */
  history(tenant: string, site: string, from: number, to: number, stepMs: number): Promise<Point[]>;
  energy(tenant: string, site: string, from: number, to: number): Promise<Energy>;
}

/** Holds a limited window in memory. For tests and for running without a database. */
export class MemoryStore implements Store {
  #sites = new Map<string, Map<number, Sample>>();
  #retentionMs: number;

  constructor(retentionMs: number) {
    this.#retentionMs = retentionMs;
  }

  #samples(tenant: string, site: string) {
    return [...(this.#sites.get(`${tenant}/${site}`)?.values() ?? [])].sort((a, b) => a.ts - b.ts);
  }

  async append(tenant: string, site: string, samples: Sample[]) {
    const key = `${tenant}/${site}`;
    const held = this.#sites.get(key) ?? new Map<number, Sample>();
    this.#sites.set(key, held);
    for (const s of samples) held.set(s.ts, s);
    const newest = Math.max(...held.keys());
    for (const ts of held.keys()) if (ts < newest - this.#retentionMs) held.delete(ts);
  }

  async latest(tenant: string, site: string) {
    return this.known(tenant, site) ?? null;
  }

  known(tenant: string, site: string) {
    return this.#samples(tenant, site).at(-1);
  }

  async history(tenant: string, site: string, from: number, to: number, stepMs: number) {
    const samples = this.#samples(tenant, site).filter((s) => s.ts > from && s.ts <= to);
    const steps = Map.groupBy(samples, (s) => to - Math.floor((to - s.ts) / stepMs) * stepMs);
    return [...steps].map(([ts, group]): Point => {
      const ev = group.flatMap((s) => s.evW ?? []);
      return {
        ts,
        soc: mean(group.map((s) => s.soc)),
        pvW: mean(group.map((s) => s.pvW)),
        loadW: mean(group.map((s) => s.loadW)),
        batteryW: mean(group.map((s) => s.batteryW)),
        gridW: mean(group.map((s) => s.gridW)),
        ...(ev.length > 0 && { evW: mean(ev) }),
      };
    });
  }

  async energy(tenant: string, site: string, from: number, to: number) {
    const end = Math.floor(to / ENERGY_STEP_MS) * ENERGY_STEP_MS;
    const samples = this.#samples(tenant, site).filter((s) => s.ts > from && s.ts <= end);
    const kwh = noEnergy();
    for (const group of Map.groupBy(samples, (s) => Math.ceil(s.ts / ENERGY_STEP_MS)).values()) {
      const powers = group.map(flowPowers);
      for (const flow of FLOWS) kwh[flow] += (mean(powers.map((p) => p[flow])) * ENERGY_STEP_MS) / 3.6e9;
    }
    return { since: samples[0]?.ts ?? null, kwh };
  }
}

export const noEnergy = () => Object.fromEntries(FLOWS.map((f) => [f, 0])) as Record<Flow, number>;
const mean = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;
