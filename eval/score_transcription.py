"""eval-v1 transcription scorer (docs/EVALUATION.md sections 3-5 and 8.3).

Self-contained on purpose: depends only on numpy, mir_eval (imported lazily) and the
standard library, because the product repo keeps a byte-identical copy at
eval/score_transcription.py and CI compares its sha256.

Subcommands:
  score    score a full run           (layout: <runs>/<set>/pipeline/<clip>.json + .stages.json,
                                        <runs>/clean/solver/<clip>.json)
  compare  validity checks (8.3) + paired bootstrap (8.4) of two results.json files
  ci       score the 3-clip CI subset (layout: <runs>/<clip>.json + .stages.json,
                                        <runs>/solver/<clip>.json) and gate against a baseline

Matcher: mir_eval.transcription.match_notes (mir_eval==0.8.2). Only when mir_eval is not
installed AND EVAL_ALLOW_FALLBACK_MATCHER=1, a pure-numpy port with the same semantics is
used; results record `provenance.matcher` and such runs are never comparable (8.3).
"""
from __future__ import annotations

import argparse
import datetime as _dt
import hashlib
import json
import math
import os
import platform
import re
import shutil
import subprocess
import sys
import warnings
from pathlib import Path
from typing import Any, Callable

import numpy as np


SCHEMA = 'guitar-ear-eval-results/v1'
SPEC = 'eval-v1'
MIR_EVAL_PIN = '0.8.2'
FALLBACK_ENV = 'EVAL_ALLOW_FALLBACK_MATCHER'
MATCHER_MIR_EVAL = 'mir_eval'
MATCHER_FALLBACK = 'fallback-numpy'

ONSET_TOLERANCE = 0.05
PITCH_TOLERANCE = 50.0
OFFSET_RATIO = 0.2
OFFSET_MIN_TOLERANCE = 0.05
MIN_DURATION = 0.001
GROUP_WINDOW = 0.05
MAX_SPAN = 4
MAX_FRET = 24
BOOT_RESAMPLES = 1000
BOOT_SEED = 20261129
N_DECIMALS = 4  # mir_eval.transcription.N_DECIMALS in 0.8.2 (confirmed in CI); used only by the fallback matcher
GROUP_ROUND_DECIMALS = 7  # rounding for onset-group windows (playable check); independent of mir_eval

CONFIG = {
    'onset_tolerance_s': ONSET_TOLERANCE, 'pitch_tolerance_cents': PITCH_TOLERANCE,
    'offset_ratio_secondary': OFFSET_RATIO, 'offset_min_tolerance_s': OFFSET_MIN_TOLERANCE,
    'playable': {'group_window_s': GROUP_WINDOW, 'max_span_frets': MAX_SPAN, 'max_fret': MAX_FRET},
    'bootstrap': {'resamples': BOOT_RESAMPLES, 'seed': BOOT_SEED, 'ci': 0.95},
}

NOTE_STAGES = ('basic_pitch', 'guitar_ear_gate', 'decoder', 'final')
STAGE_ORDER = NOTE_STAGES + ('solver_only', 'reference')
SET_ORDER = ('clean', 'mix-m06', 'mix-m12', 'ci')
OPEN_BY_STRING = {1: 64, 2: 59, 3: 55, 4: 50, 5: 45, 6: 40}
CLI_BENCHMARK_MODE = 'node-cli-v1'
CLI_BASE = 'node tools/transcribe.mjs --instrument guitar --dump-stages'
NO_GE_SUFFIX = '-no-guitar-ear'
ONNX_NAME = 'guitar-ear-v0.2d-core.onnx'
NPM_PACKAGES = ('@spotify/basic-pitch', '@tensorflow/tfjs', 'onnxruntime-node')
LABEL_RE = re.compile(r'^[a-z0-9-]+$')
DATED_LABEL_RE = re.compile(r'^(\d{4}-\d{2}-\d{2})-([a-z0-9-]+)$')

# CI gate thresholds (EVALUATION.md 6.6)
CI_DROP = {('final', 'f1'): 0.03, ('final', 'tab_accuracy'): 0.05, ('solver_only', 'tab_accuracy'): 0.02}
CI_STALE_RISE = 0.03


class ClipInvalid(Exception):
    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


# ---------------------------------------------------------------------------
# Matching (4.1)
# ---------------------------------------------------------------------------

def _bipartite_match(graph: dict) -> dict:
    """Hopcroft-Karp, ported from mir_eval.util._bipartite_match (same traversal order).

    graph maps left vertices (est) to lists of right vertices (ref); returns {ref: est}.
    """
    matching: dict = {}
    for u in graph:
        for v in graph[u]:
            if v not in matching:
                matching[v] = u
                break
    while True:
        preds: dict = {}
        unmatched: list = []
        pred = dict([(u, unmatched) for u in graph])
        for v in matching:
            del pred[matching[v]]
        layer = list(pred)
        while layer and not unmatched:
            new_layer: dict = {}
            for u in layer:
                for v in graph[u]:
                    if v not in preds:
                        new_layer.setdefault(v, []).append(u)
            layer = []
            for v in new_layer:
                preds[v] = new_layer[v]
                if v in matching:
                    layer.append(matching[v])
                    pred[matching[v]] = v
                else:
                    unmatched.append(v)
        if not unmatched:
            return matching

        def recurse(v):
            if v in preds:
                candidates = preds[v]
                del preds[v]
                for u in candidates:
                    if u in pred:
                        pu = pred[u]
                        del pred[u]
                        if pu is unmatched or recurse(pu):
                            matching[v] = u
                            return True
            return False

        for v in unmatched:
            recurse(v)


def fallback_match_notes(ref_intervals, ref_pitches, est_intervals, est_pitches, onset_tolerance=0.05,
                         pitch_tolerance=50.0, offset_ratio=0.2, offset_min_tolerance=0.05, strict=False):
    """Pure-numpy port of mir_eval.transcription.match_notes (0.8.2 semantics)."""
    ref_intervals = np.asarray(ref_intervals, dtype=float)
    est_intervals = np.asarray(est_intervals, dtype=float)
    ref_pitches = np.asarray(ref_pitches, dtype=float)
    est_pitches = np.asarray(est_pitches, dtype=float)
    cmp_func = np.less if strict else np.less_equal
    onset_distances = np.abs(np.subtract.outer(ref_intervals[:, 0], est_intervals[:, 0]))
    onset_distances = np.around(onset_distances, decimals=N_DECIMALS)
    onset_hit = cmp_func(onset_distances, onset_tolerance)
    pitch_distances = np.abs(1200 * np.subtract.outer(np.log2(ref_pitches), np.log2(est_pitches)))
    pitch_hit = cmp_func(pitch_distances, pitch_tolerance)
    if offset_ratio is not None:
        offset_distances = np.abs(np.subtract.outer(ref_intervals[:, 1], est_intervals[:, 1]))
        offset_distances = np.around(offset_distances, decimals=N_DECIMALS)
        ref_durations = ref_intervals[:, 1] - ref_intervals[:, 0]
        offset_tolerances = np.maximum(offset_ratio * ref_durations, offset_min_tolerance)
        offset_hit = cmp_func(offset_distances, offset_tolerances.reshape(-1, 1))
    else:
        offset_hit = True
    hits = np.where(onset_hit * pitch_hit * offset_hit)
    graph: dict = {}
    for ref_i, est_i in zip(*hits):
        graph.setdefault(est_i, []).append(ref_i)
    return sorted(_bipartite_match(graph).items())


