import { Command, COMMAND_TTL_MS, type CommandResult, type PendingCommand } from '@batteryflow/contract';
import { CommandRunner, type Platform } from '@batteryflow/reporter';
import type { Config, ControlsConfig } from './config.ts';
import { number, onOff, timeOfDay } from './control-state.ts';
import type { HomeAssistant, State } from './home-assistant.ts';
import { HomeAssistantWriter } from './home-assistant-writer.ts';

const HOUR = 3_600_000;
/** How far apart the clocks of the site and the platform may be. */
const SKEW_MS = 60_000;
const POLL_MS = 1_000;
/** The new state has to last this long. The house switches back what it refuses. */
const SETTLE_MS = 5_000;
/** When the reading back gives up and says what it has seen. */
const READBACK_MS = 15_000;

export interface Timing {
  now(): number;
  delay(ms: number): Promise<unknown>;
}
const realTime: Timing = { now: Date.now, delay: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

type Value = CommandResult['before'];
type States = Map<string, State>;

const refused = (reason: string, before: Value = null, after: Value = before): CommandResult =>
  ({ outcome: 'refused', reason, before, after });

/** Why the site's own limits do not allow a command, or null when they do. */
function outside({ limits }: ControlsConfig, command: Command) {
  if (command.control === 'finish-by') {
    const { min, max } = limits.finishBy;
    return command.value >= min && command.value <= max ? null : `the site takes a finish time from ${min} to ${max}`;
  }
  if (command.control === 'night-target') {
    const { min, max, step } = limits.nightTarget;
    return command.value >= min && command.value <= max && command.value % step === 0
      ? null : `the site takes ${min} to ${max} % in steps of ${step}`;
  }
  return null;
}

/**
 * Carries out one command, after checking it as if the platform had checked nothing. What it has seen and
 * counted is held in memory only. After a restart nothing is replayed all the same: the platform hands a
 * command out once, and one that claims to live longer than a command does is refused.
 */
export class Executor {
  #config: ControlsConfig;
  #ha: Pick<HomeAssistant, 'states'>;
  #writer: HomeAssistantWriter;
  #time: Timing;
  #seen = new Map<string, number>(); // id -> when it expires
  #taken: number[] = []; // when each command of the last hour was taken up

  constructor(config: ControlsConfig, ha: Pick<HomeAssistant, 'states'>, writer: HomeAssistantWriter, time: Timing = realTime) {
    this.#config = config;
    this.#ha = ha;
    this.#writer = writer;
    this.#time = time;
  }

  async execute({ id, expiresAt, command: asked }: PendingCommand): Promise<CommandResult> {
    const now = this.#time.now();
    const repeated = this.#seen.has(id);
    for (const [old, expiry] of this.#seen) if (expiry < now - HOUR) this.#seen.delete(old);
    this.#seen.set(id, expiresAt);

    const parsed = Command.safeParse(asked);
    if (!parsed.success) return refused('not a command this site knows');
    const command = parsed.data;
    const limit = outside(this.#config, command);
    if (limit) return refused(limit);
    if (now >= expiresAt) return refused('expired');
    if (expiresAt > now + COMMAND_TTL_MS + SKEW_MS) return refused('expires too far ahead');
    if (repeated) return refused('already run');
    this.#taken = this.#taken.filter((at) => at > now - HOUR);
    if (this.#taken.length >= this.#config.limits.commandsPerHour) return refused('too many commands in an hour');
    this.#taken.push(now);

    const states = await this.#read();
    if (!states) return refused('Home Assistant cannot be read');
    if (onOff(states.get(this.#config.enabled)) !== true) return refused('remote control is switched off at the site');

    const { wanted, current, write } = this.#target(command);
    const before = current(states);
    if (before === null) return refused('what it would change is not available');
    // The house reads the finish time only at the moment 100% is switched on.
    if (command.control === 'finish-by' && onOff(states.get(this.#config.chargeFull)) !== false) {
      return refused('a charge to 100% is on, or it cannot be told', before);
    }
    if (before === wanted) return { outcome: 'done', before, after: before };
    if (this.#time.now() >= expiresAt) return refused('expired', before);

    // Once, whatever happens. What it did is found out by reading.
    const error = await write().then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)));
    return this.#readBack(command, current, before, wanted, error);
  }

  async #readBack(command: Command, current: (s: States) => Value, before: Value, wanted: Value, error: string | null): Promise<CommandResult> {
    const start = this.#time.now();
    let since: number | null = null; // from when on it has been as wanted
    let seen = false;
    let states: States | null = null;
    let after: Value = null;
    do {
      await this.#time.delay(POLL_MS);
      states = await this.#read();
      after = states ? current(states) : null;
      if (after !== wanted) since = null;
      else {
        seen = true;
        since ??= this.#time.now();
        if (this.#time.now() - since >= SETTLE_MS) return { outcome: 'done', before, after };
      }
    } while (this.#time.now() - start < READBACK_MS);

    const failed = (reason: string): CommandResult => ({ outcome: 'failed', reason: reason.slice(0, 300), before, after });
    if (after === null) return failed('it cannot be read back, so what happened is not known');
    if (after === wanted) return failed('it did not stay readable long enough to be sure');
    if (error !== null && !seen) return failed(`the write failed: ${error}`);
    const said = command.control === 'charge-full' && command.value ? states!.get(this.#config.reason)?.state.trim() : '';
    const reason = said && !['unknown', 'unavailable'].includes(said) ? said : 'the site did not keep it';
    return refused(reason.slice(0, 300), before, after);
  }

  #read(): Promise<States | null> {
    return this.#ha.states().catch(() => null);
  }

  /** What a command wants, where that is read, and the one write that asks for it. */
  #target(command: Command): { wanted: Value; current: (s: States) => Value; write: () => Promise<void> } {
    const { chargeFull, finishBy, nightTarget } = this.#config;
    const { control, value: wanted } = command;
    if (control === 'charge-full') {
      return { wanted, current: (s) => onOff(s.get(chargeFull)), write: () => this.#writer.setChargeFull(command.value) };
    }
    if (control === 'finish-by') {
      return { wanted, current: (s) => timeOfDay(s.get(finishBy)), write: () => this.#writer.setFinishBy(command.value) };
    }
    return { wanted, current: (s) => number(s.get(nightTarget)), write: () => this.#writer.setNightTarget(command.value) };
  }
}

/** The command side of the agent, or nothing for a site whose config has no controls. */
export function commandRunner(config: Config, ha: Pick<HomeAssistant, 'states'>, token: string,
  platform: Pick<Platform, 'commands' | 'result'>, time: Timing = realTime, writeTimeoutMs?: number) {
  const { controls, homeAssistantUrl } = config;
  if (!controls) return undefined;
  const writer = new HomeAssistantWriter(homeAssistantUrl, token, controls, writeTimeoutMs);
  const executor = new Executor(controls, ha, writer, time);
  return new CommandRunner(platform, (command) => executor.execute(command), () => time.now());
}
