import { z } from 'zod';

const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5][05]$/, 'must be a time in steps of five minutes, such as 22:00')
  .transform((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)));
const price = z.number().min(-10).max(1000);
const isTimeZone = (timeZone: string) => {
  try {
    return Boolean(new Intl.DateTimeFormat('en', { timeZone }));
  } catch {
    return false;
  }
};

/** What a house pays per kWh. Night hours are local time, and may differ by month. */
export const Tariff = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  timeZone: z.string().refine(isTimeZone, 'is not a time zone'),
  day: price,
  night: price,
  export: price, // 0 for a house that is not paid for what it sends out
  nightHours: z.array(z.object({
    from: clock,
    to: clock,
    months: z.array(z.number().int().min(1).max(12)).min(1).optional(), // every month when left out
  }).refine((h) => h.from !== h.to, 'night hours start and end at the same time')).min(1),
});
export type Tariff = z.infer<typeof Tariff>;

/** Tells whether a moment is charged at the night price. */
export function nightOf({ timeZone, nightHours }: Tariff) {
  const format = new Intl.DateTimeFormat('en', { timeZone, hourCycle: 'h23', month: 'numeric', hour: 'numeric', minute: 'numeric' });
  return (ts: number) => {
    const parts = format.formatToParts(ts);
    const part = (type: string) => Number(parts.find((p) => p.type === type)!.value);
    const [month, minute] = [part('month'), part('hour') * 60 + part('minute')];
    return nightHours.some(({ from, to, months }) =>
      (!months || months.includes(month)) && (from < to ? minute >= from && minute < to : minute >= from || minute < to));
  };
}
