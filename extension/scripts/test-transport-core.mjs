// Plain-Node tests for extension/transport-core.js (UX-04, docs/UX_SPEC.md §3).
// Run from extension/: node scripts/test-transport-core.mjs
//
// extension/package.json is "type": "module", so the UMD file is evaluated with node:vm in a
// CommonJS-shaped sandbox (same approach as scripts/test-tab-layout.mjs). That runs the
// `module.exports` branch with no window/self/document/AudioContext in scope.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

function loadCore() {
  const path = new URL('../transport-core.js', import.meta.url);
  const sandbox = { module: { exports: {} }, console };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(fs.readFileSync(path, 'utf8'), sandbox, { filename: path.pathname });
  assert.equal(typeof sandbox.module.exports.loopFromDrag, 'function', 'transport-core.js must export loopFromDrag');
  assert.equal(sandbox.TransportCore, undefined, 'CommonJS load must not leak a global');
  return sandbox.module.exports;
}
const T = loadCore();
const C = T.CONSTANTS;
const plain = v => JSON.parse(JSON.stringify(v));
const same = (a, b, msg) => assert.deepEqual(plain(a), b, msg);
const close = (a, b, eps = 1e-6, msg = '') => assert.ok(Math.abs(a - b) <= eps, `${msg} expected ${b}, got ${a}`);

let failures = 0;
let passed = 0;
function test(name, fn) {
  try { fn(); passed += 1; console.log(`ok - ${name}`); }
  catch (error) { failures += 1; console.error(`not ok - ${name}\n  ${error?.stack || error}`); }
}

const beats = (period, until, phase = 0) => {
  const out = [];
  for (let t = phase; t <= until + 1e-9; t += period) out.push(Number(t.toFixed(6)));
  return out;
};

// ---------------------------------------------------------------- formatting
test('time formatting: m:ss.d tenths, floored, readout', () => {
  assert.equal(T.formatTime(0), '0:00.0');
  assert.equal(T.formatTime(12.34), '0:12.3');
  assert.equal(T.formatTime(12.39), '0:12.3', 'floored, never ahead of the audio');
  assert.equal(T.formatTime(90), '1:30.0');
  assert.equal(T.formatTime(89.99), '1:29.9');
  assert.equal(T.formatTime(0.3), '0:00.3', 'float 0.3*10 must not floor to 0.2');
  assert.equal(T.formatTime(-3), '0:00.0');
  assert.equal(T.formatTime(NaN), '0:00.0');
  assert.equal(T.formatTime(600.05), '10:00.0');
  assert.equal(T.formatReadout(12.3, 90), '0:12.3 / 1:30.0');
  assert.equal(T.formatClock(75.9), '1:15');
  assert.equal(T.formatRate(0.75), '0.75×');
  assert.equal(T.formatRate(1), '1.00×');
  assert.equal(T.formatLoop({ start: 8, end: 16 }), '0:08.0–0:16.0');
  assert.equal(T.formatLoop(null), '');
});

// ---------------------------------------------------------------- speed
test('speed bounds: 0.50–1.00 on the 0.05 grid', () => {
  assert.equal(T.clampSpeed(0.75), 0.75);
  assert.equal(T.clampSpeed(0.2), 0.5);
  assert.equal(T.clampSpeed(1.25), 1, 'old 1.25 cap no longer allowed');
  assert.equal(T.clampSpeed(0.77), 0.75);
  assert.equal(T.clampSpeed(0.78), 0.8);
  assert.equal(T.clampSpeed('0.6'), 0.6);
  assert.equal(T.clampSpeed(undefined), 1);
  assert.equal(T.stepSpeed(1, +1), 1, 'clamped at 1.00');
  assert.equal(T.stepSpeed(1, -1), 0.95);
  assert.equal(T.stepSpeed(0.5, -1), 0.5, 'clamped at 0.50');
  let r = 1;
  for (let i = 0; i < 10; i++) r = T.stepSpeed(r, -1);
  assert.equal(r, 0.5, 'ten steps down from 1.00 land exactly on 0.50 (no float creep)');
  for (let i = 0; i < 3; i++) r = T.stepSpeed(r, +1);
  assert.equal(r, 0.65);
});

