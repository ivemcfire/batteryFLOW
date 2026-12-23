import type { Costs, PeriodCosts } from '@batteryflow/contract';
import type { ReactNode } from 'react';
import { labelOf, PERIODS, periodStart } from './energy.ts';
import { ARROWS, ICONS } from './icons.tsx';
import { usePoll } from './usePoll.ts';

/** A year that begins later than this into it says so. */
const LATE_MS = 86_400_000;
const REFRESH_MS = 5 * 60_000;

const kwh = (v: number) => {
  const digits = v < 99.95 ? 1 : 0;
  return v.toLocaleString('en', { minimumFractionDigits: digits, maximumFractionDigits: digits });
};

type Money = NonNullable<PeriodCosts['money']>;
/** The amounts of one period as shown. Large ones go without cents, and the parts still add up to the total. */
export function amounts(money: Money, currency: string): Record<keyof Money, string> {
  const digits = Object.values(money).some((v) => Math.abs(v) >= 99.995) ? 0 : 2;
  const unit = 10 ** digits;
  const whole = (v: number) => Math.round(v * unit);
  const format = new Intl.NumberFormat('en', {
    style: 'currency', currency, currencyDisplay: 'narrowSymbol', minimumFractionDigits: digits, maximumFractionDigits: digits,
  });
  const text = (units: number) => format.format(units / unit + 0).replace('-', '−');
  const [saved, stored] = [whole(money.saved), whole(money.stored)];
  return {
    cost: text(whole(money.cost)), income: text(whole(money.income)),
    solar: text(saved - stored), stored: text(stored), saved: text(saved),
  };
}

const Glyph = ({ className = '', size = 24, children }: { className?: string; size?: number; children: ReactNode }) =>
  <svg className={`glyph ${className}`} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">{children}</svg>;

/** What went to and from the grid, and what was saved, for every period at once. */
export function CostCard({ base, simulated, now }: { base: string; simulated: boolean; now: number }) {
  const url = `${base}/costs?from=${PERIODS.map((p) => periodStart(p, now, simulated))}`;
  // Rolling periods move on every quarter of an hour, and the card stays while they do.
  const { data, failed } = usePoll<Costs>(url, REFRESH_MS, simulated ? base : url);
  if (data?.since != null) return <CostTable costs={data} yearStart={periodStart('Year', now, simulated)} simulated={simulated} />;
  return failed && !data ? <p className="card note">Costs cannot be loaded. Retrying.</p> : null;
}

export function CostTable({ costs: { currency, since, periods }, yearStart, simulated }: { costs: Costs; yearStart: number; simulated: boolean }) {
  const money = periods.map((p) => (p.money && currency ? amounts(p.money, currency) : null));
  const priced = money.every((m) => m !== null);
  const cells = (field: keyof Money) => money.map((m, i) => <td key={PERIODS[i]}>{m?.[field]}</td>);
  const grid = (way: 'right' | 'left', name: string, energy: 'importedKwh' | 'exportedKwh', amount: 'cost' | 'income') => (
    <tr>
      <th scope="row" className="c-grid">
        <Glyph>{ICONS.grid}</Glyph><Glyph className="way" size={16}>{ARROWS[way]}</Glyph>
        <span className="hidden">{name}</span>
        <small>kWh</small>
      </th>
      {periods.map((p, i) => <td key={PERIODS[i]}>{kwh(p[energy])}{money[i] && <small>{money[i][amount]}</small>}</td>)}
    </tr>
  );
  return (
    <section className="card costs">
      <table>
        <thead>
          <tr>
            <th className="eyebrow">{priced ? 'Cost' : 'Grid'}</th>
            {PERIODS.map((p) => <th key={p} scope="col">{labelOf(p, simulated)}</th>)}
          </tr>
        </thead>
        <tbody>
          {grid('right', 'From the grid', 'importedKwh', 'cost')}
          {grid('left', 'To the grid', 'exportedKwh', 'income')}
          {priced && (
            <>
              <tr className="solar">
                <th scope="row" className="c-solar"><Glyph>{ICONS.solar}</Glyph><span className="hidden">Saved by solar</span></th>
                {cells('solar')}
              </tr>
              <tr className="stored">
                <th scope="row" className="c-battery">
                  <Glyph>{ICONS.battery}</Glyph><Glyph className="small">{ICONS.night}</Glyph>
                  <span className="hidden">Saved by charging at night</span>
                </th>
                {cells('stored')}
              </tr>
              <tr className="saved"><th scope="row">Saved</th>{cells('saved')}</tr>
            </>
          )}
        </tbody>
      </table>
      {since! - yearStart > LATE_MS && (
        <p className="note">Since {new Date(since!).toLocaleDateString('en', { day: 'numeric', month: 'long' })}</p>
      )}
    </section>
  );
}
