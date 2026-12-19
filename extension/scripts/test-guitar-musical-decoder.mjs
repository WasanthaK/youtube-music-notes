import assert from 'node:assert/strict';
import { decodeGuitarPerformance, DECODER_PRESERVE_ONSETS } from '../src/guitarMusicalDecoder.js';

const note = (midi, confidence, extras = {}) => ({
  midi,
  start: extras.start ?? 0,
  end: extras.end ?? 0.45,
  duration: (extras.end ?? 0.45) - (extras.start ?? 0),
  confidence,
  consensus: extras.consensus ?? 0.67,
  amplitude: extras.amplitude ?? confidence,
  detectionSources: ['strict', 'balanced'],
  guitarEarSupport: extras.support ?? 'presence',
});

const tempo = { pulseBpm: 150 };

// A single played note often produces octave/fifth partial candidates. This
// should become one lead voice rather than a three-note organ-like stack.
{
  const input = [{
    anchor: 0.20,
    guitarEarSupport: 'presence',
    notes: [
      note(52, 0.86),
      note(64, 0.67),
      note(71, 0.60),
    ],
  }];
  const result = decodeGuitarPerformance(input, tempo);
  assert.equal(result.clusters.length, 1);
  assert.equal(result.clusters[0].musicalRole, 'lead');
  assert.equal(result.clusters[0].notes.length, 1);
  assert.equal(result.clusters[0].notes[0].midi, 52);
}

// A chord candidate should preserve harmony but suppress excessive repeated
// pitch classes/octave partials.
{
  const input = [{
    anchor: 0.40,
    guitarEarSupport: 'attack',
    notes: [
      note(48, 0.78, { support: 'attack' }), // C3 bass
      note(60, 0.73, { support: 'attack' }), // C4 duplicate root
      note(64, 0.83, { support: 'attack' }), // E4
      note(67, 0.81, { support: 'attack' }), // G4
      note(72, 0.69, { support: 'attack' }), // C5 duplicate root
    ],
  }];
  const result = decodeGuitarPerformance(input, tempo);
  assert.equal(result.clusters[0].musicalRole, 'chord');
  assert.ok(result.clusters[0].notes.length <= 4, 'decoded voicing should not preserve every octave partial');
  assert.ok(result.clusters[0].notes.some(n => n.midi === 48), 'bass note should anchor the chord');
  assert.ok(result.stats.duplicatePitchClassRemoved >= 1);
}

// Repeated same note without a new guitar attack is sustain, not another pluck.
{
  const input = [
    { anchor: 0.20, guitarEarSupport: 'presence', notes: [note(64, 0.80, { start: 0.20, end: 0.45 })] },
    { anchor: 0.34, guitarEarSupport: 'presence', notes: [note(64, 0.76, { start: 0.34, end: 0.62 })] },
  ];
  const result = decodeGuitarPerformance(input, tempo);
  assert.equal(result.clusters.length, 1);
  assert.equal(result.stats.sameNoteRetriggersMerged, 1);
}

// A genuine new Guitar Ear attack, found by all three Basic Pitch passes, is allowed to
// re-articulate the same pitch.
{
  const input = [
    { anchor: 0.20, guitarEarSupport: 'presence', notes: [note(64, 0.80, { start: 0.20, end: 0.45 })] },
    { anchor: 0.34, guitarEarSupport: 'attack', notes: [note(64, 0.78, { start: 0.34, end: 0.56, support: 'attack', consensus: 1 })] },
  ];
  const result = decodeGuitarPerformance(input, tempo);
  assert.equal(result.clusters.length, 2);
  assert.equal(result.stats.sustainedRetriggersMerged, 0);
}

// ACC-01: an attack that only some passes found, while the same pitch is still sounding, is the
// sounding note, not a new pluck (the largest group of extra notes on the CI clips).
{
  const input = [
    { anchor: 0.20, guitarEarSupport: 'presence', notes: [note(64, 0.80, { start: 0.20, end: 0.45 })] },
    { anchor: 0.34, guitarEarSupport: 'attack', notes: [note(64, 0.78, { start: 0.34, end: 0.56, support: 'attack', consensus: 0.67 })] },
  ];
  const result = decodeGuitarPerformance(input, tempo);
  assert.equal(result.clusters.length, 1);
  assert.equal(result.stats.sustainedRetriggersMerged, 1);
  assert.ok(result.clusters[0].notes[0].end >= 0.56, 'the sounding note takes the later end');
  const off = decodeGuitarPerformance(input, tempo, { mergeSustainedRetriggers: false });
  assert.equal(off.clusters.length, 2, 'the merge can be switched off');
}

