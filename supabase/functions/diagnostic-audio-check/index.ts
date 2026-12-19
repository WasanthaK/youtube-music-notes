// Checks one diagnostics run's TAB against its isolated guitar (bucket diagnostic-audio) and saves
// the findings in public.diagnostic_audio_checks. Nothing comes back to the caller but a status.
// It runs only for a job the database queued (public.request_diagnostic_audio_check): the body
// carries that job's id, which is a random UUID that only the database knows, used once and
// valid for 10 minutes. The extension never calls it.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { checkRun, parseWav, CHECK_VERSION } from "./check.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function serviceKey() {
  const modern = Deno.env.get('SUPABASE_SECRET_KEYS');
  if (modern) return JSON.parse(modern).default;
  return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'POST only' }, 405);
  let jobId = '';
  try { jobId = String((await req.json())?.job_id || ''); } catch { /* bad body */ }
  if (!UUID_RE.test(jobId)) return json({ error: 'forbidden' }, 403);

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, serviceKey(), { auth: { persistSession: false } });
  const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const { data: claimed, error: claimError } = await admin
    .from('diagnostic_audio_checks')
    .update({ status: 'running', started_at: new Date().toISOString() })
    .eq('job_id', jobId).eq('status', 'queued').gte('requested_at', tenMinutesAgo)
    .select('run_id').maybeSingle();
  if (claimError) return json({ error: 'claim failed' }, 500);
  if (!claimed) return json({ error: 'forbidden' }, 403);
  const runId = claimed.run_id as string;

  const finish = (fields: Record<string, unknown>) => admin.from('diagnostic_audio_checks')
    .update({ ...fields, finished_at: new Date().toISOString() }).eq('job_id', jobId);

  try {
    const { data: rows, error: rowError } = await admin.from('transcription_diagnostics')
      .select('extra').eq('extra->>run_id', runId).order('created_at', { ascending: false }).limit(1);
    if (rowError) throw new Error(`diagnostics row: ${rowError.message}`);
    const noteTrace = rows?.[0]?.extra?.note_trace;
    if (!Array.isArray(noteTrace)) throw new Error('no diagnostics row with a note_trace for this run');

    const { data: blob, error: dlError } = await admin.storage.from('diagnostic-audio').download(`${runId}/isolated-guitar.wav`);
    if (dlError || !blob) throw new Error(`isolated-guitar.wav: ${dlError?.message || 'missing'}`);
    const audio = parseWav(new Uint8Array(await blob.arrayBuffer()));

    const result = checkRun(audio, noteTrace);
    await finish({ status: 'done', check_version: CHECK_VERSION, result, error: null });
    return json({ status: 'done' });
  } catch (e) {
    await finish({ status: 'failed', error: String((e as Error)?.message || e).slice(0, 500) });
    return json({ status: 'failed' }, 500);
  }
});
