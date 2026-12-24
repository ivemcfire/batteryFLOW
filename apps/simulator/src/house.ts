import type { Pack, PackDetails, Sample } from '@batteryflow/contract';
import { DAY_MS, dayOf, hourOf } from './clock.ts';
import { noise, smooth } from './noise.ts';
import { daylight, outdoorC } from './weather.ts';

// An invented house: 10 kWp of solar, five 100 Ah packs and an electric car. Not modelled on a real site.
// It is there to be looked at, so every 24 hours, whenever they begin, have some of everything in them.
const PACKS = 5;
const CELLS = 16;
const PACK_AH = 100;
const CAPACITY_WH = PACKS * PACK_AH * 51.2;
const MIN_SOC = 12;
const MAX_BATTERY_W = 8000;
/** Lost on the way in, and again on the way out. */
const ONE_WAY = 0.95;
/** What the battery takes from the grid, and in which of the cheap hours. */
const NIGHT_CHARGE_W = 2500;
const NIGHT_CHARGE = { from: 2.5, to: 5, upToSoc: 90 };
/** Solar beyond this is sold, also while the battery is not full yet. */
const SOLAR_CHARGE_W = 2500;
const EV_W = 3600;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The battery level moves on in steps of this. */
const STEP_MS = 5 * MINUTE;
/** The battery level is worked out from here on, so the same moment always gives the same sample. */
const EPOCH = Date.UTC(2025, 0, 1);

/** Hours with the night price in the demo's tariff. */
const isCheap = (hour: number) => hour >= 23 || hour < 7;
const bump = (hour: number, centre: number, width: number) => Math.exp(-(((hour - centre) / width) ** 2));

/** Panels facing south at 30 degrees, at 35 degrees north. */
function solarW(ts: number) {
  const day = dayOf(ts);
  const rad = Math.PI / 180;
  const tilt = 23.44 * rad * Math.sin(((day - 79) / 365.25) * 2 * Math.PI);
  const angle = (((ts % DAY_MS) / HOUR - 10.3) / 12) * Math.PI;
  const height = Math.sin(35 * rad) * Math.sin(tilt) + Math.cos(35 * rad) * Math.cos(tilt) * Math.cos(angle);
  const onPanel = Math.sin(5 * rad) * Math.sin(tilt) + Math.cos(5 * rad) * Math.cos(tilt) * Math.cos(angle);
  if (height < 0.02) return 0;
  const clear = 1.35 * 0.7 ** (height ** -0.678) * Math.max(0.08, onPanel);
  const light = daylight(day);
  const clouds = light === 1 ? 0.03 : 0.3;
  return 10_000 * 0.78 * clear * light * (1 + clouds * (smooth(ts, 9 * MINUTE, 1) - 0.5));
}

/** Everything but the car, with a little heating or cooling. */
function houseW(ts: number) {
  const hour = hourOf(ts);
  const climate = Math.abs(outdoorC(dayOf(ts)) - 20) / 14;
  const shape = 380 + 1100 * bump(hour, 7.4, 0.9) + 600 * bump(hour, 13, 1.4) + 2100 * bump(hour, 19.6, 1.9) + 300 * climate;
  return shape * (0.7 + 0.6 * smooth(ts, 7 * MINUTE, 7919));
}

/** The car charges twice a day: around midnight at the night price, and at midday in the sun. */
function carW(ts: number) {
  const day = dayOf(ts + 12 * HOUR); // one night is one day here
  const hour = (hourOf(ts) + 12) % 24;
  const night = 11.1 + 0.6 * noise(day + 31);
  const noon = 0.2 + 0.6 * noise(day + 47);
  const on = (hour >= night && hour < night + 1.2 + noise(day + 63)) || (hour >= noon && hour < noon + 0.9 + 0.5 * noise(day + 95));
  return on ? EV_W - 120 * smooth(ts, 5 * MINUTE, 104_729) : 0;
}

/** What the battery takes (above zero) or gives at a moment, given how full it is. */
function batteryW(ts: number, soc: number, surplus: number, car: number, upToSoc: number) {
  const hour = hourOf(ts);
  const taper = Math.max(120, ((100 - soc) / 10) * MAX_BATTERY_W);
  if (hour >= NIGHT_CHARGE.from && hour < NIGHT_CHARGE.to) {
    return soc < upToSoc ? Math.min(taper, NIGHT_CHARGE_W) : 0;
  }
  // At night the car is charged from the grid, not out of the battery.
  const wanted = isCheap(hour) ? surplus + car : surplus;
  if (wanted >= 0) return soc < 100 ? Math.min(taper, SOLAR_CHARGE_W, wanted) : 0;
  return soc > MIN_SOC ? Math.max(-MAX_BATTERY_W, wanted) : 0;
}

interface State {
  soc: number;
  /** Heat in the packs from recent use, in degrees. */
  warm: number;
  /** Energy taken out of the cells since the packs were installed. */
  takenWh: number;
}

function powersAt(ts: number, soc: number, upToSoc: number) {
  const pvW = Math.round(solarW(ts));
  const evW = Math.round(carW(ts));
  const loadW = Math.round(houseW(ts)) + evW;
  const battery = Math.round(batteryW(ts, soc, pvW - loadW, evW, upToSoc));
  return { pvW, loadW, evW, batteryW: battery + 0, gridW: loadW + battery - pvW };
}

function advance(s: State, power: number, ms: number): State {
  const wh = (power * ms) / HOUR;
  const stored = wh > 0 ? wh * ONE_WAY : wh / ONE_WAY;
  const follow = ms / (2 * HOUR);
  return {
    soc: Math.max(0, Math.min(100, s.soc + (stored / CAPACITY_WH) * 100)),
    warm: s.warm + ((Math.abs(power) / MAX_BATTERY_W) * 9 - s.warm) * follow,
    takenWh: s.takenWh - Math.min(0, stored),
  };
}

