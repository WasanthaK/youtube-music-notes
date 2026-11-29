const ORIGINAL_AUDIO_DB_NAME = 'youtube-music-notes-extension';
const ORIGINAL_AUDIO_STORE_NAME = 'analysis';

let originalAudioUrl = null; // created on the first download click

function openOriginalAudioDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(ORIGINAL_AUDIO_DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(ORIGINAL_AUDIO_STORE_NAME)) {
        request.result.createObjectStore(ORIGINAL_AUDIO_STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function loadOriginalAudioResult() {
  const db = await openOriginalAudioDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(ORIGINAL_AUDIO_STORE_NAME, 'readonly');
      const request = tx.objectStore(ORIGINAL_AUDIO_STORE_NAME).get('latest');
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

function safeFilePart(value) {
  return String(value || 'captured-sample')
    .replace(/[^a-z0-9-_]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'captured-sample';
}

function audioExtension(mime) {
  if (String(mime).includes('ogg')) return 'ogg';
  if (String(mime).includes('mp4')) return 'm4a';
  return 'webm';
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

// Playback of the captured audio moved to the transport in result.js (UX-04, docs/UX_SPEC.md §3):
// one HTMLAudioElement routed through the shared AudioContext, no native <audio controls>.
// This file keeps only the captured-sample download and its size / type line, which UX-05
// moves into Diagnostics → Downloads.
async function initOriginalAudio() {
  const button = document.querySelector('#downloadOriginalAudio');
  const meta = document.querySelector('#originalAudioMeta');
  if (!button) return;

  try {
    const result = await loadOriginalAudioResult();
    const blob = result?.captured_audio_blob;
    if (!(blob instanceof Blob) || blob.size === 0) {
      button.disabled = true;
      button.title = 'No captured audio saved for this result.';
      if (meta) meta.textContent = 'No captured audio saved for this result. Run a new capture to keep the original sample.';
      return;
    }

    const size = formatBytes(result.captured_audio_size_bytes || blob.size);
    const mime = result.captured_audio_mime_type || blob.type || 'audio/webm';
    if (meta) meta.textContent = `${result.duration_seconds?.toFixed?.(1) || '?'} s local capture${size ? ` · ${size}` : ''} · ${mime}. Kept only in this extension's local IndexedDB.`;

    button.addEventListener('click', () => {
      if (!originalAudioUrl) originalAudioUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const id = result.benchmark?.videoId || result.title || 'captured-sample';
      a.href = originalAudioUrl;
      a.download = `${safeFilePart(id)}.${audioExtension(mime)}`;
      a.click();
    });
  } catch (error) {
    button.disabled = true;
    if (meta) meta.textContent = `Could not load captured original audio: ${error?.message || error}`;
  }
}

window.addEventListener('beforeunload', () => {
  if (originalAudioUrl) URL.revokeObjectURL(originalAudioUrl);
});

void initOriginalAudio();
