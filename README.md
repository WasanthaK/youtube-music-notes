# YouTube Music Notes

YouTube Music Notes is a Manifest V3 Chrome extension (version 0.6.0). On a YouTube or YouTube Music tab, it records 30, 60 or 90 seconds of the tab audio from where the video is, and transcribes the guitar into six-string TAB with string and fret positions. All analysis runs in Chrome. The audio is not uploaded.

## What it does

- Records 30, 60 or 90 seconds of the current tab, starting from where the video is. A benchmark under **Advanced** records 0:00 to 1:30 instead, from the start of the video.
- For guitar, produces six-string TAB with a string and fret for each note, placed by time, with bar lines from the detected tempo.
- For flute, produces a simple single-line melody on a staff, on the same time axis.
- **Isolate guitar (beta)**, under **Advanced**, separates the guitar from the band before transcribing. It is off by default and adds time to each capture.
- Opens a result page with:
  - the TAB, where you can click a note to jump to it or drag to set a loop;
  - one playback bar for the original audio, the transcription or both, at 0.50x to 1.00x speed;
  - a **Diagnostics** panel, closed by default, with the run summary, the detected-notes table, an **Analyse with AI** button (see Privacy) and JSON, audio and MIDI downloads.

Two models always run in the browser. Spotify Basic Pitch detects pitch, and it is bundled in the extension. Guitar Ear v0.2d is the project's own small ONNX model. It detects guitar presence and string attacks, and it runs with ONNX Runtime Web. With **Isolate guitar** on, a third model, the project's guitar separator, runs first. Tempo and beat estimation, a musical decoder and a whole-phrase fretboard solver run after them.

## Install

There is no Chrome Web Store listing. Use one of these two methods.

### Option 1: Download the build artifact

1. In the repository's GitHub Actions tab, open a successful run of the **Build Chrome extension** workflow.
2. Download the artifact named `youtube-music-notes-v0.6.0`. Each published release also has this zip under **Releases**.
3. Unzip it. The folder contains `manifest.json`.
4. Open `chrome://extensions` and turn on **Developer mode**.
5. Click **Load unpacked** and select the unzipped folder.

### Option 2: Build locally

The CI workflow uses Node.js 22.

1. In the `extension/` folder, run `npm install`.
2. Run `npm run build`.
3. Open `chrome://extensions` and turn on **Developer mode**.
4. Click **Load unpacked** and select the `extension` folder.

## Use

1. Open a video on YouTube or YouTube Music in Chrome, and move to where you want to start.
2. Click the extension icon.
3. Choose the **Instrument** (Guitar or Flute) and the **Length** (30, 60 or 90 s).
4. Click **Capture 90 s from 1:23** (the button shows your length and start time).
5. Wait while the section is recorded and analysed. **Stop and analyse** ends the recording early.
6. Click **Open result**.

## Privacy

**What runs where.** Capture, transcription, tempo estimation, decoding and fretboard solving all run in Chrome. The captured audio stays in the browser. The model files ship with the extension.

**What leaves the machine.**

- **Analyse with AI** runs only when you click it. It sends the detected notes, a summary of the run, the engine name, the video title and the duration to a Supabase Edge Function. The function calls OpenAI. Audio is not sent.
- **Share diagnostics** is a checkbox in the popup. It is off by default. When it is on, each run uploads a row to a Supabase table. The row holds the YouTube video ID and URL, the video title, run metrics and note counts, the full list of detected notes (timing, pitch, confidence, string and fret), tempo and rhythm data, the browser user agent, and a compact model summary. Audio is not sent. The row has no account field, but it does identify the video.

## Limits

- Automatic transcription is imperfect. Dense mixes, distorted guitar, heavy reverb and vocals can produce errors.
- Each capture is at most 90 seconds.
- Notes keep their detected timing; they are not quantized to the beat.
- Isolate guitar is a beta. It is slower, and its weights are licensed for non-commercial use only (see `extension/NOTICE-separator.md`).
- The TAB cannot be edited.

## Development

The CI workflow uses Node.js 22. From the `extension/` folder:

1. `npm install`
2. `npm run build`

The tests are the `node scripts/test-*.mjs` steps in `.github/workflows/build-extension.yml`; run them in the order listed there. After the build, the workflow verifies the models, runs the Node transcription CLI test, checks accuracy on three short GuitarSet clips, validates the package inputs, and uploads the package as the build artifact.

To make a release, run the **Release Chrome extension** workflow. It is a dry run by default. With `dry_run` off, it publishes `youtube-music-notes-v<version>.zip` with the notes in `RELEASE_NOTES_v<version>.md`.

## Repository layout

- `extension/`: the extension, which is the product.
- `backend/`: the original Python/FastAPI prototype. The extension no longer uses it.
- `research/guitar_ear/`: early model experiments. Training and evaluation now live in [WasanthaK/guitar-ear-training](https://github.com/WasanthaK/guitar-ear-training).
- `web/`: a small site deployed to GitHub Pages.
- `supabase/`: the Supabase functions behind **Analyse with AI** and the web page, and the database migrations.
- `docs/`: architecture notes and benchmarks.
- `RELEASE_NOTES_*.md`: release notes for each version.

For the architecture, see [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). Parts of that file describe the earlier server-based design, so read it as background.

## Copyright / usage

Use this as a personal transcription and practice tool. Copyright rules for distributing or publishing transcriptions vary by jurisdiction and by the music involved; do not assume an automatically generated score is free to redistribute.
