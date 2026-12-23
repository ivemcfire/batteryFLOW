import type { Energy, ForecastDay, Sample } from '@batteryflow/contract';
import { useState, type ReactNode } from 'react';
import { labelOf, PERIODS, periodStart, type Period } from './energy.ts';
import { time } from './format.ts';
import { CostCard } from './CostCard.tsx';
import { PackLine } from './PackLine.tsx';
import { PowerFlow } from './PowerFlow.tsx';
import { usePoll } from './usePoll.ts';
import { upcoming, Weather } from './Weather.tsx';

/** Totals that begin later than this into a period say so. */
const LATE_MS = 15 * 60_000;
const moment = (ts: number, period: Period) =>
  period === 'Today' ? time(ts) : new Date(ts).toLocaleDateString('en', { day: 'numeric', month: 'long' });

interface Props {
  /** Address of the site in the API. */
  base: string;
  title: ReactNode;
  simulated: boolean;
  stale: boolean;
  sample: Sample;
  forecast: ForecastDay[];
  now: number;
}

/** The power flow with live figures and the totals for a period, the weather ahead, costs and packs. */
export function Home({ base, title, simulated, stale, sample: s, forecast, now }: Props) {
  const [period, setPeriod] = useState<Period>('Today');
  const from = periodStart(period, now, simulated);
  const url = `${base}/energy?from=${from}`;
  // Rolling totals move on every quarter of an hour, and stay on screen while they do.
  const { data: energy, failed } = usePoll<Energy>(url, 60_000, simulated ? `${base} ${period}` : url);
  const counted = energy?.since != null ? energy : null;
  // Only shown when the totals are missing or do not cover the whole period.
  const status = counted
    ? counted.since! - from > LATE_MS ? `since ${moment(counted.since!, period)}` : null
    : failed ? 'Totals cannot be loaded' : energy ? 'Not enough history yet' : null;

  return (
    <div className="home">
      <section className="card panel">
        <div className="head">
          <div>
            <p className="eyebrow">batteryFLOW</p>
            <h1>{title}</h1>
          </div>
          <div className="pills">
            <p className={stale ? 'pill stale' : 'pill'}>{stale ? 'Not live' : 'Live'}</p>
            {simulated && <p className="badge">Simulated data</p>}
          </div>
        </div>

        <fieldset className="periods">
          <legend className="hidden">Period for totals</legend>
          {PERIODS.map((p) => (
            <label key={p}>
              <input type="radio" name="period" className="hidden" checked={p === period} onChange={() => setPeriod(p)} />
              <span>{labelOf(p, simulated)}</span>
            </label>
          ))}
        </fieldset>
        <p className="note" role="status">{status && `${labelOf(period, simulated)} · ${status}`}</p>

        <PowerFlow sample={s} energy={counted && counted.kwh} />
      </section>
      <div className="side">
        <Weather days={upcoming(forecast, now)} now={now} />
        <CostCard base={base} simulated={simulated} now={now} />
        <PackLine packs={s.packs} />
      </div>
    </div>
  );
}
