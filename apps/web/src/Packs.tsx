import type { Pack, PackDetails, Packs as Details, Sample } from '@batteryflow/contract';
import { useLayoutEffect } from 'react';
import { cellDelta, packName, percent, temperature } from './format.ts';
import { ARROWS, STATS } from './icons.tsx';
import { usePoll } from './usePoll.ts';

/** Details this much older than the reading beside them are not shown with it. */
const OLD_MS = 2 * 60_000;

/** One section for every pack. The details are asked for only while this is on the screen. */
export function Packs({ base, sample, hash }: { base: string; sample: Sample; hash: string }) {
  const { data, failed } = usePoll<Details>(`${base}/packs`, 10_000);
  // Shown only once complete, or the pack to go to would move away while the ones above it grow.
  const ready = data !== null || failed;
  useLayoutEffect(() => {
    if (!ready) return;
    const pack = document.getElementById(hash.slice(1));
    if (pack) {
      pack.scrollIntoView();
      pack.focus({ preventScroll: true });
    } else {
      scrollTo(0, 0); // not returned: it gives a promise in newer browsers, which React would take for a cleanup
    }
  }, [hash, ready]);
  if (!ready) return null;
  const fresh = data?.ts != null && sample.ts - data.ts < OLD_MS ? data.packs : [];
  return sample.packs.map((p) => <PackSection key={p.id} pack={p} details={fresh.find((d) => d.id === p.id)} />);
}

/** Where the address `#battery/<pack>` leads. */
export const packAnchor = (id: string) => `battery/${id}`;

/** Never "−0". */
const signed = (v: number, digits: number) => (Number(v.toFixed(digits)) + 0).toFixed(digits).replace('-', '−');

export function PackSection({ pack: p, details: d }: { pack: Pack; details: PackDetails | undefined }) {
  const cells = d?.cells ?? [];
  const known = cells.filter((v) => v !== null);
  const average = known.length > 0 && known.length === cells.length ? known.reduce((a, b) => a + b, 0) / known.length : null;
  const delta = cellDelta(p);
  const watts = p.voltage * p.current;
  // Null is shown as a dash. Undefined, for what this pack does not report at all, is left out.
  const stats: [keyof typeof STATS, string, string | null | undefined][] = [
    ['voltage', 'Voltage', `${p.voltage.toFixed(2)} V`],
    ['current', 'Current', `${signed(p.current, 1)} A`],
    ['power', 'Power', Math.abs(watts) < 999.5 ? `${signed(watts, 0)} W` : `${signed(watts / 1000, 2)} kW`],
    ['soc', 'SOC', percent(p.soc)],
    ['remaining', 'Remaining', d?.remainingAh === undefined ? undefined : `${d.remainingAh.toFixed(0)} Ah`],
    ['cycles', 'Cycles', d?.cycles?.toFixed(0)],
    ['average', 'Average cell', average === null ? null : `${average.toFixed(3)} V`],
    ['delta', 'Delta', delta === null ? null : `${delta} mV`],
  ];
  const name = packName(p.id);
  return (
    <section className="card pack" id={packAnchor(p.id)} tabIndex={-1} aria-label={name}>
      <h2>{name}</h2>
      <ul className="chips">
        {(d?.temps.length ? d.temps : [{ name: undefined, c: p.tempC }]).map((t, i) => (
          <li key={i}><span className="hidden">Temperature </span>{t.name && `${t.name} `}{temperature(t.c)}</li>
        ))}
        {d?.balancing && (
          <li className={d.balancing.on ? 'on' : 'off'}>
            {d.balancing.on ? 'Balancing' : 'Balancing off'}
            {d.balancing.on && d.balancing.currentA !== undefined && ` ${Math.abs(d.balancing.currentA).toFixed(1)} A`}
            {d.balancing.on && d.balancing.percent !== undefined && ` ${percent(d.balancing.percent)}`}
          </li>
        )}
        {d?.heating && <li className="hot">Heating</li>}
      </ul>
      <div className={cells.length > 0 ? 'pack-body' : undefined}>
        <dl className="stats">
          {stats.map(([icon, label, value]) => value !== undefined && (
            <div key={icon}>
              <dt><svg viewBox="0 0 24 24" aria-hidden="true">{STATS[icon]}</svg>{label}</dt>
              <dd>{value ?? '–'}</dd>
            </div>
          ))}
        </dl>
        {cells.length > 0 && <Cells cells={cells} />}
      </div>
    </section>
  );
}

/** Numbered voltages, read down each column. The lowest and the highest have an arrow besides their colour. */
function Cells({ cells }: { cells: (number | null)[] }) {
  const known = cells.filter((v) => v !== null);
  const [min, max] = [Math.min(...known), Math.max(...known)];
  const mark = (i: number) => {
    if (min === max) return null;
    return i === cells.indexOf(min) ? 'low' : i === cells.indexOf(max) ? 'high' : null;
  };
  return (
    <ol className="cells" aria-label="Cell voltages" style={{ gridTemplateRows: `repeat(${Math.ceil(cells.length / 3)}, auto)` }}>
      {cells.map((v, i) => {
        const end = mark(i);
        return (
          <li key={i} className={end ?? undefined}>
            <span>{i + 1}</span>
            {v === null ? '–' : `${v.toFixed(3)} V`}
            {end && <svg viewBox="0 0 16 16" aria-hidden="true">{ARROWS[end === 'low' ? 'down' : 'up']}</svg>}
            {end && <span className="hidden">{end === 'low' ? ' lowest' : ' highest'}</span>}
          </li>
        );
      })}
    </ol>
  );
}
