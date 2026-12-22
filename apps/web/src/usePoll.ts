import { useEffect, useState } from 'react';

export interface Polled<T> {
  data: T | null;
  failed: boolean;
}

/** Fetches `url` now and every `intervalMs`. Keeps the last good data when a request fails. */
export function usePoll<T>(url: string | null, intervalMs: number): Polled<T> {
  const [state, setState] = useState<Polled<T>>({ data: null, failed: false });
  useEffect(() => {
    setState({ data: null, failed: false }); // data from another address is not this one's
    if (!url) return;
    const abort = new AbortController();
    const load = async () => {
      try {
        const res = await fetch(url, { signal: abort.signal });
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as T;
        setState({ data, failed: false });
      } catch {
        if (!abort.signal.aborted) setState((s) => ({ ...s, failed: true }));
      }
    };
    void load();
    const timer = setInterval(load, intervalMs);
    return () => {
      abort.abort();
      clearInterval(timer);
    };
  }, [url, intervalMs]);
  return state;
}
