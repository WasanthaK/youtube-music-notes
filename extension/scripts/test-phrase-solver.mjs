// Tests the whole-phrase fretboard solver (src/phraseSolver.js, S4-01).
//
// Pure Node, no dependencies. Checks: standard open chord shapes, a scale run staying in one
// position, an octave-up repeat moving position coherently, unisons and duplicates, out-of-range
// notes, pitch preservation, a let-ring arpeggio, a custom tuning, determinism, speed, and that
// the pipeline's solver flag is set.
//
// Run from extension/: node scripts/test-phrase-solver.mjs
import fs from 'node:fs';
import { assignNotesPhrase, solvePhraseClusters, STANDARD_TUNING, WEIGHTS } from '../src/phraseSolver.js';

const failures = [];
const check = (ok, message) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${message}`);
  if (!ok) failures.push(message);
};

const OPEN = { 1: 64, 2: 59, 3: 55, 4: 50, 5: 45, 6: 40 };
const fmt = notes => notes.map(n => (n.guitar ? `${n.midi}:${n.guitar.string}/${n.guitar.fret}` : `${n.midi}:-`)).join(' ');
const chord = (midis, start = 0, duration = 1) => midis.map((midi, i) => ({ start: start + i * 0.01, end: start + duration, midi }));
const line = (midis, start = 0, step = 0.25) => midis.map((midi, i) => ({ start: start + i * step, end: start + i * step + step * 0.96, midi }));
const frettedRange = notes => {
  const frets = notes.filter(n => n.guitar && n.guitar.fret > 0).map(n => n.guitar.fret);
  return frets.length ? { lo: Math.min(...frets), hi: Math.max(...frets) } : { lo: 0, hi: 0 };
};
let seed = 20261201;
const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);

console.log(`weights: ${Object.entries(WEIGHTS).map(([k, v]) => `${k}=${v}`).join(', ')}`);

// -------------------------------------------------------------------------------------------------
console.log('(i) open-position chords come out as their standard shapes');
{
  // Shapes as "string:fret" from string 6 to string 1 (x = not played).
  const SHAPES = {
    C: { midis: [48, 52, 55, 60, 64], shape: 'x32010' },
    G: { midis: [43, 47, 50, 55, 59, 67], shape: '320003' },
    D: { midis: [50, 57, 62, 66], shape: 'xx0232' },
    Am: { midis: [45, 52, 57, 60, 64], shape: 'x02210' },
    E: { midis: [40, 47, 52, 56, 59, 64], shape: '022100' },
    Em: { midis: [40, 47, 52, 55, 59, 64], shape: '022000' },
    A: { midis: [45, 52, 57, 61, 64], shape: 'x02220' },
  };
  for (const [name, { midis, shape }] of Object.entries(SHAPES)) {
    const out = assignNotesPhrase(chord(midis));
    const cells = ['x', 'x', 'x', 'x', 'x', 'x'];
    for (const note of out) if (note.guitar) cells[6 - note.guitar.string] = String(note.guitar.fret);
    const got = cells.join('');
    check(got === shape, `${name}: ${got} (expected ${shape})`);
  }
  // The same chords strummed in a progression keep their shapes.
  const progression = ['C', 'G', 'Am', 'E', 'D', 'C'].flatMap((name, k) => chord(SHAPES[name].midis, k * 0.5, 0.48));
  const out = assignNotesPhrase(progression);
  const shapesOut = [];
  for (let k = 0; k < 6; k += 1) {
    const cells = ['x', 'x', 'x', 'x', 'x', 'x'];
    out.filter(n => n.start >= k * 0.5 && n.start < k * 0.5 + 0.25).forEach(n => { cells[6 - n.guitar.string] = String(n.guitar.fret); });
    shapesOut.push(cells.join(''));
  }
  const expected = ['C', 'G', 'Am', 'E', 'D', 'C'].map(name => SHAPES[name].shape);
  check(shapesOut.join(' ') === expected.join(' '), `progression C G Am E D C: ${shapesOut.join(' ')}`);
}

// -------------------------------------------------------------------------------------------------
console.log('(ii) a scale run stays in one position');
{
  // A minor pentatonic, two octaves (A2..C5): fits box 1 at the 5th fret without a shift.
  const run = assignNotesPhrase(line([45, 48, 50, 52, 55, 57, 60, 62, 64, 67, 69, 72]));
  const r = frettedRange(run);
  check(r.hi - r.lo <= 3, `A minor pentatonic run: fretted frets ${r.lo}..${r.hi} (one 4-fret position) — ${fmt(run)}`);
  // Same run descending.
  const down = assignNotesPhrase(line([72, 69, 67, 64, 62, 60, 57, 55, 52, 50, 48, 45]));
  const rd = frettedRange(down);
  check(rd.hi - rd.lo <= 3, `descending run: fretted frets ${rd.lo}..${rd.hi} — ${fmt(down)}`);
  // C major scale from C3 to G4 fits open position.
  const major = assignNotesPhrase(line([48, 50, 52, 53, 55, 57, 59, 60, 62, 64, 65, 67]));
  const rm = frettedRange(major);
  check(rm.hi <= 3, `C major scale stays in open position (frets ${rm.lo}..${rm.hi}) — ${fmt(major)}`);
  // A mid-neck melody that has no open-position fingering (C minor, around the 8th fret).
  const midNeck = assignNotesPhrase(line([60, 63, 65, 67, 70, 72, 70, 67, 65, 63, 60]));
  const rn = frettedRange(midNeck);
  check(rn.hi - rn.lo <= 4 && midNeck.every(n => n.guitar.fret > 0), `C minor phrase in one position, no open strings (frets ${rn.lo}..${rn.hi}) — ${fmt(midNeck)}`);
}

// -------------------------------------------------------------------------------------------------
console.log('(iii) an octave-up repeat of a phrase moves position coherently');
{
  const phrase = [57, 60, 62, 64, 62, 60];
  const notes = [...line(phrase, 0), ...line(phrase.map(m => m + 12), phrase.length * 0.25 + 0.75)];
  const out = assignNotesPhrase(notes);
  const first = out.slice(0, phrase.length);
  const second = out.slice(phrase.length);
  const r1 = frettedRange(first);
  const r2 = frettedRange(second);
  check(r1.hi - r1.lo <= 3, `first statement in one position (frets ${r1.lo}..${r1.hi}) — ${fmt(first)}`);
  check(r2.hi - r2.lo <= 3, `octave-up repeat in one position (frets ${r2.lo}..${r2.hi}) — ${fmt(second)}`);
  check(r2.lo > r1.hi, `repeat sits higher on the neck (${r1.lo}..${r1.hi} -> ${r2.lo}..${r2.hi})`);
}

// -------------------------------------------------------------------------------------------------
console.log('(iv) unisons and duplicates');
{
  const unison = assignNotesPhrase(chord([64, 64]));
  check(unison.every(n => n.guitar) && unison[0].guitar.string !== unison[1].guitar.string,
    `E4 unison on two strings: ${fmt(unison)}`);
  const triple = assignNotesPhrase(chord([64, 64, 64]));
  check(triple.every(n => n.guitar) && new Set(triple.map(n => n.guitar.string)).size === 3,
    `E4 x3 on three strings: ${fmt(triple)}`);
  // E2 exists only on the low E string: a duplicate shares the position rather than being dropped.
  const dup = assignNotesPhrase(chord([40, 40, 47]));
  check(dup.every(n => n.guitar) && dup[0].guitar.string === 6 && dup[1].guitar.string === 6 && dup[0].guitar.fret === 0,
    `duplicate E2 shares string 6 fret 0: ${fmt(dup)}`);
  // Exact duplicate notes (same start) in a chord.
  const exact = assignNotesPhrase([...chord([48, 52, 55, 60, 64]), { start: 0, end: 1, midi: 60 }]);
  check(exact.every(n => n.guitar && OPEN[n.guitar.string] + n.guitar.fret === n.midi) && exact[5].guitar.string === 2 && exact[5].guitar.fret === 1 && exact[0].guitar.fret === 3,
    `C chord with a doubled C4 keeps the open C shape, the double shares B1: ${fmt(exact)}`);
}

// -------------------------------------------------------------------------------------------------
console.log('(v) out-of-range notes are null, the rest still placed');
{
  const notes = [{ start: 0, end: 0.5, midi: 30 }, { start: 0, end: 0.5, midi: 52 }, { start: 0.5, end: 1, midi: 100 }, { start: 1, end: 1.5, midi: 88 }, { start: 1.5, end: 2, midi: 89 }];
  const out = assignNotesPhrase(notes);
  check(out[0].guitar === null, `midi 30 (below E2) -> null`);
  check(out[1].guitar !== null, `midi 52 in the same cluster still placed: ${fmt([out[1]])}`);
  check(out[2].guitar === null, `midi 100 (above e 24th fret) -> null`);
  check(out[3].guitar?.string === 1 && out[3].guitar?.fret === 24, `midi 88 -> string 1 fret 24: ${fmt([out[3]])}`);
  check(out[4].guitar === null, `midi 89 -> null`);
  check(out.length === notes.length && out.every((n, i) => n.midi === notes[i].midi), 'one output per input note, in input order');
  const empty = assignNotesPhrase([]);
  check(Array.isArray(empty) && empty.length === 0, 'empty input -> empty output');
  // More than six notes at once: the six most confident are placed.
  const seven = chord([40, 45, 50, 55, 59, 64, 52]).map((n, i) => ({ ...n, confidence: i === 6 ? 0.1 : 0.9 }));
  const outSeven = assignNotesPhrase(seven);
  check(outSeven.filter(n => n.guitar).length === 6 && outSeven[6].guitar === null, `seven-note cluster: six placed, least confident dropped: ${fmt(outSeven)}`);
}

// -------------------------------------------------------------------------------------------------
// Random corpus: chords, dyads and lines mixed.
function randomCorpus(count) {
  const notes = [];
  let t = 0;
  while (notes.length < count) {
    const size = random() < 0.5 ? 1 : 1 + Math.floor(random() * 6);
    const base = 40 + Math.floor(random() * 30);
    for (let i = 0; i < size && notes.length < count; i += 1) {
      notes.push({ start: t + i * 0.006, end: t + 0.1 + random() * 0.8, midi: base + Math.floor(random() * 20), confidence: 0.3 + random() * 0.7 });
    }
    t += 0.08 + random() * 0.3;
  }
  return notes;
}

console.log('(vi) output pitch equals input pitch; one string per note in a cluster');
{
  const notes = randomCorpus(2000);
  const out = assignNotesPhrase(notes);
  const placed = out.filter(n => n.guitar);
  const wrong = placed.filter(n => OPEN[n.guitar.string] + n.guitar.fret !== n.midi || n.guitar.fret < 0 || n.guitar.fret > 24);
  check(wrong.length === 0, `${placed.length}/${out.length} placed, ${wrong.length} with a different pitch or fret out of 0..24`);
  check(placed.every(n => n.guitar.stringName === ['e', 'B', 'G', 'D', 'A', 'E'][n.guitar.string - 1]), 'stringName matches string (e B G D A E)');
  // Same check through the cluster API: within a cluster, two notes share a string only when they
  // are the same pitch at the same fret (a duplicate that could not get its own string).
  const clusters = solvePhraseClusters([chord([48, 52, 55, 60, 64]), chord([43, 47, 50, 55, 59, 67], 0.5), chord([40, 40, 47], 1)]);
  const clash = clusters.some(c => c.notes.some((a, i) => c.notes.some((b, j) => j > i && a.guitar.string === b.guitar.string && (a.midi !== b.midi))));
  check(!clash, 'no two different pitches on one string within a cluster');
}

// -------------------------------------------------------------------------------------------------
console.log('(vii) let-ring arpeggio keeps ringing notes on separate strings');
{
  // C major arpeggio, every note ringing for 1.5 s.
  const midis = [48, 55, 60, 64, 60, 55];
  const notes = midis.map((midi, i) => ({ start: i * 0.2, end: i * 0.2 + 1.5, midi }));
  const out = assignNotesPhrase(notes);
  const byPitch = new Map();
  let consistent = true;
  for (const n of out) {
    const key = `${n.guitar.string}`;
    if (byPitch.has(key) && byPitch.get(key) !== n.midi) consistent = false;
    byPitch.set(key, n.midi);
  }
  check(consistent, `each string carries one pitch while ringing: ${fmt(out)}`);
}

// -------------------------------------------------------------------------------------------------
console.log('(viii) tuning parameter');
{
  const dropD = [38, 45, 50, 55, 59, 64];
  const out = assignNotesPhrase(chord([38, 45, 50]), { tuning: dropD });
  check(out.every(n => n.guitar && n.guitar.fret === 0), `drop D: D2 A2 D3 all open: ${fmt(out)}`);
  check(out[0].guitar.string === 6 && out[0].guitar.stringName === 'D', `drop D low string named D: ${out[0].guitar.stringName}`);
  const std = assignNotesPhrase(chord([38]));
  check(std[0].guitar === null, 'D2 is unplaceable in standard tuning');
  check(STANDARD_TUNING.join(',') === '40,45,50,55,59,64', 'STANDARD_TUNING is E2 A2 D3 G3 B3 E4');
}

// -------------------------------------------------------------------------------------------------
console.log('(ix) deterministic');
{
  const notes = randomCorpus(1500);
  const a = JSON.stringify(assignNotesPhrase(notes));
  const b = JSON.stringify(assignNotesPhrase(notes));
  check(a === b, 'same input twice -> identical output');
  // Input order does not matter: shuffle and compare per note.
  const indexed = notes.map((note, id) => ({ ...note, id }));
  const shuffled = [...indexed];
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  const outA = new Map(assignNotesPhrase(indexed).map(n => [n.id, JSON.stringify(n.guitar)]));
  const outB = new Map(assignNotesPhrase(shuffled).map(n => [n.id, JSON.stringify(n.guitar)]));
  const differ = [...outA.keys()].filter(id => outA.get(id) !== outB.get(id)).length;
  check(differ === 0, `shuffled input order -> same assignment per note (${differ} differ)`);
}

// -------------------------------------------------------------------------------------------------
console.log('(x) speed');
{
  const time = fn => { const t0 = performance.now(); const out = fn(); return { ms: performance.now() - t0, out }; };
  assignNotesPhrase(randomCorpus(300)); // warm up the JIT
  const corpus = randomCorpus(2000);
  const r1 = time(() => assignNotesPhrase(corpus));
  check(r1.ms < 300, `2,000 mixed notes: ${r1.ms.toFixed(1)} ms (limit 300 ms)`);
  // Worst case: 90 s of 6-note strums every 125 ms (720 clusters, 4,320 notes), random voicings
  // of common chord tones so the fingering cache rarely hits.
  const strums = [];
  const roots = [40, 41, 43, 45, 47, 48, 50, 52];
  for (let k = 0; k < 720; k += 1) {
    const t = k * 0.125;
    const root = roots[Math.floor(random() * roots.length)];
    const voicing = [0, 7, 12, 16, 19, 24].map(iv => root + iv + (random() < 0.3 ? 12 : 0));
    voicing.forEach((midi, i) => strums.push({ start: t + i * 0.008, end: t + 0.35, midi, confidence: 0.4 + random() * 0.6 }));
  }
  const r2 = time(() => assignNotesPhrase(strums));
  check(r2.ms < 300, `90 s dense strumming (${strums.length} notes, 720 clusters): ${r2.ms.toFixed(1)} ms (limit 300 ms), ${r2.out.filter(n => n.guitar).length} placed`);
}

// -------------------------------------------------------------------------------------------------
console.log('(xi) pipeline solver flag');
{
  const source = fs.readFileSync('src/guitarEnginePhase2d.js', 'utf8');
  check(/export const SOLVER = 'phrase';/.test(source), "src/guitarEnginePhase2d.js: export const SOLVER = 'phrase'");
  check(source.includes('solvePhraseClusters(') && source.includes('assignClusterToGuitar('), 'both solvers are reachable from guitarEnginePhase2d.js');
  try {
    const mod = await import('../src/guitarEnginePhase2d.js');
    const notes = line([52, 57, 64]);
    const phrase = mod.assignNotesToGuitar(notes);
    const cluster = mod.assignNotesToGuitar(notes, { solver: 'cluster' });
    check(JSON.stringify(phrase) === JSON.stringify(assignNotesPhrase(notes)), 'assignNotesToGuitar() defaults to the phrase solver');
    check(cluster.every(n => n.guitar && OPEN[n.guitar.string] + n.guitar.fret === n.midi), `assignNotesToGuitar(..., { solver: 'cluster' }) still works: ${fmt(cluster)}`);
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && !fs.existsSync('node_modules')) {
      console.log(`  SKIPPED import of guitarEnginePhase2d.js: ${error.message.split('\n')[0]} (no node_modules here)`);
    } else {
      throw error;
    }
  }
}

if (failures.length) {
  console.log(`PHRASE_SOLVER_TEST_FAILED (${failures.length} problem${failures.length === 1 ? '' : 's'})`);
  process.exit(1);
}
console.log('PHRASE_SOLVER_TEST_OK');
