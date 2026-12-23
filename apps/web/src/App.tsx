import type { ForecastDay, Me, Point, Sample, SiteSummary } from '@batteryflow/contract';
import { useEffect, useState } from 'react';
import { Account } from './Account.tsx';
import { Home } from './Home.tsx';
import { cellDelta, kw, packName, percent, time } from './format.ts';
import { TimeChart } from './TimeChart.tsx';
import { usePoll } from './usePoll.ts';

const STALE_MS = 2 * 60_000;

const VIEWS = { home: 'Home', energy: 'Energy', battery: 'Battery' } as const;
type View = keyof typeof VIEWS;
const viewFromHash = (): View => {
  const name = location.hash.slice(1);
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

  const [view, setView] = useState(viewFromHash);
  useEffect(() => {
    const update = () => setView(viewFromHash());
    addEventListener('hashchange', update);
    return () => removeEventListener('hashchange', update);
  }, []);

  const s = latest.data;
  const stale = s !== null && now - s.ts > STALE_MS;

  const nav = (
    <nav aria-label="Sections">
      {(Object.keys(VIEWS) as View[]).map((v) => (
        <a key={v} href={`#${v}`} aria-current={v === view ? 'page' : undefined}>{VIEWS[v]}</a>
      ))}
    </nav>
  );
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
          {site?.simulated && <p className="badge">Simulated data</p>}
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
          {view === 'battery' && (s.packs.length > 0 ? <Packs sample={s} /> : <p className="card">This system does not report its packs separately.</p>)}
          <p className="note">Last reading {time(s.ts)}</p>
        </>
      )}
      {me?.loginEnabled ? <div className="bar">{nav}<Account user={me.user} /></div> : nav}
    </main>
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

function Packs({ sample }: { sample: Sample }) {
  return (
    <section className="card">
      <h2>Battery packs</h2>
      <div className="scroll">
        <table className="packs">
          <thead>
            <tr><th>Pack</th><th>Charge</th><th>Voltage</th><th>Current</th><th>Temperature</th><th>Cell difference</th></tr>
          </thead>
          <tbody>
            {sample.packs.map((p) => (
              <tr key={p.id}>
                <th scope="row">{packName(p.id)}</th>
                <td data-label="Charge">{percent(p.soc)}</td>
                <td data-label="Voltage">{p.voltage.toFixed(1)} V</td>
                <td data-label="Current">{p.current.toFixed(1)} A</td>
                <td data-label="Temperature">{p.tempC.toFixed(1)} °C</td>
                <td data-label="Cell difference">{cellDelta(p) === null ? '–' : `${cellDelta(p)} mV`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note">Cell difference is the gap between a pack's highest and lowest cell. A small, steady gap is healthy.</p>
    </section>
  );
}
