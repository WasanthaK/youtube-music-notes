// Whole-phrase fretboard solver (S4-01).
//
// Picks a string and fret for every note by minimising one cost over the whole note sequence,
// instead of cluster by cluster. Notes are grouped into onset clusters (groupIntoOnsets, the
// same grouping the pipeline uses). For each cluster every fingering is enumerated (each note on
// its own string, fretted span <= MAX_SPAN, open strings free), and a beam-pruned Viterbi search
// runs over (fingering, hand position) states, cluster by cluster.
//
// Hand model: the fretting hand sits at an anchor fret p and covers frets p..p+3 without moving
// (one finger per fret). A fingering whose fretted notes all fall in that window costs no
// movement and leaves p unchanged ("lazy hand"); otherwise the hand shifts by the smallest
// amount that covers the new notes. Open strings never move the hand.
//
// Pure: no DOM, chrome, fs or other environment globals (scripts/test-pipeline-purity.mjs).

import { groupIntoOnsets } from './onsetClusters.js';

export const PHRASE_SOLVER_VERSION = 'phrase-viterbi-v1';

// Open-string MIDI pitches from the lowest (string 6) to the highest (string 1): E2 A2 D3 G3 B3 E4.
export const STANDARD_TUNING = Object.freeze([40, 45, 50, 55, 59, 64]);

// Cost weights, in "cost units". Chosen from first principles, NOT fitted to any GuitarSet data
// (eval-v1 rule: player 05 is held out; a later task may tune these on players 00-04).
// Reference point: one fret of hand shift at a normal note spacing costs W.shift.
export const WEIGHTS = Object.freeze({
  // Within a cluster (the shape of one fingering).
  span: 0.15,        // per fret between the lowest and highest fretted note: compact shapes first
  stretch: 0.6,      // extra per fret beyond HAND_WIDTH (a 5-fret span needs a stretch)
  relaxedSpan: 2.0,  // extra per fret beyond MAX_SPAN (only reached when nothing else fits)
  height: 0.005,     // per fret of the cluster's mean fretted fret: tie-break towards lower positions
  highPosition: 0.05, // per fret of the mean fretted fret above HIGH_POSITION_FRET (register: low notes
                     // are rarely played high up a thick string; frets 1-7 count as equally easy)
  stringGap: 0.4,    // per unused string inside a chord's string range (strums hit adjacent strings)
  crossing: 0.5,     // per note pair with the higher pitch on the thicker string
  openLow: -0.1,     // per open string while the hand is in open position (anchor <= OPEN_POSITION_MAX)
  openHigh: 0.5,     // per open string while the hand is up the neck (players stay in position)
  // Between consecutive clusters.
  shift: 0.1,        // per fret of hand shift (a long jump is barely harder than a short one)
  shiftFixed: 0.5,   // any hand shift at all (a position change is a discrete event)
  stringMove: 0.04,  // per string of picking-hand movement (mean string of one cluster to the next)
  ringCut: 0.6,      // a note on a string that is still sounding a different pitch from the previous cluster
});

// Structural constants (not weights).
const HAND_WIDTH = 3;            // anchor p covers frets p..p+3 without a stretch
const MAX_SPAN = 4;              // largest fretted span enumerated in the first pass
const RELAXED_MAX_SPAN = 7;      // fallback when no fingering fits MAX_SPAN
const OPEN_POSITION_MAX = 4;     // anchor at or below this counts as open position
const HIGH_POSITION_FRET = 7;    // mean fretted fret above this starts to cost WEIGHTS.highPosition
const TIME_REF_SECONDS = 0.25;   // a shift between clusters this far apart costs 1x
const TIME_FACTOR_MIN = 0.5;     // long rests make shifts cheaper, down to 0.5x
const TIME_FACTOR_MAX = 3;       // fast passages make shifts dearer, up to 3x
const RING_OVERLAP_SECONDS = 0.05; // previous note must ring this long into the next cluster to count
const MAX_FRET = 24;
const MAX_NOTES_PER_CLUSTER = 6;
const MAX_CANDIDATES = 24;       // fingerings kept per cluster, cheapest static cost first
const BEAM_WIDTH = 40;           // Viterbi states kept per cluster
const NULL_P = 31;               // key slot for "no hand position yet"

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