/** Its samples depend on nothing but the time, in whatever order they are asked for. */
export class House {
  /** The state at the start of each day in UTC. */
  #days: State[] = [{ soc: 50, warm: 0, takenWh: 0 }];
  #at = EPOCH;
  #state = this.#days[0]!;
  /** What the night charge was told to go up to, and from when. */
  #targets: { from: number; soc: number }[] = [];

  /** Changes what the night charge goes up to, from a moment on. What came before stays as it was. */
  chargeUpTo(from: number, soc: number) {
    this.#targets.push({ from, soc });
  }

  #upTo(ts: number) {
    return this.#targets.findLast((t) => ts >= t.from)?.soc ?? NIGHT_CHARGE.upToSoc;
  }

  #stateAt(ts: number) {
    const step = Math.max(EPOCH, Math.floor(ts / STEP_MS) * STEP_MS);
    const day = Math.min(Math.floor((step - EPOCH) / DAY_MS), this.#days.length - 1);
    if (step < this.#at || this.#at < EPOCH + day * DAY_MS) {
      this.#at = EPOCH + day * DAY_MS;
      this.#state = this.#days[day]!;
    }
    while (this.#at < step) {
      const middle = this.#at + STEP_MS / 2;
      this.#state = advance(this.#state, powersAt(middle, this.#state.soc, this.#upTo(middle)).batteryW, STEP_MS);
      this.#at += STEP_MS;
      if ((this.#at - EPOCH) % DAY_MS === 0) this.#days[(this.#at - EPOCH) / DAY_MS] ??= this.#state;
    }
    return this.#state;
  }

  #look(ts: number) {
    const begin = this.#stateAt(ts);
    const powers = powersAt(ts, begin.soc, this.#upTo(ts));
    const state = advance(begin, powers.batteryW, ts - Math.max(EPOCH, Math.floor(ts / STEP_MS) * STEP_MS));
    return { powers, state, packs: packsAt(ts, state, powers.batteryW) };
  }

  sample(ts: number): Sample {
    const { powers, state, packs } = this.#look(ts);
    return { ts, soc: round(state.soc, 1), ...powers, packs: packs.map((p) => p.pack) };
  }

  /** What the packs tell about themselves at the same moment. */
  details(ts: number): PackDetails[] {
    return this.#look(ts).packs.map((p) => p.details);
  }
}

/** Voltage of a resting cell by how full it is. */
const RESTING = [[0, 2.9], [5, 3.1], [12, 3.2], [25, 3.25], [45, 3.285], [65, 3.3], [75, 3.325], [94, 3.34], [98, 3.375], [100, 3.44]] as const;
function restingV(soc: number) {
  const i = Math.max(1, RESTING.findIndex(([at]) => soc <= at));
  const [[from, low], [to, high]] = [RESTING[i - 1]!, RESTING[i]!];
  return low + ((soc - from) / (to - from)) * (high - low);
}

// No two packs are quite alike. The levels add up to 0 and the shares to 1, so that the packs agree with the battery.
const LEVEL = [1.3, 0.5, -0.4, -1.8, 0.4];
const SHARE = [0.212, 0.204, 0.2, 0.186, 0.198];

function packsAt(ts: number, state: State, power: number): { pack: Pack; details: PackDetails }[] {
  const day = ts / DAY_MS;
  // Kept in a garage, which follows the weather slowly.
  const garage = 6 + 0.6 * (outdoorC(Math.floor(day)) * (1 - (day % 1)) + outdoorC(Math.floor(day) + 1) * (day % 1));
  return Array.from({ length: PACKS }, (_, i) => {
    const id = `pack-${i + 1}`;
    const soc = round(state.soc + LEVEL[i]! * Math.min(1, state.soc / 20, (100 - state.soc) / 8), 1);
    const full = Math.max(0, (soc - 95) / 5);
    const amps = (power * SHARE[i]!) / (restingV(soc) * CELLS);
    const middle = restingV(soc) + amps * 0.0003;
    const gap = 0.005 + 0.0015 * i + 0.034 * full ** 1.5;
    const [lowest, highest] = [(3 + i * 5) % CELLS, (10 + i * 3) % CELLS];
    const cells = Array.from({ length: CELLS }, (_, c) =>
      round(middle + gap * (c === lowest ? -0.5 : c === highest ? 0.5 : 0.7 * (noise(c + i * CELLS) - 0.5)), 3));
    const voltage = round(cells.reduce((a, b) => a + b, 0), 2);
    const current = round((power * SHARE[i]!) / voltage, 2);
    const tempC = round(garage + [0, 0.6, 1.1, 0.8, -0.5][i]! + state.warm, 1);
    const on = full > 0;
    return {
      pack: { id, soc, capacityAh: PACK_AH, voltage, current, tempC, cellMinV: Math.min(...cells), cellMaxV: Math.max(...cells) },
      details: {
        id,
        temps: [{ c: tempC }, { c: round(tempC + 0.4 + 0.3 * noise(i), 1) }, { name: 'MOS', c: round(tempC + 1.8 + Math.abs(current) / 9, 1) }],
        cells,
        remainingAh: round((soc / 100) * PACK_AH, 1),
        cycles: Math.floor(160 + (state.takenWh / CAPACITY_WH) * SHARE[i]! * PACKS),
        balancing: on ? { on, currentA: round(0.4 + 1.2 * full, 1), percent: Math.round(20 + 70 * full) } : { on },
        heating: tempC < 5,
      },
    };
  });
}

const round = (value: number, digits: number) => Number(value.toFixed(digits)) + 0;
