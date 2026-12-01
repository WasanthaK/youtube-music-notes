// Onset clustering shared by the Phase 2d guitar engine (guitarEnginePhase2d.js) and the
// whole-phrase fretboard solver (phraseSolver.js). Pure: no browser or Node globals.

export const ONSET_CLUSTER_SECONDS = 0.065;

// Groups notes (sorted by start) into onset clusters: a note joins the current cluster when it
// starts within ONSET_CLUSTER_SECONDS of the cluster's anchor (the mean start of its notes).
export function groupIntoOnsets(notes) {
  const clusters = [];
  for (const note of notes) {
    const last = clusters[clusters.length - 1];
    if (!last || note.start - last.anchor > ONSET_CLUSTER_SECONDS) {
      clusters.push({ anchor: note.start, notes: [note] });
    } else {
      last.notes.push(note);
      last.anchor = last.notes.reduce((sum, item) => sum + item.start, 0) / last.notes.length;
    }
  }
  return clusters;
}
