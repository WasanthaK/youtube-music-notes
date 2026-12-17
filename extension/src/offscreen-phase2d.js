import { BasicPitch } from '@spotify/basic-pitch';
import { analyzeGuitarEar } from './guitarEarBrowser.js';
import { separateGuitarBuffer } from './guitarSeparatorBrowser.js';
import { transcribeAudio } from './pipeline.js';
import { uploadDiagnosticAudio } from './diagnosticAudioUpload.js';

const SUPABASE_URL = 'https://kgoowanohmtprbwdokjd.supabase.co';
const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_4dlNhnTkkyQRx8CJTqWXfQ_tfx8bz-o';
const BASIC_PITCH_MODEL_URL = () => chrome.runtime.getURL('dist/models/basic-pitch/model.json');
const DB_NAME = 'youtube-music-notes-extension';
const STORE_NAME = 'analysis';

let recorder = null;
let chunks = [];
let mediaStream = null;
let audioContext = null;
let captureMeta = null;

async function reportProgress(captureMessage) {
  try {
    await chrome.runtime.sendMessage({ type: 'ANALYSIS_PROGRESS', captureMessage });
  } catch {}
}

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveAnalysisResult(result) {
  const db = await openDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(result, 'latest');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted.'));
    });
  } finally {
    db.close();
  }
}

async function beginRecording(message) {
  if (recorder?.state === 'recording') throw new Error('A recording is already in progress.');
  captureMeta = message;
  chunks = [];

  mediaStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: message.streamId
      }
    },
    video: false
  });

  audioContext = new AudioContext();
  audioContext.createMediaStreamSource(mediaStream).connect(audioContext.destination);

  const mimeCandidates = ['audio/webm;codecs=opus', 'audio/webm'];
  const mimeType = mimeCandidates.find(type => MediaRecorder.isTypeSupported(type)) || '';
  recorder = mimeType ? new MediaRecorder(mediaStream, { mimeType }) : new MediaRecorder(mediaStream);
  recorder.ondataavailable = event => { if (event.data?.size) chunks.push(event.data); };
  recorder.start(1000);
}

async function decodeBlob(blob) {
  const ctx = new AudioContext();
  try {
    return await ctx.decodeAudioData(await blob.arrayBuffer());
  } finally {
    await ctx.close();
  }
}

async function resampleMono(input, sampleRate) {
  const length = Math.max(1, Math.ceil(input.duration * sampleRate));
  const offline = new OfflineAudioContext(1, length, sampleRate);
  const source = offline.createBufferSource();
  source.buffer = input;
  source.connect(offline.destination);
  source.start();
  return await offline.startRendering();
}

async function runBasicPitch(audioBuffer) {
  const basicPitch = new BasicPitch(BASIC_PITCH_MODEL_URL());
  const frames = [];
  const onsets = [];
  const contours = [];

  await basicPitch.evaluateModel(
    audioBuffer,
    (f, o, c) => { frames.push(...f); onsets.push(...o); contours.push(...c); },
    progress => {
      const pct = Math.round(progress * 100);
      void reportProgress(`Basic Pitch in Chrome… ${pct}%`);
    }
  );

  return { frames, onsets, contours };
}

