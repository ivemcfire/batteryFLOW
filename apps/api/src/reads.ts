import type { Site } from './sites.ts';

const MAX_KEPT = 32; // per site, so strangers reading the demo cannot push out what a real house has kept
const MAX_WAITING = 8;

/** Answered with a 503. */
export class Busy extends Error {}

interface Read {
  value: Promise<unknown>;
  until: number;
  anonymous: boolean;
  done: boolean;
}

/**
 * Database reads shared between everyone who asks the same thing. The database runs very few at once, so
 * people who are not signed in get one at a time, and never make a signed-in reader wait for that one.
 */
export function sharedReads(now: () => number) {
  const kept = new Map<Site, Map<string, Read>>();
  let waiting = 0; // including the one that runs
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(load: () => Promise<T>) => {
    if (waiting > MAX_WAITING) throw new Busy();
    waiting++;
    const value = last.then(load).finally(() => { waiting--; });
    last = value.catch(() => {});
    return value;
  };

  return <T>(site: Site, key: string, until: number, anonymous: boolean, load: () => Promise<T>): Promise<T> => {
    const reads = kept.get(site) ?? new Map<string, Read>();
    kept.set(site, reads);
    const known = reads.get(key);
    // One that a stranger has queued may take long, so a signed-in reader starts their own.
    if (known && known.until > now() && (known.done || anonymous || !known.anonymous)) return known.value as Promise<T>;

    const value = anonymous ? inTurn(load) : load();
    const read: Read = { value, until, anonymous, done: false };
    reads.delete(key); // so that it counts as the newest
    reads.set(key, read);
    if (reads.size > MAX_KEPT) reads.delete(reads.keys().next().value!);
    value.then(() => { read.done = true; }, () => { if (reads.get(key) === read) reads.delete(key); });
    return value;
  };
}
