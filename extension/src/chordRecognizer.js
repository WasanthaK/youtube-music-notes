// CHORD-01: chord names from Basic Pitch's pitch activations (the same frames the TAB is built from).
// Pure: no browser or Node APIs, so the CLI, the offscreen page and tests share it.
//
// For each beat (or half second without a beat grid) the activations of MIDI 36-96, less the 3rd
// harmonic that leaks in from 19 semitones down, are folded into
// 12 pitch classes, plus a separate bass profile (MIDI 36-55). Each beat is scored against chord
// shapes on all 12 roots, and a Viterbi pass keeps a chord until the music clearly moves, so a
// passing note doesn't flip the name. Beats with too little energy are "N" (no chord).

export const CHORD_RECOGNIZER_VERSION = 'chord-v1-bp-chroma';
export const BASIC_PITCH_FPS = 22050 / 256;
const BASIC_PITCH_MIN_MIDI = 21;
const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

// Interval sets and a small preference for plainer chords when the evidence is even.
export const QUALITIES = [
  { id: '', intervals: [0, 4, 7], prior: 0 },
  { id: 'm', intervals: [0, 3, 7], prior: 0 },
  { id: '7', intervals: [0, 4, 7, 10], prior: -0.03 },
  { id: 'maj7', intervals: [0, 4, 7, 11], prior: -0.04 },
  { id: 'm7', intervals: [0, 3, 7, 10], prior: -0.03 },
  { id: 'sus4', intervals: [0, 5, 7], prior: -0.05 },
  { id: 'sus2', intervals: [0, 2, 7], prior: -0.06 },
  { id: 'dim', intervals: [0, 3, 6], prior: -0.06 },
];

const DEFAULTS = {
  minMidi: 36,
  maxMidi: 96,
  bassMaxMidi: 55,
  bassBonus: 0.2,
  stayProbability: 0.8,
  sharpness: 12,
  noChordEnergy: 0.02, // mean activation per frame summed over pitches, below this a beat is "N"
  segmentSeconds: 0.5,
  // Basic Pitch still leaks some of a note's 3rd harmonic (an octave and a fifth up) into the
  // activations; take this share of the note 19 semitones down off each pitch first.
  thirdHarmonicSuppression: 0.5,
};

const pcName = pc => NAMES[((pc % 12) + 12) % 12];
export const chordLabel = (root, quality) => (root == null ? 'N' : `${pcName(root)}${quality}`);

function templates() {
  const out = [];
  for (let root = 0; root < 12; root += 1) {
    for (const q of QUALITIES) {
      const v = new Float64Array(12);
      q.intervals.forEach((iv, i) => { v[(root + iv) % 12] = i === 0 ? 1.1 : (iv === 10 || iv === 11 ? 0.8 : 1); });
      const norm = Math.hypot(...v);
      for (let i = 0; i < 12; i += 1) v[i] /= norm;
      out.push({ root, quality: q.id, label: chordLabel(root, q.id), prior: q.prior, v });
    }
  }
  return out;
}
const TEMPLATES = templates();

function segmentBounds(durationSeconds, beatTimes, segmentSeconds) {
  const beats = (beatTimes || []).filter(t => Number.isFinite(t) && t >= 0 && t < durationSeconds).sort((a, b) => a - b);
  const edges = beats.length >= 2 ? [0, ...beats.filter(t => t > 0.05), durationSeconds] : [];
  if (!edges.length) for (let t = 0; t < durationSeconds; t += segmentSeconds) edges.push(t);
  if (edges[edges.length - 1] < durationSeconds) edges.push(durationSeconds);
  const segs = [];
  for (let i = 0; i + 1 < edges.length; i += 1) if (edges[i + 1] - edges[i] > 0.02) segs.push([edges[i], edges[i + 1]]);
  return segs;
}

