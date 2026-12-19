// Tests the Supabase audio check (supabase/functions/diagnostic-audio-check/check.js) on a made-up
// plucked-string WAV whose true notes are known. Run from extension/: node scripts/test-diagnostic-audio-check.mjs
import assert from 'node:assert/strict';
import { parseWav, checkRun, audioOnsets } from '../../supabase/functions/diagnostic-audio-check/check.js';

const SR = 22050;
const midiHz = (m) => 440 * Math.pow(2, (m - 69) / 12);
const seconds = 8;
const samples = new Float32Array(SR * seconds);
function pluck(t, midi, dur = 0.6, amp = 0.3) {
  const f = midiHz(midi);
  const i0 = Math.round(t * SR);
  for (let i = 0; i < Math.round(dur * SR) && i0 + i < samples.length; i += 1) {
    const x = i / SR;
    const env = Math.exp(-x * 4);
    let v = 0;
    [1, 0.6, 0.4, 0.25, 0.15].forEach((a, h) => { v += a * Math.sin(2 * Math.PI * f * (h + 1) * x); });
    samples[i0 + i] += amp * env * v;
  }
}
// Real notes: 0.5 E3(52), 1.2 A3(57), 2.0 E4(64), 3.0 G3(55), 4.0 C4(60) [not in TAB], 5.0 D4(62)
pluck(0.5, 52); pluck(1.2, 57); pluck(2.0, 64); pluck(3.0, 55); pluck(4.0, 60); pluck(5.0, 62);
// 6.0-8.0 is silence.

function wav16(data, sr) {
  const view = new DataView(new ArrayBuffer(44 + data.length * 2));
  const ascii = (o, s) => [...s].forEach((c, i) => view.setUint8(o + i, c.charCodeAt(0)));
  ascii(0, 'RIFF'); view.setUint32(4, 36 + data.length * 2, true); ascii(8, 'WAVE'); ascii(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sr, true); view.setUint32(28, sr * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  ascii(36, 'data'); view.setUint32(40, data.length * 2, true);
  data.forEach((v, i) => view.setInt16(44 + 2 * i, Math.round(Math.max(-1, Math.min(1, v)) * 32767), true));
  return new Uint8Array(view.buffer);
}

const audio = parseWav(wav16(samples, SR));
assert.equal(audio.sampleRate, SR);
assert.equal(audio.samples.length, samples.length);

const trace = [
  { start: 0.5, end: 1.0, midi: 52, string: 4, fret: 2 },   // right
  { start: 1.2, end: 1.7, midi: 57, string: 3, fret: 2 },   // right
  { start: 2.0, end: 2.5, midi: 52, string: 4, fret: 2 },   // played E4 (64): written an octave too low
  { start: 3.0, end: 3.5, midi: 61, string: 2, fret: 2 },   // played G3 (55): wrong pitch
  { start: 5.0, end: 5.5, midi: 62, string: 2, fret: 3 },   // right
  { start: 6.5, end: 7.0, midi: 59, string: 2, fret: 0 },   // nothing played
];
const r = checkRun(audio, trace);
const byStart = Object.fromEntries(r.worst_notes.map((n) => [n.start, n.verdict]));
console.log(JSON.stringify(r.notes), JSON.stringify(r.audio_onsets), JSON.stringify(byStart));

assert.equal(r.notes.total, 6);
assert.equal(r.notes.counts.supported, 3, 'the three right notes are supported');
assert.equal(byStart[2.0], 'maybe_octave_too_low');
assert.equal(byStart[3.0], 'no_pitch_evidence');
assert.equal(byStart[6.5], 'in_silence');
assert.ok(r.audio_onsets.without_a_note_times.some((t) => Math.abs(t - 4.0) < 0.07), 'the C4 at 4.0 s has no note in the TAB');
assert.equal(r.audio_onsets.without_a_note, 1, 'only the C4 start is unexplained');
assert.equal(r.audio.seconds, seconds);
assert.ok(audioOnsets(audio.samples, SR).onsets.length === 6);

assert.throws(() => parseWav(new Uint8Array(10)), /not a WAV/);
console.log('diagnostic audio check: all checks passed');
