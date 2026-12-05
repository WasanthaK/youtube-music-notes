// Guitar isolation (beta): runs the guitar-sep-v1 separator on 22.05 kHz mono samples and returns
// the guitar estimate at the same rate and length. Environment-neutral like pipeline.js: the
// ONNX session is injected as `runModel`, so the browser (src/guitarSeparatorBrowser.js,
// onnxruntime-web) and the Node CLI (tools/lib/guitarSeparatorNode.mjs, onnxruntime-node) share
// this code. Model and contract: WasanthaK/guitar-ear-training docs/SEPARATOR_PLAN.md, release
// sep-v1-pilot (weights CC BY-NC 4.0, credits in NOTICE-separator.md).
//
//   22.05 kHz -> sep-chunking-v1 (5.99 s chunks, 25 % cross-faded overlap, reflect padding)
//   per chunk: RMS -> STFT (n_fft 2048, hop 512, periodic Hann) -> (re, im) / RMS -> model
//   -> complex mask on the unscaled spectrum -> iSTFT -> overlap-add

import FFT from 'fft.js';
import { planChunks, reflectPad, createOverlapAdd, chunkRms, CONTRACT } from './separator/sepChunking.js';
import { createStftEngine, applyMask, packModelInput, CHUNK, N_BINS, N_FRAMES, SAMPLE_RATE } from './separator/sepDsp.js';

export const SEPARATOR_SAMPLE_RATE = SAMPLE_RATE; // 22050, the same rate Basic Pitch uses
export const SEPARATOR_MODEL_NAME = 'guitar-sep-v1-pilot.fp32.onnx';
export const SEPARATOR_MODEL_SHA256 = '82376e3d011a14290ab42b0b0d936713e8fdc5773bbd8191442c781def668d2e';
export const SEPARATOR_MODEL_RELEASE = 'https://github.com/WasanthaK/guitar-ear-training/releases/tag/sep-v1-pilot';
export const SEPARATOR_INPUT_NAME = 'spec';
export const SEPARATOR_INPUT_DIMS = Object.freeze([1, 2, N_BINS, N_FRAMES]);
export const SEPARATOR_CHUNKING = CONTRACT;

let engine = null;
const getEngine = () => (engine ||= createStftEngine(FFT));

/**
 * @param {Float32Array} samples  mono samples at 22050 Hz
 * @param {(input: Float32Array) => Promise<Float32Array>} runModel
 *        Runs the ONNX model on one [1, 2, 1024, 259] input and returns the mask, flat [2, 1024, 259]
 *        (first output). Must not keep a reference to `input` (the buffer is reused).
 * @param {object} [options]
 * @param {(done: number, total: number) => (void|Promise<void>)} [options.onProgress]
 * @returns {Promise<{ samples: Float32Array, chunks: number, contract: string }>}
 */
export async function separateGuitarSamples(samples, runModel, options = {}) {
  if (!(samples instanceof Float32Array) || samples.length < 1) throw new Error('separator needs mono Float32Array samples');
  const eng = getEngine();
  const plan = planChunks(samples.length);
  const padded = reflectPad(samples, plan.padLeft, plan.padRight);
  const ola = createOverlapAdd(plan);
  const plane = N_BINS * N_FRAMES;
  const xr = new Float64Array(plane);
  const xi = new Float64Array(plane);
  const yr = new Float64Array(plane);
  const yi = new Float64Array(plane);
  const input = new Float32Array(2 * plane);
  const out = new Float32Array(CHUNK);
  for (let k = 0; k < plan.nChunks; k += 1) {
    const s = plan.starts[k];
    const chunk = padded.subarray(s, s + CHUNK);
    eng.stft(chunk, xr, xi);
    packModelInput(xr, xi, chunkRms(chunk), input);
    const mask = await runModel(input);
    if (!mask || mask.length !== 2 * plane) throw new Error(`separator model returned ${mask?.length} values, expected ${2 * plane}`);
    applyMask(mask, xr, xi, yr, yi);
    eng.istft(yr, yi, out);
    ola.add(k, out);
    if (options.onProgress) await options.onProgress(k + 1, plan.nChunks);
  }
  return { samples: ola.finish(), chunks: plan.nChunks, contract: CONTRACT };
}
