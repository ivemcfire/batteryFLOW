import type { Point, Sample, SiteSummary } from '@batteryflow/contract';
import { useEffect, useState } from 'react';
import { kw, percent, time } from './format.ts';
import { TimeChart } from './TimeChart.tsx';
import { usePoll } from './usePoll.ts';

const STALE_MS = 2 * 60_000;
const IDLE_W = 30;

const batteryState = (w: number) => (w > IDLE_W ? 'Charging' : w < -IDLE_W ? 'Discharging' : 'Idle');
const gridState = (w: number) => (w > IDLE_W ? 'Importing' : w < -IDLE_W ? 'Exporting' : 'Not in use');

export function App() {
  const sites = usePoll<SiteSummary[]>('/api/v1/sites', 60_000);
  const site = sites.data?.[0];
  const base = site ? `/api/v1/sites/${site.id}` : null;
  const latest = usePoll<Sample>(base && `${base}/latest`, 10_000);
  const history = usePoll<Point[]>(base && `${base}/history?hours=24`, 60_000);

  // Re-render on a clock too, so data turns stale even when every request fails.
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, []);

  const s = latest.data;
  const stale = s !== null && now - s.ts > STALE_MS;

  return (
    <main>
      <header>
        <div>
          <p className="brand">batteryFLOW</p>
          <h1>{site?.name ?? 'Your system'}</h1>
        </div>
        {site?.simulated && <p className="badge">Simulated data</p>}
      </header>

      {!s && <p className="card">{latest.failed || sites.failed ? 'The system cannot be reached. Retrying.' : 'Loading…'}</p>}
      {stale && <p className="notice" role="alert">⚠ No new data since {time(s.ts)}. The figures below are the last ones received.</p>}

      {s && (
        <>
          <section className="tiles" aria-label="Right now">
            <div className="card tile wide">
              <h2>Battery</h2>
              <p className="value hero">{percent(s.soc)}</p>
              <div className="meter" role="meter" aria-label="Battery charge" aria-valuenow={Math.round(s.soc)} aria-valuemin={0} aria-valuemax={100}>
                <span style={{ width: `${s.soc}%` }} />
              </div>
              <p className="note">{batteryState(s.batteryW)}{Math.abs(s.batteryW) > IDLE_W && ` at ${kw(Math.abs(s.batteryW))}`}</p>
            </div>
            <Tile name="Solar" value={kw(s.pvW)} note={s.pvW > IDLE_W ? 'Producing' : 'No sun'} />
            <Tile name="House" value={kw(s.loadW)} note="In use" />
            <Tile name="Grid" value={kw(Math.abs(s.gridW))} note={gridState(s.gridW)} />
          </section>

          {history.data && history.data.length > 1 && <History points={history.data} />}
          {s.packs.length > 0 && <Packs sample={s} />}
          <p className="note">Last reading {time(s.ts)}</p>
        </>
      )}
    </main>
  );
}

function Tile({ name, value, note }: { name: string; value: string; note: string }) {
  return (
    <div className="card tile">
      <h2>{name}</h2>
      <p className="value">{value}</p>
      <p className="note">{note}</p>
    </div>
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
        series={[{ field: 'soc', name: 'Charge', slot: 1 }]}
        max={100}
        ticks={[0, 25, 50, 75, 100]}
        format={percent}
      />
      <TimeChart
        title="Solar and house power, last 24 hours"
        points={points}
        series={[{ field: 'loadW', name: 'House', slot: 1 }, { field: 'pvW', name: 'Solar', slot: 2 }]}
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
        <table>
          <thead>
            <tr><th>Pack</th><th>Charge</th><th>Voltage</th><th>Current</th><th>Temperature</th><th>Cell difference</th></tr>
          </thead>
          <tbody>
            {sample.packs.map((p) => (
              <tr key={p.id}>
                <th scope="row">{p.id.replace(/^pack-/, 'Pack ')}</th>
                <td>{percent(p.soc)}</td>
                <td>{p.voltage.toFixed(1)} V</td>
                <td>{p.current.toFixed(1)} A</td>
                <td>{p.tempC.toFixed(1)} °C</td>
                <td>{Math.round((p.cellMaxV - p.cellMinV) * 1000)} mV</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note">Cell difference is the gap between a pack's highest and lowest cell. A small, steady gap is healthy.</p>
    </section>
  );
}