// ---------------------------------------------------------------- seek
test('seek clamping and ±2 s / bar seeks', () => {
  assert.equal(T.clampSeek(-1, 90), 0);
  assert.equal(T.clampSeek(95, 90), 90);
  assert.equal(T.clampSeek(12.5, 90), 12.5);
  assert.equal(T.clampSeek(NaN, 90), 0);
  assert.equal(T.clampSeek(5, undefined), 0, 'no duration -> 0');
  assert.equal(T.stepSeekTarget(1, -1, 90), 0);
  assert.equal(T.stepSeekTarget(10, +1, 90), 12);
  assert.equal(T.stepSeekTarget(89, +1, 90), 90);
  // 120 BPM quarters -> bar = 2 s
  const q = beats(0.5, 90);
  close(T.barSeekTarget(10, +1, q, 90), 12);
  close(T.barSeekTarget(1, -1, q, 90), 0);
  // no tempo -> 8 s
  assert.equal(T.barSeekTarget(10, +1, null, 90), 18);
  assert.equal(T.barSeekTarget(10, -1, [], 90), 2);
  assert.equal(T.barSeekTarget(88, +1, null, 90), 90);
});

// ---------------------------------------------------------------- loop clamping
test('loop clamping: order, bounds, minimum 0.5 s', () => {
  same(T.clampLoop({ start: 16, end: 8 }, 90), { start: 8, end: 16, on: true }, 'ends swapped into order');
  same(T.clampLoop({ start: -2, end: 4 }, 90), { start: 0, end: 4, on: true });
  same(T.clampLoop({ start: 80, end: 120 }, 90), { start: 80, end: 90, on: true });
  same(T.clampLoop({ start: 10, end: 10.2 }, 90), { start: 10, end: 10.5, on: true }, 'grown to 0.5 s');
  same(T.clampLoop({ start: 89.9, end: 90 }, 90), { start: 89.5, end: 90, on: true }, 'grown backwards at the end');
  same(T.clampLoop({ start: 1, end: 2, on: false }, 90), { start: 1, end: 2, on: false }, 'keeps Loop off');
  assert.equal(T.clampLoop({ start: 0, end: 0.3 }, 0.3), null, 'capture shorter than the minimum');
  assert.equal(T.clampLoop(null, 90), null);
  assert.equal(T.clampLoop({ start: 'x', end: 2 }, 90), null);
});

// ---------------------------------------------------------------- drag -> loop
test('drag -> loop snaps to the nearest beat when tempo is known', () => {
  const bt = beats(0.5, 60, 0.12); // 120 BPM pulse, phase 0.12 s
  same(T.loopFromDrag(8.3, 15.9, { beatTimes: bt, duration: 90 }), { start: 8.12, end: 16.12, on: true });
  same(T.loopFromDrag(15.9, 8.3, { beatTimes: bt, duration: 90 }), { start: 8.12, end: 16.12, on: true }, 'release before press');
  // double-pulse beatTimes are half beats: snapping uses every entry (§3.4 "nearest beatTimes entry")
  const half = beats(0.25, 60);
  same(T.loopFromDrag(4.13, 6.4, { beatTimes: half, duration: 90 }), { start: 4.25, end: 6.5, on: true });
});

test('drag -> loop snaps to 0.25 s without tempo; minimum length grows to the next grid point', () => {
  same(T.loopFromDrag(3.1, 7.6, { beatTimes: null, duration: 90 }), { start: 3, end: 7.5, on: true });
  same(T.loopFromDrag(3.1, 3.3, { duration: 90 }), { start: 3, end: 3.5, on: true }, 'too short -> start + 0.5 on the grid');
  const bt = beats(0.4, 60); // 150 BPM: one beat (0.4 s) is under the minimum
  same(T.loopFromDrag(2.0, 2.3, { beatTimes: bt, duration: 90 }), { start: 2, end: 2.8, on: true }, 'grown to the first beat >= start + 0.5');
});

test('drag -> loop reaches past the last beat and is clamped to the capture', () => {
  const bt = beats(0.5, 80); // beats stop at 80 s, capture is 90 s
  same(T.loopFromDrag(84.1, 87.9, { beatTimes: bt, duration: 90 }), { start: 84, end: 88, on: true }, 'grid extrapolated past the last beat');
  same(T.loopFromDrag(88.9, 89.99, { beatTimes: bt, duration: 90 }), { start: 89, end: 90, on: true }, 'clamped to duration');
  same(T.loopFromDrag(89.8, 89.95, { duration: 90 }), { start: 89.5, end: 90, on: true }, 'too short at the end grows backwards');
  same(T.loopFromDrag(-1, 0.1, { duration: 90 }), { start: 0, end: 0.5, on: true });
  // pickup before the first beat
  const late = beats(0.5, 60, 1.3);
  same(T.loopFromDrag(0.05, 2.2, { beatTimes: late, duration: 90 }), { start: 0, end: 2.3, on: true }, 'grid extrapolated before the first beat, floored at 0');
  assert.equal(T.loopFromDrag(1, NaN, { duration: 90 }), null);
});

