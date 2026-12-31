import { EMULATION_IDLE_MS } from '@davblu/chrome-shared';

/** Agents forget to reset emulation, which leaves the user with a page of the wrong size. */
export class EmulationLifetime {
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly reset: (tabId: number) => Promise<unknown>,
    private readonly isBusy: (tabId: number) => boolean,
  ) {}

  start(tabId: number): void {
    clearTimeout(this.timers.get(tabId));
    this.timers.set(tabId, setTimeout(() => this.expire(tabId), EMULATION_IDLE_MS));
  }

  noteAgentActivity(tabId: number): void {
    if (this.timers.has(tabId)) this.start(tabId);
  }

  /** The overrides are gone: they were reset, or their debugger session ended. */
  stop(tabId: number): void {
    clearTimeout(this.timers.get(tabId));
    this.timers.delete(tabId);
  }

  private expire(tabId: number): void {
    if (this.isBusy(tabId)) {
      this.start(tabId);
      return;
    }
    this.stop(tabId);
    this.reset(tabId).catch((error) => console.warn('[davblu] could not reset emulation', error));
  }
}
