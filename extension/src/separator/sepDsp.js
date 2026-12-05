// Mirror of WasanthaK/guitar-ear-training bench/separator/dsp.mjs (P1, docs/SEPARATOR_PLAN.md 3.2).
// Keep the two in step; parity with the Python training code is checked there.

// STFT / iSTFT for the separator contract (docs/SEPARATOR_PLAN.md section 3.2), isomorphic.
// 22.05 kHz mono, n_fft 2048, hop 512, periodic Hann, center=True with reflect padding
// (torch.stft defaults), bins 0..1023 kept, Nyquist bin dropped (zero on the way back).
// The FFT class is injected: the bench and the product pass fft.js (same approach as the
// product's guitarEarFrontend.js); the Node tests can pass a reference FFT when fft.js is absent.

export const SAMPLE_RATE = 22050;
export const N_FFT = 2048;
export const HOP = 512;
export const N_BINS = 1024;
export const CHUNK = 132096;
export const N_FRAMES = CHUNK / HOP + 1;   // 259

function reflectIndex(i, length) {
  const period = 2 * length - 2;
  const j = Math.abs(i) % period;
  return j >= length ? period - j : j;
}

export function createStftEngine(FFT) {
  const fft = new FFT(N_FFT);
  const half = N_FFT / 2;
  const win = new Float64Array(N_FFT);
  for (let n = 0; n < N_FFT; n += 1) win[n] = 0.5 * (1 - Math.cos((2 * Math.PI * n) / N_FFT));

  const frame = new Float64Array(N_FFT);
  const spec = fft.createComplexArray();
  const full = fft.createComplexArray();
  const time = fft.createComplexArray();

  // fft.js normalises its inverse by 1/N; calibrate instead of assuming, so any FFT with the
  // same API works: an inverse of a unit DC bin must give 1/N in every sample.
  full.fill(0);
  full[0] = 1;
  fft.inverseTransform(time, full);
  const invScale = (1 / N_FFT) / time[0];

  // Window-square envelope of the centred overlap-add over one chunk (same for every chunk).
  const env = new Float64Array(CHUNK);
  for (let t = 0; t < N_FRAMES; t += 1) {
    const base = t * HOP - half;
    for (let n = 0; n < N_FFT; n += 1) {
      const j = base + n;
      if (j >= 0 && j < CHUNK) env[j] += win[n] * win[n];
    }
  }

  // x: Float32Array(CHUNK). Writes re/im as [bin * N_FRAMES + frame] into re, im.
  function stft(x, re, im) {
    if (x.length !== CHUNK) throw new Error(`stft expects ${CHUNK} samples`);
    for (let t = 0; t < N_FRAMES; t += 1) {
      const c = t * HOP;
      for (let n = 0; n < N_FFT; n += 1) {
        const j = c + n - half;
        frame[n] = x[j >= 0 && j < CHUNK ? j : reflectIndex(j, CHUNK)] * win[n];
      }
      fft.realTransform(spec, frame);
      for (let k = 0; k < N_BINS; k += 1) {
        re[k * N_FRAMES + t] = spec[2 * k];
        im[k * N_FRAMES + t] = spec[2 * k + 1];
      }
    }
  }

  // re/im: [bin * N_FRAMES + frame]; out: Float32Array(CHUNK).
  function istft(re, im, out) {
    const acc = new Float64Array(CHUNK);
    for (let t = 0; t < N_FRAMES; t += 1) {
      full.fill(0);
      for (let k = 0; k < N_BINS; k += 1) {
        const a = re[k * N_FRAMES + t];
        const b = im[k * N_FRAMES + t];
        full[2 * k] = a;
        full[2 * k + 1] = b;
        if (k > 0) {
          full[2 * (N_FFT - k)] = a;
          full[2 * (N_FFT - k) + 1] = -b;
        }
      }
      full[1] = 0;   // DC must be real; Nyquist (bin 1024) stays 0
      fft.inverseTransform(time, full);
      const base = t * HOP - half;
      for (let n = 0; n < N_FFT; n += 1) {
        const j = base + n;
        if (j >= 0 && j < CHUNK) acc[j] += time[2 * n] * invScale * win[n];
      }
    }
    for (let j = 0; j < CHUNK; j += 1) out[j] = env[j] > 1e-10 ? acc[j] / env[j] : 0;
    return out;
  }

  return { stft, istft, invScale };
}

// Y = M * X (complex). m = model mask [2, N_BINS, N_FRAMES] flat; writes into yr, yi.
export function applyMask(m, xr, xi, yr, yi) {
  const plane = N_BINS * N_FRAMES;
  for (let i = 0; i < plane; i += 1) {
    const mr = m[i];
    const mi = m[plane + i];
    yr[i] = mr * xr[i] - mi * xi[i];
    yi[i] = mr * xi[i] + mi * xr[i];
  }
}

// Model input: [1, 2, N_BINS, N_FRAMES] = (re, im) / rms.
export function packModelInput(xr, xi, rms, out) {
  const plane = N_BINS * N_FRAMES;
  const g = 1 / rms;
  for (let i = 0; i < plane; i += 1) {
    out[i] = xr[i] * g;
    out[plane + i] = xi[i] * g;
  }
  return out;
}