function buildStrings(tuning) {
  if (!Array.isArray(tuning) || !tuning.length || !tuning.every(Number.isInteger)) {
    throw new Error('phraseSolver: tuning must be an array of integer MIDI pitches, lowest string first');
  }
  const count = tuning.length;
  const lowestName = NOTE_NAMES[((tuning[0] % 12) + 12) % 12];
  // string 1 = highest-pitched string (last tuning entry).
  return tuning.map((openMidi, index) => {
    const string = count - index;
    let stringName = NOTE_NAMES[((openMidi % 12) + 12) % 12];
    if (string === 1 && count > 1 && stringName === lowestName) stringName = stringName.toLowerCase();
    return { string, stringName, openMidi };
  }).sort((a, b) => a.string - b.string);
}

const STANDARD_STRINGS = buildStrings(STANDARD_TUNING);

function positionsFor(midi, strings) {
  const out = [];
  for (const s of strings) {
    const fret = midi - s.openMidi;
    if (fret >= 0 && fret <= MAX_FRET) out.push({ string: s.string, fret });
  }
  return out;
}

// All fingerings of `midis` (each on its own string, fretted span <= maxSpan), cheapest first,
// at most MAX_CANDIDATES. Each fingering: { strings[], frets[] (parallel to midis), lo, hi,
// fretted, open, meanString, staticCost }.
function enumerateFingerings(midis, maxSpan, strings) {
  const options = midis.map(midi => positionsFor(midi, strings));
  if (options.some(list => !list.length)) return [];
  // Search the most constrained notes first; ties keep input order (deterministic).
  const order = midis.map((_, i) => i).sort((a, b) => options[a].length - options[b].length || a - b);
  const stringOf = new Array(midis.length);
  const fretOf = new Array(midis.length);
  const found = [];

  function visit(depth, usedMask, lo, hi) {
    if (depth === order.length) {
      found.push(makeFingering(midis, stringOf.slice(), fretOf.slice()));
      return;
    }
    const noteIndex = order[depth];
    for (const pos of options[noteIndex]) {
      const bit = 1 << pos.string;
      if (usedMask & bit) continue;
      let nextLo = lo, nextHi = hi;
      if (pos.fret > 0) {
        nextLo = Math.min(lo, pos.fret);
        nextHi = Math.max(hi, pos.fret);
        if (nextHi - nextLo > maxSpan) continue;
      }
      stringOf[noteIndex] = pos.string;
      fretOf[noteIndex] = pos.fret;
      visit(depth + 1, usedMask | bit, nextLo, nextHi);
    }
  }
  visit(0, 0, Infinity, -Infinity);
  found.forEach((fingering, index) => { fingering.order = index; });
  found.sort((a, b) => a.staticCost - b.staticCost || a.order - b.order);
  return found.slice(0, MAX_CANDIDATES);
}

function makeFingering(midis, strings, frets) {
  let lo = Infinity, hi = -Infinity, fretted = 0, open = 0, stringSum = 0, fretSum = 0;
  let minString = Infinity, maxString = -Infinity;
  for (let i = 0; i < frets.length; i += 1) {
    const fret = frets[i];
    if (fret > 0) {
      fretted += 1;
      fretSum += fret;
      lo = Math.min(lo, fret);
      hi = Math.max(hi, fret);
    } else {
      open += 1;
    }
    stringSum += strings[i];
    minString = Math.min(minString, strings[i]);
    maxString = Math.max(maxString, strings[i]);
  }
  const span = fretted > 1 ? hi - lo : 0;
  const meanFret = fretted ? fretSum / fretted : 0;
  let crossings = 0;
  for (let i = 0; i < midis.length; i += 1) {
    for (let j = i + 1; j < midis.length; j += 1) {
      // Thicker string = larger string number. Crossed when the higher pitch is on the thicker string.
      if ((midis[i] - midis[j]) * (strings[i] - strings[j]) > 0) crossings += 1;
    }
  }
  const gaps = midis.length > 1 ? (maxString - minString + 1 - midis.length) : 0;
  const staticCost =
    WEIGHTS.span * span +
    WEIGHTS.stretch * Math.max(0, span - HAND_WIDTH) +
    WEIGHTS.relaxedSpan * Math.max(0, span - MAX_SPAN) +
    WEIGHTS.height * meanFret +
    WEIGHTS.highPosition * Math.max(0, meanFret - HIGH_POSITION_FRET) +
    WEIGHTS.stringGap * gaps +
    WEIGHTS.crossing * crossings;
  return {
    strings, frets,
    lo: fretted ? lo : null,
    hi: fretted ? hi : null,
    fretted, open,
    meanString: stringSum / midis.length,
    staticCost,
  };
}

