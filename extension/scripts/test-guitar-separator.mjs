// Tests guitar isolation (beta): src/guitarSeparatorCore.js, its DSP/chunking mirrors, the popup →
// service worker → offscreen wiring, and (when the model is available) the real model end to end
// through tools/transcribe.mjs --separate.
//
// Checks: the chunking plan matches the Python contract fixture (sep-chunking-v1); an identity mask
// gives back the input and a 0.5 mask halves it, over several lengths (one chunk, many chunks, very
// short); the model receives (re, im) / RMS in the [1, 2, 1024, 259] layout; a bad model output is an
// error; the switch is threaded through popup.js / service_worker.js / offscreen-phase2d.js and
// summarised by pipeline.js. With the model (GUITAR_SEP_MODEL or .cache/separator/, as the build
// fetches it) and onnxruntime-node: the real model keeps a guitar-like tone and removes a bass-like
// one, and the CLI writes summary.separation.
//
// Run from extension/: node scripts/test-guitar-separator.mjs   (after npm install; npm run build
// fetches the model for the end-to-end part)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { planChunks, crossfadeWeights, CONTRACT, CHUNK, OVERLAP, HOP } from '../src/separator/sepChunking.js';
import { N_BINS, N_FRAMES } from '../src/separator/sepDsp.js';
import {
  separateGuitarSamples, SEPARATOR_MODEL_NAME, SEPARATOR_MODEL_SHA256, SEPARATOR_SAMPLE_RATE,
} from '../src/guitarSeparatorCore.js';

