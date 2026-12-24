import { ForecastDay, PackDetails, Sample, type ControlState, type Pack } from '@batteryflow/contract';
import type { Source } from '@batteryflow/reporter';
import { entitiesOf, type Config, type Reading } from './config.ts';
import { toControls } from './control-state.ts';
import type { Change, HomeAssistant, State } from './home-assistant.ts';

const STEP_MS = 60_000;
const CHUNK_MS = 6 * 3_600_000;

type Lookup = (entity: string) => string | undefined;

const reader = (lookup: Lookup) => ({ entity, scale }: Reading) => {
  const state = lookup(entity);
  // "unavailable" and "unknown" are not numbers, and an empty string would count as 0.
  const value = state?.trim() ? Number(state) * scale : NaN;
  return Number.isFinite(value) ? value : null;
};

/** One sample from the states at a moment, or null when a figure the page cannot do without is missing. */
export function toSample(config: Config, ts: number, lookup: Lookup): Sample | null {
  const read = reader(lookup);
  const { soc, pvW, loadW, batteryW, gridW, evW } = config.site;
  // Without its cell voltages a pack is still worth showing. Without anything else it is left out.
  const packs = config.packs.map(({ id, cellMinV, cellMaxV, details: _details, ...fields }) => {
    const cells = Object.entries({ cellMinV, cellMaxV }).flatMap(([k, r]) => {
      const value = r ? read(r) : null;
      return value === null ? [] : [[k, value]];
    });
    return { id, ...Object.fromEntries([...Object.entries(fields).map(([k, r]) => [k, read(r)]), ...cells]) } as Pack;
  });
  const ev = evW && read(evW); // stays 0 for a charger without an entity
  const pv = read(pvW);
  const load = read(loadW);
  const sample = Sample.safeParse({
    ts,
    soc: read(soc),
    // Meters read a few watts below zero at rest.
    pvW: pv === null ? null : Math.max(0, pv),
    loadW: load === null ? null : Math.max(0, load),
    batteryW: read(batteryW),
    gridW: read(gridW),
    ...(typeof ev === 'number' && { evW: Math.max(0, ev) }),
    packs: packs.filter((p) => Object.values(p).every((v) => v !== null)),
  });
  return sample.success ? sample.data : null;
}

/** On or off in the words entities use for it. Undefined for anything else, such as "unavailable". */
function isOn(state: string | undefined) {
  if (/^(on|(charge |discharge )?balancing)$/i.test(state ?? '')) return true;
  return /^(off|idle|disabled)$/i.test(state ?? '') ? false : undefined;
}

/** The details of every pack that has any. What cannot be read is left out, and a cell keeps its place as null. */
export function toDetails(config: Config, lookup: Lookup): PackDetails[] {
  const read = reader(lookup);
  const maybe = (r: Reading | undefined) => (r && read(r)) ?? undefined;
  return config.packs.flatMap(({ id, details: d }) => {
    if (!d) return [];
    const on = d.balancing === undefined ? undefined : isOn(lookup(d.balancing));
    const cells = d.cells.map(read);
    const details = PackDetails.safeParse({
      id,
      temps: d.temps.flatMap(({ name, reading }) => {
        const c = read(reading);
        return c === null ? [] : [{ name, c }];
      }),
      cells: cells.some((v) => v !== null) ? cells : [],
      remainingAh: maybe(d.remainingAh),
      cycles: maybe(d.cycles),
      balancing: on === undefined ? undefined : { on, currentA: maybe(d.balancingA), percent: maybe(d.balancingPercent) },
      heating: d.heating === undefined ? undefined : isOn(lookup(d.heating)),
    });
    return details.success ? [details.data] : []; // one odd figure must not hold up the sample
  });
}

/** Samples every minute between two moments, each with the last state recorded before it. */
export function replay(config: Config, history: Map<string, Change[]>, from: number, to: number) {
  const position = new Map<string, number>();
  const samples: Sample[] = [];
  for (let ts = (Math.floor(from / STEP_MS) + 1) * STEP_MS; ts < to; ts += STEP_MS) {
    const sample = toSample(config, ts, (entity) => {
      const changes = history.get(entity);
      if (!changes) return undefined;
      let i = position.get(entity) ?? -1;
      while (i + 1 < changes.length && changes[i + 1]!.ts <= ts) i++;
      position.set(entity, i);
      return changes[i]?.state;
    });
    if (sample) samples.push(sample);
  }
  return samples;
}

const CONDITIONS: Record<string, ForecastDay['condition']> = {
  sunny: 'sunny', 'clear-night': 'sunny', partlycloudy: 'partly-cloudy',
  cloudy: 'cloudy', fog: 'cloudy', windy: 'cloudy', 'windy-variant': 'cloudy', exceptional: 'cloudy',
  rainy: 'rain', pouring: 'rain', lightning: 'rain', 'lightning-rainy': 'rain', hail: 'rain',
  snowy: 'snow', 'snowy-rainy': 'snow',
};

/** Home Assistant's daily forecast in the contract's words. Days with something missing are left out. */
export function toForecast(state: State | undefined): ForecastDay[] {
  const days = state?.attributes.forecast;
  if (!Array.isArray(days)) return [];
  return days.slice(0, 14).flatMap((d) => {
    const day = ForecastDay.safeParse({
      date: String(d.datetime).slice(0, 10),
      condition: CONDITIONS[d.condition],
      highC: d.temperature,
      lowC: d.templow,
      rainMm: d.precipitation ?? 0,
    });
    return day.success ? [day.data] : [];
  });
}

/** A real house, as seen by its Home Assistant. */
export class Site implements Source {
  #config: Config;
  #ha: Pick<HomeAssistant, 'states' | 'history'>;
  #forecast: ForecastDay[] | undefined;
  #packs: PackDetails[] | undefined;
  #controls: ControlState | undefined;
  #now: () => number;

  constructor(config: Config, ha: Pick<HomeAssistant, 'states' | 'history'>, now: () => number) {
    this.#config = config;
    this.#ha = ha;
    this.#now = now;
  }

  async live() {
    const states = await this.#ha.states();
    const { forecast } = this.#config;
    if (forecast) this.#forecast = toForecast(states.get(forecast));
    const lookup = (entity: string) => states.get(entity)?.state;
    this.#packs = toDetails(this.#config, lookup);
    const now = this.#now();
    const { controls } = this.#config;
    this.#controls = controls && toControls(controls, states, now);
    return toSample(this.#config, now, lookup);
  }

  async *past(from: number, to: number) {
    const entities = entitiesOf(this.#config);
    for (let start = from; start < to; start += CHUNK_MS) {
      const end = Math.min(to, start + CHUNK_MS);
      // `replay` leaves out both ends, so a later chunk starts just before the join to include it.
      const after = start === from ? start : start - 1;
      const samples = replay(this.#config, await this.#ha.history(entities, start, end), after, end);
      if (samples.length > 0) yield samples;
    }
  }

  forecast() {
    return this.#forecast;
  }

  packs() {
    return this.#packs;
  }

  controls() {
    return this.#controls;
  }
}
