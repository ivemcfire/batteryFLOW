import type { Costs, Pack, PackDetails } from '@batteryflow/contract';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { amounts, CostTable } from '../src/CostCard.tsx';
import { PackLine } from '../src/PackLine.tsx';
import { PackSection } from '../src/Packs.tsx';

const money = { cost: 1.2, income: 0.3, solar: 2.344, stored: 1.114, saved: 3.458 };

describe('amounts', () => {
  it('still add up after rounding', () => {
    expect(amounts(money, 'EUR')).toEqual({ cost: '€1.20', income: '€0.30', solar: '€2.35', stored: '€1.11', saved: '€3.46' });
  });
  it('show a loss as negative, and never a negative nothing', () => {
    expect(amounts({ ...money, solar: 0.001, stored: -1.391, saved: -1.39 }, 'EUR')).toMatchObject({ solar: '€0.00', stored: '−€1.39', saved: '−€1.39' });
    expect(amounts({ ...money, stored: -0.001, saved: 2 }, 'EUR').stored).toBe('€0.00');
  });
  it('go without cents from a hundred up, for the whole period', () => {
    expect(amounts({ cost: 1204.4, income: 3.2, solar: 300.6, stored: 80.3, saved: 380.9 }, 'EUR'))
      .toEqual({ cost: '€1,204', income: '€3', solar: '€301', stored: '€80', saved: '€381' });
  });
});

describe('cost card', () => {
  const START = new Date(2026, 0, 1).getTime();
  const costs = (more: Partial<Costs> = {}): Costs => ({
    currency: 'EUR', since: START, periods: [1, 2, 3, 1400.4].map((v) => ({ importedKwh: v, exportedKwh: 0, money })), ...more,
  });
  const draw = (c: Costs, simulated = false) => renderToStaticMarkup(<CostTable costs={c} yearStart={START} simulated={simulated} />);

  it('has a column for each period and five rows, all named for screen readers', () => {
    const html = draw(costs());
    expect([...html.matchAll(/scope="col">([^<]*)/g)].map((m) => m[1])).toEqual(['Today', '3 days', 'Month', 'Year']);
    for (const name of ['From the grid', 'To the grid', 'Saved by solar', 'Saved by charging at night', 'Saved']) expect(html).toContain(`>${name}<`);
    expect(html).toContain('<td>1.0<small>€1.20</small></td>');
    expect(html).toContain('<td>1,400<small>');
    expect(html).not.toContain('Since');
  });

  it('calls the first period of a simulated site a day, as it is not today', () => {
    expect([...draw(costs(), true).matchAll(/scope="col">([^<]*)/g)].map((m) => m[1])).toEqual(['Day', '3 days', 'Month', 'Year']);
  });

  it('shows energy only without a tariff', () => {
    const html = draw(costs({ currency: null, periods: costs().periods.map((p) => ({ ...p, money: null })) }));
    expect(html).toContain('<td>1.0</td>');
    expect(html).not.toMatch(/€|Saved|Cost/);
  });

  it('says when the year is not complete', () => {
    expect(draw(costs({ since: new Date(2026, 10, 13).getTime() }))).toContain('Since November 13');
  });
});

const pack = (id: string, more: Partial<Pack> = {}): Pack =>
  ({ id, soc: 61.6, capacityAh: 280, voltage: 53, current: 0, tempC: 14, cellMinV: 3.301, cellMaxV: 3.312, ...more });

describe('pack line', () => {
  const draw = (packs: Pack[]) => renderToStaticMarkup(<PackLine packs={packs} />);

  it('shows every pack there is by its own name', () => {
    expect(draw([])).toBe('');
    for (const n of [1, 3, 5, 16]) expect(draw(Array.from({ length: n }, (_, i) => pack(`pack-${i + 1}`))).match(/<li/g)).toHaveLength(n);
    const html = draw([pack('garage')]);
    for (const text of ['garage', '62%', '11 mV']) expect(html).toContain(`>${text}<`);
  });

  it('leads to the details of each pack', () => {
    expect([...draw([pack('pack-1'), pack('garage')]).matchAll(/href="([^"]*)/g)].map((m) => m[1])).toEqual(['#battery/pack-1', '#battery/garage']);
  });

  it('shows a dash for an unknown gap, and 0 for a real one', () => {
    expect(draw([pack('a', { cellMinV: undefined })])).toContain('<span>–</span>');
    expect(draw([pack('a', { cellMinV: 3.3, cellMaxV: 3.3 })])).toContain('>0 mV<');
  });
});

describe('pack section', () => {
  const cells = [3.301, 3.305, null, 3.312, 3.301];
  const full: PackDetails = {
    id: 'pack-1', temps: [{ c: 14.5 }, { name: 'MOS', c: -1 }], cells: cells.map((v) => v ?? 3.305), remainingAh: 172.5, cycles: 212,
    balancing: { on: true, currentA: -1.28, percent: 60 }, heating: true,
  };
  const draw = (details?: PackDetails, more: Partial<Pack> = {}) =>
    renderToStaticMarkup(<PackSection pack={pack('pack-1', { current: -2.5, ...more })} details={details} />);
  const text = (html: string) => html.replace(/<[^>]*>/g, '|').replace(/\|+/g, '|');

  it('shows everything a pack reports', () => {
    const shown = text(draw(full));
    for (const part of ['MOS −1.0 °C', 'Balancing 1.3 A 60%', 'Heating', 'Voltage|53.00 V', 'Current|−2.5 A', 'Power|−133 W', 'SOC|62%', 'Remaining|173 Ah', 'Cycles|212', 'Average cell|3.305 V', 'Delta|11 mV']) {
      expect(shown).toContain(part);
    }
  });

  it('marks one lowest and one highest cell in more than colour', () => {
    const html = draw(full);
    expect(html).toMatch(/class="low"><span>1<\/span>3\.301 V<svg.*?<span class="hidden"> lowest/);
    expect(html).toMatch(/class="high"><span>4<\/span>3\.312 V<svg.*?<span class="hidden"> highest/);
    expect(html.match(/lowest|highest/g)).toHaveLength(2);
    expect(draw({ ...full, cells: [3.3, 3.3] })).not.toMatch(/lowest|highest/);
  });

  it('never invents what is missing', () => {
    const some = text(draw({ id: 'pack-1', temps: [], cells }));
    expect(some).toContain('|3|–|4|3.312 V|');
    expect(some).toContain('Average cell|–');
    const none = text(draw(undefined, { cellMinV: undefined }));
    expect(none).toContain('14.0 °C');
    expect(none).toContain('Delta|–');
    for (const html of [some, none]) expect(html).not.toMatch(/Cycles|Remaining|Balancing|Heating|NaN|undefined/);
  });

  it('has nothing on it that could change a setting', () => expect(draw(full)).not.toMatch(/<(button|input|form|select)/));
});
