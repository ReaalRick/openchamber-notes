// Builds the two guest bundles (block + panel) with esbuild.
// Usage: npm install && npm run build
// The resulting blocks/note.js and panel/main.js are checked in, so the package
// can be added to OpenChamber without running this script.
import { build } from 'esbuild';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const targets = [
  { entry: 'blocks/note.ts', outfile: 'blocks/note.js' },
  { entry: 'panel/main.ts', outfile: 'panel/main.js' },
];

for (const target of targets) {
  await build({
    absWorkingDir: root,
    entryPoints: [target.entry],
    outfile: target.outfile,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    minify: false,
    legalComments: 'none',
    logLevel: 'info',
  });
}