_MATCHER: tuple[str, str | None, Callable] | None = None


def resolve_matcher() -> tuple[str, str | None, Callable]:
    """(name, mir_eval version or None, match function). Imports mir_eval lazily."""
    global _MATCHER
    if _MATCHER is None:
        try:
            import mir_eval  # noqa: F401
            import mir_eval.transcription
            _MATCHER = (MATCHER_MIR_EVAL, str(getattr(mir_eval, '__version__', None)),
                        mir_eval.transcription.match_notes)
        except ImportError:
            if os.environ.get(FALLBACK_ENV) != '1':
                raise RuntimeError(
                    f'mir_eval=={MIR_EVAL_PIN} is required (pip install -r guitar_ear/requirements-eval.txt). '
                    f'Set {FALLBACK_ENV}=1 to use the numpy fallback matcher (results are then non-comparable).'
                )
            _MATCHER = (MATCHER_FALLBACK, None, fallback_match_notes)
    return _MATCHER


def match_notes(ref_iv: np.ndarray, ref_hz: np.ndarray, est_iv: np.ndarray, est_hz: np.ndarray,
                offset_ratio: float | None = None) -> list[tuple[int, int]]:
    """Matched (ref_index, est_index) pairs; empty side -> [] without calling the matcher."""
    if len(ref_iv) == 0 or len(est_iv) == 0:
        return []
    _, _, fn = resolve_matcher()
    kwargs: dict[str, Any] = dict(onset_tolerance=ONSET_TOLERANCE, pitch_tolerance=PITCH_TOLERANCE,
                                  offset_ratio=offset_ratio, strict=False)
    if offset_ratio is not None:
        kwargs['offset_min_tolerance'] = OFFSET_MIN_TOLERANCE
    return [(int(r), int(e)) for r, e in fn(ref_iv, ref_hz, est_iv, est_hz, **kwargs)]


def midi_to_hz(midi) -> np.ndarray:
    return 440.0 * 2.0 ** ((np.asarray(midi, dtype=float) - 69.0) / 12.0)


def to_arrays(notes: list[dict]) -> tuple[np.ndarray, np.ndarray, int]:
    """Intervals (n, 2), Hz (n,), and how many ends were raised to start + 1 ms."""
    if not notes:
        return np.zeros((0, 2)), np.zeros(0), 0
    iv = np.array([[float(n['start']), float(n['end'])] for n in notes], dtype=float)
    fixed = iv[:, 1] < iv[:, 0] + MIN_DURATION
    iv[fixed, 1] = iv[fixed, 0] + MIN_DURATION
    return iv, midi_to_hz([n['midi'] for n in notes]), int(fixed.sum())


# ---------------------------------------------------------------------------
# Per-clip metrics (4.2, 4.3)
# ---------------------------------------------------------------------------

def prf(tp: int, n_est: int, n_ref: int) -> tuple[float, float, float]:
    p = tp / n_est if n_est else 0.0
    r = tp / n_ref if n_ref else 0.0
    f = 2 * p * r / (p + r) if p + r > 0 else 0.0
    return p, r, f


def _int_or_none(value) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, np.integer)):
        return int(value)
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return None


def playable_flags(notes: list[dict]) -> list[bool]:
    """4.3: per-note playability on extension numbering (1 = high e)."""
    n = len(notes)
    strings = [_int_or_none(x.get('string')) for x in notes]
    frets = [_int_or_none(x.get('fret')) for x in notes]
    positioned = [s is not None and 1 <= s <= 6 and f is not None and 0 <= f <= MAX_FRET
                  for s, f in zip(strings, frets)]
    order = sorted(range(n), key=lambda i: (float(notes[i]['start']), i))
    groups: list[list[int]] = []
    first = 0.0
    for i in order:
        start = float(notes[i]['start'])
        if groups and round(start - first, GROUP_ROUND_DECIMALS) <= GROUP_WINDOW:
            groups[-1].append(i)
        else:
            groups.append([i])
            first = start
    flags = [False] * n
    for group in groups:
        pos = [i for i in group if positioned[i]]
        fretted = [frets[i] for i in pos if frets[i] > 0]
        span_ok = (max(fretted) - min(fretted) <= MAX_SPAN) if fretted else True
        for i in pos:
            same_string = sum(1 for j in pos if strings[j] == strings[i]) > 1
            midi = _int_or_none(notes[i].get('midi'))
            pitch_ok = midi is not None and frets[i] == midi - OPEN_BY_STRING[strings[i]]
            flags[i] = bool(pitch_ok and not same_string and span_ok)
    return flags


def score_note_stage(ref: list[dict], est: list[dict], with_tab: bool) -> tuple[dict, list[float]]:
    ref_iv, ref_hz, fix_r = to_arrays(ref)
    est_iv, est_hz, fix_e = to_arrays(est)
    pairs = match_notes(ref_iv, ref_hz, est_iv, est_hz, offset_ratio=None)
    pairs_off = match_notes(ref_iv, ref_hz, est_iv, est_hz, offset_ratio=OFFSET_RATIO)
    n_ref, n_est, tp, tp_off = len(ref), len(est), len(pairs), len(pairs_off)
    out: dict[str, Any] = {'n_ref': n_ref, 'n_est': n_est, 'tp': tp, 'tp_off': tp_off,
                           'n_end_fixed': fix_r + fix_e}
    p, r, f = prf(tp, n_est, n_ref)
    po, ro, fo = prf(tp_off, n_est, n_ref)
    out.update(precision=p, recall=r, f1=f, precision_off=po, recall_off=ro, f1_off=fo)
    deltas = [(float(est[e]['start']) - float(ref[r_]['start'])) * 1000.0 for r_, e in pairs]
    if deltas:
        out['onset_err_ms'] = float(np.median(deltas))
    if with_tab:
        tab_pairs = tab_correct = 0
        for r_, e in pairs:
            rs, rf = ref[r_].get('string'), ref[r_].get('fret')
            if rs is None:
                continue
            tab_pairs += 1
            es, ef = _int_or_none(est[e].get('string')), _int_or_none(est[e].get('fret'))
            tab_correct += es is not None and ef is not None and (es, ef) == (int(rs), int(rf))
        n_playable = sum(playable_flags(est))
        out.update(tab_pairs=tab_pairs, tab_correct=int(tab_correct), n_playable=n_playable)
        if tab_pairs:
            out['tab_accuracy'] = tab_correct / tab_pairs
        out['tab_f1'] = prf(int(tab_correct), n_est, n_ref)[2]
        if n_est:
            out['playable_share'] = n_playable / n_est
    return out, deltas


