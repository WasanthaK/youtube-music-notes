// Puts the guitar isolation (beta) model into dist/models/ for the extension build.
// The 9 MB ONNX file is not kept in git: it is taken, in this order, from
//   1. $GUITAR_SEP_MODEL (a local file path), or
//   2. .cache/separator/<name> (git-ignored; a copy from an earlier build), or
//   3. the guitar-ear-training release sep-v1-pilot (downloaded once, then cached as in 2),
// and is always checked against SEPARATOR_MODEL_SHA256 in src/guitarSeparatorCore.js.
// Weights: CC BY-NC 4.0, credits in ../NOTICE-separator.md.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SEPARATOR_MODEL_NAME, SEPARATOR_MODEL_SHA256 } from '../src/guitarSeparatorCore.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, 'dist', 'models', SEPARATOR_MODEL_NAME);
const cache = path.join(root, '.cache', 'separator', SEPARATOR_MODEL_NAME); // not under public/: vite would copy it into dist
const url = `https://github.com/WasanthaK/guitar-ear-training/releases/download/sep-v1-pilot/${SEPARATOR_MODEL_NAME}`;

const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function verified(bytes, from) {
  const got = sha(bytes);
  if (got !== SEPARATOR_MODEL_SHA256) throw new Error(`${from}: sha256 ${got} != expected ${SEPARATOR_MODEL_SHA256}`);
  return bytes;
}

let bytes;
let from;
if (process.env.GUITAR_SEP_MODEL) {
  from = process.env.GUITAR_SEP_MODEL;
  bytes = verified(fs.readFileSync(from), from);
} else if (fs.existsSync(cache)) {
  from = cache;
  bytes = verified(fs.readFileSync(cache), cache);
} else {
  from = url;
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`download ${url} failed: HTTP ${response.status}. Set GUITAR_SEP_MODEL to a local copy.`);
  bytes = verified(Buffer.from(await response.arrayBuffer()), url);
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, bytes);
}
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, bytes);
console.log(`Separator model ${SEPARATOR_MODEL_NAME} (${bytes.length} bytes, sha256 ${SEPARATOR_MODEL_SHA256.slice(0, 12)}…) from ${from}`);
