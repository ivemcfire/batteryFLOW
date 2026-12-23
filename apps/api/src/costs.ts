import type { Costs, PeriodCosts } from '@batteryflow/contract';
import type { Flow } from '@batteryflow/contract/flow';
import type { Site } from './sites.ts';
import { ENERGY_STEP_MS, type Store } from './store.ts';
import { nightOf, type Tariff } from './tariff.ts';

const DAY_MS = 86_400_000;
const STEPS = DAY_MS / ENERGY_STEP_MS;
/** Clocks change on a multiple of this, so within one the price has no reason to be looked up twice. */
const QUARTER = 3;
/** How far back the costs of a simulated site go. */
const ROLLING_DAYS = 366;
/** Days asked for at once: more would need more memory than the database gets. */
const PIECE = 30;
/** The last samples of a day may still be on their way when it ends. */
const CLOSE_MS = 3_600_000;
/** New samples take a moment to become searchable. */
const SETTLE_MS = 60_000;

const USED_FLOWS = ['imported', 'exported', 'solar-house', 'battery-house', 'battery-grid', 'solar-battery', 'grid-battery'] as const satisfies Flow[];
type UsedFlow = (typeof USED_FLOWS)[number];
/** kWh per flow, at the day price and at the night price. */
type Kwh = Record<UsedFlow, { day: number; night: number }>;
const nothing = () => Object.fromEntries(USED_FLOWS.map((f) => [f, { day: 0, night: 0 }])) as Kwh;

/** One day in UTC, so that readers in every time zone can share it. */
interface Day {
  start: number;
  /** End of the first step with a reading. */
  first: number | null;
  steps: Record<UsedFlow, Float32Array>;
  night: Uint8Array;
  total: Kwh;
}

function add(sum: Kwh, day: Day, from: number) {
  if (from <= day.start) {
    for (const f of USED_FLOWS) {
      sum[f].day += day.total[f].day;
      sum[f].night += day.total[f].night;
    }
    return;
  }
  for (let i = Math.ceil((from - day.start) / ENERGY_STEP_MS); i < STEPS; i++) {
    for (const f of USED_FLOWS) sum[f][day.night[i] ? 'night' : 'day'] += day.steps[f][i]!;
  }
}

const all = (kwh: Kwh, ...flows: UsedFlow[]) => flows.reduce((sum, f) => sum + kwh[f].day + kwh[f].night, 0);
const value = (kwh: Kwh, flow: UsedFlow, tariff: Tariff) => kwh[flow].day * tariff.day + kwh[flow].night * tariff.night;
const intoBattery = (kwh: Kwh) => all(kwh, 'solar-battery', 'grid-battery');
const outOfBattery = (kwh: Kwh) => all(kwh, 'battery-house', 'battery-grid');

/** Whether a period can tell what is in the battery: it took in at least what it gave out. */
const explainsBattery = (kwh: Kwh) => intoBattery(kwh) > 0.05 && intoBattery(kwh) >= outOfBattery(kwh);

/** Used until enough has been measured. */
export const USUAL_EFFICIENCY = 0.9;
/** Days of readings needed. In fewer, what is still in the battery would pass for a loss. */
const MEASURED_DAYS = 30;

/** Share of the energy put into the battery that comes out, within what a home battery can be. */
export function efficiencyOf(kwh: Kwh, days: number) {
  if (days < MEASURED_DAYS || intoBattery(kwh) < 1) return USUAL_EFFICIENCY;
  return Math.min(0.97, Math.max(0.75, outOfBattery(kwh) / intoBattery(kwh)));
}

/**
 * Counts energy when it is used, never when it is stored: what is still in the battery is stock.
 *
 * `solar`: solar used in the house, directly or out of the battery, at the price of the hour it is used, plus
 * everything exported at the export price.
 * `stored`: grid energy out of the battery at the price of the hour it is used, less what had to be bought for it.
 * Where the battery exports, the grid's share of that is counted here in the same way, at the export price.
 *
 * The battery does not tell its contents apart, so what comes out is split, and priced, like what went in over
 * `charging`: the same period, or a longer one when this one gave out more than it took in.
 */
export function costsOf(kwh: Kwh, tariff: Tariff | undefined, charging: Kwh, efficiency: number): PeriodCosts {
  const energy = { importedKwh: round(all(kwh, 'imported')), exportedKwh: round(all(kwh, 'exported')) };
  if (!tariff) return { ...energy, money: null };
  const fromGrid = all(charging, 'grid-battery');
  const share = fromGrid > 0 ? fromGrid / intoBattery(charging) : 0;
  const paid = fromGrid > 0 ? value(charging, 'grid-battery', tariff) / fromGrid / efficiency : 0;

  const income = all(kwh, 'exported') * tariff.export;
  const batteryUsed = value(kwh, 'battery-house', tariff);
  const batteryIncome = all(kwh, 'battery-grid') * tariff.export;
  const stored = round(share * (batteryUsed + batteryIncome - outOfBattery(kwh) * paid));
  const solar = round(value(kwh, 'solar-house', tariff) + (1 - share) * batteryUsed + income - share * batteryIncome);
  return {
    ...energy,
    money: { cost: round(value(kwh, 'imported', tariff)), income: round(income), solar, stored, saved: round(solar + stored) },
  };
}

