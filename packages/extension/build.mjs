import { randomUUID } from 'node:crypto';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync, watch } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(root, 'dist');
const watchMode = process.argv.includes('--watch');
/** Lets the running extension notice that dist/ was rebuilt (see src/background/self-reload.ts). */
const buildId = randomUUID();

const entries = [
  { in: 'src/background/index.ts', out: 'background.js', format: 'esm' },
  { in: 'src/content/early.ts', out: 'early.js', format: 'iife' },
  { in: 'src/content/index.ts', out: 'content.js', format: 'iife' },
  { in: 'src/offscreen/offscreen.ts', out: 'offscreen.js', format: 'iife' },
  { in: 'src/popup/popup.ts', out: 'popup.js', format: 'iife' },
];

/** [source relative to the package, destination relative to dist] */
const assets = [
  ['manifest.json', 'manifest.json'],
  ['src/offscreen/offscreen.html', 'offscreen.html'],
  ['src/popup/popup.html', 'popup.html'],
  ['src/popup/popup.css', 'popup.css'],
  ['icons', 'icons'],
];

async function copyAssets() {
  await mkdir(dist, { recursive: true });
  for (const [from, to] of assets) {
    const source = path.join(root, from);
    if (!existsSync(source)) {
      throw new Error(
        `Missing asset: ${from}${from === 'icons' ? ' (run "node scripts/generate-icons.mjs" first)' : ''}`,
      );
    }
    await cp(source, path.join(dist, to), { recursive: true, force: true });
  }
}

/** @returns {import('esbuild').BuildOptions} */
function buildOptions(entry) {
  return {
    absWorkingDir: root,
    entryPoints: [entry.in],
    outfile: path.join('dist', entry.out),
    bundle: true,
    format: entry.format,
    platform: 'browser',
    target: 'chrome120',
    // Bundle the shared package from source, so dist/ of shared need not exist or be fresh.
    alias: { '@davblu/chrome-shared': path.join(root, '../shared/src/index.ts') },
    define: { __BUILD_ID__: JSON.stringify(buildId) },
    sourcemap: watchMode ? 'inline' : false,
    charset: 'utf8',
    legalComments: 'none',
    logLevel: 'info',
  };
}

function watchAssets() {
  let timer;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      copyAssets().then(
        () => console.log('[assets] copied'),
        (error) => console.error(`[assets] ${error.message}`),
      );
    }, 100);
  };
  // Watch directories, not files: editors that save by rename break single-file watches.
  const names = new Set(['manifest.json', 'offscreen.html', 'popup.html', 'popup.css']);
  for (const dir of ['.', 'src/offscreen', 'src/popup']) {
    watch(path.join(root, dir), (_event, name) => {
      if (!name || names.has(name)) schedule();
    });
  }
  watch(path.join(root, 'icons'), schedule);
}

if (!watchMode) await rm(dist, { recursive: true, force: true });
await copyAssets();

if (watchMode) {
  const contexts = await Promise.all(entries.map((entry) => esbuild.context(buildOptions(entry))));
  await Promise.all(contexts.map((context) => context.watch()));
  watchAssets();
  console.log('Watching for changes...');
} else {
  await Promise.all(entries.map((entry) => esbuild.build(buildOptions(entry))));
  // Last, so that the extension never reloads into a half-written dist/.
  await writeFile(path.join(dist, 'build-id.txt'), buildId);
  console.log(`Built extension -> ${path.relative(process.cwd(), dist) || dist}`);
}