def score_solver(ref: list[dict], solver_notes: list) -> dict:
    if not isinstance(solver_notes, list) or len(solver_notes) != len(ref):
        raise ClipInvalid('solver_length_mismatch')
    placed_notes = []
    tab_pairs = tab_correct = n_placed = 0
    for r, out in zip(ref, solver_notes):
        if not isinstance(out, dict) or _int_or_none(out.get('midi')) != int(r['midi']):
            raise ClipInvalid('solver_midi_mismatch')
        g = out.get('guitar')
        s = _int_or_none(g.get('string')) if isinstance(g, dict) else None
        f = _int_or_none(g.get('fret')) if isinstance(g, dict) else None
        placed = isinstance(g, dict)
        n_placed += placed
        if r.get('string') is not None:
            tab_pairs += 1
            tab_correct += placed and (s, f) == (int(r['string']), int(r['fret']))
        placed_notes.append({'start': r['start'], 'midi': r['midi'], 'string': s, 'fret': f})
    n_ref = len(ref)
    n_playable = sum(playable_flags(placed_notes))
    out: dict[str, Any] = {'n_ref': n_ref, 'n_est': len(solver_notes), 'tab_pairs': tab_pairs,
                           'tab_correct': int(tab_correct), 'n_placed': int(n_placed), 'n_playable': n_playable}
    if tab_pairs:
        out['tab_accuracy'] = tab_correct / tab_pairs
    if n_ref:
        out['placed_share'] = n_placed / n_ref
        out['playable_share'] = n_playable / n_ref
    return out


def score_reference(ref: list[dict]) -> dict:
    n_playable = sum(playable_flags(ref))
    out: dict[str, Any] = {'n_ref': len(ref), 'n_playable': n_playable}
    if ref:
        out['playable_share'] = n_playable / len(ref)
    return out


# ---------------------------------------------------------------------------
# Loading CLI outputs (3, 4.5)
# ---------------------------------------------------------------------------

def _read_json(path: Path, missing_reason: str) -> Any:
    if not path.is_file():
        raise ClipInvalid(missing_reason)
    try:
        with open(path, 'r', encoding='utf-8-sig') as handle:
            return json.load(handle)
    except (OSError, ValueError):
        raise ClipInvalid(missing_reason.replace('missing', 'unreadable'))


def _result(obj: Any) -> dict:
    if isinstance(obj, dict) and isinstance(obj.get('result'), dict):
        return obj['result']
    if not isinstance(obj, dict):
        raise ClipInvalid('output_unreadable')
    return obj


def guitar_ear_available(result: dict) -> bool:
    summary = result.get('summary') or {}
    ge = summary.get('guitarEar') or {}
    return ge.get('available') is True


def check_est_notes(notes: Any) -> list[dict]:
    if not isinstance(notes, list):
        raise ClipInvalid('stages_malformed')
    for n in notes:
        if not isinstance(n, dict):
            raise ClipInvalid('stages_malformed')
        midi = _int_or_none(n.get('midi'))
        if midi is None or not 0 <= midi <= 127:
            raise ClipInvalid('bad_midi')
        for key in ('start', 'end'):
            v = n.get(key)
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
                raise ClipInvalid('nonfinite_time')
            if v < 0:
                raise ClipInvalid('negative_time')
    return notes


def load_reference(path: Path) -> dict:
    with open(path, 'r', encoding='utf-8') as handle:
        ref = json.load(handle)
    for key in ('clip_id', 'source', 'ratio_db', 'sample_rate', 'duration', 'notes'):
        if key not in ref:
            raise ValueError(f'{path}: reference missing {key!r}')
    return ref


def score_clip(ref: dict, pipeline_path: Path, stages_path: Path, solver_path: Path | None,
               no_guitar_ear: bool) -> tuple[dict, dict[str, list[float]], dict]:
    """Returns (clip stages, onset deltas by stage, info {engine, model})."""
    result = _result(_read_json(pipeline_path, 'output_missing'))
    stages = _read_json(stages_path, 'stages_missing')
    if not isinstance(stages, dict):
        raise ClipInvalid('stages_malformed')
    if not no_guitar_ear and not guitar_ear_available(result):
        raise ClipInvalid('guitar_ear_unavailable')
    ref_notes = ref['notes']
    wanted = ('final',) if no_guitar_ear else NOTE_STAGES
    est_by_stage = {}
    for stage in wanted:
        if stage not in stages:
            raise ClipInvalid('stages_malformed')
        est_by_stage[stage] = check_est_notes(stages[stage])
    out: dict[str, dict] = {}
    deltas: dict[str, list[float]] = {}
    for stage in wanted:
        out[stage], deltas[stage] = score_note_stage(ref_notes, est_by_stage[stage], with_tab=stage == 'final')
    if solver_path is not None:
        solver = _result(_read_json(solver_path, 'solver_output_missing'))
        out['solver_only'] = score_solver(ref_notes, solver.get('notes'))
    out['reference'] = score_reference(ref_notes)
    summary = result.get('summary') or {}
    info = {'engine': result.get('engine'), 'model': (summary.get('guitarEar') or {}).get('model')}
    return out, deltas, info


# ---------------------------------------------------------------------------
# Aggregation (4.4)
# ---------------------------------------------------------------------------

def _div(a, b, zero):
    a = np.asarray(a, dtype=float)
    b = np.asarray(b, dtype=float)
    with np.errstate(divide='ignore', invalid='ignore'):
        return np.where(b > 0, a / np.where(b > 0, b, 1.0), zero)


