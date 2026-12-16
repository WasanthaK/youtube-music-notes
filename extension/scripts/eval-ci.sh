#!/usr/bin/env bash
# S3-05 accuracy check on the three CI clips (guitar-ear-training docs/EVALUATION.md section 6).
#
# Usage (from the repo root, after `npm install` and `npm run build` in extension/):
#   bash extension/scripts/eval-ci.sh                   gate against extension/test-fixtures/eval-ci/baseline.json
#   bash extension/scripts/eval-ci.sh --write-baseline  score only and write that baseline.json
#
# Needs python with numpy and mir_eval==0.8.2 on PATH. Runs the CLI with --dump-stages on each
# <clip>.wav and with --notes-in on each <clip>.notes_in.json, then eval/score_transcription.py ci.
# The gate fails when final note F1 drops > 0.03, final TAB accuracy > 0.05 or solver-only TAB
# accuracy > 0.02 against the baseline, when a clip is invalid, or when the scorer or mir_eval changed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
FIXTURES="$ROOT/extension/test-fixtures/eval-ci"
RUNS="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/eval-ci-runs"
MODE="gate"
case "${1:-}" in
  "") ;;
  --write-baseline) MODE="baseline" ;;
  *) echo "usage: $0 [--write-baseline]" >&2; exit 2 ;;
esac

shopt -s nullglob
wavs=("$FIXTURES"/*.wav)
if [ "${#wavs[@]}" -ne 3 ]; then
  echo "expected 3 CI clips in $FIXTURES, found ${#wavs[@]}" >&2
  exit 1
fi

rm -rf "$RUNS"
mkdir -p "$RUNS/solver"
cd "$ROOT/extension"
for wav in "${wavs[@]}"; do
  clip="$(basename "$wav" .wav)"
  notes_in="$FIXTURES/$clip.notes_in.json"
  [ -f "$notes_in" ] || { echo "missing $notes_in" >&2; exit 1; }
  echo "::group::$clip pipeline (--dump-stages)"
  node tools/transcribe.mjs "$wav" "$RUNS/$clip.json" --instrument guitar --dump-stages
  echo "::endgroup::"
  echo "::group::$clip solver only (--notes-in)"
  node tools/transcribe.mjs --notes-in "$notes_in" "$RUNS/solver/$clip.json"
  echo "::endgroup::"
done

cd "$ROOT"
if [ "$MODE" = "baseline" ]; then
  python eval/score_transcription.py ci --fixtures "$FIXTURES" --runs "$RUNS" --product-repo "$ROOT" \
    --out "$FIXTURES/baseline.json"
  echo "wrote $FIXTURES/baseline.json"
else
  [ -f "$FIXTURES/baseline.json" ] || { echo "missing $FIXTURES/baseline.json (run the fixtures workflow)" >&2; exit 1; }
  python eval/score_transcription.py ci --fixtures "$FIXTURES" --runs "$RUNS" --product-repo "$ROOT" \
    --baseline "$FIXTURES/baseline.json"
fi
