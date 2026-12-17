-- Share audio (DIAG-02): a private Storage bucket for the clip and the isolated guitar of a diagnostics run.
-- The extension can only ADD files, under <run_id>/<one of four names>; it can't list, read, replace or delete.
-- Reading is for the owner (dashboard) and for the diagnostic-audio-link function (service role).

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('diagnostic-audio', 'diagnostic-audio', false, 26214400,
        array['audio/webm', 'audio/ogg', 'audio/mp4', 'audio/wav'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "diagnostic audio: extension may add files" on storage.objects;
create policy "diagnostic audio: extension may add files"
  on storage.objects
  for insert
  to anon
  with check (
    bucket_id = 'diagnostic-audio'
    and array_length(storage.foldername(name), 1) = 1
    and (storage.foldername(name))[1] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and storage.filename(name) in ('original.webm', 'original.ogg', 'original.m4a', 'isolated-guitar.wav')
  );
-- No select, update or delete policy for anon or authenticated on this bucket: those stay refused.

-- Who may get download links from diagnostic-audio-link: SHA-256 hashes of read tokens, never the tokens.
-- RLS on with no policies: only the service role (the function) can read it.
create table if not exists public.diag_read_tokens (
  token_sha256 text primary key check (token_sha256 ~ '^[0-9a-f]{64}$'),
  label text,
  created_at timestamptz not null default now()
);
alter table public.diag_read_tokens enable row level security;
revoke all on public.diag_read_tokens from anon, authenticated;
