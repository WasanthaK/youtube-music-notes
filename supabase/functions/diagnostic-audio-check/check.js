// Pure audio checks for diagnostic-audio-check (no Deno or Node APIs), so Node can test them:
// extension/scripts/test-diagnostic-audio-check.mjs.
// Compares a run's TAB (extra.note_trace) with its isolated-guitar WAV: is there energy at each
// note's pitch when it starts, does the level jump at its start, and are there clear note starts
// in the audio that the TAB has no note for.

export const CHECK_VERSION = 'audio-check-v1';

export function parseWav(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o) => String.fromCharCode(view.getUint8(o), view.getUint8(o + 1), view.getUint8(o + 2), view.getUint8(o + 3));
  if (bytes.byteLength < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a WAV file');
  let offset = 12;
  let fmt = null;
  while (offset + 8 <= bytes.byteLength) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ') {
      fmt = {
        format: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bits: view.getUint16(body + 14, true),
      };
    } else if (id === 'data') {
      if (!fmt || fmt.format !== 1 || fmt.bits !== 16) throw new Error('only 16-bit PCM WAV is supported');
      const frames = Math.floor(Math.min(size, bytes.byteLength - body) / (2 * fmt.channels));
      const samples = new Float32Array(frames);
      for (let i = 0; i < frames; i += 1) {
        let sum = 0;
        for (let c = 0; c < fmt.channels; c += 1) sum += view.getInt16(body + 2 * (i * fmt.channels + c), true);
        samples[i] = sum / (fmt.channels * 32768);
      }
      return { sampleRate: fmt.sampleRate, samples };
    }
    offset = body + size + (size % 2);
  }
  throw new Error('WAV has no data chunk');
}

const midiHz = (m) => 440 * Math.pow(2, (m - 69) / 12);
const db = (x) => 10 * Math.log10(Math.max(x, 1e-12));

function hann(n) {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i += 1) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  return w;
}

// Power at one frequency over a windowed frame (Goertzel).
function powerAt(frame, sampleRate, hz) {
  if (hz <= 0 || hz >= sampleRate / 2) return 0;
  const k = 2 * Math.cos((2 * Math.PI * hz) / sampleRate);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < frame.length; i += 1) {
    const s0 = frame[i] + k * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return (s1 * s1 + s2 * s2 - k * s1 * s2) / (frame.length * frame.length);
}

const HARMONIC_WEIGHTS = [1, 0.8, 0.6, 0.4];
function salience(frame, sampleRate, midi) {
  const f0 = midiHz(midi);
  let total = 0;
  HARMONIC_WEIGHTS.forEach((w, i) => { total += w * powerAt(frame, sampleRate, f0 * (i + 1)); });
  return total;
}

function meanSquare(samples, from, to) {
  const a = Math.max(0, from);
  const b = Math.min(samples.length, to);
  if (b <= a) return 0;
  let sum = 0;
  for (let i = a; i < b; i += 1) sum += samples[i] * samples[i];
  return sum / (b - a);
}

// Note starts in the audio: hops of ~11.6 ms where the level rises 6 dB or more over ~35 ms
// and the frame is no quieter than 35 dB under the loudest part.
export function audioOnsets(samples, sampleRate) {
  const hop = Math.max(1, Math.round(sampleRate * 0.0116));
  const levels = [];
  for (let i = 0; i + hop <= samples.length; i += hop) levels.push(db(meanSquare(samples, i, i + hop)));
  const loudest = levels.reduce((m, v) => Math.max(m, v), -120);
  const onsets = [];
  let last = -Infinity;
  for (let i = 3; i < levels.length; i += 1) {
    const rise = levels[i] - Math.min(levels[i - 1], levels[i - 2], levels[i - 3]);
    const t = (i * hop) / sampleRate;
    if (rise >= 6 && levels[i] > loudest - 35 && t - last > 0.05) {
      onsets.push(t);
      last = t;
    }
  }
  return { onsets, loudestDb: loudest, levels, hopSeconds: hop / sampleRate };
}