// Resolves one cluster into the notes that will be placed and their candidate fingerings.
// Mirrors assignClusterToGuitar's policy (highest confidence first, at most six notes, drop the
// least confident note while nothing fits) but removes out-of-range notes up front, relaxes the
// span before dropping anything, and lets exact unisons share a position as a last resort.
function prepareCluster(notes, strings, cache) {
  const byConfidence = notes
    .map((note, index) => ({ note, index }))
    .sort((a, b) => conf(b.note) - conf(a.note) || a.index - b.index)
    .map(item => item.note);
  const inRange = byConfidence.filter(note => Number.isInteger(note.midi) && positionsFor(note.midi, strings).length);
  let working = inRange.slice(0, MAX_NOTES_PER_CLUSTER);

  while (working.length) {
    // Duplicate pitches that cannot each get their own string share their twin's position.
    const unique = [];
    const shared = [];
    for (const note of working) {
      const twin = unique.find(item => item.midi === note.midi);
      if (twin) shared.push({ note, twin }); else unique.push(note);
    }
    // Order of preference: every note on its own string in a normal span; duplicates sharing a
    // position in a normal span (a doubled detection is likelier than a wide stretch); then the
    // same two with a relaxed span; only then drop the least confident note.
    for (const maxSpan of [MAX_SPAN, RELAXED_MAX_SPAN]) {
      const all = cachedFingerings(working.map(note => note.midi), maxSpan, strings, cache);
      if (all.length) return { placed: working, shared: [], candidates: all };
      if (shared.length) {
        const deduped = cachedFingerings(unique.map(note => note.midi), maxSpan, strings, cache);
        if (deduped.length) return { placed: unique, shared, candidates: deduped };
      }
    }
    working = working.slice(0, -1);
  }
  return { placed: [], shared: [], candidates: [] };
}

const conf = note => (Number.isFinite(Number(note.confidence)) ? Number(note.confidence) : 1);

function cachedFingerings(midis, maxSpan, strings, cache) {
  const key = `${maxSpan}|${midis.join(',')}`;
  let hit = cache.get(key);
  if (!hit) {
    hit = enumerateFingerings(midis, maxSpan, strings);
    cache.set(key, hit);
  }
  return hit;
}

function timeFactor(gapSeconds) {
  const gap = Math.max(gapSeconds, 1e-3);
  return Math.min(TIME_FACTOR_MAX, Math.max(TIME_FACTOR_MIN, TIME_REF_SECONDS / gap));
}

function openCost(fingering, anchor) {
  if (!fingering || !fingering.open) return 0;
  const inOpenPosition = anchor === null || anchor <= OPEN_POSITION_MAX;
  return fingering.open * (inOpenPosition ? WEIGHTS.openLow : WEIGHTS.openHigh);
}

// Cost that depends only on the two fingerings (and the clusters' notes): string changes and
// notes cut off on a still-ringing string.
function pairCost(prevCluster, prevFingering, cluster, fingering) {
  if (!prevFingering || !fingering) return 0;
  let cost = WEIGHTS.stringMove * Math.abs(fingering.meanString - prevFingering.meanString);
  const start = cluster.start;
  for (let i = 0; i < prevCluster.placed.length; i += 1) {
    const prevNote = prevCluster.placed[i];
    if (!(Number(prevNote.end) - start > RING_OVERLAP_SECONDS)) continue;
    const string = prevFingering.strings[i];
    for (let j = 0; j < cluster.placed.length; j += 1) {
      if (fingering.strings[j] === string && cluster.placed[j].midi !== prevNote.midi) cost += WEIGHTS.ringCut;
    }
  }
  return cost;
}

// Hand anchors a fingering may leave behind, given the anchor before it, with the shift distance.
// If the fingering fits the current window the hand stays. Otherwise it may move to any anchor
// whose window covers the fingering (the search picks the one that suits the following notes).
function nextAnchors(fingering, anchor) {
  if (!fingering || !fingering.fretted) return [{ anchor, shift: 0 }];
  const { lo, hi } = fingering;
  if (anchor !== null && lo >= anchor && hi <= anchor + HAND_WIDTH) return [{ anchor, shift: 0 }];
  const out = [];
  for (let p = Math.max(1, Math.min(lo, hi - HAND_WIDTH)); p <= lo; p += 1) {
    out.push({ anchor: p, shift: anchor === null ? 0 : Math.abs(p - anchor) });
  }
  return out;
}

/**
 * Solve a sequence of onset clusters as one phrase.
 *
 * @param {Array<Array<object>|{notes: Array<object>}>} clusters  Clusters in time order. Each note
 *        needs start and midi; end and confidence are used when present.
 * @param {{tuning?: number[]}} [options]  tuning: open-string MIDI pitches, lowest string first.
 * @returns {Array<{notes: object[], dropped: object[]}>} Per cluster: the placed notes (copies with
 *          `guitar: { string, stringName, fret }`, string 1 = highest string) and the notes that
 *          could not be placed.
 */
