#!/usr/bin/env node
/**
 * Shrinks photos before they are committed.
 *
 *   npm run shrink                      new or changed images, according to git
 *   npm run shrink -- path/to/folder    specific files or folders
 *   npm run shrink -- --dry-run         report only, change nothing
 *   node scripts/shrink-images.mjs --staged
 *                                       staged images, then re-stage them
 *                                       (used by .githooks/pre-commit)
 *
 * Images are replaced in place, under the same name. The originals are copied
 * to .originals/ first (ignored by git). Camera metadata, including GPS
 * location, is removed.
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const MAX_EDGE = 2400;                 // pixels, long edge
const MAX_BYTES = 1.5 * 1024 * 1024;   // recompress anything heavier than this
const QUALITY = 82;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const staged = args.includes('--staged');
const targets = args.filter((a) => !a.startsWith('--'));

const isImage = (file) => /\.(jpe?g|png|webp)$/i.test(file);
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function walk(path) {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).flatMap((name) => walk(join(path, name)));
}

const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const dirs = ['--', 'src', 'public'];

// Files about to be committed.
function stagedFiles() {
  return git('diff', '-z', '--cached', '--name-only', '--relative', '--diff-filter=d', ...dirs).map((f) => join(root, f));
}

// Untracked, modified and staged files under the folders that hold photos.
function changedFiles() {
  const files = [
    ...git('ls-files', '-z', '--others', '--exclude-standard', ...dirs),
    ...git('diff', '-z', '--name-only', '--relative', '--diff-filter=d', 'HEAD', ...dirs),
  ];
  return [...new Set(files)].map((f) => join(root, f));
}

const files = staged ? stagedFiles()
  : targets.length ? targets.flatMap((t) => walk(resolve(t)))
  : changedFiles();

const heic = files.filter((f) => /\.hei[cf]$/i.test(f));
if (heic.length) {
  console.warn(`Skipping ${heic.length} HEIC file(s). Export them as JPEG first.`);
}

let count = 0;
let saved = 0;
let failed = 0;

for (const file of files.filter(isImage)) {
  const name = relative(root, file);
  try {
    const input = readFileSync(file);
    const { width, height } = await sharp(input).metadata();
    const tooBig = Math.max(width, height) > MAX_EDGE;
    if (!tooBig && input.length <= MAX_BYTES) continue;

    const image = sharp(input)
      .autoOrient()
      .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .keepIccProfile();

    const ext = extname(file).toLowerCase();
    if (ext === '.png') image.png({ compressionLevel: 9 });
    else if (ext === '.webp') image.webp({ quality: QUALITY });
    else image.jpeg({ quality: QUALITY, mozjpeg: true });

    const output = await image.toBuffer();
    // Not worth a lossy re-encode for a small gain.
    if (output.length > input.length * 0.9) continue;

    if (!dryRun) {
      const backup = join(root, '.originals', name.startsWith('..') ? file.replace(/^([a-z]:)?[\\/]+/i, '') : name);
      mkdirSync(dirname(backup), { recursive: true });
      if (!existsSync(backup)) copyFileSync(file, backup);
      writeFileSync(file, output);
      if (staged) git('add', '--', file);
    }

    console.log(`${name}: ${mb(input.length)} -> ${mb(output.length)}`);
    count++;
    saved += input.length - output.length;
  } catch (error) {
    console.error(`${name}: ${error.message}`);
    failed++;
  }
}

console.log(`\n${dryRun ? 'Would shrink' : 'Shrunk'} ${count} image(s), saving ${mb(saved)}.`);
if (failed) process.exitCode = 1;