const failures = [];
const check = (ok, message) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${message}`);
  if (!ok) failures.push(message);
};
const SR = SEPARATOR_SAMPLE_RATE;
const PLANE = N_BINS * N_FRAMES;
const tone = (f, seconds, amp = 0.3) => Float32Array.from({ length: Math.round(seconds * SR) }, (_, i) => amp * Math.sin(2 * Math.PI * f * i / SR));
const maxAbsDiff = (a, b, from = 0, to = a.length) => { let m = 0; for (let i = from; i < to; i += 1) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };
const rms = x => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);

console.log('chunking contract');
const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/separator_chunking_v1.json', import.meta.url), 'utf8'));
check(CONTRACT === fixture.contract && CHUNK === fixture.chunk && OVERLAP === fixture.overlap && HOP === fixture.hop, `constants match ${fixture.contract}`);
let plansOk = true;
for (const c of fixture.cases) {
  const p = planChunks(c.n);
  plansOk &&= p.nChunks === c.n_chunks && p.padLeft === c.pad_left && p.padRight === c.pad_right && p.paddedLen === c.padded_len && p.starts.at(-1) === c.last_start;
}
check(plansOk, `chunk plans match Python for ${fixture.cases.length} lengths`);
const w = crossfadeWeights();
check(Object.entries(fixture.weights_at).every(([i, v]) => Math.abs(w[Number(i)] - v) < 1e-12), 'cross-fade weights match Python');

console.log('separation with synthetic masks');
const constantMask = (re, im = 0) => {
  const m = new Float32Array(2 * PLANE);
  m.fill(re, 0, PLANE);
  m.fill(im, PLANE);
  return m;
};
for (const seconds of [0.3, 5.99, 21.4]) {
  const x = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < x.length; i += 1) x[i] = 0.3 * Math.sin(2 * Math.PI * 220 * i / SR) + 0.1 * Math.sin(2 * Math.PI * 1310 * i / SR);
  const one = await separateGuitarSamples(x, async () => constantMask(1));
  const half = await separateGuitarSamples(x, async () => constantMask(0.5));
  check(one.samples.length === x.length, `${seconds} s: output length ${one.samples.length} = input (${one.chunks} chunk${one.chunks === 1 ? '' : 's'})`);
  check(maxAbsDiff(one.samples, x) < 1e-4, `${seconds} s: identity mask returns the input (max diff ${maxAbsDiff(one.samples, x).toExponential(1)})`);
  const halfX = x.map(v => 0.5 * v);
  check(maxAbsDiff(half.samples, halfX) < 1e-4, `${seconds} s: 0.5 mask halves the input`);
}
{
  // Mask = j (90° rotation) twice is -1: checks the complex multiply on the unscaled spectrum.
  const x = tone(440, 3);
  const rot = await separateGuitarSamples(x, async () => constantMask(0, 1));
  const back = await separateGuitarSamples(rot.samples, async () => constantMask(0, 1));
  check(maxAbsDiff(back.samples, x.map(v => -v), SR, x.length - SR) < 2e-3, 'complex mask j applied twice gives -x');
}
{
  const x = tone(330, 2, 0.02);
  let seen = null;
  await separateGuitarSamples(x, async input => { seen ||= Float32Array.from(input); return constantMask(1); });
  check(seen.length === 2 * PLANE, `model input is [1, 2, ${N_BINS}, ${N_FRAMES}]`);
  // Input is scaled by 1 / chunk RMS: a 100x louder chunk gives the same model input.
  let loud = null;
  await separateGuitarSamples(x.map(v => v * 100), async input => { loud ||= Float32Array.from(input); return constantMask(1); });
  check(maxAbsDiff(seen, loud) < 1e-3 * seen.reduce((m, v) => Math.max(m, Math.abs(v)), 0), 'model input is divided by the chunk RMS (loudness-invariant)');
  let threw = false;
  try { await separateGuitarSamples(x, async () => new Float32Array(10)); } catch { threw = true; }
  check(threw, 'a model output of the wrong size is an error');
  let progress = [];
  await separateGuitarSamples(tone(220, 12), async () => constantMask(1), { onProgress: (d, t) => { progress.push(`${d}/${t}`); } });
  check(progress.at(-1) === `${progress.length}/${progress.length}` && progress.length === planChunks(12 * SR).nChunks, `progress reported per chunk (${progress.join(' ')})`);
}

console.log('wiring');
const read = f => fs.readFileSync(f, 'utf8');
check(/id="isolateGuitar"/.test(read('popup.html')), 'popup has the Isolate guitar (beta) switch');
check((read('popup.js').match(/isolateGuitar: isolateGuitarEl\.checked,\n/g) || []).length === 2, 'popup sends isolateGuitar with both capture buttons');
check((read('service_worker.js').match(/isolateGuitar: message\.isolateGuitar === true/g) || []).length === 2, 'service worker forwards isolateGuitar in both BEGIN_RECORDING messages');
check(/captureMeta\?\.isolateGuitar === true/.test(read('src/offscreen-phase2d.js')), 'offscreen separates only when the switch is on');
check(/summary = \{ \.\.\.summary, separation: input\.separation \}/.test(read('src/pipeline.js')), 'pipeline records summary.separation');
check(/fetch-separator-model\.mjs/.test(read('package.json')), 'npm run build fetches the separator model');
check(/separation: s\.separation \|\| null/.test(read('service-worker-diagnostic.js')) && /separation: summary\.separation \|\| null/.test(read('diagnostic-upload.js')), 'shared diagnostics record extra.separation');

check(/const isolatedWav = lastIsolatedWav;/.test(read('src/offscreen-phase2d.js')) && /isolated_audio_blob: isolatedWav/.test(read('src/offscreen-phase2d.js')) && /lastIsolatedWav = encodeWav16\(sep\.samples/.test(read('src/offscreen-phase2d.js')), 'offscreen keeps the isolated guitar WAV with the local result');
check(/if \(captureMeta\?\.shareAudio === true && captureMeta\?\.videoId\)/.test(read('src/offscreen-phase2d.js')), 'the isolated WAV leaves the browser only with Share audio on (DIAG-02)');
check(!/ANALYSIS_READY', result: localResult/.test(read('src/offscreen-phase2d.js')), 'the isolated WAV is not sent in runtime messages');
check(/id="transportTrack"/.test(read('result.html')) && /function initIsolatedTrack/.test(read('result.js')), 'result page offers Original audio: Captured mix / Isolated guitar');
check(/id="downloadIsolatedAudio"/.test(read('result.html')), 'Downloads offers the isolated guitar WAV');
{
  // the WAV encoder writes a valid 16-bit mono header and clamps samples
  const src = read('src/offscreen-phase2d.js');
  const body = src.slice(src.indexOf('function encodeWav16'), src.indexOf('async function endRecording'));
  const encodeWav16 = new Function(`${body}; return encodeWav16;`)();
  const blob = encodeWav16(Float32Array.from([0, 0.5, -2, 1]), 22050);
  const bytes = new DataView(await blob.arrayBuffer());
  check(blob.size === 44 + 8 && bytes.getUint32(24, true) === 22050 && bytes.getUint16(34, true) === 16 && bytes.getInt16(48, true) === -32767 && bytes.getInt16(46, true) === 16384,
    'WAV encoder: header (22050 Hz, 16-bit) and clamped samples');
}

console.log('real model (optional)');
const candidates = [process.env.GUITAR_SEP_MODEL, path.join('.cache', 'separator', SEPARATOR_MODEL_NAME), path.join('dist', 'models', SEPARATOR_MODEL_NAME)].filter(Boolean);
const modelPath = candidates.find(p => fs.existsSync(p));
let ortAvailable = true;
try { await import('onnxruntime-node'); } catch { ortAvailable = false; }
if (!modelPath || !ortAvailable) {
  console.log(`  skip (model ${modelPath ? 'found' : 'not found'}, onnxruntime-node ${ortAvailable ? 'installed' : 'missing'})`);
  if (process.env.REQUIRE_SEPARATOR_MODEL === '1') failures.push('REQUIRE_SEPARATOR_MODEL=1 but the model or onnxruntime-node is missing');
} else {
  const { separateGuitarNode } = await import('../tools/lib/guitarSeparatorNode.mjs');
  // A plucked, harmonic-rich "guitar" note train over a low sine "bass": the model should keep more
  // of the first than of the second.
  const n = 10 * SR;
  const guitar = new Float32Array(n);
  const bass = tone(55, 10, 0.25);
  for (let k = 0; k < 20; k += 1) {
    const f = [196, 247, 294, 392][k % 4];
    const s0 = Math.round(k * 0.5 * SR);
    for (let i = 0; i < 0.5 * SR && s0 + i < n; i += 1) {
      const env = Math.exp(-i / (0.12 * SR));
      let v = 0;
      for (let h = 1; h <= 8; h += 1) v += Math.sin(2 * Math.PI * f * h * i / SR) / h;
      guitar[s0 + i] += 0.15 * env * v;
    }
  }
  const mix = guitar.map((v, i) => v + bass[i]);
  const t0 = Date.now();
  const res = await separateGuitarNode(mix, SR, modelPath);
  const secs = (Date.now() - t0) / 1000;
  const est = res.samples;
  const corr = (a, b) => { let ab = 0, aa = 0, bb = 0; for (let i = 0; i < a.length; i += 1) { ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; } return ab / Math.sqrt(aa * bb + 1e-12); };
  check(res.info.sha256 === SEPARATOR_MODEL_SHA256, `model is the sep-v1-pilot release file (${res.info.sha256.slice(0, 12)}…)`);
  check(est.length === mix.length && est.every(Number.isFinite), `output is finite and full length (${secs.toFixed(1)} s for 10 s of audio, ${res.info.chunks} chunks)`);
  const keptGuitar = corr(est, guitar);
  const keptBass = corr(est, bass);
  check(keptGuitar > keptBass, `estimate follows the guitar more than the bass (corr ${keptGuitar.toFixed(2)} vs ${keptBass.toFixed(2)}; rms in ${rms(mix).toFixed(3)} out ${rms(est).toFixed(3)})`);

  // CLI end to end on a short 44.1 kHz WAV.
  const tmp = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || '/tmp', 'gsep-'));
  const wav = path.join(tmp, 'in.wav');
  const pcm = Buffer.alloc(44 + mix.length * 2 * 2);
  pcm.write('RIFF', 0); pcm.writeUInt32LE(36 + mix.length * 4, 4); pcm.write('WAVE', 8); pcm.write('fmt ', 12);
  pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22); pcm.writeUInt32LE(44100, 24);
  pcm.writeUInt32LE(88200, 28); pcm.writeUInt16LE(2, 32); pcm.writeUInt16LE(16, 34); pcm.write('data', 36); pcm.writeUInt32LE(mix.length * 4, 40);
  for (let i = 0; i < mix.length * 2; i += 1) pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(mix[Math.floor(i / 2)] * 32767))), 44 + 2 * i);
  fs.writeFileSync(wav, pcm);
  const out = path.join(tmp, 'out.json');
  execFileSync(process.execPath, ['tools/transcribe.mjs', wav, out, '--separate', modelPath], { stdio: ['ignore', 'ignore', 'inherit'] });
  const result = JSON.parse(fs.readFileSync(out, 'utf8'));
  check(result.summary?.separation?.applied === true && result.summary.separation.knownModel === true, 'CLI --separate records summary.separation (applied, known model)');
  check(result.warnings.some(w => w.startsWith('Guitar isolation (beta) was on')), 'result warns that notes come from the separated guitar');
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures.length) {
  console.log(`GUITAR_SEPARATOR_TEST_FAILED (${failures.length} problem${failures.length === 1 ? '' : 's'})`);
  process.exit(1);
}
console.log('GUITAR_SEPARATOR_TEST_OK');
