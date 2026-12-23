import type { Pack } from '@batteryflow/contract';

export const kw = (w: number) => `${(w / 1000).toFixed(Math.abs(w) < 9950 ? 2 : 1)} kW`;
export const percent = (v: number) => `${Math.round(v)}%`;
/** The part after `pack-`, or whatever else the site calls it. */
export const packName = (id: string) => id.replace(/^pack-/, 'Pack ');
/** Gap between the highest and lowest cell in mV. Null for a pack that does not report its cells. */
export const cellDelta = ({ cellMinV, cellMaxV }: Pick<Pack, 'cellMinV' | 'cellMaxV'>) =>
  cellMinV === undefined || cellMaxV === undefined ? null : Math.round((cellMaxV - cellMinV) * 1000);
export const temperature = (c: number) => `${c.toFixed(1).replace('-', '−')} °C`;
export const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
/** Size of a power in W or kW. Direction is always given in words or by an arrow. */
export const power = (w: number) => (Math.abs(w) < 999.5 ? `${Math.round(Math.abs(w))} W` : kw(Math.abs(w)));
