// Guitar isolation (beta) in plain Node: onnxruntime-node + an ONNX file given on the command line
// (tools/transcribe.mjs --separate MODEL.onnx), with the separation itself done by the shared
// src/guitarSeparatorCore.js (the same code the extension runs through src/guitarSeparatorBrowser.js).

import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  separateGuitarSamples,
  SEPARATOR_INPUT_DIMS,
  SEPARATOR_INPUT_NAME,
  SEPARATOR_MODEL_SHA256,
  SEPARATOR_SAMPLE_RATE,
} from '../../src/guitarSeparatorCore.js';

export async function separateGuitarNode(samples, sampleRate, modelPath, { log = () => {} } = {}) {
  if (sampleRate !== SEPARATOR_SAMPLE_RATE) throw new Error(`separator needs ${SEPARATOR_SAMPLE_RATE} Hz, got ${sampleRate}`);
  if (!fs.existsSync(modelPath)) throw new Error(`separator model not found: ${modelPath}`);
  const bytes = fs.readFileSync(modelPath);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const mod = await import('onnxruntime-node');
  const ort = mod?.InferenceSession ? mod : mod.default;
  const session = await ort.InferenceSession.create(bytes, { executionProviders: ['cpu'], graphOptimizationLevel: 'all' });
  if (!session.inputNames.includes(SEPARATOR_INPUT_NAME)) throw new Error(`unexpected separator inputs: ${session.inputNames.join(', ')}`);
  const outName = session.outputNames[0];
  const t0 = Date.now();
  let lastPct = -1;
  const res = await separateGuitarSamples(samples, async input => {
    const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, SEPARATOR_INPUT_DIMS) });
    return out[outName].data;
  }, {
    onProgress: (done, total) => {
      const pct = Math.round((100 * done) / total);
      if (pct >= lastPct + 25 || done === total) { lastPct = pct; log(`separating… ${pct}%`); }
    },
  });
  return {
    samples: res.samples,
    info: {
      requested: true, applied: true, model: modelPath.split(/[\\/]/).pop(), sha256,
      knownModel: sha256 === SEPARATOR_MODEL_SHA256, device: 'node-cpu', chunks: res.chunks,
      contract: res.contract, seconds: Math.round((Date.now() - t0) / 100) / 10,
    },
  };
}
