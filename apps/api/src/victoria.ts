import { Sample, type Pack, type Point } from '@batteryflow/contract';
import { FLOWS, flowPowers, type Flow } from '@batteryflow/contract/flow';
import { ENERGY_STEP_MS, noEnergy, RETENTION_MS, type Store, type TakeStep } from './store.ts';

// Field in the contract -> metric name. One time series per site, and per pack for the second list.
const SITE = {
  soc: 'batteryflow_soc_percent',
  pvW: 'batteryflow_pv_watts',
  loadW: 'batteryflow_load_watts',
  batteryW: 'batteryflow_battery_watts',
  gridW: 'batteryflow_grid_watts',
  evW: 'batteryflow_ev_watts',
} as const;
const PACK = {
  soc: 'batteryflow_pack_soc_percent',
  capacityAh: 'batteryflow_pack_capacity_ah',
  voltage: 'batteryflow_pack_volts',
  current: 'batteryflow_pack_amps',
  tempC: 'batteryflow_pack_celsius',
  cellMinV: 'batteryflow_pack_cell_min_volts',
  cellMaxV: 'batteryflow_pack_cell_max_volts',
} as const;
const FLOW = 'batteryflow_flow_watts';

type SiteField = keyof typeof SITE;
type PackField = keyof typeof PACK;
const keys = <T extends object>(o: T) => Object.keys(o) as (keyof T)[];

/** How far back to look for a site that has gone quiet. */
const QUIET = '30d';
/** A whole number of energy steps. */
const PIECE_MS = 30 * 86_400_000;

interface Series {
  metric: Record<string, string>;
  value?: [number, string];
  values?: [number, string][];
}

/**
 * Keeps telemetry in VictoriaMetrics, which has no idea of tenants: every write and every query here
 * carries the tenant and site as labels, and nothing else may reach the database.
 */
export class VictoriaStore implements Store {
  #url: string;
  #latest = new Map<string, Sample>();

  constructor(url: string) {
    this.#url = url;
  }

