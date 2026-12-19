# Supabase

The extension and the web page use one Supabase project. This folder keeps its server code in git.

## Functions

| Function | Called by | What it does |
|---|---|---|
| `transcription-critic` | the extension's **Analyse with AI** button (`extension/critic.js`) | Sends the detected notes (no audio) to OpenAI and returns a structured critique. Checks the publishable key, the source, the duration (5 to 120 s) and the note count (1 to 400). |
| `diagnostic-audio-link` | you, from a terminal | Returns 10-minute download links for one run's audio in the `diagnostic-audio` bucket. Needs a header `x-diag-token` whose SHA-256 is in `diag_read_tokens` (delete the row to revoke it); the extension never calls it. |
| `diagnostic-audio-check` | the database, for each new run whose audio arrived | Compares the run's TAB with its isolated guitar and saves the findings in `diagnostic_audio_checks`. Runs only for a one-time job id that the database queued. |
| `music-teacher` | `web/src/main.js` | Answers a signed-in user's question about a MusicDocument with OpenAI or Gemini, with daily and monthly limits per plan. Uses the `profiles` and `ai_usage_events` tables. |

Both were copied from the live project on 16 Dec 2026 (transcription-critic version 4, music-teacher version 5).

Secrets are set in the Supabase dashboard, never in this repo: `OPENAI_API_KEY`, `GEMINI_API_KEY`, and optionally `OPENAI_MODEL`, `OPENAI_CRITIC_MODEL` and `GEMINI_MODEL`. Supabase provides the project URL and keys itself.

To deploy a change: `supabase functions deploy transcription-critic --no-verify-jwt` (both functions run with JWT verification off and check access themselves).

## Migrations

`migrations/20261216000000_diagnostics_insert_only.sql` makes `transcription_diagnostics` write-only for the extension:

- anonymous clients can only INSERT, and cannot read, change or delete rows;
- a row must come from `chrome-extension-browser`, carry no `user_id`, and keep `extra` under 512 KB;
- a generated `run_id` column (from `extra.run_id`, sent since S1-10) is unique, so a retry can't add a second row;
- every older policy on the table is dropped first, so none can widen access.

It was tested on Postgres 16 against a copy of the table with an old "allow all" policy: a normal row is accepted; a repeated run_id, another source, a user_id, and a 600 KB row are refused; select, update and delete are refused; running it twice is safe.

**Not yet applied.** The table's real schema isn't in this repo yet, because the database couldn't be read from here. Before applying:

1. Run `supabase db dump --schema public > supabase/schema.sql` and commit it.
2. Check that the table has the `source`, `user_id` and `extra` columns, and that no two rows share an `extra.run_id`.
3. Apply with `supabase db push`, then run one capture with **Share diagnostics** on and check that exactly one row arrives.

`migrations/20261217000000_diagnostic_audio_bucket.sql` (Share audio) adds the private Storage bucket `diagnostic-audio`:

- when **Share audio too** is on (it needs **Share diagnostics**), the extension adds `<run_id>/original.webm` (the recorded clip) and, if Isolate guitar ran, `<run_id>/isolated-guitar.wav`;
- the row in `transcription_diagnostics` with the same `extra.run_id` holds the notes and TAB (`extra.note_trace`) and says which files arrived (`extra.audio_objects`);
- anonymous clients can only add files with those names under a UUID folder, up to 25 MB, audio types only; they can't list, read, replace or delete;
- reading is through the dashboard or `diagnostic-audio-link`.

It was tested on Postgres 16 with stand-ins for Supabase's storage tables: both file names are accepted; another name, no run folder, a nested folder, a non-UUID folder and another bucket are refused; anonymous select, update and delete change nothing; running it twice is safe.

Applied to the live project on 17 Dec 2026, with `diagnostic-audio-link` deployed (`--no-verify-jwt`; it checks the token itself). The migration also adds `diag_read_tokens`, which only the service role can read.

`migrations/20261219000000_diagnostic_audio_check.sql` (DIAG-03) adds the audio check:

- `diagnostic_audio_checks` holds one row per run: status, when, and the findings (`result`). Only the service role and the database owner can read it.
- `request_diagnostic_audio_check(run_id)` queues a check with a fresh one-time job id and calls `diagnostic-audio-check` through `pg_net`; a trigger on `transcription_diagnostics` does this for every new run whose `extra.audio_uploaded` is true. Re-run one by hand with `select public.request_diagnostic_audio_check('<run_id>');`.
- What it checks (`functions/diagnostic-audio-check/check.js`, tested by `extension/scripts/test-diagnostic-audio-check.mjs`): for each TAB note, whether the isolated guitar has energy at that pitch when the note starts (`supported`, `no_pitch_evidence`, `maybe_octave_too_low`, `maybe_octave_too_high`, `in_silence`), how many note starts line up with a jump in level, and which clear starts in the audio have no note. It reads only the isolated guitar, not the original clip.
