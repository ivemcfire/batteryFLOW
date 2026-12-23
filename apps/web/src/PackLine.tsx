import type { Pack } from '@batteryflow/contract';
import { cellDelta, packName, percent } from './format.ts';

/** Every pack with its charge and the gap between its cells, as many as the site has. */
export function PackLine({ packs }: { packs: Pack[] }) {
  if (packs.length === 0) return null;
  return (
    <section className="card">
      <h2 className="hidden">Battery packs</h2>
      <ul className="pack-line">
        {packs.map((p) => {
          const delta = cellDelta(p);
          return (
            <li key={p.id}>
              <span title={packName(p.id)}>{packName(p.id)}</span>
              <b>{percent(p.soc)}</b>
              <span>{delta === null ? '–' : `${delta} mV`}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
