#!/usr/bin/env node
/**
 * Puts the FFmpeg the app will ship into vendor/ffmpeg/<platform>-<arch>/ (electron-builder copies
 * it to resources/ffmpeg/). The binary must have the rubberband filter and the libmp3lame encoder;
 * anything else is refused.
 *
 *   node scripts/fetch-ffmpeg.mjs --from <path to ffmpeg(.exe)>
 *   node scripts/fetch-ffmpeg.mjs --url <.zip | .tar.xz archive> --sha256 <hex>
 *
 * Nothing is downloaded unless --url is given, and a download is only used when its SHA-256 matches.
 * FFmpeg with Rubber Band is GPL: ship its licence and a source offer with the app (docs/LIBRARY_TAGS_EXPORT.md).
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
const dest = path.join(root, 'vendor', 'ffmpeg', `${process.platform}-${process.arch}`);
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };

function check(bin) {
  const run = (a) => execFileSync(bin, ['-hide_banner', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const version = run(['-version']).match(/ffmpeg version (\S+)/)?.[1];
  const rubberband = /^\s*\S*\s+rubberband\s/m.test(run(['-filters']));
  const mp3 = /^\s*A\S*\s+libmp3lame\s/m.test(run(['-encoders']));
  return { version, rubberband, mp3 };
}

function findBinary(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const r = findBinary(p); if (r) return r; } else if (e.name === exe) return p;
  }
  return null;
}

async function download(url, sha256) {
  if (!/^[0-9a-f]{64}$/i.test(sha256 ?? '')) throw new Error('--url needs --sha256 <64 hex chars>');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aidj-ffmpeg-'));
  const file = path.join(tmp, path.basename(new URL(url).pathname));
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const got = createHash('sha256').update(buf).digest('hex');
  if (got.toLowerCase() !== sha256.toLowerCase()) throw new Error(`SHA-256 mismatch: got ${got}`);
  fs.writeFileSync(file, buf);
  const out = path.join(tmp, 'x');
  fs.mkdirSync(out);
  // Windows: the system bsdtar reads .zip. (Expand-Archive breaks when Windows PowerShell 5.1 is
  // started from PowerShell 7, as on GitHub's runners, and Git's GNU tar can't read zips.)
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-xf', file, '-C', out]);
  const bin = findBinary(out);
  if (!bin) throw new Error(`no ${exe} in the archive`);
  return bin;
}

const from = arg('--from') ?? (arg('--url') ? await download(arg('--url'), arg('--sha256')) : undefined);
if (!from) { console.error('usage: --from <ffmpeg> | --url <archive> --sha256 <hex>'); process.exit(2); }
const c = check(from);
console.log(`ffmpeg ${c.version}: rubberband=${c.rubberband} libmp3lame=${c.mp3}`);
if (!c.rubberband || !c.mp3) { console.error('Refused: the app needs both the rubberband filter and libmp3lame.'); process.exit(1); }
fs.mkdirSync(dest, { recursive: true });
fs.copyFileSync(from, path.join(dest, exe));
if (process.platform !== 'win32') fs.chmodSync(path.join(dest, exe), 0o755);
console.log(`→ ${path.join(dest, exe)} (${(fs.statSync(path.join(dest, exe)).size / 1e6).toFixed(1)} MB)`);