/** Also turns -0 into 0. */
const round = (v: number) => Math.round(v * 1e4) / 1e4 + 0;

/**
 * The first day any reader can need: January 1st of the year it still is somewhere, and the week around it. In
 * January further back, to know what is in the battery and what storing loses.
 * The page of a simulated site looks back 365 days from now instead, and rounds that down.
 */
export const firstDay = (now: number, simulated = false) => simulated ? Math.floor(now / DAY_MS - ROLLING_DAYS) * DAY_MS : Math.min(
  Date.UTC(new Date(now - DAY_MS / 2).getUTCFullYear(), 0, 1) - 8 * DAY_MS,
  Math.floor(now / DAY_MS - 40) * DAY_MS,
);

/** The costs of one site. Days that are over are read from the database once and kept, in about 9 kB each. */
export class Ledger {
  #site: Site;
  #store: Store;
  #now: () => number;
  #isNight: (ts: number) => boolean;
  #closed = new Map<number, Day>();
  #version = 0;
  #settled = 0;

  constructor(site: Site, store: Store, now: () => number) {
    this.#site = site;
    this.#store = store;
    this.#now = now;
    this.#isNight = site.tariff ? nightOf(site.tariff) : () => false;
  }

  /** To be told of the first and last of any samples stored: a day that was over and got more is read again. */
  stored(first: number, last: number) {
    let late = first <= this.#now() - CLOSE_MS;
    for (const start of this.#closed.keys()) {
      if (start < last && start + DAY_MS >= first) late = this.#closed.delete(start);
    }
    if (!late) return;
    this.#version++;
    this.#settled = this.#now() + SETTLE_MS;
  }

  /** Every day from the first one a reader can need up to now. Asks the database only for what is not kept. */
  async days(): Promise<Day[]> {
    const now = this.#now();
    const end = Math.floor(now / ENERGY_STEP_MS) * ENERGY_STEP_MS;
    let start = firstDay(now, this.#site.simulated);
    for (const old of this.#closed.keys()) if (old < start) this.#closed.delete(old);
    const days: Day[] = [];
    while (start < end) {
      const kept = this.#closed.get(start);
      if (kept) {
        days.push(kept);
        start += DAY_MS;
        continue;
      }
      const version = this.#version;
      let to = start + DAY_MS;
      while (to < end && to < start + PIECE * DAY_MS && !this.#closed.has(to)) to += DAY_MS;
      const read = await this.#read(start, Math.min(end, to));
      days.push(...read);
      if (version === this.#version && now >= this.#settled) {
        for (const day of read) if (day.start + DAY_MS + CLOSE_MS <= now) this.#closed.set(day.start, day);
      }
      start = to;
    }
    return days;
  }

  async #read(from: number, to: number) {
    const { tenant, id } = this.#site;
    const days: Day[] = [];
    for (let start = from; start < to; start += DAY_MS) {
      const night = new Uint8Array(STEPS);
      for (let i = 0; i < STEPS; i++) night[i] = i % QUARTER ? night[i - 1]! : Number(this.#isNight(start + i * ENERGY_STEP_MS));
      const steps = Object.fromEntries(USED_FLOWS.map((f) => [f, new Float32Array(STEPS)])) as Day['steps'];
      days.push({ start, first: null, steps, night, total: nothing() });
    }
    await this.#store.steps(tenant, id, from, to, USED_FLOWS, (flow, ts, w) => {
      const begin = ts - ENERGY_STEP_MS;
      const day = days[Math.floor((begin - from) / DAY_MS)]!;
      const i = (begin - day.start) / ENERGY_STEP_MS;
      const kwh = (w * ENERGY_STEP_MS) / 3.6e9;
      day.steps[flow as UsedFlow][i] = kwh;
      day.total[flow as UsedFlow][day.night[i] ? 'night' : 'day'] += kwh;
      day.first = Math.min(day.first ?? ts, ts);
    });
    return days;
  }

  /** One result for each moment in `froms`, each from there up to now. */
  sum(days: Day[], froms: number[]): Costs {
    const { tariff } = this.#site;
    const sumFrom = (from: number) => {
      const sum = nothing();
      for (const day of days) if (day.start + DAY_MS > from) add(sum, day, from);
      return { from, sum };
    };
    const sums = froms.map(sumFrom);
    const everything = sumFrom(-Infinity);
    const efficiency = efficiencyOf(everything.sum, days.filter((d) => d.first !== null).length);
    // The shortest period first, so that each one looks no further back than it has to.
    const longer = [...sums].sort((a, b) => b.from - a.from);
    const chargingFor = (from: number) =>
      (longer.find((p) => p.from <= from && explainsBattery(p.sum)) ?? everything).sum;
    return {
      currency: tariff?.currency ?? null,
      since: days.find((d) => d.first !== null)?.first ?? null,
      periods: sums.map(({ from, sum }) => costsOf(sum, tariff, chargingFor(from), efficiency)),
    };
  }
}
