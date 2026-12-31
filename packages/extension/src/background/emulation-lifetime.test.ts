import { EMULATION_IDLE_MS } from '@davblu/chrome-shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EmulationLifetime } from './emulation-lifetime.js';

const reset = vi.fn(async (_tabId: number) => undefined);
let busy = false;
let lifetime: EmulationLifetime;

beforeEach(() => {
  vi.useFakeTimers();
  reset.mockClear();
  busy = false;
  lifetime = new EmulationLifetime(reset, () => busy);
});
afterEach(() => vi.useRealTimers());

it('resets a tab the agent left emulated', () => {
  lifetime.start(1);
  vi.advanceTimersByTime(EMULATION_IDLE_MS - 1);
  expect(reset).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(reset).toHaveBeenCalledExactlyOnceWith(1);
  vi.advanceTimersByTime(EMULATION_IDLE_MS * 3);
  expect(reset).toHaveBeenCalledTimes(1);
});

it('starts counting again on every agent action', () => {
  lifetime.start(1);
  vi.advanceTimersByTime(EMULATION_IDLE_MS - 1);
  lifetime.noteAgentActivity(1);
  vi.advanceTimersByTime(EMULATION_IDLE_MS - 1);
  expect(reset).not.toHaveBeenCalled();
});

it('waits for a running command', () => {
  lifetime.start(1);
  busy = true;
  vi.advanceTimersByTime(EMULATION_IDLE_MS);
  expect(reset).not.toHaveBeenCalled();
  busy = false;
  vi.advanceTimersByTime(EMULATION_IDLE_MS);
  expect(reset).toHaveBeenCalledTimes(1);
});

it('leaves tabs alone that are not emulated, or no longer', () => {
  lifetime.noteAgentActivity(2);
  lifetime.start(1);
  lifetime.stop(1);
  vi.advanceTimersByTime(EMULATION_IDLE_MS * 2);
  expect(reset).not.toHaveBeenCalled();
});