def _f1(tp, n_est, n_ref):
    p, r = _div(tp, n_est, 0.0), _div(tp, n_ref, 0.0)
    with np.errstate(divide='ignore', invalid='ignore'):
        return np.where(p + r > 0, 2 * p * r / np.where(p + r > 0, p + r, 1.0), 0.0)


NOTE_POOLED: dict[str, Callable[[dict], Any]] = {
    'precision': lambda c: _div(c['tp'], c['n_est'], 0.0),
    'recall': lambda c: _div(c['tp'], c['n_ref'], 0.0),
    'f1': lambda c: _f1(c['tp'], c['n_est'], c['n_ref']),
    'precision_off': lambda c: _div(c['tp_off'], c['n_est'], 0.0),
    'recall_off': lambda c: _div(c['tp_off'], c['n_ref'], 0.0),
    'f1_off': lambda c: _f1(c['tp_off'], c['n_est'], c['n_ref']),
}
FINAL_POOLED = dict(NOTE_POOLED, **{
    'tab_accuracy': lambda c: _div(c['tab_correct'], c['tab_pairs'], np.nan),
    'tab_f1': lambda c: _f1(c['tab_correct'], c['n_est'], c['n_ref']),
    'playable_share': lambda c: _div(c['n_playable'], c['n_est'], np.nan),
})
SOLVER_POOLED = {
    'tab_accuracy': lambda c: _div(c['tab_correct'], c['tab_pairs'], np.nan),
    'placed_share': lambda c: _div(c['n_placed'], c['n_ref'], np.nan),
    'playable_share': lambda c: _div(c['n_playable'], c['n_ref'], np.nan),
}
REFERENCE_POOLED = {'playable_share': lambda c: _div(c['n_playable'], c['n_ref'], np.nan)}
COUNT_KEYS = ('n_ref', 'n_est', 'tp', 'tp_off', 'tab_pairs', 'tab_correct', 'n_playable', 'n_placed')


def pooled_specs(stage: str) -> dict[str, Callable[[dict], Any]]:
    if stage == 'final':
        return FINAL_POOLED
    if stage in NOTE_STAGES:
        return NOTE_POOLED
    if stage == 'solver_only':
        return SOLVER_POOLED
    return REFERENCE_POOLED


def bootstrap_indices(n_clips: int) -> np.ndarray:
    """One index matrix per set, reused for every stage and metric (4.4 step 4)."""
    rng = np.random.default_rng(BOOT_SEED)
    return rng.integers(0, n_clips, size=(BOOT_RESAMPLES, n_clips))


def _num(x) -> float | None:
    x = float(x)
    return x if math.isfinite(x) else None


def _ci(stats: np.ndarray) -> list[float | None]:
    lo, hi = np.percentile(stats, [2.5, 97.5])
    return [_num(lo), _num(hi)]


def _nanmean_rows(m: np.ndarray) -> np.ndarray:
    with warnings.catch_warnings():
        warnings.simplefilter('ignore', category=RuntimeWarning)
        return np.nanmean(m, axis=-1)


def aggregate_stage(stage: str, clip_stages: list[dict], deltas: list[float], idx: np.ndarray) -> dict:
    present = [k for k in COUNT_KEYS if any(k in c for c in clip_stages)]
    counts = {k: np.array([c.get(k, 0) for c in clip_stages], dtype=float) for k in present}
    out: dict[str, Any] = {'n_ref': int(counts['n_ref'].sum())}
    if 'n_est' in counts:
        out['n_est'] = int(counts['n_est'].sum())
    sums = {k: v.sum() for k, v in counts.items()}
    boot_sums = {k: v[idx].sum(axis=1) for k, v in counts.items()}
    for metric, pooled_fn in pooled_specs(stage).items():
        values = np.array([c.get(metric, np.nan) for c in clip_stages], dtype=float)
        defined = ~np.isnan(values)
        pooled = float(pooled_fn(sums))
        if not defined.any() and not math.isfinite(pooled):
            continue  # not defined for this stage/set: omit (5.1)
        out[metric] = {
            'mean': _num(values[defined].mean()) if defined.any() else None,
            'median': _num(np.median(values[defined])) if defined.any() else None,
            'pooled': _num(pooled),
            'ci95_mean': _ci(_nanmean_rows(values[idx])),
            'ci95_pooled': _ci(np.asarray(pooled_fn(boot_sums), dtype=float)),
            'n_clips_defined': int(defined.sum()),
        }
    if stage in NOTE_STAGES and deltas:
        out['onset_err_ms'] = {'median_pooled': float(np.median(deltas))}
    return out


# ---------------------------------------------------------------------------
# Run scoring
# ---------------------------------------------------------------------------

def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b''):
            digest.update(chunk)
    return digest.hexdigest()


def tree_sha256(root: Path, pattern: str = '*.json') -> str | None:
    """sha256 over sorted 'relative/path sha256' lines of files under root."""
    if not root.is_dir():
        return None
    lines = sorted(f'{p.relative_to(root).as_posix()} {sha256_file(p)}'
                   for p in root.rglob(pattern) if p.is_file())
    return hashlib.sha256(('\n'.join(lines) + '\n').encode('utf-8')).hexdigest()


def _pkg_version(name: str) -> str | None:
    try:
        from importlib.metadata import version
        return version(name)
    except Exception:
        return None


def _run(cmd: list[str], cwd: Path | None = None) -> str | None:
    exe = shutil.which(cmd[0])
    if exe is None:
        return None
    try:
        proc = subprocess.run([exe] + cmd[1:], cwd=cwd, check=True, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, text=True, timeout=120)
        return proc.stdout
    except Exception:
        return None


def product_provenance(product_repo: Path | None) -> dict:
    out: dict[str, Any] = {'product_commit': None, 'product_dirty': None, 'guitar_ear_onnx_sha256': None,
                           'node': None, 'npm_packages': None}
    node = _run(['node', '--version'])
    out['node'] = node.strip() if node else None
    if product_repo is None:
        return out
    commit = _run(['git', '-C', str(product_repo), 'rev-parse', 'HEAD'])
    out['product_commit'] = commit.strip() if commit else None
    status = _run(['git', '-C', str(product_repo), 'status', '--porcelain'])
    out['product_dirty'] = None if status is None else bool(status.strip())
    ext = product_repo / 'extension' if (product_repo / 'extension').is_dir() else product_repo
    onnx = ext / 'public' / 'models' / ONNX_NAME
    if onnx.is_file():
        digest = hashlib.sha256()
        for part in (onnx, onnx.with_name(onnx.name + '.data')):
            if part.is_file():
                digest.update(part.read_bytes())
        out['guitar_ear_onnx_sha256'] = digest.hexdigest()
    npm = _run(['npm', 'ls', '--json', '--depth=0'], cwd=ext)
    if npm:
        try:
            deps = json.loads(npm).get('dependencies', {})
            out['npm_packages'] = {name: (deps.get(name) or {}).get('version') for name in NPM_PACKAGES}
        except ValueError:
            pass
    return out


