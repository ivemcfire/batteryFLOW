import type { Sample } from '@batteryflow/contract';
import { FLOWS, flowPowers, type Flow } from '@batteryflow/contract/flow';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PowerFlow } from '../src/PowerFlow.tsx';

const sample: Sample = { ts: 1, soc: 60, pvW: 3000, loadW: 1200, batteryW: 1500, gridW: -300, packs: [] };
const none = Object.fromEntries(FLOWS.map((f) => [f, 0])) as Record<Flow, number>;
const energy = { ...none, used: 10.3, imported: 45.5, charged: 33.9, discharged: 0.8, 'solar-house': 5.15 };
const draw = (s: Sample, e: typeof energy | null = energy) => {
  const html = renderToStaticMarkup(<PowerFlow sample={s} energy={e} />);
  return { html, label: /aria-label="([^"]*)"/.exec(html)![1]!, texts: [...html.matchAll(/<text[^>]*>([^<]*)/g)].map((m) => m[1]) };
};

describe('car charger', () => {
  it('is not shown for a house that reports none', () => expect(draw(sample).html).not.toContain('c-ev'));

  it('is shown at rest with 0, also when the totals are from before it', () => {
    const { html, label } = draw({ ...sample, evW: 0 });
    expect(label).toContain('EV charger: 0 W, Not charging, 0.0 kWh.');
    expect(html.match(/class="mover"/g)).toHaveLength(draw(sample).html.match(/class="mover"/g)!.length);
  });

  it('at 0 changes no flow and no other total', () => {
    expect(flowPowers({ ...sample, evW: 0 })).toEqual(flowPowers(sample));
    const others = (s: Sample) => draw(s).label.replace(/ EV charger:.*/, '').replace('Car included', 'In use');
    expect(others({ ...sample, evW: 0 })).toBe(others(sample));
  });

  it('shows a car that charges', () => {
    expect(draw({ ...sample, evW: 3600 }).label).toContain('EV charger: 3.60 kW, Charging');
  });
});

it('has one link, from the battery to its details', () => {
  const { html } = draw(sample);
  expect([...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*aria-label="([^"]*)"/g)].map((m) => [m[1], m[2]])).toEqual([['#battery', 'Battery details']]);
});

describe('totals', () => {
  it('are drawn as figures with a unit, and read out in full words', () => {
    const { label, texts } = draw(sample);
    expect(texts).toEqual(expect.arrayContaining(['45.5 kWh', '0.0 kWh', '33.9 kWh', '0.8 kWh', '10.3 kWh', '50% solar']));
    expect(texts.join()).not.toMatch(/imported|exported|charged|used/i);
    for (const words of ['Imported 45.5 kWh, Exported 0.0 kWh', 'Charged 33.9 kWh, Discharged 0.8 kWh', 'Used 10.3 kWh']) {
      expect(label).toContain(words);
    }
  });

  it('use a different arrow for each way', () => {
    const icons = [...draw(sample).html.matchAll(/class="move"[^>]*><path d="([^"]*)"/g)].map((m) => m[1]);
    expect(new Set(icons).size).toBe(4);
  });

  it('stay short enough for a circle over a whole year', () => {
    const { texts } = draw(sample, { ...energy, used: 12_345, imported: 9_999 });
    expect(texts).toEqual(expect.arrayContaining(['12.3 MWh', '9999 kWh']));
  });

  it('are left out while there are none', () => expect(draw(sample, null).html).not.toContain('class="move"'));
});
