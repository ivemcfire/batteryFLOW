import { useEffect, useState } from 'react';

export interface Polled<T> {
  data: T | null;
  failed: boolean;
}

const RETRY_MS = 60_000;

/**
 * Calls `load` now and every `intervalMs`, but not while the page is hidden. Back in view, it loads at once
 * if a round was missed. A load that answers false is tried again within a minute. Returns how to stop.
 */
export function poll(load: () => Promise<boolean>, intervalMs: number, page: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'> = document) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = 0;
  let stopped = false;
  const next = () => {
    clearTimeout(timer);
    if (page.hidden) return;
    if (Date.now() >= due) {
      due = Date.now() + intervalMs;
      void load().then((ok) => {
        if (ok || stopped) return;
        due = Math.min(due, Date.now() + RETRY_MS);
        next();
      });
    }
    timer = setTimeout(next, due - Date.now());
  };
  page.addEventListener('visibilitychange', next);
  next();
  return () => {
    stopped = true;
    clearTimeout(timer);
    page.removeEventListener('visibilitychange', next);
  };
}

/**
 * Fetches `url` now and every `intervalMs`. Keeps the last good data when a request fails, and when the address
 * changes while `subject` stays the same.
 */
export function usePoll<T>(url: string | null, intervalMs: number, subject = url): Polled<T> {
  const [state, setState] = useState<Polled<T>>({ data: null, failed: false });
  // Data on another subject is not this one's. Declared first, so that it runs before the request.
  useEffect(() => setState({ data: null, failed: false }), [subject]);
  useEffect(() => {
    if (!url) return;
    const abort = new AbortController();
    const load = async () => {
      try {
        const res = await fetch(url, { signal: abort.signal });
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as T;
        setState({ data, failed: false });
        return true;
      } catch {
        if (!abort.signal.aborted) setState((s) => ({ ...s, failed: true }));
        return false;
      }
    };
    const stop = poll(load, intervalMs);
    return () => {
      abort.abort();
      stop();
    };
  }, [url, intervalMs]);
  return state;
}
