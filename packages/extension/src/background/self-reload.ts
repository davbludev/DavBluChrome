/** Id of the build this code came from; injected by build.mjs, which also writes it to dist/build-id.txt. */
declare const __BUILD_ID__: string;

const RELOADED_FOR_KEY = 'reloadedForBuild';

/**
 * The browser keeps running the old code after dist/ of an unpacked extension is rebuilt.
 * Reloads the extension when dist/ holds another build, at most once per build.
 */
export async function reloadIfOutdated(): Promise<void> {
  const buildOnDisk = await readBuildIdOnDisk();
  if (!buildOnDisk || buildOnDisk === __BUILD_ID__) return;
  const { [RELOADED_FOR_KEY]: reloadedFor } = await chrome.storage.local.get(RELOADED_FOR_KEY);
  if (reloadedFor === buildOnDisk) return;
  await chrome.storage.local.set({ [RELOADED_FOR_KEY]: buildOnDisk });
  chrome.runtime.reload();
}

/** Empty while a build is in progress: build.mjs writes the file last. */
async function readBuildIdOnDisk(): Promise<string> {
  try {
    const response = await fetch(chrome.runtime.getURL('build-id.txt'), { cache: 'no-store' });
    return (await response.text()).trim();
  } catch {
    return '';
  }
}
