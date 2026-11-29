/*
 * transport-core.js: pure timing / loop / sync maths for the result-page transport (UX-04).
 *
 * Source of truth: docs/UX_SPEC.md §3 (transport), §2.8 (click-to-seek, drag-to-loop),
 * §3.5 / §7 (keyboard). Rule numbers are quoted in comments as "§3.x".
 *
 * No DOM, no Web Audio, no chrome.*. Loads as a classic browser script (exposes
 * `self.TransportCore`) and as a CommonJS module in Node. Same UMD shape as tab-layout.js;
 * scripts/test-transport-core.mjs evaluates it in a CommonJS-shaped vm context.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TransportCore = factory();
})(typeof self !== 'undefined' ? self : typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const C = Object.freeze({
    // §3.1 speed slider
    SPEED_MIN: 0.50,
    SPEED_MAX: 1.00,
    SPEED_STEP: 0.05,
    SPEED_DEFAULT: 1.00,
    // §3.5 seeking
    SEEK_STEP_SECONDS: 2,
    SEEK_NO_TEMPO_BAR_SECONDS: 8,
    BEATS_PER_BAR: 4, // 4/4 assumed (F4, Q1), same as tab-layout.js
    // §3.4 loop
    LOOP_MIN_SECONDS: 0.5,
    NO_TEMPO_SNAP_SECONDS: 0.25,
    DRAG_THRESHOLD_PX: 6, // §2.8 click < 6 px, drag >= 6 px
    // §3.6 sync
    DRIFT_LIMIT_SECONDS: 0.030,
    DRIFT_CHECK_MS: 250,
    SETTLE_DRIFT_SECONDS: 0.005, // first check after an anchor: audio.currentTime read right after play() can be stale
    LATE_NOTE_SKIP_SECONDS: 0.030, // a note whose `when` is this far in the past is dropped, not played late
    // §3.3 follow
    FOLLOW_TOP_PX: 96,
    FOLLOW_PAUSE_MS: 5000,
  });

  const SOURCES = Object.freeze(['original', 'transcription', 'both']);
  const SOURCE_LABELS = Object.freeze({ original: 'Original', transcription: 'Transcription', both: 'Both' });
  const NO_AUDIO_TITLE = 'No captured audio saved for this result.';

  const num = v => (typeof v === 'number' ? v : Number(v));
  const isNum = v => v !== null && v !== undefined && v !== '' && Number.isFinite(num(v));
  const EPS = 1e-9;

  // ---------------------------------------------------------------- formatting

  /** §3.1 time readout part: m:ss.d (tenths, floored so the clock never runs ahead). */
  function formatTime(seconds) {
    const t = isNum(seconds) ? Math.max(0, num(seconds)) : 0;
    const tenths = Math.floor(t * 10 + 1e-6);
    const m = Math.floor(tenths / 600);
    const rest = tenths - m * 600;
    const s = Math.floor(rest / 10);
    return `${m}:${String(s).padStart(2, '0')}.${rest % 10}`;
  }

  /** §3.1 `0:12.3 / 1:30.0` (capture time, Q2). */
  function formatReadout(position, duration) {
    return `${formatTime(position)} / ${formatTime(duration)}`;
  }

  /** §3.2 "Paused at m:ss". */
  function formatClock(seconds) {
    const s = Math.max(0, Math.floor((isNum(seconds) ? num(seconds) : 0) + 1e-6));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  /** §3.1 `0.75×`. */
  function formatRate(rate) {
    return `${clampSpeed(rate).toFixed(2)}×`;
  }

  /** §3.1 loop text `0:08.0–0:16.0`. */
  function formatLoop(loop) {
    if (!loop) return '';
    return `${formatTime(loop.start)}–${formatTime(loop.end)}`;
  }

  // ---------------------------------------------------------------- speed and seek

  /** §3.1 / §3.5 speed: 0.50–1.00 on the 0.05 grid. Non-numbers fall back to 1.00. */
  function clampSpeed(rate) {
    if (!isNum(rate)) return C.SPEED_DEFAULT;
    const stepped = Math.round(num(rate) / C.SPEED_STEP) * C.SPEED_STEP;
    const clamped = Math.max(C.SPEED_MIN, Math.min(C.SPEED_MAX, stepped));
    return Math.round(clamped * 100) / 100;
  }

  /** §3.5 − / = : one 0.05 step down / up, clamped. */
  function stepSpeed(rate, direction) {
    return clampSpeed(clampSpeed(rate) + (direction < 0 ? -C.SPEED_STEP : C.SPEED_STEP));
  }

  /** Seek target clamped to [0, duration]. */
  function clampSeek(t, duration) {
    const d = isNum(duration) && num(duration) > 0 ? num(duration) : 0;
    if (!isNum(t)) return 0;
    return Math.max(0, Math.min(d, num(t)));
  }

  /** Median spacing of a sorted list (NaN for < 2 entries). */
  function medianSpacing(times) {
    if (!Array.isArray(times) || times.length < 2) return NaN;
    const gaps = [];
    for (let i = 1; i < times.length; i++) gaps.push(times[i] - times[i - 1]);
    gaps.sort((a, b) => a - b);
    const mid = Math.floor(gaps.length / 2);
    return gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2;
  }

  /** §3.5 Shift + ← / →: one bar (4 quarter beats, tempo known) or 8 s, clamped. */
  function barSeekTarget(t, direction, quarterTimes, duration) {
    const period = medianSpacing(quarterTimes);
    const bar = period > 0 ? period * C.BEATS_PER_BAR : C.SEEK_NO_TEMPO_BAR_SECONDS;
    return clampSeek(num(t) + (direction < 0 ? -bar : bar), duration);
  }

  /** §3.5 ← / →: ±2 s, clamped. */
  function stepSeekTarget(t, direction, duration) {
    return clampSeek(num(t) + (direction < 0 ? -C.SEEK_STEP_SECONDS : C.SEEK_STEP_SECONDS), duration);
  }

  // ---------------------------------------------------------------- loop

  /**
   * Snap grid. §3.4: tempo known -> every `beatTimes` entry (extrapolated past both ends with the
   * median spacing so a loop can reach 0:00 and the capture end); no tempo -> 0.25 s.
   */
  function makeSnapGrid(beatTimes) {
    const beats = Array.isArray(beatTimes) ? beatTimes.map(num).filter(Number.isFinite).sort((a, b) => a - b) : [];
    const period = medianSpacing(beats);
    if (beats.length >= 2 && period > 0) {
      return {
        kind: 'beats',
        period,
        // nearest grid point to t
        nearest(t) {
          if (t <= beats[0]) return beats[0] - Math.round((beats[0] - t) / period) * period;
          const last = beats[beats.length - 1];
          if (t >= last) return last + Math.round((t - last) / period) * period;
          let lo = 0; let hi = beats.length - 1;
          while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (beats[mid] <= t) lo = mid; else hi = mid; }
          return t - beats[lo] <= beats[hi] - t ? beats[lo] : beats[hi];
        },
        // smallest grid point >= t
        ceil(t) {
          if (t <= beats[0]) return beats[0] - Math.floor((beats[0] - t) / period + EPS) * period;
          const last = beats[beats.length - 1];
          if (t > last) return last + Math.ceil((t - last) / period - EPS) * period;
          for (const b of beats) if (b >= t - EPS) return b;
          return last;
        },
        // largest grid point <= t
        floor(t) {
          if (t >= beats[beats.length - 1]) { const last = beats[beats.length - 1]; return last + Math.floor((t - last) / period + EPS) * period; }
          if (t < beats[0]) return beats[0] - Math.ceil((beats[0] - t) / period - EPS) * period;
          for (let i = beats.length - 1; i >= 0; i--) if (beats[i] <= t + EPS) return beats[i];
          return beats[0];
        },
      };
    }
    const s = C.NO_TEMPO_SNAP_SECONDS;
    return {
      kind: 'seconds',
      period: s,
      nearest: t => Math.round(t / s) * s,
      ceil: t => Math.ceil(t / s - EPS) * s,
      floor: t => Math.floor(t / s + EPS) * s,
    };
  }

  const round6 = v => Math.round(v * 1e6) / 1e6;

  /**
   * Clamp a loop to [0, duration] with the §3.4 minimum length. Grows the end first, then the
   * start. Returns null if the capture is shorter than the minimum. Keeps `on` (default true).
   */
  function clampLoop(loop, duration) {
    if (!loop || !isNum(loop.start) || !isNum(loop.end)) return null;
    const d = isNum(duration) ? num(duration) : Infinity;
    if (d < C.LOOP_MIN_SECONDS - EPS) return null;
    let start = Math.max(0, Math.min(num(loop.start), num(loop.end)));
    let end = Math.min(d, Math.max(num(loop.start), num(loop.end)));
    start = Math.min(start, d);
    if (end - start < C.LOOP_MIN_SECONDS - EPS) {
      end = Math.min(d, start + C.LOOP_MIN_SECONDS);
      if (end - start < C.LOOP_MIN_SECONDS - EPS) start = Math.max(0, end - C.LOOP_MIN_SECONDS);
    }
    return { start: round6(start), end: round6(end), on: loop.on !== false };
  }

  /**
   * §3.4 drag (press time -> release time, either order, may cross lines) -> loop range.
   * Both ends snap to the nearest beat (tempo known) or 0.25 s; minimum 0.5 s, grown to the
   * next grid point; clamped to [0, duration]. Returns { start, end, on: true } or null.
   */
  function loopFromDrag(t0, t1, opts = {}) {
    if (!isNum(t0) || !isNum(t1)) return null;
    const duration = isNum(opts.duration) ? num(opts.duration) : Infinity;
    if (duration < C.LOOP_MIN_SECONDS - EPS) return null;
    const grid = makeSnapGrid(opts.beatTimes);
    let start = grid.nearest(Math.min(num(t0), num(t1)));
    let end = grid.nearest(Math.max(num(t0), num(t1)));
    if (end - start < C.LOOP_MIN_SECONDS - EPS) end = grid.ceil(start + C.LOOP_MIN_SECONDS);
    start = Math.max(0, start);
    if (end > duration) end = duration;
    if (end - start < C.LOOP_MIN_SECONDS - EPS) {
      start = grid.floor(end - C.LOOP_MIN_SECONDS);
      if (start < 0) start = 0;
    }
    return clampLoop({ start, end, on: true }, duration);
  }

  /**
   * §3.5 A / B: set a loop point at the playhead (no snap: the key marks the exact playhead).
   * state = { loop, pendingStart }. A with no loop only remembers the start; the next B makes
   * the loop. A or B on an existing loop moves that end (min length kept, ends never swap).
   */
  function setLoopPoint(state, which, t, duration) {
    const loop = state?.loop || null;
    const pending = isNum(state?.pendingStart) ? num(state.pendingStart) : null;
    const at = clampSeek(t, duration);
    if (which === 'A') {
      if (!loop) return { loop: null, pendingStart: at };
      const start = Math.min(at, loop.end - C.LOOP_MIN_SECONDS);
      return { loop: clampLoop({ start, end: loop.end, on: true }, duration), pendingStart: null };
    }
    if (loop) {
      const end = Math.max(at, loop.start + C.LOOP_MIN_SECONDS);
      return { loop: clampLoop({ start: loop.start, end, on: true }, duration), pendingStart: null };
    }
    const start = pending !== null ? pending : 0;
    return { loop: clampLoop({ start: Math.min(start, at), end: Math.max(start, at), on: true }, duration), pendingStart: null };
  }

  const loopActive = loop => !!(loop && loop.on !== false && loop.end > loop.start);

  /** Where playback of the current pass ends: the loop end if Loop is on and t is before it, else the capture end. */
  function playWindowEnd(t, loop, duration) {
    if (loopActive(loop) && num(t) < loop.end - EPS) return Math.min(loop.end, duration);
    return duration;
  }

  /** §3.4 wrap when playback crosses the loop end from inside the pass (prev < end <= now). */
  function shouldWrap(prevT, t, loop) {
    return loopActive(loop) && num(prevT) < loop.end - EPS && num(t) >= loop.end - EPS;
  }

  /** §3.2 Stop / Home / Ended -> Play: loop start when Loop is on, else 0:00. */
  function restartPosition(loop) {
    return loopActive(loop) ? loop.start : 0;
  }

  /** Setting or re-enabling a loop while the playhead is outside it jumps to the loop start. */
  function seekForLoop(t, loop) {
    if (!loopActive(loop)) return null;
    return num(t) < loop.start - EPS || num(t) >= loop.end - EPS ? loop.start : null;
  }

  /** §3.2 Stop is disabled at its target (0:00 or loop start) when not playing. */
  function stopDisabled(playing, t, loop) {
    return !playing && Math.abs(num(t) - restartPosition(loop)) < 0.05;
  }

  // ---------------------------------------------------------------- sync (§3.6)

  /** anchor = { ctxT, mediaT, rate }. Media time the anchor predicts at ctx time ctxNow. */
  function mediaAt(anchor, ctxNow) {
    return anchor.mediaT + (num(ctxNow) - anchor.ctxT) * anchor.rate;
  }

  /** §3.6.2 `when = ctxT + (note.start − mediaT) / r`. */
  function noteWhen(anchor, noteStart) {
    return anchor.ctxT + (num(noteStart) - anchor.mediaT) / anchor.rate;
  }

  /** §3.6.3 drift = audio.currentTime − (mediaT + (ctx.currentTime − ctxT)·r). Positive: media ahead. */
  function driftOf(anchor, mediaNow, ctxNow) {
    return num(mediaNow) - mediaAt(anchor, ctxNow);
  }

  /** §3.6.3 re-schedule when |drift| > 30 ms. */
  function needsReschedule(drift, limit = C.DRIFT_LIMIT_SECONDS) {
    return Number.isFinite(drift) && Math.abs(drift) > limit + 1e-12;
  }

  /** Limit for one drift check: 5 ms on the first check after a new anchor (settle), then 30 ms (§3.6.3). */
  function driftLimit(settled) {
    return settled ? C.DRIFT_LIMIT_SECONDS : C.SETTLE_DRIFT_SECONDS;
  }

  /**
   * Notes to schedule for the media-time window [from, to) under `anchor`, as
   * [{ note, when }], skipping notes whose `when` is more than LATE_NOTE_SKIP_SECONDS
   * before ctxNow (they would play late and out of time) and clamping the rest to ctxNow.
   * `notes` must be sorted by start.
   */
  function scheduleWindow(notes, from, to, anchor, ctxNow) {
    const out = [];
    let i = lowerBound(notes, from);
    for (; i < notes.length; i++) {
      const start = num(notes[i].start);
      if (start >= to - EPS) break;
      const when = noteWhen(anchor, start);
      if (when < num(ctxNow) - C.LATE_NOTE_SKIP_SECONDS) continue;
      out.push({ note: notes[i], when: Math.max(when, num(ctxNow)) });
    }
    return out;
  }

  /** First index with notes[i].start >= t (notes sorted by start). */
  function lowerBound(notes, t) {
    let lo = 0; let hi = notes.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (num(notes[mid].start) < num(t) - EPS) lo = mid + 1; else hi = mid; }
    return lo;
  }

  /** p-th percentile (0–100, nearest rank) of absolute values. */
  function percentile(values, p) {
    const a = values.map(v => Math.abs(num(v))).filter(Number.isFinite).sort((x, y) => x - y);
    if (!a.length) return NaN;
    const rank = Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1));
    return a[rank];
  }

  /** §3.6.6 summary for `?synccheck=1`, in milliseconds. */
  function syncStats(errorsSeconds) {
    const n = errorsSeconds.length;
    const ms = v => (Number.isFinite(v) ? Math.round(v * 10000) / 10 : null);
    return {
      n,
      p50Ms: ms(percentile(errorsSeconds, 50)),
      p95Ms: ms(percentile(errorsSeconds, 95)),
      maxMs: ms(percentile(errorsSeconds, 100)),
      within50msP95: n ? percentile(errorsSeconds, 95) <= 0.050 : null,
      within80msMax: n ? percentile(errorsSeconds, 100) <= 0.080 : null,
    };
  }

  // ---------------------------------------------------------------- source

  /** §3.2 / Q3: Both when audio exists (and there are notes), else Transcription, else Original. */
  function defaultSource(hasAudio, hasNotes) {
    if (hasAudio && hasNotes) return 'both';
    if (hasNotes) return 'transcription';
    if (hasAudio) return 'original';
    return null;
  }

  /** §3.2 which source radios are enabled. */
  function sourceAvailability(hasAudio, hasNotes) {
    return { original: !!hasAudio, transcription: !!hasNotes, both: !!hasAudio && !!hasNotes };
  }

  const sourceUsesMedia = source => source === 'original' || source === 'both';
  const sourceUsesSynth = source => source === 'transcription' || source === 'both';

  // ---------------------------------------------------------------- keyboard (§3.5, §7)

  const TEXT_ENTRY_TAGS = new Set(['INPUT', 'SELECT', 'TEXTAREA']);
  const NATIVE_ACTIVATE_TAGS = new Set(['BUTTON', 'SUMMARY', 'A']);

  /**
   * §3.5 document shortcuts -> action name or null.
   * e = { key, shiftKey, ctrlKey, metaKey, altKey, targetTag, targetEditable, inTab, dialogOpen, defaultPrevented }.
   * Never acts in input/select/textarea or contenteditable, with Ctrl/Meta/Alt held, while a
   * dialog is open, or when an inner handler (the TAB, §7.2) already used the key.
   * Space/Enter on a focused button, summary or link keep their native meaning.
   */
  function keyAction(e) {
    if (!e || e.defaultPrevented || e.dialogOpen) return null;
    if (e.ctrlKey || e.metaKey || e.altKey) return null;
    const tag = String(e.targetTag || '').toUpperCase();
    if (TEXT_ENTRY_TAGS.has(tag) || e.targetEditable) return null;
    const key = e.key;
    if ((key === ' ' || key === 'Spacebar' || key === 'Enter') && NATIVE_ACTIVATE_TAGS.has(tag)) return null;
    switch (key) {
      case ' ': case 'Spacebar': return 'togglePlay';
      case 'k': case 'K': return 'togglePlay';
      case 'ArrowLeft': return e.inTab ? null : (e.shiftKey ? 'seekBarBack' : 'seekBack');
      case 'ArrowRight': return e.inTab ? null : (e.shiftKey ? 'seekBarForward' : 'seekForward');
      case 'Home': return e.inTab ? null : 'home';
      case '1': return 'sourceOriginal';
      case '2': return 'sourceTranscription';
      case '3': return 'sourceBoth';
      case '-': case '_': return 'speedDown';
      case '=': case '+': return 'speedUp';
      case 'a': case 'A': return 'loopStart';
      case 'b': case 'B': return 'loopEnd';
      case 'l': case 'L': return 'loopToggle';
      case 'Escape': return 'loopClear';
      case '?': return 'help';
      default: return null;
    }
  }

  return {
    CONSTANTS: C,
    SOURCES,
    SOURCE_LABELS,
    NO_AUDIO_TITLE,
    formatTime,
    formatReadout,
    formatClock,
    formatRate,
    formatLoop,
    clampSpeed,
    stepSpeed,
    clampSeek,
    stepSeekTarget,
    barSeekTarget,
    makeSnapGrid,
    clampLoop,
    loopFromDrag,
    setLoopPoint,
    loopActive,
    playWindowEnd,
    shouldWrap,
    restartPosition,
    seekForLoop,
    stopDisabled,
    mediaAt,
    noteWhen,
    driftOf,
    needsReschedule,
    driftLimit,
    scheduleWindow,
    lowerBound,
    percentile,
    syncStats,
    defaultSource,
    sourceAvailability,
    sourceUsesMedia,
    sourceUsesSynth,
    keyAction,
  };
});