test('A / B keys: set loop start / end at the playhead', () => {
  let s = T.setLoopPoint({ loop: null, pendingStart: null }, 'A', 4.2, 90);
  same(s, { loop: null, pendingStart: 4.2 }, 'A alone remembers the start');
  s = T.setLoopPoint(s, 'B', 9.7, 90);
  same(s, { loop: { start: 4.2, end: 9.7, on: true }, pendingStart: null });
  s = T.setLoopPoint(s, 'A', 9.5, 90);
  same(s.loop, { start: 9.2, end: 9.7, on: true }, 'A past the end keeps 0.5 s');
  s = T.setLoopPoint(s, 'B', 30, 90);
  same(s.loop, { start: 9.2, end: 30, on: true });
  same(T.setLoopPoint({ loop: null }, 'B', 6, 90).loop, { start: 0, end: 6, on: true }, 'B alone loops from 0:00');
  same(T.setLoopPoint({ loop: null, pendingStart: 20 }, 'B', 10, 90).loop, { start: 10, end: 20, on: true }, 'B before A swaps');
});

test('loop playback decisions: window end, wrap, restart, stop state', () => {
  const loop = { start: 8, end: 16, on: true };
  assert.equal(T.playWindowEnd(10, loop, 90), 16);
  assert.equal(T.playWindowEnd(20, loop, 90), 90, 'after the loop: play to the end');
  assert.equal(T.playWindowEnd(10, { ...loop, on: false }, 90), 90, 'Loop off keeps the range but ignores it');
  assert.equal(T.playWindowEnd(10, null, 90), 90);
  assert.equal(T.shouldWrap(15.99, 16.01, loop), true);
  assert.equal(T.shouldWrap(16.2, 16.4, loop), false, 'only when crossing from inside');
  assert.equal(T.shouldWrap(15.9, 16.1, { ...loop, on: false }), false);
  assert.equal(T.restartPosition(loop), 8);
  assert.equal(T.restartPosition({ ...loop, on: false }), 0);
  assert.equal(T.seekForLoop(20, loop), 8);
  assert.equal(T.seekForLoop(10, loop), null);
  assert.equal(T.seekForLoop(20, null), null);
  assert.equal(T.stopDisabled(false, 0, null), true, 'disabled at 0:00 when not playing');
  assert.equal(T.stopDisabled(true, 0, null), false);
  assert.equal(T.stopDisabled(false, 3, null), false);
  assert.equal(T.stopDisabled(false, 8, loop), true, 'disabled at the loop start');
});

// ---------------------------------------------------------------- sync
test('sync: note scheduling against the media anchor (§3.6.2)', () => {
  const anchor = { ctxT: 100, mediaT: 10, rate: 0.5 };
  close(T.noteWhen(anchor, 10), 100);
  close(T.noteWhen(anchor, 11), 102, 1e-9, 'one media second = two ctx seconds at 0.5×');
  close(T.mediaAt(anchor, 104), 12);
  const notes = [9.5, 10, 10.5, 11, 12].map(start => ({ start }));
  const win = T.scheduleWindow(notes, 10, 12, anchor, 100.5);
  same(win.map(w => w.note.start), [10.5, 11], 'window [10, 12); 10.0 is 0.5 s late and dropped');
  const win2 = T.scheduleWindow(notes, 10, 12, anchor, 100.02);
  same(win2.map(w => [w.note.start, w.when]), [[10, 100.02], [10.5, 101], [11, 102]], 'a note up to 30 ms late is clamped to now');
  assert.equal(T.lowerBound(notes, 10.2), 2);
});

test('sync: drift and the 30 ms re-schedule decision (§3.6.3)', () => {
  const anchor = { ctxT: 50, mediaT: 0, rate: 1 };
  close(T.driftOf(anchor, 10.02, 60), 0.02);
  close(T.driftOf(anchor, 9.95, 60), -0.05);
  assert.equal(T.needsReschedule(0.02), false);
  assert.equal(T.needsReschedule(0.030), false, 'exactly 30 ms is not over the limit');
  assert.equal(T.needsReschedule(0.031), true);
  assert.equal(T.needsReschedule(-0.04), true, 'media behind counts too');
  assert.equal(T.needsReschedule(NaN), false);
  assert.equal(T.driftLimit(false), 0.005, 'first check after an anchor settles at 5 ms');
  assert.equal(T.driftLimit(true), 0.030);
  assert.equal(T.needsReschedule(0.02, T.driftLimit(false)), true, 'a 20 ms start offset is corrected once');
  assert.equal(T.needsReschedule(0.02, T.driftLimit(true)), false);
  // at 0.75× a ctx second is 0.75 media seconds
  const slow = { ctxT: 0, mediaT: 30, rate: 0.75 };
  close(T.driftOf(slow, 30.75, 1), 0);
  assert.equal(T.needsReschedule(T.driftOf(slow, 30.79, 1)), true);
});

