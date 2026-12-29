import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reloadIfOutdated } from './self-reload.js';

let stored: Record<string, unknown>;
let reload: ReturnType<typeof vi.fn>;

function buildOnDisk(response: () => Promise<Response>): void {
  vi.stubGlobal('fetch', vi.fn(response));
}

beforeEach(() => {
  stored = {};
  reload = vi.fn();
  vi.stubGlobal('__BUILD_ID__', 'running');
  vi.stubGlobal('chrome', {
    runtime: { getURL: (path: string) => `chrome-extension://test/${path}`, reload },
    storage: {
      local: {
        get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
        set: vi.fn(async (values: Record<string, unknown>) => void Object.assign(stored, values)),
      },
    },
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('reloadIfOutdated', () => {
  it('reloads when dist/ holds another build', async () => {
    buildOnDisk(async () => new Response('newer'));
    await reloadIfOutdated();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does nothing while the running build is current', async () => {
    buildOnDisk(async () => new Response('running'));
    await reloadIfOutdated();
    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads only once per build, so a failed reload cannot loop', async () => {
    buildOnDisk(async () => new Response('newer'));
    await reloadIfOutdated();
    await reloadIfOutdated();
    expect(reload).toHaveBeenCalledTimes(1);

    buildOnDisk(async () => new Response('newest'));
    await reloadIfOutdated();
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('does nothing while a build is still being written', async () => {
    buildOnDisk(async () => Promise.reject(new TypeError('Failed to fetch')));
    await reloadIfOutdated();
    buildOnDisk(async () => new Response(''));
    await reloadIfOutdated();
    expect(reload).not.toHaveBeenCalled();
  });
});