export function solvePhraseClusters(clusters, options = {}) {
  const strings = options.tuning ? buildStrings(options.tuning) : STANDARD_STRINGS;
  const cache = new Map();
  const prepared = clusters.map(cluster => {
    const notes = Array.isArray(cluster) ? cluster : (cluster?.notes || []);
    const starts = notes.map(note => Number(note.start)).filter(Number.isFinite);
    const start = starts.length ? starts.reduce((a, b) => a + b, 0) / starts.length : 0;
    return { notes, start, ...prepareCluster(notes, strings, cache) };
  });

  // Viterbi with a beam. A state is (fingering index, hand anchor); fingering -1 = empty cluster.
  let layer = [{ cand: -1, anchor: null, cost: 0, back: -1 }];
  const layers = [];
  for (let c = 0; c < prepared.length; c += 1) {
    const cluster = prepared[c];
    const prev = c > 0 ? prepared[c - 1] : null;
    const factor = prev ? timeFactor(cluster.start - prev.start) : 1;
    const candidates = cluster.candidates.length ? cluster.candidates.map((f, i) => ({ f, i })) : [{ f: null, i: -1 }];
    const pairMemo = new Map();
    const best = new Map();
    for (let s = 0; s < layer.length; s += 1) {
      const state = layer[s];
      const prevFingering = prev && state.cand >= 0 ? prev.candidates[state.cand] : null;
      for (const { f, i } of candidates) {
        const memoKey = state.cand * 64 + i;
        let pc = pairMemo.get(memoKey);
        if (pc === undefined) {
          pc = prev ? pairCost(prev, prevFingering, cluster, f) : 0;
          pairMemo.set(memoKey, pc);
        }
        const base = state.cost + pc + (f ? f.staticCost : 0);
        for (const { anchor, shift } of nextAnchors(f, state.anchor)) {
          const cost = base + openCost(f, anchor) + (shift ? (WEIGHTS.shiftFixed + WEIGHTS.shift * shift) * factor : 0);
          const key = (i + 1) * 32 + (anchor === null ? NULL_P : anchor);
          const existing = best.get(key);
          if (!existing || cost < existing.cost) best.set(key, { cand: i, anchor, cost, back: s, key });
        }
      }
    }
    layer = [...best.values()].sort((a, b) => a.cost - b.cost || a.key - b.key).slice(0, BEAM_WIDTH);
    layers.push(layer);
  }

  // Backtrack.
  const chosen = new Array(prepared.length).fill(-1);
  if (layers.length) {
    let index = 0; // layers are sorted, so index 0 is the cheapest final state
    for (let c = layers.length - 1; c >= 0; c -= 1) {
      const state = layers[c][index];
      chosen[c] = state.cand;
      index = state.back;
    }
  }

  return prepared.map((cluster, c) => {
    const fingering = chosen[c] >= 0 ? cluster.candidates[chosen[c]] : null;
    if (!fingering) return { notes: [], dropped: [...cluster.notes] };
    const guitarFor = j => {
      const string = fingering.strings[j];
      return { string, stringName: strings[string - 1].stringName, fret: fingering.frets[j] };
    };
    const placedNotes = cluster.placed.map((note, j) => ({ ...note, guitar: guitarFor(j) }));
    for (const { note, twin } of cluster.shared) {
      placedNotes.push({ ...note, guitar: guitarFor(cluster.placed.indexOf(twin)) });
    }
    const placedSet = new Set([...cluster.placed, ...cluster.shared.map(item => item.note)]);
    return { notes: placedNotes, dropped: cluster.notes.filter(note => !placedSet.has(note)) };
  });
}

/**
 * Same contract as assignNotesToGuitar (guitarEnginePhase2d.js), with the whole-phrase solver:
 * one entry per input note, in input order, with `guitar` ({ string, stringName, fret }) or
 * `guitar: null` when the note cannot be placed.
 */
export function assignNotesPhrase(inputNotes, options = {}) {
  const tagged = inputNotes.map((note, index) => ({
    ...note,
    confidence: Number.isFinite(Number(note.confidence)) ? Number(note.confidence) : 1,
    __index: index,
  }));
  const clusters = groupIntoOnsets([...tagged].sort((a, b) => a.start - b.start || a.midi - b.midi || a.__index - b.__index));
  const placed = new Array(tagged.length).fill(null);
  for (const result of solvePhraseClusters(clusters, options)) {
    for (const note of result.notes) placed[note.__index] = note.guitar;
  }
  return inputNotes.map((note, index) => ({ ...note, guitar: placed[index] }));
}
