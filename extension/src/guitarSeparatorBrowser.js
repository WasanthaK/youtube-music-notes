import * as ort from 'onnxruntime-web/wasm';
import {
  separateGuitarSamples,
  SEPARATOR_MODEL_NAME,
  SEPARATOR_MODEL_SHA256,
  SEPARATOR_INPUT_NAME,
  SEPARATOR_INPUT_DIMS,
  SEPARATOR_SAMPLE_RATE,
} from './guitarSeparatorCore.js';

// Browser adapter for guitar isolation (beta): loads the packaged separator model through
// chrome.runtime.getURL, checks its SHA-256, and runs src/guitarSeparatorCore.js with
// onnxruntime-web (WASM, same runtime files and settings as Guitar Ear).

const MODEL_URL = () => chrome.runtime.getURL(`dist/models/${SEPARATOR_MODEL_NAME}`);
const ORT_MJS_URL = () => chrome.runtime.getURL('dist/ort/ort-wasm-simd-threaded.mjs');
const ORT_WASM_URL = () => chrome.runtime.getURL('dist/ort/ort-wasm-simd-threaded.wasm');

let sessionPromise = null;

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
}

async function createSession() {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmPaths = { mjs: ORT_MJS_URL(), wasm: ORT_WASM_URL() };
  const response = await fetch(MODEL_URL(), { cache: 'no-store' });
  if (!response.ok) throw new Error(`separator model fetch failed: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const sha256 = await sha256Hex(bytes);
  if (sha256 !== SEPARATOR_MODEL_SHA256) {
    throw new Error(`separator model SHA mismatch: expected ${SEPARATOR_MODEL_SHA256}, got ${sha256}`);
  }
  const session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  if (!session.inputNames.includes(SEPARATOR_INPUT_NAME)) {
    throw new Error(`unexpected separator inputs: ${session.inputNames.join(', ')}`);
  }
  return { session, sha256 };
}

function getSession() {
  if (!sessionPromise) {
    sessionPromise = createSession().catch(error => {
      sessionPromise = null; // allow a retry on the next capture
      throw error;
    });
  }
  return sessionPromise;
}

/**
 * Isolates the guitar in a 22.05 kHz mono AudioBuffer.
 * @returns {Promise<{ok: true, samples: Float32Array, info: object} | {ok: false, error: string, info: object}>}
 */
export async function separateGuitarBuffer(audioBuffer, onProgress) {
  const t0 = performance.now();
  const info = { model: SEPARATOR_MODEL_NAME, device: 'browser-wasm' };
  try {
    if (audioBuffer.sampleRate !== SEPARATOR_SAMPLE_RATE) {
      throw new Error(`separator needs ${SEPARATOR_SAMPLE_RATE} Hz audio, got ${audioBuffer.sampleRate}`);
    }
    const { session, sha256 } = await getSession();
    info.sha256 = sha256;
    const outName = session.outputNames[0];
    const runModel = async input => {
      const tensor = new ort.Tensor('float32', input, SEPARATOR_INPUT_DIMS);
      const result = await session.run({ [session.inputNames[0]]: tensor });
      return result[outName].data;
    };
    const res = await separateGuitarSamples(audioBuffer.getChannelData(0), runModel, { onProgress });
    info.chunks = res.chunks;
    info.contract = res.contract;
    info.seconds = Math.round((performance.now() - t0) / 100) / 10;
    return { ok: true, samples: res.samples, info };
  } catch (error) {
    info.seconds = Math.round((performance.now() - t0) / 100) / 10;
    return { ok: false, error: error?.message || String(error), info };
  }
}
