-- DIAG-03: an audio check that runs inside Supabase. For each diagnostics run that shared its audio,
-- the diagnostic-audio-check function compares the TAB (extra.note_trace) with the isolated guitar
-- and saves its findings here. Only the service role and the database owner can read the table.

create extension if not exists pg_net with schema extensions;

create table if not exists public.diagnostic_audio_checks (
  run_id uuid primary key,
  job_id uuid not null unique default gen_random_uuid(),
  status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  requested_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  check_version text,
  result jsonb,
  error text
);
alter table public.diagnostic_audio_checks enable row level security;
revoke all on public.diagnostic_audio_checks from anon, authenticated;

-- Queues (or re-queues) a check with a fresh one-time job id and calls the function with it.
create or replace function public.request_diagnostic_audio_check(p_run_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_job uuid := gen_random_uuid();
begin
  insert into public.diagnostic_audio_checks (run_id, job_id, status, requested_at, started_at, finished_at, result, error)
  values (p_run_id, v_job, 'queued', now(), null, null, null, null)
  on conflict (run_id) do update
    set job_id = excluded.job_id, status = 'queued', requested_at = now(),
        started_at = null, finished_at = null, error = null;
  perform net.http_post(
    url := 'https://kgoowanohmtprbwdokjd.supabase.co/functions/v1/diagnostic-audio-check',
    body := jsonb_build_object('job_id', v_job),
    headers := jsonb_build_object('Content-Type', 'application/json'),
    timeout_milliseconds := 60000
  );
  return v_job;
end;
$$;
revoke all on function public.request_diagnostic_audio_check(uuid) from public, anon, authenticated;

-- Every new run that says its audio arrived gets checked.
create or replace function public.queue_diagnostic_audio_check()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if (new.extra->>'audio_uploaded') = 'true' and (new.extra->>'run_id') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    perform public.request_diagnostic_audio_check((new.extra->>'run_id')::uuid);
  end if;
  return new;
exception when others then
  return new; -- a failed check must never block a diagnostics row
end;
$$;
revoke all on function public.queue_diagnostic_audio_check() from public, anon, authenticated;

drop trigger if exists queue_diagnostic_audio_check on public.transcription_diagnostics;
create trigger queue_diagnostic_audio_check
  after insert on public.transcription_diagnostics
  for each row execute function public.queue_diagnostic_audio_check();
