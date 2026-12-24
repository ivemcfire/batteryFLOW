import type { Command, Control, Controls as Reported, ControlState } from '@batteryflow/contract';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  chargeStart, demoApply, describe, lockOf, needsSignIn, outcomeOf, send, SIGN_IN_URL, statusOf, whenAt,
  type Demo, type Press,
} from './control.ts';
import { percent } from './format.ts';
import { ICONS } from './icons.tsx';

interface Props {
  site: string;
  simulated: boolean;
  controls: Reported & { state: ControlState };
  now: number;
  demo: Demo;
  onDemo: (demo: Demo) => void;
}

/** The night charge, as the house reports it. Every change is confirmed first, and shown only once the house says so. */
export function Controls({ site, simulated, controls, now, demo, onDemo }: Props) {
  const [asking, setAsking] = useState<Command | null>(null);
  const [presses, setPresses] = useState<Partial<Record<Control, Press>>>({});
  const busy = useRef(new Set<Control>()); // a second press can arrive before the button is disabled
  const set = (control: Control, press: Press | undefined) => setPresses((all) => ({ ...all, [control]: press }));

  // Back to the row that was pressed, or to its line while the button waits for an answer.
  const last = useRef<Control>(undefined);
  useEffect(() => {
    if (asking) last.current = asking.control;
    else if (last.current) {
      const row = document.getElementById(`row-${last.current}`);
      (row?.querySelector<HTMLElement>('button:not(:disabled)') ?? row)?.focus();
    }
  }, [asking]);

  const ask = (command: Command) => {
    set(command.control, undefined);
    setAsking(command);
  };
  const confirm = async (command: Command) => {
    const { control } = command;
    if (busy.current.has(control)) return;
    busy.current.add(control);
    set(control, { phase: 'sending' });
    const result = await send(site, command, simulated);
    busy.current.delete(control);
    if (result.phase === 'demo') onDemo(demoApply(demo, controls.state, command, now));
    set(control, result.phase === 'demo' ? undefined : result);
    if (result.phase === 'demo' || result.phase === 'sent') setAsking((open) => (open?.control === control ? null : open));
  };

  return (
    <>
      <ControlList controls={controls} presses={presses} now={now} onAsk={ask} />
      {asking && (
        <Sheet
          command={asking}
          state={controls.state}
          now={now}
          press={presses[asking.control]}
          signIn={needsSignIn(controls, now) || presses[asking.control]?.phase === 'signin'}
          locked={lockOf(controls, now)}
          onChange={setAsking}
          onConfirm={() => void confirm(asking)}
          onClose={() => setAsking(null)}
        />
      )}
    </>
  );
}

const Icon = ({ children }: { children: ReactNode }) =>
  <svg className="glyph" viewBox="0 0 24 24" aria-hidden="true">{children}</svg>;

interface ListProps {
  controls: Reported & { state: ControlState };
  presses: Partial<Record<Control, Press>>;
  now: number;
  onAsk: (command: Command) => void;
}

export function ControlList({ controls, presses, now, onAsk }: ListProps) {
  const { state, recent } = controls;
  const lock = lockOf(controls, now);
  const status = (control: Control) => statusOf(control, presses[control], recent);
  const [full, finish, night] = [status('charge-full'), status('finish-by'), status('night-target')];
  // The finish time is read when the charge to 100% is switched on, so it cannot change under one.
  const held = state.chargeFull || full?.open === true;

  const row = (
    control: Control, icon: ReactNode, name: string, result: ReturnType<typeof status>, value: ReactNode, command: Command,
    { locked = false, checked, under }: { locked?: boolean; checked?: boolean; under?: string | null } = {},
  ) => (
    <li id={`row-${control}`} tabIndex={-1}>
      <button
        type="button"
        role={checked === undefined ? undefined : 'switch'}
        aria-checked={checked}
        aria-describedby={`${control}-status`}
        disabled={lock !== null || locked || result?.open}
        onClick={() => onAsk(command)}
      >
        {icon}
        <span className="name">{name}{under && <small>{under}</small>}</span>
        {locked && <><Icon>{ICONS.lock}</Icon><span className="hidden">Locked while charging to 100%</span></>}
        {value}
      </button>
      <p id={`${control}-status`} className={`status ${result?.tone ?? ''}`} role="status">
        {result && <>{result.label}{result.detail && <span>{result.detail}</span>}</>}
      </p>
    </li>
  );

  return (
    <div className="controls">
      <section className="card">
        <h2 className="hidden">Night charge</h2>
        {lock && <p className="notice lock" role="alert"><Icon>{ICONS.lock}</Icon>{lock}</p>}
        <ul className="rows">
          {row('charge-full', <Icon>{ICONS.battery}</Icon>, 'Charge to 100%', full,
            <span className="switch" aria-hidden="true" />, { control: 'charge-full', value: !state.chargeFull },
            {
              checked: state.chargeFull,
              under: state.chargeFull && state.chargeFullUntil !== null ? `Until ${whenAt(state.chargeFullUntil, now, state.timeZone)}` : null,
            })}
          {row('finish-by', <Icon>{ICONS.clock}</Icon>, 'Finish by', finish,
            <b>{state.finishBy}</b>, { control: 'finish-by', value: state.finishBy }, { locked: held })}
          {row('night-target', <Icon>{ICONS.night}</Icon>, 'Night target, clear day', night,
            <b>{percent(state.nightTarget)}</b>, { control: 'night-target', value: nearest(state.nightTarget) })}
        </ul>
      </section>
      {recent.length > 0 && <Recent controls={controls} now={now} />}
    </div>
  );
}