async function analyseBlob(blob) {
  await reportProgress('Decoding captured audio locally…');
  const decoded = await decodeBlob(blob);

  let basicPitchAudio = await resampleMono(decoded, 22050);
  // Guitar isolation (beta, off by default): when the popup switch is on, the separator's guitar
  // estimate replaces the captured audio for every later stage (tempo, Guitar Ear, Basic Pitch),
  // the same way the accuracy test (eval-v1, separate=guitar_sep_v1_*) runs it. If it fails, the
  // capture is analysed as usual and the result carries a warning.
  let guitarEarSource = decoded;
  let separation = null;
  if (captureMeta?.isolateGuitar === true && (captureMeta.instrument || 'guitar') === 'guitar') {
    await reportProgress('Isolating the guitar… 0%');
    const sep = await separateGuitarBuffer(basicPitchAudio, (done, total) =>
      reportProgress(`Isolating the guitar… ${Math.round((100 * done) / total)}%`));
    if (sep.ok) {
      const isolated = new AudioBuffer({ length: sep.samples.length, sampleRate: basicPitchAudio.sampleRate, numberOfChannels: 1 });
      isolated.copyToChannel(sep.samples, 0);
      basicPitchAudio = isolated;
      guitarEarSource = isolated;
      separation = { requested: true, applied: true, ...sep.info };
      lastIsolatedWav = encodeWav16(sep.samples, basicPitchAudio.sampleRate);
    } else {
      console.warn('Guitar isolation failed; analysing the captured audio instead.', sep.error);
      separation = { requested: true, applied: false, error: sep.error, ...sep.info };
    }
  }
  return await transcribeAudio(
    {
      samples: basicPitchAudio.getChannelData(0),
      sampleRate: basicPitchAudio.sampleRate,
      durationSeconds: basicPitchAudio.duration,
      separation
    },
    {
      // Basic Pitch is given the AudioBuffer itself; its channel 0 is input.samples.
      runBasicPitch: () => runBasicPitch(basicPitchAudio),
      // Guitar Ear needs a 16 kHz AudioBuffer; it is resampled only when the pipeline asks for it.
      runGuitarEar: async () => analyzeGuitarEar(await resampleMono(guitarEarSource, 16000)),
      reportProgress
    },
    captureMeta
  );
}

// Guitar isolation (beta): the separated guitar of the last analysis as a 16-bit mono WAV, kept only
// in this extension's IndexedDB with the result so the result page can play it ("Isolated guitar").
let lastIsolatedWav = null;

function encodeWav16(samples, sampleRate) {
  const n = samples.length;
  const view = new DataView(new ArrayBuffer(44 + n * 2));
  const ascii = (offset, text) => { for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i)); };
  ascii(0, 'RIFF'); view.setUint32(4, 36 + n * 2, true); ascii(8, 'WAVE'); ascii(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); ascii(36, 'data'); view.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i += 1) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + 2 * i, Math.round(v * 32767), true);
  }
  return new Blob([view], { type: 'audio/wav' });
}

async function endRecording() {
  if (!recorder || recorder.state !== 'recording') throw new Error('No active recording.');

  const stopped = new Promise(resolve => recorder.addEventListener('stop', resolve, { once: true }));
  recorder.stop();
  await stopped;

  mediaStream?.getTracks().forEach(track => track.stop());
  await audioContext?.close();

  const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
  lastIsolatedWav = null;
  const result = await analyseBlob(blob);
  // One id per analysis; the service worker is the only primary uploader.
  result.run_id = crypto.randomUUID();
  const isolatedWav = lastIsolatedWav;

  // Share audio (opt-in): the clip and the isolated guitar go to the private diagnostic-audio
  // bucket under this run's id, before the diagnostics row is sent, so the row can say where they are.
  // Only for YouTube captures, the same runs that send a diagnostics row.
  if (captureMeta?.shareAudio === true && captureMeta?.videoId) {
    await reportProgress('Sending the audio for diagnostics…');
    result.audio_upload = await uploadDiagnosticAudio({
      runId: result.run_id,
      shareAudio: true,
      original: blob,
      isolated: isolatedWav,
      url: SUPABASE_URL,
      key: SUPABASE_PUBLISHABLE_KEY,
    });
  }

  const localResult = {
    ...result,
    captured_audio_blob: blob,
    captured_audio_mime_type: blob.type || 'audio/webm',
    captured_audio_size_bytes: blob.size,
    captured_audio_local_only: true,
    ...(isolatedWav ? { isolated_audio_blob: isolatedWav, isolated_audio_size_bytes: isolatedWav.size } : {})
  };
  lastIsolatedWav = null;
  await saveAnalysisResult(localResult);
  await chrome.runtime.sendMessage({ type: 'ANALYSIS_READY', result });

  chunks = [];
  recorder = null;
  mediaStream = null;
  audioContext = null;
  captureMeta = null;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.target !== 'offscreen') return;
  (async () => {
    if (message.type === 'BEGIN_RECORDING') await beginRecording(message);
    else if (message.type === 'END_RECORDING') await endRecording();
    sendResponse({ ok: true });
  })().catch(async error => {
    await chrome.runtime.sendMessage({ type: 'ANALYSIS_ERROR', error: error.message || String(error) });
    sendResponse({ ok: false, error: error.message || String(error) });
  });
  return true;
});
