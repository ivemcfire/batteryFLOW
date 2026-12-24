import { ControlState } from '@batteryflow/contract';
import type { ControlsConfig } from './config.ts';
import type { State } from './home-assistant.ts';

// How the helpers of the controls are read. Null is "cannot tell", and nothing is ever assumed in its place.

export function onOff(state: State | undefined) {
  if (state?.state === 'on') return true;
  return state?.state === 'off' ? false : null;
}

/** Only from a helper that holds a time and no date, so that nothing else is ever taken for the finish time. */
export function timeOfDay(state: State | undefined) {
  if (state?.attributes.has_date !== false || state.attributes.has_time !== true) return null;
  return /^([01]\d|2[0-3]):[0-5]\d(:\d\d)?$/.test(state.state) ? state.state.slice(0, 5) : null;
}

export function number(state: State | undefined) {
  const value = state?.state.trim() ? Number(state.state) : NaN;
  return Number.isFinite(value) ? value : null;
}

/** A moment, from the attribute: the state itself is the house's wall time, which this process does not live in. */
function moment(state: State | undefined) {
  const seconds = state?.attributes.timestamp;
  return typeof seconds === 'number' && state!.state !== 'unavailable' ? Math.round(seconds * 1000) : null;
}

/** What the controls stand at, or nothing when any of it cannot be read. */
export function toControls(config: ControlsConfig, states: Map<string, State>, now: number): ControlState | undefined {
  const chargeFull = onOff(states.get(config.chargeFull));
  const until = moment(states.get(config.chargeFullUntil));
  const reason = states.get(config.reason)?.state;
  if (until === null || reason === undefined || reason === 'unavailable') return undefined;
  const controls = ControlState.safeParse({
    enabled: onOff(states.get(config.enabled)),
    chargeFull,
    chargeFullUntil: chargeFull && until > now ? until : null,
    finishBy: timeOfDay(states.get(config.finishBy)),
    nightTarget: number(states.get(config.nightTarget)),
    timeZone: config.timeZone,
    nightWindow: config.nightWindow,
  });
  return controls.success ? controls.data : undefined;
}