function noteVerdict(samples, sampleRate, note, window, loudestDb) {
  const midi = Math.round(Number(note.midi));
  const start = Math.round((Number(note.start) + 0.02) * sampleRate);
  const frame = new Float32Array(window.length);
  for (let i = 0; i < window.length; i += 1) frame[i] = (samples[start + i] || 0) * window[i];

  const level = db(meanSquare(samples, start, start + window.length));
  const before = db(meanSquare(samples, start - Math.round(0.07 * sampleRate), start - Math.round(0.02 * sampleRate)));
  const own = salience(frame, sampleRate, midi);
  const neighbours = [-2, -1, 1, 2].map((d) => salience(frame, sampleRate, midi + d));
  const neighbourMean = neighbours.reduce((a, b) => a + b, 0) / neighbours.length;
  const ratio = own / Math.max(neighbourMean, 1e-15);
  // Energy at 2f with little at f and 3f says the note is likely an octave higher than written.
  const f0 = midiHz(midi);
  const ownOdd = powerAt(frame, sampleRate, f0) + powerAt(frame, sampleRate, 3 * f0);
  const ownSecond = powerAt(frame, sampleRate, 2 * f0);
  // Energy at the sub-octave's own odd partials (f/2, 3f/2) says the note may be an octave too high.
  const subOdd = powerAt(frame, sampleRate, f0 / 2) + powerAt(frame, sampleRate, (3 * f0) / 2);
  const ownFundamental = powerAt(frame, sampleRate, f0);

  let verdict = 'supported';
  if (level < loudestDb - 45) verdict = 'in_silence';
  else if (ratio < 1.5) verdict = 'no_pitch_evidence';
  else if (ownSecond > 4 * ownOdd) verdict = 'maybe_octave_too_low';
  else if (subOdd > 2 * ownFundamental && subOdd > 0.5 * own) verdict = 'maybe_octave_too_high';
  return {
    start: Number(note.start),
    midi,
    string: note.string ?? null,
    fret: note.fret ?? null,
    confidence: note.confidence ?? null,
    pitch_ratio: Math.round(ratio * 100) / 100,
    level_db: Math.round(level * 10) / 10,
    jump_db: Math.round((level - before) * 10) / 10,
    verdict,
  };
}

export function checkRun({ samples, sampleRate }, noteTrace, { worst = 15 } = {}) {
  const duration = samples.length / sampleRate;
  const notes = (noteTrace || []).filter((n) => Number.isFinite(Number(n.midi)) && Number(n.start) < duration);
  const size = sampleRate >= 32000 ? 4096 : 2048;
  const window = hann(size);
  const { onsets, loudestDb, levels, hopSeconds } = audioOnsets(samples, sampleRate);

  const perNote = notes.map((n) => noteVerdict(samples, sampleRate, n, window, loudestDb));
  const counts = {};
  for (const v of perNote) counts[v.verdict] = (counts[v.verdict] || 0) + 1;

  const starts = [...new Set(notes.map((n) => Math.round(Number(n.start) * 100) / 100))].sort((a, b) => a - b);
  const near = (t, list, tol) => {
    let lo = 0;
    let hi = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (Math.abs(list[mid] - t) <= tol) return true;
      if (list[mid] < t) lo = mid + 1; else hi = mid - 1;
    }
    return false;
  };
  const missedOnsets = onsets.filter((t) => !near(t, starts, 0.07));
  const startsWithOnset = starts.filter((t) => near(t, onsets, 0.07)).length;

  const silentHops = levels.filter((l) => l < loudestDb - 45).length;
  const segments = [];
  for (let t0 = 0; t0 < duration; t0 += 10) {
    const inSeg = perNote.filter((v) => v.start >= t0 && v.start < t0 + 10);
    segments.push({
      from: t0,
      notes: inSeg.length,
      supported: inSeg.filter((v) => v.verdict === 'supported').length,
      audio_onsets: onsets.filter((t) => t >= t0 && t < t0 + 10).length,
      missed_onsets: missedOnsets.filter((t) => t >= t0 && t < t0 + 10).length,
    });
  }
  const ratios = perNote.map((v) => v.pitch_ratio).sort((a, b) => a - b);
  const pct = (n, d) => (d ? Math.round((1000 * n) / d) / 10 : null);

  return {
    check_version: CHECK_VERSION,
    audio: {
      seconds: Math.round(duration * 100) / 100,
      sample_rate: sampleRate,
      loudest_db: Math.round(loudestDb * 10) / 10,
      quiet_percent: pct(silentHops, levels.length),
    },
    notes: {
      total: perNote.length,
      distinct_starts: starts.length,
      counts,
      supported_percent: pct(counts.supported || 0, perNote.length),
      median_pitch_ratio: ratios.length ? ratios[Math.floor(ratios.length / 2)] : null,
      starts_on_audio_onset_percent: pct(startsWithOnset, starts.length),
    },
    audio_onsets: {
      total: onsets.length,
      without_a_note: missedOnsets.length,
      without_a_note_times: missedOnsets.slice(0, 40).map((t) => Math.round(t * 100) / 100),
    },
    segments,
    worst_notes: perNote
      .filter((v) => v.verdict !== 'supported')
      .sort((a, b) => a.pitch_ratio - b.pitch_ratio)
      .slice(0, worst),
    _hop_seconds: hopSeconds,
  };
}
