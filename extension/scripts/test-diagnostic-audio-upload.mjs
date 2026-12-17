// Tests Share audio (DIAG-02): src/diagnosticAudioUpload.js with a fake fetch.
// Run from extension/: node scripts/test-diagnostic-audio-upload.mjs
import assert from 'node:assert/strict';
import { uploadDiagnosticAudio, audioObjectName, plainMime, audioFieldsForRow } from '../src/diagnosticAudioUpload.js';

const RUN = '3f2a8c1e-1b2c-4d5e-8f90-123456789abc';
const URL = 'https://example.supabase.co';
const original = new Blob([new Uint8Array(1000)], { type: 'audio/webm;codecs=opus' });
const isolated = new Blob([new Uint8Array(500)], { type: 'audio/wav' });

function fakeFetch(statuses) {
  const calls = [];
  const queue = [...statuses];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const status = queue.length ? queue.shift() : 200;
    if (status === 'throw') throw new Error('network down');
    return { ok: status >= 200 && status < 300, status, text: async () => `body ${status}` };
  };
  fn.calls = calls;
  return fn;
}

// Off: nothing is sent.
{
  const f = fakeFetch([]);
  assert.equal(await uploadDiagnosticAudio({ runId: RUN, shareAudio: false, original, isolated, url: URL, key: 'k', fetchImpl: f }), null);
  assert.equal(f.calls.length, 0);
}

// On: both files, right paths, headers, no upsert.
{
  const f = fakeFetch([200, 200]);
  const out = await uploadDiagnosticAudio({ runId: RUN, shareAudio: true, original, isolated, url: URL, key: 'k', fetchImpl: f });
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].url, `${URL}/storage/v1/object/diagnostic-audio/${RUN}/original.webm`);
  assert.equal(f.calls[1].url, `${URL}/storage/v1/object/diagnostic-audio/${RUN}/isolated-guitar.wav`);
  assert.equal(f.calls[0].init.headers['Content-Type'], 'audio/webm');
  assert.equal(f.calls[1].init.headers['Content-Type'], 'audio/wav');
  assert.equal(f.calls[0].init.headers['x-upsert'], 'false');
  assert.equal(out.original.ok, true);
  assert.equal(out.isolated.ok, true);
  assert.equal(out.original.bytes, 1000);
}

// No isolated guitar (switch off): only the clip.
{
  const f = fakeFetch([200]);
  const out = await uploadDiagnosticAudio({ runId: RUN, shareAudio: true, original, isolated: null, url: URL, key: 'k', fetchImpl: f });
  assert.equal(f.calls.length, 1);
  assert.equal(out.isolated, undefined);
}

// 409 (already uploaded by an earlier try) counts as done.
{
  const f = fakeFetch([409]);
  const out = await uploadDiagnosticAudio({ runId: RUN, shareAudio: true, original, url: URL, key: 'k', fetchImpl: f });
  assert.equal(out.original.ok, true);
}

// A network error is retried; a refusal (403) is not.
{
  const f = fakeFetch(['throw', 200]);
  const out = await uploadDiagnosticAudio({ runId: RUN, shareAudio: true, original, url: URL, key: 'k', fetchImpl: f });
  assert.equal(f.calls.length, 2);
  assert.equal(out.original.ok, true);
  assert.equal(out.original.attempt, 2);

  const g = fakeFetch([403, 200]);
  const refused = await uploadDiagnosticAudio({ runId: RUN, shareAudio: true, original, url: URL, key: 'k', fetchImpl: g });
  assert.equal(g.calls.length, 1);
  assert.equal(refused.original.ok, false);
  assert.equal(refused.original.status, 403);
}

// A bad run id sends nothing.
{
  const f = fakeFetch([]);
  const out = await uploadDiagnosticAudio({ runId: '../x', shareAudio: true, original, url: URL, key: 'k', fetchImpl: f });
  assert.equal(out.error, 'bad-run-id');
  assert.equal(f.calls.length, 0);
}

// Names, MIME and the row fields.
assert.equal(audioObjectName('original', 'audio/ogg;codecs=opus'), 'original.ogg');
assert.equal(audioObjectName('original', 'audio/mp4'), 'original.m4a');
assert.equal(plainMime('', 'audio/webm'), 'audio/webm');
assert.deepEqual(audioFieldsForRow(null), { audio_uploaded: false, audio_objects: null });
assert.deepEqual(
  audioFieldsForRow({ original: { path: `${RUN}/original.webm`, ok: true, bytes: 1000 }, isolated: { path: `${RUN}/isolated-guitar.wav`, ok: false, bytes: 500 } }),
  { audio_uploaded: true, audio_objects: { original: { path: `${RUN}/original.webm`, ok: true, bytes: 1000 }, isolated: { path: `${RUN}/isolated-guitar.wav`, ok: false, bytes: 500 } } }
);

// The shipped copies (no src/ in the package) match the module.
import { readFileSync } from 'node:fs';
const body = text => text.slice(text.indexOf('function audioFieldsForRow'), text.indexOf('\n}\n', text.indexOf('function audioFieldsForRow')) + 2);
const here = new globalThis.URL('..', import.meta.url);
const ref = body(readFileSync(new globalThis.URL('src/diagnosticAudioUpload.js', here), 'utf8'));
for (const file of ['service-worker-diagnostic.js', 'diagnostic-upload.js']) {
  assert.equal(body(readFileSync(new globalThis.URL(file, here), 'utf8')), ref, `${file}: audioFieldsForRow differs from src/diagnosticAudioUpload.js`);
}

console.log('diagnostic audio upload: all checks passed');
