import type { ForecastDay, Point, Sample } from '@batteryflow/contract';
import { useState } from 'react';
import { routeEnergy, sinceMidnight, totals } from './energy.ts';
import { time } from './format.ts';
import { PowerFlow } from './PowerFlow.tsx';
import { upcoming, Weather } from './Weather.tsx';

const PERIODS = ['Today', 'Week', 'Month', 'Year'] as const;
type Period = (typeof PERIODS)[number];


interface Props {
  name: string;
  simulated: boolean;
  stale: boolean;
  sample: Sample;
  history: Point[] | null;
  historyFailed: boolean;
  forecast: ForecastDay[];
  bucketMs: number;
  now: number;
}

/** The power flow with live figures and today's totals, and the weather ahead. */
export function Home({ name, simulated, stale, sample: s, history, historyFailed, forecast, bucketMs, now }: Props) {
  const [period, setPeriod] = useState<Period>('Today');
  const points = history ? sinceMidnight(history, now) : [];
  // Only today can be totalled: the server keeps one day of history for this page.
  const today = period === 'Today' && points.length > 0 ? points : null;

  const first = points[0];
  const late = first && first.ts - new Date(now).setHours(0, 0, 0, 0) > 2 * bucketMs;
  // Only shown when the totals are missing or do not cover the whole day.
  const status = today
    ? late ? `since ${time(first.ts)}` : null
    : period === 'Today' && historyFailed ? 'History cannot be loaded' : 'Not enough history yet';

  return (
    <div className="home">
      <section className="card panel">
        <div className="head">
          <div>
            <p className="eyebrow">batteryFLOW</p>
            <h1>{name}</h1>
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
              <span>{p}</span>
            </label>
          ))}
        </fieldset>
        <p className="note" role="status">{status && `${period} · ${status}`}</p>

        <PowerFlow sample={s} today={today && { ...totals(today, bucketMs), routes: routeEnergy(today, bucketMs) }} />
      </section>
      <Weather days={upcoming(forecast, now)} now={now} />
    </div>
  );
}
