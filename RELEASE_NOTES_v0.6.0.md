# YouTube Music Notes v0.6.0

This is the first published release since v0.4.8. Everything now runs in Chrome: the local Python backend is no longer needed. The popup and the result page are redesigned, the notes and the TAB are more accurate, and there is a new **Isolate guitar (beta)** option.

## New
- **Capture from where the video is.** Choose 30, 60 or 90 seconds. The video is no longer rewound. The fixed 0:00–1:30 recording is still available as a benchmark under **Advanced**.
- **Isolate guitar (beta).** Under **Advanced**, off by default. It separates the guitar from the band before transcribing. On band mixes in our tests, note accuracy (F1) rose from 0.19 to 0.54 at −6 dB and from 0.13 to 0.45 at −12 dB. It adds time to each capture, works for guitar only, and adds about 9 MB to the package. The model weights are licensed CC BY-NC 4.0 (non-commercial use); see `NOTICE-separator.md` in the package.
- **Time-based TAB.** Notes are placed by time, with bar lines and beat ticks from the detected tempo. Chords stack, stems show the rhythm, held notes get a bar, and low-confidence notes are grey. String 1 (high e) is now on top.
- **One playback bar.** Play the original, the transcription or both, at 0.50x to 1.00x speed. Click a note to jump to it, drag across the TAB to loop a section, and press **?** for keyboard shortcuts.
- **Diagnostics panel.** The run summary, test playback, **Analyse with AI**, the detected-notes table and the downloads (JSON, captured audio, MIDI) are in one panel, closed by default.

## Improved
- **Note timing.** The decoder keeps each note's detected start instead of snapping it to the beat. On clean guitar, note F1 rose from 0.49 to 0.66.
- **String and fret choice.** A new solver plans fingerings across the whole phrase and keeps runs in one position. With correct notes in, string-and-fret accuracy rose from 0.56 to 0.64.
- **Accessibility.** The popup and result page were checked against WCAG 2.2 AA: contrast in light and dark themes, visible focus, 24 px targets, and no sideways scrolling down to 320 px or at 200 % zoom.
- **Share diagnostics** is off by default, and one capture now uploads one row, not up to three.
- **Clearer popup.** It shows what it is doing at each step, with a progress bar, **Stop and analyse**, **Open result** and **New capture**. A finished capture reuses an open result tab.

## Behind the scenes
- CI and the release workflow run the same tests and build, including an accuracy check on three short GuitarSet clips that fails the build if accuracy drops.
- A Node command-line tool runs the same transcription pipeline, for testing and evaluation.

## Install
Download `youtube-music-notes-v0.6.0.zip` below, unzip it, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and select the unzipped folder.