def _unique(values: list) -> Any:
    vals = sorted({v for v in values if v is not None}, key=str)
    if not vals:
        return None
    return vals[0] if len(vals) == 1 else vals


def parse_label(label: str, date: str | None = None) -> tuple[str, str]:
    m = DATED_LABEL_RE.match(label)
    if m:
        return m.group(2), m.group(1)
    if not LABEL_RE.match(label):
        raise ValueError(f'label must match [a-z0-9-]+ (optionally prefixed YYYY-MM-DD-), got {label!r}')
    return label, date or _dt.date.today().isoformat()


def score_sets(set_clips: dict[str, list[dict]], label: str, no_guitar_ear: bool) -> dict:
    """set_clips: {set: [{clip_id, ref, pipeline, stages, solver|None}]} -> partial results."""
    name, version, _ = resolve_matcher()
    sets_out: dict[str, Any] = {}
    clips_out: list[dict] = []
    invalid: list[dict] = []
    infos: list[dict] = []
    for set_id in sorted(set_clips, key=lambda s: (SET_ORDER.index(s) if s in SET_ORDER else 99, s)):
        rows = sorted(set_clips[set_id], key=lambda r: r['clip_id'])
        valid_rows = []
        for row in rows:
            ref = load_reference(Path(row['ref']))
            try:
                stages, deltas, info = score_clip(ref, Path(row['pipeline']), Path(row['stages']),
                                                  Path(row['solver']) if row.get('solver') else None,
                                                  no_guitar_ear)
            except ClipInvalid as exc:
                invalid.append({'set': set_id, 'clip_id': row['clip_id'], 'reason': exc.reason})
                continue
            infos.append(info)
            valid_rows.append((row['clip_id'], ref, stages, deltas))
            clips_out.append({'set': set_id, 'clip_id': row['clip_id'], 'duration': ref['duration'],
                              'stages': stages})
        n = len(valid_rows)
        set_entry: dict[str, Any] = {'n_clips': n, 'stages': {}}
        if n:
            idx = bootstrap_indices(n)
            stage_names = [s for s in STAGE_ORDER if s in valid_rows[0][2]]
            for stage in stage_names:
                deltas = [d for _, _, _, dd in valid_rows for d in dd.get(stage, [])]
                set_entry['stages'][stage] = aggregate_stage(stage, [v[2][stage] for v in valid_rows], deltas, idx)
        sets_out[set_id] = set_entry
    return {
        'sets': sets_out, 'clips': clips_out, 'invalid': invalid,
        'matcher': name, 'mir_eval': version,
        'engine': _unique([i['engine'] for i in infos]), 'model': _unique([i['model'] for i in infos]),
    }


def assemble(partial: dict, label: str, date: str, *, product: dict, set_manifest_sha256: dict,
             run_outputs_sha256: str | None, wall_seconds: int | None, no_guitar_ear: bool) -> dict:
    provenance = {
        'training_commit': (_run(['git', '-C', str(Path(__file__).resolve().parent), 'rev-parse', 'HEAD']) or '').strip() or None,
        'product_commit': product.get('product_commit'), 'product_dirty': product.get('product_dirty'),
        'cli': CLI_BASE + (' --no-guitar-ear' if no_guitar_ear else ''),
        'cli_benchmark_mode': CLI_BENCHMARK_MODE,
        'engine': partial['engine'], 'guitar_ear_model': partial['model'],
        'guitar_ear_onnx_sha256': product.get('guitar_ear_onnx_sha256'),
        'node': product.get('node'), 'npm_packages': product.get('npm_packages'),
        'python': platform.python_version(), 'mir_eval': partial['mir_eval'],
        'numpy': np.__version__, 'scipy': _pkg_version('scipy'),
        'matcher': partial['matcher'],
        'scorer_sha256': sha256_file(Path(__file__).resolve()),
        'set_manifest_sha256': set_manifest_sha256,
        'run_outputs_sha256': run_outputs_sha256,
        'os': platform.platform(), 'wall_seconds': wall_seconds,
    }
    return {
        'schema': SCHEMA, 'spec': SPEC, 'label': label, 'date': date,
        'valid': not partial['invalid'],
        'provenance': provenance,
        'config': json.loads(json.dumps(CONFIG)),
        'sets': partial['sets'], 'clips': partial['clips'], 'invalid': partial['invalid'],
    }


def collect_score_layout(sets_dir: Path, runs_dir: Path) -> tuple[dict[str, list[dict]], dict[str, str]]:
    manifest_path = sets_dir / 'manifest.json'
    with open(manifest_path, 'r', encoding='utf-8') as handle:
        manifest = json.load(handle)
    if manifest.get('spec') != SPEC:
        raise ValueError(f'{manifest_path}: spec {manifest.get("spec")!r} != {SPEC!r}')
    manifest_sha = sha256_file(manifest_path)
    set_clips: dict[str, list[dict]] = {}
    for clip in manifest['clips']:
        set_id, clip_id = clip['set'], clip['clip_id']
        base = runs_dir / set_id / 'pipeline'
        set_clips.setdefault(set_id, []).append({
            'clip_id': clip_id,
            'ref': sets_dir / set_id / 'refs' / f'{clip_id}.json',
            'pipeline': base / f'{clip_id}.json',
            'stages': base / f'{clip_id}.stages.json',
            'solver': runs_dir / 'clean' / 'solver' / f'{clip_id}.json' if set_id == 'clean' else None,
        })
    return set_clips, {s: manifest_sha for s in set_clips}


def read_wall_seconds(runs_dir: Path) -> int | None:
    path = runs_dir / 'wall.txt'
    if not path.is_file():
        return None
    m = re.search(r'wall_seconds=(\d+)', path.read_text(encoding='utf-8-sig', errors='replace'))
    return int(m.group(1)) if m else None


def score_run(sets_dir: Path, runs_dir: Path, label: str, product_repo: Path | None = None,
              date: str | None = None) -> dict:
    short_label, date = parse_label(label, date)
    no_ge = short_label.endswith(NO_GE_SUFFIX)
    set_clips, manifest_shas = collect_score_layout(sets_dir, runs_dir)
    partial = score_sets(set_clips, short_label, no_ge)
    return assemble(partial, short_label, date, product=product_provenance(product_repo),
                    set_manifest_sha256=manifest_shas, run_outputs_sha256=tree_sha256(runs_dir),
                    wall_seconds=read_wall_seconds(runs_dir), no_guitar_ear=no_ge)


