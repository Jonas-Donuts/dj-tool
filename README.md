# DJ Tool (prototype v0.9.0)

A browser-based two-deck DJ trainer. Vite + TypeScript + Web Audio API, runtime dependencies: onnxruntime-web and demucs-web (stems), music-metadata (cover art), @soundtouchjs/audio-worklet (key lock).

## Run

```
npm install
npm run dev
```

`npm run dev` and `npm run build` first copy the ONNX Runtime WASM files into `public/ort` (needed for stems). The dev and preview servers send the cross-origin-isolation headers that multi-threaded WASM needs; **whatever hosts a production build must send them too**:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Open the printed address (**http://127.0.0.1:5173/**, not "localhost", so Spotify sign-in works) in Chrome or Edge, load a practice track on each deck (or drop in audio files you own), and press Play.

## v0.9.0: transitions: longer plays, intro-over-chorus entries, live beat lock, accurate sections

- **Play time rules.** A transition never starts before 1:00 and never before the outgoing track has played its intro, verse 1 and reached its first chorus. A blend always ends by 3:00. Songs are never cut to a short snippet.
- **Enter through the intro.** The preferred shape is the incoming intro layered over the outgoing chorus, with the new verse landing as the chorus ends. If the incoming intro is shorter than the blend, its last 1-4 bars are looped (stems: vocals muted, drums/bass/music loop) and released on the downbeat into the verse.
- **No fades.** Every style is EQ and filter driven: the new deck is at full fader from the start with its bass killed and a high-pass sweep opening; the old deck leaves band by band and its fader only closes once it is inaudible. Quick cuts kill the old EQ so the echo tail rings out. The tempo-reset variants (they left a gap) are gone.
- **15 BPM limit.** Planner, HARMONIZE and the queue refuse pairs more than 15 BPM apart. Chips show "Blocked · 135 → 95: 40 BPM apart", HARMONIZE lists blocked pairs, and queue auto-mix pulls a closer track forward (or pauses with a message).
- **Key lock + key shift.** The incoming deck automatically runs with key lock when its tempo changes, and the planner may shift it by up to 2 semitones to make the keys compatible (the playing deck's effective key is used for the next plan).
- **Live beat lock.** Each deck has a pre-EQ tap that records low-band onsets of what is actually coming out (including pitch-corrector latency). During a blend the two onset streams are cross-correlated every few seconds, once the sync nudge has settled, and the measured offset feeds the sync loop.
- **Sections.** Verse/chorus now use repetition (sections with the same harmony bar for bar are the same part; the loudest repeating vocal part is the chorus). Click the coloured strip under a deck's overview to relabel a section, or choose "Paste headings…" and paste only the tags from a lyrics page ([Intro] [Verse 1] [Chorus] ...). They are fitted to the audio's boundaries (min 4 bars). Nothing is fetched from Genius.

## v0.9.0: music library

Press **☰ LIBRARY** in the header. The library opens as a drawer under the decks (drag its top edge to resize).

- **Linked music folders (Chrome / Edge).** Press **+ Add music folder** and pick the folder where you keep your music. The app scans it (sub-folders too) and reads titles, artists, genres, length and a small cover thumbnail. Audio is never copied into the browser: it is read from disk when you load a track. When you come back, Chrome may ask again for access: press **RECONNECT** (the LIBRARY button shows an orange dot when that is needed). ↻ rescans a folder for new, moved and missing files.
- **Tracks are recognised by content**, not by name: renaming or moving a file inside a linked folder keeps its cues, tags and saved stems. Editing a file's tags changes its fingerprint, so it shows up as a new track.
- **Saved analysis and cues.** BPM, beat grid (including your grid edits), key, sections, the cue point, the 8 hot cues and the last loop are saved per track. The next load skips beat, tempo and key detection; only the waveform is redrawn from the audio. **ANALYSE N NEW** works through tracks you have not loaded yet, one at a time, and pauses while a deck is playing.
- **Saved stems.** After a split, the four stems are compressed (Opus 160 kb/s per stem, about 3-5 MB per minute of music for all four) and written to a hidden `.djtool/stems` folder inside the linked music folder. Loading the track again uses them straight away (a few seconds) instead of separating again. The codec delay is measured when saving and trimmed on load, so stems stay on the grid. Tracks dropped in from outside a linked folder still split, but their stems are not kept. **FORGET STEMS** in the track details deletes a track's stems file.
- **Browse:** search (title, artist, album, genre, tags, comment, key), sortable columns, colour tags, 0-5 star rating, tags, comment, play count. A and B buttons on each row load it; double-click loads onto the free deck; drag a row onto a deck; ↑ ↓ to move, Shift+← / Shift+→ to load onto A / B.
- **MIXES WITH** shows only tracks whose key is Camelot-compatible (same, ±1, or relative major/minor) and whose tempo is within 6% (half and double time count) of the deck you are mixing from.
- **Crates** (nested), **smart crates** that fill themselves from rules (BPM range, key mixes with, genre, artist, title, tag, rating, added in the last N days, plays, colour), a **Prepare** list for tonight's tracks, and **History**: each session's played tracks (logged after 20 seconds of play), which you can save as a crate. Drag tracks onto a crate or Prepare in the sidebar, or use the track details bar.
- **TO AUTOMIX** sends the tracks shown (or selected) to the Automix queue. Tracks already analysed join the queue instantly.
- **Back up / Restore** saves the library (tags, cues, analysis, crates, history) to a JSON file and merges it back.

## v0.8.0: groove, tempo shifts, genre-aware blends, smarter queue

- **Groove matching.** Every track gets a groove profile (swing of the off-beat 8ths, how many beats carry a kick, kick syncopation). The planner scores how well two tracks' drums fit. When they differ and stems exist, the new drums stay out until the blend midpoint, then swap with the old drums on the downbeat. Without stems the plan is penalised and warned.
- **Tempo shifts.** Gaps over about 6% no longer force a bad pitch-bend blend. Two new options: **Tempo reset** (filter-echo or quick-cut variants: the old track clears out, the new one lands on beat 1 at its own tempo, no sync) and the new **Tempo bridge** style (inside a drum-free breakdown the old track's tempo glides to the new track's, then the new track enters on a bar line; the old track's tempo is restored afterwards). Pitch follows tempo during the glide unless you turn key lock on first.
- **Blend length by genre.** A new genre menu in the Automix panel: Auto, House/techno (8-16 bar blends, bass swaps favoured), Pop/hip-hop (2-4 bar blends, quick cuts and echo outs favoured), Open format. Auto guesses from tempo, kick pattern and how much of each track is sung. The plan cards say which feel was used. The BLEND menu still forces 16 or 32 beats.
- **HARMONIZE feedback.** After pressing it you now get a message: how many tracks moved and the flow score before and after (0-10), or "already the smoothest order". Between queue rows a note shows how well the next track follows (key, tempo, groove, energy: Smooth / Workable / Rough).
- **Auto-harmonize toggle** (next to CLEAR): the queue reorders itself whenever a track finishes analysing. The playing track, the one before it and a track already loaded on the free deck stay put; the first of the remaining tracks stays first, so you choose your opener.
- **Tempo detection** now also looks for support at 2 and 4 beats and weighs full-band onsets more, which fixes boom-bap style patterns that used to be read at the wrong tempo. Syncopated tracks can still be misread: use the grid buttons (½ / ×2).

## v0.7.2: vocal-safe transitions

- **One voice at a time.** Each track now has a per-bar vocal map (vocal stem when available, otherwise a mid-band guess). The planner walks every overlap bar by bar: instrumental-over-instrumental (intro over outro) gets a bonus; overlapping voices are penalised hard unless a stem can resolve them.
- **Call and response with stems.** The incoming vocal is held back until the outgoing voice ends and is released on that bar (phrase hand-off). If only the playing track has stems, its vocal is muted when the new voice takes over. Quick cuts keep the new voice and mute the old one.
- **Mid-range lanes.** The new track's mids stay down until the hand-off point, then the old track's mids give way.
- **Keys clash + stems:** the new track comes in as drums only; melody and vocal join once the old track is nearly gone.
- **Steady level.** The new track is matched to the old one's loudness (within 4 dB) and the overlap is trimmed about 2 dB so both faders up never sounds louder.
- Blends of 16 bars are offered for bass swaps on long outros; big tempo gaps (over 6%) steer away from long blends toward echo-out / quick cut.
- Not yet: swing/groove matching, and ramping tempo through a breakdown.

## v0.7.1: beat-match fixes

- **Beat grid no longer falls off after a breakdown.** The tracker used to coast through kick-less sections and re-lock half a beat off (on off-beat hats/bass). Weak onsets no longer steer it, and the tempo is now fitted over the whole track, so constant-tempo tracks get an exact fixed grid.
- **Automix aligns by the actual kick hits.** When the incoming track starts, the app compares the low-frequency kick attacks of both tracks over the next ~10 s and shifts the incoming deck so they coincide (up to +-120 ms). This corrects grid phase errors that differ per track, e.g. a slow, sub-heavy kick whose grid sits 40+ ms late. It only acts when both tracks have clear kicks in that window and the correction is over 6 ms; otherwise the grid decides.
- Fixed a rare "start offset below 0" error when syncing near the start of a track.

## New in v0.7: Automix and transition suggestions

Click **AUTOMIX** in the header to open the drawer.

- **Section analysis.** Each track is split into intro / verse / chorus / drop / breakdown / outro on phrase boundaries (8 bars, or 4 for short tracks) from per-bar energy, band balance and vocal presence. Sections are drawn as a coloured strip under the overview waveform, with MIX OUT / MIX IN flags. With stems the vocal stem gives much more reliable verse vs chorus calls; without stems it falls back to a band-based guess that is only partly accurate.
- **Four transition styles**: Instrumental layer over the chorus (incoming track with vocals muted, bass swapped at the drop), Bass swap, Filter + echo out, Quick cut / drop swap. Each plan has an explicit mix-out point, mix-in point, length in beats and automation of EQ, fader, filter and echo.
- **SUGGEST mode** lists ranked suggestions (best per style) with a preview line, section names, key compatibility, tempo warnings and a RUN THIS button, so you can also do the transition by hand. The coach line in the drawer header tells you what to do next.
- **AUTO-MIX mode** plays a **queue**: ADD FILES or DEMO SONGS, HARMONIZE (reorders by key, tempo and energy), PLAY QUEUE. The next track is preloaded on the free deck and the transition is armed about 14 s before the planned mix-out. The incoming track is tempo-matched, started on the planned bar, phase-synced, then glides back to its native tempo over the "ramp back" setting.
- **Demo songs** (three synthetic 72-bar songs) carry exact stems and structure, so Automix can be tried without any files.

Limitations: tuned and tested on synthetic songs only; section labels on real music are heuristic; the first stem split downloads the model; guess mode (no stems) is less accurate.

## What works

**Decks and mixer**
- Controller layout with two channels: jog wheels showing cover art (drag to pitch-bend), CDJ-style CUE, PLAY, SYNC, hold-to-bend buttons, vertical tempo sliders (±8%)
- Mixer: vertical 3-band EQ (centre = flat, bottom = kill, double-click resets), filter knob, large vertical channel faders (all sliders have bigger handles in v0.5), equal-power crossfader

**Loading files (new in v0.5)**
- Drag audio files anywhere onto the window: two big drop zones (Deck A / Deck B) appear. You can also drop straight onto a deck or waveform panel, or use "browse". Dropping two files loads the second onto the other deck.
- "Auto stems on load" (header checkbox, on by default) starts the stem split as soon as a file loads. Two decks are processed one after another.
- Cover art from the file's tags (MP3, M4A, FLAC, Ogg...) is shown on the jog wheel, which spins with the track. Files without art get a generated cover.

**New in v0.6**
- **Jog centre** shows BPM, time played and time remaining. In the **last 30 seconds** of a playing track the jog pulses red, faster in the last 10 s.
- **Key**: detected locally from the audio (chroma + Krumhansl profiles) and shown top-right of each deck as Camelot code and name (e.g. 8A A min). A `?` means low confidence. With key lock off, it shows the key you actually hear after a tempo change, e.g. (+1).
- **KEY LOCK** (per deck): keeps the key fixed when you change tempo, using SoundTouch pitch correction. SoundTouch adds about 127 ms of delay; while any deck uses key lock, the other deck gets the same delay so beats stay aligned (the waveform then leads the sound by that amount).
- **NATIVE BPM**: returns the deck to the track's own tempo. The menu beside it sets the speed: Immediate, 4, 8 or 16 counts (beats, measured at the current tempo). It cancels sync.
- **Filter knob** is labelled LPF (left) and HPF (right), with the cutoff shown below.
- **Show descriptions** (header checkbox): hover any control to see what it does. Off by default; native tooltips are not used.
- **Spotify cover art** (header button): for files without artwork the app searches Spotify by title and artist and uses the album cover. Uses the PKCE sign-in, so you only enter your app's **Client ID** (never the secret). Add the Redirect URI shown in the panel (`http://127.0.0.1:5173/`) to your Spotify app. Only metadata and images are requested; no audio.

**Waveforms and beatgrid**
- Softer colour waveform (red = bass, green = mids, blue = treble, normal blending so nothing washes out to white), a scrolling main view and a whole-track overview that also shows the zoomed window
- Drag the waveform to scrub in real time, with sound (forward or backward), then playback resumes on release (and re-locks to the sync leader)
- Zoom from 2 seconds to 256 seconds with the − / + buttons or the mouse wheel; the beat grid thins out as you zoom away
- Smoother motion: 300 detail points per second (3x v0.4), a monotonic interpolated audio clock, and drawing that is locked to the music so the shape glides instead of shimmering
- Beat tracker (phase-locked loop) detects tempo and beat positions, then decides: **FIXED GRID** for constant-tempo tracks (least-squares fit, about 0.5 ms accurate on the synthetic tracks) or **DRIFT GRID** when beats wander (live-played funk/disco), where the grid follows the audio
- Grid editing: shift ±5 ms, anchor the nearest beat to the playhead, halve/double BPM, mark the downbeat (bold bar lines)
- SYNC is a continuous lock, not a one-off: it matches tempo, snaps beats together, then keeps both locked as tempos drift (it follows the leader's local tempo and corrects phase in real time). Moving the tempo slider unlocks it. The strip beside each deck shows beat alignment.

**Performance pads (8 per deck)**
- HOT CUE mode: 8 colour-coded cues; click an empty pad to set it at the playhead, click a set pad to jump, right-click or Shift+key to clear. Cues show on the waveforms.
- LOOP mode: auto loops of ¼, ½, 1, 2, 4, 8, 16, 32 beats (start on the beat behind the playhead so nothing jumps); press the lit pad again to exit
- Manual loops: IN, OUT, RELOOP/exit, ½ and ×2
- Keyboard: Deck A pads Q W E R / A S D F, Deck B pads Y U I O / H J K L, Space = play A, Enter = play B

**Recording (new in v0.5)**
- REC captures everything you hear (decks, stems, EQ, FX, crossfader) to a 16-bit stereo WAV. Press STOP and a Save dialog opens (Chrome/Edge); other browsers download the file. If you cancel, use SAVE... or DISCARD. Leaving the page while recording or unsaved shows a warning.

**FX (3 slots per deck, in series, after EQ and filter)**
- Echo, Reverb, Flanger, Auto-filter, Trance gate
- Each slot has on/off, a beat length (1/4 to 8 beats) and an amount. Echo times, flanger/filter sweeps and gate rates follow the deck's current BPM, including after tempo changes and sync.

**Stems (vocals / melody / bass / drums)**
- Stems start automatically on load (or press SPLIT on a loaded track, including practice tracks). Meta's open-source HTDemucs model (ONNX, about 172 MB) runs in a background worker via ONNX Runtime Web, entirely on your computer. Nothing is uploaded.
- The model is downloaded once from Hugging Face and kept in the browser's Cache Storage. You can host it yourself by changing `modelUrl` on the separator.
- Uses your GPU through WebGPU when available (Chrome/Edge/recent Safari), otherwise falls back to the CPU. **CPU is slow: expect many minutes for a full song. WebGPU is strongly recommended.**
- When the split finishes, the four stems play in parallel, locked together, and work with loops, tempo, bend, sync, cues and FX. Stem buttons (now much larger) mute/unmute; Shift+click solos. STEMS ON/OFF switches to the original mix. SPLIT turns into CANCEL while running.
- Memory: four decoded stereo stems are held in RAM (roughly 400 MB for a 4-minute song).
- Dev mode: add `?stems=rough` to the URL to use an instant, low-quality frequency/stereo split instead of the model. It is not machine learning; it exists to try the controls without the download.
- Only separate audio you own or have the rights to use.

**Analysis**
- BPM detection, beat grid and waveform bands are computed locally in the browser

**Practice tracks** are synthesized in code (original, copyright-free), including one with a drifting tempo for testing the drift grid and sync lock.

## Audio sources and copyright

The app plays files the user supplies (owned or licensed) and its own generated tracks. It does not download or rip music from any service. Spotify, if added later, would be limited to browsing and metadata.

## Known limitations

- Stems: the model output has not been tested end to end in the build environment (the model host was unreachable there). The worker, runtime, playback engine and controls are tested; the first real split should be tried on your machine. Separation takes time (see above). Stems are kept between sessions only for tracks in a linked music folder (see v0.9.0).
- Stems come from a 44.1 kHz stereo model, so tracks are resampled for the split.
- Key detection is about 70-80% accurate on real music (Krumhansl profiles); it is untested on real tracks here. Key lock is SoundTouch pitch correction and may sound slightly different at the extremes.
- Spotify cover lookup is tested against a simulated Spotify only; the sandbox cannot reach Spotify. Spotify apps in development mode have usage limits.
- Tested on synthetic tracks only for beat detection. Real music may need tracker tuning.
- The downbeat is not detected automatically; use the "1" button.
- FX are not tuned by ear.
- Library: folder linking needs Chrome or Edge (File System Access API). Tested in headless Chromium with the browser's private file system standing in for a real folder, since the folder picker cannot be automated; try a real folder first. The first scan of a large library takes a while because every file's tags are read; rescans skip unchanged files.
- Saved stems are written only if the folder was linked with write access. A read-only folder still plays, but stems are not kept.

## Roadmap

1. Try stems with a real track; add a progress estimate per device, and optional use of the drum stem to improve beat detection
2. Web MIDI mapping for Pioneer DDJ controllers (jog, faders, EQ, pads, FX, stem buttons)
3. Harmonic-mix hints from the Camelot key (compatible keys)
4. 4-deck mode with a 4-channel mixer
5. Lesson system: beatmatching, EQ blending, phrasing, harmonic mixing, with scored drills and live coaching overlays
6. Optional Spotify browsing and metadata (no audio processing)
