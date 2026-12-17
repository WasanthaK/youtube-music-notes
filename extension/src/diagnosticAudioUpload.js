// Share audio (opt-in, off by default, needs Share diagnostics): after an analysis, sends the
// captured clip and, when Guitar isolation ran, the isolated guitar to the private Supabase
// Storage bucket `diagnostic-audio`, under the run's id, so the transcription in
// transcription_diagnostics (extra.note_trace) can be checked against the audio it came from.
// The bucket is insert-only for the extension: it can add files but never list, read or replace them.

export const DIAGNOSTIC_AUDIO_BUCKET = 'diagnostic-audio';
const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_BYTES = 25 * 1024 * 1024;

export function audioObjectName(kind, mime) {
  if (kind === 'isolated') return 'isolated-guitar.wav';
  const type = String(mime || '');
  if (type.includes('ogg')) return 'original.ogg';
  if (type.includes('mp4')) return 'original.m4a';
  return 'original.webm';
}

export function plainMime(mime, fallback) {
  const type = String(mime || '').split(';')[0].trim().toLowerCase();
  return type || fallback;
}

async function uploadOne({ fetchImpl, url, key, runId, kind, blob, attempts, timeoutMs }) {
  const name = audioObjectName(kind, blob.type);
  const path = `${runId}/${name}`;
  if (blob.size > MAX_BYTES) return { path, ok: false, bytes: blob.size, error: 'too-large' };
  let status = null;
  let error = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const response = await fetchImpl(`${url}/storage/v1/object/${DIAGNOSTIC_AUDIO_BUCKET}/${path}`, {
        method: 'POST',
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          'Content-Type': plainMime(blob.type, kind === 'isolated' ? 'audio/wav' : 'audio/webm'),
          'x-upsert': 'false',
        },
        body: blob,
        signal: controller?.signal,
      });
      status = response.status;
      // 409: this run's file is already there (a retry after a lost reply), which is what we want.
      if (response.ok || status === 409) return { path, ok: true, status, bytes: blob.size, attempt };
      error = (await response.text().catch(() => '')).slice(0, 300) || `HTTP ${status}`;
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) break; // refused: retrying won't help
    } catch (e) {
      error = e?.name === 'AbortError' ? 'timeout' : (e?.message || String(e));
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, attempt * 500));
  }
  return { path, ok: false, status, bytes: blob.size, error };
}

// Returns null when nothing was asked for; otherwise { bucket, original?, isolated? } with one entry
// per file: { path, ok, status, bytes, error? }. Never throws.
export async function uploadDiagnosticAudio({
  runId, shareAudio, original, isolated,
  url, key, fetchImpl = globalThis.fetch, attempts = 3, timeoutMs = 60000,
}) {
  if (shareAudio !== true) return null;
  if (!RUN_ID_RE.test(String(runId || ''))) return { bucket: DIAGNOSTIC_AUDIO_BUCKET, error: 'bad-run-id' };
  const out = { bucket: DIAGNOSTIC_AUDIO_BUCKET };
  const jobs = [];
  if (original && original.size > 0) jobs.push(['original', original]);
  if (isolated && isolated.size > 0) jobs.push(['isolated', isolated]);
  for (const [kind, blob] of jobs) {
    try {
      out[kind] = await uploadOne({ fetchImpl, url, key, runId, kind, blob, attempts, timeoutMs });
    } catch (e) {
      out[kind] = { ok: false, error: e?.message || String(e) };
    }
  }
  return out;
}

// What the diagnostics row records about the audio. service-worker-diagnostic.js and diagnostic-upload.js
// keep a copy (they ship without src/); scripts/test-diagnostic-audio-upload.mjs checks the copies match.
// extra.audio_uploaded / extra.audio_objects from the offscreen Share audio step (result.audio_upload).
export function audioFieldsForRow(audioUpload) {
  const kinds = ['original', 'isolated'].filter(k => audioUpload?.[k]);
  return {
    audio_uploaded: kinds.some(k => audioUpload[k].ok === true),
    audio_objects: kinds.length
      ? Object.fromEntries(kinds.map(k => [k, { path: audioUpload[k].path ?? null, ok: audioUpload[k].ok === true, bytes: audioUpload[k].bytes ?? null }]))
      : null,
  };
}
