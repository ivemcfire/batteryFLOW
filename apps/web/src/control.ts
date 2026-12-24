import type { Command, CommandRecord, Control, Controls, ControlState } from '@batteryflow/contract';
import { percent } from './format.ts';

/** A house that has not reported for this long is not sent anything. */
const OFFLINE_MS = 2 * 60_000;
const DAY_MS = 86_400_000;

export const SIGN_IN_URL = '/api/v1/auth/login?fresh=1';

/** A tab for those who may press something, and for the demo, where pressing sends nothing. */
export const controlsShown = (controls: Controls | null, simulated: boolean) =>
  simulated || (controls?.state != null && controls.allowed);

/** Why nothing can be changed, null when it can. */
export function lockOf({ ts, state }: Pick<Controls, 'ts' | 'state'>, now: number) {
  if (ts === null || now - ts > OFFLINE_MS) return 'House offline';
  return state?.enabled ? null : 'Remote control is switched off at the house';
}

export const needsSignIn = ({ freshUntil }: Pick<Controls, 'freshUntil'>, now: number) => freshUntil === null || freshUntil <= now;

// The site's clock, whatever the zone of the browser. A "wall" time is what it reads, written down as if it were UTC.
function wall(ts: number, timeZone: string) {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  const p = Object.fromEntries(format.formatToParts(ts).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(p.year!, p.month! - 1, p.day, p.hour, p.minute);
}

/** The moment a wall time is reached. Asked twice, as the clocks may change in between. */
function instant(at: number, timeZone: string) {
  const offset = (ts: number) => wall(ts, timeZone) - Math.floor(ts / 60_000) * 60_000;
  return at - offset(at - offset(at));
}

const clockOf = (at: number) => new Date(at).toISOString().slice(11, 16);

/** A moment as the site's clock reads it, with the day where that is not today. */
export function whenAt(ts: number, now: number, timeZone: string) {
  const [at, here] = [wall(ts, timeZone), wall(now, timeZone)];
  const days = Math.floor(at / DAY_MS) - Math.floor(here / DAY_MS);
  const day = days === 0 ? 'today' : days === 1 ? 'tomorrow' : days === -1 ? 'yesterday'
    : new Date(at).toLocaleDateString('en', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return `${clockOf(at)} ${day}`;
}

/**
 * What switching the charge to 100% on would do now. It starts at once from the start of the night window until the
 * finish time, after the window's end too, and otherwise when the window next opens. It holds until the finish time.
 */
export function chargeStart({ nightWindow: { from, to }, finishBy, timeZone }: ControlState, now: number) {
  const here = wall(now, timeZone);
  const t = clockOf(here);
  const inWindow = from <= to ? t >= from && t < to : t >= from || t < to;
  const [hours, minutes] = finishBy.split(':').map(Number);
  let finish = Math.floor(here / DAY_MS) * DAY_MS + (hours! * 60 + minutes!) * 60_000;
  if (finish <= here) finish += DAY_MS;
  return { now: inWindow || (t >= to && t < finishBy), from, to, until: instant(finish, timeZone) };
}

export function describe({ control, value }: Command) {
  if (control === 'charge-full') return `Charge to 100% ${value ? 'on' : 'off'}`;
  if (control === 'finish-by') return `Finish by ${value}`;
  return `Night target ${percent(value)}`;
}

export interface Outcome {
  tone: 'wait' | 'done' | 'warn';
  label: string;
  detail?: string;
}

/** `expired` changed nothing, while `unanswered` and `failed` may have changed something. */
export function outcomeOf({ status, reason }: Pick<CommandRecord, 'status' | 'reason'>): Outcome {
  switch (status) {
    case 'pending':
    case 'collected': return { tone: 'wait', label: 'Waiting for the house' };
    case 'done': return { tone: 'done', label: 'Done' };
    case 'refused': return { tone: 'warn', label: 'Refused', detail: reason };
    case 'expired': return { tone: 'warn', label: 'Expired', detail: 'Nothing was changed' };
    case 'unanswered': return { tone: 'warn', label: 'No answer', detail: 'It may or may not have worked. Check the values shown' };
    case 'failed': return { tone: 'warn', label: 'Failed', detail: `${reason ? `${reason}. ` : ''}Check the values shown` };
  }
}

/** What became of the last press in this browser. */
export type Press = { phase: 'sending' } | { phase: 'sent'; id: string } | { phase: 'signin' } | { phase: 'error'; text: string };

/** What to say under a control, and whether it waits for an answer. Anyone's open command counts. */
export function statusOf(control: Control, press: Press | undefined, recent: CommandRecord[]): (Outcome & { open: boolean }) | null {
  if (press?.phase === 'sending') return { tone: 'wait', label: 'Sending', open: true };
  const mine = press?.phase === 'sent' ? recent.find((r) => r.id === press.id) : undefined;
  const record = recent.find((r) => r.command.control === control && (r.status === 'pending' || r.status === 'collected')) ?? mine;
  if (record) {
    const outcome = outcomeOf(record);
    return { ...outcome, open: outcome.tone === 'wait' };
  }
  if (press?.phase === 'sent') return { tone: 'wait', label: 'Waiting for the house', open: true }; // not in the list yet
  if (press?.phase === 'error') return { tone: 'warn', label: press.text, open: false };
  return null;
}

/** Sends a command. For a simulated site nothing is ever sent. */
export async function send(site: string, command: Command, simulated: boolean, request: typeof fetch = fetch):
  Promise<Exclude<Press, { phase: 'sending' }> | { phase: 'demo' }> {
  if (simulated) return { phase: 'demo' };
  const unsure = { phase: 'error', text: 'No answer from the server. Check recent commands' } as const;
  try {
    const res = await request(`/api/v1/sites/${site}/commands`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command),
    });
    if (res.status === 202) return { phase: 'sent', id: ((await res.json()) as { id: string }).id };
    if (res.status === 401) return { phase: 'signin' };
    if (res.status === 409) return { phase: 'error', text: 'Not sent: one is already waiting' };
    if (res.status === 503) return { phase: 'error', text: 'Not sent: control is not available' };
    if (res.status < 500) return { phase: 'error', text: 'Not sent: the server refused it' };
    return unsure;
  } catch {
    return unsure;
  }
}

/** The demo's own changes, held in this browser only. */
export interface Demo {
  changes: Partial<ControlState>;
  recent: CommandRecord[];
}

export const NO_DEMO: Demo = { changes: {}, recent: [] };

const START: ControlState = {
  enabled: true, chargeFull: false, chargeFullUntil: null, finishBy: '09:00', nightTarget: 70,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, nightWindow: { from: '22:00', to: '06:00' },
};

/** The demo as the page shows it: what the API reports, or made-up values, with the visitor's changes on top. */
export function demoControls(controls: Controls | null, demo: Demo, now: number): Controls {
  const state = { ...(controls?.state ?? START), enabled: true, ...demo.changes };
  return { ts: now, state, allowed: true, freshUntil: Infinity, recent: demo.recent };
}

export function demoApply(demo: Demo, state: ControlState, command: Command, now: number): Demo {
  const { control, value } = command;
  const changes: Partial<ControlState> =
    control === 'charge-full' ? { chargeFull: value, chargeFullUntil: value ? chargeStart(state, now).until : null }
      : control === 'finish-by' ? { finishBy: value }
        : { nightTarget: value };
  const record: CommandRecord = { id: `demo-${demo.recent.length}`, command, by: 'You', sentAt: now, status: 'done' };
  return { changes: { ...demo.changes, ...changes }, recent: [record, ...demo.recent].slice(0, 20) };
}