test('sync: percentile stats for ?synccheck=1', () => {
  const errs = [];
  for (let i = 1; i <= 100; i++) errs.push((i % 2 ? 1 : -1) * i / 1000); // 1..100 ms, alternating sign
  const s = T.syncStats(errs);
  assert.equal(s.n, 100);
  assert.equal(s.p50Ms, 50);
  assert.equal(s.p95Ms, 95);
  assert.equal(s.maxMs, 100);
  assert.equal(s.within50msP95, false);
  assert.equal(s.within80msMax, false);
  const ok = T.syncStats([0.004, -0.012, 0.02]);
  assert.equal(ok.within50msP95, true);
  assert.equal(ok.within80msMax, true);
  assert.equal(T.syncStats([]).p95Ms, null);
});

// ---------------------------------------------------------------- source
test('source defaults and availability (§3.2, Q3)', () => {
  assert.equal(T.defaultSource(true, true), 'both');
  assert.equal(T.defaultSource(false, true), 'transcription');
  assert.equal(T.defaultSource(true, false), 'original', 'no notes: Original only (§1)');
  assert.equal(T.defaultSource(false, false), null);
  same(T.sourceAvailability(false, true), { original: false, transcription: true, both: false });
  same(T.sourceAvailability(true, false), { original: true, transcription: false, both: false });
  assert.equal(T.sourceUsesMedia('both'), true);
  assert.equal(T.sourceUsesMedia('transcription'), false);
  assert.equal(T.sourceUsesSynth('original'), false);
  same(plain(T.SOURCES), ['original', 'transcription', 'both']);
});

// ---------------------------------------------------------------- keyboard
test('keyboard: §3.5 map, never steals keys from inputs or native buttons', () => {
  const k = (key, extra = {}) => T.keyAction({ key, targetTag: 'BODY', ...extra });
  assert.equal(k(' '), 'togglePlay');
  assert.equal(k('k'), 'togglePlay');
  assert.equal(k('ArrowLeft'), 'seekBack');
  assert.equal(k('ArrowRight', { shiftKey: true }), 'seekBarForward');
  assert.equal(k('Home'), 'home');
  assert.equal(k('1'), 'sourceOriginal');
  assert.equal(k('3'), 'sourceBoth');
  assert.equal(k('-'), 'speedDown');
  assert.equal(k('='), 'speedUp');
  assert.equal(k('a'), 'loopStart');
  assert.equal(k('B'), 'loopEnd');
  assert.equal(k('l'), 'loopToggle');
  assert.equal(k('Escape'), 'loopClear');
  assert.equal(k('?', { shiftKey: true }), 'help');
  assert.equal(k('x'), null);
  for (const tag of ['INPUT', 'SELECT', 'TEXTAREA', 'input']) assert.equal(k(' ', { targetTag: tag }), null, `no shortcuts in ${tag}`);
  assert.equal(k('k', { targetEditable: true }), null);
  assert.equal(k(' ', { targetTag: 'BUTTON' }), null, 'Space on a button stays native');
  assert.equal(k('Enter', { targetTag: 'SUMMARY' }), null);
  assert.equal(k('k', { targetTag: 'BUTTON' }), 'togglePlay', 'other keys still work on a focused button');
  assert.equal(k(' ', { targetTag: 'DIV', inTab: true }), 'togglePlay', 'Space on the TAB container plays');
  assert.equal(k('ArrowLeft', { inTab: true }), null, 'inside the TAB arrows move the cursor (§3.5, §7.2)');
  assert.equal(k('Home', { inTab: true }), null);
  assert.equal(k('a', { ctrlKey: true }), null, 'Ctrl/Meta/Alt shortcuts belong to the browser');
  assert.equal(k('l', { metaKey: true }), null);
  assert.equal(k('Escape', { dialogOpen: true }), null, 'Esc closes the dialog natively');
  assert.equal(k('Escape', { defaultPrevented: true }), null, 'the TAB used Esc to close its tooltip');
});

if (failures) {
  console.error(`TRANSPORT_CORE_TEST_FAILED (${failures} failed, ${passed} passed)`);
  process.exit(1);
}
console.log(`TRANSPORT_CORE_TEST_OK (${passed} tests)`);
