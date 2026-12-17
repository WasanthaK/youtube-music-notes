// Returns short-lived download links for one diagnostics run's audio (bucket diagnostic-audio).
// Only for whoever holds DIAG_READ_TOKEN (an Edge Function secret); the extension never calls it.
// POST { "run_id": "<uuid>" } with header x-diag-token: <token>
// -> { run_id, files: [{ name, size, url }] }, links valid for 10 minutes.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const BUCKET = 'diagnostic-audio';
const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function sameToken(a: string, b: string) {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function serviceKey() {
  const modern = Deno.env.get('SUPABASE_SECRET_KEYS');
  if (modern) return JSON.parse(modern).default;
  return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  const expected = Deno.env.get('DIAG_READ_TOKEN') || '';
  const given = req.headers.get('x-diag-token') || '';
  if (expected.length < 32 || !sameToken(given, expected)) return json({ error: 'forbidden' }, 403);

  let runId = '';
  try { runId = String((await req.json())?.run_id || ''); } catch { /* bad body */ }
  if (!RUN_ID_RE.test(runId)) return json({ error: 'run_id must be a UUID' }, 400);

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, serviceKey(), { auth: { persistSession: false } });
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
