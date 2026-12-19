// Tests CHORD-01 (src/chordRecognizer.js) on made-up pitch activations with known chords.
// Run from extension/: node scripts/test-chord-recognizer.mjs
import assert from 'node:assert/strict';
import { recognizeChords, framesFromNotes, chordLabel, BASIC_PITCH_FPS } from '../src/chordRecognizer.js';

const strum = (t0, t1, midis) => midis.map(midi => ({ start: t0, end: t1, midi }));
const beats = Array.from({ length: 17 }, (_, i) => i * 0.5); // 120 bpm, 8 s
const notes = [
  ...strum(0, 2, [48, 52, 55, 60, 64]),     // C   (C E G C E)
  ...strum(2, 4, [45, 52, 57, 60, 64]),     // Am  (A E A C E)
  ...strum(4, 6, [43, 47, 50, 55, 59, 67]), // G   (G B D G B G)
  { start: 4.5, end: 4.7, midi: 69 },       // a passing A over the G
  ...strum(6, 7, [40, 47, 52, 55, 59, 64]), // Em
];
const frames = framesFromNotes(notes, 8);
assert.equal(frames.length, Math.ceil(8 * BASIC_PITCH_FPS));
const { chords, beats: perBeat, version } = recognizeChords(frames, { durationSeconds: 8, beatTimes: beats });
console.log(chords.map(c => `${c.label}@${c.start}`).join(' '));
assert.ok(version);
assert.deepEqual(chords.map(c => c.label), ['C', 'Am', 'G', 'Em', 'N']);
assert.equal(chords[1].start, 2);
assert.equal(chords[2].end, 6);
assert.equal(chords[4].start, 7, 'the last second is silent');
assert.equal(perBeat.length, 16);

// Sevenths are named when the seventh is clearly there.
{
  const f = framesFromNotes([...strum(0, 2, [43, 47, 50, 53, 59, 67]), ...strum(2, 4, [45, 52, 55, 60, 64])], 4);
  const r = recognizeChords(f, { durationSeconds: 4, beatTimes: beats.filter(t => t <= 4) });
  assert.deepEqual(r.chords.map(c => c.label), ['G7', 'Am7']);
}

// Without a beat grid it falls back to half-second steps.
{
  const r = recognizeChords(framesFromNotes(strum(0, 3, [50, 57, 62, 66]), 3), { durationSeconds: 3 });
  assert.deepEqual(r.chords.map(c => c.label), ['D']);
}

// No frames: no chords, no crash.
assert.deepEqual(recognizeChords([], { durationSeconds: 0 }).chords, []);
assert.equal(chordLabel(null, null), 'N');
assert.equal(chordLabel(10, 'm7'), 'Bbm7');
console.log('CHORD_RECOGNIZER_TEST_OK');
