import type { Controls as Reported, ForecastDay, Me, Point, Sample, SiteSummary } from '@batteryflow/contract';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Account } from './Account.tsx';
import { controlsShown, demoControls, NO_DEMO, type Demo } from './control.ts';
import { Controls } from './Controls.tsx';
import { Home } from './Home.tsx';
import { kw, percent, time } from './format.ts';
import { Packs } from './Packs.tsx';
import { TimeChart } from './TimeChart.tsx';
import { usePoll } from './usePoll.ts';

const STALE_MS = 2 * 60_000;

const VIEWS = { home: 'Home', energy: 'Energy', battery: 'Battery', controls: 'Controls' } as const;
type View = keyof typeof VIEWS;
/** `#battery/pack-1` is the Battery view at one pack. */
const viewFrom = (hash: string): View => {
  const name = hash.slice(1).split('/')[0]!;
  return name in VIEWS ? (name as View) : 'home';
};

export function App() {
  const sites = usePoll<SiteSummary[]>('/api/v1/sites', 60_000);
  const me = usePoll<Me>('/api/v1/me', 60_000).data;
  const [chosen, choose] = useState(() => localStorage.getItem('site'));
  const site = sites.data?.find((s) => s.id === chosen) ?? sites.data?.[0];
  const title = sites.data && sites.data.length > 1 ? (
    <select aria-label="House" value={site!.id} onChange={(e) => { localStorage.setItem('site', e.target.value); choose(e.target.value); }}>
      {sites.data.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
    </select>
  ) : (site?.name ?? 'Your system');
  const base = site ? `/api/v1/sites/${site.id}` : null;
  const latest = usePoll<Sample>(base && `${base}/latest`, 10_000);
  const history = usePoll<Point[]>(base && `${base}/history?hours=24`, 5 * 60_000); // its points are as far apart
  const forecast = usePoll<ForecastDay[]>(base && `${base}/forecast`, 10 * 60_000);

  // Re-render on a clock too, so data turns stale even when every request fails.
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, []);

  const [hash, setHash] = useState(location.hash);
  const asked = viewFrom(hash);
  const simulated = site?.simulated ?? false;
  // Asked often only while it is on the screen. Elsewhere it decides whether there is a tab for it at all.
  const controls = usePoll<Reported>(base && `${base}/controls`, asked === 'controls' ? 3_000 : 60_000, base);
  const [demos, setDemos] = useState<Record<string, Demo>>({});
  const demo = (site && demos[site.id]) || NO_DEMO;
  const shown = simulated ? demoControls(controls.data, demo, now) : controls.data;
  const hasControls = controlsShown(controls.data, simulated);
  // Back from signing in, the address says Controls before it is known whether there are any.
  const pending = !simulated && !controls.data && !controls.failed;
  const view = asked === 'controls' && !hasControls && !pending ? 'home' : asked;
  const left = useRef(new Map<View, number>()); // how far down each view was when it was left
  useEffect(() => {
    const update = (e: HashChangeEvent) => {
      left.current.set(viewFrom(new URL(e.oldURL).hash), scrollY);
      setHash(location.hash);
    };
    addEventListener('hashchange', update);
    return () => removeEventListener('hashchange', update);
  }, []);

  const s = latest.data;
  const ready = s !== null;
  useLayoutEffect(() => {
    // The Battery view finds its own place, at the pack in the address.
    if (ready && view !== 'battery') scrollTo(0, left.current.get(view) ?? 0);
  }, [ready, view]);
  const stale = s !== null && now - s.ts > STALE_MS;

  const nav = <Nav view={view} controls={hasControls} />;
  const nothing = sites.data?.length === 0
    ? me?.loginEnabled && !me.user ? 'Sign in to see your house.' : 'There is no house to show.'
    : latest.failed || sites.failed ? 'The system cannot be reached. Retrying.' : 'Loading…';

  return (
    <main>
      {/* The Home panel carries its own heading. */}
      {(view !== 'home' || !s) && (
        <header>
          <div>
            <p className="brand">batteryFLOW</p>
            <h1>{title}</h1>
          </div>
          {simulated && <p className="badge">{view === 'controls' ? 'Demo' : 'Simulated data'}</p>}
        </header>
      )}

      {!s && <p className="card">{nothing}</p>}
      {stale && <p className="notice" role="alert">⚠ No new data since {time(s.ts)}. The figures below are the last ones received.</p>}

      {s && (
        <>
          {view === 'home' && (
            <Home
              key={base}
              base={base!}
              title={title}
              simulated={site?.simulated ?? false}
              stale={stale}
              sample={s}
              forecast={forecast.data ?? []}
              now={now}
            />
          )}
          {view === 'energy' && (history.data && history.data.length > 1
            ? <History points={history.data} />
            : <p className="card">{history.failed ? 'History cannot be loaded. Retrying.' : 'Not enough history yet.'}</p>)}
          {view === 'battery' && (s.packs.length > 0 ? <Packs key={base} base={base!} sample={s} hash={hash} /> : <p className="card">This system does not report its packs separately.</p>)}
          {view === 'controls' && (shown?.state
            ? <Controls key={base} site={site!.id} simulated={simulated} controls={{ ...shown, state: shown.state }} now={now} demo={demo} onDemo={(d) => setDemos((all) => ({ ...all, [site!.id]: d }))} />
            : <p className="card">Loading…</p>)}
          <p className="note">Last reading {time(s.ts)}</p>
        </>
      )}
      {me?.loginEnabled ? <div className="bar">{nav}<Account user={me.user} /></div> : nav}
    </main>
  );
}

export function Nav({ view, controls }: { view: View; controls: boolean }) {
  return (
    <nav aria-label="Sections">
      {(Object.keys(VIEWS) as View[]).filter((v) => v !== 'controls' || controls).map((v) => (
        <a key={v} href={`#${v}`} aria-current={v === view ? 'page' : undefined}>{VIEWS[v]}</a>
      ))}
    </nav>
  );
}

function History({ points }: { points: Point[] }) {
  const peak = Math.max(...points.map((p) => Math.max(p.pvW, p.loadW)));
  const step = [500, 1000, 2000, 5000, 10_000].find((v) => peak / v <= 5) ?? Math.ceil(peak / 5000) * 1000;
  const max = Math.max(step, Math.ceil(peak / step) * step);
  const ticks = Array.from({ length: Math.round(max / step) + 1 }, (_, i) => i * step);
  const hourly = points.filter((p, i) => i === 0 || new Date(p.ts).getHours() !== new Date(points[i - 1]!.ts).getHours());
  return (
    <>
      <TimeChart
        title="Battery charge, last 24 hours"
        points={points}
        series={[{ field: 'soc', name: 'Charge', slot: 'battery' }]}
        max={100}
        ticks={[0, 25, 50, 75, 100]}
        format={percent}
      />
      <TimeChart
        title="Solar and house power, last 24 hours"
        points={points}
        series={[{ field: 'loadW', name: 'House', slot: 'house' }, { field: 'pvW', name: 'Solar', slot: 'solar' }]}
        max={max}
        ticks={ticks}
        format={(v) => `${(v / 1000).toFixed(1)} kW`}
      />
      <details className="card">
        <summary>Show history as a table</summary>
        <div className="scroll">
          <table>
            <thead><tr><th>Time</th><th>Charge</th><th>Solar</th><th>House</th></tr></thead>
            <tbody>
              {hourly.map((p) => (
                <tr key={p.ts}><th scope="row">{time(p.ts)}</th><td>{percent(p.soc)}</td><td>{kw(p.pvW)}</td><td>{kw(p.loadW)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}