// ACC-01: it also covers repeats later than the old 0.22 s same-note window, as long as the
// first note is still sounding.
{
  const input = [
    { anchor: 0.20, guitarEarSupport: 'attack', notes: [note(64, 0.80, { start: 0.20, end: 1.20, support: 'attack', consensus: 1 })] },
    { anchor: 0.45, guitarEarSupport: 'presence', notes: [note(64, 0.70, { start: 0.45, end: 1.40 })] },
  ];
  const result = decodeGuitarPerformance(input, tempo);
  assert.equal(result.clusters.length, 1);
  assert.equal(result.stats.sameNoteRetriggersMerged, 0);
  assert.equal(result.stats.sustainedRetriggersMerged, 1);
  assert.equal(decodeGuitarPerformance(input, tempo, { mergeSustainedRetriggers: false }).clusters.length, 2);
}

// Rapid octave switching of the same pitch class without an attack should be
// suppressed rather than sounding like alternate-string partial tracking.
{
  const input = [
    { anchor: 0.20, guitarEarSupport: 'presence', notes: [note(52, 0.82, { start: 0.20 })] },
    { anchor: 0.35, guitarEarSupport: 'presence', notes: [note(64, 0.85, { start: 0.35 })] },
  ];
  const result = decodeGuitarPerformance(input, tempo);
  assert.equal(result.clusters.length, 1);
  assert.equal(result.stats.octaveSwitchesSuppressed, 1);
}

// EXP-01: onsets/pitches are preserved by default; grouping is unchanged.
{
  assert.equal(DECODER_PRESERVE_ONSETS, true, 'experiment default must preserve onsets');
  // A strummed chord the tempo grid snapped to 0.50 s (start = grid time,
  // originalStart = detected onset), followed by a lead note with no grid info.
  const strum = [
    { ...note(45, 0.80, { start: 0.50, end: 0.90, support: 'attack' }), originalStart: 0.462 },
    { ...note(52, 0.78, { start: 0.50, end: 0.90, support: 'attack' }), originalStart: 0.478 },
    { ...note(57, 0.82, { start: 0.50, end: 0.90, support: 'attack' }), originalStart: 0.495 },
    { ...note(61, 0.79, { start: 0.50, end: 0.90, support: 'attack' }), originalStart: 0.531 },
  ];
  const input = () => [
    { anchor: 0.50, guitarEarSupport: 'attack', rhythmSlotTime: 0.50, notes: strum.map(n => ({ ...n })) },
    { anchor: 1.10, guitarEarSupport: 'attack', notes: [note(64, 0.85, { start: 1.137, end: 1.50, support: 'attack' })] },
  ];
  const expected = new Map([[45, 0.462], [52, 0.478], [57, 0.495], [61, 0.531]]);

  const kept = decodeGuitarPerformance(input(), tempo);
  const old = decodeGuitarPerformance(input(), tempo, { preserveOnsets: false });
  assert.equal(kept.stats.preserveOnsets, true);
  assert.equal(old.stats.preserveOnsets, false);

  // Same clusters (=> same chordId in guitarEnginePhase2d), same roles, same pitches.
  assert.equal(kept.clusters.length, old.clusters.length);
  assert.equal(kept.clusters.length, 2);
  kept.clusters.forEach((cluster, i) => {
    assert.equal(cluster.musicalRole, old.clusters[i].musicalRole);
    assert.equal(cluster.anchor, old.clusters[i].anchor);
    assert.deepEqual(cluster.notes.map(n => n.midi), old.clusters[i].notes.map(n => n.midi));
  });
  assert.equal(kept.clusters[0].musicalRole, 'chord');
  assert.deepEqual(kept.clusters[0].notes.map(n => n.midi), [45, 52, 57, 61]);

  // New: detected onsets kept, grid time in gridStart, durations measured from own onset.
  for (const n of kept.clusters[0].notes) {
    assert.ok(Math.abs(n.start - expected.get(n.midi)) < 1e-9, `midi ${n.midi} onset ${n.start}`);
    assert.equal(n.gridStart, 0.50);
    assert.ok(Math.abs(n.end - n.start - n.duration) < 1e-9);
  }
  const lead = kept.clusters[1].notes[0];
  assert.ok(Math.abs(lead.start - 1.137) < 1e-9, 'note without originalStart keeps its own start');
  assert.equal(lead.gridStart, 1.10);

  // Old behaviour (flag false): every note starts at the cluster anchor, no gridStart.
  for (const n of old.clusters[0].notes) {
    assert.equal(n.start, 0.50);
    assert.equal(n.gridStart, undefined);
  }
  assert.equal(old.clusters[1].notes[0].start, 1.10);
}

console.log('GUITAR_MUSICAL_DECODER_OK');
