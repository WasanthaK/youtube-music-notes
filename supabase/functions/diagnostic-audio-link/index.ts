// Returns short-lived download links for one diagnostics run's audio (bucket diagnostic-audio).
// Only for whoever holds a read token whose SHA-256 is in public.diag_read_tokens; the extension never calls it.
// POST { "run_id": "<uuid>" } with header x-diag-token: <token>
// Add a reader: insert the token's SHA-256 (hex) into diag_read_tokens; remove the row to revoke it.
// -> { run_id, files: [{ name, size, url }] }, links valid for 10 minutes.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const BUCKET = 'diagnostic-audio';
const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function serviceKey() {
  const modern = Deno.env.get('SUPABASE_SECRET_KEYS');
  if (modern) return JSON.parse(modern).default;
  return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  const given = req.headers.get('x-diag-token') || '';
  if (given.length < 32) return json({ error: 'forbidden' }, 403);
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, serviceKey(), { auth: { persistSession: false } });
  const { data: known, error: tokenError } = await admin
    .from('diag_read_tokens').select('token_sha256').eq('token_sha256', await sha256Hex(given)).maybeSingle();
  if (tokenError) return json({ error: 'token check failed' }, 500);
  if (!known) return json({ error: 'forbidden' }, 403);

  let runId = '';
  try { runId = String((await req.json())?.run_id || ''); } catch { /* bad body */ }
  if (!RUN_ID_RE.test(runId)) return json({ error: 'run_id must be a UUID' }, 400);

  const { data: listed, error } = await admin.storage.from(BUCKET).list(runId, { limit: 10 });
  if (error) return json({ error: error.message }, 500);

  const files = [];
  for (const item of listed || []) {
    const { data, error: signError } = await admin.storage.from(BUCKET).createSignedUrl(`${runId}/${item.name}`, 600);
    if (signError) return json({ error: signError.message }, 500);
    files.push({ name: item.name, size: item.metadata?.size ?? null, url: data.signedUrl });
  }
  return json({ run_id: runId, files });
});