  async append(tenant: string, site: string, samples: Sample[]) {
    const series = new Map<string, { metric: Record<string, string>; values: number[]; timestamps: number[] }>();
    const add = (ts: number, value: number, name: string, labels: Record<string, string> = {}) => {
      const metric = { __name__: name, tenant, site, ...labels };
      const key = `${name}/${Object.values(labels)}`;
      let s = series.get(key);
      if (!s) series.set(key, (s = { metric, values: [], timestamps: [] }));
      s.values.push(value);
      s.timestamps.push(ts);
    };
    for (const s of samples) {
      for (const field of keys(SITE)) if (s[field] !== undefined) add(s.ts, s[field], SITE[field]);
      for (const p of s.packs) {
        for (const field of keys(PACK)) if (p[field] !== undefined) add(s.ts, p[field], PACK[field], { pack: p.id });
      }
      const powers = flowPowers(s);
      for (const flow of FLOWS) add(s.ts, powers[flow], FLOW, { flow });
    }
    await this.#call('/api/v1/import', [...series.values()].map((s) => JSON.stringify(s)).join('\n'));

    const key = `${tenant}/${site}`;
    const last = samples.at(-1)!;
    if (last.ts >= (this.#latest.get(key)?.ts ?? 0)) this.#latest.set(key, last);
  }

  known(tenant: string, site: string) {
    return this.#latest.get(`${tenant}/${site}`);
  }

  /** From memory, or put together from the database after a restart. */
  async latest(tenant: string, site: string) {
    const key = `${tenant}/${site}`;
    const known = this.#latest.get(key);
    if (known) return known;

    const at = Date.now();
    const [time] = await this.#query(`tlast_over_time(${select(tenant, site, SITE.soc)}[${QUIET}])`, at);
    if (!time) return null;
    const ts = Math.round(Number(time.value![1]) * 1000);
    // Only what arrived with that sample, so a removed pack or charger does not come back.
    const rows = await this.#query(
      `last_over_time(${select(tenant, site, [...Object.values(SITE), ...Object.values(PACK)])}[1s]) keep_metric_names`, ts);

    const sample: Record<string, unknown> = { ts };
    const packs = new Map<string, Record<string, unknown>>();
    for (const { metric, value } of rows) {
      const { __name__: name, pack: id } = metric;
      const number = Number(value![1]);
      if (id === undefined) {
        sample[keys(SITE).find((f) => SITE[f] === name)!] = number;
      } else {
        const pack = packs.get(id) ?? { id };
        packs.set(id, pack);
        pack[keys(PACK).find((f) => PACK[f] === name)!] = number;
      }
    }
    sample.packs = ([...packs.values()] as Pack[]).sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
    const found = Sample.parse(sample);
    // A sample may have arrived while this was being looked up.
    if (!this.#latest.has(key)) this.#latest.set(key, found);
    return this.#latest.get(key)!;
  }

  async oldest(tenant: string, site: string) {
    const [first] = await this.#query(`tfirst_over_time(${select(tenant, site, SITE.soc)}[${RETENTION_MS}ms])`, Date.now());
    return first ? Math.round(Number(first.value![1]) * 1000) : null;
  }

  async history(tenant: string, site: string, from: number, to: number, stepMs: number) {
    const steps = Math.floor((to - from) / stepMs) - 1;
    const rows = await this.#call<Series[]>('/api/v1/query_range', new URLSearchParams({
      query: `avg_over_time(${select(tenant, site, Object.values(SITE))}[${stepMs}ms]) keep_metric_names`,
      start: seconds(to - steps * stepMs),
      end: seconds(to),
      step: `${stepMs}ms`,
      nocache: '1', // the cache would shift the steps
      latency_offset: '1ms',
    }));
    const points = new Map<number, Partial<Point>>();
    for (const { metric, values } of rows) {
      const field: SiteField = keys(SITE).find((f) => SITE[f] === metric.__name__)!;
      for (const [time, value] of values!) {
        const ts = Math.round(time * 1000);
        const point = points.get(ts) ?? { ts };
        points.set(ts, point);
        point[field] = Number(value);
      }
    }
    return ([...points.values()] as Point[]).sort((a, b) => a.ts - b.ts);
  }

  async energy(tenant: string, site: string, from: number, to: number) {
    const end = Math.floor(to / ENERGY_STEP_MS) * ENERGY_STEP_MS;
    const kwh = noEnergy();
    if (end - from < ENERGY_STEP_MS) return { since: null, kwh };
    const step = `${ENERGY_STEP_MS}ms`;
    const [first] = await this.#query(`tfirst_over_time(${select(tenant, site, SITE.soc)}[${end - from}ms])`, end);
    // In pieces and one at a time: a whole year at once needs more memory than the database gets.
    for (let to = end; to > from; to -= PIECE_MS) {
      const range = `${Math.min(PIECE_MS, to - from)}ms`;
      const rows = await this.#query(`sum_over_time(avg_over_time(${select(tenant, site, FLOW)}[${step}])[${range}:${step}])`, to);
      for (const { metric, value } of rows) kwh[metric.flow as Flow] += (Number(value![1]) * ENERGY_STEP_MS) / 3.6e9;
    }
    return { since: first ? Math.round(Number(first.value![1]) * 1000) : null, kwh };
  }

  async steps(tenant: string, site: string, from: number, to: number, flows: readonly Flow[], take: TakeStep) {
    const step = `${ENERGY_STEP_MS}ms`;
    const rows = await this.#call<Series[]>('/api/v1/query_range', new URLSearchParams({
      query: `avg_over_time(${select(tenant, site, FLOW, flows)}[${step}])`,
      start: seconds(from + ENERGY_STEP_MS),
      end: seconds(to),
      step,
      nocache: '1',
      latency_offset: '1ms',
    }));
    for (const { metric, values } of rows) {
      for (const [time, value] of values!) take(metric.flow as Flow, Math.round(time * 1000), Number(value));
    }
  }

  #query(query: string, at: number) {
    return this.#call<Series[]>('/api/v1/query', new URLSearchParams({ query, time: seconds(at), nocache: '1', latency_offset: '1ms' }));
  }

  async #call<T = void>(path: string, body: string | URLSearchParams): Promise<T> {
    const res = await fetch(new URL(path, this.#url), { method: 'POST', body, signal: AbortSignal.timeout(35_000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`database returned ${res.status}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text).data.result : undefined) as T;
  }
}

const seconds = (ms: number) => String(ms / 1000);

// Tenant and site ids come from the server's own site list and match [a-z0-9-], so they cannot break out of the quotes.
function select(tenant: string, site: string, names: string | string[], flows?: readonly Flow[]) {
  const name = Array.isArray(names) ? `__name__=~"${names.join('|')}"` : `__name__="${names}"`;
  return `{${name},tenant="${tenant}",site="${site}"${flows ? `,flow=~"${flows.join('|')}"` : ''}}`;
}
