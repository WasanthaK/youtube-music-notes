-- S1-06: the extension may only add rows to transcription_diagnostics.
--
-- Anonymous clients (the extension uses the publishable key) can INSERT one
-- row per run and cannot read, change or delete any row. Rows are checked for
-- source and size, and run_id (set by the extension since S1-10) is unique.
--
-- Check this against `supabase db dump --schema public` before applying: it
-- assumes the columns the extension sends (source, user_id, extra) exist.

begin;

alter table public.transcription_diagnostics enable row level security;

-- Replace every existing policy on the table with the one below, so no older
-- permissive policy can widen access.
do $$
declare p record;
begin
  for p in
    select policyname from pg_policies
    where schemaname = 'public' and tablename = 'transcription_diagnostics'
  loop
    execute format('drop policy %I on public.transcription_diagnostics', p.policyname);
  end loop;
end
$$;

revoke all on table public.transcription_diagnostics from anon, authenticated;
grant insert on table public.transcription_diagnostics to anon;

create policy diagnostics_anon_insert_only
  on public.transcription_diagnostics
  for insert to anon
  with check (
    source = 'chrome-extension-browser'
    and user_id is null
    and pg_column_size(extra) <= 524288
  );

-- One row per analysis: run_id comes from extra.run_id. Older rows have none.
alter table public.transcription_diagnostics
  add column if not exists run_id text generated always as (extra ->> 'run_id') stored;

create unique index if not exists transcription_diagnostics_run_id_key
  on public.transcription_diagnostics (run_id)
  where run_id is not null;

commit;
