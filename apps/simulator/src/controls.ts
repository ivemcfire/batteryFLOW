import { Command, type CommandResult, type ControlState, type PendingCommand } from '@batteryflow/contract';
import { DAY_MS, local } from './clock.ts';
import type { House } from './house.ts';

/** The controls of the invented house, held in memory. A restart forgets them. */
export class SimulatedControls {
  #house: House;
  #now: () => number;
  #finishBy = '11:59';
  #nightTarget = 90;
  #until = 0; // a charge to 100% is on until then

  constructor(house: House, now: () => number = Date.now) {
    this.#house = house;
    this.#now = now;
  }

  state(): ControlState {
    const on = this.#now() < this.#until;
    return {
      enabled: true,
      chargeFull: on,
      chargeFullUntil: on ? this.#until : null,
      finishBy: this.#finishBy,
      nightTarget: this.#nightTarget,
      timeZone: 'Europe/Nicosia', // the rules `clock.ts` follows
      nightWindow: { from: '23:00', to: '07:00' },
    };
  }

  execute({ expiresAt, command: asked }: PendingCommand): CommandResult {
    const parsed = Command.safeParse(asked);
    const now = this.#now();
    if (!parsed.success || now >= expiresAt) {
      return { outcome: 'refused', reason: parsed.success ? 'expired' : 'not a command this site knows', before: null, after: null };
    }
    const { control, value } = parsed.data;
    const { chargeFull, finishBy, nightTarget } = this.state();
    const before = control === 'charge-full' ? chargeFull : control === 'finish-by' ? finishBy : nightTarget;
    if (control === 'finish-by' && chargeFull) return { outcome: 'refused', reason: 'a charge to 100% is on', before, after: before };
    if (before !== value) {
      if (parsed.data.control === 'finish-by') this.#finishBy = parsed.data.value;
      else if (parsed.data.control === 'night-target') this.#nightTarget = parsed.data.value;
      else this.#until = parsed.data.value ? this.#next(this.#finishBy) : 0;
      this.#charge(now);
    }
    return { outcome: 'done', before, after: value };
  }

  /** Tells the house what to charge to, and when a charge to 100% is over. */
  #charge(now: number) {
    const full = now < this.#until;
    this.#house.chargeUpTo(now, full ? 100 : this.#nightTarget);
    if (full) this.#house.chargeUpTo(this.#until, this.#nightTarget);
  }

  /** The next time the house's clock shows this. */
  #next(clock: string) {
    const now = this.#now();
    const [hours, minutes] = clock.split(':').map(Number);
    const wall = local(now);
    let at = Math.floor(wall / DAY_MS) * DAY_MS + (hours! * 60 + minutes!) * 60_000;
    if (at <= wall) at += DAY_MS;
    return now + (at - wall);
  }
}
