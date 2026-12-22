export const kw = (w: number) => `${(w / 1000).toFixed(Math.abs(w) < 9950 ? 2 : 1)} kW`;
export const percent = (v: number) => `${Math.round(v)}%`;
export const time = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
/** Size of a power in W or kW. Direction is always given in words or by an arrow. */
export const power = (w: number) => (Math.abs(w) < 999.5 ? `${Math.round(Math.abs(w))} W` : kw(Math.abs(w)));