/** The house may stand at a figure the app does not offer, so the picker starts at the closest one it does. */
const nearest = (v: number) => Math.min(90, Math.max(50, Math.round(v / 5) * 5));

function Recent({ controls: { recent, state }, now }: { controls: ListProps['controls']; now: number }) {
  return (
    <section className="card recent">
      <h2>Recent</h2>
      <ul>
        {recent.map((r) => {
          const { tone, label, detail } = outcomeOf(r);
          return (
            <li key={r.id}>
              <span>{describe(r.command)}</span>
              <span className={`result ${tone}`}>{tone === 'wait' ? 'Waiting' : label}</span>
              <small>{r.by}, {whenAt(r.sentAt, now, state.timeZone)}</small>
              {detail && <small className="detail">{detail}</small>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

interface SheetProps {
  command: Command;
  state: ControlState;
  now: number;
  press: Press | undefined;
  signIn: boolean;
  locked: string | null;
  onChange: (command: Command) => void;
  onConfirm: () => void;
  onClose: () => void;
}

/** Says what will happen, and only then sends. */
export function Sheet({ command, state, now, press, signIn, locked, onChange, onConfirm, onClose }: SheetProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);
  const { title, action, body, unchanged } = sheetText(command, state, now, onChange);
  const sending = press?.phase === 'sending';
  return (
    <dialog ref={dialog} className="sheet" aria-labelledby="sheet-title" onClose={onClose}>
      <h2 id="sheet-title">{title}</h2>
      {body}
      {press?.phase === 'error' && <p className="status warn" role="alert">{press.text}</p>}
      <div className="actions">
        <button type="button" onClick={onClose}>Cancel</button>
        {signIn ? (
          // Nothing is kept for afterwards: whoever returns presses again.
          <a className="primary" href={SIGN_IN_URL}>Sign in again</a>
        ) : (
          <button type="button" className="primary" disabled={sending || unchanged || locked !== null} onClick={onConfirm}>
            {sending ? 'Sending' : action}
          </button>
        )}
      </div>
      {locked && <p className="status warn" role="alert">{locked}</p>}
    </dialog>
  );
}

function sheetText(command: Command, state: ControlState, now: number, onChange: SheetProps['onChange']) {
  if (command.control === 'charge-full') {
    if (!command.value) {
      return { title: 'Stop charging to 100%?', action: 'Stop', unchanged: false, body: <p>The charge to 100% is called off.</p> };
    }
    const start = chargeStart(state, now);
    return {
      title: 'Charge to 100%?',
      action: 'Charge to 100%',
      unchanged: false,
      body: (
        <>
          <p className="big">{start.now ? 'Starts now' : `Starts tonight at ${start.from}`}</p>
          <p>Until {whenAt(start.until, now, state.timeZone)}</p>
          <p>Hours after {start.to} cost the day rate.</p>
        </>
      ),
    };
  }
  if (command.control === 'finish-by') {
    const valid = command.value >= '07:00' && command.value <= '12:59';
    return {
      title: 'Finish a 100% charge by',
      action: valid ? `Set ${command.value}` : '07:00 to 12:59',
      unchanged: !valid || command.value === state.finishBy,
      body: (
        <>
          <input
            type="time" min="07:00" max="12:59" aria-label="Finish by" value={command.value}
            onChange={(e) => onChange({ control: 'finish-by', value: e.target.value })}
          />
          <p>For every charge to 100%, automatic ones too.</p>
        </>
      ),
    };
  }
  return {
    title: 'Night target, clear day',
    action: `Set ${percent(command.value)}`,
    unchanged: command.value === state.nightTarget,
    body: (
      <>
        <p className="big">{percent(command.value)}</p>
        <input
          type="range" min={50} max={90} step={5} aria-label="Night target" aria-valuetext={percent(command.value)}
          value={command.value} onChange={(e) => onChange({ control: 'night-target', value: Number(e.target.value) })}
        />
        <p>Every night with a clear day ahead, not only tonight.</p>
      </>
    ),
  };
}
