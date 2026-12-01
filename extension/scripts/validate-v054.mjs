import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const read = path => fs.readFileSync(path, 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const pkg = JSON.parse(read('package.json'));
if (manifest.version !== pkg.version) throw new Error(`manifest version ${manifest.version} does not match package.json version ${pkg.version}`);

const popup = read('popup.js');
if (!popup.includes('const BENCHMARK_START_SECONDS = 0;')) throw new Error('capture must start at 0s');
if (!popup.includes('const BENCHMARK_END_SECONDS = 90;')) throw new Error('capture must end at 90s');
if (!popup.includes("benchmarkMode: 'fixed-90s-v1'")) throw new Error('missing fixed-90s-v1 benchmark mode');

const guitarEarSource = read('src/guitarEarBrowser.js');
if (guitarEarSource.includes('PHASE2E_ENABLED = true')) {
  if (!fs.existsSync('dist/models/guitar-ear-v0.2e-rhythm-core.onnx')) {
    throw new Error('PHASE2E_ENABLED is true in src/guitarEarBrowser.js but dist/models/guitar-ear-v0.2e-rhythm-core.onnx is missing');
  }
} else if (!guitarEarSource.includes('PHASE2E_ENABLED = false')) {
  throw new Error('could not find PHASE2E_ENABLED = true/false in src/guitarEarBrowser.js');
}

const pipelineSource = read('src/pipeline.js');
for (const forbidden of [
  'chrome.', 'indexedDB', 'document', 'window', 'navigator', 'AudioContext', 'OfflineAudioContext',
  'MediaRecorder', 'fetch', 'localStorage', 'node:', 'require(', 'process.'
]) {
  const pattern = new RegExp(`\\b${forbidden.replace(/[.(]/g, '\\$&')}${/\w$/.test(forbidden) ? '\\b' : ''}`);
  if (pattern.test(pipelineSource)) throw new Error(`src/pipeline.js must stay environment-neutral but references: ${forbidden}`);
}

const worker = read('service_worker.js');
for (const marker of [
  'runtime-refresh-v057', 'resetOffscreenForCapture',
  'waitForYouTubeMediaTime(tab.id, endSeconds, segmentSeconds)',
  'Math.ceil((segmentDuration + 15) * 1000)'
]) {
  if (!worker.includes(marker)) throw new Error(`missing runtime reliability marker: ${marker}`);
}
// S1-10: the service worker's uploader module (not the worker body) reads shareDiagnostics.
const diagUploader = read('service-worker-diagnostic.js');
if (!worker.includes('uploadDiagnosticFromResult') || !diagUploader.includes('shareDiagnostics')) throw new Error('service worker must upload diagnostics via a module that reads the shareDiagnostics setting');
// 'chrome-extension-browser' used to be asserted in the offscreen bundle; the row builder now lives in the service worker module.
for (const marker of ['chrome-extension-browser', 'note_trace', 'musical_decoder', 'musical_role', 'run_id', 'source_histogram']) {
  if (!diagUploader.includes(marker)) throw new Error(`missing diagnostic row marker in service-worker-diagnostic.js: ${marker}`);
}
if (read('src/offscreen-phase2d.js').includes('transcription_diagnostics')) throw new Error('offscreen must not upload diagnostics (service worker is the single primary uploader)');
if (worker.includes('}, 60000);')) throw new Error('fixed 60-second media watcher timeout must be removed');

const clean = read('clean-playback.js');
// UX-04: the seven test buttons became transport voices behind one "Transcription voice" select.
// The markers now check that each renderer is still registered (synthesis constants below unchanged).
for (const marker of [
  "renderClean('all', ...args)", "renderClean('lead', ...args)", "renderClean('bridged', ...args)", 'showLocalGapSummary(90)',
  "mode === 'all' ? 0.82 : 1.02", '? 0.14 + confidence * 0.10', ': 0.22 + confidence * 0.14',
  "compressor.threshold.setValueAtTime(-20, ctx.currentTime)",
  'rhythm-guitar-render-v1', 'violin-legato-render-v1',
  'renderRhythmGuitar(...args)', 'renderViolinLegato(...args)',
  "const roleMax = musicalRole === 'lead' ? 0.58 : musicalRole === 'double-stop' ? 0.44 : 0.34",
  "const maxDryDuration = musicalRole === 'lead' ? 0.72 : musicalRole === 'double-stop' ? 0.46 : 0.34"
]) {
  if (!clean.includes(marker)) throw new Error(`missing musical playback marker: ${marker}`);
}

// UX-04: one transport replaces the 90 s / 0.75x buttons. Playback runs to the loop end or the full
// capture (playWindowEnd), at any speed from 0.50x to 1.00x, for the original and the transcription.
const transportCore = read('transport-core.js');
for (const marker of ['SPEED_MIN: 0.50', 'SPEED_MAX: 1.00', 'DRIFT_LIMIT_SECONDS: 0.030', 'return Math.min(loop.end, duration);']) {
  if (!transportCore.includes(marker)) throw new Error(`missing transport timing marker: ${marker}`);
}
const original = read('original-audio.js');
if (original.includes('playOriginalAudio') || original.includes('originalStopAt')) throw new Error('original playback must go through the transport, not original-audio.js');

const resultHtml = read('result.html');
for (const gone of [
  'id="playOriginalTen"', 'id="playOriginalTenSlow"', 'id="stopOriginalAudio"', 'id="playTen"', 'id="playTenSlow"',
  'id="playAll"', 'id="stopPlayback"', 'id="openOriginal"', '<audio',
]) {
  if (resultHtml.includes(gone)) throw new Error(`result.html must have one transport only, found: ${gone}`);
}
if (!/<script src="transport-core\.js"><\/script>\s*<script src="result\.js">/.test(resultHtml)) throw new Error('result.html must load transport-core.js right before result.js');

// UX-05: one closed Diagnostics panel after the TAB card; downloads are not in the header.
if (!/<details class="card diagnostics" id="diagnostics">/.test(resultHtml)) throw new Error('result.html must have <details id="diagnostics"> closed by default');
if (resultHtml.includes('id="testPlayback"')) throw new Error('the temporary testPlayback panel must live inside Diagnostics');
if (resultHtml.indexOf('id="tabCard"') > resultHtml.indexOf('id="diagnostics"')) throw new Error('Diagnostics must come after the TAB card');
if (resultHtml.indexOf('id="downloadJson"') < resultHtml.indexOf('id="diagnostics"')) throw new Error('downloads must be inside Diagnostics, not the header');

const result = read('result.js');
for (const marker of [
  'TC.playWindowEnd(from, transport.loop, transport.duration)',
  'transport.mediaNode = ctx.createMediaElementSource(transport.audio)', 'audio.preservesPitch = true;',
  "registerTranscriptionVoice({ id: 'guitar', label: 'Guitar', chunked: true, render: renderDetectedVoice })",
  'const peak = 0.032 + confidence * 0.045;',
  "result?.instrument === 'guitar' ? 1.28 : 1.12",
  "const musicalRole = note.musicalRole || 'unknown';",
  "const maxSourceDuration = musicalRole === 'lead' ? 1.10 : musicalRole === 'double-stop' ? 0.52 : 0.38"
]) {
  if (!result.includes(marker)) throw new Error(`missing detected playback marker: ${marker}`);
}

execFileSync(process.execPath, ['--check', 'clean-playback.js'], { stdio: 'inherit' });
execFileSync(process.execPath, ['--check', 'result.js'], { stdio: 'inherit' });
execFileSync(process.execPath, ['--check', 'transport-core.js'], { stdio: 'inherit' });
execFileSync(process.execPath, ['--check', 'original-audio.js'], { stdio: 'inherit' });
execFileSync(process.execPath, ['--check', 'service_worker.js'], { stdio: 'inherit' });

if (!fs.existsSync('dist/models/basic-pitch/model.json')) throw new Error('missing bundled Basic Pitch model: dist/models/basic-pitch/model.json');

const bundle = read('dist/offscreen.bundle.js');
for (const marker of [
  'tempo-adaptive-stroke-v3', 'adaptiveSecondaryStroke', 'secondaryStrokeCount',
  'presence-soft-fallback-v1', 'browser-tempo-v1', 'phase2d-stable',
  'guitar-ear-v0.2d-hardneg.best.pt',
  'guitar-performance-decoder-v1', 'musicalRole',
  'sameNoteRetriggersMerged', 'octaveSwitchesSuppressed', 'duplicatePitchClassRemoved'
]) {
  if (!bundle.includes(marker)) throw new Error(`missing bundle marker: ${marker}`);
}
if (bundle.includes('127.0.0.1:8765/transcribe')) throw new Error('localhost transcription dependency must not be packaged');

console.log('V057_VALIDATION_OK', {
  version: manifest.version,
  capture: '00:00-01:30',
  playbackSeconds: 90,
  runtime: 'fresh-offscreen + scalable media-time timeout',
  rhythm: 'tempo-adaptive-stroke-v3',
  model: 'phase2d-stable',
  musicalDecoder: 'guitar-performance-decoder-v1',
  articulation: 'dry-rhythm + sustained-lead',
});
