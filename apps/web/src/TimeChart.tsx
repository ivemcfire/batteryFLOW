import type { Point } from '@batteryflow/contract';
import { useLayoutEffect, useRef, useState } from 'react';
import { time } from './format.ts';

export interface Series {
  field: 'soc' | 'pvW' | 'loadW';
  name: string;
  slot: 'house' | 'solar' | 'battery';
}

interface Props {
  title: string;
  points: Point[];
  series: Series[];
  max: number;
  ticks: number[];
  format: (v: number) => string;
}

const HEIGHT = 220;
const PAD = { top: 10, right: 30, bottom: 24, left: 52 };
const MAX_GAP_MS = 20 * 60_000;

export function TimeChart({ title, points, series, max, ticks, format }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [active, setActive] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const first = points[0]?.ts ?? 0;
  const span = Math.max(1, (points.at(-1)?.ts ?? 1) - first);
  const plotW = Math.max(1, width - PAD.left - PAD.right);
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const x = (ts: number) => PAD.left + ((ts - first) / span) * plotW;
  const y = (v: number) => PAD.top + (1 - v / max) * plotH;

  // Missing data is drawn as a break, never bridged.
  const path = (field: Series['field']) =>
    points
      .map((p, i) => {
        const joined = i > 0 && p.ts - points[i - 1]!.ts <= MAX_GAP_MS;
        return `${joined ? 'L' : 'M'}${x(p.ts).toFixed(1)},${y(p[field]).toFixed(1)}`;
      })
      .join('');

  const hourMs = 3_600_000;
  const stepH = width < 360 ? 8 : width < 480 ? 6 : 3;
  const hours: number[] = [];
  for (let t = Math.ceil(first / hourMs) * hourMs; t <= first + span; t += hourMs) {
    if (new Date(t).getHours() % stepH === 0) hours.push(t);
  }

  const pick = (clientX: number) => {
    const left = box.current!.getBoundingClientRect().left;
    const ts = first + ((clientX - left - PAD.left) / plotW) * span;
    let best = 0;
    points.forEach((p, i) => {
      if (Math.abs(p.ts - ts) < Math.abs(points[best]!.ts - ts)) best = i;
    });
    setActive(best);
  };
  const move = (by: number) => setActive((i) => Math.max(0, Math.min(points.length - 1, (i ?? points.length - 1) + by)));
  const point = active === null ? undefined : points[active];

  return (
    <section className="card">
      <h2>{title}</h2>
      {series.length > 1 && (
        <ul className="legend">
          {series.map((s) => (
            <li key={s.field}>
              <span className={`key c-${s.slot}`} />
              {s.name}
            </li>
          ))}
        </ul>
      )}
      <div className="plot" ref={box}>
        <svg
          width={width}
          height={HEIGHT}
          role="img"
          tabIndex={0}
          aria-label={`${title}. Use the left and right arrow keys to read values.`}
          onPointerMove={(e) => pick(e.clientX)}
          onPointerLeave={() => setActive(null)}
          onBlur={() => setActive(null)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') move(-1);
            else if (e.key === 'ArrowRight') move(1);
            else return;
            e.preventDefault();
          }}
        >
          {ticks.map((t) => (
            <g key={t}>
              <line className={t === 0 ? 'axis' : 'grid'} x1={PAD.left} x2={width - PAD.right} y1={y(t)} y2={y(t)} />
              <text className="tick" x={PAD.left - 8} y={y(t) + 4} textAnchor="end">{format(t)}</text>
            </g>
          ))}
          {hours.map((t) => (
            <text key={t} className="tick" x={x(t)} y={HEIGHT - 6} textAnchor="middle">{time(t)}</text>
          ))}
          {series.map((s) => (
            <path key={s.field} className={`line c-${s.slot}`} d={path(s.field)} />
          ))}
          {point && (
            <>
              <line className="crosshair" x1={x(point.ts)} x2={x(point.ts)} y1={PAD.top} y2={HEIGHT - PAD.bottom} />
              {series.map((s) => (
                <circle key={s.field} className={`dot c-${s.slot}`} cx={x(point.ts)} cy={y(point[s.field])} r={4.5} />
              ))}
            </>
          )}
        </svg>
        {point && (
          <div className="tooltip" role="status" style={x(point.ts) > width / 2 ? { right: width - x(point.ts) + 12 } : { left: x(point.ts) + 12 }}>
            <span>{time(point.ts)}</span>
            {series.map((s) => (
              <span key={s.field}>
                <span className={`key c-${s.slot}`} />
                <strong>{format(point[s.field])}</strong> {s.name}
              </span>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