# ---------------------------------------------------------------------------
# Schema validation and output (5)
# ---------------------------------------------------------------------------

PROVENANCE_KEYS = ('training_commit', 'product_commit', 'product_dirty', 'cli', 'cli_benchmark_mode', 'engine',
                   'guitar_ear_model', 'guitar_ear_onnx_sha256', 'node', 'npm_packages', 'python', 'mir_eval',
                   'numpy', 'scipy', 'matcher', 'scorer_sha256', 'set_manifest_sha256', 'run_outputs_sha256',
                   'os', 'wall_seconds')
METRIC_KEYS = ('mean', 'median', 'pooled', 'ci95_mean', 'ci95_pooled', 'n_clips_defined')


def validate_results(obj: Any) -> list[str]:
    """Structural check of results.json against EVALUATION.md 5.1. Returns error strings."""
    errs: list[str] = []

    def need(cond: bool, msg: str) -> None:
        if not cond:
            errs.append(msg)

    if not isinstance(obj, dict):
        return ['results is not an object']
    for key in ('schema', 'spec', 'label', 'date', 'valid', 'provenance', 'config', 'sets', 'clips', 'invalid'):
        need(key in obj, f'missing top-level key {key!r}')
    if errs:
        return errs
    need(obj['schema'] == SCHEMA, 'schema mismatch')
    need(obj['spec'] == SPEC, 'spec mismatch')
    need(isinstance(obj['label'], str) and bool(LABEL_RE.match(obj['label'])), 'label must match [a-z0-9-]+')
    need(isinstance(obj['date'], str) and bool(re.match(r'^\d{4}-\d{2}-\d{2}$', obj['date'])), 'date must be YYYY-MM-DD')
    need(isinstance(obj['valid'], bool), 'valid must be bool')
    need(obj['valid'] == (len(obj['invalid']) == 0), 'valid must equal (no invalid clips)')
    prov = obj['provenance']
    need(isinstance(prov, dict), 'provenance must be an object')
    if isinstance(prov, dict):
        for key in PROVENANCE_KEYS:
            need(key in prov, f'provenance missing {key!r}')
        need(prov.get('matcher') in (MATCHER_MIR_EVAL, MATCHER_FALLBACK), 'provenance.matcher invalid')
        need(isinstance(prov.get('set_manifest_sha256'), dict), 'set_manifest_sha256 must be an object')
    need(obj['config'] == CONFIG, 'config differs from eval-v1 constants')
    need(isinstance(obj['sets'], dict), 'sets must be an object')
    for set_id, entry in (obj['sets'] or {}).items():
        need(isinstance(entry.get('n_clips'), int), f'sets.{set_id}.n_clips must be int')
        for stage, agg in (entry.get('stages') or {}).items():
            need(stage in STAGE_ORDER, f'unknown stage {stage!r}')
            need(isinstance(agg.get('n_ref'), int), f'{set_id}.{stage}.n_ref must be int')
            for metric, val in agg.items():
                if metric in ('n_ref', 'n_est'):
                    continue
                if metric == 'onset_err_ms':
                    need(set(val) == {'median_pooled'}, f'{set_id}.{stage}.onset_err_ms shape')
                    continue
                need(metric in pooled_specs(stage), f'{set_id}.{stage}: metric {metric!r} not defined for stage')
                need(isinstance(val, dict) and all(k in val for k in METRIC_KEYS), f'{set_id}.{stage}.{metric} shape')
                if isinstance(val, dict):
                    for ci in ('ci95_mean', 'ci95_pooled'):
                        need(isinstance(val.get(ci), list) and len(val[ci]) == 2, f'{set_id}.{stage}.{metric}.{ci}')
    need(isinstance(obj['clips'], list), 'clips must be a list')
    for clip in obj['clips'] or []:
        for key in ('set', 'clip_id', 'duration', 'stages'):
            need(key in clip, f'clip missing {key!r}')
    for row in obj['invalid'] or []:
        need(set(row) == {'set', 'clip_id', 'reason'}, 'invalid row shape')
    ids = [(c.get('set'), c.get('clip_id')) for c in obj['clips'] or []]
    need(ids == sorted(ids, key=lambda t: (SET_ORDER.index(t[0]) if t[0] in SET_ORDER else 99, t[0], t[1])),
         'clips must be ordered by set then clip_id')
    return errs


def _fmt(x, ci: list | None = None) -> str:
    if x is None or (isinstance(x, float) and not math.isfinite(x)):
        return '—'
    s = f'{x:.3f}'
    if ci is not None:
        lo, hi = ci
        s += ' [' + ('—' if lo is None else f'{lo:.3f}') + '–' + ('—' if hi is None else f'{hi:.3f}') + ']'
    return s


def _m(agg: dict, metric: str, field: str):
    return (agg.get(metric) or {}).get(field)


def render_summary(res: dict) -> str:
    prov = res['provenance']
    commit = (prov.get('product_commit') or 'unknown')[:7]
    mir = prov.get('mir_eval') if prov.get('matcher') == MATCHER_MIR_EVAL else 'n/a (fallback matcher)'
    lines = [f"# {res['label']} — {res['date']} ({res['spec']})", '',
             f"Product {commit} · model {prov.get('guitar_ear_model')} · Node {prov.get('node')} · mir_eval {mir}"
             f" · valid: {'yes' if res['valid'] else 'no'} · invalid clips: {len(res['invalid'])}", '']
    if prov.get('matcher') != MATCHER_MIR_EVAL:
        lines += [f'**Scored with the numpy fallback matcher ({FALLBACK_ENV}=1): not comparable (8.3).**', '']
    lines += ['| Set | Stage | F1 mean [95% CI] | F1 median | F1 pooled | P pooled | R pooled | F1 off0.2 mean '
              '| TAB acc pooled [95% CI] | Playable |',
              '|---|---|---|---|---|---|---|---|---|---|']
    onset = []
    for set_id, entry in res['sets'].items():
        for stage in STAGE_ORDER:
            agg = entry['stages'].get(stage)
            if agg is None:
                continue
            note = stage in NOTE_STAGES
            cells = [set_id, stage,
                     _fmt(_m(agg, 'f1', 'mean'), _m(agg, 'f1', 'ci95_mean')) if note else '—',
                     _fmt(_m(agg, 'f1', 'median')) if note else '—',
                     _fmt(_m(agg, 'f1', 'pooled')) if note else '—',
                     _fmt(_m(agg, 'precision', 'pooled')) if note else '—',
                     _fmt(_m(agg, 'recall', 'pooled')) if note else '—',
                     _fmt(_m(agg, 'f1_off', 'mean')) if note else '—',
                     _fmt(_m(agg, 'tab_accuracy', 'pooled'), _m(agg, 'tab_accuracy', 'ci95_pooled'))
                     if 'tab_accuracy' in agg else '—',
                     _fmt(_m(agg, 'playable_share', 'pooled')) if 'playable_share' in agg else '—']
            lines.append('| ' + ' | '.join(cells) + ' |')
        final = entry['stages'].get('final') or {}
        med = (final.get('onset_err_ms') or {}).get('median_pooled')
        onset.append(f"{set_id} {_fmt(med)} ms")
    lines += ['', 'Median onset error (final, pooled): ' + ' · '.join(onset), '']
    return '\n'.join(lines)


