// CHORD-01 sanity check on the three CI clips: the chord names the pipeline gives against chord
// names worked out from the clips' reference notes with the same recognizer and beats.
// Run from extension/ after `bash scripts/eval-ci.sh` (it reads $RUNNER_TEMP|$TMPDIR|/tmp/eval-ci-runs):
//   node scripts/eval-chords-ci.mjs [--min-root 0.5]
// This is not a chord ground truth (GuitarSet's chord labels live with the held-out set); it shows
// whether the recognizer reads the same harmony from the audio as from the notes really played.
import fs from 'node:fs';
import path from 'node:path';
import { recognizeChords, framesFromNotes } from '../src/chordRecognizer.js';

const runs = path.join(process.env.RUNNER_TEMP || process.env.TMPDIR || '/tmp', 'eval-ci-runs');
const fixtures = new URL('../test-fixtures/eval-ci/', import.meta.url);
const minRootArg = process.argv.indexOf('--min-root');
const minRoot = minRootArg > 0 ? Number(process.argv[minRootArg + 1]) : null;

const family = q => (q == null ? 'N' : (q === 'm' || q === 'm7' || q === 'dim') ? 'min' : (q === '' || q === '7' || q === 'maj7') ? 'maj' : 'other');
const at = (chords, t) => chords.find(c => t >= c.start && t < c.end) || null;

let total = 0; let rootOk = 0; let famOk = 0;
for (const file of fs.readdirSync(fixtures).filter(f => f.endsWith('.ref.json')).sort()) {
  const clip = file.replace('.ref.json', '');
  const ref = JSON.parse(fs.readFileSync(new URL(file, fixtures), 'utf8'));
  const est = JSON.parse(fs.readFileSync(path.join(runs, `${clip}.json`), 'utf8'));
  const beats = est.summary?.tempo?.beatTimes || [];
  const duration = Number(ref.duration);
  const refChords = recognizeChords(framesFromNotes(ref.notes, duration), { durationSeconds: duration, beatTimes: beats }).chords;
  const estChords = est.chords || [];
  let n = 0; let r = 0; let f = 0;
  for (let t = 0; t < duration; t += 0.01) {
    const a = at(refChords, t); const b = at(estChords, t);
    if (!a || a.label === 'N') continue;
    n += 1;
    if (b && b.root === a.root) r += 1;
    if (b && b.root === a.root && family(b.quality) === family(a.quality)) f += 1;
  }
  total += n; rootOk += r; famOk += f;
  console.log(`${clip}: root ${(r / n).toFixed(3)}, root+maj/min ${(f / n).toFixed(3)}`);
  console.log(`  ref: ${refChords.map(c => c.label).join(' ')}`);
  console.log(`  est: ${estChords.map(c => c.label).join(' ')}`);
}
const rootScore = rootOk / total;
console.log(`pooled: root ${rootScore.toFixed(3)}, root+maj/min ${(famOk / total).toFixed(3)}`);
if (minRoot != null && rootScore < minRoot) { console.error(`root agreement ${rootScore.toFixed(3)} < ${minRoot}`); process.exit(1); }
