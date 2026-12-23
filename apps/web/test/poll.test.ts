import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { poll } from '../src/usePoll.ts';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function setup(intervalMs: number, ok = true) {
  const page = Object.assign(new EventTarget(), { hidden: false }) as unknown as Document & { hidden: boolean };
  const show = (visible: boolean) => {
    page.hidden = !visible;
    page.dispatchEvent(new Event('visibilitychange'));
  };
  const load = vi.fn(async () => ok);
  const stop = poll(load, intervalMs, page);
  return { load, show, stop };
}

it('asks nothing while hidden, and once on return when a round was missed', async () => {
  const { load, show, stop } = setup(10_000);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(load).toHaveBeenCalledTimes(3);
  show(false);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(load).toHaveBeenCalledTimes(3);
  show(true);
  expect(load).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(load).toHaveBeenCalledTimes(5);
  stop();
  show(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(load).toHaveBeenCalledTimes(5);
});

it('keeps its rhythm over a short look away', async () => {
  const { load, show } = setup(10_000);
  await vi.advanceTimersByTimeAsync(4_000);
  show(false);
  show(true);
  expect(load).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(load).toHaveBeenCalledTimes(2);
});

it('retries a slow poll within a minute after a failure', async () => {
  const { load } = setup(300_000, false);
  await vi.advanceTimersByTimeAsync(59_000);
  expect(load).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(load).toHaveBeenCalledTimes(2);
});