def _clean_nan(obj):
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else None
    if isinstance(obj, dict):
        return {k: _clean_nan(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_clean_nan(v) for v in obj]
    if isinstance(obj, (np.floating,)):
        return _clean_nan(float(obj))
    if isinstance(obj, (np.integer,)):
        return int(obj)
    return obj


def results_text(res: dict) -> str:
    return json.dumps(_clean_nan(res), indent=2, ensure_ascii=False, allow_nan=False) + '\n'


def write_outputs(res: dict, out_dir: Path) -> None:
    errs = validate_results(_clean_nan(res))
    if errs:
        raise RuntimeError('results.json failed schema validation: ' + '; '.join(errs))
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / 'results.json').write_bytes(results_text(res).encode('utf-8'))
    (out_dir / 'SUMMARY.md').write_bytes(render_summary(res).encode('utf-8'))


# ---------------------------------------------------------------------------
# compare (8.3, 8.4)
# ---------------------------------------------------------------------------

def _node_major(v) -> str | None:
    m = re.match(r'^v?(\d+)', str(v or ''))
    return m.group(1) if m else None


def comparability_reasons(a: dict, b: dict, allow_package_change: bool = False) -> list[str]:
    pa, pb = a.get('provenance', {}), b.get('provenance', {})
    reasons = []
    if a.get('spec') != b.get('spec'):
        reasons.append('different spec')
    if pa.get('set_manifest_sha256') != pb.get('set_manifest_sha256'):
        reasons.append('different set_manifest_sha256')
    ids_a = sorted((c['set'], c['clip_id']) for c in a.get('clips', []))
    ids_b = sorted((c['set'], c['clip_id']) for c in b.get('clips', []))
    if ids_a != ids_b:
        reasons.append('different clip list')
    for key in ('scorer_sha256', 'mir_eval'):
        if pa.get(key) != pb.get(key):
            reasons.append(f'different {key}')
    if a.get('config') != b.get('config'):
        reasons.append('different config')
    for side, p in (('A', pa), ('B', pb)):
        if p.get('matcher') != MATCHER_MIR_EVAL:
            reasons.append(f'{side} scored with the fallback matcher (mir_eval required)')
    for side, r in (('A', a), ('B', b)):
        if r.get('valid') is not True:
            reasons.append(f'{side} is not valid (invalid clips)')
    if pa.get('cli_benchmark_mode') != pb.get('cli_benchmark_mode'):
        reasons.append('different cli_benchmark_mode')
    if _node_major(pa.get('node')) != _node_major(pb.get('node')):
        reasons.append('different Node major')
    if pa.get('npm_packages') != pb.get('npm_packages') and not allow_package_change:
        reasons.append('different npm_packages (pass --package-change-tested if that is the tested change)')
    if a.get('label') == b.get('label'):
        reasons.append('same label (the intended difference must be named in both labels)')
    return reasons


def _clip_f1(res: dict, set_id: str) -> dict[str, float]:
    out = {}
    for c in res['clips']:
        if c['set'] == set_id and 'final' in c['stages']:
            out[c['clip_id']] = float(c['stages']['final'].get('f1', np.nan))
    return out


def paired_delta(a: dict, b: dict, set_id: str) -> dict:
    fa, fb = _clip_f1(a, set_id), _clip_f1(b, set_id)
    ids = sorted(fa)
    va = np.array([fa[i] for i in ids], dtype=float)
    vb = np.array([fb[i] for i in ids], dtype=float)
    d = vb - va
    idx = bootstrap_indices(len(ids))
    stats = _nanmean_rows(d[idx])
    lo, hi = _ci(stats)
    delta = float(np.nanmean(vb) - np.nanmean(va))
    if lo is not None and lo > 0:
        verdict = 'better'
    elif hi is not None and hi < 0:
        verdict = 'worse'
    else:
        verdict = 'no detectable difference'
    tab_a = _m(a['sets'][set_id]['stages'].get('final', {}), 'tab_accuracy', 'pooled')
    tab_b = _m(b['sets'][set_id]['stages'].get('final', {}), 'tab_accuracy', 'pooled')
    tab_delta = None if tab_a is None or tab_b is None else tab_b - tab_a
    return {'set': set_id, 'n_clips': len(ids), 'delta_f1_mean': delta, 'ci95': [lo, hi],
            'verdict': verdict, 'delta_tab_accuracy_pooled': tab_delta}


def compare_results(a: dict, b: dict, allow_package_change: bool = False) -> tuple[int, list[str], list[dict]]:
    reasons = comparability_reasons(a, b, allow_package_change)
    if reasons:
        return 1, ['NOT COMPARABLE: ' + '; '.join(reasons)], []
    rows = [paired_delta(a, b, s) for s in a['sets'] if a['sets'][s]['n_clips']]
    lines = [f"A = {a['date']}-{a['label']}   B = {b['date']}-{b['label']}",
             'Check by hand (8.3.6): exactly one intended difference, named in both labels.',
             '| Set | n | dF1 mean (B-A) [95% CI] | Verdict | dTAB acc pooled |', '|---|---|---|---|---|']
    for r in rows:
        lines.append(f"| {r['set']} | {r['n_clips']} | {r['delta_f1_mean']:+.3f} [{_fmt(r['ci95'][0])}–"
                     f"{_fmt(r['ci95'][1])}] | {r['verdict']} | "
                     f"{'—' if r['delta_tab_accuracy_pooled'] is None else format(r['delta_tab_accuracy_pooled'], '+.3f')} |")
    better_mix = any(r['verdict'] == 'better' for r in rows if r['set'] in ('mix-m06', 'mix-m12'))
    not_worse = all(r['verdict'] != 'worse' for r in rows)
    tab_ok = all(r['delta_tab_accuracy_pooled'] is None or r['delta_tab_accuracy_pooled'] >= -0.01 for r in rows)
    adopt = better_mix and not_worse and tab_ok
    lines.append(f"DECISION (8.4.2): {'adopt B' if adopt else 'keep A'} "
                 f"(better on a mix: {better_mix}; not worse anywhere: {not_worse}; TAB drop <= 0.01: {tab_ok})")
    return 0, lines, rows


