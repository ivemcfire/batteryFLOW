import type { Pack, PackDetails, Sample } from '@batteryflow/contract';
import { noise } from './noise.ts';
import { daylight } from './weather.ts';

// An invented house: 8 kWp of solar, three 280 Ah packs and an electric car. Not modelled on a real site.
const PACKS = 3;
const PACK_AH = 280;
const NOMINAL_V = 51.2;
const CAPACITY_WH = PACKS * PACK_AH * NOMINAL_V;
const MIN_SOC = 20;
const MAX_BATTERY_W = 6000;
const UTC_OFFSET_H = 2;

// The car charger is a smart load: the inverter switches it on when the battery is well charged and off when it is not.
const EV_W = 3600;
const EV_ON_SOC = 80;
const EV_OFF_SOC = 65;
const EV_DAILY_WH = 18_000; // the car is full after this much

/** Noise that changes smoothly, with one independent value per `periodMs`. */
function smooth(ts: number, periodMs: number, seed: number) {
  const x = ts / periodMs;
  const i = Math.floor(x);
  const f = x - i;
  return noise(i + seed) * (1 - f) + noise(i + 1 + seed) * f;
}

/** Whole days since 1970 in the house's own time. */
export const dayOf = (ts: number) => Math.floor((ts / 3_600_000 + UTC_OFFSET_H) / 24);

const bump = (h: number, centre: number, width: number) => Math.exp(-(((h - centre) / width) ** 2));

function solarW(ts: number, hour: number) {
  const sun = Math.max(0, Math.sin(((hour - 6.5) / 12) * Math.PI));
  return hour < 6.5 || hour > 18.5 ? 0 : 8000 * daylight(dayOf(ts)) * sun ** 1.3 * (0.55 + 0.45 * smooth(ts, 25 * 60_000, 1));
}

function houseW(ts: number, hour: number) {
  const shape = 320 + 1300 * bump(hour, 7.5, 1.1) + 700 * bump(hour, 13, 1.6) + 2300 * bump(hour, 19.5, 2);
  return shape * (0.75 + 0.5 * smooth(ts, 8 * 60_000, 7919));
}

export class House {
  #soc = 60;
  #ts: number;
  #evOn = false;
  #evDay = 0;
  #evWh = 0;

  /** Starts two weeks early, so even after dull days the battery level has settled by `start`. */
  constructor(start: number) {
    this.#ts = start - 14 * 86_400_000;
    while (this.#ts < start - 60_000) this.sample(this.#ts + 60_000);
  }

  /** Advances to `ts` and returns the state there. Time only moves forward. */
  sample(ts: number): Sample {
    const hours = Math.max(0, ts - this.#ts) / 3_600_000;
    this.#ts = ts;
    const hour = (ts / 3_600_000 + UTC_OFFSET_H) % 24;
    const pvW = Math.round(solarW(ts, hour));
    const evW = this.#carW(ts, hours);
    const loadW = Math.round(houseW(ts, hour)) + evW;

    let batteryW = Math.max(-MAX_BATTERY_W, Math.min(MAX_BATTERY_W, pvW - loadW));
    if (batteryW > 0) batteryW *= Math.min(1, (100 - this.#soc) / 5); // tapers when nearly full
    if (batteryW < 0 && this.#soc <= MIN_SOC) batteryW = 0;
    batteryW = Math.round(batteryW);
    this.#soc = Math.max(0, Math.min(100, this.#soc + ((batteryW * hours) / CAPACITY_WH) * 100));

    const soc = round(this.#soc, 1);
    return { ts, soc, pvW, loadW, batteryW, gridW: loadW + batteryW - pvW, evW, packs: packs(ts, this.#soc, batteryW) };
  }

  #carW(ts: number, hours: number) {
    const day = dayOf(ts);
    if (day !== this.#evDay) {
      this.#evDay = day;
      this.#evWh = 0; // driven since yesterday, so it can charge again
    }
    this.#evOn = this.#evWh < EV_DAILY_WH && this.#soc >= (this.#evOn ? EV_OFF_SOC : EV_ON_SOC);
    if (!this.#evOn) return 0;
    this.#evWh += EV_W * hours;
    return EV_W - Math.round(120 * smooth(ts, 5 * 60_000, 104_729));
  }
}

function packs(ts: number, soc: number, batteryW: number): Pack[] {
  return Array.from({ length: PACKS }, (_, i) => {
    const share = [0.35, 0.33, 0.32][i]!;
    const packSoc = Math.max(0, Math.min(100, soc + [1.2, 0, -1.4][i]!));
    const cell = 3.2 + 0.12 * (packSoc / 100) + 0.09 * Math.max(0, (packSoc - 92) / 8);
    const spread = 0.004 + 0.003 * i + 0.022 * Math.max(0, (packSoc - 90) / 10);
    const voltage = cell * 16;
    return {
      id: `pack-${i + 1}`,
      soc: round(packSoc, 1),
      capacityAh: PACK_AH,
      voltage: round(voltage, 2),
      current: round((batteryW * share) / voltage, 1),
      tempC: round(19 + i * 0.8 + (Math.abs(batteryW) / MAX_BATTERY_W) * 5 + smooth(ts, 3_600_000, i), 1),
      cellMinV: round(cell - spread / 2, 3),
      cellMaxV: round(cell + spread / 2, 3),
    };
  });
}

const CELLS = 16;
const FIRST_DAY = 20_000; // when the invented packs were installed

/** What the packs of a sample would tell about themselves: the cells lie between its lowest and highest. */
export function details(sample: Sample): PackDetails[] {
  return sample.packs.map((p, i) => {
    const [min, max] = [p.cellMinV!, p.cellMaxV!];
    const [lowest, highest] = [(3 + i * 5) % CELLS, (10 + i * 3) % CELLS];
    const cells = Array.from({ length: CELLS }, (_, c) =>
      c === lowest ? min : c === highest ? max : round(min + (max - min) * (0.25 + 0.5 * noise(c + i * CELLS)), 3));
    const on = p.soc > 90;
    return {
      id: p.id,
      temps: [{ c: p.tempC }, { c: round(p.tempC + 0.6, 1) }, { name: 'MOS', c: round(p.tempC + 3 + Math.abs(p.current) / 20, 1) }],
      cells,
      remainingAh: round((p.soc / 100) * p.capacityAh, 1),
      cycles: Math.max(0, Math.floor((dayOf(sample.ts) - FIRST_DAY) * 0.6)),
      balancing: on ? { on, currentA: 0.8 } : { on },
    };
  });
}

const round = (value: number, digits: number) => Number(value.toFixed(digits));
