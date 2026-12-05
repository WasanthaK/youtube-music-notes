// Mirror of WasanthaK/guitar-ear-training bench/separator/chunking.mjs (contract sep-chunking-v1).

// Chunking contract v1 for the separator (docs/SEPARATOR_PLAN.md section 7.3).
// Mirror of guitar_ear/separator/chunking.py; both are checked against
// test/fixtures/chunking_v1.json. Isomorphic: runs in the browser and in Node.
//
//   chunk 132,096 samples, overlap 33,024 (25 %), hop 99,072, reflect padding (overlap on the
//   left, >= overlap on the right), linear cross-fade (n + 0.5) / overlap that sums to 1,
//   output divided by the weight sum and cropped back to the input length.

export const CHUNK = 132096;
export const OVERLAP = CHUNK / 4;      // 33,024
export const HOP = CHUNK - OVERLAP;    // 99,072
export const CONTRACT = 'sep-chunking-v1';

export function planChunks(n, chunk = CHUNK, overlap = OVERLAP) {
  if (!Number.isInteger(n) || n < 1) throw new Error('signal must have at least one sample');
  if (!(overlap >= 0 && overlap < chunk)) throw new Error('need 0 <= overlap < chunk');
  const hop = chunk - overlap;
  const padLeft = overlap;
  const nChunks = Math.max(1, Math.ceil((n + 2 * overlap - chunk) / hop) + 1);
  const paddedLen = (nChunks - 1) * hop + chunk;
  const padRight = paddedLen - n - padLeft;
  const starts = Array.from({ length: nChunks }, (_, k) => k * hop);
  return { n, chunk, hop, overlap, nChunks, padLeft, padRight, paddedLen, starts };
}

// numpy 'reflect' (edge not repeated), folded repeatedly for pads longer than the signal.
export function reflectIndex(i, length) {
  if (length === 1) return 0;
  const period = 2 * length - 2;
  const j = Math.abs(i) % period;
  return j >= length ? period - j : j;
}

export function reflectPad(x, left, right) {
  const n = x.length;
  const out = new Float32Array(left + n + right);
  for (let i = 0; i < left; i += 1) out[i] = x[reflectIndex(i - left, n)];
  out.set(x, left);
  for (let i = 0; i < right; i += 1) out[left + n + i] = x[reflectIndex(n + i, n)];
  return out;
}

export function crossfadeWeights(chunk = CHUNK, overlap = OVERLAP) {
  const w = new Float64Array(chunk).fill(1);
  for (let i = 0; i < overlap; i += 1) {
    const r = (i + 0.5) / overlap;
    w[i] = r;
    w[chunk - 1 - i] = r;
  }
  return w;
}

// Accumulator for chunk outputs; `add(k, y)` in any order, `finish()` returns Float32Array(n).
export function createOverlapAdd(plan) {
  const w = crossfadeWeights(plan.chunk, plan.overlap);
  const acc = new Float64Array(plan.paddedLen);
  const wsum = new Float64Array(plan.paddedLen);
  return {
    add(k, y) {
      if (y.length !== plan.chunk) throw new Error(`chunk output has ${y.length} samples, expected ${plan.chunk}`);
      const s = plan.starts[k];
      for (let i = 0; i < plan.chunk; i += 1) {
        acc[s + i] += w[i] * y[i];
        wsum[s + i] += w[i];
      }
    },
    finish() {
      const out = new Float32Array(plan.n);
      for (let i = 0; i < plan.n; i += 1) {
        const j = plan.padLeft + i;
        out[i] = acc[j] / Math.max(wsum[j], 1e-12);
      }
      return out;
    },
  };
}

// Synchronous convenience wrapper: process(chunkSamples, k) -> chunk output.
export function overlapAdd(x, process, chunk = CHUNK, overlap = OVERLAP) {
  const plan = planChunks(x.length, chunk, overlap);
  const padded = reflectPad(x, plan.padLeft, plan.padRight);
  const ola = createOverlapAdd(plan);
  plan.starts.forEach((s, k) => ola.add(k, process(padded.subarray(s, s + chunk), k)));
  return ola.finish();
}

export function chunkRms(x, floor = 1e-5) {
  let s = 0;
  for (let i = 0; i < x.length; i += 1) s += x[i] * x[i];
  return Math.max(Math.sqrt(s / x.length), floor);
}