# ---------------------------------------------------------------------------
# ci (6)
# ---------------------------------------------------------------------------

def collect_ci_layout(fixtures: Path, runs: Path) -> tuple[dict[str, list[dict]], dict[str, str]]:
    refs = sorted(fixtures.glob('*.ref.json'))
    if not refs:
        raise ValueError(f'no *.ref.json under {fixtures}')
    rows = []
    for ref in refs:
        clip_id = ref.name[:-len('.ref.json')]
        rows.append({'clip_id': clip_id, 'ref': ref, 'pipeline': runs / f'{clip_id}.json',
                     'stages': runs / f'{clip_id}.stages.json', 'solver': runs / 'solver' / f'{clip_id}.json'})
    lines = sorted(f'{p.name} {sha256_file(p)}' for p in fixtures.iterdir()
                   if p.is_file() and (p.suffix == '.wav' or p.name.endswith(('.ref.json', '.notes_in.json'))))
    return {'ci': rows}, {'ci': hashlib.sha256(('\n'.join(lines) + '\n').encode('utf-8')).hexdigest()}


def ci_gate(res: dict, baseline: dict) -> tuple[bool, list[str]]:
    msgs, ok = [], True
    if not res['valid']:
        ok = False
        msgs.append('FAIL: invalid clips: ' + json.dumps(res['invalid']))
    for key in ('scorer_sha256', 'mir_eval'):
        if res['provenance'].get(key) != baseline.get('provenance', {}).get(key):
            ok = False
            msgs.append(f'FAIL: {key} differs from baseline (re-baseline needed)')
    for (stage, metric), max_drop in CI_DROP.items():
        cur = _m(res['sets'].get('ci', {}).get('stages', {}).get(stage, {}), metric, 'pooled')
        base = _m(baseline.get('sets', {}).get('ci', {}).get('stages', {}).get(stage, {}), metric, 'pooled')
        if cur is None or base is None:
            ok = False
            msgs.append(f'FAIL: {stage} {metric} pooled missing (current={cur}, baseline={base})')
            continue
        if base - cur > max_drop:
            ok = False
            msgs.append(f'FAIL: {stage} {metric} pooled {cur:.3f} < baseline {base:.3f} - {max_drop}')
        elif cur - base > CI_STALE_RISE:
            msgs.append(f'::warning::baseline stale: {stage} {metric} pooled {cur:.3f} > baseline {base:.3f} + {CI_STALE_RISE}')
        else:
            msgs.append(f'ok: {stage} {metric} pooled {cur:.3f} (baseline {base:.3f})')
    return ok, msgs


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description='eval-v1 transcription scorer (docs/EVALUATION.md).')
    sub = parser.add_subparsers(dest='command', required=True)
    p = sub.add_parser('score', help='score a run (sections 3-5)')
    p.add_argument('--sets', required=True, help='set folder from build_eval_sets.py (has manifest.json)')
    p.add_argument('--runs', required=True, help='raw CLI outputs: <runs>/<set>/pipeline, <runs>/clean/solver')
    p.add_argument('--label', required=True, help='[YYYY-MM-DD-]label, label matches [a-z0-9-]+')
    p.add_argument('--product-repo', help='product repo checkout (for provenance)')
    p.add_argument('--out', required=True, help='output folder for results.json and SUMMARY.md')
    p.add_argument('--date', help='YYYY-MM-DD when the label has no date prefix (default: today)')
    c = sub.add_parser('compare', help='validity checks (8.3) + paired bootstrap (8.4)')
    c.add_argument('a', help='results.json of A (current)')
    c.add_argument('b', help='results.json of B (candidate)')
    c.add_argument('--package-change-tested', action='store_true',
                   help='allow different npm_packages when that change is the thing being tested (8.3.5)')
    q = sub.add_parser('ci', help='score the CI subset and gate against a baseline (section 6)')
    q.add_argument('--fixtures', required=True)
    q.add_argument('--runs', required=True)
    q.add_argument('--baseline', help='baseline.json; omit to only print results (bootstrapping a baseline)')
    q.add_argument('--product-repo', help='product repo checkout (default: none)')
    q.add_argument('--out', help='optional path to write the results.json')
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.command == 'score':
        res = score_run(Path(args.sets), Path(args.runs), args.label,
                        Path(args.product_repo) if args.product_repo else None, args.date)
        write_outputs(res, Path(args.out))
        print(render_summary(res))
        print(f"wrote {Path(args.out) / 'results.json'} (valid={res['valid']}, matcher={res['provenance']['matcher']})")
        return 0
    if args.command == 'compare':
        with open(args.a, 'r', encoding='utf-8') as fa, open(args.b, 'r', encoding='utf-8') as fb:
            a, b = json.load(fa), json.load(fb)
        code, lines, _ = compare_results(a, b, args.package_change_tested)
        print('\n'.join(lines))
        return code
    if args.command == 'ci':
        set_clips, shas = collect_ci_layout(Path(args.fixtures), Path(args.runs))
        partial = score_sets(set_clips, 'ci', no_guitar_ear=False)
        res = assemble(partial, 'ci', _dt.date.today().isoformat(),
                       product=product_provenance(Path(args.product_repo) if args.product_repo else None),
                       set_manifest_sha256=shas, run_outputs_sha256=tree_sha256(Path(args.runs)),
                       wall_seconds=None, no_guitar_ear=False)
        errs = validate_results(_clean_nan(res))
        if errs:
            raise RuntimeError('results failed schema validation: ' + '; '.join(errs))
        text = results_text(res)
        print(text)
        if args.out:
            Path(args.out).parent.mkdir(parents=True, exist_ok=True)
            Path(args.out).write_bytes(text.encode('utf-8'))
        if not args.baseline:
            return 0 if res['valid'] else 1
        with open(args.baseline, 'r', encoding='utf-8') as handle:
            baseline = json.load(handle)
        ok, msgs = ci_gate(res, baseline)
        print('\n'.join(msgs))
        return 0 if ok else 1
    return 2


if __name__ == '__main__':
    sys.exit(main())
