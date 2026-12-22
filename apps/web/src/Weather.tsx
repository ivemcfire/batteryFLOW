import type { ForecastDay } from '@batteryflow/contract';
import type { ReactNode } from 'react';

const COLUMN = 50;
const LINES = { top: 74, bottom: 128 };
const RAIN = { base: 204, height: 34 };

const CLOUD = 'M7 18a4 4 0 0 1-.6-7.95A6 6 0 0 1 18 11a3.5 3.5 0 0 1 0 7Z';
const SHORT_CLOUD = 'M7 14a4 4 0 0 1-.6-7.95A6 6 0 0 1 18 7a3.5 3.5 0 0 1 0 7Z';
const CONDITIONS: Record<ForecastDay['condition'], { text: string; icon: ReactNode }> = {
  sunny: { text: 'sunny', icon: <path className="w-sun" d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M5 19l2-2M17 7l2-2" /> },
  'partly-cloudy': { text: 'partly cloudy', icon: <><path className="w-sun" d="M15 7a4 4 0 0 1 6 5M17 1v2M23 7h-2M22 2l-1.5 1.5" /><path className="w-cloud" d={CLOUD} /></> },
  cloudy: { text: 'cloudy', icon: <path className="w-cloud" d={CLOUD} /> },
  rain: { text: 'rain', icon: <><path className="w-cloud" d={SHORT_CLOUD} /><path className="w-rain" d="M8 17l-1 4M12.5 17l-1 4M17 17l-1 4" /></> },
  snow: { text: 'snow', icon: <><path className="w-cloud" d={SHORT_CLOUD} /><path className="w-rain" d="M8 18v.01M12 18v.01M16 18v.01M10 21v.01M14 21v.01" /></> },
};

const mm = (v: number) => `${Number(v.toFixed(v < 10 ? 1 : 0))}`;
const localDate = (ts: number) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Drops days that have passed, so an old forecast never passes for today's. */
export const upcoming = (days: ForecastDay[], now: number) => days.filter((d) => d.date >= localDate(now)).slice(0, 7);

/** The days ahead: sky, highest and lowest temperature, and rain. */
export function Weather({ days, now }: { days: ForecastDay[]; now: number }) {
  if (days.length < 2) return null;
  const max = Math.max(...days.map((d) => d.highC));
  const min = Math.min(...days.map((d) => d.lowC));
  const wettest = Math.max(...days.map((d) => d.rainMm));
  const total = days.reduce((sum, d) => sum + d.rainMm, 0);
  const x = (i: number) => COLUMN * (i + 0.5);
  const y = (t: number) => LINES.bottom - ((t - min) / Math.max(1, max - min)) * (LINES.bottom - LINES.top);
  const line = (field: 'highC' | 'lowC') => days.map((d, i) => `${x(i)} ${y(d[field])}`);
  const today = localDate(now);
  const name = (d: ForecastDay, weekday: 'short' | 'long') =>
    d.date === today ? 'Today' : new Date(`${d.date}T12:00`).toLocaleDateString('en', { weekday });
  const summary = days
    .map((d) => `${name(d, 'long')}: ${CONDITIONS[d.condition].text}, ${Math.round(d.highC)}° / ${Math.round(d.lowC)}°${d.rainMm > 0 ? `, ${mm(d.rainMm)} mm of rain` : ''}`)
    .join('. ');

  return (
    <section className="card weather">
      <div className="weather-head">
        <h2 className="eyebrow">Weather</h2>
        <p className="note">{Math.round(max)}° / {Math.round(min)}° · {total > 0 ? `${mm(total)} mm rain` : 'no rain'}</p>
      </div>
      <svg viewBox={`0 0 ${COLUMN * days.length} ${total > 0 ? 208 : 156}`} role="img" aria-label={summary}>
        <defs>
          <linearGradient id="temperatures" x1="0" y1="0" x2="0" y2="1">
            <stop className="stop-high" offset="0" />
            <stop className="stop-low" offset="1" />
          </linearGradient>
        </defs>
        <path className="between" d={`M${line('highC').join('L')}L${line('lowC').reverse().join('L')}Z`} />
        <path className="t-high" d={`M${line('highC').join('L')}`} />
        <path className="t-low" d={`M${line('lowC').join('L')}`} />
        {days.map((d, i) => {
          const bar = wettest > 0 ? Math.max(2, (d.rainMm / wettest) * RAIN.height) : 0;
          return (
            <g key={d.date}>
              <text className={d.date === today ? 'day today' : 'day'} x={x(i)} y="13">{name(d, 'short')}</text>
              <g className="sky" transform={`translate(${x(i) - 11} 22) scale(${22 / 24})`}>{CONDITIONS[d.condition].icon}</g>
              <circle className="p-high" cx={x(i)} cy={y(d.highC)} r="3.5" />
              <circle className="p-low" cx={x(i)} cy={y(d.lowC)} r="3.5" />
              <text className="high" x={x(i)} y={y(d.highC) - 9}>{Math.round(d.highC)}°</text>
              <text x={x(i)} y={y(d.lowC) + 18}>{Math.round(d.lowC)}°</text>
              {d.rainMm > 0 && (
                <>
                  <path className="rain" d={`M${x(i) - 10} ${RAIN.base}v${-bar + 2}q0-2 2-2h16q2 0 2 2v${bar - 2}Z`} />
                  <text x={x(i)} y={RAIN.base - bar - 5}>{mm(d.rainMm)}</text>
                </>
              )}
            </g>
          );
        })}
      </svg>
    </section>
  );
}