// frames: Basic Pitch frame activations, one array of 88 values (MIDI 21-108) per frame.
export function recognizeChords(frames, { durationSeconds, beatTimes = [], fps = BASIC_PITCH_FPS, ...overrides } = {}) {
  const cfg = { ...DEFAULTS, ...overrides };
  const nFrames = frames?.length || 0;
  const duration = Number.isFinite(durationSeconds) ? durationSeconds : nFrames / fps;
  const segments = segmentBounds(duration, beatTimes, cfg.segmentSeconds);
  if (!nFrames || !segments.length) return { version: CHORD_RECOGNIZER_VERSION, chords: [], beats: [] };

  const perBeat = segments.map(([start, end]) => {
    const f0 = Math.max(0, Math.round(start * fps));
    const f1 = Math.min(nFrames, Math.max(f0 + 1, Math.round(end * fps)));
    const chroma = new Float64Array(12);
    const bass = new Float64Array(12);
    let energy = 0;
    for (let f = f0; f < f1; f += 1) {
      const row = frames[f];
      for (let midi = cfg.minMidi; midi <= cfg.maxMidi; midi += 1) {
        const below = midi - 19 - BASIC_PITCH_MIN_MIDI;
        const v = Number(row?.[midi - BASIC_PITCH_MIN_MIDI] || 0)
          - cfg.thirdHarmonicSuppression * (below >= 0 ? Number(row?.[below] || 0) : 0);
        if (v <= 0) continue;
        chroma[midi % 12] += v;
        if (midi <= cfg.bassMaxMidi) bass[midi % 12] += v;
        energy += v;
      }
    }
    const meanEnergy = energy / Math.max(1, f1 - f0);
    const norm = Math.hypot(...chroma) || 1;
    const c = Array.from(chroma, x => x / norm);
    const bassTotal = bass.reduce((a, b) => a + b, 0);
    const bassPc = bassTotal > 0 ? bass.indexOf(Math.max(...bass)) : null;
    const scores = TEMPLATES.map(t => {
      let s = 0;
      for (let i = 0; i < 12; i += 1) s += c[i] * t.v[i];
      if (bassPc != null && bassPc === t.root) s += cfg.bassBonus * Math.min(1, bassTotal / Math.max(energy, 1e-9) * 3);
      return s + t.prior;
    });
    return { start, end, meanEnergy, scores, silent: meanEnergy < cfg.noChordEnergy };
  });

  // Viterbi over beats. State K = "N".
  const K = TEMPLATES.length;
  const logStay = Math.log(cfg.stayProbability);
  const logMove = Math.log((1 - cfg.stayProbability) / K);
  const emission = beat => {
    const e = new Float64Array(K + 1);
    if (beat.silent) { e.fill(-50); e[K] = 0; return e; }
    for (let k = 0; k < K; k += 1) e[k] = cfg.sharpness * beat.scores[k];
    e[K] = cfg.sharpness * 0.55; // N only wins when no shape fits at all
    return e;
  };
  let prev = emission(perBeat[0]);
  const back = [];
  for (let i = 1; i < perBeat.length; i += 1) {
    const e = emission(perBeat[i]);
    let bestPrev = 0;
    for (let k = 1; k <= K; k += 1) if (prev[k] > prev[bestPrev]) bestPrev = k;
    const cur = new Float64Array(K + 1);
    const ptr = new Int32Array(K + 1);
    for (let k = 0; k <= K; k += 1) {
      const stay = prev[k] + logStay;
      const move = prev[bestPrev] + logMove;
      if (stay >= move) { cur[k] = stay + e[k]; ptr[k] = k; } else { cur[k] = move + e[k]; ptr[k] = bestPrev; }
    }
    back.push(ptr);
    prev = cur;
  }
  let state = 0;
  for (let k = 1; k <= K; k += 1) if (prev[k] > prev[state]) state = k;
  const path = new Array(perBeat.length);
  path[perBeat.length - 1] = state;
  for (let i = perBeat.length - 2; i >= 0; i -= 1) { state = back[i][state]; path[i] = state; }

  const beats = perBeat.map((b, i) => {
    const k = path[i];
    const t = k < K ? TEMPLATES[k] : null;
    const sorted = b.silent ? [] : [...b.scores].sort((x, y) => y - x);
    return {
      start: b.start,
      end: b.end,
      label: t ? t.label : 'N',
      root: t ? t.root : null,
      quality: t ? t.quality : null,
      fit: t && !b.silent ? Math.round(b.scores[k] * 1000) / 1000 : null,
      margin: sorted.length > 1 && t ? Math.round((b.scores[k] - (sorted[0] === b.scores[k] ? sorted[1] : sorted[0])) * 1000) / 1000 : null,
    };
  });
  const chords = [];
  for (const b of beats) {
    const last = chords[chords.length - 1];
    if (last && last.label === b.label) { last.end = b.end; last.beats += 1; last.fitSum += b.fit ?? 0; continue; }
    chords.push({ start: b.start, end: b.end, label: b.label, root: b.root, quality: b.quality, beats: 1, fitSum: b.fit ?? 0 });
  }
  return {
    version: CHORD_RECOGNIZER_VERSION,
    chords: chords.map(({ fitSum, ...c }) => ({
      ...c,
      start: Math.round(c.start * 1000) / 1000,
      end: Math.round(c.end * 1000) / 1000,
      fit: c.label === 'N' ? null : Math.round((fitSum / c.beats) * 1000) / 1000,
    })),
    beats,
  };
}

// Reference helper for tests and evaluation: the same scoring on a piano roll built from notes.
export function framesFromNotes(notes, durationSeconds, fps = BASIC_PITCH_FPS) {
  const n = Math.ceil(durationSeconds * fps);
  const frames = Array.from({ length: n }, () => new Float32Array(88));
  for (const note of notes || []) {
    const k = Math.round(Number(note.midi)) - BASIC_PITCH_MIN_MIDI;
    if (k < 0 || k >= 88) continue;
    const f0 = Math.max(0, Math.floor(Number(note.start) * fps));
    const f1 = Math.min(n, Math.ceil(Number(note.end ?? note.start + 0.2) * fps));
    for (let f = f0; f < f1; f += 1) frames[f][k] = Math.max(frames[f][k], 1);
  }
  return frames;
}
