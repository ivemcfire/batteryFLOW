import type { Pack, Sample } from '@batteryflow/contract';

// An invented house: 8 kWp of solar and three 280 Ah packs. Not modelled on a real site.
const PACKS = 3;
const PACK_AH = 280;
const NOMINAL_V = 51.2;
const CAPACITY_WH = PACKS * PACK_AH * NOMINAL_V;
const MIN_SOC = 20;
const MAX_BATTERY_W = 6000;
const UTC_OFFSET_H = 2;

/** Repeatable pseudo-random value in 0..1 for a given integer. */
function noise(n: number) {
  let x = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return ((x ^ (x >>> 16)) >>> 0) / 0xffffffff;
}

/** Noise that changes smoothly, with one independent value per `periodMs`. */
function smooth(ts: number, periodMs: number, seed: number) {
  const x = ts / periodMs;
  const i = Math.floor(x);
  const f = x - i;
  return noise(i + seed) * (1 - f) + noise(i + 1 + seed) * f;
}

const bump = (h: number, centre: number, width: number) => Math.exp(-(((h - centre) / width) ** 2));

function solarW(ts: number, hour: number) {
  const sun = Math.max(0, Math.sin(((hour - 6.5) / 12) * Math.PI));
  return hour < 6.5 || hour > 18.5 ? 0 : 8000 * sun ** 1.3 * (0.55 + 0.45 * smooth(ts, 25 * 60_000, 1));
}

function houseW(ts: number, hour: number) {
  const shape = 320 + 1300 * bump(hour, 7.5, 1.1) + 700 * bump(hour, 13, 1.6) + 2300 * bump(hour, 19.5, 2);
  return shape * (0.75 + 0.5 * smooth(ts, 8 * 60_000, 7919));
}

export class House {
  #soc = 60;
  #ts: number;

  /** Starts three days early, so the battery level has settled by `start`. */
  constructor(start: number) {
    this.#ts = start - 3 * 86_400_000;
    while (this.#ts < start - 60_000) this.sample(this.#ts + 60_000);
  }

  /** Advances to `ts` and returns the state there. Time only moves forward. */
  sample(ts: number): Sample {
    const hours = Math.max(0, ts - this.#ts) / 3_600_000;
    this.#ts = ts;
    const hour = (ts / 3_600_000 + UTC_OFFSET_H) % 24;
    const pvW = Math.round(solarW(ts, hour));
    const loadW = Math.round(houseW(ts, hour));

    let batteryW = Math.max(-MAX_BATTERY_W, Math.min(MAX_BATTERY_W, pvW - loadW));
    if (batteryW > 0) batteryW *= Math.min(1, (100 - this.#soc) / 5); // tapers when nearly full
    if (batteryW < 0 && this.#soc <= MIN_SOC) batteryW = 0;
    batteryW = Math.round(batteryW);
    this.#soc = Math.max(0, Math.min(100, this.#soc + ((batteryW * hours) / CAPACITY_WH) * 100));

    const soc = round(this.#soc, 1);
    return { ts, soc, pvW, loadW, batteryW, gridW: loadW + batteryW - pvW, packs: packs(ts, this.#soc, batteryW) };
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

const round = (value: number, digits: number) => Number(value.toFixed(digits));
